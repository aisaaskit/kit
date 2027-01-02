import { z } from 'zod'
import {
  MAX_SYSTEM_ENVELOPE_STRING_LENGTH,
  SYSTEM_ENVELOPE_PROP_KEYS,
  type FirstPartyEvent,
  type TargetEnv,
} from '@aisaaskit/core'
import type { SqlBatchStatement, SqlDatabaseAdapter, SqlDialect } from './adapters.js'
import {
  ACQUISITION_TYPES,
  classifyTrafficEvent,
  createDashboardEventForwarder,
  DEFAULT_BOT_USER_AGENT_PATTERNS,
  DEFAULT_QA_UTM_SOURCES,
  FIRST_CLASS_ATTRIBUTION_CHANNELS,
  isBotUserAgent,
  isUnauthenticatedMcpHandshake,
  normalizeAcquisitionType,
  normalizeAttributionChannel,
  resolveAcquisitionType,
  resolveAttributionChannel,
  type AcquisitionType,
  type AcquisitionTypeSignals,
  type AttributionChannel,
  type AttributionChannelSignals,
  type EdgeCfMetadata,
  type EdgeExecutionContextLike,
  type ServiceBindingFetcher,
  type TrafficClassifierConfig,
} from './analytics.js'

export {
  ACQUISITION_TYPES,
  DEFAULT_BOT_USER_AGENT_PATTERNS,
  FIRST_CLASS_ATTRIBUTION_CHANNELS,
  isBotUserAgent,
  isUnauthenticatedMcpHandshake,
  normalizeAcquisitionType,
  normalizeAttributionChannel,
  resolveAcquisitionType,
  resolveAttributionChannel,
  type AcquisitionType,
  type AcquisitionTypeSignals,
  type AttributionChannel,
  type AttributionChannelSignals,
}

/**
 * Server-side first-party tracking for AISaaS Workers (`POST /e`, `POST /api/events`).
 *
 * Single source of truth for: authoritative env stamping, project id, QA/internal
 * classification, batch parsing, in-batch dedup, D1 persistence and Dashboard forwarding.
 */

export const CollectEventPayloadSchema = z.object({
  event_id: z.string().min(1).optional(),
  /** Ignored: the Worker's configured project id is authoritative. */
  project_id: z.string().min(1).optional(),
  /** Ignored: the Worker's `ENVIRONMENT` binding is authoritative. */
  env: z.enum(['local', 'sandbox', 'production']).optional(),
  event_name: z.string().min(1),
  occurred_at: z.string().optional(),
  actor_key: z.string().min(1).optional(),
  visitor_id: z.string().min(1).default('ephemeral-anon'),
  session_id: z.string().min(1).optional(),
  operation_id: z.string().min(1).optional(),
  path: z.string().min(1).default('/'),
  is_internal: z.boolean().optional(),
  utm_source: z.string().optional(),
  first_touch_utm_source: z.string().optional(),
  utm_content: z.string().optional(),
  placement: z.string().optional(),
  acquisition_type: z.string().optional(),
  first_touch_content_id: z.string().optional(),
  ref_share_id: z.string().optional(),
  cross_domain_vid: z.string().optional(),
  channel: z.string().optional(),
  referrer: z.string().optional(),
  props: z.record(z.unknown()).default({}),
})

export type CollectEventPayload = z.infer<typeof CollectEventPayloadSchema>

export const CollectEventBatchSchema = z.object({
  events: z.array(CollectEventPayloadSchema).min(1).max(500),
})

export function parseCollectEventPayloads(rawBody: unknown):
  | { ok: true; isBatch: boolean; events: CollectEventPayload[] }
  | { ok: false; issues: z.ZodIssue[] } {
  if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && 'events' in rawBody) {
    const batch = CollectEventBatchSchema.safeParse(rawBody)
    if (!batch.success) return { ok: false, issues: batch.error.issues }
    return { ok: true, isBatch: true, events: batch.data.events }
  }
  const single = CollectEventPayloadSchema.safeParse(rawBody)
  if (!single.success) return { ok: false, issues: single.error.issues }
  return { ok: true, isBatch: false, events: [single.data] }
}

