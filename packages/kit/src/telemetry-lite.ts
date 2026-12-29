/**
 * Zero-dependency first-party telemetry forwarder & platform-agnostic ExecutionContext helper
 * for Tier-1 Cloudflare Workers (raw ESM workerd / Miniflare without Hono or Zod).
 *
 * IMPORTANT: Keep this file strictly zero-import (standard Web APIs only) so compiled
 * `dist/telemetry-lite.js` can be loaded directly by raw ESM workerd / Miniflare and
 * tree-shaken cleanly without pulling in heavy SDK dependencies.
 */

export const DEFAULT_TELEMETRY_LITE_TIMEOUT_MS = 3000

export const TELEMETRY_LITE_QA_UTM_SOURCES: readonly string[] = [
  'qa',
  'internal',
  'playwright',
  'patrol',
  'synthetic',
]

export const TELEMETRY_LITE_BOT_UA_PATTERNS: readonly RegExp[] = [
  /headlesschrome/i,
  /\bheadless\b/i,
  /\bplaywright\b/i,
  /\bpuppeteer\b/i,
  /\bphantomjs\b/i,
  /\bselenium\b/i,
  /\bwebdriver\b/i,
  /\blighthouse\b/i,
  /googlebot/i,
  /bingbot/i,
  /yandexbot/i,
  /baiduspider/i,
  /duckduckbot/i,
  /applebot/i,
  /ahrefsbot/i,
  /semrushbot/i,
  /gptbot/i,
  /claudebot/i,
  /perplexitybot/i,
  /oai-searchbot/i,
  /google-inspectiontool/i,
  /facebookexternalhit/i,
  /slackbot/i,
  /discordbot/i,
  /\bcrawler\b/i,
  /\bspider\b/i,
  /\bscraper\b/i,
  /\b(?:curl|wget|undici|python-requests|go-http-client|axios|node-fetch|libwww-perl|httpie)\b/i,
]

/**
 * Platform-agnostic structural equivalent of Cloudflare Workers' `ExecutionContext` (`waitUntil`).
 * Safe to reference in Hono, Cloudflare Workers, Node.js, and Vitest without triggering
 * TypeScript `TS2304: Cannot find name 'ExecutionContext'`.
 */
export interface WaitUntilContext {
  waitUntil?(promise: Promise<unknown>): void
}

/**
 * Structural shape for framework contexts (such as Hono `Context`) whose `executionCtx` getter
 * may throw outside Cloudflare Workers (for example in Node.js or Vitest).
 */
export interface ExecutionContextCarrier {
  readonly executionCtx?: WaitUntilContext | null
}

export interface TelemetryLiteServiceBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
}

export interface TelemetryLiteEnv {
  AISAAS_DASHBOARD_URL?: string
  AISAAS_DASHBOARD_TOKEN?: string
  AISAAS_API_TOKEN?: string
  DASHBOARD_API_TOKEN?: string
  AISAAS_PROJECT_ID?: string
  ENVIRONMENT?: string
  DASHBOARD?: TelemetryLiteServiceBinding
}

export interface TelemetryLiteEventPayload {
  event_id?: string
  event_name: string
  project_id?: string
  env?: string
  occurred_at?: string
  actor_key?: string
  visitor_id?: string
  session_id?: string
  operation_id?: string
  path?: string
  is_internal?: boolean
  traffic?: 'human' | 'internal' | 'bot'
  utm_source?: string
  first_touch_utm_source?: string
  referrer?: string
  country?: string
  props?: Record<string, unknown>
  [key: string]: unknown
}

export interface ForwardFirstPartyEventOptions {
  /** Override request timeout in milliseconds (default: 3000ms). */
  timeoutMs?: number
  /** Override target ingestion URL (skips base URL + path construction). */
  ingestUrl?: string
  /** Optional custom fetch implementation (useful in unit tests). */
  fetchImpl?: typeof fetch
}

/**
 * Safely schedules a background promise via `ctx.waitUntil(...)` when available.
 * Accepts either a direct `WaitUntilContext` or a Hono-style carrier object whose
 * `.executionCtx` getter throws outside Workers. Always attaches `.catch(() => {})`
 * so detached tasks never cause unhandled rejections.
 *
 * Returns `true` if scheduled onto `waitUntil`, or `false` if no `waitUntil` was available.
 */
export function safeWaitUntil(
  ctx: WaitUntilContext | ExecutionContextCarrier | null | undefined,
  promise: Promise<unknown>,
): boolean {
  const guarded = Promise.resolve(promise).catch(() => {})
  if (!ctx || typeof ctx !== 'object') {
    return false
  }

  try {
    if (typeof (ctx as WaitUntilContext).waitUntil === 'function') {
      ;(ctx as WaitUntilContext).waitUntil!(guarded)
      return true
    }
  } catch {
    return false
  }

  if ('executionCtx' in ctx) {
    try {
      const inner = (ctx as ExecutionContextCarrier).executionCtx
      if (inner && typeof inner.waitUntil === 'function') {
        inner.waitUntil(guarded)
        return true
      }
    } catch {
      // Hono throws "This context has no ExecutionContext" outside Workers (e.g. Vitest/Node)
      return false
    }
  }

  return false
}

