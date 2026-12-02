import { Effect, Option, Path, Schema, Stream } from 'effect';
import { Argument, Command } from 'effect/cli';

import { ApiClient } from '../api/client';
import type { ApiContract } from '../api/contract';
import { OperationFailure } from '../api/failure';
import { findOperation } from '../api/inputs';
import { decodeRequest } from '../api/request';
import { optionalEnv } from '../runtime/credentials';
import { type CliFailure } from '../runtime/effect-runtime';
import { UsageFailure } from '../runtime/errors';
import type { RenderEnvelope } from '../runtime/render';
import {
	Console,
	Kubeconfig,
	type KubeconfigFailure,
	type SecureConfig
} from '../runtime/services';
import { respond } from './invocation';
import { failWorkspaceLookup, toCliFailure } from './operation-errors';
import { operationContext } from './operation-context';
import { akua } from './root';
import { resolveWorkspaceId, selectWorkspace } from './workspace-context';

/**
 * `akua clusters get-credentials` and `akua clusters token`, the Akua
 * counterpart of `gcloud container clusters get-credentials` with the
 * `gke-gcloud-auth-plugin`. The kubeconfig holds no credential: kubectl runs
 * `akua clusters token`, which asks the API for a 15-minute token for the
 * signed-in person. Kubernetes checks the person's access with Akua on every
 * request, so removing their role ends it.
 */
export function clusterCredentialCommands(contract: ApiContract) {
	const cluster = Argument.String('cluster').pipe(Argument.withDescription('Cluster ID'));

	const getCredentials = Command.make('get-credentials', { cluster }, ({ cluster }) =>
		Effect.gen(function* () {
			const global = yield* akua;
			yield* respond(writeCredentials(contract, cluster, global.workspace));
		})
	).pipe(
		Command.withDescription(
			'Add a hosted cluster to your kubeconfig and switch kubectl to it (no credential is stored)'
		),
		Command.withExamples([
			{
				command: 'akua clusters get-credentials clu_123',
				description: 'Then run kubectl get nodes'
			}
		])
	);

	const token = Command.make('token', { cluster }, ({ cluster }) =>
		Effect.gen(function* () {
			const global = yield* akua;
			const console = yield* Console;
			// kubectl reads stdout as the ExecCredential and shows stderr to the person.
			yield* respond(execCredential(contract, cluster, global.workspace)).pipe(
				Effect.provideService(Console, { ...console, writeStdout: console.writeStderr })
			);
		})
	).pipe(
		Command.withDescription(
			'Print a short-lived Kubernetes ExecCredential for a hosted cluster (kubectl runs this)'
		)
	);

	return { commands: [getCredentials, token] };
}

const execCredentialApiVersion = 'client.authentication.k8s.io/v1';

const ClusterView = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	kind: Schema.String,
	workspace_id: Schema.String
});
const JoinInfo = Schema.Struct({ ca_certificate: Schema.String, api_endpoint: Schema.String });
const AccessToken = Schema.Struct({ token: Schema.String, expires_at: Schema.Finite });

/** One public operation's JSON answer, failing as that operation's command would. */
const call = Effect.fnUntraced(function* <S extends Schema.Top>(
	contract: ApiContract,
	operationId: string,
	input: unknown,
	schema: S
): Effect.fn.Return<S['Type'], CliFailure, ApiClient | S['DecodingServices']> {
	const operation = yield* findOperation(contract, operationId);
	const fail = toCliFailure(operationContext(contract, operation));
	const request = yield* decodeRequest(contract, operation, input).pipe(Effect.mapError(fail));
	const result = yield* (yield* ApiClient).execute(operation, request).pipe(Effect.mapError(fail));
	if (result._tag !== 'Value')
		return yield* fail(new OperationFailure({ operationId, reason: 'response' }));
	return yield* Schema.decodeEffect(schema)(result.value).pipe(
		Effect.mapError((cause) =>
			fail(new OperationFailure({ operationId, reason: 'response', cause }))
		)
	);
});

