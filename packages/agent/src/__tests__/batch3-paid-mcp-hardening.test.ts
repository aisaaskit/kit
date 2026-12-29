import { describe, expect, it } from 'vitest'
import { createCreditsLedger } from '@aisaaskit/kit/credits'
import { createMcpServer } from '../mcp-server.js'

describe('Batch 3 & Wave-2 B2A Paid MCP Hardening (2026-12-25)', () => {
  it('8. enforces B2A Paid MCP Server credits middleware (reserve -> execute -> commit/release, HTTP 402 PAYMENT_REQUIRED + topUpUrl + x402 metadata)', async () => {
    const ledger = createCreditsLedger()
    await ledger.init()
    await ledger.grant({
      grantId: 'topup:agent_1',
      accountId: 'acct_agent_1',
      amount: 10,
      source: 'topup',
    })

    let shouldThrow = false
    const mcpHandler = createMcpServer({
      name: 'b2a-audit-mcp',
      version: '1.0.0',
      billing: {
        ledger,
        topUpUrl: 'https://dtcshield.com/billing/topup',
        x402: {
          network: 'base',
          asset: 'USDC',
          payTo: '0x1234567890abcdef1234567890abcdef12345678',
          pricePerCreditUsd: 0.02,
        },
        resolveAccount: async (req) => {
          const auth = req.headers.get('authorization') ?? ''
          if (auth === 'Bearer sk_live_agent_1') {
            return { accountId: 'acct_agent_1', plan: 'pro' }
          }
          return null
        },
      },
      tools: [
        {
          name: 'free_ping',
          description: 'Zero-cost health tool',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => ({ pong: true }),
        },
        {
          name: 'deep_compliance_scan',
          description: 'Paid compliance scan costing 6 credits (or dynamic batch cost)',
          creditsCost: (args: { pages?: number }) => 6 * Math.max(1, Number(args.pages ?? 1)),
          inputSchema: { type: 'object', properties: { pages: { type: 'number' } } },
          execute: async (args) => {
            if (shouldThrow) {
              throw new Error('Upstream crawler crashed')
            }
            return { scannedPages: args.pages ?? 1, compliant: true }
          },
        },
      ],
    })

    const callMcp = (toolName: string, args: Record<string, unknown>, authHeader?: string) =>
      mcpHandler(
        new Request('https://dtcshield.com/api/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(authHeader ? { authorization: authHeader } : {}),
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 'req_1',
            method: 'tools/call',
            params: { name: toolName, arguments: args },
          }),
        }),
      )

    // 1. Free tool works anonymously without touching credits
    const freeRes = await callMcp('free_ping', {})
    expect(freeRes.status).toBe(200)

    // 2. Paid tool without Bearer token -> HTTP 402 PAYMENT_REQUIRED + X-Payment-Required + topUpUrl + x402
    const unauthPaid = await callMcp('deep_compliance_scan', { pages: 1 })
    expect(unauthPaid.status).toBe(402)
    expect(unauthPaid.headers.get('x-payment-required')).toBeTruthy()
    const unauthJson = (await unauthPaid.json()) as any
    expect(unauthJson.error.data).toMatchObject({
      code: 'PAYMENT_REQUIRED',
      reason: 'auth_required',
      required_credits: 6,
      topUpUrl: 'https://dtcshield.com/billing/topup',
      x402: {
        network: 'base',
        asset: 'USDC',
        pricePerCreditUsd: 0.02,
        amountUsd: 0.12,
      },
    })

    // 3. Paid tool when tool throws -> atomically RELEASES reserved 6 credits (balance stays 10!)
    shouldThrow = true
    const failedPaid = await callMcp('deep_compliance_scan', { pages: 1 }, 'Bearer sk_live_agent_1')
    expect(failedPaid.status).toBe(200)
    expect(((await failedPaid.json()) as any).result.isError).toBe(true)
    expect((await ledger.getBalance('acct_agent_1')).available).toBe(10)
    expect((await ledger.getBalance('acct_agent_1')).reserved).toBe(0)

    // 4. Paid tool succeeds -> reserves & commits 6 credits (balance 10 -> 4) and sets X-Credits-Charged / X-Credits-Balance
    shouldThrow = false
    const okPaid = await callMcp('deep_compliance_scan', { pages: 1 }, 'Bearer sk_live_agent_1')
    expect(okPaid.status).toBe(200)
    expect(okPaid.headers.get('x-credits-charged')).toBe('6')
    expect(okPaid.headers.get('x-credits-balance')).toBe('4')
    expect((await ledger.getBalance('acct_agent_1')).available).toBe(4)

    // 5. Next call requiring 6 credits when only 4 remain -> HTTP 402 PAYMENT_REQUIRED (reason: insufficient_credits, available_credits: 4)
    const depletedPaid = await callMcp('deep_compliance_scan', { pages: 1 }, 'Bearer sk_live_agent_1')
    expect(depletedPaid.status).toBe(402)
    const depletedJson = (await depletedPaid.json()) as any
    expect(depletedJson.error.data).toMatchObject({
      code: 'PAYMENT_REQUIRED',
      reason: 'insufficient_credits',
      required_credits: 6,
      available_credits: 4,
      topUpUrl: 'https://dtcshield.com/billing/topup',
    })
  })
})
