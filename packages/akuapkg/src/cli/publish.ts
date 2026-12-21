import { Effect, FileSystem, Option, Redacted } from "effect"
import { osMessage } from "../errors"
import { Command, Flag } from "effect/cli"
import { ExitCode, fail } from "../contract"
import { signDsse, signKeyed, simpleSigningPayload } from "../cosign"
import { type Credentials, OciCredentialOverrides, OciRegistry, parseReference, publishDigests } from "../oci"
import { PublishHost } from "../publish-host"
import { packWorkspace } from "../package-tar"
import type { VerbContext } from "./context"
import { joinPath, readOptional } from "./files"
import { verb } from "./report"
import { emit, universal } from "./universal"
import { cosignPassphrase, dockerReference, provenanceStatement } from "./signing"
import { loadManifest, lockPath, manifestFailure, vendorTrees } from "./workspace"
import { parseLock } from "../lockfile"
import { sensitiveChecks } from "../sensitive-checks"

/** A host's output fields as text labels: `version_id` reads `version id`. */
const labelled = (fields: Readonly<Record<string, string>>) =>
  Object.entries(fields).map(([key, value]) => [key.replaceAll("_", " "), value] as const)

/** `  label  value` lines, the labels padded to one column. */
const rows = (entries: ReadonlyArray<readonly [string, string]>) => {
  const width = Math.max(...entries.map(([label]) => label.length))
  return entries.map(([label, value]) => `  ${label.padEnd(width)}  ${value}`)
}

/**
 * Pack the workspace, push it, and, when akua.toml names a cosign private
 * key, sign it (`.sig`) and attest its SLSA provenance (`.att`).
 */
