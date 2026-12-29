import { base64UrlEncodeBytes, sha256HexAsync } from './_crypto.js'
import { isBlockedPrivateHost } from './ssrf.js'

/**
 * Generalized, brand-agnostic RFC 9421 Ed25519 Web Bot Auth utilities:
 * - RFC 7638 Ed25519 JWK Thumbprint (`computeJwkThumbprint`)
 * - RFC 7517 OKP JWK import & public key directory construction (`importEd25519Jwk`, `buildPublicKeyDirectory`)
 * - Anti-mirroring self-signed directory response (`createKeyDirectoryResponse`, `signWebBotAuthDirectoryResponse`, `verifyWebBotAuthDirectoryResponse`)
 * - Outbound RFC 9421 HTTP Message Signatures (`signWebBotAuthHeaders`, `verifyWebBotAuthHeaders`)
 * - Merchant-supplied crawler auth validation & origin-scoping (`parseMerchantCrawlerAuth`, `buildMerchantCrawlerHeaders`, `resolveOriginScopedCrawlerHeaders`)
 *
 * 100% Web Crypto compatible (Cloudflare Workers + Node 22+).
 */

export const WEB_BOT_AUTH_DIRECTORY_PATH = '/.well-known/http-message-signatures-directory'
export const WEB_BOT_AUTH_DIRECTORY_CONTENT_TYPE =
  'application/http-message-signatures-directory+json; charset=utf-8'

export interface WebBotAuthDirectoryJwk {
  kty: 'OKP'
  crv: 'Ed25519'
  x: string
  kid: string
}

export interface Ed25519PrivateJwk {
  kty: 'OKP'
  crv: 'Ed25519'
  d: string
  x: string
  kid?: string
}

export interface ImportedEd25519Key {
  key: CryptoKey
  kid: string
  publicJwk: WebBotAuthDirectoryJwk
  usage: 'sign' | 'verify'
}

export interface WebBotAuthPublicKeyDirectory {
  keys: WebBotAuthDirectoryJwk[]
}

export interface MerchantCrawlerAuthHeaders {
  signature: string
  signatureInput: string
  signatureAgent?: string
}

export interface SignWebBotAuthHeadersOptions {
  /** Target outbound request URL being signed. */
  url: string
  /** Private Ed25519 JWK (JSON string or JWK object). */
  privateJwk: string | Ed25519PrivateJwk
  /**
   * Explicit HTTPS URL of the bot's key directory
   * (e.g. `https://bot.example.com/.well-known/http-message-signatures-directory`).
   * Takes precedence over `botAuthority`.
   */
  signatureAgentUrl?: string
  /**
   * Bot origin or hostname (e.g. `https://bot.example.com` or `bot.example.com`).
   * Used to derive `https://<botAuthority>/.well-known/http-message-signatures-directory`
   * when `signatureAgentUrl` is omitted.
   */
  botAuthority?: string
  /** Override current Unix epoch seconds (useful for deterministic tests). */
  nowSec?: number
  /** Signature lifetime in seconds (clamped to `[30, 3600]`, default `300`). */
  ttlSec?: number
  /** Optional deterministic nonce (defaults to 24 random bytes base64url). */
  nonce?: string
  /** RFC 9421 signature label (default `'sig1'`). */
  label?: string
  /** RFC 9421 tag parameter (default `'web-bot-auth'`). */
  tag?: string
}

export interface VerifyWebBotAuthHeadersOptions {
  /** Target URL whose `@authority` was signed. */
  url: string
  /** Request headers (`Headers` or plain object, case-insensitive). */
  headers: Headers | Readonly<Record<string, string | undefined>>
  /** Single public JWK, JWK array, or `{ keys: [...] }` directory. */
  publicJwk:
    | WebBotAuthDirectoryJwk
    | WebBotAuthPublicKeyDirectory
    | readonly WebBotAuthDirectoryJwk[]
  /** Optional expected `Signature-Agent` URL (quoted or unquoted). */
  expectedSignatureAgent?: string
  /** Optional expected `tag` parameter (e.g. `'web-bot-auth'`). */
  expectedTag?: string
  /** Current Unix epoch seconds for enforcing `created <= nowSec + clockSkewSec` and `nowSec - clockSkewSec <= expires` (default `Math.floor(Date.now() / 1000)`). */
  nowSec?: number
  /** Allowed clock skew in seconds when `nowSec` is checked (default `60`). */
  clockSkewSec?: number
}

export interface SignWebBotAuthDirectoryResponseOptions {
  /** Incoming request URL for `GET /.well-known/http-message-signatures-directory`. */
  requestUrl: string
  /** Private Ed25519 JWK (JSON string or JWK object). */
  privateJwk: string | Ed25519PrivateJwk
  /** Override current Unix epoch seconds. */
  nowSec?: number
  /** Signature lifetime in seconds (clamped to `[60, 86400]`, default `3600`). */
  ttlSec?: number
  /** Optional deterministic nonce. */
  nonce?: string
  /** RFC 9421 signature label (default `'sig1'`). */
  label?: string
}

