import { createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineAction } from '@aisaaskit/core'
import {
  RESERVED_AGENT_META_KEYS,
  createAgent,
  createAgentHandlers,
  createMemoryAgentSessionStore,
} from '../agent.js'
import { createAgentSkillRegistry } from '../agent-skills.js'
import {
  createDynamicAiRouter,
  createOpenAiCompatibleGatewayTransport,
  type ChatGatewayTurnOutput,
} from '../ai.js'
import { createActionClient } from '../client.js'
import {
  registerCommerce,
  type CommerceApp,
  type CommerceContext,
  type CommerceDb,
  type CommerceRefundEvent,
  type CommerceStatement,
  type PlanDefinition,
} from '../commerce.js'
import {
  CreditsLedger,
  SqlCreditsLedgerStore,
  InMemoryCreditsLedgerStore,
  createCommerceCreditsHooks,
  type SqlExecutor,
} from '../credits.js'
import { assertSafeUrl, safeFetch } from '../edge.js'
import { createEmailSender } from '../email.js'
import { createFlagClient } from '../flags.js'
import { createFetchActionHandler } from '../http.js'
import { createMcpHttpClient } from '../mcp-client.js'
import { createMcpServerHandler } from '../mcp-server.js'
import { createHttpSandboxAdapter } from '../sandbox.js'
import { createCloudflareCdnClient, createS3CompatibleStorage } from '../storage.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function createSqliteSqlExecutor(db: DatabaseSync): SqlExecutor {
  const execOne = (sql: string, params: readonly unknown[] = []) => {
    const trimmed = sql.trim().toUpperCase()
    const stmt = db.prepare(sql)
    if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA')) {
      const rows = stmt.all(...(params as any[])) as Record<string, unknown>[]
      return { rows, changes: 0 }
    }
    const res = stmt.run(...(params as any[]))
    return { rows: [], changes: Number(res.changes ?? 0) }
  }
  return {
    async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
      return execOne(sql, params).rows as T[]
    },
    async run(sql: string, params: readonly unknown[] = []) {
      return { changes: execOne(sql, params).changes }
    },
    async batch(statements) {
      db.exec('BEGIN')
      try {
        const out = statements.map((s) => execOne(s.sql, s.params ?? []))
        db.exec('COMMIT')
        return out
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
  }
}

function createCommerceSqlite() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      email TEXT,
      pro INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
  `)
  const wrapStmt = (sql: string, bound: unknown[] = []): CommerceStatement => ({
    bind(...values: unknown[]) {
      return wrapStmt(sql, values)
    },
    async first<T = Record<string, unknown>>() {
      const row = db.prepare(sql).get(...(bound as any[]))
      return (row ?? null) as T | null
    },
    async all<T = Record<string, unknown>>() {
      const results = db.prepare(sql).all(...(bound as any[])) as T[]
      return { results }
    },
    async run() {
      const res = db.prepare(sql).run(...(bound as any[]))
      return { success: true, meta: { changes: Number(res.changes ?? 0) } }
    },
  })
  const DB: CommerceDb = {
    prepare(sql: string) {
      return wrapStmt(sql)
    },
    async batch(statements: CommerceStatement[]) {
      const out: unknown[] = []
      for (const s of statements) out.push(await s.run())
      return out
    },
  }
  return { db, DB }
}

function createMiniCommerceApp() {
  const routes = new Map<string, (c: CommerceContext) => Promise<Response> | Response>()
  const app: CommerceApp = {
    get(p, h) {
      routes.set(`GET ${p}`, h)
    },
    post(p, h) {
      routes.set(`POST ${p}`, h)
    },
    patch(p, h) {
      routes.set(`PATCH ${p}`, h)
    },
    delete(p, h) {
      routes.set(`DELETE ${p}`, h)
    },
    use() {},
  }
  const dispatch = async (
    method: 'GET' | 'POST',
    path: string,
    env: Record<string, unknown>,
    opts: { headers?: Record<string, string>; body?: string } = {},
  ): Promise<Response> => {
    const handler = routes.get(`${method} ${path}`)
    if (!handler) return new Response('Not Found', { status: 404 })
    const rawBody = opts.body ?? ''
    const req = new Request(`https://app.example.com${path}`, {
      method,
      headers: opts.headers,
      ...(method === 'POST' ? { body: rawBody } : {}),
    })
    const c: CommerceContext = {
      req: {
        url: req.url,
        method,
        raw: req,
        header(name: string) {
          return req.headers.get(name) ?? undefined
        },
        query(name: string) {
          return new URL(req.url).searchParams.get(name) ?? undefined
        },
        async json<T = unknown>() {
          return JSON.parse(rawBody || '{}') as T
        },
        async text() {
          return rawBody
        },
      },
      env: env as any,
      text(body: string, status = 200) {
        return new Response(body, { status })
      },
      json(body: unknown, status = 200) {
        return new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        })
      },
      redirect(location: string, status = 302) {
        return new Response(null, { status, headers: { location } })
      },
    }
    return await handler(c)
  }
  return { app, dispatch }
}

