# Agent plugin

| Plugin        | What your coding agent gets                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [akua](akua/) | Deploy and run your software on Akua through the `akua` CLI, author Packages with `akua pkg` (create, check and test, inspect, diff, publish signed, migrate a Helmfile), and the Akua MCP server |

The plugin is an [Agent Plugins](https://agent-plugins.org/specification)
package. This repository is also a plugin marketplace named `akua` for
Claude Code (`.claude-plugin/marketplace.json`) and Codex
(`.agents/plugins/marketplace.json`).

## Install

Claude Code:

```sh
claude plugin marketplace add akua-dev/akua
claude plugin install akua@akua
```

Codex:

```sh
codex plugin marketplace add akua-dev/akua
codex plugin add akua@akua
```

Start a new session afterwards. To update, run
`claude plugin marketplace update akua`, then `claude plugin update akua@akua`;
or `codex plugin marketplace upgrade akua`.

Other agents: use the [open skills installer](https://github.com/vercel-labs/skills)
to pick skills and your agent, or copy the directories from `akua/skills/` into
your agent's skills directory:

```sh
bunx skills add akua-dev/akua
```

The skills run the [akua CLI](../packages/cli/#install); the Package skills
also work with the standalone [akuapkg binary](../packages/akuapkg/#install),
which takes the same commands as `akua pkg`, except that its `publish`
always needs `--ref`.

Part of [Akua's open-source tools](../README.md).
