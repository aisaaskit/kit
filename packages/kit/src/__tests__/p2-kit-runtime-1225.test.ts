import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineAction } from '@aisaaskit/core'
import { resolveFetchImpl } from '../_fetch.js'
import { createNodeSqliteAdapter } from '../adapters.js'
import {
  createDynamicAiRouter,
  createOpenAiCompatibleGatewayTransport,
} from '../ai.js'
import { createAnalyticsClient } from '../analytics.js'
import { createActionClient } from '../client.js'
import type { CommerceDb, CommerceStatement, PlanDefinition } from '../commerce.js'
import {
  createCommerceCreditsHooks,
  createCreditsLedger,
  InMemoryCreditsLedgerStore,
  SqlCreditsLedgerStore,
  type CreditsLedger,
} from '../credits.js'
import { safeFetch } from '../edge.js'
import { createEmailSender } from '../email.js'
import { createFlagClient } from '../flags.js'
import { createFetchActionHandler } from '../http.js'
import { createCloudflareCdnClient, createS3CompatibleStorage } from '../storage.js'

function createSqliteCommerceDb(db: DatabaseSync): CommerceDb {
  const wrapStmt = (sql: string, bound: unknown[] = []): CommerceStatement => ({
    bind(...values: unknown[]) {
      return wrapStmt(sql, values)
    },
    run() {
      const res = db.prepare(sql).run(...(bound as never[]))
      return { success: true, meta: { changes: Number(res.changes ?? 0) } }
    },
    all() {
      const results = db.prepare(sql).all(...(bound as never[]))
      return { results }
    },
    first<T = unknown>() {
      const row = db.prepare(sql).get(...(bound as never[]))
      return (row ?? null) as T | null
    },
  })
  return {
    prepare(query: string) {
      return wrapStmt(query)
    },
    batch(statements: CommerceStatement[]) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const out = statements.map((s) => s.run())
        db.exec('COMMIT')
        return out
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
  }
}

