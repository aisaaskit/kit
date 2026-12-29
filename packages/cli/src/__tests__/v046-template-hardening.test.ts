import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { parseYaml, stringifyYaml } from '../core/yaml.js'
import { runCli } from '../index.js'
import { parseTrackingEventsFromSource } from '../services/project/graph.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')
const TOOL_FIRST_DIR = resolve(REPO_ROOT, 'templates/tool-first')
const KIT_SRC_DIR = resolve(REPO_ROOT, 'packages/kit/src')
const KIT_DIST_DIR = resolve(REPO_ROOT, 'packages/kit/dist')

vi.mock('@aisaaskit/kit/billing', async () => {
  return await import(pathToFileURL(join(KIT_DIST_DIR, 'billing.js')).href)
})

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function readTemplate(relPath: string): string {
  return readFileSync(join(TOOL_FIRST_DIR, relPath), 'utf8')
}

function evalTemplateTsxHelpers(
  relPath: string,
  requireOverrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const src = readTemplate(relPath)
  const js = ts.transpileModule(src, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText
  const mod: { exports: Record<string, unknown> } = { exports: {} }
  const fn = new Function('exports', 'module', 'require', js)
  fn(mod.exports, mod, (id: string) => requireOverrides[id] ?? {})
  return mod.exports
}

function collectNonTestTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === '__tests__' || entry === 'node_modules' || entry === 'dist') continue
    const abs = join(dir, entry)
    if (statSync(abs).isDirectory()) {
      collectNonTestTsFiles(abs, out)
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      out.push(abs)
    }
  }
  return out.sort()
}

function parseCspDirectives(csp: string): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const seg of csp.split(';')) {
    const trimmed = seg.trim()
    if (!trimmed) continue
    const [name, ...values] = trimmed.split(/\s+/)
    if (!name) continue
    map.set(name.toLowerCase(), values)
  }
  return map
}

