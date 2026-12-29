import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { parseYaml, stringifyYaml } from '../../../core/yaml.js'
import { CLI_VERSION } from '../../../core/constants.js'
import { stripJsCommentsPreservingLines } from '../../../core/js-lexer.js'

const TOP_LEVEL_SERVER_ENTRIES = [
  'index.ts',
  'index.js',
  'index.mjs',
  'worker.ts',
  'worker.js',
  'worker.mjs',
  'server.ts',
  'server.js',
  'server.mjs',
] as const

/**
 * Collects backend JS/TS source from `server/`, `worker/`, and top-level server entry files,
 * stripping comments independently per file before joining so a stray token in one file
 * can never corrupt comment stripping in another file, and frontend `src/**\/*.tsx` is excluded.
 */
export function collectServerSourceText(dir: string): string {
  const chunks: string[] = []
  const seen = new Set<string>()
  const pushFile = (full: string) => {
    const key = resolve(full)
    if (seen.has(key) || !existsSync(key)) return
    let st
    try {
      st = statSync(key)
    } catch {
      return
    }
    if (!st.isFile()) return
    seen.add(key)
    try {
      chunks.push(stripJsCommentsPreservingLines(readFileSync(key, 'utf8')))
    } catch {
      // ignore unreadable files
    }
  }
  const walk = (d: string) => {
    if (!existsSync(d)) return
    for (const entry of readdirSync(d)) {
      if (
        entry === 'node_modules' ||
        entry === 'public' ||
        entry === 'migrations' ||
        entry === 'dist' ||
        entry === '.astro'
      ) {
        continue
      }
      const full = join(d, entry)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full)
      else if (/\.(ts|js|mjs)$/.test(entry)) pushFile(full)
    }
  }
  walk(resolve(dir, 'server'))
  walk(resolve(dir, 'worker'))
  for (const entry of TOP_LEVEL_SERVER_ENTRIES) {
    pushFile(resolve(dir, entry))
  }
  return chunks.join('\n')
}

export function collectMigrationSqlText(dir: string): string {
  const candidates = [
    resolve(dir, 'database', 'migrations'),
    resolve(dir, 'migrations'),
    resolve(dir, 'worker', 'migrations'),
  ]
  const chunks: string[] = []
  for (const migDir of candidates) {
    if (!existsSync(migDir)) continue
    for (const entry of readdirSync(migDir).sort()) {
      const full = join(migDir, entry)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isFile() && entry.endsWith('.sql')) {
        chunks.push(readFileSync(full, 'utf8'))
      }
    }
  }
  return chunks.join('\n')
}

// Only the canonical snapshot owns the current graph digest. Preserve plugin pins.
export function syncGraphLock(dir: string, digest: string): boolean {
  const file = resolve(dir, 'aisaas.lock')
  if (!existsSync(file)) return false
  const lock = parseYaml(readFileSync(file, 'utf8'))
  if (
    !lock.template ||
    lock.graph_digest === undefined ||
    lock.graph_digest === null ||
    String(lock.graph_digest) === digest
  ) {
    return false
  }
  lock.graph_digest = digest
  lock.cli_version = CLI_VERSION
  lock.integrity = createHash('sha256')
    .update([CLI_VERSION, lock.template, digest].join(':'))
    .digest('hex')
  writeFileSync(file, stringifyYaml(lock) + '\n')
  return true
}

export function stripSourceComments(content: string): string {
  return stripJsCommentsPreservingLines(content)
}

export function inferProjectSlug(dir: string): string {
  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const profile = parseYaml(readFileSync(profilePath, 'utf8'))
      if (typeof profile.project_id === 'string' && profile.project_id.trim().length > 0) {
        return profile.project_id.trim()
      }
    } catch {
      // ignore malformed profile.yaml
    }
  }
  const configPath = resolve(dir, 'aisaas.config.ts')
  if (existsSync(configPath)) {
    const cfg = readFileSync(configPath, 'utf8')
    const hit = /\bprojectId\s*:\s*['"]([^'"]+)['"]/.exec(cfg)
    if (hit?.[1]?.trim()) return hit[1].trim()
  }
  return basename(dir) || 'aisaas-app'
}

