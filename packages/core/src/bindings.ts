import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { configDir, realHome } from './paths.js'
import { assertValidProfileName, isValidProfileName } from './profiles.js'
import { writePrivateFile } from './token-store.js'

/**
 * Valid harness kind identifiers for harness-scoped bindings (e.g. `claude-code`, `antigravity`,
 * `codex`). Lowercase alphanumeric with `.`, `_`, `-`, 1 to 64 chars.
 */
export const HARNESS_KIND_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

export function isValidHarnessKind(kind: string): boolean {
  return HARNESS_KIND_PATTERN.test(kind)
}

export function assertValidHarnessKind(raw: string): string {
  const kind = raw.trim()
  if (!isValidHarnessKind(kind)) {
    throw new Error(
      `Invalid harness kind "${raw}". Use 1 to 64 lowercase letters, digits, ".", "_" or "-", starting with a letter or digit.`,
    )
  }
  return kind
}

type BindingsFile = {
  version: 1
  /** Canonical directory path -> profile name (generic fallback for any harness). */
  bindings: Record<string, string>
  /** Canonical directory path -> { harnessKind -> profile name }. */
  harnessBindings?: Record<string, Record<string, string>>
  /**
   * Canonical directory path -> an ordered pool of profiles. Each session in the folder claims the
   * first free one and keeps it (see claims.ts). Replaces a generic single binding at that folder.
   */
  pools?: Record<string, string[]>
  /**
   * Canonical directory path -> profiles a session in the folder may pin with `SKAILE_PROFILE`
   * but that a pool never hands out, so a long-lived role session keeps a predictable agent.
   */
  reserved?: Record<string, string[]>
}

type StoredBindings = {
  bindings: Record<string, string>
  harnessBindings: Record<string, Record<string, string>>
  pools: Record<string, string[]>
  reserved: Record<string, string[]>
}

/** The environment variable that pins a session to one profile its folder allows. */
export const PROFILE_PIN_ENV = 'SKAILE_PROFILE'

export type ActiveProfile = {
  /** The profile to use; for a pool, its first member (the plugin claims the actual one). */
  profile: string
  source: 'override' | 'pin' | 'binding' | 'pool'
  boundDir?: string
  /** Set when matched via a harness-scoped binding. */
  harnessKind?: string
  /** Set when `source` is `pool`: the members, in claim order. */
  pool?: string[]
}

export type BindingMatch = {
  /** The bound profile; for a pool, its first member. */
  profile: string
  boundDir: string
  /** Set when matched via a harness-scoped binding. */
  harnessKind?: string
  /** Set when the folder is bound to a pool. */
  pool?: string[]
}

function bindingsFilePath(home: string): string {
  return join(configDir(home), 'bindings.json')
}

/**
 * Resolves a directory path to its canonical form (following symlinks when the path exists) so
 * bindings match reliably regardless of relative segments, trailing slashes or symlinks (e.g.
 * `/var` vs `/private/var` on macOS).
 */
export function canonicalizeDir(dir: string): string {
  const resolved = resolve(dir)
  try {
    return stripTrailingSep(realpathSync(resolved))
  } catch {
    return stripTrailingSep(resolved)
  }
}

function stripTrailingSep(path: string): string {
  if (path.length > 1 && path.endsWith(sep)) {
    return path.slice(0, -1)
  }
  return path
}

function emptyStored(): StoredBindings {
  return {
    bindings: Object.create(null) as Record<string, string>,
    harnessBindings: Object.create(null) as Record<string, Record<string, string>>,
    pools: Object.create(null) as Record<string, string[]>,
    reserved: Object.create(null) as Record<string, string[]>,
  }
}

/** Valid, de-duplicated profile names from a stored list; null when none is left. */
function readProfileList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) {
    return null
  }
  const names = [...new Set(raw.filter((p): p is string => typeof p === 'string' && isValidProfileName(p)))]
  return names.length > 0 ? names : null
}

function readDirLists(raw: unknown): Record<string, string[]> {
  const out = Object.create(null) as Record<string, string[]>
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return out
  }
  for (const [dir, list] of Object.entries(raw as Record<string, unknown>)) {
    const names = readProfileList(list)
    if (dir.trim() && names) {
      out[stripTrailingSep(dir)] = names
    }
  }
  return out
}

