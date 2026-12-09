import { BunCrypto, BunServices } from "@effect/platform-bun"
import { expect, it } from "@effect/vitest"
import { Console, Effect, FileSystem, Layer } from "effect"
import { type HostAssets, runAkuapkgWith } from "./cli"

/** `remove` edits files only and never loads the render engine. */
const assets: HostAssets = {
  artifacts: { worker: "", helm: "", kustomize: "", stdlib: new Map() },
  loadAddon: () => Effect.runSync(Effect.die("remove must not load the render engine"))
}

const manifest = (version: string) =>
  `[package]\nname = "web"\nedition = "akua.dev/v1alpha1"\nversion = ${version}\n`

const removeBase = Effect.fnUntraced(function* (root: string) {
  const stdout: string[] = []
  const stderr: string[] = []
  const exit = yield* runAkuapkgWith(["remove", "base", "--dir", root, "--json"], {
    name: "akuapkg",
    version: "test",
    assets
  }).pipe(
    Effect.provideService(Console.Console, {
      ...globalThis.console,
      log: (line) => stdout.push(String(line)),
      error: (line) => stderr.push(String(line))
    })
  )
  return { exit, stdout: stdout.join("\n"), stderr: stderr.join("\n") }
})

it.effect("reads a TOML 1.1 inline dependency table from akua.toml", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped()
    yield* fs.writeFileString(
      `${root}/akua.toml`,
      manifest('"2026-12-07"') + '[dependencies]\nbase = {\n  path = "./base",\n}\n'
    )
    const result = yield* removeBase(root)
    expect(result.exit).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ name: "base", removed: true })
    const saved = Bun.TOML.parse(yield* fs.readFileString(`${root}/akua.toml`))
    expect(saved).toMatchObject({ package: { version: "2026-12-07" } })
    expect(saved).not.toHaveProperty("dependencies.base")
  }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, BunCrypto.layer)))
)

it.effect("rejects a TOML local date in the string version field of akua.toml", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped()
    const path = `${root}/akua.toml`
    yield* fs.writeFileString(path, manifest("2026-12-07"))
    const result = yield* removeBase(root)
    expect(result.exit).toBe(1)
    expect(JSON.parse(result.stderr)).toMatchObject({ path, code: "E_MANIFEST_PARSE" })
  }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, BunCrypto.layer)))
)
