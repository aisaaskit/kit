import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  evaluateSdkVersionCompliance,
  EXIT_CODES,
  parseSemver,
  type SdkVersionComplianceReport,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { CLI_VERSION, resolveTemplatesDir } from '../../core/constants.js'
import { CliExecutionError, type CommandResult, okResult } from '../../core/envelope.js'
import { resolveWranglerConfigPath } from '../../core/project-paths.js'
import type { CommandContext } from '../../core/registry.js'
import { parseYaml } from '../../core/yaml.js'
import { describeEjectedModule, detectManagedModules } from './managed-modules.js'
import {
  CANONICAL_DASHBOARD_SERVICE_NAME,
  DEPRECATED_DASHBOARD_SERVICE_NAME,
  inspectDeprecatedDashboardServiceBindings,
  patchDeprecatedDashboardServiceBinding,
} from './env/index.js'
import {
  type AppUpgradePlan,
  inspectProjectSdkVersions,
  loadEffectiveSdkVersionPolicy,
  reportProjectSdkVersions,
  runAppUpgrade,
} from './version-policy.js'
import type {
  ChangedTemplateIndex,
  ChangedTemplateTable,
  MissingUniqueConstraint,
  SqlIndexDefinition,
  TemplateMigrationDriftAudit,
  TemplateSchemaObjects,
} from './types.js'
import { APP_UPGRADE_SPEC } from './specs.js'
import { auditLocalSdkVersionDrift } from './distill-gates.js'

const REQUIRED_ON_CONFLICT_UNIQUE_KEYS: ReadonlyArray<{
  table: string
  column: string
  indexName: string
}> = [
  {
    table: 'billing_orders',
    column: 'id',
    indexName: 'idx_billing_orders_id_unique',
  },
  {
    table: 'account_profiles',
    column: 'account',
    indexName: 'idx_account_profiles_account_unique',
  },
]

const TOOL_FIRST_STARTER_EXAMPLE_TABLES = new Set(['analyses'])

function loadIgnoredTemplateTables(projectDir: string): Set<string> {
  const ignored = new Set<string>()
  const profilePath = resolve(projectDir, '.aisaas', 'profile.yaml')
  if (!existsSync(profilePath)) return ignored
  try {
    const profile = parseYaml(readFileSync(profilePath, 'utf8'))
    const raw = profile.ignored_template_tables
    const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
    for (const item of items) {
      if (typeof item === 'string' && item.trim().length > 0) {
        ignored.add(item.trim().toLowerCase())
      }
    }
  } catch {
    // ignore malformed profile.yaml
  }
  return ignored
}

export function simulateDryRunUpgradeAfter(
  projectDir: string,
  plan: AppUpgradePlan,
  policyPath?: string,
): SdkVersionComplianceReport {
  const { policy } = loadEffectiveSdkVersionPolicy(projectDir, policyPath)
  const hasPkgJson = existsSync(resolve(projectDir, 'package.json'))

  const resolvePlannedPackage = (
    pkgName: '@aisaaskit/core' | '@aisaaskit/kit',
  ): { declared: string | null; installed: string | null } => {
    const beforePkg = plan.before.packages.find((p) => p.package === pkgName)
    if (!hasPkgJson) {
      return {
        declared: beforePkg?.declared ?? null,
        installed: beforePkg?.installed ?? null,
      }
    }
    const change = plan.package_changes.find((c) => c.package === pkgName)
    const declared = change ? change.to : (beforePkg?.declared ?? null)
    if (change?.action === 'preserve_local_spec') {
      return { declared, installed: beforePkg?.installed ?? null }
    }
    if (declared && parseSemver(declared)) {
      return {
        declared,
        installed: declared.replace(/^[~^>=<\sv]+/, ''),
      }
    }
    return { declared, installed: beforePkg?.installed ?? null }
  }

  const corePlanned = resolvePlannedPackage('@aisaaskit/core')
  const kitPlanned = resolvePlannedPackage('@aisaaskit/kit')

  return evaluateSdkVersionCompliance({
    cliVersion: CLI_VERSION,
    coreDeclared: corePlanned.declared,
    coreInstalled: corePlanned.installed,
    kitDeclared: kitPlanned.declared,
    kitInstalled: kitPlanned.installed,
    lockCliVersion: plan.lock_changes.cli_version.to,
    lockSdkVersion: plan.lock_changes.sdk_version.to,
    policy,
  })
}

const SQL_IDENT_PART = '(?:`[^`]+`|"[^"]+"|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_$]*)'

const CREATE_TABLE_STATEMENT_RE = new RegExp(
  `\\bCREATE\\s+(?:TEMP(?:ORARY)?\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})`,
  'gi',
)

const ALTER_TABLE_ADD_COLUMN_RE = new RegExp(
  `\\bALTER\\s+TABLE\\s+(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})\\s+ADD\\s+(COLUMN\\s+)?(${SQL_IDENT_PART})`,
  'gi',
)

const ALTER_TABLE_RENAME_TO_RE = new RegExp(
  `\\bALTER\\s+TABLE\\s+(?:ONLY\\s+)?(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})\\s+RENAME\\s+TO\\s+(${SQL_IDENT_PART})`,
  'gi',
)

const ALTER_TABLE_RENAME_COLUMN_RE = new RegExp(
  `\\bALTER\\s+TABLE\\s+(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})\\s+RENAME\\s+(?:COLUMN\\s+)?(?!TO\\b)(${SQL_IDENT_PART})\\s+TO\\s+(${SQL_IDENT_PART})`,
  'gi',
)

const DROP_TABLE_STATEMENT_RE = new RegExp(
  `\\bDROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})`,
  'gi',
)

const CREATE_INDEX_STATEMENT_RE = new RegExp(
  `\\bCREATE\\s+(UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})\\s+ON\\s+(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})`,
  'gi',
)

const DROP_INDEX_STATEMENT_RE = new RegExp(
  `\\bDROP\\s+INDEX\\s+(?:IF\\s+EXISTS\\s+)?(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})`,
  'gi',
)

const TABLE_CONSTRAINT_START_RE = /^(?:CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK)\b/i

const ALTER_CONSTRAINT_KEYWORD_RE = /^(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK)$/i

const LEADING_SQL_IDENT_RE = new RegExp(`^(${SQL_IDENT_PART})`)

const FULL_SQL_IDENT_RE = new RegExp(`^${SQL_IDENT_PART}$`)

