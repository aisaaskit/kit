import { AisaasError } from '@aisaaskit/core'
import { buildSubstringMatchClause, type IdempotencyRecord } from './db.js'
import type { ResumableJobState, ResumableJobStore } from './jobs.js'

/**
 * Minimal structural Duck-Type interfaces for persistent storage backends.
 * Zero external runtime dependencies: Cloudflare-first (D1 / KV) with portable adapters
 * for Node SQLite (`node:sqlite` / `better-sqlite3`), PostgreSQL (`pg` / Neon / Supabase),
 * MySQL (`mysql2/promise` / `@planetscale/database`), and Redis (`ioredis` / Upstash / `node-redis`).
 */

export type SqlDialect = 'sqlite' | 'postgres' | 'mysql'

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>
  first<T = Record<string, unknown>>(): Promise<T | null>
  run(): Promise<unknown>
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike
  batch?(statements: readonly any[]): Promise<unknown>
  exec?(query: string): Promise<unknown>
  dump?(): Promise<unknown>
}

export interface NodeSqliteStatementLike {
  all(...params: unknown[]): unknown[]
  get(...params: unknown[]): unknown
  run(...params: unknown[]): { changes?: number | bigint }
}

export interface NodeSqliteDatabaseLike {
  prepare(sql: string): NodeSqliteStatementLike
  exec?(sql: string): unknown
}

export interface KvNamespaceLike {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
  delete(key: string): Promise<void>
}

export interface PostgresClientLike {
  query<T = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount?: number | null }>
  release?: (err?: unknown) => void
}

export interface PostgresPoolLike {
  query<T = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount?: number | null }>
  connect?: () => Promise<PostgresClientLike>
  transaction?: <T>(fn: (tx: PostgresClientLike) => Promise<T>) => Promise<T>
}

export interface MysqlResultSetHeaderLike {
  affectedRows?: number
  rowsAffected?: number
}

export type MysqlExecuteResult =
  | readonly [unknown, unknown?]
  | { rows?: unknown[]; affectedRows?: number; rowsAffected?: number }

export interface MysqlConnectionLike {
  execute?(sql: string, values?: any): Promise<MysqlExecuteResult>
  query?(sql: string, values?: any): Promise<MysqlExecuteResult>
  beginTransaction?(): Promise<unknown>
  commit?(): Promise<unknown>
  rollback?(): Promise<unknown>
  release?(): void
}

export interface MysqlPoolLike {
  execute?(sql: string, values?: any): Promise<MysqlExecuteResult>
  query?(sql: string, values?: any): Promise<MysqlExecuteResult>
  getConnection?(): Promise<MysqlConnectionLike>
  transaction?: <T>(fn: (tx: MysqlConnectionLike) => Promise<T>) => Promise<T>
}

export interface RedisLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>
  setex?(key: string, seconds: number, value: string): Promise<unknown>
  del(key: string): Promise<unknown>
}

export interface SqlRunResult {
  changes: number
}

export interface SqlBatchStatement {
  sql: string
  params?: readonly unknown[]
}

export interface SqlDatabaseAdapter {
  readonly dialect?: SqlDialect
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>
  first<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T | null>
  run(sql: string, params?: readonly unknown[]): Promise<SqlRunResult>
  batch?(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]>
  transaction?<T>(fn: (tx: SqlDatabaseAdapter) => Promise<T>): Promise<T>
}

export interface KeyValueStore {
  get(key: string): Promise<string | null>
  put(key: string, value: string, opts?: { ttlSec?: number }): Promise<void>
  delete(key: string): Promise<void>
}

export interface IdempotencyBackingStore {
  get<TResult = unknown>(compositeKey: string): Promise<IdempotencyRecord<TResult> | null>
  set<TResult = unknown>(compositeKey: string, record: IdempotencyRecord<TResult>): Promise<void>
  claim?(key: string, ttlSeconds?: number): Promise<'claimed' | 'existing'>
  releaseClaim?(key: string): Promise<void>
}

export interface WebhookEntityStateRecord {
  occurredAtMs: number
  eventId: string
  eventType: string
  state: Record<string, unknown>
}

