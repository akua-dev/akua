import { Effect, Option, Schema } from 'effect';
import { constant as discardError } from 'effect/Function';
import { CommandSpec, type CliError, type Command } from 'effect/cli';

import { DiagnosticContract, sameContract } from './live-contract';
import type { ApiContract } from '../api/contract';
import { decodeApiErrorBody, type OperationFailure } from '../api/failure';
import { decodeRequest } from '../api/request';
import { AkuaCliError } from '../runtime/errors';
import type { OperationCommandContext } from './operation-context';
import { operationError } from './operation-errors';

/**
 * Best-effort advice on schema failures only. Never retries the operation,
 * sends its input to discovery, or changes its original error/exit status.
 */
export const diagnoseContractFailure = Effect.fnUntraced(function* (
	context: OperationCommandContext,
	input: unknown,
	failure: OperationFailure
) {
	const error = operationError(failure, context);
	if (!isContractFailure(failure)) return error;
	return yield* diagnoseAgainstLive(error, (live) =>
		newerContractAccepts(live, context, input, failure)
	);
});

export const diagnoseUsageFailure = Effect.fnUntraced(function* (
	error: AkuaCliError,
	failure: CliError.CliError,
	tree: (api: ApiContract) => Command.Command.Any
) {
	if (failure._tag !== 'ShowHelp') return error;
	const issues = failure.errors.filter(
		(issue) => issue._tag === 'UnknownSubcommand' || issue._tag === 'UnrecognizedOption'
	);
	if (!issues.length) return error;
	return yield* diagnoseAgainstLive(error, (live) =>
		Effect.sync(() => {
			const command = tree(live);
			return issues.some((issue) => {
				const path = issue._tag === 'UnknownSubcommand' ? issue.parent : issue.command;
				const spec = CommandSpec.resolve(command, path ?? failure.commandPath);
				return Option.exists(spec, ({ flags, subcommands }) =>
					issue._tag === 'UnknownSubcommand'
						? subcommands.some(
								(sub) => sub.name === issue.subcommand || sub.alias === issue.subcommand
							)
						: flags.some(
								(flag) =>
									issue.option === `--${flag.name}` ||
									(flag.negation !== undefined && issue.option === `--${flag.negation}`)
							)
				);
			});
		})
	);
});

const diagnoseAgainstLive = Effect.fnUntraced(function* <E>(
	error: AkuaCliError,
	accepts: (live: ApiContract) => Effect.Effect<boolean, E>
) {
	const mismatch = yield* (yield* DiagnosticContract).pipe(
		Effect.flatMap(Option.match({ onSome: accepts, onNone: () => Effect.succeed(false) })),
		Effect.timeoutOption('2 seconds'),
		// Discovery is optional: network, decoding, or future-schema failures must not hide the error.
		Effect.catchCause(discardError(Effect.succeedNone))
	);
	if (Option.isNone(mismatch) || !mismatch.value) return error;
	return Object.defineProperty(
		new AkuaCliError({
			...(yield* Schema.encodeEffect(AkuaCliError)(error).pipe(Effect.orDie)),
			message: error.message,
			nextSteps: [
				{
					command: 'akua update',
					description: 'Your akua CLI is older than the API. Update it with `akua update`.'
				},
				...error.nextSteps
			]
		}),
		'cause',
		{ value: error.cause }
	);
});

const newerContractAccepts = Effect.fnUntraced(function* (
	live: ApiContract,
	context: OperationCommandContext,
	input: unknown,
	failure: OperationFailure
) {
	// Compare the same generated request projection, ignoring JSON object-key order.
	// info.version alone cannot detect a breaking change within v1.
	if (sameContract(live, context.contract)) return false;
	const operation = live.operations.find((candidate) => candidate.id === context.operation.id);
	if (operation === undefined) return false;
	if (failure.reason !== 'input') return true;
	yield* decodeRequest(live, operation, input);
	return true;
});

function isContractFailure(failure: OperationFailure): boolean {
	if (failure.reason === 'input') return true;
	if (failure.reason !== 'api' || failure.status !== 400) return false;
	return Option.match(decodeApiErrorBody(failure.response), {
		onNone: () => false,
		onSome: (body) =>
			body.errors.some(
				(error) =>
					(error.code === 7001 || error.code === '7001') &&
					['path', 'query', 'headers', 'body'].some((part) => error.path?.[0] === part)
			)
	});
}
