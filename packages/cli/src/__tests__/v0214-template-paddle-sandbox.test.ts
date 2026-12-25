import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveTemplatesDir } from '../core/constants.js'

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

function createTemplateDb() {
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

async function loadCommerceModule() {
  const commercePath = resolve(resolveTemplatesDir(), 'tool-first', 'server', 'commerce.ts')
  return (await import(commercePath)) as {
    registerCommerce: (app: unknown) => void
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('v0.2.14 TK-11a65dc0cd67 & TK-a9683b248525: Paddle sandbox unapproved domain fallback & sanitized diagnostics', () => {
  it('TK-11a65dc0cd67: retries without checkout.url in sandbox on transaction_checkout_url_domain_is_not_approved and returns checkout_url_fallback=true', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const { db, DB } = createTemplateDb()
    const origin = 'https://demo-app-sandbox.workers.dev'

    try {
      const cookie = seedSignedInUser(db, 'acct_sbx_user', 0)
      const sandboxEnv = {
        DB,
        ENVIRONMENT: 'sandbox',
        PADDLE_ENV: 'sandbox',
        PADDLE_API_KEY: 'pdl_sdbx_apikey_secret_999',
        PADDLE_WEBHOOK_SECRET: 'pdl_ntfset_secret_888',
        PADDLE_CLIENT_TOKEN: 'test_client_tok_777',
        PADDLE_MONTHLY_PRICE_ID: 'pri_sbx_monthly',
      }

      const sentPayloads: Array<Record<string, unknown>> = []
      const fetchMock = vi.fn(async (url: string, opts?: RequestInit) => {
        expect(url).toBe('https://sandbox-api.paddle.com/transactions')
        const body = JSON.parse(String(opts?.body)) as Record<string, unknown>
        sentPayloads.push(body)

        if (sentPayloads.length === 1) {
          expect(body.checkout).toEqual({ url: `${origin}/api/billing/pay` })
          return Response.json(
            {
              error: {
                type: 'request_error',
                code: 'transaction_checkout_url_domain_is_not_approved',
                detail: 'The checkout URL domain demo-app-sandbox.workers.dev is not approved.',
              },
            },
            { status: 400 },
          )
        }

        // Second call must omit checkout field entirely
        expect('checkout' in body).toBe(false)
        expect(body.items).toEqual([{ price_id: 'pri_sbx_monthly', quantity: 1 }])
        expect(body.custom_data).toMatchObject({
          user_id: 'acct_sbx_user',
          plan: 'pro_monthly',
        })
        return Response.json({
          data: {
            id: 'txn_01sbxfallback',
            checkout: {
              url: 'https://sandbox-buy.paddle.com/checkout?_ptxn=txn_01sbxfallback',
            },
          },
        })
      })
      vi.stubGlobal('fetch', fetchMock)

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
      expect(fetchMock).toHaveBeenCalledTimes(2)
      const json = (await res.json()) as Record<string, unknown>
      expect(json).toMatchObject({
        transaction_id: 'txn_01sbxfallback',
        checkout_url: 'https://sandbox-buy.paddle.com/checkout?_ptxn=txn_01sbxfallback',
        checkout_url_fallback: true,
        fallback_reason: 'unapproved_sandbox_domain',
        plan: 'pro_monthly',
      })
      expect(String(json.url)).toContain('/api/billing/pay?')
      expect(String(json.url)).toContain('_ptxn=txn_01sbxfallback')
      expect(String(json.url)).toContain('fallback=1')

      // Verify D1 pending order is persisted
      const orderRow = db
        .prepare('SELECT transaction_id, account, price_id, status FROM paddle_orders WHERE transaction_id=?')
        .get('txn_01sbxfallback') as {
        transaction_id: string
        account: string
        price_id: string
        status: string
      }
      expect(orderRow).toEqual({
        transaction_id: 'txn_01sbxfallback',
        account: 'acct_sbx_user',
        price_id: 'pri_sbx_monthly',
        status: 'pending',
      })

      // Verify /api/billing/pay embeds fallback data attributes safely and rejects untrusted checkout_url
      const payRes = await app.request(String(json.url), { headers: { cookie } }, sandboxEnv)
      expect(payRes.status).toBe(200)
      const payHtml = await payRes.text()
      expect(payHtml).toContain('data-transaction-id="txn_01sbxfallback"')
      expect(payHtml).toContain('data-checkout-url-fallback="true"')
      expect(payHtml).toContain(
        'data-checkout-url="https://sandbox-buy.paddle.com/checkout?_ptxn=txn_01sbxfallback"',
      )

      const evilPayRes = await app.request(
        `${origin}/api/billing/pay?_ptxn=txn_01sbxfallback&fallback=1&checkout_url=${encodeURIComponent('https://evil.example.com/phish')}`,
        { headers: { cookie } },
        sandboxEnv,
      )
      expect(evilPayRes.status).toBe(200)
      const evilPayHtml = await evilPayRes.text()
      expect(evilPayHtml).not.toContain('evil.example.com')
      expect(evilPayHtml).not.toContain('data-checkout-url=')
    } finally {
      db.close()
    }
  })

  it('TK-11a65dc0cd67: retries in sandbox when 400 detail mentions checkout.url / domain not approved even without exact error.code, and handles missing hosted checkout.url', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const { db, DB } = createTemplateDb()
    const origin = 'https://preview-branch.workers.dev'

    try {
      const cookie = seedSignedInUser(db, 'acct_sbx_detail', 0)
      const sandboxEnv = {
        DB,
        ENVIRONMENT: 'sandbox',
        PADDLE_ENV: 'sandbox',
        PADDLE_API_KEY: 'pdl_sdbx_apikey_detail',
        PADDLE_WEBHOOK_SECRET: 'whsec_detail',
        PADDLE_CLIENT_TOKEN: 'test_detail_tok',
        PADDLE_PRICE_ID: 'pri_sbx_detail',
      }

      let callCount = 0
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, opts?: RequestInit) => {
          callCount += 1
          const body = JSON.parse(String(opts?.body)) as Record<string, unknown>
          if (callCount === 1) {
            return Response.json(
              {
                error: {
                  type: 'request_error',
                  code: 'bad_request',
                  detail: 'Validation error',
                  errors: [{ field: 'checkout.url', message: 'domain is not approved' }],
                },
              },
              { status: 400 },
            )
          }
          expect('checkout' in body).toBe(false)
          return Response.json({ data: { id: 'txn_01sbxnodflt' } })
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
      expect(callCount).toBe(2)
      const json = (await res.json()) as Record<string, unknown>
      expect(json).toMatchObject({
        transaction_id: 'txn_01sbxnodflt',
        checkout_url: null,
        checkout_url_fallback: true,
        fallback_reason: 'unapproved_sandbox_domain',
      })
    } finally {
      db.close()
    }
  })

  it('does NOT silently bypass unapproved domain in production and returns sanitized paddle_error_code + paddle_status', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const { db, DB } = createTemplateDb()
    const origin = 'https://prod-app.example.com'

    try {
      const cookie = seedSignedInUser(db, 'acct_prod_user', 0)
      const prodEnv = {
        DB,
        ENVIRONMENT: 'production',
        PADDLE_ENV: 'live',
        PADDLE_API_KEY: 'pdl_live_apikey_supersecret_001',
        PADDLE_WEBHOOK_SECRET: 'pdl_ntfset_prodsecret_002',
        PADDLE_CLIENT_TOKEN: 'live_client_tok_003',
        PADDLE_MONTHLY_PRICE_ID: 'pri_live_monthly',
      }

      const fetchMock = vi.fn(async (url: string) => {
        expect(url).toBe('https://api.paddle.com/transactions')
        return Response.json(
          {
            error: {
              type: 'request_error',
              code: 'transaction_checkout_url_domain_is_not_approved',
              detail: 'The checkout URL domain prod-app.example.com is not approved.',
            },
          },
          { status: 400 },
        )
      })
      vi.stubGlobal('fetch', fetchMock)

      const res = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_monthly' }),
        },
        prodEnv,
      )

      expect(res.status).toBe(502)
      // Must NEVER silently retry in production
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const json = (await res.json()) as Record<string, unknown>
      expect(json).toMatchObject({
        code: 'PADDLE_CHECKOUT_FAILED',
        paddle_status: 400,
        paddle_error_code: 'transaction_checkout_url_domain_is_not_approved',
        paddle_error_type: 'request_error',
      })
      expect(String(json.error)).toContain('transaction_checkout_url_domain_is_not_approved')
      expect(String(json.paddle_error_detail)).toContain('not approved')
    } finally {
      db.close()
    }
  })

  it('TK-a9683b248525: preserves sanitized paddle_error_code and paddle_status across upstream 400/403/500 without leaking secrets', async () => {
    const commerce = await loadCommerceModule()
    const app = new MiniHonoApp()
    commerce.registerCommerce(app)
    const { db, DB } = createTemplateDb()
    const origin = 'https://diag-app.workers.dev'

    try {
      const cookie = seedSignedInUser(db, 'acct_diag', 0)
      const env = {
        DB,
        ENVIRONMENT: 'sandbox',
        PADDLE_ENV: 'sandbox',
        PADDLE_API_KEY: 'pdl_sdbx_apikey_do_not_leak_abc123',
        PADDLE_WEBHOOK_SECRET: 'whsec_do_not_leak_xyz789',
        PADDLE_CLIENT_TOKEN: 'test_client_secret_token_456',
        PADDLE_MONTHLY_PRICE_ID: 'pri_sbx_diag',
      }

      const cases = [
        {
          status: 400,
          code: 'transaction_price_not_found',
          type: 'request_error',
          detail:
            'Price pri_sbx_diag not found for Bearer pdl_sdbx_apikey_do_not_leak_abc123 with token test_client_secret_token_456',
        },
        {
          status: 403,
          code: 'forbidden',
          type: 'request_error',
          detail:
            'API key pdl_sdbx_apikey_do_not_leak_abc123 lacks transaction:write scope (secret whsec_do_not_leak_xyz789)',
        },
        {
          status: 500,
          code: 'internal_error',
          type: 'api_error',
          detail:
            'Upstream failure processing apikey_extra_secret_99999 and sk_live_should_redact_88888',
        },
      ]

      for (const tc of cases) {
        const fetchMock = vi.fn(async () =>
          Response.json(
            {
              error: {
                type: tc.type,
                code: tc.code,
                detail: tc.detail,
              },
            },
            { status: tc.status },
          ),
        )
        vi.stubGlobal('fetch', fetchMock)

        const res = await app.request(
          `${origin}/api/billing/checkout`,
          {
            method: 'POST',
            headers: { origin, cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ plan: 'pro_monthly' }),
          },
          env,
        )

        expect(res.status, `status=${tc.status}`).toBe(502)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const rawResponseText = await res.text()
        const json = JSON.parse(rawResponseText) as Record<string, unknown>

        expect(json.paddle_status).toBe(tc.status)
        expect(json.paddle_error_code).toBe(tc.code)
        expect(json.paddle_error_type).toBe(tc.type)
        expect(typeof json.paddle_error_detail).toBe('string')
        expect(String(json.paddle_error_detail)).toContain('[REDACTED]')

        // Ensure zero secrets leaked anywhere in response
        expect(rawResponseText).not.toContain(env.PADDLE_API_KEY)
        expect(rawResponseText).not.toContain(env.PADDLE_WEBHOOK_SECRET)
        expect(rawResponseText).not.toContain(env.PADDLE_CLIENT_TOKEN)
        expect(rawResponseText).not.toContain('apikey_extra_secret_99999')
        expect(rawResponseText).not.toContain('sk_live_should_redact_88888')
      }

      // Also verify sandbox retry failure surfaces the retry's sanitized error code + status
      let retrySeq = 0
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          retrySeq += 1
          if (retrySeq === 1) {
            return Response.json(
              {
                error: {
                  type: 'request_error',
                  code: 'transaction_checkout_url_domain_is_not_approved',
                  detail: 'Domain not approved',
                },
              },
              { status: 400 },
            )
          }
          return Response.json(
            {
              error: {
                type: 'request_error',
                code: 'transaction_default_checkout_url_not_set',
                detail: 'Set a default payment link in Paddle sandbox settings.',
              },
            },
            { status: 400 },
          )
        }),
      )

      const retryFailRes = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_monthly' }),
        },
        env,
      )
      expect(retryFailRes.status).toBe(502)
      expect(retrySeq).toBe(2)
      const retryFailJson = (await retryFailRes.json()) as Record<string, unknown>
      expect(retryFailJson).toMatchObject({
        paddle_status: 400,
        paddle_error_code: 'transaction_default_checkout_url_not_set',
      })
    } finally {
      db.close()
    }
  })

  it('paddle-pay.js opens Paddle.Checkout.open({ transactionId }) on checkout_url_fallback even with ?_ptxn, redirects when Paddle.js is absent, and surfaces sanitized paddle_error_code', async () => {
    // v0.2.16: /js/paddle-pay.js is a shim calling mountPaddlePay() from @aisaaskit/kit/billing-ui
    const shimSrc = readFileSync(
      resolve(resolveTemplatesDir(), 'tool-first', 'public', 'js', 'paddle-pay.js'),
      'utf8',
    )
    expect(shimSrc).toContain("import { mountPaddlePay } from './aisaas-billing-ui.js'")
    type Payload = Record<string, unknown>
    const billingUi = (await import(join(kitDistDir, 'billing-ui.js'))) as {
      mountPaddlePay: (opts: Payload) => Promise<unknown>
      openPaddleCheckout: (payload: Payload, opts: Payload) => Payload
      reportPaddleCheckoutError: (payload: Payload, root: unknown, opts: Payload) => Payload
    }

    interface MockStatusNode {
      textContent: string
      attrs: Record<string, string>
      setAttribute(name: string, value: string): void
    }

    const runPaddlePayScript = async (opts: {
      dataset: Record<string, string>
      search?: string
      paddle?: Record<string, unknown>
    }) => {
      const statusNode: MockStatusNode = {
        textContent: 'Paddle checkout is opening automatically.',
        attrs: {},
        setAttribute(name: string, value: string) {
          this.attrs[name] = value
        },
      }
      const rootEl = {
        id: 'paddle-pay',
        dataset: opts.dataset,
        querySelector(sel: string) {
          return sel === '[data-paddle-status]' ? statusNode : null
        },
        appendChild() {},
      }
      const assignedUrls: string[] = []
      const consoleErrors: unknown[][] = []
      const win: Record<string, unknown> = {
        location: {
          origin: 'https://demo-app-sandbox.workers.dev',
          search: opts.search ?? '?_ptxn=txn_01sbxfallback&fallback=1',
          assign: (u: string) => assignedUrls.push(u),
        },
      }
      if (opts.paddle !== undefined) {
        win.Paddle = opts.paddle
      }

      const sandbox = {
        window: win,
        document: {
          getElementById: (id: string) => (id === 'paddle-pay' ? rootEl : null),
          createElement: () => statusNode,
        },
        URL,
        URLSearchParams,
        console: {
          error: (...args: unknown[]) => consoleErrors.push(args),
        },
      }

      const env = { document: sandbox.document, window: win, console: sandbox.console }
      await billingUi.mountPaddlePay(env)
      return {
        win,
        statusNode,
        assignedUrls,
        consoleErrors,
        api: {
          openPaddleCheckoutResult: (payload: Payload, options?: Payload) =>
            billingUi.openPaddleCheckout(payload, { ...env, ...options }),
          reportPaddleCheckoutError: (payload: Payload, root?: unknown) =>
            billingUi.reportPaddleCheckoutError(payload, root, env),
        } as {
          openPaddleCheckoutResult: (
            payload: Record<string, unknown>,
            options?: Record<string, unknown>,
          ) => Record<string, unknown>
          reportPaddleCheckoutError: (
            payload: Record<string, unknown>,
            root?: unknown,
          ) => Record<string, unknown>
        },
        rootEl,
      }
    }

    // 1. Paddle.js loaded + checkout_url_fallback=true + ?_ptxn in URL -> MUST explicitly call Paddle.Checkout.open({ transactionId })
    const envSetCalls: string[] = []
    const initCalls: unknown[] = []
    const openCalls: unknown[] = []
    const loadedRun = await runPaddlePayScript({
      dataset: {
        clientToken: 'test_client_tok_777',
        transactionId: 'txn_01sbxfallback',
        paddleEnv: 'sandbox',
        successUrl: 'https://demo-app-sandbox.workers.dev/account',
        checkoutUrlFallback: 'true',
        checkoutUrl: 'https://sandbox-buy.paddle.com/checkout?_ptxn=txn_01sbxfallback',
      },
      search: '?_ptxn=txn_01sbxfallback&fallback=1',
      paddle: {
        Environment: {
          set: (envName: string) => envSetCalls.push(envName),
        },
        Initialize: (cfg: unknown) => initCalls.push(cfg),
        Checkout: {
          open: (arg: unknown) => openCalls.push(arg),
        },
      },
    })
    expect(envSetCalls).toEqual(['sandbox'])
    expect(initCalls).toHaveLength(1)
    expect(openCalls).toEqual([{ transactionId: 'txn_01sbxfallback' }])
    expect(loadedRun.assignedUrls).toEqual([])

    // 2. Paddle.js NOT loaded -> falls back to redirecting to checkout_url
    const fallbackRedirectRun = await runPaddlePayScript({
      dataset: {
        clientToken: 'test_client_tok_777',
        transactionId: 'txn_01sbxfallback',
        paddleEnv: 'sandbox',
        checkoutUrlFallback: 'true',
        checkoutUrl: 'https://sandbox-buy.paddle.com/checkout?_ptxn=txn_01sbxfallback',
      },
      search: '?_ptxn=txn_01sbxfallback&fallback=1',
      paddle: undefined,
    })
    expect(fallbackRedirectRun.assignedUrls).toEqual([
      'https://sandbox-buy.paddle.com/checkout?_ptxn=txn_01sbxfallback',
    ])

    // 3. Checkout creation failure surfaces sanitized paddle_error_code in UI and console.error (and rejects secret-like codes)
    const errResult = loadedRun.api.openPaddleCheckoutResult(
      {
        error: 'Could not start Paddle checkout',
        paddle_status: 400,
        paddle_error_code: 'transaction_price_not_found',
      },
      { root: loadedRun.rootEl },
    )
    expect(errResult).toMatchObject({
      ok: false,
      paddle_status: 400,
      paddle_error_code: 'transaction_price_not_found',
    })
    expect(loadedRun.statusNode.textContent).toContain('transaction_price_not_found')
    expect(loadedRun.statusNode.attrs.role).toBe('alert')
    expect(loadedRun.consoleErrors).toHaveLength(1)
    expect(loadedRun.consoleErrors[0]![1]).toEqual({
      paddle_status: 400,
      paddle_error_code: 'transaction_price_not_found',
    })

    // Secret-like error code is stripped rather than surfaced
    const secretErrResult = loadedRun.api.reportPaddleCheckoutError(
      {
        error: 'Could not start Paddle checkout',
        paddle_status: 403,
        paddle_error_code: 'pdl_sdbx_apikey_leaked_123',
      },
      loadedRun.rootEl,
    )
    expect(secretErrResult.paddle_error_code).toBeNull()
    expect(loadedRun.statusNode.textContent).not.toContain('pdl_sdbx_apikey_leaked_123')
  })
})
