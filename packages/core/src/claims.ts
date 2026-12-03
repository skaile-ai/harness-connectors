import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { configDir, realHome } from './paths.js'
import { assertValidProfileName } from './profiles.js'

/**
 * Local claims on connection profiles, so the MCP servers of several harness sessions on one
 * machine each take a different profile from a folder's pool and keep it.
 *
 * A claim is `~/.config/skaile/claims/<profile>.json`, holding the pid of the MCP server process
 * that owns it. It is written whole to a temporary file and hard-linked into place, so it appears
 * complete or not at all, and the link fails if a claim exists. A claim whose pid no longer runs is
 * stale (a session that crashed never removed it) and is broken by the next claimant: it is renamed
 * away first, and put back if a live claim was renamed instead. The server's `in_use` stays the
 * authority: a claim only keeps the sessions of this machine from queueing for the same agent.
 *
 * Limits: a pid the OS reused for an unrelated process keeps a stale claim alive until that
 * process exits; a claim that cannot be parsed counts as held for UNREADABLE_GRACE_MS, then as stale;
 * and in a three-way race (a breaker moves a live claim aside while a third claimant links its own
 * into the gap) the first holder is left connected without a claim file. Skaile's `in_use` still
 * keeps the two apart: the next session to want that profile costs one extra hop, nothing more.
 */

export type ClaimRecord = {
  /** The MCP server process that holds the claim. */
  pid: number
  /** Its parent (the harness), for `list`. */
  ppid?: number
  cwd?: string
  claimedAt: string
  /** Set when the file could not be parsed (pid is then 0); with how old the file is. */
  unreadableAgeMs?: number
}

/** An unparseable claim younger than this counts as held: it may be a write in progress elsewhere. */
export const UNREADABLE_GRACE_MS = 5_000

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
    // Corrupt: see claimHolder.
  }
  let ageMs = Number.POSITIVE_INFINITY
  try {
    ageMs = Date.now() - statSync(claimPath(profile, home)).mtimeMs
  } catch {
    // Gone meanwhile.
  }
  return { pid: 0, claimedAt: '', unreadableAgeMs: ageMs }
}

/** Who holds `profile` right now: a live claim of another process, or null when it is free. */
export function claimHolder(profile: string, options: ClaimOptions = {}): ClaimRecord | null {
  const home = options.home ?? realHome()
  const self = options.pid ?? process.pid
  const isAlive = options.isAlive ?? isProcessAlive
  const claim = readClaim(profile, home)
  if (!claim) {
    return null
  }
  if (claim.unreadableAgeMs !== undefined) {
    return claim.unreadableAgeMs < UNREADABLE_GRACE_MS ? claim : null
  }
  if (claim.pid <= 0 || claim.pid === self || !isAlive(claim.pid)) {
    return null
  }
  return claim
}

/** Writes `record` whole to a temporary file next to `path` and returns its name. */
function writeTemp(path: string, record: ClaimRecord): string {
  const temp = `${path}.${record.pid}.${randomUUID()}.tmp`
  writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' })
  return temp
}

/** Links a complete claim into place; false when a claim is already there. */
function linkClaim(path: string, record: ClaimRecord): boolean {
  const temp = writeTemp(path, record)
  try {
    linkSync(temp, path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false
    }
    throw error
  } finally {
    try {
      unlinkSync(temp)
    } catch {
      // Already gone.
    }
  }
}

/**
 * Removes a stale claim without removing a live one written since it was read: the file is
 * renamed away first and, if it turns out to be a live claim, linked back into place.
 */
function breakStale(path: string, options: ClaimOptions): void {
  const aside = `${path}.${randomUUID()}.stale`
  try {
    renameSync(path, aside)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return
    }
    throw error
  }
  try {
    let moved: Partial<ClaimRecord> | null = null
    try {
      moved = JSON.parse(readFileSync(aside, 'utf8')) as Partial<ClaimRecord>
    } catch {
      moved = null
    }
    const isAlive = options.isAlive ?? isProcessAlive
    if (typeof moved?.pid === 'number' && moved.pid > 0 && isAlive(moved.pid)) {
      try {
        linkSync(aside, path)
      } catch {
        // Another claimant got in first; Skaile's in_use separates the two.
      }
    }
  } finally {
    try {
      unlinkSync(aside)
    } catch {
      // Already gone.
    }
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
    if (linkClaim(path, record)) {
      return true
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
      // rename replaces atomically: the claim is never missing or partial.
      renameSync(writeTemp(path, record), path)
      return true
    }
    // Stale: its process is gone. Move it aside and try the exclusive link once more.
    breakStale(path, options)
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
