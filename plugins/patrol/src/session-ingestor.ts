import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import {
  LoopLogEntry,
  LoopLogEntrySchema,
  TargetEnv,
} from '@aisaaskit/contracts'
import { DashboardHttpClient } from './dashboard-http-client.js'

const require = createRequire(import.meta.url)

export const FRICTION_CODES = {
  CLI_WORKAROUND_WRANGLER: 'CLI_WORKAROUND_WRANGLER',
  CLI_WORKAROUND_PLAYWRIGHT: 'CLI_WORKAROUND_PLAYWRIGHT',
  CLI_WORKAROUND_BATCH_SCRIPT: 'CLI_WORKAROUND_BATCH_SCRIPT',
  COMMAND_FAILURE_PATTERN: 'COMMAND_FAILURE_PATTERN',
} as const

export type FrictionCode = (typeof FRICTION_CODES)[keyof typeof FRICTION_CODES]

export type SessionSourceType = 'agy_sqlite' | 'agy_jsonl' | 'claude_jsonl' | 'codex_jsonl'

export interface SessionCursorEntry {
  lastIdx?: number
  lastLine?: number
  mtimeMs: number
  updatedAt: string
}

export interface SessionIngestCursorFile {
  version: 1
  files: Record<string, SessionCursorEntry>
}

export interface ScanAgentSessionsOptions {
  stateDir: string
  agyConversationsDir?: string
  agyBrainDir?: string
  claudeProjectsDir?: string
  codexSessionsDir?: string
  /** Explicitly opt in to falling back to host ~/.gemini / ~/.claude / ~/.codex directories when explicit dirs are omitted. */
  ingestHostSessions?: boolean
  envVars?: NodeJS.ProcessEnv
  maxEntriesPerRun?: number
  clock?: () => Date
  env?: TargetEnv
  /** If true, caller is responsible for committing cursor persistence via returned commitCursor(). */
  deferCursorSave?: boolean
}

export type LoopLogSourceFilter = 'all' | 'cli' | 'friction'
export type LoopLogOrigin = 'cli' | 'friction'

export interface LoopLogSourcesBreakdown {
  cli_total: number
  cli_failed: number
  friction_total: number
  combined_total: number
  friction_file_found: boolean
}

export interface FrictionKindSummary {
  kind: string
  count: number
  share_pct: number
  harnesses: Record<string, number>
  sample_commands: string[]
}

export interface FrictionSummaryDigest {
  total: number
  by_kind: FrictionKindSummary[]
  by_harness: Record<string, number>
  by_project: Record<string, number>
}

export interface SummarizeLoopLogsOptions {
  maxPatterns?: number
  frictionFileFound?: boolean
  maxSampleCommands?: number
  originOverrides?: WeakMap<object, LoopLogOrigin>
}

export interface LoopLogPatternCluster {
  pattern_key: string
  failure_code: string
  pattern: string
  count: number
  sources: Record<string, number>
  projects: string[]
  example_command: string
}

export interface LoopLogSummaryDigest {
  total_logs: number
  failed_logs: number
  succeeded_logs: number
  failure_rate: number
  sources: LoopLogSourcesBreakdown
  by_code: Record<string, number>
  by_failure_code: Record<string, number>
  by_source: Record<string, number>
  by_loop: Record<string, number>
  top_patterns: LoopLogPatternCluster[]
  success_patterns: LoopLogPatternCluster[]
  friction_summary: FrictionSummaryDigest
}

export interface TaggedLoopLogEntry {
  entry: Partial<LoopLogEntry> & Record<string, unknown>
  origin: LoopLogOrigin
}

export interface ScanAgentSessionsResult {
  entries: LoopLogEntry[]
  sessionsScanned: number
  filesScanned: number
  cursorPath: string
  byCode: Record<string, number>
}

export interface IngestAndSyncSessionFrictionOptions extends ScanAgentSessionsOptions {
  dashboardBaseUrl?: string
  token?: string
  client?: DashboardHttpClient
  fetchFn?: typeof fetch
  jsonlPath?: string
  sync?: boolean
}

export interface IngestAndSyncSessionFrictionResult {
  ingested_count: number
  sessions_scanned: number
  synced: number
  duplicates: number
  jsonl_path: string
  cursor_path: string
  logs: LoopLogEntry[]
  sync_error?: string
}

interface ExtractedCommandEvent {
  sourceType: SessionSourceType
  sessionId: string
  stepRef: string
  command: string
  exitCode: number | null
  cwd?: string
  projectHint?: string
  timestamp?: string
}

interface SqliteModuleLike {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean; open?: boolean },
  ) => {
    prepare(sql: string): {
      all(...params: unknown[]): Array<Record<string, unknown>>
      get(...params: unknown[]): Record<string, unknown> | undefined
    }
    close(): void
  }
}

const CURSOR_FILENAME = 'session-ingest-cursor.json'
const MAX_COMMAND_LEN = 160
const PLATFORM_REPO_NAMES = new Set([
  'aisaas',
  'aisaaskit',
  'aisaas-dashboard',
  'plugin-patrol',
  'orchestrator',
  'tmp',
  'temp',
  'scratch',
  'root',
  'home',
  'users',
])

function isExcludedPlatformRepoName(candidate: string): boolean {
  const lower = candidate.toLowerCase()
  if (PLATFORM_REPO_NAMES.has(lower)) return true
  const extraRaw = process.env.AISAAS_PATROL_EXCLUDED_REPOS?.trim()
  if (extraRaw) {
    for (const part of extraRaw.split(/[,:]/)) {
      const cleaned = part.trim().toLowerCase()
      if (cleaned && cleaned === lower) return true
    }
  }
  return false
}

const VALID_PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{1,62}$/i

function resolveDefaultHomeDir(): string {
  if (process.env.AISAAS_HOME_DIR?.trim()) {
    return process.env.AISAAS_HOME_DIR.trim()
  }
  if (process.env.VITEST) {
    return join(tmpdir(), `aisaas-vitest-home-${process.pid}`)
  }
  return homedir()
}

function loadSqliteModuleSafe(): SqliteModuleLike | null {
  try {
    const mod = require('node:sqlite') as Partial<SqliteModuleLike> | undefined
    if (mod && typeof mod.DatabaseSync === 'function') {
      return mod as SqliteModuleLike
    }
    return null
  } catch {
    return null
  }
}

function loadCursorFile(cursorPath: string): SessionIngestCursorFile {
  if (!existsSync(cursorPath)) {
    return { version: 1, files: {} }
  }
  try {
    const raw = JSON.parse(readFileSync(cursorPath, 'utf8')) as Partial<SessionIngestCursorFile>
    if (raw && typeof raw === 'object' && raw.files && typeof raw.files === 'object') {
      return {
        version: 1,
        files: { ...(raw.files as Record<string, SessionCursorEntry>) },
      }
    }
  } catch {
    // Corrupt cursor file: recover cleanly
  }
  return { version: 1, files: {} }
}

function saveCursorFile(cursorPath: string, cursor: SessionIngestCursorFile): void {
  const tmpPath = `${cursorPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    mkdirSync(dirname(cursorPath), { recursive: true })
    writeFileSync(tmpPath, JSON.stringify(cursor, null, 2), 'utf8')
    renameSync(tmpPath, cursorPath)
  } catch {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath)
      }
    } catch {
      // Ignore cleanup failure
    }
    // Non-fatal: never crash ingestor on cursor write error
  }
}

/**
 * Strictly redacts secrets, tokens, cookies, passwords, emails, and user home paths,
 * returning a compact single-line command signal (<= 160 chars).
 */
export function sanitizeCommandSignal(rawCommand: string, maxLen = MAX_COMMAND_LEN): string {
  let s = rawCommand.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()

  // Strip PEM / Ed25519 private key blocks & raw Ed25519 material first
  s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g, '[REDACTED_KEY]')
  s = s.replace(/MC4CAQAwBQYDK2VwBCIEI[A-Za-z0-9+/=]{16,}/g, '[REDACTED_ED25519_KEY]')
  s = s.replace(
    /\b(ed25519(?:_private_key|_secret|_seed|_key)?\s*[=:]\s*)(?:'[^']*'|"[^"]*"|[A-Za-z0-9+/=_-]{24,})/gi,
    '$1[REDACTED_ED25519_KEY]',
  )
  s = s.replace(/\bssh-ed25519\s+AAAA[A-Za-z0-9+/=]{16,}/g, 'ssh-ed25519 [REDACTED_ED25519_KEY]')

  // Strip Authorization / Cookie headers in curl or raw headers
  s = s.replace(
    /(-H\s+['"]?(?:Authorization|Cookie|X-Api-Key|X-Auth-Token|Proxy-Authorization)\s*:\s*)([^'"]+)('|"|\s|$)/gi,
    '$1[REDACTED]$3',
  )
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}\b/gi, '$1 [REDACTED]')
  s = s.replace(/\b(Authorization|Cookie|Set-Cookie)\s*:\s*[^;\s'"]+/gi, '$1: [REDACTED]')

  // Redact known provider token prefixes (OpenAI/Anthropic, Google AIza & OAuth 1//0, GitHub, AWS, Slack, Paddle, Resend, Stripe, CF, JWT)
  s = s.replace(/(?<![a-zA-Z0-9])sk-[a-zA-Z0-9_-]{8,}/g, '[REDACTED]')
  s = s.replace(/(?<![a-zA-Z0-9])AIza[0-9A-Za-z_-]{16,}/g, '[REDACTED]')
  s = s.replace(/(?<![a-zA-Z0-9/])1\/\/0[a-zA-Z0-9_-]{12,}/g, '[REDACTED_OAUTH]')
  s = s.replace(/(?<![a-zA-Z0-9])gh[pousr]_[a-zA-Z0-9_]{12,}/g, '[REDACTED]')
  s = s.replace(/(?<![a-zA-Z0-9])github_pat_[a-zA-Z0-9_]{12,}/g, '[REDACTED]')
  s = s.replace(/(?<![a-zA-Z0-9])AKIA[0-9A-Z]{12,}/g, '[REDACTED]')
  s = s.replace(/(?<![a-zA-Z0-9])xox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]')
  s = s.replace(/(?<![a-zA-Z0-9])pdl_(?:live_|sdbx_|sandbox_)?[a-zA-Z0-9_-]{8,}/g, '[REDACTED]')
  s = s.replace(/(?<![a-zA-Z0-9])re_[a-zA-Z0-9_]{10,}/g, '[REDACTED]')
  s = s.replace(
    /(?<![a-zA-Z0-9])(?:rk_(?:live|test)_[a-zA-Z0-9]{8,}|rk_[a-zA-Z0-9]{12,}|whsec_[a-zA-Z0-9]{8,})/g,
    '[REDACTED]',
  )
  s = s.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?\b/g,
    '[REDACTED_JWT]',
  )
  s = s.replace(
    /\b(?:secret|tok|token|pat|cfut|cfat|apikey|api_key)_[A-Za-z0-9_-]{4,}\b/gi,
    '[REDACTED]',
  )

  // Redact 40-char Cloudflare API tokens (mixed upper + lower + digit base64url, excluding 40-char hex git SHAs & path segments)
  s = s.replace(
    /(?<![A-Za-z0-9_./-])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[0-9])(?![0-9a-fA-F]{40}(?![A-Za-z0-9_./-]))[A-Za-z0-9_-]{40}(?![A-Za-z0-9_./-])/g,
    '[REDACTED_CF_TOKEN]',
  )

  // Redact env assignments & CLI flags carrying secrets (keep env var / flag NAME for signal!)
  s = s.replace(
    /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|AUTH|COOKIE|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL)[A-Z0-9_]*)=('[^']*'|"[^"]*"|\S+)/gi,
    '$1=[REDACTED]',
  )
  s = s.replace(
    /(--(?:token|secret|password|passwd|api-key|apikey|cookie|auth|bearer|key)(?:=|\s+))('[^']*'|"[^"]*"|\S+)/gi,
    '$1[REDACTED]',
  )

  // Redact URL basic-auth credentials and secret query parameters
  s = s.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@')
  s = s.replace(
    /([?&](?:token|key|secret|api_key|apikey|password|auth|sig|signature|access_token)=)[^&\s'"]+/gi,
    '$1[REDACTED]',
  )

  // Redact email addresses and OS home directory paths (/Users/<user>, /home/<user>, and /root/...)
  s = s.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
  s = s.replace(/(?:\/Users|\/home)\/[^/\s'"]+/g, '~')
  s = s.replace(/(^|[\s'"=:(])\/root(?=\/|\s|['")]|$)/g, '$1~')

  s = s.replace(/\s{2,}/g, ' ').trim()
  if (s.length > maxLen) {
    return `${s.slice(0, Math.max(1, maxLen - 3))}...`
  }
  return s
}

function inferProjectId(command: string, cwd?: string, projectHint?: string): string {
  // 1. Explicit --app / --project flag in command
  const flagMatch = /(?:^|\s)--(?:app|project)\s+([a-zA-Z0-9][a-zA-Z0-9._-]{1,62})(?:\s|$)/.exec(
    command,
  )
  if (flagMatch?.[1] && !flagMatch[1].startsWith('-')) {
    const candidate = flagMatch[1].trim()
    if (VALID_PROJECT_SLUG_RE.test(candidate) && !isExcludedPlatformRepoName(candidate)) {
      return candidate
    }
  }

  // 2. /repos/<slug> in cwd or command
  for (const source of [cwd, command]) {
    if (!source) continue
    const repoMatch = /\/repos\/([a-zA-Z0-9][a-zA-Z0-9._-]{1,62})(?:\/|\s|$|['"])/.exec(source)
    if (repoMatch?.[1]) {
      const candidate = repoMatch[1].trim()
      if (
        VALID_PROJECT_SLUG_RE.test(candidate) &&
        !isExcludedPlatformRepoName(candidate)
      ) {
        return candidate
      }
    }
  }

  // 3. Claude project directory hint (e.g. -Users-developer-repos-example-app)
  if (projectHint) {
    const hintMatch = /-repos-([a-zA-Z0-9][a-zA-Z0-9._-]{1,62})$/.exec(projectHint)
    if (hintMatch?.[1]) {
      const candidate = hintMatch[1].trim()
      if (
        VALID_PROJECT_SLUG_RE.test(candidate) &&
        !isExcludedPlatformRepoName(candidate)
      ) {
        return candidate
      }
    }
  }

  return '_platform'
}

function normalizeIsoTimestamp(raw: string | undefined, fallback: Date): string {
  if (raw) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString()
    }
  }
  return fallback.toISOString()
}

/**
 * Splits a shell command string into individual executable statements on unquoted
 * `;`, `&&`, `||`, `|`, `&`, and newlines, stripping unquoted `#` comments and heredoc bodies.
 */
function splitShellStatements(command: string): string[] {
  const statements: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false
  let pendingHeredocDelim: string | null = null
  let pendingHeredocStripTabs = false

  const flush = () => {
    const s = current.trim()
    if (s) statements.push(s)
    current = ''
  }

  let i = 0
  const len = command.length
  while (i < len) {
    const ch = command[i]!

    if (escaped) {
      current += ch
      escaped = false
      i++
      continue
    }

    if (inSingle) {
      current += ch
      if (ch === "'") inSingle = false
      i++
      continue
    }

    if (inDouble) {
      if (ch === '\\') {
        current += ch
        escaped = true
        i++
        continue
      }
      current += ch
      if (ch === '"') inDouble = false
      i++
      continue
    }

    if (ch === '\\') {
      current += ch
      escaped = true
      i++
      continue
    }

    if (ch === "'") {
      inSingle = true
      current += ch
      i++
      continue
    }

    if (ch === '"') {
      inDouble = true
      current += ch
      i++
      continue
    }

    // Unquoted shell comment
    if (ch === '#' && (current.length === 0 || /\s$/.test(current))) {
      while (i < len && command[i] !== '\n') i++
      continue
    }

    // Heredoc operator `<<` or `<<-` (not `<<<` here-string)
    if (ch === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      const rest = command.slice(i)
      const hdMatch = /^<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_-]*))/.exec(rest)
      if (hdMatch) {
        pendingHeredocStripTabs = hdMatch[1] === '-'
        pendingHeredocDelim = hdMatch[2] ?? hdMatch[3] ?? hdMatch[4] ?? null
        current += hdMatch[0]
        i += hdMatch[0].length
        continue
      }
    }

    if (ch === '\n' || ch === '\r') {
      flush()
      i++
      if (ch === '\r' && command[i] === '\n') i++
      if (pendingHeredocDelim !== null) {
        const delim = pendingHeredocDelim
        const stripTabs = pendingHeredocStripTabs
        pendingHeredocDelim = null
        pendingHeredocStripTabs = false
        while (i < len) {
          let lineEnd = command.indexOf('\n', i)
          if (lineEnd === -1) lineEnd = len
          let line = command.slice(i, lineEnd)
          if (line.endsWith('\r')) line = line.slice(0, -1)
          if (stripTabs) line = line.replace(/^\t+/, '')
          i = lineEnd < len ? lineEnd + 1 : len
          if (line === delim) break
        }
      }
      continue
    }

    if (ch === ';') {
      flush()
      i++
      continue
    }

    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      flush()
      i += 2
      continue
    }

    if (ch === '|' || ch === '&') {
      if (ch === '&' && (current.endsWith('>') || command[i + 1] === '>')) {
        current += ch
        i++
        continue
      }
      flush()
      i++
      continue
    }

    current += ch
    i++
  }

  flush()
  return statements
}

