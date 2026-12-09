import {
  assertValidHarnessKind,
  bindDirectory,
  bindPool,
  canonicalizeDir,
  PROFILE_PIN_ENV,
  readBindings,
  readHarnessBindings,
  readPools,
  readReserved,
  removeBindingsForProfile,
  reserveProfile,
  resolveActiveProfile,
  unbindDirectory,
  unreserveProfile,
} from './bindings.js'
import { claimHolder } from './claims.js'
import { DEFAULT_API_URL, normalizeApiUrl, readSavedApiUrl, saveApiUrl } from './config.js'
import { assertValidProfileName, DEFAULT_PROFILE, readProfiles, removeProfile, upsertProfile } from './profiles.js'
import { createTokenStore, isValidToken, type TokenStore } from './token-store.js'

/**
 * The plugin's small CLI.
 *
 * - `cli.cjs command` is what `/skaile:skaile` runs, with no arguments: it prints, per subcommand, what
 *   the model should do next. The user's words reach the model in the command's prompt, never a
 *   shell or a process argument, so a token typed after `/skaile:skaile connect` stays out of argv.
 *   `command <subcommand>` gives that one line. It never stores, replaces or removes a token:
 *   the command's `allowed-tools` stay in force for the model's whole turn, so a prompt-injected
 *   model could run it too.
 * - `cli.cjs connect [profile] [--api-url <url>] [--harness <kind>] [--no-bind]` is the terminal
 *   path, and the only way to store a token: it reads the token from stdin (hidden when typed),
 *   stores it under `profile` (default: `default`), and binds the current directory (optionally
 *   scoped to `--harness <kind>`) unless `--no-bind` is given.
 * - `cli.cjs bind <profile> [dir] [--harness <kind>]` binds a workspace directory to a profile;
 *   `bind <a,b,c> [dir]` binds it to a pool, from which each session claims a free profile.
 * - `cli.cjs reserve|unreserve <profile> [dir]` lets sessions in a folder pin a profile with
 *   `SKAILE_PROFILE` without a pool handing it out.
 * - `cli.cjs unbind [dir] [--harness <kind>]` removes a workspace binding.
 * - `cli.cjs list [--harness <kind>]` lists configured profiles and directory bindings.
 * - `cli.cjs disconnect [profile] [--harness <kind>]` removes a profile's token and bindings.
 * - `cli.cjs set-api-url <url>|--clear [--profile <name>]` trusts a Skaile API host other than
 *   skaile.ai (a self-hosted Skaile), globally or for one profile.
 *
 * It never opens a connection to Skaile: an agent has one live connection, and a second one
 * would replace the MCP server's. Status and reconnect go through the MCP server's tools.
 */

export type CliIo = {
  readStdin(): Promise<string>
  /** Reads one line from a terminal without echoing it; null when stdin is not a terminal. */
  readSecretLine?(prompt: string): Promise<string> | null
  write(text: string): void
  /** Default token store (used when `tokenStoreFor` is omitted and profile is `'default'`). */
  tokens?: TokenStore
  /** Returns a TokenStore for a named profile. Defaults to `createTokenStore({ profile, home })`. */
  tokenStoreFor?: (profile: string) => TokenStore
  /** Path of this script, for the terminal command it prints. */
  cliPath: string
  /** Current working directory, for `bind`, `unbind`, `connect` and `list`. */
  cwd?: string
  /** Override home directory (used in tests). */
  home?: string
  /** Environment variables (used in tests). */
  env?: NodeJS.ProcessEnv
  /** Replaced in tests. */
  saveApiUrl?: (url: string | null) => Promise<string | null>
  /** Terminal guidance for harnesses that do not use the Claude Code slash command. */
  terminalHints?: { connect: string; restart: string }
}

const USAGE = `Usage:
  /skaile:skaile connect     show the terminal command that stores a Skaile remote-agent token
  /skaile:skaile status      show whether Claude Code is connected, the agent and the linked sessions
  /skaile:skaile reconnect   reconnect (takes the connection over from another Claude Code session)
  /skaile:skaile disconnect  show the terminal command that removes the stored token`

