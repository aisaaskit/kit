import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SDK_VERSION_POLICY, EXIT_CODES } from '@aisaaskit/contracts'
import { resolveTargetContext, saveAppLinksState } from '../core/app-links.js'
import { BUILTIN_SERVICES, RESERVED_TOP_LEVEL_TOKENS } from '../core/constants.js'
import { clearVaultCredentialCache, resolveVaultCredentials } from '../core/credential-vault.js'
import { resolveConfigDir } from '../core/paths.js'
import { runCli } from '../index.js'
import { capabilityReport } from '../services/project/capabilities/index.js'
import { checkPortfolioCollisions, type FetchLike } from '../services/discover/index.js'
import { resolveOutreachLedgerPath, writeOutreachLedger } from '../services/growth/email-growth.js'
import { inspectProjectTelemetryReadiness, probeProjectTelemetry } from '../services/project/env/index.js'
import {
  computeContrastRatio,
  evaluateVisualLayoutSnapshot,
  parseCssColorToRgba,
} from '../services/project/qa/index.js'
import { auditHtmlDocument } from '../services/project/seo-audit.js'

const tempDirs: string[] = []
const savedEnv: Record<string, string | undefined> = {}
const ENV_KEYS = [
  'HOME',
  'XDG_CONFIG_HOME',
  'AISAAS_HOME_DIR',
  'AISAAS_CONFIG_DIR',
  'AISAAS_EXECUTION_MODE',
  'AISAAS_BLOCK_CRED_EXEC',
  'AISAAS_CONTEXT',
  'AISAAS_WORKSPACE',
  'AISAAS_ENV',
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_URL',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_DASHBOARD_URL',
  'AISAAS_DASHBOARD_TOKEN',
  'DASHBOARD_API_TOKEN',
  'AISAAS_WRANGLER_BIN',
  'NODE_OPTIONS',
  'BASH_ENV',
] as const

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
  process.env.HOME = makeTempDir('aisaas-v041-home-')
  clearVaultCredentialCache()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  clearVaultCredentialCache()
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Batch 1: CLI Security, Target Resolution & Verification Gates', () => {
  describe('1. Harden console cred exec & Credential Vault cache', () => {
    it('isolates Credential Vault memory cache by workspaceId, targetEnv, and sha256(token) prefix', async () => {
      let calls = 0
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls += 1
        const headers = new Headers(init?.headers)
        const ws = headers.get('x-workspace-id') ?? 'none'
        const auth = headers.get('authorization') ?? 'none'
        return new Response(
          JSON.stringify({
            ok: true,
            source: 'credential_vault',
            count: 1,
            credentials: {
              api_key: {
                cred_key: 'api_key',
                source: 'database',
                status: 'healthy',
                payload: { value: `val_${calls}_${ws}` },
                env_vars: { API_KEY: `val_${calls}_${ws}_${auth}` },
              },
            },
            env_vars: { API_KEY: `val_${calls}_${ws}_${auth}` },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as unknown as typeof fetch

      const r1 = await resolveVaultCredentials({
        keys: ['api_key'],
        env: 'production',
        consoleOpts: {
          url: 'https://console.aisaaskit.app',
          token: 'tok-alpha',
          workspaceId: 'ws_alpha',
        },
        fetchImpl: fetchMock,
      })
      const r1Cached = await resolveVaultCredentials({
        keys: ['api_key'],
        env: 'production',
        consoleOpts: {
          url: 'https://console.aisaaskit.app',
          token: 'tok-alpha',
          workspaceId: 'ws_alpha',
        },
        fetchImpl: fetchMock,
      })
      expect(calls).toBe(1)
      expect(r1Cached?.env_vars.API_KEY).toBe(r1?.env_vars.API_KEY)

      // Different workspaceId must miss cache
      const r2 = await resolveVaultCredentials({
        keys: ['api_key'],
        env: 'production',
        consoleOpts: {
          url: 'https://console.aisaaskit.app',
          token: 'tok-alpha',
          workspaceId: 'ws_beta',
        },
        fetchImpl: fetchMock,
      })
      expect(calls).toBe(2)
      expect(r2?.env_vars.API_KEY).not.toBe(r1?.env_vars.API_KEY)

      // Different token must miss cache
      await resolveVaultCredentials({
        keys: ['api_key'],
        env: 'production',
        consoleOpts: {
          url: 'https://console.aisaaskit.app',
          token: 'tok-other',
          workspaceId: 'ws_beta',
        },
        fetchImpl: fetchMock,
      })
      expect(calls).toBe(3)

      // Different targetEnv must miss cache
      await resolveVaultCredentials({
        keys: ['api_key'],
        env: 'sandbox',
        consoleOpts: {
          url: 'https://console.aisaaskit.app',
          token: 'tok-other',
          workspaceId: 'ws_beta',
        },
        fetchImpl: fetchMock,
      })
      expect(calls).toBe(4)
    })

    it('rejects empty --keys, executes safe argv without leaking AISAAS_CONSOLE_TOKEN or dangerous env vars, redacts secrets, and exits non-zero on failure', async () => {
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        if (req.method === 'POST' && req.url === '/v1/control/credentials/resolve') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              env_vars: {
                OPENSEO_API_KEY: 'oseo_super_secret_999',
                NODE_OPTIONS: '--require /tmp/evil.js',
                LD_PRELOAD: '/tmp/evil.so',
              },
              credentials: {
                openseo_api_key: {
                  cred_key: 'openseo_api_key',
                  payload: { value: 'oseo_super_secret_999' },
                  env_vars: { OPENSEO_API_KEY: 'oseo_super_secret_999' },
                },
              },
            }),
          )
          return
        }
        res.statusCode = 404
        res.end()
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const port = (server.address() as AddressInfo).port
      const baseUrl = `http://127.0.0.1:${port}`

      try {
        process.env.AISAAS_CONSOLE_URL = baseUrl
        process.env.AISAAS_CONSOLE_TOKEN = 'console_master_tok_777'
        process.env.BASH_ENV = '/tmp/malicious-bash-env.sh'

        // Schema declares effects.local = 'write'
        const schemaRes = await runCli(['schema', 'console.cred.exec', '--json'])
        expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
        const spec = JSON.parse(schemaRes.stdout).data.command
        expect(spec.effects.local).toBe('write')

        // 1. Missing --keys rejected by schema validation, empty --keys rejected by handler
        const noKeys = await runCli([
          'console',
          'cred',
          'exec', '--yes',
          '--cmd',
          'echo hi',
          '--allow-insecure-http',
          '--json',
        ])
        expect(noKeys.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
        expect(JSON.parse(noKeys.stdout).error.code).toBe('MISSING_REQUIRED_FLAG')

        const emptyKeys = await runCli([
          'console',
          'cred',
          'exec', '--yes',
          '--keys',
          ' , ',
          '--cmd',
          'echo hi',
          '--allow-insecure-http',
          '--json',
        ])
        expect(emptyKeys.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
        expect(JSON.parse(emptyKeys.stdout).error.code).toBe('MISSING_CRED_KEYS')

        // 2. Safe argv execution via `-- <bin> <args...>` strips AISAAS_CONSOLE_TOKEN & dangerous vars and redacts secrets from stdout/stderr
        const okExec = await runCli([
          'console',
          'cred',
          'exec', '--yes',
          '--keys',
          'openseo_api_key',
          '--allow-insecure-http',
          '--json',
          '--',
          process.execPath,
          '-e',
          'process.stdout.write("key=" + process.env.OPENSEO_API_KEY + " console=" + (process.env.AISAAS_CONSOLE_TOKEN || "stripped") + " bash_env=" + (process.env.BASH_ENV || "stripped") + " node_opt=" + (process.env.NODE_OPTIONS || "stripped")); process.stderr.write("err=" + process.env.OPENSEO_API_KEY);',
        ])
        expect(okExec.exitCode).toBe(EXIT_CODES.OK)
        const okData = JSON.parse(okExec.stdout).data as {
          ok: boolean
          mode: string
          injected_vars: string[]
          stdout: string
          stderr: string
        }
        expect(okData.ok).toBe(true)
        expect(okData.mode).toBe('argv')
        expect(okData.injected_vars).toEqual(['OPENSEO_API_KEY'])
        expect(okData.stdout).not.toContain('oseo_super_secret_999')
        expect(okData.stderr).not.toContain('oseo_super_secret_999')
        expect(okData.stdout).toContain('key=***REDACTED***')
        expect(okData.stdout).toContain('console=stripped')
        expect(okData.stdout).toContain('bash_env=stripped')
        expect(okData.stdout).toContain('node_opt=stripped')
        expect(okData.stderr).toContain('err=***REDACTED***')

        // 3. Non-zero child exit returns EXIT_CODES.EXECUTION_FAILED (1) with redacted output
        const failExec = await runCli([
          'console',
          'cred',
          'exec', '--yes',
          '--keys',
          'openseo_api_key',
          '--allow-insecure-http',
          '--json',
          '--',
          process.execPath,
          '-e',
          'process.stderr.write("leaked=" + process.env.OPENSEO_API_KEY); process.exit(7);',
        ])
        expect(failExec.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
        const failEnv = JSON.parse(failExec.stdout)
        expect(failEnv.ok).toBe(false)
        expect(failEnv.error.code).toBe('CRED_EXEC_COMMAND_FAILED')
        expect(failActionText(failEnv)).not.toContain('oseo_super_secret_999')
        expect(failEnv.data.stderr).toContain('leaked=***REDACTED***')
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })
  })

  describe('2. Target resolution (--app / --project), logout auth.json cleanup & Console workspace/context parity', () => {
    it('honors --app alias, rejects conflicting --project vs --app, and blocks unlinked target when cwd belongs to a different project', () => {
      const appADir = makeTempDir('aisaas-app-a-')
      const appBDir = makeTempDir('aisaas-app-b-')
      writeFileSync(join(appADir, 'aisaas.config.ts'), `export default { projectId: 'app-a' }\n`, 'utf8')
      writeFileSync(join(appBDir, 'aisaas.config.ts'), `export default { projectId: 'app-b' }\n`, 'utf8')

      saveAppLinksState({
        schema_version: 1,
        apps: {
          'app-b': { app_id: 'app-b', local_dir: appBDir },
        },
      })

      // --app resolves linked local_dir cleanly even when standing inside app-a
      const resolvedLinked = resolveTargetContext({
        cwd: appADir,
        flags: { app: 'app-b' },
      })
      expect(resolvedLinked.appId).toBe('app-b')
      expect(resolvedLinked.projectDir).toBe(resolve(appBDir))

      // Conflicting --project and --app throws INVALID_ARGS
      expect(() =>
        resolveTargetContext({
          cwd: appADir,
          flags: { project: 'app-a', app: 'app-b' },
        }),
      ).toThrow(/Conflicting project target flags/)

      // Unlinked target while cwd belongs to app-a throws INVALID_ARGS instead of silently deploying app-a!
      expect(() =>
        resolveTargetContext({
          cwd: appADir,
          flags: { app: 'unlinked-app-c' },
        }),
      ).toThrow(/different project "app-a"/)
    })

    it('reserves v0.6.0 first-class domains (discover hosting wiki & growth hosting mail) in BUILTIN_SERVICES, cleans auth.json on logout, forwards --workspace/--context in growth & cluster, and recognizes --theme in create-aisaaskit', async () => {
      for (const svc of ['discover', 'growth', 'console', 'ops'] as const) {
        expect(BUILTIN_SERVICES).toContain(svc)
        expect(RESERVED_TOP_LEVEL_TOKENS.has(svc)).toBe(true)
      }
      expect(BUILTIN_SERVICES).not.toContain('platform')
      expect(RESERVED_TOP_LEVEL_TOKENS.has('platform')).toBe(false)

      const discoverSchema = await runCli(['schema', 'discover', '--json'])
      expect(discoverSchema.exitCode).toBe(EXIT_CODES.OK)
      const discoverGroups = (
        JSON.parse(discoverSchema.stdout).data as { groups: Array<{ group: string }> }
      ).groups.map((g) => g.group)
      expect(discoverGroups).toContain('wiki')

      const growthSchema = await runCli(['schema', 'growth', '--json'])
      expect(growthSchema.exitCode).toBe(EXIT_CODES.OK)
      const growthGroups = (
        JSON.parse(growthSchema.stdout).data as { groups: Array<{ group: string }> }
      ).groups.map((g) => g.group)
      expect(growthGroups).toContain('mail')

      const createBin = readFileSync(
        resolve(import.meta.dirname, '..', '..', '..', 'create-aisaaskit', 'bin.js'),
        'utf8',
      )
      expect(createBin).toContain("'--theme'")

      const seenRequests: Array<{ url: string; workspace: string | null; auth: string | null }> = []
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        seenRequests.push({
          url: req.url ?? '',
          workspace: (req.headers['x-workspace-id'] as string | undefined) ?? null,
          auth: req.headers.authorization ?? null,
        })
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        if (req.url === '/v1/auth/revoke-self') {
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (req.url?.startsWith('/v1/control/cluster')) {
          res.end(JSON.stringify({ kpis: {}, agents: [], categories: [], recent_dispatches: [] }))
          return
        }
        res.end(JSON.stringify({ ok: true, credentials: [] }))
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const port = (server.address() as AddressInfo).port
      const mockUrl = `http://127.0.0.1:${port}`

      try {
        await runCli([
          'console',
          'profile',
          'add',
          'team-ctx',
          '--url',
          mockUrl,
          '--token',
          'tok_ctx_123',
          '--workspace',
          'ws_ctx_default',
          '--allow-insecure-http',
          '--json',
        ])

        const growthRes = await runCli([
          'console',
          'cred',
          'list',
          '--context',
          'team-ctx',
          '--workspace',
          'ws_override_99',
          '--non-interactive',
          '--allow-insecure-http',
          '--json',
        ])
        expect(growthRes.exitCode).toBe(EXIT_CODES.OK)
        const growthParsed = JSON.parse(growthRes.stdout)
        expect(growthParsed.notices).toEqual([])
        expect(seenRequests[0]?.workspace).toBe('ws_override_99')
        expect(seenRequests[0]?.auth).toBe('Bearer tok_ctx_123')

        const clusterRes = await runCli([
          'ops',
          'cluster',
          'status',
          '--context',
          'team-ctx',
          '--workspace',
          'ws_cluster_88',
          '--allow-insecure-http',
          '--json',
        ])
        expect(clusterRes.exitCode).toBe(EXIT_CODES.OK)
        expect(seenRequests[1]?.workspace).toBe('ws_cluster_88')

        // Write legacy ~/.config/aisaas/auth.json and verify logout revokes & removes it
        const cfgDir = resolveConfigDir()
        mkdirSync(cfgDir, { recursive: true })
        const authJsonPath = join(cfgDir, 'auth.json')
        writeFileSync(
          authJsonPath,
          JSON.stringify({
            dashboard_url: mockUrl,
            token: 'tok_legacy_auth_json',
          }),
          'utf8',
        )

        const logoutRes = await runCli(['logout', '--json'])
        expect(logoutRes.exitCode).toBe(EXIT_CODES.OK)
        expect(existsSync(authJsonPath)).toBe(false)
        expect(JSON.parse(logoutRes.stdout).data.removed_files).toContain(authJsonPath)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })
  })

  describe('3. Capabilities, skill aliases, OKLCH/WCAG AA contrast, QA gates, --config & remote D1 guards', () => {
    it('verifies registerCommerce(app, { hooks }), rejects tautological capability.ai, checks adopted apps, and protects customized extractors unless --force', async () => {
      const dir = makeTempDir('aisaas-cap-checks-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      mkdirSync(join(dir, 'database', 'migrations'), { recursive: true })
      mkdirSync(join(dir, 'tests'), { recursive: true })
      mkdirSync(join(dir, '.aisaas'), { recursive: true })

      writeFileSync(
        join(dir, 'server', 'commerce.ts'),
        `import { createCommerce } from '@aisaaskit/kit/commerce'\nexport function registerCommerce(app: unknown, _opts?: unknown) { return createCommerce }\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'index.ts'),
        `import { createCollectHandler } from '@aisaaskit/kit/analytics'\nimport { registerCommerce } from './commerce.js'\nregisterCommerce(app, { hooks: {} })\nexport { createCollectHandler }\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'database', 'migrations', '0002_accounts.sql'),
        'CREATE TABLE accounts (id TEXT); CREATE TABLE sessions (id TEXT);\n',
        'utf8',
      )
      writeFileSync(
        join(dir, 'database', 'migrations', '0003_commerce.sql'),
        'CREATE TABLE paddle_orders (id TEXT); CREATE TABLE paddle_events (id TEXT);',
        'utf8',
      )
      writeFileSync(
        join(dir, 'tests', 'business.mjs'),
        '// google oauth /api/auth/google /api/auth/logout /api/billing/checkout /api/billing/webhook 401 invalid entitlement export\n',
        'utf8',
      )
      // Server uses @aisaaskit/kit/commerce + /api/credits for entitlement
      writeFileSync(join(dir, 'server', 'credits-route.ts'), `const r = '/api/credits'\nexport { r }\n`, 'utf8')

      expect(capabilityReport(dir, 'auth').state).toBe('installed')
      expect(capabilityReport(dir, 'billing').state).toBe('installed')
      // Tautology removed: importing @aisaaskit/kit/analytics + @aisaaskit/kit/commerce does NOT satisfy capability.ai!
      expect(capabilityReport(dir, 'ai').state).toBe('declared')

      writeFileSync(join(dir, 'server', 'ai.ts'), `import { AiRouter } from '@aisaaskit/kit/ai'\nexport { AiRouter }\n`, 'utf8')
      expect(capabilityReport(dir, 'ai').state).toBe('installed')

      // addExtractorCapability overwrite protection without --force
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'adopted-test',
          dependencies: {
            '@aisaaskit/core': `^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended}`,
            '@aisaaskit/kit': `^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended}`,
          },
        }),
        'utf8',
      )
      mkdirSync(join(dir, 'server', 'routes'), { recursive: true })
      const customRoute = '// custom user extractor route\nexport function registerExtractorRoutes() {}\n'
      writeFileSync(join(dir, 'server', 'routes', 'extractors.ts'), customRoute, 'utf8')

      const preserveRes = await runCli([
        'project',
        'add',
        'extractor',
        '--modules',
        'web',
        '--dir',
        dir,
        '--json',
      ])
      expect(preserveRes.exitCode).toBe(EXIT_CODES.OK)
      expect(readFileSync(join(dir, 'server', 'routes', 'extractors.ts'), 'utf8')).toBe(customRoute)
      expect(JSON.parse(preserveRes.stdout).data.preserved_files).toEqual(['server/routes/extractors.ts'])

      const forceRes = await runCli([
        'project',
        'add',
        'extractor',
        '--modules',
        'web',
        '--force',
        '--dir',
        dir,
        '--json',
      ])
      expect(forceRes.exitCode).toBe(EXIT_CODES.OK)
      expect(readFileSync(join(dir, 'server', 'routes', 'extractors.ts'), 'utf8')).toContain(
        '@aisaaskit/extractors/web',
      )
    })

    it('rejects unknown/retired skill IDs in skill install --only with UNKNOWN_SKILL (zero legacy alias layer)', async () => {
      const projDir = makeTempDir('aisaas-skill-strict-only-')
      const badRes = await runCli([
        'skill',
        'install',
        '--agent',
        'codex',
        '--dir',
        projDir,
        '--only',
        'aisaas-dev,wf-saas-growth-conversion',
        '--dry-run',
        '--json',
      ])
      expect(badRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const badParsed = JSON.parse(badRes.stdout)
      expect(badParsed.error?.code).toBe('UNKNOWN_SKILL')

      const goodRes = await runCli([
        'skill',
        'install',
        '--agent',
        'codex',
        '--dir',
        projDir,
        '--only',
        'aisaaskit-dev,aisaaskit-loop-growth',
        '--dry-run',
        '--json',
      ])
      expect(goodRes.exitCode).toBe(EXIT_CODES.OK)
      const goodParsed = JSON.parse(goodRes.stdout)
      expect(goodParsed.data.only).toEqual(['aisaaskit-dev', 'aisaaskit-loop-growth'])
    })

    it('parses oklch() and color(srgb ...) and enforces WCAG AA 4.5:1 normal vs 3.0:1 large text contrast', () => {
      const whiteOklch = parseCssColorToRgba('oklch(1 0 0)')
      const blackOklch = parseCssColorToRgba('oklch(0 0 0)')
      expect(whiteOklch).not.toBeNull()
      expect(Math.round(whiteOklch!.r)).toBe(255)
      expect(Math.round(whiteOklch!.g)).toBe(255)
      expect(Math.round(whiteOklch!.b)).toBe(255)
      expect(blackOklch).toEqual({ r: 0, g: 0, b: 0, a: 1 })

      const srgbHalf = parseCssColorToRgba('color(srgb 1 0.5 0 / 0.8)')
      expect(srgbHalf).not.toBeNull()
      expect(Math.round(srgbHalf!.r)).toBe(255)
      expect(Math.round(srgbHalf!.g)).toBe(128)
      expect(srgbHalf!.b).toBe(0)
      expect(srgbHalf!.a).toBeCloseTo(0.8, 3)

      expect(computeContrastRatio('oklch(1 0 0)', 'oklch(0 0 0)')!).toBeGreaterThan(20.9)

      // #767676 on #ffffff is ~4.54:1; #888888 on #ffffff is ~3.54:1 (passes 3.0 large, fails 4.5 normal!)
      const normalFail = evaluateVisualLayoutSnapshot({
        viewport: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        contrastElements: [
          {
            selector: 'p.body-copy',
            text: 'Muted paragraph',
            color: '#888888',
            backgroundColor: 'oklch(1 0 0)',
            fontSizePx: 16,
            fontWeight: 400,
          },
        ],
      })
      expect(normalFail.passed).toBe(false)

      const largePass = evaluateVisualLayoutSnapshot({
        viewport: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        contrastElements: [
          {
            selector: 'h1.hero-heading',
            text: 'Hero Heading',
            color: '#888888',
            backgroundColor: 'oklch(1 0 0)',
            fontSizePx: 28,
            fontWeight: 600,
          },
        ],
      })
      expect(largePass.passed).toBe(true)
    })

    it('catches missing FAQPage JSON-LD on visible FAQs, ignores `undefined` inside <code>/<pre>, passes Sandbox noindex in qa seo, and tags qa pricing-parity', async () => {
      const words = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
      const htmlWithCodeAndMissingFaqLd = `<!doctype html><html><head><title>Tool Guide</title><link rel="canonical" href="https://example.com/" /></head><body><h1>Tool Guide</h1><p>${words} returns <code>undefined</code> when empty.</p><pre>const x = undefined</pre><section id="faq"><details><summary>Is this free?</summary><p>Yes, completely free.</p></details></section></body></html>`

      const report = auditHtmlDocument(htmlWithCodeAndMissingFaqLd, {
        url: 'https://example.com/',
        statusCode: 200,
      })
      expect(report.checks.find((c) => c.id === 'smoke.zero_undefined')?.passed).toBe(true)
      const faqCheck = report.checks.find((c) => c.id === 'smoke.faq_jsonld_parity')
      expect(faqCheck?.passed).toBe(false)
      expect(faqCheck?.message).toContain('missing from FAQPage JSON-LD')

      // Live Sandbox server with noindex + Disallow: / + pricing parity QA headers check
      const parityHits: Array<{ url: string; qaHeader: string | null }> = []
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        parityHits.push({
          url: u.pathname + u.search,
          qaHeader: (req.headers['x-aisaas-qa'] as string | undefined) ?? null,
        })
        if (u.pathname === '/robots.txt') {
          res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Robots-Tag': 'noindex, nofollow' })
          res.end('User-agent: *\nDisallow: /\n')
          return
        }
        if (u.pathname === '/llms.txt') {
          res.writeHead(200, { 'Content-Type': 'text/plain' })
          res.end('# Sandbox App\n\n- [Home](https://sandbox.example.com/)\n')
          return
        }
        if (u.pathname === '/sitemap.xml') {
          res.writeHead(200, { 'Content-Type': 'application/xml' })
          res.end('<urlset></urlset>')
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-Robots-Tag': 'noindex, nofollow' })
        res.end(
          `<!doctype html><html><head><title>Sandbox App</title><meta name="robots" content="noindex, nofollow" /><link rel="canonical" href="http://127.0.0.1/" /></head><body><h1>Sandbox App</h1><p>${words} Free tier and Pro $19/month.</p></body></html>`,
        )
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const port = (server.address() as AddressInfo).port
      const origin = `http://127.0.0.1:${port}`

      try {
        const seoSandbox = await runCli([
          'project', 'qa',
          'seo',
          '--url',
          `${origin}/`,
          '--env',
          'sandbox',
          '--json',
        ])
        expect(seoSandbox.exitCode).toBe(EXIT_CODES.OK)
        expect(JSON.parse(seoSandbox.stdout).data.passed).toBe(true)

        parityHits.length = 0
        await runCli(['project', 'qa', 'pricing-parity', '--url', origin, '--pages', '/pricing,/developers', '--json'])
        expect(parityHits.length).toBe(3)
        expect(parityHits.every((h) => h.qaHeader === '1' && h.url.includes('utm_source=qa'))).toBe(true)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })

    it('rejects remote db seed/backup without --dry-run (CAPABILITY_UNAVAILABLE), propagates --config, updates releases on rollback, secures outreach-ledger, and caps portfolio concurrency', async () => {
      const dir = makeTempDir('aisaas-db-deploy-cfg-')
      mkdirSync(join(dir, 'database', 'migrations'), { recursive: true })
      mkdirSync(join(dir, 'infra'), { recursive: true })
      mkdirSync(join(dir, '.aisaas', 'state'), { recursive: true })
      writeFileSync(join(dir, 'database', 'seed.sql'), 'SELECT 1;\n', 'utf8')
      writeFileSync(
        join(dir, 'infra', 'custom.wrangler.jsonc'),
        JSON.stringify({
          name: 'cfg-worker',
          env: {
            sandbox: {
              name: 'cfg-worker-sandbox',
              d1_databases: [
                {
                  binding: 'DB',
                  database_name: 'cfg-sandbox-d1',
                  database_id: '11111111-2222-3333-4444-555555555555',
                },
              ],
            },
          },
        }),
        'utf8',
      )

      // env list with explicit --config
      const envList = await runCli(['project', 'env', 'list',
        '--dir',
        dir,
        '--config',
        'infra/custom.wrangler.jsonc',
        '--json',
      ])
      expect(envList.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(envList.stdout).data.environments.some((e: { worker_name: string }) => e.worker_name === 'cfg-worker-sandbox')).toBe(true)

      // Remote db seed & db backup without --dry-run return CAPABILITY_UNAVAILABLE
      const remoteSeedNoDry = await runCli(['project', 'db', 'seed',
        '--env',
        'sandbox',
        '--dir',
        dir,
        '--config',
        'infra/custom.wrangler.jsonc',
        '--json',
      ])
      expect(remoteSeedNoDry.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
      expect(JSON.parse(remoteSeedNoDry.stdout).error.code).toBe('CAPABILITY_UNAVAILABLE')

      const remoteBackupNoDry = await runCli(['project', 'db', 'backup',
        '--env',
        'sandbox',
        '--dir',
        dir,
        '--config',
        'infra/custom.wrangler.jsonc',
        '--json',
      ])
      expect(remoteBackupNoDry.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
      expect(JSON.parse(remoteBackupNoDry.stdout).error.code).toBe('CAPABILITY_UNAVAILABLE')

      // deploy rollback updates local releases.json and POSTs to Console /releases
      writeFileSync(
        join(dir, '.aisaas', 'state', 'releases.json'),
        JSON.stringify([
          {
            release_id: 'rel-sandbox-aaaaaaaa',
            project_id: 'cfg-worker',
            env: 'sandbox',
            commit_sha: 'aaaaaaa',
            artifact_digest: 'a'.repeat(64),
            provider_version_id: '11111111-aaaa-bbbb-cccc-111111111111',
            deployed_at: '2026-01-01T00:00:00.000Z',
          },
          {
            release_id: 'rel-sandbox-bbbbbbbb',
            project_id: 'cfg-worker',
            env: 'sandbox',
            commit_sha: 'bbbbbbb',
            artifact_digest: 'b'.repeat(64),
            provider_version_id: '22222222-aaaa-bbbb-cccc-222222222222',
            deployed_at: '2026-01-02T00:00:00.000Z',
          },
        ]),
        'utf8',
      )

      const postedReleases: Array<Record<string, unknown>> = []
      const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method === 'POST' && req.url?.endsWith('/releases')) {
          const chunks: Buffer[] = []
          for await (const c of req) chunks.push(Buffer.from(c))
          postedReleases.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const port = (server.address() as AddressInfo).port

      const binDir = makeTempDir('aisaas-rb-bin-')
      const mockWrangler = join(binDir, 'wrangler')
      writeFileSync(mockWrangler, '#!/usr/bin/env bash\necho "Rolled back"\nexit 0\n', 'utf8')
      chmodSync(mockWrangler, 0o755)
      process.env.AISAAS_WRANGLER_BIN = mockWrangler

      try {
        const rbRes = await runCli([
          'project', 'deploy',
          'rollback',
          '--env',
          'sandbox',
          '--dir',
          dir,
          '--config',
          'infra/custom.wrangler.jsonc',
          '--url',
          `http://127.0.0.1:${port}`,
          '--token',
          'tok_rb',
          '--json',
        ])
        expect(rbRes.exitCode).toBe(EXIT_CODES.OK)
        const rbData = JSON.parse(rbRes.stdout).data
        expect(rbData.local_releases_updated).toBe(true)
        expect(rbData.console_release_recorded).toBe(true)
        const savedReleases = JSON.parse(
          readFileSync(join(dir, '.aisaas', 'state', 'releases.json'), 'utf8'),
        ) as Array<{ provider_version_id: string }>
        expect(savedReleases).toHaveLength(3)
        expect(savedReleases[2]?.provider_version_id).toBe('11111111-aaaa-bbbb-cccc-111111111111')
        expect(postedReleases).toHaveLength(1)
        expect(postedReleases[0]?.provider_version_id).toBe('11111111-aaaa-bbbb-cccc-111111111111')
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }

      // outreach-ledger.json resolves under projectDir (or ~/.config/aisaas/state when cwd === HOME) with 0600 permissions
      const projLedgerPath = resolveOutreachLedgerPath({
        cwd: process.env.HOME!,
        projectDir: dir,
        flags: {},
      } as never)
      expect(projLedgerPath).toBe(join(dir, '.aisaas', 'outreach-ledger.json'))
      writeOutreachLedger(projLedgerPath, { version: 1, entries: [], campaign_sends: [] })
      expect(statSync(projLedgerPath).mode & 0o777).toBe(0o600)

      const homeFallbackLedger = resolveOutreachLedgerPath({
        cwd: process.env.HOME!,
        projectDir: process.env.HOME!,
        flags: {},
      } as never)
      expect(homeFallbackLedger).toBe(join(resolveConfigDir(), 'state', 'outreach-ledger.json'))

      // checkPortfolioCollisions caps concurrency at <= 6 and discloses portfolio_unverified: true on network failure
      process.env.AISAAS_CONSOLE_URL = 'https://console.aisaaskit.app'
      process.env.AISAAS_CONSOLE_TOKEN = 'tok_portfolio'

      const netFail = await checkPortfolioCollisions('pdf invoice generator', async () => {
        throw new Error('ECONNRESET')
      })
      expect(netFail.checked).toBe(false)
      expect(netFail.portfolio_unverified).toBe(true)

      let inFlight = 0
      let maxConcurrentPerPool = 0
      const projects = Array.from({ length: 18 }, (_, i) => ({
        project_id: `proj-${i}`,
        name: `Proj ${i}`,
        domain: `proj-${i}.app`,
      }))
      let seoInFlight = 0
      const cappedFetch: FetchLike = async (url) => {
        const u = String(url)
        if (u.endsWith('/v1/control/projects')) {
          return new Response(JSON.stringify({ projects }), { status: 200 })
        }
        if (u.includes('/seo?')) {
          seoInFlight += 1
          maxConcurrentPerPool = Math.max(maxConcurrentPerPool, seoInFlight)
          await new Promise((r) => setTimeout(r, 10))
          seoInFlight -= 1
          return new Response(JSON.stringify({ top_queries: [] }), { status: 200 })
        }
        inFlight += 1
        await new Promise((r) => setTimeout(r, 5))
        inFlight -= 1
        return new Response(JSON.stringify({ nodes: [] }), { status: 200 })
      }
      const okPortfolio = await checkPortfolioCollisions('unique topic widget', cappedFetch)
      expect(okPortfolio.checked).toBe(true)
      expect(maxConcurrentPerPool).toBeLessThanOrEqual(6)
    })
  })

  describe('6. P1/P2 CLI security & ergonomics hardening (read-only cred exec, redaction, qa seo/walkthrough, env configPath, cluster retryable)', () => {
    it('blocks console cred exec in read-only mode, honors AISAAS_CONFIG_DIR, hardens nested/encoded/PEM redaction, and requires keys in schema', async () => {
      // AISAAS_CONFIG_DIR precedence over AISAAS_HOME_DIR, XDG_CONFIG_HOME, HOME
      const customCfg = makeTempDir('aisaas-cfg-dir-')
      expect(
        resolveConfigDir({
          env: {
            HOME: '/tmp/home-a',
            XDG_CONFIG_HOME: '/tmp/xdg-a',
            AISAAS_HOME_DIR: '/tmp/aisaas-home-a',
            AISAAS_CONFIG_DIR: customCfg,
          },
        }),
      ).toBe(resolve(customCfg))

      // Schema requires keys on console.cred.exec
      const schemaRes = await runCli(['schema', 'console.cred.exec', '--json'])
      expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
      const schemaData = JSON.parse(schemaRes.stdout).data.command as {
        inputSchema?: { required?: string[] }
      }
      expect(schemaData.inputSchema?.required).toContain('keys')

      // Fail-closed CRED_EXEC_BLOCKED_READ_ONLY when AISAAS_BLOCK_CRED_EXEC=1 or AISAAS_EXECUTION_MODE=read_only
      // (even when Console credentials are present in the environment!)
      process.env.AISAAS_CONSOLE_URL = 'https://console.aisaaskit.app'
      process.env.AISAAS_CONSOLE_TOKEN = 'tok_present_in_env'
      process.env.AISAAS_BLOCK_CRED_EXEC = '1'
      const blockedByFlag = await runCli([
        'console',
        'cred',
        'exec', '--yes',
        '--keys',
        'openseo_api_key',
        '--cmd',
        'echo hi',
        '--json',
      ])
      expect(blockedByFlag.exitCode).toBe(EXIT_CODES.FORBIDDEN)
      expect(JSON.parse(blockedByFlag.stdout).error?.code).toBe('CRED_EXEC_BLOCKED_READ_ONLY')

      delete process.env.AISAAS_BLOCK_CRED_EXEC
      process.env.AISAAS_EXECUTION_MODE = 'read_only'
      const blockedByMode = await runCli([
        'console',
        'cred',
        'exec', '--yes',
        '--keys',
        'openseo_api_key',
        '--cmd',
        'echo hi',
        '--json',
      ])
      expect(blockedByMode.exitCode).toBe(EXIT_CODES.FORBIDDEN)
      expect(JSON.parse(blockedByMode.stdout).error?.code).toBe('CRED_EXEC_BLOCKED_READ_ONLY')
      delete process.env.AISAAS_EXECUTION_MODE

      // Nested payload + JSON-escaped + base64url + base64(v+\n) + case-insensitive percent-encoding + PEM slices redaction
      const nestedSecret = 'sec"val/with+special=chars!'
      const pemLine = 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC7'
      const pemKey = `${'-----BEGIN ' + 'PRIVATE KEY-----'}\n${pemLine}\n${'-----END ' + 'PRIVATE KEY-----'}`
      const server = createServer((req, res) => {
        if (req.url?.includes('/credentials/resolve')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              env_vars: { MY_NESTED_SECRET: nestedSecret },
              credentials: {
                svc: {
                  payload: {
                    nested: { arr: [{ token: nestedSecret, pem: pemKey }] },
                  },
                },
              },
            }),
          )
          return
        }
        res.writeHead(404)
        res.end('{}')
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const port = (server.address() as AddressInfo).port
      try {
        process.env.AISAAS_CONSOLE_URL = `http://127.0.0.1:${port}`
        process.env.AISAAS_CONSOLE_TOKEN = 'tok_vault_redact_test_1234'
        const b64Url = Buffer.from(nestedSecret, 'utf8').toString('base64url')
        const b64Newline = Buffer.from(`${nestedSecret}\n`, 'utf8').toString('base64')
        const pctLower = encodeURIComponent(nestedSecret).replace(/%[0-9A-F]{2}/g, (m) =>
          m.toLowerCase(),
        )
        const jsonEsc = JSON.stringify(nestedSecret).slice(1, -1)
        const execRes = await runCli([
          'console',
          'cred',
          'exec', '--yes',
          '--keys',
          'svc',
          '--json',
          '--',
          process.execPath,
          '-e',
          `console.log(JSON.stringify({b64Url:${JSON.stringify(b64Url)},b64Newline:${JSON.stringify(b64Newline)},pctLower:${JSON.stringify(pctLower)},jsonEsc:${JSON.stringify(jsonEsc)},pemLine:${JSON.stringify(pemLine)}}))`,
        ])
        expect(execRes.exitCode).toBe(EXIT_CODES.OK)
        const out = JSON.parse(execRes.stdout).data.stdout as string
        expect(out).not.toContain(b64Url)
        expect(out).not.toContain(b64Newline)
        expect(out).not.toContain(pctLower)
        expect(out).not.toContain(jsonEsc)
        expect(out).not.toContain(pemLine)
        expect(out).toContain('***REDACTED***')
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })

    it('treats positional URL in qa seo as --url, skips local seo-geo-static-guard in qa walkthrough --url outside a project, forwards configPath in env telemetry, and sets retryable=false on cluster redirects', async () => {
      // Live HTTP server for qa seo & qa walkthrough
      const html =
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Example SEO Tool Title For Audit Pass</title><meta name="description" content="A comprehensive description that easily clears the SEO meta description length check for live audits."><link rel="canonical" href="LIVE_URL/"><meta property="og:title" content="Example"><meta property="og:description" content="Example desc"><meta property="og:image" content="LIVE_URL/og.png"></head><body><main><h1>Example Tool</h1><p>Rich SSR content with enough descriptive words to satisfy content verification checks during automated live SEO and walkthrough testing across domains.</p></main></body></html>'
      const server = createServer((req, res) => {
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        if (req.url?.startsWith('/redirect-loop')) {
          res.writeHead(302, { Location: `${origin}/elsewhere` })
          res.end()
          return
        }
        if (req.url === '/robots.txt') {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end(`User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`)
          return
        }
        if (req.url === '/llms.txt') {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end('# Example Tool\n> Summary\n')
          return
        }
        if (req.url === '/sitemap.xml') {
          res.writeHead(200, { 'content-type': 'application/xml' })
          res.end(`<?xml version="1.0"?><urlset><url><loc>${origin}/</loc></url></urlset>`)
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(html.replaceAll('LIVE_URL', origin))
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const port = (server.address() as AddressInfo).port
      const liveOrigin = `http://127.0.0.1:${port}`
      const emptyCwd = makeTempDir('non-project-cwd-')

      try {
        // qa seo https://... positional URL treated as live_url mode
        const seoRes = await runCli(['project', 'qa', 'seo', liveOrigin, '--json'], { cwd: emptyCwd })
        const seoParsed = JSON.parse(seoRes.stdout)
        expect(seoParsed.data?.mode).toBe('live_url')
        expect(seoParsed.data?.url).toBe(`${liveOrigin}/`)

        // qa walkthrough --url <url> without --dir outside an AISaaS project skips seo-geo-static-guard
        const wtRes = await runCli(['project', 'qa', 'walkthrough', '--url', liveOrigin, '--json'], {
          cwd: emptyCwd,
        })
        const wtParsed = JSON.parse(wtRes.stdout)
        const staticGuard = (wtParsed.data?.journeys ?? []).find(
          (j: { id: string }) => j.id === 'seo-geo-static-guard',
        )
        expect(staticGuard?.status).toBe('skipped')

        // cluster.ts redirect error sets retryable: false
        process.env.AISAAS_CONSOLE_URL = `${liveOrigin}/redirect-loop`
        process.env.AISAAS_CONSOLE_TOKEN = 'tok_cluster_redirect'
        const clusterRes = await runCli(['ops', 'cluster', 'status', '--json'])
        const clusterParsed = JSON.parse(clusterRes.stdout)
        expect(clusterRes.exitCode).not.toBe(EXIT_CODES.OK)
        expect(clusterParsed.error?.retryable).toBe(false)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }

      // env.ts configPath forwarding & --site-url error hint
      const customProj = makeTempDir('env-custom-cfg-')
      mkdirSync(join(customProj, 'infra'), { recursive: true })
      writeFileSync(
        join(customProj, 'infra', 'custom.wrangler.jsonc'),
        JSON.stringify({
          name: 'custom-app',
          env: {
            production: {
              routes: [{ pattern: 'custom-cfg.example.com', custom_domain: true }],
              vars: {
                PUBLIC_BASE_URL: 'https://custom-cfg.example.com',
                DASHBOARD_URL: 'https://console.example.com',
                DASHBOARD_API_TOKEN: 'tok_custom',
              },
            },
          },
        }),
        'utf8',
      )
      const readiness = inspectProjectTelemetryReadiness(customProj, 'production', {
        configPath: 'infra/custom.wrangler.jsonc',
      })
      expect(readiness.wrangler_found).toBe(true)
      expect(readiness.site_url).toBe('https://custom-cfg.example.com')

      delete process.env.AISAAS_CONSOLE_URL
      delete process.env.AISAAS_CONSOLE_TOKEN
      const probeWithCustomCfg = await probeProjectTelemetry(customProj, 'production', {
        configPath: 'infra/custom.wrangler.jsonc',
      })
      expect(probeWithCustomCfg.site_url).toBe('https://custom-cfg.example.com')

      const probeNoUrl = await probeProjectTelemetry(emptyCwd, 'production')
      expect(probeNoUrl.ok).toBe(false)
      expect(probeNoUrl.error).toContain('--site-url')
      expect(probeNoUrl.error).not.toContain('Pass --url ')
    })
  })
})

function failActionText(obj: unknown): string {
  return JSON.stringify(obj)
}
