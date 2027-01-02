/**
 * @aisaaskit/kit/billing-ui — browser billing/auth page controllers.
 *
 * Self-contained on purpose: this file MUST NOT have runtime imports. Its
 * compiled `dist/billing-ui.js` is served verbatim to browsers by apps (the
 * tool-first template emits it as `/js/aisaas-billing-ui.js` via its Astro
 * integration in `astro.config.mjs`), so it has to be a standalone ES module
 * that works under the strict Paddle CHECKOUT_CSP (`script-src 'self'`, zero
 * inline scripts).
 *
 * DOM contract (unchanged from the v0.2.15 template `public/js/*` scripts):
 *   billing  #billing-message #billing-current-plan #billing-env-badge
 *            #billing-guest-prompt #sandbox-rehearsal #sandbox-activate-btn
 *            #sandbox-refund-btn [data-checkout-plan] [data-plan-card]
 *            [data-plan-badge] h2
 *   pricing  [data-plan-card] [data-plan-badge] [data-pricing-cta]
 *   account  #account-loading #account-guest #account-member #profile-*
 *            #account-plan-badge #orders-tbody #orders-empty #orders-table-wrap
 *            #save-profile-btn #profile-save-status #sign-out-btn
 *   login    #google-signin-btn #oauth-setup-banner #already-signed-in
 *            #continue-account-link #login-status
 *   nav      #nav-auth-guest #nav-auth-member #nav-user-name #nav-pro-badge
 *            #nav-upgrade-link
 *   pay      #paddle-pay[data-client-token|data-transaction-id|data-paddle-env|
 *            data-success-url|data-checkout-url|data-checkout-url-fallback|
 *            data-paddle-error-code|data-paddle-error-message|data-paddle-status]
 *            [data-paddle-status]
 *
 * CLS rules (TK-cc6a18497396): plan cards are never hidden or inserted after
 * paint; unconfigured plans render as muted + disabled "Coming Soon" in place.
 * Plan labels always come from `available_plans` (`/api/auth/status`, falling
 * back to `/api/billing/config`), never from hard-coded strings.
 */

/* ------------------------------------------------------------------ types */

export interface UiClassList {
  add(name: string): void
  remove(name: string): void
}

export interface UiElement {
  textContent: string | null
  hidden?: boolean
  disabled?: boolean
  value?: string
  src?: string
  dataset?: Record<string, string | undefined>
  classList?: UiClassList
  setAttribute?(name: string, value: string): void
  removeAttribute?(name: string): void
  querySelector?(selector: string): UiElement | null
  addEventListener?(type: string, listener: (event: UiEvent) => void): void
  appendChild?(child: UiElement): unknown
}

export interface UiEvent {
  preventDefault?(): void
}

export interface UiDocument {
  cookie?: string
  getElementById?(id: string): UiElement | null
  querySelectorAll?(selector: string): ArrayLike<UiElement> | Iterable<UiElement>
  createElement?(tag: string): UiElement
  head?: { appendChild?(child: UiElement): unknown } | null
}

export interface PaddleLike {
  Environment?: { set?(env: string): void }
  Initialize?(options: Record<string, unknown>): void
  Checkout?: { open?(options: Record<string, unknown>): void }
}

export interface UiWindow {
  location: { origin?: string; search?: string; assign(url: string): void }
  Paddle?: PaddleLike
  localStorage?: {
    getItem(key: string): string | null
    setItem?(key: string, value: string): void
    removeItem?(key: string): void
  }
}

export interface UiResponse {
  ok: boolean
  status?: number
  json(): Promise<unknown>
}

export type UiFetch = (input: string, init?: Record<string, unknown>) => Promise<UiResponse>

export interface UiConsole {
  error?(...args: unknown[]): void
}

/** Injection points; every field defaults to the browser global. */
export interface BillingUiEnv {
  document?: UiDocument
  window?: UiWindow
  fetch?: UiFetch
  console?: UiConsole
}

export interface PlanInfo {
  id: string
  label?: string
  configured?: boolean
  mode?: string
  interval?: string
  amount_cents?: number
  grants_pro?: boolean
  credits?: number
  repeatable?: boolean
}

export interface AuthStatus {
  authenticated?: boolean
  environment?: string
  google_oauth_configured?: boolean
  provider?: string
  paddle?: boolean
  paddle_env?: string
  stripe?: boolean
  polar?: boolean
  creem?: boolean
  pro?: boolean
  active_plan?: string | null
  account?: {
    id?: string
    email?: string | null
    display_name?: string | null
    pro?: boolean
    active_plan?: string | null
    [key: string]: unknown
  } | null
  subscription?: { plan?: string; status?: string } | null
  orders?: Array<{ plan?: string; status?: string }>
  available_plans?: PlanInfo[]
  [key: string]: unknown
}

export interface CheckoutResult {
  ok: boolean
  mode?: 'paddle_js_open' | 'paddle_js_ptxn' | 'redirect' | 'redirect_after_error'
  transaction_id?: string
  checkout_url?: string
  checkout_url_fallback?: boolean
  message?: string
  paddle_error_code?: string | null
  paddle_status?: number | null
}

/* -------------------------------------------------------------- internals */

interface ResolvedEnv {
  document: UiDocument
  window: UiWindow
  fetch: UiFetch
  console: UiConsole
}

function resolveEnv(env: BillingUiEnv = {}): ResolvedEnv {
  const g = globalThis as unknown as {
    document?: UiDocument
    window?: UiWindow
    fetch?: UiFetch
    console?: UiConsole
  }
  return {
    document: env.document ?? g.document ?? {},
    window: env.window ?? g.window ?? { location: { assign() {} } },
    fetch:
      env.fetch ??
      (g.fetch ? (input, init) => g.fetch!(input, init) : async () => ({ ok: false, json: async () => ({}) })),
    console: env.console ?? g.console ?? {},
  }
}

function byId(env: ResolvedEnv, id: string): UiElement | null {
  return env.document.getElementById?.(id) ?? null
}

function all(env: ResolvedEnv, selector: string): UiElement[] {
  const list = env.document.querySelectorAll?.(selector)
  return list ? Array.from(list as ArrayLike<UiElement>) : []
}

function setDisabled(el: UiElement, disabled: boolean): void {
  el.disabled = disabled
  if (disabled) el.setAttribute?.('aria-disabled', 'true')
  else el.removeAttribute?.('aria-disabled')
}

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' }

async function getJson(env: ResolvedEnv, url: string): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const res = await env.fetch(url, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  })
  const data = res.ok ? ((await res.json().catch(() => ({}))) as Record<string, unknown>) : {}
  return { ok: res.ok, status: res.status ?? 0, data: data ?? {} }
}

async function postJson(env: ResolvedEnv, url: string, body: unknown, method = 'POST') {
  const res = await env.fetch(url, {
    method,
    credentials: 'same-origin',
    headers: JSON_HEADERS,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const payload = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>
  return { ok: res.ok, status: res.status ?? 0, payload }
}

/* --------------------------------------------------------------- sanitize */

const SECRET_LIKE = /(?:pdl_|apikey_|whsec_|sk_(?:live|test)_|(?:test|live)_[A-Za-z0-9_-]{8,})/i

/** Paddle error codes are shown to users; drop anything that looks like a credential. */
export function sanitizePaddleErrorCode(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (new RegExp('^' + SECRET_LIKE.source, 'i').test(trimmed)) return ''
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(trimmed)) return ''
  return trimmed
}

/** User-facing error text: single line, bounded, credential-like tokens redacted. */
export function sanitizeErrorMessage(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(new RegExp(SECRET_LIKE.source + '[A-Za-z0-9_-]*', 'gi'), '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return fallback
  return cleaned.length > 200 ? cleaned.slice(0, 197) + '…' : cleaned
}

export function isTrustedCheckoutHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return (
    host === 'paddle.com' ||
    host.endsWith('.paddle.com') ||
    host === 'checkout.stripe.com' ||
    host === 'polar.sh' ||
    host.endsWith('.polar.sh') ||
    host === 'creem.io' ||
    host.endsWith('.creem.io')
  )
}

/** Same-origin or trusted checkout hosts (`*.paddle.com`, `checkout.stripe.com`) over https (or localhost http). */
export function sanitizeCheckoutUrl(raw: unknown, origin?: string): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (!origin && trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('\\') && !/[\r\n]/.test(trimmed)) {
    return trimmed
  }
  try {
    const parsed = new URL(trimmed, origin || undefined)
    if (origin) {
      const originUrl = new URL(origin)
      if (parsed.origin === originUrl.origin && (parsed.protocol === 'https:' || parsed.protocol === 'http:')) {
        return parsed.toString()
      }
    }
    if (parsed.protocol === 'https:' && isTrustedCheckoutHost(parsed.hostname)) {
      return parsed.toString()
    }
    if (
      !origin &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return parsed.toString()
    }
    return ''
  } catch {
    return ''
  }
}

function sanitizeImageUrl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:') return parsed.toString()
    if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
      return parsed.toString()
    }
    return ''
  } catch {
    return ''
  }
}

