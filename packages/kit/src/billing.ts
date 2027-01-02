import { AisaasError, TargetEnv } from '@aisaaskit/core'
import type { WebhookDedupBackingStore, WebhookEventStore } from './adapters.js'
export type { WebhookDedupBackingStore, WebhookEventStore }
import { hmacSha256Hex, timingSafeEqualHex, timingSafeEqualString } from './_crypto.js'

export type BillingProvider = 'stripe' | 'paddle' | 'polar' | 'creem'

/**
 * Strict Content-Security-Policy for Paddle Checkout pages: zero unrelated 3rd-party scripts.
 */
export const CHECKOUT_CSP = [
  "default-src 'self'",
  "script-src 'self' https://cdn.paddle.com https://sandbox-cdn.paddle.com https://static.cloudflareinsights.com",
  "frame-src 'self' https://buy.paddle.com https://sandbox-buy.paddle.com https://checkout.paddle.com https://sandbox-checkout.paddle.com",
  "connect-src 'self' https://api.paddle.com https://sandbox-api.paddle.com https://checkout-service.paddle.com https://sandbox-checkout-service.paddle.com https://cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline' https://cdn.paddle.com https://sandbox-cdn.paddle.com",
  "img-src 'self' data: https://*.googleusercontent.com https://cdn.paddle.com https://sandbox-cdn.paddle.com",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ')

/**
 * Strict Content-Security-Policy for Stripe Checkout / Elements pages.
 */
export const STRIPE_CHECKOUT_CSP = [
  "default-src 'self'",
  "script-src 'self' https://js.stripe.com https://static.cloudflareinsights.com",
  "frame-src 'self' https://js.stripe.com https://hooks.stripe.com https://checkout.stripe.com",
  "connect-src 'self' https://api.stripe.com https://checkout.stripe.com https://r.stripe.com https://cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https://*.googleusercontent.com https://*.stripe.com",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ')

const PROVIDER_CSP_SOURCES: Record<
  BillingProvider,
  Record<'script-src' | 'frame-src' | 'connect-src' | 'style-src' | 'img-src', readonly string[]>
> = {
  paddle: {
    'script-src': ['https://cdn.paddle.com', 'https://sandbox-cdn.paddle.com'],
    'frame-src': [
      'https://buy.paddle.com',
      'https://sandbox-buy.paddle.com',
      'https://checkout.paddle.com',
      'https://sandbox-checkout.paddle.com',
    ],
    'connect-src': [
      'https://api.paddle.com',
      'https://sandbox-api.paddle.com',
      'https://checkout-service.paddle.com',
      'https://sandbox-checkout-service.paddle.com',
    ],
    'style-src': ['https://cdn.paddle.com', 'https://sandbox-cdn.paddle.com'],
    'img-src': ['https://cdn.paddle.com', 'https://sandbox-cdn.paddle.com'],
  },
  stripe: {
    'script-src': ['https://js.stripe.com'],
    'frame-src': [
      'https://js.stripe.com',
      'https://hooks.stripe.com',
      'https://checkout.stripe.com',
    ],
    'connect-src': [
      'https://api.stripe.com',
      'https://checkout.stripe.com',
      'https://r.stripe.com',
    ],
    'style-src': [],
    'img-src': ['https://*.stripe.com'],
  },
  polar: {
    'script-src': [],
    'frame-src': ['https://checkout.polar.sh', 'https://sandbox-checkout.polar.sh'],
    'connect-src': ['https://api.polar.sh', 'https://sandbox-api.polar.sh'],
    'style-src': [],
    'img-src': ['https://*.polar.sh'],
  },
  creem: {
    'script-src': [],
    'frame-src': ['https://checkout.creem.io', 'https://test-checkout.creem.io'],
    'connect-src': ['https://api.creem.io', 'https://test-api.creem.io'],
    'style-src': [],
    'img-src': ['https://*.creem.io'],
  },
}

/**
 * Builds a strict merged Content-Security-Policy header for one or both payment providers.
 */
export function createCheckoutCsp(
  providers: ReadonlyArray<BillingProvider> = ['paddle', 'stripe', 'polar', 'creem'],
): string {
  const uniqueProviders = [...new Set(providers)]
  const directives: Record<string, Set<string>> = {
    'default-src': new Set(["'self'"]),
    'script-src': new Set(["'self'", 'https://static.cloudflareinsights.com']),
    'frame-src': new Set(["'self'"]),
    'connect-src': new Set(["'self'", 'https://cloudflareinsights.com']),
    'style-src': new Set(["'self'", "'unsafe-inline'"]),
    'img-src': new Set(["'self'", 'data:', 'https://*.googleusercontent.com']),
    'object-src': new Set(["'none'"]),
    'base-uri': new Set(["'self'"]),
    'frame-ancestors': new Set(["'none'"]),
    'form-action': new Set(["'self'"]),
  }

  for (const provider of uniqueProviders) {
    const map = PROVIDER_CSP_SOURCES[provider]
    if (!map) continue
    for (const [directive, sources] of Object.entries(map)) {
      for (const src of sources) {
        directives[directive].add(src)
      }
    }
  }

  return Object.entries(directives)
    .map(([directive, values]) => `${directive} ${[...values].join(' ')}`)
    .join('; ')
}

export interface PaddleSignatureCheckResult {
  ok: boolean
  timestamp?: number
  reason?: string
}

export async function signPaddleWebhookPayload(
  rawBody: string,
  webhookSecret: string,
  timestampSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const sig = await hmacSha256Hex(webhookSecret, `${timestampSec}:${rawBody}`)
  return `ts=${timestampSec};h1=${sig}`
}

export async function verifyPaddleWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string,
  options: { toleranceSeconds?: number; nowSeconds?: number } = {},
): Promise<PaddleSignatureCheckResult> {
  if (!webhookSecret || webhookSecret.trim().length === 0) {
    return { ok: false, reason: 'missing_webhook_secret' }
  }
  if (!signatureHeader || signatureHeader.trim().length === 0) {
    return { ok: false, reason: 'missing_signature_header' }
  }

  let tsStr: string | undefined
  const h1Signatures: string[] = []
  for (const segment of signatureHeader.split(';')) {
    const trimmed = segment.trim()
    if (!trimmed) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx === -1) continue
    const key = trimmed.slice(0, eqIdx).trim()
    const val = trimmed.slice(eqIdx + 1).trim()
    if (key === 'ts') tsStr = val
    if (key === 'h1') h1Signatures.push(val)
  }

  if (!tsStr || !/^\d+$/.test(tsStr) || h1Signatures.length === 0) {
    return { ok: false, reason: 'malformed_signature_header' }
  }

  const timestamp = Number.parseInt(tsStr, 10)
  const tolerance = options.toleranceSeconds ?? 300
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return { ok: false, timestamp, reason: 'timestamp_outside_tolerance' }
  }

  const expected = await hmacSha256Hex(webhookSecret, `${timestamp}:${rawBody}`)
  const matched = h1Signatures.some(
    (candidate) => /^[0-9a-f]{64}$/i.test(candidate) && timingSafeEqualHex(candidate.toLowerCase(), expected),
  )

  if (!matched) {
    return { ok: false, timestamp, reason: 'signature_mismatch' }
  }
  return { ok: true, timestamp }
}

export interface StripeSignatureCheckResult {
  ok: boolean
  timestamp?: number
  reason?: string
}

export async function signStripeWebhookPayload(
  rawBody: string,
  webhookSecret: string,
  timestampSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const sig = await hmacSha256Hex(webhookSecret, `${timestampSec}.${rawBody}`)
  return `t=${timestampSec},v1=${sig}`
}

export async function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string,
  options: { toleranceSeconds?: number; nowSeconds?: number } = {},
): Promise<StripeSignatureCheckResult> {
  if (!webhookSecret || webhookSecret.trim().length === 0) {
    return { ok: false, reason: 'missing_webhook_secret' }
  }
  if (!signatureHeader || signatureHeader.trim().length === 0) {
    return { ok: false, reason: 'missing_signature_header' }
  }

  let tsStr: string | undefined
  const v1Signatures: string[] = []
  for (const segment of signatureHeader.split(',')) {
    const trimmed = segment.trim()
    if (!trimmed) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx === -1) continue
    const key = trimmed.slice(0, eqIdx).trim()
    const val = trimmed.slice(eqIdx + 1).trim()
    if (key === 't') tsStr = val
    if (key === 'v1') v1Signatures.push(val)
  }

  if (!tsStr || !/^\d+$/.test(tsStr) || v1Signatures.length === 0) {
    return { ok: false, reason: 'malformed_signature_header' }
  }

  const timestamp = Number.parseInt(tsStr, 10)
  const tolerance = options.toleranceSeconds ?? 300
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return { ok: false, timestamp, reason: 'timestamp_outside_tolerance' }
  }

  const expected = await hmacSha256Hex(webhookSecret, `${timestamp}.${rawBody}`)
  const matched = v1Signatures.some(
    (candidate) =>
      /^[0-9a-f]{64}$/i.test(candidate) && timingSafeEqualHex(candidate.toLowerCase(), expected),
  )

  if (!matched) {
    return { ok: false, timestamp, reason: 'signature_mismatch' }
  }
  return { ok: true, timestamp }
}

