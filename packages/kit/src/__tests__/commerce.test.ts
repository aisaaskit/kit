import { createHash, createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DashboardPaymentFact } from '../analytics.js'
import {
  buildDashboardPaymentFact,
  compareEventTimestamps,
  createCommerce,
  createD1AccountStore,
  deriveBillingIntervalInfo,
  escapeHtmlAttr,
  extractRefundAmountCents,
  extractWebhookPriceIds,
  getCurrencyMinorUnitExponent,
  ISO_CURRENCY_MINOR_UNITS,
  isPartialRefundWebhook,
  isSandboxRehearsalAllowed,
  isStaleSubscriptionTransition,
  isTrustedPaddleCheckoutUrl,
  isUnapprovedCheckoutDomainError,
  minorUnitsToMajor,
  minorUnitsToUsd,
  normalizeCurrencyCode,
  normalizeEventTimestamp,
  parseSanitizedPaddleError,
  redactPaddleSecrets,
  registerCommerce,
  resolvePaddleEnv,
  resolveRuntimeEnvironment,
  resolveSubscriptionStatus,
  resolveTargetEnv,
  safeHttpsCheckoutUrl,
  sanitizeNextPath,
  type CommerceAccountStore,
  type CommerceApp,
  type CommerceContext,
  type CommerceDb,
  type CommercePaymentEvent,
  type CommerceRefundEvent,
  type CommerceStatement,
  type CommerceSubscriptionEvent,
  type PlanDefinition,
} from '../commerce.js'

// ---------------------------------------------------------------------------
// Minimal test harness (Hono-compatible structural app + in-memory SQLite D1)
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
        method: req.method,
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

