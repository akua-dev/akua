import { BunServices } from '@effect/platform-bun';
import { expect, layer } from '@effect/vitest';
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Layer, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http';
import { TestClock } from 'effect/testing';

import { buildContract, OpenApiDocument } from '../scripts/generate-contract';
import { OperationFailure } from '../src/api/failure';
import bundled from '../src/generated/openapi-public.json';
import { diagnoseContractFailure } from '../src/cli/contract-diagnostic';
import { operationContext } from '../src/cli/operation-context';
import { operationError, toCliFailure } from '../src/cli/operation-errors';
import { runAkua as runProgram, temporaryHome, writeConfigFile, type RunOptions } from './fake-api';

const runAkua = (args: readonly string[], options: RunOptions) =>
	runProgram(args, {
		...options,
		env: { AKUA_NO_UPDATE_CHECK: '1', AKUA_NO_LIVE_SPEC: '0', ...options.env }
	});

const upgrade = 'Your akua CLI is older than the API. Update it with `akua update`.';

const document = (maxLength: number, includeKind = false) => ({
	openapi: '3.1.0',
	info: { title: 'Fixture API', version: '1.0.0' },
	paths: {
		'/things': {
			post: {
				operationId: 'things.create',
				'x-platform-visibility': 'PUBLIC',
				security: [{ bearer: [] }],
				requestBody: {
					required: true,
					content: {
						'application/json': {
							schema: {
								type: 'object',
								properties: {
									name: { type: 'string', maxLength },
									...(includeKind ? { kind: { type: 'string', enum: ['hosted'] } } : {})
								},
								required: ['name'],
								additionalProperties: false
							}
						}
					}
				},
				responses: { '200': { content: { 'application/json': { schema: { type: 'object' } } } } }
			}
		}
	},
	components: { schemas: {} }
});

const contractOf = (maxLength: number) =>
	Schema.decodeEffect(OpenApiDocument)(document(maxLength)).pipe(Effect.flatMap(buildContract));

const rejection = {
	_tag: 'Validation',
	success: false,
	errors: [{ code: 7001, message: 'Original shape error', path: ['body', 'name'] }],
	result: {}
};
const hostTests = layer(BunServices.layer);

