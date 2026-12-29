import { AisaasError, UsageCostRecord, UsageCostRecordSchema } from '@aisaaskit/core'
import type { SqlDatabaseAdapter, SqlDialect } from './adapters.js'

export type ReservationStatus = 'reserved' | 'settled' | 'released' | 'pending_reconcile'

export interface QuotaBalance {
  actorKey: string
  feature: string
  limit: number
  used: number
  reserved: number
}

export interface QuotaReservation {
  operationId: string
  actorKey: string
  feature: string
  amount: number
  status: ReservationStatus
  createdAtMs: number
  expiresAtMs: number
  reason?: string
}

export interface ReserveQuotaInput {
  operationId: string
  actorKey: string
  feature: string
  amount: number
  ttlMs?: number
  nowMs?: number
}

export interface QuotaLedgerStore {
  setLimit(actorKey: string, feature: string, limit: number): Promise<void>
  getBalance(actorKey: string, feature: string): Promise<QuotaBalance | null>
  getReservation(operationId: string): Promise<QuotaReservation | null>
  reserveAtomic(input: Required<ReserveQuotaInput>): Promise<QuotaReservation>
  transitionAtomic(
    operationId: string,
    target: Exclude<ReservationStatus, 'reserved'>,
    reason?: string,
  ): Promise<QuotaReservation>
  reclaimExpired(nowMs: number): Promise<QuotaReservation[]>
}

/**
 * Minimal D1 / node:sqlite compatible SQL executor interface.
 * Lets production Workers pass a D1 adapter and tests pass `node:sqlite` `DatabaseSync`.
 */
export interface SqlExecutor {
  exec(sql: string): Promise<void> | void
  run(sql: string, params?: readonly unknown[]): Promise<{ changes: number }> | { changes: number }
  get<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<T | undefined> | T | undefined
  all<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<T[]> | T[]
}

export type SqlQuotaLedgerBackend = SqlExecutor | SqlDatabaseAdapter

function isSqlDatabaseAdapter(sql: SqlQuotaLedgerBackend): sql is SqlDatabaseAdapter {
  return (
    typeof (sql as SqlDatabaseAdapter).query === 'function' &&
    typeof (sql as SqlDatabaseAdapter).first === 'function' &&
    typeof (sql as SqlDatabaseAdapter).run === 'function'
  )
}

/**
 * Builds idempotent DDL statements for `SqlQuotaLedgerStore` compatible with
 * Cloudflare D1 / SQLite (default), PostgreSQL (`BIGINT` timestamps), and MySQL (`VARCHAR(255)` PKs).
 */
export function buildQuotaLedgerSchemaStatements(
  dialect: SqlDialect = 'sqlite',
): readonly string[] {
  const pkType = dialect === 'mysql' ? 'VARCHAR(255)' : 'TEXT'
  const tsType = dialect === 'sqlite' ? 'INTEGER' : 'BIGINT'
  return [
    `CREATE TABLE IF NOT EXISTS quota_balances (
  actor_key ${pkType} NOT NULL,
  feature ${pkType} NOT NULL,
  limit_amount INTEGER NOT NULL,
  used_amount INTEGER NOT NULL DEFAULT 0,
  reserved_amount INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (actor_key, feature)
)`,
    `CREATE TABLE IF NOT EXISTS quota_reservations (
  operation_id ${pkType} PRIMARY KEY,
  actor_key ${pkType} NOT NULL,
  feature ${pkType} NOT NULL,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at_ms ${tsType} NOT NULL,
  expires_at_ms ${tsType} NOT NULL,
  reason TEXT
)`,
  ]
}

export const QUOTA_LEDGER_SQL_SCHEMA = `
CREATE TABLE IF NOT EXISTS quota_balances (
  actor_key TEXT NOT NULL,
  feature TEXT NOT NULL,
  limit_amount INTEGER NOT NULL,
  used_amount INTEGER NOT NULL DEFAULT 0,
  reserved_amount INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (actor_key, feature)
);
CREATE TABLE IF NOT EXISTS quota_reservations (
  operation_id TEXT PRIMARY KEY,
  actor_key TEXT NOT NULL,
  feature TEXT NOT NULL,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  reason TEXT
);
`

export class SqlQuotaLedgerStore implements QuotaLedgerStore {
  private readonly sql: SqlExecutor
  private readonly adapter: SqlDatabaseAdapter | null
  private readonly dialect: SqlDialect

