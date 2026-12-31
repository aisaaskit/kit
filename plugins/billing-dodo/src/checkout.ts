import { AisaasError } from '@aisaaskit/core'
import type {
  CreateDodoCheckoutSessionOptions,
  CreateDodoCheckoutSessionResult,
  DodoCheckoutProductItem,
} from './types.js'

export const DODO_LIVE_API_BASE_URL = 'https://live.dodopayments.com'
export const DODO_TEST_API_BASE_URL = 'https://test.dodopayments.com'

export const DODO_CHECKOUT_CSP = [
  "default-src 'self'",
  "script-src 'self' https://static.cloudflareinsights.com",
  "frame-src 'self' https://checkout.dodopayments.com https://test.checkout.dodopayments.com",
  "connect-src 'self' https://live.dodopayments.com https://test.dodopayments.com https://cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https://*.dodopayments.com",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ')

const DEFAULT_TIMEOUT_MS = 15_000

function workerdSafeFetch(customFetch?: typeof fetch): typeof fetch {
  if (typeof customFetch === 'function' && customFetch !== globalThis.fetch) {
    return customFetch
  }
  return (input, init) => globalThis.fetch(input, init)
}

function sanitizeDetail(raw: unknown, secret: string, maxLen = 240): string | null {
  if (raw === undefined || raw === null) return null
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw)
  if (!text) return null
  const trimmed = text.trim()
  if (!trimmed) return null
  const redacted =
    secret.trim().length > 0 ? trimmed.split(secret.trim()).join('[REDACTED]') : trimmed
  return redacted.slice(0, maxLen)
}

function assertValidHttpUrl(raw: string, field: string, requireHttps = false): string {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new AisaasError('VALIDATION_ERROR', `${field} must be a valid URL`)
  }
  if (requireHttps) {
    if (parsed.protocol !== 'https:') {
      throw new AisaasError('VALIDATION_ERROR', `${field} must use https://`)
    }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AisaasError('VALIDATION_ERROR', `${field} must use http:// or https://`)
  }
  if (parsed.username || parsed.password) {
    throw new AisaasError('VALIDATION_ERROR', `${field} must not include embedded credentials`)
  }
  return parsed.toString()
}

function safeHttpsCheckoutUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    return parsed.toString()
  } catch {
    return null
  }
}

function resolveDodoApiBaseUrl(options: CreateDodoCheckoutSessionOptions): string {
  if (options.apiBaseUrl && options.apiBaseUrl.trim()) {
    return assertValidHttpUrl(
      options.apiBaseUrl,
      'apiBaseUrl',
      !options.allowInsecureBaseUrl,
    ).replace(/\/+$/, '')
  }
  const env = options.environment?.toLowerCase()
  const isTest = options.sandbox === true || env === 'test' || env === 'sandbox'
  return isTest ? DODO_TEST_API_BASE_URL : DODO_LIVE_API_BASE_URL
}

function buildProductCart(
  options: CreateDodoCheckoutSessionOptions,
): Array<{ product_id: string; quantity: number; amount?: number }> {
  const items: readonly DodoCheckoutProductItem[] =
    options.productCart && options.productCart.length > 0
      ? options.productCart
      : options.productId
        ? [{ productId: options.productId, quantity: options.quantity ?? 1 }]
        : []

  if (items.length === 0) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'createDodoCheckoutSession requires either productId or a non-empty productCart',
    )
  }

  return items.map((item, idx) => {
    const productId = item.productId?.trim()
    if (!productId) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `productCart[${idx}].productId must be a non-empty string`,
      )
    }
    const quantity = item.quantity ?? 1
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `productCart[${idx}].quantity must be a positive integer`,
      )
    }
    if (item.amount !== undefined && (!Number.isInteger(item.amount) || item.amount <= 0)) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `productCart[${idx}].amount must be a positive integer`,
      )
    }
    return {
      product_id: productId,
      quantity,
      ...(item.amount !== undefined ? { amount: item.amount } : {}),
    }
  })
}

