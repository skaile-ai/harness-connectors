import { type ActiveProfile, resolveActiveProfile } from '@skaile/harness-core'
import { HARNESS_KIND } from './version.js'

/**
 * The profile bound to the first of `dirs` that has a binding, with that folder. Antigravity holds
 * one connection per MCP server and does not claim from a pool: a pool-bound folder fails with a
 * message that says how to give Antigravity its own profile there, instead of connecting to the
 * pool's first member unclaimed and colliding with the Claude Code sessions that share it.
 */
export async function resolveBoundProfile(
  dirs: string[],
  home?: string,
): Promise<{ active: ActiveProfile; dir: string } | null> {
  for (const dir of dirs) {
    const active = await resolveActiveProfile(dir, home, { harnessKind: HARNESS_KIND })
    if (active?.source === 'pool') {
      throw new Error(
        `${active.boundDir} is bound to a pool of Skaile profiles (${active.pool?.join(', ')}), which the Antigravity plugin does not support. Give Antigravity its own profile there in a terminal: node "<plugin>/dist/cli.cjs" bind <profile> ${active.boundDir} --harness ${HARNESS_KIND}`,
      )
    }
    if (active) {
      return { active, dir }
    }
  }
  return null
}
