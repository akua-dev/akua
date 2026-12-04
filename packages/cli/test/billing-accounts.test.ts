import { BunServices } from '@effect/platform-bun';
import { expect, layer } from '@effect/vitest';
import { Effect } from 'effect';

import { type FakeApi, runAkua, temporaryHome, writeConfigFile } from './fake-api';

const TOKEN = 'test-token';
const WORKSPACE = 'ws_j572abc123def4';
const ACCOUNT_ID = 'bac_0123456789abcdefg';

const account = {
	id: ACCOUNT_ID,
	name: `billingAccounts/${ACCOUNT_ID}`,
	organization_id: `org_${'d'.repeat(32)}`,
	display_name: 'Acme EUR',
	state: 'ACTIVE',
	payment_method: { type: 'card', card: null },
	currency_code: 'EUR',
	conditions: [],
	created_at: 1_764_547_200,
	updated_at: 1_764_547_200,
	closed_at: null,
	etag: '2'
};

/** The billing account reads: the API answers only when a Workspace context names the Organization. */
const billingApi: FakeApi = (request) => {
	if (request.method === 'GET' && request.url.pathname === `/v1/workspaces/${WORKSPACE}`)
		return { body: { id: WORKSPACE, name: 'Team' } };
	if (request.headers['akua-context'] === undefined)
		return {
			status: 404,
			body: {
				success: false,
				errors: [{ code: 7002, message: 'Name an organization, or select a Workspace' }]
			}
		};
	if (request.method === 'GET' && request.url.pathname === '/v1/billing_accounts')
		return { body: { data: [account], has_more: false, next_cursor: null } };
	if (request.method === 'GET' && request.url.pathname === `/v1/billing_accounts/${ACCOUNT_ID}`)
		return { body: account };
	return { status: 404, body: { success: false, errors: [{ code: 7002, message: 'Not found' }] } };
};
const hostTests = layer(BunServices.layer);

hostTests('akua billing-accounts', (it) => {
	it.effect('list --workspace sends the Workspace as Akua-Context', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: TOKEN });
			const result = yield* runAkua(
				['billing-accounts', 'list', '--workspace', WORKSPACE, '--json'],
				{
					env: { HOME: home },
					api: billingApi
				}
			);
			expect(result.exitCode).toBe(0);
			expect(result.requests).toHaveLength(1);
			const [request] = result.requests;
			expect(request?.url.pathname).toBe('/v1/billing_accounts');
			expect(request?.url.searchParams.has('organization')).toBe(false);
			expect(request?.headers['akua-context']).toBe(WORKSPACE);
			expect(JSON.parse(result.stdout).data.data).toEqual([account]);
		}).pipe(Effect.scoped)
	);

	it.effect('get --workspace sends the Workspace as Akua-Context', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: TOKEN });
			const result = yield* runAkua(
				['billing-accounts', 'get', ACCOUNT_ID, '--workspace', WORKSPACE, '--json'],
				{ env: { HOME: home }, api: billingApi }
			);
			expect(result.exitCode).toBe(0);
			expect(result.requests).toHaveLength(1);
			const [request] = result.requests;
			expect(request?.url.pathname).toBe(`/v1/billing_accounts/${ACCOUNT_ID}`);
			expect(request?.headers['akua-context']).toBe(WORKSPACE);
			expect(JSON.parse(result.stdout).data).toEqual(account);
		}).pipe(Effect.scoped)
	);

	it.effect('get uses the saved Workspace like every other Workspace command', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: TOKEN, workspace: { id: WORKSPACE } });
			const result = yield* runAkua(['billing-accounts', 'get', ACCOUNT_ID, '--json'], {
				env: { HOME: home },
				api: billingApi
			});
			expect(result.exitCode).toBe(0);
			expect(
				result.requests.find(({ url }) => url.pathname === `/v1/billing_accounts/${ACCOUNT_ID}`)
					?.headers['akua-context']
			).toBe(WORKSPACE);
		}).pipe(Effect.scoped)
	);
});