const SHELL_CONTROL_PREFIX_RE = /^(?:(?:if|then|elif|else|do|time|command|exec|nohup)\s+|[!({]+\s*)*/i
const SHELL_ENV_PREFIX_RE =
  /^(?:(?:env\s+(?:(?:-[uCS]\s+\S+|-[a-zA-Z0-9]+)\s+)*)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)*)+/

function stripShellControlPrefix(stmt: string): string {
  return stmt.replace(SHELL_CONTROL_PREFIX_RE, '').trimStart()
}

function stripShellCommandPrefix(stmt: string): string {
  let s = stripShellControlPrefix(stmt)
  // Peel interleaved `env ...` and `VAR=val` prefixes until fixed point
  for (let i = 0; i < 4; i++) {
    const next = s.replace(SHELL_ENV_PREFIX_RE, '').trimStart()
    if (next === s) break
    s = next
  }
  return s
}

const PKG_RUNNER_PREFIX =
  '(?:(?:npx\\s+(?:(?:--no-install|--yes|-y)\\s+)*|pnpm\\s+(?:(?:exec|dlx)\\s+)?|yarn\\s+(?:(?:exec|dlx)\\s+)?|bunx\\s+|bun\\s+(?:x|run)\\s+)?(?:(?:\\.?\\.?\\/|\\/\\S*\\/)?node_modules\\/\\.bin\\/)?)'

const WRANGLER_INVOCATION_RE = new RegExp(
  `^${PKG_RUNNER_PREFIX}wrangler\\s+(?:d1|r2|kv|secret|deploy|pages|whoami|login|logout|migrations|queues|tail|publish|dev|versions|triggers|deployments|vectorize|hyperdrive|workflows|init|types|delete|rollback)\\b`,
  'i',
)

const WRANGLER_SANCTIONED_OR_READONLY_SUBCMD_RE = new RegExp(
  `^${PKG_RUNNER_PREFIX}wrangler\\s+(?:` +
    `whoami|tail|types|dev|rollback|--version|-v|--help|-h|` +
    `deployments\\s+(?:list|status|view)|` +
    `versions\\s+(?:list|view)|` +
    `d1\\s+(?:list|info|migrations\\s+list)|` +
    `kv\\s+(?:namespace\\s+list|key\\s+(?:get|list))|` +
    `r2\\s+(?:bucket\\s+list|object\\s+get)|` +
    `secret\\s+list|` +
    `queues\\s+list|` +
    `pages\\s+(?:project|deployment)\\s+list` +
    `)\\b`,
  'i',
)

const WRANGLER_D1_EXECUTE_RE = new RegExp(
  `^${PKG_RUNNER_PREFIX}wrangler\\s+d1\\s+execute\\b`,
  'i',
)

const AISAAS_CRED_EXEC_WRAPPER_RE = /\baisaas(?:kit)?\s+console\s+cred\s+exec\b/i

/**
 * Returns true if a wrangler invocation is strictly read-only inspection (e.g. `whoami`, `tail`,
 * `deployments list`, `versions list`, `d1 list`, `d1 execute --command "SELECT ..."`) or a
 * playbook-sanctioned wrapper (`wrangler rollback`, `wrangler dev`, `wrangler types`, or invoked via `aisaaskit console cred exec`).
 */
export function isReadOnlyOrSanctionedWranglerCommand(rawCommand: string): boolean {
  const trimmed = rawCommand.trim()
  if (!trimmed) return false
  if (AISAAS_CRED_EXEC_WRAPPER_RE.test(trimmed)) return true

  const statements = splitShellStatements(trimmed)
  if (statements.length === 0) return false
  const stripped = statements.map(stripShellCommandPrefix)
  const wranglerStmts = stripped.filter((s) => WRANGLER_INVOCATION_RE.test(s))
  if (wranglerStmts.length === 0) return false

  return wranglerStmts.every((stmt) => {
    if (WRANGLER_SANCTIONED_OR_READONLY_SUBCMD_RE.test(stmt)) {
      return true
    }
    if (WRANGLER_D1_EXECUTE_RE.test(stmt)) {
      // Check if --command / -c carries a strictly read-only SQL query (SELECT / WITH ... SELECT / PRAGMA / EXPLAIN)
      if (/(?:^|\s)--file(?:\s|=)/i.test(stmt)) {
        return false
      }
      const cmdMatch = /(?:--command|-c)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(stmt)
      const sql = (cmdMatch?.[1] ?? cmdMatch?.[2] ?? cmdMatch?.[3] ?? '').trim()
      if (!sql) return false
      const hasMutatingSql =
        /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|VACUUM|REINDEX)\b/i.test(
          sql,
        )
      const startsReadOnly = /^(?:SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(sql)
      return startsReadOnly && !hasMutatingSql
    }
    return false
  })
}

/**
 * Derives deterministic AppGraph node IDs (`page:...`, `api:...`, `action:...`, `db:...`, `component:...`,
 * `module:...`, `skill:...`, `config:...`, `file:...`) from modified file paths or target URLs,
 * replacing hardcoded `['page:home']` placeholders.
 */
export function deriveGraphNodeIdsFromPaths(
  paths: ReadonlyArray<string> = [],
  fallbackTargetUrl?: string | null,
): string[] {
  const nodes = new Set<string>()

  for (const raw of paths) {
    const clean = String(raw ?? '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/^\/+/, '')
    if (!clean) continue

    // 1. API routes
    const apiMatch =
      /(?:^|\/)(?:pages|routes|app)\/api\/(.+?)(?:\/route)?\.[a-z0-9]+$/i.exec(clean) ??
      /(?:^|\/)api\/(.+?)\.[a-z0-9]+$/i.exec(clean)
    if (apiMatch?.[1]) {
      const route = apiMatch[1].replace(/\/index$/i, '')
      nodes.add(`api:/api/${route}`)
      continue
    }

    // 2. Pages / content routes
    const pageMatch =
      /(?:^|\/)(?:src\/)?pages\/(.+?)\.(?:astro|tsx|jsx|ts|js|md|mdx|html)$/i.exec(clean) ??
      /(?:^|\/)(?:src\/)?app\/(.+?)\/page\.(?:tsx|jsx|ts|js)$/i.exec(clean) ??
      /(?:^|\/)site\/content\/pages\/(.+?)\.(?:md|mdx|json|yaml)$/i.exec(clean)
    if (pageMatch?.[1]) {
      const relRoute = pageMatch[1].replace(/(?:^|\/)index$/i, '')
      nodes.add(!relRoute ? 'page:home' : `page:/${relRoute}`)
      continue
    }

    // 3. Server actions / services
    const actionMatch = /(?:^|\/)(?:actions|services)\/([^/]+?)\.[a-z0-9]+$/i.exec(clean)
    if (actionMatch?.[1]) {
      nodes.add(`action:${actionMatch[1]}`)
      continue
    }

    // 4. DB migrations / schema
    const dbMatch =
      /(?:^|\/)migrations\/([^/]+?)\.sql$/i.exec(clean) ??
      /(?:^|\/)(?:db|database|schema)\/([^/]+?)\.[a-z0-9]+$/i.exec(clean)
    if (dbMatch?.[1] || /(?:^|\/)schema\.sql$/i.test(clean)) {
      nodes.add(`db:${dbMatch?.[1] ?? 'schema'}`)
      continue
    }

    // 5. Tracking / analytics
    const trackingMatch = /(?:^|\/)(tracking|analytics|telemetry)[^/]*\.[a-z0-9]+$/i.exec(clean)
    if (trackingMatch?.[1]) {
      nodes.add(`tracking:${trackingMatch[1].toLowerCase()}`)
      continue
    }

    // 6. UI Components
    const compMatch = /(?:^|\/)components\/(.+?)\.[a-z0-9]+$/i.exec(clean)
    if (compMatch?.[1]) {
      nodes.add(`component:${compMatch[1]}`)
      continue
    }

    // 7. Monorepo packages / plugins / services / orchestrator modules
    const pkgMatch = /(?:^|\/)(?:packages|plugins|services)\/([^/]+)\//i.exec(clean)
    if (pkgMatch?.[1]) {
      nodes.add(`module:${pkgMatch[1]}`)
      continue
    }
    const orchMatch = /(?:^|\/)orchestrator\/src\/([^/]+?)\.[a-z0-9]+$/i.exec(clean)
    if (orchMatch?.[1]) {
      nodes.add(`module:orchestrator.${orchMatch[1]}`)
      continue
    }

    // 8. Skills / profiles
    const skillMatch = /(?:^|\/)(?:skills|profiles)\/([^/]+)\//i.exec(clean)
    if (skillMatch?.[1]) {
      nodes.add(`skill:${skillMatch[1]}`)
      continue
    }

    // 9. Config files
    if (/(?:^|\/)(?:wrangler\.(?:toml|json|jsonc)|aisaas\.config\.[a-z0-9]+|package\.json)$/i.test(clean)) {
      nodes.add(`config:${basename(clean)}`)
      continue
    }

    nodes.add(`file:${clean}`)
  }

  if (nodes.size > 0) {
    return [...nodes].slice(0, 12)
  }

  if (fallbackTargetUrl && fallbackTargetUrl.trim()) {
    try {
      const parsed = new URL(fallbackTargetUrl.trim())
      const pathname = parsed.pathname.replace(/\/+$/, '')
      return [!pathname || pathname === '/' ? 'page:home' : `page:${pathname}`]
    } catch {
      const cleanPath = fallbackTargetUrl.trim()
      if (cleanPath.startsWith('/')) {
        const trimmed = cleanPath.replace(/[?#].*$/, '').replace(/\/+$/, '')
        return [!trimmed || trimmed === '/' ? 'page:home' : `page:${trimmed}`]
      }
    }
  }

  return []
}

export function deriveGraphNodeIdsFromCommand(command: string): string[] {
  const candidates: string[] = []
  const urlMatch = /https?:\/\/[^\s'"]+/i.exec(command)
  const fileMatches = command.match(
    /(?:^|\s)((?:src|web|worker|server|packages|plugins|services|skills|profiles|site|infra)\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]+)(?=\s|$|['"])/g,
  )
  if (fileMatches) {
    for (const m of fileMatches) {
      candidates.push(m.trim())
    }
  }
  return deriveGraphNodeIdsFromPaths(candidates, urlMatch?.[0] ?? null)
}

const PLAYWRIGHT_CLI_RE = new RegExp(
  `^${PKG_RUNNER_PREFIX}playwright\\s+(?:test|codegen|open|screenshot|pdf|show-report|install)\\b`,
  'i',
)

const SCRIPT_RUNNER_EXEC_RE = new RegExp(
  `^${PKG_RUNNER_PREFIX}(?:node|tsx|ts-node|bun|deno|python3?)\\s+`,
  'i',
)

const PLAYWRIGHT_SCRIPT_BODY_RE =
  /\bchromium\.launch\s*\(|\brequire\s*\(\s*['"]playwright['"]\s*\)|\bfrom\s+['"]playwright['"]|\bimport\s+[^\n;]*\bplaywright\b|\b(?:sync_playwright|async_playwright)\b/i

const CHROME_FIND_ASSIGN_RE = /^(?:(?:export|local)\s+)?CHROME=\$\(\s*find\b/

const AISAAS_LOOP_TARGET_RE =
  /\baisaas(?:kit)?\s+(?:discover|project\s+qa|growth)\b|['"]aisaas(?:kit)?['"]\s*,\s*(?:\[\s*)?(?:['"](?:discover|growth)['"]|['"]project['"]\s*,\s*['"]qa['"])/gi

const AISAAS_LOOP_EXEC_RE = new RegExp(
  `^${PKG_RUNNER_PREFIX}aisaas(?:kit)?\\s+(?:discover|project\\s+qa|growth)\\b`,
  'i',
)

const BATCH_SCRIPT_RUNNER_RE = new RegExp(
  `^${PKG_RUNNER_PREFIX}(?:python3?|node|tsx|ts-node|bun)\\s+(?:-c|-e|\\S+\\.(?:py|m?js|cjs|ts))\\b`,
  'i',
)

const MONITORED_COMMAND_EXEC_RE = new RegExp(
  `^${PKG_RUNNER_PREFIX}(?:aisaaskit|aisaas|pnpm|npm|yarn|vitest|jest|tsc|vite|next|astro|wrangler|playwright)\\b`,
  'i',
)

/**
 * Classifies a command execution event into zero or more structured friction codes.
 */
export function classifyCommandFriction(
  command: string,
  exitCode: number | null,
): FrictionCode[] {
  const trimmed = command.trim()
  if (!trimmed) return []

  const statements = splitShellStatements(trimmed)
  if (statements.length === 0) return []

  const controlStripped = statements.map(stripShellControlPrefix)
  const stripped = statements.map(stripShellCommandPrefix)
  const codes = new Set<FrictionCode>()

  // 1. Direct mutating/unsanctioned wrangler CLI workaround subcommand invocation instead of `aisaaskit`
  //    Strictly anchored to executable position AND skips read-only inspection / playbook-sanctioned wrangler calls.
  if (
    !AISAAS_CRED_EXEC_WRAPPER_RE.test(trimmed) &&
    stripped.some(
      (s) => WRANGLER_INVOCATION_RE.test(s) && !isReadOnlyOrSanctionedWranglerCommand(s),
    )
  ) {
    codes.add(FRICTION_CODES.CLI_WORKAROUND_WRANGLER)
  }

  // 2. Ad-hoc Playwright / Chromium script or CLI workaround instead of `aisaaskit project qa walkthrough`
  const isDirectPlaywright = statements.some((_, idx) => {
    const ctrl = controlStripped[idx]!
    const cmd = stripped[idx]!
    if (/^(?:pnpm|npm|yarn|bun)\s+(?:add|install|i)\b/i.test(cmd)) {
      return false
    }
    return (
      PLAYWRIGHT_CLI_RE.test(cmd) ||
      CHROME_FIND_ASSIGN_RE.test(ctrl) ||
      (SCRIPT_RUNNER_EXEC_RE.test(cmd) && PLAYWRIGHT_SCRIPT_BODY_RE.test(cmd))
    )
  })
  if (isDirectPlaywright) {
    codes.add(FRICTION_CODES.CLI_WORKAROUND_PLAYWRIGHT)
  }

  // 3. Batch wrapper script looping over `aisaaskit discover` / `aisaaskit project qa` / `aisaaskit growth`
  let isBatchWrapper = false
  let shellLoopDepth = 0
  for (let idx = 0; idx < statements.length; idx++) {
    const rawStmt = statements[idx]!
    const cmd = stripped[idx]!

    // Track real shell `for`/`while` ... `done` loops (outside quotes/comments)
    if (/^(?:for|while)\b/i.test(rawStmt)) {
      shellLoopDepth++
    }
    if (shellLoopDepth > 0 && AISAAS_LOOP_EXEC_RE.test(cmd)) {
      isBatchWrapper = true
      break
    }
    if (/^done\b/i.test(rawStmt) && shellLoopDepth > 0) {
      shellLoopDepth--
    }

    // `xargs ... aisaaskit|aisaas discover|project qa|growth`
    if (/^xargs\b/i.test(cmd) && /\baisaas(?:kit)?\s+(?:discover|project\s+qa|growth)\b/i.test(cmd)) {
      isBatchWrapper = true
      break
    }

    // Inline python/node wrapper looping or spawning `aisaaskit discover|project qa|growth`
    if (BATCH_SCRIPT_RUNNER_RE.test(cmd)) {
      const targetMatches = cmd.match(AISAAS_LOOP_TARGET_RE)
      if (
        targetMatches &&
        targetMatches.length > 0 &&
        (/\b(?:for|while)\b|subprocess|execSync|execFileSync|spawnSync|\.map\s*\(/i.test(cmd) ||
          targetMatches.length >= 2)
      ) {
        isBatchWrapper = true
        break
      }
    }
  }
  if (isBatchWrapper) {
    codes.add(FRICTION_CODES.CLI_WORKAROUND_BATCH_SCRIPT)
  }

  // 4. Non-zero shell exit while actually executing `aisaas` or build/verify steps
  //    (when not already classified as a workaround; ignores `echo`/`grep`/`find`/`ls` failures)
  if (
    exitCode !== null &&
    exitCode !== 0 &&
    codes.size === 0 &&
    stripped.some((s) => MONITORED_COMMAND_EXEC_RE.test(s))
  ) {
    codes.add(FRICTION_CODES.COMMAND_FAILURE_PATTERN)
  }

  return [...codes]
}

function selectRepresentativeCommandForCode(rawCommand: string, code: FrictionCode): string {
  const fullSanitized = sanitizeCommandSignal(rawCommand, MAX_COMMAND_LEN)
  if (!fullSanitized.endsWith('...')) {
    return fullSanitized
  }
  const statements = splitShellStatements(rawCommand)
  if (statements.length <= 1) {
    return fullSanitized
  }
  const matchers: Record<FrictionCode, (stmt: string, ctrl: string, stripped: string) => boolean> = {
    [FRICTION_CODES.CLI_WORKAROUND_WRANGLER]: (_s, _c, stripped) =>
      WRANGLER_INVOCATION_RE.test(stripped),
    [FRICTION_CODES.CLI_WORKAROUND_PLAYWRIGHT]: (_s, ctrl, stripped) =>
      !/^(?:pnpm|npm|yarn|bun)\s+(?:add|install|i)\b/i.test(stripped) &&
      (PLAYWRIGHT_CLI_RE.test(stripped) ||
        CHROME_FIND_ASSIGN_RE.test(ctrl) ||
        (SCRIPT_RUNNER_EXEC_RE.test(stripped) && PLAYWRIGHT_SCRIPT_BODY_RE.test(stripped))),
    [FRICTION_CODES.CLI_WORKAROUND_BATCH_SCRIPT]: (stmt, _c, stripped) =>
      /^(?:for|while)\b/i.test(stmt) ||
      AISAAS_LOOP_EXEC_RE.test(stripped) ||
      (/^xargs\b/i.test(stripped) && /\baisaas(?:kit)?\s+(?:discover|project\s+qa|growth)\b/i.test(stripped)) ||
      BATCH_SCRIPT_RUNNER_RE.test(stripped),
    [FRICTION_CODES.COMMAND_FAILURE_PATTERN]: (_s, _c, stripped) =>
      MONITORED_COMMAND_EXEC_RE.test(stripped),
  }
  const predicate = matchers[code]
  for (let i = 0; i < statements.length; i++) {
    const stmt = statements[i]!
    const ctrl = stripShellControlPrefix(stmt)
    const stripped = stripShellCommandPrefix(stmt)
    if (predicate(stmt, ctrl, stripped)) {
      const candidate =
        code === FRICTION_CODES.CLI_WORKAROUND_BATCH_SCRIPT &&
        /^(?:for|while)\b/i.test(stmt) &&
        i + 1 < statements.length
          ? `${stmt}; ${statements[i + 1]!}`
          : stmt
      const focused = sanitizeCommandSignal(candidate, MAX_COMMAND_LEN)
      if (focused) return focused
    }
  }
  return fullSanitized
}

function buildLoopLogEntry(
  ev: ExtractedCommandEvent,
  code: FrictionCode,
  env: TargetEnv,
  clock: () => Date,
): LoopLogEntry {
  const sessionShort = ev.sessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'unknown'
  const idDigest = createHash('sha256')
    .update(`${ev.sourceType}:${ev.sessionId}:${ev.stepRef}:${code}`)
    .digest('hex')
    .slice(0, 12)

  const sanitizedBase = selectRepresentativeCommandForCode(ev.command, code)
  const sanitizedCommand =
    code === FRICTION_CODES.COMMAND_FAILURE_PATTERN && ev.exitCode !== null
      ? sanitizeCommandSignal(`[exit=${ev.exitCode}] ${sanitizedBase}`, MAX_COMMAND_LEN)
      : sanitizedBase

  const projectId = inferProjectId(ev.command, ev.cwd, ev.projectHint)
  const graphNodeIds = deriveGraphNodeIdsFromCommand(ev.command)
  const artifactRefs = [
    `source:${ev.sourceType}`,
    `session:${sessionShort}`,
    `step:${ev.stepRef}`,
    `pattern:${code}`,
    ...(ev.exitCode !== null ? [`exit_code:${ev.exitCode}`] : []),
  ]

  return LoopLogEntrySchema.parse({
    log_id: `llog-sf-${idDigest}`,
    loop_id: 'L2_sdk_cli_qa_repair',
    workflow_id: 'session:friction_ingestor',
    project_id: projectId,
    env,
    ticket_id: `session:${ev.sourceType}:${sessionShort}`,
    run_id: `sess-${sessionShort}`,
    attempt_id: `att-${ev.stepRef}`,
    step_id: `${ev.sourceType}:${ev.stepRef}:${code.toLowerCase()}`,
    phase: 'detect',
    graph_node_ids: graphNodeIds,
    agent_id: 'session-friction-ingestor',
    model_profile_id: ev.sourceType,
    command: sanitizedCommand || code.toLowerCase(),
    duration_ms: 0,
    tokens_in: 0,
    tokens_out: 0,
    cost_usd: 0,
    outcome: 'failed',
    verdict: 'failed',
    failure_category: 'tool_or_cli_error',
    failure_code: code,
    retry_of: null,
    caused_by_log_id: null,
    artifact_refs: artifactRefs,
    created_at: normalizeIsoTimestamp(ev.timestamp, clock()),
  })
}

function extractExitCodeFromText(text: string): number | null {
  const patterns = [
    /(?:Command|Process)\s+exited\s+with\s+(?:exit\s+)?code\s+(-?\d+)/i,
    /\bExited\s+with\s+(?:exit\s+)?code\s+(-?\d+)/i,
    /\bExit code[:\s]+(-?\d+)/i,
    /"exit_code"\s*:\s*(-?\d+)/i,
    /"exitCode"\s*:\s*(-?\d+)/i,
  ]
  for (const re of patterns) {
    const m = re.exec(text)
    if (m?.[1] !== undefined) {
      const n = Number.parseInt(m[1], 10)
      if (Number.isFinite(n)) return n
    }
  }
  return null
}

/**
 * Decodes length-delimited UTF-8 strings from a protobuf wire buffer (best-effort, non-throwing).
 */
function extractProtobufStrings(buf: Uint8Array, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || buf.length === 0 || out.length > 400) return out
  let offset = 0
  const len = buf.length

  const readVarint = (): number | null => {
    let result = 0
    let shift = 0
    while (offset < len && shift < 35) {
      const b = buf[offset++]!
      result |= (b & 0x7f) << shift
      if ((b & 0x80) === 0) return result >>> 0
      shift += 7
    }
    return null
  }

  while (offset < len && out.length <= 400) {
    const tag = readVarint()
    if (tag === null || tag === 0) break
    const wireType = tag & 0x07
    if (wireType === 0) {
      if (readVarint() === null) break
    } else if (wireType === 1) {
      offset += 8
    } else if (wireType === 2) {
      const fieldLen = readVarint()
      if (fieldLen === null || offset + fieldLen > len) break
      const slice = buf.subarray(offset, offset + fieldLen)
      offset += fieldLen
      if (fieldLen >= 2 && fieldLen <= 32_768) {
        let printable = 0
        for (let i = 0; i < Math.min(slice.length, 128); i++) {
          const c = slice[i]!
          if (c === 9 || c === 10 || c === 13 || (c >= 32 && c <= 126)) printable++
        }
        const ratio = printable / Math.min(slice.length, 128)
        if (ratio >= 0.85) {
          out.push(Buffer.from(slice).toString('utf8'))
        } else {
          extractProtobufStrings(slice, depth + 1, out)
        }
      }
    } else if (wireType === 5) {
      offset += 4
    } else {
      break
    }
  }
  return out
}

function unescapeJsonStringLiteral(rawEscaped: string): string {
  try {
    return JSON.parse(`"${rawEscaped}"`) as string
  } catch {
    return rawEscaped.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
}

function extractCommandsFromAgyPayload(
  payload: unknown,
  errorDetails: unknown,
  explicitExitCode?: number | null,
): Array<{ command: string; exitCode: number | null; cwd?: string }> {
  let buf: Uint8Array | null = null
  let utf8Text = ''

  if (payload instanceof Uint8Array) {
    buf = payload
    utf8Text = Buffer.from(payload).toString('utf8')
  } else if (typeof payload === 'string') {
    utf8Text = payload
    buf = Buffer.from(payload, 'utf8')
  } else {
    return []
  }

  let errorText = ''
  if (errorDetails instanceof Uint8Array) {
    errorText = Buffer.from(errorDetails).toString('utf8')
  } else if (typeof errorDetails === 'string') {
    errorText = errorDetails
  }

  const exitCode =
    explicitExitCode !== undefined && explicitExitCode !== null
      ? explicitExitCode
      : extractExitCodeFromText(utf8Text) ?? (errorText ? extractExitCodeFromText(errorText) : null)

  let cwd: string | undefined
  const cwdMatch = /"(?:Cwd|cwd)"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(utf8Text)
  if (cwdMatch?.[1]) {
    cwd = unescapeJsonStringLiteral(cwdMatch[1])
  }

  const foundCommands: string[] = []
  const seenNormalized = new Set<string>()
  const pushCommand = (cmd: string) => {
    const trimmed = cmd.trim()
    if (!trimmed || trimmed.length < 2) return
    const key = trimmed.replace(/\s+/g, ' ')
    if (seenNormalized.has(key)) return
    seenNormalized.add(key)
    foundCommands.push(trimmed)
  }

  // 1. JSON-encoded CommandLine / command embedded inside step_payload (matches real AGY CLI DBs & JSON fixtures)
  const jsonCmdRe = /"(?:CommandLine|command)"\s*:\s*"((?:\\.|[^"\\])*)"/g
  let m: RegExpExecArray | null
  while ((m = jsonCmdRe.exec(utf8Text)) !== null) {
    if (m[1]) {
      pushCommand(unescapeJsonStringLiteral(m[1]))
    }
  }

  // 2. Protobuf key-value map strings (e.g. "CommandLine" followed by value string)
  if (foundCommands.length === 0 && buf) {
    const pbStrings = extractProtobufStrings(buf)
    for (let i = 0; i < pbStrings.length; i++) {
      const s = pbStrings[i]!
      if (s === 'CommandLine' || s === 'command') {
        const next = pbStrings[i + 1]
        if (next && next.trim()) {
          pushCommand(next)
        }
      } else if (s.startsWith('{') && (s.includes('"CommandLine"') || s.includes('"command"'))) {
        try {
          const parsed = JSON.parse(s) as Record<string, unknown>
          const cmd = parsed.CommandLine ?? parsed.command
          if (typeof cmd === 'string') pushCommand(cmd)
        } catch {
          // ignore malformed JSON snippet
        }
      }
    }
  }

  return foundCommands.map((command) => ({ command, exitCode, cwd }))
}

function scanAgySqliteFile(
  filePath: string,
  sqliteMod: SqliteModuleLike,
  cursor: SessionIngestCursorFile,
  env: TargetEnv,
  clock: () => Date,
  remainingBudget: number,
): { entries: LoopLogEntry[]; scanned: boolean } {
  let mtimeMs = 0
  try {
    mtimeMs = statSync(filePath).mtimeMs
  } catch {
    return { entries: [], scanned: false }
  }

  const prev = cursor.files[filePath]
  if (prev && prev.mtimeMs === mtimeMs && prev.lastIdx !== undefined) {
    return { entries: [], scanned: false }
  }

  const lastIdx = prev?.lastIdx ?? -1
  const sessionId = basename(filePath, '.db')
  const entries: LoopLogEntry[] = []

  let db: InstanceType<SqliteModuleLike['DatabaseSync']> | null = null
  try {
    db = new sqliteMod.DatabaseSync(filePath, { readOnly: true })
    const tableRow = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'steps'`)
      .get()
    if (!tableRow) {
      cursor.files[filePath] = { lastIdx, mtimeMs, updatedAt: clock().toISOString() }
      return { entries: [], scanned: true }
    }

    const colRows = db.prepare(`PRAGMA table_info(steps)`).all()
    const colNames = new Set(colRows.map((c) => String(c.name ?? '')))
    if (!colNames.has('idx')) {
      cursor.files[filePath] = { lastIdx, mtimeMs, updatedAt: clock().toISOString() }
      return { entries: [], scanned: true }
    }

    const payloadCol = colNames.has('step_payload')
      ? 'step_payload'
      : colNames.has('payload')
        ? 'payload'
        : colNames.has('data')
          ? 'data'
          : null

    if (!payloadCol) {
      cursor.files[filePath] = { lastIdx, mtimeMs, updatedAt: clock().toISOString() }
      return { entries: [], scanned: true }
    }

    const selectCols = ['idx', payloadCol]
    if (colNames.has('step_type')) selectCols.push('step_type')
    if (colNames.has('error_details')) selectCols.push('error_details')
    if (colNames.has('exit_code')) selectCols.push('exit_code')
    if (colNames.has('created_at')) selectCols.push('created_at')

    const rows = db
      .prepare(`SELECT ${selectCols.join(', ')} FROM steps WHERE idx > ? ORDER BY idx ASC`)
      .all(lastIdx)

    let maxIdx = lastIdx
    let truncated = false

    for (const row of rows) {
      const idx = Number(row.idx)
      if (!Number.isFinite(idx)) continue

      // Skip AGY USER_INPUT (14) and PLANNER_RESPONSE (15) to avoid prompt false positives and double-counting with execution step (132)
      const stepType = row.step_type !== undefined && row.step_type !== null ? Number(row.step_type) : 0
      if (stepType === 14 || stepType === 15) {
        maxIdx = Math.max(maxIdx, idx)
        continue
      }

      const explicitExit =
        row.exit_code !== undefined && row.exit_code !== null && Number.isFinite(Number(row.exit_code))
          ? Number(row.exit_code)
          : null
      const extracted = extractCommandsFromAgyPayload(row[payloadCol], row.error_details, explicitExit)
      const rowTs = typeof row.created_at === 'string' ? row.created_at : undefined

      let budgetHit = false
      for (const item of extracted) {
        const codes = classifyCommandFriction(item.command, item.exitCode)
        for (const code of codes) {
          if (entries.length >= remainingBudget) {
            budgetHit = true
            break
          }
          entries.push(
            buildLoopLogEntry(
              {
                sourceType: 'agy_sqlite',
                sessionId,
                stepRef: `idx${idx}`,
                command: item.command,
                exitCode: item.exitCode,
                cwd: item.cwd,
                timestamp: rowTs,
              },
              code,
              env,
              clock,
            ),
          )
        }
        if (budgetHit) break
      }

      if (budgetHit) {
        truncated = true
        break
      }
      maxIdx = Math.max(maxIdx, idx)
    }

    cursor.files[filePath] = {
      lastIdx: maxIdx,
      mtimeMs: truncated ? 0 : mtimeMs,
      updatedAt: clock().toISOString(),
    }
    return { entries, scanned: true }
  } catch {
    return { entries: [], scanned: false }
  } finally {
    try {
      db?.close()
    } catch {
      // ignore close errors
    }
  }
}

function scanAgyJsonlFile(
  filePath: string,
  sessionId: string,
  cursor: SessionIngestCursorFile,
  env: TargetEnv,
  clock: () => Date,
  remainingBudget: number,
): { entries: LoopLogEntry[]; scanned: boolean } {
  let mtimeMs = 0
  try {
    mtimeMs = statSync(filePath).mtimeMs
  } catch {
    return { entries: [], scanned: false }
  }

  const prev = cursor.files[filePath]
  if (prev && prev.mtimeMs === mtimeMs && prev.lastLine !== undefined) {
    return { entries: [], scanned: false }
  }

  let rawText = ''
  try {
    rawText = readFileSync(filePath, 'utf8')
  } catch {
    return { entries: [], scanned: false }
  }

  const lines = rawText.split(/\r?\n/)
  // Drop trailing empty line from final newline so line count matches actual entries
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  const startLine = prev?.lastLine ?? 0
  const entries: LoopLogEntry[] = []
  let processedLine = startLine
  let truncated = false

  // Queue of recently seen run_command tool calls so subsequent GENERIC exit-code lines can pair with them
  const pendingCommands: Array<{ command: string; cwd?: string; stepRef: string; timestamp?: string }> = []

  // When resuming incrementally, look back up to 20 lines to recover unpaired run_command tool calls
  if (startLine > 0) {
    const tailScanStart = Math.max(0, startLine - 20)
    for (let i = tailScanStart; i < startLine; i++) {
      const trimmed = lines[i]?.trim() ?? ''
      if (!trimmed) continue
      let obj: Record<string, unknown> | null = null
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>
        }
      } catch {
        continue
      }
      if (!obj) continue
      const lineTs =
        typeof obj.created_at === 'string'
          ? obj.created_at
          : typeof obj.timestamp === 'string'
            ? obj.timestamp
            : undefined
      const stepIndex = obj.step_index !== undefined ? String(obj.step_index) : `L${i + 1}`
      if (Array.isArray(obj.tool_calls)) {
        let tcIdx = 0
        for (const rawTc of obj.tool_calls) {
          if (!rawTc || typeof rawTc !== 'object') continue
          const tc = rawTc as Record<string, unknown>
          const name = String(tc.name ?? '')
          const args = (tc.args ?? tc.arguments ?? tc.input) as Record<string, unknown> | undefined
          if ((name === 'run_command' || name === 'Bash' || name === 'bash') && args && typeof args === 'object') {
            const cmd =
              typeof args.CommandLine === 'string'
                ? args.CommandLine
                : typeof args.command === 'string'
                  ? args.command
                  : ''
            const cwd =
              typeof args.Cwd === 'string'
                ? args.Cwd
                : typeof args.cwd === 'string'
                  ? args.cwd
                  : undefined
            if (cmd.trim()) {
              pendingCommands.push({ command: cmd, cwd, stepRef: `${stepIndex}_${tcIdx++}`, timestamp: lineTs })
              if (pendingCommands.length > 10) pendingCommands.shift()
            }
          }
        }
      }
      if (obj.type === 'GENERIC' && typeof obj.content === 'string') {
        const exitCode = extractExitCodeFromText(obj.content)
        if (exitCode !== null && pendingCommands.length > 0) {
          pendingCommands.shift()
        }
      }
    }
  }

  for (let i = startLine; i < lines.length; i++) {
    const trimmed = lines[i]?.trim() ?? ''
    if (!trimmed) {
      processedLine = i + 1
      continue
    }

    let obj: Record<string, unknown> | null = null
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>
      }
    } catch {
      processedLine = i + 1
      continue
    }

    if (!obj) {
      processedLine = i + 1
      continue
    }

    const lineTs = typeof obj.created_at === 'string'
      ? obj.created_at
      : typeof obj.timestamp === 'string'
        ? obj.timestamp
        : undefined
    const stepIndex = obj.step_index !== undefined ? String(obj.step_index) : `L${i + 1}`

    const emitFor = (command: string, exitCode: number | null, cwd?: string, ref = stepIndex): boolean => {
      const codes = classifyCommandFriction(command, exitCode)
      for (const code of codes) {
        if (entries.length >= remainingBudget) {
          return false
        }
        entries.push(
          buildLoopLogEntry(
            {
              sourceType: 'agy_jsonl',
              sessionId,
              stepRef: ref,
              command,
              exitCode,
              cwd,
              timestamp: lineTs,
            },
            code,
            env,
            clock,
          ),
        )
      }
      return true
    }

    let budgetHit = false

    // Format A: PLANNER_RESPONSE with tool_calls: [{ name: 'run_command', args: { CommandLine, Cwd } }]
    if (Array.isArray(obj.tool_calls)) {
      let tcIdx = 0
      for (const rawTc of obj.tool_calls) {
        if (!rawTc || typeof rawTc !== 'object') continue
        const tc = rawTc as Record<string, unknown>
        const name = String(tc.name ?? '')
        const args = (tc.args ?? tc.arguments ?? tc.input) as Record<string, unknown> | undefined
        if ((name === 'run_command' || name === 'Bash' || name === 'bash') && args && typeof args === 'object') {
          const cmd =
            typeof args.CommandLine === 'string'
              ? args.CommandLine
              : typeof args.command === 'string'
                ? args.command
                : ''
          const cwd =
            typeof args.Cwd === 'string'
              ? args.Cwd
              : typeof args.cwd === 'string'
                ? args.cwd
                : undefined
          if (cmd.trim()) {
            const ref = `${stepIndex}_${tcIdx++}`
            if (!emitFor(cmd, null, cwd, ref)) {
              budgetHit = true
              break
            }
            pendingCommands.push({ command: cmd, cwd, stepRef: ref, timestamp: lineTs })
            if (pendingCommands.length > 10) pendingCommands.shift()
          }
        }
      }
    }

    // Format B: GENERIC tool result containing "Command exited with code N."
    if (!budgetHit && obj.type === 'GENERIC' && typeof obj.content === 'string') {
      const exitCode = extractExitCodeFromText(obj.content)
      if (exitCode !== null && pendingCommands.length > 0) {
        const matched = pendingCommands.shift()!
        if (exitCode !== 0) {
          // Only emit COMMAND_FAILURE_PATTERN if the command itself wasn't already a workaround
          const codes = classifyCommandFriction(matched.command, exitCode)
          if (codes.includes(FRICTION_CODES.COMMAND_FAILURE_PATTERN)) {
            if (entries.length >= remainingBudget) {
              budgetHit = true
            } else {
              entries.push(
                buildLoopLogEntry(
                  {
                    sourceType: 'agy_jsonl',
                    sessionId,
                    stepRef: stepIndex,
                    command: matched.command,
                    exitCode,
                    cwd: matched.cwd,
                    timestamp: lineTs ?? matched.timestamp,
                  },
                  FRICTION_CODES.COMMAND_FAILURE_PATTERN,
                  env,
                  clock,
                ),
              )
            }
          }
        }
      }
    }

    // Format C: Direct/flat command record ({ command | CommandLine, exit_code | exitCode, cwd })
    if (!budgetHit && !Array.isArray(obj.tool_calls)) {
      const argsObj = (obj.args ?? obj.arguments ?? obj.input) as Record<string, unknown> | undefined
      const directCmd =
        typeof obj.CommandLine === 'string'
          ? obj.CommandLine
          : typeof obj.command === 'string'
            ? obj.command
            : argsObj && typeof argsObj.CommandLine === 'string'
              ? argsObj.CommandLine
              : argsObj && typeof argsObj.command === 'string'
                ? argsObj.command
                : ''
      if (directCmd.trim()) {
        const rawExit = obj.exit_code ?? obj.exitCode
        const exitCode =
          typeof rawExit === 'number' && Number.isFinite(rawExit)
            ? rawExit
            : typeof obj.output === 'string'
              ? extractExitCodeFromText(obj.output)
              : typeof obj.content === 'string'
                ? extractExitCodeFromText(obj.content)
                : null
        const cwd =
          typeof obj.cwd === 'string'
            ? obj.cwd
            : typeof obj.Cwd === 'string'
              ? obj.Cwd
              : undefined
        if (!emitFor(directCmd, exitCode, cwd, stepIndex)) {
          budgetHit = true
        }
      }
    }

    if (budgetHit) {
      truncated = true
      break
    }
    processedLine = i + 1
  }

  cursor.files[filePath] = {
    lastLine: processedLine,
    mtimeMs: truncated ? 0 : mtimeMs,
    updatedAt: clock().toISOString(),
  }
  return { entries, scanned: true }
}

function scanClaudeJsonlFile(
  filePath: string,
  projectDirName: string,
  cursor: SessionIngestCursorFile,
  env: TargetEnv,
  clock: () => Date,
  remainingBudget: number,
): { entries: LoopLogEntry[]; scanned: boolean } {
  let mtimeMs = 0
  try {
    mtimeMs = statSync(filePath).mtimeMs
  } catch {
    return { entries: [], scanned: false }
  }

  const prev = cursor.files[filePath]
  if (prev && prev.mtimeMs === mtimeMs && prev.lastLine !== undefined) {
    return { entries: [], scanned: false }
  }

  let rawText = ''
  try {
    rawText = readFileSync(filePath, 'utf8')
  } catch {
    return { entries: [], scanned: false }
  }

  const lines = rawText.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  const startLine = prev?.lastLine ?? 0
  const sessionId = basename(filePath, '.jsonl')
  const entries: LoopLogEntry[] = []
  let processedLine = startLine
  let truncated = false

  const pendingBashCalls = new Map<
    string,
    { command: string; cwd?: string; timestamp?: string; stepRef: string }
  >()

  // When resuming incrementally, look back up to 20 lines to recover unpaired Bash tool_use calls
  if (startLine > 0) {
    const tailScanStart = Math.max(0, startLine - 20)
    for (let i = tailScanStart; i < startLine; i++) {
      const trimmed = lines[i]?.trim() ?? ''
      if (!trimmed) continue
      let obj: Record<string, unknown> | null = null
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>
        }
      } catch {
        continue
      }
      if (!obj) continue
      const lineTs =
        typeof obj.timestamp === 'string'
          ? obj.timestamp
          : typeof obj.created_at === 'string'
            ? obj.created_at
            : undefined
      const cwd = typeof obj.cwd === 'string' ? obj.cwd : undefined
      const msg = obj.message as Record<string, unknown> | undefined
      const contentBlocks = Array.isArray(msg?.content)
        ? (msg.content as Array<Record<string, unknown>>)
        : []
      for (let bIdx = 0; bIdx < contentBlocks.length; bIdx++) {
        const block = contentBlocks[bIdx]
        if (!block || typeof block !== 'object') continue
        if (block.type === 'tool_use') {
          const name = String(block.name ?? '')
          const input = block.input as Record<string, unknown> | undefined
          if ((name === 'Bash' || name === 'run_command' || name === 'bash') && input && typeof input === 'object') {
            const cmd =
              typeof input.command === 'string'
                ? input.command
                : typeof input.CommandLine === 'string'
                  ? input.CommandLine
                  : ''
            const toolUseId = typeof block.id === 'string' ? block.id : ''
            if (cmd.trim() && toolUseId) {
              pendingBashCalls.set(toolUseId, {
                command: cmd,
                cwd,
                timestamp: lineTs,
                stepRef: `L${i + 1}_${bIdx}`,
              })
            }
          }
        } else if (block.type === 'tool_result') {
          const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
          if (toolUseId) {
            pendingBashCalls.delete(toolUseId)
          }
        }
      }
    }
  }

  for (let i = startLine; i < lines.length; i++) {
    const trimmed = lines[i]?.trim() ?? ''
    if (!trimmed) {
      processedLine = i + 1
      continue
    }

    let obj: Record<string, unknown> | null = null
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>
      }
    } catch {
      processedLine = i + 1
      continue
    }
    if (!obj) {
      processedLine = i + 1
      continue
    }

    const lineTs = typeof obj.timestamp === 'string'
      ? obj.timestamp
      : typeof obj.created_at === 'string'
        ? obj.created_at
        : undefined
    const cwd = typeof obj.cwd === 'string' ? obj.cwd : undefined
    const effectiveSessionId =
      typeof obj.sessionId === 'string' && obj.sessionId.trim() ? obj.sessionId.trim() : sessionId

    const msg = obj.message as Record<string, unknown> | undefined
    const contentBlocks = Array.isArray(msg?.content)
      ? (msg.content as Array<Record<string, unknown>>)
      : []

    let budgetHit = false

    for (let bIdx = 0; bIdx < contentBlocks.length; bIdx++) {
      const block = contentBlocks[bIdx]
      if (!block || typeof block !== 'object') continue

      if (block.type === 'tool_use') {
        const name = String(block.name ?? '')
        const input = block.input as Record<string, unknown> | undefined
        if ((name === 'Bash' || name === 'run_command' || name === 'bash') && input && typeof input === 'object') {
          const cmd =
            typeof input.command === 'string'
              ? input.command
              : typeof input.CommandLine === 'string'
                ? input.CommandLine
                : ''
          if (cmd.trim()) {
            const stepRef = `L${i + 1}_${bIdx}`
            const toolUseId = typeof block.id === 'string' ? block.id : ''
            if (toolUseId) {
              pendingBashCalls.set(toolUseId, { command: cmd, cwd, timestamp: lineTs, stepRef })
            }
            const codes = classifyCommandFriction(cmd, null)
            for (const code of codes) {
              if (entries.length >= remainingBudget) {
                budgetHit = true
                break
              }
              entries.push(
                buildLoopLogEntry(
                  {
                    sourceType: 'claude_jsonl',
                    sessionId: effectiveSessionId,
                    stepRef,
                    command: cmd,
                    exitCode: null,
                    cwd,
                    projectHint: projectDirName,
                    timestamp: lineTs,
                  },
                  code,
                  env,
                  clock,
                ),
              )
            }
            if (budgetHit) break
          }
        }
      } else if (block.type === 'tool_result') {
        const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
        const pending = toolUseId ? pendingBashCalls.get(toolUseId) : undefined
        if (pending) {
          pendingBashCalls.delete(toolUseId)
          const rawResultText =
            typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content
                    .map((c) => (c && typeof c === 'object' ? String((c as Record<string, unknown>).text ?? '') : ''))
                    .join('\n')
                : ''
          const extractedExit = extractExitCodeFromText(rawResultText)
          const isErr = block.is_error === true || (extractedExit !== null && extractedExit !== 0)
          if (isErr) {
            const effectiveExit = extractedExit !== null && extractedExit !== 0 ? extractedExit : 1
            const codes = classifyCommandFriction(pending.command, effectiveExit)
            if (codes.includes(FRICTION_CODES.COMMAND_FAILURE_PATTERN)) {
              if (entries.length >= remainingBudget) {
                budgetHit = true
                break
              }
              entries.push(
                buildLoopLogEntry(
                  {
                    sourceType: 'claude_jsonl',
                    sessionId: effectiveSessionId,
                    stepRef: `L${i + 1}_${bIdx}`,
                    command: pending.command,
                    exitCode: effectiveExit,
                    cwd: cwd ?? pending.cwd,
                    projectHint: projectDirName,
                    timestamp: lineTs ?? pending.timestamp,
                  },
                  FRICTION_CODES.COMMAND_FAILURE_PATTERN,
                  env,
                  clock,
                ),
              )
            }
          }
        }
      }
    }

    // Fallback for simplified flat JSONL fixtures ({ command | CommandLine, exit_code | exitCode, cwd })
    if (!budgetHit && contentBlocks.length === 0) {
      const directCmd =
        typeof obj.command === 'string'
          ? obj.command
          : typeof obj.CommandLine === 'string'
            ? obj.CommandLine
            : ''
      if (directCmd.trim()) {
        const rawExit = obj.exit_code ?? obj.exitCode
        const exitCode =
          typeof rawExit === 'number' && Number.isFinite(rawExit) ? rawExit : null
        const codes = classifyCommandFriction(directCmd, exitCode)
        for (const code of codes) {
          if (entries.length >= remainingBudget) {
            budgetHit = true
            break
          }
          entries.push(
            buildLoopLogEntry(
              {
                sourceType: 'claude_jsonl',
                sessionId: effectiveSessionId,
                stepRef: `L${i + 1}`,
                command: directCmd,
                exitCode,
                cwd,
                projectHint: projectDirName,
                timestamp: lineTs,
              },
              code,
              env,
              clock,
            ),
          )
        }
      }
    }

    if (budgetHit) {
      truncated = true
      break
    }
    processedLine = i + 1
  }

  cursor.files[filePath] = {
    lastLine: processedLine,
    mtimeMs: truncated ? 0 : mtimeMs,
    updatedAt: clock().toISOString(),
  }
  return { entries, scanned: true }
}

const CODEX_CUSTOM_SHELL_TOOLS = new Set(['exec', 'shell', 'exec_command'])
const CODEX_FUNCTION_SHELL_TOOLS = new Set(['shell', 'shell_command', 'exec_command', 'local_shell'])
const CODEX_JS_WRAPPER_RE =
  /\btools\.exec_command\s*\(|\beval\s*\(\s*load\s*\(|\b(?:store|load)\s*\(\s*['"`]|\bawait\s+Promise\.all\s*\(|\btext\s*\(\s*await\b/

/**
 * Reads a JavaScript single-quoted, double-quoted, or template string literal starting at `start`.
 * For template literals, `${...}` interpolations are replaced with `$VAR` so extracted shell text stays valid.
 */
function readJsStringLiteral(src: string, start: number): { value: string; end: number } | null {
  const quote = src[start]
  if (quote !== "'" && quote !== '"' && quote !== '`') return null
  let i = start + 1
  const len = src.length
  let out = ''

  while (i < len) {
    const ch = src[i]!
    if (ch === '\\' && i + 1 < len) {
      const next = src[i + 1]!
      if (next === 'n') out += '\n'
      else if (next === 'r') out += '\r'
      else if (next === 't') out += '\t'
      else if (next === '\\' || next === "'" || next === '"' || next === '`' || next === '$') {
        out += next
      } else {
        out += next
      }
      i += 2
      continue
    }

    if (quote === '`' && ch === '$' && src[i + 1] === '{') {
      i += 2
      let braceDepth = 1
      while (i < len && braceDepth > 0) {
        const c = src[i]!
        if (c === "'" || c === '"' || c === '`') {
          const nested = readJsStringLiteral(src, i)
          if (nested) {
            i = nested.end
            continue
          }
        } else if (c === '{') {
          braceDepth++
        } else if (c === '}') {
          braceDepth--
        }
        i++
      }
      out += '$VAR'
      continue
    }

    if (ch === quote) {
      return { value: out, end: i + 1 }
    }

    out += ch
    i++
  }

  return null
}

function skipJsWhitespaceAndComments(src: string, start: number): number {
  let i = start
  const len = src.length
  while (i < len) {
    const ch = src[i]!
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < len && src[i] !== '\n') i++
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2
      while (i + 1 < len && !(src[i] === '*' && src[i + 1] === '/')) i++
      i = Math.min(len, i + 2)
      continue
    }
    break
  }
  return i
}

function extractCommandsFromCodexJsWrapper(src: string): Array<{ command: string; cwd?: string }> {
  const results: Array<{ command: string; cwd?: string }> = []
  const len = src.length
  let i = 0

  while (i < len) {
    const ch = src[i]!
    if (ch === "'" || ch === '"' || ch === '`') {
      const lit = readJsStringLiteral(src, i)
      i = lit ? lit.end : i + 1
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < len && src[i] !== '\n') i++
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2
      while (i + 1 < len && !(src[i] === '*' && src[i + 1] === '/')) i++
      i = Math.min(len, i + 2)
      continue
    }

    // Pattern A: tools.exec_command({ cmd: "...", workdir: "..." })
    if (src.startsWith('exec_command', i)) {
      const prevCh = i > 0 ? src[i - 1]! : ''
      if (!/[A-Za-z0-9_$]/.test(prevCh)) {
        let j = skipJsWhitespaceAndComments(src, i + 'exec_command'.length)
        if (src[j] === '(') {
          j = skipJsWhitespaceAndComments(src, j + 1)
          if (src[j] === '{') {
            j++
            let braceDepth = 1
            let cmdVal: string | undefined
            let cwdVal: string | undefined
            while (j < len && braceDepth > 0) {
              j = skipJsWhitespaceAndComments(src, j)
              if (j >= len) break
              const c = src[j]!
              if (c === '}') {
                braceDepth--
                j++
                break
              }
              if (c === '{') {
                braceDepth++
                j++
                continue
              }
              if (c === "'" || c === '"' || c === '`') {
                const lit = readJsStringLiteral(src, j)
                j = lit ? lit.end : j + 1
                continue
              }
              if (braceDepth === 1) {
                const keyMatch = /^(?:"(cmd|command|workdir|cwd)"|'(cmd|command|workdir|cwd)'|\b(cmd|command|workdir|cwd)\b)\s*:/.exec(
                  src.slice(j),
                )
                if (keyMatch) {
                  const key = keyMatch[1] ?? keyMatch[2] ?? keyMatch[3] ?? ''
                  j = skipJsWhitespaceAndComments(src, j + keyMatch[0].length)
                  const lit = readJsStringLiteral(src, j)
                  if (lit) {
                    if (key === 'cmd' || key === 'command') cmdVal = lit.value
                    else if (key === 'workdir' || key === 'cwd') cwdVal = lit.value
                    j = lit.end
                    continue
                  }
                }
              }
              j++
            }
            if (cmdVal && cmdVal.trim()) {
              results.push({ command: cmdVal, cwd: cwdVal })
            }
            i = j
            continue
          }
        }
      }
    }

    // Pattern B: eval(load(...))(`shell cmd`) or eval(load(...))([`cmd1`, `cmd2`])
    if (src.startsWith('eval', i)) {
      const prevCh = i > 0 ? src[i - 1]! : ''
      if (!/[A-Za-z0-9_$]/.test(prevCh)) {
        const evalLoadMatch = /^eval\s*\(\s*load\s*\(\s*(?:'[^']*'|"[^"]*"|`[^`]*`)\s*\)\s*\)\s*\(/.exec(
          src.slice(i),
        )
        if (evalLoadMatch) {
          let j = skipJsWhitespaceAndComments(src, i + evalLoadMatch[0].length)
          if (src[j] === "'" || src[j] === '"' || src[j] === '`') {
            const lit = readJsStringLiteral(src, j)
            if (lit && lit.value.trim()) {
              results.push({ command: lit.value })
              i = lit.end
              continue
            }
          } else if (src[j] === '[') {
            j++
            let bracketDepth = 1
            while (j < len && bracketDepth > 0) {
              j = skipJsWhitespaceAndComments(src, j)
              if (j >= len) break
              const c = src[j]!
              if (c === ']') {
                bracketDepth--
                j++
                break
              }
              if (c === '[') {
                bracketDepth++
                j++
                continue
              }
              if (c === "'" || c === '"' || c === '`') {
                const lit = readJsStringLiteral(src, j)
                if (lit) {
                  if (bracketDepth === 1 && lit.value.trim()) {
                    results.push({ command: lit.value })
                  }
                  j = lit.end
                  continue
                }
              }
              j++
            }
            i = j
            continue
          }
        }
      }
    }

    i++
  }

  return results
}

function normalizeShellCommandArray(parts: unknown[]): string {
  const strs = parts.filter((x): x is string => typeof x === 'string')
  if (strs.length === 0) return ''
  if (
    strs.length >= 3 &&
    /^(?:\/[\w./-]*\/)?(?:ba|z|da|a)?sh$/i.test(strs[0]!) &&
    /^-[a-z]*c$/i.test(strs[1]!)
  ) {
    return strs.slice(2).join(' ')
  }
  return strs.join(' ')
}

function extractCodexShellCommands(
  toolName: string,
  rawInput: unknown,
): Array<{ command: string; cwd?: string }> {
  let obj: Record<string, unknown> | null = null
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    obj = rawInput as Record<string, unknown>
  } else if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>
        }
      } catch {
        // Treat as plain shell command or JS wrapper below
      }
    }
    if (!obj) {
      if (toolName === 'exec' && CODEX_JS_WRAPPER_RE.test(trimmed)) {
        return extractCommandsFromCodexJsWrapper(trimmed)
      }
      return [{ command: trimmed }]
    }
  } else {
    return []
  }

  const cwd =
    typeof obj.workdir === 'string'
      ? obj.workdir
      : typeof obj.cwd === 'string'
        ? obj.cwd
        : typeof obj.Cwd === 'string'
          ? obj.Cwd
          : undefined

  const rawCmd = obj.command ?? obj.cmd ?? obj.CommandLine ?? obj.script
  if (typeof rawCmd === 'string' && rawCmd.trim()) {
    return [{ command: rawCmd, cwd }]
  }
  if (Array.isArray(rawCmd)) {
    const normalized = normalizeShellCommandArray(rawCmd)
    if (normalized.trim()) {
      return [{ command: normalized, cwd }]
    }
  }
  return []
}

function extractCodexOutputExitCode(output: unknown): number | null {
  if (typeof output === 'number' && Number.isFinite(output)) {
    return output
  }
  const blocks: string[] = []
  if (typeof output === 'string') {
    blocks.push(output)
  } else if (Array.isArray(output)) {
    for (const item of output) {
      if (typeof item === 'string') {
        blocks.push(item)
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        if (typeof rec.text === 'string') {
          blocks.push(rec.text)
        } else if (typeof rec.output === 'string') {
          blocks.push(rec.output)
        }
      }
    }
  } else if (output && typeof output === 'object') {
    const rec = output as Record<string, unknown>
    const direct = rec.exit_code ?? rec.exitCode
    if (typeof direct === 'number' && Number.isFinite(direct)) return direct
    if (rec.metadata && typeof rec.metadata === 'object') {
      const metaExit = (rec.metadata as Record<string, unknown>).exit_code
      if (typeof metaExit === 'number' && Number.isFinite(metaExit)) return metaExit
    }
    if (typeof rec.output === 'string') blocks.push(rec.output)
  }

  for (let i = blocks.length - 1; i >= 0; i--) {
    const trimmed = blocks[i]!.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>
          const direct = rec.exit_code ?? rec.exitCode
          if (typeof direct === 'number' && Number.isFinite(direct)) return direct
          if (rec.metadata && typeof rec.metadata === 'object') {
            const metaExit = (rec.metadata as Record<string, unknown>).exit_code
            if (typeof metaExit === 'number' && Number.isFinite(metaExit)) return metaExit
          }
        } else if (
          Array.isArray(parsed) &&
          parsed.length >= 2 &&
          typeof parsed[0] === 'number' &&
          Number.isInteger(parsed[0]) &&
          parsed[0] >= 0 &&
          parsed[0] <= 255 &&
          typeof parsed[1] === 'string'
        ) {
          return parsed[0]
        }
      } catch {
        // Fall through to text regex
      }
    }
  }

  const joined = blocks.join('\n')
  if (!joined.trim()) return null
  return extractExitCodeFromText(joined)
}

function collectJsonlFilesRecursive(dir: string, depth = 0, out: string[] = []): string[] {
  if (depth > 8) return out
  let names: string[] = []
  try {
    names = readdirSync(dir).sort()
  } catch {
    return out
  }
  for (const name of names) {
    const fullPath = join(dir, name)
    let st
    try {
      st = statSync(fullPath)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      collectJsonlFilesRecursive(fullPath, depth + 1, out)
    } else if (st.isFile() && name.endsWith('.jsonl')) {
      out.push(fullPath)
    }
  }
  return out
}

function deriveCodexFallbackSessionId(filePath: string): string {
  const base = basename(filePath, '.jsonl')
  const stripped = base.replace(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/, '')
  return stripped || base
}

function scanCodexJsonlFile(
  filePath: string,
  cursor: SessionIngestCursorFile,
  env: TargetEnv,
  clock: () => Date,
  remainingBudget: number,
): { entries: LoopLogEntry[]; scanned: boolean } {
  let mtimeMs = 0
  try {
    mtimeMs = statSync(filePath).mtimeMs
  } catch {
    return { entries: [], scanned: false }
  }

  const prev = cursor.files[filePath]
  if (prev && prev.mtimeMs === mtimeMs && prev.lastLine !== undefined) {
    return { entries: [], scanned: false }
  }

  let rawText = ''
  try {
    rawText = readFileSync(filePath, 'utf8')
  } catch {
    return { entries: [], scanned: false }
  }

  const lines = rawText.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  const startLine = prev?.lastLine ?? 0
  let effectiveSessionId = deriveCodexFallbackSessionId(filePath)
  let sessionCwd: string | undefined

  const pendingCalls = new Map<
    string,
    { commands: Array<{ command: string; cwd?: string }>; timestamp?: string; stepRef: string }
  >()

  // When resuming incrementally, recover session_meta/cwd and any recent unpaired calls right before startLine
  if (startLine > 0) {
    const metaScanEnd = Math.min(startLine, 20)
    for (let i = 0; i < metaScanEnd; i++) {
      const trimmed = lines[i]?.trim() ?? ''
      if (!trimmed) continue
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>
        if (obj.type === 'session_meta' && obj.payload && typeof obj.payload === 'object') {
          const p = obj.payload as Record<string, unknown>
          const sid =
            typeof p.session_id === 'string' && p.session_id.trim()
              ? p.session_id.trim()
              : typeof p.id === 'string' && p.id.trim()
                ? p.id.trim()
                : ''
          if (sid) effectiveSessionId = sid
          if (typeof p.cwd === 'string' && p.cwd.trim()) sessionCwd = p.cwd.trim()
        }
      } catch {
        // ignore malformed header line
      }
    }

    const tailScanStart = Math.max(0, startLine - 20)
    for (let i = tailScanStart; i < startLine; i++) {
      const trimmed = lines[i]?.trim() ?? ''
      if (!trimmed) continue
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>
        if (obj.type === 'turn_context' && obj.payload && typeof obj.payload === 'object') {
          const p = obj.payload as Record<string, unknown>
          if (typeof p.cwd === 'string' && p.cwd.trim()) sessionCwd = p.cwd.trim()
          continue
        }
        if (obj.type !== 'response_item' || !obj.payload || typeof obj.payload !== 'object') continue
        const p = obj.payload as Record<string, unknown>
        const pType = String(p.type ?? '')
        const callId = typeof p.call_id === 'string' ? p.call_id : ''
        if (!callId) continue
        if (pType === 'custom_tool_call' && CODEX_CUSTOM_SHELL_TOOLS.has(String(p.name ?? ''))) {
          const cmds = extractCodexShellCommands(String(p.name ?? ''), p.input)
          if (cmds.length > 0) {
            pendingCalls.set(callId, {
              commands: cmds,
              timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : undefined,
              stepRef: `L${i + 1}`,
            })
          }
        } else if (pType === 'function_call' && CODEX_FUNCTION_SHELL_TOOLS.has(String(p.name ?? ''))) {
          const cmds = extractCodexShellCommands(String(p.name ?? ''), p.arguments)
          if (cmds.length > 0) {
            pendingCalls.set(callId, {
              commands: cmds,
              timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : undefined,
              stepRef: `L${i + 1}`,
            })
          }
        } else if (pType === 'custom_tool_call_output' || pType === 'function_call_output') {
          pendingCalls.delete(callId)
        }
      } catch {
        // ignore malformed tail line
      }
    }
  }

  const entries: LoopLogEntry[] = []
  let processedLine = startLine
  let truncated = false

  for (let i = startLine; i < lines.length; i++) {
    const trimmed = lines[i]?.trim() ?? ''
    if (!trimmed) {
      processedLine = i + 1
      continue
    }

    let obj: Record<string, unknown> | null = null
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>
      }
    } catch {
      processedLine = i + 1
      continue
    }
    if (!obj) {
      processedLine = i + 1
      continue
    }

    const lineType = String(obj.type ?? '')
    const payload =
      obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)
        ? (obj.payload as Record<string, unknown>)
        : null
    const lineTs =
      typeof obj.timestamp === 'string'
        ? obj.timestamp
        : typeof obj.created_at === 'string'
          ? obj.created_at
          : undefined

    if (lineType === 'session_meta' && payload) {
      const sid =
        typeof payload.session_id === 'string' && payload.session_id.trim()
          ? payload.session_id.trim()
          : typeof payload.id === 'string' && payload.id.trim()
            ? payload.id.trim()
            : ''
      if (sid) effectiveSessionId = sid
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
        sessionCwd = payload.cwd.trim()
      }
      processedLine = i + 1
      continue
    }

    if (lineType === 'turn_context' && payload) {
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
        sessionCwd = payload.cwd.trim()
      }
      processedLine = i + 1
      continue
    }

    let budgetHit = false

    if (lineType === 'response_item' && payload) {
      const pType = String(payload.type ?? '')
      const pName = String(payload.name ?? '')
      const callId = typeof payload.call_id === 'string' ? payload.call_id : ''

      const isCustomShellCall = pType === 'custom_tool_call' && CODEX_CUSTOM_SHELL_TOOLS.has(pName)
      const isFunctionShellCall = pType === 'function_call' && CODEX_FUNCTION_SHELL_TOOLS.has(pName)

      if (isCustomShellCall || isFunctionShellCall) {
        const rawInput = isCustomShellCall ? payload.input : payload.arguments
        const extracted = extractCodexShellCommands(pName, rawInput)
        if (extracted.length > 0) {
          if (callId) {
            pendingCalls.set(callId, {
              commands: extracted,
              timestamp: lineTs,
              stepRef: `L${i + 1}`,
            })
            if (pendingCalls.size > 200) {
              const firstKey = pendingCalls.keys().next().value
              if (firstKey !== undefined) pendingCalls.delete(firstKey)
            }
          }

          for (let cIdx = 0; cIdx < extracted.length; cIdx++) {
            const item = extracted[cIdx]!
            const codes = classifyCommandFriction(item.command, null)
            for (const code of codes) {
              if (entries.length >= remainingBudget) {
                budgetHit = true
                break
              }
              entries.push(
                buildLoopLogEntry(
                  {
                    sourceType: 'codex_jsonl',
                    sessionId: effectiveSessionId,
                    stepRef: `L${i + 1}_${cIdx}`,
                    command: item.command,
                    exitCode: null,
                    cwd: item.cwd ?? sessionCwd,
                    timestamp: lineTs,
                  },
                  code,
                  env,
                  clock,
                ),
              )
            }
            if (budgetHit) break
          }
        }
      } else if (pType === 'custom_tool_call_output' || pType === 'function_call_output') {
        const pending = callId ? pendingCalls.get(callId) : undefined
        if (pending) {
          pendingCalls.delete(callId)
          const exitCode = extractCodexOutputExitCode(payload.output)
          if (exitCode !== null && exitCode !== 0) {
            for (let cIdx = 0; cIdx < pending.commands.length; cIdx++) {
              const item = pending.commands[cIdx]!
              const codes = classifyCommandFriction(item.command, exitCode)
              if (codes.includes(FRICTION_CODES.COMMAND_FAILURE_PATTERN)) {
                if (entries.length >= remainingBudget) {
                  budgetHit = true
                  break
                }
                entries.push(
                  buildLoopLogEntry(
                    {
                      sourceType: 'codex_jsonl',
                      sessionId: effectiveSessionId,
                      stepRef: `L${i + 1}_out_${cIdx}`,
                      command: item.command,
                      exitCode,
                      cwd: item.cwd ?? sessionCwd,
                      timestamp: lineTs ?? pending.timestamp,
                    },
                    FRICTION_CODES.COMMAND_FAILURE_PATTERN,
                    env,
                    clock,
                  ),
                )
              }
            }
          }
        }
      }
    }

    if (budgetHit) {
      truncated = true
      break
    }
    processedLine = i + 1
  }

  cursor.files[filePath] = {
    lastLine: processedLine,
    mtimeMs: truncated ? 0 : mtimeMs,
    updatedAt: clock().toISOString(),
  }
  return { entries, scanned: true }
}