async function readStoredBindings(home: string = realHome()): Promise<StoredBindings> {
  let raw: string
  try {
    raw = await readFile(bindingsFilePath(home), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return emptyStored()
    }
    throw new Error(`Cannot read Skaile bindings (${bindingsFilePath(home)}): ${(error as Error).message}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Skaile bindings file is not valid JSON (${bindingsFilePath(home)}): ${(error as Error).message}`)
  }
  const stored = emptyStored()
  const { bindings, harnessBindings } = stored
  if (!parsed || typeof parsed !== 'object') {
    return stored
  }
  const obj = parsed as Record<string, unknown>
  if (obj.bindings && typeof obj.bindings === 'object' && !Array.isArray(obj.bindings)) {
    for (const [dir, profile] of Object.entries(obj.bindings as Record<string, unknown>)) {
      if (typeof profile === 'string' && isValidProfileName(profile) && dir.trim().length > 0) {
        bindings[stripTrailingSep(dir)] = profile
      }
    }
  }
  if (obj.harnessBindings && typeof obj.harnessBindings === 'object' && !Array.isArray(obj.harnessBindings)) {
    for (const [dir, rawMap] of Object.entries(obj.harnessBindings as Record<string, unknown>)) {
      if (!dir.trim() || !rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
        continue
      }
      const cleanDir = stripTrailingSep(dir)
      const perHarness: Record<string, string> = Object.create(null) as Record<string, string>
      let count = 0
      for (const [kind, profile] of Object.entries(rawMap as Record<string, unknown>)) {
        if (isValidHarnessKind(kind) && typeof profile === 'string' && isValidProfileName(profile)) {
          perHarness[kind] = profile
          count += 1
        }
      }
      if (count > 0) {
        harnessBindings[cleanDir] = perHarness
      }
    }
  }
  stored.pools = readDirLists(obj.pools)
  stored.reserved = readDirLists(obj.reserved)
  return stored
}

async function writeStoredBindings(stored: StoredBindings, home: string): Promise<void> {
  const payload: BindingsFile = {
    version: 1,
    bindings: stored.bindings,
    ...(Object.keys(stored.harnessBindings).length > 0 ? { harnessBindings: stored.harnessBindings } : {}),
    ...(Object.keys(stored.pools).length > 0 ? { pools: stored.pools } : {}),
    ...(Object.keys(stored.reserved).length > 0 ? { reserved: stored.reserved } : {}),
  }
  await writePrivateFile(configDir(home), bindingsFilePath(home), `${JSON.stringify(payload, null, 2)}\n`)
}

export async function readBindings(home: string = realHome()): Promise<Record<string, string>> {
  return (await readStoredBindings(home)).bindings
}

export async function readHarnessBindings(home: string = realHome()): Promise<Record<string, Record<string, string>>> {
  return (await readStoredBindings(home)).harnessBindings
}

function findDirKey<T>(
  map: Record<string, T>,
  canonical: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (Object.hasOwn(map, canonical)) {
    return canonical
  }
  if (platform === 'win32') {
    const lower = canonical.toLowerCase()
    for (const key of Object.keys(map)) {
      if (key.toLowerCase() === lower) {
        return key
      }
    }
  }
  return null
}

export async function bindDirectory(
  dir: string,
  rawProfile: string,
  home: string = realHome(),
  options: { harnessKind?: string } = {},
): Promise<{ dir: string; profile: string; harnessKind?: string }> {
  const profile = assertValidProfileName(rawProfile)
  const harnessKind = options.harnessKind !== undefined ? assertValidHarnessKind(options.harnessKind) : undefined
  const canonical = canonicalizeDir(dir)
  const stored = await readStoredBindings(home)
  if (harnessKind) {
    const key = findDirKey(stored.harnessBindings, canonical) ?? canonical
    const existing = stored.harnessBindings[key] ?? (Object.create(null) as Record<string, string>)
    existing[harnessKind] = profile
    stored.harnessBindings[key] = existing
  } else {
    const key = findDirKey(stored.bindings, canonical) ?? canonical
    stored.bindings[key] = profile
    const poolKey = findDirKey(stored.pools, canonical)
    if (poolKey) {
      delete stored.pools[poolKey]
    }
  }
  await writeStoredBindings(stored, home)
  return harnessKind ? { dir: canonical, profile, harnessKind } : { dir: canonical, profile }
}

/**
 * Binds a folder to an ordered pool of profiles: each session there claims the first free one.
 * It replaces a generic single binding at that folder (a harness-scoped one still wins).
 */
