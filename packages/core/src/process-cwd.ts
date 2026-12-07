import { execFileSync } from 'node:child_process'
import { readlinkSync } from 'node:fs'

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
