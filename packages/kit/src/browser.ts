import type { FirstPartyEvent, TargetEnv } from '@aisaaskit/core'

export type DeviceClass = 'phone' | 'tablet' | 'desktop'

export interface BrowserTrackerOptions {
  endpoint: string
  projectId: string
  env?: TargetEnv
  flushIntervalMs?: number
  maxBatchSize?: number
  isInternal?: boolean
  qa?: boolean
  deviceClass?: DeviceClass
  autoFlushOnUnload?: boolean
  fetchImpl?: typeof fetch
  sendBeaconImpl?: (url: string, data: string) => boolean
  storage?: Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem'>>
  locationHref?: string
  referrer?: string
  storageKeyPrefix?: string
  /**
   * When `true` (default), strips cross-domain handoff query params (`ak_vid`, `gf_vid`) from
   * the browser URL bar via `window.history.replaceState` after capturing `cross_domain_vid`.
   */
  stripTrackingParams?: boolean
}

export interface BrowserTrackMeta {
  path?: string
  eventId?: string
  operationId?: string
}

export interface StartOperationMeta {
  path?: string
  operationId?: string
}

export interface OperationHandle {
  readonly operationId: string
  readonly startedAt: number
  step(eventName: string, stepProps?: Record<string, unknown>): FirstPartyEvent | null
  complete(completeProps?: Record<string, unknown>): FirstPartyEvent | null
  fail(
    errorOrProps?: Error | string | Record<string, unknown>,
    extraProps?: Record<string, unknown>,
  ): FirstPartyEvent | null
}

export interface BrowserFlushResult {
  flushed: number
  transport: 'fetch' | 'sendBeacon' | 'noop'
  ok: boolean
}

export interface BrowserTracker {
  readonly visitorId: string
  readonly userId: string | null
  readonly sessionId: string
  readonly firstTouchUtmSource: string | undefined
  readonly firstTouchContentId: string | undefined
  readonly crossDomainVid: string | undefined
  readonly queueLength: number
  identify(userId: string | null): void
  setContext(ctx: Record<string, unknown>): void
  clearContext(): void
  track(
    eventName: string,
    props?: Record<string, unknown>,
    meta?: BrowserTrackMeta,
  ): FirstPartyEvent | null
  pageView(path?: string, props?: Record<string, unknown>): FirstPartyEvent | null
  startOperation(
    name: string,
    props?: Record<string, unknown>,
    meta?: StartOperationMeta,
  ): OperationHandle
  flush(options?: { useBeacon?: boolean }): Promise<BrowserFlushResult>
  destroy(): Promise<BrowserFlushResult>
}

interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>()
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value)
    },
    removeItem: (key) => {
      map.delete(key)
    },
  }
}

function resolveStorage(
  explicit?: Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem'>>,
): StorageLike {
  if (explicit) return explicit
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      const probe = '__aisaas_probe__'
      globalThis.localStorage.setItem(probe, '1')
      globalThis.localStorage.removeItem(probe)
      return globalThis.localStorage
    }
  } catch {
    // SSR, Safari private browsing, or restricted iframe
  }
  return createMemoryStorage()
}

