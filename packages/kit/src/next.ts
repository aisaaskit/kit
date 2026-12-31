import { AisaasError, type FirstPartyEvent, type TargetEnv } from '@aisaaskit/core'
import {
  createDashboardEventForwarder,
  type DashboardEventForwardResult,
  type EdgeExecutionContextLike,
  type ServiceBindingFetcher,
} from './analytics.js'
import {
  BillingWebhookProcessor,
  verifyAndNormalizeBillingWebhook,
  type BillingProvider,
  type CanonicalBillingEvent,
} from './billing.js'
import type { Commerce, CommerceApp, CommerceContext, CommerceEnv } from './commerce.js'
import {
  assignExperimentCookie,
  DEFAULT_EXPERIMENT_COOKIE_NAME,
  readExperimentCookie,
  type EdgeFlagsClient,
  type FlagMap,
} from './flags.js'
import {
  isBotOrQaRequest,
  TELEMETRY_LITE_QA_UTM_SOURCES,
} from './telemetry-lite.js'

/**
 * Zero-dependency Next.js App Router & Edge Middleware adapters for `@aisaaskit/kit`.
 * Duck-typed for `NextRequest` / `NextResponse` and standard Web Fetch `Request` / `Response`
 * with zero runtime dependency on `next`.
 */

export const NEXT_QA_HEADER = 'x-aisaas-qa'
export const NEXT_FLAGS_HEADER = 'x-aisaas-flags'
export const NEXT_QA_COOKIE_NAME = 'aisaas_qa'
export const NEXT_VISITOR_COOKIE_NAME = 'aisaas_vid'

export interface NextRequestLike extends Request {
  nextUrl?: URL
  cookies?: {
    get(name: string): { name: string; value: string } | undefined
  }
}

export interface NextResponseFactoryLike {
  next(init?: { request?: { headers?: Headers } }): Response
}

export interface NextAisaasMiddlewareOptions {
  /** Optional zero-CLS edge flags client (0ms local FNV-1a evaluation). */
  flagsClient?: EdgeFlagsClient
  /** Alternative custom flag evaluator when not using `EdgeFlagsClient`. */
  evaluateFlags?: (
    actorKey: string,
    request: NextRequestLike,
  ) => Promise<FlagMap> | FlagMap
  /** Specific flag keys to evaluate & persist in the sticky experiment cookie. */
  flagKeys?: readonly string[]
  /** Optional flag evaluation context resolver (e.g. country, plan, path). */
  resolveFlagContext?: (request: NextRequestLike) => Record<string, unknown>
  /** Custom actor key resolver (defaults to `anon:<aisaas_vid>` cookie or minted visitor id). */
  resolveActorKey?: (request: NextRequestLike) => Promise<string> | string
  /** Sticky experiment cookie name (default: `'aisaas_exp'`). */
  experimentCookieName?: string
  /** Experiment cookie max-age in seconds (default: 30 days). */
  experimentCookieMaxAgeSec?: number
  /** Visitor cookie name used for anonymous bucketing when `resolveActorKey` is omitted (default: `'aisaas_vid'`). */
  visitorCookieName?: string
  /** Whether to set a sticky `aisaas_qa=1` cookie when QA query params are detected (default: `true`). */
  setQaCookie?: boolean
  /** Optional `NextResponse` constructor imported from `'next/server'`. */
  nextResponse?: NextResponseFactoryLike
  /** Paths to bypass middleware entirely (defaults to `/_next/`, `/favicon.ico`). */
  ignorePathPrefixes?: readonly string[]
}

export type NextAisaasMiddleware = (request: NextRequestLike) => Promise<Response>

function readCookieFromRequest(request: NextRequestLike, name: string): string | null {
  if (request.cookies && typeof request.cookies.get === 'function') {
    const val = request.cookies.get(name)?.value
    if (typeof val === 'string' && val.length > 0) return val
  }
  const header = request.headers.get('cookie') ?? ''
  if (!header) return null
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const idx = trimmed.indexOf('=')
    if (idx <= 0) continue
    if (trimmed.slice(0, idx).trim() === name) {
      return trimmed.slice(idx + 1).trim()
    }
  }
  return null
}

