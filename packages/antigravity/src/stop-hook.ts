import { readFileSync } from 'node:fs'
import { hookOwners, readInboxState } from '@skaile/harness-core'
import { evaluateStop, type StopInput } from './hook-logic.js'

/**
 * Antigravity Stop hook: if unanswered Skaile questions are waiting when the turn completes
 * normally, asks the agent to continue once and answer them. Never loops (`continuationActive`).
 */
try {
  const raw = readFileSync(0, 'utf8').trim()
  const input = (raw ? JSON.parse(raw) : {}) as StopInput
  const state = hookOwners()
    .map((owner) => readInboxState(owner))
    .find((found) => found !== null)
  const output = evaluateStop(input, state ?? null)
  process.stdout.write(`${JSON.stringify(output)}\n`)
} catch {
  process.stdout.write('{}\n')
}
process.exitCode = 0