const PKG_RUNNER_STRIP_RE =
  /^(?:(?:npx\s+(?:(?:--no-install|--yes|-y)\s+)*|pnpm\s+(?:exec|dlx)\s+|yarn\s+(?:exec|dlx)\s+|bunx\s+|bun\s+x\s+)?(?:(?:\.\.?\/|\/\S*\/)?node_modules\/\.bin\/)?)/i

function extractLogSource(entry: Partial<LoopLogEntry> & Record<string, unknown>): string {
  if (Array.isArray(entry.artifact_refs)) {
    for (const ref of entry.artifact_refs) {
      if (typeof ref === 'string' && ref.startsWith('source:')) {
        const val = ref.slice('source:'.length).trim()
        if (val) return val
      }
    }
  }
  if (typeof entry.model_profile_id === 'string' && entry.model_profile_id.trim()) {
    return entry.model_profile_id.trim()
  }
  if (typeof entry.agent_id === 'string' && entry.agent_id.trim()) {
    return entry.agent_id.trim()
  }
  return 'unknown'
}

function normalizeCommandPattern(rawCommand: string): string {
  const sanitized = sanitizeCommandSignal(rawCommand, MAX_COMMAND_LEN)
  const noExit = sanitized.replace(/^\[exit=-?\d+\]\s*/i, '').trim()
  if (!noExit) return '(empty)'

  const statements = splitShellStatements(noExit)
  const stripped = statements.map(stripShellCommandPrefix).filter(Boolean)
  const targetStmt =
    stripped.find(
      (s) =>
        WRANGLER_INVOCATION_RE.test(s) ||
        PLAYWRIGHT_CLI_RE.test(s) ||
        AISAAS_LOOP_EXEC_RE.test(s) ||
        SCRIPT_RUNNER_EXEC_RE.test(s) ||
        MONITORED_COMMAND_EXEC_RE.test(s),
    ) ??
    stripped[0] ??
    noExit

  const normalized = targetStmt.replace(PKG_RUNNER_STRIP_RE, '').trim()
  const rawTokens = normalized.split(/\s+/).filter(Boolean)
  const sigTokens: string[] = []
  for (const tok of rawTokens) {
    if (sigTokens.length >= 3) break
    if (sigTokens.length > 0 && (tok.startsWith('-') || tok.includes('=') || tok.startsWith('~') || tok.startsWith('/'))) {
      break
    }
    if (!/^[a-zA-Z0-9._:/@-]+$/.test(tok)) {
      if (sigTokens.length === 0) sigTokens.push(tok.slice(0, 24))
      break
    }
    sigTokens.push(tok)
  }
  return sigTokens.join(' ') || '(unknown)'
}