const standardWebhookEncoder = new TextEncoder()

function bytesToStandardBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary)
}

function decodeStandardWebhookSecretBytes(secret: string): Uint8Array<ArrayBuffer> {
  const trimmed = secret.trim()
  if (trimmed.startsWith('whsec_')) {
    const rawB64 = trimmed.slice('whsec_'.length)
    if (
      rawB64.length >= 4 &&
      rawB64.length % 4 !== 1 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(rawB64)
    ) {
      const padLen = (4 - (rawB64.length % 4)) % 4
      try {
        const binary = atob(rawB64 + '='.repeat(padLen))
        const out = new Uint8Array(new ArrayBuffer(binary.length))
        for (let i = 0; i < binary.length; i++) {
          out[i] = binary.charCodeAt(i)
        }
        return out
      } catch {
        // Fallback to raw UTF-8 bytes
      }
    }
  }
  const encoded = standardWebhookEncoder.encode(trimmed)
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength))
  out.set(encoded)
  return out
}

async function hmacSha256Base64WithKeyBytes(
  keyBytes: Uint8Array<ArrayBuffer>,
  message: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, standardWebhookEncoder.encode(message))
  return bytesToStandardBase64(new Uint8Array(sig))
}

export interface PolarSignatureCheckResult {
  ok: boolean
  timestamp?: number
  webhookId?: string
  reason?: string
}

export interface PolarWebhookSignatureHeaders {
  webhookId: string | null
  webhookTimestamp: string | null
  webhookSignature: string | null
}

/**
 * Sign a Polar.sh webhook payload following the Standard Webhooks specification:
 * HMAC-SHA256 over `${webhookId}.${webhookTimestamp}.${rawBody}` formatted as `v1,<base64>`.
 */
export async function signPolarWebhookPayload(
  rawBody: string,
  webhookSecret: string,
  options: { webhookId?: string; timestampSec?: number } = {},
): Promise<{ webhookId: string; webhookTimestamp: string; webhookSignature: string }> {
  const webhookId = options.webhookId ?? `msg_${crypto.randomUUID().replace(/-/g, '')}`
  const timestampSec = options.timestampSec ?? Math.floor(Date.now() / 1000)
  const webhookTimestamp = String(timestampSec)
  const keyBytes = decodeStandardWebhookSecretBytes(webhookSecret)
  const sig = await hmacSha256Base64WithKeyBytes(
    keyBytes,
    `${webhookId}.${webhookTimestamp}.${rawBody}`,
  )
  return {
    webhookId,
    webhookTimestamp,
    webhookSignature: `v1,${sig}`,
  }
}

/**
 * Verify Polar.sh Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`)
 * with ±300s replay guard and constant-time comparison. Supports both `whsec_<base64>` and raw secrets.
 */
export async function verifyPolarWebhookSignature(
  rawBody: string,
  headers: PolarWebhookSignatureHeaders,
  webhookSecret: string,
  options: { toleranceSeconds?: number; nowSeconds?: number } = {},
): Promise<PolarSignatureCheckResult> {
  if (!webhookSecret || webhookSecret.trim().length === 0) {
    return { ok: false, reason: 'missing_webhook_secret' }
  }
  const webhookId = headers.webhookId?.trim() ?? ''
  const tsStr = headers.webhookTimestamp?.trim() ?? ''
  const sigHeader = headers.webhookSignature?.trim() ?? ''
  if (!webhookId || !tsStr || !sigHeader) {
    return { ok: false, reason: 'missing_signature_headers' }
  }
  if (!/^\d+$/.test(tsStr)) {
    return { ok: false, webhookId, reason: 'malformed_timestamp' }
  }

  const timestamp = Number.parseInt(tsStr, 10)
  const tolerance = options.toleranceSeconds ?? 300
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return { ok: false, timestamp, webhookId, reason: 'timestamp_outside_tolerance' }
  }

  const v1Signatures: string[] = []
  for (const token of sigHeader.split(/\s+/)) {
    const trimmed = token.trim()
    if (!trimmed) continue
    const commaIdx = trimmed.indexOf(',')
    if (commaIdx === -1) continue
    const version = trimmed.slice(0, commaIdx)
    const sig = trimmed.slice(commaIdx + 1)
    if (version === 'v1' && sig.length > 0) {
      v1Signatures.push(sig)
    }
  }
  if (v1Signatures.length === 0) {
    return { ok: false, timestamp, webhookId, reason: 'malformed_signature_header' }
  }

  const keyBytes = decodeStandardWebhookSecretBytes(webhookSecret)
  const expected = await hmacSha256Base64WithKeyBytes(
    keyBytes,
    `${webhookId}.${tsStr}.${rawBody}`,
  )
  const matched = v1Signatures.some((candidate) => timingSafeEqualString(candidate, expected))
  if (!matched) {
    return { ok: false, timestamp, webhookId, reason: 'signature_mismatch' }
  }
  return { ok: true, timestamp, webhookId }
}

export interface CreemSignatureCheckResult {
  ok: boolean
  timestamp?: number
  reason?: string
}

/**
 * Sign a Creem webhook payload (`creem-signature`: HMAC-SHA256 hex digest over raw body).
 */
export async function signCreemWebhookPayload(
  rawBody: string,
  webhookSecret: string,
): Promise<string> {
  return hmacSha256Hex(webhookSecret, rawBody)
}

/**
 * Verify Creem `creem-signature` header (HMAC-SHA256 hex over raw body, constant-time compare),
 * plus optional replay-window validation on payload `created_at` when present.
 */
export async function verifyCreemWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string,
  options: { toleranceSeconds?: number; nowSeconds?: number } = {},
): Promise<CreemSignatureCheckResult> {
  if (!webhookSecret || webhookSecret.trim().length === 0) {
    return { ok: false, reason: 'missing_webhook_secret' }
  }
  const rawSig = signatureHeader?.trim() ?? ''
  if (!rawSig) {
    return { ok: false, reason: 'missing_signature_header' }
  }
  const candidate = rawSig.toLowerCase().startsWith('sha256=') ? rawSig.slice(7).trim() : rawSig
  if (!/^[0-9a-f]{64}$/i.test(candidate)) {
    return { ok: false, reason: 'malformed_signature_header' }
  }
  const expected = await hmacSha256Hex(webhookSecret, rawBody)
  if (!timingSafeEqualHex(candidate.toLowerCase(), expected)) {
    return { ok: false, reason: 'signature_mismatch' }
  }
  if (options.toleranceSeconds !== undefined && options.toleranceSeconds > 0) {
    let createdAtSec: number | null = null
    try {
      const parsed = JSON.parse(rawBody) as { created_at?: unknown; timestamp?: unknown }
      const rawTs = parsed?.created_at ?? parsed?.timestamp
      if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
        createdAtSec = Math.floor(rawTs > 1e12 ? rawTs / 1000 : rawTs)
      } else if (typeof rawTs === 'string' && rawTs.trim()) {
        const trimmed = rawTs.trim()
        if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
          const num = Number(trimmed)
          if (Number.isFinite(num)) {
            createdAtSec = Math.floor(num > 1e12 ? num / 1000 : num)
          }
        } else {
          const ms = Date.parse(trimmed)
          if (Number.isFinite(ms)) createdAtSec = Math.floor(ms / 1000)
        }
      }
    } catch {
      return { ok: false, reason: 'missing_timestamp' }
    }
    if (createdAtSec === null) {
      return { ok: false, reason: 'missing_timestamp' }
    }
    const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000)
    if (Math.abs(nowSeconds - createdAtSec) > options.toleranceSeconds) {
      return { ok: false, timestamp: createdAtSec, reason: 'timestamp_outside_tolerance' }
    }
    return { ok: true, timestamp: createdAtSec }
  }
  return { ok: true }
}

export type CanonicalBillingEventKind =
  | 'checkout.completed'
  | 'invoice.paid'
  | 'subscription.updated'
  | 'subscription.canceled'
  | 'refund.created'
  | 'unknown'

export interface CanonicalBillingEvent extends BillingWebhookEvent {
  provider: BillingProvider
  canonical_type: CanonicalBillingEventKind
  customer_id?: string
  subscription_id?: string
  amount_cents?: number
  currency?: string
  status?: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) {
    return Number(value.trim())
  }
  return undefined
}

