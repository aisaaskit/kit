import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { evaluateAutonomyDecision } from '../../dist/arbitration.js'
import { runDaemonCli } from '../../dist/cli-daemon.js'
import { executeQueuedRunWithScheduler } from '../../dist/daemon.js'
import { DashboardHttpClient, DashboardHttpError } from '../../dist/dashboard-http-client.js'
import { LocalLockManager } from '../../dist/locks.js'
import { LoopLogEmitter } from '../../dist/looplog.js'
import { AgentRegistry } from '../../dist/registry.js'
import { compileTaskDag, DagScheduler } from '../../dist/scheduler.js'
import {
  ingestAndSyncSessionFriction,
  mergeAndDedupeLoopLogs,
  summarizeLoopLogs,
} from '../../dist/session-ingestor.js'
import { StateMachineEngine } from '../../dist/state-machine.js'
import { OrchestratorStore } from '../../dist/store.js'
import { CLOSED_LOOP_WORKFLOWS, resolveWorkflowByLoopId } from '../../dist/workflows.js'

function resolveWorkflowIdFromFlags(flags = {}, fallback = 'wf-saas-qa-repair') {
  const explicitWorkflow = getFlag(flags, 'workflow')
  if (explicitWorkflow) {
    const resolved = resolveWorkflowByLoopId(String(explicitWorkflow))
    return resolved ? resolved.workflow_id : String(explicitWorkflow)
  }
  const explicitLoop = getFlag(flags, 'loop', 'loop-id', 'loop_id')
  if (explicitLoop) {
    const resolved = resolveWorkflowByLoopId(String(explicitLoop))
    if (!resolved) {
      const validLoops = Object.values(CLOSED_LOOP_WORKFLOWS)
        .map((w) => w.loop_id)
        .join(', ')
      throw new Error(
        `Unknown loop '${explicitLoop}'. Available loops: ${validLoops}`,
      )
    }
    return resolved.workflow_id
  }
  return fallback
}

function getFlag(flags, ...keys) {
  for (const key of keys) {
    if (flags[key] !== undefined && flags[key] !== null && flags[key] !== '') {
      return flags[key]
    }
  }
  return undefined
}

