import { AisaasError, type TargetEnv, type UsageTrafficClass } from '@aisaaskit/core'
import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type KeyValueStore,
  type SqlBatchStatement,
  type SqlDatabaseAdapter,
  type SqlDialect,
} from './adapters.js'
import {
  BUILTIN_MODEL_PRICING,
  computeGatewayCostUsd,
  stripGatewayModelPrefix,
  type ModelTokenPricing,
  type PricingSource,
} from './ai.js'
import {
  createDashboardUsageCostForwarder,
  type DashboardUsageCostForwarder,
  type DashboardUsageCostForwarderOptions,
  type DashboardUsageCostRecord,
  type EdgeExecutionContextLike,
} from './analytics.js'

/**
 * Zero-dependency AI cost metering wrappers & distributed budget circuit breaker.
 *
 * Compatible with Cloudflare Workers (KV / D1 / WebCrypto / Streams) and Node 20+.
 * Drop-in duck-typed wrappers for OpenAI (`chat.completions.create`, `responses.create`),
 * Anthropic (`messages.create`), and Vercel AI SDK v4/v5 (`LanguageModelMiddleware`).
 */

// ============================================================================
// Cost Estimation (Reusing BUILTIN_MODEL_PRICING)
// ============================================================================

export interface EstimateAiUsageCostInput {
  model: string
  provider?: string
  inputTokens: number
  outputTokens: number
  pricing?: Record<string, ModelTokenPricing>
  fallbackPricing?: ModelTokenPricing | null
  upstreamCostUsd?: number
}

export interface EstimateAiUsageCostResult {
  model: string
  normalizedModel: string
  inputTokens: number
  outputTokens: number
  costUsd: number
  costEstimated: boolean
  pricingSource: PricingSource
}

function toNonNegativeInt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value)
  }
  return 0
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.max(0, Number(value.toFixed(8)))
}

export function estimateAiUsageCostUsd(
  input: EstimateAiUsageCostInput,
): EstimateAiUsageCostResult {
  const inputTokens = toNonNegativeInt(input.inputTokens)
  const outputTokens = toNonNegativeInt(input.outputTokens)
  const model = (input.model || 'unknown').trim() || 'unknown'
  const provider = (input.provider || 'unknown').trim() || 'unknown'
  const calc = computeGatewayCostUsd(
    input.pricing,
    { provider, model },
    model,
    inputTokens,
    outputTokens,
    input.upstreamCostUsd,
    input.fallbackPricing,
  )
  return {
    model,
    normalizedModel: stripGatewayModelPrefix(model) || model,
    inputTokens,
    outputTokens,
    costUsd: calc.costUsd,
    costEstimated: calc.costEstimated,
    pricingSource: calc.pricingSource,
  }
}

export { BUILTIN_MODEL_PRICING }

// ============================================================================
// Structured BUDGET_EXCEEDED Error & DistributedCostBreaker
// ============================================================================

export type CostBudgetScope = 'global' | 'user'
export type CostBudgetWindow = 'hourly' | 'daily'

export interface BudgetExceededDetails {
  code: 'BUDGET_EXCEEDED'
  scope: CostBudgetScope
  window: CostBudgetWindow
  actorId?: string
  currentSpendUsd: number
  requestedCostUsd: number
  limitUsd: number
  windowKey: string
  retryAfterSec: number
}

const BUDGET_EXCEEDED_BRAND = Symbol.for('@aisaaskit/kit/BudgetExceededError')

export class BudgetExceededError extends Error {
  readonly [BUDGET_EXCEEDED_BRAND] = true as const
  readonly code = 'BUDGET_EXCEEDED' as const
  readonly status = 429 as const
  readonly retryable = false as const
  readonly scope: CostBudgetScope
  readonly window: CostBudgetWindow
  readonly actorId?: string
  readonly currentSpendUsd: number
  readonly requestedCostUsd: number
  readonly limitUsd: number
  readonly windowKey: string
  readonly retryAfterSec: number
  readonly details: BudgetExceededDetails

