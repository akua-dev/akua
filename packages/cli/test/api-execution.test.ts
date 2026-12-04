import { BunCrypto, BunServices } from '@effect/platform-bun';
import { expect, layer } from '@effect/vitest';
import { Context, Effect, FileSystem, Layer, Stdio, Stream } from 'effect';

import type { ApiContract } from '../src/api/contract';
import { contract } from '../src/generated/contract.gen';
import { PublicInput } from '../src/runtime/services';
import { PublicInputLayer } from '../src/runtime/services-live';

import { runAkua as runProgram, type RunOptions, temporaryHome, writeConfigFile } from './fake-api';
const hostTests = layer(Layer.mergeAll(BunServices.layer, BunCrypto.layer));

hostTests('generated wait timeout help', (it) => {
	it.effect('retains seconds, default, and schema bounds without contacting the API', () =>
		Effect.gen(function* () {
			const result = yield* runProgram(['operations', 'wait', '--help']);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain('seconds');
			expect(result.stdout).toContain('Default 30');
			expect(result.stdout).toContain('1..60');
			expect(result.requests).toEqual([]);
		})
	);

	it.effect('rejects out-of-range timeout values before dispatch', () =>
		Effect.gen(function* () {
			for (const timeout of ['0', '61', '600']) {
				const result = yield* runProgram([
					'operations',
					'wait',
					'op_fixture',
					'--timeout',
					timeout,
					'--json'
				]);
				expect(result.exitCode).toBe(2);
				expect(JSON.parse(result.stdout).error.code).toBe('AKUA_INPUT_INVALID');
				expect(result.requests.map(({ method, url }) => [method, url.pathname])).toEqual([
					['GET', '/openapi.json']
				]);
			}
		})
	);
});

/** Transport and secret handling are generic CLI features, independent of published routes. */
const protocolContract: ApiContract = {
	...contract,
	resources: [...contract.resources, { name: 'protocol', title: 'Protocol fixture' }],
	parameters: {
		...contract.parameters,
		'protocol:id': {
			name: 'id',
			in: 'path',
			required: true,
			schema: { type: 'string', minLength: 1 }
		},
		'protocol:path': { name: 'path', in: 'query', required: true, schema: { type: 'string' } },
		'protocol:lookup': { name: 'lookup', in: 'query', required: true, schema: { type: 'string' } },
		'protocol:tail': {
			name: 'tail',
			in: 'query',
			required: false,
			schema: { type: 'integer', minimum: 1, maximum: 100 }
		},
		'protocol:stream': { name: 'stream_id', in: 'path', required: true, schema: { type: 'string' } }
	},
	operations: [
		...contract.operations,
		{
			id: 'protocol.privateString',
			method: 'POST',
			path: '/protocol/private-string',
			summary: 'Send a private string',
			auth: true,
			parameters: [],
			body: {
				required: true,
				schema: {
					type: 'object',
					properties: { name: { type: 'string' }, value: { type: 'string', format: 'password' } },
					required: ['name', 'value'],
					additionalProperties: false
				}
			}
		},
		{
			id: 'protocol.privateObject',
			method: 'POST',
			path: '/protocol/private-object',
			summary: 'Send a private object',
			auth: true,
			parameters: [],
			body: {
				required: true,
				schema: {
					type: 'object',
					properties: {
						name: { type: 'string' },
						credentials: {
							type: 'object',
							properties: {
								username: { type: 'string' },
								password: { type: 'string', format: 'password' }
							},
							required: ['username', 'password'],
							additionalProperties: false
						}
					},
					required: ['name', 'credentials'],
					additionalProperties: false
				}
			}
		},
		{
			id: 'protocol.optional',
			method: 'POST',
			path: '/protocol/{id}:optional',
			summary: 'Send an optional body',
			auth: true,
			parameters: ['protocol:id', 'header:if-match'],
			body: {
				required: false,
				schema: {
					type: 'object',
					properties: { cascade: { type: 'boolean' } },
					additionalProperties: false
				}
			}
		},
		{
			id: 'protocol.resolve',
			method: 'GET',
			path: '/protocol/resolve',
			summary: 'Resolve anonymously',
			auth: false,
			parameters: ['protocol:lookup']
		},
		{
			id: 'protocol.events',
			method: 'GET',
			path: '/protocol/{id}:events',
			summary: 'Read events',
			auth: true,
			parameters: ['protocol:id', 'protocol:tail'],
			stream: { failureEvent: 'effect/http-api/stream/failure' }
		},
		{
			id: 'protocol.upload',
			method: 'POST',
			path: '/protocol/{id}:upload',
			summary: 'Upload bytes',
			auth: true,
			parameters: ['protocol:id', 'protocol:path'],
			upload: { required: true }
		},
		{
			id: 'protocol.download',
			method: 'POST',
			path: '/protocol/{id}:download',
			summary: 'Download bytes',
			auth: true,
			parameters: ['protocol:id'],
			download: true,
			body: {
				required: true,
				schema: {
					type: 'object',
					properties: { path: { type: 'string' } },
					required: ['path'],
					additionalProperties: false
				}
			}
		},
		{
			id: 'protocol.lines',
			method: 'GET',
			path: '/protocol/{id}/streams/{stream_id}',
			summary: 'Read lines',
			auth: true,
			parameters: ['protocol:id', 'protocol:stream'],
			lines: true
		}
	]
};