export interface WebhookDedupBackingStore {
  hasEvent(eventDedupKey: string): Promise<boolean>
  markEvent(eventDedupKey: string): Promise<void>
  claimEvent?(eventId: string, provider?: string, eventType?: string): Promise<boolean>
  unclaimEvent?(eventId: string): Promise<void>
  hasBenefit(benefitDedupKey: string): Promise<boolean>
  markBenefit(benefitDedupKey: string): Promise<void>
  getEntityState(entityId: string): Promise<WebhookEntityStateRecord | null>
  setEntityState(entityId: string, record: WebhookEntityStateRecord): Promise<void>
}

export type WebhookEventStore = WebhookDedupBackingStore

export interface SerializedRateLimitWindow {
  windowStartMs: number
  attempts: number
  deliveredResources: string[]
}

export interface RateLimitBackingStore {
  getWindow(key: string): Promise<SerializedRateLimitWindow | null>
  saveWindow(key: string, state: SerializedRateLimitWindow, ttlSec: number): Promise<void>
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

/**
 * Builds idempotent DDL statements compatible with Cloudflare D1 / SQLite (default), PostgreSQL, and MySQL.
 * Uses `BIGINT` for millisecond timestamps so 64-bit epoch ms values never overflow Postgres 32-bit INT,
 * and `VARCHAR(255)` primary keys for MySQL (which rejects unbounded `TEXT PRIMARY KEY`).
 */
export function buildKitStateSchemaStatements(
  tablePrefix = 'aisaas_',
  dialect: SqlDialect = 'sqlite',
): readonly string[] {
  const prefix = validateTablePrefix(tablePrefix)
  const pkType = dialect === 'mysql' ? 'VARCHAR(255)' : 'TEXT'
  return [
    `CREATE TABLE IF NOT EXISTS ${prefix}idempotency (
  composite_key ${pkType} PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS ${prefix}webhook_events (
  dedup_key ${pkType} PRIMARY KEY,
  created_at_ms BIGINT NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS ${prefix}webhook_benefits (
  dedup_key ${pkType} PRIMARY KEY,
  created_at_ms BIGINT NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS ${prefix}webhook_entities (
  entity_id ${pkType} PRIMARY KEY,
  occurred_at_ms BIGINT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  state_json TEXT NOT NULL,
  updated_at_ms BIGINT NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS ${prefix}resumable_jobs (
  job_id ${pkType} PRIMARY KEY,
  status TEXT NOT NULL,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`,
  ]
}

export const KIT_STATE_SCHEMA_SQL: string = buildKitStateSchemaStatements('aisaas_')
  .map((stmt) => `${stmt};`)
  .join('\n\n')

/**
 * Safely rewrites `?` SQL parameter placeholders into PostgreSQL `$1, $2, ...` placeholders
 * while leaving `?` characters inside single-quoted strings, double-quoted identifiers,
 * `--` line comments, and `/* ... *\/` block comments untouched.
 */
export function convertQuestionMarksToPostgresParams(sql: string): string {
  let out = ''
  let paramIndex = 0
  let i = 0
  const len = sql.length

  while (i < len) {
    const ch = sql[i]
    const next = i + 1 < len ? sql[i + 1] : ''

    // Single-quoted SQL string literal (handles '' escape)
    if (ch === "'") {
      out += ch
      i++
      while (i < len) {
        const c = sql[i]
        out += c
        i++
        if (c === "'") {
          if (i < len && sql[i] === "'") {
            out += sql[i]
            i++
          } else {
            break
          }
        }
      }
      continue
    }

    // Double-quoted SQL identifier (handles "" escape)
    if (ch === '"') {
      out += ch
      i++
      while (i < len) {
        const c = sql[i]
        out += c
        i++
        if (c === '"') {
          if (i < len && sql[i] === '"') {
            out += sql[i]
            i++
          } else {
            break
          }
        }
      }
      continue
    }

    // Single-line SQL comment: -- ... \n
    if (ch === '-' && next === '-') {
      out += '--'
      i += 2
      while (i < len && sql[i] !== '\n') {
        out += sql[i]
        i++
      }
      continue
    }

    // Block SQL comment: /* ... */
    if (ch === '/' && next === '*') {
      out += '/*'
      i += 2
      while (i < len) {
        if (sql[i] === '*' && i + 1 < len && sql[i + 1] === '/') {
          out += '*/'
          i += 2
          break
        }
        out += sql[i]
        i++
      }
      continue
    }

    if (ch === '?') {
      paramIndex += 1
      out += `$${paramIndex}`
      i++
      continue
    }

    out += ch
    i++
  }

  return out
}

export function createCloudflareD1Adapter(d1: D1DatabaseLike): SqlDatabaseAdapter {
  const bindStatement = (sql: string, params: readonly unknown[] = []): D1PreparedStatementLike => {
    const stmt = d1.prepare(sql)
    if (params.length > 0) return stmt.bind(...params)
    return typeof stmt.run === 'function' ? stmt : stmt.bind()
  }

  return {
    dialect: 'sqlite',
    async query<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T[]> {
      const res = await bindStatement(sql, params).all<T>()
      return res.results ?? []
    },
    async first<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T | null> {
      const row = await bindStatement(sql, params).first<T>()
      return row ?? null
    },
    async run(sql: string, params: readonly unknown[] = []): Promise<SqlRunResult> {
      const res = (await bindStatement(sql, params).run()) as
        | { meta?: { changes?: number | bigint }; changes?: number | bigint }
        | null
        | undefined
      return { changes: Number(res?.meta?.changes ?? res?.changes ?? 0) }
    },
    async batch(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]> {
      if (statements.length === 0) return []
      if (typeof d1.batch === 'function') {
        const prepared = statements.map((s) => bindStatement(s.sql, s.params ?? []))
        const results = await d1.batch(prepared)
        if (Array.isArray(results)) {
          return results.map((r) => {
            const obj = r as
              | { meta?: { changes?: number | bigint }; changes?: number | bigint }
              | null
              | undefined
            return { changes: Number(obj?.meta?.changes ?? obj?.changes ?? 0) }
          })
        }
        return statements.map(() => ({ changes: 0 }))
      }
      const out: SqlRunResult[] = []
      for (const s of statements) {
        const res = (await bindStatement(s.sql, s.params ?? []).run()) as
          | { meta?: { changes?: number | bigint }; changes?: number | bigint }
          | null
          | undefined
        out.push({ changes: Number(res?.meta?.changes ?? res?.changes ?? 0) })
      }
      return out
    },
  }
}

/**
 * Duck-typed adapter for Node 22+ built-in `node:sqlite` (`DatabaseSync`) and `better-sqlite3`.
 */
export function createNodeSqliteAdapter(db: NodeSqliteDatabaseLike): SqlDatabaseAdapter {
  return {
    dialect: 'sqlite',
    async query<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T[]> {
      const rows = db.prepare(sql).all(...params)
      return rows as T[]
    },
    async first<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T | null> {
      const row = db.prepare(sql).get(...params)
      return (row ?? null) as T | null
    },
    async run(sql: string, params: readonly unknown[] = []): Promise<SqlRunResult> {
      const res = db.prepare(sql).run(...params)
      return { changes: Number(res?.changes ?? 0) }
    },
    async batch(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]> {
      if (statements.length === 0) return []
      const useTx = typeof db.exec === 'function'
      if (useTx) db.exec!('BEGIN IMMEDIATE')
      try {
        const out: SqlRunResult[] = []
        for (const s of statements) {
          const res = db.prepare(s.sql).run(...(s.params ?? []))
          out.push({ changes: Number(res?.changes ?? 0) })
        }
        if (useTx) db.exec!('COMMIT')
        return out
      } catch (err) {
        if (useTx) {
          try {
            db.exec!('ROLLBACK')
          } catch {
            // ignore rollback errors if transaction already aborted
          }
        }
        throw err
      }
    },
  }
}

export function createPostgresAdapter(pool: PostgresPoolLike): SqlDatabaseAdapter {
  const createClientAdapter = (client: PostgresClientLike): SqlDatabaseAdapter => ({
    dialect: 'postgres',
    async query<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T[]> {
      const pgSql = convertQuestionMarksToPostgresParams(sql)
      const res = await client.query<T>(pgSql, params)
      return res.rows
    },
    async first<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T | null> {
      const pgSql = convertQuestionMarksToPostgresParams(sql)
      const res = await client.query<T>(pgSql, params)
      return res.rows[0] ?? null
    },
    async run(sql: string, params: readonly unknown[] = []): Promise<SqlRunResult> {
      const pgSql = convertQuestionMarksToPostgresParams(sql)
      const res = await client.query(pgSql, params)
      return { changes: Number(res?.rowCount ?? 0) }
    },
    async batch(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]> {
      const out: SqlRunResult[] = []
      for (const s of statements) {
        const pgSql = convertQuestionMarksToPostgresParams(s.sql)
        const res = await client.query(pgSql, s.params ?? [])
        out.push({ changes: Number(res?.rowCount ?? 0) })
      }
      return out
    },
  })

  const runTransaction = async <T>(
    fn: (tx: SqlDatabaseAdapter) => Promise<T>,
  ): Promise<T> => {
    if (typeof pool.connect === 'function') {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const result = await fn(createClientAdapter(client))
        await client.query('COMMIT')
        return result
      } catch (err) {
        try {
          await client.query('ROLLBACK')
        } catch {
          // ignore rollback errors
        }
        throw err
      } finally {
        client.release?.()
      }
    }

    if (typeof pool.transaction === 'function') {
      return pool.transaction((txClient) => fn(createClientAdapter(txClient)))
    }

    throw new AisaasError(
      'VALIDATION_ERROR',
      'PostgreSQL transaction() requires a client-checkout pool providing connect() or a native transaction() callback; stateless pools cannot execute BEGIN/COMMIT atomically across separate queries',
    )
  }

