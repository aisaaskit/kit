import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import {
  MCP_PROTOCOL_VERSION,
  MCP_READONLY_TOOLS,
  buildCliArgvForMcpTool,
  buildMcpClientConfig,
  handleMcpRpcMessage,
  runCli,
  runMcpStdioServer,
} from '../index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('aisaas mcp read-only server & config commands', () => {
  it('generates client configs via `aisaas mcp config`', async () => {
    const claudeRes = await runCli(['mcp', 'config', '--client', 'claude', '--json'])
    expect(claudeRes.exitCode).toBe(EXIT_CODES.OK)
    const parsed = CliEnvelopeSchema.parse(JSON.parse(claudeRes.stdout))
    const data = parsed.data as {
      client: string
      install_command: string
      config: { mcpServers: { aisaaskit: { command: string; args: string[] } } }
      read_only_tools_count: number
    }
    expect(data.client).toBe('claude')
    expect(data.install_command).toContain('aisaaskit mcp serve')
    expect(data.config.mcpServers.aisaaskit).toEqual({
      command: 'aisaaskit',
      args: ['mcp', 'serve'],
    })
    expect(data.read_only_tools_count).toBe(MCP_READONLY_TOOLS.length)

    const codexRes = await runCli(['mcp', 'config', '--client', 'codex', '--json'])
    expect(codexRes.exitCode).toBe(EXIT_CODES.OK)
    const codexData = JSON.parse(codexRes.stdout).data as { toml_snippet: string }
    expect(codexData.toml_snippet).toContain('[mcp_servers.aisaaskit]')

    for (const clientName of ['antigravity', 'windsurf'] as const) {
      const clientRes = await runCli(['mcp', 'config', '--client', clientName, '--json'])
      expect(clientRes.exitCode).toBe(EXIT_CODES.OK)
      const clientData = JSON.parse(clientRes.stdout).data as {
        client: string
        config_path: string
        config: { mcpServers: { aisaaskit: { command: string; args: string[] } } }
      }
      expect(clientData.client).toBe(clientName)
      expect(clientData.config_path).toBeTruthy()
      expect(clientData.config.mcpServers.aisaaskit).toEqual({
        command: 'aisaaskit',
        args: ['mcp', 'serve'],
      })
    }
  })

  it('lists read-only probe tools in `aisaas mcp serve --dry-run --json`', async () => {
    const res = await runCli(['mcp', 'serve', '--dry-run', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const parsed = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    const data = parsed.data as {
      read_only_enforced: boolean
      tool_count: number
      tools: Array<{ name: string; command: string }>
    }
    expect(data.read_only_enforced).toBe(true)
    expect(data.tool_count).toBe(MCP_READONLY_TOOLS.length)
    expect(data.tools.map((t) => t.name)).toContain('aisaas_schema')
    expect(data.tools.map((t) => t.name)).toContain('aisaas_graph_export')
    expect(data.tools.map((t) => t.name)).toContain('aisaas_growth_audit')
  })

  it('handles initialize, tools/list, read-only tools/call, and blocks disallowed tools', async () => {
    const initResp = await handleMcpRpcMessage(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { cwd: process.cwd(), runCliFn: runCli },
    )
    expect(initResp?.result).toMatchObject({
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: { name: 'aisaaskit-mcp' },
    })

    const listResp = await handleMcpRpcMessage(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { cwd: process.cwd(), runCliFn: runCli },
    )
    const tools = (listResp?.result as { tools: Array<{ name: string }> }).tools
    expect(tools.length).toBe(MCP_READONLY_TOOLS.length)

    const callResp = await handleMcpRpcMessage(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'aisaas_schema',
          arguments: { query: 'mcp' },
        },
      },
      { cwd: process.cwd(), runCliFn: runCli },
    )
    const callResult = callResp?.result as {
      isError: boolean
      content: Array<{ type: string; text: string }>
    }
    expect(callResult.isError).toBe(false)
    const envelope = CliEnvelopeSchema.parse(JSON.parse(callResult.content[0].text))
    expect(envelope.ok).toBe(true)

    const blockedResp = await handleMcpRpcMessage(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'aisaas_deploy_push', arguments: { app: 'demo' } },
      },
      { cwd: process.cwd(), runCliFn: runCli },
    )
    expect(blockedResp?.error?.code).toBe(-32602)
    expect(blockedResp?.error?.message).toContain('read-only')

    const missingArgResp = await handleMcpRpcMessage(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'aisaas_graph_query', arguments: {} },
      },
      { cwd: process.cwd(), runCliFn: runCli },
    )
    expect(missingArgResp?.error?.code).toBe(-32602)
    expect(missingArgResp?.error?.message).toContain('node_id')
  })

  it('supports both newline-delimited and Content-Length framed stdio streams', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const chunks: string[] = []
    stdout.on('data', (c) => chunks.push(c.toString('utf8')))

    const serverPromise = runMcpStdioServer({
      cwd: process.cwd(),
      runCliFn: runCli,
      stdin,
      stdout,
      stderr,
    })

    stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 'ping-1', method: 'ping' }) + '\n')
    const framedBody = JSON.stringify({ jsonrpc: '2.0', id: 'init-2', method: 'initialize' })
    stdin.write(`Content-Length: ${Buffer.byteLength(framedBody, 'utf8')}\r\n\r\n${framedBody}`)
    stdin.end()

    await serverPromise

    const rawOut = chunks.join('')
    expect(rawOut).toContain('"id":"ping-1"')
    expect(rawOut).toContain('Content-Length:')
    expect(rawOut).toContain('"id":"init-2"')
  })

  it('TK-dd7d0186c269: aisaas_graph_export over MCP stdio computes AppGraph in-memory and NEVER writes or modifies .aisaas/graph.json', async () => {
    const graphTool = MCP_READONLY_TOOLS.find((t) => t.name === 'aisaas_graph_export')!
    expect(buildCliArgvForMcpTool(graphTool, { dir: '/tmp/demo' })).toEqual([
      'project',
      'graph',
      'export',
      '--dir=/tmp/demo',
      '--no-write',
      '--json',
    ])

    // 1. Fresh project WITHOUT .aisaas/graph.json -> stays absent after MCP stdio call (even with AISAAS_HOME_DIR set)
    const dirNoGraph = makeTempDir('aisaas-mcp-ro-nograph-')
    const fakeHome = makeTempDir('aisaas-mcp-ro-home-')
    mkdirSync(join(dirNoGraph, 'server'), { recursive: true })
    writeFileSync(
      join(dirNoGraph, 'aisaas.config.ts'),
      "export default { projectId: 'mcp-ro-demo' }\n",
      'utf8',
    )
    writeFileSync(
      join(dirNoGraph, 'server', 'index.ts'),
      "import { Hono } from 'hono'\nconst app = new Hono()\napp.get('/api/health', (c) => c.json({ ok: true }))\nexport default app\n",
      'utf8',
    )

    const prevHome = process.env.AISAAS_HOME_DIR
    process.env.AISAAS_HOME_DIR = fakeHome
    try {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const chunks: string[] = []
      stdout.on('data', (c) => chunks.push(c.toString('utf8')))

      const serverPromise = runMcpStdioServer({
        cwd: dirNoGraph,
        runCliFn: runCli,
        stdin,
        stdout,
        stderr,
      })

      stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'export-1',
          method: 'tools/call',
          params: {
            name: 'aisaas_graph_export',
            arguments: { dir: dirNoGraph },
          },
        }) + '\n',
      )
      stdin.end()
      await serverPromise

      const rpcResp = JSON.parse(chunks.join('').trim()) as {
        id: string
        result: { isError: boolean; content: Array<{ type: string; text: string }> }
      }
      expect(rpcResp.id).toBe('export-1')
      expect(rpcResp.result.isError).toBe(false)
      const env = CliEnvelopeSchema.parse(JSON.parse(rpcResp.result.content[0]!.text))
      const data = env.data as {
        output_path: string | null
        dry_run: boolean
        graph: { project_id: string; nodes: unknown[] }
      }
      expect(data.output_path).toBeNull()
      expect(data.dry_run).toBe(true)
      expect(data.graph.project_id).toBe('mcp-ro-demo')
      expect(Array.isArray(data.graph.nodes)).toBe(true)

      // No .aisaas/graph.json or .aisaas/state files created!
      expect(existsSync(join(dirNoGraph, '.aisaas', 'graph.json'))).toBe(false)
      expect(existsSync(join(dirNoGraph, '.aisaas', 'state'))).toBe(false)

      // 2. Project WITH an existing .aisaas/graph.json -> content remains byte-for-byte untouched!
      mkdirSync(join(dirNoGraph, '.aisaas'), { recursive: true })
      const sentinelGraph = '{"sentinel":"unchanged"}\n'
      const graphPath = join(dirNoGraph, '.aisaas', 'graph.json')
      writeFileSync(graphPath, sentinelGraph, 'utf8')

      const secondResp = await handleMcpRpcMessage(
        {
          jsonrpc: '2.0',
          id: 'export-2',
          method: 'tools/call',
          params: {
            name: 'aisaas_graph_export',
            arguments: { dir: dirNoGraph },
          },
        },
        { cwd: dirNoGraph, runCliFn: runCli },
      )
      expect((secondResp?.result as { isError: boolean }).isError).toBe(false)
      expect(readFileSync(graphPath, 'utf8')).toBe(sentinelGraph)
      expect(existsSync(join(dirNoGraph, '.aisaas', 'state'))).toBe(false)
    } finally {
      if (prevHome === undefined) delete process.env.AISAAS_HOME_DIR
      else process.env.AISAAS_HOME_DIR = prevHome
    }
  })

  it('TK-95fb60b93ad4: accepts --client claude-code alias in mcp config and normalizes null revenue window_from/window_to in growth economics', async () => {
    // 1. mcp config --client claude-code works seamlessly as alias for claude
    const aliasRes = await runCli(['mcp', 'config', '--client', 'claude-code', '--json'])
    expect(aliasRes.exitCode).toBe(EXIT_CODES.OK)
    const aliasEnvelope = CliEnvelopeSchema.parse(JSON.parse(aliasRes.stdout))
    const aliasData = aliasEnvelope.data as {
      client: string
      install_command: string
      config_path: string
      config: { mcpServers: { aisaaskit: { command: string; args: string[] } } }
      read_only_tools_count: number
    }
    expect(aliasData.client).toBe('claude')
    expect(aliasData.install_command).toBe('claude mcp add aisaaskit -- aisaaskit mcp serve')
    expect(aliasData.config.mcpServers.aisaaskit).toEqual({
      command: 'aisaaskit',
      args: ['mcp', 'serve'],
    })
    expect(buildMcpClientConfig('claude-code')).toEqual(buildMcpClientConfig('claude'))

    // Schema reflects claude-code in enum & description
    const schemaRes = await runCli(['schema', 'mcp config', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const schemaText = schemaRes.stdout
    expect(schemaText).toContain('claude-code')

    // 2. growth economics populates ISO YYYY-MM-DD window_from/window_to when backend returns null
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/unit-economics')) {
        return new Response(
          JSON.stringify({
            project_id: 'demo-app',
            env: 'production',
            layers: { mrr_usd: 0, net_revenue_usd: 0, ai_usage_cost_usd: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/revenue?')) {
        return new Response(
          JSON.stringify({
            window_days: 7,
            window_from: null,
            window_to: null,
            generated_at: '2026-12-21T12:00:00.000Z',
            total_revenue_usd: 0,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
    })

    const econRes = await runCli([
      'growth',
      'economics',
      '--project',
      'demo-app',
      '--days',
      '7',
      '--env',
      'production',
      '--url',
      'https://dash.test',
      '--token',
      'tok-test',
      '--json',
    ])
    expect(econRes.exitCode).toBe(EXIT_CODES.OK)
    const econData = JSON.parse(econRes.stdout).data as {
      revenue: { window_days: number; window_from: string; window_to: string }
    }
    expect(econData.revenue.window_days).toBe(7)
    expect(econData.revenue.window_from).toBe('2026-12-14')
    expect(econData.revenue.window_to).toBe('2026-12-21')

    // Explicit non-null window_from/window_to from Dashboard are preserved verbatim
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/unit-economics')) {
        return new Response(JSON.stringify({ project_id: 'demo-app' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/revenue?')) {
        return new Response(
          JSON.stringify({
            window_days: 14,
            window_from: '2026-12-01',
            window_to: '2026-12-15',
            total_revenue_usd: 99,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
    })

    const explicitRes = await runCli([
      'growth',
      'economics',
      '--project',
      'demo-app',
      '--days',
      '14',
      '--env',
      'production',
      '--url',
      'https://dash.test',
      '--token',
      'tok-test',
      '--json',
    ])
    expect(explicitRes.exitCode).toBe(EXIT_CODES.OK)
    const explicitData = JSON.parse(explicitRes.stdout).data as {
      revenue: { window_days: number; window_from: string; window_to: string }
    }
    expect(explicitData.revenue.window_from).toBe('2026-12-01')
    expect(explicitData.revenue.window_to).toBe('2026-12-15')
  })
})
