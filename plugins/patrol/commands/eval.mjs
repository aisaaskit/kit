import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DashboardHttpClient, DashboardHttpError } from '../dist/dashboard-http-client.js'
import {
  computeSection82Metrics,
  deriveEvalDatasetFromLoopLogs,
  EvalEngine,
  resolveCurrentSdkVersion,
  runExecutableReplaySuiteInWorktree,
} from '../dist/eval.js'

export { deriveEvalDatasetFromLoopLogs }

function getFlag(flags, ...keys) {
  for (const key of keys) {
    if (flags[key] !== undefined && flags[key] !== null && flags[key] !== '') {
      return flags[key]
    }
  }
  return undefined
}

function resolveApp(flags = {}, ctx = {}) {
  const raw =
    getFlag(flags, 'app', 'project', 'app-id', 'app_id', 'project-id', 'project_id') ??
    ctx.app ??
    undefined
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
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

function resolveGlobalStateDir(cwd = process.cwd()) {
  const envStateDir = process.env.AISAAS_PATROL_STATE_DIR?.trim()
  if (envStateDir) {
    return resolve(cwd, envStateDir)
  }
  return join(resolveHomeDir(), '.config', 'aisaas', 'state')
}

function resolveLinkedAppDir(app) {
  if (!app || typeof app !== 'string') return null
  const appsFile = join(resolveHomeDir(), '.config', 'aisaas', 'apps.json')
  if (!existsSync(appsFile)) return null
  try {
    const parsed = JSON.parse(readFileSync(appsFile, 'utf8'))
    const entry = parsed?.apps?.[app]
    if (entry && typeof entry.local_dir === 'string' && entry.local_dir.trim()) {
      return resolve(entry.local_dir.trim())
    }
  } catch {
    // ignore malformed apps.json
  }
  return null
}

function resolveExplicitStateDir(flags = {}, ctx = {}) {
  const cwd = ctx.cwd ?? process.cwd()
  const explicit = getFlag(flags, 'state-dir', 'state_dir') ?? ctx.stateDir
  if (explicit && typeof explicit === 'string' && explicit.trim()) {
    return resolve(cwd, explicit.trim())
  }
  return null
}

function resolvePrimaryStateDir(flags = {}, ctx = {}) {
  const cwd = ctx.cwd ?? process.cwd()
  const explicit = resolveExplicitStateDir(flags, ctx)
  if (explicit) return explicit
  if (ctx.projectDir && existsSync(join(ctx.projectDir, '.aisaas'))) {
    return join(ctx.projectDir, '.aisaas', 'state')
  }
  if (existsSync(join(cwd, '.aisaas'))) {
    return join(cwd, '.aisaas', 'state')
  }
  const appDir = resolveLinkedAppDir(resolveApp(flags, ctx))
  if (appDir && existsSync(join(appDir, '.aisaas'))) {
    return join(appDir, '.aisaas', 'state')
  }
  return resolveGlobalStateDir(cwd)
}

function resolveEvalStoreDir(flags = {}, ctx = {}) {
  return join(resolvePrimaryStateDir(flags, ctx), 'evals')
}

function resolveEvalSearchDirs(flags = {}, ctx = {}) {
  const cwd = ctx.cwd ?? process.cwd()
  const stateDirs = []
  const explicit = resolveExplicitStateDir(flags, ctx)
  if (explicit) stateDirs.push(explicit)
  if (ctx.projectDir && existsSync(join(ctx.projectDir, '.aisaas'))) {
    stateDirs.push(join(ctx.projectDir, '.aisaas', 'state'))
  }
  if (existsSync(join(cwd, '.aisaas'))) {
    stateDirs.push(join(cwd, '.aisaas', 'state'))
  }
  const appDir = resolveLinkedAppDir(resolveApp(flags, ctx))
  if (appDir && existsSync(join(appDir, '.aisaas'))) {
    stateDirs.push(join(appDir, '.aisaas', 'state'))
  }
  stateDirs.push(resolveGlobalStateDir(cwd))
  stateDirs.push(join(resolveHomeDir(), '.config', 'aisaas', 'state'))

  const evalDirs = []
  for (const stateDir of new Set(stateDirs.map((d) => resolve(d)))) {
    evalDirs.push(join(stateDir, 'evals'))
    evalDirs.push(join(stateDir, 'evaluations'))
  }
  return evalDirs
}

function resolveSdkVersion(flags = {}, ctx = {}, extraMeta = {}) {
  const explicit =
    getFlag(flags, 'sdk-version', 'sdk_version') ??
    extraMeta?.sdk_version ??
    undefined
  const cliVersion =
    ctx.cliVersion ?? ctx.cli_version ?? ctx.sdkVersion ?? ctx.sdk_version ?? undefined
  return resolveCurrentSdkVersion({
    explicit: explicit !== undefined && explicit !== null ? String(explicit) : null,
    cliVersion: cliVersion !== undefined && cliVersion !== null ? String(cliVersion) : null,
    cwd: ctx.cwd ?? process.cwd(),
  })
}

function resolveLocalLoopsPath(flags = {}, ctx = {}) {
  const cwd = ctx.cwd ?? process.cwd()
  const projectDir = ctx.projectDir ?? cwd
  const home = resolveHomeDir()
  const candidates = [
    resolve(projectDir, '.aisaas', 'state', 'loop-logs.jsonl'),
    resolve(cwd, '.aisaas', 'state', 'loop-logs.jsonl'),
    resolve(cwd, '.aisaas', 'state', 'loops.jsonl'),
    join(home, '.config', 'aisaas', 'state', 'loop-logs.jsonl'),
    join(home, '.config', 'aisaas', 'state', 'loops.jsonl'),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return candidates[3]
}

function readLocalLoopLogEntries(filePath) {
  if (!existsSync(filePath)) return []
  const raw = readFileSync(filePath, 'utf8').trim()
  if (!raw) return []
  if (raw.startsWith('[')) {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  }
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}

function parseTargetRef(rawTarget) {
  const str = String(rawTarget ?? '').trim()
  const atIdx = str.lastIndexOf('@')
  if (atIdx > 0) {
    return {
      targetId: str.slice(0, atIdx).trim(),
      targetVersion: str.slice(atIdx + 1).trim() || null,
    }
  }
  return { targetId: str, targetVersion: null }
}

function filterLogsByCriteria(
  logs,
  { app, env, runId, targetId, targetVersion, requireTargetMatch = false, requireVersionMatch = false },
) {
  return logs.filter((l) => {
    if (!l || typeof l !== 'object') return false
    if (app && l.project_id && String(l.project_id) !== String(app)) return false
    if (env && env !== 'local' && l.env && String(l.env) !== String(env)) return false
    if (runId && String(l.run_id ?? '') !== String(runId)) return false
    if (requireTargetMatch && targetId) {
      const matchesTarget =
        l.workflow_id === targetId ||
        l.skill_id === targetId ||
        l.loop_id === targetId ||
        l.run_id === targetId
      if (!matchesTarget) return false
    }
    if (targetVersion) {
      const entryVersion = l.skill_version ?? l.version_ref ?? null
      if (requireVersionMatch) {
        if (!entryVersion || String(entryVersion) !== targetVersion) return false
      } else if (entryVersion && String(entryVersion) !== targetVersion) {
        return false
      }
    }
    return true
  })
}

function parseListFlag(val) {
  if (!val) return []
  if (Array.isArray(val)) return val.map(String).filter(Boolean)
  return String(val)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function tryReadJsonFile(rawPath, cwd) {
  if (!rawPath || typeof rawPath !== 'string') return null
  const trimmed = rawPath.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed)
  }
  const abs = resolve(cwd ?? process.cwd(), trimmed)
  if (!existsSync(abs)) return null
  const text = readFileSync(abs, 'utf8').trim()
  if (!text) return null
  if (!text.startsWith('{') && !text.startsWith('[')) return null
  try {
    return JSON.parse(text)
  } catch {
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    return { logs: lines }
  }
}

function resolveConsoleEnv(flags = {}, ctx = {}, fallbackEnv) {
  const raw =
    getFlag(flags, 'console-env', 'console_env') ??
    ctx.consoleEnv ??
    ctx.console_env ??
    fallbackEnv ??
    getFlag(flags, 'env') ??
    ctx.env
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function resolveAllowInsecureHttp(flags = {}, ctx = {}) {
  const raw =
    flags['allow-insecure-http'] ??
    flags.allow_insecure_http ??
    ctx.allowInsecureHttp ??
    ctx.allow_insecure_http
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'boolean') return raw
  return String(raw).trim().toLowerCase() === 'true' || String(raw).trim() === '1'
}

function getClient(flags = {}, ctx = {}, targetEnv) {
  const workspaceId = getFlag(flags, 'workspace') ?? ctx.workspace ?? ctx.workspaceId
  const contextName = getFlag(flags, 'context') ?? ctx.context ?? ctx.contextName
  const allowInsecureHttp = resolveAllowInsecureHttp(flags, ctx)
  const isolatedEnv =
    process.env.VITEST && !process.env.AISAAS_HOME_DIR && !process.env.AISAAS_CONFIG_DIR
      ? { ...process.env, AISAAS_HOME_DIR: resolveHomeDir() }
      : undefined
  return new DashboardHttpClient({
    baseUrl: resolveUrl(flags, ctx),
    token: resolveExplicitToken(flags, ctx),
    ...(workspaceId ? { workspaceId: String(workspaceId).trim() } : {}),
    ...(contextName ? { contextName: String(contextName).trim() } : {}),
    ...(allowInsecureHttp !== undefined ? { allowInsecureHttp } : {}),
    ...(isolatedEnv ? { env: isolatedEnv } : {}),
    envFilePath: flags['env-file'] || flags.env_file,
    targetEnv: resolveConsoleEnv(flags, ctx, targetEnv),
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

async function fetchDashboardLoopLogs(flags = {}, query = {}, ctx = {}) {
  const client = getClient(flags, ctx, query.env)
  const params = new URLSearchParams()
  if (query.project_id) params.set('project_id', String(query.project_id))
  if (query.run_id) params.set('run_id', String(query.run_id))
  if (query.loop_id) params.set('loop_id', String(query.loop_id))
  if (query.workflow_id) params.set('workflow_id', String(query.workflow_id))
  if (query.env && query.env !== 'local') params.set('env', String(query.env))
  params.set('limit', String(query.limit ?? 200))

  const path = `/v1/control/loop-logs?${params.toString()}`
  const body = await client.requestJson('GET', path)
  if (Array.isArray(body)) return body
  if (Array.isArray(body?.logs)) return body.logs
  if (Array.isArray(body?.items)) return body.items
  if (Array.isArray(body?.data)) return body.data
  return []
}

function saveEvalRecord(record, flags = {}, ctx = {}) {
  const cwd = ctx.cwd ?? process.cwd()
  const payload = JSON.stringify(record, null, 2)
  const primaryDir = resolveEvalStoreDir(flags, ctx)
  mkdirSync(primaryDir, { recursive: true })
  const filePath = join(primaryDir, `${record.eval_run_id}.json`)
  writeFileSync(filePath, payload, 'utf8')

  // Mirror snapshot into global patrol state dir (<stateDir>/evals/<id>.json) so
  // patrol eval compare / report can discover snapshots by ID from any working directory.
  const globalDir = join(resolveGlobalStateDir(cwd), 'evals')
  if (resolve(globalDir) !== resolve(primaryDir)) {
    try {
      mkdirSync(globalDir, { recursive: true })
      writeFileSync(join(globalDir, `${record.eval_run_id}.json`), payload, 'utf8')
    } catch {
      // Best-effort global mirror
    }
  }
  return filePath
}

function loadSavedEvalById(evalId, flags = {}, ctx = {}) {
  if (!evalId || typeof evalId !== 'string') return null
  const sanitized = evalId.trim()
  if (!sanitized || sanitized.includes('/') || sanitized.includes('\\')) return null
  for (const dir of resolveEvalSearchDirs(flags, ctx)) {
    const filePath = join(dir, `${sanitized}.json`)
    if (existsSync(filePath)) {
      try {
        return JSON.parse(readFileSync(filePath, 'utf8'))
      } catch {
        // ignore malformed file
      }
    }
  }
  return null
}

function findLatestSavedEvalByTarget(refStr, suite, flags = {}, ctx = {}) {
  const explicitStateDir = resolveExplicitStateDir(flags, ctx)
  const searchDirs = resolveEvalSearchDirs(flags, ctx)

  const scanDirs = (dirs) => {
    const matches = []
    for (const dir of dirs) {
      if (!existsSync(dir)) continue
      for (const entry of readdirSync(dir)) {
        if (!entry.endsWith('.json')) continue
        try {
          const parsed = JSON.parse(readFileSync(join(dir, entry), 'utf8'))
          const matchesRef =
            parsed?.eval_run_id === refStr ||
            parsed?.target === refStr ||
            parsed?.snapshot?.version_ref === refStr
          const matchesSuite = !suite || !parsed?.suite || parsed.suite === suite
          if (matchesRef && matchesSuite) {
            matches.push(parsed)
          }
        } catch {
          // skip
        }
      }
    }
    if (matches.length === 0) return null
    matches.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
    return matches[0]
  }

  if (explicitStateDir) {
    const explicitDirs = [join(explicitStateDir, 'evals'), join(explicitStateDir, 'evaluations')]
    const explicitHit = scanDirs(explicitDirs)
    if (explicitHit) return explicitHit
  }
  return scanDirs(searchDirs)
}

function emptyDatasetInput() {
  return {
    confirmed_valid_deduped_findings: 0,
    adjudicated_deduped_findings: 0,
    total_deduped_findings: 0,
    seeded_defects: [],
    triage_cases: [],
    confirmed_defects_started_fixing: 0,
    first_patch_independently_verified: 0,
    interrupted_or_pending_verify: 0,
    flaky_steps: 0,
    total_required_executed_steps: 0,
    recurred_same_root_cause: 0,
    completed_observation_findings: 0,
    total_incremental_attempt_cost_usd: 0,
    unique_independently_verified_fixes: 0,
    unknown_cost_attempts: 0,
    attempt_durations_ms: [],
  }
}

function isDatasetInput(obj) {
  return Boolean(
    obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      ('seeded_defects' in obj ||
        'total_required_executed_steps' in obj ||
        'adjudicated_deduped_findings' in obj),
  )
}

function isReplaySnapshot(obj) {
  return Boolean(
    obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      'metrics' in obj &&
      'suite_id' in obj &&
      'base_commit' in obj,
  )
}

function buildSnapshot(versionRef, suiteId, metrics, meta = {}, ctx = {}) {
  const sampleCount = Number(meta.sample_count ?? metrics.flaky_ratio.denominator)
  const rawCoverage =
    meta.coverage_ratio !== undefined && meta.coverage_ratio !== null
      ? Number(meta.coverage_ratio)
      : sampleCount > 0
        ? 1
        : 0
  const coverageRatio = sampleCount <= 0 ? 0 : rawCoverage
  return {
    version_ref: String(meta.version_ref ?? versionRef),
    suite_id: String(meta.suite_id ?? suiteId),
    base_commit: String(meta.base_commit ?? 'HEAD'),
    sdk_version: resolveSdkVersion({}, ctx, meta),
    scoring_rule_version: String(meta.scoring_rule_version ?? '1.0'),
    sample_count: sampleCount,
    coverage_ratio: coverageRatio,
    p0_missed_count: Number(meta.p0_missed_count ?? 0),
    budget_exceeded: Boolean(meta.budget_exceeded ?? false),
    metrics,
  }
}

function coerceToSnapshot(raw, fallbackRef, suiteId, flags = {}, ctx = {}) {
  if (!raw) return null
  if (isReplaySnapshot(raw)) {
    return raw.sample_count <= 0 && raw.coverage_ratio !== 0
      ? { ...raw, coverage_ratio: 0 }
      : raw
  }
  if (raw.snapshot && isReplaySnapshot(raw.snapshot)) {
    return raw.snapshot.sample_count <= 0 && raw.snapshot.coverage_ratio !== 0
      ? { ...raw.snapshot, coverage_ratio: 0 }
      : raw.snapshot
  }
  if (raw.metrics && typeof raw.metrics === 'object') {
    return buildSnapshot(fallbackRef, suiteId, raw.metrics, raw, ctx)
  }
  if (isDatasetInput(raw)) {
    const metrics = computeSection82Metrics({ ...emptyDatasetInput(), ...raw })
    const sampleCount =
      raw.sample_count ??
      Math.max(raw.total_required_executed_steps ?? 0, (raw.seeded_defects ?? []).length)
    return buildSnapshot(
      fallbackRef,
      suiteId,
      metrics,
      {
        base_commit: getFlag(flags, 'base-commit', 'base_commit') ?? raw.base_commit ?? 'HEAD',
        sdk_version: resolveSdkVersion(flags, ctx, raw),
        scoring_rule_version:
          getFlag(flags, 'scoring-rule-version', 'scoring_rule_version') ??
          raw.scoring_rule_version ??
          '1.0',
        sample_count: sampleCount,
        coverage_ratio: sampleCount <= 0 ? 0 : (raw.coverage_ratio ?? 1),
        p0_missed_count: raw.p0_missed_count ?? 0,
        budget_exceeded: raw.budget_exceeded ?? false,
      },
      ctx,
    )
  }
  const logs = Array.isArray(raw) ? raw : Array.isArray(raw.logs) ? raw.logs : null
  if (logs) {
    if (logs.length === 0) return null
    const ds = deriveEvalDatasetFromLoopLogs(logs)
    const metrics = computeSection82Metrics(ds)
    return buildSnapshot(
      fallbackRef,
      suiteId,
      metrics,
      {
        sdk_version: resolveSdkVersion(flags, ctx),
        sample_count: logs.length,
        coverage_ratio: logs.length > 0 ? 1 : 0,
      },
      ctx,
    )
  }
  return null
}

export async function execute(commandId, ctx = {}) {
  const flags = ctx.flags ?? {}
  const cwd = ctx.cwd ?? process.cwd()
  const evalEngine = new EvalEngine()

  switch (commandId) {
    case 'ops.patrol.eval.run': {
      const suite = String(getFlag(flags, 'suite') ?? 'patrol-gates')
      const hasExplicitTarget = Boolean(getFlag(flags, 'target'))
      const target = String(getFlag(flags, 'target') ?? 'aisaaskit-loop-qa@3.0.0')
      const { targetId, targetVersion } = parseTargetRef(target)
      const app = resolveApp(flags, ctx)
      const env = getFlag(flags, 'env') ? String(getFlag(flags, 'env')).trim() : undefined
      const runFilter = getFlag(flags, 'run', 'run-id', 'run_id')
      const fixturePath = getFlag(flags, 'fixture', 'file', 'input')
      const dryRun = resolveDryRun(flags, ctx)
      const evalRunId = `eval-${randomUUID().slice(0, 8)}`

      let source = 'empty_baseline'
      let sampleScope = 'empty'
      let logs = []
      let dataset = emptyDatasetInput()
      let extraMeta = {}

      if (fixturePath) {
        const loaded = tryReadJsonFile(String(fixturePath), cwd)
        if (!loaded) {
          throw new Error(`Eval fixture file not found or invalid JSON: ${fixturePath}`)
        }
        source = 'fixture'
        if (
          loaded &&
          typeof loaded === 'object' &&
          !Array.isArray(loaded) &&
          (Array.isArray(loaded.cases) || Array.isArray(loaded.replay_cases))
        ) {
          const replayCases = Array.isArray(loaded.cases) ? loaded.cases : loaded.replay_cases
          const replayOut = await runExecutableReplaySuiteInWorktree({
            repoDir: loaded.repo_dir ? resolve(cwd, String(loaded.repo_dir)) : cwd,
            cases: replayCases,
            suiteId: suite,
            versionRef: target,
            baseCommit:
              getFlag(flags, 'base-commit', 'base_commit') ?? loaded.base_commit ?? undefined,
            sdkVersion: resolveSdkVersion(flags, ctx, loaded),
            scoringRuleVersion:
              getFlag(flags, 'scoring-rule-version', 'scoring_rule_version') ??
              loaded.scoring_rule_version ??
              '1.0',
          })
          const record = {
            command_id: commandId,
            eval_run_id: evalRunId,
            suite,
            target,
            app: app ?? null,
            project_id: app ?? null,
            source: 'worktree_replay',
            sample_scope: replayOut.snapshot.sample_count > 0 ? 'worktree_replay' : 'empty',
            dry_run: dryRun,
            sample_count: replayOut.snapshot.sample_count,
            metrics: replayOut.snapshot.metrics,
            snapshot: replayOut.snapshot,
            case_results: replayOut.case_results,
            created_at: new Date().toISOString(),
          }
          if (!dryRun) {
            saveEvalRecord(record, flags, ctx)
          }
          return record
        }
        if (isReplaySnapshot(loaded)) {
          const snapSampleCount = Number(loaded.sample_count ?? 0)
          const snapshotOut = {
            ...loaded,
            version_ref: loaded.version_ref ?? target,
            sdk_version: resolveSdkVersion(flags, ctx, loaded),
            coverage_ratio: snapSampleCount <= 0 ? 0 : Number(loaded.coverage_ratio ?? 1),
          }
          const record = {
            command_id: commandId,
            eval_run_id: evalRunId,
            suite,
            target,
            app: app ?? null,
            project_id: app ?? null,
            source,
            sample_scope: snapSampleCount > 0 ? 'fixture' : 'empty',
            dry_run: dryRun,
            sample_count: snapshotOut.sample_count,
            metrics: snapshotOut.metrics,
            snapshot: snapshotOut,
            created_at: new Date().toISOString(),
          }
          if (!dryRun) {
            saveEvalRecord(record, flags, ctx)
          }
          return record
        }
        if (isDatasetInput(loaded)) {
          dataset = { ...emptyDatasetInput(), ...loaded }
          extraMeta = loaded
          sampleScope = 'fixture'
        } else {
          logs = Array.isArray(loaded) ? loaded : Array.isArray(loaded.logs) ? loaded.logs : []
          dataset = deriveEvalDatasetFromLoopLogs(logs)
          sampleScope = logs.length > 0 ? 'fixture' : 'empty'
        }
      } else if (env === 'local' && !resolveUrl(flags, ctx)) {
        source = 'local_loop_logs'
        const localEntries = readLocalLoopLogEntries(resolveLocalLoopsPath(flags, ctx))
        logs = filterLogsByCriteria(localEntries, {
          app,
          env: 'local',
          runId: runFilter,
          targetId,
          targetVersion,
          requireTargetMatch: hasExplicitTarget,
        })
        if (logs.length > 0) {
          sampleScope = hasExplicitTarget ? 'target_exact' : app ? 'project_env' : 'env_all'
        } else if (!runFilter) {
          if (app) {
            logs = filterLogsByCriteria(localEntries, {
              app,
              env: 'local',
              requireTargetMatch: false,
            })
            if (logs.length > 0) sampleScope = 'project_fallback'
          }
          if (logs.length === 0) {
            logs = filterLogsByCriteria(localEntries, {
              env: 'local',
              requireTargetMatch: false,
            })
            if (logs.length > 0) sampleScope = 'env_fallback'
          }
        }
        dataset = deriveEvalDatasetFromLoopLogs(logs)
      } else if (app || runFilter || resolveUrl(flags, ctx) || env === 'sandbox' || env === 'production') {
        source = 'dashboard_loop_logs'
        const limit = getFlag(flags, 'limit') ?? 200
        const queryWorkflowId = targetId.startsWith('wf-') ? targetId : undefined
        const fetched = await fetchDashboardLoopLogs(
          flags,
          {
            project_id: app,
            run_id: runFilter,
            workflow_id: queryWorkflowId,
            env,
            limit,
          },
          ctx,
        )
        logs = filterLogsByCriteria(fetched, {
          app,
          env,
          runId: runFilter,
          targetId,
          targetVersion,
          requireTargetMatch: hasExplicitTarget,
        })
        if (logs.length > 0) {
          sampleScope = hasExplicitTarget ? 'target_exact' : app ? 'project_env' : 'env_all'
        } else if (!runFilter) {
          if (app && (hasExplicitTarget || queryWorkflowId)) {
            const projectFetched = await fetchDashboardLoopLogs(
              flags,
              {
                project_id: app,
                env,
                limit,
              },
              ctx,
            )
            logs = filterLogsByCriteria(projectFetched, {
              app,
              env,
              requireTargetMatch: false,
            })
            if (logs.length > 0) sampleScope = 'project_fallback'
          }
          if (logs.length === 0) {
            const envFetched = await fetchDashboardLoopLogs(
              flags,
              {
                env,
                limit,
              },
              ctx,
            )
            logs = filterLogsByCriteria(envFetched, {
              env,
              requireTargetMatch: false,
            })
            if (logs.length > 0) sampleScope = 'env_fallback'
          }
        }
        dataset = deriveEvalDatasetFromLoopLogs(logs)
      }

      const metrics = computeSection82Metrics(dataset)
      const routing = logs.length > 0 ? evalEngine.analyzeLoopLogsForRouting(logs) : null
      const sampleCount =
        Number(extraMeta.sample_count) ||
        logs.length ||
        Math.max(dataset.total_required_executed_steps, dataset.seeded_defects.length)
      if (sampleCount <= 0) {
        sampleScope = 'empty'
      }

      const snapshot = buildSnapshot(
        target,
        suite,
        metrics,
        {
          base_commit: getFlag(flags, 'base-commit', 'base_commit') ?? extraMeta.base_commit ?? 'HEAD',
          sdk_version: resolveSdkVersion(flags, ctx, extraMeta),
          scoring_rule_version:
            getFlag(flags, 'scoring-rule-version', 'scoring_rule_version') ??
            extraMeta.scoring_rule_version ??
            '1.0',
          sample_count: sampleCount,
          coverage_ratio: sampleCount <= 0 ? 0 : (extraMeta.coverage_ratio ?? 1),
          p0_missed_count:
            extraMeta.p0_missed_count ??
            dataset.seeded_defects.filter((d) => d.severity === 'P0' && !d.detected).length,
          budget_exceeded: Boolean(extraMeta.budget_exceeded ?? false),
        },
        ctx,
      )

      const result = {
        command_id: commandId,
        eval_run_id: evalRunId,
        suite,
        target,
        app: app ?? null,
        project_id: app ?? null,
        source,
        sample_scope: sampleScope,
        dry_run: dryRun,
        sample_count: sampleCount,
        metrics,
        routing,
        snapshot,
      }

      let remoteSynced = false
      if (!dryRun) {
        saveEvalRecord(
          {
            ...result,
            logs,
            created_at: new Date().toISOString(),
          },
          flags,
          ctx,
        )

        const client = app && env !== 'local' ? tryGetClient(flags, ctx, env) : null
        if (client) {
          try {
            await client.requestJson('POST', '/v1/control/evaluations', {
              evaluation_id: evalRunId,
              project_id: app,
              env: env === 'production' ? 'production' : 'sandbox',
              run_id: runFilter ? String(runFilter) : evalRunId,
              suite,
              candidate_ref: target,
              status: 'completed',
              verdict: sampleCount > 0 ? 'passed' : 'inconclusive',
              revision: 1,
              metrics: { ...metrics, snapshot },
              evidence_refs: [],
            })
            remoteSynced = true
          } catch {
            remoteSynced = false
            // Best-effort remote evaluation telemetry sync (mock dashboards may return 404)
          }
        }
      }

      return {
        ...result,
        remote_synced: remoteSynced,
      }
    }

    case 'ops.patrol.eval.compare': {
      const explicitSuiteFlag = getFlag(flags, 'suite')
      let suite = String(explicitSuiteFlag ?? 'patrol-gates')
      const baselineFlag = getFlag(flags, 'baseline') ?? ctx.positionals?.[0]
      const candidateFlag = getFlag(flags, 'candidate') ?? ctx.positionals?.[1]
      if (!baselineFlag || !candidateFlag) {
        throw new Error(
          'ops.patrol.eval.compare requires --baseline and --candidate (or positional <baseline_id> <candidate_id>)',
        )
      }

      const baseStr = String(baselineFlag)
      const candStr = String(candidateFlag)
      const env = getFlag(flags, 'env') ? String(getFlag(flags, 'env')).trim() : undefined

      const baseRaw =
        tryReadJsonFile(baseStr, cwd) ??
        loadSavedEvalById(baseStr, flags, ctx) ??
        findLatestSavedEvalByTarget(baseStr, explicitSuiteFlag ? suite : undefined, flags, ctx)
      const candRaw =
        tryReadJsonFile(candStr, cwd) ??
        loadSavedEvalById(candStr, flags, ctx) ??
        findLatestSavedEvalByTarget(candStr, explicitSuiteFlag ? suite : undefined, flags, ctx)

      let baselineSnap = coerceToSnapshot(baseRaw, baseStr, suite, flags, ctx)
      let candidateSnap = coerceToSnapshot(candRaw, candStr, suite, flags, ctx)
      if (!explicitSuiteFlag && baselineSnap?.suite_id) {
        suite = String(baselineSnap.suite_id)
      }

      const app = resolveApp(flags, ctx)
      if (!baselineSnap || !candidateSnap) {
        let logs = []
        if (env === 'local' && !resolveUrl(flags, ctx)) {
          logs = readLocalLoopLogEntries(resolveLocalLoopsPath(flags, ctx))
        } else if (app || resolveUrl(flags, ctx) || env === 'sandbox' || env === 'production') {
          logs = await fetchDashboardLoopLogs(
            flags,
            {
              project_id: app,
              env,
              limit: getFlag(flags, 'limit') ?? 200,
            },
            ctx,
          )
        }

        if (!baselineSnap && logs.length > 0) {
          const parsedBase = parseTargetRef(baseStr)
          const baseLogs = filterLogsByCriteria(logs, {
            app,
            env,
            targetId: parsedBase.targetId,
            targetVersion: parsedBase.targetVersion,
            requireTargetMatch: true,
            requireVersionMatch: Boolean(parsedBase.targetVersion),
          })
          baselineSnap = coerceToSnapshot(baseLogs, baseStr, suite, flags, ctx)
        }
        if (!candidateSnap && logs.length > 0) {
          const parsedCand = parseTargetRef(candStr)
          const candLogs = filterLogsByCriteria(logs, {
            app,
            env,
            targetId: parsedCand.targetId,
            targetVersion: parsedCand.targetVersion,
            requireTargetMatch: true,
            requireVersionMatch: Boolean(parsedCand.targetVersion),
          })
          candidateSnap = coerceToSnapshot(candLogs, candStr, suite, flags, ctx)
        }
      }

      if (!baselineSnap || !candidateSnap) {
        throw new Error(
          `ops.patrol.eval.compare could not load baseline/candidate snapshots (baseline=${baselineFlag}, candidate=${candidateFlag})`,
        )
      }

      const touchedPaths = parseListFlag(getFlag(flags, 'touched-paths', 'touched_paths'))
      const minSamples = getFlag(flags, 'min-samples', 'min_samples')
      const improvementThreshold = getFlag(flags, 'improvement-threshold', 'improvement_threshold')
      const maxCostIncreaseRatio = getFlag(
        flags,
        'max-cost-increase-ratio',
        'max_cost_increase_ratio',
      )

      const comparison = evalEngine.compareBlindReplay({
        baseline: baselineSnap,
        candidate: candidateSnap,
        candidate_touched_paths: touchedPaths,
        min_samples: minSamples !== undefined ? Number(minSamples) : undefined,
        improvement_threshold:
          improvementThreshold !== undefined ? Number(improvementThreshold) : undefined,
        max_cost_increase_ratio:
          maxCostIncreaseRatio !== undefined ? Number(maxCostIncreaseRatio) : undefined,
      })

      return {
        command_id: commandId,
        suite,
        baseline: baselineSnap.version_ref,
        candidate: candidateSnap.version_ref,
        ...comparison,
      }
    }

    case 'ops.patrol.eval.report': {
      const rawRunFlag = getFlag(flags, 'id', 'run', 'run-id', 'run_id') ?? ctx.positionals?.[0]
      const runFlag =
        typeof rawRunFlag === 'string' && rawRunFlag.trim() !== '' ? rawRunFlag.trim() : undefined
      const fileFlag = getFlag(flags, 'file', 'fixture', 'input')
      const app = resolveApp(flags, ctx)
      const env = getFlag(flags, 'env') ? String(getFlag(flags, 'env')).trim() : undefined

      if (!runFlag && !fileFlag) {
        throw new Error(
          'ops.patrol.eval.report requires --id <eval-run-id> (or positional <eval-run-id>) or --file <path>',
        )
      }

      const rawFromFile =
        (fileFlag ? tryReadJsonFile(String(fileFlag), cwd) : null) ??
        (runFlag ? tryReadJsonFile(String(runFlag), cwd) : null)
      const savedEval = !rawFromFile && runFlag ? loadSavedEvalById(runFlag, flags, ctx) : null
      const loadedDoc = rawFromFile ?? savedEval

      if (loadedDoc) {
        let metrics
        let logs = []
        if (loadedDoc.metrics && typeof loadedDoc.metrics === 'object') {
          metrics = loadedDoc.metrics
          logs = Array.isArray(loadedDoc.logs) ? loadedDoc.logs : []
        } else if (isDatasetInput(loadedDoc)) {
          metrics = computeSection82Metrics({ ...emptyDatasetInput(), ...loadedDoc })
        } else {
          logs = Array.isArray(loadedDoc)
            ? loadedDoc
            : Array.isArray(loadedDoc.logs)
              ? loadedDoc.logs
              : []
          metrics = computeSection82Metrics(deriveEvalDatasetFromLoopLogs(logs))
        }
        const routing =
          loadedDoc.routing ?? (logs.length > 0 ? evalEngine.analyzeLoopLogsForRouting(logs) : null)
        return {
          command_id: commandId,
          run_id: String(loadedDoc.eval_run_id ?? loadedDoc.run_id ?? runFlag ?? 'file-report'),
          ...(loadedDoc.eval_run_id ? { eval_run_id: String(loadedDoc.eval_run_id) } : {}),
          source: savedEval ? 'local_eval_store' : 'fixture',
          log_count: logs.length,
          ...(loadedDoc.sample_count !== undefined
            ? { sample_count: Number(loadedDoc.sample_count) }
            : {}),
          metrics,
          routing,
          ...(loadedDoc.snapshot ? { snapshot: loadedDoc.snapshot } : {}),
          failure_cases: logs.filter((l) => l.outcome === 'failed' || l.verdict === 'failed'),
        }
      }

      if (env === 'local' && !resolveUrl(flags, ctx)) {
        const allLocal = readLocalLoopLogEntries(resolveLocalLoopsPath(flags, ctx))
        const logs = filterLogsByCriteria(allLocal, { app, env: 'local', runId: runFlag })
        if (runFlag && logs.length === 0) {
          return { error: 'eval_run_not_found', run_id: runFlag }
        }
        const dataset = deriveEvalDatasetFromLoopLogs(logs)
        const metrics = computeSection82Metrics(dataset)
        const routing = evalEngine.analyzeLoopLogsForRouting(logs)
        return {
          command_id: commandId,
          run_id: runFlag ?? 'local-loop-logs',
          app: app ?? null,
          project_id: app ?? null,
          source: 'local_loop_logs',
          log_count: logs.length,
          metrics,
          routing,
          failure_cases: logs.filter((l) => l.outcome === 'failed' || l.verdict === 'failed'),
        }
      }

      const fetched = await fetchDashboardLoopLogs(
        flags,
        {
          project_id: app,
          run_id: runFlag,
          env,
          limit: getFlag(flags, 'limit') ?? 200,
        },
        ctx,
      )
      const logs = filterLogsByCriteria(fetched, { app, env, runId: runFlag })

      if (runFlag && logs.length === 0) {
        try {
          const client = getClient(flags, ctx, env)
          const evalParams = new URLSearchParams()
          if (app) evalParams.set('project_id', app)
          if (env) evalParams.set('env', env)
          const qs = evalParams.toString() ? `?${evalParams.toString()}` : ''
          const evalRes = await client.requestJson('GET', `/v1/control/evaluations${qs}`)
          const remoteEval = (evalRes?.evaluations ?? []).find(
            (e) => e.evaluation_id === runFlag || e.run_id === runFlag,
          )
          if (remoteEval) {
            const rawMetrics = remoteEval.metrics ?? {}
            const { snapshot, ...metricFields } = rawMetrics
            return {
              command_id: commandId,
              run_id: String(remoteEval.evaluation_id ?? runFlag),
              eval_run_id: String(remoteEval.evaluation_id ?? runFlag),
              app: remoteEval.project_id ?? app ?? null,
              project_id: remoteEval.project_id ?? app ?? null,
              source: 'control_plane_evaluations',
              log_count: 0,
              metrics: Object.keys(metricFields).length > 0 ? metricFields : snapshot?.metrics ?? {},
              routing: null,
              ...(snapshot ? { snapshot } : {}),
              failure_cases: [],
            }
          }
        } catch (err) {
          if (!(err instanceof DashboardHttpError && err.status === 404)) {
            // ignore non-critical evaluation lookup errors and return not_found
          }
        }
        return { error: 'eval_run_not_found', run_id: runFlag }
      }

      const dataset = deriveEvalDatasetFromLoopLogs(logs)
      const metrics = computeSection82Metrics(dataset)
      const routing = evalEngine.analyzeLoopLogsForRouting(logs)
      return {
        command_id: commandId,
        run_id: runFlag ? String(runFlag) : 'live-dashboard',
        app: app ?? null,
        project_id: app ?? null,
        source: 'dashboard_loop_logs',
        log_count: logs.length,
        metrics,
        routing,
        failure_cases: logs.filter((l) => l.outcome === 'failed' || l.verdict === 'failed'),
      }
    }

    default:
      throw new Error(`Unknown patrol eval command: ${commandId}`)
  }
}
