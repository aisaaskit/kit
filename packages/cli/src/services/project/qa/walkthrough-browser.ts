import { existsSync, readdirSync, unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { resolveMonorepoRoot } from '../../../core/constants.js'
import { CliExecutionError } from '../../../core/envelope.js'
import { resolveFallbackChromiumPath } from '../business-journey.js'
import {
  DEFAULT_BEFORE_CLICK_TIMEOUT_MS,
  DEFAULT_BEFORE_WAIT_MS,
  DEFAULT_DESKTOP_VIEWPORT,
  DEFAULT_WALKTHROUGH_SCREENSHOT_KEEP_RUNS,
  MAX_BEFORE_WAIT_MS,
  MOBILE_CONTEXT_OPTIONS,
  WALKTHROUGH_GOTO_TIMEOUT_MS,
  WALKTHROUGH_MAX_TIMEOUT_MS,
  WALKTHROUGH_MIN_TIMEOUT_MS,
  WALKTHROUGH_NETWORKIDLE_TIMEOUT_MS,
  type EmptyHeroSubmitProbeResult,
  type PlaywrightBrowserLike,
  type PlaywrightContextLike,
  type PlaywrightModuleLike,
  type PlaywrightPageLike,
  type PlaywrightRouteLike,
  type VisualLayoutCheckFinding,
  type VisualLayoutDomSnapshot,
  type WalkthroughBeforeClickAction,
  type WalkthroughBeforeClickSummary,
  type WalkthroughStructuredFinding,
  type ZeroJsDomSnapshot,
} from './types.js'
import { gotoWithTransientRetry, isExternalAnalyticsUrl, parseAuthCookieHeader } from './shared.js'
import { evaluateZeroJsSnapshot } from './visual.js'

export function parseBeforeClickSelectors(raw: string | readonly string[] | undefined): string[] {
  if (!raw) return []
  const items = Array.isArray(raw) ? raw : [raw]
  const out: string[] = []
  for (const entry of items) {
    if (typeof entry !== 'string') continue
    let current = ''
    let depthBracket = 0
    let depthParen = 0
    let quote: '"' | "'" | null = null
    for (let i = 0; i < entry.length; i++) {
      const ch = entry[i]
      if (quote) {
        current += ch
        if (ch === quote && entry[i - 1] !== '\\') quote = null
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        current += ch
        continue
      }
      if (ch === '[') depthBracket++
      else if (ch === ']' && depthBracket > 0) depthBracket--
      else if (ch === '(') depthParen++
      else if (ch === ')' && depthParen > 0) depthParen--

      if (ch === ',' && depthBracket === 0 && depthParen === 0) {
        const trimmed = current.trim()
        if (trimmed) out.push(trimmed)
        current = ''
      } else {
        current += ch
      }
    }
    const trimmed = current.trim()
    if (trimmed) out.push(trimmed)
  }
  return out
}

export function parseBeforeWaitMs(raw: string | number | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_BEFORE_WAIT_MS
  const parsed = typeof raw === 'number' ? raw : Number(raw.trim())
  if (!Number.isFinite(parsed)) {
    throw new CliExecutionError({
      code: 'INVALID_BEFORE_WAIT_MS',
      category: 'args',
      reason: `Invalid --before-wait-ms "${raw}". Expected a number between 0 and ${MAX_BEFORE_WAIT_MS}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return Math.max(0, Math.min(MAX_BEFORE_WAIT_MS, Math.round(parsed)))
}

export function parseWalkthroughTimeoutMs(raw: string | number | undefined): number {
  if (raw === undefined || raw === '') return WALKTHROUGH_GOTO_TIMEOUT_MS
  const parsed = typeof raw === 'number' ? raw : Number(raw.trim())
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new CliExecutionError({
      code: 'INVALID_TIMEOUT_MS',
      category: 'args',
      reason: `Invalid --timeout-ms "${raw}". Expected a positive number between ${WALKTHROUGH_MIN_TIMEOUT_MS} and ${WALKTHROUGH_MAX_TIMEOUT_MS}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return Math.max(WALKTHROUGH_MIN_TIMEOUT_MS, Math.min(WALKTHROUGH_MAX_TIMEOUT_MS, Math.round(parsed)))
}

export function sanitizeBeforeClickErrorReason(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const stripped = raw.replace(/\x1b\[[0-9;]*m/g, '')
  return (
    stripped
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  )
}

export function summarizeBeforeClickActions(
  selectors: readonly string[],
  actions: readonly WalkthroughBeforeClickAction[],
): WalkthroughBeforeClickSummary {
  const clickedRoutes: string[] = []
  const skippedRoutes: string[] = []
  const seenClicked = new Set<string>()
  const seenSkipped = new Set<string>()
  let clicked = 0
  let skipped = 0

  for (const action of actions) {
    if (action.clicked) {
      clicked += 1
      if (!seenClicked.has(action.route)) {
        seenClicked.add(action.route)
        clickedRoutes.push(action.route)
      }
    } else {
      skipped += 1
      if (!seenSkipped.has(action.route)) {
        seenSkipped.add(action.route)
        skippedRoutes.push(action.route)
      }
    }
  }

  return {
    selectors: [...selectors],
    total_attempts: actions.length,
    clicked,
    skipped,
    clicked_routes: clickedRoutes,
    skipped_routes: skippedRoutes,
  }
}

export async function executeBeforeClickActions(
  page: PlaywrightPageLike,
  route: string,
  selectors: readonly string[],
  waitMs: number,
  timeoutMs: number,
): Promise<WalkthroughBeforeClickAction[]> {
  const actions: WalkthroughBeforeClickAction[] = []
  for (const selector of selectors) {
    const startedAt = Date.now()
    if (typeof page.locator !== 'function') {
      actions.push({
        route,
        selector,
        clicked: false,
        elapsed_ms: Date.now() - startedAt,
        reason: 'locator_unsupported',
      })
      continue
    }

    try {
      const rawLocator = page.locator(selector)
      const target = typeof rawLocator.first === 'function' ? rawLocator.first() : rawLocator

      if (typeof target.waitFor === 'function') {
        try {
          await target.waitFor({ state: 'visible', timeout: timeoutMs })
        } catch (err) {
          const concise =
            err instanceof Error && err.message ? sanitizeBeforeClickErrorReason(err.message) : ''
          actions.push({
            route,
            selector,
            clicked: false,
            elapsed_ms: Date.now() - startedAt,
            reason: concise
              ? `not_visible_or_not_found: ${concise}`
              : `not_visible_or_not_found within ${timeoutMs}ms`,
          })
          continue
        }
      } else if (typeof target.isVisible === 'function') {
        const visible = await target.isVisible({ timeout: timeoutMs }).catch(() => false)
        if (!visible) {
          actions.push({
            route,
            selector,
            clicked: false,
            elapsed_ms: Date.now() - startedAt,
            reason: 'not_visible_or_not_found',
          })
          continue
        }
      }

      await target.click({ timeout: timeoutMs })
      if (waitMs > 0) {
        if (typeof page.waitForTimeout === 'function') {
          await page.waitForTimeout(waitMs)
        } else {
          await new Promise((r) => setTimeout(r, waitMs))
        }
      }
      actions.push({
        route,
        selector,
        clicked: true,
        elapsed_ms: Date.now() - startedAt,
      })
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err)
      const concise = sanitizeBeforeClickErrorReason(rawMsg)
      actions.push({
        route,
        selector,
        clicked: false,
        elapsed_ms: Date.now() - startedAt,
        reason: concise || 'click_failed',
      })
    }
  }
  return actions
}

export function parseViewport(raw?: string): { width: number; height: number } {
  if (!raw) return { ...DEFAULT_DESKTOP_VIEWPORT }
  const match = /^(\d+)x(\d+)$/i.exec(raw.trim())
  if (!match) {
    throw new CliExecutionError({
      code: 'INVALID_VIEWPORT',
      category: 'args',
      reason: `Invalid --viewport "${raw}". Expected <width>x<height> (e.g. 1280x800).`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new CliExecutionError({
      code: 'INVALID_VIEWPORT',
      category: 'args',
      reason: `Invalid --viewport "${raw}". Width and height must be positive integers.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return { width, height }
}

function extractPlaywrightModule(mod: unknown): PlaywrightModuleLike | null {
  if (!mod || typeof mod !== 'object') return null
  const record = mod as { chromium?: unknown; default?: { chromium?: unknown } }
  const candidate = record.chromium ? record : record.default
  if (
    candidate &&
    candidate.chromium &&
    typeof (candidate.chromium as { launch?: unknown }).launch === 'function'
  ) {
    return candidate as PlaywrightModuleLike
  }
  return null
}

export async function loadPlaywrightModule(
  customLoader?: () => Promise<any>,
  projectDir?: string,
): Promise<{ mod: PlaywrightModuleLike; isCore: boolean } | null> {
  if (customLoader) {
    try {
      const loaded = await customLoader()
      const mod = extractPlaywrightModule(loaded)
      return mod ? { mod, isCore: false } : null
    } catch {
      return null
    }
  }

  const req = createRequire(import.meta.url)

  const tryPath = async (candidatePath: string): Promise<{ mod: PlaywrightModuleLike; isCore: boolean } | null> => {
    if (!existsSync(candidatePath)) return null
    const isCore = candidatePath.includes('playwright-core')
    try {
      const loaded = req(candidatePath)
      const mod = extractPlaywrightModule(loaded)
      if (mod) return { mod, isCore }
    } catch {
      // fall through to ESM import
    }
    try {
      const loaded = await import(pathToFileURL(candidatePath).href)
      const mod = extractPlaywrightModule(loaded)
      if (mod) return { mod, isCore }
    } catch {
      // ignore
    }
    return null
  }

  if (process.env.AISAAS_PLAYWRIGHT_PATH) {
    const resolved = await tryPath(resolve(process.env.AISAAS_PLAYWRIGHT_PATH))
    if (resolved) return resolved
  }

  if (projectDir) {
    for (const pkg of ['playwright', 'playwright-core']) {
      const local = await tryPath(resolve(projectDir, 'node_modules', pkg))
      if (local) return local
    }
  }

  for (const pkg of ['playwright', 'playwright-core'] as const) {
    try {
      const resolvedPkgPath = req.resolve(pkg)
      const resolved = await tryPath(resolvedPkgPath)
      if (resolved) return resolved
    } catch {
      // try ESM import next
    }
    try {
      const pkgName: string = pkg
      const loaded = await import(pkgName)
      const mod = extractPlaywrightModule(loaded)
      if (mod) return { mod, isCore: pkg === 'playwright-core' }
    } catch {
      // try next package
    }
  }

  // Search CLI package ancestors and bundled/monorepo node_modules roots
  const cliBundledRoots: string[] = []
  let cliCursor = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
  for (let i = 0; i < 6; i++) {
    cliBundledRoots.push(join(cliCursor, 'node_modules'))
    const parent = dirname(cliCursor)
    if (parent === cliCursor) break
    cliCursor = parent
  }
  const monorepoNodeModules = join(resolveMonorepoRoot(), 'node_modules')
  if (!cliBundledRoots.includes(monorepoNodeModules)) {
    cliBundledRoots.push(monorepoNodeModules)
  }

  const execGlobalNodeModules = resolve(dirname(process.execPath), '..', 'lib', 'node_modules')
  const globalRoots = Array.from(
    new Set(
      [
        ...cliBundledRoots,
        ...(process.env.NODE_PATH ? process.env.NODE_PATH.split(delimiter).filter(Boolean) : []),
        execGlobalNodeModules,
        '/usr/local/lib/node_modules',
        '/usr/lib/node_modules',
        process.env.HOME ? join(process.env.HOME, '.npm-global', 'lib', 'node_modules') : '',
      ].filter(Boolean),
    ),
  )

  for (const root of globalRoots) {
    for (const pkg of ['playwright', 'playwright-core'] as const) {
      const resolved = await tryPath(join(root, pkg))
      if (resolved) return resolved
    }
  }

  return null
}

export const WALKTHROUGH_INIT_SCRIPT = `(() => {
  window.__AISAAS_CLS__ = 0;
  window.__AISAAS_CLS_SOURCES__ = [];
  window.__AISAAS_CSP_VIOLATIONS__ = [];
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput && typeof entry.value === 'number') {
          window.__AISAAS_CLS__ += entry.value;
          if (entry.value >= 0.005 && Array.isArray(entry.sources)) {
            for (const src of entry.sources.slice(0, 3)) {
              const node = src && src.node;
              if (node && node.tagName) {
                const tag = String(node.tagName).toLowerCase();
                const id = node.id ? '#' + node.id : '';
                const cls = typeof node.className === 'string' && node.className.trim()
                  ? '.' + node.className.trim().split(/\s+/).slice(0, 2).join('.')
                  : '';
                window.__AISAAS_CLS_SOURCES__.push({
                  selector: tag + id + cls,
                  value: Number(entry.value.toFixed(4)),
                });
              }
            }
          }
        }
      }
    });
    observer.observe({ type: 'layout-shift', buffered: true });
  } catch {
    // PerformanceObserver layout-shift unsupported
  }
  try {
    window.addEventListener('securitypolicyviolation', (ev) => {
      const directive = ev.violatedDirective || ev.effectiveDirective || 'unknown';
      const blocked = ev.blockedURI || 'inline';
      window.__AISAAS_CSP_VIOLATIONS__.push(directive + ': ' + blocked);
    });
  } catch {
    // securitypolicyviolation unsupported
  }
})();`

export const CSP_CONSOLE_RE =
  /Content Security Policy|Refused to (?:execute inline script|load the|apply inline style|connect to|frame|evaluate a string)/i

const SYSTEM_CHROMIUM_CANDIDATES = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
] as const

export function detectSystemChromiumPath(existsFn: (p: string) => boolean = existsSync): string | undefined {
  const envPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROME_BIN
  if (envPath && existsFn(envPath)) {
    return envPath
  }
  for (const candidate of SYSTEM_CHROMIUM_CANDIDATES) {
    if (existsFn(candidate)) return candidate
  }
  return resolveFallbackChromiumPath()
}

export function resolvePlaywrightLaunchOptions(opts?: {
  isCore?: boolean
  fallback?: boolean
  existsFn?: (p: string) => boolean
}): { launchOptions: Record<string, unknown>; chromiumPath?: string } {
  const existsFn = opts?.existsFn ?? existsSync
  const launchOptions: Record<string, unknown> = {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  }
  const envExec = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROME_BIN
  let executablePath: string | undefined = envExec || undefined
  if (!executablePath && (opts?.isCore || opts?.fallback)) {
    executablePath = detectSystemChromiumPath(existsFn)
  }
  if (executablePath) {
    launchOptions.executablePath = executablePath
  }
  return { launchOptions, chromiumPath: executablePath }
}

export async function handleWalkthroughRoute(
  route: PlaywrightRouteLike,
  targetOrigin: string,
  authCookie?: string,
): Promise<void> {
  const req = route.request()
  try {
    const reqUrl = req.url()
    const parsed = new URL(reqUrl)
    if (parsed.origin === targetOrigin) {
      const headers: Record<string, string> = { ...req.headers(), 'X-AISaaS-QA': '1' }
      if (authCookie) {
        const existingCookie = headers.cookie ?? headers.Cookie
        if (!existingCookie) {
          headers.cookie = authCookie
        } else if (!existingCookie.includes(authCookie.split('=')[0] ?? '')) {
          headers.cookie = `${existingCookie}; ${authCookie}`
        }
      }
      await route.continue({ headers })
      return
    }
    if (isExternalAnalyticsUrl(reqUrl, targetOrigin) && typeof route.fulfill === 'function') {
      const resType = typeof req.resourceType === 'function' ? req.resourceType() : ''
      const isScript = resType === 'script' || /\.js(?:$|\?)/i.test(parsed.pathname)
      await route.fulfill(
        isScript
          ? { status: 200, contentType: 'application/javascript', body: '' }
          : { status: 204, body: '' },
      )
      return
    }
  } catch {
    // non-HTTP URLs
  }
  await route.continue()
}

export async function settlePageForScreenshot(page: PlaywrightPageLike): Promise<void> {
  if (typeof page.evaluate !== 'function') return
  try {
    await page.evaluate(async () => {
      try {
        const fontsReady = (document as unknown as { fonts?: { ready?: Promise<unknown> } }).fonts?.ready
        if (fontsReady && typeof fontsReady.then === 'function') {
          await Promise.race([fontsReady, new Promise<void>((r) => setTimeout(r, 1500))])
        }
      } catch {
        // ignore fonts API errors
      }

      const imgs = Array.from(document.querySelectorAll('img'))
      for (const img of imgs) {
        if (img.loading === 'lazy') img.loading = 'eager'
      }
      await Promise.all(
        imgs.map((img) => {
          const loadPromise = img.complete
            ? Promise.resolve()
            : new Promise<void>((resolveImg) => {
                const timer = setTimeout(resolveImg, 1500)
                img.addEventListener(
                  'load',
                  () => {
                    clearTimeout(timer)
                    resolveImg()
                  },
                  { once: true },
                )
                img.addEventListener(
                  'error',
                  () => {
                    clearTimeout(timer)
                    resolveImg()
                  },
                  { once: true },
                )
              })
          return loadPromise.then(() => {
            if (typeof img.decode === 'function') {
              return Promise.race([
                img.decode().catch(() => {}),
                new Promise<void>((r) => setTimeout(r, 500)),
              ])
            }
          })
        }),
      )

      if (typeof window.scrollTo === 'function') {
        window.scrollTo(0, 0)
      }
      if (typeof requestAnimationFrame === 'function') {
        await new Promise<void>((resolveRaf) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => resolveRaf())
          })
        })
      }
    })
  } catch {
    // Non-fatal: lightweight mocks or closed pages simply skip settle
  }
}

export async function resetContextStateBetweenRoutes(params: {
  context?: PlaywrightContextLike
  page?: PlaywrightPageLike
  targetOrigin: string
  authCookie?: string
  clearStorage?: boolean
}): Promise<void> {
  const { context, page, targetOrigin, authCookie, clearStorage = true } = params
  if (context && typeof context.clearCookies === 'function') {
    await context.clearCookies().catch(() => {})
    if (authCookie && typeof context.addCookies === 'function') {
      const parsedCookies = parseAuthCookieHeader(authCookie, targetOrigin)
      if (parsedCookies.length > 0) {
        await context.addCookies(parsedCookies).catch(() => {})
      }
    }
  }
  if (clearStorage && page && typeof page.evaluate === 'function') {
    await page
      .evaluate(() => {
        try {
          window.localStorage?.clear()
        } catch {
          // ignore storage access errors on opaque/sandboxed origins
        }
        try {
          window.sessionStorage?.clear()
        } catch {
          // ignore storage access errors on opaque/sandboxed origins
        }
      })
      .catch(() => {})
  }
}

export interface ZeroJsPageAuditResult {
  finding: VisualLayoutCheckFinding
  snapshot: ZeroJsDomSnapshot
}

export async function captureZeroJsPageAuditWithSnapshot(params: {
  browser: PlaywrightBrowserLike
  pageUrlStr: string
  targetOrigin: string
  path: string
  viewport: { width: number; height: number }
  authCookie?: string
  timeoutMs?: number
  maxRetries?: number
  retryBaseDelayMs?: number
  reusedContext?: PlaywrightContextLike
  reusedPage?: PlaywrightPageLike
}): Promise<ZeroJsPageAuditResult | null> {
  const {
    browser,
    pageUrlStr,
    targetOrigin,
    path,
    viewport,
    authCookie,
    timeoutMs,
    maxRetries,
    retryBaseDelayMs,
    reusedContext,
    reusedPage,
  } = params
  if (!reusedPage && typeof browser.newContext !== 'function') return null
  let zeroJsContext: PlaywrightContextLike | undefined = reusedContext
  const ownsContext = !reusedContext && !reusedPage
  try {
    let zeroJsPage: PlaywrightPageLike
    if (reusedPage) {
      zeroJsPage = reusedPage
    } else {
      zeroJsContext = await browser.newContext!({
        viewport: { ...viewport },
        javaScriptEnabled: false,
      })
      if (authCookie && typeof zeroJsContext.addCookies === 'function') {
        const cookies = parseAuthCookieHeader(authCookie, targetOrigin)
        if (cookies.length > 0) {
          await zeroJsContext.addCookies(cookies)
        }
      }
      if (typeof zeroJsContext.route === 'function') {
        await zeroJsContext.route('**/*', async (routeObj) => {
          await handleWalkthroughRoute(routeObj, targetOrigin, authCookie)
        })
      }
      zeroJsPage = await zeroJsContext.newPage()
    }
    await gotoWithTransientRetry(zeroJsPage, pageUrlStr, {
      waitUntil: 'domcontentloaded',
      timeoutMs,
      maxRetries,
      baseDelayMs: retryBaseDelayMs,
    })
    if (typeof zeroJsPage.waitForLoadState === 'function') {
      await zeroJsPage
        .waitForLoadState('load', { timeout: Math.max(WALKTHROUGH_NETWORKIDLE_TIMEOUT_MS, 5000) })
        .catch(() => {})
    }
    const raw = await zeroJsPage.evaluate(() => {
      const vw = window.innerWidth
      const vh = window.innerHeight
      const docScrollWidth = document.documentElement.scrollWidth
      const docClientWidth = document.documentElement.clientWidth
      const hasStylesheets = document.querySelectorAll('link[rel="stylesheet"], style').length > 0
      const hasSsrShell = Boolean(document.querySelector('.ssr-shell, [data-ssr-shell]'))
      const header = document.querySelector('header, nav, .ssr-shell header, .ssr-shell nav')
      let headerHeight: number | undefined
      let headerOverflowPx: number | undefined
      if (header) {
        const hr = header.getBoundingClientRect()
        headerHeight = Number(hr.height.toFixed(1))
        headerOverflowPx = Number(Math.max(0, hr.right - vw).toFixed(1))
      }
      const rawTextLength = (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().length
      let styledElementCount = 0
      const nodes = document.querySelectorAll('body *')
      const limit = Math.min(nodes.length, 250)
      for (let i = 0; i < limit; i++) {
        const el = nodes[i]!
        if (el.hasAttribute('style')) {
          styledElementCount++
          continue
        }
        const st = window.getComputedStyle(el)
        if (
          st &&
          (st.display === 'flex' ||
            st.display === 'grid' ||
            (st.backgroundColor && st.backgroundColor !== 'rgba(0, 0, 0, 0)' && st.backgroundColor !== 'transparent'))
        ) {
          styledElementCount++
        }
      }
      return {
        viewportWidth: vw,
        viewportHeight: vh,
        documentScrollWidth: docScrollWidth,
        documentClientWidth: docClientWidth,
        hasStylesheets,
        headerExists: Boolean(header),
        ...(headerHeight !== undefined ? { headerHeight } : {}),
        ...(headerOverflowPx !== undefined ? { headerOverflowPx } : {}),
        rawTextLength,
        styledElementCount,
        hasSsrShell,
      }
    })
    if (!raw || typeof raw !== 'object') return null
    const rec = raw as Partial<ZeroJsDomSnapshot>
    if (typeof rec.viewportWidth !== 'number' || typeof rec.documentScrollWidth !== 'number') {
      return null
    }
    const snapshot: ZeroJsDomSnapshot = {
      path,
      viewportWidth: rec.viewportWidth,
      viewportHeight: rec.viewportHeight ?? viewport.height,
      documentScrollWidth: rec.documentScrollWidth,
      ...(typeof rec.documentClientWidth === 'number' ? { documentClientWidth: rec.documentClientWidth } : {}),
      hasStylesheets: Boolean(rec.hasStylesheets),
      headerExists: Boolean(rec.headerExists),
      ...(typeof rec.headerHeight === 'number' ? { headerHeight: rec.headerHeight } : {}),
      ...(typeof rec.headerOverflowPx === 'number' ? { headerOverflowPx: rec.headerOverflowPx } : {}),
      rawTextLength: Number(rec.rawTextLength ?? 0),
      styledElementCount: Number(rec.styledElementCount ?? 0),
      hasSsrShell: Boolean(rec.hasSsrShell),
    }
    return {
      finding: evaluateZeroJsSnapshot(snapshot),
      snapshot,
    }
  } catch {
    return null
  } finally {
    if (ownsContext) {
      await zeroJsContext?.close?.().catch(() => {})
    }
  }
}

export async function captureZeroJsPageAudit(
  params: Parameters<typeof captureZeroJsPageAuditWithSnapshot>[0],
): Promise<VisualLayoutCheckFinding | null> {
  const result = await captureZeroJsPageAuditWithSnapshot(params)
  return result ? result.finding : null
}

export async function captureMobilePageAudit(params: {
  browser: PlaywrightBrowserLike
  pageUrlStr: string
  targetOrigin: string
  screenshotPath: string
  route?: string
  beforeClicks?: readonly string[]
  beforeWaitMs?: number
  beforeClickTimeoutMs?: number
  timeoutMs?: number
  maxRetries?: number
  retryBaseDelayMs?: number
  authCookie?: string
  skipAgentToggleClick?: boolean
  reusedContext?: PlaywrightContextLike
  reusedPage?: PlaywrightPageLike
}): Promise<{
  horizontalOverflowMobile: boolean
  mobileDomCspViolations: string[]
  screenshotCaptured: boolean
  mobileVisualSnapshot?: VisualLayoutDomSnapshot
}> {
  const {
    browser,
    pageUrlStr,
    targetOrigin,
    screenshotPath,
    route = '/',
    beforeClicks = [],
    beforeWaitMs = DEFAULT_BEFORE_WAIT_MS,
    beforeClickTimeoutMs = DEFAULT_BEFORE_CLICK_TIMEOUT_MS,
    timeoutMs,
    maxRetries,
    retryBaseDelayMs,
    authCookie,
    skipAgentToggleClick = false,
    reusedContext,
    reusedPage,
  } = params
  if (!reusedPage && typeof browser.newContext !== 'function') {
    return {
      horizontalOverflowMobile: false,
      mobileDomCspViolations: [],
      screenshotCaptured: false,
    }
  }

  let mobileContext: PlaywrightContextLike | undefined = reusedContext
  const ownsContext = !reusedContext && !reusedPage
  try {
    let mobilePage: PlaywrightPageLike
    if (reusedPage) {
      mobilePage = reusedPage
    } else {
      mobileContext = await browser.newContext!({
        viewport: { ...MOBILE_CONTEXT_OPTIONS.viewport },
        isMobile: MOBILE_CONTEXT_OPTIONS.isMobile,
        hasTouch: MOBILE_CONTEXT_OPTIONS.hasTouch,
        deviceScaleFactor: MOBILE_CONTEXT_OPTIONS.deviceScaleFactor,
      })

      if (authCookie && typeof mobileContext.addCookies === 'function') {
        const parsedCookies = parseAuthCookieHeader(authCookie, targetOrigin)
        if (parsedCookies.length > 0) {
          await mobileContext.addCookies(parsedCookies)
        }
      }

      if (typeof mobileContext.route === 'function') {
        await mobileContext.route('**/*', async (routeObj) => {
          await handleWalkthroughRoute(routeObj, targetOrigin, authCookie)
        })
      } else {
        await mobileContext.close?.().catch(() => {})
        mobileContext = await browser.newContext!({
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

      mobilePage = await mobileContext.newPage()
      if (typeof mobilePage.addInitScript === 'function') {
        await mobilePage.addInitScript(WALKTHROUGH_INIT_SCRIPT)
      }
    }

    await gotoWithTransientRetry(mobilePage, pageUrlStr, {
      waitUntil: 'domcontentloaded',
      timeoutMs,
      maxRetries,
      baseDelayMs: retryBaseDelayMs,
    })
    if (typeof mobilePage.waitForLoadState === 'function') {
      await mobilePage
        .waitForLoadState('networkidle', { timeout: WALKTHROUGH_NETWORKIDLE_TIMEOUT_MS })
        .catch(() => {})
    }

    if (beforeClicks.length > 0) {
      await executeBeforeClickActions(
        mobilePage,
        route,
        beforeClicks,
        beforeWaitMs,
        beforeClickTimeoutMs,
      )
    }

    await settlePageForScreenshot(mobilePage)

    const mobileEvalRaw = await mobilePage.evaluate((skipToggleClick?: boolean) => {
      const win = globalThis as unknown as { __AISAAS_CSP_VIOLATIONS__?: unknown }
      const cspViolations = Array.isArray(win.__AISAAS_CSP_VIOLATIONS__)
        ? win.__AISAAS_CSP_VIOLATIONS__.map(String)
        : []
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

      const tapTargets: Array<{
        selector: string
        text?: string
        tagName?: string
        inputType?: string
        rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
        labelRect?: { left: number; top: number; right: number; bottom: number; width: number; height: number }
      }> = []
      try {
        const seenTap = new Set<Element>()
        const tapCandidates = document.querySelectorAll(
          'a[href], button, [role="button"], [role="link"], [role="tab"], input:not([type="hidden"]), select, textarea, summary',
        )
        for (const el of Array.from(tapCandidates)) {
          if (seenTap.has(el)) continue
          seenTap.add(el)
          if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') continue
          const tag = el.tagName.toLowerCase()
          const inputType =
            tag === 'input' ? (((el as HTMLInputElement).type || 'text').toLowerCase()) : undefined
          const isCheckboxOrRadio =
            tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')
          let labelBox: { left: number; top: number; right: number; bottom: number; width: number; height: number } | undefined
          let labelEl: Element | null = null
          if (isCheckboxOrRadio) {
            const candidateLabel =
              el.closest('label') ??
              (() => {
                const inputId = el.getAttribute('id')?.trim()
                if (!inputId) return null
                const escapedId =
                  typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
                    ? CSS.escape(inputId)
                    : inputId.replace(/["\\]/g, '\\$&')
                return document.querySelector(`label[for="${escapedId}"]`)
              })()
            if (candidateLabel && isVisible(candidateLabel)) {
              const labelStyle = window.getComputedStyle(candidateLabel)
              const wrapsSingleControl =
                candidateLabel.querySelectorAll('input,select,textarea,button').length <= 1
              if (labelStyle?.pointerEvents !== 'none' && wrapsSingleControl) {
                const lr = candidateLabel.getBoundingClientRect()
                if (lr.width > 1 && lr.height > 1) {
                  labelEl = candidateLabel
                  labelBox = toBox(lr)
                }
              }
            }
          }
          const elVisible = isVisible(el)
          if (!elVisible && !labelBox) continue
          const r = el.getBoundingClientRect()
          if (!labelBox && (r.width <= 1 || r.height <= 1)) continue
          const rawBox = toBox(r)
          const st = window.getComputedStyle(el)
          const cls = typeof el.className === 'string' ? el.className : ''
          const inChrome = Boolean(el.closest('header, nav, [role="toolbar"]'))
          const looksLikeControl = /\b(btn|button|badge|pill|cta|chip|tab|copy)\b/i.test(cls)
          if (
            tag === 'a' &&
            !inChrome &&
            !looksLikeControl &&
            st?.display === 'inline' &&
            Boolean(el.closest('p, li, td, dd, blockquote, figcaption'))
          ) {
            continue
          }
          const rawText = ((labelEl ?? el).textContent ?? '').replace(/\s+/g, ' ').trim()
          const label =
            rawText ||
            el.getAttribute('aria-label')?.trim() ||
            (el as HTMLInputElement).placeholder?.trim() ||
            ''
          tapTargets.push({
            selector: describeEl(el),
            ...(label ? { text: label.slice(0, 40) } : {}),
            tagName: tag,
            ...(inputType ? { inputType } : {}),
            rect: rawBox,
            ...(labelBox ? { labelRect: labelBox } : {}),
          })
          if (tapTargets.length >= 200) break
        }
      } catch {
        // ignore tap target scan error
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
            if (r.width < 180 || r.height < 120 || r.height > 1200) continue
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
        visualSnapshot: {
          viewport: 'mobile' as const,
          viewportWidth: vw,
          viewportHeight: vh,
          documentScrollWidth: docScrollWidth,
          documentClientWidth: docClientWidth,
          overflowingElements: overflowingElements.slice(0, 5),
          interactiveElements,
          textClipElements,
          images,
          tapTargets,
          primaryAboveFoldCandidates,
          hasAgentChat,
          agentToolChildren,
          agentOutputsToggle,
          agentComposerTextareas,
        },
      }
    }, skipAgentToggleClick)

    let horizontalOverflowMobile = false
    let mobileDomCspViolations: string[] = []
    let mobileVisualSnapshot: VisualLayoutDomSnapshot | undefined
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

    let screenshotCaptured = false
    if (typeof mobilePage.screenshot === 'function') {
      await mobilePage.screenshot({
        path: screenshotPath,
        fullPage: true,
        animations: 'disabled',
      })
      screenshotCaptured = true
    }

    return {
      horizontalOverflowMobile,
      mobileDomCspViolations,
      screenshotCaptured,
      ...(mobileVisualSnapshot ? { mobileVisualSnapshot } : {}),
    }
  } finally {
    if (ownsContext && mobileContext && typeof mobileContext.close === 'function') {
      await mobileContext.close().catch(() => {})
    }
  }
}

/**
 * Pure evaluator for the Empty-Submit Hero Activation Probe.
 * Reports a structured P1 `EMPTY_HERO_DEAD_CLICK` finding when clicking a hero CTA with empty input
 * triggers zero inline validation feedback, zero API network requests, and zero DOM mutations.
 */
export function evaluateEmptyHeroSubmitProbe(
  probe: EmptyHeroSubmitProbeResult,
  path: string,
): WalkthroughStructuredFinding | null {
  if (
    probe.detected_hero_form &&
    probe.clicked &&
    !probe.inline_validation_detected &&
    probe.api_request_count === 0 &&
    probe.dom_mutation_count === 0
  ) {
    return {
      code: 'EMPTY_HERO_DEAD_CLICK',
      severity: 'P1',
      path,
      message: `Empty-submit dead click on ${path}: clicking primary hero CTA (${probe.cta_selector ?? 'button'}) with empty input (${probe.input_selector ?? 'input'}) produced zero inline validation feedback, zero API network request, and zero DOM mutation.`,
      details: {
        code: 'EMPTY_HERO_DEAD_CLICK',
        priority: 'P1',
        path,
        input_selector: probe.input_selector,
        cta_selector: probe.cta_selector,
        inline_validation_detected: false,
        api_request_count: 0,
        dom_mutation_count: 0,
      },
    }
  }
  return null
}

export async function probeEmptyHeroSubmitOnPage(
  page: PlaywrightPageLike,
  getApiRequestCount: () => number,
): Promise<EmptyHeroSubmitProbeResult> {
  const emptyResult: EmptyHeroSubmitProbeResult = {
    detected_hero_form: false,
    clicked: false,
    inline_validation_detected: false,
    api_request_count: 0,
    dom_mutation_count: 0,
    dead_click: false,
  }

  let setupRaw: unknown
  try {
    setupRaw = await page.evaluate(() => {
      if (typeof document === 'undefined' || !document.body) {
        return { probe_marker: 'empty_hero_setup', detected_hero_form: false }
      }
      const isVisible = (el: Element): boolean => {
        const style = window.getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
          return false
        }
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      }
      const describeSelector = (el: Element): string => {
        if (el.id) return `#${el.id}`
        const tag = el.tagName.toLowerCase()
        const nameAttr = el.getAttribute('name')
        if (nameAttr) return `${tag}[name="${nameAttr}"]`
        const dataTestId = el.getAttribute('data-testid')
        if (dataTestId) return `${tag}[data-testid="${dataTestId}"]`
        const cls =
          typeof el.className === 'string' && el.className.trim()
            ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
            : ''
        return `${tag}${cls}`
      }

      const heroInputs = Array.from(
        document.querySelectorAll(
          'input[type="text"], input[type="url"], input[type="search"], input[type="email"], input:not([type]), textarea',
        ),
      ).filter((el) => {
        if ((el as HTMLInputElement).disabled || (el as HTMLInputElement).readOnly) return false
        if (!isVisible(el)) return false
        if (el.closest('nav, header, footer')) return false
        const rect = el.getBoundingClientRect()
        return rect.top < Math.max(window.innerHeight * 1.4, 900)
      })

      const targetInput = heroInputs[0] as HTMLInputElement | HTMLTextAreaElement | undefined
      if (!targetInput) {
        return { probe_marker: 'empty_hero_setup', detected_hero_form: false }
      }

      const container =
        targetInput.closest('form') ??
        targetInput.closest('section, [data-hero], .hero, main') ??
        targetInput.parentElement
      if (!container) {
        return { probe_marker: 'empty_hero_setup', detected_hero_form: false }
      }

      const buttons = Array.from(
        container.querySelectorAll('button, input[type="submit"], [role="button"]'),
      ).filter((btn) => {
        if ((btn as HTMLButtonElement).disabled) return false
        if (!isVisible(btn)) return false
        const typeAttr = (btn.getAttribute('type') ?? '').toLowerCase()
        if (typeAttr === 'reset') return false
        return true
      })

      const primaryCta =
        buttons.find((btn) => {
          const t = (btn.getAttribute('type') ?? '').toLowerCase()
          return t === 'submit' || (btn.tagName === 'BUTTON' && t !== 'button')
        }) ??
        buttons.find((btn) => btn.hasAttribute('data-primary-cta') || btn.hasAttribute('data-track')) ??
        buttons[0]

      if (!primaryCta) {
        return { probe_marker: 'empty_hero_setup', detected_hero_form: false }
      }

      // Clear input value so we specifically probe empty submission
      if (targetInput.value && targetInput.value.trim().length > 0) {
        targetInput.value = ''
        targetInput.dispatchEvent(new Event('input', { bubbles: true }))
        targetInput.dispatchEvent(new Event('change', { bubbles: true }))
      }

      const win = globalThis as unknown as {
        __AISAAS_EMPTY_HERO_STATE__?: {
          inputEl: HTMLInputElement | HTMLTextAreaElement
          ctaEl: Element
          mutations: number
          initialText: string
          initialAlerts: number
          observer?: MutationObserver
        }
      }

      const countAlerts = (): number =>
        Array.from(
          document.querySelectorAll(
            '[role="alert"], [aria-live], [data-error], [data-validation-error], .error, .field-error, .form-error, .invalid-feedback',
          ),
        ).filter((el) => isVisible(el) && (el.textContent ?? '').trim().length > 0).length

      const state = {
        inputEl: targetInput,
        ctaEl: primaryCta,
        mutations: 0,
        initialText: (document.body.innerText ?? '').trim(),
        initialAlerts: countAlerts(),
        observer: undefined as MutationObserver | undefined,
      }

      if (typeof MutationObserver !== 'undefined') {
        const obs = new MutationObserver((records) => {
          state.mutations += records.length
        })
        obs.observe(document.body, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['class', 'aria-invalid', 'aria-describedby', 'hidden', 'data-error', 'data-state'],
        })
        state.observer = obs
      }

      win.__AISAAS_EMPTY_HERO_STATE__ = state
      primaryCta.setAttribute('data-aisaas-probe-cta', '1')

      return {
        probe_marker: 'empty_hero_setup',
        detected_hero_form: true,
        input_selector: describeSelector(targetInput),
        cta_selector: describeSelector(primaryCta),
      }
    })
  } catch {
    return emptyResult
  }

  if (
    !setupRaw ||
    typeof setupRaw !== 'object' ||
    (setupRaw as { probe_marker?: unknown }).probe_marker !== 'empty_hero_setup' ||
    !(setupRaw as { detected_hero_form?: unknown }).detected_hero_form
  ) {
    return emptyResult
  }

  const setup = setupRaw as {
    input_selector?: string
    cta_selector?: string
  }

  const reqBefore = getApiRequestCount()
  let clicked = false
  try {
    if (typeof page.locator === 'function') {
      const loc = page.locator('[data-aisaas-probe-cta="1"]')
      const target = typeof loc.first === 'function' ? loc.first() : loc
      await target.click({ timeout: 1500 })
      clicked = true
    } else {
      const fallbackClick = await page.evaluate(() => {
        const win = globalThis as unknown as {
          __AISAAS_EMPTY_HERO_STATE__?: { ctaEl?: Element }
        }
        const el = win.__AISAAS_EMPTY_HERO_STATE__?.ctaEl as HTMLElement | undefined
        if (el && typeof el.click === 'function') {
          el.click()
          return true
        }
        return false
      })
      clicked = Boolean(fallbackClick)
    }
  } catch {
    clicked = false
  }

  if (clicked && typeof page.waitForTimeout === 'function') {
    await page.waitForTimeout(250)
  }

  let inspectRaw: unknown
  try {
    inspectRaw = await page.evaluate(() => {
      const win = globalThis as unknown as {
        __AISAAS_EMPTY_HERO_STATE__?: {
          inputEl: HTMLInputElement | HTMLTextAreaElement
          ctaEl: Element
          mutations: number
          initialText: string
          initialAlerts: number
          observer?: MutationObserver
        }
      }
      const state = win.__AISAAS_EMPTY_HERO_STATE__
      if (!state) {
        return {
          probe_marker: 'empty_hero_inspect',
          dom_mutation_count: 0,
          inline_validation_detected: false,
        }
      }
      state.observer?.disconnect()
      state.ctaEl.removeAttribute('data-aisaas-probe-cta')

      const isVisible = (el: Element): boolean => {
        const style = window.getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
          return false
        }
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      }

      const validationMessage = (state.inputEl.validationMessage ?? '').trim()
      const ariaInvalid = state.inputEl.getAttribute('aria-invalid') === 'true'
      let nativeInvalid = false
      try {
        nativeInvalid = Boolean(state.inputEl.required && state.inputEl.matches(':invalid'))
      } catch {
        nativeInvalid = false
      }

      const alertsNow = Array.from(
        document.querySelectorAll(
          '[role="alert"], [aria-live], [data-error], [data-validation-error], .error, .field-error, .form-error, .invalid-feedback',
        ),
      ).filter((el) => isVisible(el) && (el.textContent ?? '').trim().length > 0).length

      const textChanged = (document.body.innerText ?? '').trim() !== state.initialText
      const domMutationCount = state.mutations + (textChanged && state.mutations === 0 ? 1 : 0)
      const inlineValidationDetected =
        validationMessage.length > 0 ||
        ariaInvalid ||
        nativeInvalid ||
        alertsNow > state.initialAlerts ||
        textChanged

      delete win.__AISAAS_EMPTY_HERO_STATE__
      return {
        probe_marker: 'empty_hero_inspect',
        dom_mutation_count: domMutationCount,
        inline_validation_detected: inlineValidationDetected,
        ...(validationMessage ? { validation_message: validationMessage } : {}),
      }
    })
  } catch {
    return emptyResult
  }

  const apiRequests = Math.max(0, getApiRequestCount() - reqBefore)
  const inspect =
    inspectRaw &&
    typeof inspectRaw === 'object' &&
    (inspectRaw as { probe_marker?: unknown }).probe_marker === 'empty_hero_inspect'
      ? (inspectRaw as {
          dom_mutation_count?: number
          inline_validation_detected?: boolean
          validation_message?: string
        })
      : { dom_mutation_count: 0, inline_validation_detected: false }

  const domMutations = Number(inspect.dom_mutation_count ?? 0)
  const inlineValidation = Boolean(inspect.inline_validation_detected)
  const deadClick = clicked && !inlineValidation && apiRequests === 0 && domMutations === 0

  return {
    detected_hero_form: true,
    ...(setup.input_selector ? { input_selector: setup.input_selector } : {}),
    ...(setup.cta_selector ? { cta_selector: setup.cta_selector } : {}),
    clicked,
    inline_validation_detected: inlineValidation,
    ...(inspect.validation_message ? { validation_message: inspect.validation_message } : {}),
    api_request_count: apiRequests,
    dom_mutation_count: domMutations,
    dead_click: deadClick,
  }
}

