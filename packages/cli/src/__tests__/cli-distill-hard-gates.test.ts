import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../index.js'
import { auditHtmlDocument } from '../services/project/seo-audit.js'
import {
  auditByoVsManagedParity,
  auditIndexNowKeyPinned,
  auditLocalSdkVersionDrift,
  auditNoCfRedirectError,
  auditNoUntrustedXff,
  auditWranglerProdHygiene,
} from '../services/project/distill-gates.js'
import { evaluateActiveExperimentScopeGuard } from '../services/project/deploy/experiment-guard.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR || '/var/tmp'
  const dir = mkdtempSync(join(base, prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures
    }
  }
})

describe('CLI Distill Hard Gates (6 hard gates + P1-2 geo sweep --byok fail-closed)', () => {
  describe('1. qa seo: seo.bing_permanent_verification & geo.utf8_static_text_headers', () => {
    const validHtml = (msValidate?: string) => `<!doctype html>
<html lang="en">
<head>
  <title>Demo Tool — Fast Online Checker</title>
  <meta name="description" content="Fast online verification tool for modern SaaS teams." />
  <link rel="canonical" href="https://demo.example.com/" />
  <meta name="robots" content="index, follow, max-image-preview:large" />
  <meta property="og:image" content="https://demo.example.com/og.png" />
  <meta name="twitter:image" content="https://demo.example.com/og.png" />
  ${msValidate ? `<meta name="msvalidate.01" content="${msValidate}" />` : ''}
</head>
<body>
  <h1>Demo Tool</h1>
  <p>Short answer: ${'word '.repeat(70)}</p>
</body>
</html>`

    it('enforces Bing dual verification on production and charset=utf-8 headers on robots/llms/sitemap', () => {
      // Production missing BingSiteAuth.xml + msvalidate.01 + missing charset=utf-8 -> fails both gates
      const failReport = auditHtmlDocument(validHtml(), {
        url: 'https://demo.example.com/',
        statusCode: 200,
        robotsTxt: 'User-agent: *\nAllow: /\n',
        llmsTxt: '# Demo\n\n> Summary\n\n- [Home](https://demo.example.com/)\n',
        sitemapXml: '<urlset><url><loc>https://demo.example.com/</loc></url></urlset>',
        bingSiteAuthXml: null,
        bingSiteAuthStatus: 404,
        requireBingVerification: true,
        staticTextContentTypes: {
          robots: 'text/plain',
          llms: 'text/plain; charset=utf-8',
          sitemap: 'application/xml',
          bingSiteAuth: null,
        },
      })
      const bingFail = failReport.checks.find((c) => c.id === 'seo.bing_permanent_verification')
      const utf8Fail = failReport.checks.find((c) => c.id === 'geo.utf8_static_text_headers')
      expect(bingFail?.passed).toBe(false)
      expect(utf8Fail?.passed).toBe(false)
      expect(utf8Fail?.message).toContain('/robots.txt')
      expect(utf8Fail?.message).toContain('/sitemap.xml')

      // Production with matching BingSiteAuth.xml + msvalidate.01 + all charset=utf-8 -> passes
      const okReport = auditHtmlDocument(validHtml('AABBCCDD11223344'), {
        url: 'https://demo.example.com/',
        statusCode: 200,
        robotsTxt: 'User-agent: *\nAllow: /\n',
        llmsTxt: '# Demo\n\n> Summary\n\n- [Home](https://demo.example.com/)\n',
        sitemapXml: '<urlset><url><loc>https://demo.example.com/</loc></url></urlset>',
        bingSiteAuthXml: '<?xml version="1.0"?>\n<users>\n\t<user>AABBCCDD11223344</user>\n</users>\n',
        bingSiteAuthStatus: 200,
        requireBingVerification: true,
        staticTextContentTypes: {
          robots: 'text/plain; charset=utf-8',
          llms: 'text/plain; charset=utf-8',
          sitemap: 'application/xml; charset=utf-8',
          bingSiteAuth: 'application/xml; charset=utf-8',
        },
      })
      expect(okReport.checks.find((c) => c.id === 'seo.bing_permanent_verification')?.passed).toBe(true)
      expect(okReport.checks.find((c) => c.id === 'geo.utf8_static_text_headers')?.passed).toBe(true)

      // Mismatched codes between XML and meta -> fails
      const mismatchReport = auditHtmlDocument(validHtml('WRONG11112222'), {
        url: 'https://demo.example.com/',
        statusCode: 200,
        bingSiteAuthXml: '<?xml version="1.0"?>\n<users>\n\t<user>AABBCCDD11223344</user>\n</users>\n',
        bingSiteAuthStatus: 200,
        requireBingVerification: true,
      })
      expect(mismatchReport.checks.find((c) => c.id === 'seo.bing_permanent_verification')?.passed).toBe(false)
    })
  })

  describe('2. seo.indexnow_key_pinned', () => {
    it('hard-blocks deleted/modified pinned IndexNow key unless --allow-indexnow-key-rotation is passed', () => {
      const dir = makeTempDir('indexnow-pin-')
      const key = '0123456789abcdef0123456789abcdef'
      const hash = createHash('sha256').update(key, 'utf8').digest('hex')
      mkdirSync(join(dir, 'public'), { recursive: true })
      writeFileSync(join(dir, 'public', `${key}.txt`), `${key}\n`, 'utf8')
      writeFileSync(join(dir, 'aisaas.lock'), `lock_version: 1\nindexnow_key_hash: ${hash}\n`, 'utf8')

      // Exact match passes
      expect(auditIndexNowKeyPinned(dir).passed).toBe(true)

      // Tampering with key content fails closed
      writeFileSync(join(dir, 'public', `${key}.txt`), 'fedcba9876543210fedcba9876543210\n', 'utf8')
      const drifted = auditIndexNowKeyPinned(dir)
      expect(drifted.passed).toBe(false)
      expect(drifted.code).toBe('INDEXNOW_KEY_DRIFT')

      // Explicit rotation override allows with warning
      const overridden = auditIndexNowKeyPinned(dir, { allowRotation: true })
      expect(overridden.passed).toBe(true)
      expect(overridden.overridden).toBe(true)

      // Deleting key file fails closed with INDEXNOW_KEY_MISSING
      rmSync(join(dir, 'public', `${key}.txt`))
      const missing = auditIndexNowKeyPinned(dir)
      expect(missing.passed).toBe(false)
      expect(missing.code).toBe('INDEXNOW_KEY_MISSING')
    })
  })

  describe('3. deploy.active_experiment_scope_guard', () => {
    it('blocks changes touching frozen experiment routes while passing pure backend/infra changes with scope_safe: true', () => {
      const dir = makeTempDir('exp-guard-')
      mkdirSync(join(dir, '.aisaas'), { recursive: true })
      writeFileSync(
        join(dir, '.aisaas', 'experiments.json'),
        JSON.stringify([
          {
            id: 'exp-pricing-hero-01',
            status: 'running',
            target_page: '/pricing',
            ends_at: '2028-01-01T00:00:00.000Z',
          },
        ]),
        'utf8',
      )

      // Pure backend/infra diff -> scope_safe: true, passes
      const backendSafe = evaluateActiveExperimentScopeGuard(dir, {
        changedFiles: ['server/billing.ts', 'migrations/0012_idx.sql', 'wrangler.jsonc'],
      })
      expect(backendSafe.passed).toBe(true)
      expect(backendSafe.scope_safe).toBe(true)
      expect(backendSafe.conflicts).toHaveLength(0)

      // Touching frozen /pricing page -> hard blocked
      const conflict = evaluateActiveExperimentScopeGuard(dir, {
        changedFiles: ['web/src/pages/PricingPage.tsx', 'server/billing.ts'],
      })
      expect(conflict.passed).toBe(false)
      expect(conflict.scope_safe).toBe(false)
      expect(conflict.code).toBe('ACTIVE_EXPERIMENT_SCOPE_CONFLICT')
      expect(conflict.conflicts[0]?.experiment_id).toBe('exp-pricing-hero-01')

      // Explicit override -> passes with warning
      const overridden = evaluateActiveExperimentScopeGuard(dir, {
        changedFiles: ['web/src/pages/PricingPage.tsx'],
        override: true,
      })
      expect(overridden.passed).toBe(true)
      expect(overridden.overridden).toBe(true)
    })
  })

  describe('4. project verify static security & wrangler.prod_hygiene gates', () => {
    it('detects redirect: "error", raw x-forwarded-for reads, and custom-domain workers missing workers_dev: false', () => {
      const dir = makeTempDir('sec-wrangler-gates-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(
        join(dir, 'server', 'index.ts'),
        `export async function handle(req: Request) {
  const ip = req.headers.get('x-forwarded-for')
  const res = await fetch('https://api.example.com', { redirect: 'error' })
  return new Response(ip + res.status)
}\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify({
          name: 'demo-app',
          main: 'server/index.ts',
          env: {
            production: {
              routes: [{ pattern: 'demo.example.com', custom_domain: true }],
            },
          },
        }),
        'utf8',
      )

      const redirectAudit = auditNoCfRedirectError(dir)
      expect(redirectAudit.passed).toBe(false)
      expect(redirectAudit.violations).toHaveLength(1)

      const xffAudit = auditNoUntrustedXff(dir)
      expect(xffAudit.passed).toBe(false)
      expect(xffAudit.violations).toHaveLength(1)

      const wranglerBad = auditWranglerProdHygiene(dir)
      expect(wranglerBad.passed).toBe(false)
      expect(wranglerBad.findings).toHaveLength(1)

      // Fixing all three passes cleanly
      writeFileSync(
        join(dir, 'server', 'index.ts'),
        `import { extractClientIp } from '@aisaaskit/kit/auth'
export async function handle(req: Request) {
  const ip = extractClientIp(req)
  const res = await fetch('https://api.example.com', { redirect: 'manual' })
  return new Response(ip + res.status)
}\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify({
          name: 'demo-app',
          main: 'server/index.ts',
          env: {
            production: {
              workers_dev: false,
              routes: [{ pattern: 'demo.example.com', custom_domain: true }],
            },
          },
        }),
        'utf8',
      )
      expect(auditNoCfRedirectError(dir).passed).toBe(true)
      expect(auditNoUntrustedXff(dir).passed).toBe(true)
      expect(auditWranglerProdHygiene(dir).passed).toBe(true)
    })
  })

  describe('5. sdk.local_version_drift with --security & project upgrade --security --apply', () => {
    it('flags local drift and missing security patches and refreshes aisaas.lock on --security --apply', async () => {
      const dir = makeTempDir('sdk-drift-sec-')
      mkdirSync(join(dir, 'node_modules', '@aisaaskit', 'kit'), { recursive: true })
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify(
          {
            name: 'demo-drift',
            dependencies: {
              '@aisaaskit/core': '^0.7.14',
              '@aisaaskit/kit': '^0.7.14',
            },
          },
          null,
          2,
        ),
        'utf8',
      )
      writeFileSync(
        join(dir, 'node_modules', '@aisaaskit', 'kit', 'package.json'),
        JSON.stringify({ name: '@aisaaskit/kit', version: '0.3.20' }),
        'utf8',
      )
      writeFileSync(
        join(dir, 'aisaas.lock'),
        'lock_version: 1\ntemplate: tool-first\ncli_version: 0.3.20\nsdk_version: 0.3.20\n',
        'utf8',
      )

      const drift = auditLocalSdkVersionDrift(dir, { security: true })
      expect(drift.passed).toBe(false)
      expect(drift.missing_security_patches.length).toBeGreaterThan(0)
      expect(drift.recommended_upgrade_command).toContain('--security --apply')

      const upRes = await runCli([
        'project',
        'upgrade',
        '--dir',
        dir,
        '--security',
        '--apply',
        '--json',
      ])
      expect(upRes.exitCode).toBe(EXIT_CODES.OK)
      const upEnv = JSON.parse(upRes.stdout)
      expect(upEnv.data.security_mode).toBe(true)
      expect(upEnv.data.applied).toBe(true)
      const updatedLock = readFileSync(join(dir, 'aisaas.lock'), 'utf8')
      expect(updatedLock).not.toContain('sdk_version: 0.3.20')
    })
  })

  describe('6. qa billing: billing.byo_vs_managed_parity', () => {
    it('flags BYO 0 cr doc vs server billing mismatch and MIT/Roadmap mislabeled as paid', () => {
      const dir = makeTempDir('byo-parity-')
      mkdirSync(join(dir, 'docs'), { recursive: true })
      mkdirSync(join(dir, 'server'), { recursive: true })

      writeFileSync(
        join(dir, 'docs', 'pricing.md'),
        [
          '# Pricing',
          '- BYOK mode costs 0 cr (Bring Your Own Key)',
          '- Roadmap AI Agent Marketplace — $49/mo Pro only',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'billing.ts'),
        `export async function runSweep(opts: { isByok: boolean; ledger: { reserve: Function } }) {
  await opts.ledger.reserve({ amount: 7 })
  return { byok: opts.isByok }
}\n`,
        'utf8',
      )

      const bad = auditByoVsManagedParity(dir)
      expect(bad.passed).toBe(false)
      expect(bad.violations.some((v) => v.code === 'MIT_OR_ROADMAP_MISLABELED_PAID')).toBe(true)
      expect(bad.violations.some((v) => v.code === 'BYO_ZERO_CREDIT_CODE_MISMATCH')).toBe(true)

      // Fixing copy & adding explicit 0 cr BYO exemption passes
      writeFileSync(
        join(dir, 'docs', 'pricing.md'),
        [
          '# Pricing',
          '- BYOK mode costs 0 cr (Bring Your Own Key)',
          '- MIT Open Core ($0 Forever) vs Optional Console Cloud ($29/mo)',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'billing.ts'),
        `export async function runSweep(opts: { isByok: boolean; ledger: { reserve: Function } }) {
  if (opts.isByok) return { credits: 0 }
  await opts.ledger.reserve({ amount: 7 })
  return { ok: true }
}\n`,
        'utf8',
      )
      expect(auditByoVsManagedParity(dir).passed).toBe(true)
    })
  })

  describe('P1-2: growth geo sweep --byok fails closed with zero network billing calls', () => {
    it('rejects --byok immediately with GEO_SWEEP_BYOK_NOT_SUPPORTED without making any HTTP request', async () => {
      let requestCount = 0
      const server = createServer((_req, res) => {
        requestCount += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      try {
        const res = await runCli([
          'growth',
          'geo',
          'sweep',
          '--project',
          'demo-app',
          '--byok',
          '--url',
          baseUrl,
          '--token',
          'tok_test',
          '--allow-insecure-http',
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
        const env = JSON.parse(res.stdout)
        expect(env.ok).toBe(false)
        expect(env.error.code).toBe('GEO_SWEEP_BYOK_NOT_SUPPORTED')
        expect(requestCount).toBe(0)

        // Verify README & sync-public-kit no longer promise 0 cr (--byok) on growth geo sweep
        const repoRoot = resolve(import.meta.dirname, '..', '..', '..', '..')
        const pkgReadmePath = resolve(repoRoot, 'packages', 'aisaaskit', 'README.md')
        if (existsSync(pkgReadmePath)) {
          const pkgReadme = readFileSync(pkgReadmePath, 'utf8')
          expect(pkgReadme).not.toMatch(/`growth geo sweep`\s*\|\s*\*\*`0 cr`\*\*\s*\(`--byok`\)/)
        }
        const syncScriptPath = resolve(repoRoot, 'scripts', 'sync-public-kit.mjs')
        if (existsSync(syncScriptPath)) {
          const syncScript = readFileSync(syncScriptPath, 'utf8')
          expect(syncScript).not.toMatch(/growth geo sweep`?\*\*?\s*\|\s*\*\*\\?`0 cr\\?`\*\*\s*\(\\?`--byok\\?`\)/)
        }
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })
  })
})
