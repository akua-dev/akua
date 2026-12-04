import { expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { extractSchemas } from './package-stubs';

it.effect(
	'keeps private schema helpers without following their local names into the render body',
	() =>
		Effect.sync(() => {
			const declarations = `_reserved = ["admin"]
_valid = lambda values: [str] -> bool { all name in values { name not in _reserved } }
schema Input:
    names: [str] = []
    check:
        _valid(names)
`;
			const source = `import akua.ctx\n${declarations}input: Input = ctx.input()
values = input.names
name = values[0]
`;
			expect(extractSchemas(source)).toBe(declarations);
		})
);

it.effect('omits private bindings that would evaluate render-time APIs on import', () =>
	Effect.sync(() => {
		const schema = 'schema Input:\n    count: int = _count\n';
		for (const rhs of [
			'ambient.input()',
			'option("input")',
			'dep.render({})',
			'"${option(\'input\')}"'
		]) {
			const source = `import akua.ctx as ambient\nimport pkgs.other as dep\n_count = 1\n_count = ${rhs}\n${schema}`;
			expect(extractSchemas(source)).toBe(schema);
		}
	})
);
