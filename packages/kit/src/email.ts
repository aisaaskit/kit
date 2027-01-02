import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type KeyValueStore,
  type SqlDatabaseAdapter,
  type SqlDialect,
} from './adapters.js'
import type {
  CommerceAccountCreatedEvent,
  CommerceHooks,
  CommercePaymentEvent,
  CommerceSubscriptionEvent,
} from './commerce.js'
import {
  base64UrlEncodeBytes,
  bytesToHex,
  sha256HexAsync,
  timingSafeEqualString,
} from './_crypto.js'
import { resolveFetchImpl } from './_fetch.js'

/**
 * Zero-dependency email capture, RFC 8058 one-click unsubscribe,
 * transactional/lifecycle email sending (Resend / Postmark / AWS SES SigV4 /
 * Cloudflare Email Workers / Webhook / Dry-Run),
 * 11 brand-themeable responsive HTML + Plain Text templates,
 * declarative commerce & credits email triggers,
 * and idempotent lifecycle drip batch execution.
 *
 * Compatible with Cloudflare Workers (D1 / Web Crypto / Fetch) and Node 20+.
 */

export type EmailSubscriberStatus = 'active' | 'unsubscribed' | 'bounced'

export type EmailProvider =
  | 'resend'
  | 'webhook'
  | 'dry_run'
  | 'postmark'
  | 'aws_ses'
  | 'cloudflare_email'

export type LifecycleEmailKind =
  | 'welcome'
  | 'activation_nudge'
  | 'export_delivery'
  | 'winback'
  | 'credits_low_80pct'
  | 'credits_depleted'
  | 'payment_failed_dunning'
  | 'payment_receipt'
  | 'async_job_completed'
  | 'magic_link_otp'
  | 'weekly_usage_summary'

export type EmailDatabaseLike = D1DatabaseLike | SqlDatabaseAdapter

export interface EmailSubscriberRecord {
  id: string
  email: string
  status: EmailSubscriberStatus
  source: string | null
  utmSource: string | null
  utmMedium: string | null
  utmCampaign: string | null
  unsubscribeToken: string
  metadata: Record<string, unknown>
  subscribedAt: string
  unsubscribedAt: string | null
  updatedAt: string
}

export interface EmailSendRecord {
  sendId: string
  subscriberId: string
  sequenceStep: string
  kind: LifecycleEmailKind | string
  provider: EmailProvider | string
  providerMessageId: string | null
  status: string
  error: string | null
  attempts?: number
  sentAt: string
}

interface RawSubscriberRow {
  id: string
  email: string
  status: EmailSubscriberStatus
  source: string | null
  utm_source: string | null
  utm_medium: string | null
  utm_campaign: string | null
  unsubscribe_token: string
  metadata_json: string | null
  subscribed_at: string
  unsubscribed_at: string | null
  updated_at: string
}

export function buildEmailSubscribersSchemaStatements(
  dialect: SqlDialect = 'sqlite',
): readonly string[] {
  if (dialect === 'mysql') {
    return [
      `CREATE TABLE IF NOT EXISTS email_subscribers (
  id VARCHAR(191) PRIMARY KEY,
  email VARCHAR(191) NOT NULL UNIQUE,
  status VARCHAR(32) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unsubscribed', 'bounced')),
  source TEXT,
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  unsubscribe_token VARCHAR(191) NOT NULL UNIQUE,
  metadata_json TEXT NOT NULL,
  subscribed_at VARCHAR(64) NOT NULL,
  unsubscribed_at VARCHAR(64),
  updated_at VARCHAR(64) NOT NULL,
  INDEX idx_email_subscribers_status (status, subscribed_at)
)`,
      `CREATE TABLE IF NOT EXISTS email_sends (
  send_id VARCHAR(191) PRIMARY KEY,
  subscriber_id VARCHAR(191) NOT NULL,
  sequence_step VARCHAR(191) NOT NULL,
  kind VARCHAR(64) NOT NULL,
  provider VARCHAR(64) NOT NULL,
  provider_message_id VARCHAR(191),
  status VARCHAR(32) NOT NULL,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 1,
  sent_at VARCHAR(64) NOT NULL,
  UNIQUE(subscriber_id, sequence_step),
  INDEX idx_email_sends_step (sequence_step, status)
)`,
    ]
  }

  return [
    `CREATE TABLE IF NOT EXISTS email_subscribers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unsubscribed', 'bounced')),
  source TEXT,
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  unsubscribe_token TEXT NOT NULL UNIQUE,
  metadata_json TEXT NOT NULL,
  subscribed_at TEXT NOT NULL,
  unsubscribed_at TEXT,
  updated_at TEXT NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS email_sends (
  send_id TEXT PRIMARY KEY,
  subscriber_id TEXT NOT NULL,
  sequence_step TEXT NOT NULL,
  kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_message_id TEXT,
  status TEXT NOT NULL,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 1,
  sent_at TEXT NOT NULL,
  UNIQUE(subscriber_id, sequence_step)
)`,
    `CREATE INDEX IF NOT EXISTS idx_email_subscribers_status ON email_subscribers(status, subscribed_at)`,
    `CREATE INDEX IF NOT EXISTS idx_email_sends_step ON email_sends(sequence_step, status)`,
  ]
}

export const EMAIL_SUBSCRIBERS_SCHEMA_SQL: string = buildEmailSubscribersSchemaStatements()
  .map((stmt) => `${stmt};`)
  .join('\n\n')

const MAX_EMAIL_LENGTH = 254
const MAX_LOCAL_LENGTH = 64
const LOCAL_PART_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const TLD_RE = /^[a-z]{2,63}$/

export function normalizeEmail(email: string): string {
  if (typeof email !== 'string') return ''
  return email.trim().toLowerCase()
}

export function isValidEmail(email: string): boolean {
  if (typeof email !== 'string' || /[\r\n\0]/.test(email)) return false
  const normalized = normalizeEmail(email)
  if (!normalized || normalized.length > MAX_EMAIL_LENGTH) return false
  if (/\s/.test(normalized)) return false

  const atIndex = normalized.indexOf('@')
  if (atIndex <= 0 || atIndex !== normalized.lastIndexOf('@')) return false

  const local = normalized.slice(0, atIndex)
  const domain = normalized.slice(atIndex + 1)
  if (local.length === 0 || local.length > MAX_LOCAL_LENGTH || domain.length === 0) return false
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false
  if (!LOCAL_PART_RE.test(local)) return false

  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false
  const labels = domain.split('.')
  if (labels.length < 2) return false
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return false
  }
  const tld = labels[labels.length - 1]
  if (!TLD_RE.test(tld)) return false

  return true
}

export function generateUnsubscribeToken(byteLength = 24): string {
  const len = Number.isInteger(byteLength) && byteLength >= 16 ? byteLength : 24
  const bytes = new Uint8Array(len)
  crypto.getRandomValues(bytes)
  return base64UrlEncodeBytes(bytes)
}

function isD1DatabaseLike(db: EmailDatabaseLike): db is D1DatabaseLike {
  return 'prepare' in db && typeof db.prepare === 'function'
}

function resolveSqlAdapter(db: EmailDatabaseLike): SqlDatabaseAdapter {
  return isD1DatabaseLike(db) ? createCloudflareD1Adapter(db) : db
}

function safeParseMetadata(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Ignore malformed metadata JSON
  }
  return {}
}

function mapSubscriberRow(row: RawSubscriberRow): EmailSubscriberRecord {
  return {
    id: row.id,
    email: row.email,
    status: row.status,
    source: row.source ?? null,
    utmSource: row.utm_source ?? null,
    utmMedium: row.utm_medium ?? null,
    utmCampaign: row.utm_campaign ?? null,
    unsubscribeToken: row.unsubscribe_token,
    metadata: safeParseMetadata(row.metadata_json),
    subscribedAt: row.subscribed_at,
    unsubscribedAt: row.unsubscribed_at ?? null,
    updatedAt: row.updated_at,
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function assertSafeHeaderValue(value: string, field: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid ${field}: CR/LF/NUL characters are not allowed`)
  }
  return value
}

function assertHttpUrl(raw: string, field: string): URL {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`Invalid ${field}: "${raw}" is not a valid URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${field}: must use http:// or https:// protocol`)
  }
  return parsed
}

function cleanOptionalString(value: unknown, maxLength = 256): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.slice(0, maxLength)
}

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  })
}

function htmlResponse(
  html: string,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      ...extraHeaders,
    },
  })
}

async function parsePayload(req: Request): Promise<Record<string, unknown> | null> {
  const contentType = (req.headers.get('content-type') ?? '').toLowerCase()

  if (contentType.includes('application/json')) {
    const text = await req.text()
    if (!text.trim()) return {}
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null
      }
      return parsed as Record<string, unknown>
    } catch {
      return null
    }
  }

  if (contentType.includes('application/x-www-form-urlencoded')) {
    const text = await req.text()
    const params = new URLSearchParams(text)
    const out: Record<string, unknown> = {}
    params.forEach((value, key) => {
      out[key] = value
    })
    return out
  }

  if (contentType.includes('multipart/form-data')) {
    try {
      const form = await req.formData()
      const out: Record<string, unknown> = {}
      form.forEach((value, key) => {
        if (typeof value === 'string') {
          out[key] = value
        }
      })
      return out
    } catch {
      return null
    }
  }

  // Fallback when Content-Type is omitted or text/plain
  const text = (await req.text()).trim()
  if (!text) return {}
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
      return null
    } catch {
      return null
    }
  }
  const params = new URLSearchParams(text)
  const out: Record<string, unknown> = {}
  params.forEach((value, key) => {
    out[key] = value
  })
  return out
}

export interface EmailSubscribedHookContext {
  subscriber: EmailSubscriberRecord
  isNew: boolean
  resubscribed: boolean
  request: Request
}

export interface EmailUnsubscribedHookContext {
  subscriber: EmailSubscriberRecord
  request: Request
}

export interface EmailReactivationConfirmationContext {
  subscriber: EmailSubscriberRecord
  previousStatus: 'unsubscribed' | 'bounced'
  confirmationToken: string
  request: Request
}

export interface EmailCaptureHandlerOptions {
  db: EmailDatabaseLike
  subscribePath?: string
  unsubscribePath?: string
  defaultSource?: string
  honeypotFields?: readonly string[]
  appName?: string
  corsOrigin?: string
  now?: () => Date
  generateId?: () => string
  generateToken?: () => string
  onSubscribed?: (ctx: EmailSubscribedHookContext) => Promise<void> | void
  onUnsubscribed?: (ctx: EmailUnsubscribedHookContext) => Promise<void> | void
  /**
   * Optional hook fired when an unauthenticated `POST /subscribe` hits an existing
   * `'unsubscribed'` or `'bounced'` address without a valid confirmation token (e.g. to send a
   * double-opt-in confirmation email).
   */
  onReactivationConfirmationRequested?: (
    ctx: EmailReactivationConfirmationContext,
  ) => Promise<void> | void
}

export interface EmailCaptureHandler {
  handleSubscribe(req: Request): Promise<Response>
  handleUnsubscribe(req: Request): Promise<Response>
  handleRequest(req: Request): Promise<Response>
}

const DEFAULT_HONEYPOT_FIELDS = ['website', 'company_url'] as const