function unixSecondsToPeriodKey(sec: number | undefined): string | undefined {
  if (sec === undefined || !Number.isFinite(sec)) return undefined
  const d = new Date(sec * 1000)
  if (Number.isNaN(d.getTime())) return undefined
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

function isoToPeriodKey(iso: string | undefined): string | undefined {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return undefined
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

export function normalizeStripeWebhookEvent(
  projectId: string,
  env: TargetEnv,
  rawPayload: unknown,
): CanonicalBillingEvent {
  const root = asRecord(rawPayload)
  if (!root) {
    throw new AisaasError('VALIDATION_ERROR', 'Stripe webhook payload must be a JSON object')
  }
  const eventId = asNonEmptyString(root.id)
  const eventType = asNonEmptyString(root.type)
  if (!eventId || !eventType) {
    throw new AisaasError('VALIDATION_ERROR', 'Stripe webhook payload missing id or type')
  }

  const dataWrap = asRecord(root.data)
  const obj = asRecord(dataWrap?.object) ?? {}
  const metadata = asRecord(obj.metadata) ?? {}

  const createdSec = asFiniteNumber(root.created)
  const occurredAt =
    createdSec !== undefined
      ? new Date(createdSec * 1000).toISOString()
      : asNonEmptyString(root.occurred_at) ?? new Date().toISOString()

  const objId = asNonEmptyString(obj.id) ?? eventId
  const customerId = asNonEmptyString(obj.customer)
  const subscriptionId =
    asNonEmptyString(obj.subscription) ??
    (eventType.startsWith('customer.subscription.') ? objId : undefined)
  const currency = asNonEmptyString(obj.currency)?.toLowerCase()

  let canonicalType: CanonicalBillingEventKind = 'unknown'
  let entityId = subscriptionId ?? objId
  let orderId: string | undefined
  let amountCents: number | undefined
  let status = asNonEmptyString(obj.status)
  let periodKey = asNonEmptyString(metadata.period_key)
  const benefitKey = asNonEmptyString(metadata.benefit_key)

  if (eventType === 'checkout.session.completed') {
    canonicalType = 'checkout.completed'
    orderId = asNonEmptyString(obj.payment_intent) ?? objId
    entityId = subscriptionId ?? orderId
    amountCents = asFiniteNumber(obj.amount_total)
    status = asNonEmptyString(obj.payment_status) ?? status ?? 'completed'
  } else if (eventType === 'invoice.paid' || eventType === 'invoice.payment_succeeded') {
    canonicalType = 'invoice.paid'
    orderId = objId
    entityId = subscriptionId ?? objId
    amountCents = asFiniteNumber(obj.amount_paid) ?? asFiniteNumber(obj.total)
    periodKey = periodKey ?? unixSecondsToPeriodKey(asFiniteNumber(obj.period_start))
    status = status ?? 'paid'
  } else if (
    eventType === 'customer.subscription.created' ||
    eventType === 'customer.subscription.updated'
  ) {
    canonicalType = 'subscription.updated'
    entityId = objId
  } else if (eventType === 'customer.subscription.deleted') {
    canonicalType = 'subscription.canceled'
    entityId = objId
    status = status ?? 'canceled'
  } else if (
    eventType === 'charge.refunded' ||
    eventType === 'refund.created' ||
    eventType === 'refund.updated'
  ) {
    canonicalType = 'refund.created'
    orderId = asNonEmptyString(obj.payment_intent) ?? asNonEmptyString(obj.charge) ?? objId
    entityId = orderId
    amountCents = asFiniteNumber(obj.amount_refunded) ?? asFiniteNumber(obj.amount)
    status = status ?? 'refunded'
  }

  return {
    project_id: projectId,
    env,
    provider: 'stripe',
    canonical_type: canonicalType,
    event_id: eventId,
    event_type: eventType,
    entity_id: entityId,
    occurred_at: occurredAt,
    ...(orderId ? { order_id: orderId } : {}),
    ...(benefitKey ? { benefit_key: benefitKey } : {}),
    ...(periodKey ? { period_key: periodKey } : {}),
    ...(customerId ? { customer_id: customerId } : {}),
    ...(subscriptionId ? { subscription_id: subscriptionId } : {}),
    ...(amountCents !== undefined ? { amount_cents: amountCents } : {}),
    ...(currency ? { currency } : {}),
    ...(status ? { status } : {}),
    payload: root,
  }
}

export function normalizePaddleWebhookEvent(
  projectId: string,
  env: TargetEnv,
  rawPayload: unknown,
): CanonicalBillingEvent {
  const root = asRecord(rawPayload)
  if (!root) {
    throw new AisaasError('VALIDATION_ERROR', 'Paddle webhook payload must be a JSON object')
  }
  const eventId = asNonEmptyString(root.event_id)
  const eventType = asNonEmptyString(root.event_type)
  if (!eventId || !eventType) {
    throw new AisaasError('VALIDATION_ERROR', 'Paddle webhook payload missing event_id or event_type')
  }

  const data = asRecord(root.data) ?? {}
  const customData = asRecord(data.custom_data) ?? {}
  const details = asRecord(data.details)
  const detailsTotals = asRecord(details?.totals)
  const dataTotals = asRecord(data.totals)
  const billingPeriod = asRecord(data.billing_period)

  const occurredAt = asNonEmptyString(root.occurred_at) ?? new Date().toISOString()
  const dataId = asNonEmptyString(data.id) ?? eventId
  const customerId = asNonEmptyString(data.customer_id)
  const subscriptionId =
    asNonEmptyString(data.subscription_id) ??
    (eventType.startsWith('subscription.') ? dataId : undefined)
  const currency = asNonEmptyString(data.currency_code)?.toLowerCase()
  const benefitKey = asNonEmptyString(customData.benefit_key)
  let periodKey =
    asNonEmptyString(customData.period_key) ??
    isoToPeriodKey(asNonEmptyString(billingPeriod?.starts_at))

  let canonicalType: CanonicalBillingEventKind = 'unknown'
  let entityId = subscriptionId ?? dataId
  let orderId: string | undefined
  let amountCents: number | undefined
  let status = asNonEmptyString(data.status)

  if (eventType === 'transaction.completed') {
    canonicalType =
      data.origin === 'subscription_recurring' ? 'invoice.paid' : 'checkout.completed'
    orderId = dataId
    entityId = subscriptionId ?? dataId
    amountCents = asFiniteNumber(detailsTotals?.total) ?? asFiniteNumber(dataTotals?.total)
  } else if (eventType === 'transaction.paid') {
    canonicalType = 'invoice.paid'
    orderId = dataId
    entityId = subscriptionId ?? dataId
    amountCents = asFiniteNumber(detailsTotals?.total) ?? asFiniteNumber(dataTotals?.total)
    periodKey = periodKey ?? isoToPeriodKey(occurredAt)
  } else if (
    eventType === 'subscription.created' ||
    eventType === 'subscription.activated' ||
    eventType === 'subscription.updated'
  ) {
    canonicalType = 'subscription.updated'
    entityId = dataId
  } else if (eventType === 'subscription.canceled') {
    canonicalType = 'subscription.canceled'
    entityId = dataId
    status = status ?? 'canceled'
  } else if (
    (eventType === 'adjustment.created' || eventType === 'adjustment.updated') &&
    ['refund', 'chargeback', 'credit'].includes(String(data.action ?? '').toLowerCase())
  ) {
    canonicalType = 'refund.created'
    orderId = asNonEmptyString(data.transaction_id) ?? dataId
    entityId = asNonEmptyString(data.transaction_id) ?? subscriptionId ?? dataId
    amountCents = asFiniteNumber(dataTotals?.total)
    status = status ?? 'refunded'
  }

  return {
    project_id: projectId,
    env,
    provider: 'paddle',
    canonical_type: canonicalType,
    event_id: eventId,
    event_type: eventType,
    entity_id: entityId,
    occurred_at: occurredAt,
    ...(orderId ? { order_id: orderId } : {}),
    ...(benefitKey ? { benefit_key: benefitKey } : {}),
    ...(periodKey ? { period_key: periodKey } : {}),
    ...(customerId ? { customer_id: customerId } : {}),
    ...(subscriptionId ? { subscription_id: subscriptionId } : {}),
    ...(amountCents !== undefined ? { amount_cents: amountCents } : {}),
    ...(currency ? { currency } : {}),
    ...(status ? { status } : {}),
    payload: root,
  }
}

export function normalizePolarWebhookEvent(
  projectId: string,
  env: TargetEnv,
  rawPayload: unknown,
  fallbackEventId?: string,
): CanonicalBillingEvent {
  const root = asRecord(rawPayload)
  if (!root) {
    throw new AisaasError('VALIDATION_ERROR', 'Polar webhook payload must be a JSON object')
  }
  const eventType = asNonEmptyString(root.type) ?? asNonEmptyString(root.event_type)
  if (!eventType) {
    throw new AisaasError('VALIDATION_ERROR', 'Polar webhook payload missing type')
  }

  const data = asRecord(root.data) ?? {}
  const metadata = asRecord(data.metadata) ?? {}
  const customerObj = asRecord(data.customer)
  const subscriptionObj = asRecord(data.subscription)

  const occurredAt =
    asNonEmptyString(root.timestamp) ??
    asNonEmptyString(root.occurred_at) ??
    asNonEmptyString(data.created_at) ??
    new Date().toISOString()

  const dataId = asNonEmptyString(data.id)
  const eventId =
    asNonEmptyString(root.id) ??
    asNonEmptyString(root.event_id) ??
    asNonEmptyString(fallbackEventId) ??
    (dataId ? `${eventType}:${dataId}:${occurredAt}` : undefined)
  if (!eventId) {
    throw new AisaasError('VALIDATION_ERROR', 'Polar webhook payload missing id')
  }

  const customerId = asNonEmptyString(data.customer_id) ?? asNonEmptyString(customerObj?.id)
  const subscriptionId =
    asNonEmptyString(data.subscription_id) ??
    asNonEmptyString(subscriptionObj?.id) ??
    (eventType.startsWith('subscription.') ? dataId : undefined)
  const currency = asNonEmptyString(data.currency)?.toLowerCase()
  const benefitKey = asNonEmptyString(metadata.benefit_key)
  let periodKey =
    asNonEmptyString(metadata.period_key) ??
    isoToPeriodKey(
      asNonEmptyString(data.current_period_start) ??
        asNonEmptyString(subscriptionObj?.current_period_start),
    )

  let canonicalType: CanonicalBillingEventKind = 'unknown'
  let entityId = subscriptionId ?? dataId ?? eventId
  let orderId: string | undefined
  let amountCents: number | undefined
  let status = asNonEmptyString(data.status)

  if (eventType === 'order.paid' || eventType === 'order.created') {
    const billingReason = asNonEmptyString(data.billing_reason)?.toLowerCase()
    canonicalType = billingReason === 'subscription_cycle' ? 'invoice.paid' : 'checkout.completed'
    orderId = dataId ?? asNonEmptyString(data.checkout_id) ?? eventId
    entityId = subscriptionId ?? orderId
    amountCents =
      asFiniteNumber(data.total_amount) ??
      asFiniteNumber(data.amount) ??
      asFiniteNumber(data.net_amount)
    periodKey = periodKey ?? isoToPeriodKey(occurredAt)
    status = status ?? 'paid'
  } else if (
    eventType === 'checkout.created' ||
    eventType === 'checkout.updated'
  ) {
    if (status === 'succeeded' || status === 'confirmed') {
      canonicalType = 'checkout.completed'
    }
    orderId = dataId ?? eventId
    entityId = subscriptionId ?? orderId
    amountCents = asFiniteNumber(data.total_amount) ?? asFiniteNumber(data.amount)
  } else if (
    eventType === 'subscription.created' ||
    eventType === 'subscription.active' ||
    eventType === 'subscription.updated' ||
    eventType === 'subscription.uncanceled'
  ) {
    canonicalType = 'subscription.updated'
    entityId = subscriptionId ?? dataId ?? eventId
  } else if (eventType === 'subscription.canceled' || eventType === 'subscription.revoked') {
    canonicalType = 'subscription.canceled'
    entityId = subscriptionId ?? dataId ?? eventId
    status = status ?? 'canceled'
  } else if (
    eventType === 'order.refunded' ||
    eventType === 'refund.created' ||
    eventType === 'refund.updated'
  ) {
    canonicalType = 'refund.created'
    orderId = asNonEmptyString(data.order_id) ?? dataId ?? eventId
    entityId = orderId
    amountCents =
      asFiniteNumber(data.refunded_amount) ??
      asFiniteNumber(data.amount) ??
      asFiniteNumber(data.total_amount)
    status = status ?? 'refunded'
  }

  return {
    project_id: projectId,
    env,
    provider: 'polar',
    canonical_type: canonicalType,
    event_id: eventId,
    event_type: eventType,
    entity_id: entityId,
    occurred_at: occurredAt,
    ...(orderId ? { order_id: orderId } : {}),
    ...(benefitKey ? { benefit_key: benefitKey } : {}),
    ...(periodKey ? { period_key: periodKey } : {}),
    ...(customerId ? { customer_id: customerId } : {}),
    ...(subscriptionId ? { subscription_id: subscriptionId } : {}),
    ...(amountCents !== undefined ? { amount_cents: amountCents } : {}),
    ...(currency ? { currency } : {}),
    ...(status ? { status } : {}),
    payload: root,
  }
}

export function normalizeCreemWebhookEvent(
  projectId: string,
  env: TargetEnv,
  rawPayload: unknown,
): CanonicalBillingEvent {
  const root = asRecord(rawPayload)
  if (!root) {
    throw new AisaasError('VALIDATION_ERROR', 'Creem webhook payload must be a JSON object')
  }
  const eventType =
    asNonEmptyString(root.eventType) ??
    asNonEmptyString(root.type) ??
    asNonEmptyString(root.event_type)
  if (!eventType) {
    throw new AisaasError('VALIDATION_ERROR', 'Creem webhook payload missing eventType')
  }

  const obj = asRecord(root.object) ?? asRecord(root.data) ?? {}
  const orderObj = asRecord(obj.order)
  const subObj = asRecord(obj.subscription)
  const custObj = asRecord(obj.customer)
  const prodObj = asRecord(obj.product)
  const checkoutObj = asRecord(obj.checkout)
  const txnObj = asRecord(obj.transaction)

  const createdRaw = root.created_at ?? root.occurred_at
  const createdNum = asFiniteNumber(createdRaw)
  const occurredAt =
    createdNum !== undefined
      ? new Date(createdNum > 1e12 ? createdNum : createdNum * 1000).toISOString()
      : asNonEmptyString(createdRaw) ?? new Date().toISOString()

  const objId = asNonEmptyString(obj.id) ?? asNonEmptyString(orderObj?.id)
  const eventId =
    asNonEmptyString(root.id) ??
    asNonEmptyString(root.event_id) ??
    (objId ? `${eventType}:${objId}:${occurredAt}` : undefined)
  if (!eventId) {
    throw new AisaasError('VALIDATION_ERROR', 'Creem webhook payload missing id')
  }

  const metadata: Record<string, unknown> = {
    ...(asRecord(subObj?.metadata) ?? {}),
    ...(asRecord(orderObj?.metadata) ?? {}),
    ...(asRecord(checkoutObj?.metadata) ?? {}),
    ...(asRecord(obj.metadata) ?? {}),
  }

  const customerId =
    asNonEmptyString(custObj?.id) ??
    asNonEmptyString(obj.customer) ??
    asNonEmptyString(obj.customer_id)
  const subscriptionId =
    asNonEmptyString(subObj?.id) ??
    asNonEmptyString(obj.subscription) ??
    asNonEmptyString(obj.subscription_id) ??
    (eventType.startsWith('subscription.') ? asNonEmptyString(obj.id) : undefined)
  const currency = (
    asNonEmptyString(obj.refund_currency) ??
    asNonEmptyString(orderObj?.currency) ??
    asNonEmptyString(obj.currency) ??
    asNonEmptyString(prodObj?.currency)
  )?.toLowerCase()
  const benefitKey = asNonEmptyString(metadata.benefit_key)
  let periodKey =
    asNonEmptyString(metadata.period_key) ??
    isoToPeriodKey(
      asNonEmptyString(subObj?.current_period_start_date) ??
        asNonEmptyString(obj.current_period_start_date),
    )

  let canonicalType: CanonicalBillingEventKind = 'unknown'
  let entityId = subscriptionId ?? objId ?? eventId
  let orderId: string | undefined
  let amountCents: number | undefined
  let status = asNonEmptyString(obj.status)

  if (eventType === 'checkout.completed') {
    canonicalType = 'checkout.completed'
    orderId = asNonEmptyString(orderObj?.id) ?? asNonEmptyString(obj.id) ?? eventId
    entityId = subscriptionId ?? orderId
    amountCents =
      asFiniteNumber(orderObj?.amount) ??
      asFiniteNumber(obj.amount) ??
      asFiniteNumber(prodObj?.price)
    status = status ?? 'completed'
  } else if (eventType === 'subscription.paid') {
    canonicalType = 'invoice.paid'
    orderId =
      asNonEmptyString(orderObj?.id) ??
      asNonEmptyString(obj.last_transaction_id) ??
      asNonEmptyString(obj.id) ??
      eventId
    entityId = subscriptionId ?? orderId
    amountCents =
      asFiniteNumber(orderObj?.amount) ??
      asFiniteNumber(obj.amount) ??
      asFiniteNumber(prodObj?.price)
    periodKey = periodKey ?? isoToPeriodKey(occurredAt)
    status = status ?? 'paid'
  } else if (
    eventType === 'subscription.active' ||
    eventType === 'subscription.created' ||
    eventType === 'subscription.updated' ||
    eventType === 'subscription.trialing'
  ) {
    canonicalType = 'subscription.updated'
    entityId = subscriptionId ?? objId ?? eventId
  } else if (eventType === 'subscription.canceled' || eventType === 'subscription.expired') {
    canonicalType = 'subscription.canceled'
    entityId = subscriptionId ?? objId ?? eventId
    status = status ?? 'canceled'
  } else if (eventType === 'refund.created') {
    canonicalType = 'refund.created'
    orderId =
      asNonEmptyString(orderObj?.id) ??
      asNonEmptyString(obj.order_id) ??
      asNonEmptyString(txnObj?.id) ??
      objId ??
      eventId
    entityId = orderId
    amountCents =
      asFiniteNumber(obj.refund_amount) ??
      asFiniteNumber(obj.amount) ??
      asFiniteNumber(orderObj?.amount)
    status = status ?? 'refunded'
  }

  return {
    project_id: projectId,
    env,
    provider: 'creem',
    canonical_type: canonicalType,
    event_id: eventId,
    event_type: eventType,
    entity_id: entityId,
    occurred_at: occurredAt,
    ...(orderId ? { order_id: orderId } : {}),
    ...(benefitKey ? { benefit_key: benefitKey } : {}),
    ...(periodKey ? { period_key: periodKey } : {}),
    ...(customerId ? { customer_id: customerId } : {}),
    ...(subscriptionId ? { subscription_id: subscriptionId } : {}),
    ...(amountCents !== undefined ? { amount_cents: amountCents } : {}),
    ...(currency ? { currency } : {}),
    ...(status ? { status } : {}),
    payload: root,
  }
}

function readWebhookHeader(
  headers:
    | Headers
    | Record<string, string | null | undefined>
    | PolarWebhookSignatureHeaders
    | undefined,
  names: readonly string[],
): string | null {
  if (!headers) return null
  if (headers instanceof Headers) {
    for (const name of names) {
      const val = headers.get(name)
      if (val && val.trim().length > 0) return val
    }
    return null
  }
  const rec = headers as Record<string, unknown>
  for (const name of names) {
    if (typeof rec[name] === 'string' && (rec[name] as string).trim().length > 0) {
      return rec[name] as string
    }
    const lower = name.toLowerCase()
    for (const [k, v] of Object.entries(rec)) {
      if (k.toLowerCase() === lower && typeof v === 'string' && v.trim().length > 0) {
        return v
      }
    }
  }
  return null
}

export interface VerifyAndNormalizeBillingWebhookParams {
  provider: BillingProvider
  projectId: string
  env: TargetEnv
  rawBody: string
  signatureHeader?: string | null
  headers?: Headers | Record<string, string | null | undefined> | PolarWebhookSignatureHeaders
  webhookId?: string | null
  webhookTimestamp?: string | null
  webhookSecret: string
  toleranceSeconds?: number
  nowSeconds?: number
  /**
   * By default, paid events (`checkout.completed` / `invoice.paid`) with an explicit
   * non-positive total (`amount_cents <= 0`, such as Paddle negative Credit Memos)
   * are rejected to prevent fraudulent credit grants. Set `true` only if explicitly intended.
   */
  allowNonPositiveAmount?: boolean
}

export function assertPositivePaidBillingAmount(event: CanonicalBillingEvent): void {
  if (
    (event.canonical_type === 'checkout.completed' || event.canonical_type === 'invoice.paid') &&
    event.amount_cents !== undefined &&
    event.amount_cents <= 0
  ) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Rejected non-positive ${event.provider} payment event (${event.event_type}): amount_cents=${event.amount_cents} must be > 0 (credit memo / zero-value invoice guard)`,
      {
        details: {
          code: 'NON_POSITIVE_PAYMENT_AMOUNT',
          provider: event.provider,
          event_id: event.event_id,
          event_type: event.event_type,
          canonical_type: event.canonical_type,
          amount_cents: event.amount_cents,
        },
      },
    )
  }
}

export async function verifyAndNormalizeBillingWebhook(
  params: VerifyAndNormalizeBillingWebhookParams,
): Promise<CanonicalBillingEvent> {
  let sigResult: { ok: boolean; reason?: string; webhookId?: string }

  if (params.provider === 'stripe') {
    const header =
      params.signatureHeader ?? readWebhookHeader(params.headers, ['stripe-signature'])
    sigResult = await verifyStripeWebhookSignature(params.rawBody, header, params.webhookSecret, {
      toleranceSeconds: params.toleranceSeconds,
      nowSeconds: params.nowSeconds,
    })
  } else if (params.provider === 'polar') {
    const webhookId =
      params.webhookId ?? readWebhookHeader(params.headers, ['webhook-id', 'webhookId'])
    const webhookTimestamp =
      params.webhookTimestamp ??
      readWebhookHeader(params.headers, ['webhook-timestamp', 'webhookTimestamp'])
    const webhookSignature =
      params.signatureHeader ??
      readWebhookHeader(params.headers, ['webhook-signature', 'webhookSignature'])
    sigResult = await verifyPolarWebhookSignature(
      params.rawBody,
      { webhookId, webhookTimestamp, webhookSignature },
      params.webhookSecret,
      { toleranceSeconds: params.toleranceSeconds, nowSeconds: params.nowSeconds },
    )
  } else if (params.provider === 'creem') {
    const header =
      params.signatureHeader ?? readWebhookHeader(params.headers, ['creem-signature'])
    sigResult = await verifyCreemWebhookSignature(params.rawBody, header, params.webhookSecret, {
      toleranceSeconds: params.toleranceSeconds ?? 300,
      nowSeconds: params.nowSeconds,
    })
  } else {
    const header =
      params.signatureHeader ?? readWebhookHeader(params.headers, ['paddle-signature'])
    sigResult = await verifyPaddleWebhookSignature(params.rawBody, header, params.webhookSecret, {
      toleranceSeconds: params.toleranceSeconds,
      nowSeconds: params.nowSeconds,
    })
  }

  if (!sigResult.ok) {
    throw new AisaasError(
      'WEBHOOK_INVALID_SIGNATURE',
      `Invalid ${params.provider} webhook signature: ${sigResult.reason ?? 'unknown'}`,
      { details: { provider: params.provider, reason: sigResult.reason } },
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(params.rawBody)
  } catch {
    throw new AisaasError('VALIDATION_ERROR', `Invalid JSON payload in ${params.provider} webhook`)
  }

  let event: CanonicalBillingEvent
  if (params.provider === 'stripe') {
    event = normalizeStripeWebhookEvent(params.projectId, params.env, parsed)
  } else if (params.provider === 'polar') {
    event = normalizePolarWebhookEvent(params.projectId, params.env, parsed, sigResult.webhookId)
  } else if (params.provider === 'creem') {
    event = normalizeCreemWebhookEvent(params.projectId, params.env, parsed)
  } else {
    event = normalizePaddleWebhookEvent(params.projectId, params.env, parsed)
  }

  if (!params.allowNonPositiveAmount) {
    assertPositivePaidBillingAmount(event)
  }
  return event
}

export interface BillingWebhookEvent {
  project_id: string
  env: TargetEnv
  provider: 'paddle' | string
  event_id: string
  event_type: string
  entity_id: string
  occurred_at: string
  order_id?: string
  benefit_key?: string
  period_key?: string
  payload: Record<string, unknown>
}

export interface BillingWebhookProcessResult {
  status: 'applied' | 'duplicate' | 'stale_ignored' | 'benefit_already_granted'
  applied: boolean
  benefitGranted: boolean
  needsReconcile: boolean
}

export interface BillingWebhookExecutionContext {
  waitUntil(promise: Promise<unknown>): void
}

export type BillingWebhookAfterCommitHook = (
  event: BillingWebhookEvent,
  result: BillingWebhookProcessResult,
) => Promise<void> | void

export interface BillingWebhookProcessorOptions {
  backingStore?: WebhookDedupBackingStore
  onAfterCommit?: BillingWebhookAfterCommitHook
  onAfterCommitError?: (err: unknown, event: BillingWebhookEvent) => void
}

export interface BillingWebhookProcessOptions {
  ctx?: BillingWebhookExecutionContext
  onAfterCommit?: BillingWebhookAfterCommitHook
  onAfterCommitError?: (err: unknown, event: BillingWebhookEvent) => void
}

function isWebhookDedupBackingStore(value: unknown): value is WebhookDedupBackingStore {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as WebhookDedupBackingStore).hasEvent === 'function' &&
    typeof (value as WebhookDedupBackingStore).markEvent === 'function'
  )
}

export class BillingWebhookProcessor {
  private readonly processedEventKeys = new Set<string>()
  private readonly inflightEventKeys = new Set<string>()
  private readonly grantedBenefitKeys = new Set<string>()
  private readonly latestEntityState = new Map<
    string,
    { occurredAtMs: number; eventId: string; eventType: string; state: Record<string, unknown> }
  >()
  private readonly backingStore?: WebhookDedupBackingStore
  private readonly defaultAfterCommit?: BillingWebhookAfterCommitHook
  private readonly defaultAfterCommitError?: (err: unknown, event: BillingWebhookEvent) => void

  constructor(backingStoreOrOptions?: WebhookDedupBackingStore | BillingWebhookProcessorOptions) {
    if (isWebhookDedupBackingStore(backingStoreOrOptions)) {
      this.backingStore = backingStoreOrOptions
    } else if (backingStoreOrOptions) {
      this.backingStore = backingStoreOrOptions.backingStore
      this.defaultAfterCommit = backingStoreOrOptions.onAfterCommit
      this.defaultAfterCommitError = backingStoreOrOptions.onAfterCommitError
    }
  }

  getEntityState(entityId: string): Record<string, unknown> | undefined {
    return this.latestEntityState.get(entityId)?.state
  }

  async getEntityStateAsync(entityId: string): Promise<Record<string, unknown> | undefined> {
    if (this.backingStore) {
      const record = await this.backingStore.getEntityState(entityId)
      return record?.state
    }
    return this.latestEntityState.get(entityId)?.state
  }

  async processEvent(
    event: BillingWebhookEvent,
    onApply: (event: BillingWebhookEvent) => Promise<Record<string, unknown>> | Record<string, unknown>,
    options?: BillingWebhookProcessOptions,
  ): Promise<BillingWebhookProcessResult> {
    const eventDedupKey = `${event.project_id}:${event.env}:${event.provider}:${event.event_id}`
    const hasAtomicClaim =
      this.backingStore !== undefined && typeof this.backingStore.claimEvent === 'function'

    if (hasAtomicClaim) {
      const claimed = await this.backingStore!.claimEvent!(
        eventDedupKey,
        event.provider,
        event.event_type,
      )
      if (!claimed) {
        return {
          status: 'duplicate',
          applied: false,
          benefitGranted: false,
          needsReconcile: false,
        }
      }
    } else if (this.backingStore) {
      const alreadyProcessed = await this.backingStore.hasEvent(eventDedupKey)
      if (alreadyProcessed) {
        return {
          status: 'duplicate',
          applied: false,
          benefitGranted: false,
          needsReconcile: false,
        }
      }
    } else {
      if (
        this.processedEventKeys.has(eventDedupKey) ||
        this.inflightEventKeys.has(eventDedupKey)
      ) {
        return {
          status: 'duplicate',
          applied: false,
          benefitGranted: false,
          needsReconcile: false,
        }
      }
      this.inflightEventKeys.add(eventDedupKey)
    }

    const markEventProcessed = async () => {
      if (hasAtomicClaim) {
        return
      }
      if (this.backingStore) {
        await this.backingStore.markEvent(eventDedupKey)
      } else {
        this.processedEventKeys.add(eventDedupKey)
      }
    }

    let result: BillingWebhookProcessResult
    try {
      const occurredAtMs = Date.parse(event.occurred_at)
      if (Number.isNaN(occurredAtMs)) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Invalid occurred_at timestamp "${event.occurred_at}"`,
        )
      }

      const existing = this.backingStore
        ? await this.backingStore.getEntityState(event.entity_id)
        : this.latestEntityState.get(event.entity_id)
      if (existing) {
        if (occurredAtMs < existing.occurredAtMs) {
          await markEventProcessed()
          return {
            status: 'stale_ignored',
            applied: false,
            benefitGranted: false,
            needsReconcile: false,
          }
        }
        const existingIsTerminalCancel =
          existing.eventType === 'subscription.canceled' ||
          existing.eventType === 'customer.subscription.deleted' ||
          existing.eventType === 'subscription.revoked'
        const incomingIsInitialActivation =
          event.event_type === 'subscription.created' ||
          event.event_type === 'subscription.activated' ||
          event.event_type === 'customer.subscription.created'
        if (
          occurredAtMs === existing.occurredAtMs &&
          event.event_id !== existing.eventId &&
          existingIsTerminalCancel &&
          incomingIsInitialActivation
        ) {
          await markEventProcessed()
          return {
            status: 'stale_ignored',
            applied: false,
            benefitGranted: false,
            needsReconcile: true,
          }
        }
      }

      let benefitDedupKey: string | null = null
      if (event.order_id && event.benefit_key && event.period_key) {
        benefitDedupKey = `${event.project_id}:${event.env}:${event.order_id}:${event.benefit_key}:${event.period_key}`
        const alreadyGranted = this.backingStore
          ? await this.backingStore.hasBenefit(benefitDedupKey)
          : this.grantedBenefitKeys.has(benefitDedupKey)
        if (alreadyGranted) {
          await markEventProcessed()
          return {
            status: 'benefit_already_granted',
            applied: false,
            benefitGranted: false,
            needsReconcile: false,
          }
        }
      }

      // Apply business state; if it throws, atomic claim is rolled back in catch so webhook retries re-run
      const nextState = await onApply(event)
      const stateRecord = {
        occurredAtMs,
        eventId: event.event_id,
        eventType: event.event_type,
        state: nextState,
      }

      if (this.backingStore) {
        await this.backingStore.setEntityState(event.entity_id, stateRecord)
        if (benefitDedupKey) {
          await this.backingStore.markBenefit(benefitDedupKey)
        }
        await markEventProcessed()
      } else {
        this.latestEntityState.set(event.entity_id, stateRecord)
        if (benefitDedupKey) {
          this.grantedBenefitKeys.add(benefitDedupKey)
        }
        this.processedEventKeys.add(eventDedupKey)
      }

      result = {
        status: 'applied',
        applied: true,
        benefitGranted: benefitDedupKey !== null,
        needsReconcile: false,
      }
    } catch (err) {
      if (hasAtomicClaim && typeof this.backingStore!.unclaimEvent === 'function') {
        await this.backingStore!.unclaimEvent(eventDedupKey)
      }
      throw err
    } finally {
      if (!this.backingStore) {
        this.inflightEventKeys.delete(eventDedupKey)
      }
    }

    const hooks: BillingWebhookAfterCommitHook[] = []
    if (this.defaultAfterCommit) hooks.push(this.defaultAfterCommit)
    if (options?.onAfterCommit) hooks.push(options.onAfterCommit)

    if (hooks.length > 0) {
      const errorHandler = options?.onAfterCommitError ?? this.defaultAfterCommitError
      const runAfterCommit = async (): Promise<void> => {
        for (const hook of hooks) {
          try {
            await hook(event, result)
          } catch (err) {
            if (errorHandler) {
              try {
                errorHandler(err, event)
              } catch {
                // never allow error handler to break webhook settlement
              }
            }
          }
        }
      }

      const afterCommitPromise = runAfterCommit()
      if (options?.ctx && typeof options.ctx.waitUntil === 'function') {
        options.ctx.waitUntil(afterCommitPromise)
      } else {
        await afterCommitPromise
      }
    }

    return result
  }
}

