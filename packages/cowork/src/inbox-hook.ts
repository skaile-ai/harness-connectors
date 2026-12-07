import { hookOwners, inboxReminder, readAllInboxStates } from '@skaile/harness-core'

/** How far up the process tree the hook looks for the MCP server's owner. */
export const HOOK_OWNER_DEPTH = 6

/**
 * The plugin's UserPromptSubmit hook: when questions or messages from Skaile are waiting, it
 * prints one line, which Cowork adds to the context of the prompt. Cowork does not document which
 * process starts the hook and which starts the MCP server, so it looks further up the process tree
 * than the Claude Code hook does. It never fails the prompt.
 */
try {
  const state = hookOwners(process.ppid, HOOK_OWNER_DEPTH)
    .map((owner) => readAllInboxStates(owner))
    .find((found) => found !== null)
  const line = inboxReminder(state ?? null)
  if (line) {
    process.stdout.write(`${line}\n`)
  }
} catch {
  // A hook error must never block the user's prompt.
}
process.exitCode = 0
