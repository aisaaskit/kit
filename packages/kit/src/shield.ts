import { AisaasError, isAisaasError } from '@aisaaskit/core'
import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type KeyValueStore,
  type SqlDatabaseAdapter,
  type SqlDialect,
} from './adapters.js'
import {
  claimAnonymousToUser as authClaimAnonymousToUser,
  extractClientIp,
  normalizeIpPrefix,
  type AnonymousClaimRepository,
  type AnonymousClaimResult,
  type ExtractClientIpOptions,
} from './auth.js'
import {
  DualBucketRateLimiter,
  type DualBucketConfig,
  type DualBucketSnapshot,
} from './entitlements.js'
import { sha256HexAsync } from './_crypto.js'
import { resolveFetchImpl } from './_fetch.js'

/**
 * Edge-safe anti-abuse shield primitives:
 * - Fail-closed Cloudflare Turnstile verification (`verifyTurnstileToken`)
 * - Anti-abuse email canonicalization & disposable email blocking (`canonicalizeEmailForAntiAbuse`, `isDisposableEmail`)
 * - Soft-fingerprint + anonymous-to-user trial inheritance guard (`createTrialAbuseGuard`)
 * - Composable one-shot middleware (`createAntiAbuseMiddleware`) combining Turnstile,
 *   disposable email defense, and `DualBucketRateLimiter` with `trustForwardedHeaders: false` by default.
 *
 * Zero Node-only dependencies — compatible with Cloudflare Workers and Node 20+.
 */

// ============================================================================
// 1. Fail-Closed Cloudflare Turnstile Verification
// ============================================================================

export const DEFAULT_TURNSTILE_SITEVERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify'

const DEFAULT_TURNSTILE_TIMEOUT_MS = 8_000
const MAX_TURNSTILE_TOKEN_LENGTH = 2048

export interface VerifyTurnstileOptions {
  secretKey: string
  remoteIp?: string
  expectedHostname?: string | readonly string[]
  expectedAction?: string
  idempotencyKey?: string
  siteverifyUrl?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export interface VerifyTurnstileResult {
  success: boolean
  reason?:
    | 'missing_token'
    | 'invalid_token'
    | 'missing_secret_key'
    | 'http_error'
    | 'invalid_response'
    | 'network_error'
    | 'verification_failed'
    | 'hostname_mismatch'
    | 'action_mismatch'
  errorCodes: string[]
  challengeTs?: string
  hostname?: string
  action?: string
  cdata?: string
  httpStatus?: number
}

interface TurnstileSiteverifyPayload {
  success?: unknown
  challenge_ts?: unknown
  hostname?: unknown
  action?: unknown
  cdata?: unknown
  'error-codes'?: unknown
}

export async function verifyTurnstileToken(
  token: string | null | undefined,
  opts: VerifyTurnstileOptions,
): Promise<VerifyTurnstileResult> {
  const secretKey = typeof opts?.secretKey === 'string' ? opts.secretKey.trim() : ''
  if (!secretKey) {
    return {
      success: false,
      reason: 'missing_secret_key',
      errorCodes: ['missing-input-secret'],
    }
  }

  const trimmedToken = typeof token === 'string' ? token.trim() : ''
  if (!trimmedToken) {
    return {
      success: false,
      reason: 'missing_token',
      errorCodes: ['missing-input-response'],
    }
  }
  if (trimmedToken.length > MAX_TURNSTILE_TOKEN_LENGTH || /[\r\n\0]/.test(trimmedToken)) {
    return {
      success: false,
      reason: 'invalid_token',
      errorCodes: ['invalid-input-response'],
    }
  }

  const siteverifyUrl = opts.siteverifyUrl?.trim() || DEFAULT_TURNSTILE_SITEVERIFY_URL
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.floor(opts.timeoutMs)
      : DEFAULT_TURNSTILE_TIMEOUT_MS

  const form = new URLSearchParams()
  form.set('secret', secretKey)
  form.set('response', trimmedToken)
  if (opts.remoteIp && opts.remoteIp.trim() && opts.remoteIp !== '0.0.0.0') {
    form.set('remoteip', opts.remoteIp.trim())
  }
  if (opts.idempotencyKey && opts.idempotencyKey.trim()) {
    form.set('idempotency_key', opts.idempotencyKey.trim())
  }

  const fetchFn = resolveFetchImpl(opts.fetchImpl)

  let res: Response
  try {
    res = await fetchFn(siteverifyUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    return {
      success: false,
      reason: 'network_error',
      errorCodes: ['internal-error'],
    }
  }

  if (!res.ok) {
    return {
      success: false,
      reason: 'http_error',
      errorCodes: [`http-${res.status}`],
      httpStatus: res.status,
    }
  }

  let data: TurnstileSiteverifyPayload
  try {
    const parsed = (await res.json()) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        success: false,
        reason: 'invalid_response',
        errorCodes: ['invalid-siteverify-response'],
        httpStatus: res.status,
      }
    }
    data = parsed as TurnstileSiteverifyPayload
  } catch {
    return {
      success: false,
      reason: 'invalid_response',
      errorCodes: ['invalid-siteverify-json'],
      httpStatus: res.status,
    }
  }

  const errorCodes = Array.isArray(data['error-codes'])
    ? data['error-codes'].filter((c): c is string => typeof c === 'string')
    : []
  const hostname = typeof data.hostname === 'string' ? data.hostname.trim() : undefined
  const action = typeof data.action === 'string' ? data.action.trim() : undefined
  const challengeTs = typeof data.challenge_ts === 'string' ? data.challenge_ts : undefined
  const cdata = typeof data.cdata === 'string' ? data.cdata : undefined

