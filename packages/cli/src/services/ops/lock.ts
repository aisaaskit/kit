import { controlApiPath, EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  consoleFetchJson,
  resolveConsoleConnection,
  type ConsoleConnection,
} from '../../core/console-client.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import { CommandRegistry, type CommandContext } from '../../core/registry.js'

type ControlEnv = 'sandbox' | 'production'

export interface GlobalLockItem {
  lock_key: string
  resource_key?: string
  kind?: string
  project_id?: string
  env?: string | null
  lease_id?: string
  fencing_token?: number
  holder_id?: string
  holder_runner_id?: string
  holder_agent_id?: string
  ticket_id?: string | null
  acquired_at?: string
  expires_at?: string
  released_at?: string | null
  is_active?: boolean
  metadata?: Record<string, unknown>
}

interface LocksListApiResponse {
  ok?: boolean
  error?: string
  message?: string
  locks?: GlobalLockItem[]
}

interface LockReleaseApiResponse {
  ok?: boolean
  error?: string
  message?: string
  released?: boolean
  lock_key?: string
  resource_key?: string
  lease_id?: string | null
  fencing_token?: number | null
  released_at?: string | null
}

function resolveRemoteEnv(ctx: CommandContext, fallback: ControlEnv = 'production'): ControlEnv {
  const raw = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? '').trim().toLowerCase()
  if (raw === 'sandbox') return 'sandbox'
  if (raw === 'production') return 'production'
  return fallback
}

function resolveLockConnection(ctx: CommandContext, env: ControlEnv): ConsoleConnection {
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

const OPS_LOCK_LIST_SPEC: CommandSpec = {
  id: 'ops.lock.list',
  path: ['ops', 'lock', 'list'],
  summary: 'List active cloud shared locks (repo:, deploy:, ticket:) held in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      prefix: {
        type: 'string',
        description: 'Optional lock key prefix filter (e.g. repo:, deploy:, ticket:)',
      },
      project: {
        type: 'string',
        description: 'Optional project ID filter',
      },
      all: {
        type: 'boolean',
        default: false,
        description: 'Include expired and released lock records (default: active only)',
      },
      'all-envs': {
        type: 'boolean',
        default: false,
        description: 'Query locks across all environments without env filter',
      },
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
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      prefix: { type: ['string', 'null'] },
      project_id: { type: ['string', 'null'] },
      active_only: { type: 'boolean' },
      total_locks: { type: 'integer' },
      active_locks: { type: 'integer' },
      locks: { type: 'array' },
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
    'Inspecting active cloud repo/deploy/ticket locks across hosts before merging or deploying',
    'Diagnosing a 409 lock_held conflict to see which runner or CLI session holds the lock',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit ops lock list --json',
    'aisaaskit ops lock list --prefix repo: --env production --json',
    'aisaaskit ops lock list --prefix deploy: --all --json',
  ],
}

const OPS_LOCK_RELEASE_SPEC: CommandSpec = {
  id: 'ops.lock.release',
  path: ['ops', 'lock', 'release'],
  summary: 'Release an active or stuck cloud shared lock in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      key: {
        type: 'string',
        description: 'Lock key to release (can also be passed as positional <lockKey> or --lock-key)',
      },
      'lock-key': {
        type: 'string',
        description: 'Alias for --key <lockKey>',
      },
      'lease-id': {
        type: 'string',
        description: 'Optional lease ID of the active lock holder',
      },
      'fencing-token': {
        type: 'integer',
        minimum: 1,
        description: 'Optional fencing token of the active lock lease',
      },
      holder: {
        type: 'string',
        description: 'Optional holder ID / runner ID owning the lock',
      },
      force: {
        type: 'boolean',
        default: false,
        description: 'Force-release a stuck lock even without matching lease/fencing token',
      },
      reason: {
        type: 'string',
        description: 'Optional audit reason for manually releasing the lock',
      },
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
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      env: { type: 'string' },
      lock_key: { type: 'string' },
      released: { type: 'boolean' },
      fencing_token: { type: ['integer', 'null'] },
      released_at: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'high',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Releasing a stuck or orphaned cloud repo/deploy/ticket lock after confirming the previous runner is dead',
  ],
  avoidWhen: ['An active runner or deploy is still mutating the locked resource'],
  examples: [
    'aisaaskit ops lock release deploy:my-app:production --force --reason "Runner crashed" --env production --json',
    'aisaaskit ops lock release repo:my-app --fencing-token 4 --dry-run --json',
  ],
}

