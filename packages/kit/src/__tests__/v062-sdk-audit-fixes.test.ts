import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AisaasError, defineAction } from '@aisaaskit/core'
import { z } from 'zod'
import {
  createMysqlAdapter,
  createNodeSqliteAdapter,
  createPostgresAdapter,
  type MysqlConnectionLike,
  type MysqlPoolLike,
  type PostgresClientLike,
  type PostgresPoolLike,
} from '../adapters.js'
import { createDynamicAiRouter, type LogicalModelRoute } from '../ai.js'
import { classifyTrafficEvent } from '../analytics.js'
import { extractClientIp, normalizeIpPrefix, resolveActor } from '../auth.js'
import {
  BillingWebhookProcessor,
  maskForPlan,
  signCreemWebhookPayload,
  signPolarWebhookPayload,
  signStripeWebhookPayload,
  verifyAndNormalizeBillingWebhook,
} from '../billing.js'
import {
  formatAmount,
  isTrustedCheckoutHost,
  mountBillingPage,
  type UiElement,
  type UiFetch,
} from '../billing-ui.js'
import { createActionClient } from '../client.js'
import {
  registerCommerce,
  type CommerceApp,
  type CommerceContext,
  type CommerceDb,
  type CommerceStatement,
} from '../commerce.js'
import {
  createCreditsLedger,
  resolvePlanAQuotaOrCredits,
  SqlCreditsLedgerStore,
} from '../credits.js'
import { assertSafeUrl } from '../edge.js'
import {
  DualBucketRateLimiter,
  EntitlementEngine,
  defineEntitlements,
} from '../entitlements.js'
import { applyTierExportCap } from '../export-guard.js'
import { assertSafePublicUrl } from '../ssrf.js'
import { forwardFirstPartyEvent } from '../telemetry-lite.js'
import { handleCollectEvents, type TrackingConfig, type TrackingEnvBindings } from '../tracking.js'
import { InMemoryAtomicQuotaStore, QuotaLedger, SqlQuotaLedgerStore } from '../usage.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

type RouteHandler = (c: CommerceContext) => Promise<Response> | Response
type MiddlewareHandler = (c: CommerceContext, next: () => Promise<void>) => Promise<void | Response>

class MiniCommerceApp implements CommerceApp {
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

