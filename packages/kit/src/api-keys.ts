import { AisaasError } from '@aisaaskit/core'
import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type RateLimitBackingStore,
  type SqlDatabaseAdapter,
  type SqlDialect,
} from './adapters.js'
import { withCreditReservation, type CreditsLedger, type CreditReservation } from './credits.js'
import { DualBucketRateLimiter } from './entitlements.js'
import {
  base64UrlEncodeBytes,
  bytesToHex,
  sha256HexAsync,
  timingSafeEqualHex,
} from './_crypto.js'

/**
 * Customer API Key issuance, constant-time SHA-256 verification, rotation/revocation,
 * DualBucketRateLimiter enforcement, and atomic CreditsLedger metered middleware.
 *
 * Zero external runtime dependencies: pure WebCrypto + SqlDatabaseAdapter.
 */

export type ApiKeyEnvironment = 'live' | 'test'

export type ApiKeyDatabaseLike = SqlDatabaseAdapter | D1DatabaseLike

export interface ApiKeyRecord {
  id: string
  accountId: string
  name: string
  keyPrefix: string
  maskedKey: string
  scopes: string[]
  rateLimitRpm: number
  expiresAtMs: number | null
  revokedAtMs: number | null
  lastUsedAtMs: number | null
  createdAtMs: number
  metadata: Record<string, unknown>
}

export interface CreatedApiKey {
  key: ApiKeyRecord
  /** Returned ONCE at creation time; never stored in plaintext or returned by `listKeys()`. */
  plaintextKey: string
}

export interface RotatedApiKey extends CreatedApiKey {
  previousKeyId: string
  previousRevokedAtMs: number | null
  previousExpiresAtMs: number | null
}

export interface CreateApiKeyInput {
  accountId: string
  name?: string
  scopes?: readonly string[]
  rateLimitRpm?: number
  expiresAtMs?: number | null
  metadata?: Record<string, unknown>
  environment?: ApiKeyEnvironment
  nowMs?: number
}

export interface VerifyApiKeyOptions {
  requiredScopes?: readonly string[]
  nowMs?: number
  /** Whether to update `last_used_at_ms` on valid verification (default: `true`). */
  touchLastUsed?: boolean
}

export type VerifyApiKeyFailureReason =
  | 'invalid_key'
  | 'revoked'
  | 'expired'
  | 'insufficient_scope'

export type VerifyApiKeyResult =
  | { ok: true; key: ApiKeyRecord }
  | {
      ok: false
      reason: VerifyApiKeyFailureReason
      key?: ApiKeyRecord
      missingScopes?: string[]
    }

export interface RevokeApiKeyOptions {
  accountId?: string
  nowMs?: number
}

export interface RotateApiKeyOptions {
  accountId?: string
  name?: string
  scopes?: readonly string[]
  rateLimitRpm?: number
  expiresAtMs?: number | null
  metadata?: Record<string, unknown>
  environment?: ApiKeyEnvironment
  /**
   * Optional grace window in ms for the previous key before it expires.
   * When omitted or `<= 0`, the previous key is revoked immediately.
   */
  gracePeriodMs?: number
  nowMs?: number
}

export interface ListApiKeysOptions {
  includeRevoked?: boolean
}

export interface ApiKeyStoreOptions {
  tableName?: string
  dialect?: SqlDialect
  defaultRateLimitRpm?: number
  now?: () => number
}

export interface ApiKeyStore {
  init(): Promise<void>
  createKey(input: CreateApiKeyInput): Promise<CreatedApiKey>
  verifyKey(plaintextKey: string, options?: VerifyApiKeyOptions): Promise<VerifyApiKeyResult>
  revokeKey(keyId: string, options?: RevokeApiKeyOptions): Promise<boolean>
  rotateKey(keyId: string, options?: RotateApiKeyOptions): Promise<RotatedApiKey>
  listKeys(accountId: string, options?: ListApiKeysOptions): Promise<ApiKeyRecord[]>
  getKey(keyId: string, accountId?: string): Promise<ApiKeyRecord | null>
}

interface RawApiKeyRow {
  id: string
  account_id: string
  name: string | null
  key_prefix: string
  key_hash: string
  scopes_json: string | null
  rate_limit_rpm: number | string | bigint
  expires_at_ms: number | string | bigint | null
  revoked_at_ms: number | string | bigint | null
  last_used_at_ms: number | string | bigint | null
  created_at_ms: number | string | bigint
  metadata_json: string | null
}

const VALID_TABLE_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const API_KEY_FORMAT_RE = /^(sk_(?:live|test)_[a-f0-9]{8})_([A-Za-z0-9_-]{16,128})$/

