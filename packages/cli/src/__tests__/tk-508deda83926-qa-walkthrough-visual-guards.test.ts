import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_HEADER_NAV_ITEMS,
  MOBILE_MIN_TAP_TARGET_PX,
  evaluateVisualLayoutSnapshot,
  findRawMarkdownLeaks,
  runPlaywrightWalkthrough,
  type VisualLayoutDomSnapshot,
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
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  }
})

describe('TK-508deda83926: QA walkthrough visual guards (raw Markdown, mobile tap targets, header nav density, above-the-fold primary)', () => {
  describe('1. findRawMarkdownLeaks & visual.raw_markdown_leak (error)', () => {
    it('detects literal inline backticks and fenced code blocks while ignoring normal prose/contractions', () => {
      expect(findRawMarkdownLeaks('Built-in `@aisaaskit/kit/email`')).toEqual(['`@aisaaskit/kit/email`'])
      expect(findRawMarkdownLeaks('Per-run `maxCostUsd` and `timeoutMs` caps')).toEqual([
        '`maxCostUsd`',
        '`timeoutMs`',
      ])
      expect(findRawMarkdownLeaks('Run ```ts\nconst x = 1\n``` now')).toContain('```ts')
      expect(findRawMarkdownLeaks('Normal prose without backticks')).toEqual([])
      expect(findRawMarkdownLeaks('Single stray backtick like don`t or can`t')).toEqual([])
      expect(findRawMarkdownLeaks('Word-bound don`t and won`t should not match')).toEqual([])
    })

    it('fails evaluateVisualLayoutSnapshot with severity=error when visible prose contains literal backticks', () => {
      const snap: VisualLayoutDomSnapshot = {
        viewport: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        documentClientWidth: 1280,
        proseTextNodes: [
          {
            selector: 'td.feature-cell',
            text: 'Built-in `@aisaaskit/kit/email`',
            tagName: 'td',
          },
          {
            selector: 'td.feature-cell',
            text: 'Per-run `maxCostUsd` budget guard',
            tagName: 'td',
          },
        ],
      }
      const res = evaluateVisualLayoutSnapshot(snap)
      expect(res.passed).toBe(false)
      expect(res.failures.length).toBeGreaterThan(0)
      const chk = res.checks.find((c) => c.id === 'visual.raw_markdown_leak')
      expect(chk).toBeDefined()
      expect(chk?.passed).toBe(false)
      expect(chk?.severity).toBe('error')
      expect(chk?.message).toContain('`@aisaaskit/kit/email`')
      expect(chk?.details?.violation_count).toBe(2)
    })

    it('passes visual.raw_markdown_leak when proseTextNodes has no literal Markdown leaks', () => {
      const res = evaluateVisualLayoutSnapshot({
        viewport: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        proseTextNodes: [],
      })
      expect(res.passed).toBe(true)
      const chk = res.checks.find((c) => c.id === 'visual.raw_markdown_leak')
      expect(chk?.passed).toBe(true)
      expect(chk?.severity).toBe('error')
    })
  })

  describe('2. visual.mobile_tap_targets (warning for interactive controls <36px at 390px)', () => {
    it('emits warning (without failing gate) when mobile interactive targets are <36px', () => {
      const res = evaluateVisualLayoutSnapshot({
        viewport: 'mobile',
        viewportWidth: 390,
        viewportHeight: 844,
        documentScrollWidth: 390,
        tapTargets: [
          {
            selector: 'button.copy-btn',
            text: 'Copy',
            tagName: 'button',
            rect: { left: 310, top: 240, right: 362, bottom: 259, width: 52, height: 19 },
          },
          {
            selector: 'a.nav-badge',
            text: 'Beta',
            tagName: 'a',
            rect: { left: 220, top: 14, right: 282, bottom: 35, width: 62, height: 21 },
          },
          {
            selector: 'button.primary-cta',
            text: 'Start Audit',
            tagName: 'button',
            rect: { left: 16, top: 320, right: 374, bottom: 368, width: 358, height: 48 },
          },
        ],
      })
      expect(res.passed).toBe(true)
      expect(res.failures).toEqual([])
      const chk = res.checks.find((c) => c.id === 'visual.mobile_tap_targets')
      expect(chk).toBeDefined()
      expect(chk?.passed).toBe(false)
      expect(chk?.severity).toBe('warning')
      expect(chk?.details?.min_size_px).toBe(MOBILE_MIN_TAP_TARGET_PX)
      expect(chk?.details?.violation_count).toBe(2)
      expect(chk?.message).toContain('52x19px')
    })

    it('passes when all mobile tap targets are >=36x36px', () => {
      const res = evaluateVisualLayoutSnapshot({
        viewport: 'mobile',
        viewportWidth: 390,
        viewportHeight: 844,
        documentScrollWidth: 390,
        tapTargets: [
          {
            selector: 'button.copy-btn',
            text: 'Copy',
            tagName: 'button',
            rect: { left: 300, top: 240, right: 364, bottom: 280, width: 64, height: 40 },
          },
        ],
      })
      expect(res.passed).toBe(true)
      const chk = res.checks.find((c) => c.id === 'visual.mobile_tap_targets')
      expect(chk?.passed).toBe(true)
      expect(chk?.severity).toBe('warning')
    })
  })

  describe('3. visual.header_nav_density (warning when visible header links/buttons > 8)', () => {
    it('emits warning (without failing gate) when <header> has >8 visible interactive items', () => {
      const items = Array.from({ length: 11 }, (_, i) => ({
        selector: `header a.nav-${i + 1}`,
        text: `Link ${i + 1}`,
        rect: { left: i * 90, top: 16, right: i * 90 + 70, bottom: 44, width: 70, height: 28 },
      }))
      const res = evaluateVisualLayoutSnapshot({
        viewport: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        headerNavItems: items,
      })
      expect(res.passed).toBe(true)
      expect(res.failures).toEqual([])
      const chk = res.checks.find((c) => c.id === 'visual.header_nav_density')
      expect(chk).toBeDefined()
      expect(chk?.passed).toBe(false)
      expect(chk?.severity).toBe('warning')
      expect(chk?.details?.max_items).toBe(MAX_HEADER_NAV_ITEMS)
      expect(chk?.details?.item_count).toBe(11)
    })

    it('passes when <header> has <=8 visible interactive items', () => {
      const items = Array.from({ length: 6 }, (_, i) => ({
        selector: `header a.nav-${i + 1}`,
        text: `Link ${i + 1}`,
      }))
      const res = evaluateVisualLayoutSnapshot({
        viewport: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        headerNavItems: items,
      })
      expect(res.passed).toBe(true)
      const chk = res.checks.find((c) => c.id === 'visual.header_nav_density')
      expect(chk?.passed).toBe(true)
      expect(chk?.severity).toBe('warning')
    })
  })

  describe('4. visual.above_the_fold_primary (warning when primary form/pricing card starts below viewport height)', () => {
    it('emits warning (without failing gate) when topmost pricing card or form starts below viewport height', () => {
      const res = evaluateVisualLayoutSnapshot({
        viewport: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        primaryAboveFoldCandidates: [
          {
            kind: 'pricing_card',
            selector: 'div.pricing-card',
            text: 'Pro $29/mo Start Free Trial',
            rect: { left: 80, top: 860, right: 420, bottom: 1280, width: 340, height: 420 },
          },
        ],
      })
      expect(res.passed).toBe(true)
      expect(res.failures).toEqual([])
      const chk = res.checks.find((c) => c.id === 'visual.above_the_fold_primary')
      expect(chk).toBeDefined()
      expect(chk?.passed).toBe(false)
      expect(chk?.severity).toBe('warning')
      expect(chk?.details?.topmost_kind).toBe('pricing_card')
      expect(chk?.details?.topmost_top_px).toBe(860)
    })

    it('passes when topmost primary form starts above viewport height', () => {
      const res = evaluateVisualLayoutSnapshot({
        viewport: 'mobile',
        viewportWidth: 390,
        viewportHeight: 844,
        documentScrollWidth: 390,
        primaryAboveFoldCandidates: [
          {
            kind: 'form',
            selector: 'form#audit-form',
            text: 'Run Audit',
            rect: { left: 16, top: 320, right: 374, bottom: 440, width: 358, height: 120 },
          },
        ],
      })
      expect(res.passed).toBe(true)
      const chk = res.checks.find((c) => c.id === 'visual.above_the_fold_primary')
      expect(chk?.passed).toBe(true)
      expect(chk?.severity).toBe('warning')
    })
  })

  describe('5. Live Chromium E2E reproduction of all 4 defects and clean-page pass', () => {
    it('detects all 4 defects on defective pages and passes cleanly on fixed pages', async () => {
      const defectiveHome = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Defective Home</title>
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>" />
  <style>
    body { margin: 0; font-family: sans-serif; color: #0f172a; background: #ffffff; }
    header { display: flex; flex-wrap: wrap; gap: 6px; padding: 12px; background: #f8fafc; }
    header a, header button { display: inline-flex; align-items: center; padding: 2px 6px; font-size: 12px; color: #0f172a; background: #e2e8f0; text-decoration: none; border: 0; }
    .copy-btn { width: 52px; height: 19px; font-size: 11px; padding: 0; background: #0f172a; color: #ffffff; border: 0; }
    .nav-badge { display: inline-flex; width: 62px; height: 21px; align-items: center; justify-content: center; }
  </style>
</head>
<body>
  <header>
    <a href="/">Brand</a>
    <a href="/features">Features</a>
    <a href="/pricing">Pricing</a>
    <a href="/audit">Audit</a>
    <a href="/docs">Docs</a>
    <a href="/blog">Blog</a>
    <a href="/changelog">Changelog</a>
    <a href="/cli">CLI</a>
    <a href="/sdk">SDK</a>
    <a class="nav-badge" href="/beta">Beta</a>
    <button type="button">Sign in</button>
  </header>
  <main style="padding: 16px;">
    <h1>Comparison</h1>
    <table>
      <tbody>
        <tr><td>Email</td><td>Built-in \`@aisaaskit/kit/email\`</td></tr>
        <tr><td>Budget</td><td>Per-run \`maxCostUsd\`</td></tr>
        <tr><td>Proper Code</td><td>Uses <code>@aisaaskit/core</code> cleanly</td></tr>
      </tbody>
    </table>
    <button class="copy-btn" type="button">Copy</button>
  </main>
</body>
</html>`

      const defectivePricing = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Defective Pricing</title>
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>" />
  <style>
    body { margin: 0; font-family: sans-serif; color: #0f172a; background: #ffffff; }
    header { display: flex; gap: 12px; padding: 16px; }
    header a { color: #0f172a; min-height: 40px; display: inline-flex; align-items: center; }
    .answer-card { height: 920px; background: #f1f5f9; padding: 24px; }
    .pricing-card { width: 320px; height: 260px; border: 1px solid #cbd5e1; padding: 20px; margin: 16px; }
    .pricing-card button { min-width: 120px; min-height: 44px; background: #0f172a; color: #ffffff; border: 0; }
  </style>
</head>
<body>
  <header>
    <a href="/">Brand</a>
    <a href="/pricing">Pricing</a>
    <a href="/audit">Audit</a>
  </header>
  <main>
    <section class="answer-card"><h1>Oversized AnswerCard</h1><p>Lots of prose pushing pricing cards below the fold.</p></section>
    <div class="pricing-card" data-pricing-card>
      <h2>Pro Plan</h2>
      <p>$29/mo</p>
      <button type="button">Choose Pro</button>
    </div>
  </main>
</body>
</html>`

      const defectiveAudit = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Defective Audit</title>
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>" />
  <style>
    body { margin: 0; font-family: sans-serif; color: #0f172a; background: #ffffff; }
    header { display: flex; gap: 12px; padding: 16px; }
    header a { color: #0f172a; min-height: 40px; display: inline-flex; align-items: center; }
    .answer-card { height: 920px; background: #f1f5f9; padding: 24px; }
    form { padding: 16px; }
    input, button { min-height: 44px; min-width: 120px; }
  </style>
</head>
<body>
  <header>
    <a href="/">Brand</a>
    <a href="/pricing">Pricing</a>
    <a href="/audit">Audit</a>
  </header>
  <main>
    <section class="answer-card"><h1>Oversized AnswerCard</h1><p>Pushes URL input form below the fold.</p></section>
    <form id="audit-form">
      <input type="url" placeholder="https://example.com" />
      <button type="submit">Run Audit</button>
    </form>
  </main>
</body>
</html>`

      const cleanPage = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Clean Page</title>
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>" />
  <style>
    body { margin: 0; font-family: sans-serif; color: #0f172a; background: #ffffff; }
    header { display: flex; gap: 12px; padding: 16px; background: #ffffff; }
    header a { color: #0f172a; min-width: 44px; min-height: 44px; display: inline-flex; align-items: center; padding: 0 12px; text-decoration: none; }
    main { padding: 20px; }
    form { display: flex; gap: 8px; margin-top: 16px; }
    input, button { min-height: 44px; min-width: 44px; padding: 0 14px; }
    button { background: #0f172a; color: #ffffff; border: 0; }
  </style>
</head>
<body>
  <header>
    <a href="/">Brand</a>
    <a href="/pricing">Pricing</a>
    <a href="/audit">Audit</a>
    <a href="/docs">Docs</a>
  </header>
  <main>
    <h1>Clean Tool</h1>
    <p>Uses <code>@aisaaskit/kit/email</code> and <code>maxCostUsd</code> properly inside code tags, plus an <a href="/docs">inline docs link</a>.</p>
    <form id="clean-form">
      <input type="url" placeholder="https://example.com" />
      <button type="submit">Scan</button>
    </form>
  </main>
</body>
</html>`

      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        if (pathname === '/pricing') return res.end(defectivePricing)
        if (pathname === '/audit') return res.end(defectiveAudit)
        if (pathname === '/clean') return res.end(cleanPage)
        return res.end(defectiveHome)
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      try {
        const res = await runPlaywrightWalkthrough({
          url: baseUrl,
          screenshotDir: makeTempDir('aisaas-tk508-shots-'),
          routes: ['/', '/pricing', '/audit', '/clean'],
          mobileCheck: true,
          compactDesktopCheck: false,
          zeroJsCheck: false,
          emptyHeroProbe: false,
        })
        if (!res.available) {
          // Skip only if Playwright Chromium is not installed in the test environment
          return
        }

        const homePage = res.pages?.find((p) => p.path === '/')
        const pricingPage = res.pages?.find((p) => p.path === '/pricing')
        const auditPage = res.pages?.find((p) => p.path === '/audit')
        const cleanResult = res.pages?.find((p) => p.path === '/clean')

        // 1. Home page fails due to visual.raw_markdown_leak (error) + warns on header_nav_density & mobile_tap_targets
        expect(homePage?.verdict).toBe('failed')
        const homeMd = homePage?.visual_layout_checks?.find((c) => c.id === 'visual.raw_markdown_leak')
        expect(homeMd?.passed).toBe(false)
        expect(homeMd?.severity).toBe('error')
        expect(homeMd?.details?.violation_count).toBe(2)

        const homeNav = homePage?.visual_layout_checks?.find((c) => c.id === 'visual.header_nav_density')
        expect(homeNav?.passed).toBe(false)
        expect(homeNav?.severity).toBe('warning')
        expect(homeNav?.details?.item_count).toBe(11)

        const homeTap = homePage?.visual_layout_checks?.find((c) => c.id === 'visual.mobile_tap_targets')
        expect(homeTap?.passed).toBe(false)
        expect(homeTap?.severity).toBe('warning')
        expect(Number(homeTap?.details?.violation_count ?? 0)).toBeGreaterThanOrEqual(2)

        // 2. Pricing page passes verdict (warning-only) but warns on above_the_fold_primary for desktop & mobile
        expect(pricingPage?.verdict).toBe('passed')
        const pricingDesktopFold = pricingPage?.visual_layout_checks?.find(
          (c) => c.id === 'visual.above_the_fold_primary' && c.viewport === 'desktop',
        )
        const pricingMobileFold = pricingPage?.visual_layout_checks?.find(
          (c) => c.id === 'visual.above_the_fold_primary' && c.viewport === 'mobile',
        )
        expect(pricingDesktopFold?.passed).toBe(false)
        expect(pricingDesktopFold?.severity).toBe('warning')
        expect(pricingMobileFold?.passed).toBe(false)
        expect(pricingMobileFold?.severity).toBe('warning')

        // 3. Audit page passes verdict (warning-only) but warns on above_the_fold_primary for mobile
        expect(auditPage?.verdict).toBe('passed')
        const auditMobileFold = auditPage?.visual_layout_checks?.find(
          (c) => c.id === 'visual.above_the_fold_primary' && c.viewport === 'mobile',
        )
        expect(auditMobileFold?.passed).toBe(false)
        expect(auditMobileFold?.severity).toBe('warning')

        // 4. Clean page passes all 4 guards with zero false positives
        expect(cleanResult?.verdict).toBe('passed')
        expect(cleanResult?.visual_layout_checks?.find((c) => c.id === 'visual.raw_markdown_leak')?.passed).toBe(true)
        expect(cleanResult?.visual_layout_checks?.find((c) => c.id === 'visual.header_nav_density')?.passed).toBe(true)
        expect(cleanResult?.visual_layout_checks?.find((c) => c.id === 'visual.mobile_tap_targets')?.passed).toBe(true)
        expect(
          cleanResult?.visual_layout_checks?.find(
            (c) => c.id === 'visual.above_the_fold_primary' && c.viewport === 'desktop',
          )?.passed,
        ).toBe(true)
        expect(
          cleanResult?.visual_layout_checks?.find(
            (c) => c.id === 'visual.above_the_fold_primary' && c.viewport === 'mobile',
          )?.passed,
        ).toBe(true)
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }, 30_000)
  })
})
