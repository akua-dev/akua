import { type HostAssets, runAkuapkgWith } from '@akua-dev/sdk/cli';
import { constant as discardError } from 'effect/Function';
import { BunCrypto, BunServices } from '@effect/platform-bun';
import {
	Clock,
	Effect,
	FileSystem,
	Layer,
	Option,
	Path,
	PlatformError,
	Predicate,
	Redacted,
	Schema,
	Stdio,
	Stream
} from 'effect';
import { Digest, SecureRandom } from 'effect/crypto';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { AkuaHttpClientLive } from './http-client-live';
import { InstallationLive } from './installation-live';
import {
	Browser,
	BrowserFailure,
	CachedClusterToken,
	type CliServices,
	type ClusterTokenKey,
	clusterTokenUsableUntil,
	Console,
	Http,
	HttpFailure,
	Kubeconfig,
	KubeconfigFailure,
	Process,
	PackageCli,
	PackageCliFailure,
	PublicInput,
	PublicInputFailure,
	PublicOutput,
	PublicOutputFailure,
	SecureConfig,
	SecureConfigFailure,
	StoredWorkspace
} from './services';

const CONFIG_FILE_MODE = 0o600;
const CONFIG_DIR_MODE = 0o700;
const MAX_DEVICE_RESPONSE_SIZE = 16_384;
/** Beside the config file, so a profile (`AKUA_CONFIG_DIR`) has its own cache. */
const CLUSTER_TOKEN_FILE = 'cluster-tokens.json';

/**
 * One credential's cluster tokens, by `<workspace>/<cluster>`. `account` is
 * the SHA-256 of the credential that obtained them: the CLI cannot name the
 * account without asking the API, and one credential belongs to one account.
 */
const ClusterTokenFile = Schema.fromJsonString(
	Schema.Struct({
		account: Schema.String,
		tokens: Schema.Record(Schema.String, CachedClusterToken)
	})
);
type ClusterTokens = (typeof ClusterTokenFile.Type)['tokens'];

/** The config file is not a JSON object. */
class ConfigParseFailure extends Schema.TaggedError<
	ConfigParseFailure,
	{ readonly brand: unique symbol }
>()('ConfigParseFailure', {
	message: Schema.String
}) {}

/** The device-login HTTP service over the shared CLI HTTP client. */
const deviceHttpLayer = Layer.effect(
	Http,
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient;
		const postJson = Effect.fn('Http.postJson')(
			function* (request: {
				readonly url: string;
				readonly body: Readonly<Record<string, string>>;
			}) {
				const response = yield* HttpClientRequest.post(request.url).pipe(
					HttpClientRequest.bodyJson(request.body),
					Effect.flatMap(client.execute)
				);
				const text = yield* response.text;
				if (text.length > MAX_DEVICE_RESPONSE_SIZE) {
					return yield* new HttpFailure({ cause: new Error('Device response is too large.') });
				}
				const body = yield* Effect.try({
					try: (): unknown => (text === '' ? {} : JSON.parse(text)),
					catch: (cause) => new HttpFailure({ cause })
				});
				return { status: response.status, body };
			},
			Effect.mapError((cause) =>
				cause._tag === 'HttpFailure' ? cause : new HttpFailure({ cause })
			)
		);
		return Http.of({ postJson });
	})
);

export function HttpLive(cliVersion: string): Layer.Layer<Http> {
	return deviceHttpLayer.pipe(Layer.provide(AkuaHttpClientLive(cliVersion)));
}

/** The platform's URL opener. */
const browserCommand = (url: string): readonly [string, ...string[]] =>
	process.platform === 'darwin'
		? ['open', url]
		: process.platform === 'win32'
			? ['cmd', '/c', 'start', '', url]
			: ['xdg-open', url];

const browserLayer = Layer.effect(
	Browser,
	Effect.gen(function* () {
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
		const launch = Effect.fn('Browser.launch')(
			function* (url: string) {
				const [command, ...args] = browserCommand(url);
				const exitCode = yield* spawner.exitCode(
					ChildProcess.make(command, args, { stdout: 'ignore', stderr: 'ignore' })
				);
				if (exitCode !== 0) {
					return yield* new BrowserFailure({ cause: new Error('Browser launch failed.') });
				}
			},
			Effect.catchTag('PlatformError', (cause) => Effect.fail(new BrowserFailure({ cause })))
		);
		return Browser.of({ launch });
	})
);

