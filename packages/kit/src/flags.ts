import type { FirstPartyEvent, TargetEnv } from '@aisaaskit/core'
import type { KeyValueStore } from './adapters.js'
import type { LogicalModelRoute } from './ai.js'
import {
  forwardEventsToDashboard,
  type DashboardEventForwardResult,
  type EdgeExecutionContextLike,
  type ServiceBindingFetcher,
} from './analytics.js'
import { resolveFetchImpl } from './_fetch.js'
import { isBotOrQaRequest, TELEMETRY_LITE_QA_UTM_SOURCES } from './telemetry-lite.js'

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
const utf8Encoder = new TextEncoder()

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

// ============================================================================
// Zero-CLS Edge Experiment Engine (0ms local FNV-1a evaluation, sticky cookies,
// XSS-safe SSR bootstrap script, and QA-aware deduplicated exposure batching)
// ============================================================================

export type FlagKind = 'boolean' | 'percentage' | 'variant'

export interface FlagRuleCondition {
  attribute: string
  op: 'eq' | 'in'
  value: unknown
}

export interface FlagVariantWeight {
  key: string
  weight: number
}

export interface FlagRuleDefinition {
  flag_key: string
  kind: FlagKind
  enabled: boolean
  rollout_percent: number
  variants: FlagVariantWeight[]
  rules: FlagRuleCondition[]
  description?: string
  updated_at?: string
}

export interface FlagRulesetSnapshot {
  flags: FlagRuleDefinition[]
  etag?: string | null
  version?: string | number | null
  updatedAt?: string | null
  fetchedAtMs: number
}

/**
 * Deterministic 32-bit FNV-1a hash matching Console (`aisaas-dashboard/src/services/flags.ts`)
 * byte-for-byte. Synchronous and Cloudflare Workers / Node / Browser safe.
 */
export function fnv1a32(input: string): number {
  let h = 0x811c9dc5
  const bytes = utf8Encoder.encode(input)
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/**
 * Deterministic percentage rollout bucket in `[0, 99]` matching Console `flagBucket`.
 */
export function flagBucket(flagKey: string, actorKey: string): number {
  return fnv1a32(`${flagKey}:${actorKey}`) % 100
}

function ruleMatches(rule: FlagRuleCondition, context: Record<string, unknown>): boolean {
  const actual = context[rule.attribute]
  if (rule.op === 'eq') {
    return actual !== undefined && String(actual) === String(rule.value)
  }
  const list = Array.isArray(rule.value) ? rule.value : [rule.value]
  return actual !== undefined && list.some((v) => String(v) === String(actual))
}

/**
 * Pure, deterministic, 0ms local evaluation of a single Console `FlagRuleDefinition`.
 * Mirrors Console `evaluateFlag()` semantics identically.
 */
export function evaluateFlagRuleDefinition(
  flag: FlagRuleDefinition,
  actorKey: string,
  context: Record<string, unknown> = {},
): FlagResult {
  if (!flag.enabled) {
    return { enabled: false, variant: null, reason: 'disabled' }
  }
  const rules = Array.isArray(flag.rules) ? flag.rules : []
  if (!rules.every((r) => ruleMatches(r, context))) {
    return { enabled: false, variant: null, reason: 'rule_mismatch' }
  }
  if (flag.kind === 'boolean') {
    return { enabled: true, variant: null, reason: 'on' }
  }
  const bucket = flagBucket(flag.flag_key, actorKey)
  if (bucket >= flag.rollout_percent) {
    return { enabled: false, variant: null, reason: 'rollout_excluded' }
  }
  if (flag.kind === 'percentage') {
    return { enabled: true, variant: null, reason: 'rollout' }
  }
  const variants = Array.isArray(flag.variants) ? flag.variants : []
  const total = variants.reduce((sum, v) => sum + (Number.isFinite(v.weight) && v.weight > 0 ? v.weight : 0), 0)
  if (total <= 0) {
    return { enabled: false, variant: null, reason: 'no_variants' }
  }
  const point = ((fnv1a32(`${flag.flag_key}:variant:${actorKey}`) % 10000) / 10000) * total
  let acc = 0
  for (const v of variants) {
    const w = Number.isFinite(v.weight) && v.weight > 0 ? v.weight : 0
    acc += w
    if (point < acc) {
      return { enabled: true, variant: v.key, reason: 'variant' }
    }
  }
  return { enabled: true, variant: variants[variants.length - 1]!.key, reason: 'variant' }
}

function normalizeFlagRuleDefinition(raw: unknown): FlagRuleDefinition | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const flagKey = typeof r.flag_key === 'string' ? r.flag_key.trim() : typeof r.key === 'string' ? r.key.trim() : ''
  if (!flagKey) return null
  const rawKind = typeof r.kind === 'string' ? r.kind.trim().toLowerCase() : 'boolean'
  const kind: FlagKind =
    rawKind === 'percentage' || rawKind === 'variant' || rawKind === 'boolean' ? rawKind : 'boolean'
  const enabled = Boolean(r.enabled)
  const rawRollout = Number(r.rollout_percent ?? r.rolloutPercent ?? 100)
  const rollout_percent = Number.isFinite(rawRollout) ? Math.min(100, Math.max(0, Math.round(rawRollout))) : 100

  const variants: FlagVariantWeight[] = Array.isArray(r.variants)
    ? r.variants
        .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === 'object'))
        .map((v) => ({
          key: typeof v.key === 'string' ? v.key.trim() : '',
          weight: Number(v.weight ?? 0),
        }))
        .filter((v) => v.key.length > 0 && Number.isFinite(v.weight) && v.weight >= 0)
    : []

  const rules: FlagRuleCondition[] = Array.isArray(r.rules)
    ? r.rules
        .filter((rule): rule is Record<string, unknown> => Boolean(rule && typeof rule === 'object'))
        .map((rule) => ({
          attribute: typeof rule.attribute === 'string' ? rule.attribute.trim() : '',
          op: (rule.op === 'in' ? 'in' : 'eq') as 'eq' | 'in',
          value: rule.value,
        }))
        .filter((rule) => rule.attribute.length > 0)
    : []

  return {
    flag_key: flagKey,
    kind,
    enabled,
    rollout_percent,
    variants,
    rules,
    ...(typeof r.description === 'string' ? { description: r.description } : {}),
    ...(typeof r.updated_at === 'string' ? { updated_at: r.updated_at } : {}),
  }
}