function hasQaQueryParam(url: URL): boolean {
  for (const [rawKey, rawVal] of url.searchParams.entries()) {
    const key = rawKey.trim().toLowerCase()
    const val = rawVal.trim().toLowerCase()
    if (key === 'internal' && val === '1') return true
    if (key === 'qa' && (val === '1' || val === 'true')) return true
    if (key === 'utm_source' && TELEMETRY_LITE_QA_UTM_SOURCES.includes(val)) return true
  }
  return false
}

function generateAnonVisitorId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().replace(/-/g, '')
    }
  } catch {
    // fallback
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

function isLocalHttpUrl(url: URL): boolean {
  return (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  )
}

function createNextPassThroughResponse(
  forwardedRequestHeaders: Headers,
  nextResponse?: NextResponseFactoryLike,
): Response {
  if (nextResponse && typeof nextResponse.next === 'function') {
    return nextResponse.next({ request: { headers: forwardedRequestHeaders } })
  }

  // Standard Next.js middleware wire headers for pass-through + request header overrides
  const resHeaders = new Headers({
    'x-middleware-next': '1',
  })
  const overrideNames: string[] = []
  forwardedRequestHeaders.forEach((value, key) => {
    overrideNames.push(key)
    resHeaders.set(`x-middleware-request-${key}`, value)
  })
  if (overrideNames.length > 0) {
    resHeaders.set('x-middleware-override-headers', overrideNames.join(','))
  }
  return new Response(null, { status: 200, headers: resHeaders })
}

/**
 * Next.js Edge Middleware adapter:
 * - Detects and propagates QA isolation (`?utm_source=qa`, `?internal=1`, `X-AISaaS-QA: 1`, `aisaas_qa=1`)
 * - Evaluates zero-CLS edge experiment flags and persists sticky variant buckets via cookie
 * - Forwards `x-aisaas-qa` and `x-aisaas-flags` headers to Server Components & Route Handlers
 */
export function createNextAisaasMiddleware(
  opts: NextAisaasMiddlewareOptions = {},
): NextAisaasMiddleware {
  const ignorePrefixes = opts.ignorePathPrefixes ?? ['/_next/', '/favicon.ico']
  const expCookieName = opts.experimentCookieName ?? DEFAULT_EXPERIMENT_COOKIE_NAME
  const visitorCookieName = opts.visitorCookieName ?? NEXT_VISITOR_COOKIE_NAME
  const setQaCookie = opts.setQaCookie !== false

  return async (request: NextRequestLike): Promise<Response> => {
    const parsedUrl = request.nextUrl ?? new URL(request.url, 'https://localhost')
    const pathname = parsedUrl.pathname

    const forwardedHeaders = new Headers(request.headers)
    if (ignorePrefixes.some((prefix) => pathname.startsWith(prefix))) {
      return createNextPassThroughResponse(forwardedHeaders, opts.nextResponse)
    }

    const cookiesToSet: string[] = []
    const secureCookie = !isLocalHttpUrl(parsedUrl)
    const secureAttr = secureCookie ? '; Secure' : ''

    // 1. QA Isolation detection & propagation
    const isQa = isBotOrQaRequest(request)
    if (isQa) {
      forwardedHeaders.set(NEXT_QA_HEADER, '1')
      if (setQaCookie && hasQaQueryParam(parsedUrl)) {
        cookiesToSet.push(
          `${NEXT_QA_COOKIE_NAME}=1; Path=/; Max-Age=86400; SameSite=Lax${secureAttr}`,
        )
      }
    }

    // 2. Zero-CLS Edge Experiment Bucketing
    let assignments: Record<string, string> = readExperimentCookie(request, expCookieName)
    if (opts.flagsClient || opts.evaluateFlags) {
      let actorKey: string
      if (opts.resolveActorKey) {
        actorKey = await opts.resolveActorKey(request)
      } else {
        let vid = readCookieFromRequest(request, visitorCookieName)
        if (!vid) {
          vid = generateAnonVisitorId()
          cookiesToSet.push(
            `${visitorCookieName}=${encodeURIComponent(vid)}; Path=/; Max-Age=31536000; SameSite=Lax${secureAttr}`,
          )
        }
        actorKey = `anon:${vid}`
      }

      const flagCtx: Record<string, unknown> = {
        path: pathname,
        ...(request.headers.get('x-vercel-ip-country')
          ? { country: request.headers.get('x-vercel-ip-country') }
          : request.headers.get('cf-ipcountry')
            ? { country: request.headers.get('cf-ipcountry') }
            : {}),
        ...(opts.resolveFlagContext ? opts.resolveFlagContext(request) : {}),
      }

      const evaluated: FlagMap = opts.evaluateFlags
        ? await opts.evaluateFlags(actorKey, request)
        : await opts.flagsClient!.evaluate(
            actorKey,
            flagCtx,
            opts.flagKeys ? [...opts.flagKeys] : undefined,
          )

      const cookieResult = assignExperimentCookie({
        request,
        flags: evaluated,
        cookieName: expCookieName,
        maxAgeSec: opts.experimentCookieMaxAgeSec,
        secure: secureCookie,
        activeKeys: opts.flagKeys,
      })

      assignments = cookieResult.assignments
      if (cookieResult.changed && cookieResult.cookieValue.length > 0) {
        cookiesToSet.push(cookieResult.setCookieHeader)
      }
    }

    if (Object.keys(assignments).length > 0) {
      forwardedHeaders.set(NEXT_FLAGS_HEADER, JSON.stringify(assignments))
    }

    const response = createNextPassThroughResponse(forwardedHeaders, opts.nextResponse)
    if (isQa) {
      response.headers.set(NEXT_QA_HEADER, '1')
    }
    for (const cookie of cookiesToSet) {
      response.headers.append('set-cookie', cookie)
    }

    return response
  }
}

// ============================================================================
// Next.js App Router POST /api/e First-Party Event Ingest Proxy
// ============================================================================

export interface NextEventIngestHandlerOptions {
  baseUrl?: string
  ingestUrl?: string
  projectId: string
  env: TargetEnv
  token: string
  serviceBinding?: ServiceBindingFetcher
  fetchImpl?: typeof fetch
  allowLocalForwarding?: boolean
  timeoutMs?: number
  maxRetries?: number
  /** Maximum events accepted per POST request (default: `100`, capped at `500`). */
  maxEventsPerRequest?: number
  /** When `true`, QA/internal requests return 200 without forwarding to Console (default: `false`, tags as `is_internal: true`). */
  dropQaEvents?: boolean
  /** Optional Next.js `after()` / Edge `waitUntil` hook for non-blocking forwarding. */
  waitUntil?: (promise: Promise<unknown>) => void
  onError?: (err: unknown, chunkIndex: number) => void
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function generateIngestEventId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `nxt-${crypto.randomUUID()}`
    }
  } catch {
    // fallback
  }
  return `nxt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function normalizeIncomingNextEvent(
  raw: unknown,
  request: Request,
  opts: NextEventIngestHandlerOptions,
  requestIsQa: boolean,
): FirstPartyEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const eventName = typeof r.event_name === 'string' ? r.event_name.trim() : ''
  if (!eventName) return null

  const rawUtmSource = typeof r.utm_source === 'string' ? r.utm_source.trim() : undefined
  const eventIsQa =
    requestIsQa ||
    r.is_internal === true ||
    r.traffic === 'internal' ||
    (rawUtmSource !== undefined &&
      TELEMETRY_LITE_QA_UTM_SOURCES.includes(rawUtmSource.toLowerCase()))

  const visitorId =
    (typeof r.visitor_id === 'string' && r.visitor_id.trim()) ||
    readCookieFromRequest(request as NextRequestLike, NEXT_VISITOR_COOKIE_NAME) ||
    'ephemeral-anon'
  const actorKey =
    (typeof r.actor_key === 'string' && r.actor_key.trim()) || `anon:${visitorId}`
  const path =
    (typeof r.path === 'string' && r.path.trim()) ||
    (() => {
      const ref = request.headers.get('referer')
      if (ref) {
        try {
          return new URL(ref).pathname || '/'
        } catch {
          // ignore
        }
      }
      return '/'
    })()

  const country =
    (typeof r.country === 'string' && r.country.trim()) ||
    request.headers.get('x-vercel-ip-country')?.trim() ||
    request.headers.get('cf-ipcountry')?.trim() ||
    undefined

  const rawTraffic = r.traffic
  const traffic: 'human' | 'internal' | 'bot' = eventIsQa
    ? 'internal'
    : rawTraffic === 'bot'
      ? 'bot'
      : 'human'

  const props =
    r.props && typeof r.props === 'object' && !Array.isArray(r.props)
      ? { ...(r.props as Record<string, unknown>) }
      : {}
  if (eventIsQa && props.qa_isolated === undefined) {
    props.qa_isolated = true
  }

  return {
    event_id:
      (typeof r.event_id === 'string' && r.event_id.trim()) || generateIngestEventId(),
    project_id: opts.projectId,
    env: opts.env,
    event_name: eventName,
    occurred_at:
      (typeof r.occurred_at === 'string' && r.occurred_at.trim()) || new Date().toISOString(),
    actor_key: actorKey,
    visitor_id: visitorId,
    ...(typeof r.session_id === 'string' && r.session_id.trim()
      ? { session_id: r.session_id.trim() }
      : {}),
    ...(typeof r.operation_id === 'string' && r.operation_id.trim()
      ? { operation_id: r.operation_id.trim() }
      : {}),
    ...(typeof r.attempt_id === 'string' && r.attempt_id.trim()
      ? { attempt_id: r.attempt_id.trim() }
      : {}),
    path,
    is_internal: eventIsQa,
    traffic,
    ...(rawUtmSource ? { utm_source: rawUtmSource } : eventIsQa ? { utm_source: 'qa' } : {}),
    ...(typeof r.first_touch_utm_source === 'string' && r.first_touch_utm_source.trim()
      ? { first_touch_utm_source: r.first_touch_utm_source.trim() }
      : {}),
    ...(typeof r.utm_content === 'string' && r.utm_content.trim()
      ? { utm_content: r.utm_content.trim() }
      : {}),
    ...(typeof r.placement === 'string' && r.placement.trim()
      ? { placement: r.placement.trim() }
      : {}),
    ...(typeof r.acquisition_type === 'string' && r.acquisition_type.trim()
      ? { acquisition_type: r.acquisition_type.trim() }
      : {}),
    ...(typeof r.first_touch_content_id === 'string' && r.first_touch_content_id.trim()
      ? { first_touch_content_id: r.first_touch_content_id.trim() }
      : {}),
    ...(typeof r.ref_share_id === 'string' && r.ref_share_id.trim()
      ? { ref_share_id: r.ref_share_id.trim() }
      : {}),
    ...(typeof r.cross_domain_vid === 'string' && r.cross_domain_vid.trim()
      ? { cross_domain_vid: r.cross_domain_vid.trim() }
      : {}),
    ...(country ? { country } : {}),
    schema_version:
      typeof r.schema_version === 'string' && r.schema_version.trim()
        ? r.schema_version.trim()
        : '1.0.0',
    props,
  }
}

/**
 * Next.js App Router Route Handler (`export const POST = createNextEventIngestHandler(...)`)
 * that proxies browser 1P events (`POST /api/e`) to Console `/events/batch` with automatic
 * QA isolation tagging and strict receipt reporting.
 */
export function createNextEventIngestHandler(
  opts: NextEventIngestHandlerOptions,
): (request: Request) => Promise<Response> {
  const maxEvents = Math.min(500, Math.max(1, Math.floor(opts.maxEventsPerRequest ?? 100)))
  const forwarder = createDashboardEventForwarder({
    baseUrl: opts.baseUrl,
    ingestUrl: opts.ingestUrl,
    projectId: opts.projectId,
    env: opts.env,
    token: opts.token,
    serviceBinding: opts.serviceBinding,
    fetchImpl: opts.fetchImpl,
    allowLocalForwarding: opts.allowLocalForwarding,
    timeoutMs: opts.timeoutMs,
    maxRetries: opts.maxRetries,
    onError: opts.onError,
  })

  return async (request: Request): Promise<Response> => {
    if (request.method.toUpperCase() !== 'POST') {
      return jsonRes({ error: 'method_not_allowed' }, 405)
    }

    let parsed: unknown
    try {
      parsed = await request.json()
    } catch {
      return jsonRes({ error: 'invalid_json' }, 400)
    }

    const rawList: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { events?: unknown }).events)
        ? ((parsed as { events: unknown[] }).events)
        : parsed && typeof parsed === 'object'
          ? [parsed]
          : []

    if (rawList.length === 0) {
      return jsonRes({ error: 'empty_events' }, 400)
    }
    if (rawList.length > maxEvents) {
      return jsonRes({ error: 'batch_too_large', max: maxEvents }, 413)
    }

    const requestIsQa = isBotOrQaRequest(request)
    const normalized: FirstPartyEvent[] = []
    for (const item of rawList) {
      const ev = normalizeIncomingNextEvent(item, request, opts, requestIsQa)
      if (!ev) continue
      if (opts.dropQaEvents && ev.is_internal) continue
      normalized.push(ev)
    }

    if (normalized.length === 0) {
      if (opts.dropQaEvents && requestIsQa) {
        return jsonRes({ ok: true, droppedQa: rawList.length, accepted: 0, queued: 0 }, 200)
      }
      return jsonRes({ error: 'no_valid_events' }, 400)
    }

    if (opts.waitUntil) {
      const ctx: EdgeExecutionContextLike = { waitUntil: opts.waitUntil }
      void forwarder.forwardInBackground(ctx, normalized)
      return jsonRes({ ok: true, queued: normalized.length, async: true }, 202)
    }

    const receipt: DashboardEventForwardResult = await forwarder.forward(normalized)
    return jsonRes(
      {
        ok: receipt.ok,
        attempted: receipt.attempted,
        accepted: receipt.accepted,
        queued: receipt.queued,
        duplicates: receipt.duplicates,
        rejected: receipt.rejected,
        ...(receipt.errors.length > 0 ? { errors: receipt.errors } : {}),
      },
      receipt.ok ? 200 : 502,
    )
  }
}

// ============================================================================
// Next.js App Router POST /api/billing/webhook Adapter
// ============================================================================

export interface NextCommerceWebhookHandlerOptions {
  commerce: Commerce
  env?: CommerceEnv | Record<string, unknown>
  resolveEnv?: (request: Request) => Promise<CommerceEnv | Record<string, unknown>> | CommerceEnv | Record<string, unknown>
  executionCtx?: EdgeExecutionContextLike
}

export interface NextDirectBillingWebhookHandlerOptions {
  provider: BillingProvider
  webhookSecret: string | ((request: Request) => string | undefined | null)
  projectId: string
  env: TargetEnv
  toleranceSeconds?: number
  nowSeconds?: () => number
  processor?: BillingWebhookProcessor
  onEvent: (
    event: CanonicalBillingEvent,
    request: Request,
  ) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void
}

export type NextBillingWebhookHandlerOptions =
  | NextCommerceWebhookHandlerOptions
  | NextDirectBillingWebhookHandlerOptions

function isCommerceMode(
  opts: NextBillingWebhookHandlerOptions,
): opts is NextCommerceWebhookHandlerOptions {
  return 'commerce' in opts && Boolean(opts.commerce)
}

function createCommerceContextFromRequest(
  request: Request,
  env: Record<string, unknown>,
  executionCtx?: EdgeExecutionContextLike,
): CommerceContext {
  const responseHeaders = new Headers()
  const url = new URL(request.url, 'https://localhost')

  return {
    env,
    ...(executionCtx ? { executionCtx } : {}),
    req: {
      url: request.url,
      method: request.method,
      header(name: string): string | undefined {
        return request.headers.get(name) ?? undefined
      },
      query(name?: string): any {
        if (name === undefined) {
          const all: Record<string, string> = {}
          url.searchParams.forEach((v, k) => {
            all[k] = v
          })
          return all
        }
        return url.searchParams.get(name) ?? undefined
      },
      text(): Promise<string> {
        return request.text()
      },
      json<T = unknown>(): Promise<T> {
        return request.json() as Promise<T>
      },
    },
    header(name: string, value: string, headerOpts?: { append?: boolean }): void {
      if (headerOpts?.append) {
        responseHeaders.append(name, value)
      } else {
        responseHeaders.set(name, value)
      }
    },
    json(data: unknown, status = 200): Response {
      const headers = new Headers(responseHeaders)
      headers.set('content-type', 'application/json; charset=utf-8')
      return new Response(JSON.stringify(data), { status, headers })
    },
    text(data: string, status = 200): Response {
      const headers = new Headers(responseHeaders)
      headers.set('content-type', 'text/plain; charset=utf-8')
      return new Response(data, { status, headers })
    },
    html(body: string, status = 200): Response {
      const headers = new Headers(responseHeaders)
      headers.set('content-type', 'text/html; charset=utf-8')
      return new Response(body, { status, headers })
    },
    redirect(location: string, status = 302): Response {
      const headers = new Headers(responseHeaders)
      headers.set('location', location)
      return new Response(null, { status, headers })
    },
  }
}

/**
 * Next.js App Router Route Handler (`export const POST = createNextBillingWebhookHandler(...)`).
 * Supports either passing a `@aisaaskit/kit` `Commerce` instance (full Paddle/Stripe/Polar/Creem
 * verification & state machine) OR direct provider signature verification via
 * `verifyAndNormalizeBillingWebhook` + optional `BillingWebhookProcessor`.
 */
export function createNextBillingWebhookHandler(
  opts: NextBillingWebhookHandlerOptions,
): (request: Request) => Promise<Response> {
  if (isCommerceMode(opts)) {
    const handlers: Array<(c: any) => Promise<Response> | Response> = []
    const captureApp: CommerceApp = {
      get() {},
      patch() {},
      post(path, ...routeHandlers) {
        if (path === '/api/billing/webhook' && routeHandlers.length > 0) {
          handlers.push(routeHandlers[routeHandlers.length - 1] as (c: any) => Promise<Response> | Response)
        }
      },
      use() {},
    }
    opts.commerce.register(captureApp)

    const webhookHandler = handlers[0]
    if (!webhookHandler) {
      throw new AisaasError(
        'INTERNAL_ERROR',
        'Commerce instance did not register a POST /api/billing/webhook route',
      )
    }

    return async (request: Request): Promise<Response> => {
      if (request.method.toUpperCase() !== 'POST') {
        return jsonRes({ error: 'method_not_allowed' }, 405)
      }
      const env = opts.resolveEnv ? await opts.resolveEnv(request) : (opts.env ?? {})
      const ctx = createCommerceContextFromRequest(
        request,
        env as Record<string, unknown>,
        opts.executionCtx,
      )
      return webhookHandler(ctx)
    }
  }

  return async (request: Request): Promise<Response> => {
    if (request.method.toUpperCase() !== 'POST') {
      return jsonRes({ error: 'method_not_allowed' }, 405)
    }

    const secret =
      typeof opts.webhookSecret === 'function'
        ? opts.webhookSecret(request)
        : opts.webhookSecret
    if (!secret || !secret.trim()) {
      return jsonRes({ error: 'webhook_secret_not_configured' }, 500)
    }

    const rawBody = await request.text()
    let canonical: CanonicalBillingEvent
    try {
      canonical = await verifyAndNormalizeBillingWebhook({
        provider: opts.provider,
        projectId: opts.projectId,
        env: opts.env,
        rawBody,
        headers: request.headers,
        webhookSecret: secret.trim(),
        toleranceSeconds: opts.toleranceSeconds,
        nowSeconds: opts.nowSeconds ? opts.nowSeconds() : undefined,
      })
    } catch (err) {
      if (err instanceof AisaasError) {
        const status = err.code === 'WEBHOOK_INVALID_SIGNATURE' ? 401 : err.status
        return jsonRes({ error: err.code.toLowerCase(), message: err.message }, status)
      }
      return jsonRes({ error: 'webhook_verification_failed' }, 400)
    }

    if (opts.processor) {
      const processed = await opts.processor.processEvent(canonical, async () => {
        const state = await opts.onEvent(canonical, request)
        return state && typeof state === 'object' ? state : { applied: true }
      })
      return jsonRes({
        ok: true,
        provider: opts.provider,
        eventId: canonical.event_id,
        eventType: canonical.event_type,
        status: processed.status,
        duplicate: processed.status === 'duplicate',
        stale: processed.status === 'stale_ignored',
        applied: processed.applied,
      })
    }

    await opts.onEvent(canonical, request)
    return jsonRes({
      ok: true,
      provider: opts.provider,
      eventId: canonical.event_id,
      eventType: canonical.event_type,
      duplicate: false,
      applied: true,
    })
  }
}