const processLayer = Layer.succeed(Process, {
	awaitSignal: Effect.callback((resume) => {
		const cancel = () => resume(Effect.void);
		process.once('SIGINT', cancel);
		process.once('SIGTERM', cancel);
		return Effect.sync(() => {
			process.removeListener('SIGINT', cancel);
			process.removeListener('SIGTERM', cancel);
		});
	})
});

const consoleLayer = Layer.effect(
	Console,
	Effect.gen(function* () {
		const stdio = yield* Stdio.Stdio;
		const write = (sink: ReturnType<Stdio.Stdio['stdout']>) => (value: string) =>
			Stream.make(value).pipe(Stream.run(sink), Effect.orDie);
		return Console.of({
			stdoutIsTTY: yield* stdio.stdoutIsTerminal,
			stdinIsTTY: yield* stdio.stdinIsTerminal,
			writeStdout: write(stdio.stdout()),
			writeStdoutBytes: (value) =>
				Stream.make(value).pipe(Stream.run(stdio.stdout()), Effect.orDie),
			writeStderr: write(stdio.stderr())
		});
	})
);

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === 'NotFound';

export const SecureConfigLayer = Layer.effect(
	SecureConfig,
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const crypto = yield* SecureRandom.SecureRandom;
		const digest = yield* Digest.Digest;

		/** The config file as a JSON object; a missing file is an empty one. */
		const readConfig = Effect.fnUntraced(function* (configPath: string) {
			const raw = yield* fs.readFileString(configPath).pipe(
				// A missing config file starts with an empty config; all other read errors propagate.
				Effect.catchIf(isNotFound, discardError(Effect.succeed('{}')))
			);
			const value = yield* Effect.try({
				try: (): unknown => JSON.parse(raw),
				// JSON parser diagnostics can quote stored credentials; retain only this fixed boundary error.
				catch: discardError(new ConfigParseFailure({ message: 'Akua config is not valid JSON.' }))
			});
			if (!Predicate.isObject(value)) {
				return yield* new ConfigParseFailure({ message: 'Akua config must be a JSON object.' });
			}
			return value;
		});

		/** Atomic replace: a user-only temporary file renamed over `file`. */
		const writePrivate = Effect.fnUntraced(function* (file: string, text: string) {
			const directory = path.dirname(file);
			const temporary = path.join(
				directory,
				`.${path.basename(file)}.${yield* crypto.uuidV4()}.tmp`
			);
			yield* Effect.gen(function* () {
				yield* fs.makeDirectory(directory, { recursive: true, mode: CONFIG_DIR_MODE });
				yield* fs.chmod(directory, CONFIG_DIR_MODE);
				yield* fs.writeFileString(temporary, text, { mode: CONFIG_FILE_MODE, flag: 'wx' });
				yield* fs.chmod(temporary, CONFIG_FILE_MODE);
				yield* fs.rename(temporary, file);
				yield* fs.chmod(file, CONFIG_FILE_MODE);
			}).pipe(Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)));
		});

		const writeConfig = (configPath: string, config: Record<string, unknown>) =>
			writePrivate(configPath, `${JSON.stringify(config, null, 2)}\n`);

		const clusterTokenFile = (configPath: string) =>
			path.join(path.dirname(configPath), CLUSTER_TOKEN_FILE);

		/** Signing in or out ends every cached cluster token, whoever's it was. */
		const discardClusterTokens = (configPath: string) =>
			fs.remove(clusterTokenFile(configPath), { force: true });

		const entryOf = (key: ClusterTokenKey) => `${key.workspaceId}/${key.clusterId}`;
		const accountOf = (key: ClusterTokenKey) =>
			digest.digestHex(Digest.sha256, new TextEncoder().encode(Redacted.value(key.account)));

		/**
		 * The tokens this credential cached. A missing, unreadable or malformed
		 * file, or another credential's, holds none: the caller asks the API.
		 */
		const readClusterTokens = (configPath: string, account: string): Effect.Effect<ClusterTokens> =>
			fs.readFileString(clusterTokenFile(configPath)).pipe(
				Effect.flatMap(Schema.decodeEffect(ClusterTokenFile)),
				Effect.map((cache) => (cache.account === account ? cache.tokens : {})),
				// Decoding diagnostics can quote a token; no part of a bad cache is kept.
				Effect.orElseSucceed(() => ({}))
			);

		const failure =
			(operation: SecureConfigFailure['operation'], configPath: string) => (cause: unknown) =>
				new SecureConfigFailure({ operation, path: configPath, cause });

		return SecureConfig.of({
			readToken: (configPath) =>
				readConfig(configPath).pipe(
					Effect.map((config) =>
						Predicate.isString(config.token) && config.token !== '' ? config.token : undefined
					),
					Effect.mapError(failure('read', configPath))
				),
			saveToken: (configPath, token) =>
				readConfig(configPath).pipe(
					Effect.flatMap((config) => {
						// Opaque tokens cannot establish account equality. A new credential must choose again.
						const cleared = config.token !== token && Object.hasOwn(config, 'workspace');
						const { workspace, ...remaining } = config;
						return writeConfig(configPath, {
							...remaining,
							...(!cleared && workspace !== undefined ? { workspace } : {}),
							token
						}).pipe(Effect.as(cleared));
					}),
					Effect.tap(() => discardClusterTokens(configPath)),
					Effect.mapError(failure('write', configPath))
				),
			removeToken: (configPath) =>
				readConfig(configPath).pipe(
					Effect.matchEffect({
						// An unreadable file is removed; one without a token is left alone.
						onFailure: (cause) =>
							cause._tag === 'PlatformError' && isNotFound(cause)
								? Effect.succeed(false)
								: fs.remove(configPath, { force: true }).pipe(Effect.as(true)),
						onSuccess: (config) => {
							if (!Object.hasOwn(config, 'token')) return Effect.succeed(false);
							const { token, ...remaining } = config;
							return writeConfig(configPath, remaining).pipe(
								Effect.as(Predicate.isString(token) && token !== '')
							);
						}
					}),
					Effect.tap(() => discardClusterTokens(configPath)),
					Effect.mapError(failure('remove', configPath))
				),
			readWorkspace: (configPath) =>
				readConfig(configPath).pipe(
					Effect.map((config) =>
						Option.getOrUndefined(Schema.decodeUnknownOption(StoredWorkspace)(config.workspace))
					),
					Effect.mapError(failure('read', configPath))
				),
			saveWorkspace: (configPath, workspace) =>
				readConfig(configPath).pipe(
					Effect.flatMap((config) => writeConfig(configPath, { ...config, workspace })),
					Effect.mapError(failure('write', configPath))
				),
			removeWorkspace: (configPath) =>
				readConfig(configPath).pipe(
					Effect.flatMap((config) => {
						if (!Object.hasOwn(config, 'workspace')) return Effect.succeed(false);
						const { workspace: _workspace, ...remaining } = config;
						return writeConfig(configPath, remaining).pipe(Effect.as(true));
					}),
					Effect.mapError(failure('remove', configPath))
				),
			readClusterToken: (configPath, key) =>
				accountOf(key).pipe(
					Effect.flatMap((account) => readClusterTokens(configPath, account)),
					Effect.map((tokens) => Option.fromUndefinedOr(tokens[entryOf(key)]))
				),
			saveClusterToken: (configPath, key, token) =>
				Effect.gen(function* () {
					const account = yield* accountOf(key);
					const now = (yield* Clock.currentTimeMillis) / 1000;
					const kept = Object.fromEntries(
						Object.entries(yield* readClusterTokens(configPath, account)).filter(
							([, cached]) => cached.issued_at <= now && now < clusterTokenUsableUntil(cached)
						)
					);
					const text = yield* Schema.encodeEffect(ClusterTokenFile)({
						account,
						tokens: { ...kept, [entryOf(key)]: token }
					});
					yield* writePrivate(clusterTokenFile(configPath), `${text}\n`);
				}).pipe(Effect.mapError(failure('write', clusterTokenFile(configPath))))
		});
	})
);

