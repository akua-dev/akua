import { Effect, Option, Path, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import {
  ExitCode,
  ExitWith,
  INSTALL_PROVIDED_INPUTS,
  INSTALL_PROVIDED_INPUTS_DOCS,
  type InputContract
} from "../contract"
import { parseLock } from "../lockfile"
import { parseManifest } from "../manifest"
import { renderPackageResources } from "../render"
import type { LintIssue } from "../schemas"
import { sensitiveChecks } from "../sensitive-checks"
import { bareTree, RenderWorker } from "../worker"
import type { VerbContext } from "./context"
import { joinPath, readOptional } from "./files"
import { reportable, verb } from "./report"
import { emit, universal } from "./universal"

interface CheckResult {
  readonly name: "manifest" | "lockfile" | "package"
  readonly ok: boolean
  readonly error?: string
  readonly issues?: ReadonlyArray<LintIssue>
}

const passed = (name: CheckResult["name"]): CheckResult => ({ name, ok: true })
const failed = (name: CheckResult["name"], error: string, issues?: ReadonlyArray<LintIssue>): CheckResult => ({
  name,
  ok: false,
  error: Bun.stripANSI(error),
  ...(issues === undefined || issues.length === 0 ? {} : { issues })
})

/** The parts of an exported `Input` JSON Schema the input contract reads. */
const ExportedInput = Schema.Struct({
  properties: Schema.optionalKey(Schema.Record(
    Schema.String,
    Schema.Struct({ "x-ui": Schema.optionalKey(Schema.Struct({ sensitive: Schema.optionalKey(Schema.Unknown) })) })
  ))
})

const contract = (
  properties: Readonly<Record<string, { readonly "x-ui"?: { readonly sensitive?: unknown } }>>
): InputContract => {
  const declared = Object.keys(properties)
  return {
    declared,
    sensitive: declared.filter((name) => properties[name]?.["x-ui"]?.sensitive === true),
    install_provided: INSTALL_PROVIDED_INPUTS.filter((name) => declared.includes(name)),
    docs: INSTALL_PROVIDED_INPUTS_DOCS
  }
}

const unreadable = (error: string): InputContract => ({
  declared: [],
  sensitive: [],
  install_provided: [],
  docs: INSTALL_PROVIDED_INPUTS_DOCS,
  error
})

const list = (names: ReadonlyArray<string>) => (names.length === 0 ? "none" : names.join(", "))

const inputsText = (inputs: InputContract) =>
  inputs.error !== undefined
    ? [`  inputs: none (${inputs.error})`]
    : [
      `  inputs: ${list(inputs.declared)}`,
      `    sensitive: ${list(inputs.sensitive)}`,
      inputs.install_provided.length === 0
        ? `    install-provided: none; declare any of ${INSTALL_PROVIDED_INPUTS.join(", ")} the Package needs, see ${inputs.docs}`
        : `    install-provided: ${inputs.install_provided.join(", ")}; set by the install host, see ${inputs.docs}`
    ]

const location = (issue: LintIssue) =>
  issue.file === undefined
    ? ""
    : issue.line === undefined
    ? issue.file
    : issue.column === undefined
    ? `${issue.file}:${issue.line}`
    : `${issue.file}:${issue.line}:${issue.column}`

const issueText = (issue: LintIssue) => {
  const at = location(issue)
  return `      [${issue.level}] ${issue.code}: ${issue.message}${at === "" ? "" : `  at ${at}`}`
}

const text = (status: string, checks: ReadonlyArray<CheckResult>, inputs: InputContract | undefined) =>
  [
    ...checks.flatMap((check) => [
      `  ${check.ok ? "✓" : "✗"} ${check.name}${check.error === undefined ? "" : `: ${check.error}`}`,
      ...(check.issues ?? []).map(issueText)
    ]),
    ...(inputs === undefined ? [] : inputsText(inputs)),
    status
  ].join("\n")

/**
 * Parse the Package with its imports resolved against its dependencies
 * (offline; unresolvable ones are left out and their imports report as
 * unresolved), then, when it parses, read its input contract from the
 * exported `Input` schema. Nothing runs.
 */
const checkPackage = Effect.fnUntraced(function*(
  request: { readonly workspace: string; readonly packagePath: string; readonly source: string }
) {
  const path = yield* Path.Path
  const worker = yield* RenderWorker
  const filename = path.basename(request.packagePath)
  const files = new Map([[filename, new TextEncoder().encode(request.source)]])
  return yield* Effect.scoped(Effect.gen(function*() {
    const tree = yield* worker.prepare({ workspace: request.workspace, filename, files, options: { offline: true } })
      .pipe(Effect.orElseSucceed(() => bareTree(filename, files)))
    // Diagnostics name the absolute path.
    const lintIssues = yield* worker.lint({ tree, filename: path.resolve(request.packagePath) })
    if (lintIssues.length > 0) return { issues: lintIssues, inputs: undefined }
    // An install host renders a sensitive input as a placeholder: a check on its value cannot hold.
    const issues = sensitiveChecks(request.source).map((found): LintIssue => ({
      level: "Error",
      code: "E_CHECK_SENSITIVE_INPUT",
      message: found.message,
      file: path.resolve(request.packagePath),
      line: found.line,
      column: found.column
    }))
    // A Package without an `Input` schema takes no inputs; `export` refuses it.
    if (!/^schema\s+Input\b/m.test(request.source)) return { issues, inputs: contract({}) }
    const inputs = yield* worker.exportSchema({ filename, tree, format: "json-schema" }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ExportedInput)),
      Effect.map((schema) => contract(schema.properties ?? {})),
      Effect.catchTags({
        RenderError: (error) => Effect.succeed(unreadable(error.message)),
        SchemaError: (error) => Effect.succeed(unreadable(error.message))
      })
    )
    return { issues, inputs }
  }))
})

