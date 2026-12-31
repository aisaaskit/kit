import { AisaasError } from '@aisaaskit/core'
import { z } from 'zod'
import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type SqlDatabaseAdapter,
  type SqlDialect,
} from './adapters.js'
import { base64UrlEncodeBytes, sha256HexAsync } from './_crypto.js'
import type { HonoContextLike } from './http.js'

/**
 * `@aisaaskit/kit/share-artifact` — D1-backed B2B shareable artifact & client
 * approval workflow primitive (e.g. client mockup approval links, shareable
 * audit reports `/r/<token>`).
 *
 * Security & privacy design:
 * - Generates high-entropy base64url tokens (192-bit default) and stores only the
 *   SHA-256 `token_hash` in SQL (raw token is returned once on creation).
 * - Sets `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`, and
 *   `X-Content-Type-Options: nosniff` on all API responses.
 * - Strict Zod validation + HTML escaping helper for safe client rendering.
 */

export const SHARE_ARTIFACT_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'changes_requested',
  'expired',
] as const

export type ShareArtifactStatus = (typeof SHARE_ARTIFACT_STATUSES)[number]

export const SHARE_ARTIFACT_REVIEW_DECISIONS = ['approved', 'changes_requested'] as const

export type ShareArtifactReviewDecision = (typeof SHARE_ARTIFACT_REVIEW_DECISIONS)[number]

export const DEFAULT_SHARE_REDACT_KEYS = [
  'email',
  'token',
  'secret',
  'password',
  'apiKey',
  'api_key',
  'authorization',
  'cookie',
  'phone',
  'ssn',
  'ip',
  'ipAddress',
  'ip_address',
  'accessToken',
  'refreshToken',
  'privateKey',
] as const

export interface SharePayloadRedactionOptions {
  redactKeys?: readonly string[]
  replacement?: string
  customRedactor?: (key: string, value: unknown, path: string) => unknown
}

export const SHARE_VIRAL_EVENT_NAMES = [
  'share_created',
  'share_opened',
  'peer_first_value',
] as const

export type ShareViralEventName = (typeof SHARE_VIRAL_EVENT_NAMES)[number]

export type ShareViralTelemetryEvent =
  | {
      eventName: 'share_created'
      artifactId: string
      kind: string
      whiteLabel: boolean
      createdBy?: string | null
    }
  | {
      eventName: 'share_opened'
      artifactId: string
      kind: string
      isPeer: boolean
      viewCount: number
      viewerId: string | null
    }
  | {
      eventName: 'peer_first_value'
      shareId: string
      isPeer: boolean
      ref: string
      utmSource?: string | null
      utmMedium?: string | null
      toolId?: string
      metadata?: Record<string, unknown>
    }

export interface ShareAttribution {
  ref: string
  shareId: string
  utmSource: string | null
  utmMedium: string | null
}

export interface ShareArtifactMetric {
  label: string
  value: string
}

export interface ShareArtifactExtractedSummary {
  headline: string
  verdict: string | null
  score: number | null
  scoreLabel: string | null
  summary: string
  metrics: ShareArtifactMetric[]
  highlights: string[]
  targetUrl?: string
}

export interface ShareArtifactBrandingOptions {
  siteName?: string
  hubName?: string
  brandTagline?: string
  accentColor?: string
  ctaLabel?: string
  ctaUrl?: string
  baseOrigin?: string
  /**
   * Optional subtle secondary footer link to the AISaaSKit Hub / Persona Hub.
   * Only rendered when non-white-label (`whiteLabel !== true`), keeping the primary CTA on-domain.
   */
  hubUrl?: string
  /** Custom label for the subtle Hub footer link (default: `'Built with AISaaSKit · Explore more tools'`). */
  hubCtaLabel?: string
}

export interface ReportsIndexItem {
  id: string
  title: string
  url: string
  slug?: string
  kind?: string
  summary?: string
  target_domain?: string
  score?: number | null
  verdict?: string | null
  og_image_url?: string
  published_at?: string
  updated_at?: string
  tags: string[]
}

export interface ReportsIndexItemInput {
  id: string
  title: string
  url: string
  slug?: string
  kind?: string
  summary?: string
  targetDomain?: string
  target_domain?: string
  score?: number | null
  verdict?: string | null
  ogImageUrl?: string
  og_image_url?: string
  publishedAt?: string
  published_at?: string
  updatedAt?: string
  updated_at?: string
  tags?: readonly string[]
}

export interface BuildReportsIndexOptions {
  projectId?: string
  siteName?: string
  baseOrigin?: string
  generatedAt?: Date | string
  limit?: number
}

export interface ReportsIndexPayload {
  schema_version: 1
  generated_at: string
  site?: {
    project_id?: string
    name?: string
    origin?: string
  }
  count: number
  reports: ReportsIndexItem[]
}

export interface RenderShareArtifactHtmlOptions extends ShareArtifactBrandingOptions {
  token: string
  publicBasePath?: string
  ogImageUrl?: string
}

export type ShareArtifactDatabaseLike = D1DatabaseLike | SqlDatabaseAdapter

export interface ShareArtifactReviewRecord {
  id: string
  artifactId: string
  decision: ShareArtifactReviewDecision
  reviewerName: string
  reviewerEmail: string | null
  comment: string | null
  createdAt: string
}

