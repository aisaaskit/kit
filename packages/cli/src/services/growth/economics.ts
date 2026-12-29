import { resolve } from 'node:path'
import {
  EXIT_CODES,
  projectApiPath,
  UsageCostRecordSchema,
  type CommandSpec,
  type UsageCostRecord,
} from '@aisaaskit/contracts'
import { getStringFlag, type FlagValue } from '../../core/argv.js'
import { CliExecutionError, okResult, type CommandResult } from '../../core/envelope.js'
import type { CommandContext } from '../../core/registry.js'
import {
  asPlainRecord,
  DashboardHttpError,
  parsePositiveInt,
  readJsonl,
  requestDashboard,
  requireAppId,
  resolveDashboardConnection,
  resolveRemoteEnv,
  toFiniteNumber,
  wrapDashboardError,
} from './client.js'
import type {
  EconomicsCompletenessStatus,
  EconomicsDataCompleteness,
  EconomicsWindowQuery,
  ExtractedWindowMeta,
  NormalizedRevenueWindowResult,
  RevenueWindowNormalizationOptions,
  SuppressedEconomicsRecommendation,
} from './types.js'

function toUtcDateString(ms: number): string {
  const d = new Date(ms)
  const utcDayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
  return new Date(utcDayMs).toISOString().slice(0, 10)
}

function normalizeRevenueWindowWithMeta(
  revenue: unknown,
  fallbackDays: number,
  now: Date = new Date(),
  options: RevenueWindowNormalizationOptions = {},
): NormalizedRevenueWindowResult {
  if (!revenue || typeof revenue !== 'object' || Array.isArray(revenue)) {
    return { revenue, windowSynthesized: false }
  }
  const obj = revenue as Record<string, unknown>
  const windowDays =
    typeof obj.window_days === 'number' && Number.isFinite(obj.window_days) && obj.window_days > 0
      ? Math.trunc(obj.window_days)
      : typeof obj.days === 'number' && Number.isFinite(obj.days) && obj.days > 0
        ? Math.trunc(obj.days)
        : fallbackDays

  const hasWindowFrom = typeof obj.window_from === 'string' && obj.window_from.trim().length > 0
  const hasWindowTo = typeof obj.window_to === 'string' && obj.window_to.trim().length > 0
  if (hasWindowFrom && hasWindowTo) {
    return { revenue, windowSynthesized: false }
  }

  const DAY_MS = 86_400_000
  const anchorCandidate =
    options.endAt ??
    (typeof obj.generated_at === 'string'
      ? obj.generated_at
      : typeof obj.as_of === 'string'
        ? obj.as_of
        : undefined)
  const parsedAnchor = anchorCandidate ? Date.parse(anchorCandidate) : Number.NaN
  const parsedExplicitStart = options.startAt ? Date.parse(options.startAt) : Number.NaN

  let windowTo: string
  let windowFrom: string

  if (hasWindowTo) {
    windowTo = (obj.window_to as string).trim()
    const parsedTo = Date.parse(windowTo)
    const toMs = Number.isFinite(parsedTo) ? parsedTo : now.getTime()
    windowFrom = hasWindowFrom
      ? (obj.window_from as string).trim()
      : Number.isFinite(parsedExplicitStart)
        ? toUtcDateString(parsedExplicitStart)
        : toUtcDateString(toMs - windowDays * DAY_MS)
  } else if (hasWindowFrom) {
    windowFrom = (obj.window_from as string).trim()
    if (Number.isFinite(parsedAnchor)) {
      windowTo = toUtcDateString(parsedAnchor)
    } else {
      const parsedFrom = Date.parse(windowFrom)
      windowTo = Number.isFinite(parsedFrom)
        ? toUtcDateString(parsedFrom + windowDays * DAY_MS)
        : toUtcDateString(now.getTime())
    }
  } else {
    const toMs = Number.isFinite(parsedAnchor) ? parsedAnchor : now.getTime()
    windowTo = toUtcDateString(toMs)
    windowFrom = Number.isFinite(parsedExplicitStart)
      ? toUtcDateString(parsedExplicitStart)
      : toUtcDateString(toMs - windowDays * DAY_MS)
  }

  return {
    revenue: {
      ...obj,
      ...(obj.window_days === undefined ? { window_days: windowDays } : {}),
      window_from: windowFrom,
      window_to: windowTo,
    },
    windowSynthesized: true,
  }
}

