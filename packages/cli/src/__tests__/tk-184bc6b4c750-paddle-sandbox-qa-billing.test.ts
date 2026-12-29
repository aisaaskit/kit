import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../index.js'
import {
  autoDetectBillingConfig,
  runPaddleSandboxBillingSuite,
  signPaddleWebhook,
} from '../services/project/qa-billing.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function scaffoldEntitlementProject(dir: string): void {
  mkdirSync(join(dir, 'server'), { recursive: true })
  writeFileSync(
    join(dir, 'wrangler.jsonc'),
    JSON.stringify({
      name: 'demo-entitlement-app',
      d1_databases: [{ binding: 'DB', database_name: 'demo-entitlement-db' }],
    }),
    'utf8',
  )
  writeFileSync(
    join(dir, 'aisaas.config.ts'),
    `export const aisaasConfig = {
  projectId: 'demo-entitlement',
  capabilities: ['analytics', 'seo', 'auth', 'billing'],
} as const
`,
    'utf8',
  )
  writeFileSync(
    join(dir, 'server', 'commerce.ts'),
    `import { createCommerce } from '@aisaaskit/kit/commerce'
export const COMMERCE_PLANS = [
  { id: 'pro_monthly', mode: 'subscription', amountCents: 1900, priceEnvKeys: ['PADDLE_MONTHLY_PRICE_ID'] },
  { id: 'lifetime', mode: 'one_time', amountCents: 4900, priceEnvKeys: ['PADDLE_LIFETIME_PRICE_ID'] },
]
export const commerce = createCommerce({ plans: COMMERCE_PLANS })
`,
    'utf8',
  )
}

function scaffoldCreditsProject(dir: string): void {
  mkdirSync(join(dir, 'server'), { recursive: true })
  mkdirSync(join(dir, 'database', 'migrations'), { recursive: true })
  writeFileSync(
    join(dir, 'wrangler.jsonc'),
    JSON.stringify({
      name: 'demo-credits-app',
      d1_databases: [{ binding: 'DB', database_name: 'demo-credits-db' }],
    }),
    'utf8',
  )
  writeFileSync(
    join(dir, 'database', 'migrations', '0002_credits.sql'),
    `CREATE TABLE IF NOT EXISTS aisaas_credit_grants (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS aisaas_credit_reservations (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS aisaas_credit_ledger (id TEXT PRIMARY KEY);
`,
    'utf8',
  )
  writeFileSync(
    join(dir, 'aisaas.config.ts'),
    `export const aisaasConfig = {
  projectId: 'demo-credits',
  capabilities: ['analytics', 'seo', 'auth', 'billing', 'credits'],
} as const
`,
    'utf8',
  )
  writeFileSync(
    join(dir, 'server', 'commerce.ts'),
    `import { createCommerce } from '@aisaaskit/kit/commerce'
import { createCommerceCreditsHooks } from '@aisaaskit/kit/credits'
export const COMMERCE_PLANS = [
  { id: 'pro_monthly', mode: 'subscription', amountCents: 1900, credits: 500 },
  { id: 'credits_pack', mode: 'one_time', amountCents: 2400, credits: 500 },
]
export const commerce = createCommerce({ plans: COMMERCE_PLANS })
export const creditsHooks = createCommerceCreditsHooks
export const creditsRoute = '/api/credits'
`,
    'utf8',
  )
}

