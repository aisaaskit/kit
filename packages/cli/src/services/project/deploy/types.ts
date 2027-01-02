import type { ReleaseRecord, TargetEnv } from '@aisaaskit/contracts'

export interface BuildProof {
  schema_version: 2
  worker_bundled: boolean
  cli_version: string
  project_id: string
  env: TargetEnv
  commit_sha: string
  clean_head: boolean
  artifact_root: string
  generated_at: string
  file_count: number
  files: Array<{ path: string; sha256: string; bytes: number }>
  build_proof_digest: string
}

export interface DeployTopologyWorker {
  name: string
  wrangler_config: string
  order: number
  role?: 'primary' | 'secondary'
  depends_on?: string[]
  worker_name?: string | null
}

export interface DeployPlan {
  preview_only: boolean
  blockers: string[]
  dirty_files?: string[]
  blocker_details?: Record<string, Record<string, unknown>>
  hint?: string
  worker_bundled: boolean
  plan_id: string
  project_id: string
  env: TargetEnv
  worker_name: string
  wrangler_config?: string | null
  deploy_topology?: DeployTopologyWorker[]
  commit_sha: string
  clean_head: boolean
  behind_origin_count: number | null
  graph_digest: string
  build_proof_path: string
  build_proof_digest: string
  pending_migrations: string[]
  has_destructive_migrations: boolean
  resources: {
    d1_ids: string[]
    r2_buckets: string[]
    kv_ids: string[]
  }
  requires_approval: boolean
  created_at: string
  expires_at: string
}

export const DEFAULT_WRANGLER_DEPLOY_TIMEOUT_MS = 90_000
export const DEFAULT_WRANGLER_DEPLOY_RETRY_BACKOFF_MS = 1_500

export const DEFAULT_PRODUCTION_DEPLOY_LOCK_TTL_SECONDS = 900

export interface AcquiredDeployCloudLock {
  baseUrl: string
  token: string
  workspaceId?: string
  lockKey: string
  leaseId?: string
  fencingToken: number
  holderRunnerId: string
  allowInsecureHttp?: boolean
}

export interface DeployPlanIssue {
  code: string
  detail: string
}

export interface DeployPlanReadiness {
  env: TargetEnv
  ready: boolean
  plan_id: string | null
  /** Raw `project deploy plan` blockers of the reported plan (empty when ready or no plan). */
  blockers: string[]
  issues: DeployPlanIssue[]
}

export interface RemoteWorkerDeployment {
  id: string
  version_id: string | null
  created_on: string | null
  author: string | null
  source: string | null
  active: boolean
}

export interface AnnotatedRemoteWorkerDeployment extends RemoteWorkerDeployment {
  recorded: boolean
  matched_release_id: string | null
}

export interface DeployProbeResult {
  url: string
  ok: boolean
  status: number
  latency_ms: number
  attempts: number
}

export interface DeployAssetCheckResult {
  kind: 'script' | 'stylesheet' | 'icon'
  path: string
  url: string
  ok: boolean
  status: number
  attempts: number
}

export interface DeployAssetProbeSummary {
  total_discovered: number
  checked: number
  passed: number
  failed: number
  capped: boolean
}

export const DEPLOY_ASSET_PROBE_CONCURRENCY = 4
export const DEPLOY_ASSET_PROBE_MAX_ASSETS = 24

export interface StaleStaticAssetEntry {
  path: string
  reason: 'hash_mismatch' | 'missing_in_dist'
  source_path: string
  dist_path: string
  source_sha256: string
  dist_sha256: string | null
}

export interface StaticAssetsSyncReport {
  checked: boolean
  public_dir: string | null
  assets_dir: string | null
  checked_files: number
  stale_assets: StaleStaticAssetEntry[]
}

export interface GraphRefreshResult {
  refreshed: boolean
  reason: 'missing' | 'source_newer' | 'digest_changed' | 'up_to_date'
  graph_path: string
  previous_digest: string | null
  current_digest: string
  newest_source_file?: string
}

export const SHIP_OPERATION_ID_RE = /^ship-(?:local|sandbox|production)-[a-f0-9]{12}$/

