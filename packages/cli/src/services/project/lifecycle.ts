import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import {
  basename,
  extname,
  join,
  posix,
  relative,
  resolve,
} from 'node:path'
import {
  type AppGraph,
  AppGraphSchema,
  controlApiPath,
  EXIT_CODES,
  projectApiPath,
  TargetEnvSchema,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  AUTH_REQUIRED_CODE,
  authRequiredError,
  authRequiredLocalOnlyNotice,
} from '../../core/auth-required.js'
import { assertSecureConsoleUrl } from '../../core/context-store.js'
import {
  CliExecutionError,
  type CommandResult,
  gateFailedResult,
  okResult,
} from '../../core/envelope.js'
import { resolveTrackingFilePath, resolveWranglerConfigPath } from '../../core/project-paths.js'
import type { CommandContext } from '../../core/registry.js'
import { getGlobalStateDir } from '../../core/telemetry.js'
import { loadAppLinksState } from '../../core/app-links.js'
import {
  compileAppGraph,
  compileAppGraphWithDiagnostics,
  diffAppGraphs,
  parseAppGraphJson,
  pushAppGraphToDashboard,
  queryAppGraph,
} from './graph.js'
import { syncGraphLock } from './capabilities/index.js'
import { resolveControlPlaneCredentials } from '../../core/console-client.js'
import { createConsoleAuthHttpError, tryReportProjectSdkHeartbeat } from './version-policy.js'
import type {
  DeclaredProjectJob,
  FailureCodeSummary,
  LogFailureSummary,
  SlowestCommandSummary,
} from './types.js'
import {
  APP_BUILD_SPEC,
  APP_DEV_SPEC,
  APP_GRAPH_DIFF_SPEC,
  APP_GRAPH_EXPORT_SPEC,
  APP_GRAPH_PUSH_SPEC,
  APP_GRAPH_QUERY_SPEC,
  APP_INSPECT_SPEC,
  APP_LOGS_SPEC,
} from './specs.js'
import { readJsonlRecords, resolveDashboardAuthToken, walkRepoFiles } from './shared.js'

