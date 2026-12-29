import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { billingUi } from '../index.js'
import {
  loadAuthStatus,
  mountAccountPage,
  mountBillingPage,
  mountLoginPage,
  mountNavAuth,
  mountPaddlePay,
  mountPricingPage,
  openPaddleCheckout,
  reportPaddleCheckoutError,
  resolveActivePlan,
  sanitizeErrorMessage,
  sanitizeNextPath,
  sanitizePaddleErrorCode,
  type UiElement,
  type UiFetch,
} from '../billing-ui.js'

/* ------------------------------------------------------------ fake DOM */

interface FakeEl extends UiElement {
  tag: string
  attrs: Record<string, string>
  classes: Set<string>
  children: FakeEl[]
  listeners: Record<string, Array<(ev: unknown) => unknown>>
  hiddenWrites: number
  getAttribute(name: string): string | null
  click(): Promise<void>
}

function el(
  init: {
    id?: string
    tag?: string
    text?: string
    hidden?: boolean
    dataset?: Record<string, string>
    attrs?: Record<string, string>
    children?: FakeEl[]
  } = {},
): FakeEl {
  let hidden = init.hidden ?? false
  const node: FakeEl = {
    tag: init.tag ?? 'div',
    textContent: init.text ?? '',
    disabled: false,
    value: '',
    dataset: { ...(init.dataset ?? {}) },
    attrs: { ...(init.attrs ?? {}), ...(init.id ? { id: init.id } : {}) },
    classes: new Set(),
    children: init.children ?? [],
    listeners: {},
    hiddenWrites: 0,
    get hidden() {
      return hidden
    },
    set hidden(v: boolean) {
      node.hiddenWrites++
      hidden = v
    },
    classList: {
      add: (c: string) => void node.classes.add(c),
      remove: (c: string) => void node.classes.delete(c),
    },
    setAttribute(n: string, v: string) {
      node.attrs[n] = v
    },
    removeAttribute(n: string) {
      delete node.attrs[n]
    },
    getAttribute(n: string) {
      return n in node.attrs ? node.attrs[n]! : null
    },
    querySelector(sel: string) {
      return findAll([node], sel, false)[0] ?? null
    },
    addEventListener(type: string, fn: (ev: unknown) => unknown) {
      ;(node.listeners[type] ??= []).push(fn)
    },
    appendChild(child: UiElement) {
      node.children.push(child as FakeEl)
      return child
    },
    async click() {
      await Promise.all((node.listeners.click ?? []).map((fn) => fn({ preventDefault() {} })))
    },
  } as FakeEl
  return node
}

function matches(node: FakeEl, sel: string): boolean {
  const attr = /^\[([a-z-]+)(?:="([^"]*)")?\]$/.exec(sel)
  if (attr) {
    const key = attr[1]!.replace(/^data-/, '').replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
    const val = attr[1]!.startsWith('data-') ? node.dataset?.[key] : node.attrs[attr[1]!]
    return val !== undefined && (attr[2] === undefined || val === attr[2])
  }
  return node.tag === sel
}

function findAll(roots: FakeEl[], sel: string, includeRoots = true): FakeEl[] {
  const out: FakeEl[] = []
  const walk = (n: FakeEl, isRoot: boolean) => {
    if ((!isRoot || includeRoots) && matches(n, sel)) out.push(n)
    for (const c of n.children) walk(c, false)
  }
  for (const r of roots) walk(r, true)
  return out
}

function doc(nodes: FakeEl[]) {
  return {
    getElementById: (id: string) => findAll(nodes, `[id="${id}"]`)[0] ?? null,
    querySelectorAll: (sel: string) => findAll(nodes, sel),
    createElement: (tag: string) => el({ tag }),
    head: el({ tag: 'head' }),
  }
}

function win(search = '') {
  const assigned: string[] = []
  return {
    assigned,
    location: { origin: 'https://demo.example.com', search, assign: (u: string) => void assigned.push(u) },
  } as {
    assigned: string[]
    location: { origin: string; search: string; assign(u: string): void }
    Paddle?: Record<string, unknown>
  }
}

