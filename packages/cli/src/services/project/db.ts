import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { EXIT_CODES, TargetEnvSchema, type CommandSpec, type TargetEnv } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { writeFileAtomicSecure } from '../../core/atomic-fs.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import { importNodeSqlite } from '../../core/sqlite.js'
import { resolveWranglerConfigPath } from '../../core/project-paths.js'
import { CommandRegistry } from '../../core/registry.js'
import {
  createWranglerNotInstalledError,
  isNetworkTransientCloudflareD1Error,
  isWranglerMissingResult,
  runWranglerWithAuthFallback,
  runWranglerWithTransientRetry,
  type WranglerTransientRetryOptions,
} from '../../core/wrangler.js'
import { parseJsonc } from '../../core/yaml.js'
import { formatWranglerErrorTail, inspectWranglerEnvironments } from './env/index.js'

const DESTRUCTIVE_SQL_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'DROP TABLE', regex: /\bDROP\s+TABLE\b/i },
  { label: 'DROP COLUMN', regex: /\bDROP\s+COLUMN\b/i },
  { label: 'TRUNCATE', regex: /\bTRUNCATE\b/i },
  { label: 'DROP DATABASE', regex: /\bDROP\s+DATABASE\b/i },
]

function detectDestructiveSqlReasons(rawSql: string): string[] {
  const sanitized = stripSqlLiteralsAndComments(rawSql)
  const reasons = new Set<string>()
  for (const p of DESTRUCTIVE_SQL_PATTERNS) {
    if (p.regex.test(sanitized)) reasons.add(p.label)
  }

  for (const rawStmt of sanitized.split(';')) {
    const stmt = rawStmt.trim()
    if (!stmt) continue
    const delMatch = /\bDELETE\s+FROM\s+(?:[A-Za-z0-9_."`[\]]+\s*\.\s*)?(?:[A-Za-z0-9_]+|""|'')([\s\S]*)$/i.exec(
      stmt,
    )
    if (delMatch) {
      const rest = (delMatch[1] ?? '').trim()
      if (!/\bWHERE\b/i.test(rest)) {
        reasons.add('UNCONDITIONAL DELETE')
      } else if (
        /\bWHERE\s+(?:\(\s*)*1\s*=\s*1(?:\s*\))*\s*(?:$|\bRETURNING\b|\bLIMIT\b)/i.test(rest) ||
        /\bWHERE\s+(?:\(\s*)*TRUE(?:\s*\))*\s*(?:$|\bRETURNING\b|\bLIMIT\b)/i.test(rest)
      ) {
        reasons.add('UNCONDITIONAL DELETE')
      }
    }
  }

  return Array.from(reasons)
}

export interface MigrationFileInfo {
  file: string
  destructive: boolean
  destructive_reasons: string[]
  applied: boolean
}

export function resolveProjectMigrationsDir(
  projectDir: string,
  env: TargetEnv = 'local',
  opts?: { createDefault?: boolean; configPath?: string },
): string | null {
  const root = resolve(projectDir)
  const target = inspectWranglerD1Target(root, env, { configPath: opts?.configPath })
  if (target.migrationsDir && target.configPath) {
    const absFromWrangler = resolve(dirname(target.configPath), target.migrationsDir)
    if (existsSync(absFromWrangler)) return absFromWrangler
  }

  for (const rel of ['database/migrations', 'migrations', 'worker/migrations']) {
    const candidate = resolve(root, rel)
    if (existsSync(candidate)) return candidate
  }

  if (opts?.createDefault) {
    if (target.migrationsDir && target.configPath) {
      return resolve(dirname(target.configPath), target.migrationsDir)
    }
    return resolve(root, 'database', 'migrations')
  }
  return null
}

export function scanMigrations(
  projectDir: string,
  env: string,
  configPathOverride?: string,
): MigrationFileInfo[] {
  const targetEnv: TargetEnv =
    env === 'sandbox' || env === 'production' || env === 'local' ? env : 'local'
  const migrationsDir = resolveProjectMigrationsDir(projectDir, targetEnv, {
    configPath: configPathOverride,
  })
  if (!migrationsDir || !existsSync(migrationsDir)) return []

  const stateFile = resolve(projectDir, '.aisaas', 'state', `migrations-${env}.json`)
  const appliedSet = new Set<string>()
  if (existsSync(stateFile)) {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as { applied?: string[] }
      for (const f of parsed.applied ?? []) appliedSet.add(f)
    } catch {
      // Ignore malformed state
    }
  }

  return readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((file) => {
      const sql = readFileSync(join(migrationsDir, file), 'utf8')
      const reasons = detectDestructiveSqlReasons(sql)
      return {
        file,
        destructive: reasons.length > 0,
        destructive_reasons: reasons,
        applied: appliedSet.has(file),
      }
    })
}

export function scanMigrationsWithRemoteSync(
  projectDir: string,
  env: TargetEnv,
  configPathOverride?: string,
): MigrationFileInfo[] {
  const local = scanMigrations(projectDir, env, configPathOverride)
  if (env === 'local' || local.every((m) => m.applied)) return local
  if (process.env.AISAAS_DB_DRY_LOCAL === '1' || (process.env.VITEST && process.env.AISAAS_D1_REMOTE_SYNC_TEST !== '1')) {
    return local
  }
  const target = inspectWranglerD1MigrationTarget(projectDir, env, configPathOverride)
  if (!target.hasWranglerConfig || !target.hasD1Binding) return local

  const args = ['d1', 'execute', target.binding, '--remote', '--json', '--command', 'SELECT name FROM d1_migrations;']
  if (target.configPath) args.push('--config', target.configPath)
  if (target.hasEnvBlock) args.push('--env', env)

  try {
    const res = runWranglerWithAuthFallback(args, {
      cwd: projectDir,
      timeoutMs: 8000,
    })
    if (res.status !== 0 || !res.stdout) return local
    const jsonStart = res.stdout.indexOf('[')
    if (jsonStart < 0) return local
    const parsed = JSON.parse(res.stdout.slice(jsonStart)) as Array<{ results?: Array<{ name?: string }> }>
    const remoteApplied = new Set<string>()
    for (const block of parsed) {
      for (const row of block.results ?? []) {
        if (typeof row.name === 'string' && row.name.trim()) remoteApplied.add(row.name.trim())
      }
    }
    if (remoteApplied.size === 0) return local
    const updated = local.map((m) => ({ ...m, applied: m.applied || remoteApplied.has(m.file) }))
    const newlyReconciled = updated.filter((m, idx) => m.applied && !local[idx]!.applied)
    if (newlyReconciled.length > 0) {
      const stateFile = resolve(projectDir, '.aisaas', 'state', `migrations-${env}.json`)
      mkdirSync(dirname(stateFile), { recursive: true })
      const allApplied = updated.filter((m) => m.applied).map((m) => m.file)
      writeFileSync(
        stateFile,
        JSON.stringify({ env, applied: allApplied, updated_at: new Date().toISOString() }, null, 2) + '\n',
        'utf8',
      )
    }
    return updated
  } catch {
    return local
  }
}

const DB_STATUS_SPEC: CommandSpec = {
  id: 'project.db.status',
  path: ['project', 'db', 'status'],
  summary: 'Inspect database schema and pending/applied SQL migrations including destructive change flags',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      schema_present: { type: 'boolean' },
      migrations: { type: 'array' },
      pending_count: { type: 'number' },
      has_destructive_pending: { type: 'boolean' },
      local_sqlite_source: { type: 'string' },
      local_sqlite_path: { type: 'string' },
      d1_migrations_detected: { type: 'number' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['db.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking pending database migrations before planning a deployment'],
  avoidWhen: [],
  examples: ['aisaaskit project db status --env sandbox --json'],
}

const MUTATING_SQL_KEYWORDS_RE =
  /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE\s+INTO|OR\s+REPLACE|TRUNCATE|ATTACH|DETACH|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i

const READ_ONLY_PRAGMA_ALLOWLIST = new Set([
  'table_info',
  'table_list',
  'index_list',
  'index_info',
  'foreign_key_list',
  'database_list',
  'compile_options',
  'collation_list',
  'table_xinfo',
])

function stripSqlLiteralsAndComments(sql: string): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]
    const next = sql[i + 1]
    // Line comment
    if (ch === '-' && next === '-') {
      i += 2
      while (i < sql.length && sql[i] !== '\n') i++
      out += ' '
      continue
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i += 2
      out += ' '
      continue
    }
    // Single-quoted string literal
    if (ch === "'") {
      i++
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2
          continue
        }
        if (sql[i] === "'") {
          i++
          break
        }
        i++
      }
      out += " '' "
      continue
    }
    // Double-quoted identifier
    if (ch === '"') {
      i++
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2
          continue
        }
        if (sql[i] === '"') {
          i++
          break
        }
        i++
      }
      out += ' "" '
      continue
    }
    // SQLite backtick-quoted identifier
    if (ch === '`') {
      i++
      while (i < sql.length) {
        if (sql[i] === '`' && sql[i + 1] === '`') {
          i += 2
          continue
        }
        if (sql[i] === '`') {
          i++
          break
        }
        i++
      }
      out += ' "" '
      continue
    }
    // SQLite bracket-quoted identifier ([...])
    if (ch === '[') {
      i++
      while (i < sql.length && sql[i] !== ']') {
        i++
      }
      if (i < sql.length && sql[i] === ']') i++
      out += ' "" '
      continue
    }
    out += ch
    i++
  }
  return out
}

