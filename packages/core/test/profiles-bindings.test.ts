import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  bindDirectory,
  canonicalizeDir,
  resolveActiveProfile,
  resolveBinding,
  unbindDirectory,
} from '../src/bindings.js'
import { type CliIo, runCli } from '../src/cli.js'
import { readAllInboxStates, writeInboxState } from '../src/inbox-state.js'
import { parseMcpServerArgs } from '../src/mcp-args.js'
import { startPlugin } from '../src/plugin.js'
import { readProfileApiUrl, readProfiles, upsertProfile } from '../src/profiles.js'
import { createTokenStore, keychainAccountFor } from '../src/token-store.js'
import { FakeServer } from './fake-server.js'
import { MemoryTokenStore, OTHER_TOKEN, TOKEN } from './helpers.js'

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'skaile-profiles-test-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('named profiles and token isolation', () => {
  it('stores tokens independently per profile in file fallback without leaking across profiles', async () => {
    const home = tempHome()
    const work = createTokenStore({ profile: 'work', home, platform: 'win32' })
    const personal = createTokenStore({ profile: 'personal', home, platform: 'win32' })
    const def = createTokenStore({ home, platform: 'win32' })

    await work.write(TOKEN)
    await personal.write(OTHER_TOKEN)

    expect(await work.read()).toBe(TOKEN)
    expect(await personal.read()).toBe(OTHER_TOKEN)
    expect(await def.read()).toBeNull()

    await work.clear()
    expect(await work.read()).toBeNull()
    expect(await personal.read()).toBe(OTHER_TOKEN)
  })

  it('uses distinct keychain accounts per profile while keeping default compatible', () => {
    expect(keychainAccountFor('default')).toBe('default')
    expect(keychainAccountFor('work')).toBe('profile:work')
    expect(keychainAccountFor('platform-dev')).toBe('profile:platform-dev')
  })

  it('stores per-profile API URLs independently', async () => {
    const home = tempHome()
    await upsertProfile('local', { apiUrl: 'http://localhost:3001' }, home)
    await upsertProfile('staging', { apiUrl: 'https://staging-platform-api.skaile.ai' }, home)

    expect(await readProfileApiUrl('local', home)).toBe('http://localhost:3001')
    expect(await readProfileApiUrl('staging', home)).toBe('https://staging-platform-api.skaile.ai')
    expect(await readProfileApiUrl('other', home)).toBeNull()
  })
})

describe('fail-closed workspace bindings', () => {
  it('returns null for unbound directories even when profiles exist', async () => {
    const home = tempHome()
    const repoA = join(home, 'repo-a')
    const repoB = join(home, 'repo-b')
    mkdirSync(repoA, { recursive: true })
    mkdirSync(repoB, { recursive: true })

    await createTokenStore({ profile: 'default', home, platform: 'win32' }).write(TOKEN)
    await createTokenStore({ profile: 'alpha', home, platform: 'win32' }).write(OTHER_TOKEN)
    await bindDirectory(repoA, 'alpha', home)

    expect(await resolveActiveProfile(repoB, home)).toBeNull()
    expect(await resolveActiveProfile(repoA, home)).toEqual({
      profile: 'alpha',
      source: 'binding',
      boundDir: canonicalizeDir(repoA),
    })
  })

  it('matches subdirectories using longest-prefix precedence and respects unbind', async () => {
    const home = tempHome()
    const root = join(home, 'org')
    const nested = join(root, 'special')
    const deep = join(nested, 'packages', 'api')
    const sibling = join(root, 'regular', 'src')
    mkdirSync(deep, { recursive: true })
    mkdirSync(sibling, { recursive: true })

    await bindDirectory(root, 'org-default', home)
    await bindDirectory(nested, 'special-agent', home)

    expect((await resolveBinding(sibling, home))?.profile).toBe('org-default')
    expect((await resolveBinding(deep, home))?.profile).toBe('special-agent')

    await unbindDirectory(nested, home)
    expect((await resolveBinding(deep, home))?.profile).toBe('org-default')
  })

  it('supports explicit profileOverride and rejects uppercase or path-traversal names', async () => {
    const home = tempHome()
    const repo = join(home, 'repo')
    mkdirSync(repo, { recursive: true })
    await bindDirectory(repo, 'bound-one', home)

    expect(await resolveActiveProfile(repo, home, 'override')).toEqual({
      profile: 'override',
      source: 'override',
    })
    await expect(resolveActiveProfile(repo, home, '../escape')).rejects.toThrow(/Invalid profile name/)
    await expect(resolveActiveProfile(repo, home, 'MixedCase')).rejects.toThrow(/Invalid profile name/)
  })
})

