// SPDX-License-Identifier: Apache-2.0
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { resolveActiveProfile } from './bindings.js'
import { clientLabelFor, type ResolvedProfile, SkaileClient } from './client.js'
import { loadConfig } from './config.js'
import { Inbox, type InboxEntry } from './inbox.js'
import { clearInboxState, writeInboxState } from './inbox-state.js'
import { assertValidProfileName, readProfileApiUrl } from './profiles.js'
import { createMcpServer, type ExtraToolHandler, PeerNames, pushToChannel } from './server.js'
import { createTokenStore, type TokenStore } from './token-store.js'
import type { ToolDefinition } from './tools.js'

export type PluginOptions = {
  env: NodeJS.ProcessEnv
  savedApiUrl?: string | null
  /**
   * Direct token store (used in tests). When omitted, the plugin resolves the active connection
   * profile dynamically from `SKAILE_PROFILE` or `~/.config/skaile/bindings.json` (fail-closed).
   */
  tokens?: TokenStore
  /** Override home directory for profile/binding resolution (used in tests). */
  home?: string
  /** Optional explicit profile pinned via a trusted `--profile <name>` MCP server flag. */
  profileOverride?: string
  /** Optional custom profile resolver (overrides default binding resolution). */
  resolveProfile?: () => Promise<ResolvedProfile | null>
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
  /** Handler for `extraTools`. */
  onExtraToolCall?: ExtraToolHandler
  /** Called whenever a new inbound Skaile question or message is ready for delivery. */
  onInboxEntry?: (entry: InboxEntry, inbox: Inbox) => void
  /** The MCP channel to the harness (stdio in production). */
  transport: Transport
  /** The parent harness process that started this server; the hook finds the state file by it. */
  owner: number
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
    onChange: (counts) => writeInboxState(counts, owner, undefined, process.pid, profileOverride),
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
      const resolveProfile =
        options.resolveProfile ??
        (async (): Promise<ResolvedProfile | null> => {
          const active = await resolveActiveProfile(options.cwd, options.home, {
            harnessKind: options.harnessKind,
            profileOverride,
          })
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
            tokens: createTokenStore({ profile: active.profile, home: options.home }),
            clientLabel: clientLabelFor(options.cwd, owner, harnessName, active.profile),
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
    onExtraToolCall: options.onExtraToolCall,
  })
  mcp.server = server
  await server.connect(options.transport)

  return {
    client,
    server,
    shutdown: async () => {
      client?.close()
      inbox.dispose()
      try {
        clearInboxState(owner, undefined, process.pid, profileOverride)
      } catch {
        // Best effort: the hook ignores a file whose process is gone.
      }
      await server.close()
    },
  }
}
