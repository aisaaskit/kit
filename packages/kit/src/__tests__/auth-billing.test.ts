import { describe, expect, it } from 'vitest'
import {
  InMemoryAnonymousClaimRepository,
  buildSessionSetCookieHeader,
  claimAnonymousToUser,
  createSignedSessionToken,
  generateApiKey,
  normalizeIpPrefix,
  requireAuth,
  resolveActor,
  resolveSession,
  signVisitorCookieValue,
  verifyVisitorCookieValue,
} from '../auth.js'
import {
  BillingWebhookProcessor,
  CHECKOUT_CSP,
  createPaywallMasker,
  evaluateRefundWindowQuota,
  signPaddleWebhookPayload,
  verifyPaddleWebhookSignature,
} from '../billing.js'

describe('@aisaaskit/kit/auth', () => {
  const SECRET = 'test-cookie-hmac-secret-key'

  it('normalizes IPv6 addresses to /64 prefixes and IPv4-mapped IPv6 to IPv4', () => {
    expect(normalizeIpPrefix('2001:db8:85a3::8a2e:370:7334')).toBe('2001:0db8:85a3:0000::/64')
    expect(normalizeIpPrefix('2001:0db8:85a3:0000:ffff:1111:2222:3333')).toBe(
      '2001:0db8:85a3:0000::/64',
    )
    expect(normalizeIpPrefix('2001:db8:85a3:1::1')).toBe('2001:0db8:85a3:0001::/64')
    expect(normalizeIpPrefix('::ffff:203.0.113.42')).toBe('203.0.113.42')
    expect(normalizeIpPrefix('198.51.100.7')).toBe('198.51.100.7')
  })

  it('issues HMAC-signed HttpOnly anonymous visitor cookie and rejects tampering', async () => {
    const req = new Request('https://app.example.com/api/scan', {
      headers: { 'cf-connecting-ip': '2001:db8:1:2::abcd' },
    })
    const { actor, setCookieHeader } = await resolveActor(req, {
      cookieSecret: SECRET,
      nowSec: 1_700_000_000,
    })

    expect(actor.kind).toBe('anonymous')
    if (actor.kind !== 'anonymous') throw new Error('Expected anonymous actor')
    expect(actor.ipPrefix).toBe('2001:0db8:0001:0002::/64')
    expect(setCookieHeader).toContain('HttpOnly')
    expect(setCookieHeader).toContain('Secure')

    const signedVal = setCookieHeader!.split(';')[0].split('=')[1]
    const verified = await verifyVisitorCookieValue(signedVal, SECRET, { nowSec: 1_700_000_010 })
    expect(verified.valid).toBe(true)
    expect(verified.visitorId).toBe(actor.visitorId)

    // Tampered cookie is rejected
    const tampered = signedVal.replace(actor.visitorId, 'v_spoofed')
    expect((await verifyVisitorCookieValue(tampered, SECRET, { nowSec: 1_700_000_010 })).valid).toBe(
      false,
    )

    // Authenticated user resolves as unified UserActor keeping verified visitorId
    const authed = await resolveActor(
      new Request('https://app.example.com/api/scan', {
        headers: { cookie: `aisaas_vid=${signedVal}` },
      }),
      {
        cookieSecret: SECRET,
        nowSec: 1_700_000_010,
        sessionUser: { id: 'usr_42', email: 'a@example.com', plan: 'pro' },
      },
    )
    expect(authed.actor.kind).toBe('user')
    expect(authed.actor.key).toBe('user:usr_42')
    expect(authed.actor.visitorId).toBe(actor.visitorId)
    expect(authed.setCookieHeader).toBeUndefined()
  })

  it('merges verified anonymous records to user without duplicate credit grants', async () => {
    const repo = new InMemoryAnonymousClaimRepository()
    const vid1 = 'v_anon_1'
    const vid2 = 'v_anon_2'
    repo.seedRecord(`anon:${vid1}`, 'scan-1')
    repo.seedRecord(`anon:${vid1}`, 'scan-2')
    repo.seedRecord(`anon:${vid2}`, 'scan-3')
    repo.markVisitorCreditUsed(vid2)

    const cookie1 = await signVisitorCookieValue(vid1, SECRET, 1_700_000_000)
    const cookie2 = await signVisitorCookieValue(vid2, SECRET, 1_700_000_000)

    // Rejects forged cookie
    await expect(
      claimAnonymousToUser({
        cookieValue: 'v1.v_anon_1.1700000000.0000000000000000000000000000000000000000000000000000000000000000',
        cookieSecret: SECRET,
        userId: 'u_1',
        welcomeCredits: 5,
        repository: repo,
        nowSec: 1_700_000_010,
      }),
    ).rejects.toThrow(/HMAC-signed/)

    // First claim transfers records & grants welcome credits once
    const first = await claimAnonymousToUser({
      cookieValue: cookie1,
      cookieSecret: SECRET,
      userId: 'u_1',
      welcomeCredits: 5,
      repository: repo,
      nowSec: 1_700_000_010,
    })
    expect(first.claimed).toBe(true)
    expect(first.transferredRecords).toBe(2)
    expect(first.welcomeCreditsGranted).toBe(5)
    expect(repo.records.get('user:u_1')).toEqual(['scan-1', 'scan-2'])

    // Replaying same cookie is idempotent
    const replay = await claimAnonymousToUser({
      cookieValue: cookie1,
      cookieSecret: SECRET,
      userId: 'u_1',
      welcomeCredits: 5,
      repository: repo,
      nowSec: 1_700_000_020,
    })
    expect(replay.claimed).toBe(false)
    expect(replay.reason).toBe('already_claimed')
    expect(repo.userCredits.get('u_1')).toBe(5)

    // Second anonymous session claiming into same user transfers record but grants 0 extra credits
    const second = await claimAnonymousToUser({
      cookieValue: cookie2,
      cookieSecret: SECRET,
      userId: 'u_1',
      welcomeCredits: 5,
      repository: repo,
      nowSec: 1_700_000_030,
    })
    expect(second.claimed).toBe(true)
    expect(second.transferredRecords).toBe(1)
    expect(second.welcomeCreditsGranted).toBe(0)
    expect(second.reason).toBe('no_duplicate_grant')
    expect(repo.userCredits.get('u_1')).toBe(5)
    expect(repo.records.get('user:u_1')).toEqual(['scan-1', 'scan-2', 'scan-3'])
  })

  it('fails closed with 401 / authError=invalid_bearer_token when explicit Authorization Bearer verification fails', async () => {
    const nowSec = 1_735_000_000
    const validToken = await createSignedSessionToken(
      { sub: 'usr_valid', email: 'valid@example.com', role: 'user', plan: 'pro' },
      SECRET,
      { ttlSec: 3600, nowSec },
    )
    const expiredToken = await createSignedSessionToken(
      { sub: 'usr_exp', role: 'user' },
      SECRET,
      { ttlSec: 10, nowSec: nowSec - 100 },
    )
    const validCookie = buildSessionSetCookieHeader(validToken).split(';')[0]

    // 1. Valid Bearer JWT succeeds
    const okBearerReq = new Request('https://app.example.com/api/me', {
      headers: { Authorization: `Bearer ${validToken}` },
    })
    const okSession = await resolveSession(okBearerReq, { secret: SECRET, nowSec: nowSec + 10 })
    expect(okSession.authenticated).toBe(true)
    expect(okSession.authError).toBeUndefined()
    if (okSession.authenticated) {
      expect(okSession.source).toBe('bearer')
      expect(okSession.user.id).toBe('usr_valid')
    }
    const okAuth = await requireAuth(okBearerReq, { secret: SECRET, nowSec: nowSec + 10 })
    expect(okAuth.ok).toBe(true)

    // 2. Forged/invalid/malformed/expired Bearer tokens fail closed with authError='invalid_bearer_token' and 401
    for (const badHeader of [
      'Bearer forged.invalid.jwt',
      'Bearer not-a-jwt',
      `Bearer ${expiredToken}`,
      'Bearer   ',
    ]) {
      // Even when a valid session cookie is ALSO attached, explicit invalid Bearer must NOT silently fall back!
      const badReq = new Request('https://app.example.com/api/me', {
        headers: {
          Authorization: badHeader,
          cookie: validCookie,
        },
      })
      const sessionRes = await resolveSession(badReq, { secret: SECRET, nowSec: nowSec + 10 })
      expect(sessionRes.authenticated).toBe(false)
      expect(sessionRes.user).toBeNull()
      expect(sessionRes.authError).toBe('invalid_bearer_token')

      const authRes = await requireAuth(badReq, { secret: SECRET, nowSec: nowSec + 10 })
      expect(authRes.ok).toBe(false)
      if (!authRes.ok) {
        expect(authRes.status).toBe(401)
        expect(authRes.authError).toBe('invalid_bearer_token')
        expect(authRes.response.status).toBe(401)
        expect(authRes.response.headers.get('www-authenticate')).toContain('invalid_token')
        const body = (await authRes.response.json()) as { code: string; error: string }
        expect(body.code).toBe('UNAUTHORIZED')
        expect(body.error).toBe('invalid_bearer_token')
      }
    }

    // 3. Valid Bearer API key succeeds; invalid API key fails closed with invalid_bearer_token + 401
    const apiKey = await generateApiKey('ask_live')
    const keyStore = new Map([[apiKey.keyHash, { userId: 'usr_key', scopes: ['read'] }]])
    const okKeyRes = await requireAuth(
      new Request('https://app.example.com/api/data', {
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
      }),
      {
        secret: SECRET,
        lookupApiKeyByHash: (h) => keyStore.get(h) ?? null,
        requiredScope: 'read',
      },
    )
    expect(okKeyRes.ok).toBe(true)

    const badKeyRes = await requireAuth(
      new Request('https://app.example.com/api/data', {
        headers: { Authorization: 'Bearer ask_live_forged_key' },
      }),
      {
        secret: SECRET,
        lookupApiKeyByHash: (h) => keyStore.get(h) ?? null,
        requiredScope: 'read',
      },
    )
    expect(badKeyRes.ok).toBe(false)
    if (!badKeyRes.ok) {
      expect(badKeyRes.response.status).toBe(401)
      expect(badKeyRes.authError).toBe('invalid_bearer_token')
    }

    // 4. Anonymous request without Authorization header has no authError (optional-auth safe), while requireAuth returns 401
    const anonReq = new Request('https://app.example.com/api/public')
    const anonSession = await resolveSession(anonReq, { secret: SECRET, nowSec: nowSec + 10 })
    expect(anonSession.authenticated).toBe(false)
    expect(anonSession.authError).toBeUndefined()

    const anonReqAuth = await requireAuth(anonReq, { secret: SECRET, nowSec: nowSec + 10 })
    expect(anonReqAuth.ok).toBe(false)
    if (!anonReqAuth.ok) {
      expect(anonReqAuth.response.status).toBe(401)
      expect(anonReqAuth.authError).toBeUndefined()
    }
  })
})