/** The Workspace a cluster command runs in; these commands need one. */
const workspaceOf = Effect.fnUntraced(function* (
	contract: ApiContract,
	flag: Option.Option<string>
): Effect.fn.Return<string, CliFailure, ApiClient | SecureConfig> {
	const selection = yield* selectWorkspace(flag);
	if (Option.isNone(selection))
		return yield* new UsageFailure({
			message: 'Choose a workspace: --workspace <name|id>, or akua workspaces use <name>.'
		});
	return yield* resolveWorkspaceId(contract, selection.value).pipe(
		Effect.catch(failWorkspaceLookup(contract))
	);
});

const writeCredentials = Effect.fnUntraced(function* (
	contract: ApiContract,
	clusterId: string,
	flag: Option.Option<string>
): Effect.fn.Return<RenderEnvelope, CliFailure, ApiClient | SecureConfig | Kubeconfig | Path.Path> {
	const workspaceId = yield* workspaceOf(contract, flag);
	const context = { 'akua-context': workspaceId };
	const cluster = yield* call(
		contract,
		'clusters.get',
		{ path: { id: clusterId }, headers: context },
		ClusterView
	);
	if (cluster.kind !== 'hosted')
		return yield* new UsageFailure({
			message: `${cluster.name} is an attached cluster: Akua does not run its API server. Use the kubeconfig you attached it with.`
		});
	const info = yield* call(
		contract,
		'clusters.getJoinInfo',
		{ path: { id: cluster.id } },
		JoinInfo
	);
	// The Cluster's own Workspace, which may differ from the one the command ran in.
	const name = `akua_${cluster.workspace_id}_${cluster.name}`;
	// kubectl starts the plugin with its own environment: pin the API this kubeconfig came from.
	const apiUrl = yield* optionalEnv('AKUA_API_URL');
	const path = yield* kubeconfigPath;
	const entry = {
		name,
		cluster: { server: info.api_endpoint, 'certificate-authority-data': info.ca_certificate },
		user: {
			exec: {
				apiVersion: execCredentialApiVersion,
				command: 'akua',
				args: ['clusters', 'token', cluster.id, '--workspace', cluster.workspace_id],
				...(Option.isSome(apiUrl) ? { env: [{ name: 'AKUA_API_URL', value: apiUrl.value }] } : {}),
				interactiveMode: 'Never',
				// `akua clusters token` refuses a server that is not this Cluster's API.
				provideClusterInfo: true,
				installHint: 'Install the Akua CLI: https://docs.akua.dev/cli'
			}
		}
	};
	yield* (yield* Kubeconfig)
		.update(path, mergeKubeconfigEntry(entry))
		.pipe(Effect.mapError(kubeconfigFailure(path)));
	const lines = [
		`Added ${cluster.name} (${cluster.id}) to ${path} as context ${name} and switched to it.`,
		'kubectl asks Akua for a short-lived token on each use; nothing secret is stored.'
	];
	return {
		command: 'akua clusters get-credentials',
		observations: lines,
		human: lines,
		data: { cluster_id: cluster.id, context: name, kubeconfig: path },
		next_steps: [{ command: 'kubectl get nodes', description: 'Use the cluster.' }]
	};
});

const execCredential = Effect.fnUntraced(function* (
	contract: ApiContract,
	clusterId: string,
	flag: Option.Option<string>
): Effect.fn.Return<RenderEnvelope, CliFailure, ApiClient | SecureConfig> {
	const workspaceId = yield* workspaceOf(contract, flag);
	yield* requireClusterServer(contract, clusterId);
	const issued = yield* call(
		contract,
		'clusters.generateAccessToken',
		{ path: { id: clusterId }, headers: { 'akua-context': workspaceId } },
		AccessToken
	);
	const credential = {
		apiVersion: execCredentialApiVersion,
		kind: 'ExecCredential',
		status: {
			token: issued.token,
			expirationTimestamp: new Date(issued.expires_at * 1000).toISOString()
		}
	};
	return {
		command: 'akua clusters token',
		// The exec credential protocol: exactly this JSON on stdout, in every output mode.
		bytes: Stream.make(new TextEncoder().encode(`${JSON.stringify(credential)}\n`))
	};
});

