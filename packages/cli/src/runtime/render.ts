import type { AkuaCliError, NextStep } from './errors';
import { humanData, humanNextSteps, humanStreamItem } from './human';
import type { OutputMode } from './mode';
import type * as Stream from 'effect/Stream';

export interface RenderEnvelope<StreamFailure = never> {
	command: string;
	status?: 'ok';
	observations?: readonly string[];
	data?: unknown;
	stream?: Stream.Stream<unknown, StreamFailure>;
	/** Raw bytes written to stdout as they arrive, in every output mode. */
	bytes?: Stream.Stream<Uint8Array, StreamFailure>;
	next_steps?: readonly NextStep[];
	/** Lines a person reads instead of `observations` and `data`; never part of JSON or agent output. */
	human?: readonly string[];
}

export function renderStreamSuccess(
	envelope: RenderEnvelope<unknown>,
	data: unknown,
	mode: OutputMode
): string {
	if (mode === 'quiet') return '';
	const item: RenderEnvelope = {
		status: 'ok',
		command: envelope.command,
		data
	};
	if (mode === 'json') return `${JSON.stringify(item)}\n`;
	return mode === 'human' ? humanStreamItem(data) : renderSuccess(item, mode);
}

export function renderSuccess(envelope: RenderEnvelope<unknown>, mode: OutputMode): string {
	if (mode === 'quiet') {
		return '';
	}

	const payload: RenderEnvelope = {
		status: 'ok',
		command: envelope.command,
		observations: envelope.observations,
		data: envelope.data,
		next_steps: envelope.next_steps,
		human: envelope.human
	};
	if (mode === 'json') {
		return `${JSON.stringify({ ...payload, human: undefined }, null, 2)}\n`;
	}
	if (mode === 'agent') {
		return renderToon({ ...payload, human: undefined });
	}

	return renderHuman(payload);
}

/** The command that sends feedback to the Akua team, as agents should type it. */
export const FEEDBACK_COMMAND = 'akua feedback create --message "<what happened>"';

/** What `akua --help` tells agents about feedback, next to {@link FEEDBACK_COMMAND}. */
export const FEEDBACK_INSTRUCTION =
	'Hit a limit, an error, or something confusing? Send feedback right away; it goes straight to the Akua team';

/** The one line a failed command adds in agent mode. */
export const FEEDBACK_HINT = `If this blocks you or is confusing, tell the Akua team: ${FEEDBACK_COMMAND}`;

/**
 * Failures that never earn the feedback hint: a mistyped command, flag or request, which the help fixes,
 * and a missing sign-in or an unreachable API, which stop `akua feedback` itself too.
 */
const WITHOUT_FEEDBACK_HINT = new Set([
	'usage_error',
	'input_error',
	'authentication_error',
	'transport_error'
]);

function invitesFeedback(error: AkuaCliError): boolean {
	return !WITHOUT_FEEDBACK_HINT.has(error.type) && error.status !== 401;
}

export interface ErrorRendering {
	/** False for failures of `akua feedback` itself. */
	readonly feedbackHint?: boolean;
}

export function renderError(
	error: AkuaCliError,
	mode: OutputMode,
	options: ErrorRendering = {}
): string {
	const payload = error.toPayload();
	if (mode === 'quiet') {
		return '';
	}
	if (mode === 'json') {
		return `${JSON.stringify(payload, null, 2)}\n`;
	}
	if (mode === 'agent') {
		const hint = options.feedbackHint !== false && invitesFeedback(error);
		return renderToon(hint ? { ...payload, feedback: FEEDBACK_HINT } : payload);
	}

	const lines = [`Error: ${error.message}`];
	if (error.requestId) {
		lines.push(`Request ID: ${error.requestId}`);
	}
	lines.push(...humanNextSteps(error.nextSteps));
	return `${lines.join('\n')}\n`;
}

export function renderToon(value: unknown): string {
	return `${renderValue(value, 0).join('\n')}\n`;
}

function renderHuman(envelope: RenderEnvelope<unknown>): string {
	const lines = [
		...(envelope.human ?? [...(envelope.observations ?? []), ...humanData(envelope.data)]),
		...humanNextSteps(envelope.next_steps ?? [])
	];
	return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

function renderValue(value: unknown, indent: number, key?: string): string[] {
	const prefix = ' '.repeat(indent);
	if (value === undefined) {
		return [];
	}
	if (value === null || typeof value !== 'object') {
		return [`${prefix}${key ? `${key}: ` : ''}${String(value)}`];
	}
	if (Array.isArray(value)) {
		return renderArray(value, indent, key);
	}

	const lines: string[] = [];
	if (key) {
		lines.push(`${prefix}${key}:`);
	}
	if (isRecord(value)) {
		for (const [childKey, childValue] of Object.entries(value)) {
			lines.push(...renderValue(childValue, key ? indent + 2 : indent, childKey));
		}
	}
	return lines;
}

function renderArray(values: readonly unknown[], indent: number, key = 'items'): string[] {
	const prefix = ' '.repeat(indent);
	if (values.length === 0) {
		return [`${prefix}${key}[0]:`];
	}

	const rows = values.filter(isRecord);
	if (rows.length === values.length) {
		const keys = Object.keys(rows[0] ?? {});
		// A compact table only when every cell is a scalar; rows with nested
		// arrays or objects render as blocks so no field is dropped.
		if (keys.length > 0 && rows.every((row) => Object.values(row).every(isScalar))) {
			return [
				`${prefix}${key}[${rows.length}]{${keys.join(',')}}:`,
				...rows.map((row) => `${prefix}  ${keys.map((field) => escapeCell(row[field])).join(',')}`)
			];
		}
		return [
			`${prefix}${key}[${rows.length}]:`,
			...rows.flatMap((row) => {
				const block = renderValue(row, indent + 4);
				return block.map((line, index) =>
					index === 0 ? `${prefix}  - ${line.slice(indent + 4)}` : line
				);
			})
		];
	}

	return [
		`${prefix}${key}[${values.length}]:`,
		...values.flatMap((item) =>
			isScalar(item)
				? [`${prefix}  ${String(item)}`]
				: renderValue(item, indent + 4).map((line, index) =>
						index === 0 ? `${prefix}  - ${line.slice(indent + 4)}` : line
					)
		)
	];
}

function isScalar(value: unknown): boolean {
	return value === undefined || value === null || typeof value !== 'object';
}

function escapeCell(value: unknown): string {
	if (value === undefined || value === null) {
		return '';
	}
	const text = String(value);
	if (/[\n,]/.test(text)) {
		return JSON.stringify(text);
	}
	return text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}