  if (data.success !== true) {
    return {
      success: false,
      reason: 'verification_failed',
      errorCodes: errorCodes.length > 0 ? errorCodes : ['verification-failed'],
      challengeTs,
      hostname,
      action,
      cdata,
      httpStatus: res.status,
    }
  }

  if (opts.expectedHostname !== undefined) {
    const expectedList = (
      Array.isArray(opts.expectedHostname) ? opts.expectedHostname : [opts.expectedHostname]
    )
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)

    if (
      expectedList.length > 0 &&
      (!hostname || !expectedList.includes(hostname.toLowerCase()))
    ) {
      return {
        success: false,
        reason: 'hostname_mismatch',
        errorCodes: ['hostname-mismatch'],
        challengeTs,
        hostname,
        action,
        cdata,
        httpStatus: res.status,
      }
    }
  }

  if (opts.expectedAction !== undefined && opts.expectedAction.trim()) {
    if (!action || action !== opts.expectedAction.trim()) {
      return {
        success: false,
        reason: 'action_mismatch',
        errorCodes: ['action-mismatch'],
        challengeTs,
        hostname,
        action,
        cdata,
        httpStatus: res.status,
      }
    }
  }

  return {
    success: true,
    errorCodes,
    challengeTs,
    hostname,
    action,
    cdata,
    httpStatus: res.status,
  }
}

// ============================================================================
// 2. Email Canonicalization & Disposable Email Blocking
// ============================================================================

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com'])

const PLUS_ALIAS_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'proton.me',
  'protonmail.com',
  'protonmail.ch',
  'pm.me',
  'icloud.com',
  'me.com',
  'mac.com',
  'fastmail.com',
  'fastmail.fm',
])

export interface CanonicalizeEmailOptions {
  /** Also strip `+alias` suffixes for custom/unlisted domains (default: `false`). */
  stripAllPlusAliases?: boolean
  /** Additional domains where `+alias` stripping should apply. */
  extraPlusAliasDomains?: readonly string[]
}

/**
 * Canonicalizes an email address for anti-abuse deduplication:
 * - Trims & lowercases
 * - Maps `googlemail.com` -> `gmail.com`
 * - Strips `.` and `+alias` on Gmail / Googlemail local parts
 * - Strips `+alias` on Outlook / Hotmail / Live / MSN / Proton / iCloud / Fastmail
 */
export function canonicalizeEmailForAntiAbuse(
  email: string,
  opts: CanonicalizeEmailOptions = {},
): string {
  if (typeof email !== 'string' || /[\r\n\0]/.test(email)) return ''
  const trimmed = email.trim().toLowerCase()
  const atIdx = trimmed.indexOf('@')
  if (atIdx <= 0 || atIdx !== trimmed.lastIndexOf('@')) return ''

  let local = trimmed.slice(0, atIdx)
  let domain = trimmed.slice(atIdx + 1)
  if (!local || !domain || /\s/.test(local) || /\s/.test(domain)) return ''

  if (GMAIL_DOMAINS.has(domain)) {
    domain = 'gmail.com'
    const plusIdx = local.indexOf('+')
    if (plusIdx > 0) {
      local = local.slice(0, plusIdx)
    }
    local = local.replaceAll('.', '')
    return local ? `${local}@${domain}` : ''
  }

  const isOutlookRegional = domain.startsWith('outlook.') || domain.startsWith('hotmail.')
  const extraSet = opts.extraPlusAliasDomains
    ? new Set(opts.extraPlusAliasDomains.map((d) => d.trim().toLowerCase()).filter(Boolean))
    : null

  if (
    opts.stripAllPlusAliases === true ||
    PLUS_ALIAS_DOMAINS.has(domain) ||
    isOutlookRegional ||
    (extraSet !== null && extraSet.has(domain))
  ) {
    const plusIdx = local.indexOf('+')
    if (plusIdx > 0) {
      local = local.slice(0, plusIdx)
    }
  }

  return local ? `${local}@${domain}` : ''
}

/**
 * Compact curated set of high-frequency disposable / throwaway email domains.
 * Callers can extend via `extraBlockedDomains` or override via `allowlistDomains`.
 */