/** Canonical SQL matching `@aisaaskit/agent/workspace-fs` `buildWorkspaceFsSchemaStatement()`. */
export const WORKSPACE_FS_SQL_SCHEMA_CANONICAL = `-- Canonical @aisaaskit/agent/workspace-fs schema (Cloudflare D1 / SQLite)
CREATE TABLE IF NOT EXISTS agent_workspace_files (
  owner_id VARCHAR(255) NOT NULL,
  path VARCHAR(512) NOT NULL,
  content TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  content_type TEXT,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (owner_id, path)
);

CREATE INDEX IF NOT EXISTS idx_agent_workspace_files_owner
  ON agent_workspace_files (owner_id, updated_at_ms);
`

/** Canonical SQL matching `@aisaaskit/kit/credits` `CREDITS_LEDGER_SQL_SCHEMA`. */
export const CREDITS_LEDGER_SQL_SCHEMA_CANONICAL = `-- Canonical @aisaaskit/kit/credits schema (CREDITS_LEDGER_SQL_SCHEMA)
CREATE TABLE IF NOT EXISTS aisaas_credit_grants (
  grant_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  source TEXT NOT NULL,
  plan_id TEXT,
  source_ref TEXT,
  initial_amount INTEGER NOT NULL,
  remaining_amount INTEGER NOT NULL,
  reserved_amount INTEGER NOT NULL DEFAULT 0,
  rollover_cap INTEGER,
  expires_at_ms BIGINT,
  revoked_at_ms BIGINT,
  metadata_json TEXT,
  created_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_aisaas_credit_grants_account ON aisaas_credit_grants (account_id, expires_at_ms, created_at_ms);

CREATE INDEX IF NOT EXISTS idx_aisaas_credit_grants_source_ref ON aisaas_credit_grants (account_id, source_ref);

CREATE TABLE IF NOT EXISTS aisaas_credit_reservations (
  operation_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  feature TEXT NOT NULL,
  amount INTEGER NOT NULL,
  settled_amount INTEGER,
  status TEXT NOT NULL,
  allocations_json TEXT NOT NULL,
  reason TEXT,
  created_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_aisaas_credit_res_expiry ON aisaas_credit_reservations (status, expires_at_ms);

CREATE TABLE IF NOT EXISTS aisaas_credit_ledger (
  entry_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  grant_id TEXT,
  operation_id TEXT,
  entry_type TEXT NOT NULL,
  delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  feature TEXT,
  model_id TEXT,
  cost_usd REAL,
  metadata_json TEXT,
  created_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_aisaas_credit_ledger_account ON aisaas_credit_ledger (account_id, created_at_ms DESC);
`

/** Canonical SQL matching `@aisaaskit/kit/email` `EMAIL_SUBSCRIBERS_SCHEMA_SQL`. */
export const EMAIL_SUBSCRIBERS_SQL_SCHEMA_CANONICAL = `-- Canonical @aisaaskit/kit/email schema (EMAIL_SUBSCRIBERS_SCHEMA_SQL)
CREATE TABLE IF NOT EXISTS email_subscribers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unsubscribed', 'bounced')),
  source TEXT,
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  unsubscribe_token TEXT NOT NULL UNIQUE,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  subscribed_at TEXT NOT NULL,
  unsubscribed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS email_sends (
  send_id TEXT PRIMARY KEY,
  subscriber_id TEXT NOT NULL,
  sequence_step TEXT NOT NULL,
  kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_message_id TEXT,
  status TEXT NOT NULL,
  error TEXT,
  sent_at TEXT NOT NULL,
  UNIQUE(subscriber_id, sequence_step)
);

CREATE INDEX IF NOT EXISTS idx_email_subscribers_status ON email_subscribers(status, subscribed_at);

CREATE INDEX IF NOT EXISTS idx_email_sends_step ON email_sends(sequence_step, status);
`

export function computeNextMigrationRelPath(dir: string, suffix: string): string {
  const migDir = resolve(dir, 'database', 'migrations')
  let maxNum = 0
  if (existsSync(migDir)) {
    for (const entry of readdirSync(migDir)) {
      if (!entry.endsWith('.sql')) continue
      const match = /^(\d+)_/.exec(entry)
      if (!match) continue
      const num = Number.parseInt(match[1]!, 10)
      if (Number.isFinite(num) && num > maxNum) {
        maxNum = num
      }
    }
  }
  const nextPrefix = String(maxNum + 1).padStart(4, '0')
  return `database/migrations/${nextPrefix}_${suffix}.sql`
}

