import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { CliExecutionError } from '../../../core/envelope.js'
import {
  CLS_THRESHOLD,
  COMPACT_DESKTOP_VIEWPORT,
  DEFAULT_BEFORE_CLICK_TIMEOUT_MS,
  DEFAULT_DESKTOP_VIEWPORT,
  MOBILE_CONTEXT_OPTIONS,
  MOBILE_VIEWPORT,
  WALKTHROUGH_DEFAULT_RETRY_COUNT,
  WALKTHROUGH_GOTO_TIMEOUT_MS,
  WALKTHROUGH_NETWORKIDLE_TIMEOUT_MS,
  type BrowserAuditPageTarget,
  type EmptyHeroSubmitProbeResult,
  type PlaywrightBrowserLike,
  type PlaywrightContextLike,
  type PlaywrightFailedRequest,
  type PlaywrightPageAudit,
  type PlaywrightPageLike,
  type PlaywrightPageRole,
  type PlaywrightWalkthroughOptions,
  type PlaywrightWalkthroughResult,
  type VisualLayoutCheckFinding,
  type VisualLayoutDomSnapshot,
  type WalkthroughStructuredFinding,
  type ZeroJsDomSnapshot,
} from './types.js'
import {
  AUTH_AUDIT_PAGES,
  gotoWithTransientRetry,
  HTML_FAVICON_LINK_RE,
  isDynamicRoutePattern,
  isNonHtmlEndpointPath,
  isStubbedExternalAnalyticsConsoleError,
  normalizeRoutePath,
  parseAuthCookieHeader,
} from './shared.js'
import {
  evaluateCrossRouteHeaderAlignment,
  evaluateCrossRouteShellAlignment,
  evaluateVisualLayoutSnapshot,
} from './visual.js'
import {
  captureMobilePageAudit,
  captureZeroJsPageAuditWithSnapshot,
  CSP_CONSOLE_RE,
  evaluateEmptyHeroSubmitProbe,
  executeBeforeClickActions,
  handleWalkthroughRoute,
  loadPlaywrightModule,
  parseBeforeClickSelectors,
  parseBeforeWaitMs,
  probeEmptyHeroSubmitOnPage,
  resetContextStateBetweenRoutes,
  resolvePlaywrightLaunchOptions,
  rotateWalkthroughScreenshots,
  settlePageForScreenshot,
  summarizeBeforeClickActions,
  WALKTHROUGH_INIT_SCRIPT,
} from './walkthrough-browser.js'
import {
  probeFourStateInteractionOnPage,
  type FourStateInteractionProbeResult,
} from './interaction-probe.js'

function computeCollisionSafeSlug(
  relPath: string,
  claimedSlugs: Map<string, string>,
): string {
  const normalized = normalizeRoutePath(relPath)
  let base: string
  if (normalized === '/') {
    base = 'root'
  } else {
    const cleaned = normalized.replace(/^\/+/, '').replace(/[^a-zA-Z0-9_-]+/g, '-') || 'page'
    base = cleaned === 'root' ? 'route-root' : cleaned
  }
  const existing = claimedSlugs.get(base)
  if (!existing || existing === normalized) {
    claimedSlugs.set(base, normalized)
    return base
  }
  const shortHash = createHash('sha256').update(normalized).digest('hex').slice(0, 6)
  let candidate = `${base}-${shortHash}`
  let suffix = 2
  while (claimedSlugs.has(candidate) && claimedSlugs.get(candidate) !== normalized) {
    candidate = `${base}-${shortHash}-${suffix}`
    suffix += 1
  }
  claimedSlugs.set(candidate, normalized)
  return candidate
}

