import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineTracking } from '@aisaaskit/core'
import {
  D1_MAX_LIKE_PATTERN_LENGTH,
  buildSafePrefixFilter,
  buildSubstringMatchClause,
  truncateLikePattern,
} from '../db.js'
import { createSqlIdempotencyStore, type SqlDatabaseAdapter } from '../adapters.js'
import {
  createBrowserTracker,
  createEngagementTracker,
  createTypedBrowserTracker,
} from '../browser.js'
import { resolveClientEntitlementState } from '../billing-ui.js'
import { resolveClientEntitlementState as resolveFromEntitlements } from '../entitlements.js'
import { safeFetchBatch } from '../ssrf.js'
import {
  safeFetchBatch as safeFetchBatchFromEdge,
  serveRangedAsset,
  type RangedR2BucketLike,
} from '../edge.js'
import {
  buildPricingOffersJsonLd,
  buildTechArticleJsonLd,
  buildVideoObjectJsonLd,
  computeMultiYearTco,
  formatDeterministicPeriod,
  resolveDeterministicDateIso,
} from '../seo.js'
import * as rootBarrel from '../index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')

describe('SDK v0.8.6 primitives & P0/P2 fixes', () => {
  describe('1. D1-safe SQL helpers & adapters releaseClaim P0 fix', () => {
    it('exports D1_MAX_LIKE_PATTERN_LENGTH=50 and dialect-safe substring match clauses', () => {
      expect(D1_MAX_LIKE_PATTERN_LENGTH).toBe(50)
      expect(buildSubstringMatchClause('sqlite', 'result_json')).toBe('instr(result_json, ?) > 0')
      expect(buildSubstringMatchClause('d1', 't.result_json')).toBe('instr(t.result_json, ?) > 0')
      expect(buildSubstringMatchClause('postgres', 'result_json')).toBe(
        'strpos(result_json, ?) > 0',
      )
      expect(buildSubstringMatchClause('mysql', 'result_json')).toBe(
        'locate(?, result_json) > 0',
      )
      expect(() => buildSubstringMatchClause('sqlite', 'result_json; DROP TABLE x')).toThrow()
    })

    it('builds D1-safe substr prefix filters supporting ASCII and multi-byte Unicode', () => {
      expect(buildSafePrefixFilter('composite_key', 'order:2027-')).toEqual({
        sql: 'substr(composite_key, 1, 11) = ?',
        params: ['order:2027-'],
      })
      const unicodePrefix = '用户🚀_'
      expect(buildSafePrefixFilter('slug', unicodePrefix)).toEqual({
        sql: 'substr(slug, 1, 4) = ?',
        params: [unicodePrefix],
      })
      expect(() => buildSafePrefixFilter('1bad', 'abc')).toThrow()
    })

    it('truncates LIKE patterns on UTF-8 code-point boundaries without splitting multi-byte chars', () => {
      const encoder = new TextEncoder()
      expect(truncateLikePattern('short_ascii')).toBe('short_ascii')

      // 20 Chinese chars = 60 UTF-8 bytes -> max 48 bytes = 16 chars (48 bytes exact)
      const chinese = '中'.repeat(20)
      const truncatedCn = truncateLikePattern(chinese)
      expect(truncatedCn).toBe('中'.repeat(16))
      expect(encoder.encode(truncatedCn).byteLength).toBe(48)

      // 4-byte emoji with tight odd byte budget (10 bytes -> 2 emojis = 8 bytes, no broken surrogate)
      const emojis = '🚀🔥🎉🌟'
      const truncatedEmoji = truncateLikePattern(emojis, 10)
      expect(truncatedEmoji).toBe('🚀🔥')
      expect(encoder.encode(truncatedEmoji).byteLength).toBe(8)
      expect(truncatedEmoji.includes('\uFFFD')).toBe(false)

      // Mixed ASCII + CJK boundary (5 bytes max -> 'ab' + '中' = 5 bytes; 4 bytes -> 'ab')
      expect(truncateLikePattern('ab中cd', 5)).toBe('ab中')
      expect(truncateLikePattern('ab中cd', 4)).toBe('ab')
      expect(truncateLikePattern('hello', 0)).toBe('')
    })

    it('createSqlIdempotencyStore.releaseClaim uses dialect substring match without dynamic SQL LIKE', async () => {
      for (const [dialect, expectedClause] of [
        ['sqlite', 'instr(result_json, ?) > 0'],
        ['postgres', 'strpos(result_json, ?) > 0'],
        ['mysql', 'locate(?, result_json) > 0'],
      ] as const) {
        const calls: Array<{ sql: string; params: readonly unknown[] }> = []
        const mockSql: SqlDatabaseAdapter = {
          dialect,
          async first() {
            return null
          },
          async all() {
            return []
          },
          async run(sql, params = []) {
            calls.push({ sql, params })
            return { changes: 1 }
          },
          async batch() {},
        }
        const store = createSqlIdempotencyStore(mockSql)
        await store.releaseClaim!('scope:key1')
        expect(calls).toHaveLength(1)
        expect(calls[0]!.sql).toContain(expectedClause)
        expect(calls[0]!.sql).not.toMatch(/\bLIKE\s*\?/i)
        expect(calls[0]!.params).toEqual(['scope:key1', '__AISAAS_IDEMPOTENCY_PENDING__:'])
      }
    })
  })

  describe('2. Browser engagement (pointerdown/keydown) & createTypedBrowserTracker', () => {
    it('fires engagement on pointerdown/keydown without scrolling once minDwellMs elapses', () => {
      const listeners = new Map<string, Array<() => void>>()
      const fakeWin = {
        scrollY: 0,
        addEventListener(type: string, fn: () => void) {
          const list = listeners.get(type) ?? []
          list.push(fn)
          listeners.set(type, list)
        },
        removeEventListener(type: string, fn: () => void) {
          const list = listeners.get(type) ?? []
          listeners.set(
            type,
            list.filter((item) => item !== fn),
          )
        },
      }
      const prevWindow = (globalThis as { window?: unknown }).window
      ;(globalThis as { window?: unknown }).window = fakeWin

      try {
        let nowMs = 5_000
        const emitted: Array<{ event_name: string; trigger?: string; max_scroll_y: number }> = []
        const eng = createEngagementTracker({
          eventName: 'page_engaged',
          minDwellMs: 500,
          minScrollY: 40,
          now: () => nowMs,
          onEngage: (p) => emitted.push(p),
        })

        expect(listeners.get('pointerdown')?.length).toBe(1)
        expect(listeners.get('keydown')?.length).toBe(1)

        // Click at 150ms (below minDwellMs) -> recorded, not yet emitted
        nowMs = 5_150
        listeners.get('pointerdown')?.[0]?.()
        expect(emitted).toHaveLength(0)
        expect(eng.getState().interacted).toBe(true)

        // Dwell reaches 500ms with scrollY === 0 -> emits once with trigger='interaction'
        nowMs = 5_500
        expect(eng.checkNow()).toBe(true)
        expect(emitted).toHaveLength(1)
        expect(emitted[0]).toMatchObject({
          event_name: 'page_engaged',
          trigger: 'interaction',
          max_scroll_y: 0,
        })
        // All listeners cleaned up after firing
        expect(listeners.get('scroll')?.length ?? 0).toBe(0)
        expect(listeners.get('pointerdown')?.length ?? 0).toBe(0)
        expect(listeners.get('keydown')?.length ?? 0).toBe(0)
        eng.destroy()
      } finally {
        if (prevWindow === undefined) {
          delete (globalThis as { window?: unknown }).window
        } else {
          ;(globalThis as { window?: unknown }).window = prevWindow
        }
      }
    })

    it('fires on keydown and respects engageOnInteraction: false', () => {
      let nowMs = 1_000
      const emitted: unknown[] = []
      const disabledEng = createEngagementTracker({
        minDwellMs: 500,
        minScrollY: 40,
        engageOnInteraction: false,
        autoAttach: false,
        now: () => nowMs,
        onEngage: (p) => emitted.push(p),
      })

      nowMs = 2_000
      expect(disabledEng.recordInteraction()).toBe(false)
      expect(emitted).toHaveLength(0)
      expect(disabledEng.recordScroll(60)).toBe(true)
      expect(emitted).toHaveLength(1)
      disabledEng.destroy()
    })

    it('createTypedBrowserTracker enforces event/prop contracts and never throws on invalid inputs', async () => {
      const tracking = defineTracking({
        events: {
          tool_run: {
            source: 'client' as const,
            passive: false,
            properties: z.object({
              format: z.enum(['csv', 'json']),
              rows: z.number().int().min(1),
            }),
            destinations: ['first_party'],
          },
          page_engaged: {
            source: 'client' as const,
            passive: true,
            properties: z.object({}).optional(),
            destinations: ['first_party'],
          },
          webhook_paid: {
            source: 'server' as const,
            passive: false,
            properties: z.object({ amount: z.number() }),
            destinations: ['first_party'],
          },
        },
      })

      const mem = new Map<string, string>()
      const storage = {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => void mem.set(k, v),
        removeItem: (k: string) => void mem.delete(k),
      }
      const base = createBrowserTracker({
        endpoint: '/e',
        projectId: 'typed-demo',
        env: 'production',
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        storage,
      })

      const errors: Array<{ event: string; err: string }> = []
      const typed = createTypedBrowserTracker(tracking, {
        tracker: base,
        onValidationError: (event, err) => errors.push({ event, err }),
      })

      // Valid typed event
      const okEvt = typed.track('tool_run', { format: 'csv', rows: 12 })
      expect(okEvt).not.toBeNull()
      expect(okEvt?.event_name).toBe('tool_run')
      expect(okEvt?.props).toMatchObject({ format: 'csv', rows: 12 })

      // Optional props event
      const optEvt = typed.track('page_engaged')
      expect(optEvt?.event_name).toBe('page_engaged')

      // Invalid runtime payload -> safely dropped, never throws
      const badEvt = (typed.track as (name: string, props: unknown) => unknown)('tool_run', {
        format: 'xml',
        rows: 0,
      })
      expect(badEvt).toBeNull()
      expect(errors).toHaveLength(1)
      expect(errors[0]?.event).toBe('tool_run')

      // Server-only event attempted from client -> rejected safely without throwing
      const serverEvt = (typed.track as (name: string, props: unknown) => unknown)('webhook_paid', {
        amount: 29,
      })
      expect(serverEvt).toBeNull()
      expect(errors).toHaveLength(2)
      expect(errors[1]?.err).toContain('server')

      await typed.destroy()
    })
  })

  describe('3. resolveClientEntitlementState (welcome guard & repeat credits_pack)', () => {
    it('blocks free-quota bypass when user only holds free welcome bonus credits', () => {
      // Case A: explicit has_net_paid_credits: false with welcome bonus balance
      const welcomeOnly = resolveClientEntitlementState(
        {
          plan: 'free',
          pro: false,
          credits: {
            welcome_credits: 10,
            monthly_credits: 0,
            topup_credits: 0,
            total_available: 10,
            has_net_paid_credits: false,
          },
        },
        { used: 3, limit: 3 },
      )
      expect(welcomeOnly.effectivePlan).toBe('free')
      expect(welcomeOnly.hasNetPaidCredits).toBe(false)
      expect(welcomeOnly.canBypassFreeQuota).toBe(false)
      expect(welcomeOnly.bucketedCredits).toMatchObject({
        monthly: 0,
        topup: 0,
        welcome: 10,
        available: 10,
        paidAvailable: 0,
      })
      expect(welcomeOnly.quota).toMatchObject({
        used: 3,
        limit: 3,
        remaining: 0,
        exhausted: true,
        effectiveAllowed: false,
      })

      // Case B: bucketed breakdown with welcome source only (no explicit boolean)
      const welcomeBucketOnly = resolveClientEntitlementState({
        active_plan: 'free',
        credits: {
          buckets: [{ source: 'welcome', remaining: 5, initial: 5, expiresAt: null }],
        },
      })
      expect(welcomeBucketOnly.hasNetPaidCredits).toBe(false)
      expect(welcomeBucketOnly.canBypassFreeQuota).toBe(false)

      // Case C: ambiguous flat available without has_net_paid_credits fails closed
      const ambiguousFlat = resolveClientEntitlementState({
        plan: 'free',
        available_credits: 5,
      })
      expect(ambiguousFlat.hasNetPaidCredits).toBe(false)
      expect(ambiguousFlat.canBypassFreeQuota).toBe(false)
    })

    it('allows free-quota bypass when user has net paid credits > 0 and revokes at zero', () => {
      const topupUser = resolveClientEntitlementState(
        {
          plan: 'free',
          credits: {
            topup_credits: 50,
            welcome_credits: 5,
            total_available: 55,
            has_net_paid_credits: true,
          },
        },
        { used: 3, limit: 3 },
      )
      expect(topupUser.effectivePlan).toBe('free')
      expect(topupUser.hasNetPaidCredits).toBe(true)
      expect(topupUser.canBypassFreeQuota).toBe(true)
      expect(topupUser.quota?.effectiveAllowed).toBe(true)

      const refundedZero = resolveClientEntitlementState({
        plan: 'free',
        credits: {
          topup_credits: 0,
          total_available: 0,
          has_net_paid_credits: true,
        },
      })
      expect(refundedZero.canBypassFreeQuota).toBe(false)
    })

    it('never blocks existing Lite or Pro subscribers from repeat credits_pack purchases', () => {
      const availablePlans = [
        { id: 'lite', configured: true, mode: 'subscription', grants_pro: true },
        { id: 'pro', configured: true, mode: 'subscription', grants_pro: true },
        { id: 'credits_pack', configured: true, mode: 'one_time', credits: 300, repeatable: true },
      ]

      const liteState = resolveClientEntitlementState({
        active_plan: 'lite',
        subscription: { plan: 'lite', status: 'active' },
        available_plans: availablePlans,
      })
      expect(liteState.effectivePlan).toBe('lite')
      expect(liteState.isPaidSubscriber).toBe(true)
      expect(liteState.canBypassFreeQuota).toBe(true)
      expect(liteState.canTopupCreditsPack).toBe(true)
      expect(liteState.primaryUpgradeTarget).toBe('pro')

      const proState = resolveFromEntitlements({
        active_plan: 'pro',
        subscription: { plan: 'pro', status: 'active' },
        available_plans: availablePlans,
      })
      expect(proState.effectivePlan).toBe('pro')
      expect(proState.isPaidSubscriber).toBe(true)
      expect(proState.canTopupCreditsPack).toBe(true)
      expect(proState.primaryUpgradeTarget).toBe('credits_pack')

      // Past-due subscription immediately downgrades effectivePlan to free
      const pastDue = resolveClientEntitlementState({
        active_plan: 'pro',
        subscription: { plan: 'pro', status: 'past_due' },
        available_plans: availablePlans,
      })
      expect(pastDue.effectivePlan).toBe('free')
      expect(pastDue.isPaidSubscriber).toBe(false)
      expect(pastDue.canBypassFreeQuota).toBe(false)
      expect(pastDue.primaryUpgradeTarget).toBe('pro')
    })

    it('keeps packages/kit/src/billing-ui.ts free of runtime imports', () => {
      const src = readFileSync(resolve(REPO_ROOT, 'packages/kit/src/billing-ui.ts'), 'utf8')
      expect(src).not.toMatch(/^\s*import\s+(?!type\b)/m)
    })
  })

  describe('4. safeFetchBatch bounded concurrency, budget & subrequest cap', () => {
    it('preserves input order while enforcing concurrency limit and isolating SSRF blocks', async () => {
      expect(safeFetchBatch).toBe(safeFetchBatchFromEdge)
      let inFlight = 0
      let maxInFlight = 0

      const mockFetch = vi.fn(async (input: string | URL | Request) => {
        const url = String(input)
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((r) => setTimeout(r, url.includes('/slow') ? 35 : 10))
        inFlight--
        return new Response(`body:${url}`, { status: 200 })
      }) as unknown as typeof fetch

      const batch = await safeFetchBatch(
        [
          { url: 'https://api.example.com/slow', key: 'first' },
          'https://127.0.0.1/admin',
          { url: 'https://api.example.com/fast-2', key: 'third' },
          'https://api.example.com/fast-3',
          'https://blocked.other.com/nope',
        ],
        {
          concurrency: 2,
          allowedHosts: ['api.example.com'],
          fetchImpl: mockFetch,
          totalBudgetMs: 5_000,
          perRequestTimeoutMs: 2_000,
        },
      )

      expect(maxInFlight).toBeLessThanOrEqual(2)
      expect(batch.results).toHaveLength(5)
      expect(batch.results.map((r) => r.index)).toEqual([0, 1, 2, 3, 4])
      expect(batch.results[0]).toMatchObject({ ok: true, status: 'ok', key: 'first' })
      expect(batch.results[1]).toMatchObject({ ok: false, status: 'ssrf_blocked' })
      expect(batch.results[2]).toMatchObject({ ok: true, status: 'ok', key: 'third' })
      expect(batch.results[3]).toMatchObject({ ok: true, status: 'ok' })
      expect(batch.results[4]).toMatchObject({ ok: false, status: 'ssrf_blocked' })
      expect(batch.succeeded).toBe(3)
      expect(batch.failed).toBe(2)
      expect(batch.partial).toBe(true)
    })

    it('trips wall-clock totalBudgetMs circuit breaker and returns partial results', async () => {
      const mockFetch = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((resolveResp, rejectResp) => {
            const url = String(input)
            const delay = url.includes('/fast') ? 5 : 500
            const timer = setTimeout(() => resolveResp(new Response('ok', { status: 200 })), delay)
            init?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer)
                rejectResp(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'))
              },
              { once: true },
            )
          }),
      ) as unknown as typeof fetch

      const batch = await safeFetchBatch(
        [
          'https://api.example.com/fast',
          'https://api.example.com/slow-1',
          'https://api.example.com/slow-2',
        ],
        {
          concurrency: 1,
          totalBudgetMs: 60,
          perRequestTimeoutMs: 500,
          fetchImpl: mockFetch,
        },
      )

      expect(batch.budgetExceeded).toBe(true)
      expect(batch.partial).toBe(true)
      expect(batch.results[0]?.ok).toBe(true)
      expect(batch.results[1]?.status).toBe('budget_exceeded')
      expect(batch.results[2]?.status).toBe('budget_exceeded')
    })

    it('enforces maxSubrequests cap cleanly', async () => {
      const mockFetch = vi.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch
      const batch = await safeFetchBatch(
        [
          'https://api.example.com/1',
          'https://api.example.com/2',
          'https://api.example.com/3',
          'https://api.example.com/4',
        ],
        {
          concurrency: 1,
          maxSubrequests: 2,
          fetchImpl: mockFetch,
        },
      )
      expect(batch.subrequestLimitReached).toBe(true)
      expect(batch.subrequestsUsed).toBe(2)
      expect(batch.succeeded).toBe(2)
      expect(batch.skipped).toBe(2)
      expect(batch.results[2]?.status).toBe('subrequest_limit')
      expect(batch.results[3]?.status).toBe('subrequest_limit')
    })
  })

  describe('5. SEO JSON-LD builders, Multi-Year TCO & SSR-safe deterministic dates', () => {
    it('builds VideoObject, TechArticle, and multi-tier PricingOffers JSON-LD', () => {
      const video = buildVideoObjectJsonLd({
        name: 'Product Walkthrough',
        description: '90-second interactive demo',
        thumbnailUrl: 'https://example.com/thumb.webp',
        uploadDate: '2027-01-02',
        contentUrl: 'https://example.com/demo.mp4',
        durationSeconds: 95,
        interactionCount: 1200,
        publisher: { name: 'DemoCorp', logoUrl: 'https://example.com/logo.png' },
      })
      expect(video).toMatchObject({
        '@context': 'https://schema.org',
        '@type': 'VideoObject',
        duration: 'PT1M35S',
        contentUrl: 'https://example.com/demo.mp4',
      })

      const article = buildTechArticleJsonLd({
        headline: 'Zero-Hydration Date Formatting in Edge SSR',
        description: 'Preventing UTC midnight drift on Cloudflare Workers',
        url: 'https://example.com/docs/edge-ssr-dates',
        datePublished: '2027-01-02',
        author: { name: 'Jane Doe', type: 'Person', url: 'https://example.com/team/jane' },
        proficiencyLevel: 'Intermediate',
        dependencies: 'Cloudflare Workers, Astro 5',
        keywords: ['SSR', 'Cloudflare Workers'],
      })
      expect(article).toMatchObject({
        '@context': 'https://schema.org',
        '@type': 'TechArticle',
        proficiencyLevel: 'Intermediate',
        keywords: 'SSR, Cloudflare Workers',
        dateModified: '2027-01-02',
      })

      const multiTier = buildPricingOffersJsonLd({
        name: 'Acme Audit Pro',
        url: 'https://example.com/pricing',
        applicationCategory: 'BusinessApplication',
        offers: [
          { name: 'Free', price: 0, billingInterval: 'month' },
          { name: 'Lite', price: 19, billingInterval: 'month' },
          { name: 'Pro', price: 49, billingInterval: 'month' },
        ],
      })
      expect(multiTier['@type']).toBe('SoftwareApplication')
      expect(multiTier.offers).toMatchObject({
        '@type': 'AggregateOffer',
        lowPrice: '0',
        highPrice: '49',
        priceCurrency: 'USD',
        offerCount: 3,
      })

      const singleOffer = buildPricingOffersJsonLd({
        name: 'One-Time Pack',
        url: 'https://example.com/pricing',
        offers: [{ name: 'Credits Pack', price: 19.5, billingInterval: 'one_time' }],
      })
      expect(singleOffer.offers).toMatchObject({
        '@type': 'Offer',
        price: '19.50',
      })
    })

    it('computes deterministic multi-year TCO with discounts, setup fees, and escalation', () => {
      const tco = computeMultiYearTco(
        [
          {
            id: 'legacy',
            name: 'Legacy Enterprise',
            monthlyPricePerSeat: 50,
            setupFee: 2000,
            annualEscalationPct: 10,
          },
          {
            id: 'modern',
            name: 'Modern SaaS',
            monthlyPricePerSeat: 20,
            annualDiscountPct: 20,
            flatMonthlyFee: 50,
          },
        ],
        10,
        3,
      )
      expect(tco.seats).toBe(10)
      expect(tco.years).toBe(3)
      expect(tco.cheapestPlanId).toBe('modern')
      expect(tco.highestCostPlanId).toBe('legacy')

      const legacy = tco.plans.find((p) => p.id === 'legacy')!
      // Y1: 50*12*10 + 2000 = 8000; Y2: 6000*1.1 = 6600; Y3: 6000*1.21 = 7260 -> total 21860
      expect(legacy.yearlyBreakdown).toEqual([
        { year: 1, cost: 8000 },
        { year: 2, cost: 6600 },
        { year: 3, cost: 7260 },
      ])
      expect(legacy.totalCost).toBe(21860)

      const modern = tco.plans.find((p) => p.id === 'modern')!
      // Per year: 20*12*0.8*10 + 50*12 = 1920 + 600 = 2520 -> 3 years = 7560
      expect(modern.totalCost).toBe(7560)
      expect(modern.savingsVsHighest).toBe(14300)
      expect(modern.savingsPctVsHighest).toBeCloseTo(65.42, 2)
    })

    it('resolves SSR-hydration-safe deterministic dates and locale-independent periods', () => {
      // SSR phase ignores `now` and returns normalized buildDateIso
      expect(
        resolveDeterministicDateIso({
          buildDateIso: '2027-01-02T23:59:59Z',
          isClient: false,
          now: new Date('2027-01-05T12:00:00Z'),
        }),
      ).toBe('2027-01-02')

      // Client post-hydration switches to live `now`
      expect(
        resolveDeterministicDateIso({
          buildDateIso: '2027-01-02',
          isClient: true,
          now: new Date('2027-01-05T00:00:01Z'),
        }),
      ).toBe('2027-01-05')

      expect(formatDeterministicPeriod('2027-01-02', 'month_year')).toBe('January 2027')
      expect(formatDeterministicPeriod('2027-01-02', 'short_month_year')).toBe('Jan 2027')
      expect(formatDeterministicPeriod('2027-10-15', 'quarter')).toBe('Q4 2027')
      expect(formatDeterministicPeriod('2027-01-02', 'year')).toBe('2027')
      expect(formatDeterministicPeriod('2027-01-02', 'iso_month')).toBe('2027-01')
      expect(formatDeterministicPeriod('2027-01-02', 'long_date')).toBe('January 2, 2027')
      expect(formatDeterministicPeriod('2027-01-02', 'short_date')).toBe('Jan 2, 2027')
    })
  })

  describe('6. serveRangedAsset HTTP Range / 206 / 416 / HEAD / R2 support', () => {
    const sampleBytes = new TextEncoder().encode('0123456789ABCDEF') // 16 bytes

    it('handles Safari bytes=0-1 probe, open-ended range, suffix range, 416, and HEAD', async () => {
      // Safari/iOS MP4 probe: bytes=0-1
      const probeRes = await serveRangedAsset(
        new Request('https://example.com/hero.mp4', { headers: { Range: 'bytes=0-1' } }),
        sampleBytes,
      )
      expect(probeRes.status).toBe(206)
      expect(probeRes.headers.get('content-type')).toBe('video/mp4')
      expect(probeRes.headers.get('accept-ranges')).toBe('bytes')
      expect(probeRes.headers.get('content-range')).toBe('bytes 0-1/16')
      expect(probeRes.headers.get('content-length')).toBe('2')
      expect(await probeRes.text()).toBe('01')

      // Suffix range: bytes=-4
      const suffixRes = await serveRangedAsset(
        new Request('https://example.com/hero.mp4', { headers: { Range: 'bytes=-4' } }),
        sampleBytes,
        'video/mp4',
      )
      expect(suffixRes.status).toBe(206)
      expect(suffixRes.headers.get('content-range')).toBe('bytes 12-15/16')
      expect(await suffixRes.text()).toBe('CDEF')

      // Out-of-bounds -> 416
      const invalidRes = await serveRangedAsset(
        new Request('https://example.com/hero.mp4', { headers: { Range: 'bytes=99-120' } }),
        sampleBytes,
      )
      expect(invalidRes.status).toBe(416)
      expect(invalidRes.headers.get('content-range')).toBe('bytes */16')
      expect(invalidRes.headers.get('accept-ranges')).toBe('bytes')

      // HEAD request returns headers with empty body
      const headRes = await serveRangedAsset(
        new Request('https://example.com/hero.mp4', { method: 'HEAD' }),
        sampleBytes,
      )
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get('content-length')).toBe('16')
      expect(headRes.headers.get('accept-ranges')).toBe('bytes')
      expect(await headRes.text()).toBe('')

      // POST rejected with 405
      const postRes = await serveRangedAsset(
        new Request('https://example.com/hero.mp4', { method: 'POST' }),
        sampleBytes,
      )
      expect(postRes.status).toBe(405)
    })

    it('supports R2 bucket lazy ranged fetch and 404 for missing objects', async () => {
      const getCalls: Array<{ key: string; range?: unknown }> = []
      const fakeBucket: RangedR2BucketLike = {
        async head(key) {
          if (key !== 'demo.mp4') return null
          return {
            size: sampleBytes.byteLength,
            httpMetadata: { contentType: 'video/mp4', cacheControl: 'public, max-age=3600' },
            httpEtag: '"etag-1"',
          }
        },
        async get(key, options) {
          getCalls.push({ key, range: options?.range })
          if (key !== 'demo.mp4') return null
          const offset = options?.range?.offset ?? 0
          const length = options?.range?.length ?? sampleBytes.byteLength - offset
          const slice = sampleBytes.slice(offset, offset + length)
          return {
            size: slice.byteLength,
            async arrayBuffer() {
              return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength)
            },
          }
        },
      }

      const r2Res = await serveRangedAsset(
        new Request('https://example.com/demo.mp4', { headers: { Range: 'bytes=4-7' } }),
        { bucket: fakeBucket, key: 'demo.mp4' },
      )
      expect(r2Res.status).toBe(206)
      expect(r2Res.headers.get('content-range')).toBe('bytes 4-7/16')
      expect(r2Res.headers.get('etag')).toBe('"etag-1"')
      expect(await r2Res.text()).toBe('4567')
      expect(getCalls).toEqual([{ key: 'demo.mp4', range: { offset: 4, length: 4 } }])

      const missingRes = await serveRangedAsset(
        new Request('https://example.com/missing.mp4'),
        { bucket: fakeBucket, key: 'missing.mp4' },
      )
      expect(missingRes.status).toBe(404)
    })
  })

  describe('7. Root barrel re-exports & P2 sandbox-runner legacy bin removal', () => {
    it('re-exports all new v0.8.6 primitives from @aisaaskit/kit root barrel', () => {
      expect(rootBarrel.D1_MAX_LIKE_PATTERN_LENGTH).toBe(50)
      expect(typeof rootBarrel.buildSubstringMatchClause).toBe('function')
      expect(typeof rootBarrel.buildSafePrefixFilter).toBe('function')
      expect(typeof rootBarrel.truncateLikePattern).toBe('function')
      expect(typeof rootBarrel.createTypedBrowserTracker).toBe('function')
      expect(typeof rootBarrel.resolveClientEntitlementState).toBe('function')
      expect(typeof rootBarrel.safeFetchBatch).toBe('function')
      expect(typeof rootBarrel.serveRangedAsset).toBe('function')
      expect(typeof rootBarrel.buildVideoObjectJsonLd).toBe('function')
      expect(typeof rootBarrel.buildTechArticleJsonLd).toBe('function')
      expect(typeof rootBarrel.buildPricingOffersJsonLd).toBe('function')
      expect(typeof rootBarrel.computeMultiYearTco).toBe('function')
      expect(typeof rootBarrel.resolveDeterministicDateIso).toBe('function')
      expect(typeof rootBarrel.formatDeterministicPeriod).toBe('function')
    })

    it('removes legacy aisaas-sandbox-runner bin from services/sandbox-runner/package.json', () => {
      const pkg = JSON.parse(
        readFileSync(resolve(REPO_ROOT, 'services/sandbox-runner/package.json'), 'utf8'),
      ) as { bin?: Record<string, string> }
      expect(pkg.bin).toEqual({ 'aisaaskit-sandbox-runner': './dist/cli.js' })
      expect(pkg.bin?.['aisaas-sandbox-runner']).toBeUndefined()
    })
  })
})