export interface VerifyWebBotAuthDirectoryResponseOptions {
  /** Request URL whose `@authority` was self-signed. */
  requestUrl: string
  /** Response headers (`Headers` or plain object, case-insensitive). */
  headers: Headers | Readonly<Record<string, string | undefined>>
  /** Single public JWK, JWK array, or `{ keys: [...] }` directory. */
  publicJwk:
    | WebBotAuthDirectoryJwk
    | WebBotAuthPublicKeyDirectory
    | readonly WebBotAuthDirectoryJwk[]
  /** Current Unix epoch seconds for validating `created` / `expires` window (default `Math.floor(Date.now() / 1000)`). */
  nowSec?: number
  /** Allowed clock skew in seconds (default `60`). */
  clockSkewSec?: number
}

export type Ed25519JwkInput =
  | string
  | Ed25519PrivateJwk
  | WebBotAuthDirectoryJwk
  | Readonly<Record<string, unknown>>

export interface CreateKeyDirectoryResponseOptions {
  /** Incoming request URL (required unless `request` is supplied). */
  requestUrl?: string
  /** Incoming `Request` object (alternative to `requestUrl`). */
  request?: Request
  /** Primary private Ed25519 JWK used for publishing and anti-mirroring self-signing. */
  privateJwk?: string | Ed25519PrivateJwk | null
  /** Optional extra public/private JWKs (e.g. previous rotated keys) to include in `keys[]` with `d` stripped. */
  additionalJwks?: readonly Ed25519JwkInput[]
  /** HTTP Cache-Control header value (default `'public, max-age=300'`). */
  cacheControl?: string
  /** Self-signature TTL in seconds (default `3600`). */
  ttlSec?: number
  /** Override current Unix epoch seconds. */
  nowSec?: number
  /** Optional deterministic nonce for self-signature. */
  nonce?: string
  /** Whether to attach anti-mirroring RFC 9421 self-signature headers (default `true`). */
  selfSign?: boolean
}

export interface ResolveOriginScopedCrawlerHeadersOptions {
  /** Outbound request URL about to be fetched. */
  targetUrl: string
  /** Origin that the merchant crawler auth headers are strictly scoped to. */
  allowedOrigin: string
  /** Optional merchant-supplied crawler auth headers. */
  merchantAuth?: MerchantCrawlerAuthHeaders | null
  /** Optional bot-signed headers used when `targetUrl` is off-origin or `merchantAuth` is absent. */
  fallbackBotHeaders?: Readonly<Record<string, string>> | null
}

const MAX_AUTH_HEADER_LEN = 2048
const CONTROL_CHAR_RE = /[\r\n\0\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/
const BASE64URL_RE = /^[A-Za-z0-9_-]{16,128}$/
const RFC9421_LABEL_RE = /^[A-Za-z0-9_.*-]+$/
const RFC9421_SIG_RE = /^[A-Za-z0-9_.*-]+=:[^:\s]+:(?:\s*,\s*[A-Za-z0-9_.*-]+=:[^:\s]+:)*$/
const RFC9421_PARAM_SRC =
  ';[A-Za-z0-9_.*-]+(?:=(?:"(?:[^"\\\\]|\\\\.)*"|[A-Za-z0-9_.*:+-]+|\\?[01]))?'
const RFC9421_ITEM_SRC = `"[^"\\\\]*"(?:${RFC9421_PARAM_SRC})*`
const RFC9421_SIG_INPUT_MEMBER_SRC = `[A-Za-z0-9_.*-]+\\s*=\\s*\\(\\s*(?:${RFC9421_ITEM_SRC}(?:\\s+${RFC9421_ITEM_SRC})*)?\\s*\\)(?:${RFC9421_PARAM_SRC})*`
const RFC9421_SIG_INPUT_RE = new RegExp(
  `^${RFC9421_SIG_INPUT_MEMBER_SRC}(?:\\s*,\\s*${RFC9421_SIG_INPUT_MEMBER_SRC})*$`,
)
const SAFE_PARAM_VALUE_RE = /^[A-Za-z0-9_.:/-]+$/

const encoder = new TextEncoder()

interface ParsedRawEd25519Jwk {
  kty: 'OKP'
  crv: 'Ed25519'
  x: string
  d?: string
  kid?: string
}

interface CachedSignerEntry {
  fingerprint: string
  imported: ImportedEd25519Key
}

let cachedSigner: CachedSignerEntry | null = null

function randomBase64Url(byteLength = 24): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return base64UrlEncodeBytes(bytes)
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    return null
  }
  try {
    const binary = atob(b64)
    const bytes = new Uint8Array(new ArrayBuffer(binary.length))
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes
  } catch {
    return null
  }
}

function getHeaderCaseInsensitive(
  headers: Headers | Readonly<Record<string, string | undefined>>,
  name: string,
): string | null {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(name)
  }
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string') {
      return v
    }
  }
  return null
}