  constructor(message: string, details: Omit<BudgetExceededDetails, 'code'>) {
    super(message)
    this.name = 'BudgetExceededError'
    this.scope = details.scope
    this.window = details.window
    this.actorId = details.actorId
    this.currentSpendUsd = details.currentSpendUsd
    this.requestedCostUsd = details.requestedCostUsd
    this.limitUsd = details.limitUsd
    this.windowKey = details.windowKey
    this.retryAfterSec = details.retryAfterSec
    this.details = { code: 'BUDGET_EXCEEDED', ...details }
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

export function isBudgetExceededError(err: unknown): err is BudgetExceededError {
  return (
    err instanceof BudgetExceededError ||
    (typeof err === 'object' &&
      err !== null &&
      ((err as Record<symbol, unknown>)[BUDGET_EXCEEDED_BRAND] === true ||
        (err as { code?: unknown }).code === 'BUDGET_EXCEEDED'))
  )
}

export type CostBreakerStoreLike = KeyValueStore | SqlDatabaseAdapter | D1DatabaseLike

export interface CostBreakerCaps {
  globalDailyCapUsd?: number
  globalHourlyCapUsd?: number
  userDailyCapUsd?: number
  userHourlyCapUsd?: number
}

export interface DistributedCostBreakerOptions extends CostBreakerCaps {
  /** Persistent KV or SQL/D1 store. If omitted, falls back to an in-memory KV store. */
  store?: CostBreakerStoreLike
  kv?: KeyValueStore
  db?: SqlDatabaseAdapter | D1DatabaseLike
  /** Prefix for KV keys (default: `'ai_cost_breaker:'`). */
  keyPrefix?: string
  /** Table prefix for SQL stores (default: `'aisaas_'`). */
  tablePrefix?: string
  /** TTL in seconds for active cost reservations (default: `300`). */
  reservationTtlSec?: number
  /** TTL in seconds for dedup keys in KV stores (default: `172800` = 48h). */
  dedupTtlSec?: number
  now?: () => Date
  generateId?: () => string
}

export interface DistributedCostSpendSnapshot {
  globalDailyUsd: number
  globalHourlyUsd: number
  userDailyUsd: number
  userHourlyUsd: number
  dailyWindowKey: string
  hourlyWindowKey: string
}

export interface CheckAndReserveCostInput {
  actorId?: string
  estimatedCostUsd: number
  reservationId?: string
  caps?: Partial<CostBreakerCaps>
  date?: Date
}

export interface CostReservationHandle {
  reservationId: string
  actorId?: string
  reservedCostUsd: number
  dailyWindowKey: string
  hourlyWindowKey: string
  settle(actualCostUsd: number, dedupKey?: string): Promise<RecordDistributedCostResult>
  release(): Promise<ReleaseCostReservationResult>
}

export interface RecordDistributedCostInput {
  actorId?: string
  costUsd: number
  dedupKey?: string
  reservationId?: string
  caps?: Partial<CostBreakerCaps>
  /** When true, throws `BudgetExceededError` if recording would exceed configured caps. Default: `false`. */
  enforceCap?: boolean
  date?: Date
}

export interface RecordDistributedCostResult {
  recorded: boolean
  deduplicated: boolean
  deltaUsd: number
  snapshot: DistributedCostSpendSnapshot
}

export interface ReleaseCostReservationResult {
  released: boolean
  refundedUsd: number
}

interface StoredReservation {
  reservationId: string
  actorId?: string
  reservedCostUsd: number
  dailyWindowKey: string
  hourlyWindowKey: string
  status: 'reserved' | 'settled' | 'released'
  createdAtMs: number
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

export function buildDistributedCostBreakerSchemaStatements(
  tablePrefix = 'aisaas_',
  dialect: SqlDialect = 'sqlite',
): readonly string[] {
  const prefix = validateTablePrefix(tablePrefix)
  const pkType = dialect === 'mysql' ? 'VARCHAR(255)' : 'TEXT'
  return [
    `CREATE TABLE IF NOT EXISTS ${prefix}ai_cost_windows (
  bucket_key ${pkType} PRIMARY KEY,
  spend_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  updated_at_ms BIGINT NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS ${prefix}ai_cost_reservations (
  reservation_id ${pkType} PRIMARY KEY,
  actor_id TEXT,
  reserved_cost_usd DOUBLE PRECISION NOT NULL,
  daily_window_key TEXT NOT NULL,
  hourly_window_key TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS ${prefix}ai_cost_dedup (
  dedup_key ${pkType} PRIMARY KEY,
  cost_usd DOUBLE PRECISION NOT NULL,
  created_at_ms BIGINT NOT NULL
)`,
  ]
}

function isD1DatabaseLike(value: unknown): value is D1DatabaseLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'prepare' in value &&
    typeof (value as D1DatabaseLike).prepare === 'function'
  )
}

function isSqlDatabaseAdapter(value: unknown): value is SqlDatabaseAdapter {
  return (
    typeof value === 'object' &&
    value !== null &&
    'query' in value &&
    'first' in value &&
    'run' in value &&
    typeof (value as SqlDatabaseAdapter).query === 'function' &&
    typeof (value as SqlDatabaseAdapter).first === 'function' &&
    typeof (value as SqlDatabaseAdapter).run === 'function'
  )
}

function createInMemoryKeyValueStore(): KeyValueStore {
  const map = new Map<string, { value: string; expiresAtMs: number | null }>()
  return {
    async get(key: string): Promise<string | null> {
      const entry = map.get(key)
      if (!entry) return null
      if (entry.expiresAtMs !== null && Date.now() >= entry.expiresAtMs) {
        map.delete(key)
        return null
      }
      return entry.value
    },
    async put(key: string, value: string, opts?: { ttlSec?: number }): Promise<void> {
      const expiresAtMs =
        typeof opts?.ttlSec === 'number' && opts.ttlSec > 0
          ? Date.now() + opts.ttlSec * 1000
          : null
      map.set(key, { value, expiresAtMs })
    },
    async delete(key: string): Promise<void> {
      map.delete(key)
    },
  }
}

interface AtomicBucketCapCheck {
  bucketKey: string
  capUsd?: number
  ttlSec: number
}

interface CostBreakerPersistence {
  init(): Promise<void>
  getBucket(bucketKey: string): Promise<number>
  addBucketDelta(bucketKey: string, deltaUsd: number, ttlSec: number, nowMs: number): Promise<number>
  getReservation(reservationId: string): Promise<StoredReservation | null>
  saveReservation(reservation: StoredReservation, ttlSec: number, nowMs: number): Promise<void>
  /**
   * Conditionally transitions a reservation status (CAS).
   * On SQL backends, executes `UPDATE ... SET status = ? WHERE reservation_id = ? AND status = ?`
   * and returns `true` ONLY when `changes === 1`.
   */
  transitionReservationStatus(
    reservationId: string,
    fromStatus: 'reserved',
    toStatus: 'released' | 'settled',
    nowMs: number,
  ): Promise<boolean>
  /**
   * Optional SQL atomic cap-checked reservation: inserts the reservation and increments
   * all spend buckets in a single transaction only if every capped bucket remains within budget.
   */
  atomicCheckAndReserve?(params: {
    reservation: StoredReservation
    buckets: readonly AtomicBucketCapCheck[]
    nowMs: number
  }): Promise<boolean>
  hasDedup(dedupKey: string): Promise<boolean>
  markDedup(dedupKey: string, costUsd: number, ttlSec: number, nowMs: number): Promise<boolean>
}

function createKvCostPersistence(kv: KeyValueStore, keyPrefix: string): CostBreakerPersistence {
  const bucketKeyFor = (k: string) => `${keyPrefix}bucket:${k}`
  const resKeyFor = (id: string) => `${keyPrefix}res:${id}`
  const dedupKeyFor = (k: string) => `${keyPrefix}dedup:${k}`

  return {
    async init(): Promise<void> {
      // KV requires no schema initialization
    },
    async getBucket(bucketKey: string): Promise<number> {
      const raw = await kv.get(bucketKeyFor(bucketKey))
      if (!raw) return 0
      const parsed = Number.parseFloat(raw)
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
    },
    async addBucketDelta(bucketKey: string, deltaUsd: number, ttlSec: number): Promise<number> {
      const current = await this.getBucket(bucketKey)
      const next = roundUsd(Math.max(0, current + deltaUsd))
      await kv.put(bucketKeyFor(bucketKey), String(next), { ttlSec })
      return next
    },
    async getReservation(reservationId: string): Promise<StoredReservation | null> {
      const raw = await kv.get(resKeyFor(reservationId))
      if (!raw) return null
      try {
        return JSON.parse(raw) as StoredReservation
      } catch {
        return null
      }
    },
    async saveReservation(reservation: StoredReservation, ttlSec: number): Promise<void> {
      await kv.put(resKeyFor(reservation.reservationId), JSON.stringify(reservation), { ttlSec })
    },
    async transitionReservationStatus(
      reservationId: string,
      fromStatus: 'reserved',
      toStatus: 'released' | 'settled',
    ): Promise<boolean> {
      const current = await this.getReservation(reservationId)
      if (!current || current.status !== fromStatus) return false
      await kv.put(
        resKeyFor(reservationId),
        JSON.stringify({ ...current, status: toStatus }),
      )
      return true
    },
    async hasDedup(dedupKey: string): Promise<boolean> {
      return (await kv.get(dedupKeyFor(dedupKey))) !== null
    },
    async markDedup(dedupKey: string, costUsd: number, ttlSec: number): Promise<boolean> {
      if ((await kv.get(dedupKeyFor(dedupKey))) !== null) return false
      await kv.put(dedupKeyFor(dedupKey), String(roundUsd(costUsd)), { ttlSec })
      return true
    },
  }
}

function createSqlCostPersistence(
  adapter: SqlDatabaseAdapter,
  tablePrefix: string,
): CostBreakerPersistence {
  const prefix = validateTablePrefix(tablePrefix)
  const dialect: SqlDialect = adapter.dialect ?? 'sqlite'
  const windowsTable = `${prefix}ai_cost_windows`
  const reservationsTable = `${prefix}ai_cost_reservations`
  const dedupTable = `${prefix}ai_cost_dedup`
  const maxFn = dialect === 'sqlite' ? 'MAX' : 'GREATEST'
  let reserveQueue: Promise<unknown> = Promise.resolve()

  const runBatchAtomic = async (statements: readonly SqlBatchStatement[]) => {
    if (typeof adapter.batch === 'function') {
      return adapter.batch(statements)
    }
    const results = []
    for (const stmt of statements) {
      results.push(await adapter.run(stmt.sql, stmt.params ?? []))
    }
    return results
  }

  return {
    async init(): Promise<void> {
      const stmts = buildDistributedCostBreakerSchemaStatements(prefix, dialect)
      for (const sql of stmts) {
        await adapter.run(sql, [])
      }
    },
    async getBucket(bucketKey: string): Promise<number> {
      const row = await adapter.first<{ spend_usd: number | string }>(
        `SELECT spend_usd FROM ${windowsTable} WHERE bucket_key = ?`,
        [bucketKey],
      )
      if (!row) return 0
      const parsed = Number(row.spend_usd)
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
    },
    async addBucketDelta(
      bucketKey: string,
      deltaUsd: number,
      _ttlSec: number,
      nowMs: number,
    ): Promise<number> {
      const safeInit = roundUsd(Math.max(0, deltaUsd))
      if (dialect === 'mysql') {
        await adapter.run(
          `INSERT INTO ${windowsTable} (bucket_key, spend_usd, updated_at_ms)
           VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE
             spend_usd = GREATEST(0, spend_usd + ?),
             updated_at_ms = VALUES(updated_at_ms)`,
          [bucketKey, safeInit, nowMs, deltaUsd],
        )
      } else {
        await adapter.run(
          `INSERT INTO ${windowsTable} (bucket_key, spend_usd, updated_at_ms)
           VALUES (?, ?, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET
             spend_usd = ${maxFn}(0, ${windowsTable}.spend_usd + ?),
             updated_at_ms = excluded.updated_at_ms`,
          [bucketKey, safeInit, nowMs, deltaUsd],
        )
      }
      return this.getBucket(bucketKey)
    },
    async getReservation(reservationId: string): Promise<StoredReservation | null> {
      const row = await adapter.first<{
        reservation_id: string
        actor_id: string | null
        reserved_cost_usd: number | string
        daily_window_key: string
        hourly_window_key: string
        status: 'reserved' | 'settled' | 'released'
        created_at_ms: number | string
      }>(
        `SELECT reservation_id, actor_id, reserved_cost_usd, daily_window_key, hourly_window_key, status, created_at_ms
         FROM ${reservationsTable}
         WHERE reservation_id = ?`,
        [reservationId],
      )
      if (!row) return null
      return {
        reservationId: row.reservation_id,
        actorId: row.actor_id ?? undefined,
        reservedCostUsd: Number(row.reserved_cost_usd) || 0,
        dailyWindowKey: row.daily_window_key,
        hourlyWindowKey: row.hourly_window_key,
        status: row.status,
        createdAtMs: Number(row.created_at_ms) || 0,
      }
    },
    async saveReservation(
      reservation: StoredReservation,
      _ttlSec: number,
      nowMs: number,
    ): Promise<void> {
      if (dialect === 'mysql') {
        await adapter.run(
          `INSERT INTO ${reservationsTable} (
            reservation_id, actor_id, reserved_cost_usd, daily_window_key, hourly_window_key, status, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            status = VALUES(status),
            updated_at_ms = VALUES(updated_at_ms)`,
          [
            reservation.reservationId,
            reservation.actorId ?? null,
            reservation.reservedCostUsd,
            reservation.dailyWindowKey,
            reservation.hourlyWindowKey,
            reservation.status,
            reservation.createdAtMs,
            nowMs,
          ],
        )
      } else {
        await adapter.run(
          `INSERT INTO ${reservationsTable} (
            reservation_id, actor_id, reserved_cost_usd, daily_window_key, hourly_window_key, status, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(reservation_id) DO UPDATE SET
            status = excluded.status,
            updated_at_ms = excluded.updated_at_ms`,
          [
            reservation.reservationId,
            reservation.actorId ?? null,
            reservation.reservedCostUsd,
            reservation.dailyWindowKey,
            reservation.hourlyWindowKey,
            reservation.status,
            reservation.createdAtMs,
            nowMs,
          ],
        )
      }
    },
    async transitionReservationStatus(
      reservationId: string,
      fromStatus: 'reserved',
      toStatus: 'released' | 'settled',
      nowMs: number,
    ): Promise<boolean> {
      const res = await adapter.run(
        `UPDATE ${reservationsTable}
         SET status = ?, updated_at_ms = ?
         WHERE reservation_id = ? AND status = ?`,
        [toStatus, nowMs, reservationId, fromStatus],
      )
      return res.changes === 1
    },
    async atomicCheckAndReserve(params: {
      reservation: StoredReservation
      buckets: readonly AtomicBucketCapCheck[]
      nowMs: number
    }): Promise<boolean> {
      const exec = async (): Promise<boolean> => {
        const { reservation, buckets, nowMs } = params
        const eps = 1e-9
        const stmts: SqlBatchStatement[] = []

        const seedSql =
          dialect === 'mysql'
            ? `INSERT IGNORE INTO ${windowsTable} (bucket_key, spend_usd, updated_at_ms) VALUES (?, 0, ?)`
            : dialect === 'postgres'
              ? `INSERT INTO ${windowsTable} (bucket_key, spend_usd, updated_at_ms) VALUES (?, 0, ?) ON CONFLICT(bucket_key) DO NOTHING`
              : `INSERT OR IGNORE INTO ${windowsTable} (bucket_key, spend_usd, updated_at_ms) VALUES (?, 0, ?)`

        for (const b of buckets) {
          stmts.push({ sql: seedSql, params: [b.bucketKey, nowMs] })
        }

        const capClauses: string[] = []
        const capParams: unknown[] = []
        for (const b of buckets) {
          if (b.capUsd === undefined) continue
          if (reservation.reservedCostUsd > 0) {
            capClauses.push(
              '(bucket_key = ? AND (spend_usd >= ? OR spend_usd + ? > ?))',
            )
            capParams.push(
              b.bucketKey,
              b.capUsd - eps,
              reservation.reservedCostUsd,
              b.capUsd + eps,
            )
          } else {
            capClauses.push('(bucket_key = ? AND spend_usd >= ?)')
            capParams.push(b.bucketKey, b.capUsd - eps)
          }
        }

        const insertHead =
          dialect === 'mysql'
            ? `INSERT IGNORE INTO ${reservationsTable}`
            : dialect === 'postgres'
              ? `INSERT INTO ${reservationsTable}`
              : `INSERT OR IGNORE INTO ${reservationsTable}`
        const insertTail =
          dialect === 'postgres' ? ' ON CONFLICT(reservation_id) DO NOTHING' : ''
        const capPredicateSql =
          capClauses.length > 0
            ? ` AND NOT EXISTS (SELECT 1 FROM ${windowsTable} WHERE ${capClauses.join(' OR ')})`
            : ''

        const anchorBucketKey = buckets[0]!.bucketKey
        const insertIdx = stmts.length
        // Step 1: Insert reservation in intermediate 'pending_apply' state only if new & within caps.
        // Replaying an existing reservationId ('reserved'/'settled'/'released') is ignored (changes = 0)
        // and never enters 'pending_apply', preventing spend-bucket pollution.
        stmts.push({
          sql: `${insertHead} (
            reservation_id, actor_id, reserved_cost_usd, daily_window_key, hourly_window_key, status, created_at_ms, updated_at_ms
          )
          SELECT ?, ?, ?, ?, ?, 'pending_apply', ?, ?
          FROM ${windowsTable}
          WHERE bucket_key = ?${capPredicateSql}${insertTail}`,
          params: [
            reservation.reservationId,
            reservation.actorId ?? null,
            reservation.reservedCostUsd,
            reservation.dailyWindowKey,
            reservation.hourlyWindowKey,
            reservation.createdAtMs,
            nowMs,
            anchorBucketKey,
            ...capParams,
          ],
        })

        // Step 2: Increment spend buckets ONLY when Step 1 actually inserted a 'pending_apply' row.
        if (reservation.reservedCostUsd > 0) {
          for (const b of buckets) {
            stmts.push({
              sql: `UPDATE ${windowsTable}
               SET spend_usd = ${maxFn}(0, spend_usd + ?),
                   updated_at_ms = ?
               WHERE bucket_key = ?
                 AND EXISTS (
                   SELECT 1 FROM ${reservationsTable}
                   WHERE reservation_id = ? AND status = 'pending_apply'
                 )`,
              params: [
                reservation.reservedCostUsd,
                nowMs,
                b.bucketKey,
                reservation.reservationId,
              ],
            })
          }
        }

        // Step 3: Atomically promote 'pending_apply' -> 'reserved' within the same batch.
        stmts.push({
          sql: `UPDATE ${reservationsTable}
           SET status = 'reserved',
               updated_at_ms = ?
           WHERE reservation_id = ? AND status = 'pending_apply'`,
          params: [nowMs, reservation.reservationId],
        })

        const results = await runBatchAtomic(stmts)
        return (results[insertIdx]?.changes ?? 0) === 1
      }

      const task = reserveQueue.then(exec, exec)
      reserveQueue = task.then(
        () => undefined,
        () => undefined,
      )
      return task
    },
    async hasDedup(dedupKey: string): Promise<boolean> {
      const row = await adapter.first<{ dedup_key: string }>(
        `SELECT dedup_key FROM ${dedupTable} WHERE dedup_key = ?`,
        [dedupKey],
      )
      return row !== null
    },
    async markDedup(
      dedupKey: string,
      costUsd: number,
      _ttlSec: number,
      nowMs: number,
    ): Promise<boolean> {
      const sql =
        dialect === 'mysql'
          ? `INSERT IGNORE INTO ${dedupTable} (dedup_key, cost_usd, created_at_ms) VALUES (?, ?, ?)`
          : dialect === 'postgres'
            ? `INSERT INTO ${dedupTable} (dedup_key, cost_usd, created_at_ms) VALUES (?, ?, ?) ON CONFLICT(dedup_key) DO NOTHING`
            : `INSERT OR IGNORE INTO ${dedupTable} (dedup_key, cost_usd, created_at_ms) VALUES (?, ?, ?)`
      const res = await adapter.run(sql, [dedupKey, roundUsd(costUsd), nowMs])
      return res.changes > 0
    },
  }
}

function validateOptionalPositiveCap(value: number | undefined, label: string): void {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
    throw new AisaasError('VALIDATION_ERROR', `${label} must be a positive finite number`)
  }
}