const runAkua = (argv: readonly string[], options: RunOptions = {}) =>
	runProgram(argv, { ...options, contract: protocolContract });

/** Signed in with an explicit Workspace for the protocol under test. */
const signedIn = Effect.gen(function* () {
	const home = yield* temporaryHome;
	yield* writeConfigFile(home, { token: 'test-token' });
	return { HOME: home, AKUA_WORKSPACE: 'ws_team' };
});

const accepted = () => ({ status: 202, body: { id: 'op_1', done: false } });
hostTests((it) => {
	it.effect(
		'revoke join token waits through nonterminal responses and returns only terminal success',
		() =>
			Effect.gen(function* () {
				const env = yield* signedIn;
				const id = 'op_w1.cj1.ws_team.clu_00000000000000000.0123456789abcdef0123456789abcdef';
				let waits = 0;
				const result = yield* runProgram(
					[
						'clusters',
						'revoke-join-token',
						'clu_00000000000000000',
						'abc123',
						'--idempotency-key',
						'revoke-1',
						'--json'
					],
					{
						env,
						api: ({ method }) =>
							method === 'DELETE'
								? { status: 202, body: { id, state: 'RUNNING', done: false } }
								: {
										body:
											++waits === 1
												? { id, state: 'RUNNING', done: false }
												: { id, state: 'SUCCEEDED', done: true }
									}
					}
				);
				expect(result.exitCode).toBe(0);
				expect(result.requests[0]?.method).toBe('DELETE');
				expect(result.requests[0]?.url.pathname).toBe(
					'/v1/clusters/clu_00000000000000000/join_tokens/abc123'
				);
				const output = JSON.parse(result.stdout);
				expect(output.data).toEqual({ id, state: 'SUCCEEDED', done: true });
				expect(result.requests.slice(1).map((request) => request.url.pathname)).toEqual([
					`/v1/operations/${id}:wait`,
					`/v1/operations/${id}:wait`
				]);
				expect(output.next_steps).toBeUndefined();
			}).pipe(Effect.scoped)
	);

	it.effect('revoke join token exits nonzero with the terminal Operation failure reason', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const id = 'op_w1.cj1.ws_team.clu_00000000000000000.0123456789abcdef0123456789abcdef';
			const result = yield* runProgram(
				[
					'clusters',
					'revoke-join-token',
					'clu_00000000000000000',
					'abc123',
					'--idempotency-key',
					'revoke-failed',
					'--json'
				],
				{
					env,
					api: ({ method }) =>
						method === 'DELETE'
							? { status: 202, body: { id, state: 'RUNNING', done: false } }
							: {
									body: {
										id,
										state: 'FAILED',
										done: true,
										error: {
											reason: 'join-token-revocation-unconfirmed',
											message: 'Connector refused removal; retry'
										}
									}
								}
				}
			);
			expect(result.exitCode).not.toBe(0);
			expect(JSON.parse(result.stdout).error.message).toContain('Connector refused removal; retry');
			expect(JSON.parse(result.stdout).error.response.error.reason).toBe(
				'join-token-revocation-unconfirmed'
			);
		}).pipe(Effect.scoped)
	);

	it.effect(
		'generates installs update and sends a masked PATCH with etag and stable retry key',
		() =>
			Effect.gen(function* () {
				const env = yield* signedIn;
				const body = { package_version: '2.0.0', update_mask: 'package_version' };
				const args = [
					'installs',
					'update',
					'inst_00000000000000000',
					'--if-match',
					'3',
					'--idempotency-key',
					'update-1',
					'--input',
					'-',
					'--json'
				];
				const result = yield* runProgram(args, {
					env,
					inputs: { '-': JSON.stringify({ body }) },
					api: accepted
				});
				expect(result.exitCode, result.stderr || result.stdout).toBe(0);
				expect(result.requests).toHaveLength(1);
				expect(result.requests[0]).toMatchObject({
					method: 'PATCH',
					body,
					headers: { 'if-match': '3', 'idempotency-key': 'update-1', 'akua-context': 'ws_team' }
				});
				expect(result.requests[0]?.url.pathname).toBe('/v1/installs/inst_00000000000000000');
				const invalid = yield* runProgram(args, {
					env,
					inputs: { '-': JSON.stringify({ body: { update_mask: 'inputs' } }) },
					api: accepted
				});
				expect(invalid.exitCode).toBe(2);
				expect(invalid.requests.some((request) => request.method === 'PATCH')).toBe(false);
			}).pipe(Effect.scoped)
	);

	it.effect(
		'creates a hosted Cluster with its server in one call: --node-pools and --input send the same pool, unchanged',
		() =>
			Effect.gen(function* () {
				const env = yield* signedIn;
				// Both forms send this pool exactly as given: the CLI adds no ID, locations, labels or image.
				const pool = { machine_type: 'cx23', node_count: 1 };
				const body = { kind: 'hosted', name: 'shop', region_id: 'reg_1', node_pools: [pool] };
				const withFlags = yield* runProgram(
					[
						'clusters',
						'create',
						'--kind',
						'hosted',
						'--name',
						'shop',
						'--region-id',
						'reg_1',
						'--node-pools',
						JSON.stringify([pool]),
						'--json'
					],
					{ env, api: accepted }
				);
				const withInput = yield* runProgram(['clusters', 'create', '--input', '-', '--json'], {
					env,
					inputs: { '-': JSON.stringify({ body }) },
					api: accepted
				});
				for (const result of [withFlags, withInput]) {
					expect(result.exitCode, result.stderr || result.stdout).toBe(0);
					const creates = result.requests.filter((request) => request.method === 'POST');
					expect(creates).toHaveLength(1);
					expect(creates[0]?.url.pathname).toBe('/v1/clusters');
					expect(creates[0]?.headers).toMatchObject({ 'akua-context': 'ws_team' });
					expect(creates[0]?.body).toStrictEqual(body);
				}
			}).pipe(Effect.scoped)
	);

	it.effect('sends Cluster cascade consent only with the generated --force flag', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const args = ['clusters', 'delete', 'clu_1', '--if-match', '4', '--json'];
			const ordinary = yield* runAkua(args, { env, api: accepted });
			const forced = yield* runAkua([...args, '--force'], { env, api: accepted });
			expect(ordinary.exitCode, ordinary.stderr).toBe(0);
			expect(forced.exitCode, forced.stderr).toBe(0);
			expect(ordinary.requests[0]?.url.searchParams.get('force')).not.toBe('true');
			expect(forced.requests[0]?.url.searchParams.get('force')).toBe('true');
			expect(forced.requests[0]?.method).toBe('DELETE');
		}).pipe(Effect.scoped)
	);
});

