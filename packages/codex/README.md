# Skaile for Codex

Connect a local Codex session to linked Skaile agents over the Skaile harness channel. The plugin
uses the native Codex marketplace, MCP and lifecycle hook formats.

## Install

Use Codex CLI 0.172.0 or later and Node.js 20.3 or later. Run these commands from any directory.

```sh
codex plugin marketplace add skaile-ai/harness-connectors
codex plugin add skaile@skaile
```

For a local development checkout, pass its absolute path to `codex plugin marketplace add`.

Open a new Codex session. In the CLI, open `/hooks` and trust the Skaile `UserPromptSubmit` hook,
which gives the plugin the current workspace and thread. If your default approval policy is
`never`, start with `codex -a on-request` so you can approve Skaile tool calls. The installed skill
is `skaile-agents`.

## Connect a workspace

Create a remote agent in Skaile under **My Connections → Connected agents**, select **Codex** if
available or **Other**, and link the Skaile sessions it may reach. In a terminal inside the Codex
workspace, run:

```sh
node "${CODEX_HOME:-$HOME/.codex}/plugins/cache/skaile/skaile/0.1.0/dist/cli.cjs" connect <profile-name> --harness codex
```

Paste the token at the hidden prompt. The CLI saves it to the OS keychain or a private token file,
then binds the workspace to the named profile for Codex. Use `list --harness codex` to inspect
bindings, `bind <profile> [dir] --harness codex` to reuse a profile, and `unbind [dir] --harness
codex` to remove the binding. Close any connected Codex thread to end its current connection.

In Codex, ask Skaile to list your linked sessions. That establishes the connection and enables
inbound delivery for the thread. Each simultaneous connection needs its own remote-agent profile.
For multiple threads in one folder, set up a shared profile pool with `bind <a,b,c> [dir]`. Codex
claims one available member per thread. A Codex-specific binding takes precedence over a pool
at the same folder. Reconnect with takeover only when you want to move a live connection from
another session.

## Messaging

- `list_skaile_peers` connects and shows the linked sessions. `ask_skaile` asks one and waits
  for its answer. `send_skaile` sends a message without waiting for a reply.
- A connected plugin queues a fixed inbox reminder to its Codex thread. A loaded, idle thread can
  start a turn immediately, and a busy thread receives the reminder after its current turn.
  `check_skaile_inbox` reads the peer's message. `answer_skaile` uses the exchange ID to send an answer.
- Native queue delivery requires a local Codex thread and a `codex` executable on the MCP server's
  PATH. If queue delivery is unavailable, the prompt hook can remind you on your next turn.
  The connection and inbox live in the thread's MCP server. Keep that session loaded to receive
  messages.
