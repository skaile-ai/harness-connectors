import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  bindDirectory,
  bindPool,
  canonicalizeDir,
  readBindings,
  readPools,
  reserveProfile,
  resolveActiveProfile,
} from '../src/bindings.js'
import { claimHolder, claimsDir, readClaim, releaseClaim, tryClaim } from '../src/claims.js'
import { type CliIo, runCli } from '../src/cli.js'
import { startPlugin } from '../src/plugin.js'
import { ProfileSelector } from '../src/profile-selector.js'
import { upsertProfile } from '../src/profiles.js'
import { createTokenStore } from '../src/token-store.js'
import { FakeServer } from './fake-server.js'
import { MemoryTokenStore, makeClient, OTHER_TOKEN, TOKEN } from './helpers.js'

const THIRD_TOKEN = `skr_${'c'.repeat(43)}`

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'skaile-pools-test-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Pids the tests treat as running; every other pid counts as a crashed process. */
function livePids(...pids: number[]): { alive: Set<number>; isAlive: (pid: number) => boolean } {
  const alive = new Set(pids)
  return { alive, isAlive: (pid) => alive.has(pid) }
}

describe('profile claims', () => {
  it('lets one live process hold a profile and refuses a second', () => {
    const home = tempHome()
    const { isAlive } = livePids(101, 102)
    expect(tryClaim('alpha', { home, pid: 101, isAlive })).toBe(true)
    expect(tryClaim('alpha', { home, pid: 101, isAlive })).toBe(true)
    expect(tryClaim('alpha', { home, pid: 102, isAlive })).toBe(false)
    expect(claimHolder('alpha', { home, pid: 102, isAlive })?.pid).toBe(101)
    expect(claimHolder('alpha', { home, pid: 101, isAlive })).toBeNull()
  })

  it('breaks the claim a crashed session left behind', () => {
    const home = tempHome()
    const { alive, isAlive } = livePids(101, 102)
    expect(tryClaim('alpha', { home, pid: 101, isAlive })).toBe(true)
    alive.delete(101) // the session crashes without releasing its claim
    expect(readClaim('alpha', home)?.pid).toBe(101)
    expect(tryClaim('alpha', { home, pid: 102, isAlive })).toBe(true)
    expect(readClaim('alpha', home)?.pid).toBe(102)
  })

  it('treats a corrupt claim file as stale', () => {
    const home = tempHome()
    mkdirSync(claimsDir(home), { recursive: true })
    writeFileSync(join(claimsDir(home), 'alpha.json'), '{"pid":')
    expect(tryClaim('alpha', { home, pid: 102, isAlive: () => true })).toBe(true)
  })

  it('releases only its own claim, and force takes a live one over', () => {
    const home = tempHome()
    const { isAlive } = livePids(101, 102)
    tryClaim('alpha', { home, pid: 101, isAlive })
    releaseClaim('alpha', { home, pid: 102 })
    expect(readClaim('alpha', home)?.pid).toBe(101)
    expect(tryClaim('alpha', { home, pid: 102, isAlive, force: true })).toBe(true)
    expect(readClaim('alpha', home)?.pid).toBe(102)
    releaseClaim('alpha', { home, pid: 102 })
    expect(readClaim('alpha', home)).toBeNull()
  })
})

describe('pool and pin resolution', () => {
  it('binds a pool, replaces a single binding at the same folder, and the reverse', async () => {
    const home = tempHome()
    const repo = join(home, 'repo')
    mkdirSync(repo)
    mkdirSync(join(repo, 'sub'))
    await bindDirectory(repo, 'solo', home)
    await bindPool(repo, ['alpha', 'beta', 'alpha'], home)
    expect(await resolveActiveProfile(join(repo, 'sub'), home)).toMatchObject({
      source: 'pool',
      pool: ['alpha', 'beta'],
    })
    expect(Object.values(await readBindings(home))).toEqual([])
    await bindDirectory(repo, 'solo', home)
    expect(await readPools(home)).toEqual({})
    expect(await resolveActiveProfile(repo, home)).toMatchObject({ source: 'binding', profile: 'solo' })
  })

  it('orders --profile over a pin over the pool, and honours a pin only for a profile the folder allows', async () => {
    const home = tempHome()
    const repo = join(home, 'repo')
    mkdirSync(repo)
    await bindPool(repo, ['alpha', 'beta'], home)
    await reserveProfile(repo, 'dispatcher', home)

    const pinned = await resolveActiveProfile(repo, home, { env: { SKAILE_PROFILE: 'dispatcher' } })
    expect(pinned).toMatchObject({ source: 'pin', profile: 'dispatcher' })
    expect(await resolveActiveProfile(repo, home, { env: { SKAILE_PROFILE: 'beta' } })).toMatchObject({
      source: 'pin',
      profile: 'beta',
    })
    expect(
      await resolveActiveProfile(repo, home, { env: { SKAILE_PROFILE: 'dispatcher' }, profileOverride: 'other' }),
    ).toMatchObject({ source: 'override', profile: 'other' })
    // A project's settings can set env vars: a pin outside what the user allowed here fails closed.
    await expect(resolveActiveProfile(repo, home, { env: { SKAILE_PROFILE: 'stranger' } })).rejects.toThrow(
      /SKAILE_PROFILE=stranger is not allowed/,
    )
    await expect(resolveActiveProfile(home, home, { env: { SKAILE_PROFILE: 'dispatcher' } })).rejects.toThrow(
      /not allowed/,
    )
  })
})