hostTests('secret values', (it) => {
	const createGeneric = ['protocol', 'private-string', '--name', 'token'];

	it.effect('sends a Vault payload from a file or stdin without printing it', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const payload = '\uFEFFfixture line one\nfixture line two\r\n';
			const path = `${env.HOME}/secret.txt`;
			yield* (yield* FileSystem.FileSystem).writeFileString(path, payload);
			for (const source of [path, '-']) {
				const stdin =
					source === '-' ? Stream.make(new TextEncoder().encode(payload)) : Stream.empty;
				const services = yield* Layer.build(
					PublicInputLayer.pipe(Layer.provide(Stdio.layerTest({ stdin })))
				);
				const result = yield* runProgram(
					['secrets', 'create', 'default', '--secret-id', 'db', '--payload-file', source, '--json'],
					{ env, publicInput: Context.get(services, PublicInput), api: accepted }
				);
				expect(result.exitCode, result.stderr || result.stdout).toBe(0);
				expect(result.requests[0]?.body).toStrictEqual({ secret_id: 'db', payload });
				expect(result.stdout + result.stderr).not.toContain('fixture line');
			}
		}).pipe(Effect.scoped)
	);

	it.effect('does not print a rejected credential from the credential map', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const result = yield* runProgram(
				[
					'connections',
					'set-credential',
					'default',
					'conn_registry',
					'--fields-file',
					'-',
					'--json'
				],
				{ env, inputs: { '-': '{"private-test-marker":"private-test-marker"}' }, api: accepted }
			);
			expect(result.exitCode).toBe(2);
			expect(result.stdout).toContain('AKUA_INPUT_INVALID');
			expect(result.stdout).toContain('--fields-file Unexpected key');
			expect(result.stdout + result.stderr).not.toContain('private-test-marker');
			expect(result.requests.some((request) => request.method === 'POST')).toBe(false);
		}).pipe(Effect.scoped)
	);

	it.effect('passes the complete invitation token text from stdin to the API', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const token = `org_${'a'.repeat(32)}.orgi_abcdefghij0123456.${'A'.repeat(43)}\n`;
			const result = yield* runProgram(
				['organizations', 'accept-invitation-token', '--token-file', '-', '--json'],
				{ env, inputs: { '-': token }, api: accepted }
			);
			expect(result.exitCode, result.stdout).toBe(0);
			expect(result.requests[0]?.body).toEqual({ token });
		}).pipe(Effect.scoped)
	);

	it.effect('reports a credential length limit without printing the key or value', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const result = yield* runProgram(
				[
					'connections',
					'set-credential',
					'default',
					'conn_registry',
					'--fields-file',
					'-',
					'--json'
				],
				{
					env,
					inputs: { '-': JSON.stringify({ PRIVATE_KEY: 'private-marker'.repeat(700) }) },
					api: accepted
				}
			);
			expect(result.exitCode).toBe(2);
			expect(result.stdout).toContain('8192');
			expect(result.stdout + result.stderr).not.toMatch(/PRIVATE_KEY|private-marker/);
			expect(result.requests.some((request) => request.method === 'POST')).toBe(false);
		}).pipe(Effect.scoped)
	);

	it.effect('reports the expected credential type without printing the key or value', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const result = yield* runProgram(
				[
					'connections',
					'set-credential',
					'default',
					'conn_registry',
					'--fields-file',
					'-',
					'--json'
				],
				{ env, inputs: { '-': '{"PRIVATE_KEY":90210345}' }, api: accepted }
			);
			expect(result.exitCode).toBe(2);
			expect(result.stdout).toContain('--fields-file Expected string');
			expect(result.stdout + result.stderr).not.toMatch(/PRIVATE_KEY|90210345/);
		}).pipe(Effect.scoped)
	);

	it.effect('reads a secret from stdin with --<flag>-file - and does not warn', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua([...createGeneric, '--value-file', '-', '--json'], {
				env,
				inputs: { '-': 's3cret-from-stdin\n' },
				api: accepted
			});

			expect(result.exitCode).toBe(0);
			expect(result.requests[0]?.body).toMatchObject({ value: 's3cret-from-stdin\n' });
			expect(result.stderr).toBe('');
		}).pipe(Effect.scoped)
	);

	it.effect('rejects inline secret flags before dispatch', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			for (const command of [
				['organizations', 'accept-invitation-token', '--token'],
				['secrets', 'create', 'default', '--secret-id', 'db', '--payload'],
				['connections', 'set-credential', 'default', 'conn_registry', '--fields'],
				['order-drafts', 'redeem', 'odft_test', '--sensitive-values']
			]) {
				const result = yield* runProgram([...command, 'private-inline-marker', '--json'], { env });
				expect(result.exitCode).toBe(2);
				// A rejected unknown flag may run the anonymous live-contract diagnosis (GET /openapi.json)
				// when no contract is cached; it never carries argv or credentials.
				for (const request of result.requests) {
					expect([request.method, request.url.pathname, request.body]).toEqual([
						'GET',
						'/openapi.json',
						undefined
					]);
					expect(Object.keys(request.headers).map((name) => name.toLowerCase())).not.toContain(
						'authorization'
					);
					expect(
						JSON.stringify([request.url.href, request.headers, request.body ?? null])
					).not.toContain('private-inline-marker');
				}
				expect(result.stdout + result.stderr).not.toContain('private-inline-marker');
			}
		}).pipe(Effect.scoped)
	);

	it.effect('rejects stdin shared by --input and a secret file flag', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const result = yield* runAkua(
				[...createGeneric, '--value-file', '-', '--input', '-', '--json'],
				{
					env,
					inputs: { '-': '{"body":{"name":"token","value":"from-input"}}' },
					api: accepted
				}
			);

			expect(result.exitCode).toBe(2);
			expect(JSON.parse(result.stdout).error.message).toContain('stdin');
			expect(result.requests).toEqual([]);
		}).pipe(Effect.scoped)
	);

	it.effect('names the secret file flag when its file cannot be read', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const result = yield* runAkua([...createGeneric, '--value-file', 'missing.txt', '--json'], {
				env,
				api: accepted
			});

			expect(result.exitCode).toBe(2);
			expect(JSON.parse(result.stdout).error.message).toContain('--value-file');
			expect(JSON.parse(result.stdout).error.message).not.toContain('--input file');
			expect(result.requests).toEqual([]);
		}).pipe(Effect.scoped)
	);

	it.effect('reads a JSON field that contains secrets from a file', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua(
				[
					'protocol',
					'private-object',
					'--name',
					'ghcr',
					'--credentials-file',
					'credentials.json',
					'--json'
				],
				{
					env,
					inputs: { 'credentials.json': '{"username":"bot","password":"pw"}\n' },
					api: () => ({ status: 201, body: { id: 'rc_1' } })
				}
			);

			expect(result.requests[0]?.body).toMatchObject({
				credentials: { username: 'bot', password: 'pw' }
			});
			expect(result.stderr).toBe('');
		}).pipe(Effect.scoped)
	);

	it.effect('reads sensitive OrderDraft configuration as JSON from stdin', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const result = yield* runProgram(
				[
					'order-drafts',
					'redeem',
					'odft_test',
					'--if-match',
					'1',
					'--sensitive-values-file',
					'-',
					'--json'
				],
				{ env, inputs: { '-': '{"password":"private-json-value"}' }, api: accepted }
			);
			expect(result.exitCode, result.stdout).toBe(0);
			expect(result.requests[0]?.body).toMatchObject({
				sensitive_values: { password: 'private-json-value' }
			});
			expect(result.stdout + result.stderr).not.toContain('private-json-value');
		}).pipe(Effect.scoped)
	);
});

