import { Effect, Layer, Option, Schedule, Schema } from 'effect';
import { Digest } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import { PublishHost, type PublishRequest } from '@akua-dev/sdk/publish-host';
import { ExitCode, fail } from '@akua-dev/sdk/contract';
import { ApiClient } from '../api/client';
import { findOperation } from '../api/inputs';
import type { OperationFailure } from '../api/failure';
import { decodeRequest, type ApiRequest } from '../api/request';
import { contract } from '../generated/contract.gen';
import { optionalEnv, resolveCredential } from '../runtime/credentials';
import { UsageFailure } from '../runtime/errors';
import { SecureConfig, type SecureConfigFailure } from '../runtime/services';
import { resolveWorkspaceId, selectWorkspace } from './workspace-context';

const failed = (message: string, cause?: unknown) =>
	fail('E_PUBLISH_FAILED', message, ExitCode.userError, undefined, undefined, cause);

/** The failed publication Operation's error; `violations` name each unresolvable image. */
const PublicationError = Schema.Struct({
	message: Schema.String,
	reason: Schema.optionalKey(Schema.String),
	violations: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({ type: Schema.String, subject: Schema.String, description: Schema.String })
		)
	)
});
/** `<registry>/<workspace>/images/<upstream>/<repository>` with a tag or digest. */
const AKUA_IMAGE =
	/^[^/]+\/ws_[a-z0-9]+\/images\/([^/]+)\/(.+?)(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|@sha256:[a-f0-9]{64})$/u;
/** The Upstream fields that turn an Akua image path back into the image as the Upstream serves it. */
const UpstreamOrigin = Schema.Struct({ host: Schema.String, path: Schema.String });
type UpstreamOrigin = typeof UpstreamOrigin.Type;
/** The Upstream an Akua image path names, or none for any other image. */
export const imageUpstream = (image: string) => Option.fromNullishOr(AKUA_IMAGE.exec(image)?.[1]);
/**
 * The command that shows why one Akua image path does not resolve: `resolve-image` with the
 * image as its Upstream serves it, or `list-upstreams` when the Upstream is unknown.
 */
export const resolveImageCommand = (
	image: string,
	upstreams: ReadonlyMap<string, UpstreamOrigin>
) => {
	const [, upstreamId, repository, reference] = AKUA_IMAGE.exec(image) ?? [];
	const upstream = upstreamId === undefined ? undefined : upstreams.get(upstreamId);
	return upstream === undefined || repository === undefined || reference === undefined
		? 'akua registry list-upstreams'
		: `akua registry resolve-image ${upstreamId} --image ${upstream.host}/${upstream.path}/${repository}${reference}`;
};
/** A repeated idempotency key answers the same failed publication, so a new attempt needs a new key. */
const REPUBLISH =
	'Repeating the publish answers this result again: to retry the same archive, run akua pkg publish with a new --idempotency-key; a changed Package needs a new version number.';
const publicationFailure = Effect.fnUntraced(function* (
	error: unknown,
	lookup: (upstream: string) => Effect.Effect<Option.Option<UpstreamOrigin>>
) {
	const decoded = Schema.decodeUnknownOption(PublicationError)(error);
	if (Option.isNone(decoded)) return yield* failed('Package publication failed', error);
	const { message, reason, violations = [] } = decoded.value;
	if (reason !== 'image-unresolvable' || violations.length === 0)
		return yield* fail(
			'E_PUBLISH_FAILED',
			message,
			ExitCode.userError,
			undefined,
			REPUBLISH,
			error
		);
	const upstreams = new Map<string, UpstreamOrigin>();
	for (const upstream of new Set(
		violations.flatMap((violation) => Option.toArray(imageUpstream(violation.subject)))
	))
		Option.map(yield* lookup(upstream), (origin) => upstreams.set(upstream, origin));
	return yield* fail(
		'E_PUBLISH_FAILED',
		violations.map((violation) => `${violation.subject}: ${violation.description}`).join('\n'),
		ExitCode.userError,
		undefined,
		[
			`Fix each image path or its Upstream. ${REPUBLISH} Check an image with:`,
			...new Set(
				violations.map((violation) => `  ${resolveImageCommand(violation.subject, upstreams)}`)
			)
		].join('\n'),
		error
	);
});

