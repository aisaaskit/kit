import { describe, expect, it, vi } from 'vitest'
import {
  assertPositivePaidBillingAmount,
  buildPlanCycleIdempotencyKey,
  computePlanUpgradeCreditDelta,
  hasNetPaidCredits,
  resolveEffectivePlan,
  signPaddleWebhookPayload,
  signStripeWebhookPayload,
  verifyAndNormalizeBillingWebhook,
} from '../billing.js'
import {
  createCommerce,
  createDigitalPackHandlers,
  InMemoryDigitalPackOrderStore,
  type CommerceContext,
  type CommerceDb,
  type CommerceStatement,
} from '../commerce.js'
import {
  createCreditsLedger,
  getBucketedBalance,
  InMemoryCreditsLedgerStore,
  refundAllocation,
} from '../credits.js'
import {
  buildPageHeadMeta,
  createStaticSeoHeadersMiddleware,
  renderBingSiteAuthXml,
  renderPageHeadHtml,
} from '../seo.js'
import { createEdgeAnalyticsRelay, type TelemetryLiteEnv, type WaitUntilContext } from '../telemetry-lite.js'
import {
  createBrowserTracker,
  createEngagementTracker,
  persistLandingAttribution,
} from '../browser.js'

function createFakeCommerceDb() {
  const accounts = new Map<string, { id: string; pro: number }>([['acct_1', { id: 'acct_1', pro: 0 }]])
  const orders = new Map<string, { transaction_id: string; account: string; price_id: string; status: string }>()
  const events = new Set<string>()

  const makeStmt = (sql: string, args: unknown[] = []): CommerceStatement => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values)
    },
    async first<T = unknown>(): Promise<T | null> {
      if (sql.includes('FROM paddle_events WHERE event_id=')) {
        return events.has(String(args[0])) ? ({ ok: 1 } as T) : null
      }
      if (sql.includes('FROM paddle_orders WHERE transaction_id=')) {
        return (orders.get(String(args[0])) ?? null) as T | null
      }
      if (sql.includes('SELECT id FROM accounts WHERE id=')) {
        return (accounts.get(String(args[0])) ?? null) as T | null
      }
      return null
    },
    async run() {
      if (sql.includes('INSERT OR IGNORE INTO paddle_events')) {
        const key = String(args[0])
        if (events.has(key)) return { meta: { changes: 0 } }
        events.add(key)
        return { meta: { changes: 1 } }
      }
      if (sql.includes('INSERT OR IGNORE INTO paddle_orders')) {
        const txnId = String(args[0])
        if (!orders.has(txnId)) {
          orders.set(txnId, {
            transaction_id: txnId,
            account: String(args[1]),
            price_id: String(args[2]),
            status: 'pending',
          })
        }
      }
      return { meta: { changes: 1 } }
    },
  })

  const db: CommerceDb = {
    prepare(query: string) {
      return makeStmt(query)
    },
    async batch(stmts: CommerceStatement[]) {
      const results = []
      for (const s of stmts) results.push(await s.run())
      return results
    },
  }
  return { db, accounts, orders, events }
}

function createFakeHonoContext(req: Request, env: Record<string, unknown>): CommerceContext {
  const resHeaders = new Headers()
  return {
    env,
    req: {
      url: req.url,
      method: req.method,
      header: (name: string) => req.headers.get(name) ?? undefined,
      query: (name: string) => new URL(req.url).searchParams.get(name) ?? undefined,
      text: () => req.text(),
      json: () => req.json(),
    },
    header(name: string, value: string) {
      resHeaders.set(name, value)
    },
    json(data: unknown, status = 200) {
      const h = new Headers(resHeaders)
      h.set('content-type', 'application/json')
      return new Response(JSON.stringify(data), { status, headers: h })
    },
    text(data: string, status = 200) {
      return new Response(data, { status, headers: resHeaders })
    },
    html(data: string, status = 200) {
      const h = new Headers(resHeaders)
      h.set('content-type', 'text/html')
      return new Response(data, { status, headers: h })
    },
    redirect(location: string, status = 302) {
      const h = new Headers(resHeaders)
      h.set('location', location)
      return new Response(null, { status, headers: h })
    },
  }
}

