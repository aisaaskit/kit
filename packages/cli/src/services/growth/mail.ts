import { randomBytes } from 'node:crypto'
import {
  controlApiPath,
  EXIT_CODES,
  type CommandSpec,
} from '@aisaaskit/contracts'
import { getArrayFlag, getBooleanFlag, getStringFlag, type FlagValue } from '../../core/argv.js'
import {
  ConsoleHttpError,
  consoleFetchJson,
  resolveConsoleConnection,
  type ConsoleTargetEnv,
} from '../../core/console-client.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import type { CommandContext, CommandRegistry } from '../../core/registry.js'

export const MAIL_USER_AGENT = 'AISaaSKit-CLI/1.0'
const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me'
const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'

export interface ResolveGmailTokenOptions {
  env?: ConsoleTargetEnv
  flags?: Record<string, FlagValue>
  cwd?: string
  url?: string
  token?: string
  allowInsecureHttp?: boolean
  fetchImpl?: typeof fetch
}

export interface GmailProfile {
  email: string
  messages_total: number
  threads_total: number
  history_id: string
}

export interface GmailMessageSummary {
  id: string
  thread_id: string
  date: string
  from: string
  to: string
  subject: string
  snippet: string
  labels: string[]
}

export interface GmailMessageDetail {
  id: string
  thread_id: string
  message_id_header: string
  date: string
  from: string
  to: string
  cc: string
  subject: string
  labels: string[]
  body: string
}

export interface GmailEmailInput {
  to: string
  subject: string
  body: string
  htmlBody?: string
  cc?: string
  replyTo?: string
  threadId?: string
  headers?: Record<string, string>
}

export interface GmailDraftResult {
  draft_id: string
  message_id: string
  thread_id: string
  to: string
  subject: string
  sent: false
}

export interface GmailSendResult {
  message_id: string
  thread_id: string
  labels: string[]
  to: string
  subject: string
  sent: true
}

export interface GmailModifyResult {
  id: string
  thread_id: string
  labels: string[]
}

export interface GmailThreadMessage {
  id: string
  thread_id: string
  date: string
  from: string
  to: string
  subject: string
  snippet: string
  labels: string[]
  auto_submitted: string
  precedence: string
  return_path: string
}

export interface GmailThreadDetail {
  id: string
  history_id: string
  messages: GmailThreadMessage[]
}

interface GmailRawHeader {
  name?: string
  value?: string
}

interface GmailRawPart {
  mimeType?: string
  filename?: string
  body?: { data?: string; size?: number }
  headers?: GmailRawHeader[]
  parts?: GmailRawPart[]
}

interface GmailRawMessage {
  id?: string
  threadId?: string
  labelIds?: string[]
  snippet?: string
  payload?: GmailRawPart
}

interface VaultResolvePayload {
  ok?: boolean
  credentials?: Record<
    string,
    {
      env_vars?: Record<string, string>
      payload?: {
        refresh_token?: string
        client_id?: string
        client_secret?: string
      }
    }
  >
  env_vars?: Record<string, string>
}

const MAIL_LOCAL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/
const MAIL_DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const MAIL_TLD_RE = /^[a-z]{2,63}$/
// RFC 5322 specials that must be enclosed in double quotes if used in a display name
const UNQUOTED_DISPLAY_NAME_FORBIDDEN_RE = /[()<>@,;:\\".[\]\x00-\x1f\x7f]/
const PROTECTED_MIME_HEADERS = new Set([
  'to',
  'cc',
  'bcc',
  'from',
  'subject',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'in-reply-to',
  'references',
])

interface ParsedAddressPart {
  raw: string
  displayName?: string
  quoted: boolean
  addr: string
}

/**
 * Splits a comma-separated RFC 5322 address list while respecting double-quoted display names
 * (e.g. `"Doe, John" <j@x.com>, alice@example.com`). Returns `null` if quotes are unbalanced.
 */
function splitAddressList(raw: string): string[] | null {
  const parts: string[] = []
  let current = ''
  let inQuotes = false
  let escaped = false

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && inQuotes) {
      current += ch
      escaped = true
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      current += ch
      continue
    }
    if (ch === ',' && !inQuotes) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }

  if (inQuotes || escaped) return null
  parts.push(current)
  return parts
}

function unescapeQuotedDisplayName(quoted: string): string | null {
  if (quoted.length < 2 || !quoted.startsWith('"') || !quoted.endsWith('"')) return null
  let out = ''
  let escaped = false
  for (let i = 1; i < quoted.length - 1; i += 1) {
    const ch = quoted[i]!
    if (escaped) {
      out += ch
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '"') {
      return null
    }
    out += ch
  }
  return escaped ? null : out
}

function parseValidatedAddressPart(part: string): ParsedAddressPart | null {
  const trimmed = part.trim()
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null

  if (!trimmed.includes('<') && !trimmed.includes('>')) {
    if (!isStrictEmailAddress(trimmed)) return null
    return { raw: trimmed, quoted: false, addr: trimmed }
  }

  const ltIdx = trimmed.indexOf('<')
  const gtIdx = trimmed.indexOf('>')
  if (
    ltIdx < 0 ||
    gtIdx !== trimmed.length - 1 ||
    trimmed.indexOf('<', ltIdx + 1) !== -1 ||
    trimmed.indexOf('>', ltIdx + 1) !== gtIdx
  ) {
    return null
  }

  const addr = trimmed.slice(ltIdx + 1, gtIdx)
  if (!isStrictEmailAddress(addr)) return null

  const displayRaw = trimmed.slice(0, ltIdx).trim()
  if (!displayRaw) {
    return { raw: trimmed, quoted: false, addr }
  }

  if (displayRaw.startsWith('"') || displayRaw.endsWith('"')) {
    const unescaped = unescapeQuotedDisplayName(displayRaw)
    if (unescaped === null) return null
    return { raw: trimmed, displayName: unescaped, quoted: true, addr }
  }

  if (UNQUOTED_DISPLAY_NAME_FORBIDDEN_RE.test(displayRaw)) {
    return null
  }

  return { raw: trimmed, displayName: displayRaw, quoted: false, addr }
}

