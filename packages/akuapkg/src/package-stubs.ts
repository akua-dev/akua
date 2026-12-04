/**
 * Import-only stubs for Akua-Package dependencies (`import pkgs.<name>`):
 * the upstream's schemas, their bindings and imports, and a `render` lambda
 * bound to its alias, so a consumer gets the upstream's types without
 * running its body. A port of the previous release's `pkg_stub`; textual,
 * relying on the indentation every `package.k` follows. KCL parses the
 * result when the consumer imports it.
 */

import { String as Str } from 'effect';

/**
 * Blank out `@ui(...)` decorators (KCL's resolver rejects unknown ones),
 * multi-line forms included. Lines are kept so diagnostics keep their
 * line numbers.
 */
export const stripAkuaDecorators = (source: string) => {
	if (!source.includes('@ui(')) return source;
	const all = Array.from(Str.linesIterator(source));
	let out = '';
	for (let index = 0; index < all.length; index++) {
		const line = all[index] ?? '';
		if (!line.trimStart().startsWith('@ui(')) {
			out += `${line}\n`;
			continue;
		}
		let depth = parenBalance(line);
		out += '\n';
		while (depth > 0 && index + 1 < all.length) {
			index++;
			depth += parenBalance(all[index] ?? '');
			out += '\n';
		}
	}
	return out;
};

/** Net parenthesis balance of a line, ignoring string literals and comments. */
const parenBalance = (line: string) => {
	type State = 'code' | 'single' | 'double' | 'single3' | 'double3';
	let state: State = 'code';
	let depth = 0;
	for (let index = 0; index < line.length; index++) {
		const char = line[index];
		const triple = line.slice(index, index + 3);
		switch (state) {
			case 'code':
				if (triple === '"""' || triple === "'''") {
					state = triple === '"""' ? 'double3' : 'single3';
					index += 2;
				} else if (char === '"') state = 'double';
				else if (char === "'") state = 'single';
				else if (char === '(') depth++;
				else if (char === ')') depth--;
				else if (char === '#') return depth;
				break;
			case 'single':
			case 'double':
				if (char === '\\') index++;
				else if (char === (state === 'single' ? "'" : '"')) state = 'code';
				break;
			case 'single3':
			case 'double3':
				if (triple === (state === 'single3' ? "'''" : '"""')) {
					state = 'code';
					index += 2;
				}
				break;
		}
	}
	return depth;
};

/**
 * The `schema` / `protocol` blocks of a `package.k`, and the imports they
 * reference, including dependencies of private module-level helpers. Keep source
 * order: private bindings may be reassigned. Unrelated render code and
 * `charts.*` imports belong only in the upstream's own render.
 */