/** Same-origin relative path only; anything else falls back to `/account`. */
export function sanitizeNextPath(raw: unknown, fallback = '/account'): string {
  if (!raw || typeof raw !== 'string' || /[\u0000-\u001f\u007f]/.test(raw)) return fallback
  const trimmed = raw.trim()
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\')
  ) {
    return fallback
  }
  const lower = trimmed.toLowerCase()
  if (
    lower === '/login' ||
    lower.startsWith('/login?') ||
    lower.startsWith('/login/') ||
    lower.startsWith('/login#')
  ) {
    return fallback
  }
  try {
    const parsed = new URL(trimmed, 'https://a.invalid')
    if (parsed.origin !== 'https://a.invalid') return fallback
    const parsedPath = parsed.pathname.toLowerCase()
    if (parsedPath === '/login' || parsedPath.startsWith('/login/')) return fallback
  } catch {
    return fallback
  }
  return trimmed
}

/* ------------------------------------------------------------ plan labels */

export function planMap(state: { available_plans?: unknown } | null | undefined): Map<string, PlanInfo> {
  const map = new Map<string, PlanInfo>()
  if (Array.isArray(state?.available_plans)) {
    for (const plan of state.available_plans as PlanInfo[]) {
      if (plan && typeof plan.id === 'string') map.set(plan.id, plan)
    }
  }
  return map
}

const PLAN_ALIASES: Record<string, string> = { pro_pack: 'lifetime' }