export interface PaymentHistoryRecord {
  orderId: string
  paidAt: string
  amountCents: number
  refundedCents: number
  isFirstPayment?: boolean
  status: 'paid' | 'partially_refunded' | 'refunded'
}

export interface RefundWindowQuotaDecision {
  allowedQuota: number
  fullQuota: number
  inRefundWindow: boolean
  historicalRefundAbuseDetected: boolean
  cumulativeRefundRatio: number
  reason: string
}

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000

/**
 * 14-day refund window half-quota anti-abuse guard across ALL historical first payments:
 * - Inspects every historical first payment for the user (not just the latest order).
 * - While within 14 days of a qualifying first payment, caps immediate quota at 50%.
 * - Tracks cumulative partial/full refunds across historical first payments so cancel-refund-rebuy cycles
 *   cannot bypass the half-quota guard or harvest full quota repeatedly.
 */
export function evaluateRefundWindowQuota(params: {
  planFullQuota: number
  now: Date
  payments: PaymentHistoryRecord[]
  refundWindowDays?: number
}): RefundWindowQuotaDecision {
  const windowMs = (params.refundWindowDays ?? 14) * 24 * 60 * 60 * 1000
  const nowMs = params.now.getTime()
  const fullQuota = Math.max(0, Math.floor(params.planFullQuota))

  const firstPayments = params.payments.filter((p) => p.isFirstPayment !== false)
  if (firstPayments.length === 0) {
    return {
      allowedQuota: 0,
      fullQuota,
      inRefundWindow: false,
      historicalRefundAbuseDetected: false,
      cumulativeRefundRatio: 0,
      reason: 'no_paid_order',
    }
  }

  let totalPaidCents = 0
  let totalRefundedCents = 0
  let refundedFirstPaymentCount = 0
  let activeInWindow = false
  let hasActiveUnrefunded = false

  for (const payment of firstPayments) {
    const paidMs = Date.parse(payment.paidAt)
    totalPaidCents += Math.max(0, payment.amountCents)
    totalRefundedCents += Math.max(0, payment.refundedCents)

    const fullyRefunded =
      payment.status === 'refunded' ||
      (payment.amountCents > 0 && payment.refundedCents >= payment.amountCents)
    if (fullyRefunded || payment.refundedCents > 0) {
      refundedFirstPaymentCount++
    }

    if (!fullyRefunded) {
      hasActiveUnrefunded = true
      if (!Number.isNaN(paidMs) && nowMs - paidMs < windowMs) {
        activeInWindow = true
      }
    }
  }

  const cumulativeRefundRatio = totalPaidCents > 0 ? totalRefundedCents / totalPaidCents : 0
  const historicalRefundAbuseDetected = refundedFirstPaymentCount > 0

  if (!hasActiveUnrefunded) {
    return {
      allowedQuota: 0,
      fullQuota,
      inRefundWindow: false,
      historicalRefundAbuseDetected,
      cumulativeRefundRatio,
      reason: 'all_orders_refunded',
    }
  }

  // If user has any historical refunded first payment, keep 50% cap during window AND deduct refunded share
  if (activeInWindow) {
    const halfCap = Math.floor(fullQuota / 2)
    const adjusted =
      cumulativeRefundRatio > 0
        ? Math.max(0, Math.floor(halfCap * (1 - Math.min(1, cumulativeRefundRatio))))
        : halfCap
    return {
      allowedQuota: adjusted,
      fullQuota,
      inRefundWindow: true,
      historicalRefundAbuseDetected,
      cumulativeRefundRatio,
      reason: historicalRefundAbuseDetected
        ? 'refund_window_half_quota_with_historical_refund_penalty'
        : 'refund_window_half_quota',
    }
  }

  // Outside 14-day window: unlock full quota minus proportional partial refund ratio on active order
  const latestActive = firstPayments
    .filter(
      (p) =>
        p.status !== 'refunded' && !(p.amountCents > 0 && p.refundedCents >= p.amountCents),
    )
    .sort((a, b) => Date.parse(b.paidAt) - Date.parse(a.paidAt))[0]

  const activeRefundRatio =
    latestActive && latestActive.amountCents > 0
      ? Math.min(1, latestActive.refundedCents / latestActive.amountCents)
      : 0

  const unlockedQuota = Math.max(0, Math.floor(fullQuota * (1 - activeRefundRatio)))

  return {
    allowedQuota: unlockedQuota,
    fullQuota,
    inRefundWindow: false,
    historicalRefundAbuseDetected,
    cumulativeRefundRatio,
    reason: activeRefundRatio > 0 ? 'partial_refund_prorated' : 'full_quota_unlocked',
  }
}

