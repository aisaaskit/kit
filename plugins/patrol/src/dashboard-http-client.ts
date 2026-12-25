import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  ActionCenterClaim,
  ActionCenterClaimSchema,
  AgentInstanceStatus,
  AgentInstanceStatusSchema,
  AutonomyLevel,
  AutonomyLevelSchema,
  controlApiPath,
  DurableMemory,
  DurableMemorySchema,
  FindingSeverity,
  FindingSeveritySchema,
  GlobalLockAcquire,
  GlobalLockAcquireSchema,
  GlobalLockLease,
  GlobalLockLeaseSchema,
  HandoffPacket,
  HandoffPacketSchema,
  LoopLogBatchSchema,
  LoopLogEntry,
  MemoryStatusSchema,
  TargetEnv,
  TargetEnvSchema,
  WorkOrder,
  WorkOrderSchema,
  WorkOrderStatus,
  WorkOrderStatusSchema,
  WorkOrderType,
  WorkOrderTypeSchema,
} from '@aisaaskit/core'

export const DAEMON_USER_AGENT = 'aisaas-patrol-daemon/0.1.0'
export const DEFAULT_HTTP_RETRY_DELAYS_MS: readonly number[] = [500, 1500, 3000]
const RETRYABLE_HTTP_STATUSES = new Set<number>([500, 502, 503, 504])
export const DEFAULT_SANDBOX_ENV_PATH = join(homedir(), '.config', 'aisaas', 'sandbox.env')
export const DEFAULT_PROD_ENV_PATH = join(homedir(), '.config', 'aisaas', 'prod.env')

const SECRET_PATTERNS: readonly RegExp[] = [
  /(?<![a-zA-Z0-9])sk-[a-zA-Z0-9_-]{16,}/,
  /(?<![a-zA-Z0-9])AIza[0-9A-Za-z_-]{20,}/,
  /(?<![a-zA-Z0-9])gh[pousr]_[a-zA-Z0-9_]{20,}/,
  /(?<![a-zA-Z0-9])github_pat_[a-zA-Z0-9_]{20,}/,
  /(?<![a-zA-Z0-9])AKIA[0-9A-Z]{16}/,
  /(?<![a-zA-Z0-9])pdl_(?:live_|sdbx_|sandbox_)?[a-zA-Z0-9_-]{12,}/,
  /(?<![a-zA-Z0-9])re_[a-zA-Z0-9_]{12,}/,
  /(?<![a-zA-Z0-9])(?:rk_(?:live|test)_[a-zA-Z0-9]{12,}|rk_[a-zA-Z0-9]{16,}|whsec_[a-zA-Z0-9]{12,})/,
  /(?<![a-zA-Z0-9/])1\/\/0[a-zA-Z0-9_-]{16,}/,
  /(?<![A-Za-z0-9_./-])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[0-9])(?![0-9a-fA-F]{40}(?![A-Za-z0-9_./-]))[A-Za-z0-9_-]{40}(?![A-Za-z0-9_./-])/,
  /(?<![a-zA-Z0-9])(?:cfut|cfat)_[A-Za-z0-9_-]{16,}/,
  /MC4CAQAwBQYDK2VwBCIEI[A-Za-z0-9+/=]{20,}/,
  /\bed25519(?:_private_key|_secret|_seed)[=:\s'"]+[A-Za-z0-9+/=_-]{32,}/i,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
]

export type DashboardHttpErrorCode = 'OFFLINE' | 'UNAUTHORIZED' | 'HTTP_ERROR' | 'CONFLICT' | 'INVALID_CONFIG'

export class DashboardHttpError extends Error {
  constructor(
    public readonly code: DashboardHttpErrorCode,
    message: string,
    public readonly status?: number,
    public readonly path?: string,
  ) {
    super(message)
    this.name = 'DashboardHttpError'
  }
}

export interface DashboardConfig {
  baseUrl: string
  token?: string
  source: 'options' | 'env' | 'sandbox_env_file'
}

export interface LoadDashboardConfigOptions {
  baseUrl?: string
  token?: string
  env?: Record<string, string | undefined>
  envFilePath?: string
  targetEnv?: TargetEnv | string
}

export function parseDotEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const cleaned = line.startsWith('export ') ? line.slice('export '.length).trim() : line
    const eqIdx = cleaned.indexOf('=')
    if (eqIdx <= 0) continue
    const key = cleaned.slice(0, eqIdx).trim()
    let val = cleaned.slice(eqIdx + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1)
    }
    if (key) out[key] = val
  }
  return out
}

/**
 * Loads Dashboard URL & Bearer token from:
 *   1. Explicit options
 *   2. Env vars (AISAAS_DASHBOARD_URL/TOKEN, then DASHBOARD_SANDBOX_URL/DASHBOARD_API_TOKEN)
 *   3. ~/.config/aisaas/sandbox.env (DASHBOARD_SANDBOX_URL, DASHBOARD_API_TOKEN)
 */
export function loadDashboardConfig(opts: LoadDashboardConfigOptions = {}): DashboardConfig {
  const env = opts.env ?? process.env
  const explicitEnvFile = Boolean(opts.envFilePath && opts.envFilePath.trim())
  const defaultEnvFile =
    opts.targetEnv === 'production' && existsSync(DEFAULT_PROD_ENV_PATH)
      ? DEFAULT_PROD_ENV_PATH
      : DEFAULT_SANDBOX_ENV_PATH
  const envFilePath = explicitEnvFile ? opts.envFilePath!.trim() : defaultEnvFile

  let fileVars: Record<string, string> = {}
  if (existsSync(envFilePath)) {
    try {
      fileVars = parseDotEnv(readFileSync(envFilePath, 'utf8'))
    } catch {
      fileVars = {}
    }
  }

  const optUrl = opts.baseUrl?.trim()
  const envUrl = (
    (opts.targetEnv === 'production'
      ? env.DASHBOARD_PROD_URL ?? env.AISAAS_CONTROL_URL ?? env.AISAAS_DASHBOARD_URL
      : opts.targetEnv === 'sandbox'
        ? env.DASHBOARD_SANDBOX_URL ?? env.AISAAS_CONTROL_URL ?? env.AISAAS_DASHBOARD_URL
        : env.AISAAS_CONTROL_URL ?? env.AISAAS_DASHBOARD_URL ?? env.DASHBOARD_SANDBOX_URL ?? env.DASHBOARD_PROD_URL)
  )?.trim()
  const fileUrl = (
    fileVars.AISAAS_CONTROL_URL ??
    fileVars.AISAAS_DASHBOARD_URL ??
    (opts.targetEnv === 'production'
      ? fileVars.DASHBOARD_PROD_URL ?? fileVars.DASHBOARD_SANDBOX_URL
      : fileVars.DASHBOARD_SANDBOX_URL ?? fileVars.DASHBOARD_PROD_URL)
  )?.trim()
  const isBootstrappedEnv = env.AISAAS_BOOTSTRAPPED_TOKEN === '1' || Boolean(env.AISAAS_BOOTSTRAPPED_URL)
  const preferExplicitFileOverEnv = explicitEnvFile && isBootstrappedEnv
  const baseUrl = (
    optUrl ||
    (preferExplicitFileOverEnv ? fileUrl || envUrl : envUrl || fileUrl) ||
    ''
  ).replace(/\/+$/, '')

  if (!baseUrl) {
    throw new DashboardHttpError(
      'INVALID_CONFIG',
      'Dashboard URL not configured (set AISAAS_DASHBOARD_URL or ~/.config/aisaas/sandbox.env)',
    )
  }

  const optToken = opts.token?.trim()
  const envToken = (
    env.AISAAS_CONTROL_TOKEN ??
    env.AISAAS_DASHBOARD_TOKEN ??
    env.DASHBOARD_API_TOKEN ??
    env.AISAAS_API_TOKEN
  )?.trim()
  const fileToken = (
    fileVars.AISAAS_CONTROL_TOKEN ??
    fileVars.AISAAS_DASHBOARD_TOKEN ??
    fileVars.DASHBOARD_API_TOKEN ??
    fileVars.AISAAS_API_TOKEN
  )?.trim()

  let allowEnvToken = true
  if (optUrl && !optToken && env.AISAAS_BOOTSTRAPPED_TOKEN === '1' && env.AISAAS_BOOTSTRAPPED_URL) {
    try {
      const targetOrigin = new URL(optUrl).origin
      const bootstrappedOrigin = new URL(env.AISAAS_BOOTSTRAPPED_URL).origin
      if (targetOrigin !== bootstrappedOrigin) {
        allowEnvToken = false
      }
    } catch {
      allowEnvToken = false
    }
  }

  let allowFileToken = true
  if (optUrl && !optToken && !explicitEnvFile && fileToken) {
    if (!fileUrl) {
      allowFileToken = false
    } else {
      try {
        allowFileToken = new URL(optUrl).origin === new URL(fileUrl).origin
      } catch {
        allowFileToken = false
      }
    }
  }

  const effectiveEnvToken = allowEnvToken ? envToken : undefined
  const effectiveFileToken = allowFileToken ? fileToken : undefined
  const token =
    optToken ||
    (preferExplicitFileOverEnv
      ? effectiveFileToken || effectiveEnvToken
      : effectiveEnvToken || effectiveFileToken) ||
    undefined

  const source: DashboardConfig['source'] = optUrl
    ? 'options'
    : preferExplicitFileOverEnv && fileUrl
      ? 'sandbox_env_file'
      : envUrl
        ? 'env'
        : 'sandbox_env_file'

  return { baseUrl, token, source }
}