hostTests('request assembly', (it) => {
	it.effect('encodes path segments and keeps literal custom verbs', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const proxied = yield* runAkua(['clusters', 'get', 'clu/a', '--json'], {
				env,
				api: () => ({ body: {} })
			});
			const selected = yield* runAkua(['operations', 'wait', 'op/1', '--timeout', '3', '--json'], {
				env,
				api: () => ({ body: {} })
			});

			expect(proxied.requests[0]?.url.pathname).toBe('/v1/clusters/clu%2Fa');
			expect(selected.requests[0]?.url.pathname).toBe('/v1/operations/op%2F1:wait');
			expect(selected.requests[0]?.url.search).toBe('?timeout=3');
		}).pipe(Effect.scoped)
	);

	it.effect('omits an optional body nobody supplied and keeps an explicit one', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const omitted = yield* runAkua(
				['protocol', 'optional', 'entry_1', '--if-match', 'e', '--json'],
				{
					env,
					api: accepted
				}
			);
			const explicit = yield* runAkua(
				['protocol', 'optional', 'entry_1', '--input', '-', '--json'],
				{
					env,
					inputs: { '-': '{"headers":{"if-match":"e"},"body":{"cascade":true}}' },
					api: accepted
				}
			);

			expect(omitted.requests[0]?.body).toBeUndefined();
			expect(explicit.requests[0]?.body).toEqual({ cascade: true });
		}).pipe(Effect.scoped)
	);

	it.effect('rejects invalid request partitions without dispatching the operation', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const nullBody = yield* runAkua(
				['protocol', 'optional', 'entry_1', '--input', '-', '--json'],
				{
					env,
					inputs: { '-': '{"headers":{"if-match":"e"},"body":null}' },
					api: accepted
				}
			);
			const extraPartition = yield* runAkua(['clusters', 'get', '--input', '-', '--json'], {
				env,
				inputs: { '-': '{"path":{"id":"clu_1"},"query":{}}' },
				api: accepted
			});
			const notJson = yield* runAkua(['clusters', 'get', '--input', '-', '--json'], {
				env,
				inputs: { '-': '{"path":' },
				api: accepted
			});

			for (const result of [nullBody, extraPartition, notJson]) {
				expect(result.exitCode).toBe(2);
				expect(JSON.parse(result.stdout).error.code).toBe('AKUA_INPUT_INVALID');
			}
			expect(nullBody.requests.map(({ method, url }) => [method, url.pathname])).toEqual([
				['GET', '/openapi.json']
			]);
			expect(extraPartition.requests).toEqual([]);
			expect(notJson.requests).toEqual([]);
		}).pipe(Effect.scoped)
	);
});