function parseRulesetResponsePayload(
  raw: unknown,
  etag: string | null,
  fetchedAtMs: number,
): FlagRulesetSnapshot | null {
  if (Array.isArray(raw)) {
    const flags = raw.map(normalizeFlagRuleDefinition).filter((f): f is FlagRuleDefinition => f !== null)
    return { flags, etag, fetchedAtMs }
  }
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const list = Array.isArray(obj.flags)
    ? obj.flags
    : Array.isArray(obj.ruleset)
      ? obj.ruleset
      : Array.isArray(obj.rules)
        ? obj.rules
        : null
  if (!list) return null
  const flags = list.map(normalizeFlagRuleDefinition).filter((f): f is FlagRuleDefinition => f !== null)
  const bodyEtag = typeof obj.etag === 'string' && obj.etag.trim() ? obj.etag.trim() : etag
  const version =
    typeof obj.version === 'string' || typeof obj.version === 'number' ? obj.version : null
  const updatedAt =
    typeof obj.updated_at === 'string'
      ? obj.updated_at
      : typeof obj.updatedAt === 'string'
        ? obj.updatedAt
        : null
  return {
    flags,
    etag: bodyEtag,
    version,
    updatedAt,
    fetchedAtMs,
  }
}

export interface EdgeFlagsClientOptions {
  baseUrl?: string
  rulesetUrl?: string
  projectId: string
  env: string
  token?: string
  serviceBinding?: ServiceBindingFetcher
  fetchImpl?: typeof fetch
  /** Optional persistent KV cache (e.g. Cloudflare KV via `createCloudflareKvStore`). */
  kv?: KeyValueStore
  /** KV cache key (default: `aisaas:flags:ruleset:${projectId}:${env}`). */
  kvKey?: string
  /** KV entry TTL in seconds (default: `max(60, ceil(ttlMs / 1000) * 2)`). */
  kvTtlSec?: number
  /** In-memory ruleset freshness TTL in ms (default: `60_000`). */
  ttlMs?: number
  /** Upstream fetch timeout in ms (default: `1500`). */
  timeoutMs?: number
  /** Optional pre-seeded snapshot or flag list for zero-network cold-start evaluation. */
  initialRuleset?: FlagRulesetSnapshot | readonly FlagRuleDefinition[]
  /** Fallback flag values returned when no ruleset is loaded or a flag key is absent. */
  defaults?: FlagMap
  now?: () => number
  onExpose?: (exposure: FlagExposure) => void
  /** Optional batch exposure queue; when supplied, `isEnabled`/`variant` auto-queue exposures. */
  exposureQueue?: FlagExposureQueue
  maxExposedEntries?: number
}

export interface EdgeFlagsClient extends FlagClient {
  /** Synchronizes ruleset from memory/KV/Console `/flags/ruleset` (supports ETag `304`). */
  sync(force?: boolean): Promise<FlagRulesetSnapshot | null>
  /** Returns the currently cached in-memory ruleset snapshot, if any. */
  getRuleset(): FlagRulesetSnapshot | null
  /** Pure 0ms synchronous local evaluation using the loaded ruleset (or defaults). */
  evaluateSync(actorKey: string, ctx?: Record<string, unknown>, keys?: string[]): FlagMap
  /** Pure 0ms synchronous boolean flag lookup using the loaded ruleset (or defaults). */
  isEnabledSync(key: string, actorKey: string, ctx?: Record<string, unknown>): boolean
  /** Pure 0ms synchronous variant lookup using the loaded ruleset (or defaults). */
  variantSync(key: string, actorKey: string, ctx?: Record<string, unknown>): string | null
}