describe('@aisaaskit/kit/billing', () => {
  const WEBHOOK_SECRET = 'pdl_ntfset_test_secret'

  it('verifies Paddle HMAC-SHA256 signatures and rejects tampered/expired payloads', async () => {
    const rawBody = JSON.stringify({ event_id: 'evt_1', event_type: 'transaction.completed' })
    const ts = 1_700_000_000
    const sigHeader = await signPaddleWebhookPayload(rawBody, WEBHOOK_SECRET, ts)

    const ok = await verifyPaddleWebhookSignature(rawBody, sigHeader, WEBHOOK_SECRET, {
      nowSeconds: ts + 10,
    })
    expect(ok.ok).toBe(true)

    const tampered = await verifyPaddleWebhookSignature(rawBody + ' ', sigHeader, WEBHOOK_SECRET, {
      nowSeconds: ts + 10,
    })
    expect(tampered.ok).toBe(false)
    expect(tampered.reason).toBe('signature_mismatch')

    const expired = await verifyPaddleWebhookSignature(rawBody, sigHeader, WEBHOOK_SECRET, {
      nowSeconds: ts + 600,
    })
    expect(expired.ok).toBe(false)
    expect(expired.reason).toBe('timestamp_outside_tolerance')

    expect(CHECKOUT_CSP).toContain('https://cdn.paddle.com')
  })

  it('deduplicates webhook events, prevents out-of-order overwrites, and deduplicates benefit grants', async () => {
    const processor = new BillingWebhookProcessor()

    // Newer cancellation arrives first (out-of-order)
    const cancelRes = await processor.processEvent(
      {
        project_id: 'demo',
        env: 'production',
        provider: 'paddle',
        event_id: 'evt_2',
        event_type: 'subscription.canceled',
        entity_id: 'sub_1',
        occurred_at: '2026-12-19T12:05:00Z',
        payload: { status: 'canceled' },
      },
      (e) => ({ status: e.payload.status }),
    )
    expect(cancelRes.status).toBe('applied')
    expect(processor.getEntityState('sub_1')).toEqual({ status: 'canceled' })

    // Duplicate delivery of evt_2 is ignored
    const dupRes = await processor.processEvent(
      {
        project_id: 'demo',
        env: 'production',
        provider: 'paddle',
        event_id: 'evt_2',
        event_type: 'subscription.canceled',
        entity_id: 'sub_1',
        occurred_at: '2026-12-19T12:05:00Z',
        payload: { status: 'canceled' },
      },
      () => ({ status: 'should_not_run' }),
    )
    expect(dupRes.status).toBe('duplicate')

    // Stale activation event with earlier occurred_at CANNOT overwrite canceled state
    const staleRes = await processor.processEvent(
      {
        project_id: 'demo',
        env: 'production',
        provider: 'paddle',
        event_id: 'evt_1',
        event_type: 'subscription.activated',
        entity_id: 'sub_1',
        occurred_at: '2026-12-19T12:00:00Z',
        payload: { status: 'active' },
      },
      () => ({ status: 'active' }),
    )
    expect(staleRes.status).toBe('stale_ignored')
    expect(staleRes.applied).toBe(false)
    expect(processor.getEntityState('sub_1')).toEqual({ status: 'canceled' })

    // Distinct event IDs pointing to the SAME order+benefit+period only grant benefit ONCE
    const grant1 = await processor.processEvent(
      {
        project_id: 'demo',
        env: 'production',
        provider: 'paddle',
        event_id: 'evt_10',
        event_type: 'transaction.paid',
        entity_id: 'sub_2',
        occurred_at: '2026-12-19T12:10:00Z',
        order_id: 'ord_99',
        benefit_key: 'pro_scans',
        period_key: '2026-12',
        payload: {},
      },
      () => ({ status: 'active' }),
    )
    expect(grant1.benefitGranted).toBe(true)

    const grant2 = await processor.processEvent(
      {
        project_id: 'demo',
        env: 'production',
        provider: 'paddle',
        event_id: 'evt_11',
        event_type: 'transaction.completed',
        entity_id: 'sub_2',
        occurred_at: '2026-12-19T12:11:00Z',
        order_id: 'ord_99',
        benefit_key: 'pro_scans',
        period_key: '2026-12',
        payload: {},
      },
      () => ({ status: 'active' }),
    )
    expect(grant2.status).toBe('benefit_already_granted')
    expect(grant2.benefitGranted).toBe(false)
  })

  it('enforces 14-day refund window half-quota anti-abuse across all historical first payments', () => {
    // New first payment inside 14-day window -> 50% cap
    const insideWindow = evaluateRefundWindowQuota({
      planFullQuota: 100,
      now: new Date('2026-12-19T00:00:00Z'),
      payments: [
        {
          orderId: 'ord_1',
          paidAt: '2026-12-15T00:00:00Z',
          amountCents: 2900,
          refundedCents: 0,
          isFirstPayment: true,
          status: 'paid',
        },
      ],
    })
    expect(insideWindow.inRefundWindow).toBe(true)
    expect(insideWindow.allowedQuota).toBe(50)

    // After 14 days with zero refunds -> full 100% unlocked
    const afterWindow = evaluateRefundWindowQuota({
      planFullQuota: 100,
      now: new Date('2026-12-30T00:00:00Z'),
      payments: [
        {
          orderId: 'ord_1',
          paidAt: '2026-12-15T00:00:00Z',
          amountCents: 2900,
          refundedCents: 0,
          isFirstPayment: true,
          status: 'paid',
        },
      ],
    })
    expect(afterWindow.inRefundWindow).toBe(false)
    expect(afterWindow.allowedQuota).toBe(100)

    // Cancel-refund-rebuy abuse: historical refunded first payment penalizes new first payment in 14d window
    const rebuyAbuse = evaluateRefundWindowQuota({
      planFullQuota: 100,
      now: new Date('2026-12-19T00:00:00Z'),
      payments: [
        {
          orderId: 'ord_old',
          paidAt: '2026-10-01T00:00:00Z',
          amountCents: 2900,
          refundedCents: 2900,
          isFirstPayment: true,
          status: 'refunded',
        },
        {
          orderId: 'ord_new',
          paidAt: '2026-12-18T00:00:00Z',
          amountCents: 2900,
          refundedCents: 0,
          isFirstPayment: true,
          status: 'paid',
        },
      ],
    })
    expect(rebuyAbuse.historicalRefundAbuseDetected).toBe(true)
    expect(rebuyAbuse.inRefundWindow).toBe(true)
    expect(rebuyAbuse.allowedQuota).toBe(25) // half-cap 50 reduced by 50% cumulative refund ratio
  })

  it('reuses identical maskForPlan paywall masking on main response and /r/<token> share page', () => {
    const findings = [
      { id: 'f1', title: 'Issue 1', fix: 'Fix 1' },
      { id: 'f2', title: 'Issue 2', fix: 'Fix 2' },
      { id: 'f3', title: 'Issue 3', fix: 'Fix 3' },
      { id: 'f4', title: 'Secret Paid Finding', fix: 'Paid Remediation' },
    ]
    const maskReport = createPaywallMasker<(typeof findings)[number]>({
      freeLimit: 2,
      buildLockedPreview: (_item, index) => ({
        locked: true,
        index,
        summary: 'Upgrade to Pro to view remediation',
      }),
    })

    const apiFree = maskReport(findings, 'free')
    const sharePageFree = maskReport(findings, 'free')
    expect(apiFree).toEqual(sharePageFree)
    expect(apiFree.masked).toBe(true)
    expect(apiFree.items).toHaveLength(2)
    expect(apiFree.lockedCount).toBe(2)
    expect(JSON.stringify(apiFree)).not.toContain('Secret Paid Finding')

    const apiPro = maskReport(findings, 'pro')
    expect(apiPro.masked).toBe(false)
    expect(apiPro.items).toHaveLength(4)
    expect(apiPro.locked_preview).toEqual([])
  })
})