export const BUILTIN_DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  '10minutemail.com',
  '10minutemail.net',
  '10minutemail.org',
  '1secmail.com',
  '1secmail.net',
  '1secmail.org',
  '20minutemail.com',
  'anonbox.net',
  'bccto.me',
  'burnermail.io',
  'chacuo.net',
  'cool.fr.nf',
  'crazymailing.com',
  'discard.email',
  'discardmail.com',
  'dispostable.com',
  'dodgeit.com',
  'dodgit.com',
  'dropmail.me',
  'e4ward.com',
  'emailfake.com',
  'emailondeck.com',
  'fakeinbox.com',
  'fakemail.net',
  'filzmail.com',
  'generator.email',
  'getairmail.com',
  'getnada.com',
  'grr.la',
  'guerrillamail.biz',
  'guerrillamail.com',
  'guerrillamail.de',
  'guerrillamail.info',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamailblock.com',
  'harakirimail.com',
  'inboxkitten.com',
  'incognitomail.org',
  'instant-mail.de',
  'jetable.com',
  'jetable.fr.nf',
  'jetable.net',
  'jetable.org',
  'kasmail.com',
  'linshi-email.com',
  'luxusmail.org',
  'mail.gw',
  'mail.tm',
  'mailcatch.com',
  'maildrop.cc',
  'mailexpire.com',
  'mailin8r.com',
  'mailinater.com',
  'mailinator.com',
  'mailinator.net',
  'mailinator.org',
  'mailinator2.com',
  'mailnesia.com',
  'mailnull.com',
  'mailsac.com',
  'mailtemp.net',
  'meltmail.com',
  'mintemail.com',
  'moakt.com',
  'moakt.ws',
  'mohmal.com',
  'mytemp.email',
  'mytrashmail.com',
  'nada.email',
  'neverbox.com',
  'nospamfor.us',
  'nowmymail.com',
  'pokemail.net',
  'pookmail.com',
  'proxymail.eu',
  'quickinbox.com',
  'rcpt.at',
  'sharklasers.com',
  'slopsbox.com',
  'spam4.me',
  'spambog.com',
  'spambog.de',
  'spambog.ru',
  'spambox.us',
  'spamfree24.org',
  'spamgourmet.com',
  'temp-mail.io',
  'temp-mail.org',
  'tempail.com',
  'tempemail.com',
  'tempemail.net',
  'tempinbox.com',
  'tempmail.com',
  'tempmailaddress.com',
  'tempmailo.com',
  'tempomail.fr',
  'temporaryemail.net',
  'temporaryinbox.com',
  'throwaway.email',
  'throwawaymail.com',
  'tmailinator.com',
  'tmpmail.net',
  'tmpmail.org',
  'trash-mail.at',
  'trash-mail.com',
  'trash-mail.de',
  'trashemail.de',
  'trashmail.com',
  'trashmail.de',
  'trashmail.me',
  'trashmail.net',
  'trashymail.com',
  'wegwerfemail.de',
  'wegwerfmail.de',
  'wegwerfmail.net',
  'wegwerfmail.org',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
  'zehnminutenmail.de',
])

export interface DisposableEmailCheckOptions {
  /** Additional disposable domains to block (exact or parent domain match). */
  extraBlockedDomains?: readonly string[]
  /** Domains explicitly allowed even if present in the built-in blocklist. */
  allowlistDomains?: readonly string[]
}

function normalizeDomain(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\.+|\.+$/g, '')
}

function matchesDomainSet(domain: string, set: ReadonlySet<string>): boolean {
  if (set.has(domain)) return true
  const labels = domain.split('.')
  for (let i = 1; i < labels.length - 1; i++) {
    const parent = labels.slice(i).join('.')
    if (set.has(parent)) return true
  }
  return false
}

export function isDisposableEmail(
  email: string,
  opts: DisposableEmailCheckOptions = {},
): boolean {
  if (typeof email !== 'string') return false
  const trimmed = email.trim().toLowerCase()
  const atIdx = trimmed.lastIndexOf('@')
  if (atIdx <= 0) return false
  const domain = normalizeDomain(trimmed.slice(atIdx + 1))
  if (!domain || !domain.includes('.')) return false

  if (opts.allowlistDomains && opts.allowlistDomains.length > 0) {
    const allowSet = new Set(opts.allowlistDomains.map(normalizeDomain).filter(Boolean))
    if (matchesDomainSet(domain, allowSet)) return false
  }

  if (matchesDomainSet(domain, BUILTIN_DISPOSABLE_EMAIL_DOMAINS)) {
    return true
  }

  if (opts.extraBlockedDomains && opts.extraBlockedDomains.length > 0) {
    const extraSet = new Set(opts.extraBlockedDomains.map(normalizeDomain).filter(Boolean))
    if (matchesDomainSet(domain, extraSet)) return true
  }

  return false
}

// ============================================================================
// 3. Soft Fingerprint & Trial Abuse Guard (`createTrialAbuseGuard`)
// ============================================================================

export type TrialAbuseStoreLike = KeyValueStore | SqlDatabaseAdapter | D1DatabaseLike

export interface SoftFingerprintOptions extends ExtractClientIpOptions {
  /** Optional site-specific salt mixed into the SHA-256 fingerprint hash. */
  salt?: string
}

/**
 * Computes a privacy-preserving soft device/network fingerprint from IP prefix
 * (strictly respecting `trustForwardedHeaders: false` by default) + browser hints.
 */
export async function computeSoftFingerprint(
  request: Request,
  opts: SoftFingerprintOptions = {},
): Promise<string> {
  const clientIp = extractClientIp(request, {
    trustForwardedHeaders: opts.trustForwardedHeaders === true,
    trustedProxyCount: opts.trustedProxyCount,
  })
  const ipPrefix = normalizeIpPrefix(clientIp)
  const ua = (request.headers.get('user-agent') ?? '').trim().toLowerCase().slice(0, 256)
  const lang = (request.headers.get('accept-language') ?? '').trim().toLowerCase().slice(0, 64)
  const chUa = (request.headers.get('sec-ch-ua') ?? '').trim().toLowerCase().slice(0, 128)
  const salt = opts.salt?.trim() ?? ''
  const hash = await sha256HexAsync(`${salt}|${ipPrefix}|${ua}|${lang}|${chUa}`)
  return `fp_${hash.slice(0, 32)}`
}