/**
 * The one fast local check: the manifest, the lockfile and the Package
 * (KCL syntax and imports, and `check:` blocks that read a sensitive input),
 * and the Package's input contract, followed by an offline Install render. The
 * Package's imports resolve against its dependencies (offline), so
 * `import charts.<name>` does not fail a check.
 */
export const check = (context: VerbContext) =>
  Command.make(
    "check",
    {
      ...universal,
      dir: Flag.String("dir").pipe(Flag.withDefault("."), Flag.withDescription("Package directory containing akua.toml")),
      packagePath: Flag.String("package").pipe(
        Flag.withDefault("./package.k"),
        Flag.withDescription("The Package.k, relative to --dir")
      )
    },
    verb(
      "akuapkg.check",
      "reads",
      Effect.fnUntraced(function*(flags, mode) {
        const manifestPath = joinPath(flags.dir, "akua.toml")
        const lockPath = joinPath(flags.dir, "akua.lock")
        const packagePath = joinPath(flags.dir, flags.packagePath)
        const manifest = yield* readOptional(manifestPath)
        const lock = yield* readOptional(lockPath)
        const source = yield* readOptional(packagePath)
        const checks: Array<CheckResult> = []
        let inputs: InputContract | undefined
        if (Option.isSome(manifest)) {
          checks.push(
            yield* parseManifest(manifest.value, manifestPath).pipe(
              Effect.as(passed("manifest")),
              Effect.catchTag("ManifestInvalid", (error) => Effect.succeed(failed("manifest", error.message)))
            )
          )
        } else {
          checks.push(failed("manifest", `${manifestPath} not found`))
        }
        if (Option.isSome(lock)) {
          checks.push(
            yield* parseLock(lock.value, lockPath).pipe(
              Effect.as(passed("lockfile")),
              Effect.catchTag("LockInvalid", (error) => Effect.succeed(failed("lockfile", error.message)))
            )
          )
        }
        if (Option.isSome(source)) {
          const result = yield* checkPackage({ workspace: flags.dir, packagePath, source: source.value }).pipe(
            Effect.flatMap(({ issues, inputs }) => {
              if (issues.length > 0) {
                return Effect.succeed({ check: failed("package", `${issues.length} lint issue(s)`, issues), inputs })
              }
              return renderPackageResources({
                asInstall: true, packagePath, inputsPath: Option.none(), strict: false, offline: true
              }, flags.dir).pipe(
                Effect.as({ check: passed("package"), inputs }),
                Effect.catchIf(
                  (error) => error.reason._tag === "RenderError",
                  (error) => Effect.succeed({ check: failed("package", error.message), inputs })
                )
              )
            }),
            Effect.catchTag("RenderError", (error) => Effect.succeed({ check: failed("package", error.message), inputs: undefined })),
            Effect.provide(context.services),
            Effect.mapError(reportable)
          )
          checks.push(result.check)
          inputs = result.inputs
        } else {
          checks.push(failed("package", `${packagePath} not found`))
        }
        const status = checks.every((check) => check.ok) ? "ok" : "fail"
        yield* emit(mode, { status, checks, ...(inputs === undefined ? {} : { inputs }) }, () => text(status, checks, inputs))
        if (status === "fail") return yield* new ExitWith({ exitCode: ExitCode.userError })
      })
    )
  ).pipe(Command.withDescription(
    "Check the manifest, lockfile and input contract, then render offline through the Install wrapper using inputs.yaml, inputs.example.yaml or schema defaults"
  ))
