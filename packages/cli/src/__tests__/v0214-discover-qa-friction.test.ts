import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { resolveTemplatesDir } from '../core/constants.js'
import { runCli, runPlaywrightWalkthrough } from '../index.js'
import {
  MAX_BATCH_SPY_URLS,
  MAX_SPY_BATCH_CONCURRENCY,
  normalizeAndDedupeSpyUrls,
  runCompetitorSpyBatch,
  type FetchLike,
} from '../services/discover/index.js'
import {
  DEFAULT_BEFORE_WAIT_MS,
  MAX_BEFORE_WAIT_MS,
  parseBeforeClickSelectors,
  parseBeforeWaitMs,
} from '../services/project/qa/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeSpyMockFetch(siteConfigs: Record<
  string,
  {
    fail?: string
    title?: string
    h1?: string
    htmlExtra?: string
    headers?: Record<string, string>
    adsTxt?: string
    robotsTxt?: string
    llmsTxt?: string
    sitemapXml?: string
    delayMs?: number
  }
>): { fetchImpl: FetchLike; activeCount: () => number; maxConcurrency: () => number } {
  let active = 0
  let peak = 0

  const fetchImpl: FetchLike = async (input) => {
    const raw = String(input)
    const parsed = new URL(raw)
    const host = parsed.hostname.toLowerCase()
    const cfg = siteConfigs[host]

    if (parsed.pathname === '/' || parsed.pathname === '') {
      active++
      if (active > peak) peak = active
      try {
        if (cfg?.delayMs) {
          await new Promise((r) => setTimeout(r, cfg.delayMs))
        }
        if (cfg?.fail) {
          throw new Error(cfg.fail)
        }
        const title = cfg?.title ?? `${host} Title`
        const h1 = cfg?.h1 ?? `${host} Heading`
        const html = `<!doctype html><html><head><title>${title}</title><link rel="canonical" href="https://${host}/" />${cfg?.htmlExtra ?? ''}</head><body><h1>${h1}</h1></body></html>`
        return new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html', ...(cfg?.headers ?? {}) },
        })
      } finally {
        active--
      }
    }

    if (cfg?.fail) {
      throw new Error(cfg.fail)
    }

    if (parsed.pathname === '/ads.txt') {
      return cfg?.adsTxt
        ? new Response(cfg.adsTxt, { status: 200 })
        : new Response('Not Found', { status: 404 })
    }
    if (parsed.pathname === '/robots.txt') {
      return cfg?.robotsTxt
        ? new Response(cfg.robotsTxt, { status: 200 })
        : new Response('Not Found', { status: 404 })
    }
    if (parsed.pathname === '/llms.txt') {
      return cfg?.llmsTxt
        ? new Response(cfg.llmsTxt, { status: 200 })
        : new Response('Not Found', { status: 404 })
    }
    if (parsed.pathname === '/sitemap.xml') {
      return cfg?.sitemapXml
        ? new Response(cfg.sitemapXml, { status: 200 })
        : new Response('Not Found', { status: 404 })
    }
    return new Response('Not Found', { status: 404 })
  }

  return {
    fetchImpl,
    activeCount: () => active,
    maxConcurrency: () => peak,
  }
}