export function migrationContainsAnyMarker(dir: string, markers: readonly string[]): boolean {
  const sqlText = collectMigrationSqlText(dir)
  return markers.some((marker) => sqlText.includes(marker))
}

export function updateConfigCapabilityEntrySafe(
  content: string,
  capability: string,
): {
  next: string
  capabilities: string[]
  changed: boolean
  customAst: boolean
  snippet?: string
} {
  let next = content
  let capabilities: string[] = []
  const capArrayRe = /capabilities\s*:\s*\[([^\]]*)\]/
  const match = next.match(capArrayRe)

  if (match) {
    const existing = Array.from(match[1].matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1])
    if (existing.includes(capability)) {
      capabilities = existing
    } else {
      capabilities = [...existing, capability]
      const formatted = `capabilities: [${capabilities.map((c) => `'${c}'`).join(', ')}]`
      next = next.replace(capArrayRe, formatted)
    }
  } else if (/\bcapabilities\s*:/.test(next)) {
    return {
      next: content,
      capabilities: [],
      changed: false,
      customAst: true,
      snippet: `capabilities: ['${capability}'],`,
    }
  } else {
    const capLine = `  capabilities: ['${capability}'],\n`
    if (/^\s*plugins\s*:/m.test(next)) {
      next = next.replace(/^(\s*plugins\s*:)/m, `${capLine}$1`)
      capabilities = [capability]
    } else if (/\}\s*as\s+const/.test(next)) {
      next = next.replace(/(\}\s*as\s+const)/, `${capLine}$1`)
      capabilities = [capability]
    } else if (/(?:export\s+const\s+\w+\s*=|export\s+default)\s*\{[\s\S]*\}/.test(next)) {
      const lastBrace = next.lastIndexOf('}')
      next = next.slice(0, lastBrace) + capLine + next.slice(lastBrace)
      capabilities = [capability]
    } else {
      return {
        next: content,
        capabilities: [],
        changed: false,
        customAst: true,
        snippet: `capabilities: ['${capability}'],`,
      }
    }
  }

  return {
    next,
    capabilities,
    changed: next !== content,
    customAst: false,
  }
}

const MASK_REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'of',
  'yield',
  'await',
  'else',
  'do',
  'default',
  'export',
])
const MASK_CONTROL_FLOW_KEYWORDS = new Set(['if', 'while', 'for', 'with'])
const MASK_REGEX_FLAG_CHARS = new Set(['d', 'g', 'i', 'm', 's', 'u', 'v', 'y'])

function isJsIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36
}

function isJsIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return isJsIdentStart(ch) || (c >= 48 && c <= 57)
}

function tryReadJsRegexLiteralEnd(content: string, start: number): number {
  let j = start + 1
  let inCharClass = false
  while (j < content.length) {
    const c = content[j]!
    if (c === '\n' || c === '\r') return -1
    if (c === '\\') {
      if (j + 1 >= content.length) return -1
      const escaped = content[j + 1]!
      if (escaped === '\n' || escaped === '\r') return -1
      j += 2
      continue
    }
    if (c === '[') {
      inCharClass = true
      j++
      continue
    }
    if (c === ']') {
      inCharClass = false
      j++
      continue
    }
    if (c === '/' && !inCharClass) {
      if (content[j + 1] === '*') return -1
      if (content[j + 1] === '/' && content[j + 2] !== '/' && content[j + 2] !== '*') return -1
      let end = j + 1
      const seenFlags = new Set<string>()
      while (end < content.length && isJsIdentPart(content[end]!)) {
        const flag = content[end]!
        if (!MASK_REGEX_FLAG_CHARS.has(flag) || seenFlags.has(flag)) return -1
        seenFlags.add(flag)
        end++
      }
      return end
    }
    j++
  }
  return -1
}

/**
 * Replaces JS/TS `//` and `/* ... *\/` comments with spaces (preserving `\r`/`\n` and exact
 * character offsets) while leaving string, template, and regex literals intact.
 */