function humanizePlanId(id: string): string {
  return id
    .split(/[_-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
}

/** Display label for a plan id, from server `available_plans` (alias + humanized fallback). */
export function planLabel(planId: string | null | undefined, plans: Map<string, PlanInfo>): string {
  if (!planId) return 'Plan'
  const info = plans.get(planId) ?? plans.get(PLAN_ALIASES[planId] ?? '')
  return info?.label?.trim() || humanizePlanId(planId)
}

function nonEmpty(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null
}

/** Active plan id for a Pro account; `null` when unknown (never guesses). */
export function resolveActivePlan(state: AuthStatus | null | undefined): string | null {
  const direct = nonEmpty(state?.active_plan) ?? nonEmpty(state?.account?.active_plan)
  if (direct) return direct
  const sub = state?.subscription
  if (sub && (sub.status === 'active' || sub.status === 'trialing') && nonEmpty(sub.plan)) {
    return nonEmpty(sub.plan)
  }
  if (Array.isArray(state?.orders)) {
    const paid = state.orders.find(
      (o) => o && (o.status === 'paid' || o.status === 'partially_refunded') && nonEmpty(o.plan),
    )
    if (paid) return nonEmpty(paid.plan)
  }
  return null
}

function isProState(state: AuthStatus | null | undefined): boolean {
  return Boolean(state?.account?.pro ?? state?.pro)
}

/* ------------------------------------------------------------ auth status */

const statusCache = new WeakMap<object, Promise<AuthStatus | null>>()

/**
 * GET /api/auth/status (deduplicated per fetch implementation so nav + page
 * share one request). When the response lacks `available_plans`, merges
 * GET /api/billing/config. Resolves `null` when the endpoint is unreachable.
 */
export function loadAuthStatus(opts: BillingUiEnv & { fresh?: boolean } = {}): Promise<AuthStatus | null> {
  const env = resolveEnv(opts)
  // Key on the caller-visible fetch (the global one by default) so separate mounts share a request.
  const key = (opts.fetch ?? (globalThis as { fetch?: unknown }).fetch ?? statusCache) as object
  if (!opts.fresh) {
    const cached = statusCache.get(key)
    if (cached) return cached
  }
  const promise = (async () => {
    try {
      const status = await getJson(env, '/api/auth/status')
      if (!status.ok) return null
      const state = status.data as AuthStatus
      if (!Array.isArray(state.available_plans)) {
        try {
          const cfg = await getJson(env, '/api/billing/config')
          if (cfg.ok && Array.isArray(cfg.data.available_plans)) {
            state.available_plans = cfg.data.available_plans as PlanInfo[]
            if (state.paddle === undefined && typeof cfg.data.paddle === 'boolean') state.paddle = cfg.data.paddle
            if (state.stripe === undefined && typeof cfg.data.stripe === 'boolean') state.stripe = cfg.data.stripe
            if (state.polar === undefined && typeof cfg.data.polar === 'boolean') state.polar = cfg.data.polar
            if (state.creem === undefined && typeof cfg.data.creem === 'boolean') state.creem = cfg.data.creem
            if (!state.provider && typeof cfg.data.provider === 'string') state.provider = cfg.data.provider
            if (!state.paddle_env && typeof cfg.data.paddle_env === 'string') state.paddle_env = cfg.data.paddle_env
          }
        } catch {
          // plan availability stays unknown -> static markup is kept
        }
      }
      return state
    } catch {
      return null
    }
  })()
  statusCache.set(key, promise)
  return promise
}

/* ------------------------------------------------------- plan availability */

function applyBadge(card: UiElement, planId: string, visible: boolean): void {
  const badge = card.querySelector?.(`[data-plan-badge="${planId}"]`)
  if (!badge) return
  if (visible) badge.textContent = 'Coming Soon'
  // Badges live in a min-height reserved row, so toggling them is CLS-neutral.
  badge.hidden = !visible
}

/**
 * Mark `[data-plan-card]` cards ready/unconfigured in place. Never hides a card
 * (CLS = 0); optional per-card CTA selector gets the disabled Coming Soon state.
 */
export function applyPlanAvailability(
  cards: UiElement[],
  plans: Map<string, PlanInfo>,
  opts: { ctaSelector?: (planId: string) => string; relabelTitles?: boolean } = {},
): void {
  for (const card of cards) {
    const planId = card.dataset?.planCard || ''
    const info = plans.get(planId)
    if (!info) continue
    if (opts.relabelTitles && info.label) {
      const title = card.querySelector?.('h2')
      if (title) title.textContent = info.label
    }
    const cta = opts.ctaSelector ? card.querySelector?.(opts.ctaSelector(planId)) ?? null : null
    if (!info.configured) {
      if (card.dataset) card.dataset.planState = 'unconfigured'
      card.classList?.add('plan-card-muted')
      applyBadge(card, planId, true)
      if (cta) {
        setDisabled(cta, true)
        cta.classList?.add('cta-disabled')
        cta.removeAttribute?.('href')
        cta.textContent = 'Coming Soon'
      }
    } else {
      if (card.dataset) card.dataset.planState = info.mode || 'ready'
      card.classList?.remove('plan-card-muted')
      applyBadge(card, planId, false)
      if (cta) {
        setDisabled(cta, false)
        cta.classList?.remove('cta-disabled')
      }
    }
  }
}

/* ----------------------------------------------------------------- pricing */

export async function mountPricingPage(opts: BillingUiEnv = {}): Promise<AuthStatus | null> {
  const env = resolveEnv(opts)
  const cards = all(env, '[data-plan-card]')
  const guestCtas = all(env, '[data-pricing-guest-cta]')
  if (cards.length === 0 && guestCtas.length === 0) return null
  const cached = readCachedNavAuth(env)
  if (cached?.authenticated) {
    for (const cta of guestCtas) cta.hidden = true
  }
  const state = await loadAuthStatus(opts)
  if (state) {
    if (Array.isArray(state.available_plans) && cards.length > 0) {
      applyPlanAvailability(cards, planMap(state), {
        ctaSelector: (id) => `[data-pricing-cta="${id}"]`,
      })
    }
    const isAuth = Boolean(state.authenticated)
    for (const cta of guestCtas) cta.hidden = isAuth
  }
  return state
}

/* ----------------------------------------------------------------- billing */

export interface BillingPageLabels {
  guestStatus?: string
  currentPlanPrefix?: string
  proFallback?: string
}

export interface BillingPageOptions extends BillingUiEnv {
  loginPath?: string
  labels?: BillingPageLabels
}

export interface BillingPageController {
  /** Resolves after the first /api/auth/status render. */
  ready: Promise<AuthStatus>
  render(state: AuthStatus): void
  readonly state: AuthStatus | null
}

const GUEST_STATE: AuthStatus = {
  authenticated: false,
  environment: 'local',
  google_oauth_configured: false,
  paddle: false,
}

function formatPlanPrefix(rawPrefix?: string): string {
  if (rawPrefix === undefined) return 'Current plan: '
  if (rawPrefix === '') return ''
  return rawPrefix.endsWith(' ') ? rawPrefix : `${rawPrefix} `
}

type UiBillingProvider = 'paddle' | 'stripe' | 'polar' | 'creem'

const UI_PROVIDER_LABELS: Record<UiBillingProvider, string> = {
  paddle: 'Paddle',
  stripe: 'Stripe',
  polar: 'Polar',
  creem: 'Creem',
}

function resolveConfiguredCheckoutProvider(
  state: AuthStatus | null,
  info?: PlanInfo,
): UiBillingProvider | null {
  if (!state) return null
  if (state.paddle) return 'paddle'
  if (state.stripe) return 'stripe'
  if (state.polar) return 'polar'
  if (state.creem) return 'creem'
  const rawProvider = typeof state.provider === 'string' ? state.provider.trim().toLowerCase() : ''
  if (
    (rawProvider === 'paddle' ||
      rawProvider === 'stripe' ||
      rawProvider === 'polar' ||
      rawProvider === 'creem') &&
    state[rawProvider] !== false &&
    info?.configured &&
    (info.mode === 'live' || info.mode === 'sandbox')
  ) {
    return rawProvider
  }
  return null
}

function isRepeatablePlan(info: PlanInfo | undefined, btn?: UiElement): boolean {
  if (info?.repeatable === true || info?.grants_pro === false) return true
  if (btn?.dataset?.planRepeatable === 'true') return true
  return false
}

export function mountBillingPage(opts: BillingPageOptions = {}): BillingPageController {
  const env = resolveEnv(opts)
  const loginPath = opts.loginPath ?? '/login?next=%2Fbilling'
  const labels = opts.labels
  const planPrefix = formatPlanPrefix(labels?.currentPlanPrefix)
  const proFallback = labels?.proFallback ?? 'PRO'
  const statusBarEl = byId(env, 'billing-status-bar')
  const messageEl = byId(env, 'billing-message')
  const planStatusEl = byId(env, 'billing-current-plan')
  const envBadgeEl = byId(env, 'billing-env-badge')
  const guestPromptEl = byId(env, 'billing-guest-prompt')
  const sandboxPanel = byId(env, 'sandbox-rehearsal')
  const activateBtn = byId(env, 'sandbox-activate-btn')
  const refundBtn = byId(env, 'sandbox-refund-btn')
  const checkoutButtons = all(env, '[data-checkout-plan]')
  const planCards = all(env, '[data-plan-card]')
  let authState: AuthStatus | null = null
  let actionInFlight = false

  for (const btn of checkoutButtons) {
    if (btn.dataset) btn.dataset.defaultLabel = btn.textContent?.trim() || ''
  }

  function setMessage(text: string, tone: 'info' | 'success' | 'error' = 'info') {
    if (!messageEl) return
    messageEl.textContent = text
    if (messageEl.dataset) messageEl.dataset.tone = tone
    messageEl.hidden = !text
  }

  function render(state: AuthStatus) {
    const authenticated = Boolean(state?.authenticated)
    const isPro = isProState(state)
    const envName = state?.environment || 'local'
    const isSandboxOrLocal = envName === 'sandbox' || envName === 'local'
    const plans = planMap(state)
    const activePlan = isPro ? resolveActivePlan(state) : null

    if (statusBarEl) {
      const signedInAttr = authenticated ? 'true' : 'false'
      if (statusBarEl.dataset) statusBarEl.dataset.signedIn = signedInAttr
      statusBarEl.setAttribute?.('data-signed-in', signedInAttr)
    }

    if (planStatusEl) {
      if (!authenticated) {
        if (labels?.guestStatus !== undefined) {
          planStatusEl.textContent = labels.guestStatus
        } else if (guestPromptEl) {
          planStatusEl.textContent = 'Guest'
        } else {
          planStatusEl.textContent = 'Not signed in — sign in with Google to manage plans'
        }
      } else if (isPro) {
        const info = activePlan ? (plans.get(activePlan) ?? plans.get(PLAN_ALIASES[activePlan] ?? '')) : null
        const resolvedLabel = info?.label || proFallback
        planStatusEl.textContent = `${planPrefix}${resolvedLabel} (Active)`
      } else {
        planStatusEl.textContent = `${planPrefix}Free`
      }
    }

    if (envBadgeEl) {
      envBadgeEl.textContent =
        envName === 'production' ? 'Live' : envName === 'sandbox' ? 'Sandbox' : 'Local'
      if (envBadgeEl.dataset) envBadgeEl.dataset.env = envName
    }
    if (guestPromptEl) guestPromptEl.hidden = authenticated
    if (sandboxPanel) sandboxPanel.hidden = !isSandboxOrLocal
    if (activateBtn) activateBtn.disabled = !authenticated || isPro
    if (refundBtn) refundBtn.disabled = !authenticated || !isPro

    applyPlanAvailability(planCards, plans, { relabelTitles: true })

    for (const btn of checkoutButtons) {
      const planId = btn.dataset?.checkoutPlan || 'pro_monthly'
      const info = plans.get(planId)
      const repeatable = isRepeatablePlan(info, btn)
      if (info && !info.configured) {
        setDisabled(btn, true)
        btn.textContent = 'Coming Soon'
      } else if (authenticated && isPro && !repeatable) {
        setDisabled(btn, true)
        // TK-5b8fd7871f84: only the resolved active plan is "Current Plan".
        btn.textContent = activePlan && planId === activePlan ? 'Current Plan' : 'Included in your Pro'
      } else {
        setDisabled(btn, false)
        btn.textContent = btn.dataset?.defaultLabel || btn.textContent
      }
    }

    applyNavPro(env, isPro)
  }

  async function refresh(fresh: boolean): Promise<AuthStatus> {
    const state = await loadAuthStatus({ ...opts, fresh })
    authState = state ?? { ...GUEST_STATE }
    render(authState)
    return authState
  }

  // Every click handler awaits this to avoid fast-click races.
  const ready = refresh(false)

  async function sandboxActivate(plan: string) {
    setMessage('Activating Pro access in Sandbox rehearsal…', 'info')
    const { ok, status, payload } = await postJson(env, '/api/billing/sandbox-activate', { plan })
    if (!ok) throw new Error(sanitizeErrorMessage(payload.error, `Sandbox activation failed (${status}).`))
    await refresh(true)
    const order = (payload.order as { id?: string } | undefined)?.id
    setMessage(
      `Pro activated (${sanitizeErrorMessage(order, 'sandbox')}). Visit your Account Center to inspect the order record.`,
      'success',
    )
  }

  async function sandboxRefund() {
    setMessage('Simulating refund in Sandbox rehearsal…', 'info')
    const { ok, status, payload } = await postJson(env, '/api/billing/sandbox-refund', '{}')
    if (!ok) throw new Error(sanitizeErrorMessage(payload.error, `Sandbox refund failed (${status}).`))
    await refresh(true)
    const order = (payload.order as { id?: string } | undefined)?.id
    setMessage(
      `Pro access revoked and refund order recorded (${sanitizeErrorMessage(order, 'sandbox')}).`,
      'info',
    )
  }

  async function guarded(btn: UiElement, fallbackError: string, run: () => Promise<void>) {
    if (actionInFlight) return
    actionInFlight = true
    setDisabled(btn, true)
    try {
      await ready
      if (!authState?.authenticated) {
        env.window.location.assign(loginPath)
        return
      }
      await run()
    } catch (err) {
      setMessage(err instanceof Error ? err.message : fallbackError, 'error')
    } finally {
      actionInFlight = false
      if (authState) render(authState)
    }
  }

  for (const btn of checkoutButtons) {
    btn.addEventListener?.('click', async () => {
      if (actionInFlight) return
      await guarded(btn, 'Checkout request failed.', async () => {
        const plan = btn.dataset?.checkoutPlan || 'pro_monthly'
        const info = planMap(authState).get(plan)
        const repeatable = isRepeatablePlan(info, btn)
        if (authState?.authenticated && isProState(authState) && !repeatable) {
          setMessage('Your account already has active Pro access.', 'info')
          return
        }
        const activeProvider = resolveConfiguredCheckoutProvider(authState, info)
        const providerLabel = activeProvider ? UI_PROVIDER_LABELS[activeProvider] : 'Paddle'
        if (authState?.authenticated && info && !info.configured) {
          setMessage(`This plan is not configured for ${providerLabel} checkout yet.`, 'error')
          return
        }
        if (activeProvider) {
          setMessage(`Opening ${providerLabel} checkout…`, 'info')
          const { ok, payload } = await postJson(env, '/api/billing/checkout', { plan })
          const rawCheckoutUrl = payload.url ?? payload.checkout_url ?? payload.checkoutUrl
          const url = sanitizeCheckoutUrl(rawCheckoutUrl, env.window.location.origin)
          if (!ok || !url) {
            const code = sanitizePaddleErrorCode(
              payload.paddle_error_code ?? payload.error_code ?? payload.code,
            )
            const base = sanitizeErrorMessage(
              payload.error,
              `Could not start ${providerLabel} checkout.`,
            )
            throw new Error(code && !base.includes(code) ? `${base} (${code})` : base)
          }
          env.window.location.assign(url)
          return
        }
        if (authState?.environment === 'sandbox' || authState?.environment === 'local') {
          await sandboxActivate(plan)
          return
        }
        setMessage(
          'Live checkout is not configured yet. Configure payment credentials in Worker secrets.',
          'error',
        )
      })
    })
  }

  if (activateBtn) {
    activateBtn.addEventListener?.('click', () =>
      guarded(activateBtn, 'Sandbox activation failed.', () => sandboxActivate('pro_monthly')),
    )
  }
  if (refundBtn) {
    refundBtn.addEventListener?.('click', () =>
      guarded(refundBtn, 'Sandbox refund failed.', sandboxRefund),
    )
  }

  return {
    ready,
    render,
    get state() {
      return authState
    },
  }
}

/* --------------------------------------------------------------------- nav */

const NAV_AUTH_CACHE_KEY = 'aisaas_nav_auth_v1'
const NAV_AUTH_CACHE_TTL_MS = 10 * 60 * 1000

interface CachedNavAuth {
  authenticated: boolean
  displayName: string
  isPro: boolean
  ts: number
}

function readNavAuthHintCookie(env: ResolvedEnv): CachedNavAuth | null {
  try {
    const rawCookie = env.document.cookie
    if (!rawCookie) return null
    for (const part of rawCookie.split(';')) {
      const idx = part.indexOf('=')
      if (idx === -1) continue
      if (part.slice(0, idx).trim() !== 'mp_ui') continue
      const val = decodeURIComponent(part.slice(idx + 1).trim())
      if (!val) return null
      const parsed = JSON.parse(val) as { n?: unknown; p?: unknown }
      if (typeof parsed !== 'object' || parsed === null) return null
      return {
        authenticated: true,
        displayName: typeof parsed.n === 'string' && parsed.n.trim() ? parsed.n.trim() : 'Account',
        isPro: Boolean(parsed.p),
        ts: Date.now(),
      }
    }
    return null
  } catch {
    return null
  }
}

function readCachedNavAuth(env: ResolvedEnv): CachedNavAuth | null {
  try {
    const raw = env.window.localStorage?.getItem?.(NAV_AUTH_CACHE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CachedNavAuth>
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        parsed.authenticated === true &&
        typeof parsed.ts === 'number' &&
        Date.now() - parsed.ts <= NAV_AUTH_CACHE_TTL_MS
      ) {
        return {
          authenticated: true,
          displayName: typeof parsed.displayName === 'string' && parsed.displayName ? parsed.displayName : 'Account',
          isPro: Boolean(parsed.isPro),
          ts: parsed.ts,
        }
      }
    }
  } catch {
    // ignore storage errors in private browsing modes
  }
  return readNavAuthHintCookie(env)
}

function writeCachedNavAuth(env: ResolvedEnv, state: AuthStatus | null): void {
  try {
    const storage = env.window.localStorage
    if (!storage) return
    if (state?.authenticated) {
      const displayName = state.account?.display_name || state.account?.email || 'Account'
      storage.setItem?.(
        NAV_AUTH_CACHE_KEY,
        JSON.stringify({
          authenticated: true,
          displayName,
          isPro: isProState(state),
          ts: Date.now(),
        } satisfies CachedNavAuth),
      )
    } else {
      storage.removeItem?.(NAV_AUTH_CACHE_KEY)
    }
  } catch {
    // ignore storage errors in private browsing modes
  }
}

function clearCachedNavAuth(env: ResolvedEnv): void {
  try {
    env.window.localStorage?.removeItem?.(NAV_AUTH_CACHE_KEY)
  } catch {
    // ignore storage errors
  }
}

function markNavAuthReady(env: ResolvedEnv): void {
  const containers = env.document.querySelectorAll?.('[data-nav-auth]')
  if (!containers) return
  for (const el of Array.from(containers)) {
    el.setAttribute?.('data-auth-state', 'ready')
  }
}

function applyNavPro(env: ResolvedEnv, isPro: boolean): void {
  const proBadge = byId(env, 'nav-pro-badge')
  const upgradeLink = byId(env, 'nav-upgrade-link')
  if (proBadge) proBadge.hidden = !isPro
  if (upgradeLink) upgradeLink.hidden = isPro
}

export async function mountNavAuth(opts: BillingUiEnv = {}): Promise<AuthStatus | null> {
  const env = resolveEnv(opts)
  const guestEl = byId(env, 'nav-auth-guest')
  const memberEl = byId(env, 'nav-auth-member')
  if (!guestEl || !memberEl) return null

  // Hydrate synchronously from cached auth state before network fetch so
  // signed-in users never see a brief "Sign In" flash on navigation/reload.
  // When uncached (e.g. first redirect back from OAuth), keep
  // data-auth-state="pending" until /api/auth/status resolves (CSS reveals at 350ms max).
  const cached = readCachedNavAuth(env)
  if (cached?.authenticated) {
    guestEl.hidden = true
    memberEl.hidden = false
    const nameEl = byId(env, 'nav-user-name')
    if (nameEl) nameEl.textContent = cached.displayName
    applyNavPro(env, cached.isPro)
    markNavAuthReady(env)
  }

  // Revalidate live session in background; keep SSR/cached state if unreachable.
  const state = await loadAuthStatus(opts)
  if (!state) {
    markNavAuthReady(env)
    return null
  }
  const isAuth = Boolean(state.authenticated)
  guestEl.hidden = isAuth
  memberEl.hidden = !isAuth
  if (isAuth) {
    const nameEl = byId(env, 'nav-user-name')
    if (nameEl) nameEl.textContent = state.account?.display_name || state.account?.email || 'Account'
    applyNavPro(env, isProState(state))
  }
  writeCachedNavAuth(env, state)
  markNavAuthReady(env)
  return state
}

/* ----------------------------------------------------------------- account */

const UI_ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
])