export const publish = (context: VerbContext) =>
  Command.make(
    "publish",
    {
      ...universal,
      ociRef: Flag.String("ref").pipe(
        Flag.optional,
        Flag.withDescription(
          "Target repository (`oci://<registry>/<repo>`); `akua pkg publish` without it hosts the Package privately in the Workspace"
        )
      ),
      tag: Flag.String("tag").pipe(Flag.optional, Flag.withDescription("Tag; defaults to [package].version")),
      noSign: Flag.Boolean("no-sign").pipe(
        Flag.withDefault(false),
        Flag.withDescription("Skip cosign signing even when a private key is configured")
      ),
      noAttest: Flag.Boolean("no-attest").pipe(
        Flag.withDefault(false),
        Flag.withDescription("Skip the SLSA attestation (it always pairs with signing)")
      ),
      dir: Flag.String("dir").pipe(Flag.withDefault("."), Flag.withDescription("Package directory containing akua.toml"))
    },
    verb(
      "akuapkg.publish",
      "plans",
      Effect.fnUntraced(function*(flags, mode) {
        const fs = yield* FileSystem.FileSystem
        const manifest = yield* loadManifest(flags.dir).pipe(
          Effect.catchTags({
            ManifestMissing: (missing) => Effect.fail(manifestFailure(missing)),
            ManifestInvalid: (invalid) => Effect.fail(manifestFailure(invalid))
          })
        )
        // Refuse before anything is pushed: an install host renders sensitive inputs as placeholders.
        const packagePath = joinPath(flags.dir, "package.k")
        const source = yield* readOptional(packagePath)
        const [first, ...more] = Option.isSome(source) ? sensitiveChecks(source.value) : []
        if (first !== undefined) {
          return yield* fail(
            "E_CHECK_SENSITIVE_INPUT",
            `${packagePath}:${first.line}: ${first.message}${more.length === 0 ? "" : ` (and ${more.length} more)`}`,
            ExitCode.userError,
            packagePath
          )
        }
        const tag = Option.getOrElse(flags.tag, () => manifest.package.version)
        const vendored = yield* vendorTrees(flags.dir, context.fetchers)
        const tarball = yield* packWorkspace(flags.dir, vendored).pipe(
          Effect.mapError((error) => fail("E_IO", osMessage(error), ExitCode.userError))
        )
        const publishFailed = (message: string) => fail("E_PUBLISH_FAILED", message, ExitCode.userError)
        // Without --ref, an embedding host (the hosted `akua` CLI) supplies the destination and its credential.
        const host = Option.isSome(flags.ociRef) ? Option.none() : yield* Effect.serviceOption(PublishHost)
        if (Option.isNone(flags.ociRef) && Option.isNone(host)) {
          return yield* publishFailed("--ref is required; `akua pkg publish` hosts the Package in your Workspace without it.")
        }
        const digests = publishDigests(tarball, context.version)
        const request = {
          name: manifest.package.name,
          version: tag,
          archiveSize: tarball.length,
          layerDigest: digests.layerDigest,
          idempotencyKey: flags.idempotencyKey
        }
        const keyPath = flags.noSign ? undefined : manifest.signing?.cosign_private_key
        if (flags.plan) {
          const destination = Option.isSome(host)
            ? yield* host.value.plan(request)
            : { oci_ref: Option.getOrElse(flags.ociRef, () => ""), tag }
          const planned = {
            plan: true,
            ...destination,
            manifest_digest: digests.manifestDigest,
            layer_digest: digests.layerDigest,
            layer_size: digests.layerSize,
            sign: keyPath !== undefined,
            attest: keyPath !== undefined && !flags.noAttest
          }
          return yield* emit(mode, planned, () =>
            [
              "plan: publish (nothing written)",
              ...rows([
                ...labelled(destination),
                ["manifest", planned.manifest_digest],
                ["layer", `${planned.layer_digest} (${planned.layer_size} bytes)`],
                ["sign", String(planned.sign)],
                ["attest", String(planned.attest)]
              ])
            ].join("\n"))
        }
        const hosted = Option.isSome(host) ? yield* host.value.prepare(request) : undefined
        const reference = Option.getOrElse(flags.ociRef, () => hosted?.reference ?? "")
        // A hosted registry names the version's OCI tag; the version itself stays as written.
        const ociTag = hosted?.tag ?? tag
        if (hosted !== undefined && !hosted.upload) {
          // The destination already holds this version: publishing again only reads its result.
          const published = yield* hosted.complete
          const output = {
            oci_ref: reference,
            tag: ociTag,
            layer_digest: digests.layerDigest,
            layer_size: digests.layerSize,
            ...published
          }
          return yield* emit(mode, output, () =>
            [
              `published: ${output.oci_ref}:${output.tag}`,
              ...rows([
                ["layer", `${output.layer_digest} (${output.layer_size} bytes)`],
                ...labelled(published)
              ])
            ].join("\n"))
        }
        const target = parseReference(reference)
        const overrides = new Map<string, Credentials>(
          hosted === undefined || target === undefined
            ? []
            : [[target.registry, { _tag: "Basic" as const, username: "akua", password: Redacted.value(hosted.password) }]]
        )
        const key = keyPath === undefined
          ? Option.none<string>()
          : Option.some(
            yield* fs.readFileString(joinPath(flags.dir, keyPath)).pipe(
              Effect.mapError((error) =>
                fail(
                  "E_PUBLISH_FAILED",
                  error.message,
                  ExitCode.userError,
                  joinPath(flags.dir, keyPath),
                  "akua.toml [signing].cosign_private_key must resolve to a PEM-encoded PKCS#8 P-256 private key file."
                )
              )
            )
          )
        const passphrase = Option.isSome(key) ? yield* cosignPassphrase : Option.none<Redacted.Redacted<string>>()
        const result = yield* Effect.gen(function*() {
          const registry = yield* OciRegistry
          const pushed = yield* registry.pushPackage({
            reference,
            tag: ociTag,
            tarball,
            akuaVersion: context.version
          }).pipe(Effect.mapError((error) => publishFailed(`upload archive: ${error.message}`)))
          let signatureTag = Option.none<string>()
          let attestationTag = Option.none<string>()
          if (Option.isSome(key)) {
            const payload = simpleSigningPayload(dockerReference(reference), pushed.manifestDigest)
            const signature = yield* signKeyed(key.value, payload, passphrase).pipe(
              Effect.mapError((error) => publishFailed(`cosign: ${error.message}`))
            )
            signatureTag = Option.some(
              yield* registry.pushSignature({
                reference,
                manifestDigest: pushed.manifestDigest,
                payload,
                signatureBase64: signature
              }).pipe(Effect.mapError((error) => publishFailed(error.message)))
            )
            if (!flags.noAttest) {
              const lockText = yield* readOptional(lockPath(flags.dir))
              const lock = Option.isSome(lockText)
                ? Option.some(
                  yield* parseLock(lockText.value, lockPath(flags.dir)).pipe(
                    Effect.mapError((error) =>
                      fail("E_LOCK_PARSE", `failed to parse ${lockPath(flags.dir)}: ${error.message}`, ExitCode.userError)
                    )
                  )
                )
                : Option.none()
              const statement = provenanceStatement({
                reference,
                tag: ociTag,
                manifestDigest: pushed.manifestDigest,
                lock,
                version: context.version
              })
              const envelope = yield* signDsse(key.value, "application/vnd.in-toto+json", statement, passphrase).pipe(
                Effect.mapError((error) => publishFailed(`cosign: ${error.message}`))
              )
              attestationTag = Option.some(
                yield* registry.pushAttestation({
                  reference,
                  manifestDigest: pushed.manifestDigest,
                  envelope
                }).pipe(Effect.mapError((error) => publishFailed(error.message)))
              )
            }
          }
          const published = hosted === undefined ? {} : yield* hosted.complete
          const output = {
            oci_ref: reference,
            tag: ociTag,
            manifest_digest: pushed.manifestDigest,
            layer_digest: pushed.layerDigest,
            layer_size: pushed.layerSize,
            ...Option.match(signatureTag, { onNone: () => ({}), onSome: (value) => ({ signature_tag: value }) }),
            ...Option.match(attestationTag, { onNone: () => ({}), onSome: (value) => ({ attestation_tag: value }) }),
            ...published
          }
          return { output, published, signatureTag, attestationTag }
        }).pipe(Effect.provide(context.fetchers), Effect.provideService(OciCredentialOverrides, overrides))
        const { output, published, signatureTag, attestationTag } = result
        yield* emit(mode, output, () =>
          [
            `published: ${output.oci_ref}:${output.tag}`,
            ...rows([
              ["manifest", output.manifest_digest],
              ["layer", `${output.layer_digest} (${output.layer_size} bytes)`],
              ...Option.match(signatureTag, { onNone: () => [], onSome: (value) => [["signed", value] as const] }),
              ...Option.match(attestationTag, { onNone: () => [], onSome: (value) => [["attested", value] as const] }),
              ...labelled(published)
            ])
          ].join("\n"))
      })
    )
  ).pipe(Command.withDescription(
    "Pack, push, sign and attest the Package in --dir. With akua, omit --ref to publish privately to the Workspace that --workspace (-w), AKUA_WORKSPACE or akua workspaces use selects. Private images guide: https://docs.akua.dev/private-images"
  ))
