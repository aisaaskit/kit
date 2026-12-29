import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assessSerpQuality,
  probeSerpWithCache,
  type FetchLike,
  type SerpResultItem,
} from '../services/discover/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe('TK-5d1f25d8998e: multi-word SERP quality guard, cache hygiene, and OpenSEO MCP fallback', () => {
  it('marks single-word bing_rss garbage as degraded:true even when seed token is in PAIN_AMBIGUOUS_SINGLE_TOKENS or titles match 0 tokens', () => {
    const emailGarbage: SerpResultItem[] = [
      { position: 1, title: 'Gmail', domain: 'mail.google.com', url: 'https://mail.google.com/', kind: 'authority_giant' },
      { position: 2, title: 'Sign in - Google Accounts', domain: 'accounts.google.com', url: 'https://accounts.google.com/', kind: 'authority_giant' },
      { position: 3, title: 'Email.com', domain: 'email.com', url: 'https://www.email.com/', kind: 'other' },
      { position: 4, title: 'Email - Wikipedia', domain: 'en.wikipedia.org', url: 'https://en.wikipedia.org/wiki/Email', kind: 'authority_giant' },
      { position: 5, title: 'Yahoo Mail', domain: 'mail.yahoo.com', url: 'https://mail.yahoo.com/', kind: 'other' },
    ]

    for (const q of ['email extractor', 'email list cleaner']) {
      const quality = assessSerpQuality(emailGarbage, q)
      expect(quality.degraded).toBe(true)
      expect(quality.reason).toBe('dictionary_or_single_token_fallback')
      expect(quality.multi_word_coverage_ratio).toBeLessThan(0.3)
      expect(quality.warning).toMatch(/multi-word coverage/i)
    }

    const csvGarbage: SerpResultItem[] = [
      { position: 1, title: 'NDIS CSV Format Guide', domain: 'cdn.ndiscommission.gov.au', url: 'https://cdn.ndiscommission.gov.au/csv-guide', kind: 'authority_giant' },
      { position: 2, title: 'Statistical Tables CSV', domain: 'rba.gov.au', url: 'https://www.rba.gov.au/statistics/tables/csv', kind: 'authority_giant' },
      { position: 3, title: 'Importing Products via CSV', domain: 'bigcommerce.co.uk', url: 'https://www.bigcommerce.co.uk/csv', kind: 'other' },
    ]
    const csvQuality = assessSerpQuality(csvGarbage, 'csv validator')
    expect(csvQuality.degraded).toBe(true)
    expect(csvQuality.multi_word_coverage_ratio).toBe(0)

    const domainGarbage: SerpResultItem[] = [
      { position: 1, title: 'Buy a Domain Name', domain: 'namecheap.com', url: 'https://www.namecheap.com/', kind: 'other' },
      { position: 2, title: 'Domain.com: Register Your Domain', domain: 'domain.com', url: 'https://www.domain.com/', kind: 'other' },
      { position: 3, title: 'GoDaddy Domain Search', domain: 'godaddy.com', url: 'https://www.godaddy.com/domains', kind: 'other' },
    ]
    const domainQuality = assessSerpQuality(domainGarbage, 'domain extractor')
    expect(domainQuality.degraded).toBe(true)
    expect(domainQuality.multi_word_coverage_ratio).toBe(0)
  })

  it('keeps genuine multi-word tool SERPs non-degraded when multiWordCoverageRatio >= 0.3', () => {
    const realEmailExtractorSerp: SerpResultItem[] = [
      { position: 1, title: 'Free Online Email Extractor', domain: 'spunkyworld.com', url: 'https://spunkyworld.com/email-extractor/', kind: 'other' },
      { position: 2, title: 'Email Extractor Tool - Extract Emails from Text', domain: 'email-checker.net', url: 'https://email-checker.net/email-extractor', kind: 'other' },
      { position: 3, title: 'Extract Emails from Text - Browserling', domain: 'browserling.com', url: 'https://www.browserling.com/tools/extract-emails', kind: 'other' },
      { position: 4, title: 'IPVoid Email Extractor', domain: 'ipvoid.com', url: 'https://www.ipvoid.com/email-extractor/', kind: 'other' },
    ]
    const quality = assessSerpQuality(realEmailExtractorSerp, 'email extractor')
    expect(quality.degraded).toBe(false)
    expect(quality.multi_word_coverage_ratio).toBeGreaterThanOrEqual(0.75)
  })

  it('never caches low-coverage bing_rss garbage and falls back to OpenSEO MCP get_serp_results when public scrapers degrade', async () => {
    const cacheDir = makeTempDir('aisaas-tk5d1f-cache-')
    const fakeHome = makeTempDir('aisaas-tk5d1f-home-')
    mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.config', 'aisaas', 'discover.json'),
      JSON.stringify({
        openseo_api_url: 'https://openseo-tk5d1f.test',
        openseo_api_key: 'oseo_test_key',
      }),
    )

    const prevHome = process.env.AISAAS_HOME_DIR
    const prevUrl = process.env.OPENSEO_API_URL
    const prevKey = process.env.OPENSEO_API_KEY
    process.env.AISAAS_HOME_DIR = fakeHome
    delete process.env.OPENSEO_API_URL
    delete process.env.OPENSEO_API_KEY

    try {
      const bingSingleWordGarbageXml = `<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel>
        <item><title>Gmail</title><link>https://mail.google.com/</link></item>
        <item><title>Sign in - Google Accounts</title><link>https://accounts.google.com/</link></item>
        <item><title>Email.com</title><link>https://www.email.com/</link></item>
        <item><title>Email - Wikipedia</title><link>https://en.wikipedia.org/wiki/Email</link></item>
        <item><title>Yahoo Mail</title><link>https://mail.yahoo.com/</link></item>
      </channel></rss>`

      // Part A: Without OpenSEO MCP SERP available, bing_rss garbage is degraded and NOT cached
      const noMcpFetch: FetchLike = async (input) => {
        const u = String(input)
        if (u.includes('openseo-tk5d1f.test')) return new Response('not found', { status: 404 })
        if (u.includes('bing.com/search') && u.includes('format=rss')) {
          return new Response(bingSingleWordGarbageXml, { status: 200 })
        }
        return new Response('rate limited', { status: 429 })
      }

      const degradedRes = await probeSerpWithCache({
        query: 'email extractor',
        cacheDir,
        fetchImpl: noMcpFetch,
      })
      expect(degradedRes.degraded).toBe(true)
      expect(degradedRes.serp_degraded).toBe(true)
      expect(degradedRes.serp_degradation_reason).toBe('dictionary_or_single_token_fallback')
      const cacheKey = createHash('sha256').update('email extractor').digest('hex').slice(0, 16)
      expect(existsSync(join(cacheDir, `serp-${cacheKey}.json`))).toBe(false)

      // Part B: With OpenSEO MCP available, degraded public scrapers fall back to get_serp_results
      const mcpCalls: string[] = []
      const mcpFallbackFetch: FetchLike = async (input, init) => {
        const u = String(input)
        if (u === 'https://openseo-tk5d1f.test/mcp') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            params?: { name?: string; arguments?: Record<string, unknown> }
          }
          const toolName = body.params?.name ?? ''
          mcpCalls.push(toolName)
          if (toolName === 'list_projects') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: { structuredContent: { projects: [{ id: 'proj-listvaro' }] } },
              }),
              { status: 200 },
            )
          }
          if (toolName === 'get_keyword_metrics') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  structuredContent: {
                    keywords: [{ keyword: 'email extractor', search_volume: 9900, keyword_difficulty: 0, cpc: 17.15 }],
                  },
                },
              }),
              { status: 200 },
            )
          }
          if (toolName === 'get_serp_results') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  structuredContent: {
                    results: [
                      {
                        keyword: 'email extractor',
                        ok: true,
                        items: [
                          {
                            type: 'organic',
                            position: 1,
                            title: 'Free Online Email Extractor',
                            url: 'https://www.google.com/goto?q=spunkyworld',
                            domain: 'spunkyworld.com',
                            description: 'Extract emails from text',
                          },
                          {
                            type: 'people_also_ask',
                            position: 2,
                            title: 'How do I extract emails from text?',
                            url: null,
                            domain: null,
                            description: null,
                          },
                          {
                            type: 'organic',
                            position: 2,
                            title: 'Email Extractor Tool - Email Checker',
                            url: 'https://email-checker.net/email-extractor',
                            domain: 'email-checker.net',
                            description: 'Online email extractor',
                          },
                          {
                            type: 'organic',
                            position: 3,
                            title: 'Reddit Email Extractor Recommendations',
                            url: 'https://www.reddit.com/r/marketing/comments/1/email-extractor/',
                            domain: 'reddit.com',
                            description: 'Best email extractor tools',
                          },
                        ],
                      },
                    ],
                  },
                },
              }),
              { status: 200 },
            )
          }
        }
        if (u.includes('openseo-tk5d1f.test/serp') || u.includes('openseo-tk5d1f.test/keywords/metrics')) {
          return new Response('not found', { status: 404 })
        }
        if (u.includes('bing.com/search') && u.includes('format=rss')) {
          return new Response(bingSingleWordGarbageXml, { status: 200 })
        }
        return new Response('rate limited', { status: 429 })
      }

      const fallbackRes = await probeSerpWithCache({
        query: 'email extractor',
        cacheDir,
        fetchImpl: mcpFallbackFetch,
      })
      expect(mcpCalls).toContain('get_serp_results')
      expect(fallbackRes.degraded).toBe(false)
      expect(fallbackRes.provider).toBe('openseo')
      expect(fallbackRes.results).toHaveLength(3)
      // Must preserve real domain even when url is google.com/goto redirect
      expect(fallbackRes.results[0].domain).toBe('spunkyworld.com')
      expect(fallbackRes.results[0].kind).toBe('other')
      expect(fallbackRes.results[2].domain).toBe('reddit.com')
      expect(fallbackRes.results[2].kind).toBe('ugc_forum')
      expect(fallbackRes.keyword_metrics).toEqual({
        search_volume: 9900,
        keyword_difficulty: 0,
        cpc_usd: 17.15,
      })
      // Clean OpenSEO MCP result IS cached
      expect(existsSync(join(cacheDir, `serp-${cacheKey}.json`))).toBe(true)

      // Part C: Poisoned pre-existing disk cache is bypassed in live mode and healed
      const poisonedCacheDir = makeTempDir('aisaas-tk5d1f-poisoned-')
      mkdirSync(poisonedCacheDir, { recursive: true })
      writeFileSync(
        join(poisonedCacheDir, `serp-${cacheKey}.json`),
        JSON.stringify({
          query: 'email extractor',
          provider: 'bing_rss',
          cached_at: Date.now(),
          results: [
            { position: 1, title: 'Gmail', domain: 'mail.google.com', url: 'https://mail.google.com/', kind: 'authority_giant' },
            { position: 2, title: 'Email.com', domain: 'email.com', url: 'https://www.email.com/', kind: 'other' },
          ],
        }),
      )
      const healedRes = await probeSerpWithCache({
        query: 'email extractor',
        cacheDir: poisonedCacheDir,
        fetchImpl: mcpFallbackFetch,
      })
      expect(healedRes.cache_hit).toBe(false)
      expect(healedRes.degraded).toBe(false)
      expect(healedRes.provider).toBe('openseo')
    } finally {
      if (prevHome === undefined) delete process.env.AISAAS_HOME_DIR
      else process.env.AISAAS_HOME_DIR = prevHome
      if (prevUrl === undefined) delete process.env.OPENSEO_API_URL
      else process.env.OPENSEO_API_URL = prevUrl
      if (prevKey === undefined) delete process.env.OPENSEO_API_KEY
      else process.env.OPENSEO_API_KEY = prevKey
    }
  })
})
