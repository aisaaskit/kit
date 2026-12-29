import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { ChatGatewayTurnOutput } from '@aisaaskit/kit/ai'
import { CreditsLedger, InMemoryCreditsLedgerStore } from '@aisaaskit/kit/credits'
import {
  RESERVED_AGENT_META_KEYS,
  createAgent,
  createAgentHandlers,
  createMemoryAgentSessionStore,
} from '../agent.js'
import { createMcpHttpClient } from '../mcp-client.js'
import { createMcpServerHandler } from '../mcp-server.js'
import { createHttpSandboxAdapter } from '../sandbox.js'
import { createAgentSkillRegistry } from '../skills.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Agent P0/P1 audit regressions (TK-11311cac0eae)', () => {
  describe('1. [P0] Paid MCP X-Request-Id cross-tenant 0-credit bypass', () => {
    it('blocks cross-tenant X-Request-Id reuse and same-tenant replay free-ride on paid MCP tools', async () => {
      const ledger = new CreditsLedger(new InMemoryCreditsLedgerStore())
      await ledger.grant({
        grantId: 'g_victim',
        accountId: 'victim_acct',
        source: 'topup',
        amount: 10,
      })
      // Attacker has 0 credits!
      const seenOpIds: string[] = []
      const handler = createMcpServerHandler({
        serverName: 'billing-test-mcp',
        serverVersion: '1.0.0',
        billing: {
          ledger,
          topUpUrl: 'https://app.example.com/pricing',
          resolveAccount: async (req) => {
            const token = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim()
            if (token === 'tok_victim') return { accountId: 'victim_acct', plan: 'pro' }
            if (token === 'tok_attacker') return { accountId: 'attacker_acct', plan: 'free' }
            return null
          },
        },
        tools: [
          {
            name: 'expensive_scan',
            description: 'Paid tool costing 5 credits',
            schema: z.object({ target: z.string() }),
            creditsCost: 5,
            async execute(input, ctx) {
              if (ctx.billing?.operationId) seenOpIds.push(ctx.billing.operationId)
              return { ok: true, target: input.target }
            },
          },
        ],
      })

      const callTool = (token: string, requestId: string) =>
        handler(
          new Request('https://mcp.example.com/mcp', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${token}`,
              'x-request-id': requestId,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'expensive_scan', arguments: { target: 'example.com' } },
            }),
          }),
        )

      // 1. Victim executes tool with X-Request-Id: shared-req-1 -> pays 5 credits
      const r1 = await callTool('tok_victim', 'shared-req-1')
      expect(r1.status).toBe(200)
      expect(r1.headers.get('X-Credits-Charged')).toBe('5')
      expect((await ledger.getBalance('victim_acct')).available).toBe(5)

      // 2. Attacker with 0 credits replays the SAME X-Request-Id: shared-req-1 -> MUST get 402 Payment Required!
      const rAttacker = await callTool('tok_attacker', 'shared-req-1')
      expect(rAttacker.status).toBe(402)

      // 3. Victim replays the SAME X-Request-Id: shared-req-1 -> MUST be charged another 5 credits (no free-ride replay)!
      const r2 = await callTool('tok_victim', 'shared-req-1')
      expect(r2.status).toBe(200)
      expect(r2.headers.get('X-Credits-Charged')).toBe('5')
      expect((await ledger.getBalance('victim_acct')).available).toBe(0)

      // 4. Victim replays a 3rd time with 0 credits left -> MUST get 402!
      const r3 = await callTool('tok_victim', 'shared-req-1')
      expect(r3.status).toBe(402)

      // Distinct server-generated, account-scoped operationIds were used on every call
      expect(seenOpIds).toHaveLength(2)
      expect(seenOpIds[0]).not.toBe(seenOpIds[1])
      expect(seenOpIds[0]).toMatch(/^mcp:victim_acct:expensive_scan:/)
    })
  })

  describe('2. [P1] Workerd detached globalThis.fetch Illegal invocation guard', () => {
    it('invokes globalThis.fetch with receiver === globalThis across sandbox, skills, and mcp-client', async () => {
      let strictCalls = 0
      const strictWorkerdFetch = function (
        this: unknown,
        input: RequestInfo | URL,
      ): Promise<Response> {
        if (this !== globalThis) {
          throw new TypeError('Illegal invocation: fetch called without globalThis receiver')
        }
        strictCalls += 1
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.includes('/skills/')) {
          return Promise.resolve(
            new Response('---\nname: demo\ndescription: demo\n---\nHello', {
              status: 200,
              headers: { 'content-type': 'text/markdown' },
            }),
          )
        }
        if (url.includes('/mcp-rpc')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  protocolVersion: '2025-03-26',
                  capabilities: {},
                  serverInfo: { name: 'test', version: '1.0' },
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          )
        }
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, id: 'res_1', exitCode: 0, stdout: 'hi', stderr: '' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
      } as typeof fetch

      vi.stubGlobal('fetch', strictWorkerdFetch)

      // 1. sandbox.ts: createHttpSandboxAdapter
      const sbx = createHttpSandboxAdapter({ baseUrl: 'https://runner.example.com' })
      await sbx.exec('echo hi')

      // 2. skills.ts: createAgentSkillRegistry
      const skills = createAgentSkillRegistry({
        sources: [{ kind: 'remote', url: 'https://cdn.example.com/skills/demo.md' }],
      })
      await skills.listSkills()

      // 3. mcp-client.ts: createMcpHttpClient
      const mcpClient = createMcpHttpClient({ name: 'test-mcp', url: 'https://mcp.example.com/mcp-rpc' })
      await mcpClient.initialize()

      expect(strictCalls).toBeGreaterThanOrEqual(3)
    })
  })

  describe('4. [P1] agent.ts RESERVED_AGENT_META_KEYS blocks meta.isQa, is_qa, and toolExecutionRecords', () => {
    it('rejects client-supplied meta.isQa, meta.is_qa, and meta.toolExecutionRecords with 400', async () => {
      expect(RESERVED_AGENT_META_KEYS).toContain('isQa')
      expect(RESERVED_AGENT_META_KEYS).toContain('is_qa')
      expect(RESERVED_AGENT_META_KEYS).toContain('toolExecutionRecords')

      const agent = createAgent({
        name: 'meta-guard-agent',
        model: 'test-model',
        sessionStore: createMemoryAgentSessionStore(),
        router: {
          async complete(): Promise<ChatGatewayTurnOutput> {
            return { content: 'ok', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } }
          },
        } as any,
      })
      const handlers = createAgentHandlers({ agent })

      for (const badMeta of [
        { isQa: true },
        { is_qa: true },
        { toolExecutionRecords: { tc_1: { status: 'succeeded' } } },
      ]) {
        const res = await handlers.handleChat(
          new Request('https://app.example.com/api/agent/chat', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ message: 'hi', meta: badMeta }),
          }),
        )
        expect(res.status).toBe(400)
      }
    })
  })
})
