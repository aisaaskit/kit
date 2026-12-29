import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const tempDirs: string[] = []
const originalHome = process.env.AISAAS_HOME_DIR
let cwd = ''

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const AUTH_FLAGS = [
  '--url',
  'https://console.aisaaskit.app',
  '--token',
  'test-cron-token',
] as const

const SAMPLE_JOBS = [
  {
    job_name: 'daily-seo-sync',
    source: 'console',
    label: 'Daily SEO Sync',
    description: 'Sync GSC & IndexNow metrics across fleet',
    schedule_label: '0 2 * * * (UTC)',
    enabled: true,
    can_manual_run: true,
    last_status: 'ok',
    last_started_at: '2026-12-26T02:00:00Z',
    last_finished_at: '2026-12-26T02:00:04Z',
    last_duration_ms: 4200,
    last_summary: 'Synced 7 sites',
    last_error: null,
    consecutive_failures: 0,
  },
  {
    job_name: 'host-patrol-heartbeat',
    source: 'host',
    label: 'Host Patrol Heartbeat',
    description: 'Netcup host systemd patrol tick',
    schedule_label: '*/5 * * * *',
    enabled: false,
    can_manual_run: false,
    last_status: 'failed',
    last_started_at: '2026-12-26T01:55:00Z',
    last_finished_at: '2026-12-26T01:55:12Z',
    last_duration_ms: 12300,
    last_summary: null,
    last_error: 'D1 timeout on lease check',
    consecutive_failures: 3,
  },
]

const SAMPLE_RUNS = [
  {
    run_id: 'cronrun_01',
    job_name: 'daily-seo-sync',
    source: 'console',
    trigger: 'scheduled',
    status: 'ok',
    started_at: '2026-12-26T02:00:00Z',
    finished_at: '2026-12-26T02:00:04Z',
    duration_ms: 4200,
    summary: 'Synced 7 sites',
    error_message: null,
  },
  {
    run_id: 'cronrun_02',
    job_name: 'host-patrol-heartbeat',
    source: 'host',
    trigger: 'host_timer',
    status: 'failed',
    started_at: '2026-12-26T01:55:00Z',
    finished_at: '2026-12-26T01:55:12Z',
    duration_ms: 12300,
    summary: null,
    error_message: 'D1 timeout on lease check',
  },
]

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