function storeFor(io: CliIo, profile: string): TokenStore {
  if (io.tokenStoreFor) {
    return io.tokenStoreFor(profile)
  }
  if (io.tokens && profile === DEFAULT_PROFILE) {
    return io.tokens
  }
  return createTokenStore({ profile, home: io.home })
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [mode, ...rest] = argv
  const cwd = io.cwd ?? process.cwd()

  if (mode === 'command') {
    return slashCommand(rest.filter(Boolean), io)
  }

  if (mode === 'connect') {
    return runConnect(rest, cwd, io)
  }

  if (mode === 'bind') {
    return runBind(rest, cwd, io)
  }

  if (mode === 'reserve' || mode === 'unreserve') {
    return runReserve(mode, rest, cwd, io)
  }

  if (mode === 'unbind') {
    return runUnbind(rest, cwd, io)
  }

  if (mode === 'list' || mode === 'profiles') {
    return runList(rest, cwd, io)
  }

  if (mode === 'disconnect') {
    return runDisconnect(rest, cwd, io)
  }

  if (mode === 'set-api-url') {
    return runSetApiUrl(rest, io)
  }

  io.write(
    [
      ...(io.terminalHints ? [] : [USAGE, '']),
      'In a terminal:',
      `  node "${io.cliPath}" connect [profile] [--harness <kind>] [--api-url <url>] [--no-bind]  store a token and bind this folder`,
      `  node "${io.cliPath}" bind <profile> [dir] [--harness <kind>]                             bind a folder to a profile`,
      `  node "${io.cliPath}" bind <a,b,c> [dir]                                                  bind a folder to a pool: each session claims a free profile`,
      `  node "${io.cliPath}" reserve|unreserve <profile> [dir]                                   let sessions there pin a profile with ${PROFILE_PIN_ENV}`,
      `  node "${io.cliPath}" unbind [dir] [--harness <kind>]                                     unbind a folder`,
      `  node "${io.cliPath}" list [--harness <kind>]                                             list profiles and folder bindings`,
      `  node "${io.cliPath}" disconnect [profile] [--harness <kind>]                             remove a profile's token and bindings`,
      `  node "${io.cliPath}" set-api-url <url>|--clear [--profile <name>]                        trust a self-hosted Skaile API`,
      '',
    ].join('\n'),
  )
  return mode === undefined || mode === 'help' || mode === '--help' ? 0 : 1
}

function parseHarnessAndPositionals(
  args: string[],
): { harnessKind?: string; positionals: string[] } | { error: string } {
  let harnessKind: string | undefined
  const positionals: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (!arg) continue
    if (arg === '--harness') {
      const next = args[i + 1]
      if (!next) {
        return { error: 'Missing value after --harness.' }
      }
      harnessKind = next
      i += 1
    } else if (arg.startsWith('--harness=')) {
      harnessKind = arg.slice('--harness='.length)
      if (!harnessKind) {
        return { error: 'Missing value after --harness=.' }
      }
    } else if (arg.startsWith('-')) {
      return { error: `Unknown option: ${arg}` }
    } else {
      positionals.push(arg)
    }
  }
  if (harnessKind !== undefined) {
    try {
      harnessKind = assertValidHarnessKind(harnessKind)
    } catch (error) {
      return { error: (error as Error).message }
    }
  }
  return { ...(harnessKind ? { harnessKind } : {}), positionals }
}

