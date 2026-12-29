import { describe, expect, it, vi } from 'vitest'
import { readJsonWithAbort, readTruncatedText } from '../_internal.js'
import {
  AI_CRAWLERS,
  auditRawSchemaAndGeo,
  auditRobotsTxt,
  auditUrlSchemaAndGeo,
  contrastRatio,
  evaluateWcagContrast,
  evaluateWcagHtml,
  extractRawJsonLdScriptBlocks,
  fetchPublicHtmlForWcag,
  generateWcagPatchForRule,
  parseCssColor,
  parseHreflangLinks,
  passesWcagAA,
  passesWcagAAA,
  relativeLuminance,
  runWcagScan,
  safeFetchText,
  synthesizeGroundedRepair,
  validateHreflangHtml,
  validateJsonLdBlocks,
  validateLlmsTxt,
  validateSitemapXml,
} from '../site-audit.js'
import { SsrfBlockedError } from '../web.js'

function mockResponse(
  body: string,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(body, {
    status: init.status ?? 200,
    headers: { 'content-type': 'text/html; charset=utf-8', ...(init.headers ?? {}) },
  })
}

describe('@aisaaskit/extractors/site-audit — Schema.org & GEO engine', () => {
  it('validates @graph and nested Rich Results entities across supported types', () => {
    const graphBlock = JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'TechArticle',
          headline: 'Edge SSR Architecture',
          author: { '@type': 'Person', name: 'Ada Lovelace' },
          datePublished: '2026-05-01',
          publisher: {
            '@type': 'Organization',
            name: 'Acme Engineering',
            url: 'https://acme.example',
          },
        },
        {
          '@type': 'FAQPage',
          mainEntity: [
            {
              '@type': 'Question',
              name: 'Does it work on Workers?',
              acceptedAnswer: { '@type': 'Answer', text: 'Yes, zero Node dependencies.' },
            },
          ],
        },
        {
          '@type': 'Product',
          name: 'Widget Pro',
          offers: {
            '@type': 'Offer',
            price: '49.00',
            priceCurrency: 'USD',
            availability: 'https://schema.org/InStock',
          },
        },
        {
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://acme.example/' },
          ],
        },
        {
          '@type': 'HowTo',
          name: 'Deploy to Edge',
          step: [{ '@type': 'HowToStep', text: 'Run deploy command.' }],
        },
      ],
    })

    const res = validateJsonLdBlocks([graphBlock])
    expect(res.richResultsEligible).toEqual(
      expect.arrayContaining([
        'TechArticle',
        'Organization',
        'FAQPage',
        'Product',
        'BreadcrumbList',
        'HowTo',
      ]),
    )
    expect(res.issues.filter((i) => i.severity === 'error')).toHaveLength(0)
    expect(res.schemaScore).toBeGreaterThanOrEqual(80)
  })

  it('flags invalid JSON syntax, missing @context, and missing nested Rich Result fields', () => {
    const brokenProduct = JSON.stringify({
      '@type': 'Product',
      name: 'Incomplete Widget',
      offers: [{ '@type': 'Offer' }],
    })
    const res = validateJsonLdBlocks(['{ broken json', brokenProduct])
    const ids = res.issues.map((i) => i.id)
    expect(ids).toContain('jsonld-syntax-error-0')
    expect(ids).toContain('jsonld-context-missing-1')
    expect(ids).toContain('product-offer-0-price')
    expect(ids).toContain('product-offer-0-currency')
    expect(res.richResultsEligible).not.toContain('Product')
  })

  it('audits /llms.txt spec compliance, SPA HTML fallback, and token budget', () => {
    const valid = [
      '# Acme Docs',
      '> Fast developer documentation for Acme APIs.',
      '## Getting Started',
      '- [Quickstart](https://acme.example/docs/start): Setup in 2 minutes',
      '- [Auth](https://acme.example/docs/auth): Token authentication',
      '## Reference',
      '- [API](https://acme.example/docs/api): REST endpoints',
    ].join('\n')
    const ok = validateLlmsTxt(valid, 'https://acme.example/llms.txt', 200)
    expect(ok.found).toBe(true)
    expect(ok.score).toBe(100)
    expect(ok.has_h1).toBe(true)
    expect(ok.has_blockquote).toBe(true)
    expect(ok.section_count).toBe(2)
    expect(ok.link_count).toBe(3)

    const spaFallback = validateLlmsTxt('<!DOCTYPE html><html><body>SPA</body></html>', undefined, 200)
    expect(spaFallback.found).toBe(false)
    expect(spaFallback.issues.some((i) => i.id === 'llms-html-fallback')).toBe(true)

    const oversized = `# Big\n> Desc\n## A\n## B\n${'word '.repeat(7000)}\n- [1](https://a.test/1)\n- [2](https://a.test/2)\n- [3](https://a.test/3)`
    const overRes = validateLlmsTxt(oversized)
    expect(overRes.issues.some((i) => i.id === 'llms-too-long')).toBe(true)
  })

  it('audits /robots.txt policies across all 6 AI crawlers', () => {
    expect(AI_CRAWLERS).toHaveLength(6)
    const robots = [
      'User-agent: *',
      'Allow: /',
      '',
      'User-agent: GPTBot',
      'Disallow: /',
      '',
      'User-agent: CCBot',
      'Disallow: /',
      '',
      'Sitemap: https://acme.example/sitemap.xml',
    ].join('\n')

    const audit = auditRobotsTxt(robots, 'https://acme.example/robots.txt', 200)
    expect(audit.found).toBe(true)
    expect(audit.sitemaps).toEqual(['https://acme.example/sitemap.xml'])
    expect(audit.blocked_ai_count).toBe(2)
    expect(audit.allowed_ai_count).toBe(4)
    expect(audit.ai_crawlers.find((c) => c.bot === 'GPTBot')?.status).toBe('blocked')
    expect(audit.ai_crawlers.find((c) => c.bot === 'ClaudeBot')?.status).toBe('allowed')
    expect(audit.ai_crawlers.find((c) => c.bot === 'OAI-SearchBot')?.status).toBe('allowed')
    expect(audit.ai_crawlers.find((c) => c.bot === 'PerplexityBot')?.status).toBe('allowed')
    expect(audit.ai_crawlers.find((c) => c.bot === 'Google-Extended')?.status).toBe('allowed')
    expect(audit.ai_crawlers.find((c) => c.bot === 'CCBot')?.status).toBe('blocked')
  })

  it('validates XML sitemaps including duplicates, non-HTTPS, and lastmod formatting', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url><loc>https://acme.example/</loc><lastmod>2026-12-01</lastmod></url>
  <url><loc>https://acme.example/</loc><lastmod>not-a-date</lastmod></url>
  <url><loc>http://acme.example/legacy</loc></url>
</urlset>`
    const audit = validateSitemapXml(xml, 'https://acme.example/sitemap.xml', 200)
    expect(audit.kind).toBe('urlset')
    expect(audit.has_image_namespace).toBe(true)
    expect(audit.duplicate_count).toBe(1)
    expect(audit.non_https_count).toBe(1)
    expect(audit.issues.map((i) => i.id)).toEqual(
      expect.arrayContaining(['sitemap-duplicates', 'sitemap-non-https', 'sitemap-invalid-lastmod']),
    )
  })

  it('audits hreflang BCP-47, self-ref, x-default, and reciprocal links with mocked fetch', async () => {
    const enHtml = `<!doctype html><html><head>
      <link rel="alternate" hreflang="en" href="https://acme.example/en" />
      <link rel="alternate" hreflang="es" href="https://acme.example/es" />
      <link rel="alternate" hreflang="x-default" href="https://acme.example/en" />
    </head></html>`

    const esHtmlMissingReturn = `<!doctype html><html><head>
      <link rel="alternate" hreflang="es" href="https://acme.example/es" />
    </head></html>`

    expect(parseHreflangLinks(enHtml, 'https://acme.example/en')).toHaveLength(3)

    const audit = await validateHreflangHtml(enHtml, 'https://acme.example/en', {
      checkReciprocal: true,
      fetchImpl: async (url) => {
        if (String(url) === 'https://acme.example/es') {
          return mockResponse(esHtmlMissingReturn)
        }
        return mockResponse('', { status: 404 })
      },
    })

    expect(audit.has_self_reference).toBe(true)
    expect(audit.has_x_default).toBe(true)
    expect(audit.invalid_codes).toEqual([])
    expect(audit.issues.some((i) => i.id === 'hreflang-missing-return-es')).toBe(true)
  })

  it('synthesizes strictly DOM-grounded JSON-LD/llms.txt patches with missing_dom_facts (zero hallucination)', () => {
    const partialArticle = validateJsonLdBlocks([
      JSON.stringify({ '@context': 'https://schema.org', '@type': 'Article' }),
    ])
    const repair = synthesizeGroundedRepair({
      url: 'https://acme.example/blog/edge',
      title: 'Edge Computing Guide',
      description: 'Deterministic benchmarks for edge runtimes.',
      ogImage: 'https://acme.example/og.png',
      headings: [
        { level: 1, text: 'Edge Computing Guide' },
        { level: 2, text: 'Benchmarks' },
      ],
      links: [{ href: 'https://acme.example/docs', text: 'Docs' }],
      existingEntities: partialArticle.entities,
    })

    expect(repair.grounded).toBe(true)
    // Populated from verified DOM title
    expect(repair.jsonld_patch.headline).toBe('Edge Computing Guide')
    // Never fabricates author or datePublished
    expect(repair.jsonld_patch.author).toBeUndefined()
    expect(repair.jsonld_patch.datePublished).toBeUndefined()
    const missingFields = repair.missing_dom_facts.map((f) => f.field)
    expect(missingFields).toEqual(expect.arrayContaining(['author', 'datePublished']))
    expect(repair.llms_txt_draft).toContain('# Edge Computing Guide')
    expect(repair.llms_txt_draft).toContain('[Docs](https://acme.example/docs)')
  })

  it('runs end-to-end URL audit with mocked fetch, manual redirects, and SSRF protection', async () => {
    const seenRedirects: Array<RequestRedirect | undefined> = []
    const html = `<!doctype html>
<html lang="en">
<head>
  <title>Acme Cloud — Edge Tools</title>
  <meta name="description" content="Edge-first developer utilities." />
  <meta property="og:image" content="https://acme.example/og.png" />
  <link rel="canonical" href="https://acme.example/" />
  <script type="application/ld+json">
    {"@context":"https://schema.org","@type":"WebApplication","name":"Acme Cloud","url":"https://acme.example/","applicationCategory":"DeveloperApplication"}
  </script>
</head>
<body><h1>Acme Cloud</h1><p>Fast edge tools for teams.</p></body>
</html>`

    const result = await auditUrlSchemaAndGeo('https://acme.example/', {
      fetchImpl: async (input, init) => {
        seenRedirects.push(init?.redirect)
        const url = String(input)
        if (url === 'https://acme.example/') return mockResponse(html)
        if (url === 'https://acme.example/llms.txt') {
          return mockResponse('# Acme Cloud\n> Edge tools.\n## Docs\n- [A](https://acme.example/a)\n- [B](https://acme.example/b)\n## API\n- [C](https://acme.example/c)', {
            headers: { 'content-type': 'text/markdown' },
          })
        }
        if (url === 'https://acme.example/robots.txt') {
          return mockResponse('User-agent: *\nAllow: /\nSitemap: https://acme.example/sitemap.xml', {
            headers: { 'content-type': 'text/plain' },
          })
        }
        if (url === 'https://acme.example/sitemap.xml') {
          return mockResponse(
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://acme.example/</loc></url></urlset>',
            { headers: { 'content-type': 'application/xml' } },
          )
        }
        return mockResponse('', { status: 404 })
      },
    })

    expect(seenRedirects.every((r) => r === 'manual')).toBe(true)
    expect(result.open_graph.image).toBe('https://acme.example/og.png')
    expect(result.rich_results_eligible).toContain('WebApplication')
    expect(result.llms_txt.found).toBe(true)
    expect(result.robots_txt.allowed_ai_count).toBe(6)
    expect(result.sitemap_xml.found).toBe(true)
    expect(result.score).toBeGreaterThanOrEqual(85)

    // Raw JSON-LD & HTML sync audits
    const rawHtmlAudit = auditRawSchemaAndGeo(html)
    expect(rawHtmlAudit.input_kind).toBe('html')
    expect(extractRawJsonLdScriptBlocks(html)).toHaveLength(1)

    // SSRF block on private IP
    await expect(auditUrlSchemaAndGeo('http://127.0.0.1/admin')).rejects.toThrow(SsrfBlockedError)
  })

  it('strips HTML comments in extractRawJsonLdScriptBlocks and hardens auditRobotsTxt against SPA HTML and empty Allow:', () => {
    const htmlWithCommentedJsonLd = `<html><head>
      <!-- <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Commented Out"}</script> -->
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Real Org","url":"https://acme.example"}</script>
    </head></html>`
    const blocks = extractRawJsonLdScriptBlocks(htmlWithCommentedJsonLd)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toContain('Real Org')
    expect(blocks[0]).not.toContain('Commented Out')

    // SPA HTML fallback on /robots.txt must be rejected as not found
    const spaRobots = auditRobotsTxt(
      '<!DOCTYPE html><html><head><title>App</title></head><body>SPA</body></html>',
      'https://acme.example/robots.txt',
      200,
    )
    expect(spaRobots.found).toBe(false)
    expect(spaRobots.allowed_ai_count).toBe(0)
    expect(spaRobots.issues.some((i) => i.id === 'robots-html-fallback')).toBe(true)

    const bareHtmlRobots = auditRobotsTxt('<html lang="en"><body>404</body></html>')
    expect(bareHtmlRobots.found).toBe(false)

    // RFC 9309: empty Allow: directive MUST be ignored and NOT override Disallow: /
    const emptyAllowRobots = [
      'User-agent: GPTBot',
      'Disallow: /',
      'Allow:',
      '',
      'User-agent: *',
      'Allow: /',
    ].join('\n')
    const emptyAllowAudit = auditRobotsTxt(emptyAllowRobots, 'https://acme.example/robots.txt', 200)
    expect(emptyAllowAudit.ai_crawlers.find((c) => c.bot === 'GPTBot')?.status).toBe('blocked')
    expect(emptyAllowAudit.ai_crawlers.find((c) => c.bot === 'ClaudeBot')?.status).toBe('allowed')
  })

  it('aborts hanging slow response bodies and enforces single deadline across redirects and content-length guard', async () => {
    // 1. Slow/hanging body on safeFetchText aborts within timeoutMs
    const makeHangingResponse = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('<html><body>partial'))
            // Intentionally never closes
          },
        }),
        { status: 200, headers: { 'content-type': 'text/html' } },
      )

    const t0 = Date.now()
    await expect(
      safeFetchText('https://acme.example/slow', {
        fetchImpl: async () => makeHangingResponse(),
        timeoutMs: 80,
      }),
    ).rejects.toThrow(/timed out/i)
    expect(Date.now() - t0).toBeLessThan(1500)

    // 2. Single overall deadline spans redirect hops + body reading in safeFetchText
    const t1 = Date.now()
    await expect(
      safeFetchText('https://acme.example/r1', {
        timeoutMs: 120,
        fetchImpl: async (input) => {
          const url = String(input)
          if (url.endsWith('/r1')) {
            await new Promise((r) => setTimeout(r, 70))
            return new Response(null, { status: 302, headers: { location: '/r2' } })
          }
          if (url.endsWith('/r2')) {
            await new Promise((r) => setTimeout(r, 70))
            return new Response('<html>done</html>', { status: 200 })
          }
          return new Response('', { status: 404 })
        },
      }),
    ).rejects.toThrow(/timed out/i)
    expect(Date.now() - t1).toBeLessThan(1500)

    // 3. readTruncatedText checks content-length BEFORE arrayBuffer() when res.body is null
    const arrayBufferSpy = vi.fn(async () => new ArrayBuffer(10))
    const nullBodyRes = {
      body: null,
      headers: new Headers({ 'content-length': '5000000' }),
      arrayBuffer: arrayBufferSpy,
    } as unknown as Response

    await expect(readTruncatedText(nullBodyRes, 1024)).rejects.toThrow(/maxBytes/)
    expect(arrayBufferSpy).not.toHaveBeenCalled()

    // 4. readTruncatedText aborts hanging arrayBuffer() when res.body is null
    const ctrl = new AbortController()
    const hangingNullBodyRes = {
      body: null,
      headers: new Headers(),
      arrayBuffer: () => new Promise<ArrayBuffer>(() => {}),
    } as unknown as Response
    setTimeout(() => ctrl.abort(new DOMException('Request timed out', 'TimeoutError')), 40)
    await expect(readTruncatedText(hangingNullBodyRes, 1024, ctrl.signal)).rejects.toThrow(
      /timed out/i,
    )
  })
})

describe('@aisaaskit/extractors/site-audit — WCAG 2.2 AA contrast & 20-rule engine', () => {
  it('computes exact relative luminance, contrast ratio, AA/AAA thresholds, and color suggestions', () => {
    expect(relativeLuminance({ r: 0, g: 0, b: 0 })).toBe(0)
    expect(relativeLuminance({ r: 255, g: 255, b: 255 })).toBeCloseTo(1, 5)
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5)
    expect(contrastRatio({ r: 255, g: 255, b: 255 }, { r: 255, g: 255, b: 255 })).toBe(1)
    expect(parseCssColor('rgb(15, 23, 42)')).toEqual({ r: 15, g: 23, b: 42 })

    expect(passesWcagAA(4.5)).toBe(true)
    expect(passesWcagAA(4.49)).toBe(false)
    expect(passesWcagAA(3.0, { largeText: true })).toBe(true)
    expect(passesWcagAA(3.0, { uiComponent: true })).toBe(true)
    expect(passesWcagAAA(7.0)).toBe(true)
    expect(passesWcagAAA(6.99)).toBe(false)
    expect(passesWcagAAA(4.5, { largeText: true })).toBe(true)

    const low = evaluateWcagContrast('#9ca3af', '#ffffff')
    expect(low).not.toBeNull()
    expect(low!.aaNormal).toBe(false)
    expect(low!.suggestedForegroundAA).not.toBeNull()
    const fixedRatio = contrastRatio(low!.suggestedForegroundAA!, '#ffffff')!
    expect(passesWcagAA(fixedRatio)).toBe(true)
  })

  it('runs all 20 deterministic WCAG 2.2 AA rules on both compliant and failing HTML', () => {
    const compliantHtml = `<!doctype html>
<html lang="en">
<head>
  <title>Accessible Reference Page</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
</head>
<body>
  <a href="#main-content" class="skip-link">Skip to main content</a>
  <header><nav aria-label="Main"><a href="/">Home</a></nav></header>
  <main id="main-content">
    <h1>Accessible Page</h1>
    <h2>Details</h2>
    <p style="color:#0f172a; background-color:#ffffff;">High contrast copy.</p>
    <img src="/hero.png" alt="Dashboard overview">
    <form><label for="work-email">Email</label><input id="work-email" type="email"><button type="submit">Submit</button></form>
    <table><thead><tr><th scope="col">Plan</th></tr></thead><tbody><tr><td>Pro</td></tr></tbody></table>
  </main>
</body>
</html>`

    const passRes = evaluateWcagHtml(compliantHtml)
    expect(passRes.total_checks).toBe(20)
    expect(passRes.failed_count).toBe(0)
    expect(passRes.warning_count).toBe(0)
    expect(passRes.score).toBe(100)
    expect(passRes.grade).toBe('A')
    expect(passRes.ada_risk).toBe('low')

    const brokenHtml = `<!doctype html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
  <style>button:focus { outline: none; }</style>
</head>
<body>
  <a href="/go">Click here</a>
  <h3>Skipped heading</h3>
  <img src="/a.jpg">
  <input id="dup" type="email">
  <input id="dup" type="text">
  <button tabindex="4" style="width:16px;height:16px;"></button>
  <p style="color:#d1d5db; background-color:#ffffff;">Faint text</p>
  <div role="notarole" aria-hidden="true"><button>Trap</button></div>
  <iframe src="https://widget.example.com"></iframe>
  <table><tr><td>No headers</td></tr></table>
</body>
</html>`

    const failRes = evaluateWcagHtml(brokenHtml)
    expect(failRes.total_checks).toBe(20)
    expect(failRes.failed_count).toBeGreaterThanOrEqual(14)
    expect(failRes.ada_risk).toBe('critical')
    expect(failRes.checks.find((c) => c.id === 'viewport-zoom')?.status).toBe('fail')
    expect(failRes.checks.find((c) => c.id === 'inline-contrast')?.status).toBe('fail')
    expect(failRes.checks.find((c) => c.id === 'target-size-hint')?.status).toBe('fail')
    expect(failRes.checks.find((c) => c.id === 'aria-valid-roles')?.status).toBe('fail')
    expect(failRes.checks.find((c) => c.id === 'duplicate-id')?.status).toBe('fail')
    expect(generateWcagPatchForRule('img-alt').wcag).toContain('1.1.1')
  })

  it('fetches public URLs via runWcagScan with mocked fetch and blocks SSRF targets', async () => {
    const res = await runWcagScan(
      { url: 'https://acme.example/page' },
      {
        fetchImpl: async () =>
          mockResponse('<html lang="en"><head><title>Acme</title></head><body><main><h1>Hi</h1></main></body></html>'),
      },
    )
    expect(res.source_type).toBe('url')
    expect(res.target_url).toBe('https://acme.example/page')
    expect(res.total_checks).toBe(20)

    await expect(runWcagScan({ url: 'http://169.254.169.254/latest/meta-data/' })).rejects.toThrow(
      SsrfBlockedError,
    )
  })

  it('prevents WCAG Rule 6, 16, 18, 19 false positives/negatives and handles rgba() alpha properly', () => {
    // wcag-contrast.ts: alpha < 1 returns null (never treat rgba(0,0,0,0) as opaque black)
    expect(parseCssColor('rgba(0, 0, 0, 0)')).toBeNull()
    expect(parseCssColor('rgba(0, 0, 0, 0.5)')).toBeNull()
    expect(parseCssColor('rgb(0 0 0 / 0)')).toBeNull()
    expect(parseCssColor('rgb(0 0 0 / 50%)')).toBeNull()
    expect(parseCssColor('#00000000')).toBeNull()
    expect(parseCssColor('#0000')).toBeNull()
    expect(parseCssColor('rgba(0, 0, 0, 1)')).toEqual({ r: 0, g: 0, b: 0 })
    expect(parseCssColor('rgb(255 255 255 / 100%)')).toEqual({ r: 255, g: 255, b: 255 })
    expect(parseCssColor('#000000ff')).toEqual({ r: 0, g: 0, b: 0 })
    expect(evaluateWcagContrast('#000000', 'rgba(0, 0, 0, 0)')).toBeNull()

    // Positive regression: compliant patterns that previously triggered false positives
    const cleanPatternsHtml = `<!doctype html>
<html lang="en">
<head><title>Regression Check</title></head>
<body>
  <a href="#main-content">Skip to main content</a>
  <header><nav aria-label="Main"><a href="/">Home</a></nav></header>
  <main id="main-content">
    <h1>Form and Buttons</h1>
    <label>
      Email address
      <input type="email" name="email">
    </label>
    <button aria-label="Close"><span aria-hidden="true">&times;</span></button><button>Save</button>
    <svg aria-hidden="true" /><button>Next</button>
    <button style="border-width: 1px; outline-width: 2px; line-height: 18px;">Styled Button</button>
    <p style="color: #000000; background-color: rgba(0, 0, 0, 0);">Transparent background copy</p>
    <p style="color: rgb(15, 23, 42); background-color: rgb(255, 255, 255);">High contrast rgb copy</p>
  </main>
</body>
</html>`

    const cleanRes = evaluateWcagHtml(cleanPatternsHtml)
    expect(cleanRes.checks.find((c) => c.id === 'form-label')?.status).toBe('pass')
    expect(cleanRes.checks.find((c) => c.id === 'aria-valid-roles')?.status).toBe('pass')
    expect(cleanRes.checks.find((c) => c.id === 'target-size-hint')?.status).toBe('pass')
    expect(cleanRes.checks.find((c) => c.id === 'inline-contrast')?.status).toBe('pass')
    expect(cleanRes.failed_count).toBe(0)

    // Negative regression: failing patterns must still be caught (including rgb() low contrast!)
    const failingPatternsHtml = `<!doctype html>
<html lang="en">
<head><title>Failing Check</title></head>
<body>
  <main>
    <h1>Failures</h1>
    <label>Email</label>
    <input type="email">
    <p style="color: rgb(200, 200, 200); background-color: rgb(255, 255, 255);">Low contrast rgb</p>
    <div aria-hidden="true"><button>Trapped</button></div>
    <button style="border-width: 1px; width: 18px; height: 20px;">×</button>
  </main>
</body>
</html>`

    const failRes = evaluateWcagHtml(failingPatternsHtml)
    expect(failRes.checks.find((c) => c.id === 'form-label')?.status).toBe('fail')
    expect(failRes.checks.find((c) => c.id === 'inline-contrast')?.status).toBe('fail')
    expect(failRes.checks.find((c) => c.id === 'aria-valid-roles')?.status).toBe('fail')
    expect(failRes.checks.find((c) => c.id === 'target-size-hint')?.status).toBe('fail')
  })

  it('hardens fetchPublicHtmlForWcag against slow bodies, missing-Location 3xx, and non-HTTP schemes', async () => {
    // 1. Slow/hanging response body aborts within timeoutMs (timed.cleanup() is NOT premature)
    const started = Date.now()
    await expect(
      fetchPublicHtmlForWcag('https://acme.example/slow-wcag', {
        timeoutMs: 80,
        fetchImpl: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('<html><body>hanging'))
              },
            }),
            { status: 200, headers: { 'content-type': 'text/html' } },
          ),
      }),
    ).rejects.toThrow(/timed out/i)
    expect(Date.now() - started).toBeLessThan(1500)

    // 2. Missing-Location 3xx (302 without Location / 304 Not Modified) returns cleanly instead of throwing 'Too many redirects'
    const res302 = await fetchPublicHtmlForWcag('https://acme.example/no-loc', {
      fetchImpl: async () => new Response(null, { status: 302 }),
    })
    expect(res302).toEqual({
      finalUrl: 'https://acme.example/no-loc',
      status: 302,
      html: '',
    })

    const res304 = await fetchPublicHtmlForWcag('https://acme.example/cached', {
      fetchImpl: async () => new Response(null, { status: 304 }),
    })
    expect(res304).toEqual({
      finalUrl: 'https://acme.example/cached',
      status: 304,
      html: '',
    })

    // 3. Non-HTTP schemes must NOT get https:// prepended; preserve unsupported_protocol error
    await expect(fetchPublicHtmlForWcag('ftp://example.com/file.html')).rejects.toThrow(
      /unsupported_protocol/,
    )
    await expect(fetchPublicHtmlForWcag('file:///etc/passwd')).rejects.toThrow(
      /unsupported_protocol/,
    )
    await expect(fetchPublicHtmlForWcag('javascript:alert(1)')).rejects.toThrow(
      /unsupported_protocol/,
    )

    // 4. Round-2 regression: cubic ReDoS resistance in parseCssColor on malformed rgba() with thousands of spaces
    const redosRgb = `rgba(1${' '.repeat(5000)}2${' '.repeat(5000)}3${' '.repeat(5000)}!)`
    const rgbStart = Date.now()
    expect(parseCssColor(redosRgb)).toBeNull()
    expect(Date.now() - rgbStart).toBeLessThan(100)
  })

  it('P1-3 & WCAG comment/script/style stripping + bounded readJsonWithAbort regression', async () => {
    // 1. P1-3: synthesizeGroundedRepair escapes </script> and U+2028/U+2029 in jsonld_script_tag
    const xssRepair = synthesizeGroundedRepair({
      url: 'https://acme.example/xss',
      title: 'Evil </script><script>alert(1)</script>\u2028\u2029 Title',
      description: 'Safe summary </script>',
      headings: [],
      links: [],
      existingEntities: [],
    })
    expect(xssRepair.jsonld_script_tag).not.toContain('</script><script>')
    expect(xssRepair.jsonld_script_tag).toContain('\\u003c/script>')
    expect(xssRepair.jsonld_script_tag).not.toContain('\u2028')
    expect(xssRepair.jsonld_script_tag).not.toContain('\u2029')

    // 2. WCAG: pseudo-tags inside HTML comments, <script>, and <style> do NOT trigger false positives
    const htmlWithCommentAndScriptPseudoTags = `<!doctype html>
<html lang="en">
<head>
  <title>Clean Page With Script Templates</title>
  <style>
    /* <img src="/commented-css.png"> button:focus { outline: none; } */
    .badge::after { content: "<h1>Not a heading</h1>"; }
  </style>
  <script>
    const tpl = '<img src="/no-alt.jpg"><button tabindex="9"></button><input type="text"><div id="dup"></div><div id="dup"></div>';
  </script>
</head>
<body>
  <!-- <img src="/old-banner.jpg"><a href="/x">Click here</a><h3>Skipped</h3><iframe src="https://x.test"></iframe> -->
  <a href="#main-content">Skip to main content</a>
  <header><nav aria-label="Primary"><a href="/">Home</a></nav></header>
  <main id="main-content">
    <h1>Clean Accessible Heading</h1>
    <p>Accessible body content.</p>
  </main>
</body>
</html>`
    const wcagClean = evaluateWcagHtml(htmlWithCommentAndScriptPseudoTags)
    expect(wcagClean.failed_count).toBe(0)
    expect(wcagClean.warning_count).toBe(0)
    expect(wcagClean.score).toBe(100)

    // 3. readJsonWithAbort enforces streaming maxBytes bound against oversized JSON payloads
    const oversizedStream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`{"blob":"${'x'.repeat(2048)}"}`))
          controller.close()
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
    await expect(readJsonWithAbort(oversizedStream, undefined, 1024)).rejects.toThrow(/maxBytes/)
  })
})
