import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  checkPortfolioCollisions,
  checkTrademarks,
  collectExistingPortfolioSlugs,
  computeOpportunityScoreBreakdown,
  computeSeoEconomicsAdjustment,
  detectSerpCompetitorSoftConflicts,
  evaluateCommercialKillGates,
  evaluateProductDemandDecision,
  fetchPortfolioRemoteSnapshot,
  inferUsageFrequencyHint,
  type FetchLike,
} from '../services/discover/index.js'

const CONSOLE_URL = 'https://console.hardening.test'
const CONSOLE_TOKEN = 'tok_hardening_test_123'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const ENV_KEYS = [
  'HOME',
  'AISAAS_HOME_DIR',
  'AISAAS_ENV',
  'AISAAS_CONSOLE_ENV',
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_URL',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_DASHBOARD_URL',
  'AISAAS_DASHBOARD_TOKEN',
  'DASHBOARD_URL',
  'DASHBOARD_PROD_URL',
  'DASHBOARD_SANDBOX_URL',
  'DASHBOARD_API_TOKEN',
  'AISAAS_API_TOKEN',
  'AISAAS_TOKEN',
] as const

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const prev: Record<string, string | undefined> = {}
  for (const k of ENV_KEYS) {
    prev[k] = process.env[k]
    delete process.env[k]
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const k of ENV_KEYS) {
      if (prev[k] === undefined) delete process.env[k]
      else process.env[k] = prev[k]
    }
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Hardening: portfolio.ts (trademarks, snapshot fast-path, soft/hard collisions)', () => {
  it('detects trademarks beyond 32 chars, catches compact/spaced variants, and respects negative exclusions & word boundaries', () => {
    // >32-char bypass regression
    expect(checkTrademarks('free online daily puzzle strategy helper for wordle').map((h) => h.term)).toContain(
      'wordle',
    )
    expect(checkTrademarks('daily accountability tracker challenge 75 hard').map((h) => h.term)).toContain(
      '75-hard',
    )

    // Spaced & compact variants
    expect(checkTrademarks('gta 6 map tracker').map((h) => h.term)).toContain('gta6')
    expect(checkTrademarks('75hard habit tracker').map((h) => h.term)).toContain('75-hard')
    expect(checkTrademarks('phase10 score sheet').map((h) => h.term)).toContain('phase-10')
    expect(checkTrademarks('wordlesolver daily').map((h) => h.term)).toContain('wordle')
    expect(checkTrademarks('robloxstudio script helper').map((h) => h.term)).toContain('roblox')

    // Word-boundary protection against substring false positives
    expect(checkTrademarks('phase-100 electrical calculator')).toEqual([])
    expect(checkTrademarks('75-hardware inventory kit')).toEqual([])
    expect(checkTrademarks('unofficial api documentation builder')).toEqual([])
    expect(checkTrademarks('jeopardize risk monitor')).toEqual([])

    // Negative exclusions for generic terms
    expect(checkTrademarks('arduino uno pinout calculator')).toEqual([])
    expect(checkTrademarks('double jeopardy legal study guide')).toEqual([])
    expect(checkTrademarks('antitrust monopoly economics simulator')).toEqual([])
  })

  it('prefers /v1/control/opportunities/portfolio-snapshot fast-path, respects sandbox env, and falls back cleanly on 404', async () => {
    const fakeHome = makeTempDir('aisaas-snap-fast-')
    const requestedUrls: string[] = []

    const fastFetch: FetchLike = async (input) => {
      const u = String(input)
      requestedUrls.push(u)
      if (u.includes('/v1/control/opportunities/portfolio-snapshot?env=sandbox')) {
        return new Response(
          JSON.stringify({
            projects: [{ project_id: 'site-a', name: 'Site A', domain: 'sitea.com' }],
            wiki_site_pages: [
              {
                slug: 'site/site-a',
                page_type: 'site',
                title: 'Site A',
                summary: 'Supplement facts compliance',
                markdown: '`supplement facts label maker`',
              },
            ],
            graphs_by_project: {
              'site-a': [{ kind: 'page', route: '/tools/supplement-facts-label' }],
            },
            seo_by_project: {
              'site-a': {
                queries: ['supplement facts label'],
                competitors: [{ site: 'site-a', domain: 'recipal.com', name: 'ReciPal' }],
              },
            },
            zero_revenue_prod_sites_count: 4,
          }),
          { status: 200 },
        )
      }
      return new Response('Not Found', { status: 404 })
    }

    await withEnv(
      {
        HOME: fakeHome,
        AISAAS_CONSOLE_URL: CONSOLE_URL,
        AISAAS_CONSOLE_TOKEN: CONSOLE_TOKEN,
      },
      async () => {
        const snap = await fetchPortfolioRemoteSnapshot(fastFetch, { consoleEnv: 'sandbox' })
        expect(snap.portfolioChecked).toBe(true)
        expect(snap.portfolioUnverified).toBe(false)
        expect(snap.projects).toHaveLength(1)
        expect(snap.zeroRevenueProdSitesCount).toBe(4)
        expect(requestedUrls).toHaveLength(1)
        expect(requestedUrls[0]).toContain('/v1/control/opportunities/portfolio-snapshot?env=sandbox')
      },
    )

    // Fallback when snapshot endpoint returns 404 + cursor->offset pagination continuation
    const fallbackUrls: string[] = []
    const fallbackFetch: FetchLike = async (input) => {
      const u = String(input)
      fallbackUrls.push(u)
      if (u.includes('/portfolio-snapshot')) {
        return new Response('Not Found', { status: 404 })
      }
      if (u.endsWith('/v1/control/projects')) {
        return new Response(
          JSON.stringify({ projects: [{ project_id: 'site-b', name: 'Site B', domain: 'siteb.com' }] }),
          { status: 200 },
        )
      }
      if (u.includes('/wiki/pages')) {
        if (!u.includes('cursor=') && !u.includes('offset=')) {
          return new Response(
            JSON.stringify({
              pages: [{ slug: 'site/p1', page_type: 'site', title: 'P1' }],
              next_cursor: 'c2',
              has_more: true,
              total: 3,
            }),
            { status: 200 },
          )
        }
        if (u.includes('cursor=c2')) {
          return new Response(
            JSON.stringify({
              pages: [{ slug: 'site/p2', page_type: 'site', title: 'P2' }],
              has_more: true,
              total: 3,
            }),
            { status: 200 },
          )
        }
        if (u.includes('offset=2')) {
          return new Response(
            JSON.stringify({
              pages: [{ slug: 'site/p3', page_type: 'site', title: 'P3' }],
              has_more: false,
              total: 3,
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ pages: [] }), { status: 200 })
      }
      if (u.includes('/graphs/latest')) {
        return new Response(JSON.stringify({ nodes: [] }), { status: 200 })
      }
      if (u.includes('/seo')) {
        return new Response(JSON.stringify({ top_queries: [] }), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }

    await withEnv(
      {
        HOME: fakeHome,
        AISAAS_CONSOLE_URL: CONSOLE_URL,
        AISAAS_CONSOLE_TOKEN: CONSOLE_TOKEN,
      },
      async () => {
        const snap = await fetchPortfolioRemoteSnapshot(fallbackFetch)
        expect(snap.portfolioChecked).toBe(true)
        expect(snap.portfolioUnverified).toBe(false)
        expect(snap.wikiSitePages.map((p) => p.slug)).toEqual(['site/p1', 'site/p2', 'site/p3'])
        expect(fallbackUrls.some((u) => u.includes('offset=2'))).toBe(true)
      },
    )
  })

  it('marks portfolioUnverified=true when unauthenticated or when all subrequests fail for existing projects', async () => {
    const fakeHome = makeTempDir('aisaas-unauth-')
    await withEnv({ HOME: fakeHome }, async () => {
      const unauth = await fetchPortfolioRemoteSnapshot()
      expect(unauth.portfolioChecked).toBe(false)
      expect(unauth.portfolioUnverified).toBe(true)
      expect(unauth.error).toBe('not_authenticated')
    })

    const subFailFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u.includes('/portfolio-snapshot')) return new Response('Not Found', { status: 404 })
      if (u.endsWith('/v1/control/projects')) {
        return new Response(
          JSON.stringify({ projects: [{ project_id: 'alpha', name: 'Alpha', domain: 'alpha.com' }] }),
          { status: 200 },
        )
      }
      throw new Error('upstream timeout')
    }

    await withEnv(
      {
        HOME: fakeHome,
        AISAAS_CONSOLE_URL: CONSOLE_URL,
        AISAAS_CONSOLE_TOKEN: CONSOLE_TOKEN,
      },
      async () => {
        const snap = await fetchPortfolioRemoteSnapshot(subFailFetch)
        expect(snap.portfolioChecked).toBe(true)
        expect(snap.portfolioUnverified).toBe(true)
        expect(snap.error).toContain('subrequests_failed')

        const col = await checkPortfolioCollisions('some new tool', subFailFetch, { remoteSnapshot: snap })
        expect(col.portfolio_unverified).toBe(true)
        expect(col.error).toContain('subrequests_failed')
      },
    )
  })

  it('fixes soft/hard conflict precision: backtick tech words, registrable domain root, generic SERP giants, /tools/ route stripping, and symmetric local slugs', async () => {
    const snapshot = {
      projects: [
        { project_id: 'site-x', name: 'Site X', domain: 'sitex.com' },
        { project_id: 'legal-x', name: 'Legal Ops', domain: 'legalops.com' },
      ],
      wikiSitePages: [
        {
          slug: 'site/site-x',
          page_type: 'site',
          title: 'Site X',
          summary: 'API diagnostics helper',
          markdown: 'Uses `schema` and `webhook` plus `invoice approval workflow` for teams.',
        },
      ],
      graphsByProject: {
        'site-x': [
          { kind: 'page', route: '/tools/hitori-solver' },
          { kind: 'page', route: '/games/akari-puzzle' },
        ],
        'legal-x': [{ kind: 'page', route: '/tools/contract-clause-audit' }],
      },
      seoByProject: {
        'site-x': {
          queries: [],
          competitors: [
            { site: 'site-x', domain: 'tools.ahrefs.com', name: 'Ahrefs Tools' },
            { site: 'site-x', domain: 'scale.com', name: 'Scale' },
            { site: 'site-x', domain: 'chart.io', name: 'Chart' },
          ],
        },
      },
      portfolioChecked: true,
      portfolioUnverified: false,
    }

    // Single backtick tech terms (`schema`, `webhook`) must NOT trigger 85-pt competitor_overlap
    const webhookRes = await checkPortfolioCollisions('webhook relay debugger', fetch, {
      remoteSnapshot: snapshot,
    })
    expect(webhookRes.soft_conflicts).toEqual([])

    // Multi-word backtick phrase sharing 1 strong token produces soft wiki_summary (55..68), NOT 85-pt blocker
    const workflowRes = await checkPortfolioCollisions('invoice reconciliation helper', fetch, {
      remoteSnapshot: snapshot,
    })
    const summaryHit = workflowRes.soft_conflicts.find((c) => c.match_type === 'wiki_summary')
    expect(summaryHit).toBeDefined()
    expect(summaryHit!.overlap_score).toBeGreaterThanOrEqual(55)
    expect(summaryHit!.overlap_score).toBeLessThanOrEqual(68)

    // tools.ahrefs.com extracts registrable root 'ahrefs' (not 'tools'), and word-boundary matching does NOT false-hit upscale/flowchart
    const upscaleRes = await checkPortfolioCollisions('image upscale flowchart builder', fetch, {
      remoteSnapshot: snapshot,
    })
    expect(upscaleRes.soft_conflicts).toEqual([])

    const ahrefsRes = await checkPortfolioCollisions('ahrefs backlink alternative', fetch, {
      remoteSnapshot: snapshot,
    })
    expect(
      ahrefsRes.soft_conflicts.some(
        (c) => c.source === 'tracked_competitor' && c.matched_terms.includes('tools.ahrefs.com'),
      ),
    ).toBe(true)

    // /tools/ and /games/ prefixes stripped so exact route matches hit cleanly
    const hitoriRoute = await checkPortfolioCollisions('hitori solver', fetch, { remoteSnapshot: snapshot })
    expect(hitoriRoute.conflicts).toContain('site-x:/tools/hitori-solver')

    // contract/clause/audit/risk no longer stopwords -> catches genuine multi-word legal route overlap
    const legalRoute = await checkPortfolioCollisions('contract clause audit tool', fetch, {
      remoteSnapshot: snapshot,
    })
    expect(legalRoute.conflicts).toContain('legal-x:/tools/contract-clause-audit')

    // detectSerpCompetitorSoftConflicts skips expanded generic giant domains (including subdomains)
    const serpSoft = detectSerpCompetitorSoftConflicts(
      [
        { domain: 'tools.ahrefs.com' },
        { domain: 'adobe.com' },
        { domain: 'hubspot.com' },
        { domain: 'cloudflare.com' },
        { domain: 'stripe.com' },
        { domain: 'notion.so' },
        { domain: 'figma.com' },
        { domain: 'vercel.com' },
        { domain: 'semrush.com' },
        { domain: 'w3.org' },
        { domain: 'niche-rival.io' },
      ],
      [
        { site: 's1', domain: 'ahrefs.com', name: 'Ahrefs' },
        { site: 's1', domain: 'adobe.com', name: 'Adobe' },
        { site: 's1', domain: 'stripe.com', name: 'Stripe' },
        { site: 's1', domain: 'niche-rival.io', name: 'Niche Rival' },
      ],
    )
    expect(serpSoft).toHaveLength(1)
    expect(serpSoft[0]?.matched_terms).toEqual(['niche-rival.io'])

    // Bidirectional local slug symmetry: hitori.astro matches both 'hitori' and 'hitori-solver'
    const repo = makeTempDir('aisaas-sym-slugs-')
    mkdirSync(join(repo, 'src', 'pages', 'games'), { recursive: true })
    writeFileSync(join(repo, 'src', 'pages', 'games', 'hitori.astro'), '<main>Hitori</main>')
    const slugs = collectExistingPortfolioSlugs(repo)
    expect(slugs.has('hitori')).toBe(true)
    expect(slugs.has('hitori-solver')).toBe(true)
  })
})