async function runConnect(args: string[], cwd: string, io: CliIo): Promise<number> {
  let profile = DEFAULT_PROFILE
  let apiUrl: string | undefined
  let harnessKind: string | undefined
  let shouldBind = true
  let positionalProfileSet = false

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (!arg) continue
    if (arg === '--no-bind') {
      shouldBind = false
    } else if (arg === '--bind') {
      shouldBind = true
    } else if (arg === '--api-url') {
      const next = args[i + 1]
      if (!next) {
        io.write('Missing value after --api-url.\n')
        return 1
      }
      apiUrl = next
      i += 1
    } else if (arg.startsWith('--api-url=')) {
      apiUrl = arg.slice('--api-url='.length)
      if (!apiUrl) {
        io.write('Missing value after --api-url=.\n')
        return 1
      }
    } else if (arg === '--harness') {
      const next = args[i + 1]
      if (!next) {
        io.write('Missing value after --harness.\n')
        return 1
      }
      harnessKind = next
      i += 1
    } else if (arg.startsWith('--harness=')) {
      harnessKind = arg.slice('--harness='.length)
      if (!harnessKind) {
        io.write('Missing value after --harness=.\n')
        return 1
      }
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length)
      positionalProfileSet = true
    } else if (arg === '--profile') {
      const next = args[i + 1]
      if (!next) {
        io.write('Missing value after --profile.\n')
        return 1
      }
      profile = next
      positionalProfileSet = true
      i += 1
    } else if (arg.startsWith('-')) {
      io.write(`Unknown option: ${arg}\n`)
      return 1
    } else if (!positionalProfileSet) {
      profile = arg
      positionalProfileSet = true
    } else {
      io.write(`Unexpected argument: ${arg}\n`)
      return 1
    }
  }

  try {
    profile = assertValidProfileName(profile)
    if (apiUrl !== undefined) {
      apiUrl = normalizeApiUrl(apiUrl.trim())
    }
    if (harnessKind !== undefined) {
      harnessKind = assertValidHarnessKind(harnessKind)
    }
  } catch (error) {
    io.write(`${(error as Error).message}\n`)
    return 1
  }

  const typed = io.readSecretLine?.(`Paste your Skaile remote-agent token for profile "${profile}" (input hidden): `)
  const token = (typed ? await typed : await io.readStdin()).trim()
  if (!isValidToken(token)) {
    io.write('That is not a Skaile remote-agent token (it starts with skr_). Nothing was stored.\n')
    return 1
  }

  const stored = await storeFor(io, profile).write(token)
  await upsertProfile(profile, apiUrl !== undefined ? { apiUrl } : {}, io.home)
  let bindNote = ''
  if (shouldBind) {
    const bound = await bindDirectory(cwd, profile, io.home, { harnessKind })
    const scope = bound.harnessKind ? ` (harness "${bound.harnessKind}")` : ''
    bindNote = ` Bound ${bound.dir}${scope} to profile "${profile}".`
  }
  io.write(
    `Stored the Skaile token for profile "${profile}" in ${stored.detail}.${bindNote} ${io.terminalHints?.connect ?? 'In Claude Code, run /skaile:skaile reconnect to connect.'}\n`,
  )
  return 0
}

async function runBind(args: string[], cwd: string, io: CliIo): Promise<number> {
  const parsed = parseHarnessAndPositionals(args)
  if ('error' in parsed) {
    io.write(`${parsed.error}\n`)
    return 1
  }
  if (parsed.positionals.length > 2) {
    io.write(`Unexpected argument: ${parsed.positionals[2]}\n`)
    return 1
  }
  const [rawProfile, rawDir] = parsed.positionals
  if (!rawProfile) {
    io.write(`Usage: node "${io.cliPath}" bind <profile>|<a,b,c> [dir] [--harness <kind>]\n`)
    return 1
  }
  if (rawProfile.includes(',')) {
    return runBindPool(rawProfile, rawDir ?? cwd, parsed.harnessKind, io)
  }
  let profile: string
  try {
    profile = assertValidProfileName(rawProfile)
  } catch (error) {
    io.write(`${(error as Error).message}\n`)
    return 1
  }
  const existingToken = await storeFor(io, profile).read()
  if (!existingToken) {
    io.write(
      `No token is stored for profile "${profile}". Store one first with:\n  node "${io.cliPath}" connect ${profile}\n`,
    )
    return 1
  }
  const bound = await bindDirectory(rawDir ?? cwd, profile, io.home, { harnessKind: parsed.harnessKind })
  const scope = bound.harnessKind ? ` (harness "${bound.harnessKind}")` : ''
  io.write(
    `Bound ${bound.dir}${scope} to Skaile profile "${bound.profile}". ${io.terminalHints?.connect ?? 'Run /skaile:skaile reconnect in that session to connect.'}\n`,
  )
  return 0
}

