import { useEffect, useState } from 'react'
import { Check } from 'lucide-react'
import { FaqAccordion } from '../components/FaqAccordion'
import { Badge } from '../components/ui/badge'
import { buttonClasses } from '../components/ui/button'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '../components/ui/card'
import { PRICING_FAQ_ITEMS } from '../data/landing'
import { useAuth, type PlanInfo } from '../lib/auth'
import { cn } from '../lib/cn'
import { Link } from '../lib/router'

const FALLBACK_PLANS: Record<string, { label: string; price: string; suffix: string }> = {
  pro_monthly: { label: 'Pro Monthly', price: '$19', suffix: '/ month' },
  lifetime: { label: 'Lifetime Pass', price: '$49', suffix: 'one-time' },
}

function formatPlanPrice(plan: PlanInfo | undefined, planId: string): { price: string; suffix: string } {
  const fb = FALLBACK_PLANS[planId] ?? { price: '$19', suffix: '/ month' }
  if (typeof plan?.amount_cents === 'number' && plan.amount_cents > 0) {
    const dollars = Math.round(plan.amount_cents / 100)
    const suffix = plan.interval === 'month' ? '/ month' : 'one-time'
    return { price: `$${dollars}`, suffix }
  }
  return { price: fb.price, suffix: fb.suffix }
}

