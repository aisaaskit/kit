import { z } from 'zod'
import type { TargetEnv } from '@aisaaskit/core'
import {
  buildDashboardPaymentFact,
  createDashboardPaymentFactForwarder,
  getCurrencyMinorUnitExponent,
  ISO_CURRENCY_MINOR_UNITS,
  minorUnitsToMajor,
  minorUnitsToUsd,
  normalizeCurrencyCode,
  parseMinorUnitsInt,
  type BuildDashboardPaymentFactInput,
  type DashboardPaymentFact,
  type DashboardPaymentFactInterval,
  type DashboardPaymentFactPlanMode,
  type EdgeExecutionContextLike,
  type ServiceBindingFetcher,
  type VerifiedFxConversion,
} from './analytics.js'
export {
  buildDashboardPaymentFact,
  getCurrencyMinorUnitExponent,
  ISO_CURRENCY_MINOR_UNITS,
  minorUnitsToMajor,
  minorUnitsToUsd,
  normalizeCurrencyCode,
  parseMinorUnitsInt,
  type BuildDashboardPaymentFactInput,
  type DashboardPaymentFactPlanMode,
  type VerifiedFxConversion,
}
import {
  buildOAuthAuthorizeUrl,
  createPkcePair,
  extractClientIp,
  extractOAuthAttributionFromRequest,
  parseCookies,
  parseOAuthUtmCookieValue,
  serializeOAuthUtmCookieValue,
  type ExtractClientIpOptions,
} from './auth.js'
import {
  createCheckoutCsp,
  resolveEffectivePlan,
  verifyCreemWebhookSignature,
  verifyPaddleWebhookSignature,
  verifyPolarWebhookSignature,
  verifyStripeWebhookSignature,
  type EffectivePlanResolution,
  type SubscriptionEffectivePlanInput,
} from './billing.js'
export { resolveEffectivePlan, type EffectivePlanResolution, type SubscriptionEffectivePlanInput }
import { isValidEmail, normalizeEmail, type EmailSender } from './email.js'
import {
  base64UrlDecodeToString,
  base64UrlEncodeBytes,
  base64UrlEncodeString,
  hmacSha256Base64Url,
  sha256HexAsync,
  timingSafeEqualString,
} from './_crypto.js'

function parseSignedMinorAmount(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.round(raw)
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed)
      if (Number.isFinite(n)) return Math.round(n)
    }
  }
  return null
}

const workerdFetch: typeof fetch = (input, init) => globalThis.fetch(input, init)

/**
 * `@aisaaskit/kit/commerce` — Google OAuth session, account profile, Paddle checkout,
 * subscription state machine and webhook processing for AISaaS apps.
 *
 * Apps declare their plans + hooks and call `registerCommerce(app, config)`; all
 * `/api/auth/*`, `/api/account/*` and `/api/billing/*` routes are mounted from here so
 * fixes ship through the SDK instead of being copied into every generated app.
 */

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface CommerceStatement {
  bind(...values: unknown[]): CommerceStatement
  run(): unknown
  all?(): unknown
  first<T = unknown>(): unknown
}

export interface CommerceDb {
  prepare(query: string): CommerceStatement
  batch(statements: CommerceStatement[]): unknown
}

export type CommerceBillingDriver = 'paddle' | 'stripe' | 'polar' | 'creem' | 'sandbox'

export interface CommerceEmailAuthAdapter {
  /** Optional EmailSender from `@aisaaskit/kit/email` used to send passwordless magic-link / OTP challenges. */
  sender?: EmailSender
  /** Optional custom challenge sender hook (overrides `sender` when provided). */
  sendChallenge?: (input: {
    email: string
    code: string
    magicLinkUrl: string
    expiresInMinutes: number
    env: CommerceEnv
  }) => MaybePromise<void>
  appName?: string
  from?: string
  /** Challenge TTL in ms (default: 15 minutes). */
  ttlMs?: number
}

export interface CommerceEnv {
  DB?: CommerceDb
  ENVIRONMENT?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  PADDLE_ENV?: string
  PADDLE_API_KEY?: string
  PADDLE_WEBHOOK_SECRET?: string
  PADDLE_CLIENT_TOKEN?: string
  STRIPE_SECRET_KEY?: string
  STRIPE_WEBHOOK_SECRET?: string
  STRIPE_PUBLISHABLE_KEY?: string
  POLAR_ENV?: string
  POLAR_ACCESS_TOKEN?: string
  POLAR_WEBHOOK_SECRET?: string
  CREEM_ENV?: string
  CREEM_API_KEY?: string
  CREEM_WEBHOOK_SECRET?: string
  AISAAS_QA_AUTH_SECRET?: string
  AISAAS_PROJECT_ID?: string
  AISAAS_DASHBOARD_URL?: string
  AISAAS_DASHBOARD_TOKEN?: string
  DASHBOARD_API_TOKEN?: string
  DASHBOARD?: ServiceBindingFetcher
  [key: string]: unknown
}

/** Minimal structural subset of a Hono `Context` used by commerce routes. */
export interface CommerceContext {
  env?: unknown
  req: {
    url: string
    method?: string
    header(name: string): string | undefined
    query(name: string): string | undefined
    text(): Promise<string>
    json(): Promise<unknown>
  }
  header(name: string, value: string, options?: { append?: boolean }): void
  json(data: unknown, status?: number): Response
  text(data: string, status?: number): Response
  html(data: string, status?: number): Response | Promise<Response>
  redirect(location: string, status?: number): Response
  executionCtx?: EdgeExecutionContextLike
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyHandler = (c: any, next?: any) => any

/** Minimal structural subset of a Hono app (`new Hono()` satisfies it). */
export interface CommerceApp {
  get(path: string, ...handlers: AnyHandler[]): unknown
  post(path: string, ...handlers: AnyHandler[]): unknown
  patch(path: string, ...handlers: AnyHandler[]): unknown
  use(path: string, ...handlers: AnyHandler[]): unknown
}

export interface PlanDefinition {
  /** Canonical plan id stored in orders/subscriptions (e.g. `pro_monthly`, `lifetime`, `pack_200`). */
  id: string
  /** Default display label. */
  label: string
  /** Optional env var that overrides `label` at runtime (e.g. `PADDLE_MONTHLY_PLAN_LABEL`). */
  labelEnvKey?: string
  mode: 'subscription' | 'one_time'
  /** Billing interval for subscription plans (default `month`). */
  interval?: 'month' | 'year'
  /** Optional explicit billing interval in months (e.g. `1`, `3`, `6`, `12`). Overrides `interval` when set. */
  billingIntervalMonths?: number
  /** Display / sandbox-rehearsal amount in minor units. */
  amountCents: number
  /** Single env var holding the Paddle price id (shorthand for single-element `priceEnvKeys`). */
  priceEnvKey?: string
  /** Env vars holding the Paddle price id; the first non-empty one wins. */
  priceEnvKeys?: readonly string[]
  /** Optional Stripe price id env var (`price_...`) when using Stripe Checkout. */
  stripePriceEnvKey?: string
  /** Optional list of Stripe price id env vars (`price_...`). */
  stripePriceEnvKeys?: readonly string[]
  /** Optional Polar product or price id env var when using Polar.sh Checkout. */
  polarProductEnvKey?: string
  /** Optional list of Polar product or price id env vars. */
  polarProductEnvKeys?: readonly string[]
  /** Optional Creem product id env var when using Creem Checkout. */
  creemProductEnvKey?: string
  /** Optional list of Creem product id env vars. */
  creemProductEnvKeys?: readonly string[]
  /** Extra request names accepted for this plan (case-insensitive). */
  aliases?: readonly string[]
  /** Whether a paid order / active subscription for this plan sets `accounts.pro=1` (default true). */
  grantsPro?: boolean
  /**
   * Whether already-Pro subscribers can purchase this plan repeatedly (e.g. one-time credit top-up packs).
   * Defaults to `true` when `grantsPro === false` and `mode === 'one_time'`.
   */
  repeatable?: boolean
  /** Free-form credit amount surfaced to hooks & `@aisaaskit/kit/credits` (e.g. cycle grants or credit packs). */
  credits?: number
  /** Optional initial refund-window intro credit cap granted on first subscription payment (e.g. 250cr for first 14 days before unlocking full `credits`). */
  introCredits?: number
  /** Optional refund-window duration in days before unlocking `credits - introCredits` (default: 14). */
  introWindowDays?: number
  /** Optional rollover cap for unused subscription credits at cycle expiry. */
  rolloverCap?: number
  /** Optional subscription credit cycle validity in days (default: 31 for month, 366 for year). */
  creditCycleDays?: number
  /** Arbitrary plan entitlement / grant metadata surfaced to hooks (e.g. `{ credits: 200, tier: 'archive' }`). */
  grants?: Record<string, unknown>
}

export interface BillingPlanAvailability {
  id: string
  label: string
  interval: 'month' | 'year' | 'one_time'
  amount_cents: number
  configured: boolean
  price_id_configured: boolean
  mode: 'live' | 'sandbox' | 'demo' | 'unconfigured'
  grants_pro?: boolean
  credits?: number
  repeatable?: boolean
}

export interface ResolvedPlanPrice {
  plan: string
  priceId: string | null
  envVar: string
}

interface HookBase {
  env: CommerceEnv
  db: CommerceDb
}

export interface CommerceAccountCreatedEvent extends HookBase {
  accountId: string
  email: string | null
  displayName: string | null
  avatarUrl: string | null
}

export interface CommercePaymentEvent extends HookBase {
  provider: 'paddle' | 'stripe' | 'polar' | 'creem' | 'sandbox'
  accountId: string
  planId: string
  plan: PlanDefinition | null
  transactionId: string
  subscriptionId: string | null
  amountCents: number
  currency: string
  eventId: string
  occurredAt: string
  affiliateRef?: string | null
}

export interface CommerceRefundEvent extends CommercePaymentEvent {
  partial: boolean
  chargeback: boolean
}

export interface CommerceSubscriptionEvent extends HookBase {
  accountId: string
  subscriptionId: string
  planId: string
  plan: PlanDefinition | null
  status: string
  previousStatus: string | null
  currentPeriodEnd: string | null
  eventType: string
  eventId: string
  occurredAt: string
}

export interface ResolveActivePlanInput extends HookBase {
  accountId: string
  pro: boolean
  /** Plan computed by the built-in resolver (null when not pro / unknown). */
  computed: string | null
}

export interface ExtendAccountMeContext {
  accountId: string
  pro: boolean
  activePlan: string | null
  profile: AccountProfileRow | null
  orders: unknown[]
  env: CommerceEnv
  db: CommerceDb
  c: unknown
}

type MaybePromise<T> = T | Promise<T>

/**
 * Lifecycle hooks. Hooks run after the built-in DB writes commit; they must be idempotent
 * (key on `transactionId` / `eventId`). Errors are logged and never fail the request.
 */
export interface CommerceHooks {
  /** Fires once when Google sign-in creates a brand-new account. */
  onAccountCreated?(event: CommerceAccountCreatedEvent): MaybePromise<void>
  /** Fires when an order transitions to paid (Paddle webhook or sandbox rehearsal). */
  onPaymentConfirmed?(event: CommercePaymentEvent): MaybePromise<void>
  /** Fires on full refund / chargeback transitions and on partial refunds (`partial: true`). */
  onRefund?(event: CommerceRefundEvent): MaybePromise<void>
  /** Alias of `onRefund` for webhook refund handlers. */
  onRefunded?(event: CommerceRefundEvent): MaybePromise<void>
  /** Fires after a subscription lifecycle webhook is applied. */
  onSubscriptionChanged?(event: CommerceSubscriptionEvent): MaybePromise<void>
  /** Override the `active_plan` reported by /api/auth/status and /api/account/me. */
  resolveActivePlan?(input: ResolveActivePlanInput): MaybePromise<string | null>
  /** Merge app-specific fields (e.g. credits, usage quota, entitlements) into GET /api/account/me. */
  extendAccountMe?: (
    ctx: ExtendAccountMeContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>
}

export interface PaymentFactForwarderLike {
  forwardInBackground(
    ctx: EdgeExecutionContextLike | undefined | null,
    facts: readonly DashboardPaymentFact[],
  ): unknown
}

export interface CommerceAnalytics {
  /**
   * Build a first-party event insert statement. Commerce batches it with its own writes
   * (`signed_in`, `upgrade_intent`) and mirrors `payment_confirmed` / `payment_revoked`
   * into `first_party_events` from the webhook.
   */
  recordEvent(
    c: unknown,
    name: 'signed_in' | 'upgrade_intent',
    props: Record<string, unknown>,
    eventId: string,
    visitorId?: string,
  ): CommerceStatement
}

export interface AccountProfileRow {
  account: string
  email: string | null
  display_name: string | null
  company_name: string | null
  avatar_url: string | null
  created_at: number
  updated_at: number
}

export interface BillingOrderRow {
  id: string
  account: string
  plan: string
  provider: string
  amount_cents: number
  currency: string
  status: string
  created_at: number
}

export interface SubscriptionRow {
  subscription_id: string
  account: string
  customer_id: string | null
  price_id: string | null
  plan: string
  status: string
  current_period_end: string | null
  updated_at: string
}

export interface UpsertOAuthProfileInput {
  accountId: string
  email: string | null
  /** Always non-null string (defaults to `''` when OAuth provider omits `name`). */
  displayName: string
  avatarUrl: string | null
  nowMs: number
}

export interface UpsertBillingOrderInput {
  id: string
  accountId: string
  plan: string
  provider: string
  amountCents: number
  currency: string
  status: string
  createdAt: number
}

export interface UpdateBillingOrderStatusInput {
  id: string
  status: string
  fromStatus?: string
}

/**
 * Pluggable account / session / profile persistence interface.
 * Defaults to `createD1AccountStore(env.DB)` matching the standard AISaaS D1 schema.
 */
export interface CommerceAccountStore {
  getSession(tokenHash: string, nowMs: number): MaybePromise<CommerceSession | null>
  deleteSession(tokenHash: string): MaybePromise<void>
  hasAccount(accountId: string): MaybePromise<boolean>
  setPro(accountId: string, pro: boolean): MaybePromise<void>
  getProfile(accountId: string): MaybePromise<AccountProfileRow | null>
  upsertProfile(
    accountId: string,
    patch: {
      displayName: string | null
      companyName: string | null
      existing: AccountProfileRow | null
      nowMs: number
    },
  ): MaybePromise<AccountProfileRow>
  upsertOAuthProfile?(input: UpsertOAuthProfileInput): MaybePromise<void>
  listOrders(accountId: string): MaybePromise<BillingOrderRow[]>
  upsertBillingOrder?(input: UpsertBillingOrderInput): MaybePromise<void>
  updateBillingOrderStatus?(input: UpdateBillingOrderStatusInput): MaybePromise<void>
  getLatestSubscription(accountId: string): MaybePromise<SubscriptionRow | null>
}

export interface CommerceConfig {
  plans: readonly PlanDefinition[]
  /** Plan used when a request omits `plan` (default: first plan). */
  defaultPlan?: string
  /** Active payment provider (`'paddle' | 'stripe' | 'polar' | 'creem' | 'sandbox'`); auto-detected from env if omitted. */
  provider?: CommerceBillingDriver | ((env: CommerceEnv) => CommerceBillingDriver)
  /** Optional passwordless Email Magic Link / OTP auth adapter. */
  emailAuth?: CommerceEmailAuthAdapter | ((env: CommerceEnv) => CommerceEmailAuthAdapter | null)
  /** Fallback dashboard project id when `AISAAS_PROJECT_ID` is unset. */
  projectId?: string
  /** Reported as `billing` in /api/auth/status and /api/billing/config (default true). */
  billingEnabled?: boolean | ((env: CommerceEnv) => boolean)
  /** CSP applied to /api/billing/* responses (default Paddle + Stripe checkout CSP). */
  checkoutCsp?: string
  /** Map the raw worker bindings to commerce env (e.g. renamed secrets / DB binding). */
  resolveEnv?: (env: unknown) => CommerceEnv
  /** Override account/session/profile storage (default: `createD1AccountStore(env.DB)`). */
  accountStore?: CommerceAccountStore | ((env: CommerceEnv) => CommerceAccountStore | null)
  hooks?: CommerceHooks
  /** Override (or disable with `null`) dashboard payment-fact forwarding. Default: env-driven. */
  paymentFactForwarder?: ((env: CommerceEnv) => PaymentFactForwarderLike | null) | null
  analytics?: CommerceAnalytics
}

export type CommerceAuthProvider = 'google' | 'email' | 'qa_session' | 'local'

export interface CommerceSession {
  account: string
  pro: number
  auth_provider?: CommerceAuthProvider
}

export interface Commerce {
  readonly plans: readonly PlanDefinition[]
  register(app: CommerceApp): void
  handleAuthStatus(c: unknown): Promise<Response>
  handleAuthLogout(c: unknown): Promise<Response>
  handleBillingConfig(c: unknown): Promise<Response>
  getSession(c: unknown): Promise<CommerceSession | null>
  getAvailablePlans(env?: unknown): BillingPlanAvailability[]
  normalizePlan(raw?: string | null): string | null
  resolvePlanPriceId(env: unknown, rawPlan?: string | null): ResolvedPlanPrice | null
}

// ---------------------------------------------------------------------------
// Pure helpers (exported)
// ---------------------------------------------------------------------------

export const ACTIVE_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set(['active', 'trialing'])
export const TERMINAL_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set(['canceled', 'revoked'])

function nonEmpty(value?: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function sanitizeNextPath(raw?: string | null): string {
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return '/account'
  const trimmed = raw.trim()
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\')
  ) {
    return '/account'
  }
  const lower = trimmed.toLowerCase()
  if (
    lower === '/login' ||
    lower.startsWith('/login?') ||
    lower.startsWith('/login/') ||
    lower.startsWith('/login#')
  ) {
    return '/account'
  }
  try {
    const parsed = new URL(trimmed, 'https://a.invalid')
    if (parsed.origin !== 'https://a.invalid') return '/account'
    const parsedPath = parsed.pathname.toLowerCase()
    if (parsedPath === '/login' || parsedPath.startsWith('/login/')) return '/account'
  } catch {
    return '/account'
  }
  return trimmed
}

export type RuntimeEnvironment = TargetEnv | 'unknown'
export type ProviderEnvMode = 'production' | 'sandbox'

export interface ResolvedCommerceEnvironment {
  /** Normalized runtime env (`'local' | 'sandbox' | 'production' | 'unknown'`). */
  appEnv: RuntimeEnvironment
  /** Validated target env for Dashboard forwarding, or `null` when unknown or blocked by conflict. */
  targetEnv: TargetEnv | null
  /** Active payment provider used for env compatibility validation. */
  provider: CommerceBillingDriver
  /** Effective payment provider mode (`'production' | 'sandbox'`). */
  providerEnv: ProviderEnvMode
  /** Raw `ENVIRONMENT` value if provided. */
  rawAppEnv: string | null
  /** Raw explicit provider env override if provided. */
  rawProviderEnv: string | null
  /** True ONLY when `appEnv` is explicit `'sandbox'` or `'production'` and has NO provider/site env conflict. */
  remoteForwardingEnabled: boolean
  /** True when local/sandbox simulation endpoints are allowed (`'local'` or `'sandbox'` with no conflict). */
  localSimulationAllowed: boolean
  /** True when site env conflicts with payment provider env (e.g. `ENVIRONMENT=production` + `PADDLE_ENV=sandbox`). */
  hasConflict: boolean
  /** Explicit diagnostic messages for unknown/local env or provider/site env conflicts. */
  diagnostics: string[]
}

export function resolveTargetEnv(env?: string): RuntimeEnvironment {
  const normalized = typeof env === 'string' ? env.trim().toLowerCase() : ''
  return normalized === 'local' || normalized === 'sandbox' || normalized === 'production'
    ? normalized
    : 'unknown'
}

export function resolvePaddleEnv(env?: { PADDLE_ENV?: unknown; ENVIRONMENT?: unknown }): 'production' | 'sandbox' {
  const raw = typeof env?.PADDLE_ENV === 'string' ? env.PADDLE_ENV.trim().toLowerCase() : ''
  if (raw === 'sandbox') return 'sandbox'
  if (raw === 'production' || raw === 'live') return 'production'
  const appEnv = resolveTargetEnv(typeof env?.ENVIRONMENT === 'string' ? env.ENVIRONMENT : undefined)
  return appEnv === 'production' ? 'production' : 'sandbox'
}

function detectCommerceProviderForEnv(env?: CommerceEnv | Record<string, unknown>): CommerceBillingDriver {
  if (!env) return 'paddle'
  if (!nonEmpty(env.PADDLE_API_KEY)) {
    if (nonEmpty(env.STRIPE_SECRET_KEY)) return 'stripe'
    if (nonEmpty(env.POLAR_ACCESS_TOKEN)) return 'polar'
    if (nonEmpty(env.CREEM_API_KEY)) return 'creem'
  }
  return 'paddle'
}

function resolveProviderModeForEnv(
  env: CommerceEnv | Record<string, unknown> | undefined,
  provider: CommerceBillingDriver,
  appEnv: RuntimeEnvironment,
): { providerEnv: ProviderEnvMode; rawProviderEnv: string | null } {
  if (provider === 'sandbox') {
    return { providerEnv: 'sandbox', rawProviderEnv: 'sandbox' }
  }
  if (provider === 'stripe') {
    const sk = nonEmpty(env?.STRIPE_SECRET_KEY) ?? ''
    if (sk.startsWith('sk_live_') || sk.startsWith('rk_live_')) {
      return { providerEnv: 'production', rawProviderEnv: 'live' }
    }
    if (sk.startsWith('sk_test_') || sk.startsWith('rk_test_')) {
      return { providerEnv: 'sandbox', rawProviderEnv: 'test' }
    }
    return {
      providerEnv: appEnv === 'production' ? 'production' : 'sandbox',
      rawProviderEnv: null,
    }
  }
  if (provider === 'polar') {
    const raw = nonEmpty(env?.POLAR_ENV)?.toLowerCase() ?? null
    if (raw === 'sandbox' || raw === 'test') {
      return { providerEnv: 'sandbox', rawProviderEnv: raw }
    }
    if (raw === 'production' || raw === 'live') {
      return { providerEnv: 'production', rawProviderEnv: raw }
    }
    return {
      providerEnv: appEnv === 'production' ? 'production' : 'sandbox',
      rawProviderEnv: raw,
    }
  }
  if (provider === 'creem') {
    const raw = nonEmpty(env?.CREEM_ENV)?.toLowerCase() ?? null
    if (raw === 'sandbox' || raw === 'test') {
      return { providerEnv: 'sandbox', rawProviderEnv: raw }
    }
    if (raw === 'production' || raw === 'live') {
      return { providerEnv: 'production', rawProviderEnv: raw }
    }
    const key = nonEmpty(env?.CREEM_API_KEY) ?? ''
    if (key.startsWith('creem_test_')) {
      return { providerEnv: 'sandbox', rawProviderEnv: 'test' }
    }
    if (key.startsWith('creem_live_')) {
      return { providerEnv: 'production', rawProviderEnv: 'live' }
    }
    return {
      providerEnv: appEnv === 'production' ? 'production' : 'sandbox',
      rawProviderEnv: raw,
    }
  }
  // Default: paddle
  const raw = nonEmpty(env?.PADDLE_ENV)?.toLowerCase() ?? null
  return {
    providerEnv: resolvePaddleEnv(env as { PADDLE_ENV?: unknown; ENVIRONMENT?: unknown }),
    rawProviderEnv: raw,
  }
}

/**
 * Single validated runtime environment mapping for app environment, payment provider mode,
 * and remote Dashboard forwarding. Missing, empty, or unrecognized `ENVIRONMENT` values
 * (such as `'staging'`) NEVER default to `'production'` — they resolve to `'unknown'` and
 * disable remote forwarding. Conflicting site + provider environments (e.g.
 * `ENVIRONMENT=production` with `PADDLE_ENV=sandbox`) emit explicit diagnostics and block
 * formal remote forwarding.
 */
export function resolveRuntimeEnvironment(
  env?: CommerceEnv | Record<string, unknown>,
  providerOverride?: CommerceBillingDriver,
): ResolvedCommerceEnvironment {
  const rawAppEnv = nonEmpty(env?.ENVIRONMENT)
  const appEnv = resolveTargetEnv(rawAppEnv ?? undefined)
  const provider = providerOverride ?? detectCommerceProviderForEnv(env)
  const { providerEnv, rawProviderEnv } = resolveProviderModeForEnv(env, provider, appEnv)
  const diagnostics: string[] = []

  let hasConflict = false
  if (appEnv === 'production' && providerEnv === 'sandbox') {
    hasConflict = true
    diagnostics.push(
      `provider_env_conflict: site ENVIRONMENT=production conflicts with ${provider} provider_env=sandbox; remote forwarding disabled`,
    )
  } else if ((appEnv === 'sandbox' || appEnv === 'local') && providerEnv === 'production') {
    hasConflict = true
    diagnostics.push(
      `provider_env_conflict: site ENVIRONMENT=${appEnv} conflicts with ${provider} provider_env=production; remote forwarding disabled`,
    )
  }

  if (appEnv === 'unknown') {
    if (!rawAppEnv) {
      diagnostics.push('missing_environment: ENVIRONMENT is missing or empty; remote forwarding disabled')
    } else {
      diagnostics.push(
        `unrecognized_environment:${rawAppEnv}: remote forwarding disabled`,
      )
    }
  } else if (appEnv === 'local' && !hasConflict) {
    diagnostics.push('local_environment: remote forwarding disabled; local simulation enabled')
  }

  const targetEnv: TargetEnv | null =
    appEnv === 'unknown' || hasConflict ? null : appEnv
  const remoteForwardingEnabled =
    !hasConflict && (appEnv === 'sandbox' || appEnv === 'production')
  const localSimulationAllowed =
    !hasConflict && (appEnv === 'local' || appEnv === 'sandbox')

  return {
    appEnv,
    targetEnv,
    provider,
    providerEnv,
    rawAppEnv,
    rawProviderEnv,
    remoteForwardingEnabled,
    localSimulationAllowed,
    hasConflict,
    diagnostics,
  }
}

export interface DerivedBillingIntervalInfo {
  plan_mode: DashboardPaymentFactPlanMode
  billing_interval?: DashboardPaymentFactInterval
  billing_interval_months: number | null
}

export interface DeriveBillingIntervalInput {
  isSubscription: boolean
  planDef?: PlanDefinition | null
  planId?: string | null
  billingCycle?: { interval?: unknown; frequency?: unknown } | null
  periodStartsAt?: string | number | null
  periodEndsAt?: string | number | null
  rawInterval?: string | null
  rawIntervalCount?: number | null
}

function parseTimestampMs(raw?: string | number | null): number | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const ms = Date.parse(raw.trim())
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

function parseRecurringIntervalToken(
  rawInterval?: unknown,
  rawCount?: unknown,
): { billing_interval: DashboardPaymentFactInterval; billing_interval_months: number | null } | null {
  if (typeof rawInterval !== 'string') return null
  const token = rawInterval.trim().toLowerCase()
  if (!token) return null
  const parsedCount =
    typeof rawCount === 'number' && Number.isInteger(rawCount) && rawCount > 0
      ? rawCount
      : typeof rawCount === 'string' && /^\d+$/.test(rawCount.trim())
        ? Number.parseInt(rawCount.trim(), 10)
        : 1
  const count = parsedCount > 0 ? parsedCount : 1

  if (
    token === 'year' ||
    token === 'yearly' ||
    token === 'annual' ||
    token === 'annually' ||
    token === 'every-year' ||
    token === 'every_year'
  ) {
    return { billing_interval: 'year', billing_interval_months: 12 * count }
  }
  if (
    token === 'every-6-months' ||
    token === 'every_6_months' ||
    token === 'semiannual' ||
    token === 'semi_annual' ||
    token === 'semi-annual'
  ) {
    return { billing_interval: 'month', billing_interval_months: 6 * count }
  }
  if (
    token === 'every-3-months' ||
    token === 'every_3_months' ||
    token === 'quarter' ||
    token === 'quarterly'
  ) {
    return { billing_interval: 'month', billing_interval_months: 3 * count }
  }
  if (
    token === 'month' ||
    token === 'monthly' ||
    token === 'every-month' ||
    token === 'every_month'
  ) {
    const months = count
    return {
      billing_interval: months % 12 === 0 ? 'year' : 'month',
      billing_interval_months: months,
    }
  }
  if (token === 'week' || token === 'weekly' || token === 'every-week' || token === 'every_week') {
    return { billing_interval: 'week', billing_interval_months: null }
  }
  return null
}

/**
 * Derive explicit `plan_mode`, `billing_interval`, and `billing_interval_months` from
 * provider billing cycle, explicit billing period date bounds, or plan definition —
 * preventing annual ($120) or multi-month subscriptions from silently defaulting to 1-month MRR,
 * and keeping one-time payments (`plan_mode: 'one_time'`) free of `billing_interval_months`.
 */
export function deriveBillingIntervalInfo(
  input: DeriveBillingIntervalInput,
): DerivedBillingIntervalInfo {
  if (!input.isSubscription) {
    return {
      plan_mode: 'one_time',
      billing_interval: 'one_time',
      billing_interval_months: null,
    }
  }

  // 1. Explicit provider recurring cycle (`billing_cycle`, Stripe `recurring`, Polar/Creem interval)
  const fromCycle =
    parseRecurringIntervalToken(input.billingCycle?.interval, input.billingCycle?.frequency) ??
    parseRecurringIntervalToken(input.rawInterval, input.rawIntervalCount)
  if (fromCycle) {
    return {
      plan_mode: 'subscription',
      billing_interval: fromCycle.billing_interval,
      billing_interval_months: fromCycle.billing_interval_months,
    }
  }

  // 2. Explicit billing period date span (`starts_at` -> `ends_at`)
  const startMs = parseTimestampMs(input.periodStartsAt)
  const endMs = parseTimestampMs(input.periodEndsAt)
  if (startMs !== null && endMs !== null && endMs > startMs) {
    const days = (endMs - startMs) / 86_400_000
    if (days >= 5 && days <= 9) {
      return {
        plan_mode: 'subscription',
        billing_interval: 'week',
        billing_interval_months: null,
      }
    }
    const startDate = new Date(startMs)
    const endDate = new Date(endMs)
    const calMonths =
      (endDate.getUTCFullYear() - startDate.getUTCFullYear()) * 12 +
      (endDate.getUTCMonth() - startDate.getUTCMonth())
    const dayDelta = Math.abs(endDate.getUTCDate() - startDate.getUTCDate())
    if (calMonths >= 1 && dayDelta <= 4) {
      return {
        plan_mode: 'subscription',
        billing_interval: calMonths % 12 === 0 ? 'year' : 'month',
        billing_interval_months: calMonths,
      }
    }
    if (days >= 27) {
      const approxMonths = Math.max(1, Math.round(days / 30.4375))
      return {
        plan_mode: 'subscription',
        billing_interval: approxMonths % 12 === 0 ? 'year' : 'month',
        billing_interval_months: approxMonths,
      }
    }
  }

  // 3. Explicit PlanDefinition interval / billingIntervalMonths
  if (
    typeof input.planDef?.billingIntervalMonths === 'number' &&
    Number.isInteger(input.planDef.billingIntervalMonths) &&
    input.planDef.billingIntervalMonths > 0
  ) {
    const months = input.planDef.billingIntervalMonths
    return {
      plan_mode: 'subscription',
      billing_interval: months % 12 === 0 ? 'year' : 'month',
      billing_interval_months: months,
    }
  }
  if (input.planDef?.interval === 'year') {
    return { plan_mode: 'subscription', billing_interval: 'year', billing_interval_months: 12 }
  }
  if (input.planDef?.interval === 'month') {
    return { plan_mode: 'subscription', billing_interval: 'month', billing_interval_months: 1 }
  }

  // 4. Plan ID naming hint
  const planHint = (input.planId ?? input.planDef?.id ?? '').toLowerCase()
  if (/(?:annual|yearly|_year\b|\b12m\b)/.test(planHint)) {
    return { plan_mode: 'subscription', billing_interval: 'year', billing_interval_months: 12 }
  }
  if (/(?:semi[-_]?annual|\b6m\b)/.test(planHint)) {
    return { plan_mode: 'subscription', billing_interval: 'month', billing_interval_months: 6 }
  }
  if (/(?:quarter|\b3m\b)/.test(planHint)) {
    return { plan_mode: 'subscription', billing_interval: 'month', billing_interval_months: 3 }
  }
  if (/(?:monthly|_month\b|\b1m\b)/.test(planHint)) {
    return { plan_mode: 'subscription', billing_interval: 'month', billing_interval_months: 1 }
  }

  // 5. Subscription PlanDefinition with omitted interval defaults to month per PlanDefinition contract
  if (input.planDef?.mode === 'subscription') {
    return { plan_mode: 'subscription', billing_interval: 'month', billing_interval_months: 1 }
  }

  // 6. Unknown subscription interval: never silently default to 1 month
  return {
    plan_mode: 'subscription',
    billing_interval: undefined,
    billing_interval_months: null,
  }
}

export function normalizeEventTimestamp(raw: string): string {
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : raw
}

export function compareEventTimestamps(incoming: string, existing: string): number {
  const incomingMs = Date.parse(incoming)
  const existingMs = Date.parse(existing)
  if (Number.isFinite(incomingMs) && Number.isFinite(existingMs)) {
    return incomingMs !== existingMs ? incomingMs - existingMs : 0
  }
  return incoming.localeCompare(existing)
}

/**
 * Monotonic subscription guard: older events are stale; at equal timestamps a terminal /
 * restrictive status wins over an active / less-restrictive one.
 */
export function isStaleSubscriptionTransition(
  existingStatus: string,
  existingUpdatedAt: string,
  incomingStatus: string,
  incomingUpdatedAt: string,
): boolean {
  const cmp = compareEventTimestamps(incomingUpdatedAt, existingUpdatedAt)
  if (cmp < 0) return true
  if (cmp > 0) return false
  if (
    TERMINAL_SUBSCRIPTION_STATUSES.has(existingStatus) &&
    !TERMINAL_SUBSCRIPTION_STATUSES.has(incomingStatus)
  ) {
    return true
  }
  if (existingStatus === 'canceled' && incomingStatus !== 'canceled') return true
  if (
    !ACTIVE_SUBSCRIPTION_STATUSES.has(existingStatus) &&
    ACTIVE_SUBSCRIPTION_STATUSES.has(incomingStatus)
  ) {
    return true
  }
  return false
}

export function resolveSubscriptionStatus(eventType: string, rawStatus?: string): string {
  if (eventType === 'subscription.canceled') return 'canceled'
  if (eventType === 'subscription.past_due') return 'past_due'
  if (eventType === 'subscription.paused') return 'paused'
  if (eventType === 'subscription.trialing') return 'trialing'
  return nonEmpty(rawStatus)?.toLowerCase() ?? 'active'
}

function maxEventTimestamp(a: string | null | undefined, b: string): string {
  const nb = normalizeEventTimestamp(b)
  if (!a) return nb
  const na = normalizeEventTimestamp(a)
  return compareEventTimestamps(nb, na) >= 0 ? nb : na
}

const moneySchema = z.union([z.string(), z.number()]).optional()
const totalsSchema = z
  .object({
    total: moneySchema,
    fee: moneySchema,
    currency_code: z.string().optional(),
  })
  .optional()
const periodSchema = z
  .object({ starts_at: z.string().optional(), ends_at: z.string().optional() })
  .nullable()
  .optional()

export const paddleWebhookEventSchema = z.object({
  event_id: z.string().min(1),
  event_type: z.string(),
  occurred_at: z.string(),
  data: z.object({
    id: z.string(),
    transaction_id: z.string().optional(),
    subscription_id: z.string().nullable().optional(),
    customer_id: z.string().nullable().optional(),
    price_id: z.string().nullable().optional(),
    status: z.string().optional(),
    action: z.string().optional(),
    type: z.string().optional(),
    origin: z.string().optional(),
    currency_code: z.string().optional(),
    custom_data: z.record(z.unknown()).nullable().optional(),
    current_billing_period: periodSchema,
    billing_period: periodSchema,
    details: z.object({ totals: totalsSchema }).optional(),
    totals: totalsSchema,
    payout_totals: totalsSchema,
    items: z
      .array(
        z.object({
          price_id: z.string().nullable().optional(),
          type: z.string().optional(),
          amount: moneySchema,
          totals: z.object({ total: moneySchema }).optional(),
          price: z
            .object({ id: z.string(), billing_cycle: z.unknown().nullable().optional() })
            .optional(),
        }),
      )
      .optional(),
  }),
})

export type PaddleWebhookEventData = z.infer<typeof paddleWebhookEventSchema>['data']

export function extractWebhookPriceIds(data: PaddleWebhookEventData): string[] {
  const ids = new Set<string>()
  const topLevel = nonEmpty(data.price_id)
  if (topLevel) ids.add(topLevel)
  for (const item of data.items ?? []) {
    const nested = nonEmpty(item.price?.id)
    if (nested) ids.add(nested)
    const direct = nonEmpty(item.price_id)
    if (direct) ids.add(direct)
  }
  return Array.from(ids)
}

function parseMinorUnitsCents(raw?: string | number | null): number | null {
  return parseMinorUnitsInt(raw)
}

function isPayoutTotalsCurrencyCompatible(
  payoutCurrencyCode: string | null | undefined,
  transactionCurrency: string | null | undefined,
): boolean {
  const payoutCurrency = nonEmpty(payoutCurrencyCode)?.toUpperCase()
  if (!payoutCurrency) return true
  const txCurrency = nonEmpty(transactionCurrency)?.toUpperCase()
  return Boolean(txCurrency && payoutCurrency === txCurrency)
}

export function extractRefundAmountCents(
  data: PaddleWebhookEventData,
  expectedCurrency?: string | null,
): number | null {
  const effectiveCurrency = nonEmpty(data.currency_code) ?? nonEmpty(expectedCurrency)
  const payoutCompatible = isPayoutTotalsCurrencyCompatible(
    data.payout_totals?.currency_code,
    effectiveCurrency,
  )
  const topLevel = parseMinorUnitsCents(
    data.details?.totals?.total ??
      data.totals?.total ??
      (payoutCompatible ? data.payout_totals?.total : undefined),
  )
  if (topLevel !== null && topLevel > 0) return topLevel
  if (data.items && data.items.length > 0) {
    let sum = 0
    let found = false
    for (const item of data.items) {
      const itemCents = parseMinorUnitsCents(item.totals?.total ?? item.amount)
      if (itemCents !== null && itemCents > 0) {
        sum += itemCents
        found = true
      }
    }
    if (found) return sum
  }
  return null
}

export function isPartialRefundWebhook(
  data: PaddleWebhookEventData,
  orderAmountCents: number | null,
  expectedCurrency?: string | null,
): boolean {
  if (data.action === 'chargeback') return false
  const refundCents = extractRefundAmountCents(data, expectedCurrency)
  const coversOrder =
    orderAmountCents !== null &&
    orderAmountCents > 0 &&
    refundCents !== null &&
    refundCents >= orderAmountCents
  const explicitType = nonEmpty(data.type)?.toLowerCase()
  if (explicitType === 'full') return false
  if (explicitType === 'partial') return !coversOrder
  if (
    orderAmountCents !== null &&
    orderAmountCents > 0 &&
    refundCents !== null &&
    refundCents > 0 &&
    refundCents < orderAmountCents
  ) {
    return true
  }
  const itemTypes = (data.items ?? [])
    .map((item) => nonEmpty(item.type)?.toLowerCase())
    .filter((t): t is string => Boolean(t))
  return itemTypes.length > 0 && itemTypes.every((t) => t === 'partial') && !coversOrder
}

export function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function safeHttpsCheckoutUrl(raw?: string | null): string | null {
  const trimmed = nonEmpty(raw)
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' ? parsed.toString() : null
  } catch {
    return null
  }
}

export function isTrustedPaddleCheckoutUrl(raw?: string | null): boolean {
  const safeUrl = safeHttpsCheckoutUrl(raw)
  if (!safeUrl) return false
  try {
    const host = new URL(safeUrl).hostname.toLowerCase()
    return host === 'paddle.com' || host.endsWith('.paddle.com')
  } catch {
    return false
  }
}

export function redactPaddleSecrets(
  raw: string,
  secrets: ReadonlyArray<string | undefined>,
): string {
  let out = raw
  for (const secret of secrets) {
    const trimmed = nonEmpty(secret)
    if (trimmed && trimmed.length >= 6) out = out.split(trimmed).join('[REDACTED]')
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
  out = out.replace(
    /\b(?:pdl_[A-Za-z0-9._-]{6,}|apikey_[A-Za-z0-9._-]+|whsec_[A-Za-z0-9._-]+|sk_(?:live|test)_[A-Za-z0-9._-]+|(?:test|live)_[A-Za-z0-9_-]{8,})\b/g,
    '[REDACTED]',
  )
  // eslint-disable-next-line no-control-regex
  return out.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function sanitizePaddleCode(raw: unknown, secrets: ReadonlyArray<string | undefined>): string | null {
  if (typeof raw !== 'string') return null
  const redacted = redactPaddleSecrets(raw, secrets)
  if (!redacted || redacted.includes('[REDACTED]')) return null
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(redacted)) return null
  return redacted
}

function sanitizePaddleDetail(
  raw: unknown,
  secrets: ReadonlyArray<string | undefined>,
  maxLen = 200,
): string | null {
  if (typeof raw !== 'string') return null
  const redacted = redactPaddleSecrets(raw, secrets)
  if (!redacted) return null
  if (redacted.length <= maxLen) return redacted
  return redacted.slice(0, maxLen - 1).trimEnd() + '…'
}

export interface SanitizedPaddleError {
  code: string | null
  type: string | null
  detail: string | null
  fieldHints: string | null
}

export function parseSanitizedPaddleError(
  rawBody: string,
  secrets: ReadonlyArray<string | undefined> = [],
): SanitizedPaddleError {
  let parsed: unknown = null
  if (rawBody.trim().length > 0) {
    try {
      parsed = JSON.parse(rawBody)
    } catch {
      parsed = null
    }
  }
  if (parsed && typeof parsed === 'object') {
    const errVal = (parsed as Record<string, unknown>).error
    if (errVal && typeof errVal === 'object') {
      const errObj = errVal as Record<string, unknown>
      const code = sanitizePaddleCode(errObj.code, secrets)
      const type = sanitizePaddleCode(errObj.type, secrets)
      const fieldParts: string[] = []
      if (Array.isArray(errObj.errors)) {
        for (const item of errObj.errors.slice(0, 3)) {
          if (item && typeof item === 'object') {
            const itemObj = item as Record<string, unknown>
            const f = typeof itemObj.field === 'string' ? itemObj.field : ''
            const m =
              typeof itemObj.message === 'string'
                ? itemObj.message
                : typeof itemObj.detail === 'string'
                  ? itemObj.detail
                  : ''
            if (f && m) fieldParts.push(`${f}: ${m}`)
            else if (m) fieldParts.push(m)
            else if (f) fieldParts.push(f)
          }
        }
      }
      const fieldHints =
        fieldParts.length > 0 ? sanitizePaddleDetail(fieldParts.join('; '), secrets, 200) : null
      const rawDetail =
        typeof errObj.detail === 'string'
          ? errObj.detail
          : typeof errObj.message === 'string'
            ? errObj.message
            : null
      const detail = sanitizePaddleDetail(rawDetail, secrets, 200) ?? fieldHints
      return { code, type, detail, fieldHints }
    }
    if (typeof errVal === 'string') {
      return { code: null, type: null, detail: sanitizePaddleDetail(errVal, secrets, 200), fieldHints: null }
    }
  }
  const trimmed = rawBody.trim()
  if (trimmed.length > 0 && !/<html|<!doctype/i.test(trimmed)) {
    return { code: null, type: null, detail: sanitizePaddleDetail(trimmed, secrets, 160), fieldHints: null }
  }
  return { code: null, type: null, detail: null, fieldHints: null }
}

export function isUnapprovedCheckoutDomainError(status: number, err: SanitizedPaddleError): boolean {
  if (status !== 400) return false
  if (err.code === 'transaction_checkout_url_domain_is_not_approved') return true
  const combined = [err.detail ?? '', err.fieldHints ?? ''].join(' ').trim()
  if (!combined) return false
  return (
    /checkout\.url/i.test(combined) ||
    /domain\s+(?:is\s+)?not\s+approved/i.test(combined) ||
    /unapproved\s+(?:checkout\s+)?domain/i.test(combined)
  )
}

export function isSandboxRehearsalAllowed(env: { ENVIRONMENT?: unknown }): boolean {
  if (env.ENVIRONMENT === 'production') return false
  return env.ENVIRONMENT === 'sandbox' || env.ENVIRONMENT === 'local'
}

export interface PolarCustomerPortalSessionOptions {
  accessToken: string
  customerId: string
  sandbox?: boolean
  fetchImpl?: typeof fetch
}

/**
 * Create a Polar.sh Customer Portal session URL via `POST /v1/customer-sessions/`.
 * Wraps `globalThis.fetch` safely for Cloudflare `workerd`.
 */
export async function createPolarCustomerPortalSession(
  options: PolarCustomerPortalSessionOptions,
): Promise<{ ok: true; url: string; raw: Record<string, unknown> } | { ok: false; status: number; detail: string | null }> {
  const baseUrl = options.sandbox ? 'https://sandbox-api.polar.sh' : 'https://api.polar.sh'
  const rawFetch = options.fetchImpl
  const fetchFn: typeof fetch =
    rawFetch && rawFetch !== globalThis.fetch ? rawFetch : workerdFetch
  const res = await fetchFn(`${baseUrl}/v1/customer-sessions/`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + options.accessToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ customer_id: options.customerId }),
  })
  const rawText = await res.text()
  let parsedJson: Record<string, unknown> | null = null
  try {
    parsedJson = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null
  } catch {
    parsedJson = null
  }
  const rawUrl =
    (typeof parsedJson?.customer_portal_url === 'string' ? parsedJson.customer_portal_url : null) ??
    (typeof parsedJson?.url === 'string' ? parsedJson.url : null)
  const portalUrl = safeHttpsCheckoutUrl(rawUrl)
  if (!res.ok || !portalUrl) {
    return {
      ok: false,
      status: res.status,
      detail: sanitizePaddleDetail(parsedJson?.detail ?? rawText, [options.accessToken], 200),
    }
  }
  return { ok: true, url: portalUrl, raw: parsedJson ?? {} }
}