async function requireTokens(profiles: string[], io: CliIo): Promise<boolean> {
  for (const profile of profiles) {
    if (!(await storeFor(io, profile).read())) {
      io.write(
        `No token is stored for profile "${profile}". Store one first with:\n  node "${io.cliPath}" connect ${profile} --no-bind\n`,
      )
      return false
    }
  }
  return true
}

async function runBindPool(raw: string, dir: string, harnessKind: string | undefined, io: CliIo): Promise<number> {
  if (harnessKind) {
    io.write('A pool binds every harness in the folder; --harness is not supported with a pool.\n')
    return 1
  }
  let names: string[]
  try {
    names = raw
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => assertValidProfileName(p))
  } catch (error) {
    io.write(`${(error as Error).message}\n`)
    return 1
  }
  if (!(await requireTokens(names, io))) {
    return 1
  }
  let bound: { dir: string; pool: string[] }
  try {
    bound = await bindPool(dir, names, io.home)
  } catch (error) {
    io.write(`${(error as Error).message}\n`)
    return 1
  }
  io.write(
    `Bound ${bound.dir} to the Skaile profile pool ${bound.pool.join(', ')}. Each session there claims the first free profile on its first Skaile tool call and keeps it.\n`,
  )
  return 0
}

async function runReserve(mode: 'reserve' | 'unreserve', args: string[], cwd: string, io: CliIo): Promise<number> {
  const parsed = parseHarnessAndPositionals(args)
  if ('error' in parsed) {
    io.write(`${parsed.error}\n`)
    return 1
  }
  const [rawProfile, rawDir, extra] = parsed.positionals
  if (!rawProfile || extra || parsed.harnessKind) {
    io.write(`Usage: node "${io.cliPath}" ${mode} <profile> [dir]\n`)
    return 1
  }
  let profile: string
  try {
    profile = assertValidProfileName(rawProfile)
  } catch (error) {
    io.write(`${(error as Error).message}\n`)
    return 1
  }
  if (mode === 'unreserve') {
    const result = await unreserveProfile(rawDir ?? cwd, profile, io.home)
    io.write(
      result.removed
        ? `Sessions in ${result.dir} can no longer pin profile "${profile}".\n`
        : `Profile "${profile}" was not reserved for ${result.dir}.\n`,
    )
    return 0
  }
  if (!(await requireTokens([profile], io))) {
    return 1
  }
  let result: { dir: string; reserved: string[] }
  try {
    result = await reserveProfile(rawDir ?? cwd, profile, io.home)
  } catch (error) {
    io.write(`${(error as Error).message}\n`)
    return 1
  }
  io.write(
    `Sessions in ${result.dir} may now pin profile "${profile}": start the harness with ${PROFILE_PIN_ENV}=${profile}. A pool never hands it out.\n`,
  )
  return 0
}

