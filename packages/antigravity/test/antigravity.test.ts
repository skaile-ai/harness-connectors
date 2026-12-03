import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  bindDirectory,
  bindPool,
  createTokenStore,
  readProfileApiUrl,
  resolveActiveProfile,
  startPlugin,
  upsertProfile,
} from '@skaile/harness-core'
import { describe, expect, it, onTestFinished } from 'vitest'
import { FakeServer } from '../../core/test/fake-server.js'
import { TOKEN } from '../../core/test/helpers.js'
import { resolveBoundProfile } from '../src/bound-profile.js'
import { evaluatePreInvocation, evaluateStop } from '../src/hook-logic.js'
import { CLIENT_VERSION, HARNESS_KIND } from '../src/version.js'
import { InboundWaiter, WAIT_TOOL_DEFINITION, WAIT_TOOL_NAME } from '../src/wait-tool.js'
import { resolveWorkspaceDirs } from '../src/workspace-cwd.js'

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('Antigravity wait_for_skaile_message tool', () => {
  it('blocks until a Skaile ask arrives, wakes with exchangeId, and supports answering', async () => {
    const home = tempDir('skaile-agy-home-')
    const repo = join(home, 'workspace')
    mkdirSync(repo, { recursive: true })

    const server = new FakeServer({
      agents: { [TOKEN]: { agentId: 'agy-agent-1' } },
      peers: [{ sessionId: 'sess-1', name: 'Platform Lead', online: true }],
    })
    await server.start()
    onTestFinished(() => server.stop())

    await createTokenStore({ profile: 'agy-work', home, platform: 'win32' }).write(TOKEN)
    await upsertProfile('agy-work', { apiUrl: server.url }, home)
    await bindDirectory(repo, 'agy-work', home)

    const waiter = new InboundWaiter()
    const [ct, st] = InMemoryTransport.createLinkedPair()
    const plugin = await startPlugin({
      env: {},
      home,
      harnessKind: HARNESS_KIND,
      harnessName: 'Antigravity',
      clientVersion: CLIENT_VERSION,
      enableClaudeChannel: false,
      extraTools: [WAIT_TOOL_DEFINITION],
      onExtraToolCall: async (name, args, { client, inbox }) => {
        if (name === WAIT_TOOL_NAME) {
          return waiter.wait(client, inbox, args)
        }
        return { content: [{ type: 'text', text: 'unknown' }], isError: true }
      },
      onInboxEntry: (entry, inbox) => waiter.notify(entry, inbox),
      transport: st,
      owner: process.pid,
      cwd: repo,
      log: () => undefined,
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
    const mcp = new Client({ name: 'antigravity-test', version: '0.1.0' })
    await mcp.connect(ct)
    onTestFinished(async () => {
      waiter.dispose()
      await mcp.close()
      await plugin.shutdown()
    })

    // Lists wait_for_skaile_message alongside the 7 core tools, and does NOT advertise claude/channel.
    const listed = await mcp.listTools()
    expect(listed.tools.map((t) => t.name)).toContain(WAIT_TOOL_NAME)
    expect(mcp.getServerCapabilities()?.experimental).toBeUndefined()

    // Start waiting in the background (connects to Skaile and blocks).
    const waitingPromise = mcp.callTool({ name: WAIT_TOOL_NAME, arguments: { timeoutSeconds: 10 } })

    const conn = await server.until(() => server.connections.find((c) => c.welcomed))
    expect(conn.hello?.harnessKind).toBe('antigravity')

    // Skaile agent asks Antigravity a question.
    const ask = server.askHarness(conn, 'sess-1', 'Is the Antigravity plugin ready?')

    const woken = await waitingPromise
    expect(woken.isError).toBeFalsy()
    const text = String((woken.content as { text: string }[])[0]?.text)
    expect(text).toContain(ask.exchangeId)
    expect(text).toContain('Is the Antigravity plugin ready?')

    // Answer the question with answer_skaile.
    const answered = await mcp.callTool({
      name: 'answer_skaile',
      arguments: { exchangeId: ask.exchangeId, text: 'Yes, ready and tested!' },
    })
    expect(answered.isError).toBeFalsy()
    const answerFrame = await server.until(() =>
      conn.received.find((f) => f.type === 'answer' && f.exchangeId === ask.exchangeId),
    )
    expect(answerFrame).toMatchObject({ type: 'answer', exchangeId: ask.exchangeId, text: 'Yes, ready and tested!' })
  })

  it('rejects invalid timeoutSeconds arguments', async () => {
    const waiter = new InboundWaiter()
    const res = await waiter.wait({} as never, {} as never, { timeoutSeconds: -5 })
    expect(res.isError).toBe(true)
    expect(String((res.content as { text: string }[])[0]?.text)).toContain('invalid_argument')
  })
})

describe('Antigravity PreInvocation and Stop hooks', () => {
  it('injects a systemMessage once per inbox update and deduplicates repeated turns', () => {
    const dir = tempDir('skaile-agy-hooks-')
    const state = { questions: 1, messages: 0, pid: process.pid, updatedAt: '2026-12-01T00:00:00.000Z' }

    const first = evaluatePreInvocation({ conversationId: 'conv-1' }, state, { dir, alive: () => true })
    expect(first.injectSteps).toHaveLength(1)
    expect(first.injectSteps?.[0]?.systemMessage.systemMessage).toContain('1 unanswered question')

    // Same state on next turn -> no duplicate injection.
    const second = evaluatePreInvocation({ conversationId: 'conv-1' }, state, { dir, alive: () => true })
    expect(second).toEqual({})

    // New message arrives -> injects again.
    const updated = { ...state, messages: 1, updatedAt: '2026-12-01T00:01:00.000Z' }
    const third = evaluatePreInvocation({ conversationId: 'conv-1' }, updated, { dir, alive: () => true })
    expect(third.injectSteps?.[0]?.systemMessage.systemMessage).toContain('1 unanswered question and 1 unread message')
  })

  it('continues once on Stop when open questions exist, deduplicates across turns, and never loops', () => {
    const dir = tempDir('skaile-agy-stop-')
    const state = { questions: 2, messages: 0, pid: process.pid, updatedAt: '2026-12-01T00:00:00.000Z' }

    expect(
      evaluateStop({ conversationId: 'conv-1', terminationReason: 'NO_TOOL_CALL' }, state, { dir, alive: () => true }),
    ).toMatchObject({ decision: 'continue' })
    // Same unanswered state on a later turn in the same conversation -> does not nag repeatedly.
    expect(
      evaluateStop({ conversationId: 'conv-1', terminationReason: 'NO_TOOL_CALL' }, state, { dir, alive: () => true }),
    ).toEqual({})
    // Never loops when continuationActive is true.
    expect(
      evaluateStop({ conversationId: 'conv-2', terminationReason: 'NO_TOOL_CALL', continuationActive: true }, state, {
        dir,
        alive: () => true,
      }),
    ).toEqual({})
    // Never blocks user cancellation or errors.
    expect(
      evaluateStop({ conversationId: 'conv-2', terminationReason: 'USER_CANCELED' }, state, { dir, alive: () => true }),
    ).toEqual({})
    // Messages without open questions do not force continuation.
    expect(
      evaluateStop(
        { conversationId: 'conv-2', terminationReason: 'NO_TOOL_CALL' },
        { ...state, questions: 0, messages: 3 },
        { dir, alive: () => true },
      ),
    ).toEqual({})
  })
})

describe('Antigravity plugin manifest and configs', () => {
  it('declares valid plugin.json, mcp_config.json, and hooks.json', () => {
    const root = new URL('..', import.meta.url)
    const manifest = JSON.parse(readFileSync(new URL('plugin.json', root), 'utf8'))
    const mcp = JSON.parse(readFileSync(new URL('mcp_config.json', root), 'utf8'))
    const hooks = JSON.parse(readFileSync(new URL('hooks.json', root), 'utf8'))

    expect(manifest.name).toBe('skaile')
    expect(mcp.mcpServers.skaile.args).toEqual([`${'$'}{PLUGIN_ROOT}/dist/mcp-server.cjs`])
    expect(mcp.mcpServers.skaile.tools.wait_for_skaile_message.background).toBe('always')
    expect(hooks['skaile-inbox'].PreInvocation[0].command).toBe('node ./dist/pre-invocation-hook.cjs')
    expect(hooks['skaile-inbox'].Stop[0].command).toBe('node ./dist/stop-hook.cjs')
  })
})

describe('Antigravity workspace directory resolution', () => {
  it('inspects parent process cwd when launched inside PLUGIN_ROOT', async () => {
    const dir = tempDir('skaile-agy-cwd-')
    const pluginRoot = join(dir, 'plugin')
    const workspace = join(dir, 'workspace')
    mkdirSync(pluginRoot, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    const resolved = await resolveWorkspaceDirs({
      cwd: pluginRoot,
      pluginRoot,
      ppid: 99999,
      readParentCwd: () => workspace,
    })
    expect(resolved).toEqual([workspace])
  })

  it('prefers MCP roots/list when the client advertises roots', async () => {
    const dir = tempDir('skaile-agy-roots-')
    const workspace = join(dir, 'workspace')
    mkdirSync(workspace, { recursive: true })

    const fakeServer = {
      getClientCapabilities: () => ({ roots: {} }),
      listRoots: async () => ({ roots: [{ uri: `file://${workspace}`, name: 'workspace' }] }),
    }
    const resolved = await resolveWorkspaceDirs({
      server: fakeServer as never,
      cwd: dir,
      pluginRoot: dir,
      readParentCwd: () => '/should/not/be/called',
    })
    expect(resolved).toEqual([workspace])
  })
})

describe('Antigravity and profile pools', () => {
  it('refuses a pool-bound folder and uses a harness-scoped profile bound beside the pool', async () => {
    const home = mkdtempSync(join(tmpdir(), 'skaile-ag-pool-'))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    const repo = join(home, 'repo')
    mkdirSync(repo)
    await bindPool(repo, ['alpha', 'beta'], home)
    await expect(resolveBoundProfile([repo], home)).rejects.toThrow(
      /bound to a pool of Skaile profiles \(alpha, beta\), which the Antigravity plugin does not support.*--harness antigravity/,
    )
    await bindDirectory(repo, 'ag', home, { harnessKind: HARNESS_KIND })
    expect(await resolveBoundProfile([repo], home)).toMatchObject({ active: { profile: 'ag', source: 'binding' } })
  })
})
