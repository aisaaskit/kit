import { describe, expect, it } from 'vitest'
import { AisaasError } from '@aisaaskit/core'
import {
  buildOAuthAuthorizeUrl,
  buildSessionSetCookieHeader,
  createPkcePair,
  createSignedSessionToken,
  extractBearerToken,
  generateApiKey,
  hashApiKey,
  parseSessionFromRequest,
  resolveActor,
  verifyBearerApiKey,
  verifySignedSessionToken,
} from '../auth.js'
import {
  BillingWebhookProcessor,
  CHECKOUT_CSP,
  STRIPE_CHECKOUT_CSP,
  createCheckoutCsp,
  normalizePaddleWebhookEvent,
  normalizeStripeWebhookEvent,
  signPaddleWebhookPayload,
  signStripeWebhookPayload,
  verifyAndNormalizeBillingWebhook,
  verifyPaddleWebhookSignature,
  verifyStripeWebhookSignature,
} from '../billing.js'

describe('@aisaaskit/kit/billing — dual Stripe + Paddle gateway support', () => {
  const STRIPE_SECRET = 'whsec_test_stripe_secret_123'
  const PADDLE_SECRET = 'pdl_ntfset_test_secret_456'

  it('builds strict single-provider and dual-provider Checkout CSP headers', () => {
    expect(STRIPE_CHECKOUT_CSP).toContain('https://js.stripe.com')
    expect(STRIPE_CHECKOUT_CSP).toContain("object-src 'none'")
    expect(CHECKOUT_CSP).toContain('https://cdn.paddle.com')

    const merged = createCheckoutCsp(['stripe', 'paddle'])
    expect(merged).toContain('https://js.stripe.com')
    expect(merged).toContain('https://cdn.paddle.com')
    expect(merged).toContain('https://checkout.stripe.com')
    expect(merged).toContain('https://checkout.paddle.com')
    expect(merged).toContain("object-src 'none'")

    const stripeOnly = createCheckoutCsp(['stripe'])
    expect(stripeOnly).toContain('https://js.stripe.com')
    expect(stripeOnly).not.toContain('paddle.com')
  })

  it('signs and verifies Stripe webhooks including secret rotation (multiple v1) and rejects tampered/expired', async () => {
    const rawBody = JSON.stringify({ id: 'evt_stripe_1', type: 'checkout.session.completed' })
    const ts = 1_730_000_000
    const validHeader = await signStripeWebhookPayload(rawBody, STRIPE_SECRET, ts)
    const oldHeader = await signStripeWebhookPayload(rawBody, 'whsec_old_rotated', ts)
    const oldV1 = oldHeader.split(',')[1]
    const rotatedHeader = `${validHeader},${oldV1}`

    const ok = await verifyStripeWebhookSignature(rawBody, rotatedHeader, STRIPE_SECRET, {
      nowSeconds: ts + 15,
    })
    expect(ok).toEqual({ ok: true, timestamp: ts })

    const tampered = await verifyStripeWebhookSignature(rawBody + '!', validHeader, STRIPE_SECRET, {
      nowSeconds: ts + 15,
    })
    expect(tampered.ok).toBe(false)
    expect(tampered.reason).toBe('signature_mismatch')

    const expired = await verifyStripeWebhookSignature(rawBody, validHeader, STRIPE_SECRET, {
      nowSeconds: ts + 600,
    })
    expect(expired.ok).toBe(false)
    expect(expired.reason).toBe('timestamp_outside_tolerance')

    const malformed = await verifyStripeWebhookSignature(rawBody, 'bad-header', STRIPE_SECRET)
    expect(malformed.ok).toBe(false)
    expect(malformed.reason).toBe('malformed_signature_header')
  })

  it('normalizes Stripe and Paddle webhooks into canonical format compatible with BillingWebhookProcessor', async () => {
    const stripeCheckout = normalizeStripeWebhookEvent('demo-app', 'production', {
      id: 'evt_s1',
      type: 'checkout.session.completed',
      created: 1_734_696_000,
      data: {
        object: {
          id: 'cs_test_1',
          payment_intent: 'pi_1',
          subscription: 'sub_s1',
          customer: 'cus_s1',
          amount_total: 2900,
          currency: 'usd',
          payment_status: 'paid',
          metadata: { benefit_key: 'pro_plan', period_key: '2026-12' },
        },
      },
    })
    expect(stripeCheckout.provider).toBe('stripe')
    expect(stripeCheckout.canonical_type).toBe('checkout.completed')
    expect(stripeCheckout.entity_id).toBe('sub_s1')
    expect(stripeCheckout.order_id).toBe('pi_1')
    expect(stripeCheckout.amount_cents).toBe(2900)
    expect(stripeCheckout.benefit_key).toBe('pro_plan')

    const stripeInvoice = normalizeStripeWebhookEvent('demo-app', 'production', {
      id: 'evt_s2',
      type: 'invoice.paid',
      created: 1_734_696_100,
      data: {
        object: {
          id: 'in_1',
          subscription: 'sub_s1',
          customer: 'cus_s1',
          amount_paid: 2900,
          currency: 'usd',
          period_start: 1_733_011_200,
          status: 'paid',
        },
      },
    })
    expect(stripeInvoice.canonical_type).toBe('invoice.paid')
    expect(stripeInvoice.period_key).toBe('2024-12')

    const stripeCancel = normalizeStripeWebhookEvent('demo-app', 'production', {
      id: 'evt_s3',
      type: 'customer.subscription.deleted',
      created: 1_734_696_200,
      data: { object: { id: 'sub_s1', customer: 'cus_s1', status: 'canceled' } },
    })
    expect(stripeCancel.canonical_type).toBe('subscription.canceled')

    const stripeRefund = normalizeStripeWebhookEvent('demo-app', 'production', {
      id: 'evt_s4',
      type: 'charge.refunded',
      created: 1_734_696_300,
      data: { object: { id: 'ch_1', payment_intent: 'pi_1', amount_refunded: 2900, currency: 'usd' } },
    })
    expect(stripeRefund.canonical_type).toBe('refund.created')
    expect(stripeRefund.order_id).toBe('pi_1')

    const paddleRefund = normalizePaddleWebhookEvent('demo-app', 'production', {
      event_id: 'evt_p1',
      event_type: 'adjustment.updated',
      occurred_at: '2026-12-20T12:00:00Z',
      data: {
        id: 'adj_1',
        transaction_id: 'txn_1',
        action: 'refund',
        status: 'approved',
        currency_code: 'USD',
        totals: { total: '2900' },
      },
    })
    expect(paddleRefund.provider).toBe('paddle')
    expect(paddleRefund.canonical_type).toBe('refund.created')
    expect(paddleRefund.order_id).toBe('txn_1')
    expect(paddleRefund.amount_cents).toBe(2900)
    expect(paddleRefund.currency).toBe('usd')

    // End-to-end verifyAndNormalizeBillingWebhook + BillingWebhookProcessor for both Stripe and Paddle
    const processor = new BillingWebhookProcessor()
    const ts = 1_734_696_000

    const stripeRaw = JSON.stringify({
      id: 'evt_e2e_stripe',
      type: 'checkout.session.completed',
      created: ts,
      data: {
        object: {
          id: 'cs_e2e',
          subscription: 'sub_e2e_1',
          payment_intent: 'pi_e2e_1',
          amount_total: 4900,
          currency: 'usd',
          metadata: { benefit_key: 'pro_seat', period_key: '2026-12' },
        },
      },
    })
    const stripeSig = await signStripeWebhookPayload(stripeRaw, STRIPE_SECRET, ts)
    const verifiedStripe = await verifyAndNormalizeBillingWebhook({
      provider: 'stripe',
      projectId: 'demo-app',
      env: 'production',
      rawBody: stripeRaw,
      signatureHeader: stripeSig,
      webhookSecret: STRIPE_SECRET,
      nowSeconds: ts + 5,
    })
    const stripeRes = await processor.processEvent(verifiedStripe, (e) => ({
      provider: e.provider,
      status: 'active',
    }))
    expect(stripeRes.status).toBe('applied')
    expect(stripeRes.benefitGranted).toBe(true)

    const paddleRaw = JSON.stringify({
      event_id: 'evt_e2e_paddle',
      event_type: 'transaction.completed',
      occurred_at: '2026-12-20T12:00:00Z',
      data: {
        id: 'txn_e2e_1',
        subscription_id: 'sub_e2e_2',
        status: 'completed',
        currency_code: 'USD',
        details: { totals: { total: '1900' } },
      },
    })
    const paddleSig = await signPaddleWebhookPayload(paddleRaw, PADDLE_SECRET, ts)
    const verifiedPaddle = await verifyAndNormalizeBillingWebhook({
      provider: 'paddle',
      projectId: 'demo-app',
      env: 'production',
      rawBody: paddleRaw,
      signatureHeader: paddleSig,
      webhookSecret: PADDLE_SECRET,
      nowSeconds: ts + 5,
    })
    expect(verifiedPaddle.canonical_type).toBe('checkout.completed')
    const paddleCheck = await verifyPaddleWebhookSignature(paddleRaw, paddleSig, PADDLE_SECRET, {
      nowSeconds: ts + 5,
    })
    expect(paddleCheck.ok).toBe(true)

    // Invalid signature throws WEBHOOK_INVALID_SIGNATURE
    await expect(
      verifyAndNormalizeBillingWebhook({
        provider: 'stripe',
        projectId: 'demo-app',
        env: 'production',
        rawBody: stripeRaw,
        signatureHeader: stripeSig,
        webhookSecret: 'wrong_secret',
        nowSeconds: ts + 5,
      }),
    ).rejects.toMatchObject({ code: 'WEBHOOK_INVALID_SIGNATURE', status: 401 })
  })
})

