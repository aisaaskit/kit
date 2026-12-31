import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { resolveTemplatesDir } from '../core/constants.js'
import { runCli, runPlaywrightWalkthrough } from '../index.js'
import {
  isExplicitThinPlayRoute,
  mergeVisualWarnings,
  resolveAppPagesForBrowserAudit,
  resolvePlaywrightLaunchOptions,
  resolvePublicAppGraphPages,
  resolveSmokeTargetUrl,
  robotsPolicy,
} from '../services/project/qa/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const FILLER_WORDS = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')

function makeValidHtml(opts: {
  title: string
  canonical: string
  includeIcon?: boolean
} ): string {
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
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Template favicon hygiene & core version bump', () => {
  it('both tool-first and game-portal templates ship favicon.svg, head icon link, /favicon.ico 301 redirect, and @aisaaskit/core ^0.2.4', () => {
    const templatesDir = resolveTemplatesDir()

    for (const tpl of ['tool-first', 'game-portal'] as const) {
      const tplDir = resolve(templatesDir, tpl)

      const faviconPath = join(tplDir, 'public', 'favicon.svg')
      expect(existsSync(faviconPath), `${tpl} public/favicon.svg exists`).toBe(true)
      const svg = readFileSync(faviconPath, 'utf8')
      expect(svg).toContain('<svg')
      expect(svg).toContain('</svg>')

      const serverSrc = readFileSync(join(tplDir, 'server', 'index.ts'), 'utf8')
      expect(serverSrc).toContain("app.get('/favicon.ico'")
      expect(serverSrc).toContain("c.redirect('/favicon.svg', 301)")

      const pkg = JSON.parse(readFileSync(join(tplDir, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>
      }
      expect(pkg.dependencies['@aisaaskit/core']).toMatch(/^\^0\.8\.\d+$/)
    }

    const toolHtml = readFileSync(resolve(templatesDir, 'tool-first', 'index.html'), 'utf8')
    expect(toolHtml).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />')

    const gpHtml = readFileSync(resolve(templatesDir, 'game-portal', 'index.html'), 'utf8')
    expect(gpHtml).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />')
  })
})

describe('qa smoke: favicon check, --paths, --all-pages, and --serve', () => {
  it('checks smoke.favicon via HTML <link rel="icon"> or /favicon.ico status < 400', async () => {
    let mode: 'html_link' | 'ico_ok' | 'missing' = 'html_link'

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/favicon.ico') {
        if (mode === 'ico_ok') {
          res.statusCode = 301
          res.setHeader('Location', '/favicon.svg')
          res.end()
        } else {
          res.statusCode = 404
          res.end('Not Found')
        }
        return
      }
      if (url.pathname === '/favicon.svg') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'image/svg+xml')
        res.end('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(
        makeValidHtml({
          title: 'Favicon Smoke Target',
          canonical: 'https://example.com/',
          includeIcon: mode === 'html_link',
        }),
      )
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      // 1. HTML has <link rel="icon"> -> passes even if /favicon.ico is 404
      mode = 'html_link'
      const linkRes = await runCli(['project', 'qa', 'smoke', '--url', baseUrl, '--json'])
      expect(linkRes.exitCode).toBe(EXIT_CODES.OK)
      const linkData = JSON.parse(linkRes.stdout).data as {
        passed: boolean
        checks: Array<{ id: string; passed: boolean }>
      }
      expect(linkData.passed).toBe(true)
      expect(linkData.checks.find((c) => c.id === 'smoke.favicon')?.passed).toBe(true)

      // 2. HTML lacks <link rel="icon">, but /favicon.ico redirects/serves < 400 -> passes
      mode = 'ico_ok'
      const icoRes = await runCli(['project', 'qa', 'smoke', '--url', baseUrl, '--json'])
      expect(icoRes.exitCode).toBe(EXIT_CODES.OK)
      const icoData = JSON.parse(icoRes.stdout).data as {
        passed: boolean
        checks: Array<{ id: string; passed: boolean }>
      }
      expect(icoData.passed).toBe(true)
      expect(icoData.checks.find((c) => c.id === 'smoke.favicon')?.passed).toBe(true)

      // 3. Neither <link rel="icon"> nor /favicon.ico -> fails smoke.favicon
      mode = 'missing'
      const missingRes = await runCli(['project', 'qa', 'smoke', '--url', baseUrl, '--json'])
      expect(missingRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const missingData = JSON.parse(missingRes.stdout).data as {
        passed: boolean
        checks: Array<{ id: string; passed: boolean; message: string }>
      }
      expect(missingData.passed).toBe(false)
      const favCheck = missingData.checks.find((c) => c.id === 'smoke.favicon')
      expect(favCheck?.passed).toBe(false)
      expect(favCheck?.message).toContain('/favicon.ico')
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('smoke-checks multiple routes with --paths and discovers public AppGraph routes with --all-pages (excluding auth/admin pages)', async () => {
    const projectDir = makeTempDir('aisaas-smoke-allpages-')
    mkdirSync(join(projectDir, 'web', 'src', 'pages'), { recursive: true })
    writeFileSync(join(projectDir, 'aisaas.config.ts'), `export default { projectId: 'multi-page-demo' }\n`)
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'index.astro'), '<h1>Home</h1>')
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'pricing.astro'), '<h1>Pricing</h1>')
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'checklist.astro'), '<h1>Checklist</h1>')
    // Auth/admin pages that MUST be excluded from public AppGraph discovery
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'account.astro'), '<h1>Account</h1>')
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'admin.astro'), '<h1>Admin</h1>')
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'billing.astro'), '<h1>Billing</h1>')
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'login.astro'), '<h1>Login</h1>')

    expect(resolvePublicAppGraphPages(projectDir)).toEqual(['/', '/checklist', '/pricing'])

    const hitPaths: string[] = []
    let failChecklist = false

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      hitPaths.push(url.pathname)
      if (url.pathname === '/checklist' && failChecklist) {
        res.statusCode = 404
        res.end('Not found')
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
      // 1. --all-pages checks /, /checklist, /pricing and does NOT hit /admin, /account, /billing, /login
      const allRes = await runCli([
        'project', 'qa',
        'smoke',
        '--dir',
        projectDir,
        '--url',
        baseUrl,
        '--all-pages',
        '--json',
      ])
      expect(allRes.exitCode).toBe(EXIT_CODES.OK)
      const allData = JSON.parse(allRes.stdout).data as {
        passed: boolean
        total_pages: number
        failed_pages: number
        pages: Array<{ path: string; passed: boolean }>
        checks: Array<{ id: string; passed: boolean }>
      }
      expect(allData.passed).toBe(true)
      expect(allData.total_pages).toBe(3)
      expect(allData.failed_pages).toBe(0)
      expect(allData.pages.map((p) => p.path)).toEqual(['/', '/checklist', '/pricing'])
      expect(hitPaths).not.toContain('/account')
      expect(hitPaths).not.toContain('/admin')
      expect(hitPaths).not.toContain('/billing')
      expect(hitPaths).not.toContain('/login')

      // 2. --paths reports failing page cleanly with GATE_FAILED
      failChecklist = true
      const pathsRes = await runCli([
        'project', 'qa',
        'smoke',
        '--url',
        baseUrl,
        '--paths',
        '/,/pricing,/checklist',
        '--json',
      ])
      expect(pathsRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const pathsData = JSON.parse(pathsRes.stdout).data as {
        passed: boolean
        total_pages: number
        failed_pages: number
        pages: Array<{ path: string; status_code: number; passed: boolean }>
      }
      expect(pathsData.passed).toBe(false)
      expect(pathsData.total_pages).toBe(3)
      expect(pathsData.failed_pages).toBe(1)
      expect(pathsData.pages.find((p) => p.path === '/checklist')?.status_code).toBe(404)
      expect(pathsData.pages.find((p) => p.path === '/pricing')?.passed).toBe(true)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('qa smoke --serve boots ephemeral local wrangler server, applies local D1 migrations with custom binding, strips CLOUDFLARE_API_TOKEN, and cleans up process', async () => {
    const projectDir = makeTempDir('aisaas-smoke-serve-')
    mkdirSync(join(projectDir, 'database', 'migrations'), { recursive: true })
    writeFileSync(join(projectDir, 'database', 'migrations', '0001_init.sql'), 'CREATE TABLE t (id INT);')
    writeFileSync(
      join(projectDir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'serve-demo',
        d1_databases: [{ binding: 'APP_DB', database_name: 'serve-local' }],
      }),
      'utf8',
    )

    const logFile = join(projectDir, 'wrangler-calls.jsonl')
    const fakeWrangler = join(projectDir, 'fake-wrangler.mjs')
    writeFileSync(
      fakeWrangler,
      `#!${process.execPath}
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  args,
  hasCfToken: Boolean(process.env.CLOUDFLARE_API_TOKEN),
  ci: process.env.CI,
  hideBanner: process.env.WRANGLER_HIDE_BANNER,
}) + '\\n')

if (args[0] === 'd1') {
  process.exit(0)
}

if (args[0] === 'dev') {
  const portIdx = args.indexOf('--port')
  const port = Number(args[portIdx + 1])
  const words = Array.from({ length: 70 }, (_, i) => 'word' + i).join(' ')
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (u.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><link rel="icon" href="/favicon.svg" /><title>Served Local Page</title><link rel="canonical" href="http://127.0.0.1/" /></head><body><h1>Served Local</h1><p>' + words + '</p></body></html>')
  })
  srv.listen(port, '127.0.0.1')
  process.on('SIGTERM', () => srv.close(() => process.exit(0)))
}
`,
      'utf8',
    )
    chmodSync(fakeWrangler, 0o755)

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    const prevCf = process.env.CLOUDFLARE_API_TOKEN
    try {
      process.env.AISAAS_WRANGLER_BIN = fakeWrangler
      process.env.CLOUDFLARE_API_TOKEN = 'must-be-deleted'

      const res = await runCli(['project', 'qa', 'smoke', '--dir', projectDir, '--serve', '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as {
        passed: boolean
        resolved_from: string
        url: string
      }
      expect(data.passed).toBe(true)
      expect(data.resolved_from).toBe('serve')
      expect(data.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?utm_source=qa$/)

      const calls = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { args: string[]; hasCfToken: boolean; ci: string; hideBanner: string })
      expect(calls).toHaveLength(2)
      expect(calls[0]!.args.slice(0, 5)).toEqual(['d1', 'migrations', 'apply', 'APP_DB', '--local'])
      expect(calls[0]!.hasCfToken).toBe(false)
      expect(calls[0]!.ci).toBe('1')
      expect(calls[0]!.hideBanner).toBe('true')
      expect(calls[1]!.args.slice(0, 2)).toEqual(['dev', '--local'])
      expect(calls[1]!.hasCfToken).toBe(false)
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
      if (prevCf === undefined) delete process.env.CLOUDFLARE_API_TOKEN
      else process.env.CLOUDFLARE_API_TOKEN = prevCf
    }
  })
})