hostTests((it) => {
	it.effect(
		'falls back for a cache missing GET /workspaces before resolving a workspace slug',
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const directory = yield* temporaryHome;
				const base = 'https://selected.example.test';
				const cache = `${directory}/openapi-cache.json`;
				const entry = JSON.stringify({
					base,
					checked: 0,
					document: {
						...bundled,
						paths: { ...bundled.paths, '/workspaces': { post: bundled.paths['/workspaces'].post } }
					}
				});
				const env = { AKUA_CONFIG_DIR: directory, AKUA_API_URL: base, AKUA_API_TOKEN: 'fixture' };
				yield* fs.writeFileString(cache, entry);
				const result = yield* runAkua(['clusters', 'list', '--workspace', 'x'], {
					env,
					api: ({ url }) => ({
						body: {
							data:
								url.pathname === '/workspaces' ? [{ id: 'ws_team', name: 'Team', slug: 'x' }] : [],
							has_more: false,
							next_cursor: null
						}
					})
				});
				expect(result.exitCode).toBe(0);
				expect(result.requests.map(({ url }) => url.pathname)).toEqual([
					'/workspaces',
					'/clusters'
				]);
				expect((yield* runAkua(['--version'], { env })).stdout).toContain('API contract: embedded');
				expect(yield* fs.readFileString(cache)).toBe(entry);
			})
	);
	it.effect('rejects a cached operation path without a leading slash on a bare origin', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const directory = yield* temporaryHome;
			const base = 'https://selected.example.test';
			const cache = `${directory}/openapi-cache.json`;
			const live = document(100);
			yield* fs.writeFileString(
				cache,
				JSON.stringify({
					base,
					checked: 0,
					document: { ...live, paths: { things: live.paths['/things'] } }
				})
			);
			const result = yield* runAkua(['--version'], {
				contract: yield* contractOf(100),
				env: { AKUA_CONFIG_DIR: directory, AKUA_API_URL: base }
			});
			expect(result.stdout).toContain('API contract: embedded');
			expect(yield* fs.exists(cache)).toBe(true);
		})
	);
	it.effect.each(['rejected', 'offline'] as const)(
		'checks live discovery only once per interval: %s',
		(scenario) =>
			Effect.gen(function* () {
				const options: RunOptions = {
					env: { AKUA_CONFIG_DIR: yield* temporaryHome, AKUA_NO_UPDATE_CHECK: '0' },
					api: ({ headers }) => {
						if (scenario === 'offline') return { transportFailure: 'unreachable' };
						if (headers['if-none-match']) return { status: 304 };
						return { body: document(100), headers: { etag: '"older"' } };
					}
				};
				const version = runAkua(['--version'], options);
				const first = yield* version;
				expect(first.stdout).toContain('API contract: embedded');
				expect(first.requests.map(({ url }) => url.pathname)).toEqual(['/openapi.json']);
				const warm = yield* version;
				expect(warm.stdout).toContain('API contract: embedded');
				expect(warm.requests).toEqual([]);
				yield* TestClock.adjust('21 hours');
				const stale = yield* version;
				expect(stale.requests.map(({ headers }) => headers['if-none-match'])).toEqual([
					scenario === 'rejected' ? '"older"' : undefined
				]);
				expect((yield* version).requests).toEqual([]);
			})
	);
	it.effect('records a stalled refresh when the short command reaches its wait limit', () =>
		Effect.gen(function* () {
			const env = { AKUA_CONFIG_DIR: yield* temporaryHome, AKUA_NO_UPDATE_CHECK: '0' };
			const started = yield* Deferred.make<void>();
			const stalled = HttpClient.make(() =>
				Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
			);
			const first = yield* runAkua(['--version'], {
				env,
				httpClientLayer: Layer.succeed(HttpClient.HttpClient, stalled)
			}).pipe(Effect.forkChild);
			yield* Deferred.await(started);
			yield* TestClock.adjust('1 second');
			expect((yield* Fiber.join(first)).stdout).toContain('API contract: embedded');
			expect((yield* runAkua(['--version'], { env })).requests).toEqual([]);
		})
	);
	it.effect('refuses redirects, remote HTTP and disabled live discovery', () =>
		Effect.gen(function* () {
			const seen: string[] = [];
			const server = yield* Effect.acquireRelease(
				Effect.sync(() =>
					Bun.serve({
						hostname: '127.0.0.1',
						port: 0,
						fetch(request) {
							const path = new URL(request.url).pathname;
							seen.push(path);
							return path === '/openapi.json'
								? Response.redirect(new URL('/elsewhere', request.url), 302)
								: Response.json(document(100, true));
						}
					})
				),
				(server) => Effect.promise(() => server.stop(true))
			);
			const directory = yield* temporaryHome;
			const contract = yield* contractOf(100);
			for (const disabled of [false, true]) {
				const result = yield* runAkua(['things', 'create', '--kind', 'hosted', '--json'], {
					contract,
					httpClientLayer: FetchHttpClient.layer,
					env: {
						AKUA_CONFIG_DIR: directory,
						AKUA_API_URL: server.url.href,
						AKUA_NO_LIVE_SPEC: disabled ? '1' : '0'
					}
				});
				expect(result.exitCode).toBe(2);
				expect(result.stdout).not.toContain(upgrade);
			}
			expect(seen).toEqual(['/openapi.json']);
			const remote = yield* runAkua(['things', 'create', '--kind', 'hosted', '--json'], {
				contract,
				env: { AKUA_CONFIG_DIR: directory, AKUA_API_URL: 'http://remote.example.test' }
			});
			expect(remote.requests).toEqual([]);
		})
	);
	it.effect(
		'refreshes in the background and revalidates the same cached document with its ETag',
		() =>
			Effect.gen(function* () {
				const directory = yield* temporaryHome;
				const fs = yield* FileSystem.FileSystem;
				const cache = `${directory}/openapi-cache.json`;
				const requests: Array<string | null> = [];
				const server = yield* Effect.acquireRelease(
					Effect.sync(() =>
						Bun.serve({
							hostname: '127.0.0.1',
							port: 0,
							fetch(request) {
								if (new URL(request.url).pathname === '/openapi.json') {
									const tag = request.headers.get('if-none-match');
									requests.push(tag);
									return tag === '"fixture"'
										? new Response(null, { status: 304 })
										: Response.json(document(100, true), { headers: { etag: '"fixture"' } });
								}
								return Response.json({});
							}
						})
					),
					(server) => Effect.promise(() => server.stop(true))
				);
				const options = {
					contract: yield* contractOf(100),
					httpClientLayer: FetchHttpClient.layer,
					env: {
						AKUA_CONFIG_DIR: directory,
						AKUA_API_URL: server.url.href,
						AKUA_API_TOKEN: 'fixture',
						AKUA_NO_UPDATE_CHECK: '0'
					}
				};
				expect((yield* runAkua(['--version'], options)).exitCode).toBe(0);
				expect(yield* fs.exists(cache)).toBe(true);
				expect(requests).toEqual([null]);
				yield* TestClock.adjust('21 hours');
				const result = yield* runAkua(['--help'], options);
				const revalidated = yield* fs.readFileString(cache);
				expect(JSON.parse(revalidated).checked).toBeGreaterThan(0);
				expect(result.exitCode).toBe(0);
				expect(requests).toEqual([null, '"fixture"']);
				expect((yield* runAkua(['things', 'create', '--help'], options)).stdout).toContain(
					'--kind'
				);
				const other = {
					...options,
					env: {
						...options.env,
						AKUA_API_URL: `${server.url.href}other`,
						AKUA_NO_UPDATE_CHECK: '1'
					}
				};
				expect((yield* runAkua(['--version'], other)).stdout).toContain('API contract: embedded');
				yield* fs.writeFileString(cache, '{"base":');
				expect(
					(yield* runAkua(['--version'], {
						...options,
						env: { ...options.env, AKUA_NO_UPDATE_CHECK: '1' }
					})).stdout
				).toContain('API contract: embedded');
				expect(yield* fs.exists(cache)).toBe(false);
				yield* Effect.promise(() => server.stop(true));
				const start = performance.now();
				expect((yield* runAkua(['--version'], options)).stdout).toContain('API contract: embedded');
				expect(performance.now() - start).toBeLessThan(1000);
			})
	);
	it.effect.each(['live flag', 'unknown flag', 'offline', 'live action'] as const)(
		'diagnoses parser errors against local HTTP discovery: %s',
		(scenario) =>
			Effect.gen(function* () {
				const requests: Array<{ method: string; url: string; anonymous: boolean; empty: boolean }> =
					[];
				const live = document(100, true);
				const server = yield* Effect.acquireRelease(
					Effect.sync(() =>
						Bun.serve({
							hostname: '127.0.0.1',
							port: 0,
							fetch(request) {
								requests.push({
									method: request.method,
									url: request.url,
									anonymous: !request.headers.has('authorization'),
									empty: request.body === null
								});
								return Response.json({
									...live,
									paths: {
										...live.paths,
										'/things:preview': {
											post: { ...live.paths['/things'].post, operationId: 'things.previewChange' }
										}
									}
								});
							}
						})
					),
					(server) => Effect.promise(() => server.stop(true))
				);
				const env = {
					AKUA_CONFIG_DIR: yield* temporaryHome,
					AKUA_API_URL: server.url.href,
					AKUA_API_TOKEN: 'private-test-token'
				};
				if (scenario === 'offline') yield* Effect.promise(() => server.stop(true));
				const flag = scenario === 'unknown flag' ? '--absent' : '--kind';
				const action = scenario === 'live action';
				const contract = yield* contractOf(100);
				const start = performance.now();
				const result = yield* runAkua(
					[
						'things',
						...(action ? ['preview-change'] : ['create', `${flag}=private-value`]),
						'--json'
					],
					{ contract, env, httpClientLayer: FetchHttpClient.layer }
				);
				if (scenario === 'offline') expect(performance.now() - start).toBeLessThan(2000);
				expect(result.exitCode).toBe(2);
				expect(JSON.parse(result.stdout).error).toMatchObject({
					type: 'usage_error',
					message: action
						? 'Unknown command for akua things.'
						: `Unrecognized flag: ${flag} in command akua things create`,
					next_steps: [
						...(action || scenario === 'live flag'
							? [{ command: 'akua update', description: upgrade }]
							: []),
						{ command: action ? 'akua things --help' : 'akua things create --help' }
					]
				});
				expect(requests).toEqual(
					scenario === 'offline'
						? []
						: [
								{
									method: 'GET',
									url: new URL('/openapi.json', server.url).href,
									anonymous: true,
									empty: true
								}
							]
				);
				if (scenario === 'live flag') {
					const help = yield* runAkua(['things', 'create', '--help'], {
						contract,
						env,
						httpClientLayer: FetchHttpClient.layer
					});
					expect(help.stdout).toContain('--kind');
					expect(requests).toHaveLength(1);
				}
			})
	);
	it.effect.each(['business', 'discovery-unavailable', 'upgrade'] as const)(
		'retains the original operation through %s diagnosis without exposing its cause',
		(mode) =>
			Effect.gen(function* () {
				const contract = yield* contractOf(3);
				const operation = yield* Effect.fromNullishOr(contract.operations[0]);
				const context = operationContext(contract, operation);
				const original = new OperationFailure({
					operationId: operation.id,
					reason: mode === 'business' ? 'api' : 'input',
					...(mode === 'business' ? { status: 500 } : { issues: [] }),
					cause: new Error('private-operation-canary')
				});
				const error = yield* diagnoseContractFailure(
					context,
					{ body: { name: 'long-name' } },
					original
				).pipe(
					Effect.provideService(
						HttpClient.HttpClient,
						HttpClient.make((request) =>
							Effect.succeed(
								HttpClientResponse.fromWeb(
									request,
									mode === 'discovery-unavailable'
										? Response.json({}, { status: 503 })
										: Response.json(document(100))
								)
							)
						)
					),
					Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({}))
				);
				expect(error.code).toBe(mode === 'business' ? 'AKUA_API_ERROR' : 'AKUA_INPUT_INVALID');
				expect(error.nextSteps.some(({ command }) => command === 'akua update')).toBe(
					mode === 'upgrade'
				);
				expect(error.cause).toBe(original);
				expect(operationError(original, context).cause).toBe(original);
				expect(toCliFailure(context)(original).cause).toBe(original);
				expect(JSON.stringify(error.toPayload())).not.toContain('private-operation-canary');
				expect(JSON.stringify(error)).not.toContain('"cause"');
				expect(Object.getOwnPropertyDescriptor(error, 'cause')?.enumerable).toBe(false);
			})
	);

	it.effect('keeps a server shape error and adds the upgrade hint when contracts differ', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: 'fixture-secret' });
			const result = yield* runAkua(['things', 'create', '--name', 'long-name', '--json'], {
				contract: yield* contractOf(100),
				env: { HOME: home, AKUA_API_URL: 'https://selected.example.test/v1' },
				api: (request) =>
					request.url.pathname === '/openapi.json'
						? { body: document(3) }
						: { status: 400, body: rejection }
			});
			expect(result.exitCode).toBe(1);
			const error = JSON.parse(result.stdout).error;
			expect(error).toMatchObject({
				code: 'AKUA_API_7001',
				message: 'Original shape error',
				response: rejection
			});
			expect(result.stdout).toContain(upgrade);
			expect(error.next_steps).toContainEqual({ command: 'akua update', description: upgrade });
			expect(result.requests.map((request) => request.url.href)).toEqual([
				'https://selected.example.test/v1/things',
				'https://selected.example.test/openapi.json'
			]);
			expect(result.requests[1]?.headers.authorization).toBeUndefined();
			expect(result.stdout + result.stderr).not.toContain('fixture-secret');
		}).pipe(Effect.scoped)
	);

	it.effect(
		'diagnoses stale local validation without dispatching input accepted by the live contract',
		() =>
			Effect.gen(function* () {
				const result = yield* runAkua(
					['things', 'create', '--name', 'long-name', '--output', 'human'],
					{
						contract: yield* contractOf(3),
						api: () => ({ body: document(100) })
					}
				);
				expect(result.exitCode).toBe(2);
				expect(result.stdout).toContain('Invalid input for akua things create');
				expect(result.stdout).toContain(upgrade);
				expect(result.requests.map((request) => [request.method, request.url.pathname])).toEqual([
					['GET', '/openapi.json']
				]);
				expect(result.requests[0]?.body).toBeUndefined();
			}).pipe(Effect.scoped)
	);

	it.effect('recognizes a newly supported body field in --input without sending its values', () =>
		Effect.gen(function* () {
			const result = yield* runAkua(['things', 'create', '--input', '-', '--json'], {
				contract: yield* contractOf(100),
				inputs: { '-': '{"body":{"name":"fixture-private-name","kind":"hosted"}}' },
				api: () => ({ body: document(100, true) })
			});
			expect(result.exitCode).toBe(2);
			expect(JSON.parse(result.stdout).error.code).toBe('AKUA_INPUT_INVALID');
			expect(result.stdout).toContain(upgrade);
			expect(result.stdout + result.stderr).not.toContain('fixture-private-name');
			expect(result.stdout + result.stderr).not.toContain('hosted');
			expect(result.requests.map(({ method, url, body }) => [method, url.href, body])).toEqual([
				['GET', 'https://api.akua.dev/openapi.json', undefined]
			]);
		})
	);

	it.effect('does not suggest an upgrade for identical contracts with reordered JSON keys', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: 'fixture-secret' });
			const live = document(100);
			live.paths['/things'].post.requestBody.content['application/json'].schema.properties.name = {
				maxLength: 100,
				type: 'string'
			};
			const result = yield* runAkua(['things', 'create', '--name', 'long-name', '--json'], {
				contract: yield* contractOf(100),
				env: { HOME: home },
				api: (request) =>
					request.url.pathname === '/openapi.json'
						? { body: live }
						: { status: 400, body: rejection }
			});
			expect(result.exitCode).toBe(1);
			expect(JSON.parse(result.stdout).error.response).toEqual(rejection);
			expect(result.stdout).not.toContain(upgrade);
			expect(result.requests).toHaveLength(2);
		}).pipe(Effect.scoped)
	);

	it.effect('does not blame the version when the live contract also rejects the local input', () =>
		Effect.gen(function* () {
			const result = yield* runAkua(['things', 'create', '--name', 'long-name', '--json'], {
				contract: yield* contractOf(3),
				api: () => ({ body: document(4) })
			});
			expect(result.exitCode).toBe(2);
			expect(JSON.parse(result.stdout).error.code).toBe('AKUA_INPUT_INVALID');
			expect(result.stdout).not.toContain(upgrade);
			expect(result.requests.map(({ method, url }) => [method, url.pathname])).toEqual([
				['GET', '/openapi.json']
			]);
		})
	);

	it.effect('preserves the original error when discovery is unavailable or invalid', () =>
		Effect.gen(function* () {
			const contract = yield* contractOf(3);
			for (const response of [
				{ status: 503, body: { message: 'fixture-secret' } },
				{ text: 'not json fixture-secret' },
				{ body: null },
				{ body: { openapi: 'unknown', fixture: 'fixture-secret' } },
				{ body: { paths: {}, components: { schemas: {} } } }
			]) {
				const result = yield* runAkua(['things', 'create', '--name', 'long-name', '--json'], {
					contract,
					api: () => response
				});
				expect(result.exitCode).toBe(2);
				expect(JSON.parse(result.stdout).error.code).toBe('AKUA_INPUT_INVALID');
				expect(result.stdout).not.toContain(upgrade);
				expect(result.stdout + result.stderr).not.toContain('fixture-secret');
				expect(result.requests).toHaveLength(1);
			}
		})
	);

	it.effect(
		'never fetches discovery for success, auth, business errors, or other HTTP failures',
		() =>
			Effect.gen(function* () {
				const home = yield* temporaryHome;
				yield* writeConfigFile(home, { token: 'fixture-secret' });
				const contract = yield* contractOf(100);
				for (const response of [
					{ status: 200, body: { id: 'thing_fixture' } },
					...[401, 403, 404, 409, 422, 500].map((status) => ({ status, body: rejection })),
					{ status: 400, body: { errors: [{ code: 7001, message: 'Business rule' }] } },
					{ status: 400, body: { errors: [{ code: 7004, path: ['body', 'name'] }] } }
				]) {
					const result = yield* runAkua(['things', 'create', '--name', 'long-name', '--json'], {
						contract,
						env: { HOME: home },
						api: () => response
					});
					expect(result.exitCode === 0).toBe(response.status === 200);
					expect(result.stdout).not.toContain(upgrade);
					expect(result.requests.map(({ method, url }) => [method, url.pathname])).toEqual([
						['POST', '/v1/things']
					]);
				}
				const help = yield* runAkua(['things', 'create', '--help'], { contract });
				expect(help.exitCode).toBe(0);
				expect(help.requests).toEqual([]);
			}).pipe(Effect.scoped)
	);

	it.effect('bounds a stalled discovery request and still returns the original error', () =>
		Effect.gen(function* () {
			const contract = yield* contractOf(3);
			const operation = yield* Effect.fromNullishOr(contract.operations[0]);
			const program = diagnoseContractFailure(
				operationContext(contract, operation),
				{ body: { name: 'long-name' } },
				new OperationFailure({ operationId: operation.id, reason: 'input', issues: [] })
			).pipe(
				Effect.provideService(
					HttpClient.HttpClient,
					HttpClient.make(() => Effect.never)
				),
				Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({}))
			);
			const fiber = yield* program.pipe(Effect.forkChild);
			yield* TestClock.adjust('2 seconds');
			const error = yield* Fiber.join(fiber);
			expect(error._tag).toBe('AkuaCliError');
			expect(error).toMatchObject({ code: 'AKUA_INPUT_INVALID', exitCode: 2 });
			expect(JSON.stringify(error)).not.toContain(upgrade);
		})
	);
});