function createSqliteCommerceDb(): { db: DatabaseSync; DB: CommerceDb } {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE accounts(id TEXT PRIMARY KEY, pro INTEGER DEFAULT 0);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, account TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE paddle_orders(transaction_id TEXT PRIMARY KEY, account TEXT NOT NULL, price_id TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE paddle_events(event_id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL, event_type TEXT NOT NULL, occurred_at TEXT NOT NULL);
    CREATE TABLE account_profiles(
      account TEXT PRIMARY KEY,
      email TEXT,
      display_name TEXT,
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
    CREATE TABLE first_party_events(
      event_id TEXT PRIMARY KEY,
      event_name TEXT NOT NULL,
      visitor_id TEXT NOT NULL,
      path TEXT NOT NULL,
      is_internal INTEGER NOT NULL,
      traffic TEXT NOT NULL,
      props_json TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    );
  `)

  const DB: CommerceDb = {
    prepare(sql: string): CommerceStatement {
      const stmt = db.prepare(sql)
      const makeBound = (args: unknown[]): CommerceStatement => ({
        bind(...nextArgs: unknown[]) {
          return makeBound(nextArgs)
        },
        run: async () => stmt.run(...(args as never[])),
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

const DEFAULT_PLANS: readonly PlanDefinition[] = [
  {
    id: 'pro_monthly',
    label: 'Pro Monthly',
    labelEnvKey: 'PADDLE_MONTHLY_PLAN_LABEL',
    mode: 'subscription',
    interval: 'month',
    amountCents: 1900,
    priceEnvKeys: ['PADDLE_MONTHLY_PRICE_ID', 'PADDLE_PRICE_ID'],
    aliases: ['pro', 'monthly'],
  },
  {
    id: 'lifetime',
    label: 'Lifetime Pass',
    labelEnvKey: 'PADDLE_LIFETIME_PLAN_LABEL',
    mode: 'one_time',
    amountCents: 4900,
    priceEnvKey: 'PADDLE_LIFETIME_PRICE_ID',
    aliases: ['pass', 'one_time'],
  },
  {
    id: 'pack_200',
    label: '200 Credits Pack',
    mode: 'one_time',
    amountCents: 1500,
    priceEnvKey: 'PADDLE_PACK200_PRICE_ID',
    grantsPro: false,
    credits: 200,
    grants: { credits: 200, tier: 'credits' },
  },
]

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// 1. Pure helpers
// ---------------------------------------------------------------------------

describe('@aisaaskit/kit/commerce pure helpers', () => {
  it('sanitizes redirect next paths and rejects open redirects', () => {
    expect(sanitizeNextPath(undefined)).toBe('/account')
    expect(sanitizeNextPath('/billing?plan=lifetime')).toBe('/billing?plan=lifetime')
    expect(sanitizeNextPath('  /billing?plan=lifetime  ')).toBe('/billing?plan=lifetime')
    expect(sanitizeNextPath('/login-help')).toBe('/login-help')
    expect(sanitizeNextPath('//evil.example')).toBe('/account')
    expect(sanitizeNextPath('///evil.example')).toBe('/account')
    expect(sanitizeNextPath('https://evil.example')).toBe('/account')
    expect(sanitizeNextPath('/foo\\bar')).toBe('/account')
    expect(sanitizeNextPath('/\\evil.example')).toBe('/account')
    expect(sanitizeNextPath('/foo\r\nSet-Cookie: a=1')).toBe('/account')
    expect(sanitizeNextPath('/\t/evil.example')).toBe('/account')
    expect(sanitizeNextPath('\t//evil.example')).toBe('/account')
    expect(sanitizeNextPath('/foo\u0000bar')).toBe('/account')
    expect(sanitizeNextPath('/foo\u001fbar')).toBe('/account')
    expect(sanitizeNextPath('/foo\u007fbar')).toBe('/account')
    expect(sanitizeNextPath('/login')).toBe('/account')
    expect(sanitizeNextPath('/LOGIN')).toBe('/account')
    expect(sanitizeNextPath('/Login?next=%2Fbilling')).toBe('/account')
    expect(sanitizeNextPath('/LOGIN/')).toBe('/account')
    expect(sanitizeNextPath('/LOGIN#card')).toBe('/account')
    expect(sanitizeNextPath('/./login')).toBe('/account')
  })

  it('resolves Paddle env, target env, sandbox rehearsal gate, and HTML escaping', () => {
    expect(resolvePaddleEnv({ PADDLE_ENV: 'sandbox', ENVIRONMENT: 'production' })).toBe('sandbox')
    expect(resolvePaddleEnv({ PADDLE_ENV: ' SANDBOX ' })).toBe('sandbox')
    expect(resolvePaddleEnv({ PADDLE_ENV: 'live' })).toBe('production')
    expect(resolvePaddleEnv({ PADDLE_ENV: ' LIVE ' })).toBe('production')
    expect(resolvePaddleEnv({ PADDLE_ENV: 'production' })).toBe('production')
    expect(resolvePaddleEnv({ PADDLE_ENV: ' PRODUCTION ' })).toBe('production')
    expect(resolvePaddleEnv({ ENVIRONMENT: 'production' })).toBe('production')
    expect(resolvePaddleEnv({ ENVIRONMENT: 'local' })).toBe('sandbox')

    expect(resolveTargetEnv(' SANDBOX ')).toBe('sandbox')
    expect(resolveTargetEnv('local')).toBe('local')
    expect(resolveTargetEnv('production')).toBe('production')
    expect(resolveTargetEnv('unknown')).toBe('unknown')
    expect(resolveTargetEnv('staging')).toBe('unknown')
    expect(resolveTargetEnv('')).toBe('unknown')
    expect(resolveTargetEnv(undefined)).toBe('unknown')

    expect(isSandboxRehearsalAllowed({ ENVIRONMENT: 'production' })).toBe(false)
    expect(isSandboxRehearsalAllowed({ ENVIRONMENT: 'sandbox' })).toBe(true)
    expect(isSandboxRehearsalAllowed({ ENVIRONMENT: 'local' })).toBe(true)
    expect(isSandboxRehearsalAllowed({})).toBe(false)

    expect(escapeHtmlAttr('a&"b"<c>')).toBe('a&amp;&quot;b&quot;&lt;c&gt;')
  })

  it('validates safe HTTPS and trusted *.paddle.com checkout URLs', () => {
    expect(safeHttpsCheckoutUrl('https://checkout.paddle.com/pay/txn_1')).toBe(
      'https://checkout.paddle.com/pay/txn_1',
    )
    expect(safeHttpsCheckoutUrl('http://checkout.paddle.com/pay')).toBeNull()
    expect(safeHttpsCheckoutUrl('javascript:alert(1)')).toBeNull()

    expect(isTrustedPaddleCheckoutUrl('https://sandbox-checkout.paddle.com/pay/txn_1')).toBe(true)
    expect(isTrustedPaddleCheckoutUrl('https://paddle.com/checkout')).toBe(true)
    expect(isTrustedPaddleCheckoutUrl('https://evil-paddle.com/pay')).toBe(false)
    expect(isTrustedPaddleCheckoutUrl('https://paddle.com.evil.example/pay')).toBe(false)
  })

  it('enforces monotonic subscription state machine transitions', () => {
    const t1 = '2026-12-20T10:00:00.000Z'
    const t2 = '2026-12-20T10:01:00.000Z'
    expect(normalizeEventTimestamp('2026-12-20T10:00:00Z')).toBe(t1)
    expect(compareEventTimestamps(t2, t1)).toBeGreaterThan(0)
    expect(compareEventTimestamps(t1, t2)).toBeLessThan(0)

    // Older event is always stale
    expect(isStaleSubscriptionTransition('active', t2, 'canceled', t1)).toBe(true)
    // Strictly newer event is never stale
    expect(isStaleSubscriptionTransition('canceled', t1, 'active', t2)).toBe(false)
    // Equal-timestamp ties: terminal & restrictive win over active
    expect(isStaleSubscriptionTransition('canceled', t1, 'active', t1)).toBe(true)
    expect(isStaleSubscriptionTransition('canceled', t1, 'revoked', t1)).toBe(true)
    expect(isStaleSubscriptionTransition('revoked', t1, 'active', t1)).toBe(true)
    expect(isStaleSubscriptionTransition('past_due', t1, 'active', t1)).toBe(true)
    expect(isStaleSubscriptionTransition('active', t1, 'canceled', t1)).toBe(false)
    expect(isStaleSubscriptionTransition('active', t1, 'past_due', t1)).toBe(false)

    expect(resolveSubscriptionStatus('subscription.canceled', 'active')).toBe('canceled')
    expect(resolveSubscriptionStatus('subscription.trialing', 'active')).toBe('trialing')
    expect(resolveSubscriptionStatus('subscription.past_due', 'active')).toBe('past_due')
    expect(resolveSubscriptionStatus('subscription.paused', 'active')).toBe('paused')
    expect(resolveSubscriptionStatus('subscription.updated', 'ACTIVE')).toBe('active')
  })

  it('parses refund amounts and classifies partial vs full refunds accurately', () => {
    expect(
      extractWebhookPriceIds({
        id: 'txn_1',
        price_id: 'pri_a',
        items: [{ price: { id: 'pri_b' } }, { price_id: 'pri_a' }],
      }),
    ).toEqual(['pri_a', 'pri_b'])

    expect(extractRefundAmountCents({ id: 'adj_1', totals: { total: '500' } })).toBe(500)
    expect(
      extractRefundAmountCents({
        id: 'adj_2',
        items: [{ amount: '300' }, { totals: { total: 200 } }],
      }),
    ).toBe(500)

    // Chargeback is NEVER partial
    expect(isPartialRefundWebhook({ id: 'adj_cb', action: 'chargeback', type: 'partial', totals: { total: 500 } }, 1900)).toBe(false)
    // Explicit full
    expect(isPartialRefundWebhook({ id: 'adj_f', type: 'full', totals: { total: 500 } }, 1900)).toBe(false)
    // Explicit partial < order
    expect(isPartialRefundWebhook({ id: 'adj_p', type: 'partial', totals: { total: 500 } }, 1900)).toBe(true)
    // Explicit partial that covers entire order -> full refund
    expect(isPartialRefundWebhook({ id: 'adj_pfull', type: 'partial', totals: { total: 1900 } }, 1900)).toBe(false)
    // Implicit partial inferred from refund < order amount
    expect(isPartialRefundWebhook({ id: 'adj_imp', totals: { total: 950 } }, 1900)).toBe(true)
    // Item-level partial when order amount unknown
    expect(isPartialRefundWebhook({ id: 'adj_item', items: [{ type: 'partial', amount: 400 }] }, null)).toBe(true)
  })

  it('redacts Paddle secrets and detects unapproved sandbox checkout domains', () => {
    const secrets = ['pdl_sdbx_apikey_secret123456', 'pdl_ntfset_whsec_987654', 'test_token_abcdef1234']
    const raw = JSON.stringify({
      error: {
        code: 'transaction_checkout_url_domain_is_not_approved',
        type: 'request_error',
        detail: 'Bearer pdl_sdbx_apikey_secret123456 checkout.url domain is not approved for test_token_abcdef1234',
        errors: [{ field: 'checkout.url', message: 'domain is not approved' }],
      },
    })
    const parsed = parseSanitizedPaddleError(raw, secrets)
    expect(parsed.code).toBe('transaction_checkout_url_domain_is_not_approved')
    expect(parsed.type).toBe('request_error')
    expect(parsed.detail).not.toContain('pdl_sdbx_apikey_secret123456')
    expect(parsed.detail).not.toContain('test_token_abcdef1234')
    expect(parsed.detail).toContain('[REDACTED]')
    expect(isUnapprovedCheckoutDomainError(400, parsed)).toBe(true)
    expect(isUnapprovedCheckoutDomainError(500, parsed)).toBe(false)

    // HTML error pages are suppressed
    expect(parseSanitizedPaddleError('<!doctype html><html><body>502 Bad Gateway</body></html>', secrets)).toEqual({
      code: null,
      type: null,
      detail: null,
      fieldHints: null,
    })

    // Direct redaction covers pattern-matched secrets even if not listed
    const redacted = redactPaddleSecrets('Authorization: Bearer abc.def whsec_1234567890 sk_live_abcdef123', [])
    expect(redacted).not.toContain('abc.def')
    expect(redacted).not.toContain('whsec_1234567890')
    expect(redacted).not.toContain('sk_live_abcdef123')
  })
})

// ---------------------------------------------------------------------------
// 2. Plan catalog, resolveEnv, and custom hooks/plans
// ---------------------------------------------------------------------------

describe('@aisaaskit/kit/commerce plan catalog & resolveEnv', () => {
  it('supports priceEnvKey, priceEnvKeys fallback, labelEnvKey, and resolveEnv mapping', () => {
    const commerce = createCommerce({
      plans: DEFAULT_PLANS,
      resolveEnv: (raw) => {
        const r = (raw ?? {}) as Record<string, unknown>
        return {
          ...r,
          PADDLE_MONTHLY_PRICE_ID: r.CUSTOM_MONTHLY_PRICE ?? r.PADDLE_MONTHLY_PRICE_ID,
        }
      },
    })

    const resolvedViaCustom = commerce.resolvePlanPriceId(
      { CUSTOM_MONTHLY_PRICE: 'pri_custom_m', PADDLE_LIFETIME_PRICE_ID: 'pri_life' },
      'pro',
    )
    expect(resolvedViaCustom).toEqual({
      plan: 'pro_monthly',
      priceId: 'pri_custom_m',
      envVar: 'PADDLE_MONTHLY_PRICE_ID',
    })

    // Lifetime NEVER falls back to PADDLE_PRICE_ID
    const lifeMissing = commerce.resolvePlanPriceId({ PADDLE_PRICE_ID: 'pri_m_only' }, 'lifetime')
    expect(lifeMissing).toEqual({
      plan: 'lifetime',
      priceId: null,
      envVar: 'PADDLE_LIFETIME_PRICE_ID',
    })

    const plans = commerce.getAvailablePlans({
      ENVIRONMENT: 'sandbox',
      PADDLE_ENV: 'sandbox',
      PADDLE_API_KEY: 'api_key',
      PADDLE_WEBHOOK_SECRET: 'whsec_1',
      PADDLE_CLIENT_TOKEN: 'test_tok_123',
      CUSTOM_MONTHLY_PRICE: 'pri_m',
      PADDLE_MONTHLY_PLAN_LABEL: 'Archive Monthly ($29)',
    })
    expect(plans).toEqual([
      {
        id: 'pro_monthly',
        label: 'Archive Monthly ($29)',
        interval: 'month',
        amount_cents: 1900,
        configured: true,
        price_id_configured: true,
        mode: 'sandbox',
      },
      {
        id: 'lifetime',
        label: 'Lifetime Pass',
        interval: 'one_time',
        amount_cents: 4900,
        configured: false,
        price_id_configured: false,
        mode: 'unconfigured',
      },
      {
        id: 'pack_200',
        label: '200 Credits Pack',
        interval: 'one_time',
        amount_cents: 1500,
        configured: false,
        price_id_configured: false,
        mode: 'unconfigured',
        grants_pro: false,
        credits: 200,
        repeatable: true,
      },
    ])
  })
})

// ---------------------------------------------------------------------------
// 3. Route integration: OAuth, sandbox 403, Paddle fallback, webhooks & hooks
// ---------------------------------------------------------------------------

describe('@aisaaskit/kit/commerce routes & lifecycle hooks', () => {
  const origin = 'https://app.example.workers.dev'

  it('runs Google OAuth PKCE, fires onAccountCreated only once, and blocks sandbox endpoints in production with 403', async () => {
    const { db, DB } = createSqliteCommerceDb()
    try {
      const createdAccounts: string[] = []
      const payments: CommercePaymentEvent[] = []
      const refunds: CommerceRefundEvent[] = []
      const app = new MiniApp()
      registerCommerce(app, {
        plans: DEFAULT_PLANS,
        hooks: {
          onAccountCreated: (e) => {
            createdAccounts.push(e.accountId)
          },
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
        GOOGLE_CLIENT_ID: 'gid',
        GOOGLE_CLIENT_SECRET: 'gsec',
      }

      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url === 'https://oauth2.googleapis.com/token') {
            return Response.json({ access_token: 'gtok' })
          }
          if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
            return Response.json({
              sub: 'sub-1',
              email_verified: true,
              email: 'sam@example.com',
              name: 'Sam',
            })
          }
          throw new Error(`Unexpected fetch: ${url}`)
        }),
      )

      const doSignIn = async (next: string) => {
        const start = await app.request(`${origin}/api/auth/google?next=${encodeURIComponent(next)}`, {}, env)
        expect(start.status).toBe(302)
        const state = new URL(start.headers.get('location')!).searchParams.get('state')!
        return app.request(
          `${origin}/api/auth/google/callback?code=c1&state=${state}`,
          { headers: { cookie: extractCookies(start) } },
          env,
        )
      }

      const firstCb = await doSignIn('/dashboard')
      expect(firstCb.status).toBe(302)
      expect(firstCb.headers.get('location')).toBe('/dashboard')
      expect(createdAccounts).toHaveLength(1)

      // Returning sign-in does NOT re-fire onAccountCreated; open redirect sanitized to /account
      const secondCb = await doSignIn('//evil.example')
      expect(secondCb.headers.get('location')).toBe('/account')
      expect(createdAccounts).toHaveLength(1)

      const cookie = extractCookies(firstCb)

      // Sandbox activate & refund work in sandbox and fire hooks
      const actRes = await app.request(
        `${origin}/api/billing/sandbox-activate`,
        {
          method: 'POST',
          headers: { cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'lifetime' }),
        },
        env,
      )
      expect(actRes.status).toBe(200)
      expect((await actRes.json()) as { pro: boolean }).toMatchObject({ pro: true })
      expect(payments).toHaveLength(1)
      expect(payments[0]!.planId).toBe('lifetime')

      const refRes = await app.request(
        `${origin}/api/billing/sandbox-refund`,
        { method: 'POST', headers: { cookie } },
        env,
      )
      expect(refRes.status).toBe(200)
      expect(refunds).toHaveLength(1)
      expect(refunds[0]!.partial).toBe(false)

      // Production hard-blocks both sandbox rehearsal endpoints with HTTP 403
      const prodEnv = { ...env, ENVIRONMENT: 'production' }
      expect(
        (await app.request(`${origin}/api/billing/sandbox-activate`, { method: 'POST', headers: { cookie } }, prodEnv))
          .status,
      ).toBe(403)
      expect(
        (await app.request(`${origin}/api/billing/sandbox-refund`, { method: 'POST', headers: { cookie } }, prodEnv))
          .status,
      ).toBe(403)
    } finally {
      db.close()
    }
  })

  it('auto-retries sandbox checkout on unapproved domain, refuses retry in production, and redacts secrets', async () => {
    const { db, DB } = createSqliteCommerceDb()
    try {
      const app = new MiniApp()
      registerCommerce(app, { plans: DEFAULT_PLANS })
      const cookie = seedSession(db, 'acct_sbx', 0)

      const sandboxEnv = {
        DB,
        ENVIRONMENT: 'sandbox',
        PADDLE_ENV: 'sandbox',
        PADDLE_API_KEY: 'pdl_sdbx_apikey_supersecret123',
        PADDLE_WEBHOOK_SECRET: 'pdl_ntfset_whsec_supersecret',
        PADDLE_CLIENT_TOKEN: 'test_client_tok_123456',
        PADDLE_MONTHLY_PRICE_ID: 'pri_m_1',
      }

      const bodies: Array<Record<string, unknown>> = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, opts?: RequestInit) => {
          const parsed = JSON.parse(String(opts?.body ?? '{}')) as Record<string, unknown>
          bodies.push(parsed)
          if (bodies.length === 1) {
            return new Response(
              JSON.stringify({
                error: {
                  code: 'transaction_checkout_url_domain_is_not_approved',
                  type: 'request_error',
                  detail: 'checkout.url domain is not approved',
                },
              }),
              { status: 400, headers: { 'Content-Type': 'application/json' } },
            )
          }
          return Response.json({
            data: {
              id: 'txn_retry123',
              checkout: { url: 'https://sandbox-checkout.paddle.com/pay/txn_retry123' },
            },
          })
        }),
      )

      const res = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_monthly' }),
        },
        sandboxEnv,
      )
      expect(res.status).toBe(200)
      const json = (await res.json()) as Record<string, unknown>
      expect(bodies).toHaveLength(2)
      expect(bodies[0]!.checkout).toBeDefined()
      expect(bodies[1]!.checkout).toBeUndefined()
      expect(json.checkout_url_fallback).toBe(true)
      expect(json.fallback_reason).toBe('unapproved_sandbox_domain')
      expect(json.transaction_id).toBe('txn_retry123')

      // /api/billing/pay embeds trusted *.paddle.com checkout_url but drops untrusted ones
      const payRes = await app.request(String(json.url), { headers: { cookie } }, sandboxEnv)
      expect(payRes.status).toBe(200)
      const payHtml = await payRes.text()
      expect(payHtml).toContain('data-checkout-url-fallback="true"')
      expect(payHtml).toContain('data-checkout-url="https://sandbox-checkout.paddle.com/pay/txn_retry123"')

      const untrustedPay = await app.request(
        `${origin}/api/billing/pay?_ptxn=txn_retry123&fallback=1&checkout_url=${encodeURIComponent('https://evil.example/steal')}`,
        { headers: { cookie } },
        sandboxEnv,
      )
      expect(await untrustedPay.text()).not.toContain('evil.example')

      // Production does NOT auto-retry and redacts secrets in 502 payload
      const prodEnv = {
        DB,
        ENVIRONMENT: 'production',
        PADDLE_ENV: 'production',
        PADDLE_API_KEY: 'pdl_live_apikey_topsecret999',
        PADDLE_WEBHOOK_SECRET: 'pdl_ntfset_whsec_live999',
        PADDLE_CLIENT_TOKEN: 'live_client_tok_999999',
        PADDLE_MONTHLY_PRICE_ID: 'pri_live_m',
      }
      const prodFetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            error: {
              code: 'transaction_checkout_url_domain_is_not_approved',
              detail: 'Failed with Bearer pdl_live_apikey_topsecret999 on unapproved domain',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        )
      })
      vi.stubGlobal('fetch', prodFetch)

      const prodRes = await app.request(
        `${origin}/api/billing/checkout`,
        { method: 'POST', headers: { origin, cookie } },
        prodEnv,
      )
      expect(prodRes.status).toBe(502)
      expect(prodFetch).toHaveBeenCalledTimes(1)
      const prodErr = (await prodRes.json()) as Record<string, unknown>
      expect(prodErr.paddle_status).toBe(400)
      expect(prodErr.paddle_error_code).toBe('transaction_checkout_url_domain_is_not_approved')
      expect(JSON.stringify(prodErr)).not.toContain('pdl_live_apikey_topsecret999')
    } finally {
      db.close()
    }
  })

  it('handles credit packs (grantsPro: false), partial refund, tombstone vs late payment, and monotonic subscription ordering', async () => {
    const { db, DB } = createSqliteCommerceDb()
    try {
      const forwardedFacts: DashboardPaymentFact[] = []
      const payments: CommercePaymentEvent[] = []
      const refunds: CommerceRefundEvent[] = []
      const subEvents: CommerceSubscriptionEvent[] = []

      const app = new MiniApp()
      registerCommerce(app, {
        plans: DEFAULT_PLANS,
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
          onSubscriptionChanged: (e) => {
            subEvents.push(e)
          },
        },
      })

      const secret = 'whsec_test_secret_123'
      const env = {
        DB,
        ENVIRONMENT: 'sandbox',
        PADDLE_ENV: 'sandbox',
        PADDLE_API_KEY: 'api_key',
        PADDLE_WEBHOOK_SECRET: secret,
        PADDLE_CLIENT_TOKEN: 'test_tok_abc',
        PADDLE_MONTHLY_PRICE_ID: 'pri_monthly',
        PADDLE_LIFETIME_PRICE_ID: 'pri_lifetime',
        PADDLE_PACK200_PRICE_ID: 'pri_pack200',
      }

      const cookie = seedSession(db, 'acct_user', 0)
      const getPro = () => (db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_user') as { pro: number }).pro

      const sendWebhook = async (event_id: string, event_type: string, occurred_at: string, data: Record<string, unknown>) => {
        const body = JSON.stringify({ event_id, event_type, occurred_at, data })
        return app.request(
          `${origin}/api/billing/webhook`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Paddle-Signature': signPaddle(body, secret) },
            body,
          },
          env,
        )
      }

      // 1. Credit pack (grantsPro: false): fires onPaymentConfirmed with credits=200 & grants, does NOT set pro=1
      const packRes = await sendWebhook('evt_pack_1', 'transaction.completed', '2026-12-21T09:00:00.000Z', {
        id: 'txn_pack1',
        status: 'completed',
        currency_code: 'USD',
        custom_data: { user_id: 'acct_user', plan: 'pack_200' },
        details: { totals: { total: '1500' } },
        items: [{ price: { id: 'pri_pack200' } }],
      })
      expect(packRes.status).toBe(200)
      expect(getPro()).toBe(0)
      expect(payments).toHaveLength(1)
      expect(payments[0]!.plan?.credits).toBe(200)
      expect(payments[0]!.plan?.grants).toEqual({ credits: 200, tier: 'credits' })

      // 2. Lifetime purchase -> sets pro=1, then partial refund keeps pro=1 and marks partially_refunded
      expect(
        (
          await sendWebhook('evt_life_1', 'transaction.completed', '2026-12-21T10:00:00.000Z', {
            id: 'txn_life1',
            status: 'completed',
            currency_code: 'USD',
            custom_data: { user_id: 'acct_user', plan: 'lifetime' },
            details: { totals: { total: '4900' } },
            items: [{ price: { id: 'pri_lifetime' } }],
          })
        ).status,
      ).toBe(200)
      expect(getPro()).toBe(1)

      // Pro user can STILL buy a credit pack (grantsPro: false) without hitting 409 Already upgraded
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ data: { id: 'txn_pack2' } })),
      )
      const packCheckoutWhilePro = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pack_200' }),
        },
        env,
      )
      expect(packCheckoutWhilePro.status).toBe(200)

      // Partial refund ($10 of $49) -> keeps pro=1, records partially_refunded, fires onRefund(partial: true)
      const partialRes = await sendWebhook('evt_part_1', 'adjustment.updated', '2026-12-21T10:05:00.000Z', {
        id: 'adj_part1',
        transaction_id: 'txn_life1',
        status: 'approved',
        action: 'refund',
        type: 'partial',
        totals: { total: '1000' },
      })
      expect(partialRes.status).toBe(200)
      expect(await partialRes.json()).toEqual({ ok: true, partial_refund: true })
      expect(getPro()).toBe(1)
      expect(refunds[0]).toMatchObject({ partial: true, chargeback: false, amountCents: 1000 })
      expect(
        (db.prepare('SELECT status FROM billing_orders WHERE id=?').get('txn_life1') as { status: string }).status,
      ).toBe('partially_refunded')

      // 3. Full chargeback revokes pro=0, and late transaction.completed cannot resurrect revoked order
      const cbRes = await sendWebhook('evt_cb_1', 'adjustment.updated', '2026-12-21T10:10:00.000Z', {
        id: 'adj_cb1',
        transaction_id: 'txn_life1',
        status: 'approved',
        action: 'chargeback',
        totals: { total: '4900' },
      })
      expect(cbRes.status).toBe(200)
      expect(getPro()).toBe(0)
      expect(refunds[1]).toMatchObject({ partial: false, chargeback: true })

      await sendWebhook('evt_late_1', 'transaction.completed', '2026-12-21T10:11:00.000Z', {
        id: 'txn_life1',
        status: 'completed',
        items: [{ price: { id: 'pri_lifetime' } }],
      })
      expect(getPro()).toBe(0)

      // 4. Subscription lifecycle + stale out-of-order rejection + equal-timestamp terminal guard
      await sendWebhook('evt_sub_1', 'subscription.created', '2026-12-21T11:00:00.000Z', {
        id: 'sub_1',
        status: 'active',
        customer_id: 'ctm_1',
        custom_data: { user_id: 'acct_user' },
        items: [{ price: { id: 'pri_monthly' } }],
      })
      expect(getPro()).toBe(1)
      expect(subEvents.at(-1)).toMatchObject({ status: 'active', previousStatus: null })

      await sendWebhook('evt_sub_2', 'subscription.canceled', '2026-12-21T11:05:00.000Z', {
        id: 'sub_1',
        status: 'canceled',
        customer_id: 'ctm_1',
      })
      expect(getPro()).toBe(0)
      expect(subEvents.at(-1)).toMatchObject({ status: 'canceled', previousStatus: 'active' })

      // Older active event -> ignored as stale_event
      const staleRes = await sendWebhook('evt_sub_stale', 'subscription.activated', '2026-12-21T11:02:00.000Z', {
        id: 'sub_1',
        status: 'active',
        customer_id: 'ctm_1',
        items: [{ price: { id: 'pri_monthly' } }],
      })
      expect(await staleRes.json()).toEqual({ ok: true, ignored: true, reason: 'stale_event' })
      expect(getPro()).toBe(0)

      // Equal-timestamp active event cannot overwrite canceled
      const tieRes = await sendWebhook('evt_sub_tie', 'subscription.activated', '2026-12-21T11:05:00.000Z', {
        id: 'sub_1',
        status: 'active',
        customer_id: 'ctm_1',
        items: [{ price: { id: 'pri_monthly' } }],
      })
      expect(await tieRes.json()).toEqual({ ok: true, ignored: true, reason: 'stale_event' })
      expect(getPro()).toBe(0)

      // Payment facts forwarded for pack, lifetime, partial refund, and chargeback
      expect(forwardedFacts.map((f) => f.fact_type)).toEqual([
        'one_time_charge',
        'one_time_charge',
        'refund',
        'chargeback',
      ])
    } finally {
      db.close()
    }
  })

  it('supports custom accountStore and hooks.resolveActivePlan override', async () => {
    const { db, DB } = createSqliteCommerceDb()
    try {
      const baseStore = createD1AccountStore(DB)
      let profileReads = 0
      const customStore: CommerceAccountStore = {
        ...baseStore,
        async getProfile(accountId) {
          profileReads += 1
          return baseStore.getProfile(accountId)
        },
      }

      const app = new MiniApp()
      registerCommerce(app, {
        plans: DEFAULT_PLANS,
        accountStore: () => customStore,
        hooks: {
          resolveActivePlan: ({ computed }) => computed ?? 'enterprise_override',
        },
      })

      const cookie = seedSession(db, 'acct_custom', 1)
      const statusRes = await app.request(`${origin}/api/auth/status`, { headers: { cookie } }, { DB })
      expect(statusRes.status).toBe(200)
      const body = (await statusRes.json()) as { active_plan: string; account: { active_plan: string } }
      expect(body.active_plan).toBe('enterprise_override')
      expect(body.account.active_plan).toBe('enterprise_override')
      expect(profileReads).toBe(1)
    } finally {
      db.close()
    }
  })

  it('TK-d0f8149c5ad5: defaults OAuth display_name to empty string on NOT NULL tables and delegates profile + order writes through custom accountStore', async () => {
    // 1. Default D1 store with strict `display_name TEXT NOT NULL DEFAULT ''` when Google omits `name`
    const strictDb = new DatabaseSync(':memory:')
    strictDb.exec(`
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
    const makeDbAdapter = (sqlite: DatabaseSync): CommerceDb => ({
      prepare(sql: string): CommerceStatement {
        const stmt = sqlite.prepare(sql)
        const makeBound = (args: unknown[]): CommerceStatement => ({
          bind(...nextArgs: unknown[]) {
            return makeBound(nextArgs)
          },
          run: async () => stmt.run(...(args as never[])),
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
    })

    // 2. Custom schema DB with `account_id` PK and NO `account_profiles` / `billing_orders` tables
    const customSqlite = new DatabaseSync(':memory:')
    customSqlite.exec(`
      CREATE TABLE accounts(id TEXT PRIMARY KEY, pro INTEGER DEFAULT 0);
      CREATE TABLE sessions(id TEXT PRIMARY KEY, account TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE paddle_orders(transaction_id TEXT PRIMARY KEY, account TEXT NOT NULL, price_id TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE paddle_events(event_id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL, event_type TEXT NOT NULL, occurred_at TEXT NOT NULL);
      CREATE TABLE user_profiles_custom(
        account_id TEXT PRIMARY KEY,
        email TEXT,
        display_name TEXT NOT NULL DEFAULT '',
        company_name TEXT,
        avatar_url TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE order_ledger_custom(
        order_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        currency TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `)

    try {
      const strictDB = makeDbAdapter(strictDb)
      const strictApp = new MiniApp()
      let createdDisplayName: string | null = 'unset'
      registerCommerce(strictApp, {
        plans: DEFAULT_PLANS,
        hooks: {
          onAccountCreated: (e) => {
            createdDisplayName = e.displayName
          },
        },
      })
      const strictEnv = {
        DB: strictDB,
        ENVIRONMENT: 'sandbox',
        GOOGLE_CLIENT_ID: 'gid',
        GOOGLE_CLIENT_SECRET: 'gsec',
      }
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url === 'https://oauth2.googleapis.com/token') {
            return Response.json({ access_token: 'gtok-noname' })
          }
          if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
            return Response.json({
              sub: 'sub-no-name',
              email_verified: true,
              email: 'noname@example.com',
              // `name` intentionally omitted!
            })
          }
          throw new Error(`Unexpected fetch: ${url}`)
        }),
      )

      const startStrict = await strictApp.request(`${origin}/api/auth/google`, {}, strictEnv)
      const strictState = new URL(startStrict.headers.get('location')!).searchParams.get('state')!
      const cbStrict = await strictApp.request(
        `${origin}/api/auth/google/callback?code=c1&state=${strictState}`,
        { headers: { cookie: extractCookies(startStrict) } },
        strictEnv,
      )
      expect(cbStrict.status).toBe(302)
      expect(createdDisplayName).toBe('')
      const strictProfileRow = strictDb
        .prepare('SELECT email, display_name FROM account_profiles')
        .get() as { email: string; display_name: string }
      expect(strictProfileRow).toEqual({ email: 'noname@example.com', display_name: '' })

      // PATCH company_name alone when display_name is '' keeps display_name non-null
      const strictCookie = extractCookies(cbStrict)
      const patchRes = await strictApp.request(
        `${origin}/api/account/profile`,
        {
          method: 'PATCH',
          headers: { cookie: strictCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ company_name: 'NoName Co' }),
        },
        strictEnv,
      )
      expect(patchRes.status).toBe(200)
      expect(((await patchRes.json()) as { profile: { display_name: string } }).profile.display_name).toBe('')

      // Now test custom `accountStore` backed by `account_id` PK tables (zero `account_profiles` or `billing_orders` tables!)
      const customDB = makeDbAdapter(customSqlite)
      const secret = 'whsec_custom_store_123'
      const customCalls = {
        upsertOAuthProfile: 0,
        upsertBillingOrder: 0,
        updateBillingOrderStatus: 0,
      }
      const customStore: CommerceAccountStore = {
        async getSession(tokenHash, nowMs) {
          const row = customSqlite
            .prepare(
              'SELECT account, pro FROM sessions JOIN accounts ON accounts.id=sessions.account WHERE sessions.id=? AND sessions.expires>?',
            )
            .get(tokenHash, nowMs) as { account: string; pro: number } | undefined
          return row ?? null
        },
        async deleteSession(tokenHash) {
          customSqlite.prepare('DELETE FROM sessions WHERE id=?').run(tokenHash)
        },
        async hasAccount(accountId) {
          return Boolean(customSqlite.prepare('SELECT id FROM accounts WHERE id=?').get(accountId))
        },
        async setPro(accountId, pro) {
          customSqlite.prepare('UPDATE accounts SET pro=? WHERE id=?').run(pro ? 1 : 0, accountId)
        },
        async getProfile(accountId) {
          const row = customSqlite
            .prepare(
              'SELECT account_id AS account, email, display_name, company_name, avatar_url, created_at, updated_at FROM user_profiles_custom WHERE account_id=?',
            )
            .get(accountId) as
            | {
                account: string
                email: string | null
                display_name: string
                company_name: string | null
                avatar_url: string | null
                created_at: number
                updated_at: number
              }
            | undefined
          return row ?? null
        },
        async upsertProfile(accountId, { displayName, companyName, existing, nowMs }) {
          const safeName = displayName ?? ''
          customSqlite
            .prepare(
              `INSERT INTO user_profiles_custom (account_id, email, display_name, company_name, avatar_url, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(account_id) DO UPDATE SET
                 display_name = excluded.display_name,
                 company_name = excluded.company_name,
                 updated_at = excluded.updated_at`,
            )
            .run(
              accountId,
              existing?.email ?? null,
              safeName,
              companyName,
              existing?.avatar_url ?? null,
              existing?.created_at ?? nowMs,
              nowMs,
            )
          return (await this.getProfile(accountId))!
        },
        async upsertOAuthProfile({ accountId, email, displayName, avatarUrl, nowMs }) {
          customCalls.upsertOAuthProfile += 1
          customSqlite
            .prepare(
              `INSERT INTO user_profiles_custom (account_id, email, display_name, avatar_url, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(account_id) DO UPDATE SET
                 email = COALESCE(excluded.email, user_profiles_custom.email),
                 display_name = COALESCE(NULLIF(user_profiles_custom.display_name, ''), NULLIF(excluded.display_name, ''), user_profiles_custom.display_name, ''),
                 avatar_url = COALESCE(excluded.avatar_url, user_profiles_custom.avatar_url),
                 updated_at = excluded.updated_at`,
            )
            .run(accountId, email, displayName, avatarUrl, nowMs, nowMs)
        },
        async listOrders(accountId) {
          return customSqlite
            .prepare(
              'SELECT order_id AS id, account_id AS account, plan_id AS plan, provider, amount_cents, currency, status, created_at FROM order_ledger_custom WHERE account_id=? ORDER BY created_at DESC, rowid DESC',
            )
            .all(accountId) as Array<{
            id: string
            account: string
            plan: string
            provider: string
            amount_cents: number
            currency: string
            status: string
            created_at: number
          }>
        },
        async upsertBillingOrder({ id, accountId, plan, provider, amountCents, currency, status, createdAt }) {
          customCalls.upsertBillingOrder += 1
          customSqlite
            .prepare(
              `INSERT INTO order_ledger_custom (order_id, account_id, plan_id, provider, amount_cents, currency, status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(order_id) DO UPDATE SET
                 plan_id = excluded.plan_id,
                 provider = excluded.provider,
                 amount_cents = CASE WHEN excluded.amount_cents > 0 THEN excluded.amount_cents ELSE order_ledger_custom.amount_cents END,
                 currency = excluded.currency,
                 status = excluded.status`,
            )
            .run(id, accountId, plan, provider, amountCents, currency, status, createdAt)
        },
        async updateBillingOrderStatus({ id, status, fromStatus }) {
          customCalls.updateBillingOrderStatus += 1
          if (fromStatus) {
            customSqlite
              .prepare('UPDATE order_ledger_custom SET status=? WHERE order_id=? AND status=?')
              .run(status, id, fromStatus)
          } else {
            customSqlite.prepare('UPDATE order_ledger_custom SET status=? WHERE order_id=?').run(status, id)
          }
        },
        async getLatestSubscription() {
          return null
        },
      }

      const customApp = new MiniApp()
      registerCommerce(customApp, {
        plans: DEFAULT_PLANS,
        accountStore: customStore,
      })

      const customEnv = {
        DB: customDB,
        ENVIRONMENT: 'sandbox',
        GOOGLE_CLIENT_ID: 'gid',
        GOOGLE_CLIENT_SECRET: 'gsec',
        PADDLE_ENV: 'sandbox',
        PADDLE_API_KEY: 'pdl_sdbx_apikey_custom123',
        PADDLE_WEBHOOK_SECRET: secret,
        PADDLE_CLIENT_TOKEN: 'test_tok_custom',
        PADDLE_LIFETIME_PRICE_ID: 'pri_life_custom',
      }

      // Sign in via Google OAuth (no `name` in userinfo -> defaults to `''`)
      const startCustom = await customApp.request(`${origin}/api/auth/google`, {}, customEnv)
      const customState = new URL(startCustom.headers.get('location')!).searchParams.get('state')!
      const cbCustom = await customApp.request(
        `${origin}/api/auth/google/callback?code=c2&state=${customState}`,
        { headers: { cookie: extractCookies(startCustom) } },
        customEnv,
      )
      expect(cbCustom.status).toBe(302)
      expect(customCalls.upsertOAuthProfile).toBe(1)
      const customCookie = extractCookies(cbCustom)

      // Sandbox activate & refund go through customStore.upsertBillingOrder
      const sbxAct = await customApp.request(
        `${origin}/api/billing/sandbox-activate`,
        {
          method: 'POST',
          headers: { cookie: customCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_monthly' }),
        },
        customEnv,
      )
      expect(sbxAct.status).toBe(200)

      const sbxRef = await customApp.request(
        `${origin}/api/billing/sandbox-refund`,
        { method: 'POST', headers: { cookie: customCookie } },
        customEnv,
      )
      expect(sbxRef.status).toBe(200)
      expect(customCalls.upsertBillingOrder).toBe(2)

      // Checkout delegates pending order through customStore.upsertBillingOrder
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ data: { id: 'txn_customlife1' } })),
      )
      const chkRes = await customApp.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie: customCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'lifetime' }),
        },
        customEnv,
      )
      expect(chkRes.status).toBe(200)
      expect(customCalls.upsertBillingOrder).toBe(3)

      const accountId = (customSqlite.prepare('SELECT id FROM accounts').get() as { id: string }).id

      // Webhook paid -> updates custom order status to 'paid'
      const sendCustomWebhook = async (
        event_id: string,
        event_type: string,
        occurred_at: string,
        data: Record<string, unknown>,
      ) => {
        const body = JSON.stringify({ event_id, event_type, occurred_at, data })
        return customApp.request(
          `${origin}/api/billing/webhook`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Paddle-Signature': signPaddle(body, secret) },
            body,
          },
          customEnv,
        )
      }

      const paidWh = await sendCustomWebhook('evt_c_paid', 'transaction.completed', '2026-12-22T01:00:00.000Z', {
        id: 'txn_customlife1',
        status: 'completed',
        currency_code: 'USD',
        custom_data: { user_id: accountId, plan: 'lifetime' },
        details: { totals: { total: '4900' } },
        items: [{ price: { id: 'pri_life_custom' } }],
      })
      expect(paidWh.status).toBe(200)
      expect(customCalls.upsertBillingOrder).toBe(4)

      // Partial refund -> delegates through customStore.listOrders + customStore.updateBillingOrderStatus
      const partWh = await sendCustomWebhook('evt_c_part', 'adjustment.updated', '2026-12-22T01:05:00.000Z', {
        id: 'adj_c_1',
        transaction_id: 'txn_customlife1',
        status: 'approved',
        action: 'refund',
        type: 'partial',
        totals: { total: '1000' },
      })
      expect(partWh.status).toBe(200)
      expect(await partWh.json()).toEqual({ ok: true, partial_refund: true })
      expect(customCalls.updateBillingOrderStatus).toBe(1)

      // /api/account/me & /api/auth/status read from customStore without touching account_profiles/billing_orders
      const meRes = await customApp.request(
        `${origin}/api/account/me`,
        { headers: { cookie: customCookie } },
        customEnv,
      )
      expect(meRes.status).toBe(200)
      const meBody = (await meRes.json()) as {
        pro: boolean
        active_plan: string
        profile: { email: string; display_name: string }
        orders: Array<{ id: string; status: string; amount_cents: number }>
      }
      expect(meBody.pro).toBe(true)
      expect(meBody.active_plan).toBe('lifetime')
      expect(meBody.profile).toMatchObject({ email: 'noname@example.com', display_name: '' })
      expect(meBody.orders.find((o) => o.id === 'txn_customlife1')).toMatchObject({
        status: 'partially_refunded',
        amount_cents: 4900,
      })

      // Minimal custom store WITHOUT optional upsertOAuthProfile / upsertBillingOrder falls back to upsertProfile cleanly
      const minimalStore: CommerceAccountStore = {
        getSession: (h, n) => customStore.getSession(h, n),
        deleteSession: (h) => customStore.deleteSession(h),
        hasAccount: (id) => customStore.hasAccount(id),
        setPro: (id, p) => customStore.setPro(id, p),
        getProfile: (id) => customStore.getProfile(id),
        upsertProfile: (id, patch) => customStore.upsertProfile(id, patch),
        listOrders: (id) => customStore.listOrders(id),
        getLatestSubscription: (id) => customStore.getLatestSubscription(id),
      }
      const minimalApp = new MiniApp()
      registerCommerce(minimalApp, { plans: DEFAULT_PLANS, accountStore: minimalStore })
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'gtok-min' })
          if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
            return Response.json({ sub: 'sub-minimal', email_verified: true, email: 'min@example.com', name: 'Min' })
          }
          throw new Error(`Unexpected fetch: ${url}`)
        }),
      )
      const minStart = await minimalApp.request(`${origin}/api/auth/google`, {}, customEnv)
      const minState = new URL(minStart.headers.get('location')!).searchParams.get('state')!
      const minCb = await minimalApp.request(
        `${origin}/api/auth/google/callback?code=c3&state=${minState}`,
        { headers: { cookie: extractCookies(minStart) } },
        customEnv,
      )
      expect(minCb.status).toBe(302)
      const minCookie = extractCookies(minCb)
      const minAct = await minimalApp.request(
        `${origin}/api/billing/sandbox-activate`,
        { method: 'POST', headers: { cookie: minCookie } },
        customEnv,
      )
      expect(minAct.status).toBe(200)
    } finally {
      strictDb.close()
      customSqlite.close()
    }
  })

  it('returns HTTP 405 with Allow: POST for non-POST methods on /api/billing/checkout', async () => {
    const app = new MiniApp()
    registerCommerce(app, { plans: DEFAULT_PLANS })
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
      const res = await app.request(`${origin}/api/billing/checkout`, { method }, {})
      expect(res.status, `${method} /api/billing/checkout should return 405`).toBe(405)
      expect(res.headers.get('allow')).toBe('POST')
      if (method !== 'HEAD') {
        const body = (await res.json()) as { error?: string; allowed?: string[] }
        expect(body.error).toBe('method_not_allowed')
        expect(body.allowed).toEqual(['POST'])
      }
    }
  })

  it('blocks Lifetime & non-repeatable one-time Pro holders from double-billing into subscriptions with HTTP 409 ALREADY_SUBSCRIBED while preserving upgrades & credit packs', async () => {
    const { db, DB } = createSqliteCommerceDb()
    try {
      const plans: readonly PlanDefinition[] = [
        ...DEFAULT_PLANS,
        {
          id: 'pro_annual',
          label: 'Pro Annual',
          mode: 'subscription',
          interval: 'year',
          amountCents: 19000,
          priceEnvKey: 'PADDLE_ANNUAL_PRICE_ID',
          stripePriceEnvKey: 'STRIPE_ANNUAL_PRICE_ID',
          polarProductEnvKey: 'POLAR_ANNUAL_PRODUCT_ID',
          creemProductEnvKey: 'CREEM_ANNUAL_PRODUCT_ID',
        },
        {
          id: 'founder_pass',
          label: 'Founder Pass',
          mode: 'one_time',
          amountCents: 9900,
          priceEnvKey: 'PADDLE_FOUNDER_PRICE_ID',
        },
      ]
      const app = new MiniApp()
      registerCommerce(app, { plans })

      const paddleEnv = {
        DB,
        ENVIRONMENT: 'sandbox',
        PADDLE_ENV: 'sandbox',
        PADDLE_API_KEY: 'pdl_sdbx_key',
        PADDLE_WEBHOOK_SECRET: 'pdl_whsec_test',
        PADDLE_CLIENT_TOKEN: 'test_client_tok',
        PADDLE_MONTHLY_PRICE_ID: 'pri_monthly',
        PADDLE_ANNUAL_PRICE_ID: 'pri_annual',
        PADDLE_LIFETIME_PRICE_ID: 'pri_lifetime',
        PADDLE_FOUNDER_PRICE_ID: 'pri_founder',
        PADDLE_PACK200_PRICE_ID: 'pri_pack200',
      }
      const stripeEnv = {
        DB,
        ENVIRONMENT: 'sandbox',
        STRIPE_SECRET_KEY: 'sk_test_123',
        STRIPE_WEBHOOK_SECRET: 'whsec_test_123',
        STRIPE_PRICE_ID: 'price_monthly',
        STRIPE_ANNUAL_PRICE_ID: 'price_annual',
      }
      const polarEnv = {
        DB,
        ENVIRONMENT: 'sandbox',
        POLAR_ENV: 'sandbox',
        POLAR_ACCESS_TOKEN: 'polar_oat_sandbox_test',
        POLAR_WEBHOOK_SECRET: 'polar_whsec_test',
        POLAR_ANNUAL_PRODUCT_ID: 'prod_polar_annual',
      }
      const creemEnv = {
        DB,
        ENVIRONMENT: 'sandbox',
        CREEM_ENV: 'sandbox',
        CREEM_API_KEY: 'creem_test_key',
        CREEM_WEBHOOK_SECRET: 'creem_whsec_test',
        CREEM_ANNUAL_PRODUCT_ID: 'prod_creem_annual',
      }

      // 1. Lifetime holder via sandbox-activate
      const lifeCookie = seedSession(db, 'acct_lifetime_guard', 0)
      const actLife = await app.request(
        `${origin}/api/billing/sandbox-activate`,
        {
          method: 'POST',
          headers: { origin, cookie: lifeCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'lifetime' }),
        },
        paddleEnv,
      )
      expect(actLife.status).toBe(200)

      // Blocked on Paddle for pro_monthly, pro_annual, and duplicate lifetime
      for (const blockedPlan of ['pro_monthly', 'pro_annual', 'lifetime']) {
        const res = await app.request(
          `${origin}/api/billing/checkout`,
          {
            method: 'POST',
            headers: { origin, cookie: lifeCookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ plan: blockedPlan }),
          },
          paddleEnv,
        )
        expect(res.status, `lifetime -> ${blockedPlan} on Paddle must 409`).toBe(409)
        const body = (await res.json()) as { code?: string }
        expect(body.code).toBe('ALREADY_SUBSCRIBED')
      }

      // Blocked on Stripe, Polar, and Creem for pro_annual subscription as well
      for (const [provider, providerEnv] of [
        ['stripe', stripeEnv],
        ['polar', polarEnv],
        ['creem', creemEnv],
      ] as const) {
        const providerBlocked = await app.request(
          `${origin}/api/billing/checkout`,
          {
            method: 'POST',
            headers: { origin, cookie: lifeCookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider, plan: 'pro_annual' }),
          },
          providerEnv,
        )
        expect(providerBlocked.status, `lifetime -> pro_annual on ${provider} must 409`).toBe(409)
        expect(((await providerBlocked.json()) as { code?: string }).code).toBe(
          'ALREADY_SUBSCRIBED',
        )
      }

      // Credit pack (grantsPro: false) remains purchasable for Lifetime holders
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ data: { id: 'txn_lifepack1' } })),
      )
      const packRes = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie: lifeCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pack_200' }),
        },
        paddleEnv,
      )
      expect(packRes.status).toBe(200)

      // 2. Non-repeatable custom one-time Pro plan (`founder_pass`) also blocks subscription checkout
      const founderCookie = seedSession(db, 'acct_founder_guard', 0)
      const actFounder = await app.request(
        `${origin}/api/billing/sandbox-activate`,
        {
          method: 'POST',
          headers: { origin, cookie: founderCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'founder_pass' }),
        },
        paddleEnv,
      )
      expect(actFounder.status).toBe(200)
      const founderToMonthly = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie: founderCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_monthly' }),
        },
        paddleEnv,
      )
      expect(founderToMonthly.status).toBe(409)
      expect(((await founderToMonthly.json()) as { code?: string }).code).toBe('ALREADY_SUBSCRIBED')

      // 3. Monthly subscriber can STILL upgrade to pro_annual and lifetime, while duplicate pro_monthly returns 409
      const monthlyCookie = seedSession(db, 'acct_monthly_upgrade', 0)
      const actMonthly = await app.request(
        `${origin}/api/billing/sandbox-activate`,
        {
          method: 'POST',
          headers: { origin, cookie: monthlyCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_monthly' }),
        },
        paddleEnv,
      )
      expect(actMonthly.status).toBe(200)

      const dupMonthly = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie: monthlyCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_monthly' }),
        },
        paddleEnv,
      )
      expect(dupMonthly.status).toBe(409)

      for (const upgradePlan of ['pro_annual', 'lifetime']) {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () =>
            Response.json({ data: { id: `txn_upg${upgradePlan.replace(/_/g, '')}` } }),
          ),
        )
        const upgRes = await app.request(
          `${origin}/api/billing/checkout`,
          {
            method: 'POST',
            headers: { origin, cookie: monthlyCookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ plan: upgradePlan }),
          },
          paddleEnv,
        )
        expect(upgRes.status, `pro_monthly -> ${upgradePlan} must succeed`).toBe(200)
      }
    } finally {
      db.close()
    }
  })

  it('P0-04: preserves exact integer minor units across 0/2/3-decimal currencies, withholds *_usd for non-USD, derives explicit billing_interval_months, and handles one-time $149 + full refund', async () => {
    // 1. Unified ISO minor-unit exponent map (0-, 2-, 3-decimal & unknown precision)
    for (const c0 of [
      'JPY', 'KRW', 'VND', 'CLP', 'ISK', 'UGX', 'RWF', 'PYG',
      'XOF', 'XAF', 'XPF', 'BIF', 'DJF', 'GNF', 'KMF', 'MGA', 'VUV',
    ]) {
      expect(ISO_CURRENCY_MINOR_UNITS[c0], `${c0} must be 0-decimal`).toBe(0)
      expect(getCurrencyMinorUnitExponent(c0)).toBe(0)
    }
    for (const c3 of ['KWD', 'BHD', 'JOD', 'OMR', 'TND', 'IQD', 'LYD']) {
      expect(ISO_CURRENCY_MINOR_UNITS[c3], `${c3} must be 3-decimal`).toBe(3)
      expect(getCurrencyMinorUnitExponent(c3)).toBe(3)
    }
    for (const c2 of ['USD', 'EUR', 'GBP', 'CAD', 'AUD']) {
      expect(getCurrencyMinorUnitExponent(c2)).toBe(2)
    }
    expect(normalizeCurrencyCode(' usd ')).toBe('USD')
    expect(getCurrencyMinorUnitExponent('XYZ')).toBeNull()
    expect(getCurrencyMinorUnitExponent('')).toBeNull()
    expect(getCurrencyMinorUnitExponent(undefined)).toBeNull()

    // 2. Minor-unit major & USD conversion guardrails
    expect(minorUnitsToMajor(12000, 'USD')).toBe(120)
    expect(minorUnitsToMajor(12000, 'JPY')).toBe(12000)
    expect(minorUnitsToMajor(12000, 'KWD')).toBe(12)
    expect(minorUnitsToMajor(12000, 'XYZ')).toBeUndefined()

    expect(minorUnitsToUsd(12000, 'USD')).toBe(120)
    expect(minorUnitsToUsd(12000, 'JPY')).toBeUndefined()
    expect(minorUnitsToUsd(12000, 'KWD')).toBeUndefined()
    expect(minorUnitsToUsd(12000, 'EUR')).toBeUndefined()
    expect(minorUnitsToUsd(12000, undefined)).toBeUndefined()
    expect(
      minorUnitsToUsd(12000, 'JPY', {
        rateToUsd: 0.0065,
        source: 'ecb',
        asOf: '2026-12-27T00:00:00Z',
      }),
    ).toBe(78)
    expect(
      minorUnitsToUsd(12000, 'KWD', {
        rateToUsd: 3.25,
        source: 'ecb',
        asOf: '2026-12-27T00:00:00Z',
      }),
    ).toBe(39)

    // 3. Explicit multi-month interval derivation
    expect(
      deriveBillingIntervalInfo({
        isSubscription: true,
        billingCycle: { interval: 'month', frequency: 3 },
      }),
    ).toEqual({ plan_mode: 'subscription', billing_interval: 'month', billing_interval_months: 3 })
    expect(
      deriveBillingIntervalInfo({
        isSubscription: true,
        billingCycle: { interval: 'month', frequency: 6 },
      }),
    ).toEqual({ plan_mode: 'subscription', billing_interval: 'month', billing_interval_months: 6 })
    expect(
      deriveBillingIntervalInfo({
        isSubscription: true,
        periodStartsAt: '2026-01-01T00:00:00Z',
        periodEndsAt: '2027-01-01T00:00:00Z',
      }),
    ).toEqual({ plan_mode: 'subscription', billing_interval: 'year', billing_interval_months: 12 })
    expect(
      deriveBillingIntervalInfo({ isSubscription: false }),
    ).toEqual({ plan_mode: 'one_time', billing_interval: 'one_time', billing_interval_months: null })

    // 4. End-to-end Paddle webhooks for USD annual ($120), JPY 12,000, KWD 12,000, EUR 12,000,
    //    missing currency, unknown currency, multi-month, and one-time $149 + full refund
    const { db, DB } = createSqliteCommerceDb()
    try {
      const forwardedFacts: DashboardPaymentFact[] = []
      const plans: readonly PlanDefinition[] = [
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
          amountCents: 12000,
          priceEnvKey: 'PADDLE_ANNUAL_PRICE_ID',
        },
        {
          id: 'pro_quarterly',
          label: 'Pro Quarterly',
          mode: 'subscription',
          billingIntervalMonths: 3,
          amountCents: 4500,
          priceEnvKey: 'PADDLE_QUARTERLY_PRICE_ID',
        },
        {
          id: 'lifetime',
          label: 'Lifetime Pass',
          mode: 'one_time',
          amountCents: 14900,
          priceEnvKey: 'PADDLE_LIFETIME_PRICE_ID',
        },
      ]
      const app = new MiniApp()
      registerCommerce(app, {
        plans,
        paymentFactForwarder: () => ({
          forwardInBackground: (_ctx, facts) => {
            forwardedFacts.push(...facts)
          },
        }),
      })

      seedSession(db, 'acct_p004', 0)
      const secret = 'whsec_p004_currency_test'
      const env = {
        DB,
        ENVIRONMENT: 'sandbox',
        PADDLE_ENV: 'sandbox',
        PADDLE_API_KEY: 'pdl_sdbx_key',
        PADDLE_WEBHOOK_SECRET: secret,
        PADDLE_CLIENT_TOKEN: 'test_tok_p004',
        PADDLE_MONTHLY_PRICE_ID: 'pri_monthly',
        PADDLE_ANNUAL_PRICE_ID: 'pri_annual',
        PADDLE_QUARTERLY_PRICE_ID: 'pri_quarterly',
        PADDLE_LIFETIME_PRICE_ID: 'pri_lifetime',
      }

      const sendWh = async (
        event_id: string,
        event_type: string,
        occurred_at: string,
        data: Record<string, unknown>,
      ) => {
        const body = JSON.stringify({ event_id, event_type, occurred_at, data })
        return app.request(
          `${origin}/api/billing/webhook`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Paddle-Signature': signPaddle(body, secret) },
            body,
          },
          env,
        )
      }

      // Case A: USD $120 annual subscription (ONLY payment fact, no subscription snapshot; derived from billing_period)
      expect(
        (
          await sendWh('evt_p004_usd_ann', 'transaction.completed', '2026-12-27T01:00:00.000Z', {
            id: 'txn_p004_usd_ann',
            subscription_id: 'sub_p004_ann',
            status: 'completed',
            currency_code: 'usd',
            billing_period: { starts_at: '2026-12-27T01:00:00.000Z', ends_at: '2027-12-27T01:00:00.000Z' },
            custom_data: { user_id: 'acct_p004' },
            details: { totals: { total: '12000', fee: '400' } },
            items: [{ price: { id: 'pri_monthly' } }], // even if price mapped to monthly, 1-year billing_period yields 12 months!
          })
        ).status,
      ).toBe(200)
      const usdAnnFact = forwardedFacts.find((f) => f.event_id === 'evt_p004_usd_ann')!
      expect(usdAnnFact).toMatchObject({
        currency: 'USD',
        currency_minor_unit_exponent: 2,
        gross_minor: 12000,
        fee_minor: 400,
        gross_usd: 120,
        fee_usd: 4,
        plan_mode: 'subscription',
        billing_interval: 'year',
        billing_interval_months: 12,
        period_months: 12,
      })

      // Case B: Quarterly 3-month subscription
      expect(
        (
          await sendWh('evt_p004_qtr', 'transaction.completed', '2026-12-27T01:01:00.000Z', {
            id: 'txn_p004_qtr',
            subscription_id: 'sub_p004_qtr',
            status: 'completed',
            currency_code: 'USD',
            custom_data: { user_id: 'acct_p004', plan: 'pro_quarterly' },
            details: { totals: { total: '4500' } },
            items: [{ price: { id: 'pri_quarterly', billing_cycle: { interval: 'month', frequency: 3 } } }],
          })
        ).status,
      ).toBe(200)
      expect(forwardedFacts.find((f) => f.event_id === 'evt_p004_qtr')).toMatchObject({
        gross_minor: 4500,
        gross_usd: 45,
        plan_mode: 'subscription',
        billing_interval: 'month',
        billing_interval_months: 3,
        period_months: 3,
      })

      // Case C: JPY 12,000 (0-decimal) -> gross_minor: 12000 (NOT 120!), NO gross_usd / fee_usd!
      expect(
        (
          await sendWh('evt_p004_jpy', 'transaction.completed', '2026-12-27T01:02:00.000Z', {
            id: 'txn_p004_jpy',
            status: 'completed',
            currency_code: 'JPY',
            custom_data: { user_id: 'acct_p004', plan: 'lifetime' },
            details: { totals: { total: '12000', fee: '500' } },
            items: [{ price: { id: 'pri_lifetime' } }],
          })
        ).status,
      ).toBe(200)
      const jpyFact = forwardedFacts.find((f) => f.event_id === 'evt_p004_jpy')!
      expect(jpyFact).toMatchObject({
        currency: 'JPY',
        currency_minor_unit_exponent: 0,
        gross_minor: 12000,
        fee_minor: 500,
        plan_mode: 'one_time',
        billing_interval: 'one_time',
      })
      expect(jpyFact.gross_usd).toBeUndefined()
      expect(jpyFact.fee_usd).toBeUndefined()
      expect(jpyFact.billing_interval_months).toBeUndefined()
      expect(jpyFact.period_months).toBeUndefined()
      expect(
        (db.prepare('SELECT amount_cents, currency FROM billing_orders WHERE id=?').get('txn_p004_jpy') as {
          amount_cents: number
          currency: string
        }),
      ).toEqual({ amount_cents: 12000, currency: 'JPY' })

      // Case D: KWD 12,000 (3-decimal) -> gross_minor: 12000 (NOT 120,000!), NO gross_usd / fee_usd!
      expect(
        (
          await sendWh('evt_p004_kwd', 'transaction.completed', '2026-12-27T01:03:00.000Z', {
            id: 'txn_p004_kwd',
            status: 'completed',
            currency_code: 'KWD',
            custom_data: { user_id: 'acct_p004', plan: 'lifetime' },
            details: { totals: { total: '12000', fee: '300' } },
            items: [{ price: { id: 'pri_lifetime' } }],
          })
        ).status,
      ).toBe(200)
      const kwdFact = forwardedFacts.find((f) => f.event_id === 'evt_p004_kwd')!
      expect(kwdFact).toMatchObject({
        currency: 'KWD',
        currency_minor_unit_exponent: 3,
        gross_minor: 12000,
        fee_minor: 300,
        plan_mode: 'one_time',
      })
      expect(kwdFact.gross_usd).toBeUndefined()
      expect(kwdFact.fee_usd).toBeUndefined()

      // Case E: Unknown currency precision & missing currency
      expect(
        (
          await sendWh('evt_p004_xyz', 'transaction.completed', '2026-12-27T01:04:00.000Z', {
            id: 'txn_p004_xyz',
            status: 'completed',
            currency_code: 'XYZ',
            custom_data: { user_id: 'acct_p004', plan: 'lifetime' },
            details: { totals: { total: '12000' } },
            items: [{ price: { id: 'pri_lifetime' } }],
          })
        ).status,
      ).toBe(200)
      const xyzFact = forwardedFacts.find((f) => f.event_id === 'evt_p004_xyz')!
      expect(xyzFact.gross_minor).toBe(12000)
      expect(xyzFact.currency).toBe('XYZ')
      expect(xyzFact.currency_minor_unit_exponent).toBeNull()
      expect(xyzFact.gross_usd).toBeUndefined()
      expect(xyzFact.diagnostics).toContain('unknown_currency_precision:XYZ')

      expect(
        (
          await sendWh('evt_p004_nocur', 'transaction.completed', '2026-12-27T01:05:00.000Z', {
            id: 'txn_p004_nocur',
            status: 'completed',
            custom_data: { user_id: 'acct_p004', plan: 'lifetime' },
            details: { totals: { total: '5000' } },
            items: [{ price: { id: 'pri_lifetime' } }],
          })
        ).status,
      ).toBe(200)
      const noCurFact = forwardedFacts.find((f) => f.event_id === 'evt_p004_nocur')!
      expect(noCurFact.gross_minor).toBe(5000)
      expect(noCurFact.currency).toBeUndefined()
      expect(noCurFact.gross_usd).toBeUndefined()
      expect(noCurFact.diagnostics).toContain('missing_currency')

      // Case F: One-time $149 + full refund (gross_minor=14900, refund_minor=14900, fee_minor separate, plan_mode='one_time', MRR delta 0)
      expect(
        (
          await sendWh('evt_p004_ot_pay', 'transaction.completed', '2026-12-27T02:00:00.000Z', {
            id: 'txn_p004_ot149',
            status: 'completed',
            currency_code: 'USD',
            custom_data: { user_id: 'acct_p004', plan: 'lifetime' },
            details: { totals: { total: '14900', fee: '482' } },
            items: [{ price: { id: 'pri_lifetime' } }],
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await sendWh('evt_p004_ot_ref', 'adjustment.updated', '2026-12-27T02:10:00.000Z', {
            id: 'adj_p004_ot149',
            transaction_id: 'txn_p004_ot149',
            status: 'approved',
            action: 'refund',
            type: 'full',
            totals: { total: '14900', fee: '0' },
          })
        ).status,
      ).toBe(200)

      const otPayFact = forwardedFacts.find((f) => f.event_id === 'evt_p004_ot_pay')!
      const otRefFact = forwardedFacts.find((f) => f.event_id === 'evt_p004_ot_ref')!
      expect(otPayFact).toMatchObject({
        fact_type: 'one_time_charge',
        plan_mode: 'one_time',
        billing_interval: 'one_time',
        gross_minor: 14900,
        gross_usd: 149,
        fee_minor: 482,
        fee_usd: 4.82,
        currency: 'USD',
        status: 'paid',
      })
      expect(otPayFact.billing_interval_months).toBeUndefined()
      expect(otRefFact).toMatchObject({
        fact_type: 'refund',
        plan_mode: 'one_time',
        billing_interval: 'one_time',
        refund_minor: 14900,
        refund_usd: 149,
        fee_minor: 0,
        fee_usd: 0,
        currency: 'USD', // recovered from original order even though adjustment omitted currency_code!
        status: 'refunded',
      })
      expect(otRefFact.billing_interval_months).toBeUndefined()
      expect((otPayFact.gross_minor ?? 0) - (otRefFact.refund_minor ?? 0)).toBe(0)

      // Direct helper also supports verified FX conversion cleanly
      const fxFact = buildDashboardPaymentFact({
        provider: 'stripe',
        event_id: 'evt_eur_fx',
        actor_key: 'user:acct_p004',
        fact_type: 'subscription_charge',
        billing_interval: 'year',
        gross_minor: 12000,
        currency: 'EUR',
        fx: { rateToUsd: 1.1, source: 'ecb', asOf: '2026-12-27T00:00:00Z' },
        occurred_at: '2026-12-27T02:20:00.000Z',
      })
      expect(fxFact).toMatchObject({
        currency: 'EUR',
        gross_minor: 12000,
        gross_usd: 132,
        fx_rate_to_usd: 1.1,
        fx_source: 'ecb',
        billing_interval_months: 12,
        period_months: 12,
      })
    } finally {
      db.close()
    }
  })

  it('P0-06: unifies validated environment resolution and guarantees 0 formal writes for unknown/local/conflicting envs across two mock endpoints', async () => {
    // 1. Matrix of resolveRuntimeEnvironment across missing, empty, local, sandbox, production, staging, and conflicts
    expect(resolveRuntimeEnvironment({})).toMatchObject({
      appEnv: 'unknown',
      targetEnv: null,
      providerEnv: 'sandbox',
      remoteForwardingEnabled: false,
      localSimulationAllowed: false,
      hasConflict: false,
    })
    expect(resolveRuntimeEnvironment({ ENVIRONMENT: '' })).toMatchObject({
      appEnv: 'unknown',
      targetEnv: null,
      remoteForwardingEnabled: false,
    })
    expect(resolveRuntimeEnvironment({ ENVIRONMENT: 'staging' })).toMatchObject({
      appEnv: 'unknown',
      targetEnv: null,
      providerEnv: 'sandbox',
      remoteForwardingEnabled: false,
      localSimulationAllowed: false,
    })
    expect(resolveRuntimeEnvironment({ ENVIRONMENT: 'staging' }).diagnostics[0]).toContain(
      'unrecognized_environment:staging',
    )
    expect(resolveRuntimeEnvironment({ ENVIRONMENT: 'local' })).toMatchObject({
      appEnv: 'local',
      targetEnv: 'local',
      providerEnv: 'sandbox',
      remoteForwardingEnabled: false,
      localSimulationAllowed: true,
      hasConflict: false,
    })
    expect(resolveRuntimeEnvironment({ ENVIRONMENT: 'sandbox', PADDLE_ENV: 'sandbox' })).toMatchObject({
      appEnv: 'sandbox',
      targetEnv: 'sandbox',
      providerEnv: 'sandbox',
      remoteForwardingEnabled: true,
      localSimulationAllowed: true,
      hasConflict: false,
    })
    expect(resolveRuntimeEnvironment({ ENVIRONMENT: 'production', PADDLE_ENV: 'production' })).toMatchObject({
      appEnv: 'production',
      targetEnv: 'production',
      providerEnv: 'production',
      remoteForwardingEnabled: true,
      localSimulationAllowed: false,
      hasConflict: false,
    })

    // Conflict: production site + sandbox payment provider
    const prodSandboxConflict = resolveRuntimeEnvironment({
      ENVIRONMENT: 'production',
      PADDLE_ENV: 'sandbox',
    })
    expect(prodSandboxConflict).toMatchObject({
      appEnv: 'production',
      targetEnv: null,
      providerEnv: 'sandbox',
      remoteForwardingEnabled: false,
      hasConflict: true,
    })
    expect(prodSandboxConflict.diagnostics[0]).toContain('provider_env_conflict')

    // Conflict: sandbox site + production payment provider
    const sbxProdConflict = resolveRuntimeEnvironment({
      ENVIRONMENT: 'sandbox',
      PADDLE_ENV: 'production',
    })
    expect(sbxProdConflict).toMatchObject({
      appEnv: 'sandbox',
      targetEnv: null,
      providerEnv: 'production',
      remoteForwardingEnabled: false,
      hasConflict: true,
    })

    // 2. End-to-end two-endpoint routing test (mock sandbox endpoint + mock production endpoint)
    const { db, DB } = createSqliteCommerceDb()
    try {
      const secret = 'whsec_p006_routing'
      const app = new MiniApp()
      registerCommerce(app, {
        plans: DEFAULT_PLANS,
        projectId: 'p006-site',
      })
      seedSession(db, 'acct_p006', 0)

      const sandboxCalls: Array<{ url: string; body: unknown }> = []
      const productionCalls: Array<{ url: string; body: unknown }> = []
      const otherCalls: Array<{ url: string; body: unknown }> = []

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { facts?: DashboardPaymentFact[] }
          if (url.includes('/environments/sandbox/billing/facts')) {
            sandboxCalls.push({ url, body: parsed })
          } else if (url.includes('/environments/production/billing/facts')) {
            productionCalls.push({ url, body: parsed })
          } else {
            otherCalls.push({ url, body: parsed })
          }
          const ids = (parsed.facts ?? []).map((f) => f.event_id)
          return new Response(
            JSON.stringify({ accepted: ids, duplicates: [], rejected: [] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }),
      )

      const fireWebhook = async (
        envOverrides: Record<string, unknown>,
        suffix: string,
      ) => {
        const body = JSON.stringify({
          event_id: `evt_p006_${suffix}`,
          event_type: 'transaction.completed',
          occurred_at: '2026-12-27T03:00:00.000Z',
          data: {
            id: `txn_p006_${suffix}`,
            status: 'completed',
            currency_code: 'USD',
            custom_data: { user_id: 'acct_p006', plan: 'lifetime' },
            details: { totals: { total: '4900' } },
            items: [{ price: { id: 'pri_life_p006' } }],
          },
        })
        const env: Record<string, unknown> = {
          DB,
          PADDLE_WEBHOOK_SECRET: secret,
          PADDLE_LIFETIME_PRICE_ID: 'pri_life_p006',
          AISAAS_DASHBOARD_URL: 'https://dash.mock.test',
          AISAAS_DASHBOARD_TOKEN: 'tok_p006',
          AISAAS_PROJECT_ID: 'p006-site',
          ...envOverrides,
        }
        return app.request(
          `${origin}/api/billing/webhook`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Paddle-Signature': signPaddle(body, secret),
            },
            body,
          },
          env,
        )
      }

      // Missing & empty ENVIRONMENT -> local webhook simulation safe (200), yet ZERO remote Dashboard writes!
      for (const [label, overrides] of [
        ['missing', {}],
        ['empty', { ENVIRONMENT: '' }],
      ] as const) {
        const res = await fireWebhook(overrides, label)
        expect(res.status, `${label} keeps local processing safe`).toBe(200)
      }
      await new Promise((r) => setTimeout(r, 10))
      expect(sandboxCalls).toHaveLength(0)
      expect(productionCalls).toHaveLength(0)
      expect(otherCalls).toHaveLength(0)

      // Unrecognized non-empty ENVIRONMENT ('staging') -> 503 UNKNOWN_ENVIRONMENT + ZERO writes
      const stagingRes = await fireWebhook({ ENVIRONMENT: 'staging' }, 'staging')
      expect(stagingRes.status).toBe(503)
      expect(((await stagingRes.json()) as { code?: string }).code).toBe('UNKNOWN_ENVIRONMENT')

      // Prod site + sandbox Paddle conflict -> 503 ENV_CONFLICT + /api/billing/config exposes diagnostics + ZERO writes
      const conflictEnv = { ENVIRONMENT: 'production', PADDLE_ENV: 'sandbox' }
      const conflictWh = await fireWebhook(conflictEnv, 'conflict')
      expect(conflictWh.status).toBe(503)
      const conflictBody = (await conflictWh.json()) as { code?: string; diagnostics?: string[] }
      expect(conflictBody.code).toBe('ENV_CONFLICT')
      expect(conflictBody.diagnostics?.[0]).toContain('provider_env_conflict')

      const conflictCfg = (await (
        await app.request(`${origin}/api/billing/config`, {}, { DB, ...conflictEnv })
      ).json()) as { env_conflict?: boolean; remote_forwarding_enabled?: boolean; env_diagnostics?: string[] }
      expect(conflictCfg.env_conflict).toBe(true)
      expect(conflictCfg.remote_forwarding_enabled).toBe(false)
      expect(conflictCfg.env_diagnostics?.[0]).toContain('provider_env_conflict')

      // Local env -> webhook works locally (200), yet ZERO remote writes to sandbox or production!
      const localWh = await fireWebhook({ ENVIRONMENT: 'local', PADDLE_ENV: 'sandbox' }, 'local')
      expect(localWh.status).toBe(200)
      await new Promise((r) => setTimeout(r, 10))
      expect(sandboxCalls).toHaveLength(0)
      expect(productionCalls).toHaveLength(0)
      expect(otherCalls).toHaveLength(0)

      // Valid sandbox -> routes strictly to sandbox endpoint (1 sandbox, 0 production)
      const sbxWh = await fireWebhook({ ENVIRONMENT: 'sandbox', PADDLE_ENV: 'sandbox' }, 'sandbox')
      expect(sbxWh.status).toBe(200)
      await new Promise((r) => setTimeout(r, 10))
      expect(sandboxCalls).toHaveLength(1)
      expect(productionCalls).toHaveLength(0)

      // Valid production -> routes strictly to production endpoint (still 1 sandbox, now 1 production)
      const prodWh = await fireWebhook({ ENVIRONMENT: 'production', PADDLE_ENV: 'production' }, 'prod')
      expect(prodWh.status).toBe(200)
      await new Promise((r) => setTimeout(r, 10))
      expect(sandboxCalls).toHaveLength(1)
      expect(productionCalls).toHaveLength(1)
      expect(otherCalls).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  it('guards Paddle payout_totals fallback against cross-currency USD/EUR mismatches while allowing matching currency', async () => {
    const { db, DB } = createSqliteCommerceDb()
    try {
      const app = new MiniApp()
      const forwardedFacts: DashboardPaymentFact[] = []
      registerCommerce(app, {
        plans: [
          {
            id: 'lifetime',
            label: 'Lifetime Pass',
            mode: 'one_time',
            interval: 'one_time',
            amountCents: 2000,
            priceIdEnvKeys: ['PADDLE_LIFETIME_PRICE_ID'],
          },
        ],
        paymentFactForwarder: () => ({
          forwardInBackground: (_ctx, facts) => {
            forwardedFacts.push(...facts)
          },
        }),
      })

      const secret = 'whsec_payout_guard'
      const env = {
        DB,
        ENVIRONMENT: 'sandbox',
        PADDLE_ENV: 'sandbox',
        PADDLE_WEBHOOK_SECRET: secret,
        PADDLE_LIFETIME_PRICE_ID: 'pri_life_eur',
      }
      seedSession(db, 'acct_eur_guard', 0)

      const sendWh = async (event_id: string, event_type: string, data: Record<string, unknown>) => {
        const body = JSON.stringify({
          event_id,
          event_type,
          occurred_at: '2026-12-27T04:00:00.000Z',
          data,
        })
        return app.request(
          `${origin}/api/billing/webhook`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Paddle-Signature': signPaddle(body, secret),
            },
            body,
          },
          env,
        )
      }

      // Case 1: EUR transaction with details.totals.total only + USD payout_totals -> MUST NOT pull USD fee!
      expect(
        (
          await sendWh('evt_eur_usd_fee', 'transaction.completed', {
            id: 'txn_eur_usd_fee',
            status: 'completed',
            currency_code: 'EUR',
            custom_data: { user_id: 'acct_eur_guard', plan: 'lifetime' },
            details: { totals: { total: '2000' } },
            payout_totals: { total: '2200', fee: '95', currency_code: 'USD' },
            items: [{ price: { id: 'pri_life_eur' } }],
          })
        ).status,
      ).toBe(200)
      const fact1 = forwardedFacts.find((f) => f.event_id === 'evt_eur_usd_fee')!
      expect(fact1).toMatchObject({
        currency: 'EUR',
        gross_minor: 2000,
      })
      expect(fact1.fee_minor).toBeUndefined()
      expect(fact1.gross_usd).toBeUndefined()
      expect(fact1.fee_usd).toBeUndefined()

      // Case 2: EUR transaction with ONLY USD payout_totals -> MUST NOT pull USD total or fee!
      expect(
        (
          await sendWh('evt_eur_usd_only', 'transaction.completed', {
            id: 'txn_eur_usd_only',
            status: 'completed',
            currency_code: 'EUR',
            custom_data: { user_id: 'acct_eur_guard', plan: 'lifetime' },
            payout_totals: { total: '2200', fee: '95', currency_code: 'USD' },
            items: [{ price: { id: 'pri_life_eur' } }],
          })
        ).status,
      ).toBe(200)
      const fact2 = forwardedFacts.find((f) => f.event_id === 'evt_eur_usd_only')!
      expect(fact2).toMatchObject({
        currency: 'EUR',
        gross_minor: 0,
      })
      expect(fact2.fee_minor).toBeUndefined()
      expect(
        (
          db.prepare('SELECT amount_cents, currency FROM billing_orders WHERE id=?').get('txn_eur_usd_only') as {
            amount_cents: number
            currency: string
          }
        ),
      ).toEqual({ amount_cents: 0, currency: 'EUR' })

      // Case 3: Matching-currency payout_totals (EUR -> EUR) STILL falls back cleanly
      expect(
        (
          await sendWh('evt_eur_eur_payout', 'transaction.completed', {
            id: 'txn_eur_eur_payout',
            status: 'completed',
            currency_code: 'EUR',
            custom_data: { user_id: 'acct_eur_guard', plan: 'lifetime' },
            payout_totals: { total: '2000', fee: '80', currency_code: 'eur' },
            items: [{ price: { id: 'pri_life_eur' } }],
          })
        ).status,
      ).toBe(200)
      const fact3 = forwardedFacts.find((f) => f.event_id === 'evt_eur_eur_payout')!
      expect(fact3).toMatchObject({
        currency: 'EUR',
        gross_minor: 2000,
        fee_minor: 80,
      })
      expect(
        (
          db.prepare('SELECT amount_cents, currency FROM billing_orders WHERE id=?').get('txn_eur_eur_payout') as {
            amount_cents: number
            currency: string
          }
        ),
      ).toEqual({ amount_cents: 2000, currency: 'EUR' })

      // Case 4: Legacy payout_totals omitting currency_code STILL falls back cleanly
      expect(
        (
          await sendWh('evt_eur_legacy_payout', 'transaction.completed', {
            id: 'txn_eur_legacy_payout',
            status: 'completed',
            currency_code: 'EUR',
            custom_data: { user_id: 'acct_eur_guard', plan: 'lifetime' },
            payout_totals: { total: '2000', fee: '75' },
            items: [{ price: { id: 'pri_life_eur' } }],
          })
        ).status,
      ).toBe(200)
      const fact4 = forwardedFacts.find((f) => f.event_id === 'evt_eur_legacy_payout')!
      expect(fact4).toMatchObject({
        currency: 'EUR',
        gross_minor: 2000,
        fee_minor: 75,
      })

      // Case 5: Direct refund extraction also refuses cross-currency payout_totals fallback
      expect(
        extractRefundAmountCents(
          {
            id: 'adj_eur_usd',
            currency_code: 'EUR',
            payout_totals: { total: '2200', currency_code: 'USD' },
          },
          'EUR',
        ),
      ).toBeNull()
      expect(
        extractRefundAmountCents(
          {
            id: 'adj_eur_eur',
            currency_code: 'EUR',
            payout_totals: { total: '2000', currency_code: 'EUR' },
          },
          'EUR',
        ),
      ).toBe(2000)
    } finally {
      db.close()
    }
  })
})