function sanitizeHeaderValue(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.length > MAX_AUTH_HEADER_LEN) {
    throw new Error(`Invalid crawler_auth: ${fieldName} exceeds ${MAX_AUTH_HEADER_LEN} characters.`)
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`Invalid crawler_auth: ${fieldName} contains disallowed control characters.`)
  }
  return trimmed
}

function formatRfc8941String(value: string, fieldName: string): string {
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid ${fieldName}: contains disallowed control characters.`)
  }
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return `"${escaped}"`
}

function normalizeHttpsUrl(raw: string, fieldName: string): string {
  const trimmed = raw.trim()
  const unquoted =
    trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1).trim()
      : trimmed
  if (CONTROL_CHAR_RE.test(unquoted)) {
    throw new Error(`Invalid ${fieldName}: contains disallowed control characters.`)
  }
  if (unquoted.includes('\\') || unquoted.includes('"')) {
    throw new Error(`Invalid ${fieldName}: contains disallowed RFC 8941 string characters.`)
  }
  let parsed: URL
  try {
    parsed = new URL(unquoted)
  } catch {
    throw new Error(`Invalid ${fieldName}: must be a valid HTTPS URL.`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${fieldName}: must use https://.`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${fieldName}: embedded credentials are not allowed.`)
  }
  if (isBlockedPrivateHost(parsed.hostname)) {
    throw new Error(`Invalid ${fieldName}: private, loopback, or metadata hosts are not allowed.`)
  }
  parsed.hash = ''
  const normalized = parsed.toString()
  if (normalized.includes('\\') || normalized.includes('"')) {
    throw new Error(`Invalid ${fieldName}: contains disallowed RFC 8941 string characters.`)
  }
  return normalized
}

function resolveSignatureAgentUrl(params: {
  signatureAgentUrl?: string
  botAuthority?: string
}): string {
  if (params.signatureAgentUrl && params.signatureAgentUrl.trim().length > 0) {
    return normalizeHttpsUrl(params.signatureAgentUrl, 'signatureAgentUrl')
  }
  const rawAuthority = params.botAuthority?.trim()
  if (!rawAuthority) {
    throw new Error(
      'Web Bot Auth signing requires either `signatureAgentUrl` or `botAuthority`.',
    )
  }
  const candidate = /^https?:\/\//i.test(rawAuthority) ? rawAuthority : `https://${rawAuthority}`
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error('Invalid botAuthority: must be a valid HTTPS origin or hostname.')
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Invalid botAuthority: must use https://.')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid botAuthority: embedded credentials are not allowed.')
  }
  if (isBlockedPrivateHost(parsed.hostname)) {
    throw new Error('Invalid botAuthority: private, loopback, or metadata hosts are not allowed.')
  }
  return normalizeHttpsUrl(`${parsed.origin}${WEB_BOT_AUTH_DIRECTORY_PATH}`, 'botAuthority')
}

function parseRawEd25519Jwk(
  input: Ed25519JwkInput | null | undefined,
): ParsedRawEd25519Jwk | null {
  if (!input) return null
  let parsed: Record<string, unknown>
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) return null
    try {
      const json = JSON.parse(trimmed)
      if (!json || typeof json !== 'object' || Array.isArray(json)) return null
      parsed = json as Record<string, unknown>
    } catch {
      return null
    }
  } else if (typeof input === 'object' && !Array.isArray(input)) {
    parsed = input as Record<string, unknown>
  } else {
    return null
  }

  if (
    parsed.kty !== 'OKP' ||
    parsed.crv !== 'Ed25519' ||
    typeof parsed.x !== 'string' ||
    !BASE64URL_RE.test(parsed.x)
  ) {
    return null
  }

  let d: string | undefined
  if (parsed.d !== undefined) {
    if (typeof parsed.d !== 'string' || !BASE64URL_RE.test(parsed.d)) {
      return null
    }
    d = parsed.d
  }

  const kid =
    typeof parsed.kid === 'string' && BASE64URL_RE.test(parsed.kid.trim())
      ? parsed.kid.trim()
      : undefined

  return {
    kty: 'OKP',
    crv: 'Ed25519',
    x: parsed.x,
    ...(d !== undefined ? { d } : {}),
    ...(kid !== undefined ? { kid } : {}),
  }
}

function extractCandidatePublicKeys(
  publicJwk:
    | WebBotAuthDirectoryJwk
    | WebBotAuthPublicKeyDirectory
    | readonly WebBotAuthDirectoryJwk[],
  keyId?: string,
): WebBotAuthDirectoryJwk[] {
  const all: WebBotAuthDirectoryJwk[] = Array.isArray(publicJwk)
    ? [...publicJwk]
    : 'keys' in publicJwk && Array.isArray(publicJwk.keys)
      ? [...publicJwk.keys]
      : [publicJwk as WebBotAuthDirectoryJwk]

  const valid = all.filter(
    (k): k is WebBotAuthDirectoryJwk =>
      Boolean(k) &&
      k.kty === 'OKP' &&
      k.crv === 'Ed25519' &&
      typeof k.x === 'string' &&
      BASE64URL_RE.test(k.x),
  )

  if (keyId) {
    const matched = valid.filter((k) => k.kid === keyId)
    if (matched.length > 0) return matched
    const hasAnyKid = valid.some((k) => typeof k.kid === 'string' && k.kid.trim().length > 0)
    if (hasAnyKid) return []
  }
  return valid
}

