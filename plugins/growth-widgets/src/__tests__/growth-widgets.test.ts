import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { createNodeSqliteAdapter } from '@aisaaskit/kit/adapters'
import { createCreditsLedger } from '@aisaaskit/kit/credits'
import {
  buildGrowthWidgetsSchemaStatements,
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
    let currentAuthReferee: { refereeAccountId: string; refereeEmail?: string | null } | null = null
    let trustedReferralCode = ''
    const handler = createGrowthWidgetsHandler({
      store,
      creditsLedger: ledger,
      referrerCredits: 100,
      refereeCredits: 60,
      resolveReferrer: (code) =>
        code === trustedReferralCode
          ? {
              referrerId: 'acct_referrer',
              referrerEmail: 'referrer@example.com',
              referralCode: code,
            }
          : null,
      resolveAuthenticatedReferee: () => currentAuthReferee,
      onAttributionEvent: (evt) => {
        attributionEvents.push(evt)
      },
    })

    // Seed referrer on waitlist
    const joinRes = await handler.handleWaitlist(
      new Request('https://app.example.com/waitlist', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'referrer@example.com',
        }),
      }),
    )
    const { referralCode } = (await joinRes.json()) as { referralCode: string }
    trustedReferralCode = referralCode

    // Block self-referral by accountId
    currentAuthReferee = { refereeAccountId: 'acct_referrer', refereeEmail: 'other@example.com' }
    const selfById = await handler.handleReferralClaim(
      new Request('https://app.example.com/referrals/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          referralCode,
          trigger: 'signup',
        }),
      }),
    )
    expect(selfById.status).toBe(400)

    // Block self-referral by email
    currentAuthReferee = { refereeAccountId: 'acct_other', refereeEmail: 'REFERRER@example.com' }
    const selfByEmail = await handler.handleReferralClaim(
      new Request('https://app.example.com/referrals/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          referralCode,
          trigger: 'signup',
        }),
      }),
    )
    expect(selfByEmail.status).toBe(400)

    // Valid referral claim on first_purchase
    currentAuthReferee = { refereeAccountId: 'acct_referee', refereeEmail: 'referee@example.com' }
    const claimRes = await handler.handleReferralClaim(
      new Request('https://app.example.com/referrals/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          referralCode,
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

  it('v0.8.1 security regressions: strips waitlist metadata poisoning, enforces fail-closed referral auth, and blocks Gmail/Outlook/Proton alias self-referrals', async () => {
    const store = createSqliteStore()
    await store.init()
    const ledger = createCreditsLedger()
    await ledger.init()

    // 1. Default handler WITHOUT resolveAuthenticatedReferee fails closed (403)
    const defaultHandler = createGrowthWidgetsHandler({
      store,
      creditsLedger: ledger,
      referrerCredits: 50,
      refereeCredits: 50,
    })

    // Attempt to poison waitlist metadata with reserved fields (accountId/account_id/role/admin)
    const poisonedJoin = await defaultHandler.handleWaitlist(
      new Request('https://app.example.com/waitlist', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'Alice.Smith+waitlist@gmail.com',
          metadata: {
            accountId: 'acct_attacker_hijack',
            account_id: 'acct_attacker_hijack_2',
            role: 'admin',
            admin: true,
            utmCohort: 'launch',
          },
        }),
      }),
    )
    expect(poisonedJoin.status).toBe(201)
    const { id: waitlistId, referralCode } = (await poisonedJoin.json()) as {
      id: string
      referralCode: string
    }

    // Stored waitlist entry must have stripped all reserved keys while keeping benign keys
    const storedEntry = await store.getWaitlistByReferralCode(referralCode)
    expect(storedEntry?.metadata).toEqual({ utmCohort: 'launch' })
    expect(storedEntry?.metadata.accountId).toBeUndefined()
    expect(storedEntry?.metadata.account_id).toBeUndefined()
    expect(storedEntry?.metadata.role).toBeUndefined()
    expect(storedEntry?.metadata.admin).toBeUndefined()

    // Unconfigured referral claim fails closed with 403
    const unconfiguredClaim = await defaultHandler.handleReferralClaim(
      new Request('https://app.example.com/referrals/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          referralCode,
          refereeAccountId: 'acct_fake_farmer',
          refereeEmail: 'fake@example.com',
        }),
      }),
    )
    expect(unconfiguredClaim.status).toBe(403)
    expect((await ledger.getBalance('acct_attacker_hijack')).available).toBe(0)
    expect((await ledger.getBalance('acct_fake_farmer')).available).toBe(0)

    // 2. Handler with resolveAuthenticatedReferee fails closed (401) when unauthenticated
    let authUser: { refereeAccountId: string; refereeEmail?: string | null } | null = null
    const authedHandler = createGrowthWidgetsHandler({
      store,
      creditsLedger: ledger,
      referrerCredits: 50,
      refereeCredits: 50,
      resolveAuthenticatedReferee: () => authUser,
    })

    const unauthRes = await authedHandler.handleReferralClaim(
      new Request('https://app.example.com/referrals/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          referralCode,
          refereeAccountId: 'acct_spoofed',
        }),
      }),
    )
    expect(unauthRes.status).toBe(401)

    // 3. Gmail dot + +alias + googlemail.com self-referral is blocked in BOTH waitlist and claim!
    const aliasWaitlistRes = await authedHandler.handleWaitlist(
      new Request('https://app.example.com/waitlist', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'alicesmith+alt2@googlemail.com',
          referredByCode: referralCode,
        }),
      }),
    )
    expect(aliasWaitlistRes.status).toBe(201)
    const aliasWaitlistJson = (await aliasWaitlistRes.json()) as Record<string, unknown>
    expect(aliasWaitlistJson.referredByCode).toBeNull()

    authUser = { refereeAccountId: 'acct_alt_alice', refereeEmail: 'a.l.i.c.e.smith+promo@googlemail.com' }
    const gmailAliasClaim = await authedHandler.handleReferralClaim(
      new Request('https://app.example.com/referrals/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          referralCode,
          // Even if body attempts to spoof a clean email/accountId, server auth wins
          refereeAccountId: 'acct_spoofed_body',
          refereeEmail: 'clean@other.org',
        }),
      }),
    )
    expect(gmailAliasClaim.status).toBe(400)
    expect((await gmailAliasClaim.json()) as Record<string, unknown>).toMatchObject({
      error: 'self_referral_not_allowed',
    })

    // 4. Outlook & Proton +alias self-referral blocked
    const protonJoin = await authedHandler.handleWaitlist(
      new Request('https://app.example.com/waitlist', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'founder+orig@proton.me' }),
      }),
    )
    const { referralCode: protonCode } = (await protonJoin.json()) as { referralCode: string }
    authUser = { refereeAccountId: 'acct_proton_alt', refereeEmail: 'founder+bonus@proton.me' }
    const protonSelf = await authedHandler.handleReferralClaim(
      new Request('https://app.example.com/referrals/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ referralCode: protonCode }),
      }),
    )
    expect(protonSelf.status).toBe(400)

    // 5. Genuine third-party referee claim grants referrer credits to waitlistId (NEVER poisoned metadata.accountId!)
    authUser = { refereeAccountId: 'acct_genuine_referee', refereeEmail: 'genuine@example.com' }
    const genuineClaim = await authedHandler.handleReferralClaim(
      new Request('https://app.example.com/referrals/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          referralCode,
          refereeAccountId: 'acct_spoofed_ignored',
        }),
      }),
    )
    expect(genuineClaim.status).toBe(201)
    const genuineJson = (await genuineClaim.json()) as Record<string, unknown>
    expect(genuineJson.referrerId).toBe(waitlistId)
    expect(genuineJson.refereeAccountId).toBe('acct_genuine_referee')
    expect((await ledger.getBalance('acct_attacker_hijack')).available).toBe(0)
    expect((await ledger.getBalance(waitlistId)).available).toBe(50)
    expect((await ledger.getBalance('acct_genuine_referee')).available).toBe(50)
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

  it('generates MySQL-safe DDL without TEXT DEFAULT literals and with all 4 inline VARCHAR(191) secondary indexes', () => {
    const mysqlStmts = buildGrowthWidgetsSchemaStatements('app_', 'mysql')
    expect(mysqlStmts).toHaveLength(3)
    for (const stmt of mysqlStmts) {
      expect(stmt).not.toMatch(/\bTEXT\s+NOT\s+NULL\s+DEFAULT\b/i)
    }
    const joined = mysqlStmts.join('\n')
    expect(joined).toContain('VARCHAR(191)')
    expect(joined).toContain('INDEX idx_app_waitlist_created (created_at_ms, id)')
    expect(joined).toContain('INDEX idx_app_waitlist_referred_by (referred_by_code)')
    expect(joined).toContain('INDEX idx_app_referral_claims_code (referral_code)')
    expect(joined).toContain('INDEX idx_app_feedback_created (created_at_ms)')
  })
})