  constructor(sql: SqlQuotaLedgerBackend) {
    if (isSqlDatabaseAdapter(sql)) {
      this.adapter = sql
      this.dialect = sql.dialect ?? 'sqlite'
      this.sql = {
        async exec(schemaSql: string) {
          await sql.run(schemaSql)
        },
        run(query: string, params?: readonly unknown[]) {
          return sql.run(query, params)
        },
        async get<T = Record<string, unknown>>(query: string, params?: readonly unknown[]) {
          const row = await sql.first<T>(query, params)
          return row ?? undefined
        },
        all<T = Record<string, unknown>>(query: string, params?: readonly unknown[]) {
          return sql.query<T>(query, params)
        },
      }
    } else {
      this.adapter = null
      this.dialect = 'sqlite'
      this.sql = sql
    }
  }

  async init(): Promise<void> {
    if (this.adapter) {
      for (const stmt of buildQuotaLedgerSchemaStatements(this.dialect)) {
        await this.adapter.run(stmt)
      }
      return
    }
    await this.sql.exec(QUOTA_LEDGER_SQL_SCHEMA)
  }

  async setLimit(actorKey: string, feature: string, limit: number): Promise<void> {
    const upsertSql =
      this.dialect === 'mysql'
        ? `INSERT INTO quota_balances (actor_key, feature, limit_amount, used_amount, reserved_amount)
       VALUES (?, ?, ?, 0, 0) AS new_row
       ON DUPLICATE KEY UPDATE limit_amount = new_row.limit_amount`
        : `INSERT INTO quota_balances (actor_key, feature, limit_amount, used_amount, reserved_amount)
       VALUES (?, ?, ?, 0, 0)
       ON CONFLICT(actor_key, feature) DO UPDATE SET limit_amount = excluded.limit_amount`
    await this.sql.run(upsertSql, [actorKey, feature, limit])
  }

  async getBalance(actorKey: string, feature: string): Promise<QuotaBalance | null> {
    const row = await this.sql.get<{
      actor_key: string
      feature: string
      limit_amount: number | string | bigint
      used_amount: number | string | bigint
      reserved_amount: number | string | bigint
    }>(
      `SELECT actor_key, feature, limit_amount, used_amount, reserved_amount
       FROM quota_balances WHERE actor_key = ? AND feature = ?`,
      [actorKey, feature],
    )
    if (!row) return null
    return {
      actorKey: row.actor_key,
      feature: row.feature,
      limit: Number(row.limit_amount),
      used: Number(row.used_amount),
      reserved: Number(row.reserved_amount),
    }
  }

  async getReservation(operationId: string): Promise<QuotaReservation | null> {
    const row = await this.sql.get<{
      operation_id: string
      actor_key: string
      feature: string
      amount: number | string | bigint
      status: ReservationStatus
      created_at_ms: number | string | bigint
      expires_at_ms: number | string | bigint
      reason: string | null
    }>(`SELECT * FROM quota_reservations WHERE operation_id = ?`, [operationId])
    if (!row) return null
    return {
      operationId: row.operation_id,
      actorKey: row.actor_key,
      feature: row.feature,
      amount: Number(row.amount),
      status: row.status,
      createdAtMs: Number(row.created_at_ms),
      expiresAtMs: Number(row.expires_at_ms),
      ...(row.reason ? { reason: row.reason } : {}),
    }
  }

  private insertIgnoreReservationSql(): string {
    if (this.dialect === 'postgres') {
      return `INSERT INTO quota_reservations (operation_id, actor_key, feature, amount, status, created_at_ms, expires_at_ms)
              VALUES (?, ?, ?, ?, 'reserved', ?, ?)
              ON CONFLICT (operation_id) DO NOTHING`
    }
    if (this.dialect === 'mysql') {
      return `INSERT IGNORE INTO quota_reservations (operation_id, actor_key, feature, amount, status, created_at_ms, expires_at_ms)
              VALUES (?, ?, ?, ?, 'reserved', ?, ?)`
    }
    return `INSERT OR IGNORE INTO quota_reservations (operation_id, actor_key, feature, amount, status, created_at_ms, expires_at_ms)
            VALUES (?, ?, ?, ?, 'reserved', ?, ?)`
  }

