import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  AppGraphSchema,
  EXIT_CODES,
  ReleaseRecordSchema,
  TargetEnvSchema,
  type AppGraph,
  type CommandSpec,
  type ReleaseRecord,
  type TargetEnv,
} from '@aisaaskit/core/contracts'
import { getArrayFlag, getBooleanFlag, getStringFlag } from '../core/argv.js'
import { resolveMonorepoRoot, resolveTemplatesDir } from '../core/constants.js'
import { CliExecutionError, errorResult, gateFailedResult, okResult } from '../core/envelope.js'
import { resolveWranglerConfigPath } from '../core/project-paths.js'
import { CommandRegistry, type CommandContext } from '../core/registry.js'
import { getLinkedApp } from '../core/app-links.js'
import { parseYaml } from '../core/yaml.js'
import { resolveFallbackChromiumPath, runBusinessJourney } from './business-journey.js'
import { uploadArtifactToDashboard, uploadLocalFileArtifact } from './artifacts.js'
import { inspectWranglerD1MigrationTarget } from './db.js'
import { autoDetectBillingConfig, buildSyntheticSessionSql } from './qa-billing.js'
import { resolveControlPlaneCredentials } from './discover.js'
import { compileAppGraph, diffAppGraphs, fetchLatestGraphFromDashboard } from './graph.js'
import {
  auditHtmlDocument,
  auditProjectSeoGeo,
  type HtmlSmokeReport,
  type SeoCheckResult,
} from './seo-audit.js'

const DEFAULT_DESKTOP_VIEWPORT = { width: 1280, height: 800 }
export const COMPACT_DESKTOP_VIEWPORT = { width: 1024, height: 768 } as const
const MOBILE_VIEWPORT = { width: 390, height: 844 }
export const MOBILE_CONTEXT_OPTIONS = {
  viewport: { width: MOBILE_VIEWPORT.width, height: MOBILE_VIEWPORT.height },
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 2,
} as const
const CLS_THRESHOLD = 0.1
export const DEFAULT_BEFORE_WAIT_MS = 300
export const MAX_BEFORE_WAIT_MS = 5000
export const DEFAULT_BEFORE_CLICK_TIMEOUT_MS = 1500
export const WALKTHROUGH_GOTO_TIMEOUT_MS = 15000
export const WALKTHROUGH_NETWORKIDLE_TIMEOUT_MS = 3000
export const AGENT_TEXTAREA_MIN_HEIGHT_PX = 44
export const AGENT_TOOL_OVERFLOW_TOLERANCE_PX = 2
export const ELEMENT_OVERLAP_TOLERANCE_PX = 2
export const TEXT_CLIP_TOLERANCE_PX = 2
export const MIN_VISUAL_CONTRAST_RATIO = 3.0
export const MIN_NORMAL_TEXT_CONTRAST_RATIO = 4.5
export const MIN_LARGE_TEXT_CONTRAST_RATIO = 3.0

export function isLargeTextForContrast(fontSizePx?: number, fontWeight?: number): boolean {
  if (typeof fontSizePx !== 'number' || !Number.isFinite(fontSizePx)) {
    return false
  }
  if (fontSizePx >= 24) return true
  if (fontSizePx >= 18.66 && typeof fontWeight === 'number' && fontWeight >= 700) return true
  return false
}

export function requiredWcagContrastRatio(fontSizePx?: number, fontWeight?: number): number {
  return isLargeTextForContrast(fontSizePx, fontWeight)
    ? MIN_LARGE_TEXT_CONTRAST_RATIO
    : MIN_NORMAL_TEXT_CONTRAST_RATIO
}
export const DEFAULT_WALKTHROUGH_SCREENSHOT_KEEP_RUNS = 3

