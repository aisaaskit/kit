import { describe, expect, it, vi } from 'vitest'
import { createMcpServerHandler } from '../mcp-server.js'

describe('Security Audit Regression P1-8: MCP paid tool fail-closed & Pro plan slug compatibility', () => {
  it('fails closed with HTTP 503 BILLING_NOT_CONFIGURED when a tool declares creditsCost > 0 without config.billing', async () => {
    const executeSpy = vi.fn(async () => ({ ok: true }))
    const handler = createMcpServerHandler({
      name: 'billing-guard-test',
      version: '1.0.0',
      tools: [
        {
          name: 'expensive_audit',
          description: 'Paid tool',
          inputSchema: { type: 'object', properties: {} },
          creditsCost: 5,
          execute: executeSpy,
        },
        {
          name: 'dynamic_paid',
          description: 'Dynamic paid tool',
          inputSchema: { type: 'object', properties: {} },
          creditsCost: () => 3,
          execute: executeSpy,
        },
      ],
    })

    for (const toolName of ['expensive_audit', 'dynamic_paid']) {
      const res = await handler(
        new Request('https://example.com/api/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: toolName, arguments: {} },
          }),
        }),
      )
      expect(res.status).toBe(503)
      const body = (await res.json()) as { error?: { data?: { code?: string } } }
      expect(body.error?.data?.code).toBe('BILLING_NOT_CONFIGURED')
    }
    expect(executeSpy).not.toHaveBeenCalled()
  })

  it('recognizes pro, pro_monthly, pro_annual, and lifetime plans for access: pro tools while rejecting free', async () => {
    const handler = createMcpServerHandler({
      name: 'pro-slug-test',
      version: '1.0.0',
      authenticate: async (req) => {
        const plan = req.headers.get('x-test-plan')
        if (!plan) return { status: 'anonymous' }
        return { status: 'authenticated', userId: 'u_1', plan }
      },
      tools: [
        {
          name: 'pro_only_tool',
          description: 'Pro tool',
          access: 'pro',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => ({ allowed: true }),
        },
      ],
    })

    for (const paidPlan of ['pro', 'pro_monthly', 'pro_annual', 'lifetime']) {
      const res = await handler(
        new Request('https://example.com/api/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer k_test',
            'x-test-plan': paidPlan,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'pro_only_tool', arguments: {} },
          }),
        }),
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as { result?: { isError?: boolean; structuredContent?: { allowed?: boolean } } }
      expect(body.result?.isError).not.toBe(true)
      expect(body.result?.structuredContent?.allowed).toBe(true)
    }

    const freeRes = await handler(
      new Request('https://example.com/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer k_free',
          'x-test-plan': 'free',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'pro_only_tool', arguments: {} },
        }),
      }),
    )
    const freeBody = (await freeRes.json()) as { result?: { isError?: boolean; structuredContent?: { error_code?: string } } }
    expect(freeBody.result?.isError).toBe(true)
    expect(freeBody.result?.structuredContent?.error_code).toBe('pro_required')
  })
})
