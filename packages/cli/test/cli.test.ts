import { expect, layer } from '@effect/vitest';
import { BunCrypto, BunServices } from '@effect/platform-bun';
import {
	Cause,
	Deferred,
	Exit,
	Scope,
	Fiber,
	ConfigProvider,
	Effect,
	FileSystem,
	Layer,
	Option,
	Path
} from 'effect';

import { main, VERSION } from '../src/bin/akua';
import { contract } from '../src/generated/contract.gen';
import { renderSuccess } from '../src/runtime/render';
import { CliLive } from '../src/runtime/services-live';
import {
	BrowserFailure,
	HttpFailure,
	Console,
	PackageCli,
	PackageCliFailure,
	SecureConfig
} from '../src/runtime/services';
import { runAuthView } from './auth-test-layer';
import { runAkua } from './run-akua';
import { runAkua as runFakeAkua, temporaryHome } from './fake-api';
import { FetchHttpClient } from 'effect/http';
import { PublishHost } from '@akua-dev/sdk/publish-host';
import { packagePublishHost } from '../src/cli/package-publish';
import { ApiClient } from '../src/api/client';
import { SecureConfigLayer } from '../src/runtime/services-live';

layer(
	SecureConfigLayer.pipe(Layer.provideMerge(Layer.mergeAll(BunServices.layer, BunCrypto.layer)))
)((it) => {
	it.effect('sanitizes credential-bearing JSON diagnostics at the secure-config boundary', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const directory = yield* fs.makeTempDirectoryScoped();
			const path = `${directory}/config.json`;
			const canary = 'private-stored-token-canary';
			yield* fs.writeFileString(path, `{"token":"${canary}", "broken": unquoted}`);
			const failure = yield* SecureConfig.use((config) => config.readToken(path)).pipe(Effect.flip);
			expect(failure.cause).toMatchObject({
				_tag: 'ConfigParseFailure',
				message: 'Akua config is not valid JSON.'
			});
			expect(Cause.pretty(Cause.fail(failure))).not.toContain(canary);
		})
	);

	it.effect(
		'reports every unresolvable image of a failed hosted publication with its resolve command',
		() =>
			Effect.gen(function* () {
				const home = yield* temporaryHome;
				const violations = [
					...Array.from({ length: 30 }, (_, index) => ({
						type: 'image-unresolvable',
						subject: `pkg.akua.dev/ws_builder/images/ghcr-acme/app-${index}:1`,
						description: `ghcr.io: MANIFEST_UNKNOWN: app-${index} not found`
					})),
					{
						type: 'image-unresolvable',
						subject: `pkg.akua.dev/ws_builder/images/gone/web@sha256:${'a'.repeat(64)}`,
						description: 'Upstream gone does not exist'
					}
				];
				const fetch = Object.assign(
					(input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
						const path = new URL(new Request(input, init).url).pathname;
						if (path.endsWith('/registry/upstreams/gone'))
							return Promise.resolve(Response.json({ code: 'NOT_FOUND' }, { status: 404 }));
						return Promise.resolve(
							Response.json(
								path.endsWith('/registry/upstreams/ghcr-acme')
									? { upstream_id: 'ghcr-acme', host: 'ghcr.io', path: 'acme' }
									: path.endsWith('/packages')
										? { id: 'pkg_fixture', versions: [] }
										: path.endsWith('/versions')
											? { id: 'op_fixture' }
											: {
													done: true,
													state: 'FAILED',
													error: {
														reason: 'image-unresolvable',
														message: 'Truncated summary',
														violations
													}
												}
							)
						);
					},
					globalThis.fetch
				);
				const publishContext = yield* Layer.build(
					packagePublishHost(Option.none()).pipe(
						Layer.provide(ApiClient.layer),
						Layer.provide(FetchHttpClient.layer)
					)
				);
				const failure = yield* Effect.gen(function* () {
					const host = yield* PublishHost;
					const prepared = yield* host.prepare({
						name: 'web',
						version: '1.0.0',
						archiveSize: 10,
						layerDigest: `sha256:${'b'.repeat(64)}`,
						idempotencyKey: Option.none()
					});
					return yield* prepared.complete.pipe(Effect.flip);
				}).pipe(
					Effect.provideContext(publishContext),

					Effect.provideService(FetchHttpClient.Fetch, fetch),

					Effect.provideService(
						ConfigProvider.ConfigProvider,
						ConfigProvider.fromEnvRecord({
							HOME: home,
							AKUA_API_TOKEN: 'fixture-token',
							AKUA_WORKSPACE: 'ws_fixture'
						})
					)
				);
				for (const violation of violations)
					expect(failure.message).toContain(`${violation.subject}: ${violation.description}`);
				expect(failure.error.suggestion).toContain(
					'akua registry resolve-image ghcr-acme --image ghcr.io/acme/app-29:1'
				);
				expect(failure.error.suggestion).toContain('akua registry list-upstreams');
			})
	);
});
/** An empty environment, so the test runner's own variables do not pick the output mode. */
const noEnvironment = ConfigProvider.fromEnvRecord({});