describe('Hardening: scoring.ts (priority, next_action, frequency, kill-gates, WIP freeze)', () => {
  it('enforces Priority 1 trademark stop ahead of conflict, cleans mergeTarget, and emits accurate next_action commands', () => {
    const cvWithMerge = evaluateCommercialKillGates({
      seed: 'wordle helper',
      siteType: 'tool',
      trademarkClean: false,
      serpResults: [],
      portfolioConflicts: ['chaos (chaoschemy.com)'],
      softConflicts: [
        {
          site: 'chaos',
          source: 'wiki_site',
          match_type: 'semantic_keyword',
          matched_terms: ['wordle'],
          shared_tokens: ['wordle'],
          overlap_score: 0.9,
          source_ref: 'wiki:site/chaos',
          reason: 'overlap',
        },
      ],
    })

    const tmDecision = evaluateProductDemandDecision({
      seed: 'wordle helper',
      siteType: 'tool',
      recommendedSlug: 'wordle-helper',
      templateName: 'tool-first',
      bestDomain: null,
      opportunityScore: 0,
      recommendation: 'blocked_trademark',
      commercialViability: cvWithMerge,
      trademarkClean: false,
      portfolioConflicts: ['chaos:/tools/wordle-helper'],
      serpDegraded: false,
      serpWeaknessScore: 80,
      suggestionsCount: 10,
      painSignals: [],
      availableDomainsCount: 3,
    })
    expect(tmDecision.opportunity_verdict).toBe('stop')
    expect(tmDecision.envelope_verdict).toBe('failed')
    expect(tmDecision.next_action.kind).toBe('stop')
    expect(tmDecision.next_action.merge_target).toBeNull()

    // Clean mergeTarget stripping " (domain)" and ":/route"
    const cleanMergeCv = evaluateCommercialKillGates({
      seed: 'tiktok transcript tool',
      siteType: 'tool',
      serpResults: [{ position: 1, domain: 'reddit.com' }],
      portfolioConflicts: ['anglecue:/tiktok-transcript-extractor'],
      availableDomainsCount: 3,
      opportunityScore: 60,
    })
    const routeMergeDecision = evaluateProductDemandDecision({
      seed: 'tiktok transcript tool',
      siteType: 'tool',
      recommendedSlug: 'tiktok-transcript-tool',
      templateName: 'tool-first',
      bestDomain: 'tiktoktrans.com',
      opportunityScore: 60,
      recommendation: 'caution_conflict',
      commercialViability: cleanMergeCv,
      trademarkClean: true,
      portfolioConflicts: ['anglecue:/tiktok-transcript-extractor'],
      serpDegraded: false,
      serpWeaknessScore: 70,
      suggestionsCount: 8,
      painSignals: [{ title: 'need transcript tool', signal_kind: 'user_pain' }],
      availableDomainsCount: 3,
    })
    expect(routeMergeDecision.opportunity_verdict).toBe('merge_into_existing')
    expect(routeMergeDecision.next_action.merge_target).toBe('anglecue')

    const domainMergeDecision = evaluateProductDemandDecision({
      ...{
        seed: 'dtcshield helper',
        siteType: 'tool',
        recommendedSlug: 'dtcshield-helper',
        templateName: 'tool-first' as const,
        bestDomain: 'dtcshieldkit.com',
        opportunityScore: 60,
        recommendation: 'caution_conflict' as const,
        commercialViability: cleanMergeCv,
        trademarkClean: true,
        portfolioConflicts: ['dtcshield (dtcshield.com)'],
        serpDegraded: false,
        serpWeaknessScore: 70,
        suggestionsCount: 8,
        painSignals: [],
        availableDomainsCount: 3,
      },
    })
    expect(domainMergeDecision.next_action.merge_target).toBe('dtcshield')

    // validate_first next_action.command MUST NOT contain --dry-run
    const cleanGoCv = evaluateCommercialKillGates({
      seed: 'batch invoice matcher',
      siteType: 'tool',
      serpResults: [{ position: 1, domain: 'reddit.com' }],
      serpWeaknessScore: 80,
      suggestionsCount: 12,
      availableDomainsCount: 3,
      opportunityScore: 75,
    })
    const validateFirst = evaluateProductDemandDecision({
      seed: 'batch invoice matcher',
      siteType: 'tool',
      recommendedSlug: 'batch-invoice-matcher',
      templateName: 'tool-first',
      bestDomain: 'invoicematcher.com',
      opportunityScore: 75,
      recommendation: 'go_verify_openseo',
      commercialViability: cleanGoCv,
      trademarkClean: true,
      portfolioConflicts: [],
      serpDegraded: false,
      serpWeaknessScore: 80,
      suggestionsCount: 12,
      painSignals: [{ title: 'batch invoice matcher needed', signal_kind: 'user_pain' }],
      availableDomainsCount: 3,
    })
    expect(validateFirst.opportunity_verdict).toBe('validate_first')
    expect(validateFirst.next_action.command).toBe(
      'aisaaskit discover keywords --queries "batch invoice matcher" --json',
    )
    expect(validateFirst.next_action.command).not.toContain('--dry-run')

    // Incomplete research dynamic commands: portfolio_collision_check only -> whoami; painDegraded -> missing pain_mining_signals
    const portfolioIncomplete = evaluateProductDemandDecision({
      seed: 'batch invoice matcher',
      siteType: 'tool',
      recommendedSlug: 'batch-invoice-matcher',
      templateName: 'tool-first',
      bestDomain: 'invoicematcher.com',
      opportunityScore: 75,
      recommendation: 'watch',
      commercialViability: { ...cleanGoCv, commercial_verdict: 'watch' },
      trademarkClean: true,
      portfolioConflicts: [],
      portfolioUnverified: true,
      serpDegraded: false,
      serpWeaknessScore: 80,
      suggestionsCount: 12,
      painSignals: [{ title: 'batch invoice matcher', signal_kind: 'user_pain' }],
      keywordMetrics: { search_volume: 1500, keyword_difficulty: 15, cpc_usd: 3 },
      availableDomainsCount: 3,
    })
    expect(portfolioIncomplete.research_status).toBe('incomplete')
    expect(portfolioIncomplete.next_action.command).toBe(
      'aisaaskit whoami --env production --remote --json',
    )

    const painIncomplete = evaluateProductDemandDecision({
      seed: 'batch invoice matcher',
      siteType: 'tool',
      recommendedSlug: 'batch-invoice-matcher',
      templateName: 'tool-first',
      bestDomain: 'invoicematcher.com',
      opportunityScore: 65,
      recommendation: 'watch',
      commercialViability: { ...cleanGoCv, commercial_verdict: 'watch' },
      trademarkClean: true,
      portfolioConflicts: [],
      serpDegraded: false,
      serpWeaknessScore: 80,
      suggestionsCount: 12,
      painSignals: [],
      painDegraded: true,
      painDegradedSources: ['hackernews: degraded', 'github: degraded', 'reddit: degraded'],
      keywordMetrics: { search_volume: 1500, keyword_difficulty: 15, cpc_usd: 3 },
      availableDomainsCount: 3,
    })
    expect(painIncomplete.missing_evidence).toContain('pain_mining_signals')
    expect(painIncomplete.next_action.command).toBe(
      'aisaaskit discover pain --query "batch invoice matcher" --json',
    )
  })

  it('calibrates inferUsageFrequencyHint (hyphen/space normalization + strict majority vote)', () => {
    expect(inferUsageFrequencyHint('llms txt generator')).toBe('once_per_year')
    expect(inferUsageFrequencyHint('return-policy-generator')).toBe('once_per_year')
    expect(inferUsageFrequencyHint('robots txt generator')).toBe('once_per_year')
    expect(inferUsageFrequencyHint('resume builder')).toBe('once_per_year')
    expect(inferUsageFrequencyHint('mortgage calculator')).toBe('once_per_year')
    expect(inferUsageFrequencyHint('qr code generator')).toBe('once_per_year')
    expect(inferUsageFrequencyHint('password generator')).toBe('once_per_year')
    expect(inferUsageFrequencyHint('uuid generator')).toBe('once_per_year')
    expect(inferUsageFrequencyHint('terms of use generator')).toBe('once_per_year')

    // Strict majority vote: 2 once_per_year beats 1 stray recurring mention
    expect(
      inferUsageFrequencyHint('site setup helper', [
        { title: 'Free privacy policy generator for new store' },
        { title: 'Return policy template for Shopify' },
        { title: 'Daily bulk workflow sync tips' },
      ]),
    ).toBe('once_per_year')

    // Single recurring mention without >=2 majority stays unknown
    expect(
      inferUsageFrequencyHint('obscure helper', [
        { title: 'Daily check for something' },
        { title: 'General discussion thread' },
      ]),
    ).toBe('unknown')
  })

  it('hardens score breakdown (NaN, kd<0, high-CPC+free-killer, supply_repo=0) and kill gates (2-tier soft conflict, independent CPC trap, vol=0, WIP freeze, portfolioUnverified)', () => {
    // NaN / negative kd protection + high CPC with free killer gets no +6 bonus
    expect(
      computeSeoEconomicsAdjustment({ keyword_difficulty: -5, search_volume: 1000, cpc_usd: 20 }, { freeKillerCount: 1 }),
    ).toBe(5)
    expect(
      computeSeoEconomicsAdjustment({ keyword_difficulty: -5, search_volume: 1000, cpc_usd: 20 }, { freeKillerCount: 0 }),
    ).toBe(11)

    const bd = computeOpportunityScoreBreakdown({
      trademarkClean: true,
      portfolioConflictsCount: 0,
      hasStrongSoftConflict: true,
      serpWeaknessScore: Number.NaN,
      painSignals: [
        { score: 500, comments: 100, signal_kind: 'supply_repo' },
        { score: 200, comments: 50, signal_kind: 'supply_repo' },
      ],
      suggestionsCount: Number.NaN,
      availableDomainsCount: 2,
      checkedDomainsCount: 4,
    })
    expect(Number.isFinite(bd.total)).toBe(true)
    expect(bd.pain_count_score).toBe(0)
    expect(bd.pain_engagement_score).toBe(0)
    expect(bd.pain_raw_score).toBe(0)
    expect(bd.pain_supply_repo_count).toBe(2)
    expect(bd.soft_conflict_penalty).toBe(8)

    // Two-tier soft conflict: 0.60 semantic_keyword -> warning (watch), NOT blocker
    const modSoft = evaluateCommercialKillGates({
      seed: 'invoice helper',
      siteType: 'tool',
      serpResults: [{ position: 1, domain: 'indie.io' }],
      softConflicts: [
        {
          site: 'site-a',
          source: 'wiki_site',
          match_type: 'wiki_summary',
          matched_terms: ['invoice helper'],
          shared_tokens: ['invoice'],
          overlap_score: 0.6,
          source_ref: 'wiki:site/site-a',
          reason: 'moderate overlap',
        },
      ],
      availableDomainsCount: 3,
      opportunityScore: 70,
    })
    expect(modSoft.commercial_verdict).toBe('watch')
    expect(modSoft.kill_gate_failures.find((f) => f.code === 'MERGE_BEFORE_MINT')?.severity).toBe('warning')

    // Independent HIGH_CPC_LEADGEN_TRAP with only 1 free killer (high_free_substitution_risk === false)
    const cpcTrap = evaluateCommercialKillGates({
      seed: 'batch invoice reconciliation',
      siteType: 'tool',
      serpResults: [
        { position: 1, domain: 'hubspot.com' },
        { position: 2, domain: 'indieinvoice.io' },
      ],
      keywordMetrics: { search_volume: 1200, keyword_difficulty: 20, cpc_usd: 18 },
      availableDomainsCount: 3,
      opportunityScore: 70,
    })
    expect(cpcTrap.free_incumbent_killers.high_free_substitution_risk).toBe(false)
    expect(cpcTrap.cpc_trap_warning).toBe(true)
    expect(cpcTrap.kill_gate_failures.some((f) => f.code === 'HIGH_CPC_LEADGEN_TRAP')).toBe(true)

    // search_volume === 0 always triggers at least warning even with 5 user_pain signals
    const zeroVol = evaluateCommercialKillGates({
      seed: 'batch invoice reconciliation',
      siteType: 'tool',
      serpResults: [{ position: 1, domain: 'indieinvoice.io' }],
      keywordMetrics: { search_volume: 0, keyword_difficulty: 10, cpc_usd: 2 },
      painSignals: Array.from({ length: 5 }, (_, i) => ({
        title: `invoice pain ${i}`,
        signal_kind: 'user_pain' as const,
      })),
      availableDomainsCount: 3,
      opportunityScore: 70,
    })
    expect(zeroVol.kill_gate_failures.find((f) => f.code === 'TINY_SEARCH_DEMAND')?.severity).toBe('warning')
    expect(zeroVol.commercial_verdict).toBe('watch')

    // PORTFOLIO_WIP_FREEZE blocks standalone go, but allows MERGE_BEFORE_MINT to merge_into_existing
    const wipBlocked = evaluateCommercialKillGates({
      seed: 'batch invoice reconciliation',
      siteType: 'tool',
      serpResults: [{ position: 1, domain: 'indieinvoice.io' }],
      zeroRevenueProdSitesCount: 3,
      availableDomainsCount: 3,
      opportunityScore: 80,
    })
    expect(wipBlocked.commercial_verdict).toBe('no_go')
    expect(wipBlocked.kill_gate_failures.find((f) => f.code === 'PORTFOLIO_WIP_FREEZE')?.severity).toBe('blocker')

    const wipWithMerge = evaluateCommercialKillGates({
      seed: 'batch invoice reconciliation',
      siteType: 'tool',
      serpResults: [{ position: 1, domain: 'indieinvoice.io' }],
      zeroRevenueProdSitesCount: 4,
      softConflicts: [
        {
          site: 'existing-fin',
          source: 'wiki_site',
          match_type: 'semantic_keyword',
          matched_terms: ['invoice reconciliation'],
          shared_tokens: ['invoice', 'reconciliation'],
          overlap_score: 0.85,
          source_ref: 'wiki:site/existing-fin',
          reason: 'strong overlap',
        },
      ],
      availableDomainsCount: 3,
      opportunityScore: 80,
    })
    expect(wipWithMerge.commercial_verdict).toBe('merge_into_existing')

    // portfolioUnverified downgrades 'go' to 'watch'
    const unverified = evaluateCommercialKillGates({
      seed: 'batch invoice reconciliation',
      siteType: 'tool',
      serpResults: [{ position: 1, domain: 'indieinvoice.io' }],
      portfolioUnverified: true,
      availableDomainsCount: 3,
      opportunityScore: 80,
    })
    expect(unverified.commercial_verdict).toBe('watch')
  })
})