export interface LockedPreviewItem {
  locked: true
  index: number
  summary?: string
  category?: string
}

export interface MaskedPlanPayload<TItem> {
  plan: string
  masked: boolean
  totalCount: number
  visibleCount: number
  lockedCount: number
  items: TItem[]
  locked_preview: LockedPreviewItem[]
}

export interface PaywallMaskOptions<TItem> {
  freeLimit: number
  entitledPlans?: readonly string[]
  buildLockedPreview?: (item: TItem, index: number) => LockedPreviewItem
}

/**
 * Plan-aware Paywall masker designed to be shared identically between primary Action responses
 * and public `/r/<token>` share pages to prevent share-link paywall bypass.
 */
export function maskForPlan<TItem>(
  items: readonly TItem[],
  plan: string,
  options: PaywallMaskOptions<TItem>,
): MaskedPlanPayload<TItem> {
  const entitled = new Set(
    options.entitledPlans ?? [
      'pro',
      'pro_monthly',
      'pro_annual',
      'lifetime',
      'team',
      'business',
      'enterprise',
    ],
  )
  const normalizedPlan = plan.trim().toLowerCase()
  const isEntitled = entitled.has(normalizedPlan)

  if (isEntitled || items.length <= options.freeLimit) {
    return {
      plan: normalizedPlan,
      masked: false,
      totalCount: items.length,
      visibleCount: items.length,
      lockedCount: 0,
      items: [...items],
      locked_preview: [],
    }
  }

  const visible = items.slice(0, options.freeLimit)
  const hidden = items.slice(options.freeLimit)
  const locked_preview = hidden.map((item, idx) =>
    options.buildLockedPreview
      ? options.buildLockedPreview(item, options.freeLimit + idx)
      : {
          locked: true as const,
          index: options.freeLimit + idx,
          summary: 'Upgrade to unlock full details',
        },
  )

  return {
    plan: normalizedPlan,
    masked: true,
    totalCount: items.length,
    visibleCount: visible.length,
    lockedCount: hidden.length,
    items: visible,
    locked_preview,
  }
}