function splitSigParamsAfterInnerList(sigParams: string): string[] | null {
  let inQuotes = false
  let escaped = false
  let closeParenIdx = -1
  if (!sigParams.startsWith('(')) return null
  for (let i = 1; i < sigParams.length; i += 1) {
    const ch = sigParams[i]
    if (inQuotes) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inQuotes = false
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ')') {
      closeParenIdx = i
      break
    }
  }
  if (closeParenIdx < 0) return null

  const tail = sigParams.slice(closeParenIdx + 1)
  if (!tail) return []
  if (!tail.startsWith(';')) return null

  const parts: string[] = []
  let start = 1
  inQuotes = false
  escaped = false
  for (let i = 1; i < tail.length; i += 1) {
    const ch = tail[i]
    if (inQuotes) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inQuotes = false
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ';') {
      parts.push(tail.slice(start, i))
      start = i + 1
    }
  }
  if (inQuotes) return null
  parts.push(tail.slice(start))
  return parts
}

function unquoteRfc8941String(raw: string): string | undefined {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return undefined
  let out = ''
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i]
    if (ch === '\\') {
      if (i + 1 >= raw.length - 1) return undefined
      out += raw[i + 1]
      i += 1
    } else if (ch === '"') {
      return undefined
    } else {
      out += ch
    }
  }
  return out
}

function parseSigParamsMetadata(sigParams: string): {
  invalid: boolean
  keyid?: string
  tag?: string
  alg?: string
  created?: number
  expires?: number
} {
  const parts = splitSigParamsAfterInnerList(sigParams)
  if (!parts) return { invalid: true }

  const seen = new Set<string>()
  const meta: {
    invalid: boolean
    keyid?: string
    tag?: string
    alg?: string
    created?: number
    expires?: number
  } = { invalid: false }

  for (const part of parts) {
    const eqIdx = part.indexOf('=')
    if (eqIdx <= 0) {
      meta.invalid = true
      continue
    }
    const key = part.slice(0, eqIdx)
    const rawVal = part.slice(eqIdx + 1)
    if (seen.has(key)) {
      meta.invalid = true
      continue
    }
    seen.add(key)

    if (key === 'keyid' || key === 'tag' || key === 'alg') {
      const parsed = unquoteRfc8941String(rawVal)
      if (!parsed) {
        meta.invalid = true
      } else {
        meta[key] = parsed
      }
    } else if (key === 'created' || key === 'expires') {
      if (!/^-?\d+$/.test(rawVal)) {
        meta.invalid = true
        meta[key] = Number.NaN
      } else {
        const num = Number(rawVal)
        if (!Number.isSafeInteger(num)) {
          meta.invalid = true
          meta[key] = Number.NaN
        } else {
          meta[key] = num
        }
      }
    }
  }

  return meta
}

function isWithinSignatureWindow(
  meta: { created?: number; expires?: number },
  nowSec: number,
  clockSkewSec: number,
): boolean {
  if (!Number.isFinite(nowSec)) return false
  if (
    meta.created === undefined ||
    meta.expires === undefined ||
    !Number.isSafeInteger(meta.created) ||
    !Number.isSafeInteger(meta.expires)
  ) {
    return false
  }
  if (meta.created < 0 || meta.expires < 0 || meta.created > meta.expires) {
    return false
  }
  const skew = Number.isFinite(clockSkewSec) ? Math.max(0, clockSkewSec) : 60
  if (meta.created > nowSec + skew) {
    return false
  }
  if (nowSec - skew > meta.expires) {
    return false
  }
  return true
}

/**
 * Computes the RFC 7638 JWK Thumbprint (SHA-256 Base64URL) for an Ed25519 OKP key.
 * Accepts either the base64url public coordinate `x` or a JWK object `{ x, kty?, crv? }`.
 */
export async function computeJwkThumbprint(
  jwkOrX: string | { kty?: 'OKP'; crv?: 'Ed25519'; x: string },
): Promise<string> {
  const x = typeof jwkOrX === 'string' ? jwkOrX.trim() : jwkOrX?.x?.trim()
  if (!x || !BASE64URL_RE.test(x)) {
    throw new Error('computeJwkThumbprint requires a valid base64url Ed25519 public key coordinate `x`.')
  }
  const canonical = JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x })
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(canonical))
  return base64UrlEncodeBytes(new Uint8Array(digest))
}

/** Alias for `computeJwkThumbprint`. */
export const computeEd25519JwkThumbprint = computeJwkThumbprint

/**
 * Imports an Ed25519 OKP JWK (JSON string or object) into Web Crypto for signing or verification.
 * Computes the RFC 7638 JWK thumbprint as `kid` when `kid` is absent.
 * Never leaks private key material (`d`) into `publicJwk`.
 */
