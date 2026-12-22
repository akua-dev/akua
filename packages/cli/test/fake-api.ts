import { BunCrypto, BunServices } from '@effect/platform-bun';
import { ConfigProvider, Context, Effect, FileSystem, Layer, Ref, Stream } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';

import type { ApiContract } from '../src/api/contract';
import { VERSION } from '../src/bin/akua';
import { runAkua as runProgram } from '../src/cli/main';
import {
	Browser,
	Console,
	Http,
	Installation,
	InstallationFailure,
	PackageCli,
	Process,
	PublicInput,
	PublicInputFailure,
	PublicOutput
} from '../src/runtime/services';
import { KubeconfigLayer, SecureConfigLayer } from '../src/runtime/services-live';

/** One request the CLI sent to the fake API. */
export interface RecordedRequest {
	readonly method: string;
	readonly url: URL;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: unknown;
	/** The body of an `application/octet-stream` request. */
	readonly bytes?: Uint8Array;
}

export interface FakeResponse {
	readonly status?: number;
	readonly body?: unknown;
	/** Raw response text, for streams and non-JSON bodies. */
	readonly text?: string;
	/** Raw response bytes, for `application/octet-stream`. */
	readonly bytes?: Uint8Array<ArrayBuffer>;
	readonly contentType?: string;
	/** Extra response headers, such as a redirect's `location`. */
	readonly headers?: Readonly<Record<string, string>>;
	/** Fail the request before any response, as a dropped connection does. */
	readonly transportFailure?: string;
}

export type FakeApi = (request: RecordedRequest) => FakeResponse;

export interface RunOptions {
	readonly contract?: ApiContract;
	readonly env?: Readonly<Record<string, string>>;
	readonly api?: FakeApi;
	/** Runs before the fake API answers, for what happens on this machine while a request is open. */
	readonly whileRequesting?: (request: RecordedRequest) => Effect.Effect<void>;
	readonly httpClientLayer?: Layer.Layer<HttpClient.HttpClient>;
	/** `--input` sources by name (`-` is stdin). */
	readonly inputs?: Readonly<Record<string, string>>;
	readonly publicInput?: PublicInput['Service'];
	/** Pretend stdout is a terminal (human mode unless flags or env say otherwise). */
	readonly tty?: boolean;
	/** The CLI version under test; defaults to the source build's. */
	readonly version?: string;
	/** This installation of akua; by default it cannot be located, so nothing checks for updates. */
	readonly installation?: Layer.Layer<Installation>;
	/** `akua pkg`; by default every package command exits 0 without running. */
	readonly packageCli?: Layer.Layer<PackageCli>;
}

export interface RunResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	/** Everything written to stdout as raw bytes. */
	readonly stdoutBytes: Uint8Array;
	/** Files written through `--output-file`, by path. */
	readonly files: Readonly<Record<string, Uint8Array>>;
	readonly requests: readonly RecordedRequest[];
}

const decoder = new TextDecoder();

/** The statuses fetch follows through `Location`. */
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

const isBinary = (headers: Readonly<Record<string, string>>) =>
	headers['content-type'] === 'application/octet-stream';

const concat = (left: Uint8Array, right: Uint8Array): Uint8Array<ArrayBuffer> => {
	const joined = new Uint8Array(left.length + right.length);
	joined.set(left);
	joined.set(right, left.length);
	return joined;
};

/**
 * Runs the real `akua` program in-process against a fake public API. The
 * config file is real (`SecureConfigLayer` over a temporary HOME the caller
 * owns); HTTP, stdin, and the terminal are test doubles.
 */
