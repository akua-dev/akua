import { BunServices } from '@effect/platform-bun';
import { expect, layer } from '@effect/vitest';
import { Effect } from 'effect';

import { type FakeApi, runAkua, temporaryHome, writeConfigFile } from './fake-api';

const feedbackApi: FakeApi = () => ({
	status: 201,
	body: { message: 'm', user_id: 'user_fixture', email: 'person@example.test', client: 'akua-cli' }
});

const surfaceOf = (options: { readonly tty: boolean; readonly flags: ReadonlyArray<string> }) =>
	Effect.gen(function* () {
		const home = yield* temporaryHome;
		yield* writeConfigFile(home, { token: 'test-token' });
		const result = yield* runAkua(['feedback', 'create', '--message', 'm', ...options.flags], {
			env: { HOME: home },
			api: feedbackApi,
			tty: options.tty
		});
		expect(result.exitCode).toBe(0);
		return result.requests.map((request) => request.headers['akua-surface']);
	}).pipe(Effect.scoped);
const hostTests = layer(BunServices.layer);

hostTests('the surface every API request names', (it) => {
	it.effect('is the CLI for a person at a terminal and cli-agent when an agent drives it', () =>
		Effect.gen(function* () {
			expect(yield* surfaceOf({ tty: true, flags: [] })).toEqual(['cli']);
			// Not a terminal: agent output, as a coding agent runs the CLI.
			expect(yield* surfaceOf({ tty: false, flags: [] })).toEqual(['cli-agent']);
			expect(yield* surfaceOf({ tty: false, flags: ['--output', 'human'] })).toEqual(['cli']);
			expect(yield* surfaceOf({ tty: true, flags: ['--output', 'agent'] })).toEqual(['cli-agent']);
		})
	);
});
