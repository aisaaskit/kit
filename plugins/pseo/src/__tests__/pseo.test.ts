import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  countContentWords,
  executePseoPluginCommand,
  generatePseoArtifacts,
  renderFaqDetailsHtml,
  validatePseoManifest,
  type PseoManifest,
} from '../index.js'

function repeatWords(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `${prefix}${i + 1}`).join(' ')
}

function createValidManifest(): PseoManifest {
  const altFaqs = [
    {
      question: 'How does AISaaS Kit compare with Paddle?',
      answer: 'AISaaS Kit supports Paddle, Stripe, Polar, Creem, and Dodo through unified billing adapters.',
    },
    {
      question: 'Can I migrate existing subscriptions?',
      answer: 'Yes, webhook normalization preserves customer and subscription IDs without downtime.',
    },
  ]

  const toolFaqs = [
    {
      question: 'Is the JSON formatter free?',
      answer: 'Yes, it runs 100% client-side with zero uploads.',
    },
  ]

  return {
    site: {
      name: 'AISaaS Kit',
      baseUrl: 'https://aisaaskit.app',
      summary: 'Edge-first AI SaaS toolkit for Cloudflare Workers.',
      brandSuffix: ' — AISaaS',
      defaultLocale: 'en',
      applicationCategory: 'DeveloperApplication',
    },
    pages: [
      {
        path: '/alternatives/paddle',
        kind: 'alternative',
        title: 'Best Paddle Alternative &amp; Billing Stack',
        description:
          'Compare AISaaS Kit billing adapters against Paddle for Merchant of Record, webhooks, and Cloudflare Workers.',
        h1: 'Best Paddle Alternative for Edge AI SaaS',
        body: repeatWords('comparison', 320),
        comparisonRows: [
          { feature: 'Edge Webhooks', ours: 'Built-in', competitor: 'Custom setup' },
          { feature: 'Credits Ledger', ours: 'Atomic D1', competitor: 'Not included' },
        ],
        faqs: altFaqs,
        faqDetailsHtml: renderFaqDetailsHtml(altFaqs),
        lastmod: '2026-12-31',
        changefreq: 'weekly',
        priority: 0.9,
        tags: ['billing', 'alternatives'],
      },
      {
        path: '/tools/json-formatter',
        kind: 'tool',
        title: 'Online JSON Formatter &amp; Validator',
        description:
          'Format, validate, and minify JSON payloads instantly in your browser with zero server uploads.',
        h1: 'Online JSON Formatter & Validator',
        body: repeatWords('formatter', 220),
        faqs: toolFaqs,
        lastmod: '2026-12-31',
        changefreq: 'monthly',
        priority: 0.8,
        tags: ['tools', 'json'],
      },
    ],
  }
}