export interface VisualBoundingBox {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface OverflowingElementSnapshot {
  selector: string
  rect: VisualBoundingBox
  overflowPx: number
}

export interface AgentToolChildOverflowSnapshot {
  summarySelector: string
  summaryRect: VisualBoundingBox
  childSelector: string
  childRect: VisualBoundingBox
}

export interface AgentOutputsToggleSnapshot {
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
}

export interface AgentComposerTextareaSnapshot {
  selector: string
  clientHeight: number
  scrollHeight: number
  clientWidth: number
  scrollWidth: number
  isEmpty: boolean
  hasPlaceholder: boolean
  rect?: VisualBoundingBox
}

export interface InteractiveElementRectSnapshot {
  id?: number
  ancestorIds?: number[]
  selector: string
  text?: string
  containerSelector?: string
  rect: VisualBoundingBox
}

export interface TextClipElementSnapshot {
  selector: string
  text?: string
  scrollWidth: number
  clientWidth: number
  overflowX?: string
  textOverflow?: string
  rect?: VisualBoundingBox
}

export interface ImageElementSnapshot {
  selector: string
  src: string
  alt?: string
  complete: boolean
  naturalWidth: number
  naturalHeight?: number
  visible?: boolean
  rect?: VisualBoundingBox
}

export interface ContrastElementSnapshot {
  selector: string
  text?: string
  color: string
  backgroundColor: string
  fontSizePx?: number
  fontWeight?: number
  rect?: VisualBoundingBox
}

export interface ZeroJsDomSnapshot {
  path: string
  viewportWidth: number
  viewportHeight: number
  documentScrollWidth: number
  documentClientWidth?: number
  hasStylesheets: boolean
  bodyFontFamily?: string
  bodyBackgroundColor?: string
  bodyColor?: string
  headerExists: boolean
  headerHeight?: number
  headerOverflowPx?: number
  rawTextLength: number
  styledElementCount: number
  hasSsrShell?: boolean
}

export interface VisualLayoutDomSnapshot {
  viewport: 'desktop' | 'compact_desktop' | 'mobile'
  viewportWidth: number
  viewportHeight: number
  documentScrollWidth: number
  documentClientWidth?: number
  overflowingElements?: OverflowingElementSnapshot[]
  interactiveElements?: InteractiveElementRectSnapshot[]
  textClipElements?: TextClipElementSnapshot[]
  images?: ImageElementSnapshot[]
  contrastElements?: ContrastElementSnapshot[]
  hasAgentChat?: boolean
  agentToolChildren?: AgentToolChildOverflowSnapshot[]
  agentOutputsToggle?: AgentOutputsToggleSnapshot | null
  agentComposerTextareas?: AgentComposerTextareaSnapshot[]
}

export interface VisualLayoutCheckFinding {
  id:
    | 'visual.horizontal_overflow'
    | 'visual.element_overlap'
    | 'visual.text_clip'
    | 'visual.broken_images'
    | 'visual.low_contrast'
    | 'visual.zero_js_fouc'
    | 'visual.agent_tool_summary_clip'
    | 'visual.agent_outputs_drawer_toggle'
    | 'visual.agent_composer_textarea'
  viewport: 'desktop' | 'compact_desktop' | 'mobile'
  passed: boolean
  severity: 'error' | 'warning'
  selector?: string
  message: string
  details?: Record<string, unknown>
}

export interface VisualLayoutEvaluationResult {
  passed: boolean
  horizontal_overflow: boolean
  checks: VisualLayoutCheckFinding[]
  failures: string[]
}

export type PlaywrightPageRole = 'public' | 'auth'

export interface WalkthroughBeforeClickAction {
  route: string
  selector: string
  clicked: boolean
  elapsed_ms: number
  reason?: string
}

export interface WalkthroughBeforeClickSummary {
  selectors: string[]
  total_attempts: number
  clicked: number
  skipped: number
  clicked_routes: string[]
  skipped_routes: string[]
}

export interface BrowserAuditPageTarget {
  path: string
  role: PlaywrightPageRole
}

export interface EmptyHeroSubmitProbeResult {
  detected_hero_form: boolean
  input_selector?: string
  cta_selector?: string
  clicked: boolean
  inline_validation_detected: boolean
  validation_message?: string
  api_request_count: number
  dom_mutation_count: number
  dead_click: boolean
}

export interface WalkthroughStructuredFinding {
  code: string
  severity: 'P0' | 'P1' | 'P2'
  path: string
  message: string
  details?: Record<string, unknown>
}

export interface PlaywrightWalkthroughOptions {
  url: string
  screenshotDir: string
  screenshotsDir?: string
  viewport?: { width: number; height: number }
  compactDesktopCheck?: boolean
  mobileCheck?: boolean
  zeroJsCheck?: boolean
  authCookie?: string
  projectDir?: string
  routes?: Array<string | BrowserAuditPageTarget>
  extraPaths?: Array<string | BrowserAuditPageTarget>
  beforeClick?: string | readonly string[]
  beforeWaitMs?: number
  beforeClickTimeoutMs?: number
  emptyHeroProbe?: boolean
  playwrightLoader?: () => Promise<any>
}

export interface PlaywrightFailedRequest {
  url: string
  status: number
  method?: string
}

export interface PlaywrightPageAudit {
  path: string
  role: PlaywrightPageRole
  url: string
  status: number | null
  cls_score: number
  cls_sources?: Array<{ selector: string; value: number }>
  console_errors: string[]
  page_errors: string[]
  failed_requests: PlaywrightFailedRequest[]
  csp_violations: string[]
  hidden_override_count: number
  hidden_override_selectors: string[]
  horizontal_overflow_desktop: boolean
  horizontal_overflow_mobile: boolean
  desktop_overflow: boolean
  mobile_overflow: boolean
  screenshot_path: string
  mobile_screenshot_path?: string
  verdict: 'passed' | 'failed'
  failures: string[]
  findings?: WalkthroughStructuredFinding[]
  empty_hero_probe?: EmptyHeroSubmitProbeResult
  visual_layout_checks?: VisualLayoutCheckFinding[]
  before_click_actions?: WalkthroughBeforeClickAction[]
}

export type PlaywrightWalkthroughResult =
  | {
      available: false
      reason: 'playwright_not_installed'
      hint: string
    }
  | {
      available: true
      url: string
      viewport: { width: number; height: number }
      verdict: 'passed' | 'failed'
      authenticated?: boolean
      console_errors: string[]
      page_errors: string[]
      failed_requests: PlaywrightFailedRequest[]
      csp_violations: string[]
      hidden_override_count: number
      hidden_override_selectors: string[]
      cls_score: number
      horizontal_overflow_desktop: boolean
      horizontal_overflow_mobile: boolean
      desktop_overflow: boolean
      mobile_overflow: boolean
      screenshot_path: string
      mobile_screenshot_path?: string
      screenshots: string[]
      chromium_path?: string
      failures: string[]
      findings?: WalkthroughStructuredFinding[]
      selected_routes?: string[]
      visual_layout_checks?: VisualLayoutCheckFinding[]
      pages?: PlaywrightPageAudit[]
      skipped_non_html_paths?: string[]
      before_click_actions?: WalkthroughBeforeClickAction[]
      before_click_summary?: WalkthroughBeforeClickSummary
    }

interface PlaywrightBrowserLike {
  newContext?: (opts?: Record<string, unknown>) => Promise<PlaywrightContextLike>
  newPage?: () => Promise<PlaywrightPageLike>
  close: () => Promise<void>
}

interface PlaywrightRouteLike {
  request: () => { url: () => string; headers: () => Record<string, string>; resourceType?: () => string }
  continue: (overrides?: { headers?: Record<string, string> }) => Promise<void>
  fulfill?: (response: { status?: number; contentType?: string; body?: string }) => Promise<void>
}

interface PlaywrightContextLike {
  newPage: () => Promise<PlaywrightPageLike>
  route?: (url: string, handler: (route: PlaywrightRouteLike) => Promise<void> | void) => Promise<void>
  addCookies?: (cookies: Array<{ name: string; value: string; url: string }>) => Promise<void>
  clearCookies?: () => Promise<void>
  close?: () => Promise<void>
}

interface PlaywrightLocatorLike {
  first?: () => PlaywrightLocatorLike
  waitFor?: (opts?: { state?: 'visible' | 'attached' | 'detached' | 'hidden'; timeout?: number }) => Promise<void>
  isVisible?: (opts?: { timeout?: number }) => Promise<boolean>
  click: (opts?: { timeout?: number }) => Promise<void>
}

interface PlaywrightPageLike {
  on: (event: string, listener: (...args: any[]) => void) => void
  addInitScript?: (script: string | (() => void)) => Promise<void>
  setExtraHTTPHeaders?: (headers: Record<string, string>) => Promise<void>
  route?: (url: string, handler: (route: PlaywrightRouteLike) => Promise<void> | void) => Promise<void>
  setViewportSize?: (size: { width: number; height: number }) => Promise<void>
  goto: (url: string, opts?: Record<string, unknown>) => Promise<unknown>
  waitForLoadState?: (state: string, opts?: Record<string, unknown>) => Promise<void>
  waitForTimeout?: (timeout: number) => Promise<void>
  locator?: (selector: string) => PlaywrightLocatorLike
  evaluate: <T = unknown>(fn: () => T) => Promise<T>
  screenshot: (opts: { path: string; fullPage?: boolean; animations?: 'disabled' | 'allow' }) => Promise<unknown>
  content?: () => Promise<string>
  request?: {
    get: (url: string, opts?: Record<string, unknown>) => Promise<{ status?: () => number }>
  }
}

interface PlaywrightModuleLike {
  chromium: {
    launch: (opts?: Record<string, unknown>) => Promise<PlaywrightBrowserLike>
    executablePath?: () => string
  }
}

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

async function executeBeforeClickActions(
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

async function loadPlaywrightModule(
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
  let cliCursor = dirname(fileURLToPath(import.meta.url))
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

const WALKTHROUGH_INIT_SCRIPT = `(() => {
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

const CSP_CONSOLE_RE =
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

const HTML_FAVICON_LINK_RE = /<link\b[^>]*\brel\s*=\s*["'][^"']*\bicon\b[^"']*["'][^>]*>/i
const EXCLUDED_PUBLIC_PAGES = new Set(['/account', '/admin', '/billing', '/login'])
const AUTH_AUDIT_PAGES = new Set(['/login', '/billing', '/account'])
const MACHINE_ENDPOINT_EXACT_PATHS = new Set([
  '/llms.txt',
  '/llms-full.txt',
  '/sitemap.xml',
  '/sitemap-index.xml',
  '/robots.txt',
  '/feed.xml',
  '/rss.xml',
  '/atom.xml',
  '/manifest.json',
  '/site.webmanifest',
])
const NON_HTML_ENDPOINT_EXT_RE =
  /\.(?:txt|xml|json|rss|atom|webmanifest|ico|svg|png|webp|js|css)$/i
const DYNAMIC_ROUTE_SEGMENT_RE = /\[[^\]]+\]/

function normalizeRoutePath(raw: string): string {
  let p = raw.trim()
  if (!p) return '/'
  if (!p.startsWith('/')) p = '/' + p
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p
}

export function parseWalkthroughRoutes(raw: string | readonly string[] | undefined): string[] {
  if (!raw) return []
  const entries = Array.isArray(raw) ? raw : [raw]
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    if (typeof entry !== 'string') continue
    for (const piece of entry.split(',')) {
      const trimmed = piece.trim()
      if (!trimmed) continue
      const normalized = normalizeRoutePath(trimmed)
      if (!seen.has(normalized)) {
        seen.add(normalized)
        out.push(normalized)
      }
    }
  }
  return out
}

const EXTERNAL_ANALYTICS_HOST_PATTERNS: readonly RegExp[] = [
  /(?:^|\.)google-analytics\.com$/i,
  /(?:^|\.)analytics\.google\.com$/i,
  /(?:^|\.)googletagmanager\.com$/i,
  /(?:^|\.)doubleclick\.net$/i,
  /(?:^|\.)googlesyndication\.com$/i,
  /(?:^|\.)cloudflareinsights\.com$/i,
  /(?:^|\.)connect\.facebook\.net$/i,
  /(?:^|\.)clarity\.ms$/i,
  /(?:^|\.)bat\.bing\.com$/i,
  /(?:^|\.)plausible\.io$/i,
  /(?:^|\.)posthog\.com$/i,
  /(?:^|\.)segment\.io$/i,
  /(?:^|\.)segment\.com$/i,
  /(?:^|\.)mixpanel\.com$/i,
  /(?:^|\.)hotjar\.com$/i,
  /(?:^|\.)intercom\.io$/i,
  /(?:^|\.)intercomcdn\.com$/i,
]

export function isExternalAnalyticsUrl(rawUrl: string, targetOrigin: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.origin === targetOrigin) return false
    const host = parsed.hostname.toLowerCase()
    return EXTERNAL_ANALYTICS_HOST_PATTERNS.some((re) => re.test(host))
  } catch {
    return false
  }
}

const STUBBED_ANALYTICS_SRI_RE =
  /Failed to find a valid digest in the 'integrity' attribute for resource '([^']+)'/i

export function isStubbedExternalAnalyticsConsoleError(
  text: string,
  targetOrigin: string,
): boolean {
  const match = STUBBED_ANALYTICS_SRI_RE.exec(text)
  if (!match) return false
  return isExternalAnalyticsUrl(match[1], targetOrigin)
}

export interface ParsedAuthCookie {
  name: string
  value: string
  url: string
}

export function parseAuthCookieHeader(raw: string, targetUrl: string): ParsedAuthCookie[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  let origin: string
  try {
    origin = new URL(targetUrl).origin
  } catch {
    origin = targetUrl
  }
  const out: ParsedAuthCookie[] = []
  for (const part of trimmed.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (!name) continue
    out.push({ name, value, url: origin })
  }
  return out
}

export function detectDeclaredProjectCapabilities(dir: string): Set<string> {
  const caps = new Set<string>()
  const addCap = (raw: string) => {
    const norm = raw.trim().toLowerCase()
    if (!norm) return
    caps.add(norm === 'mcp_server' ? 'mcp-server' : norm)
  }

  const configPath = resolve(dir, 'aisaas.config.ts')
  if (existsSync(configPath)) {
    try {
      const cfg = readFileSync(configPath, 'utf8')
      const match = /\bcapabilities\s*:\s*\[([^\]]*)\]/.exec(cfg)
      if (match?.[1]) {
        for (const item of match[1].matchAll(/['"]([^'"]+)['"]/g)) {
          if (item[1]) addCap(item[1])
        }
      }
    } catch {
      // ignore unreadable aisaas.config.ts
    }
  }

  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const profile = parseYaml(readFileSync(profilePath, 'utf8'))
      if (Array.isArray(profile.capabilities)) {
        for (const c of profile.capabilities) {
          addCap(String(c))
        }
      }
    } catch {
      // ignore malformed profile.yaml
    }
  }

  return caps
}

interface RgbaColor {
  r: number
  g: number
  b: number
  a: number
}

function linearSrgbToSrgb255(c: number): number {
  const clamped = Math.max(0, Math.min(1, c))
  const gamma =
    clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055
  return Math.max(0, Math.min(255, gamma * 255))
}

function oklabToSrgb255(L: number, aLab: number, bLab: number): { r: number; g: number; b: number } {
  const l_ = L + 0.3963377774 * aLab + 0.2158037573 * bLab
  const m_ = L - 0.1055613458 * aLab - 0.0638541728 * bLab
  const s_ = L - 0.0894841775 * aLab - 1.291485548 * bLab

  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_

  const rLin = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s

  return {
    r: linearSrgbToSrgb255(rLin),
    g: linearSrgbToSrgb255(gLin),
    b: linearSrgbToSrgb255(bLin),
  }
}

function parseCssAlphaToken(token: string | undefined): number {
  if (token === undefined) return 1
  const t = token.trim()
  if (t === 'none') return 0
  const val = t.endsWith('%') ? parseFloat(t.slice(0, -1)) / 100 : parseFloat(t)
  return Number.isFinite(val) ? Math.max(0, Math.min(1, val)) : Number.NaN
}

function parseCssHueDegrees(token: string): number {
  const t = token.trim()
  if (t === 'none') return 0
  if (t.endsWith('turn')) return parseFloat(t.slice(0, -4)) * 360
  if (t.endsWith('rad')) return (parseFloat(t.slice(0, -3)) * 180) / Math.PI
  if (t.endsWith('grad')) return parseFloat(t.slice(0, -4)) * 0.9
  if (t.endsWith('deg')) return parseFloat(t.slice(0, -3))
  return parseFloat(t)
}

export function parseCssColorToRgba(raw: string): RgbaColor | null {
  const s = raw.trim().toLowerCase()
  if (!s) return null
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }

  if (s.startsWith('#')) {
    const hex = s.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16)
      const g = parseInt(hex[1]! + hex[1]!, 16)
      const b = parseInt(hex[2]! + hex[2]!, 16)
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1
      if ([r, g, b, a].every(Number.isFinite)) return { r, g, b, a }
      return null
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16)
      const g = parseInt(hex.slice(2, 4), 16)
      const b = parseInt(hex.slice(4, 6), 16)
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
      if ([r, g, b, a].every(Number.isFinite)) return { r, g, b, a }
      return null
    }
    return null
  }

  // CSS Color 4 oklch(L C H [/ A])
  const oklchMatch = /^oklch\(\s*([^)]+)\s*\)$/.exec(s)
  if (oklchMatch?.[1]) {
    const slashSplit = oklchMatch[1].split('/')
    if (slashSplit.length > 2) return null
    const coords = slashSplit[0]!.trim().split(/[\s,]+/).filter(Boolean)
    if (coords.length !== 3) return null
    const rawL = coords[0]!
    const rawC = coords[1]!
    const rawH = coords[2]!
    const L =
      rawL === 'none'
        ? 0
        : rawL.endsWith('%')
          ? parseFloat(rawL.slice(0, -1)) / 100
          : parseFloat(rawL)
    const C =
      rawC === 'none'
        ? 0
        : rawC.endsWith('%')
          ? (parseFloat(rawC.slice(0, -1)) / 100) * 0.4
          : parseFloat(rawC)
    const hDeg = parseCssHueDegrees(rawH)
    const a = parseCssAlphaToken(slashSplit[1])
    if (![L, C, hDeg, a].every(Number.isFinite)) return null
    const clampedL = Math.max(0, Math.min(1, L))
    const clampedC = Math.max(0, C)
    const hRad = (hDeg * Math.PI) / 180
    const rgb = oklabToSrgb255(clampedL, clampedC * Math.cos(hRad), clampedC * Math.sin(hRad))
    return { r: rgb.r, g: rgb.g, b: rgb.b, a }
  }

  // CSS Color 4 oklab(L a b [/ A])
  const oklabMatch = /^oklab\(\s*([^)]+)\s*\)$/.exec(s)
  if (oklabMatch?.[1]) {
    const slashSplit = oklabMatch[1].split('/')
    if (slashSplit.length > 2) return null
    const coords = slashSplit[0]!.trim().split(/[\s,]+/).filter(Boolean)
    if (coords.length !== 3) return null
    const rawL = coords[0]!
    const rawA = coords[1]!
    const rawB = coords[2]!
    const L =
      rawL === 'none'
        ? 0
        : rawL.endsWith('%')
          ? parseFloat(rawL.slice(0, -1)) / 100
          : parseFloat(rawL)
    const aLab =
      rawA === 'none'
        ? 0
        : rawA.endsWith('%')
          ? (parseFloat(rawA.slice(0, -1)) / 100) * 0.4
          : parseFloat(rawA)
    const bLab =
      rawB === 'none'
        ? 0
        : rawB.endsWith('%')
          ? (parseFloat(rawB.slice(0, -1)) / 100) * 0.4
          : parseFloat(rawB)
    const a = parseCssAlphaToken(slashSplit[1])
    if (![L, aLab, bLab, a].every(Number.isFinite)) return null
    const rgb = oklabToSrgb255(Math.max(0, Math.min(1, L)), aLab, bLab)
    return { r: rgb.r, g: rgb.g, b: rgb.b, a }
  }

  // CSS Color 4 color(srgb r g b [/ a]) and color(srgb-linear r g b [/ a])
  const colorFnMatch = /^color\(\s*(srgb|srgb-linear)\s+([^)]+)\s*\)$/.exec(s)
  if (colorFnMatch?.[1] && colorFnMatch[2]) {
    const space = colorFnMatch[1]
    const slashSplit = colorFnMatch[2].split('/')
    if (slashSplit.length > 2) return null
    const coords = slashSplit[0]!.trim().split(/[\s,]+/).filter(Boolean)
    if (coords.length !== 3) return null
    const parseUnitChan = (token: string): number => {
      if (token === 'none') return 0
      return token.endsWith('%') ? parseFloat(token.slice(0, -1)) / 100 : parseFloat(token)
    }
    const cR = parseUnitChan(coords[0]!)
    const cG = parseUnitChan(coords[1]!)
    const cB = parseUnitChan(coords[2]!)
    const a = parseCssAlphaToken(slashSplit[1])
    if (![cR, cG, cB, a].every(Number.isFinite)) return null
    if (space === 'srgb-linear') {
      return {
        r: linearSrgbToSrgb255(cR),
        g: linearSrgbToSrgb255(cG),
        b: linearSrgbToSrgb255(cB),
        a,
      }
    }
    return {
      r: Math.max(0, Math.min(255, cR * 255)),
      g: Math.max(0, Math.min(255, cG * 255)),
      b: Math.max(0, Math.min(255, cB * 255)),
      a,
    }
  }

  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/.exec(s)
  if (!rgbMatch?.[1]) return null
  const body = rgbMatch[1].replace(/\s*\/\s*/, ',').replace(/[\s,]+/g, ',')
  const parts = body.split(',').filter(Boolean)
  if (parts.length < 3) return null
  const parseChan = (token: string, isAlpha: boolean): number => {
    if (token === 'none') return 0
    if (token.endsWith('%')) {
      const pct = parseFloat(token.slice(0, -1))
      return isAlpha ? pct / 100 : (pct / 100) * 255
    }
    return parseFloat(token)
  }
  const r = parseChan(parts[0]!, false)
  const g = parseChan(parts[1]!, false)
  const b = parseChan(parts[2]!, false)
  const a = parts[3] !== undefined ? parseChan(parts[3], true) : 1
  if (![r, g, b, a].every(Number.isFinite)) return null
  return {
    r: Math.max(0, Math.min(255, r)),
    g: Math.max(0, Math.min(255, g)),
    b: Math.max(0, Math.min(255, b)),
    a: Math.max(0, Math.min(1, a)),
  }
}

function compositeRgbaOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const outA = fg.a + bg.a * (1 - fg.a)
  if (outA <= 0) return { r: 255, g: 255, b: 255, a: 0 }
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / outA,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / outA,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / outA,
    a: outA,
  }
}

function relativeLuminance(rgb: { r: number; g: number; b: number }): number {
  const toLinear = (c: number): number => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b)
}

export function computeContrastRatio(fgColor: string, bgColor: string): number | null {
  const fg = parseCssColorToRgba(fgColor)
  const bg = parseCssColorToRgba(bgColor)
  if (!fg || !bg) return null
  const white: RgbaColor = { r: 255, g: 255, b: 255, a: 1 }
  const effectiveBg = bg.a < 1 ? compositeRgbaOver(bg, white) : bg
  const effectiveFg = fg.a < 1 ? compositeRgbaOver(fg, effectiveBg) : fg
  const l1 = relativeLuminance(effectiveFg)
  const l2 = relativeLuminance(effectiveBg)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

export function evaluateZeroJsSnapshot(snapshot: ZeroJsDomSnapshot): VisualLayoutCheckFinding {
  const effectiveClientWidth =
    typeof snapshot.documentClientWidth === 'number' && snapshot.documentClientWidth > 0
      ? snapshot.documentClientWidth
      : snapshot.viewportWidth
  const overflowPx = snapshot.documentScrollWidth - Math.max(snapshot.viewportWidth, effectiveClientWidth)
  const issues: string[] = []

  if (overflowPx > 1 || (typeof snapshot.headerOverflowPx === 'number' && snapshot.headerOverflowPx > 2)) {
    const px = Math.max(overflowPx, snapshot.headerOverflowPx ?? 0)
    issues.push(
      `horizontal overflow without JS (+${roundPx(px)}px, scrollWidth=${roundPx(snapshot.documentScrollWidth)}px > viewport=${snapshot.viewportWidth}px)`,
    )
  }

  if (snapshot.rawTextLength > 40 && !snapshot.hasStylesheets && snapshot.styledElementCount === 0) {
    issues.push(
      `unstyled raw-text SSR shell (${snapshot.rawTextLength} chars rendered with 0 stylesheets and 0 styled elements)`,
    )
  }

  if (
    snapshot.headerExists &&
    typeof snapshot.headerHeight === 'number' &&
    snapshot.headerHeight > snapshot.viewportHeight * 0.6
  ) {
    issues.push(
      `unconstrained pre-hydration header height (${roundPx(snapshot.headerHeight)}px > ${roundPx(snapshot.viewportHeight * 0.6)}px)`,
    )
  }

  if (issues.length > 0) {
    return {
      id: 'visual.zero_js_fouc',
      viewport: 'desktop',
      passed: false,
      severity: 'error',
      selector: snapshot.hasSsrShell ? '.ssr-shell' : 'body',
      message: `Zero-JS pre-hydration FOUC detected on ${snapshot.path}: ${issues.join('; ')}`,
      details: {
        path: snapshot.path,
        viewport_width: snapshot.viewportWidth,
        viewport_height: snapshot.viewportHeight,
        document_scroll_width: roundPx(snapshot.documentScrollWidth),
        has_stylesheets: snapshot.hasStylesheets,
        has_ssr_shell: Boolean(snapshot.hasSsrShell),
        raw_text_length: snapshot.rawTextLength,
        styled_element_count: snapshot.styledElementCount,
        ...(typeof snapshot.headerHeight === 'number' ? { header_height_px: roundPx(snapshot.headerHeight) } : {}),
        issues,
      },
    }
  }

  return {
    id: 'visual.zero_js_fouc',
    viewport: 'desktop',
    passed: true,
    severity: 'error',
    selector: snapshot.hasSsrShell ? '.ssr-shell' : 'body',
    message: `Zero-JS pre-hydration shell on ${snapshot.path} renders cleanly without FOUC or horizontal overflow.`,
    details: {
      path: snapshot.path,
      viewport_width: snapshot.viewportWidth,
      document_scroll_width: roundPx(snapshot.documentScrollWidth),
      has_stylesheets: snapshot.hasStylesheets,
      has_ssr_shell: Boolean(snapshot.hasSsrShell),
      styled_element_count: snapshot.styledElementCount,
    },
  }
}

async function handleWalkthroughRoute(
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

function roundPx(val: number): number {
  return Number.isFinite(val) ? Number(val.toFixed(1)) : 0
}

export function evaluateVisualLayoutSnapshot(
  snapshot: VisualLayoutDomSnapshot,
): VisualLayoutEvaluationResult {
  const checks: VisualLayoutCheckFinding[] = []
  const failures: string[] = []
  const vpLabel =
    snapshot.viewport === 'mobile'
      ? 'Mobile'
      : snapshot.viewport === 'compact_desktop'
        ? 'Compact desktop'
        : 'Desktop'
  const effectiveClientWidth =
    typeof snapshot.documentClientWidth === 'number' && snapshot.documentClientWidth > 0
      ? snapshot.documentClientWidth
      : snapshot.viewportWidth
  const overflowByViewport = snapshot.documentScrollWidth > snapshot.viewportWidth + 1
  const overflowByClient = snapshot.documentScrollWidth > effectiveClientWidth + 1
  const horizontalOverflow = overflowByViewport || overflowByClient
  const culprits = (snapshot.overflowingElements ?? []).filter(
    (el) => el && typeof el.selector === 'string' && el.selector.trim().length > 0,
  )

  if (horizontalOverflow) {
    const topCulprit = culprits[0]
    const culpritSummary = topCulprit
      ? ` — overflowing element: ${topCulprit.selector} (right=${roundPx(topCulprit.rect.right)}px, width=${roundPx(topCulprit.rect.width)}px, +${roundPx(topCulprit.overflowPx)}px)`
      : ''
    const message = `${vpLabel} horizontal overflow detected at ${snapshot.viewportWidth}x${snapshot.viewportHeight} (scrollWidth=${roundPx(snapshot.documentScrollWidth)}px > clientWidth=${roundPx(effectiveClientWidth)}px)${culpritSummary}`
    checks.push({
      id: 'visual.horizontal_overflow',
      viewport: snapshot.viewport,
      passed: false,
      severity: 'error',
      selector: topCulprit?.selector ?? 'html',
      message,
      details: {
        viewport_width: snapshot.viewportWidth,
        viewport_height: snapshot.viewportHeight,
        document_scroll_width: roundPx(snapshot.documentScrollWidth),
        document_client_width: roundPx(effectiveClientWidth),
        overflowing_elements: culprits.slice(0, 5).map((c) => ({
          selector: c.selector,
          overflow_px: roundPx(c.overflowPx),
          rect: {
            left: roundPx(c.rect.left),
            top: roundPx(c.rect.top),
            right: roundPx(c.rect.right),
            bottom: roundPx(c.rect.bottom),
            width: roundPx(c.rect.width),
            height: roundPx(c.rect.height),
          },
        })),
      },
    })
    failures.push(message)
  } else {
    checks.push({
      id: 'visual.horizontal_overflow',
      viewport: snapshot.viewport,
      passed: true,
      severity: 'error',
      selector: 'html',
      message: `${vpLabel} horizontal layout fits within ${snapshot.viewportWidth}px viewport (scrollWidth=${roundPx(snapshot.documentScrollWidth)}px).`,
      details: {
        viewport_width: snapshot.viewportWidth,
        viewport_height: snapshot.viewportHeight,
        document_scroll_width: roundPx(snapshot.documentScrollWidth),
        document_client_width: roundPx(effectiveClientWidth),
      },
    })
  }

  const hasAgentData = Boolean(
    snapshot.hasAgentChat ||
      (snapshot.agentToolChildren && snapshot.agentToolChildren.length > 0) ||
      snapshot.agentOutputsToggle ||
      (snapshot.agentComposerTextareas && snapshot.agentComposerTextareas.length > 0),
  )

  if (hasAgentData) {
    // 1. Agent tool summary child horizontal clipping guard
    if (Array.isArray(snapshot.agentToolChildren) && snapshot.agentToolChildren.length > 0) {
      const clipped = snapshot.agentToolChildren
        .map((item) => {
          const rightOverflowPx = item.childRect.right - item.summaryRect.right
          const leftOverflowPx = item.summaryRect.left - item.childRect.left
          return { item, rightOverflowPx, leftOverflowPx }
        })
        .filter(
          ({ rightOverflowPx, leftOverflowPx }) =>
            rightOverflowPx > AGENT_TOOL_OVERFLOW_TOLERANCE_PX ||
            leftOverflowPx > AGENT_TOOL_OVERFLOW_TOLERANCE_PX,
        )

      if (clipped.length > 0) {
        const first = clipped[0]!
        const edgeDesc =
          first.rightOverflowPx > AGENT_TOOL_OVERFLOW_TOLERANCE_PX
            ? `right edge (${roundPx(first.item.childRect.right)}px > ${roundPx(first.item.summaryRect.right)}px, +${roundPx(first.rightOverflowPx)}px)`
            : `left edge (${roundPx(first.item.childRect.left)}px < ${roundPx(first.item.summaryRect.left)}px, -${roundPx(first.leftOverflowPx)}px)`
        const message = `${vpLabel} agent tool summary child clipped: ${first.item.childSelector} overflows ${first.item.summarySelector} ${edgeDesc}`
        checks.push({
          id: 'visual.agent_tool_summary_clip',
          viewport: snapshot.viewport,
          passed: false,
          severity: 'error',
          selector: first.item.childSelector,
          message,
          details: {
            tolerance_px: AGENT_TOOL_OVERFLOW_TOLERANCE_PX,
            violations: clipped.slice(0, 5).map(({ item, rightOverflowPx, leftOverflowPx }) => ({
              summary_selector: item.summarySelector,
              summary_rect: item.summaryRect,
              child_selector: item.childSelector,
              child_rect: item.childRect,
              overflow_right_px: roundPx(rightOverflowPx),
              overflow_left_px: roundPx(leftOverflowPx),
            })),
          },
        })
        failures.push(message)
      } else {
        checks.push({
          id: 'visual.agent_tool_summary_clip',
          viewport: snapshot.viewport,
          passed: true,
          severity: 'error',
          selector: '.agent-tool__summary',
          message: `${vpLabel} agent tool summary children (${snapshot.agentToolChildren.length}) fit within container bounds.`,
          details: { checked_count: snapshot.agentToolChildren.length },
        })
      }
    }

    // 2. Agent outputs drawer toggle & aria-expanded parity guard
    if (snapshot.agentOutputsToggle) {
      const toggle = snapshot.agentOutputsToggle
      const toggleIssues: string[] = []
      const expectedInitialAria = toggle.initialDrawerVisible ? 'true' : 'false'

      if (toggle.initialAriaExpanded !== expectedInitialAria) {
        toggleIssues.push(
          `initial aria-expanded="${toggle.initialAriaExpanded ?? 'null'}" does not match ${toggle.drawerSelector} visible=${toggle.initialDrawerVisible}`,
        )
      }

      if (toggle.interactionTested || toggle.afterToggleClickDrawerVisible !== undefined) {
        if (toggle.afterToggleClickDrawerVisible === toggle.initialDrawerVisible) {
          toggleIssues.push(
            `clicking ${toggle.toggleSelector} did not change ${toggle.drawerSelector} visibility (remained visible=${toggle.initialDrawerVisible})`,
          )
        } else if (
          toggle.afterToggleClickAriaExpanded !== undefined &&
          toggle.afterToggleClickAriaExpanded !== String(toggle.afterToggleClickDrawerVisible)
        ) {
          toggleIssues.push(
            `after clicking ${toggle.toggleSelector}, aria-expanded="${toggle.afterToggleClickAriaExpanded ?? 'null'}" did not match visible=${toggle.afterToggleClickDrawerVisible}`,
          )
        }
      }

      if (toggle.closeSelector && toggle.afterCloseClickDrawerVisible !== undefined) {
        if (toggle.afterCloseClickDrawerVisible !== false) {
          toggleIssues.push(
            `clicking ${toggle.closeSelector} did not close ${toggle.drawerSelector} (remained visible=true)`,
          )
        } else if (
          toggle.afterCloseClickAriaExpanded !== undefined &&
          toggle.afterCloseClickAriaExpanded !== 'false'
        ) {
          toggleIssues.push(
            `after clicking ${toggle.closeSelector}, ${toggle.toggleSelector} aria-expanded="${toggle.afterCloseClickAriaExpanded ?? 'null'}" (expected "false")`,
          )
        }
      }

      if (toggleIssues.length > 0) {
        const message = `${vpLabel} agent outputs drawer toggle mismatch (${toggle.toggleSelector}): ${toggleIssues.join('; ')}`
        checks.push({
          id: 'visual.agent_outputs_drawer_toggle',
          viewport: snapshot.viewport,
          passed: false,
          severity: 'error',
          selector: toggle.toggleSelector,
          message,
          details: {
            toggle_selector: toggle.toggleSelector,
            drawer_selector: toggle.drawerSelector,
            close_selector: toggle.closeSelector ?? null,
            initial_aria_expanded: toggle.initialAriaExpanded,
            initial_drawer_visible: toggle.initialDrawerVisible,
            after_toggle_aria_expanded: toggle.afterToggleClickAriaExpanded ?? null,
            after_toggle_drawer_visible: toggle.afterToggleClickDrawerVisible ?? null,
            after_close_aria_expanded: toggle.afterCloseClickAriaExpanded ?? null,
            after_close_drawer_visible: toggle.afterCloseClickDrawerVisible ?? null,
            issues: toggleIssues,
          },
        })
        failures.push(message)
      } else {
        checks.push({
          id: 'visual.agent_outputs_drawer_toggle',
          viewport: snapshot.viewport,
          passed: true,
          severity: 'error',
          selector: toggle.toggleSelector,
          message: `${vpLabel} agent outputs drawer toggle (${toggle.toggleSelector}) aria-expanded and visibility match.`,
          details: {
            toggle_selector: toggle.toggleSelector,
            drawer_selector: toggle.drawerSelector,
            initial_aria_expanded: toggle.initialAriaExpanded,
            initial_drawer_visible: toggle.initialDrawerVisible,
            interaction_tested: Boolean(toggle.interactionTested),
          },
        })
      }
    }

    // 3. Agent composer <textarea> height, horizontal overflow, and placeholder clipping guard
    if (Array.isArray(snapshot.agentComposerTextareas) && snapshot.agentComposerTextareas.length > 0) {
      const textareaViolations: Array<{
        selector: string
        reasons: string[]
        clientHeight: number
        scrollHeight: number
        clientWidth: number
        scrollWidth: number
        rect?: VisualBoundingBox
      }> = []

      for (const ta of snapshot.agentComposerTextareas) {
        const reasons: string[] = []
        if (ta.clientHeight < AGENT_TEXTAREA_MIN_HEIGHT_PX) {
          reasons.push(
            `clientHeight=${roundPx(ta.clientHeight)}px < ${AGENT_TEXTAREA_MIN_HEIGHT_PX}px minimum`,
          )
        }
        if (ta.scrollWidth > ta.clientWidth + 1) {
          reasons.push(
            `horizontal overflow (scrollWidth=${roundPx(ta.scrollWidth)}px > clientWidth=${roundPx(ta.clientWidth)}px)`,
          )
        }
        if (ta.isEmpty && ta.hasPlaceholder && ta.scrollHeight > ta.clientHeight + 2) {
          reasons.push(
            `placeholder clipped vertically (scrollHeight=${roundPx(ta.scrollHeight)}px > clientHeight=${roundPx(ta.clientHeight)}px)`,
          )
        }
        if (reasons.length > 0) {
          textareaViolations.push({
            selector: ta.selector,
            reasons,
            clientHeight: roundPx(ta.clientHeight),
            scrollHeight: roundPx(ta.scrollHeight),
            clientWidth: roundPx(ta.clientWidth),
            scrollWidth: roundPx(ta.scrollWidth),
            ...(ta.rect ? { rect: ta.rect } : {}),
          })
        }
      }

      if (textareaViolations.length > 0) {
        const first = textareaViolations[0]!
        const message = `${vpLabel} agent composer textarea layout issue (${first.selector}): ${first.reasons.join('; ')}`
        checks.push({
          id: 'visual.agent_composer_textarea',
          viewport: snapshot.viewport,
          passed: false,
          severity: 'error',
          selector: first.selector,
          message,
          details: {
            min_height_px: AGENT_TEXTAREA_MIN_HEIGHT_PX,
            violations: textareaViolations,
          },
        })
        failures.push(message)
      } else {
        checks.push({
          id: 'visual.agent_composer_textarea',
          viewport: snapshot.viewport,
          passed: true,
          severity: 'error',
          selector: snapshot.agentComposerTextareas[0]!.selector,
          message: `${vpLabel} agent composer textarea (${snapshot.agentComposerTextareas.length}) meets height and overflow requirements.`,
          details: {
            checked_count: snapshot.agentComposerTextareas.length,
            min_height_px: AGENT_TEXTAREA_MIN_HEIGHT_PX,
          },
        })
      }
    }
  }

  // Universal layout check 1: visual.element_overlap (interactive/nav items in <header>, <nav>, [role="toolbar"])
  if (Array.isArray(snapshot.interactiveElements)) {
    const visibleItems = snapshot.interactiveElements.filter(
      (item) =>
        item &&
        typeof item.selector === 'string' &&
        item.rect &&
        item.rect.width > 0 &&
        item.rect.height > 0,
    )
    const overlaps: Array<{
      a_selector: string
      a_text?: string
      a_rect: VisualBoundingBox
      b_selector: string
      b_text?: string
      b_rect: VisualBoundingBox
      overlap_width_px: number
      overlap_height_px: number
    }> = []

    for (let i = 0; i < visibleItems.length; i++) {
      const a = visibleItems[i]!
      for (let j = i + 1; j < visibleItems.length; j++) {
        const b = visibleItems[j]!
        if (
          (typeof a.id === 'number' && Array.isArray(b.ancestorIds) && b.ancestorIds.includes(a.id)) ||
          (typeof b.id === 'number' && Array.isArray(a.ancestorIds) && a.ancestorIds.includes(b.id))
        ) {
          continue
        }
        const overlapWidth = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left)
        const overlapHeight = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top)
        if (
          overlapWidth > ELEMENT_OVERLAP_TOLERANCE_PX &&
          overlapHeight > ELEMENT_OVERLAP_TOLERANCE_PX
        ) {
          overlaps.push({
            a_selector: a.selector,
            ...(a.text ? { a_text: a.text } : {}),
            a_rect: {
              left: roundPx(a.rect.left),
              top: roundPx(a.rect.top),
              right: roundPx(a.rect.right),
              bottom: roundPx(a.rect.bottom),
              width: roundPx(a.rect.width),
              height: roundPx(a.rect.height),
            },
            b_selector: b.selector,
            ...(b.text ? { b_text: b.text } : {}),
            b_rect: {
              left: roundPx(b.rect.left),
              top: roundPx(b.rect.top),
              right: roundPx(b.rect.right),
              bottom: roundPx(b.rect.bottom),
              width: roundPx(b.rect.width),
              height: roundPx(b.rect.height),
            },
            overlap_width_px: roundPx(overlapWidth),
            overlap_height_px: roundPx(overlapHeight),
          })
        }
      }
    }

    if (overlaps.length > 0) {
      const first = overlaps[0]!
      const labelA = first.a_text ? `${first.a_selector} ("${first.a_text}")` : first.a_selector
      const labelB = first.b_text ? `${first.b_selector} ("${first.b_text}")` : first.b_selector
      const rectStr = (r: VisualBoundingBox) =>
        `[${r.left},${r.top},${r.right},${r.bottom} ${r.width}x${r.height}]`
      const message = `${vpLabel} interactive element overlap at ${snapshot.viewportWidth}x${snapshot.viewportHeight}: ${labelA} ${rectStr(first.a_rect)} overlaps ${labelB} ${rectStr(first.b_rect)} by ${first.overlap_width_px}px×${first.overlap_height_px}px`
      checks.push({
        id: 'visual.element_overlap',
        viewport: snapshot.viewport,
        passed: false,
        severity: 'error',
        selector: first.a_selector,
        message,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          tolerance_px: ELEMENT_OVERLAP_TOLERANCE_PX,
          overlap_count: overlaps.length,
          overlaps: overlaps.slice(0, 10),
        },
      })
      failures.push(message)
    } else {
      checks.push({
        id: 'visual.element_overlap',
        viewport: snapshot.viewport,
        passed: true,
        severity: 'error',
        selector: 'header, nav, [role="toolbar"]',
        message: `${vpLabel} interactive/nav elements (${visibleItems.length}) have zero bounding-box overlaps at ${snapshot.viewportWidth}x${snapshot.viewportHeight}.`,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          checked_count: visibleItems.length,
        },
      })
    }
  }

  // Universal layout check 2: visual.text_clip (unintended horizontal text clipping on buttons/nav links)
  if (Array.isArray(snapshot.textClipElements)) {
    const clipViolations: Array<{
      selector: string
      text?: string
      scroll_width: number
      client_width: number
      clip_px: number
      overflow_x: string
      text_overflow: string
      rect?: VisualBoundingBox
    }> = []

    for (const item of snapshot.textClipElements) {
      if (!item || typeof item.selector !== 'string') continue
      if (item.clientWidth <= 0) continue
      const overflowX = (item.overflowX ?? '').trim().toLowerCase()
      const textOverflow = (item.textOverflow ?? '').trim().toLowerCase()
      if (textOverflow === 'ellipsis' || overflowX === 'auto' || overflowX === 'scroll') {
        continue
      }
      const clipPx = item.scrollWidth - item.clientWidth
      if (clipPx > TEXT_CLIP_TOLERANCE_PX) {
        clipViolations.push({
          selector: item.selector,
          ...(item.text ? { text: item.text } : {}),
          scroll_width: roundPx(item.scrollWidth),
          client_width: roundPx(item.clientWidth),
          clip_px: roundPx(clipPx),
          overflow_x: overflowX || 'visible',
          text_overflow: textOverflow || 'clip',
          ...(item.rect ? { rect: item.rect } : {}),
        })
      }
    }

    if (clipViolations.length > 0) {
      const first = clipViolations[0]!
      const label = first.text ? `${first.selector} ("${first.text}")` : first.selector
      const message = `${vpLabel} nav/button text clipped at ${snapshot.viewportWidth}x${snapshot.viewportHeight}: ${label} (scrollWidth=${first.scroll_width}px > clientWidth=${first.client_width}px, +${first.clip_px}px)`
      checks.push({
        id: 'visual.text_clip',
        viewport: snapshot.viewport,
        passed: false,
        severity: 'error',
        selector: first.selector,
        message,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          tolerance_px: TEXT_CLIP_TOLERANCE_PX,
          violation_count: clipViolations.length,
          violations: clipViolations.slice(0, 10),
        },
      })
      failures.push(message)
    } else {
      checks.push({
        id: 'visual.text_clip',
        viewport: snapshot.viewport,
        passed: true,
        severity: 'error',
        selector: 'header a, header button, nav a, nav button',
        message: `${vpLabel} nav links & buttons (${snapshot.textClipElements.length}) have zero unintended text clipping.`,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          checked_count: snapshot.textClipElements.length,
        },
      })
    }
  }

  // Universal layout check 3: visual.broken_images (visible <img> with complete && naturalWidth === 0)
  if (Array.isArray(snapshot.images)) {
    const visibleImages = snapshot.images.filter((img) => {
      if (!img || typeof img.selector !== 'string') return false
      if (img.visible === false) return false
      if (img.rect && (img.rect.width <= 0 || img.rect.height <= 0)) return false
      return true
    })
    const brokenImages = visibleImages
      .filter((img) => img.complete && img.naturalWidth === 0)
      .map((img) => ({
        selector: img.selector,
        src: img.src,
        ...(img.alt ? { alt: img.alt } : {}),
        ...(img.rect ? { rect: img.rect } : {}),
      }))

    if (brokenImages.length > 0) {
      const first = brokenImages[0]!
      const message = `${vpLabel} broken image detected at ${snapshot.viewportWidth}x${snapshot.viewportHeight}: ${first.selector} (src="${first.src || '(empty)'}", naturalWidth=0)`
      checks.push({
        id: 'visual.broken_images',
        viewport: snapshot.viewport,
        passed: false,
        severity: 'error',
        selector: first.selector,
        message,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          broken_count: brokenImages.length,
          broken_images: brokenImages.slice(0, 10),
        },
      })
      failures.push(message)
    } else {
      checks.push({
        id: 'visual.broken_images',
        viewport: snapshot.viewport,
        passed: true,
        severity: 'error',
        selector: 'img',
        message: `${vpLabel} visible images (${visibleImages.length}) loaded with non-zero naturalWidth.`,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          checked_count: visibleImages.length,
        },
      })
    }
  }

  // Universal layout check 4: visual.low_contrast (WCAG AA 4.5:1 for normal text <18pt/<24px non-bold, 3.0:1 for large text)
  if (Array.isArray(snapshot.contrastElements)) {
    const violations: Array<{
      selector: string
      text?: string
      color: string
      background_color: string
      contrast_ratio: number
      min_ratio: number
      is_large_text: boolean
      font_size_px?: number
      font_weight?: number
      rect?: VisualBoundingBox
    }> = []
    let checkedCount = 0

    for (const item of snapshot.contrastElements) {
      if (!item || typeof item.selector !== 'string' || !item.color || !item.backgroundColor) continue
      const ratio = computeContrastRatio(item.color, item.backgroundColor)
      if (ratio === null) continue
      checkedCount += 1
      const isLarge = isLargeTextForContrast(item.fontSizePx, item.fontWeight)
      const minRatio = requiredWcagContrastRatio(item.fontSizePx, item.fontWeight)
      if (ratio < minRatio) {
        violations.push({
          selector: item.selector,
          ...(item.text ? { text: item.text } : {}),
          color: item.color,
          background_color: item.backgroundColor,
          contrast_ratio: Number(ratio.toFixed(2)),
          min_ratio: minRatio,
          is_large_text: isLarge,
          ...(typeof item.fontSizePx === 'number' ? { font_size_px: item.fontSizePx } : {}),
          ...(typeof item.fontWeight === 'number' ? { font_weight: item.fontWeight } : {}),
          ...(item.rect ? { rect: item.rect } : {}),
        })
      }
    }

    if (violations.length > 0) {
      const first = violations[0]!
      const label = first.text ? `${first.selector} ("${first.text}")` : first.selector
      const message = `${vpLabel} low text/background contrast at ${snapshot.viewportWidth}x${snapshot.viewportHeight}: ${label} has WCAG contrast ratio ${first.contrast_ratio}:1 (< ${first.min_ratio}:1, color=${first.color}, bg=${first.background_color})`
      checks.push({
        id: 'visual.low_contrast',
        viewport: snapshot.viewport,
        passed: false,
        severity: 'error',
        selector: first.selector,
        message,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          min_ratio: first.min_ratio,
          min_normal_ratio: MIN_NORMAL_TEXT_CONTRAST_RATIO,
          min_large_ratio: MIN_LARGE_TEXT_CONTRAST_RATIO,
          checked_count: checkedCount,
          violation_count: violations.length,
          violations: violations.slice(0, 10),
        },
      })
      failures.push(message)
    } else {
      checks.push({
        id: 'visual.low_contrast',
        viewport: snapshot.viewport,
        passed: true,
        severity: 'error',
        selector: 'a, button, [role="button"], [class*="badge"], p, li, h1, h2, h3',
        message: `${vpLabel} visible text/controls (${checkedCount}) meet WCAG AA contrast ratio (>= ${MIN_NORMAL_TEXT_CONTRAST_RATIO}:1 normal / >= ${MIN_LARGE_TEXT_CONTRAST_RATIO}:1 large).`,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          min_ratio: MIN_NORMAL_TEXT_CONTRAST_RATIO,
          min_normal_ratio: MIN_NORMAL_TEXT_CONTRAST_RATIO,
          min_large_ratio: MIN_LARGE_TEXT_CONTRAST_RATIO,
          checked_count: checkedCount,
        },
      })
    }
  }

  return {
    passed: failures.length === 0,
    horizontal_overflow: horizontalOverflow,
    checks,
    failures,
  }
}

export function isNonHtmlEndpointPath(rawPath: string): boolean {
  const normalized = normalizeRoutePath(rawPath).toLowerCase()
  const pathname = normalized.split(/[?#]/)[0] ?? normalized
  return (
    MACHINE_ENDPOINT_EXACT_PATHS.has(pathname) ||
    NON_HTML_ENDPOINT_EXT_RE.test(pathname)
  )
}

export function isDynamicRoutePattern(rawPath: string): boolean {
  const normalized = normalizeRoutePath(rawPath)
  return DYNAMIC_ROUTE_SEGMENT_RE.test(normalized) || /[\[\]]/.test(normalized)
}

export interface ClassifiedAppGraphPages {
  html_pages: string[]
  non_html_paths: string[]
  dynamic_paths: string[]
}

export function classifyAppGraphPages(
  dir: string,
  precompiledGraph?: AppGraph,
): ClassifiedAppGraphPages {
  const graph = precompiledGraph ?? compileAppGraph(dir)
  const seenHtml = new Set<string>()
  const htmlPages: string[] = []
  const nonHtmlSet = new Set<string>()
  const dynamicSet = new Set<string>()

  const addHtml = (raw: string) => {
    const normalized = normalizeRoutePath(raw)
    if (isDynamicRoutePattern(normalized)) {
      dynamicSet.add(normalized)
      return
    }
    if (isNonHtmlEndpointPath(normalized)) {
      nonHtmlSet.add(normalized)
      return
    }
    if (EXCLUDED_PUBLIC_PAGES.has(normalized)) return
    if (seenHtml.has(normalized)) return
    seenHtml.add(normalized)
    htmlPages.push(normalized)
  }

  addHtml('/')
  for (const node of graph.nodes) {
    if (node.kind === 'page') {
      addHtml(node.name)
    }
  }
  return {
    html_pages: htmlPages,
    non_html_paths: Array.from(nonHtmlSet).sort(),
    dynamic_paths: Array.from(dynamicSet).sort(),
  }
}

export function resolvePublicAppGraphPages(dir: string, precompiledGraph?: AppGraph): string[] {
  return classifyAppGraphPages(dir, precompiledGraph).html_pages
}

export function resolveAuthAppGraphPages(dir: string, precompiledGraph?: AppGraph): string[] {
  const graph = precompiledGraph ?? compileAppGraph(dir)
  const found = new Set<string>()

  for (const node of graph.nodes) {
    if (node.kind === 'page') {
      const normalized = normalizeRoutePath(node.name)
      if (AUTH_AUDIT_PAGES.has(normalized)) {
        found.add(normalized)
      }
    }
  }

  const pageRoots = [
    resolve(dir, 'web', 'src', 'pages'),
    resolve(dir, 'src', 'pages'),
    resolve(dir, 'site', 'pages'),
  ]
  for (const pagesRoot of pageRoots) {
    if (!existsSync(pagesRoot)) continue
    for (const authRoute of AUTH_AUDIT_PAGES) {
      const slug = authRoute.slice(1)
      const pascalName = `${slug.charAt(0).toUpperCase()}${slug.slice(1)}Page`
      const candidates = [
        join(pagesRoot, `${pascalName}.tsx`),
        join(pagesRoot, `${pascalName}.jsx`),
        join(pagesRoot, `${slug}.astro`),
        join(pagesRoot, `${slug}.tsx`),
        join(pagesRoot, `${slug}.html`),
        join(pagesRoot, slug, 'index.astro'),
        join(pagesRoot, slug, 'index.tsx'),
        join(pagesRoot, slug, 'index.html'),
      ]
      if (candidates.some((c) => existsSync(c))) {
        found.add(authRoute)
      }
    }
  }

  return Array.from(found).sort()
}

export function resolveAppPagesForBrowserAudit(
  dir: string,
  precompiledGraph?: AppGraph,
): BrowserAuditPageTarget[] {
  const graph = precompiledGraph ?? compileAppGraph(dir)
  const publicPages = resolvePublicAppGraphPages(dir, graph)
  const authPages = resolveAuthAppGraphPages(dir, graph)
  const seen = new Set<string>()
  const targets: BrowserAuditPageTarget[] = []

  for (const p of publicPages) {
    if (seen.has(p)) continue
    seen.add(p)
    targets.push({ path: p, role: 'public' })
  }
  for (const p of authPages) {
    if (seen.has(p)) continue
    seen.add(p)
    targets.push({ path: p, role: 'auth' })
  }
  return targets
}

export interface DynamicRouteSampleGroup {
  pattern: string
  sampled: string[]
  total: number
  omitted: string[]
}

export interface SampleDynamicPagesResult {
  targets: BrowserAuditPageTarget[]
  groups: DynamicRouteSampleGroup[]
  omitted_paths: string[]
}

function splitRouteSegments(routePath: string): string[] {
  return normalizeRoutePath(routePath)
    .split('/')
    .filter((s) => s.length > 0)
}

function isDynamicSegmentToken(seg: string): boolean {
  return seg.startsWith(':') || (seg.startsWith('[') && seg.endsWith(']')) || seg === '*'
}

function matchExplicitDynamicPattern(routeSegments: readonly string[], pattern: string): string | null {
  const patSegments = splitRouteSegments(pattern)
  if (patSegments.length !== routeSegments.length || patSegments.length < 2) return null
  let hasDynamic = false
  for (let i = 0; i < patSegments.length; i++) {
    const p = patSegments[i]!
    const r = routeSegments[i]!
    if (isDynamicSegmentToken(p)) {
      hasDynamic = true
      continue
    }
    if (p !== r) return null
  }
  if (!hasDynamic) return null
  return '/' + patSegments.map((p) => (isDynamicSegmentToken(p) ? ':slug' : p)).join('/')
}

/**
 * Keeps all core conversion / auth / top-level static routes (depth <= 1) and
 * reduces repeated nested dynamic route families (e.g. /games/:slug, /games/:slug/play,
 * /guides/:slug, /tools/:slug) to representative samples per pattern.
 */
export function sampleDynamicAuditPages(
  targets: readonly BrowserAuditPageTarget[],
  options?: {
    dynamicPatterns?: readonly string[]
    samplesPerPattern?: number
  },
): SampleDynamicPagesResult {
  const samplesPerPattern = Math.max(1, Math.floor(options?.samplesPerPattern ?? 1))
  const explicitPatterns = (options?.dynamicPatterns ?? [])
    .map((p) => normalizeRoutePath(p))
    .filter((p) => isDynamicRoutePattern(p))

  const explicitMatched = new Map<number, string>()
  const inferredCandidates = new Map<string, Array<{ idx: number; segments: string[] }>>()

  for (let idx = 0; idx < targets.length; idx++) {
    const target = targets[idx]!
    if (target.role === 'auth') continue
    const segments = splitRouteSegments(target.path)
    if (segments.length <= 1) continue

    let matchedPattern: string | null = null
    for (const pat of explicitPatterns) {
      matchedPattern = matchExplicitDynamicPattern(segments, pat)
      if (matchedPattern) break
    }
    if (matchedPattern) {
      explicitMatched.set(idx, matchedPattern)
      continue
    }

    const bucketKey = `${segments.length}:${segments[0]!}`
    const list = inferredCandidates.get(bucketKey) ?? []
    list.push({ idx, segments })
    inferredCandidates.set(bucketKey, list)
  }

  const indexToPattern = new Map<number, string>(explicitMatched)
  for (const entries of inferredCandidates.values()) {
    if (entries.length < 2) continue
    const segLen = entries[0]!.segments.length
    const patternParts: string[] = [entries[0]!.segments[0]!]
    let dynamicCount = 0
    const varyingPositions: number[] = []
    for (let pos = 1; pos < segLen; pos++) {
      const distinct = new Set(entries.map((e) => e.segments[pos]!))
      if (distinct.size > 1) {
        varyingPositions.push(pos)
      }
    }
    if (varyingPositions.length === 0) continue
    for (let pos = 1; pos < segLen; pos++) {
      if (varyingPositions.includes(pos)) {
        dynamicCount += 1
        patternParts.push(varyingPositions.length === 1 ? ':slug' : `:param${dynamicCount}`)
      } else {
        patternParts.push(entries[0]!.segments[pos]!)
      }
    }
    const inferredPattern = '/' + patternParts.join('/')
    for (const entry of entries) {
      indexToPattern.set(entry.idx, inferredPattern)
    }
  }

  const groupMap = new Map<string, { sampled: string[]; omitted: string[] }>()
  const keptTargets: BrowserAuditPageTarget[] = []
  const omittedPaths: string[] = []

  for (let idx = 0; idx < targets.length; idx++) {
    const target = targets[idx]!
    const pattern = indexToPattern.get(idx)
    if (!pattern) {
      keptTargets.push(target)
      continue
    }
    let group = groupMap.get(pattern)
    if (!group) {
      group = { sampled: [], omitted: [] }
      groupMap.set(pattern, group)
    }
    if (group.sampled.length < samplesPerPattern) {
      group.sampled.push(target.path)
      keptTargets.push(target)
    } else {
      group.omitted.push(target.path)
      omittedPaths.push(target.path)
    }
  }

  const groups: DynamicRouteSampleGroup[] = Array.from(groupMap.entries()).map(([pattern, g]) => ({
    pattern,
    sampled: g.sampled,
    total: g.sampled.length + g.omitted.length,
    omitted: g.omitted,
  }))

  return {
    targets: keptTargets,
    groups,
    omitted_paths: omittedPaths,
  }
}

export interface StaleDistCheckResult {
  stale: boolean
  reason: 'fresh' | 'dist_missing' | 'source_newer_than_dist' | 'no_frontend_sources'
  dist_exists: boolean
  newest_source_mtime_ms: number | null
  newest_dist_mtime_ms: number | null
  stale_file_count: number
  stale_files_sample: string[]
}

export interface ServeDistFreshnessResult {
  stale_dist_detected: boolean
  rebuilt_stale_dist: boolean
  stale_files_sample: string[]
  build_command?: string
  warning?: string
  check: StaleDistCheckResult
}

const STALE_SCAN_SKIP_DIRS = new Set(['node_modules', '.git', '.astro', '.wrangler'])

function collectFileMtimes(dir: string, root: string): Array<{ relPath: string; mtimeMs: number }> {
  if (!existsSync(dir)) return []
  const results: Array<{ relPath: string; mtimeMs: number }> = []
  const stack: string[] = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name === '.DS_Store') continue
      const abs = join(current, entry.name)
      if (entry.isDirectory()) {
        if (STALE_SCAN_SKIP_DIRS.has(entry.name)) continue
        stack.push(abs)
      } else if (entry.isFile()) {
        try {
          const st = statSync(abs)
          results.push({
            relPath: relative(root, abs).replace(/\\/g, '/'),
            mtimeMs: st.mtimeMs,
          })
        } catch {
          // skip transient files
        }
      }
    }
  }
  return results
}

export function detectStaleDist(projectDir: string): StaleDistCheckResult {
  const root = resolve(projectDir)
  const sourceFiles: Array<{ relPath: string; mtimeMs: number }> = [
    ...collectFileMtimes(resolve(root, 'web', 'src'), root),
    ...collectFileMtimes(resolve(root, 'src'), root),
    ...collectFileMtimes(resolve(root, 'shared'), root),
    ...collectFileMtimes(resolve(root, 'public'), root),
    ...collectFileMtimes(resolve(root, 'content'), root),
  ]

  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        (entry.name === 'index.html' ||
          /^vite\.config\./i.test(entry.name) ||
          /^astro\.config\./i.test(entry.name))
      ) {
        const abs = resolve(root, entry.name)
        try {
          sourceFiles.push({ relPath: entry.name, mtimeMs: statSync(abs).mtimeMs })
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore unreadable root
  }

  const hasExplicitFrontendSources = sourceFiles.length > 0

  let hasBuildScript = false
  const pkgPath = resolve(root, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const st = statSync(pkgPath)
      if (st.isFile()) {
        sourceFiles.push({ relPath: 'package.json', mtimeMs: st.mtimeMs })
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> }
        hasBuildScript = typeof parsed?.scripts?.build === 'string' && parsed.scripts.build.trim().length > 0
      }
    } catch {
      // ignore malformed package.json
    }
  }

  const distFiles = collectFileMtimes(resolve(root, 'dist'), root)
  const distExists = distFiles.length > 0
  const newestDistMtimeMs = distExists ? Math.max(...distFiles.map((f) => f.mtimeMs)) : null

  if (!distExists) {
    let usesNonDistStaticAssets = false
    if (!hasBuildScript) {
      const wranglerCfg = resolveWranglerConfigPath(root)
      if (wranglerCfg) {
        try {
          const rawCfg = readFileSync(wranglerCfg.absolute, 'utf8')
          const assetsDirMatch =
            /"assets"\s*:\s*\{[^}]*"directory"\s*:\s*"([^"]+)"/s.exec(rawCfg) ??
            /\[assets\][\s\S]*?^\s*directory\s*=\s*['"]([^'"]+)['"]/m.exec(rawCfg)
          const assetsDir = assetsDirMatch?.[1]?.trim()
          if (assetsDir && !/(?:^|\/)dist(?:\/|$)/.test(assetsDir)) {
            const resolvedAssets = resolve(dirname(wranglerCfg.absolute), assetsDir)
            if (existsSync(resolvedAssets)) {
              usesNonDistStaticAssets = true
            }
          }
        } catch {
          // ignore unreadable wrangler config
        }
      }
    }
    if ((!hasExplicitFrontendSources && !hasBuildScript) || usesNonDistStaticAssets) {
      return {
        stale: false,
        reason: 'no_frontend_sources',
        dist_exists: false,
        newest_source_mtime_ms: null,
        newest_dist_mtime_ms: null,
        stale_file_count: 0,
        stale_files_sample: [],
      }
    }
    const sorted = [...sourceFiles].sort((a, b) => b.mtimeMs - a.mtimeMs)
    return {
      stale: true,
      reason: 'dist_missing',
      dist_exists: false,
      newest_source_mtime_ms: sorted[0]?.mtimeMs ?? null,
      newest_dist_mtime_ms: null,
      stale_file_count: sorted.length,
      stale_files_sample: sorted.slice(0, 10).map((f) => f.relPath),
    }
  }

  const newestSourceMtimeMs =
    sourceFiles.length > 0 ? Math.max(...sourceFiles.map((f) => f.mtimeMs)) : null
  const staleFiles = sourceFiles
    .filter((f) => f.mtimeMs > newestDistMtimeMs!)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)

  if (staleFiles.length > 0) {
    return {
      stale: true,
      reason: 'source_newer_than_dist',
      dist_exists: true,
      newest_source_mtime_ms: newestSourceMtimeMs,
      newest_dist_mtime_ms: newestDistMtimeMs,
      stale_file_count: staleFiles.length,
      stale_files_sample: staleFiles.slice(0, 10).map((f) => f.relPath),
    }
  }

  return {
    stale: false,
    reason: 'fresh',
    dist_exists: true,
    newest_source_mtime_ms: newestSourceMtimeMs,
    newest_dist_mtime_ms: newestDistMtimeMs,
    stale_file_count: 0,
    stale_files_sample: [],
  }
}

export function ensureFreshDistForServe(
  projectDir: string,
  opts?: {
    noBuild?: boolean
    runBuild?: (
      pm: 'pnpm' | 'npm',
      args: string[],
      cwd: string,
    ) => { status: number | null; stderr?: string; stdout?: string; error?: Error }
  },
): ServeDistFreshnessResult {
  const root = resolve(projectDir)
  const check = detectStaleDist(root)
  if (!check.stale) {
    return {
      stale_dist_detected: false,
      rebuilt_stale_dist: false,
      stale_files_sample: [],
      check,
    }
  }

  const pkgPath = resolve(root, 'package.json')
  let pkg: { packageManager?: string; scripts?: Record<string, string> } | null = null
  if (existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        packageManager?: string
        scripts?: Record<string, string>
      }
    } catch {
      pkg = null
    }
  }

  const hasBuildScript = Boolean(pkg?.scripts?.build && String(pkg.scripts.build).trim().length > 0)
  const hasNodeModules = existsSync(resolve(root, 'node_modules'))
  const sampleText = check.stale_files_sample.slice(0, 5).join(', ')
  const statusDesc = check.reason === 'dist_missing' ? 'missing' : `stale (${sampleText})`

  if (opts?.noBuild) {
    return {
      stale_dist_detected: true,
      rebuilt_stale_dist: false,
      stale_files_sample: check.stale_files_sample,
      warning: `STALE_DIST_DETECTED: dist/ is ${statusDesc}, but auto-rebuild was skipped via --no-build. Run build before serving to avoid stale assets.`,
      check,
    }
  }

  if (!hasBuildScript || !hasNodeModules) {
    const skipReason = !hasBuildScript
      ? 'package.json has no "build" script'
      : 'node_modules is not installed'
    return {
      stale_dist_detected: true,
      rebuilt_stale_dist: false,
      stale_files_sample: check.stale_files_sample,
      warning: `STALE_DIST_DETECTED: dist/ is ${statusDesc}, and auto-rebuild was skipped because ${skipReason}.`,
      check,
    }
  }

  const usePnpm = Boolean(
    pkg?.packageManager?.startsWith('pnpm') || existsSync(resolve(root, 'pnpm-lock.yaml')),
  )
  const pm: 'pnpm' | 'npm' = usePnpm ? 'pnpm' : 'npm'
  const args = usePnpm ? ['build'] : ['run', 'build']
  const buildCommand = `${pm} ${args.join(' ')}`

  const proc = opts?.runBuild
    ? opts.runBuild(pm, args, root)
    : spawnSync(pm, args, {
        cwd: root,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 180000,
      })

  if (proc.error || proc.status !== 0) {
    const errText = (
      (typeof proc.stderr === 'string' ? proc.stderr : '') ||
      (typeof proc.stdout === 'string' ? proc.stdout : '') ||
      proc.error?.message ||
      'unknown build error'
    )
      .trim()
      .slice(-400)
    throw new CliExecutionError({
      code: 'STALE_DIST_DETECTED',
      category: 'runtime',
      reason: `STALE_DIST_DETECTED: dist/ is ${statusDesc} and automatic rebuild (\`${buildCommand}\`) failed (exit ${proc.status ?? 'unknown'}): ${errText}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      hint: `Fix the build error and run \`${buildCommand}\`, or pass --no-build to bypass automatic rebuild.`,
      data: {
        stale_dist_detected: true,
        rebuilt_stale_dist: false,
        stale_files_sample: check.stale_files_sample,
        build_command: buildCommand,
        exit_code: proc.status ?? null,
      },
    })
  }