export async function importEd25519Jwk(
  jwkInput: Ed25519JwkInput,
  usage?: 'sign' | 'verify',
): Promise<ImportedEd25519Key> {
  const parsed = parseRawEd25519Jwk(jwkInput)
  if (!parsed) {
    throw new Error('Invalid Ed25519 JWK: expected OKP Ed25519 JSON with valid base64url coordinates.')
  }
  const resolvedUsage: 'sign' | 'verify' = usage ?? (parsed.d ? 'sign' : 'verify')
  if (resolvedUsage === 'sign' && !parsed.d) {
    throw new Error('Ed25519 signing requires private coordinate `d` in the JWK.')
  }

  const kid = parsed.kid ?? (await computeJwkThumbprint(parsed.x))
  const jwkPayload: JsonWebKey =
    resolvedUsage === 'sign'
      ? { kty: 'OKP', crv: 'Ed25519', d: parsed.d, x: parsed.x }
      : { kty: 'OKP', crv: 'Ed25519', x: parsed.x }

  const key = await crypto.subtle.importKey(
    'jwk',
    jwkPayload,
    { name: 'Ed25519' },
    false,
    [resolvedUsage],
  )

  return {
    key,
    kid,
    usage: resolvedUsage,
    publicJwk: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: parsed.x,
      kid,
    },
  }
}

async function loadCachedSigner(
  privateJwk: string | Ed25519PrivateJwk | null | undefined,
): Promise<ImportedEd25519Key | null> {
  const parsed = parseRawEd25519Jwk(privateJwk)
  if (!parsed || !parsed.d) return null

  const fingerprint = await sha256HexAsync(
    JSON.stringify({ x: parsed.x, d: parsed.d, kid: parsed.kid ?? '' }),
  )
  if (cachedSigner && cachedSigner.fingerprint === fingerprint) {
    return cachedSigner.imported
  }

  const imported = await importEd25519Jwk(parsed as unknown as Ed25519JwkInput, 'sign')
  cachedSigner = { fingerprint, imported }
  return imported
}

/**
 * Builds an RFC 7517 OKP JWKS public key directory (`{ keys: [...] }`) from one or more
 * Ed25519 JWKs (private or public). Strictly strips private key field `d`.
 * Returns `null` when no valid Ed25519 keys are provided.
 */
export async function buildPublicKeyDirectory(
  jwkInput: Ed25519JwkInput | readonly Ed25519JwkInput[] | null | undefined,
): Promise<WebBotAuthPublicKeyDirectory | null> {
  if (!jwkInput) return null
  const inputs = Array.isArray(jwkInput) ? jwkInput : [jwkInput]
  const keys: WebBotAuthDirectoryJwk[] = []
  const seenKids = new Set<string>()

  for (const item of inputs) {
    const parsed = parseRawEd25519Jwk(item)
    if (!parsed) continue
    const kid = parsed.kid ?? (await computeJwkThumbprint(parsed.x))
    if (seenKids.has(kid)) continue
    seenKids.add(kid)
    keys.push({
      kty: 'OKP',
      crv: 'Ed25519',
      x: parsed.x,
      kid,
    })
  }

  if (keys.length === 0) return null
  return { keys }
}

/**
 * Generates RFC 9421 anti-mirroring self-signature headers (`Signature-Input`, `Signature`)
 * for `GET /.well-known/http-message-signatures-directory` per
 * `draft-meunier-http-message-signatures-directory`.
 */
export async function signWebBotAuthDirectoryResponse(
  params: SignWebBotAuthDirectoryResponseOptions,
): Promise<Record<string, string> | null> {
  const signer = await loadCachedSigner(params.privateJwk)
  if (!signer) return null

  const label = params.label ?? 'sig1'
  if (!RFC9421_LABEL_RE.test(label)) {
    throw new Error('Invalid RFC 9421 signature label.')
  }

  const authority = new URL(params.requestUrl).host.toLowerCase()
  const rawNowSec = params.nowSec ?? Math.floor(Date.now() / 1000)
  if (!Number.isFinite(rawNowSec) || rawNowSec < 0) {
    throw new Error('Invalid nowSec: must be a non-negative finite number.')
  }
  const created = Math.floor(rawNowSec)
  const rawTtlSec = params.ttlSec ?? 3600
  if (!Number.isFinite(rawTtlSec)) {
    throw new Error('Invalid ttlSec: must be a finite number.')
  }
  const ttlSec = Math.max(60, Math.min(86400, Math.floor(rawTtlSec)))
  const expires = created + ttlSec
  const nonce = params.nonce ?? randomBase64Url(24)
  if (!SAFE_PARAM_VALUE_RE.test(nonce)) {
    throw new Error('Invalid nonce: must contain only safe URL/base64url characters.')
  }

  const sigParams =
    `("@authority";req)` +
    `;alg="ed25519";keyid=${formatRfc8941String(signer.kid, 'keyid')};nonce=${formatRfc8941String(nonce, 'nonce')}` +
    `;tag="http-message-signatures-directory";created=${created};expires=${expires}`

  const signatureBase =
    `"@authority";req: ${authority}\n` +
    `"@signature-params": ${sigParams}`

  const rawSig = await crypto.subtle.sign('Ed25519', signer.key, encoder.encode(signatureBase))
  const base64Sig = bytesToBase64(new Uint8Array(rawSig))

  return {
    'Signature-Input': `${label}=${sigParams}`,
    Signature: `${label}=:${base64Sig}:`,
  }
}

