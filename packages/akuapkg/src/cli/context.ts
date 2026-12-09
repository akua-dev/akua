import { Effect, type FileSystem, type Layer, type Path, type PlatformError, Stdio, Stream } from "effect"
import type { Digest } from "effect/crypto"
import type { WasmLoadError } from "../errors"
import type { GitRemote } from "../git"
import type { HelmRepository } from "../helm-repository"
import type { OciRegistry } from "../oci"
import type { UrlSource } from "../url-source"
import type { RenderWorker } from "../worker"

/** The dependency fetchers (OCI registries, Helm repositories, git remotes, URLs): no sandbox, no addon. */
export type FetchServices = Layer.Layer<
  GitRemote | HelmRepository | OciRegistry | UrlSource,
  never,
  FileSystem.FileSystem | Path.Path
>

/** Everything a verb that runs KCL needs: the worker in the Wasmtime sandbox, with its engines and fetchers. */
export type RenderServices = Layer.Layer<
  RenderWorker,
  PlatformError.PlatformError | WasmLoadError,
  Digest.Digest | FileSystem.FileSystem | Path.Path
>

/** What every verb is built with. */
export interface VerbContext {
  /** How the CLI presents itself: `akuapkg`, or `akua pkg`. */
  readonly name: string
  readonly version: string
  /** The worker and its dependencies; only verbs that run KCL provide it, so the others never load the addon. */
  readonly services: RenderServices
  /** Dependency resolution alone, for verbs that edit the manifest or lockfile. */
  readonly fetchers: FetchServices
}

/** `text` on stdout exactly as given: no newline added. */
export const writeStdout = (text: string) =>
  Effect.gen(function*() {
    const stdio = yield* Stdio.Stdio
    yield* Stream.make(text).pipe(Stream.run(stdio.stdout()), Effect.orDie)
  })
