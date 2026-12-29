import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import {
  EXIT_CODES,
  isSemverRangeStrictlyBelow,
} from '@aisaaskit/contracts'
import { CLI_VERSION } from '../../core/constants.js'
import { parseYaml, stringifyYaml } from '../../core/yaml.js'
import { CliExecutionError } from '../../core/envelope.js'
import { stripJsCommentsPreservingLines } from '../../core/js-lexer.js'

// ============================================================================
// Shared Helpers
// ============================================================================

function inferProjectSlug(dir: string): string {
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
    const hit = /\b(?:projectId|project_id)\s*:\s*['"]([^'"]+)['"]/.exec(cfg)
    if (hit?.[1]?.trim()) return hit[1].trim()
  }
  return basename(dir) || 'aisaas-app'
}

function normalizeDomainHost(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .trim()
  if (!cleaned || cleaned.includes('localhost') || cleaned.includes('127.0.0.1')) {
    return null
  }
  return cleaned
}

function inferProductionDomain(dir: string, projectId: string): string {
  const configPath = resolve(dir, 'aisaas.config.ts')
  if (existsSync(configPath)) {
    const cfg = stripJsCommentsPreservingLines(readFileSync(configPath, 'utf8'))
    const domainsBlock = /\bdomains\s*:\s*\{([^}]*)\}/.exec(cfg)
    if (domainsBlock?.[1]) {
      const prodInDomains = /\bproduction\s*:\s*['"]([^'"]+)['"]/.exec(domainsBlock[1])
      const host = prodInDomains?.[1] ? normalizeDomainHost(prodInDomains[1]) : null
      if (host) return host
    }
    const prodMatch = /\bproduction\s*:\s*\{[^}]*\bdomain\s*:\s*['"]([^'"]+)['"]/.exec(cfg)
    const prodHost = prodMatch?.[1] ? normalizeDomainHost(prodMatch[1]) : null
    if (prodHost) return prodHost
    const anyDomain = /\bdomain\s*:\s*['"]([^'"]+)['"]/.exec(cfg)
    const anyHost = anyDomain?.[1] ? normalizeDomainHost(anyDomain[1]) : null
    if (anyHost) return anyHost
  }
  return `${projectId}.example.com`
}

function titleCaseFromSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(' ')
}

function collectServerFiles(dir: string): Array<{ relPath: string; content: string }> {
  const serverDir = resolve(dir, 'server')
  if (!existsSync(serverDir)) return []
  const out: Array<{ relPath: string; content: string }> = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current).sort()) {
      const full = join(current, entry)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full)
      else if (/\.(ts|js|mjs)$/.test(entry)) {
        out.push({
          relPath: relative(dir, full).split('\\').join('/'),
          content: readFileSync(full, 'utf8'),
        })
      }
    }
  }
  walk(serverDir)
  return out
}

