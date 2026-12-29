import { useEffect, useState } from 'react'
import { Check } from 'lucide-react'
import { Badge } from '../components/ui/badge'
import { Button, buttonClasses } from '../components/ui/button'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '../components/ui/card'
import { useAuth, type PlanInfo } from '../lib/auth'
import {
  getBillingPlanCtaState,
  isIncludedInActivePlan,
  isPlanCheckoutBlocked,
  isRepeatablePlan,
} from '../lib/billing-plan-state'
import { cn } from '../lib/cn'
import { Link, useRouter } from '../lib/router'
import { getTrackerRequestHeaders } from '../lib/tracker'
import { formatPlanPrice, PRICING_PLANS } from '../../../shared/pricing'

function normalizeQueryPlan(
  raw: string | null,
  extraPlanIds?: ReadonlySet<string>,
): string | null {
  const normalized = (raw ?? '').trim().toLowerCase()
  if (!normalized) return null
  if (normalized === 'pro_monthly' || normalized === 'pro' || normalized === 'monthly') {
    return 'pro_monthly'
  }
  if (
    normalized === 'lifetime' ||
    normalized === 'pass' ||
    normalized === 'pro_pack' ||
    normalized === 'one_time'
  ) {
    return 'lifetime'
  }
  if (extraPlanIds && extraPlanIds.has(normalized)) {
    return normalized
  }
  return null
}

export function sanitizeReturnTo(raw: string | null): string | null {
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return null
  const trimmed = raw.trim()
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\')
  ) {
    return null
  }
  const lower = trimmed.toLowerCase()
  if (
    lower === '/login' ||
    lower.startsWith('/login?') ||
    lower.startsWith('/login/') ||
    lower.startsWith('/login#')
  ) {
    return null
  }
  try {
    const parsed = new URL(trimmed, 'https://a.invalid')
    if (parsed.origin !== 'https://a.invalid') return null
    const parsedPath = parsed.pathname.toLowerCase()
    if (parsedPath === '/login' || parsedPath.startsWith('/login/')) return null
  } catch {
    return null
  }
  return trimmed
}

export function buildBillingLoginHref(
  requestedPlan: string | null,
  rawReturnTo: string | null,
): string {
  const nextParams = new URLSearchParams()
  if (requestedPlan) nextParams.set('plan', requestedPlan)
  const safeReturnTo = sanitizeReturnTo(rawReturnTo)
  if (safeReturnTo) nextParams.set('returnTo', safeReturnTo)
  const nextQuery = nextParams.toString()
  const nextPath = nextQuery ? `/billing?${nextQuery}` : '/billing'
  return `/login?next=${encodeURIComponent(nextPath)}`
}

