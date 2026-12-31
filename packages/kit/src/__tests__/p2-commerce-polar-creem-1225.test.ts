import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DashboardPaymentFact } from '../analytics.js'
import {
  signCreemWebhookPayload,
  signPolarWebhookPayload,
  signStripeWebhookPayload,
  verifyCreemWebhookSignature,
  verifyPolarWebhookSignature,
} from '../billing.js'
import {
  createPolarCustomerPortalSession,
  registerCommerce,
  type CommerceApp,
  type CommerceContext,
  type CommerceDb,
  type CommercePaymentEvent,
  type CommerceRefundEvent,
  type CommerceStatement,
  type CommerceSubscriptionEvent,
  type PlanDefinition,
} from '../commerce.js'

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

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('P1 Stripe Webhook Hardening & Incremental Refund Delta', () => {
  it('rejects tampered or missing Stripe-Signature at POST /api/billing/webhook with HTTP 401', async () => {
    const { db, DB } = createCommerceSqlite()
    try {
      const origin = 'https://stripe-sec.example.com'
      const whSecret = 'whsec_stripe_route_sec_001'
      const payments: CommercePaymentEvent[] = []
      const facts: DashboardPaymentFact[] = []

      const app = new MiniApp()
      registerCommerce(app, {
        provider: 'stripe',
        plans: [
          {
            id: 'pro_annual',
            label: 'Pro Annual',
            mode: 'subscription',
            interval: 'year',
            amountCents: 10000,
            stripePriceEnvKey: 'STRIPE_ANNUAL_PRICE_ID',
          },
        ],
        paymentFactForwarder: () => ({
          forwardInBackground: (_ctx, f) => facts.push(...f),
        }),
        hooks: {
          onPaymentConfirmed: (e) => {
            payments.push(e)
          },
        },
      })

      seedSession(db, 'acct_sec_1', 0)
      const env = {
        DB,
        ENVIRONMENT: 'sandbox',
        STRIPE_SECRET_KEY: 'sk_test_route_sec_1',
        STRIPE_WEBHOOK_SECRET: whSecret,
        STRIPE_ANNUAL_PRICE_ID: 'price_annual_100',
      }

      const rawBody = JSON.stringify({
        id: 'evt_tampered_1',
        type: 'checkout.session.completed',
        created: 1_766_650_000,
        data: {
          object: {
            id: 'cs_tampered_1',
            payment_status: 'paid',
            payment_intent: 'pi_tampered_1',
            amount_total: 10000,
            currency: 'usd',
            metadata: { account_id: 'acct_sec_1', plan: 'pro_annual' },
          },
        },
      })
      const validSig = await signStripeWebhookPayload(rawBody, whSecret)
      // Tamper the hex digest by flipping the last nibble
      const tamperedSig =
        validSig.slice(0, -1) + (validSig.endsWith('0') ? '1' : '0')

      const badRes = await app.request(
        `${origin}/api/billing/webhook`,
        {
          method: 'POST',
          headers: { 'Stripe-Signature': tamperedSig, 'Content-Type': 'application/json' },
          body: rawBody,
        },
        env,
      )
      expect(badRes.status).toBe(401)

      // Missing Stripe-Signature header when active provider is stripe -> also 401
      const missingRes = await app.request(
        `${origin}/api/billing/webhook`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: rawBody,
        },
        env,
      )
      expect(missingRes.status).toBe(401)

      expect(payments).toHaveLength(0)
      expect(facts).toHaveLength(0)
      expect(
        (db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_sec_1') as { pro: number }).pro,
      ).toBe(0)
    } finally {
      db.close()
    }
  })

  it('computes exact incremental delta on sequential Stripe charge.refunded ($20 then $20 on $100 order) across previous_attributes, refunds.data[0].amount, and DB fallback', async () => {
    const { db, DB } = createCommerceSqlite()
    try {
      const origin = 'https://stripe-refund.example.com'
      const whSecret = 'whsec_stripe_delta_test'
      const refunds: CommerceRefundEvent[] = []
      const facts: DashboardPaymentFact[] = []

      const plans: PlanDefinition[] = [
        {
          id: 'pro_100',
          label: 'Pro $100',
          mode: 'one_time',
          amountCents: 10000,
          stripePriceEnvKey: 'STRIPE_PRO100_PRICE_ID',
        },
      ]

      const app = new MiniApp()
      registerCommerce(app, {
        provider: 'stripe',
        plans,
        paymentFactForwarder: () => ({
          forwardInBackground: (_ctx, f) => facts.push(...f),
        }),
        hooks: {
          onRefund: (e) => {
            refunds.push(e)
          },
        },
      })

      const env = {
        DB,
        ENVIRONMENT: 'sandbox',
        STRIPE_SECRET_KEY: 'sk_test_delta_1',
        STRIPE_WEBHOOK_SECRET: whSecret,
        STRIPE_PRO100_PRICE_ID: 'price_pro_100',
      }

      const sendStripe = async (payloadObj: Record<string, unknown>) => {
        const raw = JSON.stringify(payloadObj)
        const sig = await signStripeWebhookPayload(raw, whSecret)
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

      // --- Case A: sequential $20 then $20 then $60 via previous_attributes.amount_refunded ---
      seedSession(db, 'acct_delta_a', 0)
      expect(
        (
          await sendStripe({
            id: 'evt_pay_a',
            type: 'checkout.session.completed',
            created: 1_766_650_000,
            data: {
              object: {
                id: 'cs_a',
                payment_status: 'paid',
                payment_intent: 'pi_delta_a',
                customer: 'cus_delta_a',
                amount_total: 10000,
                currency: 'usd',
                metadata: { account_id: 'acct_delta_a', plan: 'pro_100' },
              },
            },
          })
        ).status,
      ).toBe(200)

      // 1st refund: $20
      const refA1 = await sendStripe({
        id: 'evt_ref_a1',
        type: 'charge.refunded',
        created: 1_766_650_100,
        data: {
          object: {
            id: 'ch_delta_a',
            payment_intent: 'pi_delta_a',
            customer: 'cus_delta_a',
            amount: 10000,
            amount_refunded: 2000,
            refunded: false,
            currency: 'usd',
          },
          previous_attributes: { amount_refunded: 0 },
        },
      })
      expect(refA1.status).toBe(200)

      // 2nd refund: another $20 (cumulative amount_refunded = 4000, previous_attributes = 2000) -> delta MUST be 2000, NOT 4000!
      const refA2 = await sendStripe({
        id: 'evt_ref_a2',
        type: 'charge.refunded',
        created: 1_766_650_200,
        data: {
          object: {
            id: 'ch_delta_a',
            payment_intent: 'pi_delta_a',
            customer: 'cus_delta_a',
            amount: 10000,
            amount_refunded: 4000,
            refunded: false,
            currency: 'usd',
          },
          previous_attributes: { amount_refunded: 2000 },
        },
      })
      expect(refA2.status).toBe(200)

      // 3rd refund: remaining $60 (cumulative 10000, previous 4000) -> delta MUST be 6000, full refund revokes Pro!
      const refA3 = await sendStripe({
        id: 'evt_ref_a3',
        type: 'charge.refunded',
        created: 1_766_650_300,
        data: {
          object: {
            id: 'ch_delta_a',
            payment_intent: 'pi_delta_a',
            customer: 'cus_delta_a',
            amount: 10000,
            amount_refunded: 10000,
            refunded: true,
            currency: 'usd',
          },
          previous_attributes: { amount_refunded: 4000 },
        },
      })
      expect(refA3.status).toBe(200)

      expect(refunds).toHaveLength(3)
      expect(refunds[0]).toMatchObject({ amountCents: 2000, partial: true })
      expect(refunds[1]).toMatchObject({ amountCents: 2000, partial: true })
      expect(refunds[2]).toMatchObject({ amountCents: 6000, partial: false })

      const refundFactsA = facts.filter((f) => f.order_id === 'pi_delta_a' && f.fact_type === 'refund')
      expect(refundFactsA.map((f) => f.refund_usd)).toEqual([20, 20, 60])
      expect(
        (db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_delta_a') as { pro: number }).pro,
      ).toBe(0)

      // --- Case B: sequential $20 then $20 via refunds.data[0].amount ---
      seedSession(db, 'acct_delta_b', 0)
      await sendStripe({
        id: 'evt_pay_b',
        type: 'checkout.session.completed',
        created: 1_766_651_000,
        data: {
          object: {
            id: 'cs_b',
            payment_status: 'paid',
            payment_intent: 'pi_delta_b',
            customer: 'cus_delta_b',
            amount_total: 10000,
            currency: 'usd',
            metadata: { account_id: 'acct_delta_b', plan: 'pro_100' },
          },
        },
      })

      await sendStripe({
        id: 'evt_ref_b1',
        type: 'charge.refunded',
        created: 1_766_651_100,
        data: {
          object: {
            id: 'ch_delta_b',
            payment_intent: 'pi_delta_b',
            customer: 'cus_delta_b',
            amount: 10000,
            amount_refunded: 2000,
            refunds: { data: [{ id: 're_b1', amount: 2000 }] },
            currency: 'usd',
          },
        },
      })

      await sendStripe({
        id: 'evt_ref_b2',
        type: 'charge.refunded',
        created: 1_766_651_200,
        data: {
          object: {
            id: 'ch_delta_b',
            payment_intent: 'pi_delta_b',
            customer: 'cus_delta_b',
            amount: 10000,
            amount_refunded: 4000,
            refunds: { data: [{ id: 're_b2', amount: 2000 }, { id: 're_b1', amount: 2000 }] },
            currency: 'usd',
          },
        },
      })

      expect(refunds[3]).toMatchObject({ transactionId: 'pi_delta_b', amountCents: 2000, partial: true })
      expect(refunds[4]).toMatchObject({ transactionId: 'pi_delta_b', amountCents: 2000, partial: true })

      // --- Case C: sequential partial refunds without previous_attributes or refunds.data (DB fallback) ---
      seedSession(db, 'acct_delta_c', 0)
      await sendStripe({
        id: 'evt_pay_c',
        type: 'checkout.session.completed',
        created: 1_766_652_000,
        data: {
          object: {
            id: 'cs_c',
            payment_status: 'paid',
            payment_intent: 'pi_delta_c',
            customer: 'cus_delta_c',
            amount_total: 10000,
            currency: 'usd',
            metadata: { account_id: 'acct_delta_c', plan: 'pro_100' },
          },
        },
      })

      await sendStripe({
        id: 'evt_ref_c1',
        type: 'charge.refunded',
        created: 1_766_652_100,
        data: {
          object: {
            id: 'ch_delta_c',
            payment_intent: 'pi_delta_c',
            amount: 10000,
            amount_refunded: 2000,
            currency: 'usd',
          },
        },
      })
      await sendStripe({
        id: 'evt_ref_c2',
        type: 'charge.refunded',
        created: 1_766_652_200,
        data: {
          object: {
            id: 'ch_delta_c',
            payment_intent: 'pi_delta_c',
            amount: 10000,
            amount_refunded: 4000,
            currency: 'usd',
          },
        },
      })

      expect(refunds[5]).toMatchObject({ transactionId: 'pi_delta_c', amountCents: 2000, partial: true })
      expect(refunds[6]).toMatchObject({ transactionId: 'pi_delta_c', amountCents: 2000, partial: true })
    } finally {
      db.close()
    }
  })
})

describe('Polar.sh Payment Driver (Standard Webhooks, Checkout, Portal, Refunds)', () => {
  it('verifies Polar Standard Webhooks signatures with whsec_<base64> & raw secrets and enforces ±300s replay window', async () => {
    const b64Secret = 'whsec_' + Buffer.from('super-secret-polar-key-32bytes!!').toString('base64')
    const rawSecret = 'polar_whs_raw_secret_abc123'
    const payload = JSON.stringify({ type: 'order.paid', data: { id: 'ord_1' } })
    const nowSec = 1_766_650_000

    for (const secret of [b64Secret, rawSecret]) {
      const signed = await signPolarWebhookPayload(payload, secret, {
        webhookId: 'msg_test_1',
        timestampSec: nowSec,
      })
      const okRes = await verifyPolarWebhookSignature(
        payload,
        {
          webhookId: signed.webhookId,
          webhookTimestamp: signed.webhookTimestamp,
          webhookSignature: signed.webhookSignature,
        },
        secret,
        { nowSeconds: nowSec + 120 },
      )
      expect(okRes).toMatchObject({ ok: true, webhookId: 'msg_test_1', timestamp: nowSec })

      // Multiple signatures in space-delimited header (secret rotation)
      const rotatedRes = await verifyPolarWebhookSignature(
        payload,
        {
          webhookId: signed.webhookId,
          webhookTimestamp: signed.webhookTimestamp,
          webhookSignature: `v1,invalidbase64== ${signed.webhookSignature}`,
        },
        secret,
        { nowSeconds: nowSec },
      )
      expect(rotatedRes.ok).toBe(true)

      // Tampered payload rejected
      const tampered = await verifyPolarWebhookSignature(
        payload + ' ',
        {
          webhookId: signed.webhookId,
          webhookTimestamp: signed.webhookTimestamp,
          webhookSignature: signed.webhookSignature,
        },
        secret,
        { nowSeconds: nowSec },
      )
      expect(tampered).toMatchObject({ ok: false, reason: 'signature_mismatch' })

      // Expired timestamp (>300s) rejected
      const expired = await verifyPolarWebhookSignature(
        payload,
        {
          webhookId: signed.webhookId,
          webhookTimestamp: signed.webhookTimestamp,
          webhookSignature: signed.webhookSignature,
        },
        secret,
        { nowSeconds: nowSec + 301 },
      )
      expect(expired).toMatchObject({ ok: false, reason: 'timestamp_outside_tolerance' })
    }
  })

  it('supports end-to-end Polar checkout, customer portal, valid/tampered webhooks, idempotency replay, subscription lifecycle, and refund', async () => {
    const { db, DB } = createCommerceSqlite()
    try {
      const origin = 'https://polar-app.example.com'
      const whSecret = 'whsec_' + Buffer.from('polar-e2e-webhook-secret-key-99!').toString('base64')
      const payments: CommercePaymentEvent[] = []
      const refunds: CommerceRefundEvent[] = []
      const subs: CommerceSubscriptionEvent[] = []
      const facts: DashboardPaymentFact[] = []

      const app = new MiniApp()
      registerCommerce(app, {
        provider: 'polar',
        plans: [
          {
            id: 'pro_monthly',
            label: 'Pro Monthly',
            mode: 'subscription',
            interval: 'month',
            amountCents: 2900,
            polarProductEnvKey: 'POLAR_PRO_PRODUCT_ID',
          },
        ],
        paymentFactForwarder: () => ({
          forwardInBackground: (_ctx, f) => facts.push(...f),
        }),
        hooks: {
          onPaymentConfirmed: (e) => {
            payments.push(e)
          },
          onRefund: (e) => {
            refunds.push(e)
          },
          onSubscriptionChanged: (e) => {
            subs.push(e)
          },
        },
      })

      const env = {
        DB,
        ENVIRONMENT: 'sandbox',
        POLAR_ENV: 'sandbox',
        POLAR_ACCESS_TOKEN: 'polar_oat_sandbox_token_123',
        POLAR_WEBHOOK_SECRET: whSecret,
        POLAR_PRO_PRODUCT_ID: 'prod_polar_pro_1',
      }

      const cookie = seedSession(db, 'acct_polar_1', 0, 'polar@example.com')

      // 1. /api/billing/config advertises polar
      const cfg = (await (await app.request(`${origin}/api/billing/config`, {}, env)).json()) as Record<
        string,
        unknown
      >
      expect(cfg).toMatchObject({ provider: 'polar', polar: true })

      // 2. POST /api/billing/checkout calls sandbox-api.polar.sh/v1/checkouts/ with metadata { account, plan, order_id }
      let capturedPolarBody: Record<string, unknown> | null = null
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          expect(url).toBe('https://sandbox-api.polar.sh/v1/checkouts/')
          expect((init?.headers as Record<string, string>)?.Authorization).toBe(
            'Bearer polar_oat_sandbox_token_123',
          )
          capturedPolarBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return Response.json({
            id: 'chk_polar_1',
            url: 'https://sandbox-checkout.polar.sh/chk_polar_1',
          })
        }),
      )

      const chkRes = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_monthly', via: 'yt_creator' }),
        },
        env,
      )
      expect(chkRes.status).toBe(200)
      const chkJson = (await chkRes.json()) as Record<string, unknown>
      expect(chkJson).toMatchObject({
        provider: 'polar',
        checkout_id: 'chk_polar_1',
        url: 'https://sandbox-checkout.polar.sh/chk_polar_1',
        plan: 'pro_monthly',
        affiliate_ref: 'yt_creator',
      })
      expect((capturedPolarBody as any)?.product_id).toBe('prod_polar_pro_1')
      expect((capturedPolarBody as any)?.metadata).toMatchObject({
        account: 'acct_polar_1',
        plan: 'pro_monthly',
        order_id: chkJson.order_id,
        affiliate_ref: 'yt_creator',
      })

      const sendPolarWh = async (
        payloadObj: Record<string, unknown>,
        webhookId: string,
        tamper = false,
      ) => {
        const raw = JSON.stringify(payloadObj)
        const signed = await signPolarWebhookPayload(raw, whSecret, { webhookId })
        return app.request(
          `${origin}/api/billing/webhook`,
          {
            method: 'POST',
            headers: {
              'webhook-id': signed.webhookId,
              'webhook-timestamp': signed.webhookTimestamp,
              'webhook-signature': tamper ? 'v1,AAAAtamperedSignature==' : signed.webhookSignature,
              'Content-Type': 'application/json',
            },
            body: raw,
          },
          env,
        )
      }

      // 3. Tampered webhook signature -> HTTP 401
      const badWh = await sendPolarWh(
        {
          type: 'order.paid',
          data: {
            id: 'ord_polar_1',
            checkout_id: 'chk_polar_1',
            customer_id: 'cust_polar_uuid_1',
            subscription_id: 'sub_polar_1',
            product_id: 'prod_polar_pro_1',
            total_amount: 2900,
            currency: 'usd',
            metadata: { account: 'acct_polar_1', plan: 'pro_monthly', order_id: chkJson.order_id },
          },
        },
        'msg_polar_bad_1',
        true,
      )
      expect(badWh.status).toBe(401)
      expect(payments).toHaveLength(0)

      // 4. Valid `order.paid` webhook activates Pro & fires hooks + payment fact
      const paidEvent = {
        type: 'order.paid',
        timestamp: '2026-12-25T10:00:00.000Z',
        data: {
          id: 'ord_polar_1',
          checkout_id: 'chk_polar_1',
          customer_id: 'cust_polar_uuid_1',
          subscription_id: 'sub_polar_1',
          product_id: 'prod_polar_pro_1',
          total_amount: 2900,
          currency: 'usd',
          metadata: {
            account: 'acct_polar_1',
            plan: 'pro_monthly',
            order_id: chkJson.order_id,
            affiliate_ref: 'yt_creator',
          },
        },
      }
      expect((await sendPolarWh(paidEvent, 'msg_polar_paid_1')).status).toBe(200)
      expect(payments).toHaveLength(1)
      expect(payments[0]).toMatchObject({
        provider: 'polar',
        accountId: 'acct_polar_1',
        planId: 'pro_monthly',
        transactionId: 'ord_polar_1',
        subscriptionId: 'sub_polar_1',
        amountCents: 2900,
        affiliateRef: 'yt_creator',
      })
      expect(facts).toHaveLength(1)
      expect(facts[0]).toMatchObject({ provider: 'polar', gross_usd: 29, status: 'paid' })
      expect(
        (db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_polar_1') as { pro: number }).pro,
      ).toBe(1)

      // 5. Idempotency replay of identical `webhook-id` -> HTTP 200, zero duplicate hooks/facts
      expect((await sendPolarWh(paidEvent, 'msg_polar_paid_1')).status).toBe(200)
      expect(payments).toHaveLength(1)
      expect(facts).toHaveLength(1)

      // 6. Customer portal via POST /api/billing/portal AND standalone helper
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          expect(url).toBe('https://sandbox-api.polar.sh/v1/customer-sessions/')
          expect(JSON.parse(String(init?.body ?? '{}'))).toEqual({
            customer_id: 'cust_polar_uuid_1',
          })
          return Response.json({
            customer_portal_url: 'https://sandbox.polar.sh/acme/portal?customer_session_token=tok_1',
          })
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
        provider: 'polar',
        url: 'https://sandbox.polar.sh/acme/portal?customer_session_token=tok_1',
      })

      const directPortal = await createPolarCustomerPortalSession({
        accessToken: 'polar_oat_sandbox_token_123',
        customerId: 'cust_polar_uuid_1',
        sandbox: true,
      })
      expect(directPortal).toMatchObject({
        ok: true,
        url: 'https://sandbox.polar.sh/acme/portal?customer_session_token=tok_1',
      })

      // 7. Subscription lifecycle (`subscription.updated` -> `subscription.canceled`)
      expect(
        (
          await sendPolarWh(
            {
              type: 'subscription.updated',
              timestamp: '2026-12-25T10:05:00.000Z',
              data: {
                id: 'sub_polar_1',
                customer_id: 'cust_polar_uuid_1',
                product_id: 'prod_polar_pro_1',
                status: 'active',
                current_period_end: '2027-01-25T10:00:00.000Z',
                metadata: { account: 'acct_polar_1', plan: 'pro_monthly' },
              },
            },
            'msg_polar_sub_upd_1',
          )
        ).status,
      ).toBe(200)
      expect(subs).toHaveLength(1)
      expect(subs[0]).toMatchObject({ subscriptionId: 'sub_polar_1', status: 'active' })

      // 8. Partial refund then full refund (`order.refunded`)
      expect(
        (
          await sendPolarWh(
            {
              type: 'order.refunded',
              timestamp: '2026-12-25T10:10:00.000Z',
              data: {
                id: 'ord_polar_1',
                customer_id: 'cust_polar_uuid_1',
                subscription_id: 'sub_polar_1',
                total_amount: 2900,
                refunded_amount: 1000,
                status: 'partially_refunded',
                currency: 'usd',
              },
            },
            'msg_polar_ref_partial_1',
          )
        ).status,
      ).toBe(200)
      expect(refunds).toHaveLength(1)
      expect(refunds[0]).toMatchObject({ provider: 'polar', partial: true, amountCents: 1000 })
      expect(
        (db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_polar_1') as { pro: number }).pro,
      ).toBe(1)

      expect(
        (
          await sendPolarWh(
            {
              type: 'order.refunded',
              timestamp: '2026-12-25T10:15:00.000Z',
              data: {
                id: 'ord_polar_1',
                customer_id: 'cust_polar_uuid_1',
                subscription_id: 'sub_polar_1',
                total_amount: 2900,
                refunded_amount: 2900,
                status: 'refunded',
                currency: 'usd',
              },
            },
            'msg_polar_ref_full_1',
          )
        ).status,
      ).toBe(200)
      expect(refunds).toHaveLength(2)
      expect(refunds[1]).toMatchObject({ provider: 'polar', partial: false, amountCents: 1900 })
      expect(
        (db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_polar_1') as { pro: number }).pro,
      ).toBe(0)

      // 9. `subscription.canceled`
      expect(
        (
          await sendPolarWh(
            {
              type: 'subscription.canceled',
              timestamp: '2026-12-25T10:20:00.000Z',
              data: {
                id: 'sub_polar_1',
                customer_id: 'cust_polar_uuid_1',
                product_id: 'prod_polar_pro_1',
                status: 'canceled',
              },
            },
            'msg_polar_sub_cancel_1',
          )
        ).status,
      ).toBe(200)
      expect(subs).toHaveLength(2)
      expect(subs[1]).toMatchObject({ subscriptionId: 'sub_polar_1', status: 'canceled' })
    } finally {
      db.close()
    }
  })
})