export function maskJsComments(content: string): string {
  const chars: string[] = []
  let i = 0
  let quote: "'" | '"' | null = null
  let inTemplate = false
  const templateBraceStack: number[] = []
  let canStartRegex = true
  let afterDot = false
  let lastControlKeyword: string | null = null
  const parenStack: boolean[] = []

  while (i < content.length) {
    const ch = content[i]!
    const next = content[i + 1]

    if (quote) {
      if (ch === '\\' && next !== undefined) {
        if (next === '\r' && content[i + 2] === '\n') {
          chars.push(content.slice(i, i + 3))
          i += 3
          continue
        }
        chars.push(ch, next)
        i += 2
        continue
      }
      if (ch === '\n' || ch === '\r') {
        quote = null
        chars.push(ch)
        canStartRegex = true
        afterDot = false
        i++
        continue
      }
      chars.push(ch)
      if (ch === quote) {
        quote = null
        canStartRegex = false
        afterDot = false
        lastControlKeyword = null
      }
      i++
      continue
    }

    if (inTemplate) {
      if (ch === '\\' && next !== undefined) {
        chars.push(ch, next)
        i += 2
        continue
      }
      if (ch === '$' && next === '{') {
        chars.push('${')
        i += 2
        inTemplate = false
        templateBraceStack.push(0)
        canStartRegex = true
        afterDot = false
        lastControlKeyword = null
        continue
      }
      chars.push(ch)
      if (ch === '`') {
        inTemplate = false
        canStartRegex = false
        afterDot = false
        lastControlKeyword = null
      }
      i++
      continue
    }

    if (ch === '/' && next === '/') {
      chars.push(' ', ' ')
      i += 2
      while (i < content.length && content[i] !== '\n' && content[i] !== '\r') {
        chars.push(' ')
        i++
      }
      continue
    }

    if (ch === '/' && next === '*') {
      chars.push(' ', ' ')
      i += 2
      let sawNewline = false
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) {
        if (content[i] === '\n' || content[i] === '\r') {
          chars.push(content[i]!)
          if (content[i] === '\n') sawNewline = true
        } else {
          chars.push(' ')
        }
        i++
      }
      if (i < content.length) {
        chars.push(' ', ' ')
        i += 2
      }
      if (sawNewline) {
        canStartRegex = true
        afterDot = false
      }
      continue
    }

    if (ch === '/' && canStartRegex) {
      const regexEnd = tryReadJsRegexLiteralEnd(content, i)
      if (regexEnd !== -1) {
        chars.push(content.slice(i, regexEnd))
        i = regexEnd
        canStartRegex = false
        afterDot = false
        lastControlKeyword = null
        continue
      }
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      chars.push(ch)
      i++
      continue
    }

    if (ch === '`') {
      inTemplate = true
      chars.push(ch)
      i++
      continue
    }

    if (ch === '\n' || ch === '\r') {
      chars.push(ch)
      canStartRegex = true
      afterDot = false
      i++
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f') {
      chars.push(ch)
      i++
      continue
    }

    if (ch === '=' && next === '>') {
      chars.push('=>')
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      i += 2
      continue
    }

    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      chars.push(ch, next)
      canStartRegex = false
      afterDot = false
      lastControlKeyword = null
      i += 2
      continue
    }

    if (ch === '.' && next === '.' && content[i + 2] === '.') {
      chars.push('...')
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      i += 3
      continue
    }

    if (
      ch === '?' &&
      next === '.' &&
      !(content[i + 2] !== undefined && content[i + 2]! >= '0' && content[i + 2]! <= '9')
    ) {
      chars.push('?.')
      canStartRegex = false
      afterDot = true
      lastControlKeyword = null
      i += 2
      continue
    }

    if (isJsIdentStart(ch)) {
      let end = i + 1
      while (end < content.length && isJsIdentPart(content[end]!)) end++
      const word = content.slice(i, end)
      chars.push(word)
      i = end
      if (!afterDot && MASK_REGEX_PREFIX_KEYWORDS.has(word)) {
        canStartRegex = true
        lastControlKeyword = null
      } else if (!afterDot && MASK_CONTROL_FLOW_KEYWORDS.has(word)) {
        canStartRegex = false
        lastControlKeyword = word
      } else {
        canStartRegex = false
        lastControlKeyword = null
      }
      afterDot = false
      continue
    }

    if (ch >= '0' && ch <= '9') {
      let end = i + 1
      while (end < content.length && isJsIdentPart(content[end]!)) end++
      chars.push(content.slice(i, end))
      i = end
      canStartRegex = false
      afterDot = false
      lastControlKeyword = null
      continue
    }

    if (ch === '(') {
      parenStack.push(lastControlKeyword !== null)
      lastControlKeyword = null
      canStartRegex = true
      afterDot = false
      chars.push(ch)
      i++
      continue
    }

    if (ch === ')') {
      const isControl = parenStack.pop() ?? false
      lastControlKeyword = null
      canStartRegex = isControl
      afterDot = false
      chars.push(ch)
      i++
      continue
    }

    if (ch === '{') {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] =
          templateBraceStack[templateBraceStack.length - 1]! + 1
      }
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      chars.push(ch)
      i++
      continue
    }

    if (ch === '}') {
      if (templateBraceStack.length > 0) {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop()
          chars.push(ch)
          inTemplate = true
          i++
          continue
        }
        templateBraceStack[templateBraceStack.length - 1] =
          templateBraceStack[templateBraceStack.length - 1]! - 1
      }
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      chars.push(ch)
      i++
      continue
    }

    if (ch === '[') {
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      chars.push(ch)
      i++
      continue
    }

    if (ch === ']') {
      canStartRegex = false
      afterDot = false
      lastControlKeyword = null
      chars.push(ch)
      i++
      continue
    }

    if (ch === '.') {
      canStartRegex = false
      afterDot = true
      lastControlKeyword = null
      chars.push(ch)
      i++
      continue
    }

    if (
      ch === ',' ||
      ch === ';' ||
      ch === ':' ||
      ch === '=' ||
      ch === '!' ||
      ch === '&' ||
      ch === '|' ||
      ch === '?' ||
      ch === '~' ||
      ch === '^' ||
      ch === '+' ||
      ch === '-' ||
      ch === '*' ||
      ch === '%' ||
      ch === '/'
    ) {
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      chars.push(ch)
      i++
      continue
    }

    canStartRegex = false
    afterDot = false
    lastControlKeyword = null
    chars.push(ch)
    i++
  }

  return chars.join('')
}