export interface ShareArtifactRecord {
  id: string
  kind: string
  title: string
  payload: Record<string, unknown>
  whiteLabel: boolean
  status: ShareArtifactStatus
  expiresAt: string | null
  createdBy: string | null
  viewCount: number
  revokedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface ShareArtifactWithReviews extends ShareArtifactRecord {
  reviews: ShareArtifactReviewRecord[]
}

export interface CreateShareArtifactInput {
  id?: string
  kind: string
  title: string
  payload: Record<string, unknown>
  whiteLabel?: boolean
  status?: 'draft' | 'pending_approval'
  /** Relative expiration in seconds (ignored when `expiresAt` is provided). Defaults to 30 days. Set `null` for non-expiring. */
  ttlSec?: number | null
  /** Explicit ISO-8601 expiration timestamp, or `null` for non-expiring. */
  expiresAt?: string | null
  createdBy?: string | null
  /** Optional sensitive-key redaction before persisting payload (default `false`). */
  redact?: boolean | SharePayloadRedactionOptions
  now?: Date | string
}

export interface CreatedShareArtifact {
  artifact: ShareArtifactWithReviews
  /** High-entropy unguessable share token (only returned once at creation time). */
  token: string
}

export interface GetShareArtifactOptions {
  /** Increment `view_count` when reading an active artifact (default `true`). */
  incrementView?: boolean
  /** Return expired artifacts with `status: 'expired'` instead of `null` (default `true`). */
  includeExpired?: boolean
  /** Return revoked artifacts instead of `null` (default `false`). */
  includeRevoked?: boolean
  now?: Date | string
}

export interface RecordShareArtifactReviewInput {
  token: string
  decision: ShareArtifactReviewDecision
  reviewerName: string
  reviewerEmail?: string | null
  comment?: string | null
  now?: Date | string
}

export interface RecordShareArtifactReviewResult {
  review: ShareArtifactReviewRecord
  artifact: ShareArtifactWithReviews
}

export type RevokeShareArtifactTarget =
  | string
  | {
      id?: string
      token?: string
      createdBy?: string
      now?: Date | string
    }

export interface PurgeExpiredShareArtifactsOptions {
  now?: Date | string
  /** Also purge explicitly revoked artifacts (default `true`). */
  includeRevoked?: boolean
}

export interface ShareArtifactStoreOptions {
  /** Default TTL in seconds when neither `ttlSec` nor `expiresAt` is specified (default: 30 days). */
  defaultTtlSec?: number
  /** Maximum serialized `payload_json` size in bytes (default: 256 KiB). */
  maxPayloadBytes?: number
  /** Token entropy in random bytes before base64url encoding (clamped to `[16, 96]`, default: 24 -> 32 chars). */
  tokenBytes?: number
  /** Allow additional reviews after an artifact reaches terminal `approved` status (default: `false`). */
  allowReReview?: boolean
  /** Maximum number of reviews permitted per artifact (default: `100`). */
  maxReviewsPerArtifact?: number
  /** Default sensitive-key redaction policy for `store.create()` (default `false`). */
  redact?: boolean | SharePayloadRedactionOptions
}

export interface ShareArtifactStore {
  create(input: CreateShareArtifactInput): Promise<CreatedShareArtifact>
  getByToken(token: string, options?: GetShareArtifactOptions): Promise<ShareArtifactWithReviews | null>
  getById(id: string, options?: { now?: Date | string }): Promise<ShareArtifactWithReviews | null>
  recordReview(input: RecordShareArtifactReviewInput): Promise<RecordShareArtifactReviewResult>
  revoke(target: RevokeShareArtifactTarget): Promise<{ revoked: boolean }>
  purgeExpired(options?: PurgeExpiredShareArtifactsOptions): Promise<{ deletedCount: number }>
}

export interface ShareArtifactCreateAuthDecision {
  allowed: boolean
  createdBy?: string | null
  /** Optional per-caller override to allow or deny `whiteLabel: true`. */
  allowWhiteLabel?: boolean
  status?: number
  message?: string
}

export interface ShareArtifactRevokeAuthDecision {
  allowed: boolean
  createdBy?: string | null
  status?: number
  message?: string
}

export interface CreateShareArtifactRoutesOptions<TRuntime = unknown> {
  /** Static DB handle or per-request resolver (e.g. `(env) => env.DB`). */
  db: ShareArtifactDatabaseLike | ((runtime: TRuntime, request: Request) => ShareArtifactDatabaseLike)
  /** Store configuration options. */
  storeOptions?: ShareArtifactStoreOptions
  /** Route prefix (default `'/api/share'`). */
  basePath?: string
  /** Optional public read-only snapshot prefix (e.g. `'/s'` or `'/r'`). When set, mounts `GET <publicBasePath>/:token` and `GET <publicBasePath>/:token/og.svg`. */
  publicBasePath?: string
  /** Branding & viral footer CTA options used for public snapshot HTML and OG SVG rendering. */
  publicBranding?: ShareArtifactBrandingOptions
  /** Optional sensitive-key redaction applied before persisting payloads on `POST <basePath>` (default `false`). */
  redact?: boolean | SharePayloadRedactionOptions
  /** Optional public URL builder or base origin used to attach `shareUrl` to `POST /api/share` responses. */
  buildShareUrl?: (token: string, artifact: ShareArtifactRecord, request: Request) => string
  /** Auth hook invoked before `POST /api/share`. Required unless `allowAnonymousCreate: true` is explicitly set. */
  authorizeCreate?: (
    request: Request,
    runtime: TRuntime,
  ) =>
    | Promise<ShareArtifactCreateAuthDecision | null | undefined>
    | ShareArtifactCreateAuthDecision
    | null
    | undefined
  /** Auth hook invoked before `DELETE <basePath>/:token` or `POST <basePath>/:token/revoke`. Fails closed with HTTP 403 `revoke_authorization_required` when omitted. */
  authorizeRevoke?: (
    request: Request,
    token: string,
    runtime: TRuntime,
  ) =>
    | Promise<ShareArtifactRevokeAuthDecision | null | undefined>
    | ShareArtifactRevokeAuthDecision
    | null
    | undefined
  /** Optional viewer resolver used to compute `isPeer` on `share_opened` viral telemetry events (falls back to `x-visitor-id` header). */
  resolveViewerId?: (
    request: Request,
    runtime: TRuntime,
  ) => Promise<string | null | undefined> | string | null | undefined
  /** Best-effort viral telemetry hook (`share_created`, `share_opened`). Errors are caught so responses never fail. */
  onViralEvent?: (event: ShareViralTelemetryEvent) => void | Promise<void>
  /**
   * Explicitly allow unauthenticated `POST /api/share` creation when `authorizeCreate` is omitted.
   * Defaults to `false` (fail-closed: returns HTTP 403 `create_authorization_required`).
   */
  allowAnonymousCreate?: boolean
  /** Route-level policy for allowing `whiteLabel: true` on `POST /api/share` (default `true`). */
  allowWhiteLabel?: boolean
  /** Optional route-level maximum TTL in seconds enforced on `POST /api/share` (blocks longer `ttlSec`, `expiresAt`, or non-expiring `null`). */
  maxTtlSec?: number
  /** Include `reviewerEmail` on public GET/review responses (default `false`: stripped to prevent PII leakage). */
  exposeReviewerEmail?: boolean
  /** Maximum JSON body bytes accepted by routes (default: 256 KiB). */
  maxBodyBytes?: number
  /** Whether to sanitize string fields with HTML escaping in GET response (`escapedTitle`, `escapedComments` helper is always available; default `false` leaves raw JSON clean while providing `escapeShareHtml`). */
  escapeResponseText?: boolean
}

export interface ShareArtifactHonoContextLike<TRuntime = unknown>
  extends HonoContextLike<TRuntime> {
  req: {
    raw: Request
    param?: (name: string) => string | undefined
  }
}

export interface ShareArtifactHonoAppLike<TRuntime = unknown> {
  post(
    path: string,
    handler: (c: ShareArtifactHonoContextLike<TRuntime>) => Response | Promise<Response>,
  ): unknown
  get(
    path: string,
    handler: (c: ShareArtifactHonoContextLike<TRuntime>) => Response | Promise<Response>,
  ): unknown
  delete?(
    path: string,
    handler: (c: ShareArtifactHonoContextLike<TRuntime>) => Response | Promise<Response>,
  ): unknown
}

export interface ShareArtifactRoutes<TRuntime = unknown> {
  basePath: string
  publicBasePath?: string
  handleCreate(request: Request, runtime?: TRuntime): Promise<Response>
  handleGet(request: Request, token: string, runtime?: TRuntime): Promise<Response>
  handleReview(request: Request, token: string, runtime?: TRuntime): Promise<Response>
  handleRevoke(request: Request, token: string, runtime?: TRuntime): Promise<Response>
  handlePublicView(request: Request, token: string, runtime?: TRuntime): Promise<Response>
  handleOgImage(request: Request, token: string, runtime?: TRuntime): Promise<Response>
  /** Framework-agnostic Fetch dispatcher matching API routes and optional public snapshot/OG routes. Returns `null` if unmatched. */
  handleRequest(request: Request, runtime?: TRuntime): Promise<Response | null>
  /** Mounts share artifact routes on a Hono-compatible app. */
  mount(app: ShareArtifactHonoAppLike<TRuntime>): void
}

interface RawShareArtifactRow {
  id: string
  token_hash: string
  kind: string
  title: string
  payload_json: string
  white_label: number | boolean
  status: ShareArtifactStatus
  expires_at: string | null
  created_by: string | null
  view_count: number
  revoked_at: string | null
  created_at: string
  updated_at: string
}

interface RawShareArtifactReviewRow {
  id: string
  artifact_id: string
  decision: ShareArtifactReviewDecision
  reviewer_name: string
  reviewer_email: string | null
  comment: string | null
  created_at: string
}

const DEFAULT_TTL_SEC = 30 * 24 * 60 * 60
const DEFAULT_MAX_PAYLOAD_BYTES = 256 * 1024
export const DEFAULT_MAX_REVIEWS_PER_ARTIFACT = 100
const MIN_TOKEN_BYTES = 16
const MAX_TOKEN_BYTES = 96
const TOKEN_FORMAT_RE = /^[A-Za-z0-9_-]{16,128}$/
const textEncoder = new TextEncoder()

/**
 * Builds idempotent DDL statements for `share_artifacts` and `share_artifact_reviews`.
 */
export function buildShareArtifactsSchemaStatements(
  dialect: SqlDialect = 'sqlite',
): readonly string[] {
  const pkType = dialect === 'mysql' ? 'VARCHAR(128)' : 'TEXT'
  const hashType = dialect === 'mysql' ? 'VARCHAR(64)' : 'TEXT'
  const shortType = dialect === 'mysql' ? 'VARCHAR(64)' : 'TEXT'
  const payloadColumnDef =
    dialect === 'mysql' ? 'TEXT NOT NULL' : "TEXT NOT NULL DEFAULT '{}'"
  return [
    `CREATE TABLE IF NOT EXISTS share_artifacts (
  id ${pkType} PRIMARY KEY,
  token_hash ${hashType} NOT NULL UNIQUE,
  kind ${shortType} NOT NULL,
  title TEXT NOT NULL,
  payload_json ${payloadColumnDef},
  white_label INTEGER NOT NULL DEFAULT 0,
  status ${shortType} NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('draft', 'pending_approval', 'approved', 'changes_requested', 'expired')),
  expires_at ${shortType},
  created_by ${pkType},
  view_count INTEGER NOT NULL DEFAULT 0,
  revoked_at ${shortType},
  created_at ${shortType} NOT NULL,
  updated_at ${shortType} NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS share_artifact_reviews (
  id ${pkType} PRIMARY KEY,
  artifact_id ${pkType} NOT NULL,
  decision ${shortType} NOT NULL CHECK (decision IN ('approved', 'changes_requested')),
  reviewer_name TEXT NOT NULL,
  reviewer_email TEXT,
  comment TEXT,
  created_at ${shortType} NOT NULL,
  FOREIGN KEY (artifact_id) REFERENCES share_artifacts(id) ON DELETE CASCADE
)`,
    `CREATE INDEX IF NOT EXISTS idx_share_artifacts_status_expires ON share_artifacts(status, expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_share_artifacts_expires_at ON share_artifacts(expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_share_artifacts_created_by ON share_artifacts(created_by, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_share_artifact_reviews_artifact ON share_artifact_reviews(artifact_id, created_at)`,
  ]
}

export const SHARE_ARTIFACTS_MIGRATION_SQL: string = buildShareArtifactsSchemaStatements('sqlite')
  .map((stmt) => `${stmt};`)
  .join('\n\n')

export const createShareArtifactInputSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  kind: z
    .string()
    .trim()
    .min(1, 'kind is required')
    .max(64)
    .regex(/^[a-zA-Z0-9._:-]+$/, 'kind must use alphanumeric, ., _, :, or - characters'),
  title: z.string().trim().min(1, 'title is required').max(200),
  payload: z.record(z.unknown()),
  whiteLabel: z.boolean().optional(),
  status: z.enum(['draft', 'pending_approval']).optional(),
  ttlSec: z
    .number()
    .int()
    .min(60)
    .max(365 * 24 * 60 * 60)
    .nullable()
    .optional(),
  expiresAt: z
    .string()
    .datetime({ offset: true })
    .nullable()
    .optional(),
  createdBy: z.string().trim().min(1).max(128).nullable().optional(),
})

export const createShareArtifactHttpInputSchema = createShareArtifactInputSchema.omit({
  id: true,
  createdBy: true,
})

export const recordShareReviewInputSchema = z.object({
  decision: z.enum(SHARE_ARTIFACT_REVIEW_DECISIONS),
  reviewerName: z.string().trim().min(1, 'reviewerName is required').max(120),
  reviewerEmail: z
    .string()
    .trim()
    .email('Invalid reviewerEmail')
    .max(254)
    .optional()
    .nullable()
    .or(z.literal('')),
  comment: z.string().trim().max(4000).optional().nullable(),
})

/**
 * Escapes untrusted text for safe insertion into HTML/SVG templates.
 */
export function escapeShareHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      case "'":
        return '&#39;'
      default:
        return ch
    }
  })
}

/**
 * Recursively redacts sensitive keys (case-insensitive) from a share artifact payload
 * without mutating the original object.
 */
export function redactSharePayload<T extends Record<string, unknown> = Record<string, unknown>>(
  payload: T,
  opts: SharePayloadRedactionOptions = {},
): T {
  const keys = opts.redactKeys ?? DEFAULT_SHARE_REDACT_KEYS
  const redactKeySet = new Set(keys.map((k) => k.toLowerCase()))
  const replacement = opts.replacement ?? '[REDACTED]'
  const customRedactor = opts.customRedactor
  const seen = new WeakSet<object>()

  function walk(value: unknown, path: string): unknown {
    if (value === null || value === undefined || typeof value !== 'object') {
      return value
    }
    if (seen.has(value)) {
      return '[CIRCULAR]'
    }
    seen.add(value)

    if (Array.isArray(value)) {
      return value.map((item, idx) => walk(item, `${path}[${idx}]`))
    }

    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = path ? `${path}.${k}` : k
      if (redactKeySet.has(k.toLowerCase())) {
        out[k] = replacement
        continue
      }
      const recursed = walk(v, nextPath)
      out[k] = customRedactor ? customRedactor(k, recursed, nextPath) : recursed
    }
    return out
  }

  return walk(payload, '') as T
}

function readFirstString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const k of keys) {
    const val = obj[k]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
  }
  return null
}

function readFirstNumber(obj: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const k of keys) {
    const val = obj[k]
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val
    }
  }
  return null
}

function normalizeSafeTargetUrl(raw: string | null): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return trimmed
      }
      return undefined
    } catch {
      return undefined
    }
  }
  if (/^[a-z0-9.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(trimmed)) {
    return trimmed
  }
  return undefined
}

/**
 * Extracts normalized headline, verdict, score, summary, metrics, and highlights
 * from a share artifact for public read-only snapshot & OG card rendering.
 */