export function formatAmount(cents: unknown, currency: unknown): string {
  const num = Number(cents) || 0
  const code = (typeof currency === 'string' && currency.trim() ? currency.trim() : 'USD').toUpperCase()
  const isZeroDecimal = UI_ZERO_DECIMAL_CURRENCIES.has(code)
  const major = isZeroDecimal ? Math.round(num) : num / 100
  const digits = isZeroDecimal ? 0 : 2
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: code,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(major)
  } catch {
    return `${major.toFixed(digits)} ${code}`
  }
}

export function formatDate(ts: unknown): string {
  if (ts === null || ts === undefined || ts === '' || ts === 0) return '—'
  let date: Date
  if (typeof ts === 'number') {
    date = new Date(ts)
  } else if (typeof ts === 'string') {
    const trimmed = ts.trim()
    if (!trimmed) return '—'
    date = /^-?\d+(?:\.\d+)?$/.test(trimmed) ? new Date(Number(trimmed)) : new Date(trimmed)
  } else if (ts instanceof Date) {
    date = ts
  } else {
    return '—'
  }
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })
}

interface OrderRow {
  id?: string
  plan?: string
  provider?: string
  amount_cents?: number
  currency?: string
  status?: string
  created_at?: number | string
}

function renderOrders(env: ResolvedEnv, orders: unknown, plans: Map<string, PlanInfo>): void {
  const tbody = byId(env, 'orders-tbody') as (UiElement & { replaceChildren?(): void }) | null
  const emptyEl = byId(env, 'orders-empty')
  const tableWrap = byId(env, 'orders-table-wrap')
  if (!tbody) return
  tbody.replaceChildren?.()
  if (!Array.isArray(orders) || orders.length === 0) {
    if (emptyEl) emptyEl.hidden = false
    if (tableWrap) tableWrap.hidden = true
    return
  }
  if (emptyEl) emptyEl.hidden = true
  if (tableWrap) tableWrap.hidden = false
  for (const order of orders as OrderRow[]) {
    const tr = env.document.createElement?.('tr')
    if (!tr) return
    const cells = [
      order.id || '—',
      planLabel(order.plan, plans),
      order.provider || 'paddle',
      formatAmount(order.amount_cents, order.currency),
      order.status || 'paid',
      formatDate(order.created_at),
    ]
    for (const value of cells) {
      const td = env.document.createElement?.('td')
      if (!td) continue
      td.textContent = String(value)
      tr.appendChild?.(td)
    }
    tbody.appendChild?.(tr)
  }
}

export interface AccountPageOptions extends BillingUiEnv {
  loginPath?: string
  onAccountLoaded?: (account: Record<string, unknown>, status: AuthStatus) => void | Promise<void>
}

