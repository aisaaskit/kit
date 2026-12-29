import { createHash, createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { resolveTemplatesDir } from '../core/constants.js'
import { runCli } from '../index.js'
import { auditProjectSeoGeo } from '../services/project/seo-audit.js'

const kitDistDir = resolve(resolveTemplatesDir(), '..', 'packages', 'kit', 'dist')

vi.mock('hono/cookie', () => ({
  getCookie(c: { req: { header(name: string): string | undefined } }, name: string) {
    const raw = c.req.header('cookie') ?? ''
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=')
      if (idx === -1) continue
      const k = part.slice(0, idx).trim()
      if (k === name) return decodeURIComponent(part.slice(idx + 1).trim())
    }
    return undefined
  },
  setCookie(
    c: { header(name: string, value: string, opts?: { append?: boolean }): void },
    name: string,
    value: string,
    opts?: { path?: string; maxAge?: number; httpOnly?: boolean; secure?: boolean; sameSite?: string },
  ) {
    const parts = [`${name}=${encodeURIComponent(value)}`]
    if (opts?.path) parts.push(`Path=${opts.path}`)
    if (opts?.maxAge !== undefined) parts.push(`Max-Age=${opts.maxAge}`)
    if (opts?.httpOnly) parts.push('HttpOnly')
    if (opts?.secure) parts.push('Secure')
    if (opts?.sameSite) parts.push(`SameSite=${opts.sameSite}`)
    c.header('Set-Cookie', parts.join('; '), { append: true })
  },
  deleteCookie(
    c: { header(name: string, value: string, opts?: { append?: boolean }): void },
    name: string,
    opts?: { path?: string },
  ) {
    const parts = [`${name}=`, 'Max-Age=0']
    if (opts?.path) parts.push(`Path=${opts.path}`)
    c.header('Set-Cookie', parts.join('; '), { append: true })
  },
}))

vi.mock('@aisaaskit/kit/billing', async () => {
  return await import(join(kitDistDir, 'billing.js'))
})

vi.mock('@aisaaskit/kit/analytics', async () => {
  return await import(join(kitDistDir, 'analytics.js'))
})

vi.mock('@aisaaskit/kit/tracking', async () => {
  return await import(join(kitDistDir, 'tracking.js'))
})

vi.mock('@aisaaskit/kit/auth', async () => {
  return await import(join(kitDistDir, 'auth.js'))
})

vi.mock('@aisaaskit/kit/commerce', async () => {
  return await import(join(kitDistDir, 'commerce.js'))
})

interface MiniContext {
  env: Record<string, unknown>
  req: {
    url: string
    path: string
    method: string
    raw: Request
    header(name: string): string | undefined
    query(name: string): string | undefined
    text(): Promise<string>
    json(): Promise<unknown>
  }
  header(name: string, value: string, opts?: { append?: boolean }): void
  json(data: unknown, status?: number): Response
  text(data: string, status?: number): Response
  html(data: string, status?: number): Response
  redirect(location: string, status?: number): Response
  notFound(): Response
}

type RouteHandler = (c: MiniContext) => Promise<Response> | Response
type MiddlewareHandler = (c: MiniContext, next: () => Promise<void>) => Promise<void | Response>

class MiniHonoApp {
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

  private matchesMiddleware(pattern: string, pathname: string): boolean {
    if (pattern === '*') return true
    if (pattern.endsWith('/*')) {
      return pathname.startsWith(pattern.slice(0, -1))
    }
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

    const applyHeaders = (res: Response): Response => {
      const merged = new Headers(res.headers)
      resHeaders.forEach((v, k) => {
        if (k.toLowerCase() === 'set-cookie') {
          merged.append(k, v)
        } else {
          merged.set(k, v)
        }
      })
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: merged,
      })
    }

    const c: MiniContext = {
      env,
      req: {
        url: req.url,
        path: parsedUrl.pathname,
        method,
        raw: req,
        header(name: string) {
          return req.headers.get(name) ?? undefined
        },
        query(name: string) {
          return parsedUrl.searchParams.get(name) ?? undefined
        },
        text() {
          return req.text()
        },
        json() {
          return req.json()
        },
      },
      header(name: string, value: string, opts?: { append?: boolean }) {
        if (opts?.append) resHeaders.append(name, value)
        else resHeaders.set(name, value)
      },
      json(data: unknown, status = 200) {
        return new Response(JSON.stringify(data), {
          status,
          headers: { 'Content-Type': 'application/json' },
        })
      },
      text(data: string, status = 200) {
        return new Response(data, {
          status,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        })
      },
      html(data: string, status = 200) {
        return new Response(data, {
          status,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      },
      redirect(location: string, status = 302) {
        return new Response(null, { status, headers: { Location: location } })
      },
      notFound() {
        return new Response('Not Found', { status: 404 })
      },
    }

    const matchingMiddlewares = this.middlewares.filter((m) =>
      this.matchesMiddleware(m.pattern, parsedUrl.pathname),
    )
    const route = this.routes.find(
      (r) => r.method === method && r.path === parsedUrl.pathname,
    )

    let finalResponse: Response = c.notFound()
    const runAt = async (idx: number): Promise<void> => {
      if (idx < matchingMiddlewares.length) {
        const maybe = await matchingMiddlewares[idx]!.handler(c, () => runAt(idx + 1))
        if (maybe instanceof Response) {
          finalResponse = maybe
        }
        return
      }
      if (route) {
        finalResponse = await route.handler(c)
      }
    }

    await runAt(0)
    return applyHeaders(finalResponse)
  }
}

function createTemplateDb(options?: { include0005?: boolean }) {
  const migrationsDir = resolve(resolveTemplatesDir(), 'tool-first', 'database', 'migrations')
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  const files = [
    '0001_init.sql',
    '0002_accounts.sql',
    '0003_commerce.sql',
    '0004_user_center.sql',
    ...(options?.include0005 === false ? [] : ['0005_paddle_subscriptions.sql']),
  ]
  for (const file of files) {
    db.exec(readFileSync(join(migrationsDir, file), 'utf8'))
  }
  const DB = {
    prepare(sql: string) {
      const stmt = db.prepare(sql)
      return {
        bind(...args: unknown[]) {
          return {
            run: async () => stmt.run(...(args as never[])),
            first: async <T>() => (stmt.get(...(args as never[])) as T | undefined) ?? null,
            all: async () => ({ results: stmt.all(...(args as never[])) }),
          }
        },
      }
    },
    batch: async (list: Array<{ run(): Promise<unknown> }>) => {
      const out = []
      for (const s of list) {
        out.push(await s.run())
      }
      return out
    },
  }
  return { db, DB }
}

function seedSignedInUser(db: DatabaseSync, accountId: string, pro = 0): string {
  const token = `sess-${accountId}-token`
  const tokenHash = createHash('sha256').update(token).digest('hex')
  db.prepare('INSERT OR IGNORE INTO accounts(id, pro) VALUES(?, ?)').run(accountId, pro)
  db.prepare('INSERT OR REPLACE INTO sessions(id, account, expires) VALUES(?, ?, ?)').run(
    tokenHash,
    accountId,
    Date.now() + 3_600_000,
  )
  return `mp=${token}`
}