/**
 * If `masked[i]` starts a string (`'`, `"`) or template literal (`` ` `` with nested `${...}`),
 * returns the index immediately AFTER its closing delimiter; otherwise returns `-1`.
 */
function skipMaskedStringOrTemplate(masked: string, start: number, limit: number): number {
  const ch = masked[start]
  if (ch === "'" || ch === '"') {
    for (let i = start + 1; i < limit; i++) {
      const c = masked[i]!
      if (c === '\\') {
        i++
        continue
      }
      if (c === ch || c === '\n' || c === '\r') return i + 1
    }
    return limit
  }
  if (ch === '`') {
    let inTemplate = true
    const braceStack: number[] = []
    for (let i = start + 1; i < limit; i++) {
      const c = masked[i]!
      if (inTemplate) {
        if (c === '\\') {
          i++
          continue
        }
        if (c === '$' && masked[i + 1] === '{') {
          inTemplate = false
          braceStack.push(0)
          i++
          continue
        }
        if (c === '`') return i + 1
      } else {
        const nested = skipMaskedStringOrTemplate(masked, i, limit)
        if (nested !== -1) {
          i = nested - 1
          continue
        }
        if (c === '{') {
          braceStack[braceStack.length - 1] = braceStack[braceStack.length - 1]! + 1
        } else if (c === '}') {
          if (braceStack[braceStack.length - 1] === 0) {
            braceStack.pop()
            inTemplate = true
          } else {
            braceStack[braceStack.length - 1] = braceStack[braceStack.length - 1]! - 1
          }
        }
      }
    }
    return limit
  }
  return -1
}

/**
 * Finds the matching closing delimiter (`}`, `]`, `)`) in comment-masked JS/TS source,
 * skipping string, template (including nested `${...}`), and regex literals.
 */
