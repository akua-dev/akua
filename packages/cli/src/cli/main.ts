import { BunCrypto, BunServices } from '@effect/platform-bun';
import { Console as EffectConsole, Effect, Layer, Option, Ref, Result, type Scope } from 'effect';
import { CliConfig, CliError, CliOutput, Command, CommandSpec, GlobalFlag } from 'effect/cli';

import { ApiClient } from '../api/client';
import type { ApiContract } from '../api/contract';
import { contract } from '../generated/contract.gen';
import { runCli, toCliError } from '../runtime/effect-runtime';
import { packageCommandError, UsageFailure } from '../runtime/errors';
import { withCliSurface } from '../runtime/http-client-live';
import { detectOutputMode, type OutputMode } from '../runtime/mode';
import { renderSuccess } from '../runtime/render';
import { Console, type CliServices, PackageCli } from '../runtime/services';
import { authCommand, authCommands } from './auth';
import { clusterCredentialCommands } from './clusters';
import { resourceCommands } from './api-commands';
import { discoveryCommand } from './discovery';
import { diagnoseUsageFailure } from './contract-diagnostic';
import { DiagnosticContract, prepareLiveContract } from './live-contract';
import { docsCommand, docsHelp } from './docs';
import { Invocation } from './invocation';
import { akua } from './root';
import { updateCommand, withUpdateNotice } from './update';
import { workspaceContextCommands } from './workspaces';
import { packageArguments, packagePublishHost } from './package-publish';

/** The complete `akua` command tree, built from the generated API contract. */
export function akuaCommand(api: ApiContract) {
	type Extension =
		| (typeof authCommands)[number]
		| ReturnType<typeof workspaceContextCommands>['commands'][number]
		| ReturnType<typeof clusterCredentialCommands>['commands'][number];
	return akua.pipe(
		Command.withSubcommands([
			...(api.resources.some((resource) => resource.name === 'auth') ? [] : [authCommand]),
			discoveryCommand(api),
			docsCommand,
			updateCommand,
			Command.make('pkg').pipe(
				Command.withDescription('Build, render, publish, and inspect Packages (akua pkg --help)')
			),
			...resourceCommands<Extension>(api, {
				auth: { commands: authCommands },
				workspaces: workspaceContextCommands(api),
				clusters: clusterCredentialCommands(api)
			})
		])
	);
}

/**
 * Runs one `akua` invocation and returns its exit code. Every mode parses
 * with the same effect/cli command tree; only rendering differs. effect/cli's
 * own output (help, version, completions) is captured so usage errors render
 * as one structured document in agent and JSON modes.
 */
export const runAkua = Effect.fn('runAkua')(function* (
	argv: readonly string[],
	version: string,
	api: ApiContract | { readonly embedded: ApiContract } = { embedded: contract }
): Effect.fn.Return<number, never, CliServices> {
	const console = yield* Console;
	const detected = yield* Effect.result(
		detectOutputMode({ argv, stdoutIsTTY: console.stdoutIsTTY })
	);
	if (Result.isFailure(detected)) {
		return yield* runCli(Effect.fail(detected.failure), { mode: fallbackMode(argv) });
	}
	const mode = detected.success;
	const packageArgs = withoutOutputFlags(argv);
	const commandIndex = afterWorkspaceFlags(packageArgs);
	const command = packageArgs[commandIndex];
	return yield* withUpdateNotice(
		command === 'pkg'
			? runPackageCommand(
					[...packageArgs.slice(0, commandIndex), ...packageArgs.slice(commandIndex + 1)],
					mode
				)
			: runCommand(argv, version, api, mode),
		{ mode, version, command }
	).pipe(withCliSurface(mode));
});

