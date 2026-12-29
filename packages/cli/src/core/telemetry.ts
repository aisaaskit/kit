import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  LoopLogEntrySchema,
  type FailureCategory,
  type LoopId,
  type LoopLogEntry,
  type LoopPhase,
} from '@aisaaskit/contracts'
import { getStringFlag, type FlagValue } from './argv.js'
import { writeFileAtomicSecure } from './atomic-fs.js'
import { resolveOptionalConsoleCredentials } from './console-client.js'
import { makeId, type CommandResult } from './envelope.js'
import { resolveConfigDir } from './paths.js'
import { parseYaml } from './yaml.js'

const SKIP_TELEMETRY_COMMANDS = new Set([
  'cli.help',
  'schema.query',
  'base.version',
  'project.logs',
  'project.runtime',
  'ops.loops',
  'ops.patrol.loops',
])

function inferLoopId(commandId: string): LoopId {
  if (
    commandId === 'base.doctor' ||
    commandId.startsWith('plugin.') ||
    commandId.startsWith('skill.')
  ) {
    return 'L2_sdk_cli_qa_repair'
  }
  if (
    commandId.startsWith('discover.') ||
    commandId.startsWith('growth.') ||
    commandId.startsWith('ml.')
  ) {
    return 'L3_saas_growth_conversion'
  }
  if (
    commandId.startsWith('ops.patrol.') ||
    commandId.startsWith('ops.meta.') ||
    commandId.startsWith('console.ai.')
  ) {
    return 'L4_meta_evolve'
  }
  return 'L1_saas_qa_repair'
}

function inferPhase(commandId: string): LoopPhase {
  if (
    commandId.startsWith('discover.') ||
    commandId.startsWith('research.') ||
    commandId.startsWith('growth.') ||
    commandId.endsWith('.list') ||
    commandId.endsWith('.inspect') ||
    commandId.endsWith('.status') ||
    commandId.endsWith('.show') ||
    commandId === 'base.whoami' ||
    commandId === 'base.doctor'
  ) {
    return 'detect'
  }
  if (commandId.includes('triage') || commandId.includes('finding') || commandId.includes('audit')) {
    return 'diagnose'
  }
  if (commandId.includes('plan') || commandId.includes('brief') || commandId.includes('propose')) {
    return 'plan'
  }
  if (
    commandId.includes('verify') ||
    commandId.includes('smoke') ||
    commandId.includes('walkthrough') ||
    commandId.includes('check') ||
    commandId.includes('eval') ||
    commandId.includes('doctor')
  ) {
    return 'verify'
  }
  if (commandId.includes('promote') || commandId.includes('evolve') || commandId.includes('sync')) {
    return 'learn'
  }
  return 'act'
}

function inferProjectId(projectDir: string): string {
  const profilePath = resolve(projectDir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const parsed = parseYaml(readFileSync(profilePath, 'utf8'))
      if (typeof parsed.project_id === 'string' && parsed.project_id.trim()) {
        return parsed.project_id.trim()
      }
    } catch {
      // ignore
    }
  }
  const cfgPath = resolve(projectDir, 'aisaas.config.ts')
  if (existsSync(cfgPath)) {
    try {
      const raw = readFileSync(cfgPath, 'utf8')
      const m = raw.match(/projectId\s*:\s*['"]([^'"]+)['"]/)
      if (m?.[1]) return m[1]
    } catch {
      // ignore
    }
  }
  return '_platform'
}

const CLI_OR_TOOLCHAIN_GATE_CODES = new Set([
  'CLI_VERSION_BLOCKED',
  'DIRTY_WORKTREE',
  'SDK_POLICY_DOCTOR_FAILED',
  'DOCTOR_AUDIT_FAILED',
  'SKILL_DOCTOR_FAILED',
  'CONTRACT_AUDIT_FAILED',
])

export function mapFailureCategory(
  rawCategory: string | undefined,
  exitCode: number,
  errorCode?: string | null,
): FailureCategory | null {
  if (!rawCategory) return null
  if (exitCode === 4 || exitCode === 6 || exitCode === 8 || rawCategory === 'auth' || rawCategory === 'permission') {
    return 'permission_or_budget_blocked'
  }
  if (exitCode === 5 || rawCategory === 'network' || rawCategory === 'remote') {
    return 'env_or_browser_flaky'
  }
  if (rawCategory === 'gate') {
    if (errorCode && CLI_OR_TOOLCHAIN_GATE_CODES.has(errorCode)) {
      return 'tool_or_cli_error'
    }
    return 'product_defect'
  }
  return 'tool_or_cli_error'
}

