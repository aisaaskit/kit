import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { extractExpectedLocalHashedAssets, extractSameOriginStaticAssets } from '../services/project/deploy/index.js'
import { formatSmokeNetworkCause } from '../services/project/qa/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const FILLER_WORDS = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')

function makeValidHtml(opts: { title: string; canonical: string; includeIcon?: boolean }): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  ${opts.includeIcon ? '<link rel="icon" type="image/svg+xml" href="/favicon.svg" />' : ''}
  <title>${opts.title}</title>
  <link rel="canonical" href="${opts.canonical}" />
</head>
<body>
  <h1>${opts.title}</h1>
  <p>${FILLER_WORDS}</p>
</body>
</html>`
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.2.10 P1 fixes: TK-e7154cb1a8b0 & TK-e9c7f6a91303', () => {
  describe('TK-e7154cb1a8b0: deploy verify probes referenced same-origin static assets', () => {
    it('extractSameOriginStaticAssets picks first same-origin script, stylesheet, and icon while skipping external origins, data: URIs, comments, and JSON-LD', () => {
      const html = `<!doctype html>
<html>
<head>
  <!-- <script src="/_astro/commented.js"></script> -->
  <script type="application/ld+json" src="/ignored-ld.json">{}</script>
  <script src="https://cdn.other-host.example/analytics.js"></script>
  <script src="data:text/javascript,console.log(1)"></script>
  <script type="module" src="/_astro/app.js"></script>
  <script src="/_astro/second.js"></script>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter" />
  <link href="/_astro/style.css" rel="stylesheet" />
  <link rel="icon" href="data:image/svg+xml,<svg/>" />
  <link rel="shortcut icon" href="https://other.example/fav.ico" />
  <link rel="icon" type="image/png" href="/favicon.png" />
</head>
<body><h1>Hello</h1></body>
</html>`

      const assets = extractSameOriginStaticAssets(html, 'https://app.example.com/')
      expect(assets).toEqual([
        { kind: 'script', path: '/_astro/app.js', url: 'https://app.example.com/_astro/app.js' },
        { kind: 'stylesheet', path: '/_astro/style.css', url: 'https://app.example.com/_astro/style.css' },
        { kind: 'icon', path: '/favicon.png', url: 'https://app.example.com/favicon.png' },
      ])

      expect(extractSameOriginStaticAssets('<!doctype html><h1>No assets</h1>', 'https://app.example.com/')).toEqual(
        [],
      )
    })

    it('succeeds when /api/health, /, and referenced /_astro/app.js, /_astro/style.css, /favicon.png return 200 (including transient 404 -> 200 retry on /_astro/app.js)', async () => {
      let jsAttempts = 0
      const requestedPaths: string[] = []

      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        requestedPaths.push(pathname)
        if (pathname === '/api/health') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (pathname === '/') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end(`<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter" />
  <link rel="stylesheet" href="/_astro/style.css" />
  <link rel="icon" href="data:image/svg+xml,<svg/>" />
  <link rel="icon" href="/favicon.png" />
  <script src="https://analytics.external.invalid/tracker.js"></script>
  <script type="module" src="/_astro/app.js"></script>
