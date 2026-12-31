import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  DEFAULT_AI_VISIBILITY_ENGINES,
  executeOpenSeoInit,
  matchVerifiedGscSite,
  parseOpenSeoEngines,
  parseOpenSeoPromptsFlag,
} from '../services/growth/openseo-init.js'
import type { VaultResolveResponse } from '../core/credential-vault.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')
const CLI_SRC = resolve(__dirname, '..')

const MOCK_VAULT: () => Promise<VaultResolveResponse> = async () => ({
  ok: true,
  source: 'credential_vault',
  count: 1,
  credentials: {
    openseo_api_key: {
      cred_key: 'openseo_api_key',
      source: 'database',
      status: 'active',
      payload: { value: 'oseo_test_key', base_url: 'https://openseo.example.test' },
      env_vars: {},
    },
  },
  env_vars: {},
})

interface RecordedMcpCall {
  tool: string
  args: Record<string, unknown>
}

const WRITE_TOOLS = new Set([
  'create_project',
  'set_search_console_site',
  'create_rank_tracker',
  'add_rank_tracking_keywords',
  'save_ai_visibility_tracker',
  'set_ai_visibility_schedule',
])

function makeOpenSeoInitFetch(
  calls: RecordedMcpCall[],
  opts: {
    existingProject?: { id: string; name: string; domain: string } | null
    gscAccounts?: Array<{
      accountId: string
      email?: string | null
      requiresReconnect?: boolean
      propertiesUnavailable?: boolean
      apiDisabled?: boolean
      sites: Array<{ siteUrl: string; permissionLevel: string; isSelected: boolean }>
    }>
    existingTrackers?: Array<{
      id: string
      domain: string
      devices: string
      serpDepth: number
      scheduleInterval: string
      isActive?: boolean
    }>
  } = {},
): typeof fetch {
  return (async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      params?: { name?: string; arguments?: Record<string, unknown> }
    }
    const tool = body.params?.name ?? ''
    const args = body.params?.arguments ?? {}
    calls.push({ tool, args })

    if (tool === 'list_projects') {
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            projects: opts.existingProject ? [opts.existingProject] : [],
          },
        },
      })
    }

    if (tool === 'create_project') {
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            project: {
              id: 'proj-created-001',
              name: args.name,
              domain: args.domain,
              locationCode: args.locationCode,
              languageCode: args.languageCode,
              url: 'https://openseo.example.test/p/proj-created-001',
            },
          },
        },
      })
    }

    if (tool === 'list_search_console_sites') {
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            ok: true,
            accounts: opts.gscAccounts ?? [],
            connectUrl: 'https://openseo.example.test/connect-gsc',
          },
        },
      })
    }

    if (tool === 'set_search_console_site') {
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            ok: true,
            projectId: args.projectId,
            siteUrl: args.siteUrl,
            gscAccountId: args.gscAccountId,
            connectedByEmail: 'ops@example.test',
          },
        },
      })
    }

    if (tool === 'get_rank_tracker') {
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            configs: opts.existingTrackers ?? [],
          },
        },
      })
    }

    if (tool === 'create_rank_tracker') {
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            trackerId: 'trk-created-001',
            config: {
              id: 'trk-created-001',
              domain: args.domain,
              devices: args.devices ?? 'desktop',
              serpDepth: args.serpDepth ?? 40,
              scheduleInterval: args.scheduleInterval ?? 'manual',
            },
          },
        },
      })
    }

    if (tool === 'add_rank_tracking_keywords') {
      const kws = Array.isArray(args.keywords) ? args.keywords : []
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            trackerId: args.trackerId,
            requested: kws.length,
            added: kws.length,
            addedIds: kws.map((_, idx) => `kw-${idx + 1}`),
          },
        },
      })
    }

    if (tool === 'estimate_rank_tracker_cost') {
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            trackerId: args.trackerId,
            keywordCount: 2,
            devicesCount: 1,
            totalChecks: 2,
            costUsd: 0.004,
            costCredits: 1,
          },
        },
      })
    }

    if (tool === 'save_ai_visibility_tracker') {
      const prompts = Array.isArray(args.prompts) ? args.prompts : []
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            status: 'success',
            data: {
              created: prompts.length,
              updated: 0,
              skipped: 0,
              state: {
                configured: true,
                tracker: { enabled: true, scheduleInterval: 'weekly' },
              },
            },
          },
        },
      })
    }

    if (tool === 'set_ai_visibility_schedule') {
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            status: 'success',
            data: {
              state: {
                configured: true,
                tracker: {
                  enabled: Boolean(args.enabled),
                  scheduleInterval: args.scheduleInterval ?? 'weekly',
                },
              },
              run: null,
            },
          },
        },
      })
    }

    if (tool === 'estimate_ai_visibility_cost') {
      const patch = args.patch as { engines?: string[]; prompts?: unknown[] } | undefined
      const engineCount = patch?.engines?.length ?? 3
      const promptCount = patch?.prompts?.length ?? 2
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            status: 'success',
            data: {
              promptCount,
              engineCount,
              observations: promptCount * engineCount,
              costUsd: 0.022,
              monthlyCostUsd: 0.088,
              runNowCostUsd: 0.07,
              runNowCostCredits: 7,
              currency: 'USD',
              warnings: [],
            },
          },
        },
      })
    }

    return Response.json({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32601, message: `Unexpected tool call: ${tool}` },
    })
  }) as typeof fetch
}