// --- Wire schemas matching aisaas-dashboard /v1/control/* ---

export const AgentsSnapshotQuotaGroupSchema = z.object({
  quota_group_id: z.string().min(1),
  max_parallel: z.number().int().positive(),
  active_count: z.number().int().nonnegative().optional(),
  active_leases: z.number().int().nonnegative().optional(),
  rpm_limit: z.number().int().positive().optional(),
  tpm_limit: z.number().int().positive().optional(),
  daily_budget_usd: z.number().positive().optional(),
  cooldown_until: z.string().datetime().nullable().optional(),
})

export const AgentsSnapshotInstanceSchema = z.object({
  agent_id: z.string().min(1),
  runner_id: z.string().min(1).optional(),
  runtime: z.enum(['stateless-api', 'workspace-cli']).default('workspace-cli'),
  model_profile_id: z.string().min(1),
  model_family: z.string().default('default'),
  roles: z.array(z.string()).default([]),
  quota_group_id: z.string().min(1),
  slots: z.number().int().positive().default(1),
  active_leases: z.number().int().nonnegative().default(0),
  status: AgentInstanceStatusSchema.default('online'),
  credential_ref: z.string().optional(),
  config_digest: z.string().optional(),
  last_probe_at: z.string().datetime().optional(),
})

export const AgentsSnapshotPayloadSchema = z.object({
  runner_id: z.string().min(1),
  quota_groups: z.array(AgentsSnapshotQuotaGroupSchema).default([]),
  instances: z.array(AgentsSnapshotInstanceSchema).default([]),
})
export type AgentsSnapshotPayload = z.input<typeof AgentsSnapshotPayloadSchema>

export interface AgentsSnapshotResponse {
  ok: true
  updated_instances: number
  updated_quota_groups: number
}

export const ControlActionItemKindSchema = z.enum([
  'finding',
  'tracking_drift',
  'negative_margin',
  'opportunity',
  'policy_diff',
  'evolution',
])
export type ControlActionItemKind = z.infer<typeof ControlActionItemKindSchema>

export const CreateActionItemInputSchema = z.object({
  item_id: z.string().min(1).optional(),
  project_id: z.string().min(1),
  env: TargetEnvSchema.default('sandbox'),
  kind: ControlActionItemKindSchema,
  title: z.string().min(1),
  summary: z.string().default(''),
  severity: FindingSeveritySchema.default('P2'),
  autonomy_level: AutonomyLevelSchema.default('A2'),
  dispatchable: z.boolean().default(true),
  ticket_id: z.string().optional(),
  source_ref: z.string().optional(),
  dedup_key: z.string().optional(),
  payload: z.record(z.unknown()).default({}),
})
export type CreateActionItemInput = z.input<typeof CreateActionItemInputSchema>

export interface ControlActionItem {
  item_id: string
  project_id: string
  env: TargetEnv
  kind: string
  title: string
  summary: string
  severity: FindingSeverity
  autonomy_level: AutonomyLevel
  status: string
  dispatchable: boolean
  approval_status?: string | null
  approved_by?: string | null
  approved_at?: string | null
  claimed_by_runner_id?: string | null
  claimed_run_id?: string | null
  claim_idempotency_key?: string | null
  ticket_id?: string | null
  source_ref?: string | null
  payload: Record<string, unknown>
  created_at?: string
  updated_at?: string
}

export interface UpsertControlRunTaskPayload {
  task_id: string
  run_id?: string
  project_id?: string
  env?: TargetEnv
  role_id?: string
  step_type?: string
  severity?: FindingSeverity
  status: string
  revision?: number
  fencing_token?: number
  attempt_count?: number
  cost_usd?: number
  [key: string]: unknown
}

export interface UpsertControlRunAttemptPayload {
  attempt_id: string
  task_id?: string
  run_id?: string
  attempt_no?: number
  agent_id: string
  model_profile_id: string
  actual_model?: string | null
  fencing_token: number
  status: string
  revision?: number
  cost_usd?: number
  duration_ms?: number
  evidence_refs?: string[]
  [key: string]: unknown
}

export interface UpsertControlRunPayload {
  run_id: string
  project_id: string
  env: TargetEnv
  workflow_id: string
  ticket_id?: string | null
  commit_sha?: string | null
  status: string
  verdict?: string | null
  revision: number
  flaky?: boolean
  superseded?: boolean
  metadata?: Record<string, unknown>
  tasks?: UpsertControlRunTaskPayload[]
  attempts?: UpsertControlRunAttemptPayload[]
  state_events?: Array<Record<string, unknown>>
  findings?: Array<Record<string, unknown>>
}

export type UpsertControlRunResult =
  | {
      ok: true
      conflict: false
      run_id: string
      revision: number
      data: Record<string, unknown>
    }
  | {
      ok: false
      conflict: true
      error: string
      current_revision?: number
    }

export interface OpportunityWikiQueryPage {
  slug: string
  page_type?: string
  title: string
  summary?: string
  domain?: string
  markdown?: string
  match_score?: number
}

export interface RunnerSkillHeartbeatItem {
  id: string
  skill_id?: string
  version: string
  digest: string
  installed?: boolean
  agents_synced?: string[]
  drift?: boolean
}

export interface RunnerPluginHeartbeatItem {
  name: string
  version: string
  service?: string
}

export interface RunnerSkillsHeartbeatPayload {
  runner_id: string
  host: string
  cli_version: string
  daemon_env: TargetEnv | string
  skills: RunnerSkillHeartbeatItem[]
  plugins: Record<string, string> | RunnerPluginHeartbeatItem[]
}

export type RunnerSkillsHeartbeatResult =
  | { ok: true; skipped: false; data: Record<string, unknown> }
  | { ok: false; skipped: true; status?: number; reason: string }

export type ClaimActionItemResult =
  | { ok: true; idempotent_replay: boolean; ticket_id: string; item?: ControlActionItem }
  | { ok: false; status: 404 | 409; error: string }

