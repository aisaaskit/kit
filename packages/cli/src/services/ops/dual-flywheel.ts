import { controlApiPath, EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  consoleFetchJson,
  resolveConsoleConnection,
  type ConsoleConnection,
} from '../../core/console-client.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import type { CommandContext, CommandRegistry } from '../../core/registry.js'

type ControlEnv = 'sandbox' | 'production'

const COMMON_OPS_CONTROL_FLAGS = {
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

function resolveControlEnv(ctx: CommandContext, fallback: ControlEnv = 'production'): ControlEnv {
  const raw = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? '').trim().toLowerCase()
  if (raw === 'sandbox') return 'sandbox'
  if (raw === 'production') return 'production'
  return fallback
}

function resolveOpsConn(ctx: CommandContext, env: ControlEnv): ConsoleConnection {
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
    allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
    requireUrl: true,
    requireToken: true,
  })
}

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined
  const n = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(n) ? n : undefined
}

function parseOptionalFloat(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined
  const n = Number(raw.trim())
  return Number.isFinite(n) ? n : undefined
}

// --- 1. ops delay-queue list|veto|flush ---

const OPS_DELAY_QUEUE_LIST_SPEC: CommandSpec = {
  id: 'ops.delay_queue.list',
  path: ['ops', 'delay-queue', 'list'],
  summary: 'List pending or historical delayed actions queued in AISaaS Console (vetoable before flush)',
  inputSchema: {
    type: 'object',
    properties: {
      status: { type: 'string', description: 'Optional action status filter (e.g. pending, vetoed, executed, expired)' },
      project: { type: 'string', description: 'Optional project ID filter' },
      limit: { type: 'integer', minimum: 1, maximum: 500, default: 50, description: 'Max delayed actions to return' },
      ...COMMON_OPS_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      total: { type: 'integer' },
      actions: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting queued delayed actions during the human veto window before automatic flush'],
  avoidWhen: [],
  examples: ['aisaaskit ops delay-queue list --status pending --json'],
}

const OPS_DELAY_QUEUE_VETO_SPEC: CommandSpec = {
  id: 'ops.delay_queue.veto',
  path: ['ops', 'delay-queue', 'veto'],
  summary: 'Veto (cancel) a pending delayed action in AISaaS Console before it executes',
  inputSchema: {
    type: 'object',
    properties: {
      'action-id': { type: 'string', description: 'Delayed action ID to veto (or pass as positional argument)' },
      reason: { type: 'string', description: 'Optional rationale for vetoing the delayed action' },
      'vetoed-by': { type: 'string', description: 'Optional operator identifier recording the veto' },
      ...COMMON_OPS_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      action_id: { type: 'string' },
      status: { type: 'string' },
      vetoed: { type: 'boolean' },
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
  useWhen: ['Cancelling an undesirable or premature delayed action before flush'],
  avoidWhen: [],
  examples: ['aisaaskit ops delay-queue veto act-123 --reason "Wait for pricing update" --json'],
}

const OPS_DELAY_QUEUE_FLUSH_SPEC: CommandSpec = {
  id: 'ops.delay_queue.flush',
  path: ['ops', 'delay-queue', 'flush'],
  summary: 'Flush matured (non-vetoed) delayed actions in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID scope for flush' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Optional max matured actions to flush' },
      ...COMMON_OPS_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      flushed_count: { type: 'integer' },
      actions: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Triggering execution of matured delayed actions whose veto window has expired'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops delay-queue flush --dry-run --json',
    'aisaaskit ops delay-queue flush --project my-app --limit 10 --json',
  ],
}

// --- 2. ops skill-metrics log|report ---

const OPS_SKILL_METRICS_LOG_SPEC: CommandSpec = {
  id: 'ops.skill_metrics.log',
  path: ['ops', 'skill-metrics', 'log'],
  summary: 'Log a skill invocation telemetry record to AISaaS Console for ROI and friction tracking',
  inputSchema: {
    type: 'object',
    properties: {
      skill: { type: 'string', description: 'Canonical skill name (e.g. aisaaskit-loop-growth)' },
      project: { type: 'string', description: 'Optional project ID context' },
      status: {
        type: 'string',
        enum: ['ok', 'error', 'blocked', 'aborted'],
        default: 'ok',
        description: 'Invocation outcome status (default: ok)',
      },
      'duration-ms': { type: 'integer', minimum: 0, description: 'Execution duration in milliseconds' },
      'tokens-in': { type: 'integer', minimum: 0, description: 'Input token count' },
      'tokens-out': { type: 'integer', minimum: 0, description: 'Output token count' },
      'cost-usd': { type: 'number', minimum: 0, description: 'Estimated execution cost in USD' },
      outcome: { type: 'string', description: 'Short outcome summary or artifact reference' },
      'error-code': { type: 'string', description: 'Optional error code if status != ok' },
      'run-id': { type: 'string', description: 'Optional run or trace ID' },
      ...COMMON_OPS_CONTROL_FLAGS,
    },
    required: ['skill'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      invocation_id: { type: 'string' },
      skill_name: { type: 'string' },
      status: { type: 'string' },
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
  useWhen: ['Recording skill execution cost, duration, and outcome metrics into Console'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops skill-metrics log --skill aisaaskit-loop-growth --project my-app --status ok --duration-ms 4200 --cost-usd 0.03 --json',
  ],
}

const OPS_SKILL_METRICS_REPORT_SPEC: CommandSpec = {
  id: 'ops.skill_metrics.report',
  path: ['ops', 'skill-metrics', 'report'],
  summary: 'Fetch aggregated skill invocation metrics (success rate, latency, token/USD cost) from AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      days: { type: 'integer', minimum: 1, maximum: 365, default: 28, description: 'Lookback window in days (default: 28)' },
      skill: { type: 'string', description: 'Optional skill name filter' },
      project: { type: 'string', description: 'Optional project ID filter' },
      'include-invocations': {
        type: 'boolean',
        default: false,
        description: 'Also fetch raw recent invocation rows from GET /v1/control/skill-invocations',
      },
      ...COMMON_OPS_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      window_days: { type: 'integer' },
      metrics: { type: 'array' },
      invocations: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Auditing skill usage frequency, failure hotspots, and token/cost efficiency across the fleet'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops skill-metrics report --days 28 --json',
    'aisaaskit ops skill-metrics report --skill aisaaskit-loop-growth --include-invocations --json',
  ],
}

// --- 3. ops brief ---

const OPS_BRIEF_SPEC: CommandSpec = {
  id: 'ops.brief',
  path: ['ops', 'brief'],
  summary: 'Fetch the consolidated Dual-Flywheel Morning Brief from AISaaS Console (reconciling items, vetoable delay queue, wake leads, and KPI deltas)',
  inputSchema: {
    type: 'object',
    properties: {
      days: { type: 'integer', minimum: 1, maximum: 90, description: 'Optional lookback window in days' },
      project: { type: 'string', description: 'Optional project ID scope' },
      ...COMMON_OPS_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      generated_at: { type: 'string' },
      summary: { type: 'object' },
      delayed_actions: { type: 'array' },
      reconciling_items: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Starting the daily operator review to inspect pending delayed actions, reconciling posts, wake leads, and portfolio alerts'],
  avoidWhen: [],
  examples: ['aisaaskit ops brief --json', 'aisaaskit ops brief --project my-app --days 7 --json'],
}

export function registerOpsDualFlywheelCommands(registry: CommandRegistry): void {
  registry.registerService('ops', 'builtin')

  // ops delay-queue list
  registry.register(
    OPS_DELAY_QUEUE_LIST_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const conn = resolveOpsConn(ctx, env)
      const qs = new URLSearchParams()
      const status = getStringFlag(ctx.flags, 'status')?.trim()
      const projectId = getStringFlag(ctx.flags, 'project')?.trim()
      const limit = parseOptionalInt(getStringFlag(ctx.flags, 'limit'))
      if (status) qs.set('status', status)
      if (projectId) qs.set('project_id', projectId)
      if (limit !== undefined) qs.set('limit', String(limit))
      const path = `${controlApiPath('/delayed-actions')}${qs.toString() ? `?${qs.toString()}` : ''}`
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, { method: 'GET' })
      return okResult(OPS_DELAY_QUEUE_LIST_SPEC.id, data)
    },
    { service: 'ops', owner: 'builtin' },
  )

  // ops delay-queue veto
  registry.register(
    OPS_DELAY_QUEUE_VETO_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const actionId = (getStringFlag(ctx.flags, 'action-id') ?? ctx.positionals[0] ?? '').trim()
      if (!actionId) {
        throw new CliExecutionError({
          code: 'MISSING_ACTION_ID',
          category: 'args',
          reason: 'Required <action_id> (or --action-id <id>) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const reason = getStringFlag(ctx.flags, 'reason')?.trim() || undefined
      const vetoedBy = getStringFlag(ctx.flags, 'vetoed-by')?.trim() || undefined
      const payload: Record<string, unknown> = {
        ...(reason ? { reason } : {}),
        ...(vetoedBy ? { vetoed_by: vetoedBy } : {}),
      }
      const path = controlApiPath(`/delayed-actions/${encodeURIComponent(actionId)}/veto`)
      if (ctx.dryRun) {
        return okResult(OPS_DELAY_QUEUE_VETO_SPEC.id, {
          dry_run: true,
          env,
          action_id: actionId,
          path,
          payload,
        })
      }
      const conn = resolveOpsConn(ctx, env)
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, {
        method: 'POST',
        body: payload,
        maxRetries: 0,
      })
      return okResult(OPS_DELAY_QUEUE_VETO_SPEC.id, data)
    },
    { service: 'ops', owner: 'builtin' },
  )

  // ops delay-queue flush
  registry.register(
    OPS_DELAY_QUEUE_FLUSH_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
      const limit = parseOptionalInt(getStringFlag(ctx.flags, 'limit'))
      const payload: Record<string, unknown> = {
        ...(projectId ? { project_id: projectId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }
      const path = controlApiPath('/delayed-actions/flush')
      if (ctx.dryRun) {
        return okResult(OPS_DELAY_QUEUE_FLUSH_SPEC.id, {
          dry_run: true,
          env,
          path,
          payload,
        })
      }
      const conn = resolveOpsConn(ctx, env)
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, {
        method: 'POST',
        body: payload,
        maxRetries: 0,
      })
      return okResult(OPS_DELAY_QUEUE_FLUSH_SPEC.id, data)
    },
    { service: 'ops', owner: 'builtin' },
  )

  // ops skill-metrics log
  registry.register(
    OPS_SKILL_METRICS_LOG_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const skillName = getStringFlag(ctx.flags, 'skill')?.trim() || ''
      if (!skillName) {
        throw new CliExecutionError({
          code: 'MISSING_SKILL_NAME',
          category: 'args',
          reason: 'Required --skill <name> is missing for `ops skill-metrics log`.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
      const status = getStringFlag(ctx.flags, 'status')?.trim() || 'ok'
      const durationMs = parseOptionalInt(getStringFlag(ctx.flags, 'duration-ms'))
      const tokensIn = parseOptionalInt(getStringFlag(ctx.flags, 'tokens-in'))
      const tokensOut = parseOptionalInt(getStringFlag(ctx.flags, 'tokens-out'))
      const costUsd = parseOptionalFloat(getStringFlag(ctx.flags, 'cost-usd'))
      const outcome = getStringFlag(ctx.flags, 'outcome')?.trim() || undefined
      const errorCode = getStringFlag(ctx.flags, 'error-code')?.trim() || undefined
      const runId = getStringFlag(ctx.flags, 'run-id')?.trim() || undefined

      const payload: Record<string, unknown> = {
        skill_name: skillName,
        status,
        ...(projectId ? { project_id: projectId } : {}),
        ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
        ...(tokensIn !== undefined ? { tokens_in: tokensIn } : {}),
        ...(tokensOut !== undefined ? { tokens_out: tokensOut } : {}),
        ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
        ...(outcome ? { outcome } : {}),
        ...(errorCode ? { error_code: errorCode } : {}),
        ...(runId ? { run_id: runId } : {}),
      }

      const path = controlApiPath('/skill-invocations')
      if (ctx.dryRun) {
        return okResult(OPS_SKILL_METRICS_LOG_SPEC.id, {
          dry_run: true,
          env,
          path,
          payload,
        })
      }

      const conn = resolveOpsConn(ctx, env)
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, {
        method: 'POST',
        body: payload,
        maxRetries: 0,
      })
      return okResult(OPS_SKILL_METRICS_LOG_SPEC.id, data)
    },
    { service: 'ops', owner: 'builtin' },
  )

  // ops skill-metrics report
  registry.register(
    OPS_SKILL_METRICS_REPORT_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const conn = resolveOpsConn(ctx, env)
      const days = parseOptionalInt(getStringFlag(ctx.flags, 'days')) ?? 28
      const skillName = getStringFlag(ctx.flags, 'skill')?.trim()
      const projectId = getStringFlag(ctx.flags, 'project')?.trim()
      const includeInvocations = getBooleanFlag(ctx.flags, 'include-invocations')

      const qs = new URLSearchParams({ days: String(days) })
      if (skillName) qs.set('skill_name', skillName)
      if (projectId) qs.set('project_id', projectId)

      const metricsPath = `${controlApiPath('/skill-invocations/metrics')}?${qs.toString()}`
      const metricsData = await consoleFetchJson<Record<string, unknown>>(conn, metricsPath, {
        method: 'GET',
      })

      if (!includeInvocations) {
        return okResult(OPS_SKILL_METRICS_REPORT_SPEC.id, metricsData)
      }

      const listPath = `${controlApiPath('/skill-invocations')}?${qs.toString()}`
      const listData = await consoleFetchJson<Record<string, unknown>>(conn, listPath, {
        method: 'GET',
      })
      const invocations = Array.isArray(listData.invocations)
        ? listData.invocations
        : Array.isArray(listData.items)
          ? listData.items
          : []
      return okResult(OPS_SKILL_METRICS_REPORT_SPEC.id, {
        ...metricsData,
        invocations,
      })
    },
    { service: 'ops', owner: 'builtin' },
  )

  // ops brief
  registry.register(
    OPS_BRIEF_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const conn = resolveOpsConn(ctx, env)
      const qs = new URLSearchParams({ env })
      const days = parseOptionalInt(getStringFlag(ctx.flags, 'days'))
      const projectId = getStringFlag(ctx.flags, 'project')?.trim()
      if (days !== undefined) qs.set('days', String(days))
      if (projectId) qs.set('project_id', projectId)
      const path = `${controlApiPath('/morning-brief')}?${qs.toString()}`
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, { method: 'GET' })
      return okResult(OPS_BRIEF_SPEC.id, data)
    },
    { service: 'ops', owner: 'builtin' },
  )
}
