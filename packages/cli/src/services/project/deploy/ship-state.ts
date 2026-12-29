import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { basename, dirname, posix, relative, resolve } from 'node:path'
import { z } from 'zod'
import {
  EXIT_CODES,
  ReleaseRecordSchema,
  type ExitCode,
  type ReleaseRecord,
  type TargetEnv,
} from '@aisaaskit/contracts'
import type { FlagValue } from '../../../core/argv.js'
import { writeFileAtomicSecure } from '../../../core/atomic-fs.js'
import { CliExecutionError, type CommandResult } from '../../../core/envelope.js'
import { resolveAllWranglerConfigPaths, resolveWranglerConfigPath } from '../../../core/project-paths.js'
import type { CommandContext } from '../../../core/registry.js'
import { runWranglerWithAuthFallback } from '../../../core/wrangler.js'
import { formatWranglerErrorTail } from '../env/index.js'
import {
  DEFAULT_SHIP_CORRUPT_LOCK_TTL_MS,
  MAX_SHIP_LOCK_ATTEMPTS,
  SHIP_OPERATION_ID_RE,
  type MultiWorkerReadBack,
  type ShipLockHolder,
  type ShipNextAction,
  type ShipOperationInput,
  type ShipOperationState,
  type ShipPushState,
  type ShipReadBack,
  type ShipStateReadResult,
  type ShipStepName,
  type WorkerDeployStatus,
} from './types.js'
import { DEPLOY_SHIP_SPEC } from './specs.js'
import {
  readConfiguredProjectMeta,
  readJsonFileSafe,
  redactShipText,
  sanitizeReleaseUrls,
  sanitizeUrlForState,
  sanitizeVerificationForState,
  shipProviderMessage,
} from './shared.js'
import {
  cleanOptionalText,
  extractJsonDeploymentArray,
  readWranglerCustomDomainUrl,
  resolveWranglerDeploymentTarget,
  stripAnsiCodes,
  tryParseJsonPayload,
} from './wrangler.js'
import { collectFilesForProof } from './proof.js'

export function shipStatePaths(dir: string, env: TargetEnv): { statePath: string; lockPath: string } {
  const base = resolve(dir, '.aisaas', 'state', 'ship')
  return { statePath: resolve(base, `${env}.json`), lockPath: resolve(base, `${env}.lock`) }
}

export function computeLocalShipInputsDigest(
  projectDir: string,
  env: TargetEnv,
  configPathOverride?: string,
  allWorkers = false,
): string {
  const entries: Array<{ path: string; sha256: string; bytes: number }> = []
  const seenRoots = new Set<string>()
  const include = (root: string) => {
    const absRoot = resolve(root)
    if (seenRoots.has(absRoot) || !existsSync(absRoot)) return
    seenRoots.add(absRoot)
    let st
    try {
      st = statSync(absRoot)
    } catch {
      return
    }
    const paths = st.isDirectory() ? collectFilesForProof(absRoot, absRoot) : [absRoot]
    for (const abs of paths) {
      const buf = readFileSync(abs)
      entries.push({
        path: relative(projectDir, abs).split('\\').join(posix.sep),
        sha256: createHash('sha256').update(buf).digest('hex'),
        bytes: buf.byteLength,
      })
    }
  }
  const explicitRel = configPathOverride?.trim()
    ? relative(projectDir, resolve(projectDir, configPathOverride.trim())).split('\\').join(posix.sep)
    : undefined
  const resolvedWrangler = explicitRel
    ? { absolute: resolve(projectDir, explicitRel), relative: explicitRel }
    : resolveWranglerConfigPath(projectDir)
  const extraAllWorkerConfigs =
    allWorkers && !explicitRel ? resolveAllWranglerConfigPaths(projectDir).map((c) => c.relative) : []
  for (const rel of [
    'dist',
    'server',
    'shared',
    'database/migrations',
    'wrangler.jsonc',
    'wrangler.json',
    ...(resolvedWrangler &&
    resolvedWrangler.relative !== 'wrangler.jsonc' &&
    resolvedWrangler.relative !== 'wrangler.json'
      ? [resolvedWrangler.relative]
      : []),
    ...extraAllWorkerConfigs,
    'aisaas.config.ts',
    'aisaas.lock',
    'package.json',
    'pnpm-lock.yaml',
    'package-lock.json',
    'yarn.lock',
    'bun.lock',
  ]) {
    include(resolve(projectDir, rel))
  }
  return createHash('sha256')
    .update(JSON.stringify({ env, entries }))
    .digest('hex')
}