function validateTableName(tableName: string): string {
  if (!VALID_TABLE_NAME_RE.test(tableName)) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid SQL table name "${tableName}": must match /^[a-zA-Z_][a-zA-Z0-9_]*$/`,
    )
  }
  return tableName
}

function isD1DatabaseLike(db: ApiKeyDatabaseLike): db is D1DatabaseLike {
  return 'prepare' in db && typeof db.prepare === 'function'
}

function resolveAdapter(db: ApiKeyDatabaseLike): SqlDatabaseAdapter {
  return isD1DatabaseLike(db) ? createCloudflareD1Adapter(db) : db
}

/**
 * Builds idempotent DDL statements for the `api_keys` table compatible with
 * SQLite/D1 (default), PostgreSQL (`BIGINT` timestamps), and MySQL (`VARCHAR(255)` PKs).
 * Only stores `key_prefix` and SHA-256 `key_hash` — plaintext keys are never persisted.
 */
export function buildApiKeysSchemaStatements(
  dialect: SqlDialect = 'sqlite',
  tableName = 'api_keys',
): readonly string[] {
  const table = validateTableName(tableName)
  const pkType = dialect === 'mysql' ? 'VARCHAR(255)' : 'TEXT'
  const accountType = dialect === 'mysql' ? 'VARCHAR(191)' : 'TEXT'
  const hashType = dialect === 'mysql' ? 'VARCHAR(64)' : 'TEXT'
  const prefixType = dialect === 'mysql' ? 'VARCHAR(64)' : 'TEXT'
  const tsType = dialect === 'sqlite' ? 'INTEGER' : 'BIGINT'

  if (dialect === 'mysql') {
    return [
      `CREATE TABLE IF NOT EXISTS ${table} (
  id ${pkType} PRIMARY KEY,
  account_id ${accountType} NOT NULL,
  name TEXT NOT NULL,
  key_prefix ${prefixType} NOT NULL,
  key_hash ${hashType} NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  rate_limit_rpm INTEGER NOT NULL DEFAULT 60,
  expires_at_ms ${tsType},
  revoked_at_ms ${tsType},
  last_used_at_ms ${tsType},
  created_at_ms ${tsType} NOT NULL,
  metadata_json TEXT NOT NULL,
  INDEX idx_${table}_account_id (account_id, created_at_ms),
  INDEX idx_${table}_prefix (key_prefix)
)`,
    ]
  }

  return [
    `CREATE TABLE IF NOT EXISTS ${table} (
  id ${pkType} PRIMARY KEY,
  account_id ${accountType} NOT NULL,
  name TEXT NOT NULL,
  key_prefix ${prefixType} NOT NULL,
  key_hash ${hashType} NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  rate_limit_rpm INTEGER NOT NULL DEFAULT 60,
  expires_at_ms ${tsType},
  revoked_at_ms ${tsType},
  last_used_at_ms ${tsType},
  created_at_ms ${tsType} NOT NULL,
  metadata_json TEXT NOT NULL
)`,
    `CREATE INDEX IF NOT EXISTS idx_${table}_account_id ON ${table}(account_id, created_at_ms)`,
    `CREATE INDEX IF NOT EXISTS idx_${table}_prefix ON ${table}(key_prefix)`,
  ]
}

export const API_KEYS_SQL_SCHEMA: string = buildApiKeysSchemaStatements('sqlite', 'api_keys')
  .map((stmt) => `${stmt};`)
  .join('\n\n')

function parseJsonArrayStrings(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    }
  } catch {
    // ignore malformed JSON
  }
  return []
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // ignore malformed JSON
  }
  return {}
}

function toNullableNumber(val: number | string | bigint | null | undefined): number | null {
  if (val === null || val === undefined) return null
  const n = Number(val)
  return Number.isFinite(n) ? n : null
}

function mapApiKeyRow(row: RawApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    name: row.name ?? '',
    keyPrefix: row.key_prefix,
    maskedKey: `${row.key_prefix}_****`,
    scopes: parseJsonArrayStrings(row.scopes_json),
    rateLimitRpm: Math.max(1, Math.floor(Number(row.rate_limit_rpm) || 60)),
    expiresAtMs: toNullableNumber(row.expires_at_ms),
    revokedAtMs: toNullableNumber(row.revoked_at_ms),
    lastUsedAtMs: toNullableNumber(row.last_used_at_ms),
    createdAtMs: Number(row.created_at_ms),
    metadata: parseJsonObject(row.metadata_json),
  }
}

function normalizeScopes(scopes?: readonly string[]): string[] {
  if (!scopes) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of scopes) {
    const s = typeof raw === 'string' ? raw.trim() : ''
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

function scopeMatches(grantedScopes: readonly string[], required: string): boolean {
  for (const granted of grantedScopes) {
    if (granted === '*' || granted === required) return true
    if (granted.endsWith(':*')) {
      const prefix = granted.slice(0, -1) // keep trailing ':'
      if (required.startsWith(prefix)) return true
    }
  }
  return false
}

function findMissingScopes(
  grantedScopes: readonly string[],
  requiredScopes?: readonly string[],
): string[] {
  if (!requiredScopes || requiredScopes.length === 0) return []
  const missing: string[] = []
  for (const req of requiredScopes) {
    const trimmed = req.trim()
    if (!trimmed) continue
    if (!scopeMatches(grantedScopes, trimmed)) {
      missing.push(trimmed)
    }
  }
  return missing
}

function generateKeyMaterial(environment: ApiKeyEnvironment): {
  id: string
  keyPrefix: string
  plaintextKey: string
} {
  const idBytes = new Uint8Array(12)
  const prefixBytes = new Uint8Array(4)
  const secretBytes = new Uint8Array(24)
  crypto.getRandomValues(idBytes)
  crypto.getRandomValues(prefixBytes)
  crypto.getRandomValues(secretBytes)

  const id = `key_${bytesToHex(idBytes)}`
  const prefixToken = bytesToHex(prefixBytes)
  const secretToken = base64UrlEncodeBytes(secretBytes)
  const keyPrefix = `sk_${environment}_${prefixToken}`
  const plaintextKey = `${keyPrefix}_${secretToken}`

  return { id, keyPrefix, plaintextKey }
}

/**
 * Creates a SQL-backed API key store supporting D1, SQLite, PostgreSQL, and MySQL
 * via `SqlDatabaseAdapter`. Uses WebCrypto SHA-256 + constant-time hash comparison.
 */
export function createApiKeyStore(
  db: ApiKeyDatabaseLike,
  options: ApiKeyStoreOptions = {},
): ApiKeyStore {
  const sql = resolveAdapter(db)
  const table = validateTableName(options.tableName ?? 'api_keys')
  const dialect: SqlDialect = options.dialect ?? sql.dialect ?? 'sqlite'
  const defaultRateLimitRpm = Math.max(1, Math.floor(options.defaultRateLimitRpm ?? 60))
  const now = options.now ?? Date.now

  async function init(): Promise<void> {
    for (const stmt of buildApiKeysSchemaStatements(dialect, table)) {
      await sql.run(stmt)
    }
  }

  async function createKey(input: CreateApiKeyInput): Promise<CreatedApiKey> {
    const accountId = input.accountId?.trim()
    if (!accountId) {
      throw new AisaasError('VALIDATION_ERROR', 'accountId is required to create an API key')
    }
    const environment: ApiKeyEnvironment = input.environment === 'test' ? 'test' : 'live'
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    const scopes = normalizeScopes(input.scopes)
    const rateLimitRpm =
      input.rateLimitRpm !== undefined
        ? Math.max(1, Math.floor(input.rateLimitRpm))
        : defaultRateLimitRpm
    if (!Number.isFinite(rateLimitRpm) || rateLimitRpm <= 0) {
      throw new AisaasError('VALIDATION_ERROR', 'rateLimitRpm must be a positive integer')
    }
    const createdAtMs = input.nowMs ?? now()
    const expiresAtMs =
      input.expiresAtMs !== undefined && input.expiresAtMs !== null
        ? Math.floor(input.expiresAtMs)
        : null
    const metadata =
      input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
        ? input.metadata
        : {}

    const { id, keyPrefix, plaintextKey } = generateKeyMaterial(environment)
    const keyHash = await sha256HexAsync(plaintextKey)

    await sql.run(
      `INSERT INTO ${table} (
         id, account_id, name, key_prefix, key_hash, scopes_json,
         rate_limit_rpm, expires_at_ms, revoked_at_ms, last_used_at_ms,
         created_at_ms, metadata_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      [
        id,
        accountId,
        name,
        keyPrefix,
        keyHash,
        JSON.stringify(scopes),
        rateLimitRpm,
        expiresAtMs,
        createdAtMs,
        JSON.stringify(metadata),
      ],
    )

    const record: ApiKeyRecord = {
      id,
      accountId,
      name,
      keyPrefix,
      maskedKey: `${keyPrefix}_****`,
      scopes,
      rateLimitRpm,
      expiresAtMs,
      revokedAtMs: null,
      lastUsedAtMs: null,
      createdAtMs,
      metadata,
    }

    return { key: record, plaintextKey }
  }

  async function verifyKey(
    plaintextKey: string,
    verifyOpts: VerifyApiKeyOptions = {},
  ): Promise<VerifyApiKeyResult> {
    if (typeof plaintextKey !== 'string') {
      return { ok: false, reason: 'invalid_key' }
    }
    const trimmed = plaintextKey.trim()
    const match = API_KEY_FORMAT_RE.exec(trimmed)
    if (!match) {
      return { ok: false, reason: 'invalid_key' }
    }
    const keyPrefix = match[1]
    const computedHash = await sha256HexAsync(trimmed)

    // Lookup by non-secret prefix and compare every candidate hash in constant time
    const candidates = await sql.query<RawApiKeyRow>(
      `SELECT id, account_id, name, key_prefix, key_hash, scopes_json,
              rate_limit_rpm, expires_at_ms, revoked_at_ms, last_used_at_ms,
              created_at_ms, metadata_json
       FROM ${table}
       WHERE key_prefix = ?`,
      [keyPrefix],
    )

    let matchedRow: RawApiKeyRow | null = null
    for (const row of candidates) {
      if (typeof row.key_hash === 'string' && timingSafeEqualHex(row.key_hash, computedHash)) {
        matchedRow = row
      }
    }

    if (!matchedRow) {
      return { ok: false, reason: 'invalid_key' }
    }

    const record = mapApiKeyRow(matchedRow)
    const nowMs = verifyOpts.nowMs ?? now()

    if (record.revokedAtMs !== null && record.revokedAtMs <= nowMs) {
      return { ok: false, reason: 'revoked', key: record }
    }

    if (record.expiresAtMs !== null && record.expiresAtMs <= nowMs) {
      return { ok: false, reason: 'expired', key: record }
    }

    const missingScopes = findMissingScopes(record.scopes, verifyOpts.requiredScopes)
    if (missingScopes.length > 0) {
      return {
        ok: false,
        reason: 'insufficient_scope',
        key: record,
        missingScopes,
      }
    }

    if (verifyOpts.touchLastUsed !== false) {
      await sql.run(`UPDATE ${table} SET last_used_at_ms = ? WHERE id = ?`, [nowMs, record.id])
      record.lastUsedAtMs = nowMs
    }

    return { ok: true, key: record }
  }

  async function revokeKey(
    keyId: string,
    revokeOpts: RevokeApiKeyOptions = {},
  ): Promise<boolean> {
    const id = keyId?.trim()
    if (!id) return false
    const nowMs = revokeOpts.nowMs ?? now()

    const params: unknown[] = [nowMs, id]
    let where = `WHERE id = ? AND revoked_at_ms IS NULL`
    if (revokeOpts.accountId) {
      where += ` AND account_id = ?`
      params.push(revokeOpts.accountId.trim())
    }

    const res = await sql.run(`UPDATE ${table} SET revoked_at_ms = ? ${where}`, params)
    return res.changes > 0
  }

  async function getKey(keyId: string, accountId?: string): Promise<ApiKeyRecord | null> {
    const id = keyId?.trim()
    if (!id) return null
    const params: unknown[] = [id]
    let where = `WHERE id = ?`
    if (accountId) {
      where += ` AND account_id = ?`
      params.push(accountId.trim())
    }
    const row = await sql.first<RawApiKeyRow>(
      `SELECT id, account_id, name, key_prefix, key_hash, scopes_json,
              rate_limit_rpm, expires_at_ms, revoked_at_ms, last_used_at_ms,
              created_at_ms, metadata_json
       FROM ${table} ${where}`,
      params,
    )
    return row ? mapApiKeyRow(row) : null
  }

  async function rotateKey(
    keyId: string,
    rotateOpts: RotateApiKeyOptions = {},
  ): Promise<RotatedApiKey> {
    const existing = await getKey(keyId, rotateOpts.accountId)
    if (!existing) {
      throw new AisaasError('NOT_FOUND', `API key "${keyId}" not found`)
    }
    const nowMs = rotateOpts.nowMs ?? now()
    if (existing.revokedAtMs !== null) {
      throw new AisaasError('VALIDATION_ERROR', `Cannot rotate revoked API key "${keyId}"`, {
        status: 400,
        details: { reason: 'revoked', keyId: existing.id },
      })
    }
    if (existing.expiresAtMs !== null && existing.expiresAtMs <= nowMs) {
      throw new AisaasError('VALIDATION_ERROR', `Cannot rotate expired API key "${keyId}"`, {
        status: 400,
        details: { reason: 'expired', keyId: existing.id },
      })
    }
    const inferredEnv: ApiKeyEnvironment =
      rotateOpts.environment ??
      (existing.keyPrefix.startsWith('sk_test_') ? 'test' : 'live')

    const created = await createKey({
      accountId: existing.accountId,
      name: rotateOpts.name ?? existing.name,
      scopes: rotateOpts.scopes ?? existing.scopes,
      rateLimitRpm: rotateOpts.rateLimitRpm ?? existing.rateLimitRpm,
      expiresAtMs:
        rotateOpts.expiresAtMs !== undefined ? rotateOpts.expiresAtMs : existing.expiresAtMs,
      metadata: rotateOpts.metadata ?? existing.metadata,
      environment: inferredEnv,
      nowMs,
    })

    const gracePeriodMs = rotateOpts.gracePeriodMs ?? 0
    let previousRevokedAtMs: number | null = existing.revokedAtMs
    let previousExpiresAtMs: number | null = existing.expiresAtMs

    if (gracePeriodMs > 0) {
      const graceExpiry = nowMs + Math.floor(gracePeriodMs)
      previousExpiresAtMs =
        existing.expiresAtMs !== null ? Math.min(existing.expiresAtMs, graceExpiry) : graceExpiry
      await sql.run(`UPDATE ${table} SET expires_at_ms = ? WHERE id = ?`, [
        previousExpiresAtMs,
        existing.id,
      ])
    } else {
      previousRevokedAtMs = nowMs
      await sql.run(
        `UPDATE ${table} SET revoked_at_ms = COALESCE(revoked_at_ms, ?) WHERE id = ?`,
        [nowMs, existing.id],
      )
    }

    return {
      previousKeyId: existing.id,
      key: created.key,
      plaintextKey: created.plaintextKey,
      previousRevokedAtMs,
      previousExpiresAtMs,
    }
  }

  async function listKeys(
    accountId: string,
    listOpts: ListApiKeysOptions = {},
  ): Promise<ApiKeyRecord[]> {
    const cleanAccountId = accountId?.trim()
    if (!cleanAccountId) return []
    const includeRevoked = listOpts.includeRevoked === true
    const where = includeRevoked
      ? `WHERE account_id = ?`
      : `WHERE account_id = ? AND revoked_at_ms IS NULL`
    const rows = await sql.query<RawApiKeyRow>(
      `SELECT id, account_id, name, key_prefix, key_hash, scopes_json,
              rate_limit_rpm, expires_at_ms, revoked_at_ms, last_used_at_ms,
              created_at_ms, metadata_json
       FROM ${table}
       ${where}
       ORDER BY created_at_ms DESC`,
      [cleanAccountId],
    )
    return rows.map(mapApiKeyRow)
  }

  return {
    init,
    createKey,
    verifyKey,
    revokeKey,
    rotateKey,
    listKeys,
    getKey,
  }
}