const SUBSCRIPTION_DDL = [
  `CREATE TABLE IF NOT EXISTS paddle_orders (
      transaction_id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      price_id TEXT NOT NULL,
      status TEXT NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_paddle_orders_account
      ON paddle_orders (account, status)`,
  `CREATE TABLE IF NOT EXISTS paddle_events (
      event_id TEXT PRIMARY KEY,
      transaction_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS stripe_webhook_events (
      event_id TEXT PRIMARY KEY,
      entity_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS polar_webhook_events (
      event_id TEXT PRIMARY KEY,
      entity_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS creem_webhook_events (
      event_id TEXT PRIMARY KEY,
      entity_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS commerce_order_refunds (
      order_id TEXT PRIMARY KEY,
      refunded_cents INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS auth_email_challenges (
      challenge_id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      code_hash TEXT NOT NULL,
      next_path TEXT NOT NULL DEFAULT '/account',
      visitor_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      created_at INTEGER NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_auth_email_challenges_email
      ON auth_email_challenges (email, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS auth_session_meta (
      session_id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      auth_provider TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS paddle_subscriptions (
      subscription_id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      customer_id TEXT,
      price_id TEXT,
      plan TEXT NOT NULL DEFAULT 'pro_monthly',
      status TEXT NOT NULL,
      current_period_end TEXT,
      updated_at TEXT NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_paddle_subscriptions_account
      ON paddle_subscriptions (account, status)`,
  `CREATE INDEX IF NOT EXISTS idx_paddle_subscriptions_customer
      ON paddle_subscriptions (customer_id)`,
  `CREATE TABLE IF NOT EXISTS paddle_customers (
      customer_id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_paddle_customers_account
      ON paddle_customers (account)`,
  `CREATE TABLE IF NOT EXISTS paddle_order_meta (
      transaction_id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      plan TEXT NOT NULL,
      subscription_id TEXT,
      customer_id TEXT,
      updated_at TEXT NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_paddle_order_meta_account
      ON paddle_order_meta (account, plan)`,
  `CREATE INDEX IF NOT EXISTS idx_paddle_order_meta_subscription
      ON paddle_order_meta (subscription_id)`,
  `CREATE TABLE IF NOT EXISTS paddle_webhook_events (
      event_id TEXT PRIMARY KEY,
      entity_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    )`,
]

const ensuredSubscriptionDbs = new WeakSet<object>()

