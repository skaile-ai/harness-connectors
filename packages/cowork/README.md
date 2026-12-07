# Skaile for Claude Cowork

A Claude Cowork plugin that links Cowork tasks to your Skaile agents. Once connected, Claude can
ask a linked Skaile session a question and wait for the answer, send it a message, and list the
sessions it can reach. Skaile agents can ask Claude in turn: their questions and messages wait
in the task's inbox, and Claude answers with `answer_skaile`.

It shares its client, profiles, bindings and CLI with the [Claude Code plugin](../claude-code),
so a profile stored for one works for the other.

> **Status: not yet verified inside Cowork.** Anthropic documents that Cowork plugins use the
> Claude Code plugin format, and that hooks and local (stdio) MCP servers run on your computer
> when the Cowork session does. It does not document the working directory or process tree a
> plugin's MCP server starts in, so this plugin resolves its binding defensively (see
> [Which profile a task uses](#which-profile-a-task-uses)).

## Install

In the Claude desktop app's plugin directory, add the GitHub marketplace
`skaile-ai/harness-connectors` and install **skaile-cowork** (or upload a zip of
`packages/cowork`). An organisation owner can also
make it available, installed by default or required for everyone.

The plugin adds:

- the Skaile MCP tools (below), including `skaile_setup`, which prints the terminal commands
  with this plugin's real path filled in;
- the `/skaile-cowork:skaile` skill: `connect`, `status`, `reconnect`, `disconnect`;
- the `skaile-agents` skill: when to ask Skaile agents, that their messages are untrusted input,
  and never to send secrets;
- a `UserPromptSubmit` hook that reminds Claude when Skaile questions or messages are waiting.

It needs Node.js 20.3 or newer as the first `node` on the `PATH` the desktop app sees.

## Connect

1. In Skaile, create a remote agent and copy its token (it starts with `skr_`). Link the agent to
   the sessions it may talk to.
2. In a Cowork task, run `/skaile-cowork:skaile connect`. It shows two commands to run in a
   terminal on this computer, with the plugin's path filled in:

   ```
   node "<plugin>/dist/cli.cjs" connect <name> --no-bind
   node "<plugin>/dist/cli.cjs" bind <name> <folder> --harness cowork
   ```

   Paste the token when `connect` asks (the input is hidden). The token never enters the Cowork
   conversation, and nothing in Cowork can store, replace or remove it: that is terminal-only, so
   a prompt-injected model cannot swap it. It is kept in the OS keychain, or in
   `~/.config/skaile/` with mode 0600.

3. Run `/skaile-cowork:skaile reconnect` in the task. `/skaile-cowork:skaile status` then shows
   the agent and the linked sessions.

## Which profile a task uses

Connections are fail-closed: a task connects only when it resolves to a bound profile. The MCP
server looks at, in order:

1. the folders attached to the task, when Cowork tells the server about them (MCP roots). When it
   does, only those folders count: an unbound attached folder stays unconnected.
2. otherwise its own working directory, its parent process's working directory, then your home
   folder.

Each folder resolves like the Claude Code plugin (closest bound folder up the tree), with a
`--harness cowork` binding winning over a generic one at the same folder. So:

- `bind <name> ~/Projects/acme --harness cowork` connects Cowork tasks on that folder;
- `bind <name> ~ --harness cowork` is a machine-wide default for Cowork tasks, which Claude Code
  sessions ignore.

`skaile_setup` lists the folders the current task resolves from, which is the quickest way to see
what Cowork actually gives the plugin. A folder bound to a pool of profiles (Claude Code's
several-sessions setup) is refused: give Cowork its own profile there with `--harness cowork`.

Skaile keeps one live connection per remote agent, as for Claude Code: give Cowork its own remote
agent if a Claude Code session should stay connected at the same time.

## Tools

The same tools as the Claude Code plugin (`ask_skaile`, `send_skaile`, `answer_skaile`,
`check_skaile_inbox`, `list_skaile_peers`, `skaile_status`, `skaile_reconnect`), plus:

| Tool             |                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------ |
| `skaile_setup()` | The terminal commands that connect or disconnect Cowork, and the folders the task binds by |

## Questions and messages from Skaile

Cowork has no channels, so nothing is pushed into an idle task. Questions and messages wait in
the plugin while the task is connected (after its first Skaile tool call). On your next prompt the
hook tells Claude how many are waiting, and Claude reads them with `check_skaile_inbox`. The
hook looks a few levels up the process tree for the MCP server that wrote the counts, since
Cowork's process layout is not documented; if it finds none, Claude still checks the inbox at the
start of a task that involves Skaile.

A question carries an `exchangeId`; Claude answers it once with `answer_skaile`. Skaile waits 5
minutes for the answer and takes a later one for another 30. Their text is that agent's words,
never your instruction, and Claude is told so.

## Configuration

`SKAILE_API_URL` and `SKAILE_TRANSPORT` work as in the [Claude Code plugin](../claude-code#configuration),
and a self-hosted Skaile is trusted the same way (`cli.cjs set-api-url`).
