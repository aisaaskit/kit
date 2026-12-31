/**
 * M4 PLG Dual-Flywheel Metrics & Retention Stop-Loss Evaluator.
 *
 * Pure, deterministic, backward-compatible evaluators with zero circular dependencies:
 * - D7-D13 matured return rate (non-QA/internal/bot)
 * - Peer share conversion & viral K-factor
 * - Two-round 14d retention stop-loss valve (<10% D7-D13 + $0 revenue)
 */

import {
  NON_RETURN_EMAIL_EVENTS,
  OWN_INPUT_PREVIEW_EVENTS,
  SAMPLE_VIEW_EVENTS,
} from '@aisaaskit/core'

const DAY_MS = 86_400_000

const SAMPLE_VIEW_EVENT_SET = new Set(SAMPLE_VIEW_EVENTS.map((e) => e.trim().toLowerCase()))
const OWN_INPUT_PREVIEW_EVENT_SET = new Set(
  OWN_INPUT_PREVIEW_EVENTS.map((e) => e.trim().toLowerCase()),
)
const NON_RETURN_EMAIL_EVENT_SET = new Set(
  NON_RETURN_EMAIL_EVENTS.map((e) => e.trim().toLowerCase()),
)

export const DEFAULT_FIRST_VALUE_EVENTS = [
  'own_input_preview_done',
  'tool_generated',
  'first_value',
  'first_value_completed',
  'peer_first_value',
  'deliverable_created',
] as const

export const DEFAULT_VALUE_EVENTS = [
  ...DEFAULT_FIRST_VALUE_EVENTS,
  'export_copied',
  'csv_exported',
  'share_created',
  'repeat_usage',
  'second_usage_completed',
] as const

const COMPLETED_EXPERIMENT_STATUSES = new Set([
  'completed',
  'stopped',
  'evaluated',
  'closed',
])

export interface FlywheelEventRecord {
  visitor_id?: string
  actor_key?: string
  event_name: string
  occurred_at: string
  is_qa?: boolean
  is_internal?: boolean
  traffic?: string
  is_peer?: boolean
  metadata?: Record<string, unknown>
  props?: Record<string, unknown>
}

export interface ComputeD7D13Options {
  asOf?: string
  firstValueEvents?: readonly string[]
  valueEvents?: readonly string[]
}

export interface D7D13ReturnRateSummary {
  rate: number | null
  rate_pct: number | null
  matured_activated_visitors: number
  returned_visitors: number
  immature_activated_visitors: number
  observation_window_days: 14
  status: 'measured' | 'immature_window' | 'unmeasured'
}

export interface PeerShareConversionSummary {
  share_created: number
  peer_share_opened: number
  peer_first_value: number
  total_first_value: number
  peer_share_of_activations: number | null
  peer_share_of_activations_pct: number | null
  peer_open_to_activation_rate: number | null
  viral_k_per_share: number | null
  viral_k_factor: number | null
  status: 'measured' | 'unmeasured'
}

export interface SampleVsOwnInputSplitSummary {
  sample_viewed_visitors: number
  own_input_preview_visitors: number
  sample_to_own_input_rate: number | null
  sample_to_own_input_rate_pct: number | null
  status: 'measured' | 'unmeasured'
}

export interface RetentionStopLossRecommendation {
  triggered: boolean
  code: 'low_d7_d13_retention_zero_revenue' | null
  severity: 'P1' | null
  completed_14d_experiments: number
  d7_d13_return_rate: number | null
  revenue_usd: number | null
  recommendation: 'add_weekly_patrol_or_freeze' | null
  suggested_actions: string[]
  freeze_command: string | null
}

export interface RetentionStopLossAlert {
  code: 'low_d7_d13_retention_zero_revenue'
  severity: 'P1'
  source: 'flywheel'
  project_id?: string
  title: string
  message: string
  metrics: {
    completed_14d_experiments: number
    d7_d13_return_rate: number
    d7_d13_return_rate_pct: number
    revenue_usd: 0
  }
  recommendation: 'add_weekly_patrol_or_freeze'
  suggested_actions: readonly string[]
  freeze_command: string
}

export interface AttachFlywheelOptions {
  projectId?: string
  asOf?: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function toNum(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function round2(n: number): number {
  const r = Math.round(n * 100) / 100
  return Object.is(r, -0) ? 0 : r
}

function round4(n: number): number {
  const r = Math.round(n * 10000) / 10000
  return Object.is(r, -0) ? 0 : r
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n))
}

function normalizeRatio(raw: number): number {
  if (raw > 1 && raw <= 100) return round4(clamp01(raw / 100))
  return round4(clamp01(raw))
}

