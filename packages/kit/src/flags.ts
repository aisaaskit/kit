import type { LogicalModelRoute } from './ai.js'
import type { ServiceBindingFetcher } from './analytics.js'
import { resolveFetchImpl } from './_fetch.js'

export interface FlagResult {
  enabled: boolean
  variant?: string | null
  reason?: string
}
export type FlagMap = Record<string, FlagResult>

export interface FlagExposure {
  flagKey: string
  enabled: boolean
  variant: string | null
  actorKey: string
  reason?: string
}

export interface FlagClientOptions {
  baseUrl?: string
  projectId: string
  env: string
  token?: string
  serviceBinding?: ServiceBindingFetcher
  fetchImpl?: typeof fetch
  ttlMs?: number
  timeoutMs?: number
  maxEntries?: number
  defaults?: FlagMap
  now?: () => number
  onExpose?: (exposure: FlagExposure) => void
}

export interface FlagClient {
  evaluate(actorKey: string, ctx?: Record<string, unknown>, keys?: string[]): Promise<FlagMap>
  isEnabled(key: string, actorKey: string, ctx?: Record<string, unknown>): Promise<boolean>
  variant(key: string, actorKey: string, ctx?: Record<string, unknown>): Promise<string | null>
  /** Drop cache; next evaluate hits the network. Stale values are kept as error fallback. */
  refresh(): void
}

const KILL_SWITCH: FlagResult = { enabled: false, variant: null, reason: 'kill_switch_fallback' }
const DEFAULT_FLAG_CACHE_MAX_ENTRIES = 1000

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue)
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalizeValue((value as Record<string, unknown>)[key])
    }
    return out
  }
  return value
}

export function createFlagClient(opts: FlagClientOptions): FlagClient {
  const ttlMs = opts.ttlMs ?? 30_000
  const timeoutMs = opts.timeoutMs ?? 1500
  const maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? DEFAULT_FLAG_CACHE_MAX_ENTRIES))
  const now = opts.now ?? Date.now
  const normalizedToken = opts.token?.trim() ?? ''
  const normalizedBaseUrl =
    opts.baseUrl?.trim().replace(/\/+$/, '') ||
    (opts.serviceBinding ? 'https://dashboard.internal' : '')
  const canFetch = normalizedToken.length > 0 && normalizedBaseUrl.length > 0
  const doFetch: typeof fetch = opts.serviceBinding
    ? (input, init) => opts.serviceBinding!.fetch(input, init)
    : resolveFetchImpl(opts.fetchImpl)
  const url = normalizedBaseUrl
    ? `${normalizedBaseUrl}/v1/projects/${encodeURIComponent(
        opts.projectId,
      )}/environments/${encodeURIComponent(opts.env)}/flags/evaluate`
    : ''
  const cache = new Map<string, { at: number; stale: boolean; flags: FlagMap }>()
  const inflight = new Map<string, Promise<FlagMap>>()
  const exposed = new Set<string>()
  const maxExposedEntries = maxEntries * 4

  function setCacheEntry(key: string, entry: { at: number; stale: boolean; flags: FlagMap }): void {
    if (cache.has(key)) {
      cache.delete(key)
    } else {
      while (cache.size >= maxEntries) {
        const oldestKey = cache.keys().next().value
        if (oldestKey === undefined) break
        cache.delete(oldestKey)
      }
    }
    cache.set(key, entry)
  }

  async function evaluate(
    actorKey: string,
    ctx: Record<string, unknown> = {},
    keys?: string[],
  ): Promise<FlagMap> {
    if (!canFetch) {
      return { ...(opts.defaults ?? {}) }
    }

    const cacheKey = JSON.stringify([actorKey, canonicalizeValue(ctx), keys ? [...keys].sort() : null])
    const hit = cache.get(cacheKey)
    if (hit && !hit.stale && now() - hit.at < ttlMs) return hit.flags

    const pending = inflight.get(cacheKey)
    if (pending) return pending

    let req!: Promise<FlagMap>
    req = (async (): Promise<FlagMap> => {
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), timeoutMs)
      try {
        const res = await doFetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${normalizedToken}`,
          },
          body: JSON.stringify({ actor_key: actorKey, context: ctx, keys }),
          signal: ctl.signal,
        })
        if (!res.ok) throw new Error(`flags_http_${res.status}`)
        const body = (await res.json()) as { flags?: FlagMap }
        if (!body || typeof body.flags !== 'object' || body.flags === null) {
          throw new Error('flags_bad_response')
        }
        setCacheEntry(cacheKey, { at: now(), stale: false, flags: body.flags })
        return body.flags
      } catch {
        return hit?.flags ?? { ...(opts.defaults ?? {}) }
      } finally {
        clearTimeout(timer)
        if (inflight.get(cacheKey) === req) {
          inflight.delete(cacheKey)
        }
      }
    })()

    inflight.set(cacheKey, req)
    return req
  }

  function maybeExpose(flagKey: string, actorKey: string, result: FlagResult): void {
    if (!opts.onExpose) return
    const enabled = result.enabled === true
    const variant = enabled ? (result.variant ?? null) : null
    const dedupKey = JSON.stringify([actorKey, flagKey, enabled, variant])
    if (exposed.has(dedupKey)) return
    if (exposed.size >= maxExposedEntries) {
      const oldest = exposed.values().next().value
      if (oldest !== undefined) exposed.delete(oldest)
    }
    exposed.add(dedupKey)
    try {
      opts.onExpose({
        flagKey,
        enabled,
        variant,
        actorKey,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      })
    } catch {
      // ignore exposure telemetry failures so flag resolution never breaks
    }
  }

  async function lookup(key: string, actorKey: string, ctx?: Record<string, unknown>) {
    const flags = await evaluate(actorKey, ctx, [key])
    const result = flags[key] ?? opts.defaults?.[key] ?? KILL_SWITCH
    maybeExpose(key, actorKey, result)
    return result
  }

  return {
    evaluate,
    async isEnabled(key, actorKey, ctx) {
      return (await lookup(key, actorKey, ctx)).enabled === true
    },
    async variant(key, actorKey, ctx) {
      const r = await lookup(key, actorKey, ctx)
      return r.enabled ? (r.variant ?? null) : null
    },
    refresh() {
      for (const entry of cache.values()) {
        entry.stale = true
      }
      inflight.clear()
      exposed.clear()
    },
  }
}

/** Pure: map a flag variant name to a route in the table; undefined when no match. */
export function pickRouteByVariant<R extends LogicalModelRoute>(
  routes: Record<string, R>,
  variant: string | null | undefined,
): R | undefined {
  if (!variant || !Object.prototype.hasOwnProperty.call(routes, variant)) return undefined
  return routes[variant]
}

/** Resolve the route key for a logical model via flag variant, else the base key. */
export async function routeModelByFlag(
  routes: Record<string, LogicalModelRoute>,
  flags: FlagClient,
  flagKey: string,
  actorKey: string,
  baseKey: string,
  ctx?: Record<string, unknown>,
): Promise<{ key: string; route: LogicalModelRoute | undefined }> {
  const v = await flags.variant(flagKey, actorKey, ctx)
  const picked = pickRouteByVariant(routes, v)
  if (picked && v) return { key: v, route: picked }
  return { key: baseKey, route: routes[baseKey] }
}