export const PublicInputLayer = Layer.effect(
	PublicInput,
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const stdio = yield* Stdio.Stdio;
		return PublicInput.of({
			read: (source) =>
				(source === '-'
					? stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)
					: fs.readFileString(source)
				).pipe(Effect.mapError((cause) => new PublicInputFailure({ cause }))),
			readBytes: (source) =>
				(source === '-' ? Stream.mkUint8Array(stdio.stdin) : fs.readFile(source)).pipe(
					Effect.mapError((cause) => new PublicInputFailure({ cause }))
				)
		});
	})
);

const publicOutputLayer = Layer.effect(
	PublicOutput,
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		return PublicOutput.of({
			writeFile: (path, bytes) =>
				Effect.gen(function* () {
					let written = 0;
					yield* bytes.pipe(
						Stream.tap((chunk) => Effect.sync(() => void (written += chunk.length))),
						Stream.run(fs.sink(path)),
						Effect.mapError((error) =>
							Predicate.isTagged(error, 'PlatformError') ? new PublicOutputFailure({}) : error
						)
					);
					return written;
				})
		});
	})
);

/**
 * `akua pkg` as release builds run it: the package toolchain in this process,
 * over the Wasmtime addon and precompiled engines the executable embeds.
 */
export const EmbeddedPackageCli = (assets: HostAssets, version: string) =>
	Layer.effect(
		PackageCli,
		Effect.gen(function* () {
			const platform = yield* Layer.build(Layer.mergeAll(BunServices.layer, BunCrypto.layer));
			return PackageCli.of({
				execute: (args) =>
					runAkuapkgWith(args, { name: 'akua pkg', version, assets }).pipe(
						Effect.provideContext(platform),
						Effect.mapError((cause) => new PackageCliFailure({ cause }))
					)
			});
		})
	);

