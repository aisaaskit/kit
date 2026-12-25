import { useEffect, useState } from 'react'
import { Check } from 'lucide-react'
import { Badge } from '../components/ui/badge'
import { Button, buttonClasses } from '../components/ui/button'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '../components/ui/card'
import { useAuth, type PlanInfo } from '../lib/auth'
import { cn } from '../lib/cn'
import { Link, useRouter } from '../lib/router'
import { getTrackerRequestHeaders } from '../lib/tracker'

const FALLBACK_PLANS: Record<string, { label: string; price: string; suffix: string }> = {
  pro_monthly: { label: 'Pro Monthly', price: '$19', suffix: '/ month' },
  lifetime: { label: 'Lifetime Pass', price: '$49', suffix: 'one-time' },
}

function formatPlanPrice(
  plan: PlanInfo | undefined,
  planId: string,
): { price: string; suffix: string } {
  const fb = FALLBACK_PLANS[planId] ?? { price: '$19', suffix: '/ month' }
  if (typeof plan?.amount_cents === 'number' && plan.amount_cents > 0) {
    const dollars = Math.round(plan.amount_cents / 100)
    const suffix = plan.interval === 'month' ? '/ month' : 'one-time'
    return { price: `$${dollars}`, suffix }
  }
  return { price: fb.price, suffix: fb.suffix }
}

function normalizeQueryPlan(raw: string | null): 'pro_monthly' | 'lifetime' | null {
  const normalized = (raw ?? '').trim().toLowerCase()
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
  return null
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
  const requestedPlan = normalizeQueryPlan(new URLSearchParams(search).get('plan'))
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
  const findPlan = (id: string) => plans.find((p) => p.id === id)
  const isConfigured = (plan: PlanInfo | undefined) =>
    plans.length === 0 ? true : Boolean(plan?.configured)

  const monthlyPlan = findPlan('pro_monthly')
  const lifetimePlan = findPlan('lifetime')
  const monthlyConfigured = isConfigured(monthlyPlan)
  const lifetimeConfigured = isConfigured(lifetimePlan)
  const monthlyPrice = formatPlanPrice(monthlyPlan, 'pro_monthly')
  const lifetimePrice = formatPlanPrice(lifetimePlan, 'lifetime')

  const startCheckout = async (planId: 'pro_monthly' | 'lifetime') => {
    setBusyPlan(planId)
    setMessage(null)
    try {
      const res = await fetch('/api/billing/checkout', {
        method: 'POST',
        headers: getTrackerRequestHeaders(),
        credentials: 'same-origin',
        body: JSON.stringify({ plan: planId }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        url?: string
        error?: string
        message?: string
      }
      if (res.status === 401) {
        window.location.assign(`/login?next=${encodeURIComponent(`/billing?plan=${planId}`)}`)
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
        headers: getTrackerRequestHeaders(),
        credentials: 'same-origin',
        body:
          action === 'activate'
            ? JSON.stringify({ plan: requestedPlan ?? 'pro_monthly' })
            : undefined,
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
  const showRehearsal = !loading && status !== null && environment !== 'production'

  return (
    <article>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="m-0 mb-2 text-3xl font-bold tracking-tight text-zinc-950">
            Billing &amp; Plans
          </h1>
          <p className="m-0 text-zinc-600">
            Upgrade your workspace for unlimited CSV exports and account history.
          </p>
        </div>
        <Badge id="billing-env-badge" data-env={environment} variant={envVariant}>
          {loading ? 'Checking…' : environment.toUpperCase()}
        </Badge>
      </header>

      <section
        id="billing-status-bar"
        className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white px-4 py-3 text-sm font-medium text-zinc-800 shadow-2xs"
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
          <span id="billing-guest-prompt">
            <Link to="/login?next=%2Fbilling" className="font-semibold text-zinc-950 underline underline-offset-4">
              Sign in with Google
            </Link>{' '}
            to upgrade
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
              <div className="mb-2 min-h-6" />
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
          data-plan-selected={requestedPlan === 'pro_monthly' ? 'true' : undefined}
          className={cn(
            'flex flex-col justify-between shadow-sm',
            requestedPlan === 'lifetime' ? 'border-zinc-200' : 'border-zinc-950',
            requestedPlan === 'pro_monthly' && 'ring-2 ring-zinc-950/15',
            !monthlyConfigured && 'opacity-75',
          )}
        >
          <div>
            <CardHeader>
              <div className="mb-2 flex min-h-6 flex-wrap items-center gap-2">
                <Badge variant="default">Most Popular</Badge>
                {requestedPlan === 'pro_monthly' && (
                  <Badge variant="success">Selected</Badge>
                )}
                {!monthlyConfigured && (
                  <Badge variant="outline" data-plan-badge="pro_monthly">
                    Coming Soon
                  </Badge>
                )}
              </div>
              <CardTitle>{monthlyPlan?.label || 'Pro Monthly'}</CardTitle>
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
          <CardFooter>
            <Button
              type="button"
              data-checkout-plan="pro_monthly"
              disabled={!monthlyConfigured || busyPlan !== null}
              onClick={() => void startCheckout('pro_monthly')}
              className="w-full"
            >
              {!monthlyConfigured
                ? 'Coming Soon'
                : busyPlan === 'pro_monthly'
                  ? 'Opening checkout…'
                  : 'Upgrade to Pro Monthly'}
            </Button>
          </CardFooter>
        </Card>

        <Card
          data-plan-card="lifetime"
          data-plan-state={lifetimeConfigured ? 'configured' : 'unconfigured'}
          data-plan-selected={requestedPlan === 'lifetime' ? 'true' : undefined}
          className={cn(
            'flex flex-col justify-between',
            requestedPlan === 'lifetime' && 'border-zinc-950 shadow-sm ring-2 ring-zinc-950/15',
            !lifetimeConfigured && 'opacity-75',
          )}
        >
          <div>
            <CardHeader>
              <div className="mb-2 flex min-h-6 flex-wrap items-center gap-2">
                {requestedPlan === 'lifetime' && (
                  <Badge variant="success">Selected</Badge>
                )}
                {!lifetimeConfigured && (
                  <Badge variant="outline" data-plan-badge="lifetime">
                    Coming Soon
                  </Badge>
                )}
              </div>
              <CardTitle>{lifetimePlan?.label || 'Lifetime Pass'}</CardTitle>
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
          <CardFooter>
            <Button
              type="button"
              variant="outline"
              data-checkout-plan="lifetime"
              disabled={!lifetimeConfigured || busyPlan !== null}
              onClick={() => void startCheckout('lifetime')}
              className="w-full"
            >
              {!lifetimeConfigured
                ? 'Coming Soon'
                : busyPlan === 'lifetime'
                  ? 'Opening checkout…'
                  : 'Buy Lifetime Pass'}
            </Button>
          </CardFooter>
        </Card>
      </section>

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