/**
 * Authoritatively normalize the Worker runtime environment binding (`c.env.ENVIRONMENT`).
 * Unknown/missing values fall back to `production`. Never use client-supplied `event.env`.
 */
export function normalizeRuntimeEnv(env?: string): TargetEnv {
  const normalized = env?.trim().toLowerCase()
  if (normalized === 'local' || normalized === 'sandbox' || normalized === 'production') {
    return normalized
  }
  return 'production'
}

export interface QaIsolationResult {
  is_internal: boolean
  traffic: 'human' | 'internal' | 'bot'
  reasons: string[]
}

export interface TrafficSignals {
  visitor_id: string
  event_name?: string
  path?: string
  utm_source?: string
  first_touch_utm_source?: string
  is_internal?: boolean
  props?: Record<string, unknown>
}

function extractRequestCfMetadata(req: Request): EdgeCfMetadata | undefined {
  const rawCf = (req as Request & { cf?: Record<string, unknown> | null }).cf
  if (!rawCf || typeof rawCf !== 'object') return undefined
  const rawAsn = rawCf.asn
  const asn =
    typeof rawAsn === 'number' && Number.isFinite(rawAsn)
      ? rawAsn
      : typeof rawAsn === 'string' && /^\d+$/.test(rawAsn.trim())
        ? Number.parseInt(rawAsn.trim(), 10)
        : undefined
  const rawOrg =
    typeof rawCf.asOrganization === 'string'
      ? rawCf.asOrganization
      : typeof rawCf.as_organization === 'string'
        ? rawCf.as_organization
        : undefined
  const country = typeof rawCf.country === 'string' ? rawCf.country : undefined
  if (asn === undefined && !rawOrg && !country) return undefined
  return {
    ...(country ? { country } : {}),
    ...(asn !== undefined ? { asn } : {}),
    ...(rawOrg ? { asOrganization: rawOrg } : {}),
  }
}

/**
 * 5-layer QA, internal & edge ASN bot traffic classification (statistics only, never grants permissions):
 * Delegates to `analytics.ts:classifyTrafficEvent` so Cloudflare `request.cf` cloud/crawler ASNs
 * & AS organizations classify as `traffic: 'bot'`, while QA/internal signals (`utm_source=qa`,
 * `?qa=1|true`, `?internal=1`, `X-AISaaS-QA: 1`, `aisaas_qa=1` cookie, `is_internal: true`,
 * `qa-*`/`ephemeral-*` visitor ids) classify as `traffic: 'internal'`.
 * Real visitors (incl. `visitor-*` / `v_*` ids) on human residential/mobile ASNs stay `human`.
 */
export function classifyTraffic(
  req: Request,
  signals: TrafficSignals,
  classifierConfig?: TrafficClassifierConfig,
): QaIsolationResult {
  const propsUtmSource =
    typeof signals.props?.utm_source === 'string' ? signals.props.utm_source : undefined
  const effectiveUtmSource =
    signals.utm_source && signals.utm_source.trim().length > 0
      ? signals.utm_source
      : propsUtmSource

  const base = classifyTrafficEvent(
    {
      visitorId: signals.visitor_id,
      eventName: signals.event_name,
      utmSource: effectiveUtmSource,
      firstTouchUtmSource: signals.first_touch_utm_source,
      props: signals.props,
      url: req.url,
      headers: req.headers,
      cf: extractRequestCfMetadata(req),
    },
    classifierConfig,
  )

  const reasons = [...base.reasons]
  if (
    reasons.includes('layer3_unauthenticated_mcp_handshake') &&
    !reasons.includes('unauthenticated_mcp_handshake')
  ) {
    reasons.push('unauthenticated_mcp_handshake')
  }
  if (
    reasons.includes('layer3_bot_user_agent') &&
    !reasons.includes('bot_user_agent')
  ) {
    reasons.push('bot_user_agent')
  }

  if (signals.is_internal === true && !base.is_internal) {
    reasons.push('internal_qa_flag')
    return {
      is_internal: true,
      traffic: 'internal',
      reasons,
    }
  }

  return {
    is_internal: base.is_internal,
    traffic: base.traffic,
    reasons,
  }
}

