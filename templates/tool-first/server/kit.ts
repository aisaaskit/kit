import type { TargetEnv } from '@aisaaskit/core'
import { createCheckoutCsp } from '@aisaaskit/kit/billing'

/**
 * Shared @aisaaskit/kit runtime helpers for `{{APP_SLUG}}`.
 * Every export here is wired directly into `server/index.ts` and `server/commerce.ts`.
 */
const RUNTIME_CSP_SOURCES: ReadonlyArray<readonly [directive: string, tokens: readonly string[]]> = [
  ['script-src', ['https://static.cloudflareinsights.com']],
  ['connect-src', ['https://cloudflareinsights.com']],
  ['style-src', ['https://fonts.googleapis.com']],
  ['img-src', ['https://*.googleusercontent.com']],
  ['font-src', ["'self'", 'data:', 'https://fonts.gstatic.com']],
]

export function withRuntimeAssetsCsp(csp: string): string {
  const order: string[] = []
  const directives = new Map<string, Set<string>>()

  for (const rawSegment of csp.split(';')) {
    const trimmed = rawSegment.trim()
    if (!trimmed) continue
    const [rawName, ...rawValues] = trimmed.split(/\s+/)
    if (!rawName) continue
    const name = rawName.toLowerCase()
    let set = directives.get(name)
    if (!set) {
      set = new Set<string>()
      directives.set(name, set)
      order.push(name)
    }
    for (const token of rawValues) {
      if (token) set.add(token)
    }
  }

  const defaultTokens = [...(directives.get('default-src') ?? [])].filter(
    (token) => token.toLowerCase() !== "'none'",
  )
  const fallbackBase = defaultTokens.length > 0 ? defaultTokens : ["'self'"]

  for (const [directive, tokens] of RUNTIME_CSP_SOURCES) {
    let set = directives.get(directive)
    if (!set) {
      set = new Set<string>(fallbackBase)
      if (directive === 'img-src' || directive === 'font-src') {
        set.add('data:')
      }
      directives.set(directive, set)
      order.push(directive)
    } else {
      for (const existing of [...set]) {
        if (existing.toLowerCase() === "'none'") {
          set.delete(existing)
        }
      }
    }
    for (const token of tokens) {
      set.add(token)
    }
  }

  return order
    .map((name) => {
      const values = [...(directives.get(name) ?? [])]
      return values.length > 0 ? `${name} ${values.join(' ')}` : name
    })
    .join('; ')
}

const BASE_CHECKOUT_CSP = createCheckoutCsp(['paddle', 'stripe'])

export const KIT_CHECKOUT_CSP = withRuntimeAssetsCsp(BASE_CHECKOUT_CSP)

export type RuntimeEnvironment = TargetEnv | 'unknown'

/**
 * Strictly resolve the Worker runtime environment binding (`ENVIRONMENT`).
 * Missing, empty, or unrecognized values (such as `'staging'`) return `'unknown'`
 * and NEVER default to `'production'`.
 */
export function resolveRuntimeEnvironment(env?: string): RuntimeEnvironment {
  const normalized = typeof env === 'string' ? env.trim().toLowerCase() : ''
  return normalized === 'local' || normalized === 'sandbox' || normalized === 'production'
    ? normalized
    : 'unknown'
}

/**
 * Returns true only for explicit remote deployment environments (`'sandbox'` or `'production'`).
 */
export function isRemoteForwardingAllowed(env?: string): boolean {
  const resolved = resolveRuntimeEnvironment(env)
  return resolved === 'sandbox' || resolved === 'production'
}

/**
 * Safe `TargetEnv` helper that NEVER silently defaults missing, empty, or unrecognized
 * `ENVIRONMENT` values to `'production'`. Unknown values fall back to `'local'`, where
 * remote Dashboard forwarding is disabled by default.
 */
export function resolveTargetEnv(env?: string): TargetEnv {
  const resolved = resolveRuntimeEnvironment(env)
  return resolved === 'unknown' ? 'local' : resolved
}
