import { BunCrypto, BunServices } from "@effect/platform-bun"
import { describe, expect, it } from "@effect/vitest"
import { ConfigProvider, Console, Effect, FileSystem, Layer, Path, Schema } from "effect"
import type { Command } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { akuapkgCommand, type HostAssets, runAkuapkgWith } from "../cli"

const assets: HostAssets = {
  artifacts: { worker: "", helm: "", kustomize: "", stdlib: new Map() },
  loadAddon: () => Effect.runSync(Effect.die("a --plan run reached the render engine"))
}

/**
 * Unit tests use no network: every OCI, Helm and URL download fails at once,
 * as offline. The init scaffold depends on oci://ghcr.io/kcl-lang/k8s, which
 * pack, publish and vendor would otherwise download; without a route the
 * connect hangs, and under the test clock no timeout ends it.
 */
const offline: typeof globalThis.fetch = Object.assign(
  () => Promise.reject(new TypeError("no network in unit tests")),
  { preconnect: () => {} }
)

/** Every runnable command of the tree, as its words after the program name. */
const leaves = (command: Command.Command.Any, prefix: ReadonlyArray<string> = []): Array<string> =>
  command.subcommands.length === 0
    ? [prefix.join(" ")]
    : command.subcommands.flatMap((group) =>
      group.commands.flatMap((child) => leaves(child, [...prefix, child.name]))
    )

/** Every file under `root` with its contents: what a run must leave unchanged. */
const snapshot = Effect.fnUntraced(function*(root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files: Record<string, string> = {}
  for (const entry of yield* fs.readDirectory(root, { recursive: true })) {
    const file = path.join(root, entry)
    if ((yield* fs.stat(file)).type === "File") files[entry] = yield* fs.readFileString(file)
  }
  return files
})

/** How a run under `--plan` ends: its exit code and, for a failure, the error code. */
interface Outcome {
  readonly argv: ReadonlyArray<string> | null
  readonly refuses: boolean
  readonly exit: number
  readonly error?: string
}

/**
 * Each command's arguments against the workspace `w`, and how `--plan` ends:
 * a command that writes refuses the flag, the others run and write nothing.
 * A command added to the tree must be added here.
 */
const commands = (w: string): Record<string, Outcome> => {
  const ref = ["--ref", "oci://127.0.0.1:9/plan/web", "--tag", "1.0.0"]
  const run = (argv: ReadonlyArray<string>, exit = 0, error?: string): Outcome => ({
    argv,
    refuses: false,
    exit,
    ...(error === undefined ? {} : { error })
  })
  const refused = (argv: ReadonlyArray<string>): Outcome => ({ argv, refuses: true, exit: 1, error: "E_INVALID_FLAG" })
  // The render engine is not loaded in unit tests, so these stop at it; the
  // host render contract test proves `render --plan` with the real executable.
  const engine = (argv: ReadonlyArray<string>) => run(argv, 2, "E_IO")
  return {
    render: engine(["--package", `${w}/package.k`, "--out", `${w}/deploy`]),
    check: engine(["--dir", w, "--package", `${w}/package.k`]),
    fmt: refused(["--package", `${w}/package.k`]),
    export: refused(["--package", `${w}/package.k`, "--out", `${w}/schema.json`]),
    inspect: run(["--tarball", `${w}/web.tgz`]),
    test: refused(["--dir", w, "--update-snapshots"]),
    // Interactive: it reads stdin and writes nothing to the workspace.
    repl: { argv: null, refuses: false, exit: 0 },
    add: refused(["web", "--dir", w]),
    remove: refused(["web", "--dir", w]),
    tree: run(["--dir", w]),
    lock: refused(["--dir", w]),
    update: refused(["--dir", w]),
    "vendor add": run(["web", "--dir", w], 1, "E_VENDOR_DEP_MISSING"),
    // The scaffold's dependency is not vendored.
    "vendor check": run(["--dir", w], 1, "E_VENDOR_DRIFT"),
    "vendor list": run(["--dir", w]),
    pack: refused(["--dir", w, "--out", `${w}/web.tgz`]),
    pull: refused([...ref, "--out", `${w}/pulled`]),
    push: refused(["--tarball", `${w}/web.tgz`, ...ref]),
    sign: refused(["--tarball", `${w}/web.tgz`, ...ref, "--dir", w]),
    publish: run(["--dir", w, "--ref", "oci://127.0.0.1:9/plan/web"]),
    verify: run(["--dir", w]),
    init: run([`${w}/scaffold`]),
    diff: run([`${w}/rendered`, `${w}/rendered`]),
    version: run([]),
    "cache list": run([]),
    "cache clear": refused([]),
    "cache path": run([])
  }
}