/**
 * Verifies the anti-mirroring self-signature headers of a key directory response.
 */
export async function verifyWebBotAuthDirectoryResponse(
  params: VerifyWebBotAuthDirectoryResponseOptions,
): Promise<boolean> {
  const sigInput = getHeaderCaseInsensitive(params.headers, 'signature-input')
  const sigHeader = getHeaderCaseInsensitive(params.headers, 'signature')
  if (!sigInput || !sigHeader) return false

  const inputMatch = /^([A-Za-z0-9_.*-]+)=(.+)$/.exec(sigInput.trim())
  const sigMatch = /^([A-Za-z0-9_.*-]+)=:([^:\s]+):$/.exec(sigHeader.trim())
  if (!inputMatch || !sigMatch || inputMatch[1] !== sigMatch[1]) return false

  const sigParams = inputMatch[2]
  const meta = parseSigParamsMetadata(sigParams)
  if (meta.invalid) return false
  if (meta.tag !== 'http-message-signatures-directory') return false
  if (meta.alg && meta.alg.toLowerCase() !== 'ed25519') return false
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000)
  if (!Number.isFinite(nowSec)) return false
  if (!isWithinSignatureWindow(meta, Math.floor(nowSec), params.clockSkewSec ?? 60)) return false

  const sigBytes = base64ToBytes(sigMatch[2])
  if (!sigBytes) return false

  let authority: string
  try {
    authority = new URL(params.requestUrl).host.toLowerCase()
  } catch {
    return false
  }

  const signatureBase =
    `"@authority";req: ${authority}\n` +
    `"@signature-params": ${sigParams}`
  const baseBytes = encoder.encode(signatureBase)

  const candidates = extractCandidatePublicKeys(params.publicJwk, meta.keyid)
  for (const jwk of candidates) {
    try {
      const publicKey = await crypto.subtle.importKey(
        'jwk',
        { kty: 'OKP', crv: 'Ed25519', x: jwk.x },
        { name: 'Ed25519' },
        false,
        ['verify'],
      )
      const ok = await crypto.subtle.verify('Ed25519', publicKey, sigBytes, baseBytes)
      if (ok) return true
    } catch {
      // Try next candidate key
    }
  }
  return false
}

/**
 * Creates a standards-compliant HTTP `Response` for
 * `GET /.well-known/http-message-signatures-directory` with
 * `application/http-message-signatures-directory+json`, private key `d` stripped,
 * and anti-mirroring RFC 9421 self-signature headers.
 */
export async function createKeyDirectoryResponse(
  options: CreateKeyDirectoryResponseOptions,
): Promise<Response> {
  const inputs: Ed25519JwkInput[] = []
  if (options.privateJwk) {
    inputs.push(options.privateJwk)
  }
  if (options.additionalJwks && options.additionalJwks.length > 0) {
    inputs.push(...options.additionalJwks)
  }

  const directory = await buildPublicKeyDirectory(inputs)
  if (!directory) {
    return new Response(JSON.stringify({ error: 'web_bot_auth_not_configured' }), {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    })
  }

  const requestUrl = options.requestUrl ?? options.request?.url
  let sigHeaders: Record<string, string> | null = null
  if (options.selfSign !== false && options.privateJwk && requestUrl) {
    sigHeaders = await signWebBotAuthDirectoryResponse({
      requestUrl,
      privateJwk: options.privateJwk,
      ttlSec: options.ttlSec,
      nowSec: options.nowSec,
      nonce: options.nonce,
    })
  }

  return new Response(JSON.stringify(directory), {
    status: 200,
    headers: {
      'Content-Type': WEB_BOT_AUTH_DIRECTORY_CONTENT_TYPE,
      'Cache-Control': options.cacheControl ?? 'public, max-age=300',
      ...(sigHeaders ?? {}),
    },
  })
}

/**
 * Generates RFC 9421 Web Bot Auth headers (`Signature-Agent`, `Signature-Input`, `Signature`)
 * using Ed25519 for an outbound crawler or verification request.
 */