function normalizeRevenueWindow(
  revenue: unknown,
  fallbackDays: number,
  now: Date = new Date(),
  options: RevenueWindowNormalizationOptions = {},
): unknown {
  return normalizeRevenueWindowWithMeta(revenue, fallbackDays, now, options).revenue
}

function parseEconomicsDaysFlag(raw: FlagValue | undefined, fallback = 7): number {
  if (raw === undefined) return fallback
  if (typeof raw === 'boolean') {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid value "${String(raw)}" for --days. Expected an integer between 1 and 365.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const str = String(Array.isArray(raw) ? raw[raw.length - 1] : raw).trim()
  if (!/^-?\d+$/.test(str)) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid value "${str}" for --days. Expected an integer between 1 and 365.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const parsed = Number.parseInt(str, 10)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 365) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid value "${str}" for --days. Expected an integer between 1 and 365.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return parsed
}

export function buildEconomicsQueryParams(input: {
  days?: number
  startAt?: string
  endAt?: string
  timezone?: string
}): { params: URLSearchParams; window: EconomicsWindowQuery & { explicit_days?: boolean } } {
  const startAt = input.startAt?.trim() || undefined
  const endAt = input.endAt?.trim() || undefined
  const timezone = input.timezone?.trim() || undefined
  const hasExplicitBounds = Boolean(startAt || endAt)

  let explicitDays: number | undefined
  if (input.days !== undefined) {
    if (!Number.isInteger(input.days) || input.days < 1 || input.days > 365) {
      throw new CliExecutionError({
        code: 'INVALID_FLAG_VALUE',
        category: 'args',
        reason: `Invalid value "${String(input.days)}" for --days. Expected an integer between 1 and 365.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    explicitDays = input.days
  }

  let startMs: number | undefined
  let endMs: number | undefined
  if (startAt) {
    startMs = Date.parse(startAt)
    if (!Number.isFinite(startMs)) {
      throw new CliExecutionError({
        code: 'INVALID_ARGS',
        category: 'args',
        reason: `Invalid --start-at timestamp/date: "${startAt}". Expected ISO-8601 date or timestamp.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
  }
  if (endAt) {
    endMs = Date.parse(endAt)
    if (!Number.isFinite(endMs)) {
      throw new CliExecutionError({
        code: 'INVALID_ARGS',
        category: 'args',
        reason: `Invalid --end-at timestamp/date: "${endAt}". Expected ISO-8601 date or timestamp.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
  }
  if (startMs !== undefined && endMs !== undefined && startMs >= endMs) {
    throw new CliExecutionError({
      code: 'INVALID_ARGS',
      category: 'args',
      reason: `Invalid window bounds: --start-at (${startAt}) must be earlier than --end-at (${endAt}).`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (timezone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    } catch {
      throw new CliExecutionError({
        code: 'INVALID_ARGS',
        category: 'args',
        reason: `Invalid --timezone "${timezone}". Expected a valid IANA timezone (e.g. UTC, America/Los_Angeles).`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
  }

  const params = new URLSearchParams()
  const derivedSpanDays =
    startMs !== undefined && endMs !== undefined
      ? Math.max(1, Math.round((endMs - startMs) / 86_400_000))
      : 7
  const effectiveDays = explicitDays ?? (hasExplicitBounds ? derivedSpanDays : 7)

  // Only send ?days=... when explicitly provided or when no --start-at/--end-at bounds were passed
  if (explicitDays !== undefined || !hasExplicitBounds) {
    params.set('days', String(effectiveDays))
  }
  if (startAt) params.set('start_at', startAt)
  if (endAt) params.set('end_at', endAt)
  if (timezone) params.set('timezone', timezone)

  return {
    params,
    window: {
      days: effectiveDays,
      explicit_days: explicitDays !== undefined || !hasExplicitBounds,
      ...(startAt ? { start_at: startAt } : {}),
      ...(endAt ? { end_at: endAt } : {}),
      ...(timezone ? { timezone } : {}),
    },
  }
}

const AUTOMATED_SCALE_OR_KILL_RE =
  /\b(?:scale[\s_-]?up|scale_ads|increase[\s_-]?(?:spend|budget|ads?)|expand[\s_-]?(?:spend|ads?|traffic|acquisition)|double[\s_-]?down|kill[\s_-]?site|sunset|shut[\s_-]?down|archive[\s_-]?site|stop[\s_-]?site|terminate[\s_-]?site|decommission)\b/i

function isScaleOrKillRecommendation(item: unknown): boolean {
  if (typeof item === 'string') {
    return AUTOMATED_SCALE_OR_KILL_RE.test(item)
  }
  const rec = asPlainRecord(item)
  if (!rec) return false
  const fields = [
    rec.action,
    rec.kind,
    rec.type,
    rec.code,
    rec.id,
    rec.decision,
    rec.recommendation,
    rec.title,
    rec.label,
    rec.summary,
  ]
  for (const f of fields) {
    if (typeof f === 'string' && AUTOMATED_SCALE_OR_KILL_RE.test(f)) {
      return true
    }
  }
  return false
}

function extractWindowMeta(payload: Record<string, unknown> | null): ExtractedWindowMeta {
  if (!payload) return {}
  const nestedWin = asPlainRecord(payload.window)
  const days = toFiniteNumber(
    payload.window_days ?? payload.days ?? nestedWin?.days ?? nestedWin?.window_days,
  )
  const fromRaw = payload.window_from ?? payload.start_at ?? nestedWin?.window_from ?? nestedWin?.start_at
  const toRaw = payload.window_to ?? payload.end_at ?? nestedWin?.window_to ?? nestedWin?.end_at
  const tzRaw = payload.timezone ?? nestedWin?.timezone
  return {
    ...(days !== undefined && days > 0 ? { days: Math.trunc(days) } : {}),
    ...(typeof fromRaw === 'string' && fromRaw.trim() ? { window_from: fromRaw.trim() } : {}),
    ...(typeof toRaw === 'string' && toRaw.trim() ? { window_to: toRaw.trim() } : {}),
    ...(typeof tzRaw === 'string' && tzRaw.trim() ? { timezone: tzRaw.trim() } : {}),
  }
}

function hasTruncationFlag(payload: Record<string, unknown> | null): boolean {
  if (!payload) return false
  const containers: Array<Record<string, unknown> | null> = [
    payload,
    asPlainRecord(payload.completeness),
    asPlainRecord(payload.data_completeness),
    asPlainRecord(payload.meta),
    asPlainRecord(payload.pagination),
    asPlainRecord(payload.limits),
  ]
  for (const c of containers) {
    if (!c) continue
    if (
      c.truncated === true ||
      c.is_truncated === true ||
      c.row_limit_hit === true ||
      c.has_more === true ||
      (typeof c.data_state === 'string' && c.data_state.trim().toLowerCase() === 'truncated') ||
      (typeof c.status === 'string' && c.status.trim().toLowerCase() === 'truncated')
    ) {
      return true
    }
    const rowsTruncated = toFiniteNumber(c.rows_truncated)
    if (rowsTruncated !== undefined && rowsTruncated > 0) return true
    const rowLimit = toFiniteNumber(c.row_limit ?? c.max_rows)
    const rowsScanned = toFiniteNumber(c.rows_scanned ?? c.rows_returned ?? c.row_count)
    if (rowLimit !== undefined && rowLimit > 0 && rowsScanned !== undefined && rowsScanned >= rowLimit) {
      return true
    }
  }
  const sources = asPlainRecord(payload.sources)
  if (sources) {
    for (const val of Object.values(sources)) {
      const s = asPlainRecord(val)
      if (!s) continue
      if (
        s.truncated === true ||
        s.is_truncated === true ||
        s.row_limit_hit === true ||
        (typeof s.state === 'string' && s.state.trim().toLowerCase() === 'truncated')
      ) {
        return true
      }
    }
  }
  return false
}

function collectMissingSnapshots(payload: Record<string, unknown> | null, prefix: string): string[] {
  if (!payload) return []
  const missing = new Set<string>()
  const containers: Array<Record<string, unknown> | null> = [
    payload,
    asPlainRecord(payload.completeness),
    asPlainRecord(payload.data_completeness),
    asPlainRecord(payload.mrr_breakdown),
    asPlainRecord(payload.meta),
  ]
  for (const c of containers) {
    if (!c) continue
    if (Array.isArray(c.missing_snapshots)) {
      for (const item of c.missing_snapshots) {
        if (typeof item === 'string' && item.trim()) missing.add(item.trim())
      }
    }
    if (c.snapshot_missing === true) missing.add(`${prefix}_snapshot`)
    if (c.ad_snapshot_missing === true) missing.add('ad_snapshot')
    if (c.subscription_snapshot_missing === true || c.missing_subscription_snapshot === true) {
      missing.add('subscription_snapshot')
    }
    if (c.mrr_snapshot_missing === true) missing.add('mrr_snapshot')
    const state = typeof c.data_state === 'string' ? c.data_state.trim().toLowerCase() : ''
    if (state === 'missing_snapshot' || state === 'snapshot_missing') {
      missing.add(`${prefix}_snapshot`)
    }
  }
  const sources = asPlainRecord(payload.sources)
  if (sources) {
    for (const [k, val] of Object.entries(sources)) {
      const s = asPlainRecord(val)
      if (!s) continue
      const st = typeof s.state === 'string' ? s.state.trim().toLowerCase() : ''
      if (s.missing === true || st === 'missing' || st === 'missing_snapshot' || st === 'unavailable') {
        missing.add(k)
      }
    }
  }
  return Array.from(missing)
}

function hasDelayedFlag(payload: Record<string, unknown> | null): boolean {
  if (!payload) return false
  const containers: Array<Record<string, unknown> | null> = [
    payload,
    asPlainRecord(payload.completeness),
    asPlainRecord(payload.data_completeness),
    asPlainRecord(payload.meta),
  ]
  for (const c of containers) {
    if (!c) continue
    const state = typeof c.data_state === 'string' ? c.data_state.trim().toLowerCase() : ''
    if (c.delayed === true || c.stale === true || state === 'delayed' || state === 'stale') {
      return true
    }
    const lagHours = toFiniteNumber(c.lag_hours ?? c.delay_hours)
    if (lagHours !== undefined && lagHours > 0) return true
  }
  return false
}

function hasNoSamplesFlag(payload: Record<string, unknown> | null): boolean {
  if (!payload) return false
  const containers: Array<Record<string, unknown> | null> = [
    payload,
    asPlainRecord(payload.completeness),
    asPlainRecord(payload.data_completeness),
    asPlainRecord(payload.meta),
  ]
  for (const c of containers) {
    if (!c) continue
    const state = typeof c.data_state === 'string' ? c.data_state.trim().toLowerCase() : ''
    if (
      c.no_samples === true ||
      state === 'no_samples' ||
      state === 'no_data' ||
      state === 'empty'
    ) {
      return true
    }
    const sampleCount = toFiniteNumber(c.sample_count)
    if (sampleCount !== undefined && sampleCount === 0 && c.verified_zero !== true) {
      return true
    }
  }
  return false
}

function hasUpstreamIncompleteFlag(payload: Record<string, unknown> | null): boolean {
  if (!payload) return false
  const containers: Array<Record<string, unknown> | null> = [
    payload,
    asPlainRecord(payload.completeness),
    asPlainRecord(payload.data_completeness),
    asPlainRecord(payload.meta),
  ]
  for (const c of containers) {
    if (!c) continue
    const state = typeof c.data_state === 'string' ? c.data_state.trim().toLowerCase() : ''
    if (
      c.complete === false ||
      c.is_complete === false ||
      c.incomplete === true ||
      c.ad_snapshot_window_mismatch === true ||
      c.snapshot_window_mismatch === true ||
      c.currency_reconciliation_required === true ||
      c.unverified_fx === true ||
      state === 'incomplete' ||
      state === 'partial' ||
      state === 'degraded' ||
      state === 'missing' ||
      state === 'error'
    ) {
      return true
    }
  }
  return false
}

export function evaluateEconomicsCompletenessAndGuardrails(input: {
  requestedWindow: EconomicsWindowQuery & { explicit_days?: boolean }
  unitEconomics: unknown
  revenue: unknown
  revenueWindowSynthesized: boolean
}): {
  unit_economics: unknown
  revenue: unknown
  window: {
    days: number
    start_at: string | null
    end_at: string | null
    timezone: string
    unit_economics_window: ExtractedWindowMeta
    revenue_window: ExtractedWindowMeta
    aligned: boolean
  }
  truncated: boolean
  data_completeness: EconomicsDataCompleteness
  warnings: string[]
  automated_decisions_allowed: boolean
  recommendations: unknown[]
  suppressed_recommendations: SuppressedEconomicsRecommendation[]
  qa_excluded?: Record<string, unknown>
} {
  const ueRec = asPlainRecord(input.unitEconomics)
  const revRec = asPlainRecord(input.revenue)

  const warnings: string[] = []
  const reasons: string[] = []
  const missingSources: string[] = []

  if (!ueRec) {
    missingSources.push('unit_economics')
    reasons.push('missing_unit_economics')
    warnings.push('missing_unit_economics: /unit-economics payload is missing or invalid')
  }
  if (input.revenue === null || input.revenue === undefined) {
    missingSources.push('revenue')
    reasons.push('missing_revenue_endpoint')
    warnings.push('missing_revenue_endpoint: /revenue returned 404 or unavailable')
  }

  const ueWin = extractWindowMeta(ueRec)
  const revWin = extractWindowMeta(revRec)
  const checkDaysMatch = input.requestedWindow.explicit_days !== false

  let windowAligned = true
  if (checkDaysMatch && ueWin.days !== undefined && ueWin.days !== input.requestedWindow.days) {
    windowAligned = false
    reasons.push(`unit_economics_window_days_mismatch:${ueWin.days}!=${input.requestedWindow.days}`)
    warnings.push(
      `window_mismatch: /unit-economics returned days=${ueWin.days} while requested days=${input.requestedWindow.days}`,
    )
  }
  if (checkDaysMatch && revWin.days !== undefined && revWin.days !== input.requestedWindow.days) {
    windowAligned = false
    reasons.push(`revenue_window_days_mismatch:${revWin.days}!=${input.requestedWindow.days}`)
    warnings.push(
      `window_mismatch: /revenue returned days=${revWin.days} while requested days=${input.requestedWindow.days}`,
    )
  }
  if (
    ueWin.days !== undefined &&
    revWin.days !== undefined &&
    ueWin.days !== revWin.days
  ) {
    windowAligned = false
    reasons.push(`cross_endpoint_window_days_mismatch:${ueWin.days}!=${revWin.days}`)
  }
  if (
    ueWin.window_from &&
    revWin.window_from &&
    !input.revenueWindowSynthesized &&
    ueWin.window_from.slice(0, 10) !== revWin.window_from.slice(0, 10)
  ) {
    windowAligned = false
    reasons.push('window_from_mismatch')
    warnings.push(
      `window_mismatch: /unit-economics window_from (${ueWin.window_from}) differs from /revenue window_from (${revWin.window_from})`,
    )
  }
  if (
    ueWin.window_to &&
    revWin.window_to &&
    !input.revenueWindowSynthesized &&
    ueWin.window_to.slice(0, 10) !== revWin.window_to.slice(0, 10)
  ) {
    windowAligned = false
    reasons.push('window_to_mismatch')
    warnings.push(
      `window_mismatch: /unit-economics window_to (${ueWin.window_to}) differs from /revenue window_to (${revWin.window_to})`,
    )
  }
  if (
    ueRec?.ad_snapshot_window_mismatch === true ||
    revRec?.ad_snapshot_window_mismatch === true ||
    ueRec?.snapshot_window_mismatch === true ||
    revRec?.snapshot_window_mismatch === true
  ) {
    windowAligned = false
    reasons.push('ad_snapshot_window_mismatch')
    warnings.push(
      'ad_snapshot_window_mismatch: ad/revenue snapshot window does not match the requested reporting window',
    )
  }

  const truncated = hasTruncationFlag(ueRec) || hasTruncationFlag(revRec)
  if (truncated) {
    reasons.push('data_truncated')
    warnings.push(
      'data_truncated: upstream aggregation hit row/query limit; reported totals are lower bounds only',
    )
    if (
      (typeof ueRec?.data_state === 'string' && ueRec.data_state.toLowerCase() === 'healthy') ||
      (typeof revRec?.data_state === 'string' && revRec.data_state.toLowerCase() === 'healthy')
    ) {
      warnings.push(
        'upstream_reported_healthy_despite_truncation: overriding misleading healthy state to truncated',
      )
    }
  }

  const missingSnapshots = Array.from(
    new Set([
      ...collectMissingSnapshots(ueRec, 'unit_economics'),
      ...collectMissingSnapshots(revRec, 'revenue'),
    ]),
  )
  if (missingSnapshots.length > 0) {
    reasons.push(`missing_snapshots:${missingSnapshots.join(',')}`)
    warnings.push(`missing_snapshots: ${missingSnapshots.join(', ')}`)
  }

  const delayed = hasDelayedFlag(ueRec) || hasDelayedFlag(revRec)
  if (delayed) {
    reasons.push('data_delayed')
    warnings.push('data_delayed: upstream economics or revenue snapshots are delayed/stale')
  }

  const noSamples = hasNoSamplesFlag(ueRec) || hasNoSamplesFlag(revRec)
  if (noSamples) {
    reasons.push('no_samples')
    warnings.push('no_samples: no observations recorded for the requested window (distinct from verified zero)')
  }

  if (input.revenueWindowSynthesized) {
    reasons.push('revenue_window_synthesized')
    warnings.push(
      'revenue_window_synthesized: revenue window_from/window_to were inferred for display and do not prove upstream date coverage',
    )
  }

  const upstreamIncomplete = hasUpstreamIncompleteFlag(ueRec) || hasUpstreamIncompleteFlag(revRec)
  if (upstreamIncomplete) {
    reasons.push('upstream_incomplete')
    warnings.push('upstream_incomplete: upstream endpoint disclosed incomplete/unreconciled data')
  }

  // Propagate any explicit upstream warnings
  for (const sourceRec of [ueRec, revRec]) {
    if (sourceRec && Array.isArray(sourceRec.warnings)) {
      for (const w of sourceRec.warnings) {
        if (typeof w === 'string' && w.trim() && !warnings.includes(w.trim())) {
          warnings.push(w.trim())
        }
      }
    }
  }

  const complete =
    !truncated &&
    windowAligned &&
    missingSources.length === 0 &&
    missingSnapshots.length === 0 &&
    !delayed &&
    !noSamples &&
    !input.revenueWindowSynthesized &&
    !upstreamIncomplete

  const status: EconomicsCompletenessStatus = truncated
    ? 'truncated'
    : missingSnapshots.length > 0 || missingSources.length > 0
      ? 'missing_snapshot'
      : delayed
        ? 'delayed'
        : noSamples
          ? 'no_samples'
          : !complete
            ? 'incomplete'
            : 'complete'

  const ueLayers = asPlainRecord(ueRec?.layers)
  const revTotals = asPlainRecord(revRec?.totals)
  const netRevVal = toFiniteNumber(
    ueLayers?.net_revenue_usd ?? revTotals?.total_revenue_usd ?? revRec?.total_revenue_usd,
  )
  const verifiedZero =
    complete &&
    !noSamples &&
    (ueRec?.verified_zero === true ||
      revRec?.verified_zero === true ||
      (netRevVal === 0 &&
        (String(ueRec?.data_state ?? '').toLowerCase() === 'healthy' ||
          toFiniteNumber(ueRec?.sample_count) !== undefined)))

  const automatedDecisionsAllowed = complete && !truncated

  const keptRecommendations: unknown[] = []
  const suppressedRecommendations: SuppressedEconomicsRecommendation[] = []

  const filterSourceRecommendations = (
    sourceRec: Record<string, unknown> | null,
    sourceName: 'unit_economics' | 'revenue',
  ): Record<string, unknown> | null => {
    if (!sourceRec) return null
    const next: Record<string, unknown> = { ...sourceRec }
    if (truncated && typeof next.data_state === 'string' && next.data_state.toLowerCase() === 'healthy') {
      next.data_state = 'truncated'
    }

    const filterListKey = (key: 'recommendations' | 'recommended_actions' | 'actions') => {
      if (!Array.isArray(sourceRec[key])) return
      const filtered: unknown[] = []
      for (const item of sourceRec[key] as unknown[]) {
        if (!automatedDecisionsAllowed && isScaleOrKillRecommendation(item)) {
          suppressedRecommendations.push({
            source: sourceName,
            recommendation: item,
            suppressed_reason: 'incomplete_or_truncated_data',
            completeness_status: status,
          })
        } else {
          filtered.push(item)
          keptRecommendations.push(item)
        }
      }
      next[key] = filtered
    }

    filterListKey('recommendations')
    filterListKey('recommended_actions')
    filterListKey('actions')

    for (const singleKey of ['decision', 'recommended_action'] as const) {
      const val = sourceRec[singleKey]
      if (val !== undefined && val !== null) {
        if (!automatedDecisionsAllowed && isScaleOrKillRecommendation(val)) {
          suppressedRecommendations.push({
            source: sourceName,
            recommendation: val,
            suppressed_reason: 'incomplete_or_truncated_data',
            completeness_status: status,
          })
          next[singleKey] = null
        } else if (typeof val === 'string' && val.trim().length > 0) {
          keptRecommendations.push(val)
        }
      }
    }

    return next
  }

  const sanitizedUe = filterSourceRecommendations(ueRec, 'unit_economics')
  const sanitizedRev = filterSourceRecommendations(revRec, 'revenue')

  if (!automatedDecisionsAllowed && suppressedRecommendations.length > 0) {
    warnings.push(
      `automated_recommendations_suppressed: suppressed ${suppressedRecommendations.length} scale-up/kill-site recommendation(s) because economics data is ${status}`,
    )
  }

  const dedupedWarnings = Array.from(new Set(warnings))
  const dedupedReasons = Array.from(new Set(reasons))

  const ueQaExcluded = asPlainRecord(ueRec?.qa_excluded)
  const revQaExcluded = asPlainRecord(revRec?.qa_excluded)
  const mergedQaExcluded =
    ueQaExcluded || revQaExcluded
      ? { ...(revQaExcluded ?? {}), ...(ueQaExcluded ?? {}) }
      : null
  const qaCostUsd = toFiniteNumber(
    mergedQaExcluded?.qa_cost_usd ??
      mergedQaExcluded?.ai_cost_usd ??
      ueRec?.qa_cost_usd ??
      revRec?.qa_cost_usd,
  )
  const qaExcluded =
    mergedQaExcluded || qaCostUsd !== undefined
      ? {
          ...(mergedQaExcluded ?? {}),
          qa_cost_usd: qaCostUsd ?? 0,
        }
      : undefined

  return {
    unit_economics: sanitizedUe ?? input.unitEconomics,
    revenue: sanitizedRev ?? input.revenue,
    window: {
      days:
        !checkDaysMatch && (ueWin.days ?? revWin.days) !== undefined
          ? (ueWin.days ?? revWin.days)!
          : input.requestedWindow.days,
      start_at: input.requestedWindow.start_at ?? ueWin.window_from ?? revWin.window_from ?? null,
      end_at: input.requestedWindow.end_at ?? ueWin.window_to ?? revWin.window_to ?? null,
      timezone: input.requestedWindow.timezone ?? ueWin.timezone ?? revWin.timezone ?? 'UTC',
      unit_economics_window: ueWin,
      revenue_window: revWin,
      aligned: windowAligned,
    },
    truncated,
    data_completeness: {
      complete,
      status,
      truncated,
      window_aligned: windowAligned,
      window_synthesized: input.revenueWindowSynthesized,
      missing_sources: missingSources,
      missing_snapshots: missingSnapshots,
      delayed,
      no_samples: noSamples,
      verified_zero: verifiedZero,
      automated_decisions_allowed: automatedDecisionsAllowed,
      reasons: dedupedReasons,
    },
    warnings: dedupedWarnings,
    automated_decisions_allowed: automatedDecisionsAllowed,
    recommendations: keptRecommendations,
    suppressed_recommendations: suppressedRecommendations,
    ...(qaExcluded ? { qa_excluded: qaExcluded } : {}),
  }
}

export const GROWTH_ECONOMICS_SPEC: CommandSpec = {
  id: 'growth.economics',
  path: ['growth', 'economics'],
  summary: 'Inspect unified 4-layer unit economics + SaaS/ad revenue from Control Plane, or local AI UsageCostRecord ledger (--env local)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment (use local for .aisaas/state/costs.jsonl)' },
      days: { type: 'number', description: 'Lookback window in days (default: 7)' },
      'start-at': { type: 'string', description: 'Optional inclusive ISO-8601 window start date/timestamp' },
      'end-at': { type: 'string', description: 'Optional exclusive ISO-8601 window end date/timestamp' },
      timezone: { type: 'string', description: 'Optional IANA timezone for window boundaries (default: UTC)' },
      dir: { type: 'string', description: 'Local project directory for costs.jsonl' },
      file: { type: 'string', description: 'Explicit local UsageCostRecord JSONL path' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      app_id: { type: ['string', 'null'] },
      env: { type: 'string' },
      days: { type: 'number' },
      window: { type: 'object' },
      truncated: { type: 'boolean' },
      data_completeness: { type: 'object' },
      warnings: { type: 'array' },
      automated_decisions_allowed: { type: 'boolean' },
      recommendations: { type: 'array' },
      suppressed_recommendations: { type: 'array' },
      unit_economics: { type: 'object' },
      revenue: { type: 'object' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'usage.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Auditing MRR, AdSense/Paddle revenue, AI token cost margins, negative-margin subscribers, or local costs.jsonl'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth economics --project chaos --days 7 --env production --json',
    'aisaaskit growth economics --env local --json',
  ],
}

export async function handleGrowthEconomics(ctx: CommandContext): Promise<CommandResult> {
  const rawEnv = getStringFlag(ctx.flags, 'env') ?? ctx.env
  const explicitFile = getStringFlag(ctx.flags, 'file')?.trim()
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')
  const appIdCandidate = (getStringFlag(ctx.flags, 'project') ?? ctx.project ?? ctx.positionals[0] ?? '').trim()

  if (rawEnv === 'local' || Boolean(explicitFile)) {
    const file = resolve(dir, explicitFile ?? '.aisaas/state/costs.jsonl')
    const raw = readJsonl<unknown>(file)
    const valid: UsageCostRecord[] = []
    for (const item of raw) {
      const parsed = UsageCostRecordSchema.safeParse(item)
      if (parsed.success) {
        if (!rawEnv || rawEnv === 'local' || parsed.data.env === rawEnv) {
          valid.push(parsed.data)
        }
      }
    }

    let totalCost = 0
    let totalIn = 0
    let totalOut = 0
    const byModel: Record<
      string,
      { calls: number; cost_usd: number; tokens_in: number; tokens_out: number }
    > = {}
    const byFeature: Record<string, { calls: number; cost_usd: number }> = {}

    for (const rec of valid) {
      totalCost += rec.cost_usd
      totalIn += rec.tokens_in
      totalOut += rec.tokens_out
      const mk = `${rec.provider}/${rec.model}`
      byModel[mk] ??= { calls: 0, cost_usd: 0, tokens_in: 0, tokens_out: 0 }
      byModel[mk].calls++
      byModel[mk].cost_usd = Number((byModel[mk].cost_usd + rec.cost_usd).toFixed(6))
      byModel[mk].tokens_in += rec.tokens_in
      byModel[mk].tokens_out += rec.tokens_out

      byFeature[rec.feature] ??= { calls: 0, cost_usd: 0 }
      byFeature[rec.feature].calls++
      byFeature[rec.feature].cost_usd = Number((byFeature[rec.feature].cost_usd + rec.cost_usd).toFixed(6))
    }

    const requestedEnv = getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'local'
    return okResult(GROWTH_ECONOMICS_SPEC.id, {
      source: 'local_state',
      app_id: appIdCandidate || null,
      env: requestedEnv,
      file,
      total_calls: valid.length,
      total_cost_usd: Number(totalCost.toFixed(6)),
      total_tokens_in: totalIn,
      total_tokens_out: totalOut,
      by_model: byModel,
      by_feature: byFeature,
    })
  }

  const appId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')
  const hasExplicitDays = ctx.flags.days !== undefined
  const parsedDays = hasExplicitDays ? parseEconomicsDaysFlag(ctx.flags.days, 7) : undefined
  const startAt = getStringFlag(ctx.flags, 'start-at') ?? getStringFlag(ctx.flags, 'start_at')
  const endAt = getStringFlag(ctx.flags, 'end-at') ?? getStringFlag(ctx.flags, 'end_at')
  const timezone = getStringFlag(ctx.flags, 'timezone') ?? getStringFlag(ctx.flags, 'tz')
  const { params: qs, window: requestedWindow } = buildEconomicsQueryParams({
    days: parsedDays,
    startAt,
    endAt,
    timezone,
  })
  const conn = resolveDashboardConnection(ctx, env)!

  try {
    const querySuffix = qs.toString() ? `?${qs.toString()}` : ''
    const [unitEconomics, revenue] = await Promise.all([
      requestDashboard(conn, 'GET', projectApiPath(appId, env, `/unit-economics${querySuffix}`)),
      requestDashboard(conn, 'GET', projectApiPath(appId, env, `/revenue${querySuffix}`)).catch(
        (e) => (e instanceof DashboardHttpError && e.status === 404 ? null : Promise.reject(e)),
      ),
    ])
    const normalizedRevResult = normalizeRevenueWindowWithMeta(revenue, requestedWindow.days, new Date(), {
      startAt: requestedWindow.start_at,
      endAt: requestedWindow.end_at,
      timezone: requestedWindow.timezone,
    })
    const evaluated = evaluateEconomicsCompletenessAndGuardrails({
      requestedWindow,
      unitEconomics,
      revenue: normalizedRevResult.revenue,
      revenueWindowSynthesized: normalizedRevResult.windowSynthesized,
    })
    return okResult(GROWTH_ECONOMICS_SPEC.id, {
      source: 'remote_dashboard',
      app_id: appId,
      env,
      days: evaluated.window.days,
      window: evaluated.window,
      truncated: evaluated.truncated,
      data_completeness: evaluated.data_completeness,
      warnings: evaluated.warnings,
      automated_decisions_allowed: evaluated.automated_decisions_allowed,
      recommendations: evaluated.recommendations,
      suppressed_recommendations: evaluated.suppressed_recommendations,
      ...(evaluated.qa_excluded ? { qa_excluded: evaluated.qa_excluded } : {}),
      unit_economics: evaluated.unit_economics,
      revenue: evaluated.revenue,
    })
  } catch (err) {
    wrapDashboardError(err)
  }
}
