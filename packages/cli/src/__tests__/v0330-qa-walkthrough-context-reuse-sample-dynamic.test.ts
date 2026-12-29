import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseArgv } from '../core/argv.js'
import { CommandRegistry } from '../core/registry.js'
import {
  registerQaService,
  runPlaywrightWalkthrough,
  sampleDynamicAuditPages,
  type BrowserAuditPageTarget,
} from '../services/project/qa/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('v0.3.30 qa walkthrough: BrowserContext reuse & --sample-dynamic', () => {
  describe('1. sampleDynamicAuditPages route sampling', () => {
    it('reduces mapquizhq-style 26 pages to core static pages + 1 sample per dynamic family', () => {
      const mapquizPages: BrowserAuditPageTarget[] = [
        '/',
        '/about',
        '/blank-us-states-map',
        '/contact',
        '/games',
        '/games/daily-geo-challenge',
        '/games/daily-geo-challenge/play',
        '/games/europe-map-conquest',
        '/games/europe-map-conquest/play',
        '/games/us-capitals-blitz',
        '/games/us-capitals-blitz/play',
        '/games/us-states-map',
        '/games/us-states-map/play',
        '/games/world-flags-rush',
        '/games/world-flags-rush/play',
        '/guides/europe-map-strategy',
        '/guides/us-capitals-traps',
        '/guides/us-states-mnemonics',
        '/guides/world-flags-patterns',
        '/privacy',
        '/terms',
        '/tools',
        '/tools/europe-map-practice',
        '/tools/flag-lookup-tool',
        '/tools/us-capitals-flashcards',
        '/tools/us-states-map-practice',
      ].map((path) => ({ path, role: 'public' as const }))

      const res = sampleDynamicAuditPages(mapquizPages)
      const keptPaths = res.targets.map((t) => t.path)

      // 8 top-level static/core pages + 4 representative dynamic samples = 12 pages (down from 26)
      expect(keptPaths).toEqual([
        '/',
        '/about',
        '/blank-us-states-map',
        '/contact',
        '/games',
        '/games/daily-geo-challenge',
        '/games/daily-geo-challenge/play',
        '/guides/europe-map-strategy',
        '/privacy',
        '/terms',
        '/tools',
        '/tools/europe-map-practice',
      ])
      expect(res.omitted_paths).toHaveLength(14)
      expect(res.groups).toEqual([
        {
          pattern: '/games/:slug',
          sampled: ['/games/daily-geo-challenge'],
          total: 5,
          omitted: [
            '/games/europe-map-conquest',
            '/games/us-capitals-blitz',
            '/games/us-states-map',
            '/games/world-flags-rush',
          ],
        },
        {
          pattern: '/games/:slug/play',
          sampled: ['/games/daily-geo-challenge/play'],
          total: 5,
          omitted: [
            '/games/europe-map-conquest/play',
            '/games/us-capitals-blitz/play',
            '/games/us-states-map/play',
            '/games/world-flags-rush/play',
          ],
        },
        {
          pattern: '/guides/:slug',
          sampled: ['/guides/europe-map-strategy'],
          total: 4,
          omitted: [
            '/guides/us-capitals-traps',
            '/guides/us-states-mnemonics',
            '/guides/world-flags-patterns',
          ],
        },
        {
          pattern: '/tools/:slug',
          sampled: ['/tools/europe-map-practice'],
          total: 4,
          omitted: [
            '/tools/flag-lookup-tool',
            '/tools/us-capitals-flashcards',
            '/tools/us-states-map-practice',
          ],
        },
      ])
    })

    it('keeps all top-level conversion & auth pages intact on jsonldkit-style flat sites', () => {
      const jsonldPages: BrowserAuditPageTarget[] = [
        { path: '/', role: 'public' },
        { path: '/about', role: 'public' },
        { path: '/copilot', role: 'public' },
        { path: '/faq-schema-generator', role: 'public' },
        { path: '/hreflang-checker', role: 'public' },
        { path: '/llms-txt-validator', role: 'public' },
        { path: '/pricing', role: 'public' },
        { path: '/privacy', role: 'public' },
        { path: '/sitemap-validator', role: 'public' },
        { path: '/terms', role: 'public' },
        { path: '/account', role: 'auth' },
        { path: '/billing', role: 'auth' },
        { path: '/login', role: 'auth' },
      ]

      const res = sampleDynamicAuditPages(jsonldPages)
      expect(res.targets).toHaveLength(13)
      expect(res.groups).toHaveLength(0)
      expect(res.omitted_paths).toHaveLength(0)
    })

    it('respects explicit AppGraph dynamic_paths patterns and samplesPerPattern option', () => {
      const targets: BrowserAuditPageTarget[] = [
        { path: '/', role: 'public' },
        { path: '/pricing', role: 'public' },
        { path: '/docs/api/auth', role: 'public' },
        { path: '/docs/api/billing', role: 'public' },
        { path: '/docs/api/mcp', role: 'public' },
        { path: '/es/pricing', role: 'public' },
      ]

      const res = sampleDynamicAuditPages(targets, {
        dynamicPatterns: ['/docs/api/:endpoint'],
        samplesPerPattern: 2,
      })
      expect(res.targets.map((t) => t.path)).toEqual([
        '/',
        '/pricing',
        '/docs/api/auth',
        '/docs/api/billing',
        '/es/pricing',
      ])
      expect(res.groups).toEqual([
        {
          pattern: '/docs/api/:slug',
          sampled: ['/docs/api/auth', '/docs/api/billing'],
          total: 3,
          omitted: ['/docs/api/mcp'],
        },
      ])
      expect(res.omitted_paths).toEqual(['/docs/api/mcp'])
    })
  })

  describe('2. BrowserContext reuse & cookie/storage isolation across same-origin routes', () => {
    it('reuses single desktop, mobile, and zero-JS BrowserContexts across multiple same-origin routes and clears cookies/storage between routes', async () => {
      const shotDir = makeTempDir('aisaas-ctx-reuse-')
      const createdContexts: Array<{
        kind: 'desktop' | 'mobile' | 'zerojs'
        closed: boolean
        clearCookiesCalls: number
        addCookiesCalls: number
        storageClears: number
        visitedUrls: string[]
      }> = []

      const makeMockBrowser = () => ({
        async newContext(opts?: Record<string, unknown>) {
          const kind: 'desktop' | 'mobile' | 'zerojs' =
            opts?.javaScriptEnabled === false
              ? 'zerojs'
              : opts?.isMobile === true
                ? 'mobile'
                : 'desktop'
          const record = {
            kind,
            closed: false,
            clearCookiesCalls: 0,
            addCookiesCalls: 0,
            storageClears: 0,
            visitedUrls: [] as string[],
          }
          createdContexts.push(record)

          const page = {
            on() {},
            async addInitScript() {},
            async setViewportSize() {},
            async goto(url: string) {
              record.visitedUrls.push(url)
              return { status: () => 200 }
            },
            async waitForLoadState() {},
            async evaluate(fn: () => unknown) {
              const src = fn.toString()
              if (src.includes('localStorage') && src.includes('sessionStorage')) {
                record.storageClears += 1
                return undefined
              }
              if (src.includes('__AISAAS_CLS__')) {
                return { score: 0.01, sources: [] }
              }
              if (src.includes('hasSsrShell')) {
                return {
                  viewportWidth: 1280,
                  viewportHeight: 800,
                  documentScrollWidth: 1280,
                  documentClientWidth: 1280,
                  hasStylesheets: true,
                  headerExists: true,
                  headerHeight: 56,
                  headerOverflowPx: 0,
                  rawTextLength: 400,
                  styledElementCount: 25,
                  hasSsrShell: true,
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
                    overflowingElements: [],
                    interactiveElements: [],
                    textClipElements: [],
                  },
                }
              }
              return {
                overflow: false,
                cspViolations: [],
                hiddenOverrides: [],
                visualSnapshot: {
                  viewport: kind === 'mobile' ? 'mobile' : 'desktop',
                  viewportWidth: kind === 'mobile' ? 390 : 1280,
                  viewportHeight: kind === 'mobile' ? 844 : 800,
                  documentScrollWidth: kind === 'mobile' ? 390 : 1280,
                  documentClientWidth: kind === 'mobile' ? 390 : 1280,
                  overflowingElements: [],
                  interactiveElements: [],
                  textClipElements: [],
                  images: [],
                  contrastElements: [],
                },
              }
            },
            async screenshot(optsArg: { path: string }) {
              writeFileSync(optsArg.path, 'png')
            },
            async content() {
              return '<html><head><link rel="icon" href="/favicon.svg"></head><body>ok</body></html>'
            },
          }

          return {
            async route() {},
            async addCookies() {
              record.addCookiesCalls += 1
            },
            async clearCookies() {
              record.clearCookiesCalls += 1
            },
            async newPage() {
              return page
            },
            async close() {
              record.closed = true
            },
          }
        },
        async close() {},
      })

      const result = await runPlaywrightWalkthrough({
        url: 'http://127.0.0.1:8787/',
        screenshotDir: shotDir,
        mobileCheck: true,
        zeroJsCheck: true,
        authCookie: 'aisaas_session=tok_test_123',
        routes: ['/', '/pricing', '/games/daily-geo-challenge', '/tools/flag-lookup-tool'],
        emptyHeroProbe: false,
        playwrightLoader: async () => ({
          chromium: {
            launch: async () => makeMockBrowser(),
          },
        }),
      })

      expect(result.available).toBe(true)
      if (!result.available) return
      expect(result.verdict).toBe('passed')
      expect(result.pages).toHaveLength(4)

      // Exactly 1 desktop + 1 mobile + 1 zero-JS context created across all 4 routes (NOT 4x mobile + 4x zero-JS)
      const desktopCtxs = createdContexts.filter((c) => c.kind === 'desktop')
      const mobileCtxs = createdContexts.filter((c) => c.kind === 'mobile')
      const zeroJsCtxs = createdContexts.filter((c) => c.kind === 'zerojs')
      expect(desktopCtxs).toHaveLength(1)
      expect(mobileCtxs).toHaveLength(1)
      expect(zeroJsCtxs).toHaveLength(1)

      // All 4 routes visited on each reused context
      expect(desktopCtxs[0]!.visitedUrls).toHaveLength(4)
      expect(mobileCtxs[0]!.visitedUrls).toHaveLength(4)
      expect(zeroJsCtxs[0]!.visitedUrls).toHaveLength(4)

      // Cookies cleared and authCookie re-applied on the 3 subsequent routes (4 routes - 1 initial = 3)
      expect(desktopCtxs[0]!.clearCookiesCalls).toBe(3)
      expect(desktopCtxs[0]!.addCookiesCalls).toBe(4) // 1 initial + 3 re-applied
      expect(desktopCtxs[0]!.storageClears).toBe(3)

      expect(mobileCtxs[0]!.clearCookiesCalls).toBe(3)
      expect(mobileCtxs[0]!.addCookiesCalls).toBe(4)
      expect(mobileCtxs[0]!.storageClears).toBe(3)

      expect(zeroJsCtxs[0]!.clearCookiesCalls).toBe(3)
      expect(zeroJsCtxs[0]!.addCookiesCalls).toBe(4)
      expect(zeroJsCtxs[0]!.storageClears).toBe(0) // JS disabled on zero-JS context

      // All contexts closed cleanly in finally
      expect(desktopCtxs[0]!.closed).toBe(true)
      expect(mobileCtxs[0]!.closed).toBe(true)
      expect(zeroJsCtxs[0]!.closed).toBe(true)
    })
  })

  describe('3. CLI argv & QA_WALKTHROUGH_SPEC contract', () => {
    it('parses --sample-dynamic as a boolean flag and exposes it in qa.walkthrough schema', () => {
      const parsed = parseArgv([
        'qa',
        'walkthrough',
        '--serve',
        '--browser',
        '--all-pages',
        '--sample-dynamic',
        '--json',
      ])
      expect(parsed.flags['sample-dynamic']).toBe(true)
      expect(parsed.flags['all-pages']).toBe(true)

      const registry = new CommandRegistry()
      registerQaService(registry)
      const spec = registry.getById('project.qa.walkthrough')?.spec
      expect(spec).toBeDefined()
      const inputProps = spec?.inputSchema.properties as Record<string, unknown> | undefined
      const outputProps = spec?.outputSchema.properties as Record<string, unknown> | undefined
      expect(inputProps?.['sample-dynamic']).toMatchObject({
        type: 'boolean',
      })
      expect(outputProps?.sampled_dynamic).toMatchObject({
        type: 'boolean',
      })
      expect(outputProps?.sampled_dynamic_patterns).toBeDefined()
      expect(outputProps?.omitted_dynamic_sample_paths).toBeDefined()
    })

    it('creates a valid multi-page fixture and verifies sampleDynamicAuditPages with real directory structure', () => {
      const dir = makeTempDir('aisaas-sample-dyn-fixture-')
      mkdirSync(join(dir, 'web', 'src', 'pages'), { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture' }))
      const targets: BrowserAuditPageTarget[] = [
        { path: '/', role: 'public' },
        { path: '/games/a', role: 'public' },
        { path: '/games/b', role: 'public' },
        { path: '/games/c', role: 'public' },
      ]
      const sampled = sampleDynamicAuditPages(targets)
      expect(sampled.targets.map((t) => t.path)).toEqual(['/', '/games/a'])
      expect(sampled.omitted_paths).toEqual(['/games/b', '/games/c'])
    })
  })
})