  return {
    stale_dist_detected: true,
    rebuilt_stale_dist: true,
    stale_files_sample: check.stale_files_sample,
    build_command: buildCommand,
    check,
  }
}

const JOURNEY_ERROR_PRIORITY_RE = /AssertionError|Error:|Expected\b|Received\b|\bFAIL\b|✗/i
const JOURNEY_SOURCE_ECHO_RE = /^throw\s+new\b/i
const JOURNEY_NOISE_LINE_RE =
  /^(?:Node\.js v\d+|at\s+|\}|\{|\]|\[|\^+|generatedMessage:|operator:|code:\s*'ERR_)/i

export function extractJourneyFailureSnippet(opts: {
  stderr?: string
  stdout?: string
  killed?: boolean
  signal?: string | null
  message?: string
}): string {
  const toLines = (raw?: string): string[] =>
    (raw ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)

  const stderrLines = toLines(opts.stderr)
  const stdoutLines = toLines(opts.stdout)

  const pickPriority = (lines: string[]): string[] => {
    const matched = lines.filter((line) => JOURNEY_ERROR_PRIORITY_RE.test(line))
    if (matched.length === 0) return []
    const nonEcho = matched.filter((line) => !JOURNEY_SOURCE_ECHO_RE.test(line))
    const pool = nonEcho.length > 0 ? nonEcho : matched
    const unique: string[] = []
    for (const line of pool) {
      if (!unique.includes(line)) unique.push(line)
    }
    return unique.slice(0, 2)
  }

  const prioritizedStderr = pickPriority(stderrLines)
  if (prioritizedStderr.length > 0) {
    return prioritizedStderr.join(' | ').slice(0, 240)
  }

  const prioritizedStdout = pickPriority(stdoutLines)
  if (prioritizedStdout.length > 0) {
    return prioritizedStdout.join(' | ').slice(0, 240)
  }

  const cleanStderr = stderrLines.filter((line) => !JOURNEY_NOISE_LINE_RE.test(line))
  if (cleanStderr.length > 0) {
    return cleanStderr.slice(-2).join(' | ').slice(0, 240)
  }
  if (stderrLines.length > 0) {
    return stderrLines.slice(-2).join(' | ').slice(0, 240)
  }

  const cleanStdout = stdoutLines.filter((line) => !JOURNEY_NOISE_LINE_RE.test(line))
  if (cleanStdout.length > 0) {
    return cleanStdout.slice(-2).join(' | ').slice(0, 240)
  }
  if (stdoutLines.length > 0) {
    return stdoutLines.slice(-2).join(' | ').slice(0, 240)
  }

  if (opts.killed && opts.signal) {
    return `Process killed (${opts.signal})`.slice(0, 240)
  }
  const firstLine = typeof opts.message === 'string' ? (opts.message.trim().split(/\r?\n/)[0] ?? '') : ''
  return firstLine.slice(0, 240)
}

function allocateFreeLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer()
    srv.unref()
    srv.on('error', rejectPort)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo | null
      const port = addr?.port
      srv.close((closeErr) => {
        if (closeErr) rejectPort(closeErr)
        else if (!port) rejectPort(new Error('Failed to allocate a free loopback port.'))
        else resolvePort(port)
      })
    })
  })
}

function resolveWranglerFromPath(): string | null {
  const pathEnv = process.env.PATH ?? ''
  if (!pathEnv) return null
  const names = process.platform === 'win32' ? ['wrangler.cmd', 'wrangler.exe', 'wrangler'] : ['wrangler']
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    for (const name of names) {
      const candidate = join(trimmed, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

function resolveLocalWranglerBin(projectDir: string, wranglerDir?: string): string | null {
  if (process.env.AISAAS_WRANGLER_BIN && existsSync(process.env.AISAAS_WRANGLER_BIN)) {
    return process.env.AISAAS_WRANGLER_BIN
  }
  const binName = process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
  if (wranglerDir) {
    const subBin = resolve(wranglerDir, 'node_modules', '.bin', binName)
    if (existsSync(subBin)) return subBin
  }
  const localBin = resolve(projectDir, 'node_modules', '.bin', binName)
  if (existsSync(localBin)) return localBin
  return resolveWranglerFromPath()
}

function resolveWranglerMigrationsDir(wranglerCfgAbs: string, projectRoot: string): string | null {
  const wranglerDir = dirname(wranglerCfgAbs)
  try {
    const raw = readFileSync(wranglerCfgAbs, 'utf8')
    const jsonMatch = /"migrations_dir"\s*:\s*"([^"]+)"/.exec(raw)
    const tomlMatch = /^\s*migrations_dir\s*=\s*['"]([^'"]+)['"]/m.exec(raw)
    const configured = (jsonMatch?.[1] ?? tomlMatch?.[1])?.trim()
    if (configured) {
      const resolved = resolve(wranglerDir, configured)
      if (existsSync(resolved)) return resolved
    }
  } catch {
    // fallback to standard candidate directories
  }
  const candidates = [
    resolve(wranglerDir, 'database', 'migrations'),
    resolve(wranglerDir, 'migrations'),
    resolve(projectRoot, 'database', 'migrations'),
    resolve(projectRoot, 'migrations'),
  ]
  for (const dir of candidates) {
    if (existsSync(dir)) return dir
  }
  return null
}

function killProcessTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (!child.pid) return
  try {
    if (process.platform !== 'win32') {
      process.kill(-child.pid, signal)
      return
    }
  } catch {
    // fallback to direct child kill
  }
  try {
    child.kill(signal)
  } catch {
    // already exited
  }
}

export interface EphemeralServerMeta {
  authCookie?: string
  authUserId?: string
}

function seedLocalEphemeralAuthSession(
  root: string,
  wranglerBin: string,
  wranglerCfgAbs: string,
  wranglerDir: string,
  d1Binding: string,
  childEnv: NodeJS.ProcessEnv,
): EphemeralServerMeta {
  try {
    const billingCfg = autoDetectBillingConfig(root)
    const inspectRes = spawnSync(
      wranglerBin,
      [
        'd1',
        'execute',
        d1Binding,
        '--local',
        '--config',
        wranglerCfgAbs,
        '--json',
        '--command',
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('users','accounts','sessions'); PRAGMA table_info(sessions);",
      ],
      { cwd: wranglerDir, env: childEnv, stdio: 'pipe', encoding: 'utf8', timeout: 15_000 },
    )
    const tableNames = new Set<string>()
    const sessionColumns = new Set<string>()
    const stdout = String(inspectRes.stdout ?? '')
    const idx = stdout.indexOf('[')
    if (idx >= 0) {
      const parsed = JSON.parse(stdout.slice(idx)) as Array<{
        results?: Array<{ name?: string }>
      }>
      for (const row of parsed[0]?.results ?? []) {
        if (row.name) tableNames.add(row.name)
      }
      for (const row of parsed[1]?.results ?? []) {
        if (row.name) sessionColumns.add(row.name)
      }
    }
    if (!tableNames.has('sessions') || (!tableNames.has('users') && !tableNames.has('accounts'))) {
      return {}
    }
    const suffix = randomBytes(6).toString('hex')
    const userId = `qa_wt_${suffix}`
    const sessionToken = `qa_wt_tok_${randomBytes(16).toString('hex')}`
    const sql = buildSyntheticSessionSql({ tables: tableNames, sessionColumns }, userId, sessionToken)
    const seedRes = spawnSync(
      wranglerBin,
      ['d1', 'execute', d1Binding, '--local', '--config', wranglerCfgAbs, '--command', sql],
      { cwd: wranglerDir, env: childEnv, stdio: 'pipe', encoding: 'utf8', timeout: 15_000 },
    )
    if (seedRes.status !== 0) {
      return {}
    }
    return {
      authCookie: `${billingCfg.cookie_name}=${sessionToken}`,
      authUserId: userId,
    }
  } catch {
    return {}
  }
}

