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
   node ~/.gemini/config/plugins/skaile/dist/cli.cjs bind <profile-name> [dir]
   node ~/.gemini/config/plugins/skaile/dist/cli.cjs unbind [dir]
   node ~/.gemini/config/plugins/skaile/dist/cli.cjs disconnect <profile-name>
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