hostTests('authentication', (it) => {
	it.effect('anonymous operations send no credential and never read the config file', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, 'not an object');

			const result = yield* runAkua(['protocol', 'resolve', '--lookup', 'abc', '--json'], {
				env: { HOME: home, AKUA_API_TOKEN: 'environment-token' },
				api: () => ({ body: { id: 'offer_1' } })
			});

			expect(result.exitCode).toBe(0);
			expect(result.requests[0]?.url.search).toBe('?lookup=abc');
			expect(result.requests[0]?.headers.authorization).toBeUndefined();
		}).pipe(Effect.scoped)
	);

	it.effect('AKUA_API_TOKEN is the bearer token when set', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua(['clusters', 'list', '--json'], {
				env: { ...env, AKUA_API_TOKEN: 'environment-token' },
				api: () => ({ body: { data: [] } })
			});

			expect(result.requests[0]?.headers.authorization).toBe('Bearer environment-token');
		}).pipe(Effect.scoped)
	);
});

hostTests('responses', (it) => {
	for (const status of [500, 502, 503, 504, 520, 522, 530]) {
		it.effect(`reports HTTP ${status} as unavailable with a retry hint`, () =>
			Effect.gen(function* () {
				const env = yield* signedIn;
				const result = yield* runAkua(['regions', 'list', '--json'], {
					env,
					api: () => ({ status, text: 'error code: 1033', contentType: 'text/plain' })
				});
				const error = JSON.parse(result.stdout).error;
				expect(result.exitCode).toBe(6);
				expect(error).toMatchObject({
					type: 'api_error',
					code: 'AKUA_API_ERROR',
					status,
					response: { raw: 'error code: 1033' }
				});
				expect(error.message).toMatch(/unavailable/i);
				expect(error.message).toMatch(/try again/i);
				expect(error.message).not.toMatch(/reject/i);
			}).pipe(Effect.scoped)
		);
	}

	it.effect('keeps a structured server error code and body while explaining unavailability', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const body = {
				success: false,
				errors: [{ code: 7011, message: 'Origin unreachable' }],
				result: {}
			};
			const result = yield* runAkua(['regions', 'list', '--json'], {
				env,
				api: () => ({ status: 503, body })
			});
			const error = JSON.parse(result.stdout).error;
			expect(result.exitCode).toBe(6);
			expect(error).toMatchObject({ code: 'AKUA_API_7011', status: 503, response: body });
			expect(error.message).toBe(
				'The Akua API is temporarily unavailable (HTTP 503). Origin unreachable. Please try again in a few minutes.'
			);
		}).pipe(Effect.scoped)
	);

	it.effect('keeps a structured API error without echoing request values', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const sentinel = 'secret-input-sentinel';
			const apiError = {
				success: false,
				errors: [{ code: 7002, message: 'Machine allocation conflicts.' }],
				result: {}
			};

			const result = yield* runAkua(
				[
					'clusters',
					'create',
					'--kind',
					'hosted',
					'--region-id',
					'reg_1',
					'--name',
					sentinel,
					'--json'
				],
				{ env, api: () => ({ status: 409, body: apiError }) }
			);

			expect(result.exitCode).toBe(5);
			expect(JSON.parse(result.stdout).error).toMatchObject({
				type: 'api_error',
				code: 'AKUA_API_7002',
				status: 409,
				message: 'Machine allocation conflicts.',
				response: apiError
			});
			expect(result.stdout).not.toContain(sentinel);
		}).pipe(Effect.scoped)
	);

	it.effect('keeps a non-JSON error body as truncated raw text', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua(['clusters', 'list', '--json'], {
				env,
				api: () => ({
					status: 502,
					text: `bad gateway\n${'x'.repeat(5000)}`,
					contentType: 'text/plain'
				})
			});

			const error = JSON.parse(result.stdout).error;
			expect(result.exitCode).toBe(6);
			expect(error.status).toBe(502);
			expect(error.response.raw.startsWith('bad gateway\\nxxx')).toBe(true);
			expect(error.response.raw.length).toBeLessThan(2100);
		}).pipe(Effect.scoped)
	);

	it.effect('a success body that is not JSON is a contract error', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua(['clusters', 'list', '--json'], {
				env,
				api: () => ({ text: '<html>', contentType: 'text/html' })
			});

			expect(result.exitCode).toBe(6);
			expect(JSON.parse(result.stdout).error.code).toBe('AKUA_API_CONTRACT_ERROR');
		}).pipe(Effect.scoped)
	);

	it.effect('streams Server-Sent Events: JSON lines for machines, log content for people', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const events = [
				'event: message\ndata: {"content":"hello","podName":"web-0"}\n\n',
				'event: message\ndata: {"content":"world","podName":"web-0"}\n\n',
				'event: end\ndata: {}\n\n'
			].join('');
			const api = () => ({ text: events, contentType: 'text/event-stream' });

			const machine = yield* runAkua(['protocol', 'events', 'entry_1', '--tail', '2', '--json'], {
				env,
				api
			});
			const person = yield* runAkua(['protocol', 'events', 'entry_1'], { env, api, tty: true });

			expect(machine.requests[0]?.url.search).toBe('?tail=2');
			expect(
				machine.stdout
					.trim()
					.split('\n')
					.map((line) => JSON.parse(line))
			).toEqual([
				{
					status: 'ok',
					command: 'akua protocol events',
					data: { event: 'message', data: '{"content":"hello","podName":"web-0"}' }
				},
				{
					status: 'ok',
					command: 'akua protocol events',
					data: { event: 'message', data: '{"content":"world","podName":"web-0"}' }
				},
				{ status: 'ok', command: 'akua protocol events', data: { event: 'end', data: '{}' } }
			]);
			expect(person.stdout).toBe('hello\nworld\n');
		}).pipe(Effect.scoped)
	);

	it.effect('a stream failure event becomes an API error', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;
			const failure = JSON.stringify([{ _tag: 'Fail', error: { error: 'Pod not found' } }]);

			const result = yield* runAkua(['protocol', 'events', 'entry_1', '--json'], {
				env,
				api: () => ({
					text: `event: effect/http-api/stream/failure\ndata: ${failure}\n\n`,
					contentType: 'text/event-stream'
				})
			});

			expect(result.exitCode).toBe(1);
			expect(JSON.parse(result.stdout).error).toMatchObject({
				type: 'api_error',
				message: 'Pod not found'
			});
		}).pipe(Effect.scoped)
	);
});

