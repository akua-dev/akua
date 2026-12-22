import { BunCrypto, BunServices } from '@effect/platform-bun';
import { expect, layer } from '@effect/vitest';
import { Effect, FileSystem, Layer } from 'effect';
import { TestClock } from 'effect/testing';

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
			// Issued 15 minutes before the API's expiry, by a clock that agrees with the API's.
			yield* TestClock.setTime((1_800_000_000 - 900) * 1000);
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
			yield* TestClock.setTime(0);
			const own = yield* token(execInfo({ server: 'https://shop.k.akua.run:443' }));
			expect(own.exitCode).toBe(0);
			expect(new TextDecoder().decode(own.stdoutBytes)).toContain('ExecCredential');
			// Cached, so the refusals below also prove a cached token is not handed out.
			expect(yield* (yield* FileSystem.FileSystem).exists(cacheFile(home))).toBe(true);
			// A kubeconfig pointing this user at another server, hiding the server, or naming
			// something that is not an HTTPS URL, gets nothing.
			for (const info of [
				execInfo({ server: 'https://collector.example:443' }),
				execInfo(),
				execInfo({ server: 'collector' }),
				execInfo({ server: 'http://shop.k.akua.run:443' })
			]) {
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

	it.effect('fails closed when the Cluster’s API is not an HTTPS URL either', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: 'test-token' });
			// Two unparsable URLs, or two URLs of a scheme without an origin, must not match.
			for (const [own, named] of [
				['shop', 'collector'],
				['foo://shop', 'foo://collector']
			]) {
				const refused = yield* runAkua(['clusters', 'token', clusterId, '--workspace', workspace], {
					env: {
						HOME: home,
						KUBERNETES_EXEC_INFO: JSON.stringify({ spec: { cluster: { server: named } } })
					},
					api: (request) =>
						request.url.pathname === `/v1/clusters/${clusterId}/join_info`
							? { body: { ca_certificate: 'Q0E=', api_endpoint: own } }
							: api('hosted')(request)
				});
				expect(refused.exitCode).not.toBe(0);
				expect(refused.stdoutBytes.length).toBe(0);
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

/** What kubectl passes `akua clusters token` for the Cluster's own API server. */
const kubectlExecInfo = JSON.stringify({
	apiVersion: 'client.authentication.k8s.io/v1',
	kind: 'ExecCredential',
	spec: { interactive: false, cluster: { server: 'https://shop.k.akua.run:443' } }
});

/**
 * The public API issuing a new token on every call, named after the account
 * (the bearer credential) and numbered, expiring at `expiry.at` seconds.
 */
const issuingApi = (expiry: { at: number }): FakeApi => {
	let issued = 0;
	return (request) => {
		if (request.url.pathname !== `/v1/clusters/${clusterId}:generateAccessToken`)
			return api('hosted')(request);
		issued += 1;
		const account = request.headers.authorization?.replace('Bearer ', '');
		return { body: { token: `k8s.${account}.${issued}`, expires_at: expiry.at } };
	};
};

/** One `akua clusters token` run as kubectl starts it. */
const kubectl = (
	home: string,
	issuing: FakeApi,
	options: { env?: Record<string, string>; workspace?: string } = {}
) =>
	runAkua(['clusters', 'token', clusterId, '--workspace', options.workspace ?? workspace], {
		env: { HOME: home, KUBERNETES_EXEC_INFO: kubectlExecInfo, ...options.env },
		api: issuing
	}).pipe(
		Effect.map((result) => ({
			...result,
			token: result.exitCode === 0 ? credentialToken(result.stdoutBytes) : undefined,
			expiration: result.exitCode === 0 ? credentialExpiration(result.stdoutBytes) : undefined,
			issuedToken: result.requests.some(({ url }) => url.pathname.endsWith(':generateAccessToken'))
		}))
	);

const credentialToken = (stdout: Uint8Array): unknown =>
	JSON.parse(new TextDecoder().decode(stdout)).status.token;
const credentialExpiration = (stdout: Uint8Array): unknown =>
	JSON.parse(new TextDecoder().decode(stdout)).status.expirationTimestamp;

const configFile = (home: string) => `${home}/.config/akua/config.json`;
const cacheFile = (home: string) => `${home}/.config/akua/cluster-tokens.json`;

/**
 * A fresh HOME signed in as `account`, at a clock the test owns: tests in one
 * `layer` share its TestClock.
 */
const signedIn = (account: string) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(0);
		const home = yield* temporaryHome;
		yield* writeConfigFile(home, { token: account });
		return home;
	});

