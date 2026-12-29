import { resolve } from 'node:path'
import { EXIT_CODES, TargetEnvSchema, type CommandSpec, type TargetEnv } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import { resolveAllWranglerConfigPaths } from '../../core/project-paths.js'
import { CommandRegistry } from '../../core/registry.js'
import {
  assertWranglerInstalled,
  runWranglerWithAuthFallback,
} from '../../core/wrangler.js'
import { inspectWranglerD1Target } from './db.js'
import { parseWranglerDeploymentsOutput } from './deploy/index.js'
import { inspectWranglerEnvironments } from './env/index.js'

export function parseSinceDurationMs(raw?: string): number {
  const input = (raw ?? '12h').trim().toLowerCase()
  const match = /^(\d+)\s*([mhd])$/.exec(input)
  if (!match) return 12 * 3600 * 1000
  const amount = Number(match[1])
  const unit = match[2]
  if (unit === 'm') return amount * 60 * 1000
  if (unit === 'd') return amount * 86400 * 1000
  return amount * 3600 * 1000
}

function execD1Json(
  projectDir: string,
  dbTarget: {
    databaseName: string | null
    binding: string
    configPath: string | null
    hasEnvBlock: boolean
  },
  env: TargetEnv,
  sql: string,
): Array<Record<string, unknown>> {
  const dbName = dbTarget.databaseName ?? dbTarget.binding
  const args = ['d1', 'execute', dbName, env === 'local' ? '--local' : '--remote', '--json', '--command', sql]
  if (dbTarget.configPath) args.push('--config', dbTarget.configPath)
  if (dbTarget.hasEnvBlock && env !== 'local') args.push('--env', env)

  const res = runWranglerWithAuthFallback(args, { cwd: projectDir, timeoutMs: 15_000 })
  if (res.status !== 0 || !res.stdout) return []
  const idx = res.stdout.indexOf('[')
  if (idx < 0) return []
  try {
    const parsed = JSON.parse(res.stdout.slice(idx)) as Array<{ results?: Array<Record<string, unknown>> }>
    return parsed[0]?.results ?? []
  } catch {
    return []
  }
}

export interface ProjectRuntimeWorkerSnapshot {
  wrangler_config: string
  worker_name: string | null
  active_version_id: string | null
  deployed_at: string | null
}

const SAFE_SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

function discoverGenericAlertTable(tables: ReadonlySet<string>): string | null {
  for (const preferred of ['aisaas_alerts', 'analysis_alerts', 'runtime_alerts', 'alerts']) {
    if (tables.has(preferred)) return preferred
  }
  const suffixMatches = Array.from(tables)
    .filter((t) => SAFE_SQL_IDENT_RE.test(t) && /_alerts$/i.test(t))
    .sort()
  return suffixMatches[0] ?? null
}

const PROJECT_RUNTIME_SPEC: CommandSpec = {
  id: 'project.runtime',
  path: ['project', 'runtime'],
  summary:
    'One-shot single-project Cloudflare Workers/D1 runtime health snapshot (active Worker versions, D1 events & QA split, Credits Ledger integrity, webhooks, generic alerts) or bounded live `wrangler tail` (--tail)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      env: {
        type: 'string',
        enum: ['local', 'sandbox', 'production'],
        default: 'production',
        description: 'Target environment (defaults to production; alias `prod` supported)',
      },
      since: {
        type: 'string',
        default: '12h',
        description: 'Lookback window for D1 events/alerts (e.g. 30m, 12h, 24h, 7d)',
      },
      limit: {
        type: 'string',
        default: '15',
        description: 'Max rows per section (default: 15)',
      },
      config: {
        type: 'string',
        description: 'Optional Wrangler config override (for --tail or single-worker focus)',
      },
      tail: {
        type: 'boolean',
        default: false,
        description: 'Capture live Cloudflare Worker stdout/exceptions via `wrangler tail` for --duration seconds',
      },
      duration: {
        type: 'string',
        default: '10',
        description: 'Seconds to capture when --tail is set (default: 10, max: 60)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      since_iso: { type: 'string' },
      health_status: { type: 'string', enum: ['healthy', 'warning', 'degraded'] },
      workers: { type: 'array' },
      events_summary: { type: ['object', 'null'] },
      credits_ledger: { type: ['object', 'null'] },
      alerts: { type: 'array' },
      webhooks: { type: ['object', 'null'] },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['logs.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Post-deploy single-project production health check across Worker versions, D1 traffic, Credits Ledger reservations/leaks, webhooks, and alerts in one command',
    'Capturing a bounded live `wrangler tail` sample without manually juggling CLOUDFLARE_API_TOKEN or --config flags',
  ],
  avoidWhen: ['Reading AISaaS Console CLI LoopLogs (use `project logs` or `ops loops`)'],
  examples: [
    'aisaaskit project runtime --dir ./my-app --since 12h --json',
    'aisaaskit project runtime --dir ./my-app --env prod --since 24h --json',
    'aisaaskit project runtime --dir ./my-app --tail --duration 10 --json',
  ],
}