export function assertReadOnlySql(rawSql: string): void {
  const sanitized = stripSqlLiteralsAndComments(rawSql).trim()
  if (!sanitized) {
    throw new CliExecutionError({
      code: 'EMPTY_SQL',
      category: 'args',
      reason: 'SQL query cannot be empty.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  // Strip trailing semicolons only; any interior semicolon indicates multi-statement SQL
  const withoutTrailingSemi = sanitized.replace(/;+\s*$/, '')
  if (withoutTrailingSemi.includes(';')) {
    throw new CliExecutionError({
      code: 'SQL_WRITE_FORBIDDEN',
      category: 'authorization',
      reason: 'Multi-statement SQL is forbidden in read-only `db query`.',
      exitCode: EXIT_CODES.FORBIDDEN,
      hint: 'Execute a single read-only SELECT, PRAGMA, or EXPLAIN statement.',
    })
  }

  const firstWord = withoutTrailingSemi.match(/^([A-Za-z]+)/)?.[1]?.toUpperCase()
  if (!firstWord || !['SELECT', 'PRAGMA', 'EXPLAIN', 'WITH'].includes(firstWord)) {
    throw new CliExecutionError({
      code: 'SQL_WRITE_FORBIDDEN',
      category: 'authorization',
      reason: `Mutating or unsupported SQL statement "${firstWord ?? 'UNKNOWN'}" is forbidden in read-only \`db query\`. Only SELECT, PRAGMA, and EXPLAIN are permitted.`,
      exitCode: EXIT_CODES.FORBIDDEN,
      hint: 'Use `project db migrate` or `project db seed` for schema or data modifications.',
    })
  }

  if (firstWord === 'PRAGMA') {
    if (withoutTrailingSemi.includes('=')) {
      throw new CliExecutionError({
        code: 'SQL_WRITE_FORBIDDEN',
        category: 'authorization',
        reason: 'PRAGMA assignment statements are forbidden in read-only `db query`.',
        exitCode: EXIT_CODES.FORBIDDEN,
      })
    }
    const pragmaMatch = /^PRAGMA\s+(?:[A-Za-z_][A-Za-z0-9_]*\s*\.\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?$/i.exec(
      withoutTrailingSemi,
    )
    const pragmaName = pragmaMatch?.[1]?.toLowerCase() ?? ''
    const hasParenArg = withoutTrailingSemi.includes('(')
    if (!pragmaMatch || !READ_ONLY_PRAGMA_ALLOWLIST.has(pragmaName)) {
      if (hasParenArg || !pragmaName || !READ_ONLY_PRAGMA_ALLOWLIST.has(pragmaName)) {
        throw new CliExecutionError({
          code: 'SQL_WRITE_FORBIDDEN',
          category: 'authorization',
          reason: `PRAGMA "${pragmaName || 'unknown'}" is not in the read-only allowlist for \`db query\`.`,
          exitCode: EXIT_CODES.FORBIDDEN,
          hint: `Allowed read-only PRAGMAs: ${Array.from(READ_ONLY_PRAGMA_ALLOWLIST).join(', ')}.`,
        })
      }
    }
  }

  const forbiddenMatch = withoutTrailingSemi.match(MUTATING_SQL_KEYWORDS_RE)
  if (forbiddenMatch) {
    throw new CliExecutionError({
      code: 'SQL_WRITE_FORBIDDEN',
      category: 'authorization',
      reason: `Mutating SQL keyword "${forbiddenMatch[0].toUpperCase()}" is forbidden in read-only \`db query\`.`,
      exitCode: EXIT_CODES.FORBIDDEN,
      hint: 'db query strictly permits read-only SELECT, PRAGMA, and EXPLAIN statements.',
    })
  }
}

export type LocalSqliteSource = 'wrangler_d1' | 'local_sqlite' | 'explicit'

export interface ResolvedLocalSqlite {
  path: string
  source: LocalSqliteSource
}

export function resolveLocalSqliteTarget(
  projectDir: string,
  explicitDb?: string,
): ResolvedLocalSqlite | null {
  if (explicitDb) {
    return { path: resolve(projectDir, explicitDb), source: 'explicit' }
  }

  const miniflareD1Dir = resolve(
    projectDir,
    '.wrangler',
    'state',
    'v3',
    'd1',
    'miniflare-D1DatabaseObject',
  )
  if (existsSync(miniflareD1Dir)) {
    try {
      const candidates = readdirSync(miniflareD1Dir)
        .filter((name) => name.endsWith('.sqlite') && !name.endsWith('-shm') && !name.endsWith('-wal'))
        .map((name) => {
          const full = join(miniflareD1Dir, name)
          try {
            const st = statSync(full)
            return st.isFile() && st.size > 0 ? { path: full, mtimeMs: st.mtimeMs, name } : null
          } catch {
            return null
          }
        })
        .filter((item): item is { path: string; mtimeMs: number; name: string } => item !== null)
        .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
      if (candidates.length > 0) {
        return { path: candidates[0]!.path, source: 'wrangler_d1' }
      }
    } catch {
      // Ignore unreadable wrangler local D1 state directory
    }
  }

  const primary = resolve(projectDir, '.aisaas', 'local.sqlite')
  if (existsSync(primary)) {
    return { path: primary, source: 'local_sqlite' }
  }

  const fallbacks = [
    resolve(projectDir, '.aisaas', 'local.db'),
    resolve(projectDir, 'database', 'local.sqlite'),
    resolve(projectDir, 'database', 'local.db'),
  ]
  for (const c of fallbacks) {
    if (existsSync(c)) return { path: c, source: 'local_sqlite' }
  }
  return null
}

export function resolveLocalSqlitePath(projectDir: string, explicitDb?: string): string | null {
  return resolveLocalSqliteTarget(projectDir, explicitDb)?.path ?? null
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = []
  let current = ''
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]!
    const next = sql[i + 1]
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') {
        current += sql[i]
        i++
      }
      continue
    }
    if (ch === '/' && next === '*') {
      current += '/*'
      i += 2
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) {
        current += sql[i]
        i++
      }
      if (i < sql.length) {
        current += '*/'
        i += 2
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      current += ch
      i++
      while (i < sql.length) {
        current += sql[i]
        if (sql[i] === quote && sql[i + 1] === quote) {
          current += sql[i + 1]
          i += 2
          continue
        }
        if (sql[i] === quote) {
          i++
          break
        }
        i++
      }
      continue
    }
    if (ch === ';') {
      const trimmed = current.trim()
      if (trimmed) statements.push(trimmed)
      current = ''
      i++
      continue
    }
    current += ch
    i++
  }
  const tail = current.trim()
  if (tail) statements.push(tail)
  return statements
}

export async function readLocalD1AppliedMigrations(
  projectDir: string,
  explicitDb?: string,
): Promise<{ applied: string[]; db_path: string | null; source: LocalSqliteSource | null }> {
  const resolved = resolveLocalSqliteTarget(projectDir, explicitDb)
  if (!resolved || !existsSync(resolved.path)) {
    return { applied: [], db_path: resolved?.path ?? null, source: resolved?.source ?? null }
  }
  try {
    const { DatabaseSync } = await importNodeSqlite()
    const db = new DatabaseSync(resolved.path, { readOnly: true })
    try {
      const tableRow = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'")
        .get() as { name?: string } | undefined
      if (!tableRow?.name) {
        return { applied: [], db_path: resolved.path, source: resolved.source }
      }
      const rows = db
        .prepare('SELECT name FROM d1_migrations')
        .all() as Array<{ name?: unknown }>
      const applied = rows
        .map((r) => (typeof r.name === 'string' ? r.name.trim() : ''))
        .filter(Boolean)
      return { applied, db_path: resolved.path, source: resolved.source }
    } finally {
      db.close()
    }
  } catch {
    return { applied: [], db_path: resolved.path, source: resolved.source }
  }
}

function recordLocalD1MigrationsBestEffort(
  db: { exec: (sql: string) => void; prepare?: (sql: string) => { run: (...args: any[]) => unknown } },
  appliedFiles: string[],
): void {
  if (appliedFiles.length === 0) return
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);',
    )
    if (typeof db.prepare === 'function') {
      const stmt = db.prepare('INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)')
      for (const file of appliedFiles) {
        stmt.run(file)
      }
    } else {
      for (const file of appliedFiles) {
        const escaped = file.replace(/'/g, "''")
        db.exec(`INSERT OR IGNORE INTO d1_migrations (name) VALUES ('${escaped}');`)
      }
    }
  } catch {
    // Best-effort tracking; never fail seed if d1_migrations schema differs
  }
}

function applyLocalMigrationsBestEffort(
  db: {
    exec: (sql: string) => void
    prepare?: (sql: string) => { run: (...args: any[]) => unknown; get?: (...args: any[]) => unknown; all?: (...args: any[]) => unknown[] }
  },
  projectDir: string,
  configPathOverride?: string,
): string[] {
  const migrationsDir = resolveProjectMigrationsDir(projectDir, 'local', {
    configPath: configPathOverride,
  })
  if (!migrationsDir || !existsSync(migrationsDir)) return []
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
  const alreadyApplied = new Set<string>()
  if (typeof db.prepare === 'function') {
    try {
      const tableRow = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'")
        .get?.() as { name?: string } | undefined
      if (tableRow?.name) {
        const rows = (db.prepare('SELECT name FROM d1_migrations').all?.() ?? []) as Array<{ name?: unknown }>
        for (const r of rows) {
          if (typeof r.name === 'string' && r.name.trim()) alreadyApplied.add(r.name.trim())
        }
      }
    } catch {
      // ignore unreadable d1_migrations table
    }
  }
  const applied: string[] = []

  for (const file of files) {
    if (alreadyApplied.has(file)) continue
    const rawSql = readFileSync(join(migrationsDir, file), 'utf8').trim()
    if (!rawSql) continue
    const idempotentSql = rawSql
      .replace(/\bCREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/gi, 'CREATE TABLE IF NOT EXISTS ')
      .replace(
        /\bCREATE\s+(UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS\b)/gi,
        'CREATE $1INDEX IF NOT EXISTS ',
      )
    try {
      db.exec(idempotentSql)
      applied.push(file)
    } catch {
      let anySucceeded = false
      for (const stmt of splitSqlStatements(idempotentSql)) {
        const bare = stripSqlLiteralsAndComments(stmt).trim()
        if (!bare) continue
        try {
          db.exec(stmt)
          anySucceeded = true
        } catch (stmtErr) {
          const msg = stmtErr instanceof Error ? stmtErr.message : String(stmtErr)
          if (/already exists|duplicate column name/i.test(msg)) {
            anySucceeded = true
          }
        }
      }
      if (anySucceeded) {
        applied.push(file)
      }
    }
  }
  recordLocalD1MigrationsBestEffort(db, applied)
  return applied
}

