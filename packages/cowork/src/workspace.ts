import { fileURLToPath } from 'node:url'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  type ActiveProfile,
  canonicalizeDir,
  readProcessCwd,
  realHome,
  resolveActiveProfile,
} from '@skaile/harness-core'
import { HARNESS_KIND } from './version.js'

/**
 * The folders a Cowork session's MCP server resolves its Skaile binding from, most specific first.
 *
 * Claude Cowork does not document the working directory it starts a plugin's MCP server in, so the
 * plugin does not trust any one source:
 * 1. MCP `roots/list`, when the client advertises roots: the folders the user attached to the task.
 *    When roots exist they are the workspace, and nothing else is tried: an unbound attached folder
 *    stays unbound (fail-closed) instead of falling through to a broader binding.
 * 2. Otherwise the server's own working directory, then its parent's, then the user's home folder,
 *    so `bind <profile> ~ --harness cowork` gives every Cowork task without an attached folder (and
 *    every one under the home folder) that profile.
 */
export async function resolveCoworkDirs(options: {
  server?: Server
  cwd: string
  ppid: number
  home?: string
  readParentCwd?: (ppid: number) => string | null
}): Promise<string[]> {
  if (options.server?.getClientCapabilities()?.roots) {
    try {
      const roots: string[] = []
      for (const root of (await options.server.listRoots()).roots) {
        if (root.uri.startsWith('file://')) {
          try {
            roots.push(fileURLToPath(root.uri))
          } catch {
            // Skip a malformed file:// URI.
          }
        }
      }
      if (roots.length > 0) {
        return dedupe(roots)
      }
    } catch {
      // No usable roots: fall through to the process's folders.
    }
  }
  const parentCwd = (options.readParentCwd ?? readProcessCwd)(options.ppid)
  return dedupe([options.cwd, ...(parentCwd ? [parentCwd] : []), options.home ?? realHome()])
}

function dedupe(dirs: string[]): string[] {
  const seen = new Set<string>()
  return dirs.filter((dir) => {
    const key = canonicalizeDir(dir)
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return true
  })
}

/**
 * The profile bound to the first of `dirs` that has a binding (a `--harness cowork` binding wins
 * over a generic one at the same folder), with that folder. Cowork holds one connection per MCP
 * server and does not claim from a pool: a pool-bound folder fails with a message that says how to
 * give Cowork its own profile there, instead of taking the pool's first member unclaimed and
 * colliding with the Claude Code sessions that share it.
 */
export async function resolveBoundProfile(
  dirs: string[],
  home?: string,
): Promise<{ active: ActiveProfile; dir: string } | null> {
  for (const dir of dirs) {
    const active = await resolveActiveProfile(dir, home, { harnessKind: HARNESS_KIND })
    if (active?.source === 'pool') {
      throw new Error(
        `${active.boundDir} is bound to a pool of Skaile profiles (${active.pool?.join(', ')}), which the Cowork plugin does not support. Give Cowork its own profile there in a terminal: node "<plugin>/dist/cli.cjs" bind <profile> ${active.boundDir} --harness ${HARNESS_KIND}`,
      )
    }
    if (active) {
      return { active, dir }
    }
  }
  return null
}