layer(Layer.mergeAll(BunServices.layer, BunCrypto.layer))('config directory selection', (it) => {
	const run = Effect.fn('configCommand')(function* (
		argv: readonly string[],
		env: Record<string, string>,
		inputs?: Record<string, string>
	) {
		return yield* runFakeAkua(argv, {
			env,
			inputs,
			tty: true,
			api: () => ({ body: { user: { id: 'user_fixture', name: 'Fixture' } } })
		});
	});

	const cases: ReadonlyArray<{
		name: string;
		env: Record<string, string>;
		selected: string;
	}> = [
		{ name: 'keeps the HOME default', env: { HOME: 'home' }, selected: 'home/.config/akua' },
		{
			name: 'uses XDG before HOME',
			env: { HOME: 'home', XDG_CONFIG_HOME: 'xdg' },
			selected: 'xdg/akua'
		},
		{
			name: 'uses the explicit directory before XDG and HOME',
			env: { HOME: 'home', XDG_CONFIG_HOME: 'xdg', AKUA_CONFIG_DIR: 'profile' },
			selected: 'profile'
		},
		{ name: 'uses XDG without HOME', env: { XDG_CONFIG_HOME: 'xdg' }, selected: 'xdg/akua' },
		{
			name: 'uses the explicit directory without HOME',
			env: { AKUA_CONFIG_DIR: 'profile' },
			selected: 'profile'
		},
		{
			name: 'ignores empty overrides',
			env: { HOME: 'home', XDG_CONFIG_HOME: '', AKUA_CONFIG_DIR: '' },
			selected: 'home/.config/akua'
		},
		{
			name: 'uses XDG when the explicit override is empty',
			env: { XDG_CONFIG_HOME: 'xdg', AKUA_CONFIG_DIR: '' },
			selected: 'xdg/akua'
		}
	];

	for (const { name, env, selected } of cases) {
		it.effect(name, () =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const path = yield* Path.Path;
				const root = yield* fs.makeTempDirectoryScoped();
				const environment = Object.fromEntries(
					Object.entries(env).map(([key, value]) => [
						key,
						value === '' ? '' : path.join(root, value)
					])
				);
				const selectedPath = path.join(root, selected, 'config.json');
				for (const directory of ['home/.config/akua', 'xdg/akua', 'profile']) {
					yield* fs.makeDirectory(path.join(root, directory), { recursive: true });
					yield* fs.writeFileString(
						path.join(root, directory, 'config.json'),
						JSON.stringify({
							token: `fixture-${directory}`,
							workspace: { id: 'ws_fixture', name: directory },
							profile: directory
						})
					);
				}
				const status = yield* run(['auth', 'status', '--json'], environment);
				expect(status.exitCode).toBe(0);
				expect(JSON.parse(status.stdout)).toMatchObject({
					data: { authenticated: true, source: 'config', config_path: selectedPath }
				});
				expect(status.stdout).not.toContain('fixture-');
				const workspace = yield* run(['workspaces', 'current', '--json'], environment);
				expect(workspace.exitCode).toBe(0);
				expect(JSON.parse(workspace.stdout)).toMatchObject({
					data: { id: 'ws_fixture', name: selected, source: 'config' }
				});
				const human = yield* run(['auth', 'status', '--output', 'human'], environment);
				expect(human.exitCode).toBe(0);
				expect(human.stdout).toContain(selectedPath);
				expect(human.stdout).not.toContain('fixture-');

				const login = yield* run(['auth', 'login', '--token-file', '-', '--json'], environment, {
					'-': 'fixture-new-token'
				});
				expect(login.exitCode).toBe(0);
				expect(JSON.parse(yield* fs.readFileString(selectedPath))).toEqual({
					token: 'fixture-new-token',
					profile: selected
				});
				const logout = yield* run(['auth', 'logout', '--json'], environment);
				expect(logout.exitCode).toBe(0);
				expect(JSON.parse(yield* fs.readFileString(selectedPath))).toEqual({
					profile: selected
				});
				for (const directory of ['home/.config/akua', 'xdg/akua', 'profile'].filter(
					(value) => value !== selected
				)) {
					expect(
						JSON.parse(yield* fs.readFileString(path.join(root, directory, 'config.json')))
					).toMatchObject({ token: `fixture-${directory}` });
				}
			})
		);
	}

	it.effect('does not fall back to another login when the selected config is missing', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const home = yield* fs.makeTempDirectoryScoped();
			const legacy = path.join(home, '.config', 'akua');
			yield* fs.makeDirectory(legacy, { recursive: true });
			yield* fs.writeFileString(
				path.join(legacy, 'config.json'),
				JSON.stringify({ token: 'fixture-legacy-token' })
			);
			const env = { HOME: home, AKUA_CONFIG_DIR: path.join(home, 'new-profile') };
			const result = yield* run(['auth', 'status', '--json'], env);
			expect(result.exitCode).toBe(0);
			expect(JSON.parse(result.stdout)).toMatchObject({
				data: {
					authenticated: false,
					source: 'none',
					config_path: path.join(env.AKUA_CONFIG_DIR, 'config.json')
				}
			});
			const human = yield* run(['auth', 'status', '--output', 'human'], env);
			expect(human.stdout).toContain(path.join(env.AKUA_CONFIG_DIR, 'config.json'));
			const overridden = yield* run(['auth', 'status', '--json'], {
				...env,
				AKUA_API_TOKEN: 'fixture-env-token'
			});
			expect(JSON.parse(overridden.stdout)).toMatchObject({
				data: { authenticated: true, source: 'env' }
			});
			expect(overridden.stdout).not.toContain('fixture-env-token');
		})
	);
});