/**
 * Edge-first zero-CLS feature flag client:
 * - Pulls and caches the project ruleset snapshot from Console `/flags/ruleset` in memory + optional KV
 * - Supports conditional `If-None-Match` / `304 Not Modified` ETag revalidation and stale-while-error fallback
 * - Evaluates all flags locally in **0ms** using the exact same deterministic FNV-1a 32-bit algorithm as Console
 */
export function createEdgeFlagsClient(opts: EdgeFlagsClientOptions): EdgeFlagsClient {
  const ttlMs = Math.max(1, Math.floor(opts.ttlMs ?? 60_000))
  const timeoutMs = Math.max(1, Math.floor(opts.timeoutMs ?? 1500))
  const kvTtlSec = Math.max(60, Math.ceil(opts.kvTtlSec ?? (ttlMs / 1000) * 2))
  const kvKey = opts.kvKey ?? `aisaas:flags:ruleset:${opts.projectId}:${opts.env}`
  const now = opts.now ?? Date.now
  const normalizedToken = opts.token?.trim() ?? ''
  const normalizedBaseUrl =
    opts.baseUrl?.trim().replace(/\/+$/, '') ||
    (opts.serviceBinding ? 'https://dashboard.internal' : '')
  const rulesetUrl =
    opts.rulesetUrl?.trim() ||
    (normalizedBaseUrl
      ? `${normalizedBaseUrl}/v1/projects/${encodeURIComponent(
          opts.projectId,
        )}/environments/${encodeURIComponent(opts.env)}/flags/ruleset`
      : '')
  const canFetch = rulesetUrl.length > 0 && (normalizedToken.length > 0 || Boolean(opts.rulesetUrl))
  const doFetch: typeof fetch = opts.serviceBinding
    ? (input, init) => opts.serviceBinding!.fetch(input, init)
    : resolveFetchImpl(opts.fetchImpl)

  let snapshot: FlagRulesetSnapshot | null = null
  let flagIndex = new Map<string, FlagRuleDefinition>()
  let stale = false
  let inflightSync: Promise<FlagRulesetSnapshot | null> | null = null
  const exposed = new Set<string>()
  const maxExposedEntries = Math.max(1, Math.floor(opts.maxExposedEntries ?? DEFAULT_FLAG_CACHE_MAX_ENTRIES * 4))

  function applySnapshot(next: FlagRulesetSnapshot): void {
    snapshot = next
    flagIndex = new Map<string, FlagRuleDefinition>()
    for (const def of next.flags) {
      flagIndex.set(def.flag_key, def)
    }
    stale = false
  }

  if (opts.initialRuleset) {
    const initial = Array.isArray(opts.initialRuleset)
      ? parseRulesetResponsePayload(opts.initialRuleset, null, now())
      : parseRulesetResponsePayload(
          opts.initialRuleset,
          (opts.initialRuleset as FlagRulesetSnapshot).etag ?? null,
          (opts.initialRuleset as FlagRulesetSnapshot).fetchedAtMs ?? now(),
        )
    if (initial) {
      applySnapshot(initial)
    }
  }

  async function tryReadKv(): Promise<FlagRulesetSnapshot | null> {
    if (!opts.kv) return null
    try {
      const raw = await opts.kv.get(kvKey)
      if (!raw) return null
      const parsed = JSON.parse(raw) as FlagRulesetSnapshot
      if (!parsed || !Array.isArray(parsed.flags)) return null
      const normalized = parseRulesetResponsePayload(
        parsed,
        typeof parsed.etag === 'string' ? parsed.etag : null,
        typeof parsed.fetchedAtMs === 'number' ? parsed.fetchedAtMs : now(),
      )
      return normalized
    } catch {
      return null
    }
  }

  async function tryWriteKv(snap: FlagRulesetSnapshot): Promise<void> {
    if (!opts.kv) return
    try {
      await opts.kv.put(kvKey, JSON.stringify(snap), { ttlSec: kvTtlSec })
    } catch {
      // KV write failure must never break flag evaluation
    }
  }

  async function sync(force = false): Promise<FlagRulesetSnapshot | null> {
    const currentNow = now()
    if (!force && snapshot && !stale && currentNow - snapshot.fetchedAtMs < ttlMs) {
      return snapshot
    }
    if (inflightSync) return inflightSync

    let task!: Promise<FlagRulesetSnapshot | null>
    task = (async (): Promise<FlagRulesetSnapshot | null> => {
      if (!force && !snapshot) {
        const kvSnap = await tryReadKv()
        if (kvSnap) {
          applySnapshot(kvSnap)
          if (now() - kvSnap.fetchedAtMs < ttlMs) {
            return kvSnap
          }
        }
      }

      if (!canFetch) {
        return snapshot
      }

      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), timeoutMs)
      try {
        const headers: Record<string, string> = {
          accept: 'application/json',
        }
        if (normalizedToken) {
          headers.authorization = `Bearer ${normalizedToken}`
        }
        if (snapshot?.etag) {
          headers['if-none-match'] = snapshot.etag
        }

        const res = await doFetch(rulesetUrl, {
          method: 'GET',
          headers,
          signal: ctl.signal,
        })

        if (res.status === 304 && snapshot) {
          const refreshed: FlagRulesetSnapshot = {
            ...snapshot,
            etag: res.headers.get('etag') ?? snapshot.etag ?? null,
            fetchedAtMs: now(),
          }
          applySnapshot(refreshed)
          await tryWriteKv(refreshed)
          return refreshed
        }

        if (!res.ok) {
          throw new Error(`flags_ruleset_http_${res.status}`)
        }

        const body = await res.json()
        const parsed = parseRulesetResponsePayload(body, res.headers.get('etag'), now())
        if (!parsed) {
          throw new Error('flags_ruleset_bad_response')
        }
        applySnapshot(parsed)
        await tryWriteKv(parsed)
        return parsed
      } catch {
        // Stale-while-error fallback: keep existing memory snapshot, or try KV if memory empty
        if (!snapshot) {
          const kvSnap = await tryReadKv()
          if (kvSnap) {
            applySnapshot(kvSnap)
          }
        }
        return snapshot
      } finally {
        clearTimeout(timer)
        if (inflightSync === task) {
          inflightSync = null
        }
      }
    })()

    inflightSync = task
    return task
  }

  function evaluateSync(
    actorKey: string,
    ctx: Record<string, unknown> = {},
    keys?: string[],
  ): FlagMap {
    const out: FlagMap = {}
    if (!snapshot) {
      const defaults = opts.defaults ?? {}
      if (!keys) return { ...defaults }
      for (const k of keys) {
        if (Object.prototype.hasOwnProperty.call(defaults, k)) {
          out[k] = defaults[k]
        }
      }
      return out
    }

    if (keys) {
      for (const key of keys) {
        const def = flagIndex.get(key)
        if (def) {
          out[key] = evaluateFlagRuleDefinition(def, actorKey, ctx)
        } else if (opts.defaults && Object.prototype.hasOwnProperty.call(opts.defaults, key)) {
          out[key] = opts.defaults[key]
        }
      }
      return out
    }

    for (const def of snapshot.flags) {
      out[def.flag_key] = evaluateFlagRuleDefinition(def, actorKey, ctx)
    }
    if (opts.defaults) {
      for (const [k, v] of Object.entries(opts.defaults)) {
        if (!Object.prototype.hasOwnProperty.call(out, k)) {
          out[k] = v
        }
      }
    }
    return out
  }

  function maybeExpose(flagKey: string, actorKey: string, result: FlagResult): void {
    const enabled = result.enabled === true
    const variant = enabled ? (result.variant ?? null) : null
    if (opts.exposureQueue) {
      queueFlagExposure(opts.exposureQueue, {
        flagKey,
        actorKey,
        enabled,
        variant,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      })
    }
    if (!opts.onExpose) return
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
      // ignore exposure telemetry failures
    }
  }

  function lookupSync(key: string, actorKey: string, ctx?: Record<string, unknown>): FlagResult {
    const def = flagIndex.get(key)
    const result = def
      ? evaluateFlagRuleDefinition(def, actorKey, ctx)
      : (opts.defaults?.[key] ?? KILL_SWITCH)
    maybeExpose(key, actorKey, result)
    return result
  }

  return {
    sync,
    getRuleset() {
      return snapshot
    },
    evaluateSync,
    isEnabledSync(key, actorKey, ctx) {
      return lookupSync(key, actorKey, ctx).enabled === true
    },
    variantSync(key, actorKey, ctx) {
      const r = lookupSync(key, actorKey, ctx)
      return r.enabled ? (r.variant ?? null) : null
    },
    async evaluate(actorKey, ctx = {}, keys) {
      await sync(false)
      return evaluateSync(actorKey, ctx, keys)
    },
    async isEnabled(key, actorKey, ctx) {
      await sync(false)
      return lookupSync(key, actorKey, ctx).enabled === true
    },
    async variant(key, actorKey, ctx) {
      await sync(false)
      const r = lookupSync(key, actorKey, ctx)
      return r.enabled ? (r.variant ?? null) : null
    },
    refresh() {
      stale = true
      inflightSync = null
      exposed.clear()
      opts.exposureQueue?.clearDedup()
    },
  }
}