// ============================================================================
// Metered API Key Middleware (Bearer Auth + DualBucketRateLimiter + Credits)
// ============================================================================

export interface ApiKeyRequestContext {
  request: Request
  apiKey: ApiKeyRecord
  operationId: string
  feature: string
  channel: 'api'
  reservation?: CreditReservation
  rateLimit: {
    limit: number
    remaining: number
  }
}

export interface ApiKeyMeteredUsageEvent {
  channel: 'api'
  accountId: string
  keyId: string
  keyPrefix: string
  feature: string
  operationId: string
  status: number
  ok: boolean
  reservedCredits: number
  settledCredits: number
  refundedCredits: number
  creditsRemaining: number | null
  rateLimitLimit: number
  rateLimitRemaining: number
  latencyMs: number
  errorCode?: string
}

export type ApiKeyMeteredRouteHandler = (
  ctx: ApiKeyRequestContext,
) => Promise<Response> | Response

export interface ApiKeyMeteredMiddlewareOptions {
  store: ApiKeyStore
  /** Optional CreditsLedger for atomic reserve -> commit / failure-refund metering. */
  ledger?: CreditsLedger
  /** Logical feature slug billed & rate-limited (e.g. `'ai.generate'`). */
  feature: string
  /** Scopes required on the API key to invoke this endpoint. */
  requiredScopes?: readonly string[]
  /** Static credit cost or dynamic resolver per request (default: `1` when `ledger` is set). */
  creditCost?: number | ((ctx: ApiKeyRequestContext) => number | Promise<number>)
  /** Optional post-execution actual credit resolver (delta refunded automatically by `withCreditReservation`). */
  resolveActualCredits?: (response: Response, ctx: ApiKeyRequestContext) => number | undefined
  /** Optional shared DualBucketRateLimiter; otherwise a per-RPM DualBucketRateLimiter is managed automatically. */
  rateLimiter?: DualBucketRateLimiter
  /** Rate-limit window length in ms (default: `60_000` for RPM). */
  rateLimitWindowMs?: number
  /** Optional persistent RateLimitBackingStore (KV / Redis) for distributed RPM enforcement. */
  rateLimitBackingStore?: RateLimitBackingStore
  /** Refund reserved credits when downstream handler returns HTTP 5xx (default: `true`). */
  refundOnServerError?: boolean
  /** Custom API key extractor (default: `Authorization: Bearer <key>`, fallback `X-API-Key`). */
  extractApiKey?: (request: Request) => string | null
  /** Custom idempotent operationId extractor (default: `Idempotency-Key` / `X-Operation-Id` or UUID). */
  extractOperationId?: (request: Request) => string | null
  /** Optional attribution / telemetry callback always tagged with `channel: 'api'`. */
  onUsage?: (event: ApiKeyMeteredUsageEvent) => void | Promise<void>
  now?: () => number
}