describe('P2 Kit Security, Credits & Workerd Fetch', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  // -------------------------------------------------------------------------
  // 1. [P0] CreditsLedger reserveAtomic conflict guards
  // -------------------------------------------------------------------------
  describe('1. [P0] CreditsLedger reserveAtomic conflict guards', () => {
    for (const backend of ['memory', 'sqlite'] as const) {
      it(`rejects cross-account, amount-mismatch, and settled/released operationId re-reserve in CreditsLedger (${backend})`, async () => {
        const ledger: CreditsLedger =
          backend === 'memory'
            ? createCreditsLedger(new InMemoryCreditsLedgerStore())
            : createCreditsLedger(
                new SqlCreditsLedgerStore(createNodeSqliteAdapter(new DatabaseSync(':memory:'))),
              )
        await ledger.init()

        await ledger.grant({ grantId: 'g1', accountId: 'acct_a', amount: 100, source: 'topup' })
        await ledger.grant({ grantId: 'g2', accountId: 'acct_b', amount: 100, source: 'topup' })

        const res1 = await ledger.reserve({
          operationId: 'op_shared',
          accountId: 'acct_a',
          feature: 'scan',
          amount: 10,
        })
        expect(res1.status).toBe('reserved')

        // Same account, same amount, still reserved -> idempotent retry succeeds
        const retryOk = await ledger.reserve({
          operationId: 'op_shared',
          accountId: 'acct_a',
          feature: 'scan',
          amount: 10,
        })
        expect(retryOk.operationId).toBe('op_shared')
        expect((await ledger.getBalance('acct_a')).reserved).toBe(10)

        // Cross-account conflict -> rejected with FORBIDDEN
        await expect(
          ledger.reserve({
            operationId: 'op_shared',
            accountId: 'acct_b',
            feature: 'scan',
            amount: 10,
          }),
        ).rejects.toMatchObject({ code: 'FORBIDDEN' })

        // Amount-mismatch conflict -> rejected with IDEMPOTENCY_CONFLICT
        await expect(
          ledger.reserve({
            operationId: 'op_shared',
            accountId: 'acct_a',
            feature: 'scan',
            amount: 25,
          }),
        ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })

        // Commit reservation -> subsequent re-reserve of committed operationId MUST reject
        await ledger.commit('op_shared')
        await expect(
          ledger.reserve({
            operationId: 'op_shared',
            accountId: 'acct_a',
            feature: 'scan',
            amount: 10,
          }),
        ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })

        // Released reservation -> subsequent re-reserve MUST reject
        await ledger.reserve({
          operationId: 'op_rel',
          accountId: 'acct_a',
          feature: 'scan',
          amount: 5,
        })
        await ledger.release('op_rel', 'aborted')
        await expect(
          ledger.reserve({
            operationId: 'op_rel',
            accountId: 'acct_a',
            feature: 'scan',
            amount: 5,
          }),
        ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
      })
    }
  })

  // -------------------------------------------------------------------------
  // 2. [P1] Detached globalThis.fetch Illegal invocation guard for workerd
  // -------------------------------------------------------------------------
  describe('2. [P1] resolveFetchImpl & workerd strict globalThis receiver safety', () => {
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

    it('invokes receiver-strict globalThis.fetch without Illegal invocation via resolveFetchImpl', async () => {
      const strict = installWorkerdStrictFetch(() => new Response('ok', { status: 200 }))

      // Confirm detached bare call throws Illegal invocation (mimicking workerd)
      expect(() => {
        const detached = globalThis.fetch
        void detached('https://example.com/ping')
      }).toThrow(/Illegal invocation/)

      // Both omitted arg and explicitly passing globalThis.fetch must succeed
      const wrappedDefault = resolveFetchImpl()
      const wrappedExplicit = resolveFetchImpl(strict)
      expect((await wrappedDefault('https://example.com/a')).status).toBe(200)
      expect((await wrappedExplicit('https://example.com/b')).status).toBe(200)

      // Custom fetchImpl is preserved as-is
      const custom = vi.fn(async () => new Response('custom', { status: 201 }))
      const wrappedCustom = resolveFetchImpl(custom as unknown as typeof fetch)
      expect(wrappedCustom).toBe(custom)
      expect((await wrappedCustom('https://example.com/c')).status).toBe(201)
    })

    it('keeps ai, email, storage, client, flags, edge, and analytics safe under strict globalThis.fetch', async () => {
      installWorkerdStrictFetch((url) => {
        if (url.includes('/chat/completions')) {
          return new Response(
            JSON.stringify({
              choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.includes('/ai/routing')) {
          return new Response(JSON.stringify({ configured: false }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.includes('/flags/evaluate')) {
          return new Response(JSON.stringify({ flags: { beta: { enabled: true } } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.includes('/purge_cache')) {
          return new Response(JSON.stringify({ success: true, result: { id: 'p1' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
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
        return new Response(JSON.stringify({ ok: true, id: 'm1', data: { ok: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      })

      // 1. ai.ts OpenAI-compatible gateway transport
      const transport = createOpenAiCompatibleGatewayTransport({
        baseUrl: 'https://gateway.example.com/v1',
        apiKey: 'sk-test',
        fetchImpl: globalThis.fetch,
      })
      const turn = await transport.invokeTurn({
        target: { provider: 'openai', model: 'gpt-4o-mini' },
        attemptId: 'att-1',
        messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: new Date().toISOString() }],
      })
      expect(turn.content).toBe('hi')

      // 2. ai.ts createDynamicAiRouter
      const dynRouter = createDynamicAiRouter({
        projectId: 'proj',
        targetEnv: 'production',
        dashboardUrl: 'https://dash.example.com',
        dashboardToken: 'tok',
        fetchImpl: globalThis.fetch,
        defaultRoute: { primary: { provider: 'openai', model: 'gpt-4o-mini' }, fallbacks: [] },
      })
      expect((await dynRouter.resolveRoute()).source).toBe('local_fallback')

      // 3. email.ts
      const sender = createEmailSender({
        provider: 'webhook',
        webhookUrl: 'https://hooks.example.com/mail',
        from: 'App <noreply@example.com>',
      })
      const sent = await sender.send({ to: 'u@example.com', subject: 'Hi', text: 'Hello' })
      expect(sent.ok).toBe(true)

      // 4. storage.ts (S3 + Cloudflare CDN)
      const s3 = createS3CompatibleStorage({
        endpoint: 'https://s3.example.com',
        bucket: 'bkt',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
      })
      await s3.put('hello.txt', 'world')

      const cdn = createCloudflareCdnClient({
        baseUrl: 'https://cdn.example.com',
        zoneId: 'z1',
        apiToken: 'tok',
      })
      expect((await cdn.purgeUrls(['https://cdn.example.com/a.png'])).purgedCount).toBe(1)

      // 6. client.ts
      const pingAction = defineAction({
        name: 'ping',
        summary: 'Ping',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        effect: 'read',
        auth: 'public',
        expose: { http: 'POST /api/ping' },
        handler: async () => ({ ok: true }),
      })
      const client = createActionClient({ baseUrl: 'https://api.example.com' })
      expect(await client.call(pingAction, {})).toMatchObject({ ok: true, data: { ok: true } })

      // 7. flags.ts
      const flags = createFlagClient({
        projectId: 'proj',
        env: 'production',
        baseUrl: 'https://dash.example.com',
        token: 'tok',
        fetchImpl: globalThis.fetch,
      })
      expect((await flags.evaluate({ actorKey: 'u1' })).beta?.enabled).toBe(true)

      // 8. edge.ts safeFetch
      expect((await safeFetch('https://public.example.com/ok')).status).toBe(200)

      // 9. analytics.ts
      const analytics = createAnalyticsClient({
        endpoint: 'https://app.example.com/e',
        projectId: 'proj',
        env: 'production',
        actorKey: 'user:1',
        visitorId: 'v_1',
        validator: {
          validate: (_name, props) => ({ ok: true, data: props }),
        } as any,
      })
      expect((await analytics.track('page_view', {})).sent).toBe(true)
    })
  })

  // -------------------------------------------------------------------------
  // 3. [P1] Intro-Window Sequential Partial-Refund Over-Clawback
  // -------------------------------------------------------------------------
  describe('3. [P1] Intro-window sequential partial-refund incremental clawback', () => {
    it('claws back 50cr on 1st refund (60%) and 100cr on 2nd refund (20%) leaving 100cr (NOT 50cr)', async () => {
      const sqlite = new DatabaseSync(':memory:')
      const commerceDb = createSqliteCommerceDb(sqlite)
      const clock = { now: Date.UTC(2026, 11, 1, 0, 0, 0) }
      const env = { DB: commerceDb, ENVIRONMENT: 'production' }

      const proPlan: PlanDefinition = {
        id: 'pro_monthly',
        label: 'Pro Monthly',
        mode: 'subscription',
        interval: 'month',
        amountCents: 10000, // $100
        credits: 500,
        introCredits: 250,
        introWindowDays: 14,
      }

      const hooks = createCommerceCreditsHooks({ now: () => clock.now })
      const ledger = createCreditsLedger(commerceDb, { now: () => clock.now })

      // Day 0: initial subscription -> 250 intro credits granted (full=500)
      await hooks.onPaymentConfirmed!({
        env,
        db: commerceDb,
        provider: 'stripe',
        accountId: 'acct_seq_ref',
        planId: 'pro_monthly',
        plan: proPlan,
        transactionId: 'txn_seq_1',
        subscriptionId: 'sub_seq_1',
        amountCents: 10000,
        currency: 'USD',
        eventId: 'evt_pay_1',
        occurredAt: new Date(clock.now).toISOString(),
      })
      expect((await ledger.getBalance('acct_seq_ref')).available).toBe(250)

      // Day 3: 1st partial refund = 60% ($60) -> scaledFullCredits = 200 -> clawback 50cr -> remaining 200cr
      clock.now += 3 * 24 * 60 * 60 * 1000
      await hooks.onRefund!({
        env,
        db: commerceDb,
        provider: 'stripe',
        accountId: 'acct_seq_ref',
        planId: 'pro_monthly',
        plan: proPlan,
        transactionId: 'txn_seq_1',
        amountCents: 6000,
        currency: 'USD',
        partial: true,
        chargeback: false,
        eventId: 'evt_ref_1',
        occurredAt: new Date(clock.now).toISOString(),
      })
      expect((await ledger.getBalance('acct_seq_ref')).available).toBe(200)
      expect((await ledger.getGrant('pay:txn_seq_1'))?.metadata?.cumulativeClawedBack).toBe(50)

      // Day 5: 2nd partial refund = 20% ($20, cumulative 80%) -> scaledFullCredits = 100 -> clawback 100cr -> remaining 100cr!
      clock.now += 2 * 24 * 60 * 60 * 1000
      await hooks.onRefund!({
        env,
        db: commerceDb,
        provider: 'stripe',
        accountId: 'acct_seq_ref',
        planId: 'pro_monthly',
        plan: proPlan,
        transactionId: 'txn_seq_1',
        amountCents: 2000,
        currency: 'USD',
        partial: true,
        chargeback: false,
        eventId: 'evt_ref_2',
        occurredAt: new Date(clock.now).toISOString(),
      })
      expect((await ledger.getBalance('acct_seq_ref')).available).toBe(100)
      expect((await ledger.getGrant('pay:txn_seq_1'))?.metadata?.cumulativeClawedBack).toBe(150)
    })
  })

  // -------------------------------------------------------------------------
  // 5. [P2] IPv6 Cloud Metadata SSRF & Public maskForPlan fail-closed
  // -------------------------------------------------------------------------
  describe('5. [P2] IPv6 cloud metadata SSRF protection & public route maskForPlan default', () => {
    it('blocks IPv4-mapped metadata and AWS IMDSv2 IPv6 even with allowInitialPrivateOrigin: true', async () => {
      const mockFetch = vi.fn(async () => new Response('should-not-run'))
      const blockedUrls = [
        'http://[::ffff:169.254.169.254]/latest/meta-data/',
        'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
        'http://[::ffff:100.100.100.200]/latest/meta-data/',
        'http://[fd00:ec2::254]/latest/meta-data/',
      ]

      for (const url of blockedUrls) {
        await expect(
          safeFetch(url, {}, { allowInitialPrivateOrigin: true, fetchImpl: mockFetch as any }),
        ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' })
      }
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('defaults unauthenticated public routes with action.maskForPlan to "free" instead of failing open', async () => {
      const publicReportAction = defineAction({
        name: 'report.public',
        summary: 'Public preview report',
        input: z.object({ query: z.string() }),
        output: z.object({
          items: z.array(z.object({ id: z.number(), detail: z.string() })),
        }),
        effect: 'read',
        auth: 'public',
        maskForPlan: 'free',
        expose: { http: 'POST /api/report' },
        handler: async () => ({
          items: [
            { id: 1, detail: 'a' },
            { id: 2, detail: 'b' },
            { id: 3, detail: 'c' },
            { id: 4, detail: 'd' },
            { id: 5, detail: 'e' },
          ],
        }),
      })

      // Deliberately omit entitlementEngine / planMaskers / maskOutput / paywallMask
      const handler = createFetchActionHandler(publicReportAction)
      const res = await handler(
        new Request('https://app.example.com/api/report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: 'test' }),
        }),
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        data: { items: unknown[]; masked: boolean; totalCount: number; lockedCount: number }
      }
      expect(body.data.masked).toBe(true)
      expect(body.data.totalCount).toBe(5)
      expect(body.data.items).toHaveLength(3)
      expect(body.data.lockedCount).toBe(2)
    })
  })
})