export function isStrictEmailAddress(raw: string): boolean {
  if (typeof raw !== 'string' || /[\r\n\0]/.test(raw)) return false
  const normalized = raw.trim().toLowerCase()
  if (!normalized || normalized.length > 254 || /\s/.test(normalized)) return false
  const atIndex = normalized.indexOf('@')
  if (atIndex <= 0 || atIndex !== normalized.lastIndexOf('@')) return false
  const local = normalized.slice(0, atIndex)
  const domain = normalized.slice(atIndex + 1)
  if (local.length === 0 || local.length > 64 || domain.length === 0) return false
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false
  if (!MAIL_LOCAL_RE.test(local)) return false
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false
  const labels = domain.split('.')
  if (labels.length < 2) return false
  for (const label of labels) {
    if (!MAIL_DOMAIN_LABEL_RE.test(label)) return false
  }
  return MAIL_TLD_RE.test(labels[labels.length - 1]!)
}

export function validateMailAddressHeader(raw: string, field: 'to' | 'cc' | 'from'): string {
  const errCode = field === 'from' ? 'INVALID_SENDER_EMAIL' : 'INVALID_RECIPIENT_EMAIL'
  const invalid = (detail: string): never => {
    throw new CliExecutionError({
      code: errCode,
      category: 'args',
      reason: `Invalid --${field} email address: "${detail}"`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (typeof raw !== 'string' || /[\r\n\0]/.test(raw) || raw.trim().length === 0) {
    invalid(String(raw ?? ''))
  }
  const rawParts = splitAddressList(raw)
  if (!rawParts) {
    invalid(raw)
  }
  if (field === 'from' && rawParts!.length !== 1) {
    invalid(raw)
  }
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const rawPart of rawParts!) {
    const part = rawPart.trim()
    if (!part) {
      invalid(raw)
    }
    const parsed = parseValidatedAddressPart(part)
    if (!parsed) {
      invalid(part)
    }
    const key = parsed!.addr.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      deduped.push(parsed!.raw)
    }
  }
  return deduped.join(', ')
}

/**
 * Formats a validated address header for RFC 2822 / RFC 2047 MIME serialization,
 * RFC 2047 encoding any non-ASCII display names while preserving ASCII quoted names.
 */
export function formatMailAddressHeaderForMime(validatedHeader: string): string {
  const rawParts = splitAddressList(validatedHeader)
  if (!rawParts) return sanitizeHeaderValue(validatedHeader)
  const formatted: string[] = []
  for (const rawPart of rawParts) {
    const parsed = parseValidatedAddressPart(rawPart)
    if (!parsed) {
      formatted.push(sanitizeHeaderValue(rawPart))
      continue
    }
    if (!parsed.displayName) {
      formatted.push(parsed.raw)
      continue
    }
    if (/^[\x20-\x7E]*$/.test(parsed.displayName)) {
      formatted.push(parsed.raw)
    } else {
      formatted.push(`${encodeHeaderSubject(parsed.displayName)} <${parsed.addr}>`)
    }
  }
  return formatted.join(', ')
}

function resolveRemoteEnv(ctx: CommandContext, fallback: 'sandbox' | 'production' = 'production'): 'sandbox' | 'production' {
  const raw = ctx.env ?? getStringFlag(ctx.flags, 'env')
  return raw === 'sandbox' ? 'sandbox' : fallback
}

function parseLimit(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

function parseLabelFlags(flags: Record<string, FlagValue>, key: string): string[] {
  const values = getArrayFlag(flags, key)
  const out: string[] = []
  for (const raw of values) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim()
      if (trimmed && !out.includes(trimmed)) {
        out.push(trimmed)
      }
    }
  }
  return out
}

export function sanitizeHeaderValue(value: string): string {
  return value.replace(/\0/g, '').replace(/[\r\n]+/g, ' ').trim()
}

/**
 * Encodes non-ASCII header text using RFC 2047 §2 Base64 encoded-words.
 * Each encoded-word is strictly <= 75 octets (`=?UTF-8?B?` [10] + max 60 b64 chars [from <= 45 UTF-8 bytes] + `?=` [2] = 72 <= 75),
 * split strictly on Unicode code-point boundaries and folded with `\r\n `.
 */
export function encodeHeaderSubject(subject: string): string {
  const clean = sanitizeHeaderValue(subject)
  if (/^[\x20-\x7E]*$/.test(clean) && !clean.includes('=?')) return clean

  const MAX_CHUNK_UTF8_BYTES = 45
  const words: string[] = []
  let current = ''
  let currentBytes = 0

  for (const ch of clean) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (currentBytes > 0 && currentBytes + chBytes > MAX_CHUNK_UTF8_BYTES) {
      words.push(`=?UTF-8?B?${Buffer.from(current, 'utf8').toString('base64')}?=`)
      current = ch
      currentBytes = chBytes
    } else {
      current += ch
      currentBytes += chBytes
    }
  }
  if (current.length > 0) {
    words.push(`=?UTF-8?B?${Buffer.from(current, 'utf8').toString('base64')}?=`)
  }
  return words.join('\r\n ')
}

