import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  classifyCompetitorMonetizationTier,
  computeOpportunityScore,
  computeOpportunityScoreBreakdown,
  detectFreeIncumbentKillers,
  evaluateCommercialKillGates,
  inferUsageFrequencyHint,
  isFreeIncumbentKillerDomain,
  runCompetitorSpy,
  type FetchLike,
  type PortfolioSoftConflict,
  type SerpResultItem,
} from '../services/discover/index.js'

const tempDirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

async function withIsolatedHome<T>(fn: (fakeHome: string) => Promise<T>): Promise<T> {
  const fakeHome = mkdtempSync(join(tmpdir(), 'aisaas-commercial-gates-'))
  tempDirs.push(fakeHome)
  const prevHome = process.env.HOME
  const prevConsoleUrl = process.env.AISAAS_CONSOLE_URL
  const prevConsoleTok = process.env.AISAAS_CONSOLE_TOKEN
  process.env.HOME = fakeHome
  delete process.env.AISAAS_CONSOLE_URL
  delete process.env.AISAAS_CONSOLE_TOKEN
  try {
    return await fn(fakeHome)
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevConsoleUrl === undefined) delete process.env.AISAAS_CONSOLE_URL
    else process.env.AISAAS_CONSOLE_URL = prevConsoleUrl
    if (prevConsoleTok === undefined) delete process.env.AISAAS_CONSOLE_TOKEN
    else process.env.AISAAS_CONSOLE_TOKEN = prevConsoleTok
  }
}

