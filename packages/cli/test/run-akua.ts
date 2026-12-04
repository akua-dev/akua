import { Effect, Stream } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { resolveBunBinary } from './bun-binary';

export const runAkua = Effect.fn('test.runAkua')(function* (
	args: readonly string[],
	env: Record<string, string> = {},
	stdin?: string
) {
	const childEnv: Record<string, string | undefined> = {
		...process.env,
		AKUA_NO_LIVE_SPEC: '1',
		...env
	};
	if (!('AKUA_OUTPUT' in env)) delete childEnv.AKUA_OUTPUT;
	if (!('AKUA_API_TOKEN' in env)) delete childEnv.AKUA_API_TOKEN;
	if (!('AKUA_CONFIG_DIR' in env)) delete childEnv.AKUA_CONFIG_DIR;
	if (!('XDG_CONFIG_HOME' in env)) delete childEnv.XDG_CONFIG_HOME;

	const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
	const handle = yield* spawner.spawn(
		ChildProcess.make(resolveBunBinary(), ['src/bin/akua.ts', ...args], {
			env: childEnv,
			extendEnv: false,
			stdin: stdin === undefined ? 'ignore' : Stream.make(new TextEncoder().encode(stdin))
		})
	);
	const [stdout, stderr, exitCode] = yield* Effect.all(
		[
			handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
			handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
			handle.exitCode
		],
		{ concurrency: 'unbounded' }
	);
	return { stdout, stderr, exitCode: Number(exitCode) };
}, Effect.scoped);