describe('TK-184bc6b4c750: aisaaskit-project-walkthrough CORS warning & qa billing --paddle-sandbox', () => {
  it('documents global Playwright extraHTTPHeaders X-AISaaS-QA CORS hazard and Paddle Test Mode submit selector in aisaaskit-project-walkthrough docs', () => {
    const skillMd = readFileSync(
      join(REPO_ROOT, 'skills', 'aisaaskit-project-walkthrough', 'SKILL.md'),
      'utf8',
    )
    const refMd = readFileSync(
      join(REPO_ROOT, 'skills', 'aisaaskit-project-walkthrough', 'references', 'qa-tags-and-checks.md'),
      'utf8',
    )

    expect(skillMd).toContain('extraHTTPHeaders')
    expect(skillMd).toContain("context.route('**/*'")
    expect(skillMd).toContain('references/qa-tags-and-checks.md')

    expect(refMd).toContain('extraHTTPHeaders')
    expect(refMd).toContain('sandbox-buy.paddle.com')
    expect(refMd).toContain('sandbox-checkout-service.paddle.com')
    expect(refMd).toContain("context.route('**/*'")
    expect(refMd).toContain('button:has-text("Subscribe now"), button:has-text("Pay now")')
    expect(refMd).toContain('button[type="submit"]')
    expect(refMd).toContain('PayPal')
    expect(refMd).toContain('--paddle-sandbox')
  })

  it('supports --paddle-sandbox --dry-run and --skip-refund without making network calls', async () => {
    const dir = makeTempDir('aisaas-qa-billing-sbx-dry-')
    scaffoldEntitlementProject(dir)

    const dryAll = await runCli([
      'project', 'qa',
      'billing',
      '--dir',
      dir,
      '--paddle-sandbox',
      '--url',
      'https://demo-sandbox.example.workers.dev',
      '--auth-cookie',
      'mp=testtoken',
      '--json',
      '--dry-run',
    ])
    expect(dryAll.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(dryAll.stdout)
    expect(parsed.ok).toBe(true)
    expect(parsed.data.mode).toBe('paddle-sandbox')
    expect(parsed.data.planned_steps).toEqual([
      'sandbox_unauth_guard',
      'sandbox_auth_baseline',
      'sandbox_checkout_session_create',
      'sandbox_invalid_webhook_sig_401',
      'sandbox_webhook_entitlement_grant',
      'post_upgrade_quota_uplift',
      'sandbox_post_grant_pages',
      'sandbox_refund_clawback',
    ])
    expect(parsed.data.has_auth_cookie).toBe(true)

    const drySkip = await runCli([
      'project', 'qa',
      'billing',
      '--dir',
      dir,
      '--paddle-sandbox',
      '--skip-refund',
      '--json',
      '--dry-run',
    ])
    expect(drySkip.exitCode).toBe(EXIT_CODES.OK)
    const parsedSkip = JSON.parse(drySkip.stdout)
    expect(parsedSkip.data.planned_steps).not.toContain('sandbox_refund_clawback')
  })

  it('blocks live Paddle API keys (pdl_live_*) and missing --url in --paddle-sandbox mode', async () => {
    const dir = makeTempDir('aisaas-qa-billing-sbx-guards-')
    scaffoldEntitlementProject(dir)

    const liveKeyRes = await runCli([
      'project', 'qa',
      'billing',
      '--dir',
      dir,
      '--paddle-sandbox',
      '--url',
      'https://demo-sandbox.example.workers.dev',
      '--paddle-api-key',
      'pdl_live_apikey_forbidden_012345',
      '--json',
    ])
    expect(liveKeyRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const liveParsed = JSON.parse(liveKeyRes.stdout)
    expect(liveParsed.error?.code).toBe('QA_BILLING_LIVE_KEY_FORBIDDEN')

    const missingUrlRes = await runCli([
      'project', 'qa',
      'billing',
      '--dir',
      dir,
      '--paddle-sandbox',
      '--json',
    ])
    expect(missingUrlRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const missingUrlParsed = JSON.parse(missingUrlRes.stdout)
    expect(missingUrlParsed.error?.code).toBe('QA_BILLING_SANDBOX_URL_REQUIRED')
  })

  it('runs 7/7 --paddle-sandbox steps end-to-end for an entitlement app and never leaks X-AISaaS-QA to sandbox-api.paddle.com', async () => {
    const dir = makeTempDir('aisaas-qa-billing-sbx-ent-')
    scaffoldEntitlementProject(dir)
    const detected = autoDetectBillingConfig(dir)

    const webhookSecret = 'pdl_ntfset_live_sandbox_e2e_secret'
    const paddleApiKey = 'pdl_sdbx_apikey_01verify'
    const state = {
      pro: false,
      active_plan: null as string | null,
      subscription_status: null as string | null,
    }
    const appOriginQaHeadersSeen: string[] = []
    const paddleApiHeadersSeen: Array<{ url: string; qaHeader: string | null; authHeader: string | null }> = []

    const mockFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = new URL(urlStr)
      const method = (init?.method ?? 'GET').toUpperCase()
      const headers = new Headers(init?.headers)

      if (url.origin === 'https://sandbox-api.paddle.com') {
        paddleApiHeadersSeen.push({
          url: urlStr,
          qaHeader: headers.get('x-aisaas-qa'),
          authHeader: headers.get('authorization'),
        })
        if (method === 'GET' && url.pathname === '/transactions/txn_01sbxlive999') {
          return new Response(
            JSON.stringify({
              data: {
                id: 'txn_01sbxlive999',
                status: 'completed',
                items: [{ price: { id: 'pri_01real_sbx_monthly' } }],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (method === 'POST' && url.pathname === '/adjustments') {
          return new Response(
            JSON.stringify({ data: { id: 'adj_01sbxapi999', status: 'approved' } }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response('Not Found', { status: 404 })
      }

      if (headers.get('x-aisaas-qa') === '1') {
        appOriginQaHeadersSeen.push(`${method} ${url.pathname}`)
      }

      const authed = headers.get('cookie') === 'mp=valid_session_token'

      if (method === 'GET' && url.pathname === '/api/account/me') {
        if (!authed) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
        return new Response(
          JSON.stringify({
            account: { id: 'acct_sbx_live_01', pro: state.pro, active_plan: state.active_plan },
            pro: state.pro,
            active_plan: state.active_plan,
            subscription: state.subscription_status ? { status: state.subscription_status } : null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (method === 'POST' && url.pathname === '/api/billing/checkout') {
        if (!authed) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
        return new Response(
          JSON.stringify({
            transaction_id: 'txn_01sbxlive999',
            checkout_url: 'https://sandbox-buy.paddle.com/checkout?_ptxn=txn_01sbxlive999',
            url: `${url.origin}/api/billing/pay?_ptxn=txn_01sbxlive999`,
            plan: 'pro_monthly',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (method === 'POST' && url.pathname === '/api/billing/webhook') {
        const rawBody = typeof init?.body === 'string' ? init.body : ''
        const sig = headers.get('paddle-signature') ?? ''
        const tsMatch = /^ts=(\d+);h1=([a-f0-9]+)$/.exec(sig)
        if (!tsMatch) return new Response(JSON.stringify({ error: 'Invalid signature' }), { status: 401 })
        const expected = signPaddleWebhook(rawBody, webhookSecret, Number(tsMatch[1]))
        if (sig !== expected) {
          return new Response(JSON.stringify({ error: 'Bad signature' }), { status: 401 })
        }
        const event = JSON.parse(rawBody) as { event_type: string; data?: { action?: string } }
        if (event.event_type === 'subscription.created' || event.event_type === 'transaction.completed') {
          state.pro = true
          state.active_plan = 'pro_monthly'
          state.subscription_status = 'active'
        } else if (event.event_type === 'adjustment.updated' && event.data?.action === 'refund') {
          state.pro = false
          state.active_plan = null
          state.subscription_status = 'canceled'
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }

      if (method === 'GET' && (url.pathname === '/billing' || url.pathname === '/account')) {
        if (!authed) return new Response(null, { status: 302, headers: { location: '/login' } })
        return new Response(
          `<!doctype html><html><body><h1>${url.pathname}</h1><p>Plan: ${state.pro ? 'Pro Monthly' : 'Free'}</p></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      }

      return new Response('Not Found', { status: 404 })
    }

    const result = await runPaddleSandboxBillingSuite({
      baseUrl: 'https://demo-sandbox.example.workers.dev',
      detected,
      authCookie: 'mp=valid_session_token',
      plan: 'pro_monthly',
      webhookSecret,
      paddleApiKey,
      proPrice: 'pri_01sbxpro0001',
      packPrice: 'pri_01sbxpack0001',
      lifetimePrice: 'pri_01sbxlifetime0001',
      fetchImpl: mockFetch,
    })

    expect(result.steps).toHaveLength(8)
    for (const step of result.steps) {
      expect(step.passed, `${step.id} failed: ${step.detail}`).toBe(true)
    }
    expect(result.transaction_id).toBe('txn_01sbxlive999')
    expect(result.user_id).toBe('acct_sbx_live_01')
    expect(result.paddle_api_verified).toBe(true)
    expect(result.paddle_refund_mode).toBe('paddle_api_and_webhook')
    expect(appOriginQaHeadersSeen.length).toBeGreaterThanOrEqual(7)
    expect(paddleApiHeadersSeen).toHaveLength(2)
    for (const call of paddleApiHeadersSeen) {
      expect(call.qaHeader, `X-AISaaS-QA leaked onto ${call.url}`).toBeNull()
      expect(call.authHeader).toBe(`Bearer ${paddleApiKey}`)
    }
  })

  it('fails sandbox_checkout_session_create if checkout returns a live buy.paddle.com URL', async () => {
    const dir = makeTempDir('aisaas-qa-billing-sbx-liveurl-')
    scaffoldEntitlementProject(dir)
    const detected = autoDetectBillingConfig(dir)

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const headers = new Headers(init?.headers)
      if (method === 'GET' && url.pathname === '/api/account/me') {
        if (!headers.get('cookie')) return new Response('{}', { status: 401 })
        return new Response(JSON.stringify({ account: { id: 'acct_1', pro: false }, pro: false }), { status: 200 })
      }
      if (method === 'POST' && url.pathname === '/api/billing/checkout') {
        return new Response(
          JSON.stringify({
            transaction_id: 'txn_01livebad',
            checkout_url: 'https://buy.paddle.com/checkout?_ptxn=txn_01livebad',
          }),
          { status: 200 },
        )
      }
      return new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } })
    }

    const result = await runPaddleSandboxBillingSuite({
      baseUrl: 'https://demo-sandbox.example.workers.dev',
      detected,
      authCookie: 'mp=tok',
      webhookSecret: 'pdl_ntfset_test',
      proPrice: 'pri_01sbxpro0001',
      packPrice: 'pri_01sbxpack0001',
      lifetimePrice: 'pri_01sbxlifetime0001',
      skipRefund: true,
      fetchImpl: mockFetch,
    })

    const checkoutStep = result.steps.find((s) => s.id === 'sandbox_checkout_session_create')
    expect(checkoutStep?.passed).toBe(false)
    expect(checkoutStep?.detail).toContain('live buy.paddle.com URL')
  })

  it('executes full CLI qa billing --paddle-sandbox against a real local HTTP server for a credits_pack flow', async () => {
    const dir = makeTempDir('aisaas-qa-billing-sbx-cli-credits-')
    scaffoldCreditsProject(dir)

    const webhookSecret = 'pdl_ntfset_cli_credits_e2e_01'
    let credits = 0

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
      const method = (req.method ?? 'GET').toUpperCase()
      const authed = req.headers.cookie === 'mp=cli_credits_tok'

      if (method === 'GET' && url.pathname === '/api/credits') {
        if (!authed) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ available: credits }))
        return
      }
      if (method === 'GET' && url.pathname === '/api/account/me') {
        if (!authed) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ account: { id: 'acct_cli_credits_1', pro: false }, pro: false }))
        return
      }
      if (method === 'POST' && url.pathname === '/api/billing/checkout') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            transaction_id: 'txn_01clicredits500',
            checkout_url: 'https://sandbox-buy.paddle.com/checkout?_ptxn=txn_01clicredits500',
            plan: 'credits_pack',
          }),
        )
        return
      }
      if (method === 'POST' && url.pathname === '/api/billing/webhook') {
        const sig = String(req.headers['paddle-signature'] ?? '')
        const m = /^ts=(\d+);h1=([a-f0-9]+)$/.exec(sig)
        if (!m || sig !== signPaddleWebhook(rawBody, webhookSecret, Number(m[1]))) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'Bad signature' }))
          return
        }
        const ev = JSON.parse(rawBody) as { event_type: string; data?: { action?: string } }
        if (ev.event_type === 'transaction.completed') credits += 500
        if (ev.event_type === 'adjustment.updated' && ev.data?.action === 'refund') credits = Math.max(0, credits - 500)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (method === 'GET' && (url.pathname === '/billing' || url.pathname === '/account')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body><p>Credits: ${credits}</p></body></html>`)
        return
      }
      res.writeHead(404)
      res.end('Not Found')
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const baseUrl = `http://127.0.0.1:${port}`

      const res = await runCli([
        'project', 'qa',
        'billing',
        '--dir',
        dir,
        '--paddle-sandbox',
        '--url',
        baseUrl,
        '--auth-cookie',
        'mp=cli_credits_tok',
        '--plan',
        'credits_pack',
        '--webhook-secret',
        webhookSecret,
        '--json',
      ])

      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const parsed = JSON.parse(res.stdout)
      expect(parsed.ok).toBe(true)
      expect(parsed.data.mode).toBe('paddle-sandbox')
      expect(parsed.data.passed).toBe(true)
      expect(parsed.data.steps_passed).toBe(8)
      expect(parsed.data.steps_total).toBe(8)
      expect(parsed.data.balance_progression).toEqual([0, 500, 0])
    } finally {
      server.close()
    }
  })
})