export async function runPlaywrightWalkthrough(
  options: PlaywrightWalkthroughOptions,
): Promise<PlaywrightWalkthroughResult> {
  const loaded = await loadPlaywrightModule(options.playwrightLoader, options.projectDir)
  if (!loaded) {
    return {
      available: false,
      reason: 'playwright_not_installed',
      hint: 'Install playwright and chromium (`pnpm add -D playwright && npx playwright install chromium`), or install `playwright-core` with `/usr/bin/chromium` or `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`.',
    }
  }

  const viewport = options.viewport ?? { ...DEFAULT_DESKTOP_VIEWPORT }
  const mobileCheck = options.mobileCheck ?? true
  const zeroJsCheck = options.zeroJsCheck ?? mobileCheck
  const authCookie = options.authCookie?.trim() || undefined
  const prodInteractionBlocked =
    options.env === 'production' && !options.allowProdInteraction
  const beforeClicks = parseBeforeClickSelectors(options.beforeClick)
  const beforeWaitMs = parseBeforeWaitMs(options.beforeWaitMs)
  const beforeClickTimeoutMs =
    typeof options.beforeClickTimeoutMs === 'number' &&
    Number.isFinite(options.beforeClickTimeoutMs) &&
    options.beforeClickTimeoutMs > 0
      ? Math.round(options.beforeClickTimeoutMs)
      : DEFAULT_BEFORE_CLICK_TIMEOUT_MS
  const gotoTimeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : WALKTHROUGH_GOTO_TIMEOUT_MS
  const gotoMaxRetries =
    typeof options.maxRetries === 'number' && Number.isFinite(options.maxRetries) && options.maxRetries >= 0
      ? Math.floor(options.maxRetries)
      : WALKTHROUGH_DEFAULT_RETRY_COUNT
  const gotoRetryBaseDelayMs = options.retryBaseDelayMs

  const tagged = new URL(options.url)
  if (!tagged.searchParams.has('utm_source')) {
    tagged.searchParams.set('utm_source', 'qa')
  }
  const taggedUrl = tagged.toString()

  const primaryLaunch = resolvePlaywrightLaunchOptions({ isCore: loaded.isCore })
  let usedChromiumPath: string | undefined = primaryLaunch.chromiumPath

  let activeCollectors = {
    consoleErrors: [] as string[],
    pageErrors: [] as string[],
    failedRequests: [] as PlaywrightFailedRequest[],
    cspViolations: [] as string[],
    apiRequestCount: 0,
  }

  let browser: PlaywrightBrowserLike
  try {
    browser = await loaded.mod.chromium.launch(primaryLaunch.launchOptions)
  } catch (err) {
    const fallbackLaunch = resolvePlaywrightLaunchOptions({ fallback: true })
    if (
      fallbackLaunch.chromiumPath &&
      fallbackLaunch.chromiumPath !== primaryLaunch.chromiumPath &&
      err instanceof Error &&
      /Executable doesn't exist|Failed to launch/i.test(err.message)
    ) {
      usedChromiumPath = fallbackLaunch.chromiumPath
      browser = await loaded.mod.chromium.launch(fallbackLaunch.launchOptions)
    } else {
      throw err
    }
  }
  if (!usedChromiumPath && typeof loaded.mod.chromium.executablePath === 'function') {
    try {
      const ep = loaded.mod.chromium.executablePath()
      if (typeof ep === 'string' && ep.trim().length > 0) {
        usedChromiumPath = ep.trim()
      }
    } catch {
      // ignore executablePath lookup errors
    }
  }
  let context: PlaywrightContextLike | undefined
  let sharedMobileContext: PlaywrightContextLike | undefined
  let sharedMobilePage: PlaywrightPageLike | undefined
  let sharedMobileUsed = false
  let sharedZeroJsContext: PlaywrightContextLike | undefined
  let sharedZeroJsPage: PlaywrightPageLike | undefined
  let sharedZeroJsUsed = false
  let supportsDedicatedMobileContext = false
  const allScreenshots: string[] = []
  const claimedRouteSlugs = new Map<string, string>()
  try {
    const targetOrigin = tagged.origin
    let page: PlaywrightPageLike
    if (typeof browser.newContext === 'function') {
      context = await browser.newContext({
        viewport,
        // Use route-based same-origin header injection when available so third-party CDNs
        // (Google Fonts, analytics beacons, etc.) are not CORS-blocked by X-AISaaS-QA.
        ...(typeof (browser as unknown as { __useExtraHeaders?: boolean }).__useExtraHeaders === 'boolean'
          ? {}
          : {}),
      })
      if (authCookie && typeof context.addCookies === 'function') {
        const parsedCookies = parseAuthCookieHeader(authCookie, targetOrigin)
        if (parsedCookies.length > 0) {
          await context.addCookies(parsedCookies)
        }
      }
      if (typeof context.route === 'function') {
        supportsDedicatedMobileContext = true
        await context.route('**/*', async (routeObj) => {
          await handleWalkthroughRoute(routeObj, targetOrigin, authCookie)
        })
      } else {
        // Lightweight mock fallback: preserve extraHTTPHeaders contract
        await context.close?.()
        context = await browser.newContext({
          viewport,
          extraHTTPHeaders: {
            'X-AISaaS-QA': '1',
            ...(authCookie ? { Cookie: authCookie } : {}),
          },
        })
        if (authCookie && typeof context.addCookies === 'function') {
          const parsedCookies = parseAuthCookieHeader(authCookie, targetOrigin)
          if (parsedCookies.length > 0) {
            await context.addCookies(parsedCookies)
          }
        }
      }
      page = await context.newPage()
    } else if (typeof browser.newPage === 'function') {
      page = await browser.newPage()
      if (typeof page.setViewportSize === 'function') {
        await page.setViewportSize(viewport)
      }
      if (typeof page.route === 'function') {
        await page.route('**/*', async (routeObj) => {
          await handleWalkthroughRoute(routeObj, targetOrigin, authCookie)
        })
      } else if (typeof page.setExtraHTTPHeaders === 'function') {
        await page.setExtraHTTPHeaders({
          'X-AISaaS-QA': '1',
          ...(authCookie ? { Cookie: authCookie } : {}),
        })
      }
    } else {
      throw new Error('Playwright browser instance supports neither newContext() nor newPage().')
    }

    page.on('console', (msg: { type?: () => string; text?: () => string }) => {
      const msgType = typeof msg?.type === 'function' ? msg.type() : ''
      const text = typeof msg?.text === 'function' ? msg.text() : String(msg)
      if (msgType === 'error') {
        if (isStubbedExternalAnalyticsConsoleError(text, targetOrigin)) {
          return
        }
        activeCollectors.consoleErrors.push(text)
        if (CSP_CONSOLE_RE.test(text)) {
          activeCollectors.cspViolations.push(text)
        }
      } else if (msgType === 'warning' && CSP_CONSOLE_RE.test(text)) {
        activeCollectors.cspViolations.push(text)
      }
    })

    page.on('pageerror', (err: unknown) => {
      activeCollectors.pageErrors.push(err instanceof Error ? err.message : String(err))
    })

    page.on(
      'request',
      (req: { url?: () => string; resourceType?: () => string; method?: () => string }) => {
        const reqUrl = typeof req?.url === 'function' ? req.url() : ''
        const resType = typeof req?.resourceType === 'function' ? req.resourceType() : ''
        const method = (typeof req?.method === 'function' ? req.method() : 'GET').toUpperCase()
        if (
          resType === 'fetch' ||
          resType === 'xhr' ||
          method !== 'GET' ||
          /\/api\//i.test(reqUrl)
        ) {
          activeCollectors.apiRequestCount += 1
        }
      },
    )

    page.on(
      'response',
      (res: { status?: () => number; url?: () => string; request?: () => { method?: () => string } }) => {
        const status = typeof res?.status === 'function' ? res.status() : 0
        if (status >= 400) {
          const reqUrl = typeof res?.url === 'function' ? res.url() : ''
          if (status === 404 && /\/favicon\.ico(\?|$)/i.test(reqUrl)) return
          const method = typeof res?.request === 'function' ? res.request()?.method?.() : undefined
          activeCollectors.failedRequests.push(method ? { url: reqUrl, status, method } : { url: reqUrl, status })
        }
      },
    )

    if (typeof page.addInitScript === 'function') {
      await page.addInitScript(WALKTHROUGH_INIT_SCRIPT)
    }

    mkdirSync(options.screenshotDir, { recursive: true })
    if (options.screenshotsDir) {
      mkdirSync(options.screenshotsDir, { recursive: true })
    }
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-')

    const ensureSharedMobileContext = async (): Promise<{
      context: PlaywrightContextLike
      page: PlaywrightPageLike
    } | null> => {
      if (sharedMobileContext && sharedMobilePage) {
        return { context: sharedMobileContext, page: sharedMobilePage }
      }
      if (typeof browser.newContext !== 'function') return null
      let mCtx = await browser.newContext({
        viewport: { ...MOBILE_CONTEXT_OPTIONS.viewport },
        isMobile: MOBILE_CONTEXT_OPTIONS.isMobile,
        hasTouch: MOBILE_CONTEXT_OPTIONS.hasTouch,
        deviceScaleFactor: MOBILE_CONTEXT_OPTIONS.deviceScaleFactor,
      })
      if (authCookie && typeof mCtx.addCookies === 'function') {
        const parsedCookies = parseAuthCookieHeader(authCookie, targetOrigin)
        if (parsedCookies.length > 0) {
          await mCtx.addCookies(parsedCookies)
        }
      }
      if (typeof mCtx.route === 'function') {
        await mCtx.route('**/*', async (routeObj) => {
          await handleWalkthroughRoute(routeObj, targetOrigin, authCookie)
        })
      } else {
        await mCtx.close?.().catch(() => {})
        mCtx = await browser.newContext({
          viewport: { ...MOBILE_CONTEXT_OPTIONS.viewport },
          isMobile: MOBILE_CONTEXT_OPTIONS.isMobile,
          hasTouch: MOBILE_CONTEXT_OPTIONS.hasTouch,
          deviceScaleFactor: MOBILE_CONTEXT_OPTIONS.deviceScaleFactor,
          extraHTTPHeaders: {
            'X-AISaaS-QA': '1',
            ...(authCookie ? { Cookie: authCookie } : {}),
          },
        })
      }
      const mPage = await mCtx.newPage()
      if (typeof mPage.addInitScript === 'function') {
        await mPage.addInitScript(WALKTHROUGH_INIT_SCRIPT)
      }
      sharedMobileContext = mCtx
      sharedMobilePage = mPage
      return { context: mCtx, page: mPage }
    }

    const ensureSharedZeroJsContext = async (): Promise<{
      context: PlaywrightContextLike
      page: PlaywrightPageLike
    } | null> => {
      if (sharedZeroJsContext && sharedZeroJsPage) {
        return { context: sharedZeroJsContext, page: sharedZeroJsPage }
      }
      if (typeof browser.newContext !== 'function') return null
      const zCtx = await browser.newContext({
        viewport: { ...viewport },
        javaScriptEnabled: false,
      })
      if (authCookie && typeof zCtx.addCookies === 'function') {
        const parsedCookies = parseAuthCookieHeader(authCookie, targetOrigin)
        if (parsedCookies.length > 0) {
          await zCtx.addCookies(parsedCookies)
        }
      }
      if (typeof zCtx.route === 'function') {
        await zCtx.route('**/*', async (routeObj) => {
          await handleWalkthroughRoute(routeObj, targetOrigin, authCookie)
        })
      }
      const zPage = await zCtx.newPage()
      sharedZeroJsContext = zCtx
      sharedZeroJsPage = zPage
      return { context: zCtx, page: zPage }
    }

    const auditSinglePage = async (
      pageUrlStr: string,
      relPath: string,
      isRoot: boolean,
      role: PlaywrightPageRole,
    ): Promise<PlaywrightPageAudit> => {
      const collectors = {
        consoleErrors: [] as string[],
        pageErrors: [] as string[],
        failedRequests: [] as PlaywrightFailedRequest[],
        cspViolations: [] as string[],
        apiRequestCount: 0,
      }
      activeCollectors = collectors

      if (!isRoot && (supportsDedicatedMobileContext || typeof context?.clearCookies === 'function')) {
        await resetContextStateBetweenRoutes({
          context,
          page,
          targetOrigin,
          authCookie,
          clearStorage: true,
        })
      }

      if (!isRoot && mobileCheck && !supportsDedicatedMobileContext && typeof page.setViewportSize === 'function') {
        await page.setViewportSize(viewport)
      }

      const gotoRes = await gotoWithTransientRetry(page, pageUrlStr, {
        waitUntil: 'domcontentloaded',
        timeoutMs: gotoTimeoutMs,
        maxRetries: gotoMaxRetries,
        baseDelayMs: gotoRetryBaseDelayMs,
        onRetry: () => {
          collectors.failedRequests.length = 0
        },
      })
      const pageStatus = typeof gotoRes?.status === 'function' ? gotoRes.status() : null

      if (typeof page.waitForLoadState === 'function') {
        await page
          .waitForLoadState('networkidle', { timeout: WALKTHROUGH_NETWORKIDLE_TIMEOUT_MS })
          .catch(() => {})
      }

      const pageBeforeClickActions =
        beforeClicks.length > 0
          ? prodInteractionBlocked
            ? beforeClicks.map((selector) => ({
                route: relPath,
                selector,
                clicked: false,
                elapsed_ms: 0,
                reason: 'PROD_GUARD_STOPPED',
              }))
            : await executeBeforeClickActions(
                page,
                relPath,
                beforeClicks,
                beforeWaitMs,
                beforeClickTimeoutMs,
              )
          : undefined

      const clsEval = await page.evaluate(() => {
        const win = globalThis as unknown as {
          __AISAAS_CLS__?: number
          __AISAAS_CLS_SOURCES__?: Array<{ selector?: string; value?: number }>
        }
        const sources = Array.isArray(win.__AISAAS_CLS_SOURCES__)
          ? win.__AISAAS_CLS_SOURCES__
              .filter((s) => s && typeof s.selector === 'string')
              .slice(0, 8)
              .map((s) => ({ selector: String(s.selector), value: Number(s.value ?? 0) }))
          : []
        if (typeof win.__AISAAS_CLS__ === 'number') {
          return { score: win.__AISAAS_CLS__, sources }
        }
        try {
          let total = 0
          const entries = performance.getEntriesByType('layout-shift') as Array<{
            value?: number
            hadRecentInput?: boolean
          }>
          for (const entry of entries) {
            if (!entry.hadRecentInput && typeof entry.value === 'number') {
              total += entry.value
            }
          }
          return { score: total, sources }
        } catch {
          return { score: 0, sources }
        }
      })
      const clsRaw =
        typeof clsEval === 'number'
          ? clsEval
          : clsEval && typeof clsEval === 'object'
            ? clsEval.score
            : 0
      const clsSources =
        clsEval && typeof clsEval === 'object' && Array.isArray(clsEval.sources)
          ? clsEval.sources
          : []
      const clsScore = Number((typeof clsRaw === 'number' && Number.isFinite(clsRaw) ? clsRaw : 0).toFixed(4))

      const desktopEvalRaw = await page.evaluate((skipToggleClick?: boolean) => {
        const vw = window.innerWidth
        const vh = window.innerHeight
        const docScrollWidth = document.documentElement.scrollWidth
        const docClientWidth = document.documentElement.clientWidth
        const overflow = docScrollWidth > vw + 1 || docScrollWidth > docClientWidth + 1
        const win = globalThis as unknown as { __AISAAS_CSP_VIOLATIONS__?: unknown }
        const cspViolations = Array.isArray(win.__AISAAS_CSP_VIOLATIONS__)
          ? win.__AISAAS_CSP_VIOLATIONS__.map(String)
          : []
        const skipTags = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'META', 'LINK'])
        const hiddenOverrides: string[] = []
        const describeEl = (el: Element): string => {
          const tag = el.tagName.toLowerCase()
          const id = el.id ? `#${el.id}` : ''
          const cls =
            typeof el.className === 'string' && el.className.trim()
              ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
              : ''
          return `${tag}${id}${cls}`
        }
        const toBox = (r: DOMRect) => ({
          left: Number(r.left.toFixed(1)),
          top: Number(r.top.toFixed(1)),
          right: Number(r.right.toFixed(1)),
          bottom: Number(r.bottom.toFixed(1)),
          width: Number(r.width.toFixed(1)),
          height: Number(r.height.toFixed(1)),
        })
        const isVisible = (el: Element | null): boolean => {
          if (!el) return false
          if (el.hasAttribute('hidden')) return false
          const style = window.getComputedStyle(el)
          if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
            return false
          }
          const rect = el.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) return false
          if (
            (style.position === 'fixed' || style.position === 'absolute') &&
            (rect.right <= 0 || rect.left >= window.innerWidth)
          ) {
            return false
          }
          let parent = el.parentElement
          while (parent && parent !== document.body && parent !== document.documentElement) {
            if (parent.hasAttribute('hidden')) return false
            const pStyle = window.getComputedStyle(parent)
            if (!pStyle || pStyle.display === 'none' || pStyle.visibility === 'hidden' || Number(pStyle.opacity) === 0) {
              return false
            }
            const clipsX = pStyle.overflowX === 'hidden' || pStyle.overflowX === 'clip'
            const clipsY = pStyle.overflowY === 'hidden' || pStyle.overflowY === 'clip'
            if (clipsX || clipsY) {
              const pRect = parent.getBoundingClientRect()
              if ((clipsX && pRect.width <= 0) || (clipsY && pRect.height <= 0)) return false
              if (
                (clipsX && (rect.right <= pRect.left || rect.left >= pRect.right)) ||
                (clipsY && (rect.bottom <= pRect.top || rect.top >= pRect.bottom))
              ) {
                return false
              }
            }
            parent = parent.parentElement
          }
          return true
        }
        try {
          const hiddenEls = document.querySelectorAll('[hidden]')
          for (const el of Array.from(hiddenEls)) {
            if (skipTags.has(el.tagName)) continue
            const computed = window.getComputedStyle(el)
            if (computed && computed.display !== 'none') {
              hiddenOverrides.push(`${describeEl(el)}[hidden]`)
            }
          }
        } catch {
          // ignore if DOM query APIs are unavailable
        }

        const overflowingElements: Array<{
          selector: string
          rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
          overflowPx: number
        }> = []
        if (overflow) {
          try {
            const bound = Math.min(vw, docClientWidth || vw)
            const seenSel = new Set<string>()
            const nodes = document.querySelectorAll('body *')
            const limit = Math.min(nodes.length, 2000)
            for (let i = 0; i < limit; i++) {
              const el = nodes[i]!
              if (!isVisible(el)) continue
              const rect = el.getBoundingClientRect()
              if (rect.right > bound + 1) {
                const sel = describeEl(el)
                if (!seenSel.has(sel)) {
                  seenSel.add(sel)
                  overflowingElements.push({
                    selector: sel,
                    rect: toBox(rect),
                    overflowPx: Number((rect.right - bound).toFixed(1)),
                  })
                }
              }
            }
            overflowingElements.sort((a, b) => b.overflowPx - a.overflowPx)
          } catch {
            // ignore DOM scan error
          }
        }

        const interactiveNodes: Element[] = []
        const seenInteractive = new Set<Element>()
        try {
          const interactiveCandidates = document.querySelectorAll(
            'header a, header button, header input, header select, nav a, nav button, nav input, nav select, [role="toolbar"] a, [role="toolbar"] button, [role="toolbar"] input, [role="toolbar"] select',
          )
          for (const el of Array.from(interactiveCandidates)) {
            if (seenInteractive.has(el)) continue
            if (el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'hidden') continue
            if (!isVisible(el)) continue
            const r = el.getBoundingClientRect()
            if (r.width <= 1 && r.height <= 1) continue
            seenInteractive.add(el)
            interactiveNodes.push(el)
            if (interactiveNodes.length >= 120) break
          }
        } catch {
          // ignore interactive scan error
        }
        const interactiveElements = interactiveNodes.map((el, idx) => {
          const ancestorIds: number[] = []
          for (let j = 0; j < interactiveNodes.length; j++) {
            if (j !== idx && interactiveNodes[j]!.contains(el)) {
              ancestorIds.push(j)
            }
          }
          const rawText = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
          const label =
            rawText ||
            el.getAttribute('aria-label')?.trim() ||
            (el as HTMLInputElement).placeholder?.trim() ||
            ''
          const container = el.closest('header, nav, [role="toolbar"]')
          return {
            id: idx,
            ...(ancestorIds.length > 0 ? { ancestorIds } : {}),
            selector: describeEl(el),
            ...(label ? { text: label.slice(0, 40) } : {}),
            ...(container ? { containerSelector: describeEl(container) } : {}),
            rect: toBox(el.getBoundingClientRect()),
          }
        })

        const textClipElements: Array<{
          selector: string
          text?: string
          scrollWidth: number
          clientWidth: number
          overflowX: string
          textOverflow: string
          rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
        }> = []
        try {
          const seenTextClip = new Set<Element>()
          const textClipCandidates = document.querySelectorAll('header a, header button, nav a, nav button')
          for (const el of Array.from(textClipCandidates)) {
            if (seenTextClip.has(el)) continue
            seenTextClip.add(el)
            if (!isVisible(el)) continue
            const r = el.getBoundingClientRect()
            if (r.width <= 1 && r.height <= 1) continue
            const hEl = el as HTMLElement
            if (hEl.clientWidth <= 0) continue
            const st = window.getComputedStyle(el)
            const rawText = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
            textClipElements.push({
              selector: describeEl(el),
              ...(rawText ? { text: rawText.slice(0, 40) } : {}),
              scrollWidth: hEl.scrollWidth,
              clientWidth: hEl.clientWidth,
              overflowX: st.overflowX || 'visible',
              textOverflow: st.textOverflow || 'clip',
              rect: toBox(r),
            })
            if (textClipElements.length >= 120) break
          }
        } catch {
          // ignore text clip scan error
        }

        const images: Array<{
          selector: string
          src: string
          alt?: string
          complete: boolean
          naturalWidth: number
          naturalHeight: number
          visible: boolean
          rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
        }> = []
        try {
          const imgNodes = document.querySelectorAll('img')
          const imgLimit = Math.min(imgNodes.length, 200)
          for (let i = 0; i < imgLimit; i++) {
            const img = imgNodes[i] as HTMLImageElement
            if (!isVisible(img)) continue
            const r = img.getBoundingClientRect()
            if (r.width <= 0 || r.height <= 0) continue
            const src = img.currentSrc || img.getAttribute('src') || ''
            const alt = img.getAttribute('alt') ?? ''
            images.push({
              selector: describeEl(img),
              src,
              ...(alt ? { alt: alt.slice(0, 60) } : {}),
              complete: Boolean(img.complete),
              naturalWidth: Number(img.naturalWidth ?? 0),
              naturalHeight: Number(img.naturalHeight ?? 0),
              visible: true,
              rect: toBox(r),
            })
          }
        } catch {
          // ignore image scan error
        }

        const contrastElements: Array<{
          selector: string
          text?: string
          color: string
          backgroundColor: string
          backgroundLayers?: string[]
          fontSizePx?: number
          fontWeight?: number
          rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
        }> = []
        try {
          const parseBgAlpha = (bg: string): number => {
            const s = (bg || '').trim().toLowerCase()
            if (!s || s === 'transparent') return 0
            const rgbaM = /^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+%?)\s*\)$/.exec(s)
            if (rgbaM?.[1]) {
              return rgbaM[1].endsWith('%') ? parseFloat(rgbaM[1]) / 100 : parseFloat(rgbaM[1])
            }
            const slashM = /\/\s*(none|[\d.]+%?)\s*\)$/.exec(s)
            if (slashM?.[1]) {
              if (slashM[1] === 'none') return 0
              return slashM[1].endsWith('%') ? parseFloat(slashM[1]) / 100 : parseFloat(slashM[1])
            }
            return 1
          }
          const parseSimpleRgb = (bg: string): { r: number; g: number; b: number; a: number } | null => {
            const s = (bg || '').trim().toLowerCase()
            const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+%?))?\s*\)$/.exec(s)
            if (!m) return null
            const r = parseFloat(m[1]!)
            const g = parseFloat(m[2]!)
            const b = parseFloat(m[3]!)
            const a = m[4] ? (m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4])) : 1
            if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
              return null
            }
            return { r, g, b, a: Math.max(0, Math.min(1, a)) }
          }
          const compositeSimpleRgbLayers = (layers: string[]): string | null => {
            let acc = { r: 255, g: 255, b: 255, a: 1 }
            for (let i = layers.length - 1; i >= 0; i -= 1) {
              const p = parseSimpleRgb(layers[i]!)
              if (!p) return null
              if (p.a >= 1) {
                acc = p
              } else {
                const outA = p.a + acc.a * (1 - p.a)
                if (outA > 0) {
                  acc = {
                    r: (p.r * p.a + acc.r * acc.a * (1 - p.a)) / outA,
                    g: (p.g * p.a + acc.g * acc.a * (1 - p.a)) / outA,
                    b: (p.b * p.a + acc.b * acc.a * (1 - p.a)) / outA,
                    a: outA,
                  }
                }
              }
            }
            return `rgb(${Math.round(acc.r)}, ${Math.round(acc.g)}, ${Math.round(acc.b)})`
          }
          const resolveEffectiveBgLayers = (el: Element): string[] | null => {
            const layers: string[] = []
            let cur: Element | null = el
            while (cur) {
              const st = window.getComputedStyle(cur)
              if (st) {
                const bgImg = st.backgroundImage
                const bg = st.backgroundColor
                const alpha = parseBgAlpha(bg)
                if (alpha >= 0.99) {
                  layers.push(bg)
                  return layers
                }
                if (bgImg && bgImg !== 'none') return null
                if (alpha > 0) {
                  layers.push(bg)
                }
              }
              cur = cur.parentElement
            }
            layers.push('rgb(255, 255, 255)')
            return layers
          }
          const seenContrast = new Set<Element>()
          const contrastNodes = document.querySelectorAll(
            'a, button, [role="button"], [role="status"], [class*="badge"], [class*="Badge"], [class*="pill"], [class*="Pill"], [data-badge], [id*="badge"], p, li, td, th, dt, dd, label, summary, h1, h2, h3, h4, h5, h6',
          )
          for (const el of Array.from(contrastNodes)) {
            if (seenContrast.has(el)) continue
            seenContrast.add(el)
            if (!isVisible(el)) continue
            if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') continue
            const rawText = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
            if (!rawText) continue
            const st = window.getComputedStyle(el)
            if (!st || !st.color) continue
            const bgLayers = resolveEffectiveBgLayers(el)
            if (!bgLayers || bgLayers.length === 0) continue
            const effectiveBg =
              bgLayers.length === 1
                ? bgLayers[0]!
                : (compositeSimpleRgbLayers(bgLayers) ?? bgLayers[0]!)
            const r = el.getBoundingClientRect()
            if (r.width <= 1 || r.height <= 1) continue
            const parsedWeight = parseInt(st.fontWeight, 10)
            const fontWeight = Number.isFinite(parsedWeight)
              ? parsedWeight
              : st.fontWeight === 'bold'
                ? 700
                : undefined
            contrastElements.push({
              selector: describeEl(el),
              text: rawText.slice(0, 40),
              color: st.color,
              backgroundColor: effectiveBg,
              ...(bgLayers.length > 1 ? { backgroundLayers: bgLayers } : {}),
              fontSizePx: parseFloat(st.fontSize) || undefined,
              fontWeight,
              rect: toBox(r),
            })
            if (contrastElements.length >= 150) break
          }
        } catch {
          // ignore contrast scan error
        }

        const agentRoot = document.querySelector('[data-agent-chat]')
        const hasAgentChat = Boolean(agentRoot)
        const agentToolChildren: Array<{
          summarySelector: string
          summaryRect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
          childSelector: string
          childRect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
        }> = []
        let agentOutputsToggle: {
          toggleSelector: string
          drawerSelector: string
          initialAriaExpanded: string | null
          initialDrawerVisible: boolean
          afterToggleClickAriaExpanded?: string | null
          afterToggleClickDrawerVisible?: boolean
          closeSelector?: string | null
          afterCloseClickAriaExpanded?: string | null
          afterCloseClickDrawerVisible?: boolean
          interactionTested?: boolean
        } | null = null
        const agentComposerTextareas: Array<{
          selector: string
          clientHeight: number
          scrollHeight: number
          clientWidth: number
          scrollWidth: number
          isEmpty: boolean
          hasPlaceholder: boolean
          rect?: { left: number; top: number; right: number; bottom: number; width: number; height: number }
        }> = []

        if (agentRoot) {
          try {
            const summaries = Array.from(
              agentRoot.querySelectorAll('.agent-tool__summary, details.agent-tool > summary'),
            )
            const seenSummaries = new Set<Element>()
            for (const summary of summaries) {
              if (seenSummaries.has(summary) || !isVisible(summary)) continue
              seenSummaries.add(summary)
              const summaryRect = summary.getBoundingClientRect()
              const summarySelector = describeEl(summary)
              const seenChildren = new Set<Element>()
              const childNodes = Array.from(
                summary.querySelectorAll('.agent-tool__pill, .agent-tool__duration, .agent-tool__status'),
              )
              for (const directChild of Array.from(summary.children)) {
                childNodes.push(directChild)
              }
              for (const child of childNodes) {
                if (seenChildren.has(child) || !isVisible(child)) continue
                seenChildren.add(child)
                const childRect = child.getBoundingClientRect()
                agentToolChildren.push({
                  summarySelector,
                  summaryRect: toBox(summaryRect),
                  childSelector: describeEl(child),
                  childRect: toBox(childRect),
                })
              }
            }

            const toggleEl = document.querySelector('[data-agent-outputs-toggle]') as HTMLElement | null
            const drawerEl = document.querySelector('[data-agent-outputs]') as HTMLElement | null
            const closeEl = document.querySelector('[data-agent-outputs-close]') as HTMLElement | null
            if (toggleEl && drawerEl && isVisible(toggleEl)) {
              const initialAriaExpanded = toggleEl.getAttribute('aria-expanded')
              const initialDrawerVisible = isVisible(drawerEl)
              if (skipToggleClick) {
                agentOutputsToggle = {
                  toggleSelector: '[data-agent-outputs-toggle]',
                  drawerSelector: '[data-agent-outputs]',
                  initialAriaExpanded,
                  initialDrawerVisible,
                  interactionTested: false,
                }
              } else {
                toggleEl.click()
                const afterToggleClickAriaExpanded = toggleEl.getAttribute('aria-expanded')
                const afterToggleClickDrawerVisible = isVisible(drawerEl)
                let afterCloseClickAriaExpanded: string | null | undefined
                let afterCloseClickDrawerVisible: boolean | undefined
                const closeVisible = Boolean(closeEl && isVisible(closeEl))
                if (afterToggleClickDrawerVisible && closeEl && closeVisible) {
                  closeEl.click()
                  afterCloseClickAriaExpanded = toggleEl.getAttribute('aria-expanded')
                  afterCloseClickDrawerVisible = isVisible(drawerEl)
                  if (initialDrawerVisible) {
                    toggleEl.click()
                  }
                } else if (afterToggleClickDrawerVisible !== initialDrawerVisible) {
                  toggleEl.click()
                }
                agentOutputsToggle = {
                  toggleSelector: '[data-agent-outputs-toggle]',
                  drawerSelector: '[data-agent-outputs]',
                  initialAriaExpanded,
                  initialDrawerVisible,
                  afterToggleClickAriaExpanded,
                  afterToggleClickDrawerVisible,
                  closeSelector: closeVisible ? '[data-agent-outputs-close]' : null,
                  ...(afterCloseClickAriaExpanded !== undefined ? { afterCloseClickAriaExpanded } : {}),
                  ...(afterCloseClickDrawerVisible !== undefined ? { afterCloseClickDrawerVisible } : {}),
                  interactionTested: true,
                }
              }
            }

            const textareas = Array.from(agentRoot.querySelectorAll('textarea'))
            for (const ta of textareas) {
              if (!isVisible(ta)) continue
              agentComposerTextareas.push({
                selector: describeEl(ta),
                clientHeight: ta.clientHeight,
                scrollHeight: ta.scrollHeight,
                clientWidth: ta.clientWidth,
                scrollWidth: ta.scrollWidth,
                isEmpty: ta.value.length === 0,
                hasPlaceholder: Boolean(ta.getAttribute('placeholder')?.trim()),
                rect: toBox(ta.getBoundingClientRect()),
              })
            }
          } catch {
            // ignore agent UI scan error
          }
        }

        const proseTextNodes: Array<{
          selector: string
          text: string
          tagName?: string
          rect?: { left: number; top: number; right: number; bottom: number; width: number; height: number }
        }> = []
        try {
          const skipProseAncestor =
            'code, pre, kbd, samp, script, style, noscript, textarea, input, select, option, svg, [contenteditable="true"], [data-allow-markdown], [data-raw-markdown]'
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
          let curNode: Node | null = walker.nextNode()
          let inspected = 0
          while (curNode && inspected < 4000 && proseTextNodes.length < 50) {
            inspected += 1
            const rawVal = curNode.nodeValue ?? ''
            if (rawVal.includes('`')) {
              const parentEl = curNode.parentElement
              if (parentEl && !parentEl.closest(skipProseAncestor) && isVisible(parentEl)) {
                const trimmed = rawVal.replace(/\s+/g, ' ').trim()
                if (trimmed) {
                  proseTextNodes.push({
                    selector: describeEl(parentEl),
                    text: trimmed.slice(0, 200),
                    tagName: parentEl.tagName.toLowerCase(),
                    rect: toBox(parentEl.getBoundingClientRect()),
                  })
                }
              }
            }
            curNode = walker.nextNode()
          }
        } catch {
          // ignore prose markdown scan error
        }

        const headerNavItems: Array<{
          selector: string
          text?: string
          rect?: { left: number; top: number; right: number; bottom: number; width: number; height: number }
        }> = []
        let headerGeometry: {
          brand_left_px: number | null
          nav_left_px: number | null
          header_height_px: number | null
          container_max_width: string | null
        } | null = null
        let shellGeometry: {
          main_left_px: number | null
          main_width_px: number | null
          main_max_width: string | null
          aside_present: boolean
          aside_left_px: number | null
          aside_width_px: number | null
          footer_left_px: number | null
          footer_width_px: number | null
          header_container_max_width: string | null
        } | null = null
        const normalizeConstrainedMaxWidth = (el: Element | null): string | null => {
          if (!el) return null
          const raw = getComputedStyle(el).maxWidth
          return raw && raw !== 'none' && raw !== '0px' && raw !== '100%' ? raw : null
        }
        const findDeepestConstrainedMaxWidth = (root: Element | null): string | null => {
          if (!root) return null
          const leafTags = new Set([
            'a',
            'button',
            'span',
            'p',
            'img',
            'svg',
            'input',
            'label',
            'script',
            'style',
            'noscript',
          ])
          let deepestMaxW: string | null = null
          let deepestDepth = -1
          const queue: Array<{ el: Element; depth: number }> = [{ el: root, depth: 0 }]
          let visited = 0
          while (queue.length > 0 && visited < 120) {
            const cur = queue.shift()!
            visited += 1
            if (!isVisible(cur.el)) continue
            const tag = cur.el.tagName.toLowerCase()
            if (cur.depth > 0 && leafTags.has(tag)) continue
            const mw = normalizeConstrainedMaxWidth(cur.el)
            if (mw) {
              const r = cur.el.getBoundingClientRect()
              if (r.width >= 200 && cur.depth >= deepestDepth) {
                deepestDepth = cur.depth
                deepestMaxW = mw
              }
            }
            if (cur.depth < 6) {
              for (const child of Array.from(cur.el.children)) {
                const cTag = child.tagName.toLowerCase()
                if (leafTags.has(cTag)) continue
                queue.push({ el: child, depth: cur.depth + 1 })
              }
            }
          }
          return deepestMaxW
        }
        let headerContainerMaxWidth: string | null = null
        try {
          const headers = Array.from(document.querySelectorAll('header')).filter(
            (h) => !h.closest('main, article, section, aside, footer') && isVisible(h),
          )
          const siteHeader = headers[0] ?? null
          if (siteHeader) {
            const hdrRect = siteHeader.getBoundingClientRect()
            const brandEl =
              siteHeader.querySelector('a[href="/"]') ??
              siteHeader.querySelector('a, button')
            const navEl = siteHeader.querySelector('nav')
            const innerContainer = siteHeader.firstElementChild as HTMLElement | null
            const containerMaxWidth =
              findDeepestConstrainedMaxWidth(siteHeader) ??
              normalizeConstrainedMaxWidth(innerContainer)
            headerContainerMaxWidth = containerMaxWidth
            headerGeometry = {
              brand_left_px:
                brandEl && isVisible(brandEl)
                  ? Math.round(brandEl.getBoundingClientRect().left * 10) / 10
                  : null,
              nav_left_px:
                navEl && isVisible(navEl)
                  ? Math.round(navEl.getBoundingClientRect().left * 10) / 10
                  : null,
              header_height_px: Math.round(hdrRect.height * 10) / 10,
              container_max_width: containerMaxWidth,
            }
            const rawItems = Array.from(
              siteHeader.querySelectorAll('a, button, [role="button"], [role="link"]'),
            ).filter((el) => {
              if (!isVisible(el)) return false
              const r = el.getBoundingClientRect()
              return r.width > 1 && r.height > 1
            })
            for (const el of rawItems) {
              const hasInteractiveAncestor = rawItems.some((other) => other !== el && other.contains(el))
              if (hasInteractiveAncestor) continue
              const rawText = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
              const label = rawText || el.getAttribute('aria-label')?.trim() || ''
              headerNavItems.push({
                selector: describeEl(el),
                ...(label ? { text: label.slice(0, 40) } : {}),
                rect: toBox(el.getBoundingClientRect()),
              })
              if (headerNavItems.length >= 60) break
            }
          }
        } catch {
          // ignore header nav density scan error
        }

        try {
          const primaryMain =
            Array.from(document.querySelectorAll('main')).find((m) => isVisible(m)) ?? null
          const primaryAside =
            Array.from(document.querySelectorAll('aside')).find((a) => isVisible(a)) ?? null
          const primaryFooter =
            Array.from(document.querySelectorAll('footer')).find(
              (f) => !f.closest('main, article, aside') && isVisible(f),
            ) ??
            Array.from(document.querySelectorAll('footer')).find((f) => isVisible(f)) ??
            null
          if (primaryMain || primaryAside || primaryFooter || headerContainerMaxWidth) {
            const mainRect = primaryMain ? primaryMain.getBoundingClientRect() : null
            const mainMaxWidth =
              normalizeConstrainedMaxWidth(primaryMain) ??
              (primaryMain && primaryMain.children.length === 1
                ? normalizeConstrainedMaxWidth(primaryMain.firstElementChild)
                : null)
            const asideRect = primaryAside ? primaryAside.getBoundingClientRect() : null
            const footerRect = primaryFooter ? primaryFooter.getBoundingClientRect() : null
            shellGeometry = {
              main_left_px: mainRect ? Math.round(mainRect.left * 10) / 10 : null,
              main_width_px: mainRect ? Math.round(mainRect.width * 10) / 10 : null,
              main_max_width: mainMaxWidth,
              aside_present: Boolean(primaryAside),
              aside_left_px: asideRect ? Math.round(asideRect.left * 10) / 10 : null,
              aside_width_px: asideRect ? Math.round(asideRect.width * 10) / 10 : null,
              footer_left_px: footerRect ? Math.round(footerRect.left * 10) / 10 : null,
              footer_width_px: footerRect ? Math.round(footerRect.width * 10) / 10 : null,
              header_container_max_width: headerContainerMaxWidth,
            }
          }
        } catch {
          // ignore shell geometry scan error
        }

        const primaryAboveFoldCandidates: Array<{
          kind: 'form' | 'pricing_card' | 'primary_cta'
          selector: string
          text?: string
          rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
        }> = []
        try {
          const seenPrimary = new Set<Element>()
          const pushPrimary = (kind: 'form' | 'pricing_card' | 'primary_cta', el: Element) => {
            if (seenPrimary.has(el) || !isVisible(el)) return
            if (el.closest('header, footer, nav')) return
            const r = el.getBoundingClientRect()
            if (r.width < 40 || r.height < 24) return
            seenPrimary.add(el)
            const rawText = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
            primaryAboveFoldCandidates.push({
              kind,
              selector: describeEl(el),
              ...(rawText ? { text: rawText.slice(0, 60) } : {}),
              rect: toBox(r),
            })
          }

          const forms = Array.from(document.querySelectorAll('main form, [data-primary-form], form'))
          for (const form of forms) {
            if (form.closest('header, footer, nav')) continue
            const hasPrimaryField = Boolean(
              form.querySelector(
                'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]), textarea',
              ),
            )
            if (!hasPrimaryField && !form.hasAttribute('data-primary-form')) continue
            pushPrimary('form', form)
            if (primaryAboveFoldCandidates.length >= 10) break
          }

          const explicitPricingCards = Array.from(
            document.querySelectorAll(
              '[data-pricing-card], [data-plan-card], [data-tier-card], [class*="pricing-card" i], [class*="plan-card" i], [class*="tier-card" i]',
            ),
          )
          for (const card of explicitPricingCards) {
            pushPrimary('pricing_card', card)
            if (primaryAboveFoldCandidates.length >= 15) break
          }

          const isPricingRoute = /\/pricing(\/|$)/i.test(window.location.pathname)
          if (isPricingRoute && explicitPricingCards.length === 0) {
            const scope = document.querySelector('main') ?? document.body
            const priceRe = /(?:\$\s*\d+|€\s*\d+|£\s*\d+|\bFree\b|\b\/\s*(?:mo|month|yr|year)\b)/i
            const candidateCards = Array.from(
              scope.querySelectorAll('article, [class*="card" i], [class*="rounded"]'),
            )
            for (const el of candidateCards) {
              if (el.closest('header, footer, nav') || !isVisible(el)) continue
              const r = el.getBoundingClientRect()
              if (r.width < 180 || r.width > vw * 0.95 || r.height < 120 || r.height > 1200) continue
              const txt = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
              if (!priceRe.test(txt)) continue
              if (!el.querySelector('button, a[href]')) continue
              if (
                Array.from(el.querySelectorAll('article, [class*="card" i]')).some(
                  (child) => child !== el && priceRe.test(child.textContent ?? '') && Boolean(child.querySelector('button, a[href]')),
                )
              ) {
                continue
              }
              pushPrimary('pricing_card', el)
              if (primaryAboveFoldCandidates.length >= 15) break
            }
          }

          const explicitCtas = Array.from(document.querySelectorAll('[data-primary-cta]'))
          for (const cta of explicitCtas) {
            pushPrimary('primary_cta', cta)
            if (primaryAboveFoldCandidates.length >= 20) break
          }
        } catch {
          // ignore above-the-fold primary scan error
        }

        return {
          overflow,
          cspViolations,
          hiddenOverrides,
          visualSnapshot: {
            viewport: 'desktop' as const,
            viewportWidth: vw,
            viewportHeight: vh,
            documentScrollWidth: docScrollWidth,
            documentClientWidth: docClientWidth,
            overflowingElements: overflowingElements.slice(0, 5),
            interactiveElements,
            textClipElements,
            images,
            contrastElements,
            proseTextNodes,
            headerNavItems,
            headerGeometry,
            shellGeometry,
            primaryAboveFoldCandidates,
            hasAgentChat,
            agentToolChildren,
            agentOutputsToggle,
            agentComposerTextareas,
          },
        }
      }, prodInteractionBlocked)

      let horizontalOverflowDesktop = false
      let domCspViolations: string[] = []
      let hiddenOverrideSelectors: string[] = []
      let desktopVisualSnapshot: VisualLayoutDomSnapshot | undefined
      if (desktopEvalRaw && typeof desktopEvalRaw === 'object') {
        const rec = desktopEvalRaw as {
          overflow?: unknown
          cspViolations?: unknown
          hiddenOverrides?: unknown
          visualSnapshot?: unknown
        }
        horizontalOverflowDesktop = Boolean(rec.overflow)
        if (Array.isArray(rec.cspViolations)) {
          domCspViolations = rec.cspViolations.map(String)
        }
        if (Array.isArray(rec.hiddenOverrides)) {
          hiddenOverrideSelectors = rec.hiddenOverrides.map(String)
        }
        if (rec.visualSnapshot && typeof rec.visualSnapshot === 'object') {
          desktopVisualSnapshot = rec.visualSnapshot as VisualLayoutDomSnapshot
        }
      } else {
        horizontalOverflowDesktop = Boolean(desktopEvalRaw)
      }

      const slug = computeCollisionSafeSlug(relPath, claimedRouteSlugs)
      if (supportsDedicatedMobileContext) {
        await settlePageForScreenshot(page)
      } else if (options.screenshotsDir && typeof page.evaluate === 'function') {
        await settlePageForScreenshot(page)
      }
      const screenshotPath = options.screenshotsDir
        ? join(options.screenshotsDir, `desktop-${slug}.png`)
        : isRoot
          ? join(options.screenshotDir, `walkthrough-${timestamp}.png`)
          : join(options.screenshotDir, `walkthrough-${slug}-${timestamp}.png`)
      await page.screenshot({ path: screenshotPath, fullPage: true, animations: 'disabled' })
      allScreenshots.push(screenshotPath)

      // Lightweight geometry-only compact desktop check at 1024x768 (no extra full-page screenshot).
      // Catches tight laptop/tablet navbar overlaps and horizontal overflow before restoring viewport.
      let compactDesktopVisualSnapshot: VisualLayoutDomSnapshot | undefined
      if (
        options.compactDesktopCheck !== false &&
        viewport.width > COMPACT_DESKTOP_VIEWPORT.width &&
        typeof page.setViewportSize === 'function'
      ) {
        try {
          await page.setViewportSize({ ...COMPACT_DESKTOP_VIEWPORT })
          const compactEvalRaw = await page.evaluate(() => {
            const vw = window.innerWidth
            const vh = window.innerHeight
            const docScrollWidth = document.documentElement.scrollWidth
            const docClientWidth = document.documentElement.clientWidth
            const overflow = docScrollWidth > vw + 1 || docScrollWidth > docClientWidth + 1

            const describeEl = (el: Element): string => {
              const tag = el.tagName.toLowerCase()
              const id = el.id ? `#${el.id}` : ''
              const cls =
                typeof el.className === 'string' && el.className.trim()
                  ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
                  : ''
              return `${tag}${id}${cls}`
            }
            const toBox = (r: DOMRect) => ({
              left: Number(r.left.toFixed(1)),
              top: Number(r.top.toFixed(1)),
              right: Number(r.right.toFixed(1)),
              bottom: Number(r.bottom.toFixed(1)),
              width: Number(r.width.toFixed(1)),
              height: Number(r.height.toFixed(1)),
            })
            const isVisible = (el: Element | null): boolean => {
              if (!el) return false
              if (el.hasAttribute('hidden')) return false
              const style = window.getComputedStyle(el)
              if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
                return false
              }
              const rect = el.getBoundingClientRect()
              if (rect.width <= 0 || rect.height <= 0) return false
              if (
                (style.position === 'fixed' || style.position === 'absolute') &&
                (rect.right <= 0 || rect.left >= window.innerWidth)
              ) {
                return false
              }
              let parent = el.parentElement
              while (parent && parent !== document.body && parent !== document.documentElement) {
                if (parent.hasAttribute('hidden')) return false
                const pStyle = window.getComputedStyle(parent)
                if (!pStyle || pStyle.display === 'none' || pStyle.visibility === 'hidden' || Number(pStyle.opacity) === 0) {
                  return false
                }
                const clipsX = pStyle.overflowX === 'hidden' || pStyle.overflowX === 'clip'
                const clipsY = pStyle.overflowY === 'hidden' || pStyle.overflowY === 'clip'
                if (clipsX || clipsY) {
                  const pRect = parent.getBoundingClientRect()
                  if ((clipsX && pRect.width <= 0) || (clipsY && pRect.height <= 0)) return false
                  if (
                    (clipsX && (rect.right <= pRect.left || rect.left >= pRect.right)) ||
                    (clipsY && (rect.bottom <= pRect.top || rect.top >= pRect.bottom))
                  ) {
                    return false
                  }
                }
                parent = parent.parentElement
              }
              return true
            }

            const overflowingElements: Array<{
              selector: string
              rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
              overflowPx: number
            }> = []
            if (overflow) {
              try {
                const bound = Math.min(vw, docClientWidth || vw)
                const seenSel = new Set<string>()
                const nodes = document.querySelectorAll('body *')
                const limit = Math.min(nodes.length, 2000)
                for (let i = 0; i < limit; i++) {
                  const el = nodes[i]!
                  if (!isVisible(el)) continue
                  const rect = el.getBoundingClientRect()
                  if (rect.right > bound + 1) {
                    const sel = describeEl(el)
                    if (!seenSel.has(sel)) {
                      seenSel.add(sel)
                      overflowingElements.push({
                        selector: sel,
                        rect: toBox(rect),
                        overflowPx: Number((rect.right - bound).toFixed(1)),
                      })
                    }
                  }
                }
                overflowingElements.sort((a, b) => b.overflowPx - a.overflowPx)
              } catch {
                // ignore DOM scan error
              }
            }

            const interactiveNodes: Element[] = []
            const seenInteractive = new Set<Element>()
            try {
              const interactiveCandidates = document.querySelectorAll(
                'header a, header button, header input, header select, nav a, nav button, nav input, nav select, [role="toolbar"] a, [role="toolbar"] button, [role="toolbar"] input, [role="toolbar"] select',
              )
              for (const el of Array.from(interactiveCandidates)) {
                if (seenInteractive.has(el)) continue
                if (el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'hidden') continue
                if (!isVisible(el)) continue
                const r = el.getBoundingClientRect()
                if (r.width <= 1 && r.height <= 1) continue
                seenInteractive.add(el)
                interactiveNodes.push(el)
                if (interactiveNodes.length >= 120) break
              }
            } catch {
              // ignore interactive scan error
            }
            const interactiveElements = interactiveNodes.map((el, idx) => {
              const ancestorIds: number[] = []
              for (let j = 0; j < interactiveNodes.length; j++) {
                if (j !== idx && interactiveNodes[j]!.contains(el)) {
                  ancestorIds.push(j)
                }
              }
              const rawText = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
              const label =
                rawText ||
                el.getAttribute('aria-label')?.trim() ||
                (el as HTMLInputElement).placeholder?.trim() ||
                ''
              const container = el.closest('header, nav, [role="toolbar"]')
              return {
                id: idx,
                ...(ancestorIds.length > 0 ? { ancestorIds } : {}),
                selector: describeEl(el),
                ...(label ? { text: label.slice(0, 40) } : {}),
                ...(container ? { containerSelector: describeEl(container) } : {}),
                rect: toBox(el.getBoundingClientRect()),
              }
            })

            const textClipElements: Array<{
              selector: string
              text?: string
              scrollWidth: number
              clientWidth: number
              overflowX: string
              textOverflow: string
              rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
            }> = []
            try {
              const seenTextClip = new Set<Element>()
              const textClipCandidates = document.querySelectorAll('header a, header button, nav a, nav button')
              for (const el of Array.from(textClipCandidates)) {
                if (seenTextClip.has(el)) continue
                seenTextClip.add(el)
                if (!isVisible(el)) continue
                const r = el.getBoundingClientRect()
                if (r.width <= 1 && r.height <= 1) continue
                const hEl = el as HTMLElement
                if (hEl.clientWidth <= 0) continue
                const st = window.getComputedStyle(el)
                const rawText = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
                textClipElements.push({
                  selector: describeEl(el),
                  ...(rawText ? { text: rawText.slice(0, 40) } : {}),
                  scrollWidth: hEl.scrollWidth,
                  clientWidth: hEl.clientWidth,
                  overflowX: st.overflowX || 'visible',
                  textOverflow: st.textOverflow || 'clip',
                  rect: toBox(r),
                })
                if (textClipElements.length >= 120) break
              }
            } catch {
              // ignore text clip scan error
            }

            return {
              overflow,
              compactDesktopSnapshot: {
                viewport: 'compact_desktop' as const,
                viewportWidth: vw,
                viewportHeight: vh,
                documentScrollWidth: docScrollWidth,
                documentClientWidth: docClientWidth,
                overflowingElements: overflowingElements.slice(0, 5),
                interactiveElements,
                textClipElements,
              },
            }
          })
          if (compactEvalRaw && typeof compactEvalRaw === 'object') {
            const rec = compactEvalRaw as {
              compactDesktopSnapshot?: unknown
              visualSnapshot?: unknown
            }
            const snap = rec.compactDesktopSnapshot ?? rec.visualSnapshot
            if (snap && typeof snap === 'object') {
              compactDesktopVisualSnapshot = snap as VisualLayoutDomSnapshot
            }
          }
        } finally {
          await page.setViewportSize(viewport).catch(() => {})
        }
      }

      let horizontalOverflowMobile = false
      let mobileDomCspViolations: string[] = []
      let mobileScreenshotPath: string | undefined
      let mobileVisualSnapshot: VisualLayoutDomSnapshot | undefined
      if (mobileCheck) {
        const candidateMobilePath = options.screenshotsDir
          ? join(options.screenshotsDir, `mobile-${slug}.png`)
          : join(options.screenshotDir, `walkthrough-${slug}-mobile-${timestamp}.png`)

        if (supportsDedicatedMobileContext) {
          // Reuse a single 390x844 mobile BrowserContext across same-origin routes
          // (clearing cookies & storage per route) to preserve warm cache while avoiding
          // desktop-to-mobile resize artifacts (sticky-header duplication / footer clipping).
          const sharedMobile = await ensureSharedMobileContext()
          if (sharedMobile && sharedMobileUsed) {
            await resetContextStateBetweenRoutes({
              context: sharedMobile.context,
              page: sharedMobile.page,
              targetOrigin,
              authCookie,
              clearStorage: true,
            })
          }
          sharedMobileUsed = true
          const mobileAudit = await captureMobilePageAudit({
            browser,
            pageUrlStr,
            targetOrigin,
            screenshotPath: candidateMobilePath,
            route: relPath,
            beforeClicks: prodInteractionBlocked ? [] : beforeClicks,
            beforeWaitMs,
            beforeClickTimeoutMs,
            timeoutMs: gotoTimeoutMs,
            maxRetries: gotoMaxRetries,
            retryBaseDelayMs: gotoRetryBaseDelayMs,
            skipAgentToggleClick: prodInteractionBlocked,
            ...(authCookie ? { authCookie } : {}),
            ...(sharedMobile
              ? { reusedContext: sharedMobile.context, reusedPage: sharedMobile.page }
              : {}),
          })
          horizontalOverflowMobile = mobileAudit.horizontalOverflowMobile
          mobileDomCspViolations = mobileAudit.mobileDomCspViolations
          mobileVisualSnapshot = mobileAudit.mobileVisualSnapshot
          if (mobileAudit.screenshotCaptured) {
            mobileScreenshotPath = candidateMobilePath
            allScreenshots.push(mobileScreenshotPath)
          }
        } else {
          if (typeof page.setViewportSize === 'function') {
            await page.setViewportSize(MOBILE_VIEWPORT)
          }
          try {
            const mobileEvalRaw = await page.evaluate(() => {
              const win = globalThis as unknown as { __AISAAS_CSP_VIOLATIONS__?: unknown }
              const cspViolations = Array.isArray(win.__AISAAS_CSP_VIOLATIONS__)
                ? win.__AISAAS_CSP_VIOLATIONS__.map(String)
                : []
              const vw = window.innerWidth
              const vh = window.innerHeight
              const docScrollWidth = document.documentElement.scrollWidth
              const docClientWidth = document.documentElement.clientWidth
              const overflow = docScrollWidth > vw + 1 || docScrollWidth > docClientWidth + 1
              return {
                overflow,
                cspViolations,
                visualSnapshot: {
                  viewport: 'mobile' as const,
                  viewportWidth: vw,
                  viewportHeight: vh,
                  documentScrollWidth: docScrollWidth,
                  documentClientWidth: docClientWidth,
                },
              }
            })
            if (mobileEvalRaw && typeof mobileEvalRaw === 'object') {
              const rec = mobileEvalRaw as {
                overflow?: unknown
                cspViolations?: unknown
                visualSnapshot?: unknown
              }
              horizontalOverflowMobile = Boolean(rec.overflow)
              if (Array.isArray(rec.cspViolations)) {
                mobileDomCspViolations = rec.cspViolations.map(String)
              }
              if (rec.visualSnapshot && typeof rec.visualSnapshot === 'object') {
                mobileVisualSnapshot = rec.visualSnapshot as VisualLayoutDomSnapshot
              }
            } else {
              horizontalOverflowMobile = Boolean(mobileEvalRaw)
            }
            if (typeof page.screenshot === 'function') {
              mobileScreenshotPath = candidateMobilePath
              await page.screenshot({ path: mobileScreenshotPath, fullPage: true, animations: 'disabled' })
              allScreenshots.push(mobileScreenshotPath)
            }
          } finally {
            if (typeof page.setViewportSize === 'function') {
              await page.setViewportSize(viewport).catch(() => {})
            }
          }
        }
      }

      const desktopVisualEval = desktopVisualSnapshot
        ? evaluateVisualLayoutSnapshot(desktopVisualSnapshot)
        : undefined
      const compactDesktopVisualEval = compactDesktopVisualSnapshot
        ? evaluateVisualLayoutSnapshot(compactDesktopVisualSnapshot)
        : undefined
      const mobileVisualEval = mobileVisualSnapshot
        ? evaluateVisualLayoutSnapshot(mobileVisualSnapshot)
        : undefined
      if (desktopVisualEval?.horizontal_overflow) {
        horizontalOverflowDesktop = true
      }
      if (mobileVisualEval?.horizontal_overflow) {
        horizontalOverflowMobile = true
      }
      let zeroJsCheckFinding: VisualLayoutCheckFinding | null = null
      let zeroJsSnapshot: ZeroJsDomSnapshot | undefined
      if (
        zeroJsCheck &&
        (supportsDedicatedMobileContext || options.zeroJsCheck === true) &&
        (isRoot || (Array.isArray(options.routes) && options.routes.length <= 5))
      ) {
        const sharedZeroJs = await ensureSharedZeroJsContext()
        if (sharedZeroJs && sharedZeroJsUsed) {
          await resetContextStateBetweenRoutes({
            context: sharedZeroJs.context,
            page: sharedZeroJs.page,
            targetOrigin,
            authCookie,
            clearStorage: false,
          })
        }
        sharedZeroJsUsed = true
        const zeroJsAudit = await captureZeroJsPageAuditWithSnapshot({
          browser,
          pageUrlStr,
          targetOrigin,
          path: relPath,
          viewport,
          timeoutMs: gotoTimeoutMs,
          maxRetries: gotoMaxRetries,
          retryBaseDelayMs: gotoRetryBaseDelayMs,
          ...(authCookie ? { authCookie } : {}),
          ...(sharedZeroJs
            ? { reusedContext: sharedZeroJs.context, reusedPage: sharedZeroJs.page }
            : {}),
        })
        zeroJsCheckFinding = zeroJsAudit?.finding ?? null
        zeroJsSnapshot = zeroJsAudit?.snapshot
      }

      const visualLayoutChecks: VisualLayoutCheckFinding[] = [
        ...(desktopVisualEval?.checks ?? []),
        ...(compactDesktopVisualEval?.checks ?? []),
        ...(mobileVisualEval?.checks ?? []),
        ...(zeroJsCheckFinding ? [zeroJsCheckFinding] : []),
      ].map((chk) => ({
        ...chk,
        details: { ...(chk.details ?? {}), path: relPath },
      }))

      let faviconFailure: string | null = null
      if (isRoot && role === 'public' && typeof page.request?.get === 'function') {
        let hasIconLink = false
        if (typeof page.content === 'function') {
          const pageHtml = await page.content().catch(() => '')
          hasIconLink = HTML_FAVICON_LINK_RE.test(pageHtml)
        }
        if (!hasIconLink) {
          const faviconUrl = `${targetOrigin}/favicon.ico`
          try {
            const favRes = await page.request.get(faviconUrl)
            const favStatus = typeof favRes?.status === 'function' ? favRes.status() : 0
            if (favStatus === 0 || favStatus >= 400) {
              const statusCode = favStatus || 404
              collectors.failedRequests.push({ url: faviconUrl, status: statusCode, method: 'GET' })
              faviconFailure = `Missing favicon: no <link rel="icon"> and GET ${faviconUrl} returned HTTP ${statusCode}`
            }
          } catch {
            collectors.failedRequests.push({ url: faviconUrl, status: 404, method: 'GET' })
            faviconFailure = `Missing favicon: no <link rel="icon"> and GET ${faviconUrl} failed`
          }
        }
      }

      const pageFindings: WalkthroughStructuredFinding[] = []
      const probeFailures: string[] = []
      let emptyHeroProbe: EmptyHeroSubmitProbeResult | undefined
      if (role === 'public' && options.emptyHeroProbe !== false && !prodInteractionBlocked) {
        const preEmptyHeroFailedReqCount = collectors.failedRequests.length
        const probeResult = await probeEmptyHeroSubmitOnPage(page, () => collectors.apiRequestCount)
        if (collectors.failedRequests.length > preEmptyHeroFailedReqCount) {
          const postEmptyHeroReqs = collectors.failedRequests.splice(preEmptyHeroFailedReqCount)
          for (const req of postEmptyHeroReqs) {
            if (req.status >= 500) {
              collectors.failedRequests.push(req)
            }
          }
        }
        if (probeResult.detected_hero_form) {
          emptyHeroProbe = probeResult
          const emptyHeroFinding = evaluateEmptyHeroSubmitProbe(probeResult, relPath)
          if (emptyHeroFinding) {
            pageFindings.push(emptyHeroFinding)
            probeFailures.push(emptyHeroFinding.message)
          }
        }
      }

      let fourStateProbe: FourStateInteractionProbeResult | undefined
      let deliverableScreenshotPath: string | undefined
      if (role === 'public' && options.probeFourState) {
        if (emptyHeroProbe?.clicked) {
          const preReloadFailedCount = collectors.failedRequests.length
          await gotoWithTransientRetry(page, pageUrlStr, {
            waitUntil: 'domcontentloaded',
            timeoutMs: gotoTimeoutMs,
            maxRetries: gotoMaxRetries,
            baseDelayMs: gotoRetryBaseDelayMs,
            onRetry: () => {
              collectors.failedRequests.length = preReloadFailedCount
            },
          })
          if (typeof page.waitForLoadState === 'function') {
            await page
              .waitForLoadState('networkidle', { timeout: WALKTHROUGH_NETWORKIDLE_TIMEOUT_MS })
              .catch(() => {})
          }
        }
        const preProbeFailedReqs = collectors.failedRequests.length
        const preProbePageErrors = collectors.pageErrors.length
        const preProbeConsoleErrors = collectors.consoleErrors.length
        fourStateProbe = await probeFourStateInteractionOnPage({
          page,
          route: relPath,
          env: options.env ?? 'local',
          screenshotDir: options.screenshotsDir ?? options.screenshotDir,
          slug,
          allowProdInteraction: options.allowProdInteraction,
        })
        const postProbeNewFailedReqs = collectors.failedRequests.slice(preProbeFailedReqs)
        const postProbeNewPageErrors = collectors.pageErrors.slice(preProbePageErrors)
        const postProbeNewConsoleErrors = collectors.consoleErrors.slice(preProbeConsoleErrors)
        const postProbeHasRuntimeError =
          postProbeNewFailedReqs.length > 0 || postProbeNewPageErrors.length > 0
        if (postProbeHasRuntimeError && fourStateProbe.verification_status !== 'unverified') {
          fourStateProbe = {
            ...fourStateProbe,
            verification_status: 'failed',
          }
        }
        if (fourStateProbe.deliverable_screenshot_path) {
          deliverableScreenshotPath = fourStateProbe.deliverable_screenshot_path
          allScreenshots.push(deliverableScreenshotPath)
        }
        for (const slop of fourStateProbe.slop_microcopy_findings) {
          pageFindings.push({
            code: 'UI_SLOP_MICROCOPY',
            severity: 'P1',
            path: relPath,
            message: slop.message,
            details: {
              raw_text: slop.raw_text,
              matched_term: slop.matched_term,
              match_kind: slop.match_kind,
            },
          })
          probeFailures.push(slop.message)
        }
        if (fourStateProbe.false_ready_detected) {
          const falseReadyMsg = `Interactive 4-state probe detected unresponsive or stuck loading state on ${relPath}`
          pageFindings.push({
            code: 'UX_FALSE_READY_OR_DEAD_ACTION',
            severity: 'P1',
            path: relPath,
            message: falseReadyMsg,
          })
          probeFailures.push(falseReadyMsg)
        } else if (fourStateProbe.verification_status === 'failed') {
          const failCode =
            fourStateProbe.skipped_reason === 'CTA_CLICK_FAILED'
              ? 'UX_CTA_CLICK_FAILED'
              : postProbeHasRuntimeError
                ? 'UX_INTERACTION_RUNTIME_ERROR'
                : 'UX_FOUR_STATE_PROBE_FAILED'
          const failMsg =
            fourStateProbe.skipped_reason === 'CTA_CLICK_FAILED'
              ? `Interactive 4-state probe failed to click primary CTA on ${relPath} (CTA_CLICK_FAILED)`
              : postProbeHasRuntimeError
                ? `Interactive 4-state probe triggered runtime error on ${relPath} (${postProbeNewFailedReqs.length} failed request(s), ${postProbeNewPageErrors.length} page error(s))`
                : `Interactive 4-state probe failed on ${relPath}${fourStateProbe.skipped_reason ? ` (${fourStateProbe.skipped_reason})` : ''}`
          pageFindings.push({
            code: failCode,
            severity: 'P1',
            path: relPath,
            message: failMsg,
            details: {
              ...(fourStateProbe.skipped_reason
                ? { skipped_reason: fourStateProbe.skipped_reason }
                : {}),
              failed_requests_during_probe: postProbeNewFailedReqs.length,
              page_errors_during_probe: postProbeNewPageErrors.length,
              console_errors_during_probe: postProbeNewConsoleErrors.length,
            },
          })
          probeFailures.push(failMsg)
        }
      }

      const cspViolations = Array.from(
        new Set([...collectors.cspViolations, ...domCspViolations, ...mobileDomCspViolations]),
      )

      const nonFaviconFailedRequests = collectors.failedRequests.filter(
        (r) => !(faviconFailure && /\/favicon\.ico(\?|$)/i.test(r.url)),
      )

      const pageFailures: string[] = []
      if (pageStatus !== null && pageStatus >= 400) {
        pageFailures.push(`HTTP ${pageStatus} on ${relPath}`)
      }
      if (collectors.pageErrors.length > 0) {
        pageFailures.push(`${collectors.pageErrors.length} uncaught page error(s)`)
      }
      if (collectors.consoleErrors.length > 0) {
        pageFailures.push(`${collectors.consoleErrors.length} console error(s)`)
      }
      if (nonFaviconFailedRequests.length > 0) {
        pageFailures.push(
          `${nonFaviconFailedRequests.length} failed request(s): ${nonFaviconFailedRequests
            .slice(0, 3)
            .map((r) => `${r.method ?? 'GET'} ${r.status} ${r.url}`)
            .join(', ')}`,
        )
      }
      if (cspViolations.length > 0) {
        pageFailures.push(`${cspViolations.length} CSP violation(s): ${cspViolations.slice(0, 2).join('; ')}`)
      }
      if (hiddenOverrideSelectors.length > 0) {
        pageFailures.push(
          `${hiddenOverrideSelectors.length} [hidden] CSS override leak(s): ${hiddenOverrideSelectors.slice(0, 5).join(', ')}`,
        )
      }
      if (clsScore > CLS_THRESHOLD) {
        const topSources = clsSources
          .sort((a, b) => b.value - a.value)
          .slice(0, 3)
          .map((s) => `${s.selector} (+${s.value})`)
        const sourceSuffix = topSources.length > 0 ? ` [shifted: ${topSources.join(', ')}]` : ''
        pageFailures.push(`CLS score ${clsScore} exceeds ${CLS_THRESHOLD} threshold${sourceSuffix}`)
      }
      const hasDesktopOverflowVisualFailure = Boolean(
        desktopVisualEval?.checks.some((c) => c.id === 'visual.horizontal_overflow' && !c.passed),
      )
      const hasMobileOverflowVisualFailure = Boolean(
        mobileVisualEval?.checks.some((c) => c.id === 'visual.horizontal_overflow' && !c.passed),
      )
      if (horizontalOverflowDesktop && !hasDesktopOverflowVisualFailure) {
        pageFailures.push(`Desktop horizontal overflow detected at ${viewport.width}x${viewport.height}`)
      }
      if (horizontalOverflowMobile && !hasMobileOverflowVisualFailure) {
        pageFailures.push(`Mobile horizontal overflow detected at ${MOBILE_VIEWPORT.width}x${MOBILE_VIEWPORT.height}`)
      }
      for (const vf of [
        ...(desktopVisualEval?.failures ?? []),
        ...(compactDesktopVisualEval?.failures ?? []),
        ...(mobileVisualEval?.failures ?? []),
      ]) {
        pageFailures.push(vf)
      }
      if (zeroJsCheckFinding && !zeroJsCheckFinding.passed) {
        pageFailures.push(zeroJsCheckFinding.message)
      }
      if (faviconFailure) {
        pageFailures.push(faviconFailure)
      }
      pageFailures.push(...probeFailures)

      return {
        path: relPath,
        role,
        url: pageUrlStr,
        status: pageStatus,
        cls_score: clsScore,
        ...(clsSources.length > 0 ? { cls_sources: clsSources } : {}),
        console_errors: collectors.consoleErrors,
        page_errors: collectors.pageErrors,
        failed_requests: collectors.failedRequests,
        csp_violations: cspViolations,
        hidden_override_count: hiddenOverrideSelectors.length,
        hidden_override_selectors: hiddenOverrideSelectors,
        horizontal_overflow_desktop: horizontalOverflowDesktop,
        horizontal_overflow_mobile: horizontalOverflowMobile,
        desktop_overflow: horizontalOverflowDesktop,
        mobile_overflow: horizontalOverflowMobile,
        screenshot_path: screenshotPath,
        ...(mobileScreenshotPath ? { mobile_screenshot_path: mobileScreenshotPath } : {}),
        ...(deliverableScreenshotPath
          ? { deliverable_screenshot_path: deliverableScreenshotPath }
          : {}),
        verdict: pageFailures.length > 0 ? 'failed' : 'passed',
        failures: pageFailures,
        ...(pageFindings.length > 0 ? { findings: pageFindings } : {}),
        ...(emptyHeroProbe ? { empty_hero_probe: emptyHeroProbe } : {}),
        ...(fourStateProbe ? { four_state_probe: fourStateProbe } : {}),
        ...(desktopVisualSnapshot ? { desktop_snapshot: desktopVisualSnapshot } : {}),
        ...(compactDesktopVisualSnapshot
          ? { compact_desktop_snapshot: compactDesktopVisualSnapshot }
          : {}),
        ...(mobileVisualSnapshot ? { mobile_snapshot: mobileVisualSnapshot } : {}),
        ...(zeroJsSnapshot ? { zero_js_snapshot: zeroJsSnapshot } : {}),
        ...(desktopVisualSnapshot?.headerGeometry
          ? { header_geometry: desktopVisualSnapshot.headerGeometry }
          : {}),
        ...(desktopVisualSnapshot?.shellGeometry
          ? { shell_geometry: desktopVisualSnapshot.shellGeometry }
          : {}),
        ...(visualLayoutChecks.length > 0 ? { visual_layout_checks: visualLayoutChecks } : {}),
        ...(pageBeforeClickActions ? { before_click_actions: pageBeforeClickActions } : {}),
      }
    }

    const hasScopedRoutes = Array.isArray(options.routes) && options.routes.length > 0
    if (hasScopedRoutes) {
      const scopedTargets: BrowserAuditPageTarget[] = []
      const seenScoped = new Set<string>()
      const skippedScopedNonHtml: string[] = []
      for (const rawRoute of options.routes ?? []) {
        const targetPath = typeof rawRoute === 'string' ? rawRoute : rawRoute.path
        const normalized = normalizeRoutePath(targetPath)
        if (isDynamicRoutePattern(normalized)) continue
        if (isNonHtmlEndpointPath(normalized)) {
          if (!skippedScopedNonHtml.includes(normalized)) skippedScopedNonHtml.push(normalized)
          continue
        }
        if (seenScoped.has(normalized)) continue
        seenScoped.add(normalized)
        const targetRole: PlaywrightPageRole =
          typeof rawRoute === 'string'
            ? AUTH_AUDIT_PAGES.has(normalized)
              ? 'auth'
              : 'public'
            : rawRoute.role
        scopedTargets.push({ path: normalized, role: targetRole })
      }
      if (scopedTargets.length === 0) {
        throw new CliExecutionError({
          code: 'NO_VALID_WALKTHROUGH_ROUTES',
          category: 'args',
          reason: 'No valid HTML routes remain after filtering --routes.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const pages: PlaywrightPageAudit[] = []
      for (let i = 0; i < scopedTargets.length; i++) {
        const target = scopedTargets[i]!
        const routeUrl = new URL(target.path, targetOrigin)
        if (!routeUrl.searchParams.has('utm_source')) {
          routeUrl.searchParams.set('utm_source', 'qa')
        }
        const audit = await auditSinglePage(routeUrl.toString(), target.path, i === 0, target.role)
        pages.push(audit)
      }

      const primaryAudit = pages[0]!
      const selectedRoutePaths = scopedTargets.map((t) => t.path)
      const consoleErrors = pages.flatMap((p) => p.console_errors)
      const pageErrors = pages.flatMap((p) => p.page_errors)
      const failedRequests = pages.flatMap((p) => p.failed_requests)
      const cspViolations = pages.flatMap((p) => p.csp_violations)
      const hiddenOverrideSelectors = pages.flatMap((p) =>
        p.hidden_override_selectors.map((sel) => (p.path === primaryAudit.path ? sel : `${p.path}:${sel}`)),
      )
      const failures = pages.flatMap((p, idx) =>
        idx === 0 ? p.failures : p.failures.map((f) => `[${p.path}] ${f}`),
      )
      const crossHeaderCheck = evaluateCrossRouteHeaderAlignment(pages)
      const crossShellCheck = evaluateCrossRouteShellAlignment(pages)
      const allVisualChecks = [
        ...pages.flatMap((p) => p.visual_layout_checks ?? []),
        ...(crossHeaderCheck ? [crossHeaderCheck] : []),
        ...(crossShellCheck ? [crossShellCheck] : []),
      ]
      if (crossHeaderCheck && !crossHeaderCheck.passed) {
        failures.push(crossHeaderCheck.message)
      }
      if (crossShellCheck && !crossShellCheck.passed) {
        failures.push(crossShellCheck.message)
      }
      const allFindings = pages.flatMap((p) => p.findings ?? [])
      const maxCls = Math.max(...pages.map((p) => p.cls_score))
      const anyDesktopOverflow = pages.some((p) => p.horizontal_overflow_desktop)
      const anyMobileOverflow = pages.some((p) => p.horizontal_overflow_mobile)

      return {
        available: true,
        url: primaryAudit.url,
        viewport,
        verdict: failures.length > 0 ? 'failed' : 'passed',
        ...(authCookie ? { authenticated: true } : {}),
        console_errors: consoleErrors,
        page_errors: pageErrors,
        failed_requests: failedRequests,
        csp_violations: cspViolations,
        hidden_override_count: hiddenOverrideSelectors.length,
        hidden_override_selectors: hiddenOverrideSelectors,
        cls_score: maxCls,
        horizontal_overflow_desktop: anyDesktopOverflow,
        horizontal_overflow_mobile: anyMobileOverflow,
        desktop_overflow: anyDesktopOverflow,
        mobile_overflow: anyMobileOverflow,
        screenshot_path: primaryAudit.screenshot_path,
        ...(primaryAudit.mobile_screenshot_path
          ? { mobile_screenshot_path: primaryAudit.mobile_screenshot_path }
          : {}),
        screenshots: allScreenshots,
        ...(usedChromiumPath ? { chromium_path: usedChromiumPath } : {}),
        failures,
        ...(allFindings.length > 0 ? { findings: allFindings } : {}),
        selected_routes: selectedRoutePaths,
        ...(allVisualChecks.length > 0 ? { visual_layout_checks: allVisualChecks } : {}),
        pages,
        ...(pages.some((p) => p.four_state_probe)
          ? {
              four_state_probes: pages
                .map((p) => p.four_state_probe)
                .filter((x): x is FourStateInteractionProbeResult => Boolean(x)),
            }
          : {}),
        ...(skippedScopedNonHtml.length > 0
          ? { skipped_non_html_paths: skippedScopedNonHtml.sort() }
          : {}),
        ...(beforeClicks.length > 0
          ? (() => {
              const allBeforeActions = pages.flatMap((p) => p.before_click_actions ?? [])
              return {
                before_click_actions: allBeforeActions,
                before_click_summary: summarizeBeforeClickActions(beforeClicks, allBeforeActions),
              }
            })()
          : {}),
      }
    }

    const rootPath = normalizeRoutePath(tagged.pathname)
    const rootRole: PlaywrightPageRole = AUTH_AUDIT_PAGES.has(rootPath) ? 'auth' : 'public'
    const rootAudit = await auditSinglePage(taggedUrl, rootPath, true, rootRole)

    const hasExtraPaths = Array.isArray(options.extraPaths) && options.extraPaths.length > 0
    if (!hasExtraPaths) {
      return {
        available: true,
        url: taggedUrl,
        viewport,
        verdict: rootAudit.verdict,
        ...(authCookie ? { authenticated: true } : {}),
        console_errors: rootAudit.console_errors,
        page_errors: rootAudit.page_errors,
        failed_requests: rootAudit.failed_requests,
        csp_violations: rootAudit.csp_violations,
        hidden_override_count: rootAudit.hidden_override_count,
        hidden_override_selectors: rootAudit.hidden_override_selectors,
        cls_score: rootAudit.cls_score,
        horizontal_overflow_desktop: rootAudit.horizontal_overflow_desktop,
        horizontal_overflow_mobile: rootAudit.horizontal_overflow_mobile,
        desktop_overflow: rootAudit.desktop_overflow,
        mobile_overflow: rootAudit.mobile_overflow,
        screenshot_path: rootAudit.screenshot_path,
        ...(rootAudit.mobile_screenshot_path
          ? { mobile_screenshot_path: rootAudit.mobile_screenshot_path }
          : {}),
        screenshots: allScreenshots,
        ...(usedChromiumPath ? { chromium_path: usedChromiumPath } : {}),
        failures: rootAudit.failures,
        ...(rootAudit.findings && rootAudit.findings.length > 0
          ? { findings: rootAudit.findings }
          : {}),
        ...(rootAudit.visual_layout_checks && rootAudit.visual_layout_checks.length > 0
          ? { visual_layout_checks: rootAudit.visual_layout_checks }
          : {}),
        root_audit: rootAudit,
        ...(rootAudit.four_state_probe ? { four_state_probes: [rootAudit.four_state_probe] } : {}),
        ...(rootAudit.before_click_actions
          ? {
              before_click_actions: rootAudit.before_click_actions,
              before_click_summary: summarizeBeforeClickActions(
                beforeClicks,
                rootAudit.before_click_actions,
              ),
            }
          : {}),
      }
    }

    const pages: PlaywrightPageAudit[] = [rootAudit]
    const visited = new Set<string>([rootPath])
    const skippedExtraNonHtml: string[] = []
    for (const rawExtra of options.extraPaths ?? []) {
      const targetPath = typeof rawExtra === 'string' ? rawExtra : rawExtra.path
      const normalized = normalizeRoutePath(targetPath)
      if (isDynamicRoutePattern(normalized)) continue
      if (isNonHtmlEndpointPath(normalized)) {
        if (!skippedExtraNonHtml.includes(normalized)) skippedExtraNonHtml.push(normalized)
        continue
      }
      if (visited.has(normalized)) continue
      visited.add(normalized)
      const targetRole: PlaywrightPageRole =
        typeof rawExtra === 'string'
          ? AUTH_AUDIT_PAGES.has(normalized)
            ? 'auth'
            : 'public'
          : rawExtra.role
      const extraUrl = new URL(normalized, targetOrigin)
      if (!extraUrl.searchParams.has('utm_source')) {
        extraUrl.searchParams.set('utm_source', 'qa')
      }
      const audit = await auditSinglePage(extraUrl.toString(), normalized, false, targetRole)
      pages.push(audit)
    }

    const consoleErrors = pages.flatMap((p) => p.console_errors)
    const pageErrors = pages.flatMap((p) => p.page_errors)
    const failedRequests = pages.flatMap((p) => p.failed_requests)
    const cspViolations = pages.flatMap((p) => p.csp_violations)
    const hiddenOverrideSelectors = pages.flatMap((p) =>
      p.hidden_override_selectors.map((sel) => (p.path === rootPath ? sel : `${p.path}:${sel}`)),
    )
    const failures = [
      ...rootAudit.failures,
      ...pages.slice(1).flatMap((p) => p.failures.map((f) => `[${p.path}] ${f}`)),
    ]
    const crossHeaderCheck = evaluateCrossRouteHeaderAlignment(pages)
    const crossShellCheck = evaluateCrossRouteShellAlignment(pages)
    const allVisualChecks = [
      ...pages.flatMap((p) => p.visual_layout_checks ?? []),
      ...(crossHeaderCheck ? [crossHeaderCheck] : []),
      ...(crossShellCheck ? [crossShellCheck] : []),
    ]
    if (crossHeaderCheck && !crossHeaderCheck.passed) {
      failures.push(crossHeaderCheck.message)
    }
    if (crossShellCheck && !crossShellCheck.passed) {
      failures.push(crossShellCheck.message)
    }
    const allFindings = pages.flatMap((p) => p.findings ?? [])
    const maxCls = Math.max(...pages.map((p) => p.cls_score))
    const anyDesktopOverflow = pages.some((p) => p.horizontal_overflow_desktop)
    const anyMobileOverflow = pages.some((p) => p.horizontal_overflow_mobile)

    return {
      available: true,
      url: taggedUrl,
      viewport,
      verdict: failures.length > 0 ? 'failed' : 'passed',
      ...(authCookie ? { authenticated: true } : {}),
      console_errors: consoleErrors,
      page_errors: pageErrors,
      failed_requests: failedRequests,
      csp_violations: cspViolations,
      hidden_override_count: hiddenOverrideSelectors.length,
      hidden_override_selectors: hiddenOverrideSelectors,
      cls_score: maxCls,
      horizontal_overflow_desktop: anyDesktopOverflow,
      horizontal_overflow_mobile: anyMobileOverflow,
      desktop_overflow: anyDesktopOverflow,
      mobile_overflow: anyMobileOverflow,
      screenshot_path: rootAudit.screenshot_path,
      ...(rootAudit.mobile_screenshot_path
        ? { mobile_screenshot_path: rootAudit.mobile_screenshot_path }
        : {}),
      screenshots: allScreenshots,
      ...(usedChromiumPath ? { chromium_path: usedChromiumPath } : {}),
      failures,
      ...(allFindings.length > 0 ? { findings: allFindings } : {}),
      ...(allVisualChecks.length > 0 ? { visual_layout_checks: allVisualChecks } : {}),
      pages,
      ...(pages.some((p) => p.four_state_probe)
        ? {
            four_state_probes: pages
              .map((p) => p.four_state_probe)
              .filter((x): x is FourStateInteractionProbeResult => Boolean(x)),
          }
        : {}),
      ...(skippedExtraNonHtml.length > 0
        ? { skipped_non_html_paths: skippedExtraNonHtml.sort() }
        : {}),
      ...(beforeClicks.length > 0
        ? (() => {
            const allBeforeActions = pages.flatMap((p) => p.before_click_actions ?? [])
            return {
              before_click_actions: allBeforeActions,
              before_click_summary: summarizeBeforeClickActions(beforeClicks, allBeforeActions),
            }
          })()
        : {}),
    }
  } finally {
    if (!options.screenshotsDir && allScreenshots.length > 0) {
      rotateWalkthroughScreenshots(options.screenshotDir)
    }
    if (sharedMobileContext && typeof sharedMobileContext.close === 'function') {
      await sharedMobileContext.close().catch(() => {})
    }
    if (sharedZeroJsContext && typeof sharedZeroJsContext.close === 'function') {
      await sharedZeroJsContext.close().catch(() => {})
    }
    if (context && typeof context.close === 'function') {
      await context.close().catch(() => {})
    }
    await browser.close().catch(() => {})
  }
}
