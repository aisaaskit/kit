import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { clearVaultCredentialCache } from '../core/credential-vault.js'
import { runCli } from '../index.js'
import { lookupKeywordsWithCache, parseDiscoverKeywordsInput, type FetchLike } from '../services/discover/index.js'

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

describe('TK-7cf13b98369d: discover keywords batch OpenSEO MCP lookup', () => {
  it('fetches 12 keywords in a single OpenSEO MCP get_keyword_metrics call via Console Vault without SERP/bing_rss calls', async () => {
    const cacheDir = makeTempDir('aisaas-tk7c-kw-')
    const fakeHome = makeTempDir('aisaas-tk7c-home-')
    const twelveKeywords = [
      'csv validator',
      'email list cleaner',
      'json formatter',
      'seating chart maker',
      'chord progression generator',
      'rubric maker',
      'supplement facts label maker',
      'name tracing worksheet',
      'winter arc rules',
      '75 soft challenge tracker',
      'tiktok transcript generator',
      'free qr code generator',
    ]

    const seenUrls: string[] = []
    const mcpCalls: Array<{ name: string; arguments: Record<string, unknown> }> = []

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      seenUrls.push(url)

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
                  base_url: 'https://openseo-tk7c.test',
                },
                env_vars: {
                  OPENSEO_API_KEY: 'oseo_vault_batch_key',
                  OPENSEO_API_URL: 'https://openseo-tk7c.test',
                },
              },
            },
            env_vars: {
              OPENSEO_API_KEY: 'oseo_vault_batch_key',
              OPENSEO_API_URL: 'https://openseo-tk7c.test',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (url === 'https://openseo-tk7c.test/mcp') {
        const rpc = JSON.parse(String(init?.body ?? '{}')) as {
          params?: { name?: string; arguments?: Record<string, unknown> }
        }
        const toolName = rpc.params?.name ?? ''
        const toolArgs = rpc.params?.arguments ?? {}
        mcpCalls.push({ name: toolName, arguments: toolArgs })

        if (toolName === 'list_projects') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { projects: [{ id: 'proj-tk7c-1', domain: 'aisaaskit.app' }] } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        if (toolName === 'get_keyword_metrics') {
          const reqKeywords = Array.isArray(toolArgs.keywords) ? (toolArgs.keywords as string[]) : []
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  keywords: reqKeywords.map((kw, idx) => ({
                    keyword: kw,
                    searchVolume: 1000 + idx * 250,
                    keywordDifficulty: 10 + idx,
                    cpc: Number((0.4 + idx * 0.15).toFixed(2)),
                    competition: Number((0.15 + idx * 0.04).toFixed(2)),
                    competitionLevel: idx < 4 ? 'LOW' : idx < 8 ? 'MEDIUM' : 'HIGH',
                    mainIntent: idx % 2 === 0 ? 'commercial' : 'informational',
                  })),
                  meta: { creditsCharged: 12, creditsRemaining: 988 },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
      }

      return new Response('unexpected url', { status: 404 })
    }

    await withEnv(
      {
        AISAAS_HOME_DIR: fakeHome,
        HOME: fakeHome,
        AISAAS_CONSOLE_URL: 'https://console.tk7c.test',
        AISAAS_CONSOLE_TOKEN: 'tk7c-token',
        OPENSEO_API_URL: undefined,
        OPENSEO_API_KEY: undefined,
      },
      async () => {
        const res = await lookupKeywordsWithCache({
          keywords: twelveKeywords,
          locationCode: 2840,
          languageCode: 'en',
          cacheDir,
          fetchImpl: mockFetch,
        })

        expect(res.degraded).toBe(false)
        expect(res.provider).toBe('openseo')
        expect(res.total).toBe(12)
        expect(res.fetched_count).toBe(12)
        expect(res.cache_hit_count).toBe(0)
        expect(res.missing_count).toBe(0)
        expect(res.mcp_calls).toBe(1)
        expect(res.credits_charged).toBe(12)
        expect(res.credits_remaining).toBe(988)
        expect(res.keywords).toHaveLength(12)
        expect(res.keywords[0]).toMatchObject({
          keyword: 'csv validator',
          cache_hit: false,
          search_volume: 1000,
          keyword_difficulty: 10,
          cpc_usd: 0.4,
          competition: 0.15,
          competition_level: 'LOW',
          main_intent: 'commercial',
        })

        // Verify strictly 1 get_keyword_metrics call and zero SERP / bing / ddg calls
        const metricsCalls = mcpCalls.filter((c) => c.name === 'get_keyword_metrics')
        expect(metricsCalls).toHaveLength(1)
        expect(metricsCalls[0].arguments.keywords).toEqual(twelveKeywords)
        expect(mcpCalls.some((c) => c.name === 'get_serp_results')).toBe(false)
        expect(seenUrls.some((u) => /bing\.com|duckduckgo|yahoo|\/serp/i.test(u))).toBe(false)

        // Second call with 10 cached + 2 new keywords should only fetch the 2 uncached keywords
        const secondRes = await lookupKeywordsWithCache({
          keywords: [...twelveKeywords.slice(0, 10), 'brand new keyword 1', 'brand new keyword 2'],
          locationCode: 2840,
          languageCode: 'en',
          cacheDir,
          fetchImpl: mockFetch,
        })
        expect(secondRes.cache_hit_count).toBe(10)
        expect(secondRes.fetched_count).toBe(2)
        expect(secondRes.mcp_calls).toBe(1)
        expect(secondRes.keywords[0].cache_hit).toBe(true)
        expect(secondRes.keywords[10].cache_hit).toBe(false)
        expect(secondRes.keywords[10].keyword).toBe('brand new keyword 1')

        const latestMetricsCall = mcpCalls.filter((c) => c.name === 'get_keyword_metrics').at(-1)
        expect(latestMetricsCall?.arguments.keywords).toEqual(['brand new keyword 1', 'brand new keyword 2'])
      },
    )
  })

  it('supports CLI --file, --location, --lang, and --offline flags with deduplication', async () => {
    const workDir = makeTempDir('aisaas-tk7c-cli-')
    const cacheDir = makeTempDir('aisaas-tk7c-cli-cache-')
    const fakeHome = makeTempDir('aisaas-tk7c-cli-home-')
    const kwFile = join(workDir, 'keywords.txt')
    writeFileSync(
      kwFile,
      ['# comment line', 'csv validator', 'JSON Formatter, csv validator', '', 'email cleaner'].join('\n'),
      'utf8',
    )

    const parsed = parseDiscoverKeywordsInput({ filePath: kwFile })
    expect(parsed).toEqual(['csv validator', 'JSON Formatter', 'email cleaner'])

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      if (url === 'https://openseo-cli-test.test/mcp') {
        const rpc = JSON.parse(String(init?.body ?? '{}')) as {
          params?: { name?: string; arguments?: Record<string, unknown> }
        }
        if (rpc.params?.name === 'list_projects') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { projects: [{ id: 'proj-cli-1' }] } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (rpc.params?.name === 'get_keyword_metrics') {
          expect(rpc.params.arguments?.locationCode).toBe(2826)
          expect(rpc.params.arguments?.languageCode).toBe('en')
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  keywords: [
                    { keyword: 'csv validator', search_volume: 2400, keyword_difficulty: 14, cpc: 0.7, competition: 0.2, main_intent: 'commercial' },
                    { keyword: 'json formatter', search_volume: 49500, keyword_difficulty: 32, cpc: 0.5, competition: 0.1, main_intent: 'navigational' },
                    { keyword: 'email cleaner', search_volume: 1900, keyword_difficulty: 28, cpc: 4.5, competition: 0.65, main_intent: 'transactional' },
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

    vi.stubGlobal('fetch', mockFetch)
    await withEnv(
      {
        AISAAS_HOME_DIR: fakeHome,
        HOME: fakeHome,
        AISAAS_CONSOLE_URL: undefined,
        AISAAS_CONSOLE_TOKEN: undefined,
        OPENSEO_API_URL: 'https://openseo-cli-test.test',
        OPENSEO_API_KEY: 'oseo_env_key',
      },
      async () => {
        const cliRes = await runCli([
          'discover',
          'keywords',
          '--file',
          kwFile,
          '--location',
          '2826',
          '--lang',
          'en',
          '--cache-dir',
          cacheDir,
          '--json',
        ])
        expect(cliRes.exitCode).toBe(0)
        const env = JSON.parse(cliRes.stdout)
        expect(env.ok).toBe(true)
        expect(env.data.total).toBe(3)
        expect(env.data.fetched_count).toBe(3)
        expect(env.data.location_code).toBe(2826)
        expect(env.data.language_code).toBe('en')

        // Offline mode reads directly from cache with 0 MCP calls
        const offlineRes = await runCli([
          'discover',
          'keywords',
          '--queries',
          'csv validator,uncached term',
          '--location',
          '2826',
          '--lang',
          'en',
          '--cache-dir',
          cacheDir,
          '--offline',
          '--json',
        ])
        expect(offlineRes.exitCode).toBe(0)
        const offlineEnv = JSON.parse(offlineRes.stdout)
        expect(offlineEnv.data.cache_hit_count).toBe(1)
        expect(offlineEnv.data.missing_count).toBe(1)
        expect(offlineEnv.data.mcp_calls).toBe(0)
        expect(offlineEnv.data.degraded).toBe(true)
        expect(offlineEnv.data.degrade_reason).toBe('offline_mode_cache_miss')
      },
    )
  })

  it('degrades cleanly when openseo_api_key is missing and rejects empty queries', async () => {
    const fakeHome = makeTempDir('aisaas-tk7c-missing-')
    const cacheDir = makeTempDir('aisaas-tk7c-missing-cache-')

    await withEnv(
      {
        AISAAS_HOME_DIR: fakeHome,
        HOME: fakeHome,
        AISAAS_CONSOLE_URL: undefined,
        AISAAS_CONSOLE_TOKEN: undefined,
        OPENSEO_API_URL: undefined,
        OPENSEO_API_KEY: undefined,
      },
      async () => {
        const emptyRes = await runCli(['discover', 'keywords', '--json'])
        expect(emptyRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

        const res = await lookupKeywordsWithCache({
          keywords: ['csv validator'],
          cacheDir,
          fetchImpl: async () => new Response('no vault', { status: 404 }),
        })
        expect(res.degraded).toBe(true)
        expect(res.degrade_reason).toBe('missing_openseo_credentials')
        expect(res.missing_count).toBe(1)
        expect(res.mcp_calls).toBe(0)
      },
    )
  })
})