describe("removed CLI forms", () => {
  for (const { argv, replacement } of [
    { argv: ["--workspace", "./web"], replacement: "--dir" },
    { argv: ["check", "--workspace=./web"], replacement: "--dir" },
    { argv: ["lint"], replacement: "akuapkg check" }
  ]) {
    it.effect(`redirects ${argv.join(" ")} to ${replacement}`, () =>
      Effect.gen(function*() {
        const errors: string[] = []
        const code = yield* runAkuapkgWith(argv, { name: "akuapkg", version: "test", assets }).pipe(
          Effect.provideService(Console.Console, { ...globalThis.console, error: (text) => errors.push(String(text)) })
        )
        expect(code).toBe(1)
        expect(JSON.parse(errors.join("\n"))).toMatchObject({
          code: "E_INVALID_FLAG",
          message: expect.stringContaining(replacement)
        })
      }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, BunCrypto.layer)))
    )
  }
})

describe("--plan (cli-contract §4)", () => {
  it.effect("never writes: a command plans without writing or refuses the flag", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped()
      const workspace = `${root}/web`
      const run = (argv: ReadonlyArray<string>) =>
        Effect.gen(function*() {
          const errors: Array<string> = []
          const console = { ...globalThis.console, log: () => {}, error: (...args: ReadonlyArray<unknown>) => errors.push(args.join(" ")) }
          const exit = yield* runAkuapkgWith(argv, { name: "akuapkg", version: "test", assets }).pipe(
            Effect.provideService(Console.Console, console),
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ HOME: root, XDG_CACHE_HOME: `${root}/cache` }))),
            Effect.provideService(FetchHttpClient.Fetch, offline),
            Effect.exit
          )
          return { exit, errors: errors.join("\n") }
        })
      yield* run(["init", workspace])
      yield* run(["pack", "--dir", workspace, "--out", `${workspace}/web.tgz`])
      yield* fs.makeDirectory(`${workspace}/rendered`)
      yield* fs.writeFileString(`${workspace}/rendered/configmap.yaml`, "kind: ConfigMap\n")
      const before = yield* snapshot(root)
      const table = commands(workspace)
      expect(Object.keys(table).toSorted()).toEqual(leaves(akuapkgCommand("akuapkg", "test", assets)).toSorted())
      for (const [name, expected] of Object.entries(table)) {
        if (expected.argv === null) continue
        const { exit, errors } = yield* run([...name.split(" "), ...expected.argv, "--plan", "--json"])
        expect(yield* snapshot(root), `${name} --plan wrote`).toEqual(before)
        expect(exit._tag === "Success" ? exit.value : undefined, `${name}: ${errors}`).toBe(expected.exit)
        if (expected.error !== undefined) expect(errors, name).toContain(`"code":"${expected.error}"`)
        if (expected.refuses) expect(errors, name).toContain("--plan")
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(BunServices.layer, BunCrypto.layer)))
  )

  it.effect("init --plan names the files it would scaffold", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped()
      const lines: Array<string> = []
      const console = { ...globalThis.console, log: (...args: ReadonlyArray<unknown>) => lines.push(args.join(" ")) }
      const code = yield* runAkuapkgWith(["init", `${root}/bookings`, "--plan", "--json"], {
        name: "akuapkg",
        version: "test",
        assets
      }).pipe(Effect.provideService(Console.Console, console))
      expect(code).toBe(0)
      const planned = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
        plan: Schema.Literal(true),
        name: Schema.String,
        path: Schema.String,
        files: Schema.Array(Schema.String)
      })))(lines.join(""))
      expect(planned).toEqual({
        plan: true,
        name: "bookings",
        path: `${root}/bookings`,
        files: ["akua.toml", "akua.lock", "package.k", "inputs.example.yaml"]
      })
      expect(yield* fs.readDirectory(root)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(BunServices.layer, BunCrypto.layer)))
  )
})