export function computeShipInputDigest(input: ShipOperationInput): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

const PlainRecordSchema = z
  .unknown()
  .refine((v): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v)), {
    message: 'must be a non-array plain object',
  })

const ShipStepSavedStateSchema = z
  .object({
    status: z.literal('passed'),
    request_id: z.string().optional(),
    run_id: z.string().optional(),
    summary: PlainRecordSchema.optional(),
  })
  .strict()

const WorkerDeployStatusSchema = z.object({
  role: z.enum(['primary', 'secondary']),
  wrangler_config: z.string().min(1),
  worker_name: z.string().nullable(),
  status: z.enum(['deployed', 'failed', 'pending', 'unknown']),
  version_id: z.string().nullable(),
  deployed_url: z.string().nullable(),
  error_code: z.string().nullable().optional(),
  error_reason: z.string().nullable().optional(),
})

const ShipReadBackSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('found'),
    version_id: z.string().nullable(),
    created_on: z.string().nullable(),
  }),
  z.object({
    status: z.literal('not_found'),
  }),
  z.object({
    status: z.literal('unavailable'),
    reason: z.string(),
  }),
])

function createShipOperationStateSchema(env: TargetEnv) {
  return z
    .object({
      schema_version: z.literal(1),
      operation_id: z
        .string()
        .regex(SHIP_OPERATION_ID_RE, 'invalid operation_id format')
        .refine((id) => id.split('-')[1] === env, `operation_id env does not match "${env}"`),
      status: z.enum(['in_progress', 'completed', 'blocked_unknown']),
      attempt: z.number().int().min(1),
      env: z.literal(env),
      input: z.object({
        project_id: z.string().nullable(),
        env: z.literal(env),
        commit_sha: z.string(),
        clean_head: z.boolean(),
        graph_digest: z.string().nullable(),
        local_inputs_digest: z.string(),
        config: z.string().nullable(),
        all_workers: z.boolean(),
      }),
      input_digest: z.string().min(1),
      plan_id: z.string().nullable(),
      plan_build_proof_digest: z.string().nullable(),
      provider_message: z.string().min(1),
      last_failed_step: z
        .enum(['graph_push', 'plan', 'push', 'smoke', 'walkthrough', 'register'])
        .nullable(),
      steps: z
        .object({
          graph_push: ShipStepSavedStateSchema.optional(),
          plan: ShipStepSavedStateSchema.optional(),
          push: ShipStepSavedStateSchema.optional(),
          smoke: ShipStepSavedStateSchema.optional(),
          walkthrough: ShipStepSavedStateSchema.optional(),
          register: ShipStepSavedStateSchema.optional(),
        })
        .strict(),
      push: z.object({
        state: z.enum(['pending', 'submitting', 'applied', 'not_applied', 'partial', 'unknown']),
        release: ReleaseRecordSchema.nullable(),
        deployed_url: z.string().nullable(),
        verified: z.boolean(),
        retried_without_api_token: z.boolean(),
        error_code: z.string().nullable(),
        read_back: ShipReadBackSchema.nullable(),
        verification: PlainRecordSchema.nullable(),
        primary_deployed: z.boolean().optional(),
        workers: z.array(WorkerDeployStatusSchema).optional(),
      }),
      created_at: z.string(),
      updated_at: z.string(),
    })
    .superRefine((state, ctx) => {
      const expectedMsg = shipProviderMessage(state.operation_id)
      if (state.provider_message !== expectedMsg) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['provider_message'],
          message: `provider_message must equal "${expectedMsg}"`,
        })
      }
      if (state.push.state === 'applied' && !state.push.release) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['push', 'release'],
          message: 'push.state is "applied" but push.release is missing',
        })
      }
      if (state.status === 'completed' && (state.push.state !== 'applied' || !state.push.release)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['status'],
          message: 'completed ship state must have push.state="applied" and a valid release receipt',
        })
      }
    })
}

