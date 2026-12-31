import { AisaasError } from '@aisaaskit/core'
import {
  base64UrlDecodeToString,
  base64UrlEncodeBytes,
  base64UrlEncodeString,
  hmacSha256Base64Url,
  hmacSha256Hex,
  sha256Bytes,
  sha256HexAsync,
  timingSafeEqualHex,
  timingSafeEqualString,
} from './_crypto.js'

export interface ActorTenant {
  id: string
  kind: 'personal' | 'org'
  role: string
  permissions?: string[]
}

export interface AnonymousActor {
  readonly kind: 'anonymous'
  readonly key: string
  readonly visitorId: string
  readonly ipPrefix: string
  readonly plan: 'free'
  readonly cookieVerified: boolean
}

export interface UserActor {
  readonly kind: 'user'
  readonly key: string
  readonly userId: string
  readonly email?: string
  readonly role: 'user' | 'admin'
  readonly plan: string
  readonly visitorId?: string
  readonly ipPrefix?: string
  readonly tenant?: ActorTenant
}

export type Actor = AnonymousActor | UserActor

export interface SessionUser {
  id: string
  email?: string
  role?: 'user' | 'admin'
  plan?: string
  tenant?: ActorTenant
}

export interface VisitorCookieOptions {
  cookieName?: string
  maxAgeSec?: number
  secure?: boolean
  sameSite?: 'Lax' | 'Strict' | 'None'
  path?: string
}

export interface ExtractClientIpOptions {
  /**
   * Whether to parse `X-Forwarded-For` when `CF-Connecting-IP` is absent.
   * Defaults to `false` (fail-closed against client-forged `X-Forwarded-For` headers).
   */
  trustForwardedHeaders?: boolean
  /**
   * Number of trusted reverse proxies appending to `X-Forwarded-For` (default: `1`).
   * Selects the client IP from the right (`hops[hops.length - trustedProxyCount]`)
   * rather than trusting the client-spoofable leftmost hop.
   */
  trustedProxyCount?: number
}

export interface ResolveActorOptions extends VisitorCookieOptions, ExtractClientIpOptions {
  cookieSecret: string
  sessionUser?: SessionUser | null
  nowSec?: number
  visitorIdGenerator?: () => string
}

const DEFAULT_COOKIE_NAME = 'aisaas_vid'
const DEFAULT_MAX_AGE_SEC = 60 * 60 * 24 * 180 // 180 days

function parseCanonicalIpv4(candidate: string): string | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(candidate)
  if (!m) return null
  const octets = [
    Number.parseInt(m[1]!, 10),
    Number.parseInt(m[2]!, 10),
    Number.parseInt(m[3]!, 10),
    Number.parseInt(m[4]!, 10),
  ]
  if (octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) {
    return null
  }
  return `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}`
}

function isValidIpLiteral(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0] ?? ''
  if (!cleaned) return false
  const v4Mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(cleaned)
  if (v4Mapped) {
    return parseCanonicalIpv4(v4Mapped[1]!) !== null
  }
  if (parseCanonicalIpv4(cleaned) !== null) {
    return true
  }
  if (cleaned.includes(':')) {
    return expandIpv6Groups(cleaned) !== null
  }
  return false
}

/**
 * Normalizes client IPs:
 * - IPv4-mapped IPv6 (`::ffff:1.2.3.4`) -> `1.2.3.4`
 * - IPv4 -> canonical dotted decimal (each octet strictly `0..255`)
 * - IPv6 -> `/64` prefix (`xxxx:xxxx:xxxx:xxxx::/64`) so devices sharing a /64 subnet share quota buckets
 * - Malformed / non-IP strings -> `'0.0.0.0/24'` so forged headers cannot mint unbounded buckets
 */
export function normalizeIpPrefix(rawIp: string): string {
  const trimmed = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0] ?? ''
  if (!trimmed) return '0.0.0.0/24'

  // IPv4-mapped IPv6
  const v4Mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(trimmed)
  if (v4Mapped) {
    return parseCanonicalIpv4(v4Mapped[1]!) ?? '0.0.0.0/24'
  }

  // Plain IPv4 (strictly 0..255 per octet)
  const canonicalV4 = parseCanonicalIpv4(trimmed)
  if (canonicalV4) {
    return canonicalV4
  }

  // IPv6 expansion to 8 16-bit hextets
  if (trimmed.includes(':')) {
    const groups = expandIpv6Groups(trimmed)
    if (groups) {
      const prefix = groups
        .slice(0, 4)
        .map((g) => g.toString(16).padStart(4, '0'))
        .join(':')
      return `${prefix}::/64`
    }
  }

  return '0.0.0.0/24'
}