export interface TrackingStatementLike {
  bind(...values: unknown[]): TrackingStatementLike
  run(): Promise<unknown>
}

export interface TrackingPreparedDatabaseLike {
  readonly dialect?: SqlDialect
  prepare(query: string): TrackingStatementLike
  batch?(statements: TrackingStatementLike[]): Promise<unknown>
}

export type TrackingDatabaseLike = TrackingPreparedDatabaseLike | SqlDatabaseAdapter

/** Worker bindings read by the collector. */
export interface TrackingEnvBindings {
  ENVIRONMENT?: string
  AISAAS_PROJECT_ID?: string
  AISAAS_DASHBOARD_URL?: string
  AISAAS_DASHBOARD_TOKEN?: string
  DASHBOARD_API_TOKEN?: string
  DASHBOARD?: ServiceBindingFetcher
  DB?: TrackingDatabaseLike
}

/** Structural subset of a `defineTracking` event definition. */
export interface TrackingEventDefinitionLike {
  source: 'client' | 'server' | 'both'
  properties: { safeParse(value: unknown): { success: boolean; data?: unknown } }
}

const TRACKING_SYSTEM_CONTEXT_KEYS = new Set<string>([
  ...SYSTEM_ENVELOPE_PROP_KEYS,
  'utm_term',
  'utm_content',
])

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
}

function isValidSystemContextPrimitive(val: unknown): val is string | boolean | number {
  return (
    typeof val === 'string' ||
    typeof val === 'boolean' ||
    (typeof val === 'number' && Number.isFinite(val))
  )
}

function normalizeSystemContextValue(val: string | boolean | number): string | boolean | number {
  if (typeof val === 'string' && val.length > MAX_SYSTEM_ENVELOPE_STRING_LENGTH) {
    return val.slice(0, MAX_SYSTEM_ENVELOPE_STRING_LENGTH)
  }
  return val
}

function extractDeclaredZodObjectKeys(
  schema: unknown,
  seen = new WeakSet<object>(),
): Set<string> | null {
  if (!schema || typeof schema !== 'object' || seen.has(schema)) return null
  seen.add(schema)
  const def = (schema as { _def?: Record<string, unknown> })._def
  if (!def) return null
  const typeName = def.typeName
  if (typeName === 'ZodObject') {
    const rawShape =
      typeof def.shape === 'function'
        ? (def.shape as () => Record<string, unknown>)()
        : def.shape
    return isPlainRecord(rawShape) ? new Set(Object.keys(rawShape)) : new Set()
  }
  if (typeName === 'ZodEffects' && def.schema && typeof def.schema === 'object') {
    return extractDeclaredZodObjectKeys(def.schema, seen)
  }
  if (
    (typeName === 'ZodOptional' ||
      typeName === 'ZodNullable' ||
      typeName === 'ZodDefault' ||
      typeName === 'ZodReadonly' ||
      typeName === 'ZodCatch' ||
      typeName === 'ZodBranded') &&
    (def.innerType || def.type)
  ) {
    return extractDeclaredZodObjectKeys(def.innerType ?? def.type, seen)
  }
  if (typeName === 'ZodPipeline' && def.in) {
    return extractDeclaredZodObjectKeys(def.in, seen)
  }
  if (typeName === 'ZodIntersection' && def.left && def.right) {
    const left = extractDeclaredZodObjectKeys(def.left, seen)
    const right = extractDeclaredZodObjectKeys(def.right, seen)
    if (!left && !right) return null
    return new Set([...(left ?? []), ...(right ?? [])])
  }
  if (
    (typeName === 'ZodUnion' || typeName === 'ZodDiscriminatedUnion') &&
    Array.isArray(def.options)
  ) {
    const merged = new Set<string>()
    let found = false
    for (const opt of def.options) {
      const sub = extractDeclaredZodObjectKeys(opt, seen)
      if (sub) {
        found = true
        for (const k of sub) merged.add(k)
      }
    }
    return found ? merged : null
  }
  return null
}

