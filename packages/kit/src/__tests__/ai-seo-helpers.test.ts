import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { UsageCostRecord, defineAction, defineTracking } from '@aisaaskit/core'
import { AiRouter, runFourTierRoute, runWithGuardrailReflexion } from '../ai.js'
import { createActionClient } from '../client.js'
import { IdempotencyStore, buildPageResult, decodeCursor, filterByOwner } from '../db.js'
import { ResumableJobRunner, createIdempotentJobConsumer } from '../jobs.js'
import {
  DEFAULT_INDEXABLE_ROBOTS,
  buildBreadcrumbListJsonLd,
  buildFaqPageJsonLd,
  buildHowToJsonLd,
  buildImageObjectJsonLd,
  buildLlmsTxt,
  buildPageHeadMeta,
  buildWebApplicationJsonLd,
  buildWebPagePrimaryImageJsonLd,
  extractJsonLdBlocks,
  renderPageHeadHtml,
  runSeoStaticGuards,
} from '../seo.js'
import {
  assertOwnerStorageKey,
  buildOwnerStorageKey,
  signStorageReadToken,
  verifyStorageReadToken,
} from '../storage.js'

describe('@aisaaskit/kit/ai: healthKey circuit breaker, telemetry, 4-tier routing & reflexion retry', () => {
  const ReportSchema = z.object({ summary: z.string().min(1), safe: z.boolean() })

  it('trips fallback at 2 infra fails, opens at 4, and NEVER trips on schema failures', async () => {
    const costRecords: UsageCostRecord[] = []
    let mode: 'infra_fail' | 'schema_fail' | 'ok' = 'schema_fail'
    const targetsCalled: string[] = []

    const router = new AiRouter({
      projectId: 'dtc-shield',
      env: 'production',
      routes: {
        'text-fast': {
          primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' },
          fallbacks: [{ provider: 'anthropic', model: 'claude-haiku', tier: 'L2' }],
        },
      },
      onUsageCost: (r) => {
        costRecords.push(r)
      },
      invoke: async ({ target }) => {
        targetsCalled.push(`${target.provider}:${target.model}`)
        if (mode === 'infra_fail') {
          throw new Error('503 Upstream Service Unavailable')
        }
        if (mode === 'schema_fail') {
          return { rawOutput: { wrongField: 123 }, tokensIn: 100, tokensOut: 40, costUsd: 0.002 }
        }
        return {
          rawOutput: { summary: 'Compliant', safe: true },
          tokensIn: 120,
          tokensOut: 50,
          costUsd: 0.003,
        }
      },
    })

    // 5 consecutive schema failures must NOT trip infra circuit breaker
    for (let i = 0; i < 5; i++) {
      await expect(
        router.generateObject({
          model: 'text-fast',
          healthKey: 'scan-store',
          operationId: `op-schema-${i}`,
          actorKey: 'user:u1',
          feature: 'storeScan',
          schema: ReportSchema,
          input: 'html',
        }),
      ).rejects.toThrow(/schema validation failed/)
    }
    expect(router.getHealthSnapshot('scan-store').state).toBe('closed')
    expect(router.getHealthSnapshot('scan-store').consecutiveInfraFailures).toBe(0)
    expect(costRecords).toHaveLength(5)
    expect(costRecords[0].schema_ok).toBe(false)

    // 2 consecutive infra failures -> switches to fallback (degraded)
    mode = 'infra_fail'
    for (let i = 0; i < 2; i++) {
      await expect(
        router.generateObject({
          model: 'text-fast',
          healthKey: 'scan-store',
          operationId: `op-infra-${i}`,
          actorKey: 'user:u1',
          feature: 'storeScan',
          schema: ReportSchema,
          input: 'html',
        }),
      ).rejects.toThrow(/503/)
    }
    expect(router.getHealthSnapshot('scan-store').state).toBe('degraded')
    // Independent healthKey stays closed
    expect(router.getHealthSnapshot('other-feature').state).toBe('closed')

    // 3rd & 4th infra failures hit fallback and then OPEN circuit
    for (let i = 2; i < 4; i++) {
      await expect(
        router.generateObject({
          model: 'text-fast',
          healthKey: 'scan-store',
          operationId: `op-infra-${i}`,
          actorKey: 'user:u1',
          feature: 'storeScan',
          schema: ReportSchema,
          input: 'html',
        }),
      ).rejects.toThrow(/503/)
    }
    expect(targetsCalled.slice(-2)).toEqual(['anthropic:claude-haiku', 'anthropic:claude-haiku'])
    expect(router.getHealthSnapshot('scan-store').state).toBe('open')

    // 5th call fails fast with CIRCUIT_OPEN without invoking upstream
    const beforeCalls = targetsCalled.length
    await expect(
      router.generateObject({
        model: 'text-fast',
        healthKey: 'scan-store',
        operationId: 'op-blocked',
        actorKey: 'user:u1',
        feature: 'storeScan',
        schema: ReportSchema,
        input: 'html',
      }),
    ).rejects.toThrow(/Circuit breaker is OPEN/)
    expect(targetsCalled.length).toBe(beforeCalls)
  })

  it('runs 4-tier L0 -> L1 -> L1.5 -> L2 routing with 1-shot guardrail reflexion retry', async () => {
    const dpoPairs: unknown[] = []

    // L0 deterministic short-circuit
    const l0Res = await runFourTierRoute<string, string>({
      input: 'exact-rule-hit',
      runL0: (txt) => (txt === 'exact-rule-hit' ? { resolved: true, output: 'L0_OK' } : { resolved: false }),
      runL2: async () => ({ resolved: true, output: 'L2' }),
    })
    expect(l0Res.tier).toBe('L0')
    expect(l0Res.output).toBe('L0_OK')

    // L1 with 1-shot guardrail reflexion retry fixing forbidden word and logging DPO negative pair
    const l1Res = await runFourTierRoute<string, string>({
      input: 'rewrite-claim',
      runL0: () => ({ resolved: false }),
      runL1: async (_input, feedback) => ({
        resolved: true,
        output: feedback ? 'Supports daily wellness' : 'Cures all diseases',
        confidence: 0.92,
      }),
      runL2: async () => ({ resolved: true, output: 'L2_FALLBACK' }),
      guardrail: (out) =>
        out.toLowerCase().includes('cures')
          ? { passed: false, violations: ['forbidden_term:cures'] }
          : { passed: true },
      onDpoNegativePair: (pair) => {
        dpoPairs.push(pair)
      },
    })
    expect(l1Res.tier).toBe('L1')
    expect(l1Res.reflexionRetried).toBe(true)
    expect(l1Res.output).toBe('Supports daily wellness')
    expect(dpoPairs).toHaveLength(1)

    // Visual input escalates L1.5 (low confidence) -> L2
    const l2Res = await runFourTierRoute<string, string>({
      input: 'video-frame',
      hasVisualInput: true,
      confidenceThreshold: 0.85,
      runL1_5: async () => ({ resolved: true, output: 'unsure', confidence: 0.4 }),
      runL2: async () => ({ resolved: true, output: 'L2_VERDICT' }),
    })
    expect(l2Res.tier).toBe('L2')
    expect(l2Res.escalations).toEqual(['L1.5'])

    // Standalone reflexion helper
    const ref = await runWithGuardrailReflexion({
      generate: async (violations) => (violations ? 'safe text' : 'banned text'),
      guardrail: (o) => (o.includes('banned') ? { passed: false, violations: ['banned'] } : { passed: true }),
    })
    expect(ref.retried).toBe(true)
    expect(ref.passed).toBe(true)
    expect(ref.output).toBe('safe text')
  })
})