  return {
    dialect: 'postgres',
    async query<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T[]> {
      const pgSql = convertQuestionMarksToPostgresParams(sql)
      const res = await pool.query<T>(pgSql, params)
      return res.rows
    },
    async first<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T | null> {
      const pgSql = convertQuestionMarksToPostgresParams(sql)
      const res = await pool.query<T>(pgSql, params)
      return res.rows[0] ?? null
    },
    async run(sql: string, params: readonly unknown[] = []): Promise<SqlRunResult> {
      const pgSql = convertQuestionMarksToPostgresParams(sql)
      const res = await pool.query(pgSql, params)
      return { changes: Number(res.rowCount ?? 0) }
    },
    async batch(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]> {
      if (statements.length === 0) return []
      return runTransaction(async (tx) => {
        const out: SqlRunResult[] = []
        for (const s of statements) {
          out.push(await tx.run(s.sql, s.params ?? []))
        }
        return out
      })
    },
    transaction: runTransaction,
  }
}

export const createPostgresDatabaseAdapter = createPostgresAdapter

function normalizeMysqlRows<T>(raw: MysqlExecuteResult): T[] {
  if (Array.isArray(raw)) {
    const first = raw[0]
    return Array.isArray(first) ? (first as T[]) : []
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as { rows?: unknown[] }
    if (Array.isArray(obj.rows)) {
      return obj.rows as T[]
    }
  }
  return []
}