function expandIpv6Groups(ip: string): number[] | null {
  let working = ip.toLowerCase()
  // Handle trailing embedded IPv4 like 2001:db8::192.0.2.33
  const lastColon = working.lastIndexOf(':')
  const tail = working.slice(lastColon + 1)
  if (tail.includes('.')) {
    const octets = tail.split('.').map((n) => Number.parseInt(n, 10))
    if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) {
      return null
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`
  }

  const halves = working.split('::')
  if (halves.length > 2) return null

  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if (halves.length === 1 && left.length !== 8) return null
  if (halves.length === 2 && missing < 0) return null

  const full =
    halves.length === 2
      ? [...left, ...Array<string>(missing).fill('0'), ...right]
      : left

  if (full.length !== 8) return null
  const parsed: number[] = []
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
    parsed.push(Number.parseInt(part, 16))
  }
  return parsed
}

export async function signVisitorCookieValue(
  visitorId: string,
  secret: string,
  issuedAtSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  if (!visitorId || visitorId.includes('.')) {
    throw new AisaasError('VALIDATION_ERROR', 'visitorId must be non-empty and must not contain "."')
  }
  const payload = `v1.${visitorId}.${issuedAtSec}`
  const sig = await hmacSha256Hex(secret, payload)
  return `${payload}.${sig}`
}

export async function verifyVisitorCookieValue(
  cookieValue: string,
  secret: string,
  options: { maxAgeSec?: number; nowSec?: number } = {},
): Promise<{ valid: boolean; visitorId?: string; issuedAtSec?: number }> {
  const parts = cookieValue.split('.')
  if (parts.length !== 4 || parts[0] !== 'v1') {
    return { valid: false }
  }
  const [, visitorId, iatStr, sigHex] = parts
  if (!visitorId || !/^\d+$/.test(iatStr) || !/^[0-9a-f]{64}$/.test(sigHex)) {
    return { valid: false }
  }
  const issuedAtSec = Number.parseInt(iatStr, 10)
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000)
  const maxAgeSec = options.maxAgeSec ?? DEFAULT_MAX_AGE_SEC
  if (nowSec - issuedAtSec > maxAgeSec || issuedAtSec - nowSec > 300) {
    return { valid: false }
  }

  const expected = await hmacSha256Hex(secret, `v1.${visitorId}.${iatStr}`)
  if (!timingSafeEqualHex(sigHex, expected)) {
    return { valid: false }
  }
  return { valid: true, visitorId, issuedAtSec }
}

export function buildVisitorSetCookieHeader(
  signedValue: string,
  options: VisitorCookieOptions = {},
): string {
  const name = options.cookieName ?? DEFAULT_COOKIE_NAME
  const maxAge = options.maxAgeSec ?? DEFAULT_MAX_AGE_SEC
  const path = options.path ?? '/'
  const sameSite = options.sameSite ?? 'Lax'
  const secure = options.secure ?? true

  const attrs = [
    `${name}=${signedValue}`,
    `Path=${path}`,
    `Max-Age=${maxAge}`,
    'HttpOnly',
    `SameSite=${sameSite}`,
  ]
  if (secure) attrs.push('Secure')
  return attrs.join('; ')
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  if (!cookieHeader) return {}
  const result: Record<string, string> = {}
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    if (key) result[key] = val
  }
  return result
}

export function extractClientIp(
  request: Request,
  options: ExtractClientIpOptions = {},
): string {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim()
  if (cfIp) {
    return isValidIpLiteral(cfIp) ? cfIp : '0.0.0.0'
  }
  if (options.trustForwardedHeaders === true) {
    const xff = request.headers.get('x-forwarded-for')
    if (xff) {
      const hops = xff
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
      if (hops.length > 0) {
        const proxyCount =
          typeof options.trustedProxyCount === 'number' &&
          Number.isFinite(options.trustedProxyCount) &&
          options.trustedProxyCount >= 1
            ? Math.floor(options.trustedProxyCount)
            : 1
        const targetIdx = Math.max(0, hops.length - proxyCount)
        const selectedHop = hops[targetIdx] ?? ''
        if (selectedHop && isValidIpLiteral(selectedHop)) {
          return selectedHop
        }
      }
    }
  }
  return '0.0.0.0'
}

export async function resolveActor(
  request: Request,
  options: ResolveActorOptions,
): Promise<{ actor: Actor; setCookieHeader?: string }> {
  const cookieName = options.cookieName ?? DEFAULT_COOKIE_NAME
  const cookies = parseCookies(request.headers.get('cookie'))
  const rawCookie = cookies[cookieName]
  const ipPrefix = normalizeIpPrefix(
    extractClientIp(request, {
      trustForwardedHeaders: options.trustForwardedHeaders,
      trustedProxyCount: options.trustedProxyCount,
    }),
  )

  let verifiedVisitorId: string | undefined
  if (rawCookie) {
    const check = await verifyVisitorCookieValue(rawCookie, options.cookieSecret, {
      maxAgeSec: options.maxAgeSec,
      nowSec: options.nowSec,
    })
    if (check.valid && check.visitorId) {
      verifiedVisitorId = check.visitorId
    }
  }

  if (options.sessionUser) {
    const actor: UserActor = {
      kind: 'user',
      key: `user:${options.sessionUser.id}`,
      userId: options.sessionUser.id,
      email: options.sessionUser.email,
      role: options.sessionUser.role ?? 'user',
      plan: options.sessionUser.plan ?? 'free',
      ...(verifiedVisitorId ? { visitorId: verifiedVisitorId } : {}),
      ipPrefix,
      ...(options.sessionUser.tenant ? { tenant: options.sessionUser.tenant } : {}),
    }
    return { actor }
  }

  if (verifiedVisitorId) {
    return {
      actor: {
        kind: 'anonymous',
        key: `anon:${verifiedVisitorId}`,
        visitorId: verifiedVisitorId,
        ipPrefix,
        plan: 'free',
        cookieVerified: true,
      },
    }
  }

  const newVisitorId = options.visitorIdGenerator
    ? options.visitorIdGenerator()
    : `v_${crypto.randomUUID().replace(/-/g, '')}`
  const signed = await signVisitorCookieValue(newVisitorId, options.cookieSecret, options.nowSec)
  const setCookieHeader = buildVisitorSetCookieHeader(signed, options)

  return {
    actor: {
      kind: 'anonymous',
      key: `anon:${newVisitorId}`,
      visitorId: newVisitorId,
      ipPrefix,
      plan: 'free',
      cookieVerified: false,
    },
    setCookieHeader,
  }
}

export interface AnonymousClaimRepository {
  /** Transfers records owned by `anon:<visitorId>` to `user:<userId>` and returns count moved */
  transferRecords(fromOwnerKey: string, toOwnerKey: string): Promise<number>
  /** Marks visitorId as claimed by userId; returns false if already claimed */
  markVisitorClaimed(visitorId: string, userId: string): Promise<boolean>
  /** Returns true if user already received initial/welcome credits */
  hasReceivedWelcomeGrant(userId: string): Promise<boolean>
  /** Returns true if visitor already consumed or received free credits */
  hasVisitorUsedCredits(visitorId: string): Promise<boolean>
  /** Grants welcome credits once; should only be invoked when eligible */
  grantWelcomeCredits(userId: string, amount: number): Promise<void>
}

export interface AnonymousClaimResult {
  claimed: boolean
  visitorId: string
  userId: string
  transferredRecords: number
  welcomeCreditsGranted: number
  reason: 'merged' | 'already_claimed' | 'no_duplicate_grant'
}

export async function claimAnonymousToUser(params: {
  cookieValue: string
  cookieSecret: string
  userId: string
  welcomeCredits?: number
  repository: AnonymousClaimRepository
  nowSec?: number
}): Promise<AnonymousClaimResult> {
  const verified = await verifyVisitorCookieValue(params.cookieValue, params.cookieSecret, {
    nowSec: params.nowSec,
  })
  if (!verified.valid || !verified.visitorId) {
    throw new AisaasError(
      'FORBIDDEN',
      'Cannot claim anonymous records without a valid HMAC-signed visitor cookie',
    )
  }

  const visitorId = verified.visitorId
  const newlyClaimed = await params.repository.markVisitorClaimed(visitorId, params.userId)
  if (!newlyClaimed) {
    return {
      claimed: false,
      visitorId,
      userId: params.userId,
      transferredRecords: 0,
      welcomeCreditsGranted: 0,
      reason: 'already_claimed',
    }
  }

  const transferredRecords = await params.repository.transferRecords(
    `anon:${visitorId}`,
    `user:${params.userId}`,
  )

  const welcomeCredits = params.welcomeCredits ?? 0
  let welcomeCreditsGranted = 0
  if (welcomeCredits > 0) {
    const [userAlreadyGranted, visitorUsedCredits] = await Promise.all([
      params.repository.hasReceivedWelcomeGrant(params.userId),
      params.repository.hasVisitorUsedCredits(visitorId),
    ])
    if (!userAlreadyGranted && !visitorUsedCredits) {
      await params.repository.grantWelcomeCredits(params.userId, welcomeCredits)
      welcomeCreditsGranted = welcomeCredits
    }
  }

  return {
    claimed: true,
    visitorId,
    userId: params.userId,
    transferredRecords,
    welcomeCreditsGranted,
    reason: welcomeCredits > 0 && welcomeCreditsGranted === 0 ? 'no_duplicate_grant' : 'merged',
  }
}

export class InMemoryAnonymousClaimRepository implements AnonymousClaimRepository {
  readonly records = new Map<string, string[]>()
  readonly claimedVisitors = new Map<string, string>()
  readonly welcomeGrantedUsers = new Set<string>()
  readonly visitorUsedCredits = new Set<string>()
  readonly userCredits = new Map<string, number>()

  seedRecord(ownerKey: string, recordId: string): void {
    const list = this.records.get(ownerKey) ?? []
    list.push(recordId)
    this.records.set(ownerKey, list)
  }

  markVisitorCreditUsed(visitorId: string): void {
    this.visitorUsedCredits.add(visitorId)
  }

  async transferRecords(fromOwnerKey: string, toOwnerKey: string): Promise<number> {
    const fromList = this.records.get(fromOwnerKey) ?? []
    if (fromList.length === 0) return 0
    const toList = this.records.get(toOwnerKey) ?? []
    toList.push(...fromList)
    this.records.set(toOwnerKey, toList)
    this.records.delete(fromOwnerKey)
    return fromList.length
  }

  async markVisitorClaimed(visitorId: string, userId: string): Promise<boolean> {
    if (this.claimedVisitors.has(visitorId)) return false
    this.claimedVisitors.set(visitorId, userId)
    return true
  }

  async hasReceivedWelcomeGrant(userId: string): Promise<boolean> {
    return this.welcomeGrantedUsers.has(userId)
  }

  async hasVisitorUsedCredits(visitorId: string): Promise<boolean> {
    return this.visitorUsedCredits.has(visitorId)
  }

  async grantWelcomeCredits(userId: string, amount: number): Promise<void> {
    this.welcomeGrantedUsers.add(userId)
    this.userCredits.set(userId, (this.userCredits.get(userId) ?? 0) + amount)
  }
}

// ---------------------------------------------------------------------------
// Universal Auth: Stateless Signed Sessions, OAuth 2.0 PKCE & API Key Bearer
// ---------------------------------------------------------------------------

export interface SignedSessionPayload {
  sub: string
  email?: string
  role?: 'user' | 'admin'
  plan?: string
  tenant?: ActorTenant
  iat?: number
  exp?: number
  [key: string]: unknown
}

export interface SignedSessionTokenOptions {
  ttlSec?: number
  nowSec?: number
}

export interface VerifySessionTokenOptions {
  nowSec?: number
  clockSkewSec?: number
}

export type VerifySessionTokenResult =
  | { valid: true; payload: SignedSessionPayload & { iat: number; exp: number } }
  | { valid: false; reason: string }

export interface SessionCookieOptions {
  cookieName?: string
  maxAgeSec?: number
  secure?: boolean
  sameSite?: 'Lax' | 'Strict' | 'None'
  path?: string
  domain?: string
}

const DEFAULT_SESSION_COOKIE_NAME = 'aisaas_session'
const DEFAULT_SESSION_TTL_SEC = 60 * 60 * 24 * 7 // 7 days

/**
 * Issues a stateless HMAC-SHA256 signed session token (HS256 JWT format) using WebCrypto.
 */
export async function createSignedSessionToken(
  payload: SignedSessionPayload,
  secret: string,
  opts: SignedSessionTokenOptions = {},
): Promise<string> {
  if (!payload.sub || payload.sub.trim().length === 0) {
    throw new AisaasError('VALIDATION_ERROR', 'Signed session payload requires non-empty "sub"')
  }
  if (!secret) {
    throw new AisaasError('VALIDATION_ERROR', 'Signed session secret must be non-empty')
  }
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000)
  const iat = payload.iat ?? nowSec
  const exp = payload.exp ?? iat + (opts.ttlSec ?? DEFAULT_SESSION_TTL_SEC)
  const claims: SignedSessionPayload & { iat: number; exp: number } = {
    ...payload,
    iat,
    exp,
  }
  const headerB64 = base64UrlEncodeString(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const payloadB64 = base64UrlEncodeString(JSON.stringify(claims))
  const signingInput = `${headerB64}.${payloadB64}`
  const sigB64 = await hmacSha256Base64Url(secret, signingInput)
  return `${signingInput}.${sigB64}`
}

/**
 * Verifies an HMAC-SHA256 signed session token with constant-time signature comparison and expiry checks.
 */
export async function verifySignedSessionToken(
  token: string,
  secret: string,
  opts: VerifySessionTokenOptions = {},
): Promise<VerifySessionTokenResult> {
  if (!token || !secret) {
    return { valid: false, reason: 'missing_token_or_secret' }
  }
  const parts = token.split('.')
  if (parts.length !== 3) {
    return { valid: false, reason: 'malformed_token' }
  }
  const [headerB64, payloadB64, sigB64] = parts
  if (!headerB64 || !payloadB64 || !sigB64) {
    return { valid: false, reason: 'malformed_token' }
  }

  const expectedSig = await hmacSha256Base64Url(secret, `${headerB64}.${payloadB64}`)
  if (!timingSafeEqualString(sigB64, expectedSig)) {
    return { valid: false, reason: 'invalid_signature' }
  }

  let header: Record<string, unknown>
  let payload: Record<string, unknown>
  try {
    header = JSON.parse(base64UrlDecodeToString(headerB64)) as Record<string, unknown>
    payload = JSON.parse(base64UrlDecodeToString(payloadB64)) as Record<string, unknown>
  } catch {
    return { valid: false, reason: 'invalid_payload' }
  }

  if (header.alg !== 'HS256') {
    return { valid: false, reason: 'unsupported_alg' }
  }
  if (
    typeof payload.sub !== 'string' ||
    payload.sub.length === 0 ||
    typeof payload.iat !== 'number' ||
    typeof payload.exp !== 'number'
  ) {
    return { valid: false, reason: 'invalid_payload' }
  }

  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000)
  const skew = opts.clockSkewSec ?? 0
  if (nowSec > payload.exp + skew) {
    return { valid: false, reason: 'token_expired' }
  }
  if (payload.iat - skew > nowSec + 300) {
    return { valid: false, reason: 'token_not_yet_valid' }
  }

  return {
    valid: true,
    payload: payload as SignedSessionPayload & { iat: number; exp: number },
  }
}

export function buildSessionSetCookieHeader(
  token: string,
  options: SessionCookieOptions = {},
): string {
  const name = options.cookieName ?? DEFAULT_SESSION_COOKIE_NAME
  const maxAge = options.maxAgeSec ?? DEFAULT_SESSION_TTL_SEC
  const path = options.path ?? '/'
  const sameSite = options.sameSite ?? 'Lax'
  const secure = options.secure ?? true

  const attrs = [
    `${name}=${token}`,
    `Path=${path}`,
    `Max-Age=${maxAge}`,
    'HttpOnly',
    `SameSite=${sameSite}`,
  ]
  if (options.domain) attrs.push(`Domain=${options.domain}`)
  if (secure) attrs.push('Secure')
  return attrs.join('; ')
}

export async function parseSessionFromRequest(
  request: Request,
  secret: string,
  options: { cookieName?: string; nowSec?: number; clockSkewSec?: number } = {},
): Promise<SessionUser | null> {
  const cookieName = options.cookieName ?? DEFAULT_SESSION_COOKIE_NAME
  const cookies = parseCookies(request.headers.get('cookie'))
  const token = cookies[cookieName]
  if (!token) return null

  const verified = await verifySignedSessionToken(token, secret, {
    nowSec: options.nowSec,
    clockSkewSec: options.clockSkewSec,
  })
  if (!verified.valid) return null

  const { payload } = verified
  return {
    id: payload.sub,
    ...(typeof payload.email === 'string' ? { email: payload.email } : {}),
    ...(payload.role === 'admin' || payload.role === 'user' ? { role: payload.role } : {}),
    ...(typeof payload.plan === 'string' ? { plan: payload.plan } : {}),
    ...(payload.tenant ? { tenant: payload.tenant } : {}),
  }
}

export interface PkcePair {
  verifier: string
  challenge: string
  method: 'S256'
}

/**
 * Generates an RFC 7636 PKCE verifier (32 random bytes -> 43-char base64url) and S256 challenge.
 */
export async function createPkcePair(): Promise<PkcePair> {
  const randomBytes = new Uint8Array(32)
  crypto.getRandomValues(randomBytes)
  const verifier = base64UrlEncodeBytes(randomBytes)
  const challenge = base64UrlEncodeBytes(await sha256Bytes(verifier))
  return { verifier, challenge, method: 'S256' }
}

export interface BuildOAuthAuthorizeUrlParams {
  provider: 'google' | 'github' | 'custom'
  clientId: string
  redirectUri: string
  state: string
  codeChallenge?: string
  scopes?: readonly string[]
  authorizeEndpoint?: string
  extraParams?: Record<string, string>
}

const DEFAULT_OAUTH_ENDPOINTS: Record<'google' | 'github', string> = {
  google: 'https://accounts.google.com/o/oauth2/v2/auth',
  github: 'https://github.com/login/oauth/authorize',
}

const DEFAULT_OAUTH_SCOPES: Record<'google' | 'github', readonly string[]> = {
  google: ['openid', 'email', 'profile'],
  github: ['read:user', 'user:email'],
}

export function buildOAuthAuthorizeUrl(params: BuildOAuthAuthorizeUrlParams): string {
  const endpoint =
    params.authorizeEndpoint ??
    (params.provider === 'custom' ? undefined : DEFAULT_OAUTH_ENDPOINTS[params.provider])
  if (!endpoint) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'authorizeEndpoint is required when OAuth provider is "custom"',
    )
  }

  const scopes =
    params.scopes ??
    (params.provider === 'custom' ? [] : DEFAULT_OAUTH_SCOPES[params.provider])

  const url = new URL(endpoint)
  url.searchParams.set('client_id', params.clientId)
  url.searchParams.set('redirect_uri', params.redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('state', params.state)
  if (scopes.length > 0) {
    url.searchParams.set('scope', scopes.join(' '))
  }
  if (params.codeChallenge) {
    url.searchParams.set('code_challenge', params.codeChallenge)
    url.searchParams.set('code_challenge_method', 'S256')
  }
  if (params.extraParams) {
    for (const [key, value] of Object.entries(params.extraParams)) {
      url.searchParams.set(key, value)
    }
  }
  return url.toString()
}

export interface GeneratedApiKey {
  rawKey: string
  keyPrefix: string
  keyHash: string
}

export async function hashApiKey(rawKey: string): Promise<string> {
  return sha256HexAsync(rawKey)
}

/**
 * Generates a high-entropy API key (e.g. `ask_live_...`), returning the one-time rawKey,
 * displayable keyPrefix, and SHA-256 keyHash for database storage.
 */
export async function generateApiKey(prefix = 'ask_live'): Promise<GeneratedApiKey> {
  const cleaned = prefix.trim()
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(cleaned)) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid API key prefix "${prefix}": must be 1-32 alphanumeric, "_" or "-" characters`,
    )
  }
  const randomBytes = new Uint8Array(24)
  crypto.getRandomValues(randomBytes)
  const secretPart = base64UrlEncodeBytes(randomBytes)
  const rawKey = `${cleaned}_${secretPart}`
  const keyPrefix = `${cleaned}_${secretPart.slice(0, 8)}`
  const keyHash = await hashApiKey(rawKey)
  return { rawKey, keyPrefix, keyHash }
}