function signPaddleBody(body: string, secret: string, ts = Math.floor(Date.now() / 1000)): string {
  const mac = createHmac('sha256', secret).update(`${ts}:${body}`).digest('hex')
  return `ts=${ts};h1=${mac}`
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function loadCommerceModule() {
  const commercePath = resolve(resolveTemplatesDir(), 'tool-first', 'server', 'commerce.ts')
  return (await import(commercePath)) as {
    registerCommerce: (app: unknown) => void
    resolvePlanPriceId: (
      env: Record<string, unknown> | undefined,
      rawPlan?: string | null,
    ) => { plan: 'pro_monthly' | 'lifetime'; priceId: string | null; envVar: string } | null
    getAvailablePlans: (env?: Record<string, unknown>) => Array<{
      id: 'pro_monthly' | 'lifetime'
      label: string
      configured: boolean
      price_id_configured: boolean
      mode: 'live' | 'sandbox' | 'demo' | 'unconfigured'
    }>
  }
}

describe('v0.2.9 TK-ef52feed0c5f: tool-first Paddle multi-plan pricing & subscription lifecycle', () => {
  it('resolves distinct monthly vs lifetime price IDs, NEVER routes unconfigured lifetime to PADDLE_PRICE_ID, and exposes honest available_plans', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const { db, DB } = createTemplateDb()
    const origin = 'https://feedfinch.example.com'

    try {
      const cookie = seedSignedInUser(db, 'acct_alice', 0)

      // 1. Unit check: PADDLE_PRICE_ID only -> monthly resolves to it, lifetime resolves to null
      const singlePriceEnv = {
        DB,
        ENVIRONMENT: 'sandbox',
        PADDLE_ENV: 'sandbox',
        PADDLE_API_KEY: 'pdl_sbx_key',
        PADDLE_WEBHOOK_SECRET: 'whsec_test',
        PADDLE_CLIENT_TOKEN: 'test_client_tok',
        PADDLE_PRICE_ID: 'pri_monthly_fallback',
      }
      expect(commerce.resolvePlanPriceId(singlePriceEnv, 'pro_monthly')).toEqual({
        plan: 'pro_monthly',
        priceId: 'pri_monthly_fallback',
        envVar: 'PADDLE_PRICE_ID',
      })
      expect(commerce.resolvePlanPriceId(singlePriceEnv, 'pro')?.priceId).toBe(
        'pri_monthly_fallback',
      )
      expect(commerce.resolvePlanPriceId(singlePriceEnv, 'monthly')?.priceId).toBe(
        'pri_monthly_fallback',
      )
      expect(commerce.resolvePlanPriceId(singlePriceEnv, 'lifetime')).toEqual({
        plan: 'lifetime',
        priceId: null,
        envVar: 'PADDLE_LIFETIME_PRICE_ID',
      })
      expect(commerce.resolvePlanPriceId(singlePriceEnv, 'pass')?.priceId).toBeNull()
      expect(commerce.resolvePlanPriceId(singlePriceEnv, 'pro_pack')?.priceId).toBeNull()

      // 2. /api/auth/status & /api/billing/config honestly advertise ONLY pro_monthly as configured
      const statusRes = await app.request(`${origin}/api/auth/status`, {}, singlePriceEnv)
      expect(statusRes.status).toBe(200)
      const statusJson = (await statusRes.json()) as {
        paddle: boolean
        available_plans: Array<{
          id: string
          configured: boolean
          price_id_configured: boolean
          mode: string
        }>
      }
      expect(statusJson.paddle).toBe(true)
      expect(statusJson.available_plans).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'pro_monthly',
            configured: true,
            price_id_configured: true,
            mode: 'sandbox',
          }),
          expect.objectContaining({
            id: 'lifetime',
            configured: false,
            price_id_configured: false,
            mode: 'unconfigured',
          }),
        ]),
      )

      const cfgRes = await app.request(`${origin}/api/billing/config`, {}, singlePriceEnv)
      expect(cfgRes.status).toBe(200)
      const cfgJson = (await cfgRes.json()) as {
        paddle: boolean
        available_plans: Array<{ id: string; configured: boolean; mode: string }>
      }
      expect(cfgJson.paddle).toBe(true)
      expect(cfgJson.available_plans.find((p) => p.id === 'lifetime')?.configured).toBe(false)

      // 3. Requesting lifetime checkout when PADDLE_LIFETIME_PRICE_ID is unset returns HTTP 400 PLAN_NOT_CONFIGURED (never calls Paddle!)
      const outboundFetch = vi.fn(async () => {
        throw new Error('Paddle API must NOT be called for unconfigured plan')
      })
      vi.stubGlobal('fetch', outboundFetch)

      for (const alias of ['lifetime', 'pass', 'pro_pack']) {
        const unconfiguredRes = await app.request(
          `${origin}/api/billing/checkout`,
          {
            method: 'POST',
            headers: { origin, cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ plan: alias }),
          },
          singlePriceEnv,
        )
        expect(unconfiguredRes.status, `alias=${alias}`).toBe(400)
        const errPayload = (await unconfiguredRes.json()) as { code: string; plan: string }
        expect(errPayload.code).toBe('PLAN_NOT_CONFIGURED')
        expect(errPayload.plan).toBe('lifetime')
      }
      expect(outboundFetch).not.toHaveBeenCalled()

      // 4. Dual-plan config: PADDLE_MONTHLY_PRICE_ID overrides PADDLE_PRICE_ID, and PADDLE_LIFETIME_PRICE_ID routes lifetime checkout separately
      const sentPrices: Array<{ price_id: string; plan: string; user_id: string }> = []
      let txnSeq = 0
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, opts?: RequestInit) => {
          if (url === 'https://api.paddle.com/transactions') {
            const payload = JSON.parse(String(opts?.body)) as {
              items: Array<{ price_id: string }>
              custom_data: { plan: string; user_id: string }
            }
            sentPrices.push({
              price_id: payload.items[0]!.price_id,
              plan: payload.custom_data.plan,
              user_id: payload.custom_data.user_id,
            })
            txnSeq += 1
            return Response.json({ data: { id: `txn_live00${txnSeq}` } })
          }
          throw new Error(`Unexpected fetch: ${url}`)
        }),
      )

      const dualLiveEnv = {
        DB,
        ENVIRONMENT: 'production',
        PADDLE_ENV: 'live',
        PADDLE_API_KEY: 'pdl_live_key',
        PADDLE_WEBHOOK_SECRET: 'whsec_live',
        PADDLE_CLIENT_TOKEN: 'live_client_tok',
        PADDLE_PRICE_ID: 'pri_legacy_ignored',
        PADDLE_MONTHLY_PRICE_ID: 'pri_monthly_19',
        PADDLE_LIFETIME_PRICE_ID: 'pri_lifetime_49',
      }

      const liveMonthlyRes = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_monthly' }),
        },
        dualLiveEnv,
      )
      expect(liveMonthlyRes.status).toBe(200)
      expect((await liveMonthlyRes.json()) as { plan: string }).toMatchObject({
        plan: 'pro_monthly',
      })

      const liveLifetimeRes = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'lifetime' }),
        },
        dualLiveEnv,
      )
      expect(liveLifetimeRes.status).toBe(200)
      expect((await liveLifetimeRes.json()) as { plan: string }).toMatchObject({
        plan: 'lifetime',
      })

      expect(sentPrices).toEqual([
        { price_id: 'pri_monthly_19', plan: 'pro_monthly', user_id: 'acct_alice' },
        { price_id: 'pri_lifetime_49', plan: 'lifetime', user_id: 'acct_alice' },
      ])

      // 5. Demo mode preserved cleanly when Paddle is unconfigured in local/sandbox
      const demoPlans = commerce.getAvailablePlans({ ENVIRONMENT: 'local' })
      expect(demoPlans).toEqual([
        expect.objectContaining({ id: 'pro_monthly', configured: true, price_id_configured: false, mode: 'demo' }),
        expect.objectContaining({ id: 'lifetime', configured: true, price_id_configured: false, mode: 'demo' }),
      ])
    } finally {
      db.close()
    }
  })

  it('handles full Paddle subscription lifecycle (activated -> renewal without prior order -> past_due -> updated -> canceled) and preserves lifetime ownership', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const { db, DB } = createTemplateDb()
    const origin = 'https://feedfinch.example.com'
    const forwardedFacts: Array<Record<string, unknown>> = []

    const env = {
      DB,
      ENVIRONMENT: 'production',
      PADDLE_ENV: 'live',
      PADDLE_API_KEY: 'pdl_live_key',
      PADDLE_WEBHOOK_SECRET: 'whsec_lifecycle',
      PADDLE_CLIENT_TOKEN: 'live_client_tok',
      PADDLE_MONTHLY_PRICE_ID: 'pri_monthly_19',
      PADDLE_LIFETIME_PRICE_ID: 'pri_lifetime_49',
      AISAAS_DASHBOARD_TOKEN: 'dash_tok',
      AISAAS_DASHBOARD_URL: 'https://dash.example.com',
      DASHBOARD: {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const rawBody =
            typeof init?.body === 'string'
              ? init.body
              : input instanceof Request
                ? await input.text()
                : '{}'
          const payload = JSON.parse(rawBody) as { facts?: Array<Record<string, unknown>> }
          if (Array.isArray(payload.facts)) {
            forwardedFacts.push(...payload.facts)
          }
          return Response.json({ ok: true, accepted: payload.facts?.length ?? 0 })
        },
      },
    }

    let lifecycleTsSeq = 0
    const lifecycleBaseMs = Date.parse('2026-12-01T00:00:00.000Z')
    const sendWebhook = async (
      event_id: string,
      event_type: string,
      data: Record<string, unknown>,
    ) => {
      lifecycleTsSeq += 1
      const body = JSON.stringify({
        event_id,
        event_type,
        occurred_at: new Date(lifecycleBaseMs + lifecycleTsSeq * 1000).toISOString(),
        data,
      })
      return app.request(
        `${origin}/api/billing/webhook`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Paddle-Signature': signPaddleBody(body, env.PADDLE_WEBHOOK_SECRET),
          },
          body,
        },
        env,
      )
    }

    const getPro = (accountId: string) =>
      (db.prepare('SELECT pro FROM accounts WHERE id=?').get(accountId) as { pro: number }).pro

    try {
      const subUserCookie = seedSignedInUser(db, 'acct_sub_user', 0)
      seedSignedInUser(db, 'acct_hybrid_user', 0)

      // 1. subscription.activated grants Pro and links subscription_id + customer_id
      const actRes = await sendWebhook('evt_sub_act_1', 'subscription.activated', {
        id: 'sub_01abc',
        status: 'active',
        customer_id: 'ctm_01abc',
        custom_data: { user_id: 'acct_sub_user', plan: 'pro_monthly' },
        current_billing_period: {
          starts_at: '2026-12-01T00:00:00Z',
          ends_at: '2027-01-01T00:00:00Z',
        },
        items: [{ price: { id: 'pri_monthly_19' } }],
      })
      expect(actRes.status).toBe(200)
      expect(getPro('acct_sub_user')).toBe(1)

      // /api/account/me exposes linked subscription status
      const meRes = await app.request(
        `${origin}/api/account/me`,
        { headers: { cookie: subUserCookie } },
        env,
      )
      expect(meRes.status).toBe(200)
      const meJson = (await meRes.json()) as {
        pro: boolean
        subscription: { id: string; status: string; plan: string } | null
      }
      expect(meJson.pro).toBe(true)
      expect(meJson.subscription).toMatchObject({
        id: 'sub_01abc',
        status: 'active',
        plan: 'pro_monthly',
      })

      // 2. Renewal transaction.completed arrives WITHOUT a pre-created checkout order and WITHOUT custom_data
      //    Must resolve via subscription_id/customer_id, record order + payment fact idempotently, keep Pro active!
      const renewalRes = await sendWebhook('evt_renew_1', 'transaction.completed', {
        id: 'txn_renew_month2',
        subscription_id: 'sub_01abc',
        customer_id: 'ctm_01abc',
        status: 'completed',
        origin: 'subscription_recurring',
        currency_code: 'USD',
        details: { totals: { total: '1900', fee: '95' } },
        items: [{ price: { id: 'pri_monthly_19' } }],
      })
      expect(renewalRes.status).toBe(200)
      expect(getPro('acct_sub_user')).toBe(1)

      // Duplicate delivery of the exact same renewal event_id is idempotent
      const dupRenewalRes = await sendWebhook('evt_renew_1', 'transaction.completed', {
        id: 'txn_renew_month2',
        subscription_id: 'sub_01abc',
        customer_id: 'ctm_01abc',
        status: 'completed',
        origin: 'subscription_recurring',
        currency_code: 'USD',
        details: { totals: { total: '1900', fee: '95' } },
        items: [{ price: { id: 'pri_monthly_19' } }],
      })
      expect(dupRenewalRes.status).toBe(200)

      const orders = db
        .prepare('SELECT id, account, plan, amount_cents, status FROM billing_orders WHERE account=?')
        .all('acct_sub_user') as Array<{
        id: string
        account: string
        plan: string
        amount_cents: number
        status: string
      }>
      expect(orders).toHaveLength(1)
      expect(orders[0]).toMatchObject({
        id: 'txn_renew_month2',
        account: 'acct_sub_user',
        plan: 'pro_monthly',
        amount_cents: 1900,
        status: 'paid',
      })
      // Allow background waitUntil/microtask payment fact forwarder to settle
      await new Promise((r) => setTimeout(r, 10))
      expect(forwardedFacts).toHaveLength(1)
      expect(forwardedFacts[0]).toMatchObject({
        order_id: 'txn_renew_month2',
        subscription_id: 'sub_01abc',
        fact_type: 'subscription_charge',
        billing_interval: 'month',
        gross_usd: 19,
      })

      // 3. subscription.past_due revokes Pro access cleanly
      const pastDueRes = await sendWebhook('evt_sub_pastdue_1', 'subscription.past_due', {
        id: 'sub_01abc',
        status: 'past_due',
        customer_id: 'ctm_01abc',
      })
      expect(pastDueRes.status).toBe(200)
      expect(getPro('acct_sub_user')).toBe(0)

      // 4. subscription.updated back to active restores Pro access
      const recoveredRes = await sendWebhook('evt_sub_upd_1', 'subscription.updated', {
        id: 'sub_01abc',
        status: 'active',
        customer_id: 'ctm_01abc',
      })
      expect(recoveredRes.status).toBe(200)
      expect(getPro('acct_sub_user')).toBe(1)

      // 5. subscription.canceled revokes Pro access EVEN THOUGH renewal paddle_orders row is 'paid'
      const cancelRes = await sendWebhook('evt_sub_cancel_1', 'subscription.canceled', {
        id: 'sub_01abc',
        status: 'canceled',
        customer_id: 'ctm_01abc',
      })
      expect(cancelRes.status).toBe(200)
      expect(getPro('acct_sub_user')).toBe(0)

      // 6. Lifetime ownership preservation: user with non-revoked Lifetime Pass keeps Pro even after subscription.canceled
      const lifePaidRes = await sendWebhook('evt_life_1', 'transaction.paid', {
        id: 'txn_life_pass_1',
        status: 'paid',
        customer_id: 'ctm_hybrid',
        custom_data: { user_id: 'acct_hybrid_user', plan: 'lifetime' },
        currency_code: 'USD',
        details: { totals: { total: '4900' } },
        items: [{ price: { id: 'pri_lifetime_49' } }],
      })
      expect(lifePaidRes.status).toBe(200)
      expect(getPro('acct_hybrid_user')).toBe(1)

      await sendWebhook('evt_hyb_sub_created', 'subscription.created', {
        id: 'sub_hybrid',
        status: 'active',
        customer_id: 'ctm_hybrid',
        items: [{ price: { id: 'pri_monthly_19' } }],
      })
      expect(getPro('acct_hybrid_user')).toBe(1)

      await sendWebhook('evt_hyb_sub_canceled', 'subscription.canceled', {
        id: 'sub_hybrid',
        status: 'canceled',
        customer_id: 'ctm_hybrid',
      })
      // Still Pro because Lifetime Pass is non-revoked!
      expect(getPro('acct_hybrid_user')).toBe(1)

      // Refunding the Lifetime Pass via transaction.refunded finally revokes Pro
      const lifeRefundRes = await sendWebhook('evt_life_refund', 'transaction.refunded', {
        id: 'txn_life_pass_1',
        status: 'refunded',
        currency_code: 'USD',
        details: { totals: { total: '4900' } },
      })
      expect(lifeRefundRes.status).toBe(200)
      expect(getPro('acct_hybrid_user')).toBe(0)

      // 7. Legacy single-price checkout -> transaction.completed -> adjustment.updated refund tombstone -> late payment replay cannot re-grant Pro
      const legacyUserCookie = seedSignedInUser(db, 'acct_legacy', 0)
      const legacyEnv = {
        DB,
        ENVIRONMENT: 'sandbox',
        PADDLE_ENV: 'sandbox',
        PADDLE_API_KEY: 'pdl_sbx',
        PADDLE_WEBHOOK_SECRET: 'whsec_legacy',
        PADDLE_CLIENT_TOKEN: 'test_legacy',
        PADDLE_PRICE_ID: 'pri_legacy_only',
      }
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url === 'https://sandbox-api.paddle.com/transactions') {
            return Response.json({ data: { id: 'txn_legacy1' } })
          }
          throw new Error(`Unexpected fetch: ${url}`)
        }),
      )
      const legacyCheckout = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie: legacyUserCookie },
        },
        legacyEnv,
      )
      expect(legacyCheckout.status).toBe(200)
      const sendLegacyWebhook = async (
        event_id: string,
        event_type: string,
        data: Record<string, unknown>,
      ) => {
        const body = JSON.stringify({
          event_id,
          event_type,
          occurred_at: new Date().toISOString(),
          data,
        })
        return app.request(
          `${origin}/api/billing/webhook`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Paddle-Signature': signPaddleBody(body, legacyEnv.PADDLE_WEBHOOK_SECRET),
            },
            body,
          },
          legacyEnv,
        )
      }
      const legacyPayData = {
        id: 'txn_legacy1',
        status: 'completed',
        items: [{ price: { id: 'pri_legacy_only' } }],
      }
      expect((await sendLegacyWebhook('leg_pay_1', 'transaction.completed', legacyPayData)).status).toBe(200)
      expect(getPro('acct_legacy')).toBe(1)
      expect(
        (
          await sendLegacyWebhook('leg_ref_1', 'adjustment.updated', {
            id: 'adj_leg1',
            transaction_id: 'txn_legacy1',
            status: 'approved',
            action: 'refund',
          })
        ).status,
      ).toBe(200)
      expect(getPro('acct_legacy')).toBe(0)
      // Late payment replay with new event_id cannot bypass refund tombstone
      expect((await sendLegacyWebhook('leg_late_1', 'transaction.completed', legacyPayData)).status).toBe(200)
      expect(getPro('acct_legacy')).toBe(0)
    } finally {
      db.close()
    }
  })

  it('maintains zero inline scripts / strict CSP compliance and passes app verify --strict + SEO/GEO audit on freshly scaffolded tool-first with billing', async () => {
    const root = makeTempDir('aisaas-v029-billing-')
    const appDir = join(root, 'feedfinch')

    const initRes = await runCli(
      ['project', 'init', 'FeedFinch', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: root },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const addBillingRes = await runCli(
      ['project', 'add', 'billing', '--dir', appDir, '--json'],
      { cwd: root },
    )
    expect(addBillingRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(addBillingRes.stdout).data.state).toBe('installed')

    // Verify zero inline <script> blocks in BillingPage.tsx & PricingPage.tsx (strict CHECKOUT_CSP compliance)
    for (const relPage of ['web/src/pages/BillingPage.tsx', 'web/src/pages/PricingPage.tsx']) {
      const content = readFileSync(join(appDir, relPage), 'utf8')
      expect(content, `${relPage} must have zero inline <script>`).not.toMatch(/<script\b/i)
      expect(content).toContain('data-plan-card="pro_monthly"')
      expect(content).toContain('data-plan-card="lifetime"')
      expect(content).toContain('data-plan-badge="lifetime"')
    }

    expect(existsSync(join(appDir, 'public', 'js', 'paddle-pay.js'))).toBe(true)
    expect(readFileSync(join(appDir, 'public', 'js', 'paddle-pay.js'), 'utf8')).toContain(
      "import { mountPaddlePay } from './aisaas-billing-ui.js'",
    )
    const viteCfg = readFileSync(join(appDir, 'vite.config.ts'), 'utf8')
    expect(viteCfg).toContain("require.resolve('@aisaaskit/kit/billing-ui')")
    expect(viteCfg).toContain('aisaas-billing-ui.js')
    const mig0003 = readFileSync(join(appDir, 'database', 'migrations', '0003_commerce.sql'), 'utf8')
    expect(mig0003).toContain('paddle_orders')
    expect(mig0003).toContain('paddle_events')
    expect(mig0003).not.toContain('paddle_subscriptions')
    const mig0005Path = join(appDir, 'database', 'migrations', '0005_paddle_subscriptions.sql')
    expect(existsSync(mig0005Path)).toBe(true)
    const mig0005 = readFileSync(mig0005Path, 'utf8')
    expect(mig0005).toContain('CREATE TABLE IF NOT EXISTS paddle_subscriptions')
    expect(mig0005).toContain('CREATE TABLE IF NOT EXISTS paddle_customers')
    expect(mig0005).toContain('CREATE TABLE IF NOT EXISTS paddle_order_meta')
    expect(mig0005).toContain('CREATE TABLE IF NOT EXISTS paddle_webhook_events')
    expect(mig0005).toContain('CREATE INDEX IF NOT EXISTS idx_paddle_subscriptions_account')
    expect(mig0005).toContain('CREATE INDEX IF NOT EXISTS idx_paddle_subscriptions_customer')
    expect(mig0005).toContain('CREATE INDEX IF NOT EXISTS idx_paddle_customers_account')
    expect(mig0005).toContain('CREATE INDEX IF NOT EXISTS idx_paddle_order_meta_account')
    expect(mig0005).toContain('CREATE INDEX IF NOT EXISTS idx_paddle_order_meta_subscription')

    // app verify --strict must pass 100%
    const verifyRes = await runCli(
      ['project', 'verify', '--strict', '--dir', appDir, '--json'],
      { cwd: root },
    )
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    const verifyEnv = JSON.parse(verifyRes.stdout) as { ok: boolean; data: { passed: boolean } }
    expect(verifyEnv.ok).toBe(true)
    expect(verifyEnv.data.passed).toBe(true)

    // SEO/GEO audit must pass 100%
    const seoReport = auditProjectSeoGeo(appDir)
    expect(seoReport.passed).toBe(true)
  })
})

