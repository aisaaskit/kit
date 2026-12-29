import { createServer, type RequestListener, type Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { formatHuman } from '../core/format.js'
import {
  buildExpansionQueries,
  buildExpansionTicketFingerprint,
  checkKeywordTrademarks,
  classifyCandidateAgainstSite,
  detectKeywordIntent,
  executeKeywordExpand,
  extractAutoSeeds,
  parseSitemapEntries,
  resolveDefaultModifiers,
  runCli,
  selectBalancedCandidates,
  type KeywordCandidate,
} from '../index.js'

const activeServers: Server[] = []

async function startTestServer(
  handler: RequestListener,
): Promise<{ server: Server; url: string }> {
  const server = createServer(handler)
  activeServers.push(server)
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server')
  return { server, url: `http://127.0.0.1:${addr.port}` }
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!
    await new Promise<void>((r) => srv.close(() => r()))
  }
})

describe('growth keyword-expand core algorithms', () => {
  it('auto-extracts seeds from Console GSC top_queries, OpenSEO zero_hit_prompts, and sitemap routes', () => {
    const sitemapEntries = parseSitemapEntries([
      'https://dtcshield.com/',
      'https://dtcshield.com/about',
      'https://dtcshield.com/privacy',
      'https://dtcshield.com/tools/supplement-facts-generator',
      'https://dtcshield.com/tools/fda-warning-letter-search',
      'https://dtcshield.com/guides/allergen-labeling-checklist',
    ])

    const seoPayload = {
      top_queries: [
        { query: '"convee"', impressions: 100, clicks: 0, position: 2 },
        { query: 'dtcshield', impressions: 90, clicks: 10, position: 1 },
        { query: '21 cfr 101.36', impressions: 42, clicks: 3, position: 12 },
        { query: 'supplement facts label', impressions: 25, clicks: 1, position: 18 },
        { query: 'structure function claims', impressions: 15, clicks: 0, position: 21 },
      ],
      openseo: {
        geo_intelligence: {
          zero_hit_prompts: [
            {
              topic: 'Meta Health & Wellness',
              text: 'How do I fix Meta Health and Wellness data source restriction on my Shopify supplement store?',
              observations: 6,
            },
            {
              topic: 'DTC Ad Compliance',
              text: 'Where can I search 2026 FDA warning letters for dietary supplement claims?',
              observations: 6,
            },
          ],
        },
      },
    }

    const seeds = extractAutoSeeds({
      seoPayload,
      sitemapEntries,
      domain: 'dtcshield.com',
      projectId: 'dtcshield',
      lang: 'en',
      maxSeeds: 6,
    })

    expect(seeds.length).toBe(6)
    expect(seeds.map((s) => s.seed)).not.toContain('convee')
    expect(seeds.map((s) => s.seed)).not.toContain('dtcshield')
    expect(seeds.filter((s) => s.source === 'gsc_top_query').length).toBe(3)
    expect(seeds.filter((s) => s.source === 'openseo_zero_hit_prompt').length).toBe(2)
    expect(seeds.filter((s) => s.source === 'sitemap_route').length).toBe(1)
    expect(seeds[0].seed).toBe('21 cfr 101.36')
  })

  it('classifies candidates into already_covered, expand_existing, and new_page to prevent cannibalization', () => {
    const sitemapEntries = parseSitemapEntries([
      'https://nametracingsheets.com/',
      'https://nametracingsheets.com/cursive-name-tracing',
      'https://nametracingsheets.com/preschool-name-tracing-worksheets',
      'https://nametracingsheets.com/es/hojas-trazar-nombres',
    ])

    const covered = classifyCandidateAgainstSite({
      keyword: 'cursive name tracing',
      sitemapEntries,
      lang: 'en',
    })
    expect(covered.classification).toBe('already_covered')
    expect(covered.matched_url).toBe('https://nametracingsheets.com/cursive-name-tracing')
    expect(covered.overlap_score).toBe(1)

    const expand = classifyCandidateAgainstSite({
      keyword: 'cursive name tracing pdf free printable',
      sitemapEntries,
      lang: 'en',
    })
    expect(expand.classification).toBe('expand_existing')
    expect(expand.matched_url).toBe('https://nametracingsheets.com/cursive-name-tracing')

    const newPage = classifyCandidateAgainstSite({
      keyword: 'kindergarten sight words worksheet generator',
      sitemapEntries,
      lang: 'en',
    })
    expect(newPage.classification).toBe('new_page')

    // Distinct Spanish keyword not matching existing /es/hojas-trazar-nombres
    const esNew = classifyCandidateAgainstSite({
      keyword: 'plantilla abecedario cursiva para imprimir',
      sitemapEntries,
      lang: 'es',
    })
    expect(esNew.classification).toBe('new_page')
  })

  it('flags registered trademarks (dry january, 75 hard) and detects multilingual modifiers & intents', () => {
    expect(checkKeywordTrademarks('dry january tracker printable').map((h) => h.term)).toContain(
      'dry-january',
    )
    expect(checkKeywordTrademarks('75 hard challenge contract pdf').map((h) => h.term)).toContain(
      '75-hard',
    )
    expect(checkKeywordTrademarks('no spend challenge printable')).toEqual([])

    const esMods = resolveDefaultModifiers('es')
    expect(esMods).toEqual(expect.arrayContaining(['gratis', 'para imprimir', 'online']))
    const ruMods = resolveDefaultModifiers('ru')
    expect(ruMods).toEqual(expect.arrayContaining(['бесплатно', 'онлайн', 'шаблон']))

    expect(detectKeywordIntent('supplement facts generator online')).toBe('tool')
    expect(detectKeywordIntent('21 cfr 101.36 template printable pdf')).toBe('template')
    expect(detectKeywordIntent('dtcshield vs recipal alternative')).toBe('comparison')
    expect(detectKeywordIntent('how to label dietary supplement allergens')).toBe('guide')

    const queries = buildExpansionQueries([{ seed: 'name tracing', source: 'flag' }], ['free', 'pdf'], true)
    expect(queries.length).toBe(1 + 2 + 26) // base + 2 modifiers + a..z
    expect(queries.some((q) => q.query === 'name tracing a')).toBe(true)
    expect(queries.some((q) => q.query === 'name tracing z')).toBe(true)
  })

  it('selectBalancedCandidates preserves per-seed round-robin floor, prefers higher scores on top-up, and never lets already_covered crowd out actionable candidates', () => {
    const mk = (
      seed: string,
      keyword: string,
      score: number,
      classification: KeywordCandidate['classification'] = 'new_page',
    ): KeywordCandidate => ({
      keyword,
      normalized: keyword,
      source_seed: seed,
      seed_source: 'flag',
      source_query: seed,
      provider: 'google',
      classification,
      intent: 'tool',
      matched_url: classification === 'already_covered' ? 'https://example.com/x' : null,
      overlap_score: classification === 'already_covered' ? 1 : 0,
      trademark_caution: false,
      trademark_hits: [],
      opportunity_score: score,
    })

    const seeds = [
      { seed: 'alpha', source: 'flag' as const },
      { seed: 'beta', source: 'flag' as const },
      { seed: 'zeta', source: 'flag' as const },
    ]

    // alpha has 10 high-score (95) candidates; beta & zeta have lower-score (60) candidates + already_covered
    const candidates: KeywordCandidate[] = [
      ...Array.from({ length: 10 }, (_, i) => mk('alpha', `a-kw-${i}`, 95)),
      ...Array.from({ length: 5 }, (_, i) => mk('beta', `b-kw-${i}`, 60)),
      ...Array.from({ length: 5 }, (_, i) => mk('zeta', `z-kw-${i}`, 60)),
      mk('beta', 'b-covered-1', 99, 'already_covered'),
    ]

    const picked = selectBalancedCandidates(candidates, seeds, 12)
    expect(picked).toHaveLength(12)
    // Phase 1 floor: min(3, floor(12/3)) = 3 per seed -> beta & zeta each get at least 3
    expect(picked.filter((c) => c.source_seed === 'beta')).toHaveLength(3)
    expect(picked.filter((c) => c.source_seed === 'zeta')).toHaveLength(3)
    // Phase 2 top-up: remaining 3 slots go to alpha's score-95 candidates (3 + 3 = 6)
    expect(picked.filter((c) => c.source_seed === 'alpha')).toHaveLength(6)
    // already_covered must not displace actionable candidates
    expect(picked.some((c) => c.classification === 'already_covered')).toBe(false)
  })
})

