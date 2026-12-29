import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { clearVaultCredentialCache } from '../core/credential-vault.js'
import { runCli } from '../index.js'
import {
  checkPortfolioCollisions,
  extractWikiStructuredPhrases,
  fetchPortfolioRemoteSnapshot,
  lookupKeywordsWithCache,
  probeSerpWithCache,
  runPainMining,
  type FetchLike,
} from '../services/discover/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const ISOLATED_ENV_KEYS = [
  'HOME',
  'AISAAS_HOME_DIR',
  'AISAAS_CONFIG_DIR',
  'AISAAS_ENV',
  'AISAAS_CONSOLE_ENV',
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_URL',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_DASHBOARD_URL',
  'AISAAS_DASHBOARD_TOKEN',
  'DASHBOARD_URL',
  'DASHBOARD_PROD_URL',
  'DASHBOARD_SANDBOX_URL',
  'DASHBOARD_API_TOKEN',
  'AISAAS_API_TOKEN',
  'AISAAS_TOKEN',
  'AISAAS_CONTEXT',
  'AISAAS_WORKSPACE',
  'OPENSEO_BASE_URL',
  'OPENSEO_API_URL',
  'OPENSEO_MCP_URL',
  'OPENSEO_API_KEY',
  'DATAFORSEO_LOGIN',
  'DATAFORSEO_PASSWORD',
  'REDDIT_ACCESS_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
] as const