function extractGraphNodeIds(data: unknown): string[] {
  if (!data || typeof data !== 'object') return []
  const rec = data as Record<string, unknown>
  if (Array.isArray(rec.affected_node_ids)) {
    return rec.affected_node_ids.map(String).slice(0, 20)
  }
  if (Array.isArray(rec.graph_node_ids)) {
    return rec.graph_node_ids.map(String).slice(0, 20)
  }
  return []
}

function extractArtifactRefs(data: unknown): string[] {
  if (!data || typeof data !== 'object') return []
  const rec = data as Record<string, unknown>
  const refs: string[] = []
  const pushRef = (val: unknown) => {
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed && !refs.includes(trimmed)) {
        refs.push(trimmed)
      }
    }
  }
  if (Array.isArray(rec.r2_artifact_refs)) {
    for (const item of rec.r2_artifact_refs) pushRef(item)
  }
  if (Array.isArray(rec.artifact_refs)) {
    for (const item of rec.artifact_refs) pushRef(item)
  }
  pushRef(rec.artifact_ref)
  return refs.slice(0, 20)
}

function resolveStateDir(
  cwd: string,
  flags: Record<string, FlagValue>,
): { stateDir: string; projectDir: string; isProjectLocal: boolean } {
  const dirFlag = getStringFlag(flags, 'dir')
  const projectDir = resolve(cwd, dirFlag ?? '.')
  const localAisaasDir = resolve(projectDir, '.aisaas')
  if (existsSync(localAisaasDir)) {
    return { stateDir: join(localAisaasDir, 'state'), projectDir, isProjectLocal: true }
  }
  return { stateDir: getGlobalStateDir(), projectDir, isProjectLocal: false }
}

export const EVOLUTION_LOOP_LOGS_FILE = 'evolution-loop-logs.jsonl'
export const EVOLUTION_LOOP_LOGS_CURSOR = 'evolution-loop-logs.cursor'
export const HELD_LOOP_LOGS_FILE = 'loop-logs.held.jsonl'

export interface TelemetryQueueScope {
  env: 'local' | 'sandbox' | 'production'
  destination?: string | null
  workspaceId?: string | null
  projectId?: string | null
}

function sanitizeQueueToken(raw: string | null | undefined, fallback: string): string {
  const cleaned = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return cleaned || fallback
}

export function normalizeDestinationOrigin(baseUrl: string | null | undefined): string {
  if (!baseUrl || !baseUrl.trim()) return 'local'
  try {
    return new URL(baseUrl.trim()).origin.toLowerCase()
  } catch {
    return baseUrl.trim().replace(/\/+$/, '').toLowerCase()
  }
}

export function buildScopedQueueFiles(scope: TelemetryQueueScope): {
  queueKey: string
  fileName: string
  cursorFileName: string
} {
  const workspace = sanitizeQueueToken(scope.workspaceId, 'default')
  const project = sanitizeQueueToken(scope.projectId, '_platform')
  const destination = normalizeDestinationOrigin(scope.destination)
  const env = scope.env
  const digest = createHash('sha256')
    .update(`${workspace}|${project}|${destination}|${env}`)
    .digest('hex')
    .slice(0, 12)
  const queueKey = `${env}.${project}.${digest}`
  return {
    queueKey,
    fileName: `loop-logs.${queueKey}.jsonl`,
    cursorFileName: `loop-logs.${queueKey}.cursor`,
  }
}

export function buildScopedCursorFileName(opts: {
  baseFileName: string
  env?: 'sandbox' | 'production'
  destination: string
  workspaceId?: string | null
  projectId?: string | null
}): string {
  const stem = opts.baseFileName.replace(/\.jsonl$/i, '')
  const workspace = sanitizeQueueToken(opts.workspaceId, 'default')
  const project = sanitizeQueueToken(opts.projectId, 'any')
  const destination = normalizeDestinationOrigin(opts.destination)
  const env = opts.env ?? 'any'
  const digest = createHash('sha256')
    .update(`${stem}|${workspace}|${project}|${destination}|${env}`)
    .digest('hex')
    .slice(0, 12)
  return `${stem}.${env}.${digest}.cursor`
}

export function shouldMirrorToEvolutionPlane(entry: Pick<LoopLogEntry, 'loop_id' | 'outcome'>): boolean {
  return (
    entry.loop_id === 'L2_sdk_cli_qa_repair' ||
    entry.loop_id === 'L4_meta_evolve' ||
    entry.outcome === 'failed'
  )
}