export type GlobalLockAcquireResult =
  | { ok: true; lease: GlobalLockLease }
  | {
      ok: false
      code: 'LOCK_CONFLICT' | 'CLOUD_UNREACHABLE'
      current_holder?: Record<string, unknown>
      reason: string
    }

export type GlobalLockRenewResult =
  | { ok: true; lease: GlobalLockLease }
  | {
      ok: false
      status?: number
      code?: 'LOCK_LOST' | 'HTTP_ERROR' | 'OFFLINE'
      reason: string
    }

export type GlobalLockReleaseResult =
  | { ok: true; lock_key: string; fencing_token: number; released_at?: string }
  | { ok: false; reason: string }

export const CONTROL_TICKET_TYPES = [
  'idea',
  'research',
  'competitor_research',
  'feedback',
  'feature',
  'bug',
  'sdk_bug',
  'incident',
  'ops',
  'seo',
  'growth',
  'outreach',
  'wiki_curate',
  'evolution',
] as const
export const ControlTicketTypeSchema = z.enum(CONTROL_TICKET_TYPES)
export type ControlTicketType = z.infer<typeof ControlTicketTypeSchema>

export const CreateTicketInputSchema = z.object({
  ticket_id: z.string().min(1).optional(),
  type: ControlTicketTypeSchema,
  project_id: z.string().min(1),
  env: TargetEnvSchema.default('sandbox'),
  title: z.string().min(1),
  description: z.string().default(''),
  status: WorkOrderStatusSchema.default('backlog'),
  priority: FindingSeveritySchema.default('P2'),
  symptoms: z.array(z.string()).default([]),
  lock_snapshot_digest: z.string().optional(),
  assignee_agent_id: z.string().optional(),
  action_item_id: z.string().optional(),
})
export type CreateTicketInput = z.input<typeof CreateTicketInputSchema>

export interface UpdateTicketInput {
  title?: string
  description?: string
  status?: WorkOrderStatus
  priority?: FindingSeverity
  symptoms?: string[]
  assignee_agent_id?: string | null
  lock_snapshot_digest?: string
  fencing_token?: number
  lease_id?: string
  reason?: string
  note?: string
  author?: string
  author_id?: string
  author_role?: 'human' | 'agent' | 'system'
}

export interface ControlTicket {
  ticket_id: string
  type: ControlTicketType
  project_id: string
  env: TargetEnv
  title: string
  description: string
  status: string
  priority: FindingSeverity
  symptoms: string[]
  lock_snapshot_digest?: string
  thread_seq: number
  assignee_agent_id?: string | null
  action_item_id?: string | null
  autonomy_level?: AutonomyLevel | null
  freeze_until?: string | null
  payload?: Record<string, unknown>
  created_at: string
  updated_at: string
}

export interface ControlProjectSummary {
  project_id: string
  name?: string
  domain?: string | null
  autonomy_level?: AutonomyLevel
  sandbox_url?: string | null
  production_url?: string | null
  freeze_until?: string | null
  freeze_reason?: string | null
  is_frozen?: boolean
}

export interface ClaimTicketInput {
  agent_id?: string
  agent?: string
  holder_agent_id?: string
  holder?: string
  runner_id?: string
  holder_runner_id?: string
  ttl_seconds?: number
  lease_sec?: number
  force_takeover?: boolean
  env?: TargetEnv
}

export type ClaimTicketResult =
  | {
      ok: true
      lease?: GlobalLockLease
      ticket?: ControlTicket
      context?: DashboardTicketContext
    }
  | {
      ok: false
      status: 404 | 409
      error: string
      current_holder?: Record<string, unknown>
    }

export interface CloseTicketInput {
  status?: WorkOrderStatus
  reason?: string
  note?: string
  author?: string
  author_id?: string
  author_role?: 'human' | 'agent' | 'system'
  fencing_token?: number
  lease_id?: string
}

export interface CloseTicketResult {
  ticket: ControlTicket
  note_persisted: boolean
  lease_released: boolean
}

export interface TicketThreadEntry {
  ticket_id: string
  thread_seq: number
  entry_type?: string
  author_id?: string
  author_role?: string
  author?: string
  body?: string
  message?: string
  ref_id?: string | null
  created_at: string
}

export interface DashboardTicketContext {
  ticket: ControlTicket
  latest_handoff: HandoffPacket | null
  threads: TicketThreadEntry[]
  memories: DurableMemory[]
}

export type SubmitHandoffResult =
  | { ok: true; handoff: HandoffPacket; thread_seq: number }
  | {
      ok: false
      code: 'THREAD_SEQ_CONFLICT' | 'STALE_FENCING_TOKEN'
      current_thread_seq?: number
      expected_next_seq?: number
      current_fencing_token?: number
      error: string
    }

export const CreateDurableMemoryInputSchema = DurableMemorySchema.omit({
  memory_id: true,
  created_at: true,
  status: true,
}).extend({
  memory_id: z.string().min(1).optional(),
  status: MemoryStatusSchema.default('active'),
})
export type CreateDurableMemoryInput = z.input<typeof CreateDurableMemoryInputSchema> & {
  independent_verified?: boolean
}

export interface LoopLogsBatchResult {
  accepted: string[]
  duplicates: string[]
}

export type ClusterExecutionMode = 'research_analysis' | 'scoped_repair' | 'read_only_diagnose'

export interface ClusterCategoryConfig {
  category_id: string
  category_key?: string
  label?: string
  emoji?: string
  description?: string
  ticket_types?: string[]
  skill_id: string
  skill_prompt: string
  execution_mode: ClusterExecutionMode
  auto_close_on_pass: boolean
  require_human_review: boolean
  preferred_roles?: string[]
  preferred_model_profile_id?: string | null
  preferred_model_profile?: string | null
  preferred_agent_id?: string | null
  enabled?: boolean
  priority?: number
  updated_at?: string
}

export interface ClusterSelectedAgent {
  agent_id: string
  runner_id?: string | null
  model_profile_id?: string | null
  model_family?: string | null
  roles?: string[]
  status?: string
  reason?: string
}

export interface ClusterDispatchResult {
  dispatch_id: string
  ticket_id: string
  dispatched?: boolean
  reused?: boolean
  env?: string
  status?: string
  category?: ClusterCategoryConfig | null
  selected_agent?: ClusterSelectedAgent | null
  reason?: string
  dispatched_at?: string
}

export interface DispatchClusterTicketInput {
  ticket_id: string
  env?: string
  actor?: string
  runner_id?: string
  mark_running?: boolean
}

export interface CompleteClusterDispatchInput {
  status: 'running' | 'completed' | 'failed' | 'blocked'
  note?: string
}

export interface DashboardHttpClientOptions {
  baseUrl?: string
  token?: string
  env?: Record<string, string | undefined>
  envFilePath?: string
  targetEnv?: TargetEnv | string
  fetchFn?: typeof fetch
  timeoutMs?: number
  userAgent?: string
  /** Exponential backoff delays (ms) for transient 5xx / network retries. Defaults to [500, 1500, 3000]. Pass [] to disable retries. */
  retryDelaysMs?: readonly number[]
  /** Optional sleep implementation for unit tests. */
  sleepFn?: (ms: number) => Promise<void>
}

export class DashboardHttpClient {
  public readonly baseUrl: string
  public readonly configSource: DashboardConfig['source']
  private readonly token?: string
  private readonly fetchFn: typeof fetch
  private readonly timeoutMs: number
  private readonly userAgent: string
  private readonly retryDelaysMs: readonly number[]
  private readonly sleepFn: (ms: number) => Promise<void>

