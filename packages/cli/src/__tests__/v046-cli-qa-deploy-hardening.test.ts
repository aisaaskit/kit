import { execFileSync, execSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  ensureWranglerTriggersCronsInSource,
  inspectWranglerNamedEnvCrons,
  WRANGLER_NAMED_ENV_CRONS_HINT,
} from '../core/wrangler.js'
import { parseJsonc } from '../core/yaml.js'
import { runCli } from '../index.js'
import { addCreditsCapability } from '../services/project/capabilities/index.js'
import { auditCreditsCronMaintenance } from '../services/project/credits-governance.js'
import { isPrivateNoindexAppRoute, robotsPolicy } from '../services/project/qa/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const PUBLIC_FILLER = Array.from({ length: 75 }, (_, i) => `verified-public-word-${i + 1}`).join(' ')
const SHORT_GUEST_GATE =
  'Sign in to manage your workspace settings, review invoices, and access private requests.'

function buildHtml(opts: {
  title: string
  canonical: string
  body: string
  robots?: string
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${opts.title}</title>
  ${opts.robots ? `<meta name="robots" content="${opts.robots}" />` : ''}
  <link rel="canonical" href="${opts.canonical}" />
  <link rel="icon" href="/favicon.svg" />
</head>
<body>
  <main>
    <h1>${opts.title}</h1>
    <p>${opts.body}</p>
  </main>
</body>
</html>`
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe('v0.4.6 CLI QA, Verify & Deploy Hardening', () => {
  describe('1. Wrangler v4 named-env triggers.crons inheritance guard & auto-wiring', () => {
    it('fails project verify (wrangler.named_env_crons) when top-level triggers.crons is not repeated in env.production / env.sandbox (JSONC & TOML)', async () => {
      const root = makeTempDir('aisaas-v046-crons-verify-')
      const appDir = join(root, 'intake-chase-demo')
      const initRes = await runCli(
        ['project', 'init', 'Intake Chase Demo', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // project init propagates top-level triggers.crons into env.sandbox and env.production -> passes verify
      const initialVerify = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(initialVerify.exitCode).toBe(EXIT_CODES.OK)
      const initialCheck = JSON.parse(initialVerify.stdout).data.checks.find(
        (c: { id: string }) => c.id === 'wrangler.named_env_crons',
      )
      expect(initialCheck?.passed).toBe(true)

      // Strip triggers from env.production & env.sandbox to reproduce Wrangler v4 IntakeChase pitfall
      const wranglerPath = join(appDir, 'wrangler.jsonc')
      const parsedCfg = parseJsonc(readFileSync(wranglerPath, 'utf8')) as {
        triggers?: { crons?: string[] }
        env?: {
          sandbox?: { triggers?: { crons?: string[] } }
          production?: { triggers?: { crons?: string[] } }
        }
      }
      delete parsedCfg.env?.sandbox?.triggers
      delete parsedCfg.env?.production?.triggers
      writeFileSync(wranglerPath, JSON.stringify(parsedCfg, null, 2) + '\n', 'utf8')

      const failVerify = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(failVerify.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const failEnvelope = JSON.parse(failVerify.stdout) as {
        error: { hint?: string }
        data: {
          checks: Array<{
            id: string
            passed: boolean
            message: string
            details?: { missing_named_envs?: Array<{ file: string; env: string }> }
          }>
        }
      }
      const failedCronCheck = failEnvelope.data.checks.find(
        (c) => c.id === 'wrangler.named_env_crons',
      )
      expect(failedCronCheck?.passed).toBe(false)
      expect(failedCronCheck?.message).toContain('Wrangler v4 does not inherit top-level triggers.crons')
      expect(failedCronCheck?.details?.missing_named_envs).toEqual([
        { file: 'wrangler.jsonc', env: 'sandbox' },
        { file: 'wrangler.jsonc', env: 'production' },
      ])
      expect(failEnvelope.error.hint).toBe(WRANGLER_NAMED_ENV_CRONS_HINT)

      // Add triggers.crons only to sandbox -> still fails for production alone
      parsedCfg.env!.sandbox!.triggers = { crons: ['0 * * * *'] }
      writeFileSync(wranglerPath, JSON.stringify(parsedCfg, null, 2) + '\n', 'utf8')
      const prodMissingAudit = inspectWranglerNamedEnvCrons(appDir)
      expect(prodMissingAudit.passed).toBe(false)
      expect(prodMissingAudit.missing_named_envs).toEqual([
        { file: 'wrangler.jsonc', env: 'production' },
      ])

      // Add triggers.crons to production -> passes again
      parsedCfg.env!.production!.triggers = { crons: ['0 * * * *'] }
      writeFileSync(wranglerPath, JSON.stringify(parsedCfg, null, 2) + '\n', 'utf8')
      const fixedAudit = inspectWranglerNamedEnvCrons(appDir)
      expect(fixedAudit.passed).toBe(true)
      expect(fixedAudit.missing_named_envs).toEqual([])

      // Also verify TOML detection + skip behavior for single-env workers
      const tomlDir = makeTempDir('aisaas-v046-crons-toml-')
      writeFileSync(
        join(tomlDir, 'wrangler.toml'),
        `name = "chase-worker"
main = "server/index.ts"

[triggers]
crons = ["*/15 * * * *"]

[env.sandbox]
name = "chase-worker-sandbox"

[env.production]
name = "chase-worker-prod"
`,
        'utf8',
      )
      const tomlFail = inspectWranglerNamedEnvCrons(tomlDir)
      expect(tomlFail.applicable).toBe(true)
      expect(tomlFail.passed).toBe(false)
      expect(tomlFail.missing_named_envs.map((m) => m.env)).toEqual(['sandbox', 'production'])

      writeFileSync(
        join(tomlDir, 'wrangler.toml'),
        readFileSync(join(tomlDir, 'wrangler.toml'), 'utf8') +
          `\n[env.sandbox.triggers]\ncrons = ["*/15 * * * *"]\n\n[env.production.triggers]\ncrons = ["*/15 * * * *"]\n`,
        'utf8',
      )
      const tomlPass = inspectWranglerNamedEnvCrons(tomlDir)
      expect(tomlPass.applicable).toBe(true)
      expect(tomlPass.passed).toBe(true)

      // Single-env worker with top-level crons (no named env.sandbox/production) -> skipped / passes
      const singleEnvDir = makeTempDir('aisaas-v046-crons-single-')
      writeFileSync(
        join(singleEnvDir, 'wrangler.jsonc'),
        JSON.stringify({ name: 'single-worker', triggers: { crons: ['0 * * * *'] } }, null, 2),
        'utf8',
      )
      const singleAudit = inspectWranglerNamedEnvCrons(singleEnvDir)
      expect(singleAudit.applicable).toBe(false)
      expect(singleAudit.skipped).toBe(true)
      expect(singleAudit.passed).toBe(true)
    })

    it('addCreditsCapability injects triggers.crons into top-level AND declared env.sandbox / env.production blocks idempotently', () => {
      const dir = makeTempDir('aisaas-v046-credits-wrangler-')
      mkdirSync(join(dir, '.aisaas'), { recursive: true })
      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        `export default { projectId: 'credits-wrangler-app', capabilities: ['analytics'] }\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, '.aisaas', 'profile.yaml'),
        `project_id: credits-wrangler-app\ncapabilities:\n  - analytics\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        `{
  // Keep user comments intact
  "name": "credits-wrangler-app",
  "main": "server/index.ts",
  "env": {
    "sandbox": {
      "name": "credits-wrangler-app-sandbox"
    },
    "production": {
      "name": "credits-wrangler-app-production"
    }
  }
}
`,
        'utf8',
      )
      writeFileSync(join(dir, 'server', 'index.ts'), `export default { fetch() { return new Response('ok') } }\n`, 'utf8')

      const first = addCreditsCapability(dir)
      expect(first.files_written).toContain('wrangler.jsonc')
      const updated = readFileSync(join(dir, 'wrangler.jsonc'), 'utf8')
      expect(updated).toContain('// Keep user comments intact')

      const audit = inspectWranglerNamedEnvCrons(dir)
      expect(audit.applicable).toBe(true)
      expect(audit.passed).toBe(true)
      expect(audit.files[0]?.top_level_crons).toEqual(['0 * * * *'])
      expect(audit.files[0]?.named_env_crons).toEqual({
        sandbox: ['0 * * * *'],
        production: ['0 * * * *'],
      })

      // Idempotent second run
      const second = addCreditsCapability(dir)
      expect(second.already_enabled).toBe(true)
      expect(second.files_written).toEqual([])

      // Also verify TOML auto-wiring helper
      const tomlSource = `name = "toml-credits"\n[env.sandbox]\nname = "toml-credits-sbx"\n[env.production]\nname = "toml-credits-prod"\n`
      const tomlInjected = ensureWranglerTriggersCronsInSource(tomlSource, '.toml')
      expect(tomlInjected.changed).toBe(true)
      expect(tomlInjected.updatedScopes).toEqual(['top-level', 'env.sandbox', 'env.production'])
      expect(tomlInjected.next).toContain('[triggers]\ncrons = ["0 * * * *"]')
      expect(tomlInjected.next).toContain('[env.sandbox.triggers]\ncrons = ["0 * * * *"]')
      expect(tomlInjected.next).toContain('[env.production.triggers]\ncrons = ["0 * * * *"]')
      const tomlSecond = ensureWranglerTriggersCronsInSource(tomlInjected.next, '.toml')
      expect(tomlSecond.changed).toBe(false)
    })

    it('credits.cron_maintenance_wired supports named-env-only crons and warns when a declared named env lacks triggers.crons', () => {
      const dir = makeTempDir('aisaas-v046-credits-gov-')
      mkdirSync(join(dir, 'server'), { recursive: true })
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

      // 1. Named-env only crons (no top-level crons), both sandbox & production configured -> passes with 0 warnings
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify(
          {
            name: 'named-only-credits',
            main: 'server/index.ts',
            env: {
              sandbox: { name: 'named-only-sbx', triggers: { crons: ['0 * * * *'] } },
              production: { name: 'named-only-prod', triggers: { crons: ['0 * * * *'] } },
            },
          },
          null,
          2,
        ),
        'utf8',
      )
      const allNamedOk = auditCreditsCronMaintenance(dir)
      expect(allNamedOk.passed).toBe(true)
      expect(allNamedOk.crons).toEqual(['0 * * * *'])
      expect(allNamedOk.missing_named_env_crons).toEqual([])
      expect(allNamedOk.warnings).toEqual([])

      // 2. Sandbox has crons (or top-level has crons) but env.production is missing triggers.crons -> emits warning
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify(
          {
            name: 'named-only-credits',
            main: 'server/index.ts',
            env: {
              sandbox: { name: 'named-only-sbx', triggers: { crons: ['0 * * * *'] } },
              production: { name: 'named-only-prod' },
            },
          },
          null,
          2,
        ),
        'utf8',
      )
      const prodMissingWarn = auditCreditsCronMaintenance(dir)
      expect(prodMissingWarn.passed).toBe(true)
      expect(prodMissingWarn.missing_named_env_crons).toEqual([
        { file: 'wrangler.jsonc', env: 'production' },
      ])
      expect(prodMissingWarn.warnings?.length).toBe(1)
      expect(prodMissingWarn.warnings?.[0]).toContain('env.production')
      expect(prodMissingWarn.warnings?.[0]).toContain('Wrangler v4')
    })
  })

  describe('2. qa smoke & qa walkthrough private/noindex app route exemptions', () => {
    it('classifies private/app noindex routes accurately without false positives on public SEO routes', () => {
      for (const privateRoute of [
        '/account',
        '/account/',
        '/account/api-keys',
        '/billing',
        '/billing/success',
        '/login',
        '/logout',
        '/signup',
        '/manage',
        '/manage/req-123',
        '/portal/token-abc',
        '/admin',
        '/admin/users',
        '/app',
        '/app/workspace',
        '/dashboard',
        '/dashboard/overview',
        '/settings',
        '/settings/security',
        '/404',
      ]) {
        expect(isPrivateNoindexAppRoute(privateRoute), privateRoute).toBe(true)
      }

      for (const publicRoute of [
        '/',
        '/pricing',
        '/about',
        '/vs/competitor',
        '/client-onboarding-checklist',
        '/portal',
        '/portal-software',
        '/app-checklist',
        '/manage-invoices-guide',
        '/dashboard-templates',
        '/login-security-guide',
      ]) {
        expect(isPrivateNoindexAppRoute(publicRoute), publicRoute).toBe(false)
      }

      expect(robotsPolicy('https://intakechase.com/account', 'production')).toEqual({
        requireNoindex: false,
        allowNoindex: true,
        privateAppRoute: true,
      })
      expect(robotsPolicy('https://intakechase.com/pricing', 'production')).toEqual({
        requireNoindex: false,
        allowNoindex: false,
      })
      expect(robotsPolicy('https://sandbox.intakechase.com/account', 'sandbox')).toEqual({
        requireNoindex: true,
        allowNoindex: true,
        privateAppRoute: true,
      })
    })

    it('exempts private noindex routes from smoke.noindex and 60-word floor in qa smoke & qa walkthrough while keeping public routes and HTTP 200 strictly enforced', async () => {
      let port = 0
      const srv = createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const origin = `http://127.0.0.1:${port}`
        if (pathname === '/favicon.svg') {
          res.writeHead(200, { 'content-type': 'image/svg+xml' })
          res.end('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
          return
        }
        if (pathname === '/manage/broken-500') {
          res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' })
          res.end(
            buildHtml({
              title: 'Server Error',
              canonical: `${origin}/manage/broken-500`,
              body: SHORT_GUEST_GATE,
              robots: 'noindex, nofollow',
            }),
          )
          return
        }
        if (pathname === '/pricing') {
          // Public route accidentally marked noindex -> MUST FAIL!
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(
            buildHtml({
              title: 'Pricing — IntakeChase',
              canonical: `${origin}/pricing`,
              body: PUBLIC_FILLER,
              robots: 'noindex, nofollow',
            }),
          )
          return
        }
        if (pathname === '/vs/competitor') {
          // Public route with thin < 60 words -> MUST FAIL!
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(
            buildHtml({
              title: 'IntakeChase vs Competitor',
              canonical: `${origin}/vs/competitor`,
              body: SHORT_GUEST_GATE,
            }),
          )
          return
        }
        if (pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(
            buildHtml({
              title: 'IntakeChase — Client Document Collection',
              canonical: `${origin}/`,
              body: PUBLIC_FILLER,
            }),
          )
          return
        }
        // Private routes: noindex, nofollow + short guest gate (< 60 words)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(
          buildHtml({
            title: `Workspace ${pathname}`,
            canonical: `${origin}${pathname}`,
            body: SHORT_GUEST_GATE,
            robots: 'noindex, nofollow',
          }),
        )
      })

      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
      port = (srv.address() as AddressInfo).port
      const origin = `http://127.0.0.1:${port}`

      try {
        // 1. qa smoke across public root + private app routes in production -> PASSES
        const smokeOk = await runCli([
          'project', 'qa',
          'smoke',
          '--url',
          origin,
          '--env',
          'production',
          '--paths',
          '/,/billing,/account,/login,/manage,/manage/req-1,/portal/tok-1,/admin,/dashboard,/settings,/404',
          '--json',
        ])
        expect(smokeOk.exitCode).toBe(EXIT_CODES.OK)
        const smokeOkData = JSON.parse(smokeOk.stdout).data as {
          passed: boolean
          failed_pages: number
          pages: Array<{
            path: string
            passed: boolean
            checks: Array<{ id: string; passed: boolean; message: string }>
          }>
        }
        expect(smokeOkData.passed).toBe(true)
        expect(smokeOkData.failed_pages).toBe(0)
        const accountPage = smokeOkData.pages.find((p) => p.path === '/account')
        expect(accountPage?.passed).toBe(true)
        expect(accountPage?.checks.find((c) => c.id === 'smoke.noindex')?.passed).toBe(true)
        expect(accountPage?.checks.find((c) => c.id === 'smoke.ssr_word_count')?.passed).toBe(true)
        expect(accountPage?.checks.find((c) => c.id === 'smoke.ssr_word_count')?.message).toContain(
          'exempt',
        )

        // 2. Private route returning HTTP 500 STILL FAILS smoke.http_ok
        const private500 = await runCli([
          'project', 'qa',
          'smoke',
          '--url',
          `${origin}/manage/broken-500`,
          '--env',
          'production',
          '--json',
        ])
        expect(private500.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const p500Checks = JSON.parse(private500.stdout).data.checks as Array<{
          id: string
          passed: boolean
        }>
        expect(p500Checks.find((c) => c.id === 'smoke.http_ok')?.passed).toBe(false)

        // 3. Public route /pricing with accidental noindex STILL FAILS smoke.noindex
        const publicNoindex = await runCli([
          'project', 'qa',
          'smoke',
          '--url',
          `${origin}/pricing`,
          '--env',
          'production',
          '--json',
        ])
        expect(publicNoindex.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const pubNoindexChecks = JSON.parse(publicNoindex.stdout).data.checks as Array<{
          id: string
          passed: boolean
        }>
        expect(pubNoindexChecks.find((c) => c.id === 'smoke.noindex')?.passed).toBe(false)

        // 4. Public route /vs/competitor with < 60 words STILL FAILS smoke.ssr_word_count
        const publicThin = await runCli([
          'project', 'qa',
          'smoke',
          '--url',
          `${origin}/vs/competitor`,
          '--env',
          'production',
          '--json',
        ])
        expect(publicThin.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const pubThinChecks = JSON.parse(publicThin.stdout).data.checks as Array<{
          id: string
          passed: boolean
        }>
        expect(pubThinChecks.find((c) => c.id === 'smoke.ssr_word_count')?.passed).toBe(false)

        // 5. qa walkthrough --env production --paths /,/billing,/account,/login,/manage -> live-smoke PASSES!
        const walkRoot = makeTempDir('aisaas-v046-walkthrough-')
        const walkDir = join(walkRoot, 'intakechase-walkthrough')
        const walkInit = await runCli(
          [
            'project',
            'init',
            'IntakeChase Walkthrough',
            '--template',
            'tool-first',
            '--dir',
            walkDir,
            '--json',
          ],
          { cwd: walkRoot },
        )
        expect(walkInit.exitCode).toBe(EXIT_CODES.OK)
        const walkOk = await runCli([
          'project', 'qa',
          'walkthrough',
          '--dir',
          walkDir,
          '--url',
          origin,
          '--env',
          'production',
          '--paths',
          '/,/billing,/account,/login,/manage',
          '--json',
        ])
        expect(walkOk.exitCode).toBe(EXIT_CODES.OK)
        const walkJourneys = JSON.parse(walkOk.stdout).data.journeys as Array<{
          id: string
          status: string
          detail: string
        }>
        const liveSmoke = walkJourneys.find((j) => j.id === 'live-smoke')
        expect(liveSmoke?.status).toBe('passed')

        // 6. qa walkthrough --env production --paths /,/pricing fails live-smoke when /pricing is noindex
        const walkFail = await runCli([
          'project', 'qa',
          'walkthrough',
          '--dir',
          walkDir,
          '--url',
          origin,
          '--env',
          'production',
          '--paths',
          '/,/pricing',
          '--json',
        ])
        expect(walkFail.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const walkFailJourneys = JSON.parse(walkFail.stdout).data.journeys as Array<{
          id: string
          status: string
          detail: string
        }>
        const liveSmokeFail = walkFailJourneys.find((j) => j.id === 'live-smoke')
        expect(liveSmokeFail?.status).toBe('failed')
        expect(liveSmokeFail?.detail).toContain('/pricing')
      } finally {
        await new Promise<void>((r) => srv.close(() => r()))
      }
    })
  })

  describe('3. deploy plan dirty file disclosure for DIRTY_GIT_HEAD', () => {
    it('discloses exact dirty_files (including aisaas.lock & .aisaas/profile.yaml, capped at 10) in blocker_details, hint, and notices', async () => {
      const root = makeTempDir('aisaas-v046-dirty-')
      const appDir = join(root, 'dirty-disclosure-app')
      const initRes = await runCli(
        ['project', 'init', 'Dirty Disclosure App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      execFileSync('git', ['init', '-b', 'main', '-q'], { cwd: appDir })
      execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: appDir })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: appDir })
      execFileSync('git', ['add', '-A'], { cwd: appDir })
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: appDir })

      // 1. Modify aisaas.lock (the exact IntakeChase graph export scenario)
      writeFileSync(
        join(appDir, 'aisaas.lock'),
        readFileSync(join(appDir, 'aisaas.lock'), 'utf8') + '\n# modified-by-graph-export\n',
        'utf8',
      )

      const planRes = await runCli(['project', 'deploy', 'plan', '--dir', appDir, '--env', 'sandbox', '--json'], {
        cwd: root,
      })
      expect(planRes.exitCode).toBe(EXIT_CODES.OK)
      const parsed = JSON.parse(planRes.stdout) as {
        notices: string[]
        data: {
          plan_id: string
          blockers: string[]
          dirty_files?: string[]
          blocker_details?: {
            DIRTY_GIT_HEAD?: { dirty_files: string[]; hint: string }
          }
          hint?: string
        }
      }
      expect(parsed.data.blockers).toContain('DIRTY_GIT_HEAD')
      expect(parsed.data.dirty_files).toEqual(['aisaas.lock'])
      expect(parsed.data.blocker_details?.DIRTY_GIT_HEAD).toEqual({
        dirty_files: ['aisaas.lock'],
        hint: 'Uncommitted changes in: aisaas.lock (commit or stash before planning)',
      })
      expect(parsed.data.hint).toBe(
        'Uncommitted changes in: aisaas.lock (commit or stash before planning)',
      )
      expect(
        parsed.notices.some(
          (n) =>
            n.includes('DIRTY_GIT_HEAD') &&
            n.includes('Uncommitted changes in: aisaas.lock'),
        ),
      ).toBe(true)

      // 2. Pushing that preview plan surfaces dirty_files + hint in error and data
      const pushRes = await runCli(
        ['project', 'deploy', 'push', '--dir', appDir, '--env', 'sandbox', '--plan', parsed.data.plan_id, '--json'],
        { cwd: root },
      )
      expect(pushRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const pushParsed = JSON.parse(pushRes.stdout) as {
        error: { code: string; reason: string; hint?: string }
        data: { dirty_files?: string[]; preview_blockers?: string[] }
      }
      expect(pushParsed.error.code).toBe('PLAN_PREVIEW_ONLY')
      expect(pushParsed.data.dirty_files).toEqual(['aisaas.lock'])
      expect(pushParsed.error.hint).toBe(
        'Uncommitted changes in: aisaas.lock (commit or stash before planning)',
      )
      expect(pushParsed.error.reason).toContain('aisaas.lock')

      // 3. Also catches modified .aisaas/profile.yaml AND caps dirty_files at 10 paths
      writeFileSync(
        join(appDir, '.aisaas', 'profile.yaml'),
        readFileSync(join(appDir, '.aisaas', 'profile.yaml'), 'utf8') + '\n# profile-change\n',
        'utf8',
      )
      for (let i = 1; i <= 12; i++) {
        writeFileSync(join(appDir, `extra-dirty-${String(i).padStart(2, '0')}.txt`), 'x\n', 'utf8')
      }
      const cappedPlan = await runCli(['project', 'deploy', 'plan', '--dir', appDir, '--env', 'sandbox', '--json'], {
        cwd: root,
      })
      const cappedData = JSON.parse(cappedPlan.stdout).data as {
        dirty_files?: string[]
        blocker_details?: { DIRTY_GIT_HEAD?: { dirty_files: string[] } }
      }
      expect(cappedData.dirty_files?.length).toBe(10)
      expect(cappedData.dirty_files).toContain('.aisaas/profile.yaml')
      expect(cappedData.blocker_details?.DIRTY_GIT_HEAD?.dirty_files.length).toBe(10)
    })
  })

  describe('4. deploy push --json consistent top-level release_id, version_id & deployed_url', () => {
    it('populates release_id, version_id, provider_version_id, and deployed_url at top level of data (both with and without --verify) while keeping nested release & verification intact', async () => {
      const root = makeTempDir('aisaas-v046-push-fields-')
      const appDir = join(root, 'push-fields-app')
      const binDir = makeTempDir('aisaas-v046-bin-')

      const initRes = await runCli(
        [
          'project',
          'init',
          'Push Fields App',
          '--template',
          'tool-first',
          '--domain',
          'push-fields.test',
          '--dir',
          appDir,
          '--json',
        ],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Replace placeholder production & sandbox D1 IDs with valid UUIDs so env check is non-preview
      const wranglerPath = join(appDir, 'wrangler.jsonc')
      writeFileSync(
        wranglerPath,
        readFileSync(wranglerPath, 'utf8')
          .replace('sandbox-push-fields-app-d1', '11111111-aaaa-4bbb-8ccc-111111111111')
          .replace('prod-push-fields-app-d1', '22222222-aaaa-4bbb-8ccc-222222222222'),
        'utf8',
      )

      // Create built dist/ assets matching homepage
      mkdirSync(join(appDir, 'dist', 'assets'), { recursive: true })
      if (existsSync(join(appDir, 'public'))) {
        cpSync(join(appDir, 'public'), join(appDir, 'dist'), { recursive: true })
      }
      writeFileSync(
        join(appDir, 'dist', 'assets', 'bundle-12345678.js'),
        'console.log("ok");\n',
        'utf8',
      )
      writeFileSync(
        join(appDir, 'dist', 'index.html'),
        '<!doctype html><html><head><title>Push Fields App</title><script type="module" src="/assets/bundle-12345678.js"></script></head><body><h1>Push Fields App</h1></body></html>\n',
        'utf8',
      )

      execSync(
        'git init -b main && git add . && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m init',
        { cwd: appDir, stdio: 'ignore' },
      )

      const srv = createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        if (pathname === '/api/health') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (pathname === '/assets/bundle-12345678.js') {
          res.writeHead(200, { 'content-type': 'application/javascript' })
          res.end('console.log("ok");\n')
          return
        }
        if (pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(
            '<!doctype html><html><head><title>Push Fields App</title><script type="module" src="/assets/bundle-12345678.js"></script></head><body><h1>Push Fields App</h1></body></html>',
          )
          return
        }
        res.writeHead(404)
        res.end('Not found')
      })
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
      const mockOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`

      const expectedVersionId = 'abcdef12-3456-4789-8abc-def012345678'
      const mockWrangler = join(binDir, 'mock-wrangler.sh')
      writeFileSync(
        mockWrangler,
        `#!/usr/bin/env bash
if [ "$2" = "--dry-run" ]; then
  cp server/index.ts "$4/index.js"
  exit 0
fi
echo "Uploaded push-fields-app-production (0.42 sec)"
echo "  push-fields.test (custom domain)"
echo "Current Version ID: ${expectedVersionId}"
`,
        'utf8',
      )
      chmodSync(mockWrangler, 0o755)

      const fakeHome = makeTempDir('aisaas-v046-home-')
      const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
      const prevBin = process.env.AISAAS_WRANGLER_BIN
      const prevHome = process.env.HOME
      const prevAisaasHome = process.env.AISAAS_HOME_DIR
      const prevAisaasConfig = process.env.AISAAS_CONFIG_DIR
      const prevConsoleToken = process.env.AISAAS_CONTROL_PLANE_TOKEN
      const prevConsoleUrl = process.env.AISAAS_CONTROL_PLANE_URL
      const prevLiveConsoleToken = process.env.AISAAS_CONSOLE_TOKEN
      const prevLiveConsoleUrl = process.env.AISAAS_CONSOLE_URL
      const prevDashboardUrl = process.env.AISAAS_DASHBOARD_URL
      try {
        process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
        process.env.AISAAS_WRANGLER_BIN = mockWrangler
        process.env.HOME = fakeHome
        process.env.AISAAS_HOME_DIR = fakeHome
        process.env.AISAAS_CONFIG_DIR = join(fakeHome, '.config', 'aisaas')
        delete process.env.AISAAS_CONTROL_PLANE_TOKEN
        delete process.env.AISAAS_CONTROL_PLANE_URL
        delete process.env.AISAAS_CONSOLE_TOKEN
        delete process.env.AISAAS_CONSOLE_URL
        delete process.env.AISAAS_DASHBOARD_URL

        const planRes = await runCli(
          ['project', 'deploy', 'plan', '--env', 'production', '--dir', appDir, '--json'],
          { cwd: root },
        )
        expect(planRes.exitCode).toBe(EXIT_CODES.OK)
        const planData = JSON.parse(planRes.stdout).data as {
          plan_id: string
          preview_only: boolean
        }
        expect(planData.preview_only).toBe(false)

        // 1. deploy push --env production --plan ... --verify --json
        const pushVerifyRes = await runCli(
          [
            'project', 'deploy',
            'push',
            '--env',
            'production',
            '--plan',
            planData.plan_id,
            '--approval-token',
            'tok-prod-verify-001',
            '--site-url',
            mockOrigin,
            '--verify',
            '--dir',
            appDir,
            '--json',
          ],
          { cwd: root },
        )
        expect(pushVerifyRes.exitCode).toBe(EXIT_CODES.OK)
        const pushVerifyData = JSON.parse(pushVerifyRes.stdout).data as {
          deployed: boolean
          remote_applied: boolean
          release_id: string
          version_id: string
          provider_version_id: string
          deployed_url: string
          release: {
            release_id: string
            provider_version_id: string
            deployed_url: string
          }
          verification: {
            verified: boolean
            latest_release: { release_id: string; provider_version_id: string }
          }
        }
        expect(pushVerifyData.deployed).toBe(true)
        expect(pushVerifyData.remote_applied).toBe(true)
        expect(pushVerifyData.release_id).toMatch(/^rel-production-/)
        expect(pushVerifyData.release_id).toBe(pushVerifyData.release.release_id)
        expect(pushVerifyData.version_id).toBe(expectedVersionId)
        expect(pushVerifyData.provider_version_id).toBe(expectedVersionId)
        expect(pushVerifyData.release.provider_version_id).toBe(expectedVersionId)
        expect(pushVerifyData.deployed_url).toBe('https://push-fields.test')
        expect(pushVerifyData.release.deployed_url).toBe('https://push-fields.test')
        expect(pushVerifyData.verification.verified).toBe(true)
        expect(pushVerifyData.verification.latest_release.release_id).toBe(
          pushVerifyData.release_id,
        )

        // 2. deploy push without --verify also populates top-level fields identically
        const pushNoVerifyRes = await runCli(
          [
            'project', 'deploy',
            'push',
            '--env',
            'production',
            '--plan',
            planData.plan_id,
            '--approval-token',
            'tok-prod-noverify-002',
            '--site-url',
            mockOrigin,
            '--dir',
            appDir,
            '--json',
          ],
          { cwd: root },
        )
        expect(pushNoVerifyRes.exitCode).toBe(EXIT_CODES.OK)
        const pushNoVerifyData = JSON.parse(pushNoVerifyRes.stdout).data as {
          release_id: string
          version_id: string
          provider_version_id: string
          deployed_url: string
          release: { release_id: string; provider_version_id: string; deployed_url: string }
        }
        expect(pushNoVerifyData.release_id).toBe(pushNoVerifyData.release.release_id)
        expect(pushNoVerifyData.version_id).toBe(expectedVersionId)
        expect(pushNoVerifyData.provider_version_id).toBe(expectedVersionId)
        expect(pushNoVerifyData.deployed_url).toBe('https://push-fields.test')
      } finally {
        await new Promise<void>((r) => srv.close(() => r()))
        if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
        else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
        if (prevAisaasHome === undefined) delete process.env.AISAAS_HOME_DIR
        else process.env.AISAAS_HOME_DIR = prevAisaasHome
        if (prevAisaasConfig === undefined) delete process.env.AISAAS_CONFIG_DIR
        else process.env.AISAAS_CONFIG_DIR = prevAisaasConfig
        if (prevConsoleToken === undefined) delete process.env.AISAAS_CONTROL_PLANE_TOKEN
        else process.env.AISAAS_CONTROL_PLANE_TOKEN = prevConsoleToken
        if (prevConsoleUrl === undefined) delete process.env.AISAAS_CONTROL_PLANE_URL
        else process.env.AISAAS_CONTROL_PLANE_URL = prevConsoleUrl
        if (prevLiveConsoleToken === undefined) delete process.env.AISAAS_CONSOLE_TOKEN
        else process.env.AISAAS_CONSOLE_TOKEN = prevLiveConsoleToken
        if (prevLiveConsoleUrl === undefined) delete process.env.AISAAS_CONSOLE_URL
        else process.env.AISAAS_CONSOLE_URL = prevLiveConsoleUrl
        if (prevDashboardUrl === undefined) delete process.env.AISAAS_DASHBOARD_URL
        else process.env.AISAAS_DASHBOARD_URL = prevDashboardUrl
      }
    }, 20_000)
  })
})