// ============================================================================
// Sticky Experiment Cookie Helpers (zero jitter across edge requests)
// ============================================================================

export const DEFAULT_EXPERIMENT_COOKIE_NAME = 'aisaas_exp'
export const DEFAULT_EXPERIMENT_COOKIE_MAX_AGE_SEC = 60 * 60 * 24 * 30 // 30 days

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const COOKIE_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const COOKIE_ATTR_UNSAFE_RE = /[\r\n\0;]/

function extractCookieHeader(
  input: string | Request | Headers | null | undefined,
): string {
  if (!input) return ''
  if (typeof input === 'string') return input
  if (input instanceof Headers) return input.get('cookie') ?? ''
  if (typeof (input as Request).headers?.get === 'function') {
    return (input as Request).headers.get('cookie') ?? ''
  }
  return ''
}

function parseSingleCookieValue(cookieHeader: string, name: string): string | null {
  if (!cookieHeader) return null
  const parts = cookieHeader.split(';')
  for (const part of parts) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx <= 0) continue
    const key = trimmed.slice(0, eqIdx).trim()
    if (key === name) {
      return trimmed.slice(eqIdx + 1).trim()
    }
  }
  return null
}

function serializeExperimentMap(assignments: Record<string, string>): string {
  const entries = Object.entries(assignments)
    .filter(([k, v]) => k.length > 0 && !FORBIDDEN_RECORD_KEYS.has(k) && v.length > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return entries.map(([k, v]) => `${encodeURIComponent(k)}:${encodeURIComponent(v)}`).join('&')
}

/**
 * Reads sticky experiment variant assignments from a `Cookie` header, `Headers`, or `Request`.
 * Tolerates malformed values and strips prototype-polluting keys.
 */
export function readExperimentCookie(
  source: string | Request | Headers | null | undefined,
  cookieName = DEFAULT_EXPERIMENT_COOKIE_NAME,
): Record<string, string> {
  const header = extractCookieHeader(source)
  const raw = parseSingleCookieValue(header, cookieName)
  if (!raw) return {}

  const out: Record<string, string> = Object.create(null)

  // Support optional URL-encoded JSON format for interoperability
  try {
    const decodedWhole = decodeURIComponent(raw)
    if (decodedWhole.startsWith('{') && decodedWhole.endsWith('}')) {
      const parsed = JSON.parse(decodedWhole) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (FORBIDDEN_RECORD_KEYS.has(k) || !k.trim()) continue
          if (typeof v === 'string' && v.trim()) {
            out[k.trim()] = v.trim()
          }
        }
        return { ...out }
      }
    }
  } catch {
    // fall through to compact k:v&k2:v2 parser
  }

  for (const pair of raw.split('&')) {
    if (!pair) continue
    const sep = pair.indexOf(':')
    if (sep <= 0) continue
    try {
      const k = decodeURIComponent(pair.slice(0, sep)).trim()
      const v = decodeURIComponent(pair.slice(sep + 1)).trim()
      if (!k || !v || FORBIDDEN_RECORD_KEYS.has(k)) continue
      out[k] = v
    } catch {
      // ignore malformed segments
    }
  }

  return { ...out }
}