/**
 * kubectl names the server it will send the token to (`KUBERNETES_EXEC_INFO`).
 * A kubeconfig someone else wrote could point this Cluster's user at another
 * server to collect its token, so under kubectl the server must be the
 * Cluster's own API. Run by hand, without kubectl, there is no server to check.
 */
const requireClusterServer = Effect.fnUntraced(function* (
	contract: ApiContract,
	clusterId: string
): Effect.fn.Return<void, CliFailure, ApiClient> {
	const raw = yield* optionalEnv('KUBERNETES_EXEC_INFO');
	if (Option.isNone(raw)) return;
	const server = Schema.decodeOption(ExecInfo)(raw.value).pipe(
		Option.flatMap((info) => Option.fromUndefinedOr(info.spec.cluster?.server))
	);
	const info = yield* call(contract, 'clusters.getJoinInfo', { path: { id: clusterId } }, JoinInfo);
	const origin = (url: string) => URL.parse(url)?.origin;
	if (Option.isNone(server) || origin(server.value) !== origin(info.api_endpoint))
		return yield* new UsageFailure({
			message: `kubectl asked for a token for ${Option.getOrElse(server, () => 'an unnamed server')}, which is not the API of ${clusterId} (${info.api_endpoint}). Run akua clusters get-credentials ${clusterId} again.`
		});
});

const ExecInfo = Schema.fromJsonString(
	Schema.Struct({
		spec: Schema.Struct({
			cluster: Schema.optionalKey(Schema.Struct({ server: Schema.String }))
		})
	})
);

/** kubectl's own choice: the first file `KUBECONFIG` lists, else `~/.kube/config`. */
const kubeconfigPath = Effect.gen(function* () {
	const path = yield* Path.Path;
	const listed = yield* optionalEnv('KUBECONFIG');
	if (Option.isSome(listed)) {
		// The list separator is the platform's: `;` where paths use backslashes.
		const first = listed.value.split(path.sep === '\\' ? ';' : ':').find((entry) => entry !== '');
		if (first !== undefined) return first;
	}
	const home = yield* optionalEnv('HOME');
	if (Option.isNone(home))
		return yield* new UsageFailure({
			message: 'Set KUBECONFIG or HOME to locate your kubeconfig.'
		});
	return path.join(home.value, '.kube', 'config');
});

interface KubeconfigEntry {
	readonly name: string;
	readonly cluster: Record<string, unknown>;
	readonly user: Record<string, unknown>;
}

const Named = Schema.Struct({ name: Schema.String });

/**
 * Adds or replaces this entry's cluster, user and context and selects it,
 * keeping every other entry as it was, like `gcloud ... get-credentials`.
 */
export const mergeKubeconfigEntry =
	(entry: KubeconfigEntry) =>
	(existing: Readonly<Record<string, unknown>>): Record<string, unknown> => {
		const replace = (key: string, item: Record<string, unknown>) => {
			const current = existing[key];
			const kept = Array.isArray(current)
				? current.filter((value: unknown) => !Schema.is(Named)(value) || value.name !== entry.name)
				: [];
			return [...kept, { name: entry.name, ...item }];
		};
		return {
			apiVersion: 'v1',
			kind: 'Config',
			...existing,
			clusters: replace('clusters', { cluster: entry.cluster }),
			users: replace('users', { user: entry.user }),
			contexts: replace('contexts', { context: { cluster: entry.name, user: entry.name } }),
			'current-context': entry.name
		};
	};

const kubeconfigFailure = (path: string) => (failure: KubeconfigFailure) =>
	new UsageFailure({
		message:
			failure.reason === 'parse'
				? `${path} is not a kubeconfig this command can update; fix or move it and try again.`
				: `Could not ${failure.reason} ${path}.`,
		cause: failure
	});
