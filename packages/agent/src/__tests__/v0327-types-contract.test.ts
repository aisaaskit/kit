import { describe, expect, it } from 'vitest'
import { createCloudflareD1Adapter, type D1DatabaseLike } from '@aisaaskit/kit/adapters'
import { createMcpServerHandler, type McpToolDefinition } from '../mcp-server.js'

interface EmailMxVerificationResult {
  domain: string
  valid: boolean
  mxCount: number
}

describe('v0.3.27 Kit type contracts (TK-574d043be375 & TK-6f065d588f3f)', () => {
  it('accepts minimal D1 shims and Hono-style { prepare, batch } wrappers without casts', async () => {
    interface LocalStatement {
      bind(...values: unknown[]): LocalStatement
      run(): Promise<unknown>
      all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>
      first<T = Record<string, unknown>>(): Promise<T | null>
    }

    const calls: string[] = []
    const minimalShim: {
      prepare(query: string): LocalStatement
      batch(statements: LocalStatement[]): Promise<unknown>
    } = {
      prepare(query: string): LocalStatement {
        const stmt: LocalStatement = {
          bind(..._values: unknown[]) {
            return stmt
          },
          async run() {
            calls.push(`run:${query}`)
            return { meta: { changes: 2 } }
          },
          async all<T = Record<string, unknown>>() {
            calls.push(`all:${query}`)
            return { results: [] as T[] }
          },
          async first<T = Record<string, unknown>>() {
            calls.push(`first:${query}`)
            return null
          },
        }
        return stmt
      },
      async batch(statements: LocalStatement[]) {
        calls.push(`batch:${statements.length}`)
        return statements.map(() => ({ meta: { changes: 1 } }))
      },
    }

    // Must satisfy D1DatabaseLike without any type assertion
    const typedDb: D1DatabaseLike = minimalShim
    const adapter = createCloudflareD1Adapter(typedDb)
    const runRes = await adapter.run('UPDATE items SET active = 1')
    expect(runRes.changes).toBe(2)

    const batchRes = await adapter.batch!([
      { sql: 'INSERT INTO items VALUES (?)', params: ['a'] },
      { sql: 'INSERT INTO items VALUES (?)', params: ['b'] },
    ])
    expect(batchRes).toEqual([{ changes: 1 }, { changes: 1 }])
    expect(calls).toEqual(['run:UPDATE items SET active = 1', 'batch:2'])
  })

  it('allows McpToolDefinition.execute to return typed TypeScript interfaces directly (no TS2322)', async () => {
    const tool: McpToolDefinition<{ domain: string }> = {
      name: 'verify_mx',
      description: 'Verify MX records for a domain',
      access: 'public',
      inputSchema: {
        type: 'object',
        properties: { domain: { type: 'string' } },
        required: ['domain'],
      },
      async execute(args): Promise<EmailMxVerificationResult> {
        return {
          domain: args.domain,
          valid: true,
          mxCount: 3,
        }
      },
    }

    const handler = createMcpServerHandler({
      name: 'mx-mcp',
      version: '0.1.0',
      tools: [tool],
    })

    const req = new Request('https://example.com/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'verify_mx',
          arguments: { domain: 'example.com' },
        },
      }),
    })

    const res = await handler(req)
    expect(res.status).toBe(200)
    const json = (await res.json()) as {
      result?: { structuredContent?: EmailMxVerificationResult; isError?: boolean }
    }
    expect(json.result?.isError).not.toBe(true)
    expect(json.result?.structuredContent).toEqual({
      domain: 'example.com',
      valid: true,
      mxCount: 3,
    })
  })
})
