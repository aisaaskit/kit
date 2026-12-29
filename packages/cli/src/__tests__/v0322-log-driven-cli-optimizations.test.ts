import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { resolveConsoleConnection } from '../core/console-client.js'
import { runCli } from '../index.js'
import { auditTemplateMigrationDrift } from '../services/project/index.js'
import { capabilityReport } from '../services/project/capabilities/index.js'
import { resolveControlPlaneCredentials } from '../services/discover/index.js'
import { runEnvCheck } from '../services/project/env/index.js'
import { inferSmokeTargetEnvFromUrl } from '../services/project/qa/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const TRACKED_ENV_KEYS = [
  'AISAAS_HOME_DIR',
  'AISAAS_CONSOLE_ENV',
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONTROL_URL',
  'AISAAS_DASHBOARD_URL',
  'DASHBOARD_URL',
  'DASHBOARD_SANDBOX_URL',
  'DASHBOARD_PROD_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_DASHBOARD_TOKEN',
  'DASHBOARD_API_TOKEN',
  'AISAAS_API_TOKEN',
  'AISAAS_TOKEN',
] as const

const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const key of TRACKED_ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const key of TRACKED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.3.22 log-driven CLI optimizations', () => {
  it('P0-1: decouples --console-env from target --env and prioritizes DASHBOARD_SANDBOX_URL for sandbox', () => {
    const fakeHome = makeTempDir('aisaas-v0322-home-')
    const configDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'prod.env'),
      'AISAAS_CONSOLE_URL=https://console.aisaaskit.app\nAISAAS_CONSOLE_TOKEN=tok_prod_live\n',
      'utf8',
    )
    writeFileSync(
      join(configDir, 'sandbox.env'),
      'DASHBOARD_SANDBOX_URL=https://console-sandbox.aisaaskit.app\nDASHBOARD_API_TOKEN=tok_sandbox_only\n',
      'utf8',
    )
    process.env.AISAAS_HOME_DIR = fakeHome

    // Default --env sandbox uses sandbox.env
    const sandboxDefault = resolveConsoleConnection({
      flags: { env: 'sandbox' },
      homeOverride: fakeHome,
      env: {},
    })
    expect(sandboxDefault.baseUrl).toBe('https://console-sandbox.aisaaskit.app')
    expect(sandboxDefault.token).toBe('tok_sandbox_only')

    // Explicit --console-env production + --env sandbox uses prod.env cleanly
    const decoupled = resolveConsoleConnection({
      flags: { env: 'sandbox', 'console-env': 'production' },
      homeOverride: fakeHome,
      env: {},
    })
    expect(decoupled.baseUrl).toBe('https://console.aisaaskit.app')
    expect(decoupled.token).toBe('tok_prod_live')

    // resolveControlPlaneCredentials honors consoleEnv override & DASHBOARD_SANDBOX_URL precedence
    const decoupledCreds = resolveControlPlaneCredentials('sandbox', { consoleEnv: 'production' })
    expect(decoupledCreds.dashboardUrl).toBe('https://console.aisaaskit.app')
    expect(decoupledCreds.token).toBe('tok_prod_live')

    process.env.AISAAS_DASHBOARD_URL = 'https://generic.example.com'
    process.env.DASHBOARD_SANDBOX_URL = 'https://explicit-sb.example.com'
    const sbCreds = resolveControlPlaneCredentials('sandbox')
    expect(sbCreds.dashboardUrl).toBe('https://explicit-sb.example.com')
  })

  it('P0-2: auto-infers sandbox/local/production env in qa smoke from --url', () => {
    const projectDir = makeTempDir('aisaas-v0322-smoke-infer-')
    writeFileSync(
      join(projectDir, 'aisaas.config.ts'),
      `export default {
  id: 'demo-app',
  domains: {
    sandbox: 'preview.demo-app.app',
    production: 'demo-app.app',
  },
}\n`,
      'utf8',
    )

    expect(inferSmokeTargetEnvFromUrl('https://sandbox.aisaaskit.app')).toBe('sandbox')
    expect(inferSmokeTargetEnvFromUrl('https://myapp-sandbox.example.com')).toBe('sandbox')
    expect(inferSmokeTargetEnvFromUrl('http://127.0.0.1:4173')).toBe('local')
    expect(inferSmokeTargetEnvFromUrl('https://preview.demo-app.app', projectDir)).toBe('sandbox')
    expect(inferSmokeTargetEnvFromUrl('https://demo-app.app', projectDir)).toBe('production')
  })

  it('P1-3: starter template tests/business.mjs includes fallback Chromium resolution helper', () => {
    const tplPath = resolve(process.cwd(), '../../templates/tool-first/tests/business.mjs')
    const content = readFileSync(tplPath, 'utf8')
    expect(content).toContain('resolveChromiumExecutable')
    expect(content).toContain('ms-playwright')
    expect(content).toContain('chromium_headless_shell-')
  })

  it('P1-4a: capability.seo recognizes canonicalUrl in web/src/entry-server.tsx and web/src/lib/seo.ts', () => {
    const projectDir = makeTempDir('aisaas-v0322-ssr-seo-')
    mkdirSync(join(projectDir, 'web', 'src', 'pages'), { recursive: true })
    mkdirSync(join(projectDir, 'web', 'src', 'lib'), { recursive: true })
    writeFileSync(
      join(projectDir, 'index.html'),
      '<!doctype html><html><head><!--ssr-head-start--><!--ssr-head-end--></head><body><div id="root"></div></body></html>',
    )
    writeFileSync(
      join(projectDir, 'web', 'src', 'pages', 'HomePage.tsx'),
      `import { FaqAccordion } from '@aisaaskit/kit'\nexport function HomePage() { return <FaqAccordion items={[]} /> }\n`,
    )

    // Without canonical anywhere, state is 'declared'
    const before = capabilityReport(projectDir, 'seo')
    expect(before.state).toBe('declared')

    // With canonical in web/src/entry-server.tsx, state becomes 'installed'
    writeFileSync(
      join(projectDir, 'web', 'src', 'entry-server.tsx'),
      `export function render(url: string) { return { head: \`<link rel="canonical" href="\${url}" />\` } }\n`,
    )
    const afterEntryServer = capabilityReport(projectDir, 'seo')
    expect(afterEntryServer.state).toBe('installed')
    expect(afterEntryServer.missing).toEqual([])
  })

  it('P1-4b: auditTemplateMigrationDrift skips D1 template drift for DB-less sites with wrangler.jsonc', () => {
    const projectDir = makeTempDir('aisaas-v0322-dbless-')
    writeFileSync(
      join(projectDir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'docs-site',
        main: 'server/index.ts',
        compatibility_date: '2026-01-01',
        services: [{ binding: 'DASHBOARD', service: 'aisaas-dashboard' }],
      }),
    )
    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({ name: 'docs-site', dependencies: { '@aisaaskit/kit': '0.3.21' } }),
    )

    const drift = auditTemplateMigrationDrift(projectDir, 'tool-first')
    expect(drift.missing_template_migrations).toEqual([])
    expect(drift.missing_template_schema_objects.tables).toEqual([])
    expect(drift.missing_template_schema_objects.indexes).toEqual([])
  })

  it('P1-5: env check detects missing AISAAS_DASHBOARD_TOKEN when DASHBOARD binding or tracking is configured', () => {
    const projectDir = makeTempDir('aisaas-v0322-env-token-')
    mkdirSync(join(projectDir, 'server'), { recursive: true })
    writeFileSync(
      join(projectDir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'tracking-app',
        env: {
          production: {
            name: 'tracking-app-prod',
            services: [{ binding: 'DASHBOARD', service: 'aisaas-dashboard' }],
            vars: { PUBLIC_SITE_URL: 'https://tracking-app.example.com' },
          },
        },
      }),
    )
    writeFileSync(
      join(projectDir, 'server', 'index.ts'),
      `import { createTrackingRoutes } from '@aisaaskit/kit/tracking'\nexport default {}\n`,
    )

    // Even if CLI process.env has DASHBOARD_API_TOKEN (from ~/.config/aisaas/prod.env),
    // Worker env check must still detect missing project/Worker AISAAS_DASHBOARD_TOKEN!
    process.env.DASHBOARD_API_TOKEN = 'cli_user_token_not_worker_secret'

    const missingRes = runEnvCheck(projectDir, 'production')
    expect(missingRes.credentials_readiness?.dashboard_token_required).toBe(true)
    expect(missingRes.credentials_readiness?.dashboard_token_configured).toBe(false)
    expect(missingRes.findings.some((f) => f.code === 'MISSING_DASHBOARD_TOKEN')).toBe(true)

    // Once configured in .dev.vars.production, warning disappears
    writeFileSync(join(projectDir, '.dev.vars.production'), 'AISAAS_DASHBOARD_TOKEN=tok_worker_prod\n', 'utf8')
    const okRes = runEnvCheck(projectDir, 'production')
    expect(okRes.credentials_readiness?.dashboard_token_required).toBe(true)
    expect(okRes.credentials_readiness?.dashboard_token_configured).toBe(true)
    expect(okRes.credentials_readiness?.dashboard_token_keys_found).toEqual(['AISAAS_DASHBOARD_TOKEN'])
    expect(okRes.findings.some((f) => f.code === 'MISSING_DASHBOARD_TOKEN')).toBe(false)
  })

  it('P2-6: ops loops queries Control Plane /v1/control/loop-logs with --console-env decoupling and --failures grouping', async () => {
    const fakeHome = makeTempDir('aisaas-v0322-ops-loops-home-')
    const cwd = makeTempDir('aisaas-v0322-ops-loops-cwd-')
    const configDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'prod.env'),
      'AISAAS_CONSOLE_URL=https://console.aisaaskit.app\nAISAAS_CONSOLE_TOKEN=tok_prod_ok\n',
      'utf8',
    )
    process.env.AISAAS_HOME_DIR = fakeHome

    const requestedUrls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        requestedUrls.push(String(input))
        return new Response(
          JSON.stringify({
            entries: [
              {
                log_id: 'log_1',
                loop_id: 'L1_build_verify',
                project_id: 'aisaaskit',
                env: 'sandbox',
                outcome: 'completed',
                failure_code: null,
              },
              {
                log_id: 'log_2',
                loop_id: 'L1_build_verify',
                project_id: 'aisaaskit',
                env: 'sandbox',
                outcome: 'failed',
                failure_code: 'QA_SMOKE_FAILED',
              },
              {
                log_id: 'log_3',
                loop_id: 'L1_build_verify',
                project_id: 'aisaaskit',
                env: 'sandbox',
                outcome: 'failed',
                failure_code: 'QA_SMOKE_FAILED',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }),
    )

    const res = await runCli(
      [
        'ops',
        'loops',
        '--project',
        'aisaaskit',
        '--env',
        'sandbox',
        '--console-env',
        'production',
        '--failures',
        '--limit',
        '10',
        '--json',
      ],
      { cwd },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(res.stdout)
    expect(parsed.ok).toBe(true)
    expect(parsed.command_id).toBe('ops.loops')
    expect(parsed.data.env).toBe('sandbox')
    expect(parsed.data.project_id).toBe('aisaaskit')
    expect(parsed.data.count).toBe(2)
    expect(parsed.data.failure_summary).toEqual({
      total_failures: 2,
      by_failure_code: [{ code: 'QA_SMOKE_FAILED', count: 2 }],
    })
    expect(requestedUrls[0]).toContain('https://console.aisaaskit.app/v1/control/loop-logs?')
    expect(requestedUrls[0]).toContain('project_id=aisaaskit')
    expect(requestedUrls[0]).toContain('env=sandbox')
  })
})