function formatDailyWindowKey(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function formatHourlyWindowKey(date: Date): string {
  return date.toISOString().slice(0, 13)
}

function secondsUntilNextUtcHour(date: Date): number {
  const next = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
    date.getUTCHours() + 1,
    0,
    0,
    0,
  )
  return Math.max(1, Math.ceil((next - date.getTime()) / 1000))
}

function secondsUntilNextUtcDay(date: Date): number {
  const next = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() + 1,
    0,
    0,
    0,
    0,
  )
  return Math.max(1, Math.ceil((next - date.getTime()) / 1000))
}

const DAILY_BUCKET_TTL_SEC = 48 * 3600
const HOURLY_BUCKET_TTL_SEC = 3 * 3600

/**
 * Persistent hourly & daily per-user and global AI cost circuit breaker backed by
 * `KeyValueStore` (Cloudflare KV / Redis) or `SqlDatabaseAdapter` / `D1DatabaseLike`.
 * Survives isolate cold starts and multi-region Edge deployments.
 *
 * Concurrency semantics:
 * - **SQL / D1 backends**: `checkAndReserve` performs an atomic transactional cap check +
 *   reservation + bucket increment (`batch` transaction), and `releaseReservation` / `recordCost`
 *   guard status transitions with conditional SQL CAS (`WHERE reservation_id = ? AND status = 'reserved'`).
 * - **KV backends (`KeyValueStore`)**: operates as an **eventually consistent soft circuit breaker**
 *   (KV lacks multi-key atomic compare-and-swap transactions). Use a SQL/D1 backend when strict
 *   hard-cap concurrency guarantees are required.
 */
export class DistributedCostBreaker {
  private readonly persistence: CostBreakerPersistence
  private readonly caps: CostBreakerCaps
  private readonly reservationTtlSec: number
  private readonly dedupTtlSec: number
  private readonly now: () => Date
  private readonly generateId: () => string

  constructor(options: DistributedCostBreakerOptions = {}) {
    validateOptionalPositiveCap(options.globalDailyCapUsd, 'globalDailyCapUsd')
    validateOptionalPositiveCap(options.globalHourlyCapUsd, 'globalHourlyCapUsd')
    validateOptionalPositiveCap(options.userDailyCapUsd, 'userDailyCapUsd')
    validateOptionalPositiveCap(options.userHourlyCapUsd, 'userHourlyCapUsd')

    this.caps = {
      globalDailyCapUsd: options.globalDailyCapUsd,
      globalHourlyCapUsd: options.globalHourlyCapUsd,
      userDailyCapUsd: options.userDailyCapUsd,
      userHourlyCapUsd: options.userHourlyCapUsd,
    }
    this.reservationTtlSec =
      typeof options.reservationTtlSec === 'number' && options.reservationTtlSec > 0
        ? Math.floor(options.reservationTtlSec)
        : 300
    this.dedupTtlSec =
      typeof options.dedupTtlSec === 'number' && options.dedupTtlSec > 0
        ? Math.floor(options.dedupTtlSec)
        : DAILY_BUCKET_TTL_SEC
    this.now = options.now ?? (() => new Date())
    this.generateId = options.generateId ?? (() => `res_${crypto.randomUUID()}`)

    const rawStore = options.db ?? options.kv ?? options.store
    const keyPrefix = options.keyPrefix ?? 'ai_cost_breaker:'
    const tablePrefix = options.tablePrefix ?? 'aisaas_'

    if (!rawStore) {
      this.persistence = createKvCostPersistence(createInMemoryKeyValueStore(), keyPrefix)
    } else if (isD1DatabaseLike(rawStore)) {
      this.persistence = createSqlCostPersistence(createCloudflareD1Adapter(rawStore), tablePrefix)
    } else if (isSqlDatabaseAdapter(rawStore)) {
      this.persistence = createSqlCostPersistence(rawStore, tablePrefix)
    } else {
      this.persistence = createKvCostPersistence(rawStore, keyPrefix)
    }
  }

