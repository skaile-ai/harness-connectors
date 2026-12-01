import { assertValidProfileName } from './profiles.js'

export type McpServerArgs = {
  /** Explicit connection profile pinned via `--profile <name>` or `--profile=<name>`. */
  profile?: string
}

/**
 * Parses trusted CLI flags passed to an MCP server process (e.g. from `~/.gemini/config/mcp_config.json`
 * or a plugin's `mcp_config.json`). Supports `--profile <name>` and `--profile=<name>`.
 */
export function parseMcpServerArgs(argv: string[]): McpServerArgs {
  let profile: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg) continue
    if (arg === '--profile') {
      const next = argv[i + 1]
      if (!next) {
        throw new Error('Missing profile name after --profile.')
      }
      profile = assertValidProfileName(next)
      i += 1
    } else if (arg.startsWith('--profile=')) {
      const raw = arg.slice('--profile='.length)
      if (!raw) {
        throw new Error('Missing profile name after --profile=.')
      }
      profile = assertValidProfileName(raw)
    } else {
      throw new Error(`Unknown MCP server option: ${arg}`)
    }
  }
  return profile ? { profile } : {}
}