export async function bindPool(
  dir: string,
  rawProfiles: string[],
  home: string = realHome(),
): Promise<{ dir: string; pool: string[] }> {
  const pool = [...new Set(rawProfiles.map((p) => assertValidProfileName(p)))]
  if (pool.length === 0) {
    throw new Error('A pool needs at least one profile.')
  }
  const canonical = canonicalizeDir(dir)
  const stored = await readStoredBindings(home)
  const overlap = pool.filter((p) => reservedAroundPool(canonical, stored).has(p))
  if (overlap.length > 0) {
    throw new Error(
      `${overlap.join(', ')} ${overlap.length === 1 ? 'is' : 'are'} reserved for pins at ${canonical} or a parent; a pool must not hand ${overlap.length === 1 ? 'it' : 'them'} out. Unreserve first, or leave ${overlap.length === 1 ? 'it' : 'them'} out of the pool.`,
    )
  }
  stored.pools[findDirKey(stored.pools, canonical) ?? canonical] = pool
  const key = findDirKey(stored.bindings, canonical)
  if (key) {
    delete stored.bindings[key]
  }
  await writeStoredBindings(stored, home)
  return { dir: canonical, pool }
}

/** Lets sessions in `dir` pin `profile` with `SKAILE_PROFILE`, without a pool handing it out. */
export async function reserveProfile(
  dir: string,
  rawProfile: string,
  home: string = realHome(),
): Promise<{ dir: string; reserved: string[] }> {
  const profile = assertValidProfileName(rawProfile)
  const canonical = canonicalizeDir(dir)
  const stored = await readStoredBindings(home)
  for (const [poolDir, pool] of Object.entries(stored.pools)) {
    if ((isDirMatch(poolDir, canonical) || isDirMatch(canonical, poolDir)) && pool.includes(profile)) {
      throw new Error(
        `"${profile}" is in the pool bound at ${poolDir}; a reserved profile must not be handed out by a pool. Rebind that pool without it first.`,
      )
    }
  }
  const key = findDirKey(stored.reserved, canonical) ?? canonical
  const list = stored.reserved[key] ?? []
  if (!list.includes(profile)) {
    list.push(profile)
  }
  stored.reserved[key] = list
  await writeStoredBindings(stored, home)
  return { dir: canonical, reserved: list }
}

export async function unreserveProfile(
  dir: string,
  rawProfile: string,
  home: string = realHome(),
): Promise<{ dir: string; removed: boolean }> {
  const profile = assertValidProfileName(rawProfile)
  const canonical = canonicalizeDir(dir)
  const stored = await readStoredBindings(home)
  const key = findDirKey(stored.reserved, canonical)
  const list = key ? stored.reserved[key] : undefined
  if (!key || !list?.includes(profile)) {
    return { dir: canonical, removed: false }
  }
  const rest = list.filter((p) => p !== profile)
  if (rest.length > 0) {
    stored.reserved[key] = rest
  } else {
    delete stored.reserved[key]
  }
  await writeStoredBindings(stored, home)
  return { dir: canonical, removed: true }
}

export async function readPools(home: string = realHome()): Promise<Record<string, string[]>> {
  return (await readStoredBindings(home)).pools
}

export async function readReserved(home: string = realHome()): Promise<Record<string, string[]>> {
  return (await readStoredBindings(home)).reserved
}

export async function unbindDirectory(
  dir: string,
  home: string = realHome(),
  options: { harnessKind?: string } = {},
): Promise<{ dir: string; removed: boolean; previousProfile?: string; harnessKind?: string }> {
  const harnessKind = options.harnessKind !== undefined ? assertValidHarnessKind(options.harnessKind) : undefined
  const canonical = canonicalizeDir(dir)
  const stored = await readStoredBindings(home)
  if (harnessKind) {
    const key = findDirKey(stored.harnessBindings, canonical)
    const perHarness = key ? stored.harnessBindings[key] : undefined
    if (!key || !perHarness || !Object.hasOwn(perHarness, harnessKind)) {
      return { dir: canonical, removed: false, harnessKind }
    }
    const previousProfile = perHarness[harnessKind]
    delete perHarness[harnessKind]
    if (Object.keys(perHarness).length === 0) {
      delete stored.harnessBindings[key]
    }
    await writeStoredBindings(stored, home)
    return { dir: canonical, removed: true, previousProfile, harnessKind }
  }
  const key = findDirKey(stored.bindings, canonical)
  const poolKey = findDirKey(stored.pools, canonical)
  const reservedKey = findDirKey(stored.reserved, canonical)
  if (reservedKey) {
    delete stored.reserved[reservedKey]
  }
  if (!key && !poolKey) {
    if (reservedKey) {
      await writeStoredBindings(stored, home)
    }
    return { dir: canonical, removed: false }
  }
  const previousProfile = key ? stored.bindings[key] : stored.pools[poolKey as string]?.join(',')
  if (key) {
    delete stored.bindings[key]
  }
  if (poolKey) {
    delete stored.pools[poolKey]
  }
  await writeStoredBindings(stored, home)
  return { dir: canonical, removed: true, previousProfile }
}