function sortRecordDescending(counts: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    out[k] = v
  }
  return out
}

const FRICTION_CODE_SET = new Set<string>(Object.values(FRICTION_CODES))

/**
 * Classifies whether a LoopLog entry represents a 4-Harness session friction / workaround signal
 * (`friction`) versus a deterministic CLI / workflow LoopLog (`cli`).
 */
export function isFrictionLoopLogEntry(
  entry: Partial<LoopLogEntry> & Record<string, unknown>,
  loadedFromFrictionFile = false,
): boolean {
  if (!entry || typeof entry !== 'object') return false
  if (entry.workflow_id === 'session:friction_ingestor') return true
  if (entry.agent_id === 'session-friction-ingestor') return true
  if (typeof entry.log_id === 'string' && entry.log_id.startsWith('llog-sf-')) return true
  const rawFailureCode = typeof entry.failure_code === 'string' ? entry.failure_code.trim() : ''
  if (rawFailureCode && FRICTION_CODE_SET.has(rawFailureCode)) return true
  if (loadedFromFrictionFile) {
    // `~/.config/aisaas/patrol-daemon/loop-logs.jsonl` can contain both daemon workflow logs
    // (e.g. workflow_id='wf-app-walkthrough-triage') and session friction entries.
    // Only treat an entry from the friction file as friction when it doesn't declare a non-friction workflow/agent.
    const hasNonFrictionWorkflow =
      typeof entry.workflow_id === 'string' &&
      entry.workflow_id.trim() !== '' &&
      entry.workflow_id !== 'session:friction_ingestor'
    const hasNonFrictionAgent =
      typeof entry.agent_id === 'string' &&
      entry.agent_id.trim() !== '' &&
      entry.agent_id !== 'session-friction-ingestor'
    if (!hasNonFrictionWorkflow && !hasNonFrictionAgent) {
      return true
    }
  }
  return false
}