export async function mountAccountPage(opts: AccountPageOptions = {}): Promise<AuthStatus | null> {
  const env = resolveEnv(opts)
  const el = (id: string) => byId(env, id)
  const loadingEl = el('account-loading')
  const guestEl = el('account-guest')
  const memberEl = el('account-member')
  const showGuest = () => {
    if (loadingEl) loadingEl.hidden = true
    if (guestEl) guestEl.hidden = false
    if (memberEl) memberEl.hidden = true
  }

  // Always check /api/auth/status FIRST so guests never trigger a 401 on /api/account/me.
  const status = await loadAuthStatus(opts)
  if (!status?.authenticated) {
    showGuest()
    return status
  }

  let me: Record<string, unknown>
  try {
    const res = await getJson(env, '/api/account/me')
    if (!res.ok) {
      showGuest()
      return status
    }
    me = res.data
  } catch {
    showGuest()
    return status
  }

  const plans = planMap(status)
  const profile = (me.profile ?? {}) as Record<string, string | null | undefined>
  const isPro = Boolean(me.pro)
  const activePlan = isPro ? (resolveActivePlan(me as AuthStatus) ?? resolveActivePlan(status)) : null

  const emailEl = el('profile-email')
  if (emailEl) emailEl.textContent = profile.email || 'Signed-in Google Account'
  const planBadge = el('account-plan-badge')
  if (planBadge) {
    planBadge.textContent = isPro ? (activePlan ? planLabel(activePlan, plans) : 'PRO') : 'Free Plan'
    if (planBadge.dataset) planBadge.dataset.tier = isPro ? 'pro' : 'free'
  }
  const creditsBalanceEl = el('account-credits-balance')
  const creditsObj = me.credits as { available?: unknown } | undefined
  if (creditsBalanceEl && creditsObj && typeof creditsObj.available === 'number') {
    creditsBalanceEl.textContent = String(creditsObj.available)
  }
  const displayNameInput = el('profile-display-name')
  const companyNameInput = el('profile-company-name')
  if (displayNameInput) displayNameInput.value = profile.display_name || ''
  if (companyNameInput) companyNameInput.value = profile.company_name || ''
  const avatarImg = el('profile-avatar')
  const avatarFallback = el('profile-avatar-fallback')
  const avatarUrl = sanitizeImageUrl(profile.avatar_url)
  if (avatarUrl && avatarImg) {
    avatarImg.src = avatarUrl
    avatarImg.hidden = false
    if (avatarFallback) avatarFallback.hidden = true
  } else if (avatarFallback) {
    const seed = (profile.display_name || profile.email || 'U').trim()
    avatarFallback.textContent = seed.charAt(0).toUpperCase() || 'U'
    avatarFallback.hidden = false
    if (avatarImg) avatarImg.hidden = true
  }

  renderOrders(env, me.orders, plans)
  if (loadingEl) loadingEl.hidden = true
  if (guestEl) guestEl.hidden = true
  if (memberEl) memberEl.hidden = false

  const profileForm = el('profile-form')
  const saveBtn = el('save-profile-btn')
  const saveStatus = el('profile-save-status')
  profileForm?.addEventListener?.('submit', async (event) => {
    event.preventDefault?.()
    if (saveBtn) saveBtn.disabled = true
    if (saveStatus) saveStatus.textContent = 'Saving profile…'
    try {
      const { ok, payload } = await postJson(
        env,
        '/api/account/profile',
        {
          display_name: displayNameInput?.value?.trim() ?? '',
          company_name: companyNameInput?.value?.trim() ?? '',
        },
        'PATCH',
      )
      if (!ok) throw new Error(sanitizeErrorMessage(payload.error, 'Could not update profile.'))
      if (saveStatus) saveStatus.textContent = 'Profile saved.'
      const navName = el('nav-user-name')
      const saved = (payload.profile as { display_name?: string } | undefined)?.display_name
      if (navName && saved) navName.textContent = saved
      if (saved) {
        writeCachedNavAuth(env, {
          ...status,
          authenticated: true,
          pro: isPro,
          account: { ...(status.account ?? {}), display_name: saved, pro: isPro },
        })
      }
    } catch (err) {
      if (saveStatus) saveStatus.textContent = err instanceof Error ? err.message : 'Could not update profile.'
    } finally {
      if (saveBtn) saveBtn.disabled = false
    }
  })

  const signOutBtn = el('sign-out-btn')
  signOutBtn?.addEventListener?.('click', async () => {
    signOutBtn.disabled = true
    clearCachedNavAuth(env)
    try {
      await postJson(env, '/api/auth/logout', '{}')
    } finally {
      env.window.location.assign(opts.loginPath ?? '/login')
    }
  })

  if (opts.onAccountLoaded) {
    await opts.onAccountLoaded(me, status)
  }

  const resolved: AuthStatus & { account?: Record<string, unknown> | null } = { ...status }
  resolved.account = me
  return resolved
}

/* ------------------------------------------------------------------- login */

export async function mountLoginPage(opts: BillingUiEnv = {}): Promise<AuthStatus | null> {
  const env = resolveEnv(opts)
  const googleBtn = byId(env, 'google-signin-btn')
  const setupBanner = byId(env, 'oauth-setup-banner')
  const signedInBanner = byId(env, 'already-signed-in')
  const continueLink = byId(env, 'continue-account-link')
  const statusEl = byId(env, 'login-status')

  const params = new URLSearchParams(env.window.location.search ?? '')
  const safeNext = sanitizeNextPath(params.get('next'))
  continueLink?.setAttribute?.('href', safeNext)

  if (googleBtn) {
    const authParams = new URLSearchParams({ next: safeNext })
    try {
      const visitor =
        env.window.localStorage?.getItem('aisaas_visitor_id') ||
        env.window.localStorage?.getItem('aisaasVisitor')
      if (visitor && (/^[0-9a-f-]{36}$/i.test(visitor) || /^(?:v_|visitor-)[0-9a-z_-]{6,64}$/i.test(visitor))) {
        authParams.set('visitor', visitor)
      }
    } catch {
      // storage access can throw in privacy modes
    }
    googleBtn.setAttribute?.('href', '/api/auth/google?' + authParams.toString())
  }

  let googleConfigured = true
  const state = await loadAuthStatus(opts)
  if (state) {
    googleConfigured = Boolean(state.google_oauth_configured)
    if (state.authenticated && signedInBanner) signedInBanner.hidden = false
    if (!googleConfigured && setupBanner) {
      setupBanner.hidden = false
      if (googleBtn) {
        googleBtn.setAttribute?.('aria-disabled', 'true')
        if (googleBtn.dataset) googleBtn.dataset.unconfigured = 'true'
      }
    }
  } else if (setupBanner) {
    setupBanner.hidden = false
  }

  googleBtn?.addEventListener?.('click', (event) => {
    if (!googleConfigured || googleBtn.dataset?.unconfigured === 'true') {
      event.preventDefault?.()
      if (statusEl) {
        statusEl.textContent =
          'Google OAuth is not configured on this environment yet. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Worker secrets.'
      }
    }
  })
  return state
}

/* ------------------------------------------------------------------ paddle */

function setPaddleStatus(env: ResolvedEnv, root: UiElement | null | undefined, text: string, isError: boolean) {
  if (!root || !text) return
  let statusEl = root.querySelector?.('[data-paddle-status]') ?? null
  if (!statusEl && env.document.createElement) {
    statusEl = env.document.createElement('p')
    statusEl.setAttribute?.('data-paddle-status', '')
    root.appendChild?.(statusEl)
  }
  if (statusEl) {
    statusEl.textContent = text
    if (isError) statusEl.setAttribute?.('role', 'alert')
  }
}

/** Show a sanitized checkout error in `[data-paddle-status]` and log it (no secrets). */
export function reportPaddleCheckoutError(
  payload: Record<string, unknown> | null | undefined,
  root?: UiElement | null,
  opts: BillingUiEnv = {},
): CheckoutResult {
  const env = resolveEnv(opts)
  const source = payload && typeof payload === 'object' ? payload : {}
  const code = sanitizePaddleErrorCode(source.paddle_error_code ?? source.paddleErrorCode)
  const status =
    typeof source.paddle_status === 'number'
      ? source.paddle_status
      : typeof source.paddleStatus === 'number'
        ? source.paddleStatus
        : null
  const base = sanitizeErrorMessage(source.error, 'Could not start Paddle checkout.')
  const message = code && !base.includes(code) ? `${base} (${code})` : base
  env.console.error?.('[paddle-pay] Checkout failed', {
    paddle_status: status,
    paddle_error_code: code || null,
  })
  setPaddleStatus(env, root, message, true)
  return { ok: false, message, paddle_error_code: code || null, paddle_status: status }
}

function hasPaddleOpen(win: UiWindow): boolean {
  return typeof win.Paddle?.Checkout?.open === 'function'
}

/**
 * Open Paddle checkout for a `/api/billing/checkout` result (TK-11a65dc0cd67 /
 * TK-a9683b248525):
 *  - Paddle.js present + transaction id: explicit `Paddle.Checkout.open({ transactionId })`
 *    when `checkout_url_fallback` is set or the page has no `?_ptxn` (otherwise Paddle.js
 *    auto-opens from `_ptxn`).
 *  - Paddle.js missing / open throws: redirect to a sanitized `checkout_url`.
 *  - Otherwise: sanitized error in `[data-paddle-status]`.
 */
