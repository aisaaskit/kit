import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SDK_VERSION_POLICY, EXIT_CODES } from '@aisaaskit/contracts'
import {
  CLOUDFLARE_D1_TRANSIENT_RETRY_BACKOFFS_MS,
  isTransientCloudflareD1Error,
  runWranglerWithTransientRetry,
  type RunWranglerResult,
} from '../core/wrangler.js'
import { runCli } from '../index.js'
import { auditSdkMainPathWiring } from '../services/project/index.js'
import { addCreditsCapability, capabilityReport } from '../services/project/capabilities/index.js'
import { auditPricingLadderMonotonicity } from '../services/project/credits-governance.js'
import { executeWranglerD1MigrateRemote } from '../services/project/db.js'
import { checkPortfolioCollisions, type FetchLike } from '../services/discover/index.js'
import { autoDetectBillingConfig } from '../services/project/qa-billing.js'
import { evaluateVisualLayoutSnapshot, runMcpComplianceProbe } from '../services/project/qa/index.js'
import { auditHtmlDocument } from '../services/project/seo-audit.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createSamplePng(filePath: string, width: number, height: number): Promise<void> {
  mkdirSync(join(filePath, '..'), { recursive: true })
  await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 4, g: 120, b: 87, alpha: 1 },
    },
  })
    .png()
    .toFile(filePath)
}