describe('Creem Payment Driver (HMAC-SHA256 Webhooks, Checkout, Portal, Refunds)', () => {
  it('verifies Creem HMAC-SHA256 hex signatures and rejects tampered/malformed headers', async () => {
    const secret = 'creem_whsec_unit_123'
    const payload = JSON.stringify({ id: 'evt_1', eventType: 'checkout.completed', object: {} })
    const sig = await signCreemWebhookPayload(payload, secret)

    expect(await verifyCreemWebhookSignature(payload, sig, secret)).toEqual({ ok: true })
    expect(await verifyCreemWebhookSignature(payload + 'x', sig, secret)).toEqual({
      ok: false,
      reason: 'signature_mismatch',
    })
    expect(await verifyCreemWebhookSignature(payload, 'not-hex', secret)).toEqual({
      ok: false,
      reason: 'malformed_signature_header',
    })
    expect(await verifyCreemWebhookSignature(payload, null, secret)).toEqual({
      ok: false,
      reason: 'missing_signature_header',
    })
  })

  it('supports end-to-end Creem checkout, valid/tampered webhooks, idempotency replay, subscription lifecycle, portal, and refund', async () => {
    const { db, DB } = createCommerceSqlite()
    try {
      const origin = 'https://creem-app.example.com'
      const whSecret = 'creem_whsec_e2e_456'
      const payments: CommercePaymentEvent[] = []
      const refunds: CommerceRefundEvent[] = []
      const subs: CommerceSubscriptionEvent[] = []
      const facts: DashboardPaymentFact[] = []

      const app = new MiniApp()
      registerCommerce(app, {
        provider: 'creem',
        plans: [
          {
            id: 'pro_monthly',
            label: 'Pro Monthly',
            mode: 'subscription',
            interval: 'month',
            amountCents: 1900,
            creemProductEnvKey: 'CREEM_PRO_PRODUCT_ID',
          },
        ],
        paymentFactForwarder: () => ({
          forwardInBackground: (_ctx, f) => facts.push(...f),
        }),
        hooks: {
          onPaymentConfirmed: (e) => {
            payments.push(e)
          },
          onRefund: (e) => {
            refunds.push(e)
          },
          onSubscriptionChanged: (e) => {
            subs.push(e)
          },
        },
      })

      const env = {
        DB,
        ENVIRONMENT: 'sandbox',
        CREEM_API_KEY: 'creem_test_key_999',
        CREEM_WEBHOOK_SECRET: whSecret,
        CREEM_PRO_PRODUCT_ID: 'prod_creem_pro_1',
      }

      const cookie = seedSession(db, 'acct_creem_1', 0, 'creem@example.com')

      // 1. /api/billing/config advertises creem
      const cfg = (await (await app.request(`${origin}/api/billing/config`, {}, env)).json()) as Record<
        string,
        unknown
      >
      expect(cfg).toMatchObject({ provider: 'creem', creem: true })

      // 2. POST /api/billing/checkout calls test-api.creem.io/v1/checkouts with x-api-key + metadata
      let capturedCreemBody: Record<string, unknown> | null = null
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          expect(url).toBe('https://test-api.creem.io/v1/checkouts')
          expect((init?.headers as Record<string, string>)?.['x-api-key']).toBe(
            'creem_test_key_999',
          )
          capturedCreemBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return Response.json({
            id: 'ch_creem_1',
            checkout_url: 'https://checkout.creem.io/test/payment/ch_creem_1',
          })
        }),
      )

      const chkRes = await app.request(
        `${origin}/api/billing/checkout`,
        {
          method: 'POST',
          headers: { origin, cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro_monthly', ref: 'partner_creem' }),
        },
        env,
      )
      expect(chkRes.status).toBe(200)
      const chkJson = (await chkRes.json()) as Record<string, unknown>
      expect(chkJson).toMatchObject({
        provider: 'creem',
        checkout_id: 'ch_creem_1',
        url: 'https://checkout.creem.io/test/payment/ch_creem_1',
        plan: 'pro_monthly',
        affiliate_ref: 'partner_creem',
      })
      expect((capturedCreemBody as any)?.product_id).toBe('prod_creem_pro_1')
      expect((capturedCreemBody as any)?.metadata).toMatchObject({
        account: 'acct_creem_1',
        plan: 'pro_monthly',
        order_id: chkJson.order_id,
        affiliate_ref: 'partner_creem',
      })

      const sendCreemWh = async (payloadObj: Record<string, unknown>, tamper = false) => {
        const raw = JSON.stringify(payloadObj)
        const sig = await signCreemWebhookPayload(raw, whSecret)
        const headerSig = tamper ? sig.slice(0, -1) + (sig.endsWith('a') ? 'b' : 'a') : sig
        return app.request(
          `${origin}/api/billing/webhook`,
          {
            method: 'POST',
            headers: {
              'creem-signature': headerSig,
              'Content-Type': 'application/json',
            },
            body: raw,
          },
          env,
        )
      }

      // 3. Tampered `creem-signature` -> HTTP 401
      const nowSec = Math.floor(Date.now() / 1000)
      const badWh = await sendCreemWh(
        {
          id: 'evt_creem_bad_1',
          eventType: 'checkout.completed',
          created_at: nowSec - 20,
          object: {
            id: 'ch_creem_1',
            order: { id: 'ord_creem_1', amount: 1900, currency: 'USD' },
            customer: { id: 'cust_creem_1' },
            subscription: { id: 'sub_creem_1' },
            product: { id: 'prod_creem_pro_1' },
            metadata: { account: 'acct_creem_1', plan: 'pro_monthly', order_id: chkJson.order_id },
          },
        },
        true,
      )
      expect(badWh.status).toBe(401)
      expect(payments).toHaveLength(0)

      // 4. Valid `checkout.completed` activates Pro & fires hooks + payment fact
      const paidPayload = {
        id: 'evt_creem_paid_1',
        eventType: 'checkout.completed',
        created_at: nowSec - 15,
        object: {
          id: 'ch_creem_1',
          order: { id: 'ord_creem_1', amount: 1900, currency: 'USD' },
          customer: { id: 'cust_creem_1' },
          subscription: { id: 'sub_creem_1' },
          product: { id: 'prod_creem_pro_1' },
          metadata: {
            account: 'acct_creem_1',
            plan: 'pro_monthly',
            order_id: chkJson.order_id,
            affiliate_ref: 'partner_creem',
          },
        },
      }
      expect((await sendCreemWh(paidPayload)).status).toBe(200)
      expect(payments).toHaveLength(1)
      expect(payments[0]).toMatchObject({
        provider: 'creem',
        accountId: 'acct_creem_1',
        planId: 'pro_monthly',
        transactionId: 'ord_creem_1',
        subscriptionId: 'sub_creem_1',
        amountCents: 1900,
        affiliateRef: 'partner_creem',
      })
      expect(facts).toHaveLength(1)
      expect(facts[0]).toMatchObject({ provider: 'creem', gross_usd: 19, status: 'paid' })
      expect(
        (db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_creem_1') as { pro: number }).pro,
      ).toBe(1)

      // 5. Idempotency replay of same event id -> HTTP 200, zero duplicates
      expect((await sendCreemWh(paidPayload)).status).toBe(200)
      expect(payments).toHaveLength(1)
      expect(facts).toHaveLength(1)

      // 6. `subscription.active` + `subscription.paid` renewal
      expect(
        (
          await sendCreemWh({
            id: 'evt_creem_sub_act_1',
            eventType: 'subscription.active',
            created_at: nowSec - 10,
            object: {
              id: 'sub_creem_1',
              customer: { id: 'cust_creem_1' },
              product: { id: 'prod_creem_pro_1' },
              status: 'active',
              current_period_end_date: '2027-01-25T00:00:00.000Z',
              metadata: { account: 'acct_creem_1', plan: 'pro_monthly' },
            },
          })
        ).status,
      ).toBe(200)
      expect(subs).toHaveLength(1)
      expect(subs[0]).toMatchObject({ subscriptionId: 'sub_creem_1', status: 'active' })

      expect(
        (
          await sendCreemWh({
            id: 'evt_creem_sub_paid_2',
            eventType: 'subscription.paid',
            created_at: nowSec - 8,
            object: {
              id: 'sub_creem_1',
              last_transaction_id: 'txn_creem_renew_2',
              customer: { id: 'cust_creem_1' },
              product: { id: 'prod_creem_pro_1', price: 1900, currency: 'USD' },
              metadata: { account: 'acct_creem_1', plan: 'pro_monthly' },
            },
          })
        ).status,
      ).toBe(200)
      expect(payments).toHaveLength(2)
      expect(payments[1]).toMatchObject({
        provider: 'creem',
        transactionId: 'txn_creem_renew_2',
        subscriptionId: 'sub_creem_1',
        amountCents: 1900,
      })

      // 7. Customer portal via POST /api/billing/portal
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          expect(url).toBe('https://test-api.creem.io/v1/customers/billing')
          expect(JSON.parse(String(init?.body ?? '{}'))).toEqual({ customer_id: 'cust_creem_1' })
          return Response.json({
            customer_portal_link: 'https://creem.io/portal/cust_creem_1_session',
          })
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
        provider: 'creem',
        url: 'https://creem.io/portal/cust_creem_1_session',
      })

      // 8. Partial refund then full refund (`refund.created`)
      expect(
        (
          await sendCreemWh({
            id: 'evt_creem_ref_part_1',
            eventType: 'refund.created',
            created_at: nowSec - 6,
            object: {
              id: 'ref_creem_1',
              refund_amount: 500,
              refund_currency: 'USD',
              order: { id: 'ord_creem_1', amount: 1900, currency: 'USD' },
              subscription: { id: 'sub_creem_1' },
              customer: { id: 'cust_creem_1' },
            },
          })
        ).status,
      ).toBe(200)
      expect(refunds).toHaveLength(1)
      expect(refunds[0]).toMatchObject({ provider: 'creem', partial: true, amountCents: 500 })
      expect(
        (db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_creem_1') as { pro: number }).pro,
      ).toBe(1)

      expect(
        (
          await sendCreemWh({
            id: 'evt_creem_ref_full_2',
            eventType: 'refund.created',
            created_at: nowSec - 4,
            object: {
              id: 'ref_creem_2',
              refund_amount: 1400,
              refund_currency: 'USD',
              order: { id: 'ord_creem_1', amount: 1900, currency: 'USD' },
              subscription: { id: 'sub_creem_1' },
              customer: { id: 'cust_creem_1' },
            },
          })
        ).status,
      ).toBe(200)
      expect(refunds).toHaveLength(2)
      expect(refunds[1]).toMatchObject({ provider: 'creem', partial: false, amountCents: 1400 })
      expect(
        (db.prepare('SELECT pro FROM accounts WHERE id=?').get('acct_creem_1') as { pro: number }).pro,
      ).toBe(0)

      // 9. `subscription.canceled`
      expect(
        (
          await sendCreemWh({
            id: 'evt_creem_sub_cancel_1',
            eventType: 'subscription.canceled',
            created_at: nowSec - 2,
            object: {
              id: 'sub_creem_1',
              customer: { id: 'cust_creem_1' },
              product: { id: 'prod_creem_pro_1' },
              status: 'canceled',
            },
          })
        ).status,
      ).toBe(200)
      expect(subs).toHaveLength(2)
      expect(subs[1]).toMatchObject({ subscriptionId: 'sub_creem_1', status: 'canceled' })
    } finally {
      db.close()
    }
  })
})