export function extractShareArtifactSummary(
  artifact: Pick<ShareArtifactRecord, 'title' | 'kind' | 'status' | 'payload'>,
): ShareArtifactExtractedSummary {
  const payload = artifact.payload ?? {}
  const score = readFirstNumber(payload, ['score', 'overallScore', 'overall_score', 'readinessScore'])
  const explicitScoreLabel = readFirstString(payload, ['scoreLabel', 'score_label', 'grade'])
  const derivedScoreLabel =
    score !== null
      ? score >= 80
        ? 'Strong'
        : score >= 60
          ? 'Needs Polish'
          : 'Needs Work'
      : null
  const scoreLabel = explicitScoreLabel ?? derivedScoreLabel
  const verdict =
    readFirstString(payload, ['verdict', 'decision', 'recommendation', 'statusLabel']) ??
    scoreLabel

  const summary =
    readFirstString(payload, ['summary', 'description', 'executiveSummary', 'message']) ??
    (score !== null
      ? `Read-only ${artifact.kind} snapshot scored ${score}/100.`
      : `Read-only ${artifact.kind} snapshot.`)

  const targetUrl = normalizeSafeTargetUrl(
    readFirstString(payload, ['targetUrl', 'target_url', 'url', 'siteUrl', 'domain']),
  )

  const metrics: ShareArtifactMetric[] = []
  if (Array.isArray(payload.metrics)) {
    for (const item of payload.metrics) {
      if (metrics.length >= 6) break
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>
        if (typeof rec.label === 'string' && rec.label.trim() && rec.value !== undefined && rec.value !== null) {
          metrics.push({ label: rec.label.trim().slice(0, 48), value: String(rec.value).trim().slice(0, 48) })
        }
      }
    }
  } else if (payload.metrics && typeof payload.metrics === 'object' && !Array.isArray(payload.metrics)) {
    for (const [k, v] of Object.entries(payload.metrics as Record<string, unknown>)) {
      if (metrics.length >= 6) break
      if (v !== undefined && v !== null && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
        metrics.push({ label: k.slice(0, 48), value: String(v).slice(0, 48) })
      }
    }
  } else {
    const fallbackPairs: Array<[string, string]> = [
      ['word_count', 'Words'],
      ['wordCount', 'Words'],
      ['issuesCount', 'Issues'],
      ['passed', 'Passed'],
      ['failed', 'Failed'],
      ['checks', 'Checks'],
    ]
    for (const [key, label] of fallbackPairs) {
      if (metrics.length >= 6) break
      const val = payload[key]
      if (typeof val === 'number' || (typeof val === 'string' && val.trim())) {
        metrics.push({ label, value: String(val).trim() })
      }
    }
  }

  const highlights: string[] = []
  const rawList =
    (Array.isArray(payload.highlights) && payload.highlights) ||
    (Array.isArray(payload.recommendations) && payload.recommendations) ||
    (Array.isArray(payload.findings) && payload.findings) ||
    (Array.isArray(payload.topIssues) && payload.topIssues) ||
    []

  for (const entry of rawList) {
    if (highlights.length >= 8) break
    if (typeof entry === 'string' && entry.trim()) {
      highlights.push(entry.trim())
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>
      const text = readFirstString(rec, ['title', 'message', 'text', 'summary'])
      if (text) highlights.push(text)
    }
  }

  return {
    headline: artifact.title,
    verdict,
    score,
    scoreLabel,
    summary,
    metrics,
    highlights,
    ...(targetUrl ? { targetUrl } : {}),
  }
}

function sanitizeSvgColor(color: string | undefined, fallback: string): string {
  if (typeof color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(color.trim())) {
    return color.trim()
  }
  return fallback
}

function truncateText(text: string, maxLen: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxLen) return trimmed
  return `${trimmed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

/**
 * Renders a crisp, valid 1200×630 Open Graph SVG card for a share artifact.
 * Omits platform/hub branding when `artifact.whiteLabel === true`.
 */
export function renderShareArtifactOgSvg(
  artifact: Pick<ShareArtifactRecord, 'title' | 'kind' | 'status' | 'payload' | 'whiteLabel'>,
  opts: ShareArtifactBrandingOptions = {},
): string {
  const extracted = extractShareArtifactSummary(artifact)
  const accent = sanitizeSvgColor(opts.accentColor, '#10b981')
  const brandName = opts.siteName?.trim() || opts.hubName?.trim() || 'Snapshot Report'
  const showBranding = artifact.whiteLabel !== true
  const safeTitle = escapeShareHtml(truncateText(extracted.headline, 58))
  const safeSummary = escapeShareHtml(truncateText(extracted.summary, 110))
  const safeKind = escapeShareHtml(artifact.kind.toUpperCase())
  const safeVerdict = extracted.verdict ? escapeShareHtml(truncateText(extracted.verdict, 24)) : null

  const metricsSlice = extracted.metrics.slice(0, 3)
  const metricsSvg = metricsSlice
    .map((m, idx) => {
      const x = 64 + idx * 364
      return `<g transform="translate(${x}, 360)">
    <rect width="340" height="128" rx="14" fill="#18181b" stroke="#27272a" stroke-width="1.5" />
    <text x="24" y="44" fill="#a1a1aa" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="18" font-weight="600">${escapeShareHtml(truncateText(m.label, 24))}</text>
    <text x="24" y="96" fill="#fafafa" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="36" font-weight="700">${escapeShareHtml(truncateText(m.value, 18))}</text>
  </g>`
    })
    .join('\n  ')

  const scoreBadgeSvg =
    extracted.score !== null
      ? `<g transform="translate(920, 68)">
    <rect width="216" height="124" rx="16" fill="#18181b" stroke="${accent}" stroke-width="2" />
    <text x="108" y="68" text-anchor="middle" fill="#ffffff" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="48" font-weight="800">${escapeShareHtml(String(extracted.score))}</text>
    <text x="108" y="102" text-anchor="middle" fill="${accent}" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="16" font-weight="700">${safeVerdict ?? 'SCORE / 100'}</text>
  </g>`
      : safeVerdict
        ? `<g transform="translate(920, 88)">
    <rect width="216" height="64" rx="14" fill="#18181b" stroke="${accent}" stroke-width="2" />
    <text x="108" y="40" text-anchor="middle" fill="${accent}" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="20" font-weight="700">${safeVerdict}</text>
  </g>`
        : ''

  const headerBrandSvg = showBranding
    ? `<text x="64" y="88" fill="${accent}" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="22" font-weight="700">${escapeShareHtml(brandName)} · ${safeKind}</text>`
    : `<text x="64" y="88" fill="${accent}" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="22" font-weight="700">${safeKind}</text>`

  const footerSvg = showBranding
    ? `<text x="64" y="574" fill="#a1a1aa" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="20" font-weight="500">Powered by ${escapeShareHtml(brandName)}</text>`
    : ''

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630" role="img" aria-label="${safeTitle}">
  <rect width="1200" height="630" fill="#09090b" />
  <rect x="0" y="0" width="1200" height="8" fill="${accent}" />
  ${headerBrandSvg}
  <text x="64" y="164" fill="#fafafa" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="42" font-weight="800">${safeTitle}</text>
  <text x="64" y="226" fill="#d4d4d8" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="24" font-weight="400">${safeSummary}</text>
  ${scoreBadgeSvg}
  ${metricsSvg}
  <line x1="64" y1="530" x2="1136" y2="530" stroke="#27272a" stroke-width="1" />
  ${footerSvg}
</svg>`
}

