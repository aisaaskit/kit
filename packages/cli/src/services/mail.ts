import {
  controlApiPath,
  EXIT_CODES,
  type CommandSpec,
} from '@aisaaskit/core/contracts'
import { getArrayFlag, getBooleanFlag, getStringFlag, type FlagValue } from '../core/argv.js'
import {
  consoleFetchJson,
  resolveConsoleConnection,
  type ConsoleTargetEnv,
} from '../core/console-client.js'
import { CliExecutionError, okResult } from '../core/envelope.js'
import type { CommandContext, CommandRegistry } from '../core/registry.js'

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
  cc?: string
  replyTo?: string
  threadId?: string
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

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim()
}

function encodeHeaderSubject(subject: string): string {
  const clean = sanitizeHeaderValue(subject)
  if (/^[\x20-\x7E]*$/.test(clean)) return clean
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`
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

function decodeHtmlEntitiesBasic(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, num: string) => {
      const code = Number.parseInt(num, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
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

function extractMessageBody(payload?: GmailRawPart): string {
  if (!payload) return ''
  const mime = (payload.mimeType ?? '').toLowerCase()
  const bodyData = payload.body?.data ?? ''
  if (mime === 'text/plain' && bodyData) {
    return decodeBase64Url(bodyData).trim()
  }

  const plainChunks: string[] = []
  const htmlChunks: string[] = []

  const walk = (node: GmailRawPart): void => {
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

async function gmailApiRequest<T>(
  accessToken: string,
  path: string,
  opts?: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
    params?: Array<[string, string]>
    body?: unknown
    fetchImpl?: typeof fetch
  },
): Promise<T> {
  const fetchFn = opts?.fetchImpl ?? globalThis.fetch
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

  let res: Response
  try {
    res = await fetchFn(url.toString(), {
      method: opts?.method ?? 'GET',
      headers,
      body: serialized,
      signal: AbortSignal.timeout(20_000),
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

  if (!res.ok) {
    throw new CliExecutionError({
      code: res.status === 401 ? 'GMAIL_AUTH_FAILED' : `GMAIL_HTTP_${res.status}`,
      category: 'remote',
      reason: `Gmail API error (HTTP ${res.status}): ${extractGmailApiError(parsed, res.status)}`,
      exitCode: res.status === 401 ? EXIT_CODES.AWAITING_AUTH : EXIT_CODES.EXECUTION_FAILED,
      retryable: res.status === 429 || res.status >= 500,
    })
  }

  return parsed as T
}

/**
 * Resolves `gmail_oauth` strictly in memory via AISaaS Console Encrypted Vault
 * (`POST /v1/control/credentials/resolve`) and exchanges a short-lived Google OAuth
 * access token at `https://oauth2.googleapis.com/token`. Never reads local secret
 * files and never prints or logs credentials.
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

  const refs = Array.isArray(res.messages) ? res.messages : []
  const items: GmailMessageSummary[] = []
  for (const ref of refs) {
    if (!ref.id) continue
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
    items.push({
      id: meta.id ?? ref.id,
      thread_id: meta.threadId ?? ref.threadId ?? '',
      date: hdrs.date ?? '',
      from: hdrs.from ?? '',
      to: hdrs.to ?? '',
      subject: hdrs.subject || '(no subject)',
      snippet: decodeHtmlEntitiesBasic(meta.snippet ?? ''),
      labels: Array.isArray(meta.labelIds) ? meta.labelIds : [],
    })
  }
  return items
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
  const headerLines: string[] = [
    `To: ${sanitizeHeaderValue(input.to)}`,
    `Subject: ${encodeHeaderSubject(input.subject)}`,
  ]
  if (input.cc && input.cc.trim()) {
    headerLines.push(`Cc: ${sanitizeHeaderValue(input.cc)}`)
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
  headerLines.push('Content-Type: text/plain; charset="UTF-8"')

  const rfc2822 = `${headerLines.join('\r\n')}\r\n\r\n${input.body.replace(/\r?\n/g, '\r\n')}`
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
  id: 'mail.profile',
  path: ['mail', 'profile'],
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
  examples: ['aisaaskit mail profile --json'],
}

const MAIL_LIST_SPEC: CommandSpec = {
  id: 'mail.list',
  path: ['mail', 'list'],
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
    'aisaaskit mail list --query "newer_than:7d" --limit 10 --json',
    'aisaaskit mail list -q "from:saashub" -n 5 --label INBOX --json',
  ],
}

const MAIL_READ_SPEC: CommandSpec = {
  id: 'mail.read',
  path: ['mail', 'read'],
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
  examples: ['aisaaskit mail read 18c9f001 --max-chars 4000 --json'],
}

const MAIL_DRAFT_SPEC: CommandSpec = {
  id: 'mail.draft',
  path: ['mail', 'draft'],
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
    'aisaaskit mail draft --to editor@example.com --subject "Quick note" --body "Hello..." --json',
  ],
}

const MAIL_SEND_SPEC: CommandSpec = {
  id: 'mail.send',
  path: ['mail', 'send'],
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
    'aisaaskit mail send --to editor@example.com --subject "Update" --body "Hi..." --dry-run --json',
  ],
}

const MAIL_MODIFY_SPEC: CommandSpec = {
  id: 'mail.modify',
  path: ['mail', 'modify'],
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
  examples: ['aisaaskit mail modify 18c9f001 --remove-label UNREAD --json'],
}

export function registerMailService(registry: CommandRegistry): void {
  registry.registerService(
    'mail',
    'builtin',
    'Zero-secret Gmail operations backed by AISaaS Console Encrypted Vault (profile, list, read, draft, send, modify)',
  )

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
    { service: 'mail', owner: 'builtin' },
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
    { service: 'mail', owner: 'builtin' },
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
    { service: 'mail', owner: 'builtin' },
  )

  registry.register(
    MAIL_DRAFT_SPEC,
    async (ctx) => {
      const to = getStringFlag(ctx.flags, 'to')!.trim()
      const subject = getStringFlag(ctx.flags, 'subject')!.trim()
      const body = getStringFlag(ctx.flags, 'body')!
      const cc = getStringFlag(ctx.flags, 'cc')?.trim() || undefined
      const replyTo = getStringFlag(ctx.flags, 'reply-to')?.trim() || undefined

      if (ctx.dryRun) {
        return okResult(MAIL_DRAFT_SPEC.id, {
          dry_run: true,
          sent: false,
          to,
          subject,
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
    { service: 'mail', owner: 'builtin' },
  )

  registry.register(
    MAIL_SEND_SPEC,
    async (ctx) => {
      const to = getStringFlag(ctx.flags, 'to')!.trim()
      const subject = getStringFlag(ctx.flags, 'subject')!.trim()
      const body = getStringFlag(ctx.flags, 'body')!
      const cc = getStringFlag(ctx.flags, 'cc')?.trim() || undefined
      const replyTo = getStringFlag(ctx.flags, 'reply-to')?.trim() || undefined

      if (ctx.dryRun) {
        return okResult(MAIL_SEND_SPEC.id, {
          dry_run: true,
          sent: false,
          to,
          subject,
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
    { service: 'mail', owner: 'builtin' },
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
    { service: 'mail', owner: 'builtin' },
  )
}