const WALKTHROUGH_TIMESTAMPED_PNG_RE =
  /^walkthrough-(?:.+-)?(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.png$/

export function rotateWalkthroughScreenshots(
  screenshotDir: string,
  keepRuns = DEFAULT_WALKTHROUGH_SCREENSHOT_KEEP_RUNS,
): { kept_runs: string[]; deleted_files: string[] } {
  if (!screenshotDir || keepRuns < 1 || !existsSync(screenshotDir)) {
    return { kept_runs: [], deleted_files: [] }
  }
  let entries: string[]
  try {
    entries = readdirSync(screenshotDir)
  } catch {
    return { kept_runs: [], deleted_files: [] }
  }

  const byRun = new Map<string, string[]>()
  for (const name of entries) {
    const match = WALKTHROUGH_TIMESTAMPED_PNG_RE.exec(name)
    if (!match) continue
    const ts = match[1]!
    const group = byRun.get(ts) ?? []
    group.push(name)
    byRun.set(ts, group)
  }

  const sortedRuns = Array.from(byRun.keys()).sort((a, b) => b.localeCompare(a))
  const keptRuns = sortedRuns.slice(0, keepRuns)
  const staleRuns = sortedRuns.slice(keepRuns)
  const deletedFiles: string[] = []

  for (const ts of staleRuns) {
    for (const fileName of byRun.get(ts) ?? []) {
      const absPath = join(screenshotDir, fileName)
      try {
        unlinkSync(absPath)
        deletedFiles.push(absPath)
      } catch {
        // ignore best-effort cleanup failure
      }
    }
  }

  return { kept_runs: keptRuns, deleted_files: deletedFiles }
}

export function canResolvePlaywrightFromProject(projectDir: string): boolean {
  try {
    const req = createRequire(join(resolve(projectDir), 'package.json'))
    for (const pkg of ['playwright', 'playwright-core']) {
      try {
        req.resolve(pkg)
        return true
      } catch {
        // try next
      }
    }
  } catch {
    // ignore
  }
  return false
}
