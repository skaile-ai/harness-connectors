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
}

type StoredBindings = {
  bindings: Record<string, string>
  harnessBindings: Record<string, Record<string, string>>
}

export type ActiveProfile = {
  profile: string
  source: 'override' | 'binding'
  boundDir?: string
  /** Set when matched via a harness-scoped binding. */
  harnessKind?: string
}

export type BindingMatch = {
  profile: string
  boundDir: string
  /** Set when matched via a harness-scoped binding. */
  harnessKind?: string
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

async function readStoredBindings(home: string = realHome()): Promise<StoredBindings> {
  let raw: string
  try {
    raw = await readFile(bindingsFilePath(home), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        bindings: Object.create(null) as Record<string, string>,
        harnessBindings: Object.create(null) as Record<string, Record<string, string>>,
      }
    }
    throw new Error(`Cannot read Skaile bindings (${bindingsFilePath(home)}): ${(error as Error).message}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Skaile bindings file is not valid JSON (${bindingsFilePath(home)}): ${(error as Error).message}`)
  }
  const bindings: Record<string, string> = Object.create(null) as Record<string, string>
  const harnessBindings: Record<string, Record<string, string>> = Object.create(null) as Record<
    string,
    Record<string, string>
  >
  if (!parsed || typeof parsed !== 'object') {
    return { bindings, harnessBindings }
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
  return { bindings, harnessBindings }
}

async function writeStoredBindings(stored: StoredBindings, home: string): Promise<void> {
  const payload: BindingsFile = {
    version: 1,
    bindings: stored.bindings,
    ...(Object.keys(stored.harnessBindings).length > 0 ? { harnessBindings: stored.harnessBindings } : {}),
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
  }
  await writeStoredBindings(stored, home)
  return harnessKind ? { dir: canonical, profile, harnessKind } : { dir: canonical, profile }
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
  if (!key) {
    return { dir: canonical, removed: false }
  }
  const previousProfile = stored.bindings[key]
  delete stored.bindings[key]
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
  const stored = await readStoredBindings(home)
  const candidateDirs = new Set<string>([...Object.keys(stored.bindings), ...Object.keys(stored.harnessBindings)])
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
 * Resolves the active Skaile connection profile for a session running in `cwd`.
 *
 * Fail-closed: only a trusted `profileOverride` (e.g. a `--profile` CLI flag) or an explicit
 * directory binding in `~/.config/skaile/bindings.json` activates a profile. Environment
 * variables from project settings are intentionally NOT read here so an untrusted repo cannot
 * claim a profile.
 */
export async function resolveActiveProfile(
  cwd: string,
  home: string = realHome(),
  overrideOrOptions?: string | { profileOverride?: string; harnessKind?: string },
): Promise<ActiveProfile | null> {
  const profileOverride = typeof overrideOrOptions === 'string' ? overrideOrOptions : overrideOrOptions?.profileOverride
  const harnessKind = typeof overrideOrOptions === 'string' ? undefined : overrideOrOptions?.harnessKind

  const trimmed = profileOverride?.trim()
  if (trimmed) {
    return { profile: assertValidProfileName(trimmed), source: 'override' }
  }
  const bound = await resolveBinding(cwd, home, { harnessKind })
  if (bound) {
    return {
      profile: bound.profile,
      source: 'binding',
      boundDir: bound.boundDir,
      ...(bound.harnessKind ? { harnessKind: bound.harnessKind } : {}),
    }
  }
  return null
}
