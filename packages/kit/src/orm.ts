import { AisaasError } from '@aisaaskit/core'
import {
  convertQuestionMarksToPostgresParams,
  createCloudflareD1Adapter,
  createMysqlAdapter,
  createNodeSqliteAdapter,
  createPostgresAdapter,
  type D1DatabaseLike,
  type MysqlPoolLike,
  type NodeSqliteDatabaseLike,
  type PostgresPoolLike,
  type SqlBatchStatement,
  type SqlDatabaseAdapter,
  type SqlDialect,
  type SqlRunResult,
} from './adapters.js'

/**
 * Zero-dependency duck-typed ORM adapters for Drizzle ORM and Prisma Client.
 * Automatically translates `?` SQLite/D1 placeholders to PostgreSQL `$1, $2, ...`
 * (and `$1` to `?` when targeting SQLite/MySQL) so Postgres/Supabase/Neon users
 * can run `@aisaaskit/kit`'s `CreditsLedger`, `ApiKeyStore`, `Email`, and state
 * stores without changing a single SQL query.
 */

const SELECT_LIKE_RE = /^\s*(?:SELECT|WITH|SHOW|PRAGMA|EXPLAIN)\b/i

/**
 * Translates `$1, $2, ...` Postgres positional parameters to `?` placeholders
 * while leaving `$1` inside single-quoted literals, double-quoted identifiers,
 * and `--` / `/* ... *\/` SQL comments untouched.
 */
export function convertPostgresParamsToQuestionMarks(sql: string): string {
  let out = ''
  let i = 0
  const len = sql.length

  while (i < len) {
    const ch = sql[i]
    const next = i + 1 < len ? sql[i + 1] : ''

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

    if (ch === '-' && next === '-') {
      out += '--'
      i += 2
      while (i < len && sql[i] !== '\n') {
        out += sql[i]
        i++
      }
      continue
    }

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

    if (ch === '$' && i + 1 < len && sql[i + 1] >= '1' && sql[i + 1] <= '9') {
      let j = i + 1
      while (j < len && sql[j] >= '0' && sql[j] <= '9') {
        j++
      }
      out += '?'
      i = j
      continue
    }

    out += ch
    i++
  }

  return out
}

/**
 * Translates SQL placeholders according to the target dialect:
 * - `'postgres'`: rewrites `?` -> `$1, $2, ...` (safe for strings/identifiers/comments)
 * - `'sqlite'` / `'mysql'`: rewrites `$1, $2, ...` -> `?` (safe for strings/identifiers/comments)
 */
export function translateSqlPlaceholders(sql: string, dialect: SqlDialect): string {
  if (dialect === 'postgres') {
    return convertQuestionMarksToPostgresParams(sql)
  }
  return convertPostgresParamsToQuestionMarks(sql)
}

// ============================================================================
// Drizzle ORM Duck-Typed Adapter (zero runtime dep on `drizzle-orm`)
// ============================================================================

export type DrizzleUnderlyingClientLike =
  | PostgresPoolLike
  | D1DatabaseLike
  | NodeSqliteDatabaseLike
  | MysqlPoolLike

export interface DrizzleRawExecuteResult<T = Record<string, unknown>> {
  rows?: T[]
  results?: T[]
  rowCount?: number | null
  changes?: number | bigint
  rowsAffected?: number
  affectedRows?: number
  meta?: { changes?: number | bigint }
}

export interface DrizzleDatabaseLike {
  /** Underlying driver client exposed by Drizzle v0.33+ (`pg.Pool`, `neon`, `D1Database`, `better-sqlite3`, `mysql2`). */
  $client?: DrizzleUnderlyingClientLike | unknown
  /** Optional internal session object exposed by Drizzle drivers. */
  session?: {
    client?: DrizzleUnderlyingClientLike | unknown
  }
  /** Optional dialect hint exposed on Drizzle instances or mocks. */
  dialect?: string | { constructor?: { name?: string } }
  _?: { dialect?: string }
  /** Optional direct raw execute helper (e.g. `drizzle-orm/node-postgres`, `neon-http`, or custom driver). */
  execute?: <T = Record<string, unknown>>(
    query: unknown,
    params?: readonly unknown[],
  ) => Promise<DrizzleRawExecuteResult<T> | T[]>
  /** Optional SQLite-style helpers (`drizzle-orm/better-sqlite3`, `drizzle-orm/d1`). */
  all?: <T = Record<string, unknown>>(query: unknown, params?: readonly unknown[]) => Promise<T[]> | T[]
  get?: <T = Record<string, unknown>>(query: unknown, params?: readonly unknown[]) => Promise<T | null | undefined> | T | null | undefined
  run?: (query: unknown, params?: readonly unknown[]) => Promise<DrizzleRawExecuteResult> | DrizzleRawExecuteResult
  /** Optional Drizzle transaction wrapper. */
  transaction?: <T>(fn: (tx: DrizzleDatabaseLike) => Promise<T>) => Promise<T>
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object')
}