  async request(
    urlStr: string,
    init: RequestInit = {},
    env: Record<string, unknown> = {},
  ): Promise<Response> {
    const req = new Request(urlStr, init)
    const parsedUrl = new URL(req.url)
    const method = req.method.toUpperCase()
    const resHeaders = new Headers()

    const c: CommerceContext = {
      env,
      req: {
        url: req.url,
        method,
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
        return new Response(data, {
          status,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      },
      redirect(location, status = 302) {
        return new Response(null, { status, headers: { Location: location } })
      },
    }

    const matchingMiddlewares = this.middlewares.filter((m) =>
      this.matches(m.pattern, parsedUrl.pathname),
    )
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

function createCommerceSqlite(): { db: DatabaseSync; DB: CommerceDb } {
  const db = new DatabaseSync(':memory:')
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

function seedSession(db: DatabaseSync, accountId: string, pro = 0, email?: string): string {
  const token = `tok-${accountId}`
  const hash = createHash('sha256').update(token).digest('hex')
  db.prepare('INSERT OR IGNORE INTO accounts(id, pro) VALUES(?, ?)').run(accountId, pro)
  db.prepare('INSERT OR REPLACE INTO sessions(id, account, expires) VALUES(?, ?, ?)').run(
    hash,
    accountId,
    Date.now() + 3_600_000,
  )
  if (email) {
    db.prepare(
      'INSERT OR REPLACE INTO account_profiles(account, email, display_name, created_at, updated_at) VALUES(?, ?, ?, ?, ?)',
    ).run(accountId, email, accountId, Date.now(), Date.now())
  }
  return `mp=${token}`
}

function extractSetCookies(res: Response): string[] {
  const getSetCookie = (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie
  if (typeof getSetCookie === 'function') {
    return getSetCookie.call(res.headers)
  }
  const single = res.headers.get('set-cookie')
  return single ? [single] : []
}

function cookiePairFromSetCookie(raw: string): string {
  return raw.split(';')[0]!.trim()
}

/* -------------------------------------------------------------------------- */
/* 1. auth.ts + entitlements.ts                                               */
/* -------------------------------------------------------------------------- */

describe('v062 audit fixes: auth.ts + entitlements.ts', () => {
  const SECRET = 'v062-cookie-hmac-secret-key'

  it('aggregates cookie-less anonymous requests by anon:ip:<ipPrefix> and preserves per-visitor quota for verified cookies', async () => {
    const req1 = new Request('https://app.example.com/api/run', {
      headers: { 'cf-connecting-ip': '198.51.100.42' },
    })
    const req2 = new Request('https://app.example.com/api/run', {
      headers: { 'cf-connecting-ip': '198.51.100.42' },
    })
    const req3 = new Request('https://app.example.com/api/run', {
      headers: { 'cf-connecting-ip': '198.51.100.42' },
    })

    const r1 = await resolveActor(req1, { cookieSecret: SECRET, nowSec: 1_700_000_000 })
    const r2 = await resolveActor(req2, { cookieSecret: SECRET, nowSec: 1_700_000_001 })
    const r3 = await resolveActor(req3, { cookieSecret: SECRET, nowSec: 1_700_000_002 })

    expect(r1.actor.kind).toBe('anonymous')
    expect(r2.actor.kind).toBe('anonymous')
    expect(r3.actor.kind).toBe('anonymous')
    if (r1.actor.kind !== 'anonymous' || r2.actor.kind !== 'anonymous' || r3.actor.kind !== 'anonymous') {
      throw new Error('expected anonymous actors')
    }
    expect(r1.actor.cookieVerified).toBe(false)
    expect(r2.actor.cookieVerified).toBe(false)
    expect(r3.actor.cookieVerified).toBe(false)
    expect(r1.actor.visitorId).not.toBe(r2.actor.visitorId)
    expect(r2.actor.visitorId).not.toBe(r3.actor.visitorId)

    const entitlements = defineEntitlements({
      free: { runTool: { enabled: true, quota: 2 } },
      pro: { runTool: { enabled: true, quota: 100 } },
    })
    const ledger = new QuotaLedger(new InMemoryAtomicQuotaStore())
    const rateLimiter = new DualBucketRateLimiter({
      windowMs: 60_000,
      maxAttempts: 3,
      maxDeliveries: 5,
    })
    const engine = new EntitlementEngine(entitlements, ledger, rateLimiter)

    // First two cookie-less requests from same IP succeed and share anon:ip:198.51.100.42
    const lease1 = await engine.require({
      actor: r1.actor,
      feature: 'runTool',
      operationId: 'op-cookieless-1',
      reserve: 1,
      bucket: 'attempt_and_delivery',
    })
    await lease1.settle()

    const lease2 = await engine.require({
      actor: r2.actor,
      feature: 'runTool',
      operationId: 'op-cookieless-2',
      reserve: 1,
      bucket: 'attempt_and_delivery',
    })
    await lease2.settle()

    const ipBucketBal = await ledger.getBalance('anon:ip:198.51.100.42', 'runTool')
    expect(ipBucketBal).toMatchObject({ limit: 2, used: 2, reserved: 0 })

    // Third cookie-less request with a brand new visitorId CANNOT bypass free quota
    await expect(
      engine.require({
        actor: r3.actor,
        feature: 'runTool',
        operationId: 'op-cookieless-3',
        reserve: 1,
        bucket: 'attempt_and_delivery',
      }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })

    // Fourth cookie-less request hits the shared IP attempt rate limit (limit=3)
    const r4 = await resolveActor(req1, { cookieSecret: SECRET, nowSec: 1_700_000_003 })
    await expect(
      engine.require({
        actor: r4.actor,
        feature: 'runTool',
        operationId: 'op-cookieless-4',
        reserve: 1,
        bucket: 'attempt_and_delivery',
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' })

    // Verified-cookie visitors on the SAME IP still receive independent anon:<visitorId> quotas
    const cookie1 = cookiePairFromSetCookie(r1.setCookieHeader!)
    const cookie2 = cookiePairFromSetCookie(r2.setCookieHeader!)
    const v1 = await resolveActor(
      new Request('https://app.example.com/api/run', {
        headers: { 'cf-connecting-ip': '198.51.100.42', cookie: cookie1 },
      }),
      { cookieSecret: SECRET, nowSec: 1_700_000_010 },
    )
    const v2 = await resolveActor(
      new Request('https://app.example.com/api/run', {
        headers: { 'cf-connecting-ip': '198.51.100.42', cookie: cookie2 },
      }),
      { cookieSecret: SECRET, nowSec: 1_700_000_010 },
    )
    expect(v1.actor.kind === 'anonymous' && v1.actor.cookieVerified).toBe(true)
    expect(v2.actor.kind === 'anonymous' && v2.actor.cookieVerified).toBe(true)

    const v1Lease = await engine.require({
      actor: v1.actor,
      feature: 'runTool',
      operationId: 'op-verified-1',
      reserve: 2,
    })
    await v1Lease.settle()

    // v1 exhausted its own 2-unit quota, while v2 still has its own fresh 2-unit quota
    await expect(
      engine.require({
        actor: v1.actor,
        feature: 'runTool',
        operationId: 'op-verified-1-over',
        reserve: 1,
      }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })

    const v2Lease = await engine.require({
      actor: v2.actor,
      feature: 'runTool',
      operationId: 'op-verified-2',
      reserve: 2,
    })
    await v2Lease.settle()
    expect(await ledger.getBalance(v1.actor.key, 'runTool')).toMatchObject({ used: 2, limit: 2 })
    expect(await ledger.getBalance(v2.actor.key, 'runTool')).toMatchObject({ used: 2, limit: 2 })
  })

  it('normalizes malformed IPv4 literals (e.g. 999.999.999.999) to prevent forged quota buckets', async () => {
    expect(normalizeIpPrefix('999.999.999.999')).toBe('0.0.0.0/24')
    expect(normalizeIpPrefix('256.1.2.3')).toBe('0.0.0.0/24')
    expect(normalizeIpPrefix('::ffff:999.0.0.1')).toBe('0.0.0.0/24')
    expect(normalizeIpPrefix('forged-header-value-1')).toBe('0.0.0.0/24')
    expect(normalizeIpPrefix('forged-header-value-2')).toBe('0.0.0.0/24')
    expect(normalizeIpPrefix('203.0.113.9')).toBe('203.0.113.9')

    const forgedReq = new Request('https://app.example.com/api/run', {
      headers: { 'cf-connecting-ip': '999.999.999.999' },
    })
    expect(extractClientIp(forgedReq)).toBe('0.0.0.0')

    const resolved = await resolveActor(forgedReq, { cookieSecret: SECRET, nowSec: 1_700_000_000 })
    expect(resolved.actor.kind).toBe('anonymous')
    if (resolved.actor.kind === 'anonymous') {
      expect(resolved.actor.ipPrefix).toBe('0.0.0.0')
    }
  })
})

/* -------------------------------------------------------------------------- */
/* 2. ssrf.ts & edge.ts                                                       */
/* -------------------------------------------------------------------------- */

describe('v062 audit fixes: ssrf.ts & edge.ts', () => {
  const BLOCKED_TARGETS = [
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1',
    'http://10.0.0.1',
    'http://2130706433',
  ] as const

  it('ssrf.ts: allowInsecureHttp permits public http://example.com but still blocks metadata/loopback/private/decimal-IPv4', () => {
    const allowed = assertSafePublicUrl('http://example.com/path', { allowInsecureHttp: true })
    expect(allowed.hostname).toBe('example.com')

    // Without allowInsecureHttp, http://example.com is blocked
    expect(() => assertSafePublicUrl('http://example.com/path')).toThrow(AisaasError)

    for (const target of BLOCKED_TARGETS) {
      expect(() => assertSafePublicUrl(target, { allowInsecureHttp: true })).toThrow(AisaasError)
    }
  })

  it('edge.ts: assertSafeUrl blocks http://example.com by default, permits it under allowInsecureHttp, and always blocks private/metadata IPs', async () => {
    // Default (no allowInsecureHttp) blocks insecure HTTP on public host, allows HTTPS
    await expect(assertSafeUrl('http://example.com')).rejects.toMatchObject({
      code: 'SSRF_BLOCKED',
    })
    const httpsOk = await assertSafeUrl('https://example.com')
    expect(httpsOk.hostname).toBe('example.com')

    // With allowInsecureHttp: true, public http://example.com passes
    const httpOk = await assertSafeUrl('http://example.com', { allowInsecureHttp: true })
    expect(httpOk.hostname).toBe('example.com')

    // Even with allowInsecureHttp: true, metadata / loopback / private / decimal IPv4 are ALL blocked
    for (const target of BLOCKED_TARGETS) {
      await expect(assertSafeUrl(target, { allowInsecureHttp: true })).rejects.toMatchObject({
        code: 'SSRF_BLOCKED',
      })
    }
  })
})

/* -------------------------------------------------------------------------- */
/* 3. usage.ts & credits.ts                                                   */
/* -------------------------------------------------------------------------- */

describe('v062 audit fixes: usage.ts & credits.ts', () => {
  it('SqlQuotaLedgerStore.reserveAtomic leaves 0 ghost status="reserved" rows when quota is insufficient', async () => {
    const db = new DatabaseSync(':memory:')
    try {
      const adapter = createNodeSqliteAdapter(db)
      const store = new SqlQuotaLedgerStore(adapter)
      await store.init()
      await store.setLimit('user:u-quota', 'scan', 2)

      await expect(
        store.reserveAtomic({
          operationId: 'op-quota-fail-1',
          actorKey: 'user:u-quota',
          feature: 'scan',
          amount: 5,
          nowMs: 1_000,
          ttlMs: 60_000,
        }),
      ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })

      const ghostCount = db
        .prepare(`SELECT COUNT(*) AS cnt FROM quota_reservations WHERE status = 'reserved'`)
        .get() as { cnt: number }
      expect(Number(ghostCount.cnt)).toBe(0)

      const bal = await store.getBalance('user:u-quota', 'scan')
      expect(bal).toEqual({
        actorKey: 'user:u-quota',
        feature: 'scan',
        limit: 2,
        used: 0,
        reserved: 0,
      })
    } finally {
      db.close()
    }
  })

  it('SqlCreditsLedgerStore.reserveAtomic leaves 0 ghost status="reserved" rows when credits are insufficient (direct & raced batch)', async () => {
    const db = new DatabaseSync(':memory:')
    try {
      const adapter = createNodeSqliteAdapter(db)
      const store = new SqlCreditsLedgerStore(adapter)
      await store.init()
      await store.grant({
        grantId: 'g-small-1',
        accountId: 'acct-cred-1',
        amount: 3,
        source: 'topup',
        planId: 'pack_small',
        sourceRef: 'txn_1',
        createdAtMs: 1_000,
      })

      // 1. Direct insufficient reserve
      await expect(
        store.reserveAtomic({
          operationId: 'op-cred-fail-1',
          accountId: 'acct-cred-1',
          feature: 'generate',
          amount: 10,
          nowMs: 2_000,
          ttlMs: 60_000,
        }),
      ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })

      const ghostCount = db
        .prepare(`SELECT COUNT(*) AS cnt FROM aisaas_credit_reservations WHERE status = 'reserved'`)
        .get() as { cnt: number }
      expect(Number(ghostCount.cnt)).toBe(0)

      // 2. Concurrent batch race: 10 parallel requests of amount=2 against balance=3 -> strictly 1 succeeds, 0 ghost rows for the 9 failures
      const raceOutcomes = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          store
            .reserveAtomic({
              operationId: `op-cred-race-${idx}`,
              accountId: 'acct-cred-1',
              feature: 'generate',
              amount: 2,
              nowMs: 2_000,
              ttlMs: 60_000,
            })
            .then(() => 'ok' as const)
            .catch((err) => (err instanceof AisaasError ? err.code : 'other')),
        ),
      )
      expect(raceOutcomes.filter((r) => r === 'ok')).toHaveLength(1)
      expect(raceOutcomes.filter((r) => r === 'QUOTA_EXCEEDED')).toHaveLength(9)

      const reservedRows = db
        .prepare(`SELECT COUNT(*) AS cnt FROM aisaas_credit_reservations WHERE status = 'reserved'`)
        .get() as { cnt: number }
      expect(Number(reservedRows.cnt)).toBe(1)

      const snapshot = await store.getBalance('acct-cred-1', 2_000)
      expect(snapshot.available).toBe(1)
      expect(snapshot.reserved).toBe(2)
    } finally {
      db.close()
    }
  })

  it('resolvePlanAQuotaOrCredits lets non-subscribed users with available credits spend them, then falls back appropriately', async () => {
    const db = new DatabaseSync(':memory:')
    try {
      const adapter = createNodeSqliteAdapter(db)
      const ledger = createCreditsLedger(new SqlCreditsLedgerStore(adapter), {
        now: () => 10_000,
      })
      await ledger.init()

      await ledger.grant({
        grantId: 'welcome-grant-1',
        accountId: 'acct_free_user',
        amount: 5,
        source: 'bonus',
        planId: 'welcome',
        sourceRef: 'signup_1',
      })

      // Non-subscribed signed-in user (isPaidPlan: false) with 5 credits -> spends 3 credits
      const d1 = await resolvePlanAQuotaOrCredits({
        accountId: 'acct_free_user',
        isPaidPlan: false,
        action: 'ai_rewrite',
        cost: 3,
        ledger,
        operationId: 'plan-a-op-1',
      })
      expect(d1.mode).toBe('credits')
      expect(d1.allowed).toBe(true)
      if (d1.mode === 'credits' && d1.allowed) {
        expect(d1.cost).toBe(3)
        expect(d1.remaining).toBe(2)
        await d1.commit()
      }

      // Remaining 2 credits cannot cover cost=3 -> falls back to free_daily_quota when not exhausted
      const d2 = await resolvePlanAQuotaOrCredits({
        accountId: 'acct_free_user',
        isPaidPlan: false,
        action: 'ai_rewrite',
        cost: 3,
        ledger,
        operationId: 'plan-a-op-2',
      })
      expect(d2).toEqual({ mode: 'free_daily_quota', allowed: true })

      // When freeDailyQuotaExhausted: true and credits insufficient -> HTTP 402 denied
      const d3 = await resolvePlanAQuotaOrCredits({
        accountId: 'acct_free_user',
        isPaidPlan: false,
        action: 'ai_rewrite',
        cost: 3,
        ledger,
        operationId: 'plan-a-op-3',
        freeDailyQuotaExhausted: true,
      })
      expect(d3.mode).toBe('credits')
      expect(d3.allowed).toBe(false)
      if (d3.mode === 'credits' && !d3.allowed) {
        expect(d3.httpStatus).toBe(402)
        expect(d3.code).toBe('insufficient_credits')
      }
    } finally {
      db.close()
    }
  })
})

/* -------------------------------------------------------------------------- */
/* 4. adapters.ts                                                             */
/* -------------------------------------------------------------------------- */

describe('v062 audit fixes: adapters.ts transactional batch()', () => {
  it('createPostgresAdapter.batch runs inside BEGIN/COMMIT and triggers ROLLBACK on mid-batch failure', async () => {
    const queries: string[] = []
    let released = 0
    let failSecond = false

    const client: PostgresClientLike = {
      async query<T = Record<string, unknown>>(text: string) {
        queries.push(text)
        if (failSecond && text.includes('STEP_2')) {
          throw new Error('pg mid-batch failure')
        }
        return { rows: [] as T[], rowCount: 1 }
      },
      release() {
        released++
      },
    }
    const pool: PostgresPoolLike = {
      async query() {
        throw new Error('pool.query should not be used when pool.connect is available')
      },
      async connect() {
        return client
      },
    }

    const adapter = createPostgresAdapter(pool)
    const okRes = await adapter.batch!([
      { sql: 'INSERT INTO t VALUES (?, ?)', params: ['a', 1] },
      { sql: 'UPDATE t SET v = ? WHERE k = ?', params: [2, 'a'] },
    ])
    expect(okRes).toEqual([{ changes: 1 }, { changes: 1 }])
    expect(queries).toEqual([
      'BEGIN',
      'INSERT INTO t VALUES ($1, $2)',
      'UPDATE t SET v = $1 WHERE k = $2',
      'COMMIT',
    ])
    expect(released).toBe(1)

    queries.length = 0
    failSecond = true
    await expect(
      adapter.batch!([
        { sql: 'INSERT INTO t VALUES (?) -- STEP_1', params: ['x'] },
        { sql: 'UPDATE t SET v = ? -- STEP_2', params: [9] },
        { sql: 'UPDATE t SET v = ? -- STEP_3', params: [10] },
      ]),
    ).rejects.toThrow('pg mid-batch failure')
    expect(queries).toEqual([
      'BEGIN',
      'INSERT INTO t VALUES ($1) -- STEP_1',
      'UPDATE t SET v = $1 -- STEP_2',
      'ROLLBACK',
    ])
    expect(released).toBe(2)
  })

  it('createMysqlAdapter.batch runs inside BEGIN/COMMIT (or beginTransaction/commit) and triggers ROLLBACK on failure', async () => {
    const ops: string[] = []
    let released = 0
    let failSecond = false

    const conn: MysqlConnectionLike = {
      async beginTransaction() {
        ops.push('BEGIN')
      },
      async commit() {
        ops.push('COMMIT')
      },
      async rollback() {
        ops.push('ROLLBACK')
      },
      async execute(sql: string) {
        ops.push(sql)
        if (failSecond && sql.includes('STEP_2')) {
          throw new Error('mysql mid-batch failure')
        }
        return [{ affectedRows: 1 }, undefined]
      },
      release() {
        released++
      },
    }
    const pool: MysqlPoolLike = {
      async getConnection() {
        return conn
      },
    }

    const adapter = createMysqlAdapter(pool)
    const okRes = await adapter.batch!([
      { sql: 'INSERT INTO t VALUES (?)', params: [1] },
      { sql: 'UPDATE t SET c = ?', params: [2] },
    ])
    expect(okRes).toEqual([{ changes: 1 }, { changes: 1 }])
    expect(ops).toEqual(['BEGIN', 'INSERT INTO t VALUES (?)', 'UPDATE t SET c = ?', 'COMMIT'])
    expect(released).toBe(1)

    ops.length = 0
    failSecond = true
    await expect(
      adapter.batch!([
        { sql: 'INSERT INTO t VALUES (?) -- STEP_1', params: [1] },
        { sql: 'UPDATE t SET c = ? -- STEP_2', params: [2] },
        { sql: 'DELETE FROM t -- STEP_3' },
      ]),
    ).rejects.toThrow('mysql mid-batch failure')
    expect(ops).toEqual([
      'BEGIN',
      'INSERT INTO t VALUES (?) -- STEP_1',
      'UPDATE t SET c = ? -- STEP_2',
      'ROLLBACK',
    ])
    expect(released).toBe(2)
  })
})

/* -------------------------------------------------------------------------- */
/* 5. billing.ts & export-guard.ts                                            */
/* -------------------------------------------------------------------------- */

describe('v062 audit fixes: billing.ts & export-guard.ts', () => {
  it('verifyAndNormalizeBillingWebhook verifies and normalizes Polar and Creem webhooks and rejects tampered signatures', async () => {
    // Polar
    const polarSecret = 'whsec_polar_audit_001'
    const polarBody = JSON.stringify({
      type: 'order.paid',
      timestamp: '2026-12-27T12:00:00Z',
      data: {
        id: 'ord_polar_123',
        customer_id: 'cus_polar_1',
        subscription_id: 'sub_polar_1',
        total_amount: 2900,
        currency: 'USD',
        billing_reason: 'subscription_cycle',
        metadata: { benefit_key: 'pro_credits', period_key: '2026-12' },
      },
    })
    const polarTs = 1_766_836_800
    const polarSigned = await signPolarWebhookPayload(polarBody, polarSecret, {
      webhookId: 'msg_polar_001',
      timestampSec: polarTs,
    })

    const polarEvent = await verifyAndNormalizeBillingWebhook({
      provider: 'polar',
      projectId: 'proj-polar',
      env: 'production',
      rawBody: polarBody,
      headers: {
        'webhook-id': polarSigned.webhookId,
        'webhook-timestamp': polarSigned.webhookTimestamp,
        'webhook-signature': polarSigned.webhookSignature,
      },
      webhookSecret: polarSecret,
      nowSeconds: polarTs + 5,
    })
    expect(polarEvent).toMatchObject({
      provider: 'polar',
      canonical_type: 'invoice.paid',
      event_id: 'msg_polar_001',
      order_id: 'ord_polar_123',
      subscription_id: 'sub_polar_1',
      amount_cents: 2900,
      currency: 'usd',
      benefit_key: 'pro_credits',
      period_key: '2026-12',
    })

    await expect(
      verifyAndNormalizeBillingWebhook({
        provider: 'polar',
        projectId: 'proj-polar',
        env: 'production',
        rawBody: polarBody + ' ',
        headers: {
          'webhook-id': polarSigned.webhookId,
          'webhook-timestamp': polarSigned.webhookTimestamp,
          'webhook-signature': polarSigned.webhookSignature,
        },
        webhookSecret: polarSecret,
        nowSeconds: polarTs + 5,
      }),
    ).rejects.toMatchObject({ code: 'WEBHOOK_INVALID_SIGNATURE' })

    // Creem
    const creemSecret = 'whsec_creem_audit_001'
    const creemBody = JSON.stringify({
      id: 'evt_creem_456',
      eventType: 'checkout.completed',
      created_at: 1_766_836_800,
      object: {
        id: 'chk_creem_1',
        order: { id: 'ord_creem_1', amount: 4900, currency: 'EUR' },
        customer: { id: 'cus_creem_1' },
        subscription: { id: 'sub_creem_1' },
      },
    })
    const creemSig = await signCreemWebhookPayload(creemBody, creemSecret)

    const creemEvent = await verifyAndNormalizeBillingWebhook({
      provider: 'creem',
      projectId: 'proj-creem',
      env: 'sandbox',
      rawBody: creemBody,
      headers: { 'creem-signature': creemSig },
      webhookSecret: creemSecret,
      nowSeconds: 1_766_836_810,
    })
    expect(creemEvent).toMatchObject({
      provider: 'creem',
      canonical_type: 'checkout.completed',
      event_id: 'evt_creem_456',
      order_id: 'ord_creem_1',
      subscription_id: 'sub_creem_1',
      amount_cents: 4900,
      currency: 'eur',
    })

    await expect(
      verifyAndNormalizeBillingWebhook({
        provider: 'creem',
        projectId: 'proj-creem',
        env: 'sandbox',
        rawBody: creemBody,
        headers: { 'creem-signature': '00'.repeat(32) },
        webhookSecret: creemSecret,
      }),
    ).rejects.toMatchObject({ code: 'WEBHOOK_INVALID_SIGNATURE' })
  })

  it('BillingWebhookProcessor applies same-second distinct event_types without dropping orders while still blocking stale cancel->created', async () => {
    const processor = new BillingWebhookProcessor()
    const ts = '2026-12-27T12:00:00Z'

    const r1 = await processor.processEvent(
      {
        project_id: 'demo',
        env: 'production',
        provider: 'stripe',
        event_id: 'evt_same_sec_1',
        event_type: 'customer.subscription.updated',
        entity_id: 'sub_same_1',
        occurred_at: ts,
        payload: { status: 'active' },
      },
      () => ({ step: 'sub_updated' }),
    )
    expect(r1.status).toBe('applied')
    expect(r1.applied).toBe(true)

    const r2 = await processor.processEvent(
      {
        project_id: 'demo',
        env: 'production',
        provider: 'stripe',
        event_id: 'evt_same_sec_2',
        event_type: 'invoice.paid',
        entity_id: 'sub_same_1',
        occurred_at: ts,
        order_id: 'inv_1',
        benefit_key: 'monthly_credits',
        period_key: '2026-12',
        payload: { paid: true },
      },
      () => ({ step: 'invoice_paid' }),
    )
    expect(r2.status).toBe('applied')
    expect(r2.applied).toBe(true)
    expect(r2.benefitGranted).toBe(true)
    expect(processor.getEntityState('sub_same_1')).toEqual({ step: 'invoice_paid' })

    // Terminal cancellation followed by same-second initial activation IS still ignored as stale
    const cancelRes = await processor.processEvent(
      {
        project_id: 'demo',
        env: 'production',
        provider: 'stripe',
        event_id: 'evt_cancel_1',
        event_type: 'customer.subscription.deleted',
        entity_id: 'sub_same_2',
        occurred_at: ts,
        payload: { status: 'canceled' },
      },
      () => ({ status: 'canceled' }),
    )
    expect(cancelRes.status).toBe('applied')

    const staleCreated = await processor.processEvent(
      {
        project_id: 'demo',
        env: 'production',
        provider: 'stripe',
        event_id: 'evt_created_1',
        event_type: 'customer.subscription.created',
        entity_id: 'sub_same_2',
        occurred_at: ts,
        payload: { status: 'active' },
      },
      () => ({ status: 'active' }),
    )
    expect(staleCreated.status).toBe('stale_ignored')
    expect(processor.getEntityState('sub_same_2')).toEqual({ status: 'canceled' })
  })

  it('maskForPlan and applyTierExportCap recognize pro_monthly, pro_annual, and lifetime as paid tiers', () => {
    const items = Array.from({ length: 10 }, (_, idx) => ({ id: idx + 1, secret: `val-${idx + 1}` }))

    const freeMasked = maskForPlan(items, 'free', { freeLimit: 2 })
    expect(freeMasked.masked).toBe(true)
    expect(freeMasked.lockedCount).toBe(8)

    const freeCap = applyTierExportCap(items, { tier: 'free', freeMaxRows: 3 })
    expect(freeCap.truncated).toBe(true)
    expect(freeCap.exportedCount).toBe(3)

    for (const paidPlan of ['pro_monthly', 'pro_annual', 'lifetime'] as const) {
      const masked = maskForPlan(items, paidPlan, { freeLimit: 2 })
      expect(masked.masked).toBe(false)
      expect(masked.lockedCount).toBe(0)
      expect(masked.items).toHaveLength(10)

      const cap = applyTierExportCap(items, { tier: paidPlan, freeMaxRows: 3 })
      expect(cap.truncated).toBe(false)
      expect(cap.exportedCount).toBe(10)
      expect(cap.cap).toBeNull()
      expect(cap.upgradePrompt).toBeNull()
    }
  })
})

/* -------------------------------------------------------------------------- */
/* 6. billing-ui.ts                                                           */
/* -------------------------------------------------------------------------- */

describe('v062 audit fixes: billing-ui.ts', () => {
  interface FakeEl extends UiElement {
    tag: string
    attrs: Record<string, string>
    classes: Set<string>
    children: FakeEl[]
    listeners: Record<string, Array<(ev: unknown) => unknown>>
    click(): Promise<void>
  }

  function makeEl(
    init: {
      id?: string
      tag?: string
      text?: string
      hidden?: boolean
      dataset?: Record<string, string>
      children?: FakeEl[]
    } = {},
  ): FakeEl {
    const node: FakeEl = {
      tag: init.tag ?? 'div',
      textContent: init.text ?? '',
      disabled: false,
      hidden: init.hidden ?? false,
      value: '',
      dataset: { ...(init.dataset ?? {}) },
      attrs: init.id ? { id: init.id } : {},
      classes: new Set(),
      children: init.children ?? [],
      listeners: {},
      classList: {
        add: (c: string) => void node.classes.add(c),
        remove: (c: string) => void node.classes.delete(c),
      },
      setAttribute(n: string, v: string) {
        node.attrs[n] = v
      },
      removeAttribute(n: string) {
        delete node.attrs[n]
      },
      querySelector(sel: string) {
        return findAll([node], sel, false)[0] ?? null
      },
      addEventListener(type: string, fn: (ev: unknown) => unknown) {
        ;(node.listeners[type] ??= []).push(fn)
      },
      appendChild(child: UiElement) {
        node.children.push(child as FakeEl)
        return child
      },
      async click() {
        await Promise.all((node.listeners.click ?? []).map((fn) => fn({ preventDefault() {} })))
      },
    }
    return node
  }

  function matches(node: FakeEl, sel: string): boolean {
    const attr = /^\[([a-z-]+)(?:="([^"]*)")?\]$/.exec(sel)
    if (attr) {
      const key = attr[1]!
        .replace(/^data-/, '')
        .replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
      const val = attr[1]!.startsWith('data-') ? node.dataset?.[key] : node.attrs[attr[1]!]
      return val !== undefined && (attr[2] === undefined || val === attr[2])
    }
    return node.tag === sel
  }

  function findAll(roots: FakeEl[], sel: string, includeRoots = true): FakeEl[] {
    const out: FakeEl[] = []
    const walk = (n: FakeEl, isRoot: boolean) => {
      if ((!isRoot || includeRoots) && matches(n, sel)) out.push(n)
      for (const c of n.children) walk(c, false)
    }
    for (const r of roots) walk(r, true)
    return out
  }

  function makeBillingEnv() {
    const btn = makeEl({ tag: 'button', dataset: { checkoutPlan: 'pro_monthly' }, text: 'Upgrade' })
    const card = makeEl({
      dataset: { planCard: 'pro_monthly' },
      children: [makeEl({ tag: 'h2', text: 'Pro Monthly' }), btn],
    })
    const msg = makeEl({ id: 'billing-message', hidden: true })
    const nodes = [
      msg,
      makeEl({ id: 'billing-current-plan' }),
      makeEl({ id: 'billing-env-badge' }),
      makeEl({ id: 'billing-guest-prompt', hidden: true }),
      card,
    ]
    const assigned: string[] = []
    return {
      btn,
      msg,
      assigned,
      document: {
        getElementById: (id: string) => findAll(nodes, `[id="${id}"]`)[0] ?? null,
        querySelectorAll: (sel: string) => findAll(nodes, sel),
        createElement: (tag: string) => makeEl({ tag }),
        head: makeEl({ tag: 'head' }),
      },
      window: {
        location: {
          origin: 'https://site.example.com',
          search: '',
          assign: (u: string) => void assigned.push(u),
        },
      },
    }
  }

  it.each([
    ['stripe', { stripe: true }, 'https://checkout.stripe.com/c/pay/cs_test_123'],
    ['polar', { polar: true }, 'https://checkout.polar.sh/session/pol_123'],
    ['creem', { creem: true }, 'https://checkout.creem.io/pay/crm_123'],
  ] as const)(
    'mountBillingPage invokes /api/billing/checkout and redirects to trusted %s URL',
    async (_provider, statusFlags, checkoutUrl) => {
      const ui = makeBillingEnv()
      const calls: Array<{ url: string; body?: unknown }> = []
      const fetchFn: UiFetch = async (url, init) => {
        calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
        if (url === '/api/auth/status') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              authenticated: true,
              pro: false,
              environment: 'production',
              ...statusFlags,
              available_plans: [
                { id: 'pro_monthly', label: 'Pro Monthly', configured: true, mode: 'live' },
              ],
            }),
          }
        }
        if (url === '/api/billing/checkout') {
          return { ok: true, status: 200, json: async () => ({ url: checkoutUrl }) }
        }
        return { ok: false, status: 404, json: async () => ({}) }
      }

      await mountBillingPage({ document: ui.document, window: ui.window, fetch: fetchFn }).ready
      await ui.btn.click()

      expect(calls.some((c) => c.url === '/api/billing/checkout')).toBe(true)
      expect(ui.assigned).toEqual([checkoutUrl])
    },
  )

  it('rejects untrusted checkout hosts and formats zero-decimal currencies JPY/KRW without dividing by 100', () => {
    expect(isTrustedCheckoutHost('checkout.stripe.com')).toBe(true)
    expect(isTrustedCheckoutHost('polar.sh')).toBe(true)
    expect(isTrustedCheckoutHost('checkout.polar.sh')).toBe(true)
    expect(isTrustedCheckoutHost('creem.io')).toBe(true)
    expect(isTrustedCheckoutHost('checkout.creem.io')).toBe(true)
    expect(isTrustedCheckoutHost('evil-polar.sh')).toBe(false)
    expect(isTrustedCheckoutHost('evil.example.com')).toBe(false)

    expect(formatAmount(1500, 'JPY')).toBe('¥1,500')
    expect(formatAmount(12000, 'KRW')).toBe('₩12,000')
    expect(formatAmount(1999, 'USD')).toBe('$19.99')
  })
})

/* -------------------------------------------------------------------------- */
/* 7. commerce.ts                                                             */
/* -------------------------------------------------------------------------- */

describe('v062 audit fixes: commerce.ts', () => {
  it('rolls back webhook idempotency key and returns HTTP 500 when onPaymentConfirmed throws, allowing retry to succeed', async () => {
    const { db, DB } = createCommerceSqlite()
    try {
      const whSecret = 'whsec_stripe_rollback_001'
      let shouldThrow = true
      let confirmedCalls = 0

      const app = new MiniCommerceApp()
      registerCommerce(app, {
        provider: 'stripe',
        plans: [
          {
            id: 'pro_monthly',
            label: 'Pro Monthly',
            mode: 'subscription',
            interval: 'month',
            amountCents: 1900,
            stripePriceEnvKey: 'STRIPE_MONTHLY_PRICE_ID',
          },
        ],
        hooks: {
          onPaymentConfirmed: async () => {
            confirmedCalls++
            if (shouldThrow) {
              throw new Error('downstream credits grant failed')
            }
          },
        },
      })

      seedSession(db, 'acct_wh_1', 0)
      const env = {
        DB,
        ENVIRONMENT: 'sandbox',
        STRIPE_SECRET_KEY: 'sk_test_rollback_1',
        STRIPE_WEBHOOK_SECRET: whSecret,
        STRIPE_MONTHLY_PRICE_ID: 'price_monthly_19',
      }

      const rawBody = JSON.stringify({
        id: 'evt_stripe_rollback_1',
        type: 'checkout.session.completed',
        created: 1_766_836_800,
        data: {
          object: {
            id: 'cs_rollback_1',
            payment_status: 'paid',
            payment_intent: 'pi_rollback_1',
            amount_total: 1900,
            currency: 'usd',
            metadata: { account_id: 'acct_wh_1', plan: 'pro_monthly' },
          },
        },
      })
      const sig = await signStripeWebhookPayload(rawBody, whSecret)

      // 1st attempt: hook throws -> HTTP 500, idempotency row deleted, account NOT left pro
      const res1 = await app.request(
        'https://shop.example.com/api/billing/webhook',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'stripe-signature': sig },
          body: rawBody,
        },
        env,
      )
      expect(res1.status).toBe(500)
      expect(confirmedCalls).toBe(1)

      const idemRowAfterFail = db
        .prepare('SELECT event_id FROM stripe_webhook_events WHERE event_id = ?')
        .get('evt_stripe_rollback_1')
      expect(idemRowAfterFail).toBeUndefined()

      const acctAfterFail = db
        .prepare('SELECT pro FROM accounts WHERE id = ?')
        .get('acct_wh_1') as { pro: number }
      expect(acctAfterFail.pro).toBe(0)

      // 2nd attempt (retry after transient failure): succeeds cleanly
      shouldThrow = false
      const res2 = await app.request(
        'https://shop.example.com/api/billing/webhook',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'stripe-signature': sig },
          body: rawBody,
        },
        env,
      )
      expect(res2.status).toBe(200)
      expect(confirmedCalls).toBe(2)

      const acctAfterRetry = db
        .prepare('SELECT pro FROM accounts WHERE id = ?')
        .get('acct_wh_1') as { pro: number }
      expect(acctAfterRetry.pro).toBe(1)
    } finally {
      db.close()
    }
  })

  it('reuses the same account.id across Google OAuth and Email OTP for the same verified email', async () => {
    const { db, DB } = createCommerceSqlite()
    try {
      let capturedOtpCode = ''
      const app = new MiniCommerceApp()
      registerCommerce(app, {
        provider: 'sandbox',
        plans: [{ id: 'pro_monthly', label: 'Pro', mode: 'subscription', amountCents: 1000 }],
        emailAuth: {
          sendChallenge: async ({ code }) => {
            capturedOtpCode = code
          },
        },
      })

      const env = {
        DB,
        ENVIRONMENT: 'sandbox',
        GOOGLE_CLIENT_ID: 'gid_test_1',
        GOOGLE_CLIENT_SECRET: 'gsec_test_1',
      }

      // 1. Start Google OAuth to obtain state + verifier cookie
      const startRes = await app.request(
        'https://auth.example.com/api/auth/google',
        { method: 'GET' },
        env,
      )
      expect(startRes.status).toBe(302)
      const redirectUrl = new URL(startRes.headers.get('location')!)
      const state = redirectUrl.searchParams.get('state')!
      const oauthCookies = extractSetCookies(startRes).map(cookiePairFromSetCookie).join('; ')

      // Stub Google token + userinfo responses
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input)
          if (url === 'https://oauth2.googleapis.com/token') {
            return Response.json({ access_token: 'google_access_tok_1' })
          }
          if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
            return Response.json({
              sub: 'google_sub_unified_99',
              email_verified: true,
              email: 'Alice.Unified@Example.COM',
              name: 'Alice Unified',
            })
          }
          return new Response('Unexpected fetch', { status: 500 })
        }),
      )

      const cbRes = await app.request(
        `https://auth.example.com/api/auth/google/callback?code=g_code_1&state=${encodeURIComponent(state)}`,
        { method: 'GET', headers: { cookie: oauthCookies } },
        env,
      )
      expect(cbRes.status).toBe(302)
      const googleSessionCookie = extractSetCookies(cbRes)
        .map(cookiePairFromSetCookie)
        .find((c) => c.startsWith('mp='))!
      expect(googleSessionCookie).toBeTruthy()

      const googleMeRes = await app.request(
        'https://auth.example.com/api/account/me',
        { method: 'GET', headers: { cookie: googleSessionCookie } },
        env,
      )
      expect(googleMeRes.status).toBe(200)
      const googleMe = (await googleMeRes.json()) as { account: { id: string } }
      const googleAccountId = googleMe.account.id
      expect(googleAccountId).toBeTruthy()

      // 2. Now sign in with Email OTP using the same email (lowercase)
      const emailStartRes = await app.request(
        'https://auth.example.com/api/auth/email/start',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://auth.example.com',
          },
          body: JSON.stringify({ email: 'alice.unified@example.com' }),
        },
        env,
      )
      expect(emailStartRes.status).toBe(200)
      expect(capturedOtpCode).toMatch(/^\d{6}$/)

      const emailVerifyRes = await app.request(
        'https://auth.example.com/api/auth/email/verify',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://auth.example.com',
          },
          body: JSON.stringify({ email: 'alice.unified@example.com', code: capturedOtpCode }),
        },
        env,
      )
      expect(emailVerifyRes.status).toBe(200)
      const emailVerifyBody = (await emailVerifyRes.json()) as {
        ok: boolean
        account: { id: string; email: string }
      }
      expect(emailVerifyBody.ok).toBe(true)
      expect(emailVerifyBody.account.id).toBe(googleAccountId)
    } finally {
      db.close()
    }
  })

  it('allows OPTIONS on /api/billing/checkout and prevents extendAccountMe from overwriting core pro/account fields', async () => {
    const { db, DB } = createCommerceSqlite()
    try {
      const app = new MiniCommerceApp()
      registerCommerce(app, {
        provider: 'sandbox',
        plans: [{ id: 'pro_monthly', label: 'Pro', mode: 'subscription', amountCents: 1000 }],
        hooks: {
          extendAccountMe: () => ({
            pro: false,
            active_plan: null,
            account: { id: 'spoofed_id', pro: false },
            custom_tier_note: 'vip-metadata',
          }),
        },
      })

      const env = { DB, ENVIRONMENT: 'sandbox' }

      // OPTIONS /api/billing/checkout must NOT be blocked with 405
      const optRes = await app.request(
        'https://shop.example.com/api/billing/checkout',
        { method: 'OPTIONS' },
        env,
      )
      expect(optRes.status).toBe(204)
      expect(optRes.headers.get('allow')).toContain('OPTIONS')

      // GET /api/billing/checkout is still rejected with 405
      const getRes = await app.request(
        'https://shop.example.com/api/billing/checkout',
        { method: 'GET' },
        env,
      )
      expect(getRes.status).toBe(405)

      // handleAccountMe: core pro:true and account.id cannot be overwritten by extendAccountMe
      const cookie = seedSession(db, 'acct_pro_1', 1, 'pro@example.com')
      const meRes = await app.request(
        'https://shop.example.com/api/account/me',
        { method: 'GET', headers: { cookie } },
        env,
      )
      expect(meRes.status).toBe(200)
      const meBody = (await meRes.json()) as {
        pro: boolean
        account: { id: string; pro: boolean }
        custom_tier_note: string
      }
      expect(meBody.pro).toBe(true)
      expect(meBody.account.id).toBe('acct_pro_1')
      expect(meBody.account.pro).toBe(true)
      expect(meBody.custom_tier_note).toBe('vip-metadata')
    } finally {
      db.close()
    }
  })
})