export function readShipStateDetailed(statePath: string, env: TargetEnv): ShipStateReadResult {
  if (!existsSync(statePath)) return { kind: 'missing' }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(statePath, 'utf8'))
  } catch (err) {
    return { kind: 'corrupt', reason: err instanceof Error ? err.message : 'invalid JSON' }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'corrupt', reason: 'state file is not a JSON object' }
  }
  const parsed = createShipOperationStateSchema(env).safeParse(raw)
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]
    const issuePath = firstIssue?.path?.length ? `${firstIssue.path.join('.')}: ` : ''
    return {
      kind: 'corrupt',
      reason: `${issuePath}${firstIssue?.message ?? 'invalid ship state schema'}`,
    }
  }
  return { kind: 'ok', state: parsed.data as ShipOperationState }
}

export function writeShipState(statePath: string, state: ShipOperationState): void {
  state.updated_at = new Date().toISOString()
  if (state.push.deployed_url) {
    state.push.deployed_url = sanitizeUrlForState(state.push.deployed_url)
  }
  if (state.push.release) {
    state.push.release = sanitizeReleaseUrls(state.push.release)
  }
  if (state.push.verification) {
    state.push.verification = sanitizeVerificationForState(state.push.verification)
  }
  if (Array.isArray(state.push.workers)) {
    state.push.workers = state.push.workers.map((w) => ({
      ...w,
      deployed_url: sanitizeUrlForState(w.deployed_url),
    }))
  }
  writeFileAtomicSecure(statePath, JSON.stringify(state, null, 2) + '\n', 0o600)
}

export function diffShipInputs(a: ShipOperationInput, b: ShipOperationInput): string[] {
  const changed: string[] = []
  if (a.project_id !== b.project_id) changed.push('project_id')
  if (a.env !== b.env) changed.push('env')
  if (a.commit_sha !== b.commit_sha) changed.push('commit_sha')
  if (a.clean_head !== b.clean_head) changed.push('clean_head')
  if (a.graph_digest !== b.graph_digest) changed.push('graph_digest')
  if (a.local_inputs_digest !== b.local_inputs_digest) changed.push('local_inputs_digest')
  if (a.config !== b.config) changed.push('config')
  if (a.all_workers !== b.all_workers) changed.push('all_workers')
  return changed
}

export function sameShipInputs(a: ShipOperationInput, b: ShipOperationInput): boolean {
  return diffShipInputs(a, b).length === 0
}

export function shipRemoteAppliedFromPushState(pushState: ShipPushState): boolean | null {
  if (pushState === 'applied' || pushState === 'partial') return true
  if (pushState === 'pending' || pushState === 'not_applied') return false
  return null
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function inspectShipLockFile(
  filePath: string,
  nowMs: number,
  corruptTtlMs: number,
): { exists: boolean; stale: boolean; holder: ShipLockHolder | null } {
  let st
  try {
    st = statSync(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false, stale: false, holder: null }
    }
    throw err
  }
  let rawText: string
  try {
    rawText = readFileSync(filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false, stale: false, holder: null }
    }
    throw err
  }
  try {
    const parsed = JSON.parse(rawText) as unknown
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as ShipLockHolder).pid === 'number' &&
      typeof (parsed as ShipLockHolder).host === 'string' &&
      typeof (parsed as ShipLockHolder).started_at === 'string'
    ) {
      const holder = parsed as ShipLockHolder
      const stale = holder.host === hostname() && !isPidAlive(holder.pid)
      return { exists: true, stale, holder }
    }
  } catch {
    // Empty, truncated, or malformed lock file -> fall through to mtime TTL check
  }
  const ageMs = nowMs - st.mtimeMs
  const stale = Number.isFinite(ageMs) && ageMs >= corruptTtlMs
  return { exists: true, stale, holder: null }
}