  constructor(opts: DashboardHttpClientOptions = {}) {
    const cfg = loadDashboardConfig({
      baseUrl: opts.baseUrl,
      token: opts.token,
      env: opts.env,
      envFilePath: opts.envFilePath,
      targetEnv: opts.targetEnv,
    })
    this.baseUrl = cfg.baseUrl
    this.token = cfg.token
    this.configSource = cfg.source
    this.fetchFn = opts.fetchFn ?? fetch
    this.timeoutMs = opts.timeoutMs ?? 15_000
    this.userAgent = opts.userAgent ?? DAEMON_USER_AGENT
    this.retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_HTTP_RETRY_DELAYS_MS
    this.sleepFn =
      opts.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  }

  public hasToken(): boolean {
    return Boolean(this.token)
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': this.userAgent,
    }
    if (this.token) {
      h['authorization'] = `Bearer ${this.token}`
    }
    return h
  }

  private assertNoPlaintextSecrets(payload: unknown, label: string): void {
    const serialized = JSON.stringify(payload)
    for (const re of SECRET_PATTERNS) {
      if (re.test(serialized)) {
        throw new Error(`SECURITY_VIOLATION: plaintext secret detected in ${label}`)
      }
    }
    if (this.token && this.token.length >= 8 && serialized.includes(this.token)) {
      throw new Error(`SECURITY_VIOLATION: dashboard token leaked into ${label}`)
    }
  }

  private async request(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const url = `${this.baseUrl}${path}`
    const maxRetries = this.retryDelaysMs.length
    let lastError: DashboardHttpError | null = null
    let lastResponse: Response | null = null

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await this.fetchFn(url, {
          method,
          headers: this.headers(),
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        })

        if (res.status === 401 || res.status === 403) {
          throw new DashboardHttpError(
            'UNAUTHORIZED',
            `Dashboard auth rejected (${res.status}) on ${method} ${path}`,
            res.status,
            path,
          )
        }

        if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < maxRetries) {
          lastResponse = res
          try {
            await res.body?.cancel()
          } catch {
            // ignore body cancel failures
          }
          await this.sleepFn(this.retryDelaysMs[attempt]!)
          continue
        }

        return res
      } catch (err) {
        if (err instanceof DashboardHttpError) {
          throw err
        }
        const msg = err instanceof Error ? err.message : String(err)
        lastError = new DashboardHttpError(
          'OFFLINE',
          `Dashboard control plane unreachable on ${method} ${path}: ${msg}`,
          undefined,
          path,
        )
        if (attempt < maxRetries) {
          await this.sleepFn(this.retryDelaysMs[attempt]!)
          continue
        }
        throw lastError
      }
    }

    if (lastResponse) {
      return lastResponse
    }
    throw (
      lastError ??
      new DashboardHttpError(
        'OFFLINE',
        `Dashboard control plane unreachable on ${method} ${path}`,
        undefined,
        path,
      )
    )
  }

  private async readJsonSafe(res: Response): Promise<Record<string, unknown>> {
    try {
      const parsed = (await res.json()) as unknown
      if (parsed && typeof parsed === 'object') {
        return parsed as Record<string, unknown>
      }
      return {}
    } catch {
      return {}
    }
  }

  public async pushAgentsSnapshot(payload: AgentsSnapshotPayload): Promise<AgentsSnapshotResponse> {
    const validated = AgentsSnapshotPayloadSchema.parse(payload)
    this.assertNoPlaintextSecrets(validated, 'AgentsSnapshot')
    const path = controlApiPath('/agents/snapshot')
    const res = await this.request('POST', path, validated)
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `pushAgentsSnapshot failed (${res.status}): ${String(data.detail ?? data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }
    return {
      ok: true,
      updated_instances: Number(data.updated_instances ?? validated.instances.length),
      updated_quota_groups: Number(data.updated_quota_groups ?? validated.quota_groups.length),
    }
  }

  public async listDispatchableActionItems(filters?: {
    project_id?: string
    env?: TargetEnv
    status?: string
  }): Promise<ControlActionItem[]> {
    const params = new URLSearchParams()
    params.set('dispatchable', 'true')
    if (filters?.project_id) params.set('project_id', filters.project_id)
    if (filters?.env) params.set('env', filters.env)
    if (filters?.status) params.set('status', filters.status)

    const path = `${controlApiPath('/action-center')}?${params.toString()}`
    const res = await this.request('GET', path)
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `listDispatchableActionItems failed (${res.status}): ${String(data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }

    const rawItems = Array.isArray(data.items) ? data.items : []
    return rawItems.map((raw) => {
      const r = raw as Record<string, unknown>
      return {
        item_id: String(r.item_id),
        project_id: String(r.project_id),
        env: TargetEnvSchema.parse(r.env ?? 'sandbox'),
        kind: String(r.kind ?? 'finding'),
        title: String(r.title ?? ''),
        summary: String(r.summary ?? ''),
        severity: FindingSeveritySchema.parse(r.severity ?? 'P2'),
        autonomy_level: AutonomyLevelSchema.parse(r.autonomy_level ?? 'A2'),
        status: String(r.status ?? 'open'),
        dispatchable: Boolean(r.dispatchable ?? true),
        approval_status: r.approval_status ? String(r.approval_status) : null,
        approved_by: r.approved_by ? String(r.approved_by) : null,
        approved_at: r.approved_at ? String(r.approved_at) : null,
        claimed_by_runner_id: r.claimed_by_runner_id ? String(r.claimed_by_runner_id) : null,
        claimed_run_id: r.claimed_run_id ? String(r.claimed_run_id) : null,
        claim_idempotency_key: r.claim_idempotency_key ? String(r.claim_idempotency_key) : null,
        ticket_id: r.ticket_id ? String(r.ticket_id) : null,
        source_ref: r.source_ref ? String(r.source_ref) : null,
        payload:
          r.payload && typeof r.payload === 'object' && !Array.isArray(r.payload)
            ? (r.payload as Record<string, unknown>)
            : {},
        created_at: r.created_at ? String(r.created_at) : undefined,
        updated_at: r.updated_at ? String(r.updated_at) : undefined,
      }
    })
  }

  public async createActionItem(input: CreateActionItemInput): Promise<ControlActionItem> {
    const validated = CreateActionItemInputSchema.parse(input)
    const path = controlApiPath('/action-center')
    const res = await this.request('POST', path, validated)
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `createActionItem failed (${res.status}): ${String(data.detail ?? data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }
    const r = (data.item && typeof data.item === 'object' ? data.item : data) as Record<string, unknown>
    return {
      item_id: String(r.item_id),
      project_id: String(r.project_id),
      env: TargetEnvSchema.parse(r.env ?? validated.env),
      kind: String(r.kind ?? validated.kind),
      title: String(r.title ?? validated.title),
      summary: String(r.summary ?? validated.summary),
      severity: FindingSeveritySchema.parse(r.severity ?? validated.severity),
      autonomy_level: AutonomyLevelSchema.parse(r.autonomy_level ?? validated.autonomy_level),
      status: String(r.status ?? 'open'),
      dispatchable: Boolean(r.dispatchable ?? true),
      approval_status: r.approval_status ? String(r.approval_status) : null,
      approved_by: r.approved_by ? String(r.approved_by) : null,
      approved_at: r.approved_at ? String(r.approved_at) : null,
      ticket_id: r.ticket_id ? String(r.ticket_id) : null,
      source_ref: r.source_ref ? String(r.source_ref) : null,
      payload:
        r.payload && typeof r.payload === 'object' && !Array.isArray(r.payload)
          ? (r.payload as Record<string, unknown>)
          : {},
      created_at: r.created_at ? String(r.created_at) : undefined,
      updated_at: r.updated_at ? String(r.updated_at) : undefined,
    }
  }

  public async claimActionItem(
    itemId: string,
    claim: ActionCenterClaim,
  ): Promise<ClaimActionItemResult> {
    const validated = ActionCenterClaimSchema.parse(claim)
    const path = controlApiPath(`/action-center/${encodeURIComponent(itemId)}/claim`)
    const res = await this.request('POST', path, validated)
    const data = await this.readJsonSafe(res)

    if (res.status === 404 || res.status === 409) {
      return {
        ok: false,
        status: res.status,
        error: String(data.error ?? (res.status === 409 ? 'already_claimed' : 'not_found')),
      }
    }
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `claimActionItem failed (${res.status}): ${String(data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }

    const ticketId = String(data.ticket_id ?? '')
    if (!ticketId) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `claimActionItem succeeded (${res.status}) without ticket_id`,
        res.status,
        path,
      )
    }

    return {
      ok: true,
      idempotent_replay: Boolean(data.idempotent_replay ?? false),
      ticket_id: ticketId,
      item: data.item as ControlActionItem | undefined,
    }
  }

  public async acquireGlobalLock(input: GlobalLockAcquire): Promise<GlobalLockAcquireResult> {
    const validated = GlobalLockAcquireSchema.parse(input)
    const path = controlApiPath('/locks/acquire')

    let res: Response
    try {
      res = await this.request('POST', path, validated)
    } catch (err) {
      if (err instanceof DashboardHttpError && err.code === 'OFFLINE') {
        return { ok: false, code: 'CLOUD_UNREACHABLE', reason: err.message }
      }
      throw err
    }

    const data = await this.readJsonSafe(res)
    if (res.status === 409) {
      const holder = (data.current_holder ?? data.holder) as Record<string, unknown> | undefined
      return {
        ok: false,
        code: 'LOCK_CONFLICT',
        current_holder: holder,
        reason: String(data.error ?? `Lock '${validated.lock_key}' is currently held`),
      }
    }
    if (!res.ok) {
      return {
        ok: false,
        code: 'CLOUD_UNREACHABLE',
        reason: `acquireGlobalLock failed (${res.status}): ${String(data.error ?? res.statusText)}`,
      }
    }

    const rawLease = data.lease && typeof data.lease === 'object' ? data.lease : data
    return { ok: true, lease: GlobalLockLeaseSchema.parse(rawLease) }
  }

  public async renewGlobalLock(input: {
    lock_key: string
    lease_id?: string
    fencing_token: number
    holder_runner_id?: string
    ttl_seconds?: number
  }): Promise<GlobalLockRenewResult> {
    const path = controlApiPath('/locks/renew')
    let res: Response
    try {
      res = await this.request('POST', path, input)
    } catch (err) {
      return {
        ok: false,
        code: 'OFFLINE',
        reason: err instanceof Error ? err.message : String(err),
      }
    }
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      const isLost = res.status === 409 || res.status === 404 || res.status === 410
      return {
        ok: false,
        status: res.status,
        code: isLost ? 'LOCK_LOST' : 'HTTP_ERROR',
        reason: `renewGlobalLock failed (${res.status}): ${String(data.error ?? res.statusText)}`,
      }
    }
    const rawLease = data.lease && typeof data.lease === 'object' ? data.lease : data
    return { ok: true, lease: GlobalLockLeaseSchema.parse(rawLease) }
  }

  public async releaseGlobalLock(input: {
    lock_key: string
    lease_id?: string
    fencing_token: number
    holder_runner_id?: string
  }): Promise<GlobalLockReleaseResult> {
    const path = controlApiPath('/locks/release')
    let res: Response
    try {
      res = await this.request('POST', path, input)
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      return {
        ok: false,
        reason: `releaseGlobalLock failed (${res.status}): ${String(data.error ?? res.statusText)}`,
      }
    }
    return {
      ok: true,
      lock_key: String(data.lock_key ?? input.lock_key),
      fencing_token: Number(data.fencing_token ?? input.fencing_token),
      released_at: data.released_at ? String(data.released_at) : undefined,
    }
  }

  private normalizeControlTicket(raw: Record<string, unknown>): ControlTicket {
    const parsedType = ControlTicketTypeSchema.safeParse(raw.type)
    const parsedEnv = TargetEnvSchema.safeParse(raw.env)
    const parsedPriority = FindingSeveritySchema.safeParse(raw.priority)
    const parsedAutonomy = AutonomyLevelSchema.safeParse(raw.autonomy_level)
    const now = new Date().toISOString()
    return {
      ticket_id: String(raw.ticket_id),
      type: parsedType.success ? parsedType.data : 'bug',
      project_id: String(raw.project_id),
      env: parsedEnv.success ? parsedEnv.data : 'sandbox',
      title: String(raw.title ?? ''),
      description: typeof raw.description === 'string' ? raw.description : '',
      status: String(raw.status ?? 'ready'),
      priority: parsedPriority.success ? parsedPriority.data : 'P2',
      symptoms: Array.isArray(raw.symptoms) ? raw.symptoms.map(String) : [],
      lock_snapshot_digest:
        typeof raw.lock_snapshot_digest === 'string' ? raw.lock_snapshot_digest : undefined,
      thread_seq:
        typeof raw.thread_seq === 'number' && Number.isFinite(raw.thread_seq)
          ? Math.max(0, Math.trunc(raw.thread_seq))
          : 0,
      assignee_agent_id: raw.assignee_agent_id ? String(raw.assignee_agent_id) : null,
      action_item_id: raw.action_item_id ? String(raw.action_item_id) : null,
      autonomy_level: parsedAutonomy.success ? parsedAutonomy.data : null,
      freeze_until:
        typeof raw.freeze_until === 'string' && raw.freeze_until.trim()
          ? raw.freeze_until.trim()
          : typeof raw.project_freeze_until === 'string' && raw.project_freeze_until.trim()
            ? raw.project_freeze_until.trim()
            : null,
      payload:
        raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)
          ? (raw.payload as Record<string, unknown>)
          : undefined,
      created_at: typeof raw.created_at === 'string' ? raw.created_at : now,
      updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : now,
    }
  }

  public async listDispatchableTickets(opts?: {
    env?: TargetEnv
    project_id?: string
  }): Promise<ControlTicket[]> {
    const params = new URLSearchParams()
    params.set('dispatchable', '1')
    if (opts?.env) params.set('env', opts.env)
    if (opts?.project_id) params.set('project_id', opts.project_id)

    const path = `${controlApiPath('/tickets')}?${params.toString()}`
    const res = await this.request('GET', path)
    if (res.status === 404 || res.status === 501) {
      return []
    }
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `listDispatchableTickets failed (${res.status}): ${String(data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }

    const rawTickets = Array.isArray(data.tickets)
      ? data.tickets
      : Array.isArray(data.items)
        ? data.items
        : []
    return rawTickets
      .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
      .map((t) => this.normalizeControlTicket(t))
  }

  public async listControlProjects(): Promise<ControlProjectSummary[]> {
    const path = controlApiPath('/projects')
    const res = await this.request('GET', path)
    if (res.status === 404 || res.status === 501) {
      return []
    }
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `listControlProjects failed (${res.status}): ${String(data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }

    const rawProjects = Array.isArray(data.projects) ? data.projects : []
    return rawProjects
      .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
      .map((p) => {
        const parsedAutonomy = AutonomyLevelSchema.safeParse(p.autonomy_level)
        return {
          project_id: String(p.project_id),
          name: typeof p.name === 'string' ? p.name : undefined,
          domain: typeof p.domain === 'string' ? p.domain : null,
          autonomy_level: parsedAutonomy.success ? parsedAutonomy.data : undefined,
          sandbox_url: typeof p.sandbox_url === 'string' ? p.sandbox_url : null,
          production_url: typeof p.production_url === 'string' ? p.production_url : null,
          freeze_until: typeof p.freeze_until === 'string' ? p.freeze_until : null,
          freeze_reason: typeof p.freeze_reason === 'string' ? p.freeze_reason : null,
          is_frozen: typeof p.is_frozen === 'boolean' ? p.is_frozen : undefined,
        }
      })
  }

  public async claimTicket(
    ticketId: string,
    body: ClaimTicketInput = {},
  ): Promise<ClaimTicketResult> {
    const path = controlApiPath(`/tickets/${encodeURIComponent(ticketId)}/claim`)
    const res = await this.request('POST', path, body)
    const data = await this.readJsonSafe(res)

    if (res.status === 404 || res.status === 409) {
      const holder = (data.current_holder ?? data.holder) as Record<string, unknown> | undefined
      return {
        ok: false,
        status: res.status,
        error: String(data.error ?? (res.status === 409 ? 'ticket_already_claimed' : 'ticket_not_found')),
        ...(holder ? { current_holder: holder } : {}),
      }
    }
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `claimTicket failed (${res.status}): ${String(data.detail ?? data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }

    let lease: GlobalLockLease | undefined
    if (data.lease && typeof data.lease === 'object') {
      const rawLease = data.lease as Record<string, unknown>
      const normalizedLease = {
        ...rawLease,
        kind: rawLease.kind ?? 'ticket_lease',
        holder_agent_id:
          rawLease.holder_agent_id ??
          rawLease.holder ??
          body.holder_agent_id ??
          body.agent_id ??
          'agent',
        holder_runner_id:
          rawLease.holder_runner_id ??
          body.holder_runner_id ??
          body.runner_id ??
          'runner',
      }
      const parsedLease = GlobalLockLeaseSchema.safeParse(normalizedLease)
      if (parsedLease.success) {
        lease = parsedLease.data
      }
    }

    const ticket =
      data.ticket && typeof data.ticket === 'object'
        ? this.normalizeControlTicket(data.ticket as Record<string, unknown>)
        : undefined

    let context: DashboardTicketContext | undefined
    if (data.context && typeof data.context === 'object') {
      const rawCtx = data.context as Record<string, unknown>
      if (rawCtx.ticket && typeof rawCtx.ticket === 'object') {
        context = {
          ticket: this.normalizeControlTicket(rawCtx.ticket as Record<string, unknown>),
          latest_handoff: rawCtx.latest_handoff
            ? HandoffPacketSchema.parse(rawCtx.latest_handoff)
            : null,
          threads: Array.isArray(rawCtx.threads) ? (rawCtx.threads as TicketThreadEntry[]) : [],
          memories: Array.isArray(rawCtx.memories)
            ? rawCtx.memories.map((m) => DurableMemorySchema.parse(m))
            : [],
        }
      }
    }

    return {
      ok: true,
      ...(lease ? { lease } : {}),
      ...(ticket ? { ticket } : {}),
      ...(context ? { context } : {}),
    }
  }

  public async closeTicket(
    ticketId: string,
    body: CloseTicketInput = {},
  ): Promise<CloseTicketResult> {
    const path = controlApiPath(`/tickets/${encodeURIComponent(ticketId)}/close`)
    const res = await this.request('POST', path, body)
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `closeTicket failed (${res.status}): ${String(data.detail ?? data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }
    const rawTicket = (
      data.ticket && typeof data.ticket === 'object' ? data.ticket : data
    ) as Record<string, unknown>
    return {
      ticket: this.normalizeControlTicket(rawTicket),
      note_persisted: Boolean(data.note_persisted),
      lease_released: Boolean(data.lease_released),
    }
  }

  public async createTicket(input: CreateTicketInput): Promise<ControlTicket> {
    const validated = CreateTicketInputSchema.parse(input)
    const path = controlApiPath('/tickets')
    const res = await this.request('POST', path, validated)
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `createTicket failed (${res.status}): ${String(data.detail ?? data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }
    const rawTicket = (
      data.ticket && typeof data.ticket === 'object' ? data.ticket : data
    ) as Record<string, unknown>
    return this.normalizeControlTicket(rawTicket)
  }

  public async updateTicket(ticketId: string, patch: UpdateTicketInput): Promise<ControlTicket> {
    const path = controlApiPath(`/tickets/${encodeURIComponent(ticketId)}`)
    const res = await this.request('PATCH', path, patch)
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `updateTicket failed (${res.status}): ${String(data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }
    const rawTicket = (
      data.ticket && typeof data.ticket === 'object' ? data.ticket : data
    ) as Record<string, unknown>
    return this.normalizeControlTicket(rawTicket)
  }

  public async getTicketContext(ticketId: string): Promise<DashboardTicketContext> {
    const path = controlApiPath(`/tickets/${encodeURIComponent(ticketId)}/context`)
    const res = await this.request('GET', path)
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `getTicketContext failed (${res.status}): ${String(data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }

    const rawThreads = Array.isArray(data.threads)
      ? data.threads
      : Array.isArray(data.comments)
        ? data.comments
        : []
    const rawMemories = Array.isArray(data.memories) ? data.memories : []
    const rawTicket = (
      data.ticket && typeof data.ticket === 'object' ? data.ticket : {}
    ) as Record<string, unknown>

    return {
      ticket: this.normalizeControlTicket(rawTicket),
      latest_handoff: data.latest_handoff ? HandoffPacketSchema.parse(data.latest_handoff) : null,
      threads: rawThreads as TicketThreadEntry[],
      memories: rawMemories.map((m) => DurableMemorySchema.parse(m)),
    }
  }

  public async submitHandoff(
    ticketId: string,
    packetInput: Omit<HandoffPacket, 'handoff_id' | 'ticket_id' | 'created_at'> & {
      handoff_id?: string
      created_at?: string
      fencing_token?: number
      lease_id?: string
    },
    opts?: { fencing_token?: number; lease_id?: string },
  ): Promise<SubmitHandoffResult> {
    const { fencing_token: inlineToken, lease_id: inlineLeaseId, ...cleanPacketInput } = packetInput
    const fencingToken = opts?.fencing_token ?? inlineToken
    const leaseId = opts?.lease_id ?? inlineLeaseId
    const packet = HandoffPacketSchema.parse({
      ...cleanPacketInput,
      handoff_id: cleanPacketInput.handoff_id ?? `ho-${randomUUID().slice(0, 8)}`,
      ticket_id: ticketId,
      created_at: cleanPacketInput.created_at ?? new Date().toISOString(),
    })

    this.assertNoPlaintextSecrets(packet, 'HandoffPacket')

    const wireBody = {
      ...packet,
      ...(fencingToken !== undefined ? { fencing_token: fencingToken } : {}),
      ...(leaseId ? { lease_id: leaseId } : {}),
    }

    const path = controlApiPath(`/tickets/${encodeURIComponent(ticketId)}/handoffs`)
    const res = await this.request('POST', path, wireBody)
    const data = await this.readJsonSafe(res)

    if (res.status === 409) {
      const isStaleFencing =
        data.code === 'STALE_FENCING_TOKEN' ||
        /fencing/i.test(String(data.code ?? '')) ||
        /fencing/i.test(String(data.error ?? ''))
      return {
        ok: false,
        code: isStaleFencing ? 'STALE_FENCING_TOKEN' : 'THREAD_SEQ_CONFLICT',
        current_thread_seq:
          typeof data.current_thread_seq === 'number' ? data.current_thread_seq : undefined,
        expected_next_seq:
          typeof data.expected_next_seq === 'number' ? data.expected_next_seq : undefined,
        current_fencing_token:
          typeof data.current_fencing_token === 'number' ? data.current_fencing_token : undefined,
        error: String(data.error ?? (isStaleFencing ? 'stale_fencing_token' : 'thread_seq_conflict')),
      }
    }
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `submitHandoff failed (${res.status}): ${String(data.detail ?? data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }

    const rawHandoff = data.handoff && typeof data.handoff === 'object' ? data.handoff : data
    const saved = HandoffPacketSchema.parse(rawHandoff)
    return {
      ok: true,
      handoff: saved,
      thread_seq: saved.thread_seq,
    }
  }

  public async addDurableMemory(input: CreateDurableMemoryInput): Promise<DurableMemory> {
    if (input.independent_verified === false) {
      throw new Error(
        'MEMORY_POLLUTION_REJECTED: unverified model speculation cannot be written to durable memory',
      )
    }
    const { independent_verified: _ignored, ...rest } = input
    const validated = CreateDurableMemoryInputSchema.parse(rest)
    this.assertNoPlaintextSecrets(validated, 'DurableMemory')

    const path = controlApiPath('/memories')
    const res = await this.request('POST', path, validated)
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `addDurableMemory failed (${res.status}): ${String(data.detail ?? data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }
    const rawMem = data.memory && typeof data.memory === 'object' ? data.memory : data
    return DurableMemorySchema.parse(rawMem)
  }

  public async pushLoopLogsBatch(logs: LoopLogEntry[]): Promise<LoopLogsBatchResult> {
    const validated = LoopLogBatchSchema.parse({ logs })
    const path = controlApiPath('/loop-logs/batch')
    const res = await this.request('POST', path, validated)
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `pushLoopLogsBatch failed (${res.status}): ${String(data.detail ?? data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }
    return {
      accepted: Array.isArray(data.accepted) ? data.accepted.map(String) : [],
      duplicates: Array.isArray(data.duplicates) ? data.duplicates.map(String) : [],
    }
  }

  public async upsertRun(payload: UpsertControlRunPayload): Promise<UpsertControlRunResult> {
    this.assertNoPlaintextSecrets(payload, 'ControlRunUpsert')
    const path = controlApiPath('/runs')
    const res = await this.request('POST', path, payload)
    const data = await this.readJsonSafe(res)

    if (res.status === 409) {
      return {
        ok: false,
        conflict: true,
        error: String(data.error ?? 'stale_revision'),
        current_revision:
          typeof data.current_revision === 'number' ? data.current_revision : undefined,
      }
    }

    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `upsertRun failed (${res.status}): ${String(data.detail ?? data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }

    return {
      ok: true,
      conflict: false,
      run_id: String(data.run_id ?? payload.run_id),
      revision: typeof data.revision === 'number' ? data.revision : payload.revision,
      data,
    }
  }

  public async reportRunnerSkillsHeartbeat(
    payload: RunnerSkillsHeartbeatPayload,
  ): Promise<RunnerSkillsHeartbeatResult> {
    this.assertNoPlaintextSecrets(payload, 'RunnerSkillsHeartbeat')
    const path = controlApiPath('/runners/skills-heartbeat')
    let res: Response
    try {
      res = await this.request('POST', path, payload)
    } catch (err) {
      if (err instanceof DashboardHttpError && err.code === 'OFFLINE') {
        return {
          ok: false,
          skipped: true,
          reason: err.message,
        }
      }
      throw err
    }

    const data = await this.readJsonSafe(res)
    if (res.status === 404) {
      return {
        ok: false,
        skipped: true,
        status: 404,
        reason: String(data.error ?? 'not_found'),
      }
    }
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `reportRunnerSkillsHeartbeat failed (${res.status}): ${String(data.detail ?? data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }

    return {
      ok: true,
      skipped: false,
      data,
    }
  }

  private normalizeClusterCategory(raw: Record<string, unknown>): ClusterCategoryConfig {
    const rawMode = String(raw.execution_mode ?? '').trim()
    const executionMode: ClusterExecutionMode =
      rawMode === 'research_analysis' ||
      rawMode === 'scoped_repair' ||
      rawMode === 'read_only_diagnose'
        ? rawMode
        : 'scoped_repair'

    const toBool = (v: unknown, fallback: boolean): boolean => {
      if (typeof v === 'boolean') return v
      if (typeof v === 'number') return v !== 0
      if (typeof v === 'string') {
        const lower = v.trim().toLowerCase()
        if (lower === '1' || lower === 'true') return true
        if (lower === '0' || lower === 'false') return false
      }
      return fallback
    }

    const categoryKey = String(raw.category_key ?? raw.category_id ?? raw.id ?? raw.key ?? '')
    const rawPreferredModel =
      raw.preferred_model_profile_id !== undefined
        ? raw.preferred_model_profile_id
        : raw.preferred_model_profile

    return {
      category_id: String(raw.category_id ?? categoryKey),
      ...(categoryKey ? { category_key: categoryKey } : {}),
      ...(typeof raw.label === 'string' ? { label: raw.label } : {}),
      ...(typeof raw.emoji === 'string' ? { emoji: raw.emoji } : {}),
      ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
      ...(Array.isArray(raw.ticket_types) ? { ticket_types: raw.ticket_types.map(String) } : {}),
      skill_id: String(raw.skill_id ?? ''),
      skill_prompt: String(raw.skill_prompt ?? ''),
      execution_mode: executionMode,
      auto_close_on_pass: toBool(raw.auto_close_on_pass, executionMode === 'scoped_repair'),
      require_human_review: toBool(raw.require_human_review, executionMode !== 'scoped_repair'),
      ...(Array.isArray(raw.preferred_roles)
        ? { preferred_roles: raw.preferred_roles.map(String) }
        : {}),
      ...(rawPreferredModel !== undefined
        ? {
            preferred_model_profile_id: rawPreferredModel ? String(rawPreferredModel) : null,
            preferred_model_profile: rawPreferredModel ? String(rawPreferredModel) : null,
          }
        : {}),
      ...(raw.preferred_agent_id !== undefined
        ? { preferred_agent_id: raw.preferred_agent_id ? String(raw.preferred_agent_id) : null }
        : {}),
      ...(raw.enabled !== undefined ? { enabled: toBool(raw.enabled, true) } : {}),
      ...(typeof raw.priority === 'number' && Number.isFinite(raw.priority)
        ? { priority: raw.priority }
        : {}),
      ...(typeof raw.updated_at === 'string' ? { updated_at: raw.updated_at } : {}),
    }
  }

  private normalizeClusterSelectedAgent(
    raw: Record<string, unknown>,
  ): ClusterSelectedAgent | null {
    const agentId =
      (typeof raw.agent_id === 'string' && raw.agent_id.trim()) ||
      (typeof raw.selected_agent_id === 'string' && raw.selected_agent_id.trim()) ||
      ''
    const modelProfileId =
      (typeof raw.model_profile_id === 'string' && raw.model_profile_id.trim()) ||
      (typeof raw.selected_model_profile === 'string' && raw.selected_model_profile.trim()) ||
      null
    if (!agentId && !modelProfileId) return null
    const runnerId = raw.runner_id !== undefined ? raw.runner_id : raw.selected_runner_id
    return {
      agent_id: agentId,
      ...(runnerId !== undefined ? { runner_id: runnerId ? String(runnerId) : null } : {}),
      ...(modelProfileId !== null ? { model_profile_id: modelProfileId } : {}),
      ...(raw.model_family !== undefined
        ? { model_family: raw.model_family ? String(raw.model_family) : null }
        : {}),
      ...(Array.isArray(raw.roles) ? { roles: raw.roles.map(String) } : {}),
      ...(typeof raw.status === 'string' ? { status: raw.status } : {}),
      ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
    }
  }

  public async listClusterCategories(): Promise<ClusterCategoryConfig[]> {
    const path = controlApiPath('/cluster/categories')
    const res = await this.request('GET', path)
    if (res.status === 404 || res.status === 501) {
      return []
    }
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `listClusterCategories failed (${res.status}): ${String(data.detail ?? data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }

    const rawCategories = Array.isArray(data)
      ? data
      : Array.isArray(data.categories)
        ? data.categories
        : Array.isArray(data.items)
          ? data.items
          : []
    return rawCategories
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => this.normalizeClusterCategory(c))
  }

  public async dispatchClusterTicket(
    input: DispatchClusterTicketInput,
  ): Promise<ClusterDispatchResult | null> {
    const path = controlApiPath('/cluster/dispatch')
    const res = await this.request('POST', path, input)
    if (res.status === 404 || res.status === 501) {
      return null
    }
    const data = await this.readJsonSafe(res)
    if (!res.ok) {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `dispatchClusterTicket failed (${res.status}): ${String(data.detail ?? data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }

    const dispatchObj =
      data.dispatch && typeof data.dispatch === 'object' && !Array.isArray(data.dispatch)
        ? (data.dispatch as Record<string, unknown>)
        : data
    const rawCategory =
      data.category && typeof data.category === 'object' && !Array.isArray(data.category)
        ? (data.category as Record<string, unknown>)
        : dispatchObj.category &&
            typeof dispatchObj.category === 'object' &&
            !Array.isArray(dispatchObj.category)
          ? (dispatchObj.category as Record<string, unknown>)
          : null
    const rawAgent =
      data.selected_agent &&
      typeof data.selected_agent === 'object' &&
      !Array.isArray(data.selected_agent)
        ? (data.selected_agent as Record<string, unknown>)
        : dispatchObj.selected_agent &&
            typeof dispatchObj.selected_agent === 'object' &&
            !Array.isArray(dispatchObj.selected_agent)
          ? (dispatchObj.selected_agent as Record<string, unknown>)
          : data.agent && typeof data.agent === 'object' && !Array.isArray(data.agent)
            ? (data.agent as Record<string, unknown>)
            : null

    const dispatchId = String(dispatchObj.dispatch_id ?? data.dispatch_id ?? '').trim()
    const category = rawCategory ? this.normalizeClusterCategory(rawCategory) : null
    const flatSelectedAgent =
      dispatchObj.selected_agent_id ||
      dispatchObj.selected_model_profile ||
      data.selected_agent_id ||
      data.selected_model_profile
        ? this.normalizeClusterSelectedAgent({
            selected_agent_id: dispatchObj.selected_agent_id ?? data.selected_agent_id,
            selected_runner_id: dispatchObj.selected_runner_id ?? data.selected_runner_id,
            selected_model_profile:
              dispatchObj.selected_model_profile ?? data.selected_model_profile,
          })
        : null
    const selectedAgent = rawAgent
      ? this.normalizeClusterSelectedAgent(rawAgent)
      : flatSelectedAgent

    const dispatchedVal =
      typeof data.dispatched === 'boolean'
        ? data.dispatched
        : typeof dispatchObj.dispatched === 'boolean'
          ? dispatchObj.dispatched
          : undefined
    const reusedVal =
      typeof data.reused === 'boolean'
        ? data.reused
        : typeof dispatchObj.reused === 'boolean'
          ? dispatchObj.reused
          : undefined
    const reasonVal =
      typeof (dispatchObj.reason ?? data.reason) === 'string'
        ? String(dispatchObj.reason ?? data.reason)
        : undefined

    if (!dispatchId && !category && !selectedAgent && dispatchedVal !== false && !reasonVal) {
      return null
    }

    return {
      dispatch_id: dispatchId,
      ticket_id: String(dispatchObj.ticket_id ?? data.ticket_id ?? input.ticket_id),
      ...(dispatchedVal !== undefined ? { dispatched: dispatchedVal } : {}),
      ...(reusedVal !== undefined ? { reused: reusedVal } : {}),
      ...(typeof (dispatchObj.env ?? data.env ?? input.env) === 'string'
        ? { env: String(dispatchObj.env ?? data.env ?? input.env) }
        : {}),
      ...(typeof (dispatchObj.status ?? data.status) === 'string'
        ? { status: String(dispatchObj.status ?? data.status) }
        : {}),
      category,
      selected_agent: selectedAgent,
      ...(reasonVal !== undefined ? { reason: reasonVal } : {}),
      ...(typeof (dispatchObj.dispatched_at ?? dispatchObj.created_at ?? data.dispatched_at) === 'string'
        ? {
            dispatched_at: String(
              dispatchObj.dispatched_at ?? dispatchObj.created_at ?? data.dispatched_at,
            ),
          }
        : {}),
    }
  }

  public async completeClusterDispatch(
    dispatchId: string,
    input: CompleteClusterDispatchInput,
  ): Promise<void> {
    const path = controlApiPath(`/cluster/dispatches/${encodeURIComponent(dispatchId)}`)
    const res = await this.request('PATCH', path, input)
    if (res.status === 404 || res.status === 501) {
      return
    }
    if (!res.ok) {
      const data = await this.readJsonSafe(res)
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `completeClusterDispatch failed (${res.status}): ${String(data.detail ?? data.error ?? res.statusText)}`,
        res.status,
        path,
      )
    }
  }

  /**
   * Best-effort Read-Before-Act query against the Console Opportunity Wiki KB.
   * Calls POST /v1/control/opportunities/kb/wiki/query with a tight timeout (default 3000ms)
   * and returns an empty array on any network/timeout/non-200 error (silent fallback).
   */
  public async queryOpportunityWiki(params: {
    query: string
    limit?: number
    timeoutMs?: number
  }): Promise<OpportunityWikiQueryPage[]> {
    const cleanQuery = params.query.trim()
    if (!cleanQuery) return []
    const limit = Math.min(Math.max(1, params.limit ?? 4), 10)
    const timeoutMs = Math.max(50, params.timeoutMs ?? 3000)
    const path = controlApiPath('/opportunities/kb/wiki/query')
    const url = `${this.baseUrl}${path}`
    try {
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ query: cleanQuery, limit }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) return []
      const data = await this.readJsonSafe(res)
      const rawPages = Array.isArray(data.matched_pages)
        ? data.matched_pages
        : Array.isArray(data.pages)
          ? data.pages
          : Array.isArray(data.hits)
            ? data.hits
            : []
      return rawPages
        .filter((p): p is Record<string, unknown> => Boolean(p) && typeof p === 'object')
        .map((p) => ({
          slug: String(p.slug ?? ''),
          page_type: typeof p.page_type === 'string' ? p.page_type : undefined,
          title: String(p.title ?? p.slug ?? ''),
          summary: typeof p.summary === 'string' ? p.summary : undefined,
          domain: typeof p.domain === 'string' ? p.domain : undefined,
          markdown: typeof p.markdown === 'string' ? p.markdown : undefined,
          match_score: typeof p.match_score === 'number' ? p.match_score : undefined,
        }))
        .filter((p) => p.slug || p.title)
    } catch {
      return []
    }
  }

  public async requestJson<T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: unknown,
  ): Promise<T> {
    if (body !== undefined) {
      this.assertNoPlaintextSecrets(body, `${method} ${path}`)
    }
    const res = await this.request(method, path, body)
    let rawText = ''
    try {
      rawText = await res.text()
    } catch {
      rawText = ''
    }
    if (!res.ok) {
      let detail = rawText.slice(0, 240)
      try {
        const parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null
        if (parsed && typeof parsed === 'object') {
          detail = String(parsed.detail ?? parsed.error ?? detail)
        }
      } catch {
        // Non-JSON error response (e.g. HTML 502 gateway page)
      }
      throw new DashboardHttpError(
        res.status === 409 ? 'CONFLICT' : 'HTTP_ERROR',
        `Dashboard ${method} ${path} failed (${res.status}): ${detail || res.statusText}`,
        res.status,
        path,
      )
    }
    if (!rawText || !rawText.trim()) {
      return {} as T
    }
    try {
      return JSON.parse(rawText) as T
    } catch {
      throw new DashboardHttpError(
        'HTTP_ERROR',
        `Dashboard ${method} ${path} returned invalid JSON`,
        res.status,
        path,
      )
    }
  }
}

export type { AgentInstanceStatus, AutonomyLevel, FindingSeverity, TargetEnv, WorkOrder, WorkOrderType }