export const KubeconfigLayer = Layer.effect(
	Kubeconfig,
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		return Kubeconfig.of({
			update: Effect.fnUntraced(function* (file, change) {
				const raw = yield* fs.readFileString(file).pipe(
					// An absent kubeconfig is the normal first-write case.
					Effect.catchIf(isNotFound, discardError(Effect.succeed(''))),
					Effect.mapError((cause) => new KubeconfigFailure({ reason: 'read', cause }))
				);
				const parsed: unknown = yield* Effect.try({
					try: () => (raw.trim() === '' ? {} : Bun.YAML.parse(raw)),
					catch: (cause) => new KubeconfigFailure({ reason: 'parse', cause })
				});
				const document = parsed ?? {};
				if (!Predicate.isObject(document) || Array.isArray(document))
					return yield* new KubeconfigFailure({ reason: 'parse' });
				const text = Bun.YAML.stringify(change({ ...document }), null, 2);
				yield* fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(
					Effect.andThen(fs.writeFileString(file, text, { mode: 0o600 })),
					Effect.mapError((cause) => new KubeconfigFailure({ reason: 'write', cause }))
				);
			})
		});
	})
);

/**
 * `akua pkg` from a source checkout, which has no embedded engines: the
 * `akuapkg` executable from PATH, with the terminal and exit code passed
 * through and presenting itself as `akua pkg`.
 */
export const PackageCliLayer = Layer.effect(
	PackageCli,
	Effect.gen(function* () {
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
		return PackageCli.of({
			execute: (args) =>
				spawner
					.exitCode(
						ChildProcess.make('akuapkg', args, {
							stdin: 'inherit',
							stdout: 'inherit',
							stderr: 'inherit',
							extendEnv: true,
							env: { AKUAPKG_PROGRAM_NAME: 'akua pkg' }
						})
					)
					.pipe(
						Effect.map(Number),
						Effect.mapError((cause) => new PackageCliFailure({ cause }))
					)
		});
	})
);

export type CliPlatform =
	| ChildProcessSpawner.ChildProcessSpawner
	| Digest.Digest
	| SecureRandom.SecureRandom
	| FileSystem.FileSystem
	| Path.Path
	| Stdio.Stdio;

export function CliLive(
	cliVersion: string,
	packageCli: Layer.Layer<PackageCli, never, CliPlatform> = PackageCliLayer
): Layer.Layer<CliServices, never, CliPlatform> {
	return Layer.mergeAll(
		deviceHttpLayer,
		browserLayer,
		processLayer,
		consoleLayer,
		SecureConfigLayer,
		PublicInputLayer,
		publicOutputLayer,
		KubeconfigLayer,
		InstallationLive({
			execPath: process.execPath,
			platform: process.platform,
			arch: process.arch
		}),
		packageCli
	).pipe(Layer.provideMerge(AkuaHttpClientLive(cliVersion)));
}