function findWranglerD1Info(
  projectDir: string,
  env: TargetEnv,
  configPathOverride?: string,
): {
  database_name: string
  database_id: string | null
  binding: string
  config_path: string | null
  has_env_block: boolean
} {
  const d1Target = inspectWranglerD1Target(projectDir, env, { configPath: configPathOverride })
  if (d1Target.hasD1Binding) {
    return {
      database_name: d1Target.databaseName ?? d1Target.binding,
      database_id: d1Target.databaseId ?? null,
      binding: d1Target.binding,
      config_path: d1Target.configPath,
      has_env_block: d1Target.hasEnvBlock,
    }
  }
  const { environments } = inspectWranglerEnvironments(projectDir, configPathOverride)
  const target = environments.find((e) => e.env === env)
  const dbId = target?.d1_ids[0] ?? null
  const dbName = target ? `${target.worker_name}-db` : `aisaas-${env}-db`
  return {
    database_name: dbName,
    database_id: dbId,
    binding: 'DB',
    config_path: d1Target.configPath,
    has_env_block: d1Target.hasEnvBlock,
  }
}

export interface WranglerD1DatabaseEntry {
  binding: string
  database_name: string | null
  database_id: string | null
  migrations_dir?: string | null
}

export interface WranglerD1MigrationTarget {
  hasWranglerConfig: boolean
  configPath: string | null
  hasEnvBlock: boolean
  hasD1Binding: boolean
  binding: string
  databaseName: string | null
  databaseId?: string | null
  migrationsDir?: string | null
  allDatabases?: WranglerD1DatabaseEntry[]
}

export function inspectWranglerD1Target(
  projectDir: string,
  env: TargetEnv,
  opts?: { configPath?: string; database?: string },
): WranglerD1MigrationTarget {
  const explicitConfigPath = opts?.configPath?.trim()
    ? resolve(projectDir, opts.configPath.trim())
    : null
  const resolvedPath =
    explicitConfigPath && existsSync(explicitConfigPath)
      ? explicitConfigPath
      : resolveWranglerConfigPath(projectDir)?.absolute ?? null
  const explicitDb = opts?.database?.trim() || undefined

  if (!resolvedPath) {
    if (explicitDb) {
      return {
        hasWranglerConfig: false,
        configPath: null,
        hasEnvBlock: false,
        hasD1Binding: true,
        binding: explicitDb,
        databaseName: explicitDb,
        databaseId: null,
        allDatabases: [],
      }
    }
    return {
      hasWranglerConfig: false,
      configPath: null,
      hasEnvBlock: false,
      hasD1Binding: false,
      binding: 'DB',
      databaseName: null,
      databaseId: null,
      allDatabases: [],
    }
  }

  const raw = readFileSync(resolvedPath, 'utf8')
  let hasEnvBlock = false
  let entries: WranglerD1DatabaseEntry[] = []

  if (resolvedPath.endsWith('.toml')) {
    const envBlockRe = new RegExp(`^\\s*\\[{1,2}env\\.${env}(?:\\.|\\])`, 'm')
    hasEnvBlock = envBlockRe.test(raw)
    const extractTomlBlocks = (pattern: RegExp): WranglerD1DatabaseEntry[] => {
      const list: WranglerD1DatabaseEntry[] = []
      for (const m of raw.matchAll(pattern)) {
        const block = m[1] ?? ''
        const binding = /^\s*binding\s*=\s*['"]([^'"]+)['"]/m.exec(block)?.[1]?.trim() || 'DB'
        const database_name =
          /^\s*database_name\s*=\s*['"]([^'"]+)['"]/m.exec(block)?.[1]?.trim() || null
        const database_id =
          /^\s*database_id\s*=\s*['"]([^'"]+)['"]/m.exec(block)?.[1]?.trim() || null
        const migrations_dir =
          /^\s*migrations_dir\s*=\s*['"]([^'"]+)['"]/m.exec(block)?.[1]?.trim() || null
        list.push({ binding, database_name, database_id, migrations_dir })
      }
      return list
    }
    const envEntries = hasEnvBlock
      ? extractTomlBlocks(
          new RegExp(`\\[\\[env\\.${env}\\.d1_databases\\]\\]([\\s\\S]*?)(?=\\r?\\n\\s*\\[|(?![\\s\\S]))`, 'g'),
        )
      : []
    const rootEntries = extractTomlBlocks(
      /\[\[d1_databases\]\]([\s\S]*?)(?=\r?\n\s*\[|(?![\s\S]))/g,
    )
    entries = envEntries.length > 0 ? envEntries : rootEntries
  } else {
    try {
      interface RawD1Entry {
        binding?: string
        database_name?: string
        database_id?: string
        migrations_dir?: string
      }
      interface RawWrangler {
        d1_databases?: RawD1Entry[]
        env?: Record<string, { d1_databases?: RawD1Entry[] }>
      }
      const parsed = parseJsonc<RawWrangler>(raw)
      const envBlock = parsed.env?.[env]
      hasEnvBlock = Boolean(envBlock)
      const rawList =
        Array.isArray(envBlock?.d1_databases) && envBlock.d1_databases.length > 0
          ? envBlock.d1_databases
          : Array.isArray(parsed.d1_databases) && parsed.d1_databases.length > 0
            ? parsed.d1_databases
            : []
      entries = rawList.map((e) => ({
        binding: e.binding?.trim() || 'DB',
        database_name: e.database_name?.trim() || null,
        database_id: e.database_id?.trim() || null,
        migrations_dir: e.migrations_dir?.trim() || null,
      }))
    } catch {
      return {
        hasWranglerConfig: true,
        configPath: resolvedPath,
        hasEnvBlock: false,
        hasD1Binding: Boolean(explicitDb),
        binding: explicitDb ?? 'DB',
        databaseName: explicitDb ?? null,
        databaseId: null,
        allDatabases: [],
      }
    }
  }

  if (explicitDb) {
    const matched = entries.find(
      (e) => e.database_name === explicitDb || e.binding === explicitDb,
    )
    if (matched) {
      return {
        hasWranglerConfig: true,
        configPath: resolvedPath,
        hasEnvBlock,
        hasD1Binding: true,
        binding: matched.binding,
        databaseName: matched.database_name ?? matched.binding,
        databaseId: matched.database_id,
        migrationsDir: matched.migrations_dir ?? null,
        allDatabases: entries,
      }
    }
    return {
      hasWranglerConfig: true,
      configPath: resolvedPath,
      hasEnvBlock,
      hasD1Binding: true,
      binding: explicitDb,
      databaseName: explicitDb,
      databaseId: null,
      allDatabases: entries,
    }
  }

  if (entries.length === 0) {
    return {
      hasWranglerConfig: true,
      configPath: resolvedPath,
      hasEnvBlock,
      hasD1Binding: false,
      binding: 'DB',
      databaseName: null,
      databaseId: null,
      allDatabases: [],
    }
  }

  const first = entries[0]!
  return {
    hasWranglerConfig: true,
    configPath: resolvedPath,
    hasEnvBlock,
    hasD1Binding: true,
    binding: first.binding,
    databaseName: first.database_name,
    databaseId: first.database_id,
    migrationsDir: first.migrations_dir ?? null,
    allDatabases: entries,
  }
}

export function inspectWranglerD1MigrationTarget(
  projectDir: string,
  env: TargetEnv,
  configPathOverride?: string,
): WranglerD1MigrationTarget {
  return inspectWranglerD1Target(projectDir, env, { configPath: configPathOverride })
}

const D1_ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g

const D1_NON_TRANSIENT_ERROR_RE =
  /no such table|no such column|syntax error|SQLITE_ERROR|SQLITE_CONSTRAINT|SQLITE_MISUSE|authentication\s+error|invalid\s+(?:access|api)\s+token|\[code:\s*10000\]|\[code:\s*9109\]|unauthorized\s+to\s+access\s+requested\s+resource|\[code:\s*7404\]|database\s+not\s+found/i

const D1_TRANSIENT_ERROR_RE =
  /A request to the Cloudflare API|fetch failed|ETIMEDOUT|ECONNRESET|UND_ERR_SOCKET|\b50[234]\s+(?:bad\s+gateway|service\s+unavailable|gateway\s+time-?out|upstream)\b|\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s*code)?|response(?:\s*code|\s*status)?|error(?:\s*code)?|api|(?:returned|received)(?:\s+(?:http|status|code|response))?)\s*[:=#]?\s*50[234]\b|timeout|timed out|socket hang up|temporarily unavailable/i

const D1_WRANGLER_BOILERPLATE_RE =
  /If you think this is a bug|Please create an issue|workers-sdk\/issues|Logs were written to/i

const D1_REMOTE_QUERY_RETRY_BACKOFFS_MS = [300, 700] as const

export function isTransientRemoteD1QueryError(output: string, error?: Error): boolean {
  const errCode = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
  const combined = [output, error?.message ?? '', errCode].filter(Boolean).join('\n')
  if (!combined.trim()) return false
  if (D1_NON_TRANSIENT_ERROR_RE.test(combined)) return false
  return errCode === 'ETIMEDOUT' || D1_TRANSIENT_ERROR_RE.test(combined)
}

function extractWranglerErrorJsonMessage(text: string): string | null {
  let searchFrom = 0
  while (searchFrom < text.length) {
    const start = text.indexOf('{', searchFrom)
    if (start < 0) break

    let depth = 0
    let inString = false
    let escaped = false
    let end = -1
    for (let i = start; i < text.length; i++) {
      const ch = text[i]!
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') {
        inString = true
        continue
      }
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) {
          end = i
          break
        }
      }
    }

    if (end > start) {
      try {
        const parsed = JSON.parse(text.slice(start, end + 1)) as {
          error?: {
            text?: unknown
            notes?: Array<string | { text?: unknown }>
          }
        }
        if (parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object') {
          const errObj = parsed.error
          const mainText = typeof errObj.text === 'string' ? errObj.text.trim() : ''
          const noteTexts: string[] = []
          if (Array.isArray(errObj.notes)) {
            for (const note of errObj.notes) {
              const rawNote =
                typeof note === 'string'
                  ? note
                  : note && typeof note === 'object' && typeof note.text === 'string'
                    ? note.text
                    : ''
              const cleanedNote = rawNote.trim()
              if (cleanedNote && !D1_WRANGLER_BOILERPLATE_RE.test(cleanedNote)) {
                noteTexts.push(cleanedNote)
              }
            }
          }
          if (mainText && noteTexts.length > 0) {
            return `${mainText} — ${noteTexts.join('; ')}`
          }
          if (mainText) return mainText
          if (noteTexts.length > 0) return noteTexts.join('; ')
        }
      } catch {
        // Not valid JSON; keep scanning
      }
    }
    searchFrom = start + 1
  }
  return null
}

