import { fileURLToPath } from 'node:url'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { canonicalizeDir, readProcessCwd } from '@skaile/harness-core'

export { readProcessCwd }

/**
 * Resolves the workspace directory(ies) for an Antigravity plugin MCP server.
 *
 * Antigravity launches plugin stdio MCP servers with `cwd` set to `PLUGIN_ROOT`
 * (`~/.gemini/config/plugins/<name>`) rather than the user's workspace directory. To bind
 * connections per workspace (fail-closed), we check:
 * 1. MCP `roots/list` when the client advertises `capabilities.roots` (supports multi-root & App/IDE).
 * 2. The parent process's `cwd` (Antigravity CLI's Language Server runs with `cwd` = workspace)
 *    when `process.cwd()` matches `PLUGIN_ROOT`.
 * 3. `process.cwd()` as the final fallback.
 */
export async function resolveWorkspaceDirs(options: {
  server?: Server
  cwd: string
  pluginRoot?: string
  ppid?: number
  readParentCwd?: (ppid: number) => string | null
}): Promise<string[]> {
  const dirs: string[] = []

  // 1. Prefer MCP roots when the client advertises the roots capability.
  if (options.server?.getClientCapabilities()?.roots) {
    try {
      const result = await options.server.listRoots()
      for (const root of result.roots) {
        if (root.uri.startsWith('file://')) {
          try {
            dirs.push(fileURLToPath(root.uri))
          } catch {
            // Skip malformed file:// URI.
          }
        }
      }
      if (dirs.length > 0) {
        return dirs
      }
    } catch {
      // Fall through to parent-process cwd inspection.
    }
  }

  // 2. When spawned inside PLUGIN_ROOT (Antigravity's default for plugin MCP servers),
  // inspect the parent process's working directory (the workspace Antigravity was launched in).
  const canonicalCwd = canonicalizeDir(options.cwd)
  const canonicalPluginRoot = options.pluginRoot ? canonicalizeDir(options.pluginRoot) : null
  if (canonicalPluginRoot && canonicalCwd === canonicalPluginRoot) {
    const ppid = options.ppid ?? process.ppid
    const parentCwd = (options.readParentCwd ?? readProcessCwd)(ppid)
    if (parentCwd && canonicalizeDir(parentCwd) !== canonicalPluginRoot) {
      return [parentCwd]
    }
  }

  return [options.cwd]
}