describe('@aisaaskit/kit/seo: Meta/JSON-LD and static build guards', () => {
  it('generates layered robots, hreflang, and JSON-LD schemas', () => {
    const prodMeta = buildPageHeadMeta({
      title: 'Store Compliance Scanner',
      brandSuffix: ' | DTCShield',
      description: 'Audit your product pages',
      canonicalUrl: 'https://dtcshield.com/scanner',
      env: 'production',
      indexTier: 'indexable',
      alternates: [{ hreflang: 'en', href: 'https://dtcshield.com/scanner' }],
      defaultLocaleHref: 'https://dtcshield.com/scanner',
    })
    expect(prodMeta.robots).toBe(
      'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1',
    )
    expect(prodMeta.robots).toBe(DEFAULT_INDEXABLE_ROBOTS)
    expect(prodMeta.hreflangLinks).toHaveLength(2)

    const explicitNoindexMeta = buildPageHeadMeta({
      title: 'Private Report',
      description: 'Internal',
      canonicalUrl: 'https://dtcshield.com/private',
      env: 'production',
      indexTier: 'indexable',
      noindex: true,
    })
    expect(explicitNoindexMeta.robots).toBe('noindex, nofollow')

    const thinPlayMeta = buildPageHeadMeta({
      title: 'Play Hex',
      description: 'Play',
      canonicalUrl: 'https://games.example.com/play/hex',
      env: 'production',
      indexTier: 'thin_play',
    })
    expect(thinPlayMeta.robots).toBe('noindex, follow')

    const sandboxMeta = buildPageHeadMeta({
      title: 'Scanner',
      description: 'Sandbox',
      canonicalUrl: 'https://sandbox.dtcshield.com/scanner',
      env: 'sandbox',
      indexTier: 'indexable',
    })
    expect(sandboxMeta.robots).toBe('noindex, nofollow')

    expect(
      buildWebApplicationJsonLd({
        name: 'DTCShield',
        url: 'https://dtcshield.com',
        description: 'Compliance scanner',
        applicationCategory: 'BusinessApplication',
      })['@type'],
    ).toBe('WebApplication')
    expect(buildHowToJsonLd({ name: 'How to scan', steps: [{ name: 'Paste', text: 'Paste URL' }] })['@type']).toBe(
      'HowTo',
    )
    expect(buildBreadcrumbListJsonLd([{ name: 'Home', url: 'https://dtcshield.com' }])['@type']).toBe(
      'BreadcrumbList',
    )
  })

  it('catches all SEO static guard violations (title > 60, undefined leak, FAQ mismatch, data-track, ?v=)', () => {
    const tracking = defineTracking({
      events: {
        cta_click: {
          source: 'client',
          passive: false,
          properties: z.object({}),
          destinations: ['first_party'],
        },
      },
    })

    const faqs = [{ question: 'Is it free?', answer: 'Yes, free tier includes 3 scans.' }]
    const validFaqLd = JSON.stringify(buildFaqPageJsonLd(faqs))

    const goodHtml = `<!doctype html><html><head>
      <title>Store Scanner | DTCShield</title>
      <script type="application/ld+json">${validFaqLd}</script>
      <script type="module" src="/app.js?v=12"></script>
      <script type="module" src="/app.js?v=12"></script>
    </head><body>
      <button data-track="cta_click">Start</button>
    </body></html>`

    const okReport = runSeoStaticGuards({
      html: goodHtml,
      visibleFaqs: faqs,
      trackingRegistry: tracking,
    })
    expect(okReport.ok).toBe(true)
    expect(okReport.violations).toEqual([])

    const badFaqLd = JSON.stringify(
      buildFaqPageJsonLd([{ question: 'Is it free?', answer: 'DIFFERENT ANSWER' }]),
    )
    const badHtml = `<!doctype html><html><head>
      <title>This title is deliberately way longer than sixty characters total budget</title>
      <script type="application/ld+json">${badFaqLd}</script>
      <script type="module" src="/app.js?v=12"></script>
      <script type="module" src="/app.js?v=13"></script>
    </head><body>
      <p>Price: undefined</p>
      <button data-track="ghost_event">Start</button>
    </body></html>`

    const badReport = runSeoStaticGuards({
      html: badHtml,
      visibleFaqs: faqs,
      trackingRegistry: tracking,
    })
    expect(badReport.ok).toBe(false)
    const codes = badReport.violations.map((v) => v.code)
    expect(codes).toContain('TITLE_TOO_LONG')
    expect(codes).toContain('UNDEFINED_LEAK')
    expect(codes).toContain('FAQ_JSONLD_MISMATCH')
    expect(codes).toContain('UNREGISTERED_DATA_TRACK')
    expect(codes).toContain('DUPLICATE_MODULE_VERSION')
  })

  it('renderPageHeadHtml escapes HTML attributes, renders hreflang/OG/Twitter, and produces XSS-safe parseable JSON-LD', () => {
    const meta = buildPageHeadMeta({
      title: 'A & B <Scanner> "Pro"',
      description: `Fast 'FTC' & <FDA> audit`,
      canonicalUrl: 'https://dtcshield.com/scan?a=1&b=2',
      env: 'production',
      indexTier: 'indexable',
      alternates: [
        { hreflang: 'en', href: 'https://dtcshield.com/scan' },
        { hreflang: 'de', href: 'https://dtcshield.com/de/scan' },
      ],
      defaultLocaleHref: 'https://dtcshield.com/scan',
    })

    const xssFaq = buildFaqPageJsonLd([
      {
        question: 'Does it block </script><script>alert(1)</script>?',
        answer: 'Yes, closing </SCRIPT> tags are escaped safely.',
      },
    ])

    const headHtml = renderPageHeadHtml(meta, {
      ogType: 'website',
      ogImage: 'https://dtcshield.com/og.png?w=1200&h=630',
      twitterCard: 'summary_large_image',
      jsonLd: [xssFaq],
    })

    // HTML escaping
    expect(headHtml).toContain('<title>A &amp; B &lt;Scanner&gt; &quot;Pro&quot;</title>')
    expect(headHtml).toContain(
      '<meta name="description" content="Fast &#39;FTC&#39; &amp; &lt;FDA&gt; audit" />',
    )
    expect(headHtml).toContain(
      '<link rel="canonical" href="https://dtcshield.com/scan?a=1&amp;b=2" />',
    )
    expect(headHtml).toContain(
      '<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />',
    )
    expect(headHtml).toContain(
      '<link rel="alternate" hreflang="en" href="https://dtcshield.com/scan" />',
    )
    expect(headHtml).toContain(
      '<link rel="alternate" hreflang="x-default" href="https://dtcshield.com/scan" />',
    )

    // OG & Twitter tags
    expect(headHtml).toContain('<meta property="og:type" content="website" />')
    expect(headHtml).toContain(
      '<meta property="og:image" content="https://dtcshield.com/og.png?w=1200&amp;h=630" />',
    )
    expect(headHtml).toContain('<meta name="twitter:card" content="summary_large_image" />')
    expect(headHtml).toContain(
      '<meta name="twitter:image" content="https://dtcshield.com/og.png?w=1200&amp;h=630" />',
    )

    // XSS-safe JSON-LD: no raw </script inside JSON payload, still valid JSON.parse
    const ldMatch = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/i.exec(headHtml)
    expect(ldMatch).not.toBeNull()
    expect(ldMatch![1]).not.toMatch(/<\/script/i)
    expect(ldMatch![1]).toContain('\\u003c/script')
    const parsedLd = JSON.parse(ldMatch![1]) as { '@type': string; mainEntity: Array<{ name: string }> }
    expect(parsedLd['@type']).toBe('FAQPage')
    expect(parsedLd.mainEntity[0].name).toBe('Does it block </script><script>alert(1)</script>?')

    // Minimal call without optional OG/Twitter/JSON-LD omits optional tags cleanly
    const minimalHtml = renderPageHeadHtml(meta)
    expect(minimalHtml).toContain('<title>')
    expect(minimalHtml).not.toContain('og:type')
    expect(minimalHtml).not.toContain('twitter:card')
    expect(minimalHtml).not.toContain('application/ld+json')
  })

  it('renders primaryImageOfPage ImageObject JSON-LD and hreflangLinks arrays cleanly', () => {
    const meta = buildPageHeadMeta({
      title: 'Cursive Letter A Worksheet',
      description: 'Printable cursive letter A tracing worksheet with large preview.',
      canonicalUrl: 'https://nametracingsheets.com/cursive-letter-a',
      env: 'production',
      hreflangLinks: [
        { hreflang: 'en', href: 'https://nametracingsheets.com/cursive-letter-a' },
        { hreflang: 'es', href: 'https://nametracingsheets.com/es/cursive-letter-a' },
      ],
      defaultLocaleHref: 'https://nametracingsheets.com/cursive-letter-a',
      primaryImageOfPage: {
        url: 'https://nametracingsheets.com/samples/cursive-a.jpg',
        width: 600,
        height: 776,
        caption: 'Printable cursive letter A tracing worksheet sample',
        alt: 'Cursive letter A worksheet',
      },
    })

    expect(meta.robots).toBe(DEFAULT_INDEXABLE_ROBOTS)
    expect(meta.hreflangLinks).toHaveLength(3)
    expect(meta.primaryImageOfPage?.width).toBe(600)

    const imgObj = buildImageObjectJsonLd(meta.primaryImageOfPage!)
    expect(imgObj['@type']).toBe('ImageObject')
    expect(imgObj.contentUrl).toBe('https://nametracingsheets.com/samples/cursive-a.jpg')
    expect(imgObj.width).toBe(600)
    expect(imgObj.height).toBe(776)

    const webPageLd = buildWebPagePrimaryImageJsonLd({
      url: meta.canonical,
      name: meta.title,
      primaryImageOfPage: meta.primaryImageOfPage!,
    })
    expect(webPageLd['@type']).toBe('WebPage')
    expect((webPageLd.primaryImageOfPage as Record<string, unknown>)['@type']).toBe('ImageObject')

    const headHtml = renderPageHeadHtml(meta, {
      hreflangLinks: [
        { hreflang: 'en', href: 'https://nametracingsheets.com/cursive-letter-a' }, // deduplicated
        { hreflang: 'ru', href: 'https://nametracingsheets.com/ru/cursive-letter-a' },
      ],
    })
    expect(headHtml).toContain(
      '<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />',
    )
    expect(headHtml).toContain(
      '<link rel="alternate" hreflang="es" href="https://nametracingsheets.com/es/cursive-letter-a" />',
    )
    expect(headHtml).toContain(
      '<link rel="alternate" hreflang="ru" href="https://nametracingsheets.com/ru/cursive-letter-a" />',
    )
    // Deduplicated en link appears only once
    expect(headHtml.match(/hreflang="en"/g)).toHaveLength(1)
    expect(headHtml).toContain(
      '<meta property="og:image" content="https://nametracingsheets.com/samples/cursive-a.jpg" />',
    )
    expect(headHtml).toContain('<meta property="og:image:width" content="600" />')
    expect(headHtml).toContain('<meta property="og:image:height" content="776" />')
    expect(headHtml).toContain(
      '<meta name="twitter:image" content="https://nametracingsheets.com/samples/cursive-a.jpg" />',
    )
    const blocks = extractJsonLdBlocks(headHtml)
    const webPageBlock = blocks.find((b) => b['@type'] === 'WebPage')
    expect(webPageBlock).toBeDefined()
    expect((webPageBlock?.primaryImageOfPage as Record<string, unknown>)?.['@type']).toBe('ImageObject')
    expect((webPageBlock?.primaryImageOfPage as Record<string, unknown>)?.url).toBe(
      'https://nametracingsheets.com/samples/cursive-a.jpg',
    )
  })

  it('expands @graph JSON-LD blocks and validates @graph FAQPage match and mismatch', () => {
    const faqs = [
      { question: 'How does it work?', answer: 'Paste text and export instantly.' },
      { question: 'Is it private?', answer: 'Yes, processing stays in your browser.' },
    ]
    const graphLd = JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'WebApplication',
          name: 'QuickSheet',
          url: 'https://quicksheet.example.com',
        },
        {
          '@type': ['FAQPage'],
          mainEntity: faqs.map((f) => ({
            '@type': 'Question',
            name: f.question,
            acceptedAnswer: { '@type': 'Answer', text: f.answer },
          })),
        },
      ],
    })
    const html = `<!doctype html><html><head>
      <title>QuickSheet — Fast Generator</title>
      <script type="application/ld+json">${graphLd}</script>
    </head><body><h1>QuickSheet</h1></body></html>`

    const blocks = extractJsonLdBlocks(html)
    expect(blocks.some((b) => b['@type'] === 'WebApplication')).toBe(true)
    expect(blocks.some((b) => Array.isArray(b['@type']) && b['@type'].includes('FAQPage'))).toBe(true)

    const okReport = runSeoStaticGuards({ html, visibleFaqs: faqs })
    expect(okReport.ok).toBe(true)
    expect(okReport.violations).toEqual([])

    const mismatchReport = runSeoStaticGuards({
      html,
      visibleFaqs: [
        faqs[0],
        { question: 'Is it private?', answer: 'Drifted visible answer.' },
      ],
    })
    expect(mismatchReport.ok).toBe(false)
    expect(mismatchReport.violations.map((v) => v.code)).toContain('FAQ_JSONLD_MISMATCH')
  })

  it('generates clean GEO /llms.txt and rejects invalid URLs or literal undefined', () => {
    const output = buildLlmsTxt({
      name: 'Name Tracing Sheets',
      summary: 'Free printable cursive and preschool name tracing worksheet generator.',
      sections: [
        {
          title: 'Core Tools',
          items: [
            {
              label: 'Name Tracing Generator',
              url: 'https://nametracingsheets.com/',
              description: 'Create custom printable tracing sheets',
            },
            {
              label: 'Cursive Letter P',
              url: 'https://nametracingsheets.com/cursive-letter-p',
            },
          ],
        },
      ],
      notes: ['All worksheets print directly from the browser.'],
      sitemapUrl: 'https://nametracingsheets.com/sitemap.xml',
    })

    expect(output).toContain('# Name Tracing Sheets\n')
    expect(output).toContain('> Free printable cursive and preschool name tracing worksheet generator.\n')
    expect(output).toContain('## Core Tools\n')
    expect(output).toContain(
      '- [Name Tracing Generator](https://nametracingsheets.com/): Create custom printable tracing sheets\n',
    )
    expect(output).toContain('- [Cursive Letter P](https://nametracingsheets.com/cursive-letter-p)\n')
    expect(output).toContain('## Notes\n\n- All worksheets print directly from the browser.\n')
    expect(output).toContain('## Discovery\n\n- [Sitemap](https://nametracingsheets.com/sitemap.xml)\n')
    expect(output).not.toContain('undefined')

    expect(() =>
      buildLlmsTxt({
        name: 'Bad Site',
        summary: 'Summary',
        sections: [{ title: 'Links', items: [{ label: 'Bad', url: '/relative/path' }] }],
      }),
    ).toThrow(/not a valid URL/)

    expect(() =>
      buildLlmsTxt({
        name: 'Bad Proto',
        summary: 'Summary',
        sections: [{ title: 'Links', items: [{ label: 'JS', url: 'javascript:alert(1)' }] }],
      }),
    ).toThrow(/http:\/\/ or https:\/\//)

    expect(() =>
      buildLlmsTxt({
        name: 'Bad Sitemap',
        summary: 'Summary',
        sections: [],
        sitemapUrl: 'ftp://example.com/sitemap.xml',
      }),
    ).toThrow(/http:\/\/ or https:\/\//)

    expect(() =>
      buildLlmsTxt({
        name: 'Undefined Leak',
        summary: 'Summary',
        sections: [
          { title: 'Links', items: [{ label: 'Broken', url: 'https://example.com/undefined' }] },
        ],
      }),
    ).toThrow(/undefined/)
  })
})