async function runUnbind(args: string[], cwd: string, io: CliIo): Promise<number> {
  const parsed = parseHarnessAndPositionals(args)
  if ('error' in parsed) {
    io.write(`${parsed.error}\n`)
    return 1
  }
  if (parsed.positionals.length > 1) {
    io.write(`Unexpected argument: ${parsed.positionals[1]}\n`)
    return 1
  }
  const target = parsed.positionals[0] ?? cwd
  const result = await unbindDirectory(target, io.home, { harnessKind: parsed.harnessKind })
  const scope = result.harnessKind ? ` (harness "${result.harnessKind}")` : ''
  if (!result.removed) {
    if (!result.harnessKind) {
      const harnessMap = (await readHarnessBindings(io.home))[result.dir]
      if (harnessMap && Object.keys(harnessMap).length > 0) {
        const kinds = Object.keys(harnessMap).sort().join(', ')
        io.write(
          `No generic Skaile binding found for ${result.dir} (harness-specific bindings exist for: ${kinds}; pass --harness <kind> to remove one).\n`,
        )
        return 0
      }
    }
    io.write(`No Skaile binding found for ${result.dir}${scope}.\n`)
    return 0
  }
  io.write(
    `Unbound ${result.dir}${scope} (was ${result.previousProfile?.includes(',') ? 'pool' : 'profile'} "${result.previousProfile}").\n`,
  )
  return 0
}

async function runList(args: string[], cwd: string, io: CliIo): Promise<number> {
  const parsed = parseHarnessAndPositionals(args)
  if ('error' in parsed) {
    io.write(`${parsed.error}\n`)
    return 1
  }
  if (parsed.positionals.length > 0) {
    io.write(`Unexpected argument: ${parsed.positionals[0]}\n`)
    return 1
  }
  const profiles = await readProfiles(io.home)
  const bindings = await readBindings(io.home)
  const harnessBindings = await readHarnessBindings(io.home)
  const pools = await readPools(io.home)
  const reserved = await readReserved(io.home)
  const active = await resolveActiveProfile(cwd, io.home, { harnessKind: parsed.harnessKind, env: io.env }).catch(
    () => null,
  )
  const globalApiUrl = await readSavedApiUrl(io.home).catch(() => null)
  const names = new Set<string>(Object.keys(profiles))
  // Include a legacy `default` token even if profiles.json has never been written.
  if (!names.has(DEFAULT_PROFILE) && (await storeFor(io, DEFAULT_PROFILE).read())) {
    names.add(DEFAULT_PROFILE)
  }

  const lines: string[] = ['Skaile connection profiles:']
  if (names.size === 0) {
    lines.push('  (none)')
  } else {
    for (const name of [...names].sort()) {
      const hasToken = (await storeFor(io, name).read()) !== null
      const url = profiles[name]?.apiUrl ?? globalApiUrl ?? DEFAULT_API_URL
      const holder = claimHolder(name, { home: io.home })
      const claim = holder
        ? `, held by session pid ${holder.ppid ?? holder.pid}${holder.cwd ? ` in ${holder.cwd}` : ''}`
        : ''
      lines.push(`  - ${name} (${hasToken ? 'token stored' : 'no token'}, api: ${url}${claim})`)
    }
  }

  lines.push('', 'Workspace bindings:')
  const rows: { dir: string; harnessKind?: string; profile: string }[] = []
  for (const [dir, profile] of Object.entries(bindings)) {
    rows.push({ dir, profile })
  }
  for (const [dir, perHarness] of Object.entries(harnessBindings)) {
    for (const [kind, profile] of Object.entries(perHarness)) {
      rows.push({ dir, harnessKind: kind, profile })
    }
  }
  for (const [dir, pool] of Object.entries(pools)) {
    rows.push({ dir, profile: `pool ${pool.join(', ')}` })
  }
  for (const [dir, list] of Object.entries(reserved)) {
    rows.push({ dir, profile: `reserved for pins: ${list.join(', ')}` })
  }
  rows.sort((a, b) => a.dir.localeCompare(b.dir) || (a.harnessKind ?? '').localeCompare(b.harnessKind ?? ''))
  if (rows.length === 0) {
    lines.push('  (none)')
  } else {
    for (const row of rows) {
      const isActive =
        (active?.source === 'binding' || (active?.source === 'pool' && row.profile.startsWith('pool '))) &&
        active.boundDir === row.dir &&
        (active.harnessKind ?? undefined) === row.harnessKind
      const scope = row.harnessKind ? ` [${row.harnessKind}]` : ''
      const mark = isActive ? '  <-- active for cwd' : ''
      lines.push(`  - ${row.dir}${scope} -> ${row.profile}${mark}`)
    }
  }

  lines.push('')
  const harnessNote = parsed.harnessKind ? ` [${parsed.harnessKind}]` : ''
  if (active) {
    const scope = active.harnessKind ? `, harness "${active.harnessKind}"` : ''
    const what =
      active.source === 'pool'
        ? `a free profile of the pool ${active.pool?.join(', ')} (bound at ${active.boundDir})`
        : active.source === 'pin'
          ? `${active.profile} (pinned by ${PROFILE_PIN_ENV})`
          : active.source === 'override'
            ? `${active.profile} (--profile)`
            : `${active.profile} (bound at ${active.boundDir}${scope})`
    lines.push(`Active for ${canonicalizeDir(cwd)}${harnessNote}: ${what}`)
  } else {
    lines.push(`Active for ${canonicalizeDir(cwd)}${harnessNote}: none (not bound; fail-closed)`)
  }
  io.write(`${lines.join('\n')}\n`)
  return 0
}