export const runAkua = Effect.fnUntraced(function* (
	argv: readonly string[],
	options: RunOptions = {}
) {
	const requests = yield* Ref.make<RecordedRequest[]>([]);
	const stdout = yield* Ref.make('');
	const stderr = yield* Ref.make('');
	const stdoutBytes = yield* Ref.make(new Uint8Array(0));
	const files = yield* Ref.make<Record<string, Uint8Array>>({});
	const api: FakeApi = options.api ?? (() => ({ status: 404, body: { message: 'no route' } }));

	/** Like fetch, a redirect is followed unless the request context asks for `redirect: 'manual'`. */
	const httpClient = HttpClient.make((request, url, _signal, fiber) =>
		Effect.gen(function* () {
			const manual =
				Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect === 'manual';
			let target = url;
			let method: string = request.method;
			let hasBody = request.body._tag === 'Uint8Array';
			for (let hops = 0; ; hops += 1) {
				const recorded: RecordedRequest = {
					method,
					url: target,
					headers: request.headers,
					...(request.body._tag === 'Uint8Array' && hasBody && isBinary(request.headers)
						? { body: undefined, bytes: request.body.body }
						: {
								body:
									request.body._tag === 'Uint8Array' && hasBody
										? JSON.parse(decoder.decode(request.body.body))
										: undefined
							})
				};
				yield* Ref.update(requests, (all) => [...all, recorded]);
				if (options.whileRequesting) yield* options.whileRequesting(recorded);
				const response = api(recorded);
				if (response.transportFailure !== undefined) {
					return yield* new HttpClientError.HttpClientError({
						reason: new HttpClientError.TransportError({
							request,
							description: response.transportFailure
						})
					});
				}
				const location = response.headers?.location;
				const status = response.status ?? 200;
				if (!manual && location !== undefined && REDIRECTS.has(status) && hops < 5) {
					target = new URL(location, target);
					// As fetch does: 303, and 301/302 after a POST, continue as a GET without the body.
					if (status === 303 ? method !== 'HEAD' : method === 'POST' && status <= 302) {
						method = 'GET';
						hasBody = false;
					}
					continue;
				}
				const text =
					response.text ?? (response.body === undefined ? '' : JSON.stringify(response.body));
				return HttpClientResponse.fromWeb(
					request,
					new Response(response.bytes ?? (text === '' ? null : text), {
						status: response.status ?? 200,
						headers: {
							'content-type': response.contentType ?? 'application/json',
							...response.headers
						}
					})
				);
			}
		})
	);

	const services = Layer.mergeAll(
		options.httpClientLayer ?? Layer.succeed(HttpClient.HttpClient, httpClient),
		Layer.succeed(Console, {
			stdoutIsTTY: options.tty === true,
			stdinIsTTY: options.tty === true,
			writeStdout: (value) => Ref.update(stdout, (all) => all + value),
			writeStderr: (value) => Ref.update(stderr, (all) => all + value),
			writeStdoutBytes: (value) => Ref.update(stdoutBytes, (all) => concat(all, value))
		}),
		Layer.succeed(
			PublicInput,
			options.publicInput ?? {
				read: (source) => {
					const text = options.inputs?.[source];
					return text === undefined
						? Effect.fail(new PublicInputFailure({}))
						: Effect.succeed(text);
				},
				readBytes: (source) => {
					const text = options.inputs?.[source];
					return text === undefined
						? Effect.fail(new PublicInputFailure({}))
						: Effect.succeed(new TextEncoder().encode(text));
				}
			}
		),
		Layer.succeed(PublicOutput, {
			writeFile: (path, bytes) =>
				Stream.runCollect(bytes).pipe(
					Effect.map((chunks) => chunks.reduce(concat, new Uint8Array(0))),
					Effect.tap((all) => Ref.update(files, (written) => ({ ...written, [path]: all }))),
					Effect.map((all) => all.length)
				)
		}),
		Layer.succeed(Http, {
			postJson: ({ url, body }) =>
				Effect.gen(function* () {
					const request = { method: 'POST', url: new URL(url), headers: {}, body };
					yield* Ref.update(requests, (all) => [...all, request]);
					const response = api(request);
					return { status: response.status ?? 200, body: response.body };
				})
		}),
		Layer.succeed(Browser, { launch: () => Effect.die('browser is not under test') }),
		Layer.succeed(Process, { awaitSignal: Effect.never }),
		options.packageCli ?? Layer.succeed(PackageCli, { execute: () => Effect.succeed(0) }),
		options.installation ??
			Layer.succeed(Installation, {
				executable: Effect.fail(
					new InstallationFailure({ reason: 'locate', message: 'not under test' })
				),
				replaceExecutable: () => Effect.die('installation is not under test'),
				run: () => Effect.die('installation is not under test'),
				readUpdateCheck: () => Effect.die('installation is not under test'),
				saveUpdateCheck: () => Effect.die('installation is not under test')
			}),
		SecureConfigLayer.pipe(Layer.provide(Layer.mergeAll(BunServices.layer, BunCrypto.layer))),
		KubeconfigLayer.pipe(Layer.provide(BunServices.layer))
	);

	const invocation = yield* Layer.build(services);
	const exitCode = yield* runProgram(
		argv,
		options.version ?? VERSION,
		options.contract && { embedded: options.contract }
	).pipe(
		Effect.provideContext(invocation),
		Effect.provideService(
			ConfigProvider.ConfigProvider,
			ConfigProvider.fromEnvRecord({
				...(options.installation ? { AKUA_NO_LIVE_SPEC: '1' } : { AKUA_NO_UPDATE_CHECK: '1' }),
				...options.env
			})
		)
	);
	return {
		exitCode,
		stdout: yield* Ref.get(stdout),
		stderr: yield* Ref.get(stderr),
		stdoutBytes: yield* Ref.get(stdoutBytes),
		files: yield* Ref.get(files),
		requests: yield* Ref.get(requests)
	} satisfies RunResult;
}, Effect.scoped);

/** A fresh HOME for one test, removed when the test's scope closes. */
export const temporaryHome = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	return yield* fs.makeTempDirectoryScoped({ prefix: 'akua-cli-test-' });
});

export const readConfigFile = (home: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		return JSON.parse(yield* fs.readFileString(`${home}/.config/akua/config.json`));
	});

export const writeConfigFile = (home: string, config: unknown) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		yield* fs.makeDirectory(`${home}/.config/akua`, { recursive: true });
		yield* fs.writeFileString(`${home}/.config/akua/config.json`, JSON.stringify(config), {
			mode: 0o600
		});
	});
