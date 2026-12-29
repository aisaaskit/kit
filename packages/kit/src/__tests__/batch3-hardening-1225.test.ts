import { createHash, createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineAction, type FirstPartyEvent } from '@aisaaskit/core'
import {
  createCloudflareD1Adapter,
  createNodeSqliteAdapter,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from '../adapters.js'
import type { DashboardPaymentFact } from '../analytics.js'
import { signStripeWebhookPayload } from '../billing.js'
import {
  ensureCommerceSchema,
  registerCommerce,
  type CommerceApp,
  type CommerceContext,
  type CommerceDb,
  type CommercePaymentEvent,
  type CommerceRefundEvent,
  type CommerceStatement,
  type PlanDefinition,
} from '../commerce.js'
import {
  createCommerceCreditsHooks,
  createCreditsLedger,
  SqlCreditsLedgerStore,
} from '../credits.js'
import { IdempotencyStore } from '../db.js'
import {
  EMAIL_SUBSCRIBERS_SCHEMA_SQL,
  buildLifecycleEmailTemplate,
  createEmailCaptureHandler,
  createEmailSender,
  runLifecycleDripBatch,
} from '../email.js'
import { EntitlementEngine, defineEntitlements } from '../entitlements.js'
import { createFetchActionHandler } from '../http.js'
import { classifyTraffic, handleCollectEvents, type TrackingConfig } from '../tracking.js'
import { QuotaLedger, SqlQuotaLedgerStore } from '../usage.js'

// ---------------------------------------------------------------------------
// Shared MiniApp & SQLite CommerceDb Harness
// ---------------------------------------------------------------------------

type RouteHandler = (c: CommerceContext) => Promise<Response> | Response
type MiddlewareHandler = (c: CommerceContext, next: () => Promise<void>) => Promise<void | Response>

class MiniApp implements CommerceApp {
  private middlewares: Array<{ pattern: string; handler: MiddlewareHandler }> = []
  private routes: Array<{ method: string; path: string; handler: RouteHandler }> = []

  use(pattern: string, handler: MiddlewareHandler) {
    this.middlewares.push({ pattern, handler })
  }
  get(path: string, handler: RouteHandler) {
    this.routes.push({ method: 'GET', path, handler })
  }
  post(path: string, handler: RouteHandler) {
    this.routes.push({ method: 'POST', path, handler })
  }
  patch(path: string, handler: RouteHandler) {
    this.routes.push({ method: 'PATCH', path, handler })
  }

  private matches(pattern: string, pathname: string): boolean {
    if (pattern === '*') return true
    if (pattern.endsWith('/*')) return pathname.startsWith(pattern.slice(0, -1))
    return pathname === pattern
  }

  async request(urlStr: string, init: RequestInit = {}, env: Record<string, unknown> = {}): Promise<Response> {
    const req = new Request(urlStr, init)
    const parsedUrl = new URL(req.url)
    const method = req.method.toUpperCase()
    const resHeaders = new Headers()

    const c: CommerceContext = {
      env,
      req: {
        url: req.url,
        header: (name) => req.headers.get(name) ?? undefined,
        query: (name) => parsedUrl.searchParams.get(name) ?? undefined,
        text: () => req.text(),
        json: () => req.json(),
      },
      header(name, value, opts) {
        if (opts?.append) resHeaders.append(name, value)
        else resHeaders.set(name, value)
      },
      json(data, status = 200) {
        return new Response(JSON.stringify(data), {
          status,
          headers: { 'Content-Type': 'application/json' },
        })
      },
      text(data, status = 200) {
        return new Response(data, { status })
      },
      html(data, status = 200) {
        return new Response(data, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      },
      redirect(location, status = 302) {
        return new Response(null, { status, headers: { Location: location } })
      },
    }

    const matchingMiddlewares = this.middlewares.filter((m) => this.matches(m.pattern, parsedUrl.pathname))
    const route = this.routes.find((r) => r.method === method && r.path === parsedUrl.pathname)
    let finalRes: Response = new Response('Not Found', { status: 404 })
    const runAt = async (idx: number): Promise<void> => {
      if (idx < matchingMiddlewares.length) {
        const maybe = await matchingMiddlewares[idx]!.handler(c, () => runAt(idx + 1))
        if (maybe instanceof Response) finalRes = maybe
        return
      }
      if (route) finalRes = await route.handler(c)
    }
    await runAt(0)

    const merged = new Headers(finalRes.headers)
    resHeaders.forEach((v, k) => {
      if (k.toLowerCase() === 'set-cookie') merged.append(k, v)
      else merged.set(k, v)
    })
    return new Response(finalRes.body, { status: finalRes.status, headers: merged })
  }
}

function createFreshCommerceSqlite(): { db: DatabaseSync; DB: CommerceDb } {
  const db = new DatabaseSync(':memory:')
  // Deliberately omit paddle_orders & paddle_events here so ensureCommerceSchema() DDL is verified!
  db.exec(`
    CREATE TABLE accounts(id TEXT PRIMARY KEY, pro INTEGER DEFAULT 0);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, account TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE account_profiles(
      account TEXT PRIMARY KEY,
      email TEXT,
      display_name TEXT NOT NULL DEFAULT '',
      company_name TEXT,
      avatar_url TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE billing_orders(
      id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      plan TEXT NOT NULL,
      provider TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `)

  const DB: CommerceDb = {
    prepare(sql: string): CommerceStatement {
      const stmt = db.prepare(sql)
      const makeBound = (args: unknown[]): CommerceStatement => ({
        bind(...nextArgs: unknown[]) {
          return makeBound(nextArgs)
        },
        run: async () => {
          const res = stmt.run(...(args as never[]))
          return { changes: Number(res.changes), meta: { changes: Number(res.changes) } }
        },
        all: async () => ({ results: stmt.all(...(args as never[])) }),
        first: async <T>() => (stmt.get(...(args as never[])) as T | undefined) ?? null,
      })
      return makeBound([])
    },
    async batch(statements: CommerceStatement[]) {
      const out = []
      for (const s of statements) out.push(await s.run())
      return out
    },
  }
  return { db, DB }
}

function seedSession(db: DatabaseSync, accountId: string, pro = 0): string {
  const token = `tok-${accountId}`
  const hash = createHash('sha256').update(token).digest('hex')
  db.prepare('INSERT OR IGNORE INTO accounts(id, pro) VALUES(?, ?)').run(accountId, pro)
  db.prepare('INSERT OR REPLACE INTO sessions(id, account, expires) VALUES(?, ?, ?)').run(
    hash,
    accountId,
    Date.now() + 3_600_000,
  )
  return `mp=${token}`
}

function signPaddle(body: string, secret: string, ts = Math.floor(Date.now() / 1000)): string {
  const h1 = createHmac('sha256', secret).update(`${ts}:${body}`).digest('hex')
  return `ts=${ts};h1=${h1}`
}

function extractCookies(res: Response): string {
  const raw =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter((v): v is string => Boolean(v))
  return raw.map((c) => c.split(';')[0]).join('; ')
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const DAY_MS = 24 * 60 * 60 * 1000

describe('Batch 3 & Wave-2 B2A Paid MCP Hardening (2026-12-25)', () => {
  it('1. prevents concurrent duplicate execution in IdempotencyStore while rejecting conflicting in-flight payloads', async () => {
    const store = new IdempotencyStore()
    let executions = 0

    const [r1, r2] = await Promise.all([
      store.execute('orders', 'idem_1', { plan: 'pro', seats: 3 }, async () => {
        executions += 1
        await new Promise((r) => setTimeout(r, 30))
        return { orderId: 'ord_99' }
      }),
      store.execute('orders', 'idem_1', { seats: 3, plan: 'pro' }, async () => {
        executions += 1
        return { orderId: 'ord_duplicate_bug' }
      }),
    ])

    expect(executions).toBe(1)
    expect(r1.result).toEqual({ orderId: 'ord_99' })
    expect(r2.result).toEqual({ orderId: 'ord_99' })
    expect([r1.replayed, r2.replayed].sort()).toEqual([false, true])

    // Different payload while an execution is in-flight throws IDEMPOTENCY_CONFLICT immediately
    let releaseSlow!: () => void
    const slowBarrier = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const inflightTask = store.execute('orders', 'idem_conflict', { amount: 10 }, async () => {
      await slowBarrier
      return { ok: true }
    })

    await expect(
      store.execute('orders', 'idem_conflict', { amount: 999 }, async () => ({ ok: true })),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })

    releaseSlow()
    await inflightTask
  })

  it('2. executes SqlCreditsLedgerStore & SqlQuotaLedgerStore via atomic db.batch(), fixes >20 ledger intro_unlock truncation, scales intro_unlock on partial refund, and revokes unsettled holds / records negative shortfall on clawback', async () => {
    const rawSqlite = new DatabaseSync(':memory:')
    try {
      const baseAdapter = createNodeSqliteAdapter(rawSqlite)
      let batchCallCount = 0
      const batchAdapter = {
        ...baseAdapter,
        async batch(stmts: Parameters<NonNullable<typeof baseAdapter.batch>>[0]) {
          batchCallCount += 1
          return baseAdapter.batch!(stmts)
        },
      }

      // A. SqlQuotaLedgerStore atomic batch reserve + settle + release
      const quotaStore = new SqlQuotaLedgerStore(batchAdapter)
      await quotaStore.init()
      const quotaLedger = new QuotaLedger(quotaStore)
      await quotaLedger.setLimit('user:q1', 'scan', 5)
      await quotaLedger.reserve({ operationId: 'q_op_1', actorKey: 'user:q1', feature: 'scan', amount: 3 })
      await quotaLedger.settle('q_op_1')
      await quotaLedger.reserve({ operationId: 'q_op_2', actorKey: 'user:q1', feature: 'scan', amount: 2 })
      await quotaLedger.release('q_op_2', 'aborted')
      expect(batchCallCount).toBeGreaterThanOrEqual(4)

      // B. SqlCreditsLedgerStore atomic batch + clawback revoking unsettled holds + negative shortfall adjustment
      let clockMs = Date.UTC(2026, 11, 1, 0, 0, 0)
      const creditsBatchBefore = batchCallCount
      const creditsLedger = createCreditsLedger(new SqlCreditsLedgerStore(batchAdapter), {
        now: () => clockMs,
      })
      await creditsLedger.init()

      await creditsLedger.grant({
        grantId: 'pay:txn_hold_cb',
        accountId: 'acct_hold',
        amount: 100,
        source: 'topup',
        sourceRef: 'txn_hold_cb',
      })
      // User already spent 30, and currently holds 70 in an active unsettled reservation (available = 0!)
      await creditsLedger.reserve({ operationId: 'op_spent', accountId: 'acct_hold', feature: 'gen', amount: 30 })
      await creditsLedger.commit('op_spent')
      await creditsLedger.reserve({ operationId: 'op_inflight_hold', accountId: 'acct_hold', feature: 'gen', amount: 70 })
      expect(batchCallCount).toBeGreaterThan(creditsBatchBefore + 2)
      expect((await creditsLedger.getBalance('acct_hold')).available).toBe(0)

      // Full refund clawback revokes `op_inflight_hold` (recovering 70) and records a -30 negative adjustment for spent shortfall!
      const cb = await creditsLedger.clawbackBySourceRef({
        eventId: 'evt_cb_hold_1',
        accountId: 'acct_hold',
        sourceRef: 'txn_hold_cb',
        reason: 'full_refund',
      })
      expect(cb.clawedBack).toBe(70)
      expect(cb.unrecoveredShortfall).toBe(30)
      expect(cb.revokedReservationIds).toEqual(['op_inflight_hold'])
      expect(cb.negativeAdjustmentEntryId).toBe('clawback_shortfall:evt_cb_hold_1')
      expect((await creditsLedger.getReservation('op_inflight_hold'))?.status).toBe('released')
      expect((await creditsLedger.getBalance('acct_hold')).available).toBe(0)

      const adjustments = await creditsLedger.listLedger('acct_hold', { entryTypes: ['adjustment'] })
      expect(adjustments).toHaveLength(1)
      expect(adjustments[0]?.delta).toBe(-30)

      // C. 14-day intro_unlock: works even after >25 newer topup grants (no listLedger(limit:20) truncation!)
      //    AND scales down proportionally after a 20% partial refund during the intro window!
      const { db: cDb, DB } = createFreshCommerceSqlite()
      await ensureCommerceSchema(DB)
      const subPlan: PlanDefinition = {
        id: 'pro_monthly',
        label: 'Pro Monthly',
        mode: 'subscription',
        interval: 'month',
        amountCents: 2000,
        credits: 500,
        introCredits: 250,
        introWindowDays: 14,
      }
      const packPlan: PlanDefinition = {
        id: 'pack_10',
        label: '10 Credits',
        mode: 'one_time',
        amountCents: 100,
        grantsPro: false,
        credits: 10,
      }
      const hooks = createCommerceCreditsHooks({ now: () => clockMs })

      // Day 0: subscription confirmed -> mints 250 intro credits (out of 500 full)
      await hooks.onPaymentConfirmed!({
        env: { DB },
        db: DB,
        provider: 'paddle',
        accountId: 'acct_intro_trunc',
        planId: 'pro_monthly',
        plan: subPlan,
        transactionId: 'txn_sub_intro_1',
        subscriptionId: 'sub_intro_1',
        amountCents: 2000,
        currency: 'USD',
        eventId: 'evt_pay_sub_1',
        occurredAt: new Date(clockMs).toISOString(),
      })

      // Insert 25 newer top-up grants so the subscription grant is pushed past top-20 ledger rows!
      for (let i = 1; i <= 25; i++) {
        clockMs += 1000
        await hooks.onPaymentConfirmed!({
          env: { DB },
          db: DB,
          provider: 'paddle',
          accountId: 'acct_intro_trunc',
          planId: 'pack_10',
          plan: packPlan,
          transactionId: `txn_pack_${i}`,
          subscriptionId: null,
          amountCents: 100,
          currency: 'USD',
          eventId: `evt_pack_${i}`,
          occurredAt: new Date(clockMs).toISOString(),
        })
      }

      // Day 5: 20% partial refund ($4 of $20) on `txn_sub_intro_1` -> scales fullCredits from 500 down to 400 (0 immediate clawback since 250 <= 400)
      clockMs = Date.UTC(2026, 11, 6, 0, 0, 0)
      await hooks.onRefund!({
        env: { DB },
        db: DB,
        provider: 'paddle',
        accountId: 'acct_intro_trunc',
        planId: 'pro_monthly',
        plan: subPlan,
        transactionId: 'txn_sub_intro_1',
        subscriptionId: 'sub_intro_1',
        amountCents: 400, // 20% of 2000
        currency: 'USD',
        eventId: 'evt_partial_20pct',
        occurredAt: new Date(clockMs).toISOString(),
        partial: true,
        chargeback: false,
      })

      // Day 15: extendAccountMe finds the intro grant despite 25 newer grants and unlocks ONLY 150 (400 - 250), NOT 250!
      clockMs = Date.UTC(2026, 11, 16, 0, 0, 0)
      const meExt = (await hooks.extendAccountMe!({
        accountId: 'acct_intro_trunc',
        pro: true,
        activePlan: 'pro_monthly',
        profile: null,
        orders: [],
        env: { DB },
        db: DB,
        c: null,
      })) as { credits: { available: number; active_grants: Array<{ grant_id: string; remaining: number }> } }

      const unlockRow = meExt.credits.active_grants.find(
        (g) => g.grant_id === 'pay:txn_sub_intro_1:intro_unlock',
      )
      expect(unlockRow).toBeDefined()
      expect(unlockRow?.remaining).toBe(150)
      // Total = 250 (intro) + 25*10 (250 packs) + 150 (scaled unlock) = 650
      expect(meExt.credits.available).toBe(650)
      cDb.close()
    } finally {
      rawSqlite.close()
    }
  })

  it('3. prevents concurrent duplicate Paddle webhook race, allows Pro plan upgrades (409 only on exact same plan), supports Paddle & Stripe Customer Portal, and captures ?via= / ?ref= affiliate cookies', async () => {
    const { db, DB } = createFreshCommerceSqlite()
    try {
      const origin = 'https://app.example.com'
      const secret = 'whsec_paddle_race_123'
      const plans: PlanDefinition[] = [
        {
          id: 'pro_monthly',
          label: 'Pro Monthly',
          mode: 'subscription',
          interval: 'month',
          amountCents: 1900,
          priceEnvKey: 'PADDLE_MONTHLY_PRICE_ID',
        },
        {
          id: 'pro_annual',
          label: 'Pro Annual',
          mode: 'subscription',
          interval: 'year',
          amountCents: 18000,
          priceEnvKey: 'PADDLE_ANNUAL_PRICE_ID',
        },
        {
          id: 'lifetime',
          label: 'Lifetime',
          mode: 'one_time',
          amountCents: 29900,
          priceEnvKey: 'PADDLE_LIFETIME_PRICE_ID',
        },
      ]

      const payments: CommercePaymentEvent[] = []
      const refunds: CommerceRefundEvent[] = []
      const forwardedFacts: DashboardPaymentFact[] = []

      // Create a race-inducing CommerceDb wrapper where concurrent SELECTs on paddle_events both see null
      // before the first INSERT OR IGNORE runs, proving `claimUniqueWebhookEvent` (`changes === 1`) stops duplicate hooks!
      let simulateSelectRace = false
      let eventInserted = false
      const racingDB: CommerceDb = {
        prepare(sql: string): CommerceStatement {
          if (simulateSelectRace && sql.includes('SELECT 1 AS ok FROM paddle_events')) {
            return {
              bind() {
                return this
              },
              run: async () => ({ changes: 0 }),
              first: async () => null, // Simulate both concurrent isolates passing the initial SELECT!
            }
          }
          if (simulateSelectRace && sql.includes('INSERT OR IGNORE INTO paddle_events')) {
            const inner = DB.prepare(sql)
            return {
              bind(...args: unknown[]) {
                const bound = inner.bind(...args)
                return {
                  ...bound,
                  run: async () => {
                    if (eventInserted) {
                      return { changes: 0, meta: { changes: 0 } }
                    }
                    eventInserted = true
                    return bound.run()
                  },
                }
              },
              run: async () => ({ changes: 0 }),
              first: async () => null,
            }
          }
          return DB.prepare(sql)
        },
        batch: (stmts) => DB.batch(stmts),
      }

      const app = new MiniApp()
      registerCommerce(app, {
        plans,
        paymentFactForwarder: () => ({
          forwardInBackground: (_ctx, facts) => {
            forwardedFacts.push(...facts)
          },
        }),
        hooks: {
          onPaymentConfirmed: (e) => {
            payments.push(e)
          },
          onRefund: (e) => {
            refunds.push(e)
          },
        },
      })

      const env = {
        DB: racingDB,
        ENVIRONMENT: 'sandbox',
        PADDLE_ENV: 'sandbox',
        PADDLE_API_KEY: 'pdl_sdbx_apikey_123456',
        PADDLE_WEBHOOK_SECRET: secret,
        PADDLE_CLIENT_TOKEN: 'test_client_123456',
        PADDLE_MONTHLY_PRICE_ID: 'pri_monthly',
        PADDLE_ANNUAL_PRICE_ID: 'pri_annual',
        PADDLE_LIFETIME_PRICE_ID: 'pri_lifetime',
      }

      const cookie = seedSession(db, 'acct_upgrader', 0)

      // Capture affiliate `?via=partner_jane` on GET /api/billing/config
      const cfgRes = await app.request(`${origin}/api/billing/config?via=partner_jane`, {}, env)
      expect(cfgRes.status).toBe(200)
      const affCookie = extractCookies(cfgRes)
      expect(affCookie).toContain('aisaas_ref=partner_jane')

      // Checkout monthly with affiliate cookie -> passes `affiliate_ref` & `via` in Paddle `custom_data`
      let capturedPaddleBody: Record<string, unknown> | null = null
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init?: RequestInit) => {
          capturedPaddleBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return Response.json({ data: { id: 'txn_m1' } })
        }),
      )

      const chk1 = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie: `${cookie}; ${affCookie}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_monthly' }),
        },
        env,
      )
      expect(chk1.status).toBe(200)
      expect((capturedPaddleBody as any)?.custom_data).toMatchObject({
        account_id: 'acct_upgrader',
        plan: 'pro_monthly',
        affiliate_ref: 'partner_jane',
        via: 'partner_jane',
      })

      // Fire TWO concurrent duplicate partial-refund / paid webhooks under simulated SELECT race -> hook & payment fact fire strictly ONCE!
      const paidPayload = JSON.stringify({
        event_id: 'evt_dup_race_1',
        event_type: 'transaction.completed',
        occurred_at: '2026-12-25T01:00:00.000Z',
        data: {
          id: 'txn_m1',
          subscription_id: 'sub_m1',
          customer_id: 'ctm_m1',
          status: 'completed',
          currency_code: 'USD',
          custom_data: { user_id: 'acct_upgrader', plan: 'pro_monthly', affiliate_ref: 'partner_jane' },
          details: { totals: { total: '1900' } },
          items: [{ price: { id: 'pri_monthly' } }],
        },
      })
      const sig = signPaddle(paidPayload, secret)
      simulateSelectRace = true
      eventInserted = false
      const [whA, whB] = await Promise.all([
        app.request(
          `${origin}/api/billing/webhook`,
          { method: 'POST', headers: { 'Paddle-Signature': sig }, body: paidPayload },
          env,
        ),
        app.request(
          `${origin}/api/billing/webhook`,
          { method: 'POST', headers: { 'Paddle-Signature': sig }, body: paidPayload },
          env,
        ),
      ])
      simulateSelectRace = false
      expect(whA.status).toBe(200)
      expect(whB.status).toBe(200)
      expect(payments).toHaveLength(1)
      expect(payments[0]?.affiliateRef).toBe('partner_jane')
      expect(forwardedFacts).toHaveLength(1)

      // Duplicate active purchase of `pro_monthly` is blocked with 409 ALREADY_SUBSCRIBED
      const dupMonthly = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_monthly' }),
        },
        env,
      )
      expect(dupMonthly.status).toBe(409)

      // Upgrading from `pro_monthly` -> `pro_annual` AND `pro_monthly` -> `lifetime` SUCCEEDS (200)!
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ data: { id: 'txn_annual1' } })),
      )
      const upgradeAnnual = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_annual' }),
        },
        env,
      )
      expect(upgradeAnnual.status).toBe(200)

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ data: { id: 'txn_life1' } })),
      )
      const upgradeLifetime = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'lifetime' }),
        },
        env,
      )
      expect(upgradeLifetime.status).toBe(200)

      // POST /api/billing/portal creates a Paddle Customer Portal session URL
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          expect(url).toBe('https://sandbox-api.paddle.com/customers/ctm_m1/portal-sessions')
          return Response.json({
            data: { urls: { general: { overview: 'https://sandbox-customer-portal.paddle.com/cpl_123' } } },
          })
        }),
      )
      const portalRes = await app.request(
        `${origin}/api/billing/portal`,
        {
          method: 'POST',
          headers: { origin, cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ return_url: '/account' }),
        },
        env,
      )
      expect(portalRes.status).toBe(200)
      expect(await portalRes.json()).toEqual({
        ok: true,
        provider: 'paddle',
        url: 'https://sandbox-customer-portal.paddle.com/cpl_123',
      })
    } finally {
      db.close()
    }
  })

  it('4. supports first-class Stripe Checkout + Stripe Webhook (paid, partial/full refund, subscription) + Stripe Customer Portal', async () => {
    const { db, DB } = createFreshCommerceSqlite()
    try {
      const origin = 'https://stripe-app.example.com'
      const stripeWhSecret = 'whsec_stripe_test_999'
      const payments: CommercePaymentEvent[] = []
      const refunds: CommerceRefundEvent[] = []

      const app = new MiniApp()
      registerCommerce(app, {
        provider: 'stripe',
        plans: [
          {
            id: 'pro_monthly',
            label: 'Pro Monthly',
            mode: 'subscription',
            interval: 'month',
            amountCents: 2000,
            stripePriceEnvKey: 'STRIPE_MONTHLY_PRICE_ID',
          },
        ],
        hooks: {
          onPaymentConfirmed: (e) => {
            payments.push(e)
          },
          onRefund: (e) => {
            refunds.push(e)
          },
        },
      })

      const env = {
        DB,
        ENVIRONMENT: 'sandbox',
        STRIPE_SECRET_KEY: 'sk_test_1234567890',
        STRIPE_WEBHOOK_SECRET: stripeWhSecret,
        STRIPE_MONTHLY_PRICE_ID: 'price_stripe_m1',
      }

      const cookie = seedSession(db, 'acct_stripe_1', 0)

      // 1. Billing config advertises provider: 'stripe'
      const cfg = await (await app.request(`${origin}/api/billing/config`, {}, env)).json()
      expect(cfg).toMatchObject({ provider: 'stripe', stripe: true })

      // 2. POST /api/billing/checkout creates a Stripe Checkout Session with affiliate metadata
      let stripeFormBody = ''
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          expect(url).toBe('https://api.stripe.com/v1/checkout/sessions')
          stripeFormBody = String(init?.body ?? '')
          return Response.json({
            id: 'cs_test_abc123',
            url: 'https://checkout.stripe.com/c/pay/cs_test_abc123',
          })
        }),
      )

      const chkRes = await app.request(
        `${origin}/api/billing/checkout?ref=creator_max`,
        {
          method: 'POST',
          headers: { origin, cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_monthly' }),
        },
        env,
      )
      expect(chkRes.status).toBe(200)
      const chkJson = (await chkRes.json()) as Record<string, unknown>
      expect(chkJson).toMatchObject({
        provider: 'stripe',
        session_id: 'cs_test_abc123',
        url: 'https://checkout.stripe.com/c/pay/cs_test_abc123',
        affiliate_ref: 'creator_max',
      })
      const formParams = new URLSearchParams(stripeFormBody)
      expect(formParams.get('metadata[affiliate_ref]')).toBe('creator_max')
      expect(formParams.get('line_items[0][price]')).toBe('price_stripe_m1')

      // 3. Stripe Webhook `checkout.session.completed` activates Pro, records customer + payment_intent, and fires onPaymentConfirmed
      const sendStripeWh = async (payloadObj: Record<string, unknown>) => {
        const raw = JSON.stringify(payloadObj)
        const sig = await signStripeWebhookPayload(raw, stripeWhSecret)
        return app.request(
          `${origin}/api/billing/webhook`,
          {
            method: 'POST',
            headers: { 'Stripe-Signature': sig, 'Content-Type': 'application/json' },
            body: raw,
          },
          env,
        )
      }

      const paidWh = await sendStripeWh({
        id: 'evt_stripe_paid_1',
        type: 'checkout.session.completed',
        created: 1_766_650_000,
        data: {
          object: {
            id: 'cs_test_abc123',
            payment_status: 'paid',
            customer: 'cus_stripe_99',
            subscription: 'sub_stripe_99',
            payment_intent: 'pi_stripe_99',
            amount_total: 2000,
            currency: 'usd',
            client_reference_id: 'acct_stripe_1',
            metadata: { account_id: 'acct_stripe_1', plan: 'pro_monthly', affiliate_ref: 'creator_max' },
          },
        },
      })
      expect(paidWh.status).toBe(200)
      expect(payments).toHaveLength(1)
      expect(payments[0]).toMatchObject({
        provider: 'stripe',
        accountId: 'acct_stripe_1',
        planId: 'pro_monthly',
        amountCents: 2000,
        affiliateRef: 'creator_max',
      })
      expect(
        (db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_stripe_1') as { pro: number }).pro,
      ).toBe(1)

      // Replay of same Stripe event is strictly idempotent
      await sendStripeWh({
        id: 'evt_stripe_paid_1',
        type: 'checkout.session.completed',
        created: 1_766_650_000,
        data: { object: { id: 'cs_test_abc123', payment_status: 'paid' } },
      })
      expect(payments).toHaveLength(1)

      // 4. POST /api/billing/portal creates a Stripe Billing Portal session for `cus_stripe_99`
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          expect(url).toBe('https://api.stripe.com/v1/billing_portal/sessions')
          const p = new URLSearchParams(String(init?.body ?? ''))
          expect(p.get('customer')).toBe('cus_stripe_99')
          return Response.json({ url: 'https://billing.stripe.com/p/session/test_portal_1' })
        }),
      )
      const portalRes = await app.request(
        `${origin}/api/billing/portal`,
        { method: 'POST', headers: { origin, cookie } },
        env,
      )
      expect(portalRes.status).toBe(200)
      expect(await portalRes.json()).toEqual({
        ok: true,
        provider: 'stripe',
        url: 'https://billing.stripe.com/p/session/test_portal_1',
      })

      // 5. Stripe partial refund (`charge.refunded` with amount_refunded < amount) keeps Pro=1 and fires onRefund(partial: true)
      const partialWh = await sendStripeWh({
        id: 'evt_stripe_part_1',
        type: 'charge.refunded',
        created: 1_766_650_100,
        data: {
          object: {
            id: 'ch_stripe_99',
            payment_intent: 'pi_stripe_99',
            customer: 'cus_stripe_99',
            amount: 2000,
            amount_refunded: 500,
            currency: 'usd',
          },
        },
      })
      expect(partialWh.status).toBe(200)
      expect(refunds).toHaveLength(1)
      expect(refunds[0]).toMatchObject({ provider: 'stripe', partial: true, amountCents: 500 })
      expect(
        (db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_stripe_1') as { pro: number }).pro,
      ).toBe(1)

      // 6. Full refund revokes Pro=0
      const fullWh = await sendStripeWh({
        id: 'evt_stripe_full_1',
        type: 'charge.refunded',
        created: 1_766_650_200,
        data: {
          object: {
            id: 'ch_stripe_99',
            payment_intent: 'pi_stripe_99',
            customer: 'cus_stripe_99',
            amount: 2000,
            amount_refunded: 2000,
            currency: 'usd',
          },
        },
      })
      expect(fullWh.status).toBe(200)
      expect(refunds).toHaveLength(2)
      // Step 5 already refunded 500 cents of the 2000-cent charge; incremental delta for the full refund is 1500 cents.
      expect(refunds[1]).toMatchObject({ provider: 'stripe', partial: false, amountCents: 1500 })
      expect(
        (db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_stripe_1') as { pro: number }).pro,
      ).toBe(0)
    } finally {
      db.close()
    }
  })

  it('5. allows http://localhost Google OAuth state cookies in local env, supports Email Magic Link + OTP auth, and enforces non-prod POST /api/auth/qa-session (404 in prod)', async () => {
    const { db, DB } = createFreshCommerceSqlite()
    try {
      const localOrigin = 'http://localhost:8787'
      let capturedChallenge: { email: string; code: string; magicLinkUrl: string } | null = null

      const app = new MiniApp()
      registerCommerce(app, {
        plans: [
          {
            id: 'pro_monthly',
            label: 'Pro Monthly',
            mode: 'subscription',
            interval: 'month',
            amountCents: 1900,
          },
        ],
        emailAuth: {
          appName: 'LocalApp',
          sendChallenge: async ({ email, code, magicLinkUrl }) => {
            capturedChallenge = { email, code, magicLinkUrl }
          },
        },
      })

      const localEnv = {
        DB,
        ENVIRONMENT: 'local',
        GOOGLE_CLIENT_ID: 'gid_local',
        GOOGLE_CLIENT_SECRET: 'gsec_local',
        AISAAS_QA_AUTH_SECRET: 'qa_super_secret_token_2026',
      }

      // A. http://localhost Google OAuth downgrades `__Host-` + `Secure` ONLY on local loopback!
      const startRes = await app.request(`${localOrigin}/api/auth/google?next=/workspace`, {}, localEnv)
      expect(startRes.status).toBe(302)
      const rawSetCookies = startRes.headers.getSetCookie()
      expect(rawSetCookies.some((c) => c.startsWith('mp_oauth='))).toBe(true)
      expect(rawSetCookies.some((c) => c.includes('__Host-'))).toBe(false)
      expect(rawSetCookies.some((c) => c.includes('Secure'))).toBe(false)

      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'tok_loc' })
          return Response.json({
            sub: 'sub_local_1',
            email_verified: true,
            email: 'dev@localhost.test',
            name: 'Local Dev',
          })
        }),
      )
      const state = new URL(startRes.headers.get('location')!).searchParams.get('state')!
      const cbRes = await app.request(
        `${localOrigin}/api/auth/google/callback?code=code_loc&state=${state}`,
        { headers: { cookie: extractCookies(startRes) } },
        localEnv,
      )
      expect(cbRes.status).toBe(302)
      expect(cbRes.headers.get('location')).toBe('/workspace')

      // Non-local HTTP MUST still reject Google OAuth (no downgrade outside local loopback!)
      const prodHttpRes = await app.request(
        'http://app.example.com/api/auth/google',
        {},
        { ...localEnv, ENVIRONMENT: 'production' },
      )
      expect(prodHttpRes.status).toBe(503)

      // B. Passwordless Email OTP + Magic Link verification
      const startOtp = await app.request(
        `${localOrigin}/api/auth/email/start`,
        {
          method: 'POST',
          headers: { origin: localOrigin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'Founder@Example.com', next: '/billing' }),
        },
        localEnv,
      )
      expect(startOtp.status).toBe(200)
      expect(capturedChallenge?.email).toBe('founder@example.com')
      expect(capturedChallenge?.code).toMatch(/^\d{6}$/)

      // Verify via 6-digit OTP POST
      const verifyOtp = await app.request(
        `${localOrigin}/api/auth/email/verify`,
        {
          method: 'POST',
          headers: { origin: localOrigin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'founder@example.com', code: capturedChallenge!.code }),
        },
        localEnv,
      )
      expect(verifyOtp.status).toBe(200)
      const otpCookie = extractCookies(verifyOtp)
      expect(otpCookie).toContain('mp=')

      // Replaying the consumed OTP fails with 401
      const replayOtp = await app.request(
        `${localOrigin}/api/auth/email/verify`,
        {
          method: 'POST',
          headers: { origin: localOrigin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'founder@example.com', code: capturedChallenge!.code }),
        },
        localEnv,
      )
      expect(replayOtp.status).toBe(401)

      // Verify via GET magic link redirect
      await app.request(
        `${localOrigin}/api/auth/email/start`,
        {
          method: 'POST',
          headers: { origin: localOrigin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'magic@example.com', next: '/dashboard' }),
        },
        localEnv,
      )
      const magicGet = await app.request(capturedChallenge!.magicLinkUrl, {}, localEnv)
      expect(magicGet.status).toBe(302)
      expect(magicGet.headers.get('location')).toBe('/dashboard')
      expect(extractCookies(magicGet)).toContain('mp=')

      // C. Non-production `POST /api/auth/qa-session`: strictly 404 in production, constant-time Bearer required in sandbox/local
      const qaProdRes = await app.request(
        'https://app.example.com/api/auth/qa-session',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer qa_super_secret_token_2026' },
        },
        { ...localEnv, ENVIRONMENT: 'production' },
      )
      expect(qaProdRes.status).toBe(404)

      const qaWrongToken = await app.request(
        `${localOrigin}/api/auth/qa-session`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer wrong_secret' },
        },
        localEnv,
      )
      expect(qaWrongToken.status).toBe(401)

      const qaOk = await app.request(
        `${localOrigin}/api/auth/qa-session`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer qa_super_secret_token_2026',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ email: 'walkthrough@qa.internal', pro: true, plan: 'pro_monthly' }),
        },
        localEnv,
      )
      expect(qaOk.status).toBe(200)
      const qaSessionCookie = extractCookies(qaOk)
      const statusAfterQa = await (
        await app.request(`${localOrigin}/api/auth/status`, { headers: { cookie: qaSessionCookie } }, localEnv)
      ).json()
      expect(statusAfterQa).toMatchObject({
        authenticated: true,
        pro: true,
        active_plan: 'pro_monthly',
        auth_provider: 'qa_session',
        account: {
          auth_provider: 'qa_session',
        },
      })
    } finally {
      db.close()
    }
  })

  it('5b. exposes accurate auth_provider across /api/auth/status, /api/account/me, email verify, qa-session, and legacy sessions', async () => {
    const { db, DB } = createFreshCommerceSqlite()
    try {
      const app = new MiniApp()
      const localOrigin = 'http://localhost:8787'
      let capturedChallenge: { email: string; code: string; magicLinkUrl: string } | null = null
      registerCommerce(app, {
        plans: [
          {
            id: 'pro_monthly',
            label: 'Pro Monthly',
            mode: 'subscription',
            interval: 'month',
            amountCents: 1900,
          },
        ],
        emailAuth: {
          appName: 'AuthProviderApp',
          sendChallenge: async ({ email, code, magicLinkUrl }) => {
            capturedChallenge = { email, code, magicLinkUrl }
          },
        },
      })

      const envWithGoogle = {
        DB,
        ENVIRONMENT: 'sandbox',
        GOOGLE_CLIENT_ID: 'gid_sbx',
        GOOGLE_CLIENT_SECRET: 'gsec_sbx',
        AISAAS_QA_AUTH_SECRET: 'qa_secret_provider_test',
      }
      const envNoGoogle = {
        DB,
        ENVIRONMENT: 'sandbox',
        AISAAS_QA_AUTH_SECRET: 'qa_secret_provider_test',
      }

      // Guest -> auth_provider: null
      const guestStatus = await (
        await app.request(`${localOrigin}/api/auth/status`, {}, envNoGoogle)
      ).json()
      expect(guestStatus).toMatchObject({
        authenticated: false,
        auth_provider: null,
      })

      // QA session with default email and google_oauth_configured: false
      const qaDefault = await app.request(
        `${localOrigin}/api/auth/qa-session`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer qa_secret_provider_test',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ pro: true, plan: 'pro_monthly' }),
        },
        envNoGoogle,
      )
      expect(qaDefault.status).toBe(200)
      expect(await qaDefault.json()).toMatchObject({
        ok: true,
        auth_provider: 'qa_session',
        account: { auth_provider: 'qa_session' },
      })
      const qaDefaultCookie = extractCookies(qaDefault)
      expect(
        await (
          await app.request(
            `${localOrigin}/api/auth/status`,
            { headers: { cookie: qaDefaultCookie } },
            envNoGoogle,
          )
        ).json(),
      ).toMatchObject({
        authenticated: true,
        google_oauth_configured: false,
        auth_provider: 'qa_session',
        account: { auth_provider: 'qa_session' },
      })
      expect(
        await (
          await app.request(
            `${localOrigin}/api/account/me`,
            { headers: { cookie: qaDefaultCookie } },
            envNoGoogle,
          )
        ).json(),
      ).toMatchObject({
        auth_provider: 'qa_session',
        account: { auth_provider: 'qa_session' },
      })

      // QA session with custom account_id & ordinary email even when Google OAuth IS configured
      const qaCustom = await app.request(
        `${localOrigin}/api/auth/qa-session`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer qa_secret_provider_test',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            account_id: 'custom_sbx_acct_1',
            email: 'tester@example.com',
            pro: false,
          }),
        },
        envWithGoogle,
      )
      expect(qaCustom.status).toBe(200)
      const qaCustomCookie = extractCookies(qaCustom)
      expect(
        await (
          await app.request(
            `${localOrigin}/api/account/me`,
            { headers: { cookie: qaCustomCookie } },
            envWithGoogle,
          )
        ).json(),
      ).toMatchObject({
        auth_provider: 'qa_session',
        account: { id: 'custom_sbx_acct_1', auth_provider: 'qa_session' },
      })

      // Logout clears auth_session_meta entry
      const logoutRes = await app.request(
        `${localOrigin}/api/auth/logout`,
        {
          method: 'POST',
          headers: { origin: localOrigin, cookie: qaCustomCookie },
        },
        envWithGoogle,
      )
      expect(logoutRes.status).toBe(200)
      const customToken = qaCustomCookie.match(/(?:^|;\s*)mp=([^;]+)/)?.[1] ?? ''
      const customHash = createHash('sha256').update(customToken).digest('hex')
      expect(
        db.prepare('SELECT session_id FROM auth_session_meta WHERE session_id=?').get(customHash),
      ).toBeUndefined()

      // Email OTP session -> auth_provider: 'email'
      await app.request(
        `${localOrigin}/api/auth/email/start`,
        {
          method: 'POST',
          headers: { origin: localOrigin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'reader@example.com' }),
        },
        envWithGoogle,
      )
      const verifyOtp = await app.request(
        `${localOrigin}/api/auth/email/verify`,
        {
          method: 'POST',
          headers: { origin: localOrigin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'reader@example.com', code: capturedChallenge!.code }),
        },
        envWithGoogle,
      )
      expect(verifyOtp.status).toBe(200)
      expect(await verifyOtp.json()).toMatchObject({
        ok: true,
        auth_provider: 'email',
        account: { auth_provider: 'email' },
      })
      const emailCookie = extractCookies(verifyOtp)
      expect(
        await (
          await app.request(
            `${localOrigin}/api/auth/status`,
            { headers: { cookie: emailCookie } },
            envWithGoogle,
          )
        ).json(),
      ).toMatchObject({
        auth_provider: 'email',
        account: { auth_provider: 'email' },
      })
      expect(
        await (
          await app.request(
            `${localOrigin}/api/account/me`,
            { headers: { cookie: emailCookie } },
            envWithGoogle,
          )
        ).json(),
      ).toMatchObject({
        auth_provider: 'email',
        account: { auth_provider: 'email' },
      })

      // Google OAuth session -> auth_provider: 'google' (HTTPS in sandbox env)
      const sbxOrigin = 'https://sbx.example.com'
      const startRes = await app.request(`${sbxOrigin}/api/auth/google?next=/account`, {}, envWithGoogle)
      expect(startRes.status).toBe(302)
      const state = new URL(startRes.headers.get('location')!).searchParams.get('state')!
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'tok_g' })
          return Response.json({
            sub: 'sub_google_provider_test',
            email_verified: true,
            email: 'oauth@example.com',
            name: 'OAuth User',
          })
        }),
      )
      const cbRes = await app.request(
        `${sbxOrigin}/api/auth/google/callback?code=c_g&state=${state}`,
        { headers: { cookie: extractCookies(startRes) } },
        envWithGoogle,
      )
      expect(cbRes.status).toBe(302)
      const googleCookie = extractCookies(cbRes)
      expect(
        await (
          await app.request(
            `${sbxOrigin}/api/auth/status`,
            { headers: { cookie: googleCookie } },
            envWithGoogle,
          )
        ).json(),
      ).toMatchObject({
        auth_provider: 'google',
        account: { auth_provider: 'google' },
      })
      expect(
        await (
          await app.request(
            `${sbxOrigin}/api/account/me`,
            { headers: { cookie: googleCookie } },
            envWithGoogle,
          )
        ).json(),
      ).toMatchObject({
        auth_provider: 'google',
        account: { auth_provider: 'google' },
      })

      // Legacy fallback without auth_session_meta rows
      const now = Date.now()
      const seedLegacy = (acctId: string, token: string, email: string | null) => {
        db.prepare('INSERT OR IGNORE INTO accounts(id, pro) VALUES(?, 0)').run(acctId)
        db.prepare('INSERT INTO sessions(id, account, expires) VALUES(?, ?, ?)').run(
          createHash('sha256').update(token).digest('hex'),
          acctId,
          now + 60_000,
        )
        if (email) {
          db.prepare(
            'INSERT OR REPLACE INTO account_profiles(account, email, display_name, company_name, avatar_url, created_at, updated_at) VALUES(?, ?, ?, NULL, NULL, ?, ?)',
          ).run(acctId, email, 'Legacy', now, now)
        }
      }

      const legacyQaId = createHash('sha256').update('qa:legacy@example.com').digest('hex')
      seedLegacy(legacyQaId, 'legacy_qa_tok', 'legacy@example.com')
      expect(
        await (
          await app.request(
            `${localOrigin}/api/account/me`,
            { headers: { cookie: 'mp=legacy_qa_tok' } },
            envNoGoogle,
          )
        ).json(),
      ).toMatchObject({ auth_provider: 'qa_session' })

      const legacyEmailId = createHash('sha256').update('email:ml@example.com').digest('hex')
      seedLegacy(legacyEmailId, 'legacy_email_tok', 'ml@example.com')
      expect(
        await (
          await app.request(
            `${localOrigin}/api/account/me`,
            { headers: { cookie: 'mp=legacy_email_tok' } },
            envWithGoogle,
          )
        ).json(),
      ).toMatchObject({ auth_provider: 'email' })

      seedLegacy('qa_wt_deadbeef', 'legacy_wt_tok', null)
      expect(
        await (
          await app.request(
            `${localOrigin}/api/auth/status`,
            { headers: { cookie: 'mp=legacy_wt_tok' } },
            envNoGoogle,
          )
        ).json(),
      ).toMatchObject({ auth_provider: 'qa_session' })

      seedLegacy('opaque_local_acct', 'legacy_local_tok', null)
      expect(
        await (
          await app.request(
            `${localOrigin}/api/auth/status`,
            { headers: { cookie: 'mp=legacy_local_tok' } },
            envNoGoogle,
          )
        ).json(),
      ).toMatchObject({ auth_provider: 'local' })
    } finally {
      db.close()
    }
  })

  it('6. enforces action.entitlement and action.maskForPlan in createFetchActionHandler and restores 5-layer edge ASN bot classification in tracking.ts', async () => {
    // A. http.ts action.entitlement + action.maskForPlan
    const scanAction = defineAction({
      name: 'audit.scan',
      summary: 'Runs store audit',
      input: z.object({ domain: z.string().min(1) }),
      output: z.object({
        domain: z.string(),
        items: z.array(z.object({ id: z.string(), secretFix: z.string() })),
      }),
      effect: 'write',
      auth: 'optional',
      entitlement: {
        feature: 'storeScan',
        reserve: 1,
        bucket: 'delivery',
      },
      maskForPlan: 'auditMask',
      expose: { http: 'POST /api/audit/scan' },
      handler: async (_ctx, input) => ({
        domain: input.domain,
        items: [
          { id: '1', secretFix: 'Fix A' },
          { id: '2', secretFix: 'Fix B' },
          { id: '3', secretFix: 'Fix C' },
        ],
      }),
    })

    const quotaLedger = new QuotaLedger()
    const engine = new EntitlementEngine(
      defineEntitlements({
        free: { storeScan: { enabled: true, quota: 1 } },
        pro: { storeScan: { enabled: true, quota: 100 } },
      }),
      quotaLedger,
    )

    const routeHandler = createFetchActionHandler(scanAction, {
      entitlementEngine: engine,
      resolveActor: (req) => {
        const plan = req.headers.get('x-plan') ?? 'free'
        return {
          kind: 'user',
          key: `user:${plan}_u1`,
          userId: `${plan}_u1`,
          role: 'user',
          plan,
        }
      },
      planMaskers: {
        auditMask: (data, { plan }) =>
          plan === 'pro'
            ? data
            : {
                ...data,
                items: data.items.slice(0, 1).map((i: { id: string }) => ({
                  id: i.id,
                  secretFix: '[LOCKED_UPGRADE_TO_PRO]',
                })),
              },
      },
    })

    // Free user call #1: succeeds and applies `auditMask`
    const freeRes1 = await routeHandler(
      new Request('https://app.example.com/api/audit/scan', {
        method: 'POST',
        headers: { 'x-plan': 'free' },
        body: JSON.stringify({ domain: 'acme.shop' }),
      }),
    )
    expect(freeRes1.status).toBe(200)
    const freeBody1 = (await freeRes1.json()) as { data: { items: Array<{ secretFix: string }> } }
    expect(freeBody1.data.items).toEqual([{ id: '1', secretFix: '[LOCKED_UPGRADE_TO_PRO]' }])

    // Free user call #2: exceeds quota (limit 1) -> 402/429 QUOTA_EXCEEDED
    const freeRes2 = await routeHandler(
      new Request('https://app.example.com/api/audit/scan', {
        method: 'POST',
        headers: { 'x-plan': 'free' },
        body: JSON.stringify({ domain: 'acme2.shop' }),
      }),
    )
    expect(freeRes2.status).toBe(429)
    expect(((await freeRes2.json()) as { code: string }).code).toBe('QUOTA_EXCEEDED')

    // Pro user call: full unmasked items returned
    const proRes = await routeHandler(
      new Request('https://app.example.com/api/audit/scan', {
        method: 'POST',
        headers: { 'x-plan': 'pro' },
        body: JSON.stringify({ domain: 'acme.shop' }),
      }),
    )
    expect(proRes.status).toBe(200)
    expect(((await proRes.json()) as any).data.items).toHaveLength(3)

    // B. tracking.ts 5-layer edge ASN bot classification (`request.cf`)
    const awsBotReq = new Request('https://app.example.com/e', { method: 'POST' })
    Object.defineProperty(awsBotReq, 'cf', {
      value: { asn: 16509, asOrganization: 'Amazon.com, Inc. (AWS)', country: 'US' },
    })
    const verdict = classifyTraffic(awsBotReq, { visitor_id: 'v_real_looking_id' })
    expect(verdict.traffic).toBe('bot')
    expect(verdict.is_internal).toBe(false)

    const forwarded: FirstPartyEvent[] = []
    const trackingCfg: TrackingConfig = {
      projectId: 'demo',
      events: { page_view: { source: 'client', properties: z.object({}).passthrough() } },
    }
    const collectReq = new Request('https://app.example.com/e', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event_id: 'bot_ev_1', event_name: 'page_view', visitor_id: 'v_scraper1' }),
    })
    Object.defineProperty(collectReq, 'cf', {
      value: { asn: 14061, asOrganization: 'DigitalOcean, LLC' },
    })
    const pending: Promise<unknown>[] = []
    const collectRes = await handleCollectEvents(
      collectReq,
      {
        ENVIRONMENT: 'production',
        AISAAS_DASHBOARD_TOKEN: 'tok',
        DASHBOARD: {
          async fetch(_u, init) {
            const b = JSON.parse(String(init?.body ?? '{}')) as { events: FirstPartyEvent[] }
            forwarded.push(...b.events)
            return Response.json({ accepted: b.events.length })
          },
        },
      },
      trackingCfg,
      { waitUntil: (p) => void pending.push(p) },
    )
    await Promise.all(pending)
    expect(collectRes.status).toBe(200)
    expect(await collectRes.json()).toMatchObject({ traffic: 'bot', is_internal: false })
    expect(forwarded[0]?.traffic).toBe('bot')
  })

  it('7. renders CAN-SPAM postalAddress in lifecycle emails, blocks silent reactivation of bounced addresses, and retries transient failed drip sends with exponential backoff up to 3 attempts', async () => {
    const sqlite = new DatabaseSync(':memory:')
    try {
      sqlite.exec(EMAIL_SUBSCRIBERS_SCHEMA_SQL)
      const makeStmt = (q: string, bound: unknown[] = []): D1PreparedStatementLike => ({
        bind: (...v: unknown[]) => makeStmt(q, v),
        all: async <T>() => ({ results: sqlite.prepare(q).all(...(bound as never[])) as T[] }),
        first: async <T>() => ((sqlite.prepare(q).get(...(bound as never[])) as T | undefined) ?? null),
        run: async () => {
          const r = sqlite.prepare(q).run(...(bound as never[]))
          return { success: true, meta: { changes: Number(r.changes) } }
        },
      })
      const d1: D1DatabaseLike = { prepare: (q) => makeStmt(q) }

      // A. CAN-SPAM postalAddress footer in HTML & text
      const tpl = buildLifecycleEmailTemplate({
        kind: 'welcome',
        appName: 'AngleCue',
        baseUrl: 'https://anglecue.com',
        unsubscribeUrl: 'https://anglecue.com/api/email/unsubscribe?token=t1',
        postalAddress: '2261 Market Street #4000, San Francisco, CA 94114',
      })
      expect(tpl.html).toContain('2261 Market Street #4000, San Francisco, CA 94114')
      expect(tpl.text).toContain('2261 Market Street #4000, San Francisco, CA 94114')

      // B. Bounced subscriber cannot be silently reactivated without confirmation token
      const nowIso = '2026-12-25T00:00:00.000Z'
      sqlite
        .prepare(
          `INSERT INTO email_subscribers (id, email, status, unsubscribe_token, metadata_json, subscribed_at, updated_at)
           VALUES ('sub_b1', 'bounced@example.com', 'bounced', 'tok_b1', '{}', ?, ?)`,
        )
        .run(nowIso, nowIso)

      let issuedConfirmToken = ''
      const capture = createEmailCaptureHandler({
        db: createCloudflareD1Adapter(d1),
        appName: 'AngleCue',
        onReactivationConfirmationRequested: ({ confirmationToken }) => {
          issuedConfirmToken = confirmationToken
        },
      })

      const unauthAttempt = await capture.handleSubscribe(
        new Request('https://anglecue.com/api/email/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'bounced@example.com' }),
        }),
      )
      expect(unauthAttempt.status).toBe(202)
      expect(issuedConfirmToken.length).toBeGreaterThan(10)
      expect(
        (sqlite.prepare("SELECT status FROM email_subscribers WHERE id='sub_b1'").get() as { status: string }).status,
      ).toBe('bounced')

      // Supplying the issued confirmation token reactivates cleanly
      const confirmedAttempt = await capture.handleSubscribe(
        new Request('https://anglecue.com/api/email/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'bounced@example.com', confirm_token: issuedConfirmToken }),
        }),
      )
      expect(confirmedAttempt.status).toBe(200)
      expect(
        (sqlite.prepare("SELECT status FROM email_subscribers WHERE id='sub_b1'").get() as { status: string }).status,
      ).toBe('active')

      // C. Exponential backoff retry (up to 3 attempts) on transient failed drip sends
      let sendCallCount = 0
      const backoffDelays: number[] = []
      const flakySender = createEmailSender({
        provider: 'webhook',
        webhookUrl: 'https://hooks.example.com/send',
        from: 'AngleCue <hello@anglecue.com>',
        fetchImpl: async () => {
          sendCallCount += 1
          if (sendCallCount < 3) {
            return new Response('Transient 503 overload', { status: 503 })
          }
          return new Response(JSON.stringify({ id: 'msg_recovered_3' }), { status: 200 })
        },
      })

      const dripRes = await runLifecycleDripBatch({
        db: d1,
        sender: flakySender,
        step: 'day0_welcome',
        kind: 'welcome',
        appName: 'AngleCue',
        baseUrl: 'https://anglecue.com',
        postalAddress: '2261 Market Street #4000, San Francisco, CA 94114',
        maxAttempts: 3,
        retryBaseDelayMs: 50,
        sleep: async (ms) => {
          backoffDelays.push(ms)
        },
      })

      expect(sendCallCount).toBe(3)
      expect(backoffDelays).toEqual([50, 100]) // 50 * 2^0, 50 * 2^1
      expect(dripRes.sentCount).toBe(1)
      expect(dripRes.failedCount).toBe(0)
      expect(dripRes.items[0]?.attempts).toBe(3)
      expect(dripRes.items[0]?.providerMessageId).toBe('msg_recovered_3')
    } finally {
      sqlite.close()
    }
  })
})