function safeRead(storage: StorageLike, key: string): string | null {
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function safeWrite(storage: StorageLike, key: string, value: string): void {
  try {
    storage.setItem(key, value)
  } catch {
    // ignore storage quota/privacy failures
  }
}

function safeRemove(storage: StorageLike, key: string): void {
  try {
    if (typeof storage.removeItem === 'function') {
      storage.removeItem(key)
    } else {
      storage.setItem(key, '')
    }
  } catch {
    // ignore storage quota/privacy failures
  }
}

function generateId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`
  }
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

const QA_SESSION_STORAGE_KEYS = ['aisaas_qa', 'aisaasQA'] as const
/** Visitor id mirror read by legacy static pages (`public/js/*`) and business tests. */
const LEGACY_VISITOR_STORAGE_KEY = 'aisaasVisitor'

function readQaSessionFlag(): boolean {
  try {
    if (
      typeof globalThis !== 'undefined' &&
      'sessionStorage' in globalThis &&
      globalThis.sessionStorage
    ) {
      const ss = globalThis.sessionStorage
      return QA_SESSION_STORAGE_KEYS.some((key) => ss.getItem(key) === '1')
    }
  } catch {
    // SSR, private browsing, or restricted iframe
  }
  return false
}

function persistQaSessionFlag(): void {
  try {
    if (
      typeof globalThis !== 'undefined' &&
      'sessionStorage' in globalThis &&
      globalThis.sessionStorage
    ) {
      for (const key of QA_SESSION_STORAGE_KEYS) globalThis.sessionStorage.setItem(key, '1')
    }
  } catch {
    // SSR, private browsing, or restricted iframe
  }
}

export interface ParsedUrlContext {
  path: string
  utmSource?: string
  utmMedium?: string
  utmCampaign?: string
  utmContent?: string
  utmTerm?: string
  placement?: string
  crossDomainVid?: string
  refShareId?: string
  internalParam: boolean
  qaParam: boolean
}

export function parseLocation(href: string | undefined): ParsedUrlContext {
  if (!href) {
    return { path: '/', internalParam: false, qaParam: false }
  }
  try {
    const url = new URL(href, 'https://example.invalid')
    const utmSource = url.searchParams.get('utm_source')?.trim() || undefined
    const utmMedium = url.searchParams.get('utm_medium')?.trim() || undefined
    const utmCampaign = url.searchParams.get('utm_campaign')?.trim() || undefined
    const utmContent = url.searchParams.get('utm_content')?.trim() || undefined
    const utmTerm = url.searchParams.get('utm_term')?.trim() || undefined
    const placement =
      url.searchParams.get('ak_pl')?.trim() ||
      url.searchParams.get('placement')?.trim() ||
      undefined
    const crossDomainVid =
      url.searchParams.get('ak_vid')?.trim() ||
      url.searchParams.get('gf_vid')?.trim() ||
      undefined
    const refShareId =
      url.searchParams.get('ref_share_id')?.trim() ||
      url.searchParams.get('ref_share')?.trim() ||
      url.searchParams.get('share_id')?.trim() ||
      undefined
    const qaQuery = url.searchParams.get('qa')?.trim().toLowerCase()
    const isQaParam =
      qaQuery === '1' || qaQuery === 'true' || utmSource?.toLowerCase() === 'qa'
    return {
      path: url.pathname || '/',
      utmSource,
      utmMedium,
      utmCampaign,
      utmContent,
      utmTerm,
      placement,
      crossDomainVid,
      refShareId,
      internalParam: url.searchParams.get('internal') === '1' || isQaParam,
      qaParam: isQaParam,
    }
  } catch {
    return { path: '/', internalParam: false, qaParam: false }
  }
}

function stripCrossDomainVidParams(rawHref: string | undefined): void {
  if (!rawHref) return
  try {
    const win =
      typeof globalThis !== 'undefined' && 'window' in globalThis
        ? (
            globalThis as {
              window?: {
                history?: {
                  state?: unknown
                  replaceState?: (data: unknown, unused: string, url?: string | URL | null) => void
                }
              }
            }
          ).window
        : undefined
    if (!win?.history || typeof win.history.replaceState !== 'function') return
    const url = new URL(rawHref, 'https://example.invalid')
    if (!url.searchParams.has('ak_vid') && !url.searchParams.has('gf_vid')) return
    url.searchParams.delete('ak_vid')
    url.searchParams.delete('gf_vid')
    const cleaned = `${url.pathname}${url.search}${url.hash}`
    win.history.replaceState(win.history.state ?? null, '', cleaned)
  } catch {
    // ignore SecurityError / restricted iframe / invalid URL
  }
}

export interface BuildCrossDomainHrefParams {
  visitorId?: string | null
  contentId?: string | null
  placement?: string | null
  source?: string | null
  medium?: string | null
  campaign?: string | null
  refShareId?: string | null
}

/**
 * Decorates a target URL with cross-domain attribution handoff parameters (`ak_vid`, `utm_content`,
 * `ak_pl`, `utm_source`, `utm_medium`, `utm_campaign`, `ref_share_id`) at click time so SSR
 * `<a href>` tags stay clean canonical URLs while cross-domain visitor stitching works seamlessly.
 */
export function buildCrossDomainHref(
  targetUrl: string,
  params: BuildCrossDomainHrefParams = {},
): string {
  if (typeof targetUrl !== 'string') return targetUrl
  const trimmedTarget = targetUrl.trim()
  if (!trimmedTarget) return targetUrl

  const isAbsoluteWithScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmedTarget)
  if (isAbsoluteWithScheme && !/^https?:/i.test(trimmedTarget)) {
    return targetUrl
  }

  try {
    const isRelative = !isAbsoluteWithScheme
    const parsed = isRelative
      ? new URL(trimmedTarget, 'https://example.invalid')
      : new URL(trimmedTarget)

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return targetUrl
    }

    const entries: Array<[string, string | null | undefined]> = [
      ['ak_vid', params.visitorId],
      ['utm_content', params.contentId],
      ['ak_pl', params.placement],
      ['utm_source', params.source],
      ['utm_medium', params.medium],
      ['utm_campaign', params.campaign],
      ['ref_share_id', params.refShareId],
    ]

    for (const [key, value] of entries) {
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed.length > 0) {
          parsed.searchParams.set(key, trimmed)
        }
      }
    }

    if (isRelative) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`
    }
    return parsed.toString()
  } catch {
    return targetUrl
  }
}

const TABLET_UA_RE = /iPad|Tablet|PlayBook|Silk|(?:Android(?!.*Mobile))/i
const PHONE_UA_RE = /iPhone|iPod|Windows Phone|BlackBerry|Mobile/i

/**
 * SSR-safe device class detector (`'phone' | 'tablet' | 'desktop'`) based on
 * `window.innerWidth` and `navigator.userAgent`. Falls back to `'desktop'`
 * whenever `window` is unavailable (SSR / Node / edge runtimes).
 */
export function detectDeviceClass(): DeviceClass {
  try {
    const win =
      typeof globalThis !== 'undefined' && 'window' in globalThis
        ? (globalThis as { window?: { innerWidth?: number } }).window
        : undefined
    if (!win) {
      return 'desktop'
    }

    const nav =
      typeof globalThis !== 'undefined' && 'navigator' in globalThis
        ? (globalThis as { navigator?: { userAgent?: string } }).navigator
        : undefined
    const ua = nav && typeof nav.userAgent === 'string' ? nav.userAgent : ''
    const isTabletUa = TABLET_UA_RE.test(ua)
    const isPhoneUa = PHONE_UA_RE.test(ua) && !isTabletUa

    const width =
      typeof win.innerWidth === 'number' && Number.isFinite(win.innerWidth) && win.innerWidth > 0
        ? win.innerWidth
        : undefined

    if (width !== undefined) {
      if (width < 768) {
        return isTabletUa && width >= 600 ? 'tablet' : 'phone'
      }
      if (width <= 1024) {
        return isPhoneUa ? 'phone' : 'tablet'
      }
      return isTabletUa ? 'tablet' : 'desktop'
    }

    if (isTabletUa) return 'tablet'
    if (isPhoneUa) return 'phone'
    return 'desktop'
  } catch {
    return 'desktop'
  }
}

/**
 * Auto-detect runtime environment from a URL or browser hostname when `options.env`
 * is omitted: localhost/127.0.0.1 -> `local`, `sandbox.*`/`*-sandbox.*`/`.workers.dev` -> `sandbox`,
 * otherwise `production`.
 */
export function detectBrowserEnv(locationOrHost?: string): TargetEnv {
  let host = ''
  const raw =
    locationOrHost ??
    (typeof globalThis !== 'undefined' &&
    'location' in globalThis &&
    typeof globalThis.location?.hostname === 'string'
      ? globalThis.location.hostname
      : undefined)
  if (raw) {
    const trimmed = raw.trim()
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        host = new URL(trimmed).hostname.toLowerCase()
      } catch {
        host = ''
      }
    } else {
      host = trimmed.toLowerCase()
    }
  }
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    host === '::1' ||
    host.endsWith('.local')
  ) {
    return 'local'
  }
  if (
    host.endsWith('.workers.dev') ||
    host.startsWith('sandbox.') ||
    host.includes('-sandbox.')
  ) {
    return 'sandbox'
  }
  return 'production'
}

/**
 * Zero-dependency first-party browser telemetry tracker for same-origin `POST /e` ingestion.
 * - Persists `visitorId` and `first_touch_utm_source` across page loads
 * - Extracts `utm_source`, `utm_medium`, `utm_campaign` automatically
 * - Generates deduplicated `event_id` values and batches network flushes
 * - Degrades safely in SSR / Node test environments without assuming browser globals
 */
export function createBrowserTracker(options: BrowserTrackerOptions): BrowserTracker {
  const env: TargetEnv = options.env ?? detectBrowserEnv(options.locationHref)
  const maxBatchSize = Math.max(1, options.maxBatchSize ?? 10)
  const flushIntervalMs = options.flushIntervalMs ?? 5000
  const autoFlushOnUnload = options.autoFlushOnUnload ?? true
  const keyPrefix = options.storageKeyPrefix ?? 'aisaas_'
  const storage = resolveStorage(options.storage)

  const visitorStorageKey = `${keyPrefix}visitor_id`
  const userStorageKey = `${keyPrefix}user_id`
  const firstTouchStorageKey = `${keyPrefix}first_touch_utm_source`
  const firstTouchContentStorageKey = `${keyPrefix}first_touch_content_id`

  let visitorId =
    safeRead(storage, visitorStorageKey) || safeRead(storage, LEGACY_VISITOR_STORAGE_KEY)
  if (!visitorId) visitorId = generateId('v')
  for (const key of [visitorStorageKey, LEGACY_VISITOR_STORAGE_KEY]) {
    if (safeRead(storage, key) !== visitorId) safeWrite(storage, key, visitorId)
  }

  let userId: string | null = safeRead(storage, userStorageKey)?.trim() || null
  let context: Record<string, unknown> = {}

  function identify(nextUserId: string | null): void {
    const normalized = typeof nextUserId === 'string' ? nextUserId.trim() : ''
    if (normalized) {
      userId = normalized
      safeWrite(storage, userStorageKey, normalized)
    } else {
      userId = null
      safeRemove(storage, userStorageKey)
    }
  }

  function setContext(ctx: Record<string, unknown>): void {
    for (const [k, v] of Object.entries(ctx)) {
      if (v === undefined) {
        delete context[k]
      } else {
        context[k] = v
      }
    }
  }

  function clearContext(): void {
    context = {}
  }

  const sessionId = generateId('sess')
  const getHref = () =>
    options.locationHref ??
    (typeof globalThis !== 'undefined' &&
    'location' in globalThis &&
    typeof globalThis.location?.href === 'string'
      ? globalThis.location.href
      : typeof globalThis !== 'undefined' &&
          'window' in globalThis &&
          typeof (globalThis as { window?: { location?: { href?: string } } }).window?.location
            ?.href === 'string'
        ? (globalThis as { window?: { location?: { href?: string } } }).window!.location!.href
        : undefined)

  const getReferrer = (): string | undefined => {
    if (typeof options.referrer === 'string') {
      return options.referrer.trim() || undefined
    }
    if (
      typeof document !== 'undefined' &&
      typeof document.referrer === 'string' &&
      document.referrer.trim().length > 0
    ) {
      return document.referrer.trim()
    }
    return undefined
  }

  const initialHref = getHref()
  const initialLoc = parseLocation(initialHref)
  let qaSessionActive = Boolean(options.qa || initialLoc.qaParam || readQaSessionFlag())
  if (options.qa || initialLoc.qaParam) {
    persistQaSessionFlag()
  }
  let firstTouchUtmSource = safeRead(storage, firstTouchStorageKey)?.trim() || undefined
  if (!firstTouchUtmSource && initialLoc.utmSource) {
    firstTouchUtmSource = initialLoc.utmSource
    safeWrite(storage, firstTouchStorageKey, firstTouchUtmSource)
  }
  let firstTouchContentId = safeRead(storage, firstTouchContentStorageKey)?.trim() || undefined
  if (!firstTouchContentId && initialLoc.utmContent) {
    firstTouchContentId = initialLoc.utmContent
    safeWrite(storage, firstTouchContentStorageKey, firstTouchContentId)
  }
  let capturedCrossDomainVid = initialLoc.crossDomainVid
  if (capturedCrossDomainVid && options.stripTrackingParams !== false) {
    stripCrossDomainVidParams(initialHref)
  }

  const queue: FirstPartyEvent[] = []
  const seenEventIds = new Set<string>()
  const MAX_SEEN_IDS = 1000
  let destroyed = false

  function resolveBeaconFn(): ((url: string, data: string) => boolean) | undefined {
    if (options.sendBeaconImpl) return options.sendBeaconImpl
    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.sendBeacon === 'function'
    ) {
      return (url: string, data: string) =>
        navigator.sendBeacon(url, new Blob([data], { type: 'application/json' }))
    }
    return undefined
  }

  async function flush(flushOpts: { useBeacon?: boolean } = {}): Promise<BrowserFlushResult> {
    if (queue.length === 0) {
      return { flushed: 0, transport: 'noop', ok: true }
    }

    const batch = queue.splice(0, queue.length)
    const body = JSON.stringify({ events: batch })

    const isHidden =
      typeof document !== 'undefined' && document.visibilityState === 'hidden'
    const preferBeacon = flushOpts.useBeacon === true || isHidden

    if (preferBeacon) {
      const beaconFn = resolveBeaconFn()
      if (beaconFn) {
        const ok = beaconFn(options.endpoint, body)
        if (!ok) {
          queue.unshift(...batch)
        }
        return { flushed: ok ? batch.length : 0, transport: 'sendBeacon', ok }
      }
    }

    const fetchFn =
      options.fetchImpl ??
      (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function'
        ? globalThis.fetch.bind(globalThis)
        : undefined)

    if (!fetchFn) {
      return { flushed: 0, transport: 'noop', ok: false }
    }

    try {
      const res = await fetchFn(options.endpoint, {
        method: 'POST',
        keepalive: true,
        headers: { 'content-type': 'application/json' },
        body,
      })
      if (!res.ok) {
        if (queue.length + batch.length <= 500) {
          queue.unshift(...batch)
        }
        return { flushed: 0, transport: 'fetch', ok: false }
      }
      return { flushed: batch.length, transport: 'fetch', ok: true }
    } catch {
      if (queue.length + batch.length <= 500) {
        queue.unshift(...batch)
      }
      return { flushed: 0, transport: 'fetch', ok: false }
    }
  }

  function track(
    eventName: string,
    props: Record<string, unknown> = {},
    meta: BrowserTrackMeta = {},
  ): FirstPartyEvent | null {
    if (destroyed) return null

    const eventId = meta.eventId ?? generateId('evt')
    if (seenEventIds.has(eventId)) {
      return null
    }
    seenEventIds.add(eventId)
    if (seenEventIds.size > MAX_SEEN_IDS) {
      const oldest = seenEventIds.values().next().value
      if (oldest) seenEventIds.delete(oldest)
    }

    const loc = parseLocation(getHref())
    if (options.qa || loc.qaParam) {
      qaSessionActive = true
      persistQaSessionFlag()
    } else if (!qaSessionActive && readQaSessionFlag()) {
      qaSessionActive = true
    }
    if (!firstTouchUtmSource && loc.utmSource) {
      firstTouchUtmSource = loc.utmSource
      safeWrite(storage, firstTouchStorageKey, firstTouchUtmSource)
    }
    if (!firstTouchContentId && loc.utmContent) {
      firstTouchContentId = loc.utmContent
      safeWrite(storage, firstTouchContentStorageKey, firstTouchContentId)
    }
    if (loc.crossDomainVid) {
      capturedCrossDomainVid = loc.crossDomainVid
    }
    const effectiveCrossDomainVid = loc.crossDomainVid ?? capturedCrossDomainVid

    const deviceClass = options.deviceClass ?? detectDeviceClass()
    const referrer = getReferrer()
    const isQa = qaSessionActive
    const resolvedProps: Record<string, unknown> = {
      session_id: sessionId,
      device_class: deviceClass,
      ...(referrer ? { referrer } : {}),
      ...(loc.utmMedium ? { utm_medium: loc.utmMedium } : {}),
      ...(loc.utmCampaign ? { utm_campaign: loc.utmCampaign } : {}),
      ...(loc.utmTerm ? { utm_term: loc.utmTerm } : {}),
      ...(isQa ? { qa: true } : {}),
      ...context,
      ...props,
    }
    if (resolvedProps.device_class === undefined) {
      resolvedProps.device_class = deviceClass
    }
    if (isQa) {
      resolvedProps.qa = true
    }

    const isInternal = Boolean(options.isInternal || loc.internalParam || isQa)
    const event: FirstPartyEvent = {
      event_id: eventId,
      project_id: options.projectId,
      env,
      event_name: eventName,
      occurred_at: new Date().toISOString(),
      actor_key: userId ? `user:${userId}` : `anon:${visitorId}`,
      visitor_id: visitorId!,
      session_id: sessionId,
      ...(meta.operationId ? { operation_id: meta.operationId } : {}),
      path: meta.path ?? loc.path,
      is_internal: isInternal,
      traffic: isInternal ? 'internal' : 'human',
      schema_version: '1.0.0',
      ...(loc.utmSource ? { utm_source: loc.utmSource } : {}),
      ...(firstTouchUtmSource ? { first_touch_utm_source: firstTouchUtmSource } : {}),
      ...(loc.utmContent ? { utm_content: loc.utmContent } : {}),
      ...(loc.placement ? { placement: loc.placement } : {}),
      ...(firstTouchContentId ? { first_touch_content_id: firstTouchContentId } : {}),
      ...(loc.refShareId ? { ref_share_id: loc.refShareId } : {}),
      ...(effectiveCrossDomainVid ? { cross_domain_vid: effectiveCrossDomainVid } : {}),
      props: resolvedProps,
    }

    queue.push(event)
    if (queue.length >= maxBatchSize) {
      void flush()
    }
    return event
  }

  function pageView(path?: string, props: Record<string, unknown> = {}): FirstPartyEvent | null {
    return track('page_view', props, path ? { path } : {})
  }

  function startOperation(
    name: string,
    props: Record<string, unknown> = {},
    meta: StartOperationMeta = {},
  ): OperationHandle {
    const operationId = meta.operationId ?? generateId('op')
    const startedAt = Date.now()
    const baseMeta: BrowserTrackMeta = {
      operationId,
      ...(meta.path ? { path: meta.path } : {}),
    }

    track(`${name}_started`, { ...props }, baseMeta)

    let settled = false

    return {
      operationId,
      startedAt,
      step(eventName: string, stepProps: Record<string, unknown> = {}): FirstPartyEvent | null {
        const elapsedMs = Math.max(0, Date.now() - startedAt)
        return track(eventName, { ...stepProps, elapsed_ms: elapsedMs }, baseMeta)
      },
      complete(completeProps: Record<string, unknown> = {}): FirstPartyEvent | null {
        if (settled) return null
        settled = true
        const durationMs = Math.max(0, Date.now() - startedAt)
        return track(`${name}_completed`, { ...completeProps, duration_ms: durationMs }, baseMeta)
      },
      fail(
        errorOrProps?: Error | string | Record<string, unknown>,
        extraProps: Record<string, unknown> = {},
      ): FirstPartyEvent | null {
        if (settled) return null
        settled = true
        const durationMs = Math.max(0, Date.now() - startedAt)
        let failProps: Record<string, unknown>
        if (errorOrProps instanceof Error) {
          const codeField = (errorOrProps as { code?: unknown }).code
          const errorCode =
            typeof codeField === 'string' && codeField.trim().length > 0
              ? codeField.trim()
              : errorOrProps.name || 'UNKNOWN_ERROR'
          failProps = {
            error_code: errorCode,
            error_message: errorOrProps.message,
            ...extraProps,
            duration_ms: durationMs,
          }
        } else if (typeof errorOrProps === 'string') {
          failProps = {
            error_code: errorOrProps || 'UNKNOWN_ERROR',
            ...extraProps,
            duration_ms: durationMs,
          }
        } else if (errorOrProps && typeof errorOrProps === 'object') {
          const rawCode = errorOrProps.error_code
          const errorCode =
            typeof rawCode === 'string' && rawCode.trim().length > 0
              ? rawCode.trim()
              : 'UNKNOWN_ERROR'
          failProps = {
            error_code: errorCode,
            ...errorOrProps,
            ...extraProps,
            duration_ms: durationMs,
          }
        } else {
          failProps = {
            error_code: 'UNKNOWN_ERROR',
            ...extraProps,
            duration_ms: durationMs,
          }
        }
        return track(`${name}_failed`, failProps, baseMeta)
      },
    }
  }

  let intervalHandle: ReturnType<typeof setInterval> | undefined
  if (flushIntervalMs > 0) {
    intervalHandle = setInterval(() => {
      if (queue.length > 0) {
        void flush()
      }
    }, flushIntervalMs)
    if (typeof intervalHandle === 'object' && intervalHandle !== null && 'unref' in intervalHandle) {
      ;(intervalHandle as { unref?: () => void }).unref?.()
    }
  }

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      void flush({ useBeacon: true })
    }
  }
  const onPageHide = () => {
    void flush({ useBeacon: true })
  }

  let attachedVisibilityListener = false
  let attachedPageHideListener = false
  if (autoFlushOnUnload) {
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
      attachedVisibilityListener = true
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', onPageHide)
      attachedPageHideListener = true
    }
  }

  async function destroy(): Promise<BrowserFlushResult> {
    if (destroyed) {
      return { flushed: 0, transport: 'noop', ok: true }
    }
    destroyed = true
    if (intervalHandle !== undefined) {
      clearInterval(intervalHandle)
      intervalHandle = undefined
    }
    if (
      attachedVisibilityListener &&
      typeof document !== 'undefined' &&
      typeof document.removeEventListener === 'function'
    ) {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      attachedVisibilityListener = false
    }
    if (
      attachedPageHideListener &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      window.removeEventListener('pagehide', onPageHide)
      attachedPageHideListener = false
    }
    return flush({ useBeacon: Boolean(resolveBeaconFn()) })
  }

  return {
    get visitorId() {
      return visitorId!
    },
    get userId() {
      return userId
    },
    get sessionId() {
      return sessionId
    },
    get firstTouchUtmSource() {
      return firstTouchUtmSource
    },
    get firstTouchContentId() {
      return firstTouchContentId
    },
    get crossDomainVid() {
      return capturedCrossDomainVid
    },
    get queueLength() {
      return queue.length
    },
    identify,
    setContext,
    clearContext,
    track,
    pageView,
    startOperation,
    flush,
    destroy,
  }
}

function currentHref(): string | undefined {
  return typeof globalThis !== 'undefined' &&
    'location' in globalThis &&
    typeof globalThis.location?.href === 'string'
    ? globalThis.location.href
    : undefined
}

/**
 * True when the page URL carries a QA marker (`utm_source=qa`, `qa=1|true`, `internal=1`)
 * or the QA session flag was persisted earlier in this tab.
 */
export function isQaSession(locationHref: string | undefined = currentHref()): boolean {
  const loc = parseLocation(locationHref)
  return loc.qaParam || loc.internalParam || readQaSessionFlag()
}

let singletonTracker: BrowserTracker | null = null

export type BrowserTrackerConfig = Omit<BrowserTrackerOptions, 'endpoint'> & {
  /** Defaults to same-origin `/e`. */
  endpoint?: string
}

/**
 * Page-wide tracker singleton (first call wins). Env defaults to hostname detection
 * (`detectBrowserEnv`); QA sessions are detected from the URL / session flag.
 * The server re-stamps env and project id authoritatively, so these are hints only.
 */
export function getBrowserTracker(config?: BrowserTrackerConfig): BrowserTracker {
  if (!singletonTracker) {
    if (!config) throw new Error('getBrowserTracker() needs a config on first call')
    singletonTracker = createBrowserTracker({
      ...config,
      endpoint: config.endpoint ?? '/e',
      qa: config.qa ?? isQaSession(config.locationHref),
    })
  }
  return singletonTracker
}

/** JSON request headers that carry the tracker visitor id and QA flag to same-origin APIs. */
export function getTrackerRequestHeaders(
  tracker: BrowserTracker = getBrowserTracker(),
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Visitor-Id': tracker.visitorId,
  }
  if (isQaSession()) headers['X-AISaaS-QA'] = '1'
  return headers
}