function detectDialectString(raw?: string | null): SqlDialect | null {
  if (!raw) return null
  const lower = raw.toLowerCase()
  if (lower.includes('pg') || lower.includes('postgres')) return 'postgres'
  if (lower.includes('mysql') || lower.includes('mariadb')) return 'mysql'
  if (lower.includes('sqlite') || lower.includes('d1') || lower.includes('libsql')) return 'sqlite'
  return null
}

function isD1Like(client: unknown): client is D1DatabaseLike {
  if (!isObjectRecord(client) || typeof client.prepare !== 'function') return false
  // D1 statements use `.bind(...).all()`; better-sqlite3 / node:sqlite statements use `.all(...)` synchronously.
  // Distinguish by checking for D1-specific `batch`/`dump` or non-node:sqlite shape.
  return typeof client.batch === 'function' || typeof client.dump === 'function'
}

function isNodeSqliteLike(client: unknown): client is NodeSqliteDatabaseLike {
  return isObjectRecord(client) && typeof client.prepare === 'function' && !isD1Like(client)
}

function isPostgresPoolLike(client: unknown): client is PostgresPoolLike {
  return (
    isObjectRecord(client) &&
    typeof client.query === 'function' &&
    typeof (client as MysqlPoolLike).execute !== 'function' &&
    typeof (client as MysqlPoolLike).getConnection !== 'function'
  )
}

function isMysqlPoolLike(client: unknown): client is MysqlPoolLike {
  return (
    isObjectRecord(client) &&
    (typeof client.execute === 'function' || typeof client.getConnection === 'function')
  )
}

function inferDrizzleDialect(db: DrizzleDatabaseLike, explicit?: SqlDialect): SqlDialect {
  if (explicit) return explicit

  const fromProp =
    typeof db.dialect === 'string'
      ? detectDialectString(db.dialect)
      : detectDialectString(db.dialect?.constructor?.name)
  if (fromProp) return fromProp

  const fromInternal = detectDialectString(db._?.dialect)
  if (fromInternal) return fromInternal

  const client = db.$client ?? db.session?.client
  if (client) {
    if (isD1Like(client) || isNodeSqliteLike(client)) return 'sqlite'
    if (isMysqlPoolLike(client)) return 'mysql'
    if (isPostgresPoolLike(client)) return 'postgres'
  }

  if (typeof db.all === 'function' || typeof db.get === 'function') {
    return 'sqlite'
  }
  return 'postgres'
}

function extractDrizzleRows<T>(raw: DrizzleRawExecuteResult<T> | T[] | null | undefined): T[] {
  if (!raw) return []
  if (Array.isArray(raw)) {
    // Handle mysql2 tuple `[rows, fields]` if passed through
    if (raw.length === 2 && Array.isArray(raw[0])) {
      return raw[0] as T[]
    }
    return raw as T[]
  }
  if (Array.isArray(raw.rows)) return raw.rows
  if (Array.isArray(raw.results)) return raw.results
  return []
}

function extractDrizzleChanges(raw: DrizzleRawExecuteResult | unknown[] | null | undefined): number {
  if (!raw) return 0
  if (Array.isArray(raw)) {
    const first = raw[0]
    if (isObjectRecord(first)) {
      return Number(first.affectedRows ?? first.rowsAffected ?? first.changes ?? 0)
    }
    return 0
  }
  if (isObjectRecord(raw)) {
    const meta = isObjectRecord(raw.meta) ? raw.meta : null
    return Number(
      raw.rowCount ?? raw.changes ?? meta?.changes ?? raw.rowsAffected ?? raw.affectedRows ?? 0,
    )
  }
  return 0
}

interface SqlPlaceholderMatch {
  start: number
  end: number
  /** 0-based index into params array */
  paramIndex: number
}