  async init(): Promise<void> {
    await this.persistence.init()
  }

  private resolveCaps(override?: Partial<CostBreakerCaps>): CostBreakerCaps {
    return {
      globalDailyCapUsd: override?.globalDailyCapUsd ?? this.caps.globalDailyCapUsd,
      globalHourlyCapUsd: override?.globalHourlyCapUsd ?? this.caps.globalHourlyCapUsd,
      userDailyCapUsd: override?.userDailyCapUsd ?? this.caps.userDailyCapUsd,
      userHourlyCapUsd: override?.userHourlyCapUsd ?? this.caps.userHourlyCapUsd,
    }
  }

  private bucketKeys(dailyKey: string, hourlyKey: string, actorId?: string) {
    const cleanActor = actorId?.trim() || undefined
    return {
      globalDaily: `global:daily:${dailyKey}`,
      globalHourly: `global:hourly:${hourlyKey}`,
      userDaily: cleanActor ? `user:${cleanActor}:daily:${dailyKey}` : null,
      userHourly: cleanActor ? `user:${cleanActor}:hourly:${hourlyKey}` : null,
    }
  }

  async getSpend(input?: {
    actorId?: string
    date?: Date
  }): Promise<DistributedCostSpendSnapshot> {
    const date = input?.date ?? this.now()
    const dailyWindowKey = formatDailyWindowKey(date)
    const hourlyWindowKey = formatHourlyWindowKey(date)
    const keys = this.bucketKeys(dailyWindowKey, hourlyWindowKey, input?.actorId)

    const [globalDailyUsd, globalHourlyUsd, userDailyUsd, userHourlyUsd] = await Promise.all([
      this.persistence.getBucket(keys.globalDaily),
      this.persistence.getBucket(keys.globalHourly),
      keys.userDaily ? this.persistence.getBucket(keys.userDaily) : Promise.resolve(0),
      keys.userHourly ? this.persistence.getBucket(keys.userHourly) : Promise.resolve(0),
    ])

    return {
      globalDailyUsd,
      globalHourlyUsd,
      userDailyUsd,
      userHourlyUsd,
      dailyWindowKey,
      hourlyWindowKey,
    }
  }

  private assertWithinCaps(
    snapshot: DistributedCostSpendSnapshot,
    requestedCostUsd: number,
    caps: CostBreakerCaps,
    date: Date,
    actorId?: string,
  ): void {
    const eps = 1e-9
    const check = (
      scope: CostBudgetScope,
      window: CostBudgetWindow,
      current: number,
      cap: number | undefined,
    ): void => {
      if (cap === undefined) return
      const exceeded =
        current >= cap - eps || (requestedCostUsd > 0 && current + requestedCostUsd > cap + eps)
      if (!exceeded) return
      const windowKey = window === 'hourly' ? snapshot.hourlyWindowKey : snapshot.dailyWindowKey
      const retryAfterSec =
        window === 'hourly' ? secondsUntilNextUtcHour(date) : secondsUntilNextUtcDay(date)
      const actorLabel = scope === 'user' && actorId ? ` for actor "${actorId}"` : ''
      throw new BudgetExceededError(
        `${scope} ${window} AI cost budget exceeded${actorLabel}: current=$${current.toFixed(4)}, requested=$${requestedCostUsd.toFixed(4)}, limit=$${cap.toFixed(4)}`,
        {
          scope,
          window,
          ...(scope === 'user' && actorId ? { actorId } : {}),
          currentSpendUsd: current,
          requestedCostUsd,
          limitUsd: cap,
          windowKey,
          retryAfterSec,
        },
      )
    }

    check('global', 'hourly', snapshot.globalHourlyUsd, caps.globalHourlyCapUsd)
    check('global', 'daily', snapshot.globalDailyUsd, caps.globalDailyCapUsd)
    if (actorId?.trim()) {
      check('user', 'hourly', snapshot.userHourlyUsd, caps.userHourlyCapUsd)
      check('user', 'daily', snapshot.userDailyUsd, caps.userDailyCapUsd)
    }
  }

  async checkAllowed(input: {
    actorId?: string
    estimatedCostUsd?: number
    caps?: Partial<CostBreakerCaps>
    date?: Date
  } = {}): Promise<DistributedCostSpendSnapshot> {
    const date = input.date ?? this.now()
    const estimated = roundUsd(input.estimatedCostUsd ?? 0)
    const caps = this.resolveCaps(input.caps)
    const snapshot = await this.getSpend({ actorId: input.actorId, date })
    this.assertWithinCaps(snapshot, estimated, caps, date, input.actorId)
    return snapshot
  }

  /**
   * Checks configured hourly/daily global & per-user budgets and pre-reserves `estimatedCostUsd`.
   *
   * - On SQL/D1 backends, executes atomically in a single transaction with conditional cap predicates.
   * - On KV backends (`KeyValueStore`), provides an eventually consistent soft circuit breaker;
   *   concurrent isolates may briefly exceed caps by in-flight requests before KV converges.
   */
  async checkAndReserve(input: CheckAndReserveCostInput): Promise<CostReservationHandle> {
    if (!Number.isFinite(input.estimatedCostUsd) || input.estimatedCostUsd < 0) {
      throw new AisaasError('VALIDATION_ERROR', 'estimatedCostUsd must be a non-negative number')
    }
    const date = input.date ?? this.now()
    const nowMs = date.getTime()
    const reservedCostUsd = roundUsd(input.estimatedCostUsd)
    const caps = this.resolveCaps(input.caps)
    const actorId = input.actorId?.trim() || undefined
    const dailyWindowKey = formatDailyWindowKey(date)
    const hourlyWindowKey = formatHourlyWindowKey(date)
    const reservationId = input.reservationId?.trim() || this.generateId()
    const keys = this.bucketKeys(dailyWindowKey, hourlyWindowKey, actorId)

    const reservationRecord: StoredReservation = {
      reservationId,
      actorId,
      reservedCostUsd,
      dailyWindowKey,
      hourlyWindowKey,
      status: 'reserved',
      createdAtMs: nowMs,
    }

    if (this.persistence.atomicCheckAndReserve) {
      const buckets: AtomicBucketCapCheck[] = [
        { bucketKey: keys.globalDaily, capUsd: caps.globalDailyCapUsd, ttlSec: DAILY_BUCKET_TTL_SEC },
        {
          bucketKey: keys.globalHourly,
          capUsd: caps.globalHourlyCapUsd,
          ttlSec: HOURLY_BUCKET_TTL_SEC,
        },
        ...(keys.userDaily
          ? [{ bucketKey: keys.userDaily, capUsd: caps.userDailyCapUsd, ttlSec: DAILY_BUCKET_TTL_SEC }]
          : []),
        ...(keys.userHourly
          ? [
              {
                bucketKey: keys.userHourly,
                capUsd: caps.userHourlyCapUsd,
                ttlSec: HOURLY_BUCKET_TTL_SEC,
              },
            ]
          : []),
      ]
      const reserved = await this.persistence.atomicCheckAndReserve({
        reservation: reservationRecord,
        buckets,
        nowMs,
      })
      if (!reserved) {
        const snapshot = await this.getSpend({ actorId, date })
        this.assertWithinCaps(snapshot, reservedCostUsd, caps, date, actorId)
        throw new AisaasError(
          'IDEMPOTENCY_CONFLICT',
          `Cost reservation "${reservationId}" already exists`,
          { details: { reservationId } },
        )
      }
    } else {
      // KV backend: eventually consistent soft circuit breaker (no cross-key atomic CAS in KV)
      const snapshot = await this.getSpend({ actorId, date })
      this.assertWithinCaps(snapshot, reservedCostUsd, caps, date, actorId)

      if (reservedCostUsd > 0) {
        await Promise.all([
          this.persistence.addBucketDelta(keys.globalDaily, reservedCostUsd, DAILY_BUCKET_TTL_SEC, nowMs),
          this.persistence.addBucketDelta(
            keys.globalHourly,
            reservedCostUsd,
            HOURLY_BUCKET_TTL_SEC,
            nowMs,
          ),
          ...(keys.userDaily
            ? [
                this.persistence.addBucketDelta(
                  keys.userDaily,
                  reservedCostUsd,
                  DAILY_BUCKET_TTL_SEC,
                  nowMs,
                ),
              ]
            : []),
          ...(keys.userHourly
            ? [
                this.persistence.addBucketDelta(
                  keys.userHourly,
                  reservedCostUsd,
                  HOURLY_BUCKET_TTL_SEC,
                  nowMs,
                ),
              ]
            : []),
        ])
      }

      await this.persistence.saveReservation(reservationRecord, this.reservationTtlSec, nowMs)
    }

    return {
      reservationId,
      actorId,
      reservedCostUsd,
      dailyWindowKey,
      hourlyWindowKey,
      settle: (actualCostUsd: number, dedupKey?: string) =>
        this.recordCost({
          actorId,
          costUsd: actualCostUsd,
          reservationId,
          dedupKey,
          date,
        }),
      release: () => this.releaseReservation(reservationId),
    }
  }