export function registerOpsLockCommands(registry: CommandRegistry): void {
  registry.registerService('ops', 'builtin')
  registry.register(
    OPS_LOCK_LIST_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const prefix = getStringFlag(ctx.flags, 'prefix')?.trim() || undefined
      const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
      const includeAll = getBooleanFlag(ctx.flags, 'all')
      const allEnvs = getBooleanFlag(ctx.flags, 'all-envs')

      const params = new URLSearchParams()
      if (!allEnvs) params.set('env', env)
      if (prefix) params.set('prefix', prefix)
      if (projectId) params.set('project_id', projectId)
      if (includeAll) params.set('all', '1')
      const qs = params.toString()
      const path = `${controlApiPath('/locks')}${qs ? `?${qs}` : ''}`

      const conn = resolveLockConnection(ctx, env)
      const raw = await consoleFetchJson<LocksListApiResponse>(conn, path, { method: 'GET' })
      if (raw && typeof raw === 'object' && raw.ok === false) {
        throw new CliExecutionError({
          code: 'LOCK_API_ERROR',
          category: 'dashboard_api',
          reason: raw.message || raw.error || `Control Plane ${path} returned ok=false.`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          data: raw,
        })
      }

      const locks = Array.isArray(raw?.locks) ? raw.locks : []
      const activeLocks = locks.filter((l) => l.is_active !== false && !l.released_at).length

      return okResult(OPS_LOCK_LIST_SPEC.id, {
        env: allEnvs ? 'all' : env,
        prefix: prefix ?? null,
        project_id: projectId ?? null,
        active_only: !includeAll,
        total_locks: locks.length,
        active_locks: activeLocks,
        locks,
      })
    },
    { service: 'ops', owner: 'builtin' },
  )

  registry.register(
    OPS_LOCK_RELEASE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const lockKey = (
        getStringFlag(ctx.flags, 'key') ??
        getStringFlag(ctx.flags, 'lock-key') ??
        ctx.positionals[0] ??
        ''
      ).trim()
      if (!lockKey) {
        throw new CliExecutionError({
          code: 'MISSING_LOCK_KEY',
          category: 'args',
          reason: 'Required lock key (<lockKey>, --key <lockKey>, or --lock-key <lockKey>) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Run `aisaaskit ops lock list --json` to view active lock keys.',
        })
      }

      const leaseId = getStringFlag(ctx.flags, 'lease-id')?.trim() || undefined
      const fencingTokenRaw = getStringFlag(ctx.flags, 'fencing-token')?.trim()
      const fencingToken =
        fencingTokenRaw !== undefined ? Number.parseInt(fencingTokenRaw, 10) : undefined
      const holder = getStringFlag(ctx.flags, 'holder')?.trim() || undefined
      const force = getBooleanFlag(ctx.flags, 'force')
      const reason = getStringFlag(ctx.flags, 'reason')?.trim() || undefined

      if (force && !ctx.dryRun && !ctx.yes) {
        throw new CliExecutionError({
          code: 'CONFIRMATION_REQUIRED',
          category: 'auth',
          reason:
            'Force-releasing a cloud shared lock (`ops lock release --force`) requires explicit `--yes` confirmation.',
          exitCode: EXIT_CODES.AWAITING_AUTH,
          hint: 'Re-run with `--yes` after confirming the previous lock holder is no longer active, or use `--dry-run` to preview.',
        })
      }

      const payload: Record<string, unknown> = {
        lock_key: lockKey,
        resource_key: lockKey,
        env,
        ...(leaseId ? { lease_id: leaseId } : {}),
        ...(fencingToken !== undefined && Number.isFinite(fencingToken)
          ? { fencing_token: fencingToken }
          : {}),
        ...(holder ? { holder_id: holder, holder_runner_id: holder } : {}),
        ...(force ? { force: true } : {}),
        ...(reason ? { reason } : {}),
      }

      const path = controlApiPath('/locks/release')
      if (ctx.dryRun) {
        return okResult(OPS_LOCK_RELEASE_SPEC.id, {
          dry_run: true,
          env,
          lock_key: lockKey,
          method: 'POST',
          path,
          payload,
        })
      }

      const conn = resolveLockConnection(ctx, env)
      const raw = await consoleFetchJson<LockReleaseApiResponse>(conn, path, {
        method: 'POST',
        body: payload,
        maxRetries: 0,
      })
      if (raw && typeof raw === 'object' && raw.ok === false) {
        throw new CliExecutionError({
          code: 'LOCK_API_ERROR',
          category: 'dashboard_api',
          reason: raw.message || raw.error || `Control Plane ${path} returned ok=false.`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          data: raw,
        })
      }

      return okResult(OPS_LOCK_RELEASE_SPEC.id, {
        ok: true,
        env,
        lock_key: raw.lock_key ?? raw.resource_key ?? lockKey,
        released: raw.released ?? true,
        lease_id: raw.lease_id ?? leaseId ?? null,
        fencing_token: raw.fencing_token ?? fencingToken ?? null,
        released_at: raw.released_at ?? null,
      })
    },
    { service: 'ops', owner: 'builtin' },
  )
}
