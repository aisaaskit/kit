import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  analyzeTrendsCurve,
  evaluateCommercialKillGates,
  evaluateProductDemandDecision,
  fetchDataForSeoTrends,
  inferFirstPartyEvidenceSignals,
  type FetchLike,
  type TrendSeriesPoint,
} from '../services/discover/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function buildWeeklySeries(
  startYear: number,
  weeks: number,
  valueFn: (weekIndex: number, year: number, weekOfYear: number) => number,
): TrendSeriesPoint[] {
  const startMs = Date.UTC(startYear, 0, 1)
  const points: TrendSeriesPoint[] = []
  for (let i = 0; i < weeks; i++) {
    const dt = new Date(startMs + i * 7 * 24 * 3600 * 1000)
    const year = dt.getUTCFullYear()
    const weekOfYear = Math.floor((dt.getTime() - Date.UTC(year, 0, 1)) / (7 * 24 * 3600 * 1000))
    points.push({
      date: dt.toISOString().slice(0, 10),
      value: valueFn(i, year, weekOfYear),
    })
  }
  return points
}

async function withIsolatedEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: (fakeHome: string) => Promise<T>,
): Promise<T> {
  const fakeHome = makeTempDir('aisaas-m1-')
  const keys = [
    'HOME',
    'AISAAS_HOME_DIR',
    'AISAAS_CONSOLE_URL',
    'AISAAS_CONSOLE_TOKEN',
    'DATAFORSEO_LOGIN',
    'DATAFORSEO_PASSWORD',
    'OPENSEO_API_KEY',
    'OPENSEO_BASE_URL',
  ] as const
  const prev: Record<string, string | undefined> = {}
  for (const k of keys) {
    prev[k] = process.env[k]
    delete process.env[k]
  }
  process.env.HOME = fakeHome
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) process.env[k] = v
  }
  try {
    return await fn(fakeHome)
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k]
      else process.env[k] = prev[k]
    }
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('M1: 5-year Google Trends Evergreen vs Short-Pulse Guard (trends.ts)', () => {
  it('classifies steady multi-year weekly demand as evergreen', () => {
    const points = buildWeeklySeries(2021, 260, (_i, _y, w) => 50 + (w % 12) * 3)
    const res = analyzeTrendsCurve(points)
    expect(res.classification).toBe('evergreen')
    expect(res.pulse_detected).toBe(false)
    expect(res.declining_detected).toBe(false)
    expect(res.active_peak_weeks).toBeGreaterThanOrEqual(200)
    expect(res.point_count).toBe(260)
  })

  it('classifies <6-week viral spike with near-zero baseline as short_pulse', () => {
    const points = buildWeeklySeries(2021, 260, (i) => {
      if (i === 180) return 65
      if (i === 181) return 100
      if (i === 182) return 72
      if (i === 183) return 42
      return 2
    })
    const res = analyzeTrendsCurve(points)
    expect(res.classification).toBe('short_pulse')
    expect(res.pulse_detected).toBe(true)
    expect(res.active_peak_weeks).toBe(4)
    expect(res.peak_value).toBe(100)
    expect(res.median_value).toBeLessThanOrEqual(10)
  })

  it('classifies 3+ consecutive declining annual peaks (4+ years) and 3-year >=35% drop as declining', () => {
    const fourYearDrop = buildWeeklySeries(2022, 208, (_i, year, w) => {
      const base = year === 2022 ? 95 : year === 2023 ? 80 : year === 2024 ? 65 : 50
      return Math.max(10, base - (w % 10))
    })
    const res4 = analyzeTrendsCurve(fourYearDrop)
    expect(res4.classification).toBe('declining')
    expect(res4.declining_detected).toBe(true)
    expect(res4.consecutive_declining_peak_years).toBeGreaterThanOrEqual(3)

    const threeYearSteepDrop = buildWeeklySeries(2023, 156, (_i, year, w) => {
      const base = year === 2023 ? 100 : year === 2024 ? 72 : 58
      return Math.max(10, base - (w % 8))
    })
    const res3 = analyzeTrendsCurve(threeYearSteepDrop)
    expect(res3.classification).toBe('declining')
    expect(res3.declining_detected).toBe(true)
    expect(res3.consecutive_declining_peak_years).toBeGreaterThanOrEqual(2)
  })

  it('classifies near-zero historical baseline with recent >=40 surge and rising 30d queries as rising_new', () => {
    const points = buildWeeklySeries(2021, 260, (i) => {
      if (i >= 254) return 45 + (i - 254) * 9
      return 1
    })
    const res = analyzeTrendsCurve(points, {
      rising30dQueries: ['agentic compliance monitor', 'ai compliance patrol'],
    })
    expect(res.classification).toBe('rising_new')
    expect(res.pulse_detected).toBe(false)
    expect(res.rising_30d_queries).toEqual(['agentic compliance monitor', 'ai compliance patrol'])
  })

  it('classifies <12 data points as insufficient', () => {
    const res = analyzeTrendsCurve([
      { date: '2026-01-01', value: 50 },
      { date: '2026-01-08', value: 60 },
    ])
    expect(res.classification).toBe('insufficient')
    expect(res.pulse_detected).toBe(false)
    expect(res.declining_detected).toBe(false)
  })

  it('fetchDataForSeoTrends returns null without credentials, fetches & caches with DataForSEO credentials, and degrades gracefully on error', async () => {
    await withIsolatedEnv({}, async () => {
      const fetchSpy = vi.fn(async () => new Response('should not call', { status: 500 }))
      const noCreds = await fetchDataForSeoTrends({
        query: 'invoice audit',
        fetchImpl: fetchSpy as unknown as FetchLike,
      })
      expect(noCreds).toBeNull()
      expect(fetchSpy).not.toHaveBeenCalled()
    })

    await withIsolatedEnv(
      {
        DATAFORSEO_LOGIN: 'user@example.com',
        DATAFORSEO_PASSWORD: 'secret-password',
      },
      async (fakeHome) => {
        const series = buildWeeklySeries(2021, 260, (i) => (i >= 180 && i <= 182 ? 95 : 1))
        let calls = 0
        const mockFetch: FetchLike = async (input, init) => {
          calls++
          const url = String(input)
          expect(url).toBe('https://api.dataforseo.com/v3/keywords_data/google_trends/explore/live')
          const body = String(init?.body ?? '')
          if (body.includes('past_5_years')) {
            return new Response(
              JSON.stringify({
                tasks: [
                  {
                    result: [
                      {
                        items: [
                          {
                            type: 'google_trends_graph',
                            data: series.map((p) => ({ date_from: p.date, values: [p.value] })),
                          },
                        ],
                      },
                    ],
                  },
                ],
              }),
              { status: 200 },
            )
          }
          return new Response(
            JSON.stringify({
              tasks: [
                {
                  result: [
                    {
                      items: [
                        {
                          type: 'google_trends_queries_list',
                          data: { rising: [{ query: 'viral meme generator', value: 500 }] },
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
            { status: 200 },
          )
        }

        const cacheDir = join(fakeHome, '.config', 'aisaas', 'cache', 'trends')
        const first = await fetchDataForSeoTrends({
          query: 'viral meme generator',
          cacheDir,
          fetchImpl: mockFetch,
        })
        expect(first).not.toBeNull()
        expect(first?.classification).toBe('short_pulse')
        expect(first?.pulse_detected).toBe(true)
        expect(first?.cache_hit).toBe(false)
        expect(calls).toBe(2)

        // Second call hits disk cache with zero network requests
        const second = await fetchDataForSeoTrends({
          query: 'viral meme generator',
          cacheDir,
          fetchImpl: async () => {
            throw new Error('should hit cache')
          },
        })
        expect(second).not.toBeNull()
        expect(second?.classification).toBe('short_pulse')
        expect(second?.cache_hit).toBe(true)

        // Failed HTTP request degrades gracefully to null
        const failed = await fetchDataForSeoTrends({
          query: 'another query',
          cacheDir,
          noCache: true,
          fetchImpl: async () => new Response('Internal Server Error', { status: 500 }),
        })
        expect(failed).toBeNull()
      },
    )
  })
})

describe('M1: First-Party Evidence + Recurring Hook Hard Screen & Trends Kill Gates (scoring.ts)', () => {
  it('distinguishes pure static-form text generators from tools with external first-party evidence + recurring monitor hook', () => {
    const staticForm = inferFirstPartyEvidenceSignals('ai privacy policy generator')
    expect(staticForm.looks_like_static_form_generator).toBe(true)
    expect(staticForm.has_live_external_fetch).toBe(false)
    expect(staticForm.has_recurring_monitor_hook).toBe(false)
    expect(staticForm.moat_verified).toBe(false)

    const sloganGen = inferFirstPartyEvidenceSignals('business name slogan generator')
    expect(sloganGen.looks_like_static_form_generator).toBe(true)
    expect(sloganGen.moat_verified).toBe(false)

    const moatMonitor = inferFirstPartyEvidenceSignals(
      'live website audit GDPR compliance policy monitor',
      [{ title: 'Weekly crawl alerts with archive.org historical snapshot diff' }],
    )
    expect(moatMonitor.has_live_external_fetch).toBe(true)
    expect(moatMonitor.has_wayback_or_history).toBe(true)
    expect(moatMonitor.has_external_regulatory_db).toBe(true)
    expect(moatMonitor.has_recurring_monitor_hook).toBe(true)
    expect(moatMonitor.moat_verified).toBe(true)
  })

  it('intercepts short_pulse trends into MERGE_INTO:<hub> when hub exists and no_go when no hub exists', () => {
    const shortPulse = analyzeTrendsCurve(
      buildWeeklySeries(2021, 260, (i) => (i >= 150 && i <= 152 ? 95 : 1)),
    )
    expect(shortPulse.classification).toBe('short_pulse')

    const withHub = evaluateCommercialKillGates({
      seed: 'seasonal viral puzzle helper',
      siteType: 'tool',
      serpResults: [{ position: 1, domain: 'indiepuzzle.io', url: 'https://indiepuzzle.io/' }],
      trendsEvergreen: shortPulse,
      personaHubCandidate: 'chaoschemy',
      availableDomainsCount: 3,
      opportunityScore: 76,
    })
    expect(withHub.commercial_verdict).toBe('merge_into_existing')
    expect(withHub.merge_recommended_project).toBe('chaoschemy')
    expect(withHub.merge_recommendation).toBe('MERGE_INTO:chaoschemy')
    expect(withHub.kill_gate_failures.find((f) => f.code === 'SHORT_PULSE_TREND_ONLY')?.severity).toBe('blocker')
    expect(withHub.persona_hub_default?.preferred_hub).toBe('chaoschemy')
    expect(withHub.persona_hub_default?.action).toBe('merge_into_hub')
    expect(withHub.persona_hub_default?.graduation_criteria).toMatch(/S5/i)

    // Decision engine routes SHORT_PULSE_TREND_ONLY + hub to merge_into_existing (never proceed)
    const decisionWithHub = evaluateProductDemandDecision({
      seed: 'seasonal viral puzzle helper',
      siteType: 'tool',
      recommendedSlug: 'seasonal-viral-puzzle-helper',
      templateName: 'tool-first',
      bestDomain: 'viralpuzzle.com',
      opportunityScore: 76,
      recommendation: 'caution_conflict',
      commercialViability: withHub,
      trademarkClean: true,
      portfolioConflicts: [],
      serpDegraded: false,
      serpWeaknessScore: 75,
      suggestionsCount: 10,
      painSignals: [{ title: 'need puzzle helper', signal_kind: 'user_pain' }],
      keywordMetrics: { search_volume: 4200, keyword_difficulty: 15, cpc_usd: 1.5 },
      availableDomainsCount: 3,
    })
    expect(decisionWithHub.opportunity_verdict).toBe('merge_into_existing')
    expect(decisionWithHub.next_action.merge_target).toBe('chaoschemy')
    expect(decisionWithHub.validation_profile.lowest_cost_validation).toMatch(/S5/i)
    expect(decisionWithHub.validation_profile.lowest_cost_validation).toMatch(/upgrade_intent/i)

    // Without hub candidate -> no_go / stop
    const withoutHub = evaluateCommercialKillGates({
      seed: 'seasonal viral puzzle helper',
      siteType: 'tool',
      serpResults: [{ position: 1, domain: 'indiepuzzle.io', url: 'https://indiepuzzle.io/' }],
      trendsEvergreen: shortPulse,
      availableDomainsCount: 3,
      opportunityScore: 76,
    })
    expect(withoutHub.commercial_verdict).toBe('no_go')
    expect(withoutHub.merge_recommended_project).toBeNull()
    expect(withoutHub.kill_gate_failures.some((f) => f.code === 'SHORT_PULSE_TREND_ONLY')).toBe(true)
  })

  it('blocks declining 3+ year trends with DECLINING_TREND_DEMAND -> no_go', () => {
    const declining = analyzeTrendsCurve(
      buildWeeklySeries(2022, 208, (_i, year) =>
        year === 2022 ? 95 : year === 2023 ? 78 : year === 2024 ? 61 : 42,
      ),
    )
    const assessment = evaluateCommercialKillGates({
      seed: 'invoice reconciliation helper',
      siteType: 'tool',
      serpResults: [{ position: 1, domain: 'indieinvoice.io', url: 'https://indieinvoice.io/' }],
      trendsEvergreen: declining,
      personaHubCandidate: 'finops-hub',
      availableDomainsCount: 3,
      opportunityScore: 78,
    })
    expect(assessment.commercial_verdict).toBe('no_go')
    expect(assessment.kill_gate_failures.find((f) => f.code === 'DECLINING_TREND_DEMAND')?.severity).toBe('blocker')
  })

  it('blocks static-form text generator monthly subscriptions via STATIC_FORM_NO_MOAT_SUBSCRIPTION unless moat is verified', () => {
    const blocked = evaluateCommercialKillGates({
      seed: 'ai bio caption generator',
      siteType: 'ai_tool',
      serpResults: [{ position: 1, domain: 'indiebio.io', url: 'https://indiebio.io/' }],
      availableDomainsCount: 3,
      opportunityScore: 78,
    })
    expect(blocked.commercial_verdict).toBe('no_go')
    expect(
      blocked.kill_gate_failures.find((f) => f.code === 'STATIC_FORM_NO_MOAT_SUBSCRIPTION')?.severity,
    ).toBe('blocker')
    expect(blocked.first_party_evidence?.looks_like_static_form_generator).toBe(true)
    expect(blocked.first_party_evidence?.moat_verified).toBe(false)

    // With verified external live fetch + recurring monitor hook -> passes moat screen
    const verified = evaluateCommercialKillGates({
      seed: 'live website audit compliance policy monitor',
      siteType: 'ai_tool',
      serpResults: [{ position: 1, domain: 'indiecomply.io', url: 'https://indiecomply.io/' }],
      painSignals: [{ title: 'Weekly crawl GDPR regulatory database alerts', signal_kind: 'user_pain' }],
      availableDomainsCount: 3,
      opportunityScore: 78,
    })
    expect(
      verified.kill_gate_failures.some((f) => f.code === 'STATIC_FORM_NO_MOAT_SUBSCRIPTION'),
    ).toBe(false)
    expect(verified.first_party_evidence?.moat_verified).toBe(true)
    expect(verified.commercial_verdict).toBe('go')
  })
})

describe('M1: CLI discover brief --trends wiring', () => {
  it('declares --trends boolean flag in DISCOVER_BRIEF_SPEC schema and attaches trends_evergreen end-to-end', async () => {
    const schemaRes = await runCli(['schema', 'discover', 'brief', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const schemaEnv = JSON.parse(schemaRes.stdout)
    expect(schemaEnv.data.command.inputSchema.properties).toHaveProperty('trends')
    expect(schemaEnv.data.command.inputSchema.properties.trends.type).toBe('boolean')

    await withIsolatedEnv(
      {
        DATAFORSEO_LOGIN: 'trends-user@example.com',
        DATAFORSEO_PASSWORD: 'trends-password',
        AISAAS_CONSOLE_URL: 'https://console.test.local',
        AISAAS_CONSOLE_TOKEN: 'tok-m1',
      },
      async () => {
        const pulseSeries = buildWeeklySeries(2021, 260, (i) => (i >= 180 && i <= 182 ? 98 : 1))
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
          const u = String(input)
          const body = String(init?.body ?? '')
          if (u.includes('google_trends/explore/live')) {
            if (body.includes('past_5_years')) {
              return new Response(
                JSON.stringify({
                  tasks: [
                    {
                      result: [
                        {
                          items: [
                            {
                              type: 'google_trends_graph',
                              data: pulseSeries.map((p) => ({ date_from: p.date, values: [p.value] })),
                            },
                          ],
                        },
                      ],
                    },
                  ],
                }),
                { status: 200 },
              )
            }
            return new Response(JSON.stringify({ tasks: [{ result: [{ items: [] }] }] }), { status: 200 })
          }
          if (u.endsWith('/v1/control/projects')) {
            return new Response(
              JSON.stringify({
                projects: [{ project_id: 'compliance-hub', name: 'Compliance Hub', domain: 'complyhub.com' }],
              }),
              { status: 200 },
            )
          }
          if (u.includes('/wiki/pages')) {
            return new Response(
              JSON.stringify({
                pages: [
                  {
                    slug: 'site/compliance-hub',
                    page_type: 'site',
                    title: 'Compliance Hub',
                    summary: 'Supplement label checker',
                    markdown: 'Core terms: `supplement label compliance`, `food label checker`.',
                  },
                ],
              }),
              { status: 200 },
            )
          }
          if (u.includes('/graphs/latest')) return new Response(JSON.stringify({ nodes: [] }), { status: 200 })
          if (u.includes('/seo')) return new Response(JSON.stringify({ top_queries: [] }), { status: 200 })
          if (u.includes('suggestqueries.google.com') || u.includes('duckduckgo.com/ac/')) {
            return new Response(
              JSON.stringify([
                'viral supplement label fad',
                Array.from({ length: 8 }, (_, i) => `viral supplement label fad ${i + 1}`),
              ]),
              { status: 200 },
            )
          }
          if (u.includes('hn.algolia.com')) {
            return new Response(
              JSON.stringify({
                hits: [{ title: 'Need viral supplement label fad check', points: 40, num_comments: 10, objectID: '1' }],
              }),
              { status: 200 },
            )
          }
          if (u.includes('api.github.com') || u.includes('pullpush.io') || u.includes('reddit.com')) {
            return new Response(JSON.stringify({ items: [], data: [] }), { status: 200 })
          }
          if (u.includes('rdap.')) return new Response('Not Found', { status: 404 })
          if (u.includes('serp/google/organic/live/regular')) {
            return new Response(
              JSON.stringify({
                tasks: [
                  {
                    result: [
                      {
                        items: [
                          {
                            type: 'organic',
                            url: 'https://www.reddit.com/r/cpg/1',
                            domain: 'reddit.com',
                            title: 'viral supplement label fad discussion',
                          },
                          {
                            type: 'organic',
                            url: 'https://indielabel.io/',
                            domain: 'indielabel.io',
                            title: 'viral supplement label fad guide',
                          },
                        ],
                      },
                    ],
                  },
                ],
              }),
              { status: 200 },
            )
          }
          if (u.includes('keyword_overview/live')) {
            return new Response(
              JSON.stringify({
                tasks: [
                  {
                    result: [
                      {
                        items: [{ search_volume: 5400, keyword_difficulty: 18, cpc: 1.8 }],
                      },
                    ],
                  },
                ],
              }),
              { status: 200 },
            )
          }
          return new Response('Not Found', { status: 404 })
        })

        const res = await runCli([
          'discover',
          'brief',
          '--seed',
          'viral supplement label fad',
          '--site-type',
          'tool',
          '--trends',
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout)
        expect(env.data.trends_evergreen).toBeDefined()
        expect(env.data.trends_evergreen.classification).toBe('short_pulse')
        expect(env.data.commercial_viability.commercial_verdict).toBe('merge_into_existing')
        expect(env.data.commercial_viability.merge_recommendation).toBe('MERGE_INTO:compliance-hub')
        expect(env.data.opportunity_verdict).toBe('merge_into_existing')
        expect(
          (env.data.commercial_viability.kill_gate_failures as Array<{ code: string }>).map((f) => f.code),
        ).toContain('SHORT_PULSE_TREND_ONLY')
      },
    )
  })

  it('resolves dataforseo_credentials (login:password) from Console Vault when local env and discover.json are absent', async () => {
    await withIsolatedEnv(
      {
        AISAAS_CONSOLE_URL: 'https://console.example.test',
        AISAAS_CONSOLE_TOKEN: 'vault-token-123',
      },
      async (fakeHome) => {
        const series = buildWeeklySeries(2021, 260, (_i, _y, w) => 55 + (w % 8) * 3)
        let vaultCalls = 0
        let trendsCalls = 0
        const mockFetch: FetchLike = async (input, init) => {
          const url = String(input)
          if (url.includes('/v1/control/credentials/resolve')) {
            vaultCalls++
            return new Response(
              JSON.stringify({
                ok: true,
                credentials: {
                  dataforseo_credentials: {
                    key: 'dataforseo_credentials',
                    payload: {
                      value: Buffer.from('vault-user@example.com:vault-secret-pass').toString('base64'),
                    },
                  },
                },
                env_vars: {},
              }),
              { status: 200 },
            )
          }
          if (url === 'https://api.dataforseo.com/v3/keywords_data/google_trends/explore/live') {
            trendsCalls++
            const authHeader =
              init?.headers instanceof Headers
                ? init.headers.get('authorization')
                : (init?.headers as Record<string, string> | undefined)?.authorization
            expect(authHeader).toBe(
              `Basic ${Buffer.from('vault-user@example.com:vault-secret-pass').toString('base64')}`,
            )
            const body = String(init?.body ?? '')
            if (body.includes('past_5_years')) {
              return new Response(
                JSON.stringify({
                  tasks: [
                    {
                      result: [
                        {
                          items: [
                            {
                              type: 'google_trends_graph',
                              data: series.map((p) => ({ date_from: p.date, values: [p.value] })),
                            },
                          ],
                        },
                      ],
                    },
                  ],
                }),
                { status: 200 },
              )
            }
            return new Response(JSON.stringify({ tasks: [{ result: [{ items: [] }] }] }), { status: 200 })
          }
          return new Response('Not Found', { status: 404 })
        }

        const cacheDir = join(fakeHome, '.config', 'aisaas', 'cache', 'trends')
        const res = await fetchDataForSeoTrends({
          query: 'shopify compliance checker',
          cacheDir,
          fetchImpl: mockFetch,
          consoleOpts: { flags: { env: 'production' } },
        })
        expect(vaultCalls).toBe(1)
        expect(trendsCalls).toBe(2)
        expect(res).not.toBeNull()
        expect(res?.classification).toBe('evergreen')
      },
    )
  })
})
