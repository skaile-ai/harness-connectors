import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { bindDirectory, configDir, readClaim, upsertProfile } from '@skaile/harness-core'
import { expect, it, vi } from 'vitest'
import { FakeServer } from '../../core/test/fake-server.js'
import { TOKEN } from '../../core/test/helpers.js'
import { startCodexPlugin } from '../src/plugin.js'
import { INBOX_REMINDER, type QueueWake } from '../src/queue.js'

it('routes a fixed queue reminder and the inbox to the bound thread, with a prompt fallback', async () => {
  const home = await mkdtemp(join(tmpdir(), 'skaile-codex-'))
  const cwd = join(home, 'workspace')
  const profile = `test-${randomUUID()}`
  const threadId = randomUUID()
  const otherThreadId = randomUUID()
  const peer = { sessionId: 'peer-codex', name: 'Test peer', online: true }
  const fake = await new FakeServer({ agents: { [TOKEN]: { agentId: 'codex-agent' } }, peers: [peer] }).start()
  const queue = vi.fn<QueueWake>().mockRejectedValue(new Error('queue down'))
  const log = vi.fn()
  const [hostTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const plugin = await startCodexPlugin({ transport: serverTransport, queue, log, home })
  const mcp = new Client({ name: 'codex-test', version: '0.1.0' })
  const call = (name: string, id = threadId, args = {}, meta = {}) =>
    mcp.callTool({ name, arguments: args, _meta: { threadId: id, ...meta } })
  const hook = (id = threadId, dir = cwd, meta = {}) => call('skaile_prompt_hook', id, { cwd: dir }, meta)

  try {
    await mcp.connect(hostTransport)
    await mkdir(cwd)
    const tokenDir = join(configDir(home), 'profiles', profile)
    await mkdir(tokenDir, { recursive: true })
    await writeFile(join(tokenDir, 'token'), TOKEN, { mode: 0o600 })
    await bindDirectory(cwd, 'generic-profile', home)
    await bindDirectory(cwd, profile, home, { harnessKind: 'codex' })
    await upsertProfile(profile, { apiUrl: fake.url }, home)

    await hook(threadId, cwd, { callId: 'model-call' })
    expect(await call('list_skaile_peers')).toMatchObject({ isError: true })
    expect(fake.connections).toHaveLength(0)
    expect(await hook()).toMatchObject({ content: [{ text: '{}' }] })
    expect(await call('list_skaile_peers')).toMatchObject({ content: [{ text: expect.stringContaining(peer.name) }] })
    const conn = await fake.until(() => fake.live('codex-agent'))
    expect(conn.hello).toMatchObject({ harnessKind: 'codex' })
    expect(conn.hello?.takeover).toBeUndefined()
    expect(readClaim(profile, home)?.pid).toBe(process.pid)

    const question = fake.askHarness(conn, peer.sessionId, 'Test question from the peer')
    fake.sendHarness(conn, peer.sessionId, 'Test message from the peer')
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('Codex queue failed')))
    expect(queue).toHaveBeenCalledTimes(1)
    expect(queue).toHaveBeenCalledWith(
      { id: threadId, cwd: expect.stringMatching(/workspace$/) },
      expect.any(AbortSignal),
    )
    expect(await hook(otherThreadId)).toMatchObject({ content: [{ text: '{}' }] })
    expect(await call('check_skaile_inbox', otherThreadId)).toMatchObject({ isError: true })
    expect(await hook()).toMatchObject({ content: [{ text: expect.stringContaining(INBOX_REMINDER) }] })
    expect(await hook()).toMatchObject({ content: [{ text: '{}' }] })

    expect(await call('check_skaile_inbox')).toMatchObject({
      content: [{ text: expect.stringMatching(/> Test question from the peer[\s\S]*> Test message from the peer/) }],
    })
    expect(
      await call('answer_skaile', threadId, { exchangeId: question.exchangeId, text: 'Test answer' }),
    ).toMatchObject({ content: [{ text: expect.stringContaining('Skaile accepted the answer') }] })
    expect(await call('check_skaile_inbox')).toMatchObject({
      content: [{ text: 'No questions or messages from Skaile agents are waiting.' }],
    })
    expect(await hook(threadId, home)).toMatchObject({ content: [{ text: '{}' }] })
    expect(await call('skaile_status')).toMatchObject({ isError: true })
    expect(readClaim(profile, home)).toBeNull()
  } finally {
    await mcp.close()
    await plugin.shutdown()
    await fake.stop()
    await rm(home, { recursive: true, force: true })
  }
})
