---
name: check-and-test
description: Check and test an Akua Package locally and in CI with akua pkg - the fast check with its input contract, fmt, assertion tests, golden snapshot tests, lockfile and signature verification. Use when bootstrapping CI for a Package repository, adding tests to an untested Package, configuring a pre-commit hook, fixing a failing check or golden test, or when asked to "add tests", "lint" or "set up CI gates".
license: Apache-2.0
---

# Check and test a Package

## The commands

| Command | Catches |
|---|---|
| `akua pkg check` | `akua.toml`, `akua.lock` and `package.k` problems (KCL syntax and imports, with `file:line:col`); prints the input contract: declared, sensitive and install-provided inputs |
| `akua pkg fmt --check` | unformatted `package.k` |
| `akua pkg lock --check` | `akua.lock` or `.akua/crds/` out of date with `akua.toml` |
| `akua pkg verify` | undeclared or unlocked dependencies, path drift, missing signatures under strict signing |
| `akua pkg test` | failing `assert` or `check:` in `test_*.k` / `*_test.k` |
| `akua pkg test --golden` | rendered output that differs from `snapshots/` |

`check` renders offline through the Install wrapper with `inputs.yaml`,
`inputs.example.yaml` or schema defaults. It supplies local reserved inputs
and sensitive markers. To inspect the resulting manifests, run
`akua pkg render --as-install --offline --stdout`.

## Steps

1. Run `akua pkg check` and fix what it reports. Read its input contract:
   every secret should be listed as sensitive, and only the install-provided
   inputs the Package uses should be declared.

2. Add assertion tests. A test file is a standalone KCL program; it does not
   see the Package's dependencies:

   ```kcl
   # test_naming.k
   _name = "hello"
   assert len(_name) <= 63, "names fit a DNS label"
   ```

3. Add golden tests. Put one or more `inputs*.yaml` files next to
   `package.k` (for example `inputs.example.yaml`, `inputs.prod.yaml`), then
   record the snapshots and commit `snapshots/`:

   ```sh
   akua pkg test --update-snapshots
   ```

4. Run everything as CI would:

   ```sh
   akua pkg check
   akua pkg fmt --check
   akua pkg lock --check
   akua pkg verify
   akua pkg test --golden
   ```

   Each exits non-zero on failure; with `--json` each prints one JSON
   result. When a coding agent runs them, JSON is the default.

5. When a golden test fails, render the same inputs and compare with the
   snapshot, then decide whether the change is intended:

   ```sh
   akua pkg render --inputs inputs.example.yaml --out /tmp/render
   akua pkg diff snapshots/inputs.example /tmp/render
   ```

   If it is, run `akua pkg test --update-snapshots` and commit the new
   snapshots with the change that caused them.

## Notes

- A chart that uses Helm's `randAlphaNum` or `genCA` renders differently
  every time; golden tests cannot pin it.
- Type errors in `package.k` fail `render` and the golden tests; they are
  the cheapest test you have, so type resources instead of writing dicts.

## References

- [Package format: tests](https://github.com/akua-dev/akua/blob/main/docs/package-format.md#tests)
- [CLI contract](https://github.com/akua-dev/akua/blob/main/docs/cli-contract.md)