function hasQaQuerySignals(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl, 'https://example.invalid')
    for (const [rawKey, rawVal] of parsed.searchParams.entries()) {
      const key = rawKey.trim().toLowerCase()
      const val = rawVal.trim().toLowerCase()
      if (key === 'internal' && val === '1') return true
      if (key === 'qa' && (val === '1' || val === 'true')) return true
      if (key === 'utm_source' && TELEMETRY_LITE_QA_UTM_SOURCES.includes(val)) return true
    }
  } catch {
    // ignore malformed URLs
  }
  return false
}

function getRequestHeader(req: Request, name: string): string | null {
  try {
    return req.headers?.get(name) ?? null
  } catch {
    return null
  }
}

/**
 * Zero-dependency bot and QA/internal traffic detector for raw Cloudflare Workers.
 * Checks `?internal=1`, `?qa=1|true`, `?utm_source=qa|internal|playwright|patrol|synthetic`
 * (on request URL and `Referer`), `X-AISaaS-QA: 1` / `X-Internal-QA: 1` headers,
 * `aisaas_qa=1` cookie, and known headless/crawler User-Agent patterns.
 * Never throws.
 */
export function isBotOrQaRequest(req?: Request | null): boolean {
  if (!req) return false
  try {
    if (typeof req.url === 'string' && req.url.length > 0 && hasQaQuerySignals(req.url)) {
      return true
    }

    const qaHeader = getRequestHeader(req, 'x-aisaas-qa')?.trim()
    if (qaHeader === '1' || qaHeader?.toLowerCase() === 'true') {
      return true
    }

    const internalQaHeader = getRequestHeader(req, 'x-internal-qa')?.trim()
    if (internalQaHeader === '1' || internalQaHeader?.toLowerCase() === 'true') {
      return true
    }

    const cookie = getRequestHeader(req, 'cookie')
    if (cookie && /(?:^|;\s*)aisaas_qa=1(?:;|$)/i.test(cookie)) {
      return true
    }

    const referer = getRequestHeader(req, 'referer')
    if (referer && hasQaQuerySignals(referer)) {
      return true
    }

    const ua = getRequestHeader(req, 'user-agent')?.trim()
    if (ua && TELEMETRY_LITE_BOT_UA_PATTERNS.some((pattern) => pattern.test(ua))) {
      return true
    }

    return false
  } catch {
    return false
  }
}

function normalizeEnvName(raw?: string): 'local' | 'sandbox' | 'production' {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (normalized === 'local' || normalized === 'sandbox' || normalized === 'production') {
    return normalized
  }
  return 'production'
}

function safePathname(rawUrl?: string): string {
  if (!rawUrl) return '/'
  try {
    return new URL(rawUrl, 'https://example.invalid').pathname || '/'
  } catch {
    return '/'
  }
}

function createLiteTimeoutSignal(timeoutMs: number): AbortSignal | undefined {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(timeoutMs)
    }
  } catch {
    // ignore unsupported runtime
  }
  return undefined
}