describe('sessions sharing a folder bound to a pool', () => {
  async function setup() {
    const home = tempHome()
    const repo = join(home, 'repo')
    mkdirSync(repo)
    const server = new FakeServer({
      agents: {
        [TOKEN]: { agentId: 'agent-alpha' },
        [OTHER_TOKEN]: { agentId: 'agent-beta' },
        [THIRD_TOKEN]: { agentId: 'agent-dispatcher' },
      },
    })
    await server.start()
    onTestFinished(() => server.stop())
    const tokens: Record<string, string> = { alpha: TOKEN, beta: OTHER_TOKEN, dispatcher: THIRD_TOKEN }
    for (const [profile, token] of Object.entries(tokens)) {
      await createTokenStore({ profile, home, platform: 'win32' }).write(token)
      await upsertProfile(profile, { apiUrl: server.url }, home)
    }
    await bindPool(repo, ['alpha', 'beta'], home)
    await reserveProfile(repo, 'dispatcher', home)
    const pids = livePids()

    const start = async (pid: number, env: NodeJS.ProcessEnv = {}) => {
      pids.alive.add(pid)
      const [ct, st] = InMemoryTransport.createLinkedPair()
      const plugin = await startPlugin({
        env: { SKAILE_TRANSPORT: 'websocket', ...env },
        home,
        transport: st,
        owner: pid + 10_000,
        cwd: repo,
        log: () => undefined,
        tokenStoreFor: (profile) => createTokenStore({ profile, home, platform: 'win32' }),
        profileSelector: new ProfileSelector({
          cwd: repo,
          home,
          env,
          pid,
          ppid: pid + 10_000,
          isAlive: pids.isAlive,
        }),
      })
      const mcp = new Client({ name: 'test', version: '0.1.0' })
      await mcp.connect(ct)
      let shut = false
      const shutdown = async () => {
        if (shut) return
        shut = true
        await mcp.close()
        await plugin.shutdown()
      }
      onTestFinished(shutdown)
      const peers = () => mcp.callTool({ name: 'list_skaile_peers', arguments: {} })
      return { plugin, mcp, peers, shutdown }
    }
    return { home, repo, server, pids, start }
  }

  it('gives each session its own profile and keeps the first one connected', async () => {
    const { home, start } = await setup()
    const a = await start(1001)
    const b = await start(1002)
    expect((await a.peers()).isError).toBeFalsy()
    expect((await b.peers()).isError).toBeFalsy()
    expect(a.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-alpha' })
    expect(b.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-beta' })
    // The claim names the MCP server's own pid, not the harness's.
    expect(readClaim('alpha', home)).toMatchObject({ pid: 1001, ppid: 11_001 })
    expect(readClaim('beta', home)).toMatchObject({ pid: 1002, ppid: 11_002 })

    // A third session finds the pool full: it gets in_use and takes nothing away.
    const c = await start(1003)
    const refused = await c.peers()
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.content)).toMatch(/in_use: every profile in this folder’s pool is held/)
    expect(a.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-alpha' })
    expect(b.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-beta' })

    // Once a session closes, its profile is free for the next one.
    await a.shutdown()
    expect(readClaim('alpha', home)).toBeNull()
    expect((await c.peers()).isError).toBeFalsy()
    expect(c.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-alpha' })
  })

  it('claims with the MCP server process’s own pid by default, and releases on shutdown', async () => {
    const { home, repo } = await setup()
    const [ct, st] = InMemoryTransport.createLinkedPair()
    const plugin = await startPlugin({
      env: { SKAILE_TRANSPORT: 'websocket' },
      home,
      transport: st,
      owner: 4242,
      cwd: repo,
      log: () => undefined,
      tokenStoreFor: (profile) => createTokenStore({ profile, home, platform: 'win32' }),
    })
    const mcp = new Client({ name: 'test', version: '0.1.0' })
    await mcp.connect(ct)
    expect((await mcp.callTool({ name: 'list_skaile_peers', arguments: {} })).isError).toBeFalsy()
    expect(readClaim('alpha', home)).toMatchObject({ pid: process.pid, ppid: 4242 })
    await mcp.close()
    await plugin.shutdown()
    expect(readClaim('alpha', home)).toBeNull()
  })

  it('takes over the profile a crashed session left claimed', async () => {
    const { home, pids, start } = await setup()
    // A session that crashed: its claim is on disk, its process is gone.
    tryClaim('alpha', { home, pid: 999, isAlive: () => true })
    expect(pids.isAlive(999)).toBe(false)
    const a = await start(1001)
    expect((await a.peers()).isError).toBeFalsy()
    expect(a.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-alpha' })
    expect(readClaim('alpha', home)?.pid).toBe(1001)
  })

  it('moves on to the next profile when Skaile says the first is connected elsewhere', async () => {
    const { server, start } = await setup()
    // Another machine (no local claim) holds alpha's agent.
    const elsewhere = makeClient(server.url, new MemoryTokenStore(TOKEN), { transport: 'websocket' })
    onTestFinished(() => elsewhere.close())
    await elsewhere.ensureConnected()

    const a = await start(1001)
    expect((await a.peers()).isError).toBeFalsy()
    expect(a.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-beta' })
    expect(elsewhere.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-alpha' })
  })

  it('connects a pinned session to its reserved profile and the pool skips a pinned member', async () => {
    const { start } = await setup()
    const dispatcher = await start(1001, { SKAILE_PROFILE: 'dispatcher' })
    const pinnedAlpha = await start(1002, { SKAILE_PROFILE: 'alpha' })
    expect((await dispatcher.peers()).isError).toBeFalsy()
    expect((await pinnedAlpha.peers()).isError).toBeFalsy()
    expect(dispatcher.plugin.client?.getStatus()).toMatchObject({ remoteAgentId: 'agent-dispatcher' })
    expect(pinnedAlpha.plugin.client?.getStatus()).toMatchObject({ remoteAgentId: 'agent-alpha' })

    const pooled = await start(1003)
    expect((await pooled.peers()).isError).toBeFalsy()
    expect(pooled.plugin.client?.getStatus()).toMatchObject({ remoteAgentId: 'agent-beta' })
  })

  it('reconnect in a full pool takes the first profile over, and only then', async () => {
    const { home, start } = await setup()
    const a = await start(1001)
    const b = await start(1002)
    await a.peers()
    await b.peers()
    const c = await start(1003)
    await c.mcp.callTool({ name: 'skaile_reconnect', arguments: {} })
    expect(c.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-alpha' })
    expect(readClaim('alpha', home)?.pid).toBe(1003)
    await expect.poll(() => a.plugin.client?.getStatus()).toMatchObject({ state: 'stopped', reason: 'replaced' })
    expect(b.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-beta' })
  })
})

describe('CLI pools and reservations', () => {
  it('binds a pool with bind a,b, reserves a pin profile, and lists both with claim holders', async () => {
    const home = tempHome()
    const repo = join(home, 'repo')
    mkdirSync(repo)
    const out: string[] = []
    const io: CliIo = {
      readStdin: async () => '',
      write: (text) => out.push(text),
      cliPath: '/plugin/dist/cli.cjs',
      cwd: repo,
      home,
      env: {},
      tokenStoreFor: (profile) => createTokenStore({ profile, home, platform: 'win32' }),
    }
    expect(await runCli(['bind', 'alpha,beta'], io)).toBe(1)
    expect(out.join('')).toMatch(/No token is stored for profile "alpha"/)

    await createTokenStore({ profile: 'alpha', home, platform: 'win32' }).write(TOKEN)
    await createTokenStore({ profile: 'beta', home, platform: 'win32' }).write(OTHER_TOKEN)
    await createTokenStore({ profile: 'dispatcher', home, platform: 'win32' }).write(THIRD_TOKEN)
    await upsertProfile('alpha', {}, home)
    await upsertProfile('beta', {}, home)
    await upsertProfile('dispatcher', {}, home)
    out.length = 0
    expect(await runCli(['bind', 'alpha,beta'], io)).toBe(0)
    expect(await runCli(['bind', 'alpha,beta', '--harness', 'codex'], io)).toBe(1)
    expect(await runCli(['reserve', 'dispatcher'], io)).toBe(0)
    // A live session (another process) holds alpha.
    tryClaim('alpha', { home, pid: 1, ppid: 4242, cwd: repo })

    out.length = 0
    expect(await runCli(['list'], io)).toBe(0)
    const listing = out.join('')
    expect(listing).toMatch(/-> pool alpha, beta {2}<-- active for cwd/)
    expect(listing).toMatch(/-> reserved for pins: dispatcher/)
    expect(listing).toMatch(/a free profile of the pool alpha, beta/)
    expect(listing).toMatch(/alpha \(token stored, .*held by session pid 4242 in /)
    expect(JSON.parse(readFileSync(join(home, '.config', 'skaile', 'bindings.json'), 'utf8'))).toMatchObject({
      pools: { [canonicalizeDir(repo)]: ['alpha', 'beta'] },
    })
  })
})
