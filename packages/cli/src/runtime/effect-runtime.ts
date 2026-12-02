import { Effect, Schema, Stream } from 'effect';

import { AkuaCliError, usageError, UsageFailure } from './errors';
import type { OutputMode } from './mode';
import { renderError, renderStreamSuccess, renderSuccess, type RenderEnvelope } from './render';
import { Console, type SecureConfigFailure } from './services';

export class DeviceRequestFailure extends Schema.TaggedError<
	DeviceRequestFailure,
	{ readonly brand: unique symbol }
>()('DeviceRequestFailure', { cause: Schema.optionalKey(Schema.Defect()) }) {}

export class DeviceCancelledFailure extends Schema.TaggedError<
	DeviceCancelledFailure,
	{ readonly brand: unique symbol }
>()('DeviceCancelledFailure', { cause: Schema.optionalKey(Schema.Defect()) }) {}

export class DeviceAuthorizationFailure extends Schema.TaggedError<
	DeviceAuthorizationFailure,
	{ readonly brand: unique symbol }
>()('DeviceAuthorizationFailure', {
	reason: Schema.Literals(['access_denied', 'expired_token'])
}) {}

export type CliFailure =
	| UsageFailure
	| SecureConfigFailure
	| DeviceRequestFailure
	| DeviceCancelledFailure
	| DeviceAuthorizationFailure
	| AkuaCliError;

export interface CliRenderer {
	readonly mode: OutputMode;
	/** False while running `akua feedback`, whose failures do not suggest sending feedback. */
	readonly feedbackHint?: boolean;
}

/** Runs a command, writes its result or failure for the output mode, and returns the exit code. */
export const runCli = Effect.fnUntraced(function* <R>(
	command: Effect.Effect<RenderEnvelope<CliFailure>, CliFailure, R>,
	renderer: CliRenderer
): Effect.fn.Return<number, never, R | Console> {
	const console = yield* Console;
	return yield* Effect.matchEffect(command, {
		onSuccess: (envelope) =>
			envelope.bytes !== undefined
				? Stream.runForEach(envelope.bytes, console.writeStdoutBytes).pipe(
						Effect.matchEffect({
							onFailure: (failure) => writeCliFailure(console, failure, renderer),
							onSuccess: () => Effect.succeed(0)
						})
					)
				: envelope.stream === undefined
					? console.writeStdout(renderSuccess(envelope, renderer.mode)).pipe(Effect.as(0))
					: Stream.runForEach(envelope.stream, (value) =>
							console.writeStdout(renderStreamSuccess(envelope, value, renderer.mode))
						).pipe(
							Effect.matchEffect({
								onFailure: (failure) => writeCliFailure(console, failure, renderer),
								onSuccess: () => Effect.succeed(0)
							})
						),
		onFailure: (failure) => writeCliFailure(console, failure, renderer)
	});
});

function writeCliFailure(
	console: {
		readonly writeStdout: (value: string) => Effect.Effect<void>;
	},
	failure: CliFailure,
	renderer: CliRenderer
): Effect.Effect<number> {
	const error = toCliError(failure);
	return console
		.writeStdout(
			renderError(
				error,
				renderer.mode,
				renderer.feedbackHint === undefined ? {} : { feedbackHint: renderer.feedbackHint }
			)
		)
		.pipe(Effect.as(error.exitStatus));
}

export function toCliError(failure: CliFailure): AkuaCliError {
	if (failure._tag === 'AkuaCliError') return failure;
	return Object.defineProperty(classifyCliError(failure), 'cause', { value: failure });
}

function classifyCliError(failure: CliFailure): AkuaCliError {
	switch (failure._tag) {
		case 'UsageFailure':
			return usageError(failure.message, failure.help);
		case 'SecureConfigFailure':
			return new AkuaCliError({
				type: 'runtime_error',
				code: 'AKUA_CONFIG_ERROR',
				message: `Failed to ${failure.operation} Akua config at ${failure.path}: ${errorMessage(failure.cause)}`
			});
		case 'DeviceRequestFailure':
			return deviceError(
				'AKUA_DEVICE_REQUEST_FAILED',
				'Device authorization could not be completed.'
			);
		case 'DeviceCancelledFailure':
			return new AkuaCliError({
				type: 'runtime_error',
				code: 'AKUA_DEVICE_CANCELLED',
				message: 'Device authorization was cancelled.'
			});
		case 'DeviceAuthorizationFailure':
			return failure.reason === 'access_denied'
				? deviceError('AKUA_DEVICE_ACCESS_DENIED', 'Device authorization was denied.')
				: deviceError(
						'AKUA_DEVICE_EXPIRED_TOKEN',
						'Device authorization expired. Start login again.'
					);
		case 'AkuaCliError':
			return failure;
	}
}

function deviceError(code: string, message: string): AkuaCliError {
	return new AkuaCliError({
		type: 'authentication_error',
		code,
		message,
		exitCode: 3
	});
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
