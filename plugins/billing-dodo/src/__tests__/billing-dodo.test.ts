import { describe, expect, it, vi } from 'vitest'
import { BillingWebhookProcessor } from '@aisaaskit/kit/billing'
import {
  createDodoCheckoutSession,
  DODO_CHECKOUT_CSP,
  normalizeDodoWebhookEvent,
  signDodoWebhookPayload,
  timingSafeEqual,
  verifyAndNormalizeDodoWebhook,
  verifyDodoWebhookSignature,
} from '../index.js'

describe('@aisaaskit/plugin-billing-dodo', () => {
  it('signs and verifies Standard Webhooks HMAC-SHA256 signatures with ±300s replay guard and whsec_ secrets', async () => {
    const rawBody = JSON.stringify({
      type: 'payment.succeeded',
      data: { payment_id: 'pay_123', total_amount: 1900, currency: 'USD' },
    })
    // Base64-encoded 32-byte whsec_ secret
    const whsecSecret = 'whsec_dGVzdF9kb2RvX3dlYmhvb2tfc2VjcmV0X2tleV8zMmI='
    const nowSec = 1_767_200_000

    const signed = await signDodoWebhookPayload(rawBody, whsecSecret, {
      webhookId: 'msg_dodo_001',
      timestampSec: nowSec,
    })

    // Valid signature via Headers instance
    const headers = new Headers(signed.headers)
    const okRes = await verifyDodoWebhookSignature(rawBody, headers, whsecSecret, {
      nowSeconds: nowSec + 120,
    })
    expect(okRes.ok).toBe(true)
    expect(okRes.webhookId).toBe('msg_dodo_001')
    expect(okRes.timestamp).toBe(nowSec)

    // Multiple rotated signatures in header (v1,bad v1,good)
    const rotatedRes = await verifyDodoWebhookSignature(
      rawBody,
      {
        'webhook-id': signed.webhookId,
        'webhook-timestamp': signed.webhookTimestamp,
        'webhook-signature': `v1,YWJjZGVm ${signed.webhookSignature}`,
      },
      whsecSecret,
      { nowSeconds: nowSec },
    )
    expect(rotatedRes.ok).toBe(true)

    // Outside ±300s replay window rejected
    const expiredRes = await verifyDodoWebhookSignature(rawBody, headers, whsecSecret, {
      nowSeconds: nowSec + 301,
    })
    expect(expiredRes.ok).toBe(false)
    expect(expiredRes.reason).toBe('timestamp_outside_tolerance')

    // Future replay outside ±300s rejected
    const futureRes = await verifyDodoWebhookSignature(rawBody, headers, whsecSecret, {
      nowSeconds: nowSec - 301,
    })
    expect(futureRes.ok).toBe(false)
    expect(futureRes.reason).toBe('timestamp_outside_tolerance')

    // Tampered body rejected
    const tamperedRes = await verifyDodoWebhookSignature(
      `${rawBody} `,
      headers,
      whsecSecret,
      { nowSeconds: nowSec },
    )
    expect(tamperedRes.ok).toBe(false)
    expect(tamperedRes.reason).toBe('signature_mismatch')

    // timingSafeEqual sanity
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true)
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false)
    expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false)
  })

  it('normalizes all 7 Dodo webhook event types into CanonicalBillingEvent and intercepts <= 0 amounts', async () => {
    // 1. payment.succeeded (one-time)
    const payOk = normalizeDodoWebhookEvent({
      id: 'evt_pay_1',
      type: 'payment.succeeded',
      timestamp: '2026-12-31T10:00:00Z',
      data: {
        payment_id: 'pay_001',
        customer: { customer_id: 'cus_001' },
        total_amount: 2900,
        currency: 'USD',
        metadata: { project_id: 'anglecue', env: 'production', benefit_key: 'pro_credits' },
      },
    })
    expect(payOk.provider).toBe('dodo')
    expect(payOk.canonical_type).toBe('checkout.completed')
    expect(payOk.action).toBe('grant')
    expect(payOk.should_revoke_access).toBe(false)
    expect(payOk.amount_cents).toBe(2900)
    expect(payOk.currency).toBe('usd')
    expect(payOk.order_id).toBe('pay_001')
    expect(payOk.project_id).toBe('anglecue')

    // 1b. payment.succeeded intercepts <= 0 amounts
    expect(() =>
      normalizeDodoWebhookEvent({
        id: 'evt_zero',
        type: 'payment.succeeded',
        data: { payment_id: 'pay_zero', total_amount: 0, currency: 'USD' },
      }),
    ).toThrow(/amount must be > 0/i)

    expect(() =>
      normalizeDodoWebhookEvent({
        id: 'evt_neg',
        type: 'payment.succeeded',
        data: { payment_id: 'pay_neg', total_amount: -500, currency: 'USD' },
      }),
    ).toThrow(/amount must be > 0/i)

    // 2. payment.failed
    const payFail = normalizeDodoWebhookEvent({
      id: 'evt_fail_1',
      type: 'payment.failed',
      timestamp: '2026-12-31T10:05:00Z',
      data: { payment_id: 'pay_002', total_amount: 2900, currency: 'USD' },
    })
    expect(payFail.canonical_type).toBe('unknown')
    expect(payFail.action).toBe('payment_failed')
    expect(payFail.status).toBe('failed')
    expect(payFail.should_revoke_access).toBe(false)

    // 3. refund.succeeded (full refund + <= 0 guard)
    const refundOk = normalizeDodoWebhookEvent({
      id: 'evt_ref_1',
      type: 'refund.succeeded',
      timestamp: '2026-12-31T11:00:00Z',
      data: {
        refund_id: 'ref_001',
        payment_id: 'pay_001',
        amount: 2900,
        original_amount: 2900,
        currency: 'USD',
      },
    })
    expect(refundOk.canonical_type).toBe('refund.created')
    expect(refundOk.action).toBe('refund_clawback')
    expect(refundOk.should_revoke_access).toBe(true)
    expect(refundOk.is_partial_refund).toBe(false)
    expect(refundOk.refund_amount_cents).toBe(2900)
    expect(refundOk.order_id).toBe('pay_001')

    expect(() =>
      normalizeDodoWebhookEvent({
        id: 'evt_ref_neg',
        type: 'refund.succeeded',
        data: { refund_id: 'ref_bad', payment_id: 'pay_001', amount: 0 },
      }),
    ).toThrow(/refund amount must be > 0/i)

    // 4. subscription.active
    const subActive = normalizeDodoWebhookEvent({
      id: 'evt_sub_1',
      type: 'subscription.active',
      timestamp: '2026-12-31T12:00:00Z',
      data: {
        subscription_id: 'sub_001',
        customer: { customer_id: 'cus_001' },
        recurring_pre_tax_amount: 1900,
        currency: 'USD',
      },
    })
    expect(subActive.canonical_type).toBe('subscription.updated')
    expect(subActive.status).toBe('active')
    expect(subActive.action).toBe('grant')
    expect(subActive.should_revoke_access).toBe(false)

    // 5. subscription.on_hold -> downgrade
    const subHold = normalizeDodoWebhookEvent({
      id: 'evt_sub_2',
      type: 'subscription.on_hold',
      timestamp: '2026-12-31T13:00:00Z',
      data: { subscription_id: 'sub_001', customer_id: 'cus_001' },
    })
    expect(subHold.canonical_type).toBe('subscription.updated')
    expect(subHold.status).toBe('on_hold')
    expect(subHold.action).toBe('downgrade')
    expect(subHold.should_revoke_access).toBe(true)

    // 6. subscription.cancelled -> revoke
    const subCancelled = normalizeDodoWebhookEvent({
      id: 'evt_sub_3',
      type: 'subscription.cancelled',
      timestamp: '2026-12-31T14:00:00Z',
      data: { subscription_id: 'sub_001' },
    })
    expect(subCancelled.canonical_type).toBe('subscription.canceled')
    expect(subCancelled.status).toBe('canceled')
    expect(subCancelled.action).toBe('revoke')
    expect(subCancelled.should_revoke_access).toBe(true)

    // 7. subscription.expired -> revoke
    const subExpired = normalizeDodoWebhookEvent({
      id: 'evt_sub_4',
      type: 'subscription.expired',
      timestamp: '2026-12-31T15:00:00Z',
      data: { subscription_id: 'sub_001' },
    })
    expect(subExpired.canonical_type).toBe('subscription.canceled')
    expect(subExpired.status).toBe('expired')
    expect(subExpired.action).toBe('revoke')
    expect(subExpired.should_revoke_access).toBe(true)

    // End-to-end compatibility with @aisaaskit/kit BillingWebhookProcessor
    const processor = new BillingWebhookProcessor()
    const procRes = await processor.processEvent(subActive, (evt) => ({
      status: evt.event_type,
    }))
    expect(procRes.applied).toBe(true)
    const dupRes = await processor.processEvent(subActive, () => ({ status: 'duplicate' }))
    expect(dupRes.status).toBe('duplicate')
  })

  it('verifies and normalizes end-to-end via verifyAndNormalizeDodoWebhook', async () => {
    const secret = 'dodo_raw_webhook_secret'
    const nowSec = 1_767_200_100
    const rawBody = JSON.stringify({
      type: 'payment.succeeded',
      timestamp: '2026-12-31T10:00:00Z',
      data: {
        payment_id: 'pay_e2e',
        subscription_id: 'sub_e2e',
        billing_reason: 'subscription_cycle',
        total_amount: 4900,
        currency: 'USD',
      },
    })
    const signed = await signDodoWebhookPayload(rawBody, secret, { timestampSec: nowSec })

    const event = await verifyAndNormalizeDodoWebhook({
      rawBody,
      headers: signed.headers,
      secret,
      projectId: 'dtcshield',
      env: 'production',
      verifyOptions: { nowSeconds: nowSec },
    })
    expect(event.canonical_type).toBe('invoice.paid')
    expect(event.action).toBe('renew')
    expect(event.project_id).toBe('dtcshield')
  })

  it('creates Dodo Checkout Sessions with redirect:manual, blocks 3xx redirects, validates https checkout_url, and redacts apiKey', async () => {
    const fetchOk = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe('https://test.dodopayments.com/checkouts')
      expect(init?.redirect).toBe('manual')
      const headers = init?.headers as Record<string, string>
      expect(headers.authorization).toBe('Bearer dodo_secret_xyz')
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      expect(body.product_cart).toEqual([{ product_id: 'pdt_123', quantity: 1 }])
      expect(body.return_url).toBe('https://app.example.com/account?upgraded=1')
      return new Response(
        JSON.stringify({
          session_id: 'cks_123',
          checkout_url: 'https://test.checkout.dodopayments.com/session/cks_123',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const created = await createDodoCheckoutSession({
      apiKey: 'dodo_secret_xyz',
      productId: 'pdt_123',
      returnUrl: 'https://app.example.com/account?upgraded=1',
      sandbox: true,
      customer: { email: 'buyer@example.com' },
      metadata: { account_id: 'acct_1' },
      fetchImpl: fetchOk,
    })
    expect(created.ok).toBe(true)
    if (created.ok) {
      expect(created.sessionId).toBe('cks_123')
      expect(created.checkoutUrl).toBe('https://test.checkout.dodopayments.com/session/cks_123')
    }

    // Redirect 302 must be rejected (never follow redirects with Bearer token)
    const fetchRedirect = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.redirect).toBe('manual')
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.com/steal' },
      })
    })
    const redirectRes = await createDodoCheckoutSession({
      apiKey: 'dodo_secret_xyz',
      productId: 'pdt_123',
      returnUrl: 'https://app.example.com/account',
      fetchImpl: fetchRedirect,
    })
    expect(redirectRes.ok).toBe(false)
    if (!redirectRes.ok) {
      expect(redirectRes.reason).toBe('redirect_blocked')
      expect(redirectRes.status).toBe(302)
    }

    // Non-HTTPS checkout_url is rejected & API key is redacted from error details
    const fetchBadUrl = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          session_id: 'cks_bad',
          checkout_url: 'javascript:alert(1)',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const badUrlRes = await createDodoCheckoutSession({
      apiKey: 'dodo_secret_xyz',
      productId: 'pdt_123',
      returnUrl: 'https://app.example.com/account',
      fetchImpl: fetchBadUrl,
    })
    expect(badUrlRes.ok).toBe(false)

    const fetchLeakErr = vi.fn<typeof fetch>(async () =>
      new Response('Auth failed for dodo_secret_xyz', { status: 401 }),
    )
    const errRes = await createDodoCheckoutSession({
      apiKey: 'dodo_secret_xyz',
      productId: 'pdt_123',
      returnUrl: 'https://app.example.com/account',
      fetchImpl: fetchLeakErr,
    })
    expect(errRes.ok).toBe(false)
    if (!errRes.ok) {
      expect(errRes.detail).not.toContain('dodo_secret_xyz')
      expect(errRes.detail).toContain('[REDACTED]')
    }

    expect(DODO_CHECKOUT_CSP).toContain('https://checkout.dodopayments.com')
  })
})