export function openPaddleCheckout(
  result: Record<string, unknown> | null | undefined,
  opts: BillingUiEnv & { root?: UiElement | null; hasPtxnQuery?: boolean } = {},
): CheckoutResult {
  const env = resolveEnv(opts)
  const root = opts.root ?? null
  const data = result && typeof result === 'object' ? result : {}
  const transactionId = String(data.transaction_id || data.transactionId || '').trim()
  const checkoutUrl = sanitizeCheckoutUrl(data.checkout_url || data.checkoutUrl || '')
  const hasError =
    Boolean(data.paddle_error_code || data.paddleErrorCode) ||
    (Boolean(data.error) && !transactionId && !checkoutUrl)
  if (hasError) return reportPaddleCheckoutError(data, root, opts)

  const fallback = Boolean(data.checkout_url_fallback ?? data.checkoutUrlFallback)
  const hasPtxnQuery =
    typeof opts.hasPtxnQuery === 'boolean'
      ? opts.hasPtxnQuery
      : new URLSearchParams(env.window.location.search ?? '').has('_ptxn')

  if (hasPaddleOpen(env.window) && transactionId) {
    if (fallback || !hasPtxnQuery) {
      try {
        env.window.Paddle!.Checkout!.open!({ transactionId })
        return { ok: true, mode: 'paddle_js_open', transaction_id: transactionId, checkout_url_fallback: fallback }
      } catch (err) {
        const errCode = sanitizePaddleErrorCode(
          err && typeof err === 'object' ? (err as { code?: unknown }).code : '',
        )
        if (checkoutUrl) {
          env.window.location.assign(checkoutUrl)
          return { ok: true, mode: 'redirect_after_error', checkout_url: checkoutUrl, checkout_url_fallback: fallback }
        }
        return reportPaddleCheckoutError(
          { error: 'Could not open Paddle checkout.', paddle_error_code: errCode || 'paddle_checkout_open_failed' },
          root,
          opts,
        )
      }
    }
    return { ok: true, mode: 'paddle_js_ptxn', transaction_id: transactionId, checkout_url_fallback: false }
  }

  if (checkoutUrl) {
    env.window.location.assign(checkoutUrl)
    return { ok: true, mode: 'redirect', checkout_url: checkoutUrl, checkout_url_fallback: fallback }
  }
  return reportPaddleCheckoutError(
    { error: 'Paddle checkout is unavailable. Please try again.', paddle_error_code: 'paddle_js_unavailable' },
    root,
    opts,
  )
}

export const PADDLE_JS_SRC = {
  production: 'https://cdn.paddle.com/paddle/v2/paddle.js',
  sandbox: 'https://sandbox-cdn.paddle.com/paddle/v2/paddle.js',
} as const

/**
 * Load Paddle.js on demand (external `<script src>` from the CHECKOUT_CSP
 * allow-listed CDN). Resolves `null` on error/timeout. No-op when present.
 */
export function loadPaddleJs(
  paddleEnv: string,
  opts: BillingUiEnv & { timeoutMs?: number } = {},
): Promise<PaddleLike | null> {
  const env = resolveEnv(opts)
  if (env.window.Paddle) return Promise.resolve(env.window.Paddle)
  const script = env.document.createElement?.('script') as
    | (UiElement & { async?: boolean; onload?: () => void; onerror?: () => void })
    | undefined
  const parent = env.document.head
  if (!script || !parent?.appendChild) return Promise.resolve(null)
  return new Promise((resolve) => {
    let done = false
    const finish = (value: PaddleLike | null) => {
      if (done) return
      done = true
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), opts.timeoutMs ?? 8000)
    script.onload = () => {
      clearTimeout(timer)
      finish(env.window.Paddle ?? null)
    }
    script.onerror = () => {
      clearTimeout(timer)
      finish(null)
    }
    script.async = true
    script.src = paddleEnv === 'sandbox' ? PADDLE_JS_SRC.sandbox : PADDLE_JS_SRC.production
    parent.appendChild!(script)
  })
}

/**
 * `/api/billing/pay` controller: reads `#paddle-pay` data attributes, initializes
 * Paddle.js and opens checkout via `openPaddleCheckout`. Paddle.js is only
 * fetched (on demand) when the page did not load it and no redirect fallback exists.
 */
export async function mountPaddlePay(opts: BillingUiEnv & { timeoutMs?: number } = {}): Promise<CheckoutResult | null> {
  const env = resolveEnv(opts)
  const root = byId(env, 'paddle-pay')
  if (!root) return null
  const ds = root.dataset ?? {}
  const token = ds.clientToken || ''
  const paddleEnv = ds.paddleEnv || 'production'
  const successUrl =
    sanitizeCheckoutUrl(ds.successUrl, env.window.location.origin) ||
    (env.window.location.origin ?? '') + '/account'
  const params = new URLSearchParams(env.window.location.search ?? '')
  const checkoutUrlFallback = ds.checkoutUrlFallback === 'true' || params.get('fallback') === '1'
  const checkoutUrl = sanitizeCheckoutUrl(ds.checkoutUrl || '')
  const errorCode = sanitizePaddleErrorCode(ds.paddleErrorCode || '')
  const errorMessage = ds.paddleErrorMessage || ''

  if (errorCode || errorMessage) {
    const parsed = ds.paddleStatus ? Number(ds.paddleStatus) : NaN
    return reportPaddleCheckoutError(
      {
        error: errorMessage || 'Could not start Paddle checkout.',
        paddle_error_code: errorCode,
        paddle_status: Number.isFinite(parsed) ? parsed : null,
      },
      root,
      opts,
    )
  }

  if (token && !env.window.Paddle && !(checkoutUrlFallback && checkoutUrl)) {
    await loadPaddleJs(paddleEnv, opts)
  }

  const paddle = env.window.Paddle
  if (token && paddle) {
    if (paddleEnv === 'sandbox') paddle.Environment?.set?.('sandbox')
    paddle.Initialize?.({
      token,
      checkout: { settings: { successUrl } },
      eventCallback(event: { name?: string; code?: string; error?: { code?: string }; data?: { code?: string } }) {
        if (event?.name === 'checkout.error') {
          const code = sanitizePaddleErrorCode(event.error?.code || event.data?.code || event.code || '')
          reportPaddleCheckoutError(
            { error: 'Could not complete Paddle checkout.', paddle_error_code: code || 'checkout_error' },
            root,
            opts,
          )
        }
      },
    })
  }

  return openPaddleCheckout(
    {
      transaction_id: ds.transactionId || '',
      checkout_url: checkoutUrl,
      checkout_url_fallback: checkoutUrlFallback,
    },
    { ...opts, root, hasPtxnQuery: params.has('_ptxn') },
  )
}

export interface AccountCreditsBucketView {
  source: string
  remaining: number
  initial: number
  expiresAt?: string | null
  rolloverCap?: number | null
}

export interface AccountCreditsCostRow {
  action: string
  credits: number
}

export interface AccountCreditsLedgerRow {
  entryType: string
  delta: number
  reason?: string | null
  createdAt?: string | null
}

export interface RenderAccountCreditsPanelOptions {
  available: number
  buckets: ReadonlyArray<AccountCreditsBucketView>
  costs?: ReadonlyArray<AccountCreditsCostRow>
  ledger?: ReadonlyArray<AccountCreditsLedgerRow>
  topupConfigured?: boolean
  topupLabel?: string
  topupEndpoint?: string
}