/**
 * Lexical scanner that locates real SQL parameter placeholders (`$1, $2, ...` for Postgres,
 * `?` for SQLite/MySQL) while skipping single-quoted literals, double-quoted identifiers,
 * `--` line comments, and `/* ... *\/` block comments.
 */
function findSqlPlaceholderOffsets(sql: string, dialect: SqlDialect): SqlPlaceholderMatch[] {
  const matches: SqlPlaceholderMatch[] = []
  let i = 0
  let positionalIdx = 0
  const len = sql.length

  while (i < len) {
    const ch = sql[i]
    const next = i + 1 < len ? sql[i + 1] : ''

    if (ch === "'") {
      i++
      while (i < len) {
        const c = sql[i]
        i++
        if (c === "'") {
          if (i < len && sql[i] === "'") {
            i++
          } else {
            break
          }
        }
      }
      continue
    }

    if (ch === '"') {
      i++
      while (i < len) {
        const c = sql[i]
        i++
        if (c === '"') {
          if (i < len && sql[i] === '"') {
            i++
          } else {
            break
          }
        }
      }
      continue
    }

    if (ch === '-' && next === '-') {
      i += 2
      while (i < len && sql[i] !== '\n') {
        i++
      }
      continue
    }

    if (ch === '/' && next === '*') {
      i += 2
      while (i < len) {
        if (sql[i] === '*' && i + 1 < len && sql[i + 1] === '/') {
          i += 2
          break
        }
        i++
      }
      continue
    }

    if (dialect === 'postgres') {
      if (ch === '$' && i + 1 < len && sql[i + 1] >= '1' && sql[i + 1] <= '9') {
        let j = i + 1
        while (j < len && sql[j] >= '0' && sql[j] <= '9') {
          j++
        }
        const pgNumber = Number.parseInt(sql.slice(i + 1, j), 10)
        matches.push({ start: i, end: j, paramIndex: pgNumber - 1 })
        i = j
        continue
      }
    } else if (ch === '?') {
      matches.push({ start: i, end: i + 1, paramIndex: positionalIdx })
      positionalIdx += 1
      i++
      continue
    }

    i++
  }

  return matches
}

/**
 * Builds a Drizzle-compatible `SQL` object (`queryChunks` + `toQuery` + `sql`/`params`)
 * without importing `drizzle-orm` at runtime.
 */
function buildDrizzleSqlPayload(
  translatedSql: string,
  params: readonly unknown[],
  dialect: SqlDialect,
): {
  sql: string
  params: unknown[]
  queryChunks: unknown[]
  getSQL: () => unknown
  toQuery: () => { sql: string; params: unknown[] }
} {
  const mutableParams = [...params]
  const payload = {
    sql: translatedSql,
    params: mutableParams,
    queryChunks: [] as unknown[],
    getSQL() {
      return payload
    },
    toQuery() {
      return { sql: translatedSql, params: mutableParams }
    },
  }

  // Build Drizzle-compatible StringChunk/param chunks using lexical placeholder offsets
  // so literals like `'ok?'` or `'$100'` and comments are never corrupted.
  const matches = findSqlPlaceholderOffsets(translatedSql, dialect)
  const chunks: unknown[] = []
  let cursor = 0
  for (const m of matches) {
    chunks.push({ value: [translatedSql.slice(cursor, m.start)] })
    if (m.paramIndex >= 0 && m.paramIndex < mutableParams.length) {
      chunks.push(mutableParams[m.paramIndex])
    }
    cursor = m.end
  }
  chunks.push({ value: [translatedSql.slice(cursor)] })
  payload.queryChunks = chunks

  return payload
}

function adapterFromUnderlyingClient(
  client: unknown,
  dialect: SqlDialect,
): SqlDatabaseAdapter | null {
  if (!client) return null
  if (dialect === 'postgres' && isPostgresPoolLike(client)) {
    return createPostgresAdapter(client)
  }
  if (dialect === 'mysql' && isMysqlPoolLike(client)) {
    return createMysqlAdapter(client)
  }
  if (dialect === 'sqlite') {
    if (isD1Like(client)) return createCloudflareD1Adapter(client)
    if (isNodeSqliteLike(client)) return createNodeSqliteAdapter(client)
  }
  // Fallback checks if dialect was inferred loosely
  if (isD1Like(client)) return createCloudflareD1Adapter(client)
  if (isNodeSqliteLike(client)) return createNodeSqliteAdapter(client)
  if (isPostgresPoolLike(client)) return createPostgresAdapter(client)
  if (isMysqlPoolLike(client)) return createMysqlAdapter(client)
  return null
}

