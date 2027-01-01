import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  checkDomainAvailability,
  checkPortfolioCollisions,
  collectExistingPortfolioSlugs,
  computeOpportunityScore,
  decodeHtmlEntities,
  evaluateNiches,
  generateCandidateDomainsFromSeed,
  isNonRoutableOrFakeIp,
  parseBingHtml,
  parseBingRss,
  parseBraveSearchHtml,
  parseDuckDuckGoHtml,
  parseYahooSearchHtml,
  probeSerpWithCache,
  runCompetitorSpy,
  runGoogleSuggest,
  runPainMining,
  type FetchLike,
} from '../services/discover/index.js'
import { AGENT_SKILL_DIRS, SUPPORTED_SKILL_AGENTS } from '../services/essentials/skill.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('expanded coding agent skill targets & aisaaskit-site-discovery skill', () => {
  it('supports all 6 built-in coding agents in skill setup, doctor, and sync', async () => {
    expect(SUPPORTED_SKILL_AGENTS).toEqual([
      'codex',
      'claude',
      'antigravity',
      'cursor',
      'agents',
      'windsurf',
    ])

    const dir = mkdtempSync(join(tmpdir(), 'aisaas-agents-'))
    tempDirs.push(dir)

    for (const agent of ['cursor', 'agents', 'windsurf'] as const) {
      const setup = await runCli(['skill', 'install', '--agent', agent, '--dir', dir, '--json'])
      expect(setup.exitCode).toBe(0)
      const rel = AGENT_SKILL_DIRS[agent]
      expect(existsSync(join(dir, rel, 'aisaaskit-site-discovery', 'SKILL.md'))).toBe(true)
      expect(existsSync(join(dir, rel, 'aisaaskit-dev', 'SKILL.md'))).toBe(true)
    }

    const doc = await runCli(['doctor', '--scope', 'skills', '--dir', dir, '--json'])
    expect(doc.exitCode).toBe(0)
    const docEnv = JSON.parse(doc.stdout)
    expect(docEnv.data.healthy).toBe(true)
    expect(
      docEnv.data.checks.some(
        (c: { name: string; ok: boolean }) => c.name === 'skill.commands:aisaaskit-site-discovery' && c.ok,
      ),
    ).toBe(true)

    const resolve = await runCli(['skill', 'resolve', '--category', 'discovery', '--json'])
    expect(resolve.exitCode).toBe(0)
    const resolveEnv = JSON.parse(resolve.stdout)
    expect(resolveEnv.data.matched[0].id).toBe('aisaaskit-site-discovery')
  })

  it('registers all 7 direct discover commands plus 23 discover.wiki.* commands (30 total) in schema', async () => {
    const res = await runCli(['schema', 'discover', '--json'])
    expect(res.exitCode).toBe(0)
    const env = JSON.parse(res.stdout)
    expect(env.data.level).toBe('service')
    expect(env.data.service).toBe('discover')
    const cmdIds: string[] = env.data.groups.flatMap((g: { commands: Array<{ id: string }> }) =>
      g.commands.map((c) => c.id),
    )
    const directIds = cmdIds.filter((id) => !id.startsWith('discover.wiki.')).sort()
    const wikiIds = cmdIds.filter((id) => id.startsWith('discover.wiki.')).sort()
    expect(directIds).toEqual([
      'discover.brief',
      'discover.domain',
      'discover.keyword_lock.acquire',
      'discover.keyword_lock.check',
      'discover.keyword_lock.list',
      'discover.keyword_lock.release',
      'discover.keywords',
      'discover.lead.add',
      'discover.lead.harvest',
      'discover.lead.list',
      'discover.lead.prune_noise',
      'discover.lead.update',
      'discover.pain',
      'discover.serp',
      'discover.smoke_test.create',
      'discover.smoke_test.evaluate',
      'discover.smoke_test.lifecycle_tick',
      'discover.smoke_test.list',
      'discover.smoke_test.status',
      'discover.smoke_test.touch',
      'discover.smoke_test.verify',
      'discover.spy',
      'discover.suggest',
    ])
    expect(wikiIds).toHaveLength(25)
    expect(cmdIds).toHaveLength(48)
  })
})