  private conditionalInsertReservationSql(): string {
    if (this.dialect === 'postgres') {
      return `INSERT INTO quota_reservations
                (operation_id, actor_key, feature, amount, status, created_at_ms, expires_at_ms, reason)
              SELECT ?, actor_key, feature, ?, 'reserved', ?, ?, ?
              FROM quota_balances
              WHERE actor_key = ? AND feature = ?
                AND (limit_amount - used_amount - reserved_amount) >= ?
              ON CONFLICT (operation_id) DO NOTHING`
    }
    if (this.dialect === 'mysql') {
      return `INSERT IGNORE INTO quota_reservations
                (operation_id, actor_key, feature, amount, status, created_at_ms, expires_at_ms, reason)
              SELECT ?, actor_key, feature, ?, 'reserved', ?, ?, ?
              FROM quota_balances
              WHERE actor_key = ? AND feature = ?
                AND (limit_amount - used_amount - reserved_amount) >= ?`
    }
    return `INSERT OR IGNORE INTO quota_reservations
              (operation_id, actor_key, feature, amount, status, created_at_ms, expires_at_ms, reason)
            SELECT ?, actor_key, feature, ?, 'reserved', ?, ?, ?
            FROM quota_balances
            WHERE actor_key = ? AND feature = ?
              AND (limit_amount - used_amount - reserved_amount) >= ?`
  }

  async reserveAtomic(input: Required<ReserveQuotaInput>): Promise<QuotaReservation> {
    const existing = await this.getReservation(input.operationId)
    if (existing) {
      return existing
    }

    const expiresAtMs = input.nowMs + input.ttlMs

    if (this.adapter && typeof this.adapter.batch === 'function') {
      const claimToken = `__claim:${crypto.randomUUID()}`
      const needsRowLock = this.dialect === 'postgres' || this.dialect === 'mysql'
      const batchStatements = [
        ...(needsRowLock
          ? [
              {
                sql: `SELECT 1 FROM quota_balances WHERE actor_key = ? AND feature = ? FOR UPDATE`,
                params: [input.actorKey, input.feature],
              },
            ]
          : []),
        {
          sql: this.conditionalInsertReservationSql(),
          params: [
            input.operationId,
            input.amount,
            input.nowMs,
            expiresAtMs,
            claimToken,
            input.actorKey,
            input.feature,
            input.amount,
          ],
        },
        {
          sql: `UPDATE quota_balances
                SET reserved_amount = reserved_amount + ?
                WHERE actor_key = ? AND feature = ?
                  AND (limit_amount - used_amount - reserved_amount) >= ?
                  AND EXISTS (
                    SELECT 1 FROM quota_reservations
                    WHERE operation_id = ? AND reason = ?
                  )`,
          params: [
            input.amount,
            input.actorKey,
            input.feature,
            input.amount,
            input.operationId,
            claimToken,
          ],
        },
        {
          sql: `UPDATE quota_reservations
                SET reason = NULL
                WHERE operation_id = ? AND reason = ?`,
          params: [input.operationId, claimToken],
        },
      ]

      const batchRes = await this.adapter.batch(batchStatements)
      const offset = needsRowLock ? 1 : 0
      const insertRes = batchRes[offset]
      const updateRes = batchRes[offset + 1]

      if ((insertRes?.changes ?? 0) === 0 || (updateRes?.changes ?? 0) === 0) {
        if ((insertRes?.changes ?? 0) > 0 && (updateRes?.changes ?? 0) === 0) {
          await this.adapter.run(
            `DELETE FROM quota_reservations WHERE operation_id = ? AND status = 'reserved'`,
            [input.operationId],
          )
        } else if ((insertRes?.changes ?? 0) === 0 && (updateRes?.changes ?? 0) > 0) {
          await this.adapter.run(
            `UPDATE quota_balances SET reserved_amount = reserved_amount - ? WHERE actor_key = ? AND feature = ?`,
            [input.amount, input.actorKey, input.feature],
          )
        }
        const raced = await this.getReservation(input.operationId)
        if (raced) return raced
        throw new AisaasError(
          'QUOTA_EXCEEDED',
          `Insufficient quota for actor "${input.actorKey}" on feature "${input.feature}"`,
          { details: { actorKey: input.actorKey, feature: input.feature, requested: input.amount } },
        )
      }

      return {
        operationId: input.operationId,
        actorKey: input.actorKey,
        feature: input.feature,
        amount: input.amount,
        status: 'reserved',
        createdAtMs: input.nowMs,
        expiresAtMs,
      }
    }

    // Fallback when SQL backend does not implement batch()
    const updateRes = await this.sql.run(
      `UPDATE quota_balances
       SET reserved_amount = reserved_amount + ?
       WHERE actor_key = ? AND feature = ?
         AND (limit_amount - used_amount - reserved_amount) >= ?`,
      [input.amount, input.actorKey, input.feature, input.amount],
    )

    if (updateRes.changes === 0) {
      throw new AisaasError(
        'QUOTA_EXCEEDED',
        `Insufficient quota for actor "${input.actorKey}" on feature "${input.feature}"`,
        { details: { actorKey: input.actorKey, feature: input.feature, requested: input.amount } },
      )
    }

    try {
      const ins = await this.sql.run(this.insertIgnoreReservationSql(), [
        input.operationId,
        input.actorKey,
        input.feature,
        input.amount,
        input.nowMs,
        expiresAtMs,
      ])
      if (ins.changes === 0) {
        await this.sql.run(
          `UPDATE quota_balances SET reserved_amount = reserved_amount - ? WHERE actor_key = ? AND feature = ?`,
          [input.amount, input.actorKey, input.feature],
        )
        const raced = await this.getReservation(input.operationId)
        if (raced) return raced
      }
    } catch (err) {
      // Rollback reserved_amount if duplicate operation_id raced
      await this.sql.run(
        `UPDATE quota_balances SET reserved_amount = reserved_amount - ? WHERE actor_key = ? AND feature = ?`,
        [input.amount, input.actorKey, input.feature],
      )
      const raced = await this.getReservation(input.operationId)
      if (raced) return raced
      throw err
    }

    return {
      operationId: input.operationId,
      actorKey: input.actorKey,
      feature: input.feature,
      amount: input.amount,
      status: 'reserved',
      createdAtMs: input.nowMs,
      expiresAtMs,
    }
  }