async function runDisconnect(args: string[], cwd: string, io: CliIo): Promise<number> {
  const parsed = parseHarnessAndPositionals(args)
  if ('error' in parsed) {
    io.write(`${parsed.error}\n`)
    return 1
  }
  if (parsed.positionals.length > 1) {
    io.write(`Unexpected argument: ${parsed.positionals[1]}\n`)
    return 1
  }
  const [rawProfile] = parsed.positionals
  if (rawProfile && parsed.harnessKind) {
    io.write(
      `Cannot combine an explicit profile name with --harness on disconnect (disconnect removes the whole profile and its token). To detach one harness from this folder instead, run:\n  node "${io.cliPath}" unbind --harness ${parsed.harnessKind}\n`,
    )
    return 1
  }
  let profile: string
  if (rawProfile) {
    try {
      profile = assertValidProfileName(rawProfile)
    } catch (error) {
      io.write(`${(error as Error).message}\n`)
      return 1
    }
  } else {
    const active = await resolveActiveProfile(cwd, io.home, { harnessKind: parsed.harnessKind })
    if (!active) {
      io.write(
        `This folder is not bound to a Skaile profile. Pass a profile name explicitly (run \`list\` to see profiles):\n  node "${io.cliPath}" disconnect <profile>\n`,
      )
      return 1
    }
    profile = active.profile
  }
  await storeFor(io, profile).clear()
  await removeProfile(profile, io.home)
  const removedDirs = await removeBindingsForProfile(profile, io.home)
  const unbindNote = removedDirs.length > 0 ? ` Unbound ${removedDirs.length} binding(s).` : ''
  io.write(`Removed the stored Skaile token for profile "${profile}".${unbindNote}\n`)
  return 0
}

async function runSetApiUrl(args: string[], io: CliIo): Promise<number> {
  let target: string | undefined
  let profile: string | undefined
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (!arg) continue
    if (arg === '--profile') {
      const next = args[i + 1]
      if (!next) {
        io.write('Missing value after --profile.\n')
        return 1
      }
      profile = next
      i += 1
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length)
    } else if (!target) {
      target = arg
    }
  }
  if (!target) {
    io.write('Usage: set-api-url <https://your-skaile-api> | --clear [--profile <name>]\n')
    return 1
  }
  if (profile) {
    const valid = assertValidProfileName(profile)
    const updated = await upsertProfile(valid, { apiUrl: target === '--clear' ? null : target }, io.home)
    io.write(
      updated.apiUrl
        ? `Saved ${updated.apiUrl} as the Skaile API for profile "${valid}".\n`
        : `Removed the saved Skaile API URL for profile "${valid}".\n`,
    )
    return 0
  }
  const saved = await (io.saveApiUrl ?? ((url: string | null) => saveApiUrl(url, io.home)))(
    target === '--clear' ? null : target,
  )
  io.write(
    saved
      ? `Saved ${saved} as the Skaile API. The token goes to this host. ${io.terminalHints?.restart ?? 'Restart Claude Code to use it.'}\n`
      : 'Removed the saved Skaile API URL; the plugin uses https://platform-api.skaile.ai again after a restart.\n',
  )
  return 0
}

