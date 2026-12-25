import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { clearVaultCredentialCache } from '../core/credential-vault.js'
import { runCli } from '../index.js'
import { probeSerpWithCache, type FetchLike } from '../services/discover.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  clearVaultCredentialCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('TK-82ee8eb5ffcb: OpenSEO MCP get_serp_results, cache backfill, and batch ranked keyword_metrics', () => {
  it('calls OpenSEO MCP /mcp tools/call get_serp_results with User-Agent and preserves organic item.domain over google.com/goto redirects', async () => {
    const cacheDir = makeTempDir('aisaas-tk82-serp-')
    const fakeHome = makeTempDir('aisaas-tk82-home-')
    const seenRequests: Array<{ url: string; method?: string; userAgent?: string | null; body?: string }> = []
    const calledTools: Array<{ name: string; arguments: Record<string, unknown> }> = []

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      const bodyStr = typeof init?.body === 'string' ? init.body : undefined
      seenRequests.push({
        url,
        method: init?.method,
        userAgent: headers.get('user-agent'),
        body: bodyStr,
      })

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
                  value: 'oseo_vault_live_key',
                  base_url: 'https://openseo-tk82-mcp.test',
                },
                env_vars: {
                  OPENSEO_API_KEY: 'oseo_vault_live_key',
                  OPENSEO_API_URL: 'https://openseo-tk82-mcp.test',
                },
              },
            },
            env_vars: {
              OPENSEO_API_KEY: 'oseo_vault_live_key',
              OPENSEO_API_URL: 'https://openseo-tk82-mcp.test',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (url === 'https://openseo-tk82-mcp.test/mcp') {
        expect(headers.get('authorization')).toBe('Bearer oseo_vault_live_key')
        expect(headers.get('user-agent')).toBeTruthy()
        const rpc = JSON.parse(bodyStr ?? '{}') as {
          params?: { name?: string; arguments?: Record<string, unknown> }
        }
        const toolName = rpc.params?.name ?? ''
        const toolArgs = rpc.params?.arguments ?? {}
        calledTools.push({ name: toolName, arguments: toolArgs })

        if (toolName === 'list_projects') {
          return new Response(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  projects: [{ id: 'proj-tk82-1', domain: 'rankcraft.com' }],
                },
              },
            })}\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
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
                      keyword: 'csv validator',
                      ok: true,
                      items: [
                        {
                          type: 'organic',
                          position: 1,
                          title: 'CSV Validator and Linter Online',
                          url: 'https://google.com/goto?url=CAEScgHEIkXX1',
                          domain: 'toolkitbay.com',
                        },
                        {
                          type: 'ai_overview',
                          position: null,
                          title: null,
                          url: null,
                          domain: null,
                        },
                        {
                          type: 'organic',
                          position: 2,
                          title: 'Validate CSV Online',
                          url: 'https://google.com/goto?url=CAESZgHEIkXX2',
                          domain: 'www.reddit.com',
                        },
                        {
                          type: 'people_also_ask',
                          position: null,
                          title: 'How can I validate a CSV file?',
                          url: null,
                          domain: null,
                        },
                      ],
                    },
                  ],
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        if (toolName === 'get_keyword_metrics') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  keywords: [
                    {
                      keyword: 'csv validator',
                      search_volume: 12100,
                      keyword_difficulty: 18,
                      cpc: 0.95,
                      main_intent: 'commercial',
                    },
                  ],
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
      }

      return new Response('not found', { status: 404 })
    }

    await withEnv(
      {
        AISAAS_HOME_DIR: fakeHome,
        HOME: fakeHome,
        AISAAS_CONSOLE_URL: 'https://console.tk82.test',
        AISAAS_CONSOLE_TOKEN: 'tk82-token',
        OPENSEO_API_URL: undefined,
        OPENSEO_API_KEY: undefined,
      },
      async () => {
        const res = await probeSerpWithCache({
          query: 'csv validator',
          cacheDir,
          fetchImpl: mockFetch,
        })

        expect(res.provider).toBe('openseo')
        expect(res.degraded).toBe(false)
        expect(res.cache_hit).toBe(false)
        expect(res.results).toHaveLength(2)
        expect(res.results[0].domain).toBe('toolkitbay.com')
        expect(res.results[1].domain).toBe('reddit.com')
        expect(res.results[1].kind).toBe('ugc_forum')
        expect(res.keyword_metrics).toEqual({
          search_volume: 12100,
          keyword_difficulty: 18,
          cpc_usd: 0.95,
          main_intent: 'commercial',
        })

        // Must call get_serp_results via /mcp and NEVER hit non-existent REST /serp or /keywords/metrics
        const serpCall = calledTools.find((t) => t.name === 'get_serp_results')
        expect(serpCall).toBeDefined()
        expect(serpCall?.arguments).toMatchObject({
          projectId: 'proj-tk82-1',
          queries: [{ keyword: 'csv validator', locationCode: 2840, languageCode: 'en' }],
        })
        expect(seenRequests.some((r) => r.url.endsWith('/serp'))).toBe(false)
        expect(seenRequests.some((r) => r.url.endsWith('/keywords/metrics'))).toBe(false)
      },
    )
  })

  it('backfills missing keyword_metrics on disk cache hit via OpenSEO MCP and persists them to cache', async () => {
    const cacheDir = makeTempDir('aisaas-tk82-backfill-')
    const fakeHome = makeTempDir('aisaas-tk82-backfill-home-')
    const query = 'email extractor'
    const cacheKey = createHash('sha256').update(query).digest('hex').slice(0, 16)
    const cacheFile = join(cacheDir, `serp-${cacheKey}.json`)

    writeFileSync(
      cacheFile,
      JSON.stringify(
        {
          query,
          provider: 'duckduckgo_lite',
          cached_at: Date.now(),
          results: [
            {
              position: 1,
              title: 'Email Extractor Tool',
              domain: 'reddit.com',
              url: 'https://www.reddit.com/r/marketing/email-extractor',
              kind: 'ugc_forum',
            },
          ],
        },
        null,
        2,
      ),
    )

    const calledTools: string[] = []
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
                  value: 'oseo_vault_backfill_key',
                  base_url: 'https://openseo-tk82-backfill.test',
                },
                env_vars: {},
              },
            },
            env_vars: {},
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === 'https://openseo-tk82-backfill.test/mcp') {
        const rpc = JSON.parse(String(init?.body ?? '{}')) as { params?: { name?: string } }
        const name = rpc.params?.name ?? ''
        calledTools.push(name)
        if (name === 'list_projects') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { projects: [{ id: 'proj-backfill-1' }] } },
            }),
            { status: 200 },
          )
        }
        if (name === 'get_keyword_metrics') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  keywords: [{ keyword: query, search_volume: 18100, keyword_difficulty: 22, cpc: 2.15 }],
                },
              },
            }),
            { status: 200 },
          )
        }
      }
      return new Response('not found', { status: 404 })
    }

    await withEnv(
      {
        AISAAS_HOME_DIR: fakeHome,
        HOME: fakeHome,
        AISAAS_CONSOLE_URL: 'https://console.tk82-backfill.test',
        AISAAS_CONSOLE_TOKEN: 'tk82-token',
        OPENSEO_API_URL: undefined,
        OPENSEO_API_KEY: undefined,
      },
      async () => {
        // Offline cache hit must NOT attempt network backfill
        const offlineHit = await probeSerpWithCache({
          query,
          cacheDir,
          offline: true,
          fetchImpl: async () => {
            throw new Error('offline must not call fetch')
          },
        })
        expect(offlineHit.cache_hit).toBe(true)
        expect(offlineHit.keyword_metrics).toBeUndefined()

        // Online cache hit backfills keyword_metrics without re-fetching SERP
        const backfilled = await probeSerpWithCache({
          query,
          cacheDir,
          fetchImpl: mockFetch,
        })
        expect(backfilled.cache_hit).toBe(true)
        expect(backfilled.keyword_metrics).toEqual({
          search_volume: 18100,
          keyword_difficulty: 22,
          cpc_usd: 2.15,
        })
        expect(calledTools).toContain('get_keyword_metrics')
        expect(calledTools).not.toContain('get_serp_results')

        // Persisted to disk cache so subsequent read needs zero network calls
        const saved = JSON.parse(readFileSync(cacheFile, 'utf8')) as { keyword_metrics?: unknown }
        expect(saved.keyword_metrics).toEqual({
          search_volume: 18100,
          keyword_difficulty: 22,
          cpc_usd: 2.15,
        })

        const secondHit = await probeSerpWithCache({
          query,
          cacheDir,
          fetchImpl: async () => {
            throw new Error('should not hit network once keyword_metrics are cached')
          },
        })
        expect(secondHit.cache_hit).toBe(true)
        expect(secondHit.keyword_metrics).toEqual({
          search_volume: 18100,
          keyword_difficulty: 22,
          cpc_usd: 2.15,
        })
      },
    )
  })

  it('includes keyword_metrics in batch discover brief --seeds ranked[] entries', async () => {
    const fakeHome = makeTempDir('aisaas-tk82-batch-home-')
    const cwd = makeTempDir('aisaas-tk82-batch-cwd-')

    const stubFetch: FetchLike = async (input, init) => {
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
                  value: 'oseo_vault_batch_key',
                  base_url: 'https://openseo-tk82-batch.test',
                },
                env_vars: {},
              },
            },
            env_vars: {},
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === 'https://openseo-tk82-batch.test/mcp') {
        const rpc = JSON.parse(String(init?.body ?? '{}')) as {
          params?: { name?: string; arguments?: Record<string, unknown> }
        }
        const name = rpc.params?.name ?? ''
        const args = rpc.params?.arguments ?? {}
        if (name === 'list_projects') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { projects: [{ id: 'proj-batch-1' }] } },
            }),
            { status: 200 },
          )
        }
        if (name === 'get_serp_results') {
          const queries = (args.queries as Array<{ keyword: string }>) ?? []
          const kw = queries[0]?.keyword ?? 'unknown'
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  results: [
                    {
                      keyword: kw,
                      ok: true,
                      items: [
                        {
                          type: 'organic',
                          position: 1,
                          title: `Best ${kw} online`,
                          url: `https://google.com/goto?url=test-${encodeURIComponent(kw)}`,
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
        if (name === 'get_keyword_metrics') {
          const kws = (args.keywords as string[]) ?? []
          const kw = kws[0] ?? ''
          const metrics = kw.includes('csv')
            ? { keyword: kw, search_volume: 12100, keyword_difficulty: 18, cpc: 0.95 }
            : { keyword: kw, search_volume: 18100, keyword_difficulty: 22, cpc: 2.15 }
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { keywords: [metrics] } },
            }),
            { status: 200 },
          )
        }
      }
      if (url.includes('suggestqueries.google.com')) {
        return new Response(JSON.stringify(['q', ['free online tool', 'best online tool']]), { status: 200 })
      }
      if (url.includes('duckduckgo.com/ac')) {
        return new Response(JSON.stringify([{ phrase: 'free tool' }]), { status: 200 })
      }
      if (url.includes('hn.algolia.com')) {
        return new Response(JSON.stringify({ hits: [] }), { status: 200 })
      }
      if (url.includes('api.github.com')) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 })
      }
      if (url.includes('rdap.verisign.com') || url.includes('rdap.org')) {
        return new Response('not found', { status: 404 })
      }
      return new Response(JSON.stringify({ projects: [], nodes: [] }), { status: 200 })
    }

    vi.stubGlobal('fetch', stubFetch)

    await withEnv(
      {
        AISAAS_HOME_DIR: fakeHome,
        HOME: fakeHome,
        AISAAS_CONSOLE_URL: 'https://console.tk82-batch.test',
        AISAAS_CONSOLE_TOKEN: 'tk82-token',
        OPENSEO_API_URL: undefined,
        OPENSEO_API_KEY: undefined,
      },
      async () => {
        const res = await runCli(
          ['discover', 'brief', '--seeds', 'email extractor,csv validator', '--site-type', 'tool', '--json'],
          { cwd },
        )
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout) as {
          ok: boolean
          data: {
            mode: string
            ranked: Array<{
              seed: string
              keyword_metrics?: { search_volume?: number; keyword_difficulty?: number; cpc_usd?: number }
            }>
            results: Array<{
              seed: string
              keyword_metrics?: { search_volume?: number; keyword_difficulty?: number; cpc_usd?: number }
            }>
          }
        }
        expect(env.ok).toBe(true)
        expect(env.data.mode).toBe('batch')
        expect(env.data.ranked).toHaveLength(2)

        const rankedCsv = env.data.ranked.find((r) => r.seed === 'csv validator')
        const rankedEmail = env.data.ranked.find((r) => r.seed === 'email extractor')
        expect(rankedCsv?.keyword_metrics).toEqual({
          search_volume: 12100,
          keyword_difficulty: 18,
          cpc_usd: 0.95,
        })
        expect(rankedEmail?.keyword_metrics).toEqual({
          search_volume: 18100,
          keyword_difficulty: 22,
          cpc_usd: 2.15,
        })
      },
    )
  })
})