function fetchMock(routes: Record<string, unknown | ((init?: Record<string, unknown>) => unknown)>) {
  const calls: Array<{ url: string; init?: Record<string, unknown> }> = []
  const fn: UiFetch = async (url, init) => {
    calls.push({ url, init })
    const route = routes[url]
    if (route === undefined) return { ok: false, status: 404, json: async () => ({}) }
    const body = typeof route === 'function' ? (route as (i?: unknown) => unknown)(init) : route
    const status = (body as { __status?: number })?.__status ?? 200
    return { ok: status < 400, status, json: async () => body }
  }
  return Object.assign(fn, { calls })
}

const PLANS = [
  { id: 'pro_monthly', label: 'Merchant Pro Monthly', configured: true, mode: 'sandbox' },
  { id: 'lifetime', label: 'Founder Lifetime Pass', configured: true, mode: 'sandbox' },
]

function billingDom() {
  const card = (plan: string, title: string, cta: string) =>
    el({
      dataset: { planCard: plan },
      children: [
        el({ tag: 'span', dataset: { planBadge: plan }, hidden: true, text: 'Not configured' }),
        el({ tag: 'h2', text: title }),
        el({ tag: 'button', dataset: { checkoutPlan: plan }, text: cta }),
      ],
    })
  const monthly = card('pro_monthly', 'Pro Monthly', 'Upgrade to Pro Monthly')
  const lifetime = card('lifetime', 'Lifetime Pass', 'Buy Lifetime Pass')
  const nodes = [
    el({ id: 'billing-message', hidden: true }),
    el({ id: 'billing-current-plan', text: 'Loading…' }),
    el({ id: 'billing-env-badge' }),
    el({ id: 'billing-guest-prompt', hidden: true }),
    el({ id: 'sandbox-rehearsal', hidden: true }),
    el({ id: 'sandbox-activate-btn' }),
    el({ id: 'sandbox-refund-btn' }),
    el({ id: 'nav-pro-badge', hidden: true }),
    el({ id: 'nav-upgrade-link' }),
    monthly,
    lifetime,
  ]
  const q = (n: FakeEl, s: string) => n.querySelector!(s) as FakeEl
  return {
    document: doc(nodes),
    byId: (id: string) => doc(nodes).getElementById(id) as FakeEl,
    monthly,
    lifetime,
    monthlyBtn: q(monthly, 'button'),
    lifetimeBtn: q(lifetime, 'button'),
    monthlyTitle: q(monthly, 'h2'),
    lifetimeTitle: q(lifetime, 'h2'),
    lifetimeBadge: q(lifetime, '[data-plan-badge="lifetime"]'),
  }
}

/* ---------------------------------------------------------------- tests */

