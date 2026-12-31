import type {
  DodoHeadersInput,
  DodoSignatureVerifyOptions,
  DodoSignatureVerifyResult,
} from './types.js'

const encoder = new TextEncoder()

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array | null {
  const trimmed = b64.trim()
  if (!trimmed || trimmed.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    return null
  }
  const padLen = (4 - (trimmed.length % 4)) % 4
  try {
    const binary = atob(trimmed + '='.repeat(padLen))
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i)
    }
    return out
  } catch {
    return null
  }
}

/**
 * Pure Web Standards constant-time byte comparison (`timingSafeEqual`) that works identically
 * across Cloudflare Workers, Deno, Bun, browsers, and Node.js without importing `node:crypto`.
 */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  let diff = 0
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!
  }
  return diff === 0
}

function decodeStandardWebhookSecret(secret: string): Uint8Array<ArrayBuffer> {
  const trimmed = secret.trim()
  if (trimmed.startsWith('whsec_')) {
    const decoded = base64ToBytes(trimmed.slice('whsec_'.length))
    if (decoded && decoded.byteLength > 0) {
      const buf = new Uint8Array(new ArrayBuffer(decoded.byteLength))
      buf.set(decoded)
      return buf
    }
  }
  const encoded = encoder.encode(trimmed)
  const buf = new Uint8Array(new ArrayBuffer(encoded.byteLength))
  buf.set(encoded)
  return buf
}

async function computeHmacSha256Bytes(
  secretBytes: Uint8Array<ArrayBuffer>,
  message: string,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    secretBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(message))
  return new Uint8Array(mac)
}

function readHeaderValue(headers: DodoHeadersInput | null | undefined, names: readonly string[]): string {
  if (!headers) return ''
  if (headers instanceof Headers) {
    for (const name of names) {
      const val = headers.get(name)
      if (val && val.trim().length > 0) return val.trim()
    }
    return ''
  }
  const record = headers as Record<string, unknown>
  for (const name of names) {
    const direct = record[name]
    if (typeof direct === 'string' && direct.trim().length > 0) {
      return direct.trim()
    }
    const lower = name.toLowerCase()
    for (const [key, val] of Object.entries(record)) {
      if (key.toLowerCase() === lower && typeof val === 'string' && val.trim().length > 0) {
        return val.trim()
      }
    }
  }
  return ''
}

/**
 * Signs a Dodo Payments webhook payload using the Standard Webhooks specification:
 * HMAC-SHA256 over `${webhookId}.${webhookTimestamp}.${rawBody}` formatted as `v1,<base64>`.
 */
export async function signDodoWebhookPayload(
  rawBody: string,
  secret: string,
  options: { webhookId?: string; timestampSec?: number } = {},
): Promise<{
  webhookId: string
  webhookTimestamp: string
  webhookSignature: string
  headers: Record<string, string>
}> {
  const webhookId = options.webhookId?.trim() || `msg_${crypto.randomUUID().replace(/-/g, '')}`
  const timestampSec = Math.floor(options.timestampSec ?? Date.now() / 1000)
  const webhookTimestamp = String(timestampSec)
  const secretBytes = decodeStandardWebhookSecret(secret)
  const digest = await computeHmacSha256Bytes(
    secretBytes,
    `${webhookId}.${webhookTimestamp}.${rawBody}`,
  )
  const webhookSignature = `v1,${bytesToBase64(digest)}`
  return {
    webhookId,
    webhookTimestamp,
    webhookSignature,
    headers: {
      'webhook-id': webhookId,
      'webhook-timestamp': webhookTimestamp,
      'webhook-signature': webhookSignature,
    },
  }
}

/**
 * Verifies Dodo Payments Standard Webhooks headers (`webhook-id`, `webhook-timestamp`,
 * `webhook-signature`) using WebCrypto HMAC-SHA256, constant-time `timingSafeEqual`,
 * and a `±300s` replay protection window.
 */
export async function verifyDodoWebhookSignature(
  rawBody: string,
  headers: DodoHeadersInput,
  secret: string,
  options: DodoSignatureVerifyOptions = {},
): Promise<DodoSignatureVerifyResult> {
  if (!secret || secret.trim().length === 0) {
    return { ok: false, reason: 'missing_webhook_secret' }
  }

  const webhookId = readHeaderValue(headers, ['webhook-id', 'webhookId'])
  const webhookTimestamp = readHeaderValue(headers, ['webhook-timestamp', 'webhookTimestamp'])
  const webhookSignature = readHeaderValue(headers, ['webhook-signature', 'webhookSignature'])

  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    return { ok: false, reason: 'missing_signature_headers' }
  }

  if (!/^\d+$/.test(webhookTimestamp)) {
    return { ok: false, webhookId, reason: 'malformed_timestamp' }
  }

  const timestamp = Number.parseInt(webhookTimestamp, 10)
  const toleranceSeconds = options.toleranceSeconds ?? 300
  const nowSeconds = Math.floor(options.nowSeconds ?? Date.now() / 1000)
  if (!Number.isFinite(timestamp) || Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return {
      ok: false,
      timestamp,
      webhookId,
      reason: 'timestamp_outside_tolerance',
    }
  }

  const v1Candidates: Uint8Array[] = []
  for (const token of webhookSignature.split(/\s+/)) {
    const trimmed = token.trim()
    if (!trimmed) continue
    const commaIdx = trimmed.indexOf(',')
    if (commaIdx === -1) continue
    const version = trimmed.slice(0, commaIdx)
    const sigPart = trimmed.slice(commaIdx + 1)
    if (version === 'v1' && sigPart.length > 0) {
      const decoded = base64ToBytes(sigPart)
      if (decoded && decoded.byteLength > 0) {
        v1Candidates.push(decoded)
      }
    }
  }

  if (v1Candidates.length === 0) {
    return { ok: false, timestamp, webhookId, reason: 'malformed_signature_header' }
  }

  const secretBytes = decodeStandardWebhookSecret(secret)
  const expectedBytes = await computeHmacSha256Bytes(
    secretBytes,
    `${webhookId}.${webhookTimestamp}.${rawBody}`,
  )

  let matched = false
  for (const candidate of v1Candidates) {
    if (timingSafeEqual(candidate, expectedBytes)) {
      matched = true
    }
  }

  if (!matched) {
    return { ok: false, timestamp, webhookId, reason: 'signature_mismatch' }
  }

  return { ok: true, timestamp, webhookId }
}