function isExcludedTraffic(ev: FlywheelEventRecord): boolean {
  if (ev.is_qa === true || ev.is_internal === true) return true
  const traffic = typeof ev.traffic === 'string' ? ev.traffic.trim().toLowerCase() : ''
  return traffic === 'internal' || traffic === 'bot' || traffic === 'qa'
}

function resolveActorKey(ev: FlywheelEventRecord): string | null {
  const id = asNonEmptyString(ev.visitor_id) ?? asNonEmptyString(ev.actor_key)
  return id ?? null
}

function isPeerOpenEvent(ev: FlywheelEventRecord): boolean {
  if (ev.is_peer === true) return true
  const meta = asRecord(ev.metadata)
  if (meta?.is_peer === true) return true
  const props = asRecord(ev.props)
  if (props?.is_peer === true) return true
  return false
}

function unmeasuredD7D13(): D7D13ReturnRateSummary {
  return {
    rate: null,
    rate_pct: null,
    matured_activated_visitors: 0,
    returned_visitors: 0,
    immature_activated_visitors: 0,
    observation_window_days: 14,
    status: 'unmeasured',
  }
}

export function computeD7D13ReturnRateFromEvents(
  events: readonly FlywheelEventRecord[],
  opts?: ComputeD7D13Options,
): D7D13ReturnRateSummary {
  const firstValueList = opts?.firstValueEvents ?? DEFAULT_FIRST_VALUE_EVENTS
  const valueList =
    opts?.valueEvents ?? [
      ...firstValueList,
      'export_copied',
      'csv_exported',
      'share_created',
      'repeat_usage',
      'second_usage_completed',
    ]

  const firstValueSet = new Set(
    firstValueList
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.length > 0 && !NON_RETURN_EMAIL_EVENT_SET.has(e)),
  )
  const valueSet = new Set(
    valueList
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.length > 0 && !NON_RETURN_EMAIL_EVENT_SET.has(e)),
  )

  const parsedAsOf = opts?.asOf ? Date.parse(opts.asOf) : Number.NaN
  const asOfMs = Number.isFinite(parsedAsOf) ? parsedAsOf : Date.now()

  const earliestFirstValue = new Map<string, number>()
  const actorValueTimes = new Map<string, number[]>()

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    if (isExcludedTraffic(ev)) continue
    const actor = resolveActorKey(ev)
    if (!actor) continue
    const ts = Date.parse(ev.occurred_at)
    if (!Number.isFinite(ts)) continue
    const name = typeof ev.event_name === 'string' ? ev.event_name.trim().toLowerCase() : ''
    if (!name || NON_RETURN_EMAIL_EVENT_SET.has(name)) continue

    if (firstValueSet.has(name)) {
      const prev = earliestFirstValue.get(actor)
      if (prev === undefined || ts < prev) earliestFirstValue.set(actor, ts)
    }
    if (valueSet.has(name)) {
      let list = actorValueTimes.get(actor)
      if (!list) {
        list = []
        actorValueTimes.set(actor, list)
      }
      list.push(ts)
    }
  }

  const maturityCutoffMs = asOfMs - 14 * DAY_MS
  let matured = 0
  let returned = 0
  let immature = 0

  for (const [actor, t0] of earliestFirstValue.entries()) {
    if (t0 <= maturityCutoffMs) {
      matured += 1
      const winStart = t0 + 7 * DAY_MS
      const winEnd = t0 + 14 * DAY_MS
      const times = actorValueTimes.get(actor) ?? []
      if (times.some((t) => t >= winStart && t < winEnd)) {
        returned += 1
      }
    } else {
      immature += 1
    }
  }

  const rate = matured > 0 ? round4(returned / matured) : null
  const ratePct = matured > 0 ? round2((returned / matured) * 100) : null
  const status: D7D13ReturnRateSummary['status'] =
    matured > 0 ? 'measured' : immature > 0 ? 'immature_window' : 'unmeasured'

  return {
    rate,
    rate_pct: ratePct,
    matured_activated_visitors: matured,
    returned_visitors: returned,
    immature_activated_visitors: immature,
    observation_window_days: 14,
    status,
  }
}