export async function signWebBotAuthHeaders(
  params: SignWebBotAuthHeadersOptions,
): Promise<Record<string, string> | null> {
  const signer = await loadCachedSigner(params.privateJwk)
  if (!signer) return null

  const label = params.label ?? 'sig1'
  const tag = params.tag ?? 'web-bot-auth'
  if (!RFC9421_LABEL_RE.test(label)) {
    throw new Error('Invalid RFC 9421 signature label.')
  }
  if (!SAFE_PARAM_VALUE_RE.test(tag)) {
    throw new Error('Invalid RFC 9421 signature tag.')
  }

  const directoryUrl = resolveSignatureAgentUrl(params)
  const signatureAgentHeader = formatRfc8941String(directoryUrl, 'Signature-Agent')
  const authority = new URL(params.url).host.toLowerCase()

  const rawNowSec = params.nowSec ?? Math.floor(Date.now() / 1000)
  if (!Number.isFinite(rawNowSec) || rawNowSec < 0) {
    throw new Error('Invalid nowSec: must be a non-negative finite number.')
  }
  const created = Math.floor(rawNowSec)
  const rawTtlSec = params.ttlSec ?? 300
  if (!Number.isFinite(rawTtlSec)) {
    throw new Error('Invalid ttlSec: must be a finite number.')
  }
  const ttlSec = Math.max(30, Math.min(3600, Math.floor(rawTtlSec)))
  const expires = created + ttlSec
  const nonce = params.nonce ?? randomBase64Url(24)
  if (!SAFE_PARAM_VALUE_RE.test(nonce)) {
    throw new Error('Invalid nonce: must contain only safe URL/base64url characters.')
  }

  const sigParams =
    `("@authority" "signature-agent")` +
    `;created=${created};expires=${expires}` +
    `;keyid=${formatRfc8941String(signer.kid, 'keyid')};alg="ed25519";nonce=${formatRfc8941String(nonce, 'nonce')};tag=${formatRfc8941String(tag, 'tag')}`

  const signatureBase =
    `"@authority": ${authority}\n` +
    `"signature-agent": ${signatureAgentHeader}\n` +
    `"@signature-params": ${sigParams}`

  const rawSig = await crypto.subtle.sign('Ed25519', signer.key, encoder.encode(signatureBase))
  const base64Sig = bytesToBase64(new Uint8Array(rawSig))

  return {
    'Signature-Agent': signatureAgentHeader,
    'Signature-Input': `${label}=${sigParams}`,
    Signature: `${label}=:${base64Sig}:`,
  }
}

/**
 * Verifies RFC 9421 Web Bot Auth headers (`Signature-Agent`, `Signature-Input`, `Signature`)
 * against an Ed25519 public JWK or public key directory.
 */
export async function verifyWebBotAuthHeaders(
  params: VerifyWebBotAuthHeadersOptions,
): Promise<boolean> {
  const sigInput = getHeaderCaseInsensitive(params.headers, 'signature-input')
  const sigHeader = getHeaderCaseInsensitive(params.headers, 'signature')
  const sigAgent = getHeaderCaseInsensitive(params.headers, 'signature-agent')
  if (!sigInput || !sigHeader || !sigAgent) return false

  const inputMatch = /^([A-Za-z0-9_.*-]+)=(.+)$/.exec(sigInput.trim())
  const sigMatch = /^([A-Za-z0-9_.*-]+)=:([^:\s]+):$/.exec(sigHeader.trim())
  if (!inputMatch || !sigMatch || inputMatch[1] !== sigMatch[1]) return false

  const trimmedAgent = sigAgent.trim()
  if (params.expectedSignatureAgent) {
    const expectedQuoted = formatRfc8941String(
      normalizeHttpsUrl(params.expectedSignatureAgent, 'expectedSignatureAgent'),
      'expectedSignatureAgent',
    )
    if (trimmedAgent !== expectedQuoted) return false
  }

  const sigParams = inputMatch[2]
  const meta = parseSigParamsMetadata(sigParams)
  if (meta.invalid) return false
  if (params.expectedTag && meta.tag !== params.expectedTag) return false
  if (meta.alg && meta.alg.toLowerCase() !== 'ed25519') return false
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000)
  if (!Number.isFinite(nowSec)) return false
  if (!isWithinSignatureWindow(meta, Math.floor(nowSec), params.clockSkewSec ?? 60)) return false

  const sigBytes = base64ToBytes(sigMatch[2])
  if (!sigBytes) return false

  let authority: string
  try {
    authority = new URL(params.url).host.toLowerCase()
  } catch {
    return false
  }

  const signatureBase =
    `"@authority": ${authority}\n` +
    `"signature-agent": ${trimmedAgent}\n` +
    `"@signature-params": ${sigParams}`
  const baseBytes = encoder.encode(signatureBase)

  const candidates = extractCandidatePublicKeys(params.publicJwk, meta.keyid)
  for (const jwk of candidates) {
    try {
      const publicKey = await crypto.subtle.importKey(
        'jwk',
        { kty: 'OKP', crv: 'Ed25519', x: jwk.x },
        { name: 'Ed25519' },
        false,
        ['verify'],
      )
      const ok = await crypto.subtle.verify('Ed25519', publicKey, sigBytes, baseBytes)
      if (ok) return true
    } catch {
      // Try next candidate key
    }
  }
  return false
}

