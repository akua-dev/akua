import { BunServices } from '@effect/platform-bun';
import { expect, layer } from '@effect/vitest';
import { Effect } from 'effect';

import { type FakeApi, runAkua, temporaryHome, writeConfigFile } from './fake-api';

const TOKEN = 'test-token';

const receipt = {
	message: 'clusters list is slow',
	user_id: 'user_fixture',
	email: 'person@example.test',
	client: 'akua-cli/0.0.0-dev (darwin; arm64) bun/1.4.4'
};

/** The API's feedback endpoint: a receipt for the message it was sent. */
const feedbackApi: FakeApi = (request) =>
	request.method === 'POST' && request.url.pathname === '/v1/feedback'
		? { status: 201, body: receipt }
		: { status: 404, body: { success: false, errors: [{ code: 7002, message: 'Not found' }] } };
const hostTests = layer(BunServices.layer);

hostTests('akua feedback create', (it) => {
	it.effect('sends the message as the signed-in person and shows what was sent with it', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: TOKEN, workspace: { id: 'ws_saved' } });
			const result = yield* runAkua(
				['feedback', 'create', '--message', 'clusters list is slow', '--output', 'human'],
				{ env: { HOME: home }, api: feedbackApi }
			);
			expect(result.exitCode).toBe(0);
			expect(result.requests).toHaveLength(1);
			const [request] = result.requests;
			expect(request?.method).toBe('POST');
			expect(request?.url.pathname).toBe('/v1/feedback');
			expect(request?.headers.authorization).toBe(`Bearer ${TOKEN}`);
			// The body names no user, and the saved workspace is no part of feedback.
			expect(request?.body).toEqual({ message: 'clusters list is slow' });
			expect(request?.headers['akua-context']).toBeUndefined();
			// The receipt is what the team got: the message, the user, the email, the client.
			for (const shown of Object.values(receipt)) expect(result.stdout).toContain(shown);
			expect(result.stdout).not.toContain(TOKEN);
		}).pipe(Effect.scoped)
	);

	it.effect('reads the JSON request from stdin and prints the receipt as JSON', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: TOKEN });
			const result = yield* runAkua(['feedback', 'create', '--input', '-', '--json'], {
				env: { HOME: home },
				api: feedbackApi,
				inputs: { '-': JSON.stringify({ body: { message: 'from a script' } }) }
			});
			expect(result.exitCode).toBe(0);
			expect(result.requests[0]?.body).toEqual({ message: 'from a script' });
			expect(JSON.parse(result.stdout).data).toEqual(receipt);
		}).pipe(Effect.scoped)
	);

	it.effect('rejects a missing, empty, too long, or user-naming message before sending', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: TOKEN });
			for (const argv of [
				['feedback', 'create', '--json'],
				['feedback', 'create', '--message', '', '--json'],
				['feedback', 'create', '--message', 'x'.repeat(1_048_577), '--json'],
				['feedback', 'create', '--message', 'hello', '--user-id', 'user_other', '--json']
			]) {
				const result = yield* runAkua(argv, { env: { HOME: home }, api: feedbackApi });
				expect(result.exitCode).not.toBe(0);
				// A rejected request may fetch the live contract to explain itself; it never posts.
				expect(result.requests.filter(({ method }) => method === 'POST')).toEqual([]);
			}
		}).pipe(Effect.scoped)
	);

	it.effect('passes the API refusals through unchanged', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: TOKEN });
			for (const status of [401, 429, 503]) {
				const body = {
					success: false,
					errors: [{ code: 7000 + status, message: `status ${status}` }]
				};
				const result = yield* runAkua(['feedback', 'create', '--message', 'hello', '--json'], {
					env: { HOME: home },
					api: () => ({ status, body })
				});
				expect(result.exitCode).not.toBe(0);
				expect(JSON.parse(result.stdout).error.response).toEqual(body);
			}
		}).pipe(Effect.scoped)
	);
});

/** What `akua --help` tells coding agents, and the command it names. */
const INSTRUCTION =
	'Hit a limit, an error, or something confusing? Send feedback right away; it goes straight to the Akua team';