export function createPaywallMasker<TItem>(options: PaywallMaskOptions<TItem>) {
  return (items: readonly TItem[], plan: string): MaskedPlanPayload<TItem> =>
    maskForPlan(items, plan, options)
}

// ---------------------------------------------------------------------------
// Commercial Loss-Prevention Primitives (aligned with Console 72bb964)
// ---------------------------------------------------------------------------

function normalizePlanCyclePeriodStart(periodStart: string | number | Date): string {
  if (periodStart instanceof Date) {
    if (Number.isNaN(periodStart.getTime())) {
      throw new AisaasError('VALIDATION_ERROR', 'periodStart Date is invalid')
    }
    return periodStart.toISOString()
  }
  if (typeof periodStart === 'number') {
    if (!Number.isFinite(periodStart)) {
      throw new AisaasError('VALIDATION_ERROR', 'periodStart timestamp must be finite')
    }
    const ms = periodStart > 1e12 ? periodStart : periodStart * 1000
    return new Date(ms).toISOString()
  }
  const trimmed = typeof periodStart === 'string' ? periodStart.trim() : ''
  if (!trimmed) {
    throw new AisaasError('VALIDATION_ERROR', 'periodStart must be a non-empty string, number, or Date')
  }
  return trimmed
}

/**
 * Builds the canonical subscription cycle idempotency key (`plan_cycle:${subId}:${periodStart}`)
 * so renewal retries and same-cycle upgrades never double-grant full cycle credits.
 */