export interface ApiKeyMeteredMiddleware {
  (request: Request, handler: ApiKeyMeteredRouteHandler): Promise<Response>
  handle(request: Request, handler: ApiKeyMeteredRouteHandler): Promise<Response>
  wrap(handler: ApiKeyMeteredRouteHandler): (request: Request) => Promise<Response>
}

class ServerErrorResponseAbort extends Error {
  constructor(readonly response: Response) {
    super(`handler_returned_5xx_${response.status}`)
    this.name = 'ServerErrorResponseAbort'
  }
}

function defaultExtractApiKey(request: Request): string | null {
  const auth = request.headers.get('authorization')
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
    if (match && match[1].trim().length > 0) {
      return match[1].trim()
    }
  }
  const alt = request.headers.get('x-api-key')?.trim()
  return alt && alt.length > 0 ? alt : null
}

function defaultExtractOperationId(request: Request): string {
  const idem =
    request.headers.get('idempotency-key')?.trim() ||
    request.headers.get('x-operation-id')?.trim()
  if (idem) return idem
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `apiop_${crypto.randomUUID()}`
    }
  } catch {
    // fallback
  }
  return `apiop_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

function jsonErrorResponse(
  status: number,
  code: string,
  message: string,
  extraHeaders: Record<string, string> = {},
  extraBody: Record<string, unknown> = {},
): Response {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    ...extraHeaders,
  })
  return new Response(
    JSON.stringify({
      error: {
        code,
        message,
        ...extraBody,
      },
    }),
    { status, headers },
  )
}

function withAppendedHeaders(response: Response, extra: Record<string, string>): Response {
  const headers = new Headers(response.headers)
  for (const [k, v] of Object.entries(extra)) {
    headers.set(k, v)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * One-stop metered API gateway middleware:
 * 1. Authenticates Bearer API key with constant-time SHA-256 verification + expiry/revocation/scope checks
 * 2. Enforces per-key RPM rate limits via `DualBucketRateLimiter`
 * 3. Reserves & settles credits atomically via `withCreditReservation` (auto-refunds on exceptions & 5xx)
 * 4. Injects standard `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-Credits-Remaining` headers
 * 5. Fires `onUsage` attribution callback with `channel: 'api'`
 */
export function createApiKeyMeteredMiddleware(
  opts: ApiKeyMeteredMiddlewareOptions,
): ApiKeyMeteredMiddleware {
  const now = opts.now ?? Date.now
  const rateLimitWindowMs = Math.max(1000, Math.floor(opts.rateLimitWindowMs ?? 60_000))
  const refundOnServerError = opts.refundOnServerError !== false
  const extractApiKey = opts.extractApiKey ?? defaultExtractApiKey
  const extractOperationId = opts.extractOperationId ?? defaultExtractOperationId
  const limitersByRpm = new Map<number, DualBucketRateLimiter>()

  function getLimiterForRpm(rpm: number): DualBucketRateLimiter {
    if (opts.rateLimiter) return opts.rateLimiter
    const safeRpm = Math.max(1, Math.floor(rpm))
    let limiter = limitersByRpm.get(safeRpm)
    if (!limiter) {
      limiter = new DualBucketRateLimiter({
        windowMs: rateLimitWindowMs,
        maxAttempts: safeRpm,
        maxDeliveries: safeRpm,
        now,
        backingStore: opts.rateLimitBackingStore,
      })
      limitersByRpm.set(safeRpm, limiter)
    }
    return limiter
  }

  async function emitUsage(event: ApiKeyMeteredUsageEvent): Promise<void> {
    if (!opts.onUsage) return
    try {
      await opts.onUsage(event)
    } catch {
      // telemetry/attribution callbacks must never break API responses
    }
  }

  async function handle(
    request: Request,
    handler: ApiKeyMeteredRouteHandler,
  ): Promise<Response> {
    const startedAt = now()
    const rawKey = extractApiKey(request)
    if (!rawKey) {
      return jsonErrorResponse(401, 'missing_api_key', 'Missing Bearer API key')
    }

    const verified = await opts.store.verifyKey(rawKey, {
      requiredScopes: opts.requiredScopes,
      nowMs: startedAt,
    })

    if (!verified.ok) {
      if (verified.reason === 'insufficient_scope') {
        return jsonErrorResponse(
          403,
          'insufficient_scope',
          'API key does not have required scopes',
          {},
          { missing_scopes: verified.missingScopes ?? [] },
        )
      }
      const message =
        verified.reason === 'revoked'
          ? 'API key has been revoked'
          : verified.reason === 'expired'
            ? 'API key has expired'
            : 'Invalid API key'
      return jsonErrorResponse(401, verified.reason, message)
    }

    const apiKey = verified.key
    const operationId = extractOperationId(request) ?? defaultExtractOperationId(request)
    const rateLimitLimit = apiKey.rateLimitRpm
    const limiter = getLimiterForRpm(rateLimitLimit)
    const subjectKey = `apikey:${apiKey.id}`

    let rateLimitRemaining = rateLimitLimit
    try {
      const snap = await limiter.recordAttemptAsync(subjectKey, opts.feature)
      rateLimitRemaining = snap.remainingAttempts
    } catch (err) {
      const code = (err as { code?: string } | null)?.code
      if (code === 'RATE_LIMITED') {
        const retryAfterSec = Math.max(1, Math.ceil(rateLimitWindowMs / 1000))
        await emitUsage({
          channel: 'api',
          accountId: apiKey.accountId,
          keyId: apiKey.id,
          keyPrefix: apiKey.keyPrefix,
          feature: opts.feature,
          operationId,
          status: 429,
          ok: false,
          reservedCredits: 0,
          settledCredits: 0,
          refundedCredits: 0,
          creditsRemaining: null,
          rateLimitLimit,
          rateLimitRemaining: 0,
          latencyMs: Math.max(0, now() - startedAt),
          errorCode: 'rate_limited',
        })
        return jsonErrorResponse(
          429,
          'rate_limited',
          `Rate limit exceeded (${rateLimitLimit} requests per window)`,
          {
            'X-RateLimit-Limit': String(rateLimitLimit),
            'X-RateLimit-Remaining': '0',
            'Retry-After': String(retryAfterSec),
          },
        )
      }
      throw err
    }

    const baseCtx: ApiKeyRequestContext = {
      request,
      apiKey,
      operationId,
      feature: opts.feature,
      channel: 'api',
      rateLimit: {
        limit: rateLimitLimit,
        remaining: rateLimitRemaining,
      },
    }

    const resolvedCostRaw =
      opts.ledger
        ? typeof opts.creditCost === 'function'
          ? await opts.creditCost(baseCtx)
          : (opts.creditCost ?? 1)
        : 0
    const creditCost = Number.isFinite(resolvedCostRaw) ? Math.max(0, Math.floor(resolvedCostRaw)) : 0

    // No credits metering required (either no ledger or zero-cost endpoint)
    if (!opts.ledger || creditCost === 0) {
      let response: Response
      try {
        response = await handler(baseCtx)
      } catch (err) {
        await emitUsage({
          channel: 'api',
          accountId: apiKey.accountId,
          keyId: apiKey.id,
          keyPrefix: apiKey.keyPrefix,
          feature: opts.feature,
          operationId,
          status: 500,
          ok: false,
          reservedCredits: 0,
          settledCredits: 0,
          refundedCredits: 0,
          creditsRemaining: opts.ledger
            ? (await opts.ledger.getBalance(apiKey.accountId, now())).available
            : null,
          rateLimitLimit,
          rateLimitRemaining,
          latencyMs: Math.max(0, now() - startedAt),
          errorCode: err instanceof Error ? err.message : 'handler_error',
        })
        throw err
      }

      const headersToAdd: Record<string, string> = {
        'X-RateLimit-Limit': String(rateLimitLimit),
        'X-RateLimit-Remaining': String(rateLimitRemaining),
      }
      let creditsRemaining: number | null = null
      if (opts.ledger) {
        creditsRemaining = (await opts.ledger.getBalance(apiKey.accountId, now())).available
        headersToAdd['X-Credits-Remaining'] = String(creditsRemaining)
      }

      await emitUsage({
        channel: 'api',
        accountId: apiKey.accountId,
        keyId: apiKey.id,
        keyPrefix: apiKey.keyPrefix,
        feature: opts.feature,
        operationId,
        status: response.status,
        ok: response.status < 400,
        reservedCredits: 0,
        settledCredits: 0,
        refundedCredits: 0,
        creditsRemaining,
        rateLimitLimit,
        rateLimitRemaining,
        latencyMs: Math.max(0, now() - startedAt),
      })

      return withAppendedHeaders(response, headersToAdd)
    }

    // Metered credits path via atomic withCreditReservation.
    // Namespace operationId by accountId to isolate Idempotency-Key across tenants.
    const scopedOperationId = `${apiKey.accountId}:${operationId}`
    try {
      const metered = await withCreditReservation<Response>(
        opts.ledger,
        {
          operationId: scopedOperationId,
          accountId: apiKey.accountId,
          feature: opts.feature,
          amount: creditCost,
          nowMs: startedAt,
          commitMetadata: {
            channel: 'api',
            api_key_id: apiKey.id,
            key_prefix: apiKey.keyPrefix,
          },
          resolveActualAmount: opts.resolveActualCredits
            ? (res) => opts.resolveActualCredits!(res, baseCtx)
            : undefined,
        },
        async (reservation) => {
          const ctxWithReservation: ApiKeyRequestContext = {
            ...baseCtx,
            reservation,
          }
          const res = await handler(ctxWithReservation)
          if (refundOnServerError && res.status >= 500) {
            throw new ServerErrorResponseAbort(res)
          }
          return res
        },
      )

      const creditsRemaining = metered.commit.balanceAfter
      const finalResponse = withAppendedHeaders(metered.result, {
        'X-RateLimit-Limit': String(rateLimitLimit),
        'X-RateLimit-Remaining': String(rateLimitRemaining),
        'X-Credits-Remaining': String(creditsRemaining),
      })

      await emitUsage({
        channel: 'api',
        accountId: apiKey.accountId,
        keyId: apiKey.id,
        keyPrefix: apiKey.keyPrefix,
        feature: opts.feature,
        operationId,
        status: finalResponse.status,
        ok: finalResponse.status < 400,
        reservedCredits: creditCost,
        settledCredits: metered.commit.settledAmount,
        refundedCredits: metered.commit.refundedReserveAmount,
        creditsRemaining,
        rateLimitLimit,
        rateLimitRemaining,
        latencyMs: Math.max(0, now() - startedAt),
      })

      return finalResponse
    } catch (err) {
      // 1. Downstream returned HTTP 5xx -> reservation already released cleanly
      if (err instanceof ServerErrorResponseAbort) {
        const balanceAfter = (await opts.ledger.getBalance(apiKey.accountId, now())).available
        await emitUsage({
          channel: 'api',
          accountId: apiKey.accountId,
          keyId: apiKey.id,
          keyPrefix: apiKey.keyPrefix,
          feature: opts.feature,
          operationId,
          status: err.response.status,
          ok: false,
          reservedCredits: creditCost,
          settledCredits: 0,
          refundedCredits: creditCost,
          creditsRemaining: balanceAfter,
          rateLimitLimit,
          rateLimitRemaining,
          latencyMs: Math.max(0, now() - startedAt),
          errorCode: `http_${err.response.status}`,
        })
        return withAppendedHeaders(err.response, {
          'X-RateLimit-Limit': String(rateLimitLimit),
          'X-RateLimit-Remaining': String(rateLimitRemaining),
          'X-Credits-Remaining': String(balanceAfter),
        })
      }

      // 2. Insufficient credits -> return 402 Payment Required
      const code = (err as { code?: string } | null)?.code
      if (
        code === 'QUOTA_EXCEEDED' ||
        code === 'INSUFFICIENT_CREDITS' ||
        code === 'insufficient_credits'
      ) {
        const balance = await opts.ledger.getBalance(apiKey.accountId, now())
        await emitUsage({
          channel: 'api',
          accountId: apiKey.accountId,
          keyId: apiKey.id,
          keyPrefix: apiKey.keyPrefix,
          feature: opts.feature,
          operationId,
          status: 402,
          ok: false,
          reservedCredits: 0,
          settledCredits: 0,
          refundedCredits: 0,
          creditsRemaining: balance.available,
          rateLimitLimit,
          rateLimitRemaining,
          latencyMs: Math.max(0, now() - startedAt),
          errorCode: 'insufficient_credits',
        })
        return jsonErrorResponse(
          402,
          'insufficient_credits',
          `Insufficient credits (required: ${creditCost}, available: ${balance.available})`,
          {
            'X-RateLimit-Limit': String(rateLimitLimit),
            'X-RateLimit-Remaining': String(rateLimitRemaining),
            'X-Credits-Remaining': String(balance.available),
          },
          {
            required: creditCost,
            available: balance.available,
          },
        )
      }

      // 2b. Idempotency conflict -> return structured 409 without falsely reporting refundedCredits
      if (code === 'IDEMPOTENCY_CONFLICT' || code === 'idempotency_conflict') {
        const balance = await opts.ledger.getBalance(apiKey.accountId, now())
        await emitUsage({
          channel: 'api',
          accountId: apiKey.accountId,
          keyId: apiKey.id,
          keyPrefix: apiKey.keyPrefix,
          feature: opts.feature,
          operationId,
          status: 409,
          ok: false,
          reservedCredits: 0,
          settledCredits: 0,
          refundedCredits: 0,
          creditsRemaining: balance.available,
          rateLimitLimit,
          rateLimitRemaining,
          latencyMs: Math.max(0, now() - startedAt),
          errorCode: 'idempotency_conflict',
        })
        return jsonErrorResponse(
          409,
          'idempotency_conflict',
          err instanceof Error && err.message
            ? err.message
            : 'Idempotency key conflict: operation already exists with different parameters',
          {
            'X-RateLimit-Limit': String(rateLimitLimit),
            'X-RateLimit-Remaining': String(rateLimitRemaining),
            'X-Credits-Remaining': String(balance.available),
          },
          {
            operation_id: operationId,
          },
        )
      }

      // 3. Downstream threw an exception -> reservation already released cleanly by withCreditReservation
      const balanceAfter = (await opts.ledger.getBalance(apiKey.accountId, now())).available
      await emitUsage({
        channel: 'api',
        accountId: apiKey.accountId,
        keyId: apiKey.id,
        keyPrefix: apiKey.keyPrefix,
        feature: opts.feature,
        operationId,
        status: 500,
        ok: false,
        reservedCredits: creditCost,
        settledCredits: 0,
        refundedCredits: creditCost,
        creditsRemaining: balanceAfter,
        rateLimitLimit,
        rateLimitRemaining,
        latencyMs: Math.max(0, now() - startedAt),
        errorCode: err instanceof Error ? err.message : 'execution_failed',
      })
      throw err
    }
  }

  const fn = ((request: Request, handler: ApiKeyMeteredRouteHandler) =>
    handle(request, handler)) as ApiKeyMeteredMiddleware
  fn.handle = handle
  fn.wrap = (handler: ApiKeyMeteredRouteHandler) => (request: Request) => handle(request, handler)
  return fn
}