describe('billing-ui: billing page', () => {
  it('keeps unconfigured plans in layout (CLS-safe): never hides cards, disabled Coming Soon', async () => {
    const dom = billingDom()
    const fetch = fetchMock({
      '/api/auth/status': {
        authenticated: true,
        pro: false,
        environment: 'sandbox',
        paddle: true,
        available_plans: [PLANS[0], { id: 'lifetime', label: 'Lifetime Pass', configured: false, mode: 'unconfigured' }],
      },
    })
    await mountBillingPage({ document: dom.document, window: win(), fetch }).ready
    expect(dom.lifetime.hiddenWrites).toBe(0)
    expect(dom.monthly.hiddenWrites).toBe(0)
    expect(dom.lifetime.hidden).toBe(false)
    expect(dom.lifetime.dataset?.planState).toBe('unconfigured')
    expect(dom.lifetime.classes.has('plan-card-muted')).toBe(true)
    expect(dom.lifetimeBadge.hidden).toBe(false)
    expect(dom.lifetimeBadge.textContent).toBe('Coming Soon')
    expect(dom.lifetimeBtn.disabled).toBe(true)
    expect(dom.lifetimeBtn.getAttribute('aria-disabled')).toBe('true')
    expect(dom.lifetimeBtn.textContent).toBe('Coming Soon')
    expect(dom.monthlyBtn.disabled).toBe(false)
    expect(dom.monthlyBtn.getAttribute('aria-disabled')).toBeNull()
    expect(dom.monthly.dataset?.planState).toBe('sandbox')
  })

  it.each([
    ['free', { pro: false, active_plan: null }, 'Current plan: Free', ['Upgrade to Pro Monthly', false], ['Buy Lifetime Pass', false]],
    ['pro monthly', { pro: true, active_plan: 'pro_monthly' }, 'Current plan: Merchant Pro Monthly (Active)', ['Current Plan', true], ['Included in your Pro', true]],
    ['lifetime', { pro: true, active_plan: 'lifetime' }, 'Current plan: Founder Lifetime Pass (Active)', ['Included in your Pro', true], ['Current Plan', true]],
    ['pro unknown plan', { pro: true, active_plan: null }, 'Current plan: PRO (Active)', ['Included in your Pro', true], ['Included in your Pro', true]],
  ] as const)('labels the active plan from server data: %s', async (_name, extra, statusText, monthly, lifetime) => {
    const dom = billingDom()
    const fetch = fetchMock({
      '/api/auth/status': { authenticated: true, environment: 'sandbox', paddle: true, available_plans: PLANS, ...extra },
    })
    await mountBillingPage({ document: dom.document, window: win(), fetch }).ready
    expect(dom.byId('billing-current-plan').textContent).toBe(statusText)
    expect(dom.monthlyTitle.textContent).toBe('Merchant Pro Monthly')
    expect(dom.lifetimeTitle.textContent).toBe('Founder Lifetime Pass')
    expect([dom.monthlyBtn.textContent, dom.monthlyBtn.disabled]).toEqual(monthly)
    expect([dom.lifetimeBtn.textContent, dom.lifetimeBtn.disabled]).toEqual(lifetime)
    expect(dom.byId('nav-pro-badge').hidden).toBe(!extra.pro)
  })

  it('falls back to /api/billing/config for plan labels when auth status omits them', async () => {
    const dom = billingDom()
    const fetch = fetchMock({
      '/api/auth/status': { authenticated: true, pro: true, active_plan: 'lifetime', environment: 'production', paddle: true },
      '/api/billing/config': { available_plans: PLANS, paddle: true, paddle_env: 'production' },
    })
    await mountBillingPage({ document: dom.document, window: win(), fetch }).ready
    expect(dom.byId('billing-current-plan').textContent).toBe('Current plan: Founder Lifetime Pass (Active)')
    expect(dom.byId('billing-env-badge').textContent).toBe('Live')
    expect(fetch.calls.map((c) => c.url)).toEqual(['/api/auth/status', '/api/billing/config'])
  })

  it('checkout click redirects guests to login and signed-in users to the server checkout url; errors are sanitized', async () => {
    const guestDom = billingDom()
    const guestWin = win()
    const guest = mountBillingPage({
      document: guestDom.document,
      window: guestWin,
      fetch: fetchMock({ '/api/auth/status': { authenticated: false, available_plans: PLANS } }),
    })
    await guest.ready
    expect(guestDom.byId('billing-guest-prompt').hidden).toBe(false)
    await guestDom.monthlyBtn.click()
    expect(guestWin.assigned).toEqual(['/login?next=%2Fbilling'])

    const dom = billingDom()
    const w = win()
    const okFetch = fetchMock({
      '/api/auth/status': { authenticated: true, pro: false, environment: 'production', paddle: true, available_plans: PLANS },
      '/api/billing/checkout': { url: 'https://demo.example.com/api/billing/pay?_ptxn=txn_01abc', transaction_id: 'txn_01abc' },
    })
    await mountBillingPage({ document: dom.document, window: w, fetch: okFetch }).ready
    await dom.lifetimeBtn.click()
    expect(JSON.parse(String(okFetch.calls[1]!.init!.body))).toEqual({ plan: 'lifetime' })
    expect(w.assigned).toEqual(['https://demo.example.com/api/billing/pay?_ptxn=txn_01abc'])

    const errDom = billingDom()
    const errWin = win()
    await mountBillingPage({
      document: errDom.document,
      window: errWin,
      fetch: fetchMock({
        '/api/auth/status': { authenticated: true, pro: false, environment: 'production', paddle: true, available_plans: PLANS },
        '/api/billing/checkout': {
          __status: 502,
          error: 'Paddle rejected key pdl_live_apikey_SECRET123 <script>',
          paddle_error_code: 'transaction_price_not_found',
          url: 'javascript:alert(1)',
        },
      }),
    }).ready
    await errDom.monthlyBtn.click()
    const msg = errDom.byId('billing-message')
    expect(errWin.assigned).toEqual([])
    expect(msg.hidden).toBe(false)
    expect(msg.dataset?.tone).toBe('error')
    expect(msg.textContent).toContain('(transaction_price_not_found)')
    expect(msg.textContent).not.toContain('SECRET123')
    expect(errDom.monthlyBtn.disabled).toBe(false)
  })
})