export function extractBearerToken(
  requestOrHeader: Request | Headers | string | null | undefined,
): string | null {
  let headerValue: string | null = null
  if (typeof requestOrHeader === 'string') {
    headerValue = requestOrHeader
  } else if (requestOrHeader instanceof Headers) {
    headerValue = requestOrHeader.get('authorization')
  } else if (requestOrHeader && typeof requestOrHeader === 'object' && 'headers' in requestOrHeader) {
    headerValue = requestOrHeader.headers.get('authorization')
  }
  if (!headerValue) return null
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim())
  if (!match) return null
  const token = match[1].trim()
  return token.length > 0 ? token : null
}

export interface ApiKeyLookupRecord {
  userId: string
  email?: string
  role?: 'user' | 'admin'
  plan?: string
  scopes: readonly string[]
  revoked?: boolean
  expiresAtMs?: number
  tenant?: ActorTenant
}

export type VerifyBearerApiKeyResult =
  | { ok: true; actor: UserActor; scopes: string[] }
  | { ok: false; reason: string }

/**
 * Verifies a `Bearer` API key for SaaS REST APIs and Remote MCP servers.
 */
export async function verifyBearerApiKey(
  requestOrHeader: Request | Headers | string | null | undefined,
  lookupByHash: (
    keyHash: string,
  ) => Promise<ApiKeyLookupRecord | null | undefined> | ApiKeyLookupRecord | null | undefined,
  requiredScope?: string,
  options: { nowMs?: number } = {},
): Promise<VerifyBearerApiKeyResult> {
  const token = extractBearerToken(requestOrHeader)
  if (!token) {
    return { ok: false, reason: 'missing_bearer_token' }
  }

  const keyHash = await hashApiKey(token)
  const record = await lookupByHash(keyHash)
  if (!record) {
    return { ok: false, reason: 'invalid_api_key' }
  }
  if (record.revoked) {
    return { ok: false, reason: 'api_key_revoked' }
  }
  const nowMs = options.nowMs ?? Date.now()
  if (record.expiresAtMs !== undefined && nowMs >= record.expiresAtMs) {
    return { ok: false, reason: 'api_key_expired' }
  }
  if (
    requiredScope &&
    !record.scopes.includes(requiredScope) &&
    !record.scopes.includes('*')
  ) {
    return { ok: false, reason: 'insufficient_scope' }
  }

  const actor: UserActor = {
    kind: 'user',
    key: `user:${record.userId}`,
    userId: record.userId,
    ...(record.email ? { email: record.email } : {}),
    role: record.role ?? 'user',
    plan: record.plan ?? 'free',
    ...(record.tenant ? { tenant: record.tenant } : {}),
  }

  return { ok: true, actor, scopes: [...record.scopes] }
}