describe('Hardening: commands.ts (short-circuit, validation, spec parity, error mapping)', () => {
  it('short-circuits trademark hits in discover brief with ZERO network calls', async () => {
    const fakeHome = makeTempDir('aisaas-tm-short-')
    const fetchSpy = vi.fn(async () => new Response('should never be called', { status: 500 }))

    await withEnv({ HOME: fakeHome }, async () => {
      vi.stubGlobal('fetch', fetchSpy)
      const res = await runCli(['discover', 'brief', '--seed', 'wordlesolver daily', '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      expect(fetchSpy).not.toHaveBeenCalled()
      const env = JSON.parse(res.stdout)
      expect(env.data.opportunity_score).toBe(0)
      expect(env.data.recommendation).toBe('blocked_trademark')
      expect(env.data.opportunity_verdict).toBe('stop')
      expect(env.data.trademark_clean).toBe(false)
      expect(env.data.niche_evaluation.recommended).toEqual([])
    })
  })

  it('validates flags across pain/serp/keywords/brief, dedupes domain --names, maps spy batch errors, and records competitor/pain failures', async () => {
    const tmp = makeTempDir('aisaas-cmd-val-')
    const filePath = join(tmp, 'not-a-dir.txt')
    writeFileSync(filePath, 'hello')

    // Invalid numeric flags throw INVALID_FLAG_VALUE
    const badPainTimeout = await runCli(['discover', 'pain', '--query', 'test', '--timeout-ms', '0', '--json'])
    expect(badPainTimeout.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badPainTimeout.stdout).error.code).toBe('INVALID_FLAG_VALUE')

    const badSerpTtl = await runCli(['discover', 'serp', '--query', 'test', '--cache-ttl-hours', '-1', '--json'])
    expect(badSerpTtl.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badSerpTtl.stdout).error.code).toBe('INVALID_FLAG_VALUE')

    const badKwLoc = await runCli(['discover', 'keywords', '--queries', 'test', '--location', '0', '--json'])
    expect(badKwLoc.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badKwLoc.stdout).error.code).toBe('INVALID_FLAG_VALUE')

    // --file pointing to a directory is rejected
    const dirFile = await runCli(['discover', 'keywords', '--file', tmp, '--json'])
    expect(dirFile.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(dirFile.stdout).error.code).toBe('INVALID_FLAG_VALUE')

    // --exclude-dir pointing to a regular file is rejected
    const fileExclude = await runCli(['discover', 'brief', '--seed', 'invoice tool', '--exclude-dir', filePath, '--json'])
    expect(fileExclude.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(fileExclude.stdout).error.code).toBe('INVALID_FLAG_VALUE')

    // Spec parity: discover serp has --no-cache; discover brief has effects.local = 'write'
    const serpSchema = await runCli(['schema', 'discover', 'serp', '--json'])
    expect(JSON.parse(serpSchema.stdout).data.command.inputSchema.properties).toHaveProperty('no-cache')
    const briefSchema = await runCli(['schema', 'discover', 'brief', '--json'])
    expect(JSON.parse(briefSchema.stdout).data.command.effects).toEqual({ local: 'write', remote: 'read' })

    // discover domain dedupes --names case-insensitively
    let rdapCalls = 0
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes('rdap.')) {
        rdapCalls++
        return new Response('Not Found', { status: 404 })
      }
      return new Response('Not Found', { status: 404 })
    })
    const domRes = await runCli([
      'discover',
      'domain',
      '--names',
      'AlphaTool.com,alphatool.com,ALPHATOOL.COM,betatool.com',
      '--json',
    ])
    expect(domRes.exitCode).toBe(EXIT_CODES.OK)
    const domEnv = JSON.parse(domRes.stdout)
    expect(domEnv.data.total_checked).toBe(2)
    expect(rdapCalls).toBe(2)

    // discover spy batch all connection-refused (no timeout) maps to EXECUTION_FAILED, not TIMEOUT
    vi.stubGlobal('fetch', async () => {
      throw new Error('ECONNREFUSED')
    })
    const spyFail = await runCli([
      'discover',
      'spy',
      '--urls',
      'https://dead1.example,https://dead2.example',
      '--json',
    ])
    expect(spyFail.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)

    // discover brief captures --competitor error (not silently swallowed) and 3-source pain failure
    const fakeHome = makeTempDir('aisaas-brief-err-')
    await withEnv(
      {
        HOME: fakeHome,
        AISAAS_CONSOLE_URL: CONSOLE_URL,
        AISAAS_CONSOLE_TOKEN: CONSOLE_TOKEN,
      },
      async () => {
        vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
          const u = String(input)
          if (u.includes('broken-comp.example')) throw new Error('ECONNRESET')
          if (u.includes('/portfolio-snapshot')) {
            return new Response(
              JSON.stringify({ projects: [], wiki_site_pages: [], graphs_by_project: {}, seo_by_project: {} }),
              { status: 200 },
            )
          }
          if (u.includes('suggestqueries.google.com') || u.includes('duckduckgo.com/ac/')) {
            return new Response(JSON.stringify(['q', ['batch invoice matcher online']]), { status: 200 })
          }
          if (u.includes('hn.algolia.com') || u.includes('api.github.com') || u.includes('pullpush.io') || u.includes('reddit.com')) {
            return new Response('Upstream error', { status: 503 })
          }
          if (u.includes('rdap.')) return new Response('Not Found', { status: 404 })
          if (u.includes('lite.duckduckgo.com')) {
            return new Response(
              `<a class="result-link" href="https://www.reddit.com/r/accounting/1">batch invoice matcher reddit</a>`,
              { status: 200 },
            )
          }
          return new Response('Not Found', { status: 404 })
        })

        const briefRes = await runCli([
          'discover',
          'brief',
          '--seed',
          'batch invoice matcher',
          '--competitor',
          'https://broken-comp.example',
          '--json',
        ])
        expect(briefRes.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(briefRes.stdout)
        expect(env.data.warnings.some((w: string) => w.includes('broken-comp.example'))).toBe(true)
        expect(env.data.warnings.some((w: string) => /All pain mining sources failed/i.test(w))).toBe(true)
        expect(env.data.missing_evidence).toContain('competitor_pricing_inspection')
        expect(env.data.missing_evidence).toContain('pain_mining_signals')

        // Batch mode skips single --competitor with notice
        const batchRes = await runCli([
          'discover',
          'brief',
          '--seeds',
          'batch invoice matcher,csv cleaner tool',
          '--competitor',
          'https://broken-comp.example',
          '--json',
        ])
        expect(batchRes.exitCode).toBe(EXIT_CODES.OK)
        const batchEnv = JSON.parse(batchRes.stdout)
        expect(batchEnv.notices.some((n: string) => /Skipped --competitor/i.test(n))).toBe(true)
      },
    )
  })
})

