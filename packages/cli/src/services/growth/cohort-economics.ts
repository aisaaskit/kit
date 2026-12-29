/**
 * P2-02 Cohort Retention, Conversion & Same-Currency Contribution Margin Evaluator.
 * Separates first value, 2nd usage/reuse, 30-day matured first settlement, due/unexpired
 * renewals, exact reuse ∩ renewal intersection, refunds, cancellations, and contribution margin
 * with explicit missing-cost disclosure (never mislabeled as net profit).
 */

export type CohortDedupUnit = 'account' | 'firm' | 'user'
export type ProductEconomicsModel = 'subscription' | 'one_time' | 'game'

export type CohortEventType =
  | 'first_visit'
  | 'first_value_completed'
  | 'trial_completed'
  | 'second_usage_completed'
  | 'first_settlement'
  | 'renewal_settlement'
  | 'repurchase_settlement'
  | 'ad_revenue_settled'
  | 'refund_settled'
  | 'subscription_canceled'
  | 'renewal_unexpired'

export interface CohortEventRecord {
  event_id: string
  entity_id: string
  event_type: CohortEventType
  occurred_at: string
  currency?: string
  amount_major?: number
  renewal_due_at?: string | null
  is_qa?: boolean
  is_demo?: boolean
  is_internal?: boolean
}

export interface VariableCostBreakdown {
  currency: string
  payment_fees?: number | null
  ai_cost?: number | null
  sandbox_cost?: number | null
  other_variable_cost?: number | null
}

export interface CohortEvaluationOptions {
  dedup_unit: CohortDedupUnit
  product_model?: ProductEconomicsModel
  window_start_at: string
  window_end_at: string
  as_of: string
  conversion_window_days?: number
  variable_costs?: VariableCostBreakdown | null
  concurrent_release_note?: string | null
}

export interface CohortEvaluationReport {
  dedup_unit: CohortDedupUnit
  product_model: ProductEconomicsModel
  window: {
    start_at: string
    end_at: string
    as_of: string
    conversion_window_days: number
  }
  excluded_counts: {
    duplicate_event_id: number
    qa: number
    demo: number
    internal: number
    outside_window: number
  }
  funnel: {
    first_visit_entities: number
    first_value_entities: number
    trial_completed_entities: number
    matured_trial_denominator: number
    immature_trial_pending: number
    converted_within_window: number
    late_paid_after_window: number
    conversion_rate: number | null
    conversion_status: 'measured' | 'unmeasured'
  }
  retention: {
    reused_entities: number
    reused_unpaid_entities: number
    paid_reused_entities: number
    renewal_due_entities: number
    renewal_settled_entities: number
    unexpired_pending_renewal_entities: number
    reused_and_renewed_intersection: number
    renewal_rate: number | null
    renewal_status: 'measured' | 'unmeasured'
    canceled_entities: number
    refunded_entities: number
    repurchase_entities: number
  }
  contribution_margin: {
    currency: string | null
    multi_currency_blocked: boolean
    currencies_seen: string[]
    gross_revenue: number | null
    refunds: number | null
    known_variable_costs: number | null
    contribution_margin: number | null
    missing_cost_components: string[]
    is_net_profit: false
    note: string
  }
  priority_action: {
    action: string
    reason: string
    concurrent_release_interference: string | null
  }
}

const DAY_MS = 86_400_000

function round2(n: number): number {
  const r = Math.round(n * 100) / 100
  return Object.is(r, -0) ? 0 : r
}

function round4(n: number): number {
  const r = Math.round(n * 10000) / 10000
  return Object.is(r, -0) ? 0 : r
}

