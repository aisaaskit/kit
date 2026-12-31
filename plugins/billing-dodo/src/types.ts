import type { TargetEnv } from '@aisaaskit/core'
import type { CanonicalBillingEvent, CanonicalBillingEventKind } from '@aisaaskit/kit/billing'

export type DodoEnvironment = 'live' | 'test' | 'sandbox' | 'production'

export type DodoWebhookEventType =
  | 'payment.succeeded'
  | 'payment.failed'
  | 'refund.succeeded'
  | 'subscription.active'
  | 'subscription.on_hold'
  | 'subscription.cancelled'
  | 'subscription.canceled'
  | 'subscription.expired'
  | string

export type DodoBillingAction =
  | 'grant'
  | 'renew'
  | 'downgrade'
  | 'revoke'
  | 'refund_clawback'
  | 'payment_failed'
  | 'noop'

export interface DodoWebhookSignatureHeaders {
  webhookId?: string | null
  webhookTimestamp?: string | null
  webhookSignature?: string | null
  'webhook-id'?: string | null
  'webhook-timestamp'?: string | null
  'webhook-signature'?: string | null
}

export type DodoHeadersInput =
  | Headers
  | DodoWebhookSignatureHeaders
  | Record<string, string | null | undefined>

export interface DodoSignatureVerifyOptions {
  /** Replay tolerance window in seconds (default: 300 = ±5 minutes). */
  toleranceSeconds?: number
  /** Current Unix timestamp in seconds (defaults to `Math.floor(Date.now() / 1000)`). */
  nowSeconds?: number
}

export interface DodoSignatureVerifyResult {
  ok: boolean
  timestamp?: number
  webhookId?: string
  reason?:
    | 'missing_webhook_secret'
    | 'missing_signature_headers'
    | 'malformed_timestamp'
    | 'timestamp_outside_tolerance'
    | 'malformed_signature_header'
    | 'signature_mismatch'
}

export interface NormalizeDodoWebhookOptions {
  projectId?: string
  env?: TargetEnv
  webhookId?: string
}

export interface DodoCanonicalBillingEvent extends Omit<CanonicalBillingEvent, 'provider'> {
  provider: 'dodo'
  canonical_type: CanonicalBillingEventKind
  action: DodoBillingAction
  should_revoke_access: boolean
  is_partial_refund?: boolean
  refund_amount_cents?: number
}

export interface DodoCheckoutProductItem {
  productId: string
  quantity?: number
  amount?: number
}

export interface DodoCheckoutCustomer {
  email?: string
  name?: string
  phoneNumber?: string
  customerId?: string
}

export interface CreateDodoCheckoutSessionOptions {
  apiKey: string
  /** Single product shorthand (converted to 1-item `productCart`). */
  productId?: string
  quantity?: number
  /** Multi-item product cart (`product_cart`). */
  productCart?: readonly DodoCheckoutProductItem[]
  /** Required return URL (`https://` or `http://` for local dev). */
  returnUrl: string
  /** Target Dodo environment (`'live' | 'production' | 'test' | 'sandbox'`; defaults to `'live'` unless `sandbox: true`). */
  environment?: DodoEnvironment
  /** Convenience boolean alias for `environment: 'test'`. */
  sandbox?: boolean
  /** Optional custom API base URL override (must be `https://` unless `allowInsecureBaseUrl: true`). */
  apiBaseUrl?: string
  allowInsecureBaseUrl?: boolean
  customer?: DodoCheckoutCustomer
  billingCurrency?: string
  allowedPaymentMethodTypes?: readonly string[]
  discountCode?: string
  metadata?: Record<string, string>
  /** Request timeout in ms (default: 15000). */
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export type CreateDodoCheckoutSessionResult =
  | {
      ok: true
      sessionId: string
      checkoutUrl: string
      raw: Record<string, unknown>
    }
  | {
      ok: false
      status: number
      reason: string
      detail: string | null
    }
