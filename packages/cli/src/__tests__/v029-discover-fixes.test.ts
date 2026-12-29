import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  assessSerpQuality,
  classifySerpDomain,
  computeOpportunityScore,
  computeOpportunityScoreBreakdown,
  computeSerpWeaknessScore,
  computeSingleSignalEngagementScore,
  evaluateGithubIssueRelevance,
  evaluateGithubRepoRelevance,
  evaluatePainSignalRelevance,
  isDictionaryOrTranslationResult,
  isMegaListOrDirectoryRepo,
  probeSerpWithCache,
  runPainMining,
  tokenizeSeedForPain,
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
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('v0.2.9 discover quality fixes', () => {
  describe('TK-685747cbd8da: GitHub pain relevance filtering & single-issue engagement capping', () => {
    it('tokenizes seeds by filtering generic noise/stop words while preserving domain entities', () => {
      const catalogTokens = tokenizeSeedForPain('catalog feed errors')
      expect(catalogTokens.rawTokens).toEqual(['catalog', 'feed', 'errors'])
      expect(catalogTokens.meaningfulTokens).toEqual(['catalog', 'feed'])

      const validatorTokens = tokenizeSeedForPain('product feed validator')
      expect(validatorTokens.meaningfulTokens).toEqual(['product', 'feed'])

      const shoppingTokens = tokenizeSeedForPain('google shopping feed checker')
      expect(shoppingTokens.meaningfulTokens).toEqual(['google', 'shopping', 'feed'])

      const noisyTokens = tokenizeSeedForPain('free online best how guide app site issue bug fix tool')
      expect(noisyTokens.meaningfulTokens).toEqual([])
    })

    it('rejects unrelated high-comment GitHub issues matching only generic words while keeping genuine ecommerce feed issues', () => {
      // Exact real-world false positives from TK-685747cbd8da
      const axom = evaluateGithubIssueRelevance('catalog feed errors', {
        repoSlug: 'jaclose/AXOM',
        title: 'Status feed & recurring runtime errors megathread',
        body: 'Automated feed status updates and worker errors across 2500 runs.',
        labels: [{ name: 'bug' }, { name: 'feed' }],
      })
      expect(axom.relevant).toBe(false)

      const langwatch = evaluateGithubIssueRelevance('catalog feed errors', {
        repoSlug: 'langwatch/langwatch',
        title: 'LLM trace feed errors in evaluation collector',
        body: 'Collecting streaming errors from agent event feed.',
        labels: [{ name: 'errors' }],
      })
      expect(langwatch.relevant).toBe(false)

      // Matching ONLY generic word "feed" or "errors" alone must never pass
      const onlyGeneric = evaluateGithubIssueRelevance('feed errors', {
        repoSlug: 'someone/rss-reader',
        title: 'Feed polling timeout',
        body: 'Sometimes fails on slow networks.',
      })
      expect(onlyGeneric.relevant).toBe(false)

      // Genuine Shopify / Google Merchant Center product catalog feed issues MUST pass
      const shopifyIssue = evaluateGithubIssueRelevance('catalog feed errors', {
        repoSlug: 'Shopify/google-channel',
        title: 'Product catalog feed errors when GTIN or MPN is missing',
        body: 'Google Merchant Center rejects our Shopify catalog feed with invalid gtin errors.',
        labels: [{ name: 'google-shopping' }, { name: 'bug' }],
      })
      expect(shopifyIssue.relevant).toBe(true)
      expect(shopifyIssue.relevance_score).toBeGreaterThanOrEqual(80)
      expect(shopifyIssue.matched_meaningful_tokens).toEqual(['catalog', 'feed'])

      const wooIssue = evaluateGithubIssueRelevance('catalog feed errors', {
        repoSlug: 'woocommerce/google-listings-and-ads',
        title: 'Google Merchant Center XML feed validation failing for variable products',
        body: 'Syncing our ecommerce product catalog feed causes merchant disapproval errors.',
        labels: [{ name: 'type: bug' }, { name: 'product-feed' }],
      })
      expect(wooIssue.relevant).toBe(true)
      expect(wooIssue.matched_meaningful_tokens).toEqual(['catalog', 'feed'])

      // 1 specific multi-char domain token + another seed token (e.g. "dmarc analyzer")
      const dmarcRelevant = evaluateGithubIssueRelevance('dmarc analyzer', {
        repoSlug: 'mailops/dmarc-tools',
        title: 'DMARC aggregate report analyzer fails on gzip XML',
        body: 'Parser throws when analyzing rua reports.',
      })
      expect(dmarcRelevant.relevant).toBe(true)

      const dmarcIrrelevant = evaluateGithubIssueRelevance('dmarc analyzer', {
        repoSlug: 'generic/code-analyzer',
        title: 'Static code analyzer memory error',
        body: 'Unrelated static analyzer bug.',
      })
      expect(dmarcIrrelevant.relevant).toBe(false)
    })

    it('filters jaclose/AXOM#106 and langwatch/langwatch#8553 out of runPainMining while keeping genuine catalog feed issues', async () => {
      const seenGithubUrls: string[] = []
      const mockFetch: FetchLike = async (url) => {
        const u = String(url)
        if (u.includes('hn.algolia.com')) {
          return new Response(JSON.stringify({ hits: [] }), { status: 200 })
        }
        if (u.includes('api.github.com/search/repositories')) {
          seenGithubUrls.push(u)
          return new Response(JSON.stringify({ items: [] }), { status: 200 })
        }
        if (u.includes('api.github.com/search/issues')) {
          seenGithubUrls.push(u)
          return new Response(
            JSON.stringify({
              items: [
                {
                  title: 'Automated agent feed and runtime errors',
                  body: 'Tracking errors in the event feed.',
                  html_url: 'https://github.com/jaclose/AXOM/issues/106',
                  repository_url: 'https://api.github.com/repos/jaclose/AXOM',
                  comments: 2500,
                  reactions: { total_count: 10 },
                  labels: [{ name: 'errors' }],
                },
                {
                  title: 'Trace feed errors on long-running pipelines',
                  body: 'Errors observed in streaming trace feed.',
                  html_url: 'https://github.com/langwatch/langwatch/issues/8553',
                  repository_url: 'https://api.github.com/repos/langwatch/langwatch',
                  comments: 2500,
                  reactions: { total_count: 15 },
                  labels: [{ name: 'bug' }],
                },
                {
                  title: 'Shopify catalog feed errors for missing Google Shopping GTIN',
                  body: 'Product catalog feed rejected by Google Merchant Center.',
                  html_url: 'https://github.com/Shopify/google-channel/issues/412',
                  repository_url: 'https://api.github.com/repos/Shopify/google-channel',
                  comments: 18,
                  reactions: { total_count: 24 },
                  labels: [{ name: 'merchant-center' }],
                },
              ],
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }

      const pain = await runPainMining('catalog feed errors', { limit: 5, fetchImpl: mockFetch })
      expect(pain.filtered_irrelevant_count).toBe(2)
      expect(pain.total).toBe(1)
      expect(pain.signals).toHaveLength(1)
      expect(pain.signals[0].url).toBe('https://github.com/Shopify/google-channel/issues/412')
      expect(pain.signals[0].relevance_score).toBeGreaterThanOrEqual(80)
      expect(pain.signals.some((s) => s.url.includes('jaclose/AXOM'))).toBe(false)
      expect(pain.signals.some((s) => s.url.includes('langwatch/langwatch'))).toBe(false)

      const issueSearchUrl = seenGithubUrls.find((u) => u.includes('/search/issues'))
      expect(issueSearchUrl).toBeDefined()
      expect(issueSearchUrl).not.toContain('sort=comments')
    })

    it('caps single-issue comment contribution logarithmically and exposes transparent score_breakdown', () => {
      // A single 2500-comment mega-thread is strictly capped at 10 engagement points
      const megaSingle = computeSingleSignalEngagementScore({ score: 2500, comments: 2500 })
      const normalSingle = computeSingleSignalEngagementScore({ score: 30, comments: 30 })
      expect(megaSingle).toBe(10)
      expect(normalSingle).toBeLessThanOrEqual(10)
      expect(megaSingle - normalSingle).toBeLessThanOrEqual(2)

      const megaBreakdown = computeOpportunityScoreBreakdown({
        trademarkClean: true,
        portfolioConflictsCount: 0,
        serpWeaknessScore: 50,
        painSignals: [{ score: 2500, comments: 2500 }],
        filteredIrrelevantPainCount: 2,
        suggestionsCount: 10,
        availableDomainsCount: 3,
        checkedDomainsCount: 6,
      })
      expect(megaBreakdown.pain_count_score).toBe(10)
      expect(megaBreakdown.pain_engagement_score).toBe(10) // capped, NOT 40!
      expect(megaBreakdown.pain_raw_score).toBe(20) // NOT 50!
      expect(megaBreakdown.pain_filtered_irrelevant_count).toBe(2)
      expect(megaBreakdown.total).toBe(
        computeOpportunityScore({
          trademarkClean: true,
          portfolioConflictsCount: 0,
          serpWeaknessScore: 50,
          painSignals: [{ score: 2500, comments: 2500 }],
          filteredIrrelevantPainCount: 2,
          suggestionsCount: 10,
          availableDomainsCount: 3,
          checkedDomainsCount: 6,
        }),
      )
    })
  })

  describe('TK-d0a77e43a532: SERP dictionary/locale-mismatch fallback detection & conservative scoring', () => {
    it('classifies dictionary and translation domains/URLs as dictionary_reference and excludes them from weakness', () => {
      const dictCases: Array<[string, string]> = [
        ['dictionary.cambridge.org', 'https://dictionary.cambridge.org/dictionary/english/product'],
        ['iciba.com', 'https://www.iciba.com/word?w=product'],
        ['dict.cn', 'https://dict.cn/product'],
        ['dict.youdao.com', 'https://dict.youdao.com/w/eng/product/'],
        ['youdao.com', 'https://www.youdao.com/result?word=product'],
        ['merriam-webster.com', 'https://www.merriam-webster.com/dictionary/product'],
        ['oxfordlearnersdictionaries.com', 'https://www.oxfordlearnersdictionaries.com/definition/english/product'],
        ['collinsdictionary.com', 'https://www.collinsdictionary.com/dictionary/english/product'],
        ['dictionary.com', 'https://www.dictionary.com/browse/product'],
        ['thesaurus.com', 'https://www.thesaurus.com/browse/product'],
        ['ldoceonline.com', 'https://www.ldoceonline.com/dictionary/product'],
        ['bing.com', 'https://www.bing.com/dict/search?q=product'],
        ['translate.google.com', 'https://translate.google.com/?sl=en&tl=zh-CN&text=product'],
        ['fanyi.baidu.com', 'https://fanyi.baidu.com/#en/zh/product'],
        ['deepl.com', 'https://www.deepl.com/translator'],
      ]

      for (const [domain, url] of dictCases) {
        expect(isDictionaryOrTranslationResult(domain, url)).toBe(true)
        expect(classifySerpDomain(domain, 'product feed validator', url)).toBe('dictionary_reference')
      }

      const dictOnlySerp: SerpResultItem[] = [
        {
          position: 1,
          title: 'PRODUCT | English meaning - Cambridge Dictionary',
          domain: 'dictionary.cambridge.org',
          url: 'https://dictionary.cambridge.org/dictionary/english/product',
          kind: 'dictionary_reference',
        },
        {
          position: 2,
          title: 'product是什么意思_爱词霸在线词典',
          domain: 'iciba.com',
          url: 'https://www.iciba.com/word?w=product',
          kind: 'dictionary_reference',
        },
        {
          position: 3,
          title: 'product在线翻译 - 海词词典',
          domain: 'dict.cn',
          url: 'https://dict.cn/product',
          kind: 'dictionary_reference',
        },
      ]

      expect(computeSerpWeaknessScore(dictOnlySerp)).toBe(0)

      const quality = assessSerpQuality(dictOnlySerp, 'product feed validator')
      expect(quality.degraded).toBe(true)
      expect(quality.reason).toBe('dictionary_or_single_token_fallback')
      expect(quality.dictionary_count).toBe(3)
      expect(quality.dictionary_ratio).toBe(1)
      expect(quality.effective_weakness_score).toBe(0)
      expect(quality.warning).toMatch(/dictionary_or_single_token_fallback/i)

      // Mixed SERP dominated by dictionary hits (3 dictionary + 1 weak blog) must NOT score 92 or >= 65
      const mixedSerp: SerpResultItem[] = [
        ...dictOnlySerp,
        {
          position: 4,
          title: 'Product Guide',
          domain: 'medium.com',
          url: 'https://medium.com/product-guide',
          kind: 'editorial_blog',
        },
      ]
      const mixedQuality = assessSerpQuality(mixedSerp, 'product feed validator')
      expect(mixedQuality.degraded).toBe(true)
      expect(mixedQuality.reason).toBe('dictionary_or_single_token_fallback')
      expect(mixedQuality.effective_weakness_score).toBeLessThanOrEqual(50)

      // Locale mismatch: majority CJK titles returned for an English-only query
      const cjkFallbackSerp: SerpResultItem[] = [
        {
          position: 1,
          title: '产品数据说明文档',
          domain: 'example-cn-a.org',
          url: 'https://example-cn-a.org/product',
          kind: 'other',
        },
        {
          position: 2,
          title: '商品列表指南',
          domain: 'example-cn-b.org',
          url: 'https://example-cn-b.org/feed',
          kind: 'other',
        },
      ]
      const cjkQuality = assessSerpQuality(cjkFallbackSerp, 'product feed validator')
      expect(cjkQuality.degraded).toBe(true)
      expect(cjkQuality.reason).toBe('locale_mismatch_fallback')
      expect(cjkQuality.effective_weakness_score).toBeLessThanOrEqual(50)
    })

    it('detects dictionary fallback in probeSerpWithCache, cascades past degraded engines, passes US/EN locale hints, and catches stale cache', async () => {
      const cacheDir = makeTempDir('aisaas-v029-serp-dict-')
      const dictHtml = `
        <a class="result-link" href="https://dictionary.cambridge.org/dictionary/english/product">product - Cambridge Dictionary</a>
        <a class="result-link" href="https://www.iciba.com/word?w=product">product是什么意思</a>
        <a class="result-link" href="https://dict.cn/product">product - dict.cn</a>
      `

      // Scenario A: All public engines return dictionary fallback or errors -> degraded=true, score=0, never cached
      const seenRequests: Array<{ url: string; body: string }> = []
      const allDictFetch: FetchLike = async (input, init) => {
        const u = String(input)
        const body = typeof init?.body === 'string' ? init.body : ''
        seenRequests.push({ url: u, body })
        if (u.includes('lite.duckduckgo.com')) {
          return new Response(dictHtml, { status: 200 })
        }
        return new Response('rate limited', { status: 429 })
      }

      const degradedRes = await probeSerpWithCache({
        query: 'product feed validator',
        cacheDir,
        fetchImpl: allDictFetch,
      })
      expect(degradedRes.degraded).toBe(true)
      expect(degradedRes.serp_degraded).toBe(true)
      expect(degradedRes.degrade_reason).toBe('dictionary_or_single_token_fallback')
      expect(degradedRes.serp_degradation_reason).toBe('dictionary_or_single_token_fallback')
      expect(degradedRes.serp_weakness_score).toBe(0)
      expect(degradedRes.warning).toBeTruthy()
      expect(degradedRes.results.every((r) => r.kind === 'dictionary_reference')).toBe(true)

      // Verify US/EN locale hints across search engines
      const ddgReq = seenRequests.find((r) => r.url.includes('lite.duckduckgo.com'))
      const braveReq = seenRequests.find((r) => r.url.includes('search.brave.com'))
      const bingRssReq = seenRequests.find((r) => r.url.includes('format=rss'))
      const yahooReq = seenRequests.find((r) => r.url.includes('search.yahoo.com'))
      expect(ddgReq?.body).toContain('kl=us-en')
      expect(braveReq?.url).toContain('hl=en&gl=us')
      expect(bingRssReq?.url).toContain('mkt=en-US')
      expect(bingRssReq?.url).toContain('hl=en&gl=us')
      expect(yahooReq?.url).toContain('hl=en&gl=us')

      // Degraded dictionary result must NOT be written to disk cache
      const cacheKey = createHash('sha256').update('product feed validator').digest('hex').slice(0, 16)
      expect(existsSync(join(cacheDir, `serp-${cacheKey}.json`))).toBe(false)

      // Scenario B: DDG returns dictionary fallback -> cascades to Bing RSS with real English competitors -> succeeds cleanly
      const cascadeToCleanFetch: FetchLike = async (input) => {
        const u = String(input)
        if (u.includes('lite.duckduckgo.com')) return new Response(dictHtml, { status: 200 })
        if (u.includes('search.brave.com')) return new Response('rate limited', { status: 429 })
        if (u.includes('bing.com/search') && u.includes('format=rss')) {
          return new Response(
            `<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel>
              <item><title>Best Product Feed Validator Tools for Google Shopping</title><link>https://www.reddit.com/r/ecommerce/comments/1/product-feed-validator/</link></item>
              <item><title>Merchant Center Product Feed Checker Guide</title><link>https://medium.com/ecommerce-ops/product-feed-validator</link></item>
            </channel></rss>`,
            { status: 200 },
          )
        }
        return new Response('err', { status: 500 })
      }

      const cleanRes = await probeSerpWithCache({
        query: 'product feed validator',
        cacheDir,
        fetchImpl: cascadeToCleanFetch,
      })
      expect(cleanRes.degraded).toBe(false)
      expect(cleanRes.provider).toBe('bing_rss')
      expect(cleanRes.serp_weakness_score).toBeGreaterThanOrEqual(70)

      // Scenario C: Stale disk cache containing old dictionary entries (kind: "other") is still caught as degraded
      const staleCacheDir = makeTempDir('aisaas-v029-stale-cache-')
      mkdirSync(staleCacheDir, { recursive: true })
      writeFileSync(
        join(staleCacheDir, `serp-${cacheKey}.json`),
        JSON.stringify({
          query: 'product feed validator',
          provider: 'bing_rss',
          cached_at: Date.now(),
          results: [
            { position: 1, title: 'product', domain: 'dictionary.cambridge.org', url: 'https://dictionary.cambridge.org/dictionary/english/product', kind: 'other' },
            { position: 2, title: 'product', domain: 'iciba.com', url: 'https://www.iciba.com/word?w=product', kind: 'other' },
            { position: 3, title: 'product', domain: 'dict.cn', url: 'https://dict.cn/product', kind: 'other' },
          ],
        }),
      )
      const staleRes = await probeSerpWithCache({
        query: 'product feed validator',
        cacheDir: staleCacheDir,
        offline: true,
      })
      expect(staleRes.cache_hit).toBe(true)
      expect(staleRes.degraded).toBe(true)
      expect(staleRes.serp_degradation_reason).toBe('dictionary_or_single_token_fallback')
      expect(staleRes.serp_weakness_score).toBe(0)
    })
  })

  describe('End-to-end discover brief --seeds regression (TK-685747cbd8da + TK-d0a77e43a532)', () => {
    it('prevents inflated scores from unrelated GitHub mega-threads and dictionary SERP fallbacks', async () => {
      const fakeHome = makeTempDir('aisaas-v029-brief-home-')
      const prevHome = process.env.AISAAS_HOME_DIR
      process.env.AISAAS_HOME_DIR = fakeHome

      try {
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
          const u = String(input)
          const body = typeof init?.body === 'string' ? init.body : ''

          if (u.includes('suggestqueries.google.com') || u.includes('duckduckgo.com/ac/')) {
            const q = (new URL(u).searchParams.get('q') ?? '').toLowerCase()
            if (q.includes('product feed validator')) {
              // Return a single repeated suggestion (<5 unique) so dictionary SERP cannot falsely trigger go_verify_openseo
              return new Response(JSON.stringify([q, ['product feed validator']]), { status: 200 })
            }
            return new Response(JSON.stringify([q, [`${q} online`]]), { status: 200 })
          }

          if (u.includes('hn.algolia.com')) {
            return new Response(JSON.stringify({ hits: [] }), { status: 200 })
          }

          if (u.includes('api.github.com/search/repositories')) {
            return new Response(JSON.stringify({ items: [] }), { status: 200 })
          }

          if (u.includes('api.github.com/search/issues')) {
            const q = decodeURIComponent(new URL(u).searchParams.get('q') ?? '').toLowerCase()
            if (q.includes('catalog feed errors')) {
              // Return ONLY the 2 unrelated 2500-comment issues from TK-685747cbd8da
              return new Response(
                JSON.stringify({
                  items: [
                    {
                      title: 'Runtime feed errors log',
                      body: 'Automated feed errors tracking thread.',
                      html_url: 'https://github.com/jaclose/AXOM/issues/106',
                      repository_url: 'https://api.github.com/repos/jaclose/AXOM',
                      comments: 2500,
                      reactions: { total_count: 5 },
                    },
                    {
                      title: 'Pipeline trace feed errors',
                      body: 'Errors in evaluation trace feed.',
                      html_url: 'https://github.com/langwatch/langwatch/issues/8553',
                      repository_url: 'https://api.github.com/repos/langwatch/langwatch',
                      comments: 2500,
                      reactions: { total_count: 8 },
                    },
                  ],
                }),
                { status: 200 },
              )
            }
            if (q.includes('google shopping feed checker')) {
              // Genuine ecommerce Google Shopping feed issues
              return new Response(
                JSON.stringify({
                  items: [
                    {
                      title: 'Google Shopping feed checker flags missing GTIN on Shopify variants',
                      body: 'Need a reliable google shopping feed validator before GMC upload.',
                      html_url: 'https://github.com/Shopify/google-channel/issues/501',
                      repository_url: 'https://api.github.com/repos/Shopify/google-channel',
                      comments: 19,
                      reactions: { total_count: 32 },
                    },
                    {
                      title: 'WooCommerce Google Shopping feed XML errors on sale price',
                      body: 'Google Shopping product feed fails Merchant Center validation.',
                      html_url: 'https://github.com/woocommerce/google-listings-and-ads/issues/712',
                      repository_url: 'https://api.github.com/repos/woocommerce/google-listings-and-ads',
                      comments: 14,
                      reactions: { total_count: 21 },
                    },
                  ],
                }),
                { status: 200 },
              )
            }
            return new Response(JSON.stringify({ items: [] }), { status: 200 })
          }

          if (u.includes('pullpush.io') || u.includes('reddit.com')) {
            return new Response(JSON.stringify({ data: [] }), { status: 200 })
          }

          if (u.includes('rdap.')) {
            return new Response('Not Found', { status: 404 })
          }

          if (u.includes('lite.duckduckgo.com')) {
            if (body.includes('product%20feed%20validator')) {
              return new Response(
                `<a class="result-link" href="https://dictionary.cambridge.org/dictionary/english/product">product</a>
                 <a class="result-link" href="https://www.iciba.com/word?w=product">product</a>
                 <a class="result-link" href="https://dict.cn/product">product</a>`,
                { status: 200 },
              )
            }
            if (body.includes('google%20shopping%20feed%20checker')) {
              return new Response(
                `<a class="result-link" href="https://www.reddit.com/r/ecommerce/1">Google Shopping Feed Checker Reddit</a>
                 <a class="result-link" href="https://medium.com/gmc-tips/shopping-feed-checker">Google Shopping Feed Guide</a>
                 <a class="result-link" href="https://www.quora.com/How-to-check-Google-Shopping-feed">Google Shopping Feed Quora</a>`,
                { status: 200 },
              )
            }
            return new Response(
              `<a class="result-link" href="https://www.reddit.com/r/shopify/1">Catalog Feed Errors Shopify</a>`,
              { status: 200 },
            )
          }

          return new Response('not found', { status: 404 })
        })

        const res = await runCli([
          'discover',
          'brief',
          '--seeds',
          'product feed validator,google shopping feed checker,catalog feed errors',
          '--site-type',
          'tool',
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout)

        const results = env.data.results as Array<Record<string, unknown>>
        const productFeed = results.find((r) => r.seed === 'product feed validator')!
        const catalogFeed = results.find((r) => r.seed === 'catalog feed errors')!
        const shoppingFeed = results.find((r) => r.seed === 'google shopping feed checker')!

        // 1. product feed validator: dictionary SERP must degrade, NOT score weakness 92
        expect(productFeed.serp_degraded).toBe(true)
        expect(productFeed.serp_degradation_reason).toBe('dictionary_or_single_token_fallback')
        expect(productFeed.serp_weakness_score).toBe(0)
        expect(productFeed.recommendation).toBe('watch')
        expect(Array.isArray(productFeed.warnings)).toBe(true)
        expect((productFeed.warnings as string[]).some((w) => /dictionary/i.test(w))).toBe(true)

        // 2. catalog feed errors: jaclose/AXOM#106 & langwatch/langwatch#8553 filtered out!
        expect(catalogFeed.pain_signal_count).toBe(0)
        expect(catalogFeed.filtered_irrelevant_count).toBe(2)
        expect(catalogFeed.top_pain_signals).toEqual([])
        expect((catalogFeed.score_breakdown as { pain_raw_score: number; pain_filtered_irrelevant_count: number })).toMatchObject({
          pain_raw_score: 0,
          pain_filtered_irrelevant_count: 2,
        })
        expect(Number(catalogFeed.opportunity_score)).toBeLessThan(60)

        // 3. google shopping feed checker: genuine issues kept and ranked #1
        expect(shoppingFeed.pain_signal_count).toBe(2)
        expect(shoppingFeed.filtered_irrelevant_count).toBe(0)
        expect(shoppingFeed.serp_degraded).toBe(false)
        expect(env.data.ranked[0].seed).toBe('google shopping feed checker')
        expect(shoppingFeed.score_breakdown).toBeDefined()
      } finally {
        if (prevHome === undefined) delete process.env.AISAAS_HOME_DIR
        else process.env.AISAAS_HOME_DIR = prevHome
      }
    })
  })

  describe('TK-04462d2e81b8: GitHub mega-list repo filter, title/repo primacy, proximity co-occurrence & off-domain collision', () => {
    it('detects and rejects mega-list / awesome-list / student project-list repos like ManojKumarPatnaik/Major-project-list', () => {
      expect(isMegaListOrDirectoryRepo('ManojKumarPatnaik/Major-project-list')).toBe(true)
      expect(isMegaListOrDirectoryRepo('sindresorhus/awesome')).toBe(true)
      expect(isMegaListOrDirectoryRepo('vinta/awesome-python')).toBe(true)
      expect(isMegaListOrDirectoryRepo('EbookFoundation/free-programming-books')).toBe(true)
      expect(isMegaListOrDirectoryRepo('public-apis/public-apis')).toBe(true)
      expect(isMegaListOrDirectoryRepo('Shopify/google-channel')).toBe(false)
      expect(isMegaListOrDirectoryRepo('woocommerce/google-listings-and-ads')).toBe(false)

      const majorProjectRepoForValidator = evaluateGithubRepoRelevance('product feed validator', {
        fullName: 'ManojKumarPatnaik/Major-project-list',
        description: 'Curated list of major student projects including product feed ideas',
      })
      expect(majorProjectRepoForValidator.relevant).toBe(false)
      expect(majorProjectRepoForValidator.reason).toBe('mega_list_or_directory_repo')

      const majorProjectRepoForShopping = evaluateGithubRepoRelevance('google shopping feed checker', {
        fullName: 'ManojKumarPatnaik/Major-project-list',
        description: 'A giant list of major computer science projects',
      })
      expect(majorProjectRepoForShopping.relevant).toBe(false)
      expect(majorProjectRepoForShopping.reason).toBe('mega_list_or_directory_repo')

      const majorProjectIssue = evaluateGithubIssueRelevance('product feed validator', {
        repoSlug: 'ManojKumarPatnaik/Major-project-list',
        title: 'Add product feed validator to project list',
        body: 'Great final year project: product feed validator for students.',
      })
      expect(majorProjectIssue.relevant).toBe(false)
      expect(majorProjectIssue.reason).toBe('mega_list_or_directory_repo')

      const genuineRepo = evaluateGithubRepoRelevance('product feed validator', {
        fullName: 'merchant-ops/product-feed-validator',
        description: 'Validate Google Shopping and Meta product feeds before upload',
        topics: ['google-shopping', 'product-feed', 'ecommerce'],
      })
      expect(genuineRepo.relevant).toBe(true)
      expect(genuineRepo.relevance_score).toBeGreaterThanOrEqual(80)
    })

    it('enforces title/repo/label primacy and tight body proximity window while rejecting scattered mega-body matches', () => {
      // Body-only full phrase with zero domain anchor in title/repo/labels MUST be rejected
      const bodyOnlyUnanchored = evaluateGithubIssueRelevance('product feed validator', {
        repoSlug: 'acme/docs-hub',
        title: 'Quarterly roadmap and documentation cleanup',
        body: 'Someone mentioned building a product feed validator in Q4.',
        labels: [{ name: 'documentation' }],
      })
      expect(bodyOnlyUnanchored.relevant).toBe(false)
      expect(bodyOnlyUnanchored.reason).toBe('no_primary_domain_anchor')

      // One token in title, second token 2000 chars away in giant body MUST be rejected
      const distantBodyScatter = evaluateGithubIssueRelevance('catalog feed errors', {
        repoSlug: 'org/data-platform',
        title: 'Schema catalog migration fails on v3',
        body: `Migration summary for schema catalog tables. ${'lorem ipsum dolor sit amet '.repeat(80)} Unrelated footer note mentioning activity feed errors.`,
        labels: [{ name: 'bug' }],
      })
      expect(distantBodyScatter.relevant).toBe(false)
      expect(distantBodyScatter.reason).toBe('body_tokens_too_distant')

      // Genuine GMC issue with title anchor + tight body co-occurrence MUST still pass
      const tightBodyCooccurrence = evaluateGithubIssueRelevance('catalog feed errors', {
        repoSlug: 'woocommerce/google-listings-and-ads',
        title: 'Google Merchant Center XML feed validation failing for variable products',
        body: 'Syncing our ecommerce product catalog feed causes merchant disapproval errors.',
        labels: [{ name: 'product-feed' }],
      })
      expect(tightBodyCooccurrence.relevant).toBe(true)
    })

    it('rejects podcast RSS feed and Global Issue Memory MCP collisions while retaining genuine GMC/Shopify catalog feed issues', () => {
      const podcastRssIssue = evaluateGithubIssueRelevance('catalog feed errors', {
        repoSlug: 'AntennaPod/AntennaPod',
        title: 'Podcast RSS feed catalog refresh errors',
        body: 'Refreshing podcast RSS feed fails with XML parse errors while updating the episode catalog.',
        labels: [{ name: 'bug' }, { name: 'feed' }],
      })
      expect(podcastRssIssue.relevant).toBe(false)
      expect(podcastRssIssue.reason).toBe('off_domain_feed_collision')

      const mcpMemoryBodyIssue = evaluateGithubIssueRelevance('catalog feed errors', {
        repoSlug: 'agent-ops/issue-memory-mcp',
        title: 'Global Issue Memory MCP',
        body: 'Stores cross-repo issue memory in an MCP server. Syncs tool catalog and event feed errors.',
        labels: [{ name: 'mcp' }],
      })
      expect(mcpMemoryBodyIssue.relevant).toBe(false)
      expect(mcpMemoryBodyIssue.reason).toBe('off_domain_feed_collision')

      const mcpMemoryTitleCollision = evaluateGithubIssueRelevance('catalog feed errors', {
        repoSlug: 'agent-ops/issue-memory-mcp',
        title: 'Global Issue Memory MCP: catalog feed errors on workspace sync',
        body: 'Model Context Protocol memory server fails when ingesting issue catalog feed events.',
        labels: [{ name: 'mcp' }, { name: 'bug' }],
      })
      expect(mcpMemoryTitleCollision.relevant).toBe(false)
      expect(mcpMemoryTitleCollision.reason).toBe('off_domain_feed_collision')

      // Genuine Google Merchant Center RSS 2.0 XML product feed issue has ecommerce context and MUST pass
      const gmcRssXmlFeed = evaluateGithubIssueRelevance('catalog feed errors', {
        repoSlug: 'Shopify/google-channel',
        title: 'Google Merchant Center RSS 2.0 catalog feed errors for missing g:gtin',
        body: 'Shopify Google Shopping product catalog feed XML fails GMC validation when g:gtin or SKU is missing.',
        labels: [{ name: 'google-shopping' }, { name: 'bug' }],
      })
      expect(gmcRssXmlFeed.relevant).toBe(true)
      expect(gmcRssXmlFeed.relevance_score).toBeGreaterThanOrEqual(80)
    })

    it('filters ManojKumarPatnaik/Major-project-list, podcast RSS, and Global Issue Memory MCP inside runPainMining', async () => {
      const seenGithubUrls: string[] = []
      const mockFetch: FetchLike = async (url) => {
        const u = String(url)
        if (u.includes('hn.algolia.com')) {
          return new Response(JSON.stringify({ hits: [] }), { status: 200 })
        }
        if (u.includes('api.github.com/search/repositories')) {
          seenGithubUrls.push(u)
          return new Response(
            JSON.stringify({
              items: [
                {
                  full_name: 'ManojKumarPatnaik/Major-project-list',
                  description: 'A curated list of major projects for students',
                  stargazers_count: 1400,
                  open_issues_count: 25,
                  html_url: 'https://github.com/ManojKumarPatnaik/Major-project-list',
                },
                {
                  full_name: 'merchant-ops/gmc-catalog-feed-checker',
                  description: 'Validate Shopify & Google Merchant Center catalog feed errors',
                  stargazers_count: 85,
                  open_issues_count: 6,
                  html_url: 'https://github.com/merchant-ops/gmc-catalog-feed-checker',
                },
              ],
            }),
            { status: 200 },
          )
        }
        if (u.includes('api.github.com/search/issues')) {
          seenGithubUrls.push(u)
          return new Response(
            JSON.stringify({
              items: [
                {
                  title: 'Podcast RSS feed catalog parse errors',
                  body: 'Podcast RSS feed fails when loading episode catalog.',
                  html_url: 'https://github.com/podcast-app/player/issues/88',
                  repository_url: 'https://api.github.com/repos/podcast-app/player',
                  comments: 42,
                  reactions: { total_count: 12 },
                },
                {
                  title: 'Global Issue Memory MCP',
                  body: 'MCP memory server catalog feed errors in agent memory sync.',
                  html_url: 'https://github.com/agent-ops/issue-memory-mcp/issues/19',
                  repository_url: 'https://api.github.com/repos/agent-ops/issue-memory-mcp',
                  comments: 31,
                  reactions: { total_count: 9 },
                },
                {
                  title: 'Shopify catalog feed errors on missing GTIN in Google Merchant Center',
                  body: 'Product catalog feed rejected by GMC with invalid GTIN errors.',
                  html_url: 'https://github.com/Shopify/google-channel/issues/901',
                  repository_url: 'https://api.github.com/repos/Shopify/google-channel',
                  comments: 22,
                  reactions: { total_count: 17 },
                  labels: [{ name: 'google-shopping' }],
                },
              ],
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }

      const pain = await runPainMining('catalog feed errors', { limit: 6, fetchImpl: mockFetch })
      expect(pain.filtered_irrelevant_count).toBe(3)
      expect(pain.total).toBe(2)
      expect(pain.signals.map((s) => s.url)).toEqual([
        'https://github.com/Shopify/google-channel/issues/901',
        'https://github.com/merchant-ops/gmc-catalog-feed-checker',
      ])
      expect(pain.signals.some((s) => s.url.includes('Major-project-list'))).toBe(false)
      expect(pain.signals.some((s) => s.url.includes('podcast-app/player'))).toBe(false)
      expect(pain.signals.some((s) => s.url.includes('issue-memory-mcp'))).toBe(false)

      const repoSearchUrl = seenGithubUrls.find((u) => u.includes('/search/repositories'))
      expect(repoSearchUrl).toContain('in:name,description')
    })
  })

  describe('TK-64db9d15e90a: unified HN + GitHub relevance & off-domain collision filtering with matched_snippet', () => {
    it('rejects "Show HN: Global Issue Memory MCP" and "hacker-feeds-cli" across HN and GitHub while keeping genuine GMC/Shopify threads with matched_snippet', () => {
      // Exact real-world HN false positive #1 from TK-64db9d15e90a
      const hnGlobalIssueMcp = evaluatePainSignalRelevance('catalog feed errors', {
        source: 'hackernews',
        kind: 'story',
        title: 'Show HN: Global Issue Memory MCP – Stack Overflow for Your Coding Assistant',
        body: 'Persistent cross-project issue memory MCP server for coding assistants.',
        url: 'https://news.ycombinator.com/item?id=49100001',
      })
      expect(hnGlobalIssueMcp.relevant).toBe(false)
      expect(hnGlobalIssueMcp.reason).toBe('off_domain_feed_collision')

      // Even if story_text mentions "catalog" or "feed", MCP/coding-assistant collision without ecommerce context is rejected
      const hnMcpWithBodyWords = evaluatePainSignalRelevance('catalog feed errors', {
        source: 'hackernews',
        kind: 'story',
        title: 'Show HN: Global Issue Memory MCP – Stack Overflow for Your Coding Assistant',
        body: 'Indexes your issue catalog and event feed errors for Claude and Copilot.',
        url: 'https://news.ycombinator.com/item?id=49100002',
      })
      expect(hnMcpWithBodyWords.relevant).toBe(false)
      expect(hnMcpWithBodyWords.reason).toBe('off_domain_feed_collision')

      // Exact real-world false positive #2 from TK-64db9d15e90a: hacker-feeds-cli (HN & GitHub)
      const hnHackerFeeds = evaluatePainSignalRelevance('google shopping feed checker', {
        source: 'hackernews',
        kind: 'story',
        title: 'Show HN: hacker-feeds-cli – read Hacker News and tech feeds from terminal',
        body: 'A fast terminal RSS and news feed checker.',
        url: 'https://github.com/dev/hacker-feeds-cli',
      })
      expect(hnHackerFeeds.relevant).toBe(false)
      expect(hnHackerFeeds.reason).toBe('off_domain_feed_collision')

      const ghHackerFeedsRepo = evaluatePainSignalRelevance('google shopping feed checker', {
        source: 'github',
        kind: 'repo',
        repoSlug: 'dev/hacker-feeds-cli',
        title: 'dev/hacker-feeds-cli',
        body: 'Terminal feed reader CLI for Hacker News and Google News feeds',
        topics: ['cli', 'rss', 'hackernews'],
      })
      expect(ghHackerFeedsRepo.relevant).toBe(false)
      expect(ghHackerFeedsRepo.reason).toBe('off_domain_feed_collision')

      const ghHackerFeedsForProductFeed = evaluatePainSignalRelevance('product feed validator', {
        source: 'github',
        kind: 'repo',
        repoSlug: 'dev/hacker-feeds-cli',
        title: 'dev/hacker-feeds-cli',
        body: 'CLI product for reading Hacker News feeds in your terminal',
      })
      expect(ghHackerFeedsForProductFeed.relevant).toBe(false)
      expect(ghHackerFeedsForProductFeed.reason).toBe('off_domain_feed_collision')

      // Single-word "feed" collision on HN without domain anchor is rejected
      const hnSingleFeedWord = evaluatePainSignalRelevance('catalog feed errors', {
        source: 'hackernews',
        kind: 'story',
        title: 'Ask HN: Best minimal feed design for a personal blog?',
        body: 'Thinking about adding an activity feed.',
      })
      expect(hnSingleFeedWord.relevant).toBe(false)

      // Genuine GMC / Shopify HN story MUST be kept with concise matched_snippet
      const hnGenuineGmc = evaluatePainSignalRelevance('catalog feed errors', {
        source: 'hackernews',
        kind: 'story',
        title: 'Ask HN: How do you debug Shopify catalog feed errors before Google Merchant Center disapprovals?',
        body: 'Our Shopify product catalog feed XML keeps getting rejected by GMC for missing GTINs.',
        url: 'https://news.ycombinator.com/item?id=49100099',
      })
      expect(hnGenuineGmc.relevant).toBe(true)
      expect(hnGenuineGmc.relevance_score).toBeGreaterThanOrEqual(80)
      expect(hnGenuineGmc.matched_snippet).toBeTruthy()
      expect(hnGenuineGmc.matched_snippet).toContain('catalog feed errors')

      // Genuine Google Shopping HN story MUST be kept with matched_snippet
      const hnGenuineShopping = evaluatePainSignalRelevance('google shopping feed checker', {
        source: 'hackernews',
        kind: 'story',
        title: 'Looking for a fast Google Shopping feed checker for Merchant Center XML',
        body: 'Need to validate 50k Shopify SKUs before uploading.',
        url: 'https://news.ycombinator.com/item?id=49100100',
      })
      expect(hnGenuineShopping.relevant).toBe(true)
      expect(hnGenuineShopping.relevance_score).toBeGreaterThanOrEqual(85)
      expect(hnGenuineShopping.matched_snippet).toContain('Google Shopping feed checker')

      // Genuine GitHub issue with body co-occurrence gets a concise body matched_snippet
      const ghGenuineIssue = evaluateGithubIssueRelevance('catalog feed errors', {
        repoSlug: 'woocommerce/google-listings-and-ads',
        title: 'Google Merchant Center XML feed validation failing for variable products',
        body: 'Syncing our ecommerce product catalog feed causes merchant disapproval errors.',
        labels: [{ name: 'product-feed' }],
      })
      expect(ghGenuineIssue.relevant).toBe(true)
      expect(ghGenuineIssue.matched_snippet).toBeTruthy()
      expect(ghGenuineIssue.matched_snippet).toContain('catalog feed')
    })

    it('filters "Show HN: Global Issue Memory MCP" and "hacker-feeds-cli" in runPainMining while returning matched_snippet on kept HN + GitHub signals', async () => {
      const mockFetch: FetchLike = async (url) => {
        const u = String(url)
        if (u.includes('hn.algolia.com')) {
          if (u.includes('catalog%20feed%20errors')) {
            return new Response(
              JSON.stringify({
                hits: [
                  {
                    objectID: 'mcp-1',
                    title: 'Show HN: Global Issue Memory MCP – Stack Overflow for Your Coding Assistant',
                    story_text: '<p>Shared issue memory MCP server for AI coding assistants.</p>',
                    points: 185,
                    num_comments: 62,
                  },
                  {
                    objectID: 'gmc-1',
                    title: 'Ask HN: Best workflow to catch Shopify catalog feed errors before GMC upload?',
                    story_text: '<p>We keep hitting GTIN and price mismatch disapprovals in Google Merchant Center.</p>',
                    points: 44,
                    num_comments: 19,
                  },
                ],
              }),
              { status: 200 },
            )
          }
          if (u.includes('google%20shopping%20feed%20checker')) {
            return new Response(
              JSON.stringify({
                hits: [
                  {
                    objectID: 'hf-1',
                    title: 'Show HN: hacker-feeds-cli – terminal feed reader for Hacker News',
                    url: 'https://github.com/dev/hacker-feeds-cli',
                    points: 120,
                    num_comments: 34,
                  },
                  {
                    objectID: 'gs-1',
                    title: 'Need a fast Google Shopping feed checker for Merchant Center XML errors',
                    points: 31,
                    num_comments: 11,
                  },
                ],
              }),
              { status: 200 },
            )
          }
          return new Response(JSON.stringify({ hits: [] }), { status: 200 })
        }

        if (u.includes('api.github.com/search/repositories')) {
          if (u.includes('google%20shopping%20feed%20checker')) {
            return new Response(
              JSON.stringify({
                items: [
                  {
                    full_name: 'dev/hacker-feeds-cli',
                    description: 'Terminal feed checker CLI for Hacker News and tech RSS feeds',
                    stargazers_count: 340,
                    open_issues_count: 9,
                    html_url: 'https://github.com/dev/hacker-feeds-cli',
                  },
                  {
                    full_name: 'ecom-ops/google-shopping-feed-checker',
                    description: 'Validate Google Shopping Merchant Center XML and CSV product feeds',
                    stargazers_count: 62,
                    open_issues_count: 5,
                    html_url: 'https://github.com/ecom-ops/google-shopping-feed-checker',
                  },
                ],
              }),
              { status: 200 },
            )
          }
          return new Response(JSON.stringify({ items: [] }), { status: 200 })
        }

        if (u.includes('api.github.com/search/issues')) {
          if (u.includes('catalog%20feed%20errors')) {
            return new Response(
              JSON.stringify({
                items: [
                  {
                    title: 'Shopify catalog feed errors when variant SKU lacks GTIN in GMC',
                    body: 'Google Merchant Center flags catalog feed errors for variant products.',
                    html_url: 'https://github.com/Shopify/google-channel/issues/1024',
                    repository_url: 'https://api.github.com/repos/Shopify/google-channel',
                    comments: 16,
                    reactions: { total_count: 20 },
                  },
                ],
              }),
              { status: 200 },
            )
          }
          return new Response(JSON.stringify({ items: [] }), { status: 200 })
        }

        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }

      // Seed 3: "catalog feed errors"
      const catalogPain = await runPainMining('catalog feed errors', { limit: 6, fetchImpl: mockFetch })
      expect(catalogPain.filtered_irrelevant_count).toBe(1)
      expect(catalogPain.total).toBe(2)
      expect(catalogPain.signals.some((s) => s.title.includes('Global Issue Memory MCP'))).toBe(false)
      const keptHnCatalog = catalogPain.signals.find((s) => s.source === 'hackernews')
      const keptGhCatalog = catalogPain.signals.find((s) => s.source === 'github')
      expect(keptHnCatalog?.title).toContain('Shopify catalog feed errors')
      expect(keptHnCatalog?.matched_snippet).toBeTruthy()
      expect(keptHnCatalog?.matched_tokens).toEqual(['catalog', 'feed'])
      expect(keptGhCatalog?.url).toBe('https://github.com/Shopify/google-channel/issues/1024')
      expect(keptGhCatalog?.matched_snippet).toBeTruthy()

      // Seed 2: "google shopping feed checker"
      const shoppingPain = await runPainMining('google shopping feed checker', { limit: 6, fetchImpl: mockFetch })
      expect(shoppingPain.filtered_irrelevant_count).toBe(2)
      expect(shoppingPain.total).toBe(2)
      expect(shoppingPain.signals.some((s) => s.title.includes('hacker-feeds-cli'))).toBe(false)
      expect(shoppingPain.signals.some((s) => s.url.includes('hacker-feeds-cli'))).toBe(false)
      for (const sig of shoppingPain.signals) {
        expect(sig.matched_snippet).toBeTruthy()
        expect(sig.relevance_score).toBeGreaterThanOrEqual(70)
      }
    })
  })
})