function readScopedAuthJsonCredentials(
  envName: 'production' | 'sandbox',
  env: NodeJS.ProcessEnv = process.env,
): { dashboardUrl?: string; token?: string; workspaceId?: string } {
  const authPath = join(resolveConfigDir({ env }), 'auth.json')
  if (!existsSync(authPath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(authPath, 'utf8')) as Record<string, unknown>
    const profiles =
      parsed.profiles && typeof parsed.profiles === 'object'
        ? (parsed.profiles as Record<string, unknown>)
        : undefined
    const scoped =
      (profiles?.[envName] && typeof profiles[envName] === 'object'
        ? (profiles[envName] as Record<string, unknown>)
        : undefined) ??
      (parsed[envName] && typeof parsed[envName] === 'object'
        ? (parsed[envName] as Record<string, unknown>)
        : undefined)
    if (!scoped) return {}
    const pick = (keys: string[]): string | undefined => {
      for (const k of keys) {
        const val = scoped[k]
        if (typeof val === 'string' && val.trim()) return val.trim()
      }
      return undefined
    }
    return {
      dashboardUrl: pick(['console_url', 'dashboard_url', 'control_url', 'url', 'dashboardUrl']),
      token: pick(['token', 'api_token', 'access_token', 'control_token', 'apiToken']),
      workspaceId: pick(['workspace_id', 'workspaceId', 'workspace']),
    }
  } catch {
    return {}
  }
}

/**
 * Strictly resolve telemetry destination credentials for `sandbox` or `production`.
 * NEVER falls back from `sandbox` to `production` or resolves remote destinations for `local`.
 */
export function resolveStrictTelemetryConsoleCredentials(
  envName: 'production' | 'sandbox',
  opts?: { workspaceId?: string },
): { dashboardUrl?: string; token?: string; workspaceId?: string } {
  const primary = resolveOptionalConsoleCredentials(envName, {
    consoleEnv: envName,
    ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
  })
  const authJson = readScopedAuthJsonCredentials(envName)
  if (primary.dashboardUrl && primary.token) {
    return {
      dashboardUrl: primary.dashboardUrl,
      token: primary.token,
      workspaceId: opts?.workspaceId ?? primary.workspaceId ?? authJson.workspaceId,
    }
  }
  if (authJson.dashboardUrl && authJson.token) {
    return {
      dashboardUrl: authJson.dashboardUrl,
      token: authJson.token,
      workspaceId: opts?.workspaceId ?? authJson.workspaceId ?? primary.workspaceId,
    }
  }
  return {}
}

export function getGlobalStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveConfigDir({ env }), 'state')
}

