import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { parseArgv } from '../core/argv.js'
import { resolveTemplatesDir } from '../core/constants.js'
import { runCli } from '../index.js'
import {
  COMPACT_DESKTOP_VIEWPORT,
  checkMachineAndVerificationEndpoints,
  discoverMachineAndVerificationEndpoints,
  evaluateVisualLayoutSnapshot,
  executeYamlJourneySteps,
  rotateWalkthroughScreenshots,
  runPlaywrightWalkthrough,
  selectPriorityWalkthroughScreenshots,
  type PlaywrightWalkthroughResult,
  type VisualLayoutDomSnapshot,
} from '../services/project/qa/index.js'
import { auditProjectSeoGeo } from '../services/project/seo-audit.js'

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
  h1Count?: number
  bodyExtra?: string
}): string {
  const h1Count = opts.h1Count ?? 1
  const h1Html = Array.from({ length: h1Count }, (_, idx) => `<h1>${opts.title} ${idx + 1}</h1>`).join('\n')
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>${opts.title}</title>
  <link rel="canonical" href="${opts.canonical}" />
</head>
<body>
  ${h1Html}
  <p>${opts.bodyExtra ?? FILLER_WORDS}</p>
</body>
</html>`
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('QA Walkthrough Engine v2 (TK-3bceb90603b8 & TK-279b5b5dbe24)', () => {
  describe('1. Universal DOM geometry checks: element_overlap, text_clip, broken_images', () => {
    it('visual.element_overlap fails when header Pricing overlaps Sign in (>2px in both axes) with exact selectors and rects', () => {
      const snapshot: VisualLayoutDomSnapshot = {
        viewport: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        documentClientWidth: 1280,
        interactiveElements: [
          {
            id: 0,
            selector: 'a.nav-pricing',
            text: 'Pricing',
            containerSelector: 'header.site-header',
            rect: { left: 910, top: 16, right: 980, bottom: 44, width: 70, height: 28 },
          },
          {
            id: 1,
            selector: 'a.nav-signin',
            text: 'Sign in',
            containerSelector: 'header.site-header',
            rect: { left: 955, top: 16, right: 1030, bottom: 44, width: 75, height: 28 },
          },
        ],
      }

      const result = evaluateVisualLayoutSnapshot(snapshot)
      expect(result.passed).toBe(false)
      const overlapCheck = result.checks.find((c) => c.id === 'visual.element_overlap')
      expect(overlapCheck).toBeDefined()
      expect(overlapCheck?.passed).toBe(false)
      expect(overlapCheck?.selector).toBe('a.nav-pricing')
      expect(overlapCheck?.message).toContain('a.nav-pricing')
      expect(overlapCheck?.message).toContain('Pricing')
      expect(overlapCheck?.message).toContain('a.nav-signin')
      expect(overlapCheck?.message).toContain('Sign in')
      expect(overlapCheck?.message).toContain('25px×28px')
      const details = overlapCheck?.details as {
        overlaps: Array<{
          a_selector: string
          b_selector: string
          a_rect: { left: number; right: number }
          b_rect: { left: number; right: number }
          overlap_width_px: number
          overlap_height_px: number
        }>
      }
      expect(details.overlaps).toHaveLength(1)
      expect(details.overlaps[0]).toMatchObject({
        a_selector: 'a.nav-pricing',
        b_selector: 'a.nav-signin',
        overlap_width_px: 25,
        overlap_height_px: 28,
      })
      expect(details.overlaps[0]!.a_rect).toMatchObject({ left: 910, right: 980 })
      expect(details.overlaps[0]!.b_rect).toMatchObject({ left: 955, right: 1030 })
    })

    it('visual.element_overlap passes when elements do not overlap, touch within <=2px, or have ancestor/descendant relation', () => {
      const snapshot: VisualLayoutDomSnapshot = {
        viewport: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        documentClientWidth: 1280,
        interactiveElements: [
          {
            id: 0,
            selector: 'a.nav-pricing',
            text: 'Pricing',
            rect: { left: 860, top: 16, right: 930, bottom: 44, width: 70, height: 28 },
          },
          {
            id: 1,
            selector: 'a.nav-signin',
            text: 'Sign in',
            // 2px border touch (within <=2px tolerance)
            rect: { left: 928, top: 16, right: 1000, bottom: 44, width: 72, height: 28 },
          },
          {
            id: 2,
            ancestorIds: [1],
            selector: 'button.nested-icon',
            rect: { left: 930, top: 18, right: 960, bottom: 42, width: 30, height: 24 },
          },
        ],
      }

      const result = evaluateVisualLayoutSnapshot(snapshot)
      expect(result.passed).toBe(true)
      const overlapCheck = result.checks.find((c) => c.id === 'visual.element_overlap')
      expect(overlapCheck?.passed).toBe(true)
    })

    it('visual.text_clip fails on clipped nav/button text and ignores ellipsis or scrollable overflow', () => {
      const clippedSnapshot: VisualLayoutDomSnapshot = {
        viewport: 'compact_desktop',
        viewportWidth: 1024,
        viewportHeight: 768,
        documentScrollWidth: 1024,
        documentClientWidth: 1024,
        textClipElements: [
          {
            selector: 'button.cta-primary',
            text: 'Start Free Audit Now',
            scrollWidth: 148,
            clientWidth: 112,
            overflowX: 'hidden',
            textOverflow: 'clip',
            rect: { left: 880, top: 16, right: 992, bottom: 48, width: 112, height: 32 },
          },
          {
            selector: 'a.ellipsis-ok',
            text: 'Long Truncated Label',
            scrollWidth: 200,
            clientWidth: 100,
            overflowX: 'hidden',
            textOverflow: 'ellipsis',
          },
          {
            selector: 'a.scrollable-ok',
            text: 'Scrollable Nav Item',
            scrollWidth: 180,
            clientWidth: 100,
            overflowX: 'auto',
            textOverflow: 'clip',
          },
        ],
      }

      const failedRes = evaluateVisualLayoutSnapshot(clippedSnapshot)
      expect(failedRes.passed).toBe(false)
      const clipCheck = failedRes.checks.find((c) => c.id === 'visual.text_clip')
      expect(clipCheck?.passed).toBe(false)
      expect(clipCheck?.selector).toBe('button.cta-primary')
      expect(clipCheck?.message).toContain('button.cta-primary')
      expect(clipCheck?.message).toContain('scrollWidth=148px > clientWidth=112px')
      const violations = (clipCheck?.details?.violations as Array<{ selector: string }>) ?? []
      expect(violations.map((v) => v.selector)).toEqual(['button.cta-primary'])

      // Only ellipsis/scrollable items -> passes
      const cleanRes = evaluateVisualLayoutSnapshot({
        ...clippedSnapshot,
        textClipElements: clippedSnapshot.textClipElements!.slice(1),
      })
      expect(cleanRes.passed).toBe(true)
      expect(cleanRes.checks.find((c) => c.id === 'visual.text_clip')?.passed).toBe(true)
    })

    it('visual.broken_images fails on visible broken <img> and ignores hidden/0x0/lazy images', () => {
      const brokenSnapshot: VisualLayoutDomSnapshot = {
        viewport: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        documentClientWidth: 1280,
        images: [
          {
            selector: 'img.hero-preview',
            src: '/missing-hero.png',
            alt: 'Hero',
            complete: true,
            naturalWidth: 0,
            visible: true,
            rect: { left: 40, top: 120, right: 640, bottom: 420, width: 600, height: 300 },
          },
          {
            selector: 'img.tracking-pixel',
            src: '/pixel.gif',
            complete: true,
            naturalWidth: 0,
            visible: true,
            rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
          },
          {
            selector: 'img.hidden-badge',
            src: '/hidden.png',
            complete: true,
            naturalWidth: 0,
            visible: false,
          },
          {
            selector: 'img.lazy-below-fold',
            src: '/lazy.png',
            complete: false,
            naturalWidth: 0,
            visible: true,
            rect: { left: 0, top: 2400, right: 400, bottom: 2600, width: 400, height: 200 },
          },
        ],
      }

      const res = evaluateVisualLayoutSnapshot(brokenSnapshot)
      expect(res.passed).toBe(false)
      const imgCheck = res.checks.find((c) => c.id === 'visual.broken_images')
      expect(imgCheck?.passed).toBe(false)
      expect(imgCheck?.selector).toBe('img.hero-preview')
      expect(imgCheck?.message).toContain('/missing-hero.png')
      expect(imgCheck?.details?.broken_count).toBe(1)

      const healthyRes = evaluateVisualLayoutSnapshot({
        ...brokenSnapshot,
        images: [
          {
            selector: 'img.hero-preview',
            src: '/hero.webp',
            complete: true,
            naturalWidth: 1200,
            visible: true,
            rect: { left: 40, top: 120, right: 640, bottom: 420, width: 600, height: 300 },
          },
          ...brokenSnapshot.images!.slice(1),
        ],
      })
      expect(healthyRes.passed).toBe(true)
      expect(healthyRes.checks.find((c) => c.id === 'visual.broken_images')?.passed).toBe(true)
    })
  })

  describe('2. Compact desktop breakpoint (1024x768) audit', () => {
    it('evaluates 1024x768 geometry without extra screenshot, restores 1280x800, and catches compact-only overlap', async () => {
      const shotDir = makeTempDir('aisaas-compact-vp-')
      const resizeLog: Array<{ width: number; height: number }> = []
      const screenshotsTaken: string[] = []

      const mockPw = {
        chromium: {
          async launch() {
            return {
              async newContext() {
                return {
                  async route() {},
                  async newPage() {
                    return {
                      on() {},
                      async addInitScript() {},
                      async setViewportSize(size: { width: number; height: number }) {
                        resizeLog.push(size)
                      },
                      async goto() {
                        return { status: () => 200 }
                      },
                      async waitForLoadState() {},
                      async evaluate(fn: () => unknown) {
                        const src = fn.toString()
                        if (src.includes('__AISAAS_CLS__')) return 0.01
                        if (src.includes('hiddenOverrides')) {
                          return {
                            overflow: false,
                            cspViolations: [],
                            hiddenOverrides: [],
                            visualSnapshot: {
                              viewport: 'desktop',
                              viewportWidth: 1280,
                              viewportHeight: 800,
                              documentScrollWidth: 1280,
                              documentClientWidth: 1280,
                              interactiveElements: [
                                {
                                  id: 0,
                                  selector: 'a.nav-pricing',
                                  text: 'Pricing',
                                  rect: { left: 980, top: 16, right: 1040, bottom: 44, width: 60, height: 28 },
                                },
                                {
                                  id: 1,
                                  selector: 'a.nav-signin',
                                  text: 'Sign in',
                                  rect: { left: 1060, top: 16, right: 1130, bottom: 44, width: 70, height: 28 },
                                },
                              ],
                            },
                          }
                        }
                        if (src.includes('compactDesktopSnapshot')) {
                          return {
                            overflow: false,
                            compactDesktopSnapshot: {
                              viewport: 'compact_desktop',
                              viewportWidth: 1024,
                              viewportHeight: 768,
                              documentScrollWidth: 1024,
                              documentClientWidth: 1024,
                              interactiveElements: [
                                {
                                  id: 0,
                                  selector: 'a.nav-pricing',
                                  text: 'Pricing',
                                  rect: { left: 890, top: 16, right: 960, bottom: 44, width: 70, height: 28 },
                                },
                                {
                                  id: 1,
                                  selector: 'a.nav-signin',
                                  text: 'Sign in',
                                  rect: { left: 940, top: 16, right: 1010, bottom: 44, width: 70, height: 28 },
                                },
                              ],
                            },
                          }
                        }
                        return undefined
                      },
                      async content() {
                        return makeValidHtml({ title: 'Compact Test', canonical: 'https://example.com/' })
                      },
                      async screenshot(sOpts: { path: string }) {
                        screenshotsTaken.push(sOpts.path)
                        writeFileSync(sOpts.path, Buffer.from('png'))
                      },
                    }
                  },
                  async close() {},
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
        mobileCheck: false,
        playwrightLoader: async () => mockPw,
      })

      expect(res.available).toBe(true)
      if (!res.available) return
      expect(res.verdict).toBe('failed')
      expect(resizeLog).toEqual([
        { width: COMPACT_DESKTOP_VIEWPORT.width, height: COMPACT_DESKTOP_VIEWPORT.height },
        { width: 1280, height: 800 },
      ])
      expect(screenshotsTaken).toHaveLength(1)
      const compactOverlap = res.visual_layout_checks?.find(
        (c) => c.viewport === 'compact_desktop' && c.id === 'visual.element_overlap' && !c.passed,
      )
      expect(compactOverlap).toBeDefined()
      expect(compactOverlap?.message).toContain('Pricing')
      expect(compactOverlap?.message).toContain('Sign in')
    })

    it('gracefully skips compact desktop check when mock page omits setViewportSize', async () => {
      const shotDir = makeTempDir('aisaas-no-resize-')
      const mockPw = {
        chromium: {
          async launch() {
            return {
              async newContext() {
                return {
                  async newPage() {
                    return {
                      on() {},
                      async addInitScript() {},
                      async goto() {
                        return { status: () => 200 }
                      },
                      async waitForLoadState() {},
                      async evaluate(fn: () => unknown) {
                        const src = fn.toString()
                        if (src.includes('__AISAAS_CLS__')) return 0
                        return { overflow: false, cspViolations: [], hiddenOverrides: [] }
                      },
                      async content() {
                        return makeValidHtml({ title: 'No Resize', canonical: 'https://example.com/' })
                      },
                      async screenshot(sOpts: { path: string }) {
                        writeFileSync(sOpts.path, Buffer.from('png'))
                      },
                    }
                  },
                  async close() {},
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
        mobileCheck: false,
        playwrightLoader: async () => mockPw,
      })
      expect(res.available).toBe(true)
      if (res.available) {
        expect(res.verdict).toBe('passed')
      }
    })
  })

  describe('3. Real execution of .aisaas/journeys/*.yaml steps', () => {
    it('executes visit (status, h1_count, ssr_words_min) and submit steps with QA tags, and detects failures', async () => {
      const seenHeaders: Array<{ path: string; method: string; qaHeader: string | null; utm: string | null }> = []
      let h1CountToServe = 1
      let apiStatusToServe = 400

      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        seenHeaders.push({
          path: u.pathname,
          method: req.method ?? 'GET',
          qaHeader: req.headers['x-aisaas-qa'] ? String(req.headers['x-aisaas-qa']) : null,
          utm: u.searchParams.get('utm_source'),
        })
        if (u.pathname === '/api/tool/analyze') {
          res.writeHead(apiStatusToServe, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: apiStatusToServe === 200 }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(
          makeValidHtml({
            title: 'Journey Step Test',
            canonical: 'http://127.0.0.1/',
            h1Count: h1CountToServe,
          }),
        )
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      try {
        const steps = [
          { action: 'visit', path: '/', expect: { status: 200, h1_count: 1, ssr_words_min: 60 } },
          { action: 'submit', endpoint: '/api/tool/analyze', expect: { status: 200 } },
        ]
        // 1. Healthy visit + HTTP 400 on empty submit body MUST FAIL when expect.status is 200
        const empty400Fail = await executeYamlJourneySteps(baseUrl, steps)
        expect(empty400Fail.passed).toBe(false)
        expect(empty400Fail.steps_executed).toBe(2)
        expect(empty400Fail.detail).toContain('expected HTTP 200, got 400')
        expect(seenHeaders[0]).toMatchObject({ path: '/', method: 'GET', qaHeader: '1', utm: 'qa' })
        expect(seenHeaders[1]).toMatchObject({ path: '/api/tool/analyze', method: 'POST', qaHeader: '1', utm: 'qa' })

        // 1b. Healthy visit + HTTP 200 on submit passes
        apiStatusToServe = 200
        const okRes = await executeYamlJourneySteps(baseUrl, steps)
        expect(okRes.passed).toBe(true)
        expect(okRes.steps_executed).toBe(2)

        // 2. Wrong H1 count fails visit step
        h1CountToServe = 2
        const badH1 = await executeYamlJourneySteps(baseUrl, steps)
        expect(badH1.passed).toBe(false)
        expect(badH1.detail).toContain('expected h1_count=1, got 2')

        // 3. HTTP 500 on submit fails even without explicit body
        h1CountToServe = 1
        apiStatusToServe = 500
        const badApi = await executeYamlJourneySteps(baseUrl, steps)
        expect(badApi.passed).toBe(false)
        expect(badApi.detail).toContain('500')

        // 4. Explicit body requires exact expect.status
        apiStatusToServe = 400
        const strictBodyFail = await executeYamlJourneySteps(baseUrl, [
          {
            action: 'submit',
            endpoint: '/api/tool/analyze',
            body: { input: 'hello world' },
            expect: { status: 200 },
          },
        ])
        expect(strictBodyFail.passed).toBe(false)
        expect(strictBodyFail.detail).toContain('expected HTTP 200, got 400')
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })

    it('reports static-only detail when no --url/--serve is passed and executes YAML steps when --url is passed', async () => {
      const appDir = makeTempDir('aisaas-yaml-exec-cli-')
      const initRes = await runCli(
        ['project', 'init', 'Yaml Exec App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: appDir },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Static-only run without --url or --serve
      const staticRes = await runCli(['project', 'qa', 'walkthrough', '--dir', appDir, '--json'], { cwd: appDir })
      expect(staticRes.exitCode).toBe(EXIT_CODES.OK)
      const staticData = JSON.parse(staticRes.stdout).data as {
        journeys: Array<{ id: string; status: string; detail: string }>
      }
      const staticCore = staticData.journeys.find((j) => j.id === 'core-tool-journey')
      expect(staticCore?.status).toBe('passed')
      expect(staticCore?.detail).toBe(
        'AppGraph nodes verified (static-only; pass --serve or --url to execute steps)',
      )

      // Live run where / has 0 <h1> tags -> YAML visit step MUST fail!
      const server = createServer((req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (u.pathname === '/api/tool/analyze') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(makeValidHtml({ title: 'No H1 Page', canonical: 'http://127.0.0.1/', h1Count: 0 }))
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      try {
        const liveRes = await runCli(
          ['project', 'qa', 'walkthrough', '--dir', appDir, '--url', baseUrl, '--json'],
          { cwd: appDir },
        )
        expect(liveRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const liveEnv = JSON.parse(liveRes.stdout) as {
          error?: { reason: string }
          data: { journeys: Array<{ id: string; status: string; detail: string }> }
        }
        const liveCore = liveEnv.data.journeys.find((j) => j.id === 'core-tool-journey')
        expect(liveCore?.status).toBe('failed')
        expect(liveCore?.detail).toContain('expected h1_count=1, got 0')
        expect(liveEnv.error?.reason).toContain('core-tool-journey')
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })
  })

  describe('4. Auto-run tests/business.mjs with --serve and --skip-business-journey opt-out', () => {
    it('exposes --skip-business-journey in argv parser and schema, auto-runs tests/business.mjs with --serve, and respects opt-out', async () => {
      expect(parseArgv(['qa', 'walkthrough', '--serve', '--skip-business-journey']).flags['skip-business-journey']).toBe(true)

      const schemaRes = await runCli(['schema', 'project qa walkthrough', '--json'])
      expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
      const schemaProps = JSON.parse(schemaRes.stdout).data.command.inputSchema.properties as Record<string, unknown>
      expect(schemaProps).toHaveProperty('skip-business-journey')

      const projectDir = makeTempDir('aisaas-auto-biz-')
      const initRes = await runCli(
        ['project', 'init', 'Auto Biz Demo', '--template', 'tool-first', '--dir', projectDir, '--json'],
        { cwd: projectDir },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Replace tests/business.mjs with a lightweight non-playwright script that proves execution
      const markerPath = join(projectDir, 'biz-ran.marker')
      writeFileSync(
        join(projectDir, 'tests', 'business.mjs'),
        `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(markerPath)}, process.env.AISAAS_JOURNEY_URL || 'ran', 'utf8')