function generateEventId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `lite-${crypto.randomUUID()}`
    }
  } catch {
    // fallback below
  }
  return `lite-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Zero-dependency first-party event forwarder for Tier-1 Cloudflare Workers.
 *
 * - Reads bearer token from `AISAAS_DASHBOARD_TOKEN`, `AISAAS_API_TOKEN`, or `DASHBOARD_API_TOKEN`.
 * - Skips QA/internal/bot traffic automatically (`isBotOrQaRequest(req)` or `payload.is_internal`).
 * - Routes to `POST /v1/projects/:projectId/environments/:env/events/batch` when `project_id` /
 *   `AISAAS_PROJECT_ID` is available, or falls back to `POST /v1/events`.
 * - Enforces `AbortSignal.timeout(3000)` (configurable) and swallows all network/runtime errors.
 * - Schedules via `safeWaitUntil(ctx, task)` when `ctx.waitUntil` is available (non-blocking),
 *   or awaits the swallowed task when `ctx` has no `waitUntil` (e.g. Node/Vitest).
 */
export async function forwardFirstPartyEvent(
  env: TelemetryLiteEnv | null | undefined,
  ctx: WaitUntilContext | ExecutionContextCarrier | null | undefined,
  payload: TelemetryLiteEventPayload | null | undefined,
  req?: Request | null,
  options?: ForwardFirstPartyEventOptions,
): Promise<boolean> {
  try {
    if (!payload || typeof payload !== 'object') return false
    const eventName = typeof payload.event_name === 'string' ? payload.event_name.trim() : ''
    if (!eventName) return false

    if (
      payload.is_internal === true ||
      payload.traffic === 'internal' ||
      payload.traffic === 'bot' ||
      (typeof payload.utm_source === 'string' &&
        TELEMETRY_LITE_QA_UTM_SOURCES.includes(payload.utm_source.trim().toLowerCase())) ||
      isBotOrQaRequest(req)
    ) {
      return false
    }

    const token =
      env?.AISAAS_DASHBOARD_TOKEN?.trim() ||
      env?.AISAAS_API_TOKEN?.trim() ||
      env?.DASHBOARD_API_TOKEN?.trim() ||
      ''
    if (!token) return false

    const serviceBinding = env?.DASHBOARD
    const baseUrl =
      env?.AISAAS_DASHBOARD_URL?.trim().replace(/\/+$/, '') ||
      (serviceBinding ? 'https://dashboard.internal' : '')
    const directIngestUrl = options?.ingestUrl?.trim()
    if (!directIngestUrl && !baseUrl) return false

    const projectId =
      (typeof payload.project_id === 'string' ? payload.project_id.trim() : '') ||
      env?.AISAAS_PROJECT_ID?.trim() ||
      ''
    const envName = normalizeEnvName(
      (typeof payload.env === 'string' && payload.env.trim()) || env?.ENVIRONMENT,
    )

    const targetUrl = directIngestUrl
      ? directIngestUrl
      : projectId
        ? `${baseUrl}/v1/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(envName)}/events/batch`
        : `${baseUrl}/v1/events`

    const visitorId =
      typeof payload.visitor_id === 'string' && payload.visitor_id.trim().length > 0
        ? payload.visitor_id.trim()
        : 'ephemeral-anon'
    const actorKey =
      typeof payload.actor_key === 'string' && payload.actor_key.trim().length > 0
        ? payload.actor_key.trim()
        : `anon:${visitorId}`
    const path =
      typeof payload.path === 'string' && payload.path.trim().length > 0
        ? payload.path.trim()
        : safePathname(req?.url)

    const normalizedEvent: Record<string, unknown> = {
      event_id:
        typeof payload.event_id === 'string' && payload.event_id.trim().length > 0
          ? payload.event_id.trim()
          : generateEventId(),
      ...(projectId ? { project_id: projectId } : {}),
      env: envName,
      event_name: eventName,
      occurred_at:
        typeof payload.occurred_at === 'string' && payload.occurred_at.trim().length > 0
          ? payload.occurred_at.trim()
          : new Date().toISOString(),
      actor_key: actorKey,
      visitor_id: visitorId,
      ...(typeof payload.session_id === 'string' && payload.session_id.trim()
        ? { session_id: payload.session_id.trim() }
        : {}),
      ...(typeof payload.operation_id === 'string' && payload.operation_id.trim()
        ? { operation_id: payload.operation_id.trim() }
        : {}),
      path,
      is_internal: false,
      traffic: 'human',
      schema_version: '1.0.0',
      ...(typeof payload.utm_source === 'string' && payload.utm_source.trim()
        ? { utm_source: payload.utm_source.trim() }
        : {}),
      ...(typeof payload.first_touch_utm_source === 'string' && payload.first_touch_utm_source.trim()
        ? { first_touch_utm_source: payload.first_touch_utm_source.trim() }
        : {}),
      ...(typeof payload.country === 'string' && payload.country.trim()
        ? { country: payload.country.trim() }
        : {}),
      props: payload.props && typeof payload.props === 'object' ? payload.props : {},
    }

    const useBatchEnvelope = /\/events\/batch(?:\?|$)/.test(targetUrl)
    const body = JSON.stringify(useBatchEnvelope ? { events: [normalizedEvent] } : normalizedEvent)

    const rawTimeout = options?.timeoutMs ?? DEFAULT_TELEMETRY_LITE_TIMEOUT_MS
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.floor(rawTimeout) : DEFAULT_TELEMETRY_LITE_TIMEOUT_MS

    const rawCustomFetch = options?.fetchImpl
    const fetchFn: typeof fetch | undefined = serviceBinding
      ? (input, init) => serviceBinding.fetch(input, init)
      : rawCustomFetch
        ? rawCustomFetch === globalThis.fetch
          ? (input, init) => globalThis.fetch(input, init)
          : rawCustomFetch
        : typeof globalThis.fetch === 'function'
          ? (input, init) => globalThis.fetch(input, init)
          : undefined

    if (!fetchFn) return false

    const signal = createLiteTimeoutSignal(timeoutMs)
    const task = (async (): Promise<boolean> => {
      try {
        const res = await fetchFn(targetUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body,
          ...(signal ? { signal } : {}),
        })
        return Boolean(res && res.ok)
      } catch {
        return false
      }
    })()

    if (safeWaitUntil(ctx, task)) {
      return true
    }
    return await task
  } catch {
    return false
  }
}