export function PricingPage() {
  const { authenticated, availablePlans, activePlan, pro } = useAuth()
  const [fallbackPlans, setFallbackPlans] = useState<PlanInfo[]>([])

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

  const monthlyPlan = findPlan('pro_monthly')
  const lifetimePlan = findPlan('lifetime')

  // CLS-safe: unconfigured plans stay in layout as muted + disabled "Coming Soon"
  const isPlanConfigured = (plan: PlanInfo | undefined) =>
    plans.length === 0 ? true : Boolean(plan?.configured)

  const monthlyConfigured = isPlanConfigured(monthlyPlan)
  const lifetimeConfigured = isPlanConfigured(lifetimePlan)
  const monthlyPrice = formatPlanPrice(monthlyPlan, 'pro_monthly')
  const lifetimePrice = formatPlanPrice(lifetimePlan, 'lifetime')

  return (
    <article>
      <header className="max-w-2xl">
        <p className="m-0 mb-2 font-mono text-xs font-semibold tracking-wider text-zinc-500 uppercase">
          Transparent Pricing
        </p>
        <h1 className="m-0 mb-3 text-3xl font-bold tracking-tight text-zinc-950 sm:text-4xl">
          Simple, transparent pricing
        </h1>
        <p className="m-0 text-base text-zinc-600">
          Start using {'{{APP_NAME}}'} immediately for free. Upgrade only when you need CSV report exports and account history.
        </p>
      </header>

      <section
        className="mt-8 grid grid-cols-1 gap-5 md:grid-cols-3"
        aria-label="Pricing tiers"
      >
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
                Login-free public readiness checks whenever you publish.
              </p>
            </CardHeader>
            <CardContent>
              <ul className="m-0 list-none space-y-2 p-0 text-sm text-zinc-700">
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Unlimited draft readiness checks</span>
                </li>
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Heading, length, and link diagnostics</span>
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
              Open Free Tool
            </Link>
          </CardFooter>
        </Card>

        <Card
          data-plan-card="pro_monthly"
          data-plan-state={monthlyConfigured ? 'configured' : 'unconfigured'}
          className={cn(
            'flex flex-col justify-between border-zinc-950 shadow-sm',
            !monthlyConfigured && 'opacity-75',
          )}
        >
          <div>
            <CardHeader>
              <div className="mb-2 flex min-h-6 flex-wrap items-center gap-2">
                <Badge variant="default">Recommended</Badge>
                {!monthlyConfigured && (
                  <Badge variant="outline" data-plan-badge="pro_monthly">
                    Coming Soon
                  </Badge>
                )}
                {pro && activePlan === 'pro_monthly' && (
                  <Badge variant="success">Current Plan</Badge>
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
                Built for content teams that archive CSV audit reports.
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
                  <span>Unlimited CSV report downloads</span>
                </li>
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Account Center &amp; billing receipts</span>
                </li>
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Cancel anytime</span>
                </li>
              </ul>
            </CardContent>
          </div>
          <CardFooter>
            {monthlyConfigured ? (
              <Link
                to="/billing?plan=pro_monthly"
                data-pricing-cta="pro_monthly"
                className={buttonClasses('default', 'md', 'w-full')}
              >
                {pro && activePlan === 'pro_monthly' ? 'Manage Plan' : 'Choose Pro Monthly'}
              </Link>
            ) : (
              <span
                aria-disabled="true"
                data-pricing-cta="pro_monthly"
                className={buttonClasses('outline', 'md', 'w-full opacity-55 pointer-events-none')}
              >
                Coming Soon
              </span>
            )}
          </CardFooter>
        </Card>

        <Card
          data-plan-card="lifetime"
          data-plan-state={lifetimeConfigured ? 'configured' : 'unconfigured'}
          className={cn(
            'flex flex-col justify-between',
            !lifetimeConfigured && 'opacity-75',
          )}
        >
          <div>
            <CardHeader>
              <div className="mb-2 flex min-h-6 flex-wrap items-center gap-2">
                {!lifetimeConfigured && (
                  <Badge variant="outline" data-plan-badge="lifetime">
                    Coming Soon
                  </Badge>
                )}
                {pro && activePlan === 'lifetime' && (
                  <Badge variant="success">Current Plan</Badge>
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
                Pay once for permanent Pro export access without renewals.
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
                  <span>Permanent CSV export access</span>
                </li>
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                  <span>Order receipt in Account Center</span>
                </li>
              </ul>
            </CardContent>
          </div>
          <CardFooter>
            {lifetimeConfigured ? (
              <Link
                to="/billing?plan=lifetime"
                data-pricing-cta="lifetime"
                className={buttonClasses('outline', 'md', 'w-full')}
              >
                {pro && activePlan === 'lifetime' ? 'Manage Plan' : 'Buy Lifetime Pass'}
              </Link>
            ) : (
              <span
                aria-disabled="true"
                data-pricing-cta="lifetime"
                className={buttonClasses('outline', 'md', 'w-full opacity-55 pointer-events-none')}
              >
                Coming Soon
              </span>
            )}
          </CardFooter>
        </Card>
      </section>

      <div className="mt-14">
        <FaqAccordion
          id="pricing-faq"
          heading="Pricing FAQ"
          items={PRICING_FAQ_ITEMS}
          emitJsonLd={false}
        />
      </div>

      <section className="mt-14 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-900 bg-zinc-950 px-6 py-7 text-white">
        <div>
          <h2 className="m-0 mb-1 text-lg font-semibold tracking-tight text-white">
            Ready to unlock Pro exports?
          </h2>
          <p className="m-0 text-sm text-zinc-400">
            {authenticated
              ? 'Manage your workspace subscription and receipts in Billing.'
              : 'Sign in with Google or go straight to Billing to activate your plan.'}
          </p>
        </div>
        <div className="flex flex-wrap gap-3">
          <Link
            to="/billing"
            className="inline-flex h-9 items-center justify-center rounded-lg bg-white px-4 text-sm font-semibold text-zinc-950 no-underline transition-colors hover:bg-zinc-200"
          >
            Go to Billing
          </Link>
          {!authenticated && (
            <Link
              to="/login?next=%2Fbilling"
              data-pricing-guest-cta
              className="inline-flex h-9 items-center justify-center rounded-lg border border-zinc-700 bg-transparent px-4 text-sm font-medium text-white no-underline transition-colors hover:border-zinc-500 hover:bg-zinc-900"
            >
              Sign In with Google
            </Link>
          )}
        </div>
      </section>
    </article>
  )
}