function signStripe(rawBody: string, secret: string, tsSec = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac('sha256', secret).update(`${tsSec}.${rawBody}`).digest('hex')
  return `t=${tsSec},v1=${sig}`
}

describe('Kit P0/P1/P2 audit regressions (TK-11311cac0eae)', () => {
  describe('1. [P0] Paid MCP X-Request-Id cross-tenant 0-credit bypass & reserveAtomic hardening', () => {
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

    it.each(['memory', 'd1'] as const)(
      'reserveAtomic (%s) rejects cross-tenant collision, finalized replay, and amount/feature mismatch',
      async (storeKind) => {
        const sqliteBundle = storeKind === 'd1' ? createCommerceSqlite() : null
        const store =
          storeKind === 'd1'
            ? new SqlCreditsLedgerStore(sqliteBundle!.DB as any)
            : new InMemoryCreditsLedgerStore()
        const ledger = new CreditsLedger(store)
        try {
          await ledger.init()
          await ledger.grant({ grantId: 'g1', accountId: 'acct_a', source: 'topup', amount: 100 })
          await ledger.grant({ grantId: 'g2', accountId: 'acct_b', source: 'topup', amount: 100 })

          await ledger.reserve({
            operationId: 'op_shared',
            accountId: 'acct_a',
            feature: 'scan',
            amount: 10,
          })

          // Cross-tenant collision on active reservation -> FORBIDDEN
          await expect(
            ledger.reserve({
              operationId: 'op_shared',
              accountId: 'acct_b',
              feature: 'scan',
              amount: 10,
            }),
          ).rejects.toMatchObject({ code: 'FORBIDDEN' })

          // Same-tenant mismatch on amount or feature -> IDEMPOTENCY_CONFLICT
          await expect(
            ledger.reserve({
              operationId: 'op_shared',
              accountId: 'acct_a',
              feature: 'scan',
              amount: 20,
            }),
          ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })

          await expect(
            ledger.reserve({
              operationId: 'op_shared',
              accountId: 'acct_a',
              feature: 'other_feature',
              amount: 10,
            }),
          ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })

          // Exact same-tenant retry while still 'reserved' -> idempotent OK
          const retry = await ledger.reserve({
            operationId: 'op_shared',
            accountId: 'acct_a',
            feature: 'scan',
            amount: 10,
          })
          expect(retry.status).toBe('reserved')

          // Commit reservation, then attempt replay -> IDEMPOTENCY_CONFLICT
          await ledger.commit('op_shared')
          await expect(
            ledger.reserve({
              operationId: 'op_shared',
              accountId: 'acct_a',
              feature: 'scan',
              amount: 10,
            }),
          ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
        } finally {
          sqliteBundle?.db.close()
        }
      },
    )
  })

  describe('2. [P1] Workerd detached globalThis.fetch Illegal invocation guard', () => {
    it('invokes globalThis.fetch with receiver === globalThis across ai, email, sandbox, storage, client, flags, agent-skills, and mcp-client', async () => {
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
        if (url.includes('/chat/completions')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: 'chatcmpl_1',
                model: 'gpt-4o-mini',
                choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 1, completion_tokens: 1 },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          )
        }
        if (url.includes('/ai/routing')) {
          return Promise.resolve(
            new Response(JSON.stringify({ ok: true, rules: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          )
        }
        if (url.includes('/flags/evaluate')) {
          return Promise.resolve(
            new Response(JSON.stringify({ flags: { beta: true } }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          )
        }
        if (url.includes('/purge_cache')) {
          return Promise.resolve(
            new Response(JSON.stringify({ success: true, result: { id: 'z1' } }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          )
        }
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
        if (url.includes('/api/ping')) {
          return Promise.resolve(
            new Response(JSON.stringify({ ok: true, data: { ok: true } }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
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

      // 1. ai.ts: createOpenAiCompatibleGatewayTransport (default & explicit globalThis.fetch)
      const gw = createOpenAiCompatibleGatewayTransport({
        baseUrl: 'https://gateway.example.com/v1',
        apiKey: 'test-key',
      })
      const turn = await gw.invokeTurn({
        target: { provider: 'openai', model: 'gpt-4o-mini' },
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(turn.content).toBe('ok')

      // 2. ai.ts: createDynamicAiRouter with explicit fetchImpl: globalThis.fetch
      const dynRouter = createDynamicAiRouter({
        projectId: 'proj_1',
        dashboardUrl: 'https://console.example.com',
        dashboardToken: 'tok_1',
        fetchImpl: globalThis.fetch,
        defaultRoute: {
          primary: { provider: 'openai', model: 'gpt-4o-mini', baseUrl: 'https://gateway.example.com/v1' },
          fallbacks: [],
        },
      })
      await dynRouter.resolveRoute()

      // 3. email.ts: createEmailSender
      const sender = createEmailSender({
        provider: 'resend',
        apiKey: 're_test_123',
        from: 'noreply@example.com',
      })
      const sent = await sender.send({ to: 'user@example.com', subject: 'hi', text: 'hello' })
      expect(sent.ok).toBe(true)

      // 4. sandbox.ts: createHttpSandboxAdapter
      const sbx = createHttpSandboxAdapter({ baseUrl: 'https://runner.example.com' })
      await sbx.exec('echo hi')

      // 5. storage.ts: createS3CompatibleStorage + createCloudflareCdnClient
      const s3 = createS3CompatibleStorage({
        endpoint: 'https://s3.example.com',
        bucket: 'my-bucket',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
      })
      await s3.put('hello.txt', 'world')

      const cdn = createCloudflareCdnClient({
        baseUrl: 'https://cdn.example.com',
        zoneId: 'zone_1',
        apiToken: 'cf_tok',
      })
      await cdn.purgeUrls(['https://cdn.example.com/a.png'])

      // 6. client.ts: createActionClient
      const pingAction = defineAction({
        name: 'ping',
        summary: 'Ping endpoint',
        effect: 'write',
        auth: 'public',
        expose: { http: 'POST /api/ping' },
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
      })
      const client = createActionClient({ baseUrl: 'https://api.example.com' })
      const pingRes = await client.call(pingAction, {})
      expect(pingRes.ok).toBe(true)

      // 7. flags.ts: createFlagClient with explicit fetchImpl: globalThis.fetch
      const flags = createFlagClient({
        projectId: 'proj_1',
        env: 'production',
        baseUrl: 'https://console.example.com',
        token: 'tok_1',
        fetchImpl: globalThis.fetch,
      })
      await flags.evaluate({ actorKey: 'anon:1' })

      // 8. agent-skills.ts: createAgentSkillRegistry
      const skills = createAgentSkillRegistry({
        sources: [{ kind: 'remote', url: 'https://cdn.example.com/skills/demo.md' }],
      })
      await skills.listSkills()

      // 9. mcp-client.ts: createMcpHttpClient
      const mcpClient = createMcpHttpClient({ name: 'test-mcp', url: 'https://mcp.example.com/mcp-rpc' })
      await mcpClient.initialize()

      expect(strictCalls).toBeGreaterThanOrEqual(10)
    })
  })

  describe('3. [P1] Stripe cumulative charge.amount_refunded delta, route bad-sig 401 & intro-window partial-refund clawback', () => {
    it('computes incremental delta on sequential Stripe partial refunds and rejects invalid Stripe signatures with 401', async () => {
      const { db, DB } = createCommerceSqlite()
      const { app, dispatch } = createMiniCommerceApp()
      const stripeSecret = 'whsec_test_audit_123'
      const refunds: CommerceRefundEvent[] = []
      const plans: PlanDefinition[] = [
        {
          id: 'pro_annual',
          name: 'Pro Annual',
          priceId: 'price_pro_annual',
          stripePriceId: 'price_pro_annual',
          amountCents: 10_000,
          currency: 'USD',
          interval: 'year',
          credits: 1000,
        },
      ]

      registerCommerce(app, {
        siteId: 'audit-site',
        provider: 'stripe',
        plans,
        hooks: {
          onRefund(evt) {
            refunds.push(evt)
          },
        },
      })

      const env = {
        DB,
        STRIPE_SECRET_KEY: 'sk_test_123',
        STRIPE_WEBHOOK_SECRET: stripeSecret,
      }

      try {
        db.prepare("INSERT INTO accounts(id, email, pro, updated_at) VALUES('acct_refund_1', 'r@example.com', 0, '2026-12-01T00:00:00Z')").run()
        // Route-level Stripe bad-signature test -> MUST return 401
        const badBody = JSON.stringify({ id: 'evt_bad', type: 'charge.refunded', data: { object: {} } })
        const badRes = await dispatch('POST', '/api/billing/webhook', env, {
          headers: { 'stripe-signature': 't=1700000000,v1=deadbeef' },
          body: badBody,
        })
        expect(badRes.status).toBe(401)

        // Seed paid checkout first
        const checkoutBody = JSON.stringify({
          id: 'evt_chk_1',
          type: 'checkout.session.completed',
          created: 1_766_650_000,
          data: {
            object: {
              id: 'pi_refund_test',
              payment_status: 'paid',
              customer: 'cus_refund_1',
              client_reference_id: 'acct_refund_1',
              amount_total: 10_000,
              currency: 'usd',
              metadata: { plan: 'pro_annual', account_id: 'acct_refund_1' },
            },
          },
        })
        const chkRes = await dispatch('POST', '/api/billing/webhook', env, {
          headers: { 'stripe-signature': signStripe(checkoutBody, stripeSecret) },
          body: checkoutBody,
        })
        expect(chkRes.status).toBe(200)

        // Partial refund #1: 3000 cents (cumulative 3000)
        const ref1Body = JSON.stringify({
          id: 'evt_ref_1',
          type: 'charge.refunded',
          created: 1_766_650_100,
          data: {
            object: {
              id: 'ch_refund_1',
              payment_intent: 'pi_refund_test',
              customer: 'cus_refund_1',
              amount: 10_000,
              amount_refunded: 3000,
              currency: 'usd',
            },
          },
        })
        expect(
          (
            await dispatch('POST', '/api/billing/webhook', env, {
              headers: { 'stripe-signature': signStripe(ref1Body, stripeSecret) },
              body: ref1Body,
            })
          ).status,
        ).toBe(200)

        // Partial refund #2: +2000 cents (Stripe sends cumulative amount_refunded = 5000)
        const ref2Body = JSON.stringify({
          id: 'evt_ref_2',
          type: 'charge.refunded',
          created: 1_766_650_200,
          data: {
            object: {
              id: 'ch_refund_1',
              payment_intent: 'pi_refund_test',
              customer: 'cus_refund_1',
              amount: 10_000,
              amount_refunded: 5000,
              currency: 'usd',
            },
          },
        })
        expect(
          (
            await dispatch('POST', '/api/billing/webhook', env, {
              headers: { 'stripe-signature': signStripe(ref2Body, stripeSecret) },
              body: ref2Body,
            })
          ).status,
        ).toBe(200)

        // Stale/duplicate cumulative amount_refunded = 5000 with new event_id -> 0 delta, does NOT re-fire onRefund
        const refStaleBody = JSON.stringify({
          id: 'evt_ref_stale',
          type: 'charge.refunded',
          created: 1_766_650_250,
          data: {
            object: {
              id: 'ch_refund_1',
              payment_intent: 'pi_refund_test',
              customer: 'cus_refund_1',
              amount: 10_000,
              amount_refunded: 5000,
              currency: 'usd',
            },
          },
        })
        expect(
          (
            await dispatch('POST', '/api/billing/webhook', env, {
              headers: { 'stripe-signature': signStripe(refStaleBody, stripeSecret) },
              body: refStaleBody,
            })
          ).status,
        ).toBe(200)

        expect(refunds).toHaveLength(2)
        expect(refunds[0]).toMatchObject({ partial: true, amountCents: 3000 })
        expect(refunds[1]).toMatchObject({ partial: true, amountCents: 2000 })
      } finally {
        db.close()
      }
    })

    it('claws back exact incremental intro credits across sequential partial refunds during the intro window', async () => {
      const ledger = new CreditsLedger(new InMemoryCreditsLedgerStore())
      const hooks = createCommerceCreditsHooks({
        getLedger: () => ledger,
        introWindowDays: 14,
        introCredits: 300,
      })

      const plan: PlanDefinition = {
        id: 'pro_annual',
        name: 'Pro Annual',
        mode: 'subscription',
        priceId: 'price_annual',
        amountCents: 10_000,
        currency: 'USD',
        interval: 'year',
        credits: 1000,
      }

      // Mint intro window grant: 30% of 1000 = 300 credits minted now
      await hooks.onPaymentConfirmed!({
        env: {},
        db: {} as any,
        provider: 'stripe',
        accountId: 'acct_intro',
        planId: 'pro_annual',
        plan,
        transactionId: 'txn_intro_1',
        subscriptionId: 'sub_intro_1',
        amountCents: 10_000,
        currency: 'USD',
        eventId: 'evt_pay_1',
        occurredAt: '2026-12-01T00:00:00.000Z',
      })
      expect((await ledger.getBalance('acct_intro')).available).toBe(300)

      // Partial refund #1: 80% (8000 cents) -> scaledFullCredits = 200 -> claw back 300 - 200 = 100 (remaining = 200)
      await hooks.onRefund!({
        env: {},
        db: {} as any,
        provider: 'stripe',
        accountId: 'acct_intro',
        planId: 'pro_annual',
        plan,
        transactionId: 'txn_intro_1',
        subscriptionId: 'sub_intro_1',
        amountCents: 8000,
        currency: 'USD',
        eventId: 'evt_ref_intro_1',
        occurredAt: '2026-12-02T00:00:00.000Z',
        partial: true,
        chargeback: false,
      })
      expect((await ledger.getBalance('acct_intro')).available).toBe(200)

      // Partial refund #2: +10% (1000 cents, cumulative 90%) -> scaledFullCredits = 100
      // Incremental clawback MUST be 100 (NOT 200!), leaving remaining = 100!
      await hooks.onRefund!({
        env: {},
        db: {} as any,
        provider: 'stripe',
        accountId: 'acct_intro',
        planId: 'pro_annual',
        plan,
        transactionId: 'txn_intro_1',
        subscriptionId: 'sub_intro_1',
        amountCents: 1000,
        currency: 'USD',
        eventId: 'evt_ref_intro_2',
        occurredAt: '2026-12-03T00:00:00.000Z',
        partial: true,
        chargeback: false,
      })
      expect((await ledger.getBalance('acct_intro')).available).toBe(100)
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

  describe('5. [P2] IPv6 IMDS blocking & http.ts maskForPlan fail-closed on public actions', () => {
    it('blocks IPv6 IMDS targets (::ffff:169.254.169.254, fd00:ec2::254) even with allowInitialPrivateOrigin', async () => {
      for (const imdsUrl of [
        'http://[::ffff:169.254.169.254]/latest/meta-data/',
        'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
        'http://[fd00:ec2::254]/latest/meta-data/',
        'http://[::ffff:100.100.100.200]/latest/meta-data/',
      ]) {
        await expect(assertSafeUrl(imdsUrl)).rejects.toMatchObject({ code: 'SSRF_BLOCKED' })
        await expect(
          safeFetch(imdsUrl, {}, { allowInitialPrivateOrigin: true }),
        ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' })
      }
    })

    it('applies default free paywall mask on public actions with maskForPlan even without actor or custom masker', async () => {
      const publicReportAction = defineAction({
        name: 'public_report',
        summary: 'Public report with free plan mask',
        effect: 'read',
        auth: 'public',
        maskForPlan: 'free',
        httpRoute: { method: 'POST', path: '/api/report' },
        input: z.object({}),
        output: z.object({
          items: z.array(z.string()),
        }),
      })

      const handler = createFetchActionHandler(publicReportAction, async () => ({
        items: ['i1', 'i2', 'i3', 'i4', 'i5'],
      }))

      const res = await handler(
        new Request('https://app.example.com/api/report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
      )
      expect(res.status).toBe(200)
      const json = (await res.json()) as { data: { items: string[]; masked: boolean; lockedCount: number } }
      expect(json.data.masked).toBe(true)
      expect(json.data.items).toHaveLength(3)
      expect(json.data.lockedCount).toBe(2)
    })
  })
})