export type FlagAssignmentInput = FlagMap | Record<string, string | boolean | null | undefined | FlagResult>

function normalizeFlagValueToAssignment(val: string | boolean | null | undefined | FlagResult): string | null {
  if (val === null || val === undefined) return null
  if (typeof val === 'string') {
    const trimmed = val.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof val === 'boolean') {
    return val ? 'on' : 'off'
  }
  if (typeof val === 'object') {
    if (!val.enabled) return 'off'
    if (typeof val.variant === 'string' && val.variant.trim().length > 0) {
      return val.variant.trim()
    }
    return 'on'
  }
  return null
}

export interface AssignExperimentCookieOptions {
  /** Incoming Request, Headers, or raw Cookie header string to preserve sticky buckets from. */
  request?: Request | Headers | string | null
  /** Optional pre-parsed sticky assignments (merged before evaluated `flags`). */
  existingAssignments?: Record<string, string>
  /** Newly evaluated flags or variant map to persist in the cookie. */
  flags: FlagAssignmentInput
  cookieName?: string
  maxAgeSec?: number
  path?: string
  domain?: string
  sameSite?: 'Lax' | 'Strict' | 'None'
  secure?: boolean
  httpOnly?: boolean
  /** Preserve existing cookie buckets for flags already assigned (default `true` for zero jitter). */
  preserveExisting?: boolean
  /** Optional allowlist of active flag keys; any stale cookie keys outside this list are pruned. */
  activeKeys?: readonly string[]
}