export function registerProjectRuntimeCommand(registry: CommandRegistry): void {
  registry.registerService('project', 'builtin')
  registry.register(
    PROJECT_RUNTIME_SPEC,
    async (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const envRaw = getStringFlag(ctx.flags, 'env') ?? 'production'
      const parsedEnv = TargetEnvSchema.safeParse(envRaw)
      if (!parsedEnv.success) {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${envRaw}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const env = parsedEnv.data
      const sinceRaw = getStringFlag(ctx.flags, 'since') ?? '12h'
      const sinceMs = parseSinceDurationMs(sinceRaw)
      const sinceIso = new Date(Date.now() - sinceMs).toISOString()
      const limitNum = Math.max(1, Math.min(50, Number(getStringFlag(ctx.flags, 'limit') ?? '15') || 15))
      const configOverride = getStringFlag(ctx.flags, 'config')
      const tailMode = getBooleanFlag(ctx.flags, 'tail')

      const allConfigs = configOverride
        ? [{ relative: configOverride, absolute: resolve(dir, configOverride) }]
        : resolveAllWranglerConfigPaths(dir)
      const d1Target = inspectWranglerD1Target(dir, env, { configPath: configOverride })

      if (ctx.dryRun) {
        return okResult(
          PROJECT_RUNTIME_SPEC.id,
          {
            dry_run: true,
            env,
            since: sinceRaw,
            since_iso: sinceIso,
            tail: tailMode,
            wrangler_configs: allConfigs.map((c) => c.relative),
            d1_database: d1Target.hasD1Binding ? d1Target.databaseName ?? d1Target.binding : null,
          },
          { verdict: 'passed' },
        )
      }

      assertWranglerInstalled(dir)

      if (tailMode) {
        const sec = Math.max(2, Math.min(60, Number(getStringFlag(ctx.flags, 'duration') ?? '10') || 10))
        const primaryCfg = allConfigs[0]?.relative
        const args = ['tail', '--format', 'json']
        if (primaryCfg) {
          args.push('--config', primaryCfg)
          const inspect = inspectWranglerEnvironments(dir, primaryCfg)
          const hasTargetEnvBlock = inspect.environments.some((e) => e.env === env)
          if (hasTargetEnvBlock && env !== 'local') {
            args.push('--env', env)
          }
        } else if (env !== 'local') {
          args.push('--env', env)
        }
        const res = runWranglerWithAuthFallback(args, {
          cwd: dir,
          timeoutMs: sec * 1000,
          maxBuffer: 5 * 1024 * 1024,
        })
        const lines = (res.stdout ?? '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-limitNum)
        return okResult(
          PROJECT_RUNTIME_SPEC.id,
          {
            env,
            mode: 'tail',
            duration_seconds: sec,
            wrangler_config: primaryCfg ?? null,
            auth_fallback_used: res.retriedWithoutApiToken,
            captured_lines: lines.length,
            lines,
          },
          { verdict: 'passed' },
        )
      }

      // 1. Live Worker active versions across primary + secondary configs
      const workers: ProjectRuntimeWorkerSnapshot[] = []
      for (const cfg of allConfigs) {
        const inspect = inspectWranglerEnvironments(dir, cfg.relative)
        const hasMultiEnv = inspect.environments.some(
          (e) => e.env === 'sandbox' || e.env === 'production',
        )
        const summary =
          inspect.environments.find((e) => e.env === env) ??
          (!hasMultiEnv ? inspect.environments.find((e) => e.env === 'local') : undefined)
        let activeVersionId: string | null = null
        let deployedAt: string | null = null
        if (env !== 'local') {
          const depArgs = ['deployments', 'list', '--config', cfg.relative, '--json']
          if (hasMultiEnv) depArgs.push('--env', env)
          const depRes = runWranglerWithAuthFallback(depArgs, { cwd: dir, timeoutMs: 15_000 })
          if (depRes.status === 0 && depRes.stdout) {
            const parsed = parseWranglerDeploymentsOutput(depRes.stdout)
            const active =
              parsed.deployments.find((d) => d.active) ??
              parsed.deployments[parsed.deployments.length - 1] ??
              null
            activeVersionId = active?.version_id ?? null
            deployedAt = active?.created_on ?? null
          }
        }
        workers.push({
          wrangler_config: cfg.relative,
          worker_name: summary?.worker_name ?? null,
          active_version_id: activeVersionId,
          deployed_at: deployedAt,
        })
      }

      // 2. Auto-discover D1 tables
      let eventsSummary: Record<string, unknown> | null = null
      let creditsLedger: Record<string, unknown> | null = null
      let webhooks: Record<string, unknown> | null = null
      let alerts: Array<Record<string, unknown>> = []
      const warnings: string[] = []

      if (d1Target.hasD1Binding) {
        const tableRows = execD1Json(
          dir,
          d1Target,
          env,
          "SELECT name FROM sqlite_master WHERE type='table';",
        )
        const tables = new Set(tableRows.map((r) => String(r.name ?? '')))

        // 2a. Events table (auto-detect table name + timestamp + event name + is_qa columns)
        const eventsTable = ['events', 'analytics_events'].find((t) => tables.has(t))
        if (eventsTable) {
          const colRows = execD1Json(dir, d1Target, env, `PRAGMA table_info(${eventsTable});`)
          const cols = new Set(colRows.map((r) => String(r.name ?? '')))
          const tsCol = cols.has('occurred_at')
            ? 'occurred_at'
            : cols.has('ts')
              ? 'ts'
              : cols.has('created_at')
                ? 'created_at'
                : null
          const evCol = cols.has('event_name')
            ? 'event_name'
            : cols.has('event')
              ? 'event'
              : cols.has('name')
                ? 'name'
                : null
          const hasIsQa = cols.has('is_qa')

          if (tsCol && evCol) {
            const sql = hasIsQa
              ? `SELECT ${evCol} AS event, is_qa, COUNT(*) AS cnt FROM ${eventsTable} WHERE ${tsCol} >= '${sinceIso}' GROUP BY ${evCol}, is_qa ORDER BY cnt DESC LIMIT ${limitNum};`
              : `SELECT ${evCol} AS event, COUNT(*) AS cnt FROM ${eventsTable} WHERE ${tsCol} >= '${sinceIso}' GROUP BY ${evCol} ORDER BY cnt DESC LIMIT ${limitNum};`
            const rows = execD1Json(dir, d1Target, env, sql)
            const total = rows.reduce((sum, r) => sum + Number(r.cnt ?? 0), 0)
            eventsSummary = {
              database: d1Target.databaseName ?? d1Target.binding,
              table: eventsTable,
              timestamp_column: tsCol,
              event_column: evCol,
              qa_split_supported: hasIsQa,
              total_events: total,
              breakdown: rows,
            }
          }
        }

        // 2b. Credits Ledger 3-table integrity check
        if (tables.has('aisaas_credit_grants')) {
          const counts = execD1Json(
            dir,
            d1Target,
            env,
            "SELECT (SELECT COUNT(*) FROM aisaas_credit_grants) AS grants, (SELECT COALESCE(SUM(remaining_amount), 0) FROM aisaas_credit_grants WHERE remaining_amount > 0 AND revoked_at_ms IS NULL) AS total_remaining, (SELECT COUNT(*) FROM aisaas_credit_reservations WHERE status = 'reserved') AS active_reservations, (SELECT COUNT(*) FROM aisaas_credit_ledger) AS ledger_entries;",
          )[0]
          const activeReservations = Number(counts?.active_reservations ?? 0)
          if (activeReservations > 0) {
            warnings.push(
              `Detected ${activeReservations} unsettled active credit reservation(s) in aisaas_credit_reservations.`,
            )
          }
          creditsLedger = {
            grants: Number(counts?.grants ?? 0),
            total_remaining: Number(counts?.total_remaining ?? 0),
            active_reservations: activeReservations,
            ledger_entries: Number(counts?.ledger_entries ?? 0),
          }
        }

        // 2c. Webhook tables
        const webhookTable = ['paddle_webhook_events', 'creem_webhook_events', 'paddle_events'].find(
          (t) => tables.has(t),
        )
        if (webhookTable) {
          const row = execD1Json(
            dir,
            d1Target,
            env,
            `SELECT COUNT(*) AS total FROM ${webhookTable};`,
          )[0]
          webhooks = {
            table: webhookTable,
            total_recorded: Number(row?.total ?? 0),
          }
        }

        // 2d. Recent generic alerts / AI usage errors (schema-adaptive, zero site-specific table hardcoding)
        const alertTable = discoverGenericAlertTable(tables)
        if (alertTable) {
          const colRows = execD1Json(dir, d1Target, env, `PRAGMA table_info(${alertTable});`)
          const colTypeByName = new Map(
            colRows.map((r) => [String(r.name ?? ''), String(r.type ?? '').toUpperCase()]),
          )
          const tsCol = ['last_seen_at', 'occurred_at', 'created_at', 'ts'].find((c) =>
            colTypeByName.has(c),
          )
          if (tsCol) {
            const isNumeric = /INT|REAL|NUM/.test(colTypeByName.get(tsCol) ?? '')
            const sinceEpochMs = Date.now() - sinceMs
            const whereClause = isNumeric
              ? `${tsCol} >= ${sinceEpochMs}`
              : `${tsCol} >= '${sinceIso}'`
            alerts = execD1Json(
              dir,
              d1Target,
              env,
              `SELECT * FROM ${alertTable} WHERE ${whereClause} ORDER BY ${tsCol} DESC LIMIT ${limitNum};`,
            )
          } else {
            alerts = execD1Json(
              dir,
              d1Target,
              env,
              `SELECT * FROM ${alertTable} ORDER BY rowid DESC LIMIT ${limitNum};`,
            )
          }
          if (alerts.length > 0) {
            warnings.push(`${alerts.length} runtime alert(s) triggered in ${alertTable} since ${sinceIso}.`)
          }
        } else if (tables.has('ai_usage_logs')) {
          alerts = execD1Json(
            dir,
            d1Target,
            env,
            `SELECT ts, feature, model, http_status, error_code, is_qa FROM ai_usage_logs WHERE ts >= '${sinceIso}' AND (error_code IS NOT NULL OR http_status >= 400) ORDER BY rowid DESC LIMIT ${limitNum};`,
          )
          if (alerts.length > 0) {
            warnings.push(`${alerts.length} AI usage error(s) recorded since ${sinceIso}.`)
          }
        }
      }

      const healthStatus: 'healthy' | 'warning' | 'degraded' =
        warnings.length === 0 ? 'healthy' : alerts.length > 0 ? 'degraded' : 'warning'

      return okResult(
        PROJECT_RUNTIME_SPEC.id,
        {
          env,
          since: sinceRaw,
          since_iso: sinceIso,
          health_status: healthStatus,
          warnings,
          workers,
          events_summary: eventsSummary,
          credits_ledger: creditsLedger,
          webhooks,
          alerts,
        },
        { verdict: healthStatus === 'degraded' ? 'inconclusive' : 'passed' },
      )
    },
    { service: 'project', owner: 'builtin' },
  )
}