export const extractSchemas = (source: string) => {
	const imports: Array<readonly [line: string, alias: string]> = [];
	const renderNames = new Set(['option', '_pkg']);
	const blocks: Array<{ source: string; keep: boolean }> = [];
	const bindings = new Map<string, Array<number>>();
	for (const line of Str.linesIterator(stripAkuaDecorators(source))) {
		if (line === '' || /^[\s#\]})]/.test(line)) {
			const last = blocks.at(-1);
			if (last !== undefined) last.source += `${line}\n`;
			continue;
		}
		if (line.startsWith('import ')) {
			const alias = importedName(line);
			if (alias !== undefined) {
				if (/^import\s+(?:akua|charts|pkgs|kcl_plugin)\./.test(line)) renderNames.add(alias);
				if (!/^import\s+charts\./.test(line)) imports.push([line, alias]);
			}
		} else {
			const name = /^(_\w*)\s*[:=]/.exec(line)?.[1];
			if (name !== undefined) {
				const indices = bindings.get(name) ?? [];
				indices.push(blocks.length);
				bindings.set(name, indices);
			}
		}
		blocks.push({
			source: `${line}\n`,
			keep: line.startsWith('schema ') || line.startsWith('protocol ')
		});
	}
	const pending = blocks.filter((block) => block.keep);
	for (const block of pending) {
		// Schema attributes shadow same-named render-time bindings.
		const fields = new Set(
			/^(schema|protocol) /.test(block.source)
				? Array.from(block.source.matchAll(/^[ \t]+(\w+)\??\s*:/gm), (match) => match[1])
				: []
		);
		for (const name of references(block.source)) {
			if (fields.has(name)) continue;
			const indices = bindings.get(name);
			if (indices === undefined) continue;
			bindings.delete(name);
			// Keep all reassignments or none: an earlier value is not a safe fallback.
			if (
				indices.some((index) => {
					const source = blocks[index]?.source ?? '';
					return (
						Array.from(references(source)).some((ref) => renderNames.has(ref)) ||
						(source.includes('${') && source.split(/\W+/).some((word) => renderNames.has(word)))
					);
				})
			)
				continue;
			for (const index of indices) {
				const dep = blocks[index];
				if (dep !== undefined) {
					dep.keep = true;
					pending.push(dep);
				}
			}
		}
	}
	const schemas = blocks
		.filter((block) => block.keep)
		.map((block) => block.source)
		.join('');
	const modules = new Set(references(schemas, true));
	let out = imports
		.filter(([, alias]) => modules.has(alias))
		.map(([line]) => `${line}\n`)
		.join('');
	if (out !== '' && schemas.trim() !== '') out += '\n';
	out += schemas;
	return out.endsWith('\n') ? out : `${out}\n`;
};

/** `import a.b.c as d` names `d`; `import a.b.c` names `c`. */
const importedName = (line: string) => {
	const target = (line.split('#')[0] ?? '').trim().slice('import '.length).trim();
	const as = target.lastIndexOf(' as ');
	if (as >= 0)
		return target
			.slice(as + 4)
			.trim()
			.split(/\s+/)[0];
	return target.split(/\s+/)[0]?.split('.').at(-1);
};

/** Names before `:` are treated as labels, including slice bounds and conditional attributes. */
function* references(source: string, qualifiedOnly = false) {
	const identifier = /\w+/y;
	let index = 0;
	while (index < source.length) {
		const char = source[index] ?? '';
		if (char === '#') {
			const end = source.indexOf('\n', index);
			index = end < 0 ? source.length : end;
			continue;
		}
		if (char === '"' || char === "'") {
			index = skipString(source, index, char);
			continue;
		}
		identifier.lastIndex = index;
		const match = identifier.exec(source);
		if (match !== null) {
			const end = identifier.lastIndex;
			if (
				source[index - 1] !== '.' &&
				(qualifiedOnly ? source[end] === '.' : !/^\s*:/.test(source.slice(end)))
			) {
				yield match[0];
			}
			index = end;
			continue;
		}
		index++;
	}
}

const skipString = (source: string, start: number, quote: string) => {
	const triple = quote.repeat(3);
	if (source.startsWith(triple, start)) {
		const end = source.indexOf(triple, start + 3);
		return end < 0 ? source.length : end + 3;
	}
	for (let index = start + 1; index < source.length; index++) {
		if (source[index] === '\\') index++;
		else if (source[index] === quote) return index + 1;
	}
	return source.length;
};

/**
 * The stub module for dependency `alias`: its schemas plus
 * `render = lambda inputs: Input -> [{str:}]` dispatching to `pkg.render`.
 */
export const stubModule = (alias: string, source: string) => {
	const schemas = extractSchemas(source);
	const parameter = schemas.split('\n').some((line) => line.trimStart().startsWith('schema Input'))
		? 'Input'
		: '{str:}';
	let out =
		'# Akua-package stub. Auto-generated; do not edit.\nimport akua.pkg as _pkg\n\n' + schemas;
	if (!out.endsWith('\n\n')) out += '\n';
	return (
		out +
		`render = lambda inputs: ${parameter} -> [{str:}] {\n` +
		'    _flat = {**inputs}\n' +
		'    _pkg.render(_pkg.Render {\n' +
		`        package = "${alias}"\n` +
		'        inputs = _flat\n' +
		'    })\n' +
		'}\n'
	);
};