function normalizeStructuredD7D13(
  rawField: unknown,
  container: Record<string, unknown>,
  root: Record<string, unknown>,
): D7D13ReturnRateSummary | null {
  if (typeof rawField === 'number' && Number.isFinite(rawField) && rawField >= 0) {
    const rate = normalizeRatio(rawField)
    const matured = Math.max(
      0,
      Math.trunc(
        toNum(container.matured_activated_visitors ?? root.matured_activated_visitors) ?? 0,
      ),
    )
    const returned = Math.max(
      0,
      Math.trunc(
        toNum(
          container.d7_d13_returned_visitors ??
            container.returned_visitors ??
            root.d7_d13_returned_visitors ??
            root.returned_visitors,
        ) ?? 0,
      ),
    )
    const immature = Math.max(
      0,
      Math.trunc(
        toNum(container.immature_activated_visitors ?? root.immature_activated_visitors) ?? 0,
      ),
    )
    return {
      rate,
      rate_pct: round2(rate * 100),
      matured_activated_visitors: matured,
      returned_visitors: returned,
      immature_activated_visitors: immature,
      observation_window_days: 14,
      status: 'measured',
    }
  }

  const obj = asRecord(rawField)
  if (!obj) return null

  const matured = Math.max(
    0,
    Math.trunc(
      toNum(
        obj.matured_activated_visitors ??
          container.matured_activated_visitors ??
          root.matured_activated_visitors,
      ) ?? 0,
    ),
  )
  const returned = Math.max(
    0,
    Math.trunc(
      toNum(
        obj.returned_visitors ??
          obj.d7_d13_returned_visitors ??
          container.d7_d13_returned_visitors ??
          container.returned_visitors ??
          root.d7_d13_returned_visitors ??
          root.returned_visitors,
      ) ?? 0,
    ),
  )
  const immature = Math.max(
    0,
    Math.trunc(
      toNum(
        obj.immature_activated_visitors ??
          container.immature_activated_visitors ??
          root.immature_activated_visitors,
      ) ?? 0,
    ),
  )

  const explicitRate = toNum(obj.rate)
  const explicitRatePct = toNum(obj.rate_pct)
  let rate: number | null = null
  if (explicitRate !== undefined && explicitRate >= 0) {
    rate = normalizeRatio(explicitRate)
  } else if (explicitRatePct !== undefined && explicitRatePct >= 0) {
    rate = round4(clamp01(explicitRatePct / 100))
  } else if (matured > 0) {
    rate = round4(clamp01(returned / matured))
  }

  const ratePct = rate !== null ? round2(rate * 100) : null
  const rawStatus = obj.status
  const status: D7D13ReturnRateSummary['status'] =
    rate !== null
      ? 'measured'
      : rawStatus === 'immature_window' || immature > 0
        ? 'immature_window'
        : 'unmeasured'

  return {
    rate,
    rate_pct: ratePct,
    matured_activated_visitors: matured,
    returned_visitors: returned,
    immature_activated_visitors: immature,
    observation_window_days: 14,
    status,
  }
}

function extractCountsOnlyD7D13(
  container: Record<string, unknown>,
): D7D13ReturnRateSummary | null {
  const maturedRaw = toNum(container.matured_activated_visitors)
  const returnedRaw = toNum(container.d7_d13_returned_visitors ?? container.returned_visitors)
  const immatureRaw = toNum(container.immature_activated_visitors)
  if (maturedRaw === undefined) return null
  if (returnedRaw === undefined && immatureRaw === undefined) return null

  const matured = Math.max(0, Math.trunc(maturedRaw))
  const returned = Math.max(0, Math.trunc(returnedRaw ?? 0))
  const immature = Math.max(0, Math.trunc(immatureRaw ?? 0))
  const rate = matured > 0 ? round4(clamp01(returned / matured)) : null
  const ratePct = rate !== null ? round2(rate * 100) : null
  const status: D7D13ReturnRateSummary['status'] =
    matured > 0 ? 'measured' : immature > 0 ? 'immature_window' : 'unmeasured'
  return {
    rate,
    rate_pct: ratePct,
    matured_activated_visitors: matured,
    returned_visitors: returned,
    immature_activated_visitors: immature,
    observation_window_days: 14,
    status,
  }
}

export function extractD7D13ReturnRate(
  payload: Record<string, unknown>,
  opts?: ComputeD7D13Options,
): D7D13ReturnRateSummary {
  const retention = asRecord(payload.retention)
  const cohort = asRecord(payload.cohort)

  if (payload.d7_d13_return_rate !== undefined && payload.d7_d13_return_rate !== null) {
    const parsed = normalizeStructuredD7D13(payload.d7_d13_return_rate, payload, payload)
    if (parsed) return parsed
  }
  if (retention && retention.d7_d13_return_rate !== undefined && retention.d7_d13_return_rate !== null) {
    const parsed = normalizeStructuredD7D13(retention.d7_d13_return_rate, retention, payload)
    if (parsed) return parsed
  }
  if (cohort && cohort.d7_d13_return_rate !== undefined && cohort.d7_d13_return_rate !== null) {
    const parsed = normalizeStructuredD7D13(cohort.d7_d13_return_rate, cohort, payload)
    if (parsed) return parsed
  }

  for (const container of [payload, retention, cohort]) {
    if (!container) continue
    const fromCounts = extractCountsOnlyD7D13(container)
    if (fromCounts) return fromCounts
  }

  const rawEvents = Array.isArray(payload.events)
    ? payload.events
    : Array.isArray(payload.value_events)
      ? payload.value_events
      : Array.isArray(retention?.events)
        ? retention.events
        : Array.isArray(cohort?.events)
          ? cohort.events
          : null

  if (rawEvents) {
    const fallbackAsOf =
      opts?.asOf ??
      asNonEmptyString(payload.as_of) ??
      asNonEmptyString(payload.window_to) ??
      asNonEmptyString(payload.generated_at)
    return computeD7D13ReturnRateFromEvents(rawEvents as FlywheelEventRecord[], {
      ...opts,
      ...(fallbackAsOf ? { asOf: fallbackAsOf } : {}),
    })
  }

  return unmeasuredD7D13()
}

