import { Clock, ConfigProvider, Duration, Effect, Option } from 'effect';

import { login } from '../src/cli/auth';
import {
	DeviceCancelledFailure,
	DeviceRequestFailure,
	toCliError
} from '../src/runtime/effect-runtime';
import {
	Browser,
	BrowserFailure,
	Console,
	Http,
	HttpFailure,
	Process
} from '../src/runtime/services';

export interface AuthTestDependencies {
	request(request: {
		url: string;
		body: unknown;
		signal?: AbortSignal;
	}): Effect.Effect<{ status: number; body: unknown }, HttpFailure>;
	sleep(milliseconds: number): Effect.Effect<void>;
	launchBrowser(url: string): Effect.Effect<void, BrowserFailure>;
	displayDeviceAuthorization?(details: {
		verification_uri_complete: string;
		user_code: string;
	}): void;
	now?(): number;
	signal?: AbortSignal;
}

export function runAuthView(
	argv: readonly string[],
	env: Record<string, string | undefined>,
	dependencies: AuthTestDependencies
) {
	const now = dependencies.now ?? Date.now;
	if (dependencies.signal?.aborted) return Effect.fail(toCliError(new DeviceCancelledFailure({})));
	return login({ token: Option.none(), noBrowser: argv.includes('--no-browser') }).pipe(
		Effect.catchIf(
			(failure): failure is DeviceRequestFailure =>
				dependencies.signal?.aborted === true && failure._tag === 'DeviceRequestFailure',
			(cause) => Effect.fail(new DeviceCancelledFailure({ cause }))
		),
		Effect.mapError(toCliError),
		Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(env)),
		Effect.provideService(Http, {
			postJson: (request) => dependencies.request({ ...request, signal: dependencies.signal })
		}),
		Effect.provideService(Browser, { launch: dependencies.launchBrowser }),
		Effect.provideService(Process, {
			awaitSignal: dependencies.signal?.aborted ? Effect.void : Effect.never
		}),
		Effect.provideService(Console, {
			stdoutIsTTY: false,
			stdinIsTTY: false,
			writeStderr: (value) =>
				Effect.sync(() => {
					const [open, code] = value.trimEnd().split('\n');
					dependencies.displayDeviceAuthorization?.({
						verification_uri_complete: open.slice('Open '.length),
						user_code: code.slice('Enter code: '.length)
					});
				}),
			writeStdoutBytes: () => Effect.void,
			writeStdout: () => Effect.void
		}),
		Effect.provideService(Clock.Clock, {
			currentTimeMillisUnsafe: now,
			currentTimeMillis: Effect.sync(now),
			currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
			currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
			monotonicTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
			monotonicTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
			sleep: (duration) => dependencies.sleep(Duration.toMillis(duration))
		})
	);
}