function buildViralFooterUrl(
  rawCtaUrl: string | undefined,
  baseOrigin: string | undefined,
  artifactId: string,
): string {
  const fallbackBase = baseOrigin?.trim() || 'https://share.internal'
  const raw = rawCtaUrl?.trim() || '/'
  try {
    const parsed = new URL(raw, fallbackBase)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return `/?ref=share&share_id=${encodeURIComponent(artifactId)}&utm_source=share_artifact&utm_medium=viral_footer`
    }
    parsed.searchParams.set('ref', 'share')
    parsed.searchParams.set('share_id', artifactId)
    parsed.searchParams.set('utm_source', 'share_artifact')
    parsed.searchParams.set('utm_medium', 'viral_footer')
    if (!baseOrigin && raw.startsWith('/')) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`
    }
    return parsed.toString()
  } catch {
    return `/?ref=share&share_id=${encodeURIComponent(artifactId)}&utm_source=share_artifact&utm_medium=viral_footer`
  }
}

function sanitizeSafeHubUrl(rawHubUrl: string | undefined): string | null {
  const trimmed = rawHubUrl?.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

function normalizeReportsIndexUrl(
  rawUrl: string | undefined,
  baseOrigin: string | undefined,
): string | null {
  const trimmed = rawUrl?.trim()
  if (!trimmed) return null
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  if (hasScheme && !/^https?:/i.test(trimmed)) return null
  try {
    if (!hasScheme) {
      if (baseOrigin) {
        const parsed = new URL(trimmed, baseOrigin)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
        return parsed.toString()
      }
      const parsed = new URL(trimmed, 'https://reports.invalid')
      return `${parsed.pathname}${parsed.search}${parsed.hash}`
    }
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

function normalizeOptionalIsoTimestamp(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms)) return undefined
  return new Date(ms).toISOString()
}

/**
 * Builds a clean, Hub-crawlable `/reports/index.json` payload for independent sites
 * exposing flagship read-only reports. Sanitizes URLs (blocking non-HTTP(S) schemes),
 * deduplicates by `id`, normalizes optional timestamps/tags, and preserves curation order.
 */
export function buildReportsIndexPayload(
  reports: readonly ReportsIndexItemInput[],
  options: BuildReportsIndexOptions = {},
): ReportsIndexPayload {
  const baseOrigin = sanitizeSafeHubUrl(options.baseOrigin)?.replace(/\/+$/, '') ?? undefined
  const generatedAt = resolveNowIso(options.generatedAt)
  const limit =
    typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit >= 0
      ? Math.floor(options.limit)
      : undefined

  const seenIds = new Set<string>()
  const normalized: ReportsIndexItem[] = []

  for (const raw of reports) {
    if (limit !== undefined && normalized.length >= limit) break
    if (!raw || typeof raw !== 'object') continue
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const title = typeof raw.title === 'string' ? raw.title.trim() : ''
    const url = normalizeReportsIndexUrl(raw.url, baseOrigin)
    if (!id || !title || !url || seenIds.has(id)) continue
    seenIds.add(id)

    const slug = typeof raw.slug === 'string' && raw.slug.trim() ? raw.slug.trim() : undefined
    const kind = typeof raw.kind === 'string' && raw.kind.trim() ? raw.kind.trim() : undefined
    const summary =
      typeof raw.summary === 'string' && raw.summary.trim() ? raw.summary.trim() : undefined
    const targetDomain =
      (typeof raw.target_domain === 'string' && raw.target_domain.trim()
        ? raw.target_domain.trim()
        : undefined) ??
      (typeof raw.targetDomain === 'string' && raw.targetDomain.trim()
        ? raw.targetDomain.trim()
        : undefined)
    const score =
      raw.score === null
        ? null
        : typeof raw.score === 'number' && Number.isFinite(raw.score)
          ? raw.score
          : undefined
    const verdict =
      raw.verdict === null
        ? null
        : typeof raw.verdict === 'string' && raw.verdict.trim()
          ? raw.verdict.trim()
          : undefined
    const ogImageUrl = normalizeReportsIndexUrl(raw.og_image_url ?? raw.ogImageUrl, baseOrigin)
    const publishedAt = normalizeOptionalIsoTimestamp(raw.published_at ?? raw.publishedAt)
    const updatedAt = normalizeOptionalIsoTimestamp(raw.updated_at ?? raw.updatedAt)

    const tagsSet = new Set<string>()
    if (Array.isArray(raw.tags)) {
      for (const tag of raw.tags) {
        if (typeof tag === 'string' && tag.trim().length > 0) {
          tagsSet.add(tag.trim())
        }
      }
    }

    normalized.push({
      id,
      title,
      url,
      ...(slug ? { slug } : {}),
      ...(kind ? { kind } : {}),
      ...(summary ? { summary } : {}),
      ...(targetDomain ? { target_domain: targetDomain } : {}),
      ...(score !== undefined ? { score } : {}),
      ...(verdict !== undefined ? { verdict } : {}),
      ...(ogImageUrl ? { og_image_url: ogImageUrl } : {}),
      ...(publishedAt ? { published_at: publishedAt } : {}),
      ...(updatedAt ? { updated_at: updatedAt } : {}),
      tags: [...tagsSet],
    })
  }

  const projectId = options.projectId?.trim() || undefined
  const siteName = options.siteName?.trim() || undefined
  const site =
    projectId || siteName || baseOrigin
      ? {
          ...(projectId ? { project_id: projectId } : {}),
          ...(siteName ? { name: siteName } : {}),
          ...(baseOrigin ? { origin: baseOrigin } : {}),
        }
      : undefined

  return {
    schema_version: 1,
    generated_at: generatedAt,
    ...(site ? { site } : {}),
    count: normalized.length,
    reports: normalized,
  }
}

/**
 * Renders a self-contained, noindex/no-referrer read-only HTML snapshot page
 * with dynamic OG/Twitter card metadata and an optional viral conversion footer
 * (hidden when `artifact.whiteLabel === true`).
 */
export function renderShareArtifactHtml(
  artifact: Pick<
    ShareArtifactRecord,
    'id' | 'title' | 'kind' | 'status' | 'payload' | 'whiteLabel' | 'createdAt'
  >,
  opts: RenderShareArtifactHtmlOptions,
): string {
  const extracted = extractShareArtifactSummary(artifact)
  const brandName = opts.siteName?.trim() || opts.hubName?.trim() || 'Snapshot'
  const showBranding = artifact.whiteLabel !== true
  const publicBase = (opts.publicBasePath ?? '/s').trim().replace(/\/+$/, '') || '/s'
  const normalizedBase = publicBase.startsWith('/') ? publicBase : `/${publicBase}`
  const baseOrigin = opts.baseOrigin?.trim().replace(/\/+$/, '') || ''
  const ogImageUrl =
    opts.ogImageUrl?.trim() ||
    `${baseOrigin}${normalizedBase}/${encodeURIComponent(opts.token)}/og.svg`

  const safeTitle = escapeShareHtml(extracted.headline)
  const safeDescription = escapeShareHtml(extracted.summary)
  const safeOgImage = escapeShareHtml(ogImageUrl)
  const safeBrand = escapeShareHtml(brandName)
  const ctaLabel = escapeShareHtml(opts.ctaLabel?.trim() || '免费测测你的网址')
  const viralCtaHref = escapeShareHtml(buildViralFooterUrl(opts.ctaUrl, opts.baseOrigin, artifact.id))

  const metricsHtml =
    extracted.metrics.length > 0
      ? `<section aria-label="Key metrics" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin:20px 0;">
${extracted.metrics
  .map(
    (m) => `        <div style="border:1px solid #e4e4e7;border-radius:10px;padding:14px;background:#fafafa;">
          <div style="font-size:12px;color:#71717a;text-transform:uppercase;letter-spacing:0.04em;">${escapeShareHtml(m.label)}</div>
          <div style="margin-top:6px;font-size:22px;font-weight:700;color:#09090b;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${escapeShareHtml(m.value)}</div>
        </div>`,
  )
  .join('\n')}
      </section>`
      : ''

  const highlightsHtml =
    extracted.highlights.length > 0
      ? `<section aria-label="Highlights" style="margin:24px 0 0;">
        <h2 style="margin:0 0 12px;font-size:14px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;color:#52525b;">Key Findings &amp; Recommendations</h2>
        <ul style="margin:0;padding-left:20px;display:flex;flex-direction:column;gap:8px;font-size:14px;line-height:1.6;color:#27272a;">
${extracted.highlights.map((item) => `          <li>${escapeShareHtml(item)}</li>`).join('\n')}
        </ul>
      </section>`
      : ''

  const targetHtml = extracted.targetUrl
    ? `<p style="margin:8px 0 0;font-size:13px;color:#71717a;">Target: <code style="background:#f4f4f5;padding:2px 6px;border-radius:4px;color:#18181b;">${escapeShareHtml(extracted.targetUrl)}</code></p>`
    : ''

  const scoreHtml =
    extracted.score !== null
      ? `<div style="display:inline-flex;align-items:baseline;gap:10px;padding:10px 16px;border-radius:12px;background:#09090b;color:#ffffff;">
          <span style="font-size:28px;font-weight:800;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${escapeShareHtml(String(extracted.score))}/100</span>
          ${extracted.verdict ? `<span style="font-size:13px;font-weight:600;color:#34d399;">${escapeShareHtml(extracted.verdict)}</span>` : ''}
        </div>`
      : extracted.verdict
        ? `<span style="display:inline-block;padding:6px 12px;border-radius:9999px;background:#09090b;color:#34d399;font-size:13px;font-weight:600;">${escapeShareHtml(extracted.verdict)}</span>`
        : ''

  const safeHubUrl = sanitizeSafeHubUrl(opts.hubUrl)
  const hubCtaLabel = escapeShareHtml(
    opts.hubCtaLabel?.trim() || 'Built with AISaaSKit · Explore more tools',
  )
  const hubFooterLinkHtml = safeHubUrl
    ? `<a href="${escapeShareHtml(safeHubUrl)}" rel="noopener noreferrer" style="font-size:12px;color:#a1a1aa;text-decoration:underline;text-underline-offset:2px;">${hubCtaLabel}</a>`
    : ''

  const footerBarHtml = showBranding
    ? `<footer style="position:fixed;left:0;right:0;bottom:0;background:rgba(9,9,11,0.96);color:#fafafa;border-top:1px solid #27272a;padding:12px 16px;z-index:50;">
    <div style="max-width:760px;margin:0 auto;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;">
      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:10px;">
        <span style="font-size:13px;font-weight:600;color:#fafafa;">Powered by ${safeBrand}</span>
        ${hubFooterLinkHtml}
      </div>
      <a href="${viralCtaHref}" style="display:inline-flex;align-items:center;padding:8px 16px;border-radius:8px;background:#10b981;color:#09090b;font-size:13px;font-weight:700;text-decoration:none;">${ctaLabel} &rarr;</a>
    </div>
  </footer>`
    : ''

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <meta name="referrer" content="no-referrer" />
  <title>${safeTitle}${showBranding ? ` — ${safeBrand}` : ''}</title>
  <meta name="description" content="${safeDescription}" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDescription}" />
  <meta property="og:image" content="${safeOgImage}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:image:type" content="image/svg+xml" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${safeTitle}" />
  <meta name="twitter:description" content="${safeDescription}" />
  <meta name="twitter:image" content="${safeOgImage}" />
</head>
<body style="margin:0;padding:32px 16px ${showBranding ? '96px' : '40px'};background:#f4f4f5;color:#09090b;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <main style="max-width:760px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:16px;padding:28px 28px 32px;box-shadow:0 1px 3px rgba(0,0,0,0.05);">
    <header style="display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:16px;border-bottom:1px solid #e4e4e7;padding-bottom:20px;">
      <div>
        <p style="margin:0 0 6px;font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#71717a;">Read-only Snapshot · ${escapeShareHtml(artifact.kind)}</p>
        <h1 style="margin:0;font-size:24px;line-height:1.25;color:#09090b;">${safeTitle}</h1>
        ${targetHtml}
      </div>
      ${scoreHtml}
    </header>
    <p style="margin:20px 0 0;font-size:15px;line-height:1.65;color:#3f3f46;">${safeDescription}</p>
    ${metricsHtml}
    ${highlightsHtml}
  </main>
  ${footerBarHtml}
</body>
</html>`
}

/**
 * Extracts viral share attribution query parameters (`ref=share&share_id=...`)
 * from an incoming URL or relative path+query string.
 */
export function extractShareAttributionFromUrl(url: string | URL): ShareAttribution | null {
  let parsed: URL
  try {
    parsed = url instanceof URL ? url : new URL(url, 'https://share.internal')
  } catch {
    return null
  }
  const shareId = parsed.searchParams.get('share_id')?.trim() || ''
  if (!shareId) return null

  const ref = parsed.searchParams.get('ref')?.trim() || ''
  const utmSource = parsed.searchParams.get('utm_source')?.trim() || null
  const utmMedium = parsed.searchParams.get('utm_medium')?.trim() || null

  if (ref !== 'share' && utmSource !== 'share_artifact') {
    return null
  }

  return {
    ref: ref || 'share',
    shareId,
    utmSource,
    utmMedium,
  }
}

/**
 * Builds a standardized `peer_first_value` viral telemetry event payload
 * when a peer referred from a share link completes their first tool run.
 */
export function buildPeerFirstValueEvent(
  attribution: ShareAttribution,
  extra: {
    isPeer?: boolean
    toolId?: string
    metadata?: Record<string, unknown>
  } = {},
): Extract<ShareViralTelemetryEvent, { eventName: 'peer_first_value' }> {
  return {
    eventName: 'peer_first_value',
    shareId: attribution.shareId,
    isPeer: extra.isPeer ?? true,
    ref: attribution.ref,
    utmSource: attribution.utmSource,
    utmMedium: attribution.utmMedium,
    ...(extra.toolId ? { toolId: extra.toolId } : {}),
    ...(extra.metadata ? { metadata: extra.metadata } : {}),
  }
}

/**
 * Generates a cryptographically random URL-safe share token.
 * Byte length is clamped to `[16, 96]` so the base64url output always matches `TOKEN_FORMAT_RE`.
 */
export function generateShareToken(byteLength = 24): string {
  const len =
    Number.isInteger(byteLength) && byteLength >= MIN_TOKEN_BYTES
      ? Math.min(MAX_TOKEN_BYTES, byteLength)
      : 24
  const bytes = new Uint8Array(len)
  crypto.getRandomValues(bytes)
  return base64UrlEncodeBytes(bytes)
}

