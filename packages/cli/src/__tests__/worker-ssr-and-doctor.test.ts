import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SDK_VERSION_POLICY, EXIT_CODES } from '@aisaaskit/contracts'
import { resolveTrackingFilePath, resolveWranglerConfigPath } from '../core/project-paths.js'
import { runCli } from '../index.js'
import { auditProjectSeoGeo } from '../services/project/seo-audit.js'
import { resolveProjectIdForSdkReport } from '../services/project/version-policy.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

function createWorkerSsrFixture(opts?: {
  withExplicitConfigPaths?: boolean
  withLockfile?: boolean
}): string {
  const dir = makeTempDir('aisaas-worker-ssr-')
  mkdirSync(join(dir, '.aisaas'), { recursive: true })
  mkdirSync(join(dir, 'worker', 'src'), { recursive: true })
  mkdirSync(join(dir, 'worker', 'public', 'pages'), { recursive: true })

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'dtcshield-worker-fixture',
        private: true,
        dependencies: {
          '@aisaaskit/core': `^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended}`,
          '@aisaaskit/kit': `^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended}`,
        },
      },
      null,
      2,
    ),
    'utf8',
  )

  const configExtras = opts?.withExplicitConfigPaths
    ? `  workerConfig: 'worker/wrangler.jsonc',\n  trackingFile: 'worker/src/analytics.ts',\n`
    : ''
  writeFileSync(
    join(dir, 'aisaas.config.ts'),
    `export default {
  projectId: 'dtcshield',
  template: 'worker-ssr',
${configExtras}  domains: {
    production: 'https://dtcshield.example.com',
  },
} as const
`,
    'utf8',
  )

  writeFileSync(
    join(dir, '.aisaas', 'profile.yaml'),
    `project_id: dtcshield
template: worker-ssr
autonomy: A2
funnels:
  - id: core_scan
    events:
      - page_view
      - scan_started
      - scan_completed
      - checkout_completed
`,
    'utf8',
  )

  writeFileSync(
    join(dir, 'worker', 'wrangler.jsonc'),
    `{
  // Single-worker top-level bindings (no explicit env.sandbox / env.production)
  "name": "dtcshield-worker",
  "main": "src/index.ts",
  "compatibility_date": "2026-01-01",
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "dtcshield-db",
      "database_id": "12345678-aaaa-bbbb-cccc-1234567890ab"
    }
  ],
  "vars": {
    "SITE_URL": "https://dtcshield.example.com"
  }
}
`,
    'utf8',
  )

  writeFileSync(
    join(dir, 'worker', 'src', 'analytics.ts'),
    `export const ALLOWED_EVENTS = new Set<string>([
  'page_view',
  'scan_started',
  'scan_completed',
])

export async function recordServerEvent(
  _env: unknown,
  input: { eventName: string; props?: Record<string, unknown> },
) {
  return input.eventName
}
`,
    'utf8',
  )

  writeFileSync(
    join(dir, 'worker', 'src', 'seo_geo.ts'),
    `export const HOME_SEO = {
  title: 'DTCShield — Instant Store Compliance Scanner',
  description: 'Audit your storefront product pages for FTC/FDA claims.',
  canonical: 'https://dtcshield.example.com/',
}

export function injectHead(html: string): string {
  const jsonLd = JSON.stringify({ '@context': 'https://schema.org', '@type': 'WebApplication', name: 'DTCShield' })
  return html
    .replace('__SEO_TITLE__', HOME_SEO.title)
    .replace('__SEO_DESC__', HOME_SEO.description)
    .replace('__SEO_CANONICAL__', '<link rel="canonical" href="https://dtcshield.example.com/" />')
    .replace('__SEO_JSONLD__', \`<script type="application/ld+json">\${jsonLd}</script>\`)
    .replace('__SEO_H1__', 'Instant Store Compliance Scanner')
}
`,
    'utf8',
  )

  writeFileSync(
    join(dir, 'worker', 'src', 'index.ts'),
    `import { recordServerEvent } from './analytics.js'
import { injectHead } from './seo_geo.js'

export default {
  async fetch(req: Request, env: unknown): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname === '/robots.txt') return new Response('User-agent: *\\nAllow: /\\n')
    if (url.pathname === '/llms.txt') return new Response('# DTCShield\\n')
    if (url.pathname === '/sitemap.xml') return new Response('<urlset></urlset>')
    if (url.pathname === '/e' && req.method === 'POST') return new Response('{"ok":true}')
    if (url.pathname === '/api/scan') {
      await recordServerEvent(env, { eventName: 'checkout_completed' })
      return new Response('{"ok":true}')
    }
    return new Response(injectHead(''))
  },
}
`,
    'utf8',
  )

  writeFileSync(
    join(dir, 'worker', 'public', 'pages', 'home.html'),
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>__SEO_TITLE__</title>
  <meta name="description" content="__SEO_DESC__" />
  __SEO_CANONICAL__
  __SEO_JSONLD__
</head>
<body>
  <h1>__SEO_H1__</h1>
  <main>Paste your storefront URL to run a free compliance audit.</main>
</body>
</html>
`,
    'utf8',
  )

  if (opts?.withLockfile) {
    writeFileSync(
      join(dir, 'aisaas.lock'),
      `lock_version: 1
cli_version: ${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/cli'].recommended}
sdk_version: ${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended}
cli_api: 2.0.0
template: adopted
project_id: dtcshield
`,
      'utf8',
    )
  }

  return dir
}

describe('Worker SSR path resolution, seo-audit fallback, app verify, app adopt lockfile, and doctor live policy', () => {
  it('resolves wrangler config and tracking file from aisaas.config.ts overrides and Worker fallback locations', () => {
    const dir = makeTempDir('aisaas-paths-')
    mkdirSync(join(dir, 'custom'), { recursive: true })
    mkdirSync(join(dir, 'worker', 'src'), { recursive: true })
    writeFileSync(join(dir, 'worker', 'wrangler.jsonc'), '{"name":"fallback-worker"}\n', 'utf8')
    writeFileSync(join(dir, 'worker', 'src', 'analytics.ts'), 'export const ALLOWED_EVENTS = new Set(["a"])\n', 'utf8')

    // Fallback discovery without aisaas.config.ts
    expect(resolveWranglerConfigPath(dir)?.relative).toBe('worker/wrangler.jsonc')
    expect(resolveTrackingFilePath(dir)?.relative).toBe('worker/src/analytics.ts')
    expect(resolveProjectIdForSdkReport(dir)).toBe('fallback-worker')

    // Explicit overrides in aisaas.config.ts take precedence when present
    writeFileSync(join(dir, 'custom', 'wrangler.custom.jsonc'), '{"name":"custom-worker"}\n', 'utf8')
    writeFileSync(join(dir, 'custom', 'events.ts'), 'export const ALLOWED_EVENTS = new Set(["b"])\n', 'utf8')
    writeFileSync(
      join(dir, 'aisaas.config.ts'),
      `export default {
  workerConfig: 'custom/wrangler.custom.jsonc',
  trackingFile: 'custom/events.ts',
}
`,
      'utf8',
    )

    expect(resolveWranglerConfigPath(dir)?.relative).toBe('custom/wrangler.custom.jsonc')
    expect(resolveTrackingFilePath(dir)?.relative).toBe('custom/events.ts')
    expect(resolveProjectIdForSdkReport(dir)).toBe('custom-worker')
  })

  it('passes app verify, qa seo-audit, env list/check, and app inspect on a Cloudflare Worker SSR fixture (like dtcshield)', async () => {
    const dir = createWorkerSsrFixture({ withExplicitConfigPaths: true, withLockfile: true })

    // 1. qa seo passes in Worker SSR mode
    const seoRes = await runCli(['project', 'qa', 'seo', '--dir', dir, '--json'])
    expect(seoRes.exitCode).toBe(EXIT_CODES.OK)
    const seoData = JSON.parse(seoRes.stdout).data as {
      passed: boolean
      failed_count: number
      checks: Array<{ id: string; passed: boolean; details?: Record<string, unknown> }>
    }
    expect(seoData.passed).toBe(true)
    expect(seoData.failed_count).toBe(0)
    const discoveryCheck = seoData.checks.find((c) => c.id === 'geo.discovery_files')
    expect(discoveryCheck?.passed).toBe(true)
    expect(discoveryCheck?.details?.robots_source).toBe('worker_ssr')
    expect(discoveryCheck?.details?.llms_source).toBe('worker_ssr')
    expect(discoveryCheck?.details?.sitemap_source).toBe('worker_ssr')

    // 2. app verify passes completely (manifests, funnel consistency with ALLOWED_EVENTS + recordServerEvent, env, seo, sdk policy)
    const verifyRes = await runCli(['project', 'verify', '--dir', dir, '--json'])
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    const verifyEnv = JSON.parse(verifyRes.stdout)
    expect(verifyEnv.verdict).toBe('passed')
    expect(verifyEnv.data.passed).toBe(true)
    expect(verifyEnv.data.failed_count).toBe(0)

    // 3. env list & env check find worker/wrangler.jsonc cleanly
    const envListRes = await runCli(['project', 'env', 'list', '--dir', dir, '--json'])
    expect(envListRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(envListRes.stdout).data.config_path).toContain('worker/wrangler.jsonc')

    const envCheckRes = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', dir, '--json'])
    expect(envCheckRes.exitCode).toBe(EXIT_CODES.OK)
    const envCheckData = JSON.parse(envCheckRes.stdout).data as {
      passed: boolean
      findings: Array<{ code: string; severity: string }>
    }
    expect(envCheckData.passed).toBe(true)
    expect(envCheckData.findings.some((f) => f.code === 'TARGET_ENV_IMPLICIT_DEFAULT' && f.severity === 'warning')).toBe(true)

    // 4. app inspect reports resolved paths and all 4 tracking events (3 ALLOWED_EVENTS + 1 recordServerEvent)
    const inspectRes = await runCli(['project', 'inspect', '--dir', dir, '--json'])
    expect(inspectRes.exitCode).toBe(EXIT_CODES.OK)
    const inspectData = JSON.parse(inspectRes.stdout).data
    expect(inspectData.wrangler_config).toBe('worker/wrangler.jsonc')
    expect(inspectData.tracking_file).toBe('worker/src/analytics.ts')
    expect(inspectData.dangling_funnel_events).toEqual([])
    expect(inspectData.counts.tracking_event).toBe(4)

    // 5. Verify Worker SSR seo-audit still fails on genuine regressions (e.g., missing sitemap route & duplicate H1)
    writeFileSync(
      join(dir, 'worker', 'public', 'pages', 'home.html'),
      `<!doctype html><html><head><title>__SEO_TITLE__</title></head><body><h1>One</h1><h1>Two</h1></body></html>`,
      'utf8',
    )
    const brokenSeo = auditProjectSeoGeo(dir)
    expect(brokenSeo.passed).toBe(false)
    expect(brokenSeo.checks.find((c) => c.id === 'seo.h1_single')?.passed).toBe(false)
  })

  it('app adopt writes initial aisaas.lock in non-dry-run mode so doctor passes lockfile check', async () => {
    const dir = createWorkerSsrFixture({ withExplicitConfigPaths: true, withLockfile: false })
    expect(existsSync(join(dir, 'aisaas.lock'))).toBe(false)

    // Dry run must not write aisaas.lock
    const dryRes = await runCli(['project', 'adopt', '--dir', dir, '--dry-run', '--json'])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(join(dir, 'aisaas.lock'))).toBe(false)

    // Non-dry-run adopt writes aisaas.lock + adoption-report.json
    const adoptRes = await runCli(['project', 'adopt', '--dir', dir, '--json'])
    expect(adoptRes.exitCode).toBe(EXIT_CODES.OK)
    const adoptData = JSON.parse(adoptRes.stdout).data as {
      modified_files: string[]
      detected: { has_lockfile: boolean; wrangler_config: string; tracking_file: string }
    }
    expect(adoptData.modified_files).toContain('aisaas.lock')
    expect(adoptData.detected.has_lockfile).toBe(true)
    expect(adoptData.detected.wrangler_config).toBe('worker/wrangler.jsonc')
    expect(adoptData.detected.tracking_file).toBe('worker/src/analytics.ts')
    expect(existsSync(join(dir, 'aisaas.lock'))).toBe(true)
    expect(readFileSync(join(dir, 'aisaas.lock'), 'utf8')).toContain('project_id: dtcshield')

    // Doctor now passes lockfile check and reports healthy=true
    const doctorRes = await runCli(['doctor', '--dir', dir, '--json'])
    expect(doctorRes.exitCode).toBe(EXIT_CODES.OK)
    const doctorData = JSON.parse(doctorRes.stdout).data as {
      healthy: boolean
      checks: Array<{ name: string; ok: boolean; detail: string }>
    }
    expect(doctorData.healthy).toBe(true)
    expect(doctorData.checks.find((c) => c.name === 'lockfile')?.ok).toBe(true)
  })

  it('base doctor --remote fetches live /v1/control/sdk-policy with Bearer token and falls back cleanly on timeout/error', async () => {
    const dir = createWorkerSsrFixture({ withExplicitConfigPaths: true, withLockfile: true })

    let mode: 'ok' | 'hang' | 'error' = 'ok'
    let receivedAuth: string | undefined
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      receivedAuth = req.headers.authorization
      if (req.url === '/health') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.url?.startsWith('/v1/control/sdk-policy')) {
        if (mode === 'hang') {
          // Intentionally do not respond until closed
          return
        }
        if (mode === 'error') {
          res.statusCode = 503
          res.end('service unavailable')
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            ok: true,
            source: 'd1',
            policy: {
              ...DEFAULT_SDK_VERSION_POLICY,
              packages: {
                ...DEFAULT_SDK_VERSION_POLICY.packages,
                '@aisaaskit/kit': {
                  latest: '0.9.0',
                  recommended: '0.9.0',
                  min_required: '0.1.0',
                  blocked_versions: [],
                },
              },
            },
          }),
        )
        return
      }
      res.statusCode = 404
      res.end('not found')
    })

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    const addr = server.address() as AddressInfo
    const mockUrl = `http://127.0.0.1:${addr.port}`

    const prevControl = process.env.AISAAS_CONTROL_URL
    const prevDashboard = process.env.AISAAS_DASHBOARD_URL
    const prevToken = process.env.AISAAS_CONTROL_TOKEN
    const prevTimeout = process.env.AISAAS_SDK_POLICY_TIMEOUT_MS
    try {
      delete process.env.AISAAS_DASHBOARD_URL
      process.env.AISAAS_CONTROL_URL = mockUrl
      process.env.AISAAS_CONTROL_TOKEN = 'tok_doctor_live_test'
      process.env.AISAAS_SDK_POLICY_TIMEOUT_MS = '150'

      // 1. Live remote policy fetched and applied (reports policy=dashboard and warns kit 0.2.0 < 0.3.0)
      mode = 'ok'
      const liveDoc = await runCli(['doctor', '--remote', '--dir', dir, '--json'])
      expect(liveDoc.exitCode).toBe(EXIT_CODES.OK)
      const liveData = JSON.parse(liveDoc.stdout).data as {
        sdk_policy_source: string
        sdk_version_status: string
        checks: Array<{ name: string; ok: boolean; detail: string }>
      }
      expect(receivedAuth).toBe('Bearer tok_doctor_live_test')
      expect(liveData.sdk_policy_source).toBe('dashboard')
      expect(liveData.sdk_version_status).toBe('warn_recommended')
      const liveCheck = liveData.checks.find((c) => c.name === 'sdk_version_policy')
      expect(liveCheck?.ok).toBe(true)
      expect(liveCheck?.detail).toContain('policy=dashboard')

      // 2. Timeout falls back seamlessly to builtin_default
      mode = 'hang'
      const timeoutDoc = await runCli(['doctor', '--remote', '--dir', dir, '--json'])
      expect(timeoutDoc.exitCode).toBe(EXIT_CODES.OK)
      const timeoutData = JSON.parse(timeoutDoc.stdout).data as {
        sdk_policy_source: string
        sdk_version_status: string
        checks: Array<{ name: string; ok: boolean; detail: string }>
      }
      expect(timeoutData.sdk_policy_source).toBe('builtin_default')
      expect(timeoutData.sdk_version_status).toBe('up_to_date')
      expect(timeoutData.checks.find((c) => c.name === 'sdk_version_policy')?.detail).toContain(
        'policy=builtin_default',
      )

      // 3. HTTP 503 error falls back seamlessly to builtin_default
      mode = 'error'
      const errorDoc = await runCli(['doctor', '--remote', '--dir', dir, '--json'])
      expect(errorDoc.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(errorDoc.stdout).data.sdk_policy_source).toBe('builtin_default')
    } finally {
      server.closeAllConnections?.()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      if (prevControl === undefined) delete process.env.AISAAS_CONTROL_URL
      else process.env.AISAAS_CONTROL_URL = prevControl
      if (prevDashboard === undefined) delete process.env.AISAAS_DASHBOARD_URL
      else process.env.AISAAS_DASHBOARD_URL = prevDashboard
      if (prevToken === undefined) delete process.env.AISAAS_CONTROL_TOKEN
      else process.env.AISAAS_CONTROL_TOKEN = prevToken
      if (prevTimeout === undefined) delete process.env.AISAAS_SDK_POLICY_TIMEOUT_MS
      else process.env.AISAAS_SDK_POLICY_TIMEOUT_MS = prevTimeout
    }
  })

  it('passes qa seo --dir on Astro + Wrangler assets sites (wac/nts dist + site/pages/*.js routes and chaoschemy catch-all src/pages portal)', async () => {
    const validIndexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Free Printable Tracing Sheets</title>
  <meta name="description" content="Generate printable tracing worksheets in seconds." />
  <link rel="canonical" href="https://example.com/" />
  <link rel="icon" href="/favicon.svg" />
  <meta name="robots" content="index, follow, max-image-preview:large" />
  <meta property="og:image" content="https://example.com/og.png" />
  <meta name="twitter:image" content="https://example.com/og.png" />
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"WebApplication","name":"Tracing Sheets"}</script>
</head>
<body>
  <h1>Free Printable Tracing Sheets</h1>
  <p class="answer-capsule">Short answer: print custom tracing sheets in one click.</p>
</body>
</html>`

    // 1. WAC/NTS-style Astro site: srcDir=./site, public/ only has llms.txt, dist/ has built assets,
    //    site/pages/ has sitemap.xml.js and robots.txt.js, wrangler.toml sets [assets] directory = "dist".
    const wacDir = makeTempDir('aisaas-astro-wac-')
    mkdirSync(join(wacDir, 'public'), { recursive: true })
    mkdirSync(join(wacDir, 'dist'), { recursive: true })
    mkdirSync(join(wacDir, 'site', 'pages'), { recursive: true })
    mkdirSync(join(wacDir, 'src'), { recursive: true })
    writeFileSync(
      join(wacDir, 'wrangler.toml'),
      'name = "wac-test"\nmain = "src/index.js"\n[assets]\ndirectory = "dist"\n',
      'utf8',
    )
    writeFileSync(
      join(wacDir, 'astro.config.mjs'),
      "export default { srcDir: './site', publicDir: './public', outDir: './dist' }\n",
      'utf8',
    )
    writeFileSync(join(wacDir, 'src', 'index.js'), 'export default { fetch() { return new Response("ok") } }\n', 'utf8')
    writeFileSync(join(wacDir, 'public', 'llms.txt'), '# WAC Test\n\n- [Home](https://example.com/)\n', 'utf8')
    writeFileSync(join(wacDir, 'site', 'pages', 'sitemap.xml.js'), 'export function GET() { return new Response("<urlset/>") }\n', 'utf8')
    writeFileSync(join(wacDir, 'site', 'pages', 'robots.txt.js'), 'export function GET() { return new Response("User-agent: *\\nAllow: /\\n") }\n', 'utf8')
    writeFileSync(join(wacDir, 'dist', 'index.html'), validIndexHtml, 'utf8')
    writeFileSync(join(wacDir, 'dist', 'robots.txt'), 'User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n', 'utf8')
    writeFileSync(join(wacDir, 'dist', 'sitemap.xml'), '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>\n', 'utf8')
    writeFileSync(join(wacDir, 'dist', 'llms.txt'), '# WAC Test\n\n- [Home](https://example.com/)\n', 'utf8')

    const wacRes = await runCli(['project', 'qa', 'seo', '--dir', wacDir, '--json'])
    expect(wacRes.exitCode).toBe(EXIT_CODES.OK)
    const wacData = JSON.parse(wacRes.stdout).data as {
      passed: boolean
      failed_count: number
      checks: Array<{ id: string; passed: boolean; details?: Record<string, unknown> }>
    }
    expect(wacData.passed).toBe(true)
    expect(wacData.failed_count).toBe(0)
    expect(wacData.checks.find((c) => c.id === 'geo.discovery_files')?.passed).toBe(true)

    // Even if dist/sitemap.xml and dist/robots.txt are removed, Astro pages/*.js endpoints satisfy discovery_files
    rmSync(join(wacDir, 'dist', 'sitemap.xml'))
    rmSync(join(wacDir, 'dist', 'robots.txt'))
    const wacRouteOnly = auditProjectSeoGeo(wacDir)
    const wacRouteDiscovery = wacRouteOnly.checks.find((c) => c.id === 'geo.discovery_files')
    expect(wacRouteDiscovery?.passed).toBe(true)
    expect(wacRouteDiscovery?.details?.sitemap_source).toBe('astro_route')
    expect(wacRouteDiscovery?.details?.robots_source).toBe('astro_route')

    // 2. Chaoschemy-style Astro portal: src/pages/[...page].astro (catch-all, no Kit scaffold components),
    //    infra/site-worker/wrangler.toml with [assets] directory = "../../dist", built HTML/discovery in dist/.
    const chaosDir = makeTempDir('aisaas-astro-chaos-')
    mkdirSync(join(chaosDir, 'src', 'pages'), { recursive: true })
    mkdirSync(join(chaosDir, 'src', 'components'), { recursive: true })
    mkdirSync(join(chaosDir, 'infra', 'site-worker'), { recursive: true })
    mkdirSync(join(chaosDir, 'dist'), { recursive: true })
    writeFileSync(
      join(chaosDir, 'infra', 'site-worker', 'wrangler.toml'),
      'name = "chaos-test"\nmain = "src/index.js"\n[assets]\ndirectory = "../../dist"\n',
      'utf8',
    )
    writeFileSync(
      join(chaosDir, 'astro.config.mjs'),
      "export default { srcDir: './src', publicDir: './site', outDir: './dist' }\n",
      'utf8',
    )
    writeFileSync(join(chaosDir, 'src', 'pages', '[...page].astro'), '---\nconst { html } = Astro.props\n---\n<Fragment set:html={html} />\n', 'utf8')
    writeFileSync(join(chaosDir, 'src', 'components', 'AdBanner.astro'), '<div>Ad</div>\n', 'utf8')
    writeFileSync(join(chaosDir, 'dist', 'index.html'), validIndexHtml, 'utf8')
    writeFileSync(join(chaosDir, 'dist', 'robots.txt'), 'User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n', 'utf8')
    writeFileSync(join(chaosDir, 'dist', 'llms.txt'), '# Chaos Test\n\n- [Home](https://example.com/)\n', 'utf8')
    writeFileSync(join(chaosDir, 'dist', 'sitemap.xml'), '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>\n', 'utf8')

    const chaosRes = await runCli(['project', 'qa', 'seo', '--dir', chaosDir, '--json'])
    expect(chaosRes.exitCode).toBe(EXIT_CODES.OK)
    const chaosData = JSON.parse(chaosRes.stdout).data as {
      passed: boolean
      failed_count: number
      checks: Array<{ id: string; passed: boolean }>
    }
    expect(chaosData.passed).toBe(true)
    expect(chaosData.failed_count).toBe(0)

    // Genuine regression in built dist/index.html (missing sitemap.xml) still fails
    rmSync(join(chaosDir, 'dist', 'sitemap.xml'))
    const chaosBroken = auditProjectSeoGeo(chaosDir)
    expect(chaosBroken.passed).toBe(false)
    expect(chaosBroken.checks.find((c) => c.id === 'geo.discovery_files')?.passed).toBe(false)
  })
})
