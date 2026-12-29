import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  auditCloudflareInsightsCsp,
  auditCreditsCronMaintenance,
  auditPricingLadderMonotonicity,
  classifyExhaustedCreditsResponse,
  detectExhaustedCreditsContract,
  detectWelcomeCreditsFromSource,
} from '../services/project/credits-governance.js'
import { autoDetectBillingConfig } from '../services/project/qa-billing.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')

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

async function initToolFirstApp(name = 'Gov Test App'): Promise<string> {
  const root = makeTempDir('aisaas-v0330-')
  const appDir = join(root, 'app')
  const initRes = await runCli([
    'project',
    'init',
    name,
    '--template',
    'tool-first',
    '--dir',
    appDir,
    '--json',
  ])
  expect(initRes.exitCode).toBe(EXIT_CODES.OK)
  return appDir
}

describe('v0.3.30 Credits Governance, Template Defaults, project verify Guards & qa billing Upgrades', () => {
  describe('1. billing.pricing_ladder_monotonic', () => {
    it('fails with exact $/credit calculation when permanent top-up pack is cheaper per credit than recurring subscription', async () => {
      const appDir = await initToolFirstApp('Inverted Ladder App')
      writeFileSync(
        join(appDir, 'server', 'commerce.ts'),
        `import type { PlanDefinition } from '@aisaaskit/kit/commerce'
export const COMMERCE_PLANS: readonly PlanDefinition[] = [
  {
    id: 'pro_monthly',
    label: 'Pro Monthly',
    mode: 'subscription',
    interval: 'month',
    amountCents: 1900,
    credits: 200,
  },
  {
    id: 'credits_pack',
    label: '500 Credits Pack',
    mode: 'one_time',
    amountCents: 1500,
    grantsPro: false,
    credits: 500,
  },
]
`,
        'utf8',
      )

      const audit = auditPricingLadderMonotonicity(appDir)
      expect(audit.applicable).toBe(true)
      expect(audit.passed).toBe(false)
      expect(audit.inversions).toHaveLength(1)
      expect(audit.message).toContain('$0.0300/credit')
      expect(audit.message).toContain('$0.0950/credit')

      const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(verifyRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const parsed = JSON.parse(verifyRes.stdout)
      const check = parsed.data.checks.find(
        (c: { id: string }) => c.id === 'billing.pricing_ladder_monotonic',
      )
      expect(check).toBeDefined()
      expect(check.passed).toBe(false)
      expect(check.message).toContain('$0.0300/credit')
      expect(check.message).toContain('$0.0950/credit')
    })

    it('passes when top-up price per credit >= subscription price per credit (including constant-referenced plans)', () => {
      const dir = makeTempDir('aisaas-ladder-ok-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(
        join(dir, 'server', 'commerce.ts'),
        `const PRO_PRICE = 1900
const PRO_CREDITS = 400
const PACK_PRICE = 1500
const PACK_CREDITS = 200
export const PLANS = [
  { id: 'pro_monthly', mode: 'subscription', amountCents: PRO_PRICE, credits: PRO_CREDITS },
  { id: 'credits_pack', mode: 'one_time', amountCents: PACK_PRICE, grantsPro: false, credits: PACK_CREDITS },
]
`,
        'utf8',
      )

      const audit = auditPricingLadderMonotonicity(dir)
      expect(audit.applicable).toBe(true)
      expect(audit.passed).toBe(true)
      expect(audit.inversions).toEqual([])
      expect(audit.message).toContain('$0.0750/credit')
      expect(audit.message).toContain('$0.0475/credit')
    })

    it('skips cleanly with zero false positives when no credit top-up pack is defined', () => {
      const dir = makeTempDir('aisaas-ladder-skip-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(
        join(dir, 'server', 'commerce.ts'),
        `export const PLANS = [
  { id: 'pro_monthly', mode: 'subscription', amountCents: 1900 },
  { id: 'lifetime', mode: 'one_time', amountCents: 4900 },
]
`,
        'utf8',
      )
      const audit = auditPricingLadderMonotonicity(dir)
      expect(audit.applicable).toBe(false)
      expect(audit.passed).toBe(true)
      expect(audit.skipped).toBe(true)
    })
  })

  describe('2. credits.cron_maintenance_wired', () => {
    it('fails when credits are used without triggers.crons or scheduled() maintenance handler', () => {
      const dir = makeTempDir('aisaas-cron-missing-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      mkdirSync(join(dir, 'database', 'migrations'), { recursive: true })
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify({ name: 'cron-missing', main: 'server/index.ts' }, null, 2),
        'utf8',
      )
      writeFileSync(
        join(dir, 'database', 'migrations', '0006_credits.sql'),
        'CREATE TABLE IF NOT EXISTS aisaas_credit_grants (grant_id TEXT PRIMARY KEY);',
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'index.ts'),
        `import { createCreditsLedger } from '@aisaaskit/kit/credits'\nexport const app = { fetch() {} }\nexport default app\n`,
        'utf8',
      )

      const audit = auditCreditsCronMaintenance(dir)
      expect(audit.applicable).toBe(true)
      expect(audit.passed).toBe(false)
      expect(audit.missing.length).toBe(3)
    })

    it('passes when wrangler.jsonc declares crons and server exports scheduled() calling runMaintenance()', () => {
      const dir = makeTempDir('aisaas-cron-jsonc-ok-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify(
          {
            name: 'cron-ok',
            main: 'server/index.ts',
            triggers: { crons: ['0 * * * *'] },
          },
          null,
          2,
        ),
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'index.ts'),
        `import { createCreditsLedger } from '@aisaaskit/kit/credits'
export async function scheduled(_event: unknown, env: { DB: any }) {
  const ledger = createCreditsLedger(env.DB)
  await ledger.runMaintenance()
}
export default { fetch() {}, scheduled }
`,
        'utf8',
      )

      const audit = auditCreditsCronMaintenance(dir)
      expect(audit.applicable).toBe(true)
      expect(audit.passed).toBe(true)
      expect(audit.crons).toEqual(['0 * * * *'])
      expect(audit.has_scheduled_handler).toBe(true)
      expect(audit.has_maintenance_call).toBe(true)
    })

    it('passes when wrangler.toml declares crons and scheduled() calls reclaimExpiredReservations + expireGrants', () => {
      const dir = makeTempDir('aisaas-cron-toml-ok-')
      mkdirSync(join(dir, 'worker'), { recursive: true })
      writeFileSync(
        join(dir, 'wrangler.toml'),
        `name = "cron-toml"\nmain = "worker/index.js"\n[triggers]\ncrons = ["15 * * * *"]\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'worker', 'index.js'),
        `import { createCreditsLedger } from '@aisaaskit/kit/credits'
export default {
  fetch() {},
  async scheduled(event, env) {
    const ledger = createCreditsLedger(env.DB)
    await ledger.reclaimExpiredReservations()
    await ledger.expireGrants()
  }
}
`,
        'utf8',
      )

      const audit = auditCreditsCronMaintenance(dir)
      expect(audit.applicable).toBe(true)
      expect(audit.passed).toBe(true)
      expect(audit.crons).toEqual(['15 * * * *'])
    })
  })

  describe('3. csp.cloudflare_insights_custom_domain', () => {
    it('fails when custom_domain: true is declared and HTML CSP script-src omits static.cloudflareinsights.com', async () => {
      const dir = makeTempDir('aisaas-csp-fail-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify(
          {
            name: 'custom-domain-site',
            routes: [{ pattern: 'example.com', custom_domain: true }],
          },
          null,
          2,
        ),
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'index.ts'),
        `const HTML_CSP = "default-src 'self'; script-src 'self'; connect-src 'self'"
export function attach(c: any) {
  c.header('Content-Security-Policy', HTML_CSP)
}
`,
        'utf8',
      )

      const audit = auditCloudflareInsightsCsp(dir)
      expect(audit.applicable).toBe(true)
      expect(audit.passed).toBe(false)
      expect(audit.violations).toHaveLength(1)
      expect(audit.message).toContain('static.cloudflareinsights.com')

      // Also verify array .join('; ') CSP style and project verify integration
      const appDir = await initToolFirstApp('CSP Fail App')
      const wPath = join(appDir, 'wrangler.jsonc')
      writeFileSync(
        wPath,
        readFileSync(wPath, 'utf8').replace(
          '"main": "server/index.ts",',
          '"main": "server/index.ts",\n  "routes": [{ "pattern": "csp-fail.example.com", "custom_domain": true }],',
        ),
        'utf8',
      )
      const sPath = join(appDir, 'server', 'index.ts')
      writeFileSync(
        sPath,
        readFileSync(sPath, 'utf8').replace(
          `"script-src 'self' https://static.cloudflareinsights.com"`,
          `"script-src 'self'"`,
        ),
        'utf8',
      )
      const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(verifyRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const cspCheck = JSON.parse(verifyRes.stdout).data.checks.find(
        (c: { id: string }) => c.id === 'csp.cloudflare_insights_custom_domain',
      )
      expect(cspCheck?.passed).toBe(false)
    })

    it('passes when custom_domain: true includes static.cloudflareinsights.com or only uses script-src none', () => {
      const dir = makeTempDir('aisaas-csp-pass-')
      mkdirSync(join(dir, 'worker'), { recursive: true })
      writeFileSync(
        join(dir, 'wrangler.toml'),
        `name = "custom-ok"\nroutes = [{ pattern = "ok.example.com", custom_domain = true }]\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'worker', 'index.ts'),
        `const HTML_CSP = "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com"
const API_CSP = "default-src 'none'; script-src 'none'"
export function attach(c: any) {
  c.header('Content-Security-Policy', HTML_CSP || API_CSP)
}
`,
        'utf8',
      )

      const audit = auditCloudflareInsightsCsp(dir)
      expect(audit.applicable).toBe(true)
      expect(audit.passed).toBe(true)
      expect(audit.violations).toEqual([])
    })

    it('skips cleanly when wrangler config does not declare custom_domain: true', () => {
      const dir = makeTempDir('aisaas-csp-skip-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(join(dir, 'wrangler.jsonc'), JSON.stringify({ name: 'workers-dev-only' }), 'utf8')
      writeFileSync(
        join(dir, 'server', 'index.ts'),
        `c.header('Content-Security-Policy', "default-src 'self'; script-src 'self'")\n`,
        'utf8',
      )
      const audit = auditCloudflareInsightsCsp(dir)
      expect(audit.applicable).toBe(false)
      expect(audit.passed).toBe(true)
      expect(audit.skipped).toBe(true)
    })
  })

  describe('4. qa billing welcomeCredits detection, pricing ladder & exhausted-credits contract', () => {
    it('auto-detects welcomeCredits from createCommerceCreditsHooks (literal or const) and defaults to 0', () => {
      expect(
        detectWelcomeCreditsFromSource(
          `const hooks = createCommerceCreditsHooks({ welcomeCredits: 25 })`,
        ),
      ).toBe(25)
      expect(
        detectWelcomeCreditsFromSource(
          `const WELCOME_BONUS = 40\nconst hooks = createCommerceCreditsHooks({ welcomeCredits: WELCOME_BONUS })`,
        ),
      ).toBe(40)
      expect(
        detectWelcomeCreditsFromSource(`const hooks = createCommerceCreditsHooks({})`),
      ).toBe(0)
    })

    it('surfaces expected_welcome_credits, pricing_ladder, and 429 limitScope="credits" / 402 diagnostics in qa billing --dry-run', async () => {
      const dir = makeTempDir('aisaas-qa-billing-v0330-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify({
          name: 'listvaro-demo',
          d1_databases: [{ binding: 'DB', database_name: 'listvaro-db', database_id: 'local-db' }],
        }),
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'commerce.ts'),
        `import { createCommerce, createCommerceCreditsHooks } from '@aisaaskit/kit'
export const PLANS = [
  { id: 'pro_monthly', mode: 'subscription', amountCents: 900, credits: 300 },
  { id: 'credits_pack', mode: 'one_time', amountCents: 1500, grantsPro: false, credits: 300 },
]
export const hooks = createCommerceCreditsHooks({ welcomeCredits: 25 })
export const commerce = createCommerce({ plans: PLANS, hooks })
export function handleDepleted(c: any) {
  return c.json({ ok: false, error: 'credits_exhausted', limitScope: 'credits' }, 429)
}
`,
        'utf8',
      )

      const detected = autoDetectBillingConfig(dir)
      expect(detected.expected_welcome_credits).toBe(25)
      expect(detected.pricing_ladder.applicable).toBe(true)
      expect(detected.pricing_ladder.passed).toBe(true)
      expect(detected.exhausted_credits_contract.uses_429_limit_scope_credits).toBe(true)
      expect(detected.exhausted_credits_contract.note).toContain('limitScope: "credits"')

      const dryRes = await runCli(['project', 'qa', 'billing', '--dir', dir, '--dry-run', '--json'])
      expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
      const parsed = JSON.parse(dryRes.stdout)
      expect(parsed.data.diagnostics.expected_welcome_credits).toBe(25)
      expect(parsed.data.diagnostics.pricing_ladder.passed).toBe(true)
      expect(parsed.data.diagnostics.exhausted_credits_contract.uses_429_limit_scope_credits).toBe(true)
      expect(parsed.data.planned_steps).toContain('pricing_ladder_monotonic')
    })

    it('detectExhaustedCreditsContract & classifyExhaustedCreditsResponse handle 402 and 429 limitScope="credits"', () => {
      const diag402 = detectExhaustedCreditsContract(
        `return c.json({ code: 'insufficient_credits' }, 402)`,
      )
      expect(diag402.uses_402).toBe(true)
      expect(diag402.http_statuses).toContain(402)

      expect(classifyExhaustedCreditsResponse(402, { code: 'insufficient_credits' })).toMatchObject({
        is_exhausted_credits: true,
        contract: 'http_402',
      })
      expect(
        classifyExhaustedCreditsResponse(429, { error: 'Out of credits', limitScope: 'credits' }),
      ).toMatchObject({
        is_exhausted_credits: true,
        contract: 'http_429_limit_scope_credits',
      })
      expect(
        classifyExhaustedCreditsResponse(429, { error: 'Rate limited', limitScope: 'ip' }),
      ).toMatchObject({
        is_exhausted_credits: false,
        contract: 'none',
      })
    })
  })

  describe('5. templates/tool-first default CF beacon CSP & hourly credits cron', () => {
    it('ships Cloudflare Web Analytics beacon CSP + hourly triggers.crons + scheduled runMaintenance() and passes project verify', async () => {
      const tplDir = resolve(REPO_ROOT, 'templates', 'tool-first')
      const serverTs = readFileSync(join(tplDir, 'server', 'index.ts'), 'utf8')
      const wrangler = readFileSync(join(tplDir, 'wrangler.jsonc'), 'utf8')

      expect(serverTs).toContain('https://static.cloudflareinsights.com')
      expect(serverTs).toContain('https://cloudflareinsights.com')
      expect(serverTs).toContain('export async function scheduled(')
      expect(serverTs).toContain('ledger.runMaintenance()')
      expect(wrangler).toContain('"crons": ["0 * * * *"]')

      const appDir = await initToolFirstApp('Clean Defaults App')
      const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
      const parsed = JSON.parse(verifyRes.stdout)
      expect(parsed.data.passed).toBe(true)
      const cronCheck = parsed.data.checks.find(
        (c: { id: string }) => c.id === 'credits.cron_maintenance_wired',
      )
      expect(cronCheck?.passed).toBe(true)
    })
  })
})
