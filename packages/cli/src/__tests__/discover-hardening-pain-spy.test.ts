import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearVaultCredentialCache } from '../core/credential-vault.js'
import {
  assessPainSignalQuality,
  classifyCompetitorMonetizationTier,
  detectWafChallenge,
  evaluateGithubIssueRelevance,
  evaluateGithubRepoRelevance,
  evaluatePainSignalRelevance,
  normalizeAndDedupeSpyUrls,
  runCompetitorSpy,
  runCompetitorSpyBatch,
  runPainMining,
  splitPainQueryOrClauses,
  tokenizeSeedForPain,
  type FetchLike,
} from '../services/discover/index.js'
import { extractGithubComOauthTokenFromHostsYml, stemSimpleToken } from '../services/discover/pain.js'

describe('discover pain.ts hardening', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    clearVaultCredentialCache()
    delete process.env.REDDIT_ACCESS_TOKEN
    delete process.env.GITHUB_TOKEN
    delete process.env.GH_TOKEN
    delete process.env.AISAAS_DASHBOARD_URL
    delete process.env.AISAAS_DASHBOARD_TOKEN
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    clearVaultCredentialCache()
    vi.restoreAllMocks()
  })

  it('supports 3-letter acronyms, 2-letter strong domain terms, and CJK tokenization without false rejection', () => {
    expect(tokenizeSeedForPain('ocr tool').meaningfulTokens).toEqual(['ocr'])
    expect(tokenizeSeedForPain('pdf converter').meaningfulTokens).toEqual(['pdf'])
    expect(tokenizeSeedForPain('seo checker').meaningfulTokens).toEqual(['seo'])
    expect(tokenizeSeedForPain('qr code generator').meaningfulTokens).toEqual(['qr', 'code'])
    expect(tokenizeSeedForPain('ai agent').meaningfulTokens).toEqual(['ai', 'agent'])

    expect(
      evaluateGithubRepoRelevance('ocr tool', {
        fullName: 'acme/receipt-ocr',
        description: 'Fast CLI OCR engine for scanned receipts',
        topics: ['ocr'],
      }).relevant,
    ).toBe(true)

    expect(
      evaluatePainSignalRelevance('pdf converter', {
        source: 'hackernews',
        kind: 'story',
        title: 'Ask HN: Best lightweight PDF converter for batch invoices?',
      }).relevant,
    ).toBe(true)

    expect(
      evaluateGithubIssueRelevance('seo checker', {
        repoSlug: 'acme/site-audit',
        title: 'SEO checker misses canonical tags on paginated pages',
        body: 'Running the seo checker ignores rel=canonical.',
      }).relevant,
    ).toBe(true)

    expect(
      evaluateGithubRepoRelevance('qr code generator', {
        fullName: 'acme/qr-code-studio',
        description: 'Vector SVG QR code maker for restaurant menus',
        topics: ['qr', 'svg'],
      }).relevant,
    ).toBe(true)

    // CJK tokenization & relevance
    const cjkTokens = tokenizeSeedForPain('发票识别工具')
    expect(cjkTokens.meaningfulTokens).toContain('发票识别工具')
    expect(cjkTokens.meaningfulTokens).toContain('发票')
    expect(cjkTokens.meaningfulTokens).toContain('识别')

    const cjkRelevant = evaluatePainSignalRelevance('发票识别工具', {
      source: 'hackernews',
      kind: 'story',
      title: '有没有好用的本地发票识别软件推荐？',
    })
    expect(cjkRelevant.relevant).toBe(true)

    const cjkIrrelevant = evaluatePainSignalRelevance('发票识别工具', {
      source: 'hackernews',
      kind: 'story',
      title: '今天天气不错适合去公园散步',
    })
    expect(cjkIrrelevant.relevant).toBe(false)
  })

  it('fixes OR clause unwrapping, GitHub double-quoting, HN per-clause fanout+dedupe, and quality overlap "or" leak', async () => {
    expect(splitPainQueryOrClauses('("csv deduplicate" OR "email extractor")')).toEqual([
      'csv deduplicate',
      'email extractor',
    ])
    expect(splitPainQueryOrClauses('((ocr tool) OR ("pdf converter"))')).toEqual([
      'ocr tool',
      'pdf converter',
    ])

    // "ai OR ml" must NOT allow unrelated titles containing "or"
    const orLeak = assessPainSignalQuality(
      { source: 'reddit', title: 'Should I adopt a cat or a dog this weekend?' },
      'ai OR ml',
    )
    expect(orLeak.accepted).toBe(false)
    expect(orLeak.reason).toBe('zero_seed_token_overlap')

    const seenHnQueries: string[] = []
    const seenGhUrls: string[] = []
    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u.includes('hn.algolia.com')) {
        const q = new URL(u).searchParams.get('query') ?? ''
        seenHnQueries.push(q)
        if (q === 'csv deduplicate') {
          return new Response(
            JSON.stringify({
              hits: [
                {
                  objectID: 'shared-1',
                  title: 'Ask HN: Best way to csv deduplicate 500k contacts?',
                  points: 45,
                  num_comments: 18,
                },
              ],
            }),
            { status: 200 },
          )
        }
        if (q === 'email extractor') {
          return new Response(
            JSON.stringify({
              hits: [
                // Duplicate objectID from clause 1 should be deduped
                {
                  objectID: 'shared-1',
                  title: 'Ask HN: Best way to csv deduplicate 500k contacts?',
                  points: 45,
                  num_comments: 18,
                },
                {
                  objectID: 'hn-2',
                  title: 'Ask HN: Reliable email extractor for B2B outreach?',
                  points: 32,
                  num_comments: 12,
                },
              ],
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ hits: [] }), { status: 200 })
      }
      if (u.includes('api.github.com')) {
        seenGhUrls.push(decodeURIComponent(u))
        return new Response(JSON.stringify({ items: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }

    const pain = await runPainMining('("csv deduplicate" OR "email extractor")', {
      limit: 6,
      fetchImpl: mockFetch,
    })
    expect(seenHnQueries.sort()).toEqual(['csv deduplicate', 'email extractor'])
    expect(pain.source_status.hackernews).toBe('ok (2)')
    expect(pain.signals).toHaveLength(2)
    for (const ghUrl of seenGhUrls) {
      expect(ghUrl).toContain('("csv deduplicate" OR "email extractor")')
      expect(ghUrl).not.toContain('""')
    }
  })

  it('fixes stemSimpleToken for -se/-che/-ie plurals and normalizes plural stopwords/ambiguous tokens', () => {
    expect(stemSimpleToken('databases')).toBe('database')
    expect(stemSimpleToken('expenses')).toBe('expense')
    expect(stemSimpleToken('licenses')).toBe('license')
    expect(stemSimpleToken('purchases')).toBe('purchase')
    expect(stemSimpleToken('releases')).toBe('release')
    expect(stemSimpleToken('responses')).toBe('response')
    expect(stemSimpleToken('caches')).toBe('cache')
    expect(stemSimpleToken('courses')).toBe('course')
    expect(stemSimpleToken('warehouses')).toBe('warehouse')
    expect(stemSimpleToken('cookies')).toBe('cookie')
    expect(stemSimpleToken('movies')).toBe('movie')
    // Standard -es and -ies still work
    expect(stemSimpleToken('addresses')).toBe('address')
    expect(stemSimpleToken('batches')).toBe('batch')
    expect(stemSimpleToken('categories')).toBe('category')

    // Plural stopwords filtered out
    expect(tokenizeSeedForPain('invoice generators converters calculators').meaningfulTokens).toEqual([
      'invoice',
    ])

    // Plural ambiguous single token rejected when alone
    expect(
      evaluateGithubRepoRelevance('emails', {
        fullName: 'acme/random-emails',
        description: 'Some emails helper',
      }).relevant,
    ).toBe(false)

    // Matched snippet locates stemmed word in body (seed "expenses" matches singular "expense" in body)
    const rel = evaluateGithubIssueRelevance('expenses ledger', {
      repoSlug: 'acme/ledger',
      title: 'Ledger export breaks when VAT column is empty',
      body: 'Background context for finance ops. Our ledger monthly expense export fails when VAT is empty.',
    })
    expect(rel.relevant).toBe(true)
    expect(rel.matched_snippet).toContain('expense')
  })

  it('avoids false noise kills on GitHub prefixes/topics/body and hardens Reddit relevance, oversampling & OAuth 429', async () => {
    const longValidIssueTitle =
      'Google Merchant Center catalog feed errors keep rejecting our Shopify variants when GTIN is omitted on multi-pack bundles and custom regional shipping rules are applied across European storefronts with multi-currency pricing tables and seasonal promotional discounts configured'
    // Raw title is under 300 chars, but with "[issue] Shopify/google-listings-and-ads: " it exceeds 300 chars!
    expect(longValidIssueTitle.length).toBeLessThanOrEqual(300)
    expect(`[issue] Shopify/google-listings-and-ads: ${longValidIssueTitle}`.length).toBeGreaterThan(300)

    const longTopicRepoDesc =
      'Unified commerce automation engine built for agencies managing thousands of SKUs across international channels with scheduled sync, automated schema mapping, error alerting, webhooks, and custom transformation pipelines'
    // Description does not literally contain "gmc" or "gtin", only topics do!

    const seenRedditUrls: string[] = []
    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u.includes('hn.algolia.com')) {
        return new Response(JSON.stringify({ hits: [] }), { status: 200 })
      }
      if (u.includes('api.github.com/search/repositories')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                full_name: 'acme/commerce-sync',
                description: longTopicRepoDesc,
                topics: ['catalog', 'feed', 'ecommerce'],
                stargazers_count: 55,
                open_issues_count: 4,
                html_url: 'https://github.com/acme/commerce-sync',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes('api.github.com/search/issues')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                title: longValidIssueTitle,
                body: 'Shopify Google Shopping catalog feed fails validation.',
                html_url: 'https://github.com/Shopify/google-listings-and-ads/issues/77',
                repository_url: 'https://api.github.com/repos/Shopify/google-listings-and-ads',
                comments: 9,
                reactions: { total_count: 6 },
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes('old.reddit.com')) {
        seenRedditUrls.push(u)
        return new Response(
          JSON.stringify({
            data: {
              children: [
                {
                  // Subreddit name has "catalog" & "feed", but title is totally off-topic -> must be rejected!
                  data: {
                    subreddit: 'catalogfeed',
                    title: 'Weekly off-topic lounge thread',
                    selftext: 'Say hi and share your favorite coffee.',
                    score: 99,
                    num_comments: 40,
                    permalink: '/r/catalogfeed/comments/off1/weekly_lounge/',
                  },
                },
                {
                  // Off-domain podcast RSS collision on Reddit -> must be rejected!
                  data: {
                    subreddit: 'podcasting',
                    title: 'Podcast RSS feed catalog refresh errors',
                    selftext: 'Apple Podcasts RSS feed fails episode catalog sync.',
                    score: 50,
                    num_comments: 15,
                    permalink: '/r/podcasting/comments/pod1/podcast_rss/',
                  },
                },
                {
                  // Genuine ecommerce Reddit post with long valid title (prefix would push >300)
                  data: {
                    subreddit: 'shopify_merchants_community',
                    title: longValidIssueTitle,
                    selftext: 'Looking for a catalog feed checker before uploading to Google Merchant Center.',
                    score: 34,
                    num_comments: 12,
                    permalink: '/r/shopify_merchants_community/comments/ok1/gmc_catalog/',
                  },
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      return new Response('Not Found', { status: 404 })
    }

    const pain = await runPainMining('catalog feed errors', { limit: 6, fetchImpl: mockFetch })
    // Oversampled limit*2 = 12
    expect(seenRedditUrls[0]).toContain('limit=12')
    expect(pain.signals.some((s) => s.url.includes('acme/commerce-sync'))).toBe(true)
    expect(pain.signals.some((s) => s.url.includes('Shopify/google-listings-and-ads/issues/77'))).toBe(true)
    expect(pain.signals.some((s) => s.url.includes('/comments/ok1/'))).toBe(true)
    expect(pain.signals.some((s) => s.url.includes('/comments/off1/'))).toBe(false)
    expect(pain.signals.some((s) => s.url.includes('/comments/pod1/'))).toBe(false)

    // OAuth HTTP 429 must report rate limiting, NOT "configure REDDIT_ACCESS_TOKEN"
    process.env.REDDIT_ACCESS_TOKEN = 'valid-oauth-tok'
    const rateLimitedFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u.includes('hn.algolia.com')) return new Response(JSON.stringify({ hits: [] }), { status: 200 })
      if (u.includes('api.github.com')) return new Response(JSON.stringify({ items: [] }), { status: 200 })
      if (u.includes('oauth.reddit.com')) return new Response('Too Many Requests', { status: 429 })
      return new Response('Forbidden', { status: 403 })
    }
    const rlPain = await runPainMining('invoice pdf', { limit: 5, fetchImpl: rateLimitedFetch })
    expect(rlPain.source_status.reddit).toContain('429')
    expect(rlPain.source_status.reddit).toMatch(/rate-limited/i)
    expect(rlPain.source_status.reddit).not.toContain('configure REDDIT_ACCESS_TOKEN')
  })

  it('classifies user_pain vs supply_repo (Show HN + directory spam) and ranks real user_pain above high-star supply repos', async () => {
    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u.includes('hn.algolia.com')) {
        return new Response(
          JSON.stringify({
            hits: [
              {
                objectID: 'hn-show',
                title: 'Show HN: Fast OCR tool I built in Rust',
                url: 'https://github.com/dev/rust-ocr-tool',
                points: 450,
                num_comments: 90,
              },
              {
                objectID: 'hn-ask',
                title: 'Ask HN: Why do OCR tools still fail on skewed medical invoices?',
                points: 35,
                num_comments: 22,
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes('api.github.com/search/repositories')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                full_name: 'dev/rust-ocr-tool',
                description: 'Fast OCR tool built in Rust',
                stargazers_count: 8500,
                open_issues_count: 120,
                html_url: 'https://github.com/dev/rust-ocr-tool/', // duplicate URL of Show HN!
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes('api.github.com/search/issues')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                title: 'Directory suggestion: Add MyOcrTool to OCR tool list',
                body: 'Please add our OCR tool to the directory.',
                html_url: 'https://github.com/org/ocr-hub/issues/10',
                repository_url: 'https://api.github.com/repos/org/ocr-hub',
                comments: 50,
                reactions: { total_count: 40 },
              },
              {
                title: 'OCR tool crashes on multi-page scanned PDFs',
                body: 'Real user bug report on multi-page OCR tool batch runs.',
                html_url: 'https://github.com/org/ocr-cli/issues/42',
                repository_url: 'https://api.github.com/repos/org/ocr-cli',
                comments: 12,
                reactions: { total_count: 8 },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }

    const pain = await runPainMining('ocr tool', { limit: 8, fetchImpl: mockFetch })
    // Cross-source URL dedupe collapses https://github.com/dev/rust-ocr-tool and https://github.com/dev/rust-ocr-tool/
    const rustRepoHits = pain.signals.filter((s) => s.url.includes('dev/rust-ocr-tool'))
    expect(rustRepoHits).toHaveLength(1)
    expect(rustRepoHits[0].signal_kind).toBe('supply_repo')

    const dirSpam = pain.signals.find((s) => s.url.includes('org/ocr-hub/issues/10'))
    expect(dirSpam?.signal_kind).toBe('supply_repo')

    // All user_pain signals must rank BEFORE all supply_repo signals (even 8500-star repo!)
    const firstSupplyIdx = pain.signals.findIndex((s) => s.signal_kind === 'supply_repo')
    const lastUserPainIdx = pain.signals.map((s) => s.signal_kind).lastIndexOf('user_pain')
    expect(lastUserPainIdx).toBeGreaterThanOrEqual(0)
    expect(firstSupplyIdx).toBeGreaterThan(lastUserPainIdx)
  })

  it('isolates github.com oauth_token in gh/hosts.yml, reports GitHub partial degradation, and keeps retail/inventory feed symmetry', async () => {
    const gheOnlyYml = `ghe.corp.internal:\n    oauth_token: ghp_INTERNAL_SECRET\n    user: corp\n`
    expect(extractGithubComOauthTokenFromHostsYml(gheOnlyYml)).toBeUndefined()

    const mixedYml = `ghe.corp.internal:\n    oauth_token: ghp_INTERNAL_SECRET\ngithub.com:\n    user: publicuser\n    oauth_token: ghp_PUBLIC_OK\n`
    expect(extractGithubComOauthTokenFromHostsYml(mixedYml)).toBe('ghp_PUBLIC_OK')

    // Retail/inventory/marketplace/store ecommerce context symmetry
    const retailFeed = evaluateGithubIssueRelevance('retail inventory feed', {
      repoSlug: 'acme/retail-sync',
      title: 'Retail inventory feed RSS XML export fails on out-of-stock SKUs',
      body: 'Our retail store marketplace inventory feed rejects items without price.',
    })
    expect(retailFeed.relevant).toBe(true)

    // GitHub half-failure observability: repos 200, issues 403 -> partial status
    const partialFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u.includes('hn.algolia.com')) return new Response(JSON.stringify({ hits: [] }), { status: 200 })
      if (u.includes('api.github.com/search/repositories')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                full_name: 'acme/ocr-engine',
                description: 'Fast OCR tool',
                stargazers_count: 50,
                open_issues_count: 2,
                html_url: 'https://github.com/acme/ocr-engine',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes('api.github.com/search/issues')) {
        return new Response('Rate limit exceeded', { status: 403 })
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }
    const partial = await runPainMining('ocr tool', { limit: 5, fetchImpl: partialFetch })
    expect(partial.source_status.github).toBe('partial: repos=1, issues=degraded (HTTP 403)')
  })
})

describe('discover spy.ts hardening', () => {
  it('marks non-WAF HTTP 4xx/5xx as unverified in single mode and ok: false in batch mode', async () => {
    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u.startsWith('https://missing.example')) {
        return new Response('<html><head><title>404 Page Not Found</title></head><body><h1>Not Found</h1></body></html>', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        })
      }
      if (u.startsWith('https://broken.example')) {
        return new Response('<html><head><title>502 Bad Gateway</title></head><body><h1>Bad Gateway</h1></body></html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        })
      }
      if (u === 'https://ok.example/' || u === 'https://ok.example') {
        return new Response('<html><head><title>Valid SaaS</title></head><body><h1>Valid SaaS</h1><p>Pro $29/mo</p></body></html>', {
          status: 200,
        })
      }
      return new Response('Not Found', { status: 404 })
    }

    const r404 = await runCompetitorSpy('https://missing.example', { fetchImpl: mockFetch })
    expect(r404.http_status).toBe(404)
    expect(r404.blocked_by_waf).toBe(false)
    expect(r404.unverified).toBe(true)
    expect(r404.title).toBeNull()
    expect(r404.h1).toBeNull()
    expect(r404.seo_geo).toBeNull()
    expect(r404.pricing_signals).toBeNull()

    const batch = await runCompetitorSpyBatch(
      ['https://ok.example', 'https://missing.example', 'https://broken.example'],
      { fetchImpl: mockFetch },
    )
    expect(batch.succeeded).toBe(1)
    expect(batch.failed).toBe(2)
    expect(batch.results.find((r) => r.url === 'https://missing.example')).toMatchObject({
      ok: false,
      error: 'HTTP 404',
    })
    expect(batch.results.find((r) => r.url === 'https://broken.example')).toMatchObject({
      ok: false,
      error: 'HTTP 502',
    })
    expect(batch.comparison.titles).toHaveLength(1)
    expect(batch.comparison.avg_title_length).toBe('Valid SaaS'.length)
  })

  it('does not false-positive HTTP 200 pages with CF jsd script, x-datadome: protected, Turnstile, or AWS WAF SDK', () => {
    const cfJsdHtml = `<!doctype html><html><head><title>Healthy SaaS</title></head><body><h1>Build Faster</h1><p>A normal landing page with Cloudflare invisible JS detection.</p><script src="/cdn-cgi/challenge-platform/h/b/scripts/jsd/main.js"></script></body></html>`
    expect(
      detectWafChallenge(200, new Headers({ server: 'cloudflare', 'cf-ray': '1234-SJC' }), 'Healthy SaaS', cfJsdHtml)
        .blocked,
    ).toBe(false)

    const datadomeHtml = `<!doctype html><html><head><title>Healthy Store</title></head><body><h1>Shop Catalog</h1><p>Welcome to our catalog.</p></body></html>`
    expect(
      detectWafChallenge(200, new Headers({ 'x-datadome': 'protected' }), 'Healthy Store', datadomeHtml).blocked,
    ).toBe(false)

    const turnstileAwsHtml = `<!doctype html><html><head><title>Login Portal</title><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script><script src="https://abc.awswaf.com/jsapi.js"></script></head><body><main><h1>Sign in</h1><p>Sign in to your account to manage subscriptions and billing.</p></main></body></html>`
    expect(detectWafChallenge(200, new Headers(), 'Login Portal', turnstileAwsHtml).blocked).toBe(false)

    // Real HTTP 200 challenge interstitials ARE still caught
    const real200Challenge = `<html><head><title>Just a moment...</title></head><body><form id="challenge-form">Verify you are human</form></body></html>`
    expect(
      detectWafChallenge(200, new Headers({ server: 'cloudflare' }), 'Just a moment...', real200Challenge).blocked,
    ).toBe(true)

    // HTTP 403 DataDome block IS caught
    expect(
      detectWafChallenge(403, new Headers({ 'x-datadome': 'protected' }), 'Forbidden', '<html>Access denied</html>')
        .blocked,
    ).toBe(true)
  })

  it('rejects SPA 200 HTML and comment-only /ads.txt without misclassifying as ad_only', async () => {
    const spaAdsFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u.endsWith('/ads.txt')) {
        return new Response(
          '<!doctype html><html><body><script>const x = "google.com, pub-123, DIRECT";</script></body></html>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      }
      if (u === 'https://spa.example/' || u === 'https://spa.example') {
        return new Response('<html><head><title>Acme Docs</title></head><body><h1>API Documentation</h1></body></html>', {
          status: 200,
        })
      }
      return new Response('Not Found', { status: 404 })
    }

    const spaRep = await runCompetitorSpy('https://spa.example', { fetchImpl: spaAdsFetch })
    expect(spaRep.ads_txt_entries).toBe(0)
    expect(spaRep.monetization).toEqual([])
    expect(spaRep.monetization_tier).toBe('unknown')
    expect(spaRep.free_utility_threat).toBe(false)

    const commentAdsFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u.endsWith('/ads.txt')) {
        return new Response('\uFEFF# google.com, pub-99999, DIRECT\n# mediavine.com, 123, RESELLER\nnot valid line\n', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        })
      }
      if (u === 'https://comments.example/' || u === 'https://comments.example') {
        return new Response('<html><head><title>Company Blog</title></head><body><h1>Engineering Blog</h1></body></html>', {
          status: 200,
        })
      }
      return new Response('Not Found', { status: 404 })
    }

    const commentRep = await runCompetitorSpy('https://comments.example', { fetchImpl: commentAdsFetch })
    expect(commentRep.ads_txt_entries).toBe(0)
    expect(commentRep.monetization).toEqual([])
  })

  it('tracks redirect final res.url for same-origin pricing discovery, merges CSR /pricing with SSR homepage, and handles /plans + unquoted href', async () => {
    const fetchedUrls: string[] = []
    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      fetchedUrls.push(u)
      if (u === 'https://apex.example/' || u === 'https://apex.example') {
        const res = new Response(
          `<!doctype html><html><head><title>Apex SaaS</title></head><body>
            <h1>Apex Platform</h1>
            <a href="/blog/pricing-announcement">Blog</a>
            <a href=/plans>Plans</a>
            <a href="/pro">Pro</a>
            <p>Starter Plan $29/mo billed monthly</p>
          </body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
        Object.defineProperty(res, 'url', { value: 'https://www.apex.example/' })
        return res
      }
      if (u === 'https://www.apex.example/plans') {
        // Empty CSR shell pricing page -> must merge with homepage SSR "$29/mo" instead of wiping it!
        return new Response('<!doctype html><html><head><title>Plans</title></head><body><div id="root"></div></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
      }
      return new Response('Not Found', { status: 404 })
    }

    const rep = await runCompetitorSpy('https://apex.example', { fetchImpl: mockFetch })
    expect(rep.origin).toBe('https://www.apex.example')
    expect(fetchedUrls).toContain('https://www.apex.example/plans')
    expect(fetchedUrls).not.toContain('https://www.apex.example/blog/pricing-announcement')
    expect(rep.pricing_signals?.pricing_page_fetched).toBe(true)
    expect(rep.pricing_signals?.detected_prices).toContain('$29/mo')
    expect(rep.pricing_signals?.has_subscription).toBe(true)
    expect(rep.monetization_tier).toBe('paid_saas')
  })

  it('tightens homepage price/credits/provider extraction and flags free incumbent killers even with Pro tiers', async () => {
    // 1. Marketing copy with "Save $500", "$10M funding", "100 free credits", prose mentioning paddle.com/polar.sh
    const marketingFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u === 'https://blog-demo.example/' || u === 'https://blog-demo.example') {
        return new Response(
          `<!doctype html><html><head><title>FinOps Engineering Blog</title></head><body>
            <h1>How We Raised $10M Series A Funding</h1>
            <p>Save $500 on your monthly cloud bills. Example: $350,000 mortgage calculation.</p>
            <p>Sign up to get 100 free credits in our sandbox. We compared paddle.com and polar.sh in this guide.</p>
          </body></html>`,
          { status: 200 },
        )
      }
      return new Response('Not Found', { status: 404 })
    }

    const blogRep = await runCompetitorSpy('https://blog-demo.example', { fetchImpl: marketingFetch })
    expect(blogRep.pricing_signals?.detected_prices).toEqual([])
    expect(blogRep.pricing_signals?.has_payg_credits).toBe(false)
    expect(blogRep.pricing_signals?.billing_providers).toEqual([])
    expect(blogRep.monetization).toEqual([])

    // 2. Smallpdf / iLovePDF / Canva / OmniCalculator with Pro pricing MUST set free_utility_threat: true!
    const smallpdfFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u === 'https://smallpdf.com/' || u === 'https://smallpdf.com') {
        return new Response(
          `<html><head><title>Smallpdf.com - Free PDF Tools</title></head><body><h1>We make PDF easy</h1><a href="/pricing">Pricing</a></body></html>`,
          { status: 200 },
        )
      }
      if (u === 'https://smallpdf.com/pricing') {
        return new Response(
          `<html><body><h1>Plans</h1><p>Pro $12/mo billed monthly</p><p>Enterprise custom pricing</p></body></html>`,
          { status: 200 },
        )
      }
      return new Response('Not Found', { status: 404 })
    }
    const smallpdfRep = await runCompetitorSpy('https://smallpdf.com', { fetchImpl: smallpdfFetch })
    expect(smallpdfRep.monetization_tier).toBe('paid_saas')
    expect(smallpdfRep.free_utility_threat).toBe(true)

    // Direct classification checks for blogs/docs vs free online tools vs free incumbents
    const plainDocs = classifyCompetitorMonetizationTier({
      url: 'https://docs.acme.example',
      http_status: 200,
      blocked_by_waf: false,
      unverified: false,
      title: 'Acme Developer Documentation',
      h1: 'Getting Started',
      monetization: [],
      ads_txt_entries: 0,
      pricing_signals: {
        pricing_url: null,
        pricing_page_fetched: false,
        pricing_http_status: null,
        billing_providers: [],
        models: [],
        has_free_tier: false,
        has_subscription: false,
        has_payg_credits: false,
        has_enterprise: false,
        detected_prices: [],
      },
      seo_geo: {
        has_robots_txt: true,
        has_llms_txt: true,
        has_sitemap_in_robots: false,
        has_sitemap_xml: false,
        sitemap_url_count: 0,
        is_sitemap_index: false,
        has_canonical: true,
        has_pricing_link: false,
        jsonld_types: ['WebSite'],
      },
    })
    expect(plainDocs).toEqual({ monetization_tier: 'unknown', free_utility_threat: false })

    const freeTool = classifyCompetitorMonetizationTier({
      url: 'https://quickcalc.example',
      http_status: 200,
      blocked_by_waf: false,
      unverified: false,
      title: 'Free Online Mortgage Calculator',
      h1: 'Calculate Payments Free Online',
      monetization: [],
      ads_txt_entries: 0,
      pricing_signals: null,
      seo_geo: {
        has_robots_txt: true,
        has_llms_txt: false,
        has_sitemap_in_robots: false,
        has_sitemap_xml: false,
        sitemap_url_count: 0,
        is_sitemap_index: false,
        has_canonical: true,
        has_pricing_link: false,
        jsonld_types: [],
      },
    })
    expect(freeTool).toEqual({ monetization_tier: 'free_lead_magnet', free_utility_threat: true })
  })

  it('handles BOM/comments/namespaces in robots/llms/sitemap, public suffixes, nested JSON-LD, #hash dedupe, and batch denominators', async () => {
    // #hash stripping & dedupe
    expect(
      normalizeAndDedupeSpyUrls([
        'https://alpha.example#pricing',
        'https://alpha.example',
        'https://beta.example/docs#intro',
      ]),
    ).toEqual(['https://alpha.example', 'https://beta.example/docs'])

    const fetchedUrls: string[] = []
    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      fetchedUrls.push(u)
      if (u === 'https://tenant-a.vercel.app/' || u === 'https://tenant-a.vercel.app') {
        return new Response(
          `<!doctype html><html><head><title>Tenant A</title>
            <script type="application/ld+json">{
              "@type": "WebPage",
              "mainEntity": {
                "@type": "FAQPage",
                "offers": { "@type": "Offer", "price": "19" }
              },
              "itemListElement": [{ "@type": "ListItem", "item": { "@type": "SoftwareApplication" } }]
            }</script>
          </head><body><h1>Tenant A</h1></body></html>`,
          { status: 200 },
        )
      }
      if (u === 'https://tenant-a.vercel.app/robots.txt') {
        return new Response(
          '\uFEFFUser-agent: *\nSitemap: https://evil-tenant.vercel.app/sitemap.xml\nSitemap: https://tenant-a.vercel.app/sitemap-alt.xml\n',
          { status: 200, headers: { 'content-type': 'text/plain' } },
        )
      }
      if (u === 'https://tenant-a.vercel.app/sitemap-alt.xml') {
        return new Response(
          `\uFEFF<?xml version="1.0"?><sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9">
            <!-- <sm:url><sm:loc>https://tenant-a.vercel.app/commented-out</sm:loc></sm:url> -->
            <sm:url><sm:loc>https://tenant-a.vercel.app/</sm:loc></sm:url>
            <sm:url><sm:loc>https://tenant-a.vercel.app/features</sm:loc></sm:url>
            <sm:url><sm:loc>https://tenant-a.vercel.app/pricing</sm:loc></sm:url>
          </sm:urlset>`,
          { status: 200, headers: { 'content-type': 'application/xml' } },
        )
      }
      if (u === 'https://tenant-a.vercel.app/llms.txt') {
        return new Response('{"error":"not_found"}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (u === 'https://index-site.example/' || u === 'https://index-site.example') {
        // Page without <title> and with a sitemapindex
        return new Response('<html><body><h1>No Title Site</h1></body></html>', { status: 200 })
      }
      if (u === 'https://index-site.example/sitemap.xml') {
        return new Response(
          '<sitemapindex><sitemap><loc>https://index-site.example/s1.xml</loc></sitemap></sitemapindex>',
          { status: 200 },
        )
      }
      return new Response('Not Found', { status: 404 })
    }

    const batch = await runCompetitorSpyBatch(
      ['https://tenant-a.vercel.app', 'https://index-site.example'],
      { fetchImpl: mockFetch },
    )
    expect(fetchedUrls.some((u) => u.includes('evil-tenant.vercel.app'))).toBe(false)
    expect(fetchedUrls).toContain('https://tenant-a.vercel.app/sitemap-alt.xml')

    const tenantA = batch.results.find((r) => r.url === 'https://tenant-a.vercel.app')?.data
    expect(tenantA?.seo_geo?.has_robots_txt).toBe(true)
    expect(tenantA?.seo_geo?.has_llms_txt).toBe(false) // JSON rejected
    expect(tenantA?.seo_geo?.has_sitemap_xml).toBe(true)
    expect(tenantA?.seo_geo?.sitemap_url_count).toBe(3) // comment stripped, <sm:loc> counted
    expect(tenantA?.seo_geo?.jsonld_types).toEqual(
      expect.arrayContaining(['WebPage', 'FAQPage', 'Offer', 'ListItem', 'SoftwareApplication']),
    )

    // avg_sitemap_url_count denominator excludes index-site (is_sitemap_index: true) -> 3 / 1 = 3
    expect(batch.comparison.seo_geo_coverage.avg_sitemap_url_count).toBe(3)
    // avg_title_length denominator excludes index-site (title: null) -> 'Tenant A'.length / 1 = 8
    expect(batch.comparison.avg_title_length).toBe('Tenant A'.length)
  })

  it('rejects WAF-blocked pricing page without marking pricing_page_fetched and cancels unread auxiliary response bodies on early return', async () => {
    const cancelSpy = vi.fn(async () => {})
    const makeCancelableResponse = (body: string, status: number, headers?: Record<string, string>) => {
      const res = new Response(body, { status, headers })
      const bodyObj = res.body
      if (bodyObj) {
        vi.spyOn(bodyObj, 'cancel').mockImplementation(cancelSpy)
      }
      return res
    }

    // 1. Early return on HTTP 404 cancels auxiliary responses
    const earlyReturnFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u === 'https://gone.example/' || u === 'https://gone.example') {
        return new Response('<html><title>404</title></html>', { status: 404 })
      }
      return makeCancelableResponse('aux-body', 200)
    }
    const goneRep = await runCompetitorSpy('https://gone.example', { fetchImpl: earlyReturnFetch })
    expect(goneRep.unverified).toBe(true)
    expect(cancelSpy).toHaveBeenCalledTimes(4)

    // 2. Pricing page blocked by WAF is not marked pricing_page_fetched
    const wafPricingFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u === 'https://waf-price.example/' || u === 'https://waf-price.example') {
        return new Response(
          '<html><head><title>Acme Tool</title></head><body><h1>Acme Tool</h1><a href="/pricing">Pricing</a></body></html>',
          { status: 200 },
        )
      }
      if (u === 'https://waf-price.example/pricing') {
        return new Response(
          '<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={};</script></body></html>',
          { status: 200, headers: { server: 'cloudflare', 'cf-ray': 'abc' } },
        )
      }
      return new Response('Not Found', { status: 404 })
    }
    const wafPriceRep = await runCompetitorSpy('https://waf-price.example', { fetchImpl: wafPricingFetch })
    expect(wafPriceRep.pricing_signals?.pricing_page_fetched).toBe(false)
    expect(wafPriceRep.monetization_tier).toBe('unknown')
  })
})