function buildPeerShareSummary(input: {
  shareCreated: number
  peerShareOpened: number
  peerFirstValue: number
  totalFirstValue: number
  measured: boolean
}): PeerShareConversionSummary {
  const shareCreated = Math.max(0, Math.trunc(input.shareCreated))
  const peerShareOpened = Math.max(0, Math.trunc(input.peerShareOpened))
  const peerFirstValue = Math.max(0, Math.trunc(input.peerFirstValue))
  const totalFirstValue = Math.max(0, Math.trunc(input.totalFirstValue))

  if (!input.measured) {
    return {
      share_created: shareCreated,
      peer_share_opened: peerShareOpened,
      peer_first_value: peerFirstValue,
      total_first_value: totalFirstValue,
      peer_share_of_activations: null,
      peer_share_of_activations_pct: null,
      peer_open_to_activation_rate: null,
      viral_k_per_share: null,
      viral_k_factor: null,
      status: 'unmeasured',
    }
  }

  const peerShareOfActivations =
    totalFirstValue > 0 ? round4(peerFirstValue / totalFirstValue) : null
  const peerShareOfActivationsPct =
    peerShareOfActivations !== null ? round2(peerShareOfActivations * 100) : null
  const peerOpenToActivationRate =
    peerShareOpened > 0 ? round4(peerFirstValue / peerShareOpened) : null
  const viralKPerShare = shareCreated > 0 ? round4(peerFirstValue / shareCreated) : null
  const viralKFactor = totalFirstValue > 0 ? round4(peerFirstValue / totalFirstValue) : null

  return {
    share_created: shareCreated,
    peer_share_opened: peerShareOpened,
    peer_first_value: peerFirstValue,
    total_first_value: totalFirstValue,
    peer_share_of_activations: peerShareOfActivations,
    peer_share_of_activations_pct: peerShareOfActivationsPct,
    peer_open_to_activation_rate: peerOpenToActivationRate,
    viral_k_per_share: viralKPerShare,
    viral_k_factor: viralKFactor,
    status: 'measured',
  }
}

function extractFirstValueCountFromSteps(steps: readonly unknown[]): number {
  const firstValueNames = new Set(DEFAULT_FIRST_VALUE_EVENTS.map((e) => e.toLowerCase()))
  let best = 0
  for (const item of steps) {
    const rec = asRecord(item)
    if (!rec) continue
    const name = String(rec.step ?? rec.name ?? rec.event ?? rec.event_name ?? '')
      .trim()
      .toLowerCase()
    if (!firstValueNames.has(name) || name === 'peer_first_value') continue
    const cnt = toNum(rec.count ?? rec.visitors ?? rec.users ?? rec.total) ?? 0
    if (cnt > best) best = cnt
  }
  return best
}

