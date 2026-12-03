import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { build } from 'esbuild'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  bindDirectory,
  bindPool,
  canonicalizeDir,
  readBindings,
  readPools,
  readReserved,
  reserveProfile,
  resolveActiveProfile,
  unbindDirectory,
} from '../src/bindings.js'
import { claimHolder, claimsDir, readClaim, releaseClaim, tryClaim, UNREADABLE_GRACE_MS } from '../src/claims.js'
import { type CliIo, runCli } from '../src/cli.js'
import { startPlugin } from '../src/plugin.js'
import { ProfileSelector } from '../src/profile-selector.js'
import { upsertProfile } from '../src/profiles.js'
import { createTokenStore } from '../src/token-store.js'
import { FakeServer } from './fake-server.js'
import { MemoryTokenStore, makeClient, OTHER_TOKEN, TOKEN } from './helpers.js'

const THIRD_TOKEN = `skr_${'c'.repeat(43)}`
const FOURTH_TOKEN = `skr_${'d'.repeat(43)}`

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

  it('counts an unreadable claim as held for a few seconds, then as stale', () => {
    const home = tempHome()
    mkdirSync(claimsDir(home), { recursive: true })
    const file = join(claimsDir(home), 'alpha.json')
    writeFileSync(file, '')
    expect(tryClaim('alpha', { home, pid: 102, isAlive: () => true })).toBe(false)
    const old = new Date(Date.now() - UNREADABLE_GRACE_MS - 1_000)
    utimesSync(file, old, old)
    expect(tryClaim('alpha', { home, pid: 102, isAlive: () => true })).toBe(true)
    expect(readClaim('alpha', home)?.pid).toBe(102)
  })

  it('puts back a live claim that replaced the stale one it was breaking', () => {
    const home = tempHome()
    tryClaim('alpha', { home, pid: 101, isAlive: () => true })
    // The first look finds 101 dead; by the time the claim is moved aside, it is a live one again
    // (in real use: another session broke the stale claim and wrote its own in between).
    let looks = 0
    const isAlive = (pid: number) => pid === 101 && ++looks > 1
    expect(tryClaim('alpha', { home, pid: 102, isAlive })).toBe(false)
    expect(readClaim('alpha', home)?.pid).toBe(101)
  })

  it('lets exactly one of many processes racing for a free profile hold it, and leaves a stale one held by a winner', async () => {
    const home = tempHome()
    const bundle = join(home, 'claim-child.cjs')
    await build({
      stdin: {
        contents: `
          const { tryClaim } = require(${JSON.stringify(join(__dirname, '../src/claims.ts'))})
          const [home, profile, goAt] = process.argv.slice(2)
          while (Date.now() < Number(goAt)) {}
          const won = tryClaim(profile, { home })
          process.stdout.write(won ? 'won ' + process.pid : 'lost')
          setTimeout(() => process.exit(0), 1500)
        `,
        resolveDir: __dirname,
        loader: 'ts',
      },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: bundle,
      logLevel: 'silent',
    })
    const race = async (profile: string) => {
      const goAt = Date.now() + 700
      const children = Array.from(
        { length: 8 },
        () =>
          new Promise<string>((resolve, reject) => {
            execFile(process.execPath, [bundle, home, profile, String(goAt)], (error, stdout) =>
              error ? reject(error) : resolve(stdout),
            )
          }),
      )
      return Promise.all(children)
    }
    // Several races at once, so a narrow window is hit reliably rather than now and then.
    const fresh = await Promise.all(['f1', 'f2', 'f3', 'f4'].map(race))
    expect(fresh.map((results) => results.filter((r) => r.startsWith('won')).length)).toEqual([1, 1, 1, 1])

    // Claims left by a process that has exited: every racer sees them stale and tries to break them.
    const dead = await new Promise<number>((resolve) => {
      const child = execFile(process.execPath, ['-e', ''], () => resolve(child.pid as number))
    })
    const staleProfiles = ['s1', 's2', 's3', 's4']
    for (const profile of staleProfiles) {
      tryClaim(profile, { home, pid: dead, isAlive: () => true })
      expect(readClaim(profile, home)?.pid).toBe(dead)
    }
    const stale = await Promise.all(staleProfiles.map(race))
    // Breaking a stale claim can, in the three-way race claims.ts documents, leave two processes
    // believing they hold it (Skaile's in_use then separates them). Guaranteed: the stale claim is
    // gone, someone won, and the claim on disk is a winner's.
    staleProfiles.forEach((profile, i) => {
      const winners = (stale[i] ?? []).filter((r) => r.startsWith('won')).map((r) => Number(r.slice(4)))
      expect(winners.length).toBeGreaterThanOrEqual(1)
      expect(winners).toContain(readClaim(profile, home)?.pid)
    })
  }, 30_000)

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

  it('does not let a pin reach past a narrower binding to a parent folder’s profile', async () => {
    const home = tempHome()
    const repos = join(home, 'repos')
    const untrusted = join(repos, 'untrusted')
    mkdirSync(untrusted, { recursive: true })
    await bindDirectory(repos, 'work-full', home)
    await reserveProfile(repos, 'work-reserved', home)
    await bindDirectory(untrusted, 'sandbox', home)

    for (const pin of ['work-full', 'work-reserved']) {
      await expect(resolveActiveProfile(untrusted, home, { env: { SKAILE_PROFILE: pin } })).rejects.toThrow(
        /not allowed/,
      )
    }
    expect(await resolveActiveProfile(untrusted, home, { env: { SKAILE_PROFILE: 'sandbox' } })).toMatchObject({
      source: 'pin',
      profile: 'sandbox',
    })
    // In the parent folder itself, its own profiles may be pinned.
    expect(await resolveActiveProfile(repos, home, { env: { SKAILE_PROFILE: 'work-reserved' } })).toMatchObject({
      profile: 'work-reserved',
    })
    // A reservation at the narrower folder counts there.
    await reserveProfile(untrusted, 'sandbox-2', home)
    expect(await resolveActiveProfile(untrusted, home, { env: { SKAILE_PROFILE: 'sandbox-2' } })).toMatchObject({
      profile: 'sandbox-2',
    })
  })

  it('never hands a reserved profile out of a pool', async () => {
    const home = tempHome()
    const repo = join(home, 'repo')
    mkdirSync(repo)
    await reserveProfile(repo, 'dispatcher', home)
    await expect(bindPool(repo, ['dispatcher', 'beta'], home)).rejects.toThrow(/reserved for pins/)
    await bindPool(repo, ['beta'], home)
    await expect(reserveProfile(repo, 'beta', home)).rejects.toThrow(/is in the pool/)
    await expect(reserveProfile(home, 'beta', home)).rejects.toThrow(/is in the pool/)

    // Reserving in a subfolder of an existing pool's folder is refused.
    await expect(reserveProfile(join(repo, 'x'), 'beta', home)).rejects.toThrow(/is in the pool/)

    // A reservation in a subfolder of the pool's folder: binding the pool afterwards is refused too.
    const sub = join(repo, 'sub')
    mkdirSync(sub)
    await reserveProfile(sub, 'disp', home)
    await expect(bindPool(repo, ['alpha', 'disp'], home)).rejects.toThrow(/disp is reserved for pins/)

    // A bindings file written by hand (or an older CLI) with the overlap: the pool skips it.
    const file = join(home, '.config', 'skaile', 'bindings.json')
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    stored.pools[canonicalizeDir(repo)] = ['dispatcher', 'beta']
    writeFileSync(file, JSON.stringify(stored))
    expect(await resolveActiveProfile(repo, home)).toMatchObject({ source: 'pool', pool: ['beta'] })
    // Reserved only in a subfolder: a session at the pool's own folder still never gets it.
    stored.pools[canonicalizeDir(repo)] = ['disp', 'beta']
    writeFileSync(file, JSON.stringify(stored))
    expect(await resolveActiveProfile(repo, home)).toMatchObject({ source: 'pool', pool: ['beta'] })
    stored.pools[canonicalizeDir(repo)] = ['dispatcher']
    writeFileSync(file, JSON.stringify(stored))
    await expect(resolveActiveProfile(repo, home)).rejects.toThrow(/reserved for pins; none is left/)
  })

  it('keeps a profile reserved in an unrelated folder out of every pool', async () => {
    const home = tempHome()
    const a = join(home, 'a')
    const b = join(home, 'b')
    mkdirSync(a)
    mkdirSync(b)
    await reserveProfile(a, 'disp', home)
    await expect(bindPool(b, ['disp', 'beta'], home)).rejects.toThrow(/disp is reserved for pins/)
    await bindPool(b, ['beta', 'gamma'], home)
    await expect(reserveProfile(a, 'gamma', home)).rejects.toThrow(/is in the pool bound at/)

    // Written by hand or an older CLI: the pool in b still never offers disp.
    const file = join(home, '.config', 'skaile', 'bindings.json')
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    stored.pools[canonicalizeDir(b)] = ['disp', 'beta']
    writeFileSync(file, JSON.stringify(stored))
    expect(await resolveActiveProfile(b, home)).toMatchObject({ source: 'pool', pool: ['beta'] })
  })

  it('drops a held pool claim when the folder is rebound to a single profile', async () => {
    const home = tempHome()
    const repo = join(home, 'repo')
    mkdirSync(repo)
    await bindPool(repo, ['alpha', 'beta'], home)
    const selector = new ProfileSelector({ cwd: repo, home, pid: 1001, isAlive: () => true })
    expect(await selector.select('connect')).toMatchObject({ profile: 'alpha' })
    expect(readClaim('alpha', home)?.pid).toBe(1001)
    await bindDirectory(repo, 'solo', home)
    expect(await selector.select('connect')).toMatchObject({ profile: 'solo', source: 'binding' })
    expect(readClaim('alpha', home)).toBeNull()
    expect(readClaim('solo', home)?.pid).toBe(1001)
  })

  it('removes a folder’s reservations on unbind', async () => {
    const home = tempHome()
    const repo = join(home, 'repo')
    mkdirSync(repo)
    await bindPool(repo, ['alpha'], home)
    await reserveProfile(repo, 'dispatcher', home)
    await unbindDirectory(repo, home)
    expect(await readReserved(home)).toEqual({})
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
        [FOURTH_TOKEN]: { agentId: 'agent-gamma' },
      },
    })
    await server.start()
    onTestFinished(() => server.stop())
    const tokens: Record<string, string> = {
      alpha: TOKEN,
      beta: OTHER_TOKEN,
      dispatcher: THIRD_TOKEN,
      gamma: FOURTH_TOKEN,
    }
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

  it('passes the environment to the default selector, so a pin works end to end', async () => {
    const { home, repo } = await setup()
    const [ct, st] = InMemoryTransport.createLinkedPair()
    const plugin = await startPlugin({
      env: { SKAILE_TRANSPORT: 'websocket', SKAILE_PROFILE: 'dispatcher' },
      home,
      transport: st,
      owner: 4242,
      cwd: repo,
      log: () => undefined,
      tokenStoreFor: (profile) => createTokenStore({ profile, home, platform: 'win32' }),
    })
    const mcp = new Client({ name: 'test', version: '0.1.0' })
    await mcp.connect(ct)
    onTestFinished(async () => {
      await mcp.close()
      await plugin.shutdown()
    })
    expect((await mcp.callTool({ name: 'list_skaile_peers', arguments: {} })).isError).toBeFalsy()
    expect(plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-dispatcher' })
    expect(readClaim('dispatcher', home)?.pid).toBe(process.pid)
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

  it('reconnect leaves a member connected from elsewhere alone while another member is free', async () => {
    const { server, start } = await setup()
    // Held by a client with no local claim file (another machine, an older plugin, Antigravity).
    const elsewhere = makeClient(server.url, new MemoryTokenStore(TOKEN), { transport: 'websocket' })
    onTestFinished(() => elsewhere.close())
    await elsewhere.ensureConnected()

    const a = await start(1001)
    await a.mcp.callTool({ name: 'skaile_reconnect', arguments: {} })
    expect(a.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-beta' })
    expect(elsewhere.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-alpha' })

    // Now every member is held (alpha elsewhere, beta by a): only then does a reconnect force alpha.
    const c = await start(1003)
    await c.mcp.callTool({ name: 'skaile_reconnect', arguments: {} })
    expect(c.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-alpha' })
    await expect.poll(() => elsewhere.getStatus()).toMatchObject({ state: 'stopped', reason: 'replaced' })
    expect(a.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-beta' })
  })

  it('reconnect takes a free profile when there is one, and takes the first one over only when the pool is full', async () => {
    const { home, repo, start } = await setup()
    await bindPool(repo, ['alpha', 'beta', 'gamma'], home)
    const reconnect = (s: { mcp: Client }) => s.mcp.callTool({ name: 'skaile_reconnect', arguments: {} })
    const a = await start(1001)
    const b = await start(1002)
    await a.peers()
    await b.peers()

    // gamma is free: reconnect takes it and displaces nobody.
    const c = await start(1003)
    await reconnect(c)
    expect(c.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-gamma' })
    expect(a.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-alpha' })
    expect(b.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-beta' })

    // The pool is full: reconnect takes the first profile over.
    const d = await start(1004)
    await reconnect(d)
    expect(d.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-alpha' })
    expect(readClaim('alpha', home)?.pid).toBe(1004)
    await expect.poll(() => a.plugin.client?.getStatus()).toMatchObject({ state: 'stopped', reason: 'replaced' })

    // The replaced session reconnects once gamma is free again: it takes gamma, not alpha back.
    await c.shutdown()
    await reconnect(a)
    expect(a.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-gamma' })
    expect(d.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-alpha' })
    expect(readClaim('alpha', home)?.pid).toBe(1004)
    expect(readClaim('gamma', home)?.pid).toBe(1001)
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