export function formatWranglerD1Error(
  stdout: string,
  stderr: string,
  error?: Error,
  status?: number | null,
  maxChars = 1200,
): string {
  const cleanStderr = (stderr ?? '').replace(D1_ANSI_RE, '')
  const cleanStdout = (stdout ?? '').replace(D1_ANSI_RE, '')

  const jsonMsg =
    extractWranglerErrorJsonMessage(cleanStderr) ?? extractWranglerErrorJsonMessage(cleanStdout)
  if (jsonMsg) {
    return jsonMsg.length > maxChars ? jsonMsg.slice(0, maxChars).trimEnd() : jsonMsg
  }

  const formattedTail = formatWranglerErrorTail(cleanStdout, cleanStderr, maxChars)
  const errCode = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
  if (errCode === 'ETIMEDOUT') {
    const msg = error?.message || 'ETIMEDOUT'
    return formattedTail ? `${msg} — ${formattedTail}` : msg
  }
  if (formattedTail) return formattedTail
  return error?.message || `wrangler exited with status ${status ?? 1}`
}

export async function executeRemoteD1QueryWithRetry(
  wranglerArgs: string[],
  opts: { cwd: string; timeoutMs?: number; backoffsMs?: readonly number[] },
  runner: typeof runWranglerWithAuthFallback = runWranglerWithAuthFallback,
): Promise<{
  res: ReturnType<typeof runWranglerWithAuthFallback>
  attempts: number
  retriedTransient: boolean
}> {
  const backoffs = opts.backoffsMs ?? D1_REMOTE_QUERY_RETRY_BACKOFFS_MS
  let attempt = 0
  while (true) {
    const res = runner(wranglerArgs, {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs ?? 30_000,
    })
    if (!res.error && !res.signal && res.status === 0) {
      return { res, attempts: attempt + 1, retriedTransient: attempt > 0 }
    }
    if (res.signal) {
      return { res, attempts: attempt + 1, retriedTransient: attempt > 0 }
    }
    if (isWranglerMissingResult(res)) {
      return { res, attempts: attempt + 1, retriedTransient: attempt > 0 }
    }
    const combined = `${res.stdout}\n${res.stderr}`
    if (attempt < backoffs.length && isTransientRemoteD1QueryError(combined, res.error)) {
      await new Promise((r) => setTimeout(r, backoffs[attempt]!))
      attempt += 1
      continue
    }
    return { res, attempts: attempt + 1, retriedTransient: attempt > 0 }
  }
}

function parseWranglerD1JsonOutput(stdout: string): {
  rows: Array<Record<string, unknown>>
  meta: Record<string, unknown> | null
} {
  const start = stdout.indexOf('[')
  if (start < 0) {
    throw new Error(`Wrangler did not emit JSON array output: ${stdout.trim().slice(-400)}`)
  }
  const end = stdout.lastIndexOf(']')
  const slice = end > start ? stdout.slice(start, end + 1) : stdout.slice(start)
  const parsed = JSON.parse(slice) as Array<{
    results?: Array<Record<string, unknown>>
    meta?: Record<string, unknown>
    success?: boolean
  }>
  if (!Array.isArray(parsed)) {
    throw new Error('Unexpected non-array Wrangler D1 JSON output.')
  }
  const rows: Array<Record<string, unknown>> = []
  let meta: Record<string, unknown> | null = null
  for (const block of parsed) {
    if (Array.isArray(block?.results)) {
      for (const row of block.results) {
        rows.push(row && typeof row === 'object' ? { ...row } : { value: row })
      }
    }
    if (block?.meta && typeof block.meta === 'object') {
      meta = block.meta
    }
  }
  return { rows, meta }
}

export function parseWranglerAppliedMigrationCount(output: string): number | null {
  if (!output) return null
  if (/no migrations to apply/i.test(output)) return 0
  const checkMarkRows = output
    .split(/\r?\n/)
    .filter((line) => /\.sql\b/i.test(line) && /✅|\bapplied\b|\bsuccess\b/i.test(line))
  if (checkMarkRows.length > 0) return checkMarkRows.length
  const appliedMatch = output.match(/\bapplied\s+(\d+)\s+migration/i)
  if (appliedMatch) return Number(appliedMatch[1])
  return null
}