export function evaluateCohortRetentionAndMargin(
  records: readonly CohortEventRecord[],
  options: CohortEvaluationOptions,
): CohortEvaluationReport {
  const conversionDays = options.conversion_window_days ?? 30
  const conversionWindowMs = conversionDays * DAY_MS
  const windowStartMs = Date.parse(options.window_start_at)
  const windowEndMs = Date.parse(options.window_end_at)
  const asOfMs = Date.parse(options.as_of)
  const productModel: ProductEconomicsModel = options.product_model ?? 'subscription'

  const excluded = {
    duplicate_event_id: 0,
    qa: 0,
    demo: 0,
    internal: 0,
    outside_window: 0,
  }

  const seenIds = new Set<string>()
  const visited = new Set<string>()
  const firstValue = new Set<string>()
  const trialCompletedAt = new Map<string, number>()
  const reused = new Set<string>()
  const rawFirstPaidAt = new Map<string, number>()
  const firstPaidAmount = new Map<string, number>()
  const rawRenewed = new Set<string>()
  const renewalPaidAmount = new Map<string, number>()
  const renewalDueAt = new Map<string, { dueMs: number; occurredAt: number }>()
  const explicitUnexpired = new Set<string>()
  const canceled = new Set<string>()
  const refunded = new Set<string>()
  const refundedAmount = new Map<string, number>()
  const refundedWithoutAmount = new Set<string>()
  const repurchased = new Set<string>()

  const revenueByCurrency = new Map<string, { gross: number; refund: number }>()
  let hasMissingMonetaryCurrency = false

  for (const rec of records) {
    const id = rec.event_id?.trim()
    const entity = rec.entity_id?.trim()
    if (!id || !entity) continue
    if (seenIds.has(id)) {
      excluded.duplicate_event_id += 1
      continue
    }
    seenIds.add(id)

    if (rec.is_qa) {
      excluded.qa += 1
      continue
    }
    if (rec.is_demo) {
      excluded.demo += 1
      continue
    }
    if (rec.is_internal) {
      excluded.internal += 1
      continue
    }

    const ts = Date.parse(rec.occurred_at)
    if (!Number.isFinite(ts)) {
      excluded.outside_window += 1
      continue
    }
    if (
      (Number.isFinite(windowStartMs) && ts < windowStartMs) ||
      (Number.isFinite(windowEndMs) && ts >= windowEndMs)
    ) {
      excluded.outside_window += 1
      continue
    }

    const rawCur = typeof rec.currency === 'string' ? rec.currency.trim().toUpperCase() : ''
    const hasAmount = typeof rec.amount_major === 'number' && Number.isFinite(rec.amount_major)
    const amt = hasAmount ? rec.amount_major! : 0

    const recordGross = (amount: number) => {
      if (amount <= 0) return
      if (!rawCur) {
        hasMissingMonetaryCurrency = true
        return
      }
      const b = revenueByCurrency.get(rawCur) ?? { gross: 0, refund: 0 }
      b.gross += amount
      revenueByCurrency.set(rawCur, b)
    }

    const recordRefund = (amount: number) => {
      if (amount === 0) return
      if (!rawCur) {
        hasMissingMonetaryCurrency = true
        return
      }
      const b = revenueByCurrency.get(rawCur) ?? { gross: 0, refund: 0 }
      b.refund += Math.abs(amount)
      revenueByCurrency.set(rawCur, b)
    }

    if (rec.renewal_due_at) {
      const dueMs = Date.parse(rec.renewal_due_at)
      if (Number.isFinite(dueMs)) {
        const prevDue = renewalDueAt.get(entity)
        if (
          prevDue === undefined ||
          ts > prevDue.occurredAt ||
          (ts === prevDue.occurredAt && dueMs > prevDue.dueMs)
        ) {
          renewalDueAt.set(entity, { dueMs, occurredAt: ts })
        }
      }
    }

    switch (rec.event_type) {
      case 'first_visit':
        visited.add(entity)
        break
      case 'first_value_completed':
        firstValue.add(entity)
        break
      case 'trial_completed':
        firstValue.add(entity)
        {
          const prev = trialCompletedAt.get(entity)
          if (prev === undefined || ts < prev) trialCompletedAt.set(entity, ts)
        }
        break
      case 'second_usage_completed':
        reused.add(entity)
        break
      case 'first_settlement':
        {
          const prev = rawFirstPaidAt.get(entity)
          if (prev === undefined || ts < prev) rawFirstPaidAt.set(entity, ts)
        }
        if (amt > 0) {
          firstPaidAmount.set(entity, (firstPaidAmount.get(entity) ?? 0) + amt)
          recordGross(amt)
        }
        break
      case 'renewal_settlement':
        rawRenewed.add(entity)
        if (amt > 0) {
          renewalPaidAmount.set(entity, (renewalPaidAmount.get(entity) ?? 0) + amt)
          recordGross(amt)
        }
        break
      case 'repurchase_settlement':
        repurchased.add(entity)
        recordGross(amt)
        break
      case 'ad_revenue_settled':
        recordGross(amt)
        break
      case 'refund_settled':
        refunded.add(entity)
        if (amt !== 0) {
          refundedAmount.set(entity, (refundedAmount.get(entity) ?? 0) + Math.abs(amt))
          recordRefund(amt)
        } else {
          refundedWithoutAmount.add(entity)
        }
        break
      case 'subscription_canceled':
        canceled.add(entity)
        break
      case 'renewal_unexpired':
        explicitUnexpired.add(entity)
        break
    }
  }

  // Only exclude from netPaid when refund fully reverses first_settlement (partial refunds preserve conversion)
  const netPaid = new Set<string>()
  for (const e of rawFirstPaidAt.keys()) {
    const firstAmt = firstPaidAmount.get(e) ?? 0
    const refAmt = refundedAmount.get(e) ?? 0
    const fullyRefundedFirst =
      (firstAmt > 0 && refAmt >= firstAmt - 1e-6) ||
      (firstAmt === 0 && (refundedWithoutAmount.has(e) || refunded.has(e)))
    if (!fullyRefundedFirst) netPaid.add(e)
  }

  // Only count renewals belonging to this cohort's netPaid entities (prevents prior-cohort renewals pushing renewal_rate > 1)
  const netRenewed = new Set<string>()
  for (const e of rawRenewed) {
    if (!netPaid.has(e)) continue
    const firstAmt = firstPaidAmount.get(e) ?? 0
    const renAmt = renewalPaidAmount.get(e) ?? 0
    const refAmt = refundedAmount.get(e) ?? 0
    const fullyRefundedRenewal =
      (renAmt > 0 && refAmt >= firstAmt + renAmt - 1e-6) ||
      (renAmt === 0 && refundedWithoutAmount.has(e))
    if (!fullyRefundedRenewal) netRenewed.add(e)
  }

  const maturedTrials = new Set<string>()
  const immatureTrials = new Set<string>()
  for (const [e, compMs] of trialCompletedAt.entries()) {
    if (Number.isFinite(asOfMs) && asOfMs - compMs >= conversionWindowMs) {
      maturedTrials.add(e)
    } else {
      immatureTrials.add(e)
    }
  }

  let convertedWithinWindow = 0
  let latePaidAfterWindow = 0
  for (const e of maturedTrials) {
    if (!netPaid.has(e)) continue
    const compMs = trialCompletedAt.get(e)!
    const paidMs = rawFirstPaidAt.get(e)!
    const elapsed = paidMs - compMs
    if (elapsed >= 0 && elapsed <= conversionWindowMs) {
      convertedWithinWindow += 1
    } else if (elapsed > conversionWindowMs) {
      latePaidAfterWindow += 1
    }
  }

  const conversionRate =
    maturedTrials.size > 0 ? round4(convertedWithinWindow / maturedTrials.size) : null

  let reusedUnpaid = 0
  let paidReused = 0
  for (const e of reused) {
    if (netPaid.has(e)) paidReused += 1
    else reusedUnpaid += 1
  }

  const renewalDue = new Set<string>()
  const unexpiredPending = new Set<string>()
  for (const e of netPaid) {
    if (netRenewed.has(e)) {
      renewalDue.add(e)
      continue
    }
    const explicitDue = renewalDueAt.get(e)?.dueMs
    const firstPaidMs = rawFirstPaidAt.get(e)
    const inferredDue =
      explicitDue !== undefined
        ? explicitDue
        : firstPaidMs !== undefined
          ? firstPaidMs + conversionWindowMs
          : undefined
    const dueInFuture = inferredDue !== undefined && Number.isFinite(asOfMs) && inferredDue > asOfMs
    if ((explicitUnexpired.has(e) || dueInFuture) && !canceled.has(e)) {
      unexpiredPending.add(e)
    } else {
      renewalDue.add(e)
    }
  }

  let intersection = 0
  for (const e of netPaid) {
    if (reused.has(e) && netRenewed.has(e)) intersection += 1
  }
  const renewalRate = renewalDue.size > 0 ? round4(netRenewed.size / renewalDue.size) : null

  // Contribution margin (strictly same-currency, disclosing missing variable costs & missing currency)
  const currenciesSeen = Array.from(revenueByCurrency.keys()).sort()
  const vc = options.variable_costs ?? null
  const vcCurrency = typeof vc?.currency === 'string' ? vc.currency.trim().toUpperCase() : ''
  const hasMissingVcCurrency = vc !== null && !vcCurrency
  const missingCosts: string[] = []
  if (!vc || vc.payment_fees === undefined || vc.payment_fees === null) missingCosts.push('payment_fees')
  if (!vc || vc.ai_cost === undefined || vc.ai_cost === null) missingCosts.push('ai_cost')
  if (!vc || vc.sandbox_cost === undefined || vc.sandbox_cost === null) missingCosts.push('sandbox_cost')
  if (!vc || vc.other_variable_cost === undefined || vc.other_variable_cost === null) {
    missingCosts.push('other_variable_cost')
  }

  const multiCurrencyBlocked =
    hasMissingMonetaryCurrency ||
    hasMissingVcCurrency ||
    currenciesSeen.length > 1 ||
    (currenciesSeen.length === 1 && vc !== null && vcCurrency !== currenciesSeen[0])

  let marginCurrency: string | null = null
  let grossRevenue: number | null = null
  let refundsTotal: number | null = null
  let knownVariableCosts: number | null = null
  let marginValue: number | null = null
  let marginNote = ''

  if (multiCurrencyBlocked) {
    if (hasMissingMonetaryCurrency || hasMissingVcCurrency) {
      marginNote =
        'Missing currency on monetary events or variable_costs; cannot compute verified same-currency contribution margin.'
    } else if (currenciesSeen.length === 1 && vc !== null && vcCurrency !== currenciesSeen[0]) {
      marginNote = `Currency mismatch between revenue (${currenciesSeen[0]}) and variable_costs (${vcCurrency}); cannot sum without verified FX rates.`
    } else {
      marginNote = `Multi-currency records (${currenciesSeen.join(', ')}) cannot be summed without verified FX rates.`
    }
  } else if (currenciesSeen.length === 0) {
    marginCurrency = vcCurrency || null
    grossRevenue = 0
    refundsTotal = 0
    knownVariableCosts = vc
      ? round2(
          (vc.payment_fees ?? 0) +
            (vc.ai_cost ?? 0) +
            (vc.sandbox_cost ?? 0) +
            (vc.other_variable_cost ?? 0),
        )
      : null
    marginValue = knownVariableCosts !== null ? round2(-knownVariableCosts) : null
    marginNote =
      missingCosts.length > 0
        ? `Contribution margin only (NOT net profit); missing variable cost components: ${missingCosts.join(', ')}.`
        : 'Contribution margin excludes fixed overhead and acquisition costs (NOT net profit).'
  } else {
    marginCurrency = currenciesSeen[0]!
    const bucket = revenueByCurrency.get(marginCurrency)!
    grossRevenue = round2(bucket.gross)
    refundsTotal = round2(bucket.refund)
    knownVariableCosts = vc
      ? round2(
          (vc.payment_fees ?? 0) +
            (vc.ai_cost ?? 0) +
            (vc.sandbox_cost ?? 0) +
            (vc.other_variable_cost ?? 0),
        )
      : 0
    marginValue = round2(grossRevenue - refundsTotal - knownVariableCosts)
    marginNote =
      missingCosts.length > 0
        ? `Contribution margin only (NOT net profit); missing cost components disclosed: ${missingCosts.join(', ')}.`
        : 'Contribution margin in native currency (deducting refunds & known variable costs; NOT net profit).'
  }

  let priorityAction = 'collect_more_evidence'
  let priorityReason = 'Insufficient matured cohort samples to recommend scaling or stopping.'
  if (multiCurrencyBlocked) {
    priorityAction = 'fix_currency_fx_measurement'
    priorityReason = 'Mixed currencies lack verifiable FX conversion; resolve measurement before budget decisions.'
  } else if (maturedTrials.size === 0 && renewalDue.size === 0) {
    priorityAction = 'collect_more_evidence'
    priorityReason = 'Denominator is 0 (no matured trials or due renewals in observation window).'
  } else if (marginValue !== null && marginValue <= 0) {
    priorityAction = 'audit_unit_economics'
    priorityReason = 'Contribution margin is non-positive; review refunds and variable costs before scaling.'
  } else if (renewalDue.size > 0 && renewalRate !== null && renewalRate > 0) {
    priorityAction = 'observe_next_cohort_batch'
    priorityReason = `Matured conversion (${convertedWithinWindow}/${maturedTrials.size}) and renewal (${netRenewed.size}/${renewalDue.size}) measured; verify across next cohort batch.`
  }

  return {
    dedup_unit: options.dedup_unit,
    product_model: productModel,
    window: {
      start_at: options.window_start_at,
      end_at: options.window_end_at,
      as_of: options.as_of,
      conversion_window_days: conversionDays,
    },
    excluded_counts: excluded,
    funnel: {
      first_visit_entities: visited.size,
      first_value_entities: firstValue.size,
      trial_completed_entities: trialCompletedAt.size,
      matured_trial_denominator: maturedTrials.size,
      immature_trial_pending: immatureTrials.size,
      converted_within_window: convertedWithinWindow,
      late_paid_after_window: latePaidAfterWindow,
      conversion_rate: conversionRate,
      conversion_status: maturedTrials.size > 0 ? 'measured' : 'unmeasured',
    },
    retention: {
      reused_entities: reused.size,
      reused_unpaid_entities: reusedUnpaid,
      paid_reused_entities: paidReused,
      renewal_due_entities: renewalDue.size,
      renewal_settled_entities: netRenewed.size,
      unexpired_pending_renewal_entities: unexpiredPending.size,
      reused_and_renewed_intersection: intersection,
      renewal_rate: renewalRate,
      renewal_status: renewalDue.size > 0 ? 'measured' : 'unmeasured',
      canceled_entities: canceled.size,
      refunded_entities: refunded.size,
      repurchase_entities: repurchased.size,
    },
    contribution_margin: {
      currency: marginCurrency,
      multi_currency_blocked: multiCurrencyBlocked,
      currencies_seen: currenciesSeen,
      gross_revenue: grossRevenue,
      refunds: refundsTotal,
      known_variable_costs: knownVariableCosts,
      contribution_margin: marginValue,
      missing_cost_components: missingCosts,
      is_net_profit: false,
      note: marginNote,
    },
    priority_action: {
      action: priorityAction,
      reason: priorityReason,
      concurrent_release_interference: options.concurrent_release_note ?? null,
    },
  }
}
