import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { CliExecutionError } from '../core/envelope.js'
import { runCli, runPlaywrightWalkthrough } from '../index.js'
import {
  captureMobilePageAudit,
  detectStaleDist,
  ensureFreshDistForServe,
  extractJourneyFailureSnippet,
  MOBILE_CONTEXT_OPTIONS,
} from '../services/project/qa/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function setMtimeSec(filePath: string, epochSec: number): void {
  const d = new Date(epochSec * 1000)
  utimesSync(filePath, d, d)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.2.9 TK-587aaacbe933: detectStaleDist and auto-rebuild before qa --serve', () => {
  it('detectStaleDist distinguishes fresh dist/, stale web/src, stale shared/, stale config, missing dist/, and non-frontend fixtures', () => {
    // 1. Minimal worker-only fixture with no frontend sources and no build script -> not stale
    const workerOnlyDir = makeTempDir('aisaas-stale-worker-')
    writeFileSync(join(workerOnlyDir, 'wrangler.jsonc'), '{"name":"worker-only"}\n', 'utf8')
    expect(detectStaleDist(workerOnlyDir)).toMatchObject({
      stale: false,
      reason: 'no_frontend_sources',
      dist_exists: false,
      stale_files_sample: [],
    })

    // 2. Frontend project with missing dist/ -> stale (dist_missing)
    const projDir = makeTempDir('aisaas-stale-proj-')
    mkdirSync(join(projDir, 'web', 'src', 'pages'), { recursive: true })
    mkdirSync(join(projDir, 'shared'), { recursive: true })
    const pageFile = join(projDir, 'web', 'src', 'pages', 'index.astro')
    const sharedFile = join(projDir, 'shared', 'archive.ts')
    const astroCfg = join(projDir, 'astro.config.mjs')
    const pkgFile = join(projDir, 'package.json')
    writeFileSync(pageFile, '<h1>FeedFinch</h1>\n', 'utf8')
    writeFileSync(sharedFile, 'export const ARCHIVE_PATH = "/api/archive/list"\n', 'utf8')
    writeFileSync(astroCfg, 'export default {}\n', 'utf8')
    writeFileSync(pkgFile, JSON.stringify({ name: 'feedfinch', scripts: { build: 'astro build' } }), 'utf8')

    const missingRes = detectStaleDist(projDir)
    expect(missingRes.stale).toBe(true)
    expect(missingRes.reason).toBe('dist_missing')
    expect(missingRes.dist_exists).toBe(false)
    expect(missingRes.stale_files_sample.length).toBeGreaterThan(0)

    // 3. Build dist/ newer than all sources -> fresh
    mkdirSync(join(projDir, 'dist', '_astro'), { recursive: true })
    const distHtml = join(projDir, 'dist', 'index.html')
    const distAsset = join(projDir, 'dist', '_astro', 'client.js')
    writeFileSync(distHtml, '<html>built</html>', 'utf8')
    writeFileSync(distAsset, 'console.log("/api/archive")', 'utf8')
    const baseSec = 1_700_000_000
    setMtimeSec(pageFile, baseSec)
    setMtimeSec(sharedFile, baseSec)
    setMtimeSec(astroCfg, baseSec)
    setMtimeSec(pkgFile, baseSec)
    setMtimeSec(distHtml, baseSec + 100)
    setMtimeSec(distAsset, baseSec + 100)

    const freshRes = detectStaleDist(projDir)
    expect(freshRes.stale).toBe(false)
    expect(freshRes.reason).toBe('fresh')
    expect(freshRes.dist_exists).toBe(true)
    expect(freshRes.stale_files_sample).toEqual([])

    // 4. Edit web/src after build -> stale
    setMtimeSec(pageFile, baseSec + 200)
    const staleWebRes = detectStaleDist(projDir)
    expect(staleWebRes.stale).toBe(true)
    expect(staleWebRes.reason).toBe('source_newer_than_dist')
    expect(staleWebRes.stale_files_sample).toEqual(['web/src/pages/index.astro'])

    // 5. Reset web/src, edit shared/ after build -> stale
    setMtimeSec(pageFile, baseSec)
    setMtimeSec(sharedFile, baseSec + 250)
    const staleSharedRes = detectStaleDist(projDir)
    expect(staleSharedRes.stale).toBe(true)
    expect(staleSharedRes.reason).toBe('source_newer_than_dist')
    expect(staleSharedRes.stale_files_sample).toEqual(['shared/archive.ts'])

    // 6. Reset shared/, edit astro.config.mjs & package.json -> stale
    setMtimeSec(sharedFile, baseSec)
    setMtimeSec(astroCfg, baseSec + 300)
    setMtimeSec(pkgFile, baseSec + 310)
    const staleCfgRes = detectStaleDist(projDir)
    expect(staleCfgRes.stale).toBe(true)
    expect(staleCfgRes.stale_files_sample).toEqual(['package.json', 'astro.config.mjs'])
  })

  it('ensureFreshDistForServe auto-rebuilds stale dist, warns with STALE_DIST_DETECTED when skipped, and throws STALE_DIST_DETECTED when build fails', () => {
    const projDir = makeTempDir('aisaas-ensure-dist-')
    mkdirSync(join(projDir, 'web', 'src'), { recursive: true })
    mkdirSync(join(projDir, 'dist'), { recursive: true })
    mkdirSync(join(projDir, 'node_modules'), { recursive: true })
    const srcFile = join(projDir, 'web', 'src', 'app.ts')
    const distFile = join(projDir, 'dist', 'index.html')
    const pkgFile = join(projDir, 'package.json')
    writeFileSync(srcFile, 'export const v = 2\n', 'utf8')
    writeFileSync(distFile, '<html>v1</html>', 'utf8')
    writeFileSync(pkgFile, JSON.stringify({ name: 'demo', scripts: { build: 'astro build' } }), 'utf8')
    writeFileSync(join(projDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8')

    const t = 1_700_000_000
    setMtimeSec(pkgFile, t)
    setMtimeSec(distFile, t + 10)
    setMtimeSec(srcFile, t + 50)

    // 1. --no-build skips build and emits STALE_DIST_DETECTED warning
    const skipped = ensureFreshDistForServe(projDir, { noBuild: true })
    expect(skipped.stale_dist_detected).toBe(true)
    expect(skipped.rebuilt_stale_dist).toBe(false)
    expect(skipped.stale_files_sample).toContain('web/src/app.ts')
    expect(skipped.warning).toContain('STALE_DIST_DETECTED')

    // 2. Failing build throws CliExecutionError with code STALE_DIST_DETECTED
    let thrown: unknown
    try {
      ensureFreshDistForServe(projDir, {
        runBuild: () => ({ status: 1, stderr: 'Astro build failed: syntax error in app.ts' }),
      })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(CliExecutionError)
    expect((thrown as CliExecutionError).code).toBe('STALE_DIST_DETECTED')
    expect((thrown as CliExecutionError).reason).toContain('Astro build failed')

    // 3. Successful build invokes pnpm build and reports rebuilt_stale_dist: true
    const buildCalls: Array<{ pm: string; args: string[]; cwd: string }> = []
    const rebuilt = ensureFreshDistForServe(projDir, {
      runBuild: (pm, args, cwd) => {
        buildCalls.push({ pm, args, cwd })
        return { status: 0, stdout: 'built ok' }
      },
    })
    expect(buildCalls).toEqual([{ pm: 'pnpm', args: ['build'], cwd: projDir }])
    expect(rebuilt.stale_dist_detected).toBe(true)
    expect(rebuilt.rebuilt_stale_dist).toBe(true)
    expect(rebuilt.stale_files_sample).toContain('web/src/app.ts')
    expect(rebuilt.warning).toBeUndefined()
  })

  it('qa walkthrough --serve automatically rebuilds stale dist/ before booting wrangler and records rebuilt_stale_dist in output', async () => {
    const projectDir = makeTempDir('aisaas-wt-serve-stale-')
    const initRes = await runCli(
      ['project', 'init', 'Stale Serve Demo', '--template', 'tool-first', '--dir', projectDir, '--json'],
      { cwd: projectDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    // Prepare stale dist/ and a fast real npm build script that rewrites dist/index.html
    mkdirSync(join(projectDir, 'node_modules'), { recursive: true })
    mkdirSync(join(projectDir, 'dist'), { recursive: true })
    const distIndex = join(projectDir, 'dist', 'index.html')
    const srcIndex = join(projectDir, 'web', 'src', 'pages', 'HomePage.tsx')
    const pkgPath = join(projectDir, 'package.json')

    const words = Array.from({ length: 70 }, (_, i) => `freshword${i}`).join(' ')
    const freshHtml = `<!doctype html><html><head><link rel="icon" href="/favicon.svg" /><title>Fresh Rebuilt Dist</title><link rel="canonical" href="http://127.0.0.1/" /></head><body><h1>Fresh Rebuilt Dist</h1><p>${words}</p></body></html>`
    const buildScriptPath = join(projectDir, 'rebuild-dist.mjs')
    writeFileSync(
      buildScriptPath,
      `import fs from 'node:fs'
fs.mkdirSync('dist', { recursive: true })
fs.writeFileSync('dist/index.html', ${JSON.stringify(freshHtml)}, 'utf8')
if (fs.existsSync('public/llms.txt')) {
  fs.copyFileSync('public/llms.txt', 'dist/llms.txt')
}
`,
      'utf8',
    )

    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
    pkg.scripts = { ...(pkg.scripts as Record<string, string>), build: `node ${buildScriptPath}` }
    delete pkg.packageManager
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), 'utf8')
    if (existsSync(join(projectDir, 'pnpm-lock.yaml'))) {
      rmSync(join(projectDir, 'pnpm-lock.yaml'))
    }

    // Write stale dist/index.html with OLDER mtime than web/src/pages/index.astro (newest file)
    writeFileSync(distIndex, '<html><body>STALE_OLD_HTML</body></html>', 'utf8')
    const nowSec = Math.floor(Date.now() / 1000)
    setMtimeSec(distIndex, nowSec - 60)
    setMtimeSec(srcIndex, nowSec + 60)

    // Fake wrangler that serves whatever is currently in dist/index.html
    const fakeWrangler = join(projectDir, 'fake-wrangler.mjs')
    writeFileSync(
      fakeWrangler,
      `#!${process.execPath}
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
if (args[0] === 'd1') process.exit(0)
if (args[0] === 'dev') {
  const port = Number(args[args.indexOf('--port') + 1])
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (u.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(fs.readFileSync(${JSON.stringify(distIndex)}, 'utf8'))
  })
  srv.listen(port, '127.0.0.1')
  process.on('SIGTERM', () => srv.close(() => process.exit(0)))
}
`,
      'utf8',
    )
    chmodSync(fakeWrangler, 0o755)

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_WRANGLER_BIN = fakeWrangler
      const res = await runCli(['project', 'qa', 'walkthrough', '--dir', projectDir, '--serve', '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as {
        stale_dist_detected?: boolean
        rebuilt_stale_dist?: boolean
        stale_files_sample?: string[]
        journeys: Array<{ id: string; status: string }>
      }
      expect(data.stale_dist_detected).toBe(true)
      expect(data.rebuilt_stale_dist).toBe(true)
      expect(data.stale_files_sample).toContain('web/src/pages/HomePage.tsx')
      expect(data.journeys.find((j) => j.id === 'live-smoke')?.status).toBe('passed')
      expect(readFileSync(distIndex, 'utf8')).toContain('Fresh Rebuilt Dist')
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  }, 15_000)
})

describe('v0.2.9 TK-2928ff4e8671: dedicated fresh mobile BrowserContext for mobile screenshots', () => {
  it('MOBILE_CONTEXT_OPTIONS and captureMobilePageAudit open a fresh 390x844 mobile context, settle page, capture with animations disabled, and close cleanly', async () => {
    expect(MOBILE_CONTEXT_OPTIONS).toEqual({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
    })

    const shotDir = makeTempDir('aisaas-mobile-helper-')
    const shotPath = join(shotDir, 'mobile-root.png')

    const contextCreations: Array<Record<string, unknown> | undefined> = []
    const events: string[] = []
    const screenshotCalls: Array<Record<string, unknown>> = []
    let mobileContextClosed = false

    const fakeBrowser = {
      async newContext(opts?: Record<string, unknown>) {
        contextCreations.push(opts)
        return {
          async route(pattern: string) {
            events.push(`route:${pattern}`)
          },
          async newPage() {
            return {
              on() {},
              async addInitScript() {
                events.push('addInitScript')
              },
              async goto(url: string) {
                events.push(`goto:${url}`)
                return { status: () => 200 }
              },
              async waitForLoadState(state: string) {
                events.push(`waitForLoadState:${state}`)
              },
              async evaluate<T = unknown>() {
                events.push('evaluate')
                return { overflow: false, cspViolations: [] } as T
              },
              async screenshot(sOpts: { path: string; fullPage?: boolean; animations?: 'disabled' | 'allow' }) {
                events.push('screenshot')
                screenshotCalls.push(sOpts)
                writeFileSync(sOpts.path, Buffer.from('mobile-png'))
              },
            }
          },
          async close() {
            mobileContextClosed = true
            events.push('mobileContext.close')
          },
        }
      },
      async close() {},
    }

    const res = await captureMobilePageAudit({
      browser: fakeBrowser,
      pageUrlStr: 'https://example.com/?utm_source=qa',
      targetOrigin: 'https://example.com',
      screenshotPath: shotPath,
    })

    expect(res).toEqual({
      horizontalOverflowMobile: false,
      mobileDomCspViolations: [],
      screenshotCaptured: true,
    })
    expect(contextCreations).toEqual([
      {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        deviceScaleFactor: 2,
      },
    ])
    expect(screenshotCalls).toEqual([
      {
        path: shotPath,
        fullPage: true,
        animations: 'disabled',
      },
    ])
    expect(existsSync(shotPath)).toBe(true)
    expect(mobileContextClosed).toBe(true)
    expect(events).toEqual([
      'route:**/*',
      'addInitScript',
      'goto:https://example.com/?utm_source=qa',
      'waitForLoadState:networkidle',
      'evaluate',
      'evaluate',
      'screenshot',
      'mobileContext.close',
    ])
  })

  it('runPlaywrightWalkthrough uses a fresh mobile context instead of resizing the desktop page when full Playwright context routing is available', async () => {
    const shotDir = makeTempDir('aisaas-pw-fresh-mobile-')
    const contextConfigs: Array<{ opts: Record<string, unknown> | undefined; closed: boolean }> = []
    const desktopResizeCalls: Array<{ width: number; height: number }> = []
    const screenshotLog: Array<{ isMobileCtx: boolean; opts: Record<string, unknown> }> = []

    const realisticMockMod = {
      chromium: {
        async launch() {
          return {
            async newContext(opts?: Record<string, unknown>) {
              const ctxRecord = { opts, closed: false }
              contextConfigs.push(ctxRecord)
              const isMobileCtx = Boolean(opts?.isMobile)
              return {
                async route() {},
                async newPage() {
                  let evalCount = 0
                  return {
                    on() {},
                    async addInitScript() {},
                    async setViewportSize(size: { width: number; height: number }) {
                      if (!isMobileCtx) desktopResizeCalls.push(size)
                    },
                    async goto() {
                      evalCount = 0
                      return { status: () => 200 }
                    },
                    async waitForLoadState() {},
                    async evaluate() {
                      evalCount++
                      if (!isMobileCtx) {
                        if (evalCount === 1) return 0.01
                        if (evalCount === 2) return { overflow: false, cspViolations: [], hiddenOverrides: [] }
                        return undefined
                      }
                      // Mobile context: call 1 = settlePageForScreenshot, call 2 = overflow/CSP check
                      if (evalCount === 1) return undefined
                      return { overflow: false, cspViolations: [] }
                    },
                    async screenshot(sOpts: { path: string; fullPage?: boolean; animations?: 'disabled' | 'allow' }) {
                      screenshotLog.push({ isMobileCtx, opts: sOpts })
                      writeFileSync(sOpts.path, Buffer.from(isMobileCtx ? 'mobile-png' : 'desktop-png'))
                    },
                    async content() {
                      return '<html><head><link rel="icon" href="/favicon.svg" /></head><body></body></html>'
                    },
                    request: { async get() { return { status: () => 200 } } },
                  }
                },
                async close() {
                  ctxRecord.closed = true
                },
              }
            },
            async close() {},
          }
        },
      },
    }

    const res = await runPlaywrightWalkthrough({
      url: 'https://example.com/',
      screenshotDir: shotDir,
      extraPaths: ['/', '/pricing'],
      playwrightLoader: async () => realisticMockMod,
    })

    expect(res.available).toBe(true)
    if (!res.available) return
    expect(res.verdict).toBe('passed')
    // Desktop page must NEVER be resized to mobile (only compact desktop 1024x768 check + restore to 1280x800)
    expect(desktopResizeCalls.some((s) => s.width === 390)).toBe(false)
    expect(desktopResizeCalls).toEqual([
      { width: 1024, height: 768 },
      { width: 1280, height: 800 },
      { width: 1024, height: 768 },
      { width: 1280, height: 800 },
    ])
    // 1 desktop context + 1 shared mobile context (reused across '/' & '/pricing' with state reset)
    // + 1 zero-JS SSR check context (created on root)
    expect(contextConfigs).toHaveLength(3)
    expect(contextConfigs[0]?.opts).toEqual({ viewport: { width: 1280, height: 800 } })
    expect(contextConfigs[1]?.opts).toEqual({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
    })
    expect(contextConfigs[2]?.opts).toEqual({
      viewport: { width: 1280, height: 800 },
      javaScriptEnabled: false,
    })
    // Every context (desktop + mobile) cleanly closed
    expect(contextConfigs.every((c) => c.closed)).toBe(true)
    // All screenshots captured with fullPage: true & animations: 'disabled'
    expect(screenshotLog).toHaveLength(4)
    expect(screenshotLog.filter((s) => s.isMobileCtx)).toHaveLength(2)
    for (const entry of screenshotLog) {
      expect(entry.opts.fullPage).toBe(true)
      expect(entry.opts.animations).toBe('disabled')
    }
  })
})

describe('v0.2.9 journey failure diagnostic snippet polish', () => {
  it('extractJourneyFailureSnippet prioritizes AssertionError / Error: / Expected / Received / FAIL / ✗ over trailing Node.js v22 lines', () => {
    const nodeAssertStderr = `node:assert:126
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]: Expected /api/archive/list to return 200
    at run (file:///app/tests/business.mjs:42:10)
    at process.processTicksAndRejections (node:internal/process/task_queues:105:5) {
  generatedMessage: false,
  code: 'ERR_ASSERTION',
  actual: 404,
  expected: 200,
  operator: 'strictEqual'
}

Node.js v22.14.0
`
    const snippet1 = extractJourneyFailureSnippet({ stderr: nodeAssertStderr })
    expect(snippet1).toContain('AssertionError [ERR_ASSERTION]: Expected /api/archive/list to return 200')
    expect(snippet1).not.toContain('Node.js v22')
    expect(snippet1).not.toContain('throw new AssertionError')

    const playwrightStderr = `Error: locator.click: Timeout 10000ms exceeded.
Call log:
  - waiting for locator('#submit-btn')
    at main (file:///app/tests/business.mjs:55:18)
}
Node.js v22.11.0
`
    const snippet2 = extractJourneyFailureSnippet({ stderr: playwrightStderr })
    expect(snippet2).toContain('Error: locator.click: Timeout 10000ms exceeded.')
    expect(snippet2).not.toContain('Node.js v22')

    // Falls back to stdout priority markers (FAIL / ✗ / Expected / Received) when stderr only has Node.js banner
    const snippet3 = extractJourneyFailureSnippet({
      stderr: '}\nNode.js v22.14.0\n',
      stdout: '✓ homepage loaded\n✗ checkout flow: Expected 200\nReceived: 500\n',
    })
    expect(snippet3).toContain('✗ checkout flow: Expected 200')
    expect(snippet3).toContain('Received: 500')
    expect(snippet3).not.toContain('Node.js v22')

    const snippet4 = extractJourneyFailureSnippet({
      stderr: '',
      stdout: 'FAIL tests/business.mjs archive step\ndone\n',
    })
    expect(snippet4).toContain('FAIL tests/business.mjs archive step')
  })

  it('qa walkthrough --journey surfaces AssertionError line rather than trailing Node.js v22 line in detail', async () => {
    const projectDir = makeTempDir('aisaas-journey-snippet-cli-')
    const initRes = await runCli(
      ['project', 'init', 'Journey Snippet Demo', '--template', 'tool-first', '--dir', projectDir, '--json'],
      { cwd: projectDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    mkdirSync(join(projectDir, 'tests'), { recursive: true })
    writeFileSync(
      join(projectDir, 'tests', 'business.mjs'),
      `import assert from 'node:assert/strict'
assert.strictEqual(404, 200, 'archive endpoint must return 200')
`,
      'utf8',
    )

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

    const words = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        `<!doctype html><html><head><link rel="icon" href="/favicon.svg" /><title>Journey Snippet Demo</title><link rel="canonical" href="http://127.0.0.1/" /></head><body><h1>Journey Snippet Demo</h1><p>${words}</p></body></html>`,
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
        journeys: Array<{ id: string; status: string; detail: string; exit_code?: number | null }>
      }
      const biz = data.journeys.find((j) => j.id === 'business')
      expect(biz?.status).toBe('failed')
      expect(biz?.detail).toContain('AssertionError')
      expect(biz?.detail).toContain('archive endpoint must return 200')
      expect(biz?.detail).not.toMatch(/Node\.js v\d+/)
    } finally {
      if (prevPw === undefined) delete process.env.AISAAS_PLAYWRIGHT_PATH
      else process.env.AISAAS_PLAYWRIGHT_PATH = prevPw
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})
