export type CanonicalBillingPlan = 'pro_monthly' | 'lifetime'

export interface PricingPlanMeta {
  id: CanonicalBillingPlan
  label: string
  mode: 'subscription' | 'one_time'
  interval: 'month' | 'one_time'
  amountCents: number
  priceDisplay: string
  suffix: string
}

/**
 * Single source of truth for plan prices and display labels across server/commerce.ts,
 * PricingPage.tsx, BillingPage.tsx, and web/src/data/landing.ts.
 */
export const PRICING_PLANS = {
  pro_monthly: {
    id: 'pro_monthly',
    label: 'Pro Monthly',
    mode: 'subscription',
    interval: 'month',
    amountCents: 1900,
    priceDisplay: '$19',
    suffix: '/ month',
  },
  lifetime: {
    id: 'lifetime',
    label: 'Lifetime Pass',
    mode: 'one_time',
    interval: 'one_time',
    amountCents: 4900,
    priceDisplay: '$49',
    suffix: 'one-time',
  },
} as const satisfies Readonly<Record<CanonicalBillingPlan, PricingPlanMeta>>

export function formatPlanPrice(
  plan: { amount_cents?: number | null; interval?: string | null } | undefined,
  planId: CanonicalBillingPlan | string,
): { price: string; suffix: string } {
  const fallback =
    PRICING_PLANS[planId as CanonicalBillingPlan] ?? PRICING_PLANS.pro_monthly
  if (typeof plan?.amount_cents === 'number' && plan.amount_cents > 0) {
    const dollars = Math.round(plan.amount_cents / 100)
    const suffix = plan.interval === 'month' ? '/ month' : 'one-time'
    return { price: `$${dollars}`, suffix }
  }
  return { price: fallback.priceDisplay, suffix: fallback.suffix }
}