console.log(JSON.stringify({ steps: [{ id: 'auto_smoke', passed: true }] }))
`,
        'utf8',
      )

      const htmlDoc = makeValidHtml({ title: 'Auto Biz Demo', canonical: 'http://127.0.0.1/' })
      const fakeWrangler = join(projectDir, 'fake-wrangler.mjs')
      writeFileSync(
        fakeWrangler,
        `#!${process.execPath}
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
    res.end(${JSON.stringify(htmlDoc)})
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

        // 1. With --skip-business-journey -> does NOT execute tests/business.mjs
        const skipRes = await runCli([
          'project', 'qa',
          'walkthrough',
          '--dir',
          projectDir,
          '--serve',
          '--no-build',
          '--skip-business-journey',
          '--json',
        ])
        expect(skipRes.exitCode).toBe(EXIT_CODES.OK)
        expect(existsSync(markerPath)).toBe(false)
        const skipJourneys = JSON.parse(skipRes.stdout).data.journeys as Array<{ id: string }>
        expect(skipJourneys.some((j) => j.id === 'business:auto_smoke')).toBe(false)

        // 2. Without --skip-business-journey -> AUTO-RUNS tests/business.mjs
        const autoRes = await runCli([
          'project', 'qa',
          'walkthrough',
          '--dir',
          projectDir,
          '--serve',
          '--no-build',
          '--json',
        ])
        expect(autoRes.exitCode).toBe(EXIT_CODES.OK)
        expect(existsSync(markerPath)).toBe(true)
        const autoJourneys = JSON.parse(autoRes.stdout).data.journeys as Array<{ id: string; status: string }>
        expect(autoJourneys.find((j) => j.id === 'business:auto_smoke')?.status).toBe('passed')
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
      }
    }, 15_000)
  })

  describe('5. Non-HTML machine & verification endpoint HTTP 200 checks (redirect: manual)', () => {
    it('discovers public machine/google*.html endpoints and fails immediately on HTTP 307 redirect', async () => {
      const appDir = makeTempDir('aisaas-machine-ep-')
      const initRes = await runCli(
        ['project', 'init', 'Verify File App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: appDir },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      mkdirSync(join(appDir, 'public', '.well-known', 'mcp'), { recursive: true })
      writeFileSync(join(appDir, 'public', 'google1234567890abcdef.html'), 'google-site-verification: google1234567890abcdef.html\n')
      writeFileSync(join(appDir, 'public', '.well-known', 'mcp', 'server-card.json'), '{"name":"demo"}\n')

      const discovered = discoverMachineAndVerificationEndpoints(appDir)
      expect(discovered).toEqual([
        '/.well-known/mcp/server-card.json',
        '/google1234567890abcdef.html',
        '/llms.txt',
        '/robots.txt',
        '/sitemap.xml',
      ])

      let googleStatus = 307
      const server = createServer((req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (u.pathname === '/google1234567890abcdef.html') {
          if (googleStatus === 307) {
            res.writeHead(307, { Location: '/google1234567890abcdef' })
            res.end()
          } else {
            res.writeHead(200, { 'content-type': 'text/html' })
            res.end('google-site-verification: google1234567890abcdef.html')
          }
          return
        }
        if (u.pathname === '/api/tool/analyze') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{"ok":true}')
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(makeValidHtml({ title: 'Verify File App', canonical: 'http://127.0.0.1/' }))
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      try {
        // Direct check fails on 307 redirect (must NOT follow redirect!)
        const directFail = await checkMachineAndVerificationEndpoints(baseUrl, discovered)
        expect(directFail.passed).toBe(false)
        const gCheck = directFail.checks.find((c) => c.path === '/google1234567890abcdef.html')
        expect(gCheck?.passed).toBe(false)
        expect(gCheck?.status).toBe(307)
        expect(gCheck?.message).toContain('307 redirect')

        // End-to-end CLI qa walkthrough fails on 307 and logs concise detail to logs.jsonl
        const cliFail = await runCli(['project', 'qa', 'walkthrough', '--dir', appDir, '--url', baseUrl, '--json'], { cwd: appDir })
        expect(cliFail.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const failEnv = JSON.parse(cliFail.stdout) as {
          error?: { reason: string }
          data: {
            journeys: Array<{ id: string; status: string; detail: string }>
            machine_endpoint_checks?: Array<{ path: string; status: number; passed: boolean }>
          }
        }
        const epJourney = failEnv.data.journeys.find((j) => j.id === 'machine-endpoints')
        expect(epJourney?.status).toBe('failed')
        expect(epJourney?.detail).toContain('/google1234567890abcdef.html')
        expect(epJourney?.detail).toContain('307')
        expect(failEnv.error?.reason).toContain('machine-endpoints')
        expect(failEnv.error?.reason).toContain('307')

        // Verify .aisaas/state/logs.jsonl captured the detailed error summary
        const logsPath = join(appDir, '.aisaas', 'state', 'logs.jsonl')
        expect(existsSync(logsPath)).toBe(true)
        const logLines = readFileSync(logsPath, 'utf8').trim().split('\n')
        const lastLog = JSON.parse(logLines[logLines.length - 1]!) as { message: string; code: string }
        expect(lastLog.code).toBe('WALKTHROUGH_FAILED')
        expect(lastLog.message).toContain('machine-endpoints')
        expect(lastLog.message).toContain('307')
        expect(lastLog.message).not.toBe('Walkthrough checks failed or browser evidence missing.')

        // Now return HTTP 200 -> passes!
        googleStatus = 200
        const cliPass = await runCli(['project', 'qa', 'walkthrough', '--dir', appDir, '--url', baseUrl, '--json'], { cwd: appDir })
        expect(cliPass.exitCode).toBe(EXIT_CODES.OK)
        const passEp = (JSON.parse(cliPass.stdout).data.journeys as Array<{ id: string; status: string }>).find(
          (j) => j.id === 'machine-endpoints',
        )
        expect(passEp?.status).toBe('passed')
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })
  })

  describe('6. Placeholder OG guard (seo.no_placeholder_og)', () => {
    it('fails auditProjectSeoGeo, qa seo, and project verify when /preview-placeholder.svg is referenced in non-template app, but exempts templates/', async () => {
      // 1. Official templates/tool-first directory is exempted
      const tplReport = auditProjectSeoGeo(resolve(resolveTemplatesDir(), 'tool-first'))
      expect(tplReport.passed).toBe(true)
      const tplGuard = tplReport.checks.find((c) => c.id === 'seo.no_placeholder_og')
      expect(tplGuard?.passed).toBe(true)
      expect(tplGuard?.details?.skipped_template_dir).toBe(true)

      // 2. Freshly initialized app replaces placeholder OG with branded /og-image.svg and passes
      const appDir = makeTempDir('aisaas-no-placeholder-og-')
      const initRes = await runCli(
        ['project', 'init', 'Branded OG App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: appDir },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      const cleanReport = auditProjectSeoGeo(appDir)
      expect(cleanReport.passed).toBe(true)
      expect(cleanReport.checks.find((c) => c.id === 'seo.no_placeholder_og')?.passed).toBe(true)

      // 3. Reintroducing /preview-placeholder.svg in index.html fails seo.no_placeholder_og in auditProjectSeoGeo & project verify
      const indexPath = join(appDir, 'index.html')
      const origHtml = readFileSync(indexPath, 'utf8')
      writeFileSync(indexPath, origHtml.replace(/\/og-image\.svg/g, '/preview-placeholder.svg'), 'utf8')
      const failedIndexReport = auditProjectSeoGeo(appDir)
      expect(failedIndexReport.passed).toBe(false)
      const ogFail = failedIndexReport.checks.find((c) => c.id === 'seo.no_placeholder_og')
      expect(ogFail?.passed).toBe(false)
      expect(ogFail?.message).toContain('/preview-placeholder.svg')
      expect(ogFail?.message).toContain('1200x630')

      const verifyFail = await runCli(['project', 'verify', '--dir', appDir, '--json'], { cwd: appDir })
      expect(verifyFail.exitCode).toBe(EXIT_CODES.GATE_FAILED)

      // 4. Clean index.html, but server/index.ts references /preview-placeholder.svg -> also fails!
      writeFileSync(indexPath, origHtml, 'utf8')
      const serverPath = join(appDir, 'server', 'index.ts')
      const origServer = readFileSync(serverPath, 'utf8')
      writeFileSync(serverPath, `${origServer}\n// og fallback: /preview-placeholder.svg\n`, 'utf8')
      const failedServerReport = auditProjectSeoGeo(appDir)
      expect(failedServerReport.passed).toBe(false)
      const serverOgFail = failedServerReport.checks.find((c) => c.id === 'seo.no_placeholder_og')
      expect(serverOgFail?.passed).toBe(false)
      expect(serverOgFail?.details?.offending_files).toContain('server/index.ts')
    })
  })

  describe('7. Walkthrough PNG rotation (keep latest 3 runs) & R2 cap 8 with desktop/mobile interleaving', () => {
    it('rotateWalkthroughScreenshots keeps only the latest 3 timestamped runs and preserves non-timestamped files', () => {
      const dir = makeTempDir('aisaas-png-rotate-')
      const timestamps = [
        '2026-12-21T01-00-00-000Z',
        '2026-12-22T01-00-00-000Z',
        '2026-12-23T01-00-00-000Z',
        '2026-12-24T01-00-00-000Z',
        '2026-12-25T01-00-00-000Z',
      ]
      for (const ts of timestamps) {
        writeFileSync(join(dir, `walkthrough-${ts}.png`), 'png')
        writeFileSync(join(dir, `walkthrough-root-mobile-${ts}.png`), 'png')
        writeFileSync(join(dir, `walkthrough-pricing-${ts}.png`), 'png')
      }
      writeFileSync(join(dir, 'desktop-root.png'), 'keep-me')
      writeFileSync(join(dir, 'notes.txt'), 'keep-me')

      const res = rotateWalkthroughScreenshots(dir, 3)
      expect(res.kept_runs).toEqual([
        '2026-12-25T01-00-00-000Z',
        '2026-12-24T01-00-00-000Z',
        '2026-12-23T01-00-00-000Z',
      ])
      expect(res.deleted_files).toHaveLength(6)

      const remaining = readdirSync(dir).sort()
      expect(remaining).toContain('desktop-root.png')
      expect(remaining).toContain('notes.txt')
      expect(remaining.some((f) => f.includes('2026-12-21'))).toBe(false)
      expect(remaining.some((f) => f.includes('2026-12-22'))).toBe(false)
      expect(remaining.filter((f) => f.startsWith('walkthrough-'))).toHaveLength(9)
    })

    it('selectPriorityWalkthroughScreenshots defaults to cap 8 and interleaves desktop and mobile screenshots', () => {
      const makePage = (path: string, verdict: 'passed' | 'failed') => ({
        path,
        role: 'public' as const,
        url: `https://demo.test${path}`,
        status: 200,
        cls_score: 0,
        console_errors: [],
        page_errors: [],
        failed_requests: [],
        csp_violations: [],
        hidden_override_count: 0,
        hidden_override_selectors: [],
        horizontal_overflow_desktop: false,
        horizontal_overflow_mobile: false,
        desktop_overflow: false,
        mobile_overflow: false,
        screenshot_path: `/tmp/desktop-${path === '/' ? 'root' : path.slice(1)}.png`,
        mobile_screenshot_path: `/tmp/mobile-${path === '/' ? 'root' : path.slice(1)}.png`,
        verdict,
        failures: verdict === 'failed' ? ['overlap'] : [],
      })

      const mockEvidence: PlaywrightWalkthroughResult = {
        available: true,
        url: 'https://demo.test/',
        viewport: { width: 1280, height: 800 },
        verdict: 'failed',
        console_errors: [],
        page_errors: [],
        failed_requests: [],
        csp_violations: [],
        hidden_override_count: 0,
        hidden_override_selectors: [],
        cls_score: 0,
        horizontal_overflow_desktop: false,
        horizontal_overflow_mobile: false,
        desktop_overflow: false,
        mobile_overflow: false,
        screenshot_path: '/tmp/desktop-root.png',
        mobile_screenshot_path: '/tmp/mobile-root.png',
        screenshots: [],
        failures: ['overlap'],
        pages: [
          makePage('/', 'passed'),
          makePage('/pricing', 'failed'),
          makePage('/copilot', 'passed'),
          makePage('/about', 'passed'),
          makePage('/faq', 'passed'),
        ],
      }

      const picked = selectPriorityWalkthroughScreenshots(mockEvidence, undefined, () => true)
      expect(picked).toHaveLength(8)
      expect(picked).toEqual([
        '/tmp/desktop-pricing.png',
        '/tmp/mobile-pricing.png',
        '/tmp/desktop-root.png',
        '/tmp/mobile-root.png',
        '/tmp/desktop-copilot.png',
        '/tmp/mobile-copilot.png',
        '/tmp/desktop-about.png',
        '/tmp/mobile-about.png',
      ])
    })
  })
})
