import { execFileSync, execSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { normalizeFlags, parseArgv } from '../core/argv.js'
import { CliExecutionError } from '../core/envelope.js'
import { isGitClean, listDirtyGitFiles, parseGitPorcelainZ } from '../core/git.js'
import {
  ensureWranglerTriggersCronsInSource,
  inspectWranglerNamedEnvCrons,
  inspectWranglerNamedEnvCronsForFile,
} from '../core/wrangler.js'
import { runCli } from '../index.js'
import { auditCreditsCronMaintenance } from '../services/project/credits-governance.js'
import { readWranglerCustomDomainUrl, reconcileVerifiedDeployedUrl } from '../services/project/deploy/index.js'
import { executeOpenSeoInit, matchVerifiedGscSite } from '../services/growth/openseo-init.js'
import {
  executeOpenSeoRun,
  extractRankTrackers,
  parseOpenSeoMcpPayload,
  resolveOpenSeoRunConfig,
} from '../services/growth/openseo-run.js'
import { applyPrivateAppRouteSmokeExemptions } from '../services/project/qa/index.js'
import { auditHtmlDocument } from '../services/project/seo-audit.js'
import type { VaultResolveResponse } from '../core/credential-vault.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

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

describe('v0.4.6 Review Fixes — @aisaaskit/cli & skills/', () => {
  describe('1. openseo-run.ts: configs parsing, SSE reverse scan & /mcp/ normalization', () => {
    it('extractRankTrackers supports both configs and trackers (top-level and data.*)', () => {
      expect(extractRankTrackers({ configs: [{ id: 'c1' }] })).toEqual([{ id: 'c1' }])
      expect(extractRankTrackers({ trackers: [{ id: 't1' }] })).toEqual([{ id: 't1' }])
      expect(extractRankTrackers({ data: { configs: [{ id: 'dc1' }] } })).toEqual([{ id: 'dc1' }])
      expect(extractRankTrackers({ data: { trackers: [{ id: 'dt1' }] } })).toEqual([{ id: 'dt1' }])
      expect(extractRankTrackers({ configs: [], trackers: [{ id: 'fallback' }] })).toEqual([
        { id: 'fallback' },
      ])
    })

    it('executeOpenSeoRun mode=rank handles get_rank_tracker returning configs', async () => {
      const fetchImpl: typeof fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          params?: { name?: string; arguments?: Record<string, unknown> }
        }
        const tool = body.params?.name
        if (tool === 'list_projects') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: { structuredContent: { projects: [{ id: 'proj-1', domain: 'rank.example' }] } },
          })
        }
        if (tool === 'get_rank_tracker') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: {
              structuredContent: {
                configs: [{ id: 'trk-cfg-1', domain: 'rank.example' }],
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
                keywordCount: 5,
                devicesCount: 1,
                totalChecks: 5,
                costUsd: 0.01,
                costCredits: 2,
              },
            },
          })
        }
        return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'unexpected' } })
      }) as typeof fetch

      const res = await executeOpenSeoRun(
        { domain: 'rank.example', mode: 'rank', dryRun: true, env: 'production' },
        { fetchImpl, resolveVaultImpl: MOCK_VAULT },
      )
      expect(res.cost_preview.rank_trackers).toHaveLength(1)
      expect(res.cost_preview.rank_trackers[0]?.tracker_id).toBe('trk-cfg-1')
      expect(res.cost_preview.estimated_total_usd).toBe(0.01)
    })

    it('parseOpenSeoMcpPayload scans SSE data lines in reverse for result/error, ignoring trailing notifications', () => {
      const sseWithTrailingNotif = [
        'event: message',
        'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":20}}',
        '',
        'event: message',
        'data: {"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"projects":[{"id":"p-sse"}]}}}',
        '',
        'event: message',
        'data: {"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"done"}}',
      ].join('\n')

      expect(parseOpenSeoMcpPayload(sseWithTrailingNotif)).toEqual({
        projects: [{ id: 'p-sse' }],
      })

      const sseErrorFollowedByNotif = [
        'event: message',
        'data: {"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"quota exceeded"}}',
        '',
        'event: message',
        'data: {"jsonrpc":"2.0","method":"notifications/message","params":{"data":"closed"}}',
      ].join('\n')

      expect(() => parseOpenSeoMcpPayload(sseErrorFollowedByNotif)).toThrow(/quota exceeded/i)
    })

    it('resolveOpenSeoRunConfig strips trailing slashes before checking /mcp so /mcp/ never becomes /mcp/mcp', async () => {
      const vaultWithTrailingSlash: () => Promise<VaultResolveResponse> = async () => ({
        ok: true,
        source: 'credential_vault',
        count: 1,
        credentials: {
          openseo_api_key: {
            cred_key: 'openseo_api_key',
            source: 'database',
            status: 'active',
            payload: { value: 'k1', base_url: 'https://openseo.example.test/mcp/' },
            env_vars: {},
          },
        },
        env_vars: {},
      })
      const cfgVault = await resolveOpenSeoRunConfig({
        env: 'production',
        deps: { resolveVaultImpl: vaultWithTrailingSlash },
      })
      expect(cfgVault?.mcpUrl).toBe('https://openseo.example.test/mcp')

      const cfgEnv = await resolveOpenSeoRunConfig({
        env: 'production',
        deps: {
          resolveVaultImpl: async () => null as unknown as VaultResolveResponse,
          envMap: {
            OPENSEO_API_KEY: 'k2',
            OPENSEO_MCP_URL: 'https://openseo.example.test/mcp///',
          },
        },
      })
      expect(cfgEnv?.mcpUrl).toBe('https://openseo.example.test/mcp')
    })
  })

  describe('2. openseo-init.ts & argv.ts: pause error recovery, baseline visibility, GSC resilience, rank matching, next_command & schema', () => {
    it('throws urgent recovery CliExecutionError with openseo_project_id when pausing schedule fails (thrown error and error status)', async () => {
      const makeFetch = (mode: 'throw' | 'error_status'): typeof fetch =>
        (async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            params?: { name?: string }
          }
          const tool = body.params?.name
          if (tool === 'list_projects') {
            return Response.json({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { projects: [{ id: 'proj-pause-err', domain: 'pause.example' }] } },
            })
          }
          if (tool === 'get_rank_tracker') {
            return Response.json({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { configs: [{ id: 'trk-1', domain: 'pause.example', scheduleInterval: 'manual' }] } },
            })
          }
          if (tool === 'save_ai_visibility_tracker') {
            return Response.json({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { status: 'success', data: { created: 1, updated: 0, skipped: 0 } } },
            })
          }
          if (tool === 'set_ai_visibility_schedule') {
            if (mode === 'throw') {
              return new Response('upstream timeout', { status: 504 })
            }
            return Response.json({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { status: 'error', message: 'schedule lock busy' } },
            })
          }
          return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'unexpected' } })
        }) as typeof fetch

      for (const mode of ['throw', 'error_status'] as const) {
        let caught: unknown
        try {
          await executeOpenSeoInit(
            {
              domain: 'pause.example',
              prompts: ['best pause tool'],
              linkGsc: false,
              enableSchedule: false,
              env: 'production',
            },
            { fetchImpl: makeFetch(mode), resolveVaultImpl: MOCK_VAULT },
          )
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(CliExecutionError)
        const cliErr = caught as CliExecutionError
        expect(cliErr.code).toBe('OPENSEO_AI_VISIBILITY_SCHEDULE_FAILED')
        expect(cliErr.reason).toContain('proj-pause-err')
        expect(cliErr.hint).toContain('proj-pause-err')
        expect(cliErr.hint).toMatch(/weekly paid.*active.*until paused/i)
        expect((cliErr.data as { openseo_project_id?: string })?.openseo_project_id).toBe('proj-pause-err')
      }
    })

    it('exposes baseline_run_id and warns on duplicate runs & high-cost engines when --enable-schedule is set', async () => {
      const fetchImpl: typeof fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { params?: { name?: string } }
        const tool = body.params?.name
        if (tool === 'list_projects') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: { structuredContent: { projects: [{ id: 'proj-sched', domain: 'sched.example' }] } },
          })
        }
        if (tool === 'get_rank_tracker') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: { structuredContent: { configs: [{ id: 'trk-1', domain: 'sched.example', scheduleInterval: 'manual' }] } },
          })
        }
        if (tool === 'save_ai_visibility_tracker') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: { structuredContent: { status: 'success', data: { created: 1, updated: 0, skipped: 0 } } },
          })
        }
        if (tool === 'set_ai_visibility_schedule') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: {
              structuredContent: {
                status: 'success',
                data: { run: { id: 'run-baseline-777', status: 'queued' } },
              },
            },
          })
        }
        if (tool === 'estimate_ai_visibility_cost') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: {
              structuredContent: {
                status: 'success',
                data: { promptCount: 1, engineCount: 4, observations: 4, costUsd: 1.2, monthlyCostUsd: 5.37, runNowCostUsd: 1.2, currency: 'USD' },
              },
            },
          })
        }
        return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'unexpected' } })
      }) as typeof fetch

      const res = await executeOpenSeoInit(
        {
          domain: 'sched.example',
          prompts: ['best sched tool'],
          engines: ['chatgpt', 'gemini', 'google_ai_overview', 'claude'],
          linkGsc: false,
          enableSchedule: true,
          env: 'production',
        },
        { fetchImpl, resolveVaultImpl: MOCK_VAULT },
      )
      expect(res.ai_visibility.baseline_run_id).toBe('run-baseline-777')
      expect(res.warnings.some((w) => w.includes('run-baseline-777'))).toBe(true)
      expect(res.warnings.some((w) => w.includes('--enable-schedule') && /claude/i.test(w))).toBe(true)
    })

    it('GSC resilience: excludes unhealthy accounts, handles missing accountId without calling set_search_console_site, and degrades OAuth errors without aborting trackers', async () => {
      // 1. matchVerifiedGscSite excludes unhealthy accounts even when isSelected=true
      expect(
        matchVerifiedGscSite(
          {
            accounts: [
              {
                accountId: 'bad-1',
                requiresReconnect: true,
                sites: [{ siteUrl: 'sc-domain:health.example', permissionLevel: 'siteOwner', isSelected: true }],
              },
              {
                accountId: 'bad-2',
                propertiesUnavailable: true,
                sites: [{ siteUrl: 'https://health.example/', permissionLevel: 'siteOwner', isSelected: false }],
              },
              {
                accountId: 'bad-3',
                apiDisabled: true,
                sites: [{ siteUrl: 'https://health.example/', permissionLevel: 'siteOwner', isSelected: false }],
              },
            ],
          },
          'health.example',
        ),
      ).toBeNull()

      // 2. Empty accountId -> missing_account_id, does NOT call set_search_console_site, continues to trackers
      const callsMissingAcc: string[] = []
      const resMissingAcc = await executeOpenSeoInit(
        { domain: 'noacc.example', prompts: ['prompt 1'], env: 'production' },
        {
          resolveVaultImpl: MOCK_VAULT,
          fetchImpl: (async (_url, init) => {
            const tool = (JSON.parse(String(init?.body ?? '{}')) as { params?: { name?: string } }).params?.name ?? ''
            callsMissingAcc.push(tool)
            if (tool === 'list_projects') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { projects: [{ id: 'p-1', domain: 'noacc.example' }] } } })
            }
            if (tool === 'list_search_console_sites') {
              return Response.json({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  structuredContent: {
                    accounts: [{ accountId: '', sites: [{ siteUrl: 'sc-domain:noacc.example', permissionLevel: 'siteOwner', isSelected: false }] }],
                  },
                },
              })
            }
            if (tool === 'get_rank_tracker') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { configs: [{ id: 'trk-1', domain: 'noacc.example', scheduleInterval: 'manual' }] } } })
            }
            if (tool === 'save_ai_visibility_tracker') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { status: 'success', data: { created: 1 } } } })
            }
            if (tool === 'set_ai_visibility_schedule') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { status: 'success', data: {} } } })
            }
            if (tool === 'estimate_ai_visibility_cost') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { status: 'success', data: { promptCount: 1, engineCount: 3, observations: 3, costUsd: 0.02, runNowCostUsd: 0.07, currency: 'USD' } } } })
            }
            return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: `unexpected ${tool}` } })
          }) as typeof fetch,
        },
      )
      expect(resMissingAcc.gsc.status).toBe('missing_account_id')
      expect(callsMissingAcc).not.toContain('set_search_console_site')
      expect(resMissingAcc.warnings.some((w) => /gscAccountId/i.test(w))).toBe(true)
      expect(resMissingAcc.ai_visibility.status).toBe('configured')

      // 3. OAuth failure in list_search_console_sites degrades to gsc.status='error' without aborting Rank Tracker or AI Visibility
      const resGscErr = await executeOpenSeoInit(
        { domain: 'gscerr.example', prompts: ['prompt 1'], env: 'production' },
        {
          resolveVaultImpl: MOCK_VAULT,
          fetchImpl: (async (_url, init) => {
            const tool = (JSON.parse(String(init?.body ?? '{}')) as { params?: { name?: string } }).params?.name ?? ''
            if (tool === 'list_projects') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { projects: [{ id: 'p-err', domain: 'gscerr.example' }] } } })
            }
            if (tool === 'list_search_console_sites') {
              return new Response('Google OAuth token expired', { status: 401 })
            }
            if (tool === 'get_rank_tracker') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { configs: [] } } })
            }
            if (tool === 'create_rank_tracker') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { trackerId: 'trk-new', config: { id: 'trk-new', scheduleInterval: 'manual' } } } })
            }
            if (tool === 'save_ai_visibility_tracker') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { status: 'success', data: { created: 1 } } } })
            }
            if (tool === 'set_ai_visibility_schedule') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { status: 'success', data: {} } } })
            }
            if (tool === 'estimate_ai_visibility_cost') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { status: 'success', data: { promptCount: 1, engineCount: 3, observations: 3, costUsd: 0.02, runNowCostUsd: 0.07, currency: 'USD' } } } })
            }
            return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: `unexpected ${tool}` } })
          }) as typeof fetch,
        },
      )
      expect(resGscErr.gsc.status).toBe('error')
      expect(resGscErr.warnings.some((w) => /GSC\/OAuth error/i.test(w))).toBe(true)
      expect(resGscErr.rank_tracker.status).toBe('created')
      expect(resGscErr.ai_visibility.status).toBe('configured')
    })

    it('Rank Tracker matching: prefers exact domain+location+lang, never reuses unrelated domain, and warns on recurring credits for scheduled tracker', async () => {
      // 1. Unrelated domain tracker is NOT reused -> creates a new tracker
      const callsUnrelated: string[] = []
      const resUnrelated = await executeOpenSeoInit(
        { domain: 'mine.example', locationCode: 2840, languageCode: 'en', linkGsc: false, env: 'production' },
        {
          resolveVaultImpl: MOCK_VAULT,
          fetchImpl: (async (_url, init) => {
            const tool = (JSON.parse(String(init?.body ?? '{}')) as { params?: { name?: string } }).params?.name ?? ''
            callsUnrelated.push(tool)
            if (tool === 'list_projects') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { projects: [{ id: 'p-1', domain: 'mine.example' }] } } })
            }
            if (tool === 'get_rank_tracker') {
              return Response.json({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  structuredContent: {
                    configs: [
                      { id: 'trk-other-domain', domain: 'competitor.example', locationCode: 2840, languageCode: 'en', scheduleInterval: 'manual' },
                    ],
                  },
                },
              })
            }
            if (tool === 'create_rank_tracker') {
              return Response.json({
                jsonrpc: '2.0',
                id: 1,
                result: { structuredContent: { trackerId: 'trk-mine-new', config: { id: 'trk-mine-new', scheduleInterval: 'manual' } } },
              })
            }
            return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'unexpected' } })
          }) as typeof fetch,
        },
      )
      expect(resUnrelated.rank_tracker.status).toBe('created')
      expect(resUnrelated.rank_tracker.tracker_id).toBe('trk-mine-new')
      expect(callsUnrelated).toContain('create_rank_tracker')

      // 2. Exact domain+location+lang match wins over different-location tracker AND warns on weekly recurring credits
      const resExactScheduled = await executeOpenSeoInit(
        { domain: 'mine.example', locationCode: 2826, languageCode: 'en', linkGsc: false, env: 'production' },
        {
          resolveVaultImpl: MOCK_VAULT,
          fetchImpl: (async (_url, init) => {
            const tool = (JSON.parse(String(init?.body ?? '{}')) as { params?: { name?: string } }).params?.name ?? ''
            if (tool === 'list_projects') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { projects: [{ id: 'p-1', domain: 'mine.example' }] } } })
            }
            if (tool === 'get_rank_tracker') {
              return Response.json({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  structuredContent: {
                    configs: [
                      { id: 'trk-us', domain: 'mine.example', locationCode: 2840, languageCode: 'en', scheduleInterval: 'manual' },
                      { id: 'trk-uk-weekly', domain: 'mine.example', locationCode: 2826, languageCode: 'en', scheduleInterval: 'weekly' },
                    ],
                  },
                },
              })
            }
            if (tool === 'estimate_rank_tracker_cost') {
              return Response.json({
                jsonrpc: '2.0',
                id: 1,
                result: { structuredContent: { keywordCount: 10, devicesCount: 1, totalChecks: 10, costUsd: 0.02, costCredits: 12 } },
              })
            }
            return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'unexpected' } })
          }) as typeof fetch,
        },
      )
      expect(resExactScheduled.rank_tracker.status).toBe('existing')
      expect(resExactScheduled.rank_tracker.tracker_id).toBe('trk-uk-weekly')
      expect(resExactScheduled.warnings.some((w) => w.includes('trk-uk-weekly') && w.includes('12 credits'))).toBe(true)
    })

    it('dry-run next_command does not duplicate --domain when --project is omitted and preserves all supplied flags', async () => {
      const res = await executeOpenSeoInit(
        {
          domain: 'solo.example',
          name: 'Solo Brand',
          locationCode: 2826,
          languageCode: 'en',
          keywords: ['kw one', 'kw two'],
          prompts: ['prompt alpha'],
          engines: ['chatgpt', 'gemini'],
          linkGsc: false,
          enableSchedule: true,
          dryRun: true,
          env: 'production',
        },
        {
          resolveVaultImpl: MOCK_VAULT,
          fetchImpl: (async () =>
            Response.json({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { projects: [] } },
            })) as typeof fetch,
        },
      )

      const cmd = res.next_command ?? ''
      expect(cmd.match(/--domain\b/g)?.length).toBe(1)
      expect(cmd).not.toContain('--project')
      expect(cmd).toContain('--domain solo.example')
      expect(cmd).toContain("--name 'Solo Brand'")
      expect(cmd).toContain('--location 2826')
      expect(cmd).toContain('--lang en')
      expect(cmd).toContain("--keywords 'kw one,kw two'")
      expect(cmd).toContain('--prompts ')
      expect(cmd).toContain('--engines chatgpt,gemini')
      expect(cmd).toContain('--link-gsc=false')
      expect(cmd).toContain('--enable-schedule')
      expect(cmd).toContain('--env production --json')
    })

    it('registers link-gsc and enable-schedule in BOOLEAN_FLAGS and exposes complete growth.openseo.init schema contract', async () => {
      const parsed = parseArgv(['growth', 'openseo', 'init', '--enable-schedule', '--link-gsc', 'extra-pos'])
      expect(parsed.flags['enable-schedule']).toBe(true)
      expect(parsed.flags['link-gsc']).toBe(true)
      expect(parsed.positionals).toEqual(['growth', 'openseo', 'init', 'extra-pos'])

      expect(() =>
        normalizeFlags(parseArgv(['--enable-schedule=maybe']).flags),
      ).toThrow(/Invalid boolean value/i)

      expect(() =>
        normalizeFlags(parseArgv(['--link-gsc', '--link-gsc=false']).flags),
      ).toThrow(/conflicting values/i)

      const schemaRes = await runCli(['schema', 'growth openseo init', '--json'])
      expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
      const spec = JSON.parse(schemaRes.stdout).data.command as {
        inputSchema: { required?: string[]; properties: Record<string, { description?: string }> }
        outputSchema: { properties: Record<string, unknown> }
      }
      expect(spec.inputSchema.required).toContain('env')
      expect(spec.inputSchema.properties.env?.description).toMatch(/required/i)
      for (const field of ['env', 'location_code', 'language_code', 'credential_source', 'next_command']) {
        expect(spec.outputSchema.properties).toHaveProperty(field)
      }
    })
  })

  describe('3. wrangler.ts: BOM, explicit crons: [] opt-out, TOML dotted/inline/spaces & JSONC triggers: null', () => {
    it('strips UTF-8 BOM in JSONC during inspection and rewriting', () => {
      const dir = makeTempDir('aisaas-bom-')
      const jsoncWithBom = `\uFEFF{
  // comment
  "name": "bom-worker",
  "triggers": { "crons": ["0 * * * *"] },
  "env": {
    "production": { "name": "bom-worker-prod" }
  }
}
`
      writeFileSync(join(dir, 'wrangler.jsonc'), jsoncWithBom, 'utf8')
      const audit = inspectWranglerNamedEnvCrons(dir)
      expect(audit.applicable).toBe(true)
      expect(audit.passed).toBe(false)
      expect(audit.missing_named_envs).toEqual([{ file: 'wrangler.jsonc', env: 'production' }])

      const rewritten = ensureWranglerTriggersCronsInSource(jsoncWithBom, '.jsonc')
      expect(rewritten.changed).toBe(true)
      expect(rewritten.updatedScopes).toEqual(['env.production'])
      writeFileSync(join(dir, 'wrangler.jsonc'), rewritten.next, 'utf8')
      expect(inspectWranglerNamedEnvCrons(dir).passed).toBe(true)
    })

    it('respects explicit crons: [] opt-out in JSONC and TOML without flagging or overwriting', () => {
      const dir = makeTempDir('aisaas-optout-')
      const jsonc = `{
  "name": "optout-worker",
  "triggers": { "crons": ["0 * * * *"] },
  "env": {
    "sandbox": { "name": "optout-sbx", "triggers": { "crons": [] } },
    "production": { "name": "optout-prod", "triggers": { "crons": ["0 * * * *"] } }
  }
}
`
      writeFileSync(join(dir, 'wrangler.jsonc'), jsonc, 'utf8')
      const auditJsonc = inspectWranglerNamedEnvCrons(dir)
      expect(auditJsonc.passed).toBe(true)
      expect(auditJsonc.missing_named_envs).toEqual([])
      expect(auditJsonc.files[0]?.explicit_named_env_crons?.sandbox).toBe(true)

      const rewriteJsonc = ensureWranglerTriggersCronsInSource(jsonc, '.jsonc')
      expect(rewriteJsonc.changed).toBe(false)
      expect(rewriteJsonc.next).toBe(jsonc)

      const tomlDir = makeTempDir('aisaas-optout-toml-')
      const toml = `name = "optout-toml"
[triggers]
crons = ["0 * * * *"]

[env.sandbox]
name = "optout-sbx"
triggers = { crons = [] }

[env.production]
name = "optout-prod"
triggers.crons = [
  "0 * * * *"
]
`
      writeFileSync(join(tomlDir, 'wrangler.toml'), toml, 'utf8')
      const auditToml = inspectWranglerNamedEnvCrons(tomlDir)
      expect(auditToml.passed).toBe(true)
      expect(auditToml.missing_named_envs).toEqual([])
      expect(auditToml.files[0]?.named_env_crons.production).toEqual(['0 * * * *'])

      const rewriteToml = ensureWranglerTriggersCronsInSource(toml, '.toml')
      expect(rewriteToml.changed).toBe(false)
      expect(rewriteToml.next).toBe(toml)
    })

    it('TOML supports dotted triggers.crons (single/multi-line), spaced headers, no duplicate crons=, and in-place inline triggers={}', () => {
      const dir = makeTempDir('aisaas-toml-dotted-')
      const dottedToml = `name = "dotted-toml"
triggers.crons = [
  "*/10 * * * *"
]

[ env.sandbox ]
name = "dotted-sbx"
triggers.crons = ["*/10 * * * *"]

[env.production]
name = "dotted-prod"
triggers = {}
`
      writeFileSync(join(dir, 'wrangler.toml'), dottedToml, 'utf8')
      const inspected = inspectWranglerNamedEnvCronsForFile(join(dir, 'wrangler.toml'), 'wrangler.toml')
      expect(inspected?.top_level_crons).toEqual(['*/10 * * * *'])
      expect(inspected?.named_env_crons.sandbox).toEqual(['*/10 * * * *'])
      expect(inspected?.missing_named_envs).toEqual(['production'])

      const rewritten = ensureWranglerTriggersCronsInSource(dottedToml, '.toml')
      expect(rewritten.changed).toBe(true)
      expect(rewritten.updatedScopes).toEqual(['env.production'])
      // Must update inline triggers={} in place and NOT append [env.production.triggers]
      expect(rewritten.next).toContain('triggers = { crons = ["*/10 * * * *"] }')
      expect(rewritten.next).not.toContain('[env.production.triggers]')

      // Existing spaced [ env.sandbox.triggers ] with invalid crons -> replaced in place without duplicate crons=
      const spacedToml = `name = "spaced"
[triggers]
crons = ["0 * * * *"]

[ env.sandbox.triggers ]
crons = "not-an-array"
`
      const fixedSpaced = ensureWranglerTriggersCronsInSource(spacedToml, '.toml')
      expect(fixedSpaced.changed).toBe(true)
      expect(fixedSpaced.next.match(/^\s*crons\s*=/gm)?.length).toBe(2) // 1 top-level + 1 sandbox
      expect(fixedSpaced.next).toContain('[ env.sandbox.triggers ]\ncrons = ["0 * * * *"]')
    })

    it('JSONC replaces non-object "triggers": null in place without emitting a duplicate triggers key', () => {
      const jsonc = `{
  "name": "null-triggers",
  "triggers": { "crons": ["0 * * * *"] },
  "env": {
    "production": {
      "name": "null-triggers-prod",
      "triggers": null
    }
  }
}
`
      const rewritten = ensureWranglerTriggersCronsInSource(jsonc, '.jsonc')
      expect(rewritten.changed).toBe(true)
      expect(rewritten.updatedScopes).toEqual(['env.production'])
      const prodSlice = rewritten.next.slice(rewritten.next.indexOf('"production"'))
      expect(prodSlice.match(/"triggers"\s*:/g)?.length).toBe(1)
      const parsed = JSON.parse(rewritten.next) as { env: { production: { triggers: { crons: string[] } } } }
      expect(parsed.env.production.triggers.crons).toEqual(['0 * * * *'])
    })
  })

  describe('4. git.ts & deploy.ts: single-source dirty files, custom_domain scoping, and deploy push contract', () => {
    it('parseGitPorcelainZ and real git repo keep isGitClean and listDirtyGitFiles 100% consistent for non-ASCII, spaces, backslashes, and R/C renames', () => {
      // Direct parser test with backslash filename and rename into .aisaas/state/
      const rawPorcelain = [
        'R  .aisaas/state/moved.json',
        'src/real-file.ts',
        '?? dir/weird\\name.txt',
        '?? .aisaas/state/ignored.json',
        '',
      ].join('\0')
      expect(parseGitPorcelainZ(rawPorcelain, { ignoreAisaasMetadata: true })).toEqual([
        'src/real-file.ts',
        'dir/weird\\name.txt',
      ])
      // Rename entirely within .aisaas metadata IS ignored
      const metaOnlyRename = ['R  .aisaas/state/new.json', '.aisaas/state/old.json', ''].join('\0')
      expect(parseGitPorcelainZ(metaOnlyRename, { ignoreAisaasMetadata: true })).toEqual([])

      // Real git repo with non-ASCII path + rename into metadata
      const repo = makeTempDir('aisaas-git-z-')
      execFileSync('git', ['init', '-b', 'main', '-q'], { cwd: repo })
      execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
      writeFileSync(join(repo, 'tracked.txt'), 'hello\n', 'utf8')
      execFileSync('git', ['add', '-A'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo })

      // Non-ASCII untracked file
      writeFileSync(join(repo, '中文文档.md'), '内容\n', 'utf8')
      expect(isGitClean(repo, { ignoreAisaasMetadata: true })).toBe(false)
      expect(listDirtyGitFiles(repo, { ignoreAisaasMetadata: true })).toEqual(['中文文档.md'])

      // Staged rename from tracked.txt -> .aisaas/state/tracked.txt MUST still be dirty because source is non-metadata!
      rmSync(join(repo, '中文文档.md'))
      mkdirSync(join(repo, '.aisaas', 'state'), { recursive: true })
      execFileSync('git', ['mv', 'tracked.txt', '.aisaas/state/tracked.txt'], { cwd: repo })
      expect(isGitClean(repo, { ignoreAisaasMetadata: true })).toBe(false)
      expect(listDirtyGitFiles(repo, { ignoreAisaasMetadata: true })).toEqual(['tracked.txt'])
    })

    it('readWranglerCustomDomainUrl strips comments and scopes strictly to env.production.routes (fallback to top-level only when no env blocks exist)', () => {
      const dir = makeTempDir('aisaas-custom-domain-')

      // 1. JSONC with commented example + sandbox route + production route
      const jsoncPath = join(dir, 'wrangler.jsonc')
      writeFileSync(
        jsoncPath,
        `{
  // { "pattern": "commented.example.com", "custom_domain": true },
  /* { "pattern": "block-comment.example.com", "custom_domain": true } */
  "name": "demo",
  "env": {
    "sandbox": {
      "routes": [{ "pattern": "sandbox.example.com", "custom_domain": true }]
    },
    "production": {
      "routes": [
        { "pattern": "www.prod.example.com", "custom_domain": true },
        { "pattern": "prod.example.com", "custom_domain": true }
      ]
    }
  }
}`,
        'utf8',
      )
      expect(readWranglerCustomDomainUrl(jsoncPath, 'production')).toBe('https://prod.example.com')
      expect(readWranglerCustomDomainUrl(jsoncPath, 'sandbox')).toBeNull()

      // 2. JSONC with env blocks where production has NO routes -> does NOT fall back to top-level or sandbox!
      writeFileSync(
        jsoncPath,
        `{
  "name": "demo",
  "routes": [{ "pattern": "top.example.com", "custom_domain": true }],
  "env": {
    "sandbox": {
      "routes": [{ "pattern": "sandbox.example.com", "custom_domain": true }]
    },
    "production": { "name": "demo-prod" }
  }
}`,
        'utf8',
      )
      expect(readWranglerCustomDomainUrl(jsoncPath, 'production')).toBeNull()

      // 3. Single-env JSONC (no env blocks) -> falls back to top-level routes
      writeFileSync(
        jsoncPath,
        `{
  "name": "demo-single",
  "routes": [{ "pattern": "single.example.com", "custom_domain": true }]
}`,
        'utf8',
      )
      expect(readWranglerCustomDomainUrl(jsoncPath, 'production')).toBe('https://single.example.com')

      // 4. TOML with commented routes + sandbox routes + [[env.production.routes]]
      const tomlPath = join(dir, 'wrangler.toml')
      writeFileSync(
        tomlPath,
        `name = "demo-toml"
# routes = [{ pattern = "commented.example.com", custom_domain = true }]

[env.sandbox]
routes = [{ pattern = "sandbox.example.com", custom_domain = true }]

[[env.production.routes]]
pattern = "real-toml.example.com"
custom_domain = true
`,
        'utf8',
      )
      expect(readWranglerCustomDomainUrl(tomlPath, 'production')).toBe('https://real-toml.example.com')
    })

    it('deploy push initializes top-level release fields across dry-run, simulate, PLAN_PREVIEW_ONLY, clean-worktree stale preview, partial all-workers, and --verify origin backfill', async () => {
      const root = makeTempDir('aisaas-push-contract-')
      const appDir = join(root, 'push-contract-app')
      const binDir = makeTempDir('aisaas-push-bin-')

      const initRes = await runCli(
        ['project', 'init', 'Push Contract App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Strip placeholder IDs & domain so wrangler deploy output without URL triggers --verify backfill
      const wranglerPath = join(appDir, 'wrangler.jsonc')
      writeFileSync(
        wranglerPath,
        readFileSync(wranglerPath, 'utf8')
          .replace('sandbox-push-contract-app-d1', '11111111-aaaa-4bbb-8ccc-111111111111')
          .replace('prod-push-contract-app-d1', '22222222-aaaa-4bbb-8ccc-222222222222'),
        'utf8',
      )
      mkdirSync(join(appDir, 'dist', 'assets'), { recursive: true })
      if (existsSync(join(appDir, 'public'))) {
        cpSync(join(appDir, 'public'), join(appDir, 'dist'), { recursive: true })
      }
      writeFileSync(join(appDir, 'dist', 'assets', 'app-12345678.js'), 'console.log(1);\n', 'utf8')
      writeFileSync(
        join(appDir, 'dist', 'index.html'),
        '<!doctype html><html><head><title>App</title><script type="module" src="/assets/app-12345678.js"></script></head><body><h1>App</h1></body></html>\n',
        'utf8',
      )
      execSync(
        'git init -b main && git add . && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m init',
        { cwd: appDir, stdio: 'ignore' },
      )

      // Setup mock wrangler + local HTTP server BEFORE Step 1 so `project deploy plan`
      // never invokes a global system `wrangler` binary against a node_modules-less scaffold.
      const srv = createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        if (pathname === '/api/health') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (pathname === '/assets/app-12345678.js') {
          res.writeHead(200, { 'content-type': 'application/javascript' })
          res.end('console.log(1);\n')
          return
        }
        if (pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end('<!doctype html><html><head><title>App</title><script type="module" src="/assets/app-12345678.js"></script></head><body><h1>App</h1></body></html>')
          return
        }
        res.writeHead(404)
        res.end('Not found')
      })
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
      const mockOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`

      const mockWrangler = join(binDir, 'mock-wrangler.sh')
      writeFileSync(
        mockWrangler,
        `#!/usr/bin/env bash
if [ "$2" = "--dry-run" ]; then
  cp server/index.ts "$4/index.js"
  exit 0
fi
for arg in "$@"; do
  if [ "$arg" = "wrangler.web.jsonc" ]; then
    echo "secondary deploy boom" >&2
    exit 1
  fi
done
echo "Uploaded push-contract-app-sandbox (0.20 sec)"
echo "Current Version ID: 12345678-1234-4123-8123-123456789abc"
`,
        'utf8',
      )
      chmodSync(mockWrangler, 0o755)

      const fakeHome = makeTempDir('aisaas-push-home-')
      const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
      const prevBin = process.env.AISAAS_WRANGLER_BIN
      const prevHome = process.env.HOME
      const prevAisaasHome = process.env.AISAAS_HOME_DIR
      const prevAisaasConfig = process.env.AISAAS_CONFIG_DIR
      try {
        process.env.AISAAS_WRANGLER_BIN = mockWrangler
        process.env.HOME = fakeHome
        process.env.AISAAS_HOME_DIR = fakeHome
        process.env.AISAAS_CONFIG_DIR = join(fakeHome, '.config', 'aisaas')

        // 1. Dirty plan (untracked file outside build-proof hashes) -> push while dirty AND push after cleaning worktree
        writeFileSync(join(appDir, 'scratch-dirty.txt'), 'dirty\n', 'utf8')
        const dirtyPlanRes = await runCli(['project', 'deploy', 'plan', '--dir', appDir, '--env', 'sandbox', '--json'], { cwd: root })
        expect(dirtyPlanRes.exitCode).toBe(EXIT_CODES.OK)
        const dirtyPlanId = (JSON.parse(dirtyPlanRes.stdout).data as { plan_id: string }).plan_id

        // Push while still dirty -> PLAN_PREVIEW_ONLY has top-level null fields and current dirty hint
        const previewFailRes = await runCli(
          ['project', 'deploy', 'push', '--dir', appDir, '--env', 'sandbox', '--plan', dirtyPlanId, '--json'],
          { cwd: root },
        )
        expect(previewFailRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const previewFailEnv = JSON.parse(previewFailRes.stdout) as {
          error: { code: string; hint?: string }
          data: Record<string, unknown>
        }
        expect(previewFailEnv.error.code).toBe('PLAN_PREVIEW_ONLY')
        expect(previewFailEnv.error.hint).toContain('Uncommitted changes in: scratch-dirty.txt')
        expect(previewFailEnv.data.release_id).toBeNull()
        expect(previewFailEnv.data.version_id).toBeNull()
        expect(previewFailEnv.data.provider_version_id).toBeNull()
        expect(previewFailEnv.data.deployed_url).toBeNull()

        // Remove untracked scratch-dirty.txt so HEAD + build_proof_digest stay identical while worktree is NOW clean!
        rmSync(join(appDir, 'scratch-dirty.txt'))
        const staleCleanPush = await runCli(
          ['project', 'deploy', 'push', '--dir', appDir, '--env', 'sandbox', '--plan', dirtyPlanId, '--json'],
          { cwd: root },
        )
        expect(staleCleanPush.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const staleCleanEnv = JSON.parse(staleCleanPush.stdout) as {
          error: { code: string; hint?: string }
          data: {
            dirty_files?: string[]
            release_id: unknown
            version_id: unknown
            provider_version_id: unknown
            deployed_url: unknown
          }
        }
        expect(staleCleanEnv.error.code).toBe('PLAN_PREVIEW_ONLY')
        expect(staleCleanEnv.error.hint ?? '').not.toContain('Uncommitted changes in:')
        expect(staleCleanEnv.data.dirty_files).toBeUndefined()
        expect(staleCleanEnv.data.release_id).toBeNull()
        expect(staleCleanEnv.data.version_id).toBeNull()
        expect(staleCleanEnv.data.provider_version_id).toBeNull()
        expect(staleCleanEnv.data.deployed_url).toBeNull()

        // 2. Clean plan -> --dry-run and --simulate both return top-level null release fields
        const cleanPlanRes = await runCli(['project', 'deploy', 'plan', '--dir', appDir, '--env', 'sandbox', '--json'], { cwd: root })
        expect(cleanPlanRes.exitCode).toBe(EXIT_CODES.OK)
        const cleanPlanData = JSON.parse(cleanPlanRes.stdout).data as { plan_id: string; preview_only: boolean }
        expect(cleanPlanData.preview_only).toBe(false)
        const cleanPlanId = cleanPlanData.plan_id

        const dryPush = await runCli(
          ['project', 'deploy', 'push', '--dir', appDir, '--env', 'sandbox', '--plan', cleanPlanId, '--dry-run', '--json'],
          { cwd: root },
        )
        expect(dryPush.exitCode).toBe(EXIT_CODES.OK)
        expect(JSON.parse(dryPush.stdout).data).toMatchObject({
          release_id: null,
          version_id: null,
          provider_version_id: null,
          deployed_url: null,
        })

        const simPush = await runCli(
          ['project', 'deploy', 'push', '--dir', appDir, '--env', 'sandbox', '--plan', cleanPlanId, '--simulate', '--json'],
          { cwd: root },
        )
        expect(simPush.exitCode).toBe(EXIT_CODES.OK)
        expect(JSON.parse(simPush.stdout).data).toMatchObject({
          simulated: true,
          release_id: null,
          version_id: null,
          provider_version_id: null,
          deployed_url: null,
        })

        // 3. --verify origin backfill (strip query/hash & reconcile release.deployed_url) AND DEPLOY_PARTIAL_ALL_WORKERS
        const backfilled = reconcileVerifiedDeployedUrl(
          undefined,
          {
            release_id: 'rel-sandbox-12345678',
            project_id: 'push-contract-app',
            env: 'sandbox',
            commit_sha: '1234567',
            artifact_digest: 'a'.repeat(64),
            provider_version_id: '12345678-1234-4123-8123-123456789abc',
            build_proof_digest: 'a'.repeat(64),
            deployed_at: '2026-01-01T00:00:00.000Z',
          },
          {
            latest_release: null,
            homepage_check: { url: 'https://verify-backfill.example.com/status?utm_source=qa#section' },
          },
        )
        expect(backfilled.deployed_url).toBe('https://verify-backfill.example.com')
        expect(backfilled.release.deployed_url).toBe('https://verify-backfill.example.com')

        process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
        const verifyPushRes = await runCli(
          [
            'project', 'deploy',
            'push',
            '--dir',
            appDir,
            '--env',
            'sandbox',
            '--plan',
            cleanPlanId,
            '--site-url',
            mockOrigin,
            '--verify',
            '--json',
          ],
          { cwd: root },
        )
        expect(verifyPushRes.exitCode).toBe(EXIT_CODES.OK)
        const verifyPushData = JSON.parse(verifyPushRes.stdout).data as {
          release_id: string
          version_id: string
          provider_version_id: string
          deployed_url: string
          release: { deployed_url?: string }
        }
        expect(verifyPushData.release_id).toMatch(/^rel-sandbox-/)
        expect(verifyPushData.version_id).toBe('12345678-1234-4123-8123-123456789abc')
        expect(verifyPushData.provider_version_id).toBe('12345678-1234-4123-8123-123456789abc')
        expect(verifyPushData.deployed_url).toBe(mockOrigin)
        expect(verifyPushData.release.deployed_url).toBe(mockOrigin)

        // Now add a secondary worker config and verify DEPLOY_PARTIAL_ALL_WORKERS includes primary version/url + release_id: null
        writeFileSync(
          join(appDir, 'wrangler.web.jsonc'),
          JSON.stringify({ name: 'push-contract-web', env: { sandbox: { name: 'push-contract-web-sbx' } } }, null, 2),
          'utf8',
        )
        execSync('git add -A && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m add-secondary', {
          cwd: appDir,
          stdio: 'ignore',
        })
        const partialPlanRes = await runCli(['project', 'deploy', 'plan', '--dir', appDir, '--env', 'sandbox', '--json'], { cwd: root })
        const partialPlanId = (JSON.parse(partialPlanRes.stdout).data as { plan_id: string }).plan_id

        const partialPushRes = await runCli(
          [
            'project', 'deploy',
            'push',
            '--dir',
            appDir,
            '--env',
            'sandbox',
            '--plan',
            partialPlanId,
            '--all-workers',
            '--site-url',
            mockOrigin,
            '--json',
          ],
          { cwd: root },
        )
        expect(partialPushRes.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
        const partialEnv = JSON.parse(partialPushRes.stdout) as {
          error: { code: string }
          data: {
            release_id: null
            version_id: string
            provider_version_id: string
            deployed_url: string
          }
        }
        expect(partialEnv.error.code).toBe('DEPLOY_PARTIAL_ALL_WORKERS')
        expect(partialEnv.data.release_id).toBeNull()
        expect(partialEnv.data.version_id).toBe('12345678-1234-4123-8123-123456789abc')
        expect(partialEnv.data.provider_version_id).toBe('12345678-1234-4123-8123-123456789abc')
        expect(partialEnv.data.deployed_url).toBe(mockOrigin)
      } finally {
        await new Promise<void>((r) => srv.close(() => r()))
        if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
        else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
        if (prevAisaasHome === undefined) delete process.env.AISAAS_HOME_DIR
        else process.env.AISAAS_HOME_DIR = prevAisaasHome
        if (prevAisaasConfig === undefined) delete process.env.AISAAS_CONFIG_DIR
        else process.env.AISAAS_CONFIG_DIR = prevAisaasConfig
      }
    }, 25_000)
  })

  describe('5. credits-governance.ts multi-worker & qa.ts walkthrough sandbox inference + exemptions', () => {
    it('auditCreditsCronMaintenance ignores static/frontend sibling workers without crons and only audits primary when no config has crons', () => {
      const dir = makeTempDir('aisaas-multiworker-credits-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(
        join(dir, 'server', 'index.ts'),
        `import { createCreditsLedger } from '@aisaaskit/kit/credits'
export async function scheduled(_e: unknown, env: { DB: any }) {
  await createCreditsLedger(env.DB).runMaintenance()
}
export default { fetch() {}, scheduled }
`,
        'utf8',
      )

      // 1. Primary worker has full crons; sibling web worker has named envs with zero crons -> NO false positives!
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify({
          name: 'api-worker',
          triggers: { crons: ['0 * * * *'] },
          env: {
            sandbox: { name: 'api-sbx', triggers: { crons: ['0 * * * *'] } },
            production: { name: 'api-prod', triggers: { crons: ['0 * * * *'] } },
          },
        }),
        'utf8',
      )
      writeFileSync(
        join(dir, 'wrangler.web.jsonc'),
        JSON.stringify({
          name: 'static-web',
          env: {
            sandbox: { name: 'static-web-sbx' },
            production: { name: 'static-web-prod' },
          },
        }),
        'utf8',
      )

      const okAudit = auditCreditsCronMaintenance(dir)
      expect(okAudit.passed).toBe(true)
      expect(okAudit.missing_named_env_crons).toEqual([])
      expect(okAudit.warnings).toEqual([])

      // 2. When NO config declares crons at all -> only report missing_named_env_crons on primary config
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify({
          name: 'api-worker',
          env: {
            sandbox: { name: 'api-sbx' },
            production: { name: 'api-prod' },
          },
        }),
        'utf8',
      )
      const noneAudit = auditCreditsCronMaintenance(dir)
      expect(noneAudit.passed).toBe(false)
      expect(noneAudit.missing_named_env_crons).toEqual([
        { file: 'wrangler.jsonc', env: 'sandbox' },
        { file: 'wrangler.jsonc', env: 'production' },
      ])
    })

    it('applyPrivateAppRouteSmokeExemptions exempts failing smoke.noindex checks when not explicitly forbidden or required', () => {
      const html = `<!doctype html><html><head><title>Account</title><meta name="robots" content="noindex, nofollow" /><link rel="canonical" href="https://example.com/account" /></head><body><h1>Account</h1><p>Sign in to manage account.</p></body></html>`
      const strictReport = auditHtmlDocument(html, {
        url: 'https://example.com/account',
        statusCode: 200,
        allowNoindex: false,
        requireNoindex: false,
      })
      expect(strictReport.checks.find((c) => c.id === 'smoke.noindex')?.passed).toBe(false)

      // Without explicitAllowNoindex=false and without requireNoindex, exemption converts smoke.noindex to pass
      const exempted = applyPrivateAppRouteSmokeExemptions(strictReport, 'https://example.com/account')
      expect(exempted.checks.find((c) => c.id === 'smoke.noindex')?.passed).toBe(true)
      expect(exempted.passed).toBe(true)

      // When explicitAllowNoindex === false, smoke.noindex stays failed
      const notExempted = applyPrivateAppRouteSmokeExemptions(strictReport, 'https://example.com/account', {
        explicitAllowNoindex: false,
      })
      expect(notExempted.checks.find((c) => c.id === 'smoke.noindex')?.passed).toBe(false)
    })

    it('qa walkthrough live-smoke infers sandbox target env from sandbox URL when --env is omitted (both --paths and single-URL modes)', async () => {
      const publicBody = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
      let serveNoindex = false

      const root = makeTempDir('aisaas-walk-sandbox-')
      const appDir = join(root, 'walk-sandbox-app')
      const initRes = await runCli(
        ['project', 'init', 'Walk Sandbox App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const origFetch = globalThis.fetch
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (u.startsWith('https://walk-demo-sandbox.workers.dev')) {
          const parsed = new URL(u)
          if (parsed.pathname === '/favicon.svg') {
            return new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
              status: 200,
              headers: { 'content-type': 'image/svg+xml' },
            })
          }
          if (parsed.pathname === '/robots.txt') {
            return new Response('User-agent: *\nDisallow: /\n', {
              status: 200,
              headers: { 'content-type': 'text/plain; charset=utf-8' },
            })
          }
          if (parsed.pathname === '/llms.txt') {
            return new Response('# Walk Sandbox\n', {
              status: 200,
              headers: { 'content-type': 'text/plain; charset=utf-8' },
            })
          }
          if (parsed.pathname === '/sitemap.xml') {
            return new Response('<?xml version="1.0"?><urlset></urlset>', {
              status: 200,
              headers: { 'content-type': 'application/xml; charset=utf-8' },
            })
          }
          return new Response(
            `<!doctype html><html><head><title>Walk Sandbox</title>${
              serveNoindex ? '<meta name="robots" content="noindex, nofollow" />' : ''
            }<link rel="canonical" href="https://walk-demo-sandbox.workers.dev${parsed.pathname}" /><link rel="icon" href="/favicon.svg" /></head><body><h1>Walk Sandbox</h1><p>${publicBody}</p></body></html>`,
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
          )
        }
        return origFetch(input)
      }) as typeof fetch

      try {
        // 1. --paths mode without --env: sandbox URL missing noindex MUST FAIL live-smoke
        serveNoindex = false
        const failPathsRes = await runCli([
          'project', 'qa',
          'walkthrough',
          '--dir',
          appDir,
          '--url',
          'https://walk-demo-sandbox.workers.dev',
          '--paths',
          '/',
          '--json',
        ])
        expect(failPathsRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const failPathsJourneys = JSON.parse(failPathsRes.stdout).data.journeys as Array<{ id: string; status: string; detail: string }>
        const liveFail = failPathsJourneys.find((j) => j.id === 'live-smoke')
        expect(liveFail?.status).toBe('failed')
        expect(liveFail?.detail).toMatch(/noindex/i)

        // 2. Single-URL mode (no --paths) without --env: sandbox URL missing noindex MUST FAIL live-smoke
        const failSingleRes = await runCli([
          'project', 'qa',
          'walkthrough',
          '--dir',
          appDir,
          '--url',
          'https://walk-demo-sandbox.workers.dev',
          '--json',
        ])
        expect(failSingleRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const failSingleJourneys = JSON.parse(failSingleRes.stdout).data.journeys as Array<{ id: string; status: string; detail: string }>
        expect(failSingleJourneys.find((j) => j.id === 'live-smoke')?.status).toBe('failed')
        expect(failSingleJourneys.find((j) => j.id === 'live-smoke')?.detail).toMatch(/noindex/i)

        // 3. With noindex present, walkthrough without --env PASSES live-smoke
        serveNoindex = true
        const passRes = await runCli([
          'project', 'qa',
          'walkthrough',
          '--dir',
          appDir,
          '--url',
          'https://walk-demo-sandbox.workers.dev',
          '--paths',
          '/',
          '--json',
        ])
        expect(passRes.exitCode).toBe(EXIT_CODES.OK)
        const passJourneys = JSON.parse(passRes.stdout).data.journeys as Array<{ id: string; status: string }>
        expect(passJourneys.find((j) => j.id === 'live-smoke')?.status).toBe('passed')
      } finally {
        globalThis.fetch = origFetch
      }
    })
  })

  describe('6. Skill docs clarifications', () => {
    it('aisaaskit-seo-geo/SKILL.md clarifies two-step OpenSEO init + run flow within byte cap and deploy-and-sdk-gates.md cites wrangler.named_env_crons', () => {
      const seoSkill = readFileSync(resolve(REPO_ROOT, 'skills', 'aisaaskit-seo-geo', 'SKILL.md'), 'utf8')
      expect(Buffer.byteLength(seoSkill, 'utf8')).toBeLessThanOrEqual(6500)
      expect(seoSkill).toContain('growth openseo init')
      expect(seoSkill).toContain('--prompts')
      expect(seoSkill).toContain('growth openseo run')
      expect(seoSkill).toContain('--dry-run')
      expect(seoSkill).toContain('$0.09/mo')
      expect(seoSkill).toContain('~$0.07')

      const devGates = readFileSync(
        resolve(REPO_ROOT, 'skills', 'aisaaskit-dev', 'references', 'deploy-and-sdk-gates.md'),
        'utf8',
      )
      expect(devGates).toContain('wrangler.named_env_crons')
    })
  })
})