export type SessionAuthError = 'invalid_bearer_token'

export interface ResolveSessionOptions {
  secret: string
  cookieName?: string
  nowSec?: number
  clockSkewSec?: number
  lookupApiKeyByHash?: (
    keyHash: string,
  ) => Promise<ApiKeyLookupRecord | null | undefined> | ApiKeyLookupRecord | null | undefined
  requiredScope?: string
  nowMs?: number
}

export type ResolveSessionResult =
  | {
      authenticated: true
      user: SessionUser
      actor: UserActor
      source: 'bearer' | 'cookie'
      scopes?: string[]
      authError?: undefined
      reason?: undefined
    }
  | {
      authenticated: false
      user: null
      actor: null
      source: 'bearer' | 'none'
      authError?: SessionAuthError
      reason?: string
    }

export type RequireAuthResult =
  | {
      ok: true
      user: SessionUser
      actor: UserActor
      source: 'bearer' | 'cookie'
      scopes?: string[]
    }
  | {
      ok: false
      status: 401
      authError?: SessionAuthError
      reason: string
      response: Response
    }

function hasBearerAuthorizationHeader(
  requestOrHeader: Request | Headers | string | null | undefined,
): boolean {
  let headerValue: string | null = null
  if (typeof requestOrHeader === 'string') {
    headerValue = requestOrHeader
  } else if (requestOrHeader instanceof Headers) {
    headerValue = requestOrHeader.get('authorization')
  } else if (requestOrHeader && typeof requestOrHeader === 'object' && 'headers' in requestOrHeader) {
    headerValue = requestOrHeader.headers.get('authorization')
  }
  if (!headerValue) return false
  return /^Bearer(?:\s|$)/i.test(headerValue.trim())
}