/** The Package the publication creates or finds again, with the versions it already holds. */
const PackageReply = Schema.Struct({
	id: Schema.String,
	versions: Schema.Array(Schema.Struct({ version: Schema.String, status: Schema.String }))
});
/** The accepted publication Operation. */
const Accepted = Schema.Struct({ id: Schema.String });
/** The publication Operation as it settles. */
const Settled = Schema.Struct({
	done: Schema.Boolean,
	state: Schema.String,
	response: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({ package_version_id: Schema.String, artifact_digest: Schema.String })
		)
	),
	error: Schema.optionalKey(Schema.Unknown)
});

/** What a person does next after an API status, if anything helps. */
const nextStep = (step: string, status: number | undefined) =>
	status === 401 || status === 403
		? 'Check Workspace access: run akua auth login, and akua workspaces use <workspace> for a Workspace you may publish to.'
		: status === 409 && step === 'create version'
			? 'Publish a new version number, or repeat the earlier publish with its --idempotency-key to read its result.'
			: status !== undefined && status >= 500
				? 'Retry the same command; a retry with the same idempotency key publishes the same version.'
				: undefined;

/**
 * A failed step of the publication as the person reads it: the step, the API's
 * status, error code and message, and the next step that fits that status.
 */
const stepFailure = (step: string, error: OperationFailure | SecureConfigFailure) => {
	if (error._tag === 'SecureConfigFailure')
		return failed(
			`Hosted publication failed at ${step}: the akua config could not be read.`,
			error
		);
	const at = `Hosted publication failed at ${step}`;
	switch (error.reason) {
		case 'api':
			return fail(
				'E_PUBLISH_FAILED',
				`${at}: HTTP ${error.status ?? 'error'}${error.code === undefined ? '' : `, API error ${error.code}`}: ${error.detail ?? 'the API sent no error message'}`,
				ExitCode.userError,
				undefined,
				nextStep(step, error.status),
				error
			);
		case 'auth':
			return fail(
				'E_PUBLISH_FAILED',
				`${at}: no credential.`,
				ExitCode.userError,
				undefined,
				'Run akua auth login or set AKUA_API_TOKEN.',
				error
			);
		case 'transport':
			return fail(
				'E_PUBLISH_FAILED',
				`${at}: the Akua API could not be reached.`,
				ExitCode.userError,
				undefined,
				nextStep(step, 503),
				error
			);
		case 'response':
			return failed(
				`${at}: the API answered HTTP ${error.status ?? 'error'} with a body that is not JSON.`,
				error
			);
		case 'input':
		case 'source':
		case 'workspace':
			return failed(`${at}: ${error.detail ?? error.reason}`, error);
	}
};

/**
 * `akua pkg` arguments split into the hosted Workspace (`--workspace`, `-w`), which stays with
 * akua as in every other command, and the rest, which go to the toolchain unchanged. The
 * toolchain names a Package directory `--dir`; only `publish` reaches a hosted Workspace.
 */
export const packageArguments = Effect.fnUntraced(function* (argv: ReadonlyArray<string>) {
	const args: string[] = [];
	let workspace = Option.none<string>();
	for (let index = 0; index < argv.length; index += 1) {
		const value = argv[index] ?? '';
		if (value === '--workspace' || value === '-w') {
			// A flag right after it is the next flag, not a Workspace: the value is missing.
			const next = argv[index + 1];
			if (next === undefined || next.startsWith('-')) workspace = Option.some('');
			else {
				workspace = Option.some(next);
				index += 1;
			}
		} else if (value.startsWith('--workspace=') || value.startsWith('-w=')) {
			workspace = Option.some(value.slice(value.indexOf('=') + 1));
		} else args.push(value);
	}
	const verb = args.find((arg) => !arg.startsWith('-'));
	if (Option.isSome(workspace) && verb !== 'publish')
		return yield* new UsageFailure({
			message:
				'--workspace selects a hosted Workspace, which only akua pkg publish uses. Pass a Package directory with --dir.',
			help: verb === undefined ? 'akua pkg --help' : `akua pkg ${verb} --help`
		});
	if (Option.exists(workspace, (value) => ['.', '..', '~'].includes(value) || /[/\\]/u.test(value)))
		return yield* new UsageFailure({
			message: '--workspace selects a hosted Workspace. Pass a Package directory with --dir.',
			help: 'akua pkg publish --help'
		});
	return { args, workspace };
});

