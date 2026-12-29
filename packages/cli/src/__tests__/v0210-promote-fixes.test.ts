import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  analyzePromotionGap,
  classifyRadarCandidate,
  evaluateRadarSignalRelevance,
  generatePromotionKit,
  getPromoteRadarUserAgent,
  parseRadarQueries,
  resolvePromoteAppContext,
  runPromoteRadar,
  scoreAndDraftRadarOpportunity,
  searchRedditRadarThreads,
  smartTrimCopy,
  stripSurroundingQuotes,
} from '../services/growth/promote.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'aisaas-v0210-promote-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.2.10 promote CLI fixes', () => {
  describe('TK-04f560f251ab: promote.radar --query parsing & relevance filtering', () => {
    it('preserves multi-word queries intact, strips surrounding quotes, and splits only on commas or repeated flags', () => {
      expect(stripSurroundingQuotes('"google merchant center misrepresentation"')).toBe(
        'google merchant center misrepresentation',
      )
      expect(stripSurroundingQuotes('\\"google')).toBe('google')
      expect(stripSurroundingQuotes("'shopify suspension'")).toBe('shopify suspension')

      // Standard multi-word query: NEVER split on spaces
      expect(
        parseRadarQueries({
          query: '"google merchant center misrepresentation"',
        }),
      ).toEqual(['google merchant center misrepresentation'])

      // Broken naive whitespace-split argv: --query "\"google" + positionals ["merchant", "center", "misrepresentation\""]
      expect(
        parseRadarQueries({
          query: ['"google'],
          extraPositionals: ['merchant', 'center', 'misrepresentation"'],
        }),
      ).toEqual(['google merchant center misrepresentation'])

      // Unquoted multi-word argv: --query google + positionals ["merchant", "center", "misrepresentation"]
      expect(
        parseRadarQueries({
          query: ['google'],
          extraPositionals: ['merchant', 'center', 'misrepresentation'],
        }),
      ).toEqual(['google merchant center misrepresentation'])

      // Comma-separated multi-query string
      expect(
        parseRadarQueries({
          query: '"google merchant center misrepresentation", shopify feed suspension',
        }),
      ).toEqual(['google merchant center misrepresentation', 'shopify feed suspension'])

      // Repeated --query flags + competitor
      expect(
        parseRadarQueries({
          query: ['google merchant center misrepresentation', 'product feed validator'],
          competitor: '"DataFeedWatch"',
        }),
      ).toEqual([
        'google merchant center misrepresentation',
        'product feed validator',
        'DataFeedWatch alternative',
      ])
    })

    it('sends intact multi-word query to search APIs and filters out unrelated mega-repos like mui/material-ui', async () => {
      const app = resolvePromoteAppContext({
        appId: 'storevet',
        explicitUrl: 'https://storevet.app',
        explicitSiteType: 'tool',
      })
      const requestedUrls: string[] = []
      const nowMs = Date.parse('2026-12-22T00:00:00.000Z')

      const mockFetch = async (input: string | URL | Request) => {
        const url = String(input)
        requestedUrls.push(url)

        if (url.includes('api.github.com/search/repositories')) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  full_name: 'mui/material-ui',
                  description:
                    "Material UI: Comprehensive React component library that implements Google's Material Design.",
                  stargazers_count: 95000,
                  open_issues_count: 1400,
                  html_url: 'https://github.com/mui/material-ui',
                  updated_at: '2026-12-21T10:00:00.000Z',
                },
                {
                  full_name: 'facebook/react',
                  description: 'The library for web and native user interfaces.',
                  stargazers_count: 230000,
                  open_issues_count: 900,
                  html_url: 'https://github.com/facebook/react',
                  updated_at: '2026-12-21T10:00:00.000Z',
                },
                {
                  full_name: 'ecom-tools/gmc-misrepresentation-auditor',
                  description:
                    'Check Shopify stores for Google Merchant Center misrepresentation suspension triggers.',
                  stargazers_count: 48,
                  open_issues_count: 4,
                  html_url: 'https://github.com/ecom-tools/gmc-misrepresentation-auditor',
                  updated_at: '2026-12-21T08:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        if (url.includes('api.github.com/search/issues')) {
          return new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }

        if (url.includes('hn.algolia.com')) {
          return new Response(
            JSON.stringify({
              hits: [
                {
                  objectID: '9001',
                  title:
                    'Looking for a tool to fix Google Merchant Center misrepresentation suspensions?',
                  points: 35,
                  num_comments: 9,
                  created_at: '2026-12-21T09:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        return new Response(JSON.stringify({ data: { children: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }

      const report = await runPromoteRadar({
        app,
        query: ['"google'],
        extraPositionals: ['merchant', 'center', 'misrepresentation"'],
        limit: 5,
        nowMs,
        fetchImpl: mockFetch as typeof fetch,
      })

      // Intact multi-word query preserved — never truncated to ["\"google"]
      expect(report.queries).toEqual(['google merchant center misrepresentation'])
      expect(
        requestedUrls.some((u) =>
          u.includes('google%20merchant%20center%20misrepresentation'),
        ),
      ).toBe(true)

      // Unrelated mega-repos filtered out of BOTH opportunities and competitor_repos
      expect(report.opportunities.some((o) => o.title.includes('mui/material-ui'))).toBe(false)
      expect(report.opportunities.some((o) => o.title.includes('facebook/react'))).toBe(false)
      expect(report.competitor_repos.some((r) => r.repo_slug === 'mui/material-ui')).toBe(false)
      expect(report.competitor_repos.some((r) => r.repo_slug === 'facebook/react')).toBe(false)
      expect(report.filtered_irrelevant_count).toBeGreaterThanOrEqual(2)

      // Relevant standalone GitHub tool repo captured in competitor_repos (not pitched PRs in opportunities),
      // while relevant HN discussion stays in actionable opportunities
      expect(
        report.opportunities.some((o) => o.title.includes('gmc-misrepresentation-auditor')),
      ).toBe(false)
      expect(
        report.competitor_repos.some((r) => r.repo_slug === 'ecom-tools/gmc-misrepresentation-auditor'),
      ).toBe(true)
      expect(
        report.opportunities.some((o) =>
          o.title.includes('Google Merchant Center misrepresentation'),
        ),
      ).toBe(true)
    })

    it('rejects ambiguous single-token mega-repo matches and generic competitor-word-only matches', () => {
      const muiSignal = {
        source: 'github' as const,
        title:
          "mui/material-ui — Comprehensive React component library implementing Google's Material Design",
        score: 95000,
        comments: 1400,
        url: 'https://github.com/mui/material-ui',
      }
      // Even with a single ambiguous word query "google", mui/material-ui does not match in repo slug
      expect(evaluateRadarSignalRelevance(muiSignal, ['google']).relevant).toBe(false)

      // Competitor query "DataFeedWatch alternative" must require "DataFeedWatch", not just "alternative"
      const genericAltRepo = {
        source: 'github' as const,
        title: 'someorg/css-kit — Lightweight alternative CSS framework',
        score: 5000,
        comments: 30,
        url: 'https://github.com/someorg/css-kit',
      }
      expect(
        evaluateRadarSignalRelevance(genericAltRepo, ['DataFeedWatch alternative']).relevant,
      ).toBe(false)

      const realCompRepo = {
        source: 'github' as const,
        title: 'feedops/datafeedwatch-migrator — Export DataFeedWatch rules to open format',
        score: 18,
        comments: 2,
        url: 'https://github.com/feedops/datafeedwatch-migrator',
      }
      expect(
        evaluateRadarSignalRelevance(realCompRepo, ['DataFeedWatch alternative']).relevant,
      ).toBe(true)
    })

    it('reconstructs split/quoted --query end-to-end via runCli promote radar', async () => {
      const origFetch = globalThis.fetch
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input)
        if (url.includes('api.github.com/search/repositories')) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  full_name: 'mui/material-ui',
                  description: "React UI library implementing Google's Material Design.",
                  stargazers_count: 95000,
                  open_issues_count: 1400,
                  html_url: 'https://github.com/mui/material-ui',
                  updated_at: '2026-12-21T10:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.includes('hn.algolia.com')) {
          return new Response(
            JSON.stringify({
              hits: [
                {
                  objectID: '777',
                  title: 'How to fix Google Merchant Center misrepresentation suspension?',
                  points: 21,
                  num_comments: 4,
                  created_at: '2026-12-21T00:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({ items: [], data: { children: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch

      try {
        const cliRes = await runCli([
          'growth',
          'promote',
          'radar',
          '--project',
          'storevet',
          '--query',
          '"google',
          'merchant',
          'center',
          'misrepresentation"',
          '--limit',
          '3',
          '--json',
        ])
        expect(cliRes.exitCode).toBe(EXIT_CODES.OK)
        const data = JSON.parse(cliRes.stdout).data as {
          queries: string[]
          opportunities: Array<{ title: string }>
        }
        expect(data.queries).toEqual(['google merchant center misrepresentation'])
        expect(data.opportunities.some((o) => o.title.includes('mui/material-ui'))).toBe(false)
        expect(data.opportunities.some((o) => o.title.includes('Merchant Center misrepresentation'))).toBe(
          true,
        )
      } finally {
        globalThis.fetch = origFetch
      }
    })
  })

  describe('TK-d15ab8686ec5: promote.radar multi-query source_status aggregation', () => {
    it('accumulates counts across queries instead of overwriting with last query 0s and flags degraded sources', async () => {
      const app = resolvePromoteAppContext({
        appId: 'feedfinch',
        explicitUrl: 'https://feedfinch.app',
        explicitSiteType: 'tool',
      })
      const nowMs = Date.parse('2026-12-22T00:00:00.000Z')

      const mockFetch = async (input: string | URL | Request) => {
        const url = String(input)
        const isFirstQuery = url.includes('product%20feed%20validator')

        if (url.includes('pullpush.io') || url.includes('reddit.com')) {
          throw new DOMException('This operation was aborted', 'AbortError')
        }

        if (url.includes('hn.algolia.com')) {
          const hits = isFirstQuery
            ? Array.from({ length: 10 }, (_, idx) => ({
                objectID: `hn-${idx + 1}`,
                title: `Need a fast product feed validator for Google Shopping (#${idx + 1})?`,
                points: 20 - idx,
                num_comments: 4,
                created_at: '2026-12-21T12:00:00.000Z',
              }))
            : []
          return new Response(JSON.stringify({ hits }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }

        if (url.includes('api.github.com/search/repositories')) {
          const items = isFirstQuery
            ? Array.from({ length: 15 }, (_, idx) => ({
                full_name: `ecom/product-feed-validator-${idx + 1}`,
                description: `Product feed validator tool #${idx + 1} for Merchant Center XML/CSV`,
                stargazers_count: 50 - idx,
                open_issues_count: 3,
                html_url: `https://github.com/ecom/product-feed-validator-${idx + 1}`,
                updated_at: '2026-12-21T11:00:00.000Z',
              }))
            : []
          return new Response(JSON.stringify({ items }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }

        if (url.includes('api.github.com/search/issues')) {
          return new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }

        return new Response(JSON.stringify({}), { status: 404 })
      }

      const report = await runPromoteRadar({
        app,
        query: 'product feed validator',
        competitor: 'DataFeedWatch',
        limit: 15,
        nowMs,
        fetchImpl: mockFetch as typeof fetch,
      })

      expect(report.queries).toEqual(['product feed validator', 'DataFeedWatch alternative'])
      expect(report.total_candidates).toBe(25)

      // Accumulated counts preserved (NOT overwritten by query 2's 0!)
      expect(report.source_status.github).toBe('ok (15)')
      expect(report.source_status.hackernews).toBe('ok (10)')
      expect(report.source_status.reddit).toContain('degraded')

      // Degraded flag + per-source structured breakdown
      expect(report.degraded).toBe(true)
      expect(report.degraded_sources).toEqual(['reddit'])

      expect(report.source_details.github.count).toBe(15)
      expect(report.source_details.github.matched_count).toBe(15)
      expect(report.source_details.github.queries_succeeded).toBe(2)
      expect(report.source_details.github.queries_failed).toBe(0)
      expect(report.source_details.github.degraded).toBe(false)
      expect(report.source_details.github.per_query).toEqual([
        { query: 'product feed validator', status: 'ok', count: 15 },
        { query: 'DataFeedWatch alternative', status: 'ok', count: 0 },
      ])

      expect(report.source_details.hackernews.count).toBe(10)
      expect(report.source_details.hackernews.queries_succeeded).toBe(2)
      expect(report.source_details.hackernews.queries_failed).toBe(0)

      expect(report.source_details.reddit.count).toBe(0)
      expect(report.source_details.reddit.queries_succeeded).toBe(0)
      expect(report.source_details.reddit.queries_failed).toBe(2)
      expect(report.source_details.reddit.degraded).toBe(true)
    })

    it('reports partial status when a source succeeds on query 1 and fails on query 2', async () => {
      const app = resolvePromoteAppContext({
        appId: 'feedfinch',
        explicitUrl: 'https://feedfinch.app',
        explicitSiteType: 'tool',
      })

      const mockFetch = async (input: string | URL | Request) => {
        const url = String(input)
        const isFirstQuery = url.includes('product%20feed%20validator')

        if (url.includes('hn.algolia.com')) {
          if (!isFirstQuery) {
            return new Response('rate limited', { status: 429 })
          }
          return new Response(
            JSON.stringify({
              hits: [
                {
                  objectID: '1',
                  title: 'Best product feed validator for Shopify?',
                  points: 12,
                  num_comments: 3,
                  created_at: '2026-12-21T00:00:00.000Z',
                },
                {
                  objectID: '2',
                  title: 'How to validate Google product feed XML locally?',
                  points: 8,
                  num_comments: 2,
                  created_at: '2026-12-21T00:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        if (url.includes('api.github.com')) {
          return new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }

        return new Response(JSON.stringify({ data: { children: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }

      const report = await runPromoteRadar({
        app,
        query: 'product feed validator',
        competitor: 'DataFeedWatch',
        fetchImpl: mockFetch as typeof fetch,
      })

      expect(report.degraded).toBe(true)
      expect(report.degraded_sources).toEqual(['hackernews'])
      expect(report.source_details.hackernews.status).toBe('partial')
      expect(report.source_details.hackernews.count).toBe(2)
      expect(report.source_details.hackernews.queries_succeeded).toBe(1)
      expect(report.source_details.hackernews.queries_failed).toBe(1)
      expect(report.source_status.hackernews).toContain('partial (2;')
      expect(report.source_status.hackernews).toContain('HTTP 429')
    })
  })

  describe('TK-46d3f343f17b: promote.gap normalized catalog matching & transparent accounting', () => {
    it('explains custom non-catalog submissions transparently without contradicting catalog coverage', async () => {
      const app = resolvePromoteAppContext({
        appId: 'feedfinch',
        explicitUrl: 'https://feedfinch.app',
        explicitSiteType: 'tool',
      })

      const gap = await analyzePromotionGap({
        app,
        existingAssets: [
          {
            channel: 'reddit',
            target_name: 'r/shopify',
            submitted_url: 'https://feedfinch.app/?utm_source=reddit&utm_medium=community',
            status: 'submitted',
          },
        ],
      })

      expect(gap.catalog_total).toBe(13)
      expect(gap.catalog_matched_count).toBe(0)
      expect(gap.unmatched_submitted_count).toBe(1)
      expect(gap.submitted_total).toBe(1)
      expect(gap.submitted_count).toBe(1)
      expect(gap.missing_count).toBe(13)
      expect(gap.catalog_matched_count + gap.missing_count).toBe(gap.catalog_total)
      expect(gap.coverage_pct).toBe(0)
      expect(gap.unmatched_submitted).toHaveLength(1)
      expect(gap.unmatched_submitted[0].target_name).toBe('r/shopify')
      expect(gap.coverage_summary).toContain('0/13')
      expect(gap.coverage_summary).toContain('1 additional submission(s)')
    })

    it('matches catalog targets across normalized slugs, aliases, URL hosts, and utm_source', async () => {
      const app = resolvePromoteAppContext({
        appId: 'feedfinch',
        explicitUrl: 'https://feedfinch.app',
        explicitSiteType: 'tool',
      })

      const gap = await analyzePromotionGap({
        app,
        existingAssets: [
          {
            channel: 'community',
            target_name: 'Show HN',
            status: 'submitted',
          },
          {
            channel: 'community',
            target_name: 'product-hunt',
            status: 'live',
          },
          {
            channel: 'directory',
            target_name: 'Alternative To',
            status: 'submitted',
          },
          {
            channel: 'directory',
            target_name: 'Custom Directory Entry',
            submitted_url: 'https://feedfinch.app/?utm_source=saashub&utm_medium=directory',
            status: 'submitted',
          },
          {
            channel: 'github_pr',
            title: 'Add FeedFinch to awesome-ecommerce',
            url: 'https://github.com/org/awesome-ecommerce/pull/42',
            status: 'submitted',
          },
          {
            channel: 'newsletter',
            target_name: 'Ecommerce Weekly',
            url: 'https://ecomweekly.example.com/issue-19',
            status: 'live',
          },
        ],
      })

      expect(gap.catalog_total).toBe(13)
      expect(gap.catalog_matched_count).toBe(5)
      expect(gap.unmatched_submitted_count).toBe(1)
      expect(gap.submitted_total).toBe(6)
      expect(gap.missing_count).toBe(8)
      expect(gap.catalog_matched_count + gap.missing_count).toBe(gap.catalog_total)
      expect(gap.coverage_pct).toBe(Math.round((5 / 13) * 100))

      const matchedIds = gap.matched_targets.map((t) => t.id).sort()
      expect(matchedIds).toEqual([
        'alternativeto',
        'github-awesome',
        'producthunt',
        'saashub',
        'show-hn',
      ])
      expect(gap.missing_targets.map((t) => t.id).sort()).toEqual([
        'betalist',
        'devhunt',
        'firstindexed',
        'indiehackers',
        'microlaunch',
        'peerlist',
        'saasearch',
        'uneed',
      ])
      expect(gap.unmatched_submitted.map((u) => u.target_name)).toEqual(['Ecommerce Weekly'])
    })

    it('matches game_portal catalog hosts across developer subdomains', async () => {
      const app = resolvePromoteAppContext({
        appId: 'chaos',
        explicitUrl: 'https://chaoschemy.com',
        explicitSiteType: 'game_portal',
      })

      const gap = await analyzePromotionGap({
        app,
        existingAssets: [
          {
            channel: 'store',
            target_name: 'CrazyGames Listing',
            listing_url: 'https://www.crazygames.com/game/chaoschemy',
            status: 'live',
          },
          {
            channel: 'store',
            target_name: 'itch.io',
            status: 'live',
          },
        ],
      })

      expect(gap.catalog_matched_count).toBe(2)
      expect(gap.matched_targets.map((t) => t.id).sort()).toEqual(['crazygames', 'itch-io'])
      expect(gap.missing_count).toBe(gap.catalog_total - gap.catalog_matched_count)
      expect(gap.coverage_pct).toBe(Math.round((2 / gap.catalog_total) * 100))
    })
  })

  describe('TK-64482d9a6a89: promote.kit smart copy extraction & boundary trimming', () => {
    it('trims at sentence or word boundary without mid-word fragments like "It sep" or dangling connectors', () => {
      const twoSentences =
        'FeedFinch validates Google Shopping product feeds fast. It separates critical policy errors from minor warnings.'
      const trimmed60 = smartTrimCopy(twoSentences, 60)
      expect(trimmed60).toBe('FeedFinch validates Google Shopping product feeds fast.')
      expect(trimmed60.length).toBeLessThanOrEqual(60)
      expect(trimmed60).not.toContain('It sep')

      // Domain dot `.app` must NOT be mistaken for a sentence boundary
      const domainProse =
        'FeedFinch.app validates Google Shopping XML and CSV product feeds locally with zero upload and instant rules.'
      const domainTrimmed = smartTrimCopy(domainProse, 60)
      expect(domainTrimmed.length).toBeLessThanOrEqual(60)
      expect(domainTrimmed).not.toBe('FeedFinch.')
      // Must end on a complete word from the original text and never end on a dangling connector
      const words = new Set(domainProse.replace(/[.,]/g, '').split(/\s+/))
      const lastWord = domainTrimmed.replace(/[.,!?]+$/, '').split(/\s+/).pop()!
      expect(words.has(lastWord)).toBe(true)
      expect(/\b(and|or|with|for|to|of|the|a|an)$/i.test(domainTrimmed)).toBe(false)

      // Trailing conjunction stripping
      const trailingConj =
        'Validate Google Shopping product feeds for Shopify stores and automatically catch'
      const stripped = smartTrimCopy(trailingConj, 62)
      expect(stripped).toBe('Validate Google Shopping product feeds for Shopify stores')
    })

    it('prioritizes SEO metadata from aisaas.config.ts, profile.yaml, and landing.ts over raw README prose', () => {
      // 1. aisaas.config.ts beats README.md
      const dirCfg = makeTempDir('aisaas-kit-cfg-')
      writeFileSync(
        join(dirCfg, 'aisaas.config.ts'),
        `export const aisaasConfig = {
  projectId: 'feedfinch',
  name: 'FeedFinch',
  domains: { production: 'https://feedfinch.app' },
  seo: {
    tagline: 'Validate Google Shopping feeds locally in seconds',
    description: 'FeedFinch validates Google Shopping XML and CSV feeds in your browser to catch Merchant Center errors before upload.',
  },
} as const`,
        'utf8',
      )
      writeFileSync(
        join(dirCfg, 'README.md'),
        '# FeedFinch\n\nFeedFinch.app is a proposed internal prototype spec. It separates draft milestones from shipping phases.\n',
        'utf8',
      )

      const appCfg = resolvePromoteAppContext({ projectDir: dirCfg })
      const kitCfg = generatePromotionKit(appCfg)
      const dirCardCfg = kitCfg.assets.directory_card as {
        short_tagline_60: string
        long_description: string
      }
      expect(dirCardCfg.short_tagline_60).toBe('Validate Google Shopping feeds locally in seconds')
      expect(dirCardCfg.long_description).not.toContain('proposed internal prototype')
      expect(dirCardCfg.long_description).toContain('Merchant Center errors before upload.\n\nKey capabilities & routes:')

      // 2. .aisaas/profile.yaml beats README.md when config lacks description
      const dirProf = makeTempDir('aisaas-kit-prof-')
      mkdirSync(join(dirProf, '.aisaas'), { recursive: true })
      writeFileSync(
        join(dirProf, '.aisaas', 'profile.yaml'),
        `project_id: storevet
name: StoreVet
domain: storevet.app
description: "Audit Shopify stores for Google Merchant Center misrepresentation risks in 30 seconds."
`,
        'utf8',
      )
      writeFileSync(
        join(dirProf, 'README.md'),
        '# StoreVet\n\nStoreVet is a proposed internal scaffold repository with raw dev notes.\n',
        'utf8',
      )

      const appProf = resolvePromoteAppContext({ projectDir: dirProf })
      expect(appProf.tagline).toContain('Audit Shopify stores')
      expect(appProf.summary).not.toContain('proposed internal scaffold')

      // 3. web/src/data/landing.ts (LANDING_META.description) beats README.md
      const dirLanding = makeTempDir('aisaas-kit-landing-')
      mkdirSync(join(dirLanding, 'web', 'src', 'data'), { recursive: true })
      writeFileSync(
        join(dirLanding, 'web', 'src', 'data', 'landing.ts'),
        `export const LANDING_META = {
  title: 'FeedFinch — Product Feed Validator',
  description:
    'Validate Google Shopping product feeds locally with zero signup and instant rule diagnostics.',
  canonicalPath: '/',
} as const

export const RELATED_LINKS = [
  { href: '/faq', title: 'FAQ', description: 'Should NOT be selected as site description.' },
] as const
`,
        'utf8',
      )
      writeFileSync(
        join(dirLanding, 'README.md'),
        '# FeedFinch\n\nFeedFinch.app is a proposed design document. It separates phases cleanly.\n',
        'utf8',
      )

      const appLanding = resolvePromoteAppContext({ projectDir: dirLanding, appId: 'feedfinch' })
      expect(appLanding.summary).toBe(
        'Validate Google Shopping product feeds locally with zero signup and instant rule diagnostics.',
      )
      expect(appLanding.summary).not.toContain('Should NOT be selected')
      expect(appLanding.summary).not.toContain('proposed design document')
    })

    it('cleanly trims README fallback without mid-word breaks or awkward mid-sentence concatenation', () => {
      const dirReadme = makeTempDir('aisaas-kit-readme-')
      writeFileSync(
        join(dirReadme, 'README.md'),
        `# FeedFinch

[![CI](https://img.shields.io/badge/ci-passing-green)](https://example.com)

FeedFinch validates [Google Shopping](https://merchants.google.com) product feeds right in your browser. It separates critical policy errors from minor optimization warnings so merchants fix disapprovals before uploading.
`,
        'utf8',
      )

      const app = resolvePromoteAppContext({ projectDir: dirReadme, appId: 'feedfinch' })
      const kit = generatePromotionKit(app)
      const dirCard = kit.assets.directory_card as {
        short_tagline_60: string
        tagline_160: string
        long_description: string
      }

      // No raw markdown links, no mid-word chop
      expect(dirCard.short_tagline_60.length).toBeLessThanOrEqual(60)
      expect(dirCard.short_tagline_60).not.toContain('[Google Shopping]')
      expect(dirCard.short_tagline_60).not.toMatch(/\bIt sep$/i)
      expect(dirCard.tagline_160.length).toBeLessThanOrEqual(160)
      expect(dirCard.tagline_160).toBe(
        'FeedFinch validates Google Shopping product feeds right in your browser.',
      )

      // Sections cleanly separated with \n\n and proper sentence punctuation (never double periods)
      expect(dirCard.long_description).toContain('.\n\nKey capabilities & routes:')
      expect(dirCard.long_description).not.toContain('..')

      const xThread = kit.assets.x_thread as { tweets: Array<{ text: string; within_280: boolean }> }
      expect(xThread.tweets.every((t) => t.within_280)).toBe(true)
      expect(xThread.tweets[0].text).not.toContain('..')
    })
  })

  describe('TK-4d80e87379bf: AI capability site_type inference, llms.txt priority, and boilerplate filtering', () => {
    it('infers site_type=ai_tool when capabilities include ai in aisaas.config.ts or profile.yaml so promote.gap includes AI directories', async () => {
      // 1. aisaas.config.ts with capabilities: ['auth', 'billing', 'ai'] and template: 'tool-first'
      const dirCfg = makeTempDir('aisaas-hscodekit-cfg-')
      writeFileSync(
        join(dirCfg, 'aisaas.config.ts'),
        `export const aisaasConfig = {
  projectId: 'hscodekit',
  name: 'HSCodeKit',
  template: 'tool-first',
  site_type: 'tool',
  domains: { production: 'https://hscodekit.com' },
  capabilities: ['auth', 'billing', 'ai'],
} as const`,
        'utf8',
      )

      const appCfg = resolvePromoteAppContext({ projectDir: dirCfg })
      expect(appCfg.site_type).toBe('ai_tool')
      expect(appCfg.pricing_url).toBe('https://hscodekit.com/pricing')

      const gap = await analyzePromotionGap({ app: appCfg, existingAssets: [] })
      const missingIds = gap.missing_targets.map((t) => t.id)
      expect(missingIds).toContain('taaft')
      expect(missingIds).toContain('toolify')
      expect(missingIds).toContain('futurepedia')

      // 2. .aisaas/profile.yaml with capabilities: [analytics, seo, ai] and site_type: tool
      const dirProf = makeTempDir('aisaas-hscodekit-prof-')
      mkdirSync(join(dirProf, '.aisaas'), { recursive: true })
      writeFileSync(
        join(dirProf, '.aisaas', 'profile.yaml'),
        `project_id: hscodekit
name: HSCodeKit
domain: hscodekit.com
template: tool-first
site_type: tool
capabilities: [analytics, seo, ai]
`,
        'utf8',
      )

      const appProf = resolvePromoteAppContext({ projectDir: dirProf })
      expect(appProf.site_type).toBe('ai_tool')

      // Explicit CLI --site-type override still respected
      const appExplicit = resolvePromoteAppContext({
        projectDir: dirProf,
        explicitSiteType: 'tool',
      })
      expect(appExplicit.site_type).toBe('tool')
    })

    it('prioritizes public/llms.txt strictly ahead of README.md and ignores generic starter boilerplate README lines', () => {
      // 1. public/llms.txt beats README.md & package.json
      const dirLlms = makeTempDir('aisaas-hscodekit-llms-')
      mkdirSync(join(dirLlms, 'public'), { recursive: true })
      writeFileSync(
        join(dirLlms, 'public', 'llms.txt'),
        `# HSCodeKit

> AI-powered HS code lookup and customs tariff classifier for global trade teams.

Classify products into 6-digit and 10-digit HS/HTS codes with duty rate guidance in seconds.

## Key Public Pages
- [Home](https://hscodekit.com/): Instant HS code classifier.
`,
        'utf8',
      )
      writeFileSync(
        join(dirLlms, 'README.md'),
        `# HSCodeKit

The analyzer accepts anonymous text, checks heading structure, links and length, and returns suggestions. It stores summary metrics in D1. CSV downloads require Pro access.
`,
        'utf8',
      )

      const appLlms = resolvePromoteAppContext({ projectDir: dirLlms, appId: 'hscodekit' })
      expect(appLlms.tagline).toBe(
        'AI-powered HS code lookup and customs tariff classifier for global trade teams.',
      )
      expect(appLlms.summary).toContain('HS code lookup and customs tariff classifier')
      expect(appLlms.summary).toContain('Classify products into 6-digit and 10-digit HS/HTS codes')
      expect(appLlms.summary).not.toContain('The analyzer accepts anonymous text')

      // 2. When only boilerplate README.md exists, boilerplate is ignored (never leaks into kit!)
      const dirBoilerplate = makeTempDir('aisaas-boilerplate-readme-')
      writeFileSync(
        join(dirBoilerplate, 'README.md'),
        `# HSCodeKit

The analyzer accepts anonymous text, checks heading structure, links and length, and returns suggestions. It stores summary metrics in D1. CSV downloads require Pro access.

## Local verification

Use Node 24 and pnpm 10. Run the commands below in the generated project.
`,
        'utf8',
      )

      const appBoilerplate = resolvePromoteAppContext({
        projectDir: dirBoilerplate,
        appId: 'hscodekit',
      })
      expect(appBoilerplate.tagline).not.toContain('The analyzer accepts anonymous text')
      expect(appBoilerplate.tagline).not.toContain('Use Node 24')
      expect(appBoilerplate.summary).not.toContain('The analyzer accepts anonymous text')
    })
  })

  describe('TK-6429962bb986: promote.radar GitHub open issue search & repo homepage classification', () => {
    it('classifies curated list repos as awesome_list/pr_submission and standalone repos as repository/competitor_research instead of unanswered_thread', () => {
      expect(
        classifyRadarCandidate({
          source: 'github',
          title: 'trade-ops/hs-code-classifier — Open HS tariff taxonomy',
          url: 'https://github.com/trade-ops/hs-code-classifier',
        }),
      ).toEqual({
        candidate_kind: 'repository',
        action_type: 'competitor_research',
        repo_slug: 'trade-ops/hs-code-classifier',
      })

      expect(
        classifyRadarCandidate({
          source: 'github',
          title: 'trade-ops/awesome-customs — Curated customs and HS code tools',
          url: 'https://github.com/trade-ops/awesome-customs',
        }),
      ).toEqual({
        candidate_kind: 'awesome_list',
        action_type: 'pr_submission',
        repo_slug: 'trade-ops/awesome-customs',
      })

      expect(
        classifyRadarCandidate({
          source: 'github',
          title: '[issue] trade-ops/hs-code-classifier: How to classify mixed electronics?',
          url: 'https://github.com/trade-ops/hs-code-classifier/issues/42',
        }),
      ).toEqual({
        candidate_kind: 'thread',
        action_type: 'community_reply',
      })

      expect(
        classifyRadarCandidate({
          source: 'github',
          title: 'Looking for HS tariff lookup tool',
          url: 'https://github.com/trade-ops/hs-code-classifier/discussions/17',
        }),
      ).toEqual({
        candidate_kind: 'thread',
        action_type: 'community_reply',
      })
    })

    it('searches open GitHub issues via type:issue+state:open, moves standalone repos to competitor_repos, and keeps awesome lists as pr_submission', async () => {
      const app = resolvePromoteAppContext({
        appId: 'hscodekit',
        explicitUrl: 'https://hscodekit.com',
        explicitSiteType: 'ai_tool',
      })
      const requestedUrls: string[] = []
      const nowMs = Date.parse('2026-12-22T00:00:00.000Z')

      const mockFetch = async (input: string | URL | Request) => {
        const url = String(input)
        requestedUrls.push(url)

        if (url.includes('api.github.com/search/issues') && url.includes('type:issue+state:open')) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  title: 'Looking for a fast HS code tariff lookup tool for customs?',
                  html_url: 'https://github.com/trade-ops/customs-cli/issues/88',
                  repository_url: 'https://api.github.com/repos/trade-ops/customs-cli',
                  comments: 0,
                  reactions: { total_count: 5 },
                  updated_at: '2026-12-21T16:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        if (url.includes('api.github.com/search/repositories')) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  full_name: 'trade-ops/hs-code-tariff',
                  description: 'HS code tariff database and customs dataset',
                  stargazers_count: 120,
                  open_issues_count: 0,
                  html_url: 'https://github.com/trade-ops/hs-code-tariff',
                  updated_at: '2026-12-21T12:00:00.000Z',
                },
                {
                  full_name: 'trade-ops/awesome-hs-code-tariff',
                  description: 'Awesome list of HS code tariff tools and APIs',
                  stargazers_count: 85,
                  open_issues_count: 0,
                  html_url: 'https://github.com/trade-ops/awesome-hs-code-tariff',
                  updated_at: '2026-12-21T12:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        return new Response(JSON.stringify({ items: [], hits: [], data: { children: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }

      const report = await runPromoteRadar({
        app,
        query: 'hs code tariff',
        limit: 5,
        nowMs,
        fetchImpl: mockFetch as typeof fetch,
      })

      // Confirmed active /search/issues?q=...+type:issue+state:open query
      expect(
        requestedUrls.some(
          (u) =>
            u.includes('api.github.com/search/issues') && u.includes('type:issue+state:open'),
        ),
      ).toBe(true)

      const issueOpp = report.opportunities.find((o) => o.url.includes('/issues/88'))
      const standaloneInOpps = report.opportunities.find(
        (o) => o.url === 'https://github.com/trade-ops/hs-code-tariff',
      )
      const standaloneComp = report.competitor_repos.find(
        (r) => r.url === 'https://github.com/trade-ops/hs-code-tariff',
      )
      const awesomeOppFromRadar = report.opportunities.find(
        (o) => o.url === 'https://github.com/trade-ops/awesome-hs-code-tariff',
      )

      expect(issueOpp).toBeDefined()
      expect(issueOpp!.candidate_kind).toBe('thread')
      expect(issueOpp!.action_type).toBe('community_reply')
      expect(issueOpp!.matched_signals).toContain('unanswered_thread')
      expect(issueOpp!.reply_draft).toContain('Ran into this exact issue before')

      // Real open issue discussion ranks #1 ahead of awesome lists
      expect(report.opportunities[0].url).toBe('https://github.com/trade-ops/customs-cli/issues/88')

      // Standalone repo homepage: moved to competitor_repos (NEVER in opportunities, NO pr_submission draft)
      expect(standaloneInOpps).toBeUndefined()
      expect(standaloneComp).toBeDefined()
      expect(standaloneComp!.candidate_kind).toBe('repository')
      expect(standaloneComp!.reason).toBe('standalone_competitor_repo')
      expect('reply_draft' in standaloneComp!).toBe(false)

      // Awesome-list repo discovered via targeted awesome-list search stays in opportunities with pr_submission
      expect(awesomeOppFromRadar).toBeDefined()
      expect(awesomeOppFromRadar!.candidate_kind).toBe('awesome_list')
      expect(awesomeOppFromRadar!.action_type).toBe('pr_submission')
      expect(awesomeOppFromRadar!.matched_signals).not.toContain('unanswered_thread')
      expect(awesomeOppFromRadar!.matched_signals).toContain('awesome_list_target')
      expect(awesomeOppFromRadar!.reply_draft).toContain('PR submission pitch')
      expect(awesomeOppFromRadar!.tracked_landing_url).toContain('utm_medium=github_pr')

      // Awesome-list repo homepage scored directly: awesome_list + pr_submission pitch (never unanswered_thread)
      const awesomeOpp = scoreAndDraftRadarOpportunity(
        {
          source: 'github',
          title: 'trade-ops/awesome-hs-code-tariff — Awesome list of HS code tariff tools and APIs',
          score: 85,
          comments: 0,
          url: 'https://github.com/trade-ops/awesome-hs-code-tariff',
          created_at: '2026-12-21T12:00:00.000Z',
        },
        app,
        { nowMs, maxDays: 14, relevance: { relevant: true, relevance_score: 90 } },
      )
      expect(awesomeOpp.candidate_kind).toBe('awesome_list')
      expect(awesomeOpp.action_type).toBe('pr_submission')
      expect(awesomeOpp.matched_signals).not.toContain('unanswered_thread')
      expect(awesomeOpp.matched_signals).toContain('awesome_list_target')
      expect(awesomeOpp.reply_draft).not.toContain('Ran into this exact issue before')
      expect(awesomeOpp.reply_draft).toContain('PR submission pitch')
      expect(awesomeOpp.tracked_landing_url).toContain('utm_medium=github_pr')
    })
  })

  describe('TK-1c5c21d0d489: promote.radar excludes zero-relevance candidates from opportunities and reply drafts', () => {
    it('moves relevance_score===0 off-domain posts like "CCTV and AI business usecases validation" into filtered_zero_relevance with no reply draft', async () => {
      const app = resolvePromoteAppContext({
        appId: 'feedfinch',
        explicitUrl: 'https://feedfinch.app',
        explicitSiteType: 'tool',
      })
      const nowMs = Date.parse('2026-12-22T00:00:00.000Z')

      const mockFetch = async (input: string | URL | Request) => {
        const url = String(input)
        const isValidatorQuery = url.includes('product%20feed%20validator')

        if (url.includes('pullpush.io')) {
          return new Response(
            JSON.stringify({
              data: isValidatorQuery
                ? [
                    {
                      id: 'cctv1',
                      subreddit: 'startups',
                      title: 'CCTV and AI business usecases validation',
                      score: 4,
                      num_comments: 0,
                      permalink: '/r/startups/comments/cctv1/cctv_and_ai_business_usecases_validation/',
                      created_utc: Math.floor(Date.parse('2026-12-21T18:00:00.000Z') / 1000),
                    },
                    {
                      id: 'off2',
                      subreddit: 'Entrepreneur',
                      title: 'How to validate a SaaS landing page headline?',
                      score: 9,
                      num_comments: 0,
                      permalink: '/r/Entrepreneur/comments/off2/validate_landing_page/',
                      created_utc: Math.floor(Date.parse('2026-12-21T16:00:00.000Z') / 1000),
                    },
                  ]
                : [
                    {
                      id: 'dfw1',
                      subreddit: 'shopify',
                      title: 'Looking for a lightweight DataFeedWatch alternative for Shopify feeds?',
                      score: 18,
                      num_comments: 5,
                      permalink: '/r/shopify/comments/dfw1/datafeedwatch_alternative/',
                      created_utc: Math.floor(Date.parse('2026-12-21T14:00:00.000Z') / 1000),
                    },
                  ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        if (url.includes('hn.algolia.com')) {
          return new Response(
            JSON.stringify({
              hits: isValidatorQuery
                ? [
                    {
                      objectID: 'hn-good-1',
                      title: 'Looking for a fast product feed validator for Google Shopping?',
                      points: 27,
                      num_comments: 6,
                      created_at: '2026-12-21T12:00:00.000Z',
                    },
                  ]
                : [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        if (url.includes('api.github.com/search/issues') && url.includes('type:issue+state:open')) {
          return new Response(
            JSON.stringify({
              items: isValidatorQuery
                ? [
                    {
                      title: 'Improve checkout form validation accessibility',
                      html_url: 'https://github.com/ui-org/forms/issues/10',
                      repository_url: 'https://api.github.com/repos/ui-org/forms',
                      comments: 0,
                      reactions: { total_count: 1 },
                      updated_at: '2026-12-21T15:00:00.000Z',
                    },
                    {
                      title: 'Shopify product feed validator fails when GTIN is blank',
                      html_url: 'https://github.com/ecom-ops/feed-cli/issues/44',
                      repository_url: 'https://api.github.com/repos/ecom-ops/feed-cli',
                      comments: 3,
                      reactions: { total_count: 8 },
                      updated_at: '2026-12-21T13:00:00.000Z',
                    },
                  ]
                : [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        return new Response(JSON.stringify({ items: [], hits: [], data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }

      const report = await runPromoteRadar({
        app,
        query: 'product feed validator',
        competitor: 'DataFeedWatch',
        limit: 10,
        nowMs,
        fetchImpl: mockFetch as typeof fetch,
      })

      // Zero-relevance candidates NEVER appear in opportunities or receive reply drafts
      expect(report.opportunities.length).toBe(3)
      expect(report.opportunities.every((o) => (o.relevance_score ?? 0) > 0)).toBe(true)
      expect(report.opportunities.some((o) => o.title.includes('CCTV and AI business usecases validation'))).toBe(false)
      expect(report.opportunities.some((o) => o.title.includes('landing page headline'))).toBe(false)
      expect(report.opportunities.some((o) => o.title.includes('checkout form validation'))).toBe(false)

      // Zero-relevance candidates ARE captured in compact filtered_zero_relevance diagnostics without reply_draft
      expect(report.filtered_irrelevant_count).toBeGreaterThanOrEqual(3)
      expect(report.filtered_zero_relevance).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: 'reddit',
            title: expect.stringContaining('CCTV and AI business usecases validation'),
            relevance_score: 0,
            reason: 'zero_query_relevance',
          }),
          expect.objectContaining({
            source: 'reddit',
            title: expect.stringContaining('landing page headline'),
            relevance_score: 0,
            reason: 'zero_query_relevance',
          }),
          expect.objectContaining({
            source: 'github',
            title: expect.stringContaining('checkout form validation'),
            relevance_score: 0,
            reason: 'zero_query_relevance',
          }),
        ]),
      )
      for (const diag of report.filtered_zero_relevance) {
        expect(diag.relevance_score).toBe(0)
        expect(diag.reason).toBe('zero_query_relevance')
        expect('reply_draft' in diag).toBe(false)
      }

      // Genuine relevant opportunities remain intact with A4 reply drafts
      expect(report.opportunities.some((o) => o.title.includes('product feed validator for Google Shopping'))).toBe(true)
      expect(report.opportunities.some((o) => o.title.includes('DataFeedWatch alternative'))).toBe(true)
      expect(report.opportunities.some((o) => o.title.includes('Shopify product feed validator'))).toBe(true)
    })
  })

  describe('TK-223a9534419f: competitor repo exclusion from pr_submission + Reddit fallback & diagnostics', () => {
    it('moves direct competitor repos to competitor_repos with no pr_submission draft while keeping awesome lists and open GitHub issues in opportunities', async () => {
      const app = resolvePromoteAppContext({
        appId: 'hscodekit',
        explicitUrl: 'https://hscodekit.com',
        explicitSiteType: 'ai_tool',
      })
      const requestedUrls: string[] = []
      const nowMs = Date.parse('2026-12-22T00:00:00.000Z')

      // Curated list patterns classify as awesome_list/pr_submission; standalone tool repos do NOT
      for (const listUrl of [
        'https://github.com/trade-ops/awesome-trade-customs-tech',
        'https://github.com/trade-ops/customs-resources',
        'https://github.com/trade-ops/import-tools-list',
        'https://github.com/trade-ops/trade-directory',
        'https://github.com/trade-ops/curated-fba-tools',
        'https://github.com/trade-ops/best-trade-tools',
      ]) {
        expect(
          classifyRadarCandidate({ source: 'github', title: listUrl, url: listUrl }),
        ).toMatchObject({
          candidate_kind: 'awesome_list',
          action_type: 'pr_submission',
        })
      }

      for (const compUrl of [
        'https://github.com/gjsdly1-star/us-import-landed-cost-calculator',
        'https://github.com/AccioWork/import-duty-calculator',
      ]) {
        expect(
          classifyRadarCandidate({ source: 'github', title: compUrl, url: compUrl }),
        ).toMatchObject({
          candidate_kind: 'repository',
          action_type: 'competitor_research',
        })
      }

      const mockFetch = async (input: string | URL | Request) => {
        const url = String(input)
        requestedUrls.push(url)

        if (url.includes('api.github.com/search/repositories') && url.includes('awesome')) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  full_name: 'trade-ops/awesome-trade-customs-tech',
                  description:
                    'Curated awesome list of global trade, customs, and import duty tools and APIs',
                  stargazers_count: 310,
                  open_issues_count: 2,
                  html_url: 'https://github.com/trade-ops/awesome-trade-customs-tech',
                  updated_at: '2026-12-21T10:00:00.000Z',
                },
                {
                  full_name: 'sindresorhus/awesome',
                  description: 'Awesome lists about all kinds of interesting topics',
                  stargazers_count: 340000,
                  open_issues_count: 50,
                  html_url: 'https://github.com/sindresorhus/awesome',
                  updated_at: '2026-12-21T10:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        if (url.includes('api.github.com/search/repositories')) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  full_name: 'gjsdly1-star/us-import-landed-cost-calculator',
                  description: 'US import landed cost and Amazon FBA duty calculator',
                  stargazers_count: 64,
                  open_issues_count: 3,
                  html_url: 'https://github.com/gjsdly1-star/us-import-landed-cost-calculator',
                  updated_at: '2026-12-21T12:00:00.000Z',
                },
                {
                  full_name: 'AccioWork/import-duty-calculator',
                  description: 'Amazon FBA import duty calculator and tariff estimator',
                  stargazers_count: 42,
                  open_issues_count: 1,
                  html_url: 'https://github.com/AccioWork/import-duty-calculator',
                  updated_at: '2026-12-21T11:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        if (url.includes('api.github.com/search/issues') && url.includes('type:issue+state:open')) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  title: 'Looking for an Amazon FBA duty calculator for US import landed cost?',
                  html_url: 'https://github.com/seller-ops/fba-tools/issues/51',
                  repository_url: 'https://api.github.com/repos/seller-ops/fba-tools',
                  comments: 1,
                  reactions: { total_count: 4 },
                  updated_at: '2026-12-21T15:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        return new Response(JSON.stringify({ items: [], hits: [], data: { children: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }

      const report = await runPromoteRadar({
        app,
        query: 'amazon fba duty calculator',
        limit: 10,
        nowMs,
        fetchImpl: mockFetch as typeof fetch,
      })

      // Triggered targeted `awesome <domain tokens>` GitHub search because open issues were sparse (<3)
      expect(
        requestedUrls.some(
          (u) =>
            u.includes('api.github.com/search/repositories') &&
            u.includes('awesome%20amazon%20fba%20duty'),
        ),
      ).toBe(true)

      // Direct competitor repos MUST NOT appear in opportunities or receive pr_submission pitches
      expect(
        report.opportunities.some((o) =>
          o.url.includes('gjsdly1-star/us-import-landed-cost-calculator'),
        ),
      ).toBe(false)
      expect(
        report.opportunities.some((o) => o.url.includes('AccioWork/import-duty-calculator')),
      ).toBe(false)
      expect(
        report.opportunities.every(
          (o) => o.candidate_kind === 'thread' || o.candidate_kind === 'awesome_list',
        ),
      ).toBe(true)

      // Direct competitor repos ARE surfaced in competitor_repos for research without any PR pitch draft
      const compSlugs = report.competitor_repos.map((r) => r.repo_slug)
      expect(compSlugs).toContain('gjsdly1-star/us-import-landed-cost-calculator')
      expect(compSlugs).toContain('AccioWork/import-duty-calculator')
      for (const comp of report.competitor_repos) {
        expect(comp.candidate_kind).toBe('repository')
        expect(comp.reason).toBe('standalone_competitor_repo')
        expect('reply_draft' in comp).toBe(false)
        expect('action_type' in comp).toBe(false)
      }

      // Genuine awesome-trade-customs-tech (awesome_list) and real open GitHub Issue (thread) stay in opportunities
      const awesomeOpp = report.opportunities.find((o) =>
        o.url.includes('trade-ops/awesome-trade-customs-tech'),
      )
      const issueOpp = report.opportunities.find((o) =>
        o.url.includes('seller-ops/fba-tools/issues/51'),
      )
      expect(awesomeOpp).toBeDefined()
      expect(awesomeOpp!.candidate_kind).toBe('awesome_list')
      expect(awesomeOpp!.action_type).toBe('pr_submission')
      expect(awesomeOpp!.reply_draft).toContain('PR submission pitch')

      expect(issueOpp).toBeDefined()
      expect(issueOpp!.candidate_kind).toBe('thread')
      expect(issueOpp!.action_type).toBe('community_reply')
      expect(issueOpp!.reply_draft).toContain('Full disclosure')

      // Off-domain mega awesome list (sindresorhus/awesome) is still excluded
      expect(report.opportunities.some((o) => o.url.includes('sindresorhus/awesome'))).toBe(false)
    })

    it('retries old.reddit.com with explicit RFC User-Agent when www.reddit.com fails and surfaces actionable diagnostic on double failure', async () => {
      const app = resolvePromoteAppContext({
        appId: 'hscodekit',
        explicitUrl: 'https://hscodekit.com',
        explicitSiteType: 'ai_tool',
      })
      const nowMs = Date.parse('2026-12-22T00:00:00.000Z')
      const expectedUa = getPromoteRadarUserAgent()
      expect(expectedUa).toMatch(/^aisaaskit-cli\/\d+\.\d+\.\d+ \(promote-radar\)$/)

      // Case 1: www.reddit.com fails with 429 -> old.reddit.com retry succeeds cleanly
      const seenHeaders: Array<{ url: string; ua: string | null }> = []
      const fallbackMockFetch = async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const headers = new Headers(init?.headers)
        seenHeaders.push({ url, ua: headers.get('user-agent') })

        if (url.includes('www.reddit.com/search.json')) {
          return new Response('Too Many Requests', { status: 429 })
        }
        if (url.includes('old.reddit.com/search.json')) {
          return new Response(
            JSON.stringify({
              data: {
                children: [
                  {
                    data: {
                      id: 'fba99',
                      subreddit: 'FulfillmentByAmazon',
                      title: 'Looking for an accurate Amazon FBA duty calculator for US imports?',
                      score: 29,
                      num_comments: 7,
                      permalink: '/r/FulfillmentByAmazon/comments/fba99/amazon_fba_duty_calculator/',
                      created_utc: Math.floor(Date.parse('2026-12-21T14:00:00.000Z') / 1000),
                    },
                  },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({ items: [], hits: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }

      const fallbackReport = await runPromoteRadar({
        app,
        query: 'amazon fba duty calculator',
        limit: 5,
        nowMs,
        fetchImpl: fallbackMockFetch as typeof fetch,
      })

      const wwwCall = seenHeaders.find((c) => c.url.includes('www.reddit.com/search.json'))
      const oldCall = seenHeaders.find((c) => c.url.includes('old.reddit.com/search.json'))
      expect(wwwCall?.ua).toBe(expectedUa)
      expect(oldCall?.ua).toBe(expectedUa)
      expect(fallbackReport.degraded).toBe(false)
      expect(fallbackReport.source_status.reddit).toBe('ok (1)')
      expect(
        fallbackReport.opportunities.some(
          (o) => o.source === 'reddit' && o.title.includes('Amazon FBA duty calculator'),
        ),
      ).toBe(true)

      // Case 2: Both www.reddit.com (AbortError) and old.reddit.com (429) fail -> clear actionable degraded reason, NEVER "This operation was aborted"
      const doubleFailMockFetch = async (input: string | URL | Request) => {
        const url = String(input)
        if (url.includes('www.reddit.com/search.json')) {
          throw new DOMException('This operation was aborted', 'AbortError')
        }
        if (url.includes('old.reddit.com/search.json')) {
          return new Response('rate limited', { status: 429 })
        }
        return new Response(JSON.stringify({ items: [], hits: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }

      const directDoubleFail = await searchRedditRadarThreads('amazon fba duty calculator', {
        limit: 5,
        fetchImpl: doubleFailMockFetch as typeof fetch,
      })
      expect(directDoubleFail.ok).toBe(false)
      if (!directDoubleFail.ok) {
        expect(directDoubleFail.attempts).toEqual(['www.reddit.com', 'old.reddit.com', 'api.pullpush.io'])
        expect(directDoubleFail.error).toContain('timeout_or_rate_limited')
        expect(directDoubleFail.error).toContain('REDDIT_ACCESS_TOKEN')
        expect(directDoubleFail.error).toContain('--sources github,hn')
        expect(directDoubleFail.error).not.toContain('This operation was aborted')
      }

      const doubleFailReport = await runPromoteRadar({
        app,
        query: 'amazon fba duty calculator',
        limit: 5,
        nowMs,
        fetchImpl: doubleFailMockFetch as typeof fetch,
      })
      expect(doubleFailReport.degraded).toBe(true)
      expect(doubleFailReport.degraded_sources).toEqual(['reddit'])
      expect(doubleFailReport.source_status.reddit).toContain('timeout_or_rate_limited')
      expect(doubleFailReport.source_status.reddit).toContain('REDDIT_ACCESS_TOKEN')
      expect(doubleFailReport.source_status.reddit).toContain('--sources github,hn')
      expect(doubleFailReport.source_status.reddit).not.toContain('This operation was aborted')

      // Case 3: Passing sources: ['github', 'hn'] skips Reddit cleanly with degraded=false
      const skippedRedditCalls: string[] = []
      const noRedditReport = await runPromoteRadar({
        app,
        query: 'amazon fba duty calculator',
        sources: ['github', 'hn'],
        limit: 5,
        nowMs,
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input)
          if (url.includes('reddit.com') || url.includes('pullpush.io')) {
            skippedRedditCalls.push(url)
          }
          return new Response(JSON.stringify({ items: [], hits: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }) as typeof fetch,
      })
      expect(skippedRedditCalls).toEqual([])
      expect(noRedditReport.degraded).toBe(false)
      expect(noRedditReport.source_status.reddit).toBeUndefined()
    })
  })
})