export function BillingPage() {
  const { search } = useRouter()
  const {
    status,
    authenticated,
    pro,
    activePlan,
    environment,
    availablePlans,
    loading,
    refresh,
  } = useAuth()
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => {
    setHydrated(true)
  }, [])
  const [fallbackPlans, setFallbackPlans] = useState<PlanInfo[]>([])
  const [busyPlan, setBusyPlan] = useState<string | null>(null)
  const [rehearsalBusy, setRehearsalBusy] = useState(false)
  const [message, setMessage] = useState<{ text: string; tone: 'info' | 'success' | 'error' } | null>(
    null,
  )

  useEffect(() => {
    if (availablePlans.length > 0) return
    let cancelled = false
    fetch('/api/billing/config', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { available_plans?: PlanInfo[] } | null) => {
        if (!cancelled && Array.isArray(data?.available_plans)) {
          setFallbackPlans(data.available_plans)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [availablePlans.length])

  const plans = availablePlans.length > 0 ? availablePlans : fallbackPlans
  const extraPlans = plans.filter((p) => p.id !== 'pro_monthly' && p.id !== 'lifetime')
  const extraPlanIds = new Set(extraPlans.map((p) => p.id.toLowerCase()))
  // Gate query-string-derived highlight/badge/login-link state behind client hydration so initial
  // hydrateRoot() on /billing?plan=* matches prerendered dist/billing/index.html (search === '').
  const searchParams = hydrated ? new URLSearchParams(search) : null
  const requestedPlan = searchParams
    ? normalizeQueryPlan(searchParams.get('plan'), extraPlanIds)
    : null
  const safeReturnTo = searchParams ? sanitizeReturnTo(searchParams.get('returnTo')) : null
  const guestLoginHref = buildBillingLoginHref(requestedPlan, safeReturnTo)
  const findPlan = (id: string) => plans.find((p) => p.id === id)
  const isConfigured = (plan: PlanInfo | undefined) =>
    plans.length === 0 ? true : Boolean(plan?.configured)

  const monthlyPlan = findPlan('pro_monthly')
  const lifetimePlan = findPlan('lifetime')
  const monthlyConfigured = isConfigured(monthlyPlan)
  const lifetimeConfigured = isConfigured(lifetimePlan)
  const monthlyPrice = formatPlanPrice(monthlyPlan, 'pro_monthly')
  const lifetimePrice = formatPlanPrice(lifetimePlan, 'lifetime')
  const monthlyCta = getBillingPlanCtaState({
    planId: 'pro_monthly',
    plan: monthlyPlan,
    configured: monthlyConfigured,
    pro,
    activePlan,
    busyPlan,
    defaultLabel: 'Upgrade to Pro Monthly',
  })
  const lifetimeCta = getBillingPlanCtaState({
    planId: 'lifetime',
    plan: lifetimePlan,
    configured: lifetimeConfigured,
    pro,
    activePlan,
    busyPlan,
    defaultLabel: 'Buy Lifetime Pass',
  })

  const monthlyIncludedInActive = isIncludedInActivePlan(
    pro,
    activePlan,
    'pro_monthly',
    monthlyPlan,
  )
  const monthlySelected = requestedPlan === 'pro_monthly' && !monthlyCta.checkoutBlocked
  const lifetimeSelected = requestedPlan === 'lifetime' && !lifetimeCta.checkoutBlocked

  const startCheckout = async (planId: string) => {
    if (loading) return
    const targetPlan = findPlan(planId)
    if (isPlanCheckoutBlocked(pro, activePlan, planId, targetPlan)) {
      setMessage({
        text: isIncludedInActivePlan(pro, activePlan, planId, targetPlan)
          ? 'Your Lifetime Pass already includes all Pro Monthly features. Manage your plan in Account Center.'
          : 'This plan is already active on your account. Manage it in Account Center.',
        tone: 'info',
      })
      return
    }
    setBusyPlan(planId)
    setMessage(null)
    try {
      const res = await fetch('/api/billing/checkout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getTrackerRequestHeaders(),
        },
        credentials: 'same-origin',
        body: JSON.stringify({ plan: planId }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        url?: string
        error?: string
        message?: string
      }
      if (res.status === 401) {
        window.location.assign(buildBillingLoginHref(planId, safeReturnTo))
        return
      }
      if (!res.ok || !data.url) {
        setMessage({
          text: data.message || data.error || `Checkout failed (HTTP ${res.status}).`,
          tone: 'error',
        })
        return
      }
      window.location.assign(data.url)
    } catch {
      setMessage({ text: 'Network error starting checkout.', tone: 'error' })
    } finally {
      setBusyPlan(null)
    }
  }

  const runSandboxRehearsal = async (action: 'activate' | 'refund') => {
    setRehearsalBusy(true)
    setMessage(null)
    try {
      const endpoint =
        action === 'activate'
          ? '/api/billing/sandbox-activate'
          : '/api/billing/sandbox-refund'
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getTrackerRequestHeaders(),
        },
        credentials: 'same-origin',
        body:
          action === 'activate'
            ? JSON.stringify({
                plan:
                  requestedPlan === 'pro_monthly' || requestedPlan === 'lifetime'
                    ? requestedPlan
                    : 'pro_monthly',
              })
            : JSON.stringify({}),
      })
      const data = (await res.json().catch(() => ({}))) as {
        pro?: boolean
        error?: string
        message?: string
      }
      if (!res.ok) {
        setMessage({
          text: data.message || data.error || `Sandbox rehearsal failed (HTTP ${res.status}).`,
          tone: 'error',
        })
        return
      }
      await refresh()
      setMessage({
        text:
          action === 'activate'
            ? 'Sandbox Pro plan activated. Inspect your order in Account Center.'
            : 'Sandbox refund processed. Pro entitlement revoked.',
        tone: 'success',
      })
    } catch {
      setMessage({ text: 'Network error during sandbox rehearsal.', tone: 'error' })
    } finally {
      setRehearsalBusy(false)
    }
  }

  const envVariant = environment === 'production' ? 'success' : 'warning'
  const envBadgeLabel = loading
    ? 'Checking…'
    : environment === 'production'
      ? 'Paddle Secure Checkout'
      : environment.toUpperCase()
  const showRehearsal = !loading && status !== null && environment !== 'production'

  return (
    <article className="min-h-[calc(100vh-140px)]">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 max-w-2xl">
          <h1 className="m-0 mb-2 text-3xl font-bold tracking-tight text-zinc-950">
            Billing &amp; Plans
          </h1>
          <p className="m-0 text-zinc-600">
            Upgrade your workspace for unlimited CSV exports and account history.
          </p>
        </div>
        <Badge
          id="billing-env-badge"
          data-env={environment}
          variant={envVariant}
          className="shrink-0 self-start"
        >
          {envBadgeLabel}
        </Badge>
      </header>

      <section
        id="billing-status-bar"
        className="mt-5 flex min-h-[76px] flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl border border-zinc-200 bg-white px-4 py-3 text-sm font-medium text-zinc-800 shadow-2xs sm:min-h-[46px] sm:gap-3"
      >
        <span id="billing-current-plan">
          {loading
            ? 'Loading billing status…'
            : pro
              ? `Current plan: Pro${activePlan ? ` (${activePlan})` : ''}`
              : authenticated
                ? 'Current plan: Free'
                : 'Not signed in · Free public access active'}
        </span>
        {!loading && !authenticated && (
          <span id="billing-guest-prompt" className="inline-flex flex-wrap items-center gap-1">
            <Link
              to={guestLoginHref}
              className="inline-flex min-h-[36px] items-center font-semibold text-zinc-950 underline underline-offset-4 sm:min-h-0"
            >
              Sign in with Google
            </Link>{' '}
            <span>to upgrade</span>
          </span>
        )}
      </section>

      {message && (
        <p
          id="billing-message"
          role="status"
          aria-live="polite"
          data-tone={message.tone}
          className={cn(
            'mt-4 rounded-xl border px-4 py-3 text-sm font-medium',
            message.tone === 'success' && 'border-emerald-200 bg-emerald-50 text-emerald-800',
            message.tone === 'error' && 'border-rose-200 bg-rose-50 text-rose-800',
            message.tone === 'info' && 'border-zinc-200 bg-zinc-50 text-zinc-800',
          )}
        >
          {message.text}
        </p>
      )}

      <section className="mt-6 grid grid-cols-1 gap-5 md:grid-cols-3" aria-label="Billing plans">
        <Card className="flex flex-col justify-between">
          <div>
            <CardHeader>
              <div className="mb-2 flex min-h-7 flex-wrap items-center gap-2" />
              <CardTitle>Free</CardTitle>
              <p className="mt-2 mb-1">
                <strong className="text-3xl font-bold tracking-tight text-zinc-950 tabular-nums">$0</strong>{' '}
                <span className="text-sm text-zinc-500">/ forever</span>
              </p>
              <p className="m-0 text-sm text-zinc-600">
                Full access to the public analyzer with zero login wall.
              </p>
            </CardHeader>
            <CardContent>
              <ul className="m-0 list-none space-y-2 p-0 text-sm text-zinc-700">
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Instant draft readiness score (0–100)</span>
                </li>
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Actionable structure recommendations</span>
                </li>
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>One-click summary copy</span>
                </li>
              </ul>
            </CardContent>
          </div>
          <CardFooter>
            <Link to="/" className={buttonClasses('outline', 'md', 'w-full')}>
              Use Free Tool
            </Link>
          </CardFooter>
        </Card>

        <Card
          data-plan-card="pro_monthly"
          data-plan-state={monthlyConfigured ? 'configured' : 'unconfigured'}
          data-plan-active={monthlyCta.isActive ? 'true' : undefined}
          data-plan-selected={monthlySelected ? 'true' : undefined}
          className={cn(
            'flex flex-col justify-between shadow-sm',
            requestedPlan === 'lifetime' || monthlyCta.checkoutBlocked
              ? 'border-zinc-200'
              : 'border-zinc-950',
            monthlySelected && 'ring-2 ring-zinc-950/15',
            !monthlyConfigured && 'opacity-75',
          )}
        >
          <div>
            <CardHeader>
              <div className="mb-2 flex min-h-7 flex-wrap items-center gap-2">
                <Badge variant="solid">Most Popular</Badge>
                {monthlyCta.isActive && (
                  <Badge variant="success">Current Plan</Badge>
                )}
                {monthlySelected && (
                  <Badge variant="success">Selected</Badge>
                )}
                {!monthlyConfigured && (
                  <Badge variant="outline" data-plan-badge="pro_monthly">
                    Coming Soon
                  </Badge>
                )}
              </div>
              <CardTitle>{monthlyPlan?.label || PRICING_PLANS.pro_monthly.label}</CardTitle>
              <p className="mt-2 mb-1">
                <strong className="text-3xl font-bold tracking-tight text-zinc-950 tabular-nums">
                  {monthlyPrice.price}
                </strong>{' '}
                <span className="text-sm text-zinc-500">{monthlyPrice.suffix}</span>
              </p>
              <p className="m-0 text-sm text-zinc-600">
                For creators and teams exporting recurring readiness reports.
              </p>
            </CardHeader>
            <CardContent>
              <ul className="m-0 list-none space-y-2 p-0 text-sm text-zinc-700">
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Everything in Free</span>
                </li>
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Unlimited Pro CSV report exports</span>
                </li>
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Account Center profile &amp; order history</span>
                </li>
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Cancel or refund anytime</span>
                </li>
              </ul>
            </CardContent>
          </div>
          <CardFooter className="flex-col items-stretch gap-2">
            <Button
              type="button"
              data-checkout-plan="pro_monthly"
              disabled={loading || monthlyCta.disabled}
              onClick={() => void startCheckout('pro_monthly')}
              className="w-full"
            >
              {monthlyCta.label}
            </Button>
            {monthlyCta.showManageLink && (
              <Link
                to="/account"
                data-manage-plan="pro_monthly"
                className={buttonClasses('outline', 'md', 'w-full')}
              >
                {monthlyIncludedInActive ? 'Manage Plan' : 'Manage Subscription'}
              </Link>
            )}
          </CardFooter>
        </Card>

        <Card
          data-plan-card="lifetime"
          data-plan-state={lifetimeConfigured ? 'configured' : 'unconfigured'}
          data-plan-active={lifetimeCta.isActive ? 'true' : undefined}
          data-plan-selected={lifetimeSelected ? 'true' : undefined}
          className={cn(
            'flex flex-col justify-between',
            lifetimeSelected && 'border-zinc-950 shadow-sm ring-2 ring-zinc-950/15',
            !lifetimeConfigured && 'opacity-75',
          )}
        >
          <div>
            <CardHeader>
              <div className="mb-2 flex min-h-7 flex-wrap items-center gap-2">
                {lifetimeCta.isActive && (
                  <Badge variant="success">Current Plan</Badge>
                )}
                {lifetimeSelected && (
                  <Badge variant="success">Selected</Badge>
                )}
                {!lifetimeConfigured && (
                  <Badge variant="outline" data-plan-badge="lifetime">
                    Coming Soon
                  </Badge>
                )}
              </div>
              <CardTitle>{lifetimePlan?.label || PRICING_PLANS.lifetime.label}</CardTitle>
              <p className="mt-2 mb-1">
                <strong className="text-3xl font-bold tracking-tight text-zinc-950 tabular-nums">
                  {lifetimePrice.price}
                </strong>{' '}
                <span className="text-sm text-zinc-500">{lifetimePrice.suffix}</span>
              </p>
              <p className="m-0 text-sm text-zinc-600">
                Single payment for teams that prefer no recurring subscription.
              </p>
            </CardHeader>
            <CardContent>
              <ul className="m-0 list-none space-y-2 p-0 text-sm text-zinc-700">
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Everything in Free</span>
                </li>
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Pro CSV exports unlocked permanently</span>
                </li>
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Receipt stored in Account Center</span>
                </li>
              </ul>
            </CardContent>
          </div>
          <CardFooter className="flex-col items-stretch gap-2">
            <Button
              type="button"
              variant="outline"
              data-checkout-plan="lifetime"
              disabled={loading || lifetimeCta.disabled}
              onClick={() => void startCheckout('lifetime')}
              className="w-full"
            >
              {lifetimeCta.label}
            </Button>
            {lifetimeCta.showManageLink && (
              <Link
                to="/account"
                data-manage-plan="lifetime"
                className={buttonClasses('outline', 'md', 'w-full')}
              >
                Manage Plan
              </Link>
            )}
          </CardFooter>
        </Card>
      </section>

      {extraPlans.length > 0 && (
        <section className="mt-8" aria-label="Credit packs and add-ons" data-addon-plans-section>
          <div className="mb-4">
            <h2 className="m-0 text-xl font-semibold tracking-tight text-zinc-950">
              Credit Packs &amp; Add-ons
            </h2>
            <p className="m-0 mt-1 text-sm text-zinc-600">
              One-time top-up packs that stack with Free or Pro plans and can be purchased again anytime.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
            {extraPlans.map((plan) => {
              const configured = isConfigured(plan)
              const repeatable = isRepeatablePlan(plan)
              const price = formatPlanPrice(plan, plan.id)
              const defaultLabel = repeatable
                ? `Buy ${plan.label || plan.id}`
                : `Choose ${plan.label || plan.id}`
              const cta = getBillingPlanCtaState({
                planId: plan.id,
                plan,
                configured,
                pro,
                activePlan,
                busyPlan,
                defaultLabel,
              })
              const isSelected = requestedPlan === plan.id.toLowerCase() && !cta.checkoutBlocked
              return (
                <Card
                  key={plan.id}
                  data-plan-card={plan.id}
                  data-plan-state={configured ? 'configured' : 'unconfigured'}
                  data-plan-active={cta.isActive ? 'true' : undefined}
                  data-plan-selected={isSelected ? 'true' : undefined}
                  className={cn(
                    'flex flex-col justify-between',
                    isSelected && 'border-zinc-950 shadow-sm ring-2 ring-zinc-950/15',
                    !configured && 'opacity-75',
                  )}
                >
                  <div>
                    <CardHeader>
                      <div className="mb-2 flex min-h-7 flex-wrap items-center gap-2">
                        <Badge variant="outline">
                          {repeatable ? 'Top-up Pack' : 'Add-on'}
                        </Badge>
                        {cta.isActive && (
                          <Badge variant="success">Current Plan</Badge>
                        )}
                        {isSelected && (
                          <Badge variant="success">Selected</Badge>
                        )}
                        {!configured && (
                          <Badge variant="outline" data-plan-badge={plan.id}>
                            Coming Soon
                          </Badge>
                        )}
                      </div>
                      <CardTitle>{plan.label || plan.id}</CardTitle>
                      <p className="mt-2 mb-1">
                        <strong className="text-3xl font-bold tracking-tight text-zinc-950 tabular-nums">
                          {price.price}
                        </strong>{' '}
                        <span className="text-sm text-zinc-500">{price.suffix}</span>
                      </p>
                      <p className="m-0 text-sm text-zinc-600">
                        {typeof plan.credits === 'number' && plan.credits > 0
                          ? `Add ${plan.credits.toLocaleString()} credits to your account balance.`
                          : 'One-time workspace add-on pack.'}
                      </p>
                    </CardHeader>
                    <CardContent>
                      <ul className="m-0 list-none space-y-2 p-0 text-sm text-zinc-700">
                        {typeof plan.credits === 'number' && plan.credits > 0 && (
                          <li className="flex items-start gap-2">
                            <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                            <span>{plan.credits.toLocaleString()} credits granted immediately after checkout</span>
                          </li>
                        )}
                        {repeatable && (
                          <li className="flex items-start gap-2">
                            <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                            <span>Purchase again anytime — stacks with active plans</span>
                          </li>
                        )}
                        <li className="flex items-start gap-2">
                          <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                          <span>Receipt and balance tracked in Account Center</span>
                        </li>
                      </ul>
                    </CardContent>
                  </div>
                  <CardFooter className="flex-col items-stretch gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      data-checkout-plan={plan.id}
                      disabled={loading || cta.disabled}
                      onClick={() => void startCheckout(plan.id)}
                      className="w-full"
                    >
                      {cta.label}
                    </Button>
                    {cta.showManageLink && (
                      <Link
                        to="/account"
                        data-manage-plan={plan.id}
                        className={buttonClasses('outline', 'md', 'w-full')}
                      >
                        Manage Plan
                      </Link>
                    )}
                  </CardFooter>
                </Card>
              )
            })}
          </div>
        </section>
      )}

      {showRehearsal && (
        <section
          id="sandbox-rehearsal"
          className="mt-8 rounded-2xl border border-dashed border-amber-400 bg-amber-50/80 p-6"
        >
          <span className="mb-1 inline-block text-xs font-bold tracking-wider text-amber-800 uppercase">
            Sandbox / Local Rehearsal
          </span>
          <h2 className="m-0 mb-2 text-lg font-semibold text-slate-900">
            Test upgrade &amp; refund flow
          </h2>
          <p className="m-0 mb-4 text-sm text-slate-700">
            Rehearse Pro entitlement activation and refund revocation without real charges. Disabled automatically in production (HTTP 403).
          </p>
          <div className="flex flex-wrap gap-3">
            <Button
              id="sandbox-activate-btn"
              disabled={rehearsalBusy || !authenticated}
              onClick={() => void runSandboxRehearsal('activate')}
            >
              Activate Pro (Sandbox Rehearsal)
            </Button>
            <Button
              id="sandbox-refund-btn"
              variant="destructive"
              disabled={rehearsalBusy || !authenticated}
              onClick={() => void runSandboxRehearsal('refund')}
            >
              Simulate Refund (Revoke Pro)
            </Button>
            <Link to="/account" className={buttonClasses('outline', 'md')}>
              Inspect Orders in Account
            </Link>
          </div>
        </section>
      )}
    </article>
  )
}
