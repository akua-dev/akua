# akua plugin

Lets your coding agent deploy and run your software on Akua and author
Packages for it. It adds:

- the `akua` skill: the agent installs or updates the `akua` CLI, follows
  Akua's maintained [agent setup instructions](https://docs.akua.dev/agent-setup/prompt),
  looks things up with `akua docs search` and `akua commands`, and asks you
  before anything that costs money or changes something;
- the Package skills for `akua pkg`:

  | Skill                                        | What it does                                                           |
  | -------------------------------------------- | ---------------------------------------------------------------------- |
  | [new-package](skills/new-package/)           | Scaffold a Package typed against Kubernetes and CRDs                   |
  | [check-and-test](skills/check-and-test/)     | Run the fast check with its input contract, tests and golden snapshots |
  | [inspect-package](skills/inspect-package/)   | Audit a Package or chart before using it                               |
  | [diff-gate](skills/diff-gate/)               | Show and gate what a change does to the rendered output                |
  | [publish-signed](skills/publish-signed/)     | Publish a cosign-signed, attested Package                              |
  | [migrate-helmfile](skills/migrate-helmfile/) | Turn a `helmfile.yaml` into a Package                                  |

- the Akua MCP server, `https://mcp.akua.dev`: `search` and the docs tools work
  without signing in, and `execute` asks you to sign in on first use.

The skills use the [akua CLI](../../packages/cli/#install).

## Install

See [plugin installation](../README.md#install).

The plugin is an [Agent Plugins](https://agent-plugins.org/specification)
package (`plugin.json`, `mcp.json`, `skills/`), which Codex reads. Claude Code
reads the same `plugin.json` and `skills/`, and takes the MCP server from
`.mcp.json`, because it does not read `mcp.json`.

## Writing a skill

See [docs/agent-usage.md](../../docs/agent-usage.md#writing-a-skill).