export interface TrialAbuseGuardOptions extends ExtractClientIpOptions {
  /** Maximum free trial uses allowed across linked anonymous/account/alias identities (default: `3`). */
  maxFreeTrials?: number
  /** Default feature bucket name (default: `'default'`). */
  defaultFeature?: string
  /** KV key prefix (default: `'trial_guard:'`). */
  keyPrefix?: string
  /** SQL table prefix (default: `'aisaas_'`). */
  tablePrefix?: string
  /** Optional TTL in seconds for KV trial records (default: `7776000` = 90 days). */
  ttlSec?: number
  /** Optional salt for `computeSoftFingerprint`. */
  fingerprintSalt?: string
  /** Options forwarded to `canonicalizeEmailForAntiAbuse`. */
  emailCanonicalization?: CanonicalizeEmailOptions
  now?: () => number
}

export type TrialIdentitySource = 'visitor' | 'fingerprint' | 'user' | 'canonical_email'

export interface TrialIdentityInput {
  visitorId?: string
  userId?: string
  email?: string
  fingerprint?: string
  request?: Request
  feature?: string
}

export interface TrialEligibilityResult {
  allowed: boolean
  consumed: number
  remaining: number
  maxFreeTrials: number
  matchedBy: TrialIdentitySource[]
  canonicalEmail?: string
  fingerprint?: string
}

export interface TrialConsumeInput extends TrialIdentityInput {
  /** Number of trial units to consume (default: `1`). */
  amount?: number
}

export interface TrialConsumeResult extends TrialEligibilityResult {
  consumedDelta: number
}

export interface TrialClaimInput {
  visitorId?: string
  cookieValue?: string
  cookieSecret?: string
  userId: string
  email?: string
  fingerprint?: string
  request?: Request
  feature?: string
  welcomeCredits?: number
  repository?: AnonymousClaimRepository
  nowSec?: number
}

export interface TrialClaimResult {
  claimed: boolean
  userId: string
  visitorId?: string
  canonicalEmail?: string
  fingerprint?: string
  inheritedConsumed: number
  remainingTrials: number
  maxFreeTrials: number
  authClaimResult?: AnonymousClaimResult
}

export interface TrialAbuseGuard {
  init(): Promise<void>
  computeSoftFingerprint(request: Request): Promise<string>
  checkTrialEligibility(input: TrialIdentityInput): Promise<TrialEligibilityResult>
  consumeTrial(input: TrialConsumeInput): Promise<TrialConsumeResult>
  claimAnonymousToUser(input: TrialClaimInput): Promise<TrialClaimResult>
}

