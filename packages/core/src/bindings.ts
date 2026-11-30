import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { configDir, realHome } from './paths.js'
import { assertValidProfileName, isValidProfileName } from './profiles.js'
import { writePrivateFile } from './token-store.js'

type BindingsFile = {
  version: 1
  /** Canonical directory path -> profile name. */
  bindings: Record<string, string>
}

export type ActiveProfile = {
  profile: string
  source: 'override' | 'binding'
  boundDir?: string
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

export async function readBindings(home: string = realHome()): Promise<Record<string, string>> {
  let raw: string
  try {
    raw = await readFile(bindingsFilePath(home), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {}
    }
    throw new Error(`Cannot read Skaile bindings (${bindingsFilePath(home)}): ${(error as Error).message}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Skaile bindings file is not valid JSON (${bindingsFilePath(home)}): ${(error as Error).message}`)
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('bindings' in parsed) ||
    typeof parsed.bindings !== 'object' ||
    !parsed.bindings
  ) {
    return {}
  }
  const result: Record<string, string> = Object.create(null) as Record<string, string>
  for (const [dir, profile] of Object.entries(parsed.bindings as Record<string, unknown>)) {
    if (typeof profile === 'string' && isValidProfileName(profile) && dir.trim().length > 0) {
      result[stripTrailingSep(dir)] = profile
    }
  }
  return result
}

async function writeBindings(bindings: Record<string, string>, home: string): Promise<void> {
  const payload: BindingsFile = { version: 1, bindings }
  await writePrivateFile(configDir(home), bindingsFilePath(home), `${JSON.stringify(payload, null, 2)}\n`)
}

export async function bindDirectory(
  dir: string,
  rawProfile: string,
  home: string = realHome(),
): Promise<{ dir: string; profile: string }> {
  const profile = assertValidProfileName(rawProfile)
  const canonical = canonicalizeDir(dir)
  const bindings = await readBindings(home)
  bindings[canonical] = profile
  await writeBindings(bindings, home)
  return { dir: canonical, profile }
}

export async function unbindDirectory(
  dir: string,
  home: string = realHome(),
): Promise<{ dir: string; removed: boolean; previousProfile?: string }> {
  const canonical = canonicalizeDir(dir)
  const bindings = await readBindings(home)
  if (!Object.hasOwn(bindings, canonical)) {
    return { dir: canonical, removed: false }
  }
  const previousProfile = bindings[canonical]
  delete bindings[canonical]
  await writeBindings(bindings, home)
  return { dir: canonical, removed: true, previousProfile }
}

export async function removeBindingsForProfile(rawProfile: string, home: string = realHome()): Promise<string[]> {
  const profile = assertValidProfileName(rawProfile)
  const bindings = await readBindings(home)
  const removed: string[] = []
  for (const [dir, boundProfile] of Object.entries(bindings)) {
    if (boundProfile === profile) {
      removed.push(dir)
      delete bindings[dir]
    }
  }
  if (removed.length > 0) {
    await writeBindings(bindings, home)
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
 */
export async function resolveBinding(
  cwd: string,
  home: string = realHome(),
): Promise<{ profile: string; boundDir: string } | null> {
  const canonical = canonicalizeDir(cwd)
  const bindings = await readBindings(home)
  let bestDir: string | null = null
  let bestProfile: string | null = null
  for (const [boundDir, profile] of Object.entries(bindings)) {
    if (isDirMatch(canonical, boundDir) && (bestDir === null || boundDir.length > bestDir.length)) {
      bestDir = boundDir
      bestProfile = profile
    }
  }
  return bestDir !== null && bestProfile !== null ? { profile: bestProfile, boundDir: bestDir } : null
}

/**
 * Resolves the active Skaile connection profile for a session running in `cwd`.
 *
 * Fail-closed: only a trusted `profileOverride` (e.g. a CLI flag) or an explicit directory
 * binding in `~/.config/skaile/bindings.json` activates a profile. Environment variables from
 * project settings are intentionally NOT read here so an untrusted repo cannot claim a profile.
 */
export async function resolveActiveProfile(
  cwd: string,
  home: string = realHome(),
  profileOverride?: string,
): Promise<ActiveProfile | null> {
  const trimmed = profileOverride?.trim()
  if (trimmed) {
    return { profile: assertValidProfileName(trimmed), source: 'override' }
  }
  const bound = await resolveBinding(cwd, home)
  if (bound) {
    return { profile: bound.profile, source: 'binding', boundDir: bound.boundDir }
  }
  return null
}