function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  const normTarget = resolve(targetPath).replace(/\\/g, '/')
  const normRoot = resolve(rootDir).replace(/\\/g, '/').replace(/\/+$/, '')
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`)
}

function isTempDirectoryPath(targetPath: string | undefined): boolean {
  if (!targetPath || !targetPath.trim()) return false
  const normalized = resolve(targetPath).replace(/\\/g, '/')
  const tempRoots = [tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders']
  for (const root of tempRoots) {
    if (isPathInsideDir(normalized, root)) {
      return true
    }
  }
  return false
}

export interface ShouldSkipGlobalLogAppendOptions {
  cwd?: string
  projectDir?: string
  projectId?: string
  globalStateDir?: string
  env?: NodeJS.ProcessEnv
}

export function shouldSkipGlobalLogAppend(opts: ShouldSkipGlobalLogAppendOptions): boolean {
  const env = opts.env ?? process.env

  if (env.AISAAS_DISABLE_GLOBAL_LOGS === '1') {
    return true
  }

  if (opts.projectId && (opts.projectId.includes('{{') || opts.projectId.includes('}}'))) {
    return true
  }

  const defaultGlobalStateDir = resolve(join(homedir(), '.config', 'aisaas', 'state'))
  const effectiveGlobalStateDir = opts.globalStateDir
    ? resolve(opts.globalStateDir)
    : resolve(getGlobalStateDir(env))
  const isCustomGlobalOverride = effectiveGlobalStateDir !== defaultGlobalStateDir

  if (isCustomGlobalOverride) {
    return false
  }

  if (env.VITEST === 'true' || env.NODE_ENV === 'test') {
    return true
  }

  if (env.AISAAS_FORCE_GLOBAL_LOGS !== '1') {
    if (isTempDirectoryPath(opts.cwd) || isTempDirectoryPath(opts.projectDir)) {
      return true
    }
  }

  return false
}

export function recordCliExecutionTelemetry(opts: {
  cwd: string
  flags: Record<string, FlagValue>
  result: CommandResult
  durationMs: number
}): void {
  if (process.env.AISAAS_NO_TELEMETRY === '1') {
    return
  }
  const env = opts.result.envelope
  if (SKIP_TELEMETRY_COMMANDS.has(env.command_id)) {
    return
  }

  try {
    const { stateDir, projectDir, isProjectLocal } = resolveStateDir(opts.cwd, opts.flags)
    const globalStateDir = getGlobalStateDir()

    const nowIso = new Date().toISOString()
    const envelopeTargetEnv =
      typeof env.target?.env === 'string' && env.target.env.trim()
        ? env.target.env.trim()
        : undefined
    const envNameRaw =
      getStringFlag(opts.flags, 'env') ?? envelopeTargetEnv ?? process.env.AISAAS_ENV
    const targetEnv =
      envNameRaw === 'production' || envNameRaw === 'sandbox' || envNameRaw === 'local'
        ? envNameRaw
        : 'local'
    const projectId =
      getStringFlag(opts.flags, 'project') ??
      getStringFlag(opts.flags, 'project-id') ??
      inferProjectId(projectDir)

    const skipGlobal = shouldSkipGlobalLogAppend({
      cwd: opts.cwd,
      projectDir,
      projectId,
      globalStateDir,
    })

    if (!isProjectLocal && skipGlobal) {
      return
    }

    mkdirSync(stateDir, { recursive: true })

    const outcome = env.ok
      ? 'completed'
      : env.status === 'blocked'
        ? 'blocked'
        : 'failed'

    const loopEntry: LoopLogEntry = LoopLogEntrySchema.parse({
      log_id: makeId('log'),
      loop_id: inferLoopId(env.command_id),
      workflow_id: `cli:${env.command_id.split('.')[0]}`,
      ticket_id: getStringFlag(opts.flags, 'ticket-id') ?? getStringFlag(opts.flags, 'ticket') ?? 'cli-interactive',
      run_id: env.run_id ?? makeId('run'),
      step_id: env.command_id,
      attempt_id: 'attempt-1',
      project_id: projectId,
      env: targetEnv,
      phase: inferPhase(env.command_id),
      agent_id: process.env.AISAAS_AGENT_ID || 'cli-local',
      model_profile_id: process.env.AISAAS_MODEL_PROFILE_ID || 'deterministic-cli',
      command: env.command_id,
      duration_ms: Math.max(0, Math.round(opts.durationMs)),
      outcome,
      verdict: env.verdict ?? 'not_applicable',
      failure_code: env.error?.code ?? null,
      failure_category: mapFailureCategory(
        env.error?.category,
        opts.result.exitCode,
        env.error?.code,
      ),
      graph_node_ids: extractGraphNodeIds(env.data),
      artifact_refs: extractArtifactRefs(env.data),
      tokens_in: 0,
      tokens_out: 0,
      cost_usd: 0,
      created_at: nowIso,
    })

    const loopLine = JSON.stringify(loopEntry) + '\n'
    appendFileSync(join(stateDir, 'loop-logs.jsonl'), loopLine, 'utf8')

    const runtimeLog = {
      timestamp: nowIso,
      level: env.ok ? 'info' : 'error',
      code: env.error?.code ?? 'OK',
      command_id: env.command_id,
      project_id: projectId,
      env: targetEnv,
      exit_code: opts.result.exitCode,
      verdict: env.verdict ?? 'not_applicable',
      duration_ms: Math.max(0, Math.round(opts.durationMs)),
      message: env.error?.reason ?? `${env.command_id} completed (${env.verdict ?? 'ok'})`,
    }
    const runtimeLine = JSON.stringify(runtimeLog) + '\n'
    appendFileSync(join(stateDir, 'logs.jsonl'), runtimeLine, 'utf8')

    if (resolve(stateDir) !== resolve(globalStateDir) && !skipGlobal) {
      mkdirSync(globalStateDir, { recursive: true })
      appendFileSync(join(globalStateDir, 'loop-logs.jsonl'), loopLine, 'utf8')
      appendFileSync(join(globalStateDir, 'logs.jsonl'), runtimeLine, 'utf8')
    }

    // P0-02: `local` telemetry stays on the local machine by default — never enqueue or ship to Console.
    if ((targetEnv === 'sandbox' || targetEnv === 'production') && !skipGlobal) {
      const explicitWorkspace =
        getStringFlag(opts.flags, 'workspace')?.trim() ||
        process.env.AISAAS_WORKSPACE_ID?.trim() ||
        undefined
      const strictCreds = resolveStrictTelemetryConsoleCredentials(targetEnv, {
        workspaceId: explicitWorkspace,
      })
      const scoped = buildScopedQueueFiles({
        env: targetEnv,
        destination: strictCreds.dashboardUrl ?? 'unconfigured',
        workspaceId: strictCreds.workspaceId ?? explicitWorkspace ?? null,
        projectId,
      })
      appendFileSync(join(stateDir, scoped.fileName), loopLine, 'utf8')

      if (strictCreds.dashboardUrl && strictCreds.token) {
        spawnAutoSyncFlush(stateDir, targetEnv, {
          fileName: scoped.fileName,
          cursorFileName: scoped.cursorFileName,
          dashboardUrl: strictCreds.dashboardUrl,
          token: strictCreds.token,
          projectId,
          workspaceId: strictCreds.workspaceId ?? explicitWorkspace,
        })
      }
    }

    // Explicit evolution mirror policy: ONLY L2/L4 or failed sandbox events mirror to production evolution queue.
    if (targetEnv === 'sandbox' && shouldMirrorToEvolutionPlane(loopEntry) && !skipGlobal) {
      mkdirSync(globalStateDir, { recursive: true })
      appendFileSync(join(globalStateDir, EVOLUTION_LOOP_LOGS_FILE), loopLine, 'utf8')
      const prodCreds = resolveStrictTelemetryConsoleCredentials('production')
      if (prodCreds.dashboardUrl && prodCreds.token) {
        spawnAutoSyncFlush(globalStateDir, 'production', {
          fileName: EVOLUTION_LOOP_LOGS_FILE,
          dashboardUrl: prodCreds.dashboardUrl,
          token: prodCreds.token,
          workspaceId: prodCreds.workspaceId,
          allowEvolutionMirror: true,
        })
      }
    }
  } catch {
    // Telemetry must NEVER break CLI execution
  }
}

const AUTO_SYNC_BATCH_MAX = 50
const FLUSH_LOCK_STALE_MS = 60_000

function acquireFlushLock(lockPath: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeSync(fd, `${process.pid}\n${Date.now()}\n`)
      } finally {
        closeSync(fd)
      }
      return true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'EEXIST') return false
      try {
        const st = statSync(lockPath)
        if (Date.now() - st.mtimeMs > FLUSH_LOCK_STALE_MS) {
          unlinkSync(lockPath)
          continue
        }
      } catch {
        continue
      }
      return false
    }
  }
  return false
}

function releaseFlushLock(lockPath: string): void {
  try {
    unlinkSync(lockPath)
  } catch {
    // ignore cleanup errors
  }
}

export type LoopLogRecordDisposition =
  | 'send'
  | 'skip_local'
  | 'skip_other_env'
  | 'skip_other_scope'
  | 'skip_evolution_policy'
  | 'hold_unattributable'

export function classifyLoopLogRecordForDestination(
  record: Record<string, unknown>,
  opts: {
    env?: 'sandbox' | 'production'
    projectId?: string
    workspaceId?: string
    allowEvolutionMirror?: boolean
  },
): LoopLogRecordDisposition {
  const rawEnv = typeof record.env === 'string' ? record.env.trim().toLowerCase() : ''
  const normEnv = rawEnv === 'prod' ? 'production' : rawEnv
  if (normEnv === 'local') {
    return 'skip_local'
  }
  if (normEnv !== 'sandbox' && normEnv !== 'production') {
    return 'hold_unattributable'
  }

  if (opts.projectId) {
    const recProject = typeof record.project_id === 'string' ? record.project_id.trim() : ''
    if (!recProject) {
      return 'hold_unattributable'
    }
    if (recProject !== opts.projectId) {
      return 'skip_other_scope'
    }
  }

  if (opts.workspaceId) {
    const recWorkspace =
      typeof record.workspace_id === 'string' && record.workspace_id.trim()
        ? record.workspace_id.trim()
        : null
    if (recWorkspace && recWorkspace !== opts.workspaceId) {
      return 'skip_other_scope'
    }
  }

  if (opts.allowEvolutionMirror) {
    if (normEnv !== 'sandbox') {
      return opts.env && normEnv !== opts.env ? 'skip_other_env' : 'skip_evolution_policy'
    }
    const loopId = typeof record.loop_id === 'string' ? record.loop_id : ''
    const outcome = typeof record.outcome === 'string' ? record.outcome : ''
    const eligible =
      loopId === 'L2_sdk_cli_qa_repair' ||
      loopId === 'L4_meta_evolve' ||
      outcome === 'failed'
    return eligible ? 'send' : 'skip_evolution_policy'
  }

  if (opts.env && normEnv !== opts.env) {
    return 'skip_other_env'
  }

  return 'send'
}

function recordHeldUnattributableEntries(
  stateDir: string,
  entries: Array<{ line_index: number; raw: string; log_id: string | null }>,
): void {
  if (entries.length === 0) return
  try {
    mkdirSync(stateDir, { recursive: true })
    const heldPath = join(stateDir, HELD_LOOP_LOGS_FILE)
    const existingKeys = new Set<string>()
    if (existsSync(heldPath)) {
      for (const line of readFileSync(heldPath, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line) as { dedupe_key?: string }
          if (parsed.dedupe_key) existingKeys.add(parsed.dedupe_key)
        } catch {
          // ignore corrupt held line
        }
      }
    }
    const toAppend: string[] = []
    for (const item of entries) {
      const dedupeKey = item.log_id
        ? `id:${item.log_id}`
        : `sha:${createHash('sha256').update(item.raw).digest('hex').slice(0, 16)}`
      if (existingKeys.has(dedupeKey)) continue
      existingKeys.add(dedupeKey)
      toAppend.push(
        JSON.stringify({
          dedupe_key: dedupeKey,
          line_index: item.line_index,
          log_id: item.log_id,
          reason: 'unattributable_legacy_record',
          held_at: new Date().toISOString(),
          raw: item.raw,
        }) + '\n',
      )
    }
    if (toAppend.length > 0) {
      appendFileSync(heldPath, toAppend.join(''), 'utf8')
    }
  } catch {
    // never break flush on held-ledger write failure
  }
}

export interface FlushLoopLogsOptions {
  stateDir: string
  baseUrl: string
  token: string
  fetchImpl?: typeof fetch
  max?: number
  fileName?: string
  cursorFileName?: string
  /** Strict destination environment filter. Required for mixed legacy queues to prevent cross-env leaks. */
  env?: 'sandbox' | 'production'
  /** Optional project scope filter. */
  projectId?: string
  /** Optional workspace scope filter. */
  workspaceId?: string
  /** Explicitly authorize evolution mirror flush (only L2/L4/failed sandbox records -> production). */
  allowEvolutionMirror?: boolean
}

export interface FlushLoopLogsResult {
  sent: number
  advanced: boolean
  status?: number
  skipped_locked?: boolean
  held?: number
  skipped_local?: number
  skipped_other_env?: number
  skipped_other_scope?: number
  skipped_evolution_policy?: number
  ambiguous_env?: boolean
  network_error?: string
  cursor_file?: string
}

/**
 * Destination-isolated, per-record cursor flush with exclusive lockfile:
 * - Reads unsynced loop-log lines after the destination-scoped cursor (line index).
 * - Inspects each record's ownership individually (`local` stays local; missing-env legacy records
 *   are held in `loop-logs.held.jsonl` instead of leaking; wrong-env/wrong-scope records are skipped
 *   for this destination while remaining available to their own destination cursor).
 * - Enforces evolution mirror eligibility when flushing `evolution-loop-logs.jsonl`.
 * - Advances cursor atomically ONLY on HTTP 200 (never skips failed records on 503/disconnect/restart).
 */
export async function flushLoopLogsOnce(opts: FlushLoopLogsOptions): Promise<FlushLoopLogsResult> {
  const fileName = opts.fileName ?? 'loop-logs.jsonl'
  const file = join(opts.stateDir, fileName)
  const allowEvolutionMirror =
    opts.allowEvolutionMirror === true || fileName === EVOLUTION_LOOP_LOGS_FILE
  const hasExplicitScope = Boolean(
    opts.env || opts.workspaceId || opts.projectId || allowEvolutionMirror,
  )
  const cursorFileName =
    opts.cursorFileName ??
    (hasExplicitScope
      ? buildScopedCursorFileName({
          baseFileName: fileName,
          env: opts.env,
          destination: opts.baseUrl,
          workspaceId: opts.workspaceId,
          projectId: opts.projectId,
        })
      : fileName === 'loop-logs.jsonl'
        ? 'loop-logs.cursor'
        : `${fileName.replace(/\.jsonl$/i, '')}.cursor`)
  const cursorFile = join(opts.stateDir, cursorFileName)
  if (!existsSync(file)) return { sent: 0, advanced: false, cursor_file: cursorFileName }

  const lockPath = `${cursorFile}.lock`
  if (!acquireFlushLock(lockPath)) {
    return { sent: 0, advanced: false, skipped_locked: true, cursor_file: cursorFileName }
  }

  try {
    let cursor = 0
    if (existsSync(cursorFile)) {
      const n = Number.parseInt(readFileSync(cursorFile, 'utf8').trim(), 10)
      if (Number.isFinite(n) && n > 0) cursor = n
    }
    const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim().length > 0)
    if (cursor > lines.length) cursor = 0
    if (cursor >= lines.length) {
      return { sent: 0, advanced: false, cursor_file: cursorFileName }
    }

    const maxBatch = Math.max(1, opts.max ?? AUTO_SYNC_BATCH_MAX)
    const logs: Record<string, unknown>[] = []
    const seenRemoteEnvs = new Set<string>()
    const heldEntries: Array<{ line_index: number; raw: string; log_id: string | null }> = []
    let skippedLocal = 0
    let skippedOtherEnv = 0
    let skippedOtherScope = 0
    let skippedEvolutionPolicy = 0
    let nextCursor = cursor

    for (let idx = cursor; idx < lines.length; idx++) {
      const rawLine = lines[idx]!
      let parsed: unknown
      try {
        parsed = JSON.parse(rawLine)
      } catch {
        // Corrupt line: skip and advance past it only once batch completes
        nextCursor = idx + 1
        continue
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        heldEntries.push({ line_index: idx, raw: rawLine, log_id: null })
        nextCursor = idx + 1
        continue
      }
      const rec = parsed as Record<string, unknown>
      const disposition = classifyLoopLogRecordForDestination(rec, {
        env: opts.env,
        projectId: opts.projectId,
        workspaceId: opts.workspaceId,
        allowEvolutionMirror,
      })

      if (disposition === 'send') {
        const recEnv = String(rec.env ?? '').trim().toLowerCase()
        const normEnv = recEnv === 'prod' ? 'production' : recEnv
        if (!opts.env && !allowEvolutionMirror) {
          seenRemoteEnvs.add(normEnv)
          if (seenRemoteEnvs.size > 1) {
            // Mixed remote envs in legacy queue without explicit destination env -> fail closed!
            recordHeldUnattributableEntries(opts.stateDir, heldEntries)
            return {
              sent: 0,
              advanced: false,
              ambiguous_env: true,
              held: heldEntries.length,
              skipped_local: skippedLocal,
              skipped_other_env: skippedOtherEnv,
              skipped_other_scope: skippedOtherScope,
              skipped_evolution_policy: skippedEvolutionPolicy,
              cursor_file: cursorFileName,
            }
          }
        }
        logs.push(rec)
        nextCursor = idx + 1
        if (logs.length >= maxBatch) {
          break
        }
      } else {
        if (disposition === 'hold_unattributable') {
          heldEntries.push({
            line_index: idx,
            raw: rawLine,
            log_id: typeof rec.log_id === 'string' ? rec.log_id : null,
          })
        } else if (disposition === 'skip_local') {
          skippedLocal += 1
        } else if (disposition === 'skip_other_env') {
          skippedOtherEnv += 1
        } else if (disposition === 'skip_other_scope') {
          skippedOtherScope += 1
        } else if (disposition === 'skip_evolution_policy') {
          skippedEvolutionPolicy += 1
        }
        nextCursor = idx + 1
      }
    }

    if (heldEntries.length > 0) {
      recordHeldUnattributableEntries(opts.stateDir, heldEntries)
    }

    const stats = {
      ...(heldEntries.length > 0 ? { held: heldEntries.length } : {}),
      ...(skippedLocal > 0 ? { skipped_local: skippedLocal } : {}),
      ...(skippedOtherEnv > 0 ? { skipped_other_env: skippedOtherEnv } : {}),
      ...(skippedOtherScope > 0 ? { skipped_other_scope: skippedOtherScope } : {}),
      ...(skippedEvolutionPolicy > 0 ? { skipped_evolution_policy: skippedEvolutionPolicy } : {}),
      cursor_file: cursorFileName,
    }

    if (logs.length === 0) {
      if (nextCursor > cursor) {
        writeFileAtomicSecure(cursorFile, String(nextCursor), 0o600)
        return { sent: 0, advanced: true, ...stats }
      }
      return { sent: 0, advanced: false, ...stats }
    }

    const fetchFn = opts.fetchImpl ?? globalThis.fetch
    let res: Response
    try {
      res = await fetchFn(`${opts.baseUrl.replace(/\/+$/, '')}/v1/control/loop-logs/batch`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${opts.token}`,
        },
        body: JSON.stringify({ logs }),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      })
    } catch (err) {
      return {
        sent: logs.length,
        advanced: false,
        network_error: err instanceof Error ? err.message : String(err),
        ...stats,
      }
    }

    if (res.status !== 200) {
      return { sent: logs.length, advanced: false, status: res.status, ...stats }
    }
    writeFileAtomicSecure(cursorFile, String(nextCursor), 0o600)
    return { sent: logs.length, advanced: true, status: 200, ...stats }
  } finally {
    releaseFlushLock(lockPath)
  }
}