function parseTrackingEventPropsWithSystemContext(
  propertiesSchema: TrackingEventDefinitionLike['properties'],
  rawProps: Record<string, unknown>,
): { ok: true; data: Record<string, unknown> } | { ok: false } {
  const declaredKeys = extractDeclaredZodObjectKeys(propertiesSchema)
  let inputForParse: Record<string, unknown> = rawProps
  let extractedContext: Record<string, string | boolean | number> | null = null

  if (declaredKeys !== null) {
    const sanitizedInput: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(rawProps)) {
      if (!declaredKeys.has(key) && TRACKING_SYSTEM_CONTEXT_KEYS.has(key)) {
        if (isValidSystemContextPrimitive(val)) {
          if (!extractedContext) extractedContext = {}
          extractedContext[key] = normalizeSystemContextValue(val)
        }
        continue
      }
      sanitizedInput[key] = val
    }
    inputForParse = sanitizedInput
  } else {
    for (const key of TRACKING_SYSTEM_CONTEXT_KEYS) {
      if (Object.hasOwn(rawProps, key) && isValidSystemContextPrimitive(rawProps[key])) {
        if (!extractedContext) extractedContext = {}
        extractedContext[key] = normalizeSystemContextValue(rawProps[key])
      }
    }
  }

  const parsed = propertiesSchema.safeParse(inputForParse)
  if (!parsed.success) {
    return { ok: false }
  }

  let cleaned: Record<string, unknown> = isPlainRecord(parsed.data)
    ? { ...parsed.data }
    : { ...inputForParse }
  if (extractedContext) {
    for (const [key, val] of Object.entries(extractedContext)) {
      if (!Object.hasOwn(cleaned, key)) {
        cleaned[key] = val
      }
    }
  }
  return { ok: true, data: cleaned }
}

export interface TrackingConfig {
  /** Fallback when the `AISAAS_PROJECT_ID` binding is unset. */
  projectId: string
  /** `tracking.events` from `defineTracking`; unknown names and server-only events are rejected. */
  events: Readonly<Record<string, TrackingEventDefinitionLike>>
  /** Capability gate; when it returns false the collector responds 404. */
  enabled?: () => boolean
  /** Respond 503 when the `DB` binding is missing (default: persist only if present). */
  requireDatabase?: boolean
  /** Route paths registered by `createTrackingRoutes` (default `['/e', '/api/events']`). */
  paths?: readonly string[]
  /** Optional custom 5-layer anti-bot & internal ASN classifier config. */
  trafficClassifier?: TrafficClassifierConfig
  /** Optional SQL dialect override (`'sqlite' | 'postgres' | 'mysql'`; auto-detected from `DB.dialect` when omitted). */
  dialect?: SqlDialect
}

export const DEFAULT_TRACKING_PATHS = ['/e', '/api/events'] as const

/** Prefix applied to client-supplied event ids so they never collide with server event ids. */
export const CLIENT_EVENT_ID_PREFIX = 'client:'

