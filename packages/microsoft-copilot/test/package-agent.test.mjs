import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strFromU8, unzipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../package-agent.mjs', import.meta.url))
const appId = '406d9c31-36b8-42cc-947a-7b6aa0e6464f'
const oauthReferenceId = 'registration-for-test'
const mcpUrl = 'https://api.example.test/api/mcp/o/pilot'
let tempDir

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'skaile-copilot-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

describe('Copilot agent package', () => {
  it('builds a sideload ZIP with a vault reference and only the four pinned tools', () => {
    const output = join(tempDir, 'agent package.zip')
    execFileSync(process.execPath, [
      script,
      '--app-id',
      appId,
      '--mcp-url',
      mcpUrl,
      '--oauth-reference-id',
      oauthReferenceId,
      '--output',
      output,
    ])
    const files = unzipSync(readFileSync(output))
    expect(Object.keys(files).sort()).toEqual([
      'ai-plugin.json',
      'color.png',
      'declarativeAgent.json',
      'manifest.json',
      'mcp-tools.json',
      'outline.png',
    ])
    const readManifest = (name) => JSON.parse(strFromU8(files[name]))
    const manifest = readManifest('manifest.json')
    expect(manifest.id).toBe(appId)
    expect(manifest.validDomains).toEqual(['api.example.test'])
    for (const [file, size] of [
      [manifest.icons.color, 192],
      [manifest.icons.outline, 32],
    ]) {
      const png = Buffer.from(files[file])
      expect(png.toString('ascii', 12, 16)).toBe('IHDR')
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size])
    }

    const agent = readManifest(manifest.copilotAgents.declarativeAgents[0].file)
    const plugin = readManifest(agent.actions[0].file)
    const [runtime] = plugin.runtimes
    expect(runtime.type).toBe('RemoteMCPServer')
    expect(runtime.auth).toEqual({ type: 'OAuthPluginVault', reference_id: oauthReferenceId })
    expect(runtime.spec.url).toBe(mcpUrl)
    const names = ['list_peers', 'ask_session', 'send_to_session', 'get_operation']
    const { tools } = readManifest(runtime.spec.mcp_tool_description.file)
    expect(tools.map((tool) => tool.name)).toEqual(names)
    expect(plugin.functions.map((tool) => tool.name)).toEqual(names)
    expect(runtime.run_for_functions).toEqual(names)
    expect(tools.find((tool) => tool.name === 'ask_session').inputSchema.required).toEqual([
      'peerSessionId',
      'question',
    ])
    expect(tools.find((tool) => tool.name === 'send_to_session').inputSchema.required).toEqual([
      'peerSessionId',
      'message',
    ])
  })

  it.each([
    ['http://api.example.test/mcp/o/pilot', oauthReferenceId],
    ['https://username:password@api.example.test/mcp/o/pilot', oauthReferenceId],
    [`${mcpUrl}?key=secret`, oauthReferenceId],
    [`${mcpUrl}#fragment`, oauthReferenceId],
    ['https://api.example.test/mcp', oauthReferenceId],
    [mcpUrl, ''],
    [mcpUrl, 'skr_example'],
  ])('rejects invalid packaging configuration without writing an archive', (url, reference) => {
    const { status, stderr } = spawnSync(
      process.execPath,
      [
        script,
        '--app-id',
        appId,
        '--mcp-url',
        url,
        '--oauth-reference-id',
        reference,
        '--output',
        join(tempDir, 'invalid.zip'),
      ],
      { encoding: 'utf8' },
    )
    expect(status).toBe(1)
    expect(stderr).toMatch(/--(mcp-url|oauth-reference-id) must be/)
    expect(stderr).not.toContain('secret')
    expect(stderr).not.toContain('password')
    expect(readdirSync(tempDir)).toEqual([])
  })
})