export interface AssignExperimentCookieResult {
  assignments: Record<string, string>
  changed: boolean
  cookieName: string
  cookieValue: string
  setCookieHeader: string
}

/**
 * Merges evaluated edge experiment assignments with any existing sticky cookie assignments
 * and builds an RFC 6265 `Set-Cookie` header value so visitors keep a stable bucket across requests.
 */
export function assignExperimentCookie(
  options: AssignExperimentCookieOptions,
): AssignExperimentCookieResult {
  const cookieName = options.cookieName ?? DEFAULT_EXPERIMENT_COOKIE_NAME
  if (!COOKIE_TOKEN_RE.test(cookieName)) {
    throw new Error(`Invalid experiment cookie name: "${cookieName}"`)
  }
  const path = options.path ?? '/'
  if (COOKIE_ATTR_UNSAFE_RE.test(path)) {
    throw new Error('Invalid cookie path attribute')
  }
  if (options.domain !== undefined && COOKIE_ATTR_UNSAFE_RE.test(options.domain)) {
    throw new Error('Invalid cookie domain attribute')
  }

  const preserveExisting = options.preserveExisting !== false
  const activeKeySet = options.activeKeys ? new Set(options.activeKeys) : null
  const fromRequest = readExperimentCookie(options.request, cookieName)
  const existing: Record<string, string> = {
    ...fromRequest,
    ...(options.existingAssignments ?? {}),
  }

  const merged: Record<string, string> = {}

  if (preserveExisting) {
    for (const [k, v] of Object.entries(existing)) {
      if (FORBIDDEN_RECORD_KEYS.has(k) || !k.trim() || !v.trim()) continue
      if (activeKeySet && !activeKeySet.has(k)) continue
      merged[k] = v
    }
  }

  for (const [rawKey, rawVal] of Object.entries(options.flags)) {
    const k = rawKey.trim()
    if (!k || FORBIDDEN_RECORD_KEYS.has(k)) continue
    if (activeKeySet && !activeKeySet.has(k)) continue
    if (preserveExisting && Object.prototype.hasOwnProperty.call(merged, k)) {
      continue
    }
    const normalized = normalizeFlagValueToAssignment(rawVal)
    if (normalized !== null) {
      merged[k] = normalized
    }
  }

  const prevSerialized = serializeExperimentMap(fromRequest)
  const nextSerialized = serializeExperimentMap(merged)
  const changed = prevSerialized !== nextSerialized

  const sameSite = options.sameSite ?? 'Lax'
  const isLocalHttp =
    options.request &&
    typeof options.request === 'object' &&
    'url' in options.request &&
    typeof options.request.url === 'string' &&
    /^http:\/\/(?:localhost|127\.0\.0\.1)(?::|\/|$)/i.test(options.request.url)
  const secure = options.secure ?? (sameSite === 'None' ? true : !isLocalHttp)
  const maxAgeSec =
    nextSerialized.length === 0
      ? 0
      : Math.max(0, Math.floor(options.maxAgeSec ?? DEFAULT_EXPERIMENT_COOKIE_MAX_AGE_SEC))

  const parts = [
    `${cookieName}=${nextSerialized}`,
    `Path=${path}`,
    `Max-Age=${maxAgeSec}`,
    `SameSite=${sameSite}`,
  ]
  if (options.domain) parts.push(`Domain=${options.domain}`)
  if (secure) parts.push('Secure')
  if (options.httpOnly) parts.push('HttpOnly')

  return {
    assignments: merged,
    changed,
    cookieName,
    cookieValue: nextSerialized,
    setCookieHeader: parts.join('; '),
  }
}

// ============================================================================
// Zero-CLS SSR Bootstrap Script & HTML Data Attributes (XSS-Safe)
// ============================================================================

const SAFE_JS_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Serializes data safely for inline `<script>` embedding.
 * Neutralizes `</script>`, `<!--`, `-->`, `&`, and JS line-separator U+2028/U+2029.
 */