function normalizeMysqlChanges(raw: MysqlExecuteResult): number {
  if (Array.isArray(raw)) {
    const first = raw[0]
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      const header = first as MysqlResultSetHeaderLike
      return Number(header.affectedRows ?? header.rowsAffected ?? 0)
    }
    return 0
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as MysqlResultSetHeaderLike
    return Number(obj.rowsAffected ?? obj.affectedRows ?? 0)
  }
  return 0
}

/**
 * Duck-typed adapter for `mysql2/promise` (`execute(sql, params) -> [rows, fields]`),
 * `@planetscale/database` (`execute(sql, params) -> { rows, rowsAffected }`), and generic MySQL `query()` pools.
 */
export function createMysqlAdapter(pool: MysqlPoolLike): SqlDatabaseAdapter {
  if (
    typeof pool.execute !== 'function' &&
    typeof pool.query !== 'function' &&
    typeof pool.getConnection !== 'function'
  ) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'MysqlPoolLike must provide an execute(), query(), or getConnection() method',
    )
  }

  const execOn = (
    target: MysqlConnectionLike | MysqlPoolLike,
    sql: string,
    params: readonly unknown[],
  ): Promise<MysqlExecuteResult> => {
    const mutableParams = [...params]
    if (typeof target.execute === 'function') {
      return target.execute(sql, mutableParams)
    }
    if (typeof target.query === 'function') {
      return target.query(sql, mutableParams)
    }
    throw new AisaasError(
      'VALIDATION_ERROR',
      'MySQL connection/pool must provide an execute() or query() method',
    )
  }

  const runTxControl = async (
    target: MysqlConnectionLike | MysqlPoolLike,
    cmd: 'BEGIN' | 'COMMIT' | 'ROLLBACK',
  ): Promise<void> => {
    if (typeof target.query === 'function') {
      await target.query(cmd)
      return
    }
    const conn = target as MysqlConnectionLike
    if (cmd === 'BEGIN' && typeof conn.beginTransaction === 'function') {
      await conn.beginTransaction()
      return
    }
    if (cmd === 'COMMIT' && typeof conn.commit === 'function') {
      await conn.commit()
      return
    }
    if (cmd === 'ROLLBACK' && typeof conn.rollback === 'function') {
      await conn.rollback()
      return
    }
    if (typeof target.execute === 'function') {
      await target.execute(cmd, [])
    }
  }

  const exec = async (sql: string, params: readonly unknown[]): Promise<MysqlExecuteResult> => {
    if (typeof pool.execute === 'function' || typeof pool.query === 'function') {
      return execOn(pool, sql, params)
    }
    const conn = await pool.getConnection!()
    try {
      return await execOn(conn, sql, params)
    } finally {
      conn.release?.()
    }
  }

  const createConnectionAdapter = (conn: MysqlConnectionLike): SqlDatabaseAdapter => ({
    dialect: 'mysql',
    async query<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T[]> {
      const raw = await execOn(conn, sql, params)
      return normalizeMysqlRows<T>(raw)
    },
    async first<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T | null> {
      const raw = await execOn(conn, sql, params)
      const rows = normalizeMysqlRows<T>(raw)
      return rows[0] ?? null
    },
    async run(sql: string, params: readonly unknown[] = []): Promise<SqlRunResult> {
      const raw = await execOn(conn, sql, params)
      return { changes: normalizeMysqlChanges(raw) }
    },
    async batch(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]> {
      const out: SqlRunResult[] = []
      for (const s of statements) {
        const raw = await execOn(conn, s.sql, s.params ?? [])
        out.push({ changes: normalizeMysqlChanges(raw) })
      }
      return out
    },
  })

  const runTransaction = async <T>(
    fn: (tx: SqlDatabaseAdapter) => Promise<T>,
  ): Promise<T> => {
    if (typeof pool.getConnection === 'function') {
      const conn = await pool.getConnection()
      try {
        await runTxControl(conn, 'BEGIN')
        const result = await fn(createConnectionAdapter(conn))
        await runTxControl(conn, 'COMMIT')
        return result
      } catch (err) {
        try {
          await runTxControl(conn, 'ROLLBACK')
        } catch {
          // ignore rollback errors
        }
        throw err
      } finally {
        conn.release?.()
      }
    }

    if (typeof pool.transaction === 'function') {
      return pool.transaction((txConn) => fn(createConnectionAdapter(txConn)))
    }

    throw new AisaasError(
      'VALIDATION_ERROR',
      'MySQL transaction() requires a connection-checkout pool providing getConnection() or a native transaction() callback; stateless pools cannot execute BEGIN/COMMIT atomically across separate queries',
    )
  }

  return {
    dialect: 'mysql',
    async query<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T[]> {
      const raw = await exec(sql, params)
      return normalizeMysqlRows<T>(raw)
    },
    async first<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T | null> {
      const raw = await exec(sql, params)
      const rows = normalizeMysqlRows<T>(raw)
      return rows[0] ?? null
    },
    async run(sql: string, params: readonly unknown[] = []): Promise<SqlRunResult> {
      const raw = await exec(sql, params)
      return { changes: normalizeMysqlChanges(raw) }
    },
    async batch(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]> {
      if (statements.length === 0) return []
      return runTransaction(async (tx) => {
        const out: SqlRunResult[] = []
        for (const s of statements) {
          out.push(await tx.run(s.sql, s.params ?? []))
        }
        return out
      })
    },
    transaction: runTransaction,
  }
}