/**
 * Merges CLI and Session Friction LoopLog records, tags each internally by origin (`cli` vs `friction`),
 * and deduplicates by `log_id` (preserving first-seen order while upgrading origin to `friction` if
 * either duplicate copy is identified as friction).
 */
export function mergeAndDedupeLoopLogs(input: {
  cliEntries?: ReadonlyArray<Partial<LoopLogEntry> & Record<string, unknown>>
  frictionEntries?: ReadonlyArray<Partial<LoopLogEntry> & Record<string, unknown>>
  sourceFilter?: LoopLogSourceFilter
}): {
  entries: Array<Partial<LoopLogEntry> & Record<string, unknown>>
  tagged: TaggedLoopLogEntry[]
  originMap: WeakMap<object, LoopLogOrigin>
} {
  const sourceFilter: LoopLogSourceFilter = input.sourceFilter ?? 'all'
  const merged: TaggedLoopLogEntry[] = []
  const byLogId = new Map<string, TaggedLoopLogEntry>()

  const pushEntry = (
    raw: Partial<LoopLogEntry> & Record<string, unknown>,
    fromFrictionFile: boolean,
  ) => {
    if (!raw || typeof raw !== 'object') return
    const origin: LoopLogOrigin = isFrictionLoopLogEntry(raw, fromFrictionFile) ? 'friction' : 'cli'
    const logId = typeof raw.log_id === 'string' && raw.log_id.trim() ? raw.log_id.trim() : ''
    if (logId) {
      const existing = byLogId.get(logId)
      if (existing) {
        if (existing.origin !== 'friction' && origin === 'friction') {
          existing.origin = 'friction'
          existing.entry = raw
        }
        return
      }
      const taggedItem: TaggedLoopLogEntry = { entry: raw, origin }
      byLogId.set(logId, taggedItem)
      merged.push(taggedItem)
      return
    }
    merged.push({ entry: raw, origin })
  }

  for (const entry of input.cliEntries ?? []) {
    pushEntry(entry, false)
  }
  for (const entry of input.frictionEntries ?? []) {
    pushEntry(entry, true)
  }

  const filtered =
    sourceFilter === 'all' ? merged : merged.filter((item) => item.origin === sourceFilter)

  const originMap = new WeakMap<object, LoopLogOrigin>()
  const entries: Array<Partial<LoopLogEntry> & Record<string, unknown>> = []
  for (const item of filtered) {
    originMap.set(item.entry, item.origin)
    entries.push(item.entry)
  }
  return { entries, tagged: filtered, originMap }
}