async function withCleanEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved: Record<string, string | undefined> = {}
  const allKeys = new Set<string>([...ISOLATED_ENV_KEYS, ...Object.keys(overrides)])
  for (const k of allKeys) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) process.env[k] = v
  }
  clearVaultCredentialCache()
  try {
    return await fn()
  } finally {
    clearVaultCredentialCache()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

function serpCachePath(cacheDir: string, query: string): string {
  const hash = createHash('sha256').update(query.trim().toLowerCase()).digest('hex').slice(0, 16)
  return join(cacheDir, `serp-${hash}.json`)
}

afterEach(() => {
  vi.unstubAllGlobals()
  clearVaultCredentialCache()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Fix 1: discover brief SERP disk cache persistence & flag controls', () => {
  it('writes SERP + OpenSEO keyword_metrics to disk cache on discover brief and reuses cache on repeat runs', async () => {
    const fakeHome = makeTempDir('aisaas-brief-cache-home-')
    const customCacheDir = makeTempDir('aisaas-brief-cache-dir-')
    const seed = 'invoice reconciliation helper'
    let serpMcpCalls = 0
    let metricsMcpCalls = 0

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/v1/control/credentials/resolve')) {
        return new Response(
          JSON.stringify({
            ok: true,
            source: 'credential_vault',
            count: 1,
            credentials: {
              openseo_api_key: {
                cred_key: 'openseo_api_key',
                source: 'database',
                status: 'active',
                payload: {
                  value: 'oseo_brief_cache_key',
                  base_url: 'https://openseo-brief-cache.test',
                },
                env_vars: {},
              },
            },
            env_vars: {},
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === 'https://openseo-brief-cache.test/mcp') {
        const rpc = JSON.parse(String(init?.body ?? '{}')) as {
          params?: { name?: string; arguments?: Record<string, unknown> }
        }
        const toolName = rpc.params?.name ?? ''
        if (toolName === 'list_projects') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { projects: [{ id: 'proj-brief-cache' }] } },
            }),
            { status: 200 },
          )
        }
        if (toolName === 'get_keyword_metrics') {
          metricsMcpCalls++
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  keywords: [
                    { keyword: seed, search_volume: 2400, keyword_difficulty: 15, cpc: 4.5 },
                  ],
                },
              },
            }),
            { status: 200 },
          )
        }
        if (toolName === 'get_serp_results') {
          serpMcpCalls++
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  results: [
                    {
                      keyword: seed,
                      ok: true,
                      items: [
                        {
                          type: 'organic',
                          position: 1,
                          title: 'Invoice reconciliation helper discussion on Reddit',
                          url: 'https://www.reddit.com/r/accounting/comments/1/invoice_reconciliation/',
                          domain: 'reddit.com',
                        },
                        {
                          type: 'organic',
                          position: 2,
                          title: 'Invoice reconciliation helper workflow guide',
                          url: 'https://medium.com/finance/invoice-reconciliation-helper',
                          domain: 'medium.com',
                        },
                        {
                          type: 'organic',
                          position: 3,
                          title: 'Invoice reconciliation helper Q&A',
                          url: 'https://www.quora.com/invoice-reconciliation-helper',
                          domain: 'quora.com',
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
      if (url.endsWith('/v1/control/projects')) {
        return new Response(JSON.stringify({ projects: [] }), { status: 200 })
      }
      if (url.includes('/v1/control/opportunities/kb/wiki/pages')) {
        return new Response(JSON.stringify({ pages: [] }), { status: 200 })
      }
      if (url.includes('suggestqueries.google.com') || url.includes('duckduckgo.com/ac/')) {
        return new Response(
          JSON.stringify(['seed', ['invoice reconciliation helper', 'monthly invoice reconciliation tool']]),
          { status: 200 },
        )
      }
      if (url.includes('hn.algolia.com')) {
        return new Response(
          JSON.stringify({
            hits: [
              { title: 'Ask HN: Best monthly invoice reconciliation helper?', points: 45, num_comments: 15, objectID: '1' },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.includes('api.github.com') || url.includes('reddit.com') || url.includes('pullpush.io')) {
        return new Response(JSON.stringify({ items: [], data: [] }), { status: 200 })
      }
      if (url.includes('rdap.')) {
        return new Response('Not Found', { status: 404 })
      }
      return new Response('Not Found', { status: 404 })
    }

    await withCleanEnv(
      {
        HOME: fakeHome,
        AISAAS_HOME_DIR: fakeHome,
        AISAAS_CONSOLE_URL: 'https://console-cache-test.local',
        AISAAS_CONSOLE_TOKEN: 'tok-cache-test',
      },
      async () => {
        vi.stubGlobal('fetch', mockFetch)

        // 1. First run writes SERP cache to custom --cache-dir
        const first = await runCli([
          'discover',
          'brief',
          '--seed',
          seed,
          '--cache-dir',
          customCacheDir,
          '--json',
        ])
        expect(first.exitCode).toBe(EXIT_CODES.OK)
        const firstEnv = JSON.parse(first.stdout)
        expect(firstEnv.data.serp_degraded).toBe(false)
        expect(firstEnv.data.keyword_metrics).toEqual({
          search_volume: 2400,
          keyword_difficulty: 15,
          cpc_usd: 4.5,
        })
        expect(firstEnv.data.research_status).toBe('completed')
        expect(firstEnv.data.opportunity_verdict).toBeTruthy()
        expect(serpMcpCalls).toBe(1)
        expect(metricsMcpCalls).toBe(1)

        const cacheFile = serpCachePath(customCacheDir, seed)
        expect(existsSync(cacheFile)).toBe(true)
        const cachedPayload = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
          provider?: string
          results?: unknown[]
          keyword_metrics?: unknown
        }
        expect(cachedPayload.provider).toBe('openseo')
        expect(cachedPayload.results).toHaveLength(3)
        expect(cachedPayload.keyword_metrics).toEqual({
          search_volume: 2400,
          keyword_difficulty: 15,
          cpc_usd: 4.5,
        })

        // 2. Second run hits disk cache -> zero additional OpenSEO MCP calls
        const second = await runCli([
          'discover',
          'brief',
          '--seed',
          seed,
          '--cache-dir',
          customCacheDir,
          '--json',
        ])
        expect(second.exitCode).toBe(EXIT_CODES.OK)
        const secondEnv = JSON.parse(second.stdout)
        expect(secondEnv.data.serp_degraded).toBe(false)
        expect(secondEnv.data.keyword_metrics).toEqual(firstEnv.data.keyword_metrics)
        expect(secondEnv.data.serp_weakness_score).toBe(firstEnv.data.serp_weakness_score)
        expect(serpMcpCalls).toBe(1)
        expect(metricsMcpCalls).toBe(1)

        // 3. --no-cache bypasses disk cache and performs a fresh OpenSEO probe
        const forced = await runCli([
          'discover',
          'brief',
          '--seed',
          seed,
          '--cache-dir',
          customCacheDir,
          '--no-cache',
          '--json',
        ])
        expect(forced.exitCode).toBe(EXIT_CODES.OK)
        expect(serpMcpCalls).toBe(2)
        expect(metricsMcpCalls).toBe(2)

        // 4. --offline reads from disk cache without triggering OpenSEO calls
        const offlineHit = await runCli([
          'discover',
          'brief',
          '--seed',
          seed,
          '--cache-dir',
          customCacheDir,
          '--offline',
          '--json',
        ])
        expect(offlineHit.exitCode).toBe(EXIT_CODES.OK)
        expect(JSON.parse(offlineHit.stdout).data.serp_degraded).toBe(false)
        expect(serpMcpCalls).toBe(2)
        expect(metricsMcpCalls).toBe(2)

        // 5. --dry-run skips writing cache to disk for an uncached directory
        const dryCacheDir = makeTempDir('aisaas-brief-dry-cache-')
        const dryRunRes = await runCli([
          'discover',
          'brief',
          '--seed',
          seed,
          '--cache-dir',
          dryCacheDir,
          '--dry-run',
          '--json',
        ])
        expect(dryRunRes.exitCode).toBe(EXIT_CODES.OK)
        expect(existsSync(serpCachePath(dryCacheDir, seed))).toBe(false)

        // 6. Default cache path (no --cache-dir) persists under ~/.config/aisaas/cache/serp
        const defaultRun = await runCli(['discover', 'brief', '--seed', seed, '--json'])
        expect(defaultRun.exitCode).toBe(EXIT_CODES.OK)
        expect(existsSync(serpCachePath(join(fakeHome, '.config', 'aisaas', 'cache', 'serp'), seed))).toBe(true)
      },
    )
  })
})

describe('Fix 2: Cross-seed portfolio snapshot cache & Wiki site/* pagination >100', () => {
  it('fetches Console portfolio snapshot (projects, wiki, graphs, seo) only ONCE across all seeds in batch --seeds mode', async () => {
    const fakeHome = makeTempDir('aisaas-batch-snap-home-')
    const cacheDir = makeTempDir('aisaas-batch-snap-cache-')

    const counts = {
      projects: 0,
      wiki: 0,
      graphs: 0,
      seo: 0,
    }
    const seenWikiUrls: string[] = []

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      const body = typeof init?.body === 'string' ? init.body : ''

      if (url.endsWith('/v1/control/projects')) {
        counts.projects++
        return new Response(
          JSON.stringify({
            projects: [
              { project_id: 'dtcshield', name: 'DTCShield', domain: 'dtcshield.com' },
              { project_id: 'anglecue', name: 'AngleCue', domain: 'anglecue.app' },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.includes('/v1/control/opportunities/kb/wiki/pages')) {
        counts.wiki++
        seenWikiUrls.push(url)
        return new Response(
          JSON.stringify({
            pages: [
              {
                slug: 'site/dtcshield',
                page_type: 'site',
                title: 'DTCShield',
                summary: 'Supplement label compliance',
                markdown: '## Supplement Facts Label Maker\n\n| Keyword | Volume |\n| --- | --- |\n| supplement facts label generator | 5400 |\n',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.includes('/graphs/latest')) {
        counts.graphs++
        if (url.includes('/projects/anglecue/')) {
          return new Response(
            JSON.stringify({
              nodes: [{ id: 'page:/tiktok-transcript-extractor', kind: 'page', route: '/tiktok-transcript-extractor' }],
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ nodes: [{ id: 'page:/', kind: 'page', route: '/' }] }), { status: 200 })
      }
      if (url.includes('/environments/production/seo')) {
        counts.seo++
        if (url.includes('/projects/dtcshield/')) {
          return new Response(
            JSON.stringify({
              top_queries: [{ query: 'supplement facts label panel', clicks: 5, impressions: 40 }],
              openseo: {
                geo_intelligence: {
                  competitors: [{ domain: 'recipal.com', name: 'ReciPal', own: false }],
                },
              },
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ top_queries: [] }), { status: 200 })
      }
      if (url.includes('suggestqueries.google.com') || url.includes('duckduckgo.com/ac/')) {
        return new Response(JSON.stringify(['q', ['tool online', 'free helper']]), { status: 200 })
      }
      if (url.includes('hn.algolia.com')) {
        return new Response(JSON.stringify({ hits: [] }), { status: 200 })
      }
      if (url.includes('api.github.com') || url.includes('reddit.com') || url.includes('pullpush.io')) {
        return new Response(JSON.stringify({ items: [], data: [] }), { status: 200 })
      }
      if (url.includes('rdap.')) {
        return new Response('Not Found', { status: 404 })
      }
      if (url.includes('lite.duckduckgo.com')) {
        const q = (new URLSearchParams(body).get('q') ?? 'niche tool').trim()
        return new Response(
          `<a class="result-link" href="https://www.reddit.com/r/saas/1">${q} Reddit discussion</a>
           <a class="result-link" href="https://medium.com/niche/2">${q} Medium guide</a>
           <a class="result-link" href="https://quora.com/niche-3">${q} Quora thread</a>`,
          { status: 200 },
        )
      }
      return new Response('Not Found', { status: 404 })
    }

    await withCleanEnv(
      {
        HOME: fakeHome,
        AISAAS_HOME_DIR: fakeHome,
        AISAAS_CONSOLE_URL: 'https://console-batch-snap.test',
        AISAAS_CONSOLE_TOKEN: 'tok-batch-snap',
      },
      async () => {
        vi.stubGlobal('fetch', mockFetch)

        const seeds = [
          'nutrition facts label generator',
          'tiktok transcript extractor',
          'seating chart maker',
          'chord progression generator',
        ].join(',')

        const res = await runCli([
          'discover',
          'brief',
          '--seeds',
          seeds,
          '--cache-dir',
          cacheDir,
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout)
        expect(env.data.mode).toBe('batch')
        expect(env.data.count).toBe(4)

        // Exactly ONE remote snapshot fetch across all 4 seeds (not 4x!)
        expect(counts.projects).toBe(1)
        expect(counts.wiki).toBe(1)
        expect(counts.graphs).toBe(2) // 2 projects x 1 snapshot
        expect(counts.seo).toBe(2) // 2 projects x 1 snapshot
        expect(seenWikiUrls[0]).toContain('limit=500')

        const resultsBySeed = new Map<string, { portfolio_conflicts: string[]; soft_conflicts: Array<{ site: string; match_type: string }> }>(
          (env.data.results as Array<{ seed: string; portfolio_conflicts: string[]; soft_conflicts: Array<{ site: string; match_type: string }> }>).map(
            (r) => [r.seed, r],
          ),
        )
        expect(resultsBySeed.get('tiktok transcript extractor')?.portfolio_conflicts).toContain(
          'anglecue:/tiktok-transcript-extractor',
        )
        expect(
          resultsBySeed
            .get('nutrition facts label generator')
            ?.soft_conflicts.some((c) => c.site === 'dtcshield' && c.match_type === 'semantic_keyword'),
        ).toBe(true)
        expect(resultsBySeed.get('seating chart maker')?.portfolio_conflicts).toEqual([])
        expect(resultsBySeed.get('seating chart maker')?.soft_conflicts).toEqual([])
        expect(resultsBySeed.get('chord progression generator')?.portfolio_conflicts).toEqual([])
        expect(resultsBySeed.get('chord progression generator')?.soft_conflicts).toEqual([])
      },
    )
  })

  it('paginates Wiki site/* pages beyond 100 (up to 500) and reuses pre-fetched remoteSnapshot with zero extra fetches', async () => {
    const fakeHome = makeTempDir('aisaas-wiki-page-home-')
    const wikiRequests: string[] = []

    const page1 = Array.from({ length: 100 }, (_, i) => ({
      slug: `site/portfolio-site-${i + 1}`,
      page_type: 'site',
      title: `Portfolio Site ${i + 1}`,
      summary: `Utility site ${i + 1}`,
      markdown: `## Utility Page ${i + 1}\n`,
    }))
    const page2 = [
      ...Array.from({ length: 49 }, (_, i) => ({
        slug: `site/portfolio-site-${101 + i}`,
        page_type: 'site',
        title: `Portfolio Site ${101 + i}`,
        summary: `Utility site ${101 + i}`,
        markdown: `## Utility Page ${101 + i}\n`,
      })),
      {
        slug: 'site/deep-portfolio-labeler',
        page_type: 'site',
        title: 'Deep Portfolio Labeler',
        summary: 'Food & supplement packaging labels',
        markdown: '## Nutrition Facts Label Generator\n\n| Keyword | Volume |\n| --- | --- |\n| supplement facts label maker | 5400 |\n',
      },
    ]

    const mockFetch: FetchLike = async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/control/projects')) {
        return new Response(
          JSON.stringify({
            projects: [{ project_id: 'deep-portfolio-labeler', name: 'Deep Labeler', domain: 'deeplabeler.com' }],
          }),
          { status: 200 },
        )
      }
      if (url.includes('/v1/control/opportunities/kb/wiki/pages')) {
        wikiRequests.push(url)
        if (!url.includes('cursor=page-2')) {
          return new Response(
            JSON.stringify({ pages: page1, next_cursor: 'page-2', has_more: true }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ pages: page2, has_more: false }), { status: 200 })
      }
      if (url.includes('/graphs/latest') || url.includes('/graph')) {
        return new Response(JSON.stringify({ nodes: [] }), { status: 200 })
      }
      if (url.includes('/seo')) {
        return new Response(JSON.stringify({ top_queries: [] }), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }

    await withCleanEnv(
      {
        HOME: fakeHome,
        AISAAS_HOME_DIR: fakeHome,
        AISAAS_CONSOLE_URL: 'https://console-wiki-pag.test',
        AISAAS_CONSOLE_TOKEN: 'tok-wiki-pag',
      },
      async () => {
        const snapshot = await fetchPortfolioRemoteSnapshot(mockFetch)
        expect(snapshot.portfolioChecked).toBe(true)
        expect(snapshot.wikiSitePages).toHaveLength(150)
        expect(wikiRequests).toHaveLength(2)
        expect(wikiRequests[0]).toContain('limit=500')
        expect(wikiRequests[1]).toContain('cursor=page-2')

        // Reusing remoteSnapshot triggers ZERO network calls while detecting site #150
        const throwingFetch: FetchLike = async () => {
          throw new Error('should not issue network requests when remoteSnapshot is supplied')
        }
        const hit = await checkPortfolioCollisions('nutrition facts label generator', throwingFetch, {
          remoteSnapshot: snapshot,
        })
        expect(hit.checked).toBe(true)
        expect(hit.wiki_sites_checked).toBe(150)
        expect(
          hit.soft_conflicts.some(
            (c) =>
              c.site === 'deep-portfolio-labeler' &&
              c.source === 'wiki_site' &&
              c.match_type === 'semantic_keyword',
          ),
        ).toBe(true)

        const clean = await checkPortfolioCollisions('chord progression generator', throwingFetch, {
          remoteSnapshot: snapshot,
        })
        expect(clean.checked).toBe(true)
        expect(clean.conflicts).toEqual([])
        expect(clean.soft_conflicts).toEqual([])
      },
    )
  })
})

describe('Fix 3: Threading CLI console flags (--context / --workspace / --console-env) into Vault resolution', () => {
  it('threads --context and --workspace into resolveVaultCredentials for discover.keywords, discover.serp, discover.pain, and discover.brief', async () => {
    const fakeHome = makeTempDir('aisaas-vault-flags-home-')
    const configDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify(
        {
          version: 1,
          active_context: 'default-prod',
          contexts: {
            'default-prod': {
              name: 'default-prod',
              dashboard_url: 'https://prod-console.test',
              token: 'tok-prod-default',
              default_env: 'production',
              workspace: 'ws-prod',
            },
            'alt-sandbox': {
              name: 'alt-sandbox',
              dashboard_url: 'https://sandbox-console.test',
              token: 'tok-alt-sandbox',
              default_env: 'sandbox',
              workspace: 'ws-sbx-profile',
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    const vaultCalls: Array<{
      url: string
      auth: string | null
      workspace: string | null
      keys: string[]
    }> = []
    let seenRedditBearer = ''

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      if (url.endsWith('/v1/control/credentials/resolve')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { keys?: string[] }
        vaultCalls.push({
          url,
          auth: headers.get('authorization'),
          workspace: headers.get('x-workspace-id'),
          keys: body.keys ?? [],
        })
        const isReddit = (body.keys ?? []).includes('reddit_access_token')
        if (isReddit) {
          return new Response(
            JSON.stringify({
              ok: true,
              source: 'credential_vault',
              count: 1,
              credentials: {
                reddit_access_token: {
                  cred_key: 'reddit_access_token',
                  source: 'database',
                  status: 'active',
                  payload: { value: 'reddit_oauth_from_alt_sandbox' },
                  env_vars: {},
                },
              },
              env_vars: {},
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({
            ok: true,
            source: 'credential_vault',
            count: 1,
            credentials: {
              openseo_api_key: {
                cred_key: 'openseo_api_key',
                source: 'database',
                status: 'active',
                payload: {
                  value: 'oseo_from_alt_sandbox',
                  base_url: 'https://openseo-alt-sandbox.test',
                },
                env_vars: {},
              },
            },
            env_vars: {},
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === 'https://openseo-alt-sandbox.test/mcp') {
        const rpc = JSON.parse(String(init?.body ?? '{}')) as {
          params?: { name?: string; arguments?: Record<string, unknown> }
        }
        const name = rpc.params?.name ?? ''
        if (name === 'list_projects') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { projects: [{ id: 'proj-alt-sbx' }] } },
            }),
            { status: 200 },
          )
        }
        if (name === 'get_keyword_metrics') {
          const kws = (rpc.params?.arguments?.keywords as string[]) ?? ['csv validator']
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  keywords: kws.map((k) => ({ keyword: k, search_volume: 3200, keyword_difficulty: 12, cpc: 1.2 })),
                },
              },
            }),
            { status: 200 },
          )
        }
        if (name === 'get_serp_results') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  results: [
                    {
                      keyword: 'csv validator',
                      ok: true,
                      items: [
                        {
                          type: 'organic',
                          position: 1,
                          title: 'CSV validator Reddit thread',
                          url: 'https://www.reddit.com/r/data/1',
                          domain: 'reddit.com',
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
      if (url.startsWith('https://oauth.reddit.com/search')) {
        seenRedditBearer = headers.get('authorization') ?? ''
        return new Response(
          JSON.stringify({
            data: {
              children: [
                {
                  data: {
                    subreddit: 'dataengineering',
                    title: 'Looking for a fast csv validator for broken quotes',
                    score: 30,
                    num_comments: 8,
                    permalink: '/r/dataengineering/comments/1/csv_validator/',
                  },
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/v1/control/projects')) {
        return new Response(JSON.stringify({ projects: [] }), { status: 200 })
      }
      if (url.includes('/v1/control/opportunities/kb/wiki/pages')) {
        return new Response(JSON.stringify({ pages: [] }), { status: 200 })
      }
      if (url.includes('suggestqueries.google.com') || url.includes('duckduckgo.com/ac/')) {
        return new Response(JSON.stringify(['q', ['csv validator online']]), { status: 200 })
      }
      if (url.includes('hn.algolia.com')) {
        return new Response(JSON.stringify({ hits: [] }), { status: 200 })
      }
      if (url.includes('api.github.com') || url.includes('pullpush.io') || url.includes('reddit.com')) {
        return new Response(JSON.stringify({ items: [], data: [] }), { status: 200 })
      }
      if (url.includes('rdap.')) {
        return new Response('Not Found', { status: 404 })
      }
      return new Response('Not Found', { status: 404 })
    }

    await withCleanEnv({ HOME: fakeHome, AISAAS_HOME_DIR: fakeHome }, async () => {
      vi.stubGlobal('fetch', mockFetch)

      // 1. discover keywords
      const kwCacheDir = makeTempDir('aisaas-vault-kw-')
      const kwRes = await runCli([
        'discover',
        'keywords',
        '--queries',
        'csv validator',
        '--context',
        'alt-sandbox',
        '--workspace',
        'ws-kw',
        '--cache-dir',
        kwCacheDir,
        '--json',
      ])
      expect(kwRes.exitCode).toBe(EXIT_CODES.OK)
      expect(vaultCalls[vaultCalls.length - 1]).toEqual({
        url: 'https://sandbox-console.test/v1/control/credentials/resolve',
        auth: 'Bearer tok-alt-sandbox',
        workspace: 'ws-kw',
        keys: ['openseo_api_key'],
      })

      // 2. discover serp
      const serpCacheDir = makeTempDir('aisaas-vault-serp-')
      const serpRes = await runCli([
        'discover',
        'serp',
        '--query',
        'csv validator',
        '--context',
        'alt-sandbox',
        '--workspace',
        'ws-serp',
        '--cache-dir',
        serpCacheDir,
        '--json',
      ])
      expect(serpRes.exitCode).toBe(EXIT_CODES.OK)
      expect(vaultCalls[vaultCalls.length - 1]).toEqual({
        url: 'https://sandbox-console.test/v1/control/credentials/resolve',
        auth: 'Bearer tok-alt-sandbox',
        workspace: 'ws-serp',
        keys: ['openseo_api_key'],
      })

      // 3. discover pain
      const painRes = await runCli([
        'discover',
        'pain',
        '--query',
        'csv validator',
        '--context',
        'alt-sandbox',
        '--workspace',
        'ws-pain',
        '--json',
      ])
      expect(painRes.exitCode).toBe(EXIT_CODES.OK)
      expect(seenRedditBearer).toBe('Bearer reddit_oauth_from_alt_sandbox')
      expect(vaultCalls[vaultCalls.length - 1]).toEqual({
        url: 'https://sandbox-console.test/v1/control/credentials/resolve',
        auth: 'Bearer tok-alt-sandbox',
        workspace: 'ws-pain',
        keys: ['reddit_access_token'],
      })

      // 4. discover brief (threads into both OpenSEO SERP + Reddit pain Vault calls)
      const briefCacheDir = makeTempDir('aisaas-vault-brief-')
      const beforeBriefCount = vaultCalls.length
      const briefRes = await runCli([
        'discover',
        'brief',
        '--seed',
        'csv validator',
        '--context',
        'alt-sandbox',
        '--workspace',
        'ws-brief',
        '--cache-dir',
        briefCacheDir,
        '--json',
      ])
      expect(briefRes.exitCode).toBe(EXIT_CODES.OK)
      const briefVaultCalls = vaultCalls.slice(beforeBriefCount)
      expect(briefVaultCalls).toEqual(
        expect.arrayContaining([
          {
            url: 'https://sandbox-console.test/v1/control/credentials/resolve',
            auth: 'Bearer tok-alt-sandbox',
            workspace: 'ws-brief',
            keys: ['openseo_api_key'],
          },
          {
            url: 'https://sandbox-console.test/v1/control/credentials/resolve',
            auth: 'Bearer tok-alt-sandbox',
            workspace: 'ws-brief',
            keys: ['reddit_access_token'],
          },
        ]),
      )
    })
  })

  it('honors --console-env sandbox while defaulting to production when no override is supplied', async () => {
    const fakeHome = makeTempDir('aisaas-console-env-home-')
    const configDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'prod.env'),
      'AISAAS_CONSOLE_URL=https://prod-legacy.test\nAISAAS_CONSOLE_TOKEN=tok-prod-legacy\n',
      'utf8',
    )
    writeFileSync(
      join(configDir, 'sandbox.env'),
      'AISAAS_CONSOLE_URL=https://sbx-legacy.test\nAISAAS_CONSOLE_TOKEN=tok-sbx-legacy\n',
      'utf8',
    )

    const seenVaultTargets: Array<{ url: string; auth: string | null }> = []
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/v1/control/credentials/resolve')) {
        seenVaultTargets.push({
          url,
          auth: new Headers(init?.headers).get('authorization'),
        })
        return new Response(JSON.stringify({ ok: false }), { status: 404 })
      }
      if (url.includes('hn.algolia.com')) return new Response(JSON.stringify({ hits: [] }), { status: 200 })
      if (url.includes('api.github.com') || url.includes('reddit.com') || url.includes('pullpush.io')) {
        return new Response(JSON.stringify({ items: [], data: [] }), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }

    await withCleanEnv({ HOME: fakeHome, AISAAS_HOME_DIR: fakeHome }, async () => {
      vi.stubGlobal('fetch', mockFetch)

      // Explicit --console-env sandbox targets sandbox.env
      await runCli([
        'discover',
        'keywords',
        '--queries',
        'dmarc analyzer',
        '--console-env',
        'sandbox',
        '--cache-dir',
        makeTempDir('aisaas-cenv-sbx-'),
        '--json',
      ])
      expect(seenVaultTargets[0]).toEqual({
        url: 'https://sbx-legacy.test/v1/control/credentials/resolve',
        auth: 'Bearer tok-sbx-legacy',
      })

      // Backward compatibility: programmatic calls with no consoleOpts default to production
      await lookupKeywordsWithCache({
        keywords: ['dmarc analyzer'],
        cacheDir: makeTempDir('aisaas-cenv-prod-kw-'),
        fetchImpl: mockFetch,
      })
      expect(seenVaultTargets[1]).toEqual({
        url: 'https://prod-legacy.test/v1/control/credentials/resolve',
        auth: 'Bearer tok-prod-legacy',
      })

      await probeSerpWithCache({
        query: 'dmarc analyzer',
        cacheDir: makeTempDir('aisaas-cenv-prod-serp-'),
        fetchImpl: mockFetch,
      })
      expect(seenVaultTargets[2]).toEqual({
        url: 'https://prod-legacy.test/v1/control/credentials/resolve',
        auth: 'Bearer tok-prod-legacy',
      })

      await runPainMining('dmarc analyzer', { limit: 2, fetchImpl: mockFetch })
      expect(seenVaultTargets[3]).toEqual({
        url: 'https://prod-legacy.test/v1/control/credentials/resolve',
        auth: 'Bearer tok-prod-legacy',
      })
    })
  })
})

describe('Fix 4: Broadened Wiki site/* structured keyword extraction (headings, bold, tables)', () => {
  it('extractWikiStructuredPhrases captures concise heading/bold/table keywords and filters labels, URLs, numbers, and long sentences', () => {
    const md = `---
slug: site/labelcraft
page_type: site
domain: ecommerce_dtc
---
# LabelCraft Site Profile

## Overview
This is a site profile without any backtick-wrapped keywords.

## 1. Supplement Facts Label Generator (5,400/mo)

### Key Findings
- **dietary supplement compliance checker** is our highest-converting tool.
- **Summary:** Keep monitoring organic conversion rate.
- **Verdict:** Proceed with expansion.

| Target Keyword | Monthly Volume | KD | Reference | Notes |
| --- | --- | --- | --- | --- |
| nutrition facts panel builder | 2,900 | 11 | https://example.com/nutrition | Core landing page |
| fda supplement label maker | $19.99 | 14% | www.fda.gov | This is a very long explanatory sentence describing why this keyword matters for compliance teams in production. |
| 2026-12-27 | 5,400 | 3 | src/pages/index.astro | OPENSEO_API_KEY |

### Next Steps
\`\`\`markdown
## Fake Heading Inside Code Fence
| fake table keyword | 100 |
\`\`\`
`
    const phrases = extractWikiStructuredPhrases(md)
    expect(phrases).toContain('Supplement Facts Label Generator')
    expect(phrases).toContain('dietary supplement compliance checker')
    expect(phrases).toContain('nutrition facts panel builder')
    expect(phrases).toContain('fda supplement label maker')

    // Generic labels, table headers, URLs, numbers, code paths, constants, sentences, and code fences are excluded
    for (const bad of [
      'Overview',
      'Key Findings',
      'Summary',
      'Verdict',
      'Next Steps',
      'Target Keyword',
      'Monthly Volume',
      'Core landing page',
      'https://example.com/nutrition',
      'www.fda.gov',
      '2,900',
      '$19.99',
      '14%',
      '2026-12-27',
      'src/pages/index.astro',
      'OPENSEO_API_KEY',
      'Fake Heading Inside Code Fence',
      'fake table keyword',
    ]) {
      expect(phrases).not.toContain(bad)
    }
    expect(phrases.some((p) => p.includes('explanatory sentence'))).toBe(false)
  })

  it('triggers semantic_keyword soft conflicts from non-backtick Wiki tables/headings/bold without false positives', async () => {
    const fakeHome = makeTempDir('aisaas-structured-soft-home-')
    const nonBacktickWikiMd = `---
slug: site/labelcraft
page_type: site
---
# LabelCraft

## Overview
Compliance tools for CPG brands.

## Compliance
General regulatory background.

## Supplement Facts Label Generator

| Target Keyword | Volume | KD | Notes |
| --- | --- | --- | --- |
| supplement facts label maker | 5,400 | 3 | Live |
| nutrition facts panel builder | 2,900 | 11 | Planned |

### Verdict
- **dietary supplement compliance checker** drives paid trials.
`

    const mockFetch: FetchLike = async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/control/projects')) {
        return new Response(
          JSON.stringify({
            projects: [{ project_id: 'labelcraft', name: 'LabelCraft', domain: 'labelcraft.io' }],
          }),
          { status: 200 },
        )
      }
      if (url.includes('/v1/control/opportunities/kb/wiki/pages')) {
        return new Response(
          JSON.stringify({
            pages: [
              {
                slug: 'site/labelcraft',
                page_type: 'site',
                title: 'LabelCraft',
                summary: 'CPG packaging toolkit',
                markdown: nonBacktickWikiMd,
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.includes('/graphs/latest') || url.includes('/graph')) {
        return new Response(JSON.stringify({ nodes: [{ id: 'page:/', kind: 'page', route: '/' }] }), { status: 200 })
      }
      if (url.includes('/seo')) {
        return new Response(JSON.stringify({ top_queries: [] }), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }

    await withCleanEnv(
      {
        HOME: fakeHome,
        AISAAS_HOME_DIR: fakeHome,
        AISAAS_CONSOLE_URL: 'https://console-structured-soft.test',
        AISAAS_CONSOLE_TOKEN: 'tok-structured-soft',
      },
      async () => {
        // Heading + table keywords trigger semantic_keyword soft conflict
        const headingTableHit = await checkPortfolioCollisions('nutrition facts label generator', mockFetch)
        expect(headingTableHit.checked).toBe(true)
        const softHit = headingTableHit.soft_conflicts.find(
          (c) => c.site === 'labelcraft' && c.source === 'wiki_site' && c.match_type === 'semantic_keyword',
        )
        expect(softHit).toBeDefined()
        expect(softHit?.matched_terms).toEqual(
          expect.arrayContaining([
            'Supplement Facts Label Generator',
            'supplement facts label maker',
            'nutrition facts panel builder',
          ]),
        )
        expect(softHit?.overlap_score).toBeGreaterThanOrEqual(70)

        // Bold phrase triggers semantic_keyword soft conflict
        const boldHit = await checkPortfolioCollisions('supplement compliance checker', mockFetch)
        const boldSoft = boldHit.soft_conflicts.find(
          (c) => c.site === 'labelcraft' && c.source === 'wiki_site' && c.match_type === 'semantic_keyword',
        )
        expect(boldSoft).toBeDefined()
        expect(boldSoft?.matched_terms).toContain('dietary supplement compliance checker')

        // Single-word heading ("## Compliance") MUST NOT trigger false-positive competitor_overlap
        const unrelatedCompliance = await checkPortfolioCollisions('hipaa compliance checklist', mockFetch)
        expect(unrelatedCompliance.conflicts).toEqual([])
        expect(unrelatedCompliance.soft_conflicts).toEqual([])

        // Clean unrelated seeds & generic section titles MUST NOT trigger false positives
        for (const cleanSeed of [
          'seating chart maker',
          'chord progression generator',
          'grade rubric generator',
          'executive summary report',
        ]) {
          const clean = await checkPortfolioCollisions(cleanSeed, mockFetch)
          expect(clean.conflicts).toEqual([])
          expect(clean.soft_conflicts).toEqual([])
        }
      },
    )
  })
})
