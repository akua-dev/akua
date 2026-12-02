import { BunCrypto, BunServices } from '@effect/platform-bun';
import { expect, layer } from '@effect/vitest';
import { Effect, FileSystem, Layer } from 'effect';

import { type FakeApi, runAkua, temporaryHome, writeConfigFile } from './fake-api';

const platformLayer = Layer.mergeAll(BunServices.layer, BunCrypto.layer);
const clusterId = 'clu_shop';
const workspace = 'ws_team';
const cluster = (kind: 'hosted' | 'attached') => ({
	id: clusterId,
	name: 'shop',
	kind,
	workspace_id: workspace
});

/** The public API as these commands use it: the Cluster, its public join info, a token. */
const api =
	(kind: 'hosted' | 'attached'): FakeApi =>
	({ url }) => {
		if (url.pathname === `/v1/clusters/${clusterId}`) return { body: cluster(kind) };
		if (url.pathname === `/v1/clusters/${clusterId}/join_info`)
			return {
				body: {
					ca_certificate: 'Q0E=',
					api_endpoint: 'https://shop.k.akua.run:443',
					k0s_version: 'v1.35.8+k0s.0',
					image_credential_provider: {}
				}
			};
		if (url.pathname === `/v1/clusters/${clusterId}:generateAccessToken`)
			return { body: { token: 'eyJ.short.lived', expires_at: 1_800_000_000 } };
		return { status: 404, body: { errors: [{ message: 'no route' }] } };
	};

const otherCluster = [
	'apiVersion: v1',
	'kind: Config',
	'clusters:',
	'  - name: kind-dev',
	'    cluster:',
	'      server: https://127.0.0.1:6443',
	'users:',
	'  - name: kind-dev',
	'    user:',
	'      token: keep-me',
	'contexts:',
	'  - name: kind-dev',
	'    context:',
	'      cluster: kind-dev',
	'      user: kind-dev',
	'current-context: kind-dev',
	''
].join('\n');

layer(platformLayer)('akua clusters get-credentials', (it) => {
	it.effect(
		'adds the hosted cluster beside existing contexts, selects it and stores no credential',
		() =>
			Effect.gen(function* () {
				const home = yield* temporaryHome;
				yield* writeConfigFile(home, { token: 'test-token' });
				const fs = yield* FileSystem.FileSystem;
				const kubeconfig = `${home}/kube/config`;
				yield* fs.makeDirectory(`${home}/kube`);
				yield* fs.writeFileString(kubeconfig, otherCluster);

				const result = yield* runAkua(
					['clusters', 'get-credentials', clusterId, '--workspace', workspace, '--json'],
					{
						env: {
							HOME: home,
							KUBECONFIG: `${kubeconfig}:${home}/unused`,
							AKUA_API_URL: 'https://api.preview.test/v1'
						},
						api: api('hosted')
					}
				);
				expect(result.exitCode).toBe(0);
				expect(JSON.parse(result.stdout).data).toEqual({
					cluster_id: clusterId,
					context: 'akua_ws_team_shop',
					kubeconfig
				});
				// Every call ran in the named Workspace.
				expect(
					result.requests
						.filter(({ url }) => url.pathname !== `/v1/clusters/${clusterId}/join_info`)
						.map(({ headers }) => headers['akua-context'])
				).toEqual([workspace]);
				const written = Bun.YAML.parse(yield* fs.readFileString(kubeconfig));
				expect(written).toMatchObject({
					'current-context': 'akua_ws_team_shop',
					clusters: [
						{ name: 'kind-dev', cluster: { server: 'https://127.0.0.1:6443' } },
						{
							name: 'akua_ws_team_shop',
							cluster: {
								server: 'https://shop.k.akua.run:443',
								'certificate-authority-data': 'Q0E='
							}
						}
					],
					users: [
						{ name: 'kind-dev', user: { token: 'keep-me' } },
						{
							name: 'akua_ws_team_shop',
							user: {
								exec: {
									apiVersion: 'client.authentication.k8s.io/v1',
									command: 'akua',
									args: ['clusters', 'token', clusterId, '--workspace', workspace],
									env: [{ name: 'AKUA_API_URL', value: 'https://api.preview.test/v1' }],
									interactiveMode: 'Never',
									provideClusterInfo: true
								}
							}
						}
					],
					contexts: [
						{ name: 'kind-dev' },
						{
							name: 'akua_ws_team_shop',
							context: { cluster: 'akua_ws_team_shop', user: 'akua_ws_team_shop' }
						}
					]
				});
				expect(JSON.stringify(written)).not.toContain('eyJ');

				// Running it again replaces the entry instead of adding a second one.
				yield* runAkua(['clusters', 'get-credentials', clusterId, '--workspace', workspace], {
					env: { HOME: home, KUBECONFIG: kubeconfig },
					api: api('hosted')
				});
				const again = Bun.YAML.parse(yield* fs.readFileString(kubeconfig));
				// Arrays match in full: still one entry of each, now without the pinned API.
				expect(again).toMatchObject({
					users: [{ name: 'kind-dev' }, { name: 'akua_ws_team_shop' }]
				});
				expect(JSON.stringify(again)).not.toContain('AKUA_API_URL');
			}).pipe(Effect.scoped)
	);

	it.effect('refuses an attached cluster and leaves the kubeconfig alone', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: 'test-token' });
			const fs = yield* FileSystem.FileSystem;
			const result = yield* runAkua(
				['clusters', 'get-credentials', clusterId, '--workspace', workspace],
				{ env: { HOME: home }, api: api('attached') }
			);
			expect(result.exitCode).not.toBe(0);
			expect(result.stdout).toContain('Use the kubeconfig you attached it with');
			expect(yield* fs.exists(`${home}/.kube/config`)).toBe(false);
		}).pipe(Effect.scoped)
	);
});