/** Idempotently create the subscription tables (no-op on read-only / minimal mock DBs). */
export async function ensureCommerceSchema(db?: CommerceDb): Promise<void> {
  if (!db || ensuredSubscriptionDbs.has(db as object)) return
  try {
    for (const sql of SUBSCRIPTION_DDL) await db.prepare(sql).bind().run()
    ensuredSubscriptionDbs.add(db as object)
  } catch {
    // Ignore on read-only or minimal mock DB instances
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const SUBSCRIPTION_COLUMNS =
  'subscription_id, account, customer_id, price_id, plan, status, current_period_end, updated_at'

const warnedLegacyBillingOrdersDbs = new WeakSet<object>()

function isOnConflictMissingConstraintError(err: unknown): boolean {
  const parts: string[] = []
  if (err instanceof Error) {
    parts.push(err.message)
    const cause = (err as { cause?: unknown }).cause
    if (cause instanceof Error) parts.push(cause.message)
    else if (typeof cause === 'string') parts.push(cause)
  } else {
    parts.push(String(err))
  }
  return /ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint/i.test(
    parts.join(' '),
  )
}

/** Default D1-backed account store matching the AISaaS `accounts`/`sessions`/`account_profiles`/`billing_orders`/`paddle_subscriptions` schema. */
export function createD1AccountStore(db: CommerceDb): CommerceAccountStore {
  return {
    async getSession(tokenHash, nowMs) {
      return first<CommerceSession>(
        db
          .prepare(
            'SELECT account, pro FROM sessions JOIN accounts ON accounts.id=sessions.account WHERE sessions.id=? AND sessions.expires>?',
          )
          .bind(tokenHash, nowMs),
      )
    },
    async deleteSession(tokenHash) {
      await db.prepare('DELETE FROM sessions WHERE id=?').bind(tokenHash).run()
    },
    async hasAccount(accountId) {
      return Boolean(await first<{ id: string }>(db.prepare('SELECT id FROM accounts WHERE id=?').bind(accountId)))
    },
    async setPro(accountId, pro) {
      await db.prepare('UPDATE accounts SET pro=? WHERE id=?').bind(pro ? 1 : 0, accountId).run()
    },
    async getProfile(accountId) {
      try {
        return await first<AccountProfileRow>(
          db
            .prepare(
              'SELECT account, email, display_name, company_name, avatar_url, created_at, updated_at FROM account_profiles WHERE account=?',
            )
            .bind(accountId),
        )
      } catch {
        return null
      }
    },
    async upsertProfile(accountId, { displayName, companyName, existing, nowMs }) {
      const safeDisplayName = displayName ?? ''
      await db
        .prepare(
          `INSERT INTO account_profiles (account, email, display_name, company_name, avatar_url, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(account) DO UPDATE SET
             display_name = excluded.display_name,
             company_name = excluded.company_name,
             updated_at = excluded.updated_at`,
        )
        .bind(
          accountId,
          existing?.email ?? null,
          safeDisplayName,
          companyName,
          existing?.avatar_url ?? null,
          existing?.created_at ?? nowMs,
          nowMs,
        )
        .run()
      const updated = await this.getProfile(accountId)
      return (
        updated ?? {
          account: accountId,
          email: existing?.email ?? null,
          display_name: safeDisplayName,
          company_name: companyName,
          avatar_url: existing?.avatar_url ?? null,
          created_at: existing?.created_at ?? nowMs,
          updated_at: nowMs,
        }
      )
    },
    async upsertOAuthProfile({ accountId, email, displayName, avatarUrl, nowMs }) {
      const safeDisplayName = displayName ?? ''
      await db
        .prepare(
          `INSERT INTO account_profiles (account, email, display_name, avatar_url, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(account) DO UPDATE SET
             email = COALESCE(excluded.email, account_profiles.email),
             display_name = COALESCE(NULLIF(account_profiles.display_name, ''), NULLIF(excluded.display_name, ''), account_profiles.display_name, ''),
             avatar_url = COALESCE(excluded.avatar_url, account_profiles.avatar_url),
             updated_at = excluded.updated_at`,
        )
        .bind(accountId, email ?? null, safeDisplayName, avatarUrl ?? null, nowMs, nowMs)
        .run()
    },
    async listOrders(accountId) {
      try {
        const stmt = db
          .prepare(
            'SELECT id, account, plan, provider, amount_cents, currency, status, created_at FROM billing_orders WHERE account=? ORDER BY created_at DESC, rowid DESC LIMIT 50',
          )
          .bind(accountId)
        if (typeof stmt.all !== 'function') return []
        return await all<BillingOrderRow>(stmt)
      } catch {
        return []
      }
    },
    async upsertBillingOrder({ id, accountId, plan, provider, amountCents, currency, status, createdAt }) {
      try {
        await db
          .prepare(
            `INSERT INTO billing_orders (id, account, plan, provider, amount_cents, currency, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               plan = excluded.plan,
               provider = excluded.provider,
               amount_cents = CASE WHEN excluded.amount_cents > 0 THEN excluded.amount_cents ELSE billing_orders.amount_cents END,
               currency = COALESCE(NULLIF(excluded.currency, ''), billing_orders.currency),
               status = excluded.status`,
          )
          .bind(id, accountId, plan, provider, amountCents, currency, status, createdAt)
          .run()
      } catch (err) {
        if (!isOnConflictMissingConstraintError(err)) {
          throw err
        }
        if (!warnedLegacyBillingOrdersDbs.has(db as object)) {
          warnedLegacyBillingOrdersDbs.add(db as object)
          console.warn(
            '[aisaas/commerce] billing_orders lacks a PRIMARY KEY or UNIQUE constraint on (id); falling back to SELECT+UPDATE/INSERT. Add a UNIQUE INDEX: CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_orders_id ON billing_orders(id);',
          )
        }
        const existing = await first<Record<string, unknown>>(
          db.prepare('SELECT 1 FROM billing_orders WHERE id = ?').bind(id),
        )
        if (existing) {
          await db
            .prepare(
              `UPDATE billing_orders SET
                 plan = ?,
                 provider = ?,
                 amount_cents = CASE WHEN ? > 0 THEN ? ELSE amount_cents END,
                 currency = COALESCE(NULLIF(?, ''), currency),
                 status = ?
               WHERE id = ?`,
            )
            .bind(plan, provider, amountCents, amountCents, currency, status, id)
            .run()
        } else {
          await db
            .prepare(
              `INSERT INTO billing_orders (id, account, plan, provider, amount_cents, currency, status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(id, accountId, plan, provider, amountCents, currency, status, createdAt)
            .run()
        }
      }
    },
    async updateBillingOrderStatus({ id, status, fromStatus }) {
      if (fromStatus) {
        await db
          .prepare('UPDATE billing_orders SET status=? WHERE id=? AND status=?')
          .bind(status, id, fromStatus)
          .run()
      } else {
        await db
          .prepare('UPDATE billing_orders SET status=? WHERE id=?')
          .bind(status, id)
          .run()
      }
    },
    async getLatestSubscription(accountId) {
      try {
        return await first<SubscriptionRow>(
          db
            .prepare(
              `SELECT ${SUBSCRIPTION_COLUMNS} FROM paddle_subscriptions WHERE account=? ORDER BY updated_at DESC LIMIT 1`,
            )
            .bind(accountId),
        )
      } catch {
        return null
      }
    },
  }
}

const SUBSCRIPTION_WEBHOOK_EVENTS = new Set([
  'subscription.created',
  'subscription.activated',
  'subscription.trialing',
  'subscription.updated',
  'subscription.canceled',
  'subscription.past_due',
  'subscription.paused',
  'subscription.resumed',
])

const cookieOptions = { path: '/', secure: true, httpOnly: true, sameSite: 'Lax' } as const
const OAUTH_CALLBACK_PATH = '/api/auth/google/callback'
const EMAIL_VERIFY_PATH = '/api/auth/email/verify'
const AFFILIATE_COOKIE_NAME = 'aisaas_ref'
const AFFILIATE_PARAM_RE = /^[a-zA-Z0-9._-]{1,64}$/

function extractRunChanges(res: unknown): number | null {
  if (!res || typeof res !== 'object') return null
  const r = res as {
    changes?: number | bigint
    meta?: { changes?: number | bigint }
    rowsAffected?: number | bigint
  }
  if (r.meta && (typeof r.meta.changes === 'number' || typeof r.meta.changes === 'bigint')) {
    return Number(r.meta.changes)
  }
  if (typeof r.changes === 'number' || typeof r.changes === 'bigint') {
    return Number(r.changes)
  }
  if (typeof r.rowsAffected === 'number' || typeof r.rowsAffected === 'bigint') {
    return Number(r.rowsAffected)
  }
  return null
}

async function claimUniqueWebhookEvent(
  db: CommerceDb,
  sql: string,
  params: readonly unknown[],
  checkSql: string,
  eventId: string,
): Promise<boolean> {
  const preSeen = await first(db.prepare(checkSql).bind(eventId))
  if (preSeen) return false
  const runRes = await db.prepare(sql).bind(...params).run()
  const changes = extractRunChanges(runRes)
  if (changes !== null) {
    return changes === 1
  }
  return true
}

function isLocalHttpLoopback(c: CommerceContext, env: CommerceEnv): boolean {
  try {
    const parsed = new URL(c.req.url)
    return (
      env.ENVIRONMENT === 'local' &&
      parsed.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname)
    )
  } catch {
    return false
  }
}

function sessionCookieOpts(c: CommerceContext, env: CommerceEnv, maxAge = 86400): CookieOpts {
  const localHttp = isLocalHttpLoopback(c, env)
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: !localHttp && c.req.url.startsWith('https:'),
    maxAge,
  }
}

function oauthStateCookieSpec(
  c: CommerceContext,
  env: CommerceEnv,
  baseName: 'oauth' | 'oauth-next' | 'visit' | 'oauth-utm',
): { name: string; opts: CookieOpts } {
  const localHttp = isLocalHttpLoopback(c, env)
  return {
    name: localHttp ? `mp_${baseName.replace(/-/g, '_')}` : `__Host-${baseName}`,
    opts: {
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
      secure: !localHttp,
      maxAge: 600,
    },
  }
}

function sanitizeAffiliateRef(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return AFFILIATE_PARAM_RE.test(trimmed) ? trimmed : null
}

function readAndCaptureAffiliateRef(c: CommerceContext): string | null {
  const fromQuery = sanitizeAffiliateRef(c.req.query('via') ?? c.req.query('ref'))
  if (fromQuery) {
    setCookie(c, AFFILIATE_COOKIE_NAME, fromQuery, {
      path: '/',
      sameSite: 'Lax',
      secure: c.req.url.startsWith('https:'),
      maxAge: 30 * 86400,
    })
    return fromQuery
  }
  return sanitizeAffiliateRef(getCookie(c, AFFILIATE_COOKIE_NAME))
}

async function first<T>(stmt: CommerceStatement): Promise<T | null> {
  return ((await stmt.first<T>()) as T | null | undefined) ?? null
}

async function all<T>(stmt: CommerceStatement): Promise<T[]> {
  const { results } = (await (stmt.all as () => unknown)()) as { results: unknown[] }
  return results as T[]
}

function getCookie(c: CommerceContext, name: string): string | undefined {
  const value = parseCookies(c.req.header('cookie') ?? null)[name]
  if (value === undefined) return undefined
  if (!value.includes('%')) return value
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

interface CookieOpts {
  path?: string
  secure?: boolean
  httpOnly?: boolean
  sameSite?: 'Lax' | 'Strict' | 'None'
  maxAge?: number
}

function setCookie(c: CommerceContext, name: string, value: string, opts: CookieOpts): void {
  const parts = [`${name}=${encodeURIComponent(value)}`]
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(opts.maxAge)}`)
  if (opts.path) parts.push(`Path=${opts.path}`)
  if (opts.httpOnly) parts.push('HttpOnly')
  if (opts.secure) parts.push('Secure')
  if (opts.sameSite) parts.push(`SameSite=${opts.sameSite}`)
  c.header('Set-Cookie', parts.join('; '), { append: true })
}

function deleteCookie(c: CommerceContext, name: string, opts: CookieOpts): void {
  setCookie(c, name, '', { ...opts, maxAge: 0 })
}

const NAV_AUTH_HINT_COOKIE = 'mp_ui'

function setNavAuthHintCookie(
  c: CommerceContext,
  displayName: string,
  pro: boolean,
  maxAge = 86400,
): void {
  const payload = JSON.stringify({
    n: (displayName || 'Account').slice(0, 60),
    p: pro ? 1 : 0,
  })
  setCookie(c, NAV_AUTH_HINT_COOKIE, payload, {
    path: '/',
    sameSite: 'Lax',
    secure: c.req.url.startsWith('https:'),
    maxAge,
  })
}

function clearNavAuthHintCookie(c: CommerceContext): void {
  deleteCookie(c, NAV_AUTH_HINT_COOKIE, {
    path: '/',
    sameSite: 'Lax',
    secure: c.req.url.startsWith('https:'),
  })
}

function parseNavAuthHintCookie(raw: string | undefined): { n: string; p: number } | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as { n?: unknown; p?: unknown }
    if (typeof parsed !== 'object' || parsed === null) return null
    if (typeof parsed.n !== 'string' || (parsed.p !== 0 && parsed.p !== 1)) return null
    return { n: parsed.n, p: parsed.p }
  } catch {
    return null
  }
}

function checkSameOriginCsrf(c: CommerceContext): Response | null {
  const expectedOrigin = new URL(c.req.url).origin
  const reqOrigin = c.req.header('origin')?.trim()
  if (reqOrigin && reqOrigin !== expectedOrigin) {
    return c.json({ error: 'Invalid origin' }, 403)
  }
  const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase()
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return c.json({ error: 'Cross-site request blocked' }, 403)
  }
  return null
}

function isLocalHost(c: CommerceContext, env: CommerceEnv): boolean {
  try {
    return (
      env.ENVIRONMENT === 'local' &&
      ['localhost', '127.0.0.1'].includes(new URL(c.req.url).hostname)
    )
  } catch {
    return false
  }
}

async function runHook<T>(name: string, fn: ((e: T) => MaybePromise<void>) | undefined, event: T) {
  if (!fn) return
  try {
    await fn(event)
  } catch (err) {
    console.error(`[aisaas/commerce] ${name} hook failed`, err)
  }
}

function extractCustomDataString(
  customData: Record<string, unknown> | null | undefined,
  keys: readonly string[],
): string | null {
  if (!customData) return null
  for (const key of keys) {
    const val = customData[key]
    if (typeof val === 'string' && val.trim().length > 0) return val.trim()
  }
  return null
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ')
}

// ---------------------------------------------------------------------------
// Plan catalog
// ---------------------------------------------------------------------------

interface ConfiguredPrices {
  /** Configured price ids of subscription plans (one per plan: first non-empty env key). */
  subscription: string[]
  all: string[]
  planByPrice: Map<string, PlanDefinition>
}

function createPlanCatalog(plans: readonly PlanDefinition[], defaultPlanId?: string) {
  if (plans.length === 0) throw new Error('registerCommerce: config.plans must not be empty')
  const byId = new Map<string, PlanDefinition>()
  const byName = new Map<string, string>()
  for (const plan of plans) {
    byId.set(plan.id, plan)
    for (const name of [plan.id, ...(plan.aliases ?? [])]) {
      const key = name.trim().toLowerCase()
      if (!byName.has(key)) byName.set(key, plan.id)
    }
  }
  const defaultPlan = defaultPlanId && byId.has(defaultPlanId) ? defaultPlanId : plans[0]!.id
  const subscriptionPlans = plans.filter((p) => p.mode === 'subscription')
  const grantsPro = (p: PlanDefinition | undefined | null) => !p || p.grantsPro !== false
  const oneTimeProPlans = plans.filter((p) => p.mode === 'one_time' && grantsPro(p))
  const nonProPlanIds = plans.filter((p) => !grantsPro(p)).map((p) => p.id)

  const normalize = (raw?: string | null): string | null => {
    if (raw === undefined || raw === null || raw.trim() === '') return defaultPlan
    return byName.get(raw.trim().toLowerCase()) ?? null
  }

  const envKeysOf = (
    plan: PlanDefinition,
    provider: CommerceBillingDriver = 'paddle',
  ): readonly string[] => {
    const baseKeys =
      plan.priceEnvKeys && plan.priceEnvKeys.length > 0
        ? plan.priceEnvKey && !plan.priceEnvKeys.includes(plan.priceEnvKey)
          ? [plan.priceEnvKey, ...plan.priceEnvKeys]
          : plan.priceEnvKeys
        : plan.priceEnvKey
          ? [plan.priceEnvKey]
          : []
    if (provider === 'stripe') {
      const stripeKeys =
        plan.stripePriceEnvKeys && plan.stripePriceEnvKeys.length > 0
          ? plan.stripePriceEnvKey && !plan.stripePriceEnvKeys.includes(plan.stripePriceEnvKey)
            ? [plan.stripePriceEnvKey, ...plan.stripePriceEnvKeys]
            : plan.stripePriceEnvKeys
          : plan.stripePriceEnvKey
            ? [plan.stripePriceEnvKey]
            : []
      return stripeKeys.length > 0 ? [...stripeKeys, ...baseKeys] : baseKeys
    }
    if (provider === 'polar') {
      const polarKeys =
        plan.polarProductEnvKeys && plan.polarProductEnvKeys.length > 0
          ? plan.polarProductEnvKey && !plan.polarProductEnvKeys.includes(plan.polarProductEnvKey)
            ? [plan.polarProductEnvKey, ...plan.polarProductEnvKeys]
            : plan.polarProductEnvKeys
          : plan.polarProductEnvKey
            ? [plan.polarProductEnvKey]
            : []
      return polarKeys.length > 0 ? [...polarKeys, ...baseKeys] : baseKeys
    }
    if (provider === 'creem') {
      const creemKeys =
        plan.creemProductEnvKeys && plan.creemProductEnvKeys.length > 0
          ? plan.creemProductEnvKey && !plan.creemProductEnvKeys.includes(plan.creemProductEnvKey)
            ? [plan.creemProductEnvKey, ...plan.creemProductEnvKeys]
            : plan.creemProductEnvKeys
          : plan.creemProductEnvKey
            ? [plan.creemProductEnvKey]
            : []
      return creemKeys.length > 0 ? [...creemKeys, ...baseKeys] : baseKeys
    }
    return baseKeys
  }

  const priceFor = (
    env: CommerceEnv | undefined,
    plan: PlanDefinition,
    provider: CommerceBillingDriver = 'paddle',
  ): { priceId: string | null; envVar: string } => {
    const keys = envKeysOf(plan, provider)
    for (const key of keys) {
      const value = nonEmpty(env?.[key])
      if (value) return { priceId: value, envVar: key }
    }
    return { priceId: null, envVar: keys[keys.length - 1] ?? '' }
  }

  const configuredPrices = (
    env: CommerceEnv,
    provider: CommerceBillingDriver = 'paddle',
  ): ConfiguredPrices => {
    const subscription: string[] = []
    const allPrices: string[] = []
    const planByPrice = new Map<string, PlanDefinition>()
    for (const plan of plans) {
      const { priceId } = priceFor(env, plan, provider)
      if (!priceId) continue
      if (!planByPrice.has(priceId)) planByPrice.set(priceId, plan)
      allPrices.push(priceId)
      if (plan.mode === 'subscription') subscription.push(priceId)
    }
    return { subscription, all: allPrices, planByPrice }
  }

  return {
    plans,
    byId,
    defaultPlan,
    subscriptionPlans,
    oneTimeProPlans,
    nonProPlanIds,
    grantsPro,
    normalize,
    priceFor,
    configuredPrices,
    /** Plan stored on subscription rows (subscription plan matching price, else first subscription plan). */
    subscriptionPlanFor(
      env: CommerceEnv,
      priceId: string | null,
      provider: CommerceBillingDriver = 'paddle',
    ): string {
      if (priceId) {
        const match = configuredPrices(env, provider).planByPrice.get(priceId)
        if (match?.mode === 'subscription') return match.id
      }
      return subscriptionPlans[0]?.id ?? defaultPlan
    },
    oneTimeProPriceIds(
      env: CommerceEnv,
      provider: CommerceBillingDriver = 'paddle',
    ): string[] {
      return oneTimeProPlans
        .map((p) => priceFor(env, p, provider).priceId)
        .filter((p): p is string => Boolean(p))
    },
  }
}

type PlanCatalog = ReturnType<typeof createPlanCatalog>

// ---------------------------------------------------------------------------
// createCommerce / registerCommerce
// ---------------------------------------------------------------------------

export function createCommerce(config: CommerceConfig): Commerce {
  const catalog: PlanCatalog = createPlanCatalog(config.plans, config.defaultPlan)
  const hooks = config.hooks ?? {}
  const checkoutCsp =
    config.checkoutCsp ?? createCheckoutCsp(['paddle', 'stripe', 'polar', 'creem'])

  const envOf = (rawEnv: unknown): CommerceEnv =>
    config.resolveEnv ? config.resolveEnv(rawEnv) : ((rawEnv ?? {}) as CommerceEnv)
  const ctxOf = (raw: unknown) => {
    const c = raw as CommerceContext
    return { c, env: envOf(c.env) }
  }
  const billingEnabled = (env: CommerceEnv): boolean =>
    typeof config.billingEnabled === 'function'
      ? config.billingEnabled(env)
      : (config.billingEnabled ?? true)

  const hasCustomAccountStore = Boolean(config.accountStore)
  const storeOf = (env: CommerceEnv): CommerceAccountStore | null => {
    if (typeof config.accountStore === 'function') return config.accountStore(env)
    if (config.accountStore) return config.accountStore
    return env.DB ? createD1AccountStore(env.DB) : null
  }

  const isMissingBillingOrdersTableError = (err: unknown): boolean => {
    const msg = err instanceof Error ? err.message : String(err)
    return /no such table:\s*(?:[a-zA-Z0-9_]+\.)?billing_orders\b/i.test(msg)
  }

  async function persistOAuthProfile(env: CommerceEnv, input: UpsertOAuthProfileInput): Promise<void> {
    const safeInput: UpsertOAuthProfileInput = { ...input, displayName: input.displayName ?? '' }
    const store = storeOf(env)
    if (store?.upsertOAuthProfile) {
      await store.upsertOAuthProfile(safeInput)
      return
    }
    if (store) {
      const existing = await store.getProfile(safeInput.accountId)
      const keepExistingName = Boolean(existing?.display_name && existing.display_name.length > 0)
      await store.upsertProfile(safeInput.accountId, {
        displayName: keepExistingName ? existing!.display_name! : safeInput.displayName,
        companyName: existing?.company_name ?? null,
        existing,
        nowMs: safeInput.nowMs,
      })
      return
    }
    if (!hasCustomAccountStore && env.DB) {
      await createD1AccountStore(env.DB).upsertOAuthProfile!(safeInput)
    }
  }

  async function persistBillingOrder(env: CommerceEnv, input: UpsertBillingOrderInput): Promise<void> {
    const store = storeOf(env)
    if (store?.upsertBillingOrder) {
      try {
        await store.upsertBillingOrder(input)
      } catch (err) {
        if (!hasCustomAccountStore && isMissingBillingOrdersTableError(err)) return
        throw err
      }
      return
    }
    if (!hasCustomAccountStore && env.DB) {
      try {
        await createD1AccountStore(env.DB).upsertBillingOrder!(input)
      } catch (err) {
        if (isMissingBillingOrdersTableError(err)) return
        throw err
      }
    }
  }

  async function transitionBillingOrderStatus(
    env: CommerceEnv,
    input: UpdateBillingOrderStatusInput,
    fallbackOrder?: UpsertBillingOrderInput,
  ): Promise<void> {
    const store = storeOf(env)
    if (store?.updateBillingOrderStatus) {
      try {
        await store.updateBillingOrderStatus(input)
      } catch (err) {
        if (!hasCustomAccountStore && isMissingBillingOrdersTableError(err)) return
        throw err
      }
      return
    }
    if (hasCustomAccountStore && store?.upsertBillingOrder && fallbackOrder) {
      await store.upsertBillingOrder({ ...fallbackOrder, status: input.status })
      return
    }
    if (!hasCustomAccountStore && env.DB) {
      try {
        await createD1AccountStore(env.DB).updateBillingOrderStatus!(input)
      } catch (err) {
        if (isMissingBillingOrdersTableError(err)) return
        throw err
      }
    }
  }

  function resolveProviderFromEnv(env: CommerceEnv): CommerceBillingDriver {
    if (typeof config.provider === 'function') return config.provider(env)
    if (config.provider) return config.provider
    if (!nonEmpty(env.PADDLE_API_KEY)) {
      if (nonEmpty(env.STRIPE_SECRET_KEY)) return 'stripe'
      if (nonEmpty(env.POLAR_ACCESS_TOKEN)) return 'polar'
      if (nonEmpty(env.CREEM_API_KEY)) return 'creem'
    }
    return 'paddle'
  }

  function resolveEmailAuthAdapter(env: CommerceEnv): CommerceEmailAuthAdapter | null {
    if (!config.emailAuth) return null
    return typeof config.emailAuth === 'function' ? config.emailAuth(env) : config.emailAuth
  }

  // ---- plans ---------------------------------------------------------------

  function resolvePlanPriceIdFromEnv(
    env: CommerceEnv,
    rawPlan?: string | null,
    providerOverride?: CommerceBillingDriver,
  ): ResolvedPlanPrice | null {
    const planId = catalog.normalize(rawPlan)
    if (!planId) return null
    const provider = providerOverride ?? resolveProviderFromEnv(env)
    const { priceId, envVar } = catalog.priceFor(env, catalog.byId.get(planId)!, provider)
    return { plan: planId, priceId, envVar }
  }

  function resolvePlanPriceId(rawEnv: unknown, rawPlan?: string | null): ResolvedPlanPrice | null {
    return resolvePlanPriceIdFromEnv(envOf(rawEnv), rawPlan)
  }

  function resolveStripeEnvMode(env: CommerceEnv): 'production' | 'sandbox' {
    const sk = nonEmpty(env.STRIPE_SECRET_KEY) ?? ''
    if (sk.startsWith('sk_live_') || sk.startsWith('rk_live_')) return 'production'
    if (sk.startsWith('sk_test_') || sk.startsWith('rk_test_')) return 'sandbox'
    return env.ENVIRONMENT === 'production' ? 'production' : 'sandbox'
  }

  function isStripeCredsReady(env: CommerceEnv): boolean {
    const environment = env.ENVIRONMENT ?? 'local'
    const sk = nonEmpty(env.STRIPE_SECRET_KEY)
    const wh = nonEmpty(env.STRIPE_WEBHOOK_SECRET)
    if (!sk || !wh) return false
    const stripeMode = resolveStripeEnvMode(env)
    if (environment === 'production' && stripeMode === 'sandbox') return false
    if (environment === 'sandbox' && stripeMode === 'production') return false
    return true
  }

  function resolvePolarEnvMode(env: CommerceEnv): 'production' | 'sandbox' {
    const explicit = nonEmpty(env.POLAR_ENV)?.toLowerCase()
    if (explicit === 'sandbox' || explicit === 'test') return 'sandbox'
    if (explicit === 'production' || explicit === 'live') return 'production'
    return env.ENVIRONMENT === 'production' ? 'production' : 'sandbox'
  }

  function isPolarCredsReady(env: CommerceEnv): boolean {
    const environment = env.ENVIRONMENT ?? 'local'
    const token = nonEmpty(env.POLAR_ACCESS_TOKEN)
    const wh = nonEmpty(env.POLAR_WEBHOOK_SECRET)
    if (!token || !wh) return false
    const polarMode = resolvePolarEnvMode(env)
    if (environment === 'production' && polarMode === 'sandbox') return false
    if (environment === 'sandbox' && polarMode === 'production') return false
    return true
  }

  function resolveCreemEnvMode(env: CommerceEnv): 'production' | 'sandbox' {
    const explicit = nonEmpty(env.CREEM_ENV)?.toLowerCase()
    if (explicit === 'sandbox' || explicit === 'test') return 'sandbox'
    if (explicit === 'production' || explicit === 'live') return 'production'
    const key = nonEmpty(env.CREEM_API_KEY) ?? ''
    if (key.startsWith('creem_test_')) return 'sandbox'
    if (key.startsWith('creem_live_')) return 'production'
    return env.ENVIRONMENT === 'production' ? 'production' : 'sandbox'
  }

  function isCreemCredsReady(env: CommerceEnv): boolean {
    const environment = env.ENVIRONMENT ?? 'local'
    const key = nonEmpty(env.CREEM_API_KEY)
    const wh = nonEmpty(env.CREEM_WEBHOOK_SECRET)
    if (!key || !wh) return false
    const creemMode = resolveCreemEnvMode(env)
    if (environment === 'production' && creemMode === 'sandbox') return false
    if (environment === 'sandbox' && creemMode === 'production') return false
    return true
  }

  function getAvailablePlansFromEnv(env: CommerceEnv): BillingPlanAvailability[] {
    const activeProvider = resolveProviderFromEnv(env)
    const environment = env.ENVIRONMENT ?? 'local'
    const isDemoCapable = environment === 'local' || environment === 'sandbox'

    if (activeProvider === 'stripe' || activeProvider === 'polar' || activeProvider === 'creem') {
      const providerMode =
        activeProvider === 'stripe'
          ? resolveStripeEnvMode(env)
          : activeProvider === 'polar'
            ? resolvePolarEnvMode(env)
            : resolveCreemEnvMode(env)
      const providerReady =
        activeProvider === 'stripe'
          ? isStripeCredsReady(env)
          : activeProvider === 'polar'
            ? isPolarCredsReady(env)
            : isCreemCredsReady(env)
      const priced = catalog.plans.map((plan) => ({
        plan,
        priceConfigured: Boolean(catalog.priceFor(env, plan, activeProvider).priceId),
      }))
      const liveOrSandbox = providerReady && priced.some((p) => p.priceConfigured)
      return priced.map(({ plan, priceConfigured }) => {
        const repeatable =
          plan.repeatable !== undefined
            ? plan.repeatable
            : plan.grantsPro === false && plan.mode === 'one_time'
        const base = {
          id: plan.id,
          label: (plan.labelEnvKey ? nonEmpty(env[plan.labelEnvKey]) : null) ?? plan.label,
          interval: plan.mode === 'one_time' ? ('one_time' as const) : (plan.interval ?? 'month'),
          amount_cents: plan.amountCents,
          ...(plan.grantsPro === false ? { grants_pro: false } : {}),
          ...(typeof plan.credits === 'number' && plan.credits > 0 ? { credits: plan.credits } : {}),
          ...(repeatable ? { repeatable: true } : {}),
        }
        if (liveOrSandbox) {
          return {
            ...base,
            configured: priceConfigured,
            price_id_configured: priceConfigured,
            mode: priceConfigured ? (providerMode === 'sandbox' ? 'sandbox' : 'live') : 'unconfigured',
          }
        }
        if (isDemoCapable) {
          return { ...base, configured: true, price_id_configured: priceConfigured, mode: 'demo' }
        }
        return { ...base, configured: false, price_id_configured: priceConfigured, mode: 'unconfigured' }
      })
    }

    if (activeProvider === 'sandbox') {
      return catalog.plans.map((plan) => {
        const repeatable =
          plan.repeatable !== undefined
            ? plan.repeatable
            : plan.grantsPro === false && plan.mode === 'one_time'
        return {
          id: plan.id,
          label: (plan.labelEnvKey ? nonEmpty(env[plan.labelEnvKey]) : null) ?? plan.label,
          interval: plan.mode === 'one_time' ? ('one_time' as const) : (plan.interval ?? 'month'),
          amount_cents: plan.amountCents,
          ...(plan.grantsPro === false ? { grants_pro: false } : {}),
          ...(typeof plan.credits === 'number' && plan.credits > 0 ? { credits: plan.credits } : {}),
          ...(repeatable ? { repeatable: true } : {}),
          configured: isDemoCapable,
          price_id_configured: false,
          mode: isDemoCapable ? 'demo' : 'unconfigured',
        }
      })
    }

    const paddleEnv = resolvePaddleEnv(env)
    const rawPaddleEnv = typeof env.PADDLE_ENV === 'string' ? env.PADDLE_ENV.trim().toLowerCase() : ''
    const paddleEnvValid =
      environment === 'production'
        ? rawPaddleEnv !== 'sandbox'
        : environment === 'sandbox'
          ? rawPaddleEnv === 'sandbox'
          : true
    const clientToken = nonEmpty(env.PADDLE_CLIENT_TOKEN)
    const paddleCredsReady =
      paddleEnvValid &&
      Boolean(
        nonEmpty(env.PADDLE_API_KEY) &&
          nonEmpty(env.PADDLE_WEBHOOK_SECRET) &&
          clientToken &&
          clientToken.startsWith(paddleEnv === 'sandbox' ? 'test_' : 'live_'),
      )
    const priced = catalog.plans.map((plan) => ({
      plan,
      priceConfigured: Boolean(catalog.priceFor(env, plan, 'paddle').priceId),
    }))
    const paddleLiveOrSandbox = paddleCredsReady && priced.some((p) => p.priceConfigured)

    return priced.map(({ plan, priceConfigured }) => {
      const repeatable =
        plan.repeatable !== undefined
          ? plan.repeatable
          : plan.grantsPro === false && plan.mode === 'one_time'
      const base = {
        id: plan.id,
        label: (plan.labelEnvKey ? nonEmpty(env[plan.labelEnvKey]) : null) ?? plan.label,
        interval: plan.mode === 'one_time' ? ('one_time' as const) : (plan.interval ?? 'month'),
        amount_cents: plan.amountCents,
        ...(plan.grantsPro === false ? { grants_pro: false } : {}),
        ...(typeof plan.credits === 'number' && plan.credits > 0 ? { credits: plan.credits } : {}),
        ...(repeatable ? { repeatable: true } : {}),
      }
      if (paddleLiveOrSandbox) {
        return {
          ...base,
          configured: priceConfigured,
          price_id_configured: priceConfigured,
          mode: priceConfigured ? (paddleEnv === 'sandbox' ? 'sandbox' : 'live') : 'unconfigured',
        }
      }
      if (isDemoCapable) {
        return { ...base, configured: true, price_id_configured: priceConfigured, mode: 'demo' }
      }
      return { ...base, configured: false, price_id_configured: priceConfigured, mode: 'unconfigured' }
    })
  }

  function getAvailablePlans(rawEnv?: unknown): BillingPlanAvailability[] {
    return getAvailablePlansFromEnv(envOf(rawEnv))
  }

  const paddleConfigured = (env: CommerceEnv) =>
    resolveProviderFromEnv(env) === 'paddle' &&
    getAvailablePlansFromEnv(env).some((plan) => plan.mode === 'live' || plan.mode === 'sandbox')

  const stripeConfigured = (env: CommerceEnv) =>
    resolveProviderFromEnv(env) === 'stripe' &&
    getAvailablePlansFromEnv(env).some((plan) => plan.mode === 'live' || plan.mode === 'sandbox')

  const polarConfigured = (env: CommerceEnv) =>
    resolveProviderFromEnv(env) === 'polar' &&
    getAvailablePlansFromEnv(env).some((plan) => plan.mode === 'live' || plan.mode === 'sandbox')

  const creemConfigured = (env: CommerceEnv) =>
    resolveProviderFromEnv(env) === 'creem' &&
    getAvailablePlansFromEnv(env).some((plan) => plan.mode === 'live' || plan.mode === 'sandbox')

  // ---- account data --------------------------------------------------------

  async function getSession(raw: unknown): Promise<CommerceSession | null> {
    const { c, env } = ctxOf(raw)
    const token = getCookie(c, 'mp')
    const store = storeOf(env)
    if (!token || !store) return null
    return store.getSession(await sha256HexAsync(token), Date.now())
  }

  async function loadAccountProfile(env: CommerceEnv, accountId: string) {
    const store = storeOf(env)
    return store ? store.getProfile(accountId) : null
  }

  async function loadBillingOrders(env: CommerceEnv, accountId: string): Promise<BillingOrderRow[]> {
    const store = storeOf(env)
    return store ? store.listOrders(accountId) : []
  }

  async function loadSubscription(db: CommerceDb, sql: string, value: string) {
    try {
      return await first<SubscriptionRow>(db.prepare(sql).bind(value))
    } catch {
      return null
    }
  }

  async function loadLatestSubscription(env: CommerceEnv, accountId: string) {
    const store = storeOf(env)
    return store ? store.getLatestSubscription(accountId) : null
  }

  async function runWebhookPaymentHook(
    c: CommerceContext,
    event: CommercePaymentEvent,
    rollback: () => Promise<void>,
  ): Promise<Response | null> {
    if (!hooks.onPaymentConfirmed) return null
    try {
      await hooks.onPaymentConfirmed(event)
      return null
    } catch (err) {
      console.error('[aisaas/commerce] onPaymentConfirmed webhook hook failed', err)
      try {
        await rollback()
      } catch (rollbackErr) {
        console.error('[aisaas/commerce] webhook rollback failed', rollbackErr)
      }
      return c.json({ ok: false, error: 'Webhook hook failed' }, 500)
    }
  }

  async function runWebhookRefundHook(
    c: CommerceContext,
    event: CommerceRefundEvent,
    rollback: () => Promise<void>,
  ): Promise<Response | null> {
    if (!hooks.onRefund && !hooks.onRefunded) return null
    try {
      if (hooks.onRefund) await hooks.onRefund(event)
      if (hooks.onRefunded) await hooks.onRefunded(event)
      return null
    } catch (err) {
      console.error('[aisaas/commerce] onRefund webhook hook failed', err)
      try {
        await rollback()
      } catch (rollbackErr) {
        console.error('[aisaas/commerce] webhook rollback failed', rollbackErr)
      }
      return c.json({ ok: false, error: 'Webhook hook failed' }, 500)
    }
  }

  async function restorePriorRefundLedger(
    db: CommerceDb,
    orderId: string,
    priorRefundedRow: { refunded_cents: number } | null,
    priorStoredRefunded: number,
  ): Promise<void> {
    try {
      if (priorRefundedRow) {
        await db
          .prepare('UPDATE commerce_order_refunds SET refunded_cents=? WHERE order_id=?')
          .bind(priorStoredRefunded, orderId)
          .run()
      } else {
        await db
          .prepare('DELETE FROM commerce_order_refunds WHERE order_id=?')
          .bind(orderId)
          .run()
      }
    } catch {
      // ignore missing table in minimal custom test DBs
    }
  }

  async function computeActivePlan(
    env: CommerceEnv,
    db: CommerceDb | undefined,
    accountId: string,
    preloaded?: { subscription?: SubscriptionRow | null; orders?: BillingOrderRow[] },
  ): Promise<string | null> {
    const nonPro = catalog.nonProPlanIds
    const nonProSql = nonPro.length > 0 ? ` AND plan NOT IN (${placeholders(nonPro.length)})` : ''
    const isProPlanName = (raw: string) => catalog.grantsPro(catalog.byId.get(catalog.normalize(raw) ?? ''))
    const effectiveSubscription =
      preloaded?.subscription !== undefined
        ? preloaded.subscription
        : hasCustomAccountStore && !db
          ? await loadLatestSubscription(env, accountId)
          : undefined
    if (
      effectiveSubscription &&
      ACTIVE_SUBSCRIPTION_STATUSES.has(effectiveSubscription.status) &&
      isProPlanName(effectiveSubscription.plan)
    ) {
      return catalog.normalize(effectiveSubscription.plan) ?? catalog.subscriptionPlanFor(env, null)
    }

    let hasAnySub = Boolean(effectiveSubscription)
    if (db) {
      try {
        const activeSub = await first<{ plan: string }>(
          db
            .prepare(
              `SELECT plan FROM paddle_subscriptions WHERE account=? AND status IN ('active', 'trialing')${nonProSql} ORDER BY updated_at DESC LIMIT 1`,
            )
            .bind(accountId, ...nonPro),
        )
        if (activeSub) return catalog.normalize(activeSub.plan) ?? catalog.subscriptionPlanFor(env, null)
        if (!hasAnySub) {
          const anySub = await first<{ ok: number }>(
            db.prepare('SELECT 1 AS ok FROM paddle_subscriptions WHERE account=? LIMIT 1').bind(accountId),
          )
          hasAnySub = Boolean(anySub)
        }
      } catch {
        // Ignore if paddle_subscriptions table does not exist in legacy DBs
      }
    }

    const oneTimeNames = catalog.oneTimeProPlans.flatMap((p) =>
      [p.id, ...(p.aliases ?? [])].map((n) => n.trim().toLowerCase()),
    )
    const oneTimeIds = new Set(catalog.oneTimeProPlans.map((p) => p.id))
    const effectiveOrders =
      preloaded?.orders ?? (hasCustomAccountStore ? await loadBillingOrders(env, accountId) : undefined)
    if (effectiveOrders) {
      const paidOrders = effectiveOrders.filter(
        (o) => (o.status === 'paid' || o.status === 'partially_refunded') && isProPlanName(o.plan),
      )
      if (hasAnySub) {
        const oneTimeOrder = paidOrders.find((o) => oneTimeIds.has(catalog.normalize(o.plan) ?? ''))
        if (oneTimeOrder) return catalog.normalize(oneTimeOrder.plan)
      }
      const latestPaid = paidOrders[0]
      if (latestPaid) {
        const normalized = catalog.normalize(latestPaid.plan)
        if (normalized) return normalized
      }
    } else if (db) {
      try {
        if (hasAnySub && oneTimeNames.length > 0) {
          const paidOneTime = await first<{ plan: string }>(
            db
              .prepare(
                `SELECT plan FROM billing_orders WHERE account=? AND status IN ('paid', 'partially_refunded') AND LOWER(plan) IN (${placeholders(oneTimeNames.length)}) ORDER BY created_at DESC, rowid DESC LIMIT 1`,
              )
              .bind(accountId, ...oneTimeNames),
          )
          if (paidOneTime) return catalog.normalize(paidOneTime.plan)
        }
        const latestOrder = await first<{ plan: string }>(
          db
            .prepare(
              `SELECT plan FROM billing_orders WHERE account=? AND status IN ('paid', 'partially_refunded')${nonProSql} ORDER BY created_at DESC, rowid DESC LIMIT 1`,
            )
            .bind(accountId, ...nonPro),
        )
        if (latestOrder) {
          const normalized = catalog.normalize(latestOrder.plan)
          if (normalized) return normalized
        }
      } catch {
        // Ignore if billing_orders table does not exist
      }
    }

    if (!db) return null

    const oneTimePriceIds = catalog.oneTimeProPriceIds(env)
    const oneTimeIdList = Array.from(oneTimeIds)
    const preferOneTime =
      oneTimeIdList.length > 0 ? `m.plan IN (${placeholders(oneTimeIdList.length)})` : '0'
    const nonProMetaSql =
      nonPro.length > 0 ? ` AND COALESCE(m.plan, '') NOT IN (${placeholders(nonPro.length)})` : ''
    try {
      const paidPaddle = await first<{ price_id: string; plan: string | null }>(
        db
          .prepare(
            `SELECT o.price_id, m.plan
         FROM paddle_orders o
         LEFT JOIN paddle_order_meta m ON m.transaction_id = o.transaction_id
         WHERE o.account=? AND o.status='paid'${nonProMetaSql}
         ORDER BY CASE WHEN ${preferOneTime} THEN 0 ELSE 1 END, o.rowid DESC
         LIMIT 1`,
          )
          .bind(accountId, ...nonPro, ...oneTimeIdList),
      )
      if (paidPaddle) {
        const fromMeta = paidPaddle.plan ? catalog.normalize(paidPaddle.plan) : null
        if (fromMeta) return fromMeta
        const matchedPlan = catalog.configuredPrices(env).planByPrice.get(paidPaddle.price_id)
        if (matchedPlan && !catalog.grantsPro(matchedPlan)) return null
        if (oneTimePriceIds.includes(paidPaddle.price_id)) {
          return matchedPlan?.id ?? null
        }
        return catalog.subscriptionPlanFor(env, null)
      }
    } catch {
      // Ignore if paddle_orders/paddle_order_meta not migrated
    }
    return null
  }

  async function resolveActivePlan(
    env: CommerceEnv,
    accountId: string,
    isPro: boolean,
    preloaded?: { subscription?: SubscriptionRow | null; orders?: BillingOrderRow[] },
  ): Promise<string | null> {
    const db = env.DB
    const computed =
      isPro && (db || hasCustomAccountStore)
        ? await computeActivePlan(env, db, accountId, preloaded)
        : null
    if (!hooks.resolveActivePlan || (!db && !hasCustomAccountStore)) return computed
    try {
      return await hooks.resolveActivePlan({
        env,
        db: db as CommerceDb,
        accountId,
        pro: isPro,
        computed,
      })
    } catch (err) {
      console.error('[aisaas/commerce] resolveActivePlan hook failed', err)
      return computed
    }
  }

  async function recomputeAccountPro(db: CommerceDb, env: CommerceEnv, accountId: string): Promise<boolean> {
    const nonPro = catalog.nonProPlanIds
    const nonProSql = nonPro.length > 0 ? ` AND plan NOT IN (${placeholders(nonPro.length)})` : ''
    let hasActiveSub = false
    let hasAnySub = false
    try {
      const subRow = await first<{ active_sub: number; any_sub: number }>(
        db
          .prepare(
            `SELECT
             EXISTS(SELECT 1 FROM paddle_subscriptions WHERE account=? AND status IN ('active', 'trialing')${nonProSql}) AS active_sub,
             EXISTS(SELECT 1 FROM paddle_subscriptions WHERE account=?) AS any_sub`,
          )
          .bind(accountId, ...nonPro, accountId),
      )
      hasActiveSub = Boolean(subRow?.active_sub)
      hasAnySub = Boolean(subRow?.any_sub)
    } catch {
      // Table may not exist in minimal legacy test DBs
    }

    let hasPaidOneTimeOrder = false
    const oneTimeIds = new Set(catalog.oneTimeProPlans.map((p) => p.id))
    const oneTimePriceIds = catalog.oneTimeProPriceIds(env)
    const planByPrice = catalog.configuredPrices(env).planByPrice
    try {
      const rows = await all<{
        transaction_id: string
        price_id: string
        plan: string | null
        subscription_id: string | null
      }>(
        db
          .prepare(
            `SELECT o.transaction_id, o.price_id, m.plan, m.subscription_id
         FROM paddle_orders o
         LEFT JOIN paddle_order_meta m ON m.transaction_id = o.transaction_id
         WHERE o.account=? AND o.status='paid'`,
          )
          .bind(accountId),
      )
      for (const raw of rows) {
        const def = (raw.plan ? catalog.byId.get(raw.plan) : undefined) ?? planByPrice.get(raw.price_id)
        if (!catalog.grantsPro(def)) continue
        if ((raw.plan && oneTimeIds.has(raw.plan)) || oneTimePriceIds.includes(raw.price_id)) {
          hasPaidOneTimeOrder = true
          break
        }
        if (raw.subscription_id) continue
        if (!hasAnySub) {
          hasPaidOneTimeOrder = true
          break
        }
      }
    } catch {
      const paidRow = await first<{ has_paid: number }>(
        db
          .prepare(
            "SELECT EXISTS(SELECT 1 FROM paddle_orders WHERE account=? AND status='paid') AS has_paid",
          )
          .bind(accountId),
      )
      hasPaidOneTimeOrder = Boolean(paidRow?.has_paid) && !hasAnySub
    }

    const nextPro = hasActiveSub || hasPaidOneTimeOrder
    const store = storeOf(env)
    if (store) {
      await store.setPro(accountId, nextPro)
    } else {
      await db.prepare('UPDATE accounts SET pro=? WHERE id=?').bind(nextPro ? 1 : 0, accountId).run()
    }
    return nextPro
  }

  async function resolveAccountForWebhook(
    db: CommerceDb,
    input: {
      customData?: Record<string, unknown> | null
      subscriptionId?: string | null
      customerId?: string | null
    },
  ): Promise<string | null> {
    const fromCustom = extractCustomDataString(input.customData, ['user_id', 'account_id', 'account'])
    if (fromCustom) return fromCustom
    const lookups: Array<[string, string | null | undefined]> = [
      ['SELECT account FROM paddle_subscriptions WHERE subscription_id=?', input.subscriptionId],
      ['SELECT account FROM paddle_customers WHERE customer_id=?', input.customerId],
      [
        'SELECT account FROM paddle_subscriptions WHERE customer_id=? ORDER BY updated_at DESC LIMIT 1',
        input.customerId,
      ],
    ]
    for (const [sql, value] of lookups) {
      if (!value) continue
      try {
        const row = await first<{ account: string }>(db.prepare(sql).bind(value))
        if (row?.account) return row.account
      } catch {
        // ignore if table missing
      }
    }
    return null
  }

  async function hasNewerPaidSubscriptionOrder(
    db: CommerceDb,
    subscriptionId: string,
    refundedTransactionId: string,
    refundedPaidAt: string | null,
    refundedRowId: number | null,
  ): Promise<boolean> {
    try {
      const stmt = db
        .prepare(
          `SELECT m.rowid AS meta_rowid, m.transaction_id, m.updated_at
         FROM paddle_order_meta m
         JOIN paddle_orders o ON o.transaction_id = m.transaction_id
         WHERE m.subscription_id = ? AND o.status = 'paid' AND m.transaction_id != ?`,
        )
        .bind(subscriptionId, refundedTransactionId)
      if (typeof stmt.all !== 'function') return false
      const rows = await all<{ meta_rowid: number; transaction_id: string; updated_at: string }>(stmt)
      for (const row of rows) {
        if (!refundedPaidAt) return true
        const cmp = compareEventTimestamps(row.updated_at, refundedPaidAt)
        if (cmp > 0) return true
        if (cmp === 0 && refundedRowId !== null && row.meta_rowid > refundedRowId) return true
      }
      return false
    } catch {
      return false
    }
  }

  /**
   * Infer the plan for a webhook transaction. Subscription transactions always map to a
   * subscription plan; one-time transactions prefer stored meta, then one-time price match,
   * then `custom_data.plan`, then the default plan.
   */
  function inferWebhookPlan(
    env: CommerceEnv,
    priceId: string | null,
    customData: Record<string, unknown> | null | undefined,
    hasSubscription: boolean,
    existingPlan?: string | null,
  ): string {
    if (hasSubscription) return catalog.subscriptionPlanFor(env, priceId)
    const fromExisting = catalog.normalize(existingPlan)
    if (existingPlan && fromExisting) return fromExisting
    if (priceId) {
      const match = catalog.configuredPrices(env).planByPrice.get(priceId)
      if (match?.mode === 'one_time') return match.id
    }
    const rawCustomPlan = extractCustomDataString(customData, ['plan'])
    const fromCustom = rawCustomPlan ? catalog.normalize(rawCustomPlan) : null
    return fromCustom ?? catalog.defaultPlan
  }

  function forwardPaymentFact(
    c: CommerceContext,
    env: CommerceEnv,
    fact: DashboardPaymentFact,
    providerOverride?: CommerceBillingDriver,
  ): void {
    const activeProvider = providerOverride ?? resolveProviderFromEnv(env)
    const resolvedEnv = resolveRuntimeEnvironment(env, activeProvider)
    if (!resolvedEnv.remoteForwardingEnabled || !resolvedEnv.targetEnv) {
      return
    }
    let forwarder: PaymentFactForwarderLike | null = null
    if (config.paymentFactForwarder === null) return
    if (config.paymentFactForwarder) {
      forwarder = config.paymentFactForwarder(env)
    } else {
      const token = env.AISAAS_DASHBOARD_TOKEN ?? env.DASHBOARD_API_TOKEN
      const baseUrl = env.AISAAS_DASHBOARD_URL
      if (!token || (!env.DASHBOARD && !baseUrl)) return
      forwarder = createDashboardPaymentFactForwarder({
        baseUrl,
        projectId: env.AISAAS_PROJECT_ID ?? config.projectId,
        env: resolvedEnv.targetEnv,
        token,
        serviceBinding: env.DASHBOARD,
      })
    }
    if (!forwarder) return
    let execCtx: EdgeExecutionContextLike | undefined
    try {
      execCtx = c.executionCtx
    } catch {
      execCtx = undefined
    }
    void Promise.resolve(forwarder.forwardInBackground(execCtx, [fact])).catch(() => undefined)
  }

  function ensurePaddleConfigured(c: CommerceContext, env: CommerceEnv): Response | null {
    const resolvedEnv = resolveRuntimeEnvironment(env, 'paddle')
    const rawPaddleEnv = typeof env.PADDLE_ENV === 'string' ? env.PADDLE_ENV.trim().toLowerCase() : ''
    const isHttps = new URL(c.req.url).protocol === 'https:'
    if (!env.PADDLE_WEBHOOK_SECRET) return c.json({ error: 'Billing unavailable' }, 503)
    if (resolvedEnv.appEnv === 'unknown' && resolvedEnv.rawAppEnv !== null) {
      return c.json(
        {
          error: 'Billing unavailable',
          code: 'UNKNOWN_ENVIRONMENT',
          diagnostics: resolvedEnv.diagnostics,
        },
        503,
      )
    }
    if (resolvedEnv.hasConflict) {
      return c.json(
        {
          error:
            resolvedEnv.appEnv === 'production'
              ? 'Production billing misconfigured'
              : 'Sandbox billing unavailable',
          code: 'ENV_CONFLICT',
          diagnostics: resolvedEnv.diagnostics,
        },
        503,
      )
    }
    if (resolvedEnv.appEnv === 'production') {
      if (rawPaddleEnv === 'sandbox' || !isHttps) {
        return c.json({ error: 'Production billing misconfigured' }, 503)
      }
      return null
    }
    if (resolvedEnv.appEnv === 'sandbox') {
      if ((rawPaddleEnv && rawPaddleEnv !== 'sandbox') || !isHttps) {
        return c.json({ error: 'Sandbox billing unavailable' }, 503)
      }
      return null
    }
    if (resolvedEnv.appEnv === 'local' || resolvedEnv.rawAppEnv === null) return null
    return c.json({ error: 'Billing unavailable' }, 503)
  }

  async function readOptionalJson(c: CommerceContext): Promise<{ ok: true; value: unknown } | { ok: false }> {
    const text = await c.req.text()
    if (text.trim().length === 0) return { ok: true, value: undefined }
    try {
      return { ok: true, value: JSON.parse(text) }
    } catch {
      return { ok: false }
    }
  }

  // ---- route handlers ------------------------------------------------------

  async function handleBillingConfig(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    c.header('Cache-Control', 'no-store')
    readAndCaptureAffiliateRef(c)
    const activeProvider = resolveProviderFromEnv(env)
    const resolvedEnv = resolveRuntimeEnvironment(env, activeProvider)
    return c.json({
      environment: resolvedEnv.appEnv,
      billing: billingEnabled(env),
      provider: activeProvider,
      provider_env: resolvedEnv.providerEnv,
      env_conflict: resolvedEnv.hasConflict,
      remote_forwarding_enabled: resolvedEnv.remoteForwardingEnabled,
      ...(resolvedEnv.diagnostics.length > 0 ? { env_diagnostics: resolvedEnv.diagnostics } : {}),
      paddle: paddleConfigured(env),
      paddle_env: resolvePaddleEnv(env),
      stripe: stripeConfigured(env),
      polar: polarConfigured(env),
      creem: creemConfigured(env),
      available_plans: getAvailablePlansFromEnv(env),
    })
  }

  const VALID_AUTH_PROVIDERS: ReadonlySet<string> = new Set([
    'google',
    'email',
    'qa_session',
    'local',
  ])

  async function recordSessionAuthProvider(
    db: CommerceDb,
    sessionIdHash: string,
    accountId: string,
    authProvider: CommerceAuthProvider,
    nowMs: number,
  ): Promise<void> {
    try {
      await ensureCommerceSchema(db)
      await db
        .prepare(
          `INSERT INTO auth_session_meta (session_id, account, auth_provider, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET auth_provider = excluded.auth_provider`,
        )
        .bind(sessionIdHash, accountId, authProvider, nowMs)
        .run()
    } catch {
      // Non-fatal on read-only or minimal mock DBs
    }
  }

  async function deleteSessionAuthProvider(db: CommerceDb | undefined, sessionIdHash: string): Promise<void> {
    if (!db) return
    try {
      await db
        .prepare('DELETE FROM auth_session_meta WHERE session_id=?')
        .bind(sessionIdHash)
        .run()
    } catch {
      // Non-fatal when auth_session_meta does not exist on legacy/minimal DBs
    }
  }

  async function resolveSessionAuthProvider(
    c: CommerceContext,
    env: CommerceEnv,
    user: CommerceSession,
    profile: AccountProfileRow | null,
  ): Promise<CommerceAuthProvider> {
    if (user.auth_provider && VALID_AUTH_PROVIDERS.has(user.auth_provider)) {
      return user.auth_provider
    }

    const token = getCookie(c, 'mp')
    if (token && env.DB) {
      try {
        const tokenHash = await sha256HexAsync(token)
        const meta = await first<{ auth_provider: string }>(
          env.DB
            .prepare('SELECT auth_provider FROM auth_session_meta WHERE session_id=?')
            .bind(tokenHash),
        )
        if (meta?.auth_provider && VALID_AUTH_PROVIDERS.has(meta.auth_provider)) {
          return meta.auth_provider as CommerceAuthProvider
        }
      } catch {
        // Ignore when auth_session_meta does not yet exist on legacy/minimal DBs
      }
    }

    const acct = user.account
    if (acct.startsWith('qa_wt_') || acct.startsWith('qa:') || acct.startsWith('qa-')) {
      return 'qa_session'
    }

    const rawEmail = nonEmpty(profile?.email)
    if (rawEmail) {
      const normalizedEmail = normalizeEmail(rawEmail)
      const [qaHash, emailHash] = await Promise.all([
        sha256HexAsync('qa:' + normalizedEmail),
        sha256HexAsync('email:' + normalizedEmail),
      ])
      if (acct === qaHash) return 'qa_session'
      if (acct === emailHash) return 'email'
      const envName = (env.ENVIRONMENT ?? 'local').trim().toLowerCase()
      if (
        (envName === 'sandbox' || envName === 'local') &&
        (normalizedEmail.endsWith('@qa.internal') || normalizedEmail.endsWith('@aisaas.internal'))
      ) {
        return 'qa_session'
      }
    }

    if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
      return 'google'
    }
    return 'local'
  }

  async function handleAuthStatus(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    c.header('Cache-Control', 'no-store')
    readAndCaptureAffiliateRef(c)
    const user = await getSession(c)
    const profile = user ? await loadAccountProfile(env, user.account) : null
    const authProvider = user ? await resolveSessionAuthProvider(c, env, user, profile) : null
    const googleConfigured = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET)
    const emailConfigured = Boolean(resolveEmailAuthAdapter(env))
    const activeProvider = resolveProviderFromEnv(env)
    const availablePlans = getAvailablePlansFromEnv(env)
    const authenticated = Boolean(user)
    const pro = Boolean(user?.pro)
    const activePlan = user ? await resolveActivePlan(env, user.account, pro) : null
    if (authenticated) {
      const expectedDisplay = (profile?.display_name || profile?.email || 'Account').slice(0, 60)
      const expectedPro = pro ? 1 : 0
      const currentHint = parseNavAuthHintCookie(getCookie(c, NAV_AUTH_HINT_COOKIE))
      if (!currentHint || currentHint.n !== expectedDisplay || currentHint.p !== expectedPro) {
        setNavAuthHintCookie(c, expectedDisplay, pro)
      }
    } else if (getCookie(c, NAV_AUTH_HINT_COOKIE)) {
      clearNavAuthHintCookie(c)
    }
    return c.json({
      authenticated,
      google_oauth_configured: googleConfigured,
      email_auth_configured: emailConfigured,
      environment: env.ENVIRONMENT ?? 'local',
      auth_provider: authProvider,
      ...(user
        ? {
            account: {
              id: user.account,
              email: profile?.email ?? null,
              display_name: profile?.display_name ?? null,
              company_name: profile?.company_name ?? null,
              avatar_url: profile?.avatar_url ?? null,
              pro,
              active_plan: activePlan,
              auth_provider: authProvider,
            },
          }
        : {}),
      signedIn: authenticated,
      pro,
      active_plan: activePlan,
      local: isLocalHost(c, env),
      billing: billingEnabled(env),
      provider: activeProvider,
      google: googleConfigured,
      email_auth: emailConfigured,
      paddle: activeProvider === 'paddle' && availablePlans.some((plan) => plan.mode === 'live' || plan.mode === 'sandbox'),
      stripe: activeProvider === 'stripe' && availablePlans.some((plan) => plan.mode === 'live' || plan.mode === 'sandbox'),
      polar: activeProvider === 'polar' && availablePlans.some((plan) => plan.mode === 'live' || plan.mode === 'sandbox'),
      creem: activeProvider === 'creem' && availablePlans.some((plan) => plan.mode === 'live' || plan.mode === 'sandbox'),
      available_plans: availablePlans,
    })
  }

  async function handleAuthLogout(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    c.header('Cache-Control', 'no-store')
    const csrfBlocked = checkSameOriginCsrf(c)
    if (csrfBlocked) return csrfBlocked
    const token = getCookie(c, 'mp')
    const store = storeOf(env)
    if (token) {
      const tokenHash = await sha256HexAsync(token)
      if (store) {
        await store.deleteSession(tokenHash)
      }
      await deleteSessionAuthProvider(env.DB, tokenHash)
    }
    deleteCookie(c, 'mp', {
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
      secure: c.req.url.startsWith('https:'),
    })
    clearNavAuthHintCookie(c)
    return c.json({ ok: true })
  }

  async function handleAccountMe(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    c.header('Cache-Control', 'no-store')
    const user = await getSession(c)
    if (!user) return c.json({ error: 'Authentication required' }, 401)
    const [profile, orders, subscription] = await Promise.all([
      loadAccountProfile(env, user.account),
      loadBillingOrders(env, user.account),
      loadLatestSubscription(env, user.account),
    ])
    const pro = Boolean(user.pro)
    const [activePlan, authProvider] = await Promise.all([
      resolveActivePlan(env, user.account, pro, { subscription, orders }),
      resolveSessionAuthProvider(c, env, user, profile),
    ])
    let extra: Record<string, unknown> = {}
    if (hooks.extendAccountMe) {
      if (!env.DB && !hasCustomAccountStore) return c.json({ error: 'Database unavailable' }, 503)
      try {
        const extended = await hooks.extendAccountMe({
          accountId: user.account,
          pro,
          activePlan,
          profile,
          orders,
          env,
          db: env.DB as CommerceDb,
          c,
        })
        if (extended && typeof extended === 'object' && !Array.isArray(extended)) {
          extra = extended
        }
      } catch (err) {
        console.error('[aisaas/commerce] extendAccountMe hook failed', err)
      }
    }
    return c.json({
      ...extra,
      ok: true,
      account: { id: user.account, pro, active_plan: activePlan, auth_provider: authProvider },
      profile: {
        account: user.account,
        email: profile?.email ?? null,
        display_name: profile?.display_name ?? null,
        company_name: profile?.company_name ?? null,
        avatar_url: profile?.avatar_url ?? null,
        created_at: profile?.created_at ?? null,
        updated_at: profile?.updated_at ?? null,
      },
      pro,
      active_plan: activePlan,
      auth_provider: authProvider,
      orders,
      subscription: subscription
        ? {
            id: subscription.subscription_id,
            plan: subscription.plan,
            status: subscription.status,
            current_period_end: subscription.current_period_end,
            updated_at: subscription.updated_at,
          }
        : null,
    })
  }

  const profilePatchSchema = z.object({
    display_name: z.string().trim().max(120).optional(),
    company_name: z.string().trim().max(120).optional(),
  })

  async function handleProfilePatch(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    c.header('Cache-Control', 'no-store')
    const csrfBlocked = checkSameOriginCsrf(c)
    if (csrfBlocked) return csrfBlocked
    const user = await getSession(c)
    if (!user) return c.json({ error: 'Authentication required' }, 401)
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }
    const parsed = profilePatchSchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', issues: parsed.error.issues }, 400)
    }
    const store = storeOf(env)
    if (!store) return c.json({ error: 'Database unavailable' }, 503)
    const existing = await store.getProfile(user.account)
    const now = Date.now()
    const nextDisplayName =
      parsed.data.display_name !== undefined ? parsed.data.display_name : (existing?.display_name ?? '')
    const nextCompanyName =
      parsed.data.company_name !== undefined ? parsed.data.company_name : (existing?.company_name ?? null)
    const updated = await store.upsertProfile(user.account, {
      displayName: nextDisplayName,
      companyName: nextCompanyName,
      existing,
      nowMs: now,
    })
    setNavAuthHintCookie(c, updated.display_name || updated.email || 'Account', Boolean(user.pro))
    return c.json({ ok: true, profile: updated })
  }

  const visitorSchema = z.union([
    z.string().uuid(),
    z.string().regex(/^(?:v_|visitor-)[0-9a-zA-Z_-]{6,64}$/),
  ])

  async function handleGoogleStart(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    const url = new URL(c.req.url)
    const localHttp = isLocalHttpLoopback(c, env)
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || (url.protocol !== 'https:' && !localHttp)) {
      return c.json({ error: 'Google sign-in not configured' }, 503)
    }
    readAndCaptureAffiliateRef(c)
    const { verifier, challenge } = await createPkcePair()
    const oauthCookie = oauthStateCookieSpec(c, env, 'oauth')
    setCookie(c, oauthCookie.name, verifier, oauthCookie.opts)
    const rawNext = c.req.query('next')
    if (rawNext !== undefined) {
      const nextSpec = oauthStateCookieSpec(c, env, 'oauth-next')
      setCookie(c, nextSpec.name, sanitizeNextPath(rawNext), nextSpec.opts)
    }
    const visitor = visitorSchema.safeParse(c.req.query('visitor'))
    if (visitor.success) {
      const visitSpec = oauthStateCookieSpec(c, env, 'visit')
      setCookie(c, visitSpec.name, visitor.data, visitSpec.opts)
    }
    const oauthAttr = extractOAuthAttributionFromRequest({
      url: c.req.url,
      headers: new Headers(
        Object.entries({
          cookie: c.req.header('cookie') ?? '',
          'x-aisaas-qa': c.req.header('x-aisaas-qa') ?? '',
        }).filter(([, v]) => v.length > 0),
      ),
    })
    if (oauthAttr) {
      const utmSpec = oauthStateCookieSpec(c, env, 'oauth-utm')
      setCookie(c, utmSpec.name, serializeOAuthUtmCookieValue(oauthAttr), utmSpec.opts)
    }
    return c.redirect(
      buildOAuthAuthorizeUrl({
        provider: 'google',
        clientId: env.GOOGLE_CLIENT_ID,
        redirectUri: url.origin + OAUTH_CALLBACK_PATH,
        state: await sha256HexAsync('state:' + verifier),
        codeChallenge: challenge,
        scopes: ['openid', 'email', 'profile'],
      }),
    )
  }

  async function handleGoogleCallback(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    const url = new URL(c.req.url)
    const localHttp = isLocalHttpLoopback(c, env)
    const code = c.req.query('code')
    const oauthCookie = oauthStateCookieSpec(c, env, 'oauth')
    const nextSpec = oauthStateCookieSpec(c, env, 'oauth-next')
    const visitSpec = oauthStateCookieSpec(c, env, 'visit')
    const utmSpec = oauthStateCookieSpec(c, env, 'oauth-utm')
    const verifier = getCookie(c, oauthCookie.name)
    const nextCookie = getCookie(c, nextSpec.name)
    const oauthAttr = parseOAuthUtmCookieValue(getCookie(c, utmSpec.name))
    deleteCookie(c, oauthCookie.name, oauthCookie.opts)
    deleteCookie(c, nextSpec.name, nextSpec.opts)
    deleteCookie(c, utmSpec.name, utmSpec.opts)
    const expectedOAuthState = verifier ? await sha256HexAsync('state:' + verifier) : ''
    const incomingOAuthState = c.req.query('state') ?? ''
    if (
      !code ||
      !verifier ||
      !env.GOOGLE_CLIENT_SECRET ||
      !env.GOOGLE_CLIENT_ID ||
      (url.protocol !== 'https:' && !localHttp) ||
      !incomingOAuthState ||
      !timingSafeEqualString(incomingOAuthState, expectedOAuthState)
    ) {
      return c.json({ error: 'Invalid callback' }, 400)
    }
    const token = await workerdFetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        code,
        code_verifier: verifier,
        redirect_uri: url.origin + OAUTH_CALLBACK_PATH,
        grant_type: 'authorization_code',
      }),
    })
    const auth = z
      .object({ access_token: z.string().min(1) })
      .safeParse(token.ok ? await token.json() : null)
    if (!auth.success) return c.json({ error: 'Google token exchange failed' }, 401)
    const info = await workerdFetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: 'Bearer ' + auth.data.access_token },
    })
    const profile = z
      .object({
        sub: z.string().min(1),
        email_verified: z.literal(true),
        email: z.string().min(1).optional(),
        name: z.string().optional(),
        picture: z.string().optional(),
      })
      .safeParse(info.ok ? await info.json() : null)
    if (!profile.success) return c.json({ error: 'Unverified Google account' }, 401)
    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)
    const store = storeOf(env)
    const id = await sha256HexAsync('google:' + profile.data.sub)
    const sid = crypto.randomUUID()
    const now = Date.now()
    const displayName = profile.data.name ?? ''
    const email = profile.data.email ?? null
    const avatarUrl = profile.data.picture ?? null
    const visitor = getCookie(c, visitSpec.name)
    deleteCookie(c, visitSpec.name, visitSpec.opts)
    const isNewAccount = hooks.onAccountCreated
      ? !(store
          ? await store.hasAccount(id)
          : Boolean(await first<{ id: string }>(db.prepare('SELECT id FROM accounts WHERE id=?').bind(id))))
      : false
    const sidHash = await sha256HexAsync(sid)
    const signInEventProps: Record<string, unknown> = {
      ...(oauthAttr?.utm_source ? { utm_source: oauthAttr.utm_source } : {}),
      ...(oauthAttr?.utm_medium ? { utm_medium: oauthAttr.utm_medium } : {}),
      ...(oauthAttr?.utm_campaign ? { utm_campaign: oauthAttr.utm_campaign } : {}),
      ...(oauthAttr?.first_touch_utm_source
        ? { first_touch_utm_source: oauthAttr.first_touch_utm_source }
        : {}),
      ...(oauthAttr?.qa ? { qa: true } : {}),
    }
    await db.batch([
      ...(config.analytics
        ? [config.analytics.recordEvent(c, 'signed_in', signInEventProps, crypto.randomUUID(), visitor)]
        : []),
      db.prepare('INSERT OR IGNORE INTO accounts(id) VALUES(?)').bind(id),
      db.prepare('INSERT INTO sessions(id,account,expires) VALUES (?,?,?)').bind(
        sidHash,
        id,
        now + 86400000,
      ),
    ])
    await recordSessionAuthProvider(db, sidHash, id, 'google', now)
    await persistOAuthProfile(env, {
      accountId: id,
      email,
      displayName,
      avatarUrl,
      nowMs: now,
    })
    if (isNewAccount) {
      await runHook('onAccountCreated', hooks.onAccountCreated, {
        env,
        db,
        accountId: id,
        email,
        displayName,
        avatarUrl,
      })
    }
    const [accountRow, savedProfile] = await Promise.all([
      first<{ pro: number }>(db.prepare('SELECT pro FROM accounts WHERE id=?').bind(id)).catch(() => null),
      loadAccountProfile(env, id).catch(() => null),
    ])
    setCookie(c, 'mp', sid, sessionCookieOpts(c, env, 86400))
    setNavAuthHintCookie(
      c,
      savedProfile?.display_name || displayName || email || 'Account',
      Boolean(accountRow?.pro),
      86400,
    )
    return c.redirect(sanitizeNextPath(nextCookie))
  }

  // ---- Passwordless Email Magic Link / OTP & Non-Prod QA Session ------------

  const emailStartSchema = z.object({
    email: z.string().trim().min(3).max(254),
    next: z.string().trim().max(512).optional(),
    visitor: z.string().trim().max(128).optional(),
  })

  async function issueAuthenticatedSession(
    c: CommerceContext,
    env: CommerceEnv,
    db: CommerceDb,
    input: {
      accountId: string
      email: string | null
      displayName: string
      authProvider?: CommerceAuthProvider
      pro?: boolean
      visitor?: string
    },
  ): Promise<{ sid: string; isNewAccount: boolean; pro: boolean }> {
    const store = storeOf(env)
    const sid = crypto.randomUUID()
    const sidHash = await sha256HexAsync(sid)
    const now = Date.now()
    const isNewAccount = hooks.onAccountCreated
      ? !(store
          ? await store.hasAccount(input.accountId)
          : Boolean(
              await first<{ id: string }>(
                db.prepare('SELECT id FROM accounts WHERE id=?').bind(input.accountId),
              ),
            ))
      : false

    await db.batch([
      ...(config.analytics
        ? [config.analytics.recordEvent(c, 'signed_in', {}, crypto.randomUUID(), input.visitor)]
        : []),
      db.prepare('INSERT OR IGNORE INTO accounts(id) VALUES(?)').bind(input.accountId),
      db.prepare('INSERT INTO sessions(id,account,expires) VALUES (?,?,?)').bind(
        sidHash,
        input.accountId,
        now + 86400000,
      ),
    ])

    if (input.authProvider) {
      await recordSessionAuthProvider(db, sidHash, input.accountId, input.authProvider, now)
    }

    if (input.pro !== undefined) {
      if (store) {
        await store.setPro(input.accountId, input.pro)
      } else {
        await db
          .prepare('UPDATE accounts SET pro=? WHERE id=?')
          .bind(input.pro ? 1 : 0, input.accountId)
          .run()
      }
    }

    await persistOAuthProfile(env, {
      accountId: input.accountId,
      email: input.email,
      displayName: input.displayName,
      avatarUrl: null,
      nowMs: now,
    })

    if (isNewAccount) {
      await runHook('onAccountCreated', hooks.onAccountCreated, {
        env,
        db,
        accountId: input.accountId,
        email: input.email,
        displayName: input.displayName,
        avatarUrl: null,
      })
    }

    const [accountRow, savedProfile] = await Promise.all([
      first<{ pro: number }>(db.prepare('SELECT pro FROM accounts WHERE id=?').bind(input.accountId)).catch(
        () => null,
      ),
      loadAccountProfile(env, input.accountId).catch(() => null),
    ])
    const effectivePro = input.pro ?? Boolean(accountRow?.pro)
    setCookie(c, 'mp', sid, sessionCookieOpts(c, env, 86400))
    setNavAuthHintCookie(
      c,
      savedProfile?.display_name || input.displayName || input.email || 'Account',
      effectivePro,
      86400,
    )
    return { sid, isNewAccount, pro: effectivePro }
  }

  async function handleEmailStart(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    c.header('Cache-Control', 'no-store')
    const csrfBlocked = checkSameOriginCsrf(c)
    if (csrfBlocked) return csrfBlocked
    const adapter = resolveEmailAuthAdapter(env)
    if (!adapter || (!adapter.sendChallenge && !adapter.sender)) {
      return c.json({ error: 'Email sign-in is not configured' }, 503)
    }
    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)

    const body = await readOptionalJson(c)
    if (!body.ok) return c.json({ error: 'Invalid JSON body' }, 400)
    const parsed = emailStartSchema.safeParse(body.value)
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', issues: parsed.error.issues }, 400)
    }
    const email = normalizeEmail(parsed.data.email)
    if (!isValidEmail(email)) {
      return c.json({ error: 'Invalid email address', code: 'INVALID_EMAIL' }, 400)
    }

    await ensureCommerceSchema(db)
    const nowMs = Date.now()
    const ttlMs = Math.max(60_000, Math.floor(adapter.ttlMs ?? 15 * 60_000))
    const expiresAt = nowMs + ttlMs
    const expiresInMinutes = Math.max(1, Math.round(ttlMs / 60_000))

    // Rate limit per email: max 5 challenges within 15 minutes
    const recentRow = await first<{ cnt: number }>(
      db
        .prepare('SELECT COUNT(*) AS cnt FROM auth_email_challenges WHERE email=? AND created_at>?')
        .bind(email, nowMs - 15 * 60_000),
    ).catch(() => null)
    if ((recentRow?.cnt ?? 0) >= 5) {
      return c.json({ error: 'Too many sign-in attempts. Please wait a few minutes.', code: 'RATE_LIMITED' }, 429)
    }

    const tokenBytes = new Uint8Array(24)
    crypto.getRandomValues(tokenBytes)
    const rawToken = base64UrlEncodeBytes(tokenBytes)
    const otpBytes = new Uint32Array(1)
    crypto.getRandomValues(otpBytes)
    const otpCode = String(otpBytes[0]! % 1_000_000).padStart(6, '0')

    const challengeId = 'emc_' + crypto.randomUUID().replace(/-/g, '')
    const tokenHash = await sha256HexAsync('magic:' + rawToken)
    const codeHash = await sha256HexAsync(`otp:${email}:${otpCode}`)
    const nextPath = sanitizeNextPath(parsed.data.next ?? c.req.query('next'))
    const visitorCheck = visitorSchema.safeParse(parsed.data.visitor)
    const visitorId = visitorCheck.success ? visitorCheck.data : null

    await db
      .prepare(
        `INSERT INTO auth_email_challenges (
          challenge_id, email, token_hash, code_hash, next_path, visitor_id, attempts, expires_at, consumed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, ?)`,
      )
      .bind(challengeId, email, tokenHash, codeHash, nextPath, visitorId, expiresAt, nowMs)
      .run()

    const origin = new URL(c.req.url).origin
    const magicLinkUrl = `${origin}${EMAIL_VERIFY_PATH}?token=${encodeURIComponent(rawToken)}`
    const appName = adapter.appName?.trim() || 'your account'

    if (adapter.sendChallenge) {
      await adapter.sendChallenge({
        email,
        code: otpCode,
        magicLinkUrl,
        expiresInMinutes,
        env,
      })
    } else if (adapter.sender) {
      const sendRes = await adapter.sender.send({
        to: email,
        ...(adapter.from ? { from: adapter.from } : {}),
        subject: `Your ${appName} sign-in code: ${otpCode}`,
        html: `<p>Your sign-in code is <strong style="font-size:20px;letter-spacing:2px">${escapeHtmlAttr(otpCode)}</strong> (expires in ${expiresInMinutes} minutes).</p><p>Or click to sign in directly: <a href="${escapeHtmlAttr(magicLinkUrl)}">Sign in to ${escapeHtmlAttr(appName)}</a></p>`,
        text: `Your ${appName} sign-in code is ${otpCode} (expires in ${expiresInMinutes} minutes).\n\nOr open: ${magicLinkUrl}`,
      })
      if (!sendRes.ok) {
        return c.json({ error: 'Failed to send sign-in email', code: 'EMAIL_SEND_FAILED' }, 502)
      }
    }

    return c.json({
      ok: true,
      sent: true,
      expires_in_seconds: Math.round(ttlMs / 1000),
    })
  }

  async function resolveAccountIdForVerifiedEmail(
    db: CommerceDb,
    rawEmail: string,
  ): Promise<string> {
    const normalized = normalizeEmail(rawEmail)
    try {
      const existingByProfile = await first<{ id: string }>(
        db
          .prepare(
            `SELECT a.id AS id
             FROM accounts a
             JOIN account_profiles p ON p.account = a.id
             WHERE LOWER(p.email) = LOWER(?)
             ORDER BY a.pro DESC, p.created_at ASC
             LIMIT 1`,
          )
          .bind(normalized),
      )
      if (existingByProfile?.id) {
        return existingByProfile.id
      }
    } catch {
      // ignore if account_profiles is absent on minimal custom DB
    }

    try {
      const existingByAccountEmail = await first<{ id: string }>(
        db
          .prepare(
            `SELECT id FROM accounts WHERE LOWER(email) = LOWER(?) LIMIT 1`,
          )
          .bind(normalized),
      )
      if (existingByAccountEmail?.id) {
        return existingByAccountEmail.id
      }
    } catch {
      // standard accounts schema only has (id, pro) without email column
    }

    return sha256HexAsync('email:' + normalized)
  }

  async function handleEmailVerifyGet(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    c.header('Cache-Control', 'no-store')
    const rawToken = nonEmpty(c.req.query('token'))
    if (!rawToken) return c.json({ error: 'Missing verification token' }, 400)
    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)
    await ensureCommerceSchema(db)

    const nowMs = Date.now()
    const tokenHash = await sha256HexAsync('magic:' + rawToken)
    const row = await first<{
      challenge_id: string
      email: string
      next_path: string
      visitor_id: string | null
      expires_at: number
      consumed_at: number | null
    }>(
      db
        .prepare(
          'SELECT challenge_id, email, next_path, visitor_id, expires_at, consumed_at FROM auth_email_challenges WHERE token_hash=?',
        )
        .bind(tokenHash),
    )
    if (!row || row.consumed_at !== null || row.expires_at <= nowMs) {
      return c.json({ error: 'Invalid or expired sign-in link', code: 'INVALID_OR_EXPIRED_TOKEN' }, 401)
    }

    const consumeRes = await db
      .prepare('UPDATE auth_email_challenges SET consumed_at=? WHERE challenge_id=? AND consumed_at IS NULL')
      .bind(nowMs, row.challenge_id)
      .run()
    const changes = extractRunChanges(consumeRes)
    if (changes !== null && changes === 0) {
      return c.json({ error: 'Sign-in link already used', code: 'INVALID_OR_EXPIRED_TOKEN' }, 401)
    }

    const normalizedRowEmail = normalizeEmail(row.email)
    const accountId = await resolveAccountIdForVerifiedEmail(db, normalizedRowEmail)
    await issueAuthenticatedSession(c, env, db, {
      accountId,
      email: normalizedRowEmail,
      displayName: normalizedRowEmail.split('@')[0] ?? '',
      authProvider: 'email',
      ...(row.visitor_id ? { visitor: row.visitor_id } : {}),
    })
    return c.redirect(sanitizeNextPath(row.next_path))
  }

  const emailVerifyPostSchema = z.object({
    email: z.string().trim().optional(),
    code: z.string().trim().optional(),
    token: z.string().trim().optional(),
  })

  async function handleEmailVerifyPost(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    c.header('Cache-Control', 'no-store')
    const csrfBlocked = checkSameOriginCsrf(c)
    if (csrfBlocked) return csrfBlocked
    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)
    await ensureCommerceSchema(db)

    const body = await readOptionalJson(c)
    if (!body.ok) return c.json({ error: 'Invalid JSON body' }, 400)
    const parsed = emailVerifyPostSchema.safeParse(body.value)
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', issues: parsed.error.issues }, 400)
    }

    const nowMs = Date.now()
    const rawToken = nonEmpty(parsed.data.token)
    let matchedEmail: string | null = null
    let nextPath = '/account'
    let visitorId: string | undefined

    if (rawToken) {
      const tokenHash = await sha256HexAsync('magic:' + rawToken)
      const row = await first<{
        challenge_id: string
        email: string
        next_path: string
        visitor_id: string | null
        expires_at: number
        consumed_at: number | null
      }>(
        db
          .prepare(
            'SELECT challenge_id, email, next_path, visitor_id, expires_at, consumed_at FROM auth_email_challenges WHERE token_hash=?',
          )
          .bind(tokenHash),
      )
      if (!row || row.consumed_at !== null || row.expires_at <= nowMs) {
        return c.json({ error: 'Invalid or expired token', code: 'INVALID_OR_EXPIRED_TOKEN' }, 401)
      }
      const consumeRes = await db
        .prepare('UPDATE auth_email_challenges SET consumed_at=? WHERE challenge_id=? AND consumed_at IS NULL')
        .bind(nowMs, row.challenge_id)
        .run()
      if (extractRunChanges(consumeRes) === 0) {
        return c.json({ error: 'Token already used', code: 'INVALID_OR_EXPIRED_TOKEN' }, 401)
      }
      matchedEmail = row.email
      nextPath = row.next_path
      visitorId = row.visitor_id ?? undefined
    } else {
      const email = normalizeEmail(parsed.data.email ?? '')
      const code = (parsed.data.code ?? '').trim()
      if (!isValidEmail(email) || !/^\d{6}$/.test(code)) {
        return c.json({ error: 'Valid email and 6-digit code are required', code: 'INVALID_CODE' }, 400)
      }
      const latest = await first<{
        challenge_id: string
        code_hash: string
        next_path: string
        visitor_id: string | null
        attempts: number
        expires_at: number
      }>(
        db
          .prepare(
            'SELECT challenge_id, code_hash, next_path, visitor_id, attempts, expires_at FROM auth_email_challenges WHERE email=? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1',
          )
          .bind(email),
      )
      if (!latest || latest.expires_at <= nowMs || latest.attempts >= 5) {
        return c.json({ error: 'Invalid or expired code', code: 'INVALID_OR_EXPIRED_CODE' }, 401)
      }
      const expectedCodeHash = await sha256HexAsync(`otp:${email}:${code}`)
      if (!timingSafeEqualString(expectedCodeHash, latest.code_hash)) {
        await db
          .prepare('UPDATE auth_email_challenges SET attempts = attempts + 1 WHERE challenge_id=?')
          .bind(latest.challenge_id)
          .run()
        return c.json({ error: 'Invalid verification code', code: 'INVALID_OR_EXPIRED_CODE' }, 401)
      }
      const consumeRes = await db
        .prepare('UPDATE auth_email_challenges SET consumed_at=? WHERE challenge_id=? AND consumed_at IS NULL')
        .bind(nowMs, latest.challenge_id)
        .run()
      if (extractRunChanges(consumeRes) === 0) {
        return c.json({ error: 'Code already used', code: 'INVALID_OR_EXPIRED_CODE' }, 401)
      }
      matchedEmail = email
      nextPath = latest.next_path
      visitorId = latest.visitor_id ?? undefined
    }

    const normalizedMatchedEmail = normalizeEmail(matchedEmail)
    const accountId = await resolveAccountIdForVerifiedEmail(db, normalizedMatchedEmail)
    const issued = await issueAuthenticatedSession(c, env, db, {
      accountId,
      email: normalizedMatchedEmail,
      displayName: normalizedMatchedEmail.split('@')[0] ?? '',
      authProvider: 'email',
      visitor: visitorId,
    })

    return c.json({
      ok: true,
      authenticated: true,
      auth_provider: 'email',
      account: { id: accountId, email: normalizedMatchedEmail, pro: issued.pro, auth_provider: 'email' },
      next: sanitizeNextPath(nextPath),
    })
  }

  const qaSessionSchema = z
    .object({
      account_id: z.string().trim().min(1).max(128).optional(),
      email: z.string().trim().max(254).optional(),
      display_name: z.string().trim().max(120).optional(),
      pro: z.boolean().optional(),
      plan: z.string().trim().max(64).optional(),
    })
    .optional()

  async function handleQaSession(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    c.header('Cache-Control', 'no-store')
    const envName = (env.ENVIRONMENT ?? 'production').trim().toLowerCase()
    // Strictly 404 in production (and any unknown env; only enabled in explicit 'local' or 'sandbox')
    if (envName !== 'local' && envName !== 'sandbox') {
      return c.text('Not Found', 404)
    }

    const expectedSecret = nonEmpty(env.AISAAS_QA_AUTH_SECRET)
    if (!expectedSecret) {
      return c.json({ error: 'QA auth secret not configured' }, 503)
    }

    const authHeader = c.req.header('authorization')?.trim() ?? ''
    const bearerPrefix = 'bearer '
    const providedSecret =
      authHeader.toLowerCase().startsWith(bearerPrefix)
        ? authHeader.slice(bearerPrefix.length).trim()
        : ''
    if (!providedSecret || !timingSafeEqualString(providedSecret, expectedSecret)) {
      return c.json({ error: 'Invalid QA authorization token' }, 401)
    }

    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)

    const body = await readOptionalJson(c)
    if (!body.ok) return c.json({ error: 'Invalid JSON body' }, 400)
    const parsed = qaSessionSchema.safeParse(body.value)
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', issues: parsed.error.issues }, 400)
    }

    const email = parsed.data?.email ? normalizeEmail(parsed.data.email) : 'qa@aisaas.internal'
    const accountId =
      parsed.data?.account_id ?? (await sha256HexAsync('qa:' + email))
    const displayName = parsed.data?.display_name ?? 'QA Walkthrough'
    const normalizedPlan = parsed.data?.plan ? catalog.normalize(parsed.data.plan) : null
    const grantPro =
      parsed.data?.pro !== undefined
        ? parsed.data.pro
        : normalizedPlan
          ? catalog.grantsPro(catalog.byId.get(normalizedPlan))
          : false

    const issued = await issueAuthenticatedSession(c, env, db, {
      accountId,
      email,
      displayName,
      authProvider: 'qa_session',
      pro: grantPro,
    })

    if (normalizedPlan && grantPro) {
      await persistBillingOrder(env, {
        id: 'qa-' + crypto.randomUUID().slice(0, 12),
        accountId,
        plan: normalizedPlan,
        provider: 'sandbox',
        amountCents: 0,
        currency: 'USD',
        status: 'paid',
        createdAt: Date.now(),
      })
    }

    return c.json({
      ok: true,
      qa: true,
      auth_provider: 'qa_session',
      account: {
        id: accountId,
        email,
        display_name: displayName,
        pro: issued.pro,
        active_plan: normalizedPlan,
        auth_provider: 'qa_session',
      },
    })
  }

  const sandboxActivateSchema = z
    .object({
      plan: z
        .string()
        .min(1)
        .refine((v) => catalog.normalize(v) !== null, { message: 'Unknown billing plan' })
        .optional(),
      amount_cents: z.number().int().min(0).max(1_000_000).optional(),
    })
    .optional()

  const sandboxForbidden = (c: CommerceContext) =>
    c.json({ error: 'Sandbox rehearsal endpoints are disabled in production' }, 403)

  async function handleSandboxActivate(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    c.header('Cache-Control', 'no-store')
    const csrfBlocked = checkSameOriginCsrf(c)
    if (csrfBlocked) return csrfBlocked
    if (!isSandboxRehearsalAllowed(env)) return sandboxForbidden(c)
    const user = await getSession(c)
    if (!user) return c.json({ error: 'Authentication required' }, 401)
    const body = await readOptionalJson(c)
    if (!body.ok) return c.json({ error: 'Invalid JSON body' }, 400)
    const parsed = sandboxActivateSchema.safeParse(body.value)
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', issues: parsed.error.issues }, 400)
    }
    const plan = catalog.normalize(parsed.data?.plan) ?? catalog.defaultPlan
    const planDef = catalog.byId.get(plan) ?? null
    const amountCents = parsed.data?.amount_cents ?? planDef?.amountCents ?? 0
    const orderId = 'sbx-' + crypto.randomUUID().slice(0, 12)
    const now = Date.now()
    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)
    const store = storeOf(env)
    if (catalog.grantsPro(planDef)) {
      if (store) {
        await store.setPro(user.account, true)
      } else {
        await db.prepare('UPDATE accounts SET pro=1 WHERE id=?').bind(user.account).run()
      }
    }
    await persistBillingOrder(env, {
      id: orderId,
      accountId: user.account,
      plan,
      provider: 'sandbox',
      amountCents,
      currency: 'USD',
      status: 'paid',
      createdAt: now,
    })
    await runHook('onPaymentConfirmed', hooks.onPaymentConfirmed, {
      env,
      db,
      provider: 'sandbox',
      accountId: user.account,
      planId: plan,
      plan: planDef,
      transactionId: orderId,
      subscriptionId: null,
      amountCents,
      currency: 'USD',
      eventId: orderId,
      occurredAt: new Date(now).toISOString(),
    })
    return c.json({
      ok: true,
      pro: catalog.grantsPro(planDef) ? true : Boolean(user.pro),
      order: {
        id: orderId,
        account: user.account,
        plan,
        provider: 'sandbox',
        amount_cents: amountCents,
        currency: 'USD',
        status: 'paid',
        created_at: now,
      },
    })
  }

  async function handleSandboxRefund(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    c.header('Cache-Control', 'no-store')
    const csrfBlocked = checkSameOriginCsrf(c)
    if (csrfBlocked) return csrfBlocked
    if (!isSandboxRehearsalAllowed(env)) return sandboxForbidden(c)
    const user = await getSession(c)
    if (!user) return c.json({ error: 'Authentication required' }, 401)
    const orderId = 'sbx-ref-' + crypto.randomUUID().slice(0, 12)
    const now = Date.now()
    const plan = catalog.defaultPlan
    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)
    const store = storeOf(env)
    if (store) {
      await store.setPro(user.account, false)
    } else {
      await db.prepare('UPDATE accounts SET pro=0 WHERE id=?').bind(user.account).run()
    }
    await persistBillingOrder(env, {
      id: orderId,
      accountId: user.account,
      plan,
      provider: 'sandbox',
      amountCents: 0,
      currency: 'USD',
      status: 'refunded',
      createdAt: now,
    })
    await runHook('onRefund', hooks.onRefund, {
      env,
      db,
      provider: 'sandbox',
      accountId: user.account,
      planId: plan,
      plan: catalog.byId.get(plan) ?? null,
      transactionId: orderId,
      subscriptionId: null,
      amountCents: 0,
      currency: 'USD',
      eventId: orderId,
      occurredAt: new Date(now).toISOString(),
      partial: false,
      chargeback: false,
    })
    return c.json({
      ok: true,
      pro: false,
      order: {
        id: orderId,
        account: user.account,
        plan,
        provider: 'sandbox',
        amount_cents: 0,
        currency: 'USD',
        status: 'refunded',
        created_at: now,
      },
    })
  }

  const checkoutBodySchema = z
    .object({
      plan: z.string().trim().min(1).max(64).optional(),
      via: z.string().trim().max(64).optional(),
      ref: z.string().trim().max(64).optional(),
    })
    .optional()
  const paddleTransactionResponseSchema = z.object({
    data: z.object({
      id: z.string().regex(/^txn_[a-z0-9]+$/),
      checkout: z.object({ url: z.string().nullable().optional() }).nullable().optional(),
    }),
  })

  function ensureStripeConfigured(c: CommerceContext, env: CommerceEnv, requireWebhook = false): Response | null {
    const resolvedEnv = resolveRuntimeEnvironment(env, 'stripe')
    const isHttps = new URL(c.req.url).protocol === 'https:'
    const sk = nonEmpty(env.STRIPE_SECRET_KEY)
    const wh = nonEmpty(env.STRIPE_WEBHOOK_SECRET)
    if (requireWebhook ? !wh : (!sk || !wh)) {
      return c.json({ error: 'Billing unavailable' }, 503)
    }
    if (resolvedEnv.appEnv === 'unknown' && resolvedEnv.rawAppEnv !== null) {
      return c.json(
        { error: 'Billing unavailable', code: 'UNKNOWN_ENVIRONMENT', diagnostics: resolvedEnv.diagnostics },
        503,
      )
    }
    if (resolvedEnv.hasConflict) {
      return c.json(
        {
          error:
            resolvedEnv.appEnv === 'production'
              ? 'Production billing misconfigured'
              : 'Sandbox billing unavailable',
          code: 'ENV_CONFLICT',
          diagnostics: resolvedEnv.diagnostics,
        },
        503,
      )
    }
    if (resolvedEnv.appEnv === 'production') {
      if (!isHttps) {
        return c.json({ error: 'Production billing misconfigured' }, 503)
      }
      return null
    }
    if (resolvedEnv.appEnv === 'sandbox') {
      if (!isHttps) {
        return c.json({ error: 'Sandbox billing unavailable' }, 503)
      }
      return null
    }
    if (resolvedEnv.appEnv === 'local' || resolvedEnv.rawAppEnv === null) return null
    return c.json({ error: 'Billing unavailable' }, 503)
  }

  function ensurePolarConfigured(c: CommerceContext, env: CommerceEnv, requireWebhook = false): Response | null {
    const resolvedEnv = resolveRuntimeEnvironment(env, 'polar')
    const isHttps = new URL(c.req.url).protocol === 'https:'
    const token = nonEmpty(env.POLAR_ACCESS_TOKEN)
    const wh = nonEmpty(env.POLAR_WEBHOOK_SECRET)
    if (requireWebhook ? !wh : (!token || !wh)) {
      return c.json({ error: 'Billing unavailable' }, 503)
    }
    if (resolvedEnv.appEnv === 'unknown' && resolvedEnv.rawAppEnv !== null) {
      return c.json(
        { error: 'Billing unavailable', code: 'UNKNOWN_ENVIRONMENT', diagnostics: resolvedEnv.diagnostics },
        503,
      )
    }
    if (resolvedEnv.hasConflict) {
      return c.json(
        {
          error:
            resolvedEnv.appEnv === 'production'
              ? 'Production billing misconfigured'
              : 'Sandbox billing unavailable',
          code: 'ENV_CONFLICT',
          diagnostics: resolvedEnv.diagnostics,
        },
        503,
      )
    }
    if (resolvedEnv.appEnv === 'production') {
      if (!isHttps) {
        return c.json({ error: 'Production billing misconfigured' }, 503)
      }
      return null
    }
    if (resolvedEnv.appEnv === 'sandbox') {
      if (!isHttps) {
        return c.json({ error: 'Sandbox billing unavailable' }, 503)
      }
      return null
    }
    if (resolvedEnv.appEnv === 'local' || resolvedEnv.rawAppEnv === null) return null
    return c.json({ error: 'Billing unavailable' }, 503)
  }

  function ensureCreemConfigured(c: CommerceContext, env: CommerceEnv, requireWebhook = false): Response | null {
    const resolvedEnv = resolveRuntimeEnvironment(env, 'creem')
    const isHttps = new URL(c.req.url).protocol === 'https:'
    const apiKey = nonEmpty(env.CREEM_API_KEY)
    const wh = nonEmpty(env.CREEM_WEBHOOK_SECRET)
    if (requireWebhook ? !wh : (!apiKey || !wh)) {
      return c.json({ error: 'Billing unavailable' }, 503)
    }
    if (resolvedEnv.appEnv === 'unknown' && resolvedEnv.rawAppEnv !== null) {
      return c.json(
        { error: 'Billing unavailable', code: 'UNKNOWN_ENVIRONMENT', diagnostics: resolvedEnv.diagnostics },
        503,
      )
    }
    if (resolvedEnv.hasConflict) {
      return c.json(
        {
          error:
            resolvedEnv.appEnv === 'production'
              ? 'Production billing misconfigured'
              : 'Sandbox billing unavailable',
          code: 'ENV_CONFLICT',
          diagnostics: resolvedEnv.diagnostics,
        },
        503,
      )
    }
    if (resolvedEnv.appEnv === 'production') {
      if (!isHttps) {
        return c.json({ error: 'Production billing misconfigured' }, 503)
      }
      return null
    }
    if (resolvedEnv.appEnv === 'sandbox') {
      if (!isHttps) {
        return c.json({ error: 'Sandbox billing unavailable' }, 503)
      }
      return null
    }
    if (resolvedEnv.appEnv === 'local' || resolvedEnv.rawAppEnv === null) return null
    return c.json({ error: 'Billing unavailable' }, 503)
  }

  async function isDuplicateActivePlanPurchase(
    env: CommerceEnv,
    db: CommerceDb,
    user: CommerceSession,
    targetPlanId: string,
  ): Promise<boolean> {
    if (!user.pro) return false
    const targetPlan = catalog.byId.get(targetPlanId)
    if (!catalog.grantsPro(targetPlan)) return false
    if (targetPlan?.repeatable === true) return false
    const currentActivePlan = await resolveActivePlan(env, user.account, true)
    // Block duplicate purchase of the same active plan, AND block Lifetime/one-time Pro holders
    // from double-billing into any recurring subscription Pro plan. Still allow subscription
    // upgrades such as pro_monthly -> pro_annual or pro_monthly -> lifetime!
    if (currentActivePlan) {
      if (currentActivePlan === targetPlanId) return true
      const normalizedCurrent = catalog.normalize(currentActivePlan) ?? currentActivePlan
      if (normalizedCurrent === targetPlanId) return true
      const currentPlan = catalog.byId.get(normalizedCurrent)
      const currentMode = currentPlan?.mode as string | undefined
      const isActiveLifetimePro = currentPlan
        ? catalog.grantsPro(currentPlan) &&
          currentPlan.repeatable !== true &&
          (currentMode === 'one_time' ||
            currentMode === 'payment' ||
            normalizedCurrent.toLowerCase() === 'lifetime')
        : normalizedCurrent.toLowerCase() === 'lifetime'
      if (isActiveLifetimePro && targetPlan?.mode === 'subscription') {
        return true
      }
      return false
    }
    // Legacy fallback when active plan cannot be determined: block only if target is the default subscription plan
    return targetPlan?.mode === 'subscription' && targetPlanId === catalog.defaultPlan
  }

  async function handleStripeCheckout(
    c: CommerceContext,
    env: CommerceEnv,
    db: CommerceDb,
    user: CommerceSession,
    resolved: ResolvedPlanPrice,
    origin: string,
    affiliateRef: string | null,
  ): Promise<Response> {
    const blocked = ensureStripeConfigured(c, env, false)
    if (blocked) return blocked
    const hasAnyPriceId = catalog.plans.some((p) => catalog.priceFor(env, p, 'stripe').priceId)
    if (!nonEmpty(env.STRIPE_SECRET_KEY) || !hasAnyPriceId) {
      return c.json({ error: 'Configure Stripe credentials' }, 503)
    }
    if (!resolved.priceId) {
      return c.json(
        {
          error: `Selected plan "${resolved.plan}" is not configured for Stripe checkout (missing ${resolved.envVar})`,
          code: 'PLAN_NOT_CONFIGURED',
          plan: resolved.plan,
        },
        400,
      )
    }

    await ensureCommerceSchema(db)
    if (await isDuplicateActivePlanPurchase(env, db, user, resolved.plan)) {
      return c.json({ error: 'Already subscribed to this plan', code: 'ALREADY_SUBSCRIBED' }, 409)
    }

    const checkoutPlanDef = catalog.byId.get(resolved.plan) ?? null
    const stripeMode = checkoutPlanDef?.mode === 'subscription' ? 'subscription' : 'payment'
    const profile = await loadAccountProfile(env, user.account)
    let existingCustomer: { customer_id: string } | null = null
    try {
      existingCustomer = await first<{ customer_id: string }>(
        db
          .prepare(
            "SELECT customer_id FROM paddle_customers WHERE account=? AND customer_id LIKE 'cus_%' ORDER BY updated_at DESC LIMIT 1",
          )
          .bind(user.account),
      )
    } catch {
      existingCustomer = null
    }

    const params = new URLSearchParams()
    params.set('mode', stripeMode)
    params.set('line_items[0][price]', resolved.priceId)
    params.set('line_items[0][quantity]', '1')
    params.set('client_reference_id', user.account)
    params.set('success_url', `${origin}/account?checkout=success&session_id={CHECKOUT_SESSION_ID}`)
    params.set('cancel_url', `${origin}/billing?checkout=canceled`)
    params.set('metadata[user_id]', user.account)
    params.set('metadata[account_id]', user.account)
    params.set('metadata[plan]', resolved.plan)
    if (affiliateRef) {
      params.set('metadata[affiliate_ref]', affiliateRef)
      params.set('metadata[via]', affiliateRef)
    }
    if (stripeMode === 'subscription') {
      params.set('subscription_data[metadata][user_id]', user.account)
      params.set('subscription_data[metadata][account_id]', user.account)
      params.set('subscription_data[metadata][plan]', resolved.plan)
      if (affiliateRef) {
        params.set('subscription_data[metadata][affiliate_ref]', affiliateRef)
      }
    } else {
      params.set('payment_intent_data[metadata][user_id]', user.account)
      params.set('payment_intent_data[metadata][account_id]', user.account)
      params.set('payment_intent_data[metadata][plan]', resolved.plan)
      if (affiliateRef) {
        params.set('payment_intent_data[metadata][affiliate_ref]', affiliateRef)
      }
    }
    if (existingCustomer?.customer_id) {
      params.set('customer', existingCustomer.customer_id)
    } else if (profile?.email) {
      params.set('customer_email', profile.email)
    }

    const res = await workerdFetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    })
    const rawText = await res.text()
    let parsedJson: Record<string, unknown> | null = null
    try {
      parsedJson = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null
    } catch {
      parsedJson = null
    }
    const sessionId = typeof parsedJson?.id === 'string' ? parsedJson.id : null
    const sessionUrl = typeof parsedJson?.url === 'string' ? safeHttpsCheckoutUrl(parsedJson.url) : null

    if (!res.ok || !sessionId || !sessionUrl) {
      const secrets = [env.STRIPE_SECRET_KEY, env.STRIPE_WEBHOOK_SECRET]
      const errObj =
        parsedJson && typeof parsedJson.error === 'object' && parsedJson.error
          ? (parsedJson.error as Record<string, unknown>)
          : null
      const code = sanitizePaddleCode(errObj?.code, secrets)
      const detail = sanitizePaddleDetail(errObj?.message ?? rawText, secrets, 200)
      return c.json(
        {
          error: code ? `Could not start Stripe checkout (${code})` : 'Could not start Stripe checkout',
          code: 'STRIPE_CHECKOUT_FAILED',
          stripe_status: res.status,
          stripe_error_code: code,
          ...(detail ? { stripe_error_detail: detail } : {}),
        },
        502,
      )
    }

    await ensureCommerceSchema(db)
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    await db.batch([
      ...(config.analytics
        ? [config.analytics.recordEvent(c, 'upgrade_intent', { placement: 'stripe' }, 'checkout-' + sessionId)]
        : []),
      db
        .prepare("INSERT INTO paddle_orders(transaction_id,account,price_id,status) VALUES(?,?,?,'pending')")
        .bind(sessionId, user.account, resolved.priceId),
      db
        .prepare(
          `INSERT INTO paddle_order_meta(transaction_id,account,plan,subscription_id,customer_id,updated_at)
           VALUES(?,?,?,NULL,?,?)
           ON CONFLICT(transaction_id) DO UPDATE SET plan=excluded.plan, updated_at=excluded.updated_at`,
        )
        .bind(sessionId, user.account, resolved.plan, existingCustomer?.customer_id ?? null, nowIso),
    ])
    await persistBillingOrder(env, {
      id: sessionId,
      accountId: user.account,
      plan: resolved.plan,
      provider: 'stripe',
      amountCents: checkoutPlanDef?.amountCents ?? 0,
      currency: 'USD',
      status: 'pending',
      createdAt: nowMs,
    })

    return c.json({
      provider: 'stripe',
      url: sessionUrl,
      checkout_url: sessionUrl,
      session_id: sessionId,
      transaction_id: sessionId,
      plan: resolved.plan,
      ...(affiliateRef ? { affiliate_ref: affiliateRef } : {}),
    })
  }

  async function handlePolarCheckout(
    c: CommerceContext,
    env: CommerceEnv,
    db: CommerceDb,
    user: CommerceSession,
    resolved: ResolvedPlanPrice,
    origin: string,
    affiliateRef: string | null,
  ): Promise<Response> {
    const blocked = ensurePolarConfigured(c, env, false)
    if (blocked) return blocked
    const hasAnyProductId = catalog.plans.some((p) => catalog.priceFor(env, p, 'polar').priceId)
    if (!nonEmpty(env.POLAR_ACCESS_TOKEN) || !hasAnyProductId) {
      return c.json({ error: 'Configure Polar credentials' }, 503)
    }
    if (!resolved.priceId) {
      return c.json(
        {
          error: `Selected plan "${resolved.plan}" is not configured for Polar checkout (missing ${resolved.envVar})`,
          code: 'PLAN_NOT_CONFIGURED',
          plan: resolved.plan,
        },
        400,
      )
    }

    await ensureCommerceSchema(db)
    if (await isDuplicateActivePlanPurchase(env, db, user, resolved.plan)) {
      return c.json({ error: 'Already subscribed to this plan', code: 'ALREADY_SUBSCRIBED' }, 409)
    }

    const checkoutPlanDef = catalog.byId.get(resolved.plan) ?? null
    const profile = await loadAccountProfile(env, user.account)
    const polarMode = resolvePolarEnvMode(env)
    const polarApiBase =
      polarMode === 'sandbox' ? 'https://sandbox-api.polar.sh' : 'https://api.polar.sh'
    const clientOrderId = `plr_${crypto.randomUUID().replace(/-/g, '')}`

    const payload: Record<string, unknown> = {
      products: [resolved.priceId],
      product_id: resolved.priceId,
      ...(resolved.priceId.startsWith('price_') ? { product_price_id: resolved.priceId } : {}),
      success_url: `${origin}/account?checkout=success&checkout_id={CHECKOUT_ID}`,
      ...(profile?.email ? { customer_email: profile.email } : {}),
      metadata: {
        account: user.account,
        account_id: user.account,
        user_id: user.account,
        plan: resolved.plan,
        order_id: clientOrderId,
        ...(affiliateRef ? { affiliate_ref: affiliateRef, via: affiliateRef } : {}),
      },
    }

    const res = await workerdFetch(`${polarApiBase}/v1/checkouts/`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + env.POLAR_ACCESS_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })
    const rawText = await res.text()
    let parsedJson: Record<string, unknown> | null = null
    try {
      parsedJson = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null
    } catch {
      parsedJson = null
    }
    const checkoutId = typeof parsedJson?.id === 'string' ? parsedJson.id : null
    const checkoutUrl = typeof parsedJson?.url === 'string' ? safeHttpsCheckoutUrl(parsedJson.url) : null

    if (!res.ok || !checkoutId || !checkoutUrl) {
      const secrets = [env.POLAR_ACCESS_TOKEN, env.POLAR_WEBHOOK_SECRET]
      const detail = sanitizePaddleDetail(parsedJson?.detail ?? rawText, secrets, 200)
      return c.json(
        {
          error: 'Could not start Polar checkout',
          code: 'POLAR_CHECKOUT_FAILED',
          polar_status: res.status,
          ...(detail ? { polar_error_detail: detail } : {}),
        },
        502,
      )
    }

    await ensureCommerceSchema(db)
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    await db.batch([
      ...(config.analytics
        ? [config.analytics.recordEvent(c, 'upgrade_intent', { placement: 'polar' }, 'checkout-' + checkoutId)]
        : []),
      db
        .prepare("INSERT OR IGNORE INTO paddle_orders(transaction_id,account,price_id,status) VALUES(?,?,?,'pending')")
        .bind(checkoutId, user.account, resolved.priceId),
      db
        .prepare(
          `INSERT INTO paddle_order_meta(transaction_id,account,plan,subscription_id,customer_id,updated_at)
           VALUES(?,?,?,NULL,NULL,?)
           ON CONFLICT(transaction_id) DO UPDATE SET plan=excluded.plan, updated_at=excluded.updated_at`,
        )
        .bind(checkoutId, user.account, resolved.plan, nowIso),
    ])
    await persistBillingOrder(env, {
      id: checkoutId,
      accountId: user.account,
      plan: resolved.plan,
      provider: 'polar',
      amountCents: checkoutPlanDef?.amountCents ?? 0,
      currency: 'USD',
      status: 'pending',
      createdAt: nowMs,
    })

    return c.json({
      provider: 'polar',
      url: checkoutUrl,
      checkout_url: checkoutUrl,
      checkout_id: checkoutId,
      order_id: clientOrderId,
      transaction_id: checkoutId,
      plan: resolved.plan,
      ...(affiliateRef ? { affiliate_ref: affiliateRef } : {}),
    })
  }

  async function handleCreemCheckout(
    c: CommerceContext,
    env: CommerceEnv,
    db: CommerceDb,
    user: CommerceSession,
    resolved: ResolvedPlanPrice,
    origin: string,
    affiliateRef: string | null,
  ): Promise<Response> {
    const blocked = ensureCreemConfigured(c, env, false)
    if (blocked) return blocked
    const hasAnyProductId = catalog.plans.some((p) => catalog.priceFor(env, p, 'creem').priceId)
    if (!nonEmpty(env.CREEM_API_KEY) || !hasAnyProductId) {
      return c.json({ error: 'Configure Creem credentials' }, 503)
    }
    if (!resolved.priceId) {
      return c.json(
        {
          error: `Selected plan "${resolved.plan}" is not configured for Creem checkout (missing ${resolved.envVar})`,
          code: 'PLAN_NOT_CONFIGURED',
          plan: resolved.plan,
        },
        400,
      )
    }

    await ensureCommerceSchema(db)
    if (await isDuplicateActivePlanPurchase(env, db, user, resolved.plan)) {
      return c.json({ error: 'Already subscribed to this plan', code: 'ALREADY_SUBSCRIBED' }, 409)
    }

    const checkoutPlanDef = catalog.byId.get(resolved.plan) ?? null
    const profile = await loadAccountProfile(env, user.account)
    const creemMode = resolveCreemEnvMode(env)
    const creemApiBase =
      creemMode === 'sandbox' ? 'https://test-api.creem.io' : 'https://api.creem.io'
    const clientOrderId = `crm_${crypto.randomUUID().replace(/-/g, '')}`

    const payload: Record<string, unknown> = {
      product_id: resolved.priceId,
      request_id: clientOrderId,
      success_url: `${origin}/account?checkout=success`,
      ...(profile?.email ? { customer: { email: profile.email } } : {}),
      metadata: {
        account: user.account,
        account_id: user.account,
        user_id: user.account,
        plan: resolved.plan,
        order_id: clientOrderId,
        ...(affiliateRef ? { affiliate_ref: affiliateRef, via: affiliateRef } : {}),
      },
    }

    const res = await workerdFetch(`${creemApiBase}/v1/checkouts`, {
      method: 'POST',
      headers: {
        'x-api-key': env.CREEM_API_KEY!,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })
    const rawText = await res.text()
    let parsedJson: Record<string, unknown> | null = null
    try {
      parsedJson = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null
    } catch {
      parsedJson = null
    }
    const checkoutId = typeof parsedJson?.id === 'string' ? parsedJson.id : null
    const rawUrl =
      (typeof parsedJson?.checkout_url === 'string' ? parsedJson.checkout_url : null) ??
      (typeof parsedJson?.url === 'string' ? parsedJson.url : null)
    const checkoutUrl = safeHttpsCheckoutUrl(rawUrl)

    if (!res.ok || !checkoutId || !checkoutUrl) {
      const secrets = [env.CREEM_API_KEY, env.CREEM_WEBHOOK_SECRET]
      const detail = sanitizePaddleDetail(parsedJson?.message ?? rawText, secrets, 200)
      return c.json(
        {
          error: 'Could not start Creem checkout',
          code: 'CREEM_CHECKOUT_FAILED',
          creem_status: res.status,
          ...(detail ? { creem_error_detail: detail } : {}),
        },
        502,
      )
    }

    await ensureCommerceSchema(db)
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    await db.batch([
      ...(config.analytics
        ? [config.analytics.recordEvent(c, 'upgrade_intent', { placement: 'creem' }, 'checkout-' + checkoutId)]
        : []),
      db
        .prepare("INSERT OR IGNORE INTO paddle_orders(transaction_id,account,price_id,status) VALUES(?,?,?,'pending')")
        .bind(checkoutId, user.account, resolved.priceId),
      db
        .prepare(
          `INSERT INTO paddle_order_meta(transaction_id,account,plan,subscription_id,customer_id,updated_at)
           VALUES(?,?,?,NULL,NULL,?)
           ON CONFLICT(transaction_id) DO UPDATE SET plan=excluded.plan, updated_at=excluded.updated_at`,
        )
        .bind(checkoutId, user.account, resolved.plan, nowIso),
    ])
    await persistBillingOrder(env, {
      id: checkoutId,
      accountId: user.account,
      plan: resolved.plan,
      provider: 'creem',
      amountCents: checkoutPlanDef?.amountCents ?? 0,
      currency: 'USD',
      status: 'pending',
      createdAt: nowMs,
    })

    return c.json({
      provider: 'creem',
      url: checkoutUrl,
      checkout_url: checkoutUrl,
      checkout_id: checkoutId,
      order_id: clientOrderId,
      transaction_id: checkoutId,
      plan: resolved.plan,
      ...(affiliateRef ? { affiliate_ref: affiliateRef } : {}),
    })
  }

  async function handleCheckout(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    const activeProvider = resolveProviderFromEnv(env)
    const origin = new URL(c.req.url).origin
    if (activeProvider === 'paddle') {
      const blocked = ensurePaddleConfigured(c, env)
      if (blocked) return blocked
    } else if (activeProvider === 'stripe') {
      const blocked = ensureStripeConfigured(c, env, false)
      if (blocked) return blocked
    } else if (activeProvider === 'polar') {
      const blocked = ensurePolarConfigured(c, env, false)
      if (blocked) return blocked
    } else if (activeProvider === 'creem') {
      const blocked = ensureCreemConfigured(c, env, false)
      if (blocked) return blocked
    } else {
      return c.json({ error: 'Use /api/billing/sandbox-activate in sandbox provider mode' }, 400)
    }

    if (c.req.header('origin') !== origin) return c.json({ error: 'Invalid origin' }, 403)

    const body = await readOptionalJson(c)
    if (!body.ok) return c.json({ error: 'Invalid JSON body' }, 400)
    const parsedBody = checkoutBodySchema.safeParse(body.value)
    if (!parsedBody.success) {
      return c.json({ error: 'Validation failed', issues: parsedBody.error.issues }, 400)
    }

    const affiliateRef =
      sanitizeAffiliateRef(parsedBody.data?.via ?? parsedBody.data?.ref) ??
      readAndCaptureAffiliateRef(c)

    if (activeProvider === 'stripe' || activeProvider === 'polar' || activeProvider === 'creem') {
      const resolvedPlan = resolvePlanPriceIdFromEnv(
        env,
        parsedBody.data?.plan ?? c.req.query('plan'),
        activeProvider,
      )
      if (!resolvedPlan) return c.json({ error: 'Unknown billing plan', code: 'INVALID_PLAN' }, 400)
      const user = await getSession(c)
      if (!user) return c.json({ error: 'Sign in first' }, 401)
      const db = env.DB
      if (!db) return c.json({ error: 'Database unavailable' }, 503)
      if (activeProvider === 'stripe') {
        return handleStripeCheckout(c, env, db, user, resolvedPlan, origin, affiliateRef)
      }
      if (activeProvider === 'polar') {
        return handlePolarCheckout(c, env, db, user, resolvedPlan, origin, affiliateRef)
      }
      return handleCreemCheckout(c, env, db, user, resolvedPlan, origin, affiliateRef)
    }

    const paddleEnv = resolvePaddleEnv(env)
    const expectedTokenPrefix = paddleEnv === 'sandbox' ? 'test_' : 'live_'
    const hasAnyPriceId = catalog.plans.some((p) => catalog.priceFor(env, p, 'paddle').priceId)
    if (
      !nonEmpty(env.PADDLE_API_KEY) ||
      !hasAnyPriceId ||
      !env.PADDLE_CLIENT_TOKEN?.startsWith(expectedTokenPrefix)
    ) {
      return c.json({ error: 'Configure Paddle credentials' }, 503)
    }

    const resolved = resolvePlanPriceIdFromEnv(
      env,
      parsedBody.data?.plan ?? c.req.query('plan'),
      'paddle',
    )
    if (!resolved) return c.json({ error: 'Unknown billing plan', code: 'INVALID_PLAN' }, 400)
    if (!resolved.priceId) {
      return c.json(
        {
          error: `Selected plan "${resolved.plan}" is not configured for Paddle checkout (missing ${resolved.envVar})`,
          code: 'PLAN_NOT_CONFIGURED',
          plan: resolved.plan,
        },
        400,
      )
    }

    const user = await getSession(c)
    if (!user) return c.json({ error: 'Sign in first' }, 401)
    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)
    if (await isDuplicateActivePlanPurchase(env, db, user, resolved.plan)) {
      return c.json({ error: 'Already upgraded', code: 'ALREADY_SUBSCRIBED' }, 409)
    }
    const isSandbox = paddleEnv === 'sandbox' && (env.ENVIRONMENT ?? 'local') !== 'production'
    const paddleApiBase =
      paddleEnv === 'sandbox' ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com'
    const secretsToRedact = [env.PADDLE_API_KEY, env.PADDLE_WEBHOOK_SECRET, env.PADDLE_CLIENT_TOKEN]
    const baseTransactionPayload = {
      items: [{ price_id: resolved.priceId, quantity: 1 }],
      custom_data: {
        user_id: user.account,
        account_id: user.account,
        plan: resolved.plan,
        ...(affiliateRef ? { affiliate_ref: affiliateRef, via: affiliateRef } : {}),
      },
    }
    const postPaddleTransaction = async (includeCheckoutUrl: boolean) => {
      const payload = includeCheckoutUrl
        ? { ...baseTransactionPayload, checkout: { url: origin + '/api/billing/pay' } }
        : baseTransactionPayload
      const res = await workerdFetch(paddleApiBase + '/transactions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + env.PADDLE_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const rawText =
        typeof res.text === 'function'
          ? await res.text()
          : typeof res.json === 'function'
            ? JSON.stringify(await res.json())
            : ''
      return { res, rawText }
    }

    let attempt = await postPaddleTransaction(true)
    let checkoutUrlFallback = false
    if (!attempt.res.ok) {
      const firstErr = parseSanitizedPaddleError(attempt.rawText, secretsToRedact)
      // Sandbox only: Paddle rejects checkout.url on unapproved domains (e.g. *.workers.dev).
      if (isSandbox && isUnapprovedCheckoutDomainError(attempt.res.status, firstErr)) {
        attempt = await postPaddleTransaction(false)
        if (attempt.res.ok) checkoutUrlFallback = true
      }
    }
    if (!attempt.res.ok) {
      const errInfo = parseSanitizedPaddleError(attempt.rawText, secretsToRedact)
      return c.json(
        {
          error: errInfo.code
            ? `Could not start Paddle checkout (${errInfo.code})`
            : 'Could not start Paddle checkout',
          code: 'PADDLE_CHECKOUT_FAILED',
          paddle_status: attempt.res.status,
          paddle_error_code: errInfo.code,
          ...(errInfo.type ? { paddle_error_type: errInfo.type } : {}),
          ...(errInfo.detail ? { paddle_error_detail: errInfo.detail } : {}),
        },
        502,
      )
    }

    let parsedTxnJson: unknown = null
    try {
      parsedTxnJson = attempt.rawText.trim().length > 0 ? JSON.parse(attempt.rawText) : null
    } catch {
      parsedTxnJson = null
    }
    const transaction = paddleTransactionResponseSchema.safeParse(parsedTxnJson)
    if (!transaction.success) {
      const errInfo = parseSanitizedPaddleError(attempt.rawText, secretsToRedact)
      return c.json(
        {
          error: 'Could not start Paddle checkout',
          code: 'PADDLE_CHECKOUT_INVALID_RESPONSE',
          paddle_status: attempt.res.status,
          paddle_error_code: errInfo.code,
          ...(errInfo.detail ? { paddle_error_detail: errInfo.detail } : {}),
        },
        502,
      )
    }
    const id = transaction.data.data.id
    const paddleCheckoutUrl = safeHttpsCheckoutUrl(transaction.data.data.checkout?.url)
    await ensureCommerceSchema(db)
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const checkoutPlanDef = catalog.byId.get(resolved.plan) ?? null
    await db.batch([
      ...(config.analytics
        ? [config.analytics.recordEvent(c, 'upgrade_intent', { placement: 'paddle' }, 'checkout-' + id)]
        : []),
      db
        .prepare(
          "INSERT INTO paddle_orders(transaction_id,account,price_id,status) VALUES(?,?,?,'pending')",
        )
        .bind(id, user.account, resolved.priceId),
      db
        .prepare(
          `INSERT INTO paddle_order_meta(transaction_id,account,plan,subscription_id,customer_id,updated_at)
         VALUES(?,?,?,NULL,NULL,?)
         ON CONFLICT(transaction_id) DO UPDATE SET plan=excluded.plan, updated_at=excluded.updated_at`,
        )
        .bind(id, user.account, resolved.plan, nowIso),
    ])
    await persistBillingOrder(env, {
      id,
      accountId: user.account,
      plan: resolved.plan,
      provider: 'paddle',
      amountCents: checkoutPlanDef?.amountCents ?? 0,
      currency: 'USD',
      status: 'pending',
      createdAt: nowMs,
    })
    if (checkoutUrlFallback) {
      const payParams = new URLSearchParams({ _ptxn: id, fallback: '1' })
      if (paddleCheckoutUrl && isTrustedPaddleCheckoutUrl(paddleCheckoutUrl)) {
        payParams.set('checkout_url', paddleCheckoutUrl)
      }
      return c.json({
        url: origin + '/api/billing/pay?' + payParams.toString(),
        transaction_id: id,
        checkout_url: paddleCheckoutUrl,
        checkout_url_fallback: true,
        fallback_reason: 'unapproved_sandbox_domain',
        plan: resolved.plan,
      })
    }
    return c.json({
      url: origin + '/api/billing/pay?_ptxn=' + id,
      transaction_id: id,
      ...(paddleCheckoutUrl ? { checkout_url: paddleCheckoutUrl } : {}),
      checkout_url_fallback: false,
      plan: resolved.plan,
    })
  }

  async function handlePay(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    const blocked = ensurePaddleConfigured(c, env)
    if (blocked) return blocked
    const token = env.PADDLE_CLIENT_TOKEN
    const id = c.req.query('_ptxn')
    const user = await getSession(c)
    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)
    const paddleEnv = resolvePaddleEnv(env)
    const tokenRe = paddleEnv === 'sandbox' ? /^test_[a-zA-Z0-9_-]+$/ : /^live_[a-zA-Z0-9_-]+$/
    if (
      !user ||
      !id ||
      !/^txn_[a-z0-9]+$/.test(id) ||
      !token ||
      !tokenRe.test(token) ||
      !(await first(
        db.prepare(
          "SELECT 1 FROM paddle_orders WHERE transaction_id=? AND account=? AND status='pending'",
        ).bind(id, user.account),
      ))
    ) {
      return c.text('Checkout unavailable', 403)
    }
    c.header('Cache-Control', 'no-store')
    const origin = new URL(c.req.url).origin
    const paddleScriptSrc =
      paddleEnv === 'sandbox'
        ? 'https://sandbox-cdn.paddle.com/paddle/v2/paddle.js'
        : 'https://cdn.paddle.com/paddle/v2/paddle.js'
    const fallbackFlag = c.req.query('fallback') === '1'
    const rawFallbackCheckoutUrl = c.req.query('checkout_url')
    const trustedFallbackCheckoutUrl =
      rawFallbackCheckoutUrl && isTrustedPaddleCheckoutUrl(rawFallbackCheckoutUrl)
        ? safeHttpsCheckoutUrl(rawFallbackCheckoutUrl)
        : null
    const extraDataAttrs =
      (fallbackFlag ? ' data-checkout-url-fallback="true"' : '') +
      (trustedFallbackCheckoutUrl
        ? ' data-checkout-url="' + escapeHtmlAttr(trustedFallbackCheckoutUrl) + '"'
        : '')
    // External /js/paddle-pay.js initializes Paddle.js from DOM data attributes (zero inline scripts, CHECKOUT_CSP compliant).
    return c.html(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Checkout</title></head><body><main id="paddle-pay" data-client-token="' +
        token +
        '" data-transaction-id="' +
        id +
        '" data-paddle-env="' +
        paddleEnv +
        '" data-success-url="' +
        origin +
        '/account"' +
        extraDataAttrs +
        ' style="max-width:560px;margin:3rem auto;padding:1.5rem;font-family:system-ui,sans-serif"><h1>Completing checkout…</h1><p data-paddle-status>Paddle checkout is opening automatically.</p><p><a href="/billing">Return to billing</a></p></main><script src="' +
        paddleScriptSrc +
        '"></script><script type="module" src="/js/paddle-pay.js"></script></body></html>',
    )
  }

  const portalBodySchema = z
    .object({
      return_url: z.string().trim().max(512).optional(),
    })
    .optional()

  async function resolveAccountCustomerId(
    db: CommerceDb,
    accountId: string,
    provider: CommerceBillingDriver,
  ): Promise<{ customerId: string | null; subscriptionId: string | null }> {
    const isMatch = (cid: string) => {
      if (provider === 'stripe') return cid.startsWith('cus_')
      if (provider === 'paddle') return cid.startsWith('ctm_')
      return !cid.startsWith('cus_') && !cid.startsWith('ctm_')
    }

    try {
      const subRow = await first<{ customer_id: string | null; subscription_id: string | null }>(
        db
          .prepare(
            'SELECT customer_id, subscription_id FROM paddle_subscriptions WHERE account=? ORDER BY updated_at DESC LIMIT 1',
          )
          .bind(accountId),
      )
      if (subRow?.customer_id && isMatch(subRow.customer_id)) {
        return {
          customerId: subRow.customer_id,
          subscriptionId: subRow.subscription_id ?? null,
        }
      }
    } catch {
      // ignore missing table
    }

    try {
      const custSql =
        provider === 'stripe'
          ? "SELECT customer_id FROM paddle_customers WHERE account=? AND customer_id LIKE 'cus_%' ORDER BY updated_at DESC LIMIT 1"
          : provider === 'paddle'
            ? "SELECT customer_id FROM paddle_customers WHERE account=? AND customer_id LIKE 'ctm_%' ORDER BY updated_at DESC LIMIT 1"
            : "SELECT customer_id FROM paddle_customers WHERE account=? AND customer_id NOT LIKE 'cus_%' AND customer_id NOT LIKE 'ctm_%' ORDER BY updated_at DESC LIMIT 1"
      const custRows = await first<{ customer_id: string }>(db.prepare(custSql).bind(accountId))
      if (custRows?.customer_id) {
        return { customerId: custRows.customer_id, subscriptionId: null }
      }
    } catch {
      // ignore missing table
    }

    try {
      const metaRow = await first<{ customer_id: string | null; subscription_id: string | null }>(
        db
          .prepare(
            'SELECT customer_id, subscription_id FROM paddle_order_meta WHERE account=? AND customer_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1',
          )
          .bind(accountId),
      )
      if (metaRow?.customer_id && isMatch(metaRow.customer_id)) {
        return {
          customerId: metaRow.customer_id,
          subscriptionId: metaRow.subscription_id ?? null,
        }
      }
    } catch {
      // ignore missing table
    }

    return { customerId: null, subscriptionId: null }
  }

  async function handlePortal(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    c.header('Cache-Control', 'no-store')
    const csrfBlocked = checkSameOriginCsrf(c)
    if (csrfBlocked) return csrfBlocked
    const activeProvider = resolveProviderFromEnv(env)
    const origin = new URL(c.req.url).origin

    if (activeProvider === 'paddle') {
      const blocked = ensurePaddleConfigured(c, env)
      if (blocked) return blocked
      if (!nonEmpty(env.PADDLE_API_KEY)) {
        return c.json({ error: 'Configure Paddle credentials' }, 503)
      }
    } else if (activeProvider === 'stripe') {
      const blocked = ensureStripeConfigured(c, env, false)
      if (blocked) return blocked
    } else if (activeProvider === 'polar') {
      const blocked = ensurePolarConfigured(c, env, false)
      if (blocked) return blocked
    } else if (activeProvider === 'creem') {
      const blocked = ensureCreemConfigured(c, env, false)
      if (blocked) return blocked
    } else {
      return c.json({ error: 'Customer portal is not available in sandbox provider mode' }, 400)
    }

    const user = await getSession(c)
    if (!user) return c.json({ error: 'Sign in first' }, 401)
    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)

    const body = await readOptionalJson(c)
    if (!body.ok) return c.json({ error: 'Invalid JSON body' }, 400)
    const parsedBody = portalBodySchema.safeParse(body.value)
    if (!parsedBody.success) {
      return c.json({ error: 'Validation failed', issues: parsedBody.error.issues }, 400)
    }

    await ensureCommerceSchema(db)
    const returnPath = sanitizeNextPath(parsedBody.data?.return_url)
    const returnUrl = origin + returnPath
    const { customerId, subscriptionId } = await resolveAccountCustomerId(db, user.account, activeProvider)
    if (!customerId) {
      return c.json(
        {
          error: 'No billing customer profile found for this account',
          code: 'CUSTOMER_NOT_FOUND',
        },
        404,
      )
    }

    if (activeProvider === 'stripe') {
      const params = new URLSearchParams()
      params.set('customer', customerId)
      params.set('return_url', returnUrl)
      const res = await workerdFetch('https://api.stripe.com/v1/billing_portal/sessions', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
      })
      const rawText = await res.text()
      let parsedJson: Record<string, unknown> | null = null
      try {
        parsedJson = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null
      } catch {
        parsedJson = null
      }
      const portalUrl =
        typeof parsedJson?.url === 'string' ? safeHttpsCheckoutUrl(parsedJson.url) : null
      if (!res.ok || !portalUrl) {
        return c.json(
          {
            error: 'Could not create Stripe billing portal session',
            code: 'STRIPE_PORTAL_FAILED',
            stripe_status: res.status,
          },
          502,
        )
      }
      return c.json({ ok: true, provider: 'stripe', url: portalUrl })
    }

    if (activeProvider === 'polar') {
      const sessionRes = await createPolarCustomerPortalSession({
        accessToken: env.POLAR_ACCESS_TOKEN!,
        customerId,
        sandbox: resolvePolarEnvMode(env) === 'sandbox',
      })
      if (!sessionRes.ok) {
        return c.json(
          {
            error: 'Could not create Polar customer portal session',
            code: 'POLAR_PORTAL_FAILED',
            polar_status: sessionRes.status,
          },
          502,
        )
      }
      return c.json({ ok: true, provider: 'polar', url: sessionRes.url })
    }

    if (activeProvider === 'creem') {
      const creemApiBase =
        resolveCreemEnvMode(env) === 'sandbox'
          ? 'https://test-api.creem.io'
          : 'https://api.creem.io'
      const res = await workerdFetch(`${creemApiBase}/v1/customers/billing`, {
        method: 'POST',
        headers: {
          'x-api-key': env.CREEM_API_KEY!,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ customer_id: customerId }),
      })
      const rawText = await res.text()
      let parsedJson: Record<string, unknown> | null = null
      try {
        parsedJson = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null
      } catch {
        parsedJson = null
      }
      const portalUrl = safeHttpsCheckoutUrl(
        (typeof parsedJson?.customer_portal_link === 'string' ? parsedJson.customer_portal_link : null) ??
          (typeof parsedJson?.url === 'string' ? parsedJson.url : null),
      )
      if (!res.ok || !portalUrl) {
        return c.json(
          {
            error: 'Could not create Creem customer portal session',
            code: 'CREEM_PORTAL_FAILED',
            creem_status: res.status,
          },
          502,
        )
      }
      return c.json({ ok: true, provider: 'creem', url: portalUrl })
    }

    const paddleEnv = resolvePaddleEnv(env)
    const paddleApiBase =
      paddleEnv === 'sandbox' ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com'
    const paddleBody = subscriptionId ? { subscription_ids: [subscriptionId] } : {}
    const res = await workerdFetch(
      `${paddleApiBase}/customers/${encodeURIComponent(customerId)}/portal-sessions`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + env.PADDLE_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(paddleBody),
      },
    )
    const rawText = await res.text()
    let parsedJson: Record<string, unknown> | null = null
    try {
      parsedJson = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null
    } catch {
      parsedJson = null
    }
    const dataObj =
      parsedJson && typeof parsedJson.data === 'object' && parsedJson.data
        ? (parsedJson.data as Record<string, unknown>)
        : null
    const urlsObj =
      dataObj && typeof dataObj.urls === 'object' && dataObj.urls
        ? (dataObj.urls as Record<string, unknown>)
        : null
    const generalObj =
      urlsObj && typeof urlsObj.general === 'object' && urlsObj.general
        ? (urlsObj.general as Record<string, unknown>)
        : null
    const portalUrl = safeHttpsCheckoutUrl(
      (typeof generalObj?.overview === 'string' ? generalObj.overview : null) ??
        (typeof dataObj?.url === 'string' ? dataObj.url : null),
    )
    if (!res.ok || !portalUrl) {
      return c.json(
        {
          error: 'Could not create Paddle customer portal session',
          code: 'PADDLE_PORTAL_FAILED',
          paddle_status: res.status,
        },
        502,
      )
    }
    return c.json({ ok: true, provider: 'paddle', url: portalUrl })
  }

  async function handleStripeWebhook(
    c: CommerceContext,
    env: CommerceEnv,
    rawBody: string,
    stripeSig: string,
  ): Promise<Response> {
    const blocked = ensureStripeConfigured(c, env, true)
    if (blocked) return blocked
    const sigCheck = await verifyStripeWebhookSignature(
      rawBody,
      stripeSig,
      env.STRIPE_WEBHOOK_SECRET!,
    )
    if (!sigCheck.ok) return c.text('Invalid signature', 401)

    let parsed: Record<string, unknown> | null = null
    try {
      const j = JSON.parse(rawBody)
      parsed = j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null
    } catch {
      parsed = null
    }
    const eventId = nonEmpty(parsed?.id)
    const eventType = nonEmpty(parsed?.type)
    const dataWrapper =
      parsed && typeof parsed.data === 'object' && parsed.data
        ? (parsed.data as Record<string, unknown>)
        : null
    const obj =
      dataWrapper && typeof dataWrapper.object === 'object' && dataWrapper.object
        ? (dataWrapper.object as Record<string, unknown>)
        : null
    if (!eventId || !eventType || !obj) {
      return c.text('Malformed event', 400)
    }

    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)
    await ensureCommerceSchema(db)

    const createdSec = typeof parsed?.created === 'number' ? parsed.created : null
    const occurredAt =
      createdSec && Number.isFinite(createdSec)
        ? new Date(createdSec * 1000).toISOString()
        : new Date().toISOString()
    const entityId = nonEmpty(obj.id) ?? eventId

    const metadata =
      obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
        ? (obj.metadata as Record<string, unknown>)
        : null
    const affiliateRef = extractCustomDataString(metadata, ['affiliate_ref', 'via', 'ref'])

    const extractStripeObjPriceIds = (o: Record<string, unknown>): string[] => {
      const ids = new Set<string>()
      const directPrice =
        typeof o.price === 'object' && o.price
          ? nonEmpty((o.price as Record<string, unknown>).id)
          : nonEmpty(o.price)
      if (directPrice) ids.add(directPrice)
      for (const containerKey of ['items', 'lines'] as const) {
        const container = o[containerKey]
        const arr =
          container && typeof container === 'object' && Array.isArray((container as Record<string, unknown>).data)
            ? ((container as Record<string, unknown>).data as unknown[])
            : []
        for (const item of arr) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          const p =
            typeof rec.price === 'object' && rec.price
              ? nonEmpty((rec.price as Record<string, unknown>).id)
              : nonEmpty(rec.price)
          if (p) ids.add(p)
        }
      }
      return Array.from(ids)
    }

    // 1. Subscription lifecycle (`customer.subscription.created|updated|deleted`)
    if (
      eventType === 'customer.subscription.created' ||
      eventType === 'customer.subscription.updated' ||
      eventType === 'customer.subscription.deleted'
    ) {
      const subscriptionId = nonEmpty(obj.id)
      if (!subscriptionId) return c.text('Missing subscription', 400)
      const customerId = nonEmpty(obj.customer)
      const rawStatus =
        eventType === 'customer.subscription.deleted'
          ? 'canceled'
          : (nonEmpty(obj.status)?.toLowerCase() ?? 'active')
      const normalizedStatus =
        rawStatus === 'incomplete_expired' || rawStatus === 'unpaid' ? 'revoked' : rawStatus
      const periodEndSec =
        typeof obj.current_period_end === 'number' ? obj.current_period_end : null
      const currentPeriodEnd =
        periodEndSec && Number.isFinite(periodEndSec)
          ? new Date(periodEndSec * 1000).toISOString()
          : null

      const existingSub = await loadSubscription(
        db,
        `SELECT ${SUBSCRIPTION_COLUMNS} FROM paddle_subscriptions WHERE subscription_id=?`,
        subscriptionId,
      )
      const accountId =
        existingSub?.account ??
        (await resolveAccountForWebhook(db, {
          customData: metadata,
          subscriptionId,
          customerId,
        }))
      if (!accountId) return c.text('Unrelated subscription')
      const acct = await first(db.prepare('SELECT id FROM accounts WHERE id=?').bind(accountId))
      if (!acct) return c.text('Unrelated subscription')

      const claimed = await claimUniqueWebhookEvent(
        db,
        'INSERT OR IGNORE INTO stripe_webhook_events(event_id,entity_id,event_type,occurred_at) VALUES(?,?,?,?)',
        [eventId, subscriptionId, eventType, occurredAt],
        'SELECT 1 AS ok FROM stripe_webhook_events WHERE event_id=?',
        eventId,
      )
      if (!claimed) return c.text('OK')

      if (
        existingSub &&
        isStaleSubscriptionTransition(
          existingSub.status,
          existingSub.updated_at,
          normalizedStatus,
          occurredAt,
        )
      ) {
        return c.json({ ok: true, ignored: true, reason: 'stale_event' })
      }

      const incomingPrices = extractStripeObjPriceIds(obj)
      const stripePrices = catalog.configuredPrices(env, 'stripe')
      const matchedPriceId =
        incomingPrices.find((p) => stripePrices.subscription.includes(p)) ??
        incomingPrices[0] ??
        existingSub?.price_id ??
        null
      const plan =
        (extractCustomDataString(metadata, ['plan'])
          ? catalog.normalize(extractCustomDataString(metadata, ['plan']))
          : null) ?? catalog.subscriptionPlanFor(env, matchedPriceId, 'stripe')

      const statements = [
        db
          .prepare(
            `INSERT INTO paddle_subscriptions(subscription_id,account,customer_id,price_id,plan,status,current_period_end,updated_at)
             VALUES(?,?,?,?,?,?,?,?)
             ON CONFLICT(subscription_id) DO UPDATE SET
               customer_id = COALESCE(excluded.customer_id, paddle_subscriptions.customer_id),
               price_id = COALESCE(excluded.price_id, paddle_subscriptions.price_id),
               plan = excluded.plan,
               status = excluded.status,
               current_period_end = COALESCE(excluded.current_period_end, paddle_subscriptions.current_period_end),
               updated_at = excluded.updated_at
             WHERE excluded.updated_at > paddle_subscriptions.updated_at
                OR (
                  excluded.updated_at = paddle_subscriptions.updated_at
                  AND NOT (
                    paddle_subscriptions.status IN ('canceled', 'revoked')
                    AND excluded.status NOT IN ('canceled', 'revoked')
                  )
                  AND NOT (
                    paddle_subscriptions.status = 'canceled'
                    AND excluded.status != 'canceled'
                  )
                  AND NOT (
                    paddle_subscriptions.status NOT IN ('active', 'trialing')
                    AND excluded.status IN ('active', 'trialing')
                  )
                )`,
          )
          .bind(
            subscriptionId,
            accountId,
            customerId,
            matchedPriceId,
            plan,
            normalizedStatus,
            currentPeriodEnd,
            occurredAt,
          ),
      ]
      if (customerId) statements.push(upsertCustomer(db, customerId, accountId, occurredAt))
      await db.batch(statements)
      await recomputeAccountPro(db, env, accountId)
      await runHook('onSubscriptionChanged', hooks.onSubscriptionChanged, {
        env,
        db,
        accountId,
        subscriptionId,
        planId: plan,
        plan: catalog.byId.get(plan) ?? null,
        status: normalizedStatus,
        previousStatus: existingSub?.status ?? null,
        currentPeriodEnd,
        eventType,
        eventId,
        occurredAt,
      })
      return c.text('OK')
    }

    // 2. Paid checkout / invoice (`checkout.session.completed` | `invoice.paid` | `invoice.payment_succeeded`)
    if (
      eventType === 'checkout.session.completed' ||
      eventType === 'invoice.paid' ||
      eventType === 'invoice.payment_succeeded'
    ) {
      if (
        eventType === 'checkout.session.completed' &&
        nonEmpty(obj.payment_status) &&
        obj.payment_status !== 'paid' &&
        obj.payment_status !== 'no_payment_required'
      ) {
        return c.text('Ignored')
      }

      const txnId = nonEmpty(obj.id)
      if (!txnId) return c.text('Missing transaction', 400)
      const explicitStripeTotal =
        parseSignedMinorAmount(obj.amount_total) ??
        parseSignedMinorAmount(obj.amount_paid) ??
        parseSignedMinorAmount(obj.total)
      if (explicitStripeTotal !== null && explicitStripeTotal <= 0) {
        return c.text('Ignored non-positive payment')
      }
      const subscriptionId = nonEmpty(obj.subscription)
      const customerId = nonEmpty(obj.customer)
      const clientRefAccount = nonEmpty(obj.client_reference_id)
      const subDetailsMeta =
        obj.subscription_details &&
        typeof obj.subscription_details === 'object' &&
        typeof (obj.subscription_details as Record<string, unknown>).metadata === 'object'
          ? ((obj.subscription_details as Record<string, unknown>).metadata as Record<string, unknown>)
          : null
      const mergedMeta: Record<string, unknown> = {
        ...(subDetailsMeta ?? {}),
        ...(metadata ?? {}),
        ...(clientRefAccount ? { account_id: clientRefAccount } : {}),
      }

      let order = await first<{ account: string; price_id: string; status: string }>(
        db
          .prepare('SELECT account,price_id,status FROM paddle_orders WHERE transaction_id=?')
          .bind(txnId),
      )
      const accountId =
        order?.account ??
        (await resolveAccountForWebhook(db, {
          customData: mergedMeta,
          subscriptionId,
          customerId,
        }))
      if (!accountId) return c.text('Unrelated transaction')
      const acct = await first(db.prepare('SELECT id FROM accounts WHERE id=?').bind(accountId))
      if (!acct) return c.text('Unrelated transaction')

      const claimed = await claimUniqueWebhookEvent(
        db,
        'INSERT OR IGNORE INTO stripe_webhook_events(event_id,entity_id,event_type,occurred_at) VALUES(?,?,?,?)',
        [eventId, txnId, eventType, occurredAt],
        'SELECT 1 AS ok FROM stripe_webhook_events WHERE event_id=?',
        eventId,
      )
      if (!claimed) return c.text('OK')

      const incomingPrices = extractStripeObjPriceIds(obj)
      const rawPlanHint = extractCustomDataString(mergedMeta, ['plan'])
      let existingMeta: { plan: string; subscription_id: string | null } | null = null
      try {
        existingMeta = await first(
          db
            .prepare('SELECT plan, subscription_id FROM paddle_order_meta WHERE transaction_id=?')
            .bind(txnId),
        )
      } catch {
        existingMeta = null
      }
      const plan =
        (existingMeta?.plan ? catalog.normalize(existingMeta.plan) : null) ??
        (rawPlanHint ? catalog.normalize(rawPlanHint) : null) ??
        (subscriptionId
          ? catalog.subscriptionPlanFor(env, incomingPrices[0] ?? order?.price_id ?? null, 'stripe')
          : (catalog.configuredPrices(env, 'stripe').planByPrice.get(incomingPrices[0] ?? order?.price_id ?? '')?.id ??
              catalog.defaultPlan))
      const planDef = catalog.byId.get(plan) ?? null
      const resolvedPriceId =
        order?.price_id ??
        incomingPrices[0] ??
        catalog.priceFor(env, planDef ?? catalog.plans[0]!, 'stripe').priceId ??
        'stripe_price'

      if (!order) {
        await db
          .prepare(
            "INSERT OR IGNORE INTO paddle_orders(transaction_id,account,price_id,status) VALUES(?,?,?,'pending')",
          )
          .bind(txnId, accountId, resolvedPriceId)
          .run()
        order = { account: accountId, price_id: resolvedPriceId, status: 'pending' }
      }

      // store PaymentIntent id alias in paddle_order_meta so charge.refunded can look up plan & account by payment_intent!
      const paymentIntentId = nonEmpty(obj.payment_intent)
      const amountCents =
        typeof obj.amount_total === 'number'
          ? Math.round(obj.amount_total)
          : typeof obj.amount_paid === 'number'
            ? Math.round(obj.amount_paid)
            : (planDef?.amountCents ?? 0)
      const rawStripeCurrency = nonEmpty(obj.currency)
      const currency = (rawStripeCurrency ?? 'UNKNOWN').toUpperCase()
      const stripeFeeMinor = parseMinorUnitsInt(
        typeof obj.application_fee_amount === 'number' ? obj.application_fee_amount : undefined,
      )
      const firstStripeLine = (() => {
        const lines = obj.lines && typeof obj.lines === 'object' ? (obj.lines as Record<string, unknown>).data : null
        return Array.isArray(lines) && lines[0] && typeof lines[0] === 'object'
          ? (lines[0] as Record<string, unknown>)
          : null
      })()
      const stripeRecurring = (() => {
        const priceObj =
          firstStripeLine?.price && typeof firstStripeLine.price === 'object'
            ? (firstStripeLine.price as Record<string, unknown>)
            : null
        const recurringObj =
          priceObj?.recurring && typeof priceObj.recurring === 'object'
            ? (priceObj.recurring as Record<string, unknown>)
            : firstStripeLine?.plan && typeof firstStripeLine.plan === 'object'
              ? (firstStripeLine.plan as Record<string, unknown>)
              : null
        return recurringObj
      })()
      const stripePeriod =
        firstStripeLine?.period && typeof firstStripeLine.period === 'object'
          ? (firstStripeLine.period as Record<string, unknown>)
          : null

      const stmts = [
        db
          .prepare(
            paymentIntentId && paymentIntentId !== txnId
              ? "UPDATE paddle_orders SET status='superseded' WHERE transaction_id=? AND status!='revoked'"
              : "UPDATE paddle_orders SET status='paid' WHERE transaction_id=? AND status!='revoked'",
          )
          .bind(txnId),
        db
          .prepare(
            `INSERT INTO paddle_order_meta(transaction_id,account,plan,subscription_id,customer_id,updated_at)
             VALUES(?,?,?,?,?,?)
             ON CONFLICT(transaction_id) DO UPDATE SET
               plan = excluded.plan,
               subscription_id = COALESCE(excluded.subscription_id, paddle_order_meta.subscription_id),
               customer_id = COALESCE(excluded.customer_id, paddle_order_meta.customer_id),
               updated_at = excluded.updated_at`,
          )
          .bind(txnId, accountId, plan, subscriptionId, customerId, occurredAt),
      ]
      if (paymentIntentId && paymentIntentId !== txnId) {
        stmts.push(
          db
            .prepare(
              "INSERT INTO paddle_orders(transaction_id,account,price_id,status) VALUES(?,?,?,'paid') ON CONFLICT(transaction_id) DO UPDATE SET status=CASE WHEN paddle_orders.status='revoked' THEN paddle_orders.status ELSE 'paid' END",
            )
            .bind(paymentIntentId, accountId, resolvedPriceId),
          db
            .prepare(
              `INSERT INTO paddle_order_meta(transaction_id,account,plan,subscription_id,customer_id,updated_at)
               VALUES(?,?,?,?,?,?)
               ON CONFLICT(transaction_id) DO UPDATE SET
                 plan = excluded.plan,
                 subscription_id = COALESCE(excluded.subscription_id, paddle_order_meta.subscription_id),
                 customer_id = COALESCE(excluded.customer_id, paddle_order_meta.customer_id),
                 updated_at = excluded.updated_at`,
            )
            .bind(paymentIntentId, accountId, plan, subscriptionId, customerId, occurredAt),
        )
      }
      if (customerId) stmts.push(upsertCustomer(db, customerId, accountId, occurredAt))
      if (subscriptionId && order.status !== 'revoked') {
        stmts.push(
          db
            .prepare(
              `INSERT INTO paddle_subscriptions(subscription_id,account,customer_id,price_id,plan,status,current_period_end,updated_at)
               VALUES(?,?,?,?,?,'active',NULL,?)
               ON CONFLICT(subscription_id) DO UPDATE SET
                 customer_id = COALESCE(excluded.customer_id, paddle_subscriptions.customer_id),
                 price_id = COALESCE(excluded.price_id, paddle_subscriptions.price_id),
                 plan = excluded.plan,
                 status = CASE WHEN paddle_subscriptions.status IN ('canceled', 'revoked') THEN paddle_subscriptions.status ELSE 'active' END,
                 updated_at = excluded.updated_at
               WHERE paddle_subscriptions.status NOT IN ('canceled', 'revoked')
                 AND (
                   excluded.updated_at > paddle_subscriptions.updated_at
                   OR (
                     excluded.updated_at = paddle_subscriptions.updated_at
                     AND paddle_subscriptions.status IN ('active', 'trialing')
                   )
                 )`,
            )
            .bind(subscriptionId, accountId, customerId, resolvedPriceId, plan, occurredAt),
        )
      }
      await db.batch(stmts)
      await recomputeAccountPro(db, env, accountId)

      if (order.status !== 'paid' && order.status !== 'superseded' && order.status !== 'revoked') {
        await persistBillingOrder(env, {
          id: txnId,
          accountId,
          plan,
          provider: 'stripe',
          amountCents,
          currency,
          status: 'paid',
          createdAt: Date.now(),
        })
        const intervalInfo = deriveBillingIntervalInfo({
          isSubscription: Boolean(subscriptionId),
          planDef,
          planId: plan,
          rawInterval: nonEmpty(stripeRecurring?.interval),
          rawIntervalCount:
            typeof stripeRecurring?.interval_count === 'number' ? stripeRecurring.interval_count : null,
          periodStartsAt: typeof stripePeriod?.start === 'number' ? stripePeriod.start : null,
          periodEndsAt: typeof stripePeriod?.end === 'number' ? stripePeriod.end : null,
        })
        forwardPaymentFact(
          c,
          env,
          buildDashboardPaymentFact({
            provider: 'stripe',
            event_id: eventId,
            order_id: txnId,
            ...(subscriptionId ? { subscription_id: subscriptionId } : {}),
            actor_key: `user:${accountId}`,
            fact_type: subscriptionId ? 'subscription_charge' : 'one_time_charge',
            plan_mode: intervalInfo.plan_mode,
            billing_interval: intervalInfo.billing_interval,
            billing_interval_months: intervalInfo.billing_interval_months,
            gross_minor: amountCents,
            ...(stripeFeeMinor !== null ? { fee_minor: stripeFeeMinor } : {}),
            currency: rawStripeCurrency,
            status: 'paid',
            occurred_at: occurredAt,
          }),
          'stripe',
        )
        const hookErr = await runWebhookPaymentHook(
          c,
          {
            env,
            db,
            provider: 'stripe',
            accountId,
            planId: plan,
            plan: planDef,
            transactionId: txnId,
            subscriptionId,
            amountCents,
            currency,
            eventId,
            occurredAt,
            ...(affiliateRef ? { affiliateRef } : {}),
          },
          async () => {
            await db
              .prepare('DELETE FROM stripe_webhook_events WHERE event_id=?')
              .bind(eventId)
              .run()
            await db
              .prepare('UPDATE paddle_orders SET status=? WHERE transaction_id=?')
              .bind(order?.status ?? 'pending', txnId)
              .run()
            if (paymentIntentId && paymentIntentId !== txnId) {
              await db
                .prepare("UPDATE paddle_orders SET status='pending' WHERE transaction_id=? AND status='paid'")
                .bind(paymentIntentId)
                .run()
            }
            await recomputeAccountPro(db, env, accountId)
          },
        )
        if (hookErr) return hookErr
      }
      return c.text('OK')
    }

    // 3. Refunds & disputes (`charge.refunded` | `charge.dispute.created`)
    if (eventType === 'charge.refunded' || eventType === 'charge.dispute.created') {
      const isChargeback = eventType === 'charge.dispute.created'
      const paymentIntentId = nonEmpty(obj.payment_intent)
      const chargeId = nonEmpty(obj.charge) ?? nonEmpty(obj.id)
      const lookupIds = [paymentIntentId, chargeId].filter((v): v is string => Boolean(v))
      let matchedTxnId: string | null = null
      let matchedOrder: { account: string; price_id: string; status: string } | null = null
      for (const candidateId of lookupIds) {
        const found = await first<{ account: string; price_id: string; status: string }>(
          db
            .prepare('SELECT account,price_id,status FROM paddle_orders WHERE transaction_id=?')
            .bind(candidateId),
        )
        if (found) {
          matchedTxnId = candidateId
          matchedOrder = found
          break
        }
      }
      const customerId = nonEmpty(obj.customer)
      const accountId =
        matchedOrder?.account ??
        (await resolveAccountForWebhook(db, {
          customData: metadata,
          customerId,
        }))
      if (!accountId) return c.text('Unrelated transaction')

      const claimed = await claimUniqueWebhookEvent(
        db,
        'INSERT OR IGNORE INTO stripe_webhook_events(event_id,entity_id,event_type,occurred_at) VALUES(?,?,?,?)',
        [eventId, matchedTxnId ?? entityId, eventType, occurredAt],
        'SELECT 1 AS ok FROM stripe_webhook_events WHERE event_id=?',
        eventId,
      )
      if (!claimed) return c.text('OK')

      const metaRow = matchedTxnId
        ? await first<{ plan: string; subscription_id: string | null }>(
            db
              .prepare('SELECT plan, subscription_id FROM paddle_order_meta WHERE transaction_id=?')
              .bind(matchedTxnId),
          ).catch(() => null)
        : null
      const plan =
        (metaRow?.plan ? catalog.normalize(metaRow.plan) : null) ??
        (extractCustomDataString(metadata, ['plan'])
          ? catalog.normalize(extractCustomDataString(metadata, ['plan']))
          : null) ??
        catalog.defaultPlan
      const planDef = catalog.byId.get(plan) ?? null
      const totalAmount = typeof obj.amount === 'number' ? Math.round(obj.amount) : (planDef?.amountCents ?? 0)
      const orderId = matchedTxnId ?? paymentIntentId ?? entityId
      const priorRefundedRow = await first<{ refunded_cents: number }>(
        db
          .prepare('SELECT refunded_cents FROM commerce_order_refunds WHERE order_id=?')
          .bind(orderId),
      ).catch(() => null)
      const priorStoredRefunded =
        typeof priorRefundedRow?.refunded_cents === 'number' && Number.isFinite(priorRefundedRow.refunded_cents)
          ? Math.max(0, Math.round(priorRefundedRow.refunded_cents))
          : 0

      const cumulativeRefunded =
        typeof obj.amount_refunded === 'number' && Number.isFinite(obj.amount_refunded)
          ? Math.max(0, Math.round(obj.amount_refunded))
          : null

      const refundsWrapper =
        obj.refunds && typeof obj.refunds === 'object' && !Array.isArray(obj.refunds)
          ? (obj.refunds as Record<string, unknown>)
          : null
      const refundsList = Array.isArray(refundsWrapper?.data) ? refundsWrapper.data : []
      const latestRefundObj =
        refundsList.length > 0 && refundsList[0] && typeof refundsList[0] === 'object'
          ? (refundsList[0] as Record<string, unknown>)
          : null
      const latestRefundAmount =
        typeof latestRefundObj?.amount === 'number' &&
        Number.isFinite(latestRefundObj.amount) &&
        latestRefundObj.amount > 0
          ? Math.round(latestRefundObj.amount)
          : null

      const prevAttrs =
        dataWrapper?.previous_attributes &&
        typeof dataWrapper.previous_attributes === 'object' &&
        !Array.isArray(dataWrapper.previous_attributes)
          ? (dataWrapper.previous_attributes as Record<string, unknown>)
          : null
      const prevAttrRefunded =
        typeof prevAttrs?.amount_refunded === 'number' &&
        Number.isFinite(prevAttrs.amount_refunded) &&
        prevAttrs.amount_refunded >= 0
          ? Math.round(prevAttrs.amount_refunded)
          : null

      const effectiveCumulative =
        cumulativeRefunded !== null
          ? cumulativeRefunded
          : latestRefundAmount !== null
            ? priorStoredRefunded + latestRefundAmount
            : totalAmount
      const isPartial =
        !isChargeback &&
        obj.refunded !== true &&
        totalAmount > 0 &&
        effectiveCumulative > 0 &&
        effectiveCumulative < totalAmount

      let refundCents: number
      if (isChargeback) {
        refundCents = totalAmount
      } else if (latestRefundAmount !== null) {
        refundCents = latestRefundAmount
      } else if (
        cumulativeRefunded !== null &&
        prevAttrRefunded !== null &&
        cumulativeRefunded >= prevAttrRefunded
      ) {
        refundCents = cumulativeRefunded - prevAttrRefunded
      } else if (
        cumulativeRefunded !== null &&
        priorStoredRefunded > 0
      ) {
        refundCents = Math.max(0, cumulativeRefunded - priorStoredRefunded)
      } else if (cumulativeRefunded !== null) {
        refundCents = cumulativeRefunded
      } else {
        refundCents = totalAmount
      }

      if (!isChargeback && refundCents <= 0) {
        return c.text('OK')
      }

      const nextCumulativeRefunded = Math.max(
        priorStoredRefunded + refundCents,
        cumulativeRefunded ?? 0,
      )
      try {
        await db
          .prepare(
            `INSERT INTO commerce_order_refunds(order_id,refunded_cents,updated_at)
           VALUES(?,?,?)
           ON CONFLICT(order_id) DO UPDATE SET
             refunded_cents = CASE WHEN excluded.refunded_cents > commerce_order_refunds.refunded_cents THEN excluded.refunded_cents ELSE commerce_order_refunds.refunded_cents END,
             updated_at = excluded.updated_at`,
          )
          .bind(orderId, nextCumulativeRefunded, occurredAt)
          .run()
      } catch {
        // ignore missing table in minimal custom test DBs
      }

      const rawStripeRefundCurrency = nonEmpty(obj.currency)
      const currency = (rawStripeRefundCurrency ?? 'UNKNOWN').toUpperCase()
      const refundIntervalInfo = deriveBillingIntervalInfo({
        isSubscription: Boolean(metaRow?.subscription_id),
        planDef,
        planId: plan,
      })

      if (isPartial) {
        await transitionBillingOrderStatus(env, {
          id: orderId,
          status: 'partially_refunded',
          fromStatus: 'paid',
        })
        forwardPaymentFact(
          c,
          env,
          buildDashboardPaymentFact({
            provider: 'stripe',
            event_id: eventId,
            order_id: orderId,
            ...(metaRow?.subscription_id ? { subscription_id: metaRow.subscription_id } : {}),
            actor_key: `user:${accountId}`,
            fact_type: 'refund',
            plan_mode: refundIntervalInfo.plan_mode,
            billing_interval: refundIntervalInfo.billing_interval,
            billing_interval_months: refundIntervalInfo.billing_interval_months,
            refund_minor: refundCents,
            currency: rawStripeRefundCurrency,
            status: 'refunded',
            occurred_at: occurredAt,
          }),
          'stripe',
        )
        const hookErr = await runWebhookRefundHook(
          c,
          {
            env,
            db,
            provider: 'stripe',
            accountId,
            planId: plan,
            plan: planDef,
            transactionId: orderId,
            subscriptionId: metaRow?.subscription_id ?? null,
            amountCents: refundCents,
            currency,
            eventId,
            occurredAt,
            partial: true,
            chargeback: false,
          },
          async () => {
            await db
              .prepare('DELETE FROM stripe_webhook_events WHERE event_id=?')
              .bind(eventId)
              .run()
            await restorePriorRefundLedger(db, orderId, priorRefundedRow, priorStoredRefunded)
          },
        )
        if (hookErr) return hookErr
        return c.json({ ok: true, partial_refund: true })
      }

      if (matchedTxnId) {
        await db
          .prepare("UPDATE paddle_orders SET status='revoked' WHERE transaction_id=?")
          .bind(matchedTxnId)
          .run()
      }
      if (metaRow?.subscription_id) {
        await db
          .prepare(
            "UPDATE paddle_subscriptions SET status='revoked', updated_at=? WHERE subscription_id=? AND status != 'canceled'",
          )
          .bind(occurredAt, metaRow.subscription_id)
          .run()
      }
      await recomputeAccountPro(db, env, accountId)
      const billingStatus = isChargeback ? 'disputed' : 'refunded'
      await persistBillingOrder(env, {
        id: orderId,
        accountId,
        plan,
        provider: 'stripe',
        amountCents: refundCents,
        currency,
        status: billingStatus,
        createdAt: Date.now(),
      })
      forwardPaymentFact(
        c,
        env,
        buildDashboardPaymentFact({
          provider: 'stripe',
          event_id: eventId,
          order_id: orderId,
          ...(metaRow?.subscription_id ? { subscription_id: metaRow.subscription_id } : {}),
          actor_key: `user:${accountId}`,
          fact_type: isChargeback ? 'chargeback' : 'refund',
          plan_mode: refundIntervalInfo.plan_mode,
          billing_interval: refundIntervalInfo.billing_interval,
          billing_interval_months: refundIntervalInfo.billing_interval_months,
          refund_minor: refundCents,
          currency: rawStripeRefundCurrency,
          status: billingStatus,
          occurred_at: occurredAt,
        }),
        'stripe',
      )
      const fullHookErr = await runWebhookRefundHook(
        c,
        {
          env,
          db,
          provider: 'stripe',
          accountId,
          planId: plan,
          plan: planDef,
          transactionId: orderId,
          subscriptionId: metaRow?.subscription_id ?? null,
          amountCents: refundCents,
          currency,
          eventId,
          occurredAt,
          partial: false,
          chargeback: isChargeback,
        },
        async () => {
          await db
            .prepare('DELETE FROM stripe_webhook_events WHERE event_id=?')
            .bind(eventId)
            .run()
          await restorePriorRefundLedger(db, orderId, priorRefundedRow, priorStoredRefunded)
          if (matchedTxnId && matchedOrder) {
            await db
              .prepare('UPDATE paddle_orders SET status=? WHERE transaction_id=?')
              .bind(matchedOrder.status, matchedTxnId)
              .run()
          }
          await recomputeAccountPro(db, env, accountId)
        },
      )
      if (fullHookErr) return fullHookErr
      return c.text('OK')
    }

    return c.text('Ignored')
  }

  function asObjRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  }

  function asFiniteInt(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value)
    return null
  }

  async function handlePolarWebhook(
    c: CommerceContext,
    env: CommerceEnv,
    rawBody: string,
  ): Promise<Response> {
    const blocked = ensurePolarConfigured(c, env, true)
    if (blocked) return blocked
    const webhookId = c.req.header('webhook-id') ?? c.req.header('Webhook-Id') ?? null
    const webhookTimestamp =
      c.req.header('webhook-timestamp') ?? c.req.header('Webhook-Timestamp') ?? null
    const webhookSignature =
      c.req.header('webhook-signature') ?? c.req.header('Webhook-Signature') ?? null
    const sigCheck = await verifyPolarWebhookSignature(
      rawBody,
      { webhookId, webhookTimestamp, webhookSignature },
      env.POLAR_WEBHOOK_SECRET!,
    )
    if (!sigCheck.ok) return c.text('Invalid signature', 401)

    let parsed: Record<string, unknown> | null = null
    try {
      parsed = asObjRecord(JSON.parse(rawBody))
    } catch {
      parsed = null
    }
    const eventType = nonEmpty(parsed?.type)
    const data = asObjRecord(parsed?.data)
    if (!eventType || !data) {
      return c.text('Malformed event', 400)
    }

    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)
    await ensureCommerceSchema(db)

    const occurredAt =
      nonEmpty(parsed?.timestamp) ??
      (sigCheck.timestamp
        ? new Date(sigCheck.timestamp * 1000).toISOString()
        : new Date().toISOString())
    const entityId = nonEmpty(data.id) ?? webhookId ?? eventType
    const eventId = nonEmpty(webhookId) ?? nonEmpty(parsed?.id) ?? `${eventType}:${entityId}:${occurredAt}`
    const metadata = asObjRecord(data.metadata)
    const affiliateRef = extractCustomDataString(metadata, ['affiliate_ref', 'via', 'ref'])
    const customerObj = asObjRecord(data.customer)
    const productObj = asObjRecord(data.product)
    const subscriptionObj = asObjRecord(data.subscription)

    // 1. Subscription lifecycle (`subscription.active` | `subscription.updated` | `subscription.canceled` | `subscription.revoked`)
    if (
      eventType === 'subscription.active' ||
      eventType === 'subscription.updated' ||
      eventType === 'subscription.canceled' ||
      eventType === 'subscription.revoked'
    ) {
      const subscriptionId = nonEmpty(data.id)
      if (!subscriptionId) return c.text('Missing subscription', 400)
      const customerId = nonEmpty(data.customer_id) ?? nonEmpty(customerObj?.id)
      const rawStatus =
        eventType === 'subscription.revoked'
          ? 'revoked'
          : eventType === 'subscription.canceled'
            ? 'canceled'
            : eventType === 'subscription.active'
              ? 'active'
              : (nonEmpty(data.status)?.toLowerCase() ?? 'active')
      const normalizedStatus =
        rawStatus === 'cancelled'
          ? 'canceled'
          : rawStatus === 'incomplete_expired' || rawStatus === 'unpaid' || rawStatus === 'revoked'
            ? 'revoked'
            : rawStatus
      const currentPeriodEnd = nonEmpty(data.current_period_end)

      const existingSub = await loadSubscription(
        db,
        `SELECT ${SUBSCRIPTION_COLUMNS} FROM paddle_subscriptions WHERE subscription_id=?`,
        subscriptionId,
      )
      const accountId =
        existingSub?.account ??
        (await resolveAccountForWebhook(db, {
          customData: metadata,
          subscriptionId,
          customerId,
        }))
      if (!accountId) return c.text('Unrelated subscription')
      const acct = await first(db.prepare('SELECT id FROM accounts WHERE id=?').bind(accountId))
      if (!acct) return c.text('Unrelated subscription')

      const claimed = await claimUniqueWebhookEvent(
        db,
        'INSERT OR IGNORE INTO polar_webhook_events(event_id,entity_id,event_type,occurred_at) VALUES(?,?,?,?)',
        [eventId, subscriptionId, eventType, occurredAt],
        'SELECT 1 AS ok FROM polar_webhook_events WHERE event_id=?',
        eventId,
      )
      if (!claimed) return c.text('OK')

      if (
        existingSub &&
        isStaleSubscriptionTransition(
          existingSub.status,
          existingSub.updated_at,
          normalizedStatus,
          occurredAt,
        )
      ) {
        return c.json({ ok: true, ignored: true, reason: 'stale_event' })
      }

      const productId =
        nonEmpty(data.product_id) ??
        nonEmpty(productObj?.id) ??
        nonEmpty(data.product_price_id) ??
        existingSub?.price_id ??
        null
      const plan =
        (extractCustomDataString(metadata, ['plan'])
          ? catalog.normalize(extractCustomDataString(metadata, ['plan']))
          : null) ?? catalog.subscriptionPlanFor(env, productId, 'polar')

      const statements = [
        db
          .prepare(
            `INSERT INTO paddle_subscriptions(subscription_id,account,customer_id,price_id,plan,status,current_period_end,updated_at)
             VALUES(?,?,?,?,?,?,?,?)
             ON CONFLICT(subscription_id) DO UPDATE SET
               customer_id = COALESCE(excluded.customer_id, paddle_subscriptions.customer_id),
               price_id = COALESCE(excluded.price_id, paddle_subscriptions.price_id),
               plan = excluded.plan,
               status = excluded.status,
               current_period_end = COALESCE(excluded.current_period_end, paddle_subscriptions.current_period_end),
               updated_at = excluded.updated_at
             WHERE excluded.updated_at > paddle_subscriptions.updated_at
                OR (
                  excluded.updated_at = paddle_subscriptions.updated_at
                  AND NOT (
                    paddle_subscriptions.status IN ('canceled', 'revoked')
                    AND excluded.status NOT IN ('canceled', 'revoked')
                  )
                  AND NOT (
                    paddle_subscriptions.status = 'canceled'
                    AND excluded.status != 'canceled'
                  )
                  AND NOT (
                    paddle_subscriptions.status NOT IN ('active', 'trialing')
                    AND excluded.status IN ('active', 'trialing')
                  )
                )`,
          )
          .bind(
            subscriptionId,
            accountId,
            customerId,
            productId,
            plan,
            normalizedStatus,
            currentPeriodEnd,
            occurredAt,
          ),
      ]
      if (customerId) statements.push(upsertCustomer(db, customerId, accountId, occurredAt))
      await db.batch(statements)
      await recomputeAccountPro(db, env, accountId)
      await runHook('onSubscriptionChanged', hooks.onSubscriptionChanged, {
        env,
        db,
        accountId,
        subscriptionId,
        planId: plan,
        plan: catalog.byId.get(plan) ?? null,
        status: normalizedStatus,
        previousStatus: existingSub?.status ?? null,
        currentPeriodEnd,
        eventType,
        eventId,
        occurredAt,
      })
      return c.text('OK')
    }

    // 2. Paid order (`order.paid`)
    if (eventType === 'order.paid') {
      const orderId = nonEmpty(data.id) ?? nonEmpty(metadata?.order_id) ?? nonEmpty(data.checkout_id)
      if (!orderId) return c.text('Missing transaction', 400)
      const explicitPolarTotal =
        parseSignedMinorAmount(data.total_amount) ??
        parseSignedMinorAmount(data.amount) ??
        parseSignedMinorAmount(data.net_amount)
      if (explicitPolarTotal !== null && explicitPolarTotal <= 0) {
        return c.text('Ignored non-positive payment')
      }
      const checkoutId = nonEmpty(data.checkout_id)
      const metaOrderId = nonEmpty(metadata?.order_id)
      const subscriptionId = nonEmpty(data.subscription_id) ?? nonEmpty(subscriptionObj?.id)
      const customerId = nonEmpty(data.customer_id) ?? nonEmpty(customerObj?.id)
      const productId =
        nonEmpty(data.product_id) ?? nonEmpty(productObj?.id) ?? nonEmpty(data.product_price_id)

      const lookupIds = [orderId, checkoutId, metaOrderId].filter((v): v is string => Boolean(v))
      let order: { account: string; price_id: string; status: string } | null = null
      let matchedLookupId: string | null = null
      for (const candidate of lookupIds) {
        const found = await first<{ account: string; price_id: string; status: string }>(
          db.prepare('SELECT account,price_id,status FROM paddle_orders WHERE transaction_id=?').bind(candidate),
        )
        if (found) {
          order = found
          matchedLookupId = candidate
          break
        }
      }

      const accountId =
        order?.account ??
        (await resolveAccountForWebhook(db, {
          customData: metadata,
          subscriptionId,
          customerId,
        }))
      if (!accountId) return c.text('Unrelated transaction')
      const acct = await first(db.prepare('SELECT id FROM accounts WHERE id=?').bind(accountId))
      if (!acct) return c.text('Unrelated transaction')

      const claimed = await claimUniqueWebhookEvent(
        db,
        'INSERT OR IGNORE INTO polar_webhook_events(event_id,entity_id,event_type,occurred_at) VALUES(?,?,?,?)',
        [eventId, orderId, eventType, occurredAt],
        'SELECT 1 AS ok FROM polar_webhook_events WHERE event_id=?',
        eventId,
      )
      if (!claimed) return c.text('OK')

      let existingMeta: { plan: string; subscription_id: string | null } | null = null
      if (matchedLookupId) {
        existingMeta = await first<{ plan: string; subscription_id: string | null }>(
          db
            .prepare('SELECT plan, subscription_id FROM paddle_order_meta WHERE transaction_id=?')
            .bind(matchedLookupId),
        ).catch(() => null)
      }
      const rawPlanHint = extractCustomDataString(metadata, ['plan'])
      const plan =
        (existingMeta?.plan ? catalog.normalize(existingMeta.plan) : null) ??
        (rawPlanHint ? catalog.normalize(rawPlanHint) : null) ??
        (subscriptionId
          ? catalog.subscriptionPlanFor(env, productId ?? order?.price_id ?? null, 'polar')
          : (catalog.configuredPrices(env, 'polar').planByPrice.get(productId ?? order?.price_id ?? '')?.id ??
              catalog.defaultPlan))
      const planDef = catalog.byId.get(plan) ?? null
      const resolvedPriceId =
        productId ??
        order?.price_id ??
        catalog.priceFor(env, planDef ?? catalog.plans[0]!, 'polar').priceId ??
        'polar_product'

      const amountCents =
        asFiniteInt(data.total_amount) ??
        asFiniteInt(data.amount) ??
        asFiniteInt(data.net_amount) ??
        planDef?.amountCents ??
        0
      const rawPolarCurrency = nonEmpty(data.currency)
      const currency = (rawPolarCurrency ?? 'UNKNOWN').toUpperCase()
      const polarFeeMinor = parseMinorUnitsInt(
        asFiniteInt(data.platform_fee_amount) ?? asFiniteInt(data.fee_amount),
      )

      const stmts = [
        db
          .prepare(
            "INSERT INTO paddle_orders(transaction_id,account,price_id,status) VALUES(?,?,?,'paid') ON CONFLICT(transaction_id) DO UPDATE SET status=CASE WHEN paddle_orders.status='revoked' THEN paddle_orders.status ELSE 'paid' END",
          )
          .bind(orderId, accountId, resolvedPriceId),
        db
          .prepare(
            `INSERT INTO paddle_order_meta(transaction_id,account,plan,subscription_id,customer_id,updated_at)
             VALUES(?,?,?,?,?,?)
             ON CONFLICT(transaction_id) DO UPDATE SET
               plan = excluded.plan,
               subscription_id = COALESCE(excluded.subscription_id, paddle_order_meta.subscription_id),
               customer_id = COALESCE(excluded.customer_id, paddle_order_meta.customer_id),
               updated_at = excluded.updated_at`,
          )
          .bind(orderId, accountId, plan, subscriptionId, customerId, occurredAt),
      ]
      if (checkoutId && checkoutId !== orderId) {
        stmts.push(
          db
            .prepare("UPDATE paddle_orders SET status='superseded' WHERE transaction_id=? AND status!='revoked'")
            .bind(checkoutId),
        )
      }
      if (customerId) stmts.push(upsertCustomer(db, customerId, accountId, occurredAt))
      if (subscriptionId && order?.status !== 'revoked') {
        stmts.push(
          db
            .prepare(
              `INSERT INTO paddle_subscriptions(subscription_id,account,customer_id,price_id,plan,status,current_period_end,updated_at)
               VALUES(?,?,?,?,?,'active',NULL,?)
               ON CONFLICT(subscription_id) DO UPDATE SET
                 customer_id = COALESCE(excluded.customer_id, paddle_subscriptions.customer_id),
                 price_id = COALESCE(excluded.price_id, paddle_subscriptions.price_id),
                 plan = excluded.plan,
                 status = CASE WHEN paddle_subscriptions.status IN ('canceled', 'revoked') THEN paddle_subscriptions.status ELSE 'active' END,
                 updated_at = excluded.updated_at
               WHERE paddle_subscriptions.status NOT IN ('canceled', 'revoked')
                 AND (
                   excluded.updated_at > paddle_subscriptions.updated_at
                   OR (
                     excluded.updated_at = paddle_subscriptions.updated_at
                     AND paddle_subscriptions.status IN ('active', 'trialing')
                   )
                 )`,
            )
            .bind(subscriptionId, accountId, customerId, resolvedPriceId, plan, occurredAt),
        )
      }
      await db.batch(stmts)
      await recomputeAccountPro(db, env, accountId)

      if (order?.status !== 'paid' && order?.status !== 'superseded' && order?.status !== 'revoked') {
        await persistBillingOrder(env, {
          id: orderId,
          accountId,
          plan,
          provider: 'polar',
          amountCents,
          currency,
          status: 'paid',
          createdAt: Date.now(),
        })
        const polarIntervalInfo = deriveBillingIntervalInfo({
          isSubscription: Boolean(subscriptionId),
          planDef,
          planId: plan,
          rawInterval: nonEmpty(subscriptionObj?.recurring_interval) ?? nonEmpty(data.recurring_interval),
          rawIntervalCount:
            asFiniteInt(subscriptionObj?.recurring_interval_count) ??
            asFiniteInt(data.recurring_interval_count),
          periodStartsAt: nonEmpty(subscriptionObj?.current_period_start),
          periodEndsAt: nonEmpty(subscriptionObj?.current_period_end),
        })
        forwardPaymentFact(
          c,
          env,
          buildDashboardPaymentFact({
            provider: 'polar',
            event_id: eventId,
            order_id: orderId,
            ...(subscriptionId ? { subscription_id: subscriptionId } : {}),
            actor_key: `user:${accountId}`,
            fact_type: subscriptionId ? 'subscription_charge' : 'one_time_charge',
            plan_mode: polarIntervalInfo.plan_mode,
            billing_interval: polarIntervalInfo.billing_interval,
            billing_interval_months: polarIntervalInfo.billing_interval_months,
            gross_minor: amountCents,
            ...(polarFeeMinor !== null ? { fee_minor: polarFeeMinor } : {}),
            currency: rawPolarCurrency,
            status: 'paid',
            occurred_at: occurredAt,
          }),
          'polar',
        )
        const hookErr = await runWebhookPaymentHook(
          c,
          {
            env,
            db,
            provider: 'polar',
            accountId,
            planId: plan,
            plan: planDef,
            transactionId: orderId,
            subscriptionId,
            amountCents,
            currency,
            eventId,
            occurredAt,
            ...(affiliateRef ? { affiliateRef } : {}),
          },
          async () => {
            await db
              .prepare('DELETE FROM polar_webhook_events WHERE event_id=?')
              .bind(eventId)
              .run()
            await db
              .prepare('UPDATE paddle_orders SET status=? WHERE transaction_id=?')
              .bind(order?.status ?? 'pending', orderId)
              .run()
            if (checkoutId && checkoutId !== orderId) {
              await db
                .prepare("UPDATE paddle_orders SET status='pending' WHERE transaction_id=? AND status='superseded'")
                .bind(checkoutId)
                .run()
            }
            await recomputeAccountPro(db, env, accountId)
          },
        )
        if (hookErr) return hookErr
      }
      return c.text('OK')
    }

    // 3. Refund (`order.refunded`)
    if (eventType === 'order.refunded') {
      const lookupIds = [
        nonEmpty(data.id),
        nonEmpty(data.checkout_id),
        nonEmpty(metadata?.order_id),
      ].filter((v): v is string => Boolean(v))
      let matchedTxnId: string | null = null
      let matchedOrder: { account: string; price_id: string; status: string } | null = null
      for (const candidateId of lookupIds) {
        const found = await first<{ account: string; price_id: string; status: string }>(
          db
            .prepare('SELECT account,price_id,status FROM paddle_orders WHERE transaction_id=?')
            .bind(candidateId),
        )
        if (found) {
          matchedTxnId = candidateId
          matchedOrder = found
          break
        }
      }
      const customerId = nonEmpty(data.customer_id) ?? nonEmpty(customerObj?.id)
      const subscriptionIdFromPayload = nonEmpty(data.subscription_id) ?? nonEmpty(subscriptionObj?.id)
      const accountId =
        matchedOrder?.account ??
        (await resolveAccountForWebhook(db, {
          customData: metadata,
          subscriptionId: subscriptionIdFromPayload,
          customerId,
        }))
      if (!accountId) return c.text('Unrelated transaction')

      const claimed = await claimUniqueWebhookEvent(
        db,
        'INSERT OR IGNORE INTO polar_webhook_events(event_id,entity_id,event_type,occurred_at) VALUES(?,?,?,?)',
        [eventId, matchedTxnId ?? entityId, eventType, occurredAt],
        'SELECT 1 AS ok FROM polar_webhook_events WHERE event_id=?',
        eventId,
      )
      if (!claimed) return c.text('OK')

      const metaRow = matchedTxnId
        ? await first<{ plan: string; subscription_id: string | null }>(
            db
              .prepare('SELECT plan, subscription_id FROM paddle_order_meta WHERE transaction_id=?')
              .bind(matchedTxnId),
          ).catch(() => null)
        : null
      const plan =
        (metaRow?.plan ? catalog.normalize(metaRow.plan) : null) ??
        (extractCustomDataString(metadata, ['plan'])
          ? catalog.normalize(extractCustomDataString(metadata, ['plan']))
          : null) ??
        catalog.defaultPlan
      const planDef = catalog.byId.get(plan) ?? null
      const orderId = matchedTxnId ?? lookupIds[0] ?? entityId
      const effectiveSubId = metaRow?.subscription_id ?? subscriptionIdFromPayload ?? null
      const totalAmount =
        asFiniteInt(data.total_amount) ??
        asFiniteInt(data.amount) ??
        planDef?.amountCents ??
        0
      const priorRefundedRow = await first<{ refunded_cents: number }>(
        db.prepare('SELECT refunded_cents FROM commerce_order_refunds WHERE order_id=?').bind(orderId),
      ).catch(() => null)
      const priorStoredRefunded = Math.max(0, asFiniteInt(priorRefundedRow?.refunded_cents) ?? 0)
      const cumulativeRefunded = asFiniteInt(data.refunded_amount)
      const rawRefundedDelta =
        cumulativeRefunded !== null
          ? cumulativeRefunded >= priorStoredRefunded && priorStoredRefunded > 0
            ? cumulativeRefunded - priorStoredRefunded
            : cumulativeRefunded
          : totalAmount
      const refundCents = Math.max(0, rawRefundedDelta)
      const nextCumulative = Math.max(priorStoredRefunded + refundCents, cumulativeRefunded ?? 0)
      try {
        await db
          .prepare(
            `INSERT INTO commerce_order_refunds(order_id,refunded_cents,updated_at)
           VALUES(?,?,?)
           ON CONFLICT(order_id) DO UPDATE SET
             refunded_cents = CASE WHEN excluded.refunded_cents > commerce_order_refunds.refunded_cents THEN excluded.refunded_cents ELSE commerce_order_refunds.refunded_cents END,
             updated_at = excluded.updated_at`,
          )
          .bind(orderId, nextCumulative, occurredAt)
          .run()
      } catch {
        // ignore missing table in minimal custom test DBs
      }

      const isPartial =
        nonEmpty(data.status)?.toLowerCase() !== 'refunded' &&
        totalAmount > 0 &&
        nextCumulative > 0 &&
        nextCumulative < totalAmount
      const rawPolarRefundCurrency = nonEmpty(data.currency)
      const currency = (rawPolarRefundCurrency ?? 'UNKNOWN').toUpperCase()
      const polarRefundInterval = deriveBillingIntervalInfo({
        isSubscription: Boolean(effectiveSubId),
        planDef,
        planId: plan,
        rawInterval: nonEmpty(subscriptionObj?.recurring_interval) ?? nonEmpty(data.recurring_interval),
        rawIntervalCount:
          asFiniteInt(subscriptionObj?.recurring_interval_count) ??
          asFiniteInt(data.recurring_interval_count),
      })

      if (isPartial) {
        await transitionBillingOrderStatus(env, {
          id: orderId,
          status: 'partially_refunded',
          fromStatus: 'paid',
        })
        forwardPaymentFact(
          c,
          env,
          buildDashboardPaymentFact({
            provider: 'polar',
            event_id: eventId,
            order_id: orderId,
            ...(effectiveSubId ? { subscription_id: effectiveSubId } : {}),
            actor_key: `user:${accountId}`,
            fact_type: 'refund',
            plan_mode: polarRefundInterval.plan_mode,
            billing_interval: polarRefundInterval.billing_interval,
            billing_interval_months: polarRefundInterval.billing_interval_months,
            refund_minor: refundCents,
            currency: rawPolarRefundCurrency,
            status: 'refunded',
            occurred_at: occurredAt,
          }),
          'polar',
        )
        const hookErr = await runWebhookRefundHook(
          c,
          {
            env,
            db,
            provider: 'polar',
            accountId,
            planId: plan,
            plan: planDef,
            transactionId: orderId,
            subscriptionId: effectiveSubId,
            amountCents: refundCents,
            currency,
            eventId,
            occurredAt,
            partial: true,
            chargeback: false,
          },
          async () => {
            await db
              .prepare('DELETE FROM polar_webhook_events WHERE event_id=?')
              .bind(eventId)
              .run()
            await restorePriorRefundLedger(db, orderId, priorRefundedRow, priorStoredRefunded)
          },
        )
        if (hookErr) return hookErr
        return c.json({ ok: true, partial_refund: true })
      }

      if (matchedTxnId) {
        await db
          .prepare("UPDATE paddle_orders SET status='revoked' WHERE transaction_id=?")
          .bind(matchedTxnId)
          .run()
      }
      if (effectiveSubId) {
        await db
          .prepare(
            "UPDATE paddle_subscriptions SET status='revoked', updated_at=? WHERE subscription_id=? AND status != 'canceled'",
          )
          .bind(occurredAt, effectiveSubId)
          .run()
      }
      await recomputeAccountPro(db, env, accountId)
      await persistBillingOrder(env, {
        id: orderId,
        accountId,
        plan,
        provider: 'polar',
        amountCents: refundCents,
        currency,
        status: 'refunded',
        createdAt: Date.now(),
      })
      forwardPaymentFact(
        c,
        env,
        buildDashboardPaymentFact({
          provider: 'polar',
          event_id: eventId,
          order_id: orderId,
          ...(effectiveSubId ? { subscription_id: effectiveSubId } : {}),
          actor_key: `user:${accountId}`,
          fact_type: 'refund',
          plan_mode: polarRefundInterval.plan_mode,
          billing_interval: polarRefundInterval.billing_interval,
          billing_interval_months: polarRefundInterval.billing_interval_months,
          refund_minor: refundCents,
          currency: rawPolarRefundCurrency,
          status: 'refunded',
          occurred_at: occurredAt,
        }),
        'polar',
      )
      const fullHookErr = await runWebhookRefundHook(
        c,
        {
          env,
          db,
          provider: 'polar',
          accountId,
          planId: plan,
          plan: planDef,
          transactionId: orderId,
          subscriptionId: effectiveSubId,
          amountCents: refundCents,
          currency,
          eventId,
          occurredAt,
          partial: false,
          chargeback: false,
        },
        async () => {
          await db
            .prepare('DELETE FROM polar_webhook_events WHERE event_id=?')
            .bind(eventId)
            .run()
          await restorePriorRefundLedger(db, orderId, priorRefundedRow, priorStoredRefunded)
          if (matchedTxnId && matchedOrder) {
            await db
              .prepare('UPDATE paddle_orders SET status=? WHERE transaction_id=?')
              .bind(matchedOrder.status, matchedTxnId)
              .run()
          }
          await recomputeAccountPro(db, env, accountId)
        },
      )
      if (fullHookErr) return fullHookErr
      return c.text('OK')
    }

    return c.text('Ignored')
  }

  async function handleCreemWebhook(
    c: CommerceContext,
    env: CommerceEnv,
    rawBody: string,
    creemSig: string,
  ): Promise<Response> {
    const blocked = ensureCreemConfigured(c, env, true)
    if (blocked) return blocked
    const sigCheck = await verifyCreemWebhookSignature(
      rawBody,
      creemSig,
      env.CREEM_WEBHOOK_SECRET!,
      { toleranceSeconds: 300 },
    )
    if (!sigCheck.ok) {
      return c.text(
        sigCheck.reason === 'timestamp_outside_tolerance'
          ? 'Webhook timestamp outside tolerance'
          : 'Invalid signature',
        401,
      )
    }

    let parsed: Record<string, unknown> | null = null
    try {
      parsed = asObjRecord(JSON.parse(rawBody))
    } catch {
      parsed = null
    }
    const eventType = nonEmpty(parsed?.eventType) ?? nonEmpty(parsed?.type)
    const obj = asObjRecord(parsed?.object) ?? asObjRecord(parsed?.data)
    if (!eventType || !obj) {
      return c.text('Malformed event', 400)
    }

    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)
    await ensureCommerceSchema(db)

    const createdAtRaw = parsed?.created_at
    const occurredAt =
      typeof createdAtRaw === 'number' && Number.isFinite(createdAtRaw)
        ? new Date(createdAtRaw > 1e12 ? createdAtRaw : createdAtRaw * 1000).toISOString()
        : nonEmpty(createdAtRaw) ?? new Date().toISOString()

    const orderObj = asObjRecord(obj.order)
    const subObj = asObjRecord(obj.subscription)
    const custObj = asObjRecord(obj.customer)
    const prodObj = asObjRecord(obj.product)
    const checkoutObj = asObjRecord(obj.checkout)
    const txnObj = asObjRecord(obj.transaction)

    const mergedMeta: Record<string, unknown> = {
      ...(asObjRecord(subObj?.metadata) ?? {}),
      ...(asObjRecord(orderObj?.metadata) ?? {}),
      ...(asObjRecord(checkoutObj?.metadata) ?? {}),
      ...(asObjRecord(obj.metadata) ?? {}),
    }
    const metadata = Object.keys(mergedMeta).length > 0 ? mergedMeta : null
    const affiliateRef = extractCustomDataString(metadata, ['affiliate_ref', 'via', 'ref'])
    const entityId = nonEmpty(obj.id) ?? nonEmpty(orderObj?.id) ?? eventType
    const eventId = nonEmpty(parsed?.id) ?? `creem_sha256:${await sha256HexAsync(rawBody)}`

    // 1. Subscription lifecycle (`subscription.active|canceled|expired|past_due|paused|updated|revoked`)
    if (
      eventType === 'subscription.active' ||
      eventType === 'subscription.canceled' ||
      eventType === 'subscription.expired' ||
      eventType === 'subscription.past_due' ||
      eventType === 'subscription.paused' ||
      eventType === 'subscription.updated' ||
      eventType === 'subscription.revoked'
    ) {
      const subscriptionId = nonEmpty(obj.id) ?? nonEmpty(subObj?.id)
      if (!subscriptionId) return c.text('Missing subscription', 400)
      const customerId = nonEmpty(custObj?.id) ?? nonEmpty(obj.customer)
      const rawStatus =
        eventType === 'subscription.canceled'
          ? 'canceled'
          : eventType === 'subscription.expired' || eventType === 'subscription.revoked'
            ? 'revoked'
            : eventType === 'subscription.past_due'
              ? 'past_due'
              : eventType === 'subscription.paused'
                ? 'paused'
                : eventType === 'subscription.active'
                  ? 'active'
                  : (nonEmpty(obj.status)?.toLowerCase() ?? 'active')
      const normalizedStatus =
        rawStatus === 'cancelled'
          ? 'canceled'
          : rawStatus === 'unpaid' || rawStatus === 'expired' || rawStatus === 'revoked'
            ? 'revoked'
            : rawStatus
      const currentPeriodEnd =
        nonEmpty(obj.current_period_end_date) ?? nonEmpty(obj.current_period_end)

      const existingSub = await loadSubscription(
        db,
        `SELECT ${SUBSCRIPTION_COLUMNS} FROM paddle_subscriptions WHERE subscription_id=?`,
        subscriptionId,
      )
      const accountId =
        existingSub?.account ??
        (await resolveAccountForWebhook(db, {
          customData: metadata,
          subscriptionId,
          customerId,
        }))
      if (!accountId) return c.text('Unrelated subscription')
      const acct = await first(db.prepare('SELECT id FROM accounts WHERE id=?').bind(accountId))
      if (!acct) return c.text('Unrelated subscription')

      const claimed = await claimUniqueWebhookEvent(
        db,
        'INSERT OR IGNORE INTO creem_webhook_events(event_id,entity_id,event_type,occurred_at) VALUES(?,?,?,?)',
        [eventId, subscriptionId, eventType, occurredAt],
        'SELECT 1 AS ok FROM creem_webhook_events WHERE event_id=?',
        eventId,
      )
      if (!claimed) return c.text('OK')

      if (
        existingSub &&
        isStaleSubscriptionTransition(
          existingSub.status,
          existingSub.updated_at,
          normalizedStatus,
          occurredAt,
        )
      ) {
        return c.json({ ok: true, ignored: true, reason: 'stale_event' })
      }

      const productId =
        nonEmpty(prodObj?.id) ?? nonEmpty(obj.product) ?? existingSub?.price_id ?? null
      const plan =
        (extractCustomDataString(metadata, ['plan'])
          ? catalog.normalize(extractCustomDataString(metadata, ['plan']))
          : null) ?? catalog.subscriptionPlanFor(env, productId, 'creem')

      const statements = [
        db
          .prepare(
            `INSERT INTO paddle_subscriptions(subscription_id,account,customer_id,price_id,plan,status,current_period_end,updated_at)
             VALUES(?,?,?,?,?,?,?,?)
             ON CONFLICT(subscription_id) DO UPDATE SET
               customer_id = COALESCE(excluded.customer_id, paddle_subscriptions.customer_id),
               price_id = COALESCE(excluded.price_id, paddle_subscriptions.price_id),
               plan = excluded.plan,
               status = excluded.status,
               current_period_end = COALESCE(excluded.current_period_end, paddle_subscriptions.current_period_end),
               updated_at = excluded.updated_at
             WHERE excluded.updated_at > paddle_subscriptions.updated_at
                OR (
                  excluded.updated_at = paddle_subscriptions.updated_at
                  AND NOT (
                    paddle_subscriptions.status IN ('canceled', 'revoked')
                    AND excluded.status NOT IN ('canceled', 'revoked')
                  )
                  AND NOT (
                    paddle_subscriptions.status = 'canceled'
                    AND excluded.status != 'canceled'
                  )
                  AND NOT (
                    paddle_subscriptions.status NOT IN ('active', 'trialing')
                    AND excluded.status IN ('active', 'trialing')
                  )
                )`,
          )
          .bind(
            subscriptionId,
            accountId,
            customerId,
            productId,
            plan,
            normalizedStatus,
            currentPeriodEnd,
            occurredAt,
          ),
      ]
      if (customerId) statements.push(upsertCustomer(db, customerId, accountId, occurredAt))
      await db.batch(statements)
      await recomputeAccountPro(db, env, accountId)
      await runHook('onSubscriptionChanged', hooks.onSubscriptionChanged, {
        env,
        db,
        accountId,
        subscriptionId,
        planId: plan,
        plan: catalog.byId.get(plan) ?? null,
        status: normalizedStatus,
        previousStatus: existingSub?.status ?? null,
        currentPeriodEnd,
        eventType,
        eventId,
        occurredAt,
      })
      return c.text('OK')
    }

    // 2. Paid checkout / subscription renewal (`checkout.completed` | `subscription.paid`)
    if (eventType === 'checkout.completed' || eventType === 'subscription.paid') {
      const txnId =
        nonEmpty(orderObj?.id) ??
        nonEmpty(obj.last_transaction_id) ??
        nonEmpty(obj.id) ??
        nonEmpty(metadata?.order_id)
      if (!txnId) return c.text('Missing transaction', 400)
      const explicitCreemTotal =
        parseSignedMinorAmount(orderObj?.amount) ??
        parseSignedMinorAmount(obj.amount) ??
        parseSignedMinorAmount(prodObj?.price)
      if (explicitCreemTotal !== null && explicitCreemTotal <= 0) {
        return c.text('Ignored non-positive payment')
      }
      const checkoutId =
        eventType === 'checkout.completed' ? nonEmpty(obj.id) : nonEmpty(checkoutObj?.id)
      const metaOrderId = nonEmpty(metadata?.order_id)
      const subscriptionId =
        nonEmpty(subObj?.id) ??
        nonEmpty(obj.subscription) ??
        (eventType === 'subscription.paid' ? nonEmpty(obj.id) : null)
      const customerId = nonEmpty(custObj?.id) ?? nonEmpty(obj.customer)
      const productId = nonEmpty(prodObj?.id) ?? nonEmpty(obj.product)

      const lookupIds = [txnId, checkoutId, metaOrderId].filter((v): v is string => Boolean(v))
      let order: { account: string; price_id: string; status: string } | null = null
      let matchedLookupId: string | null = null
      for (const candidate of lookupIds) {
        const found = await first<{ account: string; price_id: string; status: string }>(
          db.prepare('SELECT account,price_id,status FROM paddle_orders WHERE transaction_id=?').bind(candidate),
        )
        if (found) {
          order = found
          matchedLookupId = candidate
          break
        }
      }

      const accountId =
        order?.account ??
        (await resolveAccountForWebhook(db, {
          customData: metadata,
          subscriptionId,
          customerId,
        }))
      if (!accountId) return c.text('Unrelated transaction')
      const acct = await first(db.prepare('SELECT id FROM accounts WHERE id=?').bind(accountId))
      if (!acct) return c.text('Unrelated transaction')

      const claimed = await claimUniqueWebhookEvent(
        db,
        'INSERT OR IGNORE INTO creem_webhook_events(event_id,entity_id,event_type,occurred_at) VALUES(?,?,?,?)',
        [eventId, txnId, eventType, occurredAt],
        'SELECT 1 AS ok FROM creem_webhook_events WHERE event_id=?',
        eventId,
      )
      if (!claimed) return c.text('OK')

      let existingMeta: { plan: string; subscription_id: string | null } | null = null
      if (matchedLookupId) {
        existingMeta = await first<{ plan: string; subscription_id: string | null }>(
          db
            .prepare('SELECT plan, subscription_id FROM paddle_order_meta WHERE transaction_id=?')
            .bind(matchedLookupId),
        ).catch(() => null)
      }
      const rawPlanHint = extractCustomDataString(metadata, ['plan'])
      const plan =
        (existingMeta?.plan ? catalog.normalize(existingMeta.plan) : null) ??
        (rawPlanHint ? catalog.normalize(rawPlanHint) : null) ??
        (subscriptionId
          ? catalog.subscriptionPlanFor(env, productId ?? order?.price_id ?? null, 'creem')
          : (catalog.configuredPrices(env, 'creem').planByPrice.get(productId ?? order?.price_id ?? '')?.id ??
              catalog.defaultPlan))
      const planDef = catalog.byId.get(plan) ?? null
      const resolvedPriceId =
        productId ??
        order?.price_id ??
        catalog.priceFor(env, planDef ?? catalog.plans[0]!, 'creem').priceId ??
        'creem_product'

      const amountCents =
        asFiniteInt(orderObj?.amount) ??
        asFiniteInt(obj.amount) ??
        asFiniteInt(prodObj?.price) ??
        planDef?.amountCents ??
        0
      const rawCreemCurrency =
        nonEmpty(orderObj?.currency) ??
        nonEmpty(obj.currency) ??
        nonEmpty(prodObj?.currency)
      const currency = (rawCreemCurrency ?? 'UNKNOWN').toUpperCase()
      const creemFeeMinor = parseMinorUnitsInt(asFiniteInt(orderObj?.fee) ?? asFiniteInt(obj.fee))

      const stmts = [
        db
          .prepare(
            "INSERT INTO paddle_orders(transaction_id,account,price_id,status) VALUES(?,?,?,'paid') ON CONFLICT(transaction_id) DO UPDATE SET status=CASE WHEN paddle_orders.status='revoked' THEN paddle_orders.status ELSE 'paid' END",
          )
          .bind(txnId, accountId, resolvedPriceId),
        db
          .prepare(
            `INSERT INTO paddle_order_meta(transaction_id,account,plan,subscription_id,customer_id,updated_at)
             VALUES(?,?,?,?,?,?)
             ON CONFLICT(transaction_id) DO UPDATE SET
               plan = excluded.plan,
               subscription_id = COALESCE(excluded.subscription_id, paddle_order_meta.subscription_id),
               customer_id = COALESCE(excluded.customer_id, paddle_order_meta.customer_id),
               updated_at = excluded.updated_at`,
          )
          .bind(txnId, accountId, plan, subscriptionId, customerId, occurredAt),
      ]
      if (checkoutId && checkoutId !== txnId) {
        stmts.push(
          db
            .prepare("UPDATE paddle_orders SET status='superseded' WHERE transaction_id=? AND status!='revoked'")
            .bind(checkoutId),
        )
      }
      if (customerId) stmts.push(upsertCustomer(db, customerId, accountId, occurredAt))
      if (subscriptionId && order?.status !== 'revoked') {
        stmts.push(
          db
            .prepare(
              `INSERT INTO paddle_subscriptions(subscription_id,account,customer_id,price_id,plan,status,current_period_end,updated_at)
               VALUES(?,?,?,?,?,'active',NULL,?)
               ON CONFLICT(subscription_id) DO UPDATE SET
                 customer_id = COALESCE(excluded.customer_id, paddle_subscriptions.customer_id),
                 price_id = COALESCE(excluded.price_id, paddle_subscriptions.price_id),
                 plan = excluded.plan,
                 status = CASE WHEN paddle_subscriptions.status IN ('canceled', 'revoked') THEN paddle_subscriptions.status ELSE 'active' END,
                 updated_at = excluded.updated_at
               WHERE paddle_subscriptions.status NOT IN ('canceled', 'revoked')
                 AND (
                   excluded.updated_at > paddle_subscriptions.updated_at
                   OR (
                     excluded.updated_at = paddle_subscriptions.updated_at
                     AND paddle_subscriptions.status IN ('active', 'trialing')
                   )
                 )`,
            )
            .bind(subscriptionId, accountId, customerId, resolvedPriceId, plan, occurredAt),
        )
      }
      await db.batch(stmts)
      await recomputeAccountPro(db, env, accountId)

      if (order?.status !== 'paid' && order?.status !== 'superseded' && order?.status !== 'revoked') {
        await persistBillingOrder(env, {
          id: txnId,
          accountId,
          plan,
          provider: 'creem',
          amountCents,
          currency,
          status: 'paid',
          createdAt: Date.now(),
        })
        const creemIntervalInfo = deriveBillingIntervalInfo({
          isSubscription: Boolean(subscriptionId),
          planDef,
          planId: plan,
          rawInterval:
            nonEmpty(prodObj?.billing_period) ??
            nonEmpty(subObj?.billing_period) ??
            nonEmpty(obj.billing_period),
          periodStartsAt: nonEmpty(subObj?.current_period_start_date),
          periodEndsAt: nonEmpty(subObj?.current_period_end_date),
        })
        forwardPaymentFact(
          c,
          env,
          buildDashboardPaymentFact({
            provider: 'creem',
            event_id: eventId,
            order_id: txnId,
            ...(subscriptionId ? { subscription_id: subscriptionId } : {}),
            actor_key: `user:${accountId}`,
            fact_type: subscriptionId ? 'subscription_charge' : 'one_time_charge',
            plan_mode: creemIntervalInfo.plan_mode,
            billing_interval: creemIntervalInfo.billing_interval,
            billing_interval_months: creemIntervalInfo.billing_interval_months,
            gross_minor: amountCents,
            ...(creemFeeMinor !== null ? { fee_minor: creemFeeMinor } : {}),
            currency: rawCreemCurrency,
            status: 'paid',
            occurred_at: occurredAt,
          }),
          'creem',
        )
        const hookErr = await runWebhookPaymentHook(
          c,
          {
            env,
            db,
            provider: 'creem',
            accountId,
            planId: plan,
            plan: planDef,
            transactionId: txnId,
            subscriptionId,
            amountCents,
            currency,
            eventId,
            occurredAt,
            ...(affiliateRef ? { affiliateRef } : {}),
          },
          async () => {
            await db
              .prepare('DELETE FROM creem_webhook_events WHERE event_id=?')
              .bind(eventId)
              .run()
            await db
              .prepare('UPDATE paddle_orders SET status=? WHERE transaction_id=?')
              .bind(order?.status ?? 'pending', txnId)
              .run()
            if (checkoutId && checkoutId !== txnId) {
              await db
                .prepare("UPDATE paddle_orders SET status='pending' WHERE transaction_id=? AND status='superseded'")
                .bind(checkoutId)
                .run()
            }
            await recomputeAccountPro(db, env, accountId)
          },
        )
        if (hookErr) return hookErr
      }
      return c.text('OK')
    }

    // 3. Refund (`refund.created`)
    if (eventType === 'refund.created') {
      const lookupIds = [
        nonEmpty(orderObj?.id),
        nonEmpty(obj.order_id),
        nonEmpty(checkoutObj?.id),
        nonEmpty(metadata?.order_id),
        nonEmpty(obj.id),
      ].filter((v): v is string => Boolean(v))
      let matchedTxnId: string | null = null
      let matchedOrder: { account: string; price_id: string; status: string } | null = null
      for (const candidateId of lookupIds) {
        const found = await first<{ account: string; price_id: string; status: string }>(
          db
            .prepare('SELECT account,price_id,status FROM paddle_orders WHERE transaction_id=?')
            .bind(candidateId),
        )
        if (found) {
          matchedTxnId = candidateId
          matchedOrder = found
          break
        }
      }
      const customerId = nonEmpty(custObj?.id) ?? nonEmpty(obj.customer)
      const subscriptionIdFromPayload = nonEmpty(subObj?.id) ?? nonEmpty(obj.subscription)
      const accountId =
        matchedOrder?.account ??
        (await resolveAccountForWebhook(db, {
          customData: metadata,
          subscriptionId: subscriptionIdFromPayload,
          customerId,
        }))
      if (!accountId) return c.text('Unrelated transaction')

      const claimed = await claimUniqueWebhookEvent(
        db,
        'INSERT OR IGNORE INTO creem_webhook_events(event_id,entity_id,event_type,occurred_at) VALUES(?,?,?,?)',
        [eventId, matchedTxnId ?? entityId, eventType, occurredAt],
        'SELECT 1 AS ok FROM creem_webhook_events WHERE event_id=?',
        eventId,
      )
      if (!claimed) return c.text('OK')

      const metaRow = matchedTxnId
        ? await first<{ plan: string; subscription_id: string | null }>(
            db
              .prepare('SELECT plan, subscription_id FROM paddle_order_meta WHERE transaction_id=?')
              .bind(matchedTxnId),
          ).catch(() => null)
        : null
      const plan =
        (metaRow?.plan ? catalog.normalize(metaRow.plan) : null) ??
        (extractCustomDataString(metadata, ['plan'])
          ? catalog.normalize(extractCustomDataString(metadata, ['plan']))
          : null) ??
        catalog.defaultPlan
      const planDef = catalog.byId.get(plan) ?? null
      const orderId = matchedTxnId ?? lookupIds[0] ?? entityId
      const effectiveSubId = metaRow?.subscription_id ?? subscriptionIdFromPayload ?? null
      const totalAmount =
        asFiniteInt(orderObj?.amount) ??
        asFiniteInt(txnObj?.amount) ??
        planDef?.amountCents ??
        0
      const refundCents = Math.max(
        0,
        asFiniteInt(obj.refund_amount) ?? asFiniteInt(obj.amount) ?? totalAmount,
      )
      const priorRefundedRow = await first<{ refunded_cents: number }>(
        db.prepare('SELECT refunded_cents FROM commerce_order_refunds WHERE order_id=?').bind(orderId),
      ).catch(() => null)
      const priorStoredRefunded = Math.max(0, asFiniteInt(priorRefundedRow?.refunded_cents) ?? 0)
      const nextCumulative = priorStoredRefunded + refundCents
      try {
        await db
          .prepare(
            `INSERT INTO commerce_order_refunds(order_id,refunded_cents,updated_at)
           VALUES(?,?,?)
           ON CONFLICT(order_id) DO UPDATE SET
             refunded_cents = CASE WHEN excluded.refunded_cents > commerce_order_refunds.refunded_cents THEN excluded.refunded_cents ELSE commerce_order_refunds.refunded_cents END,
             updated_at = excluded.updated_at`,
          )
          .bind(orderId, nextCumulative, occurredAt)
          .run()
      } catch {
        // ignore missing table in minimal custom test DBs
      }

      const isPartial = totalAmount > 0 && nextCumulative > 0 && nextCumulative < totalAmount
      const rawCreemRefundCurrency =
        nonEmpty(obj.refund_currency) ??
        nonEmpty(orderObj?.currency) ??
        nonEmpty(obj.currency)
      const currency = (rawCreemRefundCurrency ?? 'UNKNOWN').toUpperCase()
      const creemRefundInterval = deriveBillingIntervalInfo({
        isSubscription: Boolean(effectiveSubId),
        planDef,
        planId: plan,
        rawInterval:
          nonEmpty(prodObj?.billing_period) ??
          nonEmpty(subObj?.billing_period) ??
          nonEmpty(obj.billing_period),
      })

      if (isPartial) {
        await transitionBillingOrderStatus(env, {
          id: orderId,
          status: 'partially_refunded',
          fromStatus: 'paid',
        })
        forwardPaymentFact(
          c,
          env,
          buildDashboardPaymentFact({
            provider: 'creem',
            event_id: eventId,
            order_id: orderId,
            ...(effectiveSubId ? { subscription_id: effectiveSubId } : {}),
            actor_key: `user:${accountId}`,
            fact_type: 'refund',
            plan_mode: creemRefundInterval.plan_mode,
            billing_interval: creemRefundInterval.billing_interval,
            billing_interval_months: creemRefundInterval.billing_interval_months,
            refund_minor: refundCents,
            currency: rawCreemRefundCurrency,
            status: 'refunded',
            occurred_at: occurredAt,
          }),
          'creem',
        )
        const hookErr = await runWebhookRefundHook(
          c,
          {
            env,
            db,
            provider: 'creem',
            accountId,
            planId: plan,
            plan: planDef,
            transactionId: orderId,
            subscriptionId: effectiveSubId,
            amountCents: refundCents,
            currency,
            eventId,
            occurredAt,
            partial: true,
            chargeback: false,
          },
          async () => {
            await db
              .prepare('DELETE FROM creem_webhook_events WHERE event_id=?')
              .bind(eventId)
              .run()
            await restorePriorRefundLedger(db, orderId, priorRefundedRow, priorStoredRefunded)
          },
        )
        if (hookErr) return hookErr
        return c.json({ ok: true, partial_refund: true })
      }

      if (matchedTxnId) {
        await db
          .prepare("UPDATE paddle_orders SET status='revoked' WHERE transaction_id=?")
          .bind(matchedTxnId)
          .run()
      }
      if (effectiveSubId) {
        await db
          .prepare(
            "UPDATE paddle_subscriptions SET status='revoked', updated_at=? WHERE subscription_id=? AND status != 'canceled'",
          )
          .bind(occurredAt, effectiveSubId)
          .run()
      }
      await recomputeAccountPro(db, env, accountId)
      await persistBillingOrder(env, {
        id: orderId,
        accountId,
        plan,
        provider: 'creem',
        amountCents: refundCents,
        currency,
        status: 'refunded',
        createdAt: Date.now(),
      })
      forwardPaymentFact(
        c,
        env,
        buildDashboardPaymentFact({
          provider: 'creem',
          event_id: eventId,
          order_id: orderId,
          ...(effectiveSubId ? { subscription_id: effectiveSubId } : {}),
          actor_key: `user:${accountId}`,
          fact_type: 'refund',
          plan_mode: creemRefundInterval.plan_mode,
          billing_interval: creemRefundInterval.billing_interval,
          billing_interval_months: creemRefundInterval.billing_interval_months,
          refund_minor: refundCents,
          currency: rawCreemRefundCurrency,
          status: 'refunded',
          occurred_at: occurredAt,
        }),
        'creem',
      )
      const fullHookErr = await runWebhookRefundHook(
        c,
        {
          env,
          db,
          provider: 'creem',
          accountId,
          planId: plan,
          plan: planDef,
          transactionId: orderId,
          subscriptionId: effectiveSubId,
          amountCents: refundCents,
          currency,
          eventId,
          occurredAt,
          partial: false,
          chargeback: false,
        },
        async () => {
          await db
            .prepare('DELETE FROM creem_webhook_events WHERE event_id=?')
            .bind(eventId)
            .run()
          await restorePriorRefundLedger(db, orderId, priorRefundedRow, priorStoredRefunded)
          if (matchedTxnId && matchedOrder) {
            await db
              .prepare('UPDATE paddle_orders SET status=? WHERE transaction_id=?')
              .bind(matchedOrder.status, matchedTxnId)
              .run()
          }
          await recomputeAccountPro(db, env, accountId)
        },
      )
      if (fullHookErr) return fullHookErr
      return c.text('OK')
    }

    return c.text('Ignored')
  }

  async function handleWebhook(raw: unknown): Promise<Response> {
    const { c, env } = ctxOf(raw)
    const stripeSig = c.req.header('Stripe-Signature') ?? c.req.header('stripe-signature')
    const creemSig = c.req.header('creem-signature') ?? c.req.header('Creem-Signature')
    const polarSig = c.req.header('webhook-signature') ?? c.req.header('Webhook-Signature')
    const paddleSig = c.req.header('Paddle-Signature') ?? c.req.header('paddle-signature')
    const activeProvider = resolveProviderFromEnv(env)

    if (stripeSig || (!paddleSig && !polarSig && !creemSig && activeProvider === 'stripe')) {
      const rawBody = await c.req.text()
      return handleStripeWebhook(c, env, rawBody, stripeSig ?? '')
    }
    if (creemSig || (!paddleSig && !polarSig && !stripeSig && activeProvider === 'creem')) {
      const rawBody = await c.req.text()
      return handleCreemWebhook(c, env, rawBody, creemSig ?? '')
    }
    if (polarSig || (!paddleSig && !stripeSig && !creemSig && activeProvider === 'polar')) {
      const rawBody = await c.req.text()
      return handlePolarWebhook(c, env, rawBody)
    }
    const blocked = ensurePaddleConfigured(c, env)
    if (blocked) return blocked
    const rawBody = await c.req.text()
    const sigCheck = await verifyPaddleWebhookSignature(
      rawBody,
      paddleSig ?? null,
      env.PADDLE_WEBHOOK_SECRET!,
    )
    if (!sigCheck.ok) return c.text('Invalid signature', 401)
    let json: unknown = null
    try {
      json = JSON.parse(rawBody)
    } catch {
      json = null
    }
    const result = paddleWebhookEventSchema.safeParse(json)
    if (!result.success) return c.text('Malformed event', 400)
    const db = env.DB
    if (!db) return c.json({ error: 'Database unavailable' }, 503)
    await ensureCommerceSchema(db)
    if (SUBSCRIPTION_WEBHOOK_EVENTS.has(result.data.event_type)) {
      return handleSubscriptionWebhook(c, env, db, result.data)
    }
    return handleTransactionWebhook(c, env, db, result.data)
  }

  type WebhookEvent = z.infer<typeof paddleWebhookEventSchema>
  const ignoredPrice = (c: CommerceContext) =>
    c.json({ ok: true, ignored: true, reason: 'unrecognized_price_id' })

  // 1. Subscription lifecycle webhooks (created / activated / trialing / updated / canceled / past_due / paused / resumed)
  async function handleSubscriptionWebhook(
    c: CommerceContext,
    env: CommerceEnv,
    db: CommerceDb,
    evt: WebhookEvent,
  ): Promise<Response> {
    const { event_id, event_type, data } = evt
    const occurred_at = normalizeEventTimestamp(evt.occurred_at)
    const seen = await first(db.prepare('SELECT 1 AS ok FROM paddle_webhook_events WHERE event_id=?').bind(event_id))
    if (seen) return c.text('OK')

    const subscriptionId = data.id
    const customerId = nonEmpty(data.customer_id)
    const incomingPriceIds = extractWebhookPriceIds(data)
    const status = resolveSubscriptionStatus(event_type, data.status)
    const currentPeriodEnd = data.current_billing_period?.ends_at ?? data.billing_period?.ends_at ?? null
    const existingSub = await loadSubscription(
      db,
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM paddle_subscriptions WHERE subscription_id=?`,
      subscriptionId,
    )
    const prices = catalog.configuredPrices(env)

    let effectiveStatus = status
    if (prices.all.length > 0) {
      const hasValidIncomingPrice = incomingPriceIds.some((p) => prices.subscription.includes(p))
      const existingHasValidPrice =
        Boolean(existingSub) && prices.subscription.includes(nonEmpty(existingSub?.price_id) ?? '')
      if (incomingPriceIds.length > 0) {
        if (!hasValidIncomingPrice) {
          if (!existingSub) return ignoredPrice(c)
          // Already-bound subscription switched to an unrecognized price:
          // revoke entitlement monotonically rather than leaving pro=1 stuck active.
          if (ACTIVE_SUBSCRIPTION_STATUSES.has(effectiveStatus)) effectiveStatus = 'revoked'
        }
      } else if (!existingHasValidPrice) {
        return ignoredPrice(c)
      }
    }

    const accountId =
      existingSub?.account ??
      (await resolveAccountForWebhook(db, { customData: data.custom_data, subscriptionId, customerId }))
    if (!accountId) return c.text('Unrelated subscription')
    const acct = await first(db.prepare('SELECT id FROM accounts WHERE id=?').bind(accountId))
    if (!acct) return c.text('Unrelated subscription')

    // Monotonic event & equal-timestamp terminal guard.
    if (
      existingSub &&
      isStaleSubscriptionTransition(existingSub.status, existingSub.updated_at, effectiveStatus, occurred_at)
    ) {
      await claimUniqueWebhookEvent(
        db,
        'INSERT OR IGNORE INTO paddle_webhook_events(event_id,entity_id,event_type,occurred_at) VALUES(?,?,?,?)',
        [event_id, subscriptionId, event_type, occurred_at],
        'SELECT 1 AS ok FROM paddle_webhook_events WHERE event_id=?',
        event_id,
      )
      return c.json({ ok: true, ignored: true, reason: 'stale_event' })
    }

    // Atomic event claim BEFORE mutating subscription state or firing hooks
    const claimedSubEvent = await claimUniqueWebhookEvent(
      db,
      'INSERT OR IGNORE INTO paddle_webhook_events(event_id,entity_id,event_type,occurred_at) VALUES(?,?,?,?)',
      [event_id, subscriptionId, event_type, occurred_at],
      'SELECT 1 AS ok FROM paddle_webhook_events WHERE event_id=?',
      event_id,
    )
    if (!claimedSubEvent) return c.text('OK')

    const matchedPriceId =
      incomingPriceIds.find((p) => prices.subscription.includes(p)) ?? incomingPriceIds[0] ?? null
    const plan = inferWebhookPlan(env, matchedPriceId, data.custom_data, true)
    const statements = [
      db
        .prepare(
          `INSERT INTO paddle_subscriptions(subscription_id,account,customer_id,price_id,plan,status,current_period_end,updated_at)
             VALUES(?,?,?,?,?,?,?,?)
             ON CONFLICT(subscription_id) DO UPDATE SET
               customer_id = COALESCE(excluded.customer_id, paddle_subscriptions.customer_id),
               price_id = COALESCE(excluded.price_id, paddle_subscriptions.price_id),
               plan = excluded.plan,
               status = excluded.status,
               current_period_end = COALESCE(excluded.current_period_end, paddle_subscriptions.current_period_end),
               updated_at = excluded.updated_at
             WHERE excluded.updated_at > paddle_subscriptions.updated_at
                OR (
                  excluded.updated_at = paddle_subscriptions.updated_at
                  AND NOT (
                    paddle_subscriptions.status IN ('canceled', 'revoked')
                    AND excluded.status NOT IN ('canceled', 'revoked')
                  )
                  AND NOT (
                    paddle_subscriptions.status = 'canceled'
                    AND excluded.status != 'canceled'
                  )
                  AND NOT (
                    paddle_subscriptions.status NOT IN ('active', 'trialing')
                    AND excluded.status IN ('active', 'trialing')
                  )
                )`,
        )
        .bind(subscriptionId, accountId, customerId, matchedPriceId, plan, effectiveStatus, currentPeriodEnd, occurred_at),
    ]
    if (customerId) statements.push(upsertCustomer(db, customerId, accountId, occurred_at))
    await db.batch(statements)
    await recomputeAccountPro(db, env, accountId)
    await runHook('onSubscriptionChanged', hooks.onSubscriptionChanged, {
      env,
      db,
      accountId,
      subscriptionId,
      planId: plan,
      plan: catalog.byId.get(plan) ?? null,
      status: effectiveStatus,
      previousStatus: existingSub?.status ?? null,
      currentPeriodEnd,
      eventType: event_type,
      eventId: event_id,
      occurredAt: occurred_at,
    })
    return c.text('OK')
  }

  function upsertCustomer(db: CommerceDb, customerId: string, accountId: string, occurredAt: string) {
    return db
      .prepare(
        `INSERT INTO paddle_customers(customer_id,account,updated_at)
             VALUES(?,?,?)
             ON CONFLICT(customer_id) DO UPDATE SET account=excluded.account, updated_at=excluded.updated_at`,
      )
      .bind(customerId, accountId, occurredAt)
  }

  // 2. Transaction & adjustment webhooks (completed / paid / refunded / refund / chargeback)
  async function handleTransactionWebhook(
    c: CommerceContext,
    env: CommerceEnv,
    db: CommerceDb,
    evt: WebhookEvent,
  ): Promise<Response> {
    const { event_id, event_type, data } = evt
    const occurred_at = normalizeEventTimestamp(evt.occurred_at)
    const paid =
      (event_type === 'transaction.completed' && (!data.status || data.status === 'completed')) ||
      (event_type === 'transaction.paid' &&
        (!data.status || data.status === 'paid' || data.status === 'completed'))
    const revoked =
      (['adjustment.created', 'adjustment.updated'].includes(event_type) &&
        data.status === 'approved' &&
        ['refund', 'chargeback'].includes(data.action ?? '')) ||
      event_type === 'transaction.refunded'
    if (!paid && !revoked) return c.text('Ignored')

    const id = paid
      ? data.id
      : (data.transaction_id ?? (event_type === 'transaction.refunded' ? data.id : undefined))
    if (!id) return c.text('Missing transaction', 400)

    if (paid) {
      const explicitPaddleTotal =
        parseSignedMinorAmount(data.details?.totals?.total) ??
        parseSignedMinorAmount(data.totals?.total) ??
        parseSignedMinorAmount(data.payout_totals?.total)
      if (explicitPaddleTotal !== null && explicitPaddleTotal <= 0) {
        return c.text('Ignored non-positive payment')
      }
    }

    const seenTxnEvent = await first(db.prepare('SELECT 1 AS ok FROM paddle_events WHERE event_id=?').bind(event_id))
    if (seenTxnEvent) return c.text('OK')

    const subscriptionId = nonEmpty(data.subscription_id)
    const customerId = nonEmpty(data.customer_id)
    const incomingPriceIds = extractWebhookPriceIds(data)
    const prices = catalog.configuredPrices(env)
    const subSql = `SELECT ${SUBSCRIPTION_COLUMNS} FROM paddle_subscriptions WHERE subscription_id=?`

    let order = await first<{ account: string; price_id: string; status: string }>(
      db.prepare('SELECT account,price_id,status FROM paddle_orders WHERE transaction_id=?').bind(id),
    )
    let existingSub = subscriptionId ? await loadSubscription(db, subSql, subscriptionId) : null

    if (order) {
      if (paid && !incomingPriceIds.includes(order.price_id)) return c.text('Unexpected price', 400)
    } else {
      if (!paid) return c.text('Unrelated transaction')
      const resolvedAccount = await resolveAccountForWebhook(db, {
        customData: data.custom_data,
        subscriptionId,
        customerId,
      })
      if (!resolvedAccount) return c.text('Unrelated transaction')
      const acct = await first(db.prepare('SELECT id FROM accounts WHERE id=?').bind(resolvedAccount))
      if (!acct) return c.text('Unrelated transaction')

      const existingSubPriceId = nonEmpty(existingSub?.price_id)
      let matchedPriceId: string | null = null
      if (prices.all.length > 0) {
        if (subscriptionId) {
          if (incomingPriceIds.length > 0) {
            matchedPriceId = incomingPriceIds.find((p) => prices.subscription.includes(p)) ?? null
            if (!matchedPriceId) return ignoredPrice(c)
          } else if (existingSubPriceId && prices.subscription.includes(existingSubPriceId)) {
            matchedPriceId = existingSubPriceId
          } else {
            return ignoredPrice(c)
          }
        } else {
          matchedPriceId = incomingPriceIds.find((p) => prices.all.includes(p)) ?? null
          if (!matchedPriceId) return ignoredPrice(c)
        }
      }
      const resolvedPriceId =
        matchedPriceId ??
        incomingPriceIds[0] ??
        existingSubPriceId ??
        prices.subscription[0] ??
        'subscription_renewal'
      await db
        .prepare(
          "INSERT OR IGNORE INTO paddle_orders(transaction_id,account,price_id,status) VALUES(?,?,?,'pending')",
        )
        .bind(id, resolvedAccount, resolvedPriceId)
        .run()
      order = { account: resolvedAccount, price_id: resolvedPriceId, status: 'pending' }
    }

    let existingMeta: { meta_rowid: number; plan: string; subscription_id: string | null; updated_at: string } | null =
      null
    try {
      existingMeta = await first(
        db
          .prepare(
            'SELECT rowid AS meta_rowid, plan, subscription_id, updated_at FROM paddle_order_meta WHERE transaction_id=?',
          )
          .bind(id),
      )
    } catch {
      existingMeta = null
    }

    const effectiveSubscriptionId = subscriptionId ?? nonEmpty(existingMeta?.subscription_id)
    if (!existingSub && effectiveSubscriptionId) {
      existingSub = await loadSubscription(db, subSql, effectiveSubscriptionId)
    }

    const plan = inferWebhookPlan(
      env,
      order.price_id,
      data.custom_data,
      Boolean(effectiveSubscriptionId),
      existingMeta?.plan,
    )
    const planDef = catalog.byId.get(plan) ?? null
    const firstBillingCycle = (() => {
      for (const item of data.items ?? []) {
        const bc = item.price?.billing_cycle
        if (bc && typeof bc === 'object' && !Array.isArray(bc)) {
          return bc as { interval?: unknown; frequency?: unknown }
        }
      }
      return null
    })()
    const billingPeriod = data.billing_period ?? data.current_billing_period ?? null
    const paddleIntervalInfo = deriveBillingIntervalInfo({
      isSubscription: Boolean(effectiveSubscriptionId),
      planDef,
      planId: plan,
      billingCycle: firstBillingCycle,
      periodStartsAt: billingPeriod?.starts_at ?? null,
      periodEndsAt: billingPeriod?.ends_at ?? null,
    })

    let existingOrderAmountCents: number | null = null
    let existingOrderCurrency: string | null = null
    if (revoked) {
      if (hasCustomAccountStore) {
        try {
          const storeOrders = await loadBillingOrders(env, order.account)
          const matchedOrder = storeOrders.find((o) => o.id === id)
          if (matchedOrder) {
            if (Number.isFinite(matchedOrder.amount_cents)) {
              existingOrderAmountCents = matchedOrder.amount_cents
            }
            if (nonEmpty(matchedOrder.currency)) {
              existingOrderCurrency = nonEmpty(matchedOrder.currency)
            }
          }
        } catch {
          existingOrderAmountCents = null
        }
      } else {
        try {
          const orderRow = await first<{ amount_cents: number; currency?: string | null }>(
            db.prepare('SELECT amount_cents, currency FROM billing_orders WHERE id=?').bind(id),
          )
          if (orderRow) {
            if (Number.isFinite(orderRow.amount_cents)) existingOrderAmountCents = orderRow.amount_cents
            if (nonEmpty(orderRow.currency)) existingOrderCurrency = nonEmpty(orderRow.currency)
          }
        } catch {
          existingOrderAmountCents = null
        }
      }
    }

    const rawCurrency =
      nonEmpty(data.currency_code) ??
      (existingOrderCurrency && existingOrderCurrency.toUpperCase() !== 'UNKNOWN'
        ? existingOrderCurrency
        : null)
    const currency = (rawCurrency ?? 'UNKNOWN').toUpperCase()
    const payoutTotalsMatchesCurrency = isPayoutTotalsCurrencyCompatible(
      data.payout_totals?.currency_code,
      rawCurrency,
    )
    const feeMinor = parseMinorUnitsInt(
      data.details?.totals?.fee ??
        data.totals?.fee ??
        (payoutTotalsMatchesCurrency ? data.payout_totals?.fee : undefined),
    )
    const paymentEventBase = {
      env,
      db,
      provider: 'paddle' as const,
      accountId: order.account,
      planId: plan,
      plan: planDef,
      transactionId: id,
      subscriptionId: effectiveSubscriptionId,
      currency,
      eventId: event_id,
      occurredAt: occurred_at,
    }

    // Partial refund: record idempotently and forward the refund fact WITHOUT revoking order or entitlement.
    if (revoked) {
      if (isPartialRefundWebhook(data, existingOrderAmountCents, rawCurrency)) {
        // Atomic INSERT OR IGNORE INTO paddle_events + changes === 1 check BEFORE forwardPaymentFact / hooks!
        const claimedPartial = await claimUniqueWebhookEvent(
          db,
          'INSERT OR IGNORE INTO paddle_events VALUES(?,?,?,?)',
          [event_id, id, event_type, occurred_at],
          'SELECT 1 AS ok FROM paddle_events WHERE event_id=?',
          event_id,
        )
        if (!claimedPartial) return c.text('OK')
        const refundCents = extractRefundAmountCents(data, rawCurrency) ?? 0
        await transitionBillingOrderStatus(
          env,
          { id, status: 'partially_refunded', fromStatus: 'paid' },
          {
            id,
            accountId: order.account,
            plan,
            provider: 'paddle',
            amountCents: existingOrderAmountCents ?? planDef?.amountCents ?? 0,
            currency,
            status: 'partially_refunded',
            createdAt: Date.now(),
          },
        )
        forwardPaymentFact(
          c,
          env,
          buildDashboardPaymentFact({
            provider: 'paddle',
            event_id,
            order_id: id,
            ...(effectiveSubscriptionId ? { subscription_id: effectiveSubscriptionId } : {}),
            actor_key: `user:${order.account}`,
            fact_type: 'refund',
            plan_mode: paddleIntervalInfo.plan_mode,
            billing_interval: paddleIntervalInfo.billing_interval,
            billing_interval_months: paddleIntervalInfo.billing_interval_months,
            refund_minor: refundCents,
            ...(feeMinor !== null ? { fee_minor: feeMinor } : {}),
            currency: rawCurrency,
            status: 'refunded',
            occurred_at,
          }),
          'paddle',
        )
        const hookErr = await runWebhookRefundHook(
          c,
          {
            ...paymentEventBase,
            amountCents: Math.round(refundCents),
            partial: true,
            chargeback: false,
          },
          async () => {
            await db.prepare('DELETE FROM paddle_events WHERE event_id=?').bind(event_id).run()
          },
        )
        if (hookErr) return hookErr
        return c.json({ ok: true, partial_refund: true })
      }
    }

    const orderAlreadyRevoked = order.status === 'revoked'

    // Atomic INSERT OR IGNORE INTO paddle_events + changes === 1 check BEFORE mutating orders, forwarding payment facts, or firing hooks!
    const claimedTxnEvent = await claimUniqueWebhookEvent(
      db,
      'INSERT OR IGNORE INTO paddle_events VALUES(?,?,?,?)',
      [event_id, id, event_type, occurred_at],
      'SELECT 1 AS ok FROM paddle_events WHERE event_id=?',
      event_id,
    )
    if (!claimedTxnEvent) return c.text('OK')

    // A refund tombstone wins over late payments. Derive access from all orders + subscriptions atomically.
    const statements = [
      db
        .prepare(
          "UPDATE paddle_orders SET status=? WHERE transaction_id=? AND status!='revoked' AND EXISTS(SELECT 1 FROM paddle_events WHERE event_id=? AND transaction_id=? AND event_type=?)",
        )
        .bind(paid ? 'paid' : 'revoked', id, event_id, id, event_type),
      db
        .prepare(
          paid && !orderAlreadyRevoked
            ? `INSERT INTO paddle_order_meta(transaction_id,account,plan,subscription_id,customer_id,updated_at)
               VALUES(?,?,?,?,?,?)
               ON CONFLICT(transaction_id) DO UPDATE SET
                 plan = excluded.plan,
                 subscription_id = COALESCE(excluded.subscription_id, paddle_order_meta.subscription_id),
                 customer_id = COALESCE(excluded.customer_id, paddle_order_meta.customer_id),
                 updated_at = excluded.updated_at`
            : `INSERT INTO paddle_order_meta(transaction_id,account,plan,subscription_id,customer_id,updated_at)
               VALUES(?,?,?,?,?,?)
               ON CONFLICT(transaction_id) DO UPDATE SET
                 plan = excluded.plan,
                 subscription_id = COALESCE(excluded.subscription_id, paddle_order_meta.subscription_id),
                 customer_id = COALESCE(excluded.customer_id, paddle_order_meta.customer_id)`,
        )
        .bind(id, order.account, plan, effectiveSubscriptionId, customerId, occurred_at),
    ]
    if (customerId) statements.push(upsertCustomer(db, customerId, order.account, occurred_at))

    if (paid && effectiveSubscriptionId && !orderAlreadyRevoked) {
      const canActivateSub = (() => {
        if (!existingSub) return true
        if (existingSub.status === 'canceled') return false
        const cmp = compareEventTimestamps(occurred_at, existingSub.updated_at)
        if (cmp < 0) return false
        if (cmp === 0 && !ACTIVE_SUBSCRIPTION_STATUSES.has(existingSub.status)) return false
        return true
      })()
      if (canActivateSub) {
        statements.push(
          db
            .prepare(
              `INSERT INTO paddle_subscriptions(subscription_id,account,customer_id,price_id,plan,status,current_period_end,updated_at)
               VALUES(?,?,?,?,?,'active',?,?)
               ON CONFLICT(subscription_id) DO UPDATE SET
                 customer_id = COALESCE(excluded.customer_id, paddle_subscriptions.customer_id),
                 price_id = COALESCE(excluded.price_id, paddle_subscriptions.price_id),
                 status = CASE WHEN paddle_subscriptions.status IN ('canceled', 'revoked') THEN paddle_subscriptions.status ELSE 'active' END,
                 current_period_end = COALESCE(excluded.current_period_end, paddle_subscriptions.current_period_end),
                 updated_at = excluded.updated_at
               WHERE paddle_subscriptions.status NOT IN ('canceled', 'revoked')
                 AND (
                   excluded.updated_at > paddle_subscriptions.updated_at
                   OR (
                     excluded.updated_at = paddle_subscriptions.updated_at
                     AND paddle_subscriptions.status IN ('active', 'trialing')
                   )
                 )`,
            )
            .bind(
              effectiveSubscriptionId,
              order.account,
              customerId,
              order.price_id,
              plan,
              data.billing_period?.ends_at ?? data.current_billing_period?.ends_at ?? null,
              occurred_at,
            ),
        )
      }
    }

    if (revoked && effectiveSubscriptionId) {
      const hasNewerPaidCycle = await hasNewerPaidSubscriptionOrder(
        db,
        effectiveSubscriptionId,
        id,
        existingMeta?.updated_at ?? null,
        existingMeta?.meta_rowid ?? null,
      )
      if (!hasNewerPaidCycle) {
        statements.push(
          db
            .prepare(
              `INSERT INTO paddle_subscriptions(subscription_id,account,customer_id,price_id,plan,status,current_period_end,updated_at)
               VALUES(?,?,?,?,?,'revoked',NULL,?)
               ON CONFLICT(subscription_id) DO UPDATE SET
                 status = CASE WHEN paddle_subscriptions.status = 'canceled' THEN paddle_subscriptions.status ELSE 'revoked' END,
                 updated_at = CASE WHEN excluded.updated_at > paddle_subscriptions.updated_at THEN excluded.updated_at ELSE paddle_subscriptions.updated_at END`,
            )
            .bind(
              effectiveSubscriptionId,
              order.account,
              customerId ?? existingSub?.customer_id ?? null,
              order.price_id,
              plan,
              maxEventTimestamp(existingSub?.updated_at, occurred_at),
            ),
        )
      }
    }

    if (config.analytics) {
      statements.push(
        db
          .prepare(
            "INSERT OR IGNORE INTO first_party_events(event_id,event_name,visitor_id,path,is_internal,traffic,props_json,occurred_at) SELECT ?,?,visitor_id,'/api/billing/webhook',COALESCE(is_internal,0),COALESCE(NULLIF(traffic,''),'human'),'{}',? FROM first_party_events WHERE event_id=? AND EXISTS(SELECT 1 FROM paddle_orders WHERE transaction_id=? AND status=?)",
          )
          .bind(
            (paid ? 'paid-' : 'revoked-') + id,
            paid ? 'payment_confirmed' : 'payment_revoked',
            occurred_at,
            'checkout-' + id,
            id,
            paid ? 'paid' : 'revoked',
          ),
      )
    }

    await db.batch(statements)
    await recomputeAccountPro(db, env, order.account)

    const currentOrder = await first<{ status: string }>(
      db.prepare('SELECT status FROM paddle_orders WHERE transaction_id=?').bind(id),
    )
    const expectedStatus = paid ? 'paid' : 'revoked'
    if (currentOrder?.status === expectedStatus && order.status !== expectedStatus) {
      const amountMinor =
        parseMinorUnitsInt(
          data.details?.totals?.total ??
            data.totals?.total ??
            (payoutTotalsMatchesCurrency ? data.payout_totals?.total : undefined),
        ) ??
        (!paid ? extractRefundAmountCents(data, rawCurrency) : null) ??
        0
      const isChargeback = !paid && data.action === 'chargeback'
      const billingStatus = paid ? 'paid' : isChargeback ? 'disputed' : 'refunded'
      const amountCents = amountMinor
      const store = storeOf(env)
      if (!paid && hasCustomAccountStore && store && !store.upsertBillingOrder && store.updateBillingOrderStatus) {
        await store.updateBillingOrderStatus({ id, status: billingStatus })
      } else {
        await persistBillingOrder(env, {
          id,
          accountId: order.account,
          plan,
          provider: 'paddle',
          amountCents,
          currency,
          status: billingStatus,
          createdAt: Date.now(),
        })
      }
      forwardPaymentFact(
        c,
        env,
        buildDashboardPaymentFact({
          provider: 'paddle',
          event_id,
          order_id: id,
          ...(effectiveSubscriptionId ? { subscription_id: effectiveSubscriptionId } : {}),
          actor_key: `user:${order.account}`,
          fact_type: paid
            ? effectiveSubscriptionId
              ? 'subscription_charge'
              : 'one_time_charge'
            : isChargeback
              ? 'chargeback'
              : 'refund',
          plan_mode: paddleIntervalInfo.plan_mode,
          billing_interval: paddleIntervalInfo.billing_interval,
          billing_interval_months: paddleIntervalInfo.billing_interval_months,
          ...(paid ? { gross_minor: amountMinor } : { refund_minor: amountMinor }),
          ...(feeMinor !== null ? { fee_minor: feeMinor } : {}),
          currency: rawCurrency,
          status: billingStatus,
          occurred_at,
        }),
        'paddle',
      )
      if (paid) {
        const affiliateRef = extractCustomDataString(data.custom_data, ['affiliate_ref', 'via', 'ref'])
        const hookErr = await runWebhookPaymentHook(
          c,
          {
            ...paymentEventBase,
            amountCents,
            ...(affiliateRef ? { affiliateRef } : {}),
          },
          async () => {
            await db.prepare('DELETE FROM paddle_events WHERE event_id=?').bind(event_id).run()
            await db
              .prepare('UPDATE paddle_orders SET status=? WHERE transaction_id=?')
              .bind(order.status, id)
              .run()
            await recomputeAccountPro(db, env, order.account)
          },
        )
        if (hookErr) return hookErr
      } else {
        const hookErr = await runWebhookRefundHook(
          c,
          {
            ...paymentEventBase,
            amountCents,
            partial: false,
            chargeback: isChargeback,
          },
          async () => {
            await db.prepare('DELETE FROM paddle_events WHERE event_id=?').bind(event_id).run()
            await db
              .prepare('UPDATE paddle_orders SET status=? WHERE transaction_id=?')
              .bind(order.status, id)
              .run()
            await recomputeAccountPro(db, env, order.account)
          },
        )
        if (hookErr) return hookErr
      }
    }
    return c.text('OK')
  }

  function register(app: CommerceApp): void {
    app.get('/api/auth/status', handleAuthStatus)
    app.post('/api/auth/logout', handleAuthLogout)
    app.get('/api/billing/config', handleBillingConfig)
    app.get('/api/account/me', handleAccountMe)
    app.patch('/api/account/profile', handleProfilePatch)
    app.get('/api/auth/google', handleGoogleStart)
    app.get(OAUTH_CALLBACK_PATH, handleGoogleCallback)
    app.post('/api/auth/email/start', handleEmailStart)
    app.get(EMAIL_VERIFY_PATH, handleEmailVerifyGet)
    app.post(EMAIL_VERIFY_PATH, handleEmailVerifyPost)
    app.post('/api/auth/qa-session', handleQaSession)
    app.use('/api/billing/*', async (c: CommerceContext, next: () => Promise<void>) => {
      await next()
      c.header('Content-Security-Policy', checkoutCsp)
    })
    app.post('/api/billing/sandbox-activate', handleSandboxActivate)
    app.post('/api/billing/sandbox-refund', handleSandboxRefund)
    app.use('/api/billing/checkout', async (c: CommerceContext, next: () => Promise<void>) => {
      const method = (c.req.method ?? 'POST').toUpperCase()
      if (method === 'OPTIONS') {
        await next()
        const existingRes = (c as { res?: Response }).res
        if (existingRes && existingRes.status !== 404) {
          return
        }
        c.header('Allow', 'POST, OPTIONS')
        return new Response(null, { status: 204 })
      }
      if (method !== 'POST') {
        c.header('Allow', 'POST')
        return c.json({ error: 'method_not_allowed', allowed: ['POST'] }, 405)
      }
      await next()
    })
    app.post('/api/billing/checkout', handleCheckout)
    app.post('/api/billing/portal', handlePortal)
    app.get('/api/billing/pay', handlePay)
    app.post('/api/billing/webhook', handleWebhook)
  }

  return {
    plans: catalog.plans,
    register,
    handleAuthStatus,
    handleAuthLogout,
    handleBillingConfig,
    getSession,
    getAvailablePlans,
    normalizePlan: catalog.normalize,
    resolvePlanPriceId,
  }
}

/** Mount all commerce routes on `app` and return the commerce instance (handlers + plan helpers). */
export function registerCommerce(app: CommerceApp, config: CommerceConfig): Commerce {
  const commerce = createCommerce(config)
  commerce.register(app)
  return commerce
}

// ---------------------------------------------------------------------------
// One-Time Digital Pack Primitive (Paddle verify -> idempotent order -> signed download + IP daily limit)
// ---------------------------------------------------------------------------

export interface DigitalPackOrder {
  orderId: string
  packId: string
  customerEmail: string | null
  amountCents: number
  currency: string
  status: 'paid' | 'revoked'
  createdAt: string
  updatedAt: string
  metadata?: Record<string, unknown>
}

export interface DigitalPackOrderStore {
  getOrder(orderId: string): MaybePromise<DigitalPackOrder | null>
  /** Idempotent insert: returns `{ order, created: true }` on first insert, or `{ order, created: false }` if already exists. */
  createOrderIdempotent(
    order: DigitalPackOrder,
  ): MaybePromise<{ order: DigitalPackOrder; created: boolean }>
  revokeOrder(orderId: string, updatedAt: string): MaybePromise<boolean>
}

export interface DigitalPackDailyRateLimiter {
  /** Atomically increments daily count for `key` and returns `{ allowed, count, limit }`. */
  checkAndIncrement(
    key: string,
    limit: number,
  ): MaybePromise<{ allowed: boolean; count: number; limit: number }>
}

export const DIGITAL_PACK_ORDERS_SQL_SCHEMA = `CREATE TABLE IF NOT EXISTS digital_pack_orders (
  order_id TEXT PRIMARY KEY,
  pack_id TEXT NOT NULL,
  customer_email TEXT,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'paid',
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`

export class InMemoryDigitalPackOrderStore implements DigitalPackOrderStore {
  private readonly orders = new Map<string, DigitalPackOrder>()

  getOrder(orderId: string): DigitalPackOrder | null {
    const existing = this.orders.get(orderId)
    return existing ? { ...existing } : null
  }

  createOrderIdempotent(order: DigitalPackOrder): { order: DigitalPackOrder; created: boolean } {
    const existing = this.orders.get(order.orderId)
    if (existing) {
      return { order: { ...existing }, created: false }
    }
    const stored: DigitalPackOrder = { ...order }
    this.orders.set(order.orderId, stored)
    return { order: { ...stored }, created: true }
  }

  revokeOrder(orderId: string, updatedAt: string): boolean {
    const existing = this.orders.get(orderId)
    if (!existing) return false
    existing.status = 'revoked'
    existing.updatedAt = updatedAt
    return true
  }
}

export function createD1DigitalPackOrderStore(db: CommerceDb): DigitalPackOrderStore {
  return {
    async getOrder(orderId: string): Promise<DigitalPackOrder | null> {
      const row = (await db
        .prepare(
          'SELECT order_id, pack_id, customer_email, amount_cents, currency, status, metadata_json, created_at, updated_at FROM digital_pack_orders WHERE order_id=?',
        )
        .bind(orderId)
        .first()) as Record<string, unknown> | null
      if (!row) return null
      let metadata: Record<string, unknown> | undefined
      if (typeof row.metadata_json === 'string' && row.metadata_json.trim()) {
        try {
          metadata = JSON.parse(row.metadata_json) as Record<string, unknown>
        } catch {
          metadata = undefined
        }
      }
      return {
        orderId: String(row.order_id),
        packId: String(row.pack_id),
        customerEmail: typeof row.customer_email === 'string' ? row.customer_email : null,
        amountCents: Number(row.amount_cents ?? 0),
        currency: String(row.currency ?? 'USD'),
        status: row.status === 'revoked' ? 'revoked' : 'paid',
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
        ...(metadata ? { metadata } : {}),
      }
    },

    async createOrderIdempotent(
      order: DigitalPackOrder,
    ): Promise<{ order: DigitalPackOrder; created: boolean }> {
      const res = (await db
        .prepare(
          'INSERT OR IGNORE INTO digital_pack_orders(order_id, pack_id, customer_email, amount_cents, currency, status, metadata_json, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
        )
        .bind(
          order.orderId,
          order.packId,
          order.customerEmail,
          order.amountCents,
          order.currency,
          order.status,
          order.metadata ? JSON.stringify(order.metadata) : null,
          order.createdAt,
          order.updatedAt,
        )
        .run()) as { meta?: { changes?: number }; changes?: number } | undefined
      const changes = res?.meta?.changes ?? res?.changes
      const existing = await this.getOrder(order.orderId)
      return {
        order: existing ?? order,
        created: changes === undefined ? true : changes > 0,
      }
    },

    async revokeOrder(orderId: string, updatedAt: string): Promise<boolean> {
      const res = (await db
        .prepare("UPDATE digital_pack_orders SET status='revoked', updated_at=? WHERE order_id=?")
        .bind(updatedAt, orderId)
        .run()) as { meta?: { changes?: number }; changes?: number } | undefined
      const changes = res?.meta?.changes ?? res?.changes
      return changes === undefined ? true : changes > 0
    },
  }
}

export class InMemoryDigitalPackRateLimiter implements DigitalPackDailyRateLimiter {
  private readonly counts = new Map<string, number>()

  checkAndIncrement(
    key: string,
    limit: number,
  ): { allowed: boolean; count: number; limit: number } {
    const next = (this.counts.get(key) ?? 0) + 1
    this.counts.set(key, next)
    return {
      allowed: next <= limit,
      count: next,
      limit,
    }
  }
}

export interface DigitalPackDownloadTokenPayload {
  orderId: string
  packId: string
  iat: number
  exp: number
}

export interface DigitalPackHandlersOptions {
  /** Paddle webhook secret for verifying `Paddle-Signature`. */
  paddleWebhookSecret: string
  /** HMAC secret used to sign & verify download tokens. */
  downloadSecret: string
  /** Optional map of Paddle `price_id` -> canonical `packId`. */
  priceToPackMap?: Readonly<Record<string, string>>
  /** Default `packId` when `priceToPackMap` / `custom_data.pack_id` does not specify one. */
  defaultPackId?: string
  /** Download token validity in seconds (default: 7 days). */
  downloadTokenTtlSeconds?: number
  /** Max downloads per client IP per UTC day per order (default: 10). */
  dailyIpLimit?: number
  /** Optional base URL used to construct `download_url` in webhook responses. */
  downloadBaseUrl?: string
  /** Optional client IP extraction options passed to `extractClientIp`. */
  ipOptions?: ExtractClientIpOptions
  /** Replay tolerance in seconds for Paddle webhook signatures (default: 300). */
  webhookToleranceSeconds?: number
  /** Pluggable order store (defaults to `InMemoryDigitalPackOrderStore`). */
  orderStore?: DigitalPackOrderStore
  /** Pluggable IP daily rate limiter (defaults to `InMemoryDigitalPackRateLimiter`). */
  rateLimiter?: DigitalPackDailyRateLimiter
  /** Clock override for deterministic testing. */
  nowMs?: () => number
  /** Callback delivering the actual digital asset response on verified download. */
  resolveAsset: (ctx: {
    order: DigitalPackOrder
    packId: string
    tokenPayload: DigitalPackDownloadTokenPayload
    clientIp: string
    request: Request
  }) => MaybePromise<Response>
  /** Optional hook invoked once when a new paid order is fulfilled. */
  onOrderFulfilled?: (ctx: {
    order: DigitalPackOrder
    downloadToken: string
    downloadUrl: string | null
  }) => MaybePromise<void>
}

export interface DigitalPackHandlers {
  signDownloadToken(input: { orderId: string; packId: string; ttlSeconds?: number }): Promise<string>
  verifyDownloadToken(
    token: string,
    nowSec?: number,
  ): Promise<{ ok: true; payload: DigitalPackDownloadTokenPayload } | { ok: false; reason: string }>
  handleWebhook(request: Request): Promise<Response>
  handleDownload(request: Request): Promise<Response>
}

/**
 * Framework-agnostic one-time digital pack commerce primitive (shared by static & Edge sites):
 * Paddle webhook signature verification -> non-positive amount guard -> idempotent order write ->
 * HMAC-signed download token issuance + daily per-IP re-download rate limiting + refund revocation.
 */
export function createDigitalPackHandlers(options: DigitalPackHandlersOptions): DigitalPackHandlers {
  const orderStore = options.orderStore ?? new InMemoryDigitalPackOrderStore()
  const rateLimiter = options.rateLimiter ?? new InMemoryDigitalPackRateLimiter()
  const nowMs = options.nowMs ?? (() => Date.now())
  const tokenTtlSeconds = Math.max(60, Math.floor(options.downloadTokenTtlSeconds ?? 7 * 24 * 3600))
  const dailyIpLimit = Math.max(1, Math.floor(options.dailyIpLimit ?? 10))
  const defaultPackId = options.defaultPackId?.trim() || 'digital_pack'

  const jsonResponse = (body: unknown, status = 200, extraHeaders?: Record<string, string>) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        ...extraHeaders,
      },
    })

  async function signDownloadToken(input: {
    orderId: string
    packId: string
    ttlSeconds?: number
  }): Promise<string> {
    const iat = Math.floor(nowMs() / 1000)
    const ttl = Math.max(60, Math.floor(input.ttlSeconds ?? tokenTtlSeconds))
    const payload: DigitalPackDownloadTokenPayload = {
      orderId: input.orderId,
      packId: input.packId,
      iat,
      exp: iat + ttl,
    }
    const encodedPayload = base64UrlEncodeString(JSON.stringify(payload))
    const sig = await hmacSha256Base64Url(options.downloadSecret, encodedPayload)
    return `${encodedPayload}.${sig}`
  }

  async function verifyDownloadToken(
    token: string,
    nowSec = Math.floor(nowMs() / 1000),
  ): Promise<{ ok: true; payload: DigitalPackDownloadTokenPayload } | { ok: false; reason: string }> {
    const trimmed = typeof token === 'string' ? token.trim() : ''
    const dotIdx = trimmed.indexOf('.')
    if (dotIdx <= 0 || dotIdx !== trimmed.lastIndexOf('.')) {
      return { ok: false, reason: 'malformed_token' }
    }
    const encodedPayload = trimmed.slice(0, dotIdx)
    const providedSig = trimmed.slice(dotIdx + 1)
    if (!encodedPayload || !providedSig) {
      return { ok: false, reason: 'malformed_token' }
    }
    const expectedSig = await hmacSha256Base64Url(options.downloadSecret, encodedPayload)
    if (!timingSafeEqualString(providedSig, expectedSig)) {
      return { ok: false, reason: 'invalid_signature' }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(base64UrlDecodeToString(encodedPayload))
    } catch {
      return { ok: false, reason: 'malformed_payload' }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'malformed_payload' }
    }
    const rec = parsed as Record<string, unknown>
    const orderId = nonEmpty(rec.orderId)
    const packId = nonEmpty(rec.packId)
    const iat = typeof rec.iat === 'number' && Number.isFinite(rec.iat) ? rec.iat : null
    const exp = typeof rec.exp === 'number' && Number.isFinite(rec.exp) ? rec.exp : null
    if (!orderId || !packId || iat === null || exp === null) {
      return { ok: false, reason: 'missing_claims' }
    }
    if (nowSec > exp) {
      return { ok: false, reason: 'token_expired' }
    }
    return {
      ok: true,
      payload: { orderId, packId, iat, exp },
    }
  }

  async function handleWebhook(request: Request): Promise<Response> {
    if (request.method.toUpperCase() !== 'POST') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { allow: 'POST' })
    }
    const rawBody = await request.text()
    const sigCheck = await verifyPaddleWebhookSignature(
      rawBody,
      request.headers.get('paddle-signature'),
      options.paddleWebhookSecret,
      {
        toleranceSeconds: options.webhookToleranceSeconds ?? 300,
        nowSeconds: Math.floor(nowMs() / 1000),
      },
    )
    if (!sigCheck.ok) {
      return jsonResponse(
        { error: 'invalid_signature', reason: sigCheck.reason ?? 'signature_mismatch' },
        401,
      )
    }

    let root: Record<string, unknown>
    try {
      const parsed = JSON.parse(rawBody) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return jsonResponse({ error: 'invalid_payload' }, 400)
      }
      root = parsed as Record<string, unknown>
    } catch {
      return jsonResponse({ error: 'invalid_json' }, 400)
    }

    const eventType = nonEmpty(root.event_type) ?? ''
    const data =
      root.data && typeof root.data === 'object' && !Array.isArray(root.data)
        ? (root.data as Record<string, unknown>)
        : {}
    const nowIso = new Date(nowMs()).toISOString()

    // Handle refund / chargeback revocation
    const isRevokeEvent =
      ((eventType === 'adjustment.created' || eventType === 'adjustment.updated') &&
        data.status === 'approved' &&
        ['refund', 'chargeback'].includes(String(data.action ?? '').toLowerCase())) ||
      eventType === 'transaction.refunded'
    if (isRevokeEvent) {
      const targetOrderId =
        nonEmpty(data.transaction_id) ??
        (eventType === 'transaction.refunded' ? nonEmpty(data.id) : null)
      if (!targetOrderId) {
        return jsonResponse({ error: 'missing_transaction_id' }, 400)
      }
      const revoked = await orderStore.revokeOrder(targetOrderId, nowIso)
      return jsonResponse({ ok: true, revoked, order_id: targetOrderId })
    }

    const isPaidEvent =
      (eventType === 'transaction.completed' && (!data.status || data.status === 'completed')) ||
      (eventType === 'transaction.paid' &&
        (!data.status || data.status === 'paid' || data.status === 'completed'))
    if (!isPaidEvent) {
      return jsonResponse({ ok: true, ignored: true, event_type: eventType })
    }

    const orderId = nonEmpty(data.id)
    if (!orderId) {
      return jsonResponse({ error: 'missing_transaction_id' }, 400)
    }

    const details =
      data.details && typeof data.details === 'object'
        ? (data.details as Record<string, unknown>)
        : null
    const detailsTotals =
      details?.totals && typeof details.totals === 'object'
        ? (details.totals as Record<string, unknown>)
        : null
    const dataTotals =
      data.totals && typeof data.totals === 'object'
        ? (data.totals as Record<string, unknown>)
        : null
    const amountCents =
      parseSignedMinorAmount(detailsTotals?.total) ?? parseSignedMinorAmount(dataTotals?.total)
    if (amountCents === null || amountCents <= 0) {
      return jsonResponse(
        {
          ok: true,
          ignored: true,
          reason: 'non_positive_payment_amount',
          amount_cents: amountCents,
        },
        200,
      )
    }

    const customData =
      data.custom_data && typeof data.custom_data === 'object' && !Array.isArray(data.custom_data)
        ? (data.custom_data as Record<string, unknown>)
        : {}
    const items = Array.isArray(data.items) ? data.items : []
    let matchedPackFromPrice: string | null = null
    if (options.priceToPackMap) {
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const priceObj =
          rec.price && typeof rec.price === 'object' ? (rec.price as Record<string, unknown>) : null
        const priceId = nonEmpty(priceObj?.id) ?? nonEmpty(rec.price_id)
        if (priceId && options.priceToPackMap[priceId]) {
          matchedPackFromPrice = options.priceToPackMap[priceId]!
          break
        }
      }
    }
    const packId =
      matchedPackFromPrice ?? nonEmpty(customData.pack_id) ?? defaultPackId
    const customerEmail =
      nonEmpty(customData.email) ??
      nonEmpty(
        data.customer && typeof data.customer === 'object'
          ? (data.customer as Record<string, unknown>).email
          : null,
      )
    const currency = (nonEmpty(data.currency_code) ?? 'USD').toUpperCase()

    const { order, created } = await orderStore.createOrderIdempotent({
      orderId,
      packId,
      customerEmail,
      amountCents,
      currency,
      status: 'paid',
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(Object.keys(customData).length > 0 ? { metadata: customData } : {}),
    })

    const downloadToken = await signDownloadToken({ orderId: order.orderId, packId: order.packId })
    const downloadUrl = options.downloadBaseUrl
      ? `${options.downloadBaseUrl.replace(/\/+$/, '')}?token=${encodeURIComponent(downloadToken)}`
      : null

    if (created && options.onOrderFulfilled) {
      await options.onOrderFulfilled({ order, downloadToken, downloadUrl })
    }

    return jsonResponse({
      ok: true,
      order_id: order.orderId,
      pack_id: order.packId,
      already_fulfilled: !created,
      download_token: downloadToken,
      ...(downloadUrl ? { download_url: downloadUrl } : {}),
    })
  }

  async function handleDownload(request: Request): Promise<Response> {
    if (request.method.toUpperCase() !== 'GET') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { allow: 'GET' })
    }
    let token: string | null = null
    try {
      const url = new URL(request.url, 'https://example.invalid')
      token = nonEmpty(url.searchParams.get('token'))
    } catch {
      token = null
    }
    if (!token) {
      const authHeader = request.headers.get('authorization')?.trim() ?? ''
      if (authHeader.toLowerCase().startsWith('bearer ')) {
        token = nonEmpty(authHeader.slice(7))
      }
    }
    if (!token) {
      return jsonResponse({ error: 'missing_download_token' }, 401)
    }

    const verified = await verifyDownloadToken(token)
    if (!verified.ok) {
      return jsonResponse({ error: 'invalid_download_token', reason: verified.reason }, 401)
    }

    const order = await orderStore.getOrder(verified.payload.orderId)
    if (!order) {
      return jsonResponse({ error: 'order_not_found' }, 404)
    }
    if (order.status !== 'paid') {
      return jsonResponse({ error: 'order_revoked', status: order.status }, 403)
    }

    const clientIp = extractClientIp(request, options.ipOptions)
    const utcDay = new Date(nowMs()).toISOString().slice(0, 10)
    const limitKey = `pack_dl:${clientIp}:${utcDay}:${order.orderId}`
    const rateCheck = await rateLimiter.checkAndIncrement(limitKey, dailyIpLimit)
    if (!rateCheck.allowed) {
      return jsonResponse(
        {
          error: 'daily_download_limit_exceeded',
          limit: rateCheck.limit,
          count: rateCheck.count,
        },
        429,
        { 'retry-after': '86400' },
      )
    }

    return await options.resolveAsset({
      order,
      packId: verified.payload.packId,
      tokenPayload: verified.payload,
      clientIp,
      request,
    })
  }

  return {
    signDownloadToken,
    verifyDownloadToken,
    handleWebhook,
    handleDownload,
  }
}
