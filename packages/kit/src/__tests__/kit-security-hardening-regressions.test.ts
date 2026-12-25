import { createHash, createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { compileTrackingArtifacts, defineAction, defineTracking } from '@aisaaskit/core'
import { createCloudflareKvStore, type KvNamespaceLike, type WebhookDedupBackingStore } from '../adapters.js'
import { createAgent, createAgentHandlers, createAgentSseResponse, createMemoryAgentSessionStore } from '../agent.js'
import { AiRouter, type ChatGatewayTurnOutput } from '../ai.js'
import { classifyTrafficEvent, createAnalyticsIngestHandler } from '../analytics.js'
import {
  BillingWebhookProcessor,
  CHECKOUT_CSP,
  STRIPE_CHECKOUT_CSP,
  createCheckoutCsp,
  evaluateRefundWindowQuota,
  verifyPaddleWebhookSignature,
  verifyStripeWebhookSignature,
} from '../billing.js'
import {
  formatDate,
  mountBillingPage,
  mountPaddlePay,
  sanitizeCheckoutUrl,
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
  type PlanDefinition,
} from '../commerce.js'
import { assertSafeUrl, isPrivateOrReservedIp, safeFetch } from '../edge.js'
import { EntitlementEngine, defineEntitlements } from '../entitlements.js'
import { createFlagClient } from '../flags.js'
import { createFetchActionHandler, createSseResponse } from '../http.js'
import { ResumableJobRunner, type ResumableJobState, type ResumableJobStore } from '../jobs.js'
import { createMcpHttpClient } from '../mcp-client.js'
import { createHttpSandboxAdapter } from '../sandbox.js'
import {
  buildFaqPageJsonLd,
  buildLlmsTxt,
  buildPageHeadMeta,
  runSeoStaticGuards,
  serializeJsonLdSafe,
} from '../seo.js'
import { classifyTraffic, handleCollectEvents, type TrackingConfig } from '../tracking.js'
import { InMemoryAtomicQuotaStore, QuotaLedger } from '../usage.js'
import { createMemoryWorkspaceFS } from '../workspace-fs.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Track 2 regression suite: SSRF, SEO, KV TTL, Billing, Commerce, Agent, UI & Runtime', () => {
  it('edge.ts: blocks trailing-dot hostnames, full 8-hextet IPv6 ranges, extra IPv4 ranges, strips cross-origin redirect auth, cancels redirect bodies, handles 303/302 POST->GET, and enforces timeoutMs', async () => {
    for (const bad of [
      'http://localhost./',
      'http://localhost.../',
      'http://metadata.google.internal./computeMetadata/v1/',
      'http://mybox.local./',
      'http://[::]/',
      'http://[::1]/',
      'http://[0:0:0:0:0:0:0:1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:7f00:1]/',
      'http://[::127.0.0.1]/',
      'http://[64:ff9b::127.0.0.1]/',
      'http://[64:ff9b:1::1]/',
      'http://[2002:7f00:0001::1]/',
      'http://[fc00::1]/',
      'http://[fe80::1]/',
      'http://[ff02::1]/',
      'http://192.0.0.1/',
      'http://198.18.0.1/',
      'http://198.19.255.254/',
    ]) {
      await expect(assertSafeUrl(bad)).rejects.toThrow(/Blocked|SSRF/)
    }

    expect(isPrivateOrReservedIp('2606:4700:4700::1111')).toBe(false)
    expect(isPrivateOrReservedIp('1.1.1.1')).toBe(false)
    expect(isPrivateOrReservedIp('::127.0.0.1')).toBe(true)
    expect(isPrivateOrReservedIp('64:ff9b::192.0.2.1')).toBe(true)
    expect(isPrivateOrReservedIp('2002:c000:0201::1')).toBe(true)

    // Cross-origin redirect strips Authorization/Cookie/Proxy-Authorization, cancels redirect body, converts POST 303 -> GET
    let redirectBodyCancelled = false
    const seenCalls: Array<{ url: string; method?: string; auth: string | null; cookie: string | null; proxyAuth: string | null; hasBody: boolean }> = []

    const res = await safeFetch(
      'https://origin-a.example.com/submit',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret-token',
          cookie: 'sid=secret',
          'proxy-authorization': 'Basic abc',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ hello: 'world' }),
      },
      {
        fetchImpl: async (url, init) => {
          const hdrs = new Headers(init?.headers)
          seenCalls.push({
            url: String(url),
            method: init?.method,
            auth: hdrs.get('authorization'),
            cookie: hdrs.get('cookie'),
            proxyAuth: hdrs.get('proxy-authorization'),
            hasBody: init?.body !== undefined && init?.body !== null,
          })
          if (seenCalls.length === 1) {
            const stream = new ReadableStream({
              cancel() {
                redirectBodyCancelled = true
              },
            })
            return new Response(stream, {
              status: 303,
              headers: { location: 'https://origin-b.example.com/result' },
            })
          }
          return new Response('ok', { status: 200 })
        },
      },
    )
    expect(res.status).toBe(200)
    expect(redirectBodyCancelled).toBe(true)
    expect(seenCalls[0]).toMatchObject({ method: 'POST', auth: 'Bearer secret-token', cookie: 'sid=secret', proxyAuth: 'Basic abc', hasBody: true })
    expect(seenCalls[1]).toMatchObject({ method: 'GET', auth: null, cookie: null, proxyAuth: null, hasBody: false })

    // timeoutMs wires AbortSignal to fetchImpl
    let receivedSignal: AbortSignal | null | undefined
    await safeFetch(
      'https://public.example.com/fast',
      {},
      {
        timeoutMs: 250,
        fetchImpl: async (_url, init) => {
          receivedSignal = init?.signal
          return new Response('fast', { status: 200 })
        },
      },
    )
    expect(receivedSignal).toBeDefined()
  })

  it('seo.ts: exports serializeJsonLdSafe, validates schemes/dedupes x-default, escapes llms.txt markdown, and hardens runSeoStaticGuards', () => {
    const escaped = serializeJsonLdSafe({
      script: '</script><script>alert(1)</script>',
      amp: 'a & b',
      lines: 'x\u2028y\u2029z',
    })
    expect(escaped).not.toContain('<')
    expect(escaped).not.toContain('>')
    expect(escaped).not.toContain('&')
    expect(escaped).not.toContain('\u2028')
    expect(escaped).not.toContain('\u2029')
    expect(escaped).toContain('\\u003c/script\\u003e')
    expect(escaped).toContain('\\u0026')
    expect(escaped).toContain('\\u2028')
    expect(escaped).toContain('\\u2029')
    expect(JSON.parse(escaped)).toEqual({
      script: '</script><script>alert(1)</script>',
      amp: 'a & b',
      lines: 'x\u2028y\u2029z',
    })

    // Scheme validation & x-default deduplication in buildPageHeadMeta
    expect(() =>
      buildPageHeadMeta({
        title: 'Bad',
        description: 'Desc',
        canonicalUrl: 'javascript:alert(1)',
        env: 'production',
      }),
    ).toThrow(/http:\/\/ or https:\/\//)

    const meta = buildPageHeadMeta({
      title: 'Good',
      description: 'Desc',
      canonicalUrl: 'https://example.com/',
      env: 'production',
      alternates: [
        { hreflang: 'en', href: 'https://example.com/' },
        { hreflang: 'x-default', href: 'https://example.com/old-default' },
      ],
      defaultLocaleHref: 'https://example.com/',
    })
    const xDefaults = meta.hreflangLinks.filter((l) => l.hreflang === 'x-default')
    expect(xDefaults).toHaveLength(1)
    expect(xDefaults[0].href).toBe('https://example.com/')

    // buildLlmsTxt escapes ] and )
    const llms = buildLlmsTxt({
      name: 'Demo',
      summary: 'Summary',
      sections: [
        {
          title: 'Docs',
          items: [{ label: 'Tool [Pro]', url: 'https://example.com/docs_(v2)' }],
        },
      ],
    })
    expect(llms).toContain('- [Tool [Pro\\]](https://example.com/docs_(v2%29)')

    // Entity-decoded title budget: 58 decoded chars even though raw HTML with &amp; is 66 chars
    const entityHtml = `<!doctype html><html><head>
      <title>Alpha &amp; Beta &amp; Gamma Tool | Example Brand Name</title>
    </head><body><h1>Main Heading</h1></body></html>`
    expect(runSeoStaticGuards({ html: entityHtml, titleMaxLength: 55 }).ok).toBe(true)

    // Malformed JSON-LD + multiple <h1> + null FAQ entry safety
    const brokenHtml = `<!doctype html><html><head>
      <title>Valid Title</title>
      <script type="application/ld+json">{ bad json</script>
      <script type="application/ld+json">${JSON.stringify({ '@type': 'FAQPage', mainEntity: [null, { name: 'Q1', acceptedAnswer: null }] })}</script>
    </head><body><h1>One</h1><h1>Two</h1></body></html>`
    const brokenReport = runSeoStaticGuards({
      html: brokenHtml,
      visibleFaqs: [{ question: 'Q1', answer: 'A1' }],
    })
    expect(brokenReport.ok).toBe(false)
    expect(brokenReport.violations.map((v) => v.code)).toContain('MALFORMED_JSONLD')
    expect(brokenReport.violations.map((v) => v.code)).toContain('MULTIPLE_H1')
    expect(brokenReport.violations.map((v) => v.code)).toContain('FAQ_JSONLD_MISMATCH')

    // Optional real DOM <details><summary> FAQ check when visibleFaqs omitted
    const faqLd = serializeJsonLdSafe(buildFaqPageJsonLd([{ question: 'Is it fast?', answer: 'Yes, under 1s.' }]))
    const domMismatchHtml = `<!doctype html><html><head>
      <title>DOM FAQ Test</title>
      <script type="application/ld+json">${faqLd}</script>
    </head><body><h1>FAQ</h1><details><summary>Is it fast?</summary><p>Changed visible answer.</p></details></body></html>`
    const domReport = runSeoStaticGuards({ html: domMismatchHtml })
    expect(domReport.ok).toBe(false)
    expect(domReport.violations.map((v) => v.code)).toContain('FAQ_JSONLD_MISMATCH')
  })

  it('adapters.ts: clamps Cloudflare KV expirationTtl to Cloudflare minimum of 60 seconds', async () => {
    const recordedTtls: Array<number | undefined> = []
    const kv: KvNamespaceLike = {
      async get() {
        return null
      },
      async put(_k, _v, opts) {
        recordedTtls.push(opts?.expirationTtl)
      },
      async delete() {},
    }
    const store = createCloudflareKvStore(kv)
    await store.put('k1', 'v1', { ttlSec: 5 })
    await store.put('k2', 'v2', { ttlSec: 0.2 })
    await store.put('k3', 'v3', { ttlSec: 120 })
    expect(recordedTtls).toEqual([60, 60, 120])
  })

  it('billing.ts: retries webhook after transient onApply failure, bounds memory with backingStore, hardens CSP, guards empty secret & $0 orders', async () => {
    // CSP directives
    for (const csp of [CHECKOUT_CSP, STRIPE_CHECKOUT_CSP, createCheckoutCsp(['paddle'])]) {
      expect(csp).toContain("frame-ancestors 'none'")
      expect(csp).toContain("form-action 'self'")
    }

    // Empty webhookSecret returns { ok: false } without WebCrypto DataError
    expect(await verifyPaddleWebhookSignature('{}', 'ts=1700000000;h1=' + 'a'.repeat(64), '')).toEqual({
      ok: false,
      reason: 'missing_webhook_secret',
    })
    expect(await verifyStripeWebhookSignature('{}', 't=1700000000,v1=' + 'a'.repeat(64), '   ')).toEqual({
      ok: false,
      reason: 'missing_webhook_secret',
    })

    // $0 paid order is NOT classified as refunded / refund abuse
    const zeroOrder = evaluateRefundWindowQuota({
      planFullQuota: 100,
      now: new Date('2026-12-23T00:00:00Z'),
      payments: [
        {
          orderId: 'ord_promo_0',
          paidAt: '2026-11-01T00:00:00Z',
          amountCents: 0,
          refundedCents: 0,
          status: 'paid',
        },
      ],
    })
    expect(zeroOrder.historicalRefundAbuseDetected).toBe(false)
    expect(zeroOrder.allowedQuota).toBe(100)

    // BillingWebhookProcessor: onApply failure does NOT poison dedup; backingStore does not grow latestEntityState
    const events = new Set<string>()
    const benefits = new Set<string>()
    const entities = new Map<string, { occurredAtMs: number; eventId: string; eventType: string; state: Record<string, unknown> }>()
    const backingStore: WebhookDedupBackingStore = {
      hasEvent: async (k) => events.has(k),
      markEvent: async (k) => void events.add(k),
      hasBenefit: async (k) => benefits.has(k),
      markBenefit: async (k) => void benefits.add(k),
      getEntityState: async (id) => entities.get(id) ?? null,
      setEntityState: async (id, rec) => void entities.set(id, rec),
    }

    const processor = new BillingWebhookProcessor(backingStore)
    const evt = {
      project_id: 'p1',
      env: 'production' as const,
      provider: 'paddle',
      event_id: 'evt_transient_1',
      event_type: 'transaction.completed',
      entity_id: 'sub_retry_1',
      occurred_at: '2026-12-23T12:00:00Z',
      order_id: 'ord_retry_1',
      benefit_key: 'pro',
      period_key: '2026-12',
      payload: {},
    }

    let attempts = 0
    await expect(
      processor.processEvent(evt, async () => {
        attempts += 1
        throw new Error('D1 transient timeout')
      }),
    ).rejects.toThrow('D1 transient timeout')
    expect(events.size).toBe(0)
    expect(benefits.size).toBe(0)

    const retried = await processor.processEvent(evt, async () => {
      attempts += 1
      return { pro: true }
    })
    expect(attempts).toBe(2)
    expect(retried).toMatchObject({ status: 'applied', applied: true, benefitGranted: true })
    // backingStore mode must NOT also populate unbounded in-memory map
    expect(processor.getEntityState('sub_retry_1')).toBeUndefined()
    expect(await processor.getEntityStateAsync('sub_retry_1')).toEqual({ pro: true })
  })

  it('commerce.ts: inherits human traffic on payment_confirmed, blocks CSRF, refreshes mp_ui for returning Pro users, and returns 503 when DB missing', async () => {
    const sqlite = new DatabaseSync(':memory:')
    sqlite.exec(`
      CREATE TABLE accounts(id TEXT PRIMARY KEY, pro INTEGER DEFAULT 0);
      CREATE TABLE sessions(id TEXT PRIMARY KEY, account TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE paddle_orders(transaction_id TEXT PRIMARY KEY, account TEXT NOT NULL, price_id TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE paddle_events(event_id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL, event_type TEXT NOT NULL, occurred_at TEXT NOT NULL);
      CREATE TABLE account_profiles(account TEXT PRIMARY KEY, email TEXT, display_name TEXT, company_name TEXT, avatar_url TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE billing_orders(id TEXT PRIMARY KEY, account TEXT NOT NULL, plan TEXT NOT NULL, provider TEXT NOT NULL, amount_cents INTEGER NOT NULL, currency TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE first_party_events(event_id TEXT PRIMARY KEY, event_name TEXT NOT NULL, visitor_id TEXT NOT NULL, path TEXT NOT NULL, is_internal INTEGER NOT NULL, traffic TEXT NOT NULL, props_json TEXT NOT NULL, occurred_at TEXT NOT NULL);
    `)

    const DB: CommerceDb = {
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
    }

    type Handler = (c: CommerceContext) => Promise<Response> | Response
    const routes: Array<{ method: string; path: string; handler: Handler }> = []
    const app: CommerceApp = {
      use() {},
      get: (path, handler) => routes.push({ method: 'GET', path, handler }),
      post: (path, handler) => routes.push({ method: 'POST', path, handler }),
      patch: (path, handler) => routes.push({ method: 'PATCH', path, handler }),
    }
    const call = async (urlStr: string, init: RequestInit = {}, env: Record<string, unknown> = {}) => {
      const req = new Request(urlStr, init)
      const parsed = new URL(req.url)
      const resHeaders = new Headers()
      const c: CommerceContext = {
        env,
        req: {
          url: req.url,
          header: (n) => req.headers.get(n) ?? undefined,
          query: (n) => parsed.searchParams.get(n) ?? undefined,
          text: () => req.text(),
          json: () => req.json(),
        },
        header(n, v, o) {
          if (o?.append) resHeaders.append(n, v)
          else resHeaders.set(n, v)
        },
        json: (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json' } }),
        text: (d, s = 200) => new Response(d, { status: s }),
        html: (d, s = 200) => new Response(d, { status: s, headers: { 'Content-Type': 'text/html' } }),
        redirect: (loc, s = 302) => new Response(null, { status: s, headers: { Location: loc } }),
      }
      const route = routes.find((r) => r.method === req.method.toUpperCase() && r.path === parsed.pathname)!
      const res = await route.handler(c)
      const merged = new Headers(res.headers)
      resHeaders.forEach((v, k) => (k.toLowerCase() === 'set-cookie' ? merged.append(k, v) : merged.set(k, v)))
      return new Response(res.body, { status: res.status, headers: merged })
    }

    const plans: PlanDefinition[] = [
      { id: 'pro_monthly', label: 'Pro', mode: 'subscription', amountCents: 1900, priceEnvKey: 'PADDLE_MONTHLY_PRICE_ID' },
    ]
    const secret = 'whsec_commerce_test'
    registerCommerce(app, {
      plans,
      analytics: {
        recordEvent: (_c, name, props, eventId, visitorId) =>
          DB.prepare(
            "INSERT OR IGNORE INTO first_party_events(event_id,event_name,visitor_id,path,is_internal,traffic,props_json,occurred_at) VALUES(?,?,?,?,0,'human',?,?)",
          ).bind(eventId, name, visitorId ?? 'v_human_1', '/billing', JSON.stringify(props), new Date().toISOString()),
      },
    })

    const env = {
      DB,
      ENVIRONMENT: 'sandbox',
      PADDLE_ENV: 'sandbox',
      PADDLE_WEBHOOK_SECRET: secret,
      PADDLE_MONTHLY_PRICE_ID: 'pri_m',
      GOOGLE_CLIENT_ID: 'gid',
      GOOGLE_CLIENT_SECRET: 'gsec',
    }
    const origin = 'https://app.example.com'

    try {
      // Seed human checkout event + pending order
      const tok = 'tok-human-1'
      const tokHash = createHash('sha256').update(tok).digest('hex')
      sqlite.prepare('INSERT INTO accounts(id, pro) VALUES(?, 0)').run('acct_h1')
      sqlite.prepare('INSERT INTO sessions(id, account, expires) VALUES(?, ?, ?)').run(tokHash, 'acct_h1', Date.now() + 60_000)
      sqlite.prepare("INSERT INTO paddle_orders(transaction_id, account, price_id, status) VALUES('txn_h1', 'acct_h1', 'pri_m', 'pending')").run()
      sqlite.prepare(
        "INSERT INTO first_party_events(event_id,event_name,visitor_id,path,is_internal,traffic,props_json,occurred_at) VALUES('checkout-txn_h1','upgrade_intent','v_real_customer','/billing',0,'human','{}','2026-12-23T00:00:00Z')",
      ).run()

      // 1. Webhook records payment_confirmed with is_internal=0, traffic='human'
      const body = JSON.stringify({
        event_id: 'evt_h1',
        event_type: 'transaction.completed',
        occurred_at: '2026-12-23T01:00:00Z',
        data: { id: 'txn_h1', status: 'completed', items: [{ price: { id: 'pri_m' } }] },
      })
      const ts = Math.floor(Date.now() / 1000)
      const sig = `ts=${ts};h1=${createHmac('sha256', secret).update(`${ts}:${body}`).digest('hex')}`
      const whRes = await call(`${origin}/api/billing/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Paddle-Signature': sig },
        body,
      }, env)
      expect(whRes.status).toBe(200)
      const confirmed = sqlite
        .prepare("SELECT is_internal, traffic, visitor_id FROM first_party_events WHERE event_id='paid-txn_h1'")
        .get() as { is_internal: number; traffic: string; visitor_id: string }
      expect(confirmed).toEqual({ is_internal: 0, traffic: 'human', visitor_id: 'v_real_customer' })

      // 2. Stale mp_ui cookie (p: 0) is refreshed to p: 1 on /api/auth/status now that account is Pro
      const staleHint = `mp=${tok}; mp_ui=${encodeURIComponent(JSON.stringify({ n: 'Account', p: 0 }))}`
      const statusRes = await call(`${origin}/api/auth/status`, { headers: { cookie: staleHint } }, env)
      expect(statusRes.status).toBe(200)
      const setCookie = statusRes.headers.get('set-cookie') ?? ''
      expect(decodeURIComponent(setCookie)).toContain('"p":1')

      // 3. CSRF blocks cross-origin Origin & Sec-Fetch-Site: cross-site on cookie-authenticated POST/PATCH
      for (const [method, path] of [
        ['POST', '/api/auth/logout'],
        ['PATCH', '/api/account/profile'],
        ['POST', '/api/billing/sandbox-activate'],
        ['POST', '/api/billing/sandbox-refund'],
      ] as const) {
        const badOrigin = await call(
          `${origin}${path}`,
          { method, headers: { cookie: `mp=${tok}`, origin: 'https://evil.example' } },
          env,
        )
        expect(badOrigin.status).toBe(403)
        const crossSite = await call(
          `${origin}${path}`,
          { method, headers: { cookie: `mp=${tok}`, 'sec-fetch-site': 'cross-site' } },
          env,
        )
        expect(crossSite.status).toBe(403)
      }

      // 4. Returning Pro user via Google OAuth gets mp_ui with p: 1 immediately
      const proGoogleId = createHash('sha256').update('google:sub-pro-return').digest('hex')
      sqlite.prepare('INSERT INTO accounts(id, pro) VALUES(?, 1)').run(proGoogleId)
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'gtok' })
          return Response.json({ sub: 'sub-pro-return', email_verified: true, email: 'pro@example.com', name: 'Pro User' })
        }),
      )
      const start = await call(`${origin}/api/auth/google`, {}, env)
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!
      const startCookies = start.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
      const cb = await call(`${origin}/api/auth/google/callback?code=ok&state=${state}`, { headers: { cookie: startCookies } }, env)
      expect(cb.status).toBe(302)
      const mpUiCookie = cb.headers.getSetCookie().find((c) => c.startsWith('mp_ui=')) ?? ''
      expect(decodeURIComponent(mpUiCookie)).toContain('"p":1')

      // 5. Missing env.DB returns clean 503 JSON instead of crashing
      const noDbWebhook = await call(
        `${origin}/api/billing/webhook`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', 'Paddle-Signature': sig }, body },
        { ...env, DB: undefined },
      )
      expect(noDbWebhook.status).toBe(503)
    } finally {
      sqlite.close()
    }
  })

  it('agent.ts: enforces fail-closed ownership, namespaces trackedRuns per actor, sanitizes SSE runId & hides internal errors, and checks Content-Length pre-parse', async () => {
    const router = new AiRouter({
      projectId: 'p',
      env: 'local',
      routes: { default: { primary: { provider: 'openai', model: 'gpt-4o-mini' }, fallbacks: [] } },
      onUsageCost: () => {},
      chatTransport: {
        async invokeTurn(): Promise<ChatGatewayTurnOutput> {
          return { content: 'ok', toolCalls: [], tokensIn: 1, tokensOut: 1, costUsd: 0 }
        },
        async *streamTurn() {
          yield { type: 'text_delta', text: 'ok' }
          yield { type: 'complete', output: { content: 'ok', toolCalls: [], tokensIn: 1, tokensOut: 1, costUsd: 0 } }
        },
      },
    })
    const agent = createAgent({ router, model: 'default', sessionStore: createMemoryAgentSessionStore() })
    await agent.run({ sessionId: 's_own', actorKey: 'user:alice', prompt: 'hi' })

    // Fail-closed on empty string & '*'
    await expect(agent.getSession('s_own', '')).rejects.toMatchObject({ status: 403 })
    await expect(agent.getSession('s_own', '*')).rejects.toMatchObject({ status: 403 })
    expect((await agent.getSession('s_own', 'admin', { allowAdminBypass: true }))?.id).toBe('s_own')

    // SSE runId newline injection stripped & internal error hidden by default
    async function* failingStream(): AsyncGenerator<never, void, void> {
      throw new Error('secret-db-password-leak')
    }
    const sseHidden = createAgentSseResponse(failingStream(), { runId: 'run_1\nevent: fake\nid: evil' })
    const hiddenText = await sseHidden.text()
    expect(hiddenText).not.toContain('secret-db-password-leak')
    expect(hiddenText).toContain('Internal server error')
    expect(hiddenText).not.toMatch(/^event: fake$/m)
    expect(hiddenText).not.toMatch(/^id: evil$/m)

    const sseExposed = createAgentSseResponse(failingStream(), { runId: 'run_2', exposeInternalErrors: true })
    expect(await sseExposed.text()).toContain('secret-db-password-leak')

    // Namespaced trackedRuns: Alice and Bob using identical operationId do not overwrite each other
    const handlers = createAgentHandlers(agent, {
      resolveActorKey: (req) => req.headers.get('x-actor'),
      resolveWorkspaceFs: () => createMemoryWorkspaceFS(),
      maxUploadBytes: 32,
      maxUploadsPerRequest: 2,
    })
    await handlers.handleChat(
      new Request('https://a.test/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor': 'user:alice' },
        body: JSON.stringify({ prompt: 'hi alice', operationId: 'shared_op_1' }),
      }),
    )
    await handlers.handleChat(
      new Request('https://a.test/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor': 'user:bob' },
        body: JSON.stringify({ prompt: 'hi bob', operationId: 'shared_op_1' }),
      }),
    )
    const aliceReplay = await handlers.handleRequest(
      new Request('https://a.test/runs/shared_op_1/events', { headers: { 'x-actor': 'user:alice' } }),
    )
    const bobReplay = await handlers.handleRequest(
      new Request('https://a.test/runs/shared_op_1/events', { headers: { 'x-actor': 'user:bob' } }),
    )
    expect(aliceReplay.status).toBe(200)
    expect(bobReplay.status).toBe(200)

    // Content-Length pre-check rejects oversized upload BEFORE request.formData() is called
    const formDataSpy = vi.fn()
    const oversizedReq = new Request('https://a.test/files', {
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data; boundary=---abc',
        'content-length': '99999999',
        'x-actor': 'user:alice',
      },
      body: 'dummy',
    })
    Object.defineProperty(oversizedReq, 'formData', { value: formDataSpy })
    const uploadRes = await handlers.handleFiles(oversizedReq)
    expect(uploadRes.status).toBe(413)
    expect(formDataSpy).not.toHaveBeenCalled()
  })

  it('billing-ui.ts: parses ISO dates, tightens sanitizeCheckoutUrl, prevents double-click checkout, and loads Paddle.js for non-fallback checkoutUrl', async () => {
    expect(formatDate('2026-12-23T10:00:00.000Z')).toMatch(/Dec 23, 2026/)
    expect(formatDate(1734912000000)).toMatch(/2024/)
    expect(formatDate(0)).toBe('—')
    expect(formatDate('not-a-date')).toBe('—')

    expect(sanitizeCheckoutUrl('https://checkout.paddle.com/pay/txn_1', 'https://app.example.com')).toBe(
      'https://checkout.paddle.com/pay/txn_1',
    )
    expect(sanitizeCheckoutUrl('https://checkout.stripe.com/c/pay/cs_1', 'https://app.example.com')).toBe(
      'https://checkout.stripe.com/c/pay/cs_1',
    )
    expect(sanitizeCheckoutUrl('https://app.example.com/api/billing/pay?_ptxn=txn_1', 'https://app.example.com')).toBe(
      'https://app.example.com/api/billing/pay?_ptxn=txn_1',
    )
    expect(sanitizeCheckoutUrl('https://evil.example.com/phish', 'https://app.example.com')).toBe('')

    // Double-click guard in mountBillingPage
    const listeners: Array<() => Promise<void> | void> = []
    const btn: UiElement = {
      textContent: 'Upgrade',
      disabled: false,
      dataset: { checkoutPlan: 'pro_monthly' },
      addEventListener: (_t, fn) => listeners.push(() => fn({})),
    }
    let resolveCheckout!: () => void
    let checkoutCalls = 0
    const fetchMock: UiFetch = async (url) => {
      if (url === '/api/auth/status') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            authenticated: true,
            pro: false,
            paddle: true,
            environment: 'production',
            available_plans: [{ id: 'pro_monthly', label: 'Pro', configured: true, mode: 'live' }],
          }),
        }
      }
      checkoutCalls += 1
      await new Promise<void>((r) => {
        resolveCheckout = r
      })
      return { ok: true, status: 200, json: async () => ({ url: 'https://checkout.paddle.com/pay/txn_1' }) }
    }
    const ctrl = mountBillingPage({
      document: {
        getElementById: () => null,
        querySelectorAll: (sel) => (sel === '[data-checkout-plan]' ? [btn] : []),
      },
      window: { location: { origin: 'https://app.example.com', assign() {} } },
      fetch: fetchMock,
    })
    await ctrl.ready
    const p1 = listeners[0]!()
    const p2 = listeners[0]!()
    await Promise.resolve()
    await Promise.resolve()
    resolveCheckout()
    await Promise.all([p1, p2])
    expect(checkoutCalls).toBe(1)

    // mountPaddlePay loads Paddle.js when clientToken AND non-fallback checkoutUrl both exist
    const appendedScripts: Array<UiElement & { onload?: () => void }> = []
    const payEl: UiElement = {
      textContent: '',
      dataset: {
        clientToken: 'live_tok_abc',
        transactionId: 'txn_nonfallback',
        paddleEnv: 'production',
        checkoutUrl: 'https://checkout.paddle.com/pay/txn_nonfallback',
      },
      querySelector: () => null,
    }
    const payWin: { location: { origin: string; search: string; assign(u: string): void }; Paddle?: Record<string, unknown> } = {
      location: { origin: 'https://app.example.com', search: '?_ptxn=txn_nonfallback', assign() {} },
    }
    const payPromise = mountPaddlePay({
      document: {
        getElementById: (id) => (id === 'paddle-pay' ? payEl : null),
        createElement: () => {
          const s: UiElement & { onload?: () => void } = { textContent: '' }
          return s
        },
        head: {
          appendChild: (node) => {
            appendedScripts.push(node as UiElement & { onload?: () => void })
          },
        },
      },
      window: payWin,
      timeoutMs: 1000,
    })
    expect(appendedScripts).toHaveLength(1)
    payWin.Paddle = { Initialize: vi.fn(), Checkout: { open: vi.fn() } }
    appendedScripts[0]!.onload!()
    const payRes = await payPromise
    expect(payRes?.mode).toBe('paddle_js_ptxn')
  })

  it('http.ts & client.ts: SSE cancel() safety, newline stripping, 405 method guard, cross-chunk CRLF, retry cancel & existing query string', async () => {
    // 1. SSE cancel() prevents throw after disconnect + masks internal errors + strips event/id newlines
    let writerRef!: Parameters<Parameters<typeof createSseResponse>[0]>[0]
    const cancelRes = createSseResponse(async (writer) => {
      writerRef = writer
      writer.send({ n: 1 }, 'ev\ninjected', 'id\r\n1')
      await new Promise((r) => setTimeout(r, 20))
      writer.send({ n: 2 }) // after client cancel: must NOT throw
    })
    const reader = cancelRes.body!.getReader()
    const firstChunk = new TextDecoder().decode((await reader.read()).value)
    expect(firstChunk).toContain('id: id1\n')
    expect(firstChunk).toContain('event: evinjected\n')
    await reader.cancel()
    expect(() => writerRef.send({ afterCancel: true })).not.toThrow()

    const errSse = createSseResponse(() => {
      throw new Error('raw-internal-secret')
    })
    const errText = await errSse.text()
    expect(errText).not.toContain('raw-internal-secret')
    expect(errText).toContain('Internal server error')

    // 2. createFetchActionHandler returns 405 on mismatched method
    const postAction = defineAction({
      name: 'postOnly',
      summary: 'POST only',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      effect: 'write',
      auth: 'public',
      expose: { http: 'POST /api/post-only' },
      async handler(ctx) {
        return ctx.done({ ok: true })
      },
    })
    const handler = createFetchActionHandler(postAction)
    const wrongMethod = await handler(new Request('https://app.example.com/api/post-only', { method: 'GET' }))
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get('allow')).toBe('POST')

    // 3. client.ts: cross-chunk \r + \n boundary, body cancel on 503 retry, existing ? in route.path
    const enc = new TextEncoder()
    let retryCancelled = false
    let callAttempt = 0
    let capturedGetUrl = ''
    const getWithQueryAction = defineAction({
      name: 'getWithQuery',
      summary: 'GET with query',
      input: z.object({ b: z.string() }),
      output: z.object({ ok: z.boolean() }),
      effect: 'read',
      auth: 'public',
      expose: { http: 'GET /api/items?a=1' },
      async handler(ctx) {
        return ctx.done({ ok: true })
      },
    })
    const client = createActionClient({
      baseUrl: 'https://api.example.com',
      retry: { maxRetries: 1, baseDelayMs: 1 },
      fetchImpl: async (url) => {
        if (String(url).includes('/api/items')) {
          capturedGetUrl = String(url)
          callAttempt += 1
          if (callAttempt === 1) {
            return new Response(
              new ReadableStream({
                cancel() {
                  retryCancelled = true
                },
              }),
              { status: 503 },
            )
          }
          return Response.json({ ok: true, terminal: 'done', data: { ok: true } })
        }
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(enc.encode('event: msg\rdata: {"a":1}\r'))
              c.enqueue(enc.encode('\ndata: {"b":2}\r\n\r\n'))
              c.close()
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })

    const getRes = await client.call(getWithQueryAction, { b: '2' })
    expect(getRes.data.ok).toBe(true)
    expect(retryCancelled).toBe(true)
    expect(capturedGetUrl).toBe('https://api.example.com/api/items?a=1&b=2')

    const frames: Array<{ raw: string }> = []
    for await (const f of client.stream('/api/sse')) {
      frames.push({ raw: f.raw })
    }
    expect(frames).toHaveLength(1)
    expect(frames[0].raw).toBe('{"a":1}\n{"b":2}')
  })

  it('jobs.ts, flags.ts, entitlements.ts, mcp-client.ts, analytics.ts, tracking.ts & sandbox.ts regressions', async () => {
    // 1. jobs.ts: setPreview persists immediately via store.save
    const savedPreviews: Array<Record<string, unknown>> = []
    const store: ResumableJobStore = {
      async get() {
        return null
      },
      async save(state: ResumableJobState) {
        savedPreviews.push({ ...state.preview })
      },
    }
    const runner = new ResumableJobRunner(store)
    await runner.run('job_prev', [
      {
        name: 's1',
        async run({ setPreview }) {
          await setPreview({ step: 'halfway' })
          return 'done'
        },
      },
    ])
    expect(savedPreviews.some((p) => p.step === 'halfway')).toBe(true)

    // 2. flags.ts: sorted ctx keys, maxEntries cap, refresh() keeps stale fallback on error
    let flagShouldFail = false
    const flagFetch = vi.fn(async () => {
      if (flagShouldFail) throw new Error('offline')
      return Response.json({ flags: { f1: { enabled: true, variant: 'v1' } } })
    })
    const flags = createFlagClient({
      baseUrl: 'https://dash.example.com',
      projectId: 'p1',
      env: 'production',
      token: 'tk',
      maxEntries: 2,
      fetchImpl: flagFetch as unknown as typeof fetch,
    })
    expect(await flags.isEnabled('f1', 'u1', { b: 2, a: 1 })).toBe(true)
    expect(await flags.isEnabled('f1', 'u1', { a: 1, b: 2 })).toBe(true)
    expect(flagFetch).toHaveBeenCalledTimes(1)
    flagShouldFail = true
    flags.refresh()
    expect(await flags.isEnabled('f1', 'u1', { a: 1, b: 2 })).toBe(true)
    expect(flagFetch).toHaveBeenCalledTimes(2)

    // 3. entitlements.ts: syncs ledger limit on plan upgrade
    const ledger = new QuotaLedger(new InMemoryAtomicQuotaStore())
    const engine = new EntitlementEngine(
      defineEntitlements({
        free: { scan: { enabled: true, quota: 1 } },
        pro: { scan: { enabled: true, quota: 10 } },
      }),
      ledger,
    )
    const freeLease = await engine.require({
      actor: { kind: 'user', key: 'user:u_up', userId: 'u_up', role: 'user', plan: 'free' },
      feature: 'scan',
      operationId: 'op_free_1',
      reserve: 1,
    })
    await freeLease.settle()
    const proLease = await engine.require({
      actor: { kind: 'user', key: 'user:u_up', userId: 'u_up', role: 'user', plan: 'pro' },
      feature: 'scan',
      operationId: 'op_pro_2',
      reserve: 1,
    })
    await proLease.settle()
    expect((await ledger.getBalance('user:u_up', 'scan'))?.limit).toBe(10)

    // 4. mcp-client.ts: rejects non-http(s) URL scheme
    expect(() => createMcpHttpClient({ name: 'bad', url: 'file:///etc/passwd' })).toThrow(/protocol/)

    // 5. analytics.ts & tracking.ts: Referer QA check, case-insensitive QA, onAccept retryability, 256KB body cap
    expect(
      classifyTrafficEvent({
        visitorId: 'visitor-human-1',
        headers: { referer: 'https://app.example.com/?QA=TRUE' },
      }).is_internal,
    ).toBe(true)
    expect(
      classifyTraffic(new Request('https://app.example.com/e'), {
        visitor_id: 'v_1',
        utm_source: 'QA',
      }).is_internal,
    ).toBe(true)

    const tracking = defineTracking({
      events: {
        ping: { source: 'client', passive: false, properties: z.object({}), destinations: ['first_party'] },
      },
    })
    const { serverWhitelist } = compileTrackingArtifacts(tracking)
    let acceptCalls = 0
    const dedupStore = new Set<string>()
    const ingest = createAnalyticsIngestHandler({
      whitelist: serverWhitelist,
      dedupStore,
      maxDedupEntries: 2,
      onAccept: async () => {
        acceptCalls += 1
        if (acceptCalls === 1) throw new Error('transient_sink_error')
      },
    })
    const mkEvtReq = (id: string) =>
      new Request('https://app.example.com/e', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          event_id: id,
          project_id: 'p1',
          env: 'production',
          event_name: 'ping',
          occurred_at: '2026-12-23T00:00:00Z',
          actor_key: 'anon:v1',
          visitor_id: 'v1',
          path: '/',
          props: {},
        }),
      })
    await expect(ingest(mkEvtReq('evt_retry_ok'))).rejects.toThrow('transient_sink_error')
    expect(dedupStore.size).toBe(0)
    const retryIngestRes = await ingest(mkEvtReq('evt_retry_ok'))
    expect(((await retryIngestRes.json()) as { accepted: string[] }).accepted).toEqual(['evt_retry_ok'])

    // 256KB body cap on both analytics.ts and tracking.ts
    const bigPayload = JSON.stringify({ events: [{ event_name: 'ping', pad: 'x'.repeat(270 * 1024) }] })
    const bigAnalyticsRes = await ingest(new Request('https://app.example.com/e', { method: 'POST', body: bigPayload }))
    expect(bigAnalyticsRes.status).toBe(413)
    const trackCfg: TrackingConfig = {
      projectId: 'p1',
      events: { ping: { source: 'client', properties: z.object({}).passthrough() } },
    }
    const bigTrackRes = await handleCollectEvents(
      new Request('https://app.example.com/e', { method: 'POST', body: bigPayload }),
      undefined,
      trackCfg,
    )
    expect(bigTrackRes.status).toBe(413)

    // 6. sandbox.ts: caps streaming stdout/stderr bytes & cleans up externalSignal listener in finally
    const enc2 = new TextEncoder()
    const removeSpy = vi.fn()
    const addSpy = vi.fn()
    const fakeSignal = {
      aborted: false,
      addEventListener: addSpy,
      removeEventListener: removeSpy,
    } as unknown as AbortSignal
    const sbx = createHttpSandboxAdapter({
      baseUrl: 'https://runner.test',
      fetchImpl: (async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(enc2.encode(`event: stdout\ndata: ${JSON.stringify({ chunk: 'A'.repeat(200) })}\n\n`))
              c.enqueue(enc2.encode('event: exit\ndata: {"exitCode":0}\n\n'))
              c.close()
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )) as unknown as typeof fetch,
    })
    const streamRes = await sbx.execStream!('yes', { signal: fakeSignal, maxBufferBytes: 32 })
    expect(streamRes.stdout.length).toBeLessThanOrEqual(32)
    expect(removeSpy).toHaveBeenCalledTimes(addSpy.mock.calls.length)
  })
})
