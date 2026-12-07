import type { ToolDefinition, ToolResult } from '@skaile/harness-core'
import { HARNESS_KIND } from './version.js'

export const SETUP_TOOL_NAME = 'skaile_setup'

export const SETUP_TOOL_DEFINITION: ToolDefinition = {
  name: SETUP_TOOL_NAME,
  description:
    'The terminal commands that connect Claude Cowork to Skaile (store a remote-agent token and bind a folder) or disconnect it, with this plugin’s real path filled in. Show them to the user: the user runs them in a terminal on this computer. Never asks for, takes or stores a token.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
}

/**
 * The connect and disconnect instructions. Cowork plugins live in a folder the user never sees and
 * Cowork does not run `!` lines in commands, so the MCP server, which knows where it runs from,
 * prints the commands. It only prints: storing or removing a token stays terminal-only, so a
 * prompt-injected model cannot swap or drop it.
 */
export function setupInstructions(options: {
  cliPath: string
  dirs: string[]
  boundProfile: string | null
}): ToolResult {
  const cli = `node "${options.cliPath}"`
  const workspace = options.dirs[0] ?? '<folder>'
  const lines = [
    options.boundProfile
      ? `This Cowork task is bound to the Skaile profile "${options.boundProfile}".`
      : 'This Cowork task is not bound to a Skaile profile yet, so it does not connect (fail-closed).',
    `Folders this task resolves its binding from, in order: ${options.dirs.join(', ')}.`,
    '',
    'To connect, the user does this in a terminal on this computer (not in Cowork), and pastes the token when asked (the input is hidden):',
    '',
    `  ${cli} connect <name> --no-bind`,
    `  ${cli} bind <name> "${workspace}" --harness ${HARNESS_KIND}`,
    '',
    `<name> is any profile name, for example "cowork". The token comes from Skaile: create a remote agent, copy its skr_ token and link it to the sessions it may talk to. Binding the home folder (~) instead uses that profile for every Cowork task. Then the user runs /skaile-cowork:skaile reconnect here.`,
    '',
    'To disconnect, in a terminal:',
    '',
    `  ${cli} disconnect <name>`,
    '',
    `Other commands: ${cli} list, and ${cli} unbind <dir> --harness ${HARNESS_KIND}.`,
    'Show the user these commands exactly. Never ask the user to paste a token into this conversation.',
  ]
  return { content: [{ type: 'text', text: lines.join('\n') }] }
}