/**
 * Hosted-platform policy stays in the embedding CLI, not the cloud-independent toolchain.
 * `workspace` is the `--workspace` the command named, if any.
 */
export const packagePublishHost = (workspace: Option.Option<string>) =>
	Layer.effect(
		PublishHost,
		Effect.gen(function* () {
			const api = yield* ApiClient;
			const config = yield* SecureConfig;
			const crypto = yield* Digest.Digest;
			const sha256 = (parts: ReadonlyArray<string>) =>
				crypto
					.digest(Digest.sha256, new TextEncoder().encode(JSON.stringify(parts)))
					.pipe(Effect.map(Hex.encode), Effect.orDie);
			/** One API call of `step`, decoded as `schema`; every failure names the step. */
			const execute = <S extends Schema.Decoder<unknown>>(
				step: string,
				id: string,
				input: ApiRequest,
				schema: S
			) =>
				Effect.gen(function* () {
					const operation = yield* findOperation(contract, id);
					const request = yield* decodeRequest(contract, operation, input);
					const response = yield* api.execute(operation, request);
					return yield* Schema.decodeEffect(schema)(
						response._tag === 'Value' ? response.value : undefined
					).pipe(
						Effect.mapError((cause) =>
							failed(
								`Hosted publication failed at ${step}: the API answered an unexpected body.`,
								cause
							)
						)
					);
				}).pipe(
					Effect.catchTags({
						OperationFailure: (error) => Effect.fail(stepFailure(step, error)),
						SecureConfigFailure: (error) => Effect.fail(stepFailure(step, error))
					})
				);

			/** The credential, Workspace and registry a publication uses, read without writing. */
			const destination = Effect.fn('PackagePublish.destination')(function* (
				request: PublishRequest
			) {
				if (request.archiveSize > 4 * 1024 * 1024)
					return yield* failed(
						'Package archive exceeds 4 MiB. Remove vendored build output before publishing.'
					);
				const credential = yield* resolveCredential.pipe(
					Effect.provideService(SecureConfig, config),
					Effect.mapError((error) => stepFailure('read credential', error))
				);
				if (Option.isNone(credential.token))
					return yield* failed('Run akua auth login or set AKUA_API_TOKEN before publishing.');
				const selected = yield* selectWorkspace(workspace).pipe(
					Effect.provideService(SecureConfig, config),
					Effect.mapError((error) =>
						error._tag === 'SecureConfigFailure'
							? stepFailure('select Workspace', error)
							: failed(`Hosted publication failed at select Workspace: ${error.message}`, error)
					)
				);
				if (Option.isNone(selected))
					return yield* failed(
						'Pass --workspace <workspace>, or choose one with akua workspaces use <workspace>, before publishing.'
					);
				const workspaceId = yield* resolveWorkspaceId(contract, selected.value).pipe(
					Effect.provideService(ApiClient, api),
					Effect.mapError((error) => stepFailure('resolve Workspace', error))
				);
				const override = yield* optionalEnv('AKUA_REGISTRY_URL');
				const apiOverride = yield* optionalEnv('AKUA_API_URL');
				if (Option.isSome(apiOverride) && Option.isNone(override))
					return yield* failed(
						'Set AKUA_REGISTRY_URL to the registry of the selected API environment.'
					);
				const registry = URL.parse(Option.getOrElse(override, () => 'https://pkg.akua.dev'));
				if (
					registry === null ||
					registry.username !== '' ||
					registry.password !== '' ||
					registry.search !== '' ||
					registry.hash !== '' ||
					registry.pathname !== '/' ||
					(registry.protocol !== 'https:' &&
						!['localhost', '127.0.0.1'].includes(registry.hostname))
				)
					return yield* failed('AKUA_REGISTRY_URL must be an HTTPS registry origin.');
				// One key per Package, version and archive unless the caller names one: a retry of the
				// same publish is the same command, and the API answers it with the same Operation.
				if (Option.exists(request.idempotencyKey, (key) => key.length === 0 || key.length > 64))
					return yield* fail(
						'E_INVALID_FLAG',
						'--idempotency-key must be 1 to 64 characters.',
						ExitCode.userError
					);
				const idempotencyKey = Option.isSome(request.idempotencyKey)
					? request.idempotencyKey.value
					: `idk_${(yield* sha256(['hosted-package-version', workspaceId, request.name, request.version, request.layerDigest])).slice(0, 24)}`;
				return {
					password: credential.token.value,
					workspaceId,
					registry: registry.host,
					idempotencyKey,
					// SemVer build metadata (`+`) is not valid in an OCI tag, so it becomes `_`, as Helm
					// pushes it and Package publication reads it.
					tag: request.version.replaceAll('+', '_')
				};
			});

			return PublishHost.of({
				plan: Effect.fn('PackagePublish.plan')(function* (request) {
					const target = yield* destination(request);
					return {
						workspace_id: target.workspaceId,
						registry: target.registry,
						package: request.name,
						version: request.version,
						tag: target.tag,
						idempotency_key: target.idempotencyKey
					};
				}),
				prepare: Effect.fn('PackagePublish.prepare')(function* (request) {
					const target = yield* destination(request);
					const headers = { 'akua-context': target.workspaceId };
					const created = yield* execute(
						'create Package',
						'packages.create',
						{
							headers: {
								...headers,
								'idempotency-key': `idk_${(yield* sha256(['hosted-package', target.workspaceId, request.name])).slice(0, 24)}`
							},
							body: { name: request.name, source: { kind: 'hosted', chart: request.name } }
						},
						PackageReply
					);
					const packageId = created.id;
					// Creating the Package again answers it as it is now, with every version it holds.
					const held = created.versions.find((entry) => entry.version === request.version);
					const complete = Effect.gen(function* () {
						const accepted = yield* execute(
							'create version',
							'packages.createVersion',
							{
								path: { id: packageId },
								headers: { ...headers, 'idempotency-key': target.idempotencyKey },
								body: { version: request.version }
							},
							Accepted
						);
						const settled = yield* execute(
							'publication Operation',
							'operations.wait',
							{ path: { id: accepted.id }, headers, query: { timeout: 60 } },
							Settled
						).pipe(
							Effect.repeat({
								while: (operation) => !operation.done,
								schedule: Schedule.spaced('1 second')
							})
						);
						if (settled.state === 'SUCCEEDED' && !settled.response)
							return yield* failed(
								'Hosted publication failed at publication Operation: it succeeded without naming the version.'
							);
						if (settled.state !== 'SUCCEEDED' || !settled.response)
							return yield* publicationFailure(settled.error, (upstream) =>
								execute(
									'read Upstream',
									'registry.getUpstream',
									{ path: { upstream }, headers },
									UpstreamOrigin
								).pipe(Effect.option)
							);
						// A repeated key answers the version it first published, which may hold other bytes.
						if (settled.response.artifact_digest !== request.layerDigest)
							return yield* fail(
								'E_PUBLISH_FAILED',
								`Version ${request.version} is already published with archive ${settled.response.artifact_digest}, not ${request.layerDigest}.`,
								ExitCode.userError,
								undefined,
								'Publish a new version number.'
							);
						return {
							package_id: packageId,
							version: request.version,
							version_id: settled.response.package_version_id,
							operation_id: accepted.id
						};
					});
					return {
						reference: `oci://${target.registry}/${target.workspaceId}/packages/${packageId}/${request.name}`,
						tag: target.tag,
						password: target.password,
						// A version published or publishing is not uploaded again; a failed one is retried.
						upload: held === undefined || held.status === 'failed',
						complete
					};
				})
			});
		})
	);
