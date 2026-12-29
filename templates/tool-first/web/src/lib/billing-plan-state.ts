export interface BillingPlanShape {
  id?: string
  configured?: boolean
  mode?: string
  interval?: string
  repeatable?: boolean
  grants_pro?: boolean
}

export interface BillingPlanCtaInput {
  planId: string
  plan: BillingPlanShape | undefined
  configured: boolean
  pro: boolean
  activePlan: string | null | undefined
  busyPlan: string | null
  defaultLabel: string
}

export interface BillingPlanCtaState {
  isActive: boolean
  checkoutBlocked: boolean
  disabled: boolean
  label: string
  showManageLink: boolean
}

export function isRepeatablePlan(plan: BillingPlanShape | undefined): boolean {
  return plan?.repeatable === true || plan?.grants_pro === false
}

export function isPlanActive(
  pro: boolean,
  activePlan: string | null | undefined,
  planId: string,
): boolean {
  const normalizedActive = activePlan?.trim().toLowerCase()
  const normalizedTarget = planId.trim().toLowerCase()
  return Boolean(pro && normalizedActive && normalizedActive === normalizedTarget)
}

export function isIncludedInActivePlan(
  pro: boolean,
  activePlan: string | null | undefined,
  planId: string,
  plan?: BillingPlanShape,
): boolean {
  if (!pro || activePlan?.trim().toLowerCase() !== 'lifetime') return false
  if (isRepeatablePlan(plan)) return false
  const normalizedPlanId = planId.trim().toLowerCase()
  if (normalizedPlanId === 'lifetime') return false
  return (
    plan?.mode === 'subscription' ||
    plan?.interval === 'month' ||
    plan?.interval === 'year' ||
    /^(pro_monthly|pro_annual)$/i.test(normalizedPlanId)
  )
}

export function isPlanCheckoutBlocked(
  pro: boolean,
  activePlan: string | null | undefined,
  planId: string,
  plan: BillingPlanShape | undefined,
): boolean {
  if (isRepeatablePlan(plan)) return false
  return isPlanActive(pro, activePlan, planId) || isIncludedInActivePlan(pro, activePlan, planId, plan)
}

export function getBillingPlanCtaState(input: BillingPlanCtaInput): BillingPlanCtaState {
  const { planId, plan, configured, pro, activePlan, busyPlan, defaultLabel } = input
  const isActive = isPlanActive(pro, activePlan, planId)
  const includedInLifetime = isIncludedInActivePlan(pro, activePlan, planId, plan)
  const checkoutBlocked = isPlanCheckoutBlocked(pro, activePlan, planId, plan)

  if (checkoutBlocked) {
    return {
      isActive: includedInLifetime ? false : isActive,
      checkoutBlocked: true,
      disabled: true,
      label: includedInLifetime ? 'Included in Lifetime' : 'Current Plan',
      showManageLink: true,
    }
  }

  if (!configured) {
    return {
      isActive,
      checkoutBlocked: false,
      disabled: true,
      label: 'Coming Soon',
      showManageLink: false,
    }
  }

  return {
    isActive,
    checkoutBlocked: false,
    disabled: busyPlan !== null,
    label: busyPlan === planId ? 'Opening checkout…' : defaultLabel,
    showManageLink: false,
  }
}