/**
 * Exclusive per-project/env ship lock (O_EXCL create). A stale lock (dead/invalid PID on this
 * host, or an empty/truncated/corrupt lock file older than corruptTtlMs) is claimed atomically
 * via `renameSync` and re-verified before deletion so a newly created live lock is never removed.
 */
export function acquireShipLock(
  lockPath: string,
  opts?: { corruptTtlMs?: number },
): { acquired: true; release: () => void } | { acquired: false; holder: ShipLockHolder | null } {
  const corruptTtlMs = opts?.corruptTtlMs ?? DEFAULT_SHIP_CORRUPT_LOCK_TTL_MS
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  const me: ShipLockHolder = {
    pid: process.pid,
    host: hostname(),
    started_at: new Date().toISOString(),
    token: randomBytes(6).toString('hex'),
  }
  for (let attempt = 0; attempt < MAX_SHIP_LOCK_ATTEMPTS; attempt++) {
    try {
      writeFileSync(lockPath, JSON.stringify(me) + '\n', { flag: 'wx', mode: 0o600 })
      return {
        acquired: true,
        release: () => {
          const cur = readJsonFileSafe<ShipLockHolder>(lockPath)
          if (cur && cur.pid === me.pid && cur.started_at === me.started_at && cur.token === me.token) {
            rmSync(lockPath, { force: true })
          }
        },
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
    }

    const inspected = inspectShipLockFile(lockPath, Date.now(), corruptTtlMs)
    if (!inspected.exists) {
      continue
    }
    if (!inspected.stale) {
      return { acquired: false, holder: inspected.holder }
    }

    const staleTmp = `${lockPath}.stale-${process.pid}-${randomBytes(6).toString('hex')}`
    try {
      renameSync(lockPath, staleTmp)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        continue
      }
      throw err
    }

    const moved = inspectShipLockFile(staleTmp, Date.now(), corruptTtlMs)
    if (!moved.exists) {
      continue
    }
    if (!moved.stale) {
      // Lost race against a freshly created live lock: restore without clobbering and yield
      try {
        linkSync(staleTmp, lockPath)
      } catch {
        // Another lock already occupies lockPath; leave it untouched
      }
      rmSync(staleTmp, { force: true })
      return { acquired: false, holder: moved.holder }
    }
    rmSync(staleTmp, { force: true })
  }
  const finalCheck = inspectShipLockFile(lockPath, Date.now(), corruptTtlMs)
  return { acquired: false, holder: finalCheck.holder }
}

/**
 * Read the provider's deployment list and look for the deployment tagged with this operation's
 * message. Only structured (JSON) output counts as a reliable answer; anything else is unavailable.
 */
export function readBackShipDeployment(
  dir: string,
  env: TargetEnv,
  configOverride: string | undefined,
  providerMessage: string,
  secretsToRedact: readonly string[] = [],
): ShipReadBack {
  if (!providerMessage || !providerMessage.trim()) {
    return { status: 'unavailable', reason: 'empty provider_message cannot be matched safely' }
  }
  try {
    const target = resolveWranglerDeploymentTarget(dir, env, configOverride)
    const res = runWranglerWithAuthFallback(['deployments', 'list', ...target.envArgs, '--json'], { cwd: dir })
    if (res.error || res.status !== 0) {
      const rawReason =
        formatWranglerErrorTail(res.stdout, res.stderr) || res.error?.message || `exit ${res.status}`
      return {
        status: 'unavailable',
        reason: redactShipText(rawReason, secretsToRedact),
      }
    }
    const parsed = tryParseJsonPayload(stripAnsiCodes(res.stdout).trim())
    const items = parsed === undefined ? null : extractJsonDeploymentArray(parsed)
    if (!items) return { status: 'unavailable', reason: 'deployments list did not return structured JSON' }
    for (const item of items) {
      const annotations =
        item.annotations && typeof item.annotations === 'object'
          ? (item.annotations as Record<string, unknown>)
          : {}
      const message = [annotations['workers/message'], item.message].find((m) => typeof m === 'string') as
        | string
        | undefined
      if (!message || !message.includes(providerMessage)) continue
      const versions = Array.isArray(item.versions) ? (item.versions as Array<Record<string, unknown>>) : []
      const versionId =
        cleanOptionalText(versions[0]?.version_id) ??
        cleanOptionalText(item.version_id) ??
        cleanOptionalText(item.id) ??
        null
      return { status: 'found', version_id: versionId, created_on: cleanOptionalText(item.created_on) }
    }
    return { status: 'not_found' }
  } catch (err) {
    return {
      status: 'unavailable',
      reason: redactShipText(err instanceof Error ? err.message : String(err), secretsToRedact),
    }
  }
}