describe('v0.4.6 cost-safe growth openseo init & canonical skills hardening', () => {
  describe('1. growth openseo init command & idempotent cost-safe execution', () => {
    it('dry-run makes ZERO OpenSEO write calls when project is missing and reports planned actions', async () => {
      const calls: RecordedMcpCall[] = []
      const res = await executeOpenSeoInit(
        {
          projectId: 'acme-tax',
          domain: 'acmetax.example',
          name: 'Acme Tax',
          keywords: ['accounting workflow', 'cpa client portal'],
          prompts: ['best accounting workflow software', 'financial-cents alternatives'],
          dryRun: true,
          env: 'production',
        },
        {
          fetchImpl: makeOpenSeoInitFetch(calls, { existingProject: null }),
          resolveVaultImpl: MOCK_VAULT,
        },
      )

      expect(res.dry_run).toBe(true)
      expect(res.status).toBe('dry_run_preview')
      expect(res.project.status).toBe('would_create')
      expect(res.gsc.status).toBe('planned_after_project_create')
      expect(res.rank_tracker.status).toBe('would_create')
      expect(res.ai_visibility.status).toBe('would_configure')
      expect(res.ai_visibility.engines).toEqual(['chatgpt', 'gemini', 'google_ai_overview'])
      expect(res.ai_visibility.schedule_enabled).toBe(false)
      expect(res.planned_actions.length).toBeGreaterThanOrEqual(6)
      expect(res.executed_actions).toEqual([])
      expect(calls.map((c) => c.tool)).toEqual(['list_projects'])
      expect(calls.some((c) => WRITE_TOOLS.has(c.tool))).toBe(false)
    })

    it('dry-run inspects existing project/GSC/rank tracker read-only with ZERO write calls and previews costs', async () => {
      const calls: RecordedMcpCall[] = []
      const res = await executeOpenSeoInit(
        {
          projectId: 'acme-tax',
          domain: 'acmetax.example',
          keywords: ['accounting workflow', 'cpa client portal'],
          prompts: ['best accounting workflow software'],
          dryRun: true,
          env: 'production',
        },
        {
          fetchImpl: makeOpenSeoInitFetch(calls, {
            existingProject: { id: 'proj-existing-1', name: 'Acme Tax', domain: 'acmetax.example' },
            gscAccounts: [
              {
                accountId: 'gsc-acc-1',
                email: 'ops@example.test',
                sites: [
                  { siteUrl: 'https://acmetax.example/', permissionLevel: 'siteOwner', isSelected: false },
                ],
              },
            ],
            existingTrackers: [
              {
                id: 'trk-existing-1',
                domain: 'acmetax.example',
                devices: 'desktop',
                serpDepth: 40,
                scheduleInterval: 'manual',
              },
            ],
          }),
          resolveVaultImpl: MOCK_VAULT,
        },
      )

      expect(res.dry_run).toBe(true)
      expect(res.project.status).toBe('existing')
      expect(res.gsc.status).toBe('would_link')
      expect(res.gsc.site_url).toBe('https://acmetax.example/')
      expect(res.rank_tracker.status).toBe('existing')
      expect(res.rank_tracker.cost_estimate?.cost_usd).toBe(0.004)
      expect(res.ai_visibility.cost_estimate?.monthly_cost_usd).toBe(0.088)
      expect(calls.some((c) => WRITE_TOOLS.has(c.tool))).toBe(false)
    })

    it('idempotently creates project, links verified GSC property, creates manual Rank Tracker, and pauses 3-engine AI Visibility schedule by default', async () => {
      const calls: RecordedMcpCall[] = []
      const res = await executeOpenSeoInit(
        {
          projectId: 'acme-tax',
          domain: 'https://www.acmetax.example/',
          name: 'Acme Tax',
          keywords: ['accounting workflow', 'cpa client portal'],
          prompts: ['best accounting workflow software', 'client onboarding tool for accountants'],
          dryRun: false,
          env: 'production',
        },
        {
          fetchImpl: makeOpenSeoInitFetch(calls, {
            existingProject: null,
            gscAccounts: [
              {
                accountId: 'gsc-acc-1',
                email: 'ops@example.test',
                sites: [
                  { siteUrl: 'https://acmetax.example/', permissionLevel: 'siteUnverifiedUser', isSelected: false },
                  { siteUrl: 'sc-domain:acmetax.example', permissionLevel: 'siteOwner', isSelected: false },
                ],
              },
            ],
            existingTrackers: [],
          }),
          resolveVaultImpl: MOCK_VAULT,
        },
      )

      expect(res.status).toBe('initialized')
      expect(res.domain).toBe('acmetax.example')
      expect(res.openseo_project_id).toBe('proj-created-001')
      expect(res.location_code).toBe(2840)
      expect(res.language_code).toBe('en')
      expect(res.project.status).toBe('created')
      expect(res.gsc).toEqual({
        enabled: true,
        status: 'linked',
        site_url: 'sc-domain:acmetax.example',
        account_id: 'gsc-acc-1',
      })
      expect(res.rank_tracker.status).toBe('created')
      expect(res.rank_tracker.schedule_interval).toBe('manual')
      expect(res.rank_tracker.devices).toBe('desktop')
      expect(res.rank_tracker.serp_depth).toBe(40)
      expect(res.rank_tracker.keywords_added).toBe(2)
      expect(res.rank_tracker.cost_estimate?.cost_usd).toBe(0.004)
      expect(res.ai_visibility.status).toBe('configured')
      expect(res.ai_visibility.engines).toEqual([...DEFAULT_AI_VISIBILITY_ENGINES])
      expect(res.ai_visibility.schedule_enabled).toBe(false)
      expect(res.ai_visibility.cost_estimate?.monthly_cost_usd).toBe(0.088)
      expect(res.next_command).toContain('aisaaskit growth openseo run')

      expect(calls.map((c) => c.tool)).toEqual([
        'list_projects',
        'create_project',
        'list_search_console_sites',
        'set_search_console_site',
        'get_rank_tracker',
        'create_rank_tracker',
        'add_rank_tracking_keywords',
        'estimate_rank_tracker_cost',
        'save_ai_visibility_tracker',
        'set_ai_visibility_schedule',
        'estimate_ai_visibility_cost',
      ])

      const createRankCall = calls.find((c) => c.tool === 'create_rank_tracker')
      expect(createRankCall?.args).toMatchObject({
        projectId: 'proj-created-001',
        domain: 'acmetax.example',
        locationCode: 2840,
        languageCode: 'en',
        devices: 'desktop',
        serpDepth: 40,
        scheduleInterval: 'manual',
      })

      const saveAiCall = calls.find((c) => c.tool === 'save_ai_visibility_tracker')
      expect(saveAiCall?.args.engines).toEqual(['chatgpt', 'gemini', 'google_ai_overview'])

      const schedCall = calls.find((c) => c.tool === 'set_ai_visibility_schedule')
      expect(schedCall?.args).toEqual({
        projectId: 'proj-created-001',
        enabled: false,
        scheduleInterval: 'weekly',
      })
    })

    it('is idempotent on re-run and skips AI Visibility when --prompts is omitted', async () => {
      const calls: RecordedMcpCall[] = []
      const res = await executeOpenSeoInit(
        {
          projectId: 'acme-tax',
          domain: 'acmetax.example',
          env: 'production',
        },
        {
          fetchImpl: makeOpenSeoInitFetch(calls, {
            existingProject: { id: 'proj-existing-1', name: 'Acme Tax', domain: 'acmetax.example' },
            gscAccounts: [
              {
                accountId: 'gsc-acc-1',
                sites: [
                  { siteUrl: 'https://acmetax.example/', permissionLevel: 'siteOwner', isSelected: true },
                ],
              },
            ],
            existingTrackers: [
              {
                id: 'trk-existing-1',
                domain: 'acmetax.example',
                devices: 'desktop',
                serpDepth: 40,
                scheduleInterval: 'manual',
              },
            ],
          }),
          resolveVaultImpl: MOCK_VAULT,
        },
      )

      expect(res.project.status).toBe('existing')
      expect(res.gsc.status).toBe('already_linked')
      expect(res.rank_tracker.status).toBe('existing')
      expect(res.ai_visibility.status).toBe('skipped_no_prompts')
      expect(res.executed_actions).toEqual([])
      expect(calls.map((c) => c.tool)).toEqual([
        'list_projects',
        'list_search_console_sites',
        'get_rank_tracker',
      ])
    })

    it('honors --enable-schedule=true, --link-gsc=false, and warns on expensive Claude/Perplexity engines', async () => {
      const calls: RecordedMcpCall[] = []
      const res = await executeOpenSeoInit(
        {
          projectId: 'acme-tax',
          domain: 'acmetax.example',
          prompts: [{ text: 'best accounting workflow software', topic: 'Core' }],
          engines: ['chatgpt', 'gemini', 'google_ai_overview', 'claude', 'perplexity'],
          linkGsc: false,
          enableSchedule: true,
          env: 'production',
        },
        {
          fetchImpl: makeOpenSeoInitFetch(calls, {
            existingProject: { id: 'proj-existing-1', name: 'Acme Tax', domain: 'acmetax.example' },
            existingTrackers: [
              {
                id: 'trk-existing-1',
                domain: 'acmetax.example',
                devices: 'desktop',
                serpDepth: 40,
                scheduleInterval: 'manual',
              },
            ],
          }),
          resolveVaultImpl: MOCK_VAULT,
        },
      )

      expect(res.gsc.enabled).toBe(false)
      expect(res.gsc.status).toBe('skipped')
      expect(calls.some((c) => c.tool === 'list_search_console_sites')).toBe(false)
      expect(res.ai_visibility.schedule_enabled).toBe(true)
      const schedCall = calls.find((c) => c.tool === 'set_ai_visibility_schedule')
      expect(schedCall?.args).toEqual({
        projectId: 'proj-existing-1',
        enabled: true,
        scheduleInterval: 'weekly',
      })
      expect(res.warnings.some((w) => /claude|perplexity/i.test(w))).toBe(true)
    })

    it('parses CSV and JSON prompts, validates AI engines, and matches verified GSC properties cleanly', () => {
      expect(parseOpenSeoEngines(undefined)).toEqual(['chatgpt', 'gemini', 'google_ai_overview'])
      expect(() => parseOpenSeoEngines('chatgpt,bogus_engine')).toThrow(/Unsupported OpenSEO AI Visibility engine/i)

      expect(
        parseOpenSeoPromptsFlag('[{"text":"prompt a","topic":"Topic 1"},"prompt b","PROMPT A"]'),
      ).toEqual([
        { text: 'prompt a', topic: 'Topic 1' },
        { text: 'prompt b' },
      ])
      expect(parseOpenSeoPromptsFlag('alpha prompt, beta prompt')).toEqual([
        { text: 'alpha prompt' },
        { text: 'beta prompt' },
      ])

      const urlPrefixMatch = matchVerifiedGscSite(
        {
          accounts: [
            {
              accountId: 'acc-9',
              sites: [
                { siteUrl: 'https://example.com/', permissionLevel: 'siteFullUser', isSelected: false },
              ],
            },
          ],
        },
        'example.com',
      )
      expect(urlPrefixMatch).toMatchObject({
        siteUrl: 'https://example.com/',
        accountId: 'acc-9',
        isSelected: false,
      })
    })

    it('registers growth openseo init in CLI schema registry with zero hardcoded private domains', async () => {
      const schemaRes = await runCli(['schema', 'growth openseo init', '--json'])
      expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(schemaRes.stdout) as {
        data: {
          command?: {
            id?: string
            path?: string[]
            supports?: { dryRun?: boolean }
            inputSchema?: { properties?: Record<string, { default?: unknown }> }
          }
        }
      }
      expect(env.data.command?.id).toBe('growth.openseo.init')
      expect(env.data.command?.path).toEqual(['growth', 'openseo', 'init'])
      expect(env.data.command?.supports?.dryRun).toBe(true)
      const props = env.data.command?.inputSchema?.properties ?? {}
      expect(props.location?.default).toBe(2840)
      expect(props.lang?.default).toBe('en')
      expect(props.engines?.default).toBe('chatgpt,gemini,google_ai_overview')
      expect(props['link-gsc']?.default).toBe(true)
      expect(props['enable-schedule']?.default).toBe(false)

      const resourceRes = await runCli(['schema', 'growth openseo', '--json'])
      expect(resourceRes.exitCode).toBe(EXIT_CODES.OK)
      const resourceData = JSON.parse(resourceRes.stdout).data as {
        commands: Array<{ id: string }>
      }
      expect(resourceData.commands.map((c) => c.id)).toEqual([
        'growth.openseo.init',
        'growth.openseo.run',
      ])

      const missingTarget = await runCli([
        'growth',
        'openseo',
        'init',
        '--env',
        'production',
        '--json',
      ])
      expect(missingTarget.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

      const initSrc = readFileSync(resolve(CLI_SRC, 'services', 'growth', 'openseo-init.ts'), 'utf8')
      const legacyBrand = `${'con'}${'vee'}`
      expect(initSrc).not.toContain(`openseo.${legacyBrand}.cn`)
      expect(initSrc).not.toContain(`${legacyBrand}-cn.workers.dev`)
    })

    it('executes growth openseo init end-to-end via runCli with real HTTP MCP server and boolean/JSON flags', async () => {
      const serverCalls: RecordedMcpCall[] = []
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            params?: { name?: string; arguments?: Record<string, unknown> }
          }
          const tool = parsed.params?.name ?? ''
          const args = parsed.params?.arguments ?? {}
          serverCalls.push({ tool, args })
          res.setHeader('content-type', 'application/json')
          if (tool === 'list_projects') {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: { structuredContent: { projects: [{ id: 'proj-e2e-1', domain: 'e2e.example' }] } },
              }),
            )
            return
          }
          if (tool === 'get_rank_tracker') {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  structuredContent: {
                    configs: [
                      {
                        id: 'trk-e2e-1',
                        domain: 'e2e.example',
                        devices: 'desktop',
                        serpDepth: 40,
                        scheduleInterval: 'manual',
                      },
                    ],
                  },
                },
              }),
            )
            return
          }
          if (tool === 'save_ai_visibility_tracker') {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: { structuredContent: { status: 'success', data: { created: 2, updated: 0, skipped: 0 } } },
              }),
            )
            return
          }
          if (tool === 'set_ai_visibility_schedule') {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  structuredContent: {
                    status: 'success',
                    data: { state: { tracker: { enabled: Boolean(args.enabled), scheduleInterval: 'weekly' } } },
                  },
                },
              }),
            )
            return
          }
          if (tool === 'estimate_ai_visibility_cost') {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  structuredContent: {
                    status: 'success',
                    data: {
                      promptCount: 2,
                      engineCount: 3,
                      observations: 6,
                      costUsd: 0.022,
                      monthlyCostUsd: 0.088,
                      runNowCostUsd: 0.07,
                      runNowCostCredits: 7,
                      currency: 'USD',
                      warnings: [],
                    },
                  },
                },
              }),
            )
            return
          }
          res.statusCode = 400
          res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: `Unexpected ${tool}` } }))
        })
      })

      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
      const addr = server.address() as { port: number }
      const prevKey = process.env.OPENSEO_API_KEY
      const prevBase = process.env.OPENSEO_BASE_URL
      process.env.OPENSEO_API_KEY = 'oseo_e2e_key'
      process.env.OPENSEO_BASE_URL = `http://127.0.0.1:${addr.port}`

      try {
        // 1. Default run with --link-gsc=false -> pauses schedule (enabled: false) and uses 3 default engines
        const res = await runCli([
          'growth',
          'openseo',
          'init',
          '--domain',
          'e2e.example',
          '--name',
          'E2E Brand',
          '--location',
          '2840',
          '--lang',
          'en',
          '--prompts',
          '["prompt one",{"text":"prompt two","topic":"Compare"}]',
          '--link-gsc=false',
          '--env',
          'production',
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const parsed = JSON.parse(res.stdout) as {
          ok: boolean
          command_id: string
          data: {
            gsc: { enabled: boolean; status: string }
            ai_visibility: { engines: string[]; schedule_enabled: boolean; prompt_count: number }
          }
        }
        expect(parsed.ok).toBe(true)
        expect(parsed.command_id).toBe('growth.openseo.init')
        expect(parsed.data.gsc).toEqual({ enabled: false, status: 'skipped', site_url: null, account_id: null })
        expect(parsed.data.ai_visibility.engines).toEqual(['chatgpt', 'gemini', 'google_ai_overview'])
        expect(parsed.data.ai_visibility.schedule_enabled).toBe(false)
        expect(parsed.data.ai_visibility.prompt_count).toBe(2)

        const schedCall = serverCalls.find((c) => c.tool === 'set_ai_visibility_schedule')
        expect(schedCall?.args).toEqual({
          projectId: 'proj-e2e-1',
          enabled: false,
          scheduleInterval: 'weekly',
        })

        // 2. Dry-run makes zero write calls
        serverCalls.length = 0
        const dryRes = await runCli([
          'growth',
          'openseo',
          'init',
          '--domain',
          'e2e.example',
          '--prompts',
          'alpha,beta',
          '--link-gsc=false',
          '--enable-schedule',
          '--dry-run',
          '--env',
          'production',
          '--json',
        ])
        expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
        const dryParsed = JSON.parse(dryRes.stdout) as {
          data: { dry_run: boolean; ai_visibility: { schedule_enabled: boolean } }
        }
        expect(dryParsed.data.dry_run).toBe(true)
        expect(dryParsed.data.ai_visibility.schedule_enabled).toBe(true)
        expect(serverCalls.some((c) => WRITE_TOOLS.has(c.tool))).toBe(false)
      } finally {
        server.close()
        if (prevKey === undefined) delete process.env.OPENSEO_API_KEY
        else process.env.OPENSEO_API_KEY = prevKey
        if (prevBase === undefined) delete process.env.OPENSEO_BASE_URL
        else process.env.OPENSEO_BASE_URL = prevBase
      }
    })
  })

  describe('2. Canonical 4 skills guardrails parity', () => {
    const readSkill = (rel: string) => readFileSync(resolve(REPO_ROOT, 'skills', rel), 'utf8')

    it('aisaaskit-dev codifies Wrangler v4 non-inheritable crons, D1 50-byte LIKE/INSTR, sandbox email isolation, and custom-domain HTTP 530 hygiene', () => {
      const skill = readSkill('aisaaskit-dev/SKILL.md')
      const ref = readSkill('aisaaskit-dev/references/deploy-and-sdk-gates.md')
      const combined = `${skill}\n${ref}`

      expect(combined).toMatch(/Wrangler v4/i)
      expect(combined).toContain('env.sandbox')
      expect(combined).toContain('env.production')
      expect(combined).toContain('triggers.crons')
      expect(combined).toContain('50 bytes')
      expect(combined).toContain('INSTR(col, ?) = 1')
      expect(combined).toContain('RESEND_API_KEY')
      expect(combined).toContain('HTTP 530')
    })

    it('aisaaskit-seo-geo codifies AI-citation blindspot, 3-engine OpenSEO cost guardrail, and zero-manual-login indexing pipeline', () => {
      const skill = readSkill('aisaaskit-seo-geo/SKILL.md')
      const ref = readSkill('aisaaskit-seo-geo/references/seo-geo-levers.md')
      const manifest = readSkill('aisaaskit-seo-geo/manifest.yaml')
      const combined = `${skill}\n${ref}`

      expect(combined).toContain('chatgpt,gemini,google_ai_overview')
      expect(combined).toContain('$0.09/mo')
      expect(combined).toContain('$5.37/mo')
      expect(combined).toContain('~$0.07')
      expect(combined).toContain('growth openseo init')
      expect(combined).toContain('growth seo-verify')
      expect(combined).toContain('BingSiteAuth.xml')
      expect(combined).toContain('GPTBot')
      expect(combined).toContain('OAI-SearchBot')
      expect(combined).toContain('ClaudeBot')
      expect(combined).toContain('PerplexityBot')
      expect(combined).toContain('Google-Extended')
      expect(manifest).toContain('growth.openseo.init')
      expect(manifest).toContain('growth.seo.verify')
    })

    it('aisaaskit-ui-craft codifies Pricing vs Billing nav deduplication, zero-CLS flex header, h-7 card slots, variant=solid dark pills, and >=36px tap targets', () => {
      const skill = readSkill('aisaaskit-ui-craft/SKILL.md')
      const ref = readSkill('aisaaskit-ui-craft/references/layout-archetypes-and-anti-slop.md')
      const combined = `${skill}\n${ref}`

      expect(combined).toContain('Pricing')
      expect(combined).toContain('Billing')
      expect(combined).toContain('Account Center -> Manage Billing')
      expect(combined).toContain('flex-col sm:flex-row')
      expect(combined).toContain('max-w-2xl')
      expect(combined).toContain('shrink-0')
      expect(combined).toContain('h-7')
      expect(combined).toContain('variant="solid"')
      expect(combined).toContain('36px × 36px')
    })

    it('aisaaskit-project-walkthrough codifies SPA document.title updates, Lifetime-blocks-Pro-Monthly guard, and 1024x768 /billing CLS check', () => {
      const skill = readSkill('aisaaskit-project-walkthrough/SKILL.md')
      const ref = readSkill('aisaaskit-project-walkthrough/references/qa-tags-and-checks.md')
      const combined = `${skill}\n${ref}`

      expect(combined).toContain('document.title')
      expect(combined).toContain('/billing` <-> `/account')
      expect(combined).toMatch(/Lifetime.*Pro Monthly/i)
      expect(combined).toContain('1024×768')
      expect(combined).toContain('/billing')
    })
  })
})