describe('Hardening: wiki.ts (metadata, new flags, source merge_config, export resilience, index 500 vs 404)', () => {
  it('enforces read-only wiki.query metadata, mayIncurCost on eval mutations, and --yes confirmation on source.remove', async () => {
    const cwd = makeTempDir('aisaas-wiki-meta-')
    const querySpecRes = await runCli(['schema', 'discover wiki query', '--json'], { cwd })
    const querySpec = JSON.parse(querySpecRes.stdout).data.command
    expect(querySpec.effects).toEqual({ local: 'none', remote: 'read' })
    expect(querySpec.permissions).toEqual(['dashboard.read'])
    expect(querySpec.inputSchema.properties).toHaveProperty('types')
    expect(querySpec.inputSchema.properties).toHaveProperty('page-type')

    for (const cmd of ['eval run', 'eval review', 'eval optimize']) {
      const sRes = await runCli(['schema', `discover wiki ${cmd}`, '--json'], { cwd })
      expect(JSON.parse(sRes.stdout).data.command.mayIncurCost).toBe(true)
    }

    const removeSpecRes = await runCli(['schema', 'discover wiki source remove', '--json'], { cwd })
    const removeSpec = JSON.parse(removeSpecRes.stdout).data.command
    expect(removeSpec.confirmation).toBe('required')
    expect(removeSpec.inputSchema.properties).toHaveProperty('source-id')

    // Missing --yes is blocked with CONFIRMATION_REQUIRED
    const blockedRes = await runCli(
      [
        'discover',
        'wiki',
        'source',
        'remove',
        '--source-id',
        'src_1',
        '--env',
        'production',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(blockedRes.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(JSON.parse(blockedRes.stdout).error.code).toBe('CONFIRMATION_REQUIRED')
  })

  it('forwards newly declared flags without UNKNOWN_FLAG and preserves existing config on source add --id without config subflags', async () => {
    const cwd = makeTempDir('aisaas-wiki-flags-')
    const recorded: Array<{ url: string; method: string; body: unknown }> = []

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      recorded.push({ url, method, body })
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    // topic list --offset --archetype --status all
    const listRes = await runCli(
      [
        'discover',
        'wiki',
        'topic',
        'list',
        '--status',
        'all',
        '--archetype',
        'tool',
        '--offset',
        '20',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
    const listUrl = new URL(recorded[0]!.url)
    expect(listUrl.searchParams.get('status')).toBe('all')
    expect(listUrl.searchParams.get('archetype')).toBe('tool')
    expect(listUrl.searchParams.get('offset')).toBe('20')

    // topic promote --topic-id --force --bypass-wip-gate
    const promoteRes = await runCli(
      [
        'discover',
        'wiki',
        'topic',
        'promote',
        '--topic-id',
        'top_7',
        '--type',
        'idea',
        '--force',
        '--bypass-wip-gate',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(promoteRes.exitCode).toBe(EXIT_CODES.OK)
    expect(recorded[1]!.body).toEqual({
      ticket_type: 'idea',
      auto_dispatch: true,
      force: true,
      bypass_wip_gate: true,
    })

    // wiki write --expected-version omits duplicate content_md
    const writeRes = await runCli(
      [
        'discover',
        'wiki',
        'write',
        '--slug',
        'playbook/demo',
        '--title',
        'Demo',
        '--markdown',
        '# Hello',
        '--expected-version',
        '3',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(writeRes.exitCode).toBe(EXIT_CODES.OK)
    expect(recorded[2]!.body).toEqual({
      slug: 'playbook/demo',
      title: 'Demo',
      markdown: '# Hello',
      expected_version: 3,
    })
    expect((recorded[2]!.body as Record<string, unknown>).content_md).toBeUndefined()

    // wiki lint --fix --prune --govern
    const lintRes = await runCli(
      [
        'discover',
        'wiki',
        'lint',
        '--fix',
        '--prune',
        '--govern',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(lintRes.exitCode).toBe(EXIT_CODES.OK)
    expect(recorded[3]!.body).toEqual({ fix: true, prune: true, govern: true })

    // source add --id <existing> with no config flags sends merge_config: true (does NOT wipe config with {})
    const sourceUpdateRes = await runCli(
      [
        'discover',
        'wiki',
        'source',
        'add',
        '--id',
        'src_existing',
        '--type',
        'reddit',
        '--name',
        'Renamed Source',
        '--enabled',
        'true',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(sourceUpdateRes.exitCode).toBe(EXIT_CODES.OK)
    expect(recorded[4]!.body).toEqual({
      source_id: 'src_existing',
      source_type: 'reddit',
      name: 'Renamed Source',
      merge_config: true,
      enabled: true,
    })
    expect((recorded[4]!.body as Record<string, unknown>).config).toBeUndefined()
  })

  it('distinguishes HTTP 500 vs 404 on wiki index and handles single-page failures gracefully in wiki export', async () => {
    const cwd = makeTempDir('aisaas-wiki-resilience-')

    // 1. wiki index 500 error MUST NOT falsely claim "Wiki index.md not found yet"
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes('/wiki/page?slug=index')) {
        return new Response(JSON.stringify({ error: 'internal_db_error' }), { status: 500 })
      }
      if (u.includes('/wiki/pages')) {
        return new Response(
          JSON.stringify({ pages: [{ slug: 'domain/dev_ai_infra', page_type: 'domain' }] }),
          { status: 200 },
        )
      }
      return new Response('Not Found', { status: 404 })
    })

    const idx500 = await runCli(
      ['discover', 'wiki', 'index', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(idx500.exitCode).toBe(EXIT_CODES.OK)
    const idx500Env = JSON.parse(idx500.stdout)
    expect(idx500Env.data.index_error).toBeTruthy()
    expect(idx500Env.notices.some((n: string) => /not found yet/i.test(n))).toBe(false)
    expect(idx500Env.notices.some((n: string) => /Failed to load Wiki index\.md/i.test(n))).toBe(true)

    // 2. wiki index genuine 404 still gives compile guidance
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes('/wiki/page?slug=index')) {
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
      }
      if (u.includes('/wiki/pages')) {
        return new Response(JSON.stringify({ pages: [] }), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    })
    const idx404 = await runCli(
      ['discover', 'wiki', 'index', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(idx404.exitCode).toBe(EXIT_CODES.OK)
    const idx404Env = JSON.parse(idx404.stdout)
    expect(idx404Env.notices.some((n: string) => /not found yet/i.test(n))).toBe(true)

    // 3. wiki export partial fallback tolerance: 1 page 500s, others still export cleanly
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes('/wiki/pages')) {
        return new Response(
          JSON.stringify({
            pages: [
              { slug: 'index', markdown: '# Index\n' },
              { slug: 'domain/good' },
              { slug: 'domain/broken' },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes('slug=domain%2Fgood')) {
        return new Response(JSON.stringify({ page: { slug: 'domain/good', content_md: '# Good\n' } }), {
          status: 200,
        })
      }
      return new Response(JSON.stringify({ error: 'boom' }), { status: 500 })
    })

    const expRes = await runCli(
      [
        'discover',
        'wiki',
        'export',
        '--dir',
        'partial-export',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(expRes.exitCode).toBe(EXIT_CODES.OK)
    const expEnv = JSON.parse(expRes.stdout)
    expect(expEnv.data.written_files).toEqual(['domain/good.md', 'index.md'])
    expect(expEnv.data.failed_pages).toHaveLength(1)
    expect(expEnv.data.failed_pages[0].slug).toBe('domain/broken')
    expect(existsSync(join(cwd, 'partial-export', 'domain', 'good.md'))).toBe(true)
    expect(readFileSync(join(cwd, 'partial-export', 'domain', 'good.md'), 'utf8')).toBe('# Good\n')
    expect(expEnv.notices.some((n: string) => n.includes('domain/broken'))).toBe(true)
  })
})
