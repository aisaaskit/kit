import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  WALKTHROUGH_GOTO_TIMEOUT_MS,
  WALKTHROUGH_NETWORKIDLE_TIMEOUT_MS,
  evaluateVisualLayoutSnapshot,
  isExternalAnalyticsUrl,
  parseWalkthroughRoutes,
  runPlaywrightWalkthrough,
  type VisualLayoutDomSnapshot,
} from '../services/project/qa/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const FILLER_WORDS = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')

function makeValidHtml(opts: { title: string; canonical: string }): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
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

describe('v0.2.23 qa.walkthrough --routes scoping, speed caps, and visual DOM guards', () => {
  describe('1. --routes / --route route scoping', () => {
    it('normalizes, trims, deduplicates, and preserves order in parseWalkthroughRoutes', () => {
      expect(parseWalkthroughRoutes('/copilot,/pricing')).toEqual(['/copilot', '/pricing'])
      expect(parseWalkthroughRoutes('copilot, /pricing/ , /copilot')).toEqual(['/copilot', '/pricing'])
      expect(parseWalkthroughRoutes(['/copilot', 'pricing/', '/'])).toEqual(['/copilot', '/pricing', '/'])
      expect(parseWalkthroughRoutes(undefined)).toEqual([])
      expect(parseWalkthroughRoutes(' , ')).toEqual([])
    })

    it('exposes --routes, --route, selected_routes, and visual_layout_checks in qa.walkthrough schema', async () => {
      const schemaRes = await runCli(['schema', 'project qa walkthrough', '--json'])
      expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
      const parsed = JSON.parse(schemaRes.stdout) as {
        data: {
          command: {
            inputSchema: { properties: Record<string, unknown> }
            outputSchema: { properties: Record<string, unknown> }
          }
        }
      }
      expect(parsed.data.command.inputSchema.properties).toHaveProperty('routes')
      expect(parsed.data.command.inputSchema.properties).toHaveProperty('route')
      expect(parsed.data.command.outputSchema.properties).toHaveProperty('selected_routes')
      expect(parsed.data.command.outputSchema.properties).toHaveProperty('visual_layout_checks')
    })

    it('scopes runPlaywrightWalkthrough strictly to options.routes without auto-visiting /', async () => {
      const shotDir = makeTempDir('aisaas-v0223-routes-pw-')
      const visitedPaths: string[] = []
      const gotoOptions: Array<Record<string, unknown> | undefined> = []
      const waitStates: Array<{ state: string; opts?: Record<string, unknown> }> = []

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
                      async setViewportSize() {},
                      async goto(url: string, opts?: Record<string, unknown>) {
                        visitedPaths.push(new URL(url).pathname)
                        gotoOptions.push(opts)
                        return { status: () => 200 }
                      },
                      async waitForLoadState(state: string, opts?: Record<string, unknown>) {
                        waitStates.push({ state, opts })
                        // Simulate analytics/SSE keeping networkidle open — must be non-fatal
                        throw new Error('Timeout 3000ms exceeded waiting for networkidle')
                      },
                      async evaluate(fn: () => unknown) {
                        const src = fn.toString()
                        if (src.includes('__AISAAS_CLS__')) return 0.01
                        if (src.includes('hiddenOverrides')) {
                          return { overflow: false, cspViolations: [], hiddenOverrides: [] }
                        }
                        return { overflow: false, cspViolations: [] }
                      },
                      async content() {
                        return makeValidHtml({ title: 'Scoped Route', canonical: 'https://example.com/copilot' })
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

      const result = await runPlaywrightWalkthrough({
        url: 'https://example.com/',
        screenshotDir: shotDir,
        routes: ['copilot', '/pricing/'],
        extraPaths: ['/', '/about', '/faq'],
        mobileCheck: false,
        playwrightLoader: async () => mockPw,
      })

      expect(result.available).toBe(true)
      if (!result.available) return
      expect(result.verdict).toBe('passed')
      expect(result.selected_routes).toEqual(['/copilot', '/pricing'])
      expect(visitedPaths).toEqual(['/copilot', '/pricing'])
      expect(result.pages?.map((p) => p.path)).toEqual(['/copilot', '/pricing'])
      expect(result.url).toBe('https://example.com/copilot?utm_source=qa')

      // Verify bounded domcontentloaded + 3s networkidle settle
      expect(gotoOptions).toEqual([
        { waitUntil: 'domcontentloaded', timeout: WALKTHROUGH_GOTO_TIMEOUT_MS },
        { waitUntil: 'domcontentloaded', timeout: WALKTHROUGH_GOTO_TIMEOUT_MS },
      ])
      expect(waitStates).toEqual([
        { state: 'networkidle', opts: { timeout: WALKTHROUGH_NETWORKIDLE_TIMEOUT_MS } },
        { state: 'networkidle', opts: { timeout: WALKTHROUGH_NETWORKIDLE_TIMEOUT_MS } },
      ])
    })

    it('CLI qa walkthrough --routes /copilot,/pricing bypasses full-site --all-pages enumeration and emits selected_routes', async () => {
      const projectDir = makeTempDir('aisaas-v0223-wt-routes-')
      const initRes = await runCli(
        ['project', 'init', 'Scoped Routes Demo', '--template', 'tool-first', '--dir', projectDir, '--json'],
        { cwd: projectDir },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'copilot.astro'), '<h1>Copilot</h1>\n')
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'pricing.astro'), '<h1>Pricing</h1>\n')
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'about.astro'), '<h1>About</h1>\n')

      const visitedHttpPaths: string[] = []
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        visitedHttpPaths.push(pathname)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(
          makeValidHtml({
            title: `Page ${pathname}`,
            canonical: `http://127.0.0.1${pathname}`,
          }),
        )
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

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
        async goto(url) {
          evalIdx = 0;
          await fetch(url);
          return { status: () => 200 };
        },
        async waitForLoadState() {},
        async evaluate() { evalIdx++; return evalIdx === 1 ? 0.01 : { overflow: false, cspViolations: [], hiddenOverrides: [] }; },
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
          '--routes',
          'copilot, /pricing/',
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const payload = JSON.parse(res.stdout).data as {
          selected_routes?: string[]
          browser_evidence?: {
            available: boolean
            selected_routes?: string[]
            pages?: Array<{ path: string }>
          }
          journeys: Array<{ id: string; target_nodes: string[]; status: string }>
        }

        expect(payload.selected_routes).toEqual(['/copilot', '/pricing'])
        expect(payload.browser_evidence?.available).toBe(true)
        expect(payload.browser_evidence?.selected_routes).toEqual(['/copilot', '/pricing'])
        expect(payload.browser_evidence?.pages?.map((p) => p.path)).toEqual(['/copilot', '/pricing'])
        expect(visitedHttpPaths).not.toContain('/')
        expect(visitedHttpPaths).not.toContain('/about')
        expect(new Set(visitedHttpPaths)).toEqual(new Set(['/copilot', '/pricing']))

        const browserJourney = payload.journeys.find((j) => j.id === 'browser-walkthrough')
        expect(browserJourney?.target_nodes).toEqual(['page:/copilot', 'page:/pricing'])

        // Also test --route alias
        const aliasRes = await runCli([
          'project', 'qa',
          'walkthrough',
          '--dir',
          projectDir,
          '--url',
          baseUrl,
          '--route',
          '/copilot',
          '--json',
        ])
        expect(aliasRes.exitCode).toBe(EXIT_CODES.OK)
        const aliasPayload = JSON.parse(aliasRes.stdout).data as { selected_routes?: string[] }
        expect(aliasPayload.selected_routes).toEqual(['/copilot'])
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
        if (prevPw === undefined) delete process.env.AISAAS_PLAYWRIGHT_PATH
        else process.env.AISAAS_PLAYWRIGHT_PATH = prevPw
      }
    })
  })

  describe('2. External analytics short-circuiting prevents 30s stalls', () => {
    it('classifies third-party analytics URLs while preserving same-origin and font CDN URLs', () => {
      const origin = 'https://app.example.com'
      expect(isExternalAnalyticsUrl('https://www.google-analytics.com/g/collect?v=2', origin)).toBe(true)
      expect(isExternalAnalyticsUrl('https://www.googletagmanager.com/gtag/js?id=G-123', origin)).toBe(true)
      expect(isExternalAnalyticsUrl('https://static.cloudflareinsights.com/beacon.min.js', origin)).toBe(true)
      expect(isExternalAnalyticsUrl('https://us.i.posthog.com/e/', origin)).toBe(true)
      // Same-origin and font/stylesheet CDNs must NOT be blocked
      expect(isExternalAnalyticsUrl('https://app.example.com/api/chat', origin)).toBe(false)
      expect(isExternalAnalyticsUrl('https://fonts.googleapis.com/css2?family=Inter', origin)).toBe(false)
      expect(isExternalAnalyticsUrl('https://fonts.gstatic.com/s/inter/v13/font.woff2', origin)).toBe(false)
    })

    it('fulfills third-party analytics requests immediately in context.route without stalling', async () => {
      const shotDir = makeTempDir('aisaas-v0223-analytics-route-')
      const fulfilled: Array<{ url: string; status?: number; contentType?: string }> = []
      const continued: Array<{ url: string; qaHeader?: string }> = []
      let capturedHandler: ((route: any) => Promise<void> | void) | undefined

      const mockPw = {
        chromium: {
          async launch() {
            return {
              async newContext() {
                return {
                  async route(_pattern: string, handler: (route: any) => Promise<void> | void) {
                    capturedHandler = handler
                  },
                  async newPage() {
                    return {
                      on() {},
                      async addInitScript() {},
                      async goto() {
                        if (capturedHandler) {
                          for (const req of [
                            { url: 'https://example.com/api/health', resourceType: 'fetch' },
                            { url: 'https://www.googletagmanager.com/gtag/js?id=G-1', resourceType: 'script' },
                            { url: 'https://www.google-analytics.com/g/collect', resourceType: 'beacon' },
                            { url: 'https://fonts.googleapis.com/css2?family=Inter', resourceType: 'stylesheet' },
                          ]) {
                            await capturedHandler({
                              request: () => ({
                                url: () => req.url,
                                headers: () => ({}),
                                resourceType: () => req.resourceType,
                              }),
                              async fulfill(resp: { status?: number; contentType?: string }) {
                                fulfilled.push({ url: req.url, status: resp.status, contentType: resp.contentType })
                              },
                              async continue(overrides?: { headers?: Record<string, string> }) {
                                continued.push({ url: req.url, qaHeader: overrides?.headers?.['X-AISaaS-QA'] })
                              },
                            })
                          }
                        }
                        return { status: () => 200 }
                      },
                      async waitForLoadState() {},
                      async evaluate(fn: () => unknown) {
                        const src = fn.toString()
                        if (src.includes('__AISAAS_CLS__')) return 0
                        if (src.includes('hiddenOverrides')) {
                          return { overflow: false, cspViolations: [], hiddenOverrides: [] }
                        }
                        return undefined
                      },
                      async content() {
                        return makeValidHtml({ title: 'Fast', canonical: 'https://example.com/' })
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
      expect(fulfilled).toEqual([
        {
          url: 'https://www.googletagmanager.com/gtag/js?id=G-1',
          status: 200,
          contentType: 'application/javascript',
        },
        {
          url: 'https://www.google-analytics.com/g/collect',
          status: 204,
          contentType: undefined,
        },
      ])
      expect(continued).toEqual([
        { url: 'https://example.com/api/health', qaHeader: '1' },
        { url: 'https://fonts.googleapis.com/css2?family=Inter', qaHeader: undefined },
      ])
    })
  })

  describe('3. Pure visual & responsive DOM check evaluator (evaluateVisualLayoutSnapshot)', () => {
    it('detects horizontal page overflow and reports exact overflowing CSS selector & bounding box', () => {
      const snapshot: VisualLayoutDomSnapshot = {
        viewport: 'mobile',
        viewportWidth: 390,
        viewportHeight: 844,
        documentScrollWidth: 448,
        documentClientWidth: 390,
        overflowingElements: [
          {
            selector: 'div.pricing-table',
            rect: { left: 16, top: 240, right: 448, bottom: 520, width: 432, height: 280 },
            overflowPx: 58,
          },
        ],
      }

      const result = evaluateVisualLayoutSnapshot(snapshot)
      expect(result.passed).toBe(false)
      expect(result.horizontal_overflow).toBe(true)
      const overflowCheck = result.checks.find((c) => c.id === 'visual.horizontal_overflow')
      expect(overflowCheck?.passed).toBe(false)
      expect(overflowCheck?.selector).toBe('div.pricing-table')
      expect(overflowCheck?.message).toContain('div.pricing-table')
      expect(overflowCheck?.message).toContain('448px')
      expect(result.failures[0]).toContain('Mobile horizontal overflow')
    })

    it('detects clipped .agent-tool__pill overflowing .agent-tool__summary right edge on 390px mobile', () => {
      const snapshot: VisualLayoutDomSnapshot = {
        viewport: 'mobile',
        viewportWidth: 390,
        viewportHeight: 844,
        documentScrollWidth: 390,
        documentClientWidth: 390,
        hasAgentChat: true,
        agentToolChildren: [
          {
            summarySelector: 'summary.agent-tool__summary',
            summaryRect: { left: 16, top: 120, right: 374, bottom: 160, width: 358, height: 40 },
            childSelector: 'span.agent-tool__pill',
            childRect: { left: 328, top: 128, right: 416, bottom: 152, width: 88, height: 24 },
          },
        ],
      }

      const result = evaluateVisualLayoutSnapshot(snapshot)
      expect(result.passed).toBe(false)
      expect(result.horizontal_overflow).toBe(false)
      const clipCheck = result.checks.find((c) => c.id === 'visual.agent_tool_summary_clip')
      expect(clipCheck?.passed).toBe(false)
      expect(clipCheck?.selector).toBe('span.agent-tool__pill')
      expect(clipCheck?.message).toContain('span.agent-tool__pill')
      expect(clipCheck?.message).toContain('416px > 374px')
      expect(result.failures.some((f) => f.includes('span.agent-tool__pill'))).toBe(true)
    })

    it('detects mismatched aria-expanded vs visible [data-agent-outputs] drawer and broken toggle/close clicks', () => {
      const staleAriaSnapshot: VisualLayoutDomSnapshot = {
        viewport: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        documentClientWidth: 1280,
        hasAgentChat: true,
        agentOutputsToggle: {
          toggleSelector: '[data-agent-outputs-toggle]',
          drawerSelector: '[data-agent-outputs]',
          initialAriaExpanded: 'false',
          initialDrawerVisible: true,
          afterToggleClickAriaExpanded: 'false',
          afterToggleClickDrawerVisible: true,
          closeSelector: '[data-agent-outputs-close]',
          afterCloseClickAriaExpanded: 'false',
          afterCloseClickDrawerVisible: true,
          interactionTested: true,
        },
      }

      const result = evaluateVisualLayoutSnapshot(staleAriaSnapshot)
      expect(result.passed).toBe(false)
      const toggleCheck = result.checks.find((c) => c.id === 'visual.agent_outputs_drawer_toggle')
      expect(toggleCheck?.passed).toBe(false)
      expect(toggleCheck?.selector).toBe('[data-agent-outputs-toggle]')
      expect(toggleCheck?.message).toContain('aria-expanded="false"')
      expect(toggleCheck?.message).toContain('visible=true')
      expect(toggleCheck?.message).toContain('did not change')
      expect(toggleCheck?.message).toContain('did not close')
    })

    it('detects tiny or placeholder-clipped composer <textarea> in [data-agent-chat]', () => {
      const snapshot: VisualLayoutDomSnapshot = {
        viewport: 'mobile',
        viewportWidth: 390,
        viewportHeight: 844,
        documentScrollWidth: 390,
        documentClientWidth: 390,
        hasAgentChat: true,
        agentComposerTextareas: [
          {
            selector: 'textarea.agent-composer__input',
            clientHeight: 36,
            scrollHeight: 68,
            clientWidth: 320,
            scrollWidth: 340,
            isEmpty: true,
            hasPlaceholder: true,
            rect: { left: 16, top: 720, right: 336, bottom: 756, width: 320, height: 36 },
          },
        ],
      }

      const result = evaluateVisualLayoutSnapshot(snapshot)
      expect(result.passed).toBe(false)
      const taCheck = result.checks.find((c) => c.id === 'visual.agent_composer_textarea')
      expect(taCheck?.passed).toBe(false)
      expect(taCheck?.selector).toBe('textarea.agent-composer__input')
      expect(taCheck?.message).toContain('clientHeight=36px < 44px')
      expect(taCheck?.message).toContain('horizontal overflow')
      expect(taCheck?.message).toContain('placeholder clipped vertically')
    })

    it('passes cleanly when viewport, tool summary badges, outputs drawer toggle, and composer textarea are all valid', () => {
      const validSnapshot: VisualLayoutDomSnapshot = {
        viewport: 'mobile',
        viewportWidth: 390,
        viewportHeight: 844,
        documentScrollWidth: 390,
        documentClientWidth: 390,
        overflowingElements: [],
        hasAgentChat: true,
        agentToolChildren: [
          {
            summarySelector: 'summary.agent-tool__summary',
            summaryRect: { left: 16, top: 120, right: 374, bottom: 160, width: 358, height: 40 },
            childSelector: 'span.agent-tool__pill',
            childRect: { left: 300, top: 128, right: 370, bottom: 152, width: 70, height: 24 },
          },
        ],
        agentOutputsToggle: {
          toggleSelector: '[data-agent-outputs-toggle]',
          drawerSelector: '[data-agent-outputs]',
          initialAriaExpanded: 'false',
          initialDrawerVisible: false,
          afterToggleClickAriaExpanded: 'true',
          afterToggleClickDrawerVisible: true,
          closeSelector: '[data-agent-outputs-close]',
          afterCloseClickAriaExpanded: 'false',
          afterCloseClickDrawerVisible: false,
          interactionTested: true,
        },
        agentComposerTextareas: [
          {
            selector: 'textarea.agent-composer__input',
            clientHeight: 56,
            scrollHeight: 56,
            clientWidth: 340,
            scrollWidth: 340,
            isEmpty: true,
            hasPlaceholder: true,
            rect: { left: 16, top: 720, right: 356, bottom: 776, width: 340, height: 56 },
          },
        ],
      }

      const result = evaluateVisualLayoutSnapshot(validSnapshot)
      expect(result.passed).toBe(true)
      expect(result.horizontal_overflow).toBe(false)
      expect(result.failures).toEqual([])
      expect(result.checks).toHaveLength(4)
      expect(result.checks.every((c) => c.passed)).toBe(true)
    })

    it('surfaces visual_layout_checks and fails runPlaywrightWalkthrough when browser DOM snapshot reports a clipped pill', async () => {
      const shotDir = makeTempDir('aisaas-v0223-visual-pw-')
      const mockPw = {
        chromium: {
          async launch() {
            return {
              async newContext(opts?: Record<string, unknown>) {
                const isMobileCtx = Boolean(opts?.isMobile)
                return {
                  async route() {},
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
                        if (src.includes('__AISAAS_CLS__')) return 0.01
                        if (!isMobileCtx && src.includes('hiddenOverrides')) {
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
                              hasAgentChat: true,
                              agentToolChildren: [],
                              agentComposerTextareas: [
                                {
                                  selector: 'textarea.agent-composer__input',
                                  clientHeight: 56,
                                  scrollHeight: 56,
                                  clientWidth: 680,
                                  scrollWidth: 680,
                                  isEmpty: true,
                                  hasPlaceholder: true,
                                },
                              ],
                            },
                          }
                        }
                        if (isMobileCtx && src.includes('visualSnapshot')) {
                          return {
                            overflow: false,
                            cspViolations: [],
                            visualSnapshot: {
                              viewport: 'mobile',
                              viewportWidth: 390,
                              viewportHeight: 844,
                              documentScrollWidth: 390,
                              documentClientWidth: 390,
                              hasAgentChat: true,
                              agentToolChildren: [
                                {
                                  summarySelector: 'summary.agent-tool__summary',
                                  summaryRect: { left: 16, top: 120, right: 374, bottom: 160, width: 358, height: 40 },
                                  childSelector: 'span.agent-tool__pill',
                                  childRect: { left: 330, top: 128, right: 412, bottom: 152, width: 82, height: 24 },
                                },
                              ],
                            },
                          }
                        }
                        return undefined
                      },
                      async content() {
                        return makeValidHtml({ title: 'Copilot', canonical: 'https://example.com/copilot' })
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
        routes: ['/copilot'],
        screenshotDir: shotDir,
        mobileCheck: true,
        playwrightLoader: async () => mockPw,
      })

      expect(res.available).toBe(true)
      if (!res.available) return
      expect(res.verdict).toBe('failed')
      expect(res.selected_routes).toEqual(['/copilot'])
      expect(res.failures.some((f) => f.includes('span.agent-tool__pill'))).toBe(true)
      const failedVisualCheck = res.visual_layout_checks?.find(
        (c) => c.id === 'visual.agent_tool_summary_clip' && !c.passed,
      )
      expect(failedVisualCheck).toBeDefined()
      expect(failedVisualCheck?.viewport).toBe('mobile')
      expect(failedVisualCheck?.selector).toBe('span.agent-tool__pill')
    })
  })
})
