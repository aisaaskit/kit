import { AisaasError, type TargetEnv } from '@aisaaskit/core'
import type { CanonicalBillingEventKind } from '@aisaaskit/kit/billing'
import type {
  DodoBillingAction,
  DodoCanonicalBillingEvent,
  DodoHeadersInput,
  DodoSignatureVerifyOptions,
  NormalizeDodoWebhookOptions,
} from './types.js'
import { verifyDodoWebhookSignature } from './webhook.js'

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function isoToPeriodKey(iso: string | undefined): string | undefined {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return undefined
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

function resolveEnv(raw: unknown, fallback: TargetEnv = 'production'): TargetEnv {
  const s = asNonEmptyString(raw)?.toLowerCase()
  if (s === 'local' || s === 'sandbox' || s === 'production') {
    return s
  }
  return fallback
}

function resolveOccurredAt(root: Record<string, unknown>, data: Record<string, unknown>): string {
  const rawTs =
    root.timestamp ??
    root.occurred_at ??
    root.created_at ??
    data.created_at ??
    data.updated_at
  const numeric = asFiniteNumber(rawTs)
  if (numeric !== undefined) {
    const ms = numeric > 1e12 ? numeric : numeric * 1000
    const d = new Date(ms)
    if (!Number.isNaN(d.getTime())) return d.toISOString()
  }
  const str = asNonEmptyString(rawTs)
  if (str && !Number.isNaN(Date.parse(str))) {
    return new Date(Date.parse(str)).toISOString()
  }
  return new Date().toISOString()
}

/**
 * Normalizes a Dodo Payments webhook payload into `@aisaaskit/kit` standard `CanonicalBillingEvent`
 * shape (`DodoCanonicalBillingEvent`).
 *
 * Security & accounting invariants enforced:
 * - Intercepts and rejects `<= 0` amounts on `payment.succeeded` and `refund.succeeded`
 * - Rejects negative amounts on any payment event
 * - Never grants access on `payment.failed`
 * - Flags `subscription.on_hold`, `subscription.cancelled`/`canceled`, `subscription.expired`,
 *   and full `refund.succeeded` with explicit downgrade/revocation actions
 */
export function normalizeDodoWebhookEvent(
  payload: unknown,
  options: NormalizeDodoWebhookOptions = {},
): DodoCanonicalBillingEvent {
  const root = asRecord(payload)
  if (!root) {
    throw new AisaasError('VALIDATION_ERROR', 'Dodo webhook payload must be a JSON object')
  }

  const eventType =
    asNonEmptyString(root.type) ??
    asNonEmptyString(root.event_type) ??
    asNonEmptyString(root.eventType)
  if (!eventType) {
    throw new AisaasError('VALIDATION_ERROR', 'Dodo webhook payload missing event type')
  }

  const data = asRecord(root.data) ?? {}
  const metadata = asRecord(data.metadata) ?? {}
  const customerObj = asRecord(data.customer)

  const projectId =
    asNonEmptyString(options.projectId) ??
    asNonEmptyString(metadata.project_id) ??
    asNonEmptyString(root.business_id) ??
    'default'
  const env = options.env ?? resolveEnv(metadata.env, 'production')
  const occurredAt = resolveOccurredAt(root, data)

  const paymentId = asNonEmptyString(data.payment_id)
  const refundId = asNonEmptyString(data.refund_id)
  const subscriptionId =
    asNonEmptyString(data.subscription_id) ??
    (eventType.startsWith('subscription.') ? asNonEmptyString(data.id) : undefined)
  const dataId =
    refundId ?? paymentId ?? subscriptionId ?? asNonEmptyString(data.id)

  const eventId =
    asNonEmptyString(root.id) ??
    asNonEmptyString(root.event_id) ??
    asNonEmptyString(options.webhookId) ??
    (dataId ? `${eventType}:${dataId}:${occurredAt}` : undefined)
  if (!eventId) {
    throw new AisaasError('VALIDATION_ERROR', 'Dodo webhook payload missing event id')
  }

  const customerId =
    asNonEmptyString(data.customer_id) ?? asNonEmptyString(customerObj?.customer_id)
  const currency = (
    asNonEmptyString(data.currency) ??
    asNonEmptyString(data.settlement_currency)
  )?.toLowerCase()
  const benefitKey = asNonEmptyString(metadata.benefit_key)
  let periodKey =
    asNonEmptyString(metadata.period_key) ??
    isoToPeriodKey(
      asNonEmptyString(data.previous_billing_date) ??
        asNonEmptyString(data.current_period_start) ??
        asNonEmptyString(data.next_billing_date),
    )

  let canonicalType: CanonicalBillingEventKind = 'unknown'
  let action: DodoBillingAction = 'noop'
  let shouldRevokeAccess = false
  let entityId = subscriptionId ?? paymentId ?? refundId ?? dataId ?? eventId
  let orderId: string | undefined
  let amountCents: number | undefined
  let refundAmountCents: number | undefined
  let isPartialRefund: boolean | undefined
  let status = asNonEmptyString(data.status)

  if (eventType === 'payment.succeeded') {
    const rawAmount =
      asFiniteNumber(data.total_amount) ??
      asFiniteNumber(data.amount) ??
      asFiniteNumber(data.settlement_amount)
    if (rawAmount === undefined || rawAmount <= 0) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Dodo payment.succeeded event rejected: amount must be > 0 (received ${String(rawAmount)})`,
        { details: { eventId, eventType, reason: 'invalid_non_positive_amount', amount: rawAmount } },
      )
    }

    const isRecurringCycle =
      Boolean(subscriptionId) &&
      (asNonEmptyString(data.billing_reason)?.toLowerCase() === 'subscription_cycle' ||
        asNonEmptyString(data.payment_type)?.toLowerCase() === 'subscription_renewal' ||
        data.is_renewal === true)

    canonicalType = isRecurringCycle ? 'invoice.paid' : 'checkout.completed'
    action = isRecurringCycle ? 'renew' : 'grant'
    shouldRevokeAccess = false
    orderId = paymentId ?? dataId ?? eventId
    entityId = subscriptionId ?? orderId
    amountCents = Math.round(rawAmount)
    periodKey = periodKey ?? isoToPeriodKey(occurredAt)
    status = status ?? 'succeeded'
  } else if (eventType === 'payment.failed') {
    const rawAmount =
      asFiniteNumber(data.total_amount) ??
      asFiniteNumber(data.amount) ??
      asFiniteNumber(data.settlement_amount)
    if (rawAmount !== undefined && rawAmount < 0) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Dodo payment.failed event rejected: negative amount (${rawAmount})`,
        { details: { eventId, eventType, reason: 'negative_amount', amount: rawAmount } },
      )
    }
    canonicalType = 'unknown'
    action = 'payment_failed'
    shouldRevokeAccess = false
    orderId = paymentId ?? dataId ?? eventId
    entityId = subscriptionId ?? orderId
    if (rawAmount !== undefined) amountCents = Math.round(rawAmount)
    status = status ?? 'failed'
  } else if (eventType === 'refund.succeeded') {
    const rawRefundAmount =
      asFiniteNumber(data.amount) ??
      asFiniteNumber(data.refund_amount) ??
      asFiniteNumber(data.total_amount)
    if (rawRefundAmount === undefined || rawRefundAmount <= 0) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Dodo refund.succeeded event rejected: refund amount must be > 0 (received ${String(rawRefundAmount)})`,
        {
          details: {
            eventId,
            eventType,
            reason: 'invalid_non_positive_refund_amount',
            amount: rawRefundAmount,
          },
        },
      )
    }
    const originalPaymentAmount = asFiniteNumber(data.original_amount ?? data.payment_amount)
    isPartialRefund =
      data.is_partial === true ||
      (originalPaymentAmount !== undefined &&
        originalPaymentAmount > 0 &&
        rawRefundAmount < originalPaymentAmount)

    canonicalType = 'refund.created'
    action = 'refund_clawback'
    shouldRevokeAccess = !isPartialRefund
    orderId = paymentId ?? refundId ?? dataId ?? eventId
    entityId = orderId
    amountCents = Math.round(rawRefundAmount)
    refundAmountCents = Math.round(rawRefundAmount)
    status = status ?? 'refunded'
  } else if (eventType === 'subscription.active') {
    canonicalType = 'subscription.updated'
    action = 'grant'
    shouldRevokeAccess = false
    entityId = subscriptionId ?? dataId ?? eventId
    const recurringAmount = asFiniteNumber(data.recurring_pre_tax_amount ?? data.amount)
    if (recurringAmount !== undefined) {
      if (recurringAmount < 0) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Dodo subscription.active event rejected: negative amount (${recurringAmount})`,
        )
      }
      amountCents = Math.round(recurringAmount)
    }
    status = 'active'
  } else if (eventType === 'subscription.on_hold') {
    canonicalType = 'subscription.updated'
    action = 'downgrade'
    shouldRevokeAccess = true
    entityId = subscriptionId ?? dataId ?? eventId
    status = 'on_hold'
  } else if (eventType === 'subscription.cancelled' || eventType === 'subscription.canceled') {
    canonicalType = 'subscription.canceled'
    action = 'revoke'
    shouldRevokeAccess = true
    entityId = subscriptionId ?? dataId ?? eventId
    status = 'canceled'
  } else if (eventType === 'subscription.expired') {
    canonicalType = 'subscription.canceled'
    action = 'revoke'
    shouldRevokeAccess = true
    entityId = subscriptionId ?? dataId ?? eventId
    status = 'expired'
  }

  return {
    project_id: projectId,
    env,
    provider: 'dodo',
    canonical_type: canonicalType,
    action,
    should_revoke_access: shouldRevokeAccess,
    event_id: eventId,
    event_type: eventType,
    entity_id: entityId,
    occurred_at: occurredAt,
    ...(orderId ? { order_id: orderId } : {}),
    ...(benefitKey ? { benefit_key: benefitKey } : {}),
    ...(periodKey ? { period_key: periodKey } : {}),
    ...(customerId ? { customer_id: customerId } : {}),
    ...(subscriptionId ? { subscription_id: subscriptionId } : {}),
    ...(amountCents !== undefined ? { amount_cents: amountCents } : {}),
    ...(refundAmountCents !== undefined ? { refund_amount_cents: refundAmountCents } : {}),
    ...(isPartialRefund !== undefined ? { is_partial_refund: isPartialRefund } : {}),
    ...(currency ? { currency } : {}),
    ...(status ? { status } : {}),
    payload: root,
  }
}

export async function verifyAndNormalizeDodoWebhook(params: {
  rawBody: string
  headers: DodoHeadersInput
  secret: string
  projectId?: string
  env?: TargetEnv
  verifyOptions?: DodoSignatureVerifyOptions
}): Promise<DodoCanonicalBillingEvent> {
  const sig = await verifyDodoWebhookSignature(
    params.rawBody,
    params.headers,
    params.secret,
    params.verifyOptions,
  )
  if (!sig.ok) {
    throw new AisaasError(
      'WEBHOOK_INVALID_SIGNATURE',
      `Invalid Dodo webhook signature: ${sig.reason ?? 'unknown'}`,
      { details: { provider: 'dodo', reason: sig.reason } },
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(params.rawBody)
  } catch {
    throw new AisaasError('VALIDATION_ERROR', 'Invalid JSON payload in Dodo webhook')
  }

  return normalizeDodoWebhookEvent(parsed, {
    projectId: params.projectId,
    env: params.env,
    webhookId: sig.webhookId,
  })
}
