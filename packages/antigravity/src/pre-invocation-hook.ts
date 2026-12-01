import { readFileSync } from 'node:fs'
import { hookOwners, readAllInboxStates } from '@skaile/harness-core'
import { evaluatePreInvocation, type PreInvocationInput } from './hook-logic.js'

/**
 * Antigravity PreInvocation hook: reads JSON payload on stdin and writes JSON on stdout.
 * Never fails the turn on error (fails open with `{}`).
 */
try {
  const raw = readFileSync(0, 'utf8').trim()
  const input = (raw ? JSON.parse(raw) : {}) as PreInvocationInput
  const state = hookOwners()
    .map((owner) => readAllInboxStates(owner))
    .find((found) => found !== null)
  const output = evaluatePreInvocation(input, state ?? null)
  process.stdout.write(`${JSON.stringify(output)}\n`)
} catch {
  process.stdout.write('{}\n')
}
process.exitCode = 0
