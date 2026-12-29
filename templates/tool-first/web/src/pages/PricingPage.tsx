import { useEffect, useState } from 'react'
import { Check } from 'lucide-react'
import { FaqAccordion } from '../components/FaqAccordion'
import { Badge } from '../components/ui/badge'
import { buttonClasses } from '../components/ui/button'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '../components/ui/card'
import { PRICING_FAQ_ITEMS } from '../data/landing'
import { useAuth, type PlanInfo } from '../lib/auth'
import { isIncludedInActivePlan, isPlanActive, isRepeatablePlan } from '../lib/billing-plan-state'
import { cn } from '../lib/cn'
import { Link } from '../lib/router'
import { formatPlanPrice, PRICING_PLANS } from '../../../shared/pricing'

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
  const extraPlans = plans.filter((p) => p.id !== 'pro_monthly' && p.id !== 'lifetime')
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
  const monthlyActive = isPlanActive(pro, activePlan, 'pro_monthly')
  const lifetimeActive = isPlanActive(pro, activePlan, 'lifetime')
  const monthlyIncludedInActive = isIncludedInActivePlan(
    pro,
    activePlan,
    'pro_monthly',
    monthlyPlan,
  )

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
              <div className="mb-2 flex min-h-7 flex-wrap items-center gap-2" />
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
              <div className="mb-2 flex min-h-7 flex-wrap items-center gap-2">
                <Badge variant="solid">Recommended</Badge>
                {!monthlyConfigured && (
                  <Badge variant="outline" data-plan-badge="pro_monthly">
                    Coming Soon
                  </Badge>
                )}
                {monthlyActive && (
                  <Badge variant="success">Current Plan</Badge>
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
              monthlyActive ? (
                <Link
                  to="/account"
                  data-pricing-cta="pro_monthly"
                  className={buttonClasses('outline', 'md', 'w-full')}
                >
                  Manage Plan
                </Link>
              ) : (
                <Link
                  to={monthlyIncludedInActive ? '/account' : '/billing?plan=pro_monthly'}
                  data-pricing-cta="pro_monthly"
                  className={buttonClasses(
                    monthlyIncludedInActive ? 'outline' : 'default',
                    'md',
                    'w-full',
                  )}
                >
                  {monthlyIncludedInActive ? 'Included in Lifetime' : 'Choose Pro Monthly'}
                </Link>
              )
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
              <div className="mb-2 flex min-h-7 flex-wrap items-center gap-2">
                {!lifetimeConfigured && (
                  <Badge variant="outline" data-plan-badge="lifetime">
                    Coming Soon
                  </Badge>
                )}
                {lifetimeActive && (
                  <Badge variant="success">Current Plan</Badge>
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
                to={lifetimeActive ? '/account' : '/billing?plan=lifetime'}
                data-pricing-cta="lifetime"
                className={buttonClasses('outline', 'md', 'w-full')}
              >
                {lifetimeActive ? 'Manage Plan' : 'Buy Lifetime Pass'}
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

      {extraPlans.length > 0 && (
        <section className="mt-10" aria-label="Credit packs and add-ons" data-addon-plans-section>
          <div className="mb-4 max-w-2xl">
            <h2 className="m-0 text-xl font-semibold tracking-tight text-zinc-950">
              Credit Packs &amp; Add-ons
            </h2>
            <p className="m-0 mt-1 text-sm text-zinc-600">
              Need extra usage without changing your plan? Top up with repeatable one-time credit packs.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
            {extraPlans.map((plan) => {
              const configured = isPlanConfigured(plan)
              const repeatable = isRepeatablePlan(plan)
              const isActive = !repeatable && isPlanActive(pro, activePlan, plan.id)
              const includedInActive = isIncludedInActivePlan(pro, activePlan, plan.id, plan)
              const price = formatPlanPrice(plan, plan.id)
              return (
                <Card
                  key={plan.id}
                  data-plan-card={plan.id}
                  data-plan-state={configured ? 'configured' : 'unconfigured'}
                  className={cn(
                    'flex flex-col justify-between',
                    !configured && 'opacity-75',
                  )}
                >
                  <div>
                    <CardHeader>
                      <div className="mb-2 flex min-h-7 flex-wrap items-center gap-2">
                        <Badge variant="outline">
                          {repeatable ? 'Top-up Pack' : 'Add-on'}
                        </Badge>
                        {isActive && (
                          <Badge variant="success">Current Plan</Badge>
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
                          ? `One-time pack of ${plan.credits.toLocaleString()} credits that stacks with your account.`
                          : 'One-time workspace add-on pack.'}
                      </p>
                    </CardHeader>
                    <CardContent>
                      <ul className="m-0 list-none space-y-2 p-0 text-sm text-zinc-700">
                        {typeof plan.credits === 'number' && plan.credits > 0 && (
                          <li className="flex items-start gap-2">
                            <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                            <span>{plan.credits.toLocaleString()} credits added immediately</span>
                          </li>
                        )}
                        {repeatable && (
                          <li className="flex items-start gap-2">
                            <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-900" aria-hidden="true" />
                            <span>Repeatable top-up — buy again anytime</span>
                          </li>
                        )}
                      </ul>
                    </CardContent>
                  </div>
                  <CardFooter>
                    {configured ? (
                      <Link
                        to={
                          isActive || includedInActive
                            ? '/account'
                            : `/billing?plan=${encodeURIComponent(plan.id)}`
                        }
                        data-pricing-cta={plan.id}
                        className={buttonClasses('outline', 'md', 'w-full')}
                      >
                        {isActive
                          ? 'Manage Plan'
                          : includedInActive
                            ? 'Included in Lifetime'
                            : repeatable
                              ? `Buy ${plan.label || plan.id}`
                              : `Choose ${plan.label || plan.id}`}
                      </Link>
                    ) : (
                      <span
                        aria-disabled="true"
                        data-pricing-cta={plan.id}
                        className={buttonClasses('outline', 'md', 'w-full opacity-55 pointer-events-none')}
                      >
                        Coming Soon
                      </span>
                    )}
                  </CardFooter>
                </Card>
              )
            })}
          </div>
        </section>
      )}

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