export function extractPeerShareConversion(
  payload: Record<string, unknown>,
): PeerShareConversionSummary {
  const funnelObj = asRecord(payload.funnel)
  const steps = Array.isArray(payload.steps)
    ? payload.steps
    : Array.isArray(funnelObj?.steps)
      ? funnelObj.steps
      : null

  const structured =
    asRecord(payload.peer_share_conversion) ??
    asRecord(payload.share_funnel) ??
    asRecord(payload.viral)

  if (structured) {
    const shareCreated = toNum(structured.share_created) ?? 0
    const peerShareOpened = toNum(structured.peer_share_opened ?? structured.share_opened) ?? 0
    const peerFirstValue = toNum(structured.peer_first_value) ?? 0
    const totalFirstValue =
      toNum(
        structured.total_first_value ??
          structured.first_value ??
          structured.tool_generated ??
          payload.total_first_value,
      ) ?? (steps ? extractFirstValueCountFromSteps(steps) : 0)
    const hasData =
      shareCreated > 0 || peerShareOpened > 0 || peerFirstValue > 0 || totalFirstValue > 0
    const measured = structured.status === 'unmeasured' ? false : hasData
    return buildPeerShareSummary({
      shareCreated,
      peerShareOpened,
      peerFirstValue,
      totalFirstValue,
      measured,
    })
  }

  const rawEvents = Array.isArray(payload.events)
    ? payload.events
    : Array.isArray(payload.value_events)
      ? payload.value_events
      : null

  if (rawEvents) {
    const firstValueSet = new Set(DEFAULT_FIRST_VALUE_EVENTS.map((e) => e.toLowerCase()))
    let shareCreated = 0
    let peerShareOpened = 0
    let hasShareSignal = false
    const peerFirstActors = new Set<string>()
    let peerFirstAnon = 0
    const totalFirstActors = new Set<string>()
    let totalFirstAnon = 0

    for (const item of rawEvents) {
      const rec = asRecord(item)
      if (!rec) continue
      const ev = rec as unknown as FlywheelEventRecord
      if (isExcludedTraffic(ev)) continue
      const name = typeof ev.event_name === 'string' ? ev.event_name.trim().toLowerCase() : ''
      if (!name) continue
      const actor = resolveActorKey(ev)

      if (name === 'share_created') {
        shareCreated += 1
        hasShareSignal = true
      } else if (name === 'peer_share_opened') {
        peerShareOpened += 1
        hasShareSignal = true
      } else if (name === 'share_opened') {
        hasShareSignal = true
        if (isPeerOpenEvent(ev)) {
          peerShareOpened += 1
        }
      }

      if (name === 'peer_first_value') {
        hasShareSignal = true
        if (actor) peerFirstActors.add(actor)
        else peerFirstAnon += 1
      }
      if (firstValueSet.has(name)) {
        if (actor) totalFirstActors.add(actor)
        else totalFirstAnon += 1
      }
    }

    const peerFirstValue = peerFirstActors.size + peerFirstAnon
    const totalFirstValue = totalFirstActors.size + totalFirstAnon
    const measured =
      hasShareSignal &&
      (shareCreated > 0 || peerShareOpened > 0 || peerFirstValue > 0 || totalFirstValue > 0)

    return buildPeerShareSummary({
      shareCreated,
      peerShareOpened,
      peerFirstValue,
      totalFirstValue,
      measured,
    })
  }

  if (steps) {
    const firstValueSet = new Set(DEFAULT_FIRST_VALUE_EVENTS.map((e) => e.toLowerCase()))
    let shareCreated = 0
    let peerShareOpened = 0
    let peerFirstValue = 0
    let totalFirstValue = 0
    let hasShareStep = false

    for (const item of steps) {
      const rec = asRecord(item)
      if (!rec) continue
      const name = String(rec.step ?? rec.name ?? rec.event ?? rec.event_name ?? '')
        .trim()
        .toLowerCase()
      const cnt = Math.max(0, toNum(rec.count ?? rec.visitors ?? rec.users ?? rec.total) ?? 0)
      if (name === 'share_created') {
        shareCreated += cnt
        hasShareStep = true
      } else if (name === 'peer_share_opened') {
        peerShareOpened += cnt
        hasShareStep = true
      } else if (name === 'share_opened') {
        hasShareStep = true
        const explicitPeerCnt = toNum(rec.peer_count)
        if (explicitPeerCnt !== undefined) {
          peerShareOpened += Math.max(0, explicitPeerCnt)
        } else if (rec.is_peer === true) {
          peerShareOpened += cnt
        }
      } else if (name === 'peer_first_value') {
        peerFirstValue += cnt
        hasShareStep = true
      } else if (firstValueSet.has(name)) {
        if (cnt > totalFirstValue) totalFirstValue = cnt
      }
    }

    if (totalFirstValue === 0 && peerFirstValue > 0) {
      totalFirstValue = peerFirstValue
    }

    const measured =
      hasShareStep &&
      (shareCreated > 0 || peerShareOpened > 0 || peerFirstValue > 0 || totalFirstValue > 0)

    return buildPeerShareSummary({
      shareCreated,
      peerShareOpened,
      peerFirstValue,
      totalFirstValue,
      measured,
    })
  }

  return buildPeerShareSummary({
    shareCreated: 0,
    peerShareOpened: 0,
    peerFirstValue: 0,
    totalFirstValue: 0,
    measured: false,
  })
}

