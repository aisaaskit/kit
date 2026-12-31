import { describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import * as cliExports from '../index.js'
import { createCliRuntime, runCli } from '../index.js'

describe('B-4A architectural boundary: built-in MCP server decoupled from @aisaaskit/cli', () => {
  it('does not register `mcp.serve` in the CLI command registry or schema --all', async () => {
    const runtime = createCliRuntime()
    expect(runtime.registry.getById('mcp.serve')).toBeUndefined()
    expect(runtime.registry.matchCommand(['mcp', 'serve']).command).toBeUndefined()

    const schemaRes = await runCli(['schema', '--all', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(schemaRes.stdout) as {
      data: { commands: Array<{ id: string }> }
    }
    expect(parsed.data.commands.some((c) => c.id === 'mcp.serve')).toBe(false)
  })

  it('does not export built-in MCP server runtime helpers from @aisaaskit/cli root barrel', () => {
    const exportedKeys = Object.keys(cliExports)
    expect(exportedKeys).not.toContain('handleMcpRpcMessage')
    expect(exportedKeys).not.toContain('runMcpStdioServer')
    expect(exportedKeys).not.toContain('MCP_READONLY_TOOLS')
    expect(exportedKeys).not.toContain('buildCliArgvForMcpTool')
    expect(exportedKeys).not.toContain('buildMcpClientConfig')
  })

  it('rejects `aisaaskit mcp serve` as an unknown command while preserving `project qa mcp` site auditing', async () => {
    const res = await runCli(['mcp', 'serve', '--json'])
    expect(res.exitCode).not.toBe(EXIT_CODES.OK)

    const qaMcpSchema = await runCli(['schema', 'project.qa.mcp', '--json'])
    expect(qaMcpSchema.exitCode).toBe(EXIT_CODES.OK)
  })
})
