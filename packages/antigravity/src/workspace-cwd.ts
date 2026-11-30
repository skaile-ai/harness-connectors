import { execFileSync } from 'node:child_process'
import { readlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { canonicalizeDir } from '@skaile/harness-core'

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

/** Reads another process's working directory (`/proc/<pid>/cwd` on Linux, `lsof` on macOS). */
export function readProcessCwd(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    return null
  }
  try {
    return readlinkSync(`/proc/${pid}/cwd`)
  } catch {
    // Not Linux (or unreadable): try lsof on macOS/BSD.
  }
  try {
    const out = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 1_000,
    })
    for (const line of out.split('\n')) {
      if (line.startsWith('n/')) {
        return line.slice(1).trim() || null
      }
    }
  } catch {
    // lsof unavailable or failed.
  }
  return null
}