export async function removeBindingsForProfile(rawProfile: string, home: string = realHome()): Promise<string[]> {
  const profile = assertValidProfileName(rawProfile)
  const stored = await readStoredBindings(home)
  const removed: string[] = []
  for (const [dir, boundProfile] of Object.entries(stored.bindings)) {
    if (boundProfile === profile) {
      removed.push(dir)
      delete stored.bindings[dir]
    }
  }
  for (const [dir, perHarness] of Object.entries(stored.harnessBindings)) {
    for (const [kind, boundProfile] of Object.entries(perHarness)) {
      if (boundProfile === profile) {
        removed.push(`${dir} [${kind}]`)
        delete perHarness[kind]
      }
    }
    if (Object.keys(perHarness).length === 0) {
      delete stored.harnessBindings[dir]
    }
  }
  for (const [label, lists] of [
    ['pool', stored.pools],
    ['reserved', stored.reserved],
  ] as const) {
    for (const [dir, list] of Object.entries(lists)) {
      if (list.includes(profile)) {
        removed.push(`${dir} [${label}]`)
        const rest = list.filter((p) => p !== profile)
        if (rest.length > 0) {
          lists[dir] = rest
        } else {
          delete lists[dir]
        }
      }
    }
  }
  if (removed.length > 0) {
    await writeStoredBindings(stored, home)
  }
  return removed
}

function isDirMatch(cwd: string, boundDir: string, platform: NodeJS.Platform = process.platform): boolean {
  const a = platform === 'win32' ? cwd.toLowerCase() : cwd
  const b = platform === 'win32' ? boundDir.toLowerCase() : boundDir
  if (a === b) {
    return true
  }
  if (b === sep) {
    return a.startsWith(sep)
  }
  return a.startsWith(`${b}${sep}`)
}

/**
 * Finds the most specific (longest-prefix) bound ancestor directory for `cwd`, or null if none.
 * When `options.harnessKind` is provided, a harness-specific binding at a directory takes
 * precedence over a generic binding at that same directory; a closer ancestor with a matching
 * binding wins over a farther ancestor.
 */
export async function resolveBinding(
  cwd: string,
  home: string = realHome(),
  options: { harnessKind?: string } = {},
): Promise<BindingMatch | null> {
  const canonical = canonicalizeDir(cwd)
  const harnessKind = options.harnessKind !== undefined ? assertValidHarnessKind(options.harnessKind) : undefined
  return closestBinding(canonical, await readStoredBindings(home), harnessKind)
}

function closestBinding(canonical: string, stored: StoredBindings, harnessKind?: string): BindingMatch | null {
  const candidateDirs = new Set<string>([
    ...Object.keys(stored.bindings),
    ...Object.keys(stored.harnessBindings),
    ...Object.keys(stored.pools),
  ])
  let best: BindingMatch | null = null
  for (const boundDir of candidateDirs) {
    if (!isDirMatch(canonical, boundDir)) {
      continue
    }
    const perHarness = stored.harnessBindings[boundDir]
    let match: BindingMatch | null = null
    if (harnessKind && perHarness && Object.hasOwn(perHarness, harnessKind)) {
      const profile = perHarness[harnessKind]
      if (profile) {
        match = { profile, boundDir, harnessKind }
      }
    } else if (Object.hasOwn(stored.pools, boundDir)) {
      // A reserved profile is for pins only, even when it is also listed in the pool.
      const reserved = reservedAroundPool(boundDir, stored)
      const pool = (stored.pools[boundDir] ?? []).filter((p) => !reserved.has(p))
      match = { profile: pool[0] ?? '', boundDir, pool }
    } else if (Object.hasOwn(stored.bindings, boundDir)) {
      const profile = stored.bindings[boundDir]
      if (profile) {
        match = { profile, boundDir }
      }
    }
    if (
      match &&
      (best === null ||
        match.boundDir.length > best.boundDir.length ||
        (match.boundDir.length === best.boundDir.length && Boolean(match.harnessKind) && !best.harnessKind))
    ) {
      best = match
    }
  }
  return best
}