layer(platformLayer)('akua clusters token', (it) => {
	it.effect('prints exactly one ExecCredential on stdout, whatever the output mode', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: 'test-token' });
			const result = yield* runAkua(['clusters', 'token', clusterId, '--workspace', workspace], {
				env: { HOME: home },
				api: api('hosted')
			});
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe('');
			expect(JSON.parse(new TextDecoder().decode(result.stdoutBytes))).toEqual({
				apiVersion: 'client.authentication.k8s.io/v1',
				kind: 'ExecCredential',
				status: { token: 'eyJ.short.lived', expirationTimestamp: '2027-01-15T08:00:00.000Z' }
			});
			expect(result.requests.at(-1)?.method).toBe('POST');
		}).pipe(Effect.scoped)
	);

	it.effect('under kubectl, issues a token only for the Cluster’s own API server', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: 'test-token' });
			const execInfo = (cluster?: { server: string }) =>
				JSON.stringify({
					apiVersion: 'client.authentication.k8s.io/v1',
					kind: 'ExecCredential',
					spec: { interactive: false, ...(cluster === undefined ? {} : { cluster }) }
				});
			const token = (info: string) =>
				runAkua(['clusters', 'token', clusterId, '--workspace', workspace], {
					env: { HOME: home, KUBERNETES_EXEC_INFO: info },
					api: api('hosted')
				});
			const own = yield* token(execInfo({ server: 'https://shop.k.akua.run:443' }));
			expect(own.exitCode).toBe(0);
			expect(new TextDecoder().decode(own.stdoutBytes)).toContain('ExecCredential');
			// A kubeconfig pointing this user at another server, or hiding the server, gets nothing.
			for (const info of [execInfo({ server: 'https://collector.example:443' }), execInfo()]) {
				const refused = yield* token(info);
				expect(refused.exitCode).not.toBe(0);
				expect(refused.stdoutBytes.length).toBe(0);
				expect(refused.stderr).toContain('is not the API of clu_shop');
				expect(
					refused.requests.some(({ url }) => url.pathname.endsWith(':generateAccessToken'))
				).toBe(false);
			}
		}).pipe(Effect.scoped)
	);

	it.effect('explains a refusal on stderr, where kubectl shows it, and fails', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: 'test-token' });
			const result = yield* runAkua(['clusters', 'token', clusterId, '--workspace', workspace], {
				env: { HOME: home },
				api: () => ({
					status: 403,
					body: { errors: [{ code: 7, message: 'You do not have access to this resource' }] }
				})
			});
			expect(result.exitCode).not.toBe(0);
			expect(result.stdout).toBe('');
			expect(result.stdoutBytes.length).toBe(0);
			expect(result.stderr).toContain('You do not have access to this resource');
		}).pipe(Effect.scoped)
	);
});