/** One parsed `akua` command, other than `akua pkg`. */
const runCommand = Effect.fnUntraced(function* (
	argv: readonly string[],
	version: string,
	api: ApiContract | { readonly embedded: ApiContract },
	mode: OutputMode
): Effect.fn.Return<number, never, CliServices | Scope.Scope> {
	const console = yield* Console;
	const exitCode = yield* Ref.make(0);
	const helpPath = yield* Ref.make(Option.none<ReadonlyArray<string>>());
	const captured = capturingConsole();
	const commandContext = yield* Layer.build(
		Layer.mergeAll(
			Layer.succeed(Invocation, {
				mode,
				version,
				exitCode,
				feedbackHint: commandWord(argv) !== 'feedback'
			}),
			ApiClient.layer,
			CliConfig.layer({
				builtIns: [recordingHelp(helpPath), GlobalFlag.Version, GlobalFlag.Completions]
			}),
			CliOutput.layer(CliOutput.defaultFormatter({ colors: false })),
			BunServices.layer
		)
	);
	// Host applications can pin their own contract, including non-public operations.
	const active =
		'embedded' in api
			? yield* prepareLiveContract(api.embedded).pipe(Effect.provideContext(commandContext))
			: { api, diagnosis: yield* DiagnosticContract };
	const source = 'embedded' in api && active.api !== api.embedded ? 'live' : 'embedded';
	const root = akuaCommand(active.api);
	const outcome = yield* Command.runWith(root, {
		version,
		renderErrors: false
	})(argv).pipe(
		Effect.provideService(EffectConsole.Console, captured.console),
		Effect.provideService(DiagnosticContract, active.diagnosis),
		Effect.provideContext(commandContext),
		Effect.result
	);

	if (Result.isSuccess(outcome)) {
		// Only built-ins (help, version, completions) print through effect/cli on success.
		const text = captured.text();
		if (text !== '') {
			const help = yield* Ref.get(helpPath);
			if (Option.isSome(help)) {
				const invalid = yield* groupHelpError(root, help.value, argv, version).pipe(
					Effect.provideService(EffectConsole.Console, captured.console),
					Effect.provideContext(commandContext)
				);
				if (invalid) return yield* runCli(Effect.fail(invalid), { mode });
				yield* console.writeStdout(builtInHelp(commandName(help.value), text, mode, source));
				return 0;
			}
			yield* console.writeStdout(
				argv.includes('--version') || argv.includes('-v')
					? builtInOutput(
							'akua --version',
							`${text}API contract: ${source}\n`,
							{ version, contract: source },
							mode
						)
					: builtInOutput('akua --completions', text, { script: text }, mode)
			);
		}
		return yield* Ref.get(exitCode);
	}
	const failure = outcome.failure;
	if (failure._tag === 'ShowHelp' && failure.errors.length === 0) {
		const text = captured.text();
		yield* console.writeStdout(builtInHelp(commandName(failure.commandPath), text, mode, source));
		return 0;
	}
	const error = yield* diagnoseUsageFailure(
		toCliError(usageFailure(failure)),
		failure,
		akuaCommand
	).pipe(Effect.provideService(DiagnosticContract, active.diagnosis));
	return yield* runCli(Effect.fail(error), { mode });
}, Effect.scoped);

const helpSetting = GlobalFlag.Setting('help')({ flag: GlobalFlag.Help.flag });

const groupHelpError = Effect.fnUntraced(function* (
	root: ReturnType<typeof akuaCommand>,
	path: ReadonlyArray<string>,
	argv: readonly string[],
	version: string
) {
	const spec = CommandSpec.resolve(root, path);
	if (Option.isNone(spec) || spec.value.subcommands.length === 0 || spec.value.arguments.length > 0)
		return;

	// Help actions exit before Effect CLI reports routing errors. Parse group help
	// with the same grammar but a passive help flag and no command dispatch.
	const parsed = yield* Command.runWith(
		root.pipe(
			Command.withHandler(() => Effect.void),
			Command.withGlobalFlags([helpSetting])
		),
		{
			version,
			renderErrors: false
		}
	)(argv).pipe(Effect.provideService(CliConfig.CliConfig, { builtIns: [] }), Effect.result);
	if (
		Result.isFailure(parsed) &&
		parsed.failure._tag === 'ShowHelp' &&
		parsed.failure.errors.some((error) => error._tag === 'UnknownSubcommand')
	) {
		const group = commandName(path);
		const names = spec.value.subcommands.filter((sub) => !sub.unlisted).map((sub) => sub.name);
		return new UsageFailure({
			message: `Unknown command for ${group}. Valid subcommands: ${names.join(', ')}.`,
			help: `${group} --help`
		});
	}
	return undefined;
});

/** effect/cli's `--help`, also noting which command's help it printed. */
function recordingHelp(path: Ref.Ref<Option.Option<ReadonlyArray<string>>>) {
	return GlobalFlag.Action({
		flag: GlobalFlag.Help.flag,
		run: (value, context) =>
			GlobalFlag.Help.run(value, context).pipe(
				Effect.andThen(Ref.set(path, Option.some(context.commandPath)))
			)
	});
}

function builtInOutput(command: string, text: string, data: unknown, mode: OutputMode): string {
	return mode === 'json' ? renderSuccess({ command, data }, mode) : text;
}

function builtInHelp(command: string, text: string, mode: OutputMode, source: string): string {
	const help = `${text}\n${docsHelp}\nAPI contract: ${source}\n`;
	return builtInOutput(command, help, { help }, mode);
}

const commandName = (path: ReadonlyArray<string>) => ['akua', ...path.slice(1)].join(' ');