describe('growth keyword-expand end-to-end orchestration (--with-volume, --track, --dispatch, --dry-run)', () => {
  it('falls back to DuckDuckGo Suggest, respects budget cap, previews --dry-run, and runs live OpenSEO volume + Rank Tracker + deduped ticket dispatch', async () => {
    const mcpCalls: Array<{ tool: string; args: Record<string, unknown> }> = []
    const postedTickets: Array<Record<string, unknown>> = []

    const existingDuplicateSlug = '/free-allergen-checklist-generator'
    const existingFingerprint = buildExpansionTicketFingerprint(
      'dtcshield',
      'en',
      existingDuplicateSlug,
    )

    const consoleSrv = await startTestServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/v1/control/tickets') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            tickets: [
              {
                ticket_id: 'TK-EXISTING-1',
                status: 'ready',
                title: '[SEO Expand] Existing allergen ticket',
                description: `Already created with ${existingFingerprint}`,
                symptoms: ['keyword_expand', existingFingerprint],
              },
            ],
          }),
        )
        return
      }
      if (req.method === 'POST' && url.pathname === '/v1/control/tickets') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
          postedTickets.push(body)
          res.writeHead(201, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              ticket: {
                ticket_id: `TK-NEW-${postedTickets.length}`,
                status: body.status ?? 'ready',
                title: body.title,
              },
            }),
          )
        })
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
    })

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url

      // Force Google Suggest error so DuckDuckGo fallback is verified!
      if (urlStr.startsWith('https://suggestqueries.google.com/')) {
        return new Response('rate limited', { status: 429 })
      }
      if (urlStr.startsWith('https://duckduckgo.com/ac/')) {
        const q = new URL(urlStr).searchParams.get('q') ?? ''
        const suggestions =
          q.includes('allergen')
            ? [
                'free allergen checklist generator',
                'fda allergen label checker online',
                'dry january allergen guide',
              ]
            : [
                'supplement facts panel',
                'supplement facts panel template pdf',
                'fda warning letter vs ftc compliance',
                'cosmetic ingredient compliance checker',
              ]
        return new Response(JSON.stringify([q, suggestions]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (urlStr === 'https://openseo.test/mcp') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          params: { name: string; arguments: Record<string, unknown> }
        }
        const tool = body.params.name
        const args = body.params.arguments
        mcpCalls.push({ tool, args })

        if (tool === 'list_projects') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  projects: [{ id: 'os-proj-1', domain: 'dtcshield.com', locationCode: 2840, languageCode: 'en' }],
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (tool === 'get_keyword_metrics') {
          const kws = (args.keywords as string[]) ?? []
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  keywords: kws.map((kw, i) => ({
                    keyword: kw,
                    searchVolume: 800 - i * 50,
                    keywordDifficulty: 18 + i * 3,
                    cpc: 2.4,
                    searchIntent: 'commercial',
                  })),
                  meta: { creditsCharged: 12, creditsRemaining: 988 },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (tool === 'get_rank_tracker' && !args.trackerId) {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  configs: [
                    {
                      id: 'tracker-uuid-1',
                      domain: 'dtcshield.com',
                      scheduleInterval: 'weekly',
                      isActive: true,
                    },
                  ],
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (tool === 'get_rank_tracker' && args.trackerId) {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  results: {
                    rows: [
                      { keyword: 'fda allergen label checker online' },
                    ],
                  },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (tool === 'estimate_rank_tracker_cost') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  costUsd: 0.08,
                  costCredits: 80,
                  scheduledEstimate: {
                    scheduleInterval: 'weekly',
                    costUsd: 0.08,
                    costCredits: 80,
                  },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (tool === 'add_rank_tracking_keywords') {
          const kws = (args.keywords as string[]) ?? []
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  trackerId: args.trackerId,
                  requested: kws.length,
                  added: kws.length,
                  addedIds: kws.map((_, idx) => `kw-${idx}`),
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
      }
      // Pass local test Console server requests through real fetch
      return fetch(input, init)
    })

    const mockVault = vi.fn(async () => ({
      ok: true,
      source: 'credential_vault' as const,
      count: 1,
      credentials: {
        openseo_api_key: {
          cred_key: 'openseo_api_key',
          source: 'database' as const,
          status: 'active',
          payload: { value: 'test-vault-secret', base_url: 'https://openseo.test' },
          env_vars: { OPENSEO_API_KEY: 'test-vault-secret', OPENSEO_MCP_URL: 'https://openseo.test/mcp' },
        },
      },
      env_vars: { OPENSEO_API_KEY: 'test-vault-secret', OPENSEO_MCP_URL: 'https://openseo.test/mcp' },
    }))

    const baseInput = {
      projectId: 'dtcshield',
      domain: 'dtcshield.com',
      env: 'production' as const,
      seeds: ['supplement facts panel', 'allergen checklist'],
      modifiers: ['free', 'template'],
      sitemapUrls: [
        'https://dtcshield.com/',
        'https://dtcshield.com/tools/supplement-facts-panel',
      ],
      seoPayload: { top_queries: [] },
      withVolume: true,
      budgetCapUsd: 0.25,
      track: true,
      dispatch: true,
      maxTickets: 2,
      consoleConn: {
        baseUrl: consoleSrv.url,
        token: 'test-console-token',
        env: 'production' as const,
        allowInsecureHttp: true,
      },
    }

    // 1. Dry-run preview: ZERO paid writes, ZERO posted tickets!
    const dryRes = await executeKeywordExpand(
      { ...baseInput, dryRun: true },
      { fetchImpl: mockFetch as typeof fetch, resolveVaultImpl: mockVault },
    )
    expect(dryRes.schema_version).toBe(1)
    expect(dryRes.dry_run).toBe(true)
    expect(dryRes.autocomplete_stats.ddg_fallbacks).toBeGreaterThan(0)
    expect(dryRes.clusters.already_covered.map((x) => x.keyword)).toContain('supplement facts panel')
    expect(dryRes.clusters.expand_existing.some((x) => x.existing_url.includes('supplement-facts-panel'))).toBe(true)
    expect(dryRes.clusters.new_page.some((c) => c.trademark_caution)).toBe(true)
    expect(dryRes.volume_check.status).toBe('dry_run_preview')
    expect(dryRes.track_result.status).toBe('dry_run_preview')
    expect(dryRes.track_result.skipped_already_tracked).toContain('fda allergen label checker online')
    expect(dryRes.dispatch_result.status).toBe('dry_run_preview')
    expect(dryRes.dispatch_result.skipped_duplicate_count).toBeGreaterThanOrEqual(1)
    expect(dryRes.dispatch_result.skipped_trademark_count).toBeGreaterThanOrEqual(1)
    expect(dryRes.dispatch_result.planned_tickets.length).toBeLessThanOrEqual(2)
    expect(postedTickets.length).toBe(0)
    expect(mcpCalls.some((c) => c.tool === 'get_keyword_metrics' || c.tool === 'add_rank_tracking_keywords')).toBe(false)

    // 2. Budget cap exceeded protection
    const tightBudgetRes = await executeKeywordExpand(
      { ...baseInput, dryRun: false, budgetCapUsd: 0.005, track: false, dispatch: false },
      { fetchImpl: mockFetch as typeof fetch, resolveVaultImpl: mockVault },
    )
    expect(tightBudgetRes.volume_check.status).toBe('skipped_budget_exceeded')
    expect(tightBudgetRes.volume_check.checked_count).toBe(0)

    // 3. Live run: volume lookup + scheduled Rank Tracker sync + max-tickets capped & deduped dispatch
    mcpCalls.length = 0
    const liveRes = await executeKeywordExpand(
      { ...baseInput, dryRun: false },
      { fetchImpl: mockFetch as typeof fetch, resolveVaultImpl: mockVault },
    )
    expect(liveRes.volume_check.status).toBe('completed')
    expect(liveRes.volume_check.checked_count).toBeGreaterThan(0)
    expect(liveRes.volume_check.credits_charged).toBe(12)
    expect(liveRes.clusters.new_page.some((c) => typeof c.search_volume === 'number')).toBe(true)

    expect(liveRes.track_result.status).toBe('completed')
    expect(liveRes.track_result.added_count).toBeGreaterThan(0)
    expect(liveRes.track_result.skipped_already_tracked).toContain('fda allergen label checker online')
    const addCall = mcpCalls.find((c) => c.tool === 'add_rank_tracking_keywords')
    expect(addCall?.args.maxEstimatedScheduledCheckCredits).toBe(80)

    expect(liveRes.dispatch_result.status).toBe('completed')
    expect(liveRes.dispatch_result.created_count).toBeLessThanOrEqual(2)
    expect(liveRes.dispatch_result.created_count).toBeGreaterThan(0)
    expect(postedTickets.length).toBe(liveRes.dispatch_result.created_count)
    for (const tk of postedTickets) {
      expect(tk.status).toBe('ready')
      expect(tk.type).toBe('seo')
      expect(String(tk.title)).not.toContain('dry january')
      expect(String(tk.title)).not.toContain('free-allergen-checklist-generator')
    }

    // 4. Human terminal table rendering check
    const rendered = formatHuman({
      exitCode: EXIT_CODES.OK,
      envelope: {
        schema_version: 1,
        command_id: 'growth.keyword.expand',
        run_id: 'run-test',
        request_id: 'req-test',
        ok: true,
        status: 'completed',
        verdict: 'passed',
        data: liveRes,
        error: null,
        notices: [],
      },
    })
    expect(rendered).toContain('AISaaS Keyword Expand')
    expect(rendered).toContain('New Page Opportunities')
    expect(rendered).toContain('Expand Existing')
    expect(rendered).toContain('TM!')
  })

  it('registers cleanly under `schema growth --json` and validates required target args', async () => {
    const schemaRes = await runCli(['schema', 'growth', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(schemaRes.stdout) as {
      ok: boolean
      data: { groups: Array<{ group: string; commands: Array<{ id: string }> }> }
    }
    expect(parsed.ok).toBe(true)
    const cmdIds = parsed.data.groups.flatMap((g) => g.commands.map((c) => c.id))
    expect(cmdIds).toContain('growth.keyword.expand')

    const missingTarget = await runCli(['growth', 'keyword-expand', '--dry-run', '--json'])
    expect(missingTarget.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missingTarget.stdout).error.code).toBe('MISSING_TARGET')
  })

  it('fetches localized <title>/<h1> for non-English Latin-slug pages (--lang ru) to prevent duplicate Cyrillic new_page recommendations while keeping --lang en zero-overhead', async () => {
    const htmlFetchedUrls: string[] = []

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url

      if (urlStr === 'https://winterarccontract.com/ru/what-is-winter-arc') {
        htmlFetchedUrls.push(urlStr)
        return new Response(
          `<!doctype html><html lang="ru"><head><title>Винтер арк — это что такое? Зимняя арка простыми словами</title></head><body><h1>Винтер арк это что такое</h1></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      }
      if (urlStr === 'https://winterarccontract.com/ru/winter-arc-start-date') {
        htmlFetchedUrls.push(urlStr)
        return new Response(
          `<!doctype html><html lang="ru"><head><title>Когда начинается Winter Arc 2026: даты и обратный отсчёт</title></head><body><h1>Когда начинается Winter Arc</h1></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      }
      if (urlStr === 'https://winterarccontract.com/ru/winter-arc-rules') {
        htmlFetchedUrls.push(urlStr)
        return new Response('upstream error', { status: 502 })
      }
      if (urlStr.startsWith('https://winterarccontract.com/')) {
        htmlFetchedUrls.push(urlStr)
        return new Response('<html><head><title>Winter Arc</title></head><body><h1>Winter Arc</h1></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
      }

      if (urlStr.startsWith('https://suggestqueries.google.com/')) {
        const q = new URL(urlStr).searchParams.get('q') ?? ''
        if (q.includes('винтер арк')) {
          return new Response(
            JSON.stringify([
              q,
              [
                'винтер арк это',
                'винтер арк когда начинается',
                'винтер арк мем',
              ],
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify([q, ['winter arc printable checklist']]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }

      return new Response('not found', { status: 404 })
    })

    const sitemapUrls = [
      'https://winterarccontract.com/',
      'https://winterarccontract.com/what-is-winter-arc',
      'https://winterarccontract.com/ru/what-is-winter-arc',
      'https://winterarccontract.com/ru/winter-arc-start-date',
      'https://winterarccontract.com/ru/winter-arc-rules',
      'https://winterarccontract.com/ru/privacy',
    ]

    const ruRes = await executeKeywordExpand(
      {
        projectId: 'wac',
        domain: 'winterarccontract.com',
        lang: 'ru',
        seeds: ['винтер арк'],
        modifiers: ['онлайн'],
        sitemapUrls,
        seoPayload: { top_queries: [] },
        dryRun: true,
      },
      { fetchImpl: mockFetch as typeof fetch },
    )

    expect(ruRes.locale_titles_fetched).toBe(2)
    expect(htmlFetchedUrls).toContain('https://winterarccontract.com/ru/what-is-winter-arc')
    expect(htmlFetchedUrls).toContain('https://winterarccontract.com/ru/winter-arc-start-date')
    // Boilerplate `/ru/privacy` should be skipped
    expect(htmlFetchedUrls).not.toContain('https://winterarccontract.com/ru/privacy')

    const newPageKws = ruRes.clusters.new_page.flatMap((c) => c.keywords)
    const newPageSlugs = ruRes.clusters.new_page.map((c) => c.suggested_slug)
    const coveredOrExpandKws = [
      ...ruRes.clusters.already_covered.map((c) => c.keyword),
      ...ruRes.clusters.expand_existing.flatMap((c) => c.keywords),
    ]

    // `винтер арк это` and `винтер арк когда начинается` MUST NOT be misclassified as new Cyrillic pages
    expect(coveredOrExpandKws).toContain('винтер арк это')
    expect(coveredOrExpandKws).toContain('винтер арк когда начинается')
    expect(newPageKws).not.toContain('винтер арк это')
    expect(newPageKws).not.toContain('винтер арк когда начинается')
    expect(newPageSlugs).not.toContain('/ru/винтер-арк-это')

    // Genuinely uncovered topic (`винтер арк мем`) should still remain `new_page`
    expect(newPageKws).toContain('винтер арк мем')

    // Verify default `--lang en` triggers ZERO extra HTML page fetches
    htmlFetchedUrls.length = 0
    const enRes = await executeKeywordExpand(
      {
        projectId: 'wac',
        domain: 'winterarccontract.com',
        lang: 'en',
        seeds: ['winter arc'],
        modifiers: ['free'],
        sitemapUrls,
        seoPayload: { top_queries: [] },
        dryRun: true,
      },
      { fetchImpl: mockFetch as typeof fetch },
    )
    expect(htmlFetchedUrls).toEqual([])
    expect(enRes.locale_titles_fetched).toBeUndefined()
  })

  it('emits an explicit notice when >8 --seeds are truncated, supports --max-seeds, and prevents later-seed starvation via round-robin floor + fair tie-break', async () => {
    const tenSeeds = [
      's1 email extractor',
      's2 email list cleaner',
      's3 csv validator',
      's4 json to csv',
      's5 csv deduplicate',
      's6 domain extractor',
      's7 lead list cleaner',
      's8 email verifier',
      's9 bulk email checker',
      's10 csv splitter',
    ]

    const eightFairSeeds = [
      'email extractor',
      'email list cleaner',
      'csv validator',
      'json to csv',
      'csv deduplicate',
      'domain extractor',
      'lead list cleaner',
      'email verifier',
    ]

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (urlStr.startsWith('https://suggestqueries.google.com/')) {
        const q = new URL(urlStr).searchParams.get('q') ?? ''
        // Return 8 distinct tool-intent suggestions per seed so all 8 seeds tie on score
        const matchedSeed = [...tenSeeds, ...eightFairSeeds].find((s) => q.startsWith(s)) ?? q
        const suggestions = Array.from({ length: 8 }, (_, idx) => `${matchedSeed} tool ${idx + 1}`)
        return new Response(JSON.stringify([q, suggestions]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('not found', { status: 404 })
    })

    // 1. >8 explicit seeds without --max-seeds: truncates to 8 AND emits explicit notice + truncated_seeds
    const truncatedRes = await executeKeywordExpand(
      {
        projectId: 'listvaro',
        domain: 'listvaro.com',
        lang: 'en',
        seeds: ['s1 email extractor', ...tenSeeds], // includes duplicate s1 to verify dedupe-before-cap
        modifiers: ['online'],
        sitemapUrls: ['https://listvaro.com/'],
        seoPayload: { top_queries: [] },
        dryRun: true,
      },
      { fetchImpl: mockFetch as typeof fetch },
    )
    expect(truncatedRes.seeds_used).toHaveLength(8)
    expect(truncatedRes.truncated_seeds).toEqual(['s9 bulk email checker', 's10 csv splitter'])
    expect(truncatedRes.notices?.some((n) => n.includes('s9 bulk email checker') && n.includes('--max-seeds'))).toBe(true)

    // 2. --max-seeds 10 keeps all 10 seeds with no truncation notice
    const expandedCapRes = await executeKeywordExpand(
      {
        projectId: 'listvaro',
        domain: 'listvaro.com',
        lang: 'en',
        seeds: tenSeeds,
        maxSeeds: 10,
        modifiers: ['online'],
        sitemapUrls: ['https://listvaro.com/'],
        seoPayload: { top_queries: [] },
        dryRun: true,
      },
      { fetchImpl: mockFetch as typeof fetch },
    )
    expect(expandedCapRes.seeds_used).toHaveLength(10)
    expect(expandedCapRes.truncated_seeds).toBeUndefined()
    expect(expandedCapRes.notices ?? []).toEqual([])

    // 3. Alphabet mode with >2 seeds emits explicit notice about first-2-seed alphabet cap
    const alphabetRes = await executeKeywordExpand(
      {
        projectId: 'listvaro',
        domain: 'listvaro.com',
        lang: 'en',
        seeds: eightFairSeeds.slice(0, 4),
        modifiers: ['online'],
        alphabet: true,
        sitemapUrls: ['https://listvaro.com/'],
        seoPayload: { top_queries: [] },
        dryRun: true,
      },
      { fetchImpl: mockFetch as typeof fetch, alphabetDelayMs: 0 },
    )
    expect(alphabetRes.notices?.some((n) => n.includes('--alphabet') && n.includes('first 2'))).toBe(true)

    // 4. 8 seeds under default maxCandidates=40: every seed (including late-alphabet json/lead/email verifier) is represented
    const balancedRes = await executeKeywordExpand(
      {
        projectId: 'listvaro',
        domain: 'listvaro.com',
        lang: 'en',
        seeds: eightFairSeeds,
        modifiers: ['online'],
        maxCandidates: 40,
        sitemapUrls: ['https://listvaro.com/'],
        seoPayload: { top_queries: [] },
        dryRun: true,
      },
      { fetchImpl: mockFetch as typeof fetch },
    )
    expect(balancedRes.candidates_total).toBe(40)
    const allNewPageKeywords = balancedRes.clusters.new_page.flatMap((c) => c.keywords)
    for (const seed of eightFairSeeds) {
      expect(
        allNewPageKeywords.some((kw) => kw.includes(seed)),
        `Expected seed "${seed}" to be represented in clusters.new_page`,
      ).toBe(true)
    }
  })
})