export function findMatchingClose(
  masked: string,
  openIdx: number,
  openChar: '{' | '[' | '(',
  closeChar: '}' | ']' | ')',
): number {
  if (masked[openIdx] !== openChar) return -1
  let depth = 0
  let canStartRegex = true

  for (let i = openIdx; i < masked.length; i++) {
    const ch = masked[i]!
    const afterStr = skipMaskedStringOrTemplate(masked, i, masked.length)
    if (afterStr !== -1) {
      i = afterStr - 1
      canStartRegex = false
      continue
    }
    if (ch === '/' && canStartRegex) {
      const regexEnd = tryReadJsRegexLiteralEnd(masked, i)
      if (regexEnd !== -1) {
        i = regexEnd - 1
        canStartRegex = false
        continue
      }
    }
    if (ch === openChar) {
      depth++
      canStartRegex = true
      continue
    }
    if (ch === closeChar) {
      depth--
      if (depth === 0) return i
      canStartRegex = closeChar === '}'
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue
    canStartRegex = '([,{;:=!&|?~^+-*/'.includes(ch)
  }

  return -1
}

export interface MaskedObjectProp {
  key: string
  keyStart: number
  valStart: number
  valEnd: number
  valueMasked: string
  hasComma: boolean
  commaIdx: number
  shorthand: boolean
}

export function extractTopLevelMaskedProps(
  masked: string,
  bodyStart: number,
  bodyEnd: number,
): MaskedObjectProp[] {
  const props: MaskedObjectProp[] = []
  let depthBrace = 0
  let depthBracket = 0
  let depthParen = 0
  let segStart = bodyStart

  const commitSegment = (segEnd: number, hasComma: boolean, commaIdx: number) => {
    let trimStart = segStart
    while (trimStart < segEnd && /\s/.test(masked[trimStart]!)) trimStart++
    let trimEnd = segEnd
    while (trimEnd > trimStart && /\s/.test(masked[trimEnd - 1]!)) trimEnd--
    if (trimStart >= trimEnd) return
    if (masked.slice(trimStart, trimStart + 3) === '...') return

    let colIdx = -1
    let b = 0
    let br = 0
    let p = 0
    for (let k = trimStart; k < trimEnd; k++) {
      const afterStr = skipMaskedStringOrTemplate(masked, k, trimEnd)
      if (afterStr !== -1) {
        k = afterStr - 1
        continue
      }
      const ch = masked[k]!
      if (ch === '{') b++
      else if (ch === '}') b = Math.max(0, b - 1)
      else if (ch === '[') br++
      else if (ch === ']') br = Math.max(0, br - 1)
      else if (ch === '(') p++
      else if (ch === ')') p = Math.max(0, p - 1)
      else if (ch === ':' && b === 0 && br === 0 && p === 0) {
        colIdx = k
        break
      }
    }

    if (colIdx !== -1) {
      const keyRaw = masked.slice(trimStart, colIdx).trim()
      const quotedKey = /^(['"])([A-Za-z_$][A-Za-z0-9_$-]*)\1$/.exec(keyRaw)
      const key = quotedKey ? quotedKey[2]! : /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(keyRaw) ? keyRaw : null
      if (!key) return
      let valStart = colIdx + 1
      while (valStart < trimEnd && /\s/.test(masked[valStart]!)) valStart++
      if (valStart >= trimEnd) return
      props.push({
        key,
        keyStart: trimStart,
        valStart,
        valEnd: trimEnd,
        valueMasked: masked.slice(valStart, trimEnd),
        hasComma,
        commaIdx,
        shorthand: false,
      })
      return
    }

    const rawIdent = masked.slice(trimStart, trimEnd)
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawIdent)) {
      props.push({
        key: rawIdent,
        keyStart: trimStart,
        valStart: trimStart,
        valEnd: trimEnd,
        valueMasked: rawIdent,
        hasComma,
        commaIdx,
        shorthand: true,
      })
    }
  }

  for (let i = bodyStart; i < bodyEnd; i++) {
    const afterStr = skipMaskedStringOrTemplate(masked, i, bodyEnd)
    if (afterStr !== -1) {
      i = afterStr - 1
      continue
    }
    const ch = masked[i]!
    if (ch === '{') depthBrace++
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1)
    else if (ch === '[') depthBracket++
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === '(') depthParen++
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1)
    else if (ch === ',' && depthBrace === 0 && depthBracket === 0 && depthParen === 0) {
      commitSegment(i, true, i)
      segStart = i + 1
    }
  }
  commitSegment(bodyEnd, false, -1)
  return props
}

