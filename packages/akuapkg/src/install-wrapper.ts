import { JsonPointer, Option, Schema } from 'effect';
import { Hex } from 'effect/encoding';

const encoder = new TextEncoder();
const wrapperPackage = `import akua.ctx
import pkgs.upstream as upstream

schema Input:
    installId: str
    workspaceId: str
    upstream: {str:any} = {}

input: Input = ctx.input()

_labels = {
    "install.akua.dev/install-id": input.installId
    "install.akua.dev/workspace-id": input.workspaceId
    "app.kubernetes.io/managed-by": "akua"
}

resources = [r | {metadata.labels = _labels} for r in upstream.render(input.upstream)]
`;

export const installWrapper = (
	installId: string,
	workspaceId: string,
	upstream: Iterable<readonly [string, Uint8Array]>,
	inputs: Schema.JsonObject
) => {
	const manifest = `[package]
name    = "${installId}"
version = "0.1.0"
edition = "akua.dev/v1alpha1"

[dependencies]
upstream = { path = "./upstream" }
`;
	const files = new Map<string, Uint8Array>([
		['akua.toml', encoder.encode(manifest)],
		['package.k', encoder.encode(wrapperPackage)]
	]);
	for (const [path, bytes] of upstream) files.set(`upstream/${path}`, bytes);
	return { files, filename: 'package.k', inputs: { installId, workspaceId, upstream: inputs } };
};

const InputProperties = Schema.Struct({
	properties: Schema.Record(
		Schema.String,
		Schema.Struct({ type: Schema.optionalKey(Schema.Unknown) })
	)
});

export const nativeInstallInputs = (
	schema: Schema.JsonObject,
	values: Schema.JsonObject,
	reserved: { namespace: string; release_name: string; primary_url: string }
) => {
	const inputs = { ...values };
	const decoded = Schema.decodeUnknownOption(InputProperties)(schema);
	if (Option.isSome(decoded)) {
		for (const [key, value] of Object.entries(reserved)) {
			const field = decoded.value.properties[key];
			if (field && (field.type === undefined || field.type === 'string')) inputs[key] = value;
		}
	}
	return inputs;
};

export const sensitiveMarkerOf = (pointer: string) =>
	`platform-sensitive-input-${Hex.encode(encoder.encode(pointer))}`;

const isObject = Schema.is(Schema.JsonObject);
/** Fill declared sensitive inputs even when the example omits their values. */
export const localInstallValues = (
	schema: Schema.JsonObject,
	values: Schema.JsonObject,
	pointer = ''
): Schema.JsonObject => {
	const mark = (
		node: Schema.Json | undefined,
		value: Schema.Json | undefined,
		pointer: string
	): Schema.Json | undefined => {
		if (!isObject(node)) return value;
		const ui = node['x-ui'];
		if (isObject(ui) && ui['sensitive'] === true) return sensitiveMarkerOf(pointer);
		const items = node['items'];
		if (Array.isArray(value) && items !== undefined)
			return value.map((item, index) => mark(items, item, `${pointer}/${index}`) ?? item);
		if (value !== undefined && !isObject(value)) return value;
		const result = localInstallValues(node, value ?? {}, pointer);
		return Object.keys(result).length === 0 ? value : result;
	};
	const properties = isObject(schema['properties']) ? schema['properties'] : {};
	const keys = new Set([...Object.keys(values), ...Object.keys(properties)]);
	return Object.fromEntries(
		Array.from(keys).flatMap((key) => {
			const value = mark(
				properties[key] ?? schema['additionalProperties'],
				values[key],
				`${pointer}/${JsonPointer.escapeToken(key)}`
			);
			return value === undefined ? [] : [[key, value]];
		})
	);
};
