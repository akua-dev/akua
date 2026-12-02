import { Effect, FileSystem, Option } from "effect"
import { constant as discardError } from "effect/Function"
import { osMessage } from "../errors"
import { ExitCode, fail } from "../contract"

/** `base.join(rel)` as the previous release printed paths: `./` and `./package.k` give `././package.k`. */
export const joinPath = (base: string, rel: string) =>
  rel.startsWith("/") ? rel : base.endsWith("/") ? `${base}${rel}` : `${base}/${rel}`

/** The file's text, or none when it does not exist; other failures are E_IO. */
export const readOptional = Effect.fnUntraced(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(path).pipe(
    Effect.map(Option.some),
    // A missing optional file is represented by None, not a read failure.
    Effect.catchIf((error) => error.reason._tag === "NotFound", discardError(Effect.succeed(Option.none<string>()))),
    Effect.mapError((error) => fail("E_IO", osMessage(error), ExitCode.systemError, path, undefined, error))
  )
})

/** A Package file a verb needs, missing: E_PACKAGE_MISSING with `message`. */
export const missingPackage = (path: string, message = `${path} not found`) =>
  fail("E_PACKAGE_MISSING", message, ExitCode.userError, path)

/** What the previous release said for a file it could not open. */
export const NOT_FOUND = "No such file or directory (os error 2)"