</head>
<body><h1>Ready</h1></body>
</html>`)
          return
        }
        if (pathname === '/_astro/app.js') {
          jsAttempts += 1
          if (jsAttempts === 1) {
            res.statusCode = 404
            res.end('Propagating')
            return
          }
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/javascript')
          res.end('console.log("ok")')
          return
        }
        if (pathname === '/_astro/style.css') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/css')
          res.end('body { margin: 0; }')
          return
        }
        if (pathname === '/favicon.png') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'image/png')
          res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
          return
        }
        res.statusCode = 404
        res.end('Not Found')
      })

      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      const appDir = makeTempDir('aisaas-v0210-verify-ok-')
      writeFileSync(join(appDir, 'aisaas.config.ts'), `export default { projectId: 'asset-ok-app' }\n`)

      const prevMax = process.env.AISAAS_VERIFY_MAX_ATTEMPTS
      try {
        process.env.AISAAS_VERIFY_MAX_ATTEMPTS = '3'
        const verifyRes = await runCli([
          'project', 'deploy',
          'verify',
          '--env',
          'sandbox',
          '--site-url',
          baseUrl,
          '--allow-untracked-release',
          '--dir',
          appDir,
          '--json',
        ])
        expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(verifyRes.stdout) as {
          notices: string[]
          data: {
            verified: boolean
            health_ok: boolean
            homepage_ok: boolean
            homepage_status: number
            assets_ready: boolean
            asset_checks: Array<{
              kind: 'script' | 'stylesheet' | 'icon'
              path: string
              url: string
              ok: boolean
              status: number
              attempts: number
            }>
          }
        }
        expect(env.data.verified).toBe(true)
        expect(env.data.health_ok).toBe(true)
        expect(env.data.homepage_ok).toBe(true)
        expect(env.data.homepage_status).toBe(200)
        expect(env.data.assets_ready).toBe(true)
        expect(env.data.asset_checks).toEqual([
          {
            kind: 'script',
            path: '/_astro/app.js',
            url: `${baseUrl}/_astro/app.js`,
            ok: true,
            status: 200,
            attempts: 2,
          },
          {
            kind: 'stylesheet',
            path: '/_astro/style.css',
            url: `${baseUrl}/_astro/style.css`,
            ok: true,
            status: 200,
            attempts: 1,
          },
          {
            kind: 'icon',
            path: '/favicon.png',
            url: `${baseUrl}/favicon.png`,
            ok: true,
            status: 200,
            attempts: 1,
          },
        ])
        expect(jsAttempts).toBe(2)
        expect(env.notices.some((n) => n.includes('/_astro/app.js') && n.includes('attempt 2/3'))).toBe(true)
        expect(requestedPaths).toContain('/_astro/app.js')
        expect(requestedPaths).toContain('/_astro/style.css')
        expect(requestedPaths).toContain('/favicon.png')
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
        if (prevMax === undefined) delete process.env.AISAAS_VERIFY_MAX_ATTEMPTS
        else process.env.AISAAS_VERIFY_MAX_ATTEMPTS = prevMax
      }
    })

    it('sets homepage_ok=true, assets_ready=false, verified=false and fails with diagnostic detail when referenced /_astro/missing.js persistently returns 404', async () => {
      let missingAttempts = 0

      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        if (pathname === '/api/health') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (pathname === '/') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end(`<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="/_astro/style.css" />
  <script type="module" src="/_astro/missing.js"></script>