hostTests('inputs that must not reach the API or the terminal', (it) => {
	it.effect('a create without its required flags fails locally and names them', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua(['clusters', 'create', '--json'], { env, api: accepted });

			expect(result.exitCode).toBe(2);
			expect(result.requests.map(({ method, url }) => [method, url.pathname])).toEqual([
				['GET', '/openapi.json']
			]);
			expect(JSON.parse(result.stdout).error.message).toBe(
				'Invalid input for akua clusters create: --kind is required; --name is required.'
			);
		}).pipe(Effect.scoped)
	);

	it.effect('a dot segment in a path argument is rejected without dispatching the operation', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua(['clusters', 'get', '..', '--json'], {
				env,
				api: accepted
			});

			expect(result.exitCode).toBe(2);
			expect(result.requests.map(({ method, url }) => [method, url.pathname])).toEqual([
				['GET', '/openapi.json']
			]);
			expect(JSON.parse(result.stdout).error.code).toBe('AKUA_INPUT_INVALID');
		}).pipe(Effect.scoped)
	);

	it.effect('an unreadable config file is a config error, not "not signed in"', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, 'not an object');

			const result = yield* runAkua(['clusters', 'list', '-w', 'ws_team', '--json'], {
				env: { HOME: home },
				api: accepted
			});

			expect(result.requests).toEqual([]);
			expect(JSON.parse(result.stdout).error.code).toBe('AKUA_CONFIG_ERROR');
		}).pipe(Effect.scoped)
	);

	it.effect('an empty --workspace is a usage error instead of a silent fallback', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua(['clusters', 'list', '--workspace=', '--json'], {
				env,
				api: accepted
			});

			expect(result.exitCode).toBe(2);
			expect(result.requests).toEqual([]);
			expect(JSON.parse(result.stdout).error.message).toBe('Missing value for --workspace.');
		}).pipe(Effect.scoped)
	);

	it.effect('a failed workspace lookup is reported as the lookup, not the command', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua(['clusters', 'create', '-w', 'my-team', '--json'], {
				env,
				api: () => ({ status: 401, body: { success: false, errors: [], result: {} } })
			});

			expect(result.requests.map((request) => request.url.pathname)).toEqual(['/v1/workspaces']);
			expect(JSON.parse(result.stdout).error.next_steps).toEqual([
				{ command: 'akua auth login', description: 'Sign in again.' }
			]);
		}).pipe(Effect.scoped)
	);

	it.effect('a rejected flag value is never echoed back', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua(
				[
					'installs',
					'create',
					'--region-id',
					'reg_1',
					'--initial-values',
					'{"t":"secret-value',
					'--json'
				],
				{ env, api: accepted }
			);

			expect(result.exitCode).toBe(2);
			expect(result.stdout).not.toContain('secret-value');
		}).pipe(Effect.scoped)
	);

	it.effect('--help in JSON mode names the command whose help it is', () =>
		Effect.gen(function* () {
			const result = yield* runAkua(['-o', 'json', 'clusters', 'create', '--help']);

			expect(JSON.parse(result.stdout).command).toBe('akua clusters create');
		}).pipe(Effect.scoped)
	);
});