layer(
	CliLive(VERSION).pipe(Layer.provideMerge(Layer.mergeAll(BunServices.layer, BunCrypto.layer)))
)('akua entrypoint', (it) => {
	it.effect('embeds package help under the akua pkg invocation', () =>
		Effect.gen(function* () {
			const calls: Array<readonly string[]> = [];
			const run = (argv: readonly string[]) =>
				main(argv).pipe(
					Effect.provideService(ConfigProvider.ConfigProvider, noEnvironment),
					Effect.provideService(PackageCli, {
						execute: (args) =>
							Effect.sync(() => {
								calls.push(args);
								return 0;
							})
					}),
					Effect.provideService(Console, {
						stdoutIsTTY: true,
						stdinIsTTY: false,
						writeStderr: () => Effect.void,
						writeStdoutBytes: () => Effect.void,
						writeStdout: () => Effect.void
					})
				);

			expect(yield* run(['pkg'])).toBe(0);
			expect(yield* run(['pkg', 'render', '--help'])).toBe(0);
			expect(calls).toEqual([['--help'], ['render', '--help']]);
		})
	);

	it.effect('normalizes root output flags before dispatching package commands', () =>
		Effect.gen(function* () {
			const calls: Array<readonly string[]> = [];
			const run = (argv: readonly string[]) =>
				main(argv).pipe(
					Effect.provideService(ConfigProvider.ConfigProvider, noEnvironment),
					Effect.provideService(PackageCli, {
						execute: (args) =>
							Effect.sync(() => {
								calls.push(args);
								return 0;
							})
					})
				);

			expect(yield* run(['--json', 'pkg', 'version'])).toBe(0);
			expect(yield* run(['pkg', 'version', '--output', 'json'])).toBe(0);
			expect(calls).toEqual([
				['version', '--json'],
				['version', '--json']
			]);
		})
	);

	it.effect('renders package loader failures through the Effect error boundary', () =>
		Effect.gen(function* () {
			const stdout: string[] = [];
			const exitCode = yield* main(['pkg', 'version']).pipe(
				Effect.provideService(ConfigProvider.ConfigProvider, noEnvironment),
				Effect.provideService(PackageCli, {
					execute: () => Effect.fail(new PackageCliFailure({ cause: new Error('native detail') }))
				}),
				Effect.provideService(Console, {
					stdoutIsTTY: false,
					stdinIsTTY: false,
					writeStderr: () => Effect.void,
					writeStdoutBytes: () => Effect.void,
					writeStdout: (value) =>
						Effect.sync(() => {
							stdout.push(value);
						})
				})
			);

			expect(exitCode).toBe(1);
			expect(stdout.join('\n')).toContain('AKUA_PACKAGE_UNAVAILABLE');
			expect(stdout.join('\n')).not.toContain('native detail');
		})
	);

	it.effect('uses Effect CLI to describe the interactive command tree', () =>
		Effect.gen(function* () {
			const root = yield* runAkua([]);
			const auth = yield* runAkua(['auth', '--help']);

			expect(root.exitCode).toBe(0);
			expect(root.stdout).toContain('SUBCOMMANDS');
			expect(root.stdout).toContain('auth');
			expect(root.stdout).toContain('commands');
			expect(root.stdout).toContain('pkg');
			for (const resource of contract.resources) {
				expect(root.stdout).toContain(resource.name);
			}

			expect(auth.exitCode).toBe(0);
			expect(auth.stdout).toContain('login');
			expect(auth.stdout).toContain('Sign in with your browser');
		})
	);

	it.effect('returns a usage exit code when Effect CLI rejects interactive input', () =>
		Effect.gen(function* () {
			const invalid = yield* runAkua(['commands', '--not-a-real-flag']);

			expect(invalid.exitCode).toBe(2);
			expect(invalid.stdout).toContain('type: usage_error');
			expect(invalid.stdout).toContain('code: AKUA_USAGE_ERROR');
			expect(invalid.stdout).toContain('--not-a-real-flag');
		})
	);

	it.effect('home and help lead with the human journey and keep machine output parseable', () =>
		Effect.gen(function* () {
			const home = yield* runAkua([]);
			const help = yield* runAkua(['--help']);
			const version = yield* runAkua(['--version', '--json']);

			expect(home.exitCode).toBe(0);
			expect(home.stdout).toBe(help.stdout);
			expect(help.stdout).toContain('akua auth login');
			expect(help.stdout).toContain('akua workspaces use my-team');
			expect(help.stdout).toContain('pkg');
			expect(help.stdout).toContain('--workspace, -w');
			expect(JSON.parse(version.stdout)).toEqual({
				status: 'ok',
				command: 'akua --version',
				data: { version: VERSION, contract: 'embedded' }
			});
		})
	);

	it.effect('documents the generated packages list command', () =>
		Effect.gen(function* () {
			const { stdout, exitCode } = yield* runFakeAkua(['packages', 'list', '--help']);
			expect(exitCode).toBe(0);
			expect(stdout).toContain('akua packages list');
			expect(stdout).toContain('--limit');
			expect(stdout).toContain('--cursor');
			const group = yield* runFakeAkua(['packages', '--help']);
			expect(group.stdout).toMatch(/\blist\b/u);
		})
	);

	it.effect('lists workspace packages with their latest version in text and JSON', () =>
		Effect.gen(function* () {
			const body = {
				data: [{ id: 'pkg_web', name: 'Web', latest_version: '1.2.3' }],
				has_more: true,
				next_cursor: 'after-web'
			};
			const options = {
				env: { HOME: yield* temporaryHome, AKUA_API_TOKEN: 'fixture' },
				api: () => ({ body }),
				tty: true
			};
			const args = ['packages', 'list', '-w', 'ws_fixture', '--limit', '1'];
			const text = yield* runFakeAkua(args, options);
			expect(text.exitCode).toBe(0);
			expect(text.stdout).toContain('LATEST VERSION');
			expect(text.stdout).toMatch(/pkg_web\s+Web\s+1\.2\.3/u);
			expect(text.stdout).toContain('--cursor after-web');
			const json = yield* runFakeAkua([...args, '--cursor', 'previous', '--json'], options);
			expect(JSON.parse(json.stdout)).toMatchObject({ status: 'ok', data: body });
			expect(json.requests).toHaveLength(1);
			expect(json.requests[0]).toMatchObject({
				method: 'GET',
				headers: { 'akua-context': 'ws_fixture' }
			});
			expect(json.requests[0]?.url.pathname).toBe('/v1/packages');
			expect(json.requests[0]?.url.searchParams.get('limit')).toBe('1');
			expect(json.requests[0]?.url.searchParams.get('cursor')).toBe('previous');
		})
	);

	it.effect('rejects help for an unknown workspace subcommand', () =>
		Effect.gen(function* () {
			const human = yield* runAkua(['workspaces', 'delete', '--help', '--output', 'human']);
			expect(human.exitCode).toBe(2);
			const diagnostic = human.stderr + human.stdout;
			expect(diagnostic).toContain('Unknown command for akua workspaces.');
			expect(diagnostic).toContain('create');
			expect(diagnostic).toContain('current');

			const json = yield* runAkua(['-w', 'team', 'workspace', 'delete', '-h', '--json']);
			expect(json.exitCode).toBe(2);
			expect(JSON.parse(json.stdout)).toMatchObject({
				error: {
					type: 'usage_error',
					code: 'AKUA_USAGE_ERROR',
					message: expect.stringMatching(/Unknown command for akua workspaces\..*create.*current/)
				}
			});
		})
	);

	it.effect('keeps group aliases, valid subcommands and positional help intact', () =>
		Effect.gen(function* () {
			const group = yield* runAkua(['workspaces', '--help']);
			const alias = yield* runAkua(['workspace', '-w', 'team', '-h']);
			expect(group.exitCode).toBe(0);
			expect(alias.exitCode).toBe(0);
			expect(alias.stdout).toBe(group.stdout);
			const create = yield* runAkua(['workspaces', 'create', '--help']);
			expect(create.exitCode).toBe(0);
			expect(create.stdout).toContain('akua workspaces create');
			const docs = yield* runAkua(['docs', 'quickstart', '--help']);
			expect(docs.exitCode).toBe(0);
			expect(docs.stdout).toContain('akua docs');
		})
	);

	it.effect('shows command-specific help before parsing commands filters', () =>
		Effect.gen(function* () {
			const { stdout, exitCode } = yield* runAkua(['commands', '--help']);

			expect(exitCode).toBe(0);
			expect(stdout).toContain('akua commands [flags]');
			expect(stdout).toContain('--operation-id string');
			expect(stdout).not.toContain('akua auth login');
		})
	);

	it.effect('discovers generated input requirements before executing an operation', () =>
		Effect.gen(function* () {
			const { stdout, exitCode } = yield* runAkua([
				'commands',
				'--operation-id',
				'packages.getVersionInputs',
				'--json'
			]);

			expect(exitCode).toBe(0);
			const payload = JSON.parse(stdout);
			expect(payload).toMatchObject({
				data: [
					{
						operation_id: 'packages.getVersionInputs',
						input: {
							parameters: [
								{ name: 'id', in: 'path', required: true },
								{ name: 'version_id', in: 'path', required: true },
								{ name: 'akua-context', in: 'header', required: false }
							],
							example: { path: { id: '<id>', version_id: '<version_id>' } }
						}
					}
				]
			});
			expect(payload.data[0].usage).toBe('akua packages get-version-inputs <id> <version_id>');
			expect(payload.next_steps[0]).toEqual({
				command: 'akua packages get-version-inputs <id> <version_id>'
			});
		})
	);

	it.effect('shows browser/device login options in auth help', () =>
		Effect.gen(function* () {
			const { stdout, exitCode } = yield* runAkua(['auth', 'login', '--help']);

			expect(exitCode).toBe(0);
			expect(stdout).toContain('akua auth login [flags]');
			expect(stdout).toContain('--no-browser');
			expect(stdout).toContain('Sign in with your browser');
		})
	);

	it.effect('fails loudly on unknown flags', () =>
		Effect.gen(function* () {
			const { stdout, exitCode } = yield* runAkua(['commands', '--bogus', '--output', 'json']);
			expect(exitCode).toBe(2);
			expect(JSON.parse(stdout)).toMatchObject({
				error: {
					type: 'usage_error',
					code: 'AKUA_USAGE_ERROR',
					message: 'Unrecognized flag: --bogus in command akua commands'
				}
			});
		})
	);

	it.effect('does not expose provider-specific commands in help or routing', () =>
		Effect.gen(function* () {
			const { stdout, exitCode } = yield* runAkua(['--help', '--json']);

			expect(exitCode).toBe(0);
			expect(stdout).not.toContain('agent-os');
			expect(stdout).not.toContain('hcloud');
			expect(stdout).not.toContain('token-file');

			const unknown = yield* runAkua(['agent-os', 'load-hcloud-provider', '--json']);
			expect(unknown.exitCode).toBe(2);
			expect(JSON.parse(unknown.stdout)).toMatchObject({
				error: {
					type: 'usage_error',
					code: 'AKUA_USAGE_ERROR',
					message: 'Unknown command for akua.'
				}
			});
		})
	);

	it.effect('fails invalid explicit output modes before routing', () =>
		Effect.gen(function* () {
			const { stdout, exitCode } = yield* runAkua(['--output', 'yaml', '--version']);
			expect(exitCode).toBe(2);
			expect(stdout).toContain('Invalid --output value: yaml');
		})
	);

	it.effect(
		'rejects undocumented toon output mode',
		() =>
			Effect.gen(function* () {
				const flag = yield* runAkua(['--output', 'toon', '--version']);
				expect(flag.exitCode).toBe(2);
				expect(flag.stdout).toContain('Invalid --output value: toon');

				const env = yield* runAkua(['--version'], { AKUA_OUTPUT: 'toon' });
				expect(env.exitCode).toBe(2);
				expect(env.stdout).toContain('Invalid AKUA_OUTPUT value: toon');
			}),
		15_000
	);

	it.effect('fails missing explicit output mode values before routing', () =>
		Effect.gen(function* () {
			const { stdout, exitCode } = yield* runAkua(['--output', '--version']);
			expect(exitCode).toBe(2);
			expect(stdout).toContain('Missing value for --output');
		})
	);

	it.effect('fails invalid AKUA_OUTPUT values before routing', () =>
		Effect.gen(function* () {
			const { stdout, exitCode } = yield* runAkua(['--version'], {
				AKUA_OUTPUT: 'yaml'
			});
			expect(exitCode).toBe(2);
			expect(stdout).toContain('Invalid AKUA_OUTPUT value: yaml');
		})
	);

	it.effect('requires commands filter values', () =>
		Effect.gen(function* () {
			const { stdout, exitCode } = yield* runAkua(['commands', '--operation-id', '--json']);
			expect(exitCode).toBe(2);
			expect(JSON.parse(stdout)).toMatchObject({
				error: {
					type: 'usage_error',
					code: 'AKUA_USAGE_ERROR',
					message: 'Missing value for flag --operation-id. Expected: string'
				}
			});
		})
	);

	it.effect('requires resource filter values', () =>
		Effect.gen(function* () {
			const { stdout, exitCode } = yield* runAkua(['commands', '--resource=', '--json']);
			expect(exitCode).toBe(2);
			expect(JSON.parse(stdout)).toMatchObject({
				error: {
					message: 'Missing value for --resource.'
				}
			});
		})
	);

	it.effect('requires positive integer command limits', () =>
		Effect.gen(function* () {
			const invalid = yield* runAkua(['commands', '--limit', 'banana', '--json']);
			expect(invalid.exitCode).toBe(2);
			expect(JSON.parse(invalid.stdout)).toMatchObject({
				error: {
					message: 'Invalid value for flag --limit. Expected a string representing a finite number'
				}
			});

			const zero = yield* runAkua(['commands', '--limit=0', '--json']);
			expect(zero.exitCode).toBe(2);
			expect(JSON.parse(zero.stdout)).toMatchObject({
				error: {
					message: 'Invalid value for --limit: 0. Expected a positive integer.'
				}
			});
		})
	);

	it.effect('rejects unexpected commands positional arguments', () =>
		Effect.gen(function* () {
			const resource = yield* runAkua(['commands', 'workspaces', '--json']);
			expect(resource.exitCode).toBe(2);
			expect(JSON.parse(resource.stdout)).toMatchObject({
				error: {
					type: 'usage_error',
					code: 'AKUA_USAGE_ERROR',
					message: 'Unexpected argument for akua commands.'
				}
			});

			const extra = yield* runAkua(['commands', '--limit', '5', 'extra', '--json']);
			expect(extra.exitCode).toBe(2);
			expect(JSON.parse(extra.stdout)).toMatchObject({
				error: {
					message: 'Unexpected argument for akua commands.'
				}
			});
		})
	);

	it.effect('routes normal generated commands and redacts invalid request input', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			const inputPath = path.join(home, 'cluster-input.json');
			const sentinel = 'request-value-must-not-be-rendered';
			yield* fs.writeFileString(
				inputPath,
				JSON.stringify({
					body: {
						kind: 'hosted',
						name: 'demo',
						region_id: 'reg_1',
						undeclared: sentinel
					}
				})
			);

			const result = yield* runAkua(['clusters', 'create', '--input', inputPath, '--json'], {
				HOME: home,
				AKUA_API_TOKEN: 'test-token'
			});

			expect(result.exitCode).toBe(2);
			expect(JSON.parse(result.stdout)).toMatchObject({
				error: {
					code: 'AKUA_INPUT_INVALID',
					message:
						'Invalid input for akua clusters create: body.undeclared: Expected no excess property.'
				}
			});
			expect(result.stdout).not.toContain(sentinel);
			expect(result.stderr).not.toContain(sentinel);
		})
	);

	it.effect('auth login stores a token with user-only permissions', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			const token = 'sk_akua_test_login';
			const file = path.join(home, 'token.txt');
			yield* fs.writeFileString(file, ` \t${token}\r\n`);
			const { stdout, stderr, exitCode } = yield* runAkua(
				['auth', 'login', '--token-file', file, '--json'],
				{ HOME: home }
			);
			const payload = JSON.parse(stdout);
			const configPath = path.join(home, '.config', 'akua', 'config.json');

			expect(exitCode).toBe(0);
			expect(stdout + stderr).not.toContain('sk_akua_test_login');
			expect(payload).toMatchObject({
				status: 'ok',
				command: 'akua auth login',
				data: {
					authenticated: true,
					source: 'config',
					config_path: configPath
				}
			});
			expect(JSON.parse(yield* fs.readFileString(configPath))).toEqual({ token });
			expect((yield* fs.stat(path.join(home, '.config', 'akua'))).mode & 0o777).toBe(0o700);
			expect((yield* fs.stat(configPath)).mode & 0o777).toBe(0o600);
		})
	);

	it.effect('auth login strips a UTF-8 BOM from a token file', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			const file = path.join(home, 'token.txt');
			yield* fs.writeFileString(file, '\uFEFFsk_akua_bom\r\n');

			const { exitCode } = yield* runAkua(['auth', 'login', '--token-file', file], { HOME: home });

			expect(exitCode).toBe(0);
			const configPath = path.join(home, '.config', 'akua', 'config.json');
			expect(JSON.parse(yield* fs.readFileString(configPath))).toEqual({ token: 'sk_akua_bom' });
		})
	);

	it.effect('auth login replaces an existing protected config file', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			const configPath = path.join(home, '.config', 'akua', 'config.json');
			yield* runAkua(
				['auth', 'login', '--token-file', '-', '--quiet'],
				{
					HOME: home
				},
				'sk_akua_old'
			);
			yield* fs.chmod(configPath, 0o444);

			const { stdout, exitCode } = yield* runAkua(
				['auth', 'login', '--token-file', '-', '--json'],
				{ HOME: home },
				'sk_akua_new'
			);

			expect(exitCode).toBe(0);
			expect(JSON.parse(stdout)).toMatchObject({
				status: 'ok',
				command: 'akua auth login'
			});
			expect(JSON.parse(yield* fs.readFileString(configPath))).toEqual({
				token: 'sk_akua_new'
			});
			expect((yield* fs.stat(configPath)).mode & 0o777).toBe(0o600);
		})
	);

	it.effect('auth login preserves unrelated config keys', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			const configDir = path.join(home, '.config', 'akua');
			const configPath = path.join(configDir, 'config.json');
			yield* fs.makeDirectory(configDir, { recursive: true });
			yield* fs.writeFileString(
				configPath,
				`${JSON.stringify({ profile: 'dev', endpoint: 'https://api.example.test', token: 'sk_akua_old' }, null, 2)}\n`
			);

			const { stdout, stderr, exitCode } = yield* runAkua(
				['auth', 'login', '--token-file', '-', '--json'],
				{
					HOME: home
				},
				'sk_akua_new\r\n'
			);

			expect(exitCode).toBe(0);
			expect(stdout + stderr).not.toContain('sk_akua_new');
			expect(JSON.parse(yield* fs.readFileString(configPath))).toEqual({
				profile: 'dev',
				endpoint: 'https://api.example.test',
				token: 'sk_akua_new'
			});
			expect((yield* fs.stat(configPath)).mode & 0o777).toBe(0o600);
		})
	);

	it.effect(
		'auth login completes device authorization, launches the browser, and saves only the access token',
		() =>
			Effect.gen(function* () {
				const path = yield* Path.Path;
				const fs = yield* FileSystem.FileSystem;
				const home = yield* fs.makeTempDirectoryScoped();
				const requests: Array<{ url: string; body: unknown }> = [];
				const sleeps: number[] = [];
				const launched: string[] = [];
				const displayed: Array<{
					verification_uri_complete: string;
					user_code: string;
				}> = [];
				let tokenRequests = 0;
				const deviceCode = 'device-code-must-not-be-rendered';
				const accessToken = 'access-token-must-not-be-rendered';

				const envelope = yield* runAuthView(
					['login'],
					{ HOME: home },
					{
						request: ({ url, body }: { url: string; body: unknown }) =>
							Effect.sync(() => {
								requests.push({ url, body });
								if (url.endsWith('/device/code')) {
									return {
										status: 200,
										body: {
											device_code: deviceCode,
											user_code: 'ABCD-EFGH',
											verification_uri: 'https://akua.dev/device',
											verification_uri_complete: 'https://akua.dev/device?user_code=ABCD-EFGH',
											expires_in: 60,
											interval: 2
										}
									};
								}

								tokenRequests += 1;
								return tokenRequests === 1
									? { status: 400, body: { error: 'authorization_pending' } }
									: { status: 200, body: { access_token: accessToken } };
							}),
						sleep: (milliseconds: number) =>
							Effect.sync(() => {
								sleeps.push(milliseconds);
							}),
						launchBrowser: (url: string) =>
							Effect.sync(() => {
								launched.push(url);
							}),
						displayDeviceAuthorization: (details) => {
							displayed.push(details);
						}
					}
				);

				expect(requests).toEqual([
					{
						url: 'https://akua.dev/api/auth/device/code',
						body: { client_id: 'akua-cli', scope: 'platform' }
					},
					{
						url: 'https://akua.dev/api/auth/device/token',
						body: {
							grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
							device_code: deviceCode,
							client_id: 'akua-cli'
						}
					},
					{
						url: 'https://akua.dev/api/auth/device/token',
						body: {
							grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
							device_code: deviceCode,
							client_id: 'akua-cli'
						}
					}
				]);
				expect(sleeps).toEqual([2_000]);
				expect(launched).toEqual(['https://akua.dev/device?user_code=ABCD-EFGH']);
				expect(displayed).toEqual([
					{
						verification_uri_complete: 'https://akua.dev/device?user_code=ABCD-EFGH',
						user_code: 'ABCD-EFGH'
					}
				]);
				expect(envelope).toMatchObject({
					command: 'akua auth login',
					data: {
						authenticated: true,
						source: 'config',
						verification_uri_complete: 'https://akua.dev/device?user_code=ABCD-EFGH',
						user_code: 'ABCD-EFGH'
					}
				});
				const rendered = renderSuccess(envelope, 'json');
				expect(rendered).not.toContain(deviceCode);
				expect(rendered).not.toContain(accessToken);
				expect(
					JSON.parse(yield* fs.readFileString(path.join(home, '.config', 'akua', 'config.json')))
				).toEqual({ token: accessToken });
			})
	);

	it.effect('auth login honors slow_down and continues when the browser cannot be opened', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			const sleeps: number[] = [];
			let tokenRequests = 0;

			const envelope = yield* runAuthView(
				['login'],
				{ HOME: home },
				{
					request: ({ url }: { url: string }) =>
						Effect.sync(() => {
							if (url.endsWith('/device/code')) {
								return {
									status: 200,
									body: {
										device_code: 'device-code-must-not-be-rendered',
										user_code: 'ABCD-EFGH',
										verification_uri: 'https://akua.dev/device',
										verification_uri_complete: 'https://akua.dev/device?user_code=ABCD-EFGH',
										expires_in: 60,
										interval: 2
									}
								};
							}

							tokenRequests += 1;
							return tokenRequests === 1
								? { status: 400, body: { error: 'authorization_pending' } }
								: tokenRequests === 2
									? { status: 400, body: { error: 'slow_down' } }
									: {
											status: 200,
											body: { access_token: 'access-token-must-not-be-rendered' }
										};
						}),
					sleep: (milliseconds: number) =>
						Effect.sync(() => {
							sleeps.push(milliseconds);
						}),
					launchBrowser: () =>
						Effect.fail(new BrowserFailure({ cause: new Error('browser unavailable') }))
				}
			);

			expect(sleeps).toEqual([2_000, 7_000]);
			expect(envelope.observations).toContain(
				'Could not open a browser. Open the verification URL manually.'
			);
		})
	);

	it.effect('auth device login accepts RFC-compliant fallback responses', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			const requests: Array<{ url: string; body: unknown }> = [];
			const envelope = yield* runAuthView(
				['login', '--no-browser'],
				{ HOME: home },
				{
					request: ({ url, body }) =>
						Effect.sync(() => {
							requests.push({ url, body });
							return url.endsWith('/device/code')
								? {
										status: 200,
										body: {
											device_code: 'device-code-must-not-be-rendered',
											user_code: 'ABCD-EFGH',
											verification_uri: 'https://akua.dev/device',
											expires_in: 60
										}
									}
								: {
										status: 200,
										body: { access_token: 'access-token-must-not-be-rendered' }
									};
						}),
					sleep: () => Effect.void,
					launchBrowser: () => Effect.void
				}
			);

			expect(requests[0]?.body).toEqual({
				client_id: 'akua-cli',
				scope: 'platform'
			});
			expect(envelope.data).toMatchObject({
				verification_uri_complete: 'https://akua.dev/device'
			});
		})
	);

	it.effect(
		'auth login reports terminal device-flow outcomes without disclosing the device code',
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				for (const error of ['access_denied', 'expired_token'] as const) {
					const home = yield* fs.makeTempDirectoryScoped();
					const deviceCode = 'device-code-must-not-be-rendered';
					expect(
						yield* Effect.flip(
							runAuthView(
								['login', '--no-browser'],
								{ HOME: home },
								{
									request: ({ url }: { url: string }) =>
										Effect.succeed(
											url.endsWith('/device/code')
												? {
														status: 200,
														body: {
															device_code: deviceCode,
															user_code: 'ABCD-EFGH',
															verification_uri: 'https://akua.dev/device',
															verification_uri_complete:
																'https://akua.dev/device?user_code=ABCD-EFGH',
															expires_in: 60,
															interval: 1
														}
													}
												: { status: 400, body: { error } }
										),
									sleep: () => Effect.void,
									launchBrowser: () => Effect.void
								}
							)
						)
					).toMatchObject({ code: `AKUA_DEVICE_${error.toUpperCase()}` });
				}
			})
	);

	it.effect('auth login stops on cancellation or device-code expiry without saving a token', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const cancelledHome = yield* fs.makeTempDirectoryScoped();
			const signal = AbortSignal.abort();
			let cancelledRequested = false;
			expect(
				yield* Effect.flip(
					runAuthView(
						['login', '--no-browser'],
						{ HOME: cancelledHome },
						{
							request: () =>
								Effect.sync(() => {
									cancelledRequested = true;
									return { status: 500, body: {} };
								}),
							sleep: () => Effect.void,
							launchBrowser: () => Effect.void,
							signal
						}
					)
				)
			).toMatchObject({ code: 'AKUA_DEVICE_CANCELLED' });
			expect(cancelledRequested).toBe(false);

			const expiredHome = yield* fs.makeTempDirectoryScoped();
			let requests = 0;
			let calls = 0;
			expect(
				yield* Effect.flip(
					runAuthView(
						['login', '--no-browser'],
						{ HOME: expiredHome },
						{
							request: () =>
								Effect.sync(() => {
									requests += 1;
									return {
										status: 200,
										body: {
											device_code: 'device-code-must-not-be-rendered',
											user_code: 'ABCD-EFGH',
											verification_uri: 'https://akua.dev/device',
											verification_uri_complete: 'https://akua.dev/device?user_code=ABCD-EFGH',
											expires_in: 1,
											interval: 1
										}
									};
								}),
							sleep: () => Effect.void,
							launchBrowser: () => Effect.void,
							now: () => (calls++ === 0 ? 0 : 1_000)
						}
					)
				)
			).toMatchObject({ code: 'AKUA_DEVICE_EXPIRED_TOKEN' });
			expect(requests).toBe(1);
		})
	);

	it.effect('auth device login aborts an in-flight token request', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			const requestScope = yield* Scope.fork(yield* Effect.scope, 'sequential');
			const signal = yield* Scope.provide(Effect.abortSignal, requestScope);
			let tokenSignal: AbortSignal | undefined;
			const tokenRequest = yield* Deferred.make<void>();
			const login = yield* runAuthView(
				['login', '--no-browser'],
				{ HOME: home },
				{
					request: ({ url, signal }) => {
						if (url.endsWith('/device/code')) {
							return Effect.succeed({
								status: 200,
								body: {
									device_code: 'device-code-must-not-be-rendered',
									user_code: 'ABCD-EFGH',
									verification_uri: 'https://akua.dev/device',
									expires_in: 60,
									interval: 1
								}
							});
						}
						tokenSignal = signal;
						return Deferred.succeed(tokenRequest, undefined).pipe(
							Effect.andThen(
								Effect.callback<never, HttpFailure>((resume) => {
									const abort = () =>
										resume(Effect.fail(new HttpFailure({ cause: new Error('aborted') })));
									if (signal?.aborted) abort();
									else signal?.addEventListener('abort', abort, { once: true });
									return Effect.sync(() => signal?.removeEventListener('abort', abort));
								})
							)
						);
					},
					sleep: () => Effect.void,
					launchBrowser: () => Effect.void,
					signal
				}
			).pipe(Effect.forkChild);
			yield* Deferred.await(tokenRequest);
			yield* Scope.close(requestScope, Exit.void);

			expect(yield* Effect.flip(Fiber.join(login))).toMatchObject({
				code: 'AKUA_DEVICE_CANCELLED'
			});
			expect(tokenSignal?.aborted).toBe(true);
		})
	);

	it.effect('auth status gives AKUA_API_TOKEN precedence over stored tokens', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* runFakeAkua(['auth', 'login', '--token-file', '-', '--quiet'], {
				env: { HOME: home },
				inputs: { '-': 'sk_akua_stored' }
			});
			const { stdout, exitCode, requests } = yield* runFakeAkua(['auth', 'status', '--json'], {
				env: { HOME: home, AKUA_API_TOKEN: 'sk_akua_env' },
				api: () => ({ body: { user: { id: 'user_env', name: 'Environment account' } } })
			});

			expect(exitCode).toBe(0);
			expect(JSON.parse(stdout)).toMatchObject({
				status: 'ok',
				command: 'akua auth status',
				observations: [
					'Authenticated with AKUA_API_TOKEN. Account: Environment account (user_env).'
				],
				data: {
					authenticated: true,
					source: 'env'
				}
			});
			expect(requests[0]?.headers.authorization).toBe('Bearer sk_akua_env');
			expect(stdout).not.toContain('sk_akua_env');
			expect(stdout).not.toContain('sk_akua_stored');
		}).pipe(Effect.scoped)
	);

	it.effect('auth status honors AKUA_API_TOKEN without HOME', () =>
		Effect.gen(function* () {
			for (const home of [undefined, '']) {
				const { stdout } = yield* runFakeAkua(['auth', 'status', '--json'], {
					env: { ...(home === undefined ? {} : { HOME: home }), AKUA_API_TOKEN: 'sk_akua_env' },
					api: () => ({ body: { user: { id: 'user_env' } } })
				});
				const payload = JSON.parse(stdout);

				expect(payload).toMatchObject({
					status: 'ok',
					command: 'akua auth status',
					observations: ['Authenticated with AKUA_API_TOKEN. Account: user_env.'],
					data: {
						authenticated: true,
						source: 'env'
					}
				});
				expect(payload.data).not.toHaveProperty('config_path');
				expect(stdout).not.toContain('sk_akua_env');
			}
		})
	);

	it.effect('auth logout removes stored token without clearing AKUA_API_TOKEN', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			yield* runAkua(
				['auth', 'login', '--token-file', '-', '--quiet'],
				{ HOME: home },
				'sk_akua_stored'
			);
			const { stdout, exitCode } = yield* runAkua(['auth', 'logout', '--json'], {
				HOME: home,
				AKUA_API_TOKEN: 'sk_akua_env'
			});
			const status = yield* runAkua(['auth', 'status', '--json'], {
				HOME: home
			});

			expect(exitCode).toBe(0);
			expect(JSON.parse(stdout)).toMatchObject({
				observations: ['Stored authentication token removed. AKUA_API_TOKEN is still active.'],
				data: {
					authenticated: true,
					source: 'env'
				}
			});
			expect(JSON.parse(status.stdout)).toMatchObject({
				data: {
					authenticated: false,
					source: 'none'
				}
			});
		})
	);

	it.effect('auth logout removes only the stored token', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			const configDir = path.join(home, '.config', 'akua');
			const configPath = path.join(configDir, 'config.json');
			yield* fs.makeDirectory(configDir, { recursive: true });
			yield* fs.writeFileString(
				configPath,
				`${JSON.stringify({ profile: 'dev', endpoint: 'https://api.example.test', token: 'sk_akua_stored' }, null, 2)}\n`
			);

			const { stdout, exitCode } = yield* runAkua(['auth', 'logout', '--json'], {
				HOME: home
			});
			const status = yield* runAkua(['auth', 'status', '--json'], {
				HOME: home
			});

			expect(exitCode).toBe(0);
			expect(JSON.parse(stdout)).toMatchObject({
				observations: ['Stored authentication token removed.'],
				data: {
					authenticated: false,
					source: 'none'
				}
			});
			expect(JSON.parse(yield* fs.readFileString(configPath))).toEqual({
				profile: 'dev',
				endpoint: 'https://api.example.test'
			});
			expect(JSON.parse(status.stdout)).toMatchObject({
				data: {
					authenticated: false,
					source: 'none'
				}
			});
			expect((yield* fs.stat(configPath)).mode & 0o777).toBe(0o600);
		})
	);

	it.effect('auth status reports malformed config as a runtime error', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			const configPath = path.join(home, '.config', 'akua', 'config.json');
			yield* runAkua(
				['auth', 'login', '--token-file', '-', '--quiet'],
				{ HOME: home },
				'sk_akua_stored'
			);
			yield* fs.writeFileString(configPath, '{not json\n');

			const { stdout, exitCode } = yield* runAkua(['auth', 'status', '--json'], {
				HOME: home
			});

			expect(exitCode).toBe(1);
			expect(JSON.parse(stdout)).toMatchObject({
				error: {
					type: 'runtime_error',
					code: 'AKUA_CONFIG_ERROR'
				}
			});
			expect(stdout).toContain('Failed to read Akua config');
			expect(stdout).not.toContain('akua --help');
		})
	);

	it.effect('auth logout removes malformed stored config', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			const configPath = path.join(home, '.config', 'akua', 'config.json');
			yield* runAkua(
				['auth', 'login', '--token-file', '-', '--quiet'],
				{ HOME: home },
				'sk_akua_stored'
			);
			yield* fs.writeFileString(configPath, '{not json\n');

			const { stdout, exitCode } = yield* runAkua(['auth', 'logout', '--json'], {
				HOME: home
			});
			const status = yield* runAkua(['auth', 'status', '--json'], {
				HOME: home
			});

			expect(exitCode).toBe(0);
			expect(JSON.parse(stdout)).toMatchObject({
				observations: ['Stored authentication token removed.'],
				data: {
					authenticated: false,
					source: 'none'
				}
			});
			expect(JSON.parse(status.stdout)).toMatchObject({
				data: {
					authenticated: false,
					source: 'none'
				}
			});
		})
	);

	it.effect('auth login validates explicit token flag values', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			const missingValue = yield* runAkua(['auth', 'login', '--token-file', '--json'], {
				HOME: home
			});
			expect(missingValue.exitCode).toBe(2);
			expect(JSON.parse(missingValue.stdout)).toMatchObject({
				error: {
					message: 'Missing value for flag --token-file. Expected: string'
				}
			});

			const tokenLikePositional = 'sk_akua_secret_positional';
			for (const flags of [['--token', tokenLikePositional], [`--token=${tokenLikePositional}`]]) {
				const rejected = yield* runAkua(['auth', 'login', ...flags, '--json'], { HOME: home });
				expect(rejected.exitCode).toBe(2);
				expect(rejected.stdout + rejected.stderr).not.toContain(tokenLikePositional);
			}
			const positional = yield* runAkua(['auth', 'login', tokenLikePositional, '--json'], {
				HOME: home
			});
			expect(positional.exitCode).toBe(2);
			expect(JSON.parse(positional.stdout)).toMatchObject({
				error: {
					message: 'Unexpected argument for akua auth login.'
				}
			});
			expect(positional.stdout).not.toContain(tokenLikePositional);
		})
	);

	it.effect('auth positional usage errors do not echo token-like values', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped();
			const tokenLikeValue = 'sk_akua_secret_positional';
			const unknownSubcommand = yield* runAkua(['auth', tokenLikeValue, '--json'], { HOME: home });
			expect(unknownSubcommand.exitCode).toBe(2);
			expect(JSON.parse(unknownSubcommand.stdout)).toMatchObject({
				error: {
					message: 'Unknown command for akua auth.'
				}
			});
			expect(unknownSubcommand.stdout).not.toContain(tokenLikeValue);

			const statusExtra = yield* runAkua(['auth', 'status', tokenLikeValue, '--json'], {
				HOME: home
			});
			expect(statusExtra.exitCode).toBe(2);
			expect(JSON.parse(statusExtra.stdout)).toMatchObject({
				error: {
					message: 'Unexpected argument for akua auth status.'
				}
			});
			expect(statusExtra.stdout).not.toContain(tokenLikeValue);

			const logoutExtra = yield* runAkua(['auth', 'logout', tokenLikeValue, '--json'], {
				HOME: home
			});
			expect(logoutExtra.exitCode).toBe(2);
			expect(JSON.parse(logoutExtra.stdout)).toMatchObject({
				error: {
					message: 'Unexpected argument for akua auth logout.'
				}
			});
			expect(logoutExtra.stdout).not.toContain(tokenLikeValue);
		})
	);
});
