import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { parseArgv } from '../core/argv.js'
import { CLI_VERSION } from '../core/constants.js'
import { okResult } from '../core/envelope.js'
import { formatHuman } from '../core/format.js'
import { runCli } from '../index.js'
import { syncQAEvents } from '../services/ops/events-sync.js'
import {
  auditCfWorkersEdgeCompatibility,
  auditDualLineVersionConsistency,
} from '../services/ops/meta.js'

const tempDirs: string[] = []
const originalHome = process.env.AISAAS_HOME_DIR
let cwd = ''

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(() => {
  process.env.AISAAS_HOME_DIR = makeTempDir('aisaas-ops-1227-home-')
  cwd = makeTempDir('aisaas-ops-1227-cwd-')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  if (originalHome === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = originalHome
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('ops audit fixes 1227', () => {
  // ==========================================================================
  // 1. ops cron
  // ==========================================================================
  describe('1. ops cron source filter, run cost/timeout, and table flattening', () => {
    it('matches console_worker/console*, host/host:*, site:*, and flattens multiline JSON summaries', async () => {
      const multilineJson = JSON.stringify(
        {
          job: 'host_daily_patrol',
          checked_sites: 7,
          notes: 'line1\nline2\r\nline3 '.repeat(8),
        },
        null,
        2,
      )
      const jobs = [
        {
          job_name: 'worker-rollup',
          source: 'console_worker',
          enabled: true,
          last_status: 'ok',
          last_summary: 'Console worker ok',
        },
        {
          job_name: 'host-daily-patrol',
          source: 'host:runner-01',
          enabled: true,
          last_status: 'ok',
          last_summary: multilineJson,
        },
        {
          job_name: 'site-sitemap-ping',
          source: 'site:anglecue',
          enabled: true,
          last_status: 'ok',
          last_summary: 'Pinged sitemap',
        },
      ]
      const runs = [
        {
          run_id: 'r1',
          job_name: 'worker-rollup',
          source: 'console_worker',
          status: 'ok',
          summary: 'ok',
        },
        {
          run_id: 'r2',
          job_name: 'host-daily-patrol',
          source: 'host:runner-01',
          status: 'failed',
          error_message: 'Error line 1\nError line 2\r\n' + 'x'.repeat(120),
        },
        {
          run_id: 'r3',
          job_name: 'site-sitemap-ping',
          source: 'site:anglecue',
          status: 'ok',
          summary: 'site run',
        },
      ]

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => jsonResponse({ ok: true, jobs, recent_runs: runs })),
      )
      const auth = ['--url', 'https://console.aisaaskit.app', '--token', 'tok-cron']

      const consoleRes = await runCli(['ops', 'cron', 'list', '--source', 'console', ...auth, '--json'], { cwd })
      expect(consoleRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(consoleRes.stdout).data.jobs.map((j: { job_name: string }) => j.job_name)).toEqual([
        'worker-rollup',
      ])

      const hostRes = await runCli(['ops', 'cron', 'list', '--source', 'host', ...auth, '--json'], { cwd })
      expect(hostRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(hostRes.stdout).data.jobs.map((j: { job_name: string }) => j.job_name)).toEqual([
        'host-daily-patrol',
      ])

      const siteRes = await runCli(['ops', 'cron', 'list', '--source', 'site', ...auth, '--json'], { cwd })
      expect(siteRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(siteRes.stdout).data.jobs.map((j: { job_name: string }) => j.job_name)).toEqual([
        'site-sitemap-ping',
      ])

      const humanRes = await runCli(['ops', 'cron', 'list', '--history', ...auth], { cwd })
      expect(humanRes.exitCode).toBe(EXIT_CODES.OK)
      const jobLine = humanRes.stdout.split('\n').find((l) => l.includes('host-daily-patrol'))
      expect(jobLine).toBeTruthy()
      expect(jobLine).toContain('...')
      expect(humanRes.stdout).not.toContain('  "checked_sites": 7,')

      // ops cron run declares mayIncurCost=true and default 180s timeout with --timeout override
      const schemaRes = await runCli(['schema', 'ops.cron.run', '--json'], { cwd })
      expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
      const cmdSpec = JSON.parse(schemaRes.stdout).data.command
      expect(cmdSpec.mayIncurCost).toBe(true)
      expect(cmdSpec.inputSchema.properties.timeout.default).toBe(180)

      const dryDefault = await runCli(['ops', 'cron', 'run', 'worker-rollup', '--dry-run', '--json'], { cwd })
      expect(dryDefault.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(dryDefault.stdout).data.timeout_seconds).toBe(180)

      const dryOverride = await runCli(
        ['ops', 'cron', 'run', 'worker-rollup', '--timeout', '240', '--dry-run', '--json'],
        { cwd },
      )
      expect(dryOverride.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(dryOverride.stdout).data.timeout_seconds).toBe(240)
    })
  })

  // ==========================================================================
  // 2. ops ticket / memory / loops
  // ==========================================================================
  describe('2. ops ticket, memory, and loops fixes', () => {
    it('prevents cross-origin token bleed on --url override and forwards --workspace', async () => {
      const configDir = join(process.env.AISAAS_HOME_DIR!, '.config', 'aisaas')
      mkdirSync(configDir, { recursive: true })
      writeFileSync(
        join(configDir, 'config.json'),
        JSON.stringify({
          schema_version: 1,
          active_context: 'prod',
          contexts: {
            prod: {
              name: 'prod',
              dashboard_url: 'https://console.aisaaskit.app',
              token: 'secret-prod-token',
              default_env: 'production',
            },
          },
        }),
      )

      const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
        jsonResponse({ tickets: [] }),
      )
      vi.stubGlobal('fetch', fetchMock)

      // Passing a different --url without --token must NOT leak secret-prod-token
      const bleedRes = await runCli(
        ['ops', 'ticket', 'list', '--env', 'production', '--url', 'https://other.example.com', '--json'],
        { cwd },
      )
      expect(bleedRes.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(fetchMock).not.toHaveBeenCalled()

      // Same-origin call forwards explicit --workspace as X-Workspace-Id
      const okRes = await runCli(
        [
          'ops',
          'ticket',
          'list',
          '--env',
          'production',
          '--workspace',
          'ws_custom_99',
          '--limit',
          '15',
          '--offset',
          '5',
          '--priority',
          'P1',
          '--assignee',
          'coder-01',
          '--json',
        ],
        { cwd },
      )
      expect(okRes.exitCode).toBe(EXIT_CODES.OK)
      const [reqUrl, reqInit] = fetchMock.mock.calls[0] as [string, RequestInit]
      expect(reqUrl).toContain('limit=15')
      expect(reqUrl).toContain('offset=5')
      expect(reqUrl).toContain('priority=P1')
      expect(reqUrl).toContain('assignee=coder-01')
      expect((reqInit.headers as Record<string, string>)['X-Workspace-Id']).toBe('ws_custom_99')
    })

    it('supports custom categories, outreach/wiki_curate, _platform default for cross-project types, fencing-token, and rejects remote --status open', async () => {
      const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          const method = init?.method ?? 'GET'
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
          calls.push({ method, url, body })
          if (method === 'POST' && url.endsWith('/v1/control/tickets')) {
            return jsonResponse({ ticket_id: 'TK-200', ...body })
          }
          if (method === 'POST' && url.endsWith('/v1/control/action-center/act-999/dismiss')) {
            return jsonResponse({ ok: true, item_id: 'act-999', status: 'dismissed' })
          }
          if (method === 'PATCH' && url.includes('/v1/control/tickets/TK-200')) {
            return jsonResponse({ ok: true, ticket_id: 'TK-200', ...body })
          }
          if (method === 'POST' && url.endsWith('/v1/control/tickets/TK-200/comments')) {
            return jsonResponse({ ok: true, comment_id: 'cmt-1' })
          }
          if (method === 'PATCH' && url.endsWith('/v1/control/memories/mem-1')) {
            return jsonResponse({ ok: true, memory_id: 'mem-1', status: 'deprecated' })
          }
          return jsonResponse({ error: 'not_found' }, 404)
        }),
      )
      const auth = ['--url', 'https://console.aisaaskit.app', '--token', 'tok-tk']

      // Reject remote --status open before network call
      const openStatusRes = await runCli(
        ['ops', 'ticket', 'list', '--env', 'production', '--status', 'open', ...auth, '--json'],
        { cwd },
      )
      expect(openStatusRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(openStatusRes.stdout).error.code).toBe('INVALID_TICKET_STATUS')
      expect(calls).toHaveLength(0)

      // Cross-project types (wiki_curate, outreach) default project to _platform when --project omitted
      const wikiCreate = await runCli(
        [
          'ops',
          'ticket',
          'create',
          '--env',
          'production',
          '--type',
          'wiki_curate',
          '--title',
          'Curate weekly wiki insights',
          ...auth,
          '--json',
        ],
        { cwd },
      )
      expect(wikiCreate.exitCode).toBe(EXIT_CODES.OK)
      expect(calls[0]?.body?.project_id).toBe('_platform')
      expect(calls[0]?.body?.type).toBe('wiki_curate')

      // Custom workspace category allowed
      const customCreate = await runCli(
        [
          'ops',
          'ticket',
          'create',
          '--env',
          'production',
          '--project',
          'demo',
          '--type',
          'custom_billing_audit',
          '--title',
          'Audit custom category',
          ...auth,
          '--json',
        ],
        { cwd },
      )
      expect(customCreate.exitCode).toBe(EXIT_CODES.OK)
      expect(calls[1]?.body?.type).toBe('custom_billing_audit')

      // Fencing token forwarded on update, comment, close, reopen (no UNKNOWN_FLAG)
      const updRes = await runCli(
        [
          'ops',
          'ticket',
          'update',
          'TK-200',
          '--env',
          'production',
          '--status',
          'in_progress',
          '--fencing-token',
          '11',
          ...auth,
          '--json',
        ],
        { cwd },
      )
      expect(updRes.exitCode).toBe(EXIT_CODES.OK)
      expect(calls[2]?.body?.fencing_token).toBe(11)

      const cmtRes = await runCli(
        [
          'ops',
          'ticket',
          'comment',
          'TK-200',
          '--env',
          'production',
          '--body',
          'Progress update',
          '--fencing-token',
          '12',
          ...auth,
          '--json',
        ],
        { cwd },
      )
      expect(cmtRes.exitCode).toBe(EXIT_CODES.OK)
      expect(calls[3]?.body?.fencing_token).toBe(12)

      const closeRes = await runCli(
        [
          'ops',
          'ticket',
          'close',
          'TK-200',
          '--env',
          'production',
          '--reason',
          'fixed',
          '--fencing-token',
          '13',
          ...auth,
          '--json',
        ],
        { cwd },
      )
      expect(closeRes.exitCode).toBe(EXIT_CODES.OK)
      expect(calls[4]?.body?.fencing_token).toBe(13)

      const reopenRes = await runCli(
        [
          'ops',
          'ticket',
          'reopen',
          'TK-200',
          '--env',
          'production',
          '--reason',
          'Regression',
          '--fencing-token',
          '14',
          ...auth,
          '--json',
        ],
        { cwd },
      )
      expect(reopenRes.exitCode).toBe(EXIT_CODES.OK)
      expect(calls[5]?.body?.fencing_token).toBe(14)

      // Action-center close hits /action-center/:itemId/dismiss directly (1 call, no 404首跳)
      const beforeAct = calls.length
      const actClose = await runCli(
        ['ops', 'ticket', 'close', 'act-999', '--env', 'production', '--reason', 'dismissed', ...auth, '--json'],
        { cwd },
      )
      expect(actClose.exitCode).toBe(EXIT_CODES.OK)
      expect(calls.length - beforeAct).toBe(1)
      expect(calls[beforeAct]?.url).toBe('https://console.aisaaskit.app/v1/control/action-center/act-999/dismiss')

      // memory deprecate uses PATCH directly (no dead POST /deprecate fallback)
      const beforeMem = calls.length
      const memRes = await runCli(
        ['ops', 'memory', 'deprecate', 'mem-1', '--env', 'production', ...auth, '--json'],
        { cwd },
      )
      expect(memRes.exitCode).toBe(EXIT_CODES.OK)
      expect(calls.length - beforeMem).toBe(1)
      expect(calls[beforeMem]?.method).toBe('PATCH')
    })

    it('supports offline fallback for ops ticket list/show, local reopen, duplicate --id rejection, and local update thread append', async () => {
      // Create local ticket
      const created = await runCli(
        [
          'ops',
          'ticket',
          'create',
          '--env',
          'local',
          '--dir',
          cwd,
          '--id',
          'TK-LOC-1',
          '--title',
          'Local bug',
          '--json',
        ],
        { cwd },
      )
      expect(created.exitCode).toBe(EXIT_CODES.OK)

      // Duplicate --id refuses silent overwrite
      const dup = await runCli(
        [
          'ops',
          'ticket',
          'create',
          '--env',
          'local',
          '--dir',
          cwd,
          '--id',
          'TK-LOC-1',
          '--title',
          'Overwrite attempt',
          '--json',
        ],
        { cwd },
      )
      expect(dup.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
      expect(JSON.parse(dup.stdout).error.code).toBe('TICKET_ALREADY_EXISTS')

      // Logged-out without --env degrades to local state for list and show
      const listNoEnv = await runCli(['ops', 'ticket', 'list', '--dir', cwd, '--json'], { cwd })
      expect(listNoEnv.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(listNoEnv.stdout).data.source).toBe('local_state')
      expect(JSON.parse(listNoEnv.stdout).data.count).toBe(1)

      const showNoEnv = await runCli(['ops', 'ticket', 'show', 'TK-LOC-1', '--dir', cwd, '--json'], { cwd })
      expect(showNoEnv.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(showNoEnv.stdout).data.ticket.ticket_id).toBe('TK-LOC-1')

      // Local update with --note/--reason appends thread and increments thread_seq
      const updLocal = await runCli(
        [
          'ops',
          'ticket',
          'update',
          'TK-LOC-1',
          '--env',
          'local',
          '--dir',
          cwd,
          '--status',
          'in_progress',
          '--reason',
          'triaged',
          '--note',
          'Started debugging',
          '--json',
        ],
        { cwd },
      )
      expect(updLocal.exitCode).toBe(EXIT_CODES.OK)
      const updData = JSON.parse(updLocal.stdout).data
      expect(updData.thread_seq).toBe(1)
      expect(updData.threads).toHaveLength(1)
      expect(updData.threads[0].body).toContain('Started debugging')

      // Local reopen transitions to reopened and increments thread_seq
      const reopenLocal = await runCli(
        [
          'ops',
          'ticket',
          'reopen',
          'TK-LOC-1',
          '--env',
          'local',
          '--dir',
          cwd,
          '--reason',
          'Reproduced again',
          '--json',
        ],
        { cwd },
      )
      expect(reopenLocal.exitCode).toBe(EXIT_CODES.OK)
      const reopenData = JSON.parse(reopenLocal.stdout).data
      expect(reopenData.status).toBe('reopened')
      expect(reopenData.thread_seq).toBe(2)
      expect(reopenData.threads).toHaveLength(2)
    })

    it('passes outcome=failed for ops loops --failures and aligns failure_summary.total_failures with returned slice', async () => {
      const seenUrls: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request) => {
          seenUrls.push(String(input))
          return jsonResponse({
            entries: [
              { log_id: '1', loop_id: 'L1_qa', outcome: 'failed', failure_code: 'ERR_A' },
              { log_id: '2', loop_id: 'L1_qa', outcome: 'failed', failure_code: 'ERR_A' },
              { log_id: '3', loop_id: 'L1_qa', outcome: 'failed', failure_code: 'ERR_B' },
            ],
          })
        }),
      )

      const res = await runCli(
        [
          'ops',
          'loops',
          '--env',
          'production',
          '--failures',
          '--limit',
          '2',
          '--url',
          'https://console.aisaaskit.app',
          '--token',
          'tok-loops',
          '--json',
        ],
        { cwd },
      )
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      expect(seenUrls[0]).toContain('outcome=failed')
      const data = JSON.parse(res.stdout).data
      expect(data.count).toBe(2)
      expect(data.failure_summary.total_failures).toBe(2)
      expect(data.failure_summary.matched_failures).toBe(3)
      expect(data.failure_summary.returned_count).toBe(2)
    })
  })

  // ==========================================================================
  // 3. ops cluster
  // ==========================================================================
  describe('3. ops cluster env forwarding, partial PATCH, canceled status, force & clarification', () => {
    it('supports ?env on status (unless --all-envs), PATCH-first category set, partial register, --force dispatch, canceled complete, and intake --clarification', async () => {
      const seen: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          const method = init?.method ?? 'GET'
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
          seen.push({ method, url, body })
          if (method === 'GET' && url.includes('/v1/control/cluster/overview')) {
            return jsonResponse({ kpis: { online_agents: 1 }, agents: [], categories: [] })
          }
          if (method === 'PATCH' && url.endsWith('/v1/control/cluster/categories/bug')) {
            return jsonResponse({ ok: true, category_key: 'bug', skill_id: body?.skill_id })
          }
          if (method === 'POST' && url.endsWith('/v1/control/cluster/agents/register')) {
            return jsonResponse({ ok: true, agent_id: body?.agent_id, status: 'online' })
          }
          if (method === 'POST' && url.endsWith('/v1/control/cluster/dispatch')) {
            return jsonResponse({ ok: true, ticket_id: body?.ticket_id, agent_id: 'coder-1' })
          }
          if (method === 'PATCH' && url.endsWith('/v1/control/cluster/dispatches/dsp_77')) {
            return jsonResponse({ ok: true, dispatch: { dispatch_id: 'dsp_77', status: body?.status } })
          }
          if (method === 'POST' && url.endsWith('/v1/control/cluster/intake')) {
            return jsonResponse({
              ok: true,
              action: 'dispatch',
              ticket_id: 'TK-88',
              dispatch_blocked_reason: 'breaker_tripped',
              breaker: { project_id: 'demo', tripped: true },
            })
          }
          return jsonResponse({ error: 'not_found' }, 404)
        }),
      )
      const auth = ['--url', 'https://console.aisaaskit.app', '--token', 'tok-cl']

      // status with --env sandbox vs --all-envs
      await runCli(['ops', 'cluster', 'status', '--env', 'sandbox', ...auth, '--json'], { cwd })
      expect(seen[0]?.url).toContain('/v1/control/cluster/overview?env=sandbox')

      await runCli(['ops', 'cluster', 'status', '--all-envs', ...auth, '--json'], { cwd })
      expect(seen[1]?.url).toBe('https://console.aisaaskit.app/v1/control/cluster/overview')

      // category set uses PATCH with ONLY explicitly provided fields (no default label overwrite)
      const catPatch = await runCli(
        ['ops', 'cluster', 'category', 'set', 'bug', '--skill', 'aisaaskit-loop-qa', ...auth, '--json'],
        { cwd },
      )
      expect(catPatch.exitCode).toBe(EXIT_CODES.OK)
      expect(seen[2]?.method).toBe('PATCH')
      expect(seen[2]?.body).toEqual({ skill_id: 'aisaaskit-loop-qa' })
      expect(seen[2]?.body).not.toHaveProperty('label')

      // register omits unspecified optional fields so existing categories/skills/status aren't clobbered
      const regRes = await runCli(
        [
          'ops',
          'cluster',
          'register',
          '--agent-id',
          'coder-02',
          '--role',
          'coder',
          '--model',
          'gemini-carbon-high',
          ...auth,
          '--json',
        ],
        { cwd },
      )
      expect(regRes.exitCode).toBe(EXIT_CODES.OK)
      expect(seen[3]?.body).not.toHaveProperty('categories')
      expect(seen[3]?.body).not.toHaveProperty('skills')
      expect(seen[3]?.body).not.toHaveProperty('max_concurrency')
      expect(seen[3]?.body).not.toHaveProperty('priority')
      expect(seen[3]?.body).not.toHaveProperty('status')

      // dispatch forwards env and --force
      const dispRes = await runCli(
        ['ops', 'cluster', 'dispatch', 'TK-77', '--env', 'sandbox', '--force', ...auth, '--json'],
        { cwd },
      )
      expect(dispRes.exitCode).toBe(EXIT_CODES.OK)
      expect(seen[4]?.body).toEqual({ env: 'sandbox', ticket_id: 'TK-77', force: true })

      // dispatch complete accepts --status canceled
      const cancelRes = await runCli(
        ['ops', 'cluster', 'dispatch', 'complete', 'dsp_77', '--status', 'canceled', ...auth, '--json'],
        { cwd },
      )
      expect(cancelRes.exitCode).toBe(EXIT_CODES.OK)
      expect(seen[5]?.body).toEqual({ status: 'canceled' })

      // intake forwards --clarification and preserves dispatch_blocked_reason/breaker
      const intakeRes = await runCli(
        [
          'ops',
          'cluster',
          'intake',
          'Fix checkout button',
          '--clarification',
          'Target demo production',
          ...auth,
          '--json',
        ],
        { cwd },
      )
      expect(intakeRes.exitCode).toBe(EXIT_CODES.OK)
      expect(seen[6]?.body?.clarification).toBe('Target demo production')
      const intakeData = JSON.parse(intakeRes.stdout).data
      expect(intakeData.dispatch_blocked_reason).toBe('breaker_tripped')
      expect(intakeData.breaker).toEqual({ project_id: 'demo', tripped: true })
    })
  })

  // ==========================================================================
  // 4. ops lock
  // ==========================================================================
  describe('4. ops lock list env/fleet-wide and ops lock release', () => {
    it('passes env query, does not auto-inject --project in a linked repo, and supports ops lock release', async () => {
      mkdirSync(join(cwd, '.aisaas'), { recursive: true })
      writeFileSync(join(cwd, '.aisaas', 'profile.yaml'), 'project_id: linked-site\n', 'utf8')

      const seen: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          const method = init?.method ?? 'GET'
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
          seen.push({ method, url, body })
          if (method === 'GET' && url.includes('/v1/control/locks')) {
            return jsonResponse({ ok: true, locks: [] })
          }
          if (method === 'POST' && url.endsWith('/v1/control/locks/release')) {
            return jsonResponse({
              ok: true,
              released: true,
              lock_key: body?.lock_key,
              fencing_token: body?.fencing_token ?? 7,
              released_at: '2026-12-27T12:00:00Z',
            })
          }
          return jsonResponse({ error: 'not_found' }, 404)
        }),
      )
      const auth = ['--url', 'https://console.aisaaskit.app', '--token', 'tok-lock']

      const listRes = await runCli(['ops', 'lock', 'list', '--env', 'sandbox', ...auth, '--json'], { cwd })
      expect(listRes.exitCode).toBe(EXIT_CODES.OK)
      expect(seen[0]?.url).toContain('env=sandbox')
      expect(seen[0]?.url).not.toContain('project_id=linked-site')

      const relBlocked = await runCli(
        [
          'ops',
          'lock',
          'release',
          'deploy:linked-site:production',
          '--fencing-token',
          '7',
          '--force',
          '--reason',
          'Stuck runner',
          '--env',
          'production',
          ...auth,
          '--json',
        ],
        { cwd },
      )
      expect(relBlocked.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(JSON.parse(relBlocked.stdout).error?.code).toBe('CONFIRMATION_REQUIRED')

      const relRes = await runCli(
        [
          'ops',
          'lock',
          'release',
          'deploy:linked-site:production',
          '--fencing-token',
          '7',
          '--force',
          '--yes',
          '--reason',
          'Stuck runner',
          '--env',
          'production',
          ...auth,
          '--json',
        ],
        { cwd },
      )
      expect(relRes.exitCode).toBe(EXIT_CODES.OK)
      expect(seen[1]?.method).toBe('POST')
      expect(seen[1]?.url).toBe('https://console.aisaaskit.app/v1/control/locks/release')
      expect(seen[1]?.body).toMatchObject({
        lock_key: 'deploy:linked-site:production',
        resource_key: 'deploy:linked-site:production',
        fencing_token: 7,
        force: true,
        reason: 'Stuck runner',
        env: 'production',
      })
    })
  })

  // ==========================================================================
  // 5. ops meta
  // ==========================================================================
  describe('5. ops meta next & ops meta gate fixes', () => {
    it('ops meta next integrates /evolution/proposals, avoids false pagination at limit=50, extracts last_finished_at, and forwards workspace/console-env', async () => {
      const seenHeaders: Record<string, string | undefined>[] = []
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        seenHeaders.push({
          workspace: req.headers['x-workspace-id'] as string | undefined,
          auth: req.headers.authorization,
        })
        res.setHeader('content-type', 'application/json')
        if (url.pathname === '/v1/control/cluster/breakers') {
          res.end(JSON.stringify({ ok: true, breakers: [] }))
          return
        }
        if (url.pathname === '/v1/control/cron/jobs') {
          res.end(
            JSON.stringify({
              ok: true,
              jobs: [
                {
                  job_name: 'daily-seo',
                  last_status: 'ok',
                  last_started_at: '2026-12-27T01:00:00Z',
                  last_finished_at: '2026-12-27T01:02:30Z',
                },
              ],
            }),
          )
          return
        }
        if (url.pathname === '/v1/control/tickets') {
          // Exactly 50 items WITHOUT has_more / total must NOT be falsely flagged truncated
          const fifty = Array.from({ length: 50 }, (_, i) => ({
            ticket_id: `TK-${i + 1}`,
            project_id: 'alpha',
            title: `Item ${i + 1}`,
          }))
          res.end(JSON.stringify({ ok: true, tickets: fifty }))
          return
        }
        if (url.pathname === '/v1/control/locks') {
          res.end(JSON.stringify({ ok: true, locks: [] }))
          return
        }
        if (url.pathname === '/v1/control/evolution/proposals') {
          res.end(
            JSON.stringify({
              ok: true,
              proposals: [
                {
                  proposal_id: 'prop_01',
                  title: 'Refine retry prompt',
                  status: 'pending',
                  target_type: 'skill',
                },
              ],
            }),
          )
          return
        }
        res.statusCode = 404
        res.end('{}')
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const addr = server.address() as AddressInfo
      const baseUrl = `http://127.0.0.1:${addr.port}`

      try {
        const res = await runCli(
          [
            'ops',
            'meta',
            'next',
            '--env',
            'production',
            '--workspace',
            'ws_meta_1',
            '--url',
            baseUrl,
            '--token',
            'tok-meta',
            '--allow-insecure-http',
            '--json',
          ],
          { cwd },
        )
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const data = JSON.parse(res.stdout).data
        expect(data.signals.sources['tickets.in_review'].has_more).toBe(false)
        expect(data.signals.sources['tickets.in_review'].completeness).toBe('complete')
        expect(data.signals.sources['cron.jobs'].latest_item_at).toBe('2026-12-27T01:02:30Z')
        expect(data.signals.evolution_proposals).toMatchObject({
          available: true,
          total: 1,
          pending: 1,
        })
        expect(data.proposals.some((p: { id: string }) => p.id === 'pending_evolution_proposals')).toBe(true)
        expect(seenHeaders.every((h) => h.workspace === 'ws_meta_1')).toBe(true)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })

    it('ops meta gate refuses silent fallback outside monorepo, audits packages/contracts/src edge compat, and dynamically scans templates/packages/aisaas.lock', async () => {
      // 1. Outside monorepo without --dir -> fails fast (never silently green)
      const nonRepo = makeTempDir('aisaas-not-monorepo-')
      const noDirRes = await runCli(['ops', 'meta', 'gate', '--json'], { cwd: nonRepo })
      expect(noDirRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(noDirRes.stdout).error.code).toBe('INVALID_PLATFORM_REPO_ROOT')

      // 2. Edge compat audits packages/contracts/src
      const edgeRepo = makeTempDir('aisaas-edge-contracts-')
      mkdirSync(join(edgeRepo, 'packages', 'contracts', 'src'), { recursive: true })
      writeFileSync(
        join(edgeRepo, 'packages', 'contracts', 'src', 'bad.ts'),
        `export const x = () => fetch('https://example.com', { redirect: 'error' })\n`,
      )
      const edgeAudit = auditCfWorkersEdgeCompatibility(edgeRepo)
      expect(edgeAudit.applicable).toBe(true)
      expect(edgeAudit.ok).toBe(false)
      expect(edgeAudit.violations[0]?.file).toBe('packages/contracts/src/bad.ts')

      // 3. Version audit dynamically discovers extra templates/*, extra packages/*, and all sdk.* entries in aisaas.lock
      const verRepo = makeTempDir('aisaas-dyn-ver-')
      mkdirSync(join(verRepo, 'packages', 'cli', 'src', 'core'), { recursive: true })
      mkdirSync(join(verRepo, 'packages', 'contracts', 'src'), { recursive: true })
      writeFileSync(
        join(verRepo, 'packages', 'cli', 'src', 'core', 'constants.ts'),
        `export const CLI_VERSION = '0.9.0'\n`,
      )
      writeFileSync(
        join(verRepo, 'packages', 'contracts', 'src', 'version-policy.ts'),
        `export const DEFAULT_SDK_VERSION_POLICY = { packages: { '@aisaaskit/cli': { latest: '0.9.0', recommended: '0.9.0' }, '@aisaaskit/core': { latest: '0.9.0', recommended: '0.9.0' }, '@aisaaskit/kit': { latest: '0.9.0', recommended: '0.9.0' } } }\n`,
      )
      for (const rel of [
        'packages/core/package.json',
        'packages/contracts/package.json',
        'packages/kit/package.json',
        'packages/agent/package.json',
        'packages/game-sdk/package.json',
        'packages/extractors/package.json',
        'packages/cli/package.json',
        'packages/aisaaskit/package.json',
        'packages/create-aisaaskit/package.json',
        'services/sandbox-runner/package.json',
        'plugins/patrol/package.json',
      ]) {
        mkdirSync(join(verRepo, rel, '..'), { recursive: true })
        writeFileSync(join(verRepo, rel), JSON.stringify({ name: rel, version: '0.9.0' }))
      }
      // Add an extra dynamic package and an extra template with drifted lock sdk.agent
      mkdirSync(join(verRepo, 'packages', 'extra-sdk'), { recursive: true })
      writeFileSync(
        join(verRepo, 'packages', 'extra-sdk', 'package.json'),
        JSON.stringify({ name: '@aisaaskit/extra-sdk', version: '0.8.6' }),
      )
      mkdirSync(join(verRepo, 'templates', 'saas-starter'), { recursive: true })
      writeFileSync(
        join(verRepo, 'templates', 'saas-starter', 'aisaas.lock'),
        'cli_version: 0.9.0\nsdk:\n  core: 0.9.0\n  agent: 0.8.6\n',
      )
      const verAudit = auditDualLineVersionConsistency(verRepo)
      expect(verAudit.ok).toBe(false)
      expect(verAudit.mismatches.some((m) => m.includes('packages/extra-sdk/package.json'))).toBe(true)
      expect(verAudit.mismatches.some((m) => m.includes('templates/saas-starter/aisaas.lock: sdk.agent'))).toBe(
        true,
      )
    })
  })

  // ==========================================================================
  // 6. ops inbox, events-sync, argv, plugins, cliVersion, formatting
  // ==========================================================================
  describe('6. ops inbox, events-sync, core flags/plugins/context, and formatting', () => {
    it('ops inbox triage stays read-only without --apply (no ENV_DEFAULTED), deduplicates done tickets with exact ID boundaries, and skips invalid URLs', async () => {
      const emailsPath = join(cwd, 'emails.json')
      writeFileSync(
        emailsPath,
        JSON.stringify([
          {
            id: '1',
            from: 'customer@example.com',
            subject: 'Request for refund',
            body: 'Need a refund please',
          },
          {
            id: 'msg-done-1',
            from: 'sc-noreply@google.com',
            subject: 'Coverage issue not indexed',
            body: 'Blocked by robots.txt',
          },
        ]),
      )

      // Without --apply: execution.mode === 'read', remote_applied === false, NO ENV_DEFAULTED notice
      const readRes = await runCli(
        ['ops', 'inbox', 'triage', '--project', 'demo', '--source', 'file', '--file', emailsPath, '--json'],
        { cwd },
      )
      expect(readRes.exitCode).toBe(EXIT_CODES.OK)
      const readEnv = JSON.parse(readRes.stdout)
      expect(readEnv.execution).toEqual({ mode: 'read', remote_applied: false })
      expect(readEnv.notices.some((n: string) => n.includes('ENV_DEFAULTED'))).toBe(false)

      // With --apply: done ticket with msg-done-1 is skipped; short ID "1" is NOT falsely matched against "msg-10"
      const createdTickets: Array<Record<string, unknown>> = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          expect(init?.redirect).toBe('error')
          if ((init?.method ?? 'GET') === 'GET' && url.includes('/v1/control/tickets')) {
            return jsonResponse({
              tickets: [
                {
                  ticket_id: 'TK-old-done',
                  status: 'done',
                  title: 'Old closed SEO ticket',
                  description: 'Msg ID: msg-done-1',
                },
                {
                  ticket_id: 'TK-other',
                  status: 'ready',
                  title: 'Unrelated ticket',
                  description: 'Msg ID: msg-10 on 2026-12-19',
                },
              ],
            })
          }
          if (init?.method === 'POST' && url.endsWith('/v1/control/tickets')) {
            const body = JSON.parse(String(init.body)) as Record<string, unknown>
            createdTickets.push(body)
            return jsonResponse({ ticket_id: 'TK-created-1' })
          }
          return jsonResponse({ ok: true })
        }),
      )

      const applyRes = await runCli(
        [
          'ops',
          'inbox',
          'triage',
          '--project',
          'demo',
          '--source',
          'file',
          '--file',
          emailsPath,
          '--env',
          'production',
          '--apply',
          '--url',
          'https://console.aisaaskit.app',
          '--token',
          'tok-inbox',
          '--json',
        ],
        { cwd },
      )
      expect(applyRes.exitCode).toBe(EXIT_CODES.OK)
      const applyEnv = JSON.parse(applyRes.stdout)
      expect(applyEnv.execution).toEqual({ mode: 'apply', remote_applied: true })
      expect(applyEnv.data.applied.tickets_skipped_duplicate).toBe(1)
      expect(applyEnv.data.applied.tickets_created).toBe(1)
      expect(String(createdTickets[0]?.description)).toContain('Gmail/Msg ID: 1')
    })

    it('events-sync supports wrangler.toml, forwards X-Workspace-Id, and wraps missing funnels cleanly', async () => {
      // Missing funnels -> clean CliExecutionError INVALID_PROFILE
      const badDir = makeTempDir('aisaas-sync-bad-profile-')
      mkdirSync(join(badDir, '.aisaas'), { recursive: true })
      writeFileSync(join(badDir, '.aisaas', 'profile.yaml'), 'project_id: demo\n', 'utf8')
      await expect(
        syncQAEvents({
          dir: badDir,
          env: 'sandbox',
          dryRun: true,
          all: false,
        }),
      ).rejects.toMatchObject({
        code: 'INVALID_PROFILE',
        exitCode: EXIT_CODES.INVALID_ARGS,
      })

      // wrangler.toml + X-Workspace-Id
      const tomlDir = makeTempDir('aisaas-sync-toml-')
      mkdirSync(join(tomlDir, '.aisaas'), { recursive: true })
      writeFileSync(
        join(tomlDir, '.aisaas', 'profile.yaml'),
        'project_id: demo\nfunnels:\n  - id: core\n    events: [page_view, tool_generated]\n',
      )
      writeFileSync(
        join(tomlDir, 'wrangler.toml'),
        `
name = "demo"

[env.sandbox]
name = "demo-sandbox"

[env.sandbox.vars]
ENVIRONMENT = "sandbox"

[[env.sandbox.d1_databases]]
binding = "DB"
database_name = "demo-sandbox-db"
database_id = "aaaa1111-bbbb-4ccc-8ddd-eeee22223333"
`,
      )
      mkdirSync(join(tomlDir, 'node_modules', '.bin'), { recursive: true })
      writeFileSync(
        join(tomlDir, 'node_modules', '.bin', 'wrangler'),
        `#!/usr/bin/env node
console.log(JSON.stringify([{ success: true, results: [{ seq: 1, event_id: 'ev-toml-1', event_name: 'tool_generated', visitor_id: 'v1', path: '/try', occurred_at: '2026-12-27T00:00:00Z', is_internal: 1 }] }]))
`,
        { mode: 0o700 },
      )
      const seenWs: Array<string | null> = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input))
          seenWs.push(new Headers(init?.headers).get('x-workspace-id'))
          if (url.pathname === '/v1/control/projects') {
            return jsonResponse({ projects: [{ project_id: 'demo' }] })
          }
          if (url.pathname.endsWith('/events/batch')) {
            return jsonResponse({ accepted: ['ev-toml-1'], duplicates: [], rejected: [] })
          }
          if (url.pathname.endsWith('/funnel')) {
            return jsonResponse({ total_human_events: 0, excluded_qa_or_internal_events: 1 })
          }
          return jsonResponse({}, 404)
        }),
      )

      const synced = await syncQAEvents({
        dir: tomlDir,
        env: 'sandbox',
        remote: true,
        dryRun: false,
        all: false,
        dashboardUrl: 'http://127.0.0.1:9012',
        token: 'tok-sync',
        workspaceId: 'ws_sync_42',
      })
      expect(synced.accepted).toBe(1)
      expect(seenWs.length).toBeGreaterThan(0)
      expect(seenWs.every((w) => w === 'ws_sync_42')).toBe(true)
    })

    it('parses new boolean flags without swallowing positionals while preserving --summary string values', () => {
      const p1 = parseArgv([
        'ops',
        'patrol',
        'loops',
        '--ingest-sessions',
        '--verbose',
        '--create-tickets',
        'extra-pos',
      ])
      expect(p1.flags['ingest-sessions']).toBe(true)
      expect(p1.flags.verbose).toBe(true)
      expect(p1.flags['create-tickets']).toBe(true)
      expect(p1.positionals).toEqual(['ops', 'patrol', 'loops', 'extra-pos'])

      const p2 = parseArgv(['ops', 'ticket', 'handoff', 'TK-1', '--summary', 'Verified fix'])
      expect(p2.flags.summary).toBe('Verified fix')
    })

    it('passes cliVersion into plugin context, coerces repeated numeric flags, and enforces production confirmation on env=all', async () => {
      const pluginDir = makeTempDir('aisaas-plugin-1227-')
      writeFileSync(
        join(pluginDir, 'plugin.json'),
        JSON.stringify({
          plugin_id: 'test-ops-audit-plugin',
          version: '1.0.0',
          service: 'ops.audittest',
          cli_api: '^2.0.0',
          commands: 'commands.json',
          entry: 'entry.mjs',
          requires: [],
        }),
      )
      writeFileSync(
        join(pluginDir, 'commands.json'),
        JSON.stringify([
          {
            id: 'ops.audittest.run',
            path: ['ops', 'audittest', 'run'],
            summary: 'Test plugin command',
            inputSchema: {
              type: 'object',
              properties: {
                limit: { type: 'integer', minimum: 1 },
                env: { type: 'string', enum: ['sandbox', 'production', 'all'], default: 'sandbox' },
              },
            },
            outputSchema: { type: 'object', properties: {} },
            effects: { local: 'none', remote: 'write' },
            auth: 'none',
            risk: 'medium',
            permissions: [],
            confirmation: 'production',
            mayIncurCost: false,
            supports: { dryRun: true, async: false, resume: false },
            outputMode: 'json',
            useWhen: [],
            avoidWhen: [],
            examples: [],
          },
        ]),
      )
      writeFileSync(
        join(pluginDir, 'entry.mjs'),
        `export const handlers = {
  'ops.audittest.run': async (ctx) => ({
    cliVersion: ctx.cliVersion,
    limit: ctx.flags.limit,
    limitType: typeof ctx.flags.limit,
    env: ctx.flags.env ?? ctx.env,
  }),
}\n`,
      )

      // 1. Repeated numeric flag coerces last value to Number and passes cliVersion
      const okRes = await runCli(
        ['ops', 'audittest', 'run', '--env', 'sandbox', '--limit', '10', '--limit', '25', '--json'],
        { cwd, pluginDirs: [pluginDir] },
      )
      expect(okRes.exitCode).toBe(EXIT_CODES.OK)
      const okData = JSON.parse(okRes.stdout).data
      expect(okData.cliVersion).toBe(CLI_VERSION)
      expect(okData.limit).toBe(25)
      expect(okData.limitType).toBe('number')

      // 2. confirmation: 'production' blocks env=all without --yes
      const blockedAll = await runCli(
        ['ops', 'audittest', 'run', '--env', 'all', '--json'],
        { cwd, pluginDirs: [pluginDir] },
      )
      expect(blockedAll.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(JSON.parse(blockedAll.stdout).error.code).toBe('CONFIRMATION_REQUIRED')

      // 3. Passes with --yes
      const allowedAll = await runCli(
        ['ops', 'audittest', 'run', '--env', 'all', '--yes', '--json'],
        { cwd, pluginDirs: [pluginDir] },
      )
      expect(allowedAll.exitCode).toBe(EXIT_CODES.OK)
    })

    it('renders human-readable output for ops.cluster.*, ops.lock.*, ops.loops, ops.patrol.* and drops heartbeats from ops.patrol.agent help', async () => {
      const helpRes = await runCli(['--help', '--all'], { cwd })
      expect(helpRes.exitCode).toBe(EXIT_CODES.OK)
      expect(helpRes.stdout).not.toContain('Agent worker pool, locks & heartbeats')

      const clusterHuman = formatHuman(
        okResult('ops.cluster.status', {
          kpis: { online_agents: 1, active_dispatches: 1 },
          agents: [{ agent_id: 'coder-01', role: 'coder', status: 'online', model_profile: 'gemini-pro', runner_id: 'runner' }],
          categories: [],
          recent_dispatches: [{ ticket_id: 'TK-1', agent_id: 'coder-01', status: 'running', dispatch_id: 'dsp_1' }],
        }),
        { color: false },
      )
      expect(clusterHuman).toContain('AISaaS Agent Cluster')
      expect(clusterHuman).toContain('coder-01')

      const lockHuman = formatHuman(
        okResult('ops.lock.list', {
          env: 'production',
          total_locks: 1,
          active_locks: 1,
          locks: [{ lock_key: 'repo:demo', kind: 'write_scope', holder_id: 'runner-1', fencing_token: 3, expires_at: '2026-12-27T12:00:00Z' }],
        }),
        { color: false },
      )
      expect(lockHuman).toContain('AISaaS Cloud Locks')
      expect(lockHuman).toContain('repo:demo')

      const loopsHuman = formatHuman(
        okResult('ops.loops', {
          env: 'production',
          count: 1,
          failure_summary: { total_failures: 1, by_failure_code: [{ code: 'ERR_TIMEOUT', count: 1 }] },
          entries: [{ loop_id: 'L1_saas_qa_repair', project_id: 'demo', outcome: 'failed', failure_code: 'ERR_TIMEOUT', summary: 'Timed out' }],
        }),
        { color: false },
      )
      expect(loopsHuman).toContain('AISaaS LoopLogs')
      expect(loopsHuman).toContain('ERR_TIMEOUT=1')

      const patrolHuman = formatHuman(
        okResult('ops.patrol.evolve.list', {
          proposals: [{ proposal_id: 'prop-1', status: 'pending', target_type: 'skill', title: 'Tighten prompt' }],
        }),
        { color: false },
      )
      expect(patrolHuman).toContain('AISaaS Evolution Proposals')
      expect(patrolHuman).toContain('prop-1')
    })
  })

  describe('7. Live ops friction elimination (12-31): close aliases, human-takeover, env fencing token & IndexNow dirs', () => {
    it('normalizes close reason aliases (resolved/canceled/dup), inherits AISAAS_TICKET_FENCING_TOKEN, and sends human_takeover fields', async () => {
      const seenPayloads: Array<{ url: string; method: string; body: Record<string, unknown> }> = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
        seenPayloads.push({ url, method, body })
        return new Response(JSON.stringify({ ok: true, status: body.status ?? 'done' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      })

      process.env.AISAAS_TICKET_ID = 'TK-env-lease'
      process.env.AISAAS_TICKET_FENCING_TOKEN = '7'
      try {
        const closeRes = await runCli(
          [
            'ops',
            'ticket',
            'close',
            'TK-env-lease',
            '--env',
            'production',
            '--reason',
            'resolved',
            '--human-takeover',
            '--note',
            'Verified fix',
            '--url',
            'https://console.example.com',
            '--token',
            'tok_test',
            '--json',
          ],
          { cwd },
        )
        expect(closeRes.exitCode).toBe(0)
        expect(seenPayloads[0]?.body.reason).toBe('fixed')
        expect(seenPayloads[0]?.body.status).toBe('done')
        expect(seenPayloads[0]?.body.fencing_token).toBe(7)
        expect(seenPayloads[0]?.body.human_takeover).toBe(true)
        expect(seenPayloads[0]?.body.author_role).toBe('human')
        expect(seenPayloads[0]?.body.caller_role).toBe('human')

        // Different ticket ID must NOT inherit another ticket's AISAAS_TICKET_FENCING_TOKEN
        const beforeOther = seenPayloads.length
        const otherRes = await runCli(
          [
            'ops',
            'ticket',
            'close',
            'TK-other',
            '--env',
            'production',
            '--reason',
            'canceled',
            '--url',
            'https://console.example.com',
            '--token',
            'tok_test',
            '--json',
          ],
          { cwd },
        )
        expect(otherRes.exitCode).toBe(0)
        expect(seenPayloads[beforeOther]?.body.reason).toBe('dismissed')
        expect(seenPayloads[beforeOther]?.body.status).toBe('rejected')
        expect(seenPayloads[beforeOther]?.body.fencing_token).toBeUndefined()
      } finally {
        delete process.env.AISAAS_TICKET_ID
        delete process.env.AISAAS_TICKET_FENCING_TOKEN
      }
    })

    it('surfaces actionable hints on HTTP 409 human_owner_protected and stale_fencing_token', async () => {
      vi.stubGlobal('fetch', async () => {
        return new Response(JSON.stringify({ error: 'human_owner_protected' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        })
      })
      const res = await runCli(
        [
          'ops',
          'ticket',
          'close',
          'TK-human-1',
          '--env',
          'production',
          '--reason',
          'duplicate',
          '--url',
          'https://console.example.com',
          '--token',
          'tok_test',
          '--json',
        ],
        { cwd },
      )
      expect(res.exitCode).not.toBe(0)
      const errEnvelope = JSON.parse(res.stdout) as { error?: { hint?: string } }
      expect(errEnvelope.error?.hint).toContain('--human-takeover')
    })

    it('auto-detects IndexNow key in site/public and dist directories', async () => {
      const siteRepo = join(cwd, 'chaos-like-site')
      mkdirSync(join(siteRepo, 'site', 'public'), { recursive: true })
      const fakeKey = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
      writeFileSync(join(siteRepo, 'site', 'public', `${fakeKey}.txt`), `${fakeKey}\n`, 'utf8')
      const res = await runCli(
        [
          'growth',
          'indexnow',
          '--dir',
          siteRepo,
          '--domain',
          'chaoschemy.com',
          '--urls',
          'https://chaoschemy.com/',
          '--dry-run',
          '--env',
          'production',
          '--json',
        ],
        { cwd: siteRepo },
      )
      expect(res.exitCode).toBe(0)
      const okEnvelope = JSON.parse(res.stdout) as {
        data?: { key_location?: string; key_source?: string; key_file?: string }
      }
      expect(okEnvelope.data?.key_source).toBe('public_dir_autodetect')
      expect(okEnvelope.data?.key_location).toBe(`https://chaoschemy.com/${fakeKey}.txt`)
      expect(okEnvelope.data?.key_file).toContain(join('site', 'public', `${fakeKey}.txt`))
    })
  })
})