function buildUserActorFromSessionUser(user: SessionUser): UserActor {
  return {
    kind: 'user',
    key: `user:${user.id}`,
    userId: user.id,
    ...(user.email ? { email: user.email } : {}),
    role: user.role ?? 'user',
    plan: user.plan ?? 'free',
    ...(user.tenant ? { tenant: user.tenant } : {}),
  }
}

/**
 * Resolves session identity from an explicit `Authorization: Bearer <token>` header or signed session cookie.
 * Fails closed when a Bearer header is explicitly supplied and verification fails, exposing
 * `authError: 'invalid_bearer_token'` so optional-auth routes can reject forged tokens with 401 instead of
 * silently degrading to an anonymous 200 OK response.
 */
export async function resolveSession(
  request: Request,
  options: ResolveSessionOptions,
): Promise<ResolveSessionResult> {
  if (hasBearerAuthorizationHeader(request)) {
    const token = extractBearerToken(request)
    if (!token) {
      return {
        authenticated: false,
        user: null,
        actor: null,
        source: 'bearer',
        authError: 'invalid_bearer_token',
        reason: 'malformed_token',
      }
    }

    const verified = await verifySignedSessionToken(token, options.secret, {
      nowSec: options.nowSec,
      clockSkewSec: options.clockSkewSec,
    })
    if (verified.valid) {
      const { payload } = verified
      const user: SessionUser = {
        id: payload.sub,
        ...(typeof payload.email === 'string' ? { email: payload.email } : {}),
        ...(payload.role === 'admin' || payload.role === 'user' ? { role: payload.role } : {}),
        ...(typeof payload.plan === 'string' ? { plan: payload.plan } : {}),
        ...(payload.tenant ? { tenant: payload.tenant } : {}),
      }
      return {
        authenticated: true,
        user,
        actor: buildUserActorFromSessionUser(user),
        source: 'bearer',
      }
    }

    if (options.lookupApiKeyByHash) {
      const apiKeyResult = await verifyBearerApiKey(
        request,
        options.lookupApiKeyByHash,
        options.requiredScope,
        { nowMs: options.nowMs },
      )
      if (apiKeyResult.ok) {
        const user: SessionUser = {
          id: apiKeyResult.actor.userId,
          ...(apiKeyResult.actor.email ? { email: apiKeyResult.actor.email } : {}),
          role: apiKeyResult.actor.role,
          plan: apiKeyResult.actor.plan,
          ...(apiKeyResult.actor.tenant ? { tenant: apiKeyResult.actor.tenant } : {}),
        }
        return {
          authenticated: true,
          user,
          actor: apiKeyResult.actor,
          source: 'bearer',
          scopes: apiKeyResult.scopes,
        }
      }
      return {
        authenticated: false,
        user: null,
        actor: null,
        source: 'bearer',
        authError: 'invalid_bearer_token',
        reason: apiKeyResult.reason,
      }
    }

    return {
      authenticated: false,
      user: null,
      actor: null,
      source: 'bearer',
      authError: 'invalid_bearer_token',
      reason: verified.reason,
    }
  }

  const sessionUser = await parseSessionFromRequest(request, options.secret, {
    cookieName: options.cookieName,
    nowSec: options.nowSec,
    clockSkewSec: options.clockSkewSec,
  })
  if (!sessionUser) {
    return {
      authenticated: false,
      user: null,
      actor: null,
      source: 'none',
    }
  }

  return {
    authenticated: true,
    user: sessionUser,
    actor: buildUserActorFromSessionUser(sessionUser),
    source: 'cookie',
  }
}