  async transitionAtomic(
    operationId: string,
    target: Exclude<ReservationStatus, 'reserved'>,
    reason?: string,
  ): Promise<QuotaReservation> {
    const current = await this.getReservation(operationId)
    if (!current) {
      throw new AisaasError('NOT_FOUND', `Reservation "${operationId}" not found`)
    }
    if (current.status === target) {
      return current
    }
    if (current.status === 'settled' || current.status === 'released') {
      return current
    }

    if (this.adapter && typeof this.adapter.batch === 'function') {
      const statements = []
      if (target === 'settled') {
        statements.push({
          sql: `UPDATE quota_balances
                SET reserved_amount = reserved_amount - ?, used_amount = used_amount + ?
                WHERE actor_key = ? AND feature = ?
                  AND EXISTS (
                    SELECT 1 FROM quota_reservations
                    WHERE operation_id = ? AND status IN ('reserved', 'pending_reconcile')
                  )`,
          params: [current.amount, current.amount, current.actorKey, current.feature, operationId],
        })
      } else if (target === 'released') {
        statements.push({
          sql: `UPDATE quota_balances
                SET reserved_amount = reserved_amount - ?
                WHERE actor_key = ? AND feature = ?
                  AND EXISTS (
                    SELECT 1 FROM quota_reservations
                    WHERE operation_id = ? AND status IN ('reserved', 'pending_reconcile')
                  )`,
          params: [current.amount, current.actorKey, current.feature, operationId],
        })
      }
      statements.push({
        sql: `UPDATE quota_reservations
              SET status = ?, reason = COALESCE(?, reason)
              WHERE operation_id = ? AND status IN ('reserved', 'pending_reconcile')`,
        params: [target, reason ?? null, operationId],
      })
      await this.adapter.batch(statements)
      return (await this.getReservation(operationId))!
    }

    const res = await this.sql.run(
      `UPDATE quota_reservations
       SET status = ?, reason = COALESCE(?, reason)
       WHERE operation_id = ? AND status IN ('reserved', 'pending_reconcile')`,
      [target, reason ?? null, operationId],
    )

    if (res.changes > 0) {
      if (target === 'settled') {
        await this.sql.run(
          `UPDATE quota_balances
           SET reserved_amount = reserved_amount - ?, used_amount = used_amount + ?
           WHERE actor_key = ? AND feature = ?`,
          [current.amount, current.amount, current.actorKey, current.feature],
        )
      } else if (target === 'released') {
        await this.sql.run(
          `UPDATE quota_balances
           SET reserved_amount = reserved_amount - ?
           WHERE actor_key = ? AND feature = ?`,
          [current.amount, current.actorKey, current.feature],
        )
      }
    }

    return (await this.getReservation(operationId))!
  }