function escapeHtmlSafe(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Zero-CLS, XSS-safe `/account` Credits panel HTML renderer:
 * renders total available balance, FIFO grant buckets (expiring subscription first,
 * permanent top-up packs second), per-action credit costs, recent ledger rows, and
 * a conditional top-up CTA when `topupConfigured` is true.
 */
export function renderAccountCreditsPanelHtml(opts: RenderAccountCreditsPanelOptions): string {
  const available = Math.max(0, Math.floor(opts.available))
  const bucketRows =
    opts.buckets.length > 0
      ? opts.buckets
          .map((b) => {
            const label =
              b.source === 'subscription'
                ? 'Monthly Pro pool'
                : b.source === 'topup'
                  ? 'Top-up pack (never expires)'
                  : escapeHtmlSafe(b.source)
            const exp = b.expiresAt ? ` · expires ${escapeHtmlSafe(b.expiresAt.slice(0, 10))}` : ' · permanent'
            const cap =
              typeof b.rolloverCap === 'number' && b.rolloverCap > 0
                ? ` · up to ${Math.floor(b.rolloverCap)} rollover`
                : ''
            return `<li class="aisaas-credits-bucket"><strong>${label}</strong>: ${Math.floor(b.remaining)} / ${Math.floor(b.initial)} credits${exp}${cap}</li>`
          })
          .join('')
      : '<li class="aisaas-credits-empty">No active credit buckets yet.</li>'

  const costRows =
    opts.costs && opts.costs.length > 0
      ? `<div class="aisaas-credits-costs"><h4>Credit Costs</h4><ul>${opts.costs
          .map(
            (c) =>
              `<li><span>${escapeHtmlSafe(c.action)}</span> <strong>${Math.floor(c.credits)} cr</strong></li>`,
          )
          .join('')}</ul></div>`
      : ''

  const ledgerRows =
    opts.ledger && opts.ledger.length > 0
      ? `<div class="aisaas-credits-ledger"><h4>Recent Activity</h4><ul>${opts.ledger
          .slice(0, 10)
          .map((row) => {
            const sign = row.delta >= 0 ? `+${Math.floor(row.delta)}` : String(Math.floor(row.delta))
            const date = row.createdAt ? escapeHtmlSafe(row.createdAt.slice(0, 10)) : ''
            const reason = row.reason ? ` (${escapeHtmlSafe(row.reason)})` : ''
            return `<li><span>${escapeHtmlSafe(row.entryType)}${reason}</span> <strong>${sign}</strong> <small>${date}</small></li>`
          })
          .join('')}</ul></div>`
      : ''

  const topupCta = opts.topupConfigured
    ? `<button type="button" class="aisaas-credits-topup-btn" data-credits-topup="${escapeHtmlSafe(opts.topupEndpoint ?? '/api/credits/checkout')}">${escapeHtmlSafe(opts.topupLabel ?? 'Buy Top-up Credits')}</button>`
    : ''

  return [
    '<section class="aisaas-credits-panel" style="min-height:180px">',
    `<div class="aisaas-credits-balance"><span class="aisaas-credits-value">${available}</span> <span class="aisaas-credits-unit">credits available</span>${topupCta}</div>`,
    `<ul class="aisaas-credits-buckets">${bucketRows}</ul>`,
    costRows,
    ledgerRows,
    '</section>',
  ].join('')
}

/* ------------------------------------------- client entitlement state */

export interface ClientCreditsInput {
  available?: number | null
  total_available?: number | null
  totalAvailable?: number | null
  monthly_credits?: number | null
  monthlyCredits?: number | null
  topup_credits?: number | null
  topupCredits?: number | null
  welcome_credits?: number | null
  welcomeCredits?: number | null
  next_monthly_expires_at?: string | null
  nextMonthlyExpiresAt?: string | null
  has_net_paid_credits?: boolean | null
  hasNetPaidCredits?: boolean | null
  buckets?: ReadonlyArray<AccountCreditsBucketView> | null
}

export interface ClientAccountEntitlementInput {
  authenticated?: boolean
  pro?: boolean | number | null
  is_paid?: boolean | null
  isPaid?: boolean | null
  plan?: string | null
  active_plan?: string | null
  activePlan?: string | null
  effective_plan?: string | null
  effectivePlan?: string | null
  has_active_pass?: boolean | null
  hasActivePass?: boolean | null
  has_net_paid_credits?: boolean | null
  hasNetPaidCredits?: boolean | null
  available_credits?: number | null
  availableCredits?: number | null
  topup_configured?: boolean | null
  topupConfigured?: boolean | null
  subscription?: {
    plan?: string | null
    plan_id?: string | null
    planId?: string | null
    status?: string | null
  } | null
  account?: {
    pro?: boolean | number | null
    plan?: string | null
    active_plan?: string | null
    activePlan?: string | null
    effective_plan?: string | null
    effectivePlan?: string | null
    has_active_pass?: boolean | null
    hasActivePass?: boolean | null
    has_net_paid_credits?: boolean | null
    hasNetPaidCredits?: boolean | null
    available_credits?: number | null
    availableCredits?: number | null
    credits?: ClientCreditsInput | number | null
    [key: string]: unknown
  } | null
  credits?: ClientCreditsInput | number | null
  available_plans?: ReadonlyArray<PlanInfo> | null
  availablePlans?: ReadonlyArray<PlanInfo> | null
  // Direct BucketedCreditBalance / ClientCreditsInput fields when passed standalone
  available?: number | null
  total_available?: number | null
  totalAvailable?: number | null
  monthly_credits?: number | null
  monthlyCredits?: number | null
  topup_credits?: number | null
  topupCredits?: number | null
  welcome_credits?: number | null
  welcomeCredits?: number | null
  next_monthly_expires_at?: string | null
  nextMonthlyExpiresAt?: string | null
  buckets?: ReadonlyArray<AccountCreditsBucketView> | null
  [key: string]: unknown
}

export interface ClientQuotaSnapshot {
  used?: number | null
  limit?: number | null
  remaining?: number | null
  exhausted?: boolean | null
}

export interface ClientBucketedCredits {
  monthly: number
  topup: number
  welcome: number
  available: number
  paidAvailable: number
  nextMonthlyExpiresAt: string | null
}

export interface ClientNormalizedQuota {
  used: number
  limit: number | null
  remaining: number | null
  exhausted: boolean
  effectiveAllowed: boolean
}

export interface ClientEntitlementState {
  effectivePlan: string
  isPaidSubscriber: boolean
  hasActivePass: boolean
  hasNetPaidCredits: boolean
  canBypassFreeQuota: boolean
  bucketedCredits: ClientBucketedCredits
  canTopupCreditsPack: boolean
  primaryUpgradeTarget: string | null
  quota: ClientNormalizedQuota | null
}

const CLIENT_FREE_PLAN_SLUGS = new Set(['', 'free', 'none', 'guest', 'anonymous'])
const CLIENT_ACTIVE_SUB_STATUSES = new Set(['active', 'trialing', 'resumed'])
const CLIENT_ENTRY_PAID_PLANS = new Set(['lite', 'lite_monthly', 'lite_yearly', 'starter', 'basic'])

function toNonNegInt(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null
  return Math.max(0, Math.floor(val))
}

function isCreditsPackSlug(slug: string): boolean {
  if (!slug) return false
  return (
    slug === 'credits_pack' ||
    slug === 'credit_pack' ||
    slug === 'credits-pack' ||
    slug === 'topup' ||
    slug === 'top_up' ||
    /(?:^|[_-])(?:credits?(?:[_-]?pack)?|top[_-]?up)(?:$|[_-])/.test(slug)
  )
}

function isLifetimePlanSlug(slug: string): boolean {
  if (!slug) return false
  return slug === 'lifetime' || /(?:^|[_-])lifetime(?:$|[_-])/.test(slug)
}

function isCreditsPackPlan(plan: PlanInfo): boolean {
  const id = (plan.id ?? '').trim().toLowerCase()
  if (!id) return false
  if (plan.repeatable === true) return true
  if (id.includes('credit') || id.includes('topup') || id.includes('top_up') || id.includes('pack')) {
    return true
  }
  return plan.mode === 'one_time' && typeof plan.credits === 'number' && plan.credits > 0 && !plan.grants_pro
}

function normalizeClientCredits(src: ClientAccountEntitlementInput | null | undefined): {
  bucketed: ClientBucketedCredits
  explicitHasNetPaid: boolean | null
  hasBucketBreakdown: boolean
} {
  if (!src || typeof src !== 'object') {
    return {
      bucketed: {
        monthly: 0,
        topup: 0,
        welcome: 0,
        available: 0,
        paidAvailable: 0,
        nextMonthlyExpiresAt: null,
      },
      explicitHasNetPaid: null,
      hasBucketBreakdown: false,
    }
  }

  const acct = src.account && typeof src.account === 'object' ? src.account : null
  const creditsObj: ClientCreditsInput | null =
    src.credits && typeof src.credits === 'object'
      ? src.credits
      : acct?.credits && typeof acct.credits === 'object'
        ? acct.credits
        : null

  const explicitBool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null)
  const explicitHasNetPaid =
    explicitBool(creditsObj?.has_net_paid_credits) ??
    explicitBool(creditsObj?.hasNetPaidCredits) ??
    explicitBool(src.has_net_paid_credits) ??
    explicitBool(src.hasNetPaidCredits) ??
    explicitBool(acct?.has_net_paid_credits) ??
    explicitBool(acct?.hasNetPaidCredits) ??
    null

  let monthly =
    toNonNegInt(creditsObj?.monthly_credits) ??
    toNonNegInt(creditsObj?.monthlyCredits) ??
    toNonNegInt(src.monthly_credits) ??
    toNonNegInt(src.monthlyCredits)
  let topup =
    toNonNegInt(creditsObj?.topup_credits) ??
    toNonNegInt(creditsObj?.topupCredits) ??
    toNonNegInt(src.topup_credits) ??
    toNonNegInt(src.topupCredits)
  let welcome =
    toNonNegInt(creditsObj?.welcome_credits) ??
    toNonNegInt(creditsObj?.welcomeCredits) ??
    toNonNegInt(src.welcome_credits) ??
    toNonNegInt(src.welcomeCredits)

  const rawBuckets = creditsObj?.buckets ?? src.buckets
  let nextExpires: string | null =
    (typeof creditsObj?.next_monthly_expires_at === 'string' && creditsObj.next_monthly_expires_at) ||
    (typeof creditsObj?.nextMonthlyExpiresAt === 'string' && creditsObj.nextMonthlyExpiresAt) ||
    (typeof src.next_monthly_expires_at === 'string' && src.next_monthly_expires_at) ||
    (typeof src.nextMonthlyExpiresAt === 'string' && src.nextMonthlyExpiresAt) ||
    null

  let hasBucketBreakdown = monthly !== null || topup !== null || welcome !== null
  if (Array.isArray(rawBuckets) && rawBuckets.length > 0 && !hasBucketBreakdown) {
    hasBucketBreakdown = true
    let bMonthly = 0
    let bTopup = 0
    let bWelcome = 0
    for (const b of rawBuckets) {
      const rem = toNonNegInt(b?.remaining) ?? 0
      const source = typeof b?.source === 'string' ? b.source.trim().toLowerCase() : ''
      if (source === 'subscription' || source === 'rollover' || source === 'monthly') {
        bMonthly += rem
        if (b.expiresAt && (!nextExpires || b.expiresAt < nextExpires)) {
          nextExpires = b.expiresAt
        }
      } else if (source === 'topup' || source === 'top_up' || source === 'pack' || source === 'credits_pack') {
        bTopup += rem
      } else {
        bWelcome += rem
      }
    }
    monthly = bMonthly
    topup = bTopup
    welcome = bWelcome
  }

  const finalMonthly = monthly ?? 0
  const finalTopup = topup ?? 0
  const finalWelcome = welcome ?? 0
  const paidAvailable = finalMonthly + finalTopup

  const explicitAvailable =
    toNonNegInt(creditsObj?.total_available) ??
    toNonNegInt(creditsObj?.totalAvailable) ??
    toNonNegInt(creditsObj?.available) ??
    (typeof src.credits === 'number' ? toNonNegInt(src.credits) : null) ??
    (typeof acct?.credits === 'number' ? toNonNegInt(acct.credits) : null) ??
    toNonNegInt(src.total_available) ??
    toNonNegInt(src.totalAvailable) ??
    toNonNegInt(src.available) ??
    toNonNegInt(src.available_credits) ??
    toNonNegInt(src.availableCredits) ??
    toNonNegInt(acct?.available_credits) ??
    toNonNegInt(acct?.availableCredits)

  const available =
    explicitAvailable !== null ? explicitAvailable : finalMonthly + finalTopup + finalWelcome

  return {
    bucketed: {
      monthly: finalMonthly,
      topup: finalTopup,
      welcome: finalWelcome,
      available,
      paidAvailable,
      nextMonthlyExpiresAt: nextExpires,
    },
    explicitHasNetPaid,
    hasBucketBreakdown,
  }
}