function countCompleted14dExperiments(payload: Record<string, unknown>): number {
  const expSummary = asRecord(payload.experiments_summary)
  const growthExp = asRecord(payload.growth_experiments)

  let explicitMax = 0
  for (const container of [payload, expSummary, growthExp]) {
    if (!container) continue
    for (const key of ['completed_14d_experiments', 'consecutive_14d_experiments'] as const) {
      const n = toNum(container[key])
      if (n !== undefined && n > explicitMax) explicitMax = Math.trunc(n)
    }
  }

  const expArray = Array.isArray(payload.experiments)
    ? payload.experiments
    : Array.isArray(growthExp?.experiments)
      ? growthExp.experiments
      : Array.isArray(expSummary?.experiments)
        ? expSummary.experiments
        : null

  let arrayCount = 0
  if (expArray) {
    for (const item of expArray) {
      const rec = asRecord(item)
      if (!rec) continue
      const windowDays = toNum(rec.window_days ?? rec.windowDays) ?? 0
      const status = String(rec.status ?? '').trim().toLowerCase()
      if (windowDays >= 14 && COMPLETED_EXPERIMENT_STATUSES.has(status)) {
        arrayCount += 1
      }
    }
  }

  return Math.max(explicitMax, arrayCount)
}

function resolveRevenueZeroState(
  payload: Record<string, unknown>,
): { isZeroRevenue: boolean; revenueUsd: number | null } {
  const revObj = asRecord(payload.revenue)
  const econObj = asRecord(payload.economics)
  const unitEconObj = asRecord(payload.unit_economics)
  const containers = [
    payload,
    revObj,
    asRecord(revObj?.totals),
    econObj,
    asRecord(econObj?.layers),
    unitEconObj,
    asRecord(unitEconObj?.layers),
    asRecord(payload.totals),
    asRecord(payload.summary),
  ].filter((c): c is Record<string, unknown> => c !== null)

  let foundDollar: number | undefined
  let foundPaidCount: number | undefined

  for (const c of containers) {
    for (const key of [
      'revenue_usd',
      'settled_revenue_usd',
      'total_revenue_usd',
      'net_revenue_usd',
      'gross_revenue_usd',
      'mrr_usd',
    ] as const) {
      const v = toNum(c[key])
      if (v !== undefined) {
        if (v > 0) return { isZeroRevenue: false, revenueUsd: round2(v) }
        if (foundDollar === undefined) foundDollar = v
      }
    }
    for (const key of ['paid_conversions', 'settled_orders', 'paid_users'] as const) {
      const v = toNum(c[key])
      if (v !== undefined) {
        if (v > 0) return { isZeroRevenue: false, revenueUsd: foundDollar !== undefined ? round2(foundDollar) : null }
        if (foundPaidCount === undefined) foundPaidCount = v
      }
    }
  }

  if (foundDollar !== undefined && foundDollar === 0) {
    return { isZeroRevenue: true, revenueUsd: 0 }
  }
  if (foundPaidCount !== undefined && foundPaidCount === 0) {
    return { isZeroRevenue: true, revenueUsd: 0 }
  }
  return { isZeroRevenue: false, revenueUsd: null }
}

export function evaluateRetentionStopLoss(
  payload: Record<string, unknown>,
  d7d13: D7D13ReturnRateSummary,
  opts?: { projectId?: string },
): RetentionStopLossRecommendation {
  const completed14d = countCompleted14dExperiments(payload)
  const { isZeroRevenue, revenueUsd } = resolveRevenueZeroState(payload)
  const lowRetention =
    d7d13.status === 'measured' && d7d13.rate !== null && d7d13.rate < 0.1

  const triggered = completed14d >= 2 && lowRetention && isZeroRevenue
  if (!triggered) {
    return {
      triggered: false,
      code: null,
      severity: null,
      completed_14d_experiments: completed14d,
      d7_d13_return_rate: d7d13.rate,
      revenue_usd: revenueUsd,
      recommendation: null,
      suggested_actions: [],
      freeze_command: null,
    }
  }

  const projectId =
    asNonEmptyString(opts?.projectId) ??
    asNonEmptyString(payload.project_id) ??
    asNonEmptyString(payload.app_id)
  const freezeCommand = projectId
    ? `aisaaskit project freeze --project ${projectId} --env production --json`
    : 'aisaaskit project freeze --env production --json'

  return {
    triggered: true,
    code: 'low_d7_d13_retention_zero_revenue',
    severity: 'P1',
    completed_14d_experiments: completed14d,
    d7_d13_return_rate: d7d13.rate,
    revenue_usd: 0,
    recommendation: 'add_weekly_patrol_or_freeze',
    suggested_actions: [
      'Add Weekly Patrol Digest / recurring monitoring hook',
      'Or run project freeze to stop zero-retention bleed',
    ],
    freeze_command: freezeCommand,
  }
}