describe('billing-ui: pricing / nav / login / account', () => {
  it('pricing page disables unconfigured CTA in place and drops its href', async () => {
    const cta = el({ tag: 'a', dataset: { pricingCta: 'lifetime' }, attrs: { href: '/billing?plan=lifetime' }, text: 'Buy' })
    const okCta = el({ tag: 'a', dataset: { pricingCta: 'pro_monthly' }, attrs: { href: '/billing?plan=pro_monthly' } })
    const card = el({ dataset: { planCard: 'lifetime' }, children: [el({ dataset: { planBadge: 'lifetime' }, hidden: true }), cta] })
    const okCard = el({ dataset: { planCard: 'pro_monthly' }, children: [okCta] })
    await mountPricingPage({
      document: doc([okCard, card]),
      fetch: fetchMock({
        '/api/auth/status': {
          available_plans: [PLANS[0], { id: 'lifetime', label: 'Lifetime Pass', configured: false, mode: 'unconfigured' }],
        },
      }),
    })
    expect(card.hiddenWrites).toBe(0)
    expect(cta.disabled).toBe(true)
    expect(cta.getAttribute('href')).toBeNull()
    expect(cta.classes.has('cta-disabled')).toBe(true)
    expect(cta.textContent).toBe('Coming Soon')
    expect(okCta.getAttribute('href')).toBe('/billing?plan=pro_monthly')
  })

  it('nav + page mounts share one /api/auth/status request', async () => {
    const nodes = [
      el({ id: 'nav-auth-guest' }),
      el({ id: 'nav-auth-member', hidden: true }),
      el({ id: 'nav-user-name', text: 'Account' }),
      el({ id: 'nav-pro-badge', hidden: true }),
      el({ id: 'nav-upgrade-link' }),
    ]
    const fetch = fetchMock({
      '/api/auth/status': { authenticated: true, pro: true, account: { display_name: 'Ada', pro: true }, available_plans: PLANS },
    })
    const d = doc(nodes)
    await Promise.all([mountNavAuth({ document: d, fetch }), loadAuthStatus({ fetch })])
    expect(fetch.calls).toHaveLength(1)
    expect(nodes[0]!.hidden).toBe(true)
    expect(nodes[1]!.hidden).toBe(false)
    expect(nodes[2]!.textContent).toBe('Ada')
    expect(nodes[3]!.hidden).toBe(false)
    expect(nodes[4]!.hidden).toBe(true)
  })

  it('nav auth avoids Sign In flash via synchronous cache hydration, pending state, reconciliation, and sign-out clear', async () => {
    const store = new Map<string, string>()
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    }

    // 1. Uncached first landing (e.g. post-OAuth redirect): stays pending until fetch resolves
    const guest1 = el({ id: 'nav-auth-guest' })
    const member1 = el({ id: 'nav-auth-member', hidden: true })
    const name1 = el({ id: 'nav-user-name', text: 'Account' })
    const pro1 = el({ id: 'nav-pro-badge', hidden: true })
    const upg1 = el({ id: 'nav-upgrade-link' })
    const wrap1 = el({ dataset: { navAuth: '', authState: 'pending' }, attrs: { 'data-auth-state': 'pending' }, children: [guest1, member1, name1, pro1, upg1] })
    let resolveAuth1!: (v: unknown) => void
    const deferredFetch1: UiFetch = () =>
      new Promise((resolve) => {
        resolveAuth1 = (body) => resolve({ ok: true, status: 200, json: async () => body })
      })
    const w1 = { ...win(), localStorage: storage }
    const p1 = mountNavAuth({ document: doc([wrap1]), window: w1, fetch: deferredFetch1 })
    expect(wrap1.getAttribute('data-auth-state')).toBe('pending')
    resolveAuth1({ authenticated: true, pro: true, account: { display_name: 'Grace', pro: true }, available_plans: PLANS })
    await p1
    expect(wrap1.getAttribute('data-auth-state')).toBe('ready')
    expect(guest1.hidden).toBe(true)
    expect(member1.hidden).toBe(false)
    expect(name1.textContent).toBe('Grace')
    expect(store.get('aisaas_nav_auth_v1')).toContain('Grace')

    // 2. Subsequent navigation with warm cache: synchronously renders member & marks ready BEFORE fetch settles,
    //    then reconciles back to guest and clears cache if live session expired.
    const guest2 = el({ id: 'nav-auth-guest' })
    const member2 = el({ id: 'nav-auth-member', hidden: true })
    const name2 = el({ id: 'nav-user-name', text: 'Account' })
    const pro2 = el({ id: 'nav-pro-badge', hidden: true })
    const upg2 = el({ id: 'nav-upgrade-link' })
    const wrap2 = el({ dataset: { navAuth: '', authState: 'pending' }, attrs: { 'data-auth-state': 'pending' }, children: [guest2, member2, name2, pro2, upg2] })
    let resolveAuth2!: (v: unknown) => void
    const deferredFetch2: UiFetch = () =>
      new Promise((resolve) => {
        resolveAuth2 = (body) => resolve({ ok: true, status: 200, json: async () => body })
      })
    const p2 = mountNavAuth({ document: doc([wrap2]), window: w1, fetch: deferredFetch2 })
    // Immediately hydrated before fetch resolves:
    expect(wrap2.getAttribute('data-auth-state')).toBe('ready')
    expect(guest2.hidden).toBe(true)
    expect(member2.hidden).toBe(false)
    expect(name2.textContent).toBe('Grace')
    expect(pro2.hidden).toBe(false)
    expect(upg2.hidden).toBe(true)
    // Live revalidation reports signed out -> reverts cleanly and clears cache
    resolveAuth2({ authenticated: false, available_plans: PLANS })
    await p2
    expect(guest2.hidden).toBe(false)
    expect(member2.hidden).toBe(true)
    expect(store.has('aisaas_nav_auth_v1')).toBe(false)

    // 3. Sign out clears cached nav auth immediately
    store.set('aisaas_nav_auth_v1', JSON.stringify({ authenticated: true, displayName: 'Grace', isPro: true, ts: Date.now() }))
    const signOutBtn = el({ id: 'sign-out-btn', tag: 'button' })
    const acctWin = { ...win(), localStorage: storage }
    await mountAccountPage({
      document: doc([el({ id: 'account-loading' }), el({ id: 'account-guest', hidden: true }), el({ id: 'account-member', hidden: true }), signOutBtn]),
      window: acctWin,
      fetch: fetchMock({
        '/api/auth/status': { authenticated: true, pro: false, available_plans: PLANS },
        '/api/account/me': { pro: false, profile: { email: 'g@e.co', display_name: 'Grace' }, orders: [] },
        '/api/auth/logout': { ok: true },
      }),
    })
    await signOutBtn.click()
    expect(store.has('aisaas_nav_auth_v1')).toBe(false)
    expect(acctWin.assigned).toEqual(['/login'])

    // 4. First load after OAuth redirect with empty localStorage but mp_ui hint cookie
    const guest4 = el({ id: 'nav-auth-guest' })
    const member4 = el({ id: 'nav-auth-member', hidden: true })
    const name4 = el({ id: 'nav-user-name', text: 'Account' })
    const pro4 = el({ id: 'nav-pro-badge', hidden: true })
    const upg4 = el({ id: 'nav-upgrade-link' })
    const wrap4 = el({ dataset: { navAuth: '', authState: 'pending' }, attrs: { 'data-auth-state': 'pending' }, children: [guest4, member4, name4, pro4, upg4] })
    const pricingGuestCta = el({ tag: 'a', dataset: { pricingGuestCta: '' } })
    const d4 = {
      ...doc([wrap4, pricingGuestCta]),
      cookie: `mp_ui=${encodeURIComponent(JSON.stringify({ n: 'Linus', p: 1 }))}`,
    }
    let resolveAuth4!: (v: unknown) => void
    const deferredFetch4: UiFetch = () =>
      new Promise((resolve) => {
        resolveAuth4 = (body) => resolve({ ok: true, status: 200, json: async () => body })
      })
    const pNav4 = mountNavAuth({ document: d4, window: win(), fetch: deferredFetch4 })
    const pPrice4 = mountPricingPage({ document: d4, window: win(), fetch: deferredFetch4 })
    expect(wrap4.getAttribute('data-auth-state')).toBe('ready')
    expect(guest4.hidden).toBe(true)
    expect(member4.hidden).toBe(false)
    expect(name4.textContent).toBe('Linus')
    expect(pro4.hidden).toBe(false)
    expect(pricingGuestCta.hidden).toBe(true)
    resolveAuth4({ authenticated: true, pro: true, account: { display_name: 'Linus', pro: true }, available_plans: PLANS })
    await Promise.all([pNav4, pPrice4])
    expect(pricingGuestCta.hidden).toBe(true)
  })

  it('login page sanitizes ?next and flags unconfigured OAuth', async () => {
    const btn = el({ id: 'google-signin-btn', tag: 'a' })
    const link = el({ id: 'continue-account-link', tag: 'a' })
    const banner = el({ id: 'oauth-setup-banner', hidden: true })
    const status = el({ id: 'login-status' })
    const w = { ...win('?next=//evil.example'), localStorage: { getItem: () => '123e4567-e89b-12d3-a456-426614174000' } }
    await mountLoginPage({
      document: doc([btn, link, banner, status]),
      window: w,
      fetch: fetchMock({ '/api/auth/status': { authenticated: false, google_oauth_configured: false } }),
    })
    expect(link.getAttribute('href')).toBe('/account')
    expect(btn.getAttribute('href')).toBe('/api/auth/google?next=%2Faccount&visitor=123e4567-e89b-12d3-a456-426614174000')
    expect(banner.hidden).toBe(false)
    expect(btn.dataset?.unconfigured).toBe('true')
    let prevented = false
    await Promise.all((btn.listeners.click ?? []).map((fn) => fn({ preventDefault: () => (prevented = true) })))
    expect(prevented).toBe(true)
    expect(status.textContent).toContain('GOOGLE_CLIENT_ID')
    expect(sanitizeNextPath('/billing?x=1')).toBe('/billing?x=1')
    expect(sanitizeNextPath('https://evil')).toBe('/account')
    expect(sanitizeNextPath('/\t/evil.example')).toBe('/account')
    expect(sanitizeNextPath('/foo\u0000bar')).toBe('/account')
    expect(sanitizeNextPath('/foo\u007fbar')).toBe('/account')
    expect(sanitizeNextPath('/LOGIN?next=%2Fbilling')).toBe('/account')
    expect(sanitizeNextPath('/./login')).toBe('/account')
    expect(sanitizeNextPath('/login-help')).toBe('/login-help')
  })

  it('account page labels orders and plan badge from available_plans', async () => {
    const tbody = el({ id: 'orders-tbody', tag: 'tbody' })
    const badge = el({ id: 'account-plan-badge' })
    const nodes = [el({ id: 'account-loading' }), el({ id: 'account-guest', hidden: true }), el({ id: 'account-member', hidden: true }), badge, tbody]
    const fetch = fetchMock({
      '/api/auth/status': { authenticated: true, pro: true, available_plans: PLANS },
      '/api/account/me': {
        pro: true,
        active_plan: 'lifetime',
        profile: { email: 'a@b.c' },
        orders: [{ id: 'ord_1', plan: 'pro_pack', amount_cents: 4900, currency: 'usd', status: 'paid', created_at: 0 }],
      },
    })
    await mountAccountPage({ document: doc(nodes), fetch })
    expect(badge.textContent).toBe('Founder Lifetime Pass')
    expect(badge.dataset?.tier).toBe('pro')
    expect(nodes[2]!.hidden).toBe(false)
    expect(tbody.children[0]!.children.map((td) => td.textContent)).toEqual([
      'ord_1', 'Founder Lifetime Pass', 'paddle', '$49.00', 'paid', '—',
    ])
  })

  it('account page never calls /api/account/me for guests', async () => {
    const fetch = fetchMock({ '/api/auth/status': { authenticated: false } })
    const guest = el({ id: 'account-guest', hidden: true })
    await mountAccountPage({ document: doc([el({ id: 'account-loading' }), guest]), fetch })
    expect(guest.hidden).toBe(false)
    expect(fetch.calls.map((c) => c.url)).not.toContain('/api/account/me')
  })
})