function buildUnsubscribeHtml(
  appName: string,
  title: string,
  message: string,
  confirmForm?: { actionPath: string; token: string },
): string {
  const safeApp = escapeHtml(appName)
  const safeTitle = escapeHtml(title)
  const safeMessage = escapeHtml(message)
  const formHtml = confirmForm
    ? `<form method="POST" action="${escapeHtml(confirmForm.actionPath)}" style="margin-top:20px;">
      <input type="hidden" name="token" value="${escapeHtml(confirmForm.token)}" />
      <button type="submit" style="padding:10px 18px;background:#0f172a;color:#ffffff;border:none;border-radius:8px;font-size:15px;font-weight:600;cursor:pointer;">Confirm Unsubscribe</button>
    </form>`
    : ''
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${safeTitle} — ${safeApp}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 48px 16px; }
    .card { max-width: 480px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 32px; }
    h1 { font-size: 20px; margin: 0 0 12px; }
    p { font-size: 15px; line-height: 1.6; color: #475569; margin: 0; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${safeTitle}</h1>
    <p>${safeMessage}</p>
    ${formHtml}
  </main>
</body>
</html>`
}

export function createEmailCaptureHandler(opts: EmailCaptureHandlerOptions): EmailCaptureHandler {
  const adapter = resolveSqlAdapter(opts.db)
  const subscribePath = opts.subscribePath ?? '/api/email/subscribe'
  const unsubscribePath = opts.unsubscribePath ?? '/api/email/unsubscribe'
  const defaultSource = opts.defaultSource ?? 'web'
  const honeypotFields = opts.honeypotFields ?? DEFAULT_HONEYPOT_FIELDS
  const appName = opts.appName ?? 'our service'
  const now = opts.now ?? (() => new Date())
  const generateId = opts.generateId ?? (() => crypto.randomUUID())
  const generateToken = opts.generateToken ?? (() => generateUnsubscribeToken())

  const corsHeaders: Record<string, string> = opts.corsOrigin
    ? {
        'access-control-allow-origin': opts.corsOrigin,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
      }
    : {}

  const handleSubscribe = async (req: Request): Promise<Response> => {
    const method = req.method.toUpperCase()
    if (method === 'OPTIONS' && opts.corsOrigin) {
      return new Response(null, { status: 204, headers: corsHeaders })
    }
    if (method !== 'POST') {
      return jsonResponse(
        { ok: false, error: 'method_not_allowed', message: 'Use POST for email subscription.' },
        405,
        { allow: 'POST', ...corsHeaders },
      )
    }

    const payload = await parsePayload(req)
    if (payload === null) {
      return jsonResponse(
        { ok: false, error: 'invalid_payload', message: 'Unable to parse request body.' },
        400,
        corsHeaders,
      )
    }

    // Silent honeypot rejection: return 200 without storing or firing hooks
    for (const field of honeypotFields) {
      const value = payload[field]
      if (typeof value === 'string' && value.trim().length > 0) {
        return jsonResponse(
          { ok: true, status: 'subscribed', subscribed: true },
          200,
          corsHeaders,
        )
      }
    }

    const rawEmail = typeof payload.email === 'string' ? payload.email : ''
    if (!isValidEmail(rawEmail)) {
      return jsonResponse(
        { ok: false, error: 'invalid_email', message: 'Please provide a valid email address.' },
        400,
        corsHeaders,
      )
    }
    const email = normalizeEmail(rawEmail)

    const url = new URL(req.url, 'https://example.invalid')
    const source = cleanOptionalString(payload.source) ?? cleanOptionalString(url.searchParams.get('source')) ?? defaultSource
    const utmSource =
      cleanOptionalString(payload.utm_source ?? payload.utmSource) ??
      cleanOptionalString(url.searchParams.get('utm_source'))
    const utmMedium =
      cleanOptionalString(payload.utm_medium ?? payload.utmMedium) ??
      cleanOptionalString(url.searchParams.get('utm_medium'))
    const utmCampaign =
      cleanOptionalString(payload.utm_campaign ?? payload.utmCampaign) ??
      cleanOptionalString(url.searchParams.get('utm_campaign'))

    let incomingMetadata: Record<string, unknown> = {}
    if (payload.metadata && typeof payload.metadata === 'object' && !Array.isArray(payload.metadata)) {
      incomingMetadata = { ...(payload.metadata as Record<string, unknown>) }
    } else if (typeof payload.metadata === 'string' && payload.metadata.trim()) {
      incomingMetadata = safeParseMetadata(payload.metadata)
    }
    const nameFromBody = cleanOptionalString(payload.name ?? payload.recipientName, 120)
    if (nameFromBody && incomingMetadata.name === undefined) {
      incomingMetadata.name = nameFromBody
    }

    const nowIso = now().toISOString()
    const existing = await adapter.first<RawSubscriberRow>(
      `SELECT id, email, status, source, utm_source, utm_medium, utm_campaign,
              unsubscribe_token, metadata_json, subscribed_at, unsubscribed_at, updated_at
       FROM email_subscribers
       WHERE email = ?`,
      [email],
    )

    let subscriber: EmailSubscriberRecord
    let isNew = false
    let resubscribed = false

    if (!existing) {
      isNew = true
      const id = generateId()
      const unsubscribeToken = generateToken()
      const metadataJson = JSON.stringify(incomingMetadata)

      const upsertSubscriberSql =
        adapter.dialect === 'mysql'
          ? `INSERT INTO email_subscribers (
          id, email, status, source, utm_source, utm_medium, utm_campaign,
          unsubscribe_token, metadata_json, subscribed_at, unsubscribed_at, updated_at
        ) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, NULL, ?) AS new_row
        ON DUPLICATE KEY UPDATE
          status = 'active',
          source = COALESCE(new_row.source, email_subscribers.source),
          utm_source = COALESCE(new_row.utm_source, email_subscribers.utm_source),
          utm_medium = COALESCE(new_row.utm_medium, email_subscribers.utm_medium),
          utm_campaign = COALESCE(new_row.utm_campaign, email_subscribers.utm_campaign),
          unsubscribed_at = NULL,
          updated_at = new_row.updated_at`
          : `INSERT INTO email_subscribers (
          id, email, status, source, utm_source, utm_medium, utm_campaign,
          unsubscribe_token, metadata_json, subscribed_at, unsubscribed_at, updated_at
        ) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT(email) DO UPDATE SET
          status = 'active',
          source = COALESCE(excluded.source, email_subscribers.source),
          utm_source = COALESCE(excluded.utm_source, email_subscribers.utm_source),
          utm_medium = COALESCE(excluded.utm_medium, email_subscribers.utm_medium),
          utm_campaign = COALESCE(excluded.utm_campaign, email_subscribers.utm_campaign),
          unsubscribed_at = NULL,
          updated_at = excluded.updated_at`

      await adapter.run(upsertSubscriberSql, [
        id,
        email,
        source,
        utmSource,
        utmMedium,
        utmCampaign,
        unsubscribeToken,
        metadataJson,
        nowIso,
        nowIso,
      ])

      const inserted = await adapter.first<RawSubscriberRow>(
        `SELECT id, email, status, source, utm_source, utm_medium, utm_campaign,
                unsubscribe_token, metadata_json, subscribed_at, unsubscribed_at, updated_at
         FROM email_subscribers
         WHERE email = ?`,
        [email],
      )

      subscriber = inserted
        ? mapSubscriberRow(inserted)
        : {
            id,
            email,
            status: 'active',
            source,
            utmSource,
            utmMedium,
            utmCampaign,
            unsubscribeToken,
            metadata: incomingMetadata,
            subscribedAt: nowIso,
            unsubscribedAt: null,
            updatedAt: nowIso,
          }
    } else {
      const existingMeta = safeParseMetadata(existing.metadata_json)
      if (existing.status === 'unsubscribed' || existing.status === 'bounced') {
        const providedConfirmToken =
          cleanOptionalString(
            payload.confirm_token ??
              payload.confirmToken ??
              payload.confirmation_token ??
              payload.confirmationToken ??
              payload.token,
            256,
          ) ?? cleanOptionalString(url.searchParams.get('confirm_token') ?? url.searchParams.get('token'), 256)

        const storedReactivationToken =
          typeof existingMeta.reactivation_token === 'string' && existingMeta.reactivation_token.trim().length > 0
            ? existingMeta.reactivation_token.trim()
            : null

        const tokenVerified =
          Boolean(providedConfirmToken) &&
          (timingSafeEqualString(providedConfirmToken!, existing.unsubscribe_token) ||
            (storedReactivationToken !== null &&
              timingSafeEqualString(providedConfirmToken!, storedReactivationToken)))

        if (!tokenVerified) {
          // Do NOT silently reactivate unsubscribed or bounced addresses without proof of inbox ownership!
          const confirmationToken = storedReactivationToken ?? generateToken()
          if (!storedReactivationToken) {
            const pendingMeta = {
              ...existingMeta,
              reactivation_token: confirmationToken,
              reactivation_requested_at: nowIso,
            }
            await adapter.run(
              `UPDATE email_subscribers SET metadata_json = ?, updated_at = ? WHERE id = ?`,
              [JSON.stringify(pendingMeta), nowIso, existing.id],
            )
          }
          if (opts.onReactivationConfirmationRequested) {
            await opts.onReactivationConfirmationRequested({
              subscriber: mapSubscriberRow(existing),
              previousStatus: existing.status,
              confirmationToken,
              request: req,
            })
          }
          return jsonResponse(
            {
              ok: true,
              status: 'confirmation_required',
              subscribed: false,
              confirmationRequired: true,
              isNew: false,
              resubscribed: false,
            },
            202,
            corsHeaders,
          )
        }
      }

      resubscribed = existing.status !== 'active'
      const cleanedExistingMeta = { ...existingMeta }
      delete cleanedExistingMeta.reactivation_token
      delete cleanedExistingMeta.reactivation_requested_at
      const mergedMetadata = {
        ...cleanedExistingMeta,
        ...incomingMetadata,
      }
      const nextSource = source ?? existing.source
      const nextUtmSource = utmSource ?? existing.utm_source
      const nextUtmMedium = utmMedium ?? existing.utm_medium
      const nextUtmCampaign = utmCampaign ?? existing.utm_campaign
      const metadataJson = JSON.stringify(mergedMetadata)

      await adapter.run(
        `UPDATE email_subscribers
         SET status = 'active',
             source = ?,
             utm_source = ?,
             utm_medium = ?,
             utm_campaign = ?,
             metadata_json = ?,
             unsubscribed_at = NULL,
             updated_at = ?
         WHERE id = ?`,
        [
          nextSource,
          nextUtmSource,
          nextUtmMedium,
          nextUtmCampaign,
          metadataJson,
          nowIso,
          existing.id,
        ],
      )

      subscriber = {
        id: existing.id,
        email: existing.email,
        status: 'active',
        source: nextSource,
        utmSource: nextUtmSource,
        utmMedium: nextUtmMedium,
        utmCampaign: nextUtmCampaign,
        unsubscribeToken: existing.unsubscribe_token,
        metadata: mergedMetadata,
        subscribedAt: existing.subscribed_at,
        unsubscribedAt: null,
        updatedAt: nowIso,
      }
    }

    if (opts.onSubscribed) {
      await opts.onSubscribed({ subscriber, isNew, resubscribed, request: req })
    }

    return jsonResponse(
      {
        ok: true,
        status: 'subscribed',
        subscribed: true,
        subscriberId: subscriber.id,
        isNew,
        resubscribed,
      },
      200,
      corsHeaders,
    )
  }

  const handleUnsubscribe = async (req: Request): Promise<Response> => {
    const method = req.method.toUpperCase()
    if (method === 'OPTIONS' && opts.corsOrigin) {
      return new Response(null, { status: 204, headers: corsHeaders })
    }
    if (method !== 'GET' && method !== 'POST') {
      return jsonResponse(
        { ok: false, error: 'method_not_allowed', message: 'Use GET or POST to unsubscribe.' },
        405,
        { allow: 'GET, POST', ...corsHeaders },
      )
    }

    const url = new URL(req.url, 'https://example.invalid')
    const accept = (req.headers.get('accept') ?? '').toLowerCase()
    const contentType = (req.headers.get('content-type') ?? '').toLowerCase()
    const prefersJson = accept.includes('application/json') && !accept.includes('text/html')
    // GET always renders a safe read-only confirmation response (never mutates DB!) so corporate
    // email link scanners (Mimecast/Proofpoint/SafeLinks) cannot auto-unsubscribe users.
    // POST renders HTML when submitted from the browser confirmation form, or JSON for API / RFC 8058 One-Click callers.
    const isBrowserFormPost =
      method === 'POST' &&
      accept.includes('text/html') &&
      contentType.includes('application/x-www-form-urlencoded')
    const wantsHtml =
      (method === 'GET' && !prefersJson) || isBrowserFormPost

    let token = cleanOptionalString(url.searchParams.get('token'), 256)
    let isRfc8058OneClick = false
    if (method === 'POST') {
      const payload = await parsePayload(req)
      if (payload) {
        if (!token) {
          token = cleanOptionalString(payload.token, 256)
        }
        if (
          typeof payload['List-Unsubscribe'] === 'string' &&
          payload['List-Unsubscribe'].trim().toLowerCase() === 'one-click'
        ) {
          isRfc8058OneClick = true
        }
      }
    }
    const returnHtml = wantsHtml && !isRfc8058OneClick

    if (!token) {
      if (returnHtml) {
        return htmlResponse(
          buildUnsubscribeHtml(appName, 'Invalid unsubscribe link', 'The unsubscribe token is missing.'),
          400,
          corsHeaders,
        )
      }
      return jsonResponse(
        { ok: false, error: 'missing_token', message: 'Unsubscribe token is required.' },
        400,
        corsHeaders,
      )
    }

    const existing = await adapter.first<RawSubscriberRow>(
      `SELECT id, email, status, source, utm_source, utm_medium, utm_campaign,
              unsubscribe_token, metadata_json, subscribed_at, unsubscribed_at, updated_at
       FROM email_subscribers
       WHERE unsubscribe_token = ?`,
      [token],
    )

    if (!existing) {
      if (returnHtml) {
        return htmlResponse(
          buildUnsubscribeHtml(
            appName,
            'Link not recognized',
            'This unsubscribe link is invalid or has expired.',
          ),
          404,
          corsHeaders,
        )
      }
      return jsonResponse(
        { ok: false, error: 'invalid_token', message: 'Unsubscribe token not found.' },
        404,
        corsHeaders,
      )
    }

    const alreadyUnsubscribed = existing.status === 'unsubscribed'

    // GET NEVER mutates subscriber status: render safe confirmation page (or JSON status preview)
    if (method === 'GET') {
      if (returnHtml) {
        if (alreadyUnsubscribed) {
          return htmlResponse(
            buildUnsubscribeHtml(
              appName,
              'Already unsubscribed',
              `You are already unsubscribed from ${appName} emails.`,
            ),
            200,
            corsHeaders,
          )
        }
        return htmlResponse(
          buildUnsubscribeHtml(
            appName,
            `Unsubscribe from ${appName}?`,
            `Click the button below to confirm unsubscribing ${existing.email} from ${appName}.`,
            { actionPath: url.pathname, token },
          ),
          200,
          corsHeaders,
        )
      }
      return jsonResponse(
        {
          ok: true,
          status: alreadyUnsubscribed ? 'unsubscribed' : 'confirmation_required',
          confirmationRequired: !alreadyUnsubscribed,
          email: existing.email,
          alreadyUnsubscribed,
        },
        200,
        corsHeaders,
      )
    }

    const nowIso = now().toISOString()

    let updated: EmailSubscriberRecord
    if (!alreadyUnsubscribed) {
      await adapter.run(
        `UPDATE email_subscribers
         SET status = 'unsubscribed',
             unsubscribed_at = ?,
             updated_at = ?
         WHERE id = ?`,
        [nowIso, nowIso, existing.id],
      )
      updated = {
        ...mapSubscriberRow(existing),
        status: 'unsubscribed',
        unsubscribedAt: nowIso,
        updatedAt: nowIso,
      }
      if (opts.onUnsubscribed) {
        await opts.onUnsubscribed({ subscriber: updated, request: req })
      }
    } else {
      updated = mapSubscriberRow(existing)
    }

    if (returnHtml) {
      return htmlResponse(
        buildUnsubscribeHtml(
          appName,
          'You have been unsubscribed',
          `You will no longer receive lifecycle emails from ${appName}.`,
        ),
        200,
        corsHeaders,
      )
    }

    return jsonResponse(
      {
        ok: true,
        status: 'unsubscribed',
        email: updated.email,
        alreadyUnsubscribed,
      },
      200,
      corsHeaders,
    )
  }

  const handleRequest = async (req: Request): Promise<Response> => {
    const pathname = new URL(req.url, 'https://example.invalid').pathname
    if (pathname === subscribePath) {
      return handleSubscribe(req)
    }
    if (pathname === unsubscribePath) {
      return handleUnsubscribe(req)
    }
    return jsonResponse(
      { ok: false, error: 'not_found', message: `No email route matches "${pathname}".` },
      404,
      corsHeaders,
    )
  }

  return {
    handleSubscribe,
    handleUnsubscribe,
    handleRequest,
  }
}

export interface EmailSenderConfig {
  provider: EmailProvider
  from: string
  apiKey?: string
  replyTo?: string
  webhookUrl?: string
  resendApiUrl?: string
  fetchImpl?: typeof fetch
  defaultHeaders?: Record<string, string>
}

export interface SendEmailInput {
  to: string | readonly string[]
  subject: string
  html: string
  text?: string
  from?: string
  replyTo?: string
  unsubscribeUrl?: string
  headers?: Record<string, string>
  tags?: Record<string, string>
  idempotencyKey?: string
}

export interface SendEmailResult {
  ok: boolean
  provider: EmailProvider
  status: 'sent' | 'dry_run' | 'failed'
  messageId: string | null
  headers: Record<string, string>
  error?: string
  httpStatus?: number
}

export interface EmailSender {
  readonly provider: EmailProvider
  send(input: SendEmailInput): Promise<SendEmailResult>
}

const DEFAULT_RESEND_API_URL = 'https://api.resend.com/emails'

function assertSafeHeaderName(name: string): string {
  assertSafeHeaderValue(name, 'header name')
  const trimmed = name.trim()
  if (!trimmed || !/^[A-Za-z0-9-]+$/.test(trimmed)) {
    throw new Error(`Invalid header name "${name}": must contain only ASCII letters, digits, and hyphens`)
  }
  return trimmed
}

function sanitizeAndValidateHeaders(
  headers: Record<string, string> | undefined,
  sourceLabel: string,
): Record<string, string> {
  if (!headers) return {}
  const out: Record<string, string> = {}
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = assertSafeHeaderName(rawKey)
    assertSafeHeaderValue(String(rawVal), `${sourceLabel}["${key}"]`)
    out[key] = String(rawVal)
  }
  return out
}

const EMAIL_FETCH_TIMEOUT_MS = 15_000

export function createEmailSender(config: EmailSenderConfig): EmailSender {
  if (!config.from || !config.from.trim()) {
    throw new Error('createEmailSender: "from" address is required')
  }
  assertSafeHeaderValue(config.from, 'from')
  if (config.replyTo) {
    assertSafeHeaderValue(config.replyTo, 'replyTo')
  }
  const validatedDefaultHeaders = sanitizeAndValidateHeaders(
    config.defaultHeaders,
    'defaultHeaders',
  )

  if (config.provider === 'resend') {
    if (!config.apiKey || !config.apiKey.trim()) {
      throw new Error('createEmailSender: "apiKey" is required for provider "resend"')
    }
  } else if (config.provider === 'webhook') {
    if (!config.webhookUrl || !config.webhookUrl.trim()) {
      throw new Error('createEmailSender: "webhookUrl" is required for provider "webhook"')
    }
    assertHttpUrl(config.webhookUrl, 'webhookUrl')
  } else if (config.provider !== 'dry_run') {
    throw new Error(`createEmailSender: unsupported provider "${String(config.provider)}"`)
  }

  const resendApiUrl = config.resendApiUrl ?? DEFAULT_RESEND_API_URL
  if (config.provider === 'resend') {
    assertHttpUrl(resendApiUrl, 'resendApiUrl')
  }

  const getFetch = (): typeof fetch => {
    const impl = config.fetchImpl ?? globalThis.fetch
    if (typeof impl !== 'function') {
      throw new Error('createEmailSender: fetch implementation is not available')
    }
    return resolveFetchImpl(config.fetchImpl)
  }

  return {
    provider: config.provider,
    async send(input: SendEmailInput): Promise<SendEmailResult> {
      const rawRecipients = Array.isArray(input.to) ? input.to : [input.to]
      const recipients: string[] = []
      const seenRecipients = new Set<string>()
      let hasInvalidRecipient = rawRecipients.length === 0
      for (const rawAddr of rawRecipients) {
        if (typeof rawAddr !== 'string' || !isValidEmail(rawAddr)) {
          hasInvalidRecipient = true
          break
        }
        const addr = normalizeEmail(rawAddr)
        if (!seenRecipients.has(addr)) {
          seenRecipients.add(addr)
          recipients.push(addr)
        }
      }

      if (hasInvalidRecipient || recipients.length === 0) {
        return {
          ok: false,
          provider: config.provider,
          status: 'failed',
          messageId: null,
          headers: {},
          error: 'Invalid recipient email address',
        }
      }

      const rawFrom = input.from ?? config.from
      assertSafeHeaderValue(rawFrom, 'from')
      const from = rawFrom.trim()
      if (!from) {
        throw new Error('Invalid from: address cannot be empty')
      }
      const rawReplyTo = input.replyTo ?? config.replyTo
      if (rawReplyTo !== undefined) {
        assertSafeHeaderValue(rawReplyTo, 'replyTo')
      }
      const replyTo = rawReplyTo?.trim() || undefined
      assertSafeHeaderValue(input.subject, 'subject')
      const subject = input.subject.trim()
      if (!subject) {
        return {
          ok: false,
          provider: config.provider,
          status: 'failed',
          messageId: null,
          headers: {},
          error: 'Email subject is required',
        }
      }

      const emailHeaders: Record<string, string> = {
        ...validatedDefaultHeaders,
        ...sanitizeAndValidateHeaders(input.headers, 'headers'),
      }

      if (input.unsubscribeUrl && input.unsubscribeUrl.trim()) {
        const safeUnsubUrl = assertHttpUrl(input.unsubscribeUrl.trim(), 'unsubscribeUrl').toString()
        assertSafeHeaderValue(safeUnsubUrl, 'unsubscribeUrl')
        emailHeaders['List-Unsubscribe'] = `<${safeUnsubUrl}>`
        emailHeaders['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click'
      }

      if (config.provider === 'dry_run') {
        return {
          ok: true,
          provider: 'dry_run',
          status: 'dry_run',
          messageId: `dry_run_${crypto.randomUUID()}`,
          headers: emailHeaders,
        }
      }

      const fetchFn = getFetch()

      if (config.provider === 'resend') {
        const reqHeaders: Record<string, string> = {
          authorization: `Bearer ${config.apiKey}`,
          'content-type': 'application/json',
        }
        if (input.idempotencyKey) {
          reqHeaders['idempotency-key'] = assertSafeHeaderValue(
            input.idempotencyKey,
            'idempotencyKey',
          )
        }

        const body: Record<string, unknown> = {
          from,
          to: recipients,
          subject,
          html: input.html,
        }
        if (input.text !== undefined) body.text = input.text
        if (replyTo) body.reply_to = replyTo
        if (Object.keys(emailHeaders).length > 0) body.headers = emailHeaders
        if (input.tags && Object.keys(input.tags).length > 0) {
          body.tags = Object.entries(input.tags).map(([name, value]) => ({ name, value }))
        }

        try {
          const res = await fetchFn(resendApiUrl, {
            method: 'POST',
            headers: reqHeaders,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(EMAIL_FETCH_TIMEOUT_MS),
          })
          const rawText = await res.text()
          let parsed: Record<string, unknown> | null = null
          try {
            parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null
          } catch {
            parsed = null
          }

          if (!res.ok) {
            const errMsg =
              (typeof parsed?.message === 'string' && parsed.message) ||
              (typeof parsed?.error === 'string' && parsed.error) ||
              rawText ||
              `Resend request failed with HTTP ${res.status}`
            return {
              ok: false,
              provider: 'resend',
              status: 'failed',
              messageId: null,
              headers: emailHeaders,
              error: errMsg,
              httpStatus: res.status,
            }
          }

          const messageId = typeof parsed?.id === 'string' ? parsed.id : null
          return {
            ok: true,
            provider: 'resend',
            status: 'sent',
            messageId,
            headers: emailHeaders,
            httpStatus: res.status,
          }
        } catch (err) {
          return {
            ok: false,
            provider: 'resend',
            status: 'failed',
            messageId: null,
            headers: emailHeaders,
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }

      // provider === 'webhook'
      const reqHeaders: Record<string, string> = {
        'content-type': 'application/json',
      }
      if (config.apiKey) {
        reqHeaders.authorization = `Bearer ${config.apiKey}`
      }
      if (input.idempotencyKey) {
        reqHeaders['idempotency-key'] = assertSafeHeaderValue(
          input.idempotencyKey,
          'idempotencyKey',
        )
      }

      const webhookBody: Record<string, unknown> = {
        from,
        to: recipients,
        subject,
        html: input.html,
        text: input.text,
        replyTo,
        unsubscribeUrl: input.unsubscribeUrl,
        headers: emailHeaders,
        tags: input.tags,
      }

      try {
        const res = await fetchFn(config.webhookUrl!, {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify(webhookBody),
          signal: AbortSignal.timeout(EMAIL_FETCH_TIMEOUT_MS),
        })
        const rawText = await res.text()
        let parsed: Record<string, unknown> | null = null
        try {
          parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null
        } catch {
          parsed = null
        }

        if (!res.ok) {
          const errMsg =
            (typeof parsed?.message === 'string' && parsed.message) ||
            (typeof parsed?.error === 'string' && parsed.error) ||
            rawText ||
            `Webhook request failed with HTTP ${res.status}`
          return {
            ok: false,
            provider: 'webhook',
            status: 'failed',
            messageId: null,
            headers: emailHeaders,
            error: errMsg,
            httpStatus: res.status,
          }
        }

        const messageId =
          (typeof parsed?.id === 'string' && parsed.id) ||
          (typeof parsed?.messageId === 'string' && parsed.messageId) ||
          (typeof parsed?.message_id === 'string' && parsed.message_id) ||
          null
        return {
          ok: true,
          provider: 'webhook',
          status: 'sent',
          messageId,
          headers: emailHeaders,
          httpStatus: res.status,
        }
      } catch (err) {
        return {
          ok: false,
          provider: 'webhook',
          status: 'failed',
          messageId: null,
          headers: emailHeaders,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    },
  }
}

export interface EmailBrandTheme {
  /** Overrides product/brand display name if specified. */
  productName?: string
  /** Primary brand hex color for buttons & accents (default: `'#0f172a'`). */
  primaryColor?: string
  /** Secondary tinted background hex color for highlight blocks (default: `'#f8fafc'`). */
  accentColor?: string
  /** Optional HTTPS/HTTP logo image URL rendered in the responsive email header. */
  logoUrl?: string
  /** Accessible alt text for the brand logo (defaults to product name). */
  logoAlt?: string
  /** Optional support email displayed in transactional/billing footers. */
  supportEmail?: string
  /** Optional extra footer line (e.g. copyright or team signature). */
  footerNote?: string
}

export interface WeeklyUsageMetricItem {
  label: string
  value: string
  delta?: string
}

export interface LifecycleEmailTemplateData {
  // Credits alerts
  creditsRemaining?: number
  creditsTotal?: number
  creditsUsed?: number
  usagePercent?: number
  // Payment receipt & dunning
  planName?: string
  amountFormatted?: string
  amountCents?: number
  currency?: string
  transactionId?: string
  invoiceUrl?: string
  occurredAt?: string
  failureReason?: string
  gracePeriodDays?: number
  nextRetryAt?: string
  // Async job completed
  jobId?: string
  jobTitle?: string
  jobDurationLabel?: string
  resultSummary?: string
  // Magic link & OTP
  otpCode?: string
  expiresInMinutes?: number
  requestedFromIp?: string
  // Weekly usage summary
  periodLabel?: string
  metrics?: readonly WeeklyUsageMetricItem[]
  valueHighlight?: string
}

export interface LifecycleEmailTemplateInput {
  kind: LifecycleEmailKind
  appName: string
  baseUrl: string
  /** Required for marketing/drip emails; optional for transactional emails (OTP, receipts, job alerts). */
  unsubscribeUrl?: string
  recipientName?: string
  ctaUrl?: string
  ctaLabel?: string
  customNote?: string
  campaign?: string
  /** Override `utm_source` appended to tracked CTA URLs (default: `'email'`). */
  utmSource?: string
  /** Override `utm_medium` appended to tracked CTA URLs (default: `'lifecycle'`). */
  utmMedium?: string
  /** Brand color / logo / product name theming. */
  brand?: EmailBrandTheme
  /** Template-specific structured data payload for billing, credits, OTP, job, and weekly summaries. */
  data?: LifecycleEmailTemplateData
  /** CAN-SPAM physical postal mailing address rendered in HTML & plain-text footers. */
  postalAddress?: string
}

export interface LifecycleEmailTemplateOutput {
  campaign?: string
  subject: string
  html: string
  text: string
  trackedUrl: string
}

interface TemplatePreset {
  subject: string
  headline: string
  intro: string
  body: string
  defaultCtaLabel: string
  badgeLabel?: string
  badgeBg?: string
  badgeFg?: string
  transactional?: boolean
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$/

function sanitizeHexColor(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback
  const trimmed = raw.trim()
  return HEX_COLOR_RE.test(trimmed) ? trimmed : fallback
}

function formatMoneyFromData(data?: LifecycleEmailTemplateData): string | null {
  if (data?.amountFormatted && data.amountFormatted.trim()) {
    return data.amountFormatted.trim()
  }
  if (typeof data?.amountCents === 'number' && Number.isFinite(data.amountCents)) {
    const currency = (data.currency?.trim() || 'USD').toUpperCase()
    const major = (data.amountCents / 100).toFixed(2)
    return currency === 'USD' ? `$${major} USD` : `${major} ${currency}`
  }
  return null
}

function resolveUsagePercent(data?: LifecycleEmailTemplateData): number | null {
  if (typeof data?.usagePercent === 'number' && Number.isFinite(data.usagePercent)) {
    return Math.max(0, Math.min(100, Math.round(data.usagePercent)))
  }
  if (
    typeof data?.creditsTotal === 'number' &&
    data.creditsTotal > 0 &&
    typeof data?.creditsRemaining === 'number'
  ) {
    const used = Math.max(0, data.creditsTotal - data.creditsRemaining)
    return Math.max(0, Math.min(100, Math.round((used / data.creditsTotal) * 100)))
  }
  if (
    typeof data?.creditsTotal === 'number' &&
    data.creditsTotal > 0 &&
    typeof data?.creditsUsed === 'number'
  ) {
    return Math.max(0, Math.min(100, Math.round((data.creditsUsed / data.creditsTotal) * 100)))
  }
  return null
}

function resolveTemplatePreset(
  kind: LifecycleEmailKind,
  appName: string,
  data?: LifecycleEmailTemplateData,
): TemplatePreset {
  switch (kind) {
    case 'welcome':
      return {
        subject: `Welcome to ${appName} — here is your quick start`,
        headline: `Welcome to ${appName}`,
        intro: `Thanks for signing up for ${appName}. You can jump straight in and get your first result in under a minute.`,
        body: `Bookmark your workspace link below whenever you want to come back.`,
        defaultCtaLabel: `Open ${appName}`,
      }
    case 'activation_nudge':
      return {
        subject: `Ready for your first run in ${appName}?`,
        headline: `Pick up where you left off`,
        intro: `Your ${appName} workspace is ready whenever you need it. Most people get their first useful output in less than 60 seconds.`,
        body: `Click below to launch straight into the tool with zero setup friction.`,
        defaultCtaLabel: `Try ${appName} now`,
      }
    case 'export_delivery':
      return {
        subject: `Your ${appName} export is ready`,
        headline: `Your export is ready`,
        intro: `Here is your direct link to view, download, or print your latest ${appName} output.`,
        body: `Need another variation? You can generate a fresh copy anytime from the link below.`,
        defaultCtaLabel: `Open your export`,
      }
    case 'winback':
      return {
        subject: `What's new in ${appName} — come take another look`,
        headline: `We've made ${appName} even faster`,
        intro: `It has been a little while since your last visit to ${appName}. We have shipped workflow improvements to help you get results faster.`,
        body: `Whenever the next project comes up, your link is right here.`,
        defaultCtaLabel: `Return to ${appName}`,
      }
    case 'credits_low_80pct': {
      const pct = resolveUsagePercent(data) ?? 80
      const remLabel =
        typeof data?.creditsRemaining === 'number'
          ? `${data.creditsRemaining.toLocaleString('en-US')} credits remaining`
          : `${Math.max(0, 100 - pct)}% of your credits remaining`
      return {
        subject: `${appName}: You've used ${pct}% of your credits`,
        headline: `You're running low on credits`,
        intro: `You have used ${pct}% of your current ${appName} credit allowance (${remLabel}).`,
        body: `Top up or upgrade now so your workflows keep running without interruption.`,
        defaultCtaLabel: `Top up credits`,
        badgeLabel: `${pct}% Used`,
        badgeBg: '#fef3c7',
        badgeFg: '#92400e',
      }
    }
    case 'credits_depleted':
      return {
        subject: `${appName}: Your credits have run out`,
        headline: `Your credit balance reached 0`,
        intro: `All available credits in your ${appName} account have been used. New runs are paused until you add more credits.`,
        body: `Add a credit pack or upgrade your plan to resume immediately—your existing history and outputs remain safely saved.`,
        defaultCtaLabel: `Add credits now`,
        badgeLabel: `0 Credits Left`,
        badgeBg: '#fee2e2',
        badgeFg: '#991b1b',
      }
    case 'payment_failed_dunning': {
      const amount = formatMoneyFromData(data)
      const plan = data?.planName?.trim()
      const desc = [plan, amount].filter(Boolean).join(' — ')
      const grace =
        typeof data?.gracePeriodDays === 'number' && data.gracePeriodDays > 0
          ? ` Please update your payment method within ${data.gracePeriodDays} day${data.gracePeriodDays === 1 ? '' : 's'} to keep uninterrupted access.`
          : ` Please update your payment method to avoid any interruption to your service.`
      return {
        subject: `Action required: Payment failed for ${appName}`,
        headline: `We couldn't process your payment`,
        intro: `Your recent ${appName} billing charge${desc ? ` (${desc})` : ''} was declined.${grace}`,
        body: `Updating your card takes less than a minute and automatically retries your invoice.`,
        defaultCtaLabel: `Update payment method`,
        badgeLabel: `Payment Failed`,
        badgeBg: '#fee2e2',
        badgeFg: '#991b1b',
        transactional: true,
      }
    }
    case 'payment_receipt': {
      const amount = formatMoneyFromData(data)
      const plan = data?.planName?.trim() || `${appName} purchase`
      return {
        subject: `Receipt for your ${appName} payment${amount ? ` (${amount})` : ''}`,
        headline: `Thanks for your payment`,
        intro: `Your payment for ${plan}${amount ? ` of ${amount}` : ''} has been confirmed and applied to your ${appName} account.`,
        body: `Keep this email for your billing records. You can review your account and invoices anytime below.`,
        defaultCtaLabel: `View account & billing`,
        badgeLabel: `Paid`,
        badgeBg: '#dcfce7',
        badgeFg: '#166534',
        transactional: true,
      }
    }
    case 'async_job_completed': {
      const title = data?.jobTitle?.trim() || 'your job'
      return {
        subject: `${appName}: ${data?.jobTitle?.trim() ? `"${data.jobTitle.trim()}"` : 'Your job'} is complete`,
        headline: `Your result is ready`,
        intro: `Good news—${title} in ${appName} has finished processing${data?.jobDurationLabel ? ` (${data.jobDurationLabel.trim()})` : ''}.`,
        body: `Open the direct link below to inspect, share, or export your completed output.`,
        defaultCtaLabel: `View result`,
        badgeLabel: `Completed`,
        badgeBg: '#dcfce7',
        badgeFg: '#166534',
        transactional: true,
      }
    }
    case 'magic_link_otp': {
      const expires =
        typeof data?.expiresInMinutes === 'number' && data.expiresInMinutes > 0
          ? Math.floor(data.expiresInMinutes)
          : 15
      return {
        subject: data?.otpCode?.trim()
          ? `${data.otpCode.trim()} is your ${appName} sign-in code`
          : `Sign in to ${appName}`,
        headline: `Sign in to ${appName}`,
        intro: `Use the verification code or one-click sign-in link below to access your ${appName} account. This request expires in ${expires} minutes.`,
        body: `If you didn't request this sign-in email, you can safely ignore it—your account remains secure.`,
        defaultCtaLabel: `Sign in to ${appName}`,
        badgeLabel: `Security Code`,
        badgeBg: '#e0e7ff',
        badgeFg: '#3730a3',
        transactional: true,
      }
    }
    case 'weekly_usage_summary': {
      const period = data?.periodLabel?.trim() || 'This Week'
      return {
        subject: `Your ${appName} weekly summary (${period})`,
        headline: `Your ${period} in ${appName}`,
        intro: `Here is a quick snapshot of your activity and value delivered in ${appName} over ${period.toLowerCase()}.`,
        body: `Jump back into your workspace to review detailed history or kick off your next workflow.`,
        defaultCtaLabel: `Open dashboard`,
        badgeLabel: period,
        badgeBg: '#e0f2fe',
        badgeFg: '#075985',
      }
    }
  }
}

