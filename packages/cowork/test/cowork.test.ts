import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import {
  bindDirectory,
  bindPool,
  createTokenStore,
  readProfileApiUrl,
  startPlugin,
  upsertProfile,
} from '@skaile/harness-core'
import { describe, expect, it, onTestFinished } from 'vitest'
import { FakeServer } from '../../core/test/fake-server.js'
import { TOKEN } from '../../core/test/helpers.js'
import { SETUP_TOOL_DEFINITION, SETUP_TOOL_NAME, setupInstructions } from '../src/setup-tool.js'
import { CLIENT_VERSION, HARNESS_KIND, HARNESS_NAME } from '../src/version.js'
import { resolveBoundProfile, resolveCoworkDirs } from '../src/workspace.js'

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const noParent = () => null

describe('resolveCoworkDirs', () => {
  it('without roots, tries the cwd, then the parent cwd, then the home folder', async () => {
    const dirs = await resolveCoworkDirs({ cwd: '/a', ppid: 42, home: '/h', readParentCwd: () => '/p' })
    expect(dirs).toEqual(['/a', '/p', '/h'])
  })

  it('drops duplicates and a parent cwd it cannot read', async () => {
    const dirs = await resolveCoworkDirs({ cwd: '/h', ppid: 42, home: '/h', readParentCwd: noParent })
    expect(dirs).toEqual(['/h'])
  })

  it('uses only the MCP roots when the client advertises them', async () => {
    const home = tempDir('skaile-cowork-roots-')
    const attached = join(home, 'attached')
    mkdirSync(attached)
    const [ct, st] = InMemoryTransport.createLinkedPair()
    const plugin = await startPlugin({
      env: {},
      home,
      harnessKind: HARNESS_KIND,
      enableClaudeChannel: false,
      transport: st,
      owner: process.pid,
      cwd: home,
      log: () => undefined,
      resolveProfile: async () => null,
    })
    const client = new Client({ name: 'cowork-test', version: '0.1.0' }, { capabilities: { roots: {} } })
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [{ uri: pathToFileURL(attached).href }],
    }))
    await client.connect(ct)
    onTestFinished(async () => {
      await client.close()
      await plugin.shutdown()
    })
    const dirs = await resolveCoworkDirs({
      server: plugin.server as Server,
      cwd: '/elsewhere',
      ppid: 42,
      home,
      readParentCwd: () => '/parent',
    })
    expect(dirs).toEqual([attached])
  })
})

describe('resolveBoundProfile', () => {
  it('fails closed when no folder is bound', async () => {
    const home = tempDir('skaile-cowork-home-')
    expect(await resolveBoundProfile([join(home, 'x'), home], home)).toBeNull()
  })

  it('takes a --harness cowork binding over a generic one at the same folder', async () => {
    const home = tempDir('skaile-cowork-home-')
    const repo = join(home, 'repo')
    mkdirSync(repo)
    await bindDirectory(repo, 'generic', home)
    await bindDirectory(repo, 'cowork-work', home, { harnessKind: HARNESS_KIND })
    const bound = await resolveBoundProfile([repo], home)
    expect(bound?.active.profile).toBe('cowork-work')
    expect(bound?.dir).toBe(repo)
  })

  it('falls back to a home-folder binding as the machine-wide Cowork default', async () => {
    const home = tempDir('skaile-cowork-home-')
    await bindDirectory(home, 'cowork-default', home, { harnessKind: HARNESS_KIND })
    const bound = await resolveBoundProfile(['/', home], home)
    expect(bound?.active.profile).toBe('cowork-default')
  })

  it('refuses a pool and says how to give Cowork its own profile', async () => {
    const home = tempDir('skaile-cowork-home-')
    const repo = join(home, 'repo')
    mkdirSync(repo)
    await bindPool(repo, ['alpha', 'beta'], home)
    await expect(resolveBoundProfile([repo], home)).rejects.toThrow(/--harness cowork/)
  })
})