  async releaseReservation(reservationId: string): Promise<ReleaseCostReservationResult> {
    const existing = await this.persistence.getReservation(reservationId)
    if (!existing || existing.status !== 'reserved') {
      return { released: false, refundedUsd: 0 }
    }
    const nowMs = this.now().getTime()
    // Atomic CAS: only the single winning caller (`changes === 1` on SQL) decrements spend buckets.
    const transitioned = await this.persistence.transitionReservationStatus(
      reservationId,
      'reserved',
      'released',
      nowMs,
    )
    if (!transitioned) {
      return { released: false, refundedUsd: 0 }
    }
    const keys = this.bucketKeys(
      existing.dailyWindowKey,
      existing.hourlyWindowKey,
      existing.actorId,
    )
    if (existing.reservedCostUsd > 0) {
      const neg = -existing.reservedCostUsd
      await Promise.all([
        this.persistence.addBucketDelta(keys.globalDaily, neg, DAILY_BUCKET_TTL_SEC, nowMs),
        this.persistence.addBucketDelta(keys.globalHourly, neg, HOURLY_BUCKET_TTL_SEC, nowMs),
        ...(keys.userDaily
          ? [this.persistence.addBucketDelta(keys.userDaily, neg, DAILY_BUCKET_TTL_SEC, nowMs)]
          : []),
        ...(keys.userHourly
          ? [this.persistence.addBucketDelta(keys.userHourly, neg, HOURLY_BUCKET_TTL_SEC, nowMs)]
          : []),
      ])
    }
    return { released: true, refundedUsd: existing.reservedCostUsd }
  }

  async recordCost(input: RecordDistributedCostInput): Promise<RecordDistributedCostResult> {
    if (!Number.isFinite(input.costUsd) || input.costUsd < 0) {
      throw new AisaasError('VALIDATION_ERROR', 'costUsd must be a non-negative number')
    }
    const date = input.date ?? this.now()
    const nowMs = date.getTime()
    const actualCostUsd = roundUsd(input.costUsd)
    let actorId = input.actorId?.trim() || undefined
    let dailyWindowKey = formatDailyWindowKey(date)
    let hourlyWindowKey = formatHourlyWindowKey(date)
    let deltaUsd = actualCostUsd

    if (input.dedupKey) {
      const already = await this.persistence.hasDedup(input.dedupKey)
      if (already) {
        const snapshot = await this.getSpend({ actorId, date })
        return { recorded: false, deduplicated: true, deltaUsd: 0, snapshot }
      }
    }

    let reservation: StoredReservation | null = null
    if (input.reservationId) {
      reservation = await this.persistence.getReservation(input.reservationId)
      if (reservation) {
        if (reservation.status === 'settled') {
          const snapshot = await this.getSpend({
            actorId: reservation.actorId ?? actorId,
            date,
          })
          return { recorded: false, deduplicated: true, deltaUsd: 0, snapshot }
        }
        actorId = reservation.actorId ?? actorId
        dailyWindowKey = reservation.dailyWindowKey
        hourlyWindowKey = reservation.hourlyWindowKey
        if (reservation.status === 'reserved') {
          deltaUsd = Number((actualCostUsd - reservation.reservedCostUsd).toFixed(8))
        }
      }
    }

    if (input.enforceCap && deltaUsd > 0) {
      const caps = this.resolveCaps(input.caps)
      const currentSnapshot = await this.getSpend({ actorId, date })
      this.assertWithinCaps(currentSnapshot, deltaUsd, caps, date, actorId)
    }

    if (reservation && reservation.status === 'reserved') {
      const claimed = await this.persistence.transitionReservationStatus(
        reservation.reservationId,
        'reserved',
        'settled',
        nowMs,
      )
      if (!claimed) {
        const refreshed = await this.persistence.getReservation(reservation.reservationId)
        if (refreshed?.status === 'settled') {
          const snapshot = await this.getSpend({ actorId, date })
          return { recorded: false, deduplicated: true, deltaUsd: 0, snapshot }
        }
        // Concurrently released before settle -> charge full actualCostUsd
        deltaUsd = actualCostUsd
      }
    }

    if (input.dedupKey) {
      const marked = await this.persistence.markDedup(
        input.dedupKey,
        actualCostUsd,
        this.dedupTtlSec,
        nowMs,
      )
      if (!marked) {
        const snapshot = await this.getSpend({ actorId, date })
        return { recorded: false, deduplicated: true, deltaUsd: 0, snapshot }
      }
    }

    const keys = this.bucketKeys(dailyWindowKey, hourlyWindowKey, actorId)

    let globalDailyUsd: number
    let globalHourlyUsd: number
    let userDailyUsd: number
    let userHourlyUsd: number

    if (deltaUsd !== 0) {
      ;[globalDailyUsd, globalHourlyUsd, userDailyUsd, userHourlyUsd] = await Promise.all([
        this.persistence.addBucketDelta(keys.globalDaily, deltaUsd, DAILY_BUCKET_TTL_SEC, nowMs),
        this.persistence.addBucketDelta(keys.globalHourly, deltaUsd, HOURLY_BUCKET_TTL_SEC, nowMs),
        keys.userDaily
          ? this.persistence.addBucketDelta(keys.userDaily, deltaUsd, DAILY_BUCKET_TTL_SEC, nowMs)
          : Promise.resolve(0),
        keys.userHourly
          ? this.persistence.addBucketDelta(keys.userHourly, deltaUsd, HOURLY_BUCKET_TTL_SEC, nowMs)
          : Promise.resolve(0),
      ])
    } else {
      const snap = await this.getSpend({ actorId, date })
      globalDailyUsd = snap.globalDailyUsd
      globalHourlyUsd = snap.globalHourlyUsd
      userDailyUsd = snap.userDailyUsd
      userHourlyUsd = snap.userHourlyUsd
    }

    return {
      recorded: true,
      deduplicated: false,
      deltaUsd,
      snapshot: {
        globalDailyUsd,
        globalHourlyUsd,
        userDailyUsd,
        userHourlyUsd,
        dailyWindowKey,
        hourlyWindowKey,
      },
    }
  }
}

// ============================================================================
// Shared Metering Engine
// ============================================================================

export interface AiMeterCallContext {
  sdk: 'openai' | 'anthropic' | 'vercel-ai'
  method: string
  model: string
  params?: Record<string, unknown>
}

export interface AiMeterUsageEvent {
  actorId: string
  feature: string
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  costUsd: number
  costEstimated: boolean
  pricingSource: PricingSource
  latencyMs: number
  ok: boolean
  errorCode: string | null
  operationId: string
  attemptId: string
  occurredAt: string
  record: DashboardUsageCostRecord
}

export interface AiMeterOptions {
  /** Pre-configured Console usage-cost forwarder. */
  forwarder?: DashboardUsageCostForwarder
  /** Inline Console forwarder config (auto-creates `createDashboardUsageCostForwarder`). */
  dashboard?: DashboardUsageCostForwarderOptions
  projectId?: string
  env?: TargetEnv
  actorId?: string | ((ctx: AiMeterCallContext) => string | Promise<string>)
  feature?: string | ((ctx: AiMeterCallContext) => string | Promise<string>)
  provider?: string
  defaultModel?: string
  pricing?: Record<string, ModelTokenPricing>
  fallbackPricing?: ModelTokenPricing | null
  /** Optional distributed budget breaker checked before each call and settled afterwards. */
  costBreaker?: DistributedCostBreaker
  /** Pre-flight cost estimate in USD passed to `costBreaker.checkAndReserve` (default: `0`). */
  estimatedCostUsd?: number | ((ctx: AiMeterCallContext) => number)
  /** Cloudflare Workers ExecutionContext (`ctx.waitUntil`) for non-blocking reporting. */
  executionContext?: EdgeExecutionContextLike | (() => EdgeExecutionContextLike | undefined)
  isQa?: boolean
  trafficClass?: UsageTrafficClass
  onUsage?: (event: AiMeterUsageEvent) => void | Promise<void>
  onError?: (err: unknown) => void
  now?: () => number
  generateId?: () => string
}

interface ResolvedMeterRuntime {
  forwarder?: DashboardUsageCostForwarder
  projectId: string
  env: TargetEnv
  now: () => number
  generateId: () => string
}

function resolveMeterRuntime(opts: AiMeterOptions): ResolvedMeterRuntime {
  const forwarder =
    opts.forwarder ??
    (opts.dashboard ? createDashboardUsageCostForwarder(opts.dashboard) : undefined)
  return {
    forwarder,
    projectId: opts.projectId ?? opts.dashboard?.projectId ?? 'default',
    env: opts.env ?? opts.dashboard?.env ?? 'production',
    now: opts.now ?? (() => Date.now()),
    generateId: opts.generateId ?? (() => crypto.randomUUID()),
  }
}