/**
 * Computes the SHA-256 hex digest stored in `share_artifacts.token_hash`.
 */
export async function hashShareToken(token: string): Promise<string> {
  return sha256HexAsync(token)
}

function isD1DatabaseLike(db: ShareArtifactDatabaseLike): db is D1DatabaseLike {
  return 'prepare' in db && typeof db.prepare === 'function'
}

function resolveSqlAdapter(db: ShareArtifactDatabaseLike): SqlDatabaseAdapter {
  return isD1DatabaseLike(db) ? createCloudflareD1Adapter(db) : db
}

function resolveNowIso(now?: Date | string): string {
  if (!now) return new Date().toISOString()
  if (now instanceof Date) return now.toISOString()
  const ms = Date.parse(now)
  if (!Number.isFinite(ms)) {
    throw new AisaasError('VALIDATION_ERROR', 'Invalid timestamp provided for `now`.')
  }
  return new Date(ms).toISOString()
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Fallback to empty object
  }
  return {}
}

function mapReviewRow(row: RawShareArtifactReviewRow): ShareArtifactReviewRecord {
  return {
    id: row.id,
    artifactId: row.artifact_id,
    decision: row.decision,
    reviewerName: row.reviewer_name,
    reviewerEmail: row.reviewer_email ?? null,
    comment: row.comment ?? null,
    createdAt: row.created_at,
  }
}

function mapArtifactRow(
  row: RawShareArtifactRow,
  reviews: ShareArtifactReviewRecord[],
  overrides?: { status?: ShareArtifactStatus; viewCount?: number; updatedAt?: string },
): ShareArtifactWithReviews {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    payload: safeParseJsonObject(row.payload_json),
    whiteLabel: row.white_label === 1 || row.white_label === true,
    status: overrides?.status ?? row.status,
    expiresAt: row.expires_at ?? null,
    createdBy: row.created_by ?? null,
    viewCount: overrides?.viewCount ?? Number(row.view_count ?? 0),
    revokedAt: row.revoked_at ?? null,
    createdAt: row.created_at,
    updatedAt: overrides?.updatedAt ?? row.updated_at,
    reviews,
  }
}

function isRowExpired(row: RawShareArtifactRow, nowMs: number): boolean {
  if (row.status === 'expired') return true
  if (!row.expires_at) return false
  const expMs = Date.parse(row.expires_at)
  return Number.isFinite(expMs) && expMs <= nowMs
}

/**
 * Creates a D1 / SQL-backed `ShareArtifactStore` supporting unguessable
 * SHA-256-hashed share tokens, view tracking, client approval reviews,
 * revocation, and expired-artifact purging.
 */