function executeWranglerD1MigrateLocal(
  projectDir: string,
  target: WranglerD1MigrationTarget,
): { command: string[]; output: string; appliedCount: number | null } {
  const args = ['d1', 'migrations', 'apply', target.binding, '--local']
  if (target.configPath) {
    args.push('--config', target.configPath)
  }

  const res = runWranglerWithAuthFallback(args, {
    cwd: projectDir,
    forceUnsetApiToken: true,
    env: { ...process.env, CI: 'true' },
    input: 'y\n',
    timeoutMs: 60_000,
  })

  const stderrSnippet = res.stderr.trim().slice(-2000)
  const combined = `${res.stdout}\n${res.stderr}`.trim()
  if (res.error || res.status !== 0) {
    const tail = (
      stderrSnippet ||
      combined ||
      res.error?.message ||
      `wrangler exited with status ${res.status ?? 1}`
    ).slice(-2000)
    if (isWranglerMissingResult(res)) {
      throw createWranglerNotInstalledError(projectDir, tail)
    }
    throw new CliExecutionError({
      code: 'D1_LOCAL_MIGRATE_FAILED',
      category: 'execution',
      reason: `Local D1 migration failed via \`${res.command.join(' ')}\` (exit ${res.status ?? 1}): ${tail}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      hint: 'Verify local SQL migration syntax in database/migrations/ and D1 binding in wrangler config.',
      data: {
        env: 'local',
        binding: target.binding,
        command: res.command,
        exit_status: res.status ?? 1,
        output: tail,
      },
    })
  }

  return {
    command: res.command,
    output: combined.slice(-2000),
    appliedCount: parseWranglerAppliedMigrationCount(combined),
  }
}

export async function executeWranglerD1MigrateRemote(
  projectDir: string,
  env: Exclude<TargetEnv, 'local'>,
  target: WranglerD1MigrationTarget,
  _explicitConfig = false,
  retryOpts?: WranglerTransientRetryOptions & {
    runner?: typeof runWranglerWithAuthFallback
  },
): Promise<{
  command: string[]
  output: string
  retriedWithoutApiToken: boolean
  appliedCount: number | null
  attempts: number
  retriedTransient: boolean
}> {
  const baseArgs = ['d1', 'migrations', 'apply', target.binding, '--remote']
  if (target.hasEnvBlock) {
    baseArgs.push('--env', env)
  }
  if (target.configPath) {
    baseArgs.push('--config', target.configPath)
  }

  const runOpts = {
    cwd: projectDir,
    env: { ...process.env, CI: 'true' },
    timeoutMs: 120_000,
  }

  const baseRunner = retryOpts?.runner ?? runWranglerWithAuthFallback
  let useForceFlag = true
  // Pass `-y` (Wrangler's non-interactive --force flag) alongside CI=true & closed stdin so
  // remote migrations never hang on confirmation prompts; fall back without `-y` on older Wrangler.
  const wrappedRunner: typeof runWranglerWithAuthFallback = (args, opts) => {
    const activeArgs = useForceFlag ? [...args, '-y'] : args
    const firstRes = baseRunner(activeArgs, opts)
    const firstCombined = `${firstRes.stdout}\n${firstRes.stderr}`.trim()
    if (
      useForceFlag &&
      (firstRes.error || firstRes.status !== 0) &&
      /unknown arguments?:\s*-?y\b/i.test(firstCombined)
    ) {
      useForceFlag = false
      return baseRunner(args, opts)
    }
    return firstRes
  }

  const { res, attempts, retriedTransient } = await runWranglerWithTransientRetry(
    baseArgs,
    runOpts,
    {
      backoffsMs: retryOpts?.backoffsMs,
      sleep: retryOpts?.sleep,
    },
    wrappedRunner,
  )
  const combined = `${res.stdout}\n${res.stderr}`.trim()

  if (res.error || res.signal || res.status !== 0) {
    const tail = (
      combined ||
      res.error?.message ||
      (res.signal
        ? `wrangler terminated by signal ${res.signal}`
        : `wrangler exited with status ${res.status ?? 1}`)
    ).slice(-2000)
    if (isWranglerMissingResult(res)) {
      throw createWranglerNotInstalledError(projectDir, tail)
    }
    throw new CliExecutionError({
      code: 'WRANGLER_D1_MIGRATE_FAILED',
      category: 'execution',
      reason: `Remote D1 migration failed via \`${res.command.join(' ')}\` (${res.signal ? `signal ${res.signal}` : `exit ${res.status ?? 1}`}): ${tail}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: !res.signal && isNetworkTransientCloudflareD1Error(combined, res.error),
      hint: 'Verify Cloudflare OAuth login (`wrangler whoami`), D1 database_id in wrangler config, and SQL syntax.',
      data: {
        env,
        binding: target.binding,
        command: res.command,
        exit_status: res.status ?? 1,
        ...(res.signal ? { signal: res.signal } : {}),
        attempts,
        retried_transient: retriedTransient,
        retried_without_api_token: res.retriedWithoutApiToken,
        output: tail,
      },
    })
  }

  return {
    command: res.command,
    output: combined.slice(-2000),
    retriedWithoutApiToken: res.retriedWithoutApiToken,
    appliedCount: parseWranglerAppliedMigrationCount(combined),
    attempts,
    retriedTransient,
  }
}

const DB_MIGRATE_SPEC: CommandSpec = {
  id: 'project.db.migrate',
  path: ['project', 'db', 'migrate'],
  summary:
    'Apply pending incremental SQL migrations to target env (safe to re-run: already-applied migrations are skipped); blocks destructive migrations without explicit approval',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
      'approve-destructive': {
        type: 'string',
        description: 'Explicit human approval token required for destructive migrations (A4 guardrail)',
      },
      'approval-token': {
        type: 'string',
        description: 'Auditable authorization token for production database migration',
      },
      'local-only': {
        type: 'boolean',
        description: 'Update local migration tracking state only without invoking remote wrangler d1 migrations apply',
      },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      dry_run: { type: 'boolean' },
      remote_applied: { type: 'boolean' },
      applied: { type: 'array' },
      applied_count: { type: 'number' },
      total_applied: { type: 'number' },
      wrangler_applied_count: { type: 'number' },
      pending: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'high',
  permissions: ['db.migrate'],
  confirmation: 'production',
  mayIncurCost: false,
  // Migrations are idempotently re-runnable by per-file tracking; there is no `--resume <handle>` protocol.
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Applying backward-compatible incremental SQL migrations before deploying new code (safe to re-run; already-applied files are skipped)'],
  avoidWhen: [
    'Attempting automatic destructive column/table drops without human approval',
    'Passing --resume <id> (db migrate has no resume handle; simply re-run without --resume)',
  ],
  examples: ['aisaaskit project db migrate --env local --dry-run --json', 'aisaaskit project db migrate --env sandbox --dry-run --json'],
}

const DB_GENERATE_SPEC: CommandSpec = {
  id: 'project.db.generate',
  path: ['project', 'db', 'generate'],
  summary: 'Generate a sequentially numbered SQL migration file under database/migrations/',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      name: { type: 'string', description: 'Migration description slug (also accepted as positional arg)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      file: { type: 'string' },
      path: { type: 'string' },
      sequence: { type: 'string' },
      dry_run: { type: 'boolean' },
      created: { type: 'boolean' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['db.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Creating a new backward-compatible SQL migration file under database/migrations/'],
  avoidWhen: [],
  examples: [
    'aisaaskit project db generate --name add_users_index --json',
    'aisaaskit project db generate add_audit_log --dry-run --json',
  ],
}

const DB_QUERY_SPEC: CommandSpec = {
  id: 'project.db.query',
  path: ['project', 'db', 'query'],
  summary: 'Execute strictly read-only (SELECT/PRAGMA/EXPLAIN/WITH) SQL against local SQLite or remote Cloudflare D1 (--remote)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      sql: { type: 'string', description: 'Read-only SQL statement (also accepted as positional arg)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      remote: {
        type: 'boolean',
        description: 'Execute the read-only SQL directly against remote Cloudflare D1 via Wrangler (with automatic OAuth fallback)',
      },
      database: {
        type: 'string',
        description: 'Optional D1 database name or binding override (for configs with multiple D1 databases)',
      },
      config: {
        type: 'string',
        description: 'Optional wrangler config file path (defaults to auto-discovered wrangler.jsonc/toml or worker/wrangler.*)',
      },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      db: { type: 'string', description: 'Optional local SQLite file path' },
      limit: { type: 'string', description: 'Max rows to return (default: 200)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      mode: { type: 'string' },
      executed: { type: 'boolean' },
      row_count: { type: 'number' },
      rows: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['db.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting local SQLite tables or executing a strictly read-only remote Cloudflare D1 query (--remote)'],
  avoidWhen: ['Mutating schema or data (INSERT/UPDATE/DELETE/DROP are rejected with exit 6)'],
  examples: [
    'aisaaskit project db query --sql "SELECT name FROM sqlite_master WHERE type=\'table\'" --json',
    'aisaaskit project db query "PRAGMA table_info(analyses)" --env local --json',
    'aisaaskit project db query --project my-app --env production --remote --sql "SELECT COUNT(*) AS n FROM analytics_events" --json',
    'aisaaskit project db query --project my-app --remote --database my-app-db --sql "SELECT name FROM sqlite_master WHERE type=\'table\'" --json',
  ],
}

const DB_SEED_SPEC: CommandSpec = {
  id: 'project.db.seed',
  path: ['project', 'db', 'seed'],
  summary: 'Execute database/seed.sql (or --file) against local SQLite or plan remote seed (blocks production without --yes)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
      file: { type: 'string', description: 'SQL seed file path (defaults to database/seed.sql)' },
      db: { type: 'string', description: 'Optional local SQLite file path' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      seed_file: { type: 'string' },
      dry_run: { type: 'boolean' },
      executed: { type: 'boolean' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'medium',
  permissions: ['db.write'],
  confirmation: 'production',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Populating local or sandbox development fixtures from database/seed.sql'],
  avoidWhen: ['Running fixture seeds against production without explicit confirmation'],
  examples: [
    'aisaaskit project db seed --dir ./my-app --json',
    'aisaaskit project db seed --env sandbox --dry-run --json',
  ],
}

const DB_BACKUP_SPEC: CommandSpec = {
  id: 'project.db.backup',
  path: ['project', 'db', 'backup'],
  summary: 'Create a timestamped backup copy of local SQLite database in .aisaas/backups/ or prepare remote export plan',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
      db: { type: 'string', description: 'Optional local SQLite source path' },
      out: { type: 'string', description: 'Optional output backup file path' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      backup_path: { type: 'string' },
      dry_run: { type: 'boolean' },
      created: { type: 'boolean' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['db.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Taking a local SQLite snapshot before running migrations or schema changes'],
  avoidWhen: [],
  examples: [
    'aisaaskit project db backup --dir ./my-app --json',
    'aisaaskit project db backup --env local --dry-run --json',
  ],
}

export function registerDbService(registry: CommandRegistry): void {
  registry.register(
    DB_STATUS_SPEC,
    async (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env') ?? 'local'
      const parsed = TargetEnvSchema.safeParse(envRaw)
      if (!parsed.success) {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${envRaw}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configFlag = getStringFlag(ctx.flags, 'config')
      if (configFlag && !existsSync(resolve(dir, configFlag))) {
        throw new CliExecutionError({
          code: 'WRANGLER_CONFIG_NOT_FOUND',
          category: 'args',
          reason: `Explicit --config "${configFlag}" does not exist under "${dir}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const resolvedMigrationsDir = resolveProjectMigrationsDir(dir, parsed.data, {
        configPath: configFlag,
      })
      let migrations = scanMigrations(dir, parsed.data, configFlag)
      let localD1Info: { applied: string[]; db_path: string | null; source: LocalSqliteSource | null } | null = null
      if (parsed.data === 'local') {
        localD1Info = await readLocalD1AppliedMigrations(dir)
        if (localD1Info.applied.length > 0) {
          const d1AppliedSet = new Set(localD1Info.applied)
          migrations = migrations.map((m) => ({
            ...m,
            applied: m.applied || d1AppliedSet.has(m.file),
          }))
        }
      }
      const pending = migrations.filter((m) => !m.applied)

      return okResult(DB_STATUS_SPEC.id, {
        env: parsed.data,
        schema_present: existsSync(resolve(dir, 'database', 'schema.ts')),
        migrations_dir: resolvedMigrationsDir ? relative(dir, resolvedMigrationsDir) : null,
        total_migrations: migrations.length,
        pending_count: pending.length,
        has_destructive_pending: pending.some((m) => m.destructive),
        migrations,
        ...(localD1Info?.db_path
          ? {
              local_sqlite_source: localD1Info.source,
              local_sqlite_path: localD1Info.db_path,
              d1_migrations_detected: localD1Info.applied.length,
            }
          : {}),
      })
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    DB_MIGRATE_SPEC,
    async (ctx) => {
      const env = ctx.env
      if (ctx.flags.resume !== undefined) {
        const resumeVal = ctx.flags.resume
        const suffix = typeof resumeVal === 'string' && resumeVal.trim() ? `=${resumeVal.trim()}` : ''
        throw new CliExecutionError({
          code: 'RESUME_UNSUPPORTED',
          category: 'args',
          reason: `Command "project db migrate" does not support --resume${suffix}. Migrations are tracked per file and are safe to re-run without --resume.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Re-run \`aisaaskit project db migrate --env ${env ?? '<env>'}\` without \`--resume\`; already-applied migrations will be skipped (0 newly applied).`,
        })
      }

      if (!env) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_ENV',
          category: 'args',
          reason: 'db migrate requires explicit --env <local|sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configFlag = getStringFlag(ctx.flags, 'config')
      if (configFlag && !existsSync(resolve(dir, configFlag))) {
        throw new CliExecutionError({
          code: 'WRANGLER_CONFIG_NOT_FOUND',
          category: 'args',
          reason: `Explicit --config "${configFlag}" does not exist under "${dir}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      let migrations = scanMigrations(dir, env, configFlag)
      if (env === 'local') {
        const localD1Info = await readLocalD1AppliedMigrations(dir)
        if (localD1Info.applied.length > 0) {
          const d1AppliedSet = new Set(localD1Info.applied)
          migrations = migrations.map((m) => ({
            ...m,
            applied: m.applied || d1AppliedSet.has(m.file),
          }))
        }
      }
      const pending = migrations.filter((m) => !m.applied)
      const destructivePending = pending.filter((m) => m.destructive)
      const approvalToken =
        getStringFlag(ctx.flags, 'approve-destructive') ?? process.env.AISAAS_DESTRUCTIVE_APPROVAL

      // Hard A4 guardrail: block destructive migrations without explicit human approval (even in --yes!)
      if (destructivePending.length > 0 && !approvalToken) {
        throw new CliExecutionError({
          code: 'DESTRUCTIVE_MIGRATION_BLOCKED',
          category: 'authorization',
          reason: `Blocked ${destructivePending.length} destructive migration(s): ${destructivePending.map((m) => `${m.file} (${m.destructive_reasons.join(', ')})`).join('; ')}. Explicit human approval is required (--approve-destructive <token>).`,
          exitCode: EXIT_CODES.AWAITING_AUTH,
          hint: 'Destructive migrations are an A4 guardrail; --yes cannot bypass approval. Provide --approve-destructive <token> after verifying a backup plan.',
          verdict: 'failed',
          data: {
            env,
            dry_run: ctx.dryRun,
            destructive_migrations: destructivePending,
          },
        })
      }

      if (ctx.dryRun) {
        return okResult(
          DB_MIGRATE_SPEC.id,
          {
            env,
            dry_run: true,
            remote_applied: false,
            planned: pending.map((m) => m.file),
            pending_count: pending.length,
            applied: [],
            applied_count: 0,
            destructive_approved: destructivePending.length > 0,
          },
          { verdict: 'passed' },
        )
      }

      if (env === 'production' && !getStringFlag(ctx.flags, 'approval-token') && !process.env.AISAAS_DEPLOY_APPROVAL_TOKEN) {
        throw new CliExecutionError({
          code: 'PRODUCTION_AUTH_REQUIRED',
          category: 'authorization',
          reason: 'Production database migration requires explicit approval (--approval-token or AISAAS_DEPLOY_APPROVAL_TOKEN).',
          exitCode: EXIT_CODES.AWAITING_AUTH,
          hint: 'Use --dry-run to preview migrations or provide a valid production approval token.',
        })
      }

      const localOnly =
        getBooleanFlag(ctx.flags, 'local-only') ||
        process.env.AISAAS_DB_DRY_LOCAL === '1' ||
        process.env.AISAAS_DB_DRY_REMOTE === '1'
      const notices: string[] = []
      let mode: 'wrangler_d1_remote' | 'wrangler_d1_local' | 'local_sqlite' | 'local_ledger' | 'skipped' =
        localOnly ? 'local_ledger' : 'skipped'
      let remoteExecuted = false
      let localWranglerApplied = false
      let localSqliteApplied = false
      let retriedWithoutApiToken = false
      let execCommand: string[] | undefined
      let execOutput: string | undefined
      let bindingName: string | undefined
      let wranglerAppliedCount: number | null = null

      if (env === 'local') {
        const target = inspectWranglerD1MigrationTarget(dir, 'local', configFlag)
        const localBin = resolve(dir, 'node_modules', '.bin', 'wrangler')
        const hasLocalWrangler = Boolean(process.env.AISAAS_WRANGLER_BIN || existsSync(localBin))
        const skipVitestLocalWrangler =
          Boolean(process.env.VITEST) && process.env.AISAAS_D1_LOCAL_WRANGLER_TEST !== '1'
        if (
          !localOnly &&
          !skipVitestLocalWrangler &&
          target.hasWranglerConfig &&
          target.hasD1Binding &&
          hasLocalWrangler
        ) {
          bindingName = target.binding
          const execRes = executeWranglerD1MigrateLocal(dir, target)
          mode = 'wrangler_d1_local'
          localWranglerApplied = true
          execCommand = execRes.command
          execOutput = execRes.output
          wranglerAppliedCount = execRes.appliedCount
        } else if (!localOnly) {
          const resolvedDb = resolveLocalSqliteTarget(dir)
          const dbPath = resolvedDb?.path ?? resolve(dir, '.aisaas', 'local.sqlite')
          mkdirSync(dirname(dbPath), { recursive: true })
          const { DatabaseSync } = await importNodeSqlite()
          const db = new DatabaseSync(dbPath)
          try {
            applyLocalMigrationsBestEffort(db, dir, configFlag)
            mode = 'local_sqlite'
            localSqliteApplied = true
          } catch (err) {
            throw new CliExecutionError({
              code: 'DB_LOCAL_MIGRATE_FAILED',
              category: 'execution',
              reason: `Failed to apply local SQLite migrations: ${(err as Error).message}`,
              exitCode: EXIT_CODES.EXECUTION_FAILED,
            })
          } finally {
            db.close()
          }
        }
      } else if (env === 'sandbox' || env === 'production') {
        const target = inspectWranglerD1MigrationTarget(dir, env, configFlag)
        bindingName = target.binding
        const skipVitestRemoteWrangler =
          Boolean(process.env.VITEST) &&
          !process.env.AISAAS_WRANGLER_BIN &&
          process.env.AISAAS_D1_REMOTE_WRANGLER_TEST !== '1'
        if (localOnly) {
          const reasonFlag = getBooleanFlag(ctx.flags, 'local-only')
            ? '--local-only'
            : process.env.AISAAS_DB_DRY_REMOTE === '1'
              ? 'AISAAS_DB_DRY_REMOTE=1'
              : 'AISAAS_DB_DRY_LOCAL=1'
          notices.push(
            `Skipped remote Cloudflare D1 execution (${reasonFlag}); recorded local migration ledger only.`,
          )
        } else if (skipVitestRemoteWrangler) {
          notices.push(
            'Skipped remote Cloudflare D1 execution under Vitest (set AISAAS_D1_REMOTE_WRANGLER_TEST=1 or AISAAS_WRANGLER_BIN to enable); migration ledger was NOT updated.',
          )
        } else if (!target.hasWranglerConfig || !target.hasD1Binding) {
          notices.push(
            'No D1 binding (d1_databases) found in wrangler config; remote D1 was NOT migrated and migration ledger was NOT updated. Pass `--local-only` to explicitly record local ledger only.',
          )
        } else {
          const execRes = await executeWranglerD1MigrateRemote(dir, env, target, Boolean(configFlag))
          mode = 'wrangler_d1_remote'
          remoteExecuted = true
          retriedWithoutApiToken = execRes.retriedWithoutApiToken
          execCommand = execRes.command
          execOutput = execRes.output
          wranglerAppliedCount = execRes.appliedCount
          if (execRes.retriedWithoutApiToken) {
            notices.push(
              'Automatically retried remote D1 migration without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
            )
          }
          if (execRes.retriedTransient) {
            notices.push(
              `Recovered from transient Cloudflare D1 error during remote migration on attempt ${execRes.attempts}.`,
            )
          }
        }
      }

      const wranglerApplied = env === 'local' ? localWranglerApplied : remoteExecuted
      const shouldRecordLedger = localOnly || wranglerApplied || localSqliteApplied
      const previouslyApplied = migrations.filter((m) => m.applied).map((m) => m.file)
      const allApplied = shouldRecordLedger ? migrations.map((m) => m.file) : previouslyApplied
      const newlyApplied = shouldRecordLedger ? pending.map((m) => m.file) : []

      if (shouldRecordLedger) {
        const stateFile = resolve(dir, '.aisaas', 'state', `migrations-${env}.json`)
        writeFileAtomicSecure(
          stateFile,
          JSON.stringify(
            {
              env,
              mode,
              remote_executed: remoteExecuted,
              wrangler_applied: wranglerApplied,
              updated_at: new Date().toISOString(),
              applied: allApplied,
            },
            null,
            2,
          ) + '\n',
        )
      }

      return okResult(
        DB_MIGRATE_SPEC.id,
        {
          env,
          mode,
          remote_executed: remoteExecuted,
          remote_applied: env === 'local' ? false : remoteExecuted,
          wrangler_applied: wranglerApplied,
          ledger_updated: shouldRecordLedger,
          ...(retriedWithoutApiToken ? { retried_without_api_token: true } : {}),
          ...(bindingName ? { binding: bindingName } : {}),
          ...(execCommand ? { command: execCommand } : {}),
          ...(execOutput ? { output: execOutput } : {}),
          dry_run: false,
          applied: newlyApplied,
          applied_count: newlyApplied.length,
          total_applied: allApplied.length,
          ...(wranglerAppliedCount !== null ? { wrangler_applied_count: wranglerAppliedCount } : {}),
        },
        { verdict: shouldRecordLedger ? 'passed' : 'inconclusive', notices },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    DB_GENERATE_SPEC,
    (ctx) => {
      const rawName = getStringFlag(ctx.flags, 'name') ?? ctx.positionals[0]
      if (!rawName || rawName.trim().length === 0) {
        throw new CliExecutionError({
          code: 'MISSING_MIGRATION_NAME',
          category: 'args',
          reason: 'db generate requires --name <migration_name> (or positional name).',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit project db generate --name add_users_index --json',
        })
      }
      const slug = rawName
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
      if (!slug) {
        throw new CliExecutionError({
          code: 'INVALID_MIGRATION_NAME',
          category: 'args',
          reason: `Migration name "${rawName}" produced an empty slug.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const migrationsDir = resolveProjectMigrationsDir(dir, 'local', { createDefault: true })!
      let maxSeq = 0
      if (existsSync(migrationsDir)) {
        for (const f of readdirSync(migrationsDir)) {
          const m = f.match(/^(\d+)[-_].*\.sql$/)
          if (m) {
            const n = Number(m[1])
            if (n > maxSeq) maxSeq = n
          }
        }
      }
      const sequence = String(maxSeq + 1).padStart(4, '0')
      const filename = `${sequence}_${slug}.sql`
      const filePath = join(migrationsDir, filename)
      const content = [
        `-- Migration: ${sequence}_${slug}`,
        `-- Created at: ${new Date().toISOString()}`,
        '-- Write backward-compatible incremental SQL below.',
        '',
      ].join('\n')

      if (!ctx.dryRun) {
        mkdirSync(migrationsDir, { recursive: true })
        writeFileSync(filePath, content, 'utf8')
      }

      return okResult(
        DB_GENERATE_SPEC.id,
        {
          dir,
          dry_run: ctx.dryRun,
          sequence,
          name: slug,
          file: relative(dir, filePath),
          path: filePath,
          created: !ctx.dryRun,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    DB_QUERY_SPEC,
    async (ctx) => {
      const sql = getStringFlag(ctx.flags, 'sql') ?? ctx.positionals[0]
      if (!sql) {
        throw new CliExecutionError({
          code: 'MISSING_SQL',
          category: 'args',
          reason: 'db query requires --sql "<SELECT ...>" (or positional SQL string).',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      // Hard guardrail: strictly read-only SQL only (rejects writes with EXIT_CODES.FORBIDDEN)
      assertReadOnlySql(sql)

      const remote = getBooleanFlag(ctx.flags, 'remote')
      const explicitEnv = getStringFlag(ctx.flags, 'env')
      const envRaw = explicitEnv ?? (remote ? 'production' : 'local')
      const parsedEnv = TargetEnvSchema.safeParse(envRaw)
      if (!parsedEnv.success) {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${envRaw}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const env = parsedEnv.data
      if (remote && env === 'local') {
        throw new CliExecutionError({
          code: 'INVALID_FLAG_VALUE',
          category: 'args',
          reason: '--remote cannot be combined with --env local.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Omit --env (defaults to production with --remote) or pass --env sandbox|production.',
        })
      }

      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const limitRaw = getStringFlag(ctx.flags, 'limit')
      const limit = limitRaw !== undefined ? Number(limitRaw) : 200
      const maxRows = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 200

      if (env !== 'local') {
        const configFlag = getStringFlag(ctx.flags, 'config')
        const databaseFlag = getStringFlag(ctx.flags, 'database')
        if (configFlag && !existsSync(resolve(dir, configFlag))) {
          throw new CliExecutionError({
            code: 'WRANGLER_CONFIG_NOT_FOUND',
            category: 'args',
            reason: `Explicit --config "${configFlag}" does not exist under "${dir}".`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        const target = inspectWranglerD1Target(dir, env, {
          configPath: configFlag,
          database: databaseFlag,
        })
        const fallbackInfo = findWranglerD1Info(dir, env, configFlag)
        const dbTarget =
          target.databaseName ?? (target.hasD1Binding ? target.binding : fallbackInfo.database_name)
        const dbId = target.databaseId ?? fallbackInfo.database_id
        const rootDefaults = new Set([
          resolve(dir, 'wrangler.jsonc'),
          resolve(dir, 'wrangler.json'),
          resolve(dir, 'wrangler.toml'),
        ])
        const wranglerArgs = ['d1', 'execute', dbTarget, '--remote', '--json']
        if (target.configPath && (configFlag || !rootDefaults.has(target.configPath))) {
          wranglerArgs.push('--config', target.configPath)
        }
        if (target.hasEnvBlock) {
          wranglerArgs.push('--env', env)
        }
        wranglerArgs.push('--command', sql)

        if (!remote || ctx.dryRun) {
          return okResult(DB_QUERY_SPEC.id, {
            env,
            mode: 'remote_plan',
            dry_run: true,
            executed: false,
            database_name: dbTarget,
            database_id: dbId,
            binding: target.hasD1Binding ? target.binding : null,
            config_path: target.configPath ? relative(dir, target.configPath) : null,
            has_env_block: target.hasEnvBlock,
            available_databases: target.allDatabases ?? [],
            sql,
            command: ['wrangler', ...wranglerArgs],
          })
        }

        if (!target.hasD1Binding && !databaseFlag) {
          throw new CliExecutionError({
            code: 'D1_BINDING_NOT_FOUND',
            category: 'args',
            reason: `No Cloudflare D1 binding found for "${dir}" (env=${env}).`,
            exitCode: EXIT_CODES.INVALID_ARGS,
            hint: 'Pass --project <id>, --config <wrangler.toml|jsonc>, or --database <d1_database_name>.',
          })
        }

        const { res, attempts, retriedTransient } = await executeRemoteD1QueryWithRetry(
          wranglerArgs,
          {
            cwd: dir,
            timeoutMs: 30_000,
          },
        )
        const combined = `${res.stdout}\n${res.stderr}`.trim()
        if (res.error || res.status !== 0) {
          const cleanError = formatWranglerD1Error(res.stdout, res.stderr, res.error, res.status)
          if (isWranglerMissingResult(res)) {
            throw createWranglerNotInstalledError(dir, cleanError)
          }
          throw new CliExecutionError({
            code: 'SQL_QUERY_FAILED',
            category: 'execution',
            reason: `Remote D1 query failed via \`${res.command.join(' ')}\` (exit ${res.status ?? 1}): ${cleanError}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            retryable: isTransientRemoteD1QueryError(combined, res.error),
            hint: 'Verify Cloudflare OAuth login (`wrangler whoami`), D1 database name (--database), and SQL syntax.',
            data: {
              env,
              database_name: dbTarget,
              config_path: target.configPath ? relative(dir, target.configPath) : null,
              retried_without_api_token: res.retriedWithoutApiToken,
              attempts,
              command: res.command,
              exit_status: res.status ?? 1,
              output: cleanError,
            },
          })
        }

        let parsedOut: { rows: Array<Record<string, unknown>>; meta: Record<string, unknown> | null }
        try {
          parsedOut = parseWranglerD1JsonOutput(res.stdout)
        } catch (err) {
          throw new CliExecutionError({
            code: 'SQL_QUERY_FAILED',
            category: 'execution',
            reason: `Failed to parse Wrangler D1 JSON output: ${(err as Error).message}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
          })
        }

        const rawRows = parsedOut.rows
        const truncated = rawRows.length > maxRows
        const rows = rawRows.slice(0, maxRows)
        const columns = rows.length > 0 ? Object.keys(rows[0]!) : []
        const notices: string[] = []
        if (res.retriedWithoutApiToken) {
          notices.push(
            'Automatically retried remote D1 query without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
          )
        }
        if (retriedTransient) {
          notices.push(
            `Automatically retried remote D1 query after transient Cloudflare API error (succeeded on attempt ${attempts}).`,
          )
        }
        return okResult(
          DB_QUERY_SPEC.id,
          {
            env,
            mode: 'wrangler_d1_remote',
            dry_run: false,
            executed: true,
            database_name: dbTarget,
            database_id: dbId,
            binding: target.binding,
            config_path: target.configPath ? relative(dir, target.configPath) : null,
            has_env_block: target.hasEnvBlock,
            retried_without_api_token: res.retriedWithoutApiToken,
            command: res.command,
            sql,
            row_count: rows.length,
            total_rows: rawRows.length,
            truncated,
            columns,
            rows,
            meta: parsedOut.meta,
          },
          { notices },
        )
      }

      const explicitDb = getStringFlag(ctx.flags, 'db')
      const resolvedDb = resolveLocalSqliteTarget(dir, explicitDb)
      const dbPath = resolvedDb?.path ?? null
      const dbSource: LocalSqliteSource = resolvedDb?.source ?? 'local_sqlite'
      const defaultDbPath = resolve(dir, '.aisaas', 'local.sqlite')
      if (ctx.dryRun) {
        return okResult(DB_QUERY_SPEC.id, {
          env: 'local',
          mode: 'local_sqlite',
          dry_run: true,
          executed: false,
          db_path: dbPath ?? defaultDbPath,
          source: dbSource,
          sql,
        })
      }

      if (!dbPath || !existsSync(dbPath)) {
        throw new CliExecutionError({
          code: 'LOCAL_DB_NOT_FOUND',
          category: 'args',
          reason: `Local SQLite database not found at "${dbPath ?? defaultDbPath}" or under ".wrangler/state/v3/d1/miniflare-D1DatabaseObject/".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Pass --db <path> to an existing SQLite file, run `aisaaskit project db migrate --env local`, or run `aisaaskit project db seed` first.',
        })
      }

      const { DatabaseSync } = await importNodeSqlite()
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const stmt = db.prepare(sql)
        const rawRows = stmt.all() as Array<Record<string, unknown>>
        const truncated = rawRows.length > maxRows
        const rows = rawRows.slice(0, maxRows).map((r) => ({ ...r }))
        const columns = rows.length > 0 ? Object.keys(rows[0]) : []
        return okResult(DB_QUERY_SPEC.id, {
          env: 'local',
          mode: 'local_sqlite',
          dry_run: false,
          executed: true,
          db_path: dbPath,
          source: dbSource,
          sql,
          row_count: rows.length,
          total_rows: rawRows.length,
          truncated,
          columns,
          rows,
        })
      } catch (err) {
        throw new CliExecutionError({
          code: 'SQL_QUERY_FAILED',
          category: 'execution',
          reason: `SQLite query failed: ${(err as Error).message}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      } finally {
        db.close()
      }
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    DB_SEED_SPEC,
    async (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env') ?? 'local'
      const parsedEnv = TargetEnvSchema.safeParse(envRaw)
      if (!parsedEnv.success) {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${envRaw}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const env = parsedEnv.data
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configFlag = getStringFlag(ctx.flags, 'config')
      if (configFlag && !existsSync(resolve(dir, configFlag))) {
        throw new CliExecutionError({
          code: 'WRANGLER_CONFIG_NOT_FOUND',
          category: 'args',
          reason: `Explicit --config "${configFlag}" does not exist under "${dir}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const seedFile = resolve(dir, getStringFlag(ctx.flags, 'file') ?? 'database/seed.sql')

      if (!existsSync(seedFile)) {
        throw new CliExecutionError({
          code: 'SEED_FILE_NOT_FOUND',
          category: 'args',
          reason: `Seed SQL file not found at "${seedFile}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Create database/seed.sql or pass --file <path>.',
        })
      }

      if (env === 'production' && !ctx.yes && !ctx.dryRun) {
        throw new CliExecutionError({
          code: 'PRODUCTION_SEED_BLOCKED',
          category: 'authorization',
          reason: 'Seeding production database is blocked without explicit --yes confirmation.',
          exitCode: EXIT_CODES.AWAITING_AUTH,
          hint: 'Use --dry-run to inspect the remote seed plan or pass --yes if intentionally seeding production.',
        })
      }

      const sql = readFileSync(seedFile, 'utf8')

      if (env !== 'local') {
        const d1 = findWranglerD1Info(dir, env, configFlag)
        const plannedCmd = [
          'wrangler',
          'd1',
          'execute',
          d1.database_name,
          ...(d1.config_path && configFlag ? ['--config', d1.config_path] : []),
          '--env',
          env,
          '--remote',
          '--file',
          seedFile,
        ]
        if (!ctx.dryRun) {
          throw new CliExecutionError({
            code: 'CAPABILITY_UNAVAILABLE',
            category: 'capability',
            reason: `Direct remote D1 seed execution is unavailable in \`db seed\` for env "${env}" (only local SQLite execution or \`--dry-run\` remote planning is supported).`,
            exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
            hint: `Pass \`--dry-run\` to inspect the remote seed plan, or execute directly via: \`${plannedCmd.join(' ')}\`.`,
            data: {
              env,
              mode: 'remote_plan',
              executed: false,
              database_name: d1.database_name,
              database_id: d1.database_id,
              command: plannedCmd,
            },
          })
        }
        return okResult(
          DB_SEED_SPEC.id,
          {
            env,
            mode: 'remote_plan',
            dry_run: true,
            executed: false,
            seed_file: relative(dir, seedFile),
            bytes: Buffer.byteLength(sql, 'utf8'),
            database_name: d1.database_name,
            database_id: d1.database_id,
            command: plannedCmd,
          },
          { verdict: 'passed' },
        )
      }

      const explicitDb = getStringFlag(ctx.flags, 'db')
      const resolvedDb = resolveLocalSqliteTarget(dir, explicitDb)
      const dbPath = resolvedDb?.path ?? resolve(dir, '.aisaas', 'local.sqlite')
      const dbSource: LocalSqliteSource = resolvedDb?.source ?? 'local_sqlite'
      if (ctx.dryRun) {
        return okResult(
          DB_SEED_SPEC.id,
          {
            env: 'local',
            mode: 'local_sqlite',
            dry_run: true,
            executed: false,
            seed_file: relative(dir, seedFile),
            db_path: dbPath,
            source: dbSource,
            bytes: Buffer.byteLength(sql, 'utf8'),
          },
          { verdict: 'passed' },
        )
      }

      mkdirSync(dirname(dbPath), { recursive: true })
      const { DatabaseSync } = await importNodeSqlite()
      const db = new DatabaseSync(dbPath)
      let migrationsApplied: string[] = []
      try {
        migrationsApplied = applyLocalMigrationsBestEffort(db, dir, configFlag)
        db.exec(sql)
      } catch (err) {
        throw new CliExecutionError({
          code: 'DB_SEED_FAILED',
          category: 'execution',
          reason: `Failed to execute seed SQL: ${(err as Error).message}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      } finally {
        db.close()
      }

      return okResult(
        DB_SEED_SPEC.id,
        {
          env: 'local',
          mode: 'local_sqlite',
          dry_run: false,
          executed: true,
          seed_file: relative(dir, seedFile),
          db_path: dbPath,
          source: dbSource,
          migrations_applied: migrationsApplied,
          bytes: Buffer.byteLength(sql, 'utf8'),
        },
        { verdict: 'passed' },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    DB_BACKUP_SPEC,
    async (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env') ?? 'local'
      const parsedEnv = TargetEnvSchema.safeParse(envRaw)
      if (!parsedEnv.success) {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${envRaw}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const env = parsedEnv.data
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configFlag = getStringFlag(ctx.flags, 'config')
      if (configFlag && !existsSync(resolve(dir, configFlag))) {
        throw new CliExecutionError({
          code: 'WRANGLER_CONFIG_NOT_FOUND',
          category: 'args',
          reason: `Explicit --config "${configFlag}" does not exist under "${dir}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const outFlag = getStringFlag(ctx.flags, 'out')
      const defaultExt = env === 'local' ? 'sqlite' : 'sql'
      const outPath = outFlag
        ? resolve(dir, outFlag)
        : resolve(dir, '.aisaas', 'backups', `db-${env}-${stamp}.${defaultExt}`)

      if (env !== 'local') {
        const d1 = findWranglerD1Info(dir, env, configFlag)
        const plannedCmd = [
          'wrangler',
          'd1',
          'export',
          d1.database_name,
          ...(d1.config_path && configFlag ? ['--config', d1.config_path] : []),
          '--env',
          env,
          '--remote',
          '--output',
          outPath,
        ]
        if (!ctx.dryRun) {
          throw new CliExecutionError({
            code: 'CAPABILITY_UNAVAILABLE',
            category: 'capability',
            reason: `Direct remote D1 export execution is unavailable in \`db backup\` for env "${env}" (only local SQLite snapshots or \`--dry-run\` remote planning is supported).`,
            exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
            hint: `Pass \`--dry-run\` to inspect the remote export plan, or execute directly via: \`${plannedCmd.join(' ')}\`.`,
            data: {
              env,
              mode: 'remote_plan',
              created: false,
              database_name: d1.database_name,
              database_id: d1.database_id,
              backup_path: outPath,
              command: plannedCmd,
            },
          })
        }
        return okResult(
          DB_BACKUP_SPEC.id,
          {
            env,
            mode: 'remote_plan',
            dry_run: true,
            created: false,
            database_name: d1.database_name,
            database_id: d1.database_id,
            backup_path: outPath,
            command: plannedCmd,
          },
          { verdict: 'passed' },
        )
      }

      const explicitDb = getStringFlag(ctx.flags, 'db')
      const resolvedDb = resolveLocalSqliteTarget(dir, explicitDb)
      const dbPath = resolvedDb?.path ?? null
      const dbSource: LocalSqliteSource = resolvedDb?.source ?? 'local_sqlite'
      const defaultDbPath = resolve(dir, '.aisaas', 'local.sqlite')
      if (!dbPath || !existsSync(dbPath)) {
        throw new CliExecutionError({
          code: 'LOCAL_DB_NOT_FOUND',
          category: 'args',
          reason: `Local SQLite database not found at "${dbPath ?? defaultDbPath}" or under ".wrangler/state/v3/d1/miniflare-D1DatabaseObject/".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Pass --db <path> to an existing local SQLite database file, run `aisaaskit project db migrate --env local`, or run `aisaaskit project db seed` first.',
        })
      }

      if (ctx.dryRun) {
        return okResult(
          DB_BACKUP_SPEC.id,
          {
            env: 'local',
            mode: 'local_sqlite',
            dry_run: true,
            created: false,
            db_path: dbPath,
            source: dbSource,
            source_path: dbPath,
            backup_path: outPath,
            bytes: statSync(dbPath).size,
          },
          { verdict: 'passed' },
        )
      }

      mkdirSync(dirname(outPath), { recursive: true })
      let backupMethod: 'vacuum_into' | 'file_copy' = 'vacuum_into'
      try {
        if (existsSync(outPath)) rmSync(outPath, { force: true })
        const { DatabaseSync } = await importNodeSqlite()
        const db = new DatabaseSync(dbPath, { readOnly: true })
        try {
          db.exec(`VACUUM INTO '${outPath.replace(/'/g, "''")}'`)
        } finally {
          db.close()
        }
      } catch {
        backupMethod = 'file_copy'
        copyFileSync(dbPath, outPath)
      }
      const buf = readFileSync(outPath)
      const sha256 = createHash('sha256').update(buf).digest('hex')

      return okResult(
        DB_BACKUP_SPEC.id,
        {
          env: 'local',
          mode: 'local_sqlite',
          backup_method: backupMethod,
          dry_run: false,
          created: true,
          db_path: dbPath,
          source: dbSource,
          source_path: dbPath,
          backup_path: outPath,
          relative_backup_path: relative(dir, outPath),
          bytes: buf.byteLength,
          sha256,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'project', owner: 'builtin' },
  )
}