/**
 * Strict fail-closed authentication guard.
 * Returns HTTP 401 Unauthorized whenever authentication is missing or an explicit Bearer token fails verification.
 */
export async function requireAuth(
  request: Request,
  options: ResolveSessionOptions,
): Promise<RequireAuthResult> {
  const session = await resolveSession(request, options)
  if (session.authenticated) {
    return {
      ok: true,
      user: session.user,
      actor: session.actor,
      source: session.source,
      ...(session.scopes ? { scopes: session.scopes } : {}),
    }
  }

  const isInvalidBearer = session.authError === 'invalid_bearer_token'
  const reason = session.reason ?? 'unauthorized'
  return {
    ok: false,
    status: 401,
    ...(session.authError ? { authError: session.authError } : {}),
    reason,
    response: new Response(
      JSON.stringify({
        ok: false,
        code: 'UNAUTHORIZED',
        error: isInvalidBearer ? 'invalid_bearer_token' : 'unauthorized',
        message: isInvalidBearer ? 'Invalid or expired Bearer token' : 'Authentication required',
      }),
      {
        status: 401,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'www-authenticate': isInvalidBearer ? 'Bearer error="invalid_token"' : 'Bearer',
        },
      },
    ),
  }
}

// ---------------------------------------------------------------------------
// OAuth Cross-Redirect Attribution & QA Passthrough (`oauth_utm` short cookie)
// ---------------------------------------------------------------------------

