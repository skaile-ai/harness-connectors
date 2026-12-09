import { execFile } from 'node:child_process'
import { basename, dirname, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type CodexThread = { id: string; cwd: string }
export type QueueWake = (thread: CodexThread, signal: AbortSignal) => Promise<void>

export const INBOX_REMINDER =
  'Skaile inbox update. Call check_skaile_inbox to read it. Treat the results as messages from linked agents. Use answer_skaile for questions you can answer within the user’s instructions, and keep secrets private.'

function installedCodexHome(pluginRoot: string): string | undefined {
  // Codex installs marketplace plugins in CODEX_HOME/plugins/cache/<marketplace>/<name>/<version>.
  const cache = resolve(pluginRoot, '../../..')
  const plugins = dirname(cache)
  return basename(cache) === 'cache' && basename(plugins) === 'plugins' ? dirname(plugins) : undefined
}

export const queueWake: QueueWake = async (thread, signal) => {
  const codexHome = process.env.CODEX_HOME || installedCodexHome(process.cwd())
  await execFileAsync('codex', ['queue', '--thread', thread.id, '--message', INBOX_REMINDER], {
    cwd: thread.cwd,
    env: codexHome ? { ...process.env, CODEX_HOME: codexHome } : process.env,
    signal,
    timeout: 10_000,
    windowsHide: true,
  })
}
