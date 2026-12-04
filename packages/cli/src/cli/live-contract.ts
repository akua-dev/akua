import { Clock, Context, Effect, Equal, Fiber, FileSystem, Option, Schema, Stream } from 'effect';
import { constant as discardError } from 'effect/Function';
import { FetchHttpClient, HttpClient } from 'effect/http';

import { buildContract, OpenApiDocument, verifyContract } from '../../scripts/generate-contract';
import { DEFAULT_API_URL } from '../api/client';
import type { ApiContract } from '../api/contract';
import { configPath, optionalEnv } from '../runtime/credentials';
import { CHECK_INTERVAL_MS } from './update';

const MAX_SPEC_BYTES = 10 * 1024 * 1024;
const Entry = Schema.Struct({
	base: Schema.String,
	etag: Schema.optionalKey(Schema.String),
	checked: Schema.Finite,
	document: Schema.Json
});
type Entry = typeof Entry.Type;
const unavailable = () => Effect.fail(new DiscoveryFailure({}));
class DiscoveryFailure extends Schema.TaggedError<
	DiscoveryFailure,
	{ readonly brand: unique symbol }
>()('DiscoveryFailure', {}) {}

const endpoint = Effect.gen(function* () {
	const base = URL.parse(
		Option.getOrElse(yield* optionalEnv('AKUA_API_URL'), () => DEFAULT_API_URL)
	);
	if (!base || base.username || base.password || base.search || base.hash)
		return yield* unavailable();
	const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
	if (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback))
		return yield* unavailable();
	return base.href.replace(/\/+$/, '');
});

const compile = Effect.fnUntraced(function* (document: Schema.Json, embedded?: ApiContract) {
	const spec = yield* Schema.decodeUnknownEffect(OpenApiDocument)(document);
	const api = yield* buildContract(spec);
	if (embedded && sameContract(api, embedded)) return embedded;
	if (!api.operations.length || api.operations.some((op) => !op.path.startsWith('/')))
		return yield* unavailable();
	if (embedded) {
		const ids = new Set(api.operations.map(({ id }) => id));
		if (embedded.operations.some(({ id }) => !ids.has(id))) return yield* unavailable();
	}
	yield* verifyContract(api);
	return api;
});

function boundedText<E, R>(stream: Stream.Stream<Uint8Array, E, R>, max: number) {
	let size = 0;
	return stream.pipe(
		Stream.mapEffect((chunk) => {
			size += chunk.byteLength;
			return size > max ? unavailable() : Effect.succeed(chunk);
		}),
		Stream.mkUint8Array,
		Effect.map((bytes) => new TextDecoder().decode(bytes))
	);
}

const fetchEntry = Effect.fnUntraced(
	function* (base: string, previous?: Entry) {
		const client = yield* HttpClient.HttpClient;
		const response = yield* client.get(new URL('/openapi.json', base).href, {
			headers: previous?.etag ? { 'If-None-Match': previous.etag } : {}
		});
		const checked = yield* Clock.currentTimeMillis;
		if (response.status === 304 && previous) return { ...previous, checked };
		if (response.status !== 200) return yield* unavailable();
		const text = yield* boundedText(response.stream, MAX_SPEC_BYTES);
		const document = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(text);
		const etag = response.headers.etag;
		return { base, checked, document, ...(etag ? { etag } : {}) } satisfies Entry;
	},
	Effect.provideService(FetchHttpClient.RequestInit, { credentials: 'omit', redirect: 'manual' })
);

const uncached = Effect.gen(function* () {
	return yield* compile((yield* fetchEntry(yield* endpoint)).document);
}).pipe(Effect.timeout('2 seconds'), Effect.option);

/** The diagnosis shares this invocation's refresh or uses its already validated cache. */
export const DiagnosticContract = Context.Reference<typeof uncached>('cli/DiagnosticContract', {
	defaultValue: () => uncached
});

export const sameContract = (left: ApiContract, right: ApiContract) => Equal.equals(left, right);

export const prepareLiveContract = Effect.fnUntraced(function* (embedded: ApiContract) {
	const disabled = { api: embedded, diagnosis: Effect.succeedNone };
	if (Option.contains(yield* optionalEnv('AKUA_NO_LIVE_SPEC'), '1')) return disabled;
	const base = yield* endpoint.pipe(Effect.option);
	if (Option.isNone(base)) return disabled;
	const config = yield* configPath;
	if (Option.isNone(config)) return { api: embedded, diagnosis: uncached };
	const fs = yield* FileSystem.FileSystem;
	const directory = config.value.slice(0, -'/config.json'.length);
	const path = `${directory}/openapi-cache.json`;
	const saved = yield* Effect.gen(function* () {
		const info = yield* fs.stat(path);
		if (info.type !== 'File' || info.size > MAX_SPEC_BYTES + 65536) return yield* unavailable();
		const text = yield* boundedText(fs.stream(path), MAX_SPEC_BYTES + 65536);
		const entry = yield* Schema.decodeEffect(Schema.fromJsonString(Entry))(text);
		if (entry.base !== base.value) return undefined;
		return { entry, api: yield* compile(entry.document, embedded).pipe(Effect.option) };
	}).pipe(
		// A missing or unreadable cache leaves the embedded commands available.
		Effect.catchTag('PlatformError', discardError(Effect.undefined)),
		// An undecodable cache entry is disposable.
		Effect.catchCause(discardError(fs.remove(path).pipe(Effect.ignore, Effect.as(undefined))))
	);

	const persist = Effect.fnUntraced(
		function* (entry: Entry) {
			yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
			const temp = yield* fs.makeTempFileScoped({ directory, prefix: '.openapi-' });
			yield* fs.writeFileString(temp, JSON.stringify(entry));
			yield* fs.rename(temp, path);
		},
		(effect) => effect.pipe(Effect.scoped, Effect.ignore)
	);
	const now = yield* Clock.currentTimeMillis;
	const refresh = yield* Effect.cached(
		Effect.gen(function* () {
			const entry = yield* fetchEntry(base.value, saved?.entry).pipe(
				// Remember even a timed-out or interrupted attempt, preserving the last response.
				Effect.onError(() =>
					persist({ base: base.value, document: null, ...saved?.entry, checked: now })
				)
			);
			yield* persist(entry);
			return saved && saved.entry.document === entry.document
				? saved.api
				: yield* compile(entry.document, embedded).pipe(Effect.option);
		}).pipe(
			Effect.timeout('2 seconds'),
			// Discovery is optional even if the server advertises an unsupported contract.
			Effect.catchCause(discardError(Effect.succeedNone))
		)
	);

	if (
		(!saved || now - saved.entry.checked >= CHECK_INTERVAL_MS) &&
		!Option.contains(yield* optionalEnv('AKUA_NO_UPDATE_CHECK'), '1')
	) {
		const running = yield* Effect.forkScoped(refresh);
		// Give short commands time to persist the cache before the scope interrupts the fiber.
		yield* Effect.addFinalizer(() => Fiber.join(running).pipe(Effect.timeoutOption('1 second')));
	}
	return {
		api: saved ? Option.getOrElse(saved.api, () => embedded) : embedded,
		diagnosis: saved ? Effect.succeed(saved.api) : refresh
	};
});