function assertNonBlankMailContent(subject: string, body: string): { subject: string; body: string } {
  const cleanSubject = sanitizeHeaderValue(subject)
  if (!cleanSubject) {
    throw new CliExecutionError({
      code: 'INVALID_SUBJECT',
      category: 'args',
      reason: 'Email --subject cannot be empty or whitespace-only.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (typeof body !== 'string' || body.trim().length === 0) {
    throw new CliExecutionError({
      code: 'INVALID_BODY',
      category: 'args',
      reason: 'Email --body cannot be empty or whitespace-only.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return { subject: cleanSubject, body }
}

function wrapBase64MimeBody(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n')
  const b64 = Buffer.from(normalized, 'utf8').toString('base64')
  const lines: string[] = []
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76))
  }
  return lines.join('\r\n')
}

function validateCustomMimeHeaders(headers?: Record<string, string>): Array<[string, string]> {
  if (!headers) return []
  const validated: Array<[string, string]> = []
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = rawKey.trim()
    if (!key || !/^[A-Za-z0-9-]+$/.test(key) || /[\r\n\0]/.test(rawKey)) {
      throw new CliExecutionError({
        code: 'INVALID_HEADER',
        category: 'args',
        reason: `Invalid MIME header name: "${rawKey}"`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    if (PROTECTED_MIME_HEADERS.has(key.toLowerCase())) {
      throw new CliExecutionError({
        code: 'INVALID_HEADER',
        category: 'args',
        reason: `Header "${key}" cannot be overridden via custom headers.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    if (typeof rawValue !== 'string' || /[\r\n\0]/.test(rawValue)) {
      throw new CliExecutionError({
        code: 'INVALID_HEADER',
        category: 'args',
        reason: `Invalid MIME header value for "${key}": CR/LF/NUL characters are not allowed.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    validated.push([key, rawValue.trim()])
  }
  return validated
}

function toBase64Url(input: string): string {
  return Buffer.from(input, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function decodeBase64Url(raw: string): string {
  if (!raw) return ''
  const normalized = raw.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  try {
    return Buffer.from(padded, 'base64').toString('utf8')
  } catch {
    return ''
  }
}

export function decodeHtmlEntitiesBasic(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ''
    })
    .replace(/&#(\d+);/g, (_, num: string) => {
      const code = Number.parseInt(num, 10)
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ''
    })
}

function stripHtmlToText(rawHtml: string): string {
  const stripped = rawHtml
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  return decodeHtmlEntitiesBasic(stripped)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function extractHeaderMap(headers?: GmailRawHeader[]): Record<string, string> {
  const map: Record<string, string> = {}
  for (const h of headers ?? []) {
    const name = (h.name ?? '').toLowerCase()
    if (name && !(name in map)) {
      map[name] = h.value ?? ''
    }
  }
  return map
}

function isAttachmentPart(part: GmailRawPart): boolean {
  const hdrs = extractHeaderMap(part.headers)
  const disposition = (hdrs['content-disposition'] ?? '').trim()
  return /^attachment\b/i.test(disposition)
}

export function extractMessageBody(payload?: GmailRawPart): string {
  if (!payload || isAttachmentPart(payload)) return ''
  const mime = (payload.mimeType ?? '').toLowerCase()
  const bodyData = payload.body?.data ?? ''
  if (mime === 'text/plain' && bodyData) {
    return decodeBase64Url(bodyData).trim()
  }

  const plainChunks: string[] = []
  const htmlChunks: string[] = []

  const walk = (node: GmailRawPart): void => {
    if (isAttachmentPart(node)) return
    const nodeMime = (node.mimeType ?? '').toLowerCase()
    const nodeData = node.body?.data ?? ''
    if (nodeMime === 'text/plain' && nodeData) {
      const decoded = decodeBase64Url(nodeData).trim()
      if (decoded) plainChunks.push(decoded)
    } else if (nodeMime === 'text/html' && nodeData) {
      const decoded = stripHtmlToText(decodeBase64Url(nodeData))
      if (decoded) htmlChunks.push(decoded)
    }
    for (const child of node.parts ?? []) {
      walk(child)
    }
  }

  for (const part of payload.parts ?? []) {
    walk(part)
  }

  if (plainChunks.length > 0) return plainChunks.join('\n\n')
  if (htmlChunks.length > 0) return htmlChunks.join('\n\n')
  if (bodyData) {
    const decoded = decodeBase64Url(bodyData)
    return mime.includes('html') ? stripHtmlToText(decoded) : decoded.trim()
  }
  return ''
}

function extractGmailApiError(data: unknown, status: number): string {
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>
    if (rec.error && typeof rec.error === 'object') {
      const errObj = rec.error as Record<string, unknown>
      if (typeof errObj.message === 'string' && errObj.message.trim()) {
        return errObj.message.trim()
      }
    }
    if (typeof rec.error === 'string' && rec.error.trim()) return rec.error.trim()
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message.trim()
  }
  return `HTTP ${status}`
}

function sleepDelayMs(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolvePromise) => setTimeout(resolvePromise, ms)) : Promise.resolve()
}

async function gmailApiRequest<T>(
  accessToken: string,
  path: string,
  opts?: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
    params?: Array<[string, string]>
    body?: unknown
    fetchImpl?: typeof fetch
    idempotent?: boolean
    maxRetries?: number
    retryBaseDelayMs?: number
  },
): Promise<T> {
  const fetchFn = opts?.fetchImpl ?? globalThis.fetch
  const method = opts?.method ?? 'GET'
  const isIdempotent = opts?.idempotent ?? method !== 'POST'
  const maxRetries = opts?.maxRetries ?? 2
  const retryBaseDelayMs = opts?.retryBaseDelayMs ?? 200
  const url = new URL(`${GMAIL_API_BASE}${path}`)
  for (const [k, v] of opts?.params ?? []) {
    url.searchParams.append(k, v)
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': MAIL_USER_AGENT,
  }
  let serialized: string | undefined
  if (opts?.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    serialized = JSON.stringify(opts.body)
  }

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let res: Response
    try {
      res = await fetchFn(url.toString(), {
        method,
        headers,
        body: serialized,
        signal: AbortSignal.timeout(15_000),
      })
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      throw new CliExecutionError({
        code: isTimeout ? 'GMAIL_TIMEOUT' : 'GMAIL_NETWORK_ERROR',
        category: 'remote',
        reason: `Gmail API request failed: ${err instanceof Error ? err.message : String(err)}`,
        exitCode: isTimeout ? EXIT_CODES.TIMEOUT : EXIT_CODES.EXECUTION_FAILED,
        retryable: true,
      })
    }

    const text = await res.text()
    let parsed: unknown = {}
    if (text.trim()) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = { error: text.slice(0, 200) }
      }
    }

    if (res.ok) {
      return parsed as T
    }

    const canRetryStatus =
      res.status === 429 || (res.status >= 500 && res.status < 600 && isIdempotent)

    if (canRetryStatus && attempt < maxRetries) {
      const retryAfterSec = Number(res.headers.get('retry-after'))
      const waitMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(5_000, retryAfterSec * 1000)
          : retryBaseDelayMs * 2 ** attempt
      await sleepDelayMs(waitMs)
      continue
    }

    throw new CliExecutionError({
      code: res.status === 401 ? 'GMAIL_AUTH_FAILED' : `GMAIL_HTTP_${res.status}`,
      category: 'remote',
      reason: `Gmail API error (HTTP ${res.status}): ${extractGmailApiError(parsed, res.status)}`,
      exitCode: res.status === 401 ? EXIT_CODES.AWAITING_AUTH : EXIT_CODES.EXECUTION_FAILED,
      retryable: res.status === 429 || res.status >= 500,
    })
  }

  throw new CliExecutionError({
    code: 'GMAIL_REQUEST_FAILED',
    category: 'remote',
    reason: 'Gmail API request exhausted retries.',
    exitCode: EXIT_CODES.EXECUTION_FAILED,
    retryable: true,
  })
}

