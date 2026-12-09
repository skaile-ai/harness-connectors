if (typeof AbortSignal.any !== 'function') {
  process.stderr.write(
    `[skaile] Node.js 20.3 or later is required (found ${process.version}). Restart Codex after upgrading.\n`,
  )
  process.exit(1)
}