export function createShareArtifactStore(
  db: ShareArtifactDatabaseLike,
  options: ShareArtifactStoreOptions = {},
): ShareArtifactStore {
  const adapter = resolveSqlAdapter(db)
  const defaultTtlSec = options.defaultTtlSec ?? DEFAULT_TTL_SEC
  const maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES
  const tokenBytes =
    Number.isInteger(options.tokenBytes) && options.tokenBytes! >= MIN_TOKEN_BYTES
      ? Math.min(MAX_TOKEN_BYTES, options.tokenBytes!)
      : 24
  const allowReReview = options.allowReReview === true
  const maxReviewsPerArtifact =
    options.maxReviewsPerArtifact !== undefined &&
    Number.isFinite(options.maxReviewsPerArtifact) &&
    options.maxReviewsPerArtifact >= 1
      ? Math.floor(options.maxReviewsPerArtifact)
      : DEFAULT_MAX_REVIEWS_PER_ARTIFACT

  async function loadReviews(artifactId: string): Promise<ShareArtifactReviewRecord[]> {
    const rows = await adapter.query<RawShareArtifactReviewRow>(
      `SELECT id, artifact_id, decision, reviewer_name, reviewer_email, comment, created_at
       FROM share_artifact_reviews
       WHERE artifact_id = ?
       ORDER BY created_at ASC`,
      [artifactId],
    )
    return rows.map(mapReviewRow)
  }

  return {
    async create(input: CreateShareArtifactInput): Promise<CreatedShareArtifact> {
      const parsed = createShareArtifactInputSchema.safeParse({
        id: input.id,
        kind: input.kind,
        title: input.title,
        payload: input.payload,
        whiteLabel: input.whiteLabel,
        status: input.status,
        ttlSec: input.ttlSec,
        expiresAt: input.expiresAt,
        createdBy: input.createdBy,
      })
      if (!parsed.success) {
        throw new AisaasError('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Invalid share artifact input', {
          details: { issues: parsed.error.issues },
        })
      }

      const effectiveRedact = input.redact ?? options.redact
      const persistedPayload = effectiveRedact
        ? redactSharePayload(
            parsed.data.payload,
            typeof effectiveRedact === 'object' ? effectiveRedact : undefined,
          )
        : parsed.data.payload

      const payloadJson = JSON.stringify(persistedPayload)
      if (textEncoder.encode(payloadJson).byteLength > maxPayloadBytes) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Share artifact payload exceeds maximum size of ${maxPayloadBytes} bytes.`,
        )
      }

      const nowIso = resolveNowIso(input.now)
      const nowMs = Date.parse(nowIso)
      let expiresAt: string | null
      if (parsed.data.expiresAt !== undefined) {
        if (parsed.data.expiresAt === null) {
          expiresAt = null
        } else {
          const expMs = Date.parse(parsed.data.expiresAt)
          if (!Number.isFinite(expMs)) {
            throw new AisaasError('VALIDATION_ERROR', 'Invalid timestamp provided for `expiresAt`.')
          }
          expiresAt = new Date(expMs).toISOString()
        }
      } else if (parsed.data.ttlSec === null) {
        expiresAt = null
      } else {
        const ttl = parsed.data.ttlSec ?? defaultTtlSec
        expiresAt = new Date(nowMs + ttl * 1000).toISOString()
      }

      const id = parsed.data.id ?? `shr_${generateShareToken(16)}`
      const token = generateShareToken(tokenBytes)
      const tokenHash = await hashShareToken(token)
      const status: ShareArtifactStatus = parsed.data.status ?? 'pending_approval'
      const whiteLabelInt = parsed.data.whiteLabel ? 1 : 0
      const createdBy = parsed.data.createdBy ?? null

      await adapter.run(
        `INSERT INTO share_artifacts (
          id, token_hash, kind, title, payload_json, white_label,
          status, expires_at, created_by, view_count, revoked_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
        [
          id,
          tokenHash,
          parsed.data.kind,
          parsed.data.title,
          payloadJson,
          whiteLabelInt,
          status,
          expiresAt,
          createdBy,
          nowIso,
          nowIso,
        ],
      )

      return {
        token,
        artifact: {
          id,
          kind: parsed.data.kind,
          title: parsed.data.title,
          payload: persistedPayload,
          whiteLabel: Boolean(parsed.data.whiteLabel),
          status,
          expiresAt,
          createdBy,
          viewCount: 0,
          revokedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          reviews: [],
        },
      }
    },

    async getByToken(
      token: string,
      getOptions: GetShareArtifactOptions = {},
    ): Promise<ShareArtifactWithReviews | null> {
      const trimmed = typeof token === 'string' ? token.trim() : ''
      if (!trimmed || !TOKEN_FORMAT_RE.test(trimmed)) {
        return null
      }

      const tokenHash = await hashShareToken(trimmed)
      const row = await adapter.first<RawShareArtifactRow>(
        `SELECT id, token_hash, kind, title, payload_json, white_label, status,
                expires_at, created_by, view_count, revoked_at, created_at, updated_at
         FROM share_artifacts
         WHERE token_hash = ?`,
        [tokenHash],
      )
      if (!row) return null

      if (row.revoked_at !== null && !getOptions.includeRevoked) {
        return null
      }

      const nowIso = resolveNowIso(getOptions.now)
      const nowMs = Date.parse(nowIso)
      const expired = isRowExpired(row, nowMs)

      if (expired) {
        if (row.status !== 'expired') {
          await adapter.run(
            `UPDATE share_artifacts SET status = 'expired', updated_at = ? WHERE id = ?`,
            [nowIso, row.id],
          )
        }
        if (getOptions.includeExpired === false) {
          return null
        }
        const reviews = await loadReviews(row.id)
        return mapArtifactRow(row, reviews, { status: 'expired', updatedAt: nowIso })
      }

      let nextViewCount = Number(row.view_count ?? 0)
      let updatedAt = row.updated_at
      if (getOptions.incrementView !== false && row.revoked_at === null) {
        const res = await adapter.run(
          `UPDATE share_artifacts SET view_count = view_count + 1, updated_at = ? WHERE id = ? AND revoked_at IS NULL`,
          [nowIso, row.id],
        )
        if (res.changes > 0) {
          nextViewCount += 1
          updatedAt = nowIso
        }
      }

      const reviews = await loadReviews(row.id)
      return mapArtifactRow(row, reviews, { viewCount: nextViewCount, updatedAt })
    },

    async getById(
      id: string,
      getOptions: { now?: Date | string } = {},
    ): Promise<ShareArtifactWithReviews | null> {
      const trimmed = typeof id === 'string' ? id.trim() : ''
      if (!trimmed) return null
      const row = await adapter.first<RawShareArtifactRow>(
        `SELECT id, token_hash, kind, title, payload_json, white_label, status,
                expires_at, created_by, view_count, revoked_at, created_at, updated_at
         FROM share_artifacts
         WHERE id = ?`,
        [trimmed],
      )
      if (!row) return null
      const nowIso = resolveNowIso(getOptions.now)
      const expired = isRowExpired(row, Date.parse(nowIso))
      const reviews = await loadReviews(row.id)
      return mapArtifactRow(row, reviews, expired ? { status: 'expired' } : undefined)
    },

    async recordReview(
      input: RecordShareArtifactReviewInput,
    ): Promise<RecordShareArtifactReviewResult> {
      const trimmedToken = typeof input.token === 'string' ? input.token.trim() : ''
      if (!trimmedToken || !TOKEN_FORMAT_RE.test(trimmedToken)) {
        throw new AisaasError('NOT_FOUND', 'Share artifact not found.')
      }

      const parsed = recordShareReviewInputSchema.safeParse({
        decision: input.decision,
        reviewerName: input.reviewerName,
        reviewerEmail: input.reviewerEmail,
        comment: input.comment,
      })
      if (!parsed.success) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          parsed.error.issues[0]?.message ?? 'Invalid review payload.',
          { details: { issues: parsed.error.issues } },
        )
      }

      const tokenHash = await hashShareToken(trimmedToken)
      const row = await adapter.first<RawShareArtifactRow>(
        `SELECT id, token_hash, kind, title, payload_json, white_label, status,
                expires_at, created_by, view_count, revoked_at, created_at, updated_at
         FROM share_artifacts
         WHERE token_hash = ?`,
        [tokenHash],
      )
      if (!row || row.revoked_at !== null) {
        throw new AisaasError('NOT_FOUND', 'Share artifact not found.')
      }

      const nowIso = resolveNowIso(input.now)
      const nowMs = Date.parse(nowIso)
      if (isRowExpired(row, nowMs)) {
        if (row.status !== 'expired') {
          await adapter.run(
            `UPDATE share_artifacts SET status = 'expired', updated_at = ? WHERE id = ?`,
            [nowIso, row.id],
          )
        }
        throw new AisaasError('NOT_FOUND', 'Share artifact has expired.', {
          status: 410,
          details: { reason: 'expired' },
        })
      }

      if (row.status === 'draft') {
        throw new AisaasError(
          'VALIDATION_ERROR',
          'Draft artifacts cannot be reviewed until published.',
          { status: 409, details: { reason: 'draft_not_reviewable' } },
        )
      }

      if (row.status === 'approved' && !allowReReview) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          'Approved artifacts cannot be reviewed again.',
          { status: 409, details: { reason: 'already_approved' } },
        )
      }

      const reviewCountRow = await adapter.first<{ cnt: number | string }>(
        `SELECT COUNT(*) AS cnt FROM share_artifact_reviews WHERE artifact_id = ?`,
        [row.id],
      )
      if (Number(reviewCountRow?.cnt ?? 0) >= maxReviewsPerArtifact) {
        throw new AisaasError(
          'RATE_LIMITED',
          `Share artifact has reached the maximum of ${maxReviewsPerArtifact} reviews.`,
          {
            status: 429,
            details: { reason: 'max_reviews_exceeded', maxReviewsPerArtifact },
          },
        )
      }

      const reviewId = `rev_${generateShareToken(16)}`
      const reviewerEmail =
        parsed.data.reviewerEmail && parsed.data.reviewerEmail.length > 0
          ? parsed.data.reviewerEmail.toLowerCase()
          : null
      const comment =
        parsed.data.comment && parsed.data.comment.length > 0 ? parsed.data.comment : null

      // Conditionally transition status FIRST so concurrent revoke() or terminal approval
      // can never leave dirty state (`revoked_at IS NOT NULL AND status = 'approved'`).
      const allowedStatusesSql = allowReReview
        ? `('pending_approval', 'changes_requested', 'approved')`
        : `('pending_approval', 'changes_requested')`

      const updateRes = await adapter.run(
        `UPDATE share_artifacts
         SET status = ?, updated_at = ?
         WHERE id = ?
           AND revoked_at IS NULL
           AND status IN ${allowedStatusesSql}
           AND (expires_at IS NULL OR expires_at > ?)
           AND (SELECT COUNT(*) FROM share_artifact_reviews WHERE artifact_id = ?) < ?`,
        [parsed.data.decision, nowIso, row.id, nowIso, row.id, maxReviewsPerArtifact],
      )

      if (updateRes.changes === 0) {
        const latest = await adapter.first<RawShareArtifactRow>(
          `SELECT id, token_hash, kind, title, payload_json, white_label, status,
                  expires_at, created_by, view_count, revoked_at, created_at, updated_at
           FROM share_artifacts
           WHERE id = ?`,
          [row.id],
        )
        if (!latest || latest.revoked_at !== null) {
          throw new AisaasError('NOT_FOUND', 'Share artifact not found.')
        }
        if (isRowExpired(latest, nowMs)) {
          throw new AisaasError('NOT_FOUND', 'Share artifact has expired.', {
            status: 410,
            details: { reason: 'expired' },
          })
        }
        if (latest.status === 'approved' && !allowReReview) {
          throw new AisaasError(
            'VALIDATION_ERROR',
            'Approved artifacts cannot be reviewed again.',
            { status: 409, details: { reason: 'already_approved' } },
          )
        }
        const latestCountRow = await adapter.first<{ cnt: number | string }>(
          `SELECT COUNT(*) AS cnt FROM share_artifact_reviews WHERE artifact_id = ?`,
          [row.id],
        )
        if (Number(latestCountRow?.cnt ?? 0) >= maxReviewsPerArtifact) {
          throw new AisaasError(
            'RATE_LIMITED',
            `Share artifact has reached the maximum of ${maxReviewsPerArtifact} reviews.`,
            {
              status: 429,
              details: { reason: 'max_reviews_exceeded', maxReviewsPerArtifact },
            },
          )
        }
        throw new AisaasError(
          'VALIDATION_ERROR',
          'Share artifact cannot be reviewed in its current state.',
          { status: 409, details: { reason: 'not_reviewable' } },
        )
      }

      await adapter.run(
        `INSERT INTO share_artifact_reviews (
          id, artifact_id, decision, reviewer_name, reviewer_email, comment, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          reviewId,
          row.id,
          parsed.data.decision,
          parsed.data.reviewerName,
          reviewerEmail,
          comment,
          nowIso,
        ],
      )

      const review: ShareArtifactReviewRecord = {
        id: reviewId,
        artifactId: row.id,
        decision: parsed.data.decision,
        reviewerName: parsed.data.reviewerName,
        reviewerEmail,
        comment,
        createdAt: nowIso,
      }
      const reviews = await loadReviews(row.id)
      return {
        review,
        artifact: mapArtifactRow(row, reviews, {
          status: parsed.data.decision,
          updatedAt: nowIso,
        }),
      }
    },

    async revoke(target: RevokeShareArtifactTarget): Promise<{ revoked: boolean }> {
      const opts = typeof target === 'string' ? { id: target, token: target } : target
      if (opts.createdBy !== undefined) {
        if (typeof opts.createdBy !== 'string' || opts.createdBy.trim() === '') {
          return { revoked: false }
        }
      }
      const nowIso = resolveNowIso(opts.now)
      const normalizedCreatedBy =
        opts.createdBy !== undefined ? opts.createdBy.trim() : undefined
      const createdByClause = normalizedCreatedBy !== undefined ? ' AND created_by = ?' : ''
      const createdByParams = normalizedCreatedBy !== undefined ? [normalizedCreatedBy] : []

      if (typeof target === 'string') {
        const trimmedTarget = target.trim()
        if (!trimmedTarget) return { revoked: false }
        const tokenHash = await hashShareToken(trimmedTarget)
        const res = await adapter.run(
          `UPDATE share_artifacts
           SET status = 'expired', revoked_at = ?, updated_at = ?
           WHERE (id = ? OR token_hash = ?) AND revoked_at IS NULL${createdByClause}`,
          [nowIso, nowIso, trimmedTarget, tokenHash, ...createdByParams],
        )
        return { revoked: res.changes > 0 }
      }

      if (opts.id && opts.id.trim()) {
        const res = await adapter.run(
          `UPDATE share_artifacts
           SET status = 'expired', revoked_at = ?, updated_at = ?
           WHERE id = ? AND revoked_at IS NULL${createdByClause}`,
          [nowIso, nowIso, opts.id.trim(), ...createdByParams],
        )
        return { revoked: res.changes > 0 }
      }

      if (opts.token && opts.token.trim()) {
        const tokenHash = await hashShareToken(opts.token.trim())
        const res = await adapter.run(
          `UPDATE share_artifacts
           SET status = 'expired', revoked_at = ?, updated_at = ?
           WHERE token_hash = ? AND revoked_at IS NULL${createdByClause}`,
          [nowIso, nowIso, tokenHash, ...createdByParams],
        )
        return { revoked: res.changes > 0 }
      }

      return { revoked: false }
    },

    async purgeExpired(
      purgeOptions: PurgeExpiredShareArtifactsOptions = {},
    ): Promise<{ deletedCount: number }> {
      const nowIso = resolveNowIso(purgeOptions.now)
      const includeRevoked = purgeOptions.includeRevoked !== false
      const whereClause = includeRevoked
        ? `(expires_at IS NOT NULL AND expires_at <= ?) OR status = 'expired' OR revoked_at IS NOT NULL`
        : `(expires_at IS NOT NULL AND expires_at <= ?) OR (status = 'expired' AND revoked_at IS NULL)`

      // Explicitly clean child reviews first in case SQLite PRAGMA foreign_keys is OFF
      await adapter.run(
        `DELETE FROM share_artifact_reviews
         WHERE artifact_id IN (SELECT id FROM share_artifacts WHERE ${whereClause})`,
        [nowIso],
      )
      const res = await adapter.run(
        `DELETE FROM share_artifacts WHERE ${whereClause}`,
        [nowIso],
      )
      return { deletedCount: res.changes }
    },
  }
}

const SHARE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
}

function buildPrivateJsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...SHARE_SECURITY_HEADERS,
    },
  })
}

function buildPrivateHtmlResponse(html: string, status: number): Response {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      ...SHARE_SECURITY_HEADERS,
    },
  })
}

function buildPrivateSvgResponse(svg: string, status: number): Response {
  return new Response(svg, {
    status,
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      ...SHARE_SECURITY_HEADERS,
    },
  })
}

async function readJsonBody(request: Request, maxBodyBytes: number): Promise<unknown> {
  const contentLengthHeader = request.headers.get('content-length')
  if (contentLengthHeader) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBodyBytes) {
      throw new AisaasError('VALIDATION_ERROR', `Request body exceeds ${maxBodyBytes} bytes.`, {
        status: 413,
      })
    }
  }

  let raw: string
  if (!request.body) {
    raw = await request.text()
    if (textEncoder.encode(raw).byteLength > maxBodyBytes) {
      throw new AisaasError('VALIDATION_ERROR', `Request body exceeds ${maxBodyBytes} bytes.`, {
        status: 413,
      })
    }
  } else {
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        totalBytes += value.byteLength
        if (totalBytes > maxBodyBytes) {
          await reader.cancel('Payload too large').catch(() => undefined)
          throw new AisaasError('VALIDATION_ERROR', `Request body exceeds ${maxBodyBytes} bytes.`, {
            status: 413,
          })
        }
        chunks.push(value)
      }
    } catch (err) {
      if (err instanceof AisaasError) throw err
      await reader.cancel().catch(() => undefined)
      throw new AisaasError('VALIDATION_ERROR', 'Failed to read request body.')
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // ignore release failure
      }
    }
    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    raw = new TextDecoder().decode(combined)
  }

  if (!raw.trim()) {
    throw new AisaasError('VALIDATION_ERROR', 'JSON request body is required.')
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new AisaasError('VALIDATION_ERROR', 'Malformed JSON request body.')
  }
}

function sanitizeReviewForOutput(
  review: ShareArtifactReviewRecord,
  escapeText: boolean,
  exposeReviewerEmail: boolean,
): Record<string, unknown> {
  const { reviewerEmail, ...rest } = review
  const base = escapeText
    ? {
        ...rest,
        reviewerName: escapeShareHtml(rest.reviewerName),
        comment: rest.comment !== null ? escapeShareHtml(rest.comment) : null,
      }
    : { ...rest }
  return exposeReviewerEmail ? { ...base, reviewerEmail } : base
}

function sanitizeArtifactForOutput(
  artifact: ShareArtifactWithReviews,
  escapeText: boolean,
  opts: { isPublic: boolean; exposeReviewerEmail: boolean },
): Record<string, unknown> {
  const reviews = artifact.reviews.map((r) =>
    sanitizeReviewForOutput(r, escapeText, opts.isPublic ? opts.exposeReviewerEmail : true),
  )
  const title = escapeText ? escapeShareHtml(artifact.title) : artifact.title
  if (opts.isPublic) {
    const { createdBy: _omittedCreatedBy, ...publicRest } = artifact
    return {
      ...publicRest,
      title,
      reviews,
    }
  }
  return {
    ...artifact,
    title,
    reviews,
  }
}

function toShareErrorResponse(err: unknown): Response {
  if (err instanceof AisaasError) {
    const errorReason =
      typeof err.details?.reason === 'string' && err.details.reason.length > 0
        ? err.details.reason
        : undefined
    return buildPrivateJsonResponse(
      {
        ok: false,
        code: err.code,
        ...(errorReason ? { error: errorReason } : {}),
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
      err.status,
    )
  }
  if (err instanceof z.ZodError) {
    return buildPrivateJsonResponse(
      {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: err.issues[0]?.message ?? 'Invalid request payload.',
        details: { issues: err.issues },
      },
      400,
    )
  }
  return buildPrivateJsonResponse(
    {
      ok: false,
      code: 'INTERNAL_ERROR',
      message: 'Internal share artifact error.',
    },
    500,
  )
}

function extractRouteParamToken(pathname: string, basePath: string): {
  kind: 'create' | 'get' | 'review' | 'revoke' | 'none'
  token?: string
} {
  const cleanPath = pathname.replace(/\/+$/, '') || '/'
  if (cleanPath === basePath) {
    return { kind: 'create' }
  }
  const prefix = `${basePath}/`
  if (!cleanPath.startsWith(prefix)) {
    return { kind: 'none' }
  }
  const remainder = cleanPath.slice(prefix.length)
  const segments = remainder.split('/')
  if (segments.length === 1 && segments[0]) {
    try {
      return { kind: 'get', token: decodeURIComponent(segments[0]) }
    } catch {
      return { kind: 'none' }
    }
  }
  if (segments.length === 2 && segments[0] && segments[1] === 'review') {
    try {
      return { kind: 'review', token: decodeURIComponent(segments[0]) }
    } catch {
      return { kind: 'none' }
    }
  }
  if (segments.length === 2 && segments[0] && segments[1] === 'revoke') {
    try {
      return { kind: 'revoke', token: decodeURIComponent(segments[0]) }
    } catch {
      return { kind: 'none' }
    }
  }
  return { kind: 'none' }
}

function extractPublicRouteParamToken(
  pathname: string,
  publicBasePath: string,
): { kind: 'view' | 'og' | 'none'; token?: string } {
  const cleanPath = pathname.replace(/\/+$/, '') || '/'
  const prefix = `${publicBasePath}/`
  if (!cleanPath.startsWith(prefix)) {
    return { kind: 'none' }
  }
  const remainder = cleanPath.slice(prefix.length)
  const segments = remainder.split('/')
  if (segments.length === 1 && segments[0]) {
    try {
      return { kind: 'view', token: decodeURIComponent(segments[0]) }
    } catch {
      return { kind: 'none' }
    }
  }
  if (segments.length === 2 && segments[0] && segments[1] === 'og.svg') {
    try {
      return { kind: 'og', token: decodeURIComponent(segments[0]) }
    } catch {
      return { kind: 'none' }
    }
  }
  return { kind: 'none' }
}

function renderStatusHtmlPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <meta name="referrer" content="no-referrer" />
  <title>${escapeShareHtml(title)}</title>
</head>
<body style="margin:0;padding:48px 16px;background:#f4f4f5;color:#09090b;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <main style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:28px;">
    <h1 style="margin:0 0 10px;font-size:20px;">${escapeShareHtml(title)}</h1>
    <p style="margin:0;font-size:14px;line-height:1.6;color:#52525b;">${escapeShareHtml(message)}</p>
  </main>
</body>
</html>`
}