function stripSqlComments(sql: string): string {
  let out = ''
  let i = 0
  let quote: "'" | '"' | '`' | '[' | null = null
  while (i < sql.length) {
    const ch = sql[i]!
    const next = sql[i + 1]
    if (quote) {
      out += ch
      if (quote === '[') {
        if (ch === ']') quote = null
      } else if (ch === quote) {
        if (next === quote) {
          out += next
          i += 2
          continue
        }
        quote = null
      }
      i += 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '-' && next === '-') {
      out += ' '
      i += 2
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      out += ' '
      i += 2
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1
      if (i < sql.length) i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function unquoteSqlIdent(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('`') && trimmed.endsWith('`')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function extractBalancedParens(
  sql: string,
  openParenIdx: number,
): { body: string; endIndex: number } | null {
  if (sql[openParenIdx] !== '(') return null
  let depth = 0
  let quote: "'" | '"' | '`' | '[' | null = null
  for (let i = openParenIdx; i < sql.length; i += 1) {
    const ch = sql[i]!
    const next = sql[i + 1]
    if (quote) {
      if (quote === '[') {
        if (ch === ']') quote = null
      } else if (ch === quote) {
        if (next === quote) {
          i += 1
          continue
        }
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch
      continue
    }
    if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth -= 1
      if (depth === 0) {
        return { body: sql.slice(openParenIdx + 1, i), endIndex: i }
      }
    }
  }
  return null
}

function splitTopLevelCommaItems(body: string): string[] {
  const items: string[] = []
  let depth = 0
  let quote: "'" | '"' | '`' | '[' | null = null
  let start = 0
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!
    const next = body[i + 1]
    if (quote) {
      if (quote === '[') {
        if (ch === ']') quote = null
      } else if (ch === quote) {
        if (next === quote) {
          i += 1
          continue
        }
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch
      continue
    }
    if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
    } else if (ch === ',' && depth === 0) {
      const part = body.slice(start, i).trim()
      if (part) items.push(part)
      start = i + 1
    }
  }
  const tail = body.slice(start).trim()
  if (tail) items.push(tail)
  return items
}

function stripTopLevelParenthesizedGroups(sqlFragment: string): string {
  let out = ''
  let depth = 0
  let quote: "'" | '"' | '`' | '[' | null = null
  for (let i = 0; i < sqlFragment.length; i += 1) {
    const ch = sqlFragment[i]!
    const next = sqlFragment[i + 1]
    if (quote) {
      if (quote === '[') {
        if (ch === ']') quote = null
      } else if (ch === quote) {
        if (next === quote) {
          i += 1
          continue
        }
        quote = null
      }
      if (depth === 0) out += ' '
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch
      if (depth === 0) out += ' '
      continue
    }
    if (ch === '(') {
      depth += 1
      out += ' '
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
      out += ' '
    } else if (depth === 0) {
      out += ch
    }
  }
  return out
}

function parseCreateTableDefinition(body: string): { columns: string[]; uniqueKeys: string[] } {
  const cols = new Map<string, string>()
  const uniqueKeys = new Set<string>()
  for (const item of splitTopLevelCommaItems(body)) {
    const trimmed = item.trim()
    if (!trimmed) continue
    const isQuotedStart =
      trimmed.startsWith('"') || trimmed.startsWith('`') || trimmed.startsWith('[')
    if (!isQuotedStart && TABLE_CONSTRAINT_START_RE.test(trimmed)) {
      const constraintMatch =
        /^(?:CONSTRAINT\s+(?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s+)?(?:PRIMARY\s+KEY|UNIQUE)\s*\(/i.exec(
          trimmed,
        )
      if (constraintMatch) {
        const openParenIdx = constraintMatch[0].length - 1
        const parens = extractBalancedParens(trimmed, openParenIdx)
        if (parens) {
          const keyCols = splitTopLevelCommaItems(parens.body)
            .map((part) => normalizeSqlIndexColumnExpr(part))
            .filter(Boolean)
          if (keyCols.length > 0) {
            uniqueKeys.add(keyCols.join(','))
          }
        }
      }
      continue
    }
    const identMatch = trimmed.match(LEADING_SQL_IDENT_RE)
    if (!identMatch?.[1]) continue
    const colName = unquoteSqlIdent(identMatch[1])
    if (!colName) continue
    const key = colName.toLowerCase()
    if (!cols.has(key)) cols.set(key, colName)
    const rest = trimmed.slice(identMatch[0].length)
    const topLevelRest = stripTopLevelParenthesizedGroups(rest)
    if (/\b(?:PRIMARY\s+KEY|UNIQUE)\b/i.test(topLevelRest)) {
      uniqueKeys.add(key)
    }
  }
  return {
    columns: Array.from(cols.values()),
    uniqueKeys: Array.from(uniqueKeys).sort(),
  }
}

function normalizeSqlIndexColumnExpr(raw: string): string {
  let expr = raw.trim()
  if (!expr) return ''
  for (let pass = 0; pass < 2; pass += 1) {
    expr = expr.replace(/\s+NULLS\s+(?:FIRST|LAST)\s*$/i, '').trim()
    expr = expr.replace(/\s+(?:ASC|DESC)\s*$/i, '').trim()
  }
  if (FULL_SQL_IDENT_RE.test(expr)) {
    return unquoteSqlIdent(expr).toLowerCase()
  }
  let out = ''
  let i = 0
  while (i < expr.length) {
    const ch = expr[i]!
    if (ch === "'") {
      out += ch
      i += 1
      while (i < expr.length) {
        const c = expr[i]!
        out += c
        i += 1
        if (c === "'") {
          if (expr[i] === "'") {
            out += expr[i]!
            i += 1
          } else {
            break
          }
        }
      }
      continue
    }
    if (ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch
      let ident = ''
      i += 1
      while (i < expr.length) {
        const c = expr[i]!
        i += 1
        if (c === close) {
          if (close !== ']' && expr[i] === close) {
            ident += close
            i += 1
          } else {
            break
          }
        } else {
          ident += c
        }
      }
      out += ident.trim().toLowerCase()
      continue
    }
    out += ch.toLowerCase()
    i += 1
  }
  return out
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),])\s*/g, '$1')
    .trim()
}

interface SqlSchemaAccumulator {
  tables: Map<string, string>
  tableNames: Map<string, string>
  tableColumns: Map<string, Map<string, string>>
  tableUniqueConstraints: Map<string, Set<string>>
  indexes: Map<string, string>
  indexDefinitions: Map<string, SqlIndexDefinition>
  uniqueIndexDefinitions: Map<string, { table: string; columns: string[] }>
}

function createSqlSchemaAccumulator(): SqlSchemaAccumulator {
  return {
    tables: new Map<string, string>(),
    tableNames: new Map<string, string>(),
    tableColumns: new Map<string, Map<string, string>>(),
    tableUniqueConstraints: new Map<string, Set<string>>(),
    indexes: new Map<string, string>(),
    indexDefinitions: new Map<string, SqlIndexDefinition>(),
    uniqueIndexDefinitions: new Map<string, { table: string; columns: string[] }>(),
  }
}

type SqlSchemaOperation =
  | { offset: number; kind: 'create_table'; name: string; columns: string[]; uniqueKeys: string[] }
  | { offset: number; kind: 'drop_table'; name: string }
  | { offset: number; kind: 'rename_table'; oldName: string; newName: string }
  | { offset: number; kind: 'add_column'; tableName: string; colName: string }
  | { offset: number; kind: 'rename_column'; tableName: string; oldCol: string; newCol: string }
  | {
      offset: number
      kind: 'create_index'
      name: string
      table: string
      columns: string[] | null
      unique: boolean
      partial: boolean
    }
  | { offset: number; kind: 'drop_index'; name: string }

function applySqlSchemaToAccumulator(sql: string, state: SqlSchemaAccumulator): void {
  const cleaned = stripSqlComments(sql)
  const ops: SqlSchemaOperation[] = []

  for (const match of cleaned.matchAll(CREATE_TABLE_STATEMENT_RE)) {
    const rawName = match[1]
    if (!rawName) continue
    const name = unquoteSqlIdent(rawName)
    if (!name) continue
    const afterMatchIdx = (match.index ?? 0) + match[0].length
    const rest = cleaned.slice(afterMatchIdx)
    const wsMatch = rest.match(/^\s*/)
    const parenIdx = afterMatchIdx + (wsMatch ? wsMatch[0].length : 0)
    const parens = extractBalancedParens(cleaned, parenIdx)
    const parsedDef = parens ? parseCreateTableDefinition(parens.body) : { columns: [], uniqueKeys: [] }
    ops.push({
      offset: match.index ?? 0,
      kind: 'create_table',
      name,
      columns: parsedDef.columns,
      uniqueKeys: parsedDef.uniqueKeys,
    })
  }

  for (const match of cleaned.matchAll(DROP_TABLE_STATEMENT_RE)) {
    const rawName = match[1]
    if (!rawName) continue
    const name = unquoteSqlIdent(rawName)
    if (!name) continue
    ops.push({
      offset: match.index ?? 0,
      kind: 'drop_table',
      name,
    })
  }

  for (const match of cleaned.matchAll(ALTER_TABLE_RENAME_TO_RE)) {
    const rawOld = match[1]
    const rawNew = match[2]
    if (!rawOld || !rawNew) continue
    const oldName = unquoteSqlIdent(rawOld)
    const newName = unquoteSqlIdent(rawNew)
    if (!oldName || !newName) continue
    ops.push({
      offset: match.index ?? 0,
      kind: 'rename_table',
      oldName,
      newName,
    })
  }

  for (const match of cleaned.matchAll(ALTER_TABLE_ADD_COLUMN_RE)) {
    const rawTable = match[1]
    const hasColumnKeyword = Boolean(match[2])
    const rawCol = match[3]
    if (!rawTable || !rawCol) continue
    const isQuotedCol =
      rawCol.startsWith('"') || rawCol.startsWith('`') || rawCol.startsWith('[')
    if (!hasColumnKeyword && !isQuotedCol && ALTER_CONSTRAINT_KEYWORD_RE.test(rawCol.trim())) {
      continue
    }
    const tableName = unquoteSqlIdent(rawTable)
    const colName = unquoteSqlIdent(rawCol)
    if (!tableName || !colName) continue
    ops.push({
      offset: match.index ?? 0,
      kind: 'add_column',
      tableName,
      colName,
    })
  }

  for (const match of cleaned.matchAll(ALTER_TABLE_RENAME_COLUMN_RE)) {
    const rawTable = match[1]
    const rawOldCol = match[2]
    const rawNewCol = match[3]
    if (!rawTable || !rawOldCol || !rawNewCol) continue
    const tableName = unquoteSqlIdent(rawTable)
    const oldCol = unquoteSqlIdent(rawOldCol)
    const newCol = unquoteSqlIdent(rawNewCol)
    if (!tableName || !oldCol || !newCol) continue
    ops.push({
      offset: match.index ?? 0,
      kind: 'rename_column',
      tableName,
      oldCol,
      newCol,
    })
  }

  for (const match of cleaned.matchAll(CREATE_INDEX_STATEMENT_RE)) {
    const isUnique = Boolean(match[1])
    const rawName = match[2]
    const rawTable = match[3]
    if (!rawName) continue
    const name = unquoteSqlIdent(rawName)
    if (!name) continue
    const table = rawTable ? unquoteSqlIdent(rawTable) : ''
    const afterMatchIdx = (match.index ?? 0) + match[0].length
    const rest = cleaned.slice(afterMatchIdx)
    const wsMatch = rest.match(/^\s*/)
    const parenIdx = afterMatchIdx + (wsMatch ? wsMatch[0].length : 0)
    const parens = extractBalancedParens(cleaned, parenIdx)
    const columns =
      table && parens
        ? splitTopLevelCommaItems(parens.body)
            .map((item) => normalizeSqlIndexColumnExpr(item))
            .filter(Boolean)
        : null
    const tailAfterParens = parens ? cleaned.slice(parens.endIndex + 1) : ''
    const isPartial = /^\s*WHERE\b/i.test(tailAfterParens)
    ops.push({
      offset: match.index ?? 0,
      kind: 'create_index',
      name,
      table,
      columns,
      unique: isUnique,
      partial: isPartial,
    })
  }

  for (const match of cleaned.matchAll(DROP_INDEX_STATEMENT_RE)) {
    const rawName = match[1]
    if (!rawName) continue
    const name = unquoteSqlIdent(rawName)
    if (!name) continue
    ops.push({
      offset: match.index ?? 0,
      kind: 'drop_index',
      name,
    })
  }

  ops.sort((a, b) => a.offset - b.offset)

  const addColumn = (tableKey: string, tableName: string, colName: string) => {
    if (!state.tableNames.has(tableKey)) state.tableNames.set(tableKey, tableName)
    let colMap = state.tableColumns.get(tableKey)
    if (!colMap) {
      colMap = new Map<string, string>()
      state.tableColumns.set(tableKey, colMap)
    }
    const colKey = colName.toLowerCase()
    if (!colMap.has(colKey)) colMap.set(colKey, colName)
  }

  for (const op of ops) {
    if (op.kind === 'create_table') {
      const key = op.name.toLowerCase()
      if (!state.tables.has(key)) state.tables.set(key, op.name)
      if (!state.tableNames.has(key)) state.tableNames.set(key, op.name)
      for (const col of op.columns) {
        addColumn(key, op.name, col)
      }
      if (op.uniqueKeys.length > 0) {
        let uqSet = state.tableUniqueConstraints.get(key)
        if (!uqSet) {
          uqSet = new Set<string>()
          state.tableUniqueConstraints.set(key, uqSet)
        }
        for (const uq of op.uniqueKeys) uqSet.add(uq)
      }
    } else if (op.kind === 'drop_table') {
      const key = op.name.toLowerCase()
      state.tables.delete(key)
      state.tableNames.delete(key)
      state.tableColumns.delete(key)
      state.tableUniqueConstraints.delete(key)
      for (const [idxKey, def] of Array.from(state.indexDefinitions.entries())) {
        if (def.table.toLowerCase() === key) {
          state.indexDefinitions.delete(idxKey)
          state.indexes.delete(idxKey)
        }
      }
      for (const [idxKey, def] of Array.from(state.uniqueIndexDefinitions.entries())) {
        if (def.table.toLowerCase() === key) {
          state.uniqueIndexDefinitions.delete(idxKey)
        }
      }
    } else if (op.kind === 'rename_table') {
      const oldKey = op.oldName.toLowerCase()
      const newKey = op.newName.toLowerCase()
      if (oldKey === newKey) continue
      const existingCols = state.tableColumns.get(oldKey)
      const existingUnique = state.tableUniqueConstraints.get(oldKey)
      const wasKnownTable = state.tables.has(oldKey) || Boolean(existingCols)
      state.tables.delete(oldKey)
      state.tableNames.delete(oldKey)
      state.tableColumns.delete(oldKey)
      state.tableUniqueConstraints.delete(oldKey)
      if (wasKnownTable) {
        state.tables.set(newKey, op.newName)
      }
      state.tableNames.set(newKey, op.newName)
      if (existingCols) {
        state.tableColumns.set(newKey, new Map(existingCols))
      }
      if (existingUnique) {
        state.tableUniqueConstraints.set(newKey, new Set(existingUnique))
      }
      for (const [idxKey, def] of state.indexDefinitions.entries()) {
        if (def.table.toLowerCase() === oldKey) {
          state.indexDefinitions.set(idxKey, { ...def, table: op.newName })
        }
      }
      for (const [idxKey, def] of state.uniqueIndexDefinitions.entries()) {
        if (def.table.toLowerCase() === oldKey) {
          state.uniqueIndexDefinitions.set(idxKey, { ...def, table: op.newName })
        }
      }
    } else if (op.kind === 'add_column') {
      addColumn(op.tableName.toLowerCase(), op.tableName, op.colName)
    } else if (op.kind === 'rename_column') {
      const tableKey = op.tableName.toLowerCase()
      const oldColKey = op.oldCol.toLowerCase()
      const newColKey = op.newCol.toLowerCase()
      const colMap = state.tableColumns.get(tableKey)
      if (colMap) {
        colMap.delete(oldColKey)
      }
      addColumn(tableKey, op.tableName, op.newCol)
      const existingUnique = state.tableUniqueConstraints.get(tableKey)
      if (existingUnique) {
        const updated = new Set<string>()
        for (const uq of existingUnique) {
          const parts = uq.split(',').map((p) => (p === oldColKey ? newColKey : p))
          updated.add(parts.join(','))
        }
        state.tableUniqueConstraints.set(tableKey, updated)
      }
    } else if (op.kind === 'create_index') {
      const key = op.name.toLowerCase()
      if (!state.indexes.has(key)) state.indexes.set(key, op.name)
      if (op.table && op.columns) {
        state.indexDefinitions.set(key, { name: op.name, table: op.table, columns: op.columns })
        if (op.unique && !op.partial) {
          state.uniqueIndexDefinitions.set(key, { table: op.table, columns: op.columns })
        } else {
          state.uniqueIndexDefinitions.delete(key)
        }
      }
    } else if (op.kind === 'drop_index') {
      const key = op.name.toLowerCase()
      state.indexes.delete(key)
      state.indexDefinitions.delete(key)
      state.uniqueIndexDefinitions.delete(key)
    }
  }
}

function finalizeSqlSchemaAccumulator(state: SqlSchemaAccumulator): TemplateSchemaObjects {
  const table_columns: Record<string, string[]> = {}
  for (const [key, colMap] of Array.from(state.tableColumns.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const canonicalName = state.tables.get(key) ?? state.tableNames.get(key) ?? key
    table_columns[canonicalName] = Array.from(colMap.values()).sort()
  }

  const index_definitions: Record<string, SqlIndexDefinition> = {}
  for (const [key, def] of Array.from(state.indexDefinitions.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const canonicalName = state.indexes.get(key) ?? def.name
    index_definitions[canonicalName] = {
      name: canonicalName,
      table: def.table,
      columns: def.columns,
    }
  }

  const mergedUniqueByTable = new Map<string, Set<string>>()
  for (const [tableKey, uqSet] of state.tableUniqueConstraints.entries()) {
    mergedUniqueByTable.set(tableKey, new Set(uqSet))
  }
  for (const def of state.uniqueIndexDefinitions.values()) {
    const tableKey = def.table.toLowerCase()
    let uqSet = mergedUniqueByTable.get(tableKey)
    if (!uqSet) {
      uqSet = new Set<string>()
      mergedUniqueByTable.set(tableKey, uqSet)
    }
    if (def.columns.length > 0) {
      uqSet.add(def.columns.join(','))
    }
  }
  const table_unique_keys: Record<string, string[]> = {}
  for (const [tableKey, uqSet] of Array.from(mergedUniqueByTable.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const canonicalName = state.tables.get(tableKey) ?? state.tableNames.get(tableKey) ?? tableKey
    table_unique_keys[canonicalName] = Array.from(uqSet).sort()
  }

  return {
    tables: Array.from(state.tables.values()).sort(),
    indexes: Array.from(state.indexes.values()).sort(),
    table_columns,
    index_definitions,
    table_unique_keys,
  }
}

export function extractSqlSchemaObjects(sql: string): TemplateSchemaObjects {
  const state = createSqlSchemaAccumulator()
  applySqlSchemaToAccumulator(sql, state)
  return finalizeSqlSchemaAccumulator(state)
}

export function auditTemplateMigrationDrift(
  projectDir: string,
  templateNameOverride?: string,
): TemplateMigrationDriftAudit {
  const templateName =
    templateNameOverride ?? inspectProjectSdkVersions(projectDir).template ?? 'tool-first'
  const templateMigDir = resolve(resolveTemplatesDir(), templateName, 'database', 'migrations')
  const projMigDir = resolve(projectDir, 'database', 'migrations')

  const emptyDriftResult = (): TemplateMigrationDriftAudit => ({
    template: templateName,
    schema_check_mode: 'definition',
    missing_template_migrations: [],
    satisfied_by_custom_migrations: [],
    customized_starter_tables: [],
    ignored_template_tables: [],
    missing_template_schema_objects: { tables: [], indexes: [] },
    changed_template_schema_objects: { changed_tables: [], changed_indexes: [] },
    missing_unique_constraints: [],
    drifted_template_migrations: [],
  })

  if (!existsSync(templateMigDir)) {
    return emptyDriftResult()
  }

  // Skip D1 migration drift auditing for DB-less sites (e.g. docs/marketing sites) that have
  // no database/migrations directory, no commerce/billing server modules, and a wrangler config
  // with zero d1_databases bindings.
  if (!existsSync(projMigDir)) {
    const wranglerCfg = resolveWranglerConfigPath(projectDir)
    const hasCommerceFiles =
      existsSync(resolve(projectDir, 'server', 'commerce.ts')) ||
      existsSync(resolve(projectDir, 'server', 'billing.ts'))
    if (wranglerCfg && !hasCommerceFiles) {
      try {
        const rawWrangler = readFileSync(wranglerCfg.absolute, 'utf8')
        const stripped = rawWrangler
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '')
        const hasD1Binding =
          /["']?d1_databases["']?\s*:\s*\[\s*\{/.test(stripped) ||
          /\[\[\s*(?:env\.[^.\]]+\.)?d1_databases\s*\]\]/.test(stripped)
        if (!hasD1Binding) {
          return emptyDriftResult()
        }
      } catch {
        // fall through to normal audit if wrangler file is unreadable
      }
    }
  }

  const projectMigrationFiles = existsSync(projMigDir)
    ? readdirSync(projMigDir)
        .filter((f) => f.endsWith('.sql'))
        .sort()
    : []
  const projectMigrationSet = new Set(projectMigrationFiles)

  const projectSchemaState = createSqlSchemaAccumulator()
  for (const file of projectMigrationFiles) {
    try {
      const content = readFileSync(join(projMigDir, file), 'utf8')
      applySqlSchemaToAccumulator(content, projectSchemaState)
    } catch {
      // ignore unreadable migration file
    }
  }
  const cumulativeProjectObjs = finalizeSqlSchemaAccumulator(projectSchemaState)
  const projectTables = new Set<string>(cumulativeProjectObjs.tables.map((t) => t.toLowerCase()))
  const projectTableColumns = new Map<string, Set<string>>()
  for (const [tableName, cols] of Object.entries(cumulativeProjectObjs.table_columns)) {
    projectTableColumns.set(
      tableName.toLowerCase(),
      new Set(cols.map((c) => c.toLowerCase())),
    )
  }
  const projectIndexes = new Set<string>(cumulativeProjectObjs.indexes.map((i) => i.toLowerCase()))
  const projectIndexDefs = new Map<string, SqlIndexDefinition>()
  for (const def of Object.values(cumulativeProjectObjs.index_definitions)) {
    projectIndexDefs.set(def.name.toLowerCase(), def)
  }
  const projectTableUniqueKeys = new Map<string, Set<string>>()
  for (const [tableName, keys] of Object.entries(cumulativeProjectObjs.table_unique_keys ?? {})) {
    projectTableUniqueKeys.set(
      tableName.toLowerCase(),
      new Set(keys.map((k) => k.toLowerCase())),
    )
  }

  const ignoredTemplateTablesConfig = loadIgnoredTemplateTables(projectDir)
  const missingMigrations: string[] = []
  const satisfiedByCustomMigrations: string[] = []
  const customizedStarterTablesMap = new Map<string, string>()
  const ignoredTemplateTablesMap = new Map<string, string>()
  const missingTables = new Map<string, string>()
  const missingIndexes = new Map<string, string>()
  const changedTablesMap = new Map<string, { table: string; missingColumns: Map<string, string> }>()
  const changedIndexesMap = new Map<string, ChangedTemplateIndex>()
  const driftedMigrations: string[] = []

  const templateMigrationFiles = readdirSync(templateMigDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()

  // Pre-parse template migrations in order so we know all template tables and the final expected definition of any index
  const parsedTemplateMigrations: Array<{
    file: string
    relPath: string
    existsInProject: boolean
    objs: TemplateSchemaObjects
  }> = []
  const finalTemplateIndexOwner = new Map<string, string>()
  const allTemplateTables = new Set<string>()
  const templateTableUniqueKeys = new Map<string, Set<string>>()
  const templateTableMigrationFile = new Map<string, { relPath: string; existsInProject: boolean }>()

  for (const file of templateMigrationFiles) {
    const relPath = join('database/migrations', file)
    const existsInProject = projectMigrationSet.has(file)

    let templateSql = ''
    try {
      templateSql = readFileSync(join(templateMigDir, file), 'utf8')
    } catch {
      if (!existsInProject) missingMigrations.push(relPath)
      continue
    }
    const objs = extractSqlSchemaObjects(templateSql)
    for (const table of objs.tables) {
      const tableKey = table.toLowerCase()
      allTemplateTables.add(tableKey)
      templateTableMigrationFile.set(tableKey, { relPath, existsInProject })
    }
    for (const [tableName, uqKeys] of Object.entries(objs.table_unique_keys ?? {})) {
      const tableKey = tableName.toLowerCase()
      let set = templateTableUniqueKeys.get(tableKey)
      if (!set) {
        set = new Set<string>()
        templateTableUniqueKeys.set(tableKey, set)
      }
      for (const k of uqKeys) set.add(k.toLowerCase())
    }
    for (const def of Object.values(objs.index_definitions)) {
      finalTemplateIndexOwner.set(def.name.toLowerCase(), file)
    }
    parsedTemplateMigrations.push({ file, relPath, existsInProject, objs })
  }

  const hasCustomDomainTables = Array.from(projectTables).some((t) => !allTemplateTables.has(t))

  const classifySkippedTable = (
    tableKey: string,
    canonicalName: string,
  ): 'ignored' | 'customized_starter' | null => {
    if (ignoredTemplateTablesConfig.has(tableKey)) {
      if (!ignoredTemplateTablesMap.has(tableKey)) {
        ignoredTemplateTablesMap.set(tableKey, canonicalName)
      }
      return 'ignored'
    }
    if (
      templateName === 'tool-first' &&
      TOOL_FIRST_STARTER_EXAMPLE_TABLES.has(tableKey) &&
      !projectTables.has(tableKey) &&
      hasCustomDomainTables
    ) {
      if (!customizedStarterTablesMap.has(tableKey)) {
        customizedStarterTablesMap.set(tableKey, canonicalName)
      }
      return 'customized_starter'
    }
    return null
  }

  for (const { file, relPath, existsInProject, objs: tplObjs } of parsedTemplateMigrations) {
    const hasAnyTemplateObjects =
      tplObjs.tables.length > 0 ||
      Object.keys(tplObjs.table_columns).length > 0 ||
      tplObjs.indexes.length > 0
    let fileHasDrift = false

    for (const table of tplObjs.tables) {
      const key = table.toLowerCase()
      if (classifySkippedTable(key, table) !== null) continue
      if (!projectTables.has(key)) {
        fileHasDrift = true
        if (!missingTables.has(key)) missingTables.set(key, table)
      }
    }

    for (const [tableName, expectedCols] of Object.entries(tplObjs.table_columns)) {
      const tableKey = tableName.toLowerCase()
      if (classifySkippedTable(tableKey, tableName) !== null) continue
      if (!projectTables.has(tableKey)) {
        fileHasDrift = true
        if (!missingTables.has(tableKey)) missingTables.set(tableKey, tableName)
        continue
      }
      const projCols = projectTableColumns.get(tableKey) ?? new Set<string>()
      for (const col of expectedCols) {
        const colKey = col.toLowerCase()
        if (!projCols.has(colKey)) {
          fileHasDrift = true
          let entry = changedTablesMap.get(tableKey)
          if (!entry) {
            entry = { table: tableName, missingColumns: new Map<string, string>() }
            changedTablesMap.set(tableKey, entry)
          }
          if (!entry.missingColumns.has(colKey)) {
            entry.missingColumns.set(colKey, col)
          }
        }
      }
    }

    for (const idx of tplObjs.indexes) {
      const key = idx.toLowerCase()
      const expectedDef = tplObjs.index_definitions[idx]
      if (
        expectedDef &&
        classifySkippedTable(expectedDef.table.toLowerCase(), expectedDef.table) !== null
      ) {
        continue
      }
      if (!projectIndexes.has(key)) {
        fileHasDrift = true
        if (!missingIndexes.has(key)) missingIndexes.set(key, idx)
        continue
      }

      if (finalTemplateIndexOwner.get(key) !== file) continue
      if (!expectedDef) continue
      const actualDef = projectIndexDefs.get(key)
      const actualTable = actualDef ? actualDef.table : null
      const actualColumns = actualDef ? actualDef.columns : []
      const tableMatches =
        actualTable !== null && actualTable.toLowerCase() === expectedDef.table.toLowerCase()
      const columnsMatch =
        actualColumns.length === expectedDef.columns.length &&
        expectedDef.columns.every((col, i) => col === actualColumns[i])
      if (!tableMatches || !columnsMatch) {
        fileHasDrift = true
        changedIndexesMap.set(key, {
          index: idx,
          expected_table: expectedDef.table,
          expected_columns: expectedDef.columns,
          actual_table: actualTable,
          actual_columns: actualColumns,
        })
      }
    }

    if (existsInProject) {
      if (fileHasDrift) {
        driftedMigrations.push(relPath)
      }
    } else if (hasAnyTemplateObjects && !fileHasDrift) {
      satisfiedByCustomMigrations.push(relPath)
    } else {
      missingMigrations.push(relPath)
    }
  }

  const missingUniqueConstraints: MissingUniqueConstraint[] = []
  for (const req of REQUIRED_ON_CONFLICT_UNIQUE_KEYS) {
    const tableKey = req.table.toLowerCase()
    const colKey = req.column.toLowerCase()
    if (!templateTableUniqueKeys.get(tableKey)?.has(colKey)) continue
    if (classifySkippedTable(tableKey, req.table) !== null) continue
    if (!projectTables.has(tableKey)) continue
    const projCols = projectTableColumns.get(tableKey)
    if (!projCols?.has(colKey)) continue
    const projUnique = projectTableUniqueKeys.get(tableKey)
    if (!projUnique?.has(colKey)) {
      missingUniqueConstraints.push({
        table: req.table,
        column: req.column,
        reason: `Table "${req.table}" has column "${req.column}" without a PRIMARY KEY or UNIQUE constraint/index required for ON CONFLICT(${req.column}) upserts (e.g. legacy table added "${req.column}" via ALTER TABLE ADD COLUMN).`,
        recommended_sql: `CREATE UNIQUE INDEX IF NOT EXISTS ${req.indexName} ON ${req.table} (${req.column});`,
      })
      const owner = templateTableMigrationFile.get(tableKey)
      if (owner?.existsInProject && !driftedMigrations.includes(owner.relPath)) {
        driftedMigrations.push(owner.relPath)
      }
    }
  }

  const changedTables: ChangedTemplateTable[] = Array.from(changedTablesMap.values())
    .map((entry) => ({
      table: entry.table,
      missing_columns: Array.from(entry.missingColumns.values()).sort(),
    }))
    .sort((a, b) => a.table.localeCompare(b.table))

  const changedIndexes: ChangedTemplateIndex[] = Array.from(changedIndexesMap.values()).sort(
    (a, b) => a.index.localeCompare(b.index),
  )

  return {
    template: templateName,
    schema_check_mode: 'definition',
    missing_template_migrations: missingMigrations,
    satisfied_by_custom_migrations: satisfiedByCustomMigrations,
    customized_starter_tables: Array.from(customizedStarterTablesMap.values()).sort(),
    ignored_template_tables: Array.from(ignoredTemplateTablesMap.values()).sort(),
    missing_template_schema_objects: {
      tables: Array.from(missingTables.values()).sort(),
      indexes: Array.from(missingIndexes.values()).sort(),
    },
    changed_template_schema_objects: {
      changed_tables: changedTables,
      changed_indexes: changedIndexes,
    },
    missing_unique_constraints: missingUniqueConstraints,
    drifted_template_migrations: driftedMigrations,
  }
}

export async function handleProjectUpgrade(ctx: CommandContext): Promise<CommandResult> {
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const target = getStringFlag(ctx.flags, 'target')
  const policyPath = getStringFlag(ctx.flags, 'policy')
  const apply = getBooleanFlag(ctx.flags, 'apply')
  const migrate = getBooleanFlag(ctx.flags, 'migrate')
  const shouldInstall = getBooleanFlag(ctx.flags, 'install')
  const securityMode = getBooleanFlag(ctx.flags, 'security')
  const shouldReport = getBooleanFlag(ctx.flags, 'report')
  const dryRun = ctx.dryRun || !apply

  const localVersionDriftBefore = auditLocalSdkVersionDrift(dir, {
    security: securityMode,
    policyPath,
  })

  let plan
  try {
    plan = runAppUpgrade(dir, {
      targetVersion: target,
      policyPath,
      apply,
      dryRun,
      migrate,
    })
  } catch (err) {
    if (err instanceof CliExecutionError) throw err
    throw new CliExecutionError({
      code: 'APP_UPGRADE_INVALID_POLICY',
      category: 'args',
      reason: err instanceof Error ? err.message : String(err),
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  if (dryRun) {
    plan = {
      ...plan,
      after: simulateDryRunUpgradeAfter(dir, plan, policyPath),
    }
  }

  const migrationDrift = auditTemplateMigrationDrift(dir)
  const managedModulesReport = detectManagedModules(dir)
  const ejectedModules = managedModulesReport.modules
    .filter((m) => m.status === 'ejected')
    .map((m) => ({
      module: m.module,
      files: m.evidence.implementation_files.map((f) => f.file),
      loc: m.loc,
      customized: Boolean(m.customized),
      missing_fixes: m.missing_fixes,
      message: describeEjectedModule(m),
      adopt_hint: m.adopt_hint ?? '',
    }))
  const deprecatedDashboardAudit = inspectDeprecatedDashboardServiceBindings(dir)
  let wranglerPatched = false
  if (plan.applied && deprecatedDashboardAudit.configPath && deprecatedDashboardAudit.bindings.length > 0) {
    const rawWrangler = readFileSync(deprecatedDashboardAudit.configPath, 'utf8')
    const patchResult = patchDeprecatedDashboardServiceBinding(
      rawWrangler,
      deprecatedDashboardAudit.configPath,
    )
    if (patchResult.patched) {
      writeFileSync(deprecatedDashboardAudit.configPath, patchResult.content, 'utf8')
      wranglerPatched = true
    }
  }

  const wranglerChanges = deprecatedDashboardAudit.bindings.map((b) => ({
    file: b.file,
    scope: b.scope,
    env: b.env,
    binding: b.binding,
    kind: 'deprecated_dashboard_service_binding' as const,
    from: b.from,
    to: b.to,
    applied: wranglerPatched,
  }))

  const hasMigrationDrift =
    migrationDrift.missing_template_migrations.length > 0 ||
    migrationDrift.missing_template_schema_objects.tables.length > 0 ||
    migrationDrift.missing_template_schema_objects.indexes.length > 0 ||
    migrationDrift.changed_template_schema_objects.changed_tables.length > 0 ||
    migrationDrift.changed_template_schema_objects.changed_indexes.length > 0 ||
    migrationDrift.missing_unique_constraints.length > 0

  const templateDrift = {
    deprecated_dashboard_service_bindings: deprecatedDashboardAudit.bindings.map((b) => ({
      ...b,
      resolved: wranglerPatched,
    })),
    has_wrangler_drift: !wranglerPatched && deprecatedDashboardAudit.bindings.length > 0,
    has_migration_drift: hasMigrationDrift,
  }

  const localVersionDriftAfter = plan.applied
    ? auditLocalSdkVersionDrift(dir, { security: securityMode, policyPath })
    : localVersionDriftBefore

  const migrationDriftFields = {
    schema_check_mode: migrationDrift.schema_check_mode,
    missing_template_migrations: migrationDrift.missing_template_migrations,
    satisfied_by_custom_migrations: migrationDrift.satisfied_by_custom_migrations,
    customized_starter_tables: migrationDrift.customized_starter_tables,
    ignored_template_tables: migrationDrift.ignored_template_tables,
    missing_template_schema_objects: migrationDrift.missing_template_schema_objects,
    changed_template_schema_objects: migrationDrift.changed_template_schema_objects,
    missing_unique_constraints: migrationDrift.missing_unique_constraints,
    drifted_template_migrations: migrationDrift.drifted_template_migrations,
    wrangler_changes: wranglerChanges,
    template_drift: templateDrift,
    managed_modules: managedModulesReport.summary,
    ejected_modules: ejectedModules,
    security_mode: securityMode,
    local_version_drift: localVersionDriftAfter,
  }

  let installed = false
  let installCommand: string | null = null
  let installRequired = false
  const hasNodeModules = existsSync(resolve(dir, 'node_modules'))
  if (plan.applied && (shouldInstall || hasNodeModules)) {
    const usePnpm = existsSync(resolve(dir, 'pnpm-lock.yaml'))
    const pmCmd = usePnpm ? 'pnpm' : 'npm'
    const pmArgs = usePnpm ? ['install', '--no-frozen-lockfile'] : ['install', '--no-audit', '--no-fund']
    installCommand = `${pmCmd} ${pmArgs.join(' ')}`
    if (shouldInstall) {
      const res = spawnSync(pmCmd, pmArgs, {
        cwd: dir,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 300_000,
      })
      if (!res.error && res.status === 0) {
        installed = true
        const refreshedPlan = runAppUpgrade(dir, {
          targetVersion: target,
          policyPath,
          apply: false,
          dryRun: true,
        })
        plan = { ...plan, after: refreshedPlan.after }
      } else {
        const installExitCode = typeof res.status === 'number' ? res.status : 1
        const rawStderr = (
          res.stderr && res.stderr.trim().length > 0
            ? res.stderr
            : (res.error?.message ?? '')
        ).trim()
        const rawStdout = (res.stdout ?? '').trim()
        const installStderrTail = rawStderr.slice(-1200)
        const installStdoutTail = rawStdout.slice(-600)
        const summarySource =
          installStderrTail ||
          installStdoutTail ||
          res.error?.message ||
          'package manager install exited non-zero'
        const tailLines = summarySource
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(-4)
        const joinedTail = tailLines.join(' | ')
        const reasonSummary = joinedTail.length > 400 ? joinedTail.slice(-400) : joinedTail
        throw new CliExecutionError({
          code: 'UPGRADE_INSTALL_FAILED',
          category: 'execution',
          reason: `SDK upgrade install failed (${installCommand}, exit ${installExitCode}): ${reasonSummary}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          retryable: true,
          hint: `package.json and aisaas.lock were updated, but '${installCommand}' failed. Check registry availability or version constraints and re-run '${installCommand}'.`,
          data: {
            ...plan,
            ...migrationDriftFields,
            dry_run: false,
            applied: plan.applied,
            installed: false,
            install_required: true,
            install_command: installCommand,
            install_exit_code: installExitCode,
            install_stderr_tail: installStderrTail,
            install_stdout_tail: installStdoutTail,
            ...(res.error ? { install_error: res.error.message } : {}),
          },
        })
      }
    } else {
      installRequired =
        plan.after.status === 'warn_recommended' ||
        plan.package_changes.some((c) => c.action === 'update' || c.action === 'add')
    }
  }

  const notices: string[] = []
  if (plan.breaking_migration && !plan.applied) {
    const pkgList =
      plan.breaking_migration.packages_to_add.length > 0
        ? ` and add ${plan.breaking_migration.packages_to_add.join(', ')}`
        : ''
    notices.push(
      `Breaking v0.4.0 migration required (${plan.breaking_migration.rewrites.length} removed v0.3 subpath import(s) across ${plan.breaking_migration.affected_files.length} file(s)): re-run with \`aisaaskit project upgrade --apply --migrate --json\` to rewrite imports${pkgList}.`,
    )
  }
  if (plan.migration_applied?.applied) {
    notices.push(
      `Applied v0.4.0 migration: rewrote ${plan.migration_applied.rewrites_count} import(s) across ${plan.migration_applied.files_rewritten.length} file(s)${plan.migration_applied.packages_added.length > 0 ? ` and added ${plan.migration_applied.packages_added.map((p) => `${p.package}@${p.version}`).join(', ')}` : ''}.`,
    )
  }
  if (!plan.applied && !shouldReport) {
    notices.push('Preview only (pass --apply to update package.json and aisaas.lock).')
  }
  if (plan.applied && installRequired && installCommand) {
    notices.push(
      `package.json & aisaas.lock updated; run '${installCommand}' (or re-run with --apply --install) to refresh node_modules.`,
    )
  }
  if (migrationDriftFields.missing_template_migrations.length > 0) {
    notices.push(
      `Missing template migration(s): ${migrationDriftFields.missing_template_migrations.join(', ')}`,
    )
  }
  const schemaDriftParts: string[] = []
  if (migrationDriftFields.missing_template_schema_objects.tables.length > 0) {
    schemaDriftParts.push(
      `missing table(s): ${migrationDriftFields.missing_template_schema_objects.tables.join(', ')}`,
    )
  }
  if (migrationDriftFields.missing_template_schema_objects.indexes.length > 0) {
    schemaDriftParts.push(
      `missing index(es): ${migrationDriftFields.missing_template_schema_objects.indexes.join(', ')}`,
    )
  }
  if (migrationDriftFields.changed_template_schema_objects.changed_tables.length > 0) {
    const tableSummaries = migrationDriftFields.changed_template_schema_objects.changed_tables.map(
      (t) => `${t.table} (missing column(s): ${t.missing_columns.join(', ')})`,
    )
    schemaDriftParts.push(`changed table(s): ${tableSummaries.join(', ')}`)
  }
  if (migrationDriftFields.changed_template_schema_objects.changed_indexes.length > 0) {
    const idxSummaries = migrationDriftFields.changed_template_schema_objects.changed_indexes.map(
      (idx) => {
        const actualDesc = idx.actual_table
          ? `${idx.actual_table}(${idx.actual_columns.join(', ')})`
          : 'unparsed'
        return `${idx.index} (expected ${idx.expected_table}(${idx.expected_columns.join(', ')}), actual ${actualDesc})`
      },
    )
    schemaDriftParts.push(`changed index(es): ${idxSummaries.join(', ')}`)
  }
  if (migrationDriftFields.missing_unique_constraints.length > 0) {
    const uqSummaries = migrationDriftFields.missing_unique_constraints.map(
      (u) =>
        `${u.table}(${u.column}) lacks PRIMARY KEY/UNIQUE constraint (add: ${u.recommended_sql})`,
    )
    schemaDriftParts.push(`missing unique constraint(s): ${uqSummaries.join('; ')}`)
  }
  if (schemaDriftParts.length > 0) {
    const driftedHint =
      migrationDriftFields.drifted_template_migrations.length > 0
        ? ` (drifted migration file(s): ${migrationDriftFields.drifted_template_migrations.join(', ')})`
        : ''
    notices.push(
      `Template schema drift detected — ${schemaDriftParts.join('; ')}${driftedHint}. Add and apply a new incremental migration under database/migrations/ (do not edit already-applied migrations) and run \`aisaaskit project db migrate\`. Tip: prefer non-destructive \`ALTER TABLE ... ADD COLUMN\` over \`DROP TABLE\` table-rebuilds when possible to pass A4 \`DROP TABLE\` gates.`,
    )
  }
  if (migrationDriftFields.customized_starter_tables.length > 0) {
    notices.push(
      `Info: starter example table(s) replaced by project domain tables (${migrationDriftFields.customized_starter_tables.join(', ')}); not flagged as schema drift.`,
    )
  }
  if (wranglerChanges.length > 0) {
    const scopes = wranglerChanges.map((c) => `${c.scope}:${c.binding}`).join(', ')
    const targetFile = wranglerChanges[0]!.file
    if (wranglerPatched) {
      notices.push(
        `Updated deprecated Control Plane service binding(s) in ${targetFile} (${scopes}): "${DEPRECATED_DASHBOARD_SERVICE_NAME}" -> "${CANONICAL_DASHBOARD_SERVICE_NAME}".`,
      )
    } else {
      notices.push(
        `Wrangler template drift detected in ${targetFile} (${scopes}): deprecated service "${DEPRECATED_DASHBOARD_SERVICE_NAME}" will be rewritten to "${CANONICAL_DASHBOARD_SERVICE_NAME}" when run with --apply.`,
      )
    }
  }
  for (const w of plan.after.warnings) notices.push(w)
  for (const m of ejectedModules) notices.push(m.message)
  if (securityMode && localVersionDriftBefore.missing_security_patches.length > 0) {
    if (plan.applied) {
      notices.push(
        `Security upgrade applied for ${localVersionDriftBefore.missing_security_patches.length} package(s) and refreshed aisaas.lock (sdk_version=${plan.lock_changes.sdk_version.to}).`,
      )
    } else {
      notices.push(
        `Security patches missing (${localVersionDriftBefore.missing_security_patches.map((p) => `${p.package}@${p.installed ?? p.declared ?? 'unknown'} -> ${p.recommended}`).join(', ')}). Run \`aisaaskit project upgrade --security --apply --install\` to apply and refresh aisaas.lock.`,
      )
    }
  }

  if (shouldReport) {
    const heartbeat = await reportProjectSdkVersions(ctx)
    for (const w of heartbeat.warnings) {
      if (!notices.includes(w)) notices.push(w)
    }
    return okResult(
      APP_UPGRADE_SPEC.id,
      {
        ...plan,
        ...migrationDriftFields,
        app_id: heartbeat.app_id,
        project_id: heartbeat.project_id,
        env: heartbeat.env,
        sent: heartbeat.sent,
        reported_versions: heartbeat.reported_versions,
        compliance: heartbeat.compliance,
        report: heartbeat,
      },
      {
        verdict: plan.after.passed && heartbeat.passed ? 'passed' : 'inconclusive',
        notices,
      },
    )
  }

  return okResult(
    APP_UPGRADE_SPEC.id,
    {
      ...plan,
      ...migrationDriftFields,
      installed,
      install_required: installRequired,
      ...(installCommand ? { install_command: installCommand } : {}),
    },
    {
      verdict: plan.after.passed ? 'passed' : 'inconclusive',
      notices,
    },
  )
}