  async reclaimExpired(nowMs: number): Promise<QuotaReservation[]> {
    const rows = await this.sql.all<{ operation_id: string }>(
      `SELECT operation_id FROM quota_reservations
       WHERE status = 'reserved' AND expires_at_ms <= ?`,
      [nowMs],
    )
    const reclaimed: QuotaReservation[] = []
    for (const row of rows) {
      reclaimed.push(await this.transitionAtomic(row.operation_id, 'released', 'orphan_ttl_expired'))
    }
    return reclaimed
  }
}

export function createSqlQuotaLedgerStore(sql: SqlQuotaLedgerBackend): SqlQuotaLedgerStore {
  return new SqlQuotaLedgerStore(sql)
}

export class InMemoryAtomicQuotaStore implements QuotaLedgerStore {
  private readonly balances = new Map<string, QuotaBalance>()
  private readonly reservations = new Map<string, QuotaReservation>()

  private key(actorKey: string, feature: string): string {
    return `${actorKey}\0${feature}`
  }

  async setLimit(actorKey: string, feature: string, limit: number): Promise<void> {
    const k = this.key(actorKey, feature)
    const existing = this.balances.get(k)
    if (existing) {
      existing.limit = limit
    } else {
      this.balances.set(k, { actorKey, feature, limit, used: 0, reserved: 0 })
    }
  }

  async getBalance(actorKey: string, feature: string): Promise<QuotaBalance | null> {
    const b = this.balances.get(this.key(actorKey, feature))
    return b ? { ...b } : null
  }

  async getReservation(operationId: string): Promise<QuotaReservation | null> {
    const r = this.reservations.get(operationId)
    return r ? { ...r } : null
  }

  async reserveAtomic(input: Required<ReserveQuotaInput>): Promise<QuotaReservation> {
    const existing = this.reservations.get(input.operationId)
    if (existing) return { ...existing }

    const bal = this.balances.get(this.key(input.actorKey, input.feature))
    if (!bal || bal.limit - bal.used - bal.reserved < input.amount) {
      throw new AisaasError(
        'QUOTA_EXCEEDED',
        `Insufficient quota for actor "${input.actorKey}" on feature "${input.feature}"`,
        { details: { actorKey: input.actorKey, feature: input.feature, requested: input.amount } },
      )
    }

    bal.reserved += input.amount
    const reservation: QuotaReservation = {
      operationId: input.operationId,
      actorKey: input.actorKey,
      feature: input.feature,
      amount: input.amount,
      status: 'reserved',
      createdAtMs: input.nowMs,
      expiresAtMs: input.nowMs + input.ttlMs,
    }
    this.reservations.set(input.operationId, reservation)
    return { ...reservation }
  }

  async transitionAtomic(
    operationId: string,
    target: Exclude<ReservationStatus, 'reserved'>,
    reason?: string,
  ): Promise<QuotaReservation> {
    const r = this.reservations.get(operationId)
    if (!r) {
      throw new AisaasError('NOT_FOUND', `Reservation "${operationId}" not found`)
    }
    if (r.status === 'settled' || r.status === 'released' || r.status === target) {
      return { ...r }
    }

    const bal = this.balances.get(this.key(r.actorKey, r.feature))!
    if (target === 'settled') {
      bal.reserved -= r.amount
      bal.used += r.amount
    } else if (target === 'released') {
      bal.reserved -= r.amount
    }
    r.status = target
    if (reason !== undefined) r.reason = reason
    return { ...r }
  }

  async reclaimExpired(nowMs: number): Promise<QuotaReservation[]> {
    const reclaimed: QuotaReservation[] = []
    for (const r of this.reservations.values()) {
      if (r.status === 'reserved' && r.expiresAtMs <= nowMs) {
        reclaimed.push(await this.transitionAtomic(r.operationId, 'released', 'orphan_ttl_expired'))
      }
    }
    return reclaimed
  }
}

export class QuotaLedger {
  constructor(
    private readonly store: QuotaLedgerStore = new InMemoryAtomicQuotaStore(),
    private readonly defaultTtlMs = 5 * 60 * 1000,
  ) {}

