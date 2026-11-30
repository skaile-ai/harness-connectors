export const MIN_NODE_VERSION = [20, 3, 0] as const

export function isSupportedNodeVersion(version: string): boolean {
  const parts = version
    .replace(/^v/, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10))
  for (let i = 0; i < MIN_NODE_VERSION.length; i += 1) {
    const actual = parts[i] ?? 0
    const required = MIN_NODE_VERSION[i] ?? 0
    if (actual > required) return true
    if (actual < required) return false
  }
  return true
}

if (!isSupportedNodeVersion(process.version)) {
  process.stderr.write(
    `[skaile] Node.js ${MIN_NODE_VERSION.join('.')} or newer is required (found ${process.version}).\n`,
  )
  process.exit(1)
}
