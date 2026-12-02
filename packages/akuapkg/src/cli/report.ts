import { Console, Effect, type Option } from "effect"
import type { CliError } from "effect/cli"
import { CliFailure, ExitCode, fail, type StructuredError, toCliFailure, usageFailure } from "../contract"
import { HostError } from "../errors"
import { type OutputMode, outputMode } from "./universal"

/**
 * KCL formats its diagnostics with ANSI colour codes whatever the output is.
 * Errors leave this CLI as JSON or plain text, never coloured, so the codes
 * are dropped (a pipe, a log file, `NO_COLOR` or an agent never sees them).
 */
const ansi = new RegExp(String.raw`\u001b\[[0-9;?]*[ -/]*[@-~]`, "g")
const plain = (error: StructuredError): StructuredError => ({ ...error, message: error.message.replace(ansi, "") })

/** A structured error as people read it: `error[CODE]: message` and its details. */
const errorText = (error: StructuredError) =>
  [
    `error[${error.code}]: ${error.message}`,
    ...(error.path === undefined ? [] : [`  at ${error.path}`]),
    ...(error.suggestion === undefined ? [] : [`  suggestion: ${error.suggestion}`]),
    ...(error.docs === undefined ? [] : [`  docs: ${error.docs}`])
  ].join("\n")

/**
 * Print a structured error on stderr (one JSON line, or text) before failing
 * with its exit code. Other failures (`ExitWith`) carry only an exit code.
 */
export const reportedAs = (mode: OutputMode) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((failure) =>
      failure instanceof CliFailure
        ? Console.error(mode === "json" ? JSON.stringify(plain(failure.error)) : errorText(plain(failure.error)))
        : Effect.void
    )
  )

/** `reportedAs` JSON, for failures before a verb knows its mode. */
export const reported = reportedAs("json")

/**
 * What a verb writes, declared by every verb so none ignores `--plan`
 * (cli-contract §4): `"reads"` writes nothing; `"plans"` handles `--plan`
 * itself, reporting what it would write and writing nothing; a predicate
 * says whether these flags write, and `--plan` with them is then a usage
 * error before the verb runs.
 */
export type Writes<F> = "reads" | "plans" | ((flags: F) => boolean)

/** A verb that writes whatever its flags. */
export const writes = () => true

/**
 * A verb's handler: its output mode from the universal flags, then `body`,
 * with failures reported in that mode. `--plan` on flags that write and
 * cannot plan fails before `body` runs.
 */
export const verb = <
  F extends { readonly json: Option.Option<boolean>; readonly noAgentMode: boolean; readonly plan: boolean },
  A,
  E,
  R
>(
  name: string,
  writing: Writes<F>,
  body: (flags: F, mode: OutputMode) => Effect.Effect<A, E | CliFailure, R>
) =>
  Effect.fn(name)(function*(flags: F) {
    const mode = yield* outputMode(flags)
    const refused = flags.plan && typeof writing === "function" && writing(flags)
    return yield* (refused
      ? Effect.fail(
        usageFailure(
          `--plan: \`${name.replace(/^akuapkg\./, "").replaceAll(".", " ")}\` writes and cannot report a plan; run it without --plan`
        )
      )
      : body(flags, mode)).pipe(reportedAs(mode))
  })

/** A host failure as the contract reports it. */
export const reportable = (error: Parameters<typeof HostError.from>[0]) => toCliFailure(HostError.from(error))

/**
 * What `inspect` says without --tarball or --oci: a local Package's input
 * contract is part of `check`.
 */
export const localPackageMoved = (cli: string) =>
  usageFailure(
    `\`${cli} inspect\` reads a packed tarball (--tarball) or a published Package (--oci); ` +
      `run \`${cli} check\` for a local Package's inputs`
  )

/**
 * A parse error for a verb or flag this release removed, as a usage error
 * naming the command that does its work now. Neither is kept as an alias.
 */
const removed = (error: CliError.CliError) => {
  if (error._tag === "UnrecognizedOption" && error.option === "--workspace") {
    return usageFailure("--workspace was removed: pass a Package directory with --dir")
  }
  if (error._tag === "UnknownSubcommand" && error.subcommand === "lint" && error.parent?.length === 1) {
    const cli = (error.parent ?? []).join(" ")
    return fail(
      "E_INVALID_FLAG",
      `\`${cli} lint\` was removed: \`${cli} check\` runs the same KCL syntax and import checks`,
      ExitCode.userError,
      undefined,
      `run \`${cli} check\``
    )
  }
  if (error._tag === "UnrecognizedOption" && error.option === "--package" && error.command?.at(-1) === "inspect") {
    return localPackageMoved(error.command.slice(0, -1).join(" "))
  }
  return undefined
}

/**
 * Flag parse errors as the contract reports them: one structured error on
 * stderr, not prose. A help request (no parse errors) already printed its help.
 */
export const reportUsage = (error: CliError.CliError): Effect.Effect<void, CliFailure> => {
  if (error._tag === "ShowHelp" && error.errors.length === 0) return Effect.void
  const errors = error._tag === "ShowHelp" ? error.errors : [error]
  const moved = errors.map(removed).find((failure) => failure !== undefined)
  return reported(
    Effect.fail(moved ?? usageFailure(errors.map((e) => e.message).join("; ")))
  )
}