export function readBackAllWorkersShipDeployment(
  dir: string,
  env: TargetEnv,
  allConfigs: Array<{ relative: string }>,
  providerMessage: string,
  secretsToRedact: readonly string[] = [],
): MultiWorkerReadBack {
  const workers: WorkerDeployStatus[] = []
  const results: Array<{ role: 'primary' | 'secondary'; rb: ShipReadBack; status: WorkerDeployStatus }> = []
  for (let i = 0; i < allConfigs.length; i++) {
    const cfg = allConfigs[i]!
    const role: 'primary' | 'secondary' = i === 0 ? 'primary' : 'secondary'
    const target = resolveWranglerDeploymentTarget(dir, env, cfg.relative)
    const rb = readBackShipDeployment(dir, env, cfg.relative, providerMessage, secretsToRedact)
    const status: WorkerDeployStatus = {
      role,
      wrangler_config: cfg.relative,
      worker_name: target.workerName,
      status: rb.status === 'found' ? 'deployed' : rb.status === 'not_found' ? 'failed' : 'unknown',
      version_id: rb.status === 'found' ? rb.version_id : null,
      deployed_url: null,
      ...(rb.status === 'unavailable' ? { error_reason: rb.reason } : {}),
    }
    workers.push(status)
    results.push({ role, rb, status })
  }
  const primaryRes = results[0]!
  if (results.every((r) => r.rb.status === 'found')) {
    return {
      kind: 'all_found',
      primary: primaryRes.rb as Extract<ShipReadBack, { status: 'found' }>,
      workers,
    }
  }
  if (results.every((r) => r.rb.status === 'not_found')) {
    return { kind: 'all_not_found', primary: primaryRes.rb, workers }
  }
  if (primaryRes.rb.status === 'found') {
    return {
      kind: 'partial',
      primary: primaryRes.rb,
      workers,
    }
  }
  const unavailableReasons = results
    .filter((r): r is typeof r & { rb: Extract<ShipReadBack, { status: 'unavailable' }> } => r.rb.status === 'unavailable')
    .map((r) => `${r.status.worker_name ?? r.status.wrangler_config}: ${r.rb.reason}`)
  return {
    kind: 'unknown',
    primary: primaryRes.rb,
    workers,
    reason:
      unavailableReasons.join('; ') ||
      'multi-worker deployment state is inconsistent across primary and secondary workers',
  }
}

let shipNoUpdateCheckDepth = 0
let shipSavedNoUpdateCheck: string | undefined

export async function withSuppressedAutoUpdate<T>(fn: () => Promise<T>): Promise<T> {
  if (shipNoUpdateCheckDepth === 0) {
    shipSavedNoUpdateCheck = process.env.AISAAS_NO_UPDATE_CHECK
    process.env.AISAAS_NO_UPDATE_CHECK = '1'
  }
  shipNoUpdateCheckDepth += 1
  try {
    return await fn()
  } finally {
    shipNoUpdateCheckDepth -= 1
    if (shipNoUpdateCheckDepth === 0) {
      if (shipSavedNoUpdateCheck === undefined) delete process.env.AISAAS_NO_UPDATE_CHECK
      else process.env.AISAAS_NO_UPDATE_CHECK = shipSavedNoUpdateCheck
    }
  }
}

