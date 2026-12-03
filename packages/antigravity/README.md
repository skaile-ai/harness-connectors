# Skaile for Antigravity

An Antigravity plugin that links Antigravity (CLI, App, and IDE) to your linked Skaile agents over
the Skaile harness channel (`harness-channel-v1`).

## Install

```bash
agy plugin install /path/to/harness-connectors/packages/antigravity
```

## Connect a workspace

Connections are **fail-closed** per directory: each workspace binds to a named Skaile remote-agent
profile so multiple Antigravity and Claude Code sessions can stay online simultaneously without
sharing credentials or colliding.

1. In Skaile (**My Connections > Connected agents**), create a remote agent (harness: **Other** or
   **Antigravity**), copy its `skr_` token, and link it to the sessions it may reach.
2. In a terminal inside your project folder, store the token under a profile name and bind the
   folder:

   ```bash
   node ~/.gemini/config/plugins/skaile/dist/cli.cjs connect <profile-name>
   ```

   Paste the token at the hidden prompt. It is stored in the OS keychain (or mode-`0600` file
   fallback under `~/.config/skaile/profiles/<name>/token`) and never enters chat or process args.
3. Manage profiles and bindings anytime from a terminal:

   ```bash
   node ~/.gemini/config/plugins/skaile/dist/cli.cjs list
   node ~/.gemini/config/plugins/skaile/dist/cli.cjs bind <profile-name> [dir] [--harness antigravity]
   node ~/.gemini/config/plugins/skaile/dist/cli.cjs unbind [dir] [--harness antigravity]
   node ~/.gemini/config/plugins/skaile/dist/cli.cjs disconnect <profile-name>
   ```

## Multiple channels in the same repository

- **Per-harness bindings (e.g. Antigravity + Claude Code + Codex in the same repo):** pass
  `--harness <kind>` when connecting or binding so each harness uses its own Skaile remote agent:

  ```bash
  node ~/.gemini/config/plugins/skaile/dist/cli.cjs connect agy-platform --harness antigravity
  node ~/.gemini/config/plugins/skaile/dist/cli.cjs connect cc-platform --harness claude-code
  ```

- **Profile pools are for Claude Code:** a folder bound to a pool (`bind a,b,c [dir]`) lets each
  Claude Code session claim its own profile. Antigravity does not claim from a pool: in a
  pool-bound folder it refuses to connect and says so. Bind it a profile of its own there with
  `--harness antigravity`, which wins over the pool.

- **Multiple pinned connections for distinct Antigravity agents:** pass `--profile <name>` to
  `dist/mcp-server.cjs` in `~/.gemini/config/mcp_config.json` to expose separate MCP servers (for
  example `skaile_ops` and `skaile_dev`) that individual custom agents can use independently:

  ```json
  {
    "mcpServers": {
      "skaile_ops": {
        "command": "node",
        "args": ["/Users/<you>/.gemini/config/plugins/skaile/dist/mcp-server.cjs", "--profile", "ops"],
        "timeoutSeconds": -1,
        "tools": { "wait_for_skaile_message": { "background": "always" } }
      }
    }
  }
  ```

## Bidirectional messaging

- **Outbound:** `list_skaile_peers`, `ask_skaile`, `send_skaile`, `skaile_status`,
  `skaile_reconnect`.
- **Inbound (reactive wake-up):** `wait_for_skaile_message` is configured with
  `"background": "always"` in `mcp_config.json`. Call it once in a conversation and Antigravity
  reactively wakes up as soon as a linked Skaile agent sends a question or message. Answer
  questions with `answer_skaile(exchangeId, text)`.
- **Inbound (hooks + inbox fallback):** `PreInvocation` injects a one-time system reminder when
  new Skaile messages are waiting, and `Stop` asks the agent to check and answer open Skaile
  questions that arrived mid-turn before going idle.