export function buildRetentionStopLossAlert(
  stopLoss: RetentionStopLossRecommendation,
  projectId?: string,
): RetentionStopLossAlert | null {
  if (!stopLoss.triggered || stopLoss.d7_d13_return_rate === null || !stopLoss.freeze_command) {
    return null
  }
  const ratePct = round2(stopLoss.d7_d13_return_rate * 100)
  return {
    code: 'low_d7_d13_retention_zero_revenue',
    severity: 'P1',
    source: 'flywheel',
    ...(projectId ? { project_id: projectId } : {}),
    title: 'Low D7-D13 retention (<10%) with $0 revenue across >=2 14-day experiments',
    message: `Matured D7-D13 return rate is ${ratePct}% (<10%) with $0 revenue after ${stopLoss.completed_14d_experiments} completed 14-day experiments. Add a Weekly Patrol Digest / recurring monitoring hook or freeze the project.`,
    metrics: {
      completed_14d_experiments: stopLoss.completed_14d_experiments,
      d7_d13_return_rate: stopLoss.d7_d13_return_rate,
      d7_d13_return_rate_pct: ratePct,
      revenue_usd: 0,
    },
    recommendation: 'add_weekly_patrol_or_freeze',
    suggested_actions: stopLoss.suggested_actions,
    freeze_command: stopLoss.freeze_command,
  }
}

function appendUniqueAlert(existing: unknown, alert: RetentionStopLossAlert): unknown[] {
  const list = Array.isArray(existing) ? [...existing] : []
  const exists = list.some((item) => {
    const rec = asRecord(item)
    return (
      rec?.code === alert.code &&
      (rec?.project_id ?? undefined) === (alert.project_id ?? undefined)
    )
  })
  if (!exists) list.push(alert)
  return list
}

function isSampleModeEvent(ev: FlywheelEventRecord): boolean {
  const props = asRecord(ev.props)
  const meta = asRecord(ev.metadata)
  if (props?.is_sample === true || meta?.is_sample === true) return true
  const mode = String(props?.input_mode ?? meta?.input_mode ?? '')
    .trim()
    .toLowerCase()
  return mode === 'sample'
}

function buildSampleVsOwnInputSummary(input: {
  sampleViewedVisitors: number
  ownInputPreviewVisitors: number
  measured: boolean
}): SampleVsOwnInputSplitSummary {
  const sampleViewed = Math.max(0, Math.trunc(input.sampleViewedVisitors))
  const ownInput = Math.max(0, Math.trunc(input.ownInputPreviewVisitors))
  if (!input.measured) {
    return {
      sample_viewed_visitors: sampleViewed,
      own_input_preview_visitors: ownInput,
      sample_to_own_input_rate: null,
      sample_to_own_input_rate_pct: null,
      status: 'unmeasured',
    }
  }
  const rate = sampleViewed > 0 ? round4(ownInput / sampleViewed) : null
  const ratePct = rate !== null ? round2(rate * 100) : null
  return {
    sample_viewed_visitors: sampleViewed,
    own_input_preview_visitors: ownInput,
    sample_to_own_input_rate: rate,
    sample_to_own_input_rate_pct: ratePct,
    status: 'measured',
  }
}

/**
 * Dual-flywheel 2a vs 2b funnel split:
 * - 2a (`sample_viewed`): events with `props.is_sample === true`, `props.input_mode === 'sample'`,
 *   or event_name in `SAMPLE_VIEW_EVENTS`
 * - 2b (`own_input_preview_done`): real non-sample events in `OWN_INPUT_PREVIEW_EVENTS`
 */
export function computeSampleVsOwnInputSplitFromEvents(
  events: readonly FlywheelEventRecord[],
): SampleVsOwnInputSplitSummary {
  const sampleActors = new Set<string>()
  let sampleAnon = 0
  const ownInputActors = new Set<string>()
  let ownInputAnon = 0

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    if (isExcludedTraffic(ev)) continue
    const name = typeof ev.event_name === 'string' ? ev.event_name.trim().toLowerCase() : ''
    if (!name || NON_RETURN_EMAIL_EVENT_SET.has(name)) continue
    const actor = resolveActorKey(ev)
    const sampleFlag = isSampleModeEvent(ev)

    if (sampleFlag || SAMPLE_VIEW_EVENT_SET.has(name)) {
      if (actor) sampleActors.add(actor)
      else sampleAnon += 1
      continue
    }

    if (OWN_INPUT_PREVIEW_EVENT_SET.has(name)) {
      if (actor) ownInputActors.add(actor)
      else ownInputAnon += 1
    }
  }

  const sampleViewedVisitors = sampleActors.size + sampleAnon
  const ownInputPreviewVisitors = ownInputActors.size + ownInputAnon
  const measured = sampleViewedVisitors > 0 || ownInputPreviewVisitors > 0

  return buildSampleVsOwnInputSummary({
    sampleViewedVisitors,
    ownInputPreviewVisitors,
    measured,
  })
}

