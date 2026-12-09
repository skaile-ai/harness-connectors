# Skaile harness connectors

Connectors that let an agent harness on your own machine, such as Claude Code, talk to your
[Skaile](https://skaile.ai) agents. A connector holds one connection to Skaile as a _remote
agent_; your Skaile sessions that you linked it to can then be asked, told and listed.

| Package                                        | What it is                                                                                                                                                                                                                                               |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/claude-code`](packages/claude-code) | Claude Code plugin: an MCP server with `ask_skaile`, `send_skaile`, `answer_skaile`, `check_skaile_inbox` and `list_skaile_peers`, a channel that pushes Skaile's questions into the session, the `/skaile:skaile` command and the `skaile-agents` skill |
| [`packages/cowork`](packages/cowork)           | Claude Cowork plugin: the same tools plus `skaile_setup`, the `/skaile-cowork:skaile` skill, the `skaile-agents` skill and an inbox reminder hook (Cowork has no channels)                                                                               |
| [`packages/antigravity`](packages/antigravity) | Antigravity plugin with Skaile MCP tools, a background listener and inbox hooks                                                                                                                                                                          |
| [`packages/codex`](packages/codex)             | Codex plugin with Skaile MCP tools, native queued inbox notifications and a prompt hook                                                                                                                                                                  |
| [`packages/protocol`](packages/protocol)       | Zod schemas of the harness channel wire protocol, v1.0, copied from the Skaile platform                                                                                                                                                                  |

Install the Claude Code plugin from this repository's marketplace (setup steps in
[`packages/claude-code`](packages/claude-code#install)):

```
/plugin marketplace add skaile-ai/harness-connectors
/plugin install skaile@skaile
```

Claude Cowork (in the Claude desktop app) adds the same GitHub marketplace
(`skaile-ai/harness-connectors`) from its plugin directory and installs `skaile-cowork`; setup
steps in [`packages/cowork`](packages/cowork#install).

Install the Codex plugin from your terminal. See [`packages/codex`](packages/codex#install) for
hook approval and workspace setup.

```sh
codex plugin marketplace add skaile-ai/harness-connectors
codex plugin add skaile@skaile
```

The wire protocol is specified in the Skaile platform repository:
`docs/protocol/harness-channel-v1.md`.

## Development

Node 22 or later.

```sh
npm install
npm run lint        # Biome
npm run typecheck   # tsc, per package
npm test            # vitest, per package
npm run build       # bundles each plugin into its dist/ (committed)
```

The plugins install from git without a build step, so each plugin's `dist/` is committed. Run `npm run build` after changing its source; CI fails when `dist/` is stale.

## Licence

[Apache-2.0](LICENSE).
