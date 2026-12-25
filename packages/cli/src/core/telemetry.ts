import { spawn } from 'node:child_process'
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
} from '@aisaaskit/core/contracts'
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
  'obs.logs',
  'obs.errors',
  'obs.loops',
  'obs.loops.sync',
  'obs.costs',
  'obs.usage',
  'obs.jobs',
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
    commandId.startsWith('research.') ||
    commandId.startsWith('growth.') ||
    commandId.startsWith('ml.')
  ) {
    return 'L3_saas_growth_conversion'
  }
  if (
    commandId.startsWith('patrol.') ||
    commandId.startsWith('pipeline.') ||
    commandId.startsWith('eval.') ||
    commandId.startsWith('evolution.') ||
    commandId.startsWith('ai.')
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

function mapFailureCategory(rawCategory: string | undefined, exitCode: number): FailureCategory | null {
  if (!rawCategory) return null
  if (exitCode === 4 || exitCode === 6 || exitCode === 8 || rawCategory === 'auth' || rawCategory === 'permission') {
    return 'permission_or_budget_blocked'
  }
  if (exitCode === 5 || rawCategory === 'network' || rawCategory === 'remote') {
    return 'env_or_browser_flaky'
  }
  if (rawCategory === 'gate') {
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

export function shouldMirrorToEvolutionPlane(entry: LoopLogEntry): boolean {
  return (
    entry.loop_id === 'L2_sdk_cli_qa_repair' ||
    entry.loop_id === 'L4_meta_evolve' ||
    entry.outcome === 'failed'
  )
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
    const envNameRaw = getStringFlag(opts.flags, 'env') ?? process.env.AISAAS_ENV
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
      failure_category: mapFailureCategory(env.error?.category, opts.result.exitCode),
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

    if (!skipGlobal) {
      spawnAutoSyncFlush(stateDir, targetEnv === 'sandbox' ? 'sandbox' : 'production')
    }

    if (targetEnv === 'sandbox' && shouldMirrorToEvolutionPlane(loopEntry) && !skipGlobal) {
      mkdirSync(globalStateDir, { recursive: true })
      appendFileSync(join(globalStateDir, EVOLUTION_LOOP_LOGS_FILE), loopLine, 'utf8')
      spawnAutoSyncFlush(globalStateDir, 'production', {
        fileName: EVOLUTION_LOOP_LOGS_FILE,
        cursorFileName: EVOLUTION_LOOP_LOGS_CURSOR,
      })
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

/**
 * Pure cursor-based flush with exclusive lockfile: reads unsynced loop-log lines after
 * `loop-logs.cursor` (line index), POSTs up to `max` to /v1/control/loop-logs/batch,
 * and advances cursor atomically only on HTTP 200.
 */
export async function flushLoopLogsOnce(opts: {
  stateDir: string
  baseUrl: string
  token: string
  fetchImpl?: typeof fetch
  max?: number
  fileName?: string
  cursorFileName?: string
}): Promise<{ sent: number; advanced: boolean; status?: number; skipped_locked?: boolean }> {
  const file = join(opts.stateDir, opts.fileName ?? 'loop-logs.jsonl')
  const cursorFile = join(opts.stateDir, opts.cursorFileName ?? 'loop-logs.cursor')
  if (!existsSync(file)) return { sent: 0, advanced: false }

  const lockPath = `${cursorFile}.lock`
  if (!acquireFlushLock(lockPath)) {
    return { sent: 0, advanced: false, skipped_locked: true }
  }

  try {
    let cursor = 0
    if (existsSync(cursorFile)) {
      const n = Number.parseInt(readFileSync(cursorFile, 'utf8').trim(), 10)
      if (Number.isFinite(n) && n > 0) cursor = n
    }
    const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim().length > 0)
    if (cursor > lines.length) cursor = 0
    const slice = lines.slice(cursor, cursor + (opts.max ?? AUTO_SYNC_BATCH_MAX))
    if (slice.length === 0) return { sent: 0, advanced: false }
    const logs: unknown[] = []
    for (const l of slice) {
      try {
        logs.push(JSON.parse(l))
      } catch {
        // skip corrupt line but still advance past it
      }
    }
    if (logs.length === 0) {
      writeFileAtomicSecure(cursorFile, String(cursor + slice.length), 0o600)
      return { sent: 0, advanced: true }
    }
    const fetchFn = opts.fetchImpl ?? globalThis.fetch
    const res = await fetchFn(`${opts.baseUrl.replace(/\/+$/, '')}/v1/control/loop-logs/batch`, {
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
    if (res.status !== 200) return { sent: logs.length, advanced: false, status: res.status }
    writeFileAtomicSecure(cursorFile, String(cursor + slice.length), 0o600)
    return { sent: logs.length, advanced: true, status: 200 }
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
    if (!stateDir || !baseUrl || !token) return
    await flushLoopLogsOnce({ stateDir, baseUrl, token, fileName, cursorFileName })
  } catch {
    // never throw
  }
}

function spawnAutoSyncFlush(
  stateDir: string,
  envName: 'production' | 'sandbox',
  fileOpts?: { fileName?: string; cursorFileName?: string },
): void {
  try {
    if (process.env.AISAAS_AUTO_SYNC_TELEMETRY === '0' || process.env.VITEST === 'true') return
    const { dashboardUrl, token } = resolveOptionalConsoleCredentials(envName)
    if (!dashboardUrl || !token) return
    const moduleUrl = pathToFileURL(fileURLToPath(import.meta.url)).href
    const script = `import(${JSON.stringify(moduleUrl)}).then(m=>m.runAutoSyncFlushFromEnv()).catch(()=>{}).finally(()=>process.exit(0))`
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      AISAAS_AUTO_SYNC_TELEMETRY: '0',
      AISAAS_FLUSH_STATE_DIR: stateDir,
      AISAAS_FLUSH_URL: dashboardUrl,
      AISAAS_FLUSH_TOKEN: token,
    }
    if (fileOpts?.fileName) {
      childEnv.AISAAS_FLUSH_FILE_NAME = fileOpts.fileName
    } else {
      delete childEnv.AISAAS_FLUSH_FILE_NAME
    }
    if (fileOpts?.cursorFileName) {
      childEnv.AISAAS_FLUSH_CURSOR_FILE_NAME = fileOpts.cursorFileName
    } else {
      delete childEnv.AISAAS_FLUSH_CURSOR_FILE_NAME
    }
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