describe('discover commercial viability & kill gates', () => {
  describe('detectFreeIncumbentKillers', () => {
    it('flags high_free_substitution_risk when >=2 official/giant free utilities dominate top-5 and detects absence of indie Page-1 domains', () => {
      const schemaSerp: SerpResultItem[] = [
        {
          position: 1,
          title: 'Rich Results Test',
          domain: 'search.google.com',
          url: 'https://search.google.com/test/rich-results',
          kind: 'authority_giant',
        },
        {
          position: 2,
          title: 'Schema Markup Validator',
          domain: 'validator.schema.org',
          url: 'https://validator.schema.org/',
          kind: 'other',
        },
        {
          position: 3,
          title: 'Schema.org',
          domain: 'www.schema.org',
          url: 'https://www.schema.org/',
          kind: 'other',
        },
        {
          position: 4,
          title: 'TechnicalSEO Schema Generator',
          domain: 'technicalseo.com',
          url: 'https://technicalseo.com/tools/schema-markup-generator/',
          kind: 'other',
        },
        {
          position: 5,
          title: 'JSON-LD Playground',
          domain: 'json-ld.org',
          url: 'https://json-ld.org/playground/',
          kind: 'other',
        },
        {
          position: 6,
          title: 'Schema discussion',
          domain: 'reddit.com',
          url: 'https://reddit.com/r/SEO/1',
          kind: 'ugc_forum',
        },
      ]

      const report = detectFreeIncumbentKillers(schemaSerp)
      expect(report.free_killer_count).toBe(5)
      expect(report.top5_free_killer_count).toBe(5)
      expect(report.free_killer_domains).toEqual([
        'search.google.com',
        'validator.schema.org',
        'schema.org',
        'technicalseo.com',
        'json-ld.org',
      ])
      expect(report.high_free_substitution_risk).toBe(true)
      expect(report.has_indie_on_page1).toBe(false)
      expect(report.indie_page1_count).toBe(0)
    })

    it('distinguishes top-5 killers from position 6-10 killers and detects indie domains on Page 1', () => {
      const mixedSerp: SerpResultItem[] = [
        {
          position: 1,
          title: 'Niche Indie SaaS',
          domain: 'nicheinvoicepro.io',
          url: 'https://nicheinvoicepro.io/',
          kind: 'other',
        },
        {
          position: 2,
          title: 'OmniCalculator',
          domain: 'www.omnicalculator.com',
          url: 'https://www.omnicalculator.com/finance/invoice',
          kind: 'other',
        },
        {
          position: 3,
          title: 'Small Vertical App',
          domain: 'cleanledger.app',
          url: 'https://cleanledger.app/',
          kind: 'other',
        },
        {
          position: 4,
          title: 'Reddit thread',
          domain: 'www.reddit.com',
          url: 'https://www.reddit.com/r/accounting/1',
          kind: 'ugc_forum',
        },
        {
          position: 5,
          title: 'Google Docs',
          domain: 'docs.google.com',
          url: 'https://docs.google.com/',
          kind: 'authority_giant',
        },
        {
          position: 6,
          title: 'Calculator.net',
          domain: 'calculator.net',
          url: 'https://www.calculator.net/',
          kind: 'other',
        },
        {
          position: 7,
          title: 'Canva Templates',
          domain: 'www.canva.com',
          url: 'https://www.canva.com/invoices/',
          kind: 'authority_giant',
        },
      ]

      const report = detectFreeIncumbentKillers(mixedSerp)
      expect(report.free_killer_count).toBe(3)
      expect(report.top5_free_killer_count).toBe(1)
      expect(report.free_killer_domains).toEqual([
        'omnicalculator.com',
        'calculator.net',
        'canva.com',
      ])
      expect(report.high_free_substitution_risk).toBe(false)
      expect(report.has_indie_on_page1).toBe(true)
      expect(report.indie_page1_count).toBe(2)
    })

    it('deduplicates repeated slots from the same free incumbent domain and matches subdomains cleanly', () => {
      const serp: SerpResultItem[] = [
        {
          position: 1,
          title: 'HubSpot Tool 1',
          domain: 'www.hubspot.com',
          url: 'https://www.hubspot.com/make-my-persona',
          kind: 'authority_giant',
        },
        {
          position: 2,
          title: 'HubSpot Tool 2',
          domain: 'hubspot.com',
          url: 'https://hubspot.com/invoice-template-generator',
          kind: 'authority_giant',
        },
        {
          position: 3,
          title: 'Not Canva Lookalike',
          domain: 'notcanva.com',
          url: 'https://notcanva.com/',
          kind: 'other',
        },
      ]

      const report = detectFreeIncumbentKillers(serp)
      expect(report.top5_free_killer_count).toBe(1)
      expect(report.free_killer_domains).toEqual(['hubspot.com'])
      expect(report.high_free_substitution_risk).toBe(false)
      expect(report.has_indie_on_page1).toBe(true)
    })

    it('strips trailing dots in normalizeHostname so FQDN domains like canva.com. match free incumbent killers', () => {
      expect(isFreeIncumbentKillerDomain('canva.com.')).toBe(true)
      expect(isFreeIncumbentKillerDomain('www.canva.com.')).toBe(true)
      expect(isFreeIncumbentKillerDomain('https://search.google.com./test/rich-results')).toBe(true)
      expect(isFreeIncumbentKillerDomain('notcanva.com.')).toBe(false)

      const report = detectFreeIncumbentKillers([
        { position: 1, domain: 'canva.com.', url: 'https://canva.com./templates' },
        { position: 2, domain: 'hubspot.com.', url: 'https://hubspot.com./tools' },
      ])
      expect(report.top5_free_killer_count).toBe(2)
      expect(report.free_killer_domains).toEqual(['canva.com', 'hubspot.com'])
      expect(report.high_free_substitution_risk).toBe(true)
    })
  })

  describe('classifyCompetitorMonetizationTier & runCompetitorSpy integration', () => {
    it('classifies paid_saas, ad_only, free_lead_magnet, and unknown accurately via runCompetitorSpy', async () => {
      const mockFetch: FetchLike = async (input) => {
        const u = String(input)
        if (u === 'https://paid.example/' || u === 'https://paid.example') {
          return new Response(
            `<html><head><title>Paid SaaS</title><script src="https://cdn.paddle.com/paddle/v2/paddle.js"></script></head><body><h1>Paid SaaS</h1><a href="/pricing">Pricing</a></body></html>`,
            { status: 200 },
          )
        }
        if (u === 'https://paid.example/pricing') {
          return new Response(
            `<html><body><h1>Pricing</h1><p>Pro $29/mo billed monthly</p></body></html>`,
            { status: 200 },
          )
        }
        if (u === 'https://adtool.example/' || u === 'https://adtool.example') {
          return new Response(
            `<html><head><title>Free Calculator</title><script src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"></script></head><body><h1>Board Foot Calculator</h1></body></html>`,
            { status: 200 },
          )
        }
        if (u === 'https://adtool.example/ads.txt') {
          return new Response('google.com, pub-1234567890, DIRECT, f08c47fec0942fa0\n', { status: 200 })
        }
        if (u === 'https://freetool.example/' || u === 'https://freetool.example') {
          return new Response(
            `<html><head><title>Free Schema Validator</title></head><body><h1>Validate JSON-LD Free Forever</h1></body></html>`,
            { status: 200 },
          )
        }
        if (u === 'https://waf.example/' || u === 'https://waf.example') {
          return new Response(
            `<html><head><title>Just a moment...</title></head><body>Cloudflare challenge</body></html>`,
            { status: 403, headers: { server: 'cloudflare', 'cf-ray': '1234-FRA' } },
          )
        }
        if (u === 'https://jspricing.example/' || u === 'https://jspricing.example') {
          return new Response(
            `<html><head><title>SPA App</title></head><body><h1>SPA App</h1><a href="/pricing">Pricing</a></body></html>`,
            { status: 200 },
          )
        }
        return new Response('Not Found', { status: 404 })
      }

      const paid = await runCompetitorSpy('https://paid.example', { fetchImpl: mockFetch })
      expect(paid.monetization_tier).toBe('paid_saas')
      expect(paid.free_utility_threat).toBe(false)

      const adOnly = await runCompetitorSpy('https://adtool.example', { fetchImpl: mockFetch })
      expect(adOnly.monetization_tier).toBe('ad_only')
      expect(adOnly.free_utility_threat).toBe(true)

      const freeUtility = await runCompetitorSpy('https://freetool.example', { fetchImpl: mockFetch })
      expect(freeUtility.monetization_tier).toBe('free_lead_magnet')
      expect(freeUtility.free_utility_threat).toBe(true)

      const wafBlocked = await runCompetitorSpy('https://waf.example', { fetchImpl: mockFetch })
      expect(wafBlocked.monetization_tier).toBe('unknown')
      expect(wafBlocked.free_utility_threat).toBe(false)

      const jsPricing = await runCompetitorSpy('https://jspricing.example', { fetchImpl: mockFetch })
      expect(jsPricing.monetization_tier).toBe('unknown')
      expect(jsPricing.free_utility_threat).toBe(false)
    })

    it('treats $0-only free tier without paid tiers as free_lead_magnet rather than paid_saas', () => {
      const res = classifyCompetitorMonetizationTier({
        url: 'https://zero-only.example',
        http_status: 200,
        blocked_by_waf: false,
        unverified: false,
        title: 'Free Policy Generator',
        h1: 'Generate Free Policy',
        monetization: [],
        ads_txt_entries: 0,
        pricing_signals: {
          pricing_url: 'https://zero-only.example/pricing',
          pricing_page_fetched: true,
          pricing_http_status: 200,
          billing_providers: [],
          models: [],
          has_free_tier: true,
          has_subscription: false,
          has_payg_credits: false,
          has_enterprise: false,
          detected_prices: ['$0/mo'],
        },
        seo_geo: {
          has_robots_txt: true,
          has_llms_txt: false,
          has_sitemap_in_robots: false,
          has_sitemap_xml: false,
          sitemap_url_count: 0,
          is_sitemap_index: false,
          has_canonical: true,
          has_pricing_link: true,
          jsonld_types: [],
        },
      })
      expect(res.monetization_tier).toBe('free_lead_magnet')
      expect(res.free_utility_threat).toBe(true)
    })

    it('end-to-end runCompetitorSpy classifies $0/mo, €0/month, and £0/mo free pages as free_lead_magnet (never paid_saas)', async () => {
      const mockFetch: FetchLike = async (input) => {
        const u = String(input)
        if (u === 'https://free-usd.example/' || u === 'https://free-usd.example') {
          return new Response(
            `<html><head><title>Free Utility</title></head><body><h1>Free Forever — $0/mo</h1><a href="/pricing">Pricing</a></body></html>`,
            { status: 200 },
          )
        }
        if (u === 'https://free-usd.example/pricing') {
          return new Response(
            `<html><body><h1>Simple Pricing</h1><p>Free Forever — $0/mo. No credit card required.</p></body></html>`,
            { status: 200 },
          )
        }
        if (u === 'https://free-eur.example/' || u === 'https://free-eur.example') {
          return new Response(
            `<html><head><title>Free EU Tool</title></head><body><h1>Community Plan — €0/month</h1><p>£0/mo forever</p></body></html>`,
            { status: 200 },
          )
        }
        return new Response('Not Found', { status: 404 })
      }

      const usdReport = await runCompetitorSpy('https://free-usd.example', { fetchImpl: mockFetch })
      expect(usdReport.pricing_signals?.pricing_page_fetched).toBe(true)
      expect(usdReport.pricing_signals?.has_free_tier).toBe(true)
      expect(usdReport.pricing_signals?.has_subscription).toBe(false)
      expect(usdReport.pricing_signals?.models).toEqual([])
      expect(usdReport.monetization).not.toContain('SaaS Subscription')
      expect(usdReport.monetization).not.toContain('Paid SaaS')
      expect(usdReport.monetization_tier).toBe('free_lead_magnet')
      expect(usdReport.free_utility_threat).toBe(true)

      const eurReport = await runCompetitorSpy('https://free-eur.example', { fetchImpl: mockFetch })
      expect(eurReport.pricing_signals?.has_free_tier).toBe(true)
      expect(eurReport.pricing_signals?.has_subscription).toBe(false)
      expect(eurReport.pricing_signals?.models).toEqual([])
      expect(eurReport.monetization).toEqual([])
      expect(eurReport.monetization_tier).toBe('free_lead_magnet')
      expect(eurReport.free_utility_threat).toBe(true)
    })

    it('end-to-end runCompetitorSpy classifies single-page homepage pricing ("Pro $29/mo") without /pricing link as paid_saas', async () => {
      const mockFetch: FetchLike = async (input) => {
        const u = String(input)
        if (u === 'https://singlepage-saas.example/' || u === 'https://singlepage-saas.example') {
          return new Response(
            `<html><head><title>Invoice Sync SaaS</title></head><body><h1>Invoice Sync</h1><section><h2>Pro $29/mo</h2><p>Unlimited batch runs</p></section></body></html>`,
            { status: 200 },
          )
        }
        if (u === 'https://anchor-pricing.example/' || u === 'https://anchor-pricing.example') {
          return new Response(
            `<html><head><title>Anchor SaaS</title></head><body><a href="#pricing">Pricing</a><section id="pricing"><h2>Starter $19/month</h2></section></body></html>`,
            { status: 200 },
          )
        }
        return new Response('Not Found', { status: 404 })
      }

      const singlePage = await runCompetitorSpy('https://singlepage-saas.example', { fetchImpl: mockFetch })
      expect(singlePage.seo_geo?.has_pricing_link).toBe(false)
      expect(singlePage.pricing_signals?.pricing_page_fetched).toBe(false)
      expect(singlePage.pricing_signals?.has_subscription).toBe(true)
      expect(singlePage.pricing_signals?.detected_prices).toContain('$29/mo')
      expect(singlePage.monetization).toContain('SaaS Subscription')
      expect(singlePage.monetization_tier).toBe('paid_saas')
      expect(singlePage.free_utility_threat).toBe(false)

      const anchorPage = await runCompetitorSpy('https://anchor-pricing.example', { fetchImpl: mockFetch })
      expect(anchorPage.pricing_signals?.has_subscription).toBe(true)
      expect(anchorPage.monetization_tier).toBe('paid_saas')
      expect(anchorPage.free_utility_threat).toBe(false)
    })
  })

  describe('computeOpportunityScoreBreakdown free_substitution_penalty calibration', () => {
    const baseInput = {
      trademarkClean: true,
      portfolioConflictsCount: 0,
      serpWeaknessScore: 80,
      painSignals: [
        { score: 100, comments: 20 },
        { score: 80, comments: 15 },
        { score: 50, comments: 10 },
        { score: 30, comments: 5 },
        { score: 20, comments: 5 },
        { score: 10, comments: 5 },
      ],
      suggestionsCount: 20,
      availableDomainsCount: 6,
      checkedDomainsCount: 6,
    }

    it('keeps identical scores when freeKillerCount is omitted or < 2, and applies -20 to -30 penalty when >= 2', () => {
      const baseline = computeOpportunityScoreBreakdown(baseInput)
      expect(baseline.total).toBe(91)
      expect(baseline.free_substitution_penalty).toBe(0)

      const oneKiller = computeOpportunityScoreBreakdown({ ...baseInput, freeKillerCount: 1 })
      expect(oneKiller.total).toBe(91)
      expect(oneKiller.free_substitution_penalty).toBe(0)

      const twoKillers = computeOpportunityScoreBreakdown({ ...baseInput, freeKillerCount: 2 })
      expect(twoKillers.free_substitution_penalty).toBe(20)
      expect(twoKillers.total).toBe(71)

      const threeKillers = computeOpportunityScoreBreakdown({ ...baseInput, freeKillerCount: 3 })
      expect(threeKillers.free_substitution_penalty).toBe(25)
      expect(threeKillers.total).toBe(66)

      const fiveKillers = computeOpportunityScoreBreakdown({ ...baseInput, freeKillerCount: 5 })
      expect(fiveKillers.free_substitution_penalty).toBe(30)
      expect(fiveKillers.total).toBe(61)

      expect(computeOpportunityScore({ ...baseInput, freeKillerCount: 4 })).toBe(61)
    })
  })

  describe('evaluateCommercialKillGates', () => {
    it('infers usage_frequency_hint accurately across once_per_year, recurring, seasonal, and unknown seeds', () => {
      expect(inferUsageFrequencyHint('return policy generator')).toBe('once_per_year')
      expect(inferUsageFrequencyHint('privacy policy template')).toBe('once_per_year')
      expect(inferUsageFrequencyHint('board foot calculator')).toBe('once_per_year')
      expect(inferUsageFrequencyHint('deck calculator')).toBe('once_per_year')
      expect(inferUsageFrequencyHint('schema markup generator')).toBe('once_per_year')

      expect(inferUsageFrequencyHint('invoice reconciliation tool')).toBe('recurring')
      expect(inferUsageFrequencyHint('bank statement converter')).toBe('recurring')
      expect(inferUsageFrequencyHint('email cleaner bulk')).toBe('recurring')
      expect(inferUsageFrequencyHint('ad approval workflow')).toBe('recurring')
      expect(inferUsageFrequencyHint('compliance monitor')).toBe('recurring')

      expect(inferUsageFrequencyHint('quarterly tax estimator 1099')).toBe('seasonal')
      expect(inferUsageFrequencyHint('obscure frobnicator widget')).toBe('unknown')
    })

    it('fires FREE_INCUMBENT_KILLER and HIGH_CPC_LEADGEN_TRAP on enterprise lead-gen trap niches', () => {
      const assessment = evaluateCommercialKillGates({
        seed: 'schema markup generator',
        siteType: 'ai_tool',
        serpResults: [
          { position: 1, domain: 'search.google.com', url: 'https://search.google.com/test/rich-results' },
          { position: 2, domain: 'validator.schema.org', url: 'https://validator.schema.org/' },
          { position: 3, domain: 'technicalseo.com', url: 'https://technicalseo.com/tools/schema-markup-generator/' },
          { position: 4, domain: 'ahrefs.com', url: 'https://ahrefs.com/blog/schema-markup/' },
        ],
        keywordMetrics: { search_volume: 4400, keyword_difficulty: 42, cpc_usd: 18.5 },
        painSignals: [],
        availableDomainsCount: 3,
        opportunityScore: 45,
      })

      expect(assessment.commercial_verdict).toBe('no_go')
      expect(assessment.cpc_trap_warning).toBe(true)
      expect(assessment.usage_frequency_hint).toBe('once_per_year')
      expect(assessment.free_incumbent_killers.high_free_substitution_risk).toBe(true)
      expect(assessment.free_incumbent_killers.has_indie_on_page1).toBe(false)

      const codes = assessment.kill_gate_failures.map((f) => f.code)
      expect(codes).toEqual(
        expect.arrayContaining([
          'FREE_INCUMBENT_KILLER',
          'LOW_FREQUENCY_SUBSCRIPTION_MISMATCH',
          'HIGH_CPC_LEADGEN_TRAP',
        ]),
      )
      expect(assessment.kill_gate_failures.find((f) => f.code === 'FREE_INCUMBENT_KILLER')?.severity).toBe('blocker')
      expect(
        assessment.kill_gate_failures.find((f) => f.code === 'LOW_FREQUENCY_SUBSCRIPTION_MISMATCH')?.severity,
      ).toBe('blocker')
      expect(assessment.kill_gate_failures.find((f) => f.code === 'HIGH_CPC_LEADGEN_TRAP')?.severity).toBe('warning')
    })

    it('triggers MERGE_BEFORE_MINT and recommends MERGE_INTO:<site> for both 0-1 and 0-100 overlap scores', () => {
      const normalizedConflict: PortfolioSoftConflict = {
        site: 'compliance-hub',
        source: 'wiki_site',
        match_type: 'semantic_keyword',
        matched_terms: ['supplement facts label maker'],
        shared_tokens: ['facts', 'label'],
        overlap_score: 0.78,
        source_ref: 'wiki:site/compliance-hub',
        reason: 'Overlapping compliance label keywords.',
      }

      const merge01 = evaluateCommercialKillGates({
        seed: 'nutrition facts label builder',
        siteType: 'tool',
        serpResults: [
          { position: 1, domain: 'nichelabels.io', url: 'https://nichelabels.io/' },
        ],
        softConflicts: [normalizedConflict],
        availableDomainsCount: 4,
        opportunityScore: 72,
      })

      expect(merge01.merge_recommended_project).toBe('compliance-hub')
      expect(merge01.merge_recommendation).toBe('MERGE_INTO:compliance-hub')
      expect(merge01.commercial_verdict).toBe('merge_into_existing')
      const gate = merge01.kill_gate_failures.find((f) => f.code === 'MERGE_BEFORE_MINT')
      expect(gate?.severity).toBe('blocker')
      expect(gate?.reason).toContain('MERGE_INTO:compliance-hub')

      const pctConflict: PortfolioSoftConflict = {
        ...normalizedConflict,
        site: 'list-ops',
        overlap_score: 78,
      }
      const merge100 = evaluateCommercialKillGates({
        seed: 'b2b email cleaner bulk',
        siteType: 'ai_tool',
        serpResults: [
          { position: 1, domain: 'smallverifier.io', url: 'https://smallverifier.io/' },
        ],
        softConflicts: [pctConflict],
        availableDomainsCount: 3,
        opportunityScore: 76,
      })
      expect(merge100.merge_recommended_project).toBe('list-ops')
      expect(merge100.merge_recommendation).toBe('MERGE_INTO:list-ops')
      expect(merge100.commercial_verdict).toBe('merge_into_existing')

      // Low overlap (< 0.45 / < 45) without competitor_overlap should NOT trigger MERGE_BEFORE_MINT
      const lowConflict: PortfolioSoftConflict = {
        ...normalizedConflict,
        overlap_score: 0.3,
      }
      const clean = evaluateCommercialKillGates({
        seed: 'invoice reconciliation helper',
        siteType: 'ai_tool',
        serpResults: [
          { position: 1, domain: 'smallacct.io', url: 'https://smallacct.io/' },
        ],
        softConflicts: [lowConflict],
        availableDomainsCount: 3,
        opportunityScore: 75,
      })
      expect(clean.merge_recommended_project).toBeNull()
      expect(clean.commercial_verdict).toBe('go')
    })

    it('flags TINY_SEARCH_DEMAND when volume < 300 with weak pain, and clears it when user pain is strong', () => {
      const tinyBlocker = evaluateCommercialKillGates({
        seed: 'obscure invoice parser',
        siteType: 'tool',
        serpResults: [{ position: 1, domain: 'indieparser.io', url: 'https://indieparser.io/' }],
        keywordMetrics: { search_volume: 70, keyword_difficulty: 12, cpc_usd: 2.0 },
        painSignals: [{ title: 'supply repo', signal_kind: 'supply_repo' }],
        availableDomainsCount: 2,
        opportunityScore: 55,
      })
      expect(tinyBlocker.commercial_verdict).toBe('no_go')
      expect(tinyBlocker.kill_gate_failures.find((f) => f.code === 'TINY_SEARCH_DEMAND')?.severity).toBe('blocker')

      const tinyWarning = evaluateCommercialKillGates({
        seed: 'obscure invoice parser',
        siteType: 'tool',
        serpResults: [{ position: 1, domain: 'indieparser.io', url: 'https://indieparser.io/' }],
        keywordMetrics: { search_volume: 210, keyword_difficulty: 12, cpc_usd: 2.0 },
        painSignals: [{ title: 'one user complaint', signal_kind: 'user_pain' }],
        availableDomainsCount: 2,
        opportunityScore: 60,
      })
      expect(tinyWarning.commercial_verdict).toBe('watch')
      expect(tinyWarning.kill_gate_failures.find((f) => f.code === 'TINY_SEARCH_DEMAND')?.severity).toBe('warning')

      const strongPain = evaluateCommercialKillGates({
        seed: 'obscure invoice parser',
        siteType: 'tool',
        serpResults: [{ position: 1, domain: 'indieparser.io', url: 'https://indieparser.io/' }],
        keywordMetrics: { search_volume: 210, keyword_difficulty: 12, cpc_usd: 2.0 },
        painSignals: [
          { title: 'pain 1', signal_kind: 'user_pain' },
          { title: 'pain 2', signal_kind: 'user_pain' },
          { title: 'pain 3', signal_kind: 'user_pain' },
        ],
        availableDomainsCount: 2,
        opportunityScore: 65,
      })
      expect(strongPain.kill_gate_failures.some((f) => f.code === 'TINY_SEARCH_DEMAND')).toBe(false)
      expect(strongPain.commercial_verdict).toBe('go')
    })

    it('wires commercial_viability and free_substitution_penalty end-to-end in CLI discover brief --json', async () => {
      await withIsolatedHome(async () => {
        vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
          const u = String(input)
          if (u.includes('suggestqueries.google.com') || u.includes('duckduckgo.com/ac/')) {
            return new Response(
              JSON.stringify([
                'schema markup generator',
                Array.from({ length: 10 }, (_, i) => `schema markup generator variant ${i + 1}`),
              ]),
              { status: 200 },
            )
          }
          if (u.includes('hn.algolia.com')) {
            return new Response(
              JSON.stringify({
                hits: [
                  { title: 'Ask HN: Best schema markup generator?', points: 60, num_comments: 20, objectID: '1' },
                ],
              }),
              { status: 200 },
            )
          }
          if (u.includes('api.github.com')) {
            return new Response(JSON.stringify({ items: [] }), { status: 200 })
          }
          if (u.includes('pullpush.io') || u.includes('reddit.com')) {
            return new Response(JSON.stringify({ data: [] }), { status: 200 })
          }
          if (u.includes('rdap.')) {
            return new Response('Not Found', { status: 404 })
          }
          if (u.includes('lite.duckduckgo.com')) {
            return new Response(
              `<a class="result-link" href="https://search.google.com/test/rich-results">Schema Markup Generator Rich Results</a>
               <a class="result-link" href="https://validator.schema.org/">Schema Markup Generator Validator</a>
               <a class="result-link" href="https://technicalseo.com/tools/schema-markup-generator/">TechnicalSEO Schema Markup Generator</a>`,
              { status: 200 },
            )
          }
          return new Response('Not Found', { status: 404 })
        })

        const res = await runCli([
          'discover',
          'brief',
          '--seed',
          'schema markup generator',
          '--site-type',
          'ai_tool',
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout)
        expect(env.data.score_breakdown.free_substitution_penalty).toBe(25)
        expect(env.data.recommendation).toBe('watch')
        expect(env.data.commercial_viability).toMatchObject({
          usage_frequency_hint: 'once_per_year',
          commercial_verdict: 'no_go',
          merge_recommended_project: null,
          free_incumbent_killers: {
            top5_free_killer_count: 3,
            high_free_substitution_risk: true,
          },
        })
        const gateCodes = (env.data.commercial_viability.kill_gate_failures as Array<{ code: string }>).map(
          (g) => g.code,
        )
        expect(gateCodes).toEqual(
          expect.arrayContaining(['FREE_INCUMBENT_KILLER', 'LOW_FREQUENCY_SUBSCRIPTION_MISMATCH']),
        )
        expect((env.data.warnings as string[]).some((w) => w.includes('[FREE_INCUMBENT_KILLER]'))).toBe(true)
        expect(env.data.next_init_command).not.toContain('--domain')
      })
    })

    it('skips FREE_INCUMBENT_KILLER penalty and HIGH_CPC_LEADGEN_TRAP when serpDegraded is true (keeps verdict conservative as watch)', () => {
      const degradedScore = computeOpportunityScoreBreakdown({
        trademarkClean: true,
        portfolioConflictsCount: 0,
        serpWeaknessScore: 40,
        serpDegraded: true,
        painSignals: [{ score: 40, comments: 8, signal_kind: 'user_pain' }],
        suggestionsCount: 10,
        availableDomainsCount: 3,
        checkedDomainsCount: 4,
        freeKillerCount: 4,
      })
      expect(degradedScore.free_substitution_penalty).toBe(0)

      const assessment = evaluateCommercialKillGates({
        seed: 'invoice reconciliation helper',
        siteType: 'tool',
        serpDegraded: true,
        serpResults: [
          { position: 1, domain: 'canva.com', url: 'https://canva.com/' },
          { position: 2, domain: 'hubspot.com', url: 'https://hubspot.com/' },
          { position: 3, domain: 'ahrefs.com', url: 'https://ahrefs.com/' },
        ],
        keywordMetrics: { search_volume: 2400, keyword_difficulty: 20, cpc_usd: 22.0 },
        availableDomainsCount: 3,
        opportunityScore: 60,
      })

      expect(assessment.commercial_verdict).toBe('watch')
      expect(assessment.commercial_verdict).not.toBe('no_go')
      expect(assessment.cpc_trap_warning).toBe(false)
      expect(assessment.free_incumbent_killers.top5_free_killer_count).toBe(0)
      expect(assessment.free_incumbent_killers.high_free_substitution_risk).toBe(false)
      expect(assessment.kill_gate_failures.some((f) => f.code === 'FREE_INCUMBENT_KILLER')).toBe(false)
      expect(assessment.kill_gate_failures.some((f) => f.code === 'HIGH_CPC_LEADGEN_TRAP')).toBe(false)
    })

    it('keeps free_substitution_penalty === 0 and verdict === watch end-to-end in CLI discover brief when SERP degrades with killer domains', async () => {
      await withIsolatedHome(async () => {
        vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
          const u = String(input)
          if (u.includes('suggestqueries.google.com') || u.includes('duckduckgo.com/ac/')) {
            return new Response(
              JSON.stringify([
                'invoice reconciliation helper',
                Array.from({ length: 10 }, (_, i) => `invoice reconciliation helper variant ${i + 1}`),
              ]),
              { status: 200 },
            )
          }
          if (u.includes('hn.algolia.com')) {
            return new Response(
              JSON.stringify({
                hits: [
                  { title: 'Ask HN: Best invoice reconciliation helper?', points: 60, num_comments: 20, objectID: 'd1' },
                ],
              }),
              { status: 200 },
            )
          }
          if (u.includes('api.github.com') || u.includes('pullpush.io') || u.includes('reddit.com')) {
            return new Response(JSON.stringify({ items: [], data: [] }), { status: 200 })
          }
          if (u.includes('rdap.')) {
            return new Response('Not Found', { status: 404 })
          }
          if (u.includes('lite.duckduckgo.com')) {
            // Unrelated single-token/dictionary fallback containing killer domains -> triggers serp.degraded === true
            return new Response(
              `<a class="result-link" href="https://www.canva.com/">Canva Home</a>
               <a class="result-link" href="https://www.hubspot.com/">HubSpot Home</a>
               <a class="result-link" href="https://dictionary.cambridge.org/dictionary/english/invoice">invoice definition</a>`,
              { status: 200 },
            )
          }
          return new Response('Not Found', { status: 404 })
        })

        const res = await runCli([
          'discover',
          'brief',
          '--seed',
          'invoice reconciliation helper',
          '--site-type',
          'tool',
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout)
        expect(env.data.serp_degraded).toBe(true)
        expect(env.data.score_breakdown.free_substitution_penalty).toBe(0)
        expect(env.data.commercial_viability.commercial_verdict).toBe('watch')
        expect(env.data.commercial_viability.free_incumbent_killers.top5_free_killer_count).toBe(0)
        expect(
          (env.data.commercial_viability.kill_gate_failures as Array<{ code: string }>).some(
            (f) => f.code === 'FREE_INCUMBENT_KILLER',
          ),
        ).toBe(false)
        expect(env.data.recommendation).toBe('watch')
      })
    })

    it('does not falsely classify recurring batch/bulk B2B seeds as once_per_year and votes across pain signals without single-title poisoning', () => {
      expect(inferUsageFrequencyHint('batch json-ld validator')).toBe('recurring')
      expect(inferUsageFrequencyHint('bulk schema markup compliance checker')).toBe('recurring')
      expect(inferUsageFrequencyHint('json-ld monitoring')).toBe('recurring')

      // Mixed pain signals: 1 "privacy policy" mention + 3 recurring mentions must NOT poison into once_per_year
      expect(
        inferUsageFrequencyHint('obscure workflow helper', [
          { title: 'Need privacy policy link in footer' },
          { title: 'Weekly invoice reconciliation fails on CSV export' },
          { title: 'Batch csv validator for daily bookkeeping' },
          { title: 'Automated ad approval workflow breaks on bulk uploads' },
        ]),
      ).toBe('recurring')

      // Single stray once-per-year title among unrelated signals must NOT poison into once_per_year
      expect(
        inferUsageFrequencyHint('obscure workflow helper', [
          { title: 'Need privacy policy link in footer' },
          { title: 'How do teams share status updates?' },
          { title: 'Comparing browser extensions for ops teams' },
          { title: 'Best UX pattern for multi-step wizards' },
        ]),
      ).toBe('unknown')

      // Genuine once-per-year pain consensus (>=2 once_per_year with 0 recurring) still resolves to once_per_year
      expect(
        inferUsageFrequencyHint('obscure legal helper', [
          { title: 'Looking for a free return policy template for my shop' },
          { title: 'Best privacy policy generator for small site' },
          { title: 'General ecommerce launch checklist' },
        ]),
      ).toBe('once_per_year')
    })

    it('consumes competitorSpy and suggestionsCount in evaluateCommercialKillGates (ignoring WAF-blocked spy)', () => {
      const threat = evaluateCommercialKillGates({
        seed: 'invoice reconciliation helper',
        siteType: 'tool',
        serpResults: [{ position: 1, domain: 'indieapp.io', url: 'https://indieapp.io/' }],
        competitorSpy: {
          url: 'https://free-rival.example',
          monetization_tier: 'free_lead_magnet',
          free_utility_threat: true,
          blocked_by_waf: false,
          unverified: false,
        },
        availableDomainsCount: 3,
        opportunityScore: 72,
      })
      expect(threat.commercial_verdict).toBe('watch')
      expect(threat.kill_gate_failures.some((f) => f.code === 'COMPETITOR_FREE_UTILITY_THREAT')).toBe(true)

      const wafIgnored = evaluateCommercialKillGates({
        seed: 'invoice reconciliation helper',
        siteType: 'tool',
        serpResults: [{ position: 1, domain: 'indieapp.io', url: 'https://indieapp.io/' }],
        competitorSpy: {
          url: 'https://waf-rival.example',
          monetization_tier: 'unknown',
          free_utility_threat: true,
          blocked_by_waf: true,
          unverified: true,
        },
        availableDomainsCount: 3,
        opportunityScore: 72,
      })
      expect(wafIgnored.commercial_verdict).toBe('go')
      expect(wafIgnored.kill_gate_failures.some((f) => f.code === 'COMPETITOR_FREE_UTILITY_THREAT')).toBe(false)

      const weakSuggest = evaluateCommercialKillGates({
        seed: 'obscure frobnicator widget',
        siteType: 'tool',
        serpResults: [{ position: 1, domain: 'indieapp.io', url: 'https://indieapp.io/' }],
        serpWeaknessScore: 40,
        painSignals: [],
        suggestionsCount: 1,
        availableDomainsCount: 3,
        opportunityScore: 60,
      })
      expect(weakSuggest.commercial_verdict).toBe('watch')
      expect(weakSuggest.kill_gate_failures.some((f) => f.code === 'TINY_SEARCH_DEMAND')).toBe(true)
    })

    it('aligns recommendation and next_init_command on MERGE_INTO and competitor free_utility_threat, and sorts batch ranked[] with go ahead of merge/no_go while preserving gate summaries', async () => {
      await withIsolatedHome(async () => {
        process.env.AISAAS_CONSOLE_URL = 'https://console.test.local'
        process.env.AISAAS_CONSOLE_TOKEN = 'test-token-brief'

        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
          const u = String(input)
          const body = typeof init?.body === 'string' ? init.body : ''

          if (u === 'https://free-rival.example/' || u === 'https://free-rival.example') {
            return new Response(
              `<html><head><title>Free Rival</title></head><body><h1>Free Forever — $0/mo</h1></body></html>`,
              { status: 200 },
            )
          }
          if (u.endsWith('/v1/control/projects')) {
            return new Response(
              JSON.stringify({
                projects: [{ project_id: 'dtcshield', name: 'DTCShield', domain: 'dtcshield.com' }],
              }),
              { status: 200 },
            )
          }
          if (u.includes('/v1/control/opportunities/kb/wiki/pages')) {
            return new Response(
              JSON.stringify({
                pages: [
                  {
                    slug: 'site/dtcshield',
                    page_type: 'site',
                    title: 'DTCShield',
                    summary: 'Supplement facts label generator',
                    markdown:
                      'Core terms: `supplement facts label maker`, `supplement facts label generator`.',
                  },
                ],
              }),
              { status: 200 },
            )
          }
          if (u.includes('/v1/projects/dtcshield/environments/production/seo')) {
            return new Response(JSON.stringify({ top_queries: [], openseo: {} }), { status: 200 })
          }
          if (u.includes('/graphs/latest')) {
            return new Response(JSON.stringify({ nodes: [] }), { status: 200 })
          }
          if (u.includes('suggestqueries.google.com') || u.includes('duckduckgo.com/ac/')) {
            const q = new URL(u).searchParams.get('q') ?? 'seed'
            return new Response(
              JSON.stringify([q, Array.from({ length: 12 }, (_, i) => `${q} option ${i + 1}`)]),
              { status: 200 },
            )
          }
          if (u.includes('hn.algolia.com')) {
            const q = (new URL(u).searchParams.get('query') ?? '').toLowerCase()
            if (q.includes('nutrition')) {
              return new Response(
                JSON.stringify({
                  hits: [
                    { title: 'Ask HN: Best nutrition facts label builder?', points: 120, num_comments: 30, objectID: 'n1' },
                    { title: 'Need nutrition facts label builder for CPG', points: 90, num_comments: 20, objectID: 'n2' },
                    { title: 'Nutrition facts label builder accuracy issues', points: 80, num_comments: 15, objectID: 'n3' },
                  ],
                }),
                { status: 200 },
              )
            }
            if (q.includes('invoice')) {
              return new Response(
                JSON.stringify({
                  hits: [
                    { title: 'Ask HN: Best invoice reconciliation helper?', points: 45, num_comments: 12, objectID: 'i1' },
                  ],
                }),
                { status: 200 },
              )
            }
            return new Response(JSON.stringify({ hits: [] }), { status: 200 })
          }
          if (u.includes('api.github.com') || u.includes('pullpush.io') || u.includes('reddit.com')) {
            return new Response(JSON.stringify({ items: [], data: [] }), { status: 200 })
          }
          if (u.includes('rdap.')) {
            return new Response('Not Found', { status: 404 })
          }
          if (u.includes('lite.duckduckgo.com')) {
            const q = (new URLSearchParams(body).get('q') ?? '').trim()
            if (q.toLowerCase().includes('schema')) {
              return new Response(
                `<a class="result-link" href="https://search.google.com/test/rich-results">Schema Markup Generator Rich Results</a>
                 <a class="result-link" href="https://validator.schema.org/">Schema Markup Generator Validator</a>
                 <a class="result-link" href="https://technicalseo.com/tools/schema-markup-generator/">Schema Markup Generator TechSEO</a>`,
                { status: 200 },
              )
            }
            return new Response(
              `<a class="result-link" href="https://www.reddit.com/r/saas/1">${q} Reddit discussion</a>
               <a class="result-link" href="https://medium.com/niche/2">${q} Medium guide</a>
               <a class="result-link" href="https://quora.com/niche-question">${q} Quora thread</a>`,
              { status: 200 },
            )
          }
          return new Response('Not Found', { status: 404 })
        })

        // 1. Single brief with MERGE_INTO soft conflict -> caution_conflict & MERGE_INTO guidance (not standalone --domain)
        const mergeRes = await runCli([
          'discover',
          'brief',
          '--seed',
          'nutrition facts label generator',
          '--site-type',
          'tool',
          '--json',
        ])
        expect(mergeRes.exitCode).toBe(EXIT_CODES.OK)
        const mergeEnv = JSON.parse(mergeRes.stdout)
        expect(mergeEnv.data.commercial_viability.commercial_verdict).toBe('merge_into_existing')
        expect(mergeEnv.data.commercial_viability.merge_recommendation).toBe('MERGE_INTO:dtcshield')
        expect(mergeEnv.data.recommendation).toBe('caution_conflict')
        expect(mergeEnv.data.next_init_command).toContain('MERGE_INTO:dtcshield')
        expect(mergeEnv.data.next_init_command).not.toContain('--domain')

        // 2. Single brief with free competitor spy -> COMPETITOR_FREE_UTILITY_THREAT downgrades verdict & recommendation to watch
        const spyBriefRes = await runCli([
          'discover',
          'brief',
          '--seed',
          'invoice reconciliation helper',
          '--site-type',
          'tool',
          '--competitor',
          'https://free-rival.example',
          '--json',
        ])
        expect(spyBriefRes.exitCode).toBe(EXIT_CODES.OK)
        const spyBriefEnv = JSON.parse(spyBriefRes.stdout)
        expect(spyBriefEnv.data.competitor_spy.monetization_tier).toBe('free_lead_magnet')
        expect(spyBriefEnv.data.competitor_spy.free_utility_threat).toBe(true)
        expect(spyBriefEnv.data.commercial_viability.commercial_verdict).toBe('watch')
        expect(spyBriefEnv.data.recommendation).toBe('watch')
        expect(
          (spyBriefEnv.data.commercial_viability.kill_gate_failures as Array<{ code: string }>).map(
            (f) => f.code,
          ),
        ).toContain('COMPETITOR_FREE_UTILITY_THREAT')

        // 3. Batch --seeds: clean 'go' (invoice reconciliation helper) ranks #1 ahead of higher-scoring MERGE_INTO and no_go,
        // and preserves kill_gate_failures + free_incumbent_killers on each ranked[] entry
        const batchRes = await runCli([
          'discover',
          'brief',
          '--seeds',
          'nutrition facts label generator,schema markup generator,invoice reconciliation helper',
          '--site-type',
          'ai_tool',
          '--json',
        ])
        expect(batchRes.exitCode).toBe(EXIT_CODES.OK)
        const batchEnv = JSON.parse(batchRes.stdout)
        const ranked = batchEnv.data.ranked as Array<{
          rank: number
          seed: string
          opportunity_score: number
          recommendation: string
          commercial_verdict: string
          kill_gate_failures: Array<{ code: string; severity: string }>
          free_incumbent_killers: { top5_free_killer_count: number; high_free_substitution_risk: boolean }
        }>
        expect(ranked).toHaveLength(3)
        expect(ranked[0]).toMatchObject({
          rank: 1,
          seed: 'invoice reconciliation helper',
          commercial_verdict: 'go',
          recommendation: 'go_verify_openseo',
          kill_gate_failures: [],
        })
        expect(ranked[0]?.free_incumbent_killers.top5_free_killer_count).toBe(0)

        expect(ranked[1]).toMatchObject({
          rank: 2,
          seed: 'nutrition facts label generator',
          commercial_verdict: 'merge_into_existing',
          recommendation: 'caution_conflict',
        })
        expect(ranked[1]?.opportunity_score).toBeGreaterThanOrEqual(ranked[0]!.opportunity_score)
        expect(ranked[1]?.kill_gate_failures.map((f) => f.code)).toContain('MERGE_BEFORE_MINT')

        expect(ranked[2]).toMatchObject({
          rank: 3,
          seed: 'schema markup generator',
          commercial_verdict: 'no_go',
          recommendation: 'watch',
        })
        expect(ranked[2]?.kill_gate_failures.map((f) => f.code)).toEqual(
          expect.arrayContaining(['FREE_INCUMBENT_KILLER', 'LOW_FREQUENCY_SUBSCRIPTION_MISMATCH']),
        )
        expect(ranked[2]?.free_incumbent_killers.top5_free_killer_count).toBe(3)
        expect(ranked[2]?.free_incumbent_killers.high_free_substitution_risk).toBe(true)
      })
    })
  })
})