function extractFrictionKind(entry: Partial<LoopLogEntry> & Record<string, unknown>): string {
  const rawCode = typeof entry.failure_code === 'string' ? entry.failure_code.trim() : ''
  if (rawCode && rawCode.toUpperCase() !== 'NONE') {
    return rawCode
  }
  if (Array.isArray(entry.artifact_refs)) {
    for (const ref of entry.artifact_refs) {
      if (typeof ref === 'string' && ref.startsWith('pattern:')) {
        const val = ref.slice('pattern:'.length).trim()
        if (val) return val
      }
    }
  }
  return 'UNKNOWN_FRICTION'
}

/**
 * Produces a compact L4 friction cluster digest from LoopLog entries for high-signal analysis
 * without dumping huge raw log arrays into agent or human context windows.
 */
export function summarizeLoopLogs(
  logs: ReadonlyArray<Partial<LoopLogEntry> & Record<string, unknown>>,
  maxPatternsOrOptions: number | SummarizeLoopLogsOptions = 20,
): LoopLogSummaryDigest {
  const opts: SummarizeLoopLogsOptions =
    typeof maxPatternsOrOptions === 'number'
      ? { maxPatterns: maxPatternsOrOptions }
      : (maxPatternsOrOptions ?? {})
  const maxPatterns = opts.maxPatterns ?? 20
  const maxSampleCommands = Math.max(1, opts.maxSampleCommands ?? 3)
  const frictionFileFound = Boolean(opts.frictionFileFound)
  const originOverrides = opts.originOverrides

  const byCodeRaw: Record<string, number> = {}
  const byFailureCodeRaw: Record<string, number> = {}
  const bySourceRaw: Record<string, number> = {}
  const byLoopRaw: Record<string, number> = {}

  type ClusterAccumulator = {
    pattern_key: string
    failure_code: string
    pattern: string
    count: number
    sources: Record<string, number>
    projects: Set<string>
    example_command: string
  }

  type FrictionKindAccumulator = {
    kind: string
    count: number
    harnesses: Record<string, number>
    sample_commands: string[]
    seen_samples: Set<string>
  }

  const failureClusters = new Map<string, ClusterAccumulator>()
  const successClusters = new Map<string, ClusterAccumulator>()
  const frictionKindMap = new Map<string, FrictionKindAccumulator>()
  const frictionByHarnessRaw: Record<string, number> = {}
  const frictionByProjectRaw: Record<string, number> = {}

  let failedLogs = 0
  let succeededLogs = 0
  let cliTotal = 0
  let cliFailed = 0
  let frictionTotal = 0

  const addToCluster = (
    target: Map<string, ClusterAccumulator>,
    patternKey: string,
    codeLabel: string,
    pattern: string,
    source: string,
    projectId: string,
    sanitizedExample: string,
  ) => {
    const existing = target.get(patternKey)
    if (existing) {
      existing.count++
      existing.sources[source] = (existing.sources[source] ?? 0) + 1
      existing.projects.add(projectId)
    } else {
      target.set(patternKey, {
        pattern_key: patternKey,
        failure_code: codeLabel,
        pattern,
        count: 1,
        sources: { [source]: 1 },
        projects: new Set([projectId]),
        example_command: sanitizedExample,
      })
    }
  }

  for (const entry of logs) {
    if (!entry || typeof entry !== 'object') continue
    const rawOutcome = typeof entry.outcome === 'string' ? entry.outcome.trim().toLowerCase() : ''
    const rawFailureCode =
      typeof entry.failure_code === 'string' ? entry.failure_code.trim() : ''
    const hasRealFailureCode =
      rawFailureCode.length > 0 && rawFailureCode.toUpperCase() !== 'NONE'
    const origin: LoopLogOrigin =
      originOverrides?.get(entry) ?? (isFrictionLoopLogEntry(entry, false) ? 'friction' : 'cli')
    const isFailure =
      origin === 'friction' ||
      rawOutcome === 'failed' ||
      (hasRealFailureCode && rawOutcome !== 'succeeded' && rawOutcome !== 'passed')

    const failureCode = rawFailureCode || 'NONE'
    const effectiveFailureCode = hasRealFailureCode
      ? rawFailureCode
      : origin === 'friction'
        ? extractFrictionKind(entry)
        : 'UNKNOWN_FAILURE'
    const source = extractLogSource(entry)
    const loopId =
      typeof entry.loop_id === 'string' && entry.loop_id.trim() ? entry.loop_id.trim() : 'unknown'
    const projectId =
      typeof entry.project_id === 'string' && entry.project_id.trim()
        ? entry.project_id.trim()
        : '_platform'
    const rawCmd = typeof entry.command === 'string' ? entry.command : ''
    const sanitizedCmd = sanitizeCommandSignal(rawCmd, MAX_COMMAND_LEN)
    const sanitizedExample = sanitizedCmd || failureCode.toLowerCase()
    const pattern = normalizeCommandPattern(rawCmd || failureCode.toLowerCase())

    byCodeRaw[failureCode] = (byCodeRaw[failureCode] ?? 0) + 1
    bySourceRaw[source] = (bySourceRaw[source] ?? 0) + 1
    byLoopRaw[loopId] = (byLoopRaw[loopId] ?? 0) + 1

    if (origin === 'friction') {
      frictionTotal++
      const kind = extractFrictionKind(entry)
      frictionByHarnessRaw[source] = (frictionByHarnessRaw[source] ?? 0) + 1
      frictionByProjectRaw[projectId] = (frictionByProjectRaw[projectId] ?? 0) + 1

      let acc = frictionKindMap.get(kind)
      if (!acc) {
        acc = {
          kind,
          count: 0,
          harnesses: {},
          sample_commands: [],
          seen_samples: new Set(),
        }
        frictionKindMap.set(kind, acc)
      }
      acc.count++
      acc.harnesses[source] = (acc.harnesses[source] ?? 0) + 1
      if (
        sanitizedCmd &&
        acc.sample_commands.length < maxSampleCommands &&
        !acc.seen_samples.has(sanitizedCmd)
      ) {
        acc.seen_samples.add(sanitizedCmd)
        acc.sample_commands.push(sanitizedCmd)
      }
    } else {
      cliTotal++
      if (isFailure) {
        cliFailed++
      }
    }

    if (isFailure) {
      failedLogs++
      byFailureCodeRaw[effectiveFailureCode] = (byFailureCodeRaw[effectiveFailureCode] ?? 0) + 1
      const patternKey = `${effectiveFailureCode}::${pattern}`
      addToCluster(
        failureClusters,
        patternKey,
        effectiveFailureCode,
        pattern,
        source,
        projectId,
        sanitizedExample,
      )
    } else {
      succeededLogs++
      const successCode = hasRealFailureCode ? rawFailureCode : 'NONE'
      const patternKey = `${successCode}::${pattern}`
      addToCluster(
        successClusters,
        patternKey,
        successCode,
        pattern,
        source,
        projectId,
        sanitizedExample,
      )
    }
  }

  const limit = Math.max(1, maxPatterns)
  const toSortedPatterns = (map: Map<string, ClusterAccumulator>): LoopLogPatternCluster[] =>
    [...map.values()]
      .sort((a, b) => b.count - a.count || a.pattern_key.localeCompare(b.pattern_key))
      .slice(0, limit)
      .map((c) => ({
        pattern_key: c.pattern_key,
        failure_code: c.failure_code,
        pattern: c.pattern,
        count: c.count,
        sources: sortRecordDescending(c.sources),
        projects: [...c.projects].sort().slice(0, 10),
        example_command: c.example_command,
      }))

  const frictionByKind: FrictionKindSummary[] = [...frictionKindMap.values()]
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind))
    .map((item) => ({
      kind: item.kind,
      count: item.count,
      share_pct: frictionTotal > 0 ? Number(((item.count / frictionTotal) * 100).toFixed(1)) : 0,
      harnesses: sortRecordDescending(item.harnesses),
      sample_commands: item.sample_commands,
    }))

  const totalLogs = cliTotal + frictionTotal
  const failureRate = totalLogs > 0 ? Number((failedLogs / totalLogs).toFixed(4)) : 0

  return {
    total_logs: totalLogs,
    failed_logs: failedLogs,
    succeeded_logs: succeededLogs,
    failure_rate: failureRate,
    sources: {
      cli_total: cliTotal,
      cli_failed: cliFailed,
      friction_total: frictionTotal,
      combined_total: totalLogs,
      friction_file_found: frictionFileFound,
    },
    by_code: sortRecordDescending(byCodeRaw),
    by_failure_code: sortRecordDescending(byFailureCodeRaw),
    by_source: sortRecordDescending(bySourceRaw),
    by_loop: sortRecordDescending(byLoopRaw),
    top_patterns: toSortedPatterns(failureClusters),
    success_patterns: toSortedPatterns(successClusters),
    friction_summary: {
      total: frictionTotal,
      by_kind: frictionByKind,
      by_harness: sortRecordDescending(frictionByHarnessRaw),
      by_project: sortRecordDescending(frictionByProjectRaw),
    },
  }
}

