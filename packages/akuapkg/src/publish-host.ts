import { Context, type Effect, type Option, type Redacted } from "effect"
import type { CliFailure } from "./contract"

/** The Package version a publish names, as the embedding host receives it. */
export interface PublishRequest {
  readonly name: string
  readonly version: string
  readonly archiveSize: number
  /** `sha256:<hex>` of the packed archive: what the version publishes. */
  readonly layerDigest: string
  /** `--idempotency-key`; without it the host derives one from the request. */
  readonly idempotencyKey: Option.Option<string>
}

/**
 * Optional embedding boundary. The standalone toolchain knows packing, signing and OCI;
 * the embedding CLI owns hosted authentication, Workspace selection and publication.
 */
export class PublishHost extends Context.Service<
  PublishHost,
  {
    /** What `prepare` and `complete` would do, from reads only: no write and no upload. */
    plan(request: PublishRequest): Effect.Effect<Readonly<Record<string, string>>, CliFailure>
    prepare(request: PublishRequest): Effect.Effect<
      {
        readonly reference: string
        /** The OCI tag the version is pushed under; a SemVer `+` is not valid in a tag. */
        readonly tag: string
        readonly password: Redacted.Redacted<string>
        /** False when the destination already holds this version: nothing is uploaded or signed again. */
        readonly upload: boolean
        /** Publishes the uploaded version; its fields join the publish output. */
        readonly complete: Effect.Effect<Readonly<Record<string, string>>, CliFailure>
      },
      CliFailure
    >
  }
>()("akuapkg/PublishHost") {}
