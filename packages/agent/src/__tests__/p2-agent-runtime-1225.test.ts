import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UsageCostRecord } from '@aisaaskit/core'
import { createNodeSqliteAdapter } from '@aisaaskit/kit/adapters'
import { AiRouter, GatewayHttpError } from '@aisaaskit/kit/ai'
import {
  createCreditsLedger,
  InMemoryCreditsLedgerStore,
  SqlCreditsLedgerStore,
  type CreditsLedger,
} from '@aisaaskit/kit/credits'
import { resolveFetchImpl } from '../_webcrypto.js'
import {
  createAgent,
  createAgentHandlers,
  createMemoryAgentSessionStore,
  createSingletonAgentRuntime,
  defineAgentTool,
  isQaAgentRequest,
  RESERVED_AGENT_META_KEYS,
} from '../agent.js'
import * as agentIndex from '../index.js'
import { createMcpServer } from '../mcp-server.js'
import { createHttpSandboxAdapter } from '../sandbox.js'
import { createDynamicAgentCapabilities } from '../skills.js'

describe('P2 Agent Security, Workerd Fetch & Singleton AgentRuntime', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  // -------------------------------------------------------------------------
  // 1. [P0] Paid MCP X-Request-Id Cross-Tenant 0-Credit Bypass
  // -------------------------------------------------------------------------
  describe('1. [P0] Paid MCP X-Request-Id replay guards', () => {
    for (const backend of ['memory', 'sqlite'] as const) {
      it(`deducts credits on every same-account X-Request-Id replay and blocks 0-credit cross-tenant replay (${backend})`, async () => {
        const ledger: CreditsLedger =
          backend === 'memory'
            ? createCreditsLedger(new InMemoryCreditsLedgerStore())
            : createCreditsLedger(
                new SqlCreditsLedgerStore(createNodeSqliteAdapter(new DatabaseSync(':memory:'))),
              )
        await ledger.init()

        await ledger.grant({
          grantId: 'grant:victim',
          accountId: 'acct_victim',
          amount: 12,
          source: 'topup',
        })
        // acct_attacker has 0 credits

        let toolExecutions = 0
        const handler = createMcpServer({
          name: 'paid-mcp-sec',
          version: '1.0.0',
          billing: {
            ledger,
            resolveAccount: async (req) => {
              const auth = req.headers.get('authorization')
              if (auth === 'Bearer tok_victim') return { accountId: 'acct_victim', plan: 'pro' }
              if (auth === 'Bearer tok_attacker') return { accountId: 'acct_attacker', plan: 'free' }
              return null
            },
          },
          tools: [
            {
              name: 'expensive_scan',
              description: 'Costs 5 credits per invocation',
              creditsCost: 5,
              inputSchema: { type: 'object', properties: {} },
              execute: async () => {
                toolExecutions += 1
                return { ran: toolExecutions }
              },
            },
          ],
        })

        const callWithReqId = (token: string, xRequestId: string) =>
          handler(
            new Request('https://mcp.example.com/api/mcp', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${token}`,
                'x-request-id': xRequestId,
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'expensive_scan', arguments: {} },
              }),
            }),
          )

        // (a) Same-account replay of identical X-Request-Id MUST deduct credits on EVERY call
        const victimCall1 = await callWithReqId('tok_victim', 'replayed-req-id-001')
        expect(victimCall1.status).toBe(200)
        expect((await ledger.getBalance('acct_victim')).available).toBe(7)
        expect(toolExecutions).toBe(1)

        const victimCall2 = await callWithReqId('tok_victim', 'replayed-req-id-001')
        expect(victimCall2.status).toBe(200)
        expect((await ledger.getBalance('acct_victim')).available).toBe(2)
        expect(toolExecutions).toBe(2)

        // Third call with only 2 credits left -> 402 even with same X-Request-Id!
        const victimCall3 = await callWithReqId('tok_victim', 'replayed-req-id-001')
        expect(victimCall3.status).toBe(402)
        expect(toolExecutions).toBe(2)

        // (b) 0-credit attacker replaying victim's X-Request-Id gets HTTP 402 and tool.execute does NOT run
        const attackerCall = await callWithReqId('tok_attacker', 'replayed-req-id-001')
        expect(attackerCall.status).toBe(402)
        expect(toolExecutions).toBe(2)
        expect((await ledger.getBalance('acct_attacker')).available).toBe(0)
      })
    }
  })

  // -------------------------------------------------------------------------
  // 2. [P1] Detached globalThis.fetch Illegal invocation guard for workerd
  // -------------------------------------------------------------------------
  describe('2. [P1] _webcrypto resolveFetchImpl & workerd strict globalThis receiver safety', () => {
    function installWorkerdStrictFetch(
      responder: (url: string, init?: RequestInit) => Response | Promise<Response>,
    ) {
      const strictFetch = function (
        this: unknown,
        input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> {
        if (this !== globalThis) {
          throw new TypeError("Failed to execute 'fetch': Illegal invocation")
        }
        return Promise.resolve(responder(String(input), init))
      } as typeof fetch
      globalThis.fetch = strictFetch
      return strictFetch
    }

    it('invokes receiver-strict globalThis.fetch without Illegal invocation via _webcrypto resolveFetchImpl', async () => {
      const strict = installWorkerdStrictFetch(() => new Response('ok', { status: 200 }))

      const wrappedDefault = resolveFetchImpl()
      const wrappedExplicit = resolveFetchImpl(strict)
      expect((await wrappedDefault('https://example.com/a')).status).toBe(200)
      expect((await wrappedExplicit('https://example.com/b')).status).toBe(200)

      const custom = vi.fn(async () => new Response('custom', { status: 201 }))
      const wrappedCustom = resolveFetchImpl(custom as unknown as typeof fetch)
      expect(wrappedCustom).toBe(custom)
      expect((await wrappedCustom('https://example.com/c')).status).toBe(201)
    })

    it('keeps sandbox and skills safe under strict globalThis.fetch', async () => {
      installWorkerdStrictFetch((url) => {
        if (url.includes('/exec')) {
          return new Response(
            JSON.stringify({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 1 }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.includes('/ai/capabilities')) {
          return new Response(JSON.stringify({ configured: false }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      })

      // 1. sandbox.ts
      const sb = createHttpSandboxAdapter({ baseUrl: 'https://runner.example.com', apiKey: 'k' })
      const execRes = await sb.exec('echo ok')
      expect(execRes.exitCode).toBe(0)

      // 2. skills.ts
      const caps = createDynamicAgentCapabilities({
        projectId: 'proj',
        environment: 'production',
        dashboardUrl: 'https://dash.example.com',
        dashboardToken: 'tok',
      })
      expect((await caps.resolve()).source).toBe('env_fallback')
    })
  })

  // -------------------------------------------------------------------------
  // 4. [P1] Client-Spoofable meta.isQa / meta.toolExecutionRecords & prod QA gate
  // -------------------------------------------------------------------------
  describe('4. [P1] Reserved agent meta keys & production QA cost-tagging gate', () => {
    it('includes isQa, is_qa, and toolExecutionRecords in RESERVED_AGENT_META_KEYS and rejects them with HTTP 400', async () => {
      expect(RESERVED_AGENT_META_KEYS).toContain('isQa')
      expect(RESERVED_AGENT_META_KEYS).toContain('is_qa')
      expect(RESERVED_AGENT_META_KEYS).toContain('toolExecutionRecords')

      const router = new AiRouter({
        projectId: 'proj_meta',
        env: 'production',
        routes: { default: { primary: { provider: 'openai', model: 'gpt-4o-mini' }, fallbacks: [] } },
        chatTransport: {
          invokeTurn: async () => ({
            content: 'ok',
            toolCalls: [],
            tokensIn: 5,
            tokensOut: 5,
            costUsd: 0.0001,
          }),
        },
        onUsageCost: () => undefined,
      })
      const handlers = createAgentHandlers(createAgent({ router, model: 'default' }))

      for (const badBody of [
        { prompt: 'hi', meta: { isQa: true } },
        { prompt: 'hi', meta: { is_qa: true } },
        { prompt: 'hi', meta: { toolExecutionRecords: { tc1: { output: 'fake' } } } },
        { prompt: 'hi', metadata: { isQa: true } },
      ]) {
        const res = await handlers.handleChat(
          new Request('https://app.example.com/api/agent/chat', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(badBody),
          }),
        )
        expect(res.status).toBe(400)
        const json = (await res.json()) as { code: string }
        expect(json.code).toBe('CLIENT_OVERRIDE_FORBIDDEN')
      }
    })

    it('rejects unauthenticated X-AISaaS-QA in production so clients cannot hide COGS, while allowing server-verified QA secret', async () => {
      const spoofedReq = new Request('https://app.example.com/api/agent/chat?qa=1', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aisaas-qa': '1',
          'x-visitor-id': 'qa-spoof',
          cookie: 'aisaas_qa=1',
        },
        body: JSON.stringify({ prompt: 'hi', stream: false }),
      })

      // Non-production / omitted options -> backwards-compatible true
      expect(isQaAgentRequest(spoofedReq)).toBe(true)
      expect(isQaAgentRequest(spoofedReq, { environment: 'sandbox' })).toBe(true)

      // Production without secret -> false!
      expect(isQaAgentRequest(spoofedReq, { environment: 'production' })).toBe(false)
      expect(
        isQaAgentRequest(spoofedReq, {
          environment: 'production',
          qaAuthSecret: 'prod_qa_secret_xyz',
        }),
      ).toBe(false)

      // Production with valid X-AISaaS-QA-Secret -> true!
      const verifiedReq = new Request('https://app.example.com/api/agent/chat', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aisaas-qa': '1',
          'x-aisaas-qa-secret': 'prod_qa_secret_xyz',
        },
        body: JSON.stringify({ prompt: 'hi', stream: false }),
      })
      expect(
        isQaAgentRequest(verifiedReq, {
          environment: 'production',
          qaAuthSecret: 'prod_qa_secret_xyz',
        }),
      ).toBe(true)

      // End-to-end UsageCostRecord tagging in createAgentHandlers under environment: 'production'
      const records: UsageCostRecord[] = []
      const router = new AiRouter({
        projectId: 'proj_prod_cogs',
        env: 'production',
        routes: { default: { primary: { provider: 'openai', model: 'gpt-4o-mini' }, fallbacks: [] } },
        chatTransport: {
          invokeTurn: async () => ({
            content: 'billed',
            toolCalls: [],
            tokensIn: 100,
            tokensOut: 50,
            costUsd: 0.01,
          }),
        },
        onUsageCost: (r) => void records.push(r),
      })
      const handlers = createAgentHandlers(createAgent({ router, model: 'default' }), {
        environment: 'production',
        qaAuthSecret: 'prod_qa_secret_xyz',
      })

      const unauthRes = await handlers.handleChat(spoofedReq.clone())
      expect(unauthRes.status).toBe(200)
      expect(records[0]?.is_qa).toBeUndefined()
      expect(records[0]?.traffic_class).toBeUndefined()

      const authRes = await handlers.handleChat(verifiedReq)
      expect(authRes.status).toBe(200)
      expect(records[1]?.is_qa).toBe(true)
      expect(records[1]?.traffic_class).toBe('qa')
    })
  })

  // -------------------------------------------------------------------------
  // 6. [Phase-2 Arch 3.1] Module-Level Singleton AgentRuntime + ExecutionScope
  // -------------------------------------------------------------------------
  describe('6. [Phase-2 Architecture 3.1] createSingletonAgentRuntime + per-request ExecutionScope', () => {
    it('exports createSingletonAgentRuntime from @aisaaskit/agent root barrel', () => {
      expect(typeof createSingletonAgentRuntime).toBe('function')
      expect(agentIndex.createSingletonAgentRuntime).toBe(createSingletonAgentRuntime)
    })

    it('(a) shares trackedRuns across requests so Request #2 POST /cancel aborts Request #1 in-flight run', async () => {
      let notifyInFlight!: () => void
      const inFlightReady = new Promise<void>((resolve) => {
        notifyInFlight = resolve
      })

      const router = new AiRouter({
        projectId: 'proj_singleton_cancel',
        env: 'production',
        routes: { default: { primary: { provider: 'openai', model: 'gpt-4o-mini' }, fallbacks: [] } },
        onUsageCost: () => undefined,
        chatTransport: {
          async invokeTurn(req) {
            notifyInFlight()
            return await new Promise((resolve, reject) => {
              if (req.signal?.aborted) {
                const err = new Error('Aborted')
                err.name = 'AbortError'
                reject(err)
                return
              }
              const timer = setTimeout(() => {
                resolve({
                  content: 'too late',
                  toolCalls: [],
                  tokensIn: 10,
                  tokensOut: 5,
                  costUsd: 0.001,
                })
              }, 5000)
              req.signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer)
                  const err = new Error('Aborted by cancel')
                  err.name = 'AbortError'
                  reject(err)
                },
                { once: true },
              )
            })
          },
        },
      })

      const runtime = createSingletonAgentRuntime({
        agentOptions: {
          router,
          model: 'default',
          sessionStore: createMemoryAgentSessionStore(),
        },
        handlers: { basePath: '/api/agent' },
      })

      // Request #1: starts in-flight run with explicit operationId
      const req1Promise = runtime.handleRequest(
        new Request('https://app.example.com/api/agent/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'sess_cancel_singleton',
            operationId: 'run_abort_target',
            prompt: 'long task',
            stream: false,
          }),
        }),
        { actorKey: 'user:alice', requestId: 'req_1' },
      )

      await inFlightReady

      // Request #2: POST /runs/:runId/cancel against the SAME singleton runtime
      const cancelRes = await runtime.handleRequest(
        new Request('https://app.example.com/api/agent/runs/run_abort_target/cancel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
        { actorKey: 'user:alice', requestId: 'req_2' },
      )
      expect(cancelRes.status).toBe(200)
      expect(cancelRes.headers.get('x-request-id')).toBe('req_2')
      expect(await cancelRes.json()).toMatchObject({
        ok: true,
        runId: 'run_abort_target',
        cancelled: true,
      })

      const req1Res = await req1Promise
      expect(req1Res.status).toBe(200)
      expect(req1Res.headers.get('x-request-id')).toBe('req_1')
      const req1Json = (await req1Res.json()) as {
        stopReason: string
        cancelled?: boolean
      }
      expect(req1Json.stopReason).toBe('cancelled')
      expect(req1Json.cancelled).toBe(true)
    })

    it('(b) persists AiRouter circuit breaker state across sequential requests', async () => {
      let upstreamCalls = 0
      const router = new AiRouter({
        projectId: 'proj_singleton_cb',
        env: 'production',
        openThreshold: 2,
        fallbackThreshold: 1,
        cooldownMs: 60_000,
        routes: {
          default: {
            primary: { provider: 'openai', model: 'gpt-4o-mini' },
            fallbacks: [],
          },
        },
        onUsageCost: () => undefined,
        chatTransport: {
          async invokeTurn() {
            upstreamCalls += 1
            throw new GatewayHttpError(503, 'Upstream unavailable')
          },
        },
      })

      const runtime = createSingletonAgentRuntime({
        agentOptions: {
          router,
          model: 'default',
          healthKey: 'agent:singleton-cb',
          sessionStore: createMemoryAgentSessionStore(),
        },
        handlers: { basePath: '/api/agent', exposeInternalErrors: true },
      })

      const fireChat = (reqNum: number) =>
        runtime.handleRequest(
          new Request('https://app.example.com/api/agent/chat', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: `attempt ${reqNum}`, stream: false }),
          }),
          { actorKey: `user:cb_${reqNum}` },
        )

      expect(runtime.getRouteHealth()?.state).toBe('closed')

      // Request #1 fails -> consecutiveInfraFailures = 1 (degraded)
      const r1 = await fireChat(1)
      expect(r1.status).toBeGreaterThanOrEqual(500)
      expect(upstreamCalls).toBe(1)
      expect(runtime.getRouteHealth()?.state).toBe('degraded')
      expect(runtime.getRouteHealth()?.consecutiveInfraFailures).toBe(1)

      // Request #2 fails -> consecutiveInfraFailures = 2 (open!)
      const r2 = await fireChat(2)
      expect(r2.status).toBeGreaterThanOrEqual(500)
      expect(upstreamCalls).toBe(2)
      expect(runtime.getRouteHealth()?.state).toBe('open')

      // Request #3 fails FAST from circuit breaker without calling upstream transport!
      const r3 = await fireChat(3)
      expect(r3.status).toBeGreaterThanOrEqual(500)
      expect(upstreamCalls).toBe(2)
      const r3Body = (await r3.json()) as { message: string }
      expect(r3Body.message).toMatch(/Circuit breaker is OPEN/i)
    })

    it('(c) strictly isolates per-request actorKey, env, requestId, and db across concurrent requests while sharing dynamic capabilities SWR cache', async () => {
      const seenTransportEnv: Array<{ actorSecret: string; prompt: string }> = []
      const seenToolScopes: Array<{ actorKey: string; secret: string; requestId?: string }> = []
      let capResolveCount = 0

      const inspectScopeTool = defineAgentTool({
        name: 'inspect_scope',
        description: 'Reads per-request env secret',
        parameters: { type: 'object', properties: {} },
        execute: async (_args, ctx) => {
          // Yield to interleave concurrent requests
          await new Promise((r) => setTimeout(r, 15))
          const secret = String(ctx.env?.TENANT_SECRET ?? '')
          seenToolScopes.push({ actorKey: ctx.actorKey, secret, requestId: ctx.requestId })
          return { actorKey: ctx.actorKey, secret, requestId: ctx.requestId }
        },
      })

      const router = new AiRouter({
        projectId: 'proj_singleton_iso',
        env: 'production',
        routes: { default: { primary: { provider: 'openai', model: 'gpt-4o-mini' }, fallbacks: [] } },
        onUsageCost: () => undefined,
        chatTransport: {
          async invokeTurn(req) {
            const secret = String(req.env?.TENANT_SECRET ?? '')
            const lastMsg = req.messages[req.messages.length - 1]
            // Interleave concurrent requests to expose any shared-mutable-state leakage
            await new Promise((r) => setTimeout(r, secret === 'SECRET_ALPHA' ? 20 : 5))
            if (lastMsg?.role === 'tool') {
              return {
                content: `final:${secret}:${lastMsg.content}`,
                toolCalls: [],
                tokensIn: 10,
                tokensOut: 10,
                costUsd: 0.0001,
              }
            }
            seenTransportEnv.push({ actorSecret: secret, prompt: lastMsg?.content ?? '' })
            return {
              content: '',
              toolCalls: [{ id: `tc_${secret}`, name: 'inspect_scope', arguments: {} }],
              tokensIn: 10,
              tokensOut: 10,
              costUsd: 0.0001,
            }
          },
        },
      })

      let cachedCap: { flag: string } | null = null
      const capabilitiesCache = {
        async resolve() {
          if (!cachedCap) {
            capResolveCount += 1
            cachedCap = { flag: 'shared_cap_v1' }
          }
          return cachedCap
        },
      }

      const dbAlpha = createNodeSqliteAdapter(new DatabaseSync(':memory:'))
      const dbBeta = createNodeSqliteAdapter(new DatabaseSync(':memory:'))

      const runtime = createSingletonAgentRuntime({
        agentOptions: {
          router,
          model: 'default',
          tools: [inspectScopeTool],
        },
        handlers: { basePath: '/api/agent' },
        capabilities: capabilitiesCache,
        resolveScopeFromCapabilities: (cap) => ({
          meta: { capFlag: cap.flag },
        }),
      })

      // Fire two concurrent requests with completely different actorKey, env, requestId, and db
      const [resAlpha, resBeta] = await Promise.all([
        runtime.handleRequest(
          new Request('https://app.example.com/api/agent/chat', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: 'sess_alpha', prompt: 'hello alpha', stream: false }),
          }),
          {
            actorKey: 'user:alpha',
            env: { TENANT_SECRET: 'SECRET_ALPHA' },
            requestId: 'req_alpha',
            db: dbAlpha,
          },
        ),
        runtime.handleRequest(
          new Request('https://app.example.com/api/agent/chat', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: 'sess_beta', prompt: 'hello beta', stream: false }),
          }),
          {
            actorKey: 'user:beta',
            env: { TENANT_SECRET: 'SECRET_BETA' },
            requestId: 'req_beta',
            db: dbBeta,
          },
        ),
      ])

      expect(resAlpha.status).toBe(200)
      expect(resBeta.status).toBe(200)
      expect(resAlpha.headers.get('x-request-id')).toBe('req_alpha')
      expect(resBeta.headers.get('x-request-id')).toBe('req_beta')

      const bodyAlpha = (await resAlpha.json()) as { outputText: string }
      const bodyBeta = (await resBeta.json()) as { outputText: string }

      expect(bodyAlpha.outputText).toContain('SECRET_ALPHA')
      expect(bodyAlpha.outputText).toContain('user:alpha')
      expect(bodyAlpha.outputText).toContain('req_alpha')
      expect(bodyAlpha.outputText).not.toContain('SECRET_BETA')

      expect(bodyBeta.outputText).toContain('SECRET_BETA')
      expect(bodyBeta.outputText).toContain('user:beta')
      expect(bodyBeta.outputText).toContain('req_beta')
      expect(bodyBeta.outputText).not.toContain('SECRET_ALPHA')

      // Verify tool contexts & transport envs never cross-contaminated
      expect(seenTransportEnv).toEqual(
        expect.arrayContaining([
          { actorSecret: 'SECRET_ALPHA', prompt: 'hello alpha' },
          { actorSecret: 'SECRET_BETA', prompt: 'hello beta' },
        ]),
      )
      expect(seenToolScopes).toEqual(
        expect.arrayContaining([
          { actorKey: 'user:alpha', secret: 'SECRET_ALPHA', requestId: 'req_alpha' },
          { actorKey: 'user:beta', secret: 'SECRET_BETA', requestId: 'req_beta' },
        ]),
      )

      // Dynamic capabilities SWR cache was resolved once across both requests
      expect(capResolveCount).toBe(1)

      // Tenant Beta cannot read Tenant Alpha's session even on Alpha's DB (403), and Alpha's session doesn't exist in Beta's DB (404)
      const crossDbRead = await runtime.handleRequest(
        new Request('https://app.example.com/api/agent/sessions/sess_alpha', { method: 'GET' }),
        { actorKey: 'user:beta', db: dbBeta },
      )
      expect(crossDbRead.status).toBe(404)

      const crossActorSameDbRead = await runtime.handleRequest(
        new Request('https://app.example.com/api/agent/sessions/sess_alpha', { method: 'GET' }),
        { actorKey: 'user:beta', db: dbAlpha },
      )
      expect(crossActorSameDbRead.status).toBe(403)
    })
  })
})