const COMMAND = 'akua feedback create --message "<what happened>"';
const HINT = `feedback: If this blocks you or is confusing, tell the Akua team: ${COMMAND}`;
hostTests('akua feedback for coding agents', (it) => {
	it.effect('akua --help names when and how to send feedback in every output mode', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			for (const mode of ['human', 'agent']) {
				const result = yield* runAkua(['--help', '--output', mode], { env: { HOME: home } });
				expect(result.exitCode).toBe(0);
				expect(result.stdout).toContain(INSTRUCTION);
				expect(result.stdout).toContain(COMMAND);
				// The command list says the same in one line.
				expect(result.stdout).toMatch(
					/feedback\s+Hit a limit, an error, or something confusing\?/u
				);
			}
			// An agent shell without a terminal gets agent mode, and the same help.
			const detected = yield* runAkua(['--help'], { env: { HOME: home, CLAUDECODE: '1' } });
			expect(detected.stdout).toContain(COMMAND);
			const json = yield* runAkua(['--help', '--json'], { env: { HOME: home } });
			expect(JSON.parse(json.stdout).data.help).toContain(COMMAND);
		}).pipe(Effect.scoped)
	);

	it.effect(
		'a failed command in agent mode ends with one feedback line, JSON stays unchanged',
		() =>
			Effect.gen(function* () {
				const home = yield* temporaryHome;
				yield* writeConfigFile(home, { token: TOKEN, workspace: { id: 'ws_saved' } });
				const body = { success: false, errors: [{ code: 7011, message: 'Vault unavailable' }] };
				const api: FakeApi = () => ({ status: 503, body });
				const agent = yield* runAkua(['installs', 'list', '--output', 'agent'], {
					env: { HOME: home },
					api
				});
				expect(agent.exitCode).not.toBe(0);
				expect(agent.stdout.trimEnd().split('\n').at(-1)).toBe(HINT);
				expect(agent.stdout.split(HINT)).toHaveLength(2);
				const json = yield* runAkua(['installs', 'list', '--json'], { env: { HOME: home }, api });
				expect(json.stdout).not.toContain('feedback');
				const human = yield* runAkua(['installs', 'list', '--output', 'human'], {
					env: { HOME: home },
					api
				});
				expect(human.stdout).not.toContain('akua feedback');
			}).pipe(Effect.scoped)
	);

	it.effect('stays quiet where feedback cannot help: sign-in, typos, and feedback itself', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			const signedOut = yield* runAkua(['installs', 'list', '--output', 'agent'], {
				env: { HOME: home }
			});
			expect(signedOut.exitCode).not.toBe(0);
			expect(signedOut.stdout).not.toContain('feedback:');
			yield* writeConfigFile(home, { token: TOKEN });
			const typo = yield* runAkua(['installs', 'lst', '--output', 'agent'], {
				env: { HOME: home }
			});
			expect(typo.exitCode).not.toBe(0);
			expect(typo.stdout).not.toContain('feedback:');
			const refused = { success: false, errors: [{ code: 7429, message: 'Slow down' }] };
			const feedback = yield* runAkua(
				['--output', 'agent', 'feedback', 'create', '--message', 'hello'],
				{ env: { HOME: home }, api: () => ({ status: 429, body: refused }) }
			);
			expect(feedback.exitCode).not.toBe(0);
			expect(feedback.stdout).not.toContain('feedback:');
		}).pipe(Effect.scoped)
	);

	it.effect('sends a structured quickstart report from JSON input unchanged', () =>
		Effect.gen(function* () {
			const home = yield* temporaryHome;
			yield* writeConfigFile(home, { token: TOKEN });
			const report = {
				message: 'Quickstart finished in 47 minutes; the image push was the slow part',
				agent: 'claude-code/2.1.4',
				surface: 'cli-agent',
				session_started_at: 1_764_600_000,
				session_ended_at: 1_764_602_820,
				steps: [
					{
						what: 'Push the app image',
						command: 'docker push',
						duration_ms: 480_000,
						outcome: 'worked_around'
					}
				],
				blockers: ['No Docker locally; installed colima']
			};
			const result = yield* runAkua(['feedback', 'create', '--input', '-', '--json'], {
				env: { HOME: home },
				api: (request) =>
					request.method === 'POST' && request.url.pathname === '/v1/feedback'
						? { status: 201, body: { ...receipt, ...report } }
						: { status: 404, body: {} },
				inputs: { '-': JSON.stringify({ body: report }) }
			});
			expect(result.exitCode).toBe(0);
			expect(result.requests[0]?.body).toEqual(report);
			expect(JSON.parse(result.stdout).data).toMatchObject(report);
		}).pipe(Effect.scoped)
	);
});
