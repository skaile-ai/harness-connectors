// Check Node before loading the MCP server bundle.
import './node-version.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { startCodexPlugin } from './plugin.js'
import { queueWake } from './queue.js'

const log = (message: string) => process.stderr.write(`[skaile] ${message}\n`)

async function main(): Promise<void> {
  const plugin = await startCodexPlugin({ transport: new StdioServerTransport(), queue: queueWake, log })
  const shutdown = () => void plugin.shutdown().finally(() => process.exit(0))
  process.stdin.once('close', shutdown)
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

main().catch((error: unknown) => {
  log(`failed to start: ${(error as Error).message}`)
  process.exitCode = 1
})
