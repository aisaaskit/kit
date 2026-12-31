import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  buildPreheatCaptureTargetUrl,
  buildPreheatHandoff,
  DISCOVER_SMOKE_TEST_VERIFY_SPEC,
  handleDiscoverSmokeTestVerify,
  PREHEAT_DESKTOP_VIEWPORT,
  PREHEAT_HANDOFF_SCHEMA_VERSION,
  PREHEAT_MOBILE_VIEWPORT,
  validatePreheatHandoff,
  verifyPreheatBrowserInteractions,
  verifyPreheatHtmlAndAssets,
  type FetchLike,
  type PreheatHandoffV1,
  type PreheatPlaywrightChromiumLike,
  type PreheatPlaywrightResponseLike,
} from '../services/discover/index.js'
import type { CommandContext } from '../core/registry.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function buildValidPreheatHtml(overrides?: {
  robotsMeta?: string
  title?: string
  h1?: string
  ogImage?: string
  bodyExtra?: string
  includeForm?: boolean
}): string {
  const robotsTag =
    overrides?.robotsMeta === ''
      ? ''
      : `<meta name="robots" content="${overrides?.robotsMeta ?? 'noindex, nofollow'}" />`
  const title = overrides?.title ?? 'Founder&#x27;s Payout &amp; &quot;Fast&quot; Reconciler'
  const h1 = overrides?.h1 ?? 'Reconcile Monday Payouts &amp; Fees in 10s'
  const ogImage =
    overrides?.ogImage === ''
      ? ''
      : `<meta property="og:image" content="${overrides?.ogImage ?? 'https://example.com/assets/og-card.png'}" />`
  const formBlock =
    overrides?.includeForm === false
      ? '<p>Static text only</p>'
      : `<button data-sample-trigger="1" type="button">Try sample</button>
         <form action="/api/early-access" method="post">
           <input type="email" name="email" required />
           <button type="submit">Request early access</button>
         </form>`
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    ${robotsTag}
    <title>${title}</title>
    ${ogImage}
  </head>
  <body>
    <main>
      <h1>${h1}</h1>
      <p>Cut 4 hours of manual CSV reconciliation down to 10 seconds with 0 logins.</p>
      ${formBlock}
      ${overrides?.bodyExtra ?? ''}
    </main>
  </body>
</html>`
}

function makeMockFetch(routes: Record<string, { status: number; body?: string; headers?: Record<string, string> }>): {
  fetchFn: FetchLike
  calls: Array<{ url: string; method: string; headers: Record<string, string> }>
} {
  const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = []
  const fetchFn: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers: Record<string, string> = {}
    if (init?.headers) {
      const h = new Headers(init.headers)
      h.forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })
    }
    calls.push({ url, method, headers })

    const parsed = new URL(url)
    const stripped = `${parsed.origin}${parsed.pathname}`
    const match = routes[url] ?? routes[stripped]
    if (!match) {
      return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } })
    }
    return new Response(method === 'HEAD' ? null : (match.body ?? ''), {
      status: match.status,
      headers: match.headers ?? {},
    })
  }
  return { fetchFn, calls }
}

interface FakePageBehavior {
  finalUrl?: string
  desktopScrollWidth?: number
  mobileScrollWidth?: number
  interactiveCount?: number
  sampleButtonVisible?: boolean
  sampleChangesText?: boolean
  emailInputVisible?: boolean
  invalidEmailShowsError?: boolean
  leadSubmitStatus?: number
  leadSubmitShowsConfirmation?: boolean
}

function createMockPlaywrightChromium(behavior: FakePageBehavior = {}): {
  chromium: PreheatPlaywrightChromiumLike
  contextsCreated: Array<{ viewport: { width: number; height: number }; extraHTTPHeaders?: Record<string, string> }>
  navigatedUrls: string[]
  screenshotsSaved: string[]
  filledEmails: string[]
} {
  const contextsCreated: Array<{
    viewport: { width: number; height: number }
    extraHTTPHeaders?: Record<string, string>
  }> = []
  const navigatedUrls: string[] = []
  const screenshotsSaved: string[] = []
  const filledEmails: string[] = []

  const chromium: PreheatPlaywrightChromiumLike = {
    launch: async () => ({
      newContext: async (ctxOpts) => {
        const viewport = (ctxOpts?.viewport as { width: number; height: number }) ?? {
          width: 1440,
          height: 900,
        }
        const extraHTTPHeaders = ctxOpts?.extraHTTPHeaders as Record<string, string> | undefined
        contextsCreated.push({ viewport, extraHTTPHeaders })

        const isMobile = viewport.width <= 480
        let currentUrl = ''
        let stateText = 'Before sample state: upload CSV or try sample'
        let validationMessage = ''
        let alertText = ''
        let confirmationText = ''
        let currentEmail = ''
        const responseListeners: Array<(r: PreheatPlaywrightResponseLike) => void> = []

        return {
          newPage: async () => ({
            goto: async (url: string) => {
              navigatedUrls.push(url)
              currentUrl = behavior.finalUrl ?? url
            },
            url: () => currentUrl,
            evaluate: async <T = unknown>() => {
              const scrollWidth = isMobile
                ? (behavior.mobileScrollWidth ?? viewport.width)
                : (behavior.desktopScrollWidth ?? viewport.width)
              return {
                scrollWidth,
                innerWidth: viewport.width,
                stateText,
                interactiveCount: behavior.interactiveCount ?? 2,
                validationMessage,
                alertText,
                confirmationText,
              } as T
            },
            screenshot: async (opts: Record<string, unknown>) => {
              const p = String(opts.path ?? '')
              if (p) {
                writeFileSync(p, Buffer.from('PNG_FAKE_BYTES'))
                screenshotsSaved.push(p)
              }
              return Buffer.from('PNG_FAKE_BYTES')
            },
            locator: (selector: string) => ({
              first: () => ({
                isVisible: async () => {
                  if (selector.includes('sample') || selector.includes('Sample') || selector.includes('demo') || selector.includes('Demo') || selector.includes('Preview')) {
                    return behavior.sampleButtonVisible ?? true
                  }
                  if (selector.includes('email')) {
                    return behavior.emailInputVisible ?? true
                  }
                  if (selector.includes('submit') || selector.includes('form button')) {
                    return behavior.emailInputVisible ?? true
                  }
                  return false
                },
                fill: async (val: string) => {
                  currentEmail = val
                  filledEmails.push(val)
                },
                click: async () => {
                  if (selector.includes('sample') || selector.includes('Sample') || selector.includes('demo') || selector.includes('Demo') || selector.includes('Preview')) {
                    if (behavior.sampleChangesText !== false) {
                      stateText = 'After sample state: 12 payout rows reconciled, 2 fee mismatches flagged'
                    }
                    return
                  }
                  if (selector.includes('submit') || selector.includes('form button')) {
                    if (currentEmail === 'not-an-email') {
                      if (behavior.invalidEmailShowsError !== false) {
                        validationMessage = 'Please include an @ in the email address.'
                        alertText = 'Enter a valid work email address'
                      }
                      return
                    }
                    const status = behavior.leadSubmitStatus ?? 201
                    for (const listener of responseListeners) {
                      listener({
                        url: () => 'https://example.com/api/early-access',
                        status: () => status,
                        request: () => ({ method: () => 'POST' }),
                      })
                    }
                    if (behavior.leadSubmitShowsConfirmation !== false) {
                      confirmationText = 'Thanks! You are confirmed for early access.'
                      stateText = 'Thanks! You are confirmed for early access.'
                    }
                  }
                },
              }),
            }),
            waitForTimeout: async () => {},
            on: (event: string, listener: (arg: PreheatPlaywrightResponseLike) => void) => {
              if (event === 'response') responseListeners.push(listener)
            },
            off: (event: string, listener: (arg: PreheatPlaywrightResponseLike) => void) => {
              if (event === 'response') {
                const idx = responseListeners.indexOf(listener)
                if (idx >= 0) responseListeners.splice(idx, 1)
              }
            },
          }),
          close: async () => {},
        }
      },
      close: async () => {},
    }),
  }

  return { chromium, contextsCreated, navigatedUrls, screenshotsSaved, filledEmails }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('1. verifyPreheatHtmlAndAssets: HTTP, entity decoding, robots noindex, OG/hero HEAD, CTA, leaks, SSRF', () => {
  it('passes valid preheat HTML with decoded entities, noindex, HEAD 200 image/* OG & hero, and QA isolation headers', async () => {
    const { fetchFn, calls } = makeMockFetch({
      'https://example.com/early-access/my-tool': {
        status: 200,
        body: buildValidPreheatHtml(),
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
      'https://example.com/assets/og-card.png': {
        status: 200,
        headers: { 'content-type': 'image/png' },
      },
      'https://example.com/assets/hero.webp': {
        status: 200,
        headers: { 'content-type': 'image/webp' },
      },
    })

    const res = await verifyPreheatHtmlAndAssets({
      url: 'https://example.com/early-access/my-tool',
      expectedOg: 'https://example.com/assets/og-card.png',
      expectedHero: 'https://example.com/assets/hero.webp',
      fetchFn,
    })

    expect(res.ok).toBe(true)
    expect(res.http_status).toBe(200)
    expect(res.title).toBe('Founder\'s Payout & "Fast" Reconciler')
    expect(res.h1).toBe('Reconcile Monday Payouts & Fees in 10s')
    expect(res.robots_noindex).toBe(true)
    expect(res.og_image.ok).toBe(true)
    expect(res.og_image.http_status).toBe(200)
    expect(res.og_image.content_type).toBe('image/png')
    expect(res.hero_image.ok).toBe(true)
    expect(res.hero_image.content_type).toBe('image/webp')
    expect(res.has_form_or_cta).toBe(true)
    expect(res.utm_preserved).toBe(true)
    expect(res.leak_scan.clean).toBe(true)
    expect(res.failures).toEqual([])

    // Confirms QA headers & utm_source=qa on GET
    const getCall = calls.find((c) => c.method === 'GET')
    expect(getCall?.headers['x-aisaas-qa']).toBe('1')
    expect(getCall?.url).toContain('utm_source=qa')
    expect(getCall?.url).toContain('utm_medium=preheat_verify')

    // Confirms HEAD requests for OG & Hero assets
    const headCalls = calls.filter((c) => c.method === 'HEAD')
    expect(headCalls.map((c) => c.url)).toEqual([
      'https://example.com/assets/og-card.png',
      'https://example.com/assets/hero.webp',
    ])
  })

  it('fails when noindex is missing by default, and passes when allowIndexed is true', async () => {
    const { fetchFn } = makeMockFetch({
      'https://example.com/early-access/my-tool': {
        status: 200,
        body: buildValidPreheatHtml({ robotsMeta: 'index, follow' }),
        headers: { 'content-type': 'text/html' },
      },
      'https://example.com/assets/og-card.png': {
        status: 200,
        headers: { 'content-type': 'image/png' },
      },
    })

    const blocked = await verifyPreheatHtmlAndAssets({
      url: 'https://example.com/early-access/my-tool',
      fetchFn,
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.robots_noindex).toBe(false)
    expect(blocked.failures.some((f) => f.includes('noindex'))).toBe(true)

    const allowed = await verifyPreheatHtmlAndAssets({
      url: 'https://example.com/early-access/my-tool',
      allowIndexed: true,
      fetchFn,
    })
    expect(allowed.ok).toBe(true)
    expect(allowed.robots_noindex).toBe(false)
    expect(allowed.robots_ok).toBe(true)
  })

  it('fails when og:image HEAD returns 404 or non-image content-type', async () => {
    const { fetchFn: fetch404 } = makeMockFetch({
      'https://example.com/early-access/my-tool': {
        status: 200,
        body: buildValidPreheatHtml(),
        headers: { 'content-type': 'text/html' },
      },
      'https://example.com/assets/og-card.png': {
        status: 404,
        headers: { 'content-type': 'text/plain' },
      },
    })
    const res404 = await verifyPreheatHtmlAndAssets({
      url: 'https://example.com/early-access/my-tool',
      fetchFn: fetch404,
    })
    expect(res404.ok).toBe(false)
    expect(res404.og_image.ok).toBe(false)
    expect(res404.og_image.http_status).toBe(404)

    const { fetchFn: fetchHtmlMime } = makeMockFetch({
      'https://example.com/early-access/my-tool': {
        status: 200,
        body: buildValidPreheatHtml(),
        headers: { 'content-type': 'text/html' },
      },
      'https://example.com/assets/og-card.png': {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
    })
    const resWrongMime = await verifyPreheatHtmlAndAssets({
      url: 'https://example.com/early-access/my-tool',
      fetchFn: fetchHtmlMime,
    })
    expect(resWrongMime.ok).toBe(false)
    expect(resWrongMime.og_image.ok).toBe(false)
    expect(resWrongMime.failures.some((f) => f.includes('image/*'))).toBe(true)
  })

  it('rejects rendered HTML containing undefined, NaN, TODO_REPLACE, #gf_ticket=, or sk-live-', async () => {
    const leakSamples = [
      '<p>Estimated savings: undefined</p>',
      '<p>Score: NaN%</p>',
      '<p>Headline: TODO_REPLACE</p>',
      '<a href="https://example.com/go#gf_ticket=abc123">Go</a>',
      '<p>Key: sk-live-9876543210abcdef</p>',
    ]

    for (const snippet of leakSamples) {
      const { fetchFn } = makeMockFetch({
        'https://example.com/early-access/my-tool': {
          status: 200,
          body: buildValidPreheatHtml({ bodyExtra: snippet }),
          headers: { 'content-type': 'text/html' },
        },
        'https://example.com/assets/og-card.png': {
          status: 200,
          headers: { 'content-type': 'image/png' },
        },
      })

      const res = await verifyPreheatHtmlAndAssets({
        url: 'https://example.com/early-access/my-tool',
        fetchFn,
      })
      expect(res.ok, `Expected leak failure for snippet: ${snippet}`).toBe(false)
      expect(res.leak_scan.clean, `Expected leak_scan.clean=false for: ${snippet}`).toBe(false)
    }
  })

  it('blocks SSRF targets via assertSafePublicHttpUrl and fails when redirect drops utm_source=qa', async () => {
    await expect(
      verifyPreheatHtmlAndAssets({ url: 'http://127.0.0.1:8787/early-access/my-tool' }),
    ).rejects.toThrow(/private, loopback, or link-local/i)

    const redirectFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u.includes('utm_source=qa')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://example.com/early-access/my-tool/' },
        })
      }
      if (u.endsWith('/og-card.png')) {
        return new Response(null, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      return new Response(buildValidPreheatHtml(), {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }

    const res = await verifyPreheatHtmlAndAssets({
      url: 'https://example.com/early-access/my-tool',
      fetchFn: redirectFetch,
    })
    expect(res.ok).toBe(false)
    expect(res.utm_preserved).toBe(false)
    expect(res.failures.some((f) => f.includes('utm_source=qa'))).toBe(true)
  })
})

describe('2. verifyPreheatBrowserInteractions: dual-viewport 1440x900 & 390x844, overflow, before/after state, QA-isolated lead submit', () => {
  it('verifies desktop & mobile viewports, QA isolation headers & URL, before/after state diff, screenshots, and QA-isolated lead submit', async () => {
    const outDir = makeTempDir('preheat-browser-evidence-')
    const mock = createMockPlaywrightChromium({
      desktopScrollWidth: 1440,
      mobileScrollWidth: 390,
      sampleButtonVisible: true,
      sampleChangesText: true,
      leadSubmitStatus: 201,
      leadSubmitShowsConfirmation: true,
    })

    const res = await verifyPreheatBrowserInteractions({
      url: 'https://example.com/early-access/my-tool',
      outDir,
      testEmail: 'qa-bot@example.com',
      loadPlaywright: async () => mock.chromium,
    })

    expect(res.ok).toBe(true)
    expect(res.failures).toEqual([])
    expect(res.qa_headers).toEqual({ 'X-AISaaS-QA': '1' })
    expect(res.target_url).toContain('utm_source=qa')
    expect(res.target_url).toContain('utm_medium=preheat_verify')
    expect(res.utm_preserved).toBe(true)

    // Both 1440x900 desktop and 390x844 mobile contexts created with X-AISaaS-QA: 1
    expect(mock.contextsCreated).toEqual([
      { viewport: PREHEAT_DESKTOP_VIEWPORT, extraHTTPHeaders: { 'X-AISaaS-QA': '1' } },
      { viewport: PREHEAT_MOBILE_VIEWPORT, extraHTTPHeaders: { 'X-AISaaS-QA': '1' } },
    ])

    // Real before/after state change captured
    expect(res.desktop_interaction.overflow_ok).toBe(true)
    expect(res.desktop_interaction.state_changed).toBe(true)
    expect(res.desktop_interaction.before_state).not.toBe(res.desktop_interaction.after_state)
    expect(res.desktop_interaction.interaction_kind).toBe('sample_click')

    // Mobile verified without overflow
    expect(res.mobile_interaction.overflow_ok).toBe(true)
    expect(res.mobile_interaction.viewport).toEqual(PREHEAT_MOBILE_VIEWPORT)

    // QA-isolated lead verification passed with HTTP 201 + confirmation
    expect(res.lead_verification.checked).toBe(true)
    expect(res.lead_verification.qa_isolated).toBe(true)
    expect(res.lead_verification.qa_headers_sent).toEqual({ 'X-AISaaS-QA': '1' })
    expect(res.lead_verification.http_status).toBe(201)
    expect(res.lead_verification.confirmation_visible).toBe(true)
    expect(res.lead_verification.passed).toBe(true)
    expect(mock.filledEmails).toContain('qa-bot@example.com')

    // Evidence screenshots written
    expect(existsSync(join(outDir, 'desktop-before.png'))).toBe(true)
    expect(existsSync(join(outDir, 'desktop-after.png'))).toBe(true)
    expect(existsSync(join(outDir, 'mobile-390x844.png'))).toBe(true)
  })

  it('fails when horizontal overflow occurs on mobile or desktop, or when interactive control causes no state change', async () => {
    const overflowMock = createMockPlaywrightChromium({
      desktopScrollWidth: 1440,
      mobileScrollWidth: 440, // +50px > +2px tolerance
      sampleButtonVisible: true,
      sampleChangesText: true,
    })
    const overflowRes = await verifyPreheatBrowserInteractions({
      url: 'https://example.com/early-access/my-tool',
      loadPlaywright: async () => overflowMock.chromium,
    })
    expect(overflowRes.ok).toBe(false)
    expect(overflowRes.mobile_interaction.overflow_ok).toBe(false)
    expect(overflowRes.mobile_interaction.overflow_x_px).toBe(50)
    expect(overflowRes.failures.some((f) => f.includes('Mobile (390x844) horizontal overflow'))).toBe(true)

    const deadUiMock = createMockPlaywrightChromium({
      desktopScrollWidth: 1440,
      mobileScrollWidth: 390,
      sampleButtonVisible: true,
      sampleChangesText: false,
      emailInputVisible: false,
    })
    const deadRes = await verifyPreheatBrowserInteractions({
      url: 'https://example.com/early-access/my-tool',
      loadPlaywright: async () => deadUiMock.chromium,
    })
    expect(deadRes.ok).toBe(false)
    expect(deadRes.desktop_interaction.state_changed).toBe(false)
    expect(deadRes.failures.some((f) => f.includes('before/after state change'))).toBe(true)
  })

  it('aborts QA lead submit if page navigation drops utm_source=qa, and supports invalid-email validation fallback', async () => {
    const strippedUtmMock = createMockPlaywrightChromium({
      finalUrl: 'https://example.com/early-access/my-tool', // dropped utm_source=qa
    })
    const strippedRes = await verifyPreheatBrowserInteractions({
      url: 'https://example.com/early-access/my-tool',
      testEmail: 'qa-bot@example.com',
      loadPlaywright: async () => strippedUtmMock.chromium,
    })
    expect(strippedRes.ok).toBe(false)
    expect(strippedRes.utm_preserved).toBe(false)
    expect(strippedRes.lead_verification.qa_isolated).toBe(false)
    expect(strippedRes.lead_verification.passed).toBe(false)
    expect(strippedUtmMock.filledEmails).not.toContain('qa-bot@example.com')

    const validationFallbackMock = createMockPlaywrightChromium({
      sampleButtonVisible: false,
      emailInputVisible: true,
      invalidEmailShowsError: true,
    })
    const fallbackRes = await verifyPreheatBrowserInteractions({
      url: 'https://example.com/early-access/my-tool',
      loadPlaywright: async () => validationFallbackMock.chromium,
    })
    expect(fallbackRes.ok).toBe(true)
    expect(fallbackRes.desktop_interaction.interaction_kind).toBe('invalid_email_validation')
    expect(fallbackRes.desktop_interaction.visible_validation_error).toBe(true)
    expect(fallbackRes.desktop_interaction.state_changed).toBe(true)
  })

  it('supports injectable browserRunner and enforces hard overflow/state gates on custom runner results', async () => {
    const receivedArgs: Array<{ targetUrl: string; qaHeaders: Record<string, string> }> = []
    const res = await verifyPreheatBrowserInteractions({
      url: 'https://example.com/early-access/my-tool',
      browserRunner: async (args) => {
        receivedArgs.push({ targetUrl: args.targetUrl, qaHeaders: args.qaHeaders })
        return {
          ok: true,
          target_url: args.targetUrl,
          qa_headers: args.qaHeaders,
          utm_preserved: true,
          desktop_interaction: {
            checked: true,
            viewport: args.desktopViewport,
            overflow_x_px: 0,
            overflow_ok: true,
            interactive_detected: true,
            interaction_kind: 'sample_click',
            before_state: 'Initial preview',
            after_state: 'Initial preview',
            state_changed: false, // should be rejected by gate enforcer!
            passed: true,
            error: null,
          },
          mobile_interaction: {
            checked: true,
            viewport: args.mobileViewport,
            overflow_x_px: 0,
            overflow_ok: true,
            interactive_detected: false,
            interaction_kind: 'none',
            before_state: 'Mobile preview',
            after_state: 'Mobile preview',
            state_changed: false,
            passed: true,
            error: null,
          },
          lead_verification: {
            checked: false,
            test_email: null,
            qa_isolated: true,
            qa_headers_sent: args.qaHeaders,
            submitted_url: null,
            http_status: null,
            confirmation_visible: false,
            confirmation_text: null,
            passed: true,
            skipped: true,
            error: null,
          },
          screenshots: { desktop_before: null, desktop_after: null, mobile: null },
          failures: [],
        }
      },
    })

    expect(receivedArgs).toHaveLength(1)
    expect(receivedArgs[0]?.targetUrl).toContain('utm_source=qa&utm_medium=preheat_verify')
    expect(receivedArgs[0]?.qaHeaders).toEqual({ 'X-AISaaS-QA': '1' })
    expect(res.ok).toBe(false)
    expect(res.failures.some((f) => f.includes('before/after state change'))).toBe(true)
  })
})

describe('3. preheat-handoff.v1 generation & validatePreheatHandoff strict gates', () => {
  async function createValidHandoff(): Promise<PreheatHandoffV1> {
    const { fetchFn } = makeMockFetch({
      'https://example.com/early-access/my-tool': {
        status: 200,
        body: buildValidPreheatHtml(),
        headers: { 'content-type': 'text/html' },
      },
      'https://example.com/assets/og-card.png': {
        status: 200,
        headers: { 'content-type': 'image/png' },
      },
    })
    const htmlCheck = await verifyPreheatHtmlAndAssets({
      url: 'https://example.com/early-access/my-tool',
      fetchFn,
    })
    const mock = createMockPlaywrightChromium()
    const browserCheck = await verifyPreheatBrowserInteractions({
      url: 'https://example.com/early-access/my-tool',
      loadPlaywright: async () => mock.chromium,
    })
    return buildPreheatHandoff({
      smokeId: 'smoke-42',
      slug: 'my-tool',
      title: 'Monday Payout Reconciler',
      liveUrl: 'https://example.com/early-access/my-tool',
      htmlCheck,
      browserCheck,
      hookVariants: ['Stop reconciling payouts manually', 'Check fee gaps in 10 seconds'],
      keyNumbers: ['10s audit', '0 logins'],
      disclaimer: 'Preview metrics reflect sample fixtures only.',
      ctaLine: 'Try the live sample at https://example.com/early-access/my-tool',
    })
  }

  it('produces a valid preheat-handoff.v1 artifact with mandatory utm_source=qa', async () => {
    const handoff = await createValidHandoff()
    expect(handoff.schema_version).toBe(PREHEAT_HANDOFF_SCHEMA_VERSION)
    expect(handoff.capture_target_url).toBe(
      buildPreheatCaptureTargetUrl('https://example.com/early-access/my-tool'),
    )
    expect(handoff.capture_target_url).toContain('utm_source=qa')
    expect(handoff.video_seed.capture_target_url).toContain('utm_source=qa')
    expect(handoff.verification.overall_status).toBe('verified')

    const validation = validatePreheatHandoff(handoff)
    expect(validation).toEqual({ ok: true, errors: [] })
  })

  it('rejects missing utm_source=qa, unverified status, dead interactive desktop state, empty hooks/numbers/disclaimer, and wrong schema_version', async () => {
    const base = await createValidHandoff()

    // 1. Missing utm_source=qa
    const badUtm = structuredClone(base)
    badUtm.capture_target_url = 'https://example.com/early-access/my-tool'
    badUtm.video_seed.capture_target_url = 'https://example.com/early-access/my-tool?utm_source=tiktok'
    const utmRes = validatePreheatHandoff(badUtm)
    expect(utmRes.ok).toBe(false)
    expect(utmRes.errors.some((e) => e.includes('capture_target_url'))).toBe(true)

    // 2. Unverified status
    const unverified = structuredClone(base)
    unverified.verification.overall_status = 'failed'
    const unvRes = validatePreheatHandoff(unverified)
    expect(unvRes.ok).toBe(false)
    expect(unvRes.errors.some((e) => e.includes('overall_status'))).toBe(true)

    // 3. Interactive page with state_changed === false
    const unchanged = structuredClone(base)
    unchanged.verification.desktop_interaction.state_changed = false
    const unchangedRes = validatePreheatHandoff(unchanged)
    expect(unchangedRes.ok).toBe(false)
    expect(unchangedRes.errors.some((e) => e.includes('state_changed'))).toBe(true)

    // 4. Empty hooks, key_numbers, boundary_disclaimer, and bad schema_version
    const emptySeed = structuredClone(base) as unknown as Record<string, unknown>
    emptySeed.schema_version = 'preheat-handoff.v0'
    ;(emptySeed.video_seed as Record<string, unknown>).hook_variants = []
    ;(emptySeed.video_seed as Record<string, unknown>).key_numbers = []
    ;(emptySeed.video_seed as Record<string, unknown>).boundary_disclaimer = '   '
    const emptyRes = validatePreheatHandoff(emptySeed)
    expect(emptyRes.ok).toBe(false)
    expect(emptyRes.errors.some((e) => e.includes('schema_version'))).toBe(true)
    expect(emptyRes.errors.some((e) => e.includes('hook_variants'))).toBe(true)
    expect(emptyRes.errors.some((e) => e.includes('key_numbers'))).toBe(true)
    expect(emptyRes.errors.some((e) => e.includes('boundary_disclaimer'))).toBe(true)
  })
})

describe('4. CLI contract, schema registration, --dry-run preview, and GATE_FAILED (7) enforcement', () => {
  it('registers discover.smoke_test.verify in `schema "discover smoke-test"` with sanitized public examples', async () => {
    const schemaRes = await runCli(['schema', 'discover smoke-test', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(schemaRes.stdout) as {
      ok: boolean
      data: { commands: Array<{ id: string; examples?: string[] }> }
    }
    expect(parsed.ok).toBe(true)
    const verifyCmd = parsed.data.commands.find((c) => c.id === 'discover.smoke_test.verify')
    expect(verifyCmd).toBeDefined()

    const examplesText = DISCOVER_SMOKE_TEST_VERIFY_SPEC.examples.join('\n')
    expect(examplesText).not.toMatch(/\b(?:dtcshield|intakechase|anglecue|listvaro|chaoschemy)\b/i)
    expect(examplesText).not.toContain('aisaaskit.app')
  })

  it('supports --dry-run preview with zero network calls and zero file writes', async () => {
    const tmpDir = makeTempDir('preheat-dryrun-')
    const outPath = join(tmpDir, 'preheat-handoff.json')
    const outDir = join(tmpDir, 'evidence')
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    const res = await runCli(
      [
        'discover',
        'smoke-test',
        'verify',
        '--url',
        'https://example.com/early-access/my-tool',
        '--smoke-id',
        'smoke-dry-1',
        '--browser',
        '--out',
        outPath,
        '--out-dir',
        outDir,
        '--hook',
        'Stop manual checks,Verify in 10s',
        '--key-numbers',
        '10s audit,0 logins',
        '--dry-run',
        '--json',
      ],
      { cwd: tmpDir },
    )

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(existsSync(outPath)).toBe(false)
    expect(existsSync(outDir)).toBe(false)

    const env = JSON.parse(res.stdout) as {
      ok: boolean
      execution: { mode: string; remote_applied: boolean }
      data: {
        dry_run: boolean
        capture_target_url: string
        browser_verify_url: string
        planned_checks: string[]
        planned_screenshots: { desktop_before: string; desktop_after: string; mobile: string }
      }
    }
    expect(env.ok).toBe(true)
    expect(env.execution).toEqual({ mode: 'preview', remote_applied: false })
    expect(env.data.dry_run).toBe(true)
    expect(env.data.capture_target_url).toContain('utm_source=qa')
    expect(env.data.browser_verify_url).toContain('utm_medium=preheat_verify')
    expect(env.data.planned_checks).toContain('playwright_desktop_1440x900_overflow_and_before_after_state')
    expect(env.data.planned_screenshots.mobile).toBe(join(outDir, 'mobile-390x844.png'))
  })

  it('exits EXIT_CODES.GATE_FAILED (7) on failed verification and never writes --out', async () => {
    const tmpDir = makeTempDir('preheat-fail-')
    const outPath = join(tmpDir, 'preheat-handoff.json')
    const { fetchFn } = makeMockFetch({
      'https://example.com/early-access/my-tool': {
        status: 200,
        body: buildValidPreheatHtml({ robotsMeta: '' }), // missing noindex
        headers: { 'content-type': 'text/html' },
      },
      'https://example.com/assets/og-card.png': {
        status: 404,
      },
    })
    vi.stubGlobal('fetch', fetchFn)

    const res = await runCli(
      [
        'discover',
        'smoke-test',
        'verify',
        '--url',
        'https://example.com/early-access/my-tool',
        '--out',
        outPath,
        '--json',
      ],
      { cwd: tmpDir },
    )

    expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(res.exitCode).toBe(7)
    expect(existsSync(outPath)).toBe(false)

    const env = JSON.parse(res.stdout) as {
      ok: boolean
      verdict: string
      error: { code: string; exit_code: number }
      data: { verified: boolean; handoff_written: boolean; failures: string[] }
    }
    expect(env.ok).toBe(false)
    expect(env.verdict).toBe('failed')
    expect(env.error.code).toBe('PREHEAT_VERIFY_GATE_FAILED')
    expect(env.error.exit_code).toBe(7)
    expect(env.data.verified).toBe(false)
    expect(env.data.handoff_written).toBe(false)
    expect(env.data.failures.length).toBeGreaterThanOrEqual(2)
  })

  it('writes a validated preheat-handoff.v1 JSON file and evidence screenshots on full pass', async () => {
    const tmpDir = makeTempDir('preheat-pass-')
    const outPath = join(tmpDir, 'handoff', 'preheat-handoff.json')
    const outDir = join(tmpDir, 'evidence')

    const { fetchFn } = makeMockFetch({
      'https://example.com/early-access/my-tool': {
        status: 200,
        body: buildValidPreheatHtml(),
        headers: { 'content-type': 'text/html' },
      },
      'https://example.com/assets/og-card.png': {
        status: 200,
        headers: { 'content-type': 'image/png' },
      },
    })
    const mock = createMockPlaywrightChromium()

    const ctx: CommandContext = {
      cwd: tmpDir,
      flags: {
        slug: 'my-tool',
        'base-url': 'https://example.com',
        'smoke-id': 'smoke-99',
        browser: true,
        'test-email': 'qa-lead@example.com',
        out: outPath,
        'out-dir': outDir,
        hook: 'Cut Monday reconciliation from 4h to 10s,Zero-login CSV audit',
        'key-numbers': '10s audit,0 logins',
        disclaimer: 'Sample preview results are illustrative.',
      },
      positionals: [],
      format: 'json',
      dryRun: false,
      yes: false,
      nonInteractive: true,
      registry: {} as CommandContext['registry'],
      pluginStatuses: [],
      stderr: () => {},
    }

    const res = await handleDiscoverSmokeTestVerify(ctx, {
      fetchFn,
      loadPlaywright: async () => mock.chromium,
    })

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(res.envelope.ok).toBe(true)
    expect(res.envelope.verdict).toBe('passed')
    expect(existsSync(outPath)).toBe(true)
    expect(existsSync(join(outDir, 'desktop-before.png'))).toBe(true)
    expect(existsSync(join(outDir, 'desktop-after.png'))).toBe(true)
    expect(existsSync(join(outDir, 'mobile-390x844.png'))).toBe(true)

    const written = JSON.parse(readFileSync(outPath, 'utf8')) as PreheatHandoffV1
    expect(written.schema_version).toBe('preheat-handoff.v1')
    expect(written.smoke_id).toBe('smoke-99')
    expect(written.slug).toBe('my-tool')
    expect(written.live_url).toBe('https://example.com/early-access/my-tool')
    expect(written.capture_target_url).toContain('utm_source=qa')
    expect(written.verification.lead_verification.passed).toBe(true)
    expect(validatePreheatHandoff(written)).toEqual({ ok: true, errors: [] })
  })
})