export const createMysqlDatabaseAdapter = createMysqlAdapter

export function createCloudflareKvStore(kv: KvNamespaceLike): KeyValueStore {
  return {
    async get(key: string): Promise<string | null> {
      return kv.get(key)
    },
    async put(key: string, value: string, opts?: { ttlSec?: number }): Promise<void> {
      if (opts?.ttlSec !== undefined) {
        await kv.put(key, value, { expirationTtl: Math.max(60, Math.ceil(opts.ttlSec)) })
      } else {
        await kv.put(key, value)
      }
    },
    async delete(key: string): Promise<void> {
      await kv.delete(key)
    },
  }
}

export function createRedisKvStore(redis: RedisLike): KeyValueStore {
  return {
    async get(key: string): Promise<string | null> {
      return redis.get(key)
    },
    async put(key: string, value: string, opts?: { ttlSec?: number }): Promise<void> {
      if (opts?.ttlSec !== undefined) {
        const ttl = Math.max(1, Math.ceil(opts.ttlSec))
        if (typeof redis.setex === 'function') {
          await redis.setex(key, ttl, value)
        } else {
          await redis.set(key, value, 'EX', ttl)
        }
      } else {
        await redis.set(key, value)
      }
    },
    async delete(key: string): Promise<void> {
      await redis.del(key)
    },
  }
}