  setLimit(actorKey: string, feature: string, limit: number): Promise<void> {
    return this.store.setLimit(actorKey, feature, limit)
  }

  getBalance(actorKey: string, feature: string): Promise<QuotaBalance | null> {
    return this.store.getBalance(actorKey, feature)
  }

  getReservation(operationId: string): Promise<QuotaReservation | null> {
    return this.store.getReservation(operationId)
  }

  reserve(input: ReserveQuotaInput): Promise<QuotaReservation> {
    if (!Number.isInteger(input.amount) || input.amount <= 0) {
      throw new AisaasError('VALIDATION_ERROR', 'Reserve amount must be a positive integer')
    }
    return this.store.reserveAtomic({
      operationId: input.operationId,
      actorKey: input.actorKey,
      feature: input.feature,
      amount: input.amount,
      ttlMs: input.ttlMs ?? this.defaultTtlMs,
      nowMs: input.nowMs ?? Date.now(),
    })
  }

  settle(operationId: string): Promise<QuotaReservation> {
    return this.store.transitionAtomic(operationId, 'settled')
  }

  release(operationId: string, reason?: string): Promise<QuotaReservation> {
    return this.store.transitionAtomic(operationId, 'released', reason)
  }

  markPendingReconcile(operationId: string, reason?: string): Promise<QuotaReservation> {
    return this.store.transitionAtomic(operationId, 'pending_reconcile', reason)
  }

  reclaimOrphaned(nowMs = Date.now()): Promise<QuotaReservation[]> {
    return this.store.reclaimExpired(nowMs)
  }
}

export interface DailyCostBreakerOptions {
  globalDailyCostCapUsd: number
  now?: () => Date
}

export class DailyCostCircuitBreaker {
  private readonly spendByDay = new Map<string, number>()
  private readonly recordedAttemptKeys = new Set<string>()
  private readonly records: UsageCostRecord[] = []
  private readonly now: () => Date

  constructor(private readonly options: DailyCostBreakerOptions) {
    if (options.globalDailyCostCapUsd <= 0) {
      throw new AisaasError('VALIDATION_ERROR', 'globalDailyCostCapUsd must be positive')
    }
    this.now = options.now ?? (() => new Date())
  }

  private dayKey(date: Date): string {
    return date.toISOString().slice(0, 10)
  }

  getDailySpendUsd(date = this.now()): number {
    return this.spendByDay.get(this.dayKey(date)) ?? 0
  }

  getRecords(): readonly UsageCostRecord[] {
    return this.records
  }

  checkAllowed(estimatedCostUsd = 0, capOverrideUsd?: number): void {
    const cap = capOverrideUsd ?? this.options.globalDailyCostCapUsd
    const current = this.getDailySpendUsd()
    if (current >= cap || current + estimatedCostUsd > cap) {
      throw new AisaasError(
        'DAILY_COST_CAP_EXCEEDED',
        `Global daily cost cap of $${cap.toFixed(2)} exceeded (current: $${current.toFixed(4)})`,
        {
          details: {
            currentSpendUsd: current,
            estimatedCostUsd,
            capUsd: cap,
          },
        },
      )
    }
  }

  /**
   * Records vendor cost deduplicated by (project_id, env, operation_id, attempt_id).
   * Preserves all vendor retry costs even if the user's reservation is released/refunded.
   */
  recordCost(raw: UsageCostRecord): { inserted: boolean; dailySpendUsd: number } {
    const parsed = UsageCostRecordSchema.parse(raw)
    const dedupKey = `${parsed.project_id}:${parsed.env}:${parsed.operation_id}:${parsed.attempt_id}`
    const day = parsed.occurred_at.slice(0, 10)

    if (this.recordedAttemptKeys.has(dedupKey)) {
      return { inserted: false, dailySpendUsd: this.spendByDay.get(day) ?? 0 }
    }

    this.recordedAttemptKeys.add(dedupKey)
    this.records.push(parsed)
    const nextSpend = (this.spendByDay.get(day) ?? 0) + parsed.cost_usd
    this.spendByDay.set(day, nextSpend)
    return { inserted: true, dailySpendUsd: nextSpend }
  }
}

export {
  forwardUsageCostsToDashboard,
  createDashboardUsageCostForwarder,
  type DashboardUsageCostForwarderOptions,
  type DashboardUsageCostForwardResult,
  type DashboardUsageCostForwarder,
  type ServiceBindingFetcher,
} from './analytics.js'