/**
 * Creates Hono-compatible route handlers and a framework-agnostic Fetch dispatcher
 * for share artifact CRUD, reviews, revocation, and optional public snapshot/OG pages.
 */
export function createShareArtifactRoutes<TRuntime = unknown>(
  options: CreateShareArtifactRoutesOptions<TRuntime>,
): ShareArtifactRoutes<TRuntime> {
  const rawBase = (options.basePath ?? '/api/share').trim().replace(/\/+$/, '') || '/api/share'
  const basePath = rawBase.startsWith('/') ? rawBase : `/${rawBase}`
  const rawPublicBase = options.publicBasePath?.trim().replace(/\/+$/, '') || ''
  const publicBasePath = rawPublicBase
    ? rawPublicBase.startsWith('/')
      ? rawPublicBase
      : `/${rawPublicBase}`
    : undefined
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_PAYLOAD_BYTES
  const escapeText = options.escapeResponseText === true
  const allowAnonymousCreate = options.allowAnonymousCreate === true
  const routeAllowWhiteLabel = options.allowWhiteLabel !== false
  const routeMaxTtlSec =
    options.maxTtlSec !== undefined &&
    Number.isFinite(options.maxTtlSec) &&
    options.maxTtlSec >= 60
      ? Math.floor(options.maxTtlSec)
      : undefined
  const exposeReviewerEmail = options.exposeReviewerEmail === true

  function resolveStore(runtime: TRuntime | undefined, request: Request): ShareArtifactStore {
    const db =
      typeof options.db === 'function' ? options.db(runtime as TRuntime, request) : options.db
    return createShareArtifactStore(db, options.storeOptions)
  }

  async function emitViralEventSafe(event: ShareViralTelemetryEvent): Promise<void> {
    if (!options.onViralEvent) return
    try {
      await options.onViralEvent(event)
    } catch {
      // Best-effort telemetry: never break share responses
    }
  }

  async function resolveViewerIdSafe(
    request: Request,
    runtime: TRuntime | undefined,
  ): Promise<string | null> {
    if (options.resolveViewerId) {
      try {
        const resolved = await options.resolveViewerId(request, runtime as TRuntime)
        if (typeof resolved === 'string' && resolved.trim().length > 0) {
          return resolved.trim()
        }
      } catch {
        // Fallback to header
      }
    }
    const headerId = request.headers.get('x-visitor-id')?.trim()
    return headerId && headerId.length > 0 ? headerId : null
  }

  async function handleCreate(request: Request, runtime?: TRuntime): Promise<Response> {
    try {
      let authorizedCreatedBy: string | null = null
      let decisionAllowWhiteLabel: boolean | undefined

      if (!options.authorizeCreate) {
        if (!allowAnonymousCreate) {
          return buildPrivateJsonResponse(
            {
              ok: false,
              code: 'create_authorization_required',
              error: 'create_authorization_required',
              message:
                'Share artifact creation requires `authorizeCreate` unless `allowAnonymousCreate: true` is explicitly configured.',
            },
            403,
          )
        }
      } else {
        const decision = await options.authorizeCreate(request, runtime as TRuntime)
        if (!decision || !decision.allowed) {
          return buildPrivateJsonResponse(
            {
              ok: false,
              code: 'UNAUTHORIZED',
              message: decision?.message ?? 'Authentication required to create a share artifact.',
            },
            decision?.status ?? 401,
          )
        }
        authorizedCreatedBy =
          typeof decision.createdBy === 'string' && decision.createdBy.trim().length > 0
            ? decision.createdBy.trim()
            : null
        decisionAllowWhiteLabel = decision.allowWhiteLabel
      }

      const body = await readJsonBody(request, maxBodyBytes)
      // Dedicated HTTP schema strips client-supplied `id` and `createdBy` so neither can be forged.
      const parsed = createShareArtifactHttpInputSchema.parse(body)

      const whiteLabelAllowed = decisionAllowWhiteLabel ?? routeAllowWhiteLabel
      if (parsed.whiteLabel === true && !whiteLabelAllowed) {
        return buildPrivateJsonResponse(
          {
            ok: false,
            code: 'FORBIDDEN',
            error: 'white_label_not_allowed',
            message: 'White-label share artifacts are not allowed by route policy.',
          },
          403,
        )
      }

      let effectiveTtlSec = parsed.ttlSec
      if (routeMaxTtlSec !== undefined) {
        if (parsed.expiresAt === null || parsed.ttlSec === null) {
          return buildPrivateJsonResponse(
            {
              ok: false,
              code: 'VALIDATION_ERROR',
              error: 'ttl_exceeds_policy',
              message: `Non-expiring share artifacts are not allowed (max TTL: ${routeMaxTtlSec}s).`,
            },
            400,
          )
        }
        if (parsed.expiresAt !== undefined) {
          const expMs = Date.parse(parsed.expiresAt)
          if (!Number.isFinite(expMs) || expMs > Date.now() + routeMaxTtlSec * 1000) {
            return buildPrivateJsonResponse(
              {
                ok: false,
                code: 'VALIDATION_ERROR',
                error: 'ttl_exceeds_policy',
                message: `Requested expiresAt exceeds maximum allowed TTL of ${routeMaxTtlSec}s.`,
              },
              400,
            )
          }
        } else if (parsed.ttlSec !== undefined) {
          if (parsed.ttlSec > routeMaxTtlSec) {
            return buildPrivateJsonResponse(
              {
                ok: false,
                code: 'VALIDATION_ERROR',
                error: 'ttl_exceeds_policy',
                message: `Requested ttlSec exceeds maximum allowed TTL of ${routeMaxTtlSec}s.`,
              },
              400,
            )
          }
        } else {
          effectiveTtlSec = Math.min(
            options.storeOptions?.defaultTtlSec ?? DEFAULT_TTL_SEC,
            routeMaxTtlSec,
          )
        }
      }

      const store = resolveStore(runtime, request)
      const created = await store.create({
        kind: parsed.kind,
        title: parsed.title,
        payload: parsed.payload,
        whiteLabel: parsed.whiteLabel,
        status: parsed.status,
        ttlSec: effectiveTtlSec,
        expiresAt: parsed.expiresAt,
        createdBy: authorizedCreatedBy,
        ...(options.redact !== undefined ? { redact: options.redact } : {}),
      })

      await emitViralEventSafe({
        eventName: 'share_created',
        artifactId: created.artifact.id,
        kind: created.artifact.kind,
        whiteLabel: created.artifact.whiteLabel,
        createdBy: created.artifact.createdBy,
      })

      const shareUrl = options.buildShareUrl
        ? options.buildShareUrl(created.token, created.artifact, request)
        : undefined

      return buildPrivateJsonResponse(
        {
          ok: true,
          token: created.token,
          ...(shareUrl ? { shareUrl } : {}),
          artifact: sanitizeArtifactForOutput(created.artifact, escapeText, {
            isPublic: false,
            exposeReviewerEmail: true,
          }),
        },
        201,
      )
    } catch (err) {
      return toShareErrorResponse(err)
    }
  }

  async function handleGet(
    request: Request,
    token: string,
    runtime?: TRuntime,
  ): Promise<Response> {
    try {
      const store = resolveStore(runtime, request)
      const artifact = await store.getByToken(token)
      if (!artifact) {
        return buildPrivateJsonResponse(
          { ok: false, code: 'NOT_FOUND', message: 'Share artifact not found.' },
          404,
        )
      }
      if (artifact.status === 'expired') {
        return buildPrivateJsonResponse(
          {
            ok: false,
            code: 'EXPIRED',
            error: 'expired',
            message: 'Share artifact has expired.',
            artifact: {
              id: artifact.id,
              kind: artifact.kind,
              title: escapeText ? escapeShareHtml(artifact.title) : artifact.title,
              status: 'expired' as const,
              expiresAt: artifact.expiresAt,
            },
          },
          410,
        )
      }
      const viewerId = await resolveViewerIdSafe(request, runtime)
      const isPeer = !(artifact.createdBy && viewerId && artifact.createdBy === viewerId)
      await emitViralEventSafe({
        eventName: 'share_opened',
        artifactId: artifact.id,
        kind: artifact.kind,
        isPeer,
        viewCount: artifact.viewCount,
        viewerId,
      })

      return buildPrivateJsonResponse(
        {
          ok: true,
          artifact: sanitizeArtifactForOutput(artifact, escapeText, {
            isPublic: true,
            exposeReviewerEmail,
          }),
        },
        200,
      )
    } catch (err) {
      return toShareErrorResponse(err)
    }
  }

  async function handleReview(
    request: Request,
    token: string,
    runtime?: TRuntime,
  ): Promise<Response> {
    try {
      const body = await readJsonBody(request, maxBodyBytes)
      const parsed = recordShareReviewInputSchema.parse(body)
      const store = resolveStore(runtime, request)
      const result = await store.recordReview({
        token,
        decision: parsed.decision,
        reviewerName: parsed.reviewerName,
        reviewerEmail: parsed.reviewerEmail || null,
        comment: parsed.comment || null,
      })
      return buildPrivateJsonResponse(
        {
          ok: true,
          review: sanitizeReviewForOutput(result.review, escapeText, exposeReviewerEmail),
          artifact: sanitizeArtifactForOutput(result.artifact, escapeText, {
            isPublic: true,
            exposeReviewerEmail,
          }),
        },
        200,
      )
    } catch (err) {
      return toShareErrorResponse(err)
    }
  }

  async function handleRevoke(
    request: Request,
    token: string,
    runtime?: TRuntime,
  ): Promise<Response> {
    try {
      if (!options.authorizeRevoke) {
        return buildPrivateJsonResponse(
          {
            ok: false,
            code: 'revoke_authorization_required',
            error: 'revoke_authorization_required',
            message: 'Share artifact revocation requires `authorizeRevoke` to be configured.',
          },
          403,
        )
      }

      const decision = await options.authorizeRevoke(request, token, runtime as TRuntime)
      if (!decision || !decision.allowed) {
        const status = decision?.status ?? 403
        return buildPrivateJsonResponse(
          {
            ok: false,
            code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN',
            message: decision?.message ?? 'Not authorized to revoke this share artifact.',
          },
          status,
        )
      }

      const trimmedToken = typeof token === 'string' ? token.trim() : ''
      if (!trimmedToken || !TOKEN_FORMAT_RE.test(trimmedToken)) {
        return buildPrivateJsonResponse(
          { ok: false, code: 'NOT_FOUND', message: 'Share artifact not found.' },
          404,
        )
      }

      const store = resolveStore(runtime, request)
      const target =
        decision.createdBy !== undefined && decision.createdBy !== null
          ? { token: trimmedToken, createdBy: decision.createdBy }
          : { token: trimmedToken }
      const res = await store.revoke(target)
      if (!res.revoked) {
        return buildPrivateJsonResponse(
          { ok: false, code: 'NOT_FOUND', message: 'Share artifact not found or already revoked.' },
          404,
        )
      }

      return buildPrivateJsonResponse({ ok: true, revoked: true }, 200)
    } catch (err) {
      return toShareErrorResponse(err)
    }
  }

  async function handlePublicView(
    request: Request,
    token: string,
    runtime?: TRuntime,
  ): Promise<Response> {
    try {
      const store = resolveStore(runtime, request)
      const artifact = await store.getByToken(token)
      if (!artifact) {
        return buildPrivateHtmlResponse(
          renderStatusHtmlPage('Snapshot Not Found', 'This share link is invalid or has been revoked.'),
          404,
        )
      }
      if (artifact.status === 'expired') {
        return buildPrivateHtmlResponse(
          renderStatusHtmlPage('Snapshot Expired', 'This share link has expired and is no longer available.'),
          410,
        )
      }

      const viewerId = await resolveViewerIdSafe(request, runtime)
      const isPeer = !(artifact.createdBy && viewerId && artifact.createdBy === viewerId)
      await emitViralEventSafe({
        eventName: 'share_opened',
        artifactId: artifact.id,
        kind: artifact.kind,
        isPeer,
        viewCount: artifact.viewCount,
        viewerId,
      })

      let requestOrigin = ''
      try {
        const parsed = new URL(request.url)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          requestOrigin = parsed.origin
        }
      } catch {
        // fallback empty origin
      }

      const html = renderShareArtifactHtml(artifact, {
        ...options.publicBranding,
        token,
        publicBasePath: publicBasePath ?? '/s',
        baseOrigin: options.publicBranding?.baseOrigin ?? requestOrigin,
      })
      return buildPrivateHtmlResponse(html, 200)
    } catch {
      return buildPrivateHtmlResponse(
        renderStatusHtmlPage('Snapshot Unavailable', 'Unable to load this share snapshot right now.'),
        500,
      )
    }
  }

  async function handleOgImage(
    request: Request,
    token: string,
    runtime?: TRuntime,
  ): Promise<Response> {
    try {
      const store = resolveStore(runtime, request)
      const artifact = await store.getByToken(token, { incrementView: false })
      if (!artifact) {
        return buildPrivateSvgResponse(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630"><rect width="1200" height="630" fill="#09090b"/><text x="600" y="325" text-anchor="middle" fill="#a1a1aa" font-family="sans-serif" font-size="32">Snapshot Not Found</text></svg>',
          404,
        )
      }
      if (artifact.status === 'expired') {
        return buildPrivateSvgResponse(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630"><rect width="1200" height="630" fill="#09090b"/><text x="600" y="325" text-anchor="middle" fill="#a1a1aa" font-family="sans-serif" font-size="32">Snapshot Expired</text></svg>',
          410,
        )
      }
      const svg = renderShareArtifactOgSvg(artifact, options.publicBranding)
      return buildPrivateSvgResponse(svg, 200)
    } catch {
      return buildPrivateSvgResponse(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630"><rect width="1200" height="630" fill="#09090b"/><text x="600" y="325" text-anchor="middle" fill="#a1a1aa" font-family="sans-serif" font-size="32">Snapshot Unavailable</text></svg>',
        500,
      )
    }
  }

  async function handleRequest(request: Request, runtime?: TRuntime): Promise<Response | null> {
    const pathname = new URL(request.url, 'https://share.invalid').pathname
    const method = request.method.toUpperCase()
    const match = extractRouteParamToken(pathname, basePath)
    if (match.kind === 'create' && method === 'POST') {
      return handleCreate(request, runtime)
    }
    if (match.kind === 'get' && match.token && method === 'GET') {
      return handleGet(request, match.token, runtime)
    }
    if (match.kind === 'get' && match.token && method === 'DELETE') {
      return handleRevoke(request, match.token, runtime)
    }
    if (match.kind === 'review' && match.token && method === 'POST') {
      return handleReview(request, match.token, runtime)
    }
    if (match.kind === 'revoke' && match.token && method === 'POST') {
      return handleRevoke(request, match.token, runtime)
    }
    if (publicBasePath && method === 'GET') {
      const publicMatch = extractPublicRouteParamToken(pathname, publicBasePath)
      if (publicMatch.kind === 'view' && publicMatch.token) {
        return handlePublicView(request, publicMatch.token, runtime)
      }
      if (publicMatch.kind === 'og' && publicMatch.token) {
        return handleOgImage(request, publicMatch.token, runtime)
      }
    }
    return null
  }

  function resolveHonoTokenParam(
    c: ShareArtifactHonoContextLike<TRuntime>,
    customBasePath = basePath,
  ): string {
    const fromParam = typeof c.req.param === 'function' ? c.req.param('token') : undefined
    if (typeof fromParam === 'string' && fromParam.length > 0) {
      return fromParam
    }
    const pathname = new URL(c.req.raw.url, 'https://share.invalid').pathname
    const apiMatch = extractRouteParamToken(pathname, customBasePath)
    if (apiMatch.token) return apiMatch.token
    if (publicBasePath) {
      const pubMatch = extractPublicRouteParamToken(pathname, publicBasePath)
      if (pubMatch.token) return pubMatch.token
    }
    return ''
  }

  function mount(app: ShareArtifactHonoAppLike<TRuntime>): void {
    app.post(basePath, (c) => handleCreate(c.req.raw, c.env))
    app.get(`${basePath}/:token`, (c) => handleGet(c.req.raw, resolveHonoTokenParam(c), c.env))
    app.post(`${basePath}/:token/review`, (c) =>
      handleReview(c.req.raw, resolveHonoTokenParam(c), c.env),
    )
    if (typeof app.delete === 'function') {
      app.delete(`${basePath}/:token`, (c) =>
        handleRevoke(c.req.raw, resolveHonoTokenParam(c), c.env),
      )
    }
    if (options.authorizeRevoke) {
      app.post(`${basePath}/:token/revoke`, (c) =>
        handleRevoke(c.req.raw, resolveHonoTokenParam(c), c.env),
      )
    }
    if (publicBasePath) {
      app.get(`${publicBasePath}/:token`, (c) =>
        handlePublicView(c.req.raw, resolveHonoTokenParam(c, publicBasePath), c.env),
      )
      app.get(`${publicBasePath}/:token/og.svg`, (c) =>
        handleOgImage(c.req.raw, resolveHonoTokenParam(c, publicBasePath), c.env),
      )
    }
  }

  return {
    basePath,
    ...(publicBasePath ? { publicBasePath } : {}),
    handleCreate,
    handleGet,
    handleReview,
    handleRevoke,
    handlePublicView,
    handleOgImage,
    handleRequest,
    mount,
  }
}
