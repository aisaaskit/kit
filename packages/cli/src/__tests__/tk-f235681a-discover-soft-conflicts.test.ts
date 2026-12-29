import { describe, expect, it } from 'vitest'
import {
  checkPortfolioCollisions,
  detectSerpCompetitorSoftConflicts,
} from '../services/discover/index.js'

async function withConsoleEnv<T>(fn: () => Promise<T>): Promise<T> {
  const prevUrl = process.env.AISAAS_CONSOLE_URL
  const prevTok = process.env.AISAAS_CONSOLE_TOKEN
  const prevEnv = process.env.AISAAS_ENV
  process.env.AISAAS_CONSOLE_URL = 'https://console.test.local'
  process.env.AISAAS_CONSOLE_TOKEN = 'test-token-123'
  process.env.AISAAS_ENV = 'production'
  try {
    return await fn()
  } finally {
    if (prevUrl === undefined) delete process.env.AISAAS_CONSOLE_URL
    else process.env.AISAAS_CONSOLE_URL = prevUrl
    if (prevTok === undefined) delete process.env.AISAAS_CONSOLE_TOKEN
    else process.env.AISAAS_CONSOLE_TOKEN = prevTok
    if (prevEnv === undefined) delete process.env.AISAAS_ENV
    else process.env.AISAAS_ENV = prevEnv
  }
}

const DTCSHIELD_WIKI_MD = `---
slug: site/dtcshield
page_type: site
domain: ecommerce_dtc
---
# DTCShield (\`dtcshield.com\`) 站点档案

- **最高 ROI 蓝海词**：\`supplement facts label maker\`（5,400/月，KD 3）、\`supplement facts label template\`（1,000/月，KD 4）、\`supplement facts label generator\`（720/月，KD 16）、\`structure function claims\`（590/月）、\`recipal\` 竞品对比词（60,500/月）。
- 已落地 \`010-credits-ledger.sql\` 与 \`?embed=1\`。
`

const NTS_WIKI_MD = `---
slug: site/nametracingsheets
page_type: site
domain: education
---
# Name Tracing Sheets (\`nametracingsheets.com\`) 站点档案

- 核心目标词：\`name tracing worksheet\`、\`cursive name tracing\`、\`preschool name tracing sheets\`。
`

