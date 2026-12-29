import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type SqlDatabaseAdapter,
} from './adapters.js'
import { base64UrlEncodeBytes, timingSafeEqualString } from './_crypto.js'
import { resolveFetchImpl } from './_fetch.js'

/**
 * Zero-dependency email capture, RFC 8058 one-click unsubscribe,
 * transactional/lifecycle email sending (Resend / Webhook / Dry-Run),
 * and idempotent lifecycle drip batch execution.
 *
 * Compatible with Cloudflare Workers (D1 / Web Crypto / Fetch) and Node 20+.
 */

export type EmailSubscriberStatus = 'active' | 'unsubscribed' | 'bounced'

export type EmailProvider = 'resend' | 'webhook' | 'dry_run'

export type LifecycleEmailKind =
  | 'welcome'
  | 'activation_nudge'
  | 'export_delivery'
  | 'winback'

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

export function buildEmailSubscribersSchemaStatements(): readonly string[] {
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
  metadata_json TEXT NOT NULL DEFAULT '{}',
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

      await adapter.run(
        `INSERT INTO email_subscribers (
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
          updated_at = excluded.updated_at`,
        [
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
        ],
      )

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

export interface LifecycleEmailTemplateInput {
  kind: LifecycleEmailKind
  appName: string
  baseUrl: string
  unsubscribeUrl: string
  recipientName?: string
  ctaUrl?: string
  ctaLabel?: string
  customNote?: string
  campaign?: string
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
}

function resolveTemplatePreset(kind: LifecycleEmailKind, appName: string): TemplatePreset {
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
  }
}

function resolveLifecycleCampaign(kind: LifecycleEmailKind, campaign?: string): string {
  return campaign?.trim() || `lifecycle_${kind}`
}

export function buildLifecycleEmailTemplate(
  input: LifecycleEmailTemplateInput,
): LifecycleEmailTemplateOutput {
  const appName = input.appName.trim()
  if (!appName) {
    throw new Error('buildLifecycleEmailTemplate: "appName" is required')
  }

  const parsedBase = assertHttpUrl(input.baseUrl, 'baseUrl')
  const parsedUnsub = assertHttpUrl(input.unsubscribeUrl, 'unsubscribeUrl')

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
  targetUrl.searchParams.set('utm_source', 'email')
  targetUrl.searchParams.set('utm_medium', 'lifecycle')
  targetUrl.searchParams.set('utm_campaign', campaign)

  const trackedUrl = targetUrl.toString()
  const unsubscribeUrl = parsedUnsub.toString()
  const preset = resolveTemplatePreset(input.kind, appName)
  const ctaLabel = input.ctaLabel?.trim() || preset.defaultCtaLabel
  const recipientName = input.recipientName?.trim()
  const greeting = recipientName ? `Hi ${recipientName},` : 'Hi there,'
  const customNote = input.customNote?.trim() || ''

  const safeAppName = escapeHtml(appName)
  const safeHeadline = escapeHtml(preset.headline)
  const safeGreeting = escapeHtml(greeting)
  const safeIntro = escapeHtml(preset.intro)
  const safeBody = escapeHtml(preset.body)
  const safeCtaLabel = escapeHtml(ctaLabel)
  const safeTrackedUrl = escapeHtml(trackedUrl)
  const safeUnsubscribeUrl = escapeHtml(unsubscribeUrl)
  const safeCustomNoteHtml = customNote
    ? `<p style="margin:0 0 16px;padding:12px 14px;background:#f8fafc;border-left:3px solid #0f172a;color:#334155;font-size:14px;line-height:1.6;">${escapeHtml(customNote)}</p>`
    : ''
  const postalAddress = input.postalAddress?.trim() || ''
  const safePostalHtml = postalAddress
    ? `<br /><span style="color:#94a3b8;">${escapeHtml(postalAddress)}</span>`
    : ''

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
        <p style="margin:0 0 8px;font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:#64748b;">${safeAppName}</p>
        <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#0f172a;">${safeHeadline}</h1>
        <p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#334155;">${safeGreeting}</p>
        <p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#334155;">${safeIntro}</p>
        ${safeCustomNoteHtml}
        <p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#334155;">${safeBody}</p>
        <p style="margin:0 0 20px;">
          <a href="${safeTrackedUrl}" style="display:inline-block;padding:12px 20px;background:#0f172a;color:#ffffff;text-decoration:none;border-radius:8px;font-size:15px;font-weight:600;">${safeCtaLabel}</a>
        </p>
        <p style="margin:0;font-size:12px;line-height:1.5;color:#64748b;word-break:break-all;">Or copy this link: <a href="${safeTrackedUrl}" style="color:#334155;">${safeTrackedUrl}</a></p>
      </td>
    </tr>
    <tr>
      <td style="padding:16px 28px 24px;border-top:1px solid #e2e8f0;font-size:12px;line-height:1.5;color:#64748b;">
        You received this email because you subscribed to updates from ${safeAppName}.
        <a href="${safeUnsubscribeUrl}" style="color:#475569;text-decoration:underline;">Unsubscribe</a>${safePostalHtml}
      </td>
    </tr>
  </table>
</body>
</html>`

  const textLines = [
    greeting,
    '',
    preset.intro,
    ...(customNote ? ['', customNote] : []),
    '',
    preset.body,
    '',
    `${ctaLabel}: ${trackedUrl}`,
    '',
    '---',
    `You received this email because you subscribed to updates from ${appName}.`,
    `Unsubscribe: ${unsubscribeUrl}`,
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
    const insertClaim = hasAttemptsColumn
      ? await adapter.run(
          `INSERT OR IGNORE INTO email_sends (
            send_id, subscriber_id, sequence_step, kind, provider,
            provider_message_id, status, error, attempts, sent_at
          ) VALUES (?, ?, ?, ?, ?, NULL, 'sending', NULL, 0, ?)`,
          [candidateSendId, subscriber.id, step, opts.kind, opts.sender.provider, claimStartedAt],
        )
      : await adapter.run(
          `INSERT OR IGNORE INTO email_sends (
            send_id, subscriber_id, sequence_step, kind, provider,
            provider_message_id, status, error, sent_at
          ) VALUES (?, ?, ?, ?, ?, NULL, 'sending', NULL, ?)`,
          [candidateSendId, subscriber.id, step, opts.kind, opts.sender.provider, claimStartedAt],
        )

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
