import { AisaasError, canonicalJson, sha256Hex } from '@aisaaskit/core'
import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type SqlDatabaseAdapter,
  type SqlDialect,
} from '@aisaaskit/kit/adapters'
import type { ResumableJobState, ResumableJobStore } from '@aisaaskit/kit/jobs'
import type {
  AsyncJobAttemptFence,
  AsyncJobRecord,
  AsyncJobStatus,
  AsyncJobStore,
  AsyncJobsSqlBackend,
  EnqueueAsyncJobInput,
  EnqueueAsyncJobResult,
  ListAsyncJobsOptions,
  ReclaimTimedOutResult,
  SqlResumableJobStoreOptions,
} from './types.js'

const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_MAX_ATTEMPTS = 1

const JOB_LEASE_LOST_BRAND = Symbol.for('@aisaaskit/plugin-async-jobs/JobLeaseLostError')

export interface JobLeaseLostErrorDetails {
  jobId: string
  currentStatus?: AsyncJobStatus
  currentAttempts?: number
  expectedAttempts?: number
  expectedCreditOperationId?: string | null
}

/**
 * Structured error thrown when a fenced job mutation (e.g. `completeJob`) loses its
 * atomic SQL compare-and-swap (`changes === 0`) due to lease reclamation, cancellation,
 * or superseding by a newer attempt.
 */
export class JobLeaseLostError extends Error {
  readonly [JOB_LEASE_LOST_BRAND] = true as const
  readonly code = 'JOB_LEASE_LOST' as const
  readonly status = 409 as const
  readonly retryable = false as const
  readonly jobId: string
  readonly currentStatus?: AsyncJobStatus
  readonly currentAttempts?: number
  readonly expectedAttempts?: number
  readonly expectedCreditOperationId?: string | null
  readonly details: JobLeaseLostErrorDetails

  constructor(message: string, details: JobLeaseLostErrorDetails) {
    super(message)
    this.name = 'JobLeaseLostError'
    this.jobId = details.jobId
    this.currentStatus = details.currentStatus
    this.currentAttempts = details.currentAttempts
    this.expectedAttempts = details.expectedAttempts
    this.expectedCreditOperationId = details.expectedCreditOperationId
    this.details = details
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      status: this.status,
      details: this.details,
    }
  }
}

export function isJobLeaseLostError(err: unknown): err is JobLeaseLostError {
  return (
    err instanceof JobLeaseLostError ||
    (typeof err === 'object' &&
      err !== null &&
      ((err as Record<symbol, unknown>)[JOB_LEASE_LOST_BRAND] === true ||
        (err as { code?: unknown }).code === 'JOB_LEASE_LOST'))
  )
}