/**
 * Formats a `LoopLogSummaryDigest` into a clean human-readable text report,
 * highlighting Sources breakdown, Top Failure Patterns, and 4-Harness Friction / Workaround summary.
 */
export function formatLoopLogSummaryHuman(summary: LoopLogSummaryDigest): string {
  const lines: string[] = []
  const pct = (summary.failure_rate * 100).toFixed(1)
  lines.push(
    `LoopLogs Summary: total=${summary.total_logs} failed=${summary.failed_logs} succeeded=${summary.succeeded_logs} failure_rate=${pct}%`,
  )
  lines.push(
    `Sources: cli=${summary.sources.cli_total} (failed=${summary.sources.cli_failed}) friction=${summary.sources.friction_total} combined=${summary.sources.combined_total} friction_file=${summary.sources.friction_file_found ? 'found' : 'missing'}`,
  )

  if (summary.top_patterns.length > 0) {
    lines.push('')
    lines.push(`Top Failure Patterns (${summary.top_patterns.length}):`)
    for (const p of summary.top_patterns.slice(0, 10)) {
      lines.push(`  - [${p.failure_code}] ${p.pattern} (x${p.count}) — ${p.example_command}`)
    }
  }

  if (summary.friction_summary.total > 0) {
    lines.push('')
    lines.push(`Friction / Workaround Summary (${summary.friction_summary.total} total):`)
    for (const item of summary.friction_summary.by_kind) {
      const harnesses = Object.entries(item.harnesses)
        .map(([h, c]) => `${h}=${c}`)
        .join(', ')
      lines.push(
        `  - ${item.kind}: ${item.count} (${item.share_pct}%)${harnesses ? ` [${harnesses}]` : ''}`,
      )
      for (const cmd of item.sample_commands) {
        lines.push(`      sample: ${cmd}`)
      }
    }
    const byHarness = Object.entries(summary.friction_summary.by_harness)
      .map(([h, c]) => `${h}=${c}`)
      .join(', ')
    if (byHarness) {
      lines.push(`  By Harness: ${byHarness}`)
    }
    const byProject = Object.entries(summary.friction_summary.by_project)
      .map(([proj, c]) => `${proj}=${c}`)
      .join(', ')
    if (byProject) {
      lines.push(`  By Project: ${byProject}`)
    }
  }

  return lines.join('\n')
}