/**
 * Wraps a Drizzle ORM database instance into `@aisaaskit/kit`'s `SqlDatabaseAdapter`.
 * Supports Postgres/Supabase/Neon (`$1, $2, ...` auto-translation), SQLite/D1 (`?`),
 * and MySQL (`?`) with zero runtime dependency on `drizzle-orm`.
 */
export function createDrizzleSqlAdapter(
  drizzleDb: DrizzleDatabaseLike,
  dialect?: SqlDialect,
): SqlDatabaseAdapter {
  if (!drizzleDb || typeof drizzleDb !== 'object') {
    throw new AisaasError('VALIDATION_ERROR', 'drizzleDb must be a valid Drizzle database object')
  }

  const resolvedDialect = inferDrizzleDialect(drizzleDb, dialect)
  const underlying = drizzleDb.$client ?? drizzleDb.session?.client
  const directClientAdapter = adapterFromUnderlyingClient(underlying, resolvedDialect)

  if (directClientAdapter) {
    // Ensure dialect matches explicit override and placeholder translation always applies
    return {
      dialect: resolvedDialect,
      async query<T = Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ): Promise<T[]> {
        const normalizedSql =
          resolvedDialect === 'postgres' ? sql : translateSqlPlaceholders(sql, resolvedDialect)
        return directClientAdapter.query<T>(normalizedSql, params)
      },
      async first<T = Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ): Promise<T | null> {
        const normalizedSql =
          resolvedDialect === 'postgres' ? sql : translateSqlPlaceholders(sql, resolvedDialect)
        return directClientAdapter.first<T>(normalizedSql, params)
      },
      async run(sql: string, params: readonly unknown[] = []): Promise<SqlRunResult> {
        const normalizedSql =
          resolvedDialect === 'postgres' ? sql : translateSqlPlaceholders(sql, resolvedDialect)
        return directClientAdapter.run(normalizedSql, params)
      },
      async batch(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]> {
        if (statements.length === 0) return []
        const normalized = statements.map((s) => ({
          sql:
            resolvedDialect === 'postgres'
              ? s.sql
              : translateSqlPlaceholders(s.sql, resolvedDialect),
          params: s.params ?? [],
        }))
        if (typeof directClientAdapter.batch === 'function') {
          return directClientAdapter.batch(normalized)
        }
        const out: SqlRunResult[] = []
        for (const s of normalized) {
          out.push(await directClientAdapter.run(s.sql, s.params))
        }
        return out
      },
    }
  }

  if (
    typeof drizzleDb.execute !== 'function' &&
    typeof drizzleDb.all !== 'function' &&
    typeof drizzleDb.run !== 'function'
  ) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'Drizzle database must expose $client, session.client, execute(), or SQLite all()/run() methods',
    )
  }

  const execRaw = async <T = Record<string, unknown>>(
    target: DrizzleDatabaseLike,
    sql: string,
    params: readonly unknown[],
    mode: 'query' | 'first' | 'run',
  ): Promise<DrizzleRawExecuteResult<T> | T[]> => {
    const translated = translateSqlPlaceholders(sql, resolvedDialect)
    const payload = buildDrizzleSqlPayload(translated, params, resolvedDialect)

    if (mode === 'query' && typeof target.all === 'function') {
      return await target.all<T>(payload, params)
    }
    if (mode === 'first' && typeof target.get === 'function') {
      const row = await target.get<T>(payload, params)
      return row ? [row] : []
    }
    if (mode === 'run' && typeof target.run === 'function') {
      return (await target.run(payload, params)) as DrizzleRawExecuteResult<T>
    }
    if (typeof target.execute === 'function') {
      return await target.execute<T>(payload, params)
    }
    if (typeof target.all === 'function') {
      return await target.all<T>(payload, params)
    }
    throw new AisaasError('VALIDATION_ERROR', 'Drizzle database does not support raw SQL execution')
  }

  return {
    dialect: resolvedDialect,
    async query<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T[]> {
      const raw = await execRaw<T>(drizzleDb, sql, params, 'query')
      return extractDrizzleRows<T>(raw)
    },
    async first<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T | null> {
      const raw = await execRaw<T>(drizzleDb, sql, params, 'first')
      const rows = extractDrizzleRows<T>(raw)
      return rows[0] ?? null
    },
    async run(sql: string, params: readonly unknown[] = []): Promise<SqlRunResult> {
      const raw = await execRaw(drizzleDb, sql, params, 'run')
      return { changes: extractDrizzleChanges(raw) }
    },
    async batch(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]> {
      if (statements.length === 0) return []
      const runBatchOn = async (target: DrizzleDatabaseLike): Promise<SqlRunResult[]> => {
        const out: SqlRunResult[] = []
        for (const s of statements) {
          const isSelect = SELECT_LIKE_RE.test(s.sql)
          const raw = await execRaw(target, s.sql, s.params ?? [], isSelect ? 'query' : 'run')
          out.push({ changes: isSelect ? 0 : extractDrizzleChanges(raw) })
        }
        return out
      }

      if (typeof drizzleDb.transaction === 'function') {
        return drizzleDb.transaction((tx) => runBatchOn(tx))
      }
      return runBatchOn(drizzleDb)
    },
  }
}

