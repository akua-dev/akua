---
name: new-package
description: Scaffold a new Akua Package in KCL with akua pkg, typed against a Kubernetes version and any CRDs it uses, optionally wrapping Helm charts, with a clear input contract (sensitive and install-provided inputs). Use when the user wants to start a new Kubernetes package, package an application for Akua, replace a hand-written Helm chart or YAML with typed KCL, or add typed Custom Resources such as cert-manager Certificates or Prometheus ServiceMonitors.
license: Apache-2.0
---

# Scaffold a typed Package

## Steps

1. Scaffold. The Package is typed against Kubernetes 1.35 from the start:

   ```sh
   akua pkg init my-app
   cd my-app
   ```

   For an older cluster, pass the oldest Kubernetes minor you must support:
   `akua pkg init my-app --k8s 1.33`, then `akua pkg lock`.

   The scaffold's `package.k` already shows the input contract: one
   `@ui(sensitive=True)` input rendered into a Secret, and the
   install-provided inputs `namespace`, `release_name` and `primary_url`.

2. Add a CRD dependency for every Custom Resource kind you will emit. Pick
   the source the project publishes:

   ```sh
   akua pkg add cert-manager --url https://github.com/cert-manager/cert-manager/releases/download/v1.16.0/cert-manager.crds.yaml
   akua pkg add prometheus --git https://github.com/prometheus-operator/prometheus-operator --tag v0.80.0 --crds example/prometheus-operator-crd
   ```

   `add` prints the import path of each generated module, for example
   `import crds.cert_manager.cert_manager_io.v1 (Certificate, ...)`.

3. Add Helm charts the Package wraps:

   ```sh
   akua pkg add traefik --oci oci://ghcr.io/traefik/helm/traefik --version 37.1.1
   ```

4. Write `package.k`: a `schema Input` with defaults and `check:` rules,
   `input: Input = ctx.input()`, and `resources = [...]` built from typed
   schemas (`corev1.ConfigMap {...}`, `certmanager.Certificate {...}`) and
   chart calls (`traefik.template(traefik.TemplateOpts {...})`). Prefer
   typed schemas over plain dicts: a dict is not checked.

   - Mark every secret input `@ui(sensitive=True)` and render it into a
     Secret, never into a ConfigMap or an environment literal.
   - Keep only the install-provided inputs the Package uses. Use
     `namespace` and `release_name` for resource namespaces and names, so
     two installs do not collide, and `primary_url` for callback or app
     URL settings. Never hardcode a hostname.

5. Put sample inputs in `inputs.example.yaml`, then check and render:

   ```sh
   akua pkg check
   akua pkg render --inputs inputs.example.yaml
   ```

   `check` is the fast local check: `akua.toml`, `akua.lock`, KCL syntax and
   imports, and the input contract (declared, sensitive and install-provided
   inputs). Confirm the contract it prints is what you intend.

6. Fix every `E_RENDER_KCL` error at the reported `package.k:LINE:COL`.
   Errors such as `Cannot add member 'x' to schema 'Y', did you mean ...`
   name the fix.

7. Commit `akua.toml`, `akua.lock`, `package.k`, `inputs.example.yaml` and
   `.akua/crds/`. Do not commit `deploy/` unless the repository tracks
   rendered output.

## Done when

- `akua pkg check` and `akua pkg lock --check` pass;
- `akua pkg render` writes the expected files under `./deploy`;
- every emitted resource comes from a typed schema or a chart call;
- the input contract from `akua pkg check` lists every secret as sensitive.

To add tests and CI gates next, use the `check-and-test` skill.

## References

- [Typed resources](https://github.com/akua-dev/akua/blob/main/docs/typed-resources.md)
- [Package format](https://github.com/akua-dev/akua/blob/main/docs/package-format.md), including [renderer-provided inputs](https://github.com/akua-dev/akua/blob/main/docs/package-format.md#renderer-provided-inputs)
- [Example: typed CRDs](https://github.com/akua-dev/akua/tree/main/examples/16-typed-crds)
