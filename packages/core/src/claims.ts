import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { configDir, realHome } from './paths.js'
import { assertValidProfileName } from './profiles.js'

/**
 * Local claims on connection profiles, so the MCP servers of several harness sessions on one
 * machine each take a different profile from a folder's pool and keep it.
 *
 * A claim is `~/.config/skaile/claims/<profile>.json`, created exclusively (`wx`) and holding the
 * pid of the MCP server process that owns it. A claim whose pid no longer runs is stale (a session
 * that crashed never removed it) and is broken by the next claimant. The server's `in_use` stays
 * the authority: a claim only keeps the sessions of this machine from queueing for the same agent.
 *
 * Limits: two claimants that break the same stale claim at the same instant can both believe they
 * hold it (the server then refuses the second with `in_use`, and it moves on), and a pid the OS
 * reused for an unrelated process keeps a stale claim alive until that process exits.
 */

export type ClaimRecord = {
  /** The MCP server process that holds the claim. */
  pid: number
  /** Its parent (the harness), for `list`. */
  ppid?: number
  cwd?: string
  claimedAt: string
}

export type ClaimOptions = {
  home?: string
  /** The claiming MCP server's pid; defaults to this process. */
  pid?: number
  ppid?: number
  cwd?: string
  /** Replaced in tests. */
  isAlive?: (pid: number) => boolean
}

export function claimsDir(home: string = realHome()): string {
  return join(configDir(home), 'claims')
}

function claimPath(profile: string, home: string): string {
  return join(claimsDir(home), `${assertValidProfileName(profile)}.json`)
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: it runs, as another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The claim on `profile`, or null when there is none or it cannot be read. */
export function readClaim(profile: string, home: string = realHome()): ClaimRecord | null {
  let raw: string
  try {
    raw = readFileSync(claimPath(profile, home), 'utf8')
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ClaimRecord>
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid)) {
      return {
        pid: parsed.pid,
        ...(typeof parsed.ppid === 'number' ? { ppid: parsed.ppid } : {}),
        ...(typeof parsed.cwd === 'string' ? { cwd: parsed.cwd } : {}),
        claimedAt: typeof parsed.claimedAt === 'string' ? parsed.claimedAt : '',
      }
    }
  } catch {
    // A half-written or corrupt claim: treated as stale below.
  }
  return { pid: 0, claimedAt: '' }
}

/** Who holds `profile` right now: a live claim of another process, or null when it is free. */
export function claimHolder(profile: string, options: ClaimOptions = {}): ClaimRecord | null {
  const home = options.home ?? realHome()
  const self = options.pid ?? process.pid
  const isAlive = options.isAlive ?? isProcessAlive
  const claim = readClaim(profile, home)
  // pid 0: a corrupt or half-written claim, stale whatever isAlive says.
  if (!claim || claim.pid <= 0 || claim.pid === self || !isAlive(claim.pid)) {
    return null
  }
  return claim
}

function writeClaimFile(path: string, record: ClaimRecord, flag: 'wx' | 'w'): void {
  const fd = openSync(path, flag, 0o600)
  try {
    writeSync(fd, `${JSON.stringify(record)}\n`)
  } finally {
    closeSync(fd)
  }
}

/**
 * Claims `profile` for this process. Returns true when this process holds it afterwards (newly or
 * already), false when another live process does. A stale claim is broken. `force` overwrites a
 * live claim of another process (`/skaile:skaile reconnect`, which takes the connection over).
 */
export function tryClaim(profile: string, options: ClaimOptions & { force?: boolean } = {}): boolean {
  const home = options.home ?? realHome()
  const pid = options.pid ?? process.pid
  const path = claimPath(profile, home)
  mkdirSync(claimsDir(home), { recursive: true, mode: 0o700 })
  const record: ClaimRecord = {
    pid,
    ...(options.ppid !== undefined ? { ppid: options.ppid } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    claimedAt: new Date().toISOString(),
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeClaimFile(path, record, 'wx')
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
    }
    const existing = readClaim(profile, home)
    if (existing?.pid === pid) {
      return true
    }
    const holder = claimHolder(profile, options)
    if (holder && !options.force) {
      return false
    }
    if (options.force) {
      writeClaimFile(path, record, 'w')
      return true
    }
    // Stale: its process is gone. Remove it and try the exclusive create once more.
    try {
      unlinkSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error
      }
    }
  }
  return readClaim(profile, home)?.pid === pid
}

/** Removes this process's claim on `profile`; leaves another process's claim alone. */
export function releaseClaim(profile: string, options: { home?: string; pid?: number } = {}): void {
  const home = options.home ?? realHome()
  const pid = options.pid ?? process.pid
  if (readClaim(profile, home)?.pid !== pid) {
    return
  }
  try {
    unlinkSync(claimPath(profile, home))
  } catch {
    // Already gone.
  }
}