describe('billing-ui: Paddle checkout', () => {
  function payRoot(dataset: Record<string, string>) {
    const status = el({ tag: 'p', dataset: { paddleStatus: '' }, text: 'Paddle checkout is opening automatically.' })
    const root = el({ id: 'paddle-pay', dataset, children: [status] })
    return { root, status, document: doc([root]) }
  }

  it('checkout_url_fallback opens Paddle.Checkout.open({ transactionId }) even with ?_ptxn', async () => {
    const { document } = payRoot({
      clientToken: 'test_client_tok_777',
      transactionId: 'txn_01sbxfallback',
      paddleEnv: 'sandbox',
      successUrl: 'https://demo.example.com/account',
      checkoutUrlFallback: 'true',
      checkoutUrl: 'https://sandbox-buy.paddle.com/checkout?_ptxn=txn_01sbxfallback',
    })
    const w = win('?_ptxn=txn_01sbxfallback&fallback=1')
    const envSet: string[] = []
    const inits: Array<Record<string, unknown>> = []
    const opens: unknown[] = []
    w.Paddle = {
      Environment: { set: (e: string) => envSet.push(e) },
      Initialize: (cfg: Record<string, unknown>) => inits.push(cfg),
      Checkout: { open: (a: unknown) => opens.push(a) },
    }
    const result = await mountPaddlePay({ document, window: w })
    expect(envSet).toEqual(['sandbox'])
    expect(inits[0]).toMatchObject({ token: 'test_client_tok_777', checkout: { settings: { successUrl: 'https://demo.example.com/account' } } })
    expect(opens).toEqual([{ transactionId: 'txn_01sbxfallback' }])
    expect(result).toMatchObject({ ok: true, mode: 'paddle_js_open', checkout_url_fallback: true })
    expect(w.assigned).toEqual([])
  })

  it('without fallback and with ?_ptxn lets Paddle.js auto-open (no double open)', () => {
    const w = win('?_ptxn=txn_01a')
    const opens: unknown[] = []
    w.Paddle = { Checkout: { open: (a: unknown) => opens.push(a) } }
    const r = openPaddleCheckout({ transaction_id: 'txn_01a', checkout_url_fallback: false }, { window: w, document: doc([]) })
    expect(r.mode).toBe('paddle_js_ptxn')
    expect(opens).toEqual([])
  })

  it('redirects to checkout_url when Paddle.js is missing (no Paddle.js fetch needed)', async () => {
    const { document } = payRoot({
      clientToken: 'test_client_tok_777',
      transactionId: 'txn_01sbxfallback',
      paddleEnv: 'sandbox',
      checkoutUrlFallback: 'true',
      checkoutUrl: 'https://sandbox-buy.paddle.com/checkout?_ptxn=txn_01sbxfallback',
    })
    const w = win('?_ptxn=txn_01sbxfallback&fallback=1')
    const result = await mountPaddlePay({ document, window: w })
    expect(w.assigned).toEqual(['https://sandbox-buy.paddle.com/checkout?_ptxn=txn_01sbxfallback'])
    expect(result?.mode).toBe('redirect')
    expect(document.head.children).toHaveLength(0)
  })

  it('loads Paddle.js on demand when absent and no redirect fallback exists', async () => {
    const { document } = payRoot({ clientToken: 'live_tok_12345678', transactionId: 'txn_01x', paddleEnv: 'production' })
    const w = win('?_ptxn=txn_01x')
    const pending = mountPaddlePay({ document, window: w, timeoutMs: 1000 })
    const script = document.head.children[0] as FakeEl & { src?: string; onload?: () => void }
    expect(script.tag).toBe('script')
    expect(script.src).toBe('https://cdn.paddle.com/paddle/v2/paddle.js')
    const inits: unknown[] = []
    w.Paddle = { Initialize: (c: unknown) => inits.push(c), Checkout: { open: vi.fn() } }
    script.onload!()
    const result = await pending
    expect(inits).toHaveLength(1)
    expect(result?.mode).toBe('paddle_js_ptxn')
  })

  it('surfaces sanitized paddle_error_code and strips secret-like codes', async () => {
    const consoleErrors: unknown[][] = []
    const c = { error: (...a: unknown[]) => consoleErrors.push(a) }
    const { root, status, document } = payRoot({})
    const r = reportPaddleCheckoutError(
      { error: 'Could not start Paddle checkout', paddle_status: 400, paddle_error_code: 'transaction_price_not_found' },
      root,
      { document, console: c },
    )
    expect(r).toMatchObject({ ok: false, paddle_status: 400, paddle_error_code: 'transaction_price_not_found' })
    expect(status.textContent).toBe('Could not start Paddle checkout (transaction_price_not_found)')
    expect(status.getAttribute('role')).toBe('alert')
    expect(consoleErrors[0]![1]).toEqual({ paddle_status: 400, paddle_error_code: 'transaction_price_not_found' })

    const secret = reportPaddleCheckoutError(
      { error: 'Could not start Paddle checkout', paddle_status: 403, paddle_error_code: 'pdl_sdbx_apikey_leaked_123' },
      root,
      { document, console: c },
    )
    expect(secret.paddle_error_code).toBeNull()
    expect(status.textContent).not.toContain('pdl_sdbx_apikey_leaked_123')

    // Server-rendered error attributes on /api/billing/pay go through the same sanitizer
    const pay = payRoot({ paddleErrorCode: 'whsec_abc', paddleErrorMessage: 'Denied', paddleStatus: '401' })
    const payResult = await mountPaddlePay({ document: pay.document, window: win(), console: c })
    expect(payResult).toMatchObject({ ok: false, paddle_error_code: null, paddle_status: 401, message: 'Denied' })

    expect(sanitizePaddleErrorCode('bad code with spaces')).toBe('')
    expect(sanitizeErrorMessage('key sk_live_abcdef and\nnewline', 'x')).toBe('key [redacted] and newline')
  })
})