describe('v0.2.10 P1 Paddle billing & incremental migration fixes', () => {
  it('TK-c2599821a232: rejects/ignores subscription and synthesized transaction webhooks with unrecognized or missing price_id', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const { db, DB } = createTemplateDb()
    const origin = 'https://feedfinch.example.com'

    const env = {
      DB,
      ENVIRONMENT: 'production',
      PADDLE_ENV: 'live',
      PADDLE_API_KEY: 'pdl_live_key',
      PADDLE_WEBHOOK_SECRET: 'whsec_price_guard',
      PADDLE_CLIENT_TOKEN: 'live_client_tok',
      PADDLE_MONTHLY_PRICE_ID: 'pri_month',
      PADDLE_LIFETIME_PRICE_ID: 'pri_life',
    }

    const sendWebhook = async (
      event_id: string,
      event_type: string,
      data: Record<string, unknown>,
      occurred_at = '2026-12-21T10:00:00Z',
    ) => {
      const body = JSON.stringify({ event_id, event_type, occurred_at, data })
      return app.request(
        `${origin}/api/billing/webhook`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Paddle-Signature': signPaddleBody(body, env.PADDLE_WEBHOOK_SECRET),
          },
          body,
        },
        env,
      )
    }

    const getPro = (accountId: string) =>
      (db.prepare('SELECT pro FROM accounts WHERE id=?').get(accountId) as { pro: number }).pro

    try {
      seedSignedInUser(db, 'acct_price_test', 0)

      // 1. subscription.created with unrelated items[].price.id = 'pri_other'
      const resNested = await sendWebhook('evt_bad_1', 'subscription.created', {
        id: 'sub_bad_1',
        status: 'active',
        customer_id: 'ctm_bad_1',
        custom_data: { user_id: 'acct_price_test' },
        items: [{ price: { id: 'pri_other' } }],
      })
      expect(resNested.status).toBe(200)
      expect(await resNested.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'unrecognized_price_id',
      })
      expect(getPro('acct_price_test')).toBe(0)

      // 2. subscription.created with items[].price_id = 'pri_other'
      const resItemDirect = await sendWebhook('evt_bad_2', 'subscription.created', {
        id: 'sub_bad_2',
        status: 'active',
        custom_data: { user_id: 'acct_price_test' },
        items: [{ price_id: 'pri_other' }],
      })
      expect(resItemDirect.status).toBe(200)
      expect(await resItemDirect.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'unrecognized_price_id',
      })
      expect(getPro('acct_price_test')).toBe(0)

      // 3. subscription.created with top-level data.price_id = 'pri_other'
      const resTopLevel = await sendWebhook('evt_bad_3', 'subscription.created', {
        id: 'sub_bad_3',
        status: 'active',
        price_id: 'pri_other',
        custom_data: { user_id: 'acct_price_test' },
      })
      expect(resTopLevel.status).toBe(200)
      expect(await resTopLevel.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'unrecognized_price_id',
      })
      expect(getPro('acct_price_test')).toBe(0)

      // 4. subscription.created with NO price_id at all on unbound subscription
      const resMissing = await sendWebhook('evt_bad_4', 'subscription.created', {
        id: 'sub_bad_4',
        status: 'active',
        custom_data: { user_id: 'acct_price_test' },
      })
      expect(resMissing.status).toBe(200)
      expect(await resMissing.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'unrecognized_price_id',
      })
      expect(getPro('acct_price_test')).toBe(0)

      // 5. Synthesized transaction.completed (no pre-created checkout order) with unrelated pri_other or missing items
      const resBadTxn = await sendWebhook('evt_bad_txn_1', 'transaction.completed', {
        id: 'txn_bad_1',
        status: 'completed',
        custom_data: { user_id: 'acct_price_test' },
        items: [{ price: { id: 'pri_other' } }],
      })
      expect(resBadTxn.status).toBe(200)
      expect(await resBadTxn.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'unrecognized_price_id',
      })
      expect(getPro('acct_price_test')).toBe(0)

      const resEmptyTxn = await sendWebhook('evt_bad_txn_2', 'transaction.paid', {
        id: 'txn_bad_2',
        status: 'paid',
        custom_data: { user_id: 'acct_price_test' },
      })
      expect(resEmptyTxn.status).toBe(200)
      expect(await resEmptyTxn.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'unrecognized_price_id',
      })
      expect(getPro('acct_price_test')).toBe(0)

      expect(
        (db.prepare('SELECT count(*) AS n FROM paddle_subscriptions').get() as { n: number }).n,
      ).toBe(0)
      expect(
        (db.prepare('SELECT count(*) AS n FROM paddle_orders').get() as { n: number }).n,
      ).toBe(0)

      // 6. Valid configured subscription price_id IS accepted
      const resValid = await sendWebhook('evt_good_1', 'subscription.created', {
        id: 'sub_good_1',
        status: 'active',
        customer_id: 'ctm_good_1',
        custom_data: { user_id: 'acct_price_test' },
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(resValid.status).toBe(200)
      expect(getPro('acct_price_test')).toBe(1)
    } finally {
      db.close()
    }
  })

  it('TK-a07be89efe04: out-of-order subscription.updated and late transaction.completed NEVER resurrect newer canceled/paused/past_due subscriptions', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const { db, DB } = createTemplateDb()
    const origin = 'https://feedfinch.example.com'

    const env = {
      DB,
      ENVIRONMENT: 'production',
      PADDLE_ENV: 'live',
      PADDLE_API_KEY: 'pdl_live_key',
      PADDLE_WEBHOOK_SECRET: 'whsec_monotonic',
      PADDLE_CLIENT_TOKEN: 'live_client_tok',
      PADDLE_MONTHLY_PRICE_ID: 'pri_month',
    }

    const sendWebhook = async (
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
          headers: {
            'Content-Type': 'application/json',
            'Paddle-Signature': signPaddleBody(body, env.PADDLE_WEBHOOK_SECRET),
          },
          body,
        },
        env,
      )
    }

    const getPro = (accountId: string) =>
      (db.prepare('SELECT pro FROM accounts WHERE id=?').get(accountId) as { pro: number }).pro
    const getSubStatus = (subId: string) =>
      (
        db
          .prepare('SELECT status, updated_at FROM paddle_subscriptions WHERE subscription_id=?')
          .get(subId) as { status: string; updated_at: string }
      )

    try {
      seedSignedInUser(db, 'acct_ooo', 0)
      seedSignedInUser(db, 'acct_late_txn', 0)

      // Exact Codex replay: t=1 created(active) -> t=3 canceled -> late t=2 updated(active)
      const r1 = await sendWebhook('evt_t1', 'subscription.created', '2026-12-21T10:00:01Z', {
        id: 'sub_ooo',
        status: 'active',
        customer_id: 'ctm_ooo',
        custom_data: { user_id: 'acct_ooo' },
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(r1.status).toBe(200)
      expect(getPro('acct_ooo')).toBe(1)

      const r3 = await sendWebhook('evt_t3', 'subscription.canceled', '2026-12-21T10:00:03Z', {
        id: 'sub_ooo',
        status: 'canceled',
        customer_id: 'ctm_ooo',
      })
      expect(r3.status).toBe(200)
      expect(getPro('acct_ooo')).toBe(0)
      expect(getSubStatus('sub_ooo')).toEqual({
        status: 'canceled',
        updated_at: '2026-12-21T10:00:03.000Z',
      })

      const r2Late = await sendWebhook('evt_t2', 'subscription.updated', '2026-12-21T10:00:02Z', {
        id: 'sub_ooo',
        status: 'active',
        customer_id: 'ctm_ooo',
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(r2Late.status).toBe(200)
      expect(await r2Late.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'stale_event',
      })
      // Must NOT resurrect Pro or overwrite newer canceled state!
      expect(getPro('acct_ooo')).toBe(0)
      expect(getSubStatus('sub_ooo')).toEqual({
        status: 'canceled',
        updated_at: '2026-12-21T10:00:03.000Z',
      })

      // Late transaction.completed referencing paused/past_due subscription at older/equal timestamp must NOT reset to active
      await sendWebhook('evt_lt_1', 'subscription.created', '2026-12-21T11:00:01Z', {
        id: 'sub_lt',
        status: 'active',
        customer_id: 'ctm_lt',
        custom_data: { user_id: 'acct_late_txn' },
        items: [{ price: { id: 'pri_month' } }],
      })
      await sendWebhook('evt_lt_2', 'subscription.paused', '2026-12-21T11:00:05Z', {
        id: 'sub_lt',
        status: 'paused',
        customer_id: 'ctm_lt',
      })
      expect(getPro('acct_late_txn')).toBe(0)

      const latePaidRes = await sendWebhook('evt_lt_3', 'transaction.completed', '2026-12-21T11:00:02Z', {
        id: 'txn_lt_old',
        subscription_id: 'sub_lt',
        customer_id: 'ctm_lt',
        status: 'completed',
        details: { totals: { total: '1900' } },
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(latePaidRes.status).toBe(200)
      expect(getSubStatus('sub_lt')).toEqual({
        status: 'paused',
        updated_at: '2026-12-21T11:00:05.000Z',
      })
      expect(getPro('acct_late_txn')).toBe(0)
    } finally {
      db.close()
    }
  })

  it('TK-e5fc41f1c3e6: monthly full refund revokes Pro & blocks late payment resurrection, while partial refund & prior-cycle refund with newer renewal preserve Pro', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const { db, DB } = createTemplateDb()
    const origin = 'https://feedfinch.example.com'

    const env = {
      DB,
      ENVIRONMENT: 'production',
      PADDLE_ENV: 'live',
      PADDLE_API_KEY: 'pdl_live_key',
      PADDLE_WEBHOOK_SECRET: 'whsec_refund_cycle',
      PADDLE_CLIENT_TOKEN: 'live_client_tok',
      PADDLE_MONTHLY_PRICE_ID: 'pri_month',
      PADDLE_LIFETIME_PRICE_ID: 'pri_life',
    }

    const sendWebhook = async (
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
          headers: {
            'Content-Type': 'application/json',
            'Paddle-Signature': signPaddleBody(body, env.PADDLE_WEBHOOK_SECRET),
          },
          body,
        },
        env,
      )
    }

    const getPro = (accountId: string) =>
      (db.prepare('SELECT pro FROM accounts WHERE id=?').get(accountId) as { pro: number }).pro

    try {
      seedSignedInUser(db, 'acct_ref_current', 0)
      seedSignedInUser(db, 'acct_ref_partial', 0)
      seedSignedInUser(db, 'acct_ref_prior', 0)
      seedSignedInUser(db, 'acct_ref_hybrid', 0)

      // 1. Exact Codex replay: transaction.completed(sub_1) -> paused -> resumed -> approved full refund -> pro=0; late transaction.completed stays pro=0
      await sendWebhook('e_c1', 'transaction.completed', '2026-12-01T00:00:00Z', {
        id: 'txn_cur_1',
        subscription_id: 'sub_cur_1',
        customer_id: 'ctm_cur_1',
        status: 'completed',
        custom_data: { user_id: 'acct_ref_current' },
        details: { totals: { total: '1900' } },
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(getPro('acct_ref_current')).toBe(1)

      await sendWebhook('e_c2', 'subscription.paused', '2026-12-02T00:00:00Z', {
        id: 'sub_cur_1',
        status: 'paused',
        customer_id: 'ctm_cur_1',
      })
      expect(getPro('acct_ref_current')).toBe(0)

      await sendWebhook('e_c3', 'subscription.resumed', '2026-12-03T00:00:00Z', {
        id: 'sub_cur_1',
        status: 'active',
        customer_id: 'ctm_cur_1',
      })
      expect(getPro('acct_ref_current')).toBe(1)

      await sendWebhook('e_c4', 'adjustment.updated', '2026-12-04T00:00:00Z', {
        id: 'adj_cur_1',
        transaction_id: 'txn_cur_1',
        status: 'approved',
        action: 'refund',
        totals: { total: '1900' },
      })
      expect(getPro('acct_ref_current')).toBe(0)
      expect(
        (
          db
            .prepare('SELECT status FROM paddle_orders WHERE transaction_id=?')
            .get('txn_cur_1') as { status: string }
        ).status,
      ).toBe('revoked')
      expect(
        (
          db
            .prepare('SELECT status FROM paddle_subscriptions WHERE subscription_id=?')
            .get('sub_cur_1') as { status: string }
        ).status,
      ).toBe('revoked')

      // Late transaction.completed for the revoked txn (with a new event_id and even a newer timestamp!) must NOT resurrect sub or Pro!
      await sendWebhook('e_c5_late', 'transaction.completed', '2026-12-05T00:00:00Z', {
        id: 'txn_cur_1',
        subscription_id: 'sub_cur_1',
        customer_id: 'ctm_cur_1',
        status: 'completed',
        details: { totals: { total: '1900' } },
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(getPro('acct_ref_current')).toBe(0)
      expect(
        (
          db
            .prepare('SELECT status FROM paddle_subscriptions WHERE subscription_id=?')
            .get('sub_cur_1') as { status: string }
        ).status,
      ).toBe('revoked')

      // 2. Partial refund ($5 of $19) — both explicit type='partial' and amount-only totals.total < order amount keep order paid, sub active, and Pro=1
      await sendWebhook('e_p1', 'transaction.completed', '2026-12-01T00:00:00Z', {
        id: 'txn_part_1',
        subscription_id: 'sub_part_1',
        customer_id: 'ctm_part_1',
        status: 'completed',
        custom_data: { user_id: 'acct_ref_partial' },
        details: { totals: { total: '1900' } },
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(getPro('acct_ref_partial')).toBe(1)

      const partialRes = await sendWebhook('e_p2', 'adjustment.updated', '2026-12-05T00:00:00Z', {
        id: 'adj_part_1',
        transaction_id: 'txn_part_1',
        status: 'approved',
        action: 'refund',
        type: 'partial',
        totals: { total: '500' },
      })
      expect(partialRes.status).toBe(200)
      expect(await partialRes.json()).toEqual({ ok: true, partial_refund: true })
      expect(getPro('acct_ref_partial')).toBe(1)

      const partialAmountOnlyRes = await sendWebhook(
        'e_p3',
        'adjustment.updated',
        '2026-12-06T00:00:00Z',
        {
          id: 'adj_part_2',
          transaction_id: 'txn_part_1',
          status: 'approved',
          action: 'refund',
          totals: { total: '400' },
        },
      )
      expect(partialAmountOnlyRes.status).toBe(200)
      expect(await partialAmountOnlyRes.json()).toEqual({ ok: true, partial_refund: true })
      expect(getPro('acct_ref_partial')).toBe(1)
      expect(
        (
          db
            .prepare('SELECT status FROM paddle_orders WHERE transaction_id=?')
            .get('txn_part_1') as { status: string }
        ).status,
      ).toBe('paid')

      // 3. Prior-cycle full refund when a NEWER paid renewal exists keeps Pro=1; refunding the newest renewal revokes Pro=0
      await sendWebhook('e_pr1', 'transaction.completed', '2026-12-01T00:00:00Z', {
        id: 'txn_prior_m1',
        subscription_id: 'sub_prior_1',
        customer_id: 'ctm_prior_1',
        status: 'completed',
        custom_data: { user_id: 'acct_ref_prior' },
        details: { totals: { total: '1900' } },
        items: [{ price: { id: 'pri_month' } }],
      })
      await sendWebhook('e_pr2', 'transaction.completed', '2027-01-01T00:00:00Z', {
        id: 'txn_prior_m2',
        subscription_id: 'sub_prior_1',
        customer_id: 'ctm_prior_1',
        status: 'completed',
        details: { totals: { total: '1900' } },
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(getPro('acct_ref_prior')).toBe(1)

      // Refund month 1 (older cycle) while month 2 is paid -> Pro MUST stay 1!
      await sendWebhook('e_pr3', 'transaction.refunded', '2027-01-05T00:00:00Z', {
        id: 'txn_prior_m1',
        status: 'refunded',
        details: { totals: { total: '1900' } },
      })
      expect(getPro('acct_ref_prior')).toBe(1)
      expect(
        (
          db
            .prepare('SELECT status FROM paddle_subscriptions WHERE subscription_id=?')
            .get('sub_prior_1') as { status: string }
        ).status,
      ).toBe('active')

      // Now refund month 2 (current/latest cycle) -> Pro MUST become 0!
      await sendWebhook('e_pr4', 'transaction.refunded', '2027-01-06T00:00:00Z', {
        id: 'txn_prior_m2',
        status: 'refunded',
        details: { totals: { total: '1900' } },
      })
      expect(getPro('acct_ref_prior')).toBe(0)
      expect(
        (
          db
            .prepare('SELECT status FROM paddle_subscriptions WHERE subscription_id=?')
            .get('sub_prior_1') as { status: string }
        ).status,
      ).toBe('revoked')

      // 4. Full refund of monthly sub still preserves Pro=1 if user holds a valid Lifetime Pass
      await sendWebhook('e_h1', 'transaction.paid', '2026-12-01T00:00:00Z', {
        id: 'txn_hyb_life',
        status: 'paid',
        customer_id: 'ctm_hyb_ref',
        custom_data: { user_id: 'acct_ref_hybrid', plan: 'lifetime' },
        details: { totals: { total: '4900' } },
        items: [{ price: { id: 'pri_life' } }],
      })
      await sendWebhook('e_h2', 'transaction.completed', '2026-12-02T00:00:00Z', {
        id: 'txn_hyb_sub',
        subscription_id: 'sub_hyb_ref',
        customer_id: 'ctm_hyb_ref',
        status: 'completed',
        details: { totals: { total: '1900' } },
        items: [{ price: { id: 'pri_month' } }],
      })
      await sendWebhook('e_h3', 'adjustment.updated', '2026-12-03T00:00:00Z', {
        id: 'adj_hyb_sub',
        transaction_id: 'txn_hyb_sub',
        status: 'approved',
        action: 'refund',
        totals: { total: '1900' },
      })
      expect(getPro('acct_ref_hybrid')).toBe(1)
    } finally {
      db.close()
    }
  })

  it('TK-416c4fed9059: 0005_paddle_subscriptions.sql upgrades existing 0001..0004 DBs and runtime ensureSubscriptionSchema creates all tables + indexes', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const migrationsDir = resolve(resolveTemplatesDir(), 'tool-first', 'database', 'migrations')

    // 1. Existing DB with only 0001..0004 does NOT have paddle_subscriptions yet (0003 stays clean)
    const { db: upgradedDb } = createTemplateDb({ include0005: false })
    try {
      const beforeTables = (
        upgradedDb
          .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(beforeTables).toContain('paddle_orders')
      expect(beforeTables).toContain('paddle_events')
      expect(beforeTables).not.toContain('paddle_subscriptions')

      // Applying incremental 0005_paddle_subscriptions.sql creates all 4 tables + 5 indexes (idempotently)
      const sql0005 = readFileSync(join(migrationsDir, '0005_paddle_subscriptions.sql'), 'utf8')
      upgradedDb.exec(sql0005)
      upgradedDb.exec(sql0005)

      const afterTables = (
        upgradedDb
          .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(afterTables).toEqual(
        expect.arrayContaining([
          'paddle_subscriptions',
          'paddle_customers',
          'paddle_order_meta',
          'paddle_webhook_events',
        ]),
      )

      const afterIndexes = (
        upgradedDb
          .prepare("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(afterIndexes).toEqual(
        expect.arrayContaining([
          'idx_paddle_subscriptions_account',
          'idx_paddle_subscriptions_customer',
          'idx_paddle_customers_account',
          'idx_paddle_order_meta_account',
          'idx_paddle_order_meta_subscription',
        ]),
      )
    } finally {
      upgradedDb.close()
    }

    // 2. Runtime ensureSubscriptionSchema fallback on a 0001..0004 DB also creates all 4 tables + 5 indexes
    const { db: runtimeDb, DB: runtimeDB } = createTemplateDb({ include0005: false })
    try {
      seedSignedInUser(runtimeDb, 'acct_runtime', 0)
      const body = JSON.stringify({
        event_id: 'evt_rt_1',
        event_type: 'subscription.created',
        occurred_at: '2026-12-21T12:00:00Z',
        data: {
          id: 'sub_rt_1',
          status: 'active',
          customer_id: 'ctm_rt_1',
          custom_data: { user_id: 'acct_runtime' },
          items: [{ price: { id: 'pri_month' } }],
        },
      })
      const secret = 'whsec_runtime_ddl'
      const res = await app.request(
        'https://feedfinch.example.com/api/billing/webhook',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Paddle-Signature': signPaddleBody(body, secret),
          },
          body,
        },
        {
          DB: runtimeDB,
          ENVIRONMENT: 'production',
          PADDLE_ENV: 'live',
          PADDLE_WEBHOOK_SECRET: secret,
          PADDLE_MONTHLY_PRICE_ID: 'pri_month',
        },
      )
      expect(res.status).toBe(200)

      const runtimeIndexes = (
        runtimeDb
          .prepare("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(runtimeIndexes).toEqual(
        expect.arrayContaining([
          'idx_paddle_subscriptions_account',
          'idx_paddle_subscriptions_customer',
          'idx_paddle_customers_account',
          'idx_paddle_order_meta_account',
          'idx_paddle_order_meta_subscription',
        ]),
      )
    } finally {
      runtimeDb.close()
    }
  })

  it('TK-2a8cc1961ba2: handles Paddle subscription.trialing with price_id guard, pro=1 grant, and monotonic occurred_at guard', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const { db, DB } = createTemplateDb()
    const origin = 'https://feedfinch.example.com'

    const env = {
      DB,
      ENVIRONMENT: 'production',
      PADDLE_ENV: 'live',
      PADDLE_API_KEY: 'pdl_live_key',
      PADDLE_WEBHOOK_SECRET: 'whsec_trialing_guard',
      PADDLE_CLIENT_TOKEN: 'live_client_tok',
      PADDLE_MONTHLY_PRICE_ID: 'pri_month',
      PADDLE_LIFETIME_PRICE_ID: 'pri_life',
    }

    const sendWebhook = async (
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
          headers: {
            'Content-Type': 'application/json',
            'Paddle-Signature': signPaddleBody(body, env.PADDLE_WEBHOOK_SECRET),
          },
          body,
        },
        env,
      )
    }

    const getPro = (accountId: string) =>
      (db.prepare('SELECT pro FROM accounts WHERE id=?').get(accountId) as { pro: number }).pro
    const getSub = (subId: string) =>
      db
        .prepare('SELECT status, price_id, plan, updated_at FROM paddle_subscriptions WHERE subscription_id=?')
        .get(subId) as { status: string; price_id: string; plan: string; updated_at: string } | undefined

    try {
      const trialCookie = seedSignedInUser(db, 'acct_trial_valid', 0)
      seedSignedInUser(db, 'acct_trial_unknown', 0)
      seedSignedInUser(db, 'acct_trial_ooo', 0)
      seedSignedInUser(db, 'acct_trial_nostatus', 0)

      // 1. Valid monthly price_id -> grants pro = 1 and records status = 'trialing'
      const validRes = await sendWebhook('evt_trial_1', 'subscription.trialing', '2026-12-21T10:00:00Z', {
        id: 'sub_trial_1',
        status: 'trialing',
        customer_id: 'ctm_trial_1',
        custom_data: { user_id: 'acct_trial_valid' },
        current_billing_period: {
          starts_at: '2026-12-21T10:00:00Z',
          ends_at: '2027-01-04T10:00:00Z',
        },
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(validRes.status).toBe(200)
      expect(getPro('acct_trial_valid')).toBe(1)
      expect(getSub('sub_trial_1')).toEqual({
        status: 'trialing',
        price_id: 'pri_month',
        plan: 'pro_monthly',
        updated_at: '2026-12-21T10:00:00.000Z',
      })

      // Exposed via /api/account/me
      const meRes = await app.request(
        `${origin}/api/account/me`,
        { headers: { cookie: trialCookie } },
        env,
      )
      expect(meRes.status).toBe(200)
      expect(await meRes.json()).toMatchObject({
        pro: true,
        subscription: { id: 'sub_trial_1', status: 'trialing', plan: 'pro_monthly' },
      })

      // Also resolves status = 'trialing' even if data.status is omitted
      const noStatusRes = await sendWebhook('evt_trial_nostatus', 'subscription.trialing', '2026-12-21T10:05:00Z', {
        id: 'sub_trial_nostatus',
        customer_id: 'ctm_trial_nostatus',
        custom_data: { user_id: 'acct_trial_nostatus' },
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(noStatusRes.status).toBe(200)
      expect(getPro('acct_trial_nostatus')).toBe(1)
      expect(getSub('sub_trial_nostatus')?.status).toBe('trialing')

      // 2. Unknown price_id -> ignored, pro stays 0, no paddle_subscriptions row
      const badPriceRes = await sendWebhook('evt_trial_bad', 'subscription.trialing', '2026-12-21T10:00:00Z', {
        id: 'sub_trial_bad',
        status: 'trialing',
        customer_id: 'ctm_trial_bad',
        custom_data: { user_id: 'acct_trial_unknown' },
        items: [{ price: { id: 'pri_other' } }],
      })
      expect(badPriceRes.status).toBe(200)
      expect(await badPriceRes.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'unrecognized_price_id',
      })
      expect(getPro('acct_trial_unknown')).toBe(0)
      expect(getSub('sub_trial_bad')).toBeUndefined()

      // 3. Out-of-order older subscription.trialing arriving after newer subscription.canceled -> stays canceled & pro = 0
      const cancelRes = await sendWebhook('evt_ooo_cancel', 'subscription.canceled', '2026-12-21T10:00:10Z', {
        id: 'sub_trial_ooo',
        status: 'canceled',
        customer_id: 'ctm_trial_ooo',
        custom_data: { user_id: 'acct_trial_ooo' },
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(cancelRes.status).toBe(200)
      expect(getPro('acct_trial_ooo')).toBe(0)
      expect(getSub('sub_trial_ooo')?.status).toBe('canceled')

      const staleTrialRes = await sendWebhook('evt_ooo_trial', 'subscription.trialing', '2026-12-21T10:00:01Z', {
        id: 'sub_trial_ooo',
        status: 'trialing',
        customer_id: 'ctm_trial_ooo',
        custom_data: { user_id: 'acct_trial_ooo' },
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(staleTrialRes.status).toBe(200)
      expect(await staleTrialRes.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'stale_event',
      })
      expect(getPro('acct_trial_ooo')).toBe(0)
      expect(getSub('sub_trial_ooo')).toMatchObject({
        status: 'canceled',
        updated_at: '2026-12-21T10:00:10.000Z',
      })
    } finally {
      db.close()
    }
  })
})

describe('v0.2.11 P1 Paddle webhook edge-case fixes', () => {
  it('TK-05f69c6b2293: enforces equal-timestamp terminal/restrictive priority and atomic SQL ON CONFLICT WHERE guard', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const { db, DB } = createTemplateDb()
    const origin = 'https://feedfinch.example.com'

    const env = {
      DB,
      ENVIRONMENT: 'production',
      PADDLE_ENV: 'live',
      PADDLE_API_KEY: 'pdl_live_key',
      PADDLE_WEBHOOK_SECRET: 'whsec_equal_ts_guard',
      PADDLE_CLIENT_TOKEN: 'live_client_tok',
      PADDLE_MONTHLY_PRICE_ID: 'pri_month',
      PADDLE_LIFETIME_PRICE_ID: 'pri_life',
    }

    const sendWebhook = async (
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
          headers: {
            'Content-Type': 'application/json',
            'Paddle-Signature': signPaddleBody(body, env.PADDLE_WEBHOOK_SECRET),
          },
          body,
        },
        env,
      )
    }

    const getPro = (accountId: string) =>
      (db.prepare('SELECT pro FROM accounts WHERE id=?').get(accountId) as { pro: number }).pro
    const getSub = (subId: string) =>
      db
        .prepare('SELECT status, updated_at FROM paddle_subscriptions WHERE subscription_id=?')
        .get(subId) as { status: string; updated_at: string }

    try {
      seedSignedInUser(db, 'acct_tie_fwd', 0)
      seedSignedInUser(db, 'acct_tie_rev', 0)
      seedSignedInUser(db, 'acct_tie_paused', 0)
      seedSignedInUser(db, 'acct_tie_race', 0)

      // 1. Exact Codex replay: created(active, t1) -> canceled(t3) -> updated(active, t3, new event_id)
      //    Must keep status = 'canceled' and pro = 0 (also verifying timezone normalization Z vs +02:00)
      expect(
        (
          await sendWebhook('evt_fwd_1', 'subscription.created', '2026-12-21T10:00:01Z', {
            id: 'sub_tie_fwd',
            status: 'active',
            customer_id: 'ctm_tie_fwd',
            custom_data: { user_id: 'acct_tie_fwd' },
            items: [{ price: { id: 'pri_month' } }],
          })
        ).status,
      ).toBe(200)
      expect(getPro('acct_tie_fwd')).toBe(1)

      expect(
        (
          await sendWebhook('evt_fwd_cancel', 'subscription.canceled', '2026-12-21T10:00:03Z', {
            id: 'sub_tie_fwd',
            status: 'canceled',
            customer_id: 'ctm_tie_fwd',
          })
        ).status,
      ).toBe(200)
      expect(getPro('acct_tie_fwd')).toBe(0)
      expect(getSub('sub_tie_fwd')).toEqual({
        status: 'canceled',
        updated_at: '2026-12-21T10:00:03.000Z',
      })

      const activeTieRes = await sendWebhook(
        'evt_fwd_upd_tie',
        'subscription.updated',
        '2026-12-21T10:00:03Z',
        {
          id: 'sub_tie_fwd',
          status: 'active',
          customer_id: 'ctm_tie_fwd',
          items: [{ price: { id: 'pri_month' } }],
        },
      )
      expect(activeTieRes.status).toBe(200)
      expect(await activeTieRes.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'stale_event',
      })
      expect(getPro('acct_tie_fwd')).toBe(0)
      expect(getSub('sub_tie_fwd')).toEqual({
        status: 'canceled',
        updated_at: '2026-12-21T10:00:03.000Z',
      })

      // Same instant expressed with non-UTC offset (+02:00) must also lose tie to canceled
      const offsetTieRes = await sendWebhook(
        'evt_fwd_upd_offset_tie',
        'subscription.updated',
        '2026-12-21T12:00:03+02:00',
        {
          id: 'sub_tie_fwd',
          status: 'active',
          customer_id: 'ctm_tie_fwd',
          items: [{ price: { id: 'pri_month' } }],
        },
      )
      expect(offsetTieRes.status).toBe(200)
      expect(await offsetTieRes.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'stale_event',
      })
      expect(getPro('acct_tie_fwd')).toBe(0)
      expect(getSub('sub_tie_fwd').status).toBe('canceled')

      // 2. Reversed arrival: created(active, t1) -> updated(active, t3) -> canceled(t3)
      //    Must transition to status = 'canceled' and pro = 0!
      await sendWebhook('evt_rev_1', 'subscription.created', '2026-12-21T10:00:01Z', {
        id: 'sub_tie_rev',
        status: 'active',
        customer_id: 'ctm_tie_rev',
        custom_data: { user_id: 'acct_tie_rev' },
        items: [{ price: { id: 'pri_month' } }],
      })
      await sendWebhook('evt_rev_upd', 'subscription.updated', '2026-12-21T10:00:03Z', {
        id: 'sub_tie_rev',
        status: 'active',
        customer_id: 'ctm_tie_rev',
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(getPro('acct_tie_rev')).toBe(1)

      const revCancelRes = await sendWebhook(
        'evt_rev_cancel',
        'subscription.canceled',
        '2026-12-21T10:00:03.000Z',
        {
          id: 'sub_tie_rev',
          status: 'canceled',
          customer_id: 'ctm_tie_rev',
        },
      )
      expect(revCancelRes.status).toBe(200)
      expect(getPro('acct_tie_rev')).toBe(0)
      expect(getSub('sub_tie_rev')).toEqual({
        status: 'canceled',
        updated_at: '2026-12-21T10:00:03.000Z',
      })

      // 3. Equal timestamp with paused/past_due: active/trialing must NOT overwrite paused at same occurred_at
      await sendWebhook('evt_p_1', 'subscription.created', '2026-12-21T10:00:01Z', {
        id: 'sub_tie_paused',
        status: 'active',
        customer_id: 'ctm_tie_paused',
        custom_data: { user_id: 'acct_tie_paused' },
        items: [{ price: { id: 'pri_month' } }],
      })
      await sendWebhook('evt_p_pause', 'subscription.paused', '2026-12-21T10:00:05Z', {
        id: 'sub_tie_paused',
        status: 'paused',
        customer_id: 'ctm_tie_paused',
      })
      expect(getPro('acct_tie_paused')).toBe(0)

      const pauseTieRes = await sendWebhook(
        'evt_p_upd_tie',
        'subscription.updated',
        '2026-12-21T10:00:05Z',
        {
          id: 'sub_tie_paused',
          status: 'active',
          customer_id: 'ctm_tie_paused',
          items: [{ price: { id: 'pri_month' } }],
        },
      )
      expect(pauseTieRes.status).toBe(200)
      expect(await pauseTieRes.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'stale_event',
      })
      expect(getPro('acct_tie_paused')).toBe(0)
      expect(getSub('sub_tie_paused').status).toBe('paused')

      // Sub-second newer timestamp (.500Z > .000Z) DOES advance past paused cleanly
      const subSecNewerRes = await sendWebhook(
        'evt_p_upd_newer',
        'subscription.updated',
        '2026-12-21T10:00:05.500Z',
        {
          id: 'sub_tie_paused',
          status: 'active',
          customer_id: 'ctm_tie_paused',
          items: [{ price: { id: 'pri_month' } }],
        },
      )
      expect(subSecNewerRes.status).toBe(200)
      expect(getPro('acct_tie_paused')).toBe(1)
      expect(getSub('sub_tie_paused')).toEqual({
        status: 'active',
        updated_at: '2026-12-21T10:00:05.500Z',
      })

      // 4. Concurrent race test: canceled(t3) and updated(active, t3) fired concurrently via Promise.all
      //    Both pass read-side check against t1, exercising the atomic SQL ON CONFLICT ... DO UPDATE ... WHERE guard!
      await sendWebhook('evt_race_1', 'subscription.created', '2026-12-21T10:00:01Z', {
        id: 'sub_tie_race',
        status: 'active',
        customer_id: 'ctm_tie_race',
        custom_data: { user_id: 'acct_tie_race' },
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(getPro('acct_tie_race')).toBe(1)

      const [raceCancel, raceActive] = await Promise.all([
        sendWebhook('evt_race_cancel', 'subscription.canceled', '2026-12-21T10:00:03Z', {
          id: 'sub_tie_race',
          status: 'canceled',
          customer_id: 'ctm_tie_race',
        }),
        sendWebhook('evt_race_active', 'subscription.updated', '2026-12-21T10:00:03Z', {
          id: 'sub_tie_race',
          status: 'active',
          customer_id: 'ctm_tie_race',
          items: [{ price: { id: 'pri_month' } }],
        }),
      ])
      expect(raceCancel.status).toBe(200)
      expect(raceActive.status).toBe(200)
      expect(getSub('sub_tie_race')).toEqual({
        status: 'canceled',
        updated_at: '2026-12-21T10:00:03.000Z',
      })
      expect(getPro('acct_tie_race')).toBe(0)
    } finally {
      db.close()
    }
  })

  it('TK-78300e8f5272: already-bound subscription switching to unrecognized price revokes Pro while preserving Lifetime Pass and ignoring unbound subs', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const { db, DB } = createTemplateDb()
    const origin = 'https://feedfinch.example.com'

    const env = {
      DB,
      ENVIRONMENT: 'production',
      PADDLE_ENV: 'live',
      PADDLE_API_KEY: 'pdl_live_key',
      PADDLE_WEBHOOK_SECRET: 'whsec_price_switch',
      PADDLE_CLIENT_TOKEN: 'live_client_tok',
      PADDLE_MONTHLY_PRICE_ID: 'pri_month',
      PADDLE_LIFETIME_PRICE_ID: 'pri_life',
    }

    const sendWebhook = async (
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
          headers: {
            'Content-Type': 'application/json',
            'Paddle-Signature': signPaddleBody(body, env.PADDLE_WEBHOOK_SECRET),
          },
          body,
        },
        env,
      )
    }

    const getPro = (accountId: string) =>
      (db.prepare('SELECT pro FROM accounts WHERE id=?').get(accountId) as { pro: number }).pro
    const getSub = (subId: string) =>
      db
        .prepare('SELECT status, price_id, updated_at FROM paddle_subscriptions WHERE subscription_id=?')
        .get(subId) as { status: string; price_id: string; updated_at: string } | undefined

    try {
      seedSignedInUser(db, 'acct_switch_only', 0)
      seedSignedInUser(db, 'acct_switch_hybrid', 0)
      seedSignedInUser(db, 'acct_switch_multi', 0)
      seedSignedInUser(db, 'acct_switch_unbound', 0)

      // 1. Exact Codex replay: created(active, pri_month, t1) -> pro = 1 -> updated(active, pri_else, t2) -> pro = 0
      expect(
        (
          await sendWebhook('evt_sw_1', 'subscription.created', '2026-12-21T10:00:01Z', {
            id: 'sub_sw_1',
            status: 'active',
            customer_id: 'ctm_sw_1',
            custom_data: { user_id: 'acct_switch_only' },
            items: [{ price: { id: 'pri_month' } }],
          })
        ).status,
      ).toBe(200)
      expect(getPro('acct_switch_only')).toBe(1)

      // Stale event with pri_else at t0 < t1 must NOT revoke newer valid subscription
      const staleSwitchRes = await sendWebhook(
        'evt_sw_stale',
        'subscription.updated',
        '2026-12-21T09:59:59Z',
        {
          id: 'sub_sw_1',
          status: 'active',
          customer_id: 'ctm_sw_1',
          items: [{ price: { id: 'pri_else' } }],
        },
      )
      expect(staleSwitchRes.status).toBe(200)
      expect(await staleSwitchRes.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'stale_event',
      })
      expect(getPro('acct_switch_only')).toBe(1)

      // Newer t2 switch to pri_else MUST revoke subscription & pro = 0
      const switchRes = await sendWebhook(
        'evt_sw_2',
        'subscription.updated',
        '2026-12-21T10:00:02Z',
        {
          id: 'sub_sw_1',
          status: 'active',
          customer_id: 'ctm_sw_1',
          items: [{ price: { id: 'pri_else' } }],
        },
      )
      expect(switchRes.status).toBe(200)
      expect(getPro('acct_switch_only')).toBe(0)
      expect(getSub('sub_sw_1')).toEqual({
        status: 'revoked',
        price_id: 'pri_else',
        updated_at: '2026-12-21T10:00:02.000Z',
      })

      // Subsequent update back to pri_month at t3 > t2 cleanly restores Pro = 1
      const restoreRes = await sendWebhook(
        'evt_sw_3',
        'subscription.updated',
        '2026-12-21T10:00:03Z',
        {
          id: 'sub_sw_1',
          status: 'active',
          customer_id: 'ctm_sw_1',
          items: [{ price: { id: 'pri_month' } }],
        },
      )
      expect(restoreRes.status).toBe(200)
      expect(getPro('acct_switch_only')).toBe(1)
      expect(getSub('sub_sw_1')).toEqual({
        status: 'active',
        price_id: 'pri_month',
        updated_at: '2026-12-21T10:00:03.000Z',
      })

      // Also revokes on subscription.trialing / subscription.activated with unrecognized price
      const trialSwitchRes = await sendWebhook(
        'evt_sw_4',
        'subscription.trialing',
        '2026-12-21T10:00:04Z',
        {
          id: 'sub_sw_1',
          status: 'trialing',
          customer_id: 'ctm_sw_1',
          items: [{ price: { id: 'pri_other_trial' } }],
        },
      )
      expect(trialSwitchRes.status).toBe(200)
      expect(getPro('acct_switch_only')).toBe(0)
      expect(getSub('sub_sw_1')?.status).toBe('revoked')

      // 2. Hybrid user with valid Lifetime Pass: subscription switching to pri_else revokes sub row,
      //    but preserves accounts.pro = 1 because Lifetime Pass is still valid!
      await sendWebhook('evt_hyb_life', 'transaction.paid', '2026-12-21T10:00:00Z', {
        id: 'txn_sw_life',
        status: 'paid',
        customer_id: 'ctm_sw_hyb',
        custom_data: { user_id: 'acct_switch_hybrid', plan: 'lifetime' },
        details: { totals: { total: '4900' } },
        items: [{ price: { id: 'pri_life' } }],
      })
      await sendWebhook('evt_hyb_sub_1', 'subscription.created', '2026-12-21T10:00:01Z', {
        id: 'sub_sw_hyb',
        status: 'active',
        customer_id: 'ctm_sw_hyb',
        items: [{ price: { id: 'pri_month' } }],
      })
      expect(getPro('acct_switch_hybrid')).toBe(1)

      await sendWebhook('evt_hyb_sub_2', 'subscription.updated', '2026-12-21T10:00:02Z', {
        id: 'sub_sw_hyb',
        status: 'active',
        customer_id: 'ctm_sw_hyb',
        items: [{ price: { id: 'pri_else' } }],
      })
      expect(getSub('sub_sw_hyb')?.status).toBe('revoked')
      expect(getPro('acct_switch_hybrid')).toBe(1)

      // 3. Multi-subscription user: revoking sub_a keeps pro = 1 while sub_b remains active
      await sendWebhook('evt_m_a1', 'subscription.created', '2026-12-21T10:00:01Z', {
        id: 'sub_multi_a',
        status: 'active',
        customer_id: 'ctm_multi',
        custom_data: { user_id: 'acct_switch_multi' },
        items: [{ price: { id: 'pri_month' } }],
      })
      await sendWebhook('evt_m_b1', 'subscription.created', '2026-12-21T10:00:01Z', {
        id: 'sub_multi_b',
        status: 'active',
        customer_id: 'ctm_multi',
        custom_data: { user_id: 'acct_switch_multi' },
        items: [{ price: { id: 'pri_month' } }],
      })
      await sendWebhook('evt_m_a2', 'subscription.activated', '2026-12-21T10:00:02Z', {
        id: 'sub_multi_a',
        status: 'active',
        customer_id: 'ctm_multi',
        items: [{ price: { id: 'pri_else' } }],
      })
      expect(getSub('sub_multi_a')?.status).toBe('revoked')
      expect(getSub('sub_multi_b')?.status).toBe('active')
      expect(getPro('acct_switch_multi')).toBe(1)

      // 4. Unbound / first-time subscription with pri_else is still ignored cleanly
      const unboundRes = await sendWebhook(
        'evt_unbound_1',
        'subscription.updated',
        '2026-12-21T10:00:01Z',
        {
          id: 'sub_unbound_new',
          status: 'active',
          customer_id: 'ctm_unbound',
          custom_data: { user_id: 'acct_switch_unbound' },
          items: [{ price: { id: 'pri_else' } }],
        },
      )
      expect(unboundRes.status).toBe(200)
      expect(await unboundRes.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'unrecognized_price_id',
      })
      expect(getPro('acct_switch_unbound')).toBe(0)
      expect(getSub('sub_unbound_new')).toBeUndefined()
    } finally {
      db.close()
    }
  })
})

describe('v0.2.13 TK-342daec3dc25 & TK-5b8fd7871f84: undefined .first() normalization & active_plan / billing-page.js labels', () => {
  it('TK-342daec3dc25: subscription.created / trialing / canceled return 200 cleanly when DB adapter .first() returns undefined instead of null', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const migrationsDir = resolve(resolveTemplatesDir(), 'tool-first', 'database', 'migrations')
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON;')
    for (const file of [
      '0001_init.sql',
      '0002_accounts.sql',
      '0003_commerce.sql',
      '0004_user_center.sql',
      '0005_paddle_subscriptions.sql',
    ]) {
      db.exec(readFileSync(join(migrationsDir, file), 'utf8'))
    }

    // Raw node:sqlite shim whose .first() returns `undefined` (NOT `null`) when no row matches
    const undefinedFirstDB = {
      prepare(sql: string) {
        const stmt = db.prepare(sql)
        return {
          bind(...args: unknown[]) {
            return {
              run: async () => stmt.run(...(args as never[])),
              first: async () => stmt.get(...(args as never[])),
              all: async () => ({ results: stmt.all(...(args as never[])) }),
            }
          },
        }
      },
      batch: async (list: Array<{ run(): Promise<unknown> }>) => {
        const out = []
        for (const s of list) out.push(await s.run())
        return out
      },
    }

    const origin = 'https://ecommercereturn.example.com'
    const env = {
      DB: undefinedFirstDB,
      ENVIRONMENT: 'production',
      PADDLE_ENV: 'live',
      PADDLE_API_KEY: 'pdl_live_key',
      PADDLE_WEBHOOK_SECRET: 'whsec_undef_first',
      PADDLE_CLIENT_TOKEN: 'live_client_tok',
      PADDLE_MONTHLY_PRICE_ID: 'pri_month',
      PADDLE_LIFETIME_PRICE_ID: 'pri_life',
    }

    const sendWebhook = async (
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
          headers: {
            'Content-Type': 'application/json',
            'Paddle-Signature': signPaddleBody(body, env.PADDLE_WEBHOOK_SECRET),
          },
          body,
        },
        env,
      )
    }

    const getPro = (accountId: string) =>
      (db.prepare('SELECT pro FROM accounts WHERE id=?').get(accountId) as { pro: number }).pro

    try {
      seedSignedInUser(db, 'acct_undef_1', 0)
      seedSignedInUser(db, 'acct_undef_2', 0)

      // 1. subscription.created with no existing row in paddle_subscriptions (previously threw TypeError 500!)
      const createdRes = await sendWebhook(
        'evt_u_created',
        'subscription.created',
        '2026-12-21T10:00:01Z',
        {
          id: 'sub_u_1',
          status: 'active',
          customer_id: 'ctm_u_1',
          custom_data: { user_id: 'acct_undef_1' },
          items: [{ price: { id: 'pri_month' } }],
        },
      )
      expect(createdRes.status).toBe(200)
      expect(getPro('acct_undef_1')).toBe(1)

      // 2. subscription.trialing on brand-new unbound subscription (also exercises existingSub === undefined path)
      const trialingRes = await sendWebhook(
        'evt_u_trialing',
        'subscription.trialing',
        '2026-12-21T10:00:02Z',
        {
          id: 'sub_u_trial',
          status: 'trialing',
          customer_id: 'ctm_u_2',
          custom_data: { user_id: 'acct_undef_2' },
          items: [{ price: { id: 'pri_month' } }],
        },
      )
      expect(trialingRes.status).toBe(200)
      expect(getPro('acct_undef_2')).toBe(1)

      // 3. subscription.canceled on existing subscription AND on unseen subscription
      const cancelExistingRes = await sendWebhook(
        'evt_u_cancel_1',
        'subscription.canceled',
        '2026-12-21T10:00:03Z',
        {
          id: 'sub_u_1',
          status: 'canceled',
          customer_id: 'ctm_u_1',
        },
      )
      expect(cancelExistingRes.status).toBe(200)
      expect(getPro('acct_undef_1')).toBe(0)

      const cancelUnseenRes = await sendWebhook(
        'evt_u_cancel_unseen',
        'subscription.canceled',
        '2026-12-21T10:00:04Z',
        {
          id: 'sub_u_never_existed',
          status: 'canceled',
          customer_id: 'ctm_u_1',
        },
      )
      expect(cancelUnseenRes.status).toBe(200)
      expect(await cancelUnseenRes.json()).toEqual({
        ok: true,
        ignored: true,
        reason: 'unrecognized_price_id',
      })

      // 4. Verify template's own commerce.test.mjs normalizes first() with ?? null and tests subscription lifecycle
      const templateTestSrc = readFileSync(
        resolve(resolveTemplatesDir(), 'tool-first', 'tests', 'commerce.test.mjs'),
        'utf8',
      )
      expect(templateTestSrc).toContain('first: () => s.get(...args) ?? null')
      expect(templateTestSrc).toContain('subscription.created')
      expect(templateTestSrc).toContain('subscription.trialing')
      expect(templateTestSrc).toContain('subscription.canceled')
    } finally {
      db.close()
    }
  })

  it('TK-5b8fd7871f84: supports custom plan labels, exposes active_plan in /api/auth/status & /api/account/me, and billing-page.js distinguishes Current Plan vs Included in your Pro', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const { db, DB } = createTemplateDb()
    const origin = 'https://ecommercereturn.example.com'

    const customLabelEnv = {
      DB,
      ENVIRONMENT: 'sandbox',
      PADDLE_ENV: 'sandbox',
      PADDLE_API_KEY: 'pdl_sbx_key',
      PADDLE_WEBHOOK_SECRET: 'whsec_labels',
      PADDLE_CLIENT_TOKEN: 'test_client_tok',
      PADDLE_MONTHLY_PRICE_ID: 'pri_month_sbx',
      PADDLE_LIFETIME_PRICE_ID: 'pri_life_sbx',
      PADDLE_MONTHLY_PLAN_LABEL: 'Merchant Pro Monthly',
      PADDLE_LIFETIME_PLAN_LABEL: 'Founder Lifetime Pass',
    }

    const sendWebhook = async (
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
          headers: {
            'Content-Type': 'application/json',
            'Paddle-Signature': signPaddleBody(body, customLabelEnv.PADDLE_WEBHOOK_SECRET),
          },
          body,
        },
        customLabelEnv,
      )
    }

    // Minimal DOM harness to execute the real templates/tool-first/public/js/billing-page.js script
    const runBillingPageWithState = async (authPayload: Record<string, unknown>) => {
      // v0.2.16: billing-page.js is a shim over @aisaaskit/kit/billing-ui; drive the kit module directly
      const billingUi = (await import(join(kitDistDir, 'billing-ui.js'))) as {
        mountBillingPage: (opts: Record<string, unknown>) => { ready: Promise<unknown> }
      }

      interface MockElement {
        id?: string
        textContent: string
        hidden: boolean
        disabled: boolean
        dataset: Record<string, string>
        children?: Record<string, MockElement>
        querySelector: (selector: string) => MockElement | null
        addEventListener: (event: string, fn: () => void) => void
      }

      const makeEl = (
        opts: Partial<MockElement> & { textContent?: string } = {},
      ): MockElement => {
        const children = opts.children ?? {}
        return {
          id: opts.id,
          textContent: opts.textContent ?? '',
          hidden: opts.hidden ?? false,
          disabled: opts.disabled ?? false,
          dataset: { ...(opts.dataset ?? {}) },
          children,
          querySelector(selector: string) {
            return children[selector] ?? null
          },
          addEventListener() {
            // no-op in render verification harness
          },
        }
      }

      const planStatusEl = makeEl({ id: 'billing-current-plan', textContent: 'Loading…' })
      const envBadgeEl = makeEl({ id: 'billing-env-badge' })
      const guestPromptEl = makeEl({ id: 'billing-guest-prompt', hidden: true })
      const sandboxPanel = makeEl({ id: 'sandbox-rehearsal', hidden: true })
      const activateBtn = makeEl({ id: 'sandbox-activate-btn' })
      const refundBtn = makeEl({ id: 'sandbox-refund-btn' })
      const messageEl = makeEl({ id: 'billing-message', hidden: true })
      const navProBadge = makeEl({ id: 'nav-pro-badge', hidden: true })
      const navUpgradeLink = makeEl({ id: 'nav-upgrade-link', hidden: false })

      const monthlyBtn = makeEl({
        textContent: 'Upgrade to Pro Monthly',
        dataset: { checkoutPlan: 'pro_monthly' },
      })
      const lifetimeBtn = makeEl({
        textContent: 'Buy Lifetime Pass',
        dataset: { checkoutPlan: 'lifetime' },
      })

      const monthlyTitle = makeEl({ textContent: 'Pro Monthly' })
      const monthlyBadge = makeEl({ textContent: 'Not configured', hidden: true })
      const monthlyCard = makeEl({
        dataset: { planCard: 'pro_monthly' },
        children: {
          h2: monthlyTitle,
          '[data-plan-badge="pro_monthly"]': monthlyBadge,
        },
      })

      const lifetimeTitle = makeEl({ textContent: 'Lifetime Pass' })
      const lifetimeBadge = makeEl({ textContent: 'Not configured', hidden: true })
      const lifetimeCard = makeEl({
        dataset: { planCard: 'lifetime' },
        children: {
          h2: lifetimeTitle,
          '[data-plan-badge="lifetime"]': lifetimeBadge,
        },
      })

      const byId: Record<string, MockElement> = {
        'billing-message': messageEl,
        'billing-current-plan': planStatusEl,
        'billing-env-badge': envBadgeEl,
        'billing-guest-prompt': guestPromptEl,
        'sandbox-rehearsal': sandboxPanel,
        'sandbox-activate-btn': activateBtn,
        'sandbox-refund-btn': refundBtn,
        'nav-pro-badge': navProBadge,
        'nav-upgrade-link': navUpgradeLink,
      }

      const mockDocument = {
        getElementById: (id: string) => byId[id] ?? null,
        querySelectorAll: (selector: string) => {
          if (selector === '[data-checkout-plan]') return [monthlyBtn, lifetimeBtn]
          if (selector === '[data-plan-card]') return [monthlyCard, lifetimeCard]
          return []
        },
      }

      await billingUi.mountBillingPage({
        document: mockDocument,
        window: { location: { assign: vi.fn() } },
        fetch: vi.fn(async () => ({
          ok: true,
          json: async () => authPayload,
        })),
      }).ready

      return {
        planStatusEl,
        monthlyBtn,
        lifetimeBtn,
        monthlyTitle,
        lifetimeTitle,
      }
    }

    try {
      // 1. Default labels when env vars are omitted or whitespace-only
      const defaultPlans = commerce.getAvailablePlans({
        ENVIRONMENT: 'local',
        PADDLE_MONTHLY_PLAN_LABEL: '   ',
        PADDLE_LIFETIME_PLAN_LABEL: '',
      })
      expect(defaultPlans.map((p) => ({ id: p.id, label: p.label }))).toEqual([
        { id: 'pro_monthly', label: 'Pro Monthly' },
        { id: 'lifetime', label: 'Lifetime Pass' },
      ])

      // 2. Custom labels exposed via getAvailablePlans, /api/billing/config, and /api/auth/status
      const customPlans = commerce.getAvailablePlans(customLabelEnv)
      expect(customPlans.map((p) => ({ id: p.id, label: p.label }))).toEqual([
        { id: 'pro_monthly', label: 'Merchant Pro Monthly' },
        { id: 'lifetime', label: 'Founder Lifetime Pass' },
      ])

      const cfgJson = (await (
        await app.request(`${origin}/api/billing/config`, {}, customLabelEnv)
      ).json()) as { available_plans: Array<{ id: string; label: string }> }
      expect(cfgJson.available_plans.map((p) => p.label)).toEqual([
        'Merchant Pro Monthly',
        'Founder Lifetime Pass',
      ])

      // 3. Free signed-in user: active_plan is null; both buttons enabled with default labels
      const monthlyCookie = seedSignedInUser(db, 'acct_plan_monthly', 0)
      const lifetimeCookie = seedSignedInUser(db, 'acct_plan_lifetime', 0)
      const manualProCookie = seedSignedInUser(db, 'acct_plan_unknown', 1)

      const freeStatus = (await (
        await app.request(
          `${origin}/api/auth/status`,
          { headers: { cookie: monthlyCookie } },
          customLabelEnv,
        )
      ).json()) as Record<string, unknown>
      expect(freeStatus.active_plan).toBeNull()
      expect((freeStatus.account as Record<string, unknown>).active_plan).toBeNull()

      const freeUi = await runBillingPageWithState(freeStatus)
      expect(freeUi.monthlyTitle.textContent).toBe('Merchant Pro Monthly')
      expect(freeUi.lifetimeTitle.textContent).toBe('Founder Lifetime Pass')
      expect(freeUi.monthlyBtn.disabled).toBe(false)
      expect(freeUi.monthlyBtn.textContent).toBe('Upgrade to Pro Monthly')
      expect(freeUi.lifetimeBtn.disabled).toBe(false)
      expect(freeUi.lifetimeBtn.textContent).toBe('Buy Lifetime Pass')

      // 4. Monthly subscriber: active_plan = 'pro_monthly'; ONLY monthly is 'Current Plan', lifetime is 'Included in your Pro'
      expect(
        (
          await sendWebhook('evt_lbl_m1', 'subscription.created', '2026-12-21T10:00:01Z', {
            id: 'sub_lbl_m1',
            status: 'active',
            customer_id: 'ctm_lbl_m1',
            custom_data: { user_id: 'acct_plan_monthly' },
            items: [{ price: { id: 'pri_month_sbx' } }],
          })
        ).status,
      ).toBe(200)

      const monthlyStatus = (await (
        await app.request(
          `${origin}/api/auth/status`,
          { headers: { cookie: monthlyCookie } },
          customLabelEnv,
        )
      ).json()) as Record<string, unknown>
      expect(monthlyStatus.pro).toBe(true)
      expect(monthlyStatus.active_plan).toBe('pro_monthly')
      expect((monthlyStatus.account as Record<string, unknown>).active_plan).toBe('pro_monthly')

      const monthlyMe = (await (
        await app.request(
          `${origin}/api/account/me`,
          { headers: { cookie: monthlyCookie } },
          customLabelEnv,
        )
      ).json()) as Record<string, unknown>
      expect(monthlyMe.active_plan).toBe('pro_monthly')
      expect((monthlyMe.account as Record<string, unknown>).active_plan).toBe('pro_monthly')

      const monthlyUi = await runBillingPageWithState(monthlyStatus)
      expect(monthlyUi.planStatusEl.textContent).toBe(
        'Current plan: Merchant Pro Monthly (Active)',
      )
      expect(monthlyUi.monthlyBtn.disabled).toBe(true)
      expect(monthlyUi.monthlyBtn.textContent).toBe('Current Plan')
      expect(monthlyUi.lifetimeBtn.disabled).toBe(true)
      expect(monthlyUi.lifetimeBtn.textContent).toBe('Included in your Pro')

      // 5. Lifetime Pass owner (even after a canceled subscription): active_plan = 'lifetime'; ONLY lifetime is 'Current Plan'
      expect(
        (
          await sendWebhook('evt_lbl_l1', 'transaction.paid', '2026-12-21T10:00:01Z', {
            id: 'txn_lbl_life_1',
            status: 'paid',
            customer_id: 'ctm_lbl_l1',
            custom_data: { user_id: 'acct_plan_lifetime', plan: 'lifetime' },
            details: { totals: { total: '4900' } },
            items: [{ price: { id: 'pri_life_sbx' } }],
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await sendWebhook('evt_lbl_l_sub_1', 'subscription.created', '2026-12-21T10:00:02Z', {
            id: 'sub_lbl_l1',
            status: 'active',
            customer_id: 'ctm_lbl_l1',
            items: [{ price: { id: 'pri_month_sbx' } }],
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await sendWebhook('evt_lbl_l_sub_2', 'subscription.canceled', '2026-12-21T10:00:03Z', {
            id: 'sub_lbl_l1',
            status: 'canceled',
            customer_id: 'ctm_lbl_l1',
          })
        ).status,
      ).toBe(200)

      const lifetimeStatus = (await (
        await app.request(
          `${origin}/api/auth/status`,
          { headers: { cookie: lifetimeCookie } },
          customLabelEnv,
        )
      ).json()) as Record<string, unknown>
      expect(lifetimeStatus.pro).toBe(true)
      expect(lifetimeStatus.active_plan).toBe('lifetime')

      const lifetimeMe = (await (
        await app.request(
          `${origin}/api/account/me`,
          { headers: { cookie: lifetimeCookie } },
          customLabelEnv,
        )
      ).json()) as Record<string, unknown>
      expect(lifetimeMe.active_plan).toBe('lifetime')

      const lifetimeUi = await runBillingPageWithState(lifetimeStatus)
      expect(lifetimeUi.planStatusEl.textContent).toBe(
        'Current plan: Founder Lifetime Pass (Active)',
      )
      expect(lifetimeUi.monthlyBtn.disabled).toBe(true)
      expect(lifetimeUi.monthlyBtn.textContent).toBe('Included in your Pro')
      expect(lifetimeUi.lifetimeBtn.disabled).toBe(true)
      expect(lifetimeUi.lifetimeBtn.textContent).toBe('Current Plan')

      // 6. Pro user with unknown active_plan (manual pro=1, no order/sub): NEVER labels both 'Current Plan'
      const unknownStatus = (await (
        await app.request(
          `${origin}/api/auth/status`,
          { headers: { cookie: manualProCookie } },
          customLabelEnv,
        )
      ).json()) as Record<string, unknown>
      expect(unknownStatus.pro).toBe(true)
      expect(unknownStatus.active_plan).toBeNull()

      const unknownUi = await runBillingPageWithState(unknownStatus)
      expect(unknownUi.planStatusEl.textContent).toBe('Current plan: PRO (Active)')
      expect(unknownUi.monthlyBtn.disabled).toBe(true)
      expect(unknownUi.monthlyBtn.textContent).toBe('Included in your Pro')
      expect(unknownUi.lifetimeBtn.disabled).toBe(true)
      expect(unknownUi.lifetimeBtn.textContent).toBe('Included in your Pro')
    } finally {
      db.close()
    }
  })
})