function makeWranglerResult(overrides: Partial<RunWranglerResult> = {}): RunWranglerResult {
  return {
    cmd: 'wrangler',
    args: ['d1', 'migrations', 'apply', 'DB', '--remote', '-y'],
    command: ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--remote', '-y'],
    status: 0,
    stdout: '',
    stderr: '',
    retriedWithoutApiToken: false,
    ...overrides,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Loop 2 CLI & QA pipeline hardening regressions', () => {
  describe('1. [P0] Auto-wired credits capability in project init --with billing,credits & project add credits', () => {
    it('wires GET /api/credits, createProjectCreditsHooks(), and monotonic credits_pack on project init --template tool-first --with billing,credits', async () => {
      const root = makeTempDir('aisaas-loop2-credits-init-')
      const appDir = join(root, 'credit-demo')

      const res = await runCli(
        [
          'project',
          'init',
          'Credit Demo',
          '--template',
          'tool-first',
          '--with',
          'billing,credits',
          '--dir',
          appDir,
          '--json',
        ],
        { cwd: root },
      )
      expect(res.exitCode).toBe(EXIT_CODES.OK)

      const indexSrc = readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')
      const commerceSrc = readFileSync(join(appDir, 'server', 'commerce.ts'), 'utf8')

      // (a) GET /api/credits wired in server/index.ts with required balance & topup_configured fields
      expect(indexSrc).toContain("app.get('/api/credits'")
      expect(indexSrc).toContain('getAccountCreditSummary')
      expect(indexSrc).toContain('topup_configured')
      expect(indexSrc).toContain('available: summary.available')
      expect(indexSrc).toContain('reserved: summary.reserved')

      // (b) createProjectCreditsHooks() + monotonic credits_pack plan wired in server/commerce.ts
      expect(commerceSrc).toContain("import { createProjectCreditsHooks } from './credits'")
      expect(commerceSrc).toContain('hooks: createProjectCreditsHooks()')
      expect(commerceSrc).toContain("id: 'credits_pack'")
      expect(commerceSrc).toContain('amountCents: 1500')
      expect(commerceSrc).toContain('credits: 1000')
      expect(commerceSrc).toContain('grantsPro: false')

      // (c) project verify capability.credits, pricing ladder monotonicity, and qa billing detection all pass
      const cap = capabilityReport(appDir, 'credits')
      expect(cap.state).toBe('installed')
      expect(cap.missing).toEqual([])

      const ladder = auditPricingLadderMonotonicity(appDir)
      expect(ladder.applicable).toBe(true)
      expect(ladder.passed).toBe(true)
      expect(ladder.inversions).toEqual([])

      const detected = autoDetectBillingConfig(appDir)
      expect(detected.credits_enabled).toBe(true)
      expect(detected.billing_suite).toBe('credits_ledger')
      expect(detected.credits_capability.state).toBe('installed')
      expect(detected.credits_wiring_missing).toEqual([])
    })

    it('wires GET /api/credits, createProjectCreditsHooks(), and credits_pack idempotently via project add credits', async () => {
      const root = makeTempDir('aisaas-loop2-credits-add-')
      const appDir = join(root, 'plain-demo')

      const initRes = await runCli(
        ['project', 'init', 'Plain Demo', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const firstAdd = addCreditsCapability(appDir)
      expect(firstAdd.state).toBe('installed')
      expect(firstAdd.missing).toEqual([])
      expect(firstAdd.files_written).toContain('server/credits.ts')
      expect(firstAdd.files_written).toContain('server/commerce.ts')
      expect(firstAdd.files_written).toContain('server/index.ts')

      const secondAdd = addCreditsCapability(appDir)
      expect(secondAdd.already_enabled).toBe(true)
      expect(secondAdd.state).toBe('installed')
      expect(secondAdd.missing).toEqual([])
    })
  })

  describe('2. [P1] Transient Cloudflare 7403 / 9109 auto-retry in project db migrate & project env provision', () => {
    it('classifies transient Cloudflare 7403/9109/network errors vs auth tokens & real SQL syntax errors accurately', () => {
      expect(isTransientCloudflareD1Error('D1 error [code: 7403]')).toBe(true)
      expect(isTransientCloudflareD1Error('Unauthorized [code: 9109]')).toBe(true)
      expect(isTransientCloudflareD1Error('You are not authorized to access this service')).toBe(true)
      expect(isTransientCloudflareD1Error('502 Bad Gateway')).toBe(true)
      expect(isTransientCloudflareD1Error('503 Service Unavailable')).toBe(true)
      expect(isTransientCloudflareD1Error('504 Gateway Timeout')).toBe(true)
      expect(isTransientCloudflareD1Error('connect ETIMEDOUT')).toBe(true)
      expect(isTransientCloudflareD1Error('read ECONNRESET')).toBe(true)

      // Invalid API token is NOT transient (handled by OAuth fallback, not backoff sleep)
      expect(isTransientCloudflareD1Error('Invalid access token')).toBe(false)

      // Arbitrary numbers matching 502/503/504 without HTTP/status context MUST NOT trigger retry
      expect(isTransientCloudflareD1Error('listening on port 502')).toBe(false)
      expect(isTransientCloudflareD1Error('Parse error at line 504')).toBe(false)

      // Real SQL errors MUST NOT be treated as transient
      expect(isTransientCloudflareD1Error('near "SELEC": syntax error: SQLITE_ERROR [code: 7500]')).toBe(false)
      expect(isTransientCloudflareD1Error('SQLITE_CONSTRAINT: UNIQUE constraint failed')).toBe(false)
      expect(isTransientCloudflareD1Error('no such table: users')).toBe(false)
    })

    it('executeWranglerD1MigrateRemote retries transient 7403/9109 with [1500, 3000]ms backoff and succeeds on attempt 2, while SQL errors fail immediately on attempt 1', async () => {
      const sleeps: number[] = []
      let transientCalls = 0
      const target = {
        hasWranglerConfig: true,
        configPath: '/tmp/wrangler.jsonc',
        hasEnvBlock: true,
        hasD1Binding: true,
        binding: 'DB',
        databaseName: 'demo-sandbox',
        databaseId: '11111111-2222-4333-8444-555555555555',
        migrationsDir: 'database/migrations',
        allDatabases: [],
      }

      const okRes = await executeWranglerD1MigrateRemote('/tmp', 'sandbox', target, false, {
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        runner: () => {
          transientCalls += 1
          if (transientCalls === 1) {
            return makeWranglerResult({
              status: 1,
              stderr: 'A request to the Cloudflare API failed: [code: 7403]',
            })
          }
          return makeWranglerResult({
            status: 0,
            stdout: '✅ 0001_init.sql applied',
          })
        },
      })

      expect(transientCalls).toBe(2)
      expect(okRes.attempts).toBe(2)
      expect(okRes.retriedTransient).toBe(true)
      expect(sleeps).toEqual([CLOUDFLARE_D1_TRANSIENT_RETRY_BACKOFFS_MS[0]])

      // Transient 9109 across 2 failures succeeds on attempt 3 with [1500, 3000] backoff
      const sleeps9109: number[] = []
      let calls9109 = 0
      const retry3 = await runWranglerWithTransientRetry(
        ['d1', 'list', '--json'],
        { cwd: '/tmp' },
        {
          sleep: async (ms) => {
            sleeps9109.push(ms)
          },
        },
        () => {
          calls9109 += 1
          if (calls9109 <= 2) {
            return makeWranglerResult({
              status: 1,
              stderr: 'Unable to authenticate request [code: 9109]',
            })
          }
          return makeWranglerResult({ status: 0, stdout: '[]' })
        },
      )
      expect(calls9109).toBe(3)
      expect(retry3.attempts).toBe(3)
      expect(retry3.retriedTransient).toBe(true)
      expect(sleeps9109).toEqual([1500, 3000])

      // Real SQL syntax error fails immediately on attempt 1 without retrying or sleeping
      const sqlSleeps: number[] = []
      let sqlCalls = 0
      await expect(
        executeWranglerD1MigrateRemote('/tmp', 'sandbox', target, false, {
          sleep: async (ms) => {
            sqlSleeps.push(ms)
          },
          runner: () => {
            sqlCalls += 1
            return makeWranglerResult({
              status: 1,
              stderr: 'SQLITE_ERROR: near "CREAT": syntax error [code: 7500]',
            })
          },
        }),
      ).rejects.toMatchObject({
        code: 'WRANGLER_D1_MIGRATE_FAILED',
        retryable: false,
      })
      expect(sqlCalls).toBe(1)
      expect(sqlSleeps).toEqual([])
    })

    it('project env provision retries transient 7403 on wrangler d1 list and succeeds on attempt 2', async () => {
      const appDir = makeTempDir('aisaas-loop2-env-prov-')
      const binDir = makeTempDir('aisaas-loop2-env-bin-')
      writeFileSync(
        join(appDir, 'wrangler.jsonc'),
        JSON.stringify(
          {
            name: 'prov-demo',
            env: {
              sandbox: {
                name: 'prov-demo-sandbox',
                d1_databases: [
                  {
                    binding: 'DB',
                    database_name: 'prov-demo-sandbox-db',
                    database_id: 'REPLACE_WITH_D1_ID',
                  },
                ],
              },
            },
          },
          null,
          2,
        ),
        'utf8',
      )

      const countFile = join(binDir, 'd1-list-count.txt')
      const mockWrangler = join(binDir, 'wrangler-prov-flaky.sh')
      writeFileSync(
        mockWrangler,
        `#!/usr/bin/env bash
if [ "$1" = "d1" ] && [ "$2" = "list" ]; then
  COUNT=0
  if [ -f "${countFile}" ]; then
    COUNT=$(cat "${countFile}")
  fi
  COUNT=$((COUNT + 1))
  echo "$COUNT" > "${countFile}"
  if [ "$COUNT" -eq 1 ]; then
    echo "A request to the Cloudflare API failed [code: 7403]" >&2
    exit 1
  fi
  echo '[{"uuid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","name":"prov-demo-sandbox-db"}]'
  exit 0
fi
echo "unexpected args: $*" >&2
exit 1
`,
        'utf8',
      )
      chmodSync(mockWrangler, 0o755)

      const prevBin = process.env.AISAAS_WRANGLER_BIN
      try {
        process.env.AISAAS_WRANGLER_BIN = mockWrangler
        const res = await runCli(
          ['project', 'env', 'provision', '--env', 'sandbox', '--dir', appDir, '--json'],
          { cwd: appDir },
        )
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        expect(readFileSync(countFile, 'utf8').trim()).toBe('2')
        const parsed = JSON.parse(res.stdout) as {
          notices: string[]
          data: { d1_reused: Array<{ database_id: string }> }
        }
        expect(parsed.data.d1_reused[0]?.database_id).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
        expect(parsed.notices.some((n) => n.includes('attempt 2'))).toBe(true)
        expect(readFileSync(join(appDir, 'wrangler.jsonc'), 'utf8')).toContain(
          'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        )
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
      }
    }, 15_000)
  })

  describe('3. [P1] project assets optimize cleans og-image.svg + preview-placeholder.svg and syncs SVG favicon', () => {
    it('deletes public/og-image.svg and public/preview-placeholder.svg into cleaned_placeholders and syncs --favicon .svg to public/favicon.svg', async () => {
      const projectDir = makeTempDir('aisaas-loop2-assets-')
      const publicDir = join(projectDir, 'public')
      const srcDir = join(projectDir, 'assets-src')
      mkdirSync(publicDir, { recursive: true })
      mkdirSync(srcDir, { recursive: true })

      // Template placeholders + stale favicon.svg
      writeFileSync(join(publicDir, 'og-image.svg'), '<svg><text>placeholder</text></svg>', 'utf8')
      writeFileSync(join(publicDir, 'preview-placeholder.svg'), '<svg><text>legacy</text></svg>', 'utf8')
      writeFileSync(join(publicDir, 'favicon.svg'), '<svg><rect fill="#cccccc"/></svg>', 'utf8')

      const ogSrc = join(srcDir, 'og-custom.png')
      await createSamplePng(ogSrc, 1400, 800)

      const newSvgContent =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#047857"/></svg>'
      const brandSvgSrc = join(srcDir, 'brand-mark.svg')
      writeFileSync(brandSvgSrc, newSvgContent, 'utf8')

      const res = await runCli(
        [
          'project',
          'assets',
          'optimize',
          '--dir',
          projectDir,
          '--og',
          ogSrc,
          '--favicon',
          brandSvgSrc,
          '--no-webp',
          '--json',
        ],
        { cwd: projectDir },
      )
      expect(res.exitCode).toBe(EXIT_CODES.OK)

      const data = JSON.parse(res.stdout).data as {
        og: { output: string }
        favicon_svg: { source: string; output: string; bytes: number } | null
        cleaned_placeholders: string[]
        summary: { cleaned_placeholder_count: number; favicon_svg_synced: boolean }
      }

      expect(data.og.output).toBe('public/og-image.png')
      expect(existsSync(join(publicDir, 'og-image.png'))).toBe(true)
      expect(existsSync(join(publicDir, 'og-image.svg'))).toBe(false)
      expect(existsSync(join(publicDir, 'preview-placeholder.svg'))).toBe(false)
      expect(data.cleaned_placeholders).toEqual(
        expect.arrayContaining(['public/og-image.svg', 'public/preview-placeholder.svg']),
      )
      expect(data.summary.cleaned_placeholder_count).toBe(2)

      expect(data.favicon_svg).toMatchObject({
        source: 'assets-src/brand-mark.svg',
        output: 'public/favicon.svg',
      })
      expect(data.favicon_svg?.bytes).toBeGreaterThan(0)
      expect(data.summary.favicon_svg_synced).toBe(true)
      expect(readFileSync(join(publicDir, 'favicon.svg'), 'utf8')).toBe(newSvgContent)
    })
  })

  describe('4. [P1] discover.ts generic stop-word portfolio collision prevention', () => {
    it('does not collide "bulk utm builder" against listvaro:/bulk-barcode-generator while catching genuine "barcode label generator" collision', async () => {
      const prevUrl = process.env.AISAAS_CONSOLE_URL
      const prevTok = process.env.AISAAS_CONSOLE_TOKEN
      process.env.AISAAS_CONSOLE_URL = 'https://console.aisaaskit.app'
      process.env.AISAAS_CONSOLE_TOKEN = 'test-token'

      const mockFetch: FetchLike = async (url) => {
        const u = String(url)
        if (u.endsWith('/v1/control/projects')) {
          return new Response(
            JSON.stringify({
              projects: [{ project_id: 'listvaro', name: 'Listvaro', domain: 'listvaro.com' }],
            }),
            { status: 200 },
          )
        }
        if (u.includes('/listvaro/') && u.includes('/graph')) {
          return new Response(
            JSON.stringify({
              nodes: [{ kind: 'page', route: '/bulk-barcode-generator' }],
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ pages: [], top_queries: [] }), { status: 200 })
      }

      try {
        const utmRes = await checkPortfolioCollisions('bulk utm builder', mockFetch)
        expect(utmRes.conflicts).toEqual([])

        const invoiceRes = await checkPortfolioCollisions('bulk invoice creator', mockFetch)
        expect(invoiceRes.conflicts).toEqual([])

        const barcodeRes = await checkPortfolioCollisions('barcode label generator', mockFetch)
        expect(barcodeRes.conflicts).toContain('listvaro:/bulk-barcode-generator')
      } finally {
        if (prevUrl === undefined) delete process.env.AISAAS_CONSOLE_URL
        else process.env.AISAAS_CONSOLE_URL = prevUrl
        if (prevTok === undefined) delete process.env.AISAAS_CONSOLE_TOKEN
        else process.env.AISAAS_CONSOLE_TOKEN = prevTok
      }
    })
  })

  describe('5. [P1/P2] QA & theme fixes', () => {
    it('5a. dev-emerald theme uses WCAG AA #047857 for --primary instead of #059669', async () => {
      const root = makeTempDir('aisaas-loop2-emerald-')
      const appDir = join(root, 'emerald-demo')
      const res = await runCli(
        [
          'project',
          'init',
          'Emerald Demo',
          '--template',
          'tool-first',
          '--theme',
          'dev-emerald',
          '--dir',
          appDir,
          '--json',
        ],
        { cwd: root },
      )
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const css = readFileSync(join(appDir, 'web', 'src', 'styles', 'globals.css'), 'utf8')
      expect(css).toContain('--primary: #047857;')
      expect(css).not.toContain('--primary: #059669;')
    })

    it('5b. project verify hand_written_paddle_hmac excludes web/ files and non-billing webhook tools when server/commerce.ts uses @aisaaskit/kit/commerce', () => {
      const dir = makeTempDir('aisaas-loop2-hmac-')
      mkdirSync(join(dir, 'server', 'actions'), { recursive: true })
      mkdirSync(join(dir, 'web', 'src', 'components'), { recursive: true })

      const recCore = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended
      const recKit = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'hmac-tool-demo',
          dependencies: { '@aisaaskit/core': `^${recCore}`, '@aisaaskit/kit': `^${recKit}` },
        }),
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'commerce.ts'),
        `import { createCommerce } from '@aisaaskit/kit/commerce'\nexport const commerce = createCommerce({ plans: [] })\n`,
        'utf8',
      )
      // Frontend UI/docs file referencing Paddle signature format & subtle.verify
      writeFileSync(
        join(dir, 'web', 'src', 'components', 'WebhookSignatureDemo.tsx'),
        `export async function demo(key: CryptoKey, raw: string) {
  const sample = 'ts=1700000000;h1=abcdef'
  return crypto.subtle.verify('HMAC', key, new Uint8Array(), new TextEncoder().encode(sample + raw))
}\n`,
        'utf8',
      )
      // Non-billing developer webhook-testing action
      writeFileSync(
        join(dir, 'server', 'actions', 'verifyWebhookSignature.ts'),
        `export async function verifyWebhookSignature(key: CryptoKey, payload: string) {
  return crypto.subtle.verify('HMAC', key, new Uint8Array(), new TextEncoder().encode(payload))
}\n`,
        'utf8',
      )

      const audit = auditSdkMainPathWiring(dir)
      expect(
        audit.hand_written_duplicates.filter((d) => d.kind === 'hand_written_paddle_hmac'),
      ).toEqual([])
    })

    it('5c. qa mcp mcp.registry_slug_alignment skips loopback / *.workers.dev mismatch and checks serverCard.websiteUrl when present', async () => {
      function makeMockMcpFetch(card: Record<string, unknown>, serverInfoName: string): typeof fetch {
        return (async (input, init) => {
          const url = String(input)
          if (url.endsWith('/.well-known/mcp/server-card.json')) {
            return Response.json(card, { status: 200 })
          }
          if (url.endsWith('/.well-known/glama.json')) {
            return new Response('not found', { status: 404 })
          }
          const body = JSON.parse(String(init?.body ?? '{}')) as { id?: unknown; method?: string }
          if (body.method === 'initialize') {
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-03-26',
                serverInfo: { name: serverInfoName, version: '1.0.0' },
              },
            })
          }
          if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
          if (body.method === 'tools/list') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping_tool' }] } })
          }
          if (body.method === 'prompts/list') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { prompts: [] } })
          }
          if (body.method === 'resources/list') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { resources: [] } })
          }
          if (body.method === 'resources/templates/list') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { resourceTemplates: [] } })
          }
          if (body.method === 'ping') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: {} })
          }
          return new Response('not found', { status: 404 })
        }) as typeof fetch
      }

      // Loopback host skips mismatch failure/warning
      const loopbackReport = await runMcpComplianceProbe('http://127.0.0.1:8787/api/mcp', {
        skipAuthProbe: true,
        fetchImpl: makeMockMcpFetch(
          { name: 'com.mytool/mytool-mcp' },
          'com.mytool/mytool-mcp',
        ),
      })
      const loopbackSlug = loopbackReport.checks.find((c) => c.id === 'mcp.registry_slug_alignment')
      expect(loopbackSlug?.passed).toBe(true)
      expect(loopbackSlug?.status).toBe('skip')

      // *.workers.dev host without websiteUrl skips host alignment for valid reverse-DNS slugs,
      // while still reporting a format warning when card name is not reverse-DNS
      const workersReverseDnsNoSite = await runMcpComplianceProbe(
        'https://mytool-sandbox.example-account.workers.dev/api/mcp',
        {
          skipAuthProbe: true,
          fetchImpl: makeMockMcpFetch(
            { name: 'com.mytool/mytool-mcp' },
            'com.mytool/mytool-mcp',
          ),
        },
      )
      const workersReverseDnsSlug = workersReverseDnsNoSite.checks.find(
        (c) => c.id === 'mcp.registry_slug_alignment',
      )
      expect(workersReverseDnsSlug?.passed).toBe(true)
      expect(workersReverseDnsSlug?.status).toBe('skip')

      const workersNonReverseDns = await runMcpComplianceProbe(
        'https://mytool-sandbox.example-account.workers.dev/api/mcp',
        {
          skipAuthProbe: true,
          fetchImpl: makeMockMcpFetch({ name: 'mytool-mcp' }, 'mytool-mcp'),
        },
      )
      expect(workersNonReverseDns.passed).toBe(true)
      const workersNonReverseDnsSlug = workersNonReverseDns.checks.find(
        (c) => c.id === 'mcp.registry_slug_alignment',
      )
      expect(workersNonReverseDnsSlug?.passed).toBe(false)
      expect(workersNonReverseDnsSlug?.severity).toBe('warning')
      expect(workersNonReverseDnsSlug?.status).toBe('warn')

      // *.workers.dev host WITH serverCard.websiteUrl aligns against websiteUrl
      const workersWithSite = await runMcpComplianceProbe(
        'https://listvaro-sandbox.example-account.workers.dev/api/mcp',
        {
          skipAuthProbe: true,
          fetchImpl: makeMockMcpFetch(
            { name: 'com.listvaro/listvaro-mcp', websiteUrl: 'https://listvaro.com' },
            'com.listvaro/listvaro-mcp',
          ),
        },
      )
      const workersWithSiteSlug = workersWithSite.checks.find(
        (c) => c.id === 'mcp.registry_slug_alignment',
      )
      expect(workersWithSiteSlug?.passed).toBe(true)
      expect(workersWithSiteSlug?.status).toBe('pass')
    })

    it('5d. qa smoke smoke.geo_answer_capsule_or_table exempts /about, /privacy, /terms, /refund-policy', () => {
      const plainHtml =
        '<!doctype html><html><head><title>Legal Policy Page</title><link rel="canonical" href="https://example.com/privacy"></head><body><h1>Privacy Policy</h1><p>' +
        'We respect your privacy and handle all requests locally without storing sensitive payloads. '.repeat(
          10,
        ) +
        '</p></body></html>'

      for (const route of ['/about', '/privacy', '/terms', '/refund-policy', '/privacy/']) {
        const report = auditHtmlDocument(plainHtml, {
          url: `https://example.com${route}`,
          statusCode: 200,
        })
        const check = report.checks.find((c) => c.id === 'smoke.geo_answer_capsule_or_table')
        expect(check?.passed).toBe(true)
        expect(check?.severity).toBe('error')
        expect(check?.status).toBe('pass')
        expect(check?.details).toMatchObject({ not_applicable: true })
        expect((check?.details as Record<string, unknown>)?.warning).toBeUndefined()
      }

      // Non-exempt landing route still warns when capsule/table is missing
      const homeReport = auditHtmlDocument(plainHtml, {
        url: 'https://example.com/',
        statusCode: 200,
      })
      const homeCheck = homeReport.checks.find((c) => c.id === 'smoke.geo_answer_capsule_or_table')
      expect(homeCheck?.severity).toBe('warning')
      expect(homeCheck?.status).toBe('warn')
    })

    it('5e. qa walkthrough visual.mobile_tap_targets measures <label> box for checkbox/radio and sets status="pass" for passing visual checks', () => {
      const res = evaluateVisualLayoutSnapshot({
        viewport: 'mobile',
        viewportWidth: 390,
        viewportHeight: 844,
        documentScrollWidth: 390,
        tapTargets: [
          {
            selector: 'input[type="checkbox"]#agree',
            text: 'I agree to the terms',
            tagName: 'input',
            inputType: 'checkbox',
            rect: { left: 16, top: 210, right: 30, bottom: 224, width: 14, height: 14 },
            labelRect: { left: 12, top: 196, right: 220, bottom: 240, width: 208, height: 44 },
          },
          {
            selector: 'input[type="radio"]#plan-monthly',
            text: 'Monthly billing',
            tagName: 'input',
            inputType: 'radio',
            rect: { left: 16, top: 260, right: 30, bottom: 274, width: 14, height: 14 },
            labelRect: { left: 12, top: 248, right: 200, bottom: 292, width: 188, height: 44 },
          },
          {
            selector: 'button.submit',
            text: 'Continue',
            tagName: 'button',
            rect: { left: 16, top: 310, right: 374, bottom: 358, width: 358, height: 48 },
          },
        ],
        headerNavItems: [
          { selector: 'header a.home', text: 'Home' },
          { selector: 'header a.pricing', text: 'Pricing' },
        ],
        primaryAboveFoldCandidates: [
          {
            kind: 'form',
            selector: 'form#tool',
            rect: { left: 16, top: 160, right: 374, bottom: 420, width: 358, height: 260 },
          },
        ],
      })

      expect(res.passed).toBe(true)
      const tapCheck = res.checks.find((c) => c.id === 'visual.mobile_tap_targets')
      expect(tapCheck?.passed).toBe(true)
      expect(tapCheck?.status).toBe('pass')

      const navCheck = res.checks.find((c) => c.id === 'visual.header_nav_density')
      expect(navCheck?.passed).toBe(true)
      expect(navCheck?.status).toBe('pass')

      const foldCheck = res.checks.find((c) => c.id === 'visual.above_the_fold_primary')
      expect(foldCheck?.passed).toBe(true)
      expect(foldCheck?.status).toBe('pass')

      // An unlabeled 14x14px checkbox still triggers a warning with status="warn"
      const badRes = evaluateVisualLayoutSnapshot({
        viewport: 'mobile',
        viewportWidth: 390,
        viewportHeight: 844,
        documentScrollWidth: 390,
        tapTargets: [
          {
            selector: 'input[type="checkbox"]#bare',
            tagName: 'input',
            inputType: 'checkbox',
            rect: { left: 16, top: 210, right: 30, bottom: 224, width: 14, height: 14 },
          },
        ],
      })
      const badTap = badRes.checks.find((c) => c.id === 'visual.mobile_tap_targets')
      expect(badTap?.passed).toBe(false)
      expect(badTap?.status).toBe('warn')
    })
  })
})