const IDEMPOTENCY_PENDING_PREFIX = '__AISAAS_IDEMPOTENCY_PENDING__:'
const IDEMPOTENCY_UNDEFINED_SENTINEL = '__AISAAS_IDEMPOTENCY_UNDEFINED__'

export function createSqlIdempotencyStore(
  sql: SqlDatabaseAdapter,
  tablePrefix = 'aisaas_',
  dialect?: SqlDialect,
): IdempotencyBackingStore & { init(): Promise<void> } {
  const prefix = validateTablePrefix(tablePrefix)
  const resolvedDialect: SqlDialect = dialect ?? sql.dialect ?? 'sqlite'
  const table = `${prefix}idempotency`

  const insertClaimSql =
    resolvedDialect === 'mysql'
      ? `INSERT IGNORE INTO ${table} (composite_key, payload_hash, result_json, created_at_ms)
         VALUES (?, ?, ?, ?)`
      : `INSERT INTO ${table} (composite_key, payload_hash, result_json, created_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (composite_key) DO NOTHING`

  return {
    async init(): Promise<void> {
      const [stmt] = buildKitStateSchemaStatements(prefix, resolvedDialect)
      await sql.run(stmt)
    },
    async claim(compositeKey: string, ttlSeconds = 60): Promise<'claimed' | 'existing'> {
      const nowMs = Date.now()
      const ttlMs = Math.max(1, Math.floor(ttlSeconds)) * 1000
      const pendingMarker = `${IDEMPOTENCY_PENDING_PREFIX}${nowMs + ttlMs}`
      const inserted = await sql.run(insertClaimSql, [compositeKey, '', pendingMarker, nowMs])
      if (inserted.changes > 0) {
        return 'claimed'
      }

      const existing = await sql.first<{ result_json: string }>(
        `SELECT result_json FROM ${table} WHERE composite_key = ?`,
        [compositeKey],
      )
      if (!existing) {
        const retried = await sql.run(insertClaimSql, [compositeKey, '', pendingMarker, nowMs])
        return retried.changes > 0 ? 'claimed' : 'existing'
      }

      if (existing.result_json.startsWith(IDEMPOTENCY_PENDING_PREFIX)) {
        const expiresAtMs = Number(
          existing.result_json.slice(IDEMPOTENCY_PENDING_PREFIX.length),
        )
        if (Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs) {
          const reclaimed = await sql.run(
            `UPDATE ${table}
             SET result_json = ?, created_at_ms = ?
             WHERE composite_key = ? AND result_json = ?`,
            [pendingMarker, nowMs, compositeKey, existing.result_json],
          )
          if (reclaimed.changes > 0) {
            return 'claimed'
          }
        }
      }

      return 'existing'
    },
    async releaseClaim(compositeKey: string): Promise<void> {
      const pendingMatchClause = buildSubstringMatchClause(resolvedDialect, 'result_json')
      await sql.run(
        `DELETE FROM ${table} WHERE composite_key = ? AND ${pendingMatchClause}`,
        [compositeKey, IDEMPOTENCY_PENDING_PREFIX],
      )
    },
    async get<TResult = unknown>(compositeKey: string): Promise<IdempotencyRecord<TResult> | null> {
      const row = await sql.first<{
        composite_key: string
        payload_hash: string
        result_json: string
        created_at_ms: number | string
      }>(
        `SELECT composite_key, payload_hash, result_json, created_at_ms FROM ${table} WHERE composite_key = ?`,
        [compositeKey],
      )
      if (!row || row.result_json.startsWith(IDEMPOTENCY_PENDING_PREFIX)) return null
      return {
        key: row.composite_key,
        payloadHash: row.payload_hash,
        result: (row.result_json === IDEMPOTENCY_UNDEFINED_SENTINEL
          ? undefined
          : JSON.parse(row.result_json)) as TResult,
        createdAtMs: Number(row.created_at_ms),
      }
    },
    async set<TResult = unknown>(
      compositeKey: string,
      record: IdempotencyRecord<TResult>,
    ): Promise<void> {
      const upsertSql =
        resolvedDialect === 'mysql'
          ? `INSERT INTO ${table} (composite_key, payload_hash, result_json, created_at_ms)
         VALUES (?, ?, ?, ?) AS new_row
         ON DUPLICATE KEY UPDATE
           payload_hash = new_row.payload_hash,
           result_json = new_row.result_json,
           created_at_ms = new_row.created_at_ms`
          : `INSERT INTO ${table} (composite_key, payload_hash, result_json, created_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (composite_key) DO UPDATE SET
           payload_hash = excluded.payload_hash,
           result_json = excluded.result_json,
           created_at_ms = excluded.created_at_ms`

      const serializedResult =
        record.result === undefined
          ? IDEMPOTENCY_UNDEFINED_SENTINEL
          : JSON.stringify(record.result)

      await sql.run(upsertSql, [
        compositeKey,
        record.payloadHash,
        serializedResult,
        record.createdAtMs,
      ])
    },
  }
}