export function extractTopLevelArrayObjectElements(
  masked: string,
  arrayOpenIdx: number,
  arrayCloseIdx: number,
): Array<{ start: number; end: number }> {
  const elements: Array<{ start: number; end: number }> = []
  let i = arrayOpenIdx + 1

  while (i < arrayCloseIdx) {
    const afterStr = skipMaskedStringOrTemplate(masked, i, arrayCloseIdx)
    if (afterStr !== -1) {
      i = afterStr
      continue
    }
    const ch = masked[i]!
    if (ch === '{') {
      const end = findMatchingClose(masked, i, '{', '}')
      if (end === -1 || end >= arrayCloseIdx) break
      elements.push({ start: i, end })
      i = end + 1
      continue
    }
    if (ch === '[') {
      const end = findMatchingClose(masked, i, '[', ']')
      if (end === -1 || end >= arrayCloseIdx) break
      i = end + 1
      continue
    }
    if (ch === '(') {
      const end = findMatchingClose(masked, i, '(', ')')
      if (end === -1 || end >= arrayCloseIdx) break
      i = end + 1
      continue
    }
    i++
  }

  return elements
}

export function hasRuntimeExport(strippedSource: string, symbolName: string): boolean {
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const declRe = new RegExp(
    `(?:^|[;\\r\\n])[ \\t]*export\\s+(?:async\\s+)?(?:function|const|let|var)\\s+${escaped}\\b`,
  )
  if (declRe.test(strippedSource)) return true

  const destructRe = /(?:^|[;\r\n])[ \t]*export\s+(?:const|let|var)\s*\{([^{}]*)\}\s*=/g
  let m: RegExpExecArray | null
  while ((m = destructRe.exec(strippedSource)) !== null) {
    const parts = m[1]!
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    for (const part of parts) {
      const cleaned = part.replace(/\s*=[\s\S]*$/, '').trim()
      const aliasMatch = /^[^:]+:\s*([A-Za-z_$][\w$]*)$/.exec(cleaned)
      const bound = aliasMatch ? aliasMatch[1]! : cleaned
      if (bound === symbolName) return true
    }
  }

  const exportListRe = /(?:^|[;\r\n])[ \t]*export\s+(?!type\b)\{([^{}]*)\}/g
  while ((m = exportListRe.exec(strippedSource)) !== null) {
    const parts = m[1]!
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    for (const part of parts) {
      if (/^type\s+/.test(part)) continue
      const asMatch = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(part)
      const exported = asMatch ? asMatch[1]! : part
      if (exported === symbolName) return true
    }
  }

  return false
}

export function hasRuntimeBinding(strippedSource: string, symbolName: string): boolean {
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const declRe = new RegExp(
    `(?:^|[;\\r\\n])[ \\t]*(?:export\\s+)?(?:async\\s+)?(?:function|const|let|var)\\s+${escaped}\\b`,
  )
  if (declRe.test(strippedSource)) return true

  const destructRe = /(?:^|[;\r\n])[ \t]*(?:export\s+)?(?:const|let|var)\s*\{([^{}]*)\}\s*=/g
  let m: RegExpExecArray | null
  while ((m = destructRe.exec(strippedSource)) !== null) {
    const parts = m[1]!
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    for (const part of parts) {
      const cleaned = part.replace(/\s*=[\s\S]*$/, '').trim()
      const aliasMatch = /^[^:]+:\s*([A-Za-z_$][\w$]*)$/.exec(cleaned)
      const bound = aliasMatch ? aliasMatch[1]! : cleaned
      if (bound === symbolName) return true
    }
  }

  const importRe =
    /(?:^|[;\r\n])[ \t]*import\s+(?!type\b)(?:[\w$]+\s*,\s*)?\{([^{}]*)\}\s*from\s*['"][^'"]+['"]/g
  while ((m = importRe.exec(strippedSource)) !== null) {
    const parts = m[1]!
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    for (const part of parts) {
      if (/^type\s+/.test(part)) continue
      const asMatch = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(part)
      const imported = asMatch ? asMatch[1]! : part
      if (imported === symbolName) return true
    }
  }

  return false
}

export function hasHonoApp(strippedSource: string): boolean {
  return (
    (/\bnew\s+Hono\b/.test(strippedSource) &&
      /\b(?:export\s+)?(?:const|let|var)\s+app\b/.test(strippedSource)) ||
    /\bapp\.(?:get|all)\s*\(/.test(strippedSource)
  )
}