function validateTablePrefix(tablePrefix: string): string {
  if (tablePrefix === '') return ''
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tablePrefix)) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid SQL tablePrefix "${tablePrefix}": must match /^[a-zA-Z_][a-zA-Z0-9_]*$/`,
    )
  }
  return tablePrefix
}

export function buildTrialAbuseSchemaStatements(
  tablePrefix = 'aisaas_',
  dialect: SqlDialect = 'sqlite',
): readonly string[] {
  const prefix = validateTablePrefix(tablePrefix)
  const pkType = dialect === 'mysql' ? 'VARCHAR(255)' : 'TEXT'
  return [
    `CREATE TABLE IF NOT EXISTS ${prefix}trial_usage (
  identity_key ${pkType} PRIMARY KEY,
  consumed INTEGER NOT NULL DEFAULT 0,
  linked_user_id TEXT,
  updated_at_ms BIGINT NOT NULL
)`,
  ]
}

interface StoredTrialState {
  consumed: number
  linkedUserId?: string
  updatedAtMs: number
}

interface TrialPersistence {
  init(): Promise<void>
  get(identityKey: string): Promise<StoredTrialState | null>
  set(identityKey: string, state: StoredTrialState, ttlSec: number): Promise<void>
}

function isD1Like(store: TrialAbuseStoreLike): store is D1DatabaseLike {
  return 'prepare' in store && typeof store.prepare === 'function'
}

function isSqlAdapter(store: TrialAbuseStoreLike): store is SqlDatabaseAdapter {
  return 'query' in store && 'first' in store && 'run' in store
}

function createKvTrialPersistence(kv: KeyValueStore, keyPrefix: string): TrialPersistence {
  return {
    async init(): Promise<void> {},
    async get(identityKey: string): Promise<StoredTrialState | null> {
      const raw = await kv.get(`${keyPrefix}${identityKey}`)
      if (!raw) return null
      try {
        const parsed = JSON.parse(raw) as StoredTrialState
        if (typeof parsed?.consumed === 'number' && Number.isFinite(parsed.consumed)) {
          return parsed
        }
      } catch {
        // ignore corrupted entries
      }
      return null
    },
    async set(identityKey: string, state: StoredTrialState, ttlSec: number): Promise<void> {
      await kv.put(`${keyPrefix}${identityKey}`, JSON.stringify(state), { ttlSec })
    },
  }
}

function createSqlTrialPersistence(
  adapter: SqlDatabaseAdapter,
  tablePrefix: string,
): TrialPersistence {
  const prefix = validateTablePrefix(tablePrefix)
  const dialect: SqlDialect = adapter.dialect ?? 'sqlite'
  const table = `${prefix}trial_usage`

  return {
    async init(): Promise<void> {
      for (const sql of buildTrialAbuseSchemaStatements(prefix, dialect)) {
        await adapter.run(sql, [])
      }
    },
    async get(identityKey: string): Promise<StoredTrialState | null> {
      const row = await adapter.first<{
        consumed: number | string
        linked_user_id: string | null
        updated_at_ms: number | string
      }>(
        `SELECT consumed, linked_user_id, updated_at_ms FROM ${table} WHERE identity_key = ?`,
        [identityKey],
      )
      if (!row) return null
      return {
        consumed: Math.max(0, Math.floor(Number(row.consumed) || 0)),
        linkedUserId: row.linked_user_id ?? undefined,
        updatedAtMs: Number(row.updated_at_ms) || 0,
      }
    },
    async set(identityKey: string, state: StoredTrialState): Promise<void> {
      if (dialect === 'mysql') {
        await adapter.run(
          `INSERT INTO ${table} (identity_key, consumed, linked_user_id, updated_at_ms)
           VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             consumed = GREATEST(consumed, VALUES(consumed)),
             linked_user_id = COALESCE(VALUES(linked_user_id), linked_user_id),
             updated_at_ms = VALUES(updated_at_ms)`,
          [identityKey, state.consumed, state.linkedUserId ?? null, state.updatedAtMs],
        )
      } else {
        const maxFn = dialect === 'sqlite' ? 'MAX' : 'GREATEST'
        await adapter.run(
          `INSERT INTO ${table} (identity_key, consumed, linked_user_id, updated_at_ms)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(identity_key) DO UPDATE SET
             consumed = ${maxFn}(${table}.consumed, excluded.consumed),
             linked_user_id = COALESCE(excluded.linked_user_id, ${table}.linked_user_id),
             updated_at_ms = excluded.updated_at_ms`,
          [identityKey, state.consumed, state.linkedUserId ?? null, state.updatedAtMs],
        )
      }
    },
  }
}

export function createTrialAbuseGuard(
  store: TrialAbuseStoreLike,
  opts: TrialAbuseGuardOptions = {},
): TrialAbuseGuard {
  const maxFreeTrials =
    typeof opts.maxFreeTrials === 'number' &&
    Number.isFinite(opts.maxFreeTrials) &&
    opts.maxFreeTrials >= 0
      ? Math.floor(opts.maxFreeTrials)
      : 3
  const defaultFeature = opts.defaultFeature?.trim() || 'default'
  const ttlSec =
    typeof opts.ttlSec === 'number' && Number.isFinite(opts.ttlSec) && opts.ttlSec > 0
      ? Math.floor(opts.ttlSec)
      : 90 * 24 * 3600
  const now = opts.now ?? (() => Date.now())

  const persistence: TrialPersistence = isD1Like(store)
    ? createSqlTrialPersistence(createCloudflareD1Adapter(store), opts.tablePrefix ?? 'aisaas_')
    : isSqlAdapter(store)
      ? createSqlTrialPersistence(store, opts.tablePrefix ?? 'aisaas_')
      : createKvTrialPersistence(store, opts.keyPrefix ?? 'trial_guard:')

  const computeFp = (request: Request): Promise<string> =>
    computeSoftFingerprint(request, {
      salt: opts.fingerprintSalt,
      trustForwardedHeaders: opts.trustForwardedHeaders === true,
      trustedProxyCount: opts.trustedProxyCount,
    })

  const resolveKeys = async (
    input: TrialIdentityInput,
  ): Promise<{
    feature: string
    entries: Array<{ source: TrialIdentitySource; key: string }>
    canonicalEmail?: string
    fingerprint?: string
  }> => {
    const feature = input.feature?.trim() || defaultFeature
    const entries: Array<{ source: TrialIdentitySource; key: string }> = []

    const visitorId = input.visitorId?.trim()
    if (visitorId) {
      entries.push({ source: 'visitor', key: `${feature}:visitor:${visitorId}` })
    }

    const userId = input.userId?.trim()
    if (userId) {
      entries.push({ source: 'user', key: `${feature}:user:${userId}` })
    }

    let canonicalEmail: string | undefined
    if (input.email) {
      const canon = canonicalizeEmailForAntiAbuse(input.email, opts.emailCanonicalization)
      if (canon) {
        canonicalEmail = canon
        entries.push({ source: 'canonical_email', key: `${feature}:email:${canon}` })
      }
    }

    let fingerprint = input.fingerprint?.trim() || undefined
    if (!fingerprint && input.request) {
      fingerprint = await computeFp(input.request)
    }
    if (fingerprint) {
      entries.push({ source: 'fingerprint', key: `${feature}:fp:${fingerprint}` })
    }

    return { feature, entries, canonicalEmail, fingerprint }
  }

  const readAggregate = async (
    entries: ReadonlyArray<{ source: TrialIdentitySource; key: string }>,
    feature: string,
  ): Promise<{ consumed: number; matchedBy: TrialIdentitySource[] }> => {
    if (entries.length === 0) {
      return { consumed: 0, matchedBy: [] }
    }
    const states = await Promise.all(entries.map((e) => persistence.get(e.key)))
    let consumed = 0
    const matchedBy: TrialIdentitySource[] = []
    const linkedUsers = new Set<string>()

    for (let i = 0; i < entries.length; i++) {
      const st = states[i]
      if (!st) continue
      if (st.consumed > 0) {
        matchedBy.push(entries[i].source)
        if (st.consumed > consumed) consumed = st.consumed
      }
      if (st.linkedUserId) {
        linkedUsers.add(st.linkedUserId)
      }
    }

    // Follow any linked user records (e.g. visitor/fingerprint previously claimed by a user)
    if (linkedUsers.size > 0) {
      const linkedStates = await Promise.all(
        [...linkedUsers].map((uid) => persistence.get(`${feature}:user:${uid}`)),
      )
      for (const st of linkedStates) {
        if (st && st.consumed > consumed) {
          consumed = st.consumed
          if (!matchedBy.includes('user')) matchedBy.push('user')
        }
      }
    }

    return { consumed, matchedBy }
  }

  return {
    init: () => persistence.init(),

    computeSoftFingerprint: computeFp,

    async checkTrialEligibility(input: TrialIdentityInput): Promise<TrialEligibilityResult> {
      const { feature, entries, canonicalEmail, fingerprint } = await resolveKeys(input)
      const { consumed, matchedBy } = await readAggregate(entries, feature)
      const remaining = Math.max(0, maxFreeTrials - consumed)
      return {
        allowed: remaining > 0,
        consumed,
        remaining,
        maxFreeTrials,
        matchedBy,
        ...(canonicalEmail ? { canonicalEmail } : {}),
        ...(fingerprint ? { fingerprint } : {}),
      }
    },

    async consumeTrial(input: TrialConsumeInput): Promise<TrialConsumeResult> {
      const amount =
        typeof input.amount === 'number' && Number.isFinite(input.amount) && input.amount > 0
          ? Math.floor(input.amount)
          : 1
      const { feature, entries, canonicalEmail, fingerprint } = await resolveKeys(input)
      const { consumed, matchedBy } = await readAggregate(entries, feature)
      if (consumed + amount > maxFreeTrials) {
        return {
          allowed: false,
          consumed,
          remaining: Math.max(0, maxFreeTrials - consumed),
          maxFreeTrials,
          matchedBy,
          consumedDelta: 0,
          ...(canonicalEmail ? { canonicalEmail } : {}),
          ...(fingerprint ? { fingerprint } : {}),
        }
      }

      const nextConsumed = consumed + amount
      const nowMs = now()
      const linkedUserId = input.userId?.trim() || undefined
      await Promise.all(
        entries.map((entry) =>
          persistence.set(
            entry.key,
            { consumed: nextConsumed, linkedUserId, updatedAtMs: nowMs },
            ttlSec,
          ),
        ),
      )

      return {
        allowed: true,
        consumed: nextConsumed,
        remaining: Math.max(0, maxFreeTrials - nextConsumed),
        maxFreeTrials,
        matchedBy,
        consumedDelta: amount,
        ...(canonicalEmail ? { canonicalEmail } : {}),
        ...(fingerprint ? { fingerprint } : {}),
      }
    },

    async claimAnonymousToUser(input: TrialClaimInput): Promise<TrialClaimResult> {
      const userId = input.userId.trim()
      if (!userId) {
        throw new AisaasError('VALIDATION_ERROR', 'claimAnonymousToUser requires a non-empty userId')
      }

      let visitorId = input.visitorId?.trim() || undefined
      let authClaimResult: AnonymousClaimResult | undefined

      if (input.cookieValue && input.cookieSecret && input.repository) {
        const preCheck = await this.checkTrialEligibility({
          visitorId,
          userId,
          email: input.email,
          fingerprint: input.fingerprint,
          request: input.request,
          feature: input.feature,
        })
        const wrappedRepo: AnonymousClaimRepository = {
          transferRecords: (from, to) => input.repository!.transferRecords(from, to),
          markVisitorClaimed: (vid, uid) => input.repository!.markVisitorClaimed(vid, uid),
          hasReceivedWelcomeGrant: (uid) => input.repository!.hasReceivedWelcomeGrant(uid),
          hasVisitorUsedCredits: async (vid) => {
            if (await input.repository!.hasVisitorUsedCredits(vid)) return true
            if (preCheck.consumed > 0) return true
            const vidCheck = await this.checkTrialEligibility({
              visitorId: vid,
              feature: input.feature,
            })
            return vidCheck.consumed > 0
          },
          grantWelcomeCredits: (uid, amount) => input.repository!.grantWelcomeCredits(uid, amount),
        }

        authClaimResult = await authClaimAnonymousToUser({
          cookieValue: input.cookieValue,
          cookieSecret: input.cookieSecret,
          userId,
          welcomeCredits: input.welcomeCredits,
          repository: wrappedRepo,
          nowSec: input.nowSec,
        })
        visitorId = authClaimResult.visitorId
      }

      const { feature, entries, canonicalEmail, fingerprint } = await resolveKeys({
        visitorId,
        userId,
        email: input.email,
        fingerprint: input.fingerprint,
        request: input.request,
        feature: input.feature,
      })

      const { consumed: inheritedConsumed } = await readAggregate(entries, feature)
      const nowMs = now()

      // Persist inherited trial usage across ALL linked identities (user, canonicalEmail, visitor, fingerprint)
      await Promise.all(
        entries.map((entry) =>
          persistence.set(
            entry.key,
            {
              consumed: inheritedConsumed,
              linkedUserId: userId,
              updatedAtMs: nowMs,
            },
            ttlSec,
          ),
        ),
      )

      const remainingTrials = Math.max(0, maxFreeTrials - inheritedConsumed)
      return {
        claimed: authClaimResult ? authClaimResult.claimed : true,
        userId,
        ...(visitorId ? { visitorId } : {}),
        ...(canonicalEmail ? { canonicalEmail } : {}),
        ...(fingerprint ? { fingerprint } : {}),
        inheritedConsumed,
        remainingTrials,
        maxFreeTrials,
        ...(authClaimResult ? { authClaimResult } : {}),
      }
    },
  }
}

// ============================================================================
// 4. Composable One-Shot Anti-Abuse Middleware (`createAntiAbuseMiddleware`)
// ============================================================================

export interface AntiAbuseTurnstileConfig {
  secretKey: string
  expectedHostname?: string | readonly string[]
  expectedAction?: string
  /** Header names checked for the Turnstile token (default: `['cf-turnstile-response', 'x-turnstile-token']`). */
  tokenHeaders?: readonly string[]
  /** Body field names checked for the Turnstile token (default: `['cf-turnstile-response', 'turnstileToken', 'turnstile_token']`). */
  tokenFields?: readonly string[]
  siteverifyUrl?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
  /** When `false`, only verifies if a token is provided. Default: `true` (fail-closed). */
  required?: boolean
}

export interface AntiAbuseDisposableEmailConfig extends DisposableEmailCheckOptions {
  /** Body field name holding the email (default: `'email'`). */
  emailField?: string
  emailCanonicalization?: CanonicalizeEmailOptions
}

export interface AntiAbuseMiddlewareOptions extends ExtractClientIpOptions {
  /** Feature bucket key passed to `DualBucketRateLimiter` (default: `'default'`). */
  feature?: string
  /** Pre-configured `DualBucketRateLimiter` instance. */
  rateLimiter?: DualBucketRateLimiter
  /** Inline `DualBucketConfig` to auto-instantiate `DualBucketRateLimiter`. */
  rateLimit?: DualBucketConfig
  /** Custom rate-limit subject key resolver (defaults to `ip:<extractedClientIp>`). */
  resolveSubjectKey?: (request: Request, clientIp: string) => string | Promise<string>
  /** Cloudflare Turnstile verification config. */
  turnstile?: AntiAbuseTurnstileConfig
  /** Block disposable email domains (pass `true` or options with `extraBlockedDomains`). */
  blockDisposableEmail?: boolean | AntiAbuseDisposableEmailConfig
  /** Optional `TrialAbuseGuard` to enforce free-trial limits. */
  trialGuard?: TrialAbuseGuard
}

export interface AntiAbuseCheckContext {
  body?: Record<string, unknown>
  email?: string
  turnstileToken?: string
  subjectKey?: string
  feature?: string
  visitorId?: string
  userId?: string
}

export type AntiAbuseRejectionCode =
  | 'RATE_LIMITED'
  | 'TURNSTILE_FAILED'
  | 'DISPOSABLE_EMAIL'
  | 'TRIAL_LIMIT_EXCEEDED'

export interface AntiAbuseCheckResult {
  allowed: boolean
  status: number
  code?: AntiAbuseRejectionCode
  reason?: string
  clientIp: string
  canonicalEmail?: string
  rateLimit?: DualBucketSnapshot
  turnstile?: VerifyTurnstileResult
  trial?: TrialEligibilityResult
}

export interface AntiAbuseHonoContextLike {
  req: {
    raw: Request
  }
  set?: (key: string, value: unknown) => void
  json?: (data: unknown, status?: number) => Response
}

export interface AntiAbuseMiddleware {
  check(request: Request, ctx?: AntiAbuseCheckContext): Promise<AntiAbuseCheckResult>
  middleware(): (
    c: AntiAbuseHonoContextLike,
    next: () => Promise<void>,
  ) => Promise<Response | void>
}

const DEFAULT_TURNSTILE_HEADERS = ['cf-turnstile-response', 'x-turnstile-token'] as const
const DEFAULT_TURNSTILE_FIELDS = [
  'cf-turnstile-response',
  'turnstileToken',
  'turnstile_token',
] as const

async function tryParseRequestBody(request: Request): Promise<Record<string, unknown> | undefined> {
  const method = request.method.toUpperCase()
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return undefined
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase()
  try {
    const cloned = request.clone()
    if (contentType.includes('application/json')) {
      const parsed = (await cloned.json()) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } else if (contentType.includes('application/x-www-form-urlencoded')) {
      const text = await cloned.text()
      const params = new URLSearchParams(text)
      const out: Record<string, unknown> = {}
      params.forEach((v, k) => {
        out[k] = v
      })
      return out
    }
  } catch {
    // Non-parseable body; caller can pass ctx.body explicitly if needed
  }
  return undefined
}

export function createAntiAbuseMiddleware(
  opts: AntiAbuseMiddlewareOptions = {},
): AntiAbuseMiddleware {
  const limiter =
    opts.rateLimiter ?? (opts.rateLimit ? new DualBucketRateLimiter(opts.rateLimit) : undefined)
  const defaultFeature = opts.feature?.trim() || 'default'
  // Explicitly enforce default trustForwardedHeaders: false
  const ipOptions: ExtractClientIpOptions = {
    trustForwardedHeaders: opts.trustForwardedHeaders === true,
    trustedProxyCount: opts.trustedProxyCount,
  }

  const disposableCfg: AntiAbuseDisposableEmailConfig | null =
    opts.blockDisposableEmail === true
      ? {}
      : opts.blockDisposableEmail && typeof opts.blockDisposableEmail === 'object'
        ? opts.blockDisposableEmail
        : null

  const check = async (
    request: Request,
    ctx: AntiAbuseCheckContext = {},
  ): Promise<AntiAbuseCheckResult> => {
    const clientIp = extractClientIp(request, ipOptions)
    const feature = ctx.feature?.trim() || defaultFeature

    // 1. DualBucketRateLimiter (attempt bucket)
    let rateLimitSnapshot: DualBucketSnapshot | undefined
    if (limiter) {
      const subjectKey =
        ctx.subjectKey?.trim() ||
        (opts.resolveSubjectKey ? await opts.resolveSubjectKey(request, clientIp) : `ip:${clientIp}`)
      try {
        rateLimitSnapshot = await limiter.recordAttemptAsync(subjectKey, feature)
      } catch (err) {
        if (isAisaasError(err) && err.code === 'RATE_LIMITED') {
          return {
            allowed: false,
            status: 429,
            code: 'RATE_LIMITED',
            reason: err.message,
            clientIp,
          }
        }
        throw err
      }
    }

    // Lazily parse body only if Turnstile or Disposable Email needs it and ctx.body wasn't passed
    let body = ctx.body
    const needsBody =
      body === undefined &&
      ((opts.turnstile && !ctx.turnstileToken) || (disposableCfg && !ctx.email))
    if (needsBody) {
      body = await tryParseRequestBody(request)
    }

    // 2. Cloudflare Turnstile (fail-closed)
    let turnstileResult: VerifyTurnstileResult | undefined
    if (opts.turnstile) {
      const headerNames = opts.turnstile.tokenHeaders ?? DEFAULT_TURNSTILE_HEADERS
      const fieldNames = opts.turnstile.tokenFields ?? DEFAULT_TURNSTILE_FIELDS

      let token = ctx.turnstileToken?.trim() || ''
      if (!token) {
        for (const h of headerNames) {
          const v = request.headers.get(h)?.trim()
          if (v) {
            token = v
            break
          }
        }
      }
      if (!token && body) {
        for (const f of fieldNames) {
          const raw = body[f]
          if (typeof raw === 'string' && raw.trim()) {
            token = raw.trim()
            break
          }
        }
      }

      if (token || opts.turnstile.required !== false) {
        turnstileResult = await verifyTurnstileToken(token, {
          secretKey: opts.turnstile.secretKey,
          remoteIp: clientIp,
          expectedHostname: opts.turnstile.expectedHostname,
          expectedAction: opts.turnstile.expectedAction,
          siteverifyUrl: opts.turnstile.siteverifyUrl,
          timeoutMs: opts.turnstile.timeoutMs,
          fetchImpl: opts.turnstile.fetchImpl,
        })
        if (!turnstileResult.success) {
          return {
            allowed: false,
            status: 403,
            code: 'TURNSTILE_FAILED',
            reason: turnstileResult.reason ?? 'verification_failed',
            clientIp,
            rateLimit: rateLimitSnapshot,
            turnstile: turnstileResult,
          }
        }
      }
    }

    // 3. Disposable Email check & canonicalization
    let canonicalEmail: string | undefined
    const emailField = disposableCfg?.emailField ?? 'email'
    const rawEmail =
      ctx.email ?? (body && typeof body[emailField] === 'string' ? (body[emailField] as string) : undefined)

    if (rawEmail) {
      const canon = canonicalizeEmailForAntiAbuse(rawEmail, disposableCfg?.emailCanonicalization)
      if (canon) canonicalEmail = canon

      if (
        disposableCfg &&
        isDisposableEmail(rawEmail, {
          extraBlockedDomains: disposableCfg.extraBlockedDomains,
          allowlistDomains: disposableCfg.allowlistDomains,
        })
      ) {
        return {
          allowed: false,
          status: 400,
          code: 'DISPOSABLE_EMAIL',
          reason: 'Disposable email addresses are not permitted',
          clientIp,
          canonicalEmail,
          rateLimit: rateLimitSnapshot,
          turnstile: turnstileResult,
        }
      }
    }

    // 4. Optional TrialAbuseGuard check
    let trialResult: TrialEligibilityResult | undefined
    if (opts.trialGuard) {
      trialResult = await opts.trialGuard.checkTrialEligibility({
        visitorId: ctx.visitorId,
        userId: ctx.userId,
        email: rawEmail,
        request,
        feature,
      })
      if (!trialResult.allowed) {
        return {
          allowed: false,
          status: 429,
          code: 'TRIAL_LIMIT_EXCEEDED',
          reason: 'Free trial limit reached across linked identities',
          clientIp,
          canonicalEmail: trialResult.canonicalEmail ?? canonicalEmail,
          rateLimit: rateLimitSnapshot,
          turnstile: turnstileResult,
          trial: trialResult,
        }
      }
    }

    return {
      allowed: true,
      status: 200,
      clientIp,
      ...(canonicalEmail ? { canonicalEmail } : {}),
      ...(rateLimitSnapshot ? { rateLimit: rateLimitSnapshot } : {}),
      ...(turnstileResult ? { turnstile: turnstileResult } : {}),
      ...(trialResult ? { trial: trialResult } : {}),
    }
  }

  return {
    check,
    middleware() {
      return async (c: AntiAbuseHonoContextLike, next: () => Promise<void>) => {
        const result = await check(c.req.raw)
        if (typeof c.set === 'function') {
          c.set('antiAbuse', result)
          if (result.canonicalEmail) {
            c.set('canonicalEmail', result.canonicalEmail)
          }
        }
        if (!result.allowed) {
          const payload = {
            ok: false,
            error: result.code ?? 'FORBIDDEN',
            message: result.reason ?? 'Request blocked by anti-abuse shield',
          }
          if (typeof c.json === 'function') {
            return c.json(payload, result.status)
          }
          return new Response(JSON.stringify(payload), {
            status: result.status,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          })
        }
        await next()
      }
    },
  }
}