export function buildPlanCycleIdempotencyKey(
  subscriptionId: string,
  periodStart: string | number | Date,
): string {
  const subId = typeof subscriptionId === 'string' ? subscriptionId.trim() : ''
  if (!subId) {
    throw new AisaasError('VALIDATION_ERROR', 'subscriptionId must be a non-empty string')
  }
  const normalizedPeriod = normalizePlanCyclePeriodStart(periodStart)
  return `plan_cycle:${subId}:${normalizedPeriod}`
}

export interface PlanUpgradeCreditDeltaInput {
  /** Monthly/cycle credit allowance of the previous plan tier. */
  previousPlanCredits: number
  /** Monthly/cycle credit allowance of the upgraded target plan tier. */
  nextPlanCredits: number
  /** Optional credits already granted in this billing cycle (prevents double top-up on repeated upgrades). */
  alreadyGrantedInCycle?: number
}

export interface PlanUpgradeCreditDeltaResult {
  deltaCredits: number
  shouldGrant: boolean
  previousBaseline: number
  nextPlanCredits: number
}

/**
 * Computes the incremental credit top-up delta for a mid-cycle plan upgrade.
 * Uses `max(previousPlanCredits, alreadyGrantedInCycle)` as baseline so repeated upgrade
 * webhooks or downgrades never over-grant credits within the same billing cycle.
 */
