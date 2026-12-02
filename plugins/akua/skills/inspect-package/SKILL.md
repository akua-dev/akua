---
name: inspect-package
description: Audit an Akua Package or a Helm chart before using it - its input schema, dependencies and their digests, signatures, and what it renders with sample inputs. Use when evaluating a third-party Package, reviewing a dependency upgrade, checking whether a dependency is signed, or looking at what a chart from Artifact Hub, GHCR or another registry would deploy.
license: Apache-2.0
---

# Inspect a Package before using it

Rendering is sandboxed, so it is safe to render an untrusted Package to see
what it produces. Applying the output is not automatically safe: review it.

## Steps

1. Get the Package:
   - published: `akua pkg inspect --oci oci://REGISTRY/REPO --tag TAG`
     prints its metadata and input schema without unpacking it;
     `akua pkg pull --ref oci://REGISTRY/REPO --tag TAG --out ./pkg`
     downloads it;
   - packed tarball: `akua pkg inspect --tarball PKG.tar.gz`;
   - a local Package directory: go to step 2 (`inspect` reads only
     `--tarball` and `--oci`);
   - a chart: create a scratch Package (`akua pkg init scratch`) and
     `akua pkg add` the chart.

2. Read the input contract: `check` lists the declared inputs, the
   sensitive ones and the install-provided ones; `export` prints the full
   schema:

   ```sh
   akua pkg check --workspace ./pkg
   akua pkg export --package ./pkg/package.k
   ```

3. List dependencies, their sources and digests, and whether they are
   signed:

   ```sh
   akua pkg tree --workspace ./pkg
   akua pkg verify --workspace ./pkg
   ```

   `verify` warns about unsigned dependencies, or fails on them when the
   Package configures a cosign key.

4. Render with sample inputs:

   ```sh
   akua pkg render --package ./pkg/package.k --inputs sample.yaml --stdout
   ```

   Add `--offline` once dependencies are cached, and `--strict` to refuse
   charts referenced by raw path.

5. Review the output for privileged containers, host mounts, RBAC
   (especially `ClusterRole` and `*` verbs), webhooks, CRDs and Helm hook
   resources (`helm.sh/hook` annotations).

## Report

Summarize: inputs, dependencies with source, digest and signature status,
the kinds and counts rendered, and every finding from step 5.

## References

- [Security model](https://github.com/akua-dev/akua/blob/main/docs/security-model.md): what the sandbox
  does and does not protect
- [`akua.toml` and `akua.lock`](https://github.com/akua-dev/akua/blob/main/docs/lockfile-format.md)