interface ShortLivedGmailAccessTokenPayload {
  ok?: boolean
  access_token?: string
  expires_in?: number
  token_type?: string
  data?: {
    access_token?: string
  }
}

/**
 * Resolves a short-lived Gmail OAuth access token strictly in memory via AISaaS Console:
 * 1. First calls `POST /v1/control/credentials/gmail/access-token` (never requests client_secret/refresh_token).
 * 2. Only if the Console returns HTTP 404 (legacy Dashboard compatibility), falls back to
 *    `POST /v1/control/credentials/resolve` and exchanges the token at Google OAuth2.
 */
export async function resolveGmailToken(opts: ResolveGmailTokenOptions = {}): Promise<string> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const conn = resolveConsoleConnection({
    flags: opts.flags,
    cwd: opts.cwd,
    targetEnv: opts.env ?? 'production',
    url: opts.url,
    token: opts.token,
    allowInsecureHttp: opts.allowInsecureHttp,
  })

  try {
    const shortLived = await consoleFetchJson<ShortLivedGmailAccessTokenPayload>(
      conn,
      controlApiPath('/credentials/gmail/access-token'),
      {
        method: 'POST',
        body: {},
        headers: {
          'User-Agent': MAIL_USER_AGENT,
        },
        fetchImpl: fetchFn,
        timeoutMs: 15_000,
      },
    )
    const tokenFromEndpoint = (
      shortLived?.access_token ??
      shortLived?.data?.access_token ??
      ''
    ).trim()
    if (!tokenFromEndpoint) {
      throw new CliExecutionError({
        code: 'GMAIL_TOKEN_EXCHANGE_FAILED',
        category: 'authorization',
        reason: 'Console Gmail access-token endpoint returned an empty access_token.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
      })
    }
    return tokenFromEndpoint
  } catch (err) {
    const isNotFound =
      (err instanceof ConsoleHttpError && err.status === 404) ||
      (err instanceof CliExecutionError && err.code === 'HTTP_404')
    if (!isNotFound) {
      throw err
    }
  }

  const vaultData = await consoleFetchJson<VaultResolvePayload>(
    conn,
    controlApiPath('/credentials/resolve'),
    {
      method: 'POST',
      body: { keys: ['gmail_oauth'] },
      headers: {
        'User-Agent': MAIL_USER_AGENT,
      },
      fetchImpl: fetchFn,
      timeoutMs: 15_000,
    },
  )

  const gmailEntry = vaultData?.credentials?.gmail_oauth
  const envVars = {
    ...(vaultData?.env_vars ?? {}),
    ...(gmailEntry?.env_vars ?? {}),
  }
  const refreshToken = (
    envVars.GMAIL_REFRESH_TOKEN ??
    gmailEntry?.payload?.refresh_token ??
    ''
  ).trim()
  const clientId = (
    envVars.GMAIL_CLIENT_ID ??
    gmailEntry?.payload?.client_id ??
    ''
  ).trim()
  const clientSecret = (
    envVars.GMAIL_CLIENT_SECRET ??
    gmailEntry?.payload?.client_secret ??
    ''
  ).trim()

  if (!refreshToken || !clientId || !clientSecret) {
    throw new CliExecutionError({
      code: 'GMAIL_OAUTH_NOT_CONFIGURED',
      category: 'authorization',
      reason: 'gmail_oauth credential is not authorized in AISaaS Console Vault.',
      hint: 'Authorize gmail_oauth in Console Sources -> Credentials and retry.',
      exitCode: EXIT_CODES.AWAITING_AUTH,
    })
  }

  const form = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  })

  let tokRes: Response
  try {
    tokRes = await fetchFn(GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': MAIL_USER_AGENT,
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err) {
    throw new CliExecutionError({
      code: 'GMAIL_TOKEN_EXCHANGE_NETWORK_ERROR',
      category: 'remote',
      reason: `Gmail OAuth token exchange failed: ${err instanceof Error ? err.message : String(err)}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
    })
  }

  const tokText = await tokRes.text()
  let tokData: Record<string, unknown> = {}
  if (tokText.trim()) {
    try {
      tokData = JSON.parse(tokText) as Record<string, unknown>
    } catch {
      tokData = {}
    }
  }

  const accessToken = typeof tokData.access_token === 'string' ? tokData.access_token.trim() : ''
  if (!tokRes.ok || !accessToken) {
    const errDetail =
      (typeof tokData.error_description === 'string' && tokData.error_description.trim()) ||
      (typeof tokData.error === 'string' && tokData.error.trim()) ||
      `HTTP ${tokRes.status}`
    throw new CliExecutionError({
      code: 'GMAIL_TOKEN_EXCHANGE_FAILED',
      category: 'authorization',
      reason: `Gmail OAuth token refresh failed: ${errDetail}`,
      exitCode: EXIT_CODES.AWAITING_AUTH,
    })
  }

  return accessToken
}

export async function gmailGetProfile(
  accessToken: string,
  opts?: { fetchImpl?: typeof fetch },
): Promise<GmailProfile> {
  const prof = await gmailApiRequest<{
    emailAddress?: string
    messagesTotal?: number
    threadsTotal?: number
    historyId?: string
  }>(accessToken, '/profile', { fetchImpl: opts?.fetchImpl })

  return {
    email: prof.emailAddress ?? '',
    messages_total: Number(prof.messagesTotal ?? 0) || 0,
    threads_total: Number(prof.threadsTotal ?? 0) || 0,
    history_id: String(prof.historyId ?? ''),
  }
}

export async function gmailListMessages(
  accessToken: string,
  opts?: {
    query?: string
    limit?: number
    label?: string
    concurrency?: number
    fetchImpl?: typeof fetch
  },
): Promise<GmailMessageSummary[]> {
  const maxResults = Math.max(1, Math.min(50, Math.trunc(opts?.limit ?? 10)))
  const params: Array<[string, string]> = [['maxResults', String(maxResults)]]
  if (opts?.query && opts.query.trim()) {
    params.push(['q', opts.query.trim()])
  }
  if (opts?.label && opts.label.trim()) {
    params.push(['labelIds', opts.label.trim()])
  }

  const res = await gmailApiRequest<{ messages?: Array<{ id?: string; threadId?: string }> }>(
    accessToken,
    '/messages',
    { params, fetchImpl: opts?.fetchImpl },
  )

  const refs = (Array.isArray(res.messages) ? res.messages : []).filter(
    (ref): ref is { id: string; threadId?: string } => typeof ref?.id === 'string' && ref.id.length > 0,
  )
  if (refs.length === 0) return []

  const concurrency = Math.max(1, Math.min(10, Math.trunc(opts?.concurrency ?? 5)))
  const results: Array<GmailMessageSummary | null> = new Array(refs.length).fill(null)
  let nextIdx = 0

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx
      nextIdx += 1
      if (idx >= refs.length) return
      const ref = refs[idx]!
      try {
        const meta = await gmailApiRequest<GmailRawMessage>(
          accessToken,
          `/messages/${encodeURIComponent(ref.id)}`,
          {
            params: [
              ['format', 'metadata'],
              ['metadataHeaders', 'From'],
              ['metadataHeaders', 'To'],
              ['metadataHeaders', 'Subject'],
              ['metadataHeaders', 'Date'],
            ],
            fetchImpl: opts?.fetchImpl,
          },
        )
        const hdrs = extractHeaderMap(meta.payload?.headers)
        results[idx] = {
          id: meta.id ?? ref.id,
          thread_id: meta.threadId ?? ref.threadId ?? '',
          date: hdrs.date ?? '',
          from: hdrs.from ?? '',
          to: hdrs.to ?? '',
          subject: hdrs.subject || '(no subject)',
          snippet: decodeHtmlEntitiesBasic(meta.snippet ?? ''),
          labels: Array.isArray(meta.labelIds) ? meta.labelIds : [],
        }
      } catch (err) {
        // Tolerate individual deleted/vanished messages (404) without aborting the entire list
        if (err instanceof CliExecutionError && err.code === 'GMAIL_HTTP_404') {
          results[idx] = null
          continue
        }
        throw err
      }
    }
  }

  const workerCount = Math.min(concurrency, refs.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results.filter((item): item is GmailMessageSummary => item !== null)
}

export async function gmailReadMessage(
  accessToken: string,
  messageId: string,
  opts?: { maxChars?: number; fetchImpl?: typeof fetch },
): Promise<GmailMessageDetail> {
  const msg = await gmailApiRequest<GmailRawMessage>(
    accessToken,
    `/messages/${encodeURIComponent(messageId)}`,
    {
      params: [['format', 'full']],
      fetchImpl: opts?.fetchImpl,
    },
  )
  const hdrs = extractHeaderMap(msg.payload?.headers)
  let body = extractMessageBody(msg.payload)
  const maxChars = opts?.maxChars ?? 8000
  if (maxChars > 0 && body.length > maxChars) {
    body = `${body.slice(0, maxChars)}\n... [truncated]`
  }

  return {
    id: msg.id ?? messageId,
    thread_id: msg.threadId ?? '',
    message_id_header: hdrs['message-id'] ?? '',
    date: hdrs.date ?? '',
    from: hdrs.from ?? '',
    to: hdrs.to ?? '',
    cc: hdrs.cc ?? '',
    subject: hdrs.subject || '(no subject)',
    labels: Array.isArray(msg.labelIds) ? msg.labelIds : [],
    body,
  }
}

async function buildRawEmailMessage(
  accessToken: string,
  input: GmailEmailInput,
  opts?: { fetchImpl?: typeof fetch },
): Promise<{ raw: string; threadId?: string }> {
  const validatedTo = validateMailAddressHeader(input.to, 'to')
  const validatedCc =
    input.cc !== undefined && input.cc.trim().length > 0
      ? validateMailAddressHeader(input.cc, 'cc')
      : undefined
  const { subject, body } = assertNonBlankMailContent(input.subject, input.body)
  const customHeaders = validateCustomMimeHeaders(input.headers)

  const headerLines: string[] = [
    `To: ${formatMailAddressHeaderForMime(validatedTo)}`,
    `Subject: ${encodeHeaderSubject(subject)}`,
  ]
  if (validatedCc) {
    headerLines.push(`Cc: ${formatMailAddressHeaderForMime(validatedCc)}`)
  }
  for (const [k, v] of customHeaders) {
    headerLines.push(`${k}: ${sanitizeHeaderValue(v)}`)
  }

  let resolvedThreadId = input.threadId?.trim() || undefined
  if (input.replyTo && input.replyTo.trim()) {
    const orig = await gmailApiRequest<GmailRawMessage>(
      accessToken,
      `/messages/${encodeURIComponent(input.replyTo.trim())}`,
      {
        params: [
          ['format', 'metadata'],
          ['metadataHeaders', 'Message-ID'],
          ['metadataHeaders', 'References'],
          ['metadataHeaders', 'Subject'],
        ],
        fetchImpl: opts?.fetchImpl,
      },
    )
    if (orig.threadId) {
      resolvedThreadId = orig.threadId
    }
    const origHeaders = extractHeaderMap(orig.payload?.headers)
    if (origHeaders['message-id']) {
      const msgId = sanitizeHeaderValue(origHeaders['message-id'])
      headerLines.push(`In-Reply-To: ${msgId}`)
      const refs = sanitizeHeaderValue(origHeaders.references ?? '')
      headerLines.push(`References: ${refs ? `${refs} ${msgId}` : msgId}`)
    }
  }

  headerLines.push('MIME-Version: 1.0')
  const encodedTextBody = wrapBase64MimeBody(body)

  let rfc2822: string
  if (input.htmlBody && input.htmlBody.trim().length > 0) {
    const boundary = `----=_Part_${randomBytes(12).toString('hex')}`
    const encodedHtmlBody = wrapBase64MimeBody(input.htmlBody)
    headerLines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`)
    rfc2822 = [
      headerLines.join('\r\n'),
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      encodedTextBody,
      `--${boundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      encodedHtmlBody,
      `--${boundary}--`,
    ].join('\r\n')
  } else {
    headerLines.push('Content-Type: text/plain; charset="UTF-8"')
    headerLines.push('Content-Transfer-Encoding: base64')
    rfc2822 = `${headerLines.join('\r\n')}\r\n\r\n${encodedTextBody}`
  }

  return {
    raw: toBase64Url(rfc2822),
    threadId: resolvedThreadId,
  }
}

export async function gmailCreateDraft(
  accessToken: string,
  input: GmailEmailInput,
  opts?: { fetchImpl?: typeof fetch },
): Promise<GmailDraftResult> {
  const { raw, threadId } = await buildRawEmailMessage(accessToken, input, opts)
  const payload: Record<string, unknown> = {
    message: {
      raw,
      ...(threadId ? { threadId } : {}),
    },
  }
  const created = await gmailApiRequest<{
    id?: string
    message?: { id?: string; threadId?: string }
  }>(accessToken, '/drafts', {
    method: 'POST',
    body: payload,
    fetchImpl: opts?.fetchImpl,
  })

  return {
    draft_id: created.id ?? '',
    message_id: created.message?.id ?? '',
    thread_id: created.message?.threadId ?? threadId ?? '',
    to: input.to,
    subject: input.subject,
    sent: false,
  }
}

export async function gmailSendMessage(
  accessToken: string,
  input: GmailEmailInput,
  opts?: { fetchImpl?: typeof fetch },
): Promise<GmailSendResult> {
  const { raw, threadId } = await buildRawEmailMessage(accessToken, input, opts)
  const payload: Record<string, unknown> = {
    raw,
    ...(threadId ? { threadId } : {}),
  }
  const sent = await gmailApiRequest<{
    id?: string
    threadId?: string
    labelIds?: string[]
  }>(accessToken, '/messages/send', {
    method: 'POST',
    body: payload,
    fetchImpl: opts?.fetchImpl,
  })

  return {
    message_id: sent.id ?? '',
    thread_id: sent.threadId ?? threadId ?? '',
    labels: Array.isArray(sent.labelIds) ? sent.labelIds : [],
    to: input.to,
    subject: input.subject,
    sent: true,
  }
}

export async function gmailModifyMessage(
  accessToken: string,
  messageId: string,
  input: { addLabels?: string[]; removeLabels?: string[] },
  opts?: { fetchImpl?: typeof fetch },
): Promise<GmailModifyResult> {
  const payload: Record<string, unknown> = {}
  if (input.addLabels && input.addLabels.length > 0) {
    payload.addLabelIds = input.addLabels
  }
  if (input.removeLabels && input.removeLabels.length > 0) {
    payload.removeLabelIds = input.removeLabels
  }
  const updated = await gmailApiRequest<{
    id?: string
    threadId?: string
    labelIds?: string[]
  }>(accessToken, `/messages/${encodeURIComponent(messageId)}/modify`, {
    method: 'POST',
    idempotent: true,
    body: payload,
    fetchImpl: opts?.fetchImpl,
  })

  return {
    id: updated.id ?? messageId,
    thread_id: updated.threadId ?? '',
    labels: Array.isArray(updated.labelIds) ? updated.labelIds : [],
  }
}

export async function gmailGetThread(
  accessToken: string,
  threadId: string,
  opts?: { fetchImpl?: typeof fetch },
): Promise<GmailThreadDetail> {
  const res = await gmailApiRequest<{
    id?: string
    historyId?: string
    messages?: GmailRawMessage[]
  }>(accessToken, `/threads/${encodeURIComponent(threadId)}`, {
    params: [
      ['format', 'metadata'],
      ['metadataHeaders', 'From'],
      ['metadataHeaders', 'To'],
      ['metadataHeaders', 'Subject'],
      ['metadataHeaders', 'Date'],
      ['metadataHeaders', 'Auto-Submitted'],
      ['metadataHeaders', 'Precedence'],
      ['metadataHeaders', 'Return-Path'],
    ],
    fetchImpl: opts?.fetchImpl,
  })

  const messages: GmailThreadMessage[] = (res.messages ?? []).map((msg) => {
    const hdrs = extractHeaderMap(msg.payload?.headers)
    return {
      id: msg.id ?? '',
      thread_id: msg.threadId ?? threadId,
      date: hdrs.date ?? '',
      from: hdrs.from ?? '',
      to: hdrs.to ?? '',
      subject: hdrs.subject || '(no subject)',
      snippet: decodeHtmlEntitiesBasic(msg.snippet ?? ''),
      labels: Array.isArray(msg.labelIds) ? msg.labelIds : [],
      auto_submitted: hdrs['auto-submitted'] ?? '',
      precedence: hdrs.precedence ?? '',
      return_path: hdrs['return-path'] ?? '',
    }
  })

  return {
    id: res.id ?? threadId,
    history_id: String(res.historyId ?? ''),
    messages,
  }
}

// --- Command Specifications ---

const MAIL_AUTH_COMMON_PROPS = {
  env: {
    type: 'string',
    enum: ['sandbox', 'production'],
    default: 'production',
    description: 'AISaaS Console environment for resolving gmail_oauth from Credential Vault',
  },
  url: { type: 'string', description: 'Optional AISaaS Console URL override' },
  token: { type: 'string', description: 'Optional AISaaS Console API token override' },
  'allow-insecure-http': {
    type: 'boolean',
    default: false,
    description: 'Allow non-HTTPS localhost Console URL in tests/local dev',
  },
}

const MAIL_PROFILE_SPEC: CommandSpec = {
  id: 'growth.mail.profile',
  path: ['growth', 'mail', 'profile'],
  summary: 'Show connected Gmail account profile using zero-secret in-memory Console Vault OAuth',
  inputSchema: {
    type: 'object',
    properties: {
      ...MAIL_AUTH_COMMON_PROPS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      email: { type: 'string' },
      messages_total: { type: 'number' },
      threads_total: { type: 'number' },
      history_id: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['mail.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying Gmail connectivity and active mailbox identity via Console Vault'],
  avoidWhen: [],
  examples: ['aisaaskit growth mail profile --json'],
}

const MAIL_LIST_SPEC: CommandSpec = {
  id: 'growth.mail.list',
  path: ['growth', 'mail', 'list'],
  summary: 'List or search Gmail messages with optional query, limit, and label filter',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Gmail search query (e.g. "from:paddle newer_than:7d")' },
      q: { type: 'string', description: 'Short alias for --query' },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: 'Max messages to return (1-50)' },
      n: { type: 'integer', minimum: 1, maximum: 50, description: 'Short alias for --limit' },
      label: { type: 'string', description: 'Optional Gmail label ID filter (e.g. INBOX, UNREAD, SENT)' },
      ...MAIL_AUTH_COMMON_PROPS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      count: { type: 'number' },
      query: { type: 'string' },
      messages: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['mail.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Searching inbox messages, replies, directory notices, or billing alerts'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth mail list --query "newer_than:7d" --limit 10 --json',
    'aisaaskit growth mail list -q "from:saashub" -n 5 --label INBOX --json',
  ],
}

const MAIL_READ_SPEC: CommandSpec = {
  id: 'growth.mail.read',
  path: ['growth', 'mail', 'read'],
  summary: 'Read full headers and decoded body of a Gmail message by ID',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Gmail message ID (can also be passed as positional <message_id>)' },
      'max-chars': { type: 'integer', minimum: 1, default: 8000, description: 'Max body characters to return' },
      ...MAIL_AUTH_COMMON_PROPS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      thread_id: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      subject: { type: 'string' },
      body: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['mail.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting the full text body and threading headers of a specific Gmail message'],
  avoidWhen: [],
  examples: ['aisaaskit growth mail read 18c9f001 --max-chars 4000 --json'],
}

const MAIL_DRAFT_SPEC: CommandSpec = {
  id: 'growth.mail.draft',
  path: ['growth', 'mail', 'draft'],
  summary: 'Create a Gmail draft (optionally threaded as a reply) without sending',
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'string', description: 'Recipient email address' },
      subject: { type: 'string', description: 'Email subject line' },
      body: { type: 'string', description: 'Plain-text email body' },
      cc: { type: 'string', description: 'Optional CC email address(es)' },
      'reply-to': { type: 'string', description: 'Optional Gmail message ID to thread this draft onto' },
      ...MAIL_AUTH_COMMON_PROPS,
    },
    required: ['to', 'subject', 'body'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      draft_id: { type: 'string' },
      message_id: { type: 'string' },
      thread_id: { type: 'string' },
      sent: { type: 'boolean' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['mail.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Preparing an outbound email draft in Gmail for human review before sending'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth mail draft --to editor@example.com --subject "Quick note" --body "Hello..." --json',
  ],
}

const MAIL_SEND_SPEC: CommandSpec = {
  id: 'growth.mail.send',
  path: ['growth', 'mail', 'send'],
  summary: 'Send an email via Gmail (supports --dry-run preview and optional --reply-to threading)',
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'string', description: 'Recipient email address' },
      subject: { type: 'string', description: 'Email subject line' },
      body: { type: 'string', description: 'Plain-text email body' },
      cc: { type: 'string', description: 'Optional CC email address(es)' },
      'reply-to': { type: 'string', description: 'Optional Gmail message ID to reply in-thread' },
      ...MAIL_AUTH_COMMON_PROPS,
    },
    required: ['to', 'subject', 'body'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      message_id: { type: 'string' },
      thread_id: { type: 'string' },
      sent: { type: 'boolean' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['mail.send'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Sending an approved outbound email or threaded reply through Gmail'],
  avoidWhen: ['Bulk unverified cold outreach without dedup/cap — use `aisaaskit growth outreach send` instead'],
  examples: [
    'aisaaskit growth mail send --to editor@example.com --subject "Update" --body "Hi..." --env sandbox --dry-run --json',
  ],
}

const MAIL_MODIFY_SPEC: CommandSpec = {
  id: 'growth.mail.modify',
  path: ['growth', 'mail', 'modify'],
  summary: 'Add or remove Gmail labels on a message (e.g. --remove-label UNREAD)',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Gmail message ID (can also be passed as positional <message_id>)' },
      'add-label': { type: 'string', description: 'Gmail label ID(s) to add (repeatable or comma-separated)' },
      'remove-label': { type: 'string', description: 'Gmail label ID(s) to remove (repeatable or comma-separated)' },
      ...MAIL_AUTH_COMMON_PROPS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      thread_id: { type: 'string' },
      labels: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['mail.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Marking messages read, archiving, or tagging triaged emails in Gmail'],
  avoidWhen: [],
  examples: ['aisaaskit growth mail modify 18c9f001 --remove-label UNREAD --json'],
}

export function registerMailService(registry: CommandRegistry): void {
  registry.register(
    MAIL_PROFILE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const accessToken = await resolveGmailToken({
        env,
        flags: ctx.flags,
        cwd: ctx.cwd,
        allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      })
      const profile = await gmailGetProfile(accessToken)
      return okResult(MAIL_PROFILE_SPEC.id, profile)
    },
    { service: 'growth', owner: 'builtin' },
  )

  registry.register(
    MAIL_LIST_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const query = (
        getStringFlag(ctx.flags, 'query') ??
        getStringFlag(ctx.flags, 'q') ??
        ''
      ).trim()
      const limit = parseLimit(
        getStringFlag(ctx.flags, 'limit') ?? getStringFlag(ctx.flags, 'n'),
        10,
        1,
        50,
      )
      const label = getStringFlag(ctx.flags, 'label')?.trim() || undefined

      const accessToken = await resolveGmailToken({
        env,
        flags: ctx.flags,
        cwd: ctx.cwd,
        allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      })
      const messages = await gmailListMessages(accessToken, { query, limit, label })
      return okResult(MAIL_LIST_SPEC.id, {
        count: messages.length,
        query,
        ...(label ? { label } : {}),
        messages,
      })
    },
    { service: 'growth', owner: 'builtin' },
  )

  registry.register(
    MAIL_READ_SPEC,
    async (ctx) => {
      const messageId = (
        getStringFlag(ctx.flags, 'id') ??
        ctx.positionals[0] ??
        ''
      ).trim()
      if (!messageId) {
        throw new CliExecutionError({
          code: 'MISSING_MESSAGE_ID',
          category: 'args',
          reason: 'Missing Gmail message ID. Pass `<message_id>` or `--id <message_id>`.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const maxChars = parseLimit(getStringFlag(ctx.flags, 'max-chars'), 8000, 1, 200_000)
      const env = resolveRemoteEnv(ctx)
      const accessToken = await resolveGmailToken({
        env,
        flags: ctx.flags,
        cwd: ctx.cwd,
        allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      })
      const message = await gmailReadMessage(accessToken, messageId, { maxChars })
      return okResult(MAIL_READ_SPEC.id, message)
    },
    { service: 'growth', owner: 'builtin' },
  )

  registry.register(
    MAIL_DRAFT_SPEC,
    async (ctx) => {
      const to = validateMailAddressHeader(getStringFlag(ctx.flags, 'to')!, 'to')
      const { subject, body } = assertNonBlankMailContent(
        getStringFlag(ctx.flags, 'subject') ?? '',
        getStringFlag(ctx.flags, 'body') ?? '',
      )
      const rawCc = getStringFlag(ctx.flags, 'cc')
      const cc = rawCc !== undefined && rawCc.length > 0 ? validateMailAddressHeader(rawCc, 'cc') : undefined
      const replyTo = getStringFlag(ctx.flags, 'reply-to')?.trim() || undefined

      if (ctx.dryRun) {
        return okResult(MAIL_DRAFT_SPEC.id, {
          dry_run: true,
          sent: false,
          to,
          subject,
          body,
          ...(cc ? { cc } : {}),
          ...(replyTo ? { reply_to: replyTo } : {}),
          body_length: body.length,
          body_preview: body.slice(0, 300),
        })
      }

      const env = resolveRemoteEnv(ctx)
      const accessToken = await resolveGmailToken({
        env,
        flags: ctx.flags,
        cwd: ctx.cwd,
        allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      })
      const draft = await gmailCreateDraft(accessToken, { to, subject, body, cc, replyTo })
      return okResult(MAIL_DRAFT_SPEC.id, draft)
    },
    { service: 'growth', owner: 'builtin' },
  )

  registry.register(
    MAIL_SEND_SPEC,
    async (ctx) => {
      const to = validateMailAddressHeader(getStringFlag(ctx.flags, 'to')!, 'to')
      const { subject, body } = assertNonBlankMailContent(
        getStringFlag(ctx.flags, 'subject') ?? '',
        getStringFlag(ctx.flags, 'body') ?? '',
      )
      const rawCc = getStringFlag(ctx.flags, 'cc')
      const cc = rawCc !== undefined && rawCc.length > 0 ? validateMailAddressHeader(rawCc, 'cc') : undefined
      const replyTo = getStringFlag(ctx.flags, 'reply-to')?.trim() || undefined

      if (ctx.dryRun) {
        return okResult(MAIL_SEND_SPEC.id, {
          dry_run: true,
          sent: false,
          to,
          subject,
          body,
          ...(cc ? { cc } : {}),
          ...(replyTo ? { reply_to: replyTo } : {}),
          body_length: body.length,
          body_preview: body.slice(0, 300),
        })
      }

      const env = resolveRemoteEnv(ctx)
      const accessToken = await resolveGmailToken({
        env,
        flags: ctx.flags,
        cwd: ctx.cwd,
        allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      })
      const sent = await gmailSendMessage(accessToken, { to, subject, body, cc, replyTo })
      return okResult(MAIL_SEND_SPEC.id, sent)
    },
    { service: 'growth', owner: 'builtin' },
  )

  registry.register(
    MAIL_MODIFY_SPEC,
    async (ctx) => {
      const messageId = (
        getStringFlag(ctx.flags, 'id') ??
        ctx.positionals[0] ??
        ''
      ).trim()
      if (!messageId) {
        throw new CliExecutionError({
          code: 'MISSING_MESSAGE_ID',
          category: 'args',
          reason: 'Missing Gmail message ID. Pass `<message_id>` or `--id <message_id>`.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const addLabels = parseLabelFlags(ctx.flags, 'add-label')
      const removeLabels = parseLabelFlags(ctx.flags, 'remove-label')
      if (addLabels.length === 0 && removeLabels.length === 0) {
        throw new CliExecutionError({
          code: 'MISSING_LABEL_ACTION',
          category: 'args',
          reason: 'Specify at least one --add-label or --remove-label.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const env = resolveRemoteEnv(ctx)
      const accessToken = await resolveGmailToken({
        env,
        flags: ctx.flags,
        cwd: ctx.cwd,
        allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      })
      const updated = await gmailModifyMessage(accessToken, messageId, {
        addLabels,
        removeLabels,
      })
      return okResult(MAIL_MODIFY_SPEC.id, updated)
    },
    { service: 'growth', owner: 'builtin' },
  )
}
