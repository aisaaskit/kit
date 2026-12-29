import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../index.js'
import {
  WALKTHROUGH_GOTO_TIMEOUT_MS,
  checkMachineAndVerificationEndpoints,
  evaluateVisualLayoutSnapshot,
  runPlaywrightWalkthrough,
} from '../services/project/qa/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('TK-85a901a55bdb: qa walkthrough / qa seo transient retries, --timeout-ms & contrast precision', () => {
  it('1. visual.low_contrast formats contrast_ratio to 2 decimal places without self-contradictory 4.5:1 (< 4.5:1)', () => {
    // Chaoschemy real-world case: rgb(8, 126, 106) on rgb(237, 245, 238) => ratio ~4.49617 (< 4.5)
    const result = evaluateVisualLayoutSnapshot({
      viewport: 'desktop',
      viewportWidth: 1280,
      viewportHeight: 800,
      documentScrollWidth: 1280,
      documentClientWidth: 1280,
      contrastElements: [
        {
          selector: 'a',
          text: 'Potion Sort',
          color: 'rgb(8, 126, 106)',
          backgroundColor: 'rgb(237, 245, 238)',
          fontSizePx: 14,
          fontWeight: 500,
        },
      ],
    })

    expect(result.passed).toBe(false)
    const contrastCheck = result.checks.find((c) => c.id === 'visual.low_contrast')
    expect(contrastCheck).toBeDefined()
    expect(contrastCheck?.passed).toBe(false)
    expect(contrastCheck?.message).toContain('4.49:1 (< 4.5:1')
    expect(contrastCheck?.message).not.toContain('4.5:1 (< 4.5:1')
    const violations = contrastCheck?.details?.violations as Array<{ contrast_ratio: number }> | undefined
    expect(violations?.[0]?.contrast_ratio).toBe(4.49)
  })

  it('2. checkMachineAndVerificationEndpoints retries transient ECONNRESET and 5xx up to 2 times and does not retry 404', async () => {
    const attempts = new Map<string, number>()
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const pathname = new URL(url).pathname
      const n = (attempts.get(pathname) ?? 0) + 1
      attempts.set(pathname, n)

      if (pathname === '/llms.txt') {
        if (n <= 2) {
          const err = new Error('read ECONNRESET') as Error & { code?: string }
          err.code = 'ECONNRESET'
          throw err
        }
        return new Response('# Example\n', {
          status: 200,
          headers: { 'content-type': 'text/markdown; charset=utf-8' },
        })
      }

      if (pathname === '/robots.txt') {
        if (n === 1) {
          return new Response('Bad Gateway', { status: 502 })
        }
        return new Response('User-agent: *\nAllow: /\n', {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        })
      }

      if (pathname === '/missing.txt') {
        return new Response('Not Found', { status: 404 })
      }

      return new Response('ok', { status: 200 })
    }) as unknown as typeof fetch

    const report = await checkMachineAndVerificationEndpoints(
      'https://example.com',
      ['/llms.txt', '/robots.txt', '/missing.txt'],
      mockFetch,
    )

    expect(attempts.get('/llms.txt')).toBe(3)
    expect(attempts.get('/robots.txt')).toBe(2)
    expect(attempts.get('/missing.txt')).toBe(1)
    expect(report.checks.find((c) => c.path === '/llms.txt')?.passed).toBe(true)
    expect(report.checks.find((c) => c.path === '/robots.txt')?.passed).toBe(true)
    expect(report.checks.find((c) => c.path === '/missing.txt')?.passed).toBe(false)
  })

  it('3. runPlaywrightWalkthrough defaults page.goto timeout to 25000ms, honors timeoutMs, and retries transient goto Timeout/ECONNRESET', async () => {
    expect(WALKTHROUGH_GOTO_TIMEOUT_MS).toBe(25000)

    const dir = makeTempDir('aisaas-goto-retry-')
    let desktopGotoCalls = 0
    const gotoTimeouts: number[] = []

    const fakePage = {
      on: vi.fn(),
      addInitScript: vi.fn(async () => {}),
      setViewportSize: vi.fn(async () => {}),
      goto: vi.fn(async (_url: string, opts?: { timeout?: number }) => {
        desktopGotoCalls += 1
        if (typeof opts?.timeout === 'number') {
          gotoTimeouts.push(opts.timeout)
        }
        if (desktopGotoCalls === 1) {
          throw new Error('page.goto: Timeout 25000ms exceeded.')
        }
        if (desktopGotoCalls === 2) {
          const err = new Error('net::ERR_CONNECTION_RESET') as Error & { code?: string }
          err.code = 'ECONNRESET'
          throw err
        }
        return { status: () => 200 }
      }),
      waitForLoadState: vi.fn(async () => {}),
      evaluate: vi.fn(async () => ({
        score: 0,
        sources: [],
        overflow: false,
        cspViolations: [],
        hiddenOverrides: [],
        visualSnapshot: {
          viewport: 'desktop',
          viewportWidth: 1280,
          viewportHeight: 800,
          documentScrollWidth: 1280,
          documentClientWidth: 1280,
        },
      })),
      screenshot: vi.fn(async () => {}),
    }

    const fakeContext = {
      route: vi.fn(async () => {}),
      newPage: vi.fn(async () => fakePage),
      close: vi.fn(async () => {}),
    }

    const fakeBrowser = {
      newContext: vi.fn(async () => fakeContext),
      close: vi.fn(async () => {}),
    }

    const res = await runPlaywrightWalkthrough({
      url: 'https://example.com',
      screenshotDir: dir,
      mobileCheck: false,
      zeroJsCheck: false,
      timeoutMs: 30000,
      playwrightLoader: async () => ({
        chromium: {
          launch: async () => fakeBrowser,
        },
      }),
    })

    expect(res.available).toBe(true)
    if (res.available) {
      expect(res.verdict).toBe('passed')
    }
    expect(desktopGotoCalls).toBe(3)
    expect(gotoTimeouts).toEqual([30000, 30000, 30000])
  })

  it('4. qa walkthrough live-smoke retries transient ECONNRESET and accepts --timeout-ms', async () => {
    const dir = makeTempDir('aisaas-walkthrough-smoke-retry-')

    const goodHtml = [
      '<!doctype html>',
      '<html lang="en"><head>',
      '<title>Retry Demo Site — Fast Tool</title>',
      '<meta name="description" content="A fast reliable tool for testing transient network retries in qa walkthrough live smoke." />',
      '<link rel="canonical" href="https://retry-demo.example.com/" />',
      '</head><body><h1>Retry Demo</h1><p>' + 'word '.repeat(120) + '</p></body></html>',
    ].join('')

    let rootCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const pathname = new URL(url).pathname
      if (pathname === '/') {
        rootCalls += 1
        if (rootCalls <= 2) {
          const err = new Error('fetch failed') as Error & { cause?: { code?: string; message?: string } }
          err.cause = { code: 'ECONNRESET', message: 'TLS handshake reset' }
          throw err
        }
        return new Response(goodHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      }
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })
    })

    const runRes = await runCli(
      ['project', 'qa', 'walkthrough', '--url', 'https://retry-demo.example.com', '--timeout-ms', '25000', '--json'],
      { cwd: dir },
    )

    const parsed = JSON.parse(runRes.stdout) as {
      ok: boolean
      data?: { journeys?: Array<{ id: string; status: string; detail: string }> }
    }
    const liveSmoke = parsed.data?.journeys?.find((j) => j.id === 'live-smoke')
    expect(rootCalls).toBe(3)
    expect(liveSmoke?.status).toBe('passed')
    expect(runRes.exitCode).toBe(0)
  })

  it('5. qa seo --url retries transient /robots.txt & /llms.txt errors and distinguishes transient probe failure from genuine 404/empty', async () => {
    const goodHtml = [
      '<!doctype html>',
      '<html lang="en"><head>',
      '<title>SEO Probe Retry Test</title>',
      '<meta name="description" content="Testing transient probe error classification in qa seo live mode." />',
      '<meta name="robots" content="index, follow, max-image-preview:large" />',
      '<meta property="og:image" content="https://seo-retry.example.com/og.png" />',
      '<meta name="twitter:image" content="https://seo-retry.example.com/og.png" />',
      '<link rel="canonical" href="https://seo-retry.example.com/" />',
      '</head><body><main><h1>SEO Retry</h1><div class="geo-capsule">Short answer: retries prevent false alerts.</div><p>' +
        'content '.repeat(120) +
        '</p></main></body></html>',
    ].join('')

    // Case A: /robots.txt fails persistently with ECONNRESET (after retries) while /llms.txt is genuine 404
    const callsA = new Map<string, number>()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const pathname = new URL(url).pathname
      callsA.set(pathname, (callsA.get(pathname) ?? 0) + 1)

      if (pathname === '/') {
        return new Response(goodHtml, { status: 200, headers: { 'content-type': 'text/html' } })
      }
      if (pathname === '/robots.txt') {
        const err = new Error('read ECONNRESET') as Error & { code?: string }
        err.code = 'ECONNRESET'
        throw err
      }
      if (pathname === '/llms.txt') {
        return new Response('Not Found', { status: 404 })
      }
      if (pathname === '/sitemap.xml') {
        return new Response('Service Unavailable', { status: 503 })
      }
      return new Response('Not Found', { status: 404 })
    })

    const resA = await runCli(['project', 'qa', 'seo', '--url', 'https://seo-retry.example.com/', '--json'], {
      cwd: process.cwd(),
    })

    expect(resA.exitCode).toBe(0)
    expect(callsA.get('/robots.txt')).toBe(3)
    expect(callsA.get('/llms.txt')).toBe(1)
    expect(callsA.get('/sitemap.xml')).toBe(3)

    const parsedA = JSON.parse(resA.stdout) as {
      ok: boolean
      data: {
        checks: Array<{ id: string; message: string; details?: Record<string, unknown> }>
      }
    }
    const robotsCheck = parsedA.data.checks.find((c) => c.id === 'smoke.ai_crawler_policy')
    expect(robotsCheck?.message).not.toContain('missing or empty')
    expect(robotsCheck?.message).toMatch(/transient/i)
    expect(robotsCheck?.details?.transient_error).toBe(true)

    const llmsCheck = parsedA.data.checks.find((c) => c.id === 'smoke.llms_txt_present')
    expect(llmsCheck?.message).toContain('non-200 or missing')
    expect(llmsCheck?.details?.transient_error).toBeUndefined()

    const sitemapCheck = parsedA.data.checks.find((c) => c.id === 'smoke.image_sitemap_and_hreflang')
    expect(sitemapCheck?.details?.sitemap_transient_error).toBeTruthy()

    // Case B: /robots.txt recovers on 2nd attempt after 503 -> passes with no warning
    fetchSpy.mockReset()
    let robotsAttemptB = 0
    fetchSpy.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const pathname = new URL(url).pathname
      if (pathname === '/') {
        return new Response(goodHtml, { status: 200, headers: { 'content-type': 'text/html' } })
      }
      if (pathname === '/robots.txt') {
        robotsAttemptB += 1
        if (robotsAttemptB === 1) {
          return new Response('Service Unavailable', { status: 503 })
        }
        return new Response('User-agent: *\nAllow: /\n', { status: 200 })
      }
      if (pathname === '/llms.txt') {
        return new Response('# SEO Retry\n\nValid markdown content.\n', { status: 200 })
      }
      if (pathname === '/sitemap.xml') {
        return new Response('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>', {
          status: 200,
        })
      }
      return new Response('Not Found', { status: 404 })
    })

    const resB = await runCli(['project', 'qa', 'seo', '--url', 'https://seo-retry.example.com/', '--json'], {
      cwd: process.cwd(),
    })

    expect(resB.exitCode).toBe(0)
    expect(robotsAttemptB).toBe(2)
    const parsedB = JSON.parse(resB.stdout) as {
      data: {
        checks: Array<{ id: string; severity: string; message: string }>
      }
    }
    const robotsCheckB = parsedB.data.checks.find((c) => c.id === 'smoke.ai_crawler_policy')
    expect(robotsCheckB?.severity).toBe('error')
    expect(robotsCheckB?.message).toContain('allows mainstream AI crawlers')
  })
})