beforeEach(() => {
  process.env.AISAAS_HOME_DIR = makeTempDir('aisaas-ops-cron-home-')
  cwd = makeTempDir('aisaas-ops-cron-cwd-')
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (originalHome === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = originalHome
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('ops cron CLI command suite', () => {
  describe('schema discovery and help output', () => {
    it('registers all 4 ops.cron.* commands under ops service and renders resource help', async () => {
      const resourceRes = await runCli(['schema', 'ops cron', '--json'], { cwd })
      expect(resourceRes.exitCode).toBe(EXIT_CODES.OK)
      const resourceEnv = CliEnvelopeSchema.parse(JSON.parse(resourceRes.stdout))
      const resourceData = resourceEnv.data as {
        level: string
        service: string
        resource: string
        commands: Array<{ id: string; path: string }>
      }
      expect(resourceData.level).toBe('resource')
      expect(resourceData.service).toBe('ops')
      expect(resourceData.resource).toBe('ops cron')
      expect(resourceData.commands.map((c) => c.id)).toEqual([
        'ops.cron.list',
        'ops.cron.pause',
        'ops.cron.resume',
        'ops.cron.run',
      ])

      const serviceRes = await runCli(['schema', 'ops', '--json'], { cwd })
      expect(serviceRes.exitCode).toBe(EXIT_CODES.OK)
      const serviceData = JSON.parse(serviceRes.stdout).data as {
        level: string
        service: string
        groups: Array<{ group: string; commands: Array<{ id: string }> }>
      }
      expect(serviceData.level).toBe('service')
      expect(serviceData.service).toBe('ops')
      const opsCmdIds = serviceData.groups.flatMap((g) => g.commands.map((c) => c.id))
      expect(opsCmdIds).toEqual(
        expect.arrayContaining([
          'ops.cron.list',
          'ops.cron.pause',
          'ops.cron.resume',
          'ops.cron.run',
        ]),
      )

      const helpRes = await runCli(['ops', 'cron', '--help'], { cwd })
      expect(helpRes.exitCode).toBe(EXIT_CODES.OK)
      expect(helpRes.stdout).toContain('aisaaskit ops cron')
      expect(helpRes.stdout).toContain('ops cron list')
      expect(helpRes.stdout).toContain('ops cron pause')
      expect(helpRes.stdout).toContain('ops cron resume')
      expect(helpRes.stdout).toContain('ops cron run')
      expect(helpRes.stdout).not.toContain('…')

      const cmdHelp = await runCli(['ops', 'cron', 'list', '--help'], { cwd })
      expect(cmdHelp.exitCode).toBe(EXIT_CODES.OK)
      expect(cmdHelp.stdout).toContain('--limit')
      expect(cmdHelp.stdout).toContain('--source')
      expect(cmdHelp.stdout).toContain('--history')
      expect(cmdHelp.stdout).not.toContain('…')
    })
  })

  describe('ops cron list', () => {
    it('lists console + host jobs in JSON and human output, supports --source, --limit, --history, and ls alias', async () => {
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        expect(init?.method).toBe('GET')
        expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer test-cron-token')
        expect(url).toMatch(/^https:\/\/console\.aisaaskit\.app\/v1\/control\/cron\/jobs\?limit=\d+$/)
        return jsonResponse({
          ok: true,
          jobs: SAMPLE_JOBS,
          recent_runs: SAMPLE_RUNS,
        })
      })
      vi.stubGlobal('fetch', fetchMock)

      // 1. JSON default (all sources, default limit=20)
      const jsonRes = await runCli(['ops', 'cron', 'list', ...AUTH_FLAGS, '--json'], { cwd })
      expect(jsonRes.exitCode).toBe(EXIT_CODES.OK)
      const env = CliEnvelopeSchema.parse(JSON.parse(jsonRes.stdout))
      expect(env.command_id).toBe('ops.cron.list')
      const data = env.data as {
        total_jobs: number
        enabled_jobs: number
        paused_jobs: number
        failing_jobs: number
        source: string
        limit: number
        jobs: typeof SAMPLE_JOBS
        recent_runs: typeof SAMPLE_RUNS
      }
      expect(data.source).toBe('all')
      expect(data.limit).toBe(20)
      expect(data.total_jobs).toBe(2)
      expect(data.enabled_jobs).toBe(1)
      expect(data.paused_jobs).toBe(1)
      expect(data.failing_jobs).toBe(1)
      expect(data.jobs).toHaveLength(2)
      expect(data.recent_runs).toHaveLength(2)
      expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/v1/control/cron/jobs?limit=20')

      // 2. Filter --source console --limit 5
      const consoleRes = await runCli(
        ['ops', 'cron', 'list', '--source', 'console', '--limit', '5', ...AUTH_FLAGS, '--json'],
        { cwd },
      )
      expect(consoleRes.exitCode).toBe(EXIT_CODES.OK)
      const consoleData = JSON.parse(consoleRes.stdout).data as {
        source: string
        limit: number
        jobs: typeof SAMPLE_JOBS
        recent_runs: typeof SAMPLE_RUNS
      }
      expect(consoleData.source).toBe('console')
      expect(consoleData.limit).toBe(5)
      expect(consoleData.jobs.map((j) => j.job_name)).toEqual(['daily-seo-sync'])
      expect(consoleData.recent_runs.map((r) => r.run_id)).toEqual(['cronrun_01'])
      expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/v1/control/cron/jobs?limit=5')

      // 3. Human output (default hides history table with hint)
      const humanRes = await runCli(['ops', 'cron', 'list', ...AUTH_FLAGS], { cwd })
      expect(humanRes.exitCode).toBe(EXIT_CODES.OK)
      expect(humanRes.stdout).toContain('AISaaS Cron Jobs')
      expect(humanRes.stdout).toContain('daily-seo-sync')
      expect(humanRes.stdout).toContain('host-patrol-heartbeat')
      expect(humanRes.stdout).toContain('enabled')
      expect(humanRes.stdout).toContain('paused')
      expect(humanRes.stdout).toContain('4.20s')
      expect(humanRes.stdout).toContain('12.3s')
      expect(humanRes.stdout).toContain('ERR: D1 timeout on lease check')
      expect(humanRes.stdout).toContain('Recent runs: 2 available')
      expect(humanRes.stdout).not.toContain('cronrun_01')

      // 4. Human output with --history displays Recent Runs table
      const histRes = await runCli(['ops', 'cron', 'ls', '--source', 'host', '--history', ...AUTH_FLAGS], {
        cwd,
      })
      expect(histRes.exitCode).toBe(EXIT_CODES.OK)
      expect(histRes.stdout).toContain('host-patrol-heartbeat')
      expect(histRes.stdout).not.toContain('daily-seo-sync')
      expect(histRes.stdout).toContain('Recent Runs')
      expect(histRes.stdout).toContain('cronrun_02')
    })

    it('rejects invalid --source and --limit values before making network calls', async () => {
      const fetchMock = vi.fn(async () => jsonResponse({ ok: true, jobs: [], recent_runs: [] }))
      vi.stubGlobal('fetch', fetchMock)

      const badSource = await runCli(['ops', 'cron', 'list', '--source', 'invalid', ...AUTH_FLAGS, '--json'], {
        cwd,
      })
      expect(badSource.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(badSource.stdout).error.code).toBe('INVALID_FLAG_VALUE')

      const badLimit = await runCli(['ops', 'cron', 'list', '--limit', '0', ...AUTH_FLAGS, '--json'], { cwd })
      expect(badLimit.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(badLimit.stdout).error.code).toBe('INVALID_FLAG_VALUE')
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  describe('ops cron pause & resume', () => {
    it('pauses and resumes cron jobs via POST /v1/control/cron/jobs/:jobName/toggle (JSON & human)', async () => {
      const calls: Array<{ url: string; method?: string; body?: unknown }> = []
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const body = init?.body ? JSON.parse(String(init.body)) : undefined
        calls.push({ url, method: init?.method, body })
        const enabled = Boolean(body?.enabled)
        return jsonResponse({
          ok: true,
          job_name: 'daily-seo-sync',
          enabled,
          updated_at: '2026-12-26T03:00:00Z',
        })
      })
      vi.stubGlobal('fetch', fetchMock)

      // pause positional + JSON
      const pauseJson = await runCli(['ops', 'cron', 'pause', 'daily-seo-sync', ...AUTH_FLAGS, '--json'], {
        cwd,
      })
      expect(pauseJson.exitCode).toBe(EXIT_CODES.OK)
      const pauseEnv = CliEnvelopeSchema.parse(JSON.parse(pauseJson.stdout))
      expect(pauseEnv.command_id).toBe('ops.cron.pause')
      expect(pauseEnv.data).toMatchObject({
        job_name: 'daily-seo-sync',
        enabled: false,
        updated_at: '2026-12-26T03:00:00Z',
      })
      expect(calls[0]).toEqual({
        url: 'https://console.aisaaskit.app/v1/control/cron/jobs/daily-seo-sync/toggle',
        method: 'POST',
        body: { enabled: false },
      })

      // resume --job flag + human
      const resumeHuman = await runCli(['ops', 'cron', 'resume', '--job', 'daily-seo-sync', ...AUTH_FLAGS], {
        cwd,
      })
      expect(resumeHuman.exitCode).toBe(EXIT_CODES.OK)
      expect(resumeHuman.stdout).toContain('AISaaS Cron Job')
      expect(resumeHuman.stdout).toContain('enabled')
      expect(resumeHuman.stdout).toContain('daily-seo-sync')
      expect(calls[1]).toEqual({
        url: 'https://console.aisaaskit.app/v1/control/cron/jobs/daily-seo-sync/toggle',
        method: 'POST',
        body: { enabled: true },
      })

      // pause human output
      const pauseHuman = await runCli(['ops', 'cron', 'pause', 'daily-seo-sync', ...AUTH_FLAGS], { cwd })
      expect(pauseHuman.exitCode).toBe(EXIT_CODES.OK)
      expect(pauseHuman.stdout).toContain('paused')
      expect(pauseHuman.stdout).toContain('Enabled:    no')
    })

    it('supports --dry-run and validates missing/invalid job names without network calls', async () => {
      const fetchMock = vi.fn(async () => {
        throw new Error('network must not be called')
      })
      vi.stubGlobal('fetch', fetchMock)

      const dryPause = await runCli(['ops', 'cron', 'pause', 'daily-seo-sync', '--dry-run', '--json'], { cwd })
      expect(dryPause.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(dryPause.stdout).data).toMatchObject({
        dry_run: true,
        job_name: 'daily-seo-sync',
        method: 'POST',
        path: '/v1/control/cron/jobs/daily-seo-sync/toggle',
        payload: { enabled: false },
      })

      const dryResume = await runCli(
        ['ops', 'cron', 'resume', 'daily-seo-sync', '--env', 'sandbox', '--dry-run', '--json'],
        { cwd },
      )
      expect(dryResume.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(dryResume.stdout).data).toMatchObject({
        dry_run: true,
        env: 'sandbox',
        job_name: 'daily-seo-sync',
        payload: { enabled: true },
      })

      const missingJob = await runCli(['ops', 'cron', 'pause', ...AUTH_FLAGS, '--json'], { cwd })
      expect(missingJob.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(missingJob.stdout).error.code).toBe('MISSING_JOB_NAME')

      const badJob = await runCli(['ops', 'cron', 'resume', '../secret', ...AUTH_FLAGS, '--json'], { cwd })
      expect(badJob.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(badJob.stdout).error.code).toBe('INVALID_JOB_NAME')

      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  describe('ops cron run', () => {
    it('triggers a manual cloud cron run and outputs status, duration, and summary (success & failed)', async () => {
      let callCount = 0
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        callCount++
        expect(String(input)).toBe('https://console.aisaaskit.app/v1/control/cron/jobs/daily-seo-sync/run')
        expect(init?.method).toBe('POST')
        if (callCount <= 2) {
          return jsonResponse({
            ok: true,
            job_name: 'daily-seo-sync',
            run_id: 'cronrun_manual_1',
            status: 'ok',
            duration_ms: 1850,
            summary: 'Synced 7 sites manually',
            error_message: null,
          })
        }
        return jsonResponse({
          ok: true,
          job_name: 'daily-seo-sync',
          run_id: 'cronrun_manual_2',
          status: 'failed',
          duration_ms: 420,
          summary: null,
          error_message: 'Upstream GSC quota exceeded',
        })
      })
      vi.stubGlobal('fetch', fetchMock)

      // Success JSON
      const okJson = await runCli(['ops', 'cron', 'run', 'daily-seo-sync', ...AUTH_FLAGS, '--json'], { cwd })
      expect(okJson.exitCode).toBe(EXIT_CODES.OK)
      const okEnv = CliEnvelopeSchema.parse(JSON.parse(okJson.stdout))
      expect(okEnv.command_id).toBe('ops.cron.run')
      expect(okEnv.verdict).toBe('passed')
      expect(okEnv.data).toMatchObject({
        job_name: 'daily-seo-sync',
        run_id: 'cronrun_manual_1',
        status: 'ok',
        duration_ms: 1850,
        summary: 'Synced 7 sites manually',
        error_message: null,
      })

      // Success human
      const okHuman = await runCli(['ops', 'cron', 'run', '--job', 'daily-seo-sync', ...AUTH_FLAGS], { cwd })
      expect(okHuman.exitCode).toBe(EXIT_CODES.OK)
      expect(okHuman.stdout).toContain('AISaaS Cron Run')
      expect(okHuman.stdout).toContain('cronrun_manual_1')
      expect(okHuman.stdout).toContain('1.85s')
      expect(okHuman.stdout).toContain('Synced 7 sites manually')

      // Failed job run (HTTP 200 with status=failed)
      const failHuman = await runCli(['ops', 'cron', 'run', 'daily-seo-sync', ...AUTH_FLAGS], { cwd })
      expect(failHuman.exitCode).toBe(EXIT_CODES.OK)
      expect(failHuman.result.envelope.verdict).toBe('failed')
      expect(failHuman.stdout).toContain('cronrun_manual_2')
      expect(failHuman.stdout).toContain('420ms')
      expect(failHuman.stdout).toContain('Upstream GSC quota exceeded')
    })

    it('supports --dry-run and does not retry POST on HTTP 500', async () => {
      const dryRun = await runCli(['ops', 'cron', 'run', 'daily-seo-sync', '--dry-run', '--json'], { cwd })
      expect(dryRun.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(dryRun.stdout).data).toMatchObject({
        dry_run: true,
        job_name: 'daily-seo-sync',
        method: 'POST',
        path: '/v1/control/cron/jobs/daily-seo-sync/run',
      })

      const fetchMock = vi.fn(async () =>
        jsonResponse({ ok: false, error: 'D1_ERROR transient failure', retryable: true }, 500),
      )
      vi.stubGlobal('fetch', fetchMock)

      const errRes = await runCli(['ops', 'cron', 'run', 'daily-seo-sync', ...AUTH_FLAGS, '--json'], { cwd })
      expect(errRes.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
      expect(JSON.parse(errRes.stdout).error.code).toBe('HTTP_500')
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('auth and HTTP error handling', () => {
    it('fails fast with AUTH_REQUIRED (exit 4) when logged out', async () => {
      const fetchMock = vi.fn(async () => {
        throw new Error('network must not be called when logged out')
      })
      vi.stubGlobal('fetch', fetchMock)

      for (const argv of [
        ['ops', 'cron', 'list', '--json'],
        ['ops', 'cron', 'pause', 'daily-seo-sync', '--json'],
        ['ops', 'cron', 'resume', 'daily-seo-sync', '--json'],
        ['ops', 'cron', 'run', 'daily-seo-sync', '--json'],
      ]) {
        const res = await runCli(argv, { cwd })
        expect(res.exitCode, argv.join(' ')).toBe(EXIT_CODES.AWAITING_AUTH)
        const parsed = JSON.parse(res.stdout)
        expect(parsed.ok).toBe(false)
        expect(parsed.error.code).toBe('AUTH_REQUIRED')
      }
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('maps HTTP 400, 401, 403, 404 and ok=false API errors properly in JSON and text modes', async () => {
      // 400: host job cannot be run manually
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => jsonResponse({ ok: false, error: 'Host cron job does not support manual run' }, 400)),
      )
      const res400 = await runCli(['ops', 'cron', 'run', 'host-patrol-heartbeat', ...AUTH_FLAGS, '--json'], {
        cwd,
      })
      expect(res400.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const env400 = JSON.parse(res400.stdout)
      expect(env400.ok).toBe(false)
      expect(env400.error.code).toBe('HTTP_400')
      expect(env400.error.reason).toContain('Host cron job does not support manual run')

      // 401: expired token
      vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'Unauthorized' }, 401)))
      const res401 = await runCli(['ops', 'cron', 'list', ...AUTH_FLAGS, '--json'], { cwd })
      expect(res401.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)

      // 403: forbidden
      vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'Forbidden' }, 403)))
      const res403 = await runCli(['ops', 'cron', 'pause', 'daily-seo-sync', ...AUTH_FLAGS, '--json'], { cwd })
      expect(res403.exitCode).toBe(EXIT_CODES.FORBIDDEN)

      // 404: unknown job (human error formatting)
      vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'Cron job not found' }, 404)))
      const res404 = await runCli(['ops', 'cron', 'pause', 'unknown-job', ...AUTH_FLAGS], { cwd })
      expect(res404.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
      expect(res404.stdout).toContain('ERROR [HTTP_404]')
      expect(res404.stdout).toContain('Cron job not found')

      // 200 with ok=false
      vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ok: false, error: 'Scheduler unavailable' }, 200)))
      const resOkFalse = await runCli(['ops', 'cron', 'list', ...AUTH_FLAGS, '--json'], { cwd })
      expect(resOkFalse.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
      expect(JSON.parse(resOkFalse.stdout).error.code).toBe('CRON_API_ERROR')
      expect(JSON.parse(resOkFalse.stdout).error.reason).toContain('Scheduler unavailable')
    })
  })
})