/**
 * Pure client-side entitlement normalizer shared across Pricing, Billing, Account, and Tool UIs.
 * - Unifies `effectivePlan`, `bucketedCredits`, `canBypassFreeQuota`, `canTopupCreditsPack`, and `primaryUpgradeTarget`.
 * - Strictly enforces the `has_net_paid_credits && available > 0` guard so free welcome bonus credits
 *   NEVER bypass free daily/anonymous quotas.
 * - Never blocks existing Lite/Pro subscribers from purchasing repeat `credits_pack` top-ups.
 */
export function resolveClientEntitlementState(
  accountOrCredits: ClientAccountEntitlementInput | null | undefined,
  quota?: ClientQuotaSnapshot | null,
): ClientEntitlementState {
  const src = accountOrCredits && typeof accountOrCredits === 'object' ? accountOrCredits : null
  const acct = src?.account && typeof src.account === 'object' ? src.account : null
  const sub = src?.subscription && typeof src.subscription === 'object' ? src.subscription : null

  const rawSubStatus = typeof sub?.status === 'string' ? sub.status.trim().toLowerCase() : ''
  const accountLevelPlans = [
    src?.effective_plan,
    src?.effectivePlan,
    acct?.effective_plan,
    acct?.effectivePlan,
    src?.active_plan,
    src?.activePlan,
    acct?.active_plan,
    acct?.activePlan,
    src?.plan,
    acct?.plan,
  ]
    .map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : ''))
    .filter((v) => v.length > 0 && !CLIENT_FREE_PLAN_SLUGS.has(v) && !isCreditsPackSlug(v))

  const subPlan = [sub?.plan_id, sub?.planId, sub?.plan]
    .map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : ''))
    .find((v) => v.length > 0 && !CLIENT_FREE_PLAN_SLUGS.has(v) && !isCreditsPackSlug(v))

  const rawCandidatePlan = accountLevelPlans[0] ?? subPlan
  const lifetimePlan = accountLevelPlans.find((v) => isLifetimePlanSlug(v)) ?? null

  const proFlag =
    src?.pro === true ||
    src?.pro === 1 ||
    src?.is_paid === true ||
    src?.isPaid === true ||
    acct?.pro === true ||
    acct?.pro === 1

  let effectivePlan = 'free'
  if (rawSubStatus) {
    if (CLIENT_ACTIVE_SUB_STATUSES.has(rawSubStatus)) {
      effectivePlan = rawCandidatePlan || (proFlag ? 'pro' : 'free')
    } else if (lifetimePlan) {
      effectivePlan = lifetimePlan
    } else if (proFlag) {
      effectivePlan = rawCandidatePlan || 'pro'
    } else {
      effectivePlan = 'free'
    }
  } else if (rawCandidatePlan) {
    effectivePlan = rawCandidatePlan
  } else if (proFlag) {
    effectivePlan = 'pro'
  }

  const isPaidSubscriber = !CLIENT_FREE_PLAN_SLUGS.has(effectivePlan)
  const hasActivePass = Boolean(
    src?.has_active_pass === true ||
      src?.hasActivePass === true ||
      acct?.has_active_pass === true ||
      acct?.hasActivePass === true,
  )

  const { bucketed, explicitHasNetPaid, hasBucketBreakdown } = normalizeClientCredits(src)
  const hasNetPaidCredits =
    explicitHasNetPaid !== null
      ? explicitHasNetPaid
      : hasBucketBreakdown
        ? bucketed.paidAvailable > 0
        : false

  // Strictly require paid credits (> 0 paidAvailable when bucketed) so free welcome bonus credits
  // can NEVER bypass free quota caps.
  const hasPaidCreditsBypass = hasBucketBreakdown
    ? hasNetPaidCredits && bucketed.paidAvailable > 0
    : hasNetPaidCredits && bucketed.available > 0

  const canBypassFreeQuota = isPaidSubscriber || hasActivePass || hasPaidCreditsBypass

  const plans = (src?.available_plans ?? src?.availablePlans ?? null) as ReadonlyArray<PlanInfo> | null
  const configuredPlans = Array.isArray(plans)
    ? plans.filter((p) => p && typeof p.id === 'string' && p.id.trim().length > 0 && p.configured !== false)
    : []
  const configuredCreditPack = configuredPlans.find((p) => isCreditsPackPlan(p)) ?? null

  const explicitTopupConfigured =
    typeof src?.topup_configured === 'boolean'
      ? src.topup_configured
      : typeof src?.topupConfigured === 'boolean'
        ? src.topupConfigured
        : null

  // Existing Lite/Pro subscribers must NEVER be blocked from repeat `credits_pack` top-ups.
  const canTopupCreditsPack =
    explicitTopupConfigured !== null
      ? explicitTopupConfigured
      : Array.isArray(plans) && plans.length > 0
        ? configuredCreditPack !== null
        : true

  const configuredSubscriptionPlans = configuredPlans.filter((p) => !isCreditsPackPlan(p))
  const proPlan =
    configuredSubscriptionPlans.find((p) => p.id.toLowerCase().includes('pro')) ??
    configuredSubscriptionPlans[0] ??
    null
  const creditPackId = configuredCreditPack?.id ?? 'credits_pack'

  let primaryUpgradeTarget: string | null = null
  if (isPaidSubscriber) {
    if (CLIENT_ENTRY_PAID_PLANS.has(effectivePlan)) {
      const higherTier = configuredSubscriptionPlans.find(
        (p) => p.id.toLowerCase() !== effectivePlan && !CLIENT_ENTRY_PAID_PLANS.has(p.id.toLowerCase()),
      )
      primaryUpgradeTarget = higherTier?.id ?? (canTopupCreditsPack ? creditPackId : null)
    } else {
      primaryUpgradeTarget = canTopupCreditsPack ? creditPackId : null
    }
  } else {
    if (proPlan) {
      primaryUpgradeTarget = proPlan.id
    } else if (Array.isArray(plans) && plans.length > 0) {
      primaryUpgradeTarget = canTopupCreditsPack ? creditPackId : null
    } else {
      primaryUpgradeTarget = 'pro'
    }
  }

  let normalizedQuota: ClientNormalizedQuota | null = null
  if (quota && typeof quota === 'object') {
    const used = toNonNegInt(quota.used) ?? 0
    const limit = toNonNegInt(quota.limit)
    const remaining =
      toNonNegInt(quota.remaining) ?? (limit !== null ? Math.max(0, limit - used) : null)
    const exhausted =
      typeof quota.exhausted === 'boolean'
        ? quota.exhausted
        : remaining !== null
          ? remaining <= 0
          : false
    normalizedQuota = {
      used,
      limit,
      remaining,
      exhausted,
      effectiveAllowed: canBypassFreeQuota || !exhausted,
    }
  }

  return {
    effectivePlan,
    isPaidSubscriber,
    hasActivePass,
    hasNetPaidCredits,
    canBypassFreeQuota,
    bucketedCredits: bucketed,
    canTopupCreditsPack,
    primaryUpgradeTarget,
    quota: normalizedQuota,
  }
}