describe('discover service unit tests (mocked network)', () => {
  it('parses and deduplicates Google Autocomplete suggestions', async () => {
    const mockFetch: FetchLike = async (url) => {
      const q = new URL(String(url)).searchParams.get('q') ?? ''
      return new Response(JSON.stringify([q, [`${q} free`, 'faq schema generator']]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const res = await runGoogleSuggest('faq schema', { expand: true, fetchImpl: mockFetch })
    expect(res.expanded).toBe(true)
    expect(res.count).toBeGreaterThanOrEqual(7)
    expect(res.suggestions.filter((s) => s.keyword === 'faq schema generator')).toHaveLength(1)
  })

  it('aggregates Hacker News + GitHub signals while degrading gracefully if Reddit 429s', async () => {
    const mockFetch: FetchLike = async (url) => {
      const u = String(url)
      if (u.includes('hn.algolia.com')) {
        return new Response(
          JSON.stringify({
            hits: [{ title: 'Ask HN: Best FAQ schema tool?', points: 42, num_comments: 15, objectID: '123' }],
          }),
          { status: 200 },
        )
      }
      if (u.includes('api.github.com')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                full_name: 'acme/faq-gen',
                description: 'FAQ generator',
                stargazers_count: 120,
                open_issues_count: 8,
                html_url: 'https://github.com/acme/faq-gen',
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response('Too Many Requests', { status: 429 })
    }
    const res = await runPainMining('faq schema', { limit: 5, fetchImpl: mockFetch })
    expect(res.total).toBe(2)
    expect(res.signals[0].source).toBe('hackernews')
    expect(res.signals[0].signal_kind).toBe('user_pain')
    expect(res.signals[1].source).toBe('github')
    expect(res.signals[1].signal_kind).toBe('supply_repo')
    expect(res.source_status.hackernews).toBe('ok (1)')
    expect(res.source_status.github).toBe('ok (1)')
    expect(res.source_status.reddit).toContain('degraded')
  })

  it('checks domain availability via RDAP + DNS fallback', async () => {
    const mockFetch: FetchLike = async (url) => {
      const u = String(url)
      if (u.includes('freebrandxyz.com')) {
        return new Response('Not Found', { status: 404 })
      }
      return new Response(
        JSON.stringify({
          events: [{ eventAction: 'expiration', eventDate: '2028-05-01T00:00:00Z' }],
          entities: [{ roles: ['registrar'], vcardArray: ['vcard', [['fn', {}, 'text', 'Cloudflare, Inc.']]] }],
        }),
        { status: 200 },
      )
    }
    const entries = await checkDomainAvailability(['freebrandxyz.com', 'example.com'], {
      fetchImpl: mockFetch,
      dnsCheckImpl: async () => false,
    })
    expect(entries[0]).toMatchObject({ domain: 'freebrandxyz.com', status: 'available', method: 'rdap' })
    expect(entries[1]).toMatchObject({
      domain: 'example.com',
      status: 'registered',
      registrar: 'Cloudflare, Inc.',
      expires_at: '2028-05-01',
    })
    expect(isNonRoutableOrFakeIp('198.18.0.42')).toBe(true)
    expect(isNonRoutableOrFakeIp('198.19.255.1')).toBe(true)
    expect(isNonRoutableOrFakeIp('127.0.0.1')).toBe(true)
    expect(isNonRoutableOrFakeIp('104.21.12.34')).toBe(false)
  })

  it('detects monetization, tech stack, and GEO/SEO signals via discover spy', async () => {
    const mockFetch: FetchLike = async (url) => {
      const u = String(url)
      if (u.endsWith('/ads.txt')) {
        return new Response('google.com, pub-123456, DIRECT, f08c47fec0942fa0\n', { status: 200 })
      }
      if (u.endsWith('/robots.txt')) {
        return new Response('User-agent: *\nAllow: /\nSitemap: https://rival.example/sitemap.xml\n', { status: 200 })
      }
      if (u.endsWith('/llms.txt')) {
        return new Response('Not found', { status: 404 })
      }
      return new Response(
        `<!doctype html><html><head><title>Rival Tool</title><link rel="canonical" href="https://rival.example/"><script src="https://cdn.paddle.com/paddle/v2/paddle.js"></script><script type="application/ld+json">{"@type":"FAQPage"}</script></head><body><h1>Rival H1</h1><a href="/pricing">Pricing</a></body></html>`,
        { status: 200, headers: { server: 'cloudflare', 'cf-ray': 'abc123' } },
      )
    }
    const report = await runCompetitorSpy('https://rival.example', { fetchImpl: mockFetch })
    expect(report.http_status).toBe(200)
    expect(report.monetization).toEqual(expect.arrayContaining(['Paddle', 'Google AdSense (ads.txt)']))
    expect(report.ads_txt_entries).toBe(1)
    expect(report.tech_stack).toContain('Cloudflare')
    expect(report.seo_geo?.has_robots_txt).toBe(true)
    expect(report.seo_geo?.has_llms_txt).toBe(false)
    expect(report.seo_geo?.has_pricing_link).toBe(true)
    expect(report.seo_geo?.jsonld_types).toContain('FAQPage')
  })

  it('scores niches against trademark redlines & local portfolio overlap, and probes SERP with disk cache', async () => {
    const existingSite = mkdtempSync(join(tmpdir(), 'aisaas-niche-'))
    tempDirs.push(existingSite)
    mkdirSync(join(existingSite, 'content', 'pages', 'tools', 'lights-out-solver'), { recursive: true })

    const niche = evaluateNiches({
      topic: 'logic grid puzzles',
      candidates: ['light-up', 'hitori', 'lights-out', 'wordle'],
      excludeDir: existingSite,
      template: 'game-portal',
    })
    expect(niche.recommended.map((r) => r.slug)).toEqual(['hitori', 'light-up'])
    expect(niche.overlaps).toContain('lights-out')
    expect(niche.blocked_trademarks.map((b) => b.slug)).toEqual(['wordle'])

    const sampleHtml = `
      <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.reddit.com%2Fr%2Fpuzzles%2F">Reddit Hitori</a>
      <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fhitorisolver.example%2F">Hitori Solver</a>
    `
    expect(parseDuckDuckGoHtml(sampleHtml, 'hitori solver')).toHaveLength(2)

    const offlineMiss = await probeSerpWithCache({ query: 'hitori solver', dir: existingSite, offline: true })
    expect(offlineMiss.degraded).toBe(true)

    let calls = 0
    const mockFetch: FetchLike = async () => {
      calls++
      return new Response(sampleHtml, { status: 200 })
    }
    const live = await probeSerpWithCache({ query: 'hitori solver', dir: existingSite, fetchImpl: mockFetch })
    expect(live.cache_hit).toBe(false)
    expect(live.results).toHaveLength(2)
    const cached = await probeSerpWithCache({ query: 'hitori solver', dir: existingSite, fetchImpl: mockFetch })
    expect(cached.cache_hit).toBe(true)
    expect(calls).toBe(1)

    // Default cache directory (no dir / cacheDir) writes under ~/.config/aisaas/cache/serp instead of polluting cwd
    const isolatedHome = mkdtempSync(join(tmpdir(), 'aisaas-serp-home-'))
    const cleanCwd = mkdtempSync(join(tmpdir(), 'aisaas-serp-cwd-'))
    tempDirs.push(isolatedHome, cleanCwd)
    const prevHome = process.env.AISAAS_HOME_DIR
    process.env.AISAAS_HOME_DIR = isolatedHome
    try {
      const homeCached = await probeSerpWithCache({ query: 'hitori solver home', fetchImpl: mockFetch })
      expect(homeCached.cache_hit).toBe(false)
      expect(existsSync(join(isolatedHome, '.config', 'aisaas', 'cache', 'serp'))).toBe(true)
      expect(existsSync(join(cleanCwd, '.aisaas'))).toBe(false)

      // CLI `discover serp --offline` reads from ~/.config/aisaas/cache/serp by default and respects --cache-dir
      const cliHit = await runCli(
        ['discover', 'serp', '--query', 'hitori solver home', '--offline', '--json'],
        { cwd: cleanCwd },
      )
      expect(cliHit.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(cliHit.stdout).data.cache_hit).toBe(true)
      expect(existsSync(join(cleanCwd, '.aisaas'))).toBe(false)

      const customCacheDir = join(isolatedHome, 'custom-serp-cache')
      await probeSerpWithCache({ query: 'hitori solver custom', cacheDir: customCacheDir, fetchImpl: mockFetch })
      const cliCustomHit = await runCli(
        ['discover', 'serp', '--query', 'hitori solver custom', '--cache-dir', customCacheDir, '--offline', '--json'],
        { cwd: cleanCwd },
      )
      expect(cliCustomHit.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(cliCustomHit.stdout).data.cache_hit).toBe(true)
    } finally {
      if (prevHome === undefined) delete process.env.AISAAS_HOME_DIR
      else process.env.AISAAS_HOME_DIR = prevHome
    }
  })

  it('writes structured LoopLog and runtime logs via telemetry and reads them back with obs', async () => {
    const projDir = mkdtempSync(join(tmpdir(), 'aisaas-telemetry-'))
    tempDirs.push(projDir)
    mkdirSync(join(projDir, '.aisaas'), { recursive: true })

    const prevVitest = process.env.VITEST
    delete process.env.VITEST
    try {
      await runCli(['doctor', '--dir', projDir, '--json'])
    } finally {
      if (prevVitest !== undefined) process.env.VITEST = prevVitest
    }

    const loopLogPath = join(projDir, '.aisaas', 'state', 'loop-logs.jsonl')
    const runtimeLogPath = join(projDir, '.aisaas', 'state', 'logs.jsonl')
    expect(existsSync(loopLogPath)).toBe(true)
    expect(existsSync(runtimeLogPath)).toBe(true)
    expect(readFileSync(loopLogPath, 'utf8')).toContain('base.doctor')

    const appLogs = await runCli(['project', 'logs', '--file', runtimeLogPath, '--json'])
    expect(appLogs.exitCode).toBe(0)
    expect(JSON.parse(appLogs.stdout).data.count).toBeGreaterThanOrEqual(1)
  })
})

describe('discover live-audit defect fixes (Fixes 1–6)', () => {
  const savedEnvKeys = [
    'HOME',
    'OPENSEO_API_URL',
    'OPENSEO_API_KEY',
    'DATAFORSEO_LOGIN',
    'DATAFORSEO_PASSWORD',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'AISAAS_CONTROL_URL',
    'AISAAS_DASHBOARD_URL',
    'DASHBOARD_URL',
    'DASHBOARD_PROD_URL',
    'AISAAS_API_TOKEN',
    'DASHBOARD_API_TOKEN',
    'AISAAS_CONTROL_TOKEN',
    'AISAAS_TOKEN',
  ] as const

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function withIsolatedEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
    const prev: Record<string, string | undefined> = {}
    for (const k of savedEnvKeys) {
      prev[k] = process.env[k]
      delete process.env[k]
    }
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    try {
      return await fn()
    } finally {
      for (const k of savedEnvKeys) {
        if (prev[k] === undefined) delete process.env[k]
        else process.env[k] = prev[k]
      }
    }
  }

  it('Fix 1: cascades SERP across DDG 202 / Brave 429 to Bing RSS, skips CAPTCHA pages, and supports OpenSEO/DataForSEO metrics', async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), 'aisaas-serp-fix1-'))
    tempDirs.push(cacheRoot)
    const fakeHome = mkdtempSync(join(tmpdir(), 'aisaas-home-fix1-'))
    tempDirs.push(fakeHome)

    // Verify individual parsers + CAPTCHA rejection + entity decoding
    expect(parseDuckDuckGoHtml('<html><head><title>Captcha</title></head><body></body></html>', 'hitori')).toEqual([])
    expect(
      parseBraveSearchHtml(
        '<div class="snippet" data-type="web"><a href="https://www.reddit.com/r/puzzles/hitori"><div class="title">Hitori &amp; Logic Tips</div></a></div>',
        'hitori solver',
      ),
    ).toEqual([
      {
        position: 1,
        title: 'Hitori & Logic Tips',
        domain: 'reddit.com',
        url: 'https://www.reddit.com/r/puzzles/hitori',
        kind: 'ugc_forum',
      },
    ])
    expect(
      parseYahooSearchHtml(
        '<h3 class="title"><a href="https://r.search.yahoo.com/_ylt=1/RU=https%3A%2F%2Fpuzzleguide.medium.com%2Fhitori/RK=2"><span>medium.com</span>Hitori &#39;Solver&#39; Guide</a></h3>',
        'hitori solver',
      )[0],
    ).toMatchObject({
      title: "Hitori 'Solver' Guide",
      domain: 'puzzleguide.medium.com',
      kind: 'editorial_blog',
    })
    const b64Target = Buffer.from('https://www.puzzle-hitori.com/').toString('base64url')
    expect(
      parseBingHtml(
        `<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&&p=123&u=a1${b64Target}">Hitori &ndash; Online Puzzle</a></h2></li>`,
        'hitori solver',
      )[0],
    ).toMatchObject({
      title: 'Hitori – Online Puzzle',
      domain: 'puzzle-hitori.com',
      url: 'https://www.puzzle-hitori.com/',
      kind: 'game_portal',
    })

    // Public cascade: DDG Lite 202 -> Brave 429 -> Bing RSS 200
    await withIsolatedEnv({ HOME: fakeHome }, async () => {
      const bingRssXml = `<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel><title>Bing: hitori solver</title>
        <item><title>Reddit &amp; Hitori Solver Discussions</title><link>https://www.reddit.com/r/puzzles/comments/abc/hitori/</link></item>
        <item><title>Hitori &#x27;Online&#x27; Solver</title><link>https://www.puzzle-hitori.com/</link></item>
      </channel></rss>`

      const attemptedUrls: string[] = []
      const cascadeFetch: FetchLike = async (url) => {
        const u = String(url)
        attemptedUrls.push(u)
        if (u.includes('lite.duckduckgo.com')) return new Response('<html>challenge</html>', { status: 202 })
        if (u.includes('search.brave.com')) return new Response('rate limited', { status: 429 })
        if (u.includes('bing.com/search') && u.includes('format=rss')) {
          return new Response(bingRssXml, { status: 200 })
        }
        return new Response('err', { status: 500 })
      }

      expect(parseBingRss(bingRssXml, 'hitori solver')).toHaveLength(2)
      const res = await probeSerpWithCache({
        query: 'hitori solver',
        dir: cacheRoot,
        fetchImpl: cascadeFetch,
      })
      expect(res.degraded).toBe(false)
      expect(res.provider).toBe('bing_rss')
      expect(res.results).toHaveLength(2)
      expect(res.results[0].title).toBe('Reddit & Hitori Solver Discussions')
      expect(res.results[1].title).toBe("Hitori 'Online' Solver")
      expect(res.serp_weakness_score).toBeGreaterThan(50)
      expect(attemptedUrls).toHaveLength(3)
    })

    // Quantitative OpenSEO hook via ~/.config/aisaas/discover.json
    const quantDir = mkdtempSync(join(tmpdir(), 'aisaas-serp-quant-'))
    tempDirs.push(quantDir)
    mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.config', 'aisaas', 'discover.json'),
      JSON.stringify({
        openseo_api_url: 'https://openseo.internal/api',
        openseo_api_key: 'oseo_test_key',
      }),
    )

    await withIsolatedEnv({ HOME: fakeHome }, async () => {
      const quantFetch: FetchLike = async (url) => {
        const u = String(url)
        if (u.endsWith('/serp')) {
          return new Response(
            JSON.stringify({
              results: [
                { url: 'https://www.reddit.com/r/seo/faq', title: 'Best FAQ Schema &amp; Tips' },
                { url: 'https://medium.com/seo-guide', title: 'How to write FAQ JSON-LD' },
              ],
            }),
            { status: 200 },
          )
        }
        if (u.endsWith('/keywords/metrics')) {
          return new Response(
            JSON.stringify({
              metrics: [{ search_volume: 2400, keyword_difficulty: 18, cpc_usd: 1.75 }],
            }),
            { status: 200 },
          )
        }
        return new Response('not found', { status: 404 })
      }

      const quantRes = await probeSerpWithCache({
        query: 'faq schema generator',
        dir: quantDir,
        fetchImpl: quantFetch,
      })
      expect(quantRes.degraded).toBe(false)
      expect(quantRes.provider).toBe('openseo')
      expect(quantRes.results[0].title).toBe('Best FAQ Schema & Tips')
      expect(quantRes.keyword_metrics).toEqual({
        search_volume: 2400,
        keyword_difficulty: 18,
        cpc_usd: 1.75,
      })

      // Cached read preserves keyword_metrics
      const cachedQuant = await probeSerpWithCache({
        query: 'faq schema generator',
        dir: quantDir,
        fetchImpl: async () => new Response('should not hit network', { status: 500 }),
      })
      expect(cachedQuant.cache_hit).toBe(true)
      expect(cachedQuant.keyword_metrics).toEqual({
        search_volume: 2400,
        keyword_difficulty: 18,
        cpc_usd: 1.75,
      })
    })

    // Quantitative DataForSEO hook via DATAFORSEO_LOGIN + DATAFORSEO_PASSWORD
    const dfsHome = mkdtempSync(join(tmpdir(), 'aisaas-dfs-home-'))
    tempDirs.push(dfsHome)
    const dfsDir = mkdtempSync(join(tmpdir(), 'aisaas-dfs-dir-'))
    tempDirs.push(dfsDir)
    await withIsolatedEnv(
      { HOME: dfsHome, DATAFORSEO_LOGIN: 'login@example.com', DATAFORSEO_PASSWORD: 'pw' },
      async () => {
        const dfsFetch: FetchLike = async (url) => {
          const u = String(url)
          if (u.includes('serp/google/organic/live')) {
            return new Response(
              JSON.stringify({
                tasks: [
                  {
                    result: [
                      {
                        items: [
                          { type: 'organic', url: 'https://www.quora.com/Hitori-tips', title: 'Quora Hitori Puzzle' },
                        ],
                      },
                    ],
                  },
                ],
              }),
              { status: 200 },
            )
          }
          if (u.includes('keyword_overview/live')) {
            return new Response(
              JSON.stringify({
                tasks: [
                  {
                    result: [
                      {
                        items: [
                          {
                            keyword_info: { search_volume: 1900, cpc: 0.45 },
                            keyword_properties: { keyword_difficulty: 14 },
                          },
                        ],
                      },
                    ],
                  },
                ],
              }),
              { status: 200 },
            )
          }
          return new Response('not found', { status: 404 })
        }

        const dfsRes = await probeSerpWithCache({
          query: 'hitori puzzle',
          dir: dfsDir,
          fetchImpl: dfsFetch,
        })
        expect(dfsRes.provider).toBe('dataforseo')
        expect(dfsRes.degraded).toBe(false)
        expect(dfsRes.keyword_metrics).toEqual({
          search_volume: 1900,
          keyword_difficulty: 14,
          cpc_usd: 0.45,
        })
      },
    )
  })

  it('Fix 1 & 6: integrates probeSerpWithCache and concise domain generation into discover brief', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'aisaas-brief-home-'))
    tempDirs.push(fakeHome)

    await withIsolatedEnv(
      {
        HOME: fakeHome,
        AISAAS_CONTROL_URL: 'https://control.test.example',
        AISAAS_CONTROL_TOKEN: 'tok_test_brief',
      },
      async () => {
      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const u = String(input)
        if (u.endsWith('/v1/control/projects')) {
          return new Response(JSON.stringify({ projects: [] }), { status: 200 })
        }
        if (u.includes('/v1/control/opportunities/kb/wiki/pages')) {
          return new Response(JSON.stringify({ pages: [] }), { status: 200 })
        }
        if (u.includes('suggestqueries.google.com') || u.includes('duckduckgo.com/ac/')) {
          // Return only 2 suggestions (<5) so strong SERP weakness is what drives recommendation
          return new Response(JSON.stringify(['seed', ['niche puzzle solver']]), { status: 200 })
        }
        if (u.includes('hn.algolia.com')) {
          return new Response(JSON.stringify({ hits: [] }), { status: 200 })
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
            `<a class="result-link" href="https://www.reddit.com/r/puzzles/1">Nurikabe Grid Reddit thread 1</a>
             <a class="result-link" href="https://quora.com/What-is-nurikabe">Nurikabe Grid Quora thread 2</a>
             <a class="result-link" href="https://medium.com/logic-puzzles">Nurikabe Grid Medium blog 3</a>`,
            { status: 200 },
          )
        }
        return new Response('not found', { status: 404 })
      })

      const res = await runCli(['discover', 'brief', '--seed', 'nurikabe grid', '--site-type', 'game_portal', '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(res.stdout)
      expect(env.data.serp_degraded).toBe(false)
      expect(env.data.serp_weakness_score).toBeGreaterThanOrEqual(70)
      expect(env.data.opportunity_score).toBeGreaterThan(0)
      expect(env.data.opportunity_score).toBeLessThanOrEqual(100)
      expect(env.data.top_serp_results).toHaveLength(3)
      expect(env.data.recommendation).toBe('go_verify_openseo')
      for (const d of env.data.domain_checks as Array<{ domain: string }>) {
        expect(d.domain.split('.')[0].length).toBeLessThanOrEqual(18)
      }
    })
  })

  it('Fix 2: mines Reddit via PullPush/old.reddit fallback and surfaces GitHub [issue] pain signals with GITHUB_TOKEN', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'aisaas-pain-home-'))
    tempDirs.push(fakeHome)

    await withIsolatedEnv({ HOME: fakeHome, GITHUB_TOKEN: 'ghp_unit_test_tok' }, async () => {
      const seenAuthHeaders: string[] = []
      const mockFetch: FetchLike = async (url, init) => {
        const u = String(url)
        const headers = new Headers(init?.headers)
        if (u.includes('hn.algolia.com')) {
          return new Response(JSON.stringify({ hits: [] }), { status: 200 })
        }
        if (u.includes('api.github.com/search/repositories')) {
          seenAuthHeaders.push(headers.get('authorization') ?? '')
          return new Response(
            JSON.stringify({
              items: [
                {
                  full_name: 'answerdotai/llms-txt',
                  description: 'The /llms.txt file',
                  stargazers_count: 900,
                  open_issues_count: 14,
                  html_url: 'https://github.com/answerdotai/llms-txt',
                },
              ],
            }),
            { status: 200 },
          )
        }
        if (u.includes('api.github.com/search/issues')) {
          seenAuthHeaders.push(headers.get('authorization') ?? '')
          return new Response(
            JSON.stringify({
              items: [
                {
                  title: 'Auto-generate llms.txt &amp; llms-full.txt on build',
                  html_url: 'https://github.com/withastro/astro/issues/9999',
                  repository_url: 'https://api.github.com/repos/withastro/astro',
                  comments: 28,
                  reactions: { total_count: 45 },
                  updated_at: '2026-10-01T00:00:00Z',
                },
              ],
            }),
            { status: 200 },
          )
        }
        if (u.includes('api.pullpush.io')) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  subreddit: 'SEO',
                  title: 'Anyone seeing real traffic from llms.txt &amp; AI crawlers?',
                  score: 64,
                  num_comments: 31,
                  permalink: '/r/SEO/comments/abc123/anyone_seeing_real_traffic/',
                  created_utc: 1760000000,
                },
              ],
            }),
            { status: 200 },
          )
        }
        return new Response('Forbidden', { status: 403 })
      }

      const pain = await runPainMining('llms.txt', { limit: 6, fetchImpl: mockFetch })
      expect(seenAuthHeaders).toEqual(['Bearer ghp_unit_test_tok', 'Bearer ghp_unit_test_tok'])
      expect(pain.source_status.github).toBe('ok (2)')
      expect(pain.source_status.reddit).toBe('ok (1)')
      expect(JSON.stringify(pain)).not.toContain('ghp_unit_test_tok')

      const ghIssue = pain.signals.find((s) => s.title.startsWith('[issue]'))
      expect(ghIssue).toMatchObject({
        source: 'github',
        title: '[issue] withastro/astro: Auto-generate llms.txt & llms-full.txt on build',
        score: 73,
        comments: 28,
        url: 'https://github.com/withastro/astro/issues/9999',
      })

      const redditSig = pain.signals.find((s) => s.source === 'reddit')
      expect(redditSig).toMatchObject({
        source: 'reddit',
        title: '[r/SEO] Anyone seeing real traffic from llms.txt & AI crawlers?',
        score: 64,
        comments: 31,
        url: 'https://www.reddit.com/r/SEO/comments/abc123/anyone_seeing_real_traffic/',
      })
    })
  })

  it('Fix 3: resolves auth.json / prod.env credentials and detects AppGraph page route collisions without generic false positives', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'aisaas-portfolio-home-'))
    tempDirs.push(fakeHome)
    mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.config', 'aisaas', 'auth.json'),
      JSON.stringify({
        dashboard_url: 'https://control.aisaas.example',
        token: 'tok_from_auth_json',
      }),
    )

    const mockControlFetch: FetchLike = async (url, init) => {
      const u = String(url)
      const auth = new Headers(init?.headers).get('authorization')
      if (auth !== 'Bearer tok_from_auth_json') {
        return new Response('Unauthorized', { status: 401 })
      }
      if (u.endsWith('/v1/control/projects')) {
        return new Response(
          JSON.stringify({
            projects: [
              { project_id: 'anglecue', name: 'AngleCue', domain: 'anglecue.app' },
              { project_id: 'chaos', name: 'ChaosChemy', domain: 'chaoschemy.com' },
            ],
          }),
          { status: 200 },
        )
      }
      // Simulate /graphs/latest 404 on mock to also exercise /graph fallback cleanly
      if (u.endsWith('/v1/projects/anglecue/environments/production/graph')) {
        return new Response(
          JSON.stringify({
            nodes: [
              { id: 'page:/', kind: 'page', name: '/' },
              { id: 'page:/pricing', kind: 'page', name: '/pricing' },
              { id: 'page:/privacy', kind: 'page', name: '/privacy' },
              { id: 'page:/about', kind: 'page', name: '/about' },
              { id: 'page:/[...page]', kind: 'page', name: '/[...page]' },
              { id: 'page:/roas-calculator', kind: 'page', name: '/roas-calculator' },
              { id: 'page:/tiktok-transcript-extractor', kind: 'page', name: '/tiktok-transcript-extractor' },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.endsWith('/v1/projects/chaos/environments/production/graph')) {
        return new Response(
          JSON.stringify({
            nodes: [{ id: 'page:/games/alchemy-picross', kind: 'page', route: '/games/alchemy-picross' }],
          }),
          { status: 200 },
        )
      }
      return new Response('Not found', { status: 404 })
    }

    await withIsolatedEnv({ HOME: fakeHome }, async () => {
      const exactHit = await checkPortfolioCollisions('tiktok transcript extractor', mockControlFetch)
      expect(exactHit.checked).toBe(true)
      expect(exactHit.existing_count).toBe(2)
      expect(exactHit.conflicts).toContain('anglecue:/tiktok-transcript-extractor')

      const tokenHit = await checkPortfolioCollisions('tiktok transcript', mockControlFetch)
      expect(tokenHit.conflicts).toContain('anglecue:/tiktok-transcript-extractor')

      // Single >=9-char token overlap alone ("youtube transcript" vs /tiktok-transcript-extractor) must NOT false-positive as hard conflict
      const singleLongTokenClean = await checkPortfolioCollisions('youtube transcript', mockControlFetch)
      expect(singleLongTokenClean.conflicts).toEqual([])

      // Generic archetype word "calculator" or "pricing" must NOT collide with /roas-calculator or /pricing
      const cleanCalc = await checkPortfolioCollisions('mortgage calculator', mockControlFetch)
      expect(cleanCalc.conflicts).toEqual([])
    })
  })

  it('Fix 4: locks trademark-blocked niche score at 0, enforces EXCLUDE_DIR_NOT_FOUND, and scans broader local route layouts', async () => {
    const localRepo = mkdtempSync(join(tmpdir(), 'aisaas-niche-layouts-'))
    tempDirs.push(localRepo)
    mkdirSync(join(localRepo, 'src', 'pages', 'tools'), { recursive: true })
    mkdirSync(join(localRepo, 'src', 'pages', 'games'), { recursive: true })
    mkdirSync(join(localRepo, 'public', 'games', 'akari'), { recursive: true })
    mkdirSync(join(localRepo, 'games', 'slitherlink'), { recursive: true })
    writeFileSync(join(localRepo, 'src', 'pages', 'about.astro'), '<main>About</main>')
    writeFileSync(join(localRepo, 'src', 'pages', 'pricing.astro'), '<main>Pricing</main>')
    writeFileSync(join(localRepo, 'src', 'pages', 'futoshiki-solver.astro'), '<main>Futoshiki</main>')
    writeFileSync(join(localRepo, 'src', 'pages', 'tools', 'kakuro-solver.astro'), '<main>Kakuro</main>')
    writeFileSync(join(localRepo, 'src', 'pages', 'games', 'nurikabe.astro'), '<main>Nurikabe</main>')

    const slugs = collectExistingPortfolioSlugs(localRepo)
    expect(slugs.has('futoshiki')).toBe(true)
    expect(slugs.has('kakuro')).toBe(true)
    expect(slugs.has('nurikabe')).toBe(true)
    expect(slugs.has('akari')).toBe(true)
    expect(slugs.has('slitherlink')).toBe(true)
    expect(slugs.has('about')).toBe(false)
    expect(slugs.has('pricing')).toBe(false)
    expect(slugs.has('tools')).toBe(false)

    const report = evaluateNiches({
      topic: 'logic grid puzzles',
      candidates: ['wordle', 'scrabble', 'hitori', 'akari'],
      excludeDir: localRepo,
      template: 'game-portal',
    })
    const wordle = report.candidates.find((c) => c.slug === 'wordle')!
    const scrabble = report.candidates.find((c) => c.slug === 'scrabble')!
    expect(wordle.score).toBe(0)
    expect(wordle.verdict).toBe('blocked')
    expect(scrabble.score).toBe(0)
    expect(scrabble.verdict).toBe('blocked')
    expect(report.overlaps).toContain('akari')
    expect(report.recommended.map((r) => r.slug)).toEqual(['hitori'])

    // Strict --exclude-dir validation on `discover brief`
    const missingPath = join(localRepo, 'nonexistent-portfolio-dir')
    const briefErr = await runCli([
      'discover',
      'brief',
      '--seed',
      'hitori solver',
      '--exclude-dir',
      missingPath,
      '--json',
    ])
    expect(briefErr.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(briefErr.stdout).error.code).toBe('EXCLUDE_DIR_NOT_FOUND')
  })

  it('Fix 5: decodes HTML entities in spy title/h1 and probes /sitemap.xml & custom robots Sitemap scale', async () => {
    expect(
      decodeHtmlEntities('Tools &amp; Hooks &#39;2026&#39; &#x27;Pro&#x27; &lt;Fast&gt; &quot;AI&quot;&nbsp;&#65;&#x42; &amp;lt;'),
    ).toBe(`Tools & Hooks '2026' 'Pro' <Fast> "AI" AB &lt;`)

    const mockFetch: FetchLike = async (url) => {
      const u = String(url)
      if (u.endsWith('/robots.txt')) {
        return new Response('User-agent: *\nSitemap: https://comp.example/sitemap-index.xml\n', { status: 200 })
      }
      if (u.endsWith('/sitemap.xml')) {
        return new Response('Not Found', { status: 404 })
      }
      if (u.endsWith('/sitemap-index.xml')) {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
           <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
             <sitemap><loc>https://comp.example/sitemap-tools.xml</loc></sitemap>
             <sitemap><loc>https://comp.example/sitemap-blog.xml</loc></sitemap>
             <sitemap><loc>https://comp.example/sitemap-es.xml</loc></sitemap>
           </sitemapindex>`,
          { status: 200 },
        )
      }
      if (u.endsWith('/ads.txt') || u.endsWith('/llms.txt')) {
        return new Response('Not Found', { status: 404 })
      }
      return new Response(
        `<!doctype html><html><head><title>AngleCue: Buyer Questions &amp; &#39;Hooks&#39;</title></head><body><h1>Ship Faster<br>&amp; Grow &#x27;Organic&#x27;</h1></body></html>`,
        { status: 200 },
      )
    }

    const spy = await runCompetitorSpy('https://comp.example', { fetchImpl: mockFetch })
    expect(spy.title).toBe("AngleCue: Buyer Questions & 'Hooks'")
    expect(spy.h1).toBe("Ship Faster & Grow 'Organic'")
    expect(spy.seo_geo?.has_sitemap_in_robots).toBe(true)
    expect(spy.seo_geo?.has_sitemap_xml).toBe(true)
    expect(spy.seo_geo?.sitemap_url_count).toBe(3)
    expect(spy.seo_geo?.is_sitemap_index).toBe(true)
  })

  it('Fix 6: generates concise <=18-char brandable domain candidates without free<longseed> monsters', () => {
    const anglecue = generateCandidateDomainsFromSeed('anglecue transcript')
    expect(anglecue.length).toBeGreaterThanOrEqual(5)
    expect(anglecue.some((d) => d.startsWith('free'))).toBe(false)
    for (const d of anglecue) {
      expect(d.split('.')[0].length).toBeLessThanOrEqual(18)
    }

    const faq = generateCandidateDomainsFromSeed('faq schema generator')
    expect(faq).toEqual([
      'faqschema.com',
      'faqschema.app',
      'faqschema.io',
      'faqschemakit.com',
      'getfaqschema.com',
      'faqschemahq.com',
    ])

    const monster = generateCandidateDomainsFromSeed('free online international bibliography formatting generator tool')
    expect(monster.length).toBeGreaterThanOrEqual(5)
    for (const d of monster) {
      expect(d.split('.')[0].length).toBeLessThanOrEqual(18)
    }

    const shortSeed = generateCandidateDomainsFromSeed('hitori')
    expect(shortSeed).toContain('hitori.com')
    expect(shortSeed).toContain('hitori.app')
    expect(shortSeed).toContain('hitorikit.com')
  })

  it('evaluates concurrent multi-seed discover brief --seeds with deterministic opportunity_score ranking', async () => {
    // Direct unit check on computeOpportunityScore weights & penalties
    expect(
      computeOpportunityScore({
        trademarkClean: false,
        portfolioConflictsCount: 0,
        serpWeaknessScore: 95,
        painSignals: [{ score: 200, comments: 50 }],
        suggestionsCount: 25,
        availableDomainsCount: 6,
        checkedDomainsCount: 6,
      }),
    ).toBe(0)

    const cleanScore = computeOpportunityScore({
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
    })
    const conflictedScore = computeOpportunityScore({
      trademarkClean: true,
      portfolioConflictsCount: 1,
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
    })
    expect(cleanScore).toBe(91)
    expect(conflictedScore).toBe(51)

    // Missing both --seed and --seeds throws MISSING_SEED
    const missingRes = await runCli(['discover', 'brief', '--json'])
    expect(missingRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missingRes.stdout).error.code).toBe('MISSING_SEED')

    const fakeHome = mkdtempSync(join(tmpdir(), 'aisaas-batch-brief-home-'))
    tempDirs.push(fakeHome)
    await withIsolatedEnv(
      {
        HOME: fakeHome,
        AISAAS_CONTROL_URL: 'https://control.test.example',
        AISAAS_CONTROL_TOKEN: 'tok_test_batch',
      },
      async () => {
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input)
        const body = typeof init?.body === 'string' ? init.body : ''

        if (u.endsWith('/v1/control/projects')) {
          return new Response(JSON.stringify({ projects: [] }), { status: 200 })
        }
        if (u.includes('/v1/control/opportunities/kb/wiki/pages')) {
          return new Response(JSON.stringify({ pages: [] }), { status: 200 })
        }

        if (u.includes('suggestqueries.google.com') || u.includes('duckduckgo.com/ac/')) {
          const q = (new URL(u).searchParams.get('q') ?? '').toLowerCase()
          if (q.includes('dmarc')) {
            return new Response(
              JSON.stringify([
                q,
                Array.from({ length: 12 }, (_, i) => `dmarc analyzer variant ${i + 1}`),
              ]),
              { status: 200 },
            )
          }
          return new Response(JSON.stringify([q, [`${q} tool`]]), { status: 200 })
        }

        if (u.includes('hn.algolia.com')) {
          const q = (new URL(u).searchParams.get('query') ?? '').toLowerCase()
          if (q.includes('dmarc')) {
            return new Response(
              JSON.stringify({
                hits: [
                  { title: 'Ask HN: Simple DMARC analyzer?', points: 140, num_comments: 45, objectID: '1' },
                  { title: 'Show HN: DMARC XML parser', points: 90, num_comments: 30, objectID: '2' },
                  { title: 'DMARC reporting pain points', points: 65, num_comments: 20, objectID: '3' },
                ],
              }),
              { status: 200 },
            )
          }
          return new Response(JSON.stringify({ hits: [] }), { status: 200 })
        }

        if (u.includes('api.github.com')) {
          return new Response(JSON.stringify({ items: [] }), { status: 200 })
        }
        if (u.includes('pullpush.io') || u.includes('reddit.com')) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 })
        }

        if (u.includes('rdap.')) {
          if (u.includes('dmarc')) {
            return new Response('Not Found', { status: 404 })
          }
          return new Response(JSON.stringify({ events: [], entities: [] }), { status: 200 })
        }

        if (u.includes('lite.duckduckgo.com')) {
          if (body.includes('dmarc')) {
            return new Response(
              `<a class="result-link" href="https://www.reddit.com/r/sysadmin/1">Reddit DMARC Analyzer 1</a>
               <a class="result-link" href="https://www.reddit.com/r/email/2">Reddit DMARC Analyzer 2</a>
               <a class="result-link" href="https://medium.com/dmarc-guide">Medium DMARC Analyzer 3</a>
               <a class="result-link" href="https://quora.com/dmarc-check">Quora DMARC Analyzer 4</a>`,
              { status: 200 },
            )
          }
          return new Response(
            `<a class="result-link" href="https://pdfchecker.example/">Generic PDF checker</a>`,
            { status: 200 },
          )
        }

        return new Response('not found', { status: 404 })
      })

      const res = await runCli([
        'discover',
        'brief',
        '--seeds',
        'wordle helper, pdf accessibility checker, dmarc analyzer, DMARC Analyzer',
        '--site-type',
        'tool',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(res.stdout)
      expect(env.data.mode).toBe('batch')
      expect(env.data.site_type).toBe('tool')
      expect(env.data.count).toBe(3) // deduplicated case-insensitively
      expect(env.data.ranked).toHaveLength(3)
      expect(env.data.results).toHaveLength(3)

      // Sorted descending by opportunity_score: dmarc analyzer (#1) > pdf accessibility checker (#2) > wordle helper (#3, score 0)
      expect(env.data.ranked[0]).toMatchObject({
        rank: 1,
        seed: 'dmarc analyzer',
        trademark_clean: true,
        recommendation: 'go_verify_openseo',
      })
      expect(env.data.ranked[0].opportunity_score).toBeGreaterThan(env.data.ranked[1].opportunity_score)
      expect(env.data.ranked[0].pain_count).toBe(3)
      expect(env.data.ranked[0].suggestions_count).toBeGreaterThanOrEqual(12)
      expect(env.data.ranked[0].available_domains_count).toBeGreaterThan(0)
      expect(env.data.ranked[0].top_available_domains.length).toBeGreaterThan(0)

      expect(env.data.ranked[2]).toMatchObject({
        rank: 3,
        seed: 'wordle helper',
        trademark_clean: false,
        opportunity_score: 0,
        recommendation: 'blocked_trademark',
      })

      // Cap at 10 seeds when >10 are provided
      const twelveSeeds = Array.from({ length: 12 }, (_, i) => `niche seed ${i + 1}`).join(',')
      const capRes = await runCli(['discover', 'brief', '--seeds', twelveSeeds, '--json'])
      expect(capRes.exitCode).toBe(EXIT_CODES.OK)
      const capEnv = JSON.parse(capRes.stdout)
      expect(capEnv.data.count).toBe(10)
      expect(capEnv.data.ranked).toHaveLength(10)
    })
  })

  it('filters discover domain results with --available-only while preserving total_checked and available_count', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes('openbrand12345.com')) {
        return new Response('Not Found', { status: 404 })
      }
      return new Response(
        JSON.stringify({
          events: [{ eventAction: 'expiration', eventDate: '2029-01-01T00:00:00Z' }],
          entities: [{ roles: ['registrar'], vcardArray: ['vcard', [['fn', {}, 'text', 'Example Registrar']]] }],
        }),
        { status: 200 },
      )
    })

    const res = await runCli([
      'discover',
      'domain',
      '--names',
      'openbrand12345.com,example.com',
      '--available-only',
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = JSON.parse(res.stdout)
    expect(env.data.total_checked).toBe(2)
    expect(env.data.checked_count).toBe(2)
    expect(env.data.available_count).toBe(1)
    expect(env.data.available_only).toBe(true)
    expect(env.data.available_domains).toEqual(['openbrand12345.com'])
    expect(env.data.domains).toHaveLength(1)
    expect(env.data.domains[0]).toMatchObject({ domain: 'openbrand12345.com', status: 'available' })
  })

  it('enforces configurable --timeout-ms per source in discover pain so slow upstreams degrade promptly', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'aisaas-pain-timeout-home-'))
    tempDirs.push(fakeHome)

    const slowFetch: FetchLike = (url, init) => {
      const u = String(url)
      if (u.includes('hn.algolia.com')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              hits: [{ title: 'Ask HN: Slow upstream test signal works', points: 55, num_comments: 12, objectID: '777' }],
            }),
            { status: 200 },
          ),
        )
      }
      // Hang GitHub and Reddit until AbortSignal fires
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal
        if (sig?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'))
          return
        }
        sig?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
    }

    const t0 = Date.now()
    const direct = await runPainMining('slow upstream test', { limit: 3, timeoutMs: 80, fetchImpl: slowFetch })
    const elapsedDirect = Date.now() - t0
    expect(elapsedDirect).toBeLessThan(1000)
    expect(direct.total).toBe(1)
    expect(direct.source_status.hackernews).toBe('ok (1)')
    expect(direct.source_status.github).toContain('degraded')
    expect(direct.source_status.reddit).toContain('degraded')

    await withIsolatedEnv({ HOME: fakeHome }, async () => {
      vi.stubGlobal('fetch', slowFetch)
      const t1 = Date.now()
      const cliRes = await runCli([
        'discover',
        'pain',
        '--query',
        'slow upstream test',
        '--timeout-ms',
        '80',
        '--json',
      ])
      const elapsedCli = Date.now() - t1
      expect(cliRes.exitCode).toBe(EXIT_CODES.OK)
      expect(elapsedCli).toBeLessThan(1000)
      const env = JSON.parse(cliRes.stdout)
      expect(env.data.total).toBe(1)
      expect(env.data.source_status.hackernews).toBe('ok (1)')
      expect(env.data.source_status.github).toContain('degraded')
      expect(env.data.source_status.reddit).toContain('degraded')
    })
  })
})