function validateTablePrefix(tablePrefix: string): string {
  if (tablePrefix === '') return ''
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tablePrefix)) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid SQL tablePrefix "${tablePrefix}": must match /^[a-zA-Z_][a-zA-Z0-9_]*$/`,
    )
  }
  return tablePrefix
}

function isSqlDatabaseAdapter(backend: AsyncJobsSqlBackend): backend is SqlDatabaseAdapter {
  return (
    typeof (backend as SqlDatabaseAdapter).query === 'function' &&
    typeof (backend as SqlDatabaseAdapter).first === 'function' &&
    typeof (backend as SqlDatabaseAdapter).run === 'function'
  )
}

function resolveSqlAdapter(backend: AsyncJobsSqlBackend): SqlDatabaseAdapter {
  return isSqlDatabaseAdapter(backend)
    ? backend
    : createCloudflareD1Adapter(backend as D1DatabaseLike)
}

function clampProgress(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value * 100) / 100))
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw || !raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // ignore malformed json
  }
  return {}
}

function parseJsonValue<T>(raw: string | null | undefined): T | null {
  if (raw === null || raw === undefined || !raw.trim()) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

export function buildAsyncJobsSchemaStatements(
  tablePrefix = 'aisaas_',
  dialect: SqlDialect = 'sqlite',
): readonly string[] {
  const prefix = validateTablePrefix(tablePrefix)
  const pkType = dialect === 'mysql' ? 'VARCHAR(191)' : 'TEXT'
  const keyType = dialect === 'mysql' ? 'VARCHAR(191)' : 'TEXT'
  const shortType = dialect === 'mysql' ? 'VARCHAR(64)' : 'TEXT'

  const inlineMysqlIndexes =
    dialect === 'mysql'
      ? `,
  INDEX idx_${prefix}async_jobs_status_lease (status, lease_expires_at_ms),
  INDEX idx_${prefix}async_jobs_account (account_id, created_at_ms)`
      : ''

  const jobsTable = `CREATE TABLE IF NOT EXISTS ${prefix}async_jobs (
  job_id ${pkType} PRIMARY KEY,
  job_type ${shortType} NOT NULL,
  account_id ${keyType},
  idempotency_key ${keyType} UNIQUE,
  payload_hash TEXT,
  status ${shortType} NOT NULL,
  progress DOUBLE PRECISION NOT NULL DEFAULT 0,
  progress_message TEXT,
  preview_json TEXT NOT NULL,
  input_json TEXT NOT NULL,
  result_json TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 1,
  timeout_ms INTEGER NOT NULL DEFAULT 60000,
  lease_expires_at_ms BIGINT,
  credit_operation_id ${keyType},
  credits_reserved INTEGER NOT NULL DEFAULT 0,
  credits_settled INTEGER,
  credits_refunded INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  started_at_ms BIGINT,
  completed_at_ms BIGINT,
  updated_at_ms BIGINT NOT NULL${inlineMysqlIndexes}
)`

  if (dialect === 'mysql') {
    return [jobsTable]
  }

  return [
    jobsTable,
    `CREATE INDEX IF NOT EXISTS idx_${prefix}async_jobs_status_lease ON ${prefix}async_jobs (status, lease_expires_at_ms)`,
    `CREATE INDEX IF NOT EXISTS idx_${prefix}async_jobs_account ON ${prefix}async_jobs (account_id, created_at_ms DESC)`,
  ]
}

export const ASYNC_JOBS_SCHEMA_SQL: string = buildAsyncJobsSchemaStatements('aisaas_')
  .map((stmt) => `${stmt};`)
  .join('\n\n')

interface SqlAsyncJobRow {
  job_id: string
  job_type: string
  account_id: string | null
  idempotency_key: string | null
  payload_hash: string | null
  status: AsyncJobStatus
  progress: number | string
  progress_message: string | null
  preview_json: string | null
  input_json: string | null
  result_json: string | null
  error_message: string | null
  attempts: number | string
  max_attempts: number | string
  timeout_ms: number | string
  lease_expires_at_ms: number | string | null
  credit_operation_id: string | null
  credits_reserved: number | string
  credits_settled: number | string | null
  credits_refunded: number | string
  metadata_json: string | null
  created_at_ms: number | string
  started_at_ms: number | string | null
  completed_at_ms: number | string | null
  updated_at_ms: number | string
}

function hydrateJob<TResult = unknown>(row: SqlAsyncJobRow): AsyncJobRecord<TResult> {
  return {
    jobId: row.job_id,
    jobType: row.job_type,
    accountId: row.account_id ?? null,
    idempotencyKey: row.idempotency_key ?? null,
    payloadHash: row.payload_hash ?? null,
    status: row.status,
    progress: Number(row.progress ?? 0),
    progressMessage: row.progress_message ?? null,
    preview: parseJsonObject(row.preview_json),
    input: parseJsonObject(row.input_json),
    result: parseJsonValue<TResult>(row.result_json),
    error: row.error_message ?? null,
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 1),
    timeoutMs: Number(row.timeout_ms ?? DEFAULT_TIMEOUT_MS),
    leaseExpiresAtMs:
      row.lease_expires_at_ms === null || row.lease_expires_at_ms === undefined
        ? null
        : Number(row.lease_expires_at_ms),
    creditOperationId: row.credit_operation_id ?? null,
    creditsReserved: Number(row.credits_reserved ?? 0),
    creditsSettled:
      row.credits_settled === null || row.credits_settled === undefined
        ? null
        : Number(row.credits_settled),
    creditsRefunded: Number(row.credits_refunded ?? 0) === 1,
    metadata: parseJsonObject(row.metadata_json),
    createdAtMs: Number(row.created_at_ms),
    startedAtMs:
      row.started_at_ms === null || row.started_at_ms === undefined
        ? null
        : Number(row.started_at_ms),
    completedAtMs:
      row.completed_at_ms === null || row.completed_at_ms === undefined
        ? null
        : Number(row.completed_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  }
}

const SELECT_COLUMNS = `job_id, job_type, account_id, idempotency_key, payload_hash, status,
  progress, progress_message, preview_json, input_json, result_json, error_message,
  attempts, max_attempts, timeout_ms, lease_expires_at_ms,
  credit_operation_id, credits_reserved, credits_settled, credits_refunded,
  metadata_json, created_at_ms, started_at_ms, completed_at_ms, updated_at_ms`

/**
 * Durable SQL-backed resumable async job state machine for Cloudflare D1, SQLite,
 * PostgreSQL, and MySQL.
 *
 * State transitions: `queued` -> `running` -> `completed` | `failed` | `canceled`,
 * with idempotent `idempotencyKey` deduplication, retry counters, and lease-based
 * timeout reclamation.
 */
export class SqlResumableJobStore implements AsyncJobStore {
  private readonly sql: SqlDatabaseAdapter
  private readonly prefix: string
  private readonly dialect: SqlDialect
  private readonly defaultTimeoutMs: number
  private readonly defaultMaxAttempts: number

  constructor(backend: AsyncJobsSqlBackend, options: SqlResumableJobStoreOptions = {}) {
    this.sql = resolveSqlAdapter(backend)
    this.prefix = validateTablePrefix(options.tablePrefix ?? 'aisaas_')
    this.dialect = options.dialect ?? this.sql.dialect ?? 'sqlite'
    this.defaultTimeoutMs = Math.max(100, Math.floor(options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS))
    this.defaultMaxAttempts = Math.max(1, Math.floor(options.defaultMaxAttempts ?? DEFAULT_MAX_ATTEMPTS))
  }

  private get table(): string {
    return `${this.prefix}async_jobs`
  }

  private matchesAttemptFence(
    record: AsyncJobRecord,
    fence?: AsyncJobAttemptFence,
  ): boolean {
    if (
      fence?.expectedAttempts !== undefined &&
      record.attempts !== Math.floor(fence.expectedAttempts)
    ) {
      return false
    }
    if (
      fence?.expectedCreditOperationId !== undefined &&
      record.creditOperationId !== fence.expectedCreditOperationId
    ) {
      return false
    }
    return true
  }

  private appendAttemptFence(
    whereSql: string,
    params: unknown[],
    fence?: AsyncJobAttemptFence,
  ): { whereSql: string; params: unknown[] } {
    let sql = whereSql
    const nextParams = [...params]
    if (fence?.expectedAttempts !== undefined) {
      sql += ' AND attempts = ?'
      nextParams.push(Math.floor(fence.expectedAttempts))
    }
    if (fence?.expectedCreditOperationId !== undefined) {
      if (fence.expectedCreditOperationId === null) {
        sql += ' AND credit_operation_id IS NULL'
      } else {
        sql += ' AND credit_operation_id = ?'
        nextParams.push(fence.expectedCreditOperationId)
      }
    }
    return { whereSql: sql, params: nextParams }
  }

  async init(): Promise<void> {
    const stmts = buildAsyncJobsSchemaStatements(this.prefix, this.dialect)
    for (const stmt of stmts) {
      await this.sql.run(stmt)
    }
  }

  async enqueueJob<TResult = unknown>(
    input: EnqueueAsyncJobInput,
  ): Promise<EnqueueAsyncJobResult<TResult>> {
    const jobType = input.jobType.trim()
    if (!jobType) {
      throw new AisaasError('VALIDATION_ERROR', 'jobType must be a non-empty string')
    }
    const nowMs = Math.floor(input.nowMs ?? Date.now())
    const idempotencyKey = input.idempotencyKey?.trim() || null
    const inputObj = input.input ?? {}
    const payloadHash = sha256Hex(
      canonicalJson({ jobType, accountId: input.accountId ?? null, input: inputObj }),
    )

    if (idempotencyKey) {
      const existing = await this.getJobByIdempotencyKey<TResult>(idempotencyKey)
      if (existing) {
        if (existing.payloadHash && existing.payloadHash !== payloadHash) {
          throw new AisaasError(
            'IDEMPOTENCY_CONFLICT',
            `Idempotency key "${idempotencyKey}" already exists with a different payload`,
            { details: { idempotencyKey, existingJobId: existing.jobId } },
          )
        }
        return { job: existing, alreadyExists: true }
      }
    }

    const jobId =
      input.jobId?.trim() || `job_${crypto.randomUUID().replace(/-/g, '')}`
    const maxAttempts = Math.max(
      1,
      Math.floor(input.maxAttempts ?? this.defaultMaxAttempts),
    )
    const timeoutMs = Math.max(
      100,
      Math.floor(input.timeoutMs ?? this.defaultTimeoutMs),
    )

    const insertSql =
      this.dialect === 'mysql'
        ? `INSERT IGNORE INTO ${this.table} (
            job_id, job_type, account_id, idempotency_key, payload_hash, status,
            progress, progress_message, preview_json, input_json, result_json, error_message,
            attempts, max_attempts, timeout_ms, lease_expires_at_ms,
            credit_operation_id, credits_reserved, credits_settled, credits_refunded,
            metadata_json, created_at_ms, started_at_ms, completed_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, 'queued', 0, NULL, '{}', ?, NULL, NULL, 0, ?, ?, NULL, NULL, 0, NULL, 0, ?, ?, NULL, NULL, ?)`
        : `INSERT INTO ${this.table} (
            job_id, job_type, account_id, idempotency_key, payload_hash, status,
            progress, progress_message, preview_json, input_json, result_json, error_message,
            attempts, max_attempts, timeout_ms, lease_expires_at_ms,
            credit_operation_id, credits_reserved, credits_settled, credits_refunded,
            metadata_json, created_at_ms, started_at_ms, completed_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, 'queued', 0, NULL, '{}', ?, NULL, NULL, 0, ?, ?, NULL, NULL, 0, NULL, 0, ?, ?, NULL, NULL, ?)
          ON CONFLICT DO NOTHING`

    const res = await this.sql.run(insertSql, [
      jobId,
      jobType,
      input.accountId?.trim() || null,
      idempotencyKey,
      payloadHash,
      JSON.stringify(inputObj),
      maxAttempts,
      timeoutMs,
      JSON.stringify(input.metadata ?? {}),
      nowMs,
      nowMs,
    ])

    if (res.changes === 0 && idempotencyKey) {
      const raced = await this.getJobByIdempotencyKey<TResult>(idempotencyKey)
      if (raced) {
        if (raced.payloadHash && raced.payloadHash !== payloadHash) {
          throw new AisaasError(
            'IDEMPOTENCY_CONFLICT',
            `Idempotency key "${idempotencyKey}" already exists with a different payload`,
            { details: { idempotencyKey, existingJobId: raced.jobId } },
          )
        }
        return { job: raced, alreadyExists: true }
      }
    }

    const persisted = await this.getJob<TResult>(jobId)
    if (!persisted) {
      throw new AisaasError('INTERNAL_ERROR', `Failed to enqueue async job "${jobId}"`)
    }
    return { job: persisted, alreadyExists: res.changes === 0 }
  }

  async getJob<TResult = unknown>(jobId: string): Promise<AsyncJobRecord<TResult> | null> {
    const row = await this.sql.first<SqlAsyncJobRow>(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table} WHERE job_id = ?`,
      [jobId],
    )
    return row ? hydrateJob<TResult>(row) : null
  }

  async getJobByIdempotencyKey<TResult = unknown>(
    idempotencyKey: string,
  ): Promise<AsyncJobRecord<TResult> | null> {
    const row = await this.sql.first<SqlAsyncJobRow>(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table} WHERE idempotency_key = ?`,
      [idempotencyKey],
    )
    return row ? hydrateJob<TResult>(row) : null
  }

  async startJob(
    jobId: string,
    options: {
      timeoutMs?: number
      creditOperationId?: string | null
      creditsReserved?: number
      nowMs?: number
    } = {},
  ): Promise<AsyncJobRecord> {
    const existing = await this.getJob(jobId)
    if (!existing) {
      throw new AisaasError('NOT_FOUND', `Async job "${jobId}" not found`)
    }
    if (existing.status === 'completed' || existing.status === 'canceled') {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Cannot start async job "${jobId}" from terminal status "${existing.status}"`,
      )
    }

    const nowMs = Math.floor(options.nowMs ?? Date.now())
    const timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? existing.timeoutMs))
    const leaseExpiresAtMs = nowMs + timeoutMs
    const nextAttempts = existing.attempts + 1
    const creditOpId =
      options.creditOperationId !== undefined
        ? options.creditOperationId
        : existing.creditOperationId
    const creditsReserved =
      options.creditsReserved !== undefined ? options.creditsReserved : existing.creditsReserved

    const res = await this.sql.run(
      `UPDATE ${this.table}
       SET status = 'running',
           attempts = ?,
           timeout_ms = ?,
           lease_expires_at_ms = ?,
           credit_operation_id = ?,
           credits_reserved = ?,
           credits_settled = NULL,
           credits_refunded = 0,
           error_message = NULL,
           completed_at_ms = NULL,
           started_at_ms = COALESCE(started_at_ms, ?),
           updated_at_ms = ?
       WHERE job_id = ? AND status IN ('queued', 'failed')`,
      [
        nextAttempts,
        timeoutMs,
        leaseExpiresAtMs,
        creditOpId,
        creditsReserved,
        nowMs,
        nowMs,
        jobId,
      ],
    )
    if (res.changes === 0) {
      throw new AisaasError(
        'IDEMPOTENCY_CONFLICT',
        `Async job "${jobId}" could not transition to running (current status may already be running or terminal)`,
        { details: { reason: 'invalid_state_transition', jobId } },
      )
    }

    const updated = await this.getJob(jobId)
    if (!updated) {
      throw new AisaasError('INTERNAL_ERROR', `Async job "${jobId}" disappeared after start`)
    }
    return updated
  }

  async reportProgress(
    jobId: string,
    progress: number,
    options: AsyncJobAttemptFence & {
      message?: string | null
      previewPatch?: Record<string, unknown>
      extendLeaseMs?: number
      nowMs?: number
    } = {},
  ): Promise<AsyncJobRecord> {
    const existing = await this.getJob(jobId)
    if (!existing) {
      throw new AisaasError('NOT_FOUND', `Async job "${jobId}" not found`)
    }
    if (existing.status !== 'running' || !this.matchesAttemptFence(existing, options)) {
      return existing
    }

    const nowMs = Math.floor(options.nowMs ?? Date.now())
    const nextProgress = clampProgress(progress)
    const nextMessage =
      options.message !== undefined ? options.message : existing.progressMessage
    const nextPreview = options.previewPatch
      ? { ...existing.preview, ...options.previewPatch }
      : existing.preview
    const nextLease =
      options.extendLeaseMs && options.extendLeaseMs > 0
        ? nowMs + Math.floor(options.extendLeaseMs)
        : existing.leaseExpiresAtMs

    const fenced = this.appendAttemptFence(
      `WHERE job_id = ? AND status = 'running'`,
      [nextProgress, nextMessage, JSON.stringify(nextPreview), nextLease, nowMs, jobId],
      options,
    )

    await this.sql.run(
      `UPDATE ${this.table}
       SET progress = ?,
           progress_message = ?,
           preview_json = ?,
           lease_expires_at_ms = ?,
           updated_at_ms = ?
       ${fenced.whereSql}`,
      fenced.params,
    )

    const updated = await this.getJob(jobId)
    return updated ?? existing
  }

  async completeJob<TResult = unknown>(
    jobId: string,
    options: AsyncJobAttemptFence & {
      result: TResult
      creditsSettled?: number | null
      nowMs?: number
    },
  ): Promise<AsyncJobRecord<TResult>> {
    const nowMs = Math.floor(options.nowMs ?? Date.now())
    const fenced = this.appendAttemptFence(
      `WHERE job_id = ? AND status = 'running'`,
      [
        JSON.stringify(options.result ?? null),
        options.creditsSettled ?? null,
        nowMs,
        nowMs,
        jobId,
      ],
      options,
    )
    const res = await this.sql.run(
      `UPDATE ${this.table}
       SET status = 'completed',
           progress = 100,
           result_json = ?,
           error_message = NULL,
           lease_expires_at_ms = NULL,
           credits_settled = COALESCE(?, credits_settled),
           completed_at_ms = ?,
           updated_at_ms = ?
       ${fenced.whereSql}`,
      fenced.params,
    )
    const updated = await this.getJob<TResult>(jobId)
    if (!updated) {
      throw new AisaasError('NOT_FOUND', `Async job "${jobId}" not found`)
    }
    if (res.changes === 0) {
      throw new JobLeaseLostError(
        `Async job "${jobId}" lease was lost before completion (status: ${updated.status}, attempts: ${updated.attempts})`,
        {
          jobId,
          currentStatus: updated.status,
          currentAttempts: updated.attempts,
          expectedAttempts: options.expectedAttempts,
          expectedCreditOperationId: options.expectedCreditOperationId,
        },
      )
    }
    return updated
  }

  async failJob(
    jobId: string,
    options: AsyncJobAttemptFence & {
      error: string
      creditsRefunded?: boolean
      requeueIfRetriesLeft?: boolean
      nowMs?: number
    },
  ): Promise<AsyncJobRecord> {
    const existing = await this.getJob(jobId)
    if (!existing) {
      throw new AisaasError('NOT_FOUND', `Async job "${jobId}" not found`)
    }
    if (
      existing.status === 'completed' ||
      existing.status === 'canceled' ||
      !this.matchesAttemptFence(existing, options)
    ) {
      return existing
    }

    const nowMs = Math.floor(options.nowMs ?? Date.now())
    const shouldRequeue =
      options.requeueIfRetriesLeft === true && existing.attempts < existing.maxAttempts
    const nextStatus: AsyncJobStatus = shouldRequeue ? 'queued' : 'failed'
    const refundedInt = options.creditsRefunded ? 1 : existing.creditsRefunded ? 1 : 0

    const fenced = this.appendAttemptFence(
      `WHERE job_id = ? AND status NOT IN ('completed', 'canceled')`,
      [
        nextStatus,
        options.error.slice(0, 2000),
        refundedInt,
        shouldRequeue ? null : nowMs,
        nowMs,
        jobId,
      ],
      options,
    )

    await this.sql.run(
      `UPDATE ${this.table}
       SET status = ?,
           error_message = ?,
           lease_expires_at_ms = NULL,
           credits_refunded = ?,
           completed_at_ms = ?,
           updated_at_ms = ?
       ${fenced.whereSql}`,
      fenced.params,
    )

    const updated = await this.getJob(jobId)
    if (!updated) {
      throw new AisaasError('NOT_FOUND', `Async job "${jobId}" not found`)
    }
    return updated
  }

  async cancelJob(
    jobId: string,
    options: {
      reason?: string
      creditsRefunded?: boolean
      nowMs?: number
    } = {},
  ): Promise<AsyncJobRecord> {
    const existing = await this.getJob(jobId)
    if (!existing) {
      throw new AisaasError('NOT_FOUND', `Async job "${jobId}" not found`)
    }
    if (existing.status === 'completed') {
      return existing
    }

    const nowMs = Math.floor(options.nowMs ?? Date.now())
    const refundedInt = options.creditsRefunded ? 1 : existing.creditsRefunded ? 1 : 0

    await this.sql.run(
      `UPDATE ${this.table}
       SET status = 'canceled',
           error_message = COALESCE(?, error_message),
           lease_expires_at_ms = NULL,
           credits_refunded = ?,
           completed_at_ms = ?,
           updated_at_ms = ?
       WHERE job_id = ? AND status <> 'completed'`,
      [options.reason ?? 'Job canceled', refundedInt, nowMs, nowMs, jobId],
    )

    const updated = await this.getJob(jobId)
    if (!updated) {
      throw new AisaasError('NOT_FOUND', `Async job "${jobId}" not found`)
    }
    return updated
  }

  async markCreditsRefunded(
    jobId: string,
    nowMs = Date.now(),
    fence?: AsyncJobAttemptFence,
  ): Promise<void> {
    const fenced = this.appendAttemptFence(
      `WHERE job_id = ?`,
      [Math.floor(nowMs), jobId],
      fence,
    )
    await this.sql.run(
      `UPDATE ${this.table}
       SET credits_refunded = 1,
           updated_at_ms = ?
       ${fenced.whereSql}`,
      fenced.params,
    )
  }

  async reclaimTimedOutJobs(nowMs = Date.now()): Promise<ReclaimTimedOutResult> {
    const cutoff = Math.floor(nowMs)
    const rows = await this.sql.query<SqlAsyncJobRow>(
      `SELECT ${SELECT_COLUMNS}
       FROM ${this.table}
       WHERE status = 'running'
         AND lease_expires_at_ms IS NOT NULL
         AND lease_expires_at_ms <= ?
       ORDER BY lease_expires_at_ms ASC`,
      [cutoff],
    )

    const requeued: AsyncJobRecord[] = []
    const failed: AsyncJobRecord[] = []

    for (const row of rows) {
      const job = hydrateJob(row)
      if (job.attempts < job.maxAttempts) {
        const res = await this.sql.run(
          `UPDATE ${this.table}
           SET status = 'queued',
               lease_expires_at_ms = NULL,
               error_message = 'Job lease timed out; requeued for retry',
               updated_at_ms = ?
           WHERE job_id = ? AND status = 'running' AND lease_expires_at_ms <= ?`,
          [cutoff, job.jobId, cutoff],
        )
        if (res.changes > 0) {
          const refreshed = await this.getJob(job.jobId)
          if (refreshed) requeued.push(refreshed)
        }
      } else {
        const res = await this.sql.run(
          `UPDATE ${this.table}
           SET status = 'failed',
               lease_expires_at_ms = NULL,
               error_message = 'Job timed out and exhausted maxAttempts',
               completed_at_ms = ?,
               updated_at_ms = ?
           WHERE job_id = ? AND status = 'running' AND lease_expires_at_ms <= ?`,
          [cutoff, cutoff, job.jobId, cutoff],
        )
        if (res.changes > 0) {
          const refreshed = await this.getJob(job.jobId)
          if (refreshed) failed.push(refreshed)
        }
      }
    }

    return { requeued, failed }
  }

  async listJobs(options: ListAsyncJobsOptions = {}): Promise<AsyncJobRecord[]> {
    const clauses: string[] = []
    const params: unknown[] = []
    if (options.accountId) {
      clauses.push('account_id = ?')
      params.push(options.accountId)
    }
    if (options.status) {
      clauses.push('status = ?')
      params.push(options.status)
    }
    if (options.jobType) {
      clauses.push('job_type = ?')
      params.push(options.jobType)
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)))
    params.push(limit)

    const rows = await this.sql.query<SqlAsyncJobRow>(
      `SELECT ${SELECT_COLUMNS}
       FROM ${this.table}
       ${whereSql}
       ORDER BY created_at_ms DESC
       LIMIT ?`,
      params,
    )
    return rows.map((row) => hydrateJob(row))
  }

  /**
   * Returns a `@aisaaskit/kit/jobs` `ResumableJobStore` compatible bridge backed by this SQL store.
   */
  toKitResumableJobStore(): ResumableJobStore {
    return {
      get: async (jobId: string): Promise<ResumableJobState | null> => {
        const job = await this.getJob(jobId)
        if (!job) return null
        const saved = job.metadata.__kitResumableState
        if (saved && typeof saved === 'object') {
          return structuredClone(saved as ResumableJobState)
        }
        return null
      },
      save: async (state: ResumableJobState): Promise<void> => {
        const nowMs = Date.now()
        const mappedStatus: AsyncJobStatus =
          state.status === 'pending' ? 'queued' : state.status
        const progress = clampProgress(state.progressRatio * 100)
        const existing = await this.getJob(state.jobId)
        if (!existing) {
          await this.sql.run(
            `INSERT INTO ${this.table} (
              job_id, job_type, account_id, idempotency_key, payload_hash, status,
              progress, progress_message, preview_json, input_json, result_json, error_message,
              attempts, max_attempts, timeout_ms, lease_expires_at_ms,
              credit_operation_id, credits_reserved, credits_settled, credits_refunded,
              metadata_json, created_at_ms, started_at_ms, completed_at_ms, updated_at_ms
            ) VALUES (?, 'kit_resumable', NULL, NULL, NULL, ?, ?, NULL, ?, '{}', NULL, NULL, 1, 1, ?, NULL, NULL, 0, NULL, 0, ?, ?, ?, ?, ?)`,
            [
              state.jobId,
              mappedStatus,
              progress,
              JSON.stringify(state.preview ?? {}),
              this.defaultTimeoutMs,
              JSON.stringify({ __kitResumableState: state }),
              Date.parse(state.createdAt) || nowMs,
              mappedStatus === 'running' ? nowMs : null,
              mappedStatus === 'completed' || mappedStatus === 'failed' ? nowMs : null,
              Date.parse(state.updatedAt) || nowMs,
            ],
          )
        } else {
          await this.sql.run(
            `UPDATE ${this.table}
             SET status = ?,
                 progress = ?,
                 preview_json = ?,
                 metadata_json = ?,
                 completed_at_ms = ?,
                 updated_at_ms = ?
             WHERE job_id = ?`,
            [
              mappedStatus,
              progress,
              JSON.stringify(state.preview ?? {}),
              JSON.stringify({ ...existing.metadata, __kitResumableState: state }),
              mappedStatus === 'completed' || mappedStatus === 'failed' ? nowMs : null,
              Date.parse(state.updatedAt) || nowMs,
              state.jobId,
            ],
          )
        }
      },
    }
  }
}