export function buildInsertFirstPartyEventSql(dialect: SqlDialect = 'sqlite'): string {
  if (dialect === 'mysql') {
    return 'INSERT IGNORE INTO first_party_events (event_id, event_name, visitor_id, path, is_internal, traffic, utm_source, props_json, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  }
  return 'INSERT INTO first_party_events (event_id, event_name, visitor_id, path, is_internal, traffic, utm_source, props_json, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING'
}

function isPreparedTrackingDb(db: TrackingDatabaseLike): db is TrackingPreparedDatabaseLike {
  return 'prepare' in db && typeof db.prepare === 'function'
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const DEFAULT_MAX_TRACKING_BODY_BYTES = 256 * 1024
const trackingTextEncoder = new TextEncoder()

/**
 * Same-origin first-party event collector. Accepts a single event or `{ events: [...] }`.
 * Env and project id are always stamped from Worker bindings, never from the client.
 */
export async function handleCollectEvents(
  request: Request,
  env: TrackingEnvBindings | undefined,
  config: TrackingConfig,
  ctx?: EdgeExecutionContextLike | null,
): Promise<Response> {
  const contentLengthHeader = request.headers.get('content-length')
  if (contentLengthHeader) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(declaredBytes) && declaredBytes > DEFAULT_MAX_TRACKING_BODY_BYTES) {
      return json({ ok: false, error: 'Payload too large' }, 413)
    }
  }

  let rawBody: unknown
  try {
    const rawText = await request.text()
    if (trackingTextEncoder.encode(rawText).byteLength > DEFAULT_MAX_TRACKING_BODY_BYTES) {
      return json({ ok: false, error: 'Payload too large' }, 413)
    }
    rawBody = JSON.parse(rawText)
  } catch {
    return json({ ok: false, error: 'Invalid JSON payload' }, 400)
  }

  const parsed = parseCollectEventPayloads(rawBody)
  if (!parsed.ok) {
    return json({ ok: false, error: 'Invalid event schema', issues: parsed.issues }, 400)
  }

  if (config.enabled && !config.enabled()) return new Response('404 Not Found', { status: 404 })
  const db = env?.DB
  if (config.requireDatabase && !db) return json({ error: 'Database unavailable' }, 503)

  const envName = normalizeRuntimeEnv(env?.ENVIRONMENT)
  const projectId = env?.AISAAS_PROJECT_ID?.trim() || config.projectId
  const resolvedDialect: SqlDialect = config.dialect ?? db?.dialect ?? 'sqlite'
  const insertEventSql = buildInsertFirstPartyEventSql(resolvedDialect)

  const statements: TrackingStatementLike[] = []
  const sqlStatements: SqlBatchStatement[] = []
  const accepted: string[] = []
  const rejected: Array<{ event_id: string; reason: string }> = []
  const forwardedEvents: FirstPartyEvent[] = []
  const seen = new Set<string>()
  let firstClassification: QaIsolationResult | null = null

  for (const item of parsed.events) {
    const eventId = item.event_id
      ? CLIENT_EVENT_ID_PREFIX + item.event_id
      : `ev-${crypto.randomUUID()}`
    if (seen.has(eventId)) continue
    seen.add(eventId)

    const def = Object.hasOwn(config.events, item.event_name)
      ? config.events[item.event_name]
      : undefined
    if (!def) {
      const reason = `Unknown tracking event "${item.event_name}"`
      if (!parsed.isBatch) return json({ ok: false, error: reason }, 400)
      rejected.push({ event_id: eventId, reason })
      continue
    }
    if (def.source === 'server') {
      if (!parsed.isBatch) return json({ error: 'Invalid client event' }, 400)
      rejected.push({ event_id: eventId, reason: 'Invalid client event' })
      continue
    }
    const validatedPropsResult = parseTrackingEventPropsWithSystemContext(def.properties, item.props)
    if (!validatedPropsResult.ok) {
      if (!parsed.isBatch) return json({ error: 'Invalid client event' }, 400)
      rejected.push({ event_id: eventId, reason: 'Invalid client event' })
      continue
    }
    const sanitizedProps = validatedPropsResult.data

    const classification = classifyTraffic(
      request,
      { ...item, props: sanitizedProps },
      config.trafficClassifier,
    )
    if (!firstClassification) firstClassification = classification
    const occurredAt = item.occurred_at ?? new Date().toISOString()

    const resolvedChannel = resolveAttributionChannel({
      channel: item.channel,
      utmSource: item.utm_source,
      firstTouchUtmSource: item.first_touch_utm_source,
      referrer: item.referrer ?? request.headers.get('referer'),
      path: item.path,
      eventName: item.event_name,
      origin: request.headers.get('origin'),
      clientHeader: request.headers.get('x-aisaas-client'),
      isInternal: classification.is_internal,
      props: sanitizedProps,
    })
    const isInternal = classification.is_internal || resolvedChannel === 'internal'
    const traffic = isInternal ? 'internal' : classification.traffic
    if (isInternal && firstClassification === classification && !classification.is_internal) {
      firstClassification = {
        ...classification,
        is_internal: true,
        traffic: 'internal',
        reasons: [...classification.reasons, 'channel=internal'],
      }
    }
    const isFirstClassChannel =
      resolvedChannel === 'mcp' || resolvedChannel === 'chrome_extension'
    const rawUtmSource = item.utm_source?.trim() || undefined
    const effectiveUtmSource =
      rawUtmSource ?? (isFirstClassChannel ? resolvedChannel : undefined)
    const nonEmptyPropChannel =
      typeof sanitizedProps.channel === 'string' && sanitizedProps.channel.trim().length > 0
        ? sanitizedProps.channel.trim()
        : undefined
    const normalizedItemChannel = normalizeAttributionChannel(item.channel)
    const eventProps: Record<string, unknown> = {
      ...sanitizedProps,
      ...(item.referrer ? { referrer: item.referrer } : {}),
    }
    if (resolvedChannel === 'internal') {
      eventProps.channel = 'internal'
    } else if ((normalizedItemChannel || isFirstClassChannel) && !nonEmptyPropChannel) {
      eventProps.channel = normalizedItemChannel ?? resolvedChannel
    }

    const rawUtmContent =
      item.utm_content?.trim() ||
      (typeof sanitizedProps.utm_content === 'string' ? sanitizedProps.utm_content.trim() : '') ||
      undefined
    const rawPlacement =
      item.placement?.trim() ||
      (typeof sanitizedProps.placement === 'string' ? sanitizedProps.placement.trim() : '') ||
      undefined
    const rawFirstTouchContentId =
      item.first_touch_content_id?.trim() ||
      (typeof sanitizedProps.first_touch_content_id === 'string'
        ? sanitizedProps.first_touch_content_id.trim()
        : '') ||
      undefined
    const rawRefShareId =
      item.ref_share_id?.trim() ||
      (typeof sanitizedProps.ref_share_id === 'string' ? sanitizedProps.ref_share_id.trim() : '') ||
      undefined
    const rawCrossDomainVid =
      item.cross_domain_vid?.trim() ||
      (typeof sanitizedProps.cross_domain_vid === 'string'
        ? sanitizedProps.cross_domain_vid.trim()
        : '') ||
      undefined
    const rawAcquisitionType =
      item.acquisition_type?.trim() ||
      (typeof sanitizedProps.acquisition_type === 'string'
        ? sanitizedProps.acquisition_type.trim()
        : '') ||
      undefined
    const resolvedAcquisitionType =
      (rawAcquisitionType
        ? normalizeAcquisitionType(rawAcquisitionType) ?? rawAcquisitionType
        : undefined) ??
      resolveAcquisitionType({
        channel: item.channel,
        utmSource: effectiveUtmSource,
        firstTouchUtmSource: item.first_touch_utm_source,
        utmContent: rawUtmContent,
        placement: rawPlacement,
        firstTouchContentId: rawFirstTouchContentId,
        refShareId: rawRefShareId,
        referrer: item.referrer ?? request.headers.get('referer'),
        path: item.path,
        eventName: item.event_name,
        origin: request.headers.get('origin'),
        clientHeader: request.headers.get('x-aisaas-client'),
        isInternal,
        props: sanitizedProps,
      })

    if (db) {
      const d1Props: Record<string, unknown> = {
        ...eventProps,
        ...(rawUtmContent ? { utm_content: rawUtmContent } : {}),
        ...(rawPlacement ? { placement: rawPlacement } : {}),
        acquisition_type: resolvedAcquisitionType,
        ...(rawFirstTouchContentId ? { first_touch_content_id: rawFirstTouchContentId } : {}),
        ...(rawRefShareId ? { ref_share_id: rawRefShareId } : {}),
        ...(rawCrossDomainVid ? { cross_domain_vid: rawCrossDomainVid } : {}),
      }
      const params = [
        eventId,
        item.event_name,
        item.visitor_id,
        item.path,
        isInternal ? 1 : 0,
        traffic,
        effectiveUtmSource ?? null,
        JSON.stringify(d1Props),
        occurredAt,
      ]
      if (isPreparedTrackingDb(db)) {
        statements.push(db.prepare(insertEventSql).bind(...params))
      } else {
        sqlStatements.push({ sql: insertEventSql, params })
      }
    }

    accepted.push(eventId)
    forwardedEvents.push({
      event_id: eventId,
      project_id: projectId,
      env: envName,
      event_name: item.event_name,
      occurred_at: occurredAt,
      actor_key: item.actor_key ?? `anon:${item.visitor_id}`,
      visitor_id: item.visitor_id,
      ...(item.session_id ? { session_id: item.session_id } : {}),
      ...(item.operation_id ? { operation_id: item.operation_id } : {}),
      path: item.path,
      is_internal: isInternal,
      traffic,
      schema_version: '1.0.0',
      ...(effectiveUtmSource ? { utm_source: effectiveUtmSource } : {}),
      ...(item.first_touch_utm_source
        ? { first_touch_utm_source: item.first_touch_utm_source }
        : {}),
      ...(rawUtmContent ? { utm_content: rawUtmContent } : {}),
      ...(rawPlacement ? { placement: rawPlacement } : {}),
      acquisition_type: resolvedAcquisitionType,
      ...(rawFirstTouchContentId ? { first_touch_content_id: rawFirstTouchContentId } : {}),
      ...(rawRefShareId ? { ref_share_id: rawRefShareId } : {}),
      ...(rawCrossDomainVid ? { cross_domain_vid: rawCrossDomainVid } : {}),
      props: eventProps,
    })
  }

  if (db && statements.length > 0 && isPreparedTrackingDb(db)) {
    if (statements.length === 1 || !db.batch) {
      for (const stmt of statements) await stmt.run()
    } else {
      await db.batch(statements)
    }
  } else if (db && sqlStatements.length > 0 && !isPreparedTrackingDb(db)) {
    if (sqlStatements.length === 1 || typeof db.batch !== 'function') {
      for (const stmt of sqlStatements) await db.run(stmt.sql, stmt.params)
    } else {
      await db.batch(sqlStatements)
    }
  }

  forwardTrackingEvents(env, projectId, forwardedEvents, ctx)

  if (!parsed.isBatch && accepted.length === 1 && firstClassification) {
    return json({
      ok: true,
      event_id: accepted[0],
      is_internal: firstClassification.is_internal,
      traffic: firstClassification.traffic,
      accepted,
    })
  }
  return json({ ok: true, count: accepted.length, accepted, rejected })
}