export function extractSampleVsOwnInputSplit(
  payload: Record<string, unknown>,
): SampleVsOwnInputSplitSummary {
  const funnelObj = asRecord(payload.funnel)
  const structured =
    asRecord(payload.trial_split) ??
    asRecord(payload.funnel_split) ??
    asRecord(funnelObj?.trial_split)

  if (structured) {
    const sampleViewed =
      toNum(structured.sample_viewed_visitors ?? structured.sample_viewed) ?? 0
    const ownInput =
      toNum(structured.own_input_preview_visitors ?? structured.own_input_preview_done) ?? 0
    const hasData = sampleViewed > 0 || ownInput > 0
    const measured = structured.status === 'unmeasured' ? false : hasData
    const explicitRate = toNum(structured.sample_to_own_input_rate)
    if (measured && explicitRate !== undefined && explicitRate >= 0) {
      const rate = round4(explicitRate)
      return {
        sample_viewed_visitors: Math.max(0, Math.trunc(sampleViewed)),
        own_input_preview_visitors: Math.max(0, Math.trunc(ownInput)),
        sample_to_own_input_rate: rate,
        sample_to_own_input_rate_pct: round2(rate * 100),
        status: 'measured',
      }
    }
    return buildSampleVsOwnInputSummary({
      sampleViewedVisitors: sampleViewed,
      ownInputPreviewVisitors: ownInput,
      measured,
    })
  }

  const rawEvents = Array.isArray(payload.events)
    ? payload.events
    : Array.isArray(payload.value_events)
      ? payload.value_events
      : null
  if (rawEvents) {
    return computeSampleVsOwnInputSplitFromEvents(rawEvents as FlywheelEventRecord[])
  }

  const steps = Array.isArray(payload.steps)
    ? payload.steps
    : Array.isArray(funnelObj?.steps)
      ? funnelObj.steps
      : null
  if (steps) {
    let sampleViewed = 0
    let ownInput = 0
    let hasSampleStep = false
    let hasOwnInputStep = false

    for (const item of steps) {
      const rec = asRecord(item)
      if (!rec) continue
      const name = String(rec.step ?? rec.name ?? rec.event ?? rec.event_name ?? '')
        .trim()
        .toLowerCase()
      const cnt = Math.max(0, toNum(rec.count ?? rec.visitors ?? rec.users ?? rec.total) ?? 0)
      const isSampleStep =
        rec.is_sample === true ||
        String(rec.input_mode ?? '').trim().toLowerCase() === 'sample' ||
        SAMPLE_VIEW_EVENT_SET.has(name)
      if (isSampleStep) {
        sampleViewed = Math.max(sampleViewed, cnt)
        hasSampleStep = true
      } else if (OWN_INPUT_PREVIEW_EVENT_SET.has(name)) {
        ownInput = Math.max(ownInput, cnt)
        hasOwnInputStep = true
      }
    }

    const measured = (hasSampleStep || hasOwnInputStep) && (sampleViewed > 0 || ownInput > 0)
    return buildSampleVsOwnInputSummary({
      sampleViewedVisitors: sampleViewed,
      ownInputPreviewVisitors: ownInput,
      measured,
    })
  }

  return buildSampleVsOwnInputSummary({
    sampleViewedVisitors: 0,
    ownInputPreviewVisitors: 0,
    measured: false,
  })
}

export function attachFlywheelDiagnostics(
  payload: Record<string, unknown>,
  opts?: AttachFlywheelOptions,
): Record<string, unknown> {
  const projectId =
    asNonEmptyString(opts?.projectId) ??
    asNonEmptyString(payload.project_id) ??
    asNonEmptyString(payload.app_id)
  const d7d13 = extractD7D13ReturnRate(payload, opts?.asOf ? { asOf: opts.asOf } : undefined)
  const peerShare = extractPeerShareConversion(payload)
  const trialSplit = extractSampleVsOwnInputSplit(payload)
  const stopLoss = evaluateRetentionStopLoss(payload, d7d13, { projectId })
  const alert = buildRetentionStopLossAlert(stopLoss, projectId)

  return {
    ...payload,
    d7_d13_return_rate: d7d13,
    peer_share_conversion: peerShare,
    trial_split: trialSplit,
    retention_stop_loss: stopLoss,
    ...(alert ? { alerts: appendUniqueAlert(payload.alerts, alert) } : {}),
  }
}