/** Entry point executed inside the detached child (credentials come from env, never argv). */
export async function runAutoSyncFlushFromEnv(): Promise<void> {
  try {
    const stateDir = process.env.AISAAS_FLUSH_STATE_DIR
    const baseUrl = process.env.AISAAS_FLUSH_URL
    const token = process.env.AISAAS_FLUSH_TOKEN
    const fileName = process.env.AISAAS_FLUSH_FILE_NAME || undefined
    const cursorFileName = process.env.AISAAS_FLUSH_CURSOR_FILE_NAME || undefined
    const envRaw = process.env.AISAAS_FLUSH_ENV
    const env = envRaw === 'sandbox' || envRaw === 'production' ? envRaw : undefined
    const projectId = process.env.AISAAS_FLUSH_PROJECT_ID || undefined
    const workspaceId = process.env.AISAAS_FLUSH_WORKSPACE_ID || undefined
    const allowEvolutionMirror = process.env.AISAAS_FLUSH_ALLOW_EVOLUTION_MIRROR === '1'
    if (!stateDir || !baseUrl || !token) return
    await flushLoopLogsOnce({
      stateDir,
      baseUrl,
      token,
      fileName,
      cursorFileName,
      env,
      projectId,
      workspaceId,
      allowEvolutionMirror,
    })
  } catch {
    // never throw
  }
}