describe('SDK Distill Primitives (5 new primitives)', () => {
  describe('1. Billing & Commerce loss-prevention 4 primitives', () => {
    it('rejects non-positive (<= 0) Credit Memo totals in verifyAndNormalizeBillingWebhook and commerce webhook', async () => {
      const secret = 'pdl_ntfset_credit_memo_guard_secret'
      const negPayload = JSON.stringify({
        event_id: 'evt_credit_memo_neg',
        event_type: 'transaction.completed',
        occurred_at: '2026-12-31T00:00:00.000Z',
        data: {
          id: 'txn_neg_1',
          status: 'completed',
          currency_code: 'USD',
          custom_data: { account_id: 'acct_1' },
          items: [{ price: { id: 'pri_pro_1' }, quantity: 1 }],
          details: { totals: { total: '-1900' } },
        },
      })
      const sig = await signPaddleWebhookPayload(negPayload, secret, 1_767_139_200)

      await expect(
        verifyAndNormalizeBillingWebhook({
          provider: 'paddle',
          projectId: 'demo',
          env: 'production',
          rawBody: negPayload,
          signatureHeader: sig,
          webhookSecret: secret,
          nowSeconds: 1_767_139_200,
        }),
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      })

      // Also rejects $0 Stripe invoice.paid
      const stripeZero = JSON.stringify({
        id: 'evt_stripe_zero',
        type: 'invoice.paid',
        created: 1_767_139_200,
        data: {
          object: {
            id: 'in_zero_1',
            amount_paid: 0,
            currency: 'usd',
          },
        },
      })
      const stripeSig = await signStripeWebhookPayload(stripeZero, 'whsec_test', 1_767_139_200)
      await expect(
        verifyAndNormalizeBillingWebhook({
          provider: 'stripe',
          projectId: 'demo',
          env: 'production',
          rawBody: stripeZero,
          signatureHeader: stripeSig,
          webhookSecret: 'whsec_test',
          nowSeconds: 1_767_139_200,
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })

      // Positive amount passes cleanly
      const posPayload = JSON.stringify({
        event_id: 'evt_pos_1',
        event_type: 'transaction.completed',
        occurred_at: '2026-12-31T00:00:00.000Z',
        data: {
          id: 'txn_pos_1',
          status: 'completed',
          currency_code: 'USD',
          details: { totals: { total: '2900' } },
        },
      })
      const posSig = await signPaddleWebhookPayload(posPayload, secret, 1_767_139_200)
      const normalized = await verifyAndNormalizeBillingWebhook({
        provider: 'paddle',
        projectId: 'demo',
        env: 'production',
        rawBody: posPayload,
        signatureHeader: posSig,
        webhookSecret: secret,
        nowSeconds: 1_767_139_200,
      })
      expect(() => assertPositivePaidBillingAmount(normalized)).not.toThrow()
      expect(normalized.amount_cents).toBe(2900)

      // Commerce webhook route intercepts negative Credit Memo before marking order paid or invoking onPaymentConfirmed
      const onPaymentConfirmed = vi.fn()
      const { db, orders } = createFakeCommerceDb()
      const routes = new Map<string, (c: CommerceContext) => Promise<Response>>()
      const app = {
        get: () => {},
        post: (path: string, handler: (c: CommerceContext) => Promise<Response>) => {
          routes.set(path, handler)
        },
        patch: () => {},
        use: () => {},
      }
      const commerce = createCommerce({
        plans: [
          {
            id: 'pro_monthly',
            label: 'Pro',
            mode: 'subscription',
            interval: 'month',
            amountCents: 2900,
            priceEnvKey: 'PADDLE_PRO_PRICE_ID',
          },
        ],
        hooks: { onPaymentConfirmed },
      })
      commerce.register(app)

      const nowSec = Math.floor(Date.now() / 1000)
      const liveNegSig = await signPaddleWebhookPayload(negPayload, secret, nowSec)
      const webhookHandler = routes.get('/api/billing/webhook')!
      const res = await webhookHandler(
        createFakeHonoContext(
          new Request('https://example.com/api/billing/webhook', {
            method: 'POST',
            headers: { 'paddle-signature': liveNegSig, 'content-type': 'application/json' },
            body: negPayload,
          }),
          {
            DB: db,
            ENVIRONMENT: 'production',
            PADDLE_WEBHOOK_SECRET: secret,
            PADDLE_PRO_PRICE_ID: 'pri_pro_1',
          },
        ),
      )
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('Ignored non-positive payment')
      expect(onPaymentConfirmed).not.toHaveBeenCalled()
      expect(orders.size).toBe(0)
    })

    it('builds plan_cycle idempotency keys and computes same-cycle upgrade credit delta accurately', () => {
      expect(buildPlanCycleIdempotencyKey('sub_123', '2026-12-01T00:00:00.000Z')).toBe(
        'plan_cycle:sub_123:2026-12-01T00:00:00.000Z',
      )
      expect(buildPlanCycleIdempotencyKey('sub_123', new Date('2026-12-01T00:00:00.000Z'))).toBe(
        'plan_cycle:sub_123:2026-12-01T00:00:00.000Z',
      )

      // Pro (250) -> Studio (1200) => +950 delta
      expect(
        computePlanUpgradeCreditDelta({
          previousPlanCredits: 250,
          nextPlanCredits: 1200,
        }),
      ).toEqual({
        deltaCredits: 950,
        shouldGrant: true,
        previousBaseline: 250,
        nextPlanCredits: 1200,
      })

      // Replay after already granting 1200 in same cycle => 0 delta
      expect(
        computePlanUpgradeCreditDelta({
          previousPlanCredits: 250,
          nextPlanCredits: 1200,
          alreadyGrantedInCycle: 1200,
        }),
      ).toEqual({
        deltaCredits: 0,
        shouldGrant: false,
        previousBaseline: 1200,
        nextPlanCredits: 1200,
      })

      // Downgrade => 0 delta
      expect(
        computePlanUpgradeCreditDelta({
          previousPlanCredits: 1200,
          nextPlanCredits: 250,
        }),
      ).toMatchObject({ deltaCredits: 0, shouldGrant: false })
    })

    it('resolves effective plan: pauses/past_due/unpaid downgrade to free while preserving plan_id for resume', () => {
      const paused = resolveEffectivePlan({ plan_id: 'studio_monthly', status: 'paused' })
      expect(paused).toEqual({
        effective_plan_id: 'free',
        plan_id: 'studio_monthly',
        status: 'paused',
        is_paid_effective: false,
        downgraded_to_free: true,
        resumable: true,
      })

      expect(resolveEffectivePlan({ plan_id: 'pro_monthly', status: 'past_due' })).toMatchObject({
        effective_plan_id: 'free',
        plan_id: 'pro_monthly',
        is_paid_effective: false,
        resumable: true,
      })
      expect(resolveEffectivePlan({ plan_id: 'pro_monthly', status: 'unpaid' })).toMatchObject({
        effective_plan_id: 'free',
        plan_id: 'pro_monthly',
        is_paid_effective: false,
        resumable: true,
      })

      // Resumed restores underlying plan_id immediately
      expect(resolveEffectivePlan({ plan_id: paused.plan_id, status: 'resumed' })).toEqual({
        effective_plan_id: 'studio_monthly',
        plan_id: 'studio_monthly',
        status: 'resumed',
        is_paid_effective: true,
        downgraded_to_free: false,
        resumable: false,
      })

      // Canceled is terminal (not resumable)
      expect(resolveEffectivePlan({ plan_id: 'pro_monthly', status: 'canceled' })).toMatchObject({
        effective_plan_id: 'free',
        is_paid_effective: false,
        resumable: false,
      })
    })

    it('hasNetPaidCredits returns false for welcome-only accounts and immediately flips false after 100% refund', async () => {
      let nowMs = Date.parse('2026-12-01T00:00:00.000Z')
      const ledger = createCreditsLedger(new InMemoryCreditsLedgerStore(), { now: () => nowMs })
      await ledger.init()

      // Free welcome credits do NOT count as net paid credits
      await ledger.grant({
        grantId: 'welcome:u1',
        accountId: 'u1',
        amount: 20,
        source: 'welcome',
      })
      expect(await hasNetPaidCredits(ledger, 'u1', { nowMs })).toBe(false)

      // Paid top-up grants net paid status
      await ledger.grant({
        grantId: 'pay:txn_topup_1',
        accountId: 'u1',
        amount: 250,
        source: 'topup',
        sourceRef: 'txn_topup_1',
      })
      expect(await hasNetPaidCredits(ledger, 'u1', { nowMs })).toBe(true)

      // 100% refund clawback immediately revokes net paid status even though 20 welcome credits remain
      await ledger.clawbackBySourceRef({
        eventId: 'evt_refund_100',
        accountId: 'u1',
        sourceRef: 'txn_topup_1',
        nowMs,
      })
      expect((await ledger.getBalance('u1', nowMs)).available).toBe(20)
      expect(await hasNetPaidCredits(ledger, 'u1', { nowMs })).toBe(false)
    })
  })

  describe('2. Credits bucketed balance view & exact original-bucket refundAllocation', () => {
    it('returns bucketed monthly/topup/welcome balances and next_monthly_expires_at', async () => {
      const baseMs = Date.parse('2026-12-01T00:00:00.000Z')
      const monthExpMs = baseMs + 30 * 86_400_000
      const ledger = createCreditsLedger(new InMemoryCreditsLedgerStore(), { now: () => baseMs })

      await ledger.grant({
        grantId: 'sub_dec',
        accountId: 'u2',
        amount: 250,
        source: 'subscription',
        expiresAtMs: monthExpMs,
      })
      await ledger.grant({
        grantId: 'pack_1',
        accountId: 'u2',
        amount: 100,
        source: 'topup',
      })
      await ledger.grant({
        grantId: 'welcome_u2',
        accountId: 'u2',
        amount: 15,
        source: 'welcome',
      })

      const bucketed = await getBucketedBalance(ledger, 'u2', baseMs)
      expect(bucketed).toEqual({
        monthly_credits: 250,
        topup_credits: 100,
        welcome_credits: 15,
        total_available: 365,
        next_monthly_expires_at: new Date(monthExpMs).toISOString(),
      })
    })

    it('refundAllocation restores non-expired buckets and discards expired monthly credits without laundering to topup', async () => {
      let nowMs = Date.parse('2026-12-01T00:00:00.000Z')
      const monthExpMs = nowMs + 10 * 86_400_000
      const ledger = createCreditsLedger(new InMemoryCreditsLedgerStore(), { now: () => nowMs })

      await ledger.grant({
        grantId: 'sub_dec',
        accountId: 'u3',
        amount: 30,
        source: 'subscription',
        expiresAtMs: monthExpMs,
      })
      await ledger.grant({
        grantId: 'pack_perm',
        accountId: 'u3',
        amount: 50,
        source: 'topup',
      })

      // FIFO consumes 30 from expiring monthly bucket + 20 from permanent top-up pack
      await ledger.reserve({
        operationId: 'op_cross_bucket',
        accountId: 'u3',
        feature: 'geo_sweep',
        amount: 50,
        nowMs,
      })
      await ledger.commit('op_cross_bucket', { nowMs })
      expect(await ledger.getBucketedBalance('u3', nowMs)).toEqual({
        monthly_credits: 0,
        topup_credits: 30,
        welcome_credits: 0,
        total_available: 30,
        next_monthly_expires_at: null,
      })

      // Advance time PAST monthly expiry, then refund the settled operation
      nowMs = monthExpMs + 60_000
      const refundRes = await refundAllocation(ledger, 'op_cross_bucket', {
        reason: 'upstream_timeout',
        nowMs,
      })

      // Permanent top-up portion (20) is restored to pack_perm; expired monthly portion (30) is DISCARDED (never laundered to topup!)
      expect(refundRes.alreadyRefunded).toBe(false)
      expect(refundRes.refundedAmount).toBe(20)
      expect(refundRes.discardedExpiredAmount).toBe(30)
      expect(refundRes.restoredAllocations).toEqual([
        { grantId: 'pack_perm', source: 'topup', amount: 20 },
      ])
      expect(refundRes.discardedAllocations).toEqual([
        { grantId: 'sub_dec', source: 'subscription', amount: 30, reason: 'expired' },
      ])

      const afterBucketed = await ledger.getBucketedBalance('u3', nowMs)
      expect(afterBucketed).toEqual({
        monthly_credits: 0,
        topup_credits: 50,
        welcome_credits: 0,
        total_available: 50,
        next_monthly_expires_at: null,
      })

      // Idempotent replay does not double-refund
      const replay = await ledger.refundAllocation('op_cross_bucket', { nowMs })
      expect(replay.alreadyRefunded).toBe(true)
      expect(replay.refundedAmount).toBe(0)
    })
  })

  describe('3. One-time digital pack commerce primitive createDigitalPackHandlers()', () => {
    it('verifies Paddle webhook, fulfills idempotently, signs download token, enforces IP daily limit, and revokes on refund', async () => {
      const nowMs = Date.parse('2026-12-31T10:00:00.000Z')
      const nowSec = Math.floor(nowMs / 1000)
      const webhookSecret = 'pdl_ntfset_pack_secret_123'
      const downloadSecret = 'dl_hmac_secret_abc'
      const store = new InMemoryDigitalPackOrderStore()
      const fulfilledSpy = vi.fn()

      const handlers = createDigitalPackHandlers({
        paddleWebhookSecret: webhookSecret,
        downloadSecret,
        priceToPackMap: { pri_wac_pack: 'winter_arc_pdf_pack' },
        downloadBaseUrl: 'https://winterarccontract.com/api/pack/download',
        dailyIpLimit: 2,
        orderStore: store,
        nowMs: () => nowMs,
        onOrderFulfilled: fulfilledSpy,
        resolveAsset: ({ packId, order }) =>
          new Response(`PDF:${packId}:${order.orderId}`, {
            status: 200,
            headers: { 'content-type': 'application/pdf' },
          }),
      })

      const body = JSON.stringify({
        event_id: 'evt_pack_1',
        event_type: 'transaction.completed',
        occurred_at: '2026-12-31T10:00:00.000Z',
        data: {
          id: 'txn_pack_001',
          status: 'completed',
          currency_code: 'USD',
          items: [{ price: { id: 'pri_wac_pack' }, quantity: 1 }],
          details: { totals: { total: '500' } },
          custom_data: { email: 'buyer@example.com' },
        },
      })
      const sig = await signPaddleWebhookPayload(body, webhookSecret, nowSec)

      // Bad signature rejected 401
      const badRes = await handlers.handleWebhook(
        new Request('https://winterarccontract.com/api/pack/webhook', {
          method: 'POST',
          headers: { 'paddle-signature': 'ts=123;h1=deadbeef' },
          body,
        }),
      )
      expect(badRes.status).toBe(401)

      // First fulfillment succeeds & issues signed download token
      const okRes = await handlers.handleWebhook(
        new Request('https://winterarccontract.com/api/pack/webhook', {
          method: 'POST',
          headers: { 'paddle-signature': sig },
          body,
        }),
      )
      expect(okRes.status).toBe(200)
      const okJson = (await okRes.json()) as {
        order_id: string
        pack_id: string
        already_fulfilled: boolean
        download_token: string
        download_url: string
      }
      expect(okJson.order_id).toBe('txn_pack_001')
      expect(okJson.pack_id).toBe('winter_arc_pdf_pack')
      expect(okJson.already_fulfilled).toBe(false)
      expect(okJson.download_url).toContain('?token=')
      expect(fulfilledSpy).toHaveBeenCalledTimes(1)

      // Replay is idempotent
      const replayRes = await handlers.handleWebhook(
        new Request('https://winterarccontract.com/api/pack/webhook', {
          method: 'POST',
          headers: { 'paddle-signature': sig },
          body,
        }),
      )
      expect(((await replayRes.json()) as { already_fulfilled: boolean }).already_fulfilled).toBe(true)
      expect(fulfilledSpy).toHaveBeenCalledTimes(1)

      // Downloads allowed up to dailyIpLimit=2, 3rd hits 429
      const dlReq = () =>
        new Request(`https://winterarccontract.com/api/pack/download?token=${encodeURIComponent(okJson.download_token)}`, {
          headers: { 'cf-connecting-ip': '203.0.113.42' },
        })
      const d1 = await handlers.handleDownload(dlReq())
      expect(d1.status).toBe(200)
      expect(await d1.text()).toBe('PDF:winter_arc_pdf_pack:txn_pack_001')
      expect((await handlers.handleDownload(dlReq())).status).toBe(200)
      const d3 = await handlers.handleDownload(dlReq())
      expect(d3.status).toBe(429)

      // Refund immediately revokes download access (even from a fresh IP)
      const refundBody = JSON.stringify({
        event_id: 'evt_pack_refund',
        event_type: 'adjustment.created',
        data: { transaction_id: 'txn_pack_001', action: 'refund', status: 'approved' },
      })
      const refundSig = await signPaddleWebhookPayload(refundBody, webhookSecret, nowSec)
      const revRes = await handlers.handleWebhook(
        new Request('https://winterarccontract.com/api/pack/webhook', {
          method: 'POST',
          headers: { 'paddle-signature': refundSig },
          body: refundBody,
        }),
      )
      expect(revRes.status).toBe(200)
      const afterRevoke = await handlers.handleDownload(
        new Request(`https://winterarccontract.com/api/pack/download?token=${encodeURIComponent(okJson.download_token)}`, {
          headers: { 'cf-connecting-ip': '198.51.100.7' },
        }),
      )
      expect(afterRevoke.status).toBe(403)
    })
  })

  describe('4. SEO Bing permanent verification & static UTF-8 headers middleware', () => {
    it('renders BingSiteAuth.xml, msvalidate.01 meta tag, and enforces charset=utf-8 across robots/llms*/sitemap*/BingSiteAuth.xml', async () => {
      const xml = renderBingSiteAuthXml('AABBCCDD11223344')
      expect(xml).toContain('<?xml version="1.0"?>')
      expect(xml).toContain('<user>AABBCCDD11223344</user>')
      expect(() => renderBingSiteAuthXml('<bad>')).toThrow()

      const meta = buildPageHeadMeta({
        title: 'Demo Tool',
        description: 'Fast demo tool',
        canonicalUrl: 'https://demo.example.com/',
        env: 'production',
        bingSiteVerification: 'AABBCCDD11223344',
      })
      const html = renderPageHeadHtml(meta)
      expect(html).toContain('<meta name="msvalidate.01" content="AABBCCDD11223344" />')

      const mw = createStaticSeoHeadersMiddleware()
      for (const [path, rawCt, expected] of [
        ['/robots.txt', 'text/plain', 'text/plain; charset=utf-8'],
        ['/llms.txt', 'text/plain', 'text/plain; charset=utf-8'],
        ['/llms-full.txt', 'text/plain', 'text/plain; charset=utf-8'],
        ['/sitemap.xml', 'application/xml', 'application/xml; charset=utf-8'],
        ['/sitemap-0.xml', 'application/xml', 'application/xml; charset=utf-8'],
        ['/BingSiteAuth.xml', 'application/xml', 'application/xml; charset=utf-8'],
      ] as const) {
        const ctx = {
          req: { url: `https://demo.example.com${path}`, path },
          res: new Response('ok', { headers: { 'content-type': rawCt } }),
        }
        await mw(ctx, async () => {})
        expect(ctx.res.headers.get('content-type')).toBe(expected)
      }
    })
  })

  describe('5. Telemetry-lite Edge Analytics Relay & Browser Engagement/Landing Attribution', () => {
    it('createEdgeAnalyticsRelay relays via Service Binding + waitUntil and filters QA/Bot traffic', async () => {
      const serviceCalls: Array<{ url: string; body: string }> = []
      const env: TelemetryLiteEnv = {
        AISAAS_DASHBOARD_TOKEN: 'tok_relay_1',
        AISAAS_PROJECT_ID: 'wac',
        ENVIRONMENT: 'production',
        DASHBOARD: {
          fetch: async (input, init) => {
            serviceCalls.push({ url: String(input), body: String(init?.body ?? '') })
            return new Response(JSON.stringify({ ok: true }), { status: 200 })
          },
        },
      }
      const queued: Promise<unknown>[] = []
      const ctx: WaitUntilContext = { waitUntil: (p) => queued.push(p) }
      const relay = createEdgeAnalyticsRelay({ projectId: 'wac' })
      const wrapped = relay.wrap(async () => new Response('static-page', { status: 200 }))

      // Pass-through for non-/e routes
      const pageRes = await wrapped(new Request('https://winterarccontract.com/'), env, ctx)
      expect(await pageRes.text()).toBe('static-page')

      // QA request filtered with 0 forwarded events
      const qaRes = await wrapped(
        new Request('https://winterarccontract.com/e', {
          method: 'POST',
          headers: { 'x-aisaas-qa': '1', 'content-type': 'application/json' },
          body: JSON.stringify({ event_name: 'page_view' }),
        }),
        env,
        ctx,
      )
      expect(qaRes.status).toBe(202)
      expect((await qaRes.json()) as { filtered: boolean }).toMatchObject({ accepted: 0, filtered: true })
      expect(serviceCalls).toHaveLength(0)

      // Human request forwarded via Service Binding inside waitUntil
      const humanRes = await wrapped(
        new Request('https://winterarccontract.com/e', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'Mozilla/5.0 Chrome/128.0',
            'cf-ipcountry': 'US',
          },
          body: JSON.stringify({
            events: [{ event_name: 'contract_generated', visitor_id: 'v_human_1' }],
          }),
        }),
        env,
        ctx,
      )
      expect(humanRes.status).toBe(202)
      await Promise.all(queued)
      expect(serviceCalls).toHaveLength(1)
      expect(serviceCalls[0]!.url).toContain('/v1/projects/wac/environments/production/events/batch')
      expect(serviceCalls[0]!.body).toContain('contract_generated')
    })

    it('createEngagementTracker enforces 500ms dwell + 40px scroll and persistLandingAttribution preserves SPA + sample split tags', () => {
      const mem = new Map<string, string>()
      const storage = {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => {
          mem.set(k, v)
        },
        removeItem: (k: string) => {
          mem.delete(k)
        },
      }

      // First landing with UTM + sample split tag
      const first = persistLandingAttribution({
        locationHref: 'https://demo.example.com/tool?utm_source=reddit&utm_campaign=launch&sample=invoice-demo',
        referrer: 'https://www.reddit.com/',
        storage,
      })
      expect(first).toMatchObject({
        landing_path: '/tool',
        utm_source: 'reddit',
        utm_campaign: 'launch',
        referrer: 'https://www.reddit.com/',
        is_sample: true,
        sample_key: 'invoice-demo',
      })

      // Subsequent SPA route transition preserves original landing attribution
      const second = persistLandingAttribution({
        locationHref: 'https://demo.example.com/pricing',
        storage,
      })
      expect(second.landing_path).toBe('/tool')
      expect(second.utm_source).toBe('reddit')
      expect(second.is_sample).toBe(true)
      expect(second.sample_key).toBe('invoice-demo')

      // Engagement tracker: requires BOTH dwell >= 500ms AND scrollY >= 40px
      let nowMs = 10_000
      const tracker = createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo',
        env: 'production',
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        storage,
        locationHref: 'https://demo.example.com/tool?sample=invoice-demo',
      })
      const engagedPayloads: unknown[] = []
      const eng = createEngagementTracker({
        minDwellMs: 500,
        minScrollY: 40,
        tracker,
        isSample: true,
        sampleKey: 'invoice-demo',
        now: () => nowMs,
        autoAttach: false,
        onEngage: (p) => engagedPayloads.push(p),
      })

      // Scroll 80px at 200ms -> too early (dwell < 500ms)
      nowMs = 10_200
      expect(eng.recordScroll(80)).toBe(false)
      expect(engagedPayloads).toHaveLength(0)

      // Dwell 600ms with scroll 80px -> fires once
      nowMs = 10_600
      expect(eng.checkNow()).toBe(true)
      expect(engagedPayloads).toHaveLength(1)
      expect(engagedPayloads[0]).toMatchObject({
        event_name: 'engaged_view',
        dwell_ms: 600,
        max_scroll_y: 80,
        is_sample: true,
        sample_key: 'invoice-demo',
      })

      // One-shot: further checks do not re-emit
      nowMs = 12_000
      eng.recordScroll(300)
      expect(engagedPayloads).toHaveLength(1)
      eng.destroy()
    })
  })
})
