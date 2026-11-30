import { HARNESS_CHANNEL_PROTOCOL_VERSION, type HarnessChannelErrorCode } from '@skaile/harness-protocol'

/** Server codes plus the ones this client raises itself. */
export type SkaileErrorCode =
  | HarnessChannelErrorCode
  | 'not_connected'
  | 'not_bound'
  | 'no_token'
  | 'replaced'
  | 'unknown_peer'
  | 'ambiguous_peer'
  | 'invalid_argument'

/** An error the tools hand to the model as a clear sentence. `code` is what callers branch on. */
export class SkaileError extends Error {
  constructor(
    readonly code: SkaileErrorCode,
    message?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message ?? describeError(code, undefined, retryAfterMs))
    this.name = 'SkaileError'
  }
}

/** The sentence the model sees for a code. `detail` is the server's own message, when one came. */
export function describeError(code: SkaileErrorCode, detail?: string, retryAfterMs?: number): string {
  switch (code) {
    case 'not_linked':
      return 'not_linked: this agent is not linked to that Skaile session, or the link was removed. Call list_skaile_peers for the sessions it can reach; the owner links more in Skaile.'
    case 'peer_offline':
      return 'peer_offline: the Skaile session cannot take a message right now (it is closed, or the connection dropped while waiting). Try again later.'
    case 'revoked':
      return 'revoked: this agent was revoked in Skaile, so the connection is closed. The user needs a new remote-agent token from Skaile; /skaile:skaile connect shows how to store it.'
    case 'unsupported_version':
      return `unsupported_version: Skaile does not accept this plugin’s protocol version (${HARNESS_CHANNEL_PROTOCOL_VERSION}). The user needs to update the Skaile Claude Code plugin.`
    case 'unauthorized':
      return 'unauthorized: Skaile refused the token (it was rotated, or its owner lost access to the agent). The user stores a current token (/skaile:skaile connect shows how), or runs /skaile:skaile reconnect to try this one again.'
    case 'replaced':
      return 'replaced: another Claude Code session took over this agent’s Skaile connection (an agent has one live connection, and /skaile:skaile reconnect takes it over). Run /skaile:skaile reconnect in this session to take it back.'
    case 'in_use':
      return `in_use: ${detail ?? 'another session holds this agent’s Skaile connection.'} This session did not take it over. Tell the user; do not reconnect on your own. If this session should have it, the user runs /skaile:skaile reconnect here (the other session then stops getting Skaile messages).`
    case 'not_bound':
      return detail
        ? `not_bound: ${detail}`
        : 'not_bound: this workspace is not bound to a Skaile connection profile. Run /skaile:skaile connect to get the terminal command (`connect <name>` to store a token and bind this folder, or `bind <name>` / `bind default` to attach an existing profile).'
    case 'no_token':
      return detail
        ? `not_connected: ${detail}`
        : 'not_connected: no Skaile token is stored. The user runs /skaile:skaile connect, which shows the terminal command that stores a token.'
    case 'not_connected':
      return `not_connected: not connected to Skaile${detail ? ` (${detail})` : ''}. It keeps retrying; /skaile:skaile status shows the state.`
    case 'rate_limited':
      return retryAfterMs !== undefined
        ? `rate_limited: too many messages; try again in ${Math.ceil(retryAfterMs / 1000)} s.`
        : 'rate_limited: too many messages into that session with no reply from a person there. Wait until a person replies in it.'
    case 'timeout':
      return 'timeout: the Skaile session did not answer in time, and the question is closed. Ask again or send a follow-up later.'
    case 'invalid_frame':
    case 'payload_too_large':
    case 'unknown_peer':
    case 'ambiguous_peer':
    case 'invalid_argument':
      return `${code}: ${detail ?? 'the request was refused'}`
  }
}