describe('billing-ui: resolveActivePlan & standalone contract', () => {
  it('prefers explicit active_plan, then active subscription, then paid order; null when unknown', () => {
    expect(resolveActivePlan({ active_plan: ' lifetime ' })).toBe('lifetime')
    expect(resolveActivePlan({ subscription: { plan: 'pro_monthly', status: 'trialing' } })).toBe('pro_monthly')
    expect(resolveActivePlan({ subscription: { plan: 'pro_monthly', status: 'canceled' }, orders: [{ plan: 'lifetime', status: 'paid' }] })).toBe('lifetime')
    expect(resolveActivePlan({ pro: true })).toBeNull()
  })

  it('re-exports public API from @aisaaskit/kit barrel and stays self-contained (zero runtime imports)', () => {
    expect(typeof billingUi.mountBillingPage).toBe('function')
    expect(typeof billingUi.mountPricingPage).toBe('function')
    expect(typeof billingUi.mountAccountPage).toBe('function')
    expect(typeof billingUi.mountLoginPage).toBe('function')
    expect(typeof billingUi.mountNavAuth).toBe('function')
    expect(typeof billingUi.openPaddleCheckout).toBe('function')
    expect(typeof billingUi.mountPaddlePay).toBe('function')
    expect(typeof billingUi.loadPaddleJs).toBe('function')

    const src = readFileSync(fileURLToPath(new URL('../billing-ui.ts', import.meta.url)), 'utf8')
    expect(src).not.toMatch(/^\s*import\s+/m)
    expect(src).not.toMatch(/\brequire\s*\(/)
  })

  it('resolves legacy pro_pack alias on billing page and falls back to status.active_plan on account page', async () => {
    const dom = billingDom()
    await mountBillingPage({
      document: dom.document,
      window: win(),
      fetch: fetchMock({
        '/api/auth/status': { authenticated: true, pro: true, active_plan: 'pro_pack', available_plans: PLANS },
      }),
    }).ready
    expect(dom.byId('billing-current-plan').textContent).toBe('Current plan: Founder Lifetime Pass (Active)')

    const badge = el({ id: 'account-plan-badge' })
    const nodes = [el({ id: 'account-loading' }), el({ id: 'account-guest', hidden: true }), el({ id: 'account-member', hidden: true }), badge]
    await mountAccountPage({
      document: doc(nodes),
      fetch: fetchMock({
        '/api/auth/status': { authenticated: true, pro: true, active_plan: 'pro_monthly', available_plans: PLANS },
        '/api/account/me': { pro: true, profile: { email: 'x@y.z' }, orders: [] },
      }),
    })
    expect(badge.textContent).toBe('Merchant Pro Monthly')
  })
})