describe('@aisaaskit/kit: db, storage, jobs, client helpers', () => {
  it('supports cursor pagination, owner scoping, and payload-aware idempotency', async () => {
    const page = buildPageResult(
      [{ id: '1' }, { id: '2' }, { id: '3' }],
      2,
      (item) => ({ id: item.id }),
    )
    expect(page.hasMore).toBe(true)
    expect(page.items).toHaveLength(2)
    expect(decodeCursor<{ id: string }>(page.nextCursor!)).toEqual({ id: '2' })

    const scoped = filterByOwner(
      [
        { id: 1, ownerKey: 'user:a' },
        { id: 2, ownerKey: 'user:b' },
      ],
      'user:a',
    )
    expect(scoped).toEqual([{ id: 1, ownerKey: 'user:a' }])

    const idem = new IdempotencyStore()
    let execCount = 0
    const r1 = await idem.execute('scan', 'key-1', { url: 'https://a.com' }, async () => ++execCount)
    const r2 = await idem.execute('scan', 'key-1', { url: 'https://a.com' }, async () => ++execCount)
    expect(r1).toEqual({ result: 1, replayed: false })
    expect(r2).toEqual({ result: 1, replayed: true })
    await expect(
      idem.execute('scan', 'key-1', { url: 'https://different.com' }, async () => ++execCount),
    ).rejects.toThrow(/different payload/)
  })

  it('enforces R2 owner-scoped storage keys and signed read tokens', async () => {
    const key = buildOwnerStorageKey('user:42', 'reports', 'scan-1.pdf')
    expect(key).toBe('owners/user%3A42/reports/scan-1.pdf')
    expect(() => assertOwnerStorageKey(key, 'user:42')).not.toThrow()
    expect(() => assertOwnerStorageKey(key, 'user:99')).toThrow(/does not belong/)
    expect(() => buildOwnerStorageKey('user:42', 'reports', '../secret.pdf')).toThrow(/path traversal/)

    const token = await signStorageReadToken({
      storageKey: key,
      ownerKey: 'user:42',
      secret: 'r2-sign-secret',
      expiresInSec: 60,
      nowSec: 1000,
    })
    expect(
      (
        await verifyStorageReadToken({
          storageKey: key,
          ownerKey: 'user:42',
          token,
          secret: 'r2-sign-secret',
          nowSec: 1030,
        })
      ).valid,
    ).toBe(true)
    expect(
      (
        await verifyStorageReadToken({
          storageKey: key,
          ownerKey: 'user:42',
          token,
          secret: 'r2-sign-secret',
          nowSec: 1200,
        })
      ).reason,
    ).toBe('expired')
  })

  it('resumes multi-step jobs without re-running completed steps and deduplicates queue messages', async () => {
    const runner = new ResumableJobRunner()
    let step1Calls = 0
    let step2Calls = 0
    let shouldFailStep2 = true

    const steps = [
      {
        name: 'fetch',
        run: async ({ setPreview }: { setPreview: (p: Record<string, unknown>) => void }) => {
          step1Calls++
          setPreview({ fetched: true })
          return 'raw-html'
        },
      },
      {
        name: 'analyze',
        run: async ({ previousOutputs }: { previousOutputs: Record<string, unknown> }) => {
          step2Calls++
          if (shouldFailStep2) throw new Error('transient_timeout')
          return `analyzed:${String(previousOutputs.fetch)}`
        },
      },
    ]

    const run1 = await runner.run('job-1', steps)
    expect(run1.status).toBe('failed')
    expect(run1.completedSteps).toBe(1)
    expect(run1.preview).toEqual({ fetched: true })

    shouldFailStep2 = false
    const run2 = await runner.run('job-1', steps)
    expect(run2.status).toBe('completed')
    expect(run2.progressRatio).toBe(1)
    expect(step1Calls).toBe(1) // NOT re-executed on resume
    expect(step2Calls).toBe(2)
    expect(run2.steps.analyze.output).toBe('analyzed:raw-html')

    let msgCount = 0
    const consumer = createIdempotentJobConsumer(async (n: number) => {
      msgCount++
      return n * 2
    })
    expect(await consumer('msg-1', 5)).toEqual({ executed: true, result: 10 })
    expect(await consumer('msg-1', 5)).toEqual({ executed: false })
    expect(msgCount).toBe(1)
  })

  it('calls defineAction endpoints via typed ActionClient with Zod validation and Idempotency-Key', async () => {
    const echoAction = defineAction({
      name: 'echo',
      summary: 'Echo text',
      input: z.object({ text: z.string().min(1) }),
      output: z.object({ echoed: z.string() }),
      effect: 'write',
      auth: 'public',
      idempotency: 'required',
      expose: { http: 'POST /api/echo', mcp: false },
      async handler(ctx, input) {
        return ctx.done({ echoed: input.text })
      },
    })

    let receivedIdemKey: string | null = null
    const client = createActionClient({
      baseUrl: 'https://api.example.com',
      fetchImpl: async (_url, init) => {
        const hdrs = init?.headers as Record<string, string>
        receivedIdemKey = hdrs['idempotency-key'] ?? null
        const body = JSON.parse(String(init?.body)) as { text: string }
        return new Response(JSON.stringify({ ok: true, terminal: 'done', data: { echoed: body.text } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })

    await expect(client.call(echoAction, { text: 'hi' })).rejects.toThrow(/requires an idempotencyKey/)

    const res = await client.call(echoAction, { text: 'hello' }, { idempotencyKey: 'idem-123' })
    expect(res).toEqual({ ok: true, terminal: 'done', data: { echoed: 'hello' } })
    expect(receivedIdemKey).toBe('idem-123')
  })
})