describe('TK-f235681a: discover brief soft_conflicts (Wiki site/* + fleet tracked keywords & competitors)', () => {
  it('flags dtcshield semantic overlap for "nutrition facts label generator" even when AppGraph routes do not match', async () => {
    const mockFetch = async (url: string | URL) => {
      const u = String(url)
      if (u.endsWith('/v1/control/projects')) {
        return new Response(
          JSON.stringify({
            projects: [
              { project_id: 'dtcshield', name: 'DTCShield', domain: 'dtcshield.com' },
              { project_id: 'nts', name: 'Name Tracing Sheets', domain: 'nametracingsheets.com' },
            ],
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
                title: 'DTCShield (dtcshield.com) 站点档案',
                summary: '补剂合规扫描器与 Supplement Facts 标签生成器',
                markdown: DTCSHIELD_WIKI_MD,
              },
              {
                slug: 'site/nametracingsheets',
                page_type: 'site',
                title: 'Name Tracing Sheets 站点档案',
                summary: '零登录幼教描红生成器',
                markdown: NTS_WIKI_MD,
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes('/v1/projects/dtcshield/environments/production/seo')) {
        return new Response(
          JSON.stringify({
            top_queries: [
              { query: 'supplement facts label panel', clicks: 1, impressions: 12 },
              { query: '21 cfr 101.36', clicks: 0, impressions: 5 },
            ],
            openseo: {
              geo_intelligence: {
                competitors: [
                  { domain: 'dtcshield.com', name: 'DTCShield', own: true },
                  { domain: 'recipal.com', name: 'ReciPal', own: false },
                ],
              },
            },
          }),
          { status: 200 },
        )
      }
      if (u.includes('/graphs/latest') || u.includes('/graph')) {
        return new Response(
          JSON.stringify({
            nodes: [
              { id: 'page:/', kind: 'page', route: '/' },
              { id: 'page:/scan', kind: 'page', route: '/scan' },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    }

    await withConsoleEnv(async () => {
      const res = await checkPortfolioCollisions('nutrition facts label generator', mockFetch as typeof fetch)
      expect(res.checked).toBe(true)
      expect(res.conflicts).toEqual([])
      expect(res.wiki_sites_checked).toBe(2)
      expect(res.tracked_keywords_checked).toBe(2)

      const wikiHit = res.soft_conflicts.find((c) => c.site === 'dtcshield' && c.source === 'wiki_site')
      expect(wikiHit).toBeDefined()
      expect(wikiHit?.match_type).toBe('semantic_keyword')
      expect(wikiHit?.matched_terms).toContain('supplement facts label maker')
      expect(wikiHit?.shared_tokens).toEqual(expect.arrayContaining(['facts', 'label']))
      expect(wikiHit?.overlap_score).toBeGreaterThanOrEqual(70)

      const kwHit = res.soft_conflicts.find((c) => c.site === 'dtcshield' && c.source === 'tracked_keyword')
      expect(kwHit).toBeDefined()
      expect(kwHit?.matched_terms).toContain('supplement facts label panel')
      expect(kwHit?.shared_tokens).toEqual(expect.arrayContaining(['facts', 'label']))

      // Unrelated clean seeds MUST NOT trigger false positives
      for (const cleanSeed of ['seating chart maker', 'chord progression generator', 'grade rubric generator']) {
        const clean = await checkPortfolioCollisions(cleanSeed, mockFetch as typeof fetch)
        expect(clean.conflicts).toEqual([])
        expect(clean.soft_conflicts).toEqual([])
      }
    })
  })

  it('flags competitor overlap for "recipal alternative" from both Wiki site/* and Console tracked competitors', async () => {
    const mockFetch = async (url: string | URL) => {
      const u = String(url)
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
                summary: 'Supplement compliance',
                markdown: DTCSHIELD_WIKI_MD,
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes('/v1/projects/dtcshield/environments/production/seo')) {
        return new Response(
          JSON.stringify({
            top_queries: [],
            openseo: {
              geo_intelligence: {
                competitors: [{ domain: 'recipal.com', name: 'ReciPal', own: false }],
              },
            },
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ nodes: [] }), { status: 200 })
    }

    await withConsoleEnv(async () => {
      const res = await checkPortfolioCollisions('recipal alternative', mockFetch as typeof fetch)
      expect(res.soft_conflicts.some((c) => c.site === 'dtcshield' && c.match_type === 'competitor_overlap')).toBe(
        true,
      )
      // Single backtick token in Wiki no longer triggers 85-pt competitor_overlap false positives
      expect(
        res.soft_conflicts.some((c) => c.source === 'wiki_site' && c.match_type === 'competitor_overlap'),
      ).toBe(false)
      expect(
        res.soft_conflicts.some((c) => c.source === 'tracked_competitor' && c.matched_terms.includes('recipal.com')),
      ).toBe(true)
    })
  })

  it('detectSerpCompetitorSoftConflicts catches SERP competitor domain overlap while ignoring generic platforms', () => {
    const hits = detectSerpCompetitorSoftConflicts(
      [
        { domain: 'www.recipal.com', url: 'https://www.recipal.com/nutrition-facts' },
        { domain: 'fda.gov', url: 'https://www.fda.gov/food' },
        { domain: 'reddit.com', url: 'https://www.reddit.com/r/foodscience' },
      ],
      [
        { site: 'dtcshield', domain: 'recipal.com', name: 'ReciPal' },
        { site: 'dtcshield', domain: 'fda.gov', name: 'FDA' },
      ],
    )
    expect(hits).toHaveLength(1)
    expect(hits[0]?.site).toBe('dtcshield')
    expect(hits[0]?.source).toBe('tracked_competitor')
    expect(hits[0]?.matched_terms).toEqual(['recipal.com'])
  })

  it('degrades gracefully when Wiki and /seo endpoints fail without breaking AppGraph conflicts', async () => {
    const mockFetch = async (url: string | URL) => {
      const u = String(url)
      if (u.endsWith('/v1/control/projects')) {
        return new Response(
          JSON.stringify({
            projects: [{ project_id: 'chaos', name: 'Chaoschemy', domain: 'chaoschemy.com' }],
          }),
          { status: 200 },
        )
      }
      if (u.includes('/graphs/latest')) {
        return new Response(
          JSON.stringify({
            nodes: [{ kind: 'page', route: '/water-sort-solver' }],
          }),
          { status: 200 },
        )
      }
      return new Response('Internal Server Error', { status: 500 })
    }

    await withConsoleEnv(async () => {
      const res = await checkPortfolioCollisions('water sort solver', mockFetch as typeof fetch)
      expect(res.checked).toBe(true)
      expect(res.conflicts).toContain('chaos:/water-sort-solver')
      expect(res.soft_conflicts).toEqual([])
    })
  })

  it('matches tracked_queries from Console portfolio-snapshot and core_keywords frontmatter from Chinese site/* dossiers', async () => {
    const mockFetch = async (url: string | URL) => {
      const u = String(url)
      if (u.includes('/v1/control/opportunities/portfolio-snapshot')) {
        return new Response(
          JSON.stringify({
            ok: true,
            projects: [{ project_id: 'dtcshield', name: 'DTCShield', domain: 'dtcshield.com' }],
            wiki_site_pages: [
              {
                slug: 'site/dtcshield',
                page_type: 'site',
                title: 'DTCShield (dtcshield.com) 站点档案：FDA / FTC 补剂合规扫描器',
                summary: '面向独立站与补剂品牌的 FDA/FTC/Meta 合规自查工具。',
                markdown: [
                  '---',
                  'slug: site/dtcshield',
                  'page_type: site',
                  'core_keywords:',
                  '  - shopify compliance checker',
                  '  - supplement facts label maker',
                  '  - meta ad compliance scanner',
                  '---',
                  '',
                  '# DTCShield 中文站点档案',
                ].join('\n'),
              },
            ],
            graphs_by_project: {},
            seo_by_project: {
              dtcshield: {
                tracked_queries: [
                  { query: 'fda warning letter dietary supplement', clicks: 2, impressions: 40 },
                ],
                competitors: [],
              },
            },
            zero_revenue_prod_sites_count: 5,
          }),
          { status: 200 },
        )
      }
      return new Response('Not Found', { status: 404 })
    }

    await withConsoleEnv(async () => {
      const fmHit = await checkPortfolioCollisions('shopify compliance checker', mockFetch as typeof fetch)
      expect(
        fmHit.soft_conflicts.some(
          (c) => c.site === 'dtcshield' && c.source === 'wiki_site' && c.overlap_score >= 80,
        ),
      ).toBe(true)

      const tqHit = await checkPortfolioCollisions('fda dietary supplement warning', mockFetch as typeof fetch)
      expect(
        tqHit.soft_conflicts.some(
          (c) => c.site === 'dtcshield' && c.source === 'tracked_keyword' && c.overlap_score >= 75,
        ),
      ).toBe(true)
    })
  })
})