/**
 * Incrementally scans local AGY CLI SQLite DBs, AGY App JSONL transcripts, Claude Code JSONL transcripts,
 * and Codex CLI rollout JSONL transcripts for sanitized CLI workaround & command failure friction signals,
 * persisting a durable cursor in `<stateDir>`.
 * Never throws on missing directories or unreadable files.
 */
export function scanAgentSessionsForFriction(
  opts: ScanAgentSessionsOptions,
): ScanAgentSessionsResult {
  const envVars = opts.envVars ?? process.env
  const allowHostFallback =
    opts.ingestHostSessions !== false &&
    (opts.ingestHostSessions === true || envVars.AISAAS_PATROL_INGEST_SESSIONS?.trim() === '1')
  const home = resolveDefaultHomeDir()
  const agyConversationsDir =
    opts.agyConversationsDir ??
    (allowHostFallback ? join(home, '.gemini', 'antigravity-cli', 'conversations') : undefined)
  const agyBrainDir =
    opts.agyBrainDir ??
    (allowHostFallback ? join(home, '.gemini', 'antigravity', 'brain') : undefined)
  const claudeProjectsDir =
    opts.claudeProjectsDir ??
    (allowHostFallback ? join(home, '.claude', 'projects') : undefined)
  const codexSessionsDir =
    opts.codexSessionsDir ??
    (allowHostFallback ? join(home, '.codex', 'sessions') : undefined)
  const maxEntries = Math.max(1, opts.maxEntriesPerRun ?? 200)
  const clock = opts.clock ?? (() => new Date())
  const env: TargetEnv = opts.env ?? 'production'

  const cursorPath = join(opts.stateDir, CURSOR_FILENAME)
  const cursor = loadCursorFile(cursorPath)

  const entries: LoopLogEntry[] = []
  const byCode: Record<string, number> = {}
  let sessionsScanned = 0
  let filesScanned = 0

  const recordEntries = (batch: LoopLogEntry[]) => {
    for (const entry of batch) {
      entries.push(entry)
      const key = entry.failure_code ?? 'UNKNOWN'
      byCode[key] = (byCode[key] ?? 0) + 1
    }
  }

  // 1. AGY CLI SQLite DBs (~/.gemini/antigravity-cli/conversations/*.db)
  if (agyConversationsDir && existsSync(agyConversationsDir) && entries.length < maxEntries) {
    const sqliteMod = loadSqliteModuleSafe()
    if (sqliteMod) {
      try {
        const dbFiles = readdirSync(agyConversationsDir)
          .filter((f) => f.endsWith('.db'))
          .sort()
        for (const dbFile of dbFiles) {
          if (entries.length >= maxEntries) break
          const fullPath = join(agyConversationsDir, dbFile)
          const res = scanAgySqliteFile(
            fullPath,
            sqliteMod,
            cursor,
            env,
            clock,
            maxEntries - entries.length,
          )
          if (res.scanned) {
            filesScanned++
            sessionsScanned++
          }
          recordEntries(res.entries)
        }
      } catch {
        // Gracefully skip unreadable directory
      }
    }
  }

  // 2. AGY App/Desktop JSONL transcripts (~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl)
  if (agyBrainDir && existsSync(agyBrainDir) && entries.length < maxEntries) {
    try {
      const convDirs = readdirSync(agyBrainDir).sort()
      for (const convDir of convDirs) {
        if (entries.length >= maxEntries) break
        const transcriptPath = join(agyBrainDir, convDir, '.system_generated', 'logs', 'transcript.jsonl')
        if (!existsSync(transcriptPath)) continue
        const res = scanAgyJsonlFile(
          transcriptPath,
          convDir,
          cursor,
          env,
          clock,
          maxEntries - entries.length,
        )
        if (res.scanned) {
          filesScanned++
          sessionsScanned++
        }
        recordEntries(res.entries)
      }
    } catch {
      // Gracefully skip unreadable directory
    }
  }

  // 3. Claude Code JSONL transcripts (~/.claude/projects/*/*.jsonl)
  if (claudeProjectsDir && existsSync(claudeProjectsDir) && entries.length < maxEntries) {
    try {
      const projEntries = readdirSync(claudeProjectsDir).sort()
      for (const projEntry of projEntries) {
        if (entries.length >= maxEntries) break
        const projPath = join(claudeProjectsDir, projEntry)
        let isDir = false
        try {
          isDir = statSync(projPath).isDirectory()
        } catch {
          continue
        }
        if (isDir) {
          let jsonlFiles: string[] = []
          try {
            jsonlFiles = readdirSync(projPath)
              .filter((f) => f.endsWith('.jsonl'))
              .sort()
          } catch {
            continue
          }
          for (const jf of jsonlFiles) {
            if (entries.length >= maxEntries) break
            const res = scanClaudeJsonlFile(
              join(projPath, jf),
              projEntry,
              cursor,
              env,
              clock,
              maxEntries - entries.length,
            )
            if (res.scanned) {
              filesScanned++
              sessionsScanned++
            }
            recordEntries(res.entries)
          }
        } else if (projEntry.endsWith('.jsonl')) {
          const res = scanClaudeJsonlFile(
            projPath,
            '',
            cursor,
            env,
            clock,
            maxEntries - entries.length,
          )
          if (res.scanned) {
            filesScanned++
            sessionsScanned++
          }
          recordEntries(res.entries)
        }
      }
    } catch {
      // Gracefully skip unreadable directory
    }
  }

  // 4. Codex CLI rollout JSONL transcripts (~/.codex/sessions/**/*.jsonl)
  if (codexSessionsDir && existsSync(codexSessionsDir) && entries.length < maxEntries) {
    try {
      const codexFiles = collectJsonlFilesRecursive(codexSessionsDir)
      for (const cf of codexFiles) {
        if (entries.length >= maxEntries) break
        const res = scanCodexJsonlFile(
          cf,
          cursor,
          env,
          clock,
          maxEntries - entries.length,
        )
        if (res.scanned) {
          filesScanned++
          sessionsScanned++
        }
        recordEntries(res.entries)
      }
    } catch {
      // Gracefully skip unreadable directory
    }
  }

  const persistCursor = () => {
    if (filesScanned > 0 || existsSync(opts.stateDir)) {
      saveCursorFile(cursorPath, cursor)
    }
  }

  if (!opts.deferCursorSave) {
    persistCursor()
  }

  return {
    entries,
    sessionsScanned,
    filesScanned,
    cursorPath,
    byCode,
    commitCursor: persistCursor,
  } as ScanAgentSessionsResult & { commitCursor: () => void }
}

/**
 * Scans incremental agent session friction entries, appends them to `<stateDir>/loop-logs.jsonl`,
 * and optionally flushes them to Dashboard `POST /v1/control/loop-logs/batch`.
 * Persists advanced cursor ONLY after batch sync succeeds (or when sync is not configured/needed).
 */
export async function ingestAndSyncSessionFriction(
  opts: IngestAndSyncSessionFrictionOptions,
): Promise<IngestAndSyncSessionFrictionResult> {
  const scan = scanAgentSessionsForFriction({
    ...opts,
    deferCursorSave: true,
  }) as ScanAgentSessionsResult & { commitCursor?: () => void }
  const jsonlPath = opts.jsonlPath ?? join(opts.stateDir, 'loop-logs.jsonl')

  if (scan.entries.length > 0) {
    mkdirSync(dirname(jsonlPath), { recursive: true })
    const serialized = scan.entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n'
    appendFileSync(jsonlPath, serialized, 'utf8')
  }

  const shouldSync =
    opts.sync !== false &&
    scan.entries.length > 0 &&
    Boolean(opts.client || opts.dashboardBaseUrl)

  let synced = 0
  let duplicates = 0
  let syncError: string | undefined

  if (shouldSync) {
    const client =
      opts.client ??
      new DashboardHttpClient({
        baseUrl: opts.dashboardBaseUrl,
        token: opts.token,
        fetchFn: opts.fetchFn,
      })

    const CHUNK_SIZE = 25
    try {
      for (let offset = 0; offset < scan.entries.length; offset += CHUNK_SIZE) {
        const chunk = scan.entries.slice(offset, offset + CHUNK_SIZE)
        const res = await client.pushLoopLogsBatch(chunk)
        synced += res.accepted.length
        duplicates += res.duplicates.length
      }
    } catch (err) {
      syncError = err instanceof Error ? err.message : String(err)
    }
  }

  if (!syncError) {
    scan.commitCursor?.()
  }

  return {
    ingested_count: scan.entries.length,
    sessions_scanned: scan.sessionsScanned,
    synced,
    duplicates,
    jsonl_path: jsonlPath,
    cursor_path: scan.cursorPath,
    logs: scan.entries,
    ...(syncError ? { sync_error: syncError } : {}),
  }
}