describe('skaile_setup', () => {
  it('prints the terminal commands with the real CLI path and never asks for a token here', () => {
    const result = setupInstructions({
      cliPath: '/Users/me/Library/Application Support/Claude/plugins/skaile-cowork/dist/cli.cjs',
      dirs: ['/Users/me/work', '/Users/me'],
      boundProfile: null,
    })
    const text = result.content[0]?.text ?? ''
    expect(text).toContain(
      'node "/Users/me/Library/Application Support/Claude/plugins/skaile-cowork/dist/cli.cjs" connect <name> --no-bind',
    )
    expect(text).toContain('bind <name> "/Users/me/work" --harness cowork')
    expect(text).toContain('disconnect <name>')
    expect(text).toContain('not bound')
    expect(text).not.toMatch(/skr_[a-z0-9]/i)
  })

  it('names the bound profile', () => {
    const text = setupInstructions({ cliPath: '/p/cli.cjs', dirs: ['/w'], boundProfile: 'cowork' }).content[0]?.text
    expect(text).toContain('bound to the Skaile profile "cowork"')
  })
})

describe('Cowork MCP server', () => {
  it('connects as harness cowork, serves skaile_setup and advertises no Claude channel', async () => {
    const home = tempDir('skaile-cowork-e2e-')
    const repo = join(home, 'workspace')
    mkdirSync(repo)
    const server = new FakeServer({
      agents: { [TOKEN]: { agentId: 'cowork-agent-1' } },
      peers: [{ sessionId: 'sess-1', name: 'Platform Lead', online: true }],
    })
    await server.start()
    onTestFinished(() => server.stop())
    await createTokenStore({ profile: 'cowork', home, platform: 'win32' }).write(TOKEN)
    await upsertProfile('cowork', { apiUrl: server.url }, home)
    await bindDirectory(repo, 'cowork', home, { harnessKind: HARNESS_KIND })

    const [ct, st] = InMemoryTransport.createLinkedPair()
    const plugin = await startPlugin({
      env: {},
      home,
      harnessKind: HARNESS_KIND,
      harnessName: HARNESS_NAME,
      clientVersion: CLIENT_VERSION,
      enableClaudeChannel: false,
      instructions: 'cowork instructions',
      extraTools: [SETUP_TOOL_DEFINITION],
      onExtraToolCall: async () => setupInstructions({ cliPath: '/p/cli.cjs', dirs: [repo], boundProfile: 'cowork' }),
      transport: st,
      owner: process.pid,
      cwd: repo,
      log: () => undefined,
      resolveProfile: async () => {
        const bound = await resolveBoundProfile([repo], home)
        if (!bound) return null
        return {
          profile: bound.active.profile,
          config: {
            apiUrl: (await readProfileApiUrl(bound.active.profile, home)) ?? server.url,
            transport: 'websocket',
          },
          tokens: createTokenStore({ profile: bound.active.profile, home, platform: 'win32' }),
        }
      },
    })
    const mcp = new Client({ name: 'cowork-test', version: '0.1.0' })
    await mcp.connect(ct)
    onTestFinished(async () => {
      await mcp.close()
      await plugin.shutdown()
    })

    expect(mcp.getServerCapabilities()?.experimental).toBeUndefined()
    expect(mcp.getInstructions()).toBe('cowork instructions')
    const names = (await mcp.listTools()).tools.map((tool) => tool.name)
    expect(names).toContain(SETUP_TOOL_NAME)
    expect(names).toContain('check_skaile_inbox')

    const setup = await mcp.callTool({ name: SETUP_TOOL_NAME, arguments: {} })
    expect(String((setup.content as { text: string }[])[0]?.text)).toContain('--harness cowork')

    const peers = await mcp.callTool({ name: 'list_skaile_peers', arguments: {} })
    expect(peers.isError).toBeFalsy()
    const conn = await server.until(() => server.connections.find((c) => c.welcomed))
    expect(conn.hello?.harnessKind).toBe('cowork')

    // No channel: a question from Skaile waits in the inbox.
    const ask = server.askHarness(conn, 'sess-1', 'Is Cowork listening?')
    let inbox = ''
    for (let attempt = 0; attempt < 100 && !inbox.includes(ask.exchangeId); attempt += 1) {
      const result = await mcp.callTool({ name: 'check_skaile_inbox', arguments: {} })
      inbox = String((result.content as { text: string }[])[0]?.text)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(inbox).toContain(ask.exchangeId)
    expect(inbox).toContain('Is Cowork listening?')
  })
})