function buildTemplateDetailSections(
  kind: LifecycleEmailKind,
  data: LifecycleEmailTemplateData | undefined,
  primaryColor: string,
  accentColor: string,
): { html: string; textLines: string[] } {
  if (!data) return { html: '', textLines: [] }
  const textLines: string[] = []

  if (kind === 'credits_low_80pct' || kind === 'credits_depleted') {
    const pct = kind === 'credits_depleted' ? 100 : (resolveUsagePercent(data) ?? 80)
    const remaining =
      typeof data.creditsRemaining === 'number'
        ? Math.max(0, Math.floor(data.creditsRemaining))
        : kind === 'credits_depleted'
          ? 0
          : undefined
    const total =
      typeof data.creditsTotal === 'number' && data.creditsTotal > 0
        ? Math.floor(data.creditsTotal)
        : undefined
    const barColor = kind === 'credits_depleted' ? '#dc2626' : '#d97706'

    if (remaining !== undefined || total !== undefined) {
      const summaryLine =
        remaining !== undefined && total !== undefined
          ? `Remaining credits: ${remaining.toLocaleString('en-US')} / ${total.toLocaleString('en-US')} (${pct}% used)`
          : remaining !== undefined
            ? `Remaining credits: ${remaining.toLocaleString('en-US')}`
            : `Credit usage: ${pct}%`
      textLines.push(summaryLine)
      const html = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 18px;background:${accentColor};border:1px solid #e2e8f0;border-radius:10px;">
        <tr>
          <td style="padding:14px 16px;">
            <p style="margin:0 0 8px;font-size:13px;font-weight:600;color:#0f172a;">${escapeHtml(summaryLine)}</p>
            <div style="width:100%;height:8px;background:#e2e8f0;border-radius:999px;overflow:hidden;">
              <div style="width:${pct}%;height:8px;background:${barColor};border-radius:999px;"></div>
            </div>
          </td>
        </tr>
      </table>`
      return { html, textLines }
    }
  }

  if (kind === 'payment_receipt' || kind === 'payment_failed_dunning') {
    const rows: Array<[string, string]> = []
    if (data.planName?.trim()) rows.push(['Plan', data.planName.trim()])
    const amount = formatMoneyFromData(data)
    if (amount) rows.push(['Amount', amount])
    if (data.transactionId?.trim()) rows.push(['Reference ID', data.transactionId.trim()])
    if (data.occurredAt?.trim()) rows.push(['Date', data.occurredAt.trim()])
    if (kind === 'payment_failed_dunning' && data.failureReason?.trim()) {
      rows.push(['Reason', data.failureReason.trim()])
    }
    if (kind === 'payment_failed_dunning' && data.nextRetryAt?.trim()) {
      rows.push(['Next Retry', data.nextRetryAt.trim()])
    }
    if (rows.length > 0) {
      for (const [k, v] of rows) textLines.push(`${k}: ${v}`)
      const trHtml = rows
        .map(
          ([k, v]) => `<tr>
            <td style="padding:8px 12px;font-size:13px;color:#64748b;border-bottom:1px solid #e2e8f0;">${escapeHtml(k)}</td>
            <td style="padding:8px 12px;font-size:13px;font-weight:600;color:#0f172a;text-align:right;border-bottom:1px solid #e2e8f0;word-break:break-all;">${escapeHtml(v)}</td>
          </tr>`,
        )
        .join('')
      const html = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 18px;background:${accentColor};border:1px solid #e2e8f0;border-radius:10px;border-collapse:separate;">
        ${trHtml}
      </table>`
      return { html, textLines }
    }
  }

  if (kind === 'async_job_completed') {
    const rows: Array<[string, string]> = []
    if (data.jobTitle?.trim()) rows.push(['Job', data.jobTitle.trim()])
    if (data.jobId?.trim()) rows.push(['Job ID', data.jobId.trim()])
    if (data.jobDurationLabel?.trim()) rows.push(['Duration', data.jobDurationLabel.trim()])
    if (data.resultSummary?.trim()) rows.push(['Summary', data.resultSummary.trim()])
    if (rows.length > 0) {
      for (const [k, v] of rows) textLines.push(`${k}: ${v}`)
      const trHtml = rows
        .map(
          ([k, v]) => `<tr>
            <td style="padding:8px 12px;font-size:13px;color:#64748b;vertical-align:top;width:30%;border-bottom:1px solid #e2e8f0;">${escapeHtml(k)}</td>
            <td style="padding:8px 12px;font-size:13px;font-weight:500;color:#0f172a;border-bottom:1px solid #e2e8f0;">${escapeHtml(v)}</td>
          </tr>`,
        )
        .join('')
      const html = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 18px;background:${accentColor};border:1px solid #e2e8f0;border-radius:10px;border-collapse:separate;">
        ${trHtml}
      </table>`
      return { html, textLines }
    }
  }

  if (kind === 'magic_link_otp' && data.otpCode?.trim()) {
    const code = data.otpCode.trim()
    textLines.push(`Verification code: ${code}`)
    if (data.requestedFromIp?.trim()) {
      textLines.push(`Requested from IP: ${data.requestedFromIp.trim()}`)
    }
    const ipHtml = data.requestedFromIp?.trim()
      ? `<p style="margin:8px 0 0;font-size:12px;color:#64748b;">Requested from IP: ${escapeHtml(data.requestedFromIp.trim())}</p>`
      : ''
    const html = `<div style="margin:0 0 20px;padding:18px 16px;background:${accentColor};border:1px solid #e2e8f0;border-radius:10px;text-align:center;">
      <p style="margin:0 0 6px;font-size:11px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#64748b;">One-Time Verification Code</p>
      <p style="margin:0;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:28px;font-weight:700;letter-spacing:0.22em;color:${primaryColor};">${escapeHtml(code)}</p>
      ${ipHtml}
    </div>`
    return { html, textLines }
  }

  if (kind === 'weekly_usage_summary') {
    const metrics = data.metrics ?? []
    const blocks: string[] = []
    if (metrics.length > 0) {
      for (const m of metrics) {
        textLines.push(`- ${m.label}: ${m.value}${m.delta ? ` (${m.delta})` : ''}`)
      }
      const cells = metrics
        .map(
          (m) => `<td style="padding:12px;background:${accentColor};border:1px solid #e2e8f0;border-radius:8px;vertical-align:top;">
            <p style="margin:0 0 4px;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.04em;color:#64748b;">${escapeHtml(m.label)}</p>
            <p style="margin:0;font-size:20px;font-weight:700;color:#0f172a;">${escapeHtml(m.value)}</p>
            ${m.delta ? `<p style="margin:4px 0 0;font-size:12px;color:#059669;font-weight:600;">${escapeHtml(m.delta)}</p>` : ''}
          </td>`,
        )
        .join('')
      blocks.push(
        `<table role="presentation" width="100%" cellspacing="8" cellpadding="0" style="margin:0 -8px 16px;"><tr>${cells}</tr></table>`,
      )
    }
    if (data.valueHighlight?.trim()) {
      textLines.push(`Highlight: ${data.valueHighlight.trim()}`)
      blocks.push(
        `<p style="margin:0 0 16px;padding:12px 14px;background:${accentColor};border-left:3px solid ${primaryColor};color:#334155;font-size:14px;line-height:1.6;">${escapeHtml(data.valueHighlight.trim())}</p>`,
      )
    }
    return { html: blocks.join(''), textLines }
  }

  return { html: '', textLines: [] }
}

function resolveLifecycleCampaign(kind: LifecycleEmailKind, campaign?: string): string {
  return campaign?.trim() || `lifecycle_${kind}`
}

export function buildLifecycleEmailTemplate(
  input: LifecycleEmailTemplateInput,
): LifecycleEmailTemplateOutput {
  const displayAppName = (input.brand?.productName ?? input.appName).trim()
  if (!displayAppName) {
    throw new Error('buildLifecycleEmailTemplate: "appName" is required')
  }

  const parsedBase = assertHttpUrl(input.baseUrl, 'baseUrl')
  const preset = resolveTemplatePreset(input.kind, displayAppName, input.data)

  let unsubscribeUrl = ''
  if (input.unsubscribeUrl && input.unsubscribeUrl.trim()) {
    unsubscribeUrl = assertHttpUrl(input.unsubscribeUrl.trim(), 'unsubscribeUrl').toString()
  } else if (!preset.transactional) {
    throw new Error(
      `buildLifecycleEmailTemplate: "unsubscribeUrl" is required for kind "${input.kind}"`,
    )
  }

  let targetUrl: URL
  if (input.ctaUrl && input.ctaUrl.trim()) {
    try {
      targetUrl = new URL(input.ctaUrl.trim(), parsedBase)
    } catch {
      throw new Error(`Invalid ctaUrl: "${input.ctaUrl}" is not a valid URL`)
    }
    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
      throw new Error('Invalid ctaUrl: must use http:// or https:// protocol')
    }
  } else {
    targetUrl = new URL(parsedBase.toString())
  }

  const campaign = resolveLifecycleCampaign(input.kind, input.campaign)
  const utmSource = input.utmSource?.trim() || 'email'
  const utmMedium = input.utmMedium?.trim() || 'lifecycle'
  targetUrl.searchParams.set('utm_source', utmSource)
  targetUrl.searchParams.set('utm_medium', utmMedium)
  targetUrl.searchParams.set('utm_campaign', campaign)

  const trackedUrl = targetUrl.toString()
  const ctaLabel = input.ctaLabel?.trim() || preset.defaultCtaLabel
  const recipientName = input.recipientName?.trim()
  const greeting = recipientName ? `Hi ${recipientName},` : 'Hi there,'
  const customNote = input.customNote?.trim() || ''

  const primaryColor = sanitizeHexColor(input.brand?.primaryColor, '#0f172a')
  const accentColor = sanitizeHexColor(input.brand?.accentColor, '#f8fafc')
  let safeLogoHtml = ''
  if (input.brand?.logoUrl && input.brand.logoUrl.trim()) {
    const validLogo = assertHttpUrl(input.brand.logoUrl.trim(), 'brand.logoUrl').toString()
    const logoAlt = escapeHtml(input.brand.logoAlt?.trim() || displayAppName)
    safeLogoHtml = `<p style="margin:0 0 12px;"><img src="${escapeHtml(validLogo)}" alt="${logoAlt}" height="28" style="display:block;height:28px;max-width:180px;border:0;" /></p>`
  }

  const safeAppName = escapeHtml(displayAppName)
  const safeHeadline = escapeHtml(preset.headline)
  const safeGreeting = escapeHtml(greeting)
  const safeIntro = escapeHtml(preset.intro)
  const safeBody = escapeHtml(preset.body)
  const safeCtaLabel = escapeHtml(ctaLabel)
  const safeTrackedUrl = escapeHtml(trackedUrl)
  const safeUnsubscribeUrl = unsubscribeUrl ? escapeHtml(unsubscribeUrl) : ''
  const safeBadgeHtml = preset.badgeLabel
    ? `<span style="display:inline-block;margin:0 0 12px;padding:4px 10px;background:${preset.badgeBg ?? accentColor};color:${preset.badgeFg ?? primaryColor};border-radius:999px;font-size:12px;font-weight:600;">${escapeHtml(preset.badgeLabel)}</span>`
    : ''
  const detailSections = buildTemplateDetailSections(
    input.kind,
    input.data,
    primaryColor,
    accentColor,
  )
  const safeCustomNoteHtml = customNote
    ? `<p style="margin:0 0 16px;padding:12px 14px;background:${accentColor};border-left:3px solid ${primaryColor};color:#334155;font-size:14px;line-height:1.6;">${escapeHtml(customNote)}</p>`
    : ''
  const postalAddress = input.postalAddress?.trim() || ''
  const safePostalHtml = postalAddress
    ? `<br /><span style="color:#94a3b8;">${escapeHtml(postalAddress)}</span>`
    : ''
  const supportEmail = input.brand?.supportEmail?.trim() || ''
  const safeSupportHtml = supportEmail
    ? ` Need help? Contact <a href="mailto:${escapeHtml(supportEmail)}" style="color:#475569;">${escapeHtml(supportEmail)}</a>.`
    : ''
  const footerNote = input.brand?.footerNote?.trim() || ''
  const safeFooterNoteHtml = footerNote
    ? `<br /><span style="color:#94a3b8;">${escapeHtml(footerNote)}</span>`
    : ''

  const footerMainHtml = unsubscribeUrl
    ? `You received this email because you subscribed to updates from ${safeAppName}. <a href="${safeUnsubscribeUrl}" style="color:#475569;text-decoration:underline;">Unsubscribe</a>${safeSupportHtml}${safeFooterNoteHtml}${safePostalHtml}`
    : `This is an automated account notification from ${safeAppName}.${safeSupportHtml}${safeFooterNoteHtml}${safePostalHtml}`

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(preset.subject)}</title>
</head>
<body style="margin:0;padding:24px 12px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;">
    <tr>
      <td style="padding:28px 28px 20px;">
        ${safeLogoHtml}<p style="margin:0 0 8px;font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:#64748b;">${safeAppName}</p>
        ${safeBadgeHtml}
        <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#0f172a;">${safeHeadline}</h1>
        <p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#334155;">${safeGreeting}</p>
        <p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#334155;">${safeIntro}</p>
        ${detailSections.html}
        ${safeCustomNoteHtml}
        <p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#334155;">${safeBody}</p>
        <p style="margin:0 0 20px;">
          <a href="${safeTrackedUrl}" style="display:inline-block;padding:12px 20px;background:${primaryColor};color:#ffffff;text-decoration:none;border-radius:8px;font-size:15px;font-weight:600;">${safeCtaLabel}</a>
        </p>
        <p style="margin:0;font-size:12px;line-height:1.5;color:#64748b;word-break:break-all;">Or copy this link: <a href="${safeTrackedUrl}" style="color:#334155;">${safeTrackedUrl}</a></p>
      </td>
    </tr>
    <tr>
      <td style="padding:16px 28px 24px;border-top:1px solid #e2e8f0;font-size:12px;line-height:1.5;color:#64748b;">
        ${footerMainHtml}
      </td>
    </tr>
  </table>
</body>
</html>`

  const textLines = [
    greeting,
    '',
    preset.intro,
    ...(detailSections.textLines.length > 0 ? ['', ...detailSections.textLines] : []),
    ...(customNote ? ['', customNote] : []),
    '',
    preset.body,
    '',
    `${ctaLabel}: ${trackedUrl}`,
    '',
    '---',
    ...(unsubscribeUrl
      ? [
          `You received this email because you subscribed to updates from ${displayAppName}.`,
          `Unsubscribe: ${unsubscribeUrl}`,
        ]
      : [`This is an automated account notification from ${displayAppName}.`]),
    ...(supportEmail ? [`Support: ${supportEmail}`] : []),
    ...(footerNote ? [footerNote] : []),
    ...(postalAddress ? [postalAddress] : []),
  ]

  return {
    campaign,
    subject: preset.subject,
    html,
    text: textLines.join('\n'),
    trackedUrl,
  }
}

export interface LifecycleDripBatchOptions {
  db: EmailDatabaseLike
  sender: EmailSender
  step: string
  kind: LifecycleEmailKind
  appName: string
  baseUrl: string
  unsubscribeBaseUrl?: string
  buildUnsubscribeUrl?: (subscriber: EmailSubscriberRecord) => string
  ctaUrl?: string
  ctaLabel?: string
  customNote?: string
  campaign?: string
  /** CAN-SPAM physical postal mailing address forwarded to `buildLifecycleEmailTemplate`. */
  postalAddress?: string
  minAgeHours?: number
  maxAgeHours?: number
  limit?: number
  dryRun?: boolean
  /** Maximum attempts per subscriber across in-run exponential backoff and cross-batch retries of failed rows (default: 3). */
  maxAttempts?: number
  /** Base delay in ms for exponential backoff between in-run retries (`baseDelayMs * 2^(attempt-1)`, default: 200; set 0 in unit tests). */
  retryBaseDelayMs?: number
  /** Optional custom sleep function for deterministic backoff testing. */
  sleep?: (delayMs: number) => Promise<void>
  now?: () => Date
  generateSendId?: () => string
  renderTemplate?: (
    subscriber: EmailSubscriberRecord,
    unsubscribeUrl: string,
  ) => LifecycleEmailTemplateOutput
}

export interface LifecycleDripBatchItemResult {
  subscriberId: string
  email: string
  sendId: string | null
  status: 'sent' | 'dry_run' | 'failed' | 'preview'
  provider: EmailProvider
  providerMessageId: string | null
  campaign: string
  subject: string
  trackedUrl: string
  unsubscribeUrl: string
  text?: string
  html?: string
  attempts?: number
  error?: string
}

export interface LifecycleDripBatchResult {
  step: string
  kind: LifecycleEmailKind
  dryRun: boolean
  eligibleCount: number
  processedCount: number
  sentCount: number
  failedCount: number
  previewCount: number
  items: LifecycleDripBatchItemResult[]
}

export async function runLifecycleDripBatch(
  opts: LifecycleDripBatchOptions,
): Promise<LifecycleDripBatchResult> {
  const step = opts.step.trim()
  if (!step) {
    throw new Error('runLifecycleDripBatch: "step" is required')
  }

  const adapter = resolveSqlAdapter(opts.db)
  const now = opts.now ?? (() => new Date())
  const nowDate = now()
  const nowMs = nowDate.getTime()
  const generateSendId = opts.generateSendId ?? (() => crypto.randomUUID())
  const dryRun = opts.dryRun === true
  const limit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.floor(opts.limit)
      : 100

  const defaultUnsubBase =
    opts.unsubscribeBaseUrl ??
    new URL('/api/email/unsubscribe', assertHttpUrl(opts.baseUrl, 'baseUrl')).toString()

  const buildUnsubUrl =
    opts.buildUnsubscribeUrl ??
    ((subscriber: EmailSubscriberRecord) => {
      const u = new URL(defaultUnsubBase)
      u.searchParams.set('token', subscriber.unsubscribeToken)
      return u.toString()
    })

  const maxAttempts =
    typeof opts.maxAttempts === 'number' && Number.isFinite(opts.maxAttempts) && opts.maxAttempts >= 1
      ? Math.min(10, Math.floor(opts.maxAttempts))
      : 3
  const retryBaseDelayMs =
    typeof opts.retryBaseDelayMs === 'number' &&
    Number.isFinite(opts.retryBaseDelayMs) &&
    opts.retryBaseDelayMs >= 0
      ? Math.floor(opts.retryBaseDelayMs)
      : 200
  const sleepFn =
    opts.sleep ??
    ((delayMs: number) =>
      delayMs > 0 ? new Promise<void>((resolve) => setTimeout(resolve, delayMs)) : Promise.resolve())

  const isTransientSendFailure = (res: SendEmailResult): boolean => {
    if (res.ok) return false
    if (res.httpStatus === undefined) return true // network / timeout exception
    return (
      res.httpStatus === 408 ||
      res.httpStatus === 425 ||
      res.httpStatus === 429 ||
      (res.httpStatus >= 500 && res.httpStatus < 600)
    )
  }

  // Ensure legacy `email_sends` tables created before the `attempts` column was added still work seamlessly
  let hasAttemptsColumn = true
  try {
    await adapter.query('SELECT attempts FROM email_sends LIMIT 1', [])
  } catch {
    try {
      await adapter.run('ALTER TABLE email_sends ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1', [])
    } catch {
      hasAttemptsColumn = false
    }
  }

  const whereClauses: string[] = [
    `s.status = 'active'`,
    hasAttemptsColumn
      ? `NOT EXISTS (
      SELECT 1 FROM email_sends es
      WHERE es.subscriber_id = s.id AND es.sequence_step = ?
        AND (es.status != 'failed' OR COALESCE(es.attempts, 1) >= ?)
    )`
      : `NOT EXISTS (
      SELECT 1 FROM email_sends es
      WHERE es.subscriber_id = s.id AND es.sequence_step = ?
        AND es.status != 'failed'
    )`,
  ]
  const params: unknown[] = hasAttemptsColumn ? [step, maxAttempts] : [step]

  if (typeof opts.minAgeHours === 'number' && Number.isFinite(opts.minAgeHours) && opts.minAgeHours > 0) {
    const cutoffIso = new Date(nowMs - opts.minAgeHours * 3_600_000).toISOString()
    whereClauses.push(`s.subscribed_at <= ?`)
    params.push(cutoffIso)
  }

  if (typeof opts.maxAgeHours === 'number' && Number.isFinite(opts.maxAgeHours) && opts.maxAgeHours > 0) {
    const earliestIso = new Date(nowMs - opts.maxAgeHours * 3_600_000).toISOString()
    whereClauses.push(`s.subscribed_at >= ?`)
    params.push(earliestIso)
  }

  params.push(limit)

  const rows = await adapter.query<RawSubscriberRow>(
    `SELECT s.id, s.email, s.status, s.source, s.utm_source, s.utm_medium, s.utm_campaign,
            s.unsubscribe_token, s.metadata_json, s.subscribed_at, s.unsubscribed_at, s.updated_at
     FROM email_subscribers s
     WHERE ${whereClauses.join(' AND ')}
     ORDER BY s.subscribed_at ASC
     LIMIT ?`,
    params,
  )

  const items: LifecycleDripBatchItemResult[] = []
  let sentCount = 0
  let failedCount = 0
  let previewCount = 0
  const campaign = resolveLifecycleCampaign(opts.kind, opts.campaign)

  for (const row of rows) {
    const subscriber = mapSubscriberRow(row)
    const unsubscribeUrl = buildUnsubUrl(subscriber)
    const recipientName =
      cleanOptionalString(subscriber.metadata.name ?? subscriber.metadata.recipientName, 120) ??
      undefined

    const rendered = opts.renderTemplate
      ? opts.renderTemplate(subscriber, unsubscribeUrl)
      : buildLifecycleEmailTemplate({
          kind: opts.kind,
          appName: opts.appName,
          baseUrl: opts.baseUrl,
          unsubscribeUrl,
          recipientName,
          ctaUrl: opts.ctaUrl,
          ctaLabel: opts.ctaLabel,
          customNote: opts.customNote,
          campaign,
          postalAddress: opts.postalAddress,
        })
    const effectiveCampaign = rendered.campaign || campaign

    if (dryRun) {
      previewCount += 1
      items.push({
        subscriberId: subscriber.id,
        email: subscriber.email,
        sendId: null,
        status: 'preview',
        provider: opts.sender.provider,
        providerMessageId: null,
        campaign: effectiveCampaign,
        subject: rendered.subject,
        trackedUrl: rendered.trackedUrl,
        unsubscribeUrl,
        text: rendered.text,
        html: rendered.html,
      })
      continue
    }

    const claimStartedAt = now().toISOString()
    const candidateSendId = generateSendId()

    // Atomically claim `(subscriber_id, sequence_step)` before dispatching to the email provider
    // so concurrent workers can never double-send the same lifecycle step.
    const isMysql = adapter.dialect === 'mysql'
    const insertClaimSql = hasAttemptsColumn
      ? isMysql
        ? `INSERT IGNORE INTO email_sends (
            send_id, subscriber_id, sequence_step, kind, provider,
            provider_message_id, status, error, attempts, sent_at
          ) VALUES (?, ?, ?, ?, ?, NULL, 'sending', NULL, 0, ?)`
        : `INSERT INTO email_sends (
            send_id, subscriber_id, sequence_step, kind, provider,
            provider_message_id, status, error, attempts, sent_at
          ) VALUES (?, ?, ?, ?, ?, NULL, 'sending', NULL, 0, ?)
          ON CONFLICT (subscriber_id, sequence_step) DO NOTHING`
      : isMysql
        ? `INSERT IGNORE INTO email_sends (
            send_id, subscriber_id, sequence_step, kind, provider,
            provider_message_id, status, error, sent_at
          ) VALUES (?, ?, ?, ?, ?, NULL, 'sending', NULL, ?)`
        : `INSERT INTO email_sends (
            send_id, subscriber_id, sequence_step, kind, provider,
            provider_message_id, status, error, sent_at
          ) VALUES (?, ?, ?, ?, ?, NULL, 'sending', NULL, ?)
          ON CONFLICT (subscriber_id, sequence_step) DO NOTHING`

    const insertClaim = await adapter.run(insertClaimSql, [
      candidateSendId,
      subscriber.id,
      step,
      opts.kind,
      opts.sender.provider,
      claimStartedAt,
    ])

    let claimed = insertClaim.changes > 0
    let sendId = candidateSendId
    let priorAttempts = 0

    if (!claimed) {
      // A row already exists: only reclaim atomically if it is in `'failed'` state and under `maxAttempts`.
      const reclaimRes = hasAttemptsColumn
        ? await adapter.run(
            `UPDATE email_sends
             SET status = 'sending',
                 provider = ?,
                 error = NULL,
                 sent_at = ?
             WHERE subscriber_id = ? AND sequence_step = ?
               AND status = 'failed'
               AND COALESCE(attempts, 1) < ?`,
            [opts.sender.provider, claimStartedAt, subscriber.id, step, maxAttempts],
          )
        : await adapter.run(
            `UPDATE email_sends
             SET status = 'sending',
                 provider = ?,
                 error = NULL,
                 sent_at = ?
             WHERE subscriber_id = ? AND sequence_step = ?
               AND status = 'failed'`,
            [opts.sender.provider, claimStartedAt, subscriber.id, step],
          )

      if (reclaimRes.changes <= 0) {
        // Another worker already claimed, sent, or exhausted retries for this subscriber/step.
        continue
      }
      claimed = true

      const existingRow = hasAttemptsColumn
        ? await adapter.first<{ send_id: string; attempts: number | string }>(
            `SELECT send_id, attempts FROM email_sends WHERE subscriber_id = ? AND sequence_step = ?`,
            [subscriber.id, step],
          )
        : await adapter.first<{ send_id: string }>(
            `SELECT send_id FROM email_sends WHERE subscriber_id = ? AND sequence_step = ?`,
            [subscriber.id, step],
          )

      if (existingRow?.send_id) {
        sendId = existingRow.send_id
      }
      priorAttempts =
        existingRow && 'attempts' in existingRow && Number.isFinite(Number(existingRow.attempts))
          ? Math.max(0, Math.floor(Number(existingRow.attempts)))
          : 1
    }

    const remainingAttempts = Math.max(1, maxAttempts - priorAttempts)
    let sendResult: SendEmailResult = {
      ok: false,
      provider: opts.sender.provider,
      status: 'failed',
      messageId: null,
      headers: {},
      error: 'Unknown send error',
    }
    let runAttempts = 0

    try {
      for (let attempt = 1; attempt <= remainingAttempts; attempt++) {
        runAttempts += 1
        sendResult = await opts.sender.send({
          to: subscriber.email,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          unsubscribeUrl,
          idempotencyKey: `${step}:${subscriber.id}`,
          tags: {
            step,
            kind: opts.kind,
            campaign: effectiveCampaign,
          },
        })
        if (sendResult.ok || !isTransientSendFailure(sendResult) || attempt >= remainingAttempts) {
          break
        }
        const backoffMs = retryBaseDelayMs * Math.pow(2, priorAttempts + attempt - 1)
        await sleepFn(backoffMs)
      }
    } catch (err) {
      sendResult = {
        ok: false,
        provider: opts.sender.provider,
        status: 'failed',
        messageId: null,
        headers: {},
        error: err instanceof Error ? err.message : String(err),
      }
    }

    const totalAttempts = priorAttempts + Math.max(1, runAttempts)
    const sentAt = now().toISOString()

    if (hasAttemptsColumn) {
      await adapter.run(
        `UPDATE email_sends
         SET provider = ?,
             provider_message_id = COALESCE(?, provider_message_id),
             status = ?,
             error = ?,
             attempts = ?,
             sent_at = ?
         WHERE subscriber_id = ? AND sequence_step = ?`,
        [
          sendResult.provider,
          sendResult.messageId,
          sendResult.status,
          sendResult.error ?? null,
          totalAttempts,
          sentAt,
          subscriber.id,
          step,
        ],
      )
    } else {
      await adapter.run(
        `UPDATE email_sends
         SET provider = ?,
             provider_message_id = COALESCE(?, provider_message_id),
             status = ?,
             error = ?,
             sent_at = ?
         WHERE subscriber_id = ? AND sequence_step = ?`,
        [
          sendResult.provider,
          sendResult.messageId,
          sendResult.status,
          sendResult.error ?? null,
          sentAt,
          subscriber.id,
          step,
        ],
      )
    }

    if (sendResult.ok) {
      sentCount += 1
    } else {
      failedCount += 1
    }

    items.push({
      subscriberId: subscriber.id,
      email: subscriber.email,
      sendId,
      status: sendResult.status,
      provider: sendResult.provider,
      providerMessageId: sendResult.messageId,
      campaign: effectiveCampaign,
      subject: rendered.subject,
      trackedUrl: rendered.trackedUrl,
      unsubscribeUrl,
      text: rendered.text,
      html: rendered.html,
      attempts: totalAttempts,
      ...(sendResult.error ? { error: sendResult.error } : {}),
    })
  }

  return {
    step,
    kind: opts.kind,
    dryRun,
    eligibleCount: rows.length,
    processedCount: items.length,
    sentCount,
    failedCount,
    previewCount,
    items,
  }
}


// ============================================================================
// Lightweight Email Transports (Postmark / AWS SES SigV4 / Cloudflare Email Workers)
// ============================================================================

const emailTextEncoder = new TextEncoder()

function normalizeAndValidateSendInput(
  input: SendEmailInput,
  defaultFrom: string,
  defaultReplyTo: string | undefined,
  defaultHeaders: Record<string, string>,
  provider: EmailProvider,
):
  | {
      ok: true
      from: string
      to: string[]
      subject: string
      replyTo?: string
      headers: Record<string, string>
    }
  | { ok: false; result: SendEmailResult } {
  const rawRecipients = Array.isArray(input.to) ? input.to : [input.to]
  const recipients: string[] = []
  const seenRecipients = new Set<string>()
  let hasInvalidRecipient = rawRecipients.length === 0
  for (const rawAddr of rawRecipients) {
    if (typeof rawAddr !== 'string' || !isValidEmail(rawAddr)) {
      hasInvalidRecipient = true
      break
    }
    const addr = normalizeEmail(rawAddr)
    if (!seenRecipients.has(addr)) {
      seenRecipients.add(addr)
      recipients.push(addr)
    }
  }

  if (hasInvalidRecipient || recipients.length === 0) {
    return {
      ok: false,
      result: {
        ok: false,
        provider,
        status: 'failed',
        messageId: null,
        headers: {},
        error: 'Invalid recipient email address',
      },
    }
  }

  const rawFrom = input.from ?? defaultFrom
  assertSafeHeaderValue(rawFrom, 'from')
  const from = rawFrom.trim()
  if (!from) {
    throw new Error('Invalid from: address cannot be empty')
  }
  const rawReplyTo = input.replyTo ?? defaultReplyTo
  if (rawReplyTo !== undefined) {
    assertSafeHeaderValue(rawReplyTo, 'replyTo')
  }
  const replyTo = rawReplyTo?.trim() || undefined
  assertSafeHeaderValue(input.subject, 'subject')
  const subject = input.subject.trim()
  if (!subject) {
    return {
      ok: false,
      result: {
        ok: false,
        provider,
        status: 'failed',
        messageId: null,
        headers: {},
        error: 'Email subject is required',
      },
    }
  }

  const emailHeaders: Record<string, string> = {
    ...defaultHeaders,
    ...sanitizeAndValidateHeaders(input.headers, 'headers'),
  }

  if (input.unsubscribeUrl && input.unsubscribeUrl.trim()) {
    const safeUnsubUrl = assertHttpUrl(input.unsubscribeUrl.trim(), 'unsubscribeUrl').toString()
    assertSafeHeaderValue(safeUnsubUrl, 'unsubscribeUrl')
    emailHeaders['List-Unsubscribe'] = `<${safeUnsubUrl}>`
    emailHeaders['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click'
  }

  return {
    ok: true,
    from,
    to: recipients,
    subject,
    replyTo,
    headers: emailHeaders,
  }
}

export interface PostmarkEmailTransportConfig {
  serverToken: string
  from: string
  replyTo?: string
  messageStream?: string
  apiUrl?: string
  defaultHeaders?: Record<string, string>
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

const DEFAULT_POSTMARK_API_URL = 'https://api.postmarkapp.com/email'

/**
 * Lightweight zero-dependency Postmark HTTP API email transport.
 * Edge-safe for Cloudflare Workers and Node 20+.
 */
export function createPostmarkEmailTransport(config: PostmarkEmailTransportConfig): EmailSender {
  if (!config.from || !config.from.trim()) {
    throw new Error('createPostmarkEmailTransport: "from" address is required')
  }
  if (!config.serverToken || !config.serverToken.trim()) {
    throw new Error('createPostmarkEmailTransport: "serverToken" is required')
  }
  assertSafeHeaderValue(config.from, 'from')
  if (config.replyTo) {
    assertSafeHeaderValue(config.replyTo, 'replyTo')
  }
  const apiUrl = config.apiUrl?.trim() || DEFAULT_POSTMARK_API_URL
  assertHttpUrl(apiUrl, 'apiUrl')
  const validatedDefaultHeaders = sanitizeAndValidateHeaders(
    config.defaultHeaders,
    'defaultHeaders',
  )
  const timeoutMs =
    typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? Math.floor(config.timeoutMs)
      : EMAIL_FETCH_TIMEOUT_MS
  const fetchFn = resolveFetchImpl(config.fetchImpl)

  return {
    provider: 'postmark',
    async send(input: SendEmailInput): Promise<SendEmailResult> {
      const validated = normalizeAndValidateSendInput(
        input,
        config.from,
        config.replyTo,
        validatedDefaultHeaders,
        'postmark',
      )
      if (!validated.ok) return validated.result

      const body: Record<string, unknown> = {
        From: validated.from,
        To: validated.to.join(', '),
        Subject: validated.subject,
        HtmlBody: input.html,
      }
      if (input.text !== undefined) body.TextBody = input.text
      if (validated.replyTo) body.ReplyTo = validated.replyTo
      if (config.messageStream?.trim()) body.MessageStream = config.messageStream.trim()
      if (Object.keys(validated.headers).length > 0) {
        body.Headers = Object.entries(validated.headers).map(([Name, Value]) => ({ Name, Value }))
      }
      if (input.tags && Object.keys(input.tags).length > 0) {
        body.Metadata = { ...input.tags }
        const primaryTag = input.tags.kind ?? input.tags.campaign ?? Object.values(input.tags)[0]
        if (primaryTag) body.Tag = primaryTag
      }

      try {
        const res = await fetchFn(apiUrl, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-postmark-server-token': config.serverToken.trim(),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        })
        const rawText = await res.text()
        let parsed: Record<string, unknown> | null = null
        try {
          parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null
        } catch {
          parsed = null
        }

        if (!res.ok) {
          const errMsg =
            (typeof parsed?.Message === 'string' && parsed.Message) ||
            (typeof parsed?.message === 'string' && parsed.message) ||
            rawText ||
            `Postmark request failed with HTTP ${res.status}`
          return {
            ok: false,
            provider: 'postmark',
            status: 'failed',
            messageId: null,
            headers: validated.headers,
            error: errMsg,
            httpStatus: res.status,
          }
        }

        const messageId =
          (typeof parsed?.MessageID === 'string' && parsed.MessageID) ||
          (typeof parsed?.messageId === 'string' && parsed.messageId) ||
          null
        return {
          ok: true,
          provider: 'postmark',
          status: 'sent',
          messageId,
          headers: validated.headers,
          httpStatus: res.status,
        }
      } catch (err) {
        return {
          ok: false,
          provider: 'postmark',
          status: 'failed',
          messageId: null,
          headers: validated.headers,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    },
  }
}

export interface AwsSesEmailTransportConfig {
  region: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  from: string
  replyTo?: string
  configurationSetName?: string
  endpoint?: string
  defaultHeaders?: Record<string, string>
  timeoutMs?: number
  fetchImpl?: typeof fetch
  now?: () => Date
}

async function hmacSha256RawBytes(keyBytes: Uint8Array, message: string): Promise<Uint8Array> {
  const keyBuf = new ArrayBuffer(keyBytes.byteLength)
  new Uint8Array(keyBuf).set(keyBytes)
  const msgBytes = emailTextEncoder.encode(message)
  const msgBuf = new ArrayBuffer(msgBytes.byteLength)
  new Uint8Array(msgBuf).set(msgBytes)
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBuf,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, msgBuf)
  return new Uint8Array(sig)
}

function formatAwsSigV4Date(date: Date): { amzDate: string; dateStamp: string } {
  const pad2 = (n: number): string => String(n).padStart(2, '0')
  const dateStamp = `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}`
  const amzDate = `${dateStamp}T${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`
  return { dateStamp, amzDate }
}

function encodeAwsUriPath(pathname: string): string {
  return pathname
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(/[!'()*]/g, (c) =>
        `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/')
}

function buildAwsCanonicalQueryString(url: URL): string {
  const pairs: Array<[string, string]> = []
  url.searchParams.forEach((value, key) => {
    pairs.push([
      encodeURIComponent(key).replace(/[!'()*]/g, (c) =>
        `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
      encodeURIComponent(value).replace(/[!'()*]/g, (c) =>
        `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    ])
  })
  pairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
  return pairs.map(([k, v]) => `${k}=${v}`).join('&')
}

async function signAwsSesV2Request(params: {
  url: URL
  method: string
  body: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  date: Date
}): Promise<Record<string, string>> {
  const { amzDate, dateStamp } = formatAwsSigV4Date(params.date)
  const payloadHash = await sha256HexAsync(params.body)

  const headerMap: Record<string, string> = {
    'content-type': 'application/json',
    host: params.url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  }
  if (params.sessionToken) {
    headerMap['x-amz-security-token'] = params.sessionToken
  }

  const sortedHeaderNames = Object.keys(headerMap).sort()
  const canonicalHeaders = sortedHeaderNames
    .map((k) => `${k}:${headerMap[k].trim()}\n`)
    .join('')
  const signedHeaders = sortedHeaderNames.join(';')

  const canonicalRequest = [
    params.method.toUpperCase(),
    encodeAwsUriPath(params.url.pathname || '/'),
    buildAwsCanonicalQueryString(params.url),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const credentialScope = `${dateStamp}/${params.region}/ses/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await sha256HexAsync(canonicalRequest),
  ].join('\n')

  const kDate = await hmacSha256RawBytes(
    emailTextEncoder.encode(`AWS4${params.secretAccessKey}`),
    dateStamp,
  )
  const kRegion = await hmacSha256RawBytes(kDate, params.region)
  const kService = await hmacSha256RawBytes(kRegion, 'ses')
  const kSigning = await hmacSha256RawBytes(kService, 'aws4_request')
  const signature = bytesToHex(await hmacSha256RawBytes(kSigning, stringToSign))

  const outHeaders: Record<string, string> = {
    'content-type': 'application/json',
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
  if (params.sessionToken) {
    outHeaders['x-amz-security-token'] = params.sessionToken
  }
  return outHeaders
}

/**
 * Pure WebCrypto AWS SES v2 email transport signed with AWS Signature Version 4.
 * Zero `@aws-sdk/*` dependency — runs natively on Cloudflare Workers and Node 20+.
 */
export function createAwsSesEmailTransport(config: AwsSesEmailTransportConfig): EmailSender {
  if (!config.from || !config.from.trim()) {
    throw new Error('createAwsSesEmailTransport: "from" address is required')
  }
  if (!config.region || !config.region.trim()) {
    throw new Error('createAwsSesEmailTransport: "region" is required')
  }
  if (!config.accessKeyId || !config.accessKeyId.trim()) {
    throw new Error('createAwsSesEmailTransport: "accessKeyId" is required')
  }
  if (!config.secretAccessKey || !config.secretAccessKey.trim()) {
    throw new Error('createAwsSesEmailTransport: "secretAccessKey" is required')
  }
  assertSafeHeaderValue(config.from, 'from')
  if (config.replyTo) {
    assertSafeHeaderValue(config.replyTo, 'replyTo')
  }
  const region = config.region.trim()
  const rawEndpoint =
    config.endpoint?.trim() || `https://email.${region}.amazonaws.com/v2/email/outbound-emails`
  const endpointUrl = assertHttpUrl(rawEndpoint, 'endpoint')
  const validatedDefaultHeaders = sanitizeAndValidateHeaders(
    config.defaultHeaders,
    'defaultHeaders',
  )
  const timeoutMs =
    typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? Math.floor(config.timeoutMs)
      : EMAIL_FETCH_TIMEOUT_MS
  const fetchFn = resolveFetchImpl(config.fetchImpl)
  const now = config.now ?? (() => new Date())

  return {
    provider: 'aws_ses',
    async send(input: SendEmailInput): Promise<SendEmailResult> {
      const validated = normalizeAndValidateSendInput(
        input,
        config.from,
        config.replyTo,
        validatedDefaultHeaders,
        'aws_ses',
      )
      if (!validated.ok) return validated.result

      const simpleContent: Record<string, unknown> = {
        Subject: { Data: validated.subject, Charset: 'UTF-8' },
        Body: {
          Html: { Data: input.html, Charset: 'UTF-8' },
          ...(input.text !== undefined
            ? { Text: { Data: input.text, Charset: 'UTF-8' } }
            : {}),
        },
      }
      if (Object.keys(validated.headers).length > 0) {
        simpleContent.Headers = Object.entries(validated.headers).map(([Name, Value]) => ({
          Name,
          Value,
        }))
      }

      const payload: Record<string, unknown> = {
        FromEmailAddress: validated.from,
        Destination: { ToAddresses: validated.to },
        Content: { Simple: simpleContent },
      }
      if (validated.replyTo) {
        payload.ReplyToAddresses = [validated.replyTo]
      }
      if (config.configurationSetName?.trim()) {
        payload.ConfigurationSetName = config.configurationSetName.trim()
      }
      if (input.tags && Object.keys(input.tags).length > 0) {
        payload.EmailTags = Object.entries(input.tags).map(([Name, Value]) => ({ Name, Value }))
      }

      const body = JSON.stringify(payload)

      try {
        const signedHeaders = await signAwsSesV2Request({
          url: endpointUrl,
          method: 'POST',
          body,
          region,
          accessKeyId: config.accessKeyId.trim(),
          secretAccessKey: config.secretAccessKey.trim(),
          sessionToken: config.sessionToken?.trim() || undefined,
          date: now(),
        })

        const res = await fetchFn(endpointUrl.toString(), {
          method: 'POST',
          headers: signedHeaders,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        })
        const rawText = await res.text()
        let parsed: Record<string, unknown> | null = null
        try {
          parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null
        } catch {
          parsed = null
        }

        if (!res.ok) {
          const errMsg =
            (typeof parsed?.message === 'string' && parsed.message) ||
            (typeof parsed?.Message === 'string' && parsed.Message) ||
            rawText ||
            `AWS SES request failed with HTTP ${res.status}`
          return {
            ok: false,
            provider: 'aws_ses',
            status: 'failed',
            messageId: null,
            headers: validated.headers,
            error: errMsg,
            httpStatus: res.status,
          }
        }

        const messageId =
          (typeof parsed?.MessageId === 'string' && parsed.MessageId) ||
          (typeof parsed?.messageId === 'string' && parsed.messageId) ||
          null
        return {
          ok: true,
          provider: 'aws_ses',
          status: 'sent',
          messageId,
          headers: validated.headers,
          httpStatus: res.status,
        }
      } catch (err) {
        return {
          ok: false,
          provider: 'aws_ses',
          status: 'failed',
          messageId: null,
          headers: validated.headers,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    },
  }
}

export interface CloudflareSendEmailBindingLike {
  send(message: any): Promise<void>
}

export interface CloudflareEmailWorkerTransportConfig {
  /** Cloudflare Workers `SEND_EMAIL` binding (`env.SEND_EMAIL`). */
  binding: CloudflareSendEmailBindingLike
  from: string
  replyTo?: string
  defaultHeaders?: Record<string, string>
  /**
   * Optional message constructor (e.g. `(from, to, raw) => new EmailMessage(from, to, raw)`
   * imported from `cloudflare:email`). When omitted, falls back to `{ from, to, raw }`.
   */
  createMessage?: (from: string, to: string, rawMime: string) => unknown
  now?: () => Date
  generateId?: () => string
}

function toBase64Wrapped(input: string): string {
  const bytes = emailTextEncoder.encode(input)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  const b64 = btoa(binary)
  const lines: string[] = []
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76))
  }
  return lines.join('\r\n')
}

function encodeRfc2047IfNeeded(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) return value
  const bytes = emailTextEncoder.encode(value)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  return `=?UTF-8?B?${btoa(binary)}?=`
}

function extractAddressDomain(from: string): string {
  const match = from.match(/@([a-zA-Z0-9.-]+)/)
  return match?.[1]?.toLowerCase() || 'aisaaskit.local'
}

function buildRawMimeEmail(params: {
  from: string
  to: string
  subject: string
  html: string
  text?: string
  replyTo?: string
  messageId: string
  date: Date
  headers: Record<string, string>
  boundary: string
}): string {
  const lines: string[] = [
    `From: ${params.from}`,
    `To: ${params.to}`,
    `Subject: ${encodeRfc2047IfNeeded(params.subject)}`,
    `Date: ${params.date.toUTCString()}`,
    `Message-ID: <${params.messageId}>`,
    `MIME-Version: 1.0`,
  ]
  if (params.replyTo) {
    lines.push(`Reply-To: ${params.replyTo}`)
  }
  for (const [k, v] of Object.entries(params.headers)) {
    lines.push(`${k}: ${v}`)
  }

  const plainText = params.text ?? params.html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  lines.push(`Content-Type: multipart/alternative; boundary="${params.boundary}"`)
  lines.push('')
  lines.push(`--${params.boundary}`)
  lines.push('Content-Type: text/plain; charset=utf-8')
  lines.push('Content-Transfer-Encoding: base64')
  lines.push('')
  lines.push(toBase64Wrapped(plainText))
  lines.push(`--${params.boundary}`)
  lines.push('Content-Type: text/html; charset=utf-8')
  lines.push('Content-Transfer-Encoding: base64')
  lines.push('')
  lines.push(toBase64Wrapped(params.html))
  lines.push(`--${params.boundary}--`)
  lines.push('')
  return lines.join('\r\n')
}

/**
 * Lightweight email transport backed by Cloudflare Workers Email Routing (`SEND_EMAIL` binding).
 * Builds standards-compliant RFC 5322 / MIME `multipart/alternative` messages with zero dependencies.
 */
export function createCloudflareEmailWorkerTransport(
  config: CloudflareEmailWorkerTransportConfig,
): EmailSender {
  if (!config.binding || typeof config.binding.send !== 'function') {
    throw new Error('createCloudflareEmailWorkerTransport: "binding.send" function is required')
  }
  if (!config.from || !config.from.trim()) {
    throw new Error('createCloudflareEmailWorkerTransport: "from" address is required')
  }
  assertSafeHeaderValue(config.from, 'from')
  if (config.replyTo) {
    assertSafeHeaderValue(config.replyTo, 'replyTo')
  }
  const validatedDefaultHeaders = sanitizeAndValidateHeaders(
    config.defaultHeaders,
    'defaultHeaders',
  )
  const now = config.now ?? (() => new Date())
  const generateId = config.generateId ?? (() => crypto.randomUUID())
  const fromDomain = extractAddressDomain(config.from)

  return {
    provider: 'cloudflare_email',
    async send(input: SendEmailInput): Promise<SendEmailResult> {
      const validated = normalizeAndValidateSendInput(
        input,
        config.from,
        config.replyTo,
        validatedDefaultHeaders,
        'cloudflare_email',
      )
      if (!validated.ok) return validated.result

      const messageIds: string[] = []
      const date = now()

      try {
        for (const recipient of validated.to) {
          const id = `${generateId()}@${fromDomain}`
          const boundary = `aisaaskit_${generateId().replace(/-/g, '')}`
          const rawMime = buildRawMimeEmail({
            from: validated.from,
            to: recipient,
            subject: validated.subject,
            html: input.html,
            text: input.text,
            replyTo: validated.replyTo,
            messageId: id,
            date,
            headers: validated.headers,
            boundary,
          })

          const messageObj = config.createMessage
            ? config.createMessage(validated.from, recipient, rawMime)
            : { from: validated.from, to: recipient, raw: rawMime }

          await config.binding.send(messageObj)
          messageIds.push(id)
        }

        return {
          ok: true,
          provider: 'cloudflare_email',
          status: 'sent',
          messageId: messageIds[0] ?? null,
          headers: validated.headers,
        }
      } catch (err) {
        return {
          ok: false,
          provider: 'cloudflare_email',
          status: 'failed',
          messageId: null,
          headers: validated.headers,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    },
  }
}

// ============================================================================
// Declarative Commerce & Credits Lifecycle Email Bridge
// ============================================================================

export interface LifecycleEmailRecipient {
  email: string
  name?: string | null
  unsubscribeUrl?: string | null
}

export interface LifecycleEmailAttributionEvent {
  eventName: 'lifecycle_email_sent' | 'lifecycle_email_failed'
  kind: LifecycleEmailKind
  accountId?: string
  recipientEmail: string
  campaign: string
  utmSource: string
  utmMedium: string
  trackedUrl: string
  provider: EmailProvider
  messageId: string | null
  ok: boolean
  error?: string
  occurredAt: string
}

export interface WiredEmailDispatchResult {
  sent: boolean
  deduplicated?: boolean
  kind: LifecycleEmailKind
  recipientEmail: string
  campaign: string
  trackedUrl: string
  sendResult?: SendEmailResult
}

export interface WireCommerceAndCreditsEmailsOptions {
  sender: EmailSender
  appName: string
  baseUrl: string
  brand?: EmailBrandTheme
  postalAddress?: string
  /** Default `utm_source` (default: `'email'`). */
  utmSource?: string
  /** Default `utm_medium` (default: `'lifecycle_email'`). */
  utmMedium?: string
  /** Build an unsubscribe URL for an account/email (used for non-transactional templates). */
  buildUnsubscribeUrl?: (params: {
    accountId?: string
    email: string
    kind: LifecycleEmailKind
  }) => string | Promise<string>
  /**
   * Resolve recipient email/name for commerce events where only `accountId` is supplied
   * (e.g. `onPaymentConfirmed`, `onSubscriptionChanged`).
   */
  resolveRecipient?: (
    accountId: string,
    ctx: { db?: unknown; env?: unknown },
  ) => Promise<LifecycleEmailRecipient | null> | LifecycleEmailRecipient | null
  /** Whether `hooks.onAccountCreated` sends a `'welcome'` email (default: `true`). */
  sendWelcomeOnAccountCreated?: boolean
  /** Usage ratio threshold (0..1) that triggers `'credits_low_80pct'` (default: `0.8`). */
  lowCreditsThresholdRatio?: number
  /** Default CTA paths per template kind (merged over built-in sensible defaults). */
  ctaPaths?: Partial<Record<LifecycleEmailKind, string>>
  /** Optional KV store for persistent deduplication of threshold/event emails. */
  dedupStore?: KeyValueStore
  /** TTL in seconds for KV dedup markers (default: `604800` = 7 days). */
  dedupTtlSec?: number
  /** First-party attribution callback fired after every send attempt. */
  onAttributionEvent?: (event: LifecycleEmailAttributionEvent) => void | Promise<void>
  now?: () => Date
}

export interface CheckCreditsThresholdEmailInput {
  accountId: string
  email: string
  recipientName?: string
  remainingCredits: number
  totalCredits: number
  /** Billing cycle or period identifier used to deduplicate alerts (e.g. `'2026-12'`). */
  cycleKey?: string
  ctaUrl?: string
  unsubscribeUrl?: string
}

export interface SendWiredTemplateInput {
  kind: LifecycleEmailKind
  to: string
  accountId?: string
  recipientName?: string
  ctaUrl?: string
  ctaLabel?: string
  customNote?: string
  campaign?: string
  unsubscribeUrl?: string
  data?: LifecycleEmailTemplateData
  idempotencyKey?: string
  dedupKey?: string
}

export interface CommerceAndCreditsEmailBridge {
  /** Drop-in `CommerceHooks` composable with `composeCommerceHooks(...)`. */
  hooks: CommerceHooks
  /** Evaluates remaining vs total credits and triggers `credits_depleted` or `credits_low_80pct` idempotently. */
  checkCreditsThreshold(
    input: CheckCreditsThresholdEmailInput,
  ): Promise<WiredEmailDispatchResult | null>
  /** Sends any of the 11 lifecycle/transactional templates with `utm_medium=lifecycle_email` and 1P attribution. */
  sendTemplate(input: SendWiredTemplateInput): Promise<WiredEmailDispatchResult>
  notifyAsyncJobCompleted(input: {
    to: string
    accountId?: string
    recipientName?: string
    jobId: string
    jobTitle: string
    resultUrl: string
    jobDurationLabel?: string
    resultSummary?: string
  }): Promise<WiredEmailDispatchResult>
  sendMagicLinkOtp(input: {
    to: string
    accountId?: string
    recipientName?: string
    magicLinkUrl: string
    otpCode?: string
    expiresInMinutes?: number
    requestedFromIp?: string
  }): Promise<WiredEmailDispatchResult>
  sendWeeklyUsageSummary(input: {
    to: string
    accountId?: string
    recipientName?: string
    periodLabel: string
    metrics: readonly WeeklyUsageMetricItem[]
    valueHighlight?: string
    ctaUrl?: string
    unsubscribeUrl?: string
    weekKey?: string
  }): Promise<WiredEmailDispatchResult>
}

const DEFAULT_WIRED_CTA_PATHS: Readonly<Record<LifecycleEmailKind, string>> = {
  welcome: '/',
  activation_nudge: '/',
  export_delivery: '/',
  winback: '/',
  credits_low_80pct: '/billing',
  credits_depleted: '/billing',
  payment_failed_dunning: '/billing',
  payment_receipt: '/billing',
  async_job_completed: '/',
  magic_link_otp: '/',
  weekly_usage_summary: '/',
}

const DUNNING_SUBSCRIPTION_STATUSES = new Set([
  'past_due',
  'payment_failed',
  'unpaid',
  'incomplete_expired',
])

/**
 * Declarative one-line lifecycle email bridge that wires `CommerceHooks` (welcome,
 * payment receipts, failed-payment dunning) and credits threshold checks (`credits_low_80pct`,
 * `credits_depleted`) with automatic `utm_medium=lifecycle_email` tagging and 1P attribution hooks.
 */
export function wireCommerceAndCreditsEmails(
  opts: WireCommerceAndCreditsEmailsOptions,
): CommerceAndCreditsEmailBridge {
  const utmSource = opts.utmSource?.trim() || 'email'
  const utmMedium = opts.utmMedium?.trim() || 'lifecycle_email'
  const lowThreshold =
    typeof opts.lowCreditsThresholdRatio === 'number' &&
    opts.lowCreditsThresholdRatio > 0 &&
    opts.lowCreditsThresholdRatio < 1
      ? opts.lowCreditsThresholdRatio
      : 0.8
  const dedupTtlSec =
    typeof opts.dedupTtlSec === 'number' && opts.dedupTtlSec > 0
      ? Math.floor(opts.dedupTtlSec)
      : 7 * 24 * 3600
  const now = opts.now ?? (() => new Date())
  const memoryDedup = new Set<string>()

  const hasDedup = async (key: string): Promise<boolean> => {
    if (opts.dedupStore) {
      return (await opts.dedupStore.get(`email_bridge:${key}`)) !== null
    }
    return memoryDedup.has(key)
  }

  const markDedup = async (key: string): Promise<void> => {
    if (opts.dedupStore) {
      await opts.dedupStore.put(`email_bridge:${key}`, '1', { ttlSec: dedupTtlSec })
      return
    }
    memoryDedup.add(key)
  }

  const resolveDefaultUnsubUrl = async (
    kind: LifecycleEmailKind,
    email: string,
    accountId?: string,
    explicit?: string,
  ): Promise<string | undefined> => {
    if (explicit && explicit.trim()) return explicit.trim()
    if (opts.buildUnsubscribeUrl) {
      return await opts.buildUnsubscribeUrl({ accountId, email, kind })
    }
    const transactionalKinds: ReadonlySet<LifecycleEmailKind> = new Set([
      'payment_receipt',
      'payment_failed_dunning',
      'async_job_completed',
      'magic_link_otp',
    ])
    if (transactionalKinds.has(kind)) return undefined
    const fallback = new URL('/api/email/unsubscribe', assertHttpUrl(opts.baseUrl, 'baseUrl'))
    return fallback.toString()
  }

  const sendTemplate = async (
    input: SendWiredTemplateInput,
  ): Promise<WiredEmailDispatchResult> => {
    const recipientEmail = normalizeEmail(input.to)
    const campaign = resolveLifecycleCampaign(input.kind, input.campaign)
    const ctaUrl =
      input.ctaUrl ?? opts.ctaPaths?.[input.kind] ?? DEFAULT_WIRED_CTA_PATHS[input.kind]

    if (input.dedupKey && (await hasDedup(input.dedupKey))) {
      const preview = buildLifecycleEmailTemplate({
        kind: input.kind,
        appName: opts.appName,
        baseUrl: opts.baseUrl,
        unsubscribeUrl: await resolveDefaultUnsubUrl(
          input.kind,
          recipientEmail,
          input.accountId,
          input.unsubscribeUrl,
        ),
        recipientName: input.recipientName,
        ctaUrl,
        ctaLabel: input.ctaLabel,
        customNote: input.customNote,
        campaign,
        utmSource,
        utmMedium,
        brand: opts.brand,
        data: input.data,
        postalAddress: opts.postalAddress,
      })
      return {
        sent: false,
        deduplicated: true,
        kind: input.kind,
        recipientEmail,
        campaign: preview.campaign ?? campaign,
        trackedUrl: preview.trackedUrl,
      }
    }

    const unsubscribeUrl = await resolveDefaultUnsubUrl(
      input.kind,
      recipientEmail,
      input.accountId,
      input.unsubscribeUrl,
    )

    const rendered = buildLifecycleEmailTemplate({
      kind: input.kind,
      appName: opts.appName,
      baseUrl: opts.baseUrl,
      unsubscribeUrl,
      recipientName: input.recipientName,
      ctaUrl,
      ctaLabel: input.ctaLabel,
      customNote: input.customNote,
      campaign,
      utmSource,
      utmMedium,
      brand: opts.brand,
      data: input.data,
      postalAddress: opts.postalAddress,
    })

    const sendResult = await opts.sender.send({
      to: recipientEmail,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      unsubscribeUrl,
      idempotencyKey: input.idempotencyKey ?? input.dedupKey,
      tags: {
        kind: input.kind,
        campaign: rendered.campaign ?? campaign,
        utm_medium: utmMedium,
      },
    })

    if (sendResult.ok && input.dedupKey) {
      await markDedup(input.dedupKey)
    }

    if (opts.onAttributionEvent) {
      await opts.onAttributionEvent({
        eventName: sendResult.ok ? 'lifecycle_email_sent' : 'lifecycle_email_failed',
        kind: input.kind,
        ...(input.accountId ? { accountId: input.accountId } : {}),
        recipientEmail,
        campaign: rendered.campaign ?? campaign,
        utmSource,
        utmMedium,
        trackedUrl: rendered.trackedUrl,
        provider: sendResult.provider,
        messageId: sendResult.messageId,
        ok: sendResult.ok,
        ...(sendResult.error ? { error: sendResult.error } : {}),
        occurredAt: now().toISOString(),
      })
    }

    return {
      sent: sendResult.ok,
      kind: input.kind,
      recipientEmail,
      campaign: rendered.campaign ?? campaign,
      trackedUrl: rendered.trackedUrl,
      sendResult,
    }
  }

  const hooks: CommerceHooks = {
    async onAccountCreated(event: CommerceAccountCreatedEvent): Promise<void> {
      if (opts.sendWelcomeOnAccountCreated === false) return
      if (!event.email || !isValidEmail(event.email)) return
      await sendTemplate({
        kind: 'welcome',
        to: event.email,
        accountId: event.accountId,
        recipientName: event.displayName ?? undefined,
        dedupKey: `welcome:${event.accountId}`,
        idempotencyKey: `welcome:${event.accountId}`,
      })
    },

    async onPaymentConfirmed(event: CommercePaymentEvent): Promise<void> {
      if (!opts.resolveRecipient) return
      const recipient = await opts.resolveRecipient(event.accountId, {
        db: event.db,
        env: event.env,
      })
      if (!recipient?.email || !isValidEmail(recipient.email)) return
      await sendTemplate({
        kind: 'payment_receipt',
        to: recipient.email,
        accountId: event.accountId,
        recipientName: recipient.name ?? undefined,
        unsubscribeUrl: recipient.unsubscribeUrl ?? undefined,
        dedupKey: `receipt:${event.transactionId}`,
        idempotencyKey: `receipt:${event.transactionId}`,
        data: {
          planName: event.plan?.label ?? event.planId,
          amountCents: event.amountCents,
          currency: event.currency,
          transactionId: event.transactionId,
          occurredAt: event.occurredAt,
        },
      })
    },

    async onSubscriptionChanged(event: CommerceSubscriptionEvent): Promise<void> {
      if (!opts.resolveRecipient) return
      const statusLower = event.status.trim().toLowerCase()
      const prevLower = (event.previousStatus ?? '').trim().toLowerCase()
      const isFailure =
        DUNNING_SUBSCRIPTION_STATUSES.has(statusLower) ||
        /payment[_.-]?failed|past_due/i.test(event.eventType)
      if (!isFailure) return
      if (prevLower === statusLower && DUNNING_SUBSCRIPTION_STATUSES.has(prevLower)) return

      const recipient = await opts.resolveRecipient(event.accountId, {
        db: event.db,
        env: event.env,
      })
      if (!recipient?.email || !isValidEmail(recipient.email)) return
      await sendTemplate({
        kind: 'payment_failed_dunning',
        to: recipient.email,
        accountId: event.accountId,
        recipientName: recipient.name ?? undefined,
        unsubscribeUrl: recipient.unsubscribeUrl ?? undefined,
        dedupKey: `dunning:${event.eventId}`,
        idempotencyKey: `dunning:${event.eventId}`,
        data: {
          planName: event.plan?.label ?? event.planId,
          occurredAt: event.occurredAt,
        },
      })
    },
  }

  const checkCreditsThreshold = async (
    input: CheckCreditsThresholdEmailInput,
  ): Promise<WiredEmailDispatchResult | null> => {
    const remaining = Math.max(0, Math.floor(input.remainingCredits))
    const total = Math.max(0, Math.floor(input.totalCredits))
    const cycle = input.cycleKey?.trim() || 'default'

    if (remaining <= 0) {
      return sendTemplate({
        kind: 'credits_depleted',
        to: input.email,
        accountId: input.accountId,
        recipientName: input.recipientName,
        ctaUrl: input.ctaUrl,
        unsubscribeUrl: input.unsubscribeUrl,
        dedupKey: `credits_depleted:${input.accountId}:${cycle}`,
        data: {
          creditsRemaining: 0,
          creditsTotal: total,
          usagePercent: 100,
        },
      })
    }

    if (total > 0) {
      const usedRatio = (total - remaining) / total
      if (usedRatio >= lowThreshold) {
        return sendTemplate({
          kind: 'credits_low_80pct',
          to: input.email,
          accountId: input.accountId,
          recipientName: input.recipientName,
          ctaUrl: input.ctaUrl,
          unsubscribeUrl: input.unsubscribeUrl,
          dedupKey: `credits_low_80pct:${input.accountId}:${cycle}`,
          data: {
            creditsRemaining: remaining,
            creditsTotal: total,
            creditsUsed: Math.max(0, total - remaining),
            usagePercent: Math.round(usedRatio * 100),
          },
        })
      }
    }

    return null
  }

  return {
    hooks,
    checkCreditsThreshold,
    sendTemplate,
    notifyAsyncJobCompleted: (input) =>
      sendTemplate({
        kind: 'async_job_completed',
        to: input.to,
        accountId: input.accountId,
        recipientName: input.recipientName,
        ctaUrl: input.resultUrl,
        dedupKey: `job_completed:${input.jobId}`,
        data: {
          jobId: input.jobId,
          jobTitle: input.jobTitle,
          jobDurationLabel: input.jobDurationLabel,
          resultSummary: input.resultSummary,
        },
      }),
    sendMagicLinkOtp: (input) =>
      sendTemplate({
        kind: 'magic_link_otp',
        to: input.to,
        accountId: input.accountId,
        recipientName: input.recipientName,
        ctaUrl: input.magicLinkUrl,
        data: {
          otpCode: input.otpCode,
          expiresInMinutes: input.expiresInMinutes,
          requestedFromIp: input.requestedFromIp,
        },
      }),
    sendWeeklyUsageSummary: (input) =>
      sendTemplate({
        kind: 'weekly_usage_summary',
        to: input.to,
        accountId: input.accountId,
        recipientName: input.recipientName,
        ctaUrl: input.ctaUrl,
        unsubscribeUrl: input.unsubscribeUrl,
        dedupKey: input.weekKey
          ? `weekly_summary:${input.accountId ?? normalizeEmail(input.to)}:${input.weekKey}`
          : undefined,
        data: {
          periodLabel: input.periodLabel,
          metrics: input.metrics,
          valueHighlight: input.valueHighlight,
        },
      }),
  }
}