describe('multi-profile plugin sessions', () => {
  it('fails closed when unbound, then connects without restart once bound', async () => {
    const home = tempHome()
    const repo = join(home, 'my-repo')
    mkdirSync(repo, { recursive: true })

    const server = new FakeServer({ agents: { [TOKEN]: { agentId: 'agent-1' } } })
    await server.start()
    onTestFinished(() => server.stop())

    // Store a token under profile `my-repo`, but do NOT bind the directory yet.
    const store = createTokenStore({ profile: 'my-repo', home, platform: 'win32' })
    await store.write(TOKEN)
    await upsertProfile('my-repo', { apiUrl: server.url }, home)

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const plugin = await startPlugin({
      env: {},
      home,
      transport: serverTransport,
      owner: process.pid,
      cwd: repo,
      log: () => undefined,
      // Use platform-agnostic file token store in tests (avoids touching OS keychain).
      resolveProfile: async () => {
        const active = await resolveActiveProfile(repo, home)
        if (!active) return null
        return {
          profile: active.profile,
          config: { apiUrl: (await readProfileApiUrl(active.profile, home)) ?? server.url, transport: 'websocket' },
          tokens: createTokenStore({ profile: active.profile, home, platform: 'win32' }),
        }
      },
    })
    onTestFinished(() => plugin.shutdown())

    const mcp = new Client({ name: 'test', version: '0.1.0' })
    await mcp.connect(clientTransport)
    onTestFinished(() => mcp.close())

    // 0. skaile_status before any tool call immediately reports not_bound.
    const initialStatus = await mcp.callTool({ name: 'skaile_status', arguments: {} })
    expect(String((initialStatus.content as { text: string }[])[0]?.text)).toContain('not_bound')

    // 1. Unbound -> fails closed with not_bound.
    const unboundResult = await mcp.callTool({ name: 'list_skaile_peers', arguments: {} })
    expect(unboundResult.isError).toBe(true)
    expect(String((unboundResult.content as { text: string }[])[0]?.text)).toContain('not_bound')

    // 2. Bind the directory -> reconnect succeeds without restarting the MCP server.
    await bindDirectory(repo, 'my-repo', home)
    const connectedResult = await mcp.callTool({ name: 'list_skaile_peers', arguments: {} })
    expect(connectedResult.isError).toBeFalsy()
    expect(plugin.client?.getProfile()).toBe('my-repo')
  })

  it('surfaces resolveProfile errors on reconnect instead of getting stuck connecting', async () => {
    const home = tempHome()
    const repo = join(home, 'broken-repo')
    mkdirSync(repo, { recursive: true })

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const plugin = await startPlugin({
      env: {},
      home,
      transport: serverTransport,
      owner: process.pid,
      cwd: repo,
      log: () => undefined,
      resolveProfile: async () => {
        throw new Error('corrupt bindings.json')
      },
    })
    onTestFinished(() => plugin.shutdown())

    const mcp = new Client({ name: 'test', version: '0.1.0' })
    await mcp.connect(clientTransport)
    onTestFinished(() => mcp.close())

    const reconnectResult = await mcp.callTool({ name: 'skaile_reconnect', arguments: {} })
    const text = String((reconnectResult.content as { text: string }[])[0]?.text)
    expect(text).toContain('corrupt bindings.json')
    expect(text).not.toContain('Connecting to Skaile')
  })

  it('runs two concurrent sessions on the same machine bound to different profiles without colliding', async () => {
    const home = tempHome()
    const repoA = join(home, 'repo-a')
    const repoB = join(home, 'repo-b')
    mkdirSync(repoA, { recursive: true })
    mkdirSync(repoB, { recursive: true })

    const server = new FakeServer({
      agents: {
        [TOKEN]: { agentId: 'agent-a' },
        [OTHER_TOKEN]: { agentId: 'agent-b' },
      },
    })
    await server.start()
    onTestFinished(() => server.stop())

    await createTokenStore({ profile: 'alpha', home, platform: 'win32' }).write(TOKEN)
    await upsertProfile('alpha', { apiUrl: server.url }, home)
    await bindDirectory(repoA, 'alpha', home)

    await createTokenStore({ profile: 'beta', home, platform: 'win32' }).write(OTHER_TOKEN)
    await upsertProfile('beta', { apiUrl: server.url }, home)
    await bindDirectory(repoB, 'beta', home)

    const startBoundSession = async (cwd: string) => {
      const [ct, st] = InMemoryTransport.createLinkedPair()
      const plugin = await startPlugin({
        env: {},
        home,
        transport: st,
        owner: process.pid,
        cwd,
        log: () => undefined,
        resolveProfile: async () => {
          const active = await resolveActiveProfile(cwd, home)
          if (!active) return null
          return {
            profile: active.profile,
            config: { apiUrl: (await readProfileApiUrl(active.profile, home)) ?? server.url, transport: 'websocket' },
            tokens: createTokenStore({ profile: active.profile, home, platform: 'win32' }),
          }
        },
      })
      const mcp = new Client({ name: 'test', version: '0.1.0' })
      await mcp.connect(ct)
      onTestFinished(async () => {
        await mcp.close()
        await plugin.shutdown()
      })
      return { plugin, mcp }
    }

    const sessionA = await startBoundSession(repoA)
    const sessionB = await startBoundSession(repoB)

    const statusA = await sessionA.mcp.callTool({ name: 'list_skaile_peers', arguments: {} })
    const statusB = await sessionB.mcp.callTool({ name: 'list_skaile_peers', arguments: {} })
    expect(statusA.isError).toBeFalsy()
    expect(statusB.isError).toBeFalsy()

    expect(sessionA.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-a' })
    expect(sessionB.plugin.client?.getStatus()).toMatchObject({ state: 'connected', remoteAgentId: 'agent-b' })
    expect(sessionA.plugin.client?.getProfile()).toBe('alpha')
    expect(sessionB.plugin.client?.getProfile()).toBe('beta')
  })
})

describe('CLI multi-profile commands', () => {
  it('supports connect <profile>, bind, list, unbind, and disconnect <profile>', async () => {
    const home = tempHome()
    const repoA = join(home, 'repo-a')
    const repoB = join(home, 'repo-b')
    mkdirSync(repoA, { recursive: true })
    mkdirSync(repoB, { recursive: true })

    const stores = new Map<string, MemoryTokenStore>()
    const makeIo = (cwd: string, stdin = ''): { io: CliIo; out: string[] } => {
      const out: string[] = []
      return {
        out,
        io: {
          readStdin: async () => stdin,
          readSecretLine: () => null,
          write: (text) => out.push(text),
          tokenStoreFor: (profile) => {
            let store = stores.get(profile)
            if (!store) {
              store = new MemoryTokenStore(null)
              stores.set(profile, store)
            }
            return store
          },
          cliPath: '/plugin/dist/cli.cjs',
          cwd,
          home,
          env: {},
        },
      }
    }

    // 1. connect work in repoA -> stores token and binds repoA
    const c1 = makeIo(repoA, `${TOKEN}\n`)
    expect(await runCli(['connect', 'work'], c1.io)).toBe(0)
    expect(stores.get('work')?.token).toBe(TOKEN)
    expect((await resolveBinding(repoA, home))?.profile).toBe('work')
    expect(await resolveBinding(repoB, home)).toBeNull()

    // 2. bind work to repoB
    const b1 = makeIo(repoB)
    expect(await runCli(['bind', 'work'], b1.io)).toBe(0)
    expect((await resolveBinding(repoB, home))?.profile).toBe('work')

    // 3. list shows profiles and active binding without ever printing the token
    const l1 = makeIo(repoA)
    expect(await runCli(['list'], l1.io)).toBe(0)
    const listOut = l1.out.join('')
    expect(listOut).toContain('work (token stored')
    expect(listOut).toContain('<-- active for cwd')
    expect(listOut).not.toContain('skr_')

    // 4. unbind repoB
    const u1 = makeIo(repoB)
    expect(await runCli(['unbind'], u1.io)).toBe(0)
    expect(await resolveBinding(repoB, home)).toBeNull()
    expect((await resolveBinding(repoA, home))?.profile).toBe('work')

    // 5. disconnect without args in an unbound directory fails closed and preserves other profiles
    const unboundDisconnect = makeIo(repoB)
    expect(await runCli(['disconnect'], unboundDisconnect.io)).toBe(1)
    expect(unboundDisconnect.out.join('')).toContain('not bound')
    expect(stores.get('work')?.token).toBe(TOKEN)

    // 6. connect with an invalid --api-url= fails before storing any token
    const badUrl = makeIo(repoB, `${OTHER_TOKEN}\n`)
    expect(await runCli(['connect', 'bad', '--api-url=http://insecure.example'], badUrl.io)).toBe(1)
    expect(stores.get('bad')).toBeUndefined()

    // 7. disconnect work removes token, profile, and remaining binding
    const d1 = makeIo(repoA)
    expect(await runCli(['disconnect', 'work'], d1.io)).toBe(0)
    expect(stores.get('work')?.token).toBeNull()
    expect(await readProfiles(home)).toEqual({})
    expect(await resolveBinding(repoA, home)).toBeNull()
  })

  it('supports harness-scoped bindings in the same directory and CLI --harness flags', async () => {
    const home = tempHome()
    const repo = join(home, 'shared-repo')
    const sub = join(repo, 'backend')
    mkdirSync(sub, { recursive: true })

    const stores = new Map<string, MemoryTokenStore>()
    const makeIo = (cwd: string, stdin = ''): { io: CliIo; out: string[] } => {
      const out: string[] = []
      return {
        out,
        io: {
          readStdin: async () => stdin,
          readSecretLine: () => null,
          write: (text) => out.push(text),
          tokenStoreFor: (profile) => {
            let store = stores.get(profile)
            if (!store) {
              store = new MemoryTokenStore(null)
              stores.set(profile, store)
            }
            return store
          },
          cliPath: '/plugin/dist/cli.cjs',
          cwd,
          home,
          env: {},
        },
      }
    }

    // Bind antigravity and claude-code to different profiles in the SAME repo.
    expect(await runCli(['connect', 'agy-prof', '--harness', 'antigravity'], makeIo(repo, `${TOKEN}\n`).io)).toBe(0)
    expect(await runCli(['connect', 'cc-prof', '--harness=claude-code'], makeIo(repo, `${OTHER_TOKEN}\n`).io)).toBe(0)

    expect(await resolveActiveProfile(sub, home, { harnessKind: 'antigravity' })).toMatchObject({
      profile: 'agy-prof',
      source: 'binding',
      harnessKind: 'antigravity',
    })
    expect(await resolveActiveProfile(sub, home, { harnessKind: 'claude-code' })).toMatchObject({
      profile: 'cc-prof',
      source: 'binding',
      harnessKind: 'claude-code',
    })
    // Unbound harness in the same directory fails closed!
    expect(await resolveActiveProfile(sub, home, { harnessKind: 'codex' })).toBeNull()

    // `list --harness antigravity` marks only the antigravity binding active.
    const listOut = makeIo(sub)
    expect(await runCli(['list', '--harness', 'antigravity'], listOut.io)).toBe(0)
    const text = listOut.out.join('')
    expect(text).toContain('[antigravity] -> agy-prof  <-- active for cwd')
    expect(text).toContain('[claude-code] -> cc-prof')

    // Unbinding one harness leaves the other untouched.
    expect(await runCli(['unbind', '--harness', 'antigravity'], makeIo(repo).io)).toBe(0)
    expect(await resolveActiveProfile(sub, home, { harnessKind: 'antigravity' })).toBeNull()
    expect((await resolveActiveProfile(sub, home, { harnessKind: 'claude-code' }))?.profile).toBe('cc-prof')
  })
})

describe('MCP server --profile arg parsing and multi-profile inbox aggregation', () => {
  it('parses --profile <name> and --profile=<name>, rejecting unknown or invalid args', () => {
    expect(parseMcpServerArgs([])).toEqual({})
    expect(parseMcpServerArgs(['--profile', 'ops-agent'])).toEqual({ profile: 'ops-agent' })
    expect(parseMcpServerArgs(['--profile=dev-agent'])).toEqual({ profile: 'dev-agent' })
    expect(() => parseMcpServerArgs(['--profile'])).toThrow(/Missing profile name/)
    expect(() => parseMcpServerArgs(['--profile', 'BadCase'])).toThrow(/Invalid profile name/)
    expect(() => parseMcpServerArgs(['--unknown'])).toThrow(/Unknown MCP server option/)
  })

  it('aggregates live inbox counts across profile-scoped MCP servers sharing one parent process', () => {
    const dir = tempHome()
    writeInboxState({ questions: 1, messages: 2 }, 4242, dir, process.pid, 'ops')
    writeInboxState({ questions: 2, messages: 1 }, 4242, dir, process.pid, 'dev')

    const total = readAllInboxStates(4242, dir, () => true)
    expect(total).toMatchObject({ questions: 3, messages: 3, pid: process.pid })
  })
})