async function resolveDynamicString(
  val: string | ((ctx: AiMeterCallContext) => string | Promise<string>) | undefined,
  ctx: AiMeterCallContext,
  fallback: string,
): Promise<string> {
  if (typeof val === 'function') {
    const resolved = await val(ctx)
    return resolved?.trim() || fallback
  }
  return val?.trim() || fallback
}

function resolveExecutionContext(
  ec: AiMeterOptions['executionContext'],
): EdgeExecutionContextLike | undefined {
  if (typeof ec === 'function') return ec()
  return ec
}

function extractErrorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const obj = err as { code?: unknown; status?: unknown; name?: unknown }
    if (typeof obj.code === 'string' && obj.code.trim()) return obj.code.trim()
    if (typeof obj.status === 'number') return `HTTP_${obj.status}`
    if (typeof obj.name === 'string' && obj.name.trim()) return obj.name.trim()
  }
  return 'UPSTREAM_ERROR'
}

async function emitMeteredUsage(params: {
  opts: AiMeterOptions
  runtime: ResolvedMeterRuntime
  actorId: string
  feature: string
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  upstreamCostUsd?: number
  latencyMs: number
  ok: boolean
  errorCode: string | null
  operationId: string
  attemptId: string
  reservation?: CostReservationHandle
}): Promise<AiMeterUsageEvent> {
  const { opts, runtime } = params
  const costCalc = estimateAiUsageCostUsd({
    model: params.model,
    provider: params.provider,
    inputTokens: params.inputTokens,
    outputTokens: params.outputTokens,
    pricing: opts.pricing,
    fallbackPricing: opts.fallbackPricing,
    upstreamCostUsd: params.upstreamCostUsd,
  })

  if (params.reservation) {
    try {
      if (!params.ok && costCalc.costUsd === 0) {
        await params.reservation.release()
      } else {
        await params.reservation.settle(costCalc.costUsd, params.attemptId)
      }
    } catch (err) {
      opts.onError?.(err)
    }
  } else if (opts.costBreaker && costCalc.costUsd > 0) {
    try {
      await opts.costBreaker.recordCost({
        actorId: params.actorId,
        costUsd: costCalc.costUsd,
        dedupKey: params.attemptId,
      })
    } catch (err) {
      opts.onError?.(err)
    }
  }

  const occurredAt = new Date(runtime.now()).toISOString()
  const record: DashboardUsageCostRecord = {
    project_id: runtime.projectId,
    env: runtime.env,
    operation_id: params.operationId,
    attempt_id: params.attemptId,
    actor_key: params.actorId,
    feature: params.feature,
    provider: params.provider,
    model: costCalc.model,
    tokens_in: costCalc.inputTokens,
    tokens_out: costCalc.outputTokens,
    cost_usd: costCalc.costUsd,
    latency_ms: Math.max(0, Math.round(params.latencyMs)),
    ok: params.ok,
    error_code: params.errorCode,
    schema_ok: params.ok,
    guardrail_passed: true,
    occurred_at: occurredAt,
    ...(opts.isQa !== undefined ? { is_qa: opts.isQa } : {}),
    ...(opts.trafficClass !== undefined ? { traffic_class: opts.trafficClass } : {}),
  }

  const event: AiMeterUsageEvent = {
    actorId: params.actorId,
    feature: params.feature,
    provider: params.provider,
    model: costCalc.model,
    inputTokens: costCalc.inputTokens,
    outputTokens: costCalc.outputTokens,
    costUsd: costCalc.costUsd,
    costEstimated: costCalc.costEstimated,
    pricingSource: costCalc.pricingSource,
    latencyMs: record.latency_ms,
    ok: params.ok,
    errorCode: params.errorCode,
    operationId: params.operationId,
    attemptId: params.attemptId,
    occurredAt,
    record,
  }

  if (runtime.forwarder) {
    const ec = resolveExecutionContext(opts.executionContext)
    const forwardPromise = ec
      ? runtime.forwarder.forwardInBackground(ec, [record])
      : runtime.forwarder.forward([record])
    try {
      await forwardPromise
    } catch (err) {
      opts.onError?.(err)
    }
  }

  if (opts.onUsage) {
    try {
      await opts.onUsage(event)
    } catch (err) {
      opts.onError?.(err)
    }
  }

  return event
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof (value as Record<symbol, unknown>)[Symbol.asyncIterator] === 'function'
  )
}

function extractOpenAiUsageFields(raw: unknown): {
  inputTokens: number
  outputTokens: number
  upstreamCostUsd?: number
  found: boolean
} {
  if (!raw || typeof raw !== 'object') {
    return { inputTokens: 0, outputTokens: 0, found: false }
  }
  const u = raw as Record<string, unknown>
  const hasInput =
    typeof u.prompt_tokens === 'number' || typeof u.input_tokens === 'number'
  const hasOutput =
    typeof u.completion_tokens === 'number' || typeof u.output_tokens === 'number'
  const inputTokens = toNonNegativeInt(u.prompt_tokens ?? u.input_tokens)
  const outputTokens = toNonNegativeInt(u.completion_tokens ?? u.output_tokens)
  const upstreamCostUsd =
    typeof u.cost === 'number' && Number.isFinite(u.cost)
      ? u.cost
      : typeof u.cost_usd === 'number' && Number.isFinite(u.cost_usd)
        ? u.cost_usd
        : undefined
  return {
    inputTokens,
    outputTokens,
    upstreamCostUsd,
    found: hasInput || hasOutput || upstreamCostUsd !== undefined,
  }
}

function extractAnthropicUsageFields(raw: unknown): {
  inputTokens: number
  outputTokens: number
  found: boolean
} {
  if (!raw || typeof raw !== 'object') {
    return { inputTokens: 0, outputTokens: 0, found: false }
  }
  const u = raw as Record<string, unknown>
  const hasInput = typeof u.input_tokens === 'number'
  const hasOutput = typeof u.output_tokens === 'number'
  const inputTokens =
    toNonNegativeInt(u.input_tokens) +
    toNonNegativeInt(u.cache_creation_input_tokens) +
    toNonNegativeInt(u.cache_read_input_tokens)
  const outputTokens = toNonNegativeInt(u.output_tokens)
  return { inputTokens, outputTokens, found: hasInput || hasOutput }
}

// ============================================================================
// 1. OpenAI Drop-in Wrapper (`chat.completions.create` + `responses.create`)
// ============================================================================

export interface OpenAIClientLike {
  chat?: {
    completions?: {
      create: (...args: any[]) => any
    }
  }
  responses?: {
    create: (...args: any[]) => any
  }
  [key: string]: unknown
}

export interface WrapOpenAIClientOptions extends AiMeterOptions {
  /**
   * When `true` and `params.stream === true` on `chat.completions.create`,
   * injects `stream_options: { include_usage: true }` if not already set.
   * Default: `false` (non-mutating).
   */
  includeStreamUsage?: boolean
}

