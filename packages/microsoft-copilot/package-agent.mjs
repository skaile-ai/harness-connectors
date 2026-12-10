import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { strToU8, zipSync } from 'fflate'

const source = new URL('./appPackage/', import.meta.url)
const guid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const usage = `Usage: npm run package -w packages/microsoft-copilot -- \
  --app-id <Microsoft app GUID> --mcp-url <HTTPS Skaile MCP URL> \
  --oauth-reference-id <Microsoft OAuth registration ID> [--output <ZIP path>]`

async function main() {
  const { values } = parseArgs({
    options: {
      'app-id': { type: 'string' },
      'mcp-url': { type: 'string' },
      'oauth-reference-id': { type: 'string' },
      output: { type: 'string', default: 'dist/skaile-copilot.zip' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(usage)
    return
  }

  const appId = values['app-id'] ?? ''
  const oauthReferenceId = values['oauth-reference-id'] ?? ''
  if (!guid.test(appId)) {
    throw new Error('--app-id must be the Microsoft app GUID.')
  }
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(oauthReferenceId) || oauthReferenceId.startsWith('skr_')) {
    throw new Error('--oauth-reference-id must be the OAuth client registration ID from the Teams Developer Portal.')
  }
  const mcpUrl = URL.parse(values['mcp-url'] ?? '')
  if (
    mcpUrl?.protocol !== 'https:' ||
    mcpUrl.username ||
    mcpUrl.password ||
    mcpUrl.href.includes('?') ||
    mcpUrl.href.includes('#') ||
    !/\/mcp\/o\/[^/]+$/.test(mcpUrl.pathname)
  ) {
    throw new Error(
      '--mcp-url must be a Skaile HTTPS endpoint ending in /mcp/o/<orgSlug>, without credentials, query, or fragment.',
    )
  }

  const [manifest, agent, catalog, packageMetadata, color, outline] = await Promise.all([
    readFile(new URL('manifest.json', source), 'utf8').then(JSON.parse),
    readFile(new URL('declarativeAgent.json', source)),
    readFile(new URL('mcp-tools.json', source), 'utf8').then(JSON.parse),
    readFile(new URL('./package.json', import.meta.url), 'utf8').then(JSON.parse),
    readFile(new URL('color.png', source)),
    readFile(new URL('outline.png', source)),
  ])
  const plugin = {
    $schema: 'https://developer.microsoft.com/json-schemas/copilot/plugin/v2.4/schema.json',
    schema_version: 'v2.4',
    name_for_human: 'Skaile Agent Messaging',
    description_for_human: 'Ask and message linked Skaile agents.',
    description_for_model: 'Talk to the agents linked to the signed-in user’s Skaile assistant.',
    namespace: 'skaileMessaging',
    functions: catalog.tools.map(({ name, description }) => ({ name, description })),
    runtimes: [
      {
        type: 'RemoteMCPServer',
        auth: { type: 'OAuthPluginVault', reference_id: oauthReferenceId },
        spec: { url: mcpUrl.href, mcp_tool_description: { file: 'mcp-tools.json' } },
        run_for_functions: catalog.tools.map(({ name }) => name),
      },
    ],
  }

  const json = (object) => strToU8(`${JSON.stringify(object, null, 2)}\n`)
  const archive = zipSync({
    'manifest.json': json({
      ...manifest,
      id: appId,
      version: packageMetadata.version,
      validDomains: [mcpUrl.hostname],
      copilotAgents: {
        declarativeAgents: [{ id: `skaile${appId.toLowerCase().replaceAll('-', '')}`, file: 'declarativeAgent.json' }],
      },
    }),
    'declarativeAgent.json': agent,
    'ai-plugin.json': json(plugin),
    'mcp-tools.json': json(catalog),
    'color.png': color,
    'outline.png': outline,
  })
  const output = resolve(values.output)
  await mkdir(dirname(output), { recursive: true })
  await writeFile(output, archive)
  console.log(output)
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