function updateConfigWithCapability(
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

/**
 * Replace JS/TS comments with spaces (preserving `\n` and exact 1:1 character offsets)
 * while keeping string literals intact.
 */
function maskJsComments(source: string): string {
  const chars = source.split('')
  let i = 0
  let quote: "'" | '"' | '`' | null = null
  while (i < chars.length) {
    const ch = chars[i]!
    const next = chars[i + 1]
    if (quote) {
      if (ch === '\\' && next !== undefined) {
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i++
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      chars[i] = ' '
      chars[i + 1] = ' '
      i += 2
      while (i < chars.length && chars[i] !== '\n') {
        chars[i] = ' '
        i++
      }
      continue
    }
    if (ch === '/' && next === '*') {
      chars[i] = ' '
      chars[i + 1] = ' '
      i += 2
      while (i < chars.length && !(chars[i] === '*' && chars[i + 1] === '/')) {
        if (chars[i] !== '\n') chars[i] = ' '
        i++
      }
      if (i + 1 < chars.length) {
        chars[i] = ' '
        chars[i + 1] = ' '
        i += 2
      }
      continue
    }
    i++
  }
  return chars.join('')
}

function advanceBalancedDelimiter(
  masked: string,
  openIndex: number,
  openChar: '<' | '(',
  closeChar: '>' | ')',
): number {
  if (masked[openIndex] !== openChar) return openIndex
  let depth = 0
  let i = openIndex
  let quote: "'" | '"' | '`' | null = null
  while (i < masked.length) {
    const ch = masked[i]!
    const next = masked[i + 1]
    if (quote) {
      if (ch === '\\' && next !== undefined) {
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i++
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      i++
      continue
    }
    if (openChar === '<' && ch === '=' && next === '>') {
      i += 2
      continue
    }
    if (ch === openChar) {
      depth++
    } else if (ch === closeChar) {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return -1
}

function patchServerEntryWithRegistration(
  source: string,
  fnName: string,
  importPath: string,
): { next: string; changed: boolean; wired: boolean } {
  const callRe = new RegExp(`\\b${fnName}\\s*\\(`)
  const strippedSource = stripJsCommentsPreservingLines(source)
  if (callRe.test(strippedSource)) {
    return { next: source, changed: false, wired: true }
  }

  const appDeclRe = /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+Hono\b/
  const appDeclMatch = appDeclRe.exec(strippedSource)
  const appVar = appDeclMatch?.[1] ?? 'app'
  const canWire =
    Boolean(appDeclMatch) ||
    /\bregisterCommerce\s*\(\s*[A-Za-z_$][\w$]*\s*\)/.test(strippedSource) ||
    /\bregisterWorkspace\s*\(\s*[A-Za-z_$][\w$]*\s*\)/.test(strippedSource) ||
    /\bregisterAgentRoutes\s*\(\s*[A-Za-z_$][\w$]*\s*\)/.test(strippedSource)
  if (!canWire) {
    return { next: source, changed: false, wired: false }
  }

  let next = source
  const importPathNoExt = importPath.replace(/\.js$/, '')
  const escapedImportNoExt = importPathNoExt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const maskedForImport = maskJsComments(next)

  const sameModuleNamedImportRe = new RegExp(
    `^import[ \\t]+(?:[A-Za-z_$][\\w$]*[ \\t]*,[ \\t]*)?\\{([^}]*)\\}[ \\t]+from[ \\t]+['"]${escapedImportNoExt}(?:\\.js)?['"][ \\t]*;?`,
    'gm',
  )
  const sameModuleNamedMatch = sameModuleNamedImportRe.exec(maskedForImport)
  const fnWordRe = new RegExp(`\\b${fnName}\\b`)

  if (sameModuleNamedMatch) {
    const insideBraces = sameModuleNamedMatch[1] ?? ''
    if (!fnWordRe.test(insideBraces)) {
      const matchStart = sameModuleNamedMatch.index
      const matchEnd = matchStart + sameModuleNamedMatch[0].length
      const originalStmt = next.slice(matchStart, matchEnd)
      const closeBraceOffset = originalStmt.lastIndexOf('}')
      if (closeBraceOffset !== -1) {
        const beforeClose = originalStmt.slice(0, closeBraceOffset)
        const afterClose = originalStmt.slice(closeBraceOffset)
        let mergedStmt: string
        if (beforeClose.includes('\n')) {
          const trimmedBefore = beforeClose.replace(/[ \t]+$/, '')
          const needsComma =
            trimmedBefore.trimEnd().length > 0 &&
            !trimmedBefore.trimEnd().endsWith('{') &&
            !trimmedBefore.trimEnd().endsWith(',')
          const linePrefix = trimmedBefore.endsWith('\n') ? '' : '\n'
          mergedStmt = `${trimmedBefore}${needsComma ? ',' : ''}${linePrefix}  ${fnName},\n${afterClose}`
        } else {
          const trimmedInner = beforeClose.trimEnd()
          const needsComma = !trimmedInner.endsWith('{') && !trimmedInner.endsWith(',')
          const sep = trimmedInner.endsWith('{') ? ' ' : needsComma ? ', ' : ' '
          mergedStmt = `${trimmedInner}${sep}${fnName} ${afterClose}`
        }
        next = `${next.slice(0, matchStart)}${mergedStmt}${next.slice(matchEnd)}`
      }
    }
  } else {
    const importLine = `import { ${fnName} } from '${importPath}'`
    const completeImportRe =
      /^import[ \t]+(?:(?:type[ \t]+)?(?:[A-Za-z_$][\w$]*[ \t]*,[ \t]*)?(?:\*[ \t]+as[ \t]+[A-Za-z_$][\w$]*|\{[^}]*\}|[A-Za-z_$][\w$]*)[ \t]+from[ \t]+['"][^'"]+['"]|['"][^'"]+['"])[ \t]*;?/gm
    const importMatches = Array.from(maskedForImport.matchAll(completeImportRe))
    if (importMatches.length > 0) {
      const last = importMatches[importMatches.length - 1]!
      const insertPos = (last.index ?? 0) + last[0].length
      next = `${next.slice(0, insertPos)}\n${importLine}${next.slice(insertPos)}`
    } else {
      next = `${importLine}\n${next}`
    }
  }

  const masked = maskJsComments(next)
  const escapedAppVar = appVar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const anchorRes: RegExp[] = [
    /^([ \t]*registerAgentRoutes\s*\(\s*([A-Za-z_$][\w$]*)\s*\)[ \t]*;?)$/m,
    /^([ \t]*registerCommerce\s*\(\s*([A-Za-z_$][\w$]*)\s*\)[ \t]*;?)$/m,
    /^([ \t]*registerWorkspace\s*\(\s*([A-Za-z_$][\w$]*)\s*\)[ \t]*;?)$/m,
  ]

  let inserted = false
  for (const anchorRe of anchorRes) {
    const m = anchorRe.exec(masked)
    if (m && m.index !== undefined) {
      const targetVar = m[2] ?? appVar
      const indent = /^([ \t]*)/.exec(m[0])?.[1] ?? ''
      const insertPos = m.index + m[0].length
      next = `${next.slice(0, insertPos)}\n${indent}${fnName}(${targetVar})${next.slice(insertPos)}`
      inserted = true
      break
    }
  }

  if (!inserted) {
    const appCatchAllRe = new RegExp(`^([ \\t]*${escapedAppVar}\\.all\\s*\\(\\s*['"]\\*['"])`, 'm')
    const catchAllMatch = appCatchAllRe.exec(masked)
    if (catchAllMatch && catchAllMatch.index !== undefined) {
      const indent = /^([ \t]*)/.exec(catchAllMatch[0])?.[1] ?? ''
      next = `${next.slice(0, catchAllMatch.index)}${indent}${fnName}(${appVar})\n\n${next.slice(catchAllMatch.index)}`
      inserted = true
    }
  }

  if (!inserted) {
    const declRe = new RegExp(
      `^([ \\t]*)(?:export\\s+)?const\\s+${escapedAppVar}\\s*=\\s*new\\s+Hono\\b`,
      'm',
    )
    const declMatch = declRe.exec(masked)
    if (declMatch && declMatch.index !== undefined) {
      const indent = declMatch[1] ?? ''
      let cursor = declMatch.index + declMatch[0].length
      while (cursor < masked.length && /\s/.test(masked[cursor]!)) cursor++
      if (masked[cursor] === '<') {
        const afterGeneric = advanceBalancedDelimiter(masked, cursor, '<', '>')
        if (afterGeneric === -1) {
          return { next: source, changed: false, wired: false }
        }
        cursor = afterGeneric
        while (cursor < masked.length && /\s/.test(masked[cursor]!)) cursor++
      }
      if (masked[cursor] === '(') {
        const afterArgs = advanceBalancedDelimiter(masked, cursor, '(', ')')
        if (afterArgs === -1) {
          return { next: source, changed: false, wired: false }
        }
        cursor = afterArgs
      }
      // Advance to the end of the declaration line (past optional `;` or trailing line comment)
      while (cursor < next.length && next[cursor] !== '\n') cursor++
      next = `${next.slice(0, cursor)}\n${indent}${fnName}(${appVar})${next.slice(cursor)}`
    }
  }

  return {
    next,
    changed: next !== source,
    wired: callRe.test(stripJsCommentsPreservingLines(next)),
  }
}

// ============================================================================
// 1. MCP Server Capability (`project add mcp-server` + `capability.mcp_server`)
// ============================================================================

const MCP_SERVER_ROUTES = [
  '/api/mcp',
  '/.well-known/mcp/server-card.json',
  '/.well-known/glama.json',
  '/api/mcp/.well-known/glama.json',
  '/.well-known/mcptry-verify.txt',
  '/.well-known/mcp-registry-auth',
] as const

export interface AddMcpServerCapabilityOptions {
  dryRun?: boolean
  force?: boolean
  withUserKeys?: boolean
}

export interface AddMcpServerCapabilityResult {
  dir: string
  capability: 'mcp-server'
  with_user_keys?: boolean
  migration_file?: string | null
  dry_run: boolean
  already_enabled: boolean
  state: 'installed' | 'planned' | 'declared'
  missing: string[]
  files_written: string[]
  modified_files: string[]
  already_scaffolded_files?: string[]
  routes_scaffolded: string[]
  server_wired: boolean
  env_vars_required: string[]
  required_env_vars: string[]
  optional_env_vars: string[]
  config_updated: boolean
  config_snippet?: string
  capabilities: string[]
  next_steps: string[]
  notices: string[]
}

const MCP_USER_API_KEYS_SQL = `-- Per-user MCP API keys table scaffolded by \`aisaaskit project add mcp-server --with-user-keys\`.
CREATE TABLE IF NOT EXISTS user_api_keys (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT 'Default Key',
  plan TEXT NOT NULL DEFAULT 'free',
  revoked_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_user_api_keys_account ON user_api_keys(account_id);
CREATE INDEX IF NOT EXISTS idx_user_api_keys_hash ON user_api_keys(key_hash);
`

function computeNextMcpMigrationRelPath(targetDir: string, suffix: string): string {
  const migDir = resolve(targetDir, 'database', 'migrations')
  let maxNum = 0
  if (existsSync(migDir)) {
    for (const entry of readdirSync(migDir)) {
      const m = /^(\d+)_/.exec(entry)
      if (m) {
        const n = Number.parseInt(m[1]!, 10)
        if (Number.isFinite(n) && n > maxNum) maxNum = n
      }
    }
  }
  const nextNum = String(maxNum + 1).padStart(4, '0')
  return `database/migrations/${nextNum}_${suffix}.sql`
}

function hasMcpUserKeysMigration(targetDir: string): boolean {
  const migDir = resolve(targetDir, 'database', 'migrations')
  if (!existsSync(migDir)) return false
  for (const entry of readdirSync(migDir)) {
    if (!entry.endsWith('.sql')) continue
    try {
      const content = readFileSync(join(migDir, entry), 'utf8')
      if (content.includes('user_api_keys')) return true
    } catch {
      // ignore
    }
  }
  return false
}

function renderMcpServerSource(
  projectId: string,
  domain: string,
  options: { withUserKeys?: boolean } = {},
): string {
  const title = titleCaseFromSlug(projectId)
  const origin = `https://${domain}`
  const endpoint = `${origin}/api/mcp`
  const withUserKeys = Boolean(options.withUserKeys)
  const d1EnvField = withUserKeys
    ? `  DB?: {
    prepare(query: string): {
      bind(...values: unknown[]): {
        first<T = Record<string, unknown>>(): Promise<T | null>
        run(): Promise<unknown>
      }
    }
  }\n`
    : ''
  const d1LookupBlock = withUserKeys
    ? `
  const tokenDigest = await sha256Bytes(cred.token)
  const tokenHash = toHex(tokenDigest)

  // 1. Per-user D1 \`user_api_keys\` lookup (maps key_hash -> account_id for credit metering via ctx.auth.actorKey)
  if (env?.DB) {
    const row = await env.DB.prepare(
      'SELECT account_id, plan, key_prefix FROM user_api_keys WHERE key_hash = ? AND revoked_at IS NULL LIMIT 1',
    )
      .bind(tokenHash)
      .first<{ account_id: string; plan?: string | null; key_prefix?: string | null }>()
    if (row?.account_id) {
      const plan = row.plan === 'pro' ? 'pro' : 'free'
      return {
        status: 'authenticated',
        actorKey: \`account:\${row.account_id}\`,
        plan,
        isPro: plan === 'pro',
        keyPrefix: row.key_prefix ?? cred.keyPrefix,
      }
    }
  }
`
    : ''
  const staticKeyDigestLine = withUserKeys
    ? ''
    : '    const tokenDigest = await sha256Bytes(cred.token)\n'
  const creditMeteringComment = withUserKeys
    ? `      // Example per-account credit metering using ctx.auth.actorKey (e.g. "account:<id>"):
      // const accountId = ctx.auth.status === 'authenticated' ? ctx.auth.actorKey.replace(/^account:/, '') : null
`
    : ''
  return `import {
  createMcpServerHandler,
  extractMcpApiKey,
  mountMcpVerificationRoutes,
  renderMcpRegistryAuth,
  renderMcpServerCard,
  type McpAuthResult,
  type McpTelemetryEvent,
  type McpToolDefinition,
} from '@aisaaskit/agent/mcp-server'

interface McpRouteApp {
  all(path: string, handler: (c: any) => Promise<Response> | Response): unknown
  get(path: string, handler: (c: any) => Promise<Response> | Response): unknown
}

interface McpServerEnv {
  ENVIRONMENT?: string
${d1EnvField}  MCP_API_KEYS?: string
  MCP_REGISTRY_PUBLIC_KEY?: string
  GLAMA_CLAIM_TOKEN?: string
  GLAMA_MAINTAINERS?: string
  MCPTRY_VERIFY_TOKEN?: string
}

const MCP_SERVER_NAME = '${projectId}-mcp'
const MCP_SERVER_VERSION = '0.1.0'
const MCP_SERVER_TITLE = '${title} MCP Server'
const MCP_SERVER_ENDPOINT = '${endpoint}'

const starterTools: readonly McpToolDefinition<any, McpServerEnv>[] = [
  {
    name: 'get_service_status',
    title: 'Get Service Status',
    description: 'Read-only health and metadata summary for ${title}.',
    access: 'public',
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    async execute(_args, ctx) {
${creditMeteringComment}      return {
        service: '${projectId}',
        status: 'ok',
        env: ctx.runtime?.ENVIRONMENT ?? 'production',
        auth_mode: ctx.authMode,
        actor_key: ctx.auth.status === 'authenticated' ? ctx.auth.actorKey : null,
        checked_at: new Date().toISOString(),
      }
    },
  },
]

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return new Uint8Array(digest)
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!
  }
  return diff === 0
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

async function authenticateMcpRequest(
  request: Request,
  env?: McpServerEnv,
): Promise<McpAuthResult> {
  const cred = extractMcpApiKey(request)
  if (!cred) return { status: 'anonymous' }
${d1LookupBlock}
  const configuredKeys = (env?.MCP_API_KEYS ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)

  if (configuredKeys.length > 0) {
${staticKeyDigestLine}    let matched = false
    for (const key of configuredKeys) {
      const candidateDigest = await sha256Bytes(key)
      if (timingSafeEqualBytes(tokenDigest, candidateDigest)) {
        matched = true
      }
    }
    if (matched) {
      const actorHash = toHex(tokenDigest).slice(0, 24)
      return {
        status: 'authenticated',
        actorKey: \`mcp_key:\${actorHash}\`,
        plan: 'pro',
        isPro: true,
        keyPrefix: cred.keyPrefix,
      }
    }
  }

  return {
    status: 'invalid',
    reason: 'Invalid or expired API key.',
    errorCode: 'invalid_api_key',
  }
}

function recordMcpTelemetry(event: McpTelemetryEvent): void {
  // Handshakes (\`initialize\`, \`tools/list\`, \`ping\`, \`discover\`) stay separate from \`tool_call\`.
  // Forward \`event\` to D1 / Dashboard here without polluting \`tool_generated\`.
  void event
}

const mcpHandler = createMcpServerHandler<McpServerEnv>({
  name: MCP_SERVER_NAME,
  version: MCP_SERVER_VERSION,
  title: MCP_SERVER_TITLE,
  description: 'Stateless Streamable HTTP MCP server for ${title}.',
  websiteUrl: '${origin}',
  docsUrl: '${origin}/docs/mcp',
  endpoint: MCP_SERVER_ENDPOINT,
  freeApiKeyUrl: '${origin}/account',
  upgradeUrl: '${origin}/pricing',
  tools: starterTools,
  authenticate: authenticateMcpRequest,
  onTelemetry: (event) => recordMcpTelemetry(event),
})

export function buildMcpServerCard() {
  return renderMcpServerCard({
    name: MCP_SERVER_NAME,
    version: MCP_SERVER_VERSION,
    title: MCP_SERVER_TITLE,
    description: 'Stateless Streamable HTTP MCP server for ${title}.',
    endpoint: MCP_SERVER_ENDPOINT,
    websiteUrl: '${origin}',
    docsUrl: '${origin}/docs/mcp',
    authentication: {
      type: 'api_key',
      optional: true,
      headers: ['Authorization', 'X-API-Key'],
      freeApiKeyUrl: '${origin}/account',
      upgradeUrl: '${origin}/pricing',
    },
    tools: starterTools.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      access: t.access,
      annotations: t.annotations,
    })),
  })
}

export function registerMcpRoutes(app: McpRouteApp): void {
  app.all('/api/mcp', (c) => {
    let executionCtx: { waitUntil?(p: Promise<unknown>): void } | undefined
    try {
      executionCtx = c.executionCtx
    } catch {
      executionCtx = undefined
    }
    return mcpHandler(c.req.raw, c.env as McpServerEnv, executionCtx)
  })

  app.get('/.well-known/mcp/server-card.json', () => {
    return new Response(JSON.stringify(buildMcpServerCard(), null, 2), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=300',
      },
    })
  })

  mountMcpVerificationRoutes(app, {
    mcpPath: '/api/mcp',
    glamaFallback: {
      name: MCP_SERVER_NAME,
      url: '${origin}',
      mcpUrl: MCP_SERVER_ENDPOINT,
    },
  })

  app.get('/.well-known/mcp-registry-auth', (c) => {
    const pubKey = (c.env as McpServerEnv | undefined)?.MCP_REGISTRY_PUBLIC_KEY?.trim()
    if (!pubKey) {
      return new Response('MCP_REGISTRY_PUBLIC_KEY is not configured', { status: 404 })
    }
    try {
      return new Response(renderMcpRegistryAuth(pubKey), {
        status: 200,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'public, max-age=300',
        },
      })
    } catch {
      return new Response('Invalid MCP_REGISTRY_PUBLIC_KEY configuration', { status: 500 })
    }
  })
}
`
}

function renderServerJsonManifest(projectId: string, domain: string): string {
  const title = titleCaseFromSlug(projectId)
  const origin = `https://${domain}`
  const manifest = {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-10-17/server.schema.json',
    name: `${projectId}-mcp`,
    title: `${title} MCP Server`,
    description: `Stateless Streamable HTTP MCP server for ${title}.`,
    version: '0.1.0',
    websiteUrl: origin,
    remotes: [
      {
        type: 'streamable-http',
        url: `${origin}/api/mcp`,
      },
    ],
  }
  return JSON.stringify(manifest, null, 2) + '\n'
}

function renderWellKnownServerCardJson(projectId: string, domain: string): string {
  const title = titleCaseFromSlug(projectId)
  const origin = `https://${domain}`
  const card = {
    name: `${projectId}-mcp`,
    version: '0.1.0',
    title: `${title} MCP Server`,
    description: `Stateless Streamable HTTP MCP server for ${title}.`,
    websiteUrl: origin,
    docsUrl: `${origin}/docs/mcp`,
    serverInfo: {
      name: `${projectId}-mcp`,
      version: '0.1.0',
      title: `${title} MCP Server`,
    },
    protocolVersions: ['2025-06-18', '2025-03-26'],
    transport: {
      type: 'streamable-http',
      endpoint: `${origin}/api/mcp`,
    },
    remotes: [
      {
        type: 'streamable-http',
        url: `${origin}/api/mcp`,
      },
    ],
    capabilities: {
      tools: { listChanged: false },
    },
    tools: [
      {
        name: 'get_service_status',
        title: 'Get Service Status',
        description: `Read-only health and metadata summary for ${title}.`,
        access: 'public',
      },
    ],
  }
  return JSON.stringify(card, null, 2) + '\n'
}

function inspectLegacyPreV040KitDeps(dir: string): {
  hasAgentDep: boolean
  isLegacyPreV040Kit: boolean
  kitDeclared: string | null
} {
  const pkgPath = resolve(dir, 'package.json')
  let hasAgentDep = false
  let kitSpecs: string[] = []
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      hasAgentDep = Boolean(
        pkg.dependencies?.['@aisaaskit/agent'] || pkg.devDependencies?.['@aisaaskit/agent'],
      )
      kitSpecs = [
        pkg.dependencies?.['@aisaaskit/kit'],
        pkg.devDependencies?.['@aisaaskit/kit'],
        pkg.dependencies?.['@aisaas/kit'],
        pkg.devDependencies?.['@aisaas/kit'],
      ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    } catch {
      // ignore invalid package.json
    }
  }
  const kitDeclared = kitSpecs[0] ?? null
  const isLegacyPreV040Kit =
    !hasAgentDep &&
    kitSpecs.length > 0 &&
    kitSpecs.every((spec) => isSemverRangeStrictlyBelow(spec, '0.4.0-0'))
  return { hasAgentDep, isLegacyPreV040Kit, kitDeclared }
}

export function verifyMcpServerCapability(dir: string) {
  const missing: string[] = []
  const warnings: string[] = []
  const mcpServerPath = resolve(dir, 'server', 'mcp.ts')

  const { hasAgentDep, isLegacyPreV040Kit, kitDeclared } = inspectLegacyPreV040KitDeps(dir)

  if (!existsSync(mcpServerPath)) {
    if (!hasAgentDep && !isLegacyPreV040Kit) {
      missing.push('package.json @aisaaskit/agent dependency')
    }
    missing.push('server/mcp.ts')
  } else {
    const raw = readFileSync(mcpServerPath, 'utf8')
    const stripped = stripJsCommentsPreservingLines(raw)
    const hasV04McpImport =
      /\bfrom\s+['"]@aisaaskit\/agent\/mcp-server['"]/.test(stripped) ||
      /\bimport\s*\(\s*['"]@aisaaskit\/agent\/mcp-server['"]\s*\)/.test(stripped)
    const hasLegacyMcpImport =
      /\bfrom\s+['"]@aisaas(?:kit)?\/kit\/mcp-server['"]/.test(stripped) ||
      /\bimport\s*\(\s*['"]@aisaas(?:kit)?\/kit\/mcp-server['"]\s*\)/.test(stripped)

    if (isLegacyPreV040Kit && hasLegacyMcpImport && !hasV04McpImport) {
      warnings.push(
        `Legacy @aisaaskit/kit (${kitDeclared}) MCP server import detected in server/mcp.ts (@aisaaskit/kit/mcp-server). This subpath moved to @aisaaskit/agent/mcp-server in v0.4.0; run \`aisaaskit project upgrade --apply --migrate\` when ready to upgrade.`,
      )
    } else if (isLegacyPreV040Kit && !hasV04McpImport) {
      missing.push(
        'server/mcp.ts @aisaaskit/kit/mcp-server import (legacy v0.3; or upgrade to @aisaaskit/agent/mcp-server on v0.4+)',
      )
    } else {
      if (!hasAgentDep) {
        missing.push('package.json @aisaaskit/agent dependency')
      }
      if (!hasV04McpImport) {
        missing.push('server/mcp.ts @aisaaskit/agent/mcp-server import')
      }
    }
    if (!/\bcreateMcpServerHandler\s*(?:<[^>{]*>)?\s*\(/.test(stripped)) {
      missing.push('server/mcp.ts createMcpServerHandler(...)')
    }
    if (!/\bregisterMcpRoutes\b/.test(stripped)) {
      missing.push('server/mcp.ts registerMcpRoutes export')
    }
    if (!stripped.includes('/.well-known/mcp/server-card.json')) {
      missing.push('server/mcp.ts /.well-known/mcp/server-card.json route')
    }
  }

  const serverIndexPath = resolve(dir, 'server', 'index.ts')
  if (existsSync(serverIndexPath)) {
    const indexStripped = stripJsCommentsPreservingLines(readFileSync(serverIndexPath, 'utf8'))
    if (!/\bregisterMcpRoutes\s*\(/.test(indexStripped)) {
      missing.push('server/index.ts registerMcpRoutes(app)')
    }
  }

  const serverJsonPath = resolve(dir, 'server.json')
  if (!existsSync(serverJsonPath)) {
    missing.push('server.json')
  } else {
    try {
      const parsed = JSON.parse(readFileSync(serverJsonPath, 'utf8')) as Record<string, unknown>
      if (typeof parsed.name !== 'string' || !Array.isArray(parsed.remotes)) {
        missing.push('server.json (must declare name and remotes[])')
      }
    } catch {
      missing.push('server.json (invalid JSON)')
    }
  }

  const staticCardCandidates = [
    resolve(dir, 'public', '.well-known', 'mcp', 'server-card.json'),
    resolve(dir, 'web', 'public', '.well-known', 'mcp', 'server-card.json'),
  ]
  if (!staticCardCandidates.some((p) => existsSync(p))) {
    warnings.push(
      'Optional static /.well-known/mcp/server-card.json file not found (dynamic route in server/mcp.ts is active).',
    )
  }

  return {
    name: 'mcp-server' as const,
    state: missing.length === 0 ? 'installed' : 'declared',
    missing,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

export function addMcpServerCapability(
  dir: string,
  options: AddMcpServerCapabilityOptions = {},
): AddMcpServerCapabilityResult {
  const targetDir = resolve(dir)
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    throw new CliExecutionError({
      code: 'DIR_NOT_FOUND',
      category: 'args',
      reason: `Directory "${targetDir}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const configPath = resolve(targetDir, 'aisaas.config.ts')
  const profilePath = resolve(targetDir, '.aisaas', 'profile.yaml')
  if (!existsSync(configPath) && !existsSync(profilePath)) {
    throw new CliExecutionError({
      code: 'PROJECT_NOT_INITIALIZED',
      category: 'args',
      reason: `Neither aisaas.config.ts nor .aisaas/profile.yaml found in "${targetDir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit project init <name>` first or pass --dir pointing to an AISaaS project.',
    })
  }

  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const withUserKeys = Boolean(options.withUserKeys)
  const projectId = inferProjectSlug(targetDir)
  const domain = inferProductionDomain(targetDir, projectId)
  const filesWritten: string[] = []
  const alreadyScaffoldedFiles: string[] = []
  const notices: string[] = []
  const nextSteps: string[] = []

  const writeIfMissing = (relPath: string, nextContent: string): void => {
    const absPath = resolve(targetDir, relPath)
    if (existsSync(absPath)) {
      if (!force) {
        alreadyScaffoldedFiles.push(relPath)
        return
      }
      const current = readFileSync(absPath, 'utf8')
      if (current === nextContent) return
    }
    if (!dryRun) {
      mkdirSync(dirname(absPath), { recursive: true })
      writeFileSync(absPath, nextContent, 'utf8')
    }
    filesWritten.push(relPath)
  }

  // 0. Optional per-user D1 API keys migration (--with-user-keys)
  let migrationFile: string | null = null
  if (withUserKeys) {
    if (!hasMcpUserKeysMigration(targetDir)) {
      const migRel = computeNextMcpMigrationRelPath(targetDir, 'mcp_user_api_keys')
      writeIfMissing(migRel, MCP_USER_API_KEYS_SQL)
      migrationFile = migRel
    } else {
      notices.push('Existing migration defining user_api_keys detected; skipped migration creation.')
    }
  }

  // 1. server/mcp.ts
  writeIfMissing('server/mcp.ts', renderMcpServerSource(projectId, domain, { withUserKeys }))

  // 1b. Ensure @aisaaskit/agent dependency in package.json
  const pkgJsonRel = 'package.json'
  const pkgJsonAbs = resolve(targetDir, pkgJsonRel)
  if (existsSync(pkgJsonAbs)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonAbs, 'utf8')) as Record<string, unknown>
      const deps =
        pkg.dependencies && typeof pkg.dependencies === 'object' && !Array.isArray(pkg.dependencies)
          ? ({ ...(pkg.dependencies as Record<string, string>) })
          : {}
      const devDeps =
        pkg.devDependencies &&
        typeof pkg.devDependencies === 'object' &&
        !Array.isArray(pkg.devDependencies)
          ? (pkg.devDependencies as Record<string, string>)
          : {}
      if (!deps['@aisaaskit/agent'] && !devDeps['@aisaaskit/agent']) {
        deps['@aisaaskit/agent'] = `^${CLI_VERSION}`
        pkg.dependencies = Object.fromEntries(
          Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)),
        )
        if (!dryRun) {
          writeFileSync(pkgJsonAbs, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
        }
        filesWritten.push(pkgJsonRel)
      }
    } catch {
      // ignore malformed package.json
    }
  }

  // 2. server.json + static /.well-known/mcp/server-card.json
  writeIfMissing('server.json', renderServerJsonManifest(projectId, domain))
  const staticCardRel = existsSync(resolve(targetDir, 'web', 'public'))
    ? 'web/public/.well-known/mcp/server-card.json'
    : 'public/.well-known/mcp/server-card.json'
  writeIfMissing(staticCardRel, renderWellKnownServerCardJson(projectId, domain))

  if (alreadyScaffoldedFiles.length > 0) {
    notices.push(
      `Preserved existing file(s) without overwriting: ${alreadyScaffoldedFiles.join(', ')} (pass --force to overwrite).`,
    )
  }

  // 3. Wire registerMcpRoutes(app) into server/index.ts
  const serverIndexRel = 'server/index.ts'
  const serverIndexAbs = resolve(targetDir, serverIndexRel)
  let serverWired = false
  if (existsSync(serverIndexAbs)) {
    const origIndex = readFileSync(serverIndexAbs, 'utf8')
    const patched = patchServerEntryWithRegistration(origIndex, 'registerMcpRoutes', './mcp.js')
    serverWired = patched.wired
    if (patched.changed) {
      if (!dryRun) {
        writeFileSync(serverIndexAbs, patched.next, 'utf8')
      }
      filesWritten.push(serverIndexRel)
    }
  }
  if (!serverWired) {
    nextSteps.push(
      'Mount `registerMcpRoutes(app)` from `./mcp.js` in `server/index.ts` to expose `/api/mcp` and `/.well-known/mcp/server-card.json`.',
    )
  }

  // 4. Update aisaas.config.ts and .aisaas/profile.yaml
  const capabilitiesSet = new Set<string>(['mcp-server'])
  let configUpdated = false
  let configSnippet: string | undefined

  if (existsSync(configPath)) {
    const origConfig = readFileSync(configPath, 'utf8')
    const cfgRes = updateConfigWithCapability(origConfig, 'mcp-server')
    for (const c of cfgRes.capabilities) capabilitiesSet.add(c)
    if (cfgRes.customAst) {
      configSnippet = cfgRes.snippet
      notices.push(
        `aisaas.config.ts uses a custom structure; register 'mcp-server' manually: ${cfgRes.snippet}`,
      )
      nextSteps.push(`Add '${cfgRes.snippet}' to aisaas.config.ts.`)
    } else if (cfgRes.changed) {
      if (!dryRun) {
        writeFileSync(configPath, cfgRes.next, 'utf8')
      }
      filesWritten.push('aisaas.config.ts')
      configUpdated = true
    } else {
      configUpdated = true
    }
  }

  if (existsSync(profilePath)) {
    const profile = parseYaml(readFileSync(profilePath, 'utf8'))
    const existingCaps = Array.isArray(profile.capabilities)
      ? profile.capabilities.map(String)
      : []
    for (const c of existingCaps) capabilitiesSet.add(c)
    if (!existingCaps.includes('mcp-server')) {
      profile.capabilities = [...existingCaps, 'mcp-server']
      if (!dryRun) {
        writeFileSync(profilePath, stringifyYaml(profile) + '\n', 'utf8')
      }
      filesWritten.push('.aisaas/profile.yaml')
    }
  }

  if (withUserKeys) {
    nextSteps.push(
      'Apply the `user_api_keys` D1 migration and expose API key creation/revocation in `/account`; use `ctx.auth.actorKey` to meter credits per account.',
    )
  }
  nextSteps.push(
    'Add domain-specific tools in `server/mcp.ts` with explicit `access` tiers (`public` | `trial` | `authenticated` | `pro`) and `checkQuota`.',
  )
  nextSteps.push(
    'Run `aisaaskit project verify --json` and `aisaaskit project qa mcp --url https://<domain>/api/mcp --json` to verify Streamable HTTP compliance.',
  )

  const alreadyEnabled = filesWritten.length === 0
  const postReport = dryRun ? null : verifyMcpServerCapability(targetDir)

  return {
    dir: targetDir,
    capability: 'mcp-server',
    ...(withUserKeys ? { with_user_keys: true, migration_file: migrationFile } : {}),
    dry_run: dryRun,
    already_enabled: alreadyEnabled,
    state: dryRun
      ? alreadyEnabled
        ? 'installed'
        : 'planned'
      : postReport?.state === 'declared'
        ? 'declared'
        : 'installed',
    missing: dryRun ? [] : (postReport?.missing ?? []),
    files_written: filesWritten,
    modified_files: filesWritten,
    ...(alreadyScaffoldedFiles.length > 0
      ? { already_scaffolded_files: alreadyScaffoldedFiles }
      : {}),
    routes_scaffolded: [...MCP_SERVER_ROUTES],
    server_wired: serverWired,
    env_vars_required: [],
    required_env_vars: [],
    optional_env_vars: [
      'MCP_API_KEYS',
      'MCP_REGISTRY_PUBLIC_KEY',
      'GLAMA_CLAIM_TOKEN',
      'MCPTRY_VERIFY_TOKEN',
      'GLAMA_MAINTAINERS',
    ],
    config_updated: configUpdated,
    ...(configSnippet ? { config_snippet: configSnippet } : {}),
    capabilities: Array.from(capabilitiesSet),
    next_steps: nextSteps,
    notices,
  }
}

// ============================================================================
// 2. Chrome Extension Capability (`project add extension` + `capability.extension`)
// ============================================================================

export interface AddExtensionCapabilityOptions {
  dryRun?: boolean
  force?: boolean
}

export interface AddExtensionCapabilityResult {
  dir: string
  capability: 'extension'
  dry_run: boolean
  already_enabled: boolean
  state: 'installed' | 'planned' | 'declared'
  missing: string[]
  files_written: string[]
  modified_files: string[]
  already_scaffolded_files?: string[]
  server_wired?: boolean
  env_vars_required: string[]
  required_env_vars: string[]
  optional_env_vars: string[]
  config_updated: boolean
  config_snippet?: string
  capabilities: string[]
  next_steps: string[]
  notices: string[]
}

function renderExtensionManifestJson(projectId: string, domain: string): string {
  const title = titleCaseFromSlug(projectId)
  const manifest = {
    manifest_version: 3,
    name: `${title} Companion`,
    version: '0.1.0',
    description: `${title} Chrome Side Panel companion extension.`,
    permissions: ['sidePanel', 'activeTab', 'storage'],
    host_permissions: [`https://${domain}/*`],
    background: {
      service_worker: 'background.js',
      type: 'module',
    },
    side_panel: {
      default_path: 'sidepanel.html',
    },
    action: {
      default_title: `Open ${title}`,
    },
  }
  return JSON.stringify(manifest, null, 2) + '\n'
}

function renderExtensionBackgroundJs(domain: string): string {
  return `const API_ORIGIN = 'https://${domain}'
const MANIFEST = chrome.runtime.getManifest()
const CLIENT_HEADER = \`extension/\${MANIFEST.version}\`

// Keep scans alive in the MV3 service worker and open the Side Panel on toolbar click
// so long-running requests never abort on popup blur.
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {})

async function runApiHealthCheck(targetUrl) {
  const startedAt = new Date().toISOString()
  await chrome.storage.local.set({
    lastJob: { status: 'running', targetUrl, startedAt },
  })
  try {
    const res = await fetch(\`\${API_ORIGIN}/api/health?utm_source=chrome_extension\`, {
      method: 'GET',
      headers: {
        'x-aisaas-client': CLIENT_HEADER,
        accept: 'application/json',
      },
    })
    const payload = await res.json().catch(() => ({ ok: res.ok }))
    const result = {
      status: res.ok ? 'done' : 'error',
      httpStatus: res.status,
      targetUrl,
      startedAt,
      completedAt: new Date().toISOString(),
      payload,
    }
    await chrome.storage.local.set({ lastJob: result })
    return result
  } catch (err) {
    const result = {
      status: 'error',
      targetUrl,
      startedAt,
      completedAt: new Date().toISOString(),
      error: err instanceof Error ? err.message : String(err),
    }
    await chrome.storage.local.set({ lastJob: result })
    return result
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'AISAAS_RUN_JOB') {
    runApiHealthCheck(message.url ?? '')
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }))
    return true
  }
  return false
})
`
}

function renderExtensionSidepanelHtml(projectId: string): string {
  const title = titleCaseFromSlug(projectId)
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title} Side Panel</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; margin: 16px; color: #111827; }
      button { padding: 8px 14px; border-radius: 8px; border: 1px solid #d1d5db; cursor: pointer; }
      pre { background: #f3f4f6; padding: 12px; border-radius: 8px; overflow: auto; font-size: 12px; }
    </style>
  </head>
  <body>
    <h1>${title}</h1>
    <p>Runs requests in the background service worker so scans survive panel close.</p>
    <button id="run-btn" type="button">Run Check</button>
    <pre id="status">Ready.</pre>
    <script type="module" src="sidepanel.js"></script>
  </body>
</html>
`
}

function renderExtensionSidepanelJs(): string {
  return `const runBtn = document.getElementById('run-btn')
const statusEl = document.getElementById('status')

async function refreshStatus() {
  const stored = await chrome.storage.local.get('lastJob')
  if (stored.lastJob && statusEl) {
    statusEl.textContent = JSON.stringify(stored.lastJob, null, 2)
  }
}

runBtn?.addEventListener('click', async () => {
  if (statusEl) statusEl.textContent = 'Running in background service worker...'
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  const reply = await chrome.runtime.sendMessage({
    type: 'AISAAS_RUN_JOB',
    url: tab?.url ?? '',
  })
  if (statusEl) {
    statusEl.textContent = JSON.stringify(reply, null, 2)
  }
})

void refreshStatus()
`
}

function renderExtensionServerCorsTs(): string {
  return `import {
  createExtensionOriginGuard,
  type ExtensionOriginGuard,
} from '@aisaaskit/kit/http'

interface ExtensionCorsApp {
  use(
    path: string,
    handler: (c: any, next: () => Promise<void>) => Promise<Response | void>,
  ): unknown
}

export interface ExtensionCorsEnv {
  ENVIRONMENT?: string
  ALLOWED_EXTENSION_IDS?: string
  DEV_EXTENSION_IDS?: string
}

function parseIdList(raw?: string): string[] {
  return (raw ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
}

function isChromeExtensionOrigin(origin: string): boolean {
  try {
    return new URL(origin).protocol === 'chrome-extension:'
  } catch {
    return false
  }
}

/**
 * Strict Chrome Extension CORS guard backed by \`@aisaaskit/kit/http\`.
 * Enforces explicit 32-char Chrome Web Store IDs and rejects wildcards in production.
 */
export function createProjectExtensionGuard(env?: ExtensionCorsEnv): ExtensionOriginGuard {
  return createExtensionOriginGuard({
    allowedExtensionIds: parseIdList(env?.ALLOWED_EXTENSION_IDS),
    devExtensionIds: parseIdList(env?.DEV_EXTENSION_IDS),
    env: env?.ENVIRONMENT ?? 'production',
  })
}

/**
 * Mount strict Chrome Extension CORS middleware on \`/api/*\` routes.
 */
export function registerExtensionCors(app: ExtensionCorsApp): void {
  app.use('/api/*', async (c, next) => {
    const origin = c.req.header('origin')
    if (!origin || !isChromeExtensionOrigin(origin)) {
      return next()
    }
    const guard = createProjectExtensionGuard(c.env as ExtensionCorsEnv | undefined)
    const cors = guard.corsHeaders(origin)
    if (c.req.method === 'OPTIONS') {
      return new Response(null, {
        status: guard.isAllowedOrigin(origin) ? 204 : 403,
        headers: cors,
      })
    }
    if (!guard.isAllowedOrigin(origin)) {
      return new Response(JSON.stringify({ error: 'Extension origin not allowed' }), {
        status: 403,
        headers: { 'content-type': 'application/json; charset=utf-8', ...cors },
      })
    }
    await next()
    for (const [k, v] of Object.entries(cors)) {
      c.header(k, v)
    }
  })
}
`
}

function renderPackExtensionScript(): string {
  return `#!/usr/bin/env node
/**
 * Deterministic, reproducible MV3 Chrome Extension zip packager.
 * Zero external dependencies: sorts files and stamps a fixed DOS timestamp (1980-01-01)
 * so repeated runs on identical sources produce byte-identical SHA-256 archives.
 */
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const rootDir = resolve(scriptDir, '..')
const extDir = resolve(rootDir, 'extension')
const outArgIdx = process.argv.indexOf('--out')
const outPath = resolve(
  rootDir,
  outArgIdx !== -1 && process.argv[outArgIdx + 1] ? process.argv[outArgIdx + 1] : 'dist/extension.zip',
)

const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  CRC_TABLE[i] = c >>> 0
}

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function collectFiles(dir) {
  const out = []
  const walk = (curr) => {
    for (const entry of readdirSync(curr).sort()) {
      if (entry.startsWith('.') || entry.endsWith('.zip')) continue
      const full = join(curr, entry)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) out.push(full)
    }
  }
  walk(dir)
  return out.sort()
}

function buildDeterministicZip(baseDir, files) {
  const localParts = []
  const centralParts = []
  let offset = 0
  const dosTime = 0
  const dosDate = (1 << 5) | 1 // 1980-01-01
  const utf8Flag = 0x0800

  for (const abs of files) {
    const rel = relative(baseDir, abs).split('\\\\').join('/')
    const nameBuf = Buffer.from(rel, 'utf8')
    const raw = readFileSync(abs)
    const compressed = deflateRawSync(raw, { level: 9 })
    const useDeflate = compressed.length < raw.length
    const data = useDeflate ? compressed : raw
    const method = useDeflate ? 8 : 0
    const crc = crc32(raw)

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(utf8Flag, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)
    localParts.push(local, data)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(utf8Flag, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(dosTime, 12)
    central.writeUInt16LE(dosDate, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centralParts.push(central)

    offset += local.length + data.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuf, eocd])
}

const files = collectFiles(extDir)
const zipBuf = buildDeterministicZip(extDir, files)
mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, zipBuf)
const sha256 = createHash('sha256').update(zipBuf).digest('hex')
console.log(JSON.stringify({ ok: true, out: relative(rootDir, outPath), files: files.length, bytes: zipBuf.length, sha256 }))
`
}

function renderExtensionReadme(projectId: string, domain: string): string {
  const title = titleCaseFromSlug(projectId)
  return `# ${title} Chrome Extension (MV3)

## Architecture
- Uses **Side Panel** (\`side_panel\`) + **Background Service Worker** (\`background.js\`) so long-running scans never abort on popup blur.
- Sends \`x-aisaas-client: extension/<version>\` and \`utm_source=chrome_extension\` for first-class attribution.
- Strict CORS origin guard in \`server/extension-cors.ts\` (\`createExtensionOriginGuard\` from \`@aisaaskit/kit/http\`):
  - Set \`ALLOWED_EXTENSION_IDS\` in production to your 32-character Chrome Web Store extension ID.
  - Set \`DEV_EXTENSION_IDS\` only in \`.dev.vars\` for unpacked local testing.
  - Never use \`chrome-extension://*\` wildcards in production.

## Packaging
\`\`\`bash
node scripts/pack-extension.mjs
\`\`\`
Produces a deterministic archive at \`dist/extension.zip\` ready for Chrome Web Store upload (origin: \`https://${domain}\`).
`
}

// Pure-Node CRC32 + PKZIP central directory parser for zip sync verification
const ZIP_CRC_TABLE = (() => {
  const tbl = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    tbl[i] = c >>> 0
  }
  return tbl
})()

function computeBufferCrc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = ZIP_CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function readZipCentralEntries(
  zipBuf: Buffer,
): Map<string, { crc32: number; uncompressedSize: number }> | null {
  if (zipBuf.length < 22) return null
  // Locate End of Central Directory (0x06054b50) and validate exact comment length
  const minOffset = Math.max(0, zipBuf.length - 65557)
  let eocdOffset = -1
  for (let pos = zipBuf.length - 22; pos >= minOffset; pos--) {
    if (zipBuf.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = zipBuf.readUInt16LE(pos + 20)
      if (pos + 22 + commentLen === zipBuf.length) {
        eocdOffset = pos
        break
      }
    }
  }
  if (eocdOffset === -1) return null

  const diskEntries = zipBuf.readUInt16LE(eocdOffset + 8)
  const entryCount = zipBuf.readUInt16LE(eocdOffset + 10)
  if (diskEntries !== entryCount) return null
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12)
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16)
  const cdEnd = cdOffset + cdSize
  if (cdOffset > eocdOffset || cdEnd > eocdOffset) return null

  const entries = new Map<string, { crc32: number; uncompressedSize: number }>()
  let cursor = cdOffset

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdEnd || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      return null
    }
    const crc = zipBuf.readUInt32LE(cursor + 16)
    const uncompressedSize = zipBuf.readUInt32LE(cursor + 24)
    const nameLen = zipBuf.readUInt16LE(cursor + 28)
    const extraLen = zipBuf.readUInt16LE(cursor + 30)
    const commentLen = zipBuf.readUInt16LE(cursor + 32)
    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen
    if (nextCursor > cdEnd) return null
    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    entries.set(name, { crc32: crc, uncompressedSize })
    cursor = nextCursor
  }

  if (cursor !== cdEnd) return null
  return entries
}

function collectExtensionSourceFiles(extDir: string): Array<{ rel: string; abs: string }> {
  if (!existsSync(extDir)) return []
  const out: Array<{ rel: string; abs: string }> = []
  const walk = (curr: string) => {
    for (const entry of readdirSync(curr).sort()) {
      if (entry.startsWith('.') || entry.endsWith('.zip')) continue
      const full = join(curr, entry)
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) {
        out.push({ rel: relative(extDir, full).split('\\').join('/'), abs: full })
      }
    }
  }
  walk(extDir)
  return out
}

const PROHIBITED_BROAD_HOST_PATTERNS = new Set([
  '<all_urls>',
  '*://*/*',
  'https://*/*',
  'http://*/*',
])

export function verifyExtensionCapability(dir: string) {
  const missing: string[] = []
  const warnings: string[] = []
  const extDir = resolve(dir, 'extension')
  const manifestPath = resolve(extDir, 'manifest.json')

  if (!existsSync(manifestPath)) {
    missing.push('extension/manifest.json')
  } else {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        manifest_version?: unknown
        permissions?: unknown
        optional_permissions?: unknown
        host_permissions?: unknown
        content_scripts?: Array<{ matches?: unknown }>
        side_panel?: { default_path?: unknown }
        background?: { service_worker?: unknown }
      }

      if (manifest.manifest_version !== 3) {
        missing.push('extension/manifest.json (manifest_version must be 3)')
      }

      const sidePanelPath =
        typeof manifest.side_panel?.default_path === 'string'
          ? manifest.side_panel.default_path
          : null
      if (!sidePanelPath || !existsSync(resolve(extDir, sidePanelPath))) {
        missing.push('extension/manifest.json side_panel.default_path (Side Panel MV3 file missing)')
      }

      const swPath =
        typeof manifest.background?.service_worker === 'string'
          ? manifest.background.service_worker
          : null
      if (!swPath || !existsSync(resolve(extDir, swPath))) {
        missing.push('extension/manifest.json background.service_worker (service worker file missing)')
      }

      const permissionBuckets: unknown[] = [
        ...(Array.isArray(manifest.permissions) ? manifest.permissions : []),
        ...(Array.isArray(manifest.optional_permissions) ? manifest.optional_permissions : []),
        ...(Array.isArray(manifest.host_permissions) ? manifest.host_permissions : []),
        ...(Array.isArray(manifest.content_scripts)
          ? manifest.content_scripts.flatMap((cs) => (Array.isArray(cs?.matches) ? cs.matches : []))
          : []),
      ]
      const broadMatches = permissionBuckets.filter(
        (entry): entry is string =>
          typeof entry === 'string' &&
          PROHIBITED_BROAD_HOST_PATTERNS.has(entry.trim().toLowerCase()),
      )
      if (broadMatches.length > 0) {
        missing.push(
          `extension/manifest.json (overly broad host permission ${Array.from(new Set(broadMatches.map((m) => m.trim()))).join(', ')} is prohibited; <all_urls> / *://*/* / https://*/* / http://*/* are not allowed)`,
        )
      }
    } catch {
      missing.push('extension/manifest.json (invalid JSON)')
    }
  }

  // Check x-aisaas-client header in extension JS (ignoring comments)
  const extFiles = collectExtensionSourceFiles(extDir)
  const extJsText = extFiles
    .filter((f) => /\.(js|mjs|ts)$/.test(f.rel))
    .map((f) => stripJsCommentsPreservingLines(readFileSync(f.abs, 'utf8')))
    .join('\n')
  if (extFiles.length > 0 && !/x-aisaas-client/i.test(extJsText)) {
    missing.push('extension/* x-aisaas-client header (required for extension/<ver> telemetry)')
  }

  // Check server code for wildcard chrome-extension://* / permissive startsWith('chrome-extension://')
  // and require extension guard usage outside server/extension-cors.ts
  const serverFiles = collectServerFiles(dir)
  let definesExtensionGuard = false
  let usesExtensionGuardOutsideHelper = false
  for (const sf of serverFiles) {
    const stripped = stripJsCommentsPreservingLines(sf.content)
    if (/chrome-extension:\/\/\*/i.test(stripped)) {
      missing.push(
        `${sf.relPath} (wildcard chrome-extension://* origin is prohibited; use createExtensionOriginGuard)`,
      )
    }
    if (/\.startsWith\s*\(\s*['"]chrome-extension:\/\/['"]\s*\)/i.test(stripped)) {
      missing.push(
        `${sf.relPath} (permissive startsWith('chrome-extension://') origin check is prohibited; use createExtensionOriginGuard)`,
      )
    }
    const hasCoreGuardRef =
      /\bcreateExtensionOriginGuard\b/.test(stripped) ||
      /\bisAllowedExtensionOrigin\b/.test(stripped)
    if (hasCoreGuardRef) {
      definesExtensionGuard = true
    }
    if (
      sf.relPath !== 'server/extension-cors.ts' &&
      (hasCoreGuardRef ||
        /\bcreateProjectExtensionGuard\s*\(/.test(stripped) ||
        /\bregisterExtensionCors\s*\(/.test(stripped))
    ) {
      usesExtensionGuardOutsideHelper = true
    }
  }
  if (serverFiles.length > 0 && !definesExtensionGuard) {
    missing.push(
      'server/* createExtensionOriginGuard from @aisaaskit/kit/http (strict extension origin guard required)',
    )
  } else if (serverFiles.length > 0 && !usesExtensionGuardOutsideHelper) {
    missing.push(
      'server/index.ts (or route file) must wire extension origin guard outside server/extension-cors.ts (e.g. registerExtensionCors(app) or createProjectExtensionGuard)',
    )
  }

  // Check reproducible packaging script
  if (!existsSync(resolve(dir, 'scripts', 'pack-extension.mjs'))) {
    missing.push('scripts/pack-extension.mjs')
  }

  // Bidirectional zip sync check when zip exists
  const zipCandidates = [
    resolve(dir, 'dist', 'extension.zip'),
    resolve(dir, 'extension.zip'),
  ]
  const existingZip = zipCandidates.find((p) => existsSync(p))
  if (existingZip) {
    const zipEntries = readZipCentralEntries(readFileSync(existingZip))
    if (!zipEntries) {
      missing.push(`${relative(dir, existingZip)} (unreadable or corrupt zip archive)`)
    } else {
      const sourceRelSet = new Set(extFiles.map((f) => f.rel))
      const outOfSyncFiles: string[] = []
      for (const file of extFiles) {
        const buf = readFileSync(file.abs)
        const entry = zipEntries.get(file.rel)
        if (!entry || entry.uncompressedSize !== buf.length || entry.crc32 !== computeBufferCrc32(buf)) {
          outOfSyncFiles.push(file.rel)
        }
      }
      for (const zipName of zipEntries.keys()) {
        if (zipName.endsWith('/')) continue
        if (!sourceRelSet.has(zipName)) {
          outOfSyncFiles.push(`${zipName} (stale in zip)`)
        }
      }
      if (outOfSyncFiles.length > 0) {
        missing.push(
          `${relative(dir, existingZip)} out of sync with extension/ (${outOfSyncFiles.join(', ')}); re-run \`node scripts/pack-extension.mjs\``,
        )
      }
    }
  }

  return {
    name: 'extension' as const,
    state: missing.length === 0 ? 'installed' : 'declared',
    missing,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

export function addExtensionCapability(
  dir: string,
  options: AddExtensionCapabilityOptions = {},
): AddExtensionCapabilityResult {
  const targetDir = resolve(dir)
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    throw new CliExecutionError({
      code: 'DIR_NOT_FOUND',
      category: 'args',
      reason: `Directory "${targetDir}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const configPath = resolve(targetDir, 'aisaas.config.ts')
  const profilePath = resolve(targetDir, '.aisaas', 'profile.yaml')
  if (!existsSync(configPath) && !existsSync(profilePath)) {
    throw new CliExecutionError({
      code: 'PROJECT_NOT_INITIALIZED',
      category: 'args',
      reason: `Neither aisaas.config.ts nor .aisaas/profile.yaml found in "${targetDir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit project init <name>` first or pass --dir pointing to an AISaaS project.',
    })
  }

  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const projectId = inferProjectSlug(targetDir)
  const domain = inferProductionDomain(targetDir, projectId)
  const filesWritten: string[] = []
  const alreadyScaffoldedFiles: string[] = []
  const notices: string[] = []
  const nextSteps: string[] = []

  const writeIfMissing = (relPath: string, nextContent: string): void => {
    const absPath = resolve(targetDir, relPath)
    if (existsSync(absPath)) {
      if (!force) {
        alreadyScaffoldedFiles.push(relPath)
        return
      }
      const current = readFileSync(absPath, 'utf8')
      if (current === nextContent) return
    }
    if (!dryRun) {
      mkdirSync(dirname(absPath), { recursive: true })
      writeFileSync(absPath, nextContent, 'utf8')
    }
    filesWritten.push(relPath)
  }

  // 1. MV3 Extension files (Side Panel + Background Service Worker + strict headers)
  writeIfMissing('extension/manifest.json', renderExtensionManifestJson(projectId, domain))
  writeIfMissing('extension/background.js', renderExtensionBackgroundJs(domain))
  writeIfMissing('extension/sidepanel.html', renderExtensionSidepanelHtml(projectId))
  writeIfMissing('extension/sidepanel.js', renderExtensionSidepanelJs())
  writeIfMissing('extension/README.md', renderExtensionReadme(projectId, domain))

  // 2. Deterministic reproducible zip script
  writeIfMissing('scripts/pack-extension.mjs', renderPackExtensionScript())

  // 3. Server-side strict extension origin guard using @aisaaskit/kit/http
  writeIfMissing('server/extension-cors.ts', renderExtensionServerCorsTs())

  if (alreadyScaffoldedFiles.length > 0) {
    notices.push(
      `Preserved existing file(s) without overwriting: ${alreadyScaffoldedFiles.join(', ')} (pass --force to overwrite).`,
    )
  }

  // 3b. Wire registerExtensionCors(app) into server/index.ts
  const serverIndexRel = 'server/index.ts'
  const serverIndexAbs = resolve(targetDir, serverIndexRel)
  let serverWired = false
  if (existsSync(serverIndexAbs)) {
    const origIndex = readFileSync(serverIndexAbs, 'utf8')
    const patched = patchServerEntryWithRegistration(
      origIndex,
      'registerExtensionCors',
      './extension-cors.js',
    )
    serverWired = patched.wired
    if (patched.changed) {
      if (!dryRun) {
        writeFileSync(serverIndexAbs, patched.next, 'utf8')
      }
      filesWritten.push(serverIndexRel)
    }
  }

  // 4. Document ALLOWED_EXTENSION_IDS / DEV_EXTENSION_IDS in .dev.vars.example
  const devVarsRel = '.dev.vars.example'
  const devVarsAbs = resolve(targetDir, devVarsRel)
  const existingDevVars = existsSync(devVarsAbs) ? readFileSync(devVarsAbs, 'utf8') : ''
  const extEnvVars = ['ALLOWED_EXTENSION_IDS', 'DEV_EXTENSION_IDS'] as const
  const missingEnvVars = extEnvVars.filter(
    (key) => !new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`, 'm').test(existingDevVars),
  )
  if (missingEnvVars.length > 0) {
    const lines: string[] = []
    if (!existingDevVars.includes('# Chrome Extension CORS')) {
      lines.push('# Chrome Extension CORS (@aisaaskit/kit/http createExtensionOriginGuard)')
    }
    for (const key of missingEnvVars) {
      lines.push(
        key === 'ALLOWED_EXTENSION_IDS'
          ? `${key}= # comma-separated 32-char Chrome Web Store extension IDs (never use *)`
          : `${key}= # optional unpacked local/sandbox extension IDs (ignored in production)`,
      )
    }
    const prefix =
      existingDevVars.length === 0
        ? ''
        : existingDevVars.endsWith('\n\n')
          ? ''
          : existingDevVars.endsWith('\n')
            ? '\n'
            : '\n\n'
    const nextDevVars = `${existingDevVars}${prefix}${lines.join('\n')}\n`
    if (!dryRun) {
      writeFileSync(devVarsAbs, nextDevVars, 'utf8')
    }
    filesWritten.push(devVarsRel)
  }

  // 5. Update aisaas.config.ts and .aisaas/profile.yaml
  const capabilitiesSet = new Set<string>(['extension'])
  let configUpdated = false
  let configSnippet: string | undefined

  if (existsSync(configPath)) {
    const origConfig = readFileSync(configPath, 'utf8')
    const cfgRes = updateConfigWithCapability(origConfig, 'extension')
    for (const c of cfgRes.capabilities) capabilitiesSet.add(c)
    if (cfgRes.customAst) {
      configSnippet = cfgRes.snippet
      notices.push(
        `aisaas.config.ts uses a custom structure; register 'extension' manually: ${cfgRes.snippet}`,
      )
      nextSteps.push(`Add '${cfgRes.snippet}' to aisaas.config.ts.`)
    } else if (cfgRes.changed) {
      if (!dryRun) {
        writeFileSync(configPath, cfgRes.next, 'utf8')
      }
      filesWritten.push('aisaas.config.ts')
      configUpdated = true
    } else {
      configUpdated = true
    }
  }

  if (existsSync(profilePath)) {
    const profile = parseYaml(readFileSync(profilePath, 'utf8'))
    const existingCaps = Array.isArray(profile.capabilities)
      ? profile.capabilities.map(String)
      : []
    for (const c of existingCaps) capabilitiesSet.add(c)
    if (!existingCaps.includes('extension')) {
      profile.capabilities = [...existingCaps, 'extension']
      if (!dryRun) {
        writeFileSync(profilePath, stringifyYaml(profile) + '\n', 'utf8')
      }
      filesWritten.push('.aisaas/profile.yaml')
    }
  }

  nextSteps.push(
    'Wire `createProjectExtensionGuard(c.env)` from `server/extension-cors.ts` into your extension API routes and set `ALLOWED_EXTENSION_IDS` in production.',
  )
  nextSteps.push(
    'Run `node scripts/pack-extension.mjs` to produce a deterministic `dist/extension.zip` archive and `aisaaskit project verify --json` to validate MV3 & origin guard checks.',
  )

  const alreadyEnabled = filesWritten.length === 0
  const postReport = dryRun ? null : verifyExtensionCapability(targetDir)

  return {
    dir: targetDir,
    capability: 'extension',
    dry_run: dryRun,
    already_enabled: alreadyEnabled,
    state: dryRun
      ? alreadyEnabled
        ? 'installed'
        : 'planned'
      : postReport?.state === 'declared'
        ? 'declared'
        : 'installed',
    missing: dryRun ? [] : (postReport?.missing ?? []),
    files_written: filesWritten,
    modified_files: filesWritten,
    ...(alreadyScaffoldedFiles.length > 0
      ? { already_scaffolded_files: alreadyScaffoldedFiles }
      : {}),
    server_wired: serverWired,
    env_vars_required: [],
    required_env_vars: [],
    optional_env_vars: ['ALLOWED_EXTENSION_IDS', 'DEV_EXTENSION_IDS'],
    config_updated: configUpdated,
    ...(configSnippet ? { config_snippet: configSnippet } : {}),
    capabilities: Array.from(capabilitiesSet),
    next_steps: nextSteps,
    notices,
  }
}