describe('v0.2.14 Feature 3A: discover.spy batch mode (--urls)', () => {
  it('exposes --urls and --concurrency in discover.spy schema', async () => {
    const res = await runCli(['schema', 'discover', 'spy', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const spec = JSON.parse(res.stdout).data.command
    expect(spec.inputSchema.properties).toHaveProperty('url')
    expect(spec.inputSchema.properties).toHaveProperty('urls')
    expect(spec.inputSchema.properties).toHaveProperty('concurrency')
    expect(spec.inputSchema.required).toBeUndefined()
    expect(spec.outputSchema.properties).toHaveProperty('batch')
    expect(spec.outputSchema.properties).toHaveProperty('results')
    expect(spec.outputSchema.properties).toHaveProperty('comparison')
  })

  it('preserves 100% backward-compatible single-URL shape with --url', async () => {
    const mock = makeSpyMockFetch({
      'alpha.example': {
        title: 'Alpha Tool',
        h1: 'Alpha H1',
        headers: { server: 'cloudflare', 'cf-ray': '123' },
        htmlExtra:
          '<script src="https://cdn.paddle.com/paddle.js"></script><script type="application/ld+json">{"@type":"WebApplication"}</script><a href="/pricing">Pricing</a>',
        robotsTxt: 'User-agent: *\nAllow: /\n',
      },
    })
    vi.stubGlobal('fetch', mock.fetchImpl)

    const res = await runCli(['discover', 'spy', '--url', 'alpha.example', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = JSON.parse(res.stdout)
    expect(env.ok).toBe(true)
    expect(env.data.batch).toBeUndefined()
    expect(env.data.url).toBe('https://alpha.example')
    expect(env.data.origin).toBe('https://alpha.example')
    expect(env.data.http_status).toBe(200)
    expect(env.data.title).toBe('Alpha Tool')
    expect(env.data.h1).toBe('Alpha H1')
    expect(env.data.monetization).toContain('Paddle')
    expect(env.data.tech_stack).toContain('Cloudflare')
    expect(env.data.seo_geo.has_pricing_link).toBe(true)
    expect(env.data.seo_geo.jsonld_types).toContain('WebApplication')
  })

  it('normalizes, deduplicates, and executes batch --urls with structured comparison', async () => {
    expect(
      normalizeAndDedupeSpyUrls([
        'alpha.example',
        'https://alpha.example',
        'https://ALPHA.example/',
        'https://beta.example',
        'https://beta.example/pricing',
      ]),
    ).toEqual(['https://alpha.example', 'https://beta.example', 'https://beta.example/pricing'])

    const mock = makeSpyMockFetch({
      'alpha.example': {
        title: 'Alpha SaaS',
        h1: 'Alpha',
        headers: { server: 'cloudflare', 'cf-ray': '1' },
        htmlExtra:
          '<script src="https://cdn.paddle.com/paddle.js"></script><script type="application/ld+json">{"@type":"FAQPage"}</script><a href="/pricing">Pricing</a>',
        robotsTxt: 'User-agent: *\nAllow: /\n',
        llmsTxt: '# Alpha LLMs guide with enough text to pass threshold',
        sitemapXml: '<urlset><url><loc>https://alpha.example/</loc></url><url><loc>https://alpha.example/a</loc></url></urlset>',
      },
      'beta.example': {
        title: 'Beta Tool',
        h1: 'Beta',
        headers: { server: 'cloudflare', 'x-vercel-id': 'v1' },
        htmlExtra: '<script src="https://js.stripe.com/v3/"></script><meta name="generator" content="Astro" />',
        adsTxt: 'google.com, pub-999, DIRECT, f08c47fec0942fa0\n',
        robotsTxt: 'User-agent: *\nAllow: /\n',
      },
    })
    vi.stubGlobal('fetch', mock.fetchImpl)

    // Supports comma + whitespace + newline separation and deduplication
    const res = await runCli([
      'discover',
      'spy',
      '--urls',
      'alpha.example, https://ALPHA.example/\nbeta.example',
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = JSON.parse(res.stdout)
    expect(env.ok).toBe(true)
    expect(env.notices).toEqual([])
    expect(env.data.batch).toBe(true)
    expect(env.data.total).toBe(2)
    expect(env.data.succeeded).toBe(2)
    expect(env.data.failed).toBe(0)
    expect(env.data.results).toHaveLength(2)
    expect(env.data.results[0]).toMatchObject({
      url: 'https://alpha.example',
      ok: true,
      error: null,
    })
    expect(env.data.results[1]).toMatchObject({
      url: 'https://beta.example',
      ok: true,
      error: null,
    })
    expect(env.data.comparison.titles).toHaveLength(2)
    expect(env.data.comparison.tech_signals).toMatchObject({
      Cloudflare: 2,
      Vercel: 1,
      Astro: 1,
    })
    expect(env.data.comparison.monetization_signals).toMatchObject({
      Paddle: 1,
      Stripe: 1,
      'Google AdSense (ads.txt)': 1,
    })
    expect(env.data.comparison.seo_geo_coverage).toMatchObject({
      has_robots_txt: 2,
      has_llms_txt: 1,
      has_sitemap_xml: 1,
      has_pricing_link: 1,
      avg_sitemap_url_count: 2,
    })
    expect(env.data.comparison.avg_title_length).toBeGreaterThan(0)
  })

  it('supports repeated --url flags as batch mode and caps concurrency at 5', async () => {
    const configs: Record<string, { delayMs: number; title: string }> = {}
    const urls: string[] = []
    for (let i = 1; i <= 7; i++) {
      configs[`site${i}.example`] = { delayMs: 25, title: `Site ${i}` }
      urls.push(`https://site${i}.example`)
    }
    const mock = makeSpyMockFetch(configs)
    vi.stubGlobal('fetch', mock.fetchImpl)

    // Repeated --url triggers batch mode
    const repRes = await runCli([
      'discover',
      'spy',
      '--url',
      'https://site1.example',
      '--url',
      'https://site2.example',
      '--json',
    ])
    expect(repRes.exitCode).toBe(EXIT_CODES.OK)
    const repEnv = JSON.parse(repRes.stdout)
    expect(repEnv.data.batch).toBe(true)
    expect(repEnv.data.total).toBe(2)

    // Concurrency clamped at MAX_SPY_BATCH_CONCURRENCY (5) even when 99 is requested
    const batch = await runCompetitorSpyBatch(urls, { concurrency: 99, fetchImpl: mock.fetchImpl })
    expect(batch.concurrency).toBe(MAX_SPY_BATCH_CONCURRENCY)
    expect(batch.succeeded).toBe(7)
    expect(mock.maxConcurrency()).toBeLessThanOrEqual(MAX_SPY_BATCH_CONCURRENCY)
  })

  it('succeeds on partial failure (1 fails, 2 succeed -> ok: true with notices) and fails when 0 succeed', async () => {
    const mock = makeSpyMockFetch({
      'good1.example': { title: 'Good 1', headers: { server: 'cloudflare' } },
      'bad.example': { fail: 'ECONNREFUSED' },
      'good2.example': { title: 'Good 2', headers: { server: 'vercel' } },
      'bad2.example': { fail: 'ETIMEDOUT' },
    })
    vi.stubGlobal('fetch', mock.fetchImpl)

    // Partial failure -> ok: true with notices listing failed URL
    const partialRes = await runCli([
      'discover',
      'spy',
      '--urls',
      'https://good1.example,https://bad.example,https://good2.example',
      '--json',
    ])
    expect(partialRes.exitCode).toBe(EXIT_CODES.OK)
    const partialEnv = JSON.parse(partialRes.stdout)
    expect(partialEnv.ok).toBe(true)
    expect(partialEnv.data.batch).toBe(true)
    expect(partialEnv.data.total).toBe(3)
    expect(partialEnv.data.succeeded).toBe(2)
    expect(partialEnv.data.failed).toBe(1)
    expect(partialEnv.data.results[1]).toMatchObject({
      url: 'https://bad.example',
      ok: false,
      data: null,
    })
    expect(partialEnv.data.results[1].error).toContain('ECONNREFUSED')
    expect(partialEnv.notices).toHaveLength(1)
    expect(partialEnv.notices[0]).toContain('https://bad.example')
    expect(partialEnv.data.comparison.titles).toHaveLength(2)

    // All fail -> non-zero error
    const allFailRes = await runCli([
      'discover',
      'spy',
      '--urls',
      'https://bad.example,https://bad2.example',
      '--json',
    ])
    expect(allFailRes.exitCode).toBe(EXIT_CODES.TIMEOUT)
    const allFailEnv = JSON.parse(allFailRes.stdout)
    expect(allFailEnv.ok).toBe(false)
    expect(allFailEnv.error.code).toBe('DISCOVER_SPY_BATCH_ALL_FAILED')
    expect(allFailEnv.data.failed).toBe(2)
    expect(allFailEnv.data.succeeded).toBe(0)
  })

  it('enforces max-cap guard of 10 unique URLs per batch and validates --concurrency', async () => {
    const elevenUrls = Array.from({ length: MAX_BATCH_SPY_URLS + 1 }, (_, i) => `https://site${i}.example`).join(',')
    const capRes = await runCli(['discover', 'spy', '--urls', elevenUrls, '--json'])
    expect(capRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const capEnv = JSON.parse(capRes.stdout)
    expect(capEnv.ok).toBe(false)
    expect(capEnv.error.code).toBe('SPY_BATCH_LIMIT_EXCEEDED')

    const badConcRes = await runCli([
      'discover',
      'spy',
      '--urls',
      'https://a.example,https://b.example',
      '--concurrency',
      '0',
      '--json',
    ])
    expect(badConcRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badConcRes.stdout).error.code).toBe('INVALID_CONCURRENCY')
  })
})

describe('v0.2.14 Feature 3B: qa.walkthrough --before-click & --before-wait-ms', () => {
  it('registers --before-click, --before-wait-ms, and before_click_actions in qa.walkthrough schema', async () => {
    const res = await runCli(['schema', 'project qa', 'walkthrough', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const spec = JSON.parse(res.stdout).data.command
    expect(spec.inputSchema.properties).toHaveProperty('before-click')
    expect(spec.inputSchema.properties).toHaveProperty('before-wait-ms')
    expect(spec.outputSchema.properties).toHaveProperty('before_click_actions')
  })

  it('parses comma-separated and repeatable --before-click selectors and clamps --before-wait-ms', () => {
    expect(parseBeforeClickSelectors(undefined)).toEqual([])
    expect(parseBeforeClickSelectors('#accept, .start-btn')).toEqual(['#accept', '.start-btn'])
    expect(parseBeforeClickSelectors(['#accept, button[data-pair="a,b"]', '.tab:is(.one, .two)'])).toEqual([
      '#accept',
      'button[data-pair="a,b"]',
      '.tab:is(.one, .two)',
    ])

    expect(parseBeforeWaitMs(undefined)).toBe(DEFAULT_BEFORE_WAIT_MS)
    expect(parseBeforeWaitMs('0')).toBe(0)
    expect(parseBeforeWaitMs('-100')).toBe(0)
    expect(parseBeforeWaitMs('750')).toBe(750)
    expect(parseBeforeWaitMs('99999')).toBe(MAX_BEFORE_WAIT_MS)
    expect(() => parseBeforeWaitMs('abc')).toThrow(/Invalid --before-wait-ms/)
  })

  it('executes --before-click after load/settle and BEFORE DOM assertions & screenshots, and handles missing selectors gracefully across routes', async () => {
    const screenshotDir = makeTempDir('aisaas-pw-before-click-')
    const timeline: string[] = []
    let currentPath = '/'

    const visibleSelectorsByRoute: Record<string, Set<string>> = {
      '/': new Set(['button.accept-cookies', '#run-demo']),
      '/pricing': new Set(['button.accept-cookies']),
    }

    const mockPage = {
      on() {},
      async addInitScript() {},
      async setViewportSize() {},
      async goto(url: string) {
        const parsed = new URL(url)
        currentPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : '/'
        timeline.push(`goto:${currentPath}`)
        return { status: () => 200 }
      },
      async waitForLoadState(state: string) {
        timeline.push(`waitForLoadState:${currentPath}:${state}`)
      },
      locator(selector: string) {
        const makeTarget = () => ({
          first: () => makeTarget(),
          async waitFor() {
            const exists = visibleSelectorsByRoute[currentPath]?.has(selector) ?? false
            if (!exists) {
              throw new Error(`Timeout waiting for ${selector}`)
            }
          },
          async click() {
            timeline.push(`click:${currentPath}:${selector}`)
          },
        })
        return makeTarget()
      },
      async waitForTimeout(ms: number) {
        timeline.push(`wait:${currentPath}:${ms}`)
      },
      async evaluate() {
        timeline.push(`evaluate:${currentPath}`)
        return 0
      },
      async screenshot(opts: { path: string }) {
        timeline.push(`screenshot:${currentPath}`)
        writeFileSync(opts.path, Buffer.from('fake-png'))
      },
      async content() {
        return '<html><head><link rel="icon" href="/favicon.svg" /></head><body></body></html>'
      },
      request: {
        async get() {
          return { status: () => 200 }
        },
      },
    }

    const mockModule = {
      chromium: {
        async launch() {
          return {
            async newContext() {
              return { async newPage() { return mockPage }, async close() {} }
            },
            async close() {},
          }
        },
      },
    }

    const result = await runPlaywrightWalkthrough({
      url: 'https://example.com/',
      screenshotDir,
      extraPaths: ['/', '/pricing'],
      beforeClick: 'button.accept-cookies, #run-demo',
      beforeWaitMs: 120,
      beforeClickTimeoutMs: 50,
      playwrightLoader: async () => mockModule,
    })

    expect(result.available).toBe(true)
    if (!result.available) return
    expect(result.verdict).toBe('passed')
    expect(result.before_click_actions).toHaveLength(4)
    expect(result.before_click_actions?.[0]).toMatchObject({
      route: '/',
      selector: 'button.accept-cookies',
      clicked: true,
    })
    expect(result.before_click_actions?.[1]).toMatchObject({
      route: '/',
      selector: '#run-demo',
      clicked: true,
    })
    expect(result.before_click_actions?.[2]).toMatchObject({
      route: '/pricing',
      selector: 'button.accept-cookies',
      clicked: true,
    })
    expect(result.before_click_actions?.[3]).toMatchObject({
      route: '/pricing',
      selector: '#run-demo',
      clicked: false,
    })
    expect(result.before_click_actions?.[3]?.reason).toContain('Timeout waiting for #run-demo')

    // Ordering check on '/': goto -> waitForLoadState -> clicks & waits -> evaluate -> screenshot
    const idxLoad = timeline.indexOf('waitForLoadState:/:networkidle')
    const idxClick1 = timeline.indexOf('click:/:button.accept-cookies')
    const idxWait1 = timeline.indexOf('wait:/:120')
    const idxClick2 = timeline.indexOf('click:/:#run-demo')
    const idxEval = timeline.indexOf('evaluate:/')
    const idxShot = timeline.indexOf('screenshot:/')
    expect(idxLoad).toBeGreaterThanOrEqual(0)
    expect(idxClick1).toBeGreaterThan(idxLoad)
    expect(idxWait1).toBeGreaterThan(idxClick1)
    expect(idxClick2).toBeGreaterThan(idxWait1)
    expect(idxEval).toBeGreaterThan(idxClick2)
    expect(idxShot).toBeGreaterThan(idxEval)
  })

  it('keeps default walkthrough output unchanged when --before-click is omitted', async () => {
    const screenshotDir = makeTempDir('aisaas-pw-no-before-click-')
    let locatorCalled = false
    const mockPage = {
      on() {},
      async goto() {
        return { status: () => 200 }
      },
      async waitForLoadState() {},
      locator() {
        locatorCalled = true
        return { async click() {} }
      },
      async evaluate() {
        return 0
      },
      async screenshot(opts: { path: string }) {
        writeFileSync(opts.path, Buffer.from('fake-png'))
      },
      async content() {
        return '<html><head><link rel="icon" href="/favicon.svg" /></head><body></body></html>'
      },
    }
    const mockModule = {
      chromium: {
        async launch() {
          return {
            async newContext() {
              return { async newPage() { return mockPage }, async close() {} }
            },
            async close() {},
          }
        },
      },
    }

    const result = await runPlaywrightWalkthrough({
      url: 'https://example.com/',
      screenshotDir,
      playwrightLoader: async () => mockModule,
    })
    expect(result.available).toBe(true)
    if (!result.available) return
    expect(result.verdict).toBe('passed')
    expect(locatorCalled).toBe(false)
    expect('before_click_actions' in result).toBe(false)
  })

  it('wires repeatable --before-click & --before-wait-ms end-to-end through qa walkthrough CLI with notices for unclicked selectors', async () => {
    const tempDir = makeTempDir('aisaas-cli-before-click-')
    const projectDir = join(resolveTemplatesDir(), 'tool-first')
    const screenshotDir = join(tempDir, 'shots')

    const mockPwPath = join(tempDir, 'mock-playwright.cjs')
    writeFileSync(
      mockPwPath,
      `const fs = require('node:fs');
module.exports = {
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
                async goto() { return { status: () => 200 }; },
                async waitForLoadState() {},
                locator(sel) {
                  const target = {
                    first() { return target; },
                    async waitFor() {
                      if (sel === '#missing-btn') throw new Error('element not found');
                    },
                    async click() {},
                  };
                  return target;
                },
                async waitForTimeout() {},
                async evaluate() { return 0; },
                async screenshot(opts) { fs.writeFileSync(opts.path, Buffer.from('png')); },
                async content() { return '<html><head><link rel="icon" href="/favicon.svg" /></head><body></body></html>'; },
              };
            },
            async close() {},
          };
        },
        async close() {},
      };
    },
  },
};
`,
      'utf8',
    )

    const words = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
    const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(
        `<!doctype html><html><head><link rel="icon" href="/favicon.svg" /><title>Click Demo Page</title><link rel="canonical" href="http://127.0.0.1/" /></head><body><h1>Click Demo</h1><p>${words}</p></body></html>`,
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
        '--screenshot-dir',
        screenshotDir,
        '--before-click',
        '#present-btn',
        '--before-click',
        '#missing-btn',
        '--before-wait-ms',
        '50',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(res.stdout)
      expect(env.ok).toBe(true)
      expect(env.data.before_click_actions).toHaveLength(2)
      expect(env.data.before_click_actions[0]).toMatchObject({
        route: '/',
        selector: '#present-btn',
        clicked: true,
      })
      expect(env.data.before_click_actions[1]).toMatchObject({
        route: '/',
        selector: '#missing-btn',
        clicked: false,
      })
      expect(env.data.browser_evidence.before_click_actions).toEqual(env.data.before_click_actions)
      expect(env.notices.some((n: string) => n.includes('#missing-btn'))).toBe(true)
    } finally {
      if (prevPw === undefined) delete process.env.AISAAS_PLAYWRIGHT_PATH
      else process.env.AISAAS_PLAYWRIGHT_PATH = prevPw
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})