describe('qa walkthrough: browser favicon verification, --all-pages, and schema hygiene', () => {
  function createRichMockPlaywright(opts: {
    pages: Record<
      string,
      {
        status?: number
        html?: string
        cls?: number
        desktopOverflow?: boolean
        mobileOverflow?: boolean
        consoleErrors?: string[]
        pageErrors?: string[]
      }
    >
    faviconStatus?: number
  }) {
    const listeners = new Map<string, Array<(...args: any[]) => void>>()
    const visitedUrls: string[] = []
    const requestedUrls: string[] = []
    let currentPath = '/'
    let evalStep = 0

    const page = {
      on(event: string, fn: (...args: any[]) => void) {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
      },
      async addInitScript() {},
      async setViewportSize() {},
      async goto(url: string) {
        visitedUrls.push(url)
        const parsed = new URL(url)
        currentPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : '/'
        evalStep = 0
        const cfg = opts.pages[currentPath] ?? {}
        for (const msg of cfg.consoleErrors ?? []) {
          for (const fn of listeners.get('console') ?? []) {
            fn({ type: () => 'error', text: () => msg })
          }
        }
        for (const err of cfg.pageErrors ?? []) {
          for (const fn of listeners.get('pageerror') ?? []) {
            fn(new Error(err))
          }
        }
        return { status: () => cfg.status ?? 200 }
      },
      async waitForLoadState() {},
      async evaluate() {
        const cfg = opts.pages[currentPath] ?? {}
        evalStep++
        if (evalStep === 1) return cfg.cls ?? 0
        if (evalStep === 2) return cfg.desktopOverflow ?? false
        return cfg.mobileOverflow ?? false
      },
      async screenshot(sOpts: { path: string }) {
        writeFileSync(sOpts.path, Buffer.from('fake-png'))
      },
      async content() {
        return opts.pages[currentPath]?.html ?? '<html><head><title>Test</title></head><body></body></html>'
      },
      request: {
        async get(url: string) {
          requestedUrls.push(url)
          return { status: () => opts.faviconStatus ?? 404 }
        },
      },
    }

    return {
      module: {
        chromium: {
          async launch() {
            return {
              async newContext() {
                return { async newPage() { return page }, async close() {} }
              },
              async close() {},
            }
          },
        },
      },
      visitedUrls,
      requestedUrls,
    }
  }

  it('fails browser walkthrough when root lacks <link rel="icon"> and /favicon.ico returns 404, and passes when icon exists', async () => {
    const screenshotDir = makeTempDir('aisaas-pw-fav-')

    const missingFav = createRichMockPlaywright({
      pages: { '/': { html: '<html><head><title>No Icon</title></head><body></body></html>' } },
      faviconStatus: 404,
    })
    const failRes = await runPlaywrightWalkthrough({
      url: 'https://example.com/',
      screenshotDir,
      playwrightLoader: async () => missingFav.module,
    })
    expect(failRes.available).toBe(true)
    if (!failRes.available) return
    expect(failRes.verdict).toBe('failed')
    expect(failRes.failed_requests).toEqual([
      { url: 'https://example.com/favicon.ico', status: 404, method: 'GET' },
    ])
    expect(failRes.failures.some((f) => /favicon/i.test(f))).toBe(true)

    const withLinkIcon = createRichMockPlaywright({
      pages: {
        '/': {
          html: '<html><head><link rel="icon" type="image/svg+xml" href="/favicon.svg" /></head><body></body></html>',
        },
      },
      faviconStatus: 404,
    })
    const passLinkRes = await runPlaywrightWalkthrough({
      url: 'https://example.com/',
      screenshotDir,
      playwrightLoader: async () => withLinkIcon.module,
    })
    expect(passLinkRes.available).toBe(true)
    if (!passLinkRes.available) return
    expect(passLinkRes.verdict).toBe('passed')
    expect(passLinkRes.failed_requests).toEqual([])
    expect(withLinkIcon.requestedUrls).toEqual([])

    const withFaviconIco = createRichMockPlaywright({
      pages: { '/': { html: '<html><head><title>Fallback ICO</title></head><body></body></html>' } },
      faviconStatus: 200,
    })
    const passIcoRes = await runPlaywrightWalkthrough({
      url: 'https://example.com/',
      screenshotDir,
      playwrightLoader: async () => withFaviconIco.module,
    })
    expect(passIcoRes.available).toBe(true)
    if (!passIcoRes.available) return
    expect(passIcoRes.verdict).toBe('passed')
    expect(withFaviconIco.requestedUrls).toEqual(['https://example.com/favicon.ico'])
  })

  it('audits every extraPath in runPlaywrightWalkthrough and aggregates per-page failures into browser_evidence.pages', async () => {
    const screenshotDir = makeTempDir('aisaas-pw-allpages-')
    const mock = createRichMockPlaywright({
      pages: {
        '/': {
          status: 200,
          html: '<html><head><link rel="icon" href="/favicon.svg" /></head></html>',
          cls: 0.01,
        },
        '/pricing': {
          status: 200,
          cls: 0.02,
        },
        '/checklist': {
          status: 200,
          cls: 0.01,
          consoleErrors: ['Boom on checklist'],
          mobileOverflow: true,
        },
      },
    })

    const result = await runPlaywrightWalkthrough({
      url: 'https://example.com/',
      screenshotDir,
      extraPaths: ['/', '/pricing', '/checklist'],
      playwrightLoader: async () => mock.module,
    })

    expect(result.available).toBe(true)
    if (!result.available) return
    expect(mock.visitedUrls).toEqual([
      'https://example.com/?utm_source=qa',
      'https://example.com/pricing?utm_source=qa',
      'https://example.com/checklist?utm_source=qa',
    ])
    expect(result.verdict).toBe('failed')
    expect(result.pages).toHaveLength(3)
    expect(result.pages?.[0]).toMatchObject({ path: '/', status: 200, verdict: 'passed' })
    expect(result.pages?.[1]).toMatchObject({ path: '/pricing', status: 200, verdict: 'passed' })
    expect(result.pages?.[2]).toMatchObject({
      path: '/checklist',
      status: 200,
      verdict: 'failed',
      console_errors: ['Boom on checklist'],
      horizontal_overflow_mobile: true,
    })
    expect(result.failures.some((f) => f.includes('[/checklist]'))).toBe(true)
    for (const p of result.pages ?? []) {
      expect(existsSync(p.screenshot_path)).toBe(true)
    }
  })

  it('CLI qa walkthrough --all-pages --browser audits discovered public AppGraph routes and QA specs have no stale workspace copy', async () => {
    const projectDir = makeTempDir('aisaas-wt-allpages-')
    const templateDir = resolve(resolveTemplatesDir(), 'tool-first')
    // Scaffold a fresh tool-first app so SEO static guard passes, then add /pricing public page
    const initRes = await runCli(
      ['project', 'init', 'Walkthrough AllPages', '--template', 'tool-first', '--dir', projectDir, '--json'],
      { cwd: projectDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'pricing.astro'), '<h1>Pricing</h1>\n')

    const mockPwPath = join(projectDir, 'mock-pw.cjs')
    writeFileSync(
      mockPwPath,
      `const fs = require('node:fs');
module.exports = {
  chromium: {
    async launch() {
      let evalIdx = 0;
      const page = {
        on() {},
        async addInitScript() {},
        async setViewportSize() {},
        async goto() { evalIdx = 0; return { status: () => 200 }; },
        async waitForLoadState() {},
        async evaluate() { evalIdx++; return evalIdx === 1 ? 0.01 : false; },
        async screenshot(opts) { fs.writeFileSync(opts.path, Buffer.from('png')); },
        async content() { return '<html><head><link rel="icon" href="/favicon.svg" /></head></html>'; },
        request: { async get() { return { status: () => 200 }; } },
      };
      return {
        async newContext() { return { async newPage() { return page; }, async close() {} }; },
        async close() {},
      };
    },
  },
};`,
      'utf8',
    )

    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        makeValidHtml({
          title: 'Walkthrough AllPages',
          canonical: 'http://127.0.0.1/',
          includeIcon: true,
        }),
      )
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const prevPw = process.env.AISAAS_PLAYWRIGHT_PATH
    try {
      process.env.AISAAS_PLAYWRIGHT_PATH = mockPwPath
      const res = await runCli([
        'project', 'qa',
        'walkthrough',
        '--dir',
        projectDir,
        '--url',
        baseUrl,
        '--browser',
        '--all-pages',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as {
        browser_evidence: {
          available: boolean
          verdict: string
          pages: Array<{ path: string; role: string; verdict: string }>
        }
      }
      expect(data.browser_evidence.available).toBe(true)
      expect(data.browser_evidence.verdict).toBe('passed')
      expect(data.browser_evidence.pages.map((p) => p.path)).toEqual(
        expect.arrayContaining(['/', '/pricing', '/account', '/billing', '/login']),
      )
      expect(data.browser_evidence.pages.find((p) => p.path === '/')?.role).toBe('public')
      expect(data.browser_evidence.pages.find((p) => p.path === '/pricing')?.role).toBe('public')
      expect(data.browser_evidence.pages.find((p) => p.path === '/login')?.role).toBe('auth')
      expect(data.browser_evidence.pages.find((p) => p.path === '/billing')?.role).toBe('auth')
      expect(data.browser_evidence.pages.find((p) => p.path === '/account')?.role).toBe('auth')

      // Verify schema descriptions contain no stale "(resolved via workspace)"
      for (const sub of ['smoke', 'walkthrough', 'seo'] as const) {
        const schemaRes = await runCli(['schema', 'project qa', sub, '--json'])
        expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
        expect(schemaRes.stdout).not.toContain('(resolved via workspace)')
      }
      void templateDir
    } finally {
      if (prevPw === undefined) delete process.env.AISAAS_PLAYWRIGHT_PATH
      else process.env.AISAAS_PLAYWRIGHT_PATH = prevPw
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})

describe('v0.2.5 QA upgrades: auth guest audit, CSP/[hidden]/overflow, --screenshots-dir, chromium fallback, smart qa.smoke, and seo.og_image', () => {
  it('audits auth/billing pages in --all-pages --browser and catches CSP violations, [hidden] CSS override leaks, 401 failed requests, and desktop+mobile overflow', async () => {
    const projectDir = makeTempDir('aisaas-v025-auth-audit-')
    mkdirSync(join(projectDir, 'web', 'src', 'pages'), { recursive: true })
    writeFileSync(join(projectDir, 'aisaas.config.ts'), `export default { projectId: 'auth-audit-demo' }\n`)
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'index.astro'), '<h1>Home</h1>')
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'pricing.astro'), '<h1>Pricing</h1>')
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'login.astro'), '<h1>Login</h1>')
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'billing.astro'), '<h1>Billing</h1>')
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'admin.astro'), '<h1>Admin</h1>')

    const discovered = resolveAppPagesForBrowserAudit(projectDir)
    expect(discovered).toEqual([
      { path: '/', role: 'public' },
      { path: '/pricing', role: 'public' },
      { path: '/billing', role: 'auth' },
      { path: '/login', role: 'auth' },
    ])

    const screenshotDir = makeTempDir('aisaas-v025-auth-shots-')
    const listeners = new Map<string, Array<(...args: any[]) => void>>()
    const viewportCalls: Array<{ width: number; height: number }> = []
    let currentPath = '/'
    let evalStep = 0

    const pageConfig: Record<
      string,
      {
        desktopOverflow?: boolean
        mobileOverflow?: boolean
        domCsp?: string[]
        hiddenOverrides?: string[]
        consoleErrors?: string[]
        failedResponses?: Array<{ url: string; status: number; method: string }>
      }
    > = {
      '/': { desktopOverflow: false, mobileOverflow: false },
      '/pricing': { desktopOverflow: false, mobileOverflow: false },
      '/login': {
        consoleErrors: ["Refused to execute inline script because it violates the following Content Security Policy directive: \"script-src 'self'\"."],
        failedResponses: [{ url: 'https://example.com/api/auth/me', status: 401, method: 'GET' }],
        hiddenOverrides: ['div#otp-panel.flex[hidden]'],
        desktopOverflow: false,
        mobileOverflow: false,
      },
      '/billing': {
        domCsp: ['script-src: inline'],
        desktopOverflow: true,
        mobileOverflow: true,
      },
    }

    const mockMod = {
      chromium: {
        async launch() {
          const page = {
            on(event: string, fn: (...args: any[]) => void) {
              const arr = listeners.get(event) ?? []
              arr.push(fn)
              listeners.set(event, arr)
            },
            async addInitScript() {},
            async setViewportSize(size: { width: number; height: number }) {
              viewportCalls.push(size)
            },
            async goto(url: string) {
              const u = new URL(url)
              currentPath = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : '/'
              evalStep = 0
              const cfg = pageConfig[currentPath] ?? {}
              for (const msg of cfg.consoleErrors ?? []) {
                for (const fn of listeners.get('console') ?? []) {
                  fn({ type: () => 'error', text: () => msg })
                }
              }
              for (const r of cfg.failedResponses ?? []) {
                for (const fn of listeners.get('response') ?? []) {
                  fn({
                    status: () => r.status,
                    url: () => r.url,
                    request: () => ({ method: () => r.method }),
                  })
                }
              }
              return { status: () => 200 }
            },
            async waitForLoadState() {},
            async evaluate() {
              const cfg = pageConfig[currentPath] ?? {}
              evalStep++
              if (evalStep === 1) return 0.01
              if (evalStep === 2) {
                return {
                  overflow: cfg.desktopOverflow ?? false,
                  cspViolations: cfg.domCsp ?? [],
                  hiddenOverrides: cfg.hiddenOverrides ?? [],
                }
              }
              return {
                overflow: cfg.mobileOverflow ?? false,
                cspViolations: [],
              }
            },
            async screenshot(opts: { path: string }) {
              writeFileSync(opts.path, Buffer.from('png'))
            },
            async content() {
              return '<html><head><link rel="icon" href="/favicon.svg" /></head></html>'
            },
            request: { async get() { return { status: () => 200 } } },
          }
          return {
            async newContext() {
              return { async newPage() { return page }, async close() {} }
            },
            async close() {},
          }
        },
      },
    }

    const res = await runPlaywrightWalkthrough({
      url: 'https://example.com/',
      screenshotDir,
      extraPaths: discovered,
      playwrightLoader: async () => mockMod,
    })

    expect(res.available).toBe(true)
    if (!res.available) return
    expect(res.verdict).toBe('failed')
    expect(res.pages?.map((p) => ({ path: p.path, role: p.role, verdict: p.verdict }))).toEqual([
      { path: '/', role: 'public', verdict: 'passed' },
      { path: '/pricing', role: 'public', verdict: 'passed' },
      { path: '/billing', role: 'auth', verdict: 'failed' },
      { path: '/login', role: 'auth', verdict: 'failed' },
    ])

    const loginPage = res.pages?.find((p) => p.path === '/login')
    expect(loginPage?.csp_violations.length).toBe(1)
    expect(loginPage?.hidden_override_count).toBe(1)
    expect(loginPage?.hidden_override_selectors).toEqual(['div#otp-panel.flex[hidden]'])
    expect(loginPage?.failed_requests).toEqual([
      { url: 'https://example.com/api/auth/me', status: 401, method: 'GET' },
    ])

    const billingPage = res.pages?.find((p) => p.path === '/billing')
    expect(billingPage?.csp_violations).toEqual(['script-src: inline'])
    expect(billingPage?.desktop_overflow).toBe(true)
    expect(billingPage?.mobile_overflow).toBe(true)
    expect(billingPage?.horizontal_overflow_desktop).toBe(true)
    expect(billingPage?.horizontal_overflow_mobile).toBe(true)

    expect(res.csp_violations).toHaveLength(2)
    expect(res.hidden_override_count).toBe(1)
    expect(res.desktop_overflow).toBe(true)
    expect(res.mobile_overflow).toBe(true)
    expect(viewportCalls).toContainEqual({ width: 390, height: 844 })
  })

  it('supports --screenshots-dir in qa walkthrough --browser and writes desktop-<slug>.png and mobile-<slug>.png', async () => {
    const projectDir = makeTempDir('aisaas-v025-shotsdir-proj-')
    const shotsDir = join(makeTempDir('aisaas-v025-shotsdir-out-'), 'nested', 'shots')
    const initRes = await runCli(
      ['project', 'init', 'Shots Dir Demo', '--template', 'tool-first', '--dir', projectDir, '--json'],
      { cwd: projectDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const mockPwPath = join(projectDir, 'mock-pw-shots.cjs')
    writeFileSync(
      mockPwPath,
      `const fs = require('node:fs');
module.exports = {
  chromium: {
    executablePath() { return '/usr/bin/chromium'; },
    async launch() {
      let evalIdx = 0;
      const page = {
        on() {},
        async addInitScript() {},
        async setViewportSize() {},
        async goto() { evalIdx = 0; return { status: () => 200 }; },
        async waitForLoadState() {},
        async evaluate() { evalIdx++; return evalIdx === 1 ? 0.01 : false; },
        async screenshot(opts) { fs.writeFileSync(opts.path, Buffer.from('png-data')); },
        async content() { return '<html><head><link rel="icon" href="/favicon.svg" /></head></html>'; },
        request: { async get() { return { status: () => 200 }; } },
      };
      return {
        async newContext() { return { async newPage() { return page; }, async close() {} }; },
        async close() {},
      };
    },
  },
};`,
      'utf8',
    )

    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        makeValidHtml({
          title: 'Shots Dir Demo',
          canonical: 'http://127.0.0.1/',
          includeIcon: true,
        }),
      )
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const prevPw = process.env.AISAAS_PLAYWRIGHT_PATH
    const prevExec = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    const prevChrome = process.env.CHROME_BIN
    try {
      delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      delete process.env.CHROME_BIN
      process.env.AISAAS_PLAYWRIGHT_PATH = mockPwPath
      const res = await runCli([
        'project', 'qa',
        'walkthrough',
        '--dir',
        projectDir,
        '--url',
        baseUrl,
        '--browser',
        '--all-pages',
        '--screenshots-dir',
        shotsDir,
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as {
        evidence_refs: string[]
        browser_evidence: {
          available: boolean
          verdict: string
          chromium_path?: string
          screenshots: string[]
          pages: Array<{ path: string; screenshot_path: string; mobile_screenshot_path?: string }>
        }
      }
      expect(data.browser_evidence.verdict).toBe('passed')
      expect(data.browser_evidence.chromium_path).toBe('/usr/bin/chromium')
      for (const slug of ['root', 'account', 'billing', 'login']) {
        const desktopFile = join(shotsDir, `desktop-${slug}.png`)
        const mobileFile = join(shotsDir, `mobile-${slug}.png`)
        expect(existsSync(desktopFile), `${desktopFile} exists`).toBe(true)
        expect(existsSync(mobileFile), `${mobileFile} exists`).toBe(true)
        expect(data.browser_evidence.screenshots).toContain(desktopFile)
        expect(data.browser_evidence.screenshots).toContain(mobileFile)
        expect(data.evidence_refs).toContain(`screenshot:${desktopFile}`)
        expect(data.evidence_refs).toContain(`screenshot:${mobileFile}`)
      }
    } finally {
      if (prevPw === undefined) delete process.env.AISAAS_PLAYWRIGHT_PATH
      else process.env.AISAAS_PLAYWRIGHT_PATH = prevPw
      if (prevExec === undefined) delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      else process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = prevExec
      if (prevChrome === undefined) delete process.env.CHROME_BIN
      else process.env.CHROME_BIN = prevChrome
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('resolvePlaywrightLaunchOptions detects system Chromium candidates and runPlaywrightWalkthrough retries on Executable doesn\'t exist', async () => {
    const prevExec = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    const prevChrome = process.env.CHROME_BIN
    delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    delete process.env.CHROME_BIN
    try {
      const linuxPick = resolvePlaywrightLaunchOptions({
        fallback: true,
        existsFn: (p) => p === '/usr/bin/google-chrome',
      })
      expect(linuxPick.chromiumPath).toBe('/usr/bin/google-chrome')
      expect(linuxPick.launchOptions.executablePath).toBe('/usr/bin/google-chrome')

      // Retry flow when initial launch throws Executable doesn't exist
      const fakeBinDir = makeTempDir('aisaas-fake-chrome-')
      const fakeChromeBin = join(fakeBinDir, 'chromium')
      writeFileSync(fakeChromeBin, '#!/bin/sh\n', 'utf8')

      const launchCalls: Array<Record<string, unknown> | undefined> = []
      const retryMod = {
        chromium: {
          async launch(opts?: Record<string, unknown>) {
            launchCalls.push(opts)
            if (!opts?.executablePath) {
              throw new Error("browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright/chrome-headless-shell")
            }
            const page = {
              on() {},
              async addInitScript() {},
              async goto() { return { status: () => 200 } },
              async waitForLoadState() {},
              async evaluate() { return 0 },
              async screenshot(sOpts: { path: string }) { writeFileSync(sOpts.path, Buffer.from('png')) },
              async content() { return '<html><head><link rel="icon" href="/favicon.svg" /></head></html>' },
              request: { async get() { return { status: () => 200 } } },
            }
            return {
              async newContext() { return { async newPage() { return page }, async close() {} } },
              async close() {},
            }
          },
        },
      }

      // First run without env var: only if system has a chromium/chrome binary will fallback trigger automatically;
      // verify deterministic env-based fallback when executablePath is absent on first call and present via env or system.
      const shotDir = makeTempDir('aisaas-pw-retry-shots-')
      const detected = resolvePlaywrightLaunchOptions({ fallback: true }).chromiumPath
      if (detected) {
        const retryRes = await runPlaywrightWalkthrough({
          url: 'https://example.com/',
          screenshotDir: shotDir,
          playwrightLoader: async () => retryMod,
        })
        expect(retryRes.available).toBe(true)
        if (retryRes.available) {
          expect(retryRes.verdict).toBe('passed')
          expect(retryRes.chromium_path).toBe(detected)
          expect(launchCalls).toHaveLength(2)
          expect(launchCalls[0]?.executablePath).toBeUndefined()
          expect(launchCalls[1]?.executablePath).toBe(detected)
        }
      }
    } finally {
      if (prevExec === undefined) delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      else process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = prevExec
      if (prevChrome === undefined) delete process.env.CHROME_BIN
      else process.env.CHROME_BIN = prevChrome
    }
  })

  it('qa smoke --project <id> --env sandbox --all-pages auto-resolves URL from .aisaas/state/releases.json, falls back to wrangler.jsonc, and preserves project_id in telemetry', async () => {
    const fakeHome = makeTempDir('aisaas-v025-smoke-home-')
    const outsideDir = makeTempDir('aisaas-v025-smoke-outside-')
    const projectDir = makeTempDir('aisaas-v025-smoke-app-')

    mkdirSync(join(projectDir, 'web', 'src', 'pages'), { recursive: true })
    mkdirSync(join(projectDir, '.aisaas', 'state'), { recursive: true })
    writeFileSync(join(projectDir, 'aisaas.config.ts'), `export default { projectId: 'smart-smoke-app' }\n`)
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'index.astro'), '<h1>Home</h1>')
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'pricing.astro'), '<h1>Pricing</h1>')
    writeFileSync(join(projectDir, 'web', 'src', 'pages', 'login.astro'), '<h1>Login</h1>')

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/robots.txt') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/plain')
        res.end('User-agent: *\nDisallow: /\n')
        return
      }
      res.statusCode = 200
      res.setHeader('X-Robots-Tag', 'noindex, nofollow')
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(
        makeValidHtml({
          title: `Sandbox ${url.pathname}`,
          canonical: `https://sandbox.example.com${url.pathname}`,
          includeIcon: true,
        }),
      )
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    writeFileSync(
      join(projectDir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify(
        {
          releases: [
            {
              release_id: 'rel-sb-1',
              env: 'sandbox',
              worker_url: 'http://127.0.0.1:1/old',
              created_at: '2026-12-20T01:00:00.000Z',
            },
            {
              release_id: 'rel-sb-2',
              env: 'sandbox',
              preview_url: baseUrl,
              created_at: '2026-12-21T01:00:00.000Z',
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    )

    mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.config', 'aisaas', 'apps.json'),
      JSON.stringify(
        {
          schema_version: 1,
          apps: {
            'smart-smoke-app': {
              app_id: 'smart-smoke-app',
              local_dir: projectDir,
              domain: 'smart-smoke.example.com',
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    const prevHome = process.env.AISAAS_HOME_DIR
    const prevNoTelemetry = process.env.AISAAS_NO_TELEMETRY
    try {
      process.env.AISAAS_HOME_DIR = fakeHome
      delete process.env.AISAAS_NO_TELEMETRY

      // 1. Run from OUTSIDE the project directory with --project + --env sandbox + --all-pages (no --url!)
      const smokeRes = await runCli(
        ['project', 'qa', 'smoke', '--project', 'smart-smoke-app', '--env', 'sandbox', '--all-pages', '--json'],
        { cwd: outsideDir },
      )
      expect(smokeRes.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(smokeRes.stdout).data as {
        passed: boolean
        project_id: string
        resolved_from: string
        total_pages: number
        pages: Array<{ path: string; passed: boolean }>
      }
      expect(data.passed).toBe(true)
      expect(data.project_id).toBe('smart-smoke-app')
      expect(data.resolved_from).toBe('releases')
      expect(data.total_pages).toBe(2)
      expect(data.pages.map((p) => p.path)).toEqual(['/', '/pricing'])

      // Verify telemetry preserved project_id instead of "_platform"
      const loopLogPath = join(projectDir, '.aisaas', 'state', 'loop-logs.jsonl')
      expect(existsSync(loopLogPath)).toBe(true)
      const entries = readFileSync(loopLogPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { project_id: string; command: string; env: string })
      expect(entries.some((e) => e.command === 'project.qa.smoke' && e.project_id === 'smart-smoke-app' && e.env === 'sandbox')).toBe(
        true,
      )
      expect(entries.some((e) => e.project_id === '_platform')).toBe(false)

      // 2. When BOTH --url and --project are passed from outsideDir, --all-pages still resolves from the app's AppGraph
      const bothRes = await runCli(
        ['project', 'qa', 'smoke', '--project', 'smart-smoke-app', '--url', baseUrl, '--env', 'sandbox', '--all-pages', '--json'],
        { cwd: outsideDir },
      )
      expect(bothRes.exitCode).toBe(EXIT_CODES.OK)
      const bothData = JSON.parse(bothRes.stdout).data as {
        project_id: string
        pages: Array<{ path: string }>
      }
      expect(bothData.project_id).toBe('smart-smoke-app')
      expect(bothData.pages.map((p) => p.path)).toEqual(['/', '/pricing'])

      // 3. Fallback to wrangler.jsonc sandbox route when releases.json is absent
      const wranglerDir = makeTempDir('aisaas-v025-smoke-wrangler-')
      writeFileSync(
        join(wranglerDir, 'wrangler.jsonc'),
        `{
  // sandbox worker config
  "name": "demo-worker",
  "env": {
    "sandbox": {
      "name": "demo-worker-sandbox",
      "routes": [{ "pattern": "sandbox.demo-worker.example.com/*" }]
    }
  }
}
`,
        'utf8',
      )
      expect(resolveSmokeTargetUrl(wranglerDir, 'sandbox')).toEqual({
        url: 'https://sandbox.demo-worker.example.com',
        source: 'wrangler',
      })
    } finally {
      if (prevHome === undefined) delete process.env.AISAAS_HOME_DIR
      else process.env.AISAAS_HOME_DIR = prevHome
      if (prevNoTelemetry === undefined) delete process.env.AISAAS_NO_TELEMETRY
      else process.env.AISAAS_NO_TELEMETRY = prevNoTelemetry
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('qa seo checks seo.og_image for custom image, preview-placeholder note, and missing warning', async () => {
    const projectDir = makeTempDir('aisaas-v025-seo-og-')
    const initRes = await runCli(
      ['project', 'init', 'OG Image Check', '--template', 'tool-first', '--dir', projectDir, '--json'],
      { cwd: projectDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const indexHtmlPath = join(projectDir, 'index.html')
    const origHtml = readFileSync(indexHtmlPath, 'utf8')

    // 1. Missing og:image -> clear warning check & notice (non-breaking for existing templates)
    writeFileSync(indexHtmlPath, origHtml.replace(/<meta[^>]*og:image[^>]*>/gi, ''), 'utf8')
    const missingRes = await runCli(['project', 'qa', 'seo', '--dir', projectDir, '--json'])
    expect(missingRes.exitCode).toBe(EXIT_CODES.OK)
    const missingEnv = JSON.parse(missingRes.stdout) as {
      notices: string[]
      data: { checks: Array<{ id: string; passed: boolean; severity: string; message: string; details?: Record<string, unknown> }> }
    }
    const missingCheck = missingEnv.data.checks.find((c) => c.id === 'seo.og_image')
    expect(missingCheck).toBeDefined()
    expect(missingCheck?.severity).toBe('warning')
    expect(missingCheck?.details?.present).toBe(false)
    expect(missingCheck?.message).toMatch(/og:image/i)
    expect(missingEnv.notices.some((n) => /og:image/i.test(n))).toBe(true)

    // 2. Present but points to preview-placeholder -> fails seo.no_placeholder_og gate and flags seo.og_image placeholder note
    const withPlaceholder = origHtml.replace(
      /<meta[^>]*property="og:image"[^>]*>/i,
      '<meta property="og:image" content="/preview-placeholder.svg" />',
    )
    writeFileSync(indexHtmlPath, withPlaceholder, 'utf8')
    const placeholderRes = await runCli(['project', 'qa', 'seo', '--dir', projectDir, '--json'])
    expect(placeholderRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const placeholderChecks = (
      JSON.parse(placeholderRes.stdout).data as {
        checks: Array<{ id: string; passed: boolean; severity: string; message: string; details?: Record<string, unknown> }>
      }
    ).checks
    const noPlaceholderCheck = placeholderChecks.find((c) => c.id === 'seo.no_placeholder_og')
    expect(noPlaceholderCheck?.passed).toBe(false)
    expect(noPlaceholderCheck?.message).toContain('/preview-placeholder.svg')
    const placeholderCheck = placeholderChecks.find((c) => c.id === 'seo.og_image')
    expect(placeholderCheck?.passed).toBe(true)
    expect(placeholderCheck?.severity).toBe('warning')
    expect(placeholderCheck?.details?.present).toBe(true)
    expect(placeholderCheck?.details?.placeholder).toBe(true)
    expect(placeholderCheck?.message).toContain('preview-placeholder')

    // 3. Present with real branded og:image -> passes cleanly with zero og:image warnings
    const withBranded = origHtml.replace(
      /<meta[^>]*property="og:image"[^>]*>/i,
      '<meta property="og:image" content="https://example.com/og-social.png" />',
    )
    writeFileSync(indexHtmlPath, withBranded, 'utf8')
    const brandedRes = await runCli(['project', 'qa', 'seo', '--dir', projectDir, '--json'])
    expect(brandedRes.exitCode).toBe(EXIT_CODES.OK)
    const brandedEnv = JSON.parse(brandedRes.stdout) as {
      notices: string[]
      data: { checks: Array<{ id: string; passed: boolean; severity: string; details?: Record<string, unknown> }> }
    }
    const brandedCheck = brandedEnv.data.checks.find((c) => c.id === 'seo.og_image')
    expect(brandedCheck?.passed).toBe(true)
    expect(brandedCheck?.severity).toBe('error')
    expect(brandedCheck?.details?.present).toBe(true)
    expect(brandedCheck?.details?.placeholder).toBe(false)
    expect(brandedEnv.notices).toEqual([])
  })

  it('qa walkthrough --journey surfaces exit_code, stderr_tail, stdout_tail, and concise failure snippet on script failure and captures mobile screenshots in default screenshotDir', async () => {
    const projectDir = makeTempDir('aisaas-journey-diag-')
    const initRes = await runCli(
      ['project', 'init', 'Journey Diag Demo', '--template', 'tool-first', '--dir', projectDir, '--json'],
      { cwd: projectDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    // Create a failing trusted tests/business.mjs script with distinct stdout + stderr + exit code 17
    mkdirSync(join(projectDir, 'tests'), { recursive: true })
    writeFileSync(
      join(projectDir, 'tests', 'business.mjs'),
      `console.log('step-1-started');
console.error('AssertionError: expected button #checkout-cta to be visible');
process.exit(17);
`,
      'utf8',
    )

    const mockPwPath = join(projectDir, 'mock-pw-diag.cjs')
    writeFileSync(
      mockPwPath,
      `const fs = require('node:fs');
module.exports = {
  chromium: {
    async launch() {
      let evalIdx = 0;
      const page = {
        on() {},
        async addInitScript() {},
        async setViewportSize() {},
        async goto() { evalIdx = 0; return { status: () => 200 }; },
        async waitForLoadState() {},
        async evaluate() { evalIdx++; return evalIdx === 1 ? 0.01 : false; },
        async screenshot(opts) { fs.writeFileSync(opts.path, Buffer.from('png-data')); },
        async content() { return '<html><head><link rel="icon" href="/favicon.svg" /></head></html>'; },
        request: { async get() { return { status: () => 200 }; } },
      };
      return {
        async newContext() { return { async newPage() { return page; }, async close() {} }; },
        async close() {},
      };
    },
  },
};`,
      'utf8',
    )

    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        makeValidHtml({
          title: 'Journey Diag Demo',
          canonical: 'http://127.0.0.1/',
          includeIcon: true,
        }),
      )
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const prevPw = process.env.AISAAS_PLAYWRIGHT_PATH
    try {
      process.env.AISAAS_PLAYWRIGHT_PATH = mockPwPath
      const res = await runCli([
        'project', 'qa',
        'walkthrough',
        '--dir',
        projectDir,
        '--url',
        baseUrl,
        '--browser',
        '--journey',
        'tests/business.mjs',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const data = JSON.parse(res.stdout).data as {
        journeys: Array<{
          id: string
          status: string
          detail: string
          exit_code?: number | null
          stderr_tail?: string
          stdout_tail?: string
        }>
        browser_evidence: {
          available: boolean
          screenshot_path: string
          mobile_screenshot_path?: string
          screenshots: string[]
        }
      }

      // 4a: Journey failure diagnostics populated
      const biz = data.journeys.find((j) => j.id === 'business')
      expect(biz).toBeDefined()
      expect(biz?.status).toBe('failed')
      expect(biz?.exit_code).toBe(17)
      expect(biz?.stderr_tail).toContain('AssertionError: expected button #checkout-cta to be visible')
      expect(biz?.stdout_tail).toContain('step-1-started')
      expect(biz?.detail).toContain('exit 17')
      expect(biz?.detail).toContain('expected button #checkout-cta to be visible')

      // 4b: Default screenshotDir saves mobile screenshot and populates mobile_screenshot_path
      expect(data.browser_evidence.available).toBe(true)
      expect(data.browser_evidence.mobile_screenshot_path).toMatch(/walkthrough-root-mobile-.*\.png$/)
      expect(existsSync(data.browser_evidence.mobile_screenshot_path!)).toBe(true)
      expect(data.browser_evidence.screenshots).toContain(data.browser_evidence.screenshot_path)
      expect(data.browser_evidence.screenshots).toContain(data.browser_evidence.mobile_screenshot_path)
    } finally {
      if (prevPw === undefined) delete process.env.AISAAS_PLAYWRIGHT_PATH
      else process.env.AISAAS_PLAYWRIGHT_PATH = prevPw
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})

describe('qa walkthrough warning merge (B10)', () => {
  const pages = ['/', '/about', '/pricing']
  const checks = pages.flatMap((path) => [
    {
      id: 'visual.mobile_tap_targets' as const,
      viewport: 'mobile' as const,
      passed: false,
      status: 'warn' as const,
      severity: 'warning' as const,
      message: `Mobile tap target size warning at 390x844 on ${path}`,
      details: { path },
    },
    {
      id: 'visual.header_nav_density' as const,
      viewport: 'desktop' as const,
      passed: true,
      status: 'warn' as const,
      severity: 'warning' as const,
      message: 'Desktop header nav density is within limit.',
      details: { path },
    },
    {
      id: 'visual.horizontal_overflow' as const,
      viewport: 'desktop' as const,
      passed: true,
      status: 'pass' as const,
      severity: 'error' as const,
      message: 'fits',
      details: { path },
    },
  ])

  it('groups repeated failing warnings by rule with page list, excludes passing warn-status checks, and emits one notice per failing rule', () => {
    const merged = mergeVisualWarnings(checks)
    expect(merged.summary).toEqual([
      {
        id: 'visual.mobile_tap_targets',
        count: 3,
        pages,
        viewports: ['mobile'],
        message: 'Mobile tap target size warning at 390x844 on /',
      },
    ])
    expect(merged.notices).toHaveLength(1)
    expect(merged.notices[0]).toContain('[visual.mobile_tap_targets]')
    expect(merged.notices[0]).toContain('3 page(s): /, /about, /pricing')

    // Zero failing warnings -> summary & notices must both be empty
    const passingOnly = mergeVisualWarnings(checks.filter((c) => c.passed))
    expect(passingOnly.summary).toEqual([])
    expect(passingOnly.notices).toEqual([])
  })

  it('keeps a single-page warning notice unchanged', () => {
    const merged = mergeVisualWarnings([checks[0]!])
    expect(merged.notices).toEqual([`[visual.mobile_tap_targets] ${checks[0]!.message}`])
  })

  it('never blames passing pages when the same rule passes on one page and fails on another, and merges multi-viewport repeats on one page', () => {
    const mixed = mergeVisualWarnings([
      {
        id: 'visual.mobile_tap_targets',
        viewport: 'mobile',
        passed: true,
        status: 'warn',
        severity: 'warning',
        message: 'Mobile tap targets meet minimum size.',
        details: { path: '/' },
      },
      {
        id: 'visual.mobile_tap_targets',
        viewport: 'mobile',
        passed: false,
        status: 'warn',
        severity: 'warning',
        message: 'Mobile tap target size warning on /pricing',
        details: { path: '/pricing' },
      },
      {
        id: 'visual.header_nav_density',
        viewport: 'desktop',
        passed: false,
        status: 'warn',
        severity: 'warning',
        message: 'Header nav density warning on /',
        details: { path: '/' },
      },
      {
        id: 'visual.header_nav_density',
        viewport: 'mobile',
        passed: false,
        status: 'warn',
        severity: 'warning',
        message: 'Header nav density warning on /',
        details: { path: '/' },
      },
    ])
    expect(mixed.summary).toEqual([
      {
        id: 'visual.mobile_tap_targets',
        count: 1,
        pages: ['/pricing'],
        viewports: ['mobile'],
        message: 'Mobile tap target size warning on /pricing',
      },
      {
        id: 'visual.header_nav_density',
        count: 2,
        pages: ['/'],
        viewports: ['desktop', 'mobile'],
        message: 'Header nav density warning on /',
      },
    ])
    expect(mixed.notices).toHaveLength(2)
    expect(mixed.notices[0]).toBe('[visual.mobile_tap_targets] Mobile tap target size warning on /pricing')
    expect(mixed.notices[0]).not.toContain('page(s): /')
    expect(mixed.notices[1]).toContain('repeated 2x on / across desktop, mobile')
  })
})

describe('qa smoke scoped thin_play production noindex rule (B10)', () => {
  it('applies thin_play noindex, follow verification strictly to /games/<slug>/play and not indexable routes', async () => {
    expect(isExplicitThinPlayRoute('/games/water-sort-alchemy/play')).toBe(true)
    expect(isExplicitThinPlayRoute('/games/water-sort-alchemy/play/')).toBe(true)
    expect(isExplicitThinPlayRoute('/games/water-sort-alchemy/')).toBe(false)
    expect(isExplicitThinPlayRoute('/')).toBe(false)

    expect(robotsPolicy('https://arcade.test/games/water-sort-alchemy/play/', 'production')).toEqual({
      requireNoindex: true,
      allowNoindex: true,
      noindexRule: 'thin_play_route',
    })
    expect(robotsPolicy('https://arcade.test/games/water-sort-alchemy/', 'production')).toEqual({
      requireNoindex: false,
      allowNoindex: false,
    })

    const filler = Array.from({ length: 75 }, (_, i) => `gameplay${i}`).join(' ')
    const makeHtml = (robots: string, canonical: string) =>
      `<!doctype html><html><head><title>Play Alchemy — Arcade</title><link rel="canonical" href="${canonical}" /><link rel="icon" href="/favicon.svg" /><meta name="robots" content="${robots}" /></head><body><h1>Play Alchemy</h1><p>${filler}</p></body></html>`

    const srv = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (pathname === '/favicon.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' })
        res.end('<svg></svg>')
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      if (pathname === '/games/water-sort-alchemy/play/') {
        res.end(makeHtml('noindex, follow', 'https://arcade.test/games/water-sort-alchemy/play/'))
      } else if (pathname === '/games/bad-index/play/') {
        res.end(makeHtml('index, follow', 'https://arcade.test/games/bad-index/play/'))
      } else if (pathname === '/games/bad-nofollow/play/') {
        res.end(makeHtml('noindex, nofollow', 'https://arcade.test/games/bad-nofollow/play/'))
      } else {
        res.end(makeHtml('noindex, follow', 'https://arcade.test/games/water-sort-alchemy/'))
      }
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    try {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const smokeNoindex = async (path: string) => {
        const res = await runCli([
          'project', 'qa',
          'smoke',
          '--url',
          `http://127.0.0.1:${port}${path}`,
          '--env',
          'production',
          '--json',
        ])
        const parsed = JSON.parse(res.stdout)
        return {
          exitCode: res.exitCode,
          check: parsed.data.checks.find((c: { id: string }) => c.id === 'smoke.noindex'),
        }
      }

      const okPlay = await smokeNoindex('/games/water-sort-alchemy/play/')
      expect(okPlay.check.passed).toBe(true)
      expect(okPlay.check.message).toContain('thin_play')

      const missingNoindexPlay = await smokeNoindex('/games/bad-index/play/')
      expect(missingNoindexPlay.check.passed).toBe(false)

      const nofollowPlay = await smokeNoindex('/games/bad-nofollow/play/')
      expect(nofollowPlay.check.passed).toBe(false)

      const guideWithNoindex = await smokeNoindex('/games/water-sort-alchemy/')
      expect(guideWithNoindex.check.passed).toBe(false)
    } finally {
      await new Promise<void>((r) => srv.close(() => r()))
    }
  })
})