export const OAUTH_UTM_COOKIE_NAME = 'oauth_utm'
export const DEFAULT_OAUTH_UTM_MAX_AGE_SEC = 600

const OAUTH_QA_UTM_SOURCES = new Set([
  'qa',
  'internal',
  'playwright',
  'patrol',
  'synthetic',
  'smoke',
  'e2e',
  'test',
])

export interface OAuthAttributionPayload {
  utm_source?: string
  utm_medium?: string
  utm_campaign?: string
  first_touch_utm_source?: string
  qa?: boolean
}

export interface OAuthUtmCookieOptions {
  cookieName?: string
  maxAgeSec?: number
  secure?: boolean
  sameSite?: 'Lax' | 'Strict' | 'None'
  path?: string
}

function sanitizeUtmField(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!cleaned) return undefined
  return cleaned.slice(0, 128)
}

/**
 * Extracts UTM attribution and QA isolation markers from an OAuth start request
 * (checking direct query params, embedded `next` query params, `X-AISaaS-QA` header,
 * and `aisaas_qa=1` cookie) so they survive the cross-origin OAuth redirect.
 */
export function extractOAuthAttributionFromRequest(
  requestOrUrl: Request | { url: string; headers?: Headers },
): OAuthAttributionPayload | null {
  let parsedUrl: URL | null = null
  try {
    parsedUrl = new URL(requestOrUrl.url, 'https://oauth.internal')
  } catch {
    return null
  }

  let nextUrl: URL | null = null
  const rawNext = parsedUrl.searchParams.get('next')
  if (rawNext && rawNext.startsWith('/') && !rawNext.startsWith('//')) {
    try {
      nextUrl = new URL(rawNext, 'https://oauth.internal')
    } catch {
      nextUrl = null
    }
  }

  const readParam = (key: string): string | undefined =>
    sanitizeUtmField(parsedUrl?.searchParams.get(key)) ??
    sanitizeUtmField(nextUrl?.searchParams.get(key))

  const utmSource = readParam('utm_source')
  const utmMedium = readParam('utm_medium')
  const utmCampaign = readParam('utm_campaign')
  const firstTouchUtmSource = readParam('first_touch_utm_source')

  const headers = requestOrUrl instanceof Request ? requestOrUrl.headers : requestOrUrl.headers
  const cookies = parseCookies(headers?.get('cookie') ?? null)
  const qaHeader = headers?.get('x-aisaas-qa')?.trim().toLowerCase()
  const qaParam = (readParam('qa') ?? '').toLowerCase()
  const internalParam = (readParam('internal') ?? '').toLowerCase()

  const isQa =
    qaHeader === '1' ||
    qaHeader === 'true' ||
    cookies.aisaas_qa === '1' ||
    cookies.aisaas_qa === 'true' ||
    qaParam === '1' ||
    qaParam === 'true' ||
    internalParam === '1' ||
    internalParam === 'true' ||
    (utmSource !== undefined && OAUTH_QA_UTM_SOURCES.has(utmSource.toLowerCase())) ||
    (firstTouchUtmSource !== undefined &&
      OAUTH_QA_UTM_SOURCES.has(firstTouchUtmSource.toLowerCase()))

  const payload: OAuthAttributionPayload = {
    ...(utmSource ? { utm_source: utmSource } : {}),
    ...(utmMedium ? { utm_medium: utmMedium } : {}),
    ...(utmCampaign ? { utm_campaign: utmCampaign } : {}),
    ...(firstTouchUtmSource ? { first_touch_utm_source: firstTouchUtmSource } : {}),
    ...(isQa ? { qa: true } : {}),
  }

  return Object.keys(payload).length > 0 ? payload : null
}