/**
 * Creates a Dodo Payments Checkout Session (`POST /checkouts`) with strict Edge security:
 * - Always sends `redirect: 'manual'` and rejects 3xx responses so the Bearer API key cannot leak
 * - Workerd-safe `fetch` binding & `AbortSignal.timeout`
 * - Strict `https://` validation on returned `checkout_url`
 * - Secret redaction on error diagnostics
 */
export async function createDodoCheckoutSession(
  options: CreateDodoCheckoutSessionOptions,
): Promise<CreateDodoCheckoutSessionResult> {
  const apiKey = options.apiKey?.trim()
  if (!apiKey) {
    throw new AisaasError('VALIDATION_ERROR', 'createDodoCheckoutSession requires a non-empty apiKey')
  }

  const returnUrl = assertValidHttpUrl(options.returnUrl, 'returnUrl', false)
  const productCart = buildProductCart(options)
  const baseUrl = resolveDodoApiBaseUrl(options)
  const fetchFn = workerdSafeFetch(options.fetchImpl)

  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined

  const payload: Record<string, unknown> = {
    product_cart: productCart,
    return_url: returnUrl,
  }
  if (options.customer) {
    const customerPayload: Record<string, string> = {}
    if (options.customer.customerId?.trim()) {
      customerPayload.customer_id = options.customer.customerId.trim()
    }
    if (options.customer.email?.trim()) {
      customerPayload.email = options.customer.email.trim()
    }
    if (options.customer.name?.trim()) {
      customerPayload.name = options.customer.name.trim()
    }
    if (options.customer.phoneNumber?.trim()) {
      customerPayload.phone_number = options.customer.phoneNumber.trim()
    }
    if (Object.keys(customerPayload).length > 0) {
      payload.customer = customerPayload
    }
  }
  if (options.billingCurrency?.trim()) {
    payload.billing_currency = options.billingCurrency.trim().toUpperCase()
  }
  if (options.allowedPaymentMethodTypes && options.allowedPaymentMethodTypes.length > 0) {
    payload.allowed_payment_method_types = [...options.allowedPaymentMethodTypes]
  }
  if (options.discountCode?.trim()) {
    payload.discount_code = options.discountCode.trim()
  }
  if (options.metadata && Object.keys(options.metadata).length > 0) {
    payload.metadata = { ...options.metadata }
  }

  let res: Response
  try {
    res = await fetchFn(`${baseUrl}/checkouts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
      redirect: 'manual',
      ...(signal ? { signal } : {}),
    })
  } catch (err) {
    return {
      ok: false,
      status: 0,
      reason: 'network_error',
      detail: sanitizeDetail(err instanceof Error ? err.message : String(err), apiKey),
    }
  }

  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {})
    return {
      ok: false,
      status: res.status,
      reason: 'redirect_blocked',
      detail: `Rejected unexpected HTTP ${res.status} redirect from Dodo Checkout API`,
    }
  }

  const rawText = await res.text()
  let parsed: Record<string, unknown> | null = null
  try {
    const json = rawText ? (JSON.parse(rawText) as unknown) : null
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      parsed = json as Record<string, unknown>
    }
  } catch {
    parsed = null
  }

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      reason: 'api_error',
      detail: sanitizeDetail(parsed?.message ?? parsed?.error ?? rawText, apiKey),
    }
  }

  const checkoutUrl = safeHttpsCheckoutUrl(parsed?.checkout_url ?? parsed?.url)
  const sessionId =
    typeof parsed?.session_id === 'string' && parsed.session_id.trim()
      ? parsed.session_id.trim()
      : typeof parsed?.id === 'string' && parsed.id.trim()
        ? parsed.id.trim()
        : null

  if (!checkoutUrl || !sessionId) {
    return {
      ok: false,
      status: res.status,
      reason: 'invalid_checkout_response',
      detail: sanitizeDetail(
        'Dodo Checkout API response missing valid session_id or https checkout_url',
        apiKey,
      ),
    }
  }

  return {
    ok: true,
    sessionId,
    checkoutUrl,
    raw: parsed ?? {},
  }
}