export function computePlanUpgradeCreditDelta(
  input: PlanUpgradeCreditDeltaInput,
): PlanUpgradeCreditDeltaResult {
  const prev =
    typeof input.previousPlanCredits === 'number' && Number.isFinite(input.previousPlanCredits)
      ? Math.max(0, Math.floor(input.previousPlanCredits))
      : 0
  const already =
    typeof input.alreadyGrantedInCycle === 'number' && Number.isFinite(input.alreadyGrantedInCycle)
      ? Math.max(0, Math.floor(input.alreadyGrantedInCycle))
      : 0
  const next =
    typeof input.nextPlanCredits === 'number' && Number.isFinite(input.nextPlanCredits)
      ? Math.max(0, Math.floor(input.nextPlanCredits))
      : 0
  const previousBaseline = Math.max(prev, already)
  const deltaCredits = Math.max(0, next - previousBaseline)
  return {
    deltaCredits,
    shouldGrant: deltaCredits > 0,
    previousBaseline,
    nextPlanCredits: next,
  }
}

export interface SubscriptionEffectivePlanInput {
  plan_id?: string | null
  planId?: string | null
  plan?: string | null
  status?: string | null
  freePlanId?: string
}

export interface EffectivePlanResolution {
  /** Quota-bearing effective plan id (`free` when paused/unpaid/past_due/canceled/revoked). */
  effective_plan_id: string
  /** Underlying subscribed plan id preserved across `paused`/`unpaid`/`past_due` for `resumed` recovery. */
  plan_id: string | null
  status: string
  is_paid_effective: boolean
  downgraded_to_free: boolean
  resumable: boolean
}

const RESUMABLE_DOWNGRADED_STATUSES = new Set(['paused', 'unpaid', 'past_due'])
const ACTIVE_EFFECTIVE_STATUSES = new Set(['active', 'trialing', 'resumed'])

/**
 * Resolves the real-time quota-effective plan for a subscription:
 * - `active` / `trialing` / `resumed` -> effective plan = underlying `plan_id`.
 * - `paused` / `unpaid` / `past_due` -> immediately downgrades effective quota to `free`
 *   while preserving the underlying `plan_id` (`resumable: true`) for instant `resumed` recovery.
 * - `canceled` / `revoked` / `expired` / missing -> `free` (`resumable: false`).
 */
export function resolveEffectivePlan(
  sub: SubscriptionEffectivePlanInput | null | undefined,
): EffectivePlanResolution {
  const freePlanId = sub?.freePlanId?.trim() || 'free'
  const rawPlanId = (sub?.plan_id ?? sub?.planId ?? sub?.plan ?? '')?.trim() || null
  const normalizedPlanLower = rawPlanId?.toLowerCase() ?? ''
  const isUnderlyingPaid = Boolean(rawPlanId && normalizedPlanLower !== freePlanId.toLowerCase())
  const status = (sub?.status ?? '').trim().toLowerCase() || 'none'

  if (ACTIVE_EFFECTIVE_STATUSES.has(status) && isUnderlyingPaid && rawPlanId) {
    return {
      effective_plan_id: rawPlanId,
      plan_id: rawPlanId,
      status,
      is_paid_effective: true,
      downgraded_to_free: false,
      resumable: false,
    }
  }

  if (RESUMABLE_DOWNGRADED_STATUSES.has(status)) {
    return {
      effective_plan_id: freePlanId,
      plan_id: rawPlanId,
      status,
      is_paid_effective: false,
      downgraded_to_free: isUnderlyingPaid,
      resumable: isUnderlyingPaid,
    }
  }

  return {
    effective_plan_id: freePlanId,
    plan_id: rawPlanId,
    status,
    is_paid_effective: false,
    downgraded_to_free: isUnderlyingPaid,
    resumable: false,
  }
}

export interface PaidCreditsLedgerGrantLike {
  grantId: string
  source: string
  initialAmount: number
  remainingAmount: number
  reservedAmount: number
  expiresAtMs: number | null
  revokedAtMs: number | null
}

export interface PaidCreditsLedgerEntryLike {
  grantId: string | null
  entryType: string
  delta: number
}

export interface PaidCreditsLedgerLike {
  getBalance(
    accountId: string,
    nowMs?: number,
  ): Promise<{ activeGrants: PaidCreditsLedgerGrantLike[] }>
  listGrants?(
    accountId: string,
    options?: {
      sources?: readonly string[]
      includeRevoked?: boolean
      includeExpired?: boolean
      nowMs?: number
    },
  ): Promise<PaidCreditsLedgerGrantLike[]>
  listLedger?(
    accountId: string,
    options?: { limit?: number },
  ): Promise<PaidCreditsLedgerEntryLike[]>
}

export interface HasNetPaidCreditsOptions {
  nowMs?: number
  paidSources?: readonly string[]
}

const DEFAULT_PAID_CREDIT_SOURCES = ['subscription', 'topup', 'rollover'] as const

/**
 * Determines whether an account currently holds net positive, unexpired, unrevoked paid credits.
 * Immediately returns `false` after a 100% refund or chargeback clawback (even if free/welcome
 * credits remain in the account), preventing post-refund paid entitlement leakage.
 */
export async function hasNetPaidCredits(
  ledger: PaidCreditsLedgerLike,
  accountId: string,
  options: HasNetPaidCreditsOptions = {},
): Promise<boolean> {
  const cleanAccountId = typeof accountId === 'string' ? accountId.trim() : ''
  if (!cleanAccountId) return false
  const nowMs = Math.floor(options.nowMs ?? Date.now())
  const paidSources = new Set(options.paidSources ?? DEFAULT_PAID_CREDIT_SOURCES)

  const balance = await ledger.getBalance(cleanAccountId, nowMs)
  let activePaidAvailable = 0
  for (const grant of balance.activeGrants) {
    if (!paidSources.has(grant.source)) continue
    if (grant.revokedAtMs !== null) continue
    if (grant.expiresAtMs !== null && grant.expiresAtMs <= nowMs) continue
    activePaidAvailable += Math.max(0, grant.remainingAmount - grant.reservedAmount)
  }
  if (activePaidAvailable <= 0) {
    return false
  }

  // Reconcile net paid credits across all historical paid grants & clawbacks
  if (typeof ledger.listGrants === 'function') {
    const allPaidGrants = await ledger.listGrants(cleanAccountId, {
      sources: [...paidSources],
      includeRevoked: true,
      includeExpired: true,
      nowMs,
    })
    const paidGrantIds = new Set(allPaidGrants.map((g) => g.grantId))
    const unrevokedActivePaid = allPaidGrants.filter(
      (g) =>
        g.revokedAtMs === null &&
        (g.expiresAtMs === null || g.expiresAtMs > nowMs) &&
        Math.max(0, g.remainingAmount - g.reservedAmount) > 0,
    )
    if (unrevokedActivePaid.length === 0) {
      return false
    }

    if (typeof ledger.listLedger === 'function') {
      const entries = await ledger.listLedger(cleanAccountId, { limit: 500 })
      let paidGranted = 0
      let paidClawedBack = 0
      for (const entry of entries) {
        if (entry.entryType === 'grant' && entry.grantId && paidGrantIds.has(entry.grantId)) {
          paidGranted += Math.max(0, entry.delta)
        } else if (
          entry.entryType === 'clawback' ||
          (entry.entryType === 'adjustment' &&
            entry.delta < 0 &&
            (entry.grantId === null || paidGrantIds.has(entry.grantId)))
        ) {
          paidClawedBack += Math.abs(entry.delta)
        }
      }
      if (paidGranted > 0 && paidGranted - paidClawedBack <= 0) {
        return false
      }
    }
  }

  return true
}

export { FOURTEEN_DAYS_MS }
export {
  ENTITLEMENT_PASSES_SQL_SCHEMA,
  buildEntitlementPassSchemaStatements,
  InMemoryEntitlementPassStore,
  SqlEntitlementPassStore,
  InMemoryWelcomeUnlockStore,
  SqlWelcomeUnlockStore,
  grantWelcomeUnlock,
  consumeWelcomeUnlock,
  type EntitlementPass,
  type GrantEntitlementPassInput,
  type EntitlementPassStore,
  type WelcomeUnlockRecord,
  type WelcomeUnlockStore,
  type GrantWelcomeUnlockInput,
  type GrantWelcomeUnlockResult,
  type ConsumeWelcomeUnlockInput,
  type ConsumeWelcomeUnlockResult,
} from './entitlements.js'
export {
  forwardPaymentFactsToDashboard,
  createDashboardPaymentFactForwarder,
  type DashboardPaymentFact,
  type DashboardPaymentFactType,
  type DashboardPaymentFactInterval,
  type DashboardPaymentFactStatus,
  type DashboardPaymentFactForwarderOptions,
  type DashboardPaymentFactForwardResult,
  type DashboardPaymentFactForwarder,
} from './analytics.js'