describe('v0.4.6 template & kit hardening regressions', () => {
  describe('1. billing-plan-state.ts: Lifetime double-subscribe guard', () => {
    it('blocks pro_monthly for active lifetime holders with "Included in Lifetime" while preserving upgrades & repeatable credit packs', async () => {
      const mod = (await import(
        pathToFileURL(join(TOOL_FIRST_DIR, 'web/src/lib/billing-plan-state.ts')).href
      )) as {
        isIncludedInActivePlan: (
          pro: boolean,
          activePlan: string | null | undefined,
          planId: string,
          plan?: Record<string, unknown>,
        ) => boolean
        isPlanCheckoutBlocked: (
          pro: boolean,
          activePlan: string | null | undefined,
          planId: string,
          plan: Record<string, unknown> | undefined,
        ) => boolean
        getBillingPlanCtaState: (input: {
          planId: string
          plan: Record<string, unknown> | undefined
          configured: boolean
          pro: boolean
          activePlan: string | null | undefined
          busyPlan: string | null
          defaultLabel: string
        }) => {
          isActive: boolean
          checkoutBlocked: boolean
          disabled: boolean
          label: string
          showManageLink: boolean
        }
      }

      const monthlyPlan = { id: 'pro_monthly', configured: true, mode: 'subscription' }
      const annualPlan = { id: 'pro_annual', configured: true, mode: 'subscription' }
      const customSubPlan = { id: 'pro_team', configured: true, mode: 'subscription' }
      const liveIntervalSubPlan = { id: 'pro_scale', configured: true, mode: 'live', interval: 'month' }
      const lifetimePlan = { id: 'lifetime', configured: true, mode: 'one_time' }
      const creditsPack = {
        id: 'credits_pack',
        configured: true,
        mode: 'one_time',
        repeatable: true,
        grants_pro: false,
      }

      expect(mod.isIncludedInActivePlan(true, 'lifetime', 'pro_monthly')).toBe(true)
      expect(mod.isIncludedInActivePlan(true, 'LIFETIME', 'pro_monthly')).toBe(true)
      expect(mod.isIncludedInActivePlan(true, 'lifetime', 'pro_annual')).toBe(true)
      expect(mod.isIncludedInActivePlan(true, 'lifetime', 'pro_team', customSubPlan)).toBe(true)
      expect(mod.isIncludedInActivePlan(true, 'lifetime', 'pro_scale', liveIntervalSubPlan)).toBe(
        true,
      )
      expect(mod.isIncludedInActivePlan(false, 'lifetime', 'pro_monthly')).toBe(false)
      expect(mod.isIncludedInActivePlan(true, 'lifetime', 'lifetime', lifetimePlan)).toBe(false)
      expect(mod.isIncludedInActivePlan(true, 'pro_monthly', 'lifetime', lifetimePlan)).toBe(false)
      expect(mod.isIncludedInActivePlan(true, 'lifetime', 'credits_pack', creditsPack)).toBe(false)

      // Lifetime holder cannot double-subscribe to pro_monthly, pro_annual, or custom subscription plans
      expect(mod.isPlanCheckoutBlocked(true, 'lifetime', 'pro_monthly', monthlyPlan)).toBe(true)
      expect(mod.isPlanCheckoutBlocked(true, 'lifetime', 'pro_annual', annualPlan)).toBe(true)
      expect(mod.isPlanCheckoutBlocked(true, 'lifetime', 'pro_team', customSubPlan)).toBe(true)
      expect(
        mod.getBillingPlanCtaState({
          planId: 'pro_monthly',
          plan: monthlyPlan,
          configured: true,
          pro: true,
          activePlan: 'lifetime',
          busyPlan: null,
          defaultLabel: 'Upgrade to Pro Monthly',
        }),
      ).toEqual({
        isActive: false,
        checkoutBlocked: true,
        disabled: true,
        label: 'Included in Lifetime',
        showManageLink: true,
      })

      // Lifetime holder's own lifetime card still shows Current Plan
      expect(
        mod.getBillingPlanCtaState({
          planId: 'lifetime',
          plan: lifetimePlan,
          configured: true,
          pro: true,
          activePlan: 'lifetime',
          busyPlan: null,
          defaultLabel: 'Buy Lifetime Pass',
        }),
      ).toEqual({
        isActive: true,
        checkoutBlocked: true,
        disabled: true,
        label: 'Current Plan',
        showManageLink: true,
      })

      // pro_monthly -> lifetime upgrade remains 100% enabled
      expect(mod.isPlanCheckoutBlocked(true, 'pro_monthly', 'lifetime', lifetimePlan)).toBe(false)
      expect(
        mod.getBillingPlanCtaState({
          planId: 'lifetime',
          plan: lifetimePlan,
          configured: true,
          pro: true,
          activePlan: 'pro_monthly',
          busyPlan: null,
          defaultLabel: 'Buy Lifetime Pass',
        }),
      ).toEqual({
        isActive: false,
        checkoutBlocked: false,
        disabled: false,
        label: 'Buy Lifetime Pass',
        showManageLink: false,
      })

      // Repeatable credits_pack remains purchasable for both lifetime and pro_monthly holders
      expect(mod.isPlanCheckoutBlocked(true, 'lifetime', 'credits_pack', creditsPack)).toBe(false)
      expect(
        mod.getBillingPlanCtaState({
          planId: 'credits_pack',
          plan: creditsPack,
          configured: true,
          pro: true,
          activePlan: 'lifetime',
          busyPlan: null,
          defaultLabel: 'Buy Credits Pack',
        }),
      ).toEqual({
        isActive: false,
        checkoutBlocked: false,
        disabled: false,
        label: 'Buy Credits Pack',
        showManageLink: false,
      })
    })
  })

  describe('2. server/kit.ts: withRuntimeAssetsCsp & KIT_CHECKOUT_CSP hardening', () => {
    it('guarantees Cloudflare Insights, Google Fonts, and Google Avatar directives without duplicates', async () => {
      const kitMod = (await import(
        pathToFileURL(join(TOOL_FIRST_DIR, 'server/kit.ts')).href
      )) as {
        KIT_CHECKOUT_CSP: string
        withRuntimeAssetsCsp: (csp: string) => string
      }

      expect(typeof kitMod.withRuntimeAssetsCsp).toBe('function')

      for (const csp of [
        kitMod.KIT_CHECKOUT_CSP,
        kitMod.withRuntimeAssetsCsp("default-src 'self'; script-src 'self' https://cdn.paddle.com"),
      ]) {
        const directives = parseCspDirectives(csp)
        expect(directives.get('script-src')).toContain('https://static.cloudflareinsights.com')
        expect(directives.get('connect-src')).toContain('https://cloudflareinsights.com')
        expect(directives.get('style-src')).toContain('https://fonts.googleapis.com')
        expect(directives.get('img-src')).toContain('https://*.googleusercontent.com')
        expect(directives.get('font-src')).toEqual(
          expect.arrayContaining(["'self'", 'data:', 'https://fonts.gstatic.com']),
        )
        // No duplicate tokens in any directive
        for (const [name, values] of directives.entries()) {
          expect(new Set(values).size, `duplicate tokens in ${name}`).toBe(values.length)
        }
      }

      // KIT_CHECKOUT_CSP retains Paddle & Stripe checkout directives from createCheckoutCsp
      const checkoutDirectives = parseCspDirectives(kitMod.KIT_CHECKOUT_CSP)
      expect(checkoutDirectives.get('script-src')).toContain('https://cdn.paddle.com')
      expect(checkoutDirectives.get('script-src')).toContain('https://js.stripe.com')

      // Missing directives inherit default-src (excluding 'none') and keep 'self' + data: for img/font
      const inherited = parseCspDirectives(
        kitMod.withRuntimeAssetsCsp(
          "default-src 'self' https://cdn.example.com; script-src 'self' https://cdn.paddle.com",
        ),
      )
      expect(inherited.get('connect-src')).toEqual(
        expect.arrayContaining(["'self'", 'https://cdn.example.com', 'https://cloudflareinsights.com']),
      )
      expect(inherited.get('style-src')).toEqual(
        expect.arrayContaining(["'self'", 'https://cdn.example.com', 'https://fonts.googleapis.com']),
      )
      expect(inherited.get('img-src')).toEqual(
        expect.arrayContaining([
          "'self'",
          'https://cdn.example.com',
          'data:',
          'https://*.googleusercontent.com',
        ]),
      )
      expect(inherited.get('font-src')).toEqual(
        expect.arrayContaining([
          "'self'",
          'https://cdn.example.com',
          'data:',
          'https://fonts.gstatic.com',
        ]),
      )

      // Existing 'none' in a target directive is stripped before adding allowed runtime sources,
      // and default-src 'none' falls back to 'self' for missing directives
      const fromNone = parseCspDirectives(
        kitMod.withRuntimeAssetsCsp("default-src 'none'; connect-src 'none'; img-src 'NONE'"),
      )
      expect(fromNone.get('connect-src')).not.toContain("'none'")
      expect(fromNone.get('connect-src')).toContain('https://cloudflareinsights.com')
      expect(fromNone.get('img-src')).not.toContain("'NONE'")
      expect(fromNone.get('img-src')).not.toContain("'none'")
      expect(fromNone.get('img-src')).toContain('https://*.googleusercontent.com')
      expect(fromNone.get('style-src')).toEqual(
        expect.arrayContaining(["'self'", 'https://fonts.googleapis.com']),
      )
      expect(fromNone.get('style-src')).not.toContain("'none'")
    })
  })

  describe('3. App.tsx: SPA client navigation document.title sync', () => {
    it('syncs document.title inside AppShell useEffect with SSR guard and route-specific titles', () => {
      const appSrc = readTemplate('web/src/App.tsx')
      expect(appSrc).toContain('useEffect(() => {')
      expect(appSrc).toContain("typeof document === 'undefined'")
      expect(appSrc).toContain('document.title = resolveDocumentTitle(pathname)')
      expect(appSrc).toContain('}, [pathname])')

      const appMod = evalTemplateTsxHelpers('web/src/App.tsx', {
        './data/landing': {
          LANDING_META: { title: 'DemoApp — Content Readiness Checker' },
        },
      })
      const resolveDocumentTitle = appMod.resolveDocumentTitle as (pathname: string) => string
      expect(typeof resolveDocumentTitle).toBe('function')

      expect(resolveDocumentTitle('/')).toBe('DemoApp — Content Readiness Checker')
      expect(resolveDocumentTitle('///')).toBe('DemoApp — Content Readiness Checker')
      expect(resolveDocumentTitle('')).toBe('DemoApp — Content Readiness Checker')
      expect(resolveDocumentTitle('/billing')).toBe('Billing & Plans — {{APP_NAME}}')
      expect(resolveDocumentTitle('/billing/')).toBe('Billing & Plans — {{APP_NAME}}')
      expect(resolveDocumentTitle('/account')).toBe('Account Center — {{APP_NAME}}')
      expect(resolveDocumentTitle('/login')).toBe('Sign In — {{APP_NAME}}')
      expect(resolveDocumentTitle('/pricing')).toBe('Pricing — {{APP_NAME}}')
      expect(resolveDocumentTitle('/refund-policy')).toBe('Refund Policy — {{APP_NAME}}')
      expect(resolveDocumentTitle('/does-not-exist')).toBe('Page Not Found — {{APP_NAME}}')
      expect(resolveDocumentTitle('/billing')).not.toBe(resolveDocumentTitle('/account'))
      expect(resolveDocumentTitle('/').length).toBeLessThanOrEqual(60)
    })
  })

  describe('4. AccountPage.tsx: JSON header, refresh ordering, solid Pro badge, and order formatting', () => {
    it('sends Content-Type application/json, awaits refresh() before "Profile saved.", uses solid Pro badge, and formats Billing Orders cleanly', () => {
      const src = readTemplate('web/src/pages/AccountPage.tsx')

      // Explicit Content-Type alongside tracker headers on PATCH /api/account/profile
      expect(src).toMatch(
        /fetch\('\/api\/account\/profile'[\s\S]*?'Content-Type':\s*'application\/json'[\s\S]*?\.\.\.getTrackerRequestHeaders\(\)/,
      )

      // await refresh() MUST precede setSaveStatus('Profile saved.')
      const refreshIdx = src.indexOf('await refresh()')
      const savedIdx = src.indexOf("setSaveStatus('Profile saved.')")
      expect(refreshIdx).toBeGreaterThan(-1)
      expect(savedIdx).toBeGreaterThan(-1)
      expect(refreshIdx).toBeLessThan(savedIdx)

      // Pro Plan badge uses variant="solid"
      expect(src).toMatch(
        /id="account-plan-badge"[\s\S]*?variant=\{isPro \? 'solid' : 'secondary'\}/,
      )

      // Uses clean formatters for Billing Orders plan/provider/date
      expect(src).toContain('formatOrderPlanLabel(order.plan)')
      expect(src).toContain('formatOrderProviderLabel(order.provider)')
      expect(src).toContain('formatOrderDate(order.created_at)')

      const accountMod = evalTemplateTsxHelpers('web/src/pages/AccountPage.tsx')
      const formatOrderPlanLabel = accountMod.formatOrderPlanLabel as (plan?: string | null) => string
      const formatOrderProviderLabel = accountMod.formatOrderProviderLabel as (
        provider?: string | null,
      ) => string
      const formatOrderDate = accountMod.formatOrderDate as (
        createdAt?: string | number | null,
      ) => string

      expect(formatOrderPlanLabel('pro_monthly')).toBe('Pro Monthly')
      expect(formatOrderPlanLabel('lifetime')).toBe('Lifetime Pass')
      expect(formatOrderPlanLabel('credits_pack')).toBe('Credits Pack')
      expect(formatOrderPlanLabel(undefined)).toBe('Pro')

      expect(formatOrderProviderLabel('paddle')).toBe('Paddle')
      expect(formatOrderProviderLabel('stripe')).toBe('Stripe')
      expect(formatOrderProviderLabel('sandbox_rehearsal')).toBe('Sandbox Rehearsal')
      expect(formatOrderProviderLabel(null)).toBe('Paddle')

      // Unix ms number, Unix ms numeric string, Unix seconds, and ISO date string all render cleanly
      expect(formatOrderDate(Date.UTC(2026, 11, 27, 5, 48, 27))).toBe('Dec 27, 2026')
      expect(formatOrderDate(String(Date.UTC(2026, 11, 27, 5, 48, 27)))).toBe('Dec 27, 2026')
      expect(formatOrderDate(Math.floor(Date.UTC(2026, 11, 27, 5, 48, 27) / 1000))).toBe(
        'Dec 27, 2026',
      )
      expect(formatOrderDate('2026-12-27T05:48:27.000Z')).toBe('Dec 27, 2026')
      // SQLite CURRENT_TIMESTAMP UTC format (space separator, no Z) must parse as UTC, never local time
      expect(formatOrderDate('2026-12-27 00:15:00')).toBe('Dec 27, 2026')
      expect(formatOrderDate('2026-12-27 00:00:00.123')).toBe('Dec 27, 2026')
      expect(formatOrderDate(null)).toBe('—')
      expect(formatOrderDate('not-a-date')).toBe('—')
    })
  })

  describe('5. BillingPage.tsx & PricingPage.tsx: CLS-safe header, JSON headers, aligned badge strips, and guest login params', () => {
    it('hardens BillingPage header against 1024x768 CLS, adds JSON Content-Type, aligns badge strips, and preserves guest login params', () => {
      const billingSrc = readTemplate('web/src/pages/BillingPage.tsx')
      const pricingSrc = readTemplate('web/src/pages/PricingPage.tsx')

      // Explicit Content-Type: application/json on checkout and sandbox rehearsal POST calls
      expect(billingSrc).toMatch(
        /fetch\('\/api\/billing\/checkout'[\s\S]*?'Content-Type':\s*'application\/json'[\s\S]*?\.\.\.getTrackerRequestHeaders\(\)/,
      )
      expect(billingSrc).toMatch(
        /fetch\(endpoint,[\s\S]*?'Content-Type':\s*'application\/json'[\s\S]*?\.\.\.getTrackerRequestHeaders\(\)/,
      )

      // CLS-safe header (no flex-wrap on <header>, shrink-0 self-start on badge, min-h-[46px] on status bar)
      expect(billingSrc).toContain(
        '<header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">',
      )
      expect(billingSrc).not.toContain('<header className="flex flex-wrap')
      expect(billingSrc).toContain('<div className="min-w-0 max-w-2xl">')
      expect(billingSrc).toMatch(
        /id="billing-env-badge"[\s\S]*?data-env=\{environment\}[\s\S]*?className="shrink-0 self-start"/,
      )
      expect(billingSrc).toContain("'Paddle Secure Checkout'")
      expect(billingSrc).toMatch(/id="billing-status-bar"[\s\S]*?min-h-\[46px\]/)

      // Aligned min-h-7 flex-wrap badge strips across all plan cards + solid dark pills in both BillingPage and PricingPage
      const billingStrips = billingSrc.match(/flex min-h-7 flex-wrap items-center gap-2/g) ?? []
      expect(billingStrips.length).toBeGreaterThanOrEqual(4)
      expect(billingSrc).not.toContain('flex h-7 items-center gap-2')
      expect(billingSrc).toContain('<Badge variant="solid">Most Popular</Badge>')

      const pricingStrips = pricingSrc.match(/flex min-h-7 flex-wrap items-center gap-2/g) ?? []
      expect(pricingStrips.length).toBeGreaterThanOrEqual(4)
      expect(pricingSrc).not.toContain('flex h-7 items-center gap-2')
      expect(pricingSrc).toContain('<Badge variant="solid">Recommended</Badge>')

      // Loading race guard: disable checkout buttons while loading & guard startCheckout
      expect(billingSrc).toContain('if (loading) return')
      expect(billingSrc).toContain('disabled={loading || monthlyCta.disabled}')
      expect(billingSrc).toContain('disabled={loading || lifetimeCta.disabled}')
      expect(billingSrc).toContain('disabled={loading || cta.disabled}')

      // Lifetime UX consistency on BillingPage & PricingPage
      expect(billingSrc).toContain(
        "const monthlySelected = requestedPlan === 'pro_monthly' && !monthlyCta.checkoutBlocked",
      )
      expect(billingSrc).toContain("{monthlyIncludedInActive ? 'Manage Plan' : 'Manage Subscription'}")
      expect(pricingSrc).toContain("to={monthlyIncludedInActive ? '/account' : '/billing?plan=pro_monthly'}")
      expect(pricingSrc).toContain("monthlyIncludedInActive ? 'outline' : 'default'")

      // Guest login link preserves plan + safe returnTo via buildBillingLoginHref
      expect(billingSrc).toContain('to={guestLoginHref}')
      expect(billingSrc).toContain('buildBillingLoginHref(planId, safeReturnTo)')

      const billingMod = evalTemplateTsxHelpers('web/src/pages/BillingPage.tsx')
      const buildBillingLoginHref = billingMod.buildBillingLoginHref as (
        plan: string | null,
        returnTo: string | null,
      ) => string
      const sanitizeReturnTo = billingMod.sanitizeReturnTo as (raw: string | null) => string | null

      expect(buildBillingLoginHref(null, null)).toBe('/login?next=%2Fbilling')
      expect(buildBillingLoginHref('lifetime', null)).toBe(
        `/login?next=${encodeURIComponent('/billing?plan=lifetime')}`,
      )
      expect(buildBillingLoginHref('pro_monthly', '/app/export?id=42')).toBe(
        `/login?next=${encodeURIComponent('/billing?plan=pro_monthly&returnTo=%2Fapp%2Fexport%3Fid%3D42')}`,
      )
      // Unsafe external/protocol-relative, control-char (\t, \x00, \x7f), or /login loop returnTo values are stripped
      expect(buildBillingLoginHref('lifetime', 'https://evil.example/phish')).toBe(
        `/login?next=${encodeURIComponent('/billing?plan=lifetime')}`,
      )
      expect(buildBillingLoginHref(null, '//evil.example')).toBe('/login?next=%2Fbilling')
      expect(buildBillingLoginHref(null, '/\t/evil.example')).toBe('/login?next=%2Fbilling')
      expect(buildBillingLoginHref(null, '/login?next=/billing')).toBe('/login?next=%2Fbilling')
      expect(buildBillingLoginHref(null, '/LOGIN?next=/billing')).toBe('/login?next=%2Fbilling')
      expect(sanitizeReturnTo('/\t/evil.example')).toBeNull()
      expect(sanitizeReturnTo('/foo\u0000bar')).toBeNull()
      expect(sanitizeReturnTo('/foo\u007fbar')).toBeNull()
      expect(sanitizeReturnTo('/LOGIN')).toBeNull()
      expect(sanitizeReturnTo('/./login')).toBeNull()
      expect(sanitizeReturnTo('/account')).toBe('/account')
    })
  })

  describe('6. LoginPage.tsx: /login loop guard & smooth Google Sign-In button', () => {
    it('guards sanitizeNext against /login self-redirect loops & control-char bypasses and renders clean SSR label', () => {
      const loginSrc = readTemplate('web/src/pages/LoginPage.tsx')
      expect(loginSrc).toContain('min-h-[42px]')
      expect(loginSrc).toContain(
        "hydrated && loading ? 'Preparing Google Sign-In…' : 'Continue with Google'",
      )

      const loginMod = evalTemplateTsxHelpers('web/src/pages/LoginPage.tsx')
      const sanitizeNext = loginMod.sanitizeNext as (raw: string | null) => string

      expect(sanitizeNext('/login')).toBe('/account')
      expect(sanitizeNext('/LOGIN')).toBe('/account')
      expect(sanitizeNext('/Login?next=%2Fbilling')).toBe('/account')
      expect(sanitizeNext('/login?next=%2Fbilling')).toBe('/account')
      expect(sanitizeNext('/login/')).toBe('/account')
      expect(sanitizeNext('/LOGIN/')).toBe('/account')
      expect(sanitizeNext('/login#card')).toBe('/account')
      expect(sanitizeNext('/LOGIN#card')).toBe('/account')
      expect(sanitizeNext('/./login')).toBe('/account')
      expect(sanitizeNext('//evil.example')).toBe('/account')
      expect(sanitizeNext('///evil.example')).toBe('/account')
      expect(sanitizeNext('https://evil.example/account')).toBe('/account')
      expect(sanitizeNext('/foo\\bar')).toBe('/account')
      expect(sanitizeNext('/\\evil.example')).toBe('/account')
      expect(sanitizeNext('/foo\r\nSet-Cookie: a=1')).toBe('/account')
      expect(sanitizeNext('/\t/evil.example')).toBe('/account')
      expect(sanitizeNext('\t//evil.example')).toBe('/account')
      expect(sanitizeNext('/foo\u0000bar')).toBe('/account')
      expect(sanitizeNext('/foo\u001fbar')).toBe('/account')
      expect(sanitizeNext('/foo\u007fbar')).toBe('/account')
      expect(sanitizeNext(null)).toBe('/account')
      expect(sanitizeNext('/billing?plan=lifetime')).toBe('/billing?plan=lifetime')
      expect(sanitizeNext('/account')).toBe('/account')
      expect(sanitizeNext('/login-help')).toBe('/login-help')
    })
  })

  describe('7. SiteHeader.tsx & SiteFooter.tsx: lean desktop nav & >=36px mobile tap targets', () => {
    it('removes redundant Billing link from desktop primary nav and enforces 36px mobile tap targets', () => {
      const headerSrc = readTemplate('web/src/components/SiteHeader.tsx')
      const footerSrc = readTemplate('web/src/components/SiteFooter.tsx')

      const primaryNavMatch = headerSrc.match(
        /<nav[^>]*aria-label="Primary navigation"[^>]*>([\s\S]*?)<\/nav>/,
      )
      expect(primaryNavMatch).not.toBeNull()
      expect(primaryNavMatch?.[1]).toContain('to="/"')
      expect(primaryNavMatch?.[1]).toContain('to="/pricing"')
      expect(primaryNavMatch?.[1]).not.toContain('to="/billing"')

      // Mobile tap targets >= 36px (h-9 / min-h-[36px] + min-w-[36px]) on header controls
      expect(headerSrc).toMatch(/to="\/"[\s\S]*?h-9 min-h-\[36px\] min-w-\[36px\][\s\S]*?sm:h-8/)
      expect(headerSrc).toMatch(
        /to="\/account"[\s\S]*?h-9 min-h-\[36px\] min-w-\[36px\][\s\S]*?sm:h-8[\s\S]*?id="nav-user-name"/,
      )
      expect(headerSrc).toMatch(
        /to="\/login"[\s\S]*?h-9 min-h-\[36px\] min-w-\[36px\] sm:h-8 sm:min-h-0/,
      )

      // Footer links keep 36x36 mobile tap targets
      expect(footerSrc).toContain(
        'inline-flex min-h-[36px] min-w-[36px] items-center justify-center',
      )
      expect(footerSrc).toContain('sm:min-h-0 sm:min-w-0')
      expect(footerSrc).toContain('to="/billing"')
    })
  })

  describe('8. packages/kit/src audit: zero dynamic D1 LIKE patterns and zero redirect: "error"', () => {
    it('contains zero redirect: "error" and zero dynamic SQL LIKE patterns across packages/kit/src', () => {
      const kitFiles = collectNonTestTsFiles(KIT_SRC_DIR)
      expect(kitFiles.length).toBeGreaterThan(5)

      for (const filePath of kitFiles) {
        const src = readFileSync(filePath, 'utf8')
        expect(src, `${filePath} must not use redirect: 'error'`).not.toMatch(
          /redirect\s*:\s*['"]error['"]/,
        )
        // Dynamic LIKE ? patterns can blow past Cloudflare D1's 50-byte LIKE limit
        expect(src, `${filePath} must not use dynamic SQL LIKE ?`).not.toMatch(
          /\bLIKE\s*\?/i,
        )
        // Any literal SQL LIKE pattern must stay well under D1's 50-byte limit
        const literalLikes = [...src.matchAll(/\bLIKE\s*'([^']*)'/gi)]
        for (const match of literalLikes) {
          expect(
            Buffer.byteLength(match[1] ?? '', 'utf8'),
            `${filePath} SQL LIKE literal '${match[1]}' exceeds safe length`,
          ).toBeLessThanOrEqual(20)
        }
      }
    })
  })

  describe('9. wrangler.jsonc: explicit named-env triggers.crons for Wrangler v4', () => {
    it('declares triggers.crons at top-level AND inside env.sandbox and env.production', async () => {
      const { parseJsonc } = await import('../core/yaml.js')
      const raw = readTemplate('wrangler.jsonc')
      const parsed = parseJsonc<{
        triggers?: { crons?: string[] }
        env?: {
          sandbox?: { triggers?: { crons?: string[] } }
          production?: { triggers?: { crons?: string[] } }
        }
      }>(raw)
      expect(parsed.triggers?.crons).toEqual(['0 * * * *'])
      expect(parsed.env?.sandbox?.triggers?.crons).toEqual(['0 * * * *'])
      expect(parsed.env?.production?.triggers?.crons).toEqual(['0 * * * *'])
    })
  })

  describe('10. P1-07 cross-route container alignment, scrollbar-gutter, and reduced-motion hygiene', () => {
    it('unifies SiteHeader, SiteFooter, and App main container to max-w-[1280px] with zero route-conditional width switches', () => {
      const headerSrc = readTemplate('web/src/components/SiteHeader.tsx')
      const footerSrc = readTemplate('web/src/components/SiteFooter.tsx')
      const appSrc = readTemplate('web/src/App.tsx')

      for (const [label, src] of [
        ['SiteHeader.tsx', headerSrc],
        ['SiteFooter.tsx', footerSrc],
        ['App.tsx', appSrc],
      ] as const) {
        expect(src, `${label} must use max-w-[1280px]`).toContain('max-w-[1280px]')
        expect(src, `${label} must not switch to max-w-[1400px]`).not.toContain('max-w-[1400px]')
        expect(src, `${label} must not switch to max-w-6xl`).not.toContain('max-w-6xl')
        expect(src, `${label} must not vary container max-w by route`).not.toMatch(
          /pathname\s*===\s*['"]\/['"]\s*\?\s*['"][^'"]*max-w-/,
        )
        expect(src, `${label} must not vary container max-w by isStudioRoute`).not.toMatch(
          /isStudioRoute\s*\?\s*['"][^'"]*max-w-/,
        )
      }

      // SiteFooter does not depend on pathname anymore
      expect(footerSrc).not.toContain('useRouter')
    })

    it('enables scrollbar-gutter: stable on html and prefers-reduced-motion media query in globals.css', () => {
      const css = readTemplate('web/src/styles/globals.css')
      expect(css).toMatch(/html\s*\{[^}]*scrollbar-gutter\s*:\s*stable\s*;/s)
      expect(css).toMatch(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/)
      expect(css).toContain('animation-duration: 0.01ms !important;')
      expect(css).toContain('transition-duration: 0.01ms !important;')
    })
  })

  describe('11. P1-07 product outcome contract & demo-fallback telemetry schema', () => {
    it('parses templates/tool-first/.aisaas/profile.yaml cleanly with CLI profile schema and round-trips through stringifyYaml', async () => {
      const rawProfile = readTemplate('.aisaas/profile.yaml')
        .replaceAll('{{APP_SLUG}}', 'demo-app')
        .replaceAll('{{APP_NAME}}', 'Demo App')

      const parsed = parseYaml(rawProfile)
      const roundTripped = parseYaml(stringifyYaml(parsed))

      // Exact CLI events-sync profileSchema validation
      const cliProfileSchema = z.object({
        project_id: z.string().regex(/^[A-Za-z0-9_-]+$/),
        name: z.string().optional(),
        funnels: z.array(z.object({ events: z.array(z.string().min(1)).nonempty() })).nonempty(),
      })
      for (const candidate of [parsed, roundTripped]) {
        const validated = cliProfileSchema.parse(candidate)
        expect(validated.project_id).toBe('demo-app')
        expect(validated.funnels[0].events).toEqual([
          'page_engaged',
          'tool_started',
          'tool_generated',
          'signed_in',
          'upgrade_intent',
          'demo_paid',
          'csv_exported',
        ])
      }

      // Funnel entry explicitly marks starter demo fallback scope
      const firstFunnel = (parsed.funnels as Array<Record<string, unknown>>)[0]
      expect(firstFunnel?.scope).toBe('demo_fallback')

      // Validate outcome_contract against shared/tracking.ts OutcomeContractSchema
      const trackingMod = (await import(
        pathToFileURL(join(TOOL_FIRST_DIR, 'shared/tracking.ts')).href
      )) as {
        OutcomeContractSchema: z.ZodTypeAny
        DEMO_FALLBACK_TRACKING_EVENTS: readonly string[]
        outcomeContract: Record<string, unknown>
        tracking: {
          outcomeContract?: Record<string, unknown>
          events: Record<
            string,
            {
              source: string
              passive: boolean
              valueRole?: string
              demoFallback?: boolean
              destinations: readonly string[]
              properties: z.ZodTypeAny
            }
          >
        }
      }

      const parsedContract = trackingMod.OutcomeContractSchema.parse(parsed.outcome_contract) as {
        status: string
        target_persona: string
        first_value_action: string
        deliverable_artifact: string
        repeat_usage_event: string
        paid_trigger_source: string
        demo_fallback?: { enabled: boolean; funnel_id: string; events: string[] }
      }
      expect(parsedContract.status).toBe('template_demo')
      expect(parsedContract.target_persona.length).toBeGreaterThan(5)
      expect(parsedContract.first_value_action).toBe('tool_generated')
      expect(parsedContract.deliverable_artifact.length).toBeGreaterThan(5)
      expect(parsedContract.repeat_usage_event).toBe('export_copied')
      expect(parsedContract.paid_trigger_source).toBe('upgrade_intent')
      expect(parsedContract.demo_fallback).toEqual({
        enabled: true,
        funnel_id: 'core_tool',
        events: ['tool_generated', 'demo_paid', 'csv_exported'],
      })

      // shared/tracking.ts mirrors outcomeContract and tags demo fallback events cleanly
      expect(trackingMod.DEMO_FALLBACK_TRACKING_EVENTS).toEqual([
        'tool_generated',
        'demo_paid',
        'csv_exported',
      ])
      expect(trackingMod.tracking.outcomeContract).toEqual(trackingMod.outcomeContract)
      expect(trackingMod.tracking.events.tool_generated.demoFallback).toBe(true)
      expect(trackingMod.tracking.events.demo_paid.demoFallback).toBe(true)
      expect(trackingMod.tracking.events.csv_exported.demoFallback).toBe(true)
      expect(trackingMod.tracking.events.payment_confirmed.demoFallback).toBeUndefined()

      // AppGraph static tracking parser still extracts all events accurately
      const parsedEvents = parseTrackingEventsFromSource(
        readTemplate('shared/tracking.ts'),
        'shared/tracking.ts',
      )
      const parsedNames = parsedEvents.map((e) => e.name)
      expect(parsedNames).toEqual(
        expect.arrayContaining([
          'page_view',
          'page_engaged',
          'tool_started',
          'tool_generated',
          'signed_in',
          'payment_confirmed',
          'payment_revoked',
          'demo_paid',
          'csv_exported',
          'export_copied',
          'upgrade_intent',
        ]),
      )
    })

    it('scaffolds via project init and passes project verify and project graph export with updated template', async () => {
      const root = makeTempDir('aisaas-p107-init-')
      const appDir = join(root, 'layout-outcome-demo')

      const initRes = await runCli(
        [
          'project',
          'init',
          'Layout Outcome Demo',
          '--template',
          'tool-first',
          '--dir',
          appDir,
          '--json',
        ],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const scaffoldedProfile = parseYaml(
        readFileSync(join(appDir, '.aisaas', 'profile.yaml'), 'utf8'),
      )
      expect(scaffoldedProfile.project_id).toBe('layout-outcome-demo')
      expect(scaffoldedProfile.outcome_contract).toBeDefined()

      const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'], { cwd: root })
      expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(verifyRes.stdout).verdict).toBe('passed')

      const graphFile = join(root, 'graph.json')
      const graphRes = await runCli(
        ['project', 'graph', 'export', '--dir', appDir, '--out', graphFile, '--json'],
        { cwd: root },
      )
      expect(graphRes.exitCode).toBe(EXIT_CODES.OK)
      const graphJson = JSON.parse(readFileSync(graphFile, 'utf8')) as {
        nodes: Array<{ id: string }>
      }
      expect(graphJson.nodes.some((n) => n.id === 'funnel:core_tool')).toBe(true)
      expect(graphJson.nodes.some((n) => n.id === 'tracking_event:tool_generated')).toBe(true)
    })
  })
})