describe('@aisaaskit/kit/auth — signed sessions, OAuth PKCE, API keys & tenant context', () => {
  const SESSION_SECRET = 'super-secret-session-signing-key'

  it('creates, verifies, and parses signed session cookies with optional B2B tenant context', async () => {
    const nowSec = 1_735_000_000
    const token = await createSignedSessionToken(
      {
        sub: 'usr_100',
        email: 'founder@acme.io',
        role: 'admin',
        plan: 'team',
        tenant: {
          id: 'org_acme',
          kind: 'org',
          role: 'owner',
          permissions: ['billing:write', 'members:invite'],
        },
      },
      SESSION_SECRET,
      { ttlSec: 3600, nowSec },
    )

    const verified = await verifySignedSessionToken(token, SESSION_SECRET, { nowSec: nowSec + 100 })
    expect(verified.valid).toBe(true)
    if (!verified.valid) throw new Error('expected valid token')
    expect(verified.payload.sub).toBe('usr_100')
    expect(verified.payload.tenant?.id).toBe('org_acme')

    // Expired token rejected
    const expired = await verifySignedSessionToken(token, SESSION_SECRET, { nowSec: nowSec + 3601 })
    expect(expired).toEqual({ valid: false, reason: 'token_expired' })

    // Tampered token rejected
    const tampered = `${token.slice(0, -4)}xxxx`
    expect(await verifySignedSessionToken(tampered, SESSION_SECRET, { nowSec: nowSec + 10 })).toEqual({
      valid: false,
      reason: 'invalid_signature',
    })

    const setCookie = buildSessionSetCookieHeader(token, { maxAgeSec: 3600 })
    expect(setCookie).toContain('aisaas_session=')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('Secure')

    const req = new Request('https://app.example.com/api/me', {
      headers: { cookie: setCookie.split(';')[0] },
    })
    const sessionUser = await parseSessionFromRequest(req, SESSION_SECRET, { nowSec: nowSec + 50 })
    expect(sessionUser).toEqual({
      id: 'usr_100',
      email: 'founder@acme.io',
      role: 'admin',
      plan: 'team',
      tenant: {
        id: 'org_acme',
        kind: 'org',
        role: 'owner',
        permissions: ['billing:write', 'members:invite'],
      },
    })

    // resolveActor propagates tenant onto UserActor
    const { actor } = await resolveActor(req, {
      cookieSecret: SESSION_SECRET,
      sessionUser,
      nowSec: nowSec + 50,
    })
    expect(actor.kind).toBe('user')
    if (actor.kind === 'user') {
      expect(actor.tenant?.id).toBe('org_acme')
      expect(actor.tenant?.kind).toBe('org')
    }
  })

  it('generates RFC 7636 PKCE pairs and builds Google/GitHub/Custom OAuth authorize URLs', async () => {
    const pkce = await createPkcePair()
    expect(pkce.method).toBe('S256')
    expect(pkce.verifier.length).toBe(43)
    expect(pkce.challenge.length).toBe(43)
    expect(pkce.verifier).not.toBe(pkce.challenge)

    const googleUrl = new URL(
      buildOAuthAuthorizeUrl({
        provider: 'google',
        clientId: 'cid_google',
        redirectUri: 'https://app.example.com/auth/callback',
        state: 'st_123',
        codeChallenge: pkce.challenge,
      }),
    )
    expect(googleUrl.origin + googleUrl.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(googleUrl.searchParams.get('client_id')).toBe('cid_google')
    expect(googleUrl.searchParams.get('code_challenge')).toBe(pkce.challenge)
    expect(googleUrl.searchParams.get('code_challenge_method')).toBe('S256')
    expect(googleUrl.searchParams.get('scope')).toBe('openid email profile')

    const githubUrl = new URL(
      buildOAuthAuthorizeUrl({
        provider: 'github',
        clientId: 'cid_gh',
        redirectUri: 'https://app.example.com/auth/gh',
        state: 'st_456',
      }),
    )
    expect(githubUrl.origin + githubUrl.pathname).toBe('https://github.com/login/oauth/authorize')
    expect(githubUrl.searchParams.get('scope')).toBe('read:user user:email')

    const customUrl = new URL(
      buildOAuthAuthorizeUrl({
        provider: 'custom',
        authorizeEndpoint: 'https://idp.enterprise.com/oauth2/authorize',
        clientId: 'cid_sso',
        redirectUri: 'https://app.example.com/auth/sso',
        state: 'st_789',
        scopes: ['openid', 'org:read'],
      }),
    )
    expect(customUrl.origin).toBe('https://idp.enterprise.com')
    expect(customUrl.searchParams.get('scope')).toBe('openid org:read')

    expect(() =>
      buildOAuthAuthorizeUrl({
        provider: 'custom',
        clientId: 'cid_sso',
        redirectUri: 'https://app.example.com/auth/sso',
        state: 'st_789',
      }),
    ).toThrow(AisaasError)
  })

  it('generates API keys, extracts Bearer tokens, and verifies scopes/expiry/revocation for APIs & MCP', async () => {
    const generated = await generateApiKey('ask_live')
    expect(generated.rawKey.startsWith('ask_live_')).toBe(true)
    expect(generated.keyPrefix.startsWith('ask_live_')).toBe(true)
    expect(generated.keyPrefix.length).toBeLessThan(generated.rawKey.length)
    expect(await hashApiKey(generated.rawKey)).toBe(generated.keyHash)

    const keyDb = new Map([
      [
        generated.keyHash,
        {
          userId: 'usr_mcp_1',
          email: 'bot@acme.io',
          plan: 'pro',
          scopes: ['tools:read', 'tools:run'],
          expiresAtMs: 2_000_000,
          tenant: { id: 'org_1', kind: 'org' as const, role: 'member' },
        },
      ],
    ])

    const req = new Request('https://app.example.com/mcp', {
      headers: { Authorization: `Bearer ${generated.rawKey}` },
    })
    expect(extractBearerToken(req)).toBe(generated.rawKey)
    expect(extractBearerToken(`bearer ${generated.rawKey}`)).toBe(generated.rawKey)
    expect(extractBearerToken('Basic abc')).toBeNull()

    const ok = await verifyBearerApiKey(req, (h) => keyDb.get(h) ?? null, 'tools:run', {
      nowMs: 1_500_000,
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.actor.userId).toBe('usr_mcp_1')
      expect(ok.actor.tenant?.id).toBe('org_1')
      expect(ok.scopes).toEqual(['tools:read', 'tools:run'])
    }

    const wrongScope = await verifyBearerApiKey(req, (h) => keyDb.get(h) ?? null, 'admin:delete', {
      nowMs: 1_500_000,
    })
    expect(wrongScope).toEqual({ ok: false, reason: 'insufficient_scope' })

    const expired = await verifyBearerApiKey(req, (h) => keyDb.get(h) ?? null, 'tools:run', {
      nowMs: 2_000_001,
    })
    expect(expired).toEqual({ ok: false, reason: 'api_key_expired' })

    const revoked = await verifyBearerApiKey(
      req,
      () => ({ userId: 'u', scopes: ['*'], revoked: true }),
      'tools:run',
    )
    expect(revoked).toEqual({ ok: false, reason: 'api_key_revoked' })
  })
})