</head>
<body><h1>Missing Bundle</h1></body>
</html>`)
          return
        }
        if (pathname === '/_astro/style.css') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/css')
          res.end('body {}')
          return
        }
        if (pathname === '/_astro/missing.js') {
          missingAttempts += 1
          res.statusCode = 404
          res.end('Not Found')
          return
        }
        res.statusCode = 404
        res.end('Not Found')
      })

      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      const appDir = makeTempDir('aisaas-v0210-verify-missing-')
      writeFileSync(join(appDir, 'aisaas.config.ts'), `export default { projectId: 'asset-missing-app' }\n`)

      const prevMax = process.env.AISAAS_VERIFY_MAX_ATTEMPTS
      try {
        process.env.AISAAS_VERIFY_MAX_ATTEMPTS = '2'
        const verifyRes = await runCli([
          'project', 'deploy',
          'verify',
          '--env',
          'sandbox',
          '--site-url',
          baseUrl,
          '--dir',
          appDir,
          '--json',
        ])
        expect(verifyRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const env = JSON.parse(verifyRes.stdout) as {
          ok: boolean
          error: { code: string; reason: string }
          data: {
            verified: boolean
            health_ok: boolean
            homepage_ok: boolean
            homepage_status: number
            assets_ready: boolean
            asset_checks: Array<{
              kind: string
              path: string
              url: string
              ok: boolean
              status: number
              attempts: number
            }>
          }
        }
        expect(env.ok).toBe(false)
        expect(env.error.code).toBe('DEPLOY_VERIFY_FAILED')
        expect(env.error.reason).toContain('/_astro/missing.js')
        expect(env.error.reason).toContain('404')
        expect(env.data.health_ok).toBe(true)
        expect(env.data.homepage_ok).toBe(true)
        expect(env.data.homepage_status).toBe(200)
        expect(env.data.assets_ready).toBe(false)
        expect(env.data.verified).toBe(false)
        expect(missingAttempts).toBe(2)
        expect(env.data.asset_checks).toEqual([
          {
            kind: 'script',
            path: '/_astro/missing.js',
            url: `${baseUrl}/_astro/missing.js`,
            ok: false,
            status: 404,
            attempts: 2,
          },
          {
            kind: 'stylesheet',
            path: '/_astro/style.css',
            url: `${baseUrl}/_astro/style.css`,
            ok: true,
            status: 200,
            attempts: 1,
          },
        ])
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
        if (prevMax === undefined) delete process.env.AISAAS_VERIFY_MAX_ATTEMPTS
        else process.env.AISAAS_VERIFY_MAX_ATTEMPTS = prevMax
      }
    })
  })

  describe('TK-ac9522eaabc8: deploy verify detects stale previous release HTML served by edge', () => {
    it('extractExpectedLocalHashedAssets extracts hashed assets from dist/index.html, dist/client/index.html, or dist/_astro/ fallback, and returns [] without dist', () => {
      const noDistDir = makeTempDir('aisaas-v0213-nodist-')
      expect(extractExpectedLocalHashedAssets(noDistDir)).toEqual([])

      const distHtmlDir = makeTempDir('aisaas-v0213-dist-html-')
      mkdirSync(join(distHtmlDir, 'dist'), { recursive: true })
      writeFileSync(
        join(distHtmlDir, 'dist', 'index.html'),
        `<!doctype html><html><head>
          <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter" />
          <link rel="stylesheet" href="/_astro/index.KOT1LX3a.css" />
          <script type="module" src="/assets/app-Ab12Cd34.js"></script>
          <link rel="icon" href="/favicon.svg" />
        </head><body><h1>New</h1></body></html>`,
      )
      expect(extractExpectedLocalHashedAssets(distHtmlDir)).toEqual([
        '/assets/app-Ab12Cd34.js',
        '/_astro/index.KOT1LX3a.css',
      ])

      const distClientHtmlDir = makeTempDir('aisaas-v0213-dist-client-')
      mkdirSync(join(distClientHtmlDir, 'dist', 'client'), { recursive: true })
      writeFileSync(
        join(distClientHtmlDir, 'dist', 'client', 'index.html'),
        `<!doctype html><html><head><link rel="stylesheet" href="/_astro/client.NEW999.css" /></head></html>`,
      )
      expect(extractExpectedLocalHashedAssets(distClientHtmlDir)).toEqual(['/_astro/client.NEW999.css'])

      const astroDirOnly = makeTempDir('aisaas-v0213-astro-dir-')
      mkdirSync(join(astroDirOnly, 'dist', '_astro'), { recursive: true })
      writeFileSync(join(astroDirOnly, 'dist', '_astro', 'index.KOT1LX3a.css'), 'body{}')
      writeFileSync(join(astroDirOnly, 'dist', '_astro', 'chunk.Ab12.js'), 'export {}')
      writeFileSync(join(astroDirOnly, 'dist', '_astro', 'chunk.Ab12.js.map'), '{}')
      expect(extractExpectedLocalHashedAssets(astroDirOnly)).toEqual([
        '/_astro/chunk.Ab12.js',
        '/_astro/index.KOT1LX3a.css',
      ])
    })

    it('retries when edge serves stale /_astro/index.OLD123.css on attempt 1 and passes once attempt 2 serves /_astro/index.NEW456.css matching local dist/index.html', async () => {
      let homeAttempts = 0
      const requestedPaths: string[] = []

      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        requestedPaths.push(pathname)
        if (pathname === '/api/health') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (pathname === '/') {
          homeAttempts += 1
          const cssHref = homeAttempts === 1 ? '/_astro/index.OLD123.css' : '/_astro/index.NEW456.css'
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end(`<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="${cssHref}" />
</head>
<body><h1>Release ${homeAttempts}</h1></body>
</html>`)
          return
        }
        if (pathname === '/_astro/index.OLD123.css' || pathname === '/_astro/index.NEW456.css') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/css')
          res.end('body { margin: 0; }')
          return
        }
        res.statusCode = 404
        res.end('Not Found')
      })

      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      const appDir = makeTempDir('aisaas-v0213-stale-retry-')
      writeFileSync(join(appDir, 'aisaas.config.ts'), `export default { projectId: 'stale-retry-app' }\n`)
      mkdirSync(join(appDir, 'dist'), { recursive: true })
      writeFileSync(
        join(appDir, 'dist', 'index.html'),
        `<!doctype html><html><head><link rel="stylesheet" href="/_astro/index.NEW456.css" /></head><body><h1>New</h1></body></html>`,
      )

      const prevMax = process.env.AISAAS_VERIFY_MAX_ATTEMPTS
      try {
        process.env.AISAAS_VERIFY_MAX_ATTEMPTS = '3'
        const verifyRes = await runCli([
          'project', 'deploy',
          'verify',
          '--env',
          'sandbox',
          '--site-url',
          baseUrl,
          '--allow-untracked-release',
          '--dir',
          appDir,
          '--json',
        ])
        expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(verifyRes.stdout) as {
          notices: string[]
          data: {
            verified: boolean
            health_ok: boolean
            homepage_ok: boolean
            homepage_status: number
            assets_ready: boolean
            bundle_match: boolean | null
            expected_local_assets: string[]
            served_homepage_assets: string[]
            homepage_check: { ok: boolean; status: number; attempts: number }
            asset_checks: Array<{ kind: string; path: string; ok: boolean; status: number }>
          }
        }
        expect(env.data.verified).toBe(true)
        expect(env.data.health_ok).toBe(true)
        expect(env.data.homepage_ok).toBe(true)
        expect(env.data.homepage_status).toBe(200)
        expect(env.data.bundle_match).toBe(true)
        expect(env.data.assets_ready).toBe(true)
        expect(env.data.expected_local_assets).toEqual(['/_astro/index.NEW456.css'])
        expect(env.data.served_homepage_assets).toEqual(['/_astro/index.NEW456.css'])
        expect(env.data.homepage_check.attempts).toBe(2)
        expect(homeAttempts).toBe(2)
        expect(env.data.asset_checks).toEqual([
          {
            kind: 'stylesheet',
            path: '/_astro/index.NEW456.css',
            url: `${baseUrl}/_astro/index.NEW456.css`,
            ok: true,
            status: 200,
            attempts: 1,
          },
        ])
        expect(requestedPaths).toContain('/_astro/index.NEW456.css')
        expect(requestedPaths).not.toContain('/_astro/index.OLD123.css')
        expect(env.notices.some((n) => n.includes('attempt 2/3') && n.includes('stale-release'))).toBe(true)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
        if (prevMax === undefined) delete process.env.AISAAS_VERIFY_MAX_ATTEMPTS
        else process.env.AISAAS_VERIFY_MAX_ATTEMPTS = prevMax
      }
    })

    it('fails with STALE_DEPLOYMENT_SERVED, bundle_match=false, assets_ready=false, verified=false when edge persistently serves stale /_astro/index.OLD123.css instead of local /_astro/index.NEW456.css', async () => {
      let homeAttempts = 0

      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        if (pathname === '/api/health') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (pathname === '/') {
          homeAttempts += 1
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end(`<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="/_astro/index.OLD123.css" />
</head>
<body><h1>Stale Release</h1></body>
</html>`)
          return
        }
        if (pathname === '/_astro/index.OLD123.css') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/css')
          res.end('body { margin: 0; }')
          return
        }
        res.statusCode = 404
        res.end('Not Found')
      })

      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      const appDir = makeTempDir('aisaas-v0213-stale-fail-')
      writeFileSync(join(appDir, 'aisaas.config.ts'), `export default { projectId: 'stale-fail-app' }\n`)
      mkdirSync(join(appDir, 'dist'), { recursive: true })
      writeFileSync(
        join(appDir, 'dist', 'index.html'),
        `<!doctype html><html><head><link rel="stylesheet" href="/_astro/index.NEW456.css" /></head><body><h1>New</h1></body></html>`,
      )

      const prevMax = process.env.AISAAS_VERIFY_MAX_ATTEMPTS
      try {
        process.env.AISAAS_VERIFY_MAX_ATTEMPTS = '2'
        const verifyRes = await runCli([
          'project', 'deploy',
          'verify',
          '--env',
          'sandbox',
          '--site-url',
          baseUrl,
          '--dir',
          appDir,
          '--json',
        ])
        expect(verifyRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const env = JSON.parse(verifyRes.stdout) as {
          ok: boolean
          error: { code: string; reason: string }
          data: {
            verified: boolean
            health_ok: boolean
            homepage_ok: boolean
            homepage_status: number
            assets_ready: boolean
            bundle_match: boolean | null
            expected_local_assets: string[]
            served_homepage_assets: string[]
            homepage_check: { ok: boolean; status: number; attempts: number }
            asset_checks: unknown[]
          }
        }
        expect(env.ok).toBe(false)
        expect(env.error.code).toBe('STALE_DEPLOYMENT_SERVED')
        expect(env.error.reason).toContain('/_astro/index.NEW456.css')
        expect(env.error.reason).toContain('/_astro/index.OLD123.css')
        expect(env.data.health_ok).toBe(true)
        expect(env.data.homepage_ok).toBe(true)
        expect(env.data.homepage_status).toBe(200)
        expect(env.data.bundle_match).toBe(false)
        expect(env.data.assets_ready).toBe(false)
        expect(env.data.verified).toBe(false)
        expect(env.data.expected_local_assets).toEqual(['/_astro/index.NEW456.css'])
        expect(env.data.served_homepage_assets).toEqual(['/_astro/index.OLD123.css'])
        expect(env.data.homepage_check.attempts).toBe(2)
        expect(homeAttempts).toBe(2)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
        if (prevMax === undefined) delete process.env.AISAAS_VERIFY_MAX_ATTEMPTS
        else process.env.AISAAS_VERIFY_MAX_ATTEMPTS = prevMax
      }
    })
  })

  describe('TK-e9c7f6a91303: qa smoke wraps per-page fetch & favicon fetch network errors without wiping data', () => {
    it('qa smoke --all-pages preserves already-checked pages and reports structured network error fields on failing page', async () => {
      const projectDir = makeTempDir('aisaas-v0210-smoke-net-')
      mkdirSync(join(projectDir, 'web', 'src', 'pages'), { recursive: true })
      writeFileSync(join(projectDir, 'aisaas.config.ts'), `export default { projectId: 'smoke-net-demo' }\n`)
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'index.astro'), '<h1>Home</h1>')
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'checklist.astro'), '<h1>Checklist</h1>')
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'pricing.astro'), '<h1>Pricing</h1>')

      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/checklist') {
          // Simulate abrupt socket reset / network failure on a single route
          req.socket.destroy()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.end(
          makeValidHtml({
            title: `Page ${url.pathname}`,
            canonical: `https://example.com${url.pathname}`,
            includeIcon: true,
          }),
        )
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      try {
        const smokeRes = await runCli([
          'project', 'qa',
          'smoke',
          '--dir',
          projectDir,
          '--url',
          baseUrl,
          '--all-pages',
          '--json',
        ])
        expect(smokeRes.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
        const env = JSON.parse(smokeRes.stdout) as {
          ok: boolean
          error: { code: string; category: string; retryable: boolean; reason: string }
          data: {
            passed: boolean
            total_pages: number
            failed_pages: number
            network_failures: number
            pages: Array<{
              path: string
              url: string
              status: number
              status_code: number
              ok: boolean
              passed: boolean
              stage?: string
              error_category?: string
              retryable?: boolean
              cause?: string
              checks: Array<{ id: string; passed: boolean }>
            }>
          }
        }
        expect(env.ok).toBe(false)
        expect(env.error.code).toBe('SMOKE_NETWORK_FAILED')
        expect(env.error.category).toBe('network')
        expect(env.error.retryable).toBe(true)
        expect(env.error.reason).toContain('/checklist')

        // Data MUST be preserved (never null!) with all completed pages' assertions intact
        expect(env.data).not.toBeNull()
        expect(env.data.passed).toBe(false)
        expect(env.data.total_pages).toBe(3)
        expect(env.data.failed_pages).toBe(1)
        expect(env.data.network_failures).toBe(1)
        expect(env.data.pages).toHaveLength(3)

        const homePage = env.data.pages.find((p) => p.path === '/')
        const pricingPage = env.data.pages.find((p) => p.path === '/pricing')
        const checklistPage = env.data.pages.find((p) => p.path === '/checklist')

        expect(homePage?.ok).toBe(true)
        expect(homePage?.passed).toBe(true)
        expect(homePage?.status).toBe(200)
        expect(homePage?.checks.length).toBeGreaterThanOrEqual(7)

        expect(pricingPage?.ok).toBe(true)
        expect(pricingPage?.passed).toBe(true)
        expect(pricingPage?.status).toBe(200)
        expect(pricingPage?.checks.length).toBeGreaterThanOrEqual(7)

        expect(checklistPage).toMatchObject({
          path: '/checklist',
          url: `${baseUrl}/checklist?utm_source=qa`,
          status: 0,
          status_code: 0,
          ok: false,
          passed: false,
          stage: 'fetch',
          error_category: 'network',
          retryable: true,
        })
        expect(typeof checklistPage?.cause).toBe('string')
        expect(checklistPage!.cause!.length).toBeGreaterThan(0)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })

    it('handles single-page fetch network errors (ECONNREFUSED / AbortError) and favicon fetch network errors cleanly without UNEXPECTED_ERROR', async () => {
      const realFetch = globalThis.fetch

      // 1. Single-page ECONNREFUSED via fetch mock
      const connErr = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4444'), {
        code: 'ECONNREFUSED',
      })
      const fetchFailedErr = new TypeError('fetch failed')
      ;(fetchFailedErr as { cause?: unknown }).cause = connErr

      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(fetchFailedErr)

      const singleRes = await runCli(['project', 'qa', 'smoke', '--url', 'https://down.example.test', '--json'])
      expect(singleRes.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
      const singleEnv = JSON.parse(singleRes.stdout) as {
        ok: boolean
        error: { code: string; category: string; retryable: boolean; reason: string }
        data: {
          passed: boolean
          network_failures: number
          status: number
          ok: boolean
          stage: string
          error_category: string
          retryable: boolean
          cause: string
          pages: Array<{
            path: string
            url: string
            status: number
            ok: boolean
            stage: string
            error_category: string
            retryable: boolean
            cause: string
          }>
        }
      }
      expect(singleEnv.ok).toBe(false)
      expect(singleEnv.error.code).toBe('SMOKE_NETWORK_FAILED')
      expect(singleEnv.error.retryable).toBe(true)
      expect(singleEnv.data).not.toBeNull()
      expect(singleEnv.data.network_failures).toBe(1)
      expect(singleEnv.data.stage).toBe('fetch')
      expect(singleEnv.data.error_category).toBe('network')
      expect(singleEnv.data.retryable).toBe(true)
      expect(singleEnv.data.cause).toContain('ECONNREFUSED')
      expect(singleEnv.data.pages[0]).toMatchObject({
        path: '/',
        url: 'https://down.example.test/?utm_source=qa',
        status: 0,
        ok: false,
        stage: 'fetch',
        error_category: 'network',
        retryable: true,
      })

      // 2. Favicon fetch network error preserves HTML assertions and reports SMOKE_NETWORK_FAILED (retryable: true)
      vi.restoreAllMocks()
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (u.endsWith('/favicon.ico')) {
          const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), {
            name: 'TimeoutError',
          })
          throw timeoutErr
        }
        return new Response(
          makeValidHtml({
            title: 'Favicon Net Error Page',
            canonical: 'https://favnet.example.test/',
            includeIcon: false,
          }),
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      })

      const favRes = await runCli(['project', 'qa', 'smoke', '--url', 'https://favnet.example.test', '--json'])
      expect(favRes.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
      const favEnv = JSON.parse(favRes.stdout) as {
        error: { code: string; retryable: boolean }
        data: {
          network_failures: number
          stage: string
          error_category: string
          cause: string
          checks: Array<{ id: string; passed: boolean; details?: Record<string, unknown> }>
        }
      }
      expect(favEnv.error.code).toBe('SMOKE_NETWORK_FAILED')
      expect(favEnv.error.retryable).toBe(true)
      expect(favEnv.data.network_failures).toBe(1)
      expect(favEnv.data.stage).toBe('favicon_fetch')
      expect(favEnv.data.error_category).toBe('network')
      expect(favEnv.data.cause).toContain('TimeoutError')
      expect(favEnv.data.checks.find((c) => c.id === 'smoke.http_ok')?.passed).toBe(true)
      expect(favEnv.data.checks.find((c) => c.id === 'smoke.favicon')?.passed).toBe(false)

      // 3. Normal non-network assertion failure keeps QA_SMOKE_FAILED & retryable: false & network_failures: 0
      vi.restoreAllMocks()
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        return new Response('<html><head><title>Short</title></head><body>Hi</body></html>', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        })
      })
      const httpFailRes = await runCli(['project', 'qa', 'smoke', '--url', 'https://missing.example.test', '--json'])
      expect(httpFailRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const httpFailEnv = JSON.parse(httpFailRes.stdout) as {
        error: { code: string; retryable: boolean }
        data: { network_failures: number }
      }
      expect(httpFailEnv.error.code).toBe('QA_SMOKE_FAILED')
      expect(httpFailEnv.error.retryable).toBe(false)
      expect(httpFailEnv.data.network_failures).toBe(0)

      // Verify helper sanitizes credentials/tokens
      const secretErr = new Error('request to https://user:supersecret@host.test failed with Bearer tok_12345')
      const sanitized = formatSmokeNetworkCause(secretErr)
      expect(sanitized).not.toContain('supersecret')
      expect(sanitized).not.toContain('tok_12345')
      expect(sanitized).toContain('***@host.test')
      expect(sanitized).toContain('Bearer ***')
      void realFetch
    })
  })
})