function loadGraphInput(refPath: string, cwd: string): AppGraph {
  const abs = resolve(cwd, refPath)
  if (!existsSync(abs)) {
    throw new CliExecutionError({
      code: 'GRAPH_INPUT_NOT_FOUND',
      category: 'args',
      reason: `Graph path "${refPath}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const st = statSync(abs)
  if (st.isDirectory()) {
    return compileAppGraph(abs)
  }
  try {
    const raw = JSON.parse(readFileSync(abs, 'utf8'))
    return parseAppGraphJson(raw)
  } catch (err) {
    throw new CliExecutionError({
      code: 'INVALID_GRAPH_FILE',
      category: 'contract',
      reason: `Failed to parse AppGraph JSON from "${refPath}": ${(err as Error).message}`,
      exitCode: EXIT_CODES.CONTRACT_CONFLICT,
    })
  }
}

function resolveBaselineGraphSnapshot(
  projectDir: string,
): { path: string; source: string; graph: AppGraph } | null {
  const tryLoadFile = (absPath: string): AppGraph | null => {
    if (!existsSync(absPath)) return null
    try {
      const st = statSync(absPath)
      if (!st.isFile()) return null
      const raw = JSON.parse(readFileSync(absPath, 'utf8'))
      return parseAppGraphJson(raw)
    } catch {
      return null
    }
  }

  // 1. Latest snapshot in .aisaas/state/graphs/*.json (sorted by mtime desc, then filename desc)
  const stateGraphsDir = resolve(projectDir, '.aisaas', 'state', 'graphs')
  if (existsSync(stateGraphsDir) && statSync(stateGraphsDir).isDirectory()) {
    const candidates = readdirSync(stateGraphsDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        const abs = join(stateGraphsDir, name)
        let mtimeMs = 0
        try {
          mtimeMs = statSync(abs).mtimeMs
        } catch {
          mtimeMs = 0
        }
        return { name, abs, mtimeMs }
      })
      .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)))

    for (const candidate of candidates) {
      const graph = tryLoadFile(candidate.abs)
      if (graph) {
        return {
          path: candidate.abs,
          source: relative(projectDir, candidate.abs).split('\\').join('/'),
          graph,
        }
      }
    }
  }

  // 2. Explicit baseline & cached graph paths
  const directCandidates = [
    '.aisaas/app-graph.json',
    '.aisaas/state/graph-last-push.json',
    '.aisaas/graph.json',
  ]
  for (const relPath of directCandidates) {
    const abs = resolve(projectDir, relPath)
    const graph = tryLoadFile(abs)
    if (graph) {
      return { path: abs, source: relPath, graph }
    }
  }

  // 3. Latest deploy plan carrying an embedded graph snapshot (if present)
  const plansDir = resolve(projectDir, '.aisaas', 'state', 'plans')
  if (existsSync(plansDir) && statSync(plansDir).isDirectory()) {
    const planCandidates = readdirSync(plansDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        const abs = join(plansDir, name)
        let mtimeMs = 0
        try {
          mtimeMs = statSync(abs).mtimeMs
        } catch {
          mtimeMs = 0
        }
        return { name, abs, mtimeMs }
      })
      .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)))

    for (const candidate of planCandidates) {
      try {
        const raw = JSON.parse(readFileSync(candidate.abs, 'utf8')) as Record<string, unknown>
        const embedded = raw.graph ?? raw.app_graph ?? raw.graph_snapshot
        if (embedded && typeof embedded === 'object') {
          const graph = parseAppGraphJson(embedded)
          return {
            path: candidate.abs,
            source: relative(projectDir, candidate.abs).split('\\').join('/'),
            graph,
          }
        }
      } catch {
        // ignore non-graph plan files
      }
    }
  }

  return null
}

function detectPackageManager(projectDir: string, pkg: { packageManager?: string }): 'pnpm' | 'npm' {
  if (pkg.packageManager?.startsWith('pnpm') || existsSync(resolve(projectDir, 'pnpm-lock.yaml'))) {
    return 'pnpm'
  }
  return 'npm'
}

function inferDevPort(projectDir: string, devScript: string, explicitPort?: string): number {
  if (explicitPort !== undefined) {
    const parsed = Number(explicitPort)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new CliExecutionError({
        code: 'INVALID_PORT',
        category: 'args',
        reason: `Invalid --port "${explicitPort}". Expected an integer between 1 and 65535.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    return parsed
  }
  const flagMatch = devScript.match(/(?:--port|-p)(?:\s+|=)(\d+)/)
  if (flagMatch) return Number(flagMatch[1])

  const cfgPath = resolve(projectDir, 'aisaas.config.ts')
  if (existsSync(cfgPath)) {
    const cfg = readFileSync(cfgPath, 'utf8')
    const localUrlMatch = cfg.match(/local\s*:\s*['"]https?:\/\/[^:'"]+:(\d+)/)
    if (localUrlMatch) return Number(localUrlMatch[1])
  }

  if (/\bastro\b/i.test(devScript)) return 4321
  if (/\bwrangler\b/i.test(devScript)) return 8787
  if (/\bvite\b/i.test(devScript)) return 5173
  return 3000
}

function summarizeDistArtifacts(projectDir: string): {
  exists: boolean
  path: string
  file_count: number
  total_bytes: number
  digest: string | null
} {
  const distDir = resolve(projectDir, 'dist')
  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    return {
      exists: false,
      path: distDir,
      file_count: 0,
      total_bytes: 0,
      digest: null,
    }
  }
  const files = walkRepoFiles(distDir)
    .map((abs) => {
      const buf = readFileSync(abs)
      const rel = relative(distDir, abs).split('\\').join(posix.sep)
      return {
        path: rel,
        bytes: buf.byteLength,
        sha256: createHash('sha256').update(buf).digest('hex'),
      }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
  const totalBytes = files.reduce((acc, f) => acc + f.bytes, 0)
  const digest = createHash('sha256')
    .update(files.map((f) => `${f.path}:${f.sha256}`).join('\n'))
    .digest('hex')
  return {
    exists: true,
    path: distDir,
    file_count: files.length,
    total_bytes: totalBytes,
    digest,
  }
}

export function inspectProjectJobs(dir: string): {
  jobs_dir: string
  job_count: number
  jobs: DeclaredProjectJob[]
} {
  const jobsDir = resolve(dir, 'server', 'jobs')
  const runSources = [
    resolve(dir, '.aisaas', 'state', 'jobs.jsonl'),
    resolve(dir, '.aisaas', 'jobs.jsonl'),
    resolve(dir, '.aisaas', 'state', 'sync-runs.jsonl'),
  ]
  const allRuns: Array<Record<string, unknown>> = []
  for (const rf of runSources) {
    if (existsSync(rf)) {
      allRuns.push(...readJsonlRecords<Record<string, unknown>>(rf))
    }
  }

  const runsByJob = new Map<string, Array<Record<string, unknown>>>()
  for (const run of allRuns) {
    const jId = String(run.job_id ?? run.job ?? run.name ?? '')
    if (!jId) continue
    const list = runsByJob.get(jId) ?? []
    list.push(run)
    runsByJob.set(jId, list)
  }

  const declaredJobs: DeclaredProjectJob[] = []
  if (existsSync(jobsDir)) {
    let jobsDirIsDir = false
    try {
      jobsDirIsDir = statSync(jobsDir).isDirectory()
    } catch {
      jobsDirIsDir = false
    }
    if (jobsDirIsDir) {
      for (const entry of readdirSync(jobsDir).sort()) {
        const full = join(jobsDir, entry)
        let isRegularFile = false
        try {
          isRegularFile = statSync(full).isFile()
        } catch {
          isRegularFile = false
        }
        if (!isRegularFile) continue
      const ext = extname(entry)
      if (!['.ts', '.js', '.mjs'].includes(ext)) continue
      const jobId = basename(entry, ext)
      const src = readFileSync(full, 'utf8')
      const exportedFns = new Set<string>()
      for (const m of src.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/g)) {
        exportedFns.add(m[1])
      }
      for (const m of src.matchAll(/export\s+const\s+([A-Za-z0-9_]+)\s*=\s*(?:async\s+)?\(/g)) {
        exportedFns.add(m[1])
      }
      const scheduleMatch =
        src.match(/@cron\s+([^\r\n*]+)/)?.[1]?.trim() ??
        src.match(/schedule\s*[:=]\s*['"]([^'"]+)['"]/)?.[1]?.trim() ??
        null
      const jobRuns = runsByJob.get(jobId) ?? []
      const lastRun = jobRuns.length > 0 ? jobRuns[jobRuns.length - 1] : null
      declaredJobs.push({
        job_id: jobId,
        file: relative(dir, full),
        exported_functions: Array.from(exportedFns).sort(),
        schedule: scheduleMatch,
        run_count: jobRuns.length,
        status: lastRun ? String(lastRun.status ?? 'unknown') : 'idle',
        last_run: lastRun,
      })
    }
    }
  }

  return {
    jobs_dir: 'server/jobs',
    job_count: declaredJobs.length,
    jobs: declaredJobs,
  }
}

function resolveLocalLogFilePath(
  dir: string,
  explicitFile: string | undefined,
  fileName: string,
): string {
  if (explicitFile) return resolve(dir, explicitFile)
  const localPath = resolve(dir, '.aisaas', 'state', fileName)
  if (existsSync(localPath)) return localPath
  const globalPath = join(getGlobalStateDir(), fileName)
  if (existsSync(globalPath)) return globalPath
  return localPath
}

function deriveLogEntryLevel(entry: Record<string, unknown>): string {
  if (typeof entry.level === 'string' && entry.level.trim().length > 0) {
    return entry.level.trim().toLowerCase()
  }
  const outcome = typeof entry.outcome === 'string' ? entry.outcome.toLowerCase() : ''
  const verdict = typeof entry.verdict === 'string' ? entry.verdict.toLowerCase() : ''
  if (outcome === 'failed' || verdict === 'failed' || entry.failure_category || entry.error) {
    return 'error'
  }
  if (outcome === 'retrying' || verdict === 'inconclusive') {
    return 'warn'
  }
  return 'info'
}

function parseFiniteDurationMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const num = Number(raw)
    if (Number.isFinite(num) && num >= 0) return num
  }
  return null
}

function pickLaterTimestamp(a: string | null, b: string | null): string | null {
  if (!a) return b
  if (!b) return a
  const ta = Date.parse(a)
  const tb = Date.parse(b)
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return tb >= ta ? b : a
  }
  return b >= a ? b : a
}

export function summarizeLogFailures(rawEntries: Array<Record<string, unknown>>): {
  entries: Array<Record<string, unknown>>
  failure_summary: LogFailureSummary
} {
  const failedEntries: Array<Record<string, unknown>> = []
  const byCodeMap = new Map<string, FailureCodeSummary>()
  const durationsByCommand = new Map<string, number[]>()

  for (const raw of rawEntries) {
    const command =
      (typeof raw.command === 'string' && raw.command.trim()) ||
      (typeof raw.command_id === 'string' && raw.command_id.trim()) ||
      (typeof raw.cmd === 'string' && raw.cmd.trim()) ||
      'unknown'

    const timestamp =
      (typeof raw.timestamp === 'string' && raw.timestamp.trim()) ||
      (typeof raw.created_at === 'string' && raw.created_at.trim()) ||
      (typeof raw.ts === 'string' && raw.ts.trim()) ||
      null

    const durationMs = parseFiniteDurationMs(raw.duration_ms)
    if (durationMs !== null) {
      const list = durationsByCommand.get(command) ?? []
      list.push(durationMs)
      durationsByCommand.set(command, list)
    }

    const outcomeRaw = typeof raw.outcome === 'string' ? raw.outcome.trim().toLowerCase() : ''
    const verdictRaw = typeof raw.verdict === 'string' ? raw.verdict.trim().toLowerCase() : ''
    const levelRaw = typeof raw.level === 'string' ? raw.level.trim().toLowerCase() : ''
    const exitCode = typeof raw.exit_code === 'number' && Number.isFinite(raw.exit_code) ? raw.exit_code : null

    const hasFailureOutcome =
      outcomeRaw === 'failed' ||
      outcomeRaw === 'error' ||
      outcomeRaw === 'blocked' ||
      outcomeRaw === 'timeout' ||
      verdictRaw === 'failed' ||
      verdictRaw === 'blocked'

    const isFailure =
      hasFailureOutcome ||
      (exitCode !== null && exitCode !== 0) ||
      raw.ok === false ||
      levelRaw === 'error' ||
      Boolean(raw.failure_code) ||
      Boolean(raw.failure_category) ||
      Boolean(raw.error)

    if (!isFailure) continue

    const errObj =
      raw.error && typeof raw.error === 'object' && !Array.isArray(raw.error)
        ? (raw.error as Record<string, unknown>)
        : null

    const code =
      (typeof raw.failure_code === 'string' && raw.failure_code.trim()) ||
      (typeof raw.code === 'string' && raw.code.trim()) ||
      (typeof errObj?.code === 'string' && errObj.code.trim()) ||
      (typeof raw.failure_category === 'string' && raw.failure_category.trim()) ||
      (exitCode !== null && exitCode !== 0 ? `EXIT_${exitCode}` : 'UNKNOWN_ERROR')

    const message =
      (typeof raw.message === 'string' && raw.message.trim()) ||
      (typeof raw.reason === 'string' && raw.reason.trim()) ||
      (typeof raw.failure_reason === 'string' && raw.failure_reason.trim()) ||
      (typeof raw.error === 'string' && raw.error.trim()) ||
      (typeof errObj?.reason === 'string' && errObj.reason.trim()) ||
      (typeof errObj?.message === 'string' && errObj.message.trim()) ||
      ''

    failedEntries.push({
      ...raw,
      command,
      outcome: outcomeRaw || 'failed',
      code,
      timestamp,
      duration_ms: durationMs,
      ...(message ? { message } : {}),
    })

    const groupKey = `${command}::${code}`
    const existing = byCodeMap.get(groupKey)
    if (existing) {
      existing.count += 1
      existing.last_seen = pickLaterTimestamp(existing.last_seen, timestamp)
      if (!existing.sample_message && message) {
        existing.sample_message = message
      }
    } else {
      byCodeMap.set(groupKey, {
        command,
        code,
        count: 1,
        last_seen: timestamp,
        sample_message: message,
      })
    }
  }

  const by_code = Array.from(byCodeMap.values()).sort(
    (a, b) =>
      b.count - a.count || a.command.localeCompare(b.command) || a.code.localeCompare(b.code),
  )

  const slowest_commands: SlowestCommandSummary[] = Array.from(durationsByCommand.entries())
    .map(([command, durations]) => {
      const sorted = [...durations].sort((a, b) => a - b)
      const mid = Math.floor(sorted.length / 2)
      const p50 =
        sorted.length % 2 === 1
          ? sorted[mid]!
          : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
      return {
        command,
        count: sorted.length,
        p50_ms: p50,
        max_ms: sorted[sorted.length - 1]!,
      }
    })
    .sort(
      (a, b) =>
        b.max_ms - a.max_ms || b.p50_ms - a.p50_ms || a.command.localeCompare(b.command),
    )

  return {
    entries: failedEntries,
    failure_summary: {
      total_entries: rawEntries.length,
      total_failures: failedEntries.length,
      by_code,
      slowest_commands,
    },
  }
}

export function handleProjectInspect(ctx: CommandContext): CommandResult {
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const { graph, danglingFunnelEvents } = compileAppGraphWithDiagnostics(dir)
  const resolvedWrangler = resolveWranglerConfigPath(dir)
  const resolvedTracking = resolveTrackingFilePath(dir)
  const jobsReport = inspectProjectJobs(dir)
  const counts: Record<string, number> = {}
  for (const n of graph.nodes) {
    counts[n.kind] = (counts[n.kind] ?? 0) + 1
  }
  return okResult(APP_INSPECT_SPEC.id, {
    dir,
    app_id: ctx.project ?? graph.project_id,
    project_id: graph.project_id,
    commit_sha: graph.commit_sha ?? null,
    wrangler_config: resolvedWrangler?.relative ?? null,
    tracking_file: resolvedTracking?.relative ?? null,
    graph_digest: graph.graph_digest,
    node_count: graph.nodes.length,
    edge_count: graph.edges.length,
    counts,
    dangling_funnel_events: danglingFunnelEvents,
    job_count: jobsReport.job_count,
    jobs: jobsReport.jobs,
  })
}

export function handleProjectGraphExport(ctx: CommandContext): CommandResult {
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const outFlag = getStringFlag(ctx.flags, 'out')
  const noWrite = getBooleanFlag(ctx.flags, 'no-write') || ctx.dryRun
  const outputPath = resolve(dir, outFlag ?? '.aisaas/graph.json')

  const { graph, danglingFunnelEvents } = compileAppGraphWithDiagnostics(dir)
  const modifiedFiles: string[] = []
  const notices: string[] = []
  if (!noWrite) {
    mkdirSync(resolve(outputPath, '..'), { recursive: true })
    if (outputPath === resolve(dir, '.aisaas/graph.json')) {
      const lockUpdated = syncGraphLock(dir, graph.graph_digest)
      if (lockUpdated) {
        modifiedFiles.push('aisaas.lock')
        notices.push(
          'Updated aisaas.lock with the latest graph_digest. Commit aisaas.lock before running `aisaaskit project deploy plan` to avoid DIRTY_GIT_HEAD.',
        )
      }
    }
    writeFileSync(outputPath, JSON.stringify(graph, null, 2) + '\n', 'utf8')
    const relOut = relative(dir, outputPath).split('\\').join(posix.sep)
    if (relOut && !relOut.startsWith('..')) {
      modifiedFiles.push(relOut)
    }
  }

  return okResult(
    APP_GRAPH_EXPORT_SPEC.id,
    {
      output_path: noWrite ? null : outputPath,
      dry_run: noWrite,
      modified_files: modifiedFiles,
      dangling_funnel_events: danglingFunnelEvents,
      graph,
    },
    notices.length > 0 ? { notices } : undefined,
  )
}

export function handleProjectGraphQuery(ctx: CommandContext): CommandResult {
  const nodeId = ctx.positionals[0] ?? getStringFlag(ctx.flags, 'node-id')
  if (!nodeId) {
    throw new CliExecutionError({
      code: 'MISSING_NODE_ID',
      category: 'args',
      reason: 'project graph query requires <node_id>.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const graphFlag = getStringFlag(ctx.flags, 'graph')
  const freshFlag = getBooleanFlag(ctx.flags, 'fresh')
  const defaultGraphPath = resolve(dir, '.aisaas', 'graph.json')

  let graph: AppGraph
  let stale = false
  const notices: string[] = []
  if (graphFlag) {
    graph = loadGraphInput(resolve(ctx.cwd, graphFlag), ctx.cwd)
  } else if (freshFlag || !existsSync(defaultGraphPath)) {
    graph = compileAppGraph(dir)
  } else {
    graph = loadGraphInput(defaultGraphPath, ctx.cwd)
    const liveGraph = compileAppGraph(dir)
    if (liveGraph.graph_digest !== graph.graph_digest) {
      stale = true
      notices.push(
        `Stale .aisaas/graph.json detected (cached=${graph.graph_digest.slice(0, 10)}, live=${liveGraph.graph_digest.slice(0, 10)}). Run \`aisaaskit project graph export\` or pass --fresh.`,
      )
    }
  }

  const result = queryAppGraph(graph, nodeId)
  if (!result) {
    throw new CliExecutionError({
      code: 'GRAPH_NODE_NOT_FOUND',
      category: 'args',
      reason: `Node "${nodeId}" not found in AppGraph (${graph.nodes.length} nodes).`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return okResult(APP_GRAPH_QUERY_SPEC.id, { ...result, stale }, { notices })
}

export async function handleProjectGraphPush(ctx: CommandContext): Promise<CommandResult> {
  const envRaw = getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'production'
  const parsedEnv = TargetEnvSchema.safeParse(envRaw)
  if (!parsedEnv.success) {
    throw new CliExecutionError({
      code: 'INVALID_ENV',
      category: 'args',
      reason: 'project graph push requires --env <local|sandbox|production>.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const env = parsedEnv.data
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const appFlag = getStringFlag(ctx.flags, 'project')?.trim() || ctx.project
  const linkedApps = loadAppLinksState().apps
  const projectOverride =
    appFlag && (Boolean(linkedApps?.[appFlag]) || appFlag !== basename(dir))
      ? appFlag
      : undefined
  const urlOverride = getStringFlag(ctx.flags, 'url')
  const tokenOverride = getStringFlag(ctx.flags, 'token')
  const consoleEnvRaw = (
    getStringFlag(ctx.flags, 'console-env') ??
    getStringFlag(ctx.flags, 'console_env')
  )?.trim()
  const consoleEnv: 'sandbox' | 'production' | undefined =
    consoleEnvRaw === 'sandbox' || consoleEnvRaw === 'production' ? consoleEnvRaw : undefined

  const compiled = compileAppGraph(dir)
  const graph: AppGraph = projectOverride
    ? AppGraphSchema.parse({ ...compiled, project_id: projectOverride })
    : compiled

  if (ctx.dryRun) {
    return okResult(
      APP_GRAPH_PUSH_SPEC.id,
      {
        dry_run: true,
        pushed: false,
        project_id: graph.project_id,
        env,
        graph_digest: graph.graph_digest,
        commit_sha: graph.commit_sha ?? null,
        node_count: graph.nodes.length,
        edge_count: graph.edges.length,
      },
      { verdict: 'passed', notices: ['Dry-run preview: graph not uploaded to AISaaS Console.'] },
    )
  }

  const pushRes = await pushAppGraphToDashboard(graph, env, {
    url: urlOverride,
    token: tokenOverride,
    ...(consoleEnv ? { consoleEnv } : {}),
    projectDir: dir,
  })
  if (!pushRes.ok) {
    if (pushRes.code === AUTH_REQUIRED_CODE) {
      throw authRequiredError({ env, legacyCode: 'GRAPH_PUSH_FAILED', missing: ['url'] })
    }
    if (pushRes.status === 401 || pushRes.status === 403) {
      throw createConsoleAuthHttpError({
        status: pushRes.status,
        env,
        endpoint: projectApiPath(graph.project_id, env, '/graphs'),
        body: pushRes.error,
      })
    }
    throw new CliExecutionError({
      code: pushRes.code ?? 'GRAPH_PUSH_FAILED',
      category: 'remote',
      reason: `Failed to push AppGraph for "${graph.project_id}" (${env}): ${pushRes.error ?? `HTTP ${pushRes.status}`}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: pushRes.retryable ?? pushRes.status >= 500,
      data: {
        project_id: graph.project_id,
        env,
        status: pushRes.status,
        attempts: pushRes.attempts ?? 1,
        graph_digest: graph.graph_digest,
      },
    })
  }

  let snapshotPath: string | null = null
  if (existsSync(resolve(dir, '.aisaas'))) {
    const stateDir = resolve(dir, '.aisaas', 'state')
    mkdirSync(stateDir, { recursive: true })
    const lastPushPath = resolve(stateDir, 'graph-last-push.json')
    writeFileSync(lastPushPath, JSON.stringify(graph, null, 2) + '\n', 'utf8')
    snapshotPath = relative(dir, lastPushPath).split('\\').join('/')
  }

  await tryReportProjectSdkHeartbeat({
    dir,
    projectId: graph.project_id,
    env,
    source: 'graph_push',
    dryRun: ctx.dryRun,
    url: urlOverride,
    token: tokenOverride,
  })

  return okResult(
    APP_GRAPH_PUSH_SPEC.id,
    {
      dry_run: false,
      pushed: true,
      project_id: graph.project_id,
      env,
      graph_id: pushRes.graph_id ?? null,
      graph_digest: graph.graph_digest,
      commit_sha: graph.commit_sha ?? null,
      snapshot_path: snapshotPath,
      node_count: graph.nodes.length,
      edge_count: graph.edges.length,
    },
    { verdict: 'passed' },
  )
}

export function handleProjectGraphDiff(ctx: CommandContext): CommandResult {
  const projectDir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const baseArg =
    ctx.positionals[0] ?? getStringFlag(ctx.flags, 'from') ?? getStringFlag(ctx.flags, 'base')
  const headArg =
    ctx.positionals[1] ?? getStringFlag(ctx.flags, 'to') ?? getStringFlag(ctx.flags, 'head')

  let baseGraph: AppGraph
  let headGraph: AppGraph
  let diffMode: 'explicit' | 'baseline_vs_current' | 'auto_baseline_vs_current'
  let baselineSource: string
  let headSource: string

  if (baseArg && headArg) {
    baseGraph = loadGraphInput(baseArg, ctx.cwd)
    headGraph = loadGraphInput(headArg, ctx.cwd)
    diffMode = 'explicit'
    baselineSource = baseArg
    headSource = headArg
  } else if (baseArg && !headArg) {
    baseGraph = loadGraphInput(baseArg, ctx.cwd)
    headGraph = compileAppGraph(projectDir)
    diffMode = 'baseline_vs_current'
    baselineSource = baseArg
    headSource = projectDir
  } else {
    const baseline = resolveBaselineGraphSnapshot(projectDir)
    if (!baseline) {
      throw new CliExecutionError({
        code: 'MISSING_BASELINE_GRAPH',
        category: 'args',
        reason:
          'No baseline AppGraph snapshot found in .aisaas/state/graphs/, .aisaas/app-graph.json, .aisaas/state/graph-last-push.json, or .aisaas/graph.json.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Run `aisaaskit project graph export --out .aisaas/app-graph.json` first, or pass two graph files.',
      })
    }
    baseGraph = baseline.graph
    headGraph = headArg ? loadGraphInput(headArg, ctx.cwd) : compileAppGraph(projectDir)
    diffMode = 'auto_baseline_vs_current'
    baselineSource = baseline.source
    headSource = headArg ?? projectDir
  }

  const diff = diffAppGraphs(baseGraph, headGraph)
  const enriched = {
    ...diff,
    diff_mode: diffMode,
    baseline_source: baselineSource,
    head_source: headSource,
  }

  if (diff.has_breaking) {
    return gateFailedResult(
      APP_GRAPH_DIFF_SPEC.id,
      enriched,
      `Detected ${diff.findings.filter((f) => f.severity === 'breaking').length} breaking AppGraph change(s).`,
      'GRAPH_BREAKING_CHANGE',
      'Restore removed funnel-referenced tracking events / tables / entitlements or update the contract explicitly.',
    )
  }

  return okResult(APP_GRAPH_DIFF_SPEC.id, enriched, { verdict: 'passed' })
}

export async function handleProjectDev(ctx: CommandContext): Promise<CommandResult> {
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const useWrangler = getBooleanFlag(ctx.flags, 'wrangler')
  const wranglerConfig = resolveWranglerConfigPath(dir)
  const pkgPath = resolve(dir, 'package.json')
  let pkg: { name?: string; packageManager?: string; scripts?: Record<string, string> } = {}
  if (existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as typeof pkg
    } catch (err) {
      throw new CliExecutionError({
        code: 'INVALID_PACKAGE_JSON',
        category: 'args',
        reason: `Failed to parse package.json: ${(err as Error).message}`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
  } else if (!useWrangler) {
    throw new CliExecutionError({
      code: 'PACKAGE_JSON_NOT_FOUND',
      category: 'args',
      reason: `package.json not found in "${dir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  if (useWrangler && !wranglerConfig) {
    throw new CliExecutionError({
      code: 'WRANGLER_CONFIG_NOT_FOUND',
      category: 'args',
      reason: `No wrangler config found in "${dir}" for --wrangler mode.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const devScript = pkg.scripts?.dev
  if (!useWrangler && !devScript) {
    throw new CliExecutionError({
      code: 'MISSING_DEV_SCRIPT',
      category: 'args',
      reason: `package.json in "${dir}" does not define a "dev" script.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const pm = detectPackageManager(dir, pkg)
  const host = getStringFlag(ctx.flags, 'host') ?? '127.0.0.1'
  const port = inferDevPort(
    dir,
    useWrangler ? 'wrangler dev' : (devScript ?? ''),
    getStringFlag(ctx.flags, 'port'),
  )
  const wranglerArgs = [
    'wrangler',
    'dev',
    '--local',
    '--port',
    String(port),
    '--ip',
    host,
    '--inspector-port',
    '0',
  ]
  if (useWrangler && wranglerConfig) {
    wranglerArgs.push('--config', wranglerConfig.absolute)
  }
  const command = useWrangler ? ['npx', ...wranglerArgs] : [pm, 'run', 'dev']
  const scriptName = useWrangler ? 'wrangler' : 'dev'
  const scriptCommand = useWrangler ? command.join(' ') : (devScript ?? '')

  if (ctx.dryRun || ctx.nonInteractive) {
    return okResult(APP_DEV_SPEC.id, {
      dir,
      package_name: pkg.name ?? basename(dir),
      package_manager: pm,
      script_name: scriptName,
      script_command: scriptCommand,
      command,
      wrangler: useWrangler,
      host,
      port,
      url: `http://${host}:${port}`,
      dry_run: ctx.dryRun,
      non_interactive: ctx.nonInteractive,
      spawned: false,
    })
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    HOST: host,
    ...(useWrangler ? { WRANGLER_HIDE_BANNER: 'true' } : {}),
  }
  delete childEnv.CLOUDFLARE_API_TOKEN

  const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
    const [bin, ...spawnArgs] = command
    const child = spawn(bin, spawnArgs, {
      cwd: dir,
      stdio: 'inherit',
      env: childEnv,
    })
    child.on('error', rejectExit)
    child.on('close', (code) => resolveExit(code ?? 0))
  })

  if (exitCode !== 0) {
    throw new CliExecutionError({
      code: 'DEV_SERVER_EXITED',
      category: 'execution',
      reason: `Dev server exited with code ${exitCode}.`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
    })
  }

  return okResult(APP_DEV_SPEC.id, {
    dir,
    package_name: pkg.name ?? basename(dir),
    package_manager: pm,
    script_name: scriptName,
    script_command: scriptCommand,
    command,
    wrangler: useWrangler,
    host,
    port,
    url: `http://${host}:${port}`,
    dry_run: false,
    non_interactive: false,
    spawned: true,
    exit_code: exitCode,
  })
}

export function handleProjectBuild(ctx: CommandContext): CommandResult {
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const pkgPath = resolve(dir, 'package.json')
  if (!existsSync(pkgPath)) {
    throw new CliExecutionError({
      code: 'PACKAGE_JSON_NOT_FOUND',
      category: 'args',
      reason: `package.json not found in "${dir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  let pkg: { name?: string; packageManager?: string; scripts?: Record<string, string> }
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as typeof pkg
  } catch (err) {
    throw new CliExecutionError({
      code: 'INVALID_PACKAGE_JSON',
      category: 'args',
      reason: `Failed to parse package.json: ${(err as Error).message}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const buildScript = pkg.scripts?.build
  if (!buildScript) {
    throw new CliExecutionError({
      code: 'MISSING_BUILD_SCRIPT',
      category: 'args',
      reason: `package.json in "${dir}" does not define a "build" script.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const pm = detectPackageManager(dir, pkg)
  const command = [pm, 'run', 'build']

  if (ctx.dryRun) {
    return okResult(APP_BUILD_SPEC.id, {
      dir,
      dry_run: true,
      built: false,
      package_manager: pm,
      script_command: buildScript,
      command,
      dist: summarizeDistArtifacts(dir),
    })
  }

  const started = Date.now()
  const proc = spawnSync(pm, ['run', 'build'], {
    cwd: dir,
    encoding: 'utf8',
    env: process.env,
    timeout: 300_000,
  })
  const durationMs = Date.now() - started

  if (proc.error || proc.status !== 0) {
    const stderrSnippet = (proc.stderr ?? proc.error?.message ?? '').trim().slice(-2000)
    throw new CliExecutionError({
      code: 'APP_BUILD_FAILED',
      category: 'execution',
      reason: `Project build failed (exit ${proc.status ?? 1}): ${stderrSnippet || 'build command exited non-zero'}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      data: {
        dir,
        command,
        exit_status: proc.status ?? 1,
        duration_ms: durationMs,
        stderr: stderrSnippet,
      },
    })
  }

  const dist = summarizeDistArtifacts(dir)
  return okResult(
    APP_BUILD_SPEC.id,
    {
      dir,
      dry_run: false,
      built: true,
      package_manager: pm,
      script_command: buildScript,
      command,
      duration_ms: durationMs,
      dist,
    },
    { verdict: 'passed' },
  )
}

export async function handleProjectLogs(ctx: CommandContext): Promise<CommandResult> {
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const explicitFile = getStringFlag(ctx.flags, 'file')
  const appId = getStringFlag(ctx.flags, 'project')?.trim() || ctx.project
  const envRaw = getStringFlag(ctx.flags, 'env') ?? ctx.env
  const errorsMode = getBooleanFlag(ctx.flags, 'errors')
  const notices: string[] = []

  let remoteTarget: {
    appId: string
    env: 'sandbox' | 'production'
    dashboardUrl: string
    token: string
  } | null = null
  let localOnlyAuthEnv: string | null = null

  const localOnly = getBooleanFlag(ctx.flags, 'local')

  if (!localOnly && !explicitFile && appId && (envRaw === 'sandbox' || envRaw === 'production')) {
    const creds = resolveControlPlaneCredentials(envRaw, { flags: ctx.flags })
    const explicitUrlFlag = getStringFlag(ctx.flags, 'url')?.trim()
    const rawDashboardUrl = (explicitUrlFlag || creds.dashboardUrl || '').trim()
    const resolvedToken = (
      getStringFlag(ctx.flags, 'token')?.trim() ||
      creds.token ||
      (!explicitUrlFlag ? resolveDashboardAuthToken() : undefined) ||
      ''
    ).trim()
    if (rawDashboardUrl) {
      const safeDashboardUrl = assertSecureConsoleUrl(rawDashboardUrl, {
        allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      })
      if (!resolvedToken) {
        throw authRequiredError({
          env: envRaw,
          legacyCode: explicitUrlFlag ? 'DASHBOARD_TOKEN_MISSING' : 'MISSING_CONSOLE_CREDENTIALS',
          missing: ['token'],
          extraHint: 'Use `--local` or `--file <path>` to inspect local JSONL logs offline.',
        })
      } else {
        remoteTarget = {
          appId,
          env: envRaw,
          dashboardUrl: safeDashboardUrl,
          token: resolvedToken,
        }
      }
    } else {
      throw authRequiredError({
        env: envRaw,
        legacyCode: 'MISSING_CONSOLE_CREDENTIALS',
        missing: ['url', 'token'],
        extraHint: 'Use `--local` or `--file <path>` to inspect local JSONL logs offline.',
      })
    }
  }

  if (errorsMode) {
    if (remoteTarget) {
      const endpoint = projectApiPath(remoteTarget.appId, remoteTarget.env, '/errors')
      const url = new URL(endpoint, remoteTarget.dashboardUrl)
      const daysFlag = getStringFlag(ctx.flags, 'days')
      if (daysFlag && Number.isFinite(Number(daysFlag)) && Number(daysFlag) > 0) {
        url.searchParams.set('days', String(Math.floor(Number(daysFlag))))
      }
      const headers: Record<string, string> = {
        Accept: 'application/json',
        Authorization: `Bearer ${remoteTarget.token}`,
      }

      try {
        const res = await fetch(url.toString(), {
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
        })
        if (res.ok) {
          const body = (await res.json()) as {
            days?: number
            window_from?: string
            window_to?: string
            generated_at?: string
            snapshot_health?: unknown
            mcp_errors?: { err?: number; real_server_errors?: number } | null
            event_failures?: Array<{
              event_name?: string
              error_code?: string | null
              path?: string | null
              cnt?: number
              unique_visitors?: number
            }>
            snapshot_error_breakdown?: Array<Record<string, unknown>>
            open_findings?: Array<Record<string, unknown>>
          }
          const eventFailures = Array.isArray(body.event_failures) ? body.event_failures : []
          const groups = eventFailures
            .map((ef) => ({
              code: String(ef.error_code ?? ef.event_name ?? 'UNKNOWN_ERROR'),
              message: `${ef.event_name ?? 'error'}${ef.path ? ` (${ef.path})` : ''}`,
              count: Number(ef.cnt ?? 0),
              unique_visitors: Number(ef.unique_visitors ?? 0),
              path: ef.path ?? null,
              last_seen: body.generated_at ?? null,
            }))
            .sort((a, b) => b.count - a.count)
          const eventErrorTotal = groups.reduce((acc, g) => acc + g.count, 0)
          const mcpErrTotal =
            typeof body.mcp_errors?.real_server_errors === 'number'
              ? body.mcp_errors.real_server_errors
              : 0
          const openFindings = Array.isArray(body.open_findings) ? body.open_findings : []
          const runtimeErrorTotal = eventErrorTotal + mcpErrTotal
          const openFindingsCount = openFindings.length
          const runtimeErrorGroupsCount = groups.length
          const totalIssues = runtimeErrorTotal + openFindingsCount
          const errorNotices: string[] = []
          if (openFindingsCount > 0) {
            errorNotices.push(
              runtimeErrorTotal === 0
                ? `total_errors=0 counts runtime/MCP error events only; ${openFindingsCount} active open_findings exist (total_issues=${totalIssues}). Inspect open_findings or run \`wrangler tail\` for live Cloudflare Worker runtime logs.`
                : `${openFindingsCount} active open_findings exist alongside ${runtimeErrorTotal} runtime/MCP error(s) across ${runtimeErrorGroupsCount} group(s) (total_issues=${totalIssues}).`,
            )
          }
          return okResult(
            APP_LOGS_SPEC.id,
            {
              source: 'remote_dashboard',
              log_source: 'control_plane_errors',
              worker_runtime_logs_hint:
                'Aggregates Control Plane error events, MCP errors, and open findings; for live Cloudflare Worker runtime stdout/exceptions, run `wrangler tail`.',
              app_id: remoteTarget.appId,
              project_id: remoteTarget.appId,
              env: remoteTarget.env,
              endpoint,
              days: body.days ?? 7,
              window_from: body.window_from ?? null,
              window_to: body.window_to ?? null,
              total_errors: runtimeErrorTotal,
              runtime_error_groups_count: runtimeErrorGroupsCount,
              open_findings_count: openFindingsCount,
              total_issues: totalIssues,
              groups,
              event_failures: eventFailures,
              mcp_errors: body.mcp_errors ?? null,
              open_findings: openFindings,
              snapshot_health: body.snapshot_health ?? null,
              snapshot_error_breakdown: Array.isArray(body.snapshot_error_breakdown)
                ? body.snapshot_error_breakdown
                : [],
            },
            {
              jsonlItems: groups,
              ...(errorNotices.length > 0 ? { notices: errorNotices } : {}),
            },
          )
        }
        notices.push(
          `Remote AISaaS Console query (${endpoint}) returned HTTP ${res.status}; fell back to local state.`,
        )
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        notices.push(
          `Remote AISaaS Console query (${endpoint}) unavailable (${msg}); fell back to local state.`,
        )
      }
    }

    const file = resolveLocalLogFilePath(dir, explicitFile, 'logs.jsonl')
    const entries = readJsonlRecords<Record<string, unknown>>(file).filter(
      (e) => String(e.level ?? '').toLowerCase() === 'error' || Boolean(e.error),
    )

    const grouped = new Map<
      string,
      { code: string; message: string; count: number; last_seen: string | null }
    >()
    for (const e of entries) {
      const code = String(e.code ?? 'UNKNOWN_ERROR')
      const message = String(e.message ?? e.error ?? '')
      const key = `${code}::${message}`
      const ts =
        typeof e.timestamp === 'string'
          ? e.timestamp
          : typeof e.created_at === 'string'
            ? e.created_at
            : null
      const prev = grouped.get(key)
      if (prev) {
        prev.count++
        if (ts) prev.last_seen = ts
      } else {
        grouped.set(key, { code, message, count: 1, last_seen: ts })
      }
    }

    const groups = Array.from(grouped.values()).sort((a, b) => b.count - a.count)
    return okResult(
      APP_LOGS_SPEC.id,
      {
        source: 'local_state',
        log_source: 'local_cli_logs',
        worker_runtime_logs_hint:
          'Aggregates local CLI JSONL error records; for live Cloudflare Worker runtime stdout/exceptions, run `wrangler tail`.',
        file,
        total_errors: entries.length,
        runtime_error_groups_count: groups.length,
        open_findings_count: 0,
        total_issues: entries.length,
        groups,
      },
      {
        jsonlItems: groups,
        notices,
        ...(localOnlyAuthEnv ? { verdict: 'inconclusive' as const } : {}),
      },
    )
  }

  const level = getStringFlag(ctx.flags, 'level')
  const failuresMode = getBooleanFlag(ctx.flags, 'failures')
  const limitRaw = Number(getStringFlag(ctx.flags, 'limit') ?? '100')
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 100

  if (remoteTarget) {
    const endpoint = controlApiPath('/loop-logs')
    const url = new URL(endpoint, remoteTarget.dashboardUrl)
    url.searchParams.set('project_id', remoteTarget.appId)
    url.searchParams.set('env', remoteTarget.env)
    url.searchParams.set('limit', String(limit))
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${remoteTarget.token}`,
    }

    try {
      const res = await fetch(url.toString(), {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      })
      if (res.ok) {
        const body = (await res.json()) as
          | {
              logs?: unknown[]
              entries?: unknown[]
              data?: unknown[]
            }
          | unknown[]
        const rawList = Array.isArray(body)
          ? body
          : Array.isArray(body.logs)
            ? body.logs
            : Array.isArray(body.entries)
              ? body.entries
              : Array.isArray(body.data)
                ? body.data
                : []
        let entries = rawList.filter(
          (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'),
        )
        if (level) {
          const wanted = level.toLowerCase()
          entries = entries.filter((e) => deriveLogEntryLevel(e) === wanted)
        }
        const failureSummaryData = failuresMode ? summarizeLogFailures(entries) : null
        const returnedEntries = failureSummaryData
          ? failureSummaryData.entries.slice(-limit)
          : entries.slice(-limit)
        return okResult(
          APP_LOGS_SPEC.id,
          {
            source: 'remote_dashboard',
            log_source: 'control_plane_loop_logs',
            worker_runtime_logs_hint:
              'Returns Control Plane CLI LoopLogs (/v1/control/loop-logs), not Cloudflare Worker runtime stdout/exceptions. For live Worker runtime logs, run `wrangler tail`.',
            app_id: remoteTarget.appId,
            project_id: remoteTarget.appId,
            env: remoteTarget.env,
            endpoint,
            count: returnedEntries.length,
            entries: returnedEntries,
            ...(failureSummaryData ? { failure_summary: failureSummaryData.failure_summary } : {}),
          },
          {
            jsonlItems: returnedEntries,
            notices: [
              'Showing Control Plane CLI LoopLogs (log_source=control_plane_loop_logs), not Cloudflare Worker runtime logs. Run `wrangler tail` for live Worker stdout/exceptions.',
            ],
          },
        )
      }
      notices.push(
        `Remote AISaaS Console query (${endpoint}) returned HTTP ${res.status}; fell back to local state.`,
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      notices.push(
        `Remote AISaaS Console query (${endpoint}) unavailable (${msg}); fell back to local state.`,
      )
    }
  }

  const file = resolveLocalLogFilePath(dir, explicitFile, 'logs.jsonl')
  let entries = readJsonlRecords<Record<string, unknown>>(file)
  if (level) {
    entries = entries.filter(
      (e) => String(e.level ?? '').toLowerCase() === level.toLowerCase(),
    )
  }
  const failureSummaryData = failuresMode ? summarizeLogFailures(entries) : null
  let returnedEntries: Array<Record<string, unknown>> = failureSummaryData
    ? failureSummaryData.entries
    : entries
  if (Number.isFinite(limit) && limit > 0) {
    returnedEntries = returnedEntries.slice(-limit)
  }

  return okResult(
    APP_LOGS_SPEC.id,
    {
      source: 'local_state',
      log_source: 'local_cli_logs',
      worker_runtime_logs_hint:
        'Reads local CLI JSONL logs, not Cloudflare Worker runtime stdout/exceptions. For live Worker runtime logs, run `wrangler tail`.',
      file,
      count: returnedEntries.length,
      entries: returnedEntries,
      ...(failureSummaryData ? { failure_summary: failureSummaryData.failure_summary } : {}),
    },
    {
      jsonlItems: returnedEntries,
      notices,
      ...(localOnlyAuthEnv ? { verdict: 'inconclusive' as const } : {}),
    },
  )
}