function getExplicitApp(flags = {}) {
  const raw = getFlag(flags, 'app', 'project', 'app-id', 'app_id', 'project-id', 'project_id')
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function resolveApp(flags = {}, ctx = {}) {
  return getExplicitApp(flags) ?? (typeof ctx.app === 'string' && ctx.app.trim() ? ctx.app.trim() : undefined)
}

function resolveRunId(flags = {}, ctx = {}) {
  const raw = getFlag(flags, 'id', 'run', 'run-id', 'run_id') ?? ctx.positionals?.[0]
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : ''
}

function resolveUrl(flags = {}, ctx = {}) {
  const raw = flags.url || flags['dashboard-url'] || flags.dashboard_url || ctx.url
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function resolveExplicitToken(flags = {}, ctx = {}) {
  const raw = flags.token || ctx.token
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function resolveDryRun(flags = {}, ctx = {}) {
  return Boolean(ctx.dryRun || flags['dry-run'] || flags.dryRun || flags.dry_run)
}

function resolveHomeDir() {
  if (process.env.AISAAS_HOME_DIR?.trim()) {
    return process.env.AISAAS_HOME_DIR.trim()
  }
  if (process.env.VITEST) {
    return join(tmpdir(), `aisaas-vitest-home-${process.pid}`)
  }
  return homedir()
}

function resolveStateDir(flags = {}, ctx = {}) {
  const explicit = getFlag(flags, 'state-dir', 'state_dir') ?? ctx.stateDir ?? process.env.AISAAS_PATROL_STATE_DIR
  if (explicit && typeof explicit === 'string' && explicit.trim()) {
    return resolve(ctx.cwd ?? process.cwd(), explicit.trim())
  }
  return join(resolveHomeDir(), '.config', 'aisaas', 'patrol-daemon')
}

function openLocalStore(flags = {}, ctx = {}) {
  const stateDir = resolveStateDir(flags, ctx)
  mkdirSync(stateDir, { recursive: true })
  return new OrchestratorStore(join(stateDir, 'orchestrator.sqlite'))
}

function getClient(flags = {}, ctx = {}, targetEnv) {
  return new DashboardHttpClient({
    baseUrl: resolveUrl(flags, ctx),
    token: resolveExplicitToken(flags, ctx),
    envFilePath: flags['env-file'] || flags.env_file,
    targetEnv: targetEnv ?? getFlag(flags, 'env') ?? ctx.env,
  })
}

function tryGetClient(flags = {}, ctx = {}, targetEnv) {
  try {
    return getClient(flags, ctx, targetEnv)
  } catch (err) {
    if (err instanceof DashboardHttpError && err.code === 'INVALID_CONFIG') {
      return null
    }
    throw err
  }
}

async function postLoopLogsChunks(logs, flags = {}, ctx = {}, targetEnv) {
  const client = getClient(flags, ctx, targetEnv)
  const CHUNK_SIZE = 25
  const accepted = []
  const duplicates = []

  for (let offset = 0; offset < logs.length; offset += CHUNK_SIZE) {
    const chunk = logs.slice(offset, offset + CHUNK_SIZE)
    let data
    try {
      data = await client.requestJson('POST', '/v1/control/loop-logs/batch', { logs: chunk })
    } catch (err) {
      if (err instanceof DashboardHttpError && err.status === 404) {
        data = await client.requestJson('POST', '/v1/control/loop-logs', { logs: chunk })
      } else {
        throw err
      }
    }
    if (Array.isArray(data?.accepted)) {
      accepted.push(...data.accepted.map(String))
    } else {
      accepted.push(...chunk.map((e) => e.log_id).filter(Boolean).map(String))
    }
    if (Array.isArray(data?.duplicates)) {
      duplicates.push(...data.duplicates.map(String))
    }
  }
  return { accepted, duplicates }
}

function normalizeLogsResponse(body) {
  if (Array.isArray(body)) return body
  if (Array.isArray(body?.logs)) return body.logs
  if (Array.isArray(body?.items)) return body.items
  if (Array.isArray(body?.data)) return body.data
  return []
}

const PHASE_ORDER = {
  detect: 1,
  diagnose: 2,
  arbitrate: 3,
  act: 4,
  verify: 5,
  learn: 6,
}

function sortLogsChronologically(logs) {
  if (!Array.isArray(logs) || logs.length <= 1) return [...(logs ?? [])]
  const indexed = logs.map((log, idx) => ({
    log,
    idx,
    ts: log?.created_at ? Date.parse(String(log.created_at)) : Number.NaN,
    phaseRank: PHASE_ORDER[String(log?.phase ?? '')] ?? 0,
  }))
  const first = indexed[0]
  const last = indexed[indexed.length - 1]
  const appearsReversedByTime =
    Number.isFinite(first.ts) && Number.isFinite(last.ts) && first.ts > last.ts
  const appearsReversedByPhase =
    (!Number.isFinite(first.ts) || !Number.isFinite(last.ts) || first.ts === last.ts) &&
    first.phaseRank > last.phaseRank &&
    last.phaseRank > 0

  if (appearsReversedByTime || appearsReversedByPhase) {
    indexed.reverse()
  }
  indexed.sort((a, b) => {
    if (Number.isFinite(a.ts) && Number.isFinite(b.ts) && a.ts !== b.ts) {
      return a.ts - b.ts
    }
    return 0
  })
  return indexed.map((x) => x.log)
}

function resolveLocalLoopsPath(flags = {}, ctx = {}) {
  const cwd = ctx.cwd ?? process.cwd()
  const projectDir = ctx.projectDir ?? cwd
  const explicitFile = getFlag(flags, 'file')
  if (explicitFile) {
    return resolve(cwd, String(explicitFile))
  }
  const home = resolveHomeDir()
  const stateDir = resolveStateDir(flags, ctx)
  const candidates = [
    resolve(projectDir, '.aisaas', 'state', 'loop-logs.jsonl'),
    resolve(cwd, '.aisaas', 'state', 'loop-logs.jsonl'),
    resolve(cwd, '.aisaas', 'state', 'loops.jsonl'),
    join(home, '.config', 'aisaas', 'state', 'loop-logs.jsonl'),
    join(home, '.config', 'aisaas', 'state', 'loops.jsonl'),
    join(stateDir, 'loop-logs.jsonl'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[3]
}

function resolveCliLoopsPath(flags = {}, ctx = {}) {
  const cwd = ctx.cwd ?? process.cwd()
  const projectDir = ctx.projectDir ?? cwd
  const explicitFile = getFlag(flags, 'file')
  if (explicitFile) {
    return resolve(cwd, String(explicitFile))
  }
  const home = resolveHomeDir()
  const candidates = [
    resolve(projectDir, '.aisaas', 'state', 'loop-logs.jsonl'),
    resolve(cwd, '.aisaas', 'state', 'loop-logs.jsonl'),
    resolve(cwd, '.aisaas', 'state', 'loops.jsonl'),
    join(home, '.config', 'aisaas', 'state', 'loop-logs.jsonl'),
    join(home, '.config', 'aisaas', 'state', 'loops.jsonl'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[3]
}

function resolveFrictionLoopsPath(flags = {}, ctx = {}) {
  const cwd = ctx.cwd ?? process.cwd()
  const explicitFrictionFile = getFlag(flags, 'friction-file', 'friction_file', 'frictionFile')
  if (explicitFrictionFile) {
    return resolve(cwd, String(explicitFrictionFile))
  }
  if (process.env.AISAAS_FRICTION_LOG_PATH?.trim()) {
    return resolve(cwd, process.env.AISAAS_FRICTION_LOG_PATH.trim())
  }
  const stateDir = resolveStateDir(flags, ctx)
  return join(stateDir, 'loop-logs.jsonl')
}

function resolveSourceFilter(flags = {}) {
  const raw = getFlag(flags, 'source')
  if (raw === undefined) return 'all'
  const normalized = String(raw).trim().toLowerCase()
  if (normalized === 'all' || normalized === 'cli' || normalized === 'friction') {
    return normalized
  }
  throw new Error(`Invalid --source '${raw}'. Expected one of: all, cli, friction`)
}

function readLocalLoopLogFile(filePath) {
  if (!existsSync(filePath)) return []
  const raw = readFileSync(filePath, 'utf8').trim()
  if (!raw) return []
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  const entries = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object') {
        entries.push(parsed)
      }
    } catch {
      // Gracefully skip malformed JSONL lines
    }
  }
  return entries
}

function filterLoopLogEntries(entries, { app, env, outcome, runId, loopId }) {
  return entries.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false
    if (app) {
      const entryApp = entry.app ?? entry.app_id ?? entry.project_id ?? entry.project
      if (!entryApp || String(entryApp) !== String(app)) return false
    }
    if (env && entry.env && String(entry.env) !== String(env)) return false
    if (outcome && String(entry.outcome ?? '') !== String(outcome)) return false
    if (runId && String(entry.run_id ?? '') !== String(runId)) return false
    if (loopId && String(entry.loop_id ?? '') !== String(loopId)) return false
    return true
  })
}

function buildWorkflowDagPlan({ workflowId, file, cwd, baseCommit = 'HEAD' }) {
  if (file) {
    const abs = resolve(cwd ?? process.cwd(), String(file))
    if (!existsSync(abs)) {
      throw new Error(`DAG file not found: ${abs}`)
    }
    const raw = JSON.parse(readFileSync(abs, 'utf8'))
    const rawNodes = Array.isArray(raw) ? raw : Array.isArray(raw.nodes) ? raw.nodes : raw.tasks
    if (!Array.isArray(rawNodes)) {
      throw new Error(`Invalid DAG file format in ${abs}: expected array or { nodes | tasks }`)
    }
    const nodes = rawNodes.map((n) =>
      n && typeof n === 'object' && !n.base_commit ? { ...n, base_commit: baseCommit } : n,
    )
    const compiled = compileTaskDag(nodes)
    return {
      workflow_id: workflowId,
      loop_id: raw.loop_id ?? null,
      default_autonomy: raw.default_autonomy ?? null,
      l1_skills: [],
      l2_specialists: [],
      ordered_ids: compiled.ordered_ids,
      nodes: [...compiled.nodes.values()],
    }
  }

  const wf = CLOSED_LOOP_WORKFLOWS[workflowId]
  if (!wf) {
    throw new Error(
      `Unknown workflow '${workflowId}'. Available workflows: ${Object.keys(CLOSED_LOOP_WORKFLOWS).join(', ')}`,
    )
  }

  const dagSpecs = wf.steps.map((step, idx) => ({
    task_id: step.step_id,
    role_id: step.role_id,
    step_type: step.step_type,
    depends_on: idx > 0 ? [wf.steps[idx - 1].step_id] : [],
    base_commit: baseCommit,
    write_scope:
      step.phase === 'act' ? [`worktree/${workflowId}/${step.step_id}`] : [],
    verification_criteria:
      step.required_evidence && step.required_evidence.length > 0
        ? `${step.description} [evidence: ${step.required_evidence.join(', ')}]`
        : step.description,
  }))

  const compiled = compileTaskDag(dagSpecs)
  return {
    workflow_id: wf.workflow_id,
    loop_id: wf.loop_id,
    work_order_type: wf.work_order_type,
    default_autonomy: wf.default_autonomy,
    l1_skills: [...wf.l1_skills],
    l2_specialists: [...wf.l2_specialists],
    ordered_ids: compiled.ordered_ids,
    nodes: [...compiled.nodes.values()].map((node, idx) => ({
      ...node,
      phase: wf.steps[idx]?.phase ?? null,
      command_id: wf.steps[idx]?.command_id ?? null,
      skill_id: wf.steps[idx]?.skill_id ?? null,
      required_evidence: wf.steps[idx]?.required_evidence ?? [],
    })),
  }
}

function buildDaemonArgv(flags = {}, ctx = {}) {
  const argv = []
  const interval = getFlag(flags, 'interval', 'interval-seconds', 'interval_seconds')
  if (flags.once) {
    argv.push('--once')
  } else if (interval !== undefined) {
    argv.push('--interval', String(interval))
  }

  const explicitToken = resolveExplicitToken(flags, ctx)
  const mapPairs = [
    ['--smoke-url', getFlag(flags, 'smoke-url', 'smoke_url')],
    ['--autonomy', getFlag(flags, 'autonomy')],
    ['--executor', getFlag(flags, 'executor')],
    ['--agents-config', getFlag(flags, 'agents-config', 'agents_config')],
    ['--app', getExplicitApp(flags)],
    ['--env', getFlag(flags, 'env') ?? ctx.env],
    ['--runner-id', getFlag(flags, 'runner-id', 'runner_id')],
    ['--state-dir', getFlag(flags, 'state-dir', 'state_dir')],
    ['--url', resolveUrl(flags, ctx)],
    ['--token', explicitToken],
    ['--env-file', getFlag(flags, 'env-file', 'env_file')],
    ['--max-items', getFlag(flags, 'max-tasks', 'max_tasks', 'max-items', 'max_items')],
    ['--max-concurrent', getFlag(flags, 'max-concurrent', 'max_concurrent', 'maxConcurrent')],
  ]
  for (const [flagName, value] of mapPairs) {
    if (value !== undefined) {
      argv.push(flagName, String(value))
    }
  }
  if (flags['seed-demo-item'] || flags.seed_demo_item) {
    argv.push('--seed-demo-item')
  }
  if (flags.json || flags.format === 'json' || flags.format === 'jsonl' || ctx.format === 'json' || ctx.format === 'jsonl') {
    argv.push('--json')
  }
  return argv
}

export async function execute(commandId, ctx = {}) {
  const flags = ctx.flags ?? {}
  const cwd = ctx.cwd ?? process.cwd()

  switch (commandId) {
    case 'patrol.plan': {
      const app = String(resolveApp(flags, ctx) ?? 'default')
      const env = String(getFlag(flags, 'env') ?? 'sandbox')
      const workflowId = resolveWorkflowIdFromFlags(flags, 'wf-saas-qa-repair')
      const file = getFlag(flags, 'file')
      const baseCommit = String(getFlag(flags, 'base-commit', 'base_commit') ?? 'HEAD')

      const plan = buildWorkflowDagPlan({ workflowId, file, cwd, baseCommit })
      return {
        command_id: commandId,
        valid: true,
        app,
        project: app,
        env,
        dry_run: resolveDryRun(flags, ctx),
        ...plan,
      }
    }

    case 'patrol.daemon': {
      const env = String(getFlag(flags, 'env') ?? ctx.env ?? 'sandbox')
      if (env === 'local' && !resolveUrl(flags, ctx)) {
        throw new Error('patrol.daemon requires --env sandbox|production (or explicit --url when running against a local mock Control Plane)')
      }
      const argv = buildDaemonArgv(flags, ctx)
      const customRunner = typeof ctx.runDaemonCli === 'function' ? ctx.runDaemonCli : null
      if (customRunner) {
        const exitCode = await customRunner(argv)
        return {
          command_id: commandId,
          status: exitCode === 0 ? 'completed' : 'failed',
          exit_code: exitCode,
          argv,
        }
      }

      const summaries = []
      const isOnce = Boolean(flags.once)
      const isStructuredOut =
        Boolean(flags.json) ||
        flags.format === 'json' ||
        flags.format === 'jsonl' ||
        ctx.format === 'json' ||
        ctx.format === 'jsonl'
      const exitCode = await runDaemonCli(argv, {
        quietStdout: isOnce && isStructuredOut,
        onSummary: (s) => summaries.push(s),
      })
      const lastTick = summaries[summaries.length - 1] ?? null
      return {
        command_id: commandId,
        status: exitCode === 0 ? 'completed' : 'failed',
        exit_code: exitCode,
        argv,
        ...(lastTick ? { tick: lastTick } : {}),
        ...(lastTick?.error ? { error: lastTick.error } : {}),
        ...(ctx.format === 'jsonl' && summaries.length > 0 ? { jsonl_items: summaries } : {}),
      }
    }

    case 'patrol.status': {
      const runId = resolveRunId(flags, ctx)
      const app = getExplicitApp(flags)
      const env = getFlag(flags, 'env') ? String(getFlag(flags, 'env')) : undefined
      const includeTasks = Boolean(flags.tasks)
      const defaultLimit = includeTasks ? 100 : 50
      const rawLimit = Number(getFlag(flags, 'limit') ?? defaultLimit)
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : defaultLimit

      // 1. Check local OrchestratorStore first
      let localRun = null
      let localTasks = []
      const store = openLocalStore(flags, ctx)
      try {
        const sm = new StateMachineEngine(store)
        if (runId) {
          localRun = sm.getRun(runId)
          if (localRun) {
            localTasks = sm.listTasksForRun(runId)
          }
        }
      } finally {
        store.close()
      }

      // Pure local mode: never touch remote Dashboard unless explicit --url was passed
      if (env === 'local' && !resolveUrl(flags, ctx)) {
        const localFile = resolveLocalLoopsPath(flags, ctx)
        const allLocal = readLocalLoopLogFile(localFile)
        const filtered = sortLogsChronologically(
          filterLoopLogEntries(allLocal, { app, env: 'local', runId }),
        ).slice(-limit)
        if (runId && !localRun && filtered.length === 0) {
          return { error: 'run_not_found', run_id: runId }
        }
        const latest = filtered[filtered.length - 1] ?? null
        const workflowId = localRun?.workflow_id ?? latest?.workflow_id ?? null
        const wf = workflowId ? CLOSED_LOOP_WORKFLOWS[workflowId] : null
        const dagNodes = wf
          ? wf.steps.map((step) => {
              const localTask = localTasks.find((t) => t.task_id === `${runId}:${step.step_id}` || t.task_id === step.step_id)
              const stepLogs = filtered.filter((l) => l.step_id === step.step_id)
              const lastStepLog = stepLogs[stepLogs.length - 1] ?? null
              return {
                step_id: step.step_id,
                phase: step.phase,
                role_id: step.role_id,
                outcome: lastStepLog?.outcome ?? localTask?.status ?? 'pending',
                verdict: lastStepLog?.verdict ?? null,
                attempts: Math.max(stepLogs.length, Number(localTask?.attempt_count ?? 0)),
              }
            })
          : []
        return {
          command_id: commandId,
          source: 'local_store',
          run_id: runId || localRun?.run_id || latest?.run_id || null,
          app: app ?? localRun?.project_id ?? latest?.project_id ?? null,
          env: 'local',
          status: localRun?.status ?? latest?.outcome ?? null,
          workflow_id: workflowId,
          include_tasks: includeTasks,
          log_count: filtered.length,
          task_count: localTasks.length || filtered.length,
          phases: [...new Set(filtered.map((l) => l.phase).filter(Boolean))],
          latest_outcome: latest?.outcome ?? localRun?.status ?? null,
          latest_verdict: latest?.verdict ?? null,
          total_duration_ms: filtered.reduce((acc, l) => acc + (Number(l.duration_ms) || 0), 0),
          total_cost_usd: Number(
            filtered.reduce((acc, l) => acc + (Number(l.cost_usd) || 0), 0).toFixed(6),
          ),
          dag_nodes: dagNodes,
          tasks: localTasks.length > 0 ? localTasks : filtered,
          active_locks: [],
          ...(includeTasks ? { recent_loop_logs: filtered } : {}),
        }
      }

      const client = getClient(flags, ctx, env)
      let remoteRunDetail = null
      if (runId) {
        try {
          const detailRes = await client.requestJson('GET', `/v1/control/runs/${encodeURIComponent(runId)}`)
          if (detailRes && detailRes.run) {
            remoteRunDetail = detailRes
          }
        } catch (err) {
          if (!(err instanceof DashboardHttpError && err.status === 404)) {
            throw err
          }
        }
      }

      const params = new URLSearchParams()
      params.set('limit', String(limit))
      if (runId) params.set('run_id', String(runId))
      if (app) params.set('project_id', String(app))
      if (env) params.set('env', String(env))

      const lockParams = new URLSearchParams()
      lockParams.set('active', 'true')
      if (env) lockParams.set('env', String(env))
      if (app) lockParams.set('project_id', String(app))

      const rawLogs = await client.requestJson('GET', `/v1/control/loop-logs?${params.toString()}`)
      const locksRes = await client.requestJson('GET', `/v1/control/locks?${lockParams.toString()}`)
      const allLogs = normalizeLogsResponse(rawLogs)
      const filteredLogs = allLogs.filter((l) => {
        if (runId && String(l.run_id ?? '') !== String(runId)) return false
        if (env && l.env && String(l.env) !== String(env)) return false
        if (app && l.project_id && String(l.project_id) !== String(app)) return false
        return true
      })
      const logs = sortLogsChronologically(filteredLogs)
      const latest = logs[logs.length - 1] ?? null

      const tasks = logs.map((l) => ({
        log_id: l.log_id ?? null,
        run_id: l.run_id ?? (runId || null),
        attempt_id: l.attempt_id ?? null,
        step_id: l.step_id ?? null,
        phase: l.phase ?? null,
        agent_id: l.agent_id ?? null,
        model_profile_id: l.model_profile_id ?? null,
        outcome: l.outcome ?? null,
        verdict: l.verdict ?? null,
        duration_ms: Number(l.duration_ms) || 0,
        tokens_in: Number(l.tokens_in) || 0,
        tokens_out: Number(l.tokens_out) || 0,
        cost_usd: Number(l.cost_usd) || 0,
      }))

      const workflowId =
        remoteRunDetail?.run?.workflow_id ?? localRun?.workflow_id ?? latest?.workflow_id ?? null
      const wf = workflowId ? CLOSED_LOOP_WORKFLOWS[workflowId] : null
      const dagNodes = wf
        ? wf.steps.map((step) => {
            const stepLogs = logs.filter((l) => l.step_id === step.step_id)
            const lastStepLog = stepLogs[stepLogs.length - 1] ?? null
            return {
              step_id: step.step_id,
              phase: step.phase,
              role_id: step.role_id,
              outcome: lastStepLog?.outcome ?? 'pending',
              verdict: lastStepLog?.verdict ?? null,
              attempts: stepLogs.length,
            }
          })
        : []

      return {
        command_id: commandId,
        run_id: runId || remoteRunDetail?.run?.run_id || localRun?.run_id || latest?.run_id || null,
        app:
          app ??
          remoteRunDetail?.run?.project_id ??
          localRun?.project_id ??
          latest?.project_id ??
          null,
        ...(env ? { env } : {}),
        ...(remoteRunDetail?.run?.status || localRun?.status
          ? { run_status: remoteRunDetail?.run?.status ?? localRun?.status }
          : {}),
        workflow_id: workflowId,
        include_tasks: includeTasks,
        log_count: logs.length,
        task_count: tasks.length || (remoteRunDetail?.tasks?.length ?? localTasks.length),
        phases: [...new Set(logs.map((l) => l.phase).filter(Boolean))],
        latest_outcome: latest?.outcome ?? remoteRunDetail?.run?.status ?? localRun?.status ?? null,
        latest_verdict: latest?.verdict ?? remoteRunDetail?.run?.verdict ?? null,
        total_duration_ms:
          logs.length > 0
            ? logs.reduce((acc, l) => acc + (Number(l.duration_ms) || 0), 0)
            : Number(remoteRunDetail?.run?.total_duration_ms ?? 0),
        total_cost_usd:
          logs.length > 0
            ? Number(logs.reduce((acc, l) => acc + (Number(l.cost_usd) || 0), 0).toFixed(6))
            : Number(remoteRunDetail?.run?.total_cost_usd ?? 0),
        dag_nodes: dagNodes,
        tasks: tasks.length > 0 ? tasks : (remoteRunDetail?.tasks ?? localTasks),
        active_locks: locksRes?.locks ?? [],
        recent_loop_logs: logs,
      }
    }

    case 'patrol.run': {
      const app = String(resolveApp(flags, ctx) ?? 'default')
      const env = String(getFlag(flags, 'env') ?? 'sandbox')
      const workflowId = resolveWorkflowIdFromFlags(flags, 'wf-saas-qa-repair')
      const ticketId = getFlag(flags, 'ticket', 'ticket-id', 'ticket_id')
      const dryRun = resolveDryRun(flags, ctx)
      const asyncMode = Boolean(flags.async)
      const runId = `run-${randomUUID().slice(0, 8)}`

      const plan = buildWorkflowDagPlan({ workflowId, cwd })
      const autonomyLevel = String(getFlag(flags, 'autonomy') ?? plan.default_autonomy ?? 'A2')
      const hasWriteSteps = plan.nodes.some((n) => n.phase === 'act')
      const actionKind =
        env === 'production'
          ? 'production_release'
          : hasWriteSteps && autonomyLevel !== 'A1'
            ? 'sandbox_repair'
            : 'diagnose'
      const autonomyDecision = evaluateAutonomyDecision({
        policy: { level: autonomyLevel },
        action_kind: actionKind,
      })

      let persistedStatus = !autonomyDecision.allowed ? 'blocked' : 'queued'
      let displayStatus = !autonomyDecision.allowed
        ? 'awaiting_human_approval'
        : dryRun
          ? 'dry_run_planned'
          : 'queued'
      let executionSummary = null

      let remoteSynced = false
      if (!dryRun) {
        const stateDir = resolveStateDir(flags, ctx)
        const store = openLocalStore(flags, ctx)
        try {
          const sm = new StateMachineEngine(store)
          const registry = new AgentRegistry(store)
          const localLocks = new LocalLockManager(store)
          const loopLog = new LoopLogEmitter({
            store,
            jsonlPath: join(stateDir, 'loop-logs.jsonl'),
          })
          const scheduler = new DagScheduler(store, registry, sm, localLocks)

          const agentsConfigFlag = getFlag(flags, 'agents-config', 'agents_config')
          if (agentsConfigFlag) {
            const absAgents = resolve(cwd, String(agentsConfigFlag))
            if (existsSync(absAgents)) {
              registry.registerFromYamlOrJson(readFileSync(absAgents, 'utf8'))
            }
          }

          sm.createRun({
            run_id: runId,
            workflow_id: plan.workflow_id,
            loop_id: plan.loop_id ?? 'L1_saas_qa_repair',
            project_id: app,
            env,
            ticket_id: ticketId ? String(ticketId) : undefined,
            metadata: {
              autonomy_level: autonomyLevel,
              autonomy_decision: autonomyDecision,
              async: asyncMode,
            },
            actor_id: 'cli:patrol.run',
          })
          sm.transitionRun(runId, 'queued', 'cli_enqueued', 'cli:patrol.run')
          if (!autonomyDecision.allowed) {
            sm.transitionRun(runId, 'blocked', 'awaiting_human_approval', 'cli:patrol.run')
            for (const node of plan.nodes) {
              sm.createTask({
                task_id: `${runId}:${node.task_id}`,
                run_id: runId,
                project_id: app,
                env,
                role_id: node.role_id,
                step_type: node.step_type,
                depends_on: (node.depends_on ?? []).map((dep) => `${runId}:${dep}`),
                base_commit: node.base_commit,
                write_scope: node.write_scope,
                verification_criteria: node.verification_criteria,
                side_effect_kind: node.phase === 'act' ? 'isolated_worktree' : 'read_only',
                initial_status: 'pending',
                actor_id: 'cli:patrol.run',
              })
            }
          } else {
            scheduler.submitDag({
              run_id: runId,
              project_id: app,
              env,
              nodes: plan.nodes.map((node) => ({
                task_id: `${runId}:${node.task_id}`,
                role_id: node.role_id,
                step_type: node.step_type,
                depends_on: (node.depends_on ?? []).map((dep) => `${runId}:${dep}`),
                base_commit: node.base_commit,
                write_scope: node.write_scope,
                verification_criteria: node.verification_criteria,
                side_effect_kind: node.phase === 'act' ? 'isolated_worktree' : 'read_only',
              })),
              actor_id: 'cli:patrol.run',
            })

            const registeredInstances = registry.listInstances()
            const shouldExecuteThroughScheduler =
              !asyncMode &&
              (registeredInstances.length > 0 || typeof ctx.taskExecutor === 'function')

            if (shouldExecuteThroughScheduler) {
              for (const inst of registeredInstances) {
                if (inst.status === 'registered') {
                  registry.probeAgent(inst.agent_id, () => ({
                    healthy: true,
                    reason: 'patrol_run_auto_probe',
                  }))
                }
              }
              executionSummary = await executeQueuedRunWithScheduler({
                store,
                registry,
                stateMachine: sm,
                scheduler,
                localLocks,
                loopLog,
                runId,
                ...(typeof ctx.taskExecutor === 'function'
                  ? { taskExecutor: ctx.taskExecutor }
                  : {}),
                actorId: 'cli:patrol.run',
              })
              persistedStatus = executionSummary.status
              displayStatus = executionSummary.status
            }
          }
        } finally {
          store.close()
        }

        if (env !== 'local' && resolveUrl(flags, ctx)) {
          const client = tryGetClient(flags, ctx, env)
          if (client) {
            try {
              const up = await client.upsertRun({
                run_id: runId,
                project_id: app,
                env,
                workflow_id: plan.workflow_id,
                ...(ticketId ? { ticket_id: String(ticketId) } : {}),
                status: persistedStatus,
                revision: executionSummary ? 4 : !autonomyDecision.allowed ? 3 : 2,
                tasks: plan.nodes.map((node) => ({
                  task_id: `${runId}:${node.task_id}`,
                  role_id: node.role_id,
                  status:
                    persistedStatus === 'completed'
                      ? 'succeeded'
                      : (node.depends_on?.length ?? 0) === 0 && autonomyDecision.allowed
                        ? 'queued'
                        : 'pending',
                  depends_on: (node.depends_on ?? []).map((dep) => `${runId}:${dep}`),
                  write_scope: node.write_scope ?? [],
                  revision: 1,
                })),
              })
              remoteSynced = up.ok
            } catch {
              remoteSynced = false
            }
          }
        }
      }

      return {
        command_id: commandId,
        run_id: runId,
        app,
        project: app,
        env,
        ticket_id: ticketId ? String(ticketId) : null,
        workflow_id: plan.workflow_id,
        loop_id: plan.loop_id,
        status: displayStatus,
        persisted: !dryRun,
        remote_synced: remoteSynced,
        dry_run: dryRun,
        async: asyncMode,
        autonomy_decision: autonomyDecision,
        ordered_ids: plan.ordered_ids,
        step_count: plan.nodes.length,
        ...(executionSummary
          ? {
              executed_tasks: executionSummary.executed_tasks,
              succeeded_tasks: executionSummary.succeeded_tasks,
              failed_tasks: executionSummary.failed_tasks,
            }
          : {}),
      }
    }

    case 'patrol.resume': {
      const runId = resolveRunId(flags, ctx)
      if (!runId) throw new Error('patrol.resume requires --id <run-id> or positional <run-id>')
      const env = String(getFlag(flags, 'env') ?? 'sandbox')
      const store = openLocalStore(flags, ctx)
      let recoveredLeases = []
      let runStatus = 'checkpoint_reconciled'
      let foundLocal = false
      try {
        const sm = new StateMachineEngine(store)
        recoveredLeases = sm.recoverExpiredLeases()
        const run = sm.getRun(runId)
        if (run) {
          foundLocal = true
          if (run.status === 'completed' || run.status === 'canceled') {
            throw new Error(`Cannot resume PipelineRun '${runId}' in terminal state '${run.status}'`)
          }
          const tasks = sm.listTasksForRun(runId)
          const reconciling = tasks.filter((t) => t.status === 'reconciling')
          if (reconciling.length > 0) {
            throw new Error(
              `Cannot resume PipelineRun '${runId}': unresolved reconciling task(s): ${reconciling.map((t) => t.task_id).join(', ')}`,
            )
          }
          if (run.status === 'blocked' || run.status === 'planned') {
            const next = sm.transitionRun(
              runId,
              run.status === 'planned' ? 'queued' : 'running',
              'cli_resumed',
              'cli:patrol.resume',
            )
            runStatus = next.status
          } else {
            runStatus = run.status
          }
        } else if (env === 'local') {
          return { error: 'run_not_found', run_id: runId }
        }
      } finally {
        store.close()
      }

      return {
        command_id: commandId,
        run_id: runId,
        env,
        action: 'resume',
        status: 'checkpoint_reconciled',
        run_status: runStatus,
        found_local: foundLocal,
        recovered_leases: recoveredLeases.length,
        reconcile_expired_leases: true,
        async: Boolean(flags.async),
      }
    }

    case 'patrol.retry': {
      const runId = resolveRunId(flags, ctx)
      const taskId = String(getFlag(flags, 'task', 'task-id', 'task_id') ?? '').trim()
      if (!runId || !taskId) {
        throw new Error('patrol.retry requires --id <run-id> (or positional <run-id>) and --task <task-id>')
      }
      const env = getFlag(flags, 'env') ? String(getFlag(flags, 'env')) : undefined
      const store = openLocalStore(flags, ctx)
      let nextAttemptNo = 1
      let foundTask = false
      try {
        const sm = new StateMachineEngine(store)
        const task = sm.getTask(`${runId}:${taskId}`) ?? sm.getTask(taskId)
        if (task) {
          foundTask = true
          if (task.status === 'succeeded') {
            throw new Error(`Cannot retry already succeeded task '${task.task_id}'`)
          }
          if (task.same_error_streak >= 2) {
            throw new Error(
              `CIRCUIT_BREAKER_TRIPPED: task '${task.task_id}' failed ${task.same_error_streak} times with identical error_signature '${task.last_error_signature ?? 'unknown'}' and zero new evidence`,
            )
          }
          const now = new Date().toISOString()
          nextAttemptNo = task.attempt_count + 1
          const nextRev = task.revision + 1
          store.db
            .prepare(`UPDATE tasks SET status = 'queued', revision = ?, updated_at = ? WHERE task_id = ?`)
            .run(nextRev, now, task.task_id)
          store.appendStateEvent({
            aggregate_type: 'task',
            aggregate_id: task.task_id,
            revision: nextRev,
            from_state: task.status,
            to_state: 'queued',
            fencing_token: task.fencing_token,
            reason_code: 'cli_manual_retry',
            actor_id: 'cli:patrol.retry',
            occurred_at: now,
          })
        } else if (env === 'local') {
          return { error: 'run_not_found', run_id: runId, task_id: taskId }
        }
      } finally {
        store.close()
      }

      return {
        command_id: commandId,
        run_id: runId,
        task_id: taskId,
        action: 'retry',
        status: 'attempt_scheduled',
        found_local: foundTask,
        next_attempt_no: nextAttemptNo,
        attempt_increment: 1,
      }
    }

    case 'patrol.cancel': {
      const runId = resolveRunId(flags, ctx)
      if (!runId) throw new Error('patrol.cancel requires --id <run-id> or positional <run-id>')
      const env = getFlag(flags, 'env') ? String(getFlag(flags, 'env')) : undefined
      const store = openLocalStore(flags, ctx)
      let canceledLocal = false
      let localRun = null
      try {
        const sm = new StateMachineEngine(store)
        localRun = sm.getRun(runId)
        if (localRun) {
          if (localRun.status === 'completed') {
            throw new Error(`Cannot cancel already completed PipelineRun '${runId}'`)
          }
          if (localRun.status !== 'canceled' && localRun.status !== 'failed') {
            for (const task of sm.listTasksForRun(runId)) {
              if (!['succeeded', 'failed', 'canceled', 'skipped'].includes(task.status)) {
                sm.transitionTask(task.task_id, 'canceled', 'run_canceled', 'cli:patrol.cancel')
              }
              store.db.prepare(`DELETE FROM local_locks WHERE owner_task_id = ?`).run(task.task_id)
            }
            localRun = sm.transitionRun(runId, 'canceled', 'cli_cancel_requested', 'cli:patrol.cancel')
          }
          canceledLocal = true
        } else if (env === 'local') {
          return { error: 'run_not_found', run_id: runId }
        }
      } finally {
        store.close()
      }

      let remoteSynced = false
      if (localRun && env !== 'local' && resolveUrl(flags, ctx)) {
        const client = tryGetClient(flags, ctx, env ?? localRun.env)
        if (client) {
          try {
            const up = await client.upsertRun({
              run_id: runId,
              project_id: localRun.project_id,
              env: localRun.env,
              workflow_id: localRun.workflow_id,
              status: 'canceled',
              revision: localRun.revision + 1,
            })
            remoteSynced = up.ok
          } catch {
            remoteSynced = false
          }
        }
      }

      return {
        command_id: commandId,
        run_id: runId,
        action: 'cancel',
        status: canceledLocal ? 'canceled' : 'cancel_requested',
        canceled_local: canceledLocal,
        remote_synced: remoteSynced,
        reconcile_in_flight: true,
      }
    }

    case 'patrol.loops': {
      const app = getExplicitApp(flags)
      const env = getFlag(flags, 'env') ? String(getFlag(flags, 'env')) : undefined
      const outcome = getFlag(flags, 'outcome') ? String(getFlag(flags, 'outcome')) : undefined
      const runId = getFlag(flags, 'run', 'run-id', 'run_id')
      const loopId = getFlag(flags, 'loop', 'loop-id', 'loop_id')
      const rawLimit = Number(getFlag(flags, 'limit') ?? 50)
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 50
      const sync = Boolean(flags.sync)
      const summaryMode = Boolean(flags.summary)
      const verbose = Boolean(flags.verbose)
      const ingestSessions = Boolean(
        flags['ingest-sessions'] || flags.ingest_sessions || flags.ingestSessions,
      )
      const explicitFile = getFlag(flags, 'file')
      const explicitFrictionFile = getFlag(flags, 'friction-file', 'friction_file', 'frictionFile')
      const sourceFilter = resolveSourceFilter(flags)
      const frictionFile = resolveFrictionLoopsPath(flags, ctx)
      const frictionFileFound = existsSync(frictionFile)
      const hasDashboardOverride = Boolean(resolveUrl(flags, ctx))

      if (ingestSessions) {
        if (sync && env === 'local') {
          throw new Error(
            'patrol.loops --ingest-sessions --sync requires --env sandbox or --env production (cannot sync to local)',
          )
        }
        const stateDir = resolveStateDir(flags, ctx)
        const jsonlPath = explicitFile
          ? resolve(cwd, String(explicitFile))
          : join(stateDir, 'loop-logs.jsonl')
        const targetEnv =
          env === 'local' || env === 'sandbox' || env === 'production' ? env : 'production'
        const client = sync ? getClient(flags, ctx, targetEnv) : undefined
        const res = await ingestAndSyncSessionFriction({
          stateDir,
          jsonlPath,
          client,
          sync,
          env: targetEnv,
          agyConversationsDir: ctx.agyConversationsDir,
          agyBrainDir: ctx.agyBrainDir,
          claudeProjectsDir: ctx.claudeProjectsDir,
          codexSessionsDir: ctx.codexSessionsDir,
        })
        return {
          command_id: commandId,
          mode: sync ? 'ingest_and_sync' : 'ingest',
          state_dir: stateDir,
          file: res.jsonl_path,
          cursor_file: res.cursor_path,
          env: targetEnv,
          ingested_count: res.ingested_count,
          sessions_scanned: res.sessions_scanned,
          synced: res.synced,
          duplicates: res.duplicates,
          ...(summaryMode
            ? { summary: summarizeLoopLogs(res.logs, { frictionFileFound: existsSync(res.jsonl_path) }) }
            : {}),
          ...(!summaryMode || verbose ? { logs: res.logs } : {}),
          ...(res.sync_error ? { sync_error: res.sync_error } : {}),
        }
      }

      if (sync) {
        if (env === 'local') {
          throw new Error('patrol.loops --sync requires --env sandbox or --env production (cannot sync to local)')
        }
        if (!env && !hasDashboardOverride) {
          throw new Error('patrol.loops --sync requires explicit --env <sandbox|production>')
        }
        const localFile = resolveLocalLoopsPath(flags, ctx)
        const allLocal = readLocalLoopLogFile(localFile)
        const cursorPath = `${localFile}.synced.json`
        let alreadySynced = new Set()
        if (!explicitFile && existsSync(cursorPath)) {
          try {
            const parsed = JSON.parse(readFileSync(cursorPath, 'utf8'))
            if (Array.isArray(parsed?.synced_ids)) {
              alreadySynced = new Set(parsed.synced_ids.map(String))
            }
          } catch {
            alreadySynced = new Set()
          }
        }

        const filtered = filterLoopLogEntries(allLocal, {
          app,
          outcome,
          runId,
          loopId,
          // When syncing default CLI telemetry file, filter by target env unless an explicit fixture file was given
          env: !explicitFile && env ? env : undefined,
        }).filter((entry) => !entry.log_id || !alreadySynced.has(String(entry.log_id)))
        const batchEntries = flags.limit !== undefined ? filtered.slice(-limit) : filtered
        if (batchEntries.length === 0) {
          return {
            command_id: commandId,
            mode: 'sync',
            source: 'local_jsonl',
            file: localFile,
            env: env ?? 'sandbox',
            synced: 0,
            total_local: 0,
            accepted: [],
            duplicates: [],
            ...(summaryMode ? { summary: summarizeLoopLogs([], { frictionFileFound }) } : {}),
          }
        }
        const batchRes = await postLoopLogsChunks(batchEntries, flags, ctx, env)
        if (!explicitFile && batchRes.accepted.length > 0) {
          try {
            for (const id of [...batchRes.accepted, ...batchRes.duplicates]) {
              alreadySynced.add(String(id))
            }
            const recentIds = [...alreadySynced].slice(-5000)
            writeFileSync(cursorPath, JSON.stringify({ synced_ids: recentIds }, null, 2), 'utf8')
          } catch {
            // ignore non-writable cursor dir
          }
        }
        return {
          command_id: commandId,
          mode: 'sync',
          source: 'local_jsonl',
          file: localFile,
          env: env ?? 'sandbox',
          synced: batchRes.accepted.length,
          total_local: batchEntries.length,
          accepted: batchRes.accepted,
          duplicates: batchRes.duplicates,
          ...(summaryMode ? { summary: summarizeLoopLogs(batchEntries, { frictionFileFound }) } : {}),
        }
      }

      const useRemoteDashboard =
        !explicitFile &&
        (hasDashboardOverride
          ? env !== 'local'
          : !explicitFrictionFile && (env === 'sandbox' || env === 'production'))

      if (useRemoteDashboard) {
        const client = getClient(flags, ctx, env)
        const remoteLimit = summaryMode && flags.limit === undefined ? Math.max(limit, 500) : limit
        const params = new URLSearchParams()
        params.set('limit', String(remoteLimit))
        if (app) params.set('project_id', String(app))
        if (env) params.set('env', env)
        if (outcome) params.set('outcome', outcome)
        if (runId) params.set('run_id', String(runId))
        if (loopId) params.set('loop_id', String(loopId))

        const rawLogs = await client.requestJson('GET', `/v1/control/loop-logs?${params.toString()}`)
        const normalized = normalizeLogsResponse(rawLogs)
        const frictionRaw = frictionFileFound ? readLocalLoopLogFile(frictionFile) : []
        const merged = mergeAndDedupeLoopLogs({
          cliEntries: normalized,
          frictionEntries: frictionRaw,
          sourceFilter,
        })
        const filtered = filterLoopLogEntries(merged.entries, { app, env, outcome, runId, loopId })
        const ordered =
          normalized.length > 0 && frictionRaw.length > 0
            ? sortLogsChronologically(filtered)
            : filtered
        const logs =
          summaryMode && flags.limit === undefined ? ordered : ordered.slice(-limit)
        return {
          command_id: commandId,
          mode: 'read',
          source: 'dashboard',
          source_filter: sourceFilter,
          friction_file: frictionFile,
          env: env ?? 'sandbox',
          app: app ? String(app) : null,
          count: logs.length,
          ...(summaryMode
            ? {
                summary: summarizeLoopLogs(logs, {
                  frictionFileFound,
                  originOverrides: merged.originMap,
                }),
              }
            : {}),
          ...(!summaryMode || verbose ? { logs } : {}),
        }
      }

      const localFile = resolveCliLoopsPath(flags, ctx)
      const sameFile = resolve(localFile) === resolve(frictionFile)
      const cliRaw =
        sameFile && !explicitFile
          ? []
          : readLocalLoopLogFile(localFile)
      const frictionRaw =
        sameFile && explicitFile && !explicitFrictionFile
          ? []
          : frictionFileFound
            ? readLocalLoopLogFile(frictionFile)
            : []

      const merged = mergeAndDedupeLoopLogs({
        cliEntries: cliRaw,
        frictionEntries: frictionRaw,
        sourceFilter,
      })
      const filtered = filterLoopLogEntries(merged.entries, {
        app,
        env: env && env !== 'local' ? env : undefined,
        outcome,
        runId,
        loopId,
      })
      const ordered =
        cliRaw.length > 0 && frictionRaw.length > 0 ? sortLogsChronologically(filtered) : filtered
      const targetLogs =
        summaryMode && flags.limit === undefined ? ordered : ordered.slice(-limit)
      return {
        command_id: commandId,
        mode: 'read',
        source: 'local_jsonl',
        source_filter: sourceFilter,
        file: localFile,
        friction_file: frictionFile,
        exists: existsSync(localFile),
        env: env ?? 'local',
        app: app ? String(app) : null,
        count: targetLogs.length,
        ...(summaryMode
          ? {
              summary: summarizeLoopLogs(targetLogs, {
                frictionFileFound,
                originOverrides: merged.originMap,
              }),
            }
          : {}),
        ...(!summaryMode || verbose ? { logs: targetLogs } : {}),
      }
    }

    default:
      throw new Error(`Unknown patrol pipeline command: ${commandId}`)
  }
}