/**
 * Push outcome of one business operation:
 * - pending: not submitted yet
 * - submitting: upload started, no receipt persisted yet (crash window)
 * - applied: provider receipt (or read-back) confirms the release
 * - not_applied: failed before/without reaching the provider, safe to submit again
 * - partial: primary worker applied, secondary worker(s) failed/unconfirmed (--all-workers)
 * - unknown: outcome could not be determined; must be read back before any re-submit
 */
export type ShipPushState = 'pending' | 'submitting' | 'applied' | 'not_applied' | 'partial' | 'unknown'
export type ShipStepName = 'graph_push' | 'plan' | 'push' | 'smoke' | 'walkthrough' | 'register'

export interface WorkerDeployStatus {
  name?: string
  role: 'primary' | 'secondary'
  wrangler_config: string
  worker_name: string | null
  status: 'deployed' | 'failed' | 'pending' | 'unknown'
  version_id: string | null
  deployed_url: string | null
  error_code?: string | null
  error_reason?: string | null
}

export interface ShipOperationInput {
  project_id: string | null
  env: TargetEnv
  commit_sha: string
  clean_head: boolean
  graph_digest: string | null
  local_inputs_digest: string
  config: string | null
  all_workers: boolean
}

export interface ShipStepSavedState {
  status: 'passed'
  request_id?: string
  run_id?: string
  summary?: Record<string, unknown>
}

/** Persisted (redacted) ship state. Never contains approval tokens, Console tokens, or raw flags. */
export interface ShipOperationState {
  schema_version: 1
  operation_id: string
  status: 'in_progress' | 'completed' | 'blocked_unknown'
  attempt: number
  env: TargetEnv
  input: ShipOperationInput
  input_digest: string
  plan_id: string | null
  plan_build_proof_digest: string | null
  provider_message: string
  last_failed_step: ShipStepName | null
  steps: {
    graph_push?: ShipStepSavedState
    plan?: ShipStepSavedState
    push?: ShipStepSavedState
    smoke?: ShipStepSavedState
    walkthrough?: ShipStepSavedState
    register?: ShipStepSavedState
  }
  push: {
    state: ShipPushState
    release: ReleaseRecord | null
    deployed_url: string | null
    verified: boolean
    retried_without_api_token: boolean
    error_code: string | null
    read_back: ShipReadBack | null
    verification: Record<string, unknown> | null
    primary_deployed?: boolean
    workers?: WorkerDeployStatus[]
  }
  created_at: string
  updated_at: string
}

export type ShipStateReadResult =
  | { kind: 'missing' }
  | { kind: 'ok'; state: ShipOperationState }
  | { kind: 'corrupt'; reason: string }

export interface ShipLockHolder {
  pid: number
  host: string
  started_at: string
  token?: string
}

export const DEFAULT_SHIP_CORRUPT_LOCK_TTL_MS = 10_000
export const MAX_SHIP_LOCK_ATTEMPTS = 5

export type ShipReadBack =
  | { status: 'found'; version_id: string | null; created_on: string | null }
  | { status: 'not_found' }
  | { status: 'unavailable'; reason: string }

export type MultiWorkerReadBack =
  | {
      kind: 'all_found'
      primary: Extract<ShipReadBack, { status: 'found' }>
      workers: WorkerDeployStatus[]
    }
  | {
      kind: 'all_not_found'
      primary: ShipReadBack
      workers: WorkerDeployStatus[]
    }
  | {
      kind: 'partial'
      primary: Extract<ShipReadBack, { status: 'found' }>
      workers: WorkerDeployStatus[]
    }
  | {
      kind: 'unknown'
      primary: ShipReadBack
      workers: WorkerDeployStatus[]
      reason: string
    }

export interface ShipStepRecord {
  step: ShipStepName
  command: string
  status: 'passed' | 'failed' | 'skipped' | 'dry_run'
  duration_ms: number
  ok: boolean
  exit_code: number
  retryable?: boolean
  request_id?: string
  run_id?: string
  reused?: boolean
  verdict?: string
  error_code?: string
  error_reason?: string
  reason?: string
  summary?: Record<string, unknown>
}

export interface ShipNextAction {
  command_id: string
  argv: string[]
  reason: string
}