/**
 * Forward events to the AISaaS Dashboard (service binding `DASHBOARD` or `AISAAS_DASHBOARD_URL`,
 * bearer `AISAAS_DASHBOARD_TOKEN` / `DASHBOARD_API_TOKEN`) in the background. No-op when unconfigured.
 */
export function forwardTrackingEvents(
  env: TrackingEnvBindings | undefined,
  projectId: string,
  events: readonly FirstPartyEvent[],
  ctx?: EdgeExecutionContextLike | null,
): void {
  const token = env?.AISAAS_DASHBOARD_TOKEN ?? env?.DASHBOARD_API_TOKEN
  const baseUrl = env?.AISAAS_DASHBOARD_URL
  if (!token || (!env?.DASHBOARD && !baseUrl) || events.length === 0) return
  void createDashboardEventForwarder({
    baseUrl,
    projectId,
    env: normalizeRuntimeEnv(env?.ENVIRONMENT),
    token,
    serviceBinding: env?.DASHBOARD,
  }).forwardInBackground(ctx, events)
}

/** Minimal Hono-compatible request context. */
export interface TrackingRouteContext {
  req: { raw: Request }
  env: TrackingEnvBindings | undefined
  readonly executionCtx: EdgeExecutionContextLike
}

export interface TrackingRouteApp {
  post(path: string, handler: (c: TrackingRouteContext) => Promise<Response>): unknown
}

function safeExecutionCtx(c: TrackingRouteContext): EdgeExecutionContextLike | undefined {
  try {
    return c.executionCtx
  } catch {
    return undefined // Hono throws outside Workers (tests, Node)
  }
}

/** Hono-compatible route handler: `app.post('/e', collectEvents)`. */
export function createCollectHandler(
  config: TrackingConfig,
): (c: TrackingRouteContext) => Promise<Response> {
  return (c) => handleCollectEvents(c.req.raw, c.env, config, safeExecutionCtx(c))
}

/** Register the collector on every `config.paths` entry (default `POST /e` and `POST /api/events`). */
export function createTrackingRoutes(app: TrackingRouteApp, config: TrackingConfig): void {
  const handler = createCollectHandler(config)
  for (const path of config.paths ?? DEFAULT_TRACKING_PATHS) app.post(path, handler)
}