function serializeInlineScriptJson(data: unknown): string {
  const raw = JSON.stringify(data) ?? '{}'
  return raw
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function sanitizeDataAttrSuffix(flagKey: string): string {
  return flagKey
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function sanitizeDataAttrPrefix(prefix: string): string {
  const cleaned = prefix
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
  if (!cleaned.startsWith('data-')) {
    return `data-${cleaned.replace(/^-+/, '') || 'exp-'}`
  }
  return cleaned.endsWith('-') ? cleaned : `${cleaned}-`
}

export interface ZeroClsFlagBootstrapOptions {
  /** Global window property name (default: `'__AISAAS_FLAGS__'`). */
  globalName?: string
  /** HTML `data-*` attribute prefix placed on `<html>` (default: `'data-exp-'`). */
  dataAttrPrefix?: string
  /** Optional CSP script nonce attribute value. */
  nonce?: string
  /** Whether inline script immediately mirrors attributes onto `document.documentElement` (default: `true`). */
  applyToDocumentElement?: boolean
}

export interface ZeroClsFlagBootstrapResult {
  /** Normalized map of `flagKey -> variantString`. */
  normalizedAssignments: Record<string, string>
  /** Map of sanitized `data-exp-*` attributes for SSR `<html ...>` rendering. */
  htmlAttributes: Record<string, string>
  /** Pre-escaped attribute string ready to interpolate onto `<html ${htmlAttributesString}>`. */
  htmlAttributesString: string
  /** Minified, XSS-safe JavaScript body (without `<script>` wrapper). */
  inlineScript: string
  /** Complete `<script>...</script>` tag ready to place at the top of `<head>`. */
  scriptTag: string
}

/**
 * Generates an XSS-safe inline `<script>` and `data-exp-*` HTML attributes so SSR pages
 * render the exact assigned experiment variants on first paint with zero CLS flicker.
 */
export function buildZeroClsFlagBootstrapScript(
  assignments: FlagAssignmentInput,
  options: ZeroClsFlagBootstrapOptions = {},
): ZeroClsFlagBootstrapResult {
  const globalName = options.globalName ?? '__AISAAS_FLAGS__'
  if (!SAFE_JS_IDENTIFIER_RE.test(globalName)) {
    throw new Error(`Invalid globalName "${globalName}": must be a valid JS identifier`)
  }
  const attrPrefix = sanitizeDataAttrPrefix(options.dataAttrPrefix ?? 'data-exp-')
  const applyToDoc = options.applyToDocumentElement !== false

  const normalizedAssignments: Record<string, string> = {}
  const htmlAttributes: Record<string, string> = {}
  const attrEntries: Array<[string, string]> = []

  const sortedKeys = Object.keys(assignments)
    .filter((k) => !FORBIDDEN_RECORD_KEYS.has(k) && k.trim().length > 0)
    .sort()

  for (const key of sortedKeys) {
    const val = normalizeFlagValueToAssignment(assignments[key])
    if (val === null) continue
    normalizedAssignments[key] = val
    const suffix = sanitizeDataAttrSuffix(key)
    if (suffix) {
      const attrName = `${attrPrefix}${suffix}`
      htmlAttributes[attrName] = val
      attrEntries.push([attrName, val])
    }
  }

  const htmlAttributesString = attrEntries
    .map(([name, val]) => `${name}="${escapeHtmlAttr(val)}"`)
    .join(' ')

  const assignmentsJson = serializeInlineScriptJson(normalizedAssignments)
  const attrsJson = serializeInlineScriptJson(htmlAttributes)

  const inlineScript = applyToDoc
    ? `(function(){var f=${assignmentsJson},a=${attrsJson},d=document.documentElement;window.${globalName}=f;if(d){for(var k in a){if(Object.prototype.hasOwnProperty.call(a,k))d.setAttribute(k,a[k])}}})();`
    : `(function(){window.${globalName}=${assignmentsJson};})();`

  const nonceAttr =
    typeof options.nonce === 'string' && options.nonce.trim().length > 0
      ? ` nonce="${escapeHtmlAttr(options.nonce.trim())}"`
      : ''
  const scriptTag = `<script${nonceAttr}>${inlineScript}</script>`

  return {
    normalizedAssignments,
    htmlAttributes,
    htmlAttributesString,
    inlineScript,
    scriptTag,
  }
}

// ============================================================================
// Deduplicated Batch Exposure Reporter (reuses Console /events/batch + QA tags)
// ============================================================================

export interface FlagExposureQueueOptions {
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
  /** Max events buffered in memory before oldest/excess handling (default: `500`). */
  maxQueueSize?: number
  /** Max dedup tuples remembered to prevent duplicate `flag_exposed` spam (default: `4000`). */
  maxDedupEntries?: number
  /** Drop QA-isolated exposures instead of forwarding them with `is_internal: true` (default: `false`). */
  dropQa?: boolean
  now?: () => number
  onError?: (err: unknown, chunkIndex: number) => void
}

export interface QueueFlagExposureInput {
  flagKey: string
  actorKey: string
  enabled: boolean
  variant?: string | null
  reason?: string
  visitorId?: string
  sessionId?: string
  path?: string
  /** Optional incoming Request used to auto-detect QA/internal traffic (`?utm_source=qa`, `X-AISaaS-QA: 1`, etc.). */
  request?: Request | null
  isInternal?: boolean
  isQa?: boolean
  utmSource?: string
  props?: Record<string, unknown>
  occurredAt?: string
}

export interface FlagExposureQueue {
  queue(exposure: QueueFlagExposureInput): boolean
  flush(ctx?: EdgeExecutionContextLike | null): Promise<DashboardEventForwardResult>
  pendingCount(): number
  peekPending(): readonly FirstPartyEvent[]
  clearDedup(): void
}

function generateExposureEventId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `exp-${crypto.randomUUID()}`
    }
  } catch {
    // fallback
  }
  return `exp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function resolveRequestPathname(req?: Request | null): string {
  if (!req?.url) return '/'
  try {
    return new URL(req.url, 'https://example.invalid').pathname || '/'
  } catch {
    return '/'
  }
}

function detectQaExposure(input: QueueFlagExposureInput): boolean {
  if (input.isQa === true || input.isInternal === true) return true
  if (
    typeof input.utmSource === 'string' &&
    TELEMETRY_LITE_QA_UTM_SOURCES.includes(input.utmSource.trim().toLowerCase())
  ) {
    return true
  }
  if (input.request && isBotOrQaRequest(input.request)) {
    return true
  }
  return false
}

/**
 * Creates a deduplicated batch `flag_exposed` exposure reporter that reuses
 * Console `/events/batch` via `forwardEventsToDashboard` and automatically
 * carries QA isolation tags (`is_internal: true`, `traffic: 'internal'`).
 */
export function createFlagExposureQueue(opts: FlagExposureQueueOptions): FlagExposureQueue {
  const maxQueueSize = Math.max(1, Math.floor(opts.maxQueueSize ?? 500))
  const maxDedupEntries = Math.max(1, Math.floor(opts.maxDedupEntries ?? 4000))
  const now = opts.now ?? Date.now
  const buffer: FirstPartyEvent[] = []
  const seen = new Set<string>()

  function queue(exposure: QueueFlagExposureInput): boolean {
    const flagKey = exposure.flagKey?.trim()
    const actorKey = exposure.actorKey?.trim()
    if (!flagKey || !actorKey) return false

    const enabled = exposure.enabled === true
    const variant = enabled ? (exposure.variant ?? null) : null
    const isQa = detectQaExposure(exposure)

    if (isQa && opts.dropQa === true) {
      return false
    }

    const dedupKey = JSON.stringify([
      actorKey,
      flagKey,
      enabled,
      variant,
      exposure.sessionId ?? '',
    ])
    if (seen.has(dedupKey)) {
      return false
    }
    if (seen.size >= maxDedupEntries) {
      const oldest = seen.values().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    seen.add(dedupKey)

    const visitorId =
      exposure.visitorId?.trim() ||
      (actorKey.startsWith('anon:') ? actorKey.slice('anon:'.length) : actorKey)
    const path = exposure.path?.trim() || resolveRequestPathname(exposure.request)
    const occurredAt = exposure.occurredAt ?? new Date(now()).toISOString()

    const event: FirstPartyEvent = {
      event_id: generateExposureEventId(),
      project_id: opts.projectId,
      env: opts.env,
      event_name: 'flag_exposed',
      occurred_at: occurredAt,
      actor_key: actorKey,
      visitor_id: visitorId,
      ...(exposure.sessionId ? { session_id: exposure.sessionId } : {}),
      path,
      is_internal: isQa,
      traffic: isQa ? 'internal' : 'human',
      ...(exposure.utmSource
        ? { utm_source: exposure.utmSource }
        : isQa
          ? { utm_source: 'qa' }
          : {}),
      schema_version: '1.0.0',
      props: {
        ...(exposure.props ?? {}),
        flag_key: flagKey,
        enabled,
        variant,
        ...(exposure.reason !== undefined ? { reason: exposure.reason } : {}),
        ...(isQa ? { qa_isolated: true } : {}),
      },
    }

    if (buffer.length >= maxQueueSize) {
      buffer.shift()
    }
    buffer.push(event)
    return true
  }

  async function flush(ctx?: EdgeExecutionContextLike | null): Promise<DashboardEventForwardResult> {
    if (buffer.length === 0) {
      return {
        ok: true,
        attempted: 0,
        queued: 0,
        accepted: 0,
        duplicates: 0,
        rejected: 0,
        unconfirmed: 0,
        chunksSent: 0,
        failedChunks: 0,
        errors: [],
      }
    }

    const batch = buffer.splice(0, buffer.length)
    const task = forwardEventsToDashboard(batch, {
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

    if (ctx && typeof ctx.waitUntil === 'function') {
      try {
        ctx.waitUntil(task)
      } catch {
        // ignore waitUntil failure
      }
    }

    return task
  }

  return {
    queue,
    flush,
    pendingCount() {
      return buffer.length
    },
    peekPending() {
      return [...buffer]
    },
    clearDedup() {
      seen.clear()
    },
  }
}

/**
 * Enqueues a single `flag_exposed` event into a `FlagExposureQueue` with automatic
 * QA isolation tagging and duplicate suppression.
 */
export function queueFlagExposure(
  queue: FlagExposureQueue,
  exposure: QueueFlagExposureInput,
): boolean {
  return queue.queue(exposure)
}