hostTests('raw byte and NDJSON operations', (it) => {
	const encoder = new TextEncoder();
	const fileBytes = new Uint8Array([0, 255, 10, 13, 128]);
	const writeFile = ['protocol', 'upload', 'entry_1', '--path', '/work/a.bin', '--json'];

	it.effect('uploads a file as the raw request body with --body-file', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua([...writeFile, '--body-file', 'a.bin'], {
				env,
				inputs: { 'a.bin': 'raw é bytes' },
				api: () => ({ body: { path: '/work/a.bin' } })
			});

			expect(result.exitCode).toBe(0);
			expect(result.requests[0]).toMatchObject({ method: 'POST', body: undefined });
			expect(result.requests[0]?.headers['content-type']).toBe('application/octet-stream');
			expect(result.requests[0]?.bytes).toEqual(encoder.encode('raw é bytes'));
			expect(result.requests[0]?.url.pathname).toBe('/v1/protocol/entry_1:upload');
			expect(result.requests[0]?.url.searchParams.get('path')).toBe('/work/a.bin');
		}).pipe(Effect.scoped)
	);

	it.effect('uploads stdin with --body-file -', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua([...writeFile, '--body-file', '-'], {
				env,
				inputs: { '-': 'from stdin' },
				api: () => ({ body: { path: '/work/a.bin' } })
			});

			expect(result.requests[0]?.bytes).toEqual(encoder.encode('from stdin'));
		}).pipe(Effect.scoped)
	);

	it.effect('asks for the file to send and sends nothing without --body-file', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua(writeFile, { env });

			expect(result.exitCode).not.toBe(0);
			expect(result.requests).toEqual([]);
			expect(result.stdout).toContain('--body-file');
		}).pipe(Effect.scoped)
	);

	it.effect('rejects stdin used twice, for the request and the body', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua([...writeFile, '--body-file', '-', '--input', '-'], {
				env,
				inputs: { '-': '{}' }
			});

			expect(result.exitCode).not.toBe(0);
			expect(result.requests).toEqual([]);
			expect(result.stdout).toContain('stdin (-) can be used by only one input source');
		}).pipe(Effect.scoped)
	);

	const readFile = ['protocol', 'download', 'entry_1', '--path', '/work/a.bin'];
	const download = () => ({ bytes: fileBytes, contentType: 'application/octet-stream' });

	it.effect('writes a downloaded file to stdout as raw bytes', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua(readFile, { env, api: download });

			expect(result.exitCode).toBe(0);
			expect(result.stdoutBytes).toEqual(fileBytes);
			expect(result.stdout).toBe('');
			expect(result.requests[0]?.body).toEqual({ path: '/work/a.bin' });
		}).pipe(Effect.scoped)
	);

	it.effect('saves a downloaded file with --output-file and reports where', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua([...readFile, '--output-file', 'out.bin', '--json'], {
				env,
				api: download
			});

			expect(result.exitCode).toBe(0);
			expect(result.files['out.bin']).toEqual(fileBytes);
			expect(result.stdoutBytes).toEqual(new Uint8Array(0));
			expect(JSON.parse(result.stdout).data).toEqual({ output_file: 'out.bin', bytes: 5 });
		}).pipe(Effect.scoped)
	);

	it.effect('shows an API error for a download as JSON, not as bytes', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua([...readFile, '--json'], {
				env,
				api: () => ({ status: 404, body: { errors: [{ code: 404, message: 'No such file' }] } })
			});

			expect(result.exitCode).not.toBe(0);
			expect(result.stdoutBytes).toEqual(new Uint8Array(0));
			expect(result.stdout).toContain('No such file');
		}).pipe(Effect.scoped)
	);

	it.effect('prints an NDJSON stream line by line', () =>
		Effect.gen(function* () {
			const env = yield* signedIn;

			const result = yield* runAkua(['protocol', 'lines', 'entry_1', 'stream_1', '--json'], {
				env,
				api: () => ({
					text: '{"stream":"stdout","data":"a"}\n\n{"stream":"stderr","data":"b"}\n',
					contentType: 'application/x-ndjson'
				})
			});

			expect(result.exitCode).toBe(0);
			expect(
				result.stdout
					.trim()
					.split('\n')
					.map((line) => JSON.parse(line).data)
			).toEqual([
				{ event: 'line', data: '{"stream":"stdout","data":"a"}' },
				{ event: 'line', data: '{"stream":"stderr","data":"b"}' }
			]);
		}).pipe(Effect.scoped)
	);
});
