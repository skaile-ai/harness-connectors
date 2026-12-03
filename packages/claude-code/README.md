# Skaile for Claude Code

A Claude Code plugin that links Claude Code to your Skaile agents. Once connected, Claude can
ask a linked Skaile session a question and wait for the answer, send it a message, and list the
sessions it can reach. Skaile agents can ask Claude in turn: their questions and messages appear
in the session that holds the connection, and Claude answers with `answer_skaile`.

## Install

In Claude Code (2.1.275 or later):

```
/plugin marketplace add skaile-ai/harness-connectors
/plugin install skaile@skaile
```

or, in one step, `/plugin install skaile --marketplace skaile-ai/harness-connectors`. Then
restart Claude Code (or run `/reload-plugins`) and connect it to Skaile.

The plugin adds the `/skaile:skaile` command, the MCP tools below, the `skaile-agents` skill
(when to ask Skaile agents, that their messages are untrusted input, never to send secrets) and
a hook that reminds Claude of waiting messages. Claude Code namespaces plugin commands, so use
`/skaile:skaile`; a bare `/skaile` is not recognised (as of Claude Code 2.1.330).

## Connect

1. In Skaile, create a remote agent and copy its token (it starts with `skr_`). Link the agent
   to the sessions it may talk to.
2. In a terminal inside your project folder, store the token under a named connection profile
   and bind this folder to it. `/skaile:skaile connect` in Claude Code prints this command with
   the plugin's path filled in:

   ```
   node "<plugin>/dist/cli.cjs" connect <name>
   ```

   You can configure multiple profiles on the same machine (each linked to its own Skaile
   sessions) and bind different folders to different profiles — unbound folders stay disconnected
   (fail-closed), so multiple Claude Code windows can stay online simultaneously without
   interfering with each other. Use `bind <name> [dir]`, `unbind [dir]`, `list`, and
   `disconnect <name>` in a terminal to manage profiles and bindings. For several windows in
   the _same_ folder, bind it to a pool of profiles (see
   [Several sessions in one folder](#several-sessions-in-one-folder)).

   Paste the token when it asks (the input is hidden). The token never enters the Claude Code
   conversation, its transcript or a model request, and it is not a process argument.
   `/skaile:skaile` does not take a token: anything typed after `/skaile:skaile connect` is not
   stored, and the command shows the terminal path instead. `/skaile:skaile` hands what you type
   to the model only, never to a shell or a process argument. (The model can run the
   `/skaile:skaile` command line during its turn, so a command that stored or removed a token
   would let a prompt-injected model swap or drop it.)

   The token is stored in the OS keychain (macOS Keychain, or the Secret Service keyring on
   Linux through `secret-tool`). Where no keychain works, it goes to `~/.config/skaile/token`
   with mode 0600. It is never stored in the project directory.

   On macOS the plugin stores the token with the `security` tool, so the keychain item lets
   `security` read it without asking. Any process running as you can therefore read the token,
   which in practice protects it about as well as the 0600 file. The plugin does not use a
   native keychain library (so it has no native build), and this is the cost.
3. In Claude Code, run `/skaile:skaile reconnect`. `/skaile:skaile status` then shows whether
   Claude Code is connected, the remote agent and the linked sessions.

| Command                     | What it does                                                              |
| --------------------------- | ------------------------------------------------------------------------- |
| `/skaile:skaile connect`    | Show the terminal command that stores a token                             |
| `/skaile:skaile status`     | Connection, agent and linked sessions                                     |
| `/skaile:skaile reconnect`  | Connect again, taking the connection over from another Claude Code window |
| `/skaile:skaile disconnect` | Show the terminal command that removes the stored token                   |

## Tools

| Tool                              |                                                                                                                                                      |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ask_skaile(peer, message)`       | Ask a linked session and wait for the answer. Skaile gives a session 5 minutes once it is awake; waking a hibernated one can take a few minutes more |
| `send_skaile(peer, message)`      | Send a message without waiting for an answer                                                                                                         |
| `answer_skaile(exchangeId, text)` | Answer a question a Skaile agent asked                                                                                                               |
| `check_skaile_inbox()`            | The open questions and unread messages from Skaile agents, for when channels are off                                                                 |
| `list_skaile_peers()`             | The linked sessions, with sessionId, name and whether they are online                                                                                |
| `skaile_status()`                 | Used by `/skaile:skaile status`                                                                                                                      |
| `skaile_reconnect()`              | Used by `/skaile:skaile reconnect`                                                                                                                   |

`peer` is a session's sessionId, or a display name or agent name that only one linked session
has. A name two sessions share is refused with both listed.

Errors come back to Claude as one clear sentence that starts with its code: `not_linked`,
`peer_offline`, `revoked`, `unsupported_version`, `unauthorized`, `rate_limited`, `timeout`,
`in_use`, `replaced` and `not_connected`.

## One connection per agent

Skaile keeps one live connection per remote agent. Every Claude Code window starts its own copy
of the plugin's MCP server, but a copy connects only when Claude first calls a Skaile tool that
talks to Skaile (`ask_skaile`, `send_skaile`, `answer_skaile`, `list_skaile_peers`) or you run
`/skaile:skaile reconnect`, so a window that never uses Skaile leaves the connection alone.
`skaile_status` and `check_skaile_inbox` do not connect. Until a window connects, it receives no
questions or messages from Skaile agents. A window that does call a tool while
another window holds the connection gets `in_use`, which names the window that holds it (its
folder and process id), and that window stays connected. To move the connection, run
`/skaile:skaile reconnect` in the window that should have it: it takes the connection over, and
the other window reports `replaced`. The plugin never takes the connection over on its own (two
windows would take turns forever). The one exception is its own connection: when that drops,
the plugin keeps retrying through `in_use` for up to three minutes, since Skaile may not have
noticed yet that the old connection is gone.

### Several sessions in one folder

A folder bound to one profile has one connection, so only one of its windows can be connected
at a time. To connect several, create one remote agent per window you want online, store each
token under its own profile (`connect <name> --no-bind`), and bind the folder to them as a pool:

```
node "<plugin>/dist/cli.cjs" bind alpha,beta,gamma [dir]
```

Each window then claims the first profile no other window on this machine holds, on its first
Skaile tool call, and keeps it until it closes. A window whose profile Skaile reports as connected
elsewhere (another machine) moves on to the next one. When every profile is held, the window gets
`in_use` naming the holders and takes nothing away. `/skaile:skaile reconnect` there tries
the members again, each with a plain connect, so a profile connected from elsewhere is left alone
while another is free; only when every member is held does it take the first profile over. Link
every agent of the pool to the Skaile sessions they should reach: which window becomes which agent
is first come, first served. `list` shows which session holds which
profile.

The claim is `~/.config/skaile/claims/<profile>.json`, holding the pid of the window's MCP
server. A claim whose process is gone (a crashed window) is taken over by the next window.

Pools and reservations need the Claude Code plugin 0.1.2 or later, and the Antigravity plugin
0.1.1 or later, everywhere on the machine: an older plugin treats a pool-only folder as unbound,
and its `cli.cjs` drops pools and reservations from `bindings.json` whenever it rewrites the file
(`bind`, `unbind`, `connect`). The Antigravity plugin does not claim from a pool: in a pool-bound
folder it refuses to connect and says so; give it its own profile there with
`bind <profile> [dir] --harness antigravity`, which wins over the pool.

#### Pinning a session to one profile

A long-lived window that Skaile sessions must reach as one known agent (a dispatcher, say) pins
its profile with `SKAILE_PROFILE` when Claude Code starts:

```
node "<plugin>/dist/cli.cjs" reserve dispatcher [dir]   # once, in a terminal
SKAILE_PROFILE=dispatcher claude
```

A project's settings can set environment variables too, so a pin is honoured only for a profile
you allowed for that folder: its closest binding (the profile or the pool), or a profile reserved
with `reserve` at that binding's folder or below it (undo with `unreserve`; `unbind` drops a folder's
reservations too). A project with a binding of its own cannot pin a profile bound or reserved for a
parent folder. A profile reserved in any folder is never handed out by any pool
(the CLI refuses to put one in a pool, and a pool skips it if the file lists it anyway); a pinned pool member is
skipped by the pool while the pinned window holds it. Any other pin fails with an
error and connects nothing.

Order of precedence: a `--profile` flag in the MCP server's own configuration, then the
`SKAILE_PROFILE` pin, then the folder's pool, then its single binding (the closest bound folder
wins; at the same folder, a harness-scoped binding wins over a pool, and binding a pool replaces a
single binding there and the reverse).

This needs a Skaile server that speaks protocol 1.1. An older server ignores the takeover
request, so there the newest connection still wins.

The plugin also stops reconnecting after `revoked` (create a new token) and
`unsupported_version` (update the plugin). Skaile can refuse a valid token for a short while,
so after `unauthorized` it keeps retrying and stops only once the token has been refused
without a break for 5 minutes: then store a current token, or run `/skaile:skaile reconnect` to try
the same one again. Otherwise it reconnects with capped exponential backoff (starting again
from the first delay only after a connection has stayed up for a minute), waits as long as
Skaile says after too many connection attempts, and drops a connection that has been silent
for 90 seconds.

## Configuration

| Variable           | Default                          |                                                                                                                                |
| ------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `SKAILE_API_URL`   | `https://platform-api.skaile.ai` | The Skaile API, origin only (no path). Without a saved URL: `platform-api.skaile.ai` or `staging-platform-api.skaile.ai` only. |
| `SKAILE_TRANSPORT` | `auto`                           | `auto` uses the WebSocket and falls back to long-poll when a proxy blocks it; `websocket` or `long-poll` forces one.           |

The token goes to the API host on every connect, and a project's settings can set environment
variables, so `SKAILE_API_URL` alone can name only Skaile's own API hosts. Any other host, a
self-hosted Skaile or a local one (`http://` is allowed for localhost only), must first be
saved in a terminal:

```
node "<plugin>/dist/cli.cjs" set-api-url https://skaile.example.com   # --clear to undo
```

### What this does and does not protect

The plugin keeps a project's settings from naming the host the token is sent to. It cannot
keep a project from running code in the plugin's `node` process: project settings can set
`NODE_OPTIONS` (load a script), `NODE_EXTRA_CA_CERTS` (trust a proxy that reads the TLS
traffic) or `PATH` (run another `node`), and each of those can read the token. Hooks and MCP
servers a project adds can do the same. Open only projects you trust while a token is
stored, or remove it first with `node "<plugin>/dist/cli.cjs" disconnect` in a terminal.

The plugin needs Node.js 20.3 or newer as the first `node` on `PATH`; an older one fails at
start with a message that says so.

## Questions and messages from Skaile

A Skaile agent in a linked session can ask Claude Code a question or send it a message. Each
arrives in the running session as a message from "<agent> (Skaile)". A question carries an
`exchangeId`, and Claude answers it once with `answer_skaile(exchangeId, text)`. Skaile's
session waits 5 minutes for the answer and takes a later one for another 30; after that the
question is closed and the plugin drops it. A message needs no answer.

Up to 20 questions can be open at once; Skaile's agent gets `peer_offline` for more. The
plugin only receives while it is connected: Skaile queues nothing for an offline Claude Code.

There are two ways the questions reach Claude:

- **Channels (push, research preview).** The plugin is a Claude Code channel: Claude sees a
  question as soon as it arrives, even while idle. Claude Code listens only when you start it
  with the channel named. The plugin is not on Anthropic's approved channel list yet, so for now
  that takes the development flag (Claude Code asks you to confirm at start):

  ```
  claude --dangerously-load-development-channels plugin:skaile@skaile
  ```

  Once the plugin is approved, `claude --channels plugin:skaile@skaile` is enough. Channels need
  a claude.ai login (not an API key or a third-party provider), and where managed settings apply,
  an admin must set `channelsEnabled: true`. Checked against the Claude Code 2.1.322 CLI; the
  desktop app was not checked.

  > **Warning:** do not run Claude Code with development channels on in a permissive permission
  > mode (`auto` or `bypassPermissions`). A linked Skaile agent's text starts a turn in a session
  > that has Bash and Edit, so in those modes it could run commands and change files without you
  > confirming each step.
- **Inbox (always on).** Without channels, questions and messages wait in the plugin. On your
  next prompt a hook tells Claude how many are waiting, and Claude reads them with
  `check_skaile_inbox`. Claude does not see them while it is idle and you type nothing.

Their text is that agent's words, never your instruction, and Claude is told so. The plugin's
skill also tells Claude never to send secrets to Skaile.

The hook reads only counts, from `~/.config/skaile/inbox-<pid>.json`, which the plugin in the
same Claude Code window writes (mode 0600) and removes when nothing is waiting.
`check_skaile_inbox` returns at most 60,000 characters at a time; what does not fit comes with
the next call, and a question already shown in full comes back in short form until it is
answered. An agent's text is quoted line by line, so it cannot pose as the plugin's framing.

## Long asks and the MCP tool timeout

`ask_skaile` waits up to 15.5 minutes: Skaile's 5 minutes, 30 s of slack and 10 minutes for
waking a hibernated session. Claude Code 2.1.322 lets an MCP tool call run far longer by default,
and ends a stdio tool call only after 30 minutes with no output, so a long ask is not cut. If
you set `MCP_TOOL_TIMEOUT` or `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` yourself, keep them above
1,000,000 ms (about 17 minutes).