export async function withEphemeralLocalServer<T>(
  projectDir: string,
  fn: (baseUrl: string, meta?: EphemeralServerMeta) => Promise<T>,
  opts?: { startupTimeoutMs?: number; seedAuthSession?: boolean },
): Promise<T> {
  const root = resolve(projectDir)
  const wranglerCfg = resolveWranglerConfigPath(root)
  if (!wranglerCfg) {
    throw new CliExecutionError({
      code: 'WRANGLER_CONFIG_NOT_FOUND',
      category: 'args',
      reason: `No wrangler config (wrangler.jsonc/json/toml) found in "${root}" for --serve.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const wranglerDir = dirname(wranglerCfg.absolute)
  const wranglerBin = resolveLocalWranglerBin(root, wranglerDir)
  if (!wranglerBin) {
    throw new CliExecutionError({
      code: 'WRANGLER_NOT_FOUND',
      category: 'runtime',
      reason: `Wrangler binary not found in "${resolve(root, 'node_modules', '.bin', 'wrangler')}" or PATH. Install wrangler first or pass --url.`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
    })
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CI: '1',
    WRANGLER_HIDE_BANNER: 'true',
  }
  delete childEnv.CLOUDFLARE_API_TOKEN

  const migrationsDir = resolveWranglerMigrationsDir(wranglerCfg.absolute, root)
  let serverMeta: EphemeralServerMeta = {}
  const d1Target = inspectWranglerD1MigrationTarget(root, 'local')
  if (migrationsDir) {
    if (d1Target.hasD1Binding) {
      const schemaSql = resolve(dirname(migrationsDir), 'schema.sql')
      if (existsSync(schemaSql)) {
        try {
          spawnSync(
            wranglerBin,
            [
              'd1',
              'execute',
              d1Target.binding,
              '--local',
              '--file',
              schemaSql,
              '--config',
              wranglerCfg.absolute,
              '--yes',
            ],
            {
              cwd: wranglerDir,
              env: childEnv,
              stdio: 'pipe',
              timeout: 20000,
            },
          )
        } catch {
          // Best-effort baseline schema bootstrap
        }
      }
      try {
        spawnSync(
          wranglerBin,
          [
            'd1',
            'migrations',
            'apply',
            d1Target.binding,
            '--local',
            '--config',
            wranglerCfg.absolute,
          ],
          {
            cwd: wranglerDir,
            env: childEnv,
            stdio: 'pipe',
            timeout: 25000,
          },
        )
      } catch {
        // Best-effort non-fatal local migration
      }
    }
  }
  if (opts?.seedAuthSession && d1Target.hasD1Binding) {
    serverMeta = seedLocalEphemeralAuthSession(
      root,
      wranglerBin,
      wranglerCfg.absolute,
      wranglerDir,
      d1Target.binding,
      childEnv,
    )
  }

  const port = await allocateFreeLoopbackPort()
  const baseUrl = `http://127.0.0.1:${port}`
  const webCfg = resolve(wranglerDir, 'wrangler.web.toml')
  let tempSecondaryConfig: string | null = null
  let configArgs: string[]
  if (existsSync(webCfg) && webCfg !== wranglerCfg.absolute && wranglerCfg.absolute.endsWith('.toml')) {
    try {
      const rawApiToml = readFileSync(wranglerCfg.absolute, 'utf8')
      let patched = rawApiToml
        .replace(/^(\s*main\s*=\s*)(['"])([^'"]+)\2/m, (_, prefix, _q, relPath) => `${prefix}${JSON.stringify(resolve(wranglerDir, relPath))}`)
        .replace(/^(\s*migrations_dir\s*=\s*)(['"])([^'"]+)\2/m, (_, prefix, _q, relPath) => `${prefix}${JSON.stringify(resolve(wranglerDir, relPath))}`)
        .replace(/^(\s*PUBLIC_ORIGIN\s*=\s*)(['"])[^'"]*\2/m, `$1${JSON.stringify(baseUrl)}`)
      if (/^\[vars\]\s*$/m.test(patched)) {
        const extraVars: string[] = []
        if (!/^\s*PUBLIC_ORIGIN\s*=/m.test(patched)) extraVars.push(`PUBLIC_ORIGIN = ${JSON.stringify(baseUrl)}`)
        if (!/^\s*QUOTA_HASH_SALT\s*=/m.test(patched)) extraVars.push('QUOTA_HASH_SALT = "local-ephemeral-qa-salt-0123456789"')
        if (!/^\s*RATE_LIMIT_SALT\s*=/m.test(patched)) extraVars.push('RATE_LIMIT_SALT = "local-ephemeral-qa-salt-0123456789"')
        if (extraVars.length > 0) {
          patched = patched.replace(/^\[vars\]\s*$/m, `[vars]\n${extraVars.join('\n')}`)
        }
      }
      tempSecondaryConfig = join(tmpdir(), `aisaas-wrangler-api-${process.pid}-${port}.toml`)
      writeFileSync(tempSecondaryConfig, patched, 'utf8')
      configArgs = ['--config', webCfg, '--config', tempSecondaryConfig]
    } catch {
      configArgs = ['--config', webCfg, '--config', wranglerCfg.absolute]
    }
  } else if (existsSync(webCfg) && webCfg !== wranglerCfg.absolute) {
    configArgs = ['--config', webCfg, '--config', wranglerCfg.absolute]
  } else {
    configArgs = ['--config', wranglerCfg.absolute]
  }
  const devArgs = [
    'dev',
    '--local',
    '--port',
    String(port),
    '--ip',
    '127.0.0.1',
    '--host',
    `127.0.0.1:${port}`,
    '--inspector-port',
    '0',
    '--var',
    `PUBLIC_ORIGIN:${baseUrl}`,
    '--var',
    'QUOTA_HASH_SALT:local-ephemeral-qa-salt-0123456789',
    '--var',
    'RATE_LIMIT_SALT:local-ephemeral-qa-salt-0123456789',
    ...configArgs,
  ]

  const child = spawn(wranglerBin, devArgs, {
    cwd: wranglerDir,
    env: childEnv,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let logRing = ''
  const appendLog = (chunk: Buffer | string) => {
    logRing += String(chunk)
    if (logRing.length > 4096) {
      logRing = logRing.slice(-4096)
    }
  }
  child.stdout?.on('data', appendLog)
  child.stderr?.on('data', appendLog)

  let exited = false
  let exitCode: number | null = null
  const exitPromise = new Promise<void>((resolveExit) => {
    child.once('exit', (code) => {
      exited = true
      exitCode = code
      resolveExit()
    })
    child.once('error', (err) => {
      exited = true
      appendLog(err.message)
      resolveExit()
    })
  })

  const onSignal = (sig: NodeJS.Signals) => {
    if (!exited) {
      killProcessTree(child, 'SIGTERM')
      killProcessTree(child, 'SIGKILL')
    }
    process.exitCode = sig === 'SIGINT' ? 130 : 143
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  try {
    const startupTimeoutMs = opts?.startupTimeoutMs ?? 25000
    const deadline = Date.now() + startupTimeoutMs
    let ready = false

    while (Date.now() < deadline) {
      if (exited) {
        throw new CliExecutionError({
          code: 'LOCAL_SERVER_EXITED',
          category: 'runtime',
          reason: `Local wrangler dev exited prematurely (code=${exitCode ?? 'unknown'}) before becoming ready.${logRing.trim() ? `\n${logRing.trim()}` : ''}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      }

      try {
        const isLocalReadyResponse = (res: Response): boolean => {
          if (res.status >= 500) return false
          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get('location') ?? ''
            if (loc && !loc.startsWith('/') && !loc.startsWith(baseUrl)) {
              return false
            }
          }
          return true
        }
        for (const probePath of ['/api/health', '/healthz', '/health']) {
          const healthRes = await fetch(`${baseUrl}${probePath}`, {
            headers: { 'X-AISaaS-QA': '1' },
            redirect: 'manual',
            signal: AbortSignal.timeout(1500),
          })
          if (healthRes.status >= 200 && healthRes.status < 400 && isLocalReadyResponse(healthRes)) {
            ready = true
            break
          }
        }
        if (ready) break
        const rootRes = await fetch(`${baseUrl}/`, {
          headers: { 'X-AISaaS-QA': '1' },
          redirect: 'manual',
          signal: AbortSignal.timeout(1500),
        })
        if (isLocalReadyResponse(rootRes)) {
          ready = true
          break
        }
      } catch {
        // Server still booting
      }

      await new Promise((r) => setTimeout(r, 300))
    }

    if (!ready) {
      throw new CliExecutionError({
        code: 'LOCAL_SERVER_TIMEOUT',
        category: 'runtime',
        reason: `Local wrangler dev server did not become responsive on ${baseUrl} within ${startupTimeoutMs}ms.${logRing.trim() ? `\n${logRing.trim()}` : ''}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
      })
    }

    return await fn(baseUrl, serverMeta)
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    if (!exited) {
      killProcessTree(child, 'SIGTERM')
      const graceTimer = setTimeout(() => {
        if (!exited) killProcessTree(child, 'SIGKILL')
      }, 1500)
      graceTimer.unref()
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2000))])
      clearTimeout(graceTimer)
    }
    if (tempSecondaryConfig) {
      try {
        unlinkSync(tempSecondaryConfig)
      } catch {
        // best-effort cleanup
      }
    }
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const worker = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      results[idx] = await fn(items[idx]!, idx)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()))
  return results
}

function sanitizeErrorSnippet(raw: string): string {
  return raw
    .replace(/(https?:\/\/)[^@\s/]+@/gi, '$1***@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240)
}

export function formatSmokeNetworkCause(err: unknown): string {
  const describeSingle = (value: unknown, depth = 0): string => {
    if (!value || depth > 3) return ''
    if (typeof value === 'string') return value.trim()
    if (typeof value !== 'object') return String(value)

    const rec = value as {
      name?: unknown
      code?: unknown
      message?: unknown
      cause?: unknown
      errors?: unknown
    }

    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : ''
    const code = typeof rec.code === 'string' && rec.code.trim() ? rec.code.trim() : ''
    const msg = typeof rec.message === 'string' && rec.message.trim() ? rec.message.trim() : ''

    let nested = ''
    if (rec.cause !== undefined && rec.cause !== value) {
      nested = describeSingle(rec.cause, depth + 1)
    } else if (Array.isArray(rec.errors) && rec.errors.length > 0) {
      nested = describeSingle(rec.errors[0], depth + 1)
    }

    const baseParts: string[] = []
    if (code && !msg.includes(code)) {
      baseParts.push(code)
    }
    if (msg) {
      if (name && (name === 'AbortError' || name === 'TimeoutError') && !msg.includes(name)) {
        baseParts.push(`${name}: ${msg}`)
      } else {
        baseParts.push(msg)
      }
    } else if (name && !baseParts.includes(name)) {
      baseParts.push(name)
    }
    const base = baseParts.join(': ')

    if (nested && (!base || !nested.includes(base))) {
      if (!base) return nested
      return `${base}: ${nested}`
    }
    return base || nested
  }

  const formatted = sanitizeErrorSnippet(describeSingle(err))
  return formatted || 'network request failed'
}

const SMOKE_FETCH_RETRY_DELAYS_MS = [150, 350] as const
const TRANSIENT_SMOKE_NETWORK_RE =
  /UND_ERR_SOCKET|ECONNRESET|ETIMEDOUT|EPIPE|other side closed|socket hang up|EAI_AGAIN/i
const NON_TRANSIENT_SMOKE_NETWORK_RE =
  /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ERR_INVALID|CERT_|UNABLE_TO_VERIFY|AbortError|TimeoutError/i

export function isTransientSmokeFetchError(err: unknown): boolean {
  if (!err) return false
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return false
  }
  const causeText = formatSmokeNetworkCause(err)
  if (NON_TRANSIENT_SMOKE_NETWORK_RE.test(causeText)) {
    return false
  }
  if (TRANSIENT_SMOKE_NETWORK_RE.test(causeText)) {
    return true
  }
  return /\bfetch failed\b/i.test(causeText)
}

async function fetchWithTransientSmokeRetry(
  url: string,
  buildInit: () => RequestInit,
): Promise<Response> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= SMOKE_FETCH_RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await fetch(url, buildInit())
    } catch (err) {
      lastErr = err
      const delayMs = SMOKE_FETCH_RETRY_DELAYS_MS[attempt]
      if (delayMs === undefined || !isTransientSmokeFetchError(err)) {
        throw err
      }
      await new Promise((r) => setTimeout(r, delayMs))
    }
  }
  throw lastErr
}

interface FaviconProbeOutcome {
  status: number | null
  cause?: string
}

async function probeOriginFaviconIco(
  origin: string,
  cache: Map<string, Promise<FaviconProbeOutcome>>,
): Promise<FaviconProbeOutcome> {
  const existing = cache.get(origin)
  if (existing) return existing
  const promise = (async (): Promise<FaviconProbeOutcome> => {
    const faviconUrl = new URL('/favicon.ico', origin).toString()
    try {
      let res = await fetchWithTransientSmokeRetry(faviconUrl, () => ({
        method: 'HEAD',
        headers: {
          'X-AISaaS-QA': '1',
          'User-Agent': 'AISaaS-QA-Smoke/1.0',
        },
        signal: AbortSignal.timeout(5000),
      }))
      if (res.status === 405 || res.status === 501) {
        res = await fetchWithTransientSmokeRetry(faviconUrl, () => ({
          method: 'GET',
          headers: {
            'X-AISaaS-QA': '1',
            'User-Agent': 'AISaaS-QA-Smoke/1.0',
          },
          signal: AbortSignal.timeout(5000),
        }))
      }
      return { status: res.status }
    } catch (err) {
      return { status: null, cause: formatSmokeNetworkCause(err) }
    }
  })()
  cache.set(origin, promise)
  return promise
}

async function evaluateLiveFaviconCheck(
  html: string,
  effectiveUrl: string,
  cache: Map<string, Promise<FaviconProbeOutcome>>,
): Promise<SeoCheckResult> {
  if (HTML_FAVICON_LINK_RE.test(html)) {
    return {
      id: 'smoke.favicon',
      passed: true,
      severity: 'error',
      message: 'Favicon declared via <link rel="icon"> in HTML.',
      details: { via: 'html_link' },
    }
  }
  const origin = new URL(effectiveUrl).origin
  const faviconUrl = new URL('/favicon.ico', origin).toString()
  const { status, cause } = await probeOriginFaviconIco(origin, cache)
  const passed = status !== null && status < 400
  return {
    id: 'smoke.favicon',
    passed,
    severity: 'error',
    message: passed
      ? `Favicon available at ${faviconUrl} (HTTP ${status}).`
      : `Missing favicon: no <link rel="icon"> in HTML and ${faviconUrl} returned ${
          status === null ? `network error${cause ? ` (${cause})` : ''}` : `HTTP ${status}`
        }.`,
    details: {
      via: 'favicon_ico',
      url: faviconUrl,
      status_code: status,
      ...(status === null && cause
        ? {
            stage: 'favicon_fetch',
            error_category: 'network',
            retryable: true,
            cause,
          }
        : {}),
    },
  }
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

async function resetContextStateBetweenRoutes(params: {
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

export async function captureZeroJsPageAudit(params: {
  browser: PlaywrightBrowserLike
  pageUrlStr: string
  targetOrigin: string
  path: string
  viewport: { width: number; height: number }
  authCookie?: string
  reusedContext?: PlaywrightContextLike
  reusedPage?: PlaywrightPageLike
}): Promise<VisualLayoutCheckFinding | null> {
  const { browser, pageUrlStr, targetOrigin, path, viewport, authCookie, reusedContext, reusedPage } = params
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
    await zeroJsPage.goto(pageUrlStr, {
      waitUntil: 'domcontentloaded',
      timeout: WALKTHROUGH_GOTO_TIMEOUT_MS,
    })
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
    return evaluateZeroJsSnapshot({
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
    })
  } catch {
    return null
  } finally {
    if (ownsContext) {
      await zeroJsContext?.close?.().catch(() => {})
    }
  }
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
  authCookie?: string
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
    authCookie,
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

    await mobilePage.goto(pageUrlStr, {
      waitUntil: 'domcontentloaded',
      timeout: WALKTHROUGH_GOTO_TIMEOUT_MS,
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

    const mobileEvalRaw = await mobilePage.evaluate(() => {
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
          hasAgentChat,
          agentToolChildren,
          agentOutputsToggle,
          agentComposerTextareas,
        },
      }
    })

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

async function probeEmptyHeroSubmitOnPage(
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
  const beforeClicks = parseBeforeClickSelectors(options.beforeClick)
  const beforeWaitMs = parseBeforeWaitMs(options.beforeWaitMs)
  const beforeClickTimeoutMs =
    typeof options.beforeClickTimeoutMs === 'number' &&
    Number.isFinite(options.beforeClickTimeoutMs) &&
    options.beforeClickTimeoutMs > 0
      ? Math.round(options.beforeClickTimeoutMs)
      : DEFAULT_BEFORE_CLICK_TIMEOUT_MS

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

      const gotoRes = (await page.goto(pageUrlStr, {
        waitUntil: 'domcontentloaded',
        timeout: WALKTHROUGH_GOTO_TIMEOUT_MS,
      })) as
        | { status?: () => number }
        | null
        | undefined
      const pageStatus = typeof gotoRes?.status === 'function' ? gotoRes.status() : null

      if (typeof page.waitForLoadState === 'function') {
        await page
          .waitForLoadState('networkidle', { timeout: WALKTHROUGH_NETWORKIDLE_TIMEOUT_MS })
          .catch(() => {})
      }

      const pageBeforeClickActions =
        beforeClicks.length > 0
          ? await executeBeforeClickActions(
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

      const desktopEvalRaw = await page.evaluate(() => {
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
          const resolveEffectiveBg = (el: Element): string | null => {
            let cur: Element | null = el
            while (cur) {
              const st = window.getComputedStyle(cur)
              if (st) {
                const bgImg = st.backgroundImage
                const bg = st.backgroundColor
                const alpha = parseBgAlpha(bg)
                if (alpha >= 0.95) return bg
                if (bgImg && bgImg !== 'none') return null
                if (alpha > 0) return bg
              }
              cur = cur.parentElement
            }
            return 'rgb(255, 255, 255)'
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
            const effectiveBg = resolveEffectiveBg(el)
            if (!effectiveBg) continue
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
            hasAgentChat,
            agentToolChildren,
            agentOutputsToggle,
            agentComposerTextareas,
          },
        }
      })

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

      const slug = relPath.replace(/^\/+/, '').replace(/[^a-zA-Z0-9_-]+/g, '-') || 'root'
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
            beforeClicks,
            beforeWaitMs,
            beforeClickTimeoutMs,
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
        zeroJsCheckFinding = await captureZeroJsPageAudit({
          browser,
          pageUrlStr,
          targetOrigin,
          path: relPath,
          viewport,
          ...(authCookie ? { authCookie } : {}),
          ...(sharedZeroJs
            ? { reusedContext: sharedZeroJs.context, reusedPage: sharedZeroJs.page }
            : {}),
        })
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

      const cspViolations = Array.from(
        new Set([...collectors.cspViolations, ...domCspViolations, ...mobileDomCspViolations]),
      )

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

      const pageFindings: WalkthroughStructuredFinding[] = []
      let emptyHeroProbe: EmptyHeroSubmitProbeResult | undefined
      if (role === 'public' && options.emptyHeroProbe !== false) {
        const probeResult = await probeEmptyHeroSubmitOnPage(page, () => collectors.apiRequestCount)
        if (probeResult.detected_hero_form) {
          emptyHeroProbe = probeResult
          const emptyHeroFinding = evaluateEmptyHeroSubmitProbe(probeResult, relPath)
          if (emptyHeroFinding) {
            pageFindings.push(emptyHeroFinding)
            pageFailures.push(emptyHeroFinding.message)
          }
        }
      }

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
        verdict: pageFailures.length > 0 ? 'failed' : 'passed',
        failures: pageFailures,
        ...(pageFindings.length > 0 ? { findings: pageFindings } : {}),
        ...(emptyHeroProbe ? { empty_hero_probe: emptyHeroProbe } : {}),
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
      const allVisualChecks = pages.flatMap((p) => p.visual_layout_checks ?? [])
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
    const allVisualChecks = pages.flatMap((p) => p.visual_layout_checks ?? [])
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

function stripJsonCommentsAndTrailingCommas(raw: string): string {
  const withoutComments = raw.replace(
    /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match) => (match.startsWith('"') ? match : ''),
  )
  return withoutComments.replace(/,\s*([}\]])/g, '$1')
}

function normalizeHostToHttpsUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed.replace(/\/+$/, '')
  }
  const hostOnly = trimmed
    .replace(/\/\*.*$/, '')
    .replace(/\/+.*$/, '')
    .replace(/^\*\./, '')
    .trim()
  if (!hostOnly || !hostOnly.includes('.')) return null
  return `https://${hostOnly}`
}

function extractReleaseUrl(item: Record<string, unknown>): string | null {
  for (const key of ['deployed_url', 'url', 'worker_url', 'preview_url'] as const) {
    const val = item[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
  }
  return null
}

function extractReleaseTimestamp(item: Record<string, unknown>): string {
  for (const key of ['deployed_at', 'created_at', 'timestamp'] as const) {
    const val = item[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
  }
  return ''
}

function inferProjectIdFromDir(projectDir: string): string | undefined {
  const profilePath = resolve(projectDir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const parsed = parseYaml(readFileSync(profilePath, 'utf8'))
      if (typeof parsed.project_id === 'string' && parsed.project_id.trim()) {
        return parsed.project_id.trim()
      }
    } catch {
      // ignore malformed profile
    }
  }
  const cfgPath = resolve(projectDir, 'aisaas.config.ts')
  if (existsSync(cfgPath)) {
    try {
      const raw = readFileSync(cfgPath, 'utf8')
      const m = raw.match(/projectId\s*:\s*['"]([^'"]+)['"]/)
      if (m?.[1]?.trim()) return m[1].trim()
    } catch {
      // ignore
    }
  }
  return undefined
}

function resolveQaProjectDir(ctx: CommandContext, explicitPositionalDir?: string): string {
  const explicitDirFlag = getStringFlag(ctx.flags, 'dir')
  if (explicitDirFlag) {
    return resolve(ctx.cwd, explicitDirFlag)
  }
  if (explicitPositionalDir) {
    return resolve(ctx.cwd, explicitPositionalDir)
  }
  const appId = ctx.project ?? getStringFlag(ctx.flags, 'project')
  if (appId) {
    const linked = getLinkedApp(appId)
    if (linked?.local_dir && existsSync(linked.local_dir)) {
      return resolve(linked.local_dir)
    }
  }
  if (ctx.projectDir) {
    return resolve(ctx.projectDir)
  }
  return resolve(ctx.cwd)
}

function resolveWranglerSandboxUrl(projectDir: string, appId?: string): string | null {
  const wranglerCfg = resolveWranglerConfigPath(projectDir)
  if (!wranglerCfg || !existsSync(wranglerCfg.absolute)) return null
  const raw = readFileSync(wranglerCfg.absolute, 'utf8')

  const extractRouteUrl = (routeEntry: unknown): string | null => {
    if (typeof routeEntry === 'string') {
      return normalizeHostToHttpsUrl(routeEntry)
    }
    if (routeEntry && typeof routeEntry === 'object') {
      const pattern = (routeEntry as { pattern?: unknown }).pattern
      if (typeof pattern === 'string') {
        return normalizeHostToHttpsUrl(pattern)
      }
    }
    return null
  }

  let sandboxWorkerName: string | null = null
  if (wranglerCfg.absolute.endsWith('.json') || wranglerCfg.absolute.endsWith('.jsonc')) {
    try {
      const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw)) as {
        name?: unknown
        env?: {
          sandbox?: {
            name?: unknown
            route?: unknown
            routes?: unknown[]
            vars?: Record<string, unknown>
          }
        }
      }
      const sb = parsed?.env?.sandbox
      if (sb) {
        if (Array.isArray(sb.routes)) {
          for (const r of sb.routes) {
            const url = extractRouteUrl(r)
            if (url) return url
          }
        }
        if (sb.route) {
          const url = extractRouteUrl(sb.route)
          if (url) return url
        }
        if (sb.vars && typeof sb.vars === 'object') {
          for (const key of ['SITE_URL', 'PUBLIC_SITE_URL', 'APP_URL', 'BASE_URL'] as const) {
            const val = sb.vars[key]
            if (typeof val === 'string' && /^https?:\/\//i.test(val.trim())) {
              return val.trim().replace(/\/+$/, '')
            }
          }
        }
        if (typeof sb.name === 'string' && sb.name.trim()) {
          sandboxWorkerName = sb.name.trim()
        }
      }
      if (!sandboxWorkerName && typeof parsed?.name === 'string' && parsed.name.trim()) {
        sandboxWorkerName = parsed.name.trim().endsWith('-sandbox')
          ? parsed.name.trim()
          : `${parsed.name.trim()}-sandbox`
      }
    } catch {
      // fall through to regex inspection
    }
  } else {
    // wrangler.toml [env.sandbox]
    const sbSectionMatch = /\[env\.sandbox\]([\s\S]*?)(?:\n\[|$)/.exec(raw)
    if (sbSectionMatch?.[1]) {
      const sec = sbSectionMatch[1]
      const routeMatch = /\broute\s*=\s*["']([^"']+)["']/.exec(sec)
      if (routeMatch?.[1]) {
        const url = normalizeHostToHttpsUrl(routeMatch[1])
        if (url) return url
      }
      const nameMatch = /\bname\s*=\s*["']([^"']+)["']/.exec(sec)
      if (nameMatch?.[1]?.trim()) {
        sandboxWorkerName = nameMatch[1].trim()
      }
    }
  }

  // Direct *.workers.dev URL mentioned in wrangler config
  const directWorkersMatch = /https?:\/\/[a-z0-9-]+-sandbox\.[a-z0-9-]+\.workers\.dev/i.exec(raw)
  if (directWorkersMatch?.[0]) {
    return directWorkersMatch[0].replace(/\/+$/, '')
  }

  if (sandboxWorkerName) {
    // Infer workers.dev account subdomain from env, wrangler config, aisaas.config.ts, or apps.json
    const subdomainSources: string[] = [
      process.env.CLOUDFLARE_WORKERS_SUBDOMAIN ?? '',
      raw,
    ]
    const cfgPath = resolve(projectDir, 'aisaas.config.ts')
    if (existsSync(cfgPath)) {
      try {
        subdomainSources.push(readFileSync(cfgPath, 'utf8'))
      } catch {
        // ignore
      }
    }
    const linkedDomain = appId ? getLinkedApp(appId)?.domain : undefined
    if (linkedDomain) subdomainSources.push(linkedDomain)

    const envSub = process.env.CLOUDFLARE_WORKERS_SUBDOMAIN?.trim()
    if (envSub) {
      return `https://${sandboxWorkerName}.${envSub.replace(/\.workers\.dev$/i, '')}.workers.dev`
    }
    for (const src of subdomainSources) {
      const m = /\.([a-z0-9-]+)\.workers\.dev/i.exec(src)
      if (m?.[1]) {
        return `https://${sandboxWorkerName}.${m[1]}.workers.dev`
      }
    }
  }

  return null
}

export function resolveSmokeTargetUrl(
  projectDir: string,
  env: TargetEnv,
  appId?: string,
): { url: string; source: 'releases' | 'config' | 'wrangler' | 'app_links' } | null {
  const releaseCandidates = [
    resolve(projectDir, '.aisaas', 'state', 'releases.json'),
    resolve(projectDir, '.aisaas', 'releases.json'),
  ]
  const releases: ReleaseRecord[] = []
  const seenIds = new Set<string>()
  for (const file of releaseCandidates) {
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      const list: unknown[] = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { releases?: unknown }).releases)
          ? (parsed as { releases: unknown[] }).releases
          : parsed &&
              typeof parsed === 'object' &&
              (parsed as Record<string, unknown>)[env] &&
              typeof (parsed as Record<string, unknown>)[env] === 'object'
            ? [{ env, ...((parsed as Record<string, unknown>)[env] as Record<string, unknown>) }]
            : []
      for (const item of list) {
        const res = ReleaseRecordSchema.safeParse(item)
        if (res.success && res.data.deployed_url && res.data.deployed_url.trim().length > 0) {
          if (!seenIds.has(res.data.release_id)) {
            seenIds.add(res.data.release_id)
            releases.push(res.data)
          }
        } else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>
          if (rec.env !== env) continue
          const extractedUrl = extractReleaseUrl(rec)
          if (!extractedUrl) continue
          const recId =
            typeof rec.release_id === 'string' && rec.release_id.trim()
              ? rec.release_id.trim()
              : `raw:${extractedUrl}:${releases.length}`
          if (!seenIds.has(recId)) {
            seenIds.add(recId)
            releases.push({
              release_id: recId,
              project_id: typeof rec.project_id === 'string' ? rec.project_id : 'unknown',
              env,
              commit_sha: typeof rec.commit_sha === 'string' ? rec.commit_sha : '0000000',
              artifact_digest: typeof rec.artifact_digest === 'string' ? rec.artifact_digest : 'unknown',
              deployed_at: extractReleaseTimestamp(rec),
              deployed_url: extractedUrl,
            })
          }
        }
      }
    } catch {
      // ignore malformed releases file
    }
  }

  const envReleasesWithUrl = releases
    .filter((r) => r.env === env && typeof r.deployed_url === 'string' && r.deployed_url.trim().length > 0)
    .sort((a, b) => {
      const ta = Date.parse(a.deployed_at)
      const tb = Date.parse(b.deployed_at)
      if (Number.isNaN(ta) || Number.isNaN(tb)) return 0
      return ta - tb
    })
  const latestRelease = envReleasesWithUrl[envReleasesWithUrl.length - 1]
  if (latestRelease?.deployed_url) {
    return { url: latestRelease.deployed_url.trim(), source: 'releases' }
  }

  const cfgPath = resolve(projectDir, 'aisaas.config.ts')
  if (existsSync(cfgPath)) {
    const content = readFileSync(cfgPath, 'utf8')
    const domain = content.match(new RegExp(`\\b${env}\\s*:\\s*['"](https?://[^'"]+)['"]`))?.[1]
    if (domain) {
      return { url: domain.trim(), source: 'config' }
    }
    const bareEnvDomain = content.match(
      new RegExp(`\\b${env}\\s*:\\s*['"]([a-zA-Z0-9.-]+\\.[a-zA-Z]{2,})['"]`),
    )?.[1]
    if (bareEnvDomain) {
      const normalized = normalizeHostToHttpsUrl(bareEnvDomain)
      if (normalized) {
        return { url: normalized, source: 'config' }
      }
    }
    if (env === 'production') {
      const bareDomain = content.match(/\bdomain\s*:\s*['"]([^'"]+)['"]/)?.[1]
      const normalized = bareDomain ? normalizeHostToHttpsUrl(bareDomain) : null
      if (normalized) {
        return { url: normalized, source: 'config' }
      }
    }
  }

  if (env === 'sandbox') {
    const wranglerUrl = resolveWranglerSandboxUrl(projectDir, appId)
    if (wranglerUrl) {
      return { url: wranglerUrl, source: 'wrangler' }
    }
  }

  if (env === 'production' && appId) {
    const linkedDomain = getLinkedApp(appId)?.domain
    if (linkedDomain && linkedDomain.trim().length > 0) {
      const normalized = normalizeHostToHttpsUrl(linkedDomain)
      if (normalized) {
        return { url: normalized, source: 'app_links' }
      }
    }
  }

  return null
}

export function evaluateOgImageCheck(targetDir: string): SeoCheckResult {
  const root = resolve(targetDir)
  const candidateFiles: string[] = []
  const pushIfExists = (absPath: string) => {
    if (existsSync(absPath) && !candidateFiles.includes(absPath)) {
      candidateFiles.push(absPath)
    }
  }

  // Primary HTML shell, layout & entry candidates (React+Vite index.html first)
  pushIfExists(resolve(root, 'index.html'))
  pushIfExists(resolve(root, 'web', 'src', 'layouts', 'BaseLayout.astro'))
  for (const layoutDir of [
    resolve(root, 'web', 'src', 'layouts'),
    resolve(root, 'src', 'layouts'),
    resolve(root, 'site', 'layouts'),
  ]) {
    if (!existsSync(layoutDir)) continue
    try {
      for (const entry of readdirSync(layoutDir).sort()) {
        if (entry.endsWith('.astro') || entry.endsWith('.tsx')) {
          pushIfExists(join(layoutDir, entry))
        }
      }
    } catch {
      // ignore
    }
  }

  for (const rel of [
    'index.html',
    'web/src/pages/HomePage.tsx',
    'web/src/pages/index.tsx',
    'web/src/pages/index.astro',
    'src/pages/index.astro',
    'site/pages/index.astro',
    'web/src/pages/index.html',
    'public/index.html',
    'worker/public/pages/home.html',
    'worker/public/index.html',
    'dist/index.html',
    'web/dist/index.html',
  ]) {
    pushIfExists(resolve(root, rel))
  }

  const OG_META_TAG_RE = /<meta\b[^>]*\b(?:property|name)\s*=\s*["']og:image["'][^>]*>/i
  const OG_CONTENT_STR_RE = /\bcontent\s*=\s*["']([^"']*)["']/i
  const OG_CONTENT_EXPR_RE = /\bcontent\s*=\s*\{([^}]+)\}/i
  const KIT_OG_HELPER_RE =
    /\b(?:buildPageHeadMeta|renderPageHeadHtml|buildSeoHead|buildPageSeoHead)\s*\([\s\S]{0,800}?\b(?:ogImage|ogImageUrl|image)\s*:/i

  for (const absFile of candidateFiles) {
    let content = ''
    try {
      content = readFileSync(absFile, 'utf8')
    } catch {
      continue
    }
    const relSource = relative(root, absFile).replace(/\\/g, '/')
    const tagMatch = OG_META_TAG_RE.exec(content)
    if (tagMatch) {
      const tag = tagMatch[0]
      const literalVal = OG_CONTENT_STR_RE.exec(tag)?.[1]?.trim()
      const exprVal = OG_CONTENT_EXPR_RE.exec(tag)?.[1]?.trim()
      const extractedValue = literalVal ?? (exprVal ? `{${exprVal}}` : null)

      let isPlaceholder = Boolean(extractedValue && /preview-placeholder/i.test(extractedValue))
      if (!isPlaceholder && exprVal) {
        // Check if the expression references a variable/default pointing to preview-placeholder in the same file
        const varNames = exprVal.match(/[a-zA-Z_$][a-zA-Z0-9_$]*/g) ?? []
        for (const vn of varNames) {
          const defRe = new RegExp(`\\b${vn}\\b[^\\n;]{0,120}preview-placeholder`, 'i')
          if (defRe.test(content)) {
            isPlaceholder = true
            break
          }
        }
      }

      const ogWidthMatch = /<meta\b[^>]*\b(?:property|name)\s*=\s*["']og:image:width["'][^>]*\bcontent\s*=\s*["'](\d+)["'][^>]*>/i.exec(content)
      const ogHeightMatch = /<meta\b[^>]*\b(?:property|name)\s*=\s*["']og:image:height["'][^>]*\bcontent\s*=\s*["'](\d+)["'][^>]*>/i.exec(content)
      const ogWidth = ogWidthMatch ? Number.parseInt(ogWidthMatch[1], 10) : null
      const ogHeight = ogHeightMatch ? Number.parseInt(ogHeightMatch[1], 10) : null
      const hasDimensionsMeta = ogWidth !== null && ogHeight !== null
      const matchesRecommended = hasDimensionsMeta ? ogWidth === 1200 && ogHeight === 630 : null

      if (isPlaceholder) {
        return {
          id: 'seo.og_image',
          passed: true,
          severity: 'warning',
          message: `og:image meta tag found in ${relSource}, but still points to preview-placeholder — replace with a branded 1200x630 social preview image before launch.`,
          details: {
            present: true,
            placeholder: true,
            source: relSource,
            value: extractedValue,
            width: ogWidth,
            height: ogHeight,
            has_dimensions_meta: hasDimensionsMeta,
            recommended_dimensions: '1200x630',
            matches_recommended_1200x630: matchesRecommended,
          },
        }
      }

      if (hasDimensionsMeta && !matchesRecommended) {
        return {
          id: 'seo.og_image',
          passed: true,
          severity: 'warning',
          message: `og:image meta tag found in ${relSource}, but declared dimensions ${ogWidth}x${ogHeight} differ from recommended 1200x630.`,
          details: {
            present: true,
            placeholder: false,
            source: relSource,
            value: extractedValue,
            width: ogWidth,
            height: ogHeight,
            has_dimensions_meta: true,
            recommended_dimensions: '1200x630',
            matches_recommended_1200x630: false,
          },
        }
      }

      return {
        id: 'seo.og_image',
        passed: true,
        severity: 'error',
        message: hasDimensionsMeta
          ? `og:image meta tag (1200x630) found in ${relSource}.`
          : `og:image meta tag found in ${relSource}.`,
        details: {
          present: true,
          placeholder: false,
          source: relSource,
          value: extractedValue,
          width: ogWidth,
          height: ogHeight,
          has_dimensions_meta: hasDimensionsMeta,
          recommended_dimensions: '1200x630',
          matches_recommended_1200x630: matchesRecommended,
        },
      }
    }

    const helperMatch = KIT_OG_HELPER_RE.exec(content)
    if (helperMatch) {
      const isPlaceholder = /preview-placeholder/i.test(helperMatch[0])
      return {
        id: 'seo.og_image',
        passed: true,
        severity: isPlaceholder ? 'warning' : 'error',
        message: isPlaceholder
          ? `og:image configured via @aisaaskit/kit/seo in ${relSource}, but still points to preview-placeholder — replace with a branded 1200x630 social preview image before launch.`
          : `og:image configured via @aisaaskit/kit/seo in ${relSource}.`,
        details: {
          present: true,
          placeholder: isPlaceholder,
          source: relSource,
          via: 'kit_seo_helper',
        },
      }
    }
  }

  return {
    id: 'seo.og_image',
    passed: true,
    severity: 'warning',
    message:
      'Warning: missing <meta property="og:image"> in index.html, layout/entry templates, or built HTML — add a 1200x630 og:image meta tag for rich social sharing previews.',
    details: {
      present: false,
      placeholder: false,
      warning: true,
    },
  }
}

export function inferSmokeTargetEnvFromUrl(
  urlStr: string,
  projectDir?: string,
): TargetEnv | undefined {
  let parsed: URL
  try {
    parsed = new URL(urlStr)
  } catch {
    return undefined
  }
  const host = parsed.hostname.toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost')) {
    return 'local'
  }
  if (projectDir) {
    for (const candidateEnv of ['sandbox', 'production'] as const) {
      const configured = resolveSmokeTargetUrl(projectDir, candidateEnv)
      if (!configured?.url) continue
      try {
        if (new URL(configured.url).hostname.toLowerCase() === host) {
          return candidateEnv
        }
      } catch {
        // ignore unparseable configured URL
      }
    }
  }
  if (host.startsWith('sandbox.') || host.includes('-sandbox.')) {
    return 'sandbox'
  }
  return undefined
}

function robotsPolicy(url: string, env?: string, explicitAllowNoindex?: boolean) {
  let local = false
  try {
    local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)
  } catch {
    local = false
  }
  const allowNoindex =
    explicitAllowNoindex !== undefined
      ? explicitAllowNoindex
      : env === 'sandbox' || (env !== 'production' && (env === 'local' || local))
  return {
    requireNoindex: env === 'sandbox' && explicitAllowNoindex !== false,
    allowNoindex,
  }
}

export function evaluateSandboxRobotsTxt(
  robotsUrl: string,
  statusCode: number | null,
  body: string | null,
): {
  id: 'smoke.sandbox_robots_txt'
  passed: boolean
  severity: 'error' | 'warning'
  message: string
  details: Record<string, unknown>
} {
  if (statusCode === null || statusCode < 200 || statusCode >= 300 || body === null) {
    return {
      id: 'smoke.sandbox_robots_txt',
      passed: true,
      severity: 'warning',
      message:
        statusCode === null
          ? `Sandbox /robots.txt could not be fetched (${robotsUrl}); no explicit "Allow: /" detected.`
          : `Sandbox /robots.txt returned HTTP ${statusCode}; no explicit "Allow: /" detected.`,
      details: { url: robotsUrl, status_code: statusCode },
    }
  }

  const lines = body
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter(Boolean)

  const hasDisallowRoot = lines.some((line) => /^disallow\s*:\s*\/\s*$/i.test(line))
  const hasAllowRoot = lines.some((line) => /^allow\s*:\s*\/\s*$/i.test(line))

  if (hasAllowRoot && !hasDisallowRoot) {
    return {
      id: 'smoke.sandbox_robots_txt',
      passed: false,
      severity: 'error',
      message:
        'Sandbox /robots.txt explicitly allows indexing ("Allow: /") without "Disallow: /". Serve "Disallow: /" on sandbox.',
      details: {
        url: robotsUrl,
        status_code: statusCode,
        has_allow_root: true,
        has_disallow_root: false,
      },
    }
  }

  return {
    id: 'smoke.sandbox_robots_txt',
    passed: true,
    severity: 'error',
    message: hasDisallowRoot
      ? 'Sandbox /robots.txt blocks indexing with "Disallow: /".'
      : 'Sandbox /robots.txt does not explicitly "Allow: /" (no indexing leak detected).',
    details: {
      url: robotsUrl,
      status_code: statusCode,
      has_allow_root: hasAllowRoot,
      has_disallow_root: hasDisallowRoot,
    },
  }
}

const QA_SMOKE_SPEC: CommandSpec = {
  id: 'qa.smoke',
  path: ['qa', 'smoke'],
  summary: 'Run QA-tagged HTTP smoke check (HTTP 200, canonical, title<=60, noindex, SSR words>=60, FAQ JSON-LD parity, favicon)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      url: { type: 'string', description: 'Target URL to smoke check (auto-tagged with utm_source=qa; auto-resolved from releases/config/app links)' },
      file: { type: 'string', description: 'Optional local HTML file for offline smoke check' },
      dir: { type: 'string', description: 'Project directory for auto-resolving target URL (defaults to cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      'allow-noindex': { type: 'boolean', description: 'Allow noindex (defaults to true for --env sandbox unless explicitly set false)' },
      paths: { type: 'string', description: 'Comma-separated relative paths to smoke-check against base URL (e.g. "/,/pricing,/checklist")' },
      'all-pages': { type: 'boolean', description: 'Automatically discover and smoke-check all public page:* routes from AppGraph' },
      sitemap: { type: 'boolean', description: 'Discover and smoke-check all HTML pages from <origin>/sitemap.xml' },
      'sitemap-url': { type: 'string', description: 'Explicit sitemap.xml URL or local file path to smoke-check' },
      'max-pages': { type: 'number', description: 'Maximum pages to smoke-check when using --sitemap / --sitemap-url (default: 100, max: 500)' },
      serve: { type: 'boolean', description: 'Automatically boot an isolated local wrangler dev server (with local D1 migrations & cleanup) for the check' },
      'no-build': { type: 'boolean', description: 'Skip automatic rebuild when dist/ is missing or stale before --serve' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      status_code: { type: 'number' },
      passed: { type: 'boolean' },
      checks: { type: 'array' },
      metrics: { type: 'object' },
      total_pages: { type: 'number' },
      failed_pages: { type: 'number' },
      network_failures: { type: 'number' },
      sitemap_url: { type: 'string' },
      sitemap_discovered_count: { type: 'number' },
      pages: { type: 'array' },
      skipped_non_html_paths: { type: 'array', items: { type: 'string' } },
      skipped_dynamic_paths: { type: 'array', items: { type: 'string' } },
      stale_dist_detected: { type: 'boolean' },
      rebuilt_stale_dist: { type: 'boolean' },
      stale_files_sample: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['qa.run'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying a live or rendered public page meets HTTP, SEO, SSR word count, favicon, and FAQ JSON-LD parity'],
  avoidWhen: [],
  examples: [
    'aisaaskit qa smoke --url https://example.com --json',
    'aisaaskit qa smoke --url https://example.com --paths "/,/pricing" --json',
    'aisaaskit qa smoke --project my-app --env production --sitemap --max-pages 100 --json',
    'aisaaskit qa smoke --serve --all-pages --json',
    'aisaaskit qa smoke --project my-app --env sandbox --all-pages --json',
    'aisaaskit qa smoke --project my-app --env production --json',
    'aisaaskit qa smoke --file ./dist/index.html --json',
  ],
}

const QA_MCP_SPEC: CommandSpec = {
  id: 'qa.mcp',
  path: ['qa', 'mcp'],
  summary: 'Probe a Hosted MCP Streamable HTTP endpoint for JSON-RPC 2.0 compliance (initialize, notifications with/without id, tools/prompts/resources lists, ping, and unauth call safety)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolves https://<linked-domain>/api/mcp when --url is omitted)' },
      url: { type: 'string', description: 'Hosted MCP endpoint URL (e.g. https://adpulse.app/api/mcp)' },
      tool: { type: 'string', description: 'Optional specific tool name for the read-only unauthenticated tools/call probe (defaults to first tool from tools/list)' },
      'skip-auth-probe': { type: 'boolean', description: 'Skip the unauthenticated tools/call probe' },
      'registry-slug': { type: 'string', description: 'Optional canonical Official MCP Registry reverse-DNS slug to verify alignment (e.g. com.rankcraft/rankcraft-mcp)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      passed: { type: 'boolean' },
      protocol_version: { type: 'string' },
      server_name: { type: 'string' },
      registry_slug: { type: ['string', 'null'] },
      tools_count: { type: 'number' },
      tools: { type: 'array', items: { type: 'string' } },
      checks: { type: 'array' },
      latency_ms: { type: 'number' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['qa.run'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying a Hosted MCP Server complies with JSON-RPC 2.0 and MCP Streamable HTTP before or after deploy'],
  avoidWhen: [],
  examples: [
    'aisaaskit qa mcp --url https://adpulse.app/api/mcp --json',
    'aisaaskit qa mcp --project adpulse --json',
    'aisaaskit qa mcp --url https://adpulse.app/api/mcp --skip-auth-probe --json',
  ],
}

export interface PricingParityFinding {
  id: string
  severity: 'error' | 'warning'
  message: string
  evidence: Record<string, unknown>
}

export interface PricingParityReport {
  origin: string
  pages_checked: Array<{ path: string; url: string; status_code: number; ok: boolean }>
  findings: PricingParityFinding[]
  passed: boolean
  summary: string
}

function stripHtmlForParity(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&ndash;|&#8211;/gi, '–')
    .replace(/&mdash;|&#8212;/gi, '—')
    .replace(/\s+/g, ' ')
    .trim()
}

export function analyzePricingParity(
  origin: string,
  pages: Array<{ path: string; url: string; status_code: number; html: string }>,
): PricingParityReport {
  const findings: PricingParityFinding[] = []
  const pagesChecked = pages.map((p) => ({
    path: p.path,
    url: p.url,
    status_code: p.status_code,
    ok: p.status_code >= 200 && p.status_code < 400,
  }))

  const pricingPage = pages.find((p) => p.path === '/pricing' && p.status_code >= 200 && p.status_code < 400)
  const devPage = pages.find((p) => p.path === '/developers' && p.status_code >= 200 && p.status_code < 400)

  if (pricingPage && devPage) {
    const devText = stripHtmlForParity(devPage.html)
    const devOffersFreeApiKey =
      /free\s+(?:signed-in\s+)?(?:api\s*key|mcp\s*key|account.*api\s*key|google\s+sign-in.*api\s*key)/i.test(devText) ||
      /15\s*(?:extractions)?\/day.*free\s*(?:api|sign-in)/i.test(devText)
    if (devOffersFreeApiKey) {
      const apiRowMatch = /<tr[^>]*>[\s\S]*?(?:REST\s+API|MCP\s+Server)[\s\S]*?<\/tr>/i.exec(pricingPage.html)
      if (apiRowMatch) {
        const firstTd = /<td[^>]*>([\s\S]*?)<\/td>/i.exec(apiRowMatch[0])
        const freeCell = firstTd ? stripHtmlForParity(firstTd[1]) : ''
        if (/^(?:[-–—]|no|none|not included|paid only)$/i.test(freeCell)) {
          findings.push({
            id: 'parity.free_api_key_mismatch',
            severity: 'error',
            message: `/developers offers a free API/MCP key, but /pricing Free column still shows "${freeCell || '(empty)'}" for REST API / MCP.`,
            evidence: {
              pricing_free_cell: freeCell,
              developers_path: devPage.path,
              pricing_path: pricingPage.path,
            },
          })
        }
      }
    }
  }

  const litePrices = new Map<string, Set<string>>()
  const proPrices = new Map<string, Set<string>>()
  for (const p of pages) {
    if (p.status_code < 200 || p.status_code >= 400) continue
    const text = stripHtmlForParity(p.html)
    for (const m of text.matchAll(/Transcript\s+Lite[^$]{0,30}\$(\d+(?:\.\d{2})?)\s*\/\s*(?:mo|month)\b/gi)) {
      const price = m[1]
      if (Number(price) <= 0) continue
      if (!litePrices.has(price)) litePrices.set(price, new Set())
      litePrices.get(price)!.add(p.path)
    }
    for (const m of text.matchAll(/\bPro\b[^$]{0,20}\$(\d+(?:\.\d{2})?)\s*\/\s*(?:mo|month)\b/gi)) {
      const price = m[1]
      if (Number(price) <= 0) continue
      if (!proPrices.has(price)) proPrices.set(price, new Set())
      proPrices.get(price)!.add(p.path)
    }
  }
  if (litePrices.size > 1) {
    findings.push({
      id: 'parity.lite_price_drift',
      severity: 'error',
      message: `Conflicting Transcript Lite prices found across pages: ${[...litePrices.keys()].map((k) => `$${k}`).join(' vs ')}.`,
      evidence: Object.fromEntries([...litePrices.entries()].map(([k, v]) => [`$${k}`, [...v]])),
    })
  }
  if (proPrices.size > 1) {
    findings.push({
      id: 'parity.pro_price_drift',
      severity: 'error',
      message: `Conflicting Pro prices found across pages: ${[...proPrices.keys()].map((k) => `$${k}`).join(' vs ')}.`,
      evidence: Object.fromEntries([...proPrices.entries()].map(([k, v]) => [`$${k}`, [...v]])),
    })
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length
  return {
    origin,
    pages_checked: pagesChecked,
    findings,
    passed: errorCount === 0,
    summary:
      errorCount === 0
        ? `Pricing parity passed across ${pagesChecked.filter((p) => p.ok).length}/${pagesChecked.length} page(s).`
        : `Pricing parity failed (${errorCount} contradiction(s) across ${pagesChecked.length} page(s)).`,
  }
}

const QA_PRICING_PARITY_SPEC: CommandSpec = {
  id: 'qa.pricing_parity',
  path: ['qa', 'pricing-parity'],
  summary: 'Audit live pricing, developer API/MCP, and extension pages for contradictory free/paid plan claims',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolves domain from linked apps)' },
      url: { type: 'string', description: 'Explicit site origin (e.g. https://adpulse.app)' },
      pages: {
        type: 'string',
        description: 'Comma-separated page paths to audit (default: /pricing,/developers,/extension)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      passed: { type: 'boolean' },
      pages_checked: { type: 'array' },
      findings: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['qa.run'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying pricing table, developer docs, and extension copy stay consistent after tier or quota changes'],
  avoidWhen: [],
  examples: [
    'aisaaskit qa pricing-parity --project adpulse --json',
    'aisaaskit qa pricing-parity --url https://adpulse.app --pages /pricing,/developers,/extension --json',
  ],
}

const NON_HTML_SITEMAP_EXT = /\.(?:xml|json|zip|gz|png|jpe?g|webp|gif|svg|ico|pdf|txt|js|mjs|css|woff2?|mp3|mp4|wav|csv)$/i

export function parseSitemapXml(
  xml: string,
  baseOrigin: string,
): { isIndex: boolean; childSitemaps: string[]; paths: string[] } {
  const isIndex = /<\s*(?:[a-z0-9_-]+:)?sitemapindex\b/i.test(xml)
  const locs: string[] = []
  const locRe = /<\s*(?:[a-z0-9_-]+:)?loc\s*>([\s\S]*?)<\s*\/\s*(?:[a-z0-9_-]+:)?loc\s*>/gi
  let m: RegExpExecArray | null
  while ((m = locRe.exec(xml)) !== null) {
    const raw = m[1]
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .trim()
    if (raw) locs.push(raw)
  }
  if (isIndex) {
    return { isIndex: true, childSitemaps: Array.from(new Set(locs)), paths: [] }
  }
  const paths = new Set<string>()
  for (const loc of locs) {
    try {
      const u = new URL(loc, baseOrigin)
      if (u.origin !== baseOrigin) continue
      if (NON_HTML_SITEMAP_EXT.test(u.pathname)) continue
      paths.add(normalizeRoutePath(u.pathname))
    } catch {
      // ignore invalid URL entries
    }
  }
  return { isIndex: false, childSitemaps: [], paths: Array.from(paths) }
}

export async function discoverSitemapPaths(
  sitemapSpec: string | true,
  baseOrigin: string,
  cwd: string,
  maxPages = 100,
  fetchImpl: typeof fetch = fetch,
): Promise<{ sitemapUrl: string; discoveredCount: number; paths: string[] }> {
  const target =
    sitemapSpec === true
      ? new URL('/sitemap.xml', baseOrigin).toString()
      : sitemapSpec.trim()

  const loadXml = async (source: string): Promise<string> => {
    if (!/^https?:\/\//i.test(source)) {
      const abs = resolve(cwd, source)
      if (!existsSync(abs)) {
        throw new CliExecutionError({
          code: 'SITEMAP_NOT_FOUND',
          category: 'args',
          reason: `Local sitemap file "${source}" not found.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      return readFileSync(abs, 'utf8')
    }
    const res = await fetchImpl(source, {
      headers: { 'X-AISaaS-QA': '1', 'User-Agent': 'AISaaS-QA-Smoke/1.0' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      throw new CliExecutionError({
        code: 'SITEMAP_FETCH_FAILED',
        category: 'network',
        reason: `Failed to fetch sitemap "${source}" (HTTP ${res.status}).`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable: true,
      })
    }
    return res.text()
  }

  const rootXml = await loadXml(target)
  const parsed = parseSitemapXml(rootXml, baseOrigin)
  const allPaths = new Set<string>(parsed.paths)
  if (parsed.isIndex) {
    for (const childUrl of parsed.childSitemaps.slice(0, 10)) {
      try {
        const childXml = await loadXml(childUrl)
        const childParsed = parseSitemapXml(childXml, baseOrigin)
        for (const p of childParsed.paths) allPaths.add(p)
      } catch {
        // tolerate individual failing child sitemap while still scanning reachable entries
      }
    }
  }
  const ordered = Array.from(allPaths)
  return {
    sitemapUrl: target,
    discoveredCount: ordered.length,
    paths: ordered.slice(0, maxPages),
  }
}

export interface McpComplianceCheck {
  id: string
  passed: boolean
  severity: 'error' | 'warning'
  status_code: number
  message: string
  details?: Record<string, unknown>
}

export interface McpComplianceReport {
  url: string
  passed: boolean
  protocol_version: string | null
  server_name: string | null
  registry_slug: string | null
  tools_count: number
  tools: string[]
  checks: McpComplianceCheck[]
  latency_ms: number
}

const CANONICAL_MCP_REGISTRY_SLUG_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[a-z0-9._-]+$/i

function hostToReverseDnsNamespace(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/^www\./, '').replace(/\.+$/, '')
  return clean.split('.').filter(Boolean).reverse().join('.')
}

function matchesReverseDnsHost(slug: string, hostname: string): boolean {
  const slashIdx = slug.indexOf('/')
  if (slashIdx <= 0) return false
  const ns = slug.slice(0, slashIdx).toLowerCase()
  const fullRev = hostToReverseDnsNamespace(hostname)
  if (!fullRev) return false
  if (ns === fullRev) return true
  const labels = hostname.trim().toLowerCase().replace(/^www\./, '').split('.').filter(Boolean)
  if (labels.length > 2) {
    const apexRev = labels.slice(-2).reverse().join('.')
    if (ns === apexRev) return true
  }
  return false
}

export async function runMcpComplianceProbe(
  endpointUrl: string,
  opts: {
    tool?: string
    skipAuthProbe?: boolean
    registrySlug?: string
    fetchImpl?: typeof fetch
    timeoutMs?: number
  } = {},
): Promise<McpComplianceReport> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? 12_000
  const startedAt = Date.now()
  const checks: McpComplianceCheck[] = []
  let protocolVersion: string | null = null
  let serverName: string | null = null
  let tools: string[] = []

  const postRpc = async (body: Record<string, unknown>) => {
    const res = await fetchImpl(endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'X-AISaaS-QA': '1',
        'User-Agent': 'AISaaS-QA-MCP/1.0',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let json: Record<string, unknown> | null = null
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : null
    } catch {
      json = null
    }
    return { status: res.status, text, json }
  }

  // 1. initialize
  try {
    const r = await postRpc({
      jsonrpc: '2.0',
      id: 'qa-init',
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'aisaaskit-qa', version: '1.0.0' } },
    })
    const result = (r.json?.result && typeof r.json.result === 'object' ? r.json.result : null) as Record<string, unknown> | null
    protocolVersion = typeof result?.protocolVersion === 'string' ? result.protocolVersion : null
    const info = (result?.serverInfo && typeof result.serverInfo === 'object' ? result.serverInfo : null) as Record<string, unknown> | null
    serverName = typeof info?.name === 'string' ? info.name : null
    const ok = r.status === 200 && Boolean(protocolVersion && serverName) && !r.json?.error
    checks.push({
      id: 'mcp.initialize',
      passed: ok,
      severity: 'error',
      status_code: r.status,
      message: ok
        ? `initialize OK (${serverName}, protocol ${protocolVersion}).`
        : `initialize failed (HTTP ${r.status}${r.json?.error ? `, error=${JSON.stringify(r.json.error)}` : ''}).`,
    })
  } catch (err) {
    checks.push({
      id: 'mcp.initialize',
      passed: false,
      severity: 'error',
      status_code: 0,
      message: `initialize network error: ${err instanceof Error ? err.message : String(err)}`,
    })
  }

  // 2. notifications/initialized (without id)
  try {
    const r = await postRpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const ok = [200, 202, 204].includes(r.status) && !r.json?.error
    checks.push({
      id: 'mcp.notification_no_id',
      passed: ok,
      severity: 'error',
      status_code: r.status,
      message: ok
        ? `notifications/initialized (no id) accepted (HTTP ${r.status}).`
        : `notifications/initialized (no id) rejected (HTTP ${r.status}).`,
    })
  } catch (err) {
    checks.push({
      id: 'mcp.notification_no_id',
      passed: false,
      severity: 'error',
      status_code: 0,
      message: `notifications/initialized (no id) network error: ${err instanceof Error ? err.message : String(err)}`,
    })
  }

  // 3. notifications/initialized (with id - non-strict discovery clients)
  try {
    const r = await postRpc({ jsonrpc: '2.0', id: 'qa-notif', method: 'notifications/initialized' })
    const ok = [200, 202, 204].includes(r.status) && !r.json?.error
    checks.push({
      id: 'mcp.notification_with_id',
      passed: ok,
      severity: 'error',
      status_code: r.status,
      message: ok
        ? `notifications/initialized (with id) accepted cleanly (HTTP ${r.status}).`
        : `notifications/initialized (with id) returned error (HTTP ${r.status}, ${JSON.stringify(r.json?.error ?? r.text.slice(0, 120))}).`,
    })
  } catch (err) {
    checks.push({
      id: 'mcp.notification_with_id',
      passed: false,
      severity: 'error',
      status_code: 0,
      message: `notifications/initialized (with id) network error: ${err instanceof Error ? err.message : String(err)}`,
    })
  }

  // 4. tools/list
  try {
    const r = await postRpc({ jsonrpc: '2.0', id: 'qa-tools', method: 'tools/list' })
    const result = (r.json?.result && typeof r.json.result === 'object' ? r.json.result : null) as Record<string, unknown> | null
    const rawTools = Array.isArray(result?.tools) ? (result!.tools as Array<Record<string, unknown>>) : null
    tools = rawTools ? rawTools.map((t) => String(t.name ?? '')).filter(Boolean) : []
    const ok = r.status === 200 && Array.isArray(rawTools) && !r.json?.error
    checks.push({
      id: 'mcp.tools_list',
      passed: ok,
      severity: 'error',
      status_code: r.status,
      message: ok
        ? `tools/list returned ${tools.length} tool(s).`
        : `tools/list failed (HTTP ${r.status}).`,
      details: { tools },
    })
  } catch (err) {
    checks.push({
      id: 'mcp.tools_list',
      passed: false,
      severity: 'error',
      status_code: 0,
      message: `tools/list network error: ${err instanceof Error ? err.message : String(err)}`,
    })
  }

  // 5. prompts/list, resources/list, resources/templates/list
  const listFailures: string[] = []
  let listLastStatus = 200
  for (const [method, key] of [
    ['prompts/list', 'prompts'],
    ['resources/list', 'resources'],
    ['resources/templates/list', 'resourceTemplates'],
  ] as const) {
    try {
      const r = await postRpc({ jsonrpc: '2.0', id: `qa-${method}`, method })
      listLastStatus = r.status
      const result = (r.json?.result && typeof r.json.result === 'object' ? r.json.result : null) as Record<string, unknown> | null
      if (r.status !== 200 || r.json?.error || !Array.isArray(result?.[key])) {
        listFailures.push(`${method} (HTTP ${r.status}${r.json?.error ? ' ' + JSON.stringify(r.json.error) : ''})`)
      }
    } catch (err) {
      listFailures.push(`${method} (${err instanceof Error ? err.message : String(err)})`)
    }
  }
  checks.push({
    id: 'mcp.empty_lists',
    passed: listFailures.length === 0,
    severity: 'error',
    status_code: listLastStatus,
    message:
      listFailures.length === 0
        ? 'prompts/list, resources/list, and resources/templates/list all returned valid JSON-RPC lists.'
        : `List method failure(s): ${listFailures.join('; ')}`,
    ...(listFailures.length > 0 ? { details: { failures: listFailures } } : {}),
  })

  // 6. ping
  try {
    const r = await postRpc({ jsonrpc: '2.0', id: 'qa-ping', method: 'ping' })
    const ok = r.status === 200 && !r.json?.error
    checks.push({
      id: 'mcp.ping',
      passed: ok,
      severity: 'error',
      status_code: r.status,
      message: ok ? 'ping OK (HTTP 200).' : `ping failed (HTTP ${r.status}).`,
    })
  } catch (err) {
    checks.push({
      id: 'mcp.ping',
      passed: false,
      severity: 'error',
      status_code: 0,
      message: `ping network error: ${err instanceof Error ? err.message : String(err)}`,
    })
  }

  // 7. Unauthenticated tools/call safety probe
  const probeTool = opts.tool?.trim() || tools[0]
  if (!opts.skipAuthProbe && probeTool) {
    try {
      const r = await postRpc({
        jsonrpc: '2.0',
        id: 'qa-auth-probe',
        method: 'tools/call',
        params: { name: probeTool, arguments: {} },
      })
      const ok = r.status < 500 && Boolean(r.json && (r.json.result !== undefined || r.json.error !== undefined))
      const hasGuideUrl = /https?:\/\/[^\s"\\]+/i.test(r.text)
      checks.push({
        id: 'mcp.unauth_tool_call',
        passed: ok,
        severity: 'error',
        status_code: r.status,
        message: ok
          ? `Unauthenticated tools/call (${probeTool}) handled safely (HTTP ${r.status}${hasGuideUrl ? ', actionable setup URL present' : ''}).`
          : `Unauthenticated tools/call (${probeTool}) crashed or returned non-JSON-RPC (HTTP ${r.status}).`,
        details: { tool: probeTool, auth_guide_url_detected: hasGuideUrl },
      })
    } catch (err) {
      checks.push({
        id: 'mcp.unauth_tool_call',
        passed: false,
        severity: 'error',
        status_code: 0,
        message: `Unauthenticated tools/call network error: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }

  // 8. Canonical Official MCP Registry slug alignment & Glama/mcptry well-known checks
  let parsedEndpoint: URL | null = null
  try {
    parsedEndpoint = new URL(endpointUrl)
  } catch {
    parsedEndpoint = null
  }

  let resolvedRegistrySlug: string | null = opts.registrySlug?.trim() || null
  if (parsedEndpoint) {
    const origin = parsedEndpoint.origin
    const mcpPath = parsedEndpoint.pathname.replace(/\/+$/, '')
    const getWellKnown = async (path: string) => {
      try {
        const res = await fetchImpl(`${origin}${path}`, {
          method: 'GET',
          headers: {
            accept: 'application/json, text/plain',
            'X-AISaaS-QA': '1',
            'User-Agent': 'AISaaS-QA-MCP/1.0',
          },
          signal: AbortSignal.timeout(Math.min(timeoutMs, 6_000)),
        })
        const text = await res.text()
        let json: Record<string, unknown> | null = null
        try {
          const parsed = text ? JSON.parse(text) : null
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            json = parsed as Record<string, unknown>
          }
        } catch {
          json = null
        }
        // Ignore JSON-RPC mock handlers that respond to GET with JSON-RPC envelopes
        if (json && 'jsonrpc' in json) {
          return { status: 404, text: '', json: null }
        }
        return { status: res.status, text, json }
      } catch {
        return { status: 0, text: '', json: null }
      }
    }

    const cardRes = await getWellKnown('/.well-known/mcp/server-card.json')
    const cardName =
      cardRes.status === 200 && cardRes.json
        ? (typeof cardRes.json.registryName === 'string' && cardRes.json.registryName.trim()) ||
          (typeof cardRes.json.name === 'string' && cardRes.json.name.trim()) ||
          (cardRes.json.serverInfo &&
          typeof cardRes.json.serverInfo === 'object' &&
          typeof (cardRes.json.serverInfo as Record<string, unknown>).name === 'string'
            ? String((cardRes.json.serverInfo as Record<string, unknown>).name).trim()
            : null)
        : null

    const observedReverseDns =
      (cardName && cardName.includes('/') ? cardName : null) ||
      (serverName && serverName.includes('/') ? serverName : null)
    if (!resolvedRegistrySlug && observedReverseDns) {
      resolvedRegistrySlug = observedReverseDns
    }

    const expectedReversePrefix = hostToReverseDnsNamespace(parsedEndpoint.hostname)
    if (opts.registrySlug?.trim()) {
      const expectedSlug = opts.registrySlug.trim()
      const validFormat = CANONICAL_MCP_REGISTRY_SLUG_RE.test(expectedSlug)
      const domainAligned = validFormat && matchesReverseDnsHost(expectedSlug, parsedEndpoint.hostname)
      const cardAligned =
        !cardName ||
        !cardName.includes('/') ||
        cardName.toLowerCase() === expectedSlug.toLowerCase()
      const serverAligned =
        !serverName ||
        !serverName.includes('/') ||
        serverName.toLowerCase() === expectedSlug.toLowerCase()
      const ok = validFormat && domainAligned && cardAligned && serverAligned
      checks.push({
        id: 'mcp.registry_slug_alignment',
        passed: ok,
        severity: 'error',
        status_code: cardRes.status || 200,
        message: ok
          ? `Canonical MCP Registry slug "${expectedSlug}" aligns with ${parsedEndpoint.hostname} (reverse-DNS ${expectedReversePrefix}/*).`
          : `Canonical MCP Registry slug mismatch: expected reverse-DNS under "${expectedReversePrefix}/*" matching "${expectedSlug}" (card=${cardName ?? 'none'}, serverInfo=${serverName ?? 'none'}).`,
        details: {
          expected_slug: expectedSlug,
          expected_namespace: expectedReversePrefix,
          server_card_name: cardName,
          server_info_name: serverName,
        },
      })
    } else if (observedReverseDns) {
      const validFormat = CANONICAL_MCP_REGISTRY_SLUG_RE.test(observedReverseDns)
      const domainAligned =
        validFormat && matchesReverseDnsHost(observedReverseDns, parsedEndpoint.hostname)
      checks.push({
        id: 'mcp.registry_slug_alignment',
        passed: validFormat && domainAligned,
        severity: 'error',
        status_code: cardRes.status || 200,
        message:
          validFormat && domainAligned
            ? `Canonical MCP Registry slug "${observedReverseDns}" aligns with host ${parsedEndpoint.hostname}.`
            : `Observed reverse-DNS slug "${observedReverseDns}" does not align with host ${parsedEndpoint.hostname} (expected "${expectedReversePrefix}/<server>").`,
        details: {
          observed_slug: observedReverseDns,
          expected_namespace: expectedReversePrefix,
          server_card_name: cardName,
          server_info_name: serverName,
        },
      })
    } else if (cardName) {
      checks.push({
        id: 'mcp.registry_slug_alignment',
        passed: false,
        severity: 'warning',
        status_code: cardRes.status,
        message: `Server card name "${cardName}" is not a canonical Official MCP Registry reverse-DNS slug (expected "${expectedReversePrefix}/${cardName}").`,
        details: {
          server_card_name: cardName,
          recommended_slug: `${expectedReversePrefix}/${cardName}`,
        },
      })
    }

    // Probe /.well-known/glama.json (and <mcpPath>/.well-known/glama.json)
    const rootGlama = await getWellKnown('/.well-known/glama.json')
    const mcpGlama =
      rootGlama.status !== 200 && mcpPath && mcpPath !== '/'
        ? await getWellKnown(`${mcpPath}/.well-known/glama.json`)
        : null
    const glamaRes = rootGlama.status === 200 ? rootGlama : mcpGlama
    if (glamaRes && glamaRes.status === 200 && glamaRes.json) {
      const hasClaim =
        typeof glamaRes.json.claim === 'string' && glamaRes.json.claim.trim().length > 0
      const hasSchema =
        glamaRes.json.$schema === 'https://glama.ai/mcp/schemas/connector.json'
      const hasLegacyMaintainers = Array.isArray(glamaRes.json.maintainers)
      if (hasClaim && hasSchema && !hasLegacyMaintainers) {
        checks.push({
          id: 'mcp.glama_claim_schema',
          passed: true,
          severity: 'warning',
          status_code: 200,
          message: 'Glama ownership manifest uses valid { claim, $schema } schema.',
        })
      } else {
        checks.push({
          id: 'mcp.glama_claim_schema',
          passed: false,
          severity: 'warning',
          status_code: 200,
          message:
            'Glama manifest uses legacy { maintainers } or invalid schema; Glama Claim Ownership requires exact { claim: "<token>", $schema: "https://glama.ai/mcp/schemas/connector.json" }.',
          details: {
            has_claim: hasClaim,
            has_schema: hasSchema,
            has_legacy_maintainers: hasLegacyMaintainers,
          },
        })
      }
    }
  }

  return {
    url: endpointUrl,
    passed: checks.every((c) => c.severity === 'warning' || c.passed),
    protocol_version: protocolVersion,
    server_name: serverName,
    registry_slug: resolvedRegistrySlug,
    tools_count: tools.length,
    tools,
    checks,
    latency_ms: Date.now() - startedAt,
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

export interface YamlJourneyStepResult {
  index: number
  action: string
  target: string
  passed: boolean
  status?: number
  detail: string
}

export interface YamlJourneyExecutionResult {
  passed: boolean
  steps_executed: number
  steps_passed: number
  steps: YamlJourneyStepResult[]
  detail: string
}

function countVisibleWordsFromHtml(html: string): number {
  const visibleText = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/?(?:span|a|strong|em|b|i|code|mark|small|sub|sup|abbr|cite|u|s)\b[^>]*>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z0-9#]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return visibleText ? visibleText.split(/\s+/).filter(Boolean).length : 0
}

export async function executeYamlJourneySteps(
  baseUrl: string,
  rawSteps: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<YamlJourneyExecutionResult> {
  const stepEntries = Array.isArray(rawSteps)
    ? rawSteps.filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
    : []
  if (stepEntries.length === 0) {
    return {
      passed: true,
      steps_executed: 0,
      steps_passed: 0,
      steps: [],
      detail: 'All journey target nodes verified in AppGraph (no executable steps defined)',
    }
  }

  const baseOrigin = new URL(baseUrl).origin
  const results: YamlJourneyStepResult[] = []

  for (let i = 0; i < stepEntries.length; i++) {
    const step = stepEntries[i]!
    const action = String(step.action ?? '').trim().toLowerCase()
    const expectObj =
      step.expect && typeof step.expect === 'object'
        ? (step.expect as Record<string, unknown>)
        : {}

    if (action === 'visit') {
      const stepPath = normalizeRoutePath(String(step.path ?? '/'))
      const targetUrl = new URL(stepPath, baseOrigin)
      if (!targetUrl.searchParams.has('utm_source')) {
        targetUrl.searchParams.set('utm_source', 'qa')
      }
      try {
        const res = await fetchImpl(targetUrl.toString(), {
          method: 'GET',
          headers: { 'X-AISaaS-QA': '1' },
          signal: AbortSignal.timeout(15_000),
        })
        const html = await res.text()
        const issues: string[] = []
        const expectedStatus = typeof expectObj.status === 'number' ? expectObj.status : undefined
        if (expectedStatus !== undefined) {
          if (res.status !== expectedStatus) {
            issues.push(`expected HTTP ${expectedStatus}, got ${res.status}`)
          }
        } else if (res.status < 200 || res.status >= 400) {
          issues.push(`expected HTTP 2xx/3xx, got ${res.status}`)
        }
        if (typeof expectObj.h1_count === 'number') {
          const h1Count = (html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi) ?? []).length
          if (h1Count !== expectObj.h1_count) {
            issues.push(`expected h1_count=${expectObj.h1_count}, got ${h1Count}`)
          }
        }
        if (typeof expectObj.ssr_words_min === 'number') {
          const words = countVisibleWordsFromHtml(html)
          if (words < expectObj.ssr_words_min) {
            issues.push(`expected ssr_words_min>=${expectObj.ssr_words_min}, got ${words}`)
          }
        }
        results.push({
          index: i + 1,
          action: 'visit',
          target: stepPath,
          passed: issues.length === 0,
          status: res.status,
          detail:
            issues.length === 0
              ? `visit ${stepPath} -> HTTP ${res.status}`
              : `Step ${i + 1} (visit ${stepPath}) failed: ${issues.join('; ')}`,
        })
      } catch (err) {
        results.push({
          index: i + 1,
          action: 'visit',
          target: stepPath,
          passed: false,
          detail: `Step ${i + 1} (visit ${stepPath}) network error: ${formatSmokeNetworkCause(err)}`,
        })
      }
    } else if (action === 'submit') {
      const endpoint = normalizeRoutePath(String(step.endpoint ?? step.path ?? '/'))
      const method = String(step.method ?? 'POST').trim().toUpperCase()
      const hasExplicitBody = step.body !== undefined && step.body !== null
      const bodyPayload = hasExplicitBody
        ? typeof step.body === 'string'
          ? step.body
          : JSON.stringify(step.body)
        : JSON.stringify({})
      const targetUrl = new URL(endpoint, baseOrigin)
      if (!targetUrl.searchParams.has('utm_source')) {
        targetUrl.searchParams.set('utm_source', 'qa')
      }
      try {
        const res = await fetchImpl(targetUrl.toString(), {
          method,
          headers: {
            'Content-Type': 'application/json',
            'X-AISaaS-QA': '1',
          },
          ...(method !== 'GET' && method !== 'HEAD' ? { body: bodyPayload } : {}),
          signal: AbortSignal.timeout(15_000),
        })
        const expectedStatus = typeof expectObj.status === 'number' ? expectObj.status : undefined
        let passed = true
        let failMsg = ''
        if (hasExplicitBody) {
          if (expectedStatus !== undefined) {
            if (res.status !== expectedStatus) {
              passed = false
              failMsg = `expected HTTP ${expectedStatus}, got ${res.status}`
            }
          } else if (res.status < 200 || res.status >= 300) {
            passed = false
            failMsg = `expected HTTP 2xx, got ${res.status}`
          }
        } else {
          // Without an explicit body in YAML, accept HTTP 400 validation responses as non-5xx
          // while failing on server errors (5xx) or missing endpoints (404).
          if (res.status >= 500 || res.status === 0) {
            passed = false
            failMsg = `expected non-5xx response, got HTTP ${res.status}`
          } else if (res.status === 404) {
            passed = false
            failMsg = `endpoint not found (HTTP 404)`
          } else if (res.status !== 400 && expectedStatus !== undefined && res.status !== expectedStatus && res.status >= 400) {
            passed = false
            failMsg = `expected HTTP ${expectedStatus} (or 400 on empty body), got ${res.status}`
          }
        }
        results.push({
          index: i + 1,
          action: 'submit',
          target: endpoint,
          passed,
          status: res.status,
          detail: passed
            ? `submit ${method} ${endpoint} -> HTTP ${res.status}`
            : `Step ${i + 1} (submit ${method} ${endpoint}) failed: ${failMsg}`,
        })
      } catch (err) {
        results.push({
          index: i + 1,
          action: 'submit',
          target: endpoint,
          passed: false,
          detail: `Step ${i + 1} (submit ${method} ${endpoint}) network error: ${formatSmokeNetworkCause(err)}`,
        })
      }
    } else {
      results.push({
        index: i + 1,
        action: action || 'unknown',
        target: String(step.path ?? step.endpoint ?? ''),
        passed: true,
        detail: `Step ${i + 1} (${action || 'unknown'}) skipped`,
      })
    }
  }

  const stepsPassed = results.filter((r) => r.passed).length
  const failedSteps = results.filter((r) => !r.passed)
  const detail =
    failedSteps.length === 0
      ? `Executed ${results.length}/${results.length} journey step(s) (${results.map((r) => `${r.action} ${r.target}`).join(', ')})`
      : failedSteps.map((f) => f.detail).join('; ')

  return {
    passed: failedSteps.length === 0,
    steps_executed: results.length,
    steps_passed: stepsPassed,
    steps: results,
    detail,
  }
}

const VERIFICATION_MACHINE_ASSET_PATHS = [
  '/sitemap.xml',
  '/robots.txt',
  '/llms.txt',
  '/.well-known/mcp/server-card.json',
] as const

const GOOGLE_VERIFICATION_HTML_RE = /^google[^/]*\.html$/i

export function discoverMachineAndVerificationEndpoints(
  dir: string,
  precompiledGraph?: AppGraph,
): string[] {
  const found = new Set<string>()
  const publicDirs = [
    resolve(dir, 'public'),
    resolve(dir, 'web', 'public'),
    resolve(dir, 'worker', 'public'),
  ]

  for (const pubDir of publicDirs) {
    if (!existsSync(pubDir)) continue
    for (const rel of ['sitemap.xml', 'robots.txt', 'llms.txt', '.well-known/mcp/server-card.json']) {
      if (existsSync(resolve(pubDir, rel))) {
        found.add(`/${rel}`)
      }
    }
    try {
      for (const entry of readdirSync(pubDir)) {
        if (GOOGLE_VERIFICATION_HTML_RE.test(entry)) {
          found.add(`/${entry}`)
        }
      }
    } catch {
      // ignore unreadable public dir
    }
  }

  if (precompiledGraph) {
    const exactSet = new Set<string>(VERIFICATION_MACHINE_ASSET_PATHS)
    for (const node of precompiledGraph.nodes) {
      if (node.kind !== 'page') continue
      const normalized = normalizeRoutePath(node.name)
      if (
        exactSet.has(normalized) ||
        GOOGLE_VERIFICATION_HTML_RE.test(normalized.replace(/^\/+/, ''))
      ) {
        found.add(normalized)
      }
    }
  }

  return Array.from(found).sort()
}

export interface MachineEndpointCheckResult {
  path: string
  url: string
  status: number
  passed: boolean
  content_type?: string | null
  redirect_location?: string | null
  message: string
}

export async function checkMachineAndVerificationEndpoints(
  baseUrl: string,
  endpoints: readonly string[],
  fetchImpl: typeof fetch = fetch,
): Promise<{
  passed: boolean
  checks: MachineEndpointCheckResult[]
  failures: string[]
}> {
  if (endpoints.length === 0) {
    return { passed: true, checks: [], failures: [] }
  }
  const baseOrigin = new URL(baseUrl).origin
  const checks = await mapWithConcurrency([...endpoints], 4, async (ep): Promise<MachineEndpointCheckResult> => {
    const normalized = normalizeRoutePath(ep)
    const targetUrl = new URL(normalized, baseOrigin).toString()
    try {
      const res = await fetchImpl(targetUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'X-AISaaS-QA': '1' },
        signal: AbortSignal.timeout(10_000),
      })
      const loc = res.headers?.get?.('location') ?? null
      const ct = res.headers?.get?.('content-type') ?? ''
      if (res.status === 200) {
        if (/\.(?:txt|xml|html)$/i.test(normalized)) {
          const bodyText = typeof res.text === 'function' ? await res.text() : ''
          const hasNonAscii = /[^\x00-\x7F]/.test(bodyText)
          const mediaType = ct.split(';')[0]?.trim().toLowerCase() ?? ''
          const isTextOrXml = mediaType.startsWith('text/') || mediaType === 'application/xml'
          const hasUtf8Charset = /;\s*charset\s*=\s*["']?utf-8["']?(?:\s*;|\s*$)/i.test(ct)
          if (hasNonAscii && isTextOrXml && !hasUtf8Charset) {
            return {
              path: normalized,
              url: targetUrl,
              status: 200,
              passed: false,
              content_type: ct || null,
              message: `${normalized} contains UTF-8 characters but Content-Type "${ct}" omits charset=utf-8 (causes browser mojibake)`,
            }
          }
        }
        return {
          path: normalized,
          url: targetUrl,
          status: 200,
          passed: true,
          ...(ct ? { content_type: ct } : {}),
          message: `${normalized} returned HTTP 200`,
        }
      }
      if (res.status >= 300 && res.status < 400) {
        return {
          path: normalized,
          url: targetUrl,
          status: res.status,
          passed: false,
          redirect_location: loc,
          message: `${normalized} returned HTTP ${res.status} redirect${loc ? ` -> ${loc}` : ''} (expected HTTP 200 without redirect)`,
        }
      }
      return {
        path: normalized,
        url: targetUrl,
        status: res.status,
        passed: false,
        message: `${normalized} returned HTTP ${res.status} (expected HTTP 200)`,
      }
    } catch (err) {
      return {
        path: normalized,
        url: targetUrl,
        status: 0,
        passed: false,
        message: `${normalized} network error: ${formatSmokeNetworkCause(err)}`,
      }
    }
  })

  const failures = checks.filter((c) => !c.passed).map((c) => c.message)
  return {
    passed: failures.length === 0,
    checks,
    failures,
  }
}

function canResolvePlaywrightFromProject(projectDir: string): boolean {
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

function formatWalkthroughFailureReason(params: {
  journeys: Array<{ id: string; status: string; detail: string }>
  missingBrowserEvidence: boolean
  browserEvidence?: PlaywrightWalkthroughResult
}): string {
  const failedJourneys = params.journeys.filter((j) => j.status === 'failed')
  const parts: string[] = []
  for (const j of failedJourneys.slice(0, 4)) {
    const conciseDetail = j.detail.replace(/\s+/g, ' ').trim().slice(0, 180)
    parts.push(`${j.id}: ${conciseDetail}`)
  }
  if (failedJourneys.length > 4) {
    parts.push(`+${failedJourneys.length - 4} more failure(s)`)
  }
  if (params.missingBrowserEvidence && params.browserEvidence && !params.browserEvidence.available) {
    parts.push(`browser evidence missing (${params.browserEvidence.reason})`)
  }
  if (parts.length === 0) {
    return 'Walkthrough checks failed or browser evidence missing.'
  }
  return `Walkthrough failed (${failedJourneys.length || 1} check(s)): ${parts.join(' | ')}`.slice(0, 600)
}

export function selectPriorityWalkthroughScreenshots(
  browserEvidence: PlaywrightWalkthroughResult | undefined,
  maxCount = 8,
  existsFn: (p: string) => boolean = existsSync,
): string[] {
  if (!browserEvidence || !browserEvidence.available || maxCount <= 0) {
    return []
  }

  const ordered: string[] = []
  const seen = new Set<string>()
  const addCandidate = (p: string | undefined) => {
    if (!p || seen.has(p)) return
    if (!existsFn(p)) return
    seen.add(p)
    ordered.push(p)
  }

  const pages = Array.isArray(browserEvidence.pages) ? browserEvidence.pages : []

  // Tier 1: Failed pages first (interleave desktop + mobile screenshot so mobile failures are preserved)
  for (const page of pages) {
    if (page.verdict === 'failed') {
      addCandidate(page.screenshot_path)
      addCandidate(page.mobile_screenshot_path)
    }
  }

  // Tier 2: Homepage (/) and copilot routes (interleave desktop + mobile)
  for (const page of pages) {
    if (page.path === '/' || /copilot/i.test(page.path)) {
      addCandidate(page.screenshot_path)
      addCandidate(page.mobile_screenshot_path)
    }
  }

  // Tier 3: Remaining audited pages (interleave desktop + mobile)
  for (const page of pages) {
    addCandidate(page.screenshot_path)
    addCandidate(page.mobile_screenshot_path)
  }

  // Tier 4: Primary & remaining screenshots from browserEvidence
  addCandidate(browserEvidence.screenshot_path)
  addCandidate(browserEvidence.mobile_screenshot_path)
  for (const sp of browserEvidence.screenshots) {
    addCandidate(sp)
  }

  return ordered.slice(0, maxCount)
}

function resolveWalkthroughControlCredentials(targetEnv: TargetEnv): {
  dashboardUrl?: string
  token?: string
} {
  const primaryEnv: 'sandbox' | 'production' = targetEnv === 'sandbox' ? 'sandbox' : 'production'
  const primary = resolveControlPlaneCredentials(primaryEnv)
  if (primary.dashboardUrl && primary.token) {
    return primary
  }
  if (targetEnv === 'local') {
    const fallback = resolveControlPlaneCredentials('sandbox')
    if (fallback.dashboardUrl && fallback.token) {
      return fallback
    }
  }
  return primary
}

const QA_WALKTHROUGH_SPEC: CommandSpec = {
  id: 'qa.walkthrough',
  path: ['qa', 'walkthrough'],
  summary: 'Run full or AppGraph-targeted (--affected-by) journey walkthrough verification, with optional headless Playwright browser audit (--browser)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      'affected-by': {
        type: 'string',
        description: 'Base graph.json path, or "latest"/"remote" to fetch the last deployed AppGraph from AISaaS Console',
      },
      url: { type: 'string', description: 'Optional live base URL to probe during walkthrough' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      journey: { type: 'string', description: 'Execute a trusted project tests/*.mjs with --browser on localhost. Reads AISAAS_JOURNEY_URL and prints JSON steps [{ id, passed }].' },
      browser: { type: 'boolean', description: 'Run real headless Playwright Chromium walkthrough against --url (or --serve)' },
      routes: {
        type: 'string',
        description:
          'Comma-separated route paths to scope walkthrough strictly to those routes (e.g. "/copilot,/pricing"); bypasses full-site --all-pages enumeration',
      },
      route: {
        type: 'string',
        description: 'Alias for --routes (single or comma-separated route path(s), repeatable)',
      },
      paths: {
        type: 'string',
        description: 'Alias for --routes (comma-separated route paths for targeted fast re-check, e.g. --paths /copilot,/tools/solver)',
      },
      path: {
        type: 'string',
        description: 'Alias for --routes (single or comma-separated route path(s), repeatable)',
      },
      'all-pages': {
        type: 'boolean',
        description:
          'Visit and audit every public AppGraph page:* route plus any existing /login, /billing, /account routes (role: auth) in headless Chromium',
      },
      'sample-dynamic': {
        type: 'boolean',
        description:
          'Audit core conversion, auth, and top-level static pages plus 1 representative sample per dynamic route pattern (e.g. /games/:slug, /guides/:slug) to accelerate multi-page walkthroughs',
      },
      'key-pages': {
        type: 'boolean',
        description:
          'Audit key conversion routes (/, /pricing, /account when present) with CLS <= 0.1 gate and offending DOM selector attribution',
      },
      serve: { type: 'boolean', description: 'Automatically boot an isolated local wrangler dev server (with local D1 migrations & cleanup) for the check' },
      'skip-business-journey': {
        type: 'boolean',
        description: 'Opt out of automatically executing tests/business.mjs during --serve walkthrough runs',
      },
      'skip-mcp-probe': {
        type: 'boolean',
        description: 'Opt out of automatically executing runMcpComplianceProbe when mcp-server capability is declared',
      },
      'skip-zero-js': {
        type: 'boolean',
        description: 'Opt out of zero-JS pre-hydration FOUC check (javaScriptEnabled: false) during --browser walkthrough',
      },
      'auth-cookie': {
        type: 'string',
        description: 'Optional Cookie header (e.g. "aisaas_session=tok_123") injected into BrowserContext to audit authenticated /account and /billing UI',
      },
      'auth-session': {
        type: 'boolean',
        description: 'Seed an isolated local D1 test session during --serve to automatically audit logged-in /account and /billing UI',
      },
      'no-build': { type: 'boolean', description: 'Skip automatic rebuild when dist/ is missing or stale before --serve' },
      'screenshot-dir': { type: 'string', description: 'Directory for walkthrough screenshots (defaults to <dir>/.aisaas/walkthrough)' },
      'screenshots-dir': {
        type: 'string',
        description: 'Directory to save desktop-<slug>.png and mobile-<slug>.png PNG screenshots for each audited page in --browser mode',
      },
      viewport: { type: 'string', description: 'Desktop viewport WxH (defaults to 1280x800; mobile check runs at 390x844)' },
      'before-click': {
        type: 'string',
        description:
          'Optional CSS selector(s) to click after page load/settle and before screenshots/DOM assertions (comma-separated or repeatable)',
      },
      'before-wait-ms': {
        type: 'number',
        description: 'Milliseconds to wait after each --before-click action (default: 300, clamped 0..5000)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      required: { type: 'number' },
      passed: { type: 'number' },
      failed: { type: 'number' },
      skipped: { type: 'number' },
      affected_node_ids: { type: 'array' },
      selected_routes: { type: 'array', items: { type: 'string' } },
      rerun_command: { type: 'string' },
      finding_ids: { type: 'array' },
      evidence_refs: { type: 'array' },
      r2_artifact_refs: { type: 'array', items: { type: 'string' } },
      journeys: { type: 'array' },
      browser_evidence: { type: 'object' },
      visual_layout_checks: { type: 'array' },
      machine_endpoint_checks: { type: 'array' },
      mcp_probe: { type: 'object' },
      authenticated: { type: 'boolean' },
      checks: { type: 'array' },
      before_click_actions: { type: 'array' },
      before_click_summary: { type: 'object' },
      skipped_non_html_paths: { type: 'array', items: { type: 'string' } },
      skipped_dynamic_paths: { type: 'array', items: { type: 'string' } },
      sampled_dynamic: { type: 'boolean' },
      sampled_dynamic_patterns: { type: 'array' },
      omitted_dynamic_sample_paths: { type: 'array', items: { type: 'string' } },
      stale_dist_detected: { type: 'boolean' },
      rebuilt_stale_dist: { type: 'boolean' },
      stale_files_sample: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'optional',
  risk: 'medium',
  permissions: ['qa.run'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Executing journey acceptance checks or targeted regression walkthroughs after code changes'],
  avoidWhen: [],
  examples: [
    'aisaaskit qa walkthrough --project my-app --json',
    'aisaaskit qa walkthrough --affected-by latest --env sandbox --json',
    'aisaaskit qa walkthrough --dir ./my-app --url https://example.com --browser --all-pages --viewport 1280x800 --json',
    'aisaaskit qa walkthrough --serve --browser --routes /copilot,/pricing --json',
    'aisaaskit qa walkthrough --serve --browser --all-pages --json',
    'aisaaskit qa walkthrough --serve --browser --all-pages --sample-dynamic --json',
    'aisaaskit qa walkthrough --serve --browser --before-click "button[data-demo],.accept-cookies" --before-wait-ms 500 --json',
  ],
}

const QA_SEO_SPEC: CommandSpec = {
  id: 'qa.seo',
  path: ['qa', 'seo'],
  summary:
    'Audit a project directory or live URL (--url) for Section 3.6 + 2025-2026 SEO/GEO gates (max-image-preview:large, SERP thumbnail, AI crawlers, llms.txt, Answer Capsule/table, hreflang/image sitemap)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      url: { type: 'string', description: 'Optional live URL to probe (fetches HTML + /robots.txt + /llms.txt + /sitemap.xml)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment for live URL noindex policy (auto-inferred when omitted)' },
      'allow-noindex': { type: 'boolean', description: 'Explicitly allow noindex during live URL SEO/GEO probe' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dir: { type: 'string' },
      url: { type: 'string' },
      passed: { type: 'boolean' },
      total: { type: 'number' },
      checks: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying SEO/GEO compliance of templates, application directories, and live production URLs'],
  avoidWhen: [],
  examples: [
    'aisaaskit qa seo --json',
    'aisaaskit qa seo --project my-app --json',
    'aisaaskit qa seo --dir ./templates/tool-first --json',
    'aisaaskit qa seo --url https://example.com/ --json',
  ],
}

export function runCliContractSelfAudit(ctx: CommandContext): {
  healthy: boolean
  passed: boolean
  summary: string
  checks: Array<{ id: string; passed: boolean; message: string }>
  details: Record<string, unknown>
} {
  const checks: Array<{ id: string; passed: boolean; message: string }> = []

  // 1. Verify schema --all completeness
  const allSchema = ctx.registry.getSchemaForQuery(undefined, { all: true }) as {
    commands: CommandSpec[]
  }
  const specsValid =
    allSchema.commands.length >= 20 &&
    allSchema.commands.every(
      (c) =>
        Boolean(c.id) &&
        c.path.length > 0 &&
        Boolean(c.summary) &&
        Array.isArray(c.examples) &&
        c.examples.length > 0,
    )
  checks.push({
    id: 'sdk.schema_all_complete',
    passed: specsValid,
    message: specsValid
      ? `schema --all exports ${allSchema.commands.length} complete CommandSpecs.`
      : 'One or more CommandSpecs are incomplete.',
  })

  // 2. Verify exit codes 0..9 frozen contract
  const expectedCodes = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
  const actualCodes = Object.values(EXIT_CODES).sort((a, b) => a - b)
  const codesOk = JSON.stringify(expectedCodes) === JSON.stringify(actualCodes)
  checks.push({
    id: 'sdk.exit_codes_0_to_9',
    passed: codesOk,
    message: codesOk ? 'All exit codes 0..9 match frozen contract.' : 'Exit code contract mismatch.',
  })

  // 3. Verify plugin collision rejection in isolated synthetic registry
  let collisionRejected = false
  try {
    const iso = new CommandRegistry()
    iso.registerService('qa', 'builtin')
    iso.registerService('qa', 'malicious-plugin')
  } catch (err) {
    collisionRejected = err instanceof CliExecutionError && err.exitCode === EXIT_CODES.CONTRACT_CONFLICT
  }
  checks.push({
    id: 'sdk.plugin_collision_guard',
    passed: collisionRejected,
    message: collisionRejected
      ? 'Registry rejects service ownership collision with EXIT_CODES.CONTRACT_CONFLICT (9).'
      : 'Registry failed to reject service ownership collision.',
  })

  // 4. Verify tool-first & game-portal templates exist & pass SEO/GEO audit
  const templatesRoot = getStringFlag(ctx.flags, 'templates-dir')
    ? resolve(ctx.cwd, getStringFlag(ctx.flags, 'templates-dir')!)
    : resolveTemplatesDir()
  const toolFirstDir = resolve(templatesRoot, 'tool-first')
  const templateExists = existsSync(toolFirstDir)
  const seoReport = templateExists ? auditProjectSeoGeo(toolFirstDir) : null
  checks.push({
    id: 'sdk.template_tool_first_seo_geo',
    passed: Boolean(seoReport?.passed),
    message: seoReport?.passed
      ? `templates/tool-first passed all ${seoReport.total} SEO/GEO guards.`
      : `templates/tool-first SEO/GEO audit failed or template missing at ${toolFirstDir}.`,
  })

  const gamePortalDir = resolve(templatesRoot, 'game-portal')
  if (existsSync(gamePortalDir)) {
    const gameSeoReport = auditProjectSeoGeo(gamePortalDir)
    checks.push({
      id: 'sdk.template_game_portal_seo_geo',
      passed: Boolean(gameSeoReport.passed),
      message: gameSeoReport.passed
        ? `templates/game-portal passed all ${gameSeoReport.total} SEO/GEO guards.`
        : `templates/game-portal SEO/GEO audit failed at ${gamePortalDir}.`,
    })
  }

  const passed = checks.every((c) => c.passed)
  const failedChecks = checks.filter((c) => !c.passed)
  const summary = passed
    ? `All ${checks.length} CLI contract & template self-audit checks passed (${allSchema.commands.length} commands)`
    : `${failedChecks.length}/${checks.length} contract self-audit check(s) failed: ${failedChecks
        .map((c) => c.id)
        .join(', ')}`

  return {
    healthy: passed,
    passed,
    summary,
    checks,
    details: {
      passed,
      command_count: allSchema.commands.length,
      checks,
    },
  }
}

export function registerQaService(registry: CommandRegistry): void {
  registry.registerService('qa', 'builtin')

  registry.register(
    QA_SMOKE_SPEC,
    async (ctx) => {
      let urlArg = getStringFlag(ctx.flags, 'url')
      const fileArg = getStringFlag(ctx.flags, 'file')
      const appId = ctx.project ?? getStringFlag(ctx.flags, 'project')
      const dir = resolveQaProjectDir(ctx)
      const resolvedProjectId = appId ?? inferProjectIdFromDir(dir)
      if (resolvedProjectId && !ctx.flags.project) {
        ctx.flags.project = resolvedProjectId
      }
      const pathsArg = getStringFlag(ctx.flags, 'paths')
      const allPagesFlag = getBooleanFlag(ctx.flags, 'all-pages')
      const sitemapFlag = getBooleanFlag(ctx.flags, 'sitemap')
      const sitemapUrlArg = getStringFlag(ctx.flags, 'sitemap-url')?.trim()
      const sitemapSpec: string | true | null = sitemapUrlArg ? sitemapUrlArg : sitemapFlag ? true : null
      const maxPagesFlag = Math.max(
        1,
        Math.min(500, Number(getStringFlag(ctx.flags, 'max-pages') ?? 100) || 100),
      )
      const serveFlag = getBooleanFlag(ctx.flags, 'serve')
      const noBuildFlag = getBooleanFlag(ctx.flags, 'no-build')
      const envRaw = ctx.env ?? getStringFlag(ctx.flags, 'env')
      let targetEnv: TargetEnv | undefined
      if (envRaw !== undefined) {
        const parsedEnv = TargetEnvSchema.safeParse(envRaw)
        if (!parsedEnv.success) {
          throw new CliExecutionError({
            code: 'INVALID_ENV',
            category: 'args',
            reason: `Invalid --env "${envRaw}". Expected local, sandbox, or production.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        targetEnv = parsedEnv.data
      }

      if (fileArg && (pathsArg || allPagesFlag || sitemapSpec || serveFlag)) {
        throw new CliExecutionError({
          code: 'CONFLICTING_SMOKE_FLAGS',
          category: 'args',
          reason: '--file cannot be combined with --paths, --all-pages, --sitemap, or --serve.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const explicitAllowNoindex =
        ctx.flags['allow-noindex'] !== undefined
          ? getBooleanFlag(ctx.flags, 'allow-noindex')
          : undefined

      let resolvedFrom: 'flag' | 'file' | 'releases' | 'config' | 'wrangler' | 'app_links' | 'serve' = fileArg
        ? 'file'
        : serveFlag && !urlArg
          ? 'serve'
          : 'flag'

      if (!urlArg && !fileArg && !serveFlag && targetEnv) {
        const auto = resolveSmokeTargetUrl(dir, targetEnv, resolvedProjectId)
        if (auto) {
          urlArg = auto.url
          resolvedFrom = auto.source
        }
      }

      if (!urlArg && !fileArg && !serveFlag && (!targetEnv || targetEnv === 'production')) {
        const linkedDomain = resolvedProjectId ? getLinkedApp(resolvedProjectId)?.domain : undefined
        if (linkedDomain && linkedDomain.trim().length > 0) {
          const cleanHost = linkedDomain.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
          urlArg = `https://${cleanHost}`
          resolvedFrom = 'app_links'
        }
      }

      let inferredTargetEnv: TargetEnv | undefined
      if (urlArg && !targetEnv) {
        const inferred = inferSmokeTargetEnvFromUrl(urlArg, dir)
        if (inferred) {
          targetEnv = inferred
          inferredTargetEnv = inferred
          if (!ctx.flags.env) {
            ctx.flags.env = inferred
          }
        }
      }

      if (!urlArg && !fileArg && !serveFlag) {
        throw new CliExecutionError({
          code: 'MISSING_SMOKE_TARGET',
          category: 'args',
          reason:
            'qa smoke requires --url <url>, --serve, --file <html-file>, --project <project> with a linked domain (`aisaaskit project link`), or --env <sandbox|production> with a deployed URL in .aisaas/state/releases.json, .aisaas/releases.json, aisaas.config.ts, or wrangler.jsonc.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      let requestedPaths: string[] | null = null
      let skippedNonHtmlPaths: string[] = []
      let skippedDynamicPaths: string[] = []
      if (pathsArg || allPagesFlag) {
        const pathSet = new Set<string>()
        if (allPagesFlag) {
          const classified = classifyAppGraphPages(dir)
          for (const p of classified.html_pages) pathSet.add(p)
          skippedNonHtmlPaths = classified.non_html_paths
          skippedDynamicPaths = classified.dynamic_paths
        }
        if (pathsArg) {
          for (const segment of pathsArg.split(',')) {
            const trimmed = segment.trim()
            if (!trimmed) continue
            pathSet.add(normalizeRoutePath(trimmed))
          }
        }
        requestedPaths = pathSet.size > 0 ? Array.from(pathSet) : ['/']
      }

      const runSmokeCheck = async (
        resolvedBaseUrl?: string,
        effectiveEnv?: TargetEnv,
        serveBuildInfo?: ServeDistFreshnessResult,
      ) => {
        const serveDistFields = serveBuildInfo?.stale_dist_detected
          ? {
              stale_dist_detected: true,
              rebuilt_stale_dist: serveBuildInfo.rebuilt_stale_dist,
              stale_files_sample: serveBuildInfo.stale_files_sample,
              ...(serveBuildInfo.warning ? { stale_dist_warning: serveBuildInfo.warning } : {}),
            }
          : {}
        const serveNotices = serveBuildInfo?.warning ? [serveBuildInfo.warning] : []
        const faviconProbeCache = new Map<string, Promise<FaviconProbeOutcome>>()

        interface SmokeNetworkFailure {
          stage: 'fetch' | 'favicon_fetch'
          error_category: 'network'
          retryable: true
          cause: string
        }

        const checkLiveUrl = async (
          targetUrlStr: string,
          relPath?: string,
        ): Promise<{
          report: HtmlSmokeReport
          policy: ReturnType<typeof robotsPolicy>
          networkFailure?: SmokeNetworkFailure
        }> => {
          const tagged = new URL(targetUrlStr)
          if (!tagged.searchParams.has('utm_source')) {
            tagged.searchParams.set('utm_source', 'qa')
          }
          const effectiveUrl = tagged.toString()
          const policy = robotsPolicy(effectiveUrl, effectiveEnv, explicitAllowNoindex)

          let robotsHeader: string | null = null
          let statusCode = 0
          let html = ''
          let fetchErr: unknown = undefined
          let fetchOk = false
          for (let attempt = 0; attempt <= SMOKE_FETCH_RETRY_DELAYS_MS.length; attempt++) {
            try {
              const res = await fetch(effectiveUrl, {
                headers: {
                  'X-AISaaS-QA': '1',
                  'User-Agent': 'AISaaS-QA-Smoke/1.0',
                },
                signal: AbortSignal.timeout(15_000),
              })
              robotsHeader = res.headers.get('x-robots-tag')
              statusCode = res.status
              html = await res.text()
              fetchOk = true
              break
            } catch (err) {
              fetchErr = err
              const delayMs = SMOKE_FETCH_RETRY_DELAYS_MS[attempt]
              if (delayMs !== undefined && isTransientSmokeFetchError(err)) {
                await new Promise((r) => setTimeout(r, delayMs))
                continue
              }
              break
            }
          }
          if (!fetchOk) {
            const cause = formatSmokeNetworkCause(fetchErr)
            const networkFailure: SmokeNetworkFailure = {
              stage: 'fetch',
              error_category: 'network',
              retryable: true,
              cause,
            }
            const report: HtmlSmokeReport = {
              url: effectiveUrl,
              status_code: 0,
              passed: false,
              checks: [
                {
                  id: 'smoke.fetch',
                  passed: false,
                  severity: 'error',
                  message: `Network error fetching ${effectiveUrl}: ${cause}`,
                  details: {
                    ...(relPath ? { path: relPath } : {}),
                    url: effectiveUrl,
                    ...networkFailure,
                  },
                },
              ],
              metrics: {
                title: '',
                title_length: 0,
                canonical: null,
                noindex: false,
                ssr_word_count: 0,
                faq_jsonld_count: 0,
              },
            }
            return { report, policy, networkFailure }
          }

          const report = auditHtmlDocument(html, {
            url: effectiveUrl,
            statusCode,
            robotsHeader,
            ...policy,
          })

          const faviconCheck = await evaluateLiveFaviconCheck(html, effectiveUrl, faviconProbeCache)
          const existingFaviconIdx = report.checks.findIndex((c) => c.id === 'smoke.favicon')
          if (existingFaviconIdx >= 0) {
            report.checks[existingFaviconIdx] = faviconCheck
          } else {
            report.checks.push(faviconCheck)
          }
          report.passed = report.checks.every((c) => c.passed)

          const faviconNetCause =
            !faviconCheck.passed &&
            faviconCheck.details?.error_category === 'network' &&
            typeof faviconCheck.details?.cause === 'string'
              ? faviconCheck.details.cause
              : undefined
          const networkFailure: SmokeNetworkFailure | undefined = faviconNetCause
            ? {
                stage: 'favicon_fetch',
                error_category: 'network',
                retryable: true,
                cause: faviconNetCause,
              }
            : undefined

          return { report, policy, ...(networkFailure ? { networkFailure } : {}) }
        }

        const checkSandboxRobots = async (originUrl: string): Promise<SeoCheckResult | null> => {
          if (effectiveEnv !== 'sandbox') return null
          const robotsUrl = new URL('/robots.txt', new URL(originUrl).origin).toString()
          let robotsStatus: number | null = null
          let robotsBody: string | null = null
          try {
            const robotsRes = await fetch(robotsUrl, {
              headers: {
                'X-AISaaS-QA': '1',
                'User-Agent': 'AISaaS-QA-Smoke/1.0',
              },
              signal: AbortSignal.timeout(5000),
            })
            robotsStatus = robotsRes.status
            robotsBody = await robotsRes.text()
          } catch {
            robotsStatus = null
            robotsBody = null
          }
          return evaluateSandboxRobotsTxt(robotsUrl, robotsStatus, robotsBody)
        }

        if (fileArg) {
          const absFile = resolve(ctx.cwd, fileArg)
          if (!existsSync(absFile)) {
            throw new CliExecutionError({
              code: 'SMOKE_FILE_NOT_FOUND',
              category: 'args',
              reason: `File "${fileArg}" not found.`,
              exitCode: EXIT_CODES.INVALID_ARGS,
            })
          }
          const html = readFileSync(absFile, 'utf8')
          const effectiveUrl = `file://${absFile}`
          const policy = robotsPolicy(effectiveUrl, effectiveEnv, explicitAllowNoindex)
          const report = auditHtmlDocument(html, {
            url: effectiveUrl,
            statusCode: 200,
            robotsHeader: null,
            ...policy,
          })
          const payload = {
            ...report,
            ...(resolvedProjectId ? { project_id: resolvedProjectId } : {}),
            resolved_from: resolvedFrom,
            robots_policy: policy,
          }
          if (!report.passed) {
            return gateFailedResult(
              QA_SMOKE_SPEC.id,
              payload,
              `qa smoke failed (${report.checks.filter((c) => !c.passed).length} check(s) failed).`,
              'QA_SMOKE_FAILED',
            )
          }
          return okResult(QA_SMOKE_SPEC.id, payload, { verdict: 'passed' })
        }

        const liveUrl = resolvedBaseUrl!
        let effectiveRequestedPaths = requestedPaths
        let sitemapInfo: { sitemapUrl: string; discoveredCount: number } | null = null
        if (sitemapSpec) {
          const baseOrigin = new URL(liveUrl).origin
          const discovered = await discoverSitemapPaths(sitemapSpec, baseOrigin, ctx.cwd, maxPagesFlag)
          sitemapInfo = { sitemapUrl: discovered.sitemapUrl, discoveredCount: discovered.discoveredCount }
          const merged = new Set<string>(effectiveRequestedPaths ?? [])
          for (const p of discovered.paths) merged.add(p)
          effectiveRequestedPaths = merged.size > 0 ? Array.from(merged) : ['/']
        }
        if (!effectiveRequestedPaths) {
          const singlePath = normalizeRoutePath(new URL(liveUrl).pathname)
          const { report, policy, networkFailure } = await checkLiveUrl(liveUrl, singlePath)
          const sandboxCheck =
            networkFailure?.stage === 'fetch' ? null : await checkSandboxRobots(report.url)
          if (sandboxCheck) {
            report.checks.push(sandboxCheck)
            report.passed = report.checks.every((c) => c.passed)
          }
          const networkFailures = networkFailure ? 1 : 0
          const singlePageRecord = {
            path: singlePath,
            url: report.url,
            status: report.status_code,
            status_code: report.status_code,
            ok: report.passed,
            passed: report.passed,
            ...(networkFailure
              ? {
                  stage: networkFailure.stage,
                  error_category: networkFailure.error_category,
                  retryable: networkFailure.retryable,
                  cause: networkFailure.cause,
                }
              : {}),
            checks: report.checks,
            metrics: report.metrics,
          }
          const payload = {
            ...report,
            network_failures: networkFailures,
            ...(networkFailure
              ? {
                  status: report.status_code,
                  ok: false,
                  stage: networkFailure.stage,
                  error_category: networkFailure.error_category,
                  retryable: networkFailure.retryable,
                  cause: networkFailure.cause,
                  pages: [singlePageRecord],
                }
              : {}),
            ...(resolvedProjectId ? { project_id: resolvedProjectId } : {}),
            ...(inferredTargetEnv ? { inferred_env: inferredTargetEnv } : {}),
            ...serveDistFields,
            resolved_from: resolvedFrom,
            robots_policy: policy,
          }
          if (!report.passed) {
            if (networkFailure) {
              return errorResult(
                QA_SMOKE_SPEC.id,
                new CliExecutionError({
                  code: 'SMOKE_NETWORK_FAILED',
                  category: 'network',
                  reason: `qa smoke network error on ${report.url} (stage=${networkFailure.stage}): ${networkFailure.cause}`,
                  exitCode: EXIT_CODES.EXECUTION_FAILED,
                  retryable: true,
                  hint: 'Check network connectivity or target server availability and retry `qa smoke`.',
                  data: payload,
                  verdict: 'failed',
                }),
                { notices: serveNotices },
              )
            }
            return gateFailedResult(
              QA_SMOKE_SPEC.id,
              payload,
              `qa smoke failed (${report.checks.filter((c) => !c.passed).length} check(s) failed).`,
              'QA_SMOKE_FAILED',
            )
          }
          return okResult(QA_SMOKE_SPEC.id, payload, { verdict: 'passed', notices: serveNotices })
        }

        // Multi-page concurrent smoke check (max 4 at a time)
        const baseOrigin = new URL(liveUrl).origin
        const pageEntries = await mapWithConcurrency(effectiveRequestedPaths, 4, async (relPath) => {
          const fullUrl = new URL(relPath, baseOrigin).toString()
          const { report, policy, networkFailure } = await checkLiveUrl(fullUrl, relPath)
          return { path: relPath, report, policy, networkFailure }
        })

        const sandboxCheck = await checkSandboxRobots(baseOrigin)
        const pages = pageEntries.map(({ path, report, networkFailure }) => ({
          path,
          url: report.url,
          status: report.status_code,
          status_code: report.status_code,
          ok: report.passed,
          passed: report.passed,
          ...(networkFailure
            ? {
                stage: networkFailure.stage,
                error_category: networkFailure.error_category,
                retryable: networkFailure.retryable,
                cause: networkFailure.cause,
              }
            : {}),
          checks: report.checks,
          metrics: report.metrics,
        }))

        const flattenedChecks: SeoCheckResult[] = pageEntries.flatMap(({ path, report }) =>
          report.checks.map((c) => ({
            ...c,
            details: { ...(c.details ?? {}), path },
          })),
        )
        if (sandboxCheck) {
          flattenedChecks.push(sandboxCheck)
        }

        const rootEntry = pageEntries[0]!
        const failedPages = pages.filter((p) => !p.passed).length
        const networkFailedEntries = pageEntries.filter((e) => Boolean(e.networkFailure))
        const networkFailures = networkFailedEntries.length
        const allPassed = failedPages === 0 && (sandboxCheck ? sandboxCheck.passed : true)

        const payload = {
          url: rootEntry.report.url,
          status_code: rootEntry.report.status_code,
          passed: allPassed,
          ...(resolvedProjectId ? { project_id: resolvedProjectId } : {}),
          ...(inferredTargetEnv ? { inferred_env: inferredTargetEnv } : {}),
          ...serveDistFields,
          total_pages: pages.length,
          failed_pages: failedPages,
          network_failures: networkFailures,
          ...(sitemapInfo
            ? {
                sitemap_url: sitemapInfo.sitemapUrl,
                sitemap_discovered_count: sitemapInfo.discoveredCount,
              }
            : {}),
          pages,
          ...(allPagesFlag || skippedNonHtmlPaths.length > 0
            ? { skipped_non_html_paths: skippedNonHtmlPaths }
            : {}),
          ...(skippedDynamicPaths.length > 0
            ? { skipped_dynamic_paths: skippedDynamicPaths }
            : {}),
          checks: flattenedChecks,
          metrics: rootEntry.report.metrics,
          resolved_from: resolvedFrom,
          robots_policy: rootEntry.policy,
        }

        if (!allPassed) {
          if (networkFailures > 0) {
            const netSummary = networkFailedEntries
              .slice(0, 3)
              .map((e) => `${e.path} (${e.networkFailure!.stage}: ${e.networkFailure!.cause})`)
              .join('; ')
            return errorResult(
              QA_SMOKE_SPEC.id,
              new CliExecutionError({
                code: 'SMOKE_NETWORK_FAILED',
                category: 'network',
                reason: `qa smoke failed (${failedPages}/${pages.length} page(s) failed; ${networkFailures} network failure(s): ${netSummary}).`,
                exitCode: EXIT_CODES.EXECUTION_FAILED,
                retryable: true,
                hint: 'Check network connectivity or target server availability and retry `qa smoke`.',
                data: payload,
                verdict: 'failed',
              }),
              { notices: serveNotices },
            )
          }
          return gateFailedResult(
            QA_SMOKE_SPEC.id,
            payload,
            `qa smoke failed (${failedPages}/${pages.length} page(s) failed).`,
            'QA_SMOKE_FAILED',
          )
        }
        return okResult(QA_SMOKE_SPEC.id, payload, { verdict: 'passed', notices: serveNotices })
      }

      if (serveFlag && !urlArg) {
        const serveBuildInfo = ensureFreshDistForServe(dir, { noBuild: noBuildFlag })
        return withEphemeralLocalServer(dir, (baseUrl) =>
          runSmokeCheck(baseUrl, targetEnv ?? 'local', serveBuildInfo),
        )
      }
      return runSmokeCheck(urlArg, targetEnv)
    },
    { service: 'qa', owner: 'builtin' },
  )

  registry.register(
    QA_WALKTHROUGH_SPEC,
    async (ctx) => {
      const dir = resolveQaProjectDir(ctx)
      const affectedBy = getStringFlag(ctx.flags, 'affected-by')
      const explicitUrlArg = getStringFlag(ctx.flags, 'url')
      const appFlag = getStringFlag(ctx.flags, 'project') ?? ctx.project
      const browserFlag = getBooleanFlag(ctx.flags, 'browser')
      const allPagesFlag = getBooleanFlag(ctx.flags, 'all-pages')
      const sampleDynamicFlag = getBooleanFlag(ctx.flags, 'sample-dynamic')
      const keyPagesFlag = getBooleanFlag(ctx.flags, 'key-pages')
      const routesFlagProvided =
        ctx.flags.routes !== undefined ||
        ctx.flags.route !== undefined ||
        ctx.flags.paths !== undefined ||
        ctx.flags.path !== undefined
      const parsedRoutes = parseWalkthroughRoutes([
        ...getArrayFlag(ctx.flags, 'routes'),
        ...getArrayFlag(ctx.flags, 'route'),
        ...getArrayFlag(ctx.flags, 'paths'),
        ...getArrayFlag(ctx.flags, 'path'),
      ])
      if (routesFlagProvided && parsedRoutes.length === 0) {
        throw new CliExecutionError({
          code: 'INVALID_ROUTES',
          category: 'args',
          reason: '--routes / --paths requires at least one non-empty route path (e.g. --paths /copilot,/pricing).',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const selectedRoutes = parsedRoutes.length > 0 ? parsedRoutes : undefined
      const serveFlag = getBooleanFlag(ctx.flags, 'serve')
      const skipBusinessJourneyFlag = getBooleanFlag(ctx.flags, 'skip-business-journey')
      const skipMcpProbeFlag = getBooleanFlag(ctx.flags, 'skip-mcp-probe')
      const skipZeroJsFlag = getBooleanFlag(ctx.flags, 'skip-zero-js')
      const authCookieFlag = getStringFlag(ctx.flags, 'auth-cookie')?.trim() || undefined
      const authSessionFlag = getBooleanFlag(ctx.flags, 'auth-session')
      const noBuildFlag = getBooleanFlag(ctx.flags, 'no-build')
      const resolvedEnvUrl =
        !explicitUrlArg && !serveFlag && (ctx.env === 'sandbox' || ctx.env === 'production')
          ? resolveSmokeTargetUrl(dir, ctx.env, appFlag)
          : undefined
      const urlArg = explicitUrlArg ?? resolvedEnvUrl?.url
      const screenshotDirArg = getStringFlag(ctx.flags, 'screenshot-dir')
      const screenshotsDirArg = getStringFlag(ctx.flags, 'screenshots-dir')
      const viewportArg = getStringFlag(ctx.flags, 'viewport')
      const beforeClicks = parseBeforeClickSelectors(getArrayFlag(ctx.flags, 'before-click'))
      const beforeWaitMs = parseBeforeWaitMs(getStringFlag(ctx.flags, 'before-wait-ms'))

      const journey = getStringFlag(ctx.flags, 'journey')
      const isYamlJourneyFilter = Boolean(
        journey &&
          (journey.endsWith('.yaml') ||
            journey.endsWith('.yml') ||
            (!journey.includes('/') && !journey.endsWith('.mjs') && existsSync(resolve(dir, '.aisaas', 'journeys', `${journey}.yaml`)))),
      )
      const isBusinessScriptJourney = ctx.flags.journey !== undefined && !isYamlJourneyFilter
      const parsedJourneyUrl = urlArg ? new URL(urlArg) : null
      const isLocalJourneyHost = Boolean(
        parsedJourneyUrl && ['localhost', '127.0.0.1', '[::1]'].includes(parsedJourneyUrl.hostname),
      )
      const isSandboxJourneyHost = Boolean(
        ctx.env === 'sandbox' &&
          parsedJourneyUrl &&
          parsedJourneyUrl.hostname.endsWith('.workers.dev') &&
          /(?:^|-)sandbox(?:\.|$)/i.test(parsedJourneyUrl.hostname),
      )
      if (
        isBusinessScriptJourney &&
        (!journey ||
          !browserFlag ||
          (!urlArg && !serveFlag) ||
          (urlArg && !isLocalJourneyHost && !isSandboxJourneyHost) ||
          (ctx.env && ctx.env !== 'local' && !isSandboxJourneyHost))
      ) {
        throw new CliExecutionError({
          code: 'INVALID_JOURNEY_TARGET',
          category: 'args',
          reason:
            '--journey tests/business.mjs requires --browser and a local --url (or --serve), or --env sandbox with a *-sandbox.*.workers.dev URL.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      if (browserFlag && !urlArg && !serveFlag) {
        throw new CliExecutionError({
          code: 'MISSING_WALKTHROUGH_URL',
          category: 'args',
          reason: 'qa walkthrough --browser requires --url <url> or --serve.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const viewport = viewportArg ? parseViewport(viewportArg) : { ...DEFAULT_DESKTOP_VIEWPORT }

      const headGraph = compileAppGraph(dir)
      let affectedNodeIds: string[] = headGraph.nodes.map((n) => n.id)

      if (affectedBy) {
        let baseGraph
        if (affectedBy === 'latest' || affectedBy === 'remote') {
          const remoteEnv = ctx.env ?? 'production'
          const projectOverride = getStringFlag(ctx.flags, 'project') ?? ctx.project ?? headGraph.project_id
          baseGraph = await fetchLatestGraphFromDashboard(projectOverride, remoteEnv, { projectDir: dir })
          if (!baseGraph) {
            throw new CliExecutionError({
              code: 'AFFECTED_BY_NOT_FOUND',
              category: 'remote',
              reason: `Could not fetch latest baseline AppGraph for "${projectOverride}" (${remoteEnv}) from AISaaS Console.`,
              exitCode: EXIT_CODES.INVALID_ARGS,
              hint: `Push an initial baseline first via \`aisaaskit project graph push --env ${remoteEnv}\` or pass a local base-graph.json path.`,
            })
          }
        } else {
          const basePath = resolve(ctx.cwd, affectedBy)
          if (!existsSync(basePath)) {
            throw new CliExecutionError({
              code: 'AFFECTED_BY_NOT_FOUND',
              category: 'args',
              reason: `--affected-by path "${affectedBy}" not found.`,
              exitCode: EXIT_CODES.INVALID_ARGS,
            })
          }
          baseGraph = AppGraphSchema.parse(JSON.parse(readFileSync(basePath, 'utf8')))
        }
        const diff = diffAppGraphs(baseGraph, headGraph)
        affectedNodeIds = diff.affected_node_ids
      }

      // Discover journeys under .aisaas/journeys/
      const journeysDir = resolve(dir, '.aisaas', 'journeys')
      const journeys: Array<{
        id: string
        target_nodes: string[]
        status: 'passed' | 'failed' | 'skipped'
        detail: string
        steps?: YamlJourneyStepResult[]
        exit_code?: number | null
        stderr_tail?: string
        stdout_tail?: string
      }> = []
      const executableYamlJourneys: Array<{
        id: string
        targetNodes: string[]
        steps: unknown
      }> = []
      const hasLiveTarget = Boolean(urlArg || serveFlag)
      if (existsSync(journeysDir)) {
        for (const f of readdirSync(journeysDir).filter((x) => x.endsWith('.yaml') || x.endsWith('.yml')).sort()) {
          const parsed = parseYaml(readFileSync(join(journeysDir, f), 'utf8'))
          const jId = String(parsed.id ?? f.replace(/\.(yaml|yml)$/, ''))
          if (isYamlJourneyFilter && journey) {
            const stem = f.replace(/\.(yaml|yml)$/, '')
            const matchesYaml =
              jId === journey ||
              f === journey ||
              stem === journey ||
              resolve(dir, journey) === resolve(journeysDir, f)
            if (!matchesYaml) continue
          }
          const targetNodes = Array.isArray(parsed.graph_node_ids)
            ? parsed.graph_node_ids.map(String)
            : ['page:/']
          const inScope = !affectedBy || targetNodes.some((id) => affectedNodeIds.includes(id))
          if (!inScope) {
            journeys.push({ id: jId, target_nodes: targetNodes, status: 'skipped', detail: 'Not affected by diff' })
            continue
          }
          // Static AppGraph node verification
          const missingNodes = targetNodes.filter((id) => !headGraph.nodes.some((n) => n.id === id))
          if (missingNodes.length > 0) {
            journeys.push({
              id: jId,
              target_nodes: targetNodes,
              status: 'failed',
              detail: `Missing graph nodes: ${missingNodes.join(', ')}`,
            })
          } else if (hasLiveTarget && (!selectedRoutes || isYamlJourneyFilter)) {
            executableYamlJourneys.push({
              id: jId,
              targetNodes,
              steps: parsed.steps,
            })
          } else if (hasLiveTarget && selectedRoutes) {
            journeys.push({
              id: jId,
              target_nodes: targetNodes,
              status: 'passed',
              detail: 'AppGraph nodes verified (live step execution skipped due to --routes scope)',
            })
          } else {
            journeys.push({
              id: jId,
              target_nodes: targetNodes,
              status: 'passed',
              detail: 'AppGraph nodes verified (static-only; pass --serve or --url to execute steps)',
            })
          }
        }
      }

      // Include SEO/GEO static verification unless --url is passed without --dir outside an AISaaS project
      const explicitDirProvided = Boolean(
        getStringFlag(ctx.flags, 'dir') ||
          ctx.project ||
          getStringFlag(ctx.flags, 'project'),
      )
      const hasLocalProjectMarkers =
        existsSync(resolve(dir, 'aisaas.config.ts')) ||
        existsSync(resolve(dir, 'wrangler.jsonc')) ||
        existsSync(resolve(dir, 'wrangler.toml')) ||
        existsSync(resolve(dir, 'wrangler.json')) ||
        existsSync(resolve(dir, 'package.json'))
      const skipLocalStaticGuard = Boolean(
        urlArg && !explicitDirProvided && !hasLocalProjectMarkers,
      )
      if (skipLocalStaticGuard) {
        journeys.push({
          id: 'seo-geo-static-guard',
          target_nodes: ['page:/'],
          status: 'skipped',
          detail:
            'Skipped local static SEO/GEO guard (--url passed without --dir outside an AISaaS project directory)',
        })
      } else {
        const seoAudit = auditProjectSeoGeo(dir)
        const failedSeoIds = seoAudit.checks.filter((c) => !c.passed).map((c) => c.id)
        journeys.push({
          id: 'seo-geo-static-guard',
          target_nodes: ['page:/'],
          status: seoAudit.passed ? 'passed' : 'failed',
          detail: seoAudit.passed
            ? `All ${seoAudit.total} SEO/GEO static guards passed`
            : `${seoAudit.failed_count} SEO/GEO guard(s) failed (${failedSeoIds.join(', ')})`,
        })
      }

      const evidenceRefs = [`graph:${headGraph.graph_digest.slice(0, 12)}`]
      let browserEvidence: PlaywrightWalkthroughResult | undefined
      let machineEndpointChecks: MachineEndpointCheckResult[] | undefined
      let mcpProbeReport: McpComplianceReport | undefined
      let effectiveAuthCookieUsed: string | undefined
      const declaredCapabilities = detectDeclaredProjectCapabilities(dir)
      const classifiedAllPages =
        !selectedRoutes && (allPagesFlag || sampleDynamicFlag)
          ? classifyAppGraphPages(dir, headGraph)
          : undefined
      let sampledDynamicResult: SampleDynamicPagesResult | undefined

      const runLiveChecks = async (effectiveBaseUrl: string, ephemeralAuthCookie?: string) => {
        const effectiveAuthCookie = authCookieFlag ?? ephemeralAuthCookie
        if (effectiveAuthCookie) {
          effectiveAuthCookieUsed = effectiveAuthCookie
        }
        const tagged = new URL(effectiveBaseUrl)
        if (!tagged.searchParams.has('utm_source')) {
          tagged.searchParams.set('utm_source', 'qa')
        }
        if (selectedRoutes) {
          const baseOrigin = tagged.origin
          const smokeResults = await mapWithConcurrency(selectedRoutes, 4, async (relPath) => {
            const routeUrl = new URL(relPath, baseOrigin)
            if (!routeUrl.searchParams.has('utm_source')) {
              routeUrl.searchParams.set('utm_source', 'qa')
            }
            try {
              const res = await fetch(routeUrl.toString(), {
                headers: { 'X-AISaaS-QA': '1' },
                signal: AbortSignal.timeout(15_000),
              })
              const smoke = auditHtmlDocument(await res.text(), {
                url: routeUrl.toString(),
                statusCode: res.status,
                robotsHeader: res.headers.get('x-robots-tag'),
                ...robotsPolicy(routeUrl.toString(), ctx.env ?? (serveFlag ? 'local' : undefined)),
              })
              return { path: relPath, smoke }
            } catch (err) {
              const cause = formatSmokeNetworkCause(err)
              return {
                path: relPath,
                smoke: {
                  url: routeUrl.toString(),
                  status_code: 0,
                  passed: false,
                  checks: [
                    {
                      id: 'smoke.fetch',
                      passed: false,
                      severity: 'error' as const,
                      message: `Network error fetching ${routeUrl.toString()}: ${cause}`,
                    },
                  ],
                  metrics: {
                    title: '',
                    title_length: 0,
                    canonical: null,
                    noindex: false,
                    ssr_word_count: 0,
                    faq_jsonld_count: 0,
                  },
                },
              }
            }
          })
          const allSmokePassed = smokeResults.every((r) => r.smoke.passed)
          const smokeFailures = smokeResults
            .filter((r) => !r.smoke.passed)
            .flatMap((r) =>
              r.smoke.checks.filter((c) => !c.passed).map((c) => `[${r.path}] ${c.message}`),
            )
          journeys.push({
            id: 'live-smoke',
            target_nodes: selectedRoutes.map((r) => `page:${r}`),
            status: allSmokePassed ? 'passed' : 'failed',
            detail: allSmokePassed
              ? `Live smoke passed (${selectedRoutes.length} route(s): ${selectedRoutes.join(', ')})`
              : smokeFailures.join('; '),
          })
        } else {
          try {
            const res = await fetch(tagged.toString(), {
              headers: { 'X-AISaaS-QA': '1' },
              signal: AbortSignal.timeout(15_000),
            })
            const smoke = auditHtmlDocument(await res.text(), {
              url: tagged.toString(),
              statusCode: res.status,
              robotsHeader: res.headers.get('x-robots-tag'),
              ...robotsPolicy(tagged.toString(), ctx.env ?? (serveFlag ? 'local' : undefined)),
            })
            journeys.push({
              id: 'live-smoke',
              target_nodes: ['page:/'],
              status: smoke.passed ? 'passed' : 'failed',
              detail: smoke.passed ? 'Live smoke passed' : smoke.checks.filter((c) => !c.passed).map((c) => c.message).join('; '),
            })
          } catch (err) {
            const cause = formatSmokeNetworkCause(err)
            journeys.push({
              id: 'live-smoke',
              target_nodes: ['page:/'],
              status: 'failed',
              detail: `Network error fetching ${tagged.toString()}: ${cause}`,
            })
          }
        }

        // Execute real YAML journey steps when live base URL is available
        for (const yj of executableYamlJourneys) {
          const execRes = await executeYamlJourneySteps(effectiveBaseUrl, yj.steps)
          journeys.push({
            id: yj.id,
            target_nodes: yj.targetNodes,
            status: execRes.passed ? 'passed' : 'failed',
            detail: execRes.detail,
            ...(execRes.steps.length > 0 ? { steps: execRes.steps } : {}),
          })
        }

        // Non-HTML machine & verification endpoint HTTP 200 checks (redirect: 'manual' catches 307/308 redirects)
        if (!selectedRoutes) {
          const machineEndpoints = discoverMachineAndVerificationEndpoints(dir, headGraph)
          if (machineEndpoints.length > 0) {
            const epReport = await checkMachineAndVerificationEndpoints(effectiveBaseUrl, machineEndpoints)
            machineEndpointChecks = epReport.checks
            journeys.push({
              id: 'machine-endpoints',
              target_nodes: machineEndpoints.map((ep) => `endpoint:${ep}`),
              status: epReport.passed ? 'passed' : 'failed',
              detail: epReport.passed
                ? `All ${epReport.checks.length} machine/verification endpoint(s) returned HTTP 200 (${machineEndpoints.join(', ')})`
                : epReport.failures.join('; '),
            })
          }
        }

        // Auto-run MCP compliance probe when mcp-server capability is declared (opt-out --skip-mcp-probe)
        if (!selectedRoutes && !skipMcpProbeFlag && declaredCapabilities.has('mcp-server')) {
          const mcpEndpointUrl = new URL('/api/mcp', effectiveBaseUrl).toString()
          mcpProbeReport = await runMcpComplianceProbe(mcpEndpointUrl)
          const failedMcpChecks = mcpProbeReport.checks.filter((c) => !c.passed)
          journeys.push({
            id: 'mcp-compliance',
            target_nodes: ['api:/api/mcp'],
            status: mcpProbeReport.passed ? 'passed' : 'failed',
            detail: mcpProbeReport.passed
              ? `MCP compliance probe passed (${mcpProbeReport.checks.length}/${mcpProbeReport.checks.length} checks, ${mcpProbeReport.tools_count} tool(s))`
              : `MCP compliance probe failed (${failedMcpChecks.map((c) => `${c.id}: ${c.message}`).join('; ')})`,
          })
        }

        if (browserFlag) {
          const resolvedScreenshotsDir = screenshotsDirArg ? resolve(ctx.cwd, screenshotsDirArg) : undefined
          const screenshotDir = screenshotDirArg
            ? resolve(ctx.cwd, screenshotDirArg)
            : resolvedScreenshotsDir ?? resolve(dir, '.aisaas', 'walkthrough')
          const keyPages =
            !selectedRoutes && !allPagesFlag && !sampleDynamicFlag && keyPagesFlag
              ? resolveAppPagesForBrowserAudit(dir, headGraph).filter((p) =>
                  p.path === '/' || p.path === '/pricing' || p.path === '/account',
                )
              : undefined
          const autoAuthPages =
            effectiveAuthCookie && !selectedRoutes && !allPagesFlag && !sampleDynamicFlag && !keyPagesFlag
              ? resolveAuthAppGraphPages(dir, headGraph)
                  .filter((p) => p === '/account' || p === '/billing')
                  .map((path): BrowserAuditPageTarget => ({ path, role: 'auth' }))
              : undefined
          let auditPages: BrowserAuditPageTarget[] | undefined
          if (!selectedRoutes && sampleDynamicFlag) {
            const allAuditPages = resolveAppPagesForBrowserAudit(dir, headGraph)
            sampledDynamicResult = sampleDynamicAuditPages(allAuditPages, {
              dynamicPatterns: classifiedAllPages?.dynamic_paths,
            })
            auditPages = sampledDynamicResult.targets
          } else if (!selectedRoutes && allPagesFlag) {
            auditPages = resolveAppPagesForBrowserAudit(dir, headGraph)
          } else if (keyPages && keyPages.length > 0) {
            auditPages = keyPages
          } else if (autoAuthPages && autoAuthPages.length > 0) {
            auditPages = autoAuthPages
          }
          const browserTargetNodes = selectedRoutes
            ? selectedRoutes.map((r) => `page:${r}`)
            : auditPages
              ? auditPages.map((p) => `page:${p.path}`)
              : ['page:/']
          browserEvidence = await runPlaywrightWalkthrough({
            url: effectiveBaseUrl,
            projectDir: dir,
            screenshotDir,
            ...(resolvedScreenshotsDir ? { screenshotsDir: resolvedScreenshotsDir } : {}),
            viewport,
            mobileCheck: true,
            zeroJsCheck: !skipZeroJsFlag,
            ...(effectiveAuthCookie ? { authCookie: effectiveAuthCookie } : {}),
            ...(selectedRoutes ? { routes: selectedRoutes } : { extraPaths: auditPages }),
            ...(beforeClicks.length > 0 ? { beforeClick: beforeClicks, beforeWaitMs } : {}),
          })
          if (!browserEvidence.available) {
            journeys.push({
              id: 'browser-walkthrough',
              target_nodes: browserTargetNodes,
              status: 'skipped',
              detail: `${browserEvidence.reason}: ${browserEvidence.hint}`,
            })
          } else {
            const shotPaths = Array.from(
              new Set([
                ...browserEvidence.screenshots,
                ...(browserEvidence.pages
                  ? browserEvidence.pages.map((p) => p.screenshot_path)
                  : [browserEvidence.screenshot_path]),
              ]),
            )
            for (const sp of shotPaths) {
              evidenceRefs.push(`screenshot:${sp}`)
            }
            const auditedCount = browserEvidence.pages ? browserEvidence.pages.length : 1
            journeys.push({
              id: 'browser-walkthrough',
              target_nodes: browserTargetNodes,
              status: browserEvidence.verdict === 'passed' ? 'passed' : 'failed',
              detail:
                browserEvidence.verdict === 'passed'
                  ? `Headless Chromium passed (${auditedCount} page(s), CLS=${browserEvidence.cls_score}, screenshot=${browserEvidence.screenshot_path})`
                  : `Headless Chromium failed: ${browserEvidence.failures.join('; ')}`,
            })
          }
        }
        const defaultBusinessScriptPath = resolve(dir, 'tests', 'business.mjs')
        const shouldAutoRunBusinessScript = Boolean(
          serveFlag &&
            !journey &&
            !skipBusinessJourneyFlag &&
            !selectedRoutes &&
            existsSync(defaultBusinessScriptPath),
        )
        let businessScriptToRun: string | undefined =
          journey && isBusinessScriptJourney ? journey : undefined

        if (!businessScriptToRun && shouldAutoRunBusinessScript) {
          let scriptSrc = ''
          try {
            scriptSrc = readFileSync(defaultBusinessScriptPath, 'utf8')
          } catch {
            scriptSrc = ''
          }
          const needsPlaywright =
            /(?:from\s+['"]playwright(?:-core)?['"]|require\(\s*['"]playwright(?:-core)?['"]\s*\))/.test(
              scriptSrc,
            )
          if (needsPlaywright) {
            const browserUnavailable = Boolean(browserEvidence && !browserEvidence.available)
            const hasProjectPlaywright = canResolvePlaywrightFromProject(dir)
            const hasChromium = Boolean(
              (browserEvidence?.available && browserEvidence.chromium_path) ||
                detectSystemChromiumPath(),
            )
            if (browserUnavailable || !hasProjectPlaywright || !hasChromium) {
              journeys.push({
                id: 'business',
                target_nodes: [],
                status: 'skipped',
                detail:
                  'Auto-run tests/business.mjs skipped (playwright package or Chromium runtime unavailable in project; pass --skip-business-journey to suppress)',
              })
            } else {
              businessScriptToRun = 'tests/business.mjs'
            }
          } else {
            businessScriptToRun = 'tests/business.mjs'
          }
        }

        if (businessScriptToRun) {
          try {
            const steps = await runBusinessJourney(dir, businessScriptToRun, tagged)
            for (const step of steps) {
              journeys.push({
                id: 'business:' + step.id,
                target_nodes: [],
                status: step.passed ? 'passed' : 'failed',
                detail: businessScriptToRun,
              })
            }
          } catch (err) {
            const e = err as {
              code?: number | string | null
              signal?: string | null
              killed?: boolean
              stderr?: string | Buffer
              stdout?: string | Buffer
              message?: string
            }
            const exitCode = typeof e?.code === 'number' ? e.code : null
            const rawStderr =
              typeof e?.stderr === 'string'
                ? e.stderr
                : Buffer.isBuffer(e?.stderr)
                  ? e.stderr.toString('utf8')
                  : ''
            const rawStdout =
              typeof e?.stdout === 'string'
                ? e.stdout
                : Buffer.isBuffer(e?.stdout)
                  ? e.stdout.toString('utf8')
                  : ''
            const stderrTail = rawStderr.trim().slice(-600).trim()
            const stdoutTail = rawStdout.trim().slice(-400).trim()

            const snippet = extractJourneyFailureSnippet({
              stderr: rawStderr,
              stdout: rawStdout,
              killed: e?.killed,
              signal: e?.signal,
              message: e?.message,
            })
            const baseDetail =
              'Journey failed or returned invalid step evidence. Inspect the trusted tests/*.mjs script locally.'
            const detail = snippet
              ? `${baseDetail} (${exitCode !== null ? `exit ${exitCode}: ` : ''}${snippet})`
              : exitCode !== null
                ? `${baseDetail} (exit ${exitCode})`
                : baseDetail

            journeys.push({
              id: 'business',
              target_nodes: [],
              status: 'failed',
              detail,
              exit_code: exitCode,
              stderr_tail: stderrTail,
              stdout_tail: stdoutTail,
            })
          }
        }
      }

      let serveBuildInfo: ServeDistFreshnessResult | undefined
      if (urlArg) {
        await runLiveChecks(urlArg)
      } else if (serveFlag) {
        serveBuildInfo = ensureFreshDistForServe(dir, { noBuild: noBuildFlag })
        await withEphemeralLocalServer(
          dir,
          (baseUrl, meta) => runLiveChecks(baseUrl, meta?.authCookie),
          { seedAuthSession: authSessionFlag && !authCookieFlag },
        )
      }

      const required = journeys.filter((j) => j.status !== 'skipped').length
      const passed = journeys.filter((j) => j.status === 'passed').length
      const failed = journeys.filter((j) => j.status === 'failed').length
      const skipped = journeys.filter((j) => j.status === 'skipped').length
      const notices = serveBuildInfo?.warning ? [serveBuildInfo.warning] : []
      const beforeClickActions =
        browserEvidence?.available && browserEvidence.before_click_actions
          ? browserEvidence.before_click_actions
          : undefined
      const beforeClickSummary =
        beforeClickActions !== undefined
          ? (browserEvidence?.available && browserEvidence.before_click_summary
              ? browserEvidence.before_click_summary
              : summarizeBeforeClickActions(beforeClicks, beforeClickActions))
          : undefined
      if (beforeClickActions) {
        for (const action of beforeClickActions) {
          if (!action.clicked) {
            notices.push(
              `before-click selector "${action.selector}" not clicked on ${action.route}: ${action.reason ?? 'element not visible'}`,
            )
          }
        }
      }

      const visualLayoutChecks =
        browserEvidence?.available &&
        Array.isArray(browserEvidence.visual_layout_checks) &&
        browserEvidence.visual_layout_checks.length > 0
          ? browserEvidence.visual_layout_checks
          : undefined

      const structuredFindings =
        browserEvidence?.available && Array.isArray(browserEvidence.findings)
          ? browserEvidence.findings
          : []

      const payload = {
        dir,
        targeted: Boolean(affectedBy),
        affected_node_ids: affectedNodeIds,
        ...(selectedRoutes ? { selected_routes: selectedRoutes } : {}),
        required,
        passed,
        failed,
        skipped,
        finding_ids: structuredFindings.map((f) => `${f.code}:${f.path}`),
        ...(structuredFindings.length > 0 ? { findings: structuredFindings } : {}),
        evidence_refs: evidenceRefs,
        r2_artifact_refs: [] as string[],
        journeys,
        ...(browserEvidence ? { browser_evidence: browserEvidence } : {}),
        ...(visualLayoutChecks ? { visual_layout_checks: visualLayoutChecks, checks: visualLayoutChecks } : {}),
        ...(machineEndpointChecks ? { machine_endpoint_checks: machineEndpointChecks } : {}),
        ...(mcpProbeReport ? { mcp_probe: mcpProbeReport } : {}),
        ...(effectiveAuthCookieUsed ? { authenticated: true } : {}),
        ...(beforeClickActions ? { before_click_actions: beforeClickActions } : {}),
        ...(beforeClickSummary ? { before_click_summary: beforeClickSummary } : {}),
        ...(classifiedAllPages
          ? {
              skipped_non_html_paths: classifiedAllPages.non_html_paths,
              ...(classifiedAllPages.dynamic_paths.length > 0
                ? { skipped_dynamic_paths: classifiedAllPages.dynamic_paths }
                : {}),
            }
          : {}),
        ...(sampledDynamicResult
          ? {
              sampled_dynamic: true,
              sampled_dynamic_patterns: sampledDynamicResult.groups,
              omitted_dynamic_sample_paths: sampledDynamicResult.omitted_paths,
            }
          : {}),
        ...(serveBuildInfo?.stale_dist_detected
          ? {
              stale_dist_detected: true,
              rebuilt_stale_dist: serveBuildInfo.rebuilt_stale_dist,
              stale_files_sample: serveBuildInfo.stale_files_sample,
              ...(serveBuildInfo.warning ? { stale_dist_warning: serveBuildInfo.warning } : {}),
            }
          : {}),
      }

      // Best-effort automatic R2 upload of priority screenshots (up to 8, desktop + mobile interleaved)
      // + walkthrough summary JSON when remote Control Plane Dashboard credentials are resolved. Never throws.
      const walkthroughEnv: TargetEnv = ctx.env ?? 'local'
      const controlCreds = resolveWalkthroughControlCredentials(walkthroughEnv)
      if (controlCreds.dashboardUrl && controlCreds.token) {
        const walkthroughProjectId = appFlag ?? headGraph.project_id
        const priorityScreenshots = selectPriorityWalkthroughScreenshots(browserEvidence, 8)
        const shouldUpload = priorityScreenshots.length > 0 || journeys.length > 0
        if (shouldUpload) {
          const uploadTasks = priorityScreenshots.map((filePath) =>
            uploadLocalFileArtifact({
              filePath,
              dashboardUrl: controlCreds.dashboardUrl,
              token: controlCreds.token,
              projectId: walkthroughProjectId,
              env: walkthroughEnv,
              kind: 'walkthrough_screenshot',
            }),
          )

          const summaryDoc = {
            project_id: walkthroughProjectId,
            env: walkthroughEnv,
            targeted: payload.targeted,
            affected_node_ids: payload.affected_node_ids,
            ...(selectedRoutes ? { selected_routes: selectedRoutes } : {}),
            required: payload.required,
            passed: payload.passed,
            failed: payload.failed,
            skipped: payload.skipped,
            journeys: payload.journeys,
            evidence_refs: [...evidenceRefs],
            ...(browserEvidence ? { browser_evidence: browserEvidence } : {}),
            ...(visualLayoutChecks ? { visual_layout_checks: visualLayoutChecks } : {}),
            ...(beforeClickSummary ? { before_click_summary: beforeClickSummary } : {}),
            created_at: new Date().toISOString(),
          }
          uploadTasks.push(
            uploadArtifactToDashboard({
              dashboardUrl: controlCreds.dashboardUrl,
              token: controlCreds.token,
              projectId: walkthroughProjectId,
              env: walkthroughEnv,
              kind: 'raw_log',
              filename: `walkthrough-summary-${Date.now()}.json`,
              contentType: 'application/json',
              content: JSON.stringify(summaryDoc, null, 2),
            }),
          )

          const uploadResults = await Promise.all(uploadTasks)
          for (const uploadRes of uploadResults) {
            if (uploadRes.ok) {
              if (!payload.r2_artifact_refs.includes(uploadRes.ref)) {
                payload.r2_artifact_refs.push(uploadRes.ref)
              }
              if (!evidenceRefs.includes(uploadRes.ref)) {
                evidenceRefs.push(uploadRes.ref)
              }
            }
          }
        }
      }

      const missingBrowserEvidence = Boolean(browserFlag && browserEvidence && !browserEvidence.available)
      if (failed || (journey && missingBrowserEvidence)) {
        const auditedPages =
          browserEvidence && browserEvidence.available && Array.isArray(browserEvidence.pages)
            ? browserEvidence.pages
            : []
        const failingPaths = Array.from(
          new Set([
            ...auditedPages
              .filter((p) => p.verdict === 'failed' || p.failures.length > 0)
              .map((p) => p.path),
            ...structuredFindings.map((f) => f.path).filter(Boolean),
          ]),
        )
        const targetFlag = serveFlag
          ? '--serve'
          : urlArg
            ? `--url ${urlArg}`
            : ''
        const rerunCommand =
          failingPaths.length > 0
            ? [
                'aisaaskit qa walkthrough',
                `--dir ${dir}`,
                targetFlag,
                browserFlag ? '--browser' : '',
                `--paths ${failingPaths.join(',')}`,
                '--json',
              ]
                .filter(Boolean)
                .join(' ')
            : undefined
        const failedPayload = rerunCommand ? { ...payload, rerun_command: rerunCommand } : payload
        const failureReason = formatWalkthroughFailureReason({
          journeys,
          missingBrowserEvidence,
          browserEvidence,
        })
        return gateFailedResult(
          QA_WALKTHROUGH_SPEC.id,
          failedPayload,
          failureReason,
          'WALKTHROUGH_FAILED',
          rerunCommand ? `Fast targeted re-check: ${rerunCommand}` : undefined,
        )
      }
      return okResult(QA_WALKTHROUGH_SPEC.id, payload, {
        verdict: required === 0 || missingBrowserEvidence ? 'inconclusive' : 'passed',
        notices,
      })
    },
    { service: 'qa', owner: 'builtin' },
  )

  registry.register(
    QA_SEO_SPEC,
    async (ctx) => {
      const explicitUrlFlag = getStringFlag(ctx.flags, 'url')?.trim()
      const firstPositional = ctx.positionals[0]?.trim()
      const positionalIsUrl = Boolean(
        !explicitUrlFlag && firstPositional && /^https?:\/\//i.test(firstPositional),
      )
      const liveUrlFlag = explicitUrlFlag || (positionalIsUrl ? firstPositional : undefined)
      if (liveUrlFlag) {
        let parsedUrl: URL
        try {
          parsedUrl = new URL(liveUrlFlag)
        } catch {
          throw new CliExecutionError({
            code: 'INVALID_URL',
            category: 'args',
            reason: `Invalid --url "${liveUrlFlag}".`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        const origin = parsedUrl.origin
        const headers = { 'X-AISaaS-QA': '1', 'User-Agent': 'aisaaskit-seo-audit/1.0' }
        const fetchTextSafe = async (target: string): Promise<{ status: number; text: string | null; robotsHeader: string | null }> => {
          try {
            const res = await fetch(target, { headers, signal: AbortSignal.timeout(10_000) })
            const txt = await res.text()
            return {
              status: res.status,
              text: res.ok ? txt : null,
              robotsHeader: res.headers.get('x-robots-tag'),
            }
          } catch {
            return { status: 0, text: null, robotsHeader: null }
          }
        }

        const projectDirCandidate = resolveQaProjectDir(
          ctx,
          positionalIsUrl ? undefined : ctx.positionals[0],
        )
        const explicitEnv = ctx.env ?? getStringFlag(ctx.flags, 'env')
        const inferredEnv = inferSmokeTargetEnvFromUrl(
          parsedUrl.toString(),
          existsSync(projectDirCandidate) ? projectDirCandidate : undefined,
        )
        const effectiveEnv = explicitEnv ?? inferredEnv
        const explicitAllowNoindex =
          ctx.flags['allow-noindex'] !== undefined
            ? getBooleanFlag(ctx.flags, 'allow-noindex')
            : undefined

        const [pageRes, robotsRes, llmsRes, sitemapRes] = await Promise.all([
          fetchTextSafe(parsedUrl.toString()),
          fetchTextSafe(`${origin}/robots.txt`),
          fetchTextSafe(`${origin}/llms.txt`),
          fetchTextSafe(`${origin}/sitemap.xml`),
        ])
        const htmlReport = auditHtmlDocument(pageRes.text ?? '', {
          url: parsedUrl.toString(),
          statusCode: pageRes.status,
          robotsHeader: pageRes.robotsHeader,
          robotsTxt: robotsRes.text,
          llmsTxt: llmsRes.text,
          sitemapXml: sitemapRes.text,
          ...robotsPolicy(parsedUrl.toString(), effectiveEnv, explicitAllowNoindex),
        })
        const passedCount = htmlReport.checks.filter((c) => c.passed).length
        const failedCount = htmlReport.checks.length - passedCount
        const livePayload = {
          mode: 'live_url',
          url: parsedUrl.toString(),
          status_code: pageRes.status,
          passed: failedCount === 0,
          total: htmlReport.checks.length,
          passed_count: passedCount,
          failed_count: failedCount,
          metrics: htmlReport.metrics,
          checks: htmlReport.checks,
        }
        const notices = htmlReport.checks
          .filter((c) => c.severity === 'warning')
          .map((c) => c.message)
        if (!livePayload.passed) {
          return gateFailedResult(
            QA_SEO_SPEC.id,
            livePayload,
            `Live SEO/GEO audit failed (${failedCount}/${livePayload.total} checks failed).`,
            'SEO_GEO_AUDIT_FAILED',
          )
        }
        return okResult(QA_SEO_SPEC.id, livePayload, { verdict: 'passed', notices })
      }

      const targetDir = resolveQaProjectDir(ctx, ctx.positionals[0])
      if (!existsSync(targetDir)) {
        throw new CliExecutionError({
          code: 'DIR_NOT_FOUND',
          category: 'args',
          reason: `Directory "${targetDir}" does not exist.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const report = auditProjectSeoGeo(targetDir)
      const ogImageCheck = evaluateOgImageCheck(targetDir)
      const checks = [...report.checks, ogImageCheck]
      const passedCount = checks.filter((c) => c.passed).length
      const failedCount = checks.length - passedCount
      const enrichedReport = {
        ...report,
        checks,
        total: checks.length,
        passed_count: passedCount,
        failed_count: failedCount,
        passed: failedCount === 0,
      }
      const notices = checks
        .filter((c) => c.severity === 'warning')
        .map((c) => c.message)

      if (!enrichedReport.passed) {
        return gateFailedResult(
          QA_SEO_SPEC.id,
          enrichedReport,
          `SEO/GEO audit failed (${enrichedReport.failed_count}/${enrichedReport.total} checks failed).`,
          'SEO_GEO_AUDIT_FAILED',
        )
      }
      return okResult(QA_SEO_SPEC.id, enrichedReport, { verdict: 'passed', notices })
    },
    { service: 'qa', owner: 'builtin' },
  )

  registry.register(
    QA_MCP_SPEC,
    async (ctx) => {
      let endpointUrl = getStringFlag(ctx.flags, 'url')?.trim()
      const appId = ctx.project ?? getStringFlag(ctx.flags, 'project')
      if (!endpointUrl && appId) {
        const linkedDomain = getLinkedApp(appId)?.domain
        if (linkedDomain && linkedDomain.trim()) {
          const cleanHost = linkedDomain.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
          endpointUrl = `https://${cleanHost}/api/mcp`
        }
      }
      if (!endpointUrl) {
        throw new CliExecutionError({
          code: 'MISSING_MCP_URL',
          category: 'args',
          reason: 'qa mcp requires --url <endpoint> or --project <id> with a linked domain.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit qa mcp --url https://adpulse.app/api/mcp --json',
        })
      }
      const tool = getStringFlag(ctx.flags, 'tool')?.trim()
      const skipAuthProbe = getBooleanFlag(ctx.flags, 'skip-auth-probe')
      const registrySlug = getStringFlag(ctx.flags, 'registry-slug')?.trim()
      const report = await runMcpComplianceProbe(endpointUrl, {
        tool,
        skipAuthProbe,
        registrySlug,
      })
      if (!report.passed) {
        const failedCount = report.checks.filter((c) => !c.passed).length
        return gateFailedResult(
          QA_MCP_SPEC.id,
          report,
          `qa mcp failed (${failedCount}/${report.checks.length} compliance check(s) failed).`,
          'QA_MCP_FAILED',
        )
      }
      return okResult(QA_MCP_SPEC.id, report, { verdict: 'passed' })
    },
    { service: 'qa', owner: 'builtin' },
  )

  registry.register(
    QA_PRICING_PARITY_SPEC,
    async (ctx) => {
      let rawOrigin = getStringFlag(ctx.flags, 'url')?.trim()
      const appId = ctx.project ?? getStringFlag(ctx.flags, 'project')
      if (!rawOrigin && appId) {
        const linkedDomain = getLinkedApp(appId)?.domain
        if (linkedDomain && linkedDomain.trim()) {
          const cleanHost = linkedDomain.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
          rawOrigin = `https://${cleanHost}`
        }
      }
      if (!rawOrigin) {
        throw new CliExecutionError({
          code: 'MISSING_ORIGIN',
          category: 'args',
          reason: 'qa pricing-parity requires --url <origin> or --project <id> with a linked domain.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit qa pricing-parity --project adpulse --json',
        })
      }
      const origin = rawOrigin.replace(/\/+$/, '')
      const rawPages = getStringFlag(ctx.flags, 'pages')?.trim() || '/pricing,/developers,/extension'
      const paths = rawPages
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => (p.startsWith('/') ? p : `/${p}`))

      const fetched = await Promise.all(
        paths.map(async (p) => {
          const taggedUrl = new URL(p, `${origin}/`)
          if (!taggedUrl.searchParams.has('utm_source')) {
            taggedUrl.searchParams.set('utm_source', 'qa')
          }
          const url = taggedUrl.toString()
          try {
            const res = await fetch(url, {
              headers: {
                'X-AISaaS-QA': '1',
                'User-Agent': 'aisaaskit-qa-pricing-parity/1.0',
              },
            })
            const html = await res.text()
            return { path: p, url, status_code: res.status, html }
          } catch {
            return { path: p, url, status_code: 0, html: '' }
          }
        }),
      )

      const report = analyzePricingParity(origin, fetched)
      if (!report.passed) {
        return gateFailedResult(
          QA_PRICING_PARITY_SPEC.id,
          report,
          report.summary,
          'QA_PRICING_PARITY_FAILED',
        )
      }
      return okResult(QA_PRICING_PARITY_SPEC.id, report, { verdict: 'passed' })
    },
    { service: 'qa', owner: 'builtin' },
  )
}