describe('@aisaaskit/plugin-pseo', () => {
  it('validates a healthy comparison + tool manifest and counts HTML-entity-aware title lengths', () => {
    const manifest = createValidManifest()
    // "Best Paddle Alternative & Billing Stack — AISaaS" = 48 decoded chars (vs 52 raw with &amp;)
    const report = validatePseoManifest(manifest)
    expect(report.ok).toBe(true)
    expect(report.summary.totalPages).toBe(2)
    expect(report.summary.validPages).toBe(2)
    expect(report.summary.errorCount).toBe(0)
  })

  it('catches thin content, >60 decoded title length, duplicate titles/descriptions, and FAQ <details> vs FAQPage JSON-LD drift', () => {
    const badManifest: PseoManifest = {
      site: {
        name: 'Demo',
        baseUrl: 'https://demo.example.com',
      },
      pages: [
        {
          path: '/alternatives/foo',
          title: 'This Title Is Deliberately Far Too Long For Google SERP Display &amp; Fails',
          description: 'Shared duplicate description used across multiple pages to trigger error.',
          body: 'Only a few words here.',
          faqs: [
            { question: 'Q1?', answer: 'Original answer in manifest.' },
          ],
          renderedHtml: `
            <details><summary>Q1?</summary><p>Visible DOM text drifted from JSON-LD!</p></details>
            <script type="application/ld+json">${JSON.stringify({
              '@context': 'https://schema.org',
              '@type': 'FAQPage',
              mainEntity: [
                {
                  '@type': 'Question',
                  name: 'Q1?',
                  acceptedAnswer: { '@type': 'Answer', text: 'Original answer in manifest.' },
                },
              ],
            })}</script>
          `,
        },
        {
          path: '/alternatives/bar',
          title: 'This Title Is Deliberately Far Too Long For Google SERP Display &amp; Fails',
          description: 'Shared duplicate description used across multiple pages to trigger error.',
          body: repeatWords('valid', 320),
          faqs: [{ question: 'Q2?', answer: 'Answer 2.' }],
        },
      ],
    }

    const report = validatePseoManifest(badManifest)
    expect(report.ok).toBe(false)
    const codes = new Set(report.issues.map((i) => i.code))
    expect(codes.has('TITLE_TOO_LONG')).toBe(true)
    expect(codes.has('DUPLICATE_TITLE')).toBe(true)
    expect(codes.has('DUPLICATE_DESCRIPTION')).toBe(true)
    expect(codes.has('THIN_CONTENT')).toBe(true)
    expect(codes.has('FAQ_DETAILS_JSONLD_MISMATCH')).toBe(true)
  })

  it('decodes HTML entities before applying the 60-character title budget', () => {
    // 59 decoded chars, 67 raw chars because of &amp; and &mdash;
    const titleWithEntities = 'Fast Stripe &amp; Paddle Alternative &mdash; Edge Billing!!'
    const manifest: PseoManifest = {
      site: { name: 'EdgePay', baseUrl: 'https://edgepay.example.com' },
      pages: [
        {
          path: '/tools/pricing-calc',
          title: titleWithEntities,
          description: 'Calculate SaaS fees across Stripe, Paddle, and Dodo Payments instantly.',
          body: repeatWords('pricing', 210),
        },
      ],
    }
    const report = validatePseoManifest(manifest)
    expect(report.ok).toBe(true)
    // "Hello" + "world" + 4 CJK chars ("你好世界") = 6 words ("&amp;" -> "&" punctuation excluded)
    expect(countContentWords('Hello <strong>world</strong> &amp; 你好世界')).toBe(6)
  })

  it('generates Sitemap XML, llms.txt fragment, BreadcrumbList + FAQPage + WebApplication JSON-LD, and Astro/MDX manifests', () => {
    const manifest = createValidManifest()
    const artifacts = generatePseoArtifacts(manifest, {
      strict: true,
      generatedAt: '2026-12-31T00:00:00.000Z',
    })

    expect(artifacts.validation.ok).toBe(true)
    expect(artifacts.sitemapXml).toContain('<loc>https://aisaaskit.app/alternatives/paddle</loc>')
    expect(artifacts.sitemapXml).toContain('<loc>https://aisaaskit.app/tools/json-formatter</loc>')
    expect(artifacts.llmsTxtFragment).toContain('## Alternatives')
    expect(artifacts.llmsTxtFragment).toContain('## Tools')
    expect(artifacts.llmsTxt).toContain('# AISaaS Kit')
    expect(artifacts.llmsTxt).toContain('https://aisaaskit.app/sitemap.xml')

    const altPage = artifacts.pages[0]!
    expect(altPage.jsonLd.breadcrumbList['@type']).toBe('BreadcrumbList')
    expect(altPage.jsonLd.faqPage?.['@type']).toBe('FAQPage')
    expect(altPage.jsonLd.webApplication['@type']).toBe('WebApplication')
    expect(altPage.mdx).toContain('## Feature Comparison')
    expect(altPage.mdx).toContain('<details>')
    expect(altPage.mdx).toContain('application/ld+json')
    expect(artifacts.astroDataManifest.pages).toHaveLength(2)
    expect(artifacts.files['sitemap.xml']).toBe(artifacts.sitemapXml)
    expect(artifacts.files['pseo-manifest.json']).toContain('"schemaVersion": "1.0"')
    expect(artifacts.files['pages/alternatives/paddle.mdx']).toBe(altPage.mdx)

    // Re-validating generated MDX HTML snippet confirms 100% FAQ <details> <-> JSON-LD parity
    const recheck = validatePseoManifest({
      ...manifest,
      pages: manifest.pages.map((p, i) => ({
        ...p,
        renderedHtml: artifacts.pages[i]!.mdx,
      })),
    })
    expect(recheck.ok).toBe(true)
  })

  it('supports CLI plugin command execution (pseo.validate & pseo.generate)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pseo-plugin-test-'))
    try {
      const manifestPath = join(tmp, 'manifest.json')
      const outDir = join(tmp, 'out')
      writeFileSync(manifestPath, JSON.stringify(createValidManifest(), null, 2), 'utf8')

      const valRes = await executePseoPluginCommand('pseo.validate', {
        cwd: tmp,
        flags: { manifest: manifestPath },
      })
      expect(valRes.ok).toBe(true)

      const genRes = await executePseoPluginCommand('pseo.generate', {
        cwd: tmp,
        flags: { manifest: manifestPath, 'out-dir': outDir },
      })
      expect(genRes.ok).toBe(true)
      expect(genRes.pages_generated).toBe(2)
      expect(readFileSync(join(outDir, 'sitemap.xml'), 'utf8')).toContain(
        'https://aisaaskit.app/alternatives/paddle',
      )
      expect(readFileSync(join(outDir, 'pseo-manifest.json'), 'utf8')).toContain(
        '/tools/json-formatter',
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('ships valid CLI plugin manifest files (plugin.json, commands.json, entry.mjs)', () => {
    const pkgRoot = join(import.meta.dirname, '..', '..')
    const pluginJson = JSON.parse(readFileSync(join(pkgRoot, 'plugin.json'), 'utf8')) as Record<
      string,
      unknown
    >
    const commandsJson = JSON.parse(
      readFileSync(join(pkgRoot, 'commands.json'), 'utf8'),
    ) as Array<Record<string, unknown>>

    expect(pluginJson.plugin_id).toBe('aisaaskit-plugin-pseo')
    expect(pluginJson.service).toBe('pseo')
    expect(pluginJson.cli_api).toBe('^2.0.0')
    expect(pluginJson.commands).toBe('./commands.json')
    expect(pluginJson.entry).toBe('./entry.mjs')
    expect(commandsJson.map((c) => c.id)).toEqual(['pseo.validate', 'pseo.generate'])
    for (const cmd of commandsJson) {
      expect(Array.isArray(cmd.path)).toBe(true)
      expect((cmd.path as string[])[0]).toBe('pseo')
    }
  })
})