export function createSqlWebhookStore(
  sql: SqlDatabaseAdapter,
  tablePrefix = 'aisaas_',
  dialect?: SqlDialect,
): WebhookDedupBackingStore & { init(): Promise<void> } {
  const prefix = validateTablePrefix(tablePrefix)
  const resolvedDialect: SqlDialect = dialect ?? sql.dialect ?? 'sqlite'
  const eventsTable = `${prefix}webhook_events`
  const benefitsTable = `${prefix}webhook_benefits`
  const entitiesTable = `${prefix}webhook_entities`

  return {
    async init(): Promise<void> {
      const stmts = buildKitStateSchemaStatements(prefix, resolvedDialect)
      await sql.run(stmts[1])
      await sql.run(stmts[2])
      await sql.run(stmts[3])
    },
    async hasEvent(eventDedupKey: string): Promise<boolean> {
      const row = await sql.first<{ dedup_key: string }>(
        `SELECT dedup_key FROM ${eventsTable} WHERE dedup_key = ?`,
        [eventDedupKey],
      )
      return row !== null
    },
    async markEvent(eventDedupKey: string): Promise<void> {
      const insertSql =
        resolvedDialect === 'mysql'
          ? `INSERT IGNORE INTO ${eventsTable} (dedup_key, created_at_ms) VALUES (?, ?)`
          : `INSERT INTO ${eventsTable} (dedup_key, created_at_ms) VALUES (?, ?) ON CONFLICT (dedup_key) DO NOTHING`
      await sql.run(insertSql, [eventDedupKey, Date.now()])
    },
    async claimEvent(
      eventDedupKey: string,
      _provider?: string,
      _eventType?: string,
    ): Promise<boolean> {
      const insertSql =
        resolvedDialect === 'mysql'
          ? `INSERT IGNORE INTO ${eventsTable} (dedup_key, created_at_ms) VALUES (?, ?)`
          : `INSERT INTO ${eventsTable} (dedup_key, created_at_ms) VALUES (?, ?) ON CONFLICT (dedup_key) DO NOTHING`
      const res = await sql.run(insertSql, [eventDedupKey, Date.now()])
      return res.changes > 0
    },
    async unclaimEvent(eventDedupKey: string): Promise<void> {
      await sql.run(`DELETE FROM ${eventsTable} WHERE dedup_key = ?`, [eventDedupKey])
    },
    async hasBenefit(benefitDedupKey: string): Promise<boolean> {
      const row = await sql.first<{ dedup_key: string }>(
        `SELECT dedup_key FROM ${benefitsTable} WHERE dedup_key = ?`,
        [benefitDedupKey],
      )
      return row !== null
    },
    async markBenefit(benefitDedupKey: string): Promise<void> {
      const insertSql =
        resolvedDialect === 'mysql'
          ? `INSERT IGNORE INTO ${benefitsTable} (dedup_key, created_at_ms) VALUES (?, ?)`
          : `INSERT INTO ${benefitsTable} (dedup_key, created_at_ms) VALUES (?, ?) ON CONFLICT (dedup_key) DO NOTHING`
      await sql.run(insertSql, [benefitDedupKey, Date.now()])
    },
    async getEntityState(entityId: string): Promise<WebhookEntityStateRecord | null> {
      const row = await sql.first<{
        occurred_at_ms: number | string
        event_id: string
        event_type: string
        state_json: string
      }>(
        `SELECT occurred_at_ms, event_id, event_type, state_json FROM ${entitiesTable} WHERE entity_id = ?`,
        [entityId],
      )
      if (!row) return null
      return {
        occurredAtMs: Number(row.occurred_at_ms),
        eventId: row.event_id,
        eventType: row.event_type,
        state: JSON.parse(row.state_json) as Record<string, unknown>,
      }
    },
    async setEntityState(entityId: string, record: WebhookEntityStateRecord): Promise<void> {
      const upsertSql =
        resolvedDialect === 'mysql'
          ? `INSERT INTO ${entitiesTable} (entity_id, occurred_at_ms, event_id, event_type, state_json, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?) AS new_row
         ON DUPLICATE KEY UPDATE
           occurred_at_ms = new_row.occurred_at_ms,
           event_id = new_row.event_id,
           event_type = new_row.event_type,
           state_json = new_row.state_json,
           updated_at_ms = new_row.updated_at_ms`
          : `INSERT INTO ${entitiesTable} (entity_id, occurred_at_ms, event_id, event_type, state_json, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (entity_id) DO UPDATE SET
           occurred_at_ms = excluded.occurred_at_ms,
           event_id = excluded.event_id,
           event_type = excluded.event_type,
           state_json = excluded.state_json,
           updated_at_ms = excluded.updated_at_ms`

      await sql.run(upsertSql, [
        entityId,
        record.occurredAtMs,
        record.eventId,
        record.eventType,
        JSON.stringify(record.state),
        Date.now(),
      ])
    },
  }
}