/* -------------------------------------------------------------------------- */
/* 8. telemetry-lite.ts / ai.ts / tracking.ts / client.ts / analytics.ts      */
/* -------------------------------------------------------------------------- */

describe('v062 audit fixes: telemetry-lite / ai / tracking / client / analytics', () => {
  it('telemetry-lite.ts: forwardFirstPartyEvent preserves globalThis binding for strict workerd fetch', async () => {
    const calledUrls: string[] = []
    function strictWorkerdFetch(this: unknown, input: RequestInfo | URL): Promise<Response> {
      if (this !== globalThis) {
        throw new TypeError('Illegal invocation: fetch must be called with globalThis')
      }
      calledUrls.push(String(input))
      return Promise.resolve(Response.json({ accepted: 1 }))
    }
    vi.stubGlobal('fetch', strictWorkerdFetch)

    const env = {
      AISAAS_PROJECT_ID: 'proj-tel',
      AISAAS_DASHBOARD_URL: 'https://dash.example.com',
      AISAAS_DASHBOARD_TOKEN: 'tok_tel_1',
      ENVIRONMENT: 'sandbox',
    }
    const payload = { event_name: 'tool_used', visitor_id: 'v_human_1', path: '/' }

    // Default (using globalThis.fetch internally)
    const okDefault = await forwardFirstPartyEvent(env, undefined, payload)
    expect(okDefault).toBe(true)

    // Explicit fetchImpl: globalThis.fetch
    const okExplicit = await forwardFirstPartyEvent(env, undefined, payload, undefined, {
      fetchImpl: globalThis.fetch,
    })
    expect(okExplicit).toBe(true)
    expect(calledUrls).toHaveLength(2)
  })

  it('ai.ts: createDynamicAiRouter prioritizes env.ENVIRONMENT over AISAAS_ENV and TARGET_ENV', async () => {
    const requestedUrls: string[] = []
    const fetchMock: typeof fetch = async (input) => {
      requestedUrls.push(String(input))
      return Response.json({
        ok: true,
        project_id: 'proj-ai',
        env: 'sandbox',
        config: null,
        resolved: null,
      })
    }

    const defaultRoute: LogicalModelRoute = {
      primary: { provider: 'openai', model: 'gpt-4o-mini' },
      fallbacks: [],
    }
    const router = createDynamicAiRouter({
      projectId: 'proj-ai',
      dashboardUrl: 'https://dash.aisaas.test',
      dashboardToken: 'tok_ai_1',
      env: {
        ENVIRONMENT: 'sandbox',
        AISAAS_ENV: 'production',
        TARGET_ENV: 'local',
        OPENAI_API_KEY: 'sk-test-1',
      },
      defaultRoute,
      fetchImpl: fetchMock,
    })

    await router.resolveRoute()
    expect(requestedUrls).toEqual([
      'https://dash.aisaas.test/v1/projects/proj-ai/environments/sandbox/ai/routing',
    ])
  })

  it('tracking.ts: accepts .strict() event schema with system context fields, persists cleaned values, and rejects unknown non-system keys', async () => {
    const insertedRows: unknown[][] = []
    const db = {
      prepare() {
        const stmt = {
          values: [] as unknown[],
          bind(...v: unknown[]) {
            stmt.values = v
            return stmt
          },
          async run() {
            insertedRows.push(stmt.values)
          },
        }
        return stmt
      },
      async batch(stmts: Array<{ run(): Promise<unknown> }>) {
        for (const s of stmts) await s.run()
      },
    }

    const strictConfig: TrackingConfig = {
      projectId: 'strict-proj',
      events: {
        strict_click: {
          source: 'client',
          properties: z
            .object({
              cta: z.string().trim().min(1),
            })
            .strict(),
        },
      },
    }
    const env: TrackingEnvBindings = {
      ENVIRONMENT: 'sandbox',
      AISAAS_PROJECT_ID: 'strict-proj',
      DB: db,
    }

    // Valid .strict() payload + system context props (e.g. utm_source, referrer_host, utm_content)
    const okRes = await handleCollectEvents(
      new Request('https://site.example.com/e', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          event_id: 'evt_strict_ok',
          event_name: 'strict_click',
          visitor_id: 'v_human_strict',
          path: '/pricing',
          props: {
            cta: '  buy_now  ',
            utm_source: 'google',
            utm_content: 'hero_v2',
            device_class: 'desktop',
          },
        }),
      }),
      env,
      strictConfig,
    )
    expect(okRes.status).toBe(200)
    expect(insertedRows).toHaveLength(1)
    const storedPropsJson = insertedRows[0]!.find(
      (v) => typeof v === 'string' && v.includes('buy_now'),
    ) as string
    const storedProps = JSON.parse(storedPropsJson) as Record<string, unknown>
    expect(storedProps.cta).toBe('buy_now') // trimmed cleaned value from Zod schema
    expect(storedProps.utm_source).toBe('google')
    expect(storedProps.utm_content).toBe('hero_v2')
    expect(storedProps.device_class).toBe('desktop')

    // Unknown non-system key MUST still be rejected by .strict()
    const badRes = await handleCollectEvents(
      new Request('https://site.example.com/e', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          event_id: 'evt_strict_bad',
          event_name: 'strict_click',
          visitor_id: 'v_human_strict',
          path: '/pricing',
          props: {
            cta: 'buy_now',
            rogue_unknown_field: 'boom',
          },
        }),
      }),
      env,
      strictConfig,
    )
    expect(badRes.status).toBe(400)
  })

  it('client.ts: createActionClient preserves paywallMask masked/lockedCount fields on .strict() output schemas', async () => {
    const strictPaywallAction = defineAction({
      name: 'listLeads',
      summary: 'Returns leads with paywall masking',
      input: z.object({ query: z.string() }),
      output: z
        .object({
          items: z.array(z.object({ id: z.string() })),
        })
        .strict(),
      effect: 'read',
      auth: 'public',
      expose: { http: 'POST /api/leads' },
      async handler(ctx) {
        return ctx.done({ items: [] })
      },
    })

    const client = createActionClient({
      baseUrl: 'https://api.example.com',
      fetchImpl: async () =>
        Response.json({
          ok: true,
          terminal: 'done',
          data: {
            items: [{ id: 'lead_1' }],
            masked: true,
            lockedCount: 9,
            totalCount: 10,
            visibleCount: 1,
            plan: 'free',
          },
        }),
    })

    const res = await client.call(strictPaywallAction, { query: 'saas' })
    const data = res.data as Record<string, unknown>
    expect(data.items).toEqual([{ id: 'lead_1' }])
    expect(data.masked).toBe(true)
    expect(data.lockedCount).toBe(9)
    expect(data.totalCount).toBe(10)
    expect(data.visibleCount).toBe(1)
    expect(data.plan).toBe('free')
  })

  it('analytics.ts: does not misclassify Akamai + normal Safari UA (iCloud Private Relay) as bot, while still flagging Akamai+curl and AWS+Safari', () => {
    const safariUa =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'

    const akamaiSafari = classifyTrafficEvent({
      visitorId: 'v_safari_relay_1',
      userAgent: safariUa,
      cf: { country: 'US', asn: 20940, asOrganization: 'Akamai International B.V.' },
    })
    expect(akamaiSafari.traffic).toBe('human')
    expect(akamaiSafari.is_internal).toBe(false)

    // Akamai + bot/CLI UA is still classified as bot
    const akamaiCurl = classifyTrafficEvent({
      visitorId: 'v_akamai_curl_1',
      userAgent: 'curl/8.6.0',
      cf: { country: 'US', asn: 20940, asOrganization: 'Akamai International B.V.' },
    })
    expect(akamaiCurl.traffic).toBe('bot')

    // AWS + Safari UA is still classified as bot (only Akamai exemption applies)
    const awsSafari = classifyTrafficEvent({
      visitorId: 'v_aws_safari_1',
      userAgent: safariUa,
      cf: { country: 'US', asn: 16509, asOrganization: 'Amazon.com, Inc.' },
    })
    expect(awsSafari.traffic).toBe('bot')
  })
})