/**
 * Parses and validates optional merchant/customer-supplied RFC 9421 crawler
 * authorization headers (`Signature`, `Signature-Input`, optional `Signature-Agent`).
 * Blocks CRLF/control character header injection and enforces HTTPS on `Signature-Agent`.
 */
export function parseMerchantCrawlerAuth(input: unknown): MerchantCrawlerAuthHeaders | null {
  if (input === undefined || input === null) return null
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(
      'Invalid crawler_auth: expected an object containing signature and signature_input headers.',
    )
  }
  const obj = input as Record<string, unknown>
  const rawSignature = obj.signature ?? obj.Signature
  const rawSignatureInput =
    obj.signature_input ?? obj.signatureInput ?? obj['Signature-Input'] ?? obj['signature-input']
  const rawSignatureAgent =
    obj.signature_agent ?? obj.signatureAgent ?? obj['Signature-Agent'] ?? obj['signature-agent']

  const signature = sanitizeHeaderValue(rawSignature, 'signature')
  const signatureInput = sanitizeHeaderValue(rawSignatureInput, 'signature_input')
  const signatureAgentRaw = sanitizeHeaderValue(rawSignatureAgent, 'signature_agent')

  if (!signature && !signatureInput && !signatureAgentRaw) {
    return null
  }
  if (!signature || !signatureInput) {
    throw new Error(
      'Invalid crawler_auth: both signature and signature_input (RFC 9421 headers) are required.',
    )
  }
  if (!RFC9421_SIG_RE.test(signature)) {
    throw new Error(
      'Invalid crawler_auth: signature must be a valid RFC 9421 byte-sequence header.',
    )
  }
  if (!RFC9421_SIG_INPUT_RE.test(signatureInput)) {
    throw new Error(
      'Invalid crawler_auth: signature_input must be a valid RFC 9421 Signature-Input header.',
    )
  }

  const sigLabels = extractRfc9421DictionaryLabels(signature)
  const inputLabels = extractRfc9421DictionaryLabels(signatureInput)
  if (
    sigLabels.length === 0 ||
    sigLabels.length !== inputLabels.length ||
    !sigLabels.every((label) => inputLabels.includes(label))
  ) {
    throw new Error(
      'Invalid crawler_auth: Signature and Signature-Input labels must match.',
    )
  }

  const out: MerchantCrawlerAuthHeaders = {
    signature,
    signatureInput,
  }
  if (signatureAgentRaw) {
    out.signatureAgent = formatRfc8941String(
      normalizeHttpsUrl(signatureAgentRaw, 'crawler_auth.signature_agent'),
      'crawler_auth.signature_agent',
    )
  }
  return out
}

function extractRfc9421DictionaryLabels(header: string): string[] {
  const labels: string[] = []
  let inQuotes = false
  let escaped = false
  let parenDepth = 0
  let memberStart = 0

  const pushMember = (rawMember: string): void => {
    const trimmed = rawMember.trim()
    if (!trimmed) return
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx > 0) {
      labels.push(trimmed.slice(0, eqIdx).trim())
    }
  }

  for (let i = 0; i < header.length; i += 1) {
    const ch = header[i]
    if (inQuotes) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inQuotes = false
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === '(') {
      parenDepth += 1
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
    } else if (ch === ',' && parenDepth === 0) {
      pushMember(header.slice(memberStart, i))
      memberStart = i + 1
    }
  }
  pushMember(header.slice(memberStart))
  return labels
}

/**
 * Converts validated `MerchantCrawlerAuthHeaders` into outbound HTTP headers.
 */
export function buildMerchantCrawlerHeaders(
  auth: MerchantCrawlerAuthHeaders,
): Record<string, string> {
  const headers: Record<string, string> = {
    Signature: auth.signature,
    'Signature-Input': auth.signatureInput,
  }
  if (auth.signatureAgent) {
    headers['Signature-Agent'] = auth.signatureAgent
  }
  return headers
}

/**
 * Origin-scoped helper that attaches merchant-supplied crawler auth headers ONLY
 * when `targetUrl` matches `allowedOrigin` over HTTPS (preventing credential leakage
 * across cross-origin redirects, plaintext HTTP, or opaque `null` origins). Falls back
 * to `fallbackBotHeaders` off-origin or when no merchant auth is supplied.
 */
export function resolveOriginScopedCrawlerHeaders(
  options: ResolveOriginScopedCrawlerHeadersOptions,
): Record<string, string> {
  if (options.merchantAuth) {
    try {
      const targetParsed = new URL(options.targetUrl)
      const allowedParsed = new URL(options.allowedOrigin)
      if (
        targetParsed.protocol === 'https:' &&
        allowedParsed.protocol === 'https:' &&
        targetParsed.origin !== 'null' &&
        targetParsed.origin === allowedParsed.origin
      ) {
        return buildMerchantCrawlerHeaders(options.merchantAuth)
      }
    } catch {
      // Invalid URL -> never attach merchant headers
    }
  }
  return options.fallbackBotHeaders ? { ...options.fallbackBotHeaders } : {}
}