function usageFailure(failure: CliError.CliError): UsageFailure {
	if (failure._tag !== 'ShowHelp') return new UsageFailure({ message: failure.message });
	const command = commandName(failure.commandPath);
	return new UsageFailure({
		// A rejected value or stray positional is often a pasted secret, so none is echoed back.
		message: failure.errors
			.map((error) => {
				if (error._tag === 'InvalidValue') {
					return error.message.replace(`: "${error.value}"`, '');
				}
				if (error._tag === 'UnexpectedArgument') return `Unexpected argument for ${command}.`;
				if (error._tag === 'UnknownSubcommand') {
					return error.suggestions.length === 0
						? `Unknown command for ${command}.`
						: `Unknown command for ${command}. Did you mean ${error.suggestions.join(' or ')}?`;
				}
				return error.message;
			})
			.join('\n'),
		help: `${command} --help`
	});
}

/** `akua pkg` hands its arguments to the akuapkg executable, all but the hosted `--workspace`. */
const runPackageCommand = Effect.fnUntraced(function* (argv: readonly string[], mode: OutputMode) {
	const pkg = yield* PackageCli;
	return yield* packageArguments(argv.length === 0 ? ['--help'] : argv).pipe(
		Effect.flatMap(
			Effect.fnUntraced(function* ({ args, workspace }) {
				const publishContext = yield* Layer.build(
					packagePublishHost(workspace).pipe(
						Layer.provide(ApiClient.layer),
						Layer.provide(BunCrypto.layer)
					)
				);
				return yield* pkg
					.execute(mode === 'agent' || mode === 'json' ? [...args, '--json'] : args)
					.pipe(Effect.provideContext(publishContext));
			}, Effect.scoped)
		),
		Effect.catchTags({
			PackageCliFailure: (cause) => runCli(Effect.fail(packageCommandError(cause)), { mode }),
			UsageFailure: (failure) => runCli(Effect.fail(failure), { mode })
		})
	);
});

/** Output flags have been removed; only hosted Workspace selectors may precede `pkg`. */
function afterWorkspaceFlags(argv: readonly string[]): number {
	let index = 0;
	while (index < argv.length) {
		const flag = argv[index] ?? '';
		if (flag === '--workspace' || flag === '-w') {
			const workspace = argv[index + 1];
			if (workspace === undefined || workspace.startsWith('-')) break;
			index += 2;
		} else if (flag.startsWith('--workspace=') || flag.startsWith('-w=')) index++;
		else break;
	}
	return index;
}

/** The command word of an invocation, such as `clusters` in `akua -w team clusters list`. */
function commandWord(argv: readonly string[]): string | undefined {
	for (let index = 0; index < argv.length; index += 1) {
		const value = argv[index] ?? '';
		if (['--output', '-o', '--workspace', '-w'].includes(value)) {
			index += 1;
			continue;
		}
		if (!value.startsWith('-')) return value;
	}
	return undefined;
}

/** The output flags the mode was read from, removed so `akua --json pkg ...` reaches the toolchain. */
function withoutOutputFlags(argv: readonly string[]): string[] {
	const rest: string[] = [];
	for (let index = 0; index < argv.length; index += 1) {
		const value = argv[index] ?? '';
		if (value === '--json' || value === '--quiet' || value === '-q') continue;
		if (value === '--output' || value === '-o') {
			index += 1;
			continue;
		}
		if (value.startsWith('--output=') || value.startsWith('-o=')) continue;
		rest.push(value);
	}
	return rest;
}

function fallbackMode(argv: readonly string[]): OutputMode {
	if (argv.includes('--json')) return 'json';
	if (argv.includes('--quiet') || argv.includes('-q')) return 'quiet';
	return 'human';
}

/** An effect Console that collects what effect/cli prints until the run decides how to show it. */
function capturingConsole(): {
	readonly console: EffectConsole.Console;
	readonly text: () => string;
} {
	const lines: string[] = [];
	const write = (...args: ReadonlyArray<unknown>) => {
		lines.push(args.map(String).join(' '));
	};
	const ignore = () => {};
	return {
		console: {
			assert: ignore,
			clear: ignore,
			count: ignore,
			countReset: ignore,
			debug: write,
			dir: write,
			dirxml: write,
			error: write,
			group: ignore,
			groupCollapsed: ignore,
			groupEnd: ignore,
			info: write,
			log: write,
			table: write,
			time: ignore,
			timeEnd: ignore,
			timeLog: ignore,
			trace: write,
			warn: write
		},
		text: () => (lines.length === 0 ? '' : `${lines.join('\n')}\n`)
	};
}
