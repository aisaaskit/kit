import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { createNodeSqliteAdapter } from '@aisaaskit/kit/adapters'
import { createCreditsLedger } from '@aisaaskit/kit/credits'
import {
  createGrowthWidgetsHandler,
  InMemoryGrowthWidgetsStore,
  registerGrowthWidgetsRoutes,
  renderBuiltWithBadgeHtml,
  renderFeedbackWidgetScript,
  renderWaitlistWidgetScript,
  SqlGrowthWidgetsStore,
  type GrowthWidgetsHonoAppLike,
  type ReferralAttributionEvent,
} from '../index.js'

function createSqliteStore() {
  const db = new DatabaseSync(':memory:')
  const adapter = createNodeSqliteAdapter(db)
  return new SqlGrowthWidgetsStore(adapter)
}

describe('@aisaaskit/plugin-growth-widgets', () => {
  it('handles waitlist signup, unique referral codes, queue position calculation, referral boost, and duplicate email prevention (SQLite)', async () => {
    const store = createSqliteStore()
    await store.init()

    let clock = 1_700_000_000_000
    const handler = createGrowthWidgetsHandler({
      store,
      basePath: '/api/growth',
      referralPositionBoost: 1,
      now: () => {
        clock += 1000
        return clock
      },
    })

    // First user joins
    const r1 = await handler.handleRequest(
      new Request('https://app.example.com/api/growth/waitlist', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'Alice@Example.com', name: 'Alice' }),
      }),
    )
    expect(r1.status).toBe(201)
    const d1 = (await r1.json()) as Record<string, unknown>
    expect(d1.ok).toBe(true)
    expect(d1.alreadyJoined).toBe(false)
    expect(d1.position).toBe(1)
    expect(d1.totalCount).toBe(1)
    expect(typeof d1.referralCode).toBe('string')
    expect((d1.referralCode as string).length).toBeGreaterThanOrEqual(8)

    // Duplicate email (different casing) returns existing code & position without duplicating
    const r1Dup = await handler.handleRequest(
      new Request('https://app.example.com/api/growth/waitlist', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'alice@example.com' }),
      }),
    )
    expect(r1Dup.status).toBe(200)
    const d1Dup = (await r1Dup.json()) as Record<string, unknown>
    expect(d1Dup.alreadyJoined).toBe(true)
    expect(d1Dup.referralCode).toBe(d1.referralCode)
    expect(d1Dup.totalCount).toBe(1)

    // Second user joins directly
    const r2 = await handler.handleWaitlist(
      new Request('https://app.example.com/api/growth/waitlist', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'bob@example.com' }),
      }),
    )
    const d2 = (await r2.json()) as Record<string, unknown>
    expect(d2.position).toBe(2)
    expect(d2.totalCount).toBe(2)

    // Third user joins via Bob's referral code -> Bob gets +1 referral boost (position moves 2 -> 1)
    const r3 = await handler.handleWaitlist(
      new Request('https://app.example.com/api/growth/waitlist', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'carol@example.com',
          referredByCode: d2.referralCode,
        }),
      }),
    )
    const d3 = (await r3.json()) as Record<string, unknown>
    expect(d3.referredByCode).toBe(d2.referralCode)
    expect(d3.position).toBe(3)
    expect(d3.totalCount).toBe(3)

    // GET waitlist status by referralCode for Bob reflects boosted rank
    const statusRes = await handler.handleRequest(
      new Request(
        `https://app.example.com/api/growth/waitlist?code=${encodeURIComponent(String(d2.referralCode))}`,
      ),
    )
    expect(statusRes.status).toBe(200)
    const statusJson = (await statusRes.json()) as Record<string, unknown>
    expect(statusJson.referralCount).toBe(1)
    expect(statusJson.position).toBe(1)

    // Honeypot submission silently returns 200 without storing
    const hpRes = await handler.handleWaitlist(
      new Request('https://app.example.com/api/growth/waitlist', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'bot@spam.example', website: 'https://spam.example' }),
      }),
    )
    expect(hpRes.status).toBe(200)
    expect(await store.getWaitlistByEmail('bot@spam.example')).toBeNull()
  })

  it('claims two-sided referrals, grants Credits to both parties via CreditsLedger or callback, blocks self-referral, and records attribution once', async () => {
    const store = createSqliteStore()
    await store.init()
    const ledger = createCreditsLedger()
    await ledger.init()

    const attributionEvents: ReferralAttributionEvent[] = []
    const handler = createGrowthWidgetsHandler({
      store,
      creditsLedger: ledger,
      referrerCredits: 100,
      refereeCredits: 60,
      onAttributionEvent: (evt) => {
        attributionEvents.push(evt)
      },
    })

    // Seed referrer on waitlist with linked accountId in metadata
    const joinRes = await handler.handleWaitlist(
      new Request('https://app.example.com/waitlist', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'referrer@example.com',
          metadata: { accountId: 'acct_referrer' },
        }),
      }),
    )
    const { referralCode } = (await joinRes.json()) as { referralCode: string }

    // Block self-referral by accountId
    const selfById = await handler.handleReferralClaim(
      new Request('https://app.example.com/referrals/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          referralCode,
          refereeAccountId: 'acct_referrer',
          trigger: 'signup',
        }),
      }),
    )
    expect(selfById.status).toBe(400)

    // Block self-referral by email
    const selfByEmail = await handler.handleReferralClaim(
      new Request('https://app.example.com/referrals/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          referralCode,
          refereeAccountId: 'acct_other',
          refereeEmail: 'REFERRER@example.com',
          trigger: 'signup',
        }),
      }),
    )
    expect(selfByEmail.status).toBe(400)

    // Valid referral claim on first_purchase
    const claimRes = await handler.handleReferralClaim(
      new Request('https://app.example.com/referrals/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          referralCode,
          refereeAccountId: 'acct_referee',
          refereeEmail: 'referee@example.com',
          trigger: 'first_purchase',
        }),
      }),
    )
    expect(claimRes.status).toBe(201)
    const claimJson = (await claimRes.json()) as Record<string, unknown>
    expect(claimJson.alreadyClaimed).toBe(false)
    expect(claimJson.creditsGranted).toBe(true)

    expect((await ledger.getBalance('acct_referrer')).available).toBe(100)
    expect((await ledger.getBalance('acct_referee')).available).toBe(60)
    expect(attributionEvents).toHaveLength(1)
    expect(attributionEvents[0]?.event).toBe('referral_claimed')
    expect(attributionEvents[0]?.trigger).toBe('first_purchase')

    // Replaying same (refereeAccountId, trigger) is idempotent and does NOT double-credit
    const dupClaim = await handler.handleReferralClaim(
      new Request('https://app.example.com/referrals/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          referralCode,
          refereeAccountId: 'acct_referee',
          trigger: 'first_purchase',
        }),
      }),
    )
    expect(dupClaim.status).toBe(200)
    const dupJson = (await dupClaim.json()) as Record<string, unknown>
    expect(dupJson.alreadyClaimed).toBe(true)
    expect((await ledger.getBalance('acct_referrer')).available).toBe(100)
    expect((await ledger.getBalance('acct_referee')).available).toBe(60)
    expect(attributionEvents).toHaveLength(1)
  })

  it('persists feedback to SQL and forwards to Console ticket webhook with redirect:manual', async () => {
    const store = createSqliteStore()
    await store.init()

    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.redirect).toBe('manual')
      const headers = init?.headers as Record<string, string>
      expect(headers.authorization).toBe('Bearer secret-console-token')
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
      expect(parsed.category).toBe('bug')
      expect(parsed.project_id).toBe('demo-app')
      return new Response(JSON.stringify({ ticket_id: 'TK-9001' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    })

    const handler = createGrowthWidgetsHandler({
      store,
      consoleTicketWebhook: {
        url: 'https://console.aisaaskit.app/v1/control/tickets',
        token: 'secret-console-token',
        projectId: 'demo-app',
        env: 'production',
        fetchImpl: fetchMock,
      },
    })

    const res = await handler.handleFeedback(
      new Request('https://app.example.com/feedback', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Vitest/1.0' },
        body: JSON.stringify({
          category: 'bug',
          message: 'Export button fails on Safari',
          email: 'user@example.com',
          pageUrl: 'https://app.example.com/editor',
          rating: 2,
        }),
      }),
    )
    expect(res.status).toBe(201)
    const json = (await res.json()) as Record<string, unknown>
    expect(json.ok).toBe(true)
    expect(json.ticketForwarded).toBe(true)
    expect(json.ticketId).toBe('TK-9001')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const saved = await store.listFeedback({ category: 'bug' })
    expect(saved).toHaveLength(1)
    expect(saved[0]?.ticketForwarded).toBe(true)
    expect(saved[0]?.ticketId).toBe('TK-9001')
    expect(saved[0]?.rating).toBe(2)
  })

  it('registers Hono-compatible routes cleanly without a Hono dependency', async () => {
    const store = new InMemoryGrowthWidgetsStore()
    const routes = new Map<string, (c: { req: { raw: Request } }) => Promise<Response>>()
    const fakeHonoApp: GrowthWidgetsHonoAppLike = {
      get(path, handler) {
        routes.set(`GET ${path}`, handler)
      },
      post(path, handler) {
        routes.set(`POST ${path}`, handler)
      },
    }

    registerGrowthWidgetsRoutes(fakeHonoApp, { store, basePath: '/api/growth' })
    expect(routes.has('POST /api/growth/waitlist')).toBe(true)
    expect(routes.has('GET /api/growth/waitlist')).toBe(true)
    expect(routes.has('POST /api/growth/referrals/claim')).toBe(true)
    expect(routes.has('POST /api/growth/feedback')).toBe(true)

    const res = await routes.get('POST /api/growth/waitlist')!({
      req: {
        raw: new Request('https://app.example.com/api/growth/waitlist', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'hono@example.com' }),
        }),
      },
    })
    expect(res.status).toBe(201)
  })

  it('renders XSS-safe built-with badge, waitlist script, and feedback script and blocks javascript: URLs', () => {
    const badge = renderBuiltWithBadgeHtml({
      brandName: 'Acme <script>alert(1)</script>',
      theme: 'dark',
      utmCampaign: 'footer_v1',
    })
    expect(badge).not.toContain('<script>')
    expect(badge).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(badge).toContain('utm_campaign=footer_v1')

    expect(() =>
      renderBuiltWithBadgeHtml({ href: 'javascript:alert(1)' }),
    ).toThrow(/http:\/\/ and https:\/\//)

    const waitlistScript = renderWaitlistWidgetScript({
      endpoint: '/api/growth/waitlist',
      placeholder: 'Email </script><img src=x onerror=alert(1)>',
      nonce: 'abc"123',
    })
    expect(waitlistScript).toContain('nonce="abc&quot;123"')
    expect(waitlistScript).not.toContain('</script><img')
    expect(waitlistScript).toContain('\\u003c/script\\u003e')
    expect(waitlistScript).not.toContain('innerHTML')

    const feedbackScript = renderFeedbackWidgetScript({
      endpoint: 'https://app.example.com/api/growth/feedback',
      title: 'Feedback </script><svg onload=alert(1)>',
      position: 'bottom-left',
    })
    expect(feedbackScript).not.toContain('</script><svg')
    expect(feedbackScript).toContain('\\u003c/script\\u003e')
    expect(feedbackScript).toContain('bottom-left')

    expect(() =>
      renderFeedbackWidgetScript({ endpoint: 'javascript:alert(1)' }),
    ).toThrow()
  })
})