export function createSqlResumableJobStore(
  sql: SqlDatabaseAdapter,
  tablePrefix = 'aisaas_',
  dialect?: SqlDialect,
): ResumableJobStore & { init(): Promise<void> } {
  const prefix = validateTablePrefix(tablePrefix)
  const resolvedDialect: SqlDialect = dialect ?? sql.dialect ?? 'sqlite'
  const table = `${prefix}resumable_jobs`

  return {
    async init(): Promise<void> {
      const stmts = buildKitStateSchemaStatements(prefix, resolvedDialect)
      await sql.run(stmts[4])
    },
    async get(jobId: string): Promise<ResumableJobState | null> {
      const row = await sql.first<{ state_json: string }>(
        `SELECT state_json FROM ${table} WHERE job_id = ?`,
        [jobId],
      )
      if (!row) return null
      return JSON.parse(row.state_json) as ResumableJobState
    },
    async save(state: ResumableJobState): Promise<void> {
      const upsertSql =
        resolvedDialect === 'mysql'
          ? `INSERT INTO ${table} (job_id, status, state_json, updated_at)
         VALUES (?, ?, ?, ?) AS new_row
         ON DUPLICATE KEY UPDATE
           status = new_row.status,
           state_json = new_row.state_json,
           updated_at = new_row.updated_at`
          : `INSERT INTO ${table} (job_id, status, state_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (job_id) DO UPDATE SET
           status = excluded.status,
           state_json = excluded.state_json,
           updated_at = excluded.updated_at`

      await sql.run(upsertSql, [state.jobId, state.status, JSON.stringify(state), state.updatedAt])
    },
  }
}

export function createKvRateLimitStore(
  kv: KeyValueStore,
  keyPrefix = 'aisaas:rl:',
): RateLimitBackingStore {
  return {
    async getWindow(key: string): Promise<SerializedRateLimitWindow | null> {
      const raw = await kv.get(`${keyPrefix}${key}`)
      if (!raw) return null
      try {
        const parsed = JSON.parse(raw) as Partial<SerializedRateLimitWindow>
        if (
          typeof parsed.windowStartMs !== 'number' ||
          typeof parsed.attempts !== 'number' ||
          !Array.isArray(parsed.deliveredResources)
        ) {
          return null
        }
        return {
          windowStartMs: parsed.windowStartMs,
          attempts: parsed.attempts,
          deliveredResources: parsed.deliveredResources.filter(
            (v): v is string => typeof v === 'string',
          ),
        }
      } catch {
        return null
      }
    },
    async saveWindow(
      key: string,
      state: SerializedRateLimitWindow,
      ttlSec: number,
    ): Promise<void> {
      await kv.put(`${keyPrefix}${key}`, JSON.stringify(state), {
        ttlSec: Math.max(1, Math.ceil(ttlSec)),
      })
    },
  }
}

export {
  buildQuotaLedgerSchemaStatements,
  createSqlQuotaLedgerStore,
  type SqlQuotaLedgerBackend,
} from './usage.js'
