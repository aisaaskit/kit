import type { TargetEnv } from '@aisaaskit/core'
import { createCheckoutCsp } from '@aisaaskit/kit/billing'

/**
 * Shared @aisaaskit/kit runtime helpers for `{{APP_SLUG}}`.
 * Every export here is wired directly into `server/index.ts` and `server/commerce.ts`.
 */
const BASE_CHECKOUT_CSP = createCheckoutCsp(['paddle', 'stripe'])

export const KIT_CHECKOUT_CSP = `${BASE_CHECKOUT_CSP.replace(
  "style-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
)}; font-src 'self' data: https://fonts.gstatic.com`

export function resolveTargetEnv(env?: string): TargetEnv {
  const normalized = env?.trim().toLowerCase()
  return normalized === 'local' || normalized === 'sandbox' || normalized === 'production'
    ? normalized
    : 'production'
}