/**
 * The profiles a session in `cwd` may pin. Only the closest binding counts (its profile, or its
 * pool), plus profiles reserved at that folder or below it: a pin in a project with a narrower
 * binding of its own cannot reach a profile bound or reserved for a parent folder.
 */
export async function pinnableProfiles(
  cwd: string,
  home: string = realHome(),
  options: { harnessKind?: string } = {},
): Promise<Set<string>> {
  const canonical = canonicalizeDir(cwd)
  const stored = await readStoredBindings(home)
  const bound = closestBinding(canonical, stored, options.harnessKind)
  const allowed = new Set<string>(bound ? (bound.pool ?? [bound.profile]) : [])
  const floor = bound ? bound.boundDir.length : 0
  for (const [dir, list] of Object.entries(stored.reserved)) {
    if (isDirMatch(canonical, dir) && dir.length >= floor) {
      for (const profile of list) allowed.add(profile)
    }
  }
  return allowed
}

/**
 * Profiles reserved at a pool's folder, a parent or a subfolder of it: a pool never hands them out,
 * since a session anywhere in the pool's folder could otherwise claim one meant for pins.
 */
function reservedAroundPool(poolDir: string, stored: StoredBindings): Set<string> {
  const out = new Set<string>()
  for (const [dir, list] of Object.entries(stored.reserved)) {
    if (isDirMatch(poolDir, dir) || isDirMatch(dir, poolDir)) {
      for (const profile of list) out.add(profile)
    }
  }
  return out
}

/**
 * Resolves the active Skaile connection profile for a session running in `cwd`. Precedence:
 *
 * 1. `profileOverride`: a trusted `--profile` flag in the MCP server's own configuration.
 * 2. A pin: `SKAILE_PROFILE` in `env`. A project's settings can set environment variables, so a
 *    pin is honoured only for a profile the user already allowed for this folder in
 *    `~/.config/skaile/bindings.json` (bound, in its pool, or reserved); any other pin fails.
 * 3. The folder's binding: a pool (the plugin claims its first free member) or a single profile.
 *
 * Fail-closed: with none of these, no profile is active.
 */
export async function resolveActiveProfile(
  cwd: string,
  home: string = realHome(),
  overrideOrOptions?: string | { profileOverride?: string; harnessKind?: string; env?: NodeJS.ProcessEnv },
): Promise<ActiveProfile | null> {
  const options = typeof overrideOrOptions === 'string' ? { profileOverride: overrideOrOptions } : overrideOrOptions
  const harnessKind = options?.harnessKind

  const trimmed = options?.profileOverride?.trim()
  if (trimmed) {
    return { profile: assertValidProfileName(trimmed), source: 'override' }
  }
  const pin = options?.env?.[PROFILE_PIN_ENV]?.trim()
  if (pin) {
    const profile = assertValidProfileName(pin)
    const allowed = await pinnableProfiles(cwd, home, { harnessKind })
    if (!allowed.has(profile)) {
      throw new Error(
        `${PROFILE_PIN_ENV}=${profile} is not allowed in ${canonicalizeDir(cwd)}: bind, pool or reserve that profile for this folder in a terminal first (cli.cjs reserve ${profile} <dir>).`,
      )
    }
    return { profile, source: 'pin' }
  }
  const bound = await resolveBinding(cwd, home, { harnessKind })
  if (bound?.pool && bound.pool.length === 0) {
    throw new Error(
      `Every profile in the pool bound at ${bound.boundDir} is reserved for pins; none is left to hand out.`,
    )
  }
  if (bound) {
    return {
      profile: bound.profile,
      source: bound.pool ? 'pool' : 'binding',
      boundDir: bound.boundDir,
      ...(bound.harnessKind ? { harnessKind: bound.harnessKind } : {}),
      ...(bound.pool ? { pool: bound.pool } : {}),
    }
  }
  return null
}
