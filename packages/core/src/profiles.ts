import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeApiUrl, readSavedApiUrl } from './config.js'
import { configDir, realHome } from './paths.js'
import { writePrivateFile } from './token-store.js'

/**
 * Valid profile names: lowercase alphanumeric start, then lowercase letters, digits, dots,
 * underscores or hyphens, 1 to 64 characters. Lowercase-only avoids collisions on
 * case-insensitive filesystems (macOS/Windows) and is safe for file paths and `security -i`.
 */
export const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

export const DEFAULT_PROFILE = 'default'

export type ProfileRecord = {
  /** Optional Skaile API origin override for this profile. */
  apiUrl?: string
  updatedAt: string
}

type ProfilesFile = {
  version: 1
  profiles: Record<string, ProfileRecord>
}

export function isValidProfileName(name: string): boolean {
  return PROFILE_NAME_PATTERN.test(name)
}

export function assertValidProfileName(raw: string): string {
  const name = raw.trim()
  if (!isValidProfileName(name)) {
    throw new Error(
      `Invalid profile name "${raw}". Use 1 to 64 lowercase letters, digits, ".", "_" or "-", starting with a letter or digit.`,
    )
  }
  return name
}

function profilesFilePath(home: string): string {
  return join(configDir(home), 'profiles.json')
}

export async function readProfiles(home: string = realHome()): Promise<Record<string, ProfileRecord>> {
  let raw: string
  try {
    raw = await readFile(profilesFilePath(home), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {}
    }
    throw new Error(`Cannot read Skaile profiles (${profilesFilePath(home)}): ${(error as Error).message}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Skaile profiles file is not valid JSON (${profilesFilePath(home)}): ${(error as Error).message}`)
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('profiles' in parsed) ||
    typeof parsed.profiles !== 'object' ||
    !parsed.profiles
  ) {
    return {}
  }
  const result: Record<string, ProfileRecord> = Object.create(null) as Record<string, ProfileRecord>
  for (const [name, value] of Object.entries(parsed.profiles as Record<string, unknown>)) {
    if (!isValidProfileName(name) || !value || typeof value !== 'object') {
      continue
    }
    const rec = value as Record<string, unknown>
    const entry: ProfileRecord = {
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date(0).toISOString(),
    }
    if (typeof rec.apiUrl === 'string' && rec.apiUrl.trim()) {
      try {
        entry.apiUrl = normalizeApiUrl(rec.apiUrl.trim())
      } catch {
        // Ignore a corrupted per-profile URL so other profiles and recovery commands keep working.
      }
    }
    result[name] = entry
  }
  return result
}

async function writeProfiles(profiles: Record<string, ProfileRecord>, home: string): Promise<void> {
  const payload: ProfilesFile = { version: 1, profiles }
  await writePrivateFile(configDir(home), profilesFilePath(home), `${JSON.stringify(payload, null, 2)}\n`)
}

export async function upsertProfile(
  rawName: string,
  patch: { apiUrl?: string | null } = {},
  home: string = realHome(),
): Promise<ProfileRecord> {
  const name = assertValidProfileName(rawName)
  const profiles = await readProfiles(home)
  const existing = profiles[name]
  const next: ProfileRecord = {
    ...(existing?.apiUrl ? { apiUrl: existing.apiUrl } : {}),
    updatedAt: new Date().toISOString(),
  }
  if (patch.apiUrl === null) {
    delete next.apiUrl
  } else if (patch.apiUrl !== undefined) {
    next.apiUrl = normalizeApiUrl(patch.apiUrl.trim())
  }
  profiles[name] = next
  await writeProfiles(profiles, home)
  return next
}

export async function removeProfile(rawName: string, home: string = realHome()): Promise<boolean> {
  const name = assertValidProfileName(rawName)
  const profiles = await readProfiles(home)
  if (!Object.hasOwn(profiles, name)) {
    return false
  }
  delete profiles[name]
  await writeProfiles(profiles, home)
  return true
}

/**
 * Returns the saved API URL for `profile`, falling back to the global saved API URL if the
 * profile does not set its own.
 */
export async function readProfileApiUrl(rawName: string, home: string = realHome()): Promise<string | null> {
  const name = assertValidProfileName(rawName)
  const profiles = await readProfiles(home)
  const perProfile = profiles[name]?.apiUrl
  if (perProfile) {
    return perProfile
  }
  return readSavedApiUrl(home)
}