const connectLine = (io: CliIo) =>
  `the user runs this in a terminal (in the project folder) and pastes the token when asked:\n\n  node "${io.cliPath}" connect <name>\n\n(or \`bind <name> [--harness <kind>]\` to attach an existing profile). Then /skaile:skaile reconnect here.`

/**
 * Anything the user typed that may hold a Skaile token, valid or not (`skr_test`, `token=skr_…`,
 * `"SKR_…"`): it is now in the conversation.
 */
const looksLikeToken = (word: string) => /skr_/i.test(word)

const tokenAdvice = (io: CliIo) =>
  `Nothing was stored: /skaile:skaile does not take a token. To store one, ${connectLine(io)} Tell the user exactly that and show the command, without repeating what they typed. If it was a real token, it is now in this conversation, so they can create a new one in Skaile.`

const tokenReply = (io: CliIo) => `${tokenAdvice(io)}\n`

const disconnectLine = (io: CliIo) =>
  `the user runs this in a terminal:\n\n  node "${io.cliPath}" disconnect <name>\n\n(or \`unbind\` to detach this folder only). Then /skaile:skaile reconnect here, so this session drops its connection.`

function guide(io: CliIo): string {
  return [
    `First: if anything the user typed after /skaile:skaile contains skr_ (in any case; a Skaile token), whatever the subcommand, or none: do not call any tool, not even skaile_status. ${tokenAdvice(io)}`,
    '',
    'Otherwise, for each /skaile:skaile subcommand, do this:',
    '',
    `- connect: to store a Skaile token, ${connectLine(io)} Tell the user exactly that and show the command. If they typed anything after connect, nothing was stored: answer as in the first rule.`,
    '- status (or nothing): call the skaile_status tool and show the user its result.',
    '- reconnect: call the skaile_reconnect tool and show the user its result.',
    `- disconnect: to remove the stored token, ${disconnectLine(io)} Tell the user exactly that and show the command.`,
    `- anything else: show the user this:\n\n${USAGE}`,
    '',
  ].join('\n')
}

async function slashCommand(words: string[], io: CliIo): Promise<number> {
  const [sub, ...rest] = words
  // A token anywhere (bare, after status, …) gets the token reply, never the subcommand's line.
  // /skaile:skaile itself runs `command` with no words (the user's words stay in the prompt), so for a
  // real user the guide's first rule is the guard; this covers a model that passes the words on.
  if (words.some(looksLikeToken)) {
    io.write(tokenReply(io))
    return 1
  }
  switch (sub) {
    case undefined:
      io.write(guide(io))
      return 0
    case 'connect': {
      if (rest.length === 0) {
        io.write(`To store a Skaile token, ${connectLine(io)} Tell the user exactly that, and show the command.\n`)
        return 0
      }
      // Never stored from here, whatever it is (see the header): the terminal is the only path.
      io.write(tokenReply(io))
      return 1
    }
    case 'status':
      io.write('NEXT: call the skaile_status tool and show the user its result.\n')
      return 0
    case 'reconnect':
      io.write('NEXT: call the skaile_reconnect tool and show the user its result.\n')
      return 0
    case 'disconnect':
      // Removing the token is terminal only too: a prompt-injected model must not be able to drop it.
      io.write(
        `To remove the stored Skaile token, ${disconnectLine(io)} Tell the user exactly that, and show the command.\n`,
      )
      return 0
    default:
      io.write(`Unknown /skaile:skaile command. Show the user this:\n\n${USAGE}\n`)
      return 1
  }
}
