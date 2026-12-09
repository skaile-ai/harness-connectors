// SPDX-License-Identifier: Apache-2.0
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { clientLabelFor, type ResolvedProfile, type ResolveIntent, SkaileClient } from './client.js'
import { loadConfig } from './config.js'
import { Inbox, type InboxEntry } from './inbox.js'
import { clearInboxState, writeInboxState } from './inbox-state.js'
import { ProfileSelector } from './profile-selector.js'
import { assertValidProfileName, readProfileApiUrl } from './profiles.js'
import { createMcpServer, type ExtraToolHandler, PeerNames, pushToChannel, type ToolCallInterceptor } from './server.js'
import { createTokenStore, type TokenStore } from './token-store.js'
import type { ToolDefinition } from './tools.js'

export type PluginOptions = {
  env: NodeJS.ProcessEnv
  savedApiUrl?: string | null
  /**
   * Direct token store (used in tests). When omitted, the plugin resolves the active connection
   * profile dynamically: `--profile`, then a `SKAILE_PROFILE` pin the folder allows, then the
   * folder's pool or binding in `~/.config/skaile/bindings.json` (fail-closed).
   */
  tokens?: TokenStore
  /** Override home directory for profile/binding resolution (used in tests). */
  home?: string
  /** Optional explicit profile pinned via a trusted `--profile <name>` MCP server flag. */
  profileOverride?: string
  /** Picks and claims the profile; replaced in tests (distinct claim pids in one process). */
  profileSelector?: ProfileSelector
  /** The token store of a profile; replaced in tests. Defaults to the OS keychain or the 0600 file. */
  tokenStoreFor?: (profile: string) => TokenStore
  /** Optional custom profile resolver (overrides default binding resolution). */
  resolveProfile?: (intent: ResolveIntent) => Promise<ResolvedProfile | null>
  /** Harness identifier sent in `hello.harnessKind` (default: `'claude-code'`). */
  harnessKind?: string
  /** Display name for `clientLabel` (default: `'Claude Code'`). */
  harnessName?: string
  /** Client version sent in `hello.clientVersion` and MCP server info. */
  clientVersion?: string
  /** Whether to advertise Claude Code's experimental `claude/channel` capability (default: true). */
  enableClaudeChannel?: boolean
  /** Custom MCP server instructions (defaults to Claude Code's SERVER_INSTRUCTIONS). */
  instructions?: string
  /** Optional harness-specific extra MCP tools. */
  extraTools?: ToolDefinition[]
  /** Optionally handles or rejects a call using harness-provided MCP request metadata. */
  interceptToolCall?: ToolCallInterceptor
  /** Handler for `extraTools`. */
  onExtraToolCall?: ExtraToolHandler
  /** Called whenever a new inbound Skaile question or message is ready for delivery. */
  onInboxEntry?: (entry: InboxEntry, inbox: Inbox) => void
  /** The MCP channel to the harness (stdio in production). */
  transport: Transport
  /** The parent harness process that started this server; the hook finds the state file by it. */
  owner: number
  /** Disable the parent-PID inbox state file when hooks read the inbox through MCP. */
  persistInboxState?: boolean
  cwd: string
  log: (message: string) => void
}

export type Plugin = {
  client: SkaileClient | null
  server: Server
  /** Closes the Skaile connection, the inbox and the MCP server. */
  shutdown: () => Promise<void>
}

/**
 * Wires the plugin's MCP server: the Skaile client, the inbox and the tools. It does not connect:
 * the first Skaile tool call does, so a session that never uses Skaile never displaces the
 * connection of one that does.
 */
export async function startPlugin(options: PluginOptions): Promise<Plugin> {
  const { log, owner } = options
  const harnessName = options.harnessName ?? 'Claude Code'
  const enableClaudeChannel = options.enableClaudeChannel ?? true
  const profileOverride =
    options.profileOverride !== undefined ? assertValidProfileName(options.profileOverride) : undefined
  let client: SkaileClient | null = null
  let selector: ProfileSelector | null = null
  let configError = ''
  const names = new PeerNames(() => client)
  const mcp: { server?: ReturnType<typeof createMcpServer> } = {}
  const inbox = new Inbox({
    resolveName: (sessionId) => names.lookup(sessionId),
    deliver: (entry) => {
      if (mcp.server && enableClaudeChannel) {
        pushToChannel(mcp.server, entry, log)
      }
      options.onInboxEntry?.(entry, inbox)
    },
    onChange:
      options.persistInboxState === false
        ? undefined
        : (counts) => writeInboxState(counts, owner, undefined, process.pid, profileOverride),
    log,
  })
  try {
    if (options.tokens && !options.resolveProfile) {
      client = new SkaileClient({
        config: loadConfig(options.env, options.savedApiUrl ?? null),
        tokens: options.tokens,
        harnessKind: options.harnessKind,
        clientVersion: options.clientVersion,
        log,
        onInbound: (event) => inbox.accept(event),
        clientLabel: clientLabelFor(options.cwd, owner, harnessName, options.tokens.profile),
      })
    } else {
      // The claim holds the MCP server's own pid: it lives exactly as long as this connection.
      const profiles =
        options.profileSelector ??
        new ProfileSelector({
          cwd: options.cwd,
          home: options.home,
          env: options.env,
          profileOverride,
          harnessKind: options.harnessKind,
          pid: process.pid,
          ppid: owner,
        })
      selector = options.resolveProfile ? null : profiles
      const resolveProfile =
        options.resolveProfile ??
        (async (intent: ResolveIntent): Promise<ResolvedProfile | null> => {
          const active = await profiles.select(intent)
          if (!active) {
            return null
          }
          const savedUrl =
            options.savedApiUrl !== undefined
              ? options.savedApiUrl
              : await readProfileApiUrl(active.profile, options.home)
          return {
            profile: active.profile,
            config: loadConfig(options.env, savedUrl),
            tokens:
              options.tokenStoreFor?.(active.profile) ??
              createTokenStore({ profile: active.profile, home: options.home }),
            clientLabel: clientLabelFor(options.cwd, owner, harnessName, active.profile),
            ...(active.pool ? { onInUse: () => profiles.onInUse(active.profile), takeover: active.takeover } : {}),
          }
        })
      client = new SkaileClient({
        resolveProfile,
        harnessKind: options.harnessKind,
        clientVersion: options.clientVersion,
        log,
        onInbound: (event) => inbox.accept(event),
        clientLabel: clientLabelFor(options.cwd, owner, harnessName),
      })
    }
  } catch (error) {
    // Serve the tools anyway, so the model can tell the user what is wrong.
    configError = (error as Error).message
    log(configError)
  }

  const server = createMcpServer({
    client,
    configError,
    inbox,
    clientVersion: options.clientVersion,
    enableClaudeChannel,
    instructions: options.instructions,
    extraTools: options.extraTools,
    interceptToolCall: options.interceptToolCall,
    onExtraToolCall: options.onExtraToolCall,
  })
  mcp.server = server
  await server.connect(options.transport)

  return {
    client,
    server,
    shutdown: async () => {
      client?.close()
      selector?.release()
      inbox.dispose()
      try {
        if (options.persistInboxState !== false) {
          clearInboxState(owner, undefined, process.pid, profileOverride)
        }
      } catch {
        // Best effort: the hook ignores a file whose process is gone.
      }
      await server.close()
    },
  }
}