function wrapAsyncIterableStream<TStream extends AsyncIterable<any>>(
  stream: TStream,
  hooks: {
    onChunk: (chunk: unknown) => void
    onFinalize: (ok: boolean, errorCode: string | null) => Promise<void>
  },
): TStream {
  let finalized = false
  const finalizeOnce = async (ok: boolean, errorCode: string | null): Promise<void> => {
    if (finalized) return
    finalized = true
    await hooks.onFinalize(ok, errorCode)
  }

  return new Proxy(stream, {
    get(target, prop, receiver) {
      if (prop === Symbol.asyncIterator) {
        return function wrappedAsyncIterator() {
          const innerIterator = target[Symbol.asyncIterator]()
          return {
            async next() {
              try {
                const step = await innerIterator.next()
                if (step.done) {
                  await finalizeOnce(true, null)
                } else {
                  hooks.onChunk(step.value)
                }
                return step
              } catch (err) {
                await finalizeOnce(false, extractErrorCode(err))
                throw err
              }
            },
            async return(value?: unknown) {
              await finalizeOnce(true, null)
              if (typeof innerIterator.return === 'function') {
                return innerIterator.return(value)
              }
              return { done: true as const, value }
            },
            async throw(err?: unknown) {
              await finalizeOnce(false, extractErrorCode(err))
              if (typeof innerIterator.throw === 'function') {
                return innerIterator.throw(err)
              }
              throw err
            },
            [Symbol.asyncIterator]() {
              return this
            },
          }
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export function wrapOpenAIClient<T extends OpenAIClientLike>(
  client: T,
  opts: WrapOpenAIClientOptions = {},
): T {
  const runtime = resolveMeterRuntime(opts)
  const provider = opts.provider ?? 'openai'

  const wrapCreateMethod = (
    targetObj: object,
    originalFn: (...args: any[]) => any,
    methodName: 'chat.completions.create' | 'responses.create',
  ) => {
    return async function meteredOpenAiCreate(
      params: Record<string, unknown> = {},
      ...rest: unknown[]
    ) {
      const requestedModel =
        (typeof params?.model === 'string' && params.model.trim()) ||
        opts.defaultModel ||
        'unknown'
      const callCtx: AiMeterCallContext = {
        sdk: 'openai',
        method: methodName,
        model: requestedModel,
        params,
      }
      const [actorId, feature] = await Promise.all([
        resolveDynamicString(opts.actorId, callCtx, 'anon:unknown'),
        resolveDynamicString(opts.feature, callCtx, methodName),
      ])

      const operationId = runtime.generateId()
      const attemptId = `${operationId}:1`
      let reservation: CostReservationHandle | undefined

      if (opts.costBreaker) {
        const estimated =
          typeof opts.estimatedCostUsd === 'function'
            ? opts.estimatedCostUsd(callCtx)
            : (opts.estimatedCostUsd ?? 0)
        reservation = await opts.costBreaker.checkAndReserve({
          actorId,
          estimatedCostUsd: estimated,
          reservationId: attemptId,
        })
      }

      let effectiveParams = params
      if (
        methodName === 'chat.completions.create' &&
        opts.includeStreamUsage === true &&
        params?.stream === true &&
        params.stream_options === undefined
      ) {
        effectiveParams = { ...params, stream_options: { include_usage: true } }
      }

      const startMs = runtime.now()
      let result: unknown
      try {
        result = await originalFn.call(targetObj, effectiveParams, ...rest)
      } catch (err) {
        await emitMeteredUsage({
          opts,
          runtime,
          actorId,
          feature,
          provider,
          model: requestedModel,
          inputTokens: 0,
          outputTokens: 0,
          latencyMs: runtime.now() - startMs,
          ok: false,
          errorCode: extractErrorCode(err),
          operationId,
          attemptId,
          reservation,
        })
        throw err
      }

      if (isAsyncIterable(result)) {
        let resolvedModel = requestedModel
        let inputTokens = 0
        let outputTokens = 0
        let upstreamCostUsd: number | undefined

        return wrapAsyncIterableStream(result, {
          onChunk(chunk) {
            if (!chunk || typeof chunk !== 'object') return
            const obj = chunk as Record<string, unknown>
            if (typeof obj.model === 'string' && obj.model.trim()) {
              resolvedModel = obj.model.trim()
            }
            const directUsage = extractOpenAiUsageFields(obj.usage)
            if (directUsage.found) {
              inputTokens = directUsage.inputTokens
              outputTokens = directUsage.outputTokens
              if (directUsage.upstreamCostUsd !== undefined) {
                upstreamCostUsd = directUsage.upstreamCostUsd
              }
            }
            // Responses API streaming `response.completed` carries `event.response.usage`
            if (obj.response && typeof obj.response === 'object') {
              const resp = obj.response as Record<string, unknown>
              if (typeof resp.model === 'string' && resp.model.trim()) {
                resolvedModel = resp.model.trim()
              }
              const nestedUsage = extractOpenAiUsageFields(resp.usage)
              if (nestedUsage.found) {
                inputTokens = nestedUsage.inputTokens
                outputTokens = nestedUsage.outputTokens
                if (nestedUsage.upstreamCostUsd !== undefined) {
                  upstreamCostUsd = nestedUsage.upstreamCostUsd
                }
              }
            }
          },
          async onFinalize(ok, errorCode) {
            await emitMeteredUsage({
              opts,
              runtime,
              actorId,
              feature,
              provider,
              model: resolvedModel,
              inputTokens,
              outputTokens,
              upstreamCostUsd,
              latencyMs: runtime.now() - startMs,
              ok,
              errorCode,
              operationId,
              attemptId,
              reservation,
            })
          },
        })
      }

      const resObj = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>
      const resolvedModel =
        (typeof resObj.model === 'string' && resObj.model.trim()) || requestedModel
      const usage = extractOpenAiUsageFields(resObj.usage)

      await emitMeteredUsage({
        opts,
        runtime,
        actorId,
        feature,
        provider,
        model: resolvedModel,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        upstreamCostUsd: usage.upstreamCostUsd,
        latencyMs: runtime.now() - startMs,
        ok: true,
        errorCode: null,
        operationId,
        attemptId,
        reservation,
      })

      return result
    }
  }

  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'chat' && target.chat && typeof target.chat === 'object') {
        const chatTarget = target.chat
        return new Proxy(chatTarget, {
          get(cTarget, cProp, cReceiver) {
            if (
              cProp === 'completions' &&
              cTarget.completions &&
              typeof cTarget.completions === 'object'
            ) {
              const compTarget = cTarget.completions
              return new Proxy(compTarget, {
                get(comp, compProp, compReceiver) {
                  if (compProp === 'create' && typeof comp.create === 'function') {
                    return wrapCreateMethod(comp, comp.create, 'chat.completions.create')
                  }
                  const v = Reflect.get(comp, compProp, compReceiver)
                  return typeof v === 'function' ? v.bind(comp) : v
                },
              })
            }
            const v = Reflect.get(cTarget, cProp, cReceiver)
            return typeof v === 'function' ? v.bind(cTarget) : v
          },
        })
      }
      if (prop === 'responses' && target.responses && typeof target.responses === 'object') {
        const respTarget = target.responses
        return new Proxy(respTarget, {
          get(rTarget, rProp, rReceiver) {
            if (rProp === 'create' && typeof rTarget.create === 'function') {
              return wrapCreateMethod(rTarget, rTarget.create, 'responses.create')
            }
            const v = Reflect.get(rTarget, rProp, rReceiver)
            return typeof v === 'function' ? v.bind(rTarget) : v
          },
        })
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

// ============================================================================
// 2. Anthropic Drop-in Wrapper (`messages.create`)
// ============================================================================

export interface AnthropicClientLike {
  messages?: {
    create: (...args: any[]) => any
  }
  [key: string]: unknown
}

export function wrapAnthropicClient<T extends AnthropicClientLike>(
  client: T,
  opts: AiMeterOptions = {},
): T {
  const runtime = resolveMeterRuntime(opts)
  const provider = opts.provider ?? 'anthropic'

  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'messages' && target.messages && typeof target.messages === 'object') {
        const messagesTarget = target.messages
        return new Proxy(messagesTarget, {
          get(mTarget, mProp, mReceiver) {
            if (mProp === 'create' && typeof mTarget.create === 'function') {
              const originalCreate = mTarget.create
              return async function meteredAnthropicCreate(
                params: Record<string, unknown> = {},
                ...rest: unknown[]
              ) {
                const requestedModel =
                  (typeof params?.model === 'string' && params.model.trim()) ||
                  opts.defaultModel ||
                  'unknown'
                const callCtx: AiMeterCallContext = {
                  sdk: 'anthropic',
                  method: 'messages.create',
                  model: requestedModel,
                  params,
                }
                const [actorId, feature] = await Promise.all([
                  resolveDynamicString(opts.actorId, callCtx, 'anon:unknown'),
                  resolveDynamicString(opts.feature, callCtx, 'messages.create'),
                ])

                const operationId = runtime.generateId()
                const attemptId = `${operationId}:1`
                let reservation: CostReservationHandle | undefined

                if (opts.costBreaker) {
                  const estimated =
                    typeof opts.estimatedCostUsd === 'function'
                      ? opts.estimatedCostUsd(callCtx)
                      : (opts.estimatedCostUsd ?? 0)
                  reservation = await opts.costBreaker.checkAndReserve({
                    actorId,
                    estimatedCostUsd: estimated,
                    reservationId: attemptId,
                  })
                }

                const startMs = runtime.now()
                let result: unknown
                try {
                  result = await originalCreate.call(mTarget, params, ...rest)
                } catch (err) {
                  await emitMeteredUsage({
                    opts,
                    runtime,
                    actorId,
                    feature,
                    provider,
                    model: requestedModel,
                    inputTokens: 0,
                    outputTokens: 0,
                    latencyMs: runtime.now() - startMs,
                    ok: false,
                    errorCode: extractErrorCode(err),
                    operationId,
                    attemptId,
                    reservation,
                  })
                  throw err
                }

                if (isAsyncIterable(result)) {
                  let resolvedModel = requestedModel
                  let inputTokens = 0
                  let outputTokens = 0

                  return wrapAsyncIterableStream(result, {
                    onChunk(chunk) {
                      if (!chunk || typeof chunk !== 'object') return
                      const ev = chunk as Record<string, unknown>
                      if (ev.type === 'message_start' && ev.message && typeof ev.message === 'object') {
                        const msg = ev.message as Record<string, unknown>
                        if (typeof msg.model === 'string' && msg.model.trim()) {
                          resolvedModel = msg.model.trim()
                        }
                        const startUsage = extractAnthropicUsageFields(msg.usage)
                        if (startUsage.found) {
                          inputTokens = Math.max(inputTokens, startUsage.inputTokens)
                          outputTokens = Math.max(outputTokens, startUsage.outputTokens)
                        }
                      } else if (ev.usage && typeof ev.usage === 'object') {
                        const deltaUsage = extractAnthropicUsageFields(ev.usage)
                        if (deltaUsage.found) {
                          if (deltaUsage.inputTokens > 0) {
                            inputTokens = Math.max(inputTokens, deltaUsage.inputTokens)
                          }
                          if (deltaUsage.outputTokens > 0) {
                            outputTokens = Math.max(outputTokens, deltaUsage.outputTokens)
                          }
                        }
                      }
                    },
                    async onFinalize(ok, errorCode) {
                      await emitMeteredUsage({
                        opts,
                        runtime,
                        actorId,
                        feature,
                        provider,
                        model: resolvedModel,
                        inputTokens,
                        outputTokens,
                        latencyMs: runtime.now() - startMs,
                        ok,
                        errorCode,
                        operationId,
                        attemptId,
                        reservation,
                      })
                    },
                  })
                }

                const resObj = (
                  result && typeof result === 'object' ? result : {}
                ) as Record<string, unknown>
                const resolvedModel =
                  (typeof resObj.model === 'string' && resObj.model.trim()) || requestedModel
                const usage = extractAnthropicUsageFields(resObj.usage)

                await emitMeteredUsage({
                  opts,
                  runtime,
                  actorId,
                  feature,
                  provider,
                  model: resolvedModel,
                  inputTokens: usage.inputTokens,
                  outputTokens: usage.outputTokens,
                  latencyMs: runtime.now() - startMs,
                  ok: true,
                  errorCode: null,
                  operationId,
                  attemptId,
                  reservation,
                })

                return result
              }
            }
            const v = Reflect.get(mTarget, mProp, mReceiver)
            return typeof v === 'function' ? v.bind(mTarget) : v
          },
        })
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

// ============================================================================
// 3. Vercel AI SDK v4 / v5 LanguageModelMiddleware (`wrapGenerate` + `wrapStream`)
// ============================================================================

export interface VercelAiModelLike {
  readonly modelId?: string
  readonly provider?: string
}

export interface VercelAiWrapGenerateArgs<TResult = any, TParams = any> {
  doGenerate: () => Promise<TResult>
  doStream?: () => Promise<any>
  params: TParams
  model?: VercelAiModelLike
}

export interface VercelAiWrapStreamArgs<
  TResult extends { stream: ReadableStream<any> } = { stream: ReadableStream<any> },
  TParams = any,
> {
  doGenerate?: () => Promise<any>
  doStream: () => Promise<TResult>
  params: TParams
  model?: VercelAiModelLike
}

export interface VercelAiLanguageModelMiddleware {
  readonly specificationVersion?: 'v3'
  wrapGenerate: <TResult = any, TParams = any>(
    args: VercelAiWrapGenerateArgs<TResult, TParams>,
  ) => Promise<TResult>
  wrapStream: <
    TResult extends { stream: ReadableStream<any> } = { stream: ReadableStream<any> },
    TParams = any,
  >(
    args: VercelAiWrapStreamArgs<TResult, TParams>,
  ) => Promise<TResult>
}

function readVercelTokenCount(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value)
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    if (typeof obj.total === 'number' && Number.isFinite(obj.total) && obj.total >= 0) {
      return Math.floor(obj.total)
    }
    const noCache = toNonNegativeInt(obj.noCache)
    const cacheRead = toNonNegativeInt(obj.cacheRead)
    const cacheWrite = toNonNegativeInt(obj.cacheWrite)
    const text = toNonNegativeInt(obj.text)
    const reasoning = toNonNegativeInt(obj.reasoning)
    return noCache + cacheRead + cacheWrite + text + reasoning
  }
  return 0
}

function extractVercelUsage(raw: unknown): {
  inputTokens: number
  outputTokens: number
  found: boolean
} {
  if (!raw || typeof raw !== 'object') {
    return { inputTokens: 0, outputTokens: 0, found: false }
  }
  const u = raw as Record<string, unknown>
  // v4: { promptTokens, completionTokens }; v5: { inputTokens, outputTokens }
  const rawIn = u.inputTokens ?? u.promptTokens
  const rawOut = u.outputTokens ?? u.completionTokens
  const found = rawIn !== undefined || rawOut !== undefined
  return {
    inputTokens: readVercelTokenCount(rawIn),
    outputTokens: readVercelTokenCount(rawOut),
    found,
  }
}

export function createVercelAiMeterMiddleware(
  opts: AiMeterOptions = {},
): VercelAiLanguageModelMiddleware {
  const runtime = resolveMeterRuntime(opts)

  return {
    async wrapGenerate({ doGenerate, params, model }) {
      const requestedModel = model?.modelId?.trim() || opts.defaultModel || 'unknown'
      const provider = opts.provider ?? model?.provider?.trim() ?? 'vercel-ai'
      const callCtx: AiMeterCallContext = {
        sdk: 'vercel-ai',
        method: 'wrapGenerate',
        model: requestedModel,
        params: params && typeof params === 'object' ? (params as Record<string, unknown>) : undefined,
      }
      const [actorId, feature] = await Promise.all([
        resolveDynamicString(opts.actorId, callCtx, 'anon:unknown'),
        resolveDynamicString(opts.feature, callCtx, 'ai_generate'),
      ])

      const operationId = runtime.generateId()
      const attemptId = `${operationId}:1`
      let reservation: CostReservationHandle | undefined

      if (opts.costBreaker) {
        const estimated =
          typeof opts.estimatedCostUsd === 'function'
            ? opts.estimatedCostUsd(callCtx)
            : (opts.estimatedCostUsd ?? 0)
        reservation = await opts.costBreaker.checkAndReserve({
          actorId,
          estimatedCostUsd: estimated,
          reservationId: attemptId,
        })
      }

      const startMs = runtime.now()
      try {
        const result = await doGenerate()
        const resObj = (
          result && typeof result === 'object' ? result : {}
        ) as Record<string, unknown>
        const respObj =
          resObj.response && typeof resObj.response === 'object'
            ? (resObj.response as Record<string, unknown>)
            : undefined
        const resolvedModel =
          (typeof respObj?.modelId === 'string' && respObj.modelId.trim()) || requestedModel
        const usage = extractVercelUsage(resObj.usage)

        await emitMeteredUsage({
          opts,
          runtime,
          actorId,
          feature,
          provider,
          model: resolvedModel,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          latencyMs: runtime.now() - startMs,
          ok: true,
          errorCode: null,
          operationId,
          attemptId,
          reservation,
        })

        return result
      } catch (err) {
        await emitMeteredUsage({
          opts,
          runtime,
          actorId,
          feature,
          provider,
          model: requestedModel,
          inputTokens: 0,
          outputTokens: 0,
          latencyMs: runtime.now() - startMs,
          ok: false,
          errorCode: extractErrorCode(err),
          operationId,
          attemptId,
          reservation,
        })
        throw err
      }
    },

    async wrapStream({ doStream, params, model }) {
      const requestedModel = model?.modelId?.trim() || opts.defaultModel || 'unknown'
      const provider = opts.provider ?? model?.provider?.trim() ?? 'vercel-ai'
      const callCtx: AiMeterCallContext = {
        sdk: 'vercel-ai',
        method: 'wrapStream',
        model: requestedModel,
        params: params && typeof params === 'object' ? (params as Record<string, unknown>) : undefined,
      }
      const [actorId, feature] = await Promise.all([
        resolveDynamicString(opts.actorId, callCtx, 'anon:unknown'),
        resolveDynamicString(opts.feature, callCtx, 'ai_stream'),
      ])

      const operationId = runtime.generateId()
      const attemptId = `${operationId}:1`
      let reservation: CostReservationHandle | undefined

      if (opts.costBreaker) {
        const estimated =
          typeof opts.estimatedCostUsd === 'function'
            ? opts.estimatedCostUsd(callCtx)
            : (opts.estimatedCostUsd ?? 0)
        reservation = await opts.costBreaker.checkAndReserve({
          actorId,
          estimatedCostUsd: estimated,
          reservationId: attemptId,
        })
      }

      const startMs = runtime.now()
      let result: { stream: ReadableStream<any>; [key: string]: unknown }
      try {
        result = await doStream()
      } catch (err) {
        await emitMeteredUsage({
          opts,
          runtime,
          actorId,
          feature,
          provider,
          model: requestedModel,
          inputTokens: 0,
          outputTokens: 0,
          latencyMs: runtime.now() - startMs,
          ok: false,
          errorCode: extractErrorCode(err),
          operationId,
          attemptId,
          reservation,
        })
        throw err
      }

      let resolvedModel = requestedModel
      let inputTokens = 0
      let outputTokens = 0
      let streamErrorCode: string | null = null
      let finalized = false

      const finalizeOnce = async (ok: boolean, errorCode: string | null): Promise<void> => {
        if (finalized) return
        finalized = true
        await emitMeteredUsage({
          opts,
          runtime,
          actorId,
          feature,
          provider,
          model: resolvedModel,
          inputTokens,
          outputTokens,
          latencyMs: runtime.now() - startMs,
          ok,
          errorCode,
          operationId,
          attemptId,
          reservation,
        })
      }

      const transform = new TransformStream<any, any>({
        transform(chunk, controller) {
          if (chunk && typeof chunk === 'object') {
            const obj = chunk as Record<string, unknown>
            if (
              obj.type === 'response-metadata' &&
              typeof obj.modelId === 'string' &&
              obj.modelId.trim()
            ) {
              resolvedModel = obj.modelId.trim()
            } else if (obj.type === 'finish') {
              const usage = extractVercelUsage(obj.usage)
              if (usage.found) {
                inputTokens = usage.inputTokens
                outputTokens = usage.outputTokens
              }
            } else if (obj.type === 'error') {
              streamErrorCode = extractErrorCode(obj.error ?? obj)
            }
          }
          controller.enqueue(chunk)
        },
        async flush() {
          await finalizeOnce(streamErrorCode === null, streamErrorCode)
        },
      })

      return {
        ...result,
        stream: result.stream.pipeThrough(transform),
      } as typeof result & any
    },
  }
}