export function buildShipNextActions(params: {
  failedStep: ShipStepName | null
  remoteApplied: boolean | null
  dryRun: boolean
  env: TargetEnv
  dir: string
  resolvedProjectId: string | null
  shipState: ShipOperationState | null
}): ShipNextAction[] {
  const { failedStep, remoteApplied, dryRun, env, dir, resolvedProjectId, shipState } = params
  if (!failedStep || dryRun) return []
  const actions: ShipNextAction[] = []
  if (remoteApplied === null) {
    actions.push({
      command_id: 'project.deploy.status',
      argv: ['project', 'deploy', 'status', '--env', env, '--dir', dir, '--json'],
      reason: 'Inspect remote deployment state before retrying.',
    })
  }
  if (shipState && shipState.status !== 'completed') {
    actions.push({
      command_id: DEPLOY_SHIP_SPEC.id,
      argv: [
        'project',
        'deploy',
        'ship',
        ...(resolvedProjectId ? ['--project', resolvedProjectId] : []),
        '--env',
        env,
        '--dir',
        dir,
        '--resume',
        shipState.operation_id,
        '--json',
      ],
      reason:
        remoteApplied === null
          ? 'Re-run provider read-back and continue only after remote state is confirmed.'
          : 'Resume the incomplete ship operation without repeating completed external steps.',
    })
  }
  return actions
}

export async function invokeShipPipelineCommand(params: {
  ctx: CommandContext
  env: TargetEnv
  dir: string
  resolvedProjectId: string | null
  secretsToRedact: readonly string[]
  notices: string[]
  commandId: string
  flags: Record<string, FlagValue>
  dryRun?: boolean
}): Promise<
  | {
      ok: true
      result: CommandResult
      durationMs: number
      exitCode: ExitCode
      requestId?: string
      runId?: string
    }
  | {
      ok: false
      code: string
      reason: string
      exitCode: ExitCode
      retryable: boolean
      requestId?: string
      runId?: string
      hint?: string
      data?: Record<string, unknown>
      durationMs: number
    }
> {
  const { ctx, env, dir, resolvedProjectId, secretsToRedact, notices, commandId, flags, dryRun } =
    params
  const started = Date.now()
  const cmd = ctx.registry.getById(commandId)
  if (!cmd) {
    return {
      ok: false,
      code: 'PIPELINE_COMMAND_MISSING',
      reason: `Required command "${commandId}" is not registered in CLI registry.`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: false,
      durationMs: Date.now() - started,
    }
  }
  const subCtx: CommandContext = {
    ...ctx,
    positionals: [],
    flags: { ...flags },
    env,
    project: resolvedProjectId ?? undefined,
    app: resolvedProjectId ?? undefined,
    projectDir: dir,
    dryRun: dryRun ?? false,
  }
  try {
    const result = await withSuppressedAutoUpdate(() => ctx.registry.execute(cmd, subCtx))
    const durationMs = Date.now() - started
    if (Array.isArray(result.envelope.notices)) {
      for (const rawNotice of result.envelope.notices) {
        const n = rawNotice ? redactShipText(rawNotice, secretsToRedact) : ''
        if (n && !notices.includes(n)) notices.push(n)
      }
    }
    if (!result.envelope.ok) {
      const subExit: ExitCode =
        result.exitCode !== EXIT_CODES.OK ? result.exitCode : EXIT_CODES.GATE_FAILED
      return {
        ok: false,
        code: result.envelope.error?.code ?? 'STEP_FAILED',
        reason: redactShipText(
          result.envelope.error?.reason ?? `${commandId} failed.`,
          secretsToRedact,
        ),
        exitCode: subExit,
        retryable: Boolean(result.envelope.error?.retryable),
        requestId: result.envelope.request_id,
        runId: result.envelope.run_id,
        hint: result.envelope.error?.hint
          ? redactShipText(result.envelope.error.hint, secretsToRedact)
          : undefined,
        data:
          result.envelope.data && typeof result.envelope.data === 'object'
            ? (result.envelope.data as Record<string, unknown>)
            : undefined,
        durationMs,
      }
    }
    return {
      ok: true,
      result,
      durationMs,
      exitCode: result.exitCode,
      requestId: result.envelope.request_id,
      runId: result.envelope.run_id,
    }
  } catch (err) {
    const durationMs = Date.now() - started
    if (err instanceof CliExecutionError) {
      return {
        ok: false,
        code: err.code,
        reason: redactShipText(err.reason, secretsToRedact),
        exitCode: err.exitCode,
        retryable: err.retryable,
        hint: err.hint ? redactShipText(err.hint, secretsToRedact) : undefined,
        data:
          err.data && typeof err.data === 'object'
            ? (err.data as Record<string, unknown>)
            : undefined,
        durationMs,
      }
    }
    return {
      ok: false,
      code: 'STEP_EXCEPTION',
      reason: redactShipText(err instanceof Error ? err.message : String(err), secretsToRedact),
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: false,
      durationMs,
    }
  }
}