function spawnAutoSyncFlush(
  stateDir: string,
  envName: 'production' | 'sandbox',
  fileOpts?: {
    fileName?: string
    cursorFileName?: string
    dashboardUrl?: string
    token?: string
    projectId?: string
    workspaceId?: string
    allowEvolutionMirror?: boolean
  },
): void {
  try {
    if (process.env.AISAAS_AUTO_SYNC_TELEMETRY === '0' || process.env.VITEST === 'true') return
    const resolved =
      fileOpts?.dashboardUrl && fileOpts?.token
        ? { dashboardUrl: fileOpts.dashboardUrl, token: fileOpts.token }
        : resolveStrictTelemetryConsoleCredentials(envName, {
            workspaceId: fileOpts?.workspaceId,
          })
    if (!resolved.dashboardUrl || !resolved.token) return
    const moduleUrl = pathToFileURL(fileURLToPath(import.meta.url)).href
    const script = `import(${JSON.stringify(moduleUrl)}).then(m=>m.runAutoSyncFlushFromEnv()).catch(()=>{}).finally(()=>process.exit(0))`
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      AISAAS_AUTO_SYNC_TELEMETRY: '0',
      AISAAS_FLUSH_STATE_DIR: stateDir,
      AISAAS_FLUSH_URL: resolved.dashboardUrl,
      AISAAS_FLUSH_TOKEN: resolved.token,
      AISAAS_FLUSH_ENV: envName,
    }
    if (fileOpts?.fileName) childEnv.AISAAS_FLUSH_FILE_NAME = fileOpts.fileName
    else delete childEnv.AISAAS_FLUSH_FILE_NAME
    if (fileOpts?.cursorFileName) childEnv.AISAAS_FLUSH_CURSOR_FILE_NAME = fileOpts.cursorFileName
    else delete childEnv.AISAAS_FLUSH_CURSOR_FILE_NAME
    if (fileOpts?.projectId) childEnv.AISAAS_FLUSH_PROJECT_ID = fileOpts.projectId
    else delete childEnv.AISAAS_FLUSH_PROJECT_ID
    if (fileOpts?.workspaceId) childEnv.AISAAS_FLUSH_WORKSPACE_ID = fileOpts.workspaceId
    else delete childEnv.AISAAS_FLUSH_WORKSPACE_ID
    if (fileOpts?.allowEvolutionMirror) childEnv.AISAAS_FLUSH_ALLOW_EVOLUTION_MIRROR = '1'
    else delete childEnv.AISAAS_FLUSH_ALLOW_EVOLUTION_MIRROR
    const child = spawn(process.execPath, ['-e', script], {
      detached: true,
      stdio: 'ignore',
      env: childEnv,
    })
    child.on('error', () => {})
    child.unref()
  } catch {
    // never block or break CLI exit
  }
}