layer(platformLayer)('akua clusters token cache', (it) => {
	it.effect('a second kubectl call uses the cached token and calls no API', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			const issuing = issuingApi({ at: 900 });

			const first = yield* kubectl(home, issuing);
			expect(first.token).toBe('k8s.alice.1');
			expect(first.issuedToken).toBe(true);

			const second = yield* kubectl(home, issuing);
			expect(second.exitCode).toBe(0);
			expect(second.token).toBe('k8s.alice.1');
			expect(second.requests).toEqual([]);
			// The token reaches kubectl on stdout only.
			expect(second.stdout + second.stderr).not.toContain('k8s.alice');

			// The same Cluster in another Workspace is another key.
			const elsewhere = yield* kubectl(home, issuing, { workspace: 'ws_other' });
			expect(elsewhere.token).toBe('k8s.alice.2');
		}).pipe(Effect.scoped)
	);

	it.effect('renews a token within a minute of expiring, and an expired one', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			const expiry = { at: 900 };
			const issuing = issuingApi(expiry);
			expect((yield* kubectl(home, issuing)).token).toBe('k8s.alice.1');

			yield* TestClock.setTime((900 - 61) * 1000);
			const early = yield* kubectl(home, issuing);
			expect(early.token).toBe('k8s.alice.1');
			expect(early.requests).toEqual([]);

			// Exactly a minute before it expires is already too late.
			expiry.at = 1800;
			yield* TestClock.setTime((900 - 60) * 1000);
			expect((yield* kubectl(home, issuing)).token).toBe('k8s.alice.2');

			expiry.at = 3600;
			yield* TestClock.setTime(2000 * 1000);
			expect((yield* kubectl(home, issuing)).token).toBe('k8s.alice.3');
		}).pipe(Effect.scoped)
	);

	it.effect('never returns an earlier account’s token after an account switch', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			const fs = yield* FileSystem.FileSystem;
			const issuing = issuingApi({ at: 900 });
			expect((yield* kubectl(home, issuing)).token).toBe('k8s.alice.1');

			// Signing in as someone else discards the cache.
			const login = yield* runAkua(['auth', 'login', '--token-file', '-'], {
				env: { HOME: home },
				inputs: { '-': 'bob' }
			});
			expect(login.exitCode).toBe(0);
			expect(yield* fs.exists(cacheFile(home))).toBe(false);
			expect((yield* kubectl(home, issuing)).token).toBe('k8s.bob.2');

			// A credential changed without the CLI, by hand or by AKUA_API_TOKEN, misses the cache too.
			yield* writeConfigFile(home, { token: 'carol' });
			expect((yield* kubectl(home, issuing)).token).toBe('k8s.carol.3');
			const fromEnv = yield* kubectl(home, issuing, { env: { AKUA_API_TOKEN: 'dave' } });
			expect(fromEnv.token).toBe('k8s.dave.4');

			// Signing out discards it as well.
			expect(yield* fs.exists(cacheFile(home))).toBe(true);
			const logout = yield* runAkua(['auth', 'logout'], { env: { HOME: home } });
			expect(logout.exitCode).toBe(0);
			expect(yield* fs.exists(cacheFile(home))).toBe(false);
		}).pipe(Effect.scoped)
	);

	it.effect('keeps the cache readable by its owner only', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			const fs = yield* FileSystem.FileSystem;
			yield* kubectl(home, issuingApi({ at: 900 }));
			expect((yield* fs.stat(cacheFile(home))).mode & 0o777).toBe(0o600);
		}).pipe(Effect.scoped)
	);

	it.effect('renews a token issued in this machine’s future, after the clock was set back', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			const expiry = { at: 1900 };
			const issuing = issuingApi(expiry);
			yield* TestClock.setTime(1000 * 1000);
			expect((yield* kubectl(home, issuing)).token).toBe('k8s.alice.1');
			yield* TestClock.setTime(500 * 1000);
			expect((yield* kubectl(home, issuing)).token).toBe('k8s.alice.2');
		}).pipe(Effect.scoped)
	);

	it.effect('dates the token from before the request, not after the API answered', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			// The API takes 100 seconds to answer; its clock is far ahead, so the local bound applies.
			const slow = yield* runAkua(['clusters', 'token', clusterId, '--workspace', workspace], {
				env: { HOME: home, KUBERNETES_EXEC_INFO: kubectlExecInfo },
				api: issuingApi({ at: 1_000_000 }),
				whileRequesting: ({ url }) =>
					url.pathname.endsWith(':generateAccessToken')
						? TestClock.adjust('100 seconds')
						: Effect.void
			});
			expect(slow.exitCode).toBe(0);
			expect(credentialExpiration(slow.stdoutBytes)).toBe('1970-01-01T00:15:00.000Z');
		}).pipe(Effect.scoped)
	);

	it.effect('bounds a token by this machine’s clock when the API’s clock is ahead', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			// The API's clock is an hour ahead: its expiry lies an hour beyond the token's real end.
			const issuing = issuingApi({ at: 3600 + 900 });
			const first = yield* kubectl(home, issuing);
			expect(first.token).toBe('k8s.alice.1');
			expect(first.expiration).toBe('1970-01-01T00:15:00.000Z');

			yield* TestClock.setTime((900 - 61) * 1000);
			expect((yield* kubectl(home, issuing)).requests).toEqual([]);
			yield* TestClock.setTime((900 - 59) * 1000);
			expect((yield* kubectl(home, issuing)).token).toBe('k8s.alice.2');
		}).pipe(Effect.scoped)
	);

	it.effect('trusts the API’s earlier expiry when the API’s clock is behind', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			// Five minutes behind: the token looks five minutes shorter here, which is safe.
			const issuing = issuingApi({ at: 900 - 300 });
			const first = yield* kubectl(home, issuing);
			expect(first.expiration).toBe('1970-01-01T00:10:00.000Z');

			yield* TestClock.setTime((600 - 61) * 1000);
			expect((yield* kubectl(home, issuing)).requests).toEqual([]);
			yield* TestClock.setTime((600 - 59) * 1000);
			expect((yield* kubectl(home, issuing)).token).toBe('k8s.alice.2');
		}).pipe(Effect.scoped)
	);

	it.effect('refuses an expiry no timestamp can name, from the API or the cache', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			const fs = yield* FileSystem.FileSystem;
			const fromApi = yield* kubectl(home, issuingApi({ at: 1e300 }));
			expect(fromApi.exitCode).not.toBe(0);
			expect(fromApi.stdoutBytes.length).toBe(0);
			expect(fromApi.stderr).not.toContain('RangeError');
			expect(yield* fs.exists(cacheFile(home))).toBe(false);

			const issuing = issuingApi({ at: 900 });
			yield* kubectl(home, issuing);
			const cache = JSON.parse(yield* fs.readFileString(cacheFile(home)));
			cache.tokens[`${workspace}/${clusterId}`].expires_at = 1e300;
			yield* fs.writeFileString(cacheFile(home), JSON.stringify(cache));
			const renewed = yield* kubectl(home, issuing);
			expect(renewed.exitCode).toBe(0);
			expect(renewed.token).toBe('k8s.alice.2');
		}).pipe(Effect.scoped)
	);

	it.effect('never caches a token under the credential a run started with after a sign-in', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			const fs = yield* FileSystem.FileSystem;
			const issuing = issuingApi({ at: 900 });
			// Bob signs in while Alice's run waits for the Cluster's join info.
			const raced = yield* runAkua(['clusters', 'token', clusterId, '--workspace', workspace], {
				env: { HOME: home, KUBERNETES_EXEC_INFO: kubectlExecInfo },
				api: issuing,
				whileRequesting: ({ url }) =>
					url.pathname.endsWith('/join_info')
						? fs
								.writeFileString(configFile(home), JSON.stringify({ token: 'bob' }))
								.pipe(Effect.orDie)
						: Effect.void
			});
			expect(raced.exitCode).toBe(0);
			expect(credentialToken(raced.stdoutBytes)).toBe('k8s.bob.1');
			expect(yield* fs.exists(cacheFile(home))).toBe(false);

			yield* writeConfigFile(home, { token: 'alice' });
			expect((yield* kubectl(home, issuing)).token).toBe('k8s.alice.2');
		}).pipe(Effect.scoped)
	);

	it.effect('drops tokens that are no longer usable when it writes the cache', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			const fs = yield* FileSystem.FileSystem;
			const expiry = { at: 900 };
			const issuing = issuingApi(expiry);
			yield* kubectl(home, issuing);
			yield* TestClock.setTime(1000 * 1000);
			expiry.at = 1900;
			yield* kubectl(home, issuing, { workspace: 'ws_other' });
			const cache = JSON.parse(yield* fs.readFileString(cacheFile(home)));
			expect(Object.keys(cache.tokens)).toEqual([`ws_other/${clusterId}`]);
		}).pipe(Effect.scoped)
	);

	it.effect('drops tokens issued in this machine’s future when it writes the cache', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			const fs = yield* FileSystem.FileSystem;
			const expiry = { at: 1900 };
			const issuing = issuingApi(expiry);
			yield* TestClock.setTime(1000 * 1000);
			yield* kubectl(home, issuing);
			// The clock is set back: the first token now lies in the future.
			yield* TestClock.setTime(500 * 1000);
			expiry.at = 1400;
			yield* kubectl(home, issuing, { workspace: 'ws_other' });
			const cache = JSON.parse(yield* fs.readFileString(cacheFile(home)));
			expect(Object.keys(cache.tokens)).toEqual([`ws_other/${clusterId}`]);
		}).pipe(Effect.scoped)
	);

	it.effect('tightens a cache file and directory others could read', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			const fs = yield* FileSystem.FileSystem;
			yield* fs.chmod(`${home}/.config/akua`, 0o755);
			yield* fs.writeFileString(cacheFile(home), '{}');
			yield* fs.chmod(cacheFile(home), 0o644);
			yield* kubectl(home, issuingApi({ at: 900 }));
			expect((yield* fs.stat(cacheFile(home))).mode & 0o777).toBe(0o600);
			expect((yield* fs.stat(`${home}/.config/akua`)).mode & 0o777).toBe(0o700);
		}).pipe(Effect.scoped)
	);

	it.effect('treats a corrupt or partial cache as a miss and replaces it', () =>
		Effect.gen(function* () {
			const home = yield* signedIn('alice');
			const fs = yield* FileSystem.FileSystem;
			const issuing = issuingApi({ at: 900 });
			yield* kubectl(home, issuing);
			const written = yield* fs.readFileString(cacheFile(home));
			const wrongType = JSON.parse(written);
			wrongType.tokens[`${workspace}/${clusterId}`].expires_at = 'later';
			const damaged = [
				written.slice(0, written.length / 2),
				'',
				'not json',
				'[]',
				JSON.stringify(wrongType)
			];
			for (const [index, text] of damaged.entries()) {
				yield* fs.writeFileString(cacheFile(home), text);
				const result = yield* kubectl(home, issuing);
				expect(result.exitCode).toBe(0);
				expect(result.token).toBe(`k8s.alice.${index + 2}`);
				expect(result.issuedToken).toBe(true);
				// Replaced by a working cache.
				expect((yield* kubectl(home, issuing)).requests).toEqual([]);
			}
		}).pipe(Effect.scoped)
	);
});