// ============================================================================
// Prisma Client Duck-Typed Adapter (zero runtime dep on `@prisma/client`)
// ============================================================================

export interface PrismaClientLike {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>
  $transaction?<T>(fn: (tx: PrismaClientLike) => Promise<T>): Promise<T>
  /** Optional internal engine config inspected for dialect auto-detection. */
  _engineConfig?: { activeProvider?: string }
}

function inferPrismaDialect(prisma: PrismaClientLike, explicit?: SqlDialect): SqlDialect {
  if (explicit) return explicit
  const detected = detectDialectString(prisma._engineConfig?.activeProvider)
  return detected ?? 'postgres'
}

/**
 * Wraps a Prisma Client instance into `@aisaaskit/kit`'s `SqlDatabaseAdapter`.
 * Automatically translates `?` -> `$1, $2, ...` for PostgreSQL (default) and keeps `?`
 * for SQLite/MySQL, with interactive `$transaction` batch support and zero runtime
 * dependency on `@prisma/client`.
 */
export function createPrismaSqlAdapter(
  prismaClient: PrismaClientLike,
  dialect?: SqlDialect,
): SqlDatabaseAdapter {
  if (
    !prismaClient ||
    typeof prismaClient.$queryRawUnsafe !== 'function' ||
    typeof prismaClient.$executeRawUnsafe !== 'function'
  ) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'prismaClient must provide $queryRawUnsafe() and $executeRawUnsafe() methods',
    )
  }

  const resolvedDialect = inferPrismaDialect(prismaClient, dialect)

  const runOn = async (
    client: PrismaClientLike,
    sql: string,
    params: readonly unknown[],
  ): Promise<SqlRunResult> => {
    const translated = translateSqlPlaceholders(sql, resolvedDialect)
    if (SELECT_LIKE_RE.test(translated)) {
      await client.$queryRawUnsafe(translated, ...params)
      return { changes: 0 }
    }
    const count = await client.$executeRawUnsafe(translated, ...params)
    return { changes: Number(count ?? 0) }
  }

  return {
    dialect: resolvedDialect,
    async query<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T[]> {
      const translated = translateSqlPlaceholders(sql, resolvedDialect)
      const rows = await prismaClient.$queryRawUnsafe<T[]>(translated, ...params)
      return Array.isArray(rows) ? rows : []
    },
    async first<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T | null> {
      const translated = translateSqlPlaceholders(sql, resolvedDialect)
      const rows = await prismaClient.$queryRawUnsafe<T[]>(translated, ...params)
      return Array.isArray(rows) && rows.length > 0 ? (rows[0] ?? null) : null
    },
    async run(sql: string, params: readonly unknown[] = []): Promise<SqlRunResult> {
      return runOn(prismaClient, sql, params)
    },
    async batch(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]> {
      if (statements.length === 0) return []
      const execBatch = async (client: PrismaClientLike): Promise<SqlRunResult[]> => {
        const out: SqlRunResult[] = []
        for (const s of statements) {
          out.push(await runOn(client, s.sql, s.params ?? []))
        }
        return out
      }
      if (typeof prismaClient.$transaction === 'function') {
        return prismaClient.$transaction((tx) => execBatch(tx))
      }
      return execBatch(prismaClient)
    },
  }
}