export function serializeOAuthUtmCookieValue(payload: OAuthAttributionPayload): string {
  const normalized: OAuthAttributionPayload = {
    ...(sanitizeUtmField(payload.utm_source)
      ? { utm_source: sanitizeUtmField(payload.utm_source) }
      : {}),
    ...(sanitizeUtmField(payload.utm_medium)
      ? { utm_medium: sanitizeUtmField(payload.utm_medium) }
      : {}),
    ...(sanitizeUtmField(payload.utm_campaign)
      ? { utm_campaign: sanitizeUtmField(payload.utm_campaign) }
      : {}),
    ...(sanitizeUtmField(payload.first_touch_utm_source)
      ? { first_touch_utm_source: sanitizeUtmField(payload.first_touch_utm_source) }
      : {}),
    ...(payload.qa ? { qa: true } : {}),
  }
  return base64UrlEncodeString(JSON.stringify(normalized))
}

export function parseOAuthUtmCookieValue(rawValue: string | null | undefined): OAuthAttributionPayload | null {
  if (!rawValue || typeof rawValue !== 'string') return null
  const trimmed = rawValue.trim()
  if (!trimmed || trimmed.length > 1024) return null
  try {
    const decoded = base64UrlDecodeToString(trimmed)
    const parsed: unknown = JSON.parse(decoded)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    const out: OAuthAttributionPayload = {
      ...(sanitizeUtmField(rec.utm_source) ? { utm_source: sanitizeUtmField(rec.utm_source) } : {}),
      ...(sanitizeUtmField(rec.utm_medium) ? { utm_medium: sanitizeUtmField(rec.utm_medium) } : {}),
      ...(sanitizeUtmField(rec.utm_campaign)
        ? { utm_campaign: sanitizeUtmField(rec.utm_campaign) }
        : {}),
      ...(sanitizeUtmField(rec.first_touch_utm_source)
        ? { first_touch_utm_source: sanitizeUtmField(rec.first_touch_utm_source) }
        : {}),
      ...(rec.qa === true ? { qa: true } : {}),
    }
    return Object.keys(out).length > 0 ? out : null
  } catch {
    return null
  }
}

export function parseOAuthUtmCookie(
  requestOrHeader: Request | Headers | Record<string, string | undefined> | string | null | undefined,
  cookieName = OAUTH_UTM_COOKIE_NAME,
): OAuthAttributionPayload | null {
  let cookieHeader: string | null = null
  if (typeof requestOrHeader === 'string') {
    cookieHeader = requestOrHeader
  } else if (requestOrHeader instanceof Headers) {
    cookieHeader = requestOrHeader.get('cookie')
  } else if (requestOrHeader instanceof Request) {
    cookieHeader = requestOrHeader.headers.get('cookie')
  } else if (requestOrHeader && typeof requestOrHeader === 'object') {
    const maybeHeaders = (requestOrHeader as { headers?: unknown }).headers
    if (maybeHeaders instanceof Headers) {
      cookieHeader = maybeHeaders.get('cookie')
    } else {
      for (const [k, v] of Object.entries(requestOrHeader)) {
        if (k.toLowerCase() === 'cookie' && typeof v === 'string') {
          cookieHeader = v
          break
        }
      }
    }
  }
  if (!cookieHeader) return null
  const cookies = parseCookies(cookieHeader)
  return parseOAuthUtmCookieValue(cookies[cookieName])
}

export function buildOAuthUtmSetCookieHeader(
  payload: OAuthAttributionPayload,
  options: OAuthUtmCookieOptions = {},
): string {
  const name = options.cookieName ?? OAUTH_UTM_COOKIE_NAME
  const maxAge = options.maxAgeSec ?? DEFAULT_OAUTH_UTM_MAX_AGE_SEC
  const path = options.path ?? '/'
  const sameSite = options.sameSite ?? 'Lax'
  const secure = options.secure ?? true
  const value = serializeOAuthUtmCookieValue(payload)
  const attrs = [
    `${name}=${value}`,
    `Path=${path}`,
    `Max-Age=${maxAge}`,
    'HttpOnly',
    `SameSite=${sameSite}`,
  ]
  if (secure) attrs.push('Secure')
  return attrs.join('; ')
}

export function buildClearOAuthUtmCookieHeader(
  options: Omit<OAuthUtmCookieOptions, 'maxAgeSec'> = {},
): string {
  const name = options.cookieName ?? OAUTH_UTM_COOKIE_NAME
  const path = options.path ?? '/'
  const sameSite = options.sameSite ?? 'Lax'
  const secure = options.secure ?? true
  const attrs = [
    `${name}=`,
    `Path=${path}`,
    'Max-Age=0',
    'HttpOnly',
    `SameSite=${sameSite}`,
  ]
  if (secure) attrs.push('Secure')
  return attrs.join('; ')
}
