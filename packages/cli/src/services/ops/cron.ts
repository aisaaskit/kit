import { controlApiPath, EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { consoleFetchJson, resolveConsoleConnection, type ConsoleConnection } from '../../core/console-client.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import { CommandRegistry, type CommandContext } from '../../core/registry.js'

const CRON_SOURCES = ['all', 'console', 'host', 'site'] as const
type CronSourceFilter = (typeof CRON_SOURCES)[number]
type ControlEnv = 'sandbox' | 'production'

const DEFAULT_CRON_RUN_TIMEOUT_SECONDS = 180

export function matchesCronSource(rawSource: unknown, filter: CronSourceFilter): boolean {
  if (filter === 'all') return true
  const normalized = String(rawSource ?? '').trim().toLowerCase()
  if (!normalized) return false
  if (filter === 'console') {
    return normalized === 'console' || normalized.startsWith('console')
  }
  if (filter === 'host') {
    return normalized === 'host' || normalized.startsWith('host:')
  }
  if (filter === 'site') {
    return normalized === 'site' || normalized.startsWith('site:')
  }
  return normalized === filter
}

export interface CronJobItem {
  job_name: string
  source: string
  label?: string | null
  description?: string | null
  schedule_label?: string | null
  enabled: boolean
  can_manual_run?: boolean
  last_status?: string | null
  last_started_at?: string | null
  last_finished_at?: string | null
  last_duration_ms?: number | null
  last_summary?: string | null
  last_error?: string | null
  consecutive_failures?: number
}

export interface CronRunItem {
  run_id: string
  job_name: string
  source: string
  trigger?: string | null
  status: string
  started_at?: string | null
  finished_at?: string | null
  duration_ms?: number | null
  summary?: string | null
  error_message?: string | null
}

interface CronJobsApiResponse {
  ok?: boolean
  error?: string
  message?: string
  jobs?: CronJobItem[]
  recent_runs?: CronRunItem[]
}

interface CronToggleApiResponse {
  ok?: boolean
  error?: string
  message?: string
  job_name?: string
  enabled?: boolean
  updated_at?: string | null
}

interface CronRunApiResponse {
  ok?: boolean
  error?: string
  message?: string
  job_name?: string
  run_id?: string
  status?: string
  duration_ms?: number | null
  summary?: string | null
  error_message?: string | null
}

const INVALID_JOB_NAME_RE = /[/\\?#\x00-\x1f\x7f]/

function resolveRemoteEnv(ctx: CommandContext, fallback: ControlEnv = 'production'): ControlEnv {
  const raw = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? '').trim().toLowerCase()
  if (raw === 'sandbox') return 'sandbox'
  if (raw === 'production') return 'production'
  return fallback
}

function resolveCronConnection(ctx: CommandContext, env: ControlEnv): ConsoleConnection {
  const consoleEnvRaw =
    getStringFlag(ctx.flags, 'console-env')?.trim() ??
    getStringFlag(ctx.flags, 'console_env')?.trim()
  const consoleEnv: ControlEnv | undefined =
    consoleEnvRaw === 'sandbox' || consoleEnvRaw === 'production' ? consoleEnvRaw : undefined
  return resolveConsoleConnection({
    targetEnv: env,
    ...(consoleEnv ? { consoleEnv } : {}),
    flags: ctx.flags,
    cwd: ctx.cwd,
    requireUrl: true,
    requireToken: true,
  })
}

function requireJobName(ctx: CommandContext): string {
  const raw = (getStringFlag(ctx.flags, 'job') ?? ctx.positionals[0] ?? '').trim()
  if (!raw) {
    throw new CliExecutionError({
      code: 'MISSING_JOB_NAME',
      category: 'args',
      reason: 'Required cron job name (<jobName> or --job <jobName>) is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit ops cron list` to view available cron job names.',
    })
  }
  if (raw === '.' || raw === '..' || raw.includes('..') || INVALID_JOB_NAME_RE.test(raw)) {
    throw new CliExecutionError({
      code: 'INVALID_JOB_NAME',
      category: 'args',
      reason: `Invalid cron job name "${raw}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Job names cannot contain path separators, query characters, or traversal segments.',
    })
  }
  return raw
}

function assertApiOk(res: { ok?: boolean; error?: string; message?: string }, path: string): void {
  if (res && typeof res === 'object' && res.ok === false) {
    const detail = res.message || res.error || `Control Plane ${path} returned ok=false.`
    throw new CliExecutionError({
      code: 'CRON_API_ERROR',
      category: 'dashboard_api',
      reason: detail,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      data: res,
    })
  }
}

const SHARED_CONNECTION_FLAGS = {
  env: {
    type: 'string',
    enum: ['sandbox', 'production'],
    default: 'production',
    description: 'Target Control Plane environment (default: production)',
  },
  'console-env': {
    type: 'string',
    enum: ['sandbox', 'production'],
    description: 'Override which Console instance credentials to use',
  },
  url: { type: 'string', description: 'Override Console base URL' },
  token: { type: 'string', description: 'Override Console bearer token' },
} as const

// ============================================================================
// 4 Scheduled Cron Management CommandSpecs under `ops cron`
// ============================================================================

const OPS_CRON_LIST_SPEC: CommandSpec = {
  id: 'ops.cron.list',
  path: ['ops', 'cron', 'list'],
  summary:
    'List all scheduled Console cloud and host cron jobs with status, switch state, schedule, duration, errors, failure counts, and optional recent run history',
  inputSchema: {
    type: 'object',
    properties: {
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 200,
        default: 20,
        description: 'Maximum number of recent run history entries to fetch (default: 20)',
      },
      source: {
        type: 'string',
        enum: [...CRON_SOURCES],
        default: 'all',
        description: 'Filter jobs and recent runs by execution source (all|console|host|site; default: all)',
      },
      history: {
        type: 'boolean',
        default: false,
        description: 'Display recent run history table in human-readable output (always included in --json)',
      },
      ...SHARED_CONNECTION_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      source: { type: 'string', enum: [...CRON_SOURCES] },
      limit: { type: 'integer' },
      total_jobs: { type: 'integer' },
      enabled_jobs: { type: 'integer' },
      paused_jobs: { type: 'integer' },
      failing_jobs: { type: 'integer' },
      jobs: { type: 'array' },
      recent_runs: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Inspecting all Console cloud and host scheduled cron jobs, schedules, enabled/paused switches, and failure counts',
    'Reviewing recent cron run history and error details across the platform',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cron list',
    'aisaaskit ops cron list --source console --limit 10 --json',
    'aisaaskit ops cron list --source host --history',
  ],
}

const OPS_CRON_PAUSE_SPEC: CommandSpec = {
  id: 'ops.cron.pause',
  path: ['ops', 'cron', 'pause'],
  summary: 'Pause a scheduled cron job (sets enabled=false) so it stops running automatically',
  inputSchema: {
    type: 'object',
    properties: {
      job: {
        type: 'string',
        description: 'Cron job name (can also be passed as positional <jobName>)',
      },
      timeout: {
        type: 'integer',
        minimum: 5,
        maximum: 600,
        default: DEFAULT_CRON_RUN_TIMEOUT_SECONDS,
        description: `Request timeout in seconds (default: ${DEFAULT_CRON_RUN_TIMEOUT_SECONDS})`,
      },
      ...SHARED_CONNECTION_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      job_name: { type: 'string' },
      enabled: { type: 'boolean' },
      updated_at: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Temporarily disabling a scheduled Console or host cron job during maintenance or incident response'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cron pause daily-seo-sync --json',
    'aisaaskit ops cron pause --job daily-seo-sync --env sandbox --dry-run --json',
  ],
}

const OPS_CRON_RESUME_SPEC: CommandSpec = {
  id: 'ops.cron.resume',
  path: ['ops', 'cron', 'resume'],
  summary: 'Resume a paused scheduled cron job (sets enabled=true) so it runs on its schedule again',
  inputSchema: {
    type: 'object',
    properties: {
      job: {
        type: 'string',
        description: 'Cron job name (can also be passed as positional <jobName>)',
      },
      timeout: {
        type: 'integer',
        minimum: 5,
        maximum: 600,
        default: DEFAULT_CRON_RUN_TIMEOUT_SECONDS,
        description: `Request timeout in seconds (default: ${DEFAULT_CRON_RUN_TIMEOUT_SECONDS})`,
      },
      ...SHARED_CONNECTION_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      job_name: { type: 'string' },
      enabled: { type: 'boolean' },
      updated_at: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Re-enabling a paused scheduled cron job back to active scheduling'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cron resume daily-seo-sync --json',
    'aisaaskit ops cron resume --job daily-seo-sync --env sandbox --dry-run --json',
  ],
}

const OPS_CRON_RUN_SPEC: CommandSpec = {
  id: 'ops.cron.run',
  path: ['ops', 'cron', 'run'],
  summary: 'Manually trigger an immediate run of a Console cloud cron job and report status, duration, and summary',
  inputSchema: {
    type: 'object',
    properties: {
      job: {
        type: 'string',
        description: 'Cron job name (can also be passed as positional <jobName>)',
      },
      timeout: {
        type: 'integer',
        minimum: 5,
        maximum: 600,
        default: DEFAULT_CRON_RUN_TIMEOUT_SECONDS,
        description: `Request timeout in seconds (default: ${DEFAULT_CRON_RUN_TIMEOUT_SECONDS})`,
      },
      ...SHARED_CONNECTION_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      job_name: { type: 'string' },
      run_id: { type: 'string' },
      status: { type: 'string' },
      duration_ms: { type: ['number', 'null'] },
      summary: { type: ['string', 'null'] },
      error_message: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: true,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Triggering a manual immediate execution or backfill of a Console cloud cron job'],
  avoidWhen: ['Host-only cron jobs where can_manual_run is false'],
  examples: [
    'aisaaskit ops cron run daily-seo-sync --json',
    'aisaaskit ops cron run --job daily-seo-sync --env sandbox --dry-run --json',
  ],
}

// ============================================================================
// Registration under `ops` service
// ============================================================================

export function registerOpsCronCommands(registry: CommandRegistry): void {
  registry.registerService('ops', 'builtin')
  // 1. ops.cron.list
  registry.register(
    OPS_CRON_LIST_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const limitRaw = getStringFlag(ctx.flags, 'limit')
      const limit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : 20
      const source = (getStringFlag(ctx.flags, 'source') ?? 'all').trim().toLowerCase() as CronSourceFilter
      const showHistory = getBooleanFlag(ctx.flags, 'history') || ctx.flags.limit !== undefined

      const conn = resolveCronConnection(ctx, env)
      const path = controlApiPath(`/cron/jobs?limit=${limit}`)
      const raw = await consoleFetchJson<CronJobsApiResponse>(conn, path, { method: 'GET' })
      assertApiOk(raw, path)

      const allJobs = Array.isArray(raw?.jobs) ? raw.jobs : []
      const allRuns = Array.isArray(raw?.recent_runs) ? raw.recent_runs : []

      const jobs = allJobs.filter((j) => matchesCronSource(j.source, source))
      const recentRuns = allRuns.filter((r) => matchesCronSource(r.source, source))

      const enabledJobs = jobs.filter((j) => j.enabled === true).length
      const pausedJobs = jobs.filter((j) => j.enabled === false).length
      const failingJobs = jobs.filter(
        (j) =>
          Number(j.consecutive_failures ?? 0) > 0 ||
          ['failed', 'error'].includes(String(j.last_status ?? '').toLowerCase()),
      ).length

      return okResult(OPS_CRON_LIST_SPEC.id, {
        env,
        source,
        limit,
        show_history: showHistory,
        total_jobs: jobs.length,
        enabled_jobs: enabledJobs,
        paused_jobs: pausedJobs,
        failing_jobs: failingJobs,
        jobs,
        recent_runs: recentRuns,
      })
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 2. ops.cron.pause
  registry.register(
    OPS_CRON_PAUSE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const jobName = requireJobName(ctx)
      const path = controlApiPath(`/cron/jobs/${encodeURIComponent(jobName)}/toggle`)
      const payload = { enabled: false }

      if (ctx.dryRun) {
        return okResult(OPS_CRON_PAUSE_SPEC.id, {
          dry_run: true,
          env,
          job_name: jobName,
          method: 'POST',
          path,
          payload,
        })
      }

      const conn = resolveCronConnection(ctx, env)
      const raw = await consoleFetchJson<CronToggleApiResponse>(conn, path, {
        method: 'POST',
        body: payload,
      })
      assertApiOk(raw, path)

      return okResult(OPS_CRON_PAUSE_SPEC.id, {
        env,
        job_name: raw.job_name ?? jobName,
        enabled: raw.enabled ?? false,
        updated_at: raw.updated_at ?? null,
      })
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 3. ops.cron.resume
  registry.register(
    OPS_CRON_RESUME_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const jobName = requireJobName(ctx)
      const path = controlApiPath(`/cron/jobs/${encodeURIComponent(jobName)}/toggle`)
      const payload = { enabled: true }

      if (ctx.dryRun) {
        return okResult(OPS_CRON_RESUME_SPEC.id, {
          dry_run: true,
          env,
          job_name: jobName,
          method: 'POST',
          path,
          payload,
        })
      }

      const conn = resolveCronConnection(ctx, env)
      const raw = await consoleFetchJson<CronToggleApiResponse>(conn, path, {
        method: 'POST',
        body: payload,
      })
      assertApiOk(raw, path)

      return okResult(OPS_CRON_RESUME_SPEC.id, {
        env,
        job_name: raw.job_name ?? jobName,
        enabled: raw.enabled ?? true,
        updated_at: raw.updated_at ?? null,
      })
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 4. ops.cron.run
  registry.register(
    OPS_CRON_RUN_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const jobName = requireJobName(ctx)
      const timeoutRaw = getStringFlag(ctx.flags, 'timeout')
      const parsedTimeoutSec =
        timeoutRaw !== undefined ? Number.parseInt(timeoutRaw, 10) : DEFAULT_CRON_RUN_TIMEOUT_SECONDS
      const timeoutSeconds =
        Number.isFinite(parsedTimeoutSec) && parsedTimeoutSec > 0
          ? parsedTimeoutSec
          : DEFAULT_CRON_RUN_TIMEOUT_SECONDS
      const timeoutMs = timeoutSeconds * 1000
      const path = controlApiPath(`/cron/jobs/${encodeURIComponent(jobName)}/run`)

      if (ctx.dryRun) {
        return okResult(OPS_CRON_RUN_SPEC.id, {
          dry_run: true,
          env,
          job_name: jobName,
          timeout_seconds: timeoutSeconds,
          method: 'POST',
          path,
        })
      }

      const conn = resolveCronConnection(ctx, env)
      const raw = await consoleFetchJson<CronRunApiResponse>(conn, path, {
        method: 'POST',
        timeoutMs,
        maxRetries: 0,
      })
      if (raw && raw.ok === false && !raw.run_id) {
        assertApiOk(raw, path)
      }

      const status = String(raw.status ?? (raw.ok === false ? 'failed' : 'ok'))
      const statusLower = status.toLowerCase()
      const verdict =
        statusLower === 'failed' || statusLower === 'error'
          ? 'failed'
          : statusLower === 'ok' ||
              statusLower === 'success' ||
              statusLower === 'succeeded' ||
              statusLower === 'completed'
            ? 'passed'
            : 'inconclusive'

      return okResult(
        OPS_CRON_RUN_SPEC.id,
        {
          env,
          job_name: raw.job_name ?? jobName,
          run_id: raw.run_id ?? null,
          status,
          duration_ms: raw.duration_ms ?? null,
          summary: raw.summary ?? null,
          error_message: raw.error_message ?? null,
        },
        { verdict },
      )
    },
    { service: 'ops', owner: 'builtin' },
  )
}
