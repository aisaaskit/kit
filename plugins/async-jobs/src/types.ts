import type { D1DatabaseLike, SqlDatabaseAdapter, SqlDialect } from '@aisaaskit/kit/adapters'

export type AsyncJobsSqlBackend = SqlDatabaseAdapter | D1DatabaseLike

export type AsyncJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'canceled'

export interface AsyncJobRecord<TResult = unknown, TPreview = Record<string, unknown>> {
  jobId: string
  jobType: string
  accountId: string | null
  idempotencyKey: string | null
  payloadHash: string | null
  status: AsyncJobStatus
  progress: number
  progressMessage: string | null
  preview: TPreview
  input: Record<string, unknown>
  result: TResult | null
  error: string | null
  attempts: number
  maxAttempts: number
  timeoutMs: number
  leaseExpiresAtMs: number | null
  creditOperationId: string | null
  creditsReserved: number
  creditsSettled: number | null
  creditsRefunded: boolean
  metadata: Record<string, unknown>
  createdAtMs: number
  startedAtMs: number | null
  completedAtMs: number | null
  updatedAtMs: number
}

export interface EnqueueAsyncJobInput {
  jobId?: string
  jobType: string
  accountId?: string | null
  idempotencyKey?: string | null
  input?: Record<string, unknown>
  maxAttempts?: number
  timeoutMs?: number
  metadata?: Record<string, unknown>
  nowMs?: number
}

export interface EnqueueAsyncJobResult<TResult = unknown> {
  job: AsyncJobRecord<TResult>
  alreadyExists: boolean
}

export interface ReclaimTimedOutResult {
  requeued: AsyncJobRecord[]
  failed: AsyncJobRecord[]
}

export interface ListAsyncJobsOptions {
  accountId?: string
  status?: AsyncJobStatus
  jobType?: string
  limit?: number
}

export interface SqlResumableJobStoreOptions {
  tablePrefix?: string
  dialect?: SqlDialect
  defaultTimeoutMs?: number
  defaultMaxAttempts?: number
}

export interface AsyncJobAttemptFence {
  /** Guard mutation to only succeed when `attempts = expectedAttempts`. */
  expectedAttempts?: number
  /** Guard mutation to only succeed when `credit_operation_id = expectedCreditOperationId`. */
  expectedCreditOperationId?: string | null
}

export interface AsyncJobStore {
  init(): Promise<void>
  enqueueJob<TResult = unknown>(input: EnqueueAsyncJobInput): Promise<EnqueueAsyncJobResult<TResult>>
  getJob<TResult = unknown>(jobId: string): Promise<AsyncJobRecord<TResult> | null>
  getJobByIdempotencyKey<TResult = unknown>(
    idempotencyKey: string,
  ): Promise<AsyncJobRecord<TResult> | null>
  startJob(
    jobId: string,
    options?: {
      timeoutMs?: number
      creditOperationId?: string | null
      creditsReserved?: number
      nowMs?: number
    },
  ): Promise<AsyncJobRecord>
  reportProgress(
    jobId: string,
    progress: number,
    options?: AsyncJobAttemptFence & {
      message?: string | null
      previewPatch?: Record<string, unknown>
      extendLeaseMs?: number
      nowMs?: number
    },
  ): Promise<AsyncJobRecord>
  completeJob<TResult = unknown>(
    jobId: string,
    options: AsyncJobAttemptFence & {
      result: TResult
      creditsSettled?: number | null
      nowMs?: number
    },
  ): Promise<AsyncJobRecord<TResult>>
  failJob(
    jobId: string,
    options: AsyncJobAttemptFence & {
      error: string
      creditsRefunded?: boolean
      requeueIfRetriesLeft?: boolean
      nowMs?: number
    },
  ): Promise<AsyncJobRecord>
  cancelJob(
    jobId: string,
    options?: {
      reason?: string
      creditsRefunded?: boolean
      nowMs?: number
    },
  ): Promise<AsyncJobRecord>
  markCreditsRefunded(
    jobId: string,
    nowMs?: number,
    fence?: AsyncJobAttemptFence,
  ): Promise<void>
  reclaimTimedOutJobs(nowMs?: number): Promise<ReclaimTimedOutResult>
  listJobs(options?: ListAsyncJobsOptions): Promise<AsyncJobRecord[]>
}

export interface AsyncJobCreditsAdapter {
  reserve(input: {
    operationId: string
    accountId: string
    feature: string
    amount: number
    ttlMs?: number
  }): Promise<unknown>
  commit(
    operationId: string,
    options?: {
      actualAmount?: number
      modelId?: string | null
      costUsd?: number | null
      metadata?: Record<string, unknown>
    },
  ): Promise<unknown>
  release(operationId: string, reason?: string): Promise<unknown>
}

export interface JobCompletionEmailPayload<TResult = unknown> {
  job: AsyncJobRecord<TResult>
  accountId: string
  result: TResult
}

export interface JobExecutionContext {
  jobId: string
  signal: AbortSignal
  updateProgress: (
    progress: number,
    message?: string,
    previewPatch?: Record<string, unknown>,
  ) => Promise<void>
  isCanceled: () => Promise<boolean>
}

export interface RunJobWithCreditsInput<TResult = unknown> {
  jobId?: string
  jobType: string
  accountId: string
  feature?: string
  /** Credits to atomically pre-authorize before starting the job. */
  creditsCost: number
  idempotencyKey?: string
  input?: Record<string, unknown>
  timeoutMs?: number
  maxAttempts?: number
  reservationTtlMs?: number
  metadata?: Record<string, unknown>
  modelId?: string | null
  costUsd?: number | null
  /** Optional override to extract actual credits to settle (`0 <= actual <= creditsCost`) from result. */
  resolveActualCredits?: (result: TResult) => number | undefined
  /** Rethrow handler execution errors after refunding credits (default: `false`). */
  rethrowOnFailure?: boolean
  /** Main async job handler. */
  run: (ctx: JobExecutionContext) => Promise<TResult>
}

export interface RunJobWithCreditsResult<TResult = unknown> {
  job: AsyncJobRecord<TResult>
  replayed: boolean
  creditsCommitted: boolean
  creditsRefunded: boolean
  emailNotified: boolean
  leaseLost?: boolean
  error?: string
  /** Populated when job completion CAS succeeded in SQL but `credits.commit()` still failed after retry (reservation lock intentionally preserved for reconciliation). */
  commitError?: string
}

export interface JobRunnerWithCreditsOptions {
  store: AsyncJobStore
  credits: AsyncJobCreditsAdapter
  defaultTimeoutMs?: number
  defaultMaxAttempts?: number
  /** Best-effort hook fired after job completion + credit commit (e.g. send transactional completion email). */
  onCompleteEmail?: (payload: JobCompletionEmailPayload) => Promise<void> | void
  onEmailError?: (err: unknown, job: AsyncJobRecord) => void
  now?: () => number
}

export interface JobSseStreamOptions {
  /** Poll interval in ms (default: 500). */
  pollIntervalMs?: number
  /** Heartbeat comment interval in ms (default: 15000). */
  heartbeatIntervalMs?: number
  /** Max total stream duration in ms before closing cleanly (default: 300000 / 5 min). */
  maxDurationMs?: number
  /** Optional AbortSignal to close the stream when client disconnects. */
  signal?: AbortSignal
  /** Optional additional response headers (e.g. CORS). */
  headers?: Record<string, string>
}
