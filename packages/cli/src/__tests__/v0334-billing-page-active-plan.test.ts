import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')
const TOOL_FIRST_DIR = resolve(REPO_ROOT, 'templates/tool-first')

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('TK-cb8119dd8c75: tool-first BillingPage active plan badge, disabled CTA, and repeatable pack guard', () => {
  it('declares repeatable and grants_pro on PlanInfo in templates/tool-first/web/src/lib/auth.tsx', () => {
    const authSrc = readFileSync(join(TOOL_FIRST_DIR, 'web/src/lib/auth.tsx'), 'utf8')
    expect(authSrc).toContain('repeatable?: boolean')
    expect(authSrc).toContain('grants_pro?: boolean')
  })

  it('renders Current Plan badge, disables active non-repeatable checkout CTA, links to /account, and guards startCheckout in BillingPage.tsx', () => {
    const billingSrc = readFileSync(
      join(TOOL_FIRST_DIR, 'web/src/pages/BillingPage.tsx'),
      'utf8',
    )

    // Both plan cards must render <Badge variant="success">Current Plan</Badge> when active
    const badgeMatches = billingSrc.match(/<Badge variant="success">Current Plan<\/Badge>/g) ?? []
    expect(badgeMatches.length).toBeGreaterThanOrEqual(2)

    // Both checkout buttons must check active non-repeatable state and show Current Plan
    expect(billingSrc).toContain('getBillingPlanCtaState')
    expect(billingSrc).toContain('isPlanCheckoutBlocked')
    expect(billingSrc).toContain('data-checkout-plan="pro_monthly"')
    expect(billingSrc).toContain('data-checkout-plan="lifetime"')
    expect(billingSrc).toContain('data-manage-plan="pro_monthly"')
    expect(billingSrc).toContain('data-manage-plan="lifetime"')
    expect(billingSrc).toContain('Manage Subscription')
    expect(billingSrc).toContain('to="/account"')

    // startCheckout must guard against submitting already-active non-repeatable plans (prevents HTTP 409)
    const startCheckoutBlock = billingSrc.match(/const startCheckout = [\s\S]*?\n  \}/)
    expect(startCheckoutBlock).not.toBeNull()
    expect(startCheckoutBlock?.[0]).toContain('isPlanCheckoutBlocked')
  })

  it('evaluates active plan badge, disabled checkout state, and repeatable top-up packs accurately via billing-plan-state.ts', async () => {
    const helperPath = join(TOOL_FIRST_DIR, 'web/src/lib/billing-plan-state.ts')
    expect(existsSync(helperPath)).toBe(true)

    const mod = (await import(helperPath)) as {
      isRepeatablePlan: (plan: Record<string, unknown> | undefined) => boolean
      isPlanActive: (pro: boolean, activePlan: string | null | undefined, planId: string) => boolean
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

    // 1. Free / guest user: neither plan active, both purchasable
    const freeMonthly = mod.getBillingPlanCtaState({
      planId: 'pro_monthly',
      plan: { id: 'pro_monthly', configured: true, mode: 'subscription' },
      configured: true,
      pro: false,
      activePlan: null,
      busyPlan: null,
      defaultLabel: 'Upgrade to Pro Monthly',
    })
    expect(freeMonthly).toEqual({
      isActive: false,
      checkoutBlocked: false,
      disabled: false,
      label: 'Upgrade to Pro Monthly',
      showManageLink: false,
    })

    // 2. Active pro_monthly subscriber: pro_monthly card shows Current Plan & disables CTA; lifetime remains upgradable
    const activeMonthly = mod.getBillingPlanCtaState({
      planId: 'pro_monthly',
      plan: { id: 'pro_monthly', configured: true, mode: 'subscription' },
      configured: true,
      pro: true,
      activePlan: 'pro_monthly',
      busyPlan: null,
      defaultLabel: 'Upgrade to Pro Monthly',
    })
    expect(activeMonthly).toEqual({
      isActive: true,
      checkoutBlocked: true,
      disabled: true,
      label: 'Current Plan',
      showManageLink: true,
    })

    const upgradeToLifetime = mod.getBillingPlanCtaState({
      planId: 'lifetime',
      plan: { id: 'lifetime', configured: true, mode: 'one_time' },
      configured: true,
      pro: true,
      activePlan: 'pro_monthly',
      busyPlan: null,
      defaultLabel: 'Buy Lifetime Pass',
    })
    expect(upgradeToLifetime).toEqual({
      isActive: false,
      checkoutBlocked: false,
      disabled: false,
      label: 'Buy Lifetime Pass',
      showManageLink: false,
    })

    // 3. Active lifetime holder: lifetime card shows Current Plan & disables CTA
    const activeLifetime = mod.getBillingPlanCtaState({
      planId: 'lifetime',
      plan: { id: 'lifetime', configured: true, mode: 'one_time' },
      configured: true,
      pro: true,
      activePlan: 'lifetime',
      busyPlan: null,
      defaultLabel: 'Buy Lifetime Pass',
    })
    expect(activeLifetime).toEqual({
      isActive: true,
      checkoutBlocked: true,
      disabled: true,
      label: 'Current Plan',
      showManageLink: true,
    })

    // 4. Repeatable top-up pack (repeatable: true or grants_pro: false) stays purchasable even if active
    expect(mod.isRepeatablePlan({ id: 'pack_500', repeatable: true })).toBe(true)
    expect(mod.isRepeatablePlan({ id: 'pack_500', grants_pro: false })).toBe(true)
    expect(mod.isRepeatablePlan({ id: 'pro_monthly' })).toBe(false)

    const repeatablePack = mod.getBillingPlanCtaState({
      planId: 'pack_500',
      plan: { id: 'pack_500', configured: true, repeatable: true },
      configured: true,
      pro: true,
      activePlan: 'pack_500',
      busyPlan: null,
      defaultLabel: 'Buy 500 Credits',
    })
    expect(repeatablePack).toEqual({
      isActive: true,
      checkoutBlocked: false,
      disabled: false,
      label: 'Buy 500 Credits',
      showManageLink: false,
    })

    // 5. Unconfigured non-active plan remains disabled with Coming Soon
    const unconfigured = mod.getBillingPlanCtaState({
      planId: 'lifetime',
      plan: { id: 'lifetime', configured: false },
      configured: false,
      pro: false,
      activePlan: null,
      busyPlan: null,
      defaultLabel: 'Buy Lifetime Pass',
    })
    expect(unconfigured).toEqual({
      isActive: false,
      checkoutBlocked: false,
      disabled: true,
      label: 'Coming Soon',
      showManageLink: false,
    })
  })

  it('scaffolds updated BillingPage.tsx + billing-plan-state.ts via project init and passes project verify --strict', async () => {
    const root = makeTempDir('aisaas-tk-billing-active-')
    const appDir = join(root, 'billing-demo')
    const initRes = await runCli(
      ['project', 'init', 'BillingDemo', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: root },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const billingTsx = readFileSync(join(appDir, 'web/src/pages/BillingPage.tsx'), 'utf8')
    expect(billingTsx).toContain('<Badge variant="success">Current Plan</Badge>')
    expect(billingTsx).not.toMatch(/<script\b/i)
    expect(existsSync(join(appDir, 'web/src/lib/billing-plan-state.ts'))).toBe(true)

    const verifyRes = await runCli(
      ['project', 'verify', '--strict', '--dir', appDir, '--json'],
      { cwd: root },
    )
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(verifyRes.stdout) as { ok: boolean; data: { passed: boolean } }
    expect(parsed.ok).toBe(true)
    expect(parsed.data.passed).toBe(true)
  }, 60_000)
})
