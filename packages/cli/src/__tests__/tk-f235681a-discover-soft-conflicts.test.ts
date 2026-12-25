import { describe, expect, it } from 'vitest'
import {
  checkPortfolioCollisions,
  detectSerpCompetitorSoftConflicts,
} from '../services/discover.js'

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

const SHOPGUARD_WIKI_MD = `---
slug: site/shopguard
page_type: site
domain: ecommerce_dtc
---
# ShopGuard (\`shopguard.com\`) 站点档案

- **最高 ROI 蓝海词**：\`supplement facts label maker\`（5,400/月，KD 3）、\`supplement facts label template\`（1,000/月，KD 4）、\`supplement facts label generator\`（720/月，KD 16）、\`structure function claims\`（590/月）、\`recipal\` 竞品对比词（60,500/月）。
- 已落地 \`010-credits-ledger.sql\` 与 \`?embed=1\`。
`

const NTS_WIKI_MD = `---
slug: site/worksheetlab
page_type: site
domain: education
---
# Name Tracing Sheets (\`worksheetlab.com\`) 站点档案

- 核心目标词：\`name tracing worksheet\`、\`cursive name tracing\`、\`preschool name tracing sheets\`。
`

describe('TK-f235681a: discover brief soft_conflicts (Wiki site/* + fleet tracked keywords & competitors)', () => {
  it('flags shopguard semantic overlap for "nutrition facts label generator" even when AppGraph routes do not match', async () => {
    const mockFetch = async (url: string | URL) => {
      const u = String(url)
      if (u.endsWith('/v1/control/projects')) {
        return new Response(
          JSON.stringify({
            projects: [
              { project_id: 'shopguard', name: 'ShopGuard', domain: 'shopguard.com' },
              { project_id: 'nts', name: 'Name Tracing Sheets', domain: 'worksheetlab.com' },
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
                slug: 'site/shopguard',
                page_type: 'site',
                title: 'ShopGuard (shopguard.com) 站点档案',
                summary: '补剂合规扫描器与 Supplement Facts 标签生成器',
                markdown: SHOPGUARD_WIKI_MD,
              },
              {
                slug: 'site/worksheetlab',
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
      if (u.includes('/v1/projects/shopguard/environments/production/seo')) {
        return new Response(
          JSON.stringify({
            top_queries: [
              { query: 'supplement facts label panel', clicks: 1, impressions: 12 },
              { query: '21 cfr 101.36', clicks: 0, impressions: 5 },
            ],
            openseo: {
              geo_intelligence: {
                competitors: [
                  { domain: 'shopguard.com', name: 'ShopGuard', own: true },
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

      const wikiHit = res.soft_conflicts.find((c) => c.site === 'shopguard' && c.source === 'wiki_site')
      expect(wikiHit).toBeDefined()
      expect(wikiHit?.match_type).toBe('semantic_keyword')
      expect(wikiHit?.matched_terms).toContain('supplement facts label maker')
      expect(wikiHit?.shared_tokens).toEqual(expect.arrayContaining(['facts', 'label']))
      expect(wikiHit?.overlap_score).toBeGreaterThanOrEqual(70)

      const kwHit = res.soft_conflicts.find((c) => c.site === 'shopguard' && c.source === 'tracked_keyword')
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
            projects: [{ project_id: 'shopguard', name: 'ShopGuard', domain: 'shopguard.com' }],
          }),
          { status: 200 },
        )
      }
      if (u.includes('/v1/control/opportunities/kb/wiki/pages')) {
        return new Response(
          JSON.stringify({
            pages: [
              {
                slug: 'site/shopguard',
                page_type: 'site',
                title: 'ShopGuard',
                summary: 'Supplement compliance',
                markdown: SHOPGUARD_WIKI_MD,
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes('/v1/projects/shopguard/environments/production/seo')) {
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
      expect(res.soft_conflicts.some((c) => c.site === 'shopguard' && c.match_type === 'competitor_overlap')).toBe(
        true,
      )
      expect(res.soft_conflicts.some((c) => c.source === 'wiki_site' && c.matched_terms.includes('recipal'))).toBe(
        true,
      )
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
        { site: 'shopguard', domain: 'recipal.com', name: 'ReciPal' },
        { site: 'shopguard', domain: 'fda.gov', name: 'FDA' },
      ],
    )
    expect(hits).toHaveLength(1)
    expect(hits[0]?.site).toBe('shopguard')
    expect(hits[0]?.source).toBe('tracked_competitor')
    expect(hits[0]?.matched_terms).toEqual(['recipal.com'])
  })

  it('degrades gracefully when Wiki and /seo endpoints fail without breaking AppGraph conflicts', async () => {
    const mockFetch = async (url: string | URL) => {
      const u = String(url)
      if (u.endsWith('/v1/control/projects')) {
        return new Response(
          JSON.stringify({
            projects: [{ project_id: 'chaos', name: 'Alchemix', domain: 'alchemix.com' }],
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
})
