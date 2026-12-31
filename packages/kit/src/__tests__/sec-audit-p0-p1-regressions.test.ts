import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { extractClientIp, resolveActor } from '../auth.js'
import { signCreemWebhookPayload, signPolarWebhookPayload, verifyCreemWebhookSignature } from '../billing.js'
import {
  registerCommerce,
  type CommerceApp,
  type CommerceContext,
} from '../commerce.js'
import {
  CreditsLedger,
  createSqlCreditsLedgerStore,
  hasPaidQuotaBypass,
  resolvePlanAQuotaOrCredits,
  type CreditsSqlBackend,
} from '../credits.js'
import type { SqlBatchStatement, SqlDatabaseAdapter } from '../adapters.js'

function createSqliteAdapter(db: DatabaseSync): SqlDatabaseAdapter {
  const execOne = (sql: string, params: readonly unknown[] = []) => {
    const stmt = db.prepare(sql)
    const upper = sql.trim().toUpperCase()
    if (upper.startsWith('SELECT')) {
      const rows = stmt.all(...(params as any[]))
      return { changes: 0, results: rows }
    }
    const info = stmt.run(...(params as any[]))
    return { changes: Number(info.changes ?? 0), results: [] }
  }
  return {
    dialect: 'sqlite',
    async query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      return db.prepare(sql).all(...(params as any[])) as T[]
    },
    async first<T>(sql: string, params: readonly unknown[] = []): Promise<T | null> {
      return (db.prepare(sql).get(...(params as any[])) as T | undefined) ?? null
    },
    async run(sql: string, params: readonly unknown[] = []) {
      const info = db.prepare(sql).run(...(params as any[]))
      return { changes: Number(info.changes ?? 0) }
    },
    async batch(statements: readonly SqlBatchStatement[]) {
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

function createCommerceD1Wrapper(db: DatabaseSync) {
  const wrapStmt = (sql: string, bound: unknown[] = []) => ({
    bind: (...args: unknown[]) => wrapStmt(sql, args),
    first: async <T = Record<string, unknown>>() =>
      ((db.prepare(sql).get(...(bound as any[])) as T | undefined) ?? null),
    all: async <T = Record<string, unknown>>() => ({
      results: db.prepare(sql).all(...(bound as any[])) as T[],
    }),
    run: async () => {
      const info = db.prepare(sql).run(...(bound as any[]))
      return { success: true, meta: { changes: Number(info.changes ?? 0) } }
    },
    _exec: () => {
      const info = db.prepare(sql).run(...(bound as any[]))
      return { success: true, meta: { changes: Number(info.changes ?? 0) } }
    },
  })
  return {
    prepare: (sql: string) => wrapStmt(sql),
    batch: async (stmts: Array<{ _exec: () => unknown }>) => {
      db.exec('BEGIN')
      try {
        const res = stmts.map((s) => s._exec())
        db.exec('COMMIT')
        return res
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },
  }
}

class MiniCommerceApp implements CommerceApp {
  private middlewares: Array<{ pattern: string; handler: (c: CommerceContext, next: () => Promise<void>) => Promise<void | Response> }> = []
  private routes: Array<{ method: string; path: string; handler: (c: CommerceContext) => Promise<Response> | Response }> = []
  use(pattern: string, handler: (c: CommerceContext, next: () => Promise<void>) => Promise<void | Response>) {
    this.middlewares.push({ pattern, handler })
  }
  get(path: string, handler: (c: CommerceContext) => Promise<Response> | Response) {
    this.routes.push({ method: 'GET', path, handler })
  }
  post(path: string, handler: (c: CommerceContext) => Promise<Response> | Response) {
    this.routes.push({ method: 'POST', path, handler })
  }
  patch(path: string, handler: (c: CommerceContext) => Promise<Response> | Response) {
    this.routes.push({ method: 'PATCH', path, handler })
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
        return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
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
    const matchedMws = this.middlewares.filter((m) =>
      m.pattern === '*' || (m.pattern.endsWith('/*') ? parsedUrl.pathname.startsWith(m.pattern.slice(0, -1)) : parsedUrl.pathname === m.pattern),
    )
    const route = this.routes.find((r) => r.method === method && r.path === parsedUrl.pathname)
    let finalRes: Response = new Response('Not Found', { status: 404 })
    const runAt = async (idx: number): Promise<void> => {
      if (idx < matchedMws.length) {
        const maybe = await matchedMws[idx]!.handler(c, () => runAt(idx + 1))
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

describe('Security Audit Regressions: P0-4, P0-5, P0-6, P1-5, P1-6, P1-7', () => {
  it('[P0-4] SqlCreditsLedgerStore.commitAtomic rejects commit after concurrent release instead of faking alreadySettled', async () => {
    const db = new DatabaseSync(':memory:')
    try {
      const baseAdapter = createSqliteAdapter(db)
      let injectConcurrentRelease = false
      const racingAdapter: SqlDatabaseAdapter = {
        ...baseAdapter,
        async batch(statements) {
          if (injectConcurrentRelease) {
            injectConcurrentRelease = false
            // Simulate concurrent TTL reclamation or release right before commitAtomic batch runs
            db.prepare(
              `UPDATE aisaas_credit_reservations SET status = 'released', updated_at_ms = ? WHERE operation_id = ?`,
            ).run(Date.now(), 'op-race-release')
            db.prepare(
              `UPDATE aisaas_credit_grants SET reserved_amount = 0 WHERE grant_id = 'g-race-1'`,
            ).run()
          }
          return baseAdapter.batch!(statements)
        },
      }
      const store = createSqlCreditsLedgerStore(racingAdapter as CreditsSqlBackend)
      const ledger = new CreditsLedger(store)
      await ledger.init()
      await ledger.grant({
        grantId: 'g-race-1',
        accountId: 'acct-race',
        amount: 100,
        source: 'topup',
      })
      await ledger.reserve({
        operationId: 'op-race-release',
        accountId: 'acct-race',
        feature: 'ai_gen',
        amount: 25,
      })

      injectConcurrentRelease = true
      await expect(ledger.commit('op-race-release')).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      })
    } finally {
      db.close()
    }
  })

  it('[P1-5] clawbackBySourceRef atomically claims eventId against concurrent double-clawback & expireGrants protects reserved_amount', async () => {
    const db = new DatabaseSync(':memory:')
    try {
      const adapter = createSqliteAdapter(db)
      const store = createSqlCreditsLedgerStore(adapter)
      const ledger = new CreditsLedger(store)
      await ledger.init()
      const now = Date.now()
      await ledger.grant({
        grantId: 'g-cb-1',
        accountId: 'acct-cb',
        amount: 100,
        source: 'topup',
        sourceRef: 'ord-cb-1',
        nowMs: now,
      })

      // Concurrent partial clawbacks with the same eventId must only deduct once (30, not 60)
      const [r1, r2] = await Promise.all([
        ledger.clawbackBySourceRef({
          eventId: 'evt-cb-dup',
          accountId: 'acct-cb',
          sourceRef: 'ord-cb-1',
          amount: 30,
          nowMs: now + 10,
        }),
        ledger.clawbackBySourceRef({
          eventId: 'evt-cb-dup',
          accountId: 'acct-cb',
          sourceRef: 'ord-cb-1',
          amount: 30,
          nowMs: now + 10,
        }),
      ])
      expect(Number(r1.alreadyProcessed) + Number(r2.alreadyProcessed)).toBe(1)
      expect((await ledger.getBalance('acct-cb', now + 20)).available).toBe(70)

      // expireGrants must never reduce remaining_amount below reserved_amount
      await ledger.grant({
        grantId: 'g-exp-1',
        accountId: 'acct-exp',
        amount: 50,
        source: 'subscription',
        expiresAtMs: now + 1000,
        nowMs: now,
      })
      await ledger.reserve({
        operationId: 'op-exp-hold',
        accountId: 'acct-exp',
        feature: 'run',
        amount: 20,
        nowMs: now + 10,
      })
      const expRes = await ledger.expireGrants({ accountId: 'acct-exp', nowMs: now + 2000 })
      expect(expRes.expiredCredits).toBe(30)
      const gAfter = await store.getGrant('g-exp-1')
      expect(gAfter?.remainingAmount).toBe(20)
      expect(gAfter?.reservedAmount).toBe(20)
    } finally {
      db.close()
    }
  })

  it('[P1-7] hasPaidQuotaBypass allowlists subscriptionStatus strictly and resolvePlanAQuotaOrCredits uses UUID operationId', async () => {
    expect(hasPaidQuotaBypass({ pro: true, plan: 'pro_monthly', subscriptionStatus: 'active' })).toBe(true)
    expect(hasPaidQuotaBypass({ pro: true, plan: 'pro_monthly', subscriptionStatus: 'trialing' })).toBe(true)
    // Any non-allowlisted non-empty status MUST fail-closed even when pro=true
    for (const badStatus of ['suspended', 'pending', 'grace_period', 'revoked', 'canceled', 'past_due', 'unknown_status']) {
      expect(
        hasPaidQuotaBypass({ pro: true, plan: 'pro_monthly', subscriptionStatus: badStatus }),
        `status=${badStatus}`,
      ).toBe(false)
    }

    const db = new DatabaseSync(':memory:')
    try {
      const ledger = new CreditsLedger(createSqlCreditsLedgerStore(createSqliteAdapter(db)))
      await ledger.init()
      await ledger.grant({ grantId: 'g-uuid', accountId: 'acct-u', amount: 10, source: 'topup' })
      const d = await resolvePlanAQuotaOrCredits({
        accountId: 'acct-u',
        isPaidPlan: true,
        cost: 2,
        action: 'scan',
        ledger,
      })
      expect(d.mode).toBe('credits')
      if (d.mode === 'credits' && d.allowed) {
        expect(d.operationId).toMatch(/^op_scan_[0-9a-f]{32}$/)
      }
    } finally {
      db.close()
    }
  })

  it('[P0-5] extractClientIp defaults to trustForwardedHeaders=false and selects right-to-left by trustedProxyCount when enabled', async () => {
    const spoofedReq = new Request('https://example.com', {
      headers: {
        'x-forwarded-for': '198.51.100.99, 203.0.113.10, 10.0.0.5',
      },
    })
    // Default fail-closed: ignores spoofable X-Forwarded-For
    expect(extractClientIp(spoofedReq)).toBe('0.0.0.0')
    // Explicit trustForwardedHeaders=true with default trustedProxyCount=1 takes rightmost hop
    expect(extractClientIp(spoofedReq, { trustForwardedHeaders: true })).toBe('10.0.0.5')
    // trustedProxyCount=2 skips 1 downstream proxy and takes 203.0.113.10 (NOT client-spoofed leftmost 198.51.100.99)
    expect(
      extractClientIp(spoofedReq, { trustForwardedHeaders: true, trustedProxyCount: 2 }),
    ).toBe('203.0.113.10')

    const { actor } = await resolveActor(spoofedReq, { cookieSecret: 'sec-test-key-12345' })
    expect(actor.ipPrefix).toBe('0.0.0.0')
  })

  it('[P0-6 & P1-6] Polar subscription.revoked + Creem lifecycle revocations + no resurrection + Creem replay/window guards', async () => {
    const db = new DatabaseSync(':memory:')
    try {
      const d1 = createCommerceD1Wrapper(db)
      const nowSec = Math.floor(Date.now() / 1000)
      const polarSecret = 'whsec_polar_sec_test_123'
      const creemSecret = 'whsec_creem_sec_test_456'

      const polarApp = new MiniCommerceApp()
      registerCommerce(polarApp, {
        appName: 'SecPolar',
        provider: 'polar',
        plans: [
          {
            id: 'pro_monthly',
            label: 'Pro',
            mode: 'subscription',
            amountCents: 1900,
            polarProductEnvKey: 'POLAR_PRO_ID',
          },
        ],
      })
      const polarEnv: Record<string, unknown> = {
        DB: d1,
        POLAR_ACCESS_TOKEN: 'polar_oat_live_123',
        POLAR_WEBHOOK_SECRET: polarSecret,
        POLAR_PRO_ID: 'prod_polar_pro',
      }
      // Seed account & tables via first request
      const seedPolar = async (payload: Record<string, unknown>, id: string) => {
        const raw = JSON.stringify(payload)
        const signed = await signPolarWebhookPayload(raw, polarSecret, {
          webhookId: id,
          timestampSeconds: nowSec,
        })
        return polarApp.request(
          'https://app.example.com/api/billing/webhook',
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'webhook-id': signed.webhookId,
              'webhook-timestamp': signed.webhookTimestamp,
              'webhook-signature': signed.webhookSignature,
            },
            body: raw,
          },
          polarEnv,
        )
      }
      // Seed base accounts table + let commerce initialize webhook/subscription tables
      db.exec('CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, pro INTEGER NOT NULL DEFAULT 0)')
      db.prepare('INSERT OR IGNORE INTO accounts(id, pro) VALUES(?, 0)').run('acct_p1')

      // 1. Activate then revoke Polar subscription
      const t1 = new Date((nowSec - 10) * 1000).toISOString()
      const t2 = new Date((nowSec - 5) * 1000).toISOString()
      expect(
        (
          await seedPolar(
            {
              type: 'subscription.active',
              timestamp: t1,
              data: {
                id: 'sub_p1',
                customer_id: 'cust_p1',
                product_id: 'prod_polar_pro',
                status: 'active',
                metadata: { account: 'acct_p1', plan: 'pro_monthly' },
              },
            },
            'wh-p-act',
          )
        ).status,
      ).toBe(200)
      expect((db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_p1') as { pro: number }).pro).toBe(1)

      expect(
        (
          await seedPolar(
            {
              type: 'subscription.revoked',
              timestamp: t2,
              data: {
                id: 'sub_p1',
                customer_id: 'cust_p1',
                product_id: 'prod_polar_pro',
                status: 'revoked',
                metadata: { account: 'acct_p1', plan: 'pro_monthly' },
              },
            },
            'wh-p-rev',
          )
        ).status,
      ).toBe(200)
      expect((db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_p1') as { pro: number }).pro).toBe(0)

      // 2. Late order.paid MUST NOT resurrect revoked subscription
      expect(
        (
          await seedPolar(
            {
              type: 'order.paid',
              timestamp: new Date(nowSec * 1000).toISOString(),
              data: {
                id: 'ord_p_late',
                subscription_id: 'sub_p1',
                customer_id: 'cust_p1',
                product_id: 'prod_polar_pro',
                total_amount: 1900,
                currency: 'USD',
                metadata: { account: 'acct_p1', plan: 'pro_monthly' },
              },
            },
            'wh-p-late-paid',
          )
        ).status,
      ).toBe(200)
      expect((db.prepare('SELECT status FROM paddle_subscriptions WHERE subscription_id=?').get('sub_p1') as { status: string }).status).toBe('revoked')

      // 3. Creem: stale timestamp rejected with 401; expired/past_due/paused/revoked downgrade; no resurrection; missing id deduped by sha256
      const creemApp = new MiniCommerceApp()
      registerCommerce(creemApp, {
        appName: 'SecCreem',
        provider: 'creem',
        plans: [
          {
            id: 'pro_monthly',
            label: 'Pro',
            mode: 'subscription',
            amountCents: 1900,
            creemProductEnvKey: 'CREEM_PRO_ID',
          },
        ],
      })
      const creemEnv: Record<string, unknown> = {
        DB: d1,
        CREEM_API_KEY: 'creem_test_key_123',
        CREEM_WEBHOOK_SECRET: creemSecret,
        CREEM_PRO_ID: 'prod_creem_pro',
      }
      db.prepare('INSERT OR IGNORE INTO accounts(id, pro) VALUES(?, 0)').run('acct_c1')

      const sendCreem = async (payload: Record<string, unknown>) => {
        const raw = JSON.stringify(payload)
        const sig = await signCreemWebhookPayload(raw, creemSecret)
        return creemApp.request(
          'https://app.example.com/api/billing/webhook',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'creem-signature': sig },
            body: raw,
          },
          creemEnv,
        )
      }

      // Expired replay window (>300s old) -> 401
      const staleRes = await sendCreem({
        id: 'evt_stale_1',
        eventType: 'subscription.active',
        created_at: nowSec - 900,
        object: { id: 'sub_c1', metadata: { account: 'acct_c1', plan: 'pro_monthly' } },
      })
      expect(staleRes.status).toBe(401)
      expect(
        await verifyCreemWebhookSignature(
          JSON.stringify({ created_at: nowSec - 900 }),
          await signCreemWebhookPayload(JSON.stringify({ created_at: nowSec - 900 }), creemSecret),
          creemSecret,
          { toleranceSeconds: 300, nowSeconds: nowSec },
        ),
      ).toMatchObject({ ok: false, reason: 'timestamp_outside_tolerance' })

      // Active -> Expired -> Late checkout.completed MUST NOT resurrect
      expect(
        (
          await sendCreem({
            id: 'evt_c_act',
            eventType: 'subscription.active',
            created_at: nowSec - 20,
            object: {
              id: 'sub_c1',
              customer: { id: 'cust_c1' },
              product: { id: 'prod_creem_pro' },
              metadata: { account: 'acct_c1', plan: 'pro_monthly' },
            },
          })
        ).status,
      ).toBe(200)
      expect((db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_c1') as { pro: number }).pro).toBe(1)

      expect(
        (
          await sendCreem({
            eventType: 'subscription.expired',
            created_at: nowSec - 10,
            object: {
              id: 'sub_c1',
              customer: { id: 'cust_c1' },
              product: { id: 'prod_creem_pro' },
              metadata: { account: 'acct_c1', plan: 'pro_monthly' },
            },
          })
        ).status,
      ).toBe(200)
      expect((db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_c1') as { pro: number }).pro).toBe(0)
      // Verify sha256 content-hash event_id stored when id was omitted
      const creemEvRow = db
        .prepare("SELECT event_id FROM creem_webhook_events WHERE event_type='subscription.expired'")
        .get() as { event_id: string } | undefined
      expect(creemEvRow?.event_id).toMatch(/^creem_sha256:[0-9a-f]{64}$/)

      // P1-4: Stale earlier checkout.completed MUST NOT overwrite newer expired subscription status
      expect(
        (
          await sendCreem({
            id: 'evt_c_stale_paid',
            eventType: 'checkout.completed',
            created_at: nowSec - 15, // older than subscription.expired at nowSec - 10
            object: {
              id: 'chk_c_stale_1',
              order: { id: 'ord_c_stale_1', amount: 2900, currency: 'USD' },
              customer: { id: 'cust_c1' },
              subscription: { id: 'sub_c1' },
              product: { id: 'prod_creem_pro' },
              metadata: { account: 'acct_c1', plan: 'pro_monthly', order_id: 'ord_c_stale_1' },
            },
          })
        ).status,
      ).toBe(200)
      const subAfterStale = db
        .prepare('SELECT status FROM paddle_subscriptions WHERE subscription_id=?')
        .get('sub_c1') as { status: string } | undefined
      expect(subAfterStale?.status).toBe('revoked')

      // P1-4 monotonic timestamp guard on non-terminal status (past_due): stale checkout.completed MUST NOT overwrite newer past_due
      expect(
        (
          await sendCreem({
            id: 'evt_c_past_due_1',
            eventType: 'subscription.past_due',
            created_at: nowSec - 5,
            object: {
              id: 'sub_c2',
              customer: { id: 'cust_c2' },
              product: { id: 'prod_creem_pro' },
              metadata: { account: 'acct_c1', plan: 'pro_monthly' },
            },
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await sendCreem({
            id: 'evt_c_stale_paid_2',
            eventType: 'checkout.completed',
            created_at: nowSec - 25, // strictly older than subscription.past_due at nowSec - 5
            object: {
              id: 'chk_c_stale_2',
              order: { id: 'ord_c_stale_2', amount: 2900, currency: 'USD' },
              customer: { id: 'cust_c2' },
              subscription: { id: 'sub_c2' },
              product: { id: 'prod_creem_pro' },
              metadata: { account: 'acct_c1', plan: 'pro_monthly', order_id: 'ord_c_stale_2' },
            },
          })
        ).status,
      ).toBe(200)
      const sub2AfterStale = db
        .prepare('SELECT status FROM paddle_subscriptions WHERE subscription_id=?')
        .get('sub_c2') as { status: string } | undefined
      expect(sub2AfterStale?.status).toBe('past_due')

      // P2-1: Creem webhook missing created_at/timestamp MUST fail closed when toleranceSeconds > 0
      const noTsPayload = JSON.stringify({ id: 'evt_no_ts', eventType: 'checkout.completed', object: {} })
      expect(
        await verifyCreemWebhookSignature(
          noTsPayload,
          await signCreemWebhookPayload(noTsPayload, creemSecret),
          creemSecret,
          { toleranceSeconds: 300, nowSeconds: nowSec },
        ),
      ).toEqual({ ok: false, reason: 'missing_timestamp' })

      // P2-1: Creem webhook supports `timestamp` alias as well as `created_at`
      const tsAliasPayload = JSON.stringify({ id: 'evt_ts_alias', timestamp: nowSec - 5, object: {} })
      expect(
        await verifyCreemWebhookSignature(
          tsAliasPayload,
          await signCreemWebhookPayload(tsAliasPayload, creemSecret),
          creemSecret,
          { toleranceSeconds: 300, nowSeconds: nowSec },
        ),
      ).toEqual({ ok: true, timestamp: nowSec - 5 })

      expect(
        (
          await sendCreem({
            id: 'evt_c_late_paid',
            eventType: 'checkout.completed',
            created_at: nowSec - 2,
            object: {
              id: 'chk_c_late',
              order: { id: 'ord_c_late', amount: 1900, currency: 'USD' },
              subscription: { id: 'sub_c1' },
              customer: { id: 'cust_c1' },
              product: { id: 'prod_creem_pro' },
              metadata: { account: 'acct_c1', plan: 'pro_monthly' },
            },
          })
        ).status,
      ).toBe(200)
      expect(
        (db.prepare('SELECT status FROM paddle_subscriptions WHERE subscription_id=?').get('sub_c1') as { status: string }).status,
      ).toBe('revoked')
    } finally {
      db.close()
    }
  })
})