export function formatWorkersSummary(
  workers: WorkerDeployStatus[],
): { succeeded: string; incomplete: string } {
  const succeeded = workers
    .filter((w) => w.status === 'deployed')
    .map((w) => `${w.worker_name ?? w.wrangler_config} (${w.wrangler_config})`)
    .join(', ')
  const incomplete = workers
    .filter((w) => w.status !== 'deployed')
    .map((w) => `${w.worker_name ?? w.wrangler_config} (${w.wrangler_config}: ${w.status})`)
    .join(', ')
  return {
    succeeded: succeeded || 'none',
    incomplete: incomplete || 'secondary worker',
  }
}

export function buildReconciledShipRelease(params: {
  rb: Extract<ShipReadBack, { status: 'found' }>
  dir: string
  env: TargetEnv
  configOverride?: string
  siteUrlFlag?: string
  deployedUrl: string | null
  targetState: ShipOperationState | null
  planId: string | null
  resolvedProjectId: string | null
  currentInput: ShipOperationInput
  currentInputDigest: string
}): { release: ReleaseRecord; validUrl: string | undefined } {
  const {
    rb,
    dir,
    env,
    configOverride,
    siteUrlFlag,
    deployedUrl,
    targetState,
    planId,
    resolvedProjectId,
    currentInput,
    currentInputDigest,
  } = params
  const target = resolveWranglerDeploymentTarget(dir, env, targetState?.input.config ?? configOverride)
  const candidateUrl =
    siteUrlFlag ??
    deployedUrl ??
    targetState?.push.deployed_url ??
    readConfiguredProjectMeta(dir, env).domain ??
    readWranglerCustomDomainUrl(target.configPath, env) ??
    undefined
  const sanitizedCandidate = sanitizeUrlForState(candidateUrl)
  const validUrl =
    sanitizedCandidate && /^https?:\/\//i.test(sanitizedCandidate) ? sanitizedCandidate : undefined
  const deployedAt =
    rb.created_on && Number.isFinite(Date.parse(rb.created_on))
      ? new Date(rb.created_on).toISOString()
      : new Date().toISOString()
  const proofDigest =
    targetState?.plan_build_proof_digest ?? targetState?.input_digest ?? currentInputDigest
  const rawCommit = targetState?.input.commit_sha ?? currentInput.commit_sha
  const commitSha = rawCommit.length >= 7 ? rawCommit : '0000000'
  const releaseId = `rel-${env}-${createHash('sha256')
    .update(
      `${targetState?.plan_id ?? planId ?? targetState?.operation_id ?? 'ship'}:${rb.version_id ?? 'readback'}:${deployedAt}`,
    )
    .digest('hex')
    .slice(0, 8)}`
  const release = sanitizeReleaseUrls(
    ReleaseRecordSchema.parse({
      release_id: releaseId,
      project_id:
        targetState?.input.project_id ?? resolvedProjectId ?? currentInput.project_id ?? basename(dir),
      env,
      commit_sha: commitSha,
      artifact_digest: proofDigest,
      ...(rb.version_id ? { provider_version_id: rb.version_id } : {}),
      ...(validUrl ? { deployed_url: validUrl } : {}),
      build_proof_digest: proofDigest,
      deployed_at: deployedAt,
    }),
  )
  return { release, validUrl }
}
