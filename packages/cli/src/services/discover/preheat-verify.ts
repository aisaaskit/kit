import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  CliExecutionError,
  gateFailedResult,
  okResult,
  type CommandResult,
} from '../../core/envelope.js'
import type { CommandContext } from '../../core/registry.js'
import {
  QA_ISOLATION_HEADERS,
  scanMediaArtifactLeaks,
  type MediaLeakFinding,
  type MediaLeakScanResult,
} from '../growth/promote/media.js'
import { resolveFallbackChromiumPath } from '../project/business-journey.js'
import {
  assertSafePublicHttpUrl,
  decodeHtmlEntities,
  fetchSafePublicUrl,
  USER_AGENT,
} from './shared.js'
import type { FetchLike } from './types.js'

export const PREHEAT_HANDOFF_SCHEMA_VERSION = 'preheat-handoff.v1' as const
export const DEFAULT_PREHEAT_BASE_URL = 'https://aisaaskit.app'
export const DEFAULT_PREHEAT_TIMEOUT_MS = 15_000
export const PREHEAT_OVERFLOW_TOLERANCE_PX = 2

export const PREHEAT_DESKTOP_VIEWPORT = {
  width: 1440,
  height: 900,
} as const

export const PREHEAT_MOBILE_VIEWPORT = {
  width: 390,
  height: 844,
} as const

export type PreheatAspectRatio = '9:16' | '16:9'

export interface PreheatDemoSlide {
  label: string
  before_text: string
  after_text: string
}

export interface PreheatVideoSeed {
  target_languages: string[]
  aspect_ratio: PreheatAspectRatio
  duration_sec_range: [number, number]
  capture_target_url: string
  hook_variants: string[]
  demo_slides: PreheatDemoSlide[]
  key_numbers: string[]
  boundary_disclaimer: string
  cta_line: string
}

export interface PreheatViewportInteractionResult {
  checked: boolean
  viewport: { width: number; height: number }
  overflow_x_px: number | null
  overflow_ok: boolean
  interactive_detected: boolean
  interaction_kind:
    | 'sample_click'
    | 'invalid_email_validation'
    | 'cta_click'
    | 'none'
    | 'skipped'
  before_state: string | null
  after_state: string | null
  state_changed: boolean
  visible_validation_error?: boolean
  screenshot_before_path?: string | null
  screenshot_after_path?: string | null
  screenshot_path?: string | null
  passed: boolean
  error?: string | null
}

export interface PreheatLeadVerificationResult {
  checked: boolean
  test_email: string | null
  qa_isolated: boolean
  qa_headers_sent: Record<string, string>
  submitted_url: string | null
  http_status: number | null
  confirmation_visible: boolean
  confirmation_text: string | null
  passed: boolean
  skipped?: boolean
  error?: string | null
}

export interface PreheatVerificationSummary {
  overall_status: 'verified' | 'failed'
  http_status: number | null
  robots_noindex: boolean
  og_image_ok: boolean
  hero_image_ok: boolean
  utm_preserved: boolean
  desktop_interaction: PreheatViewportInteractionResult
  mobile_interaction: PreheatViewportInteractionResult
  lead_verification: PreheatLeadVerificationResult
}

export interface PreheatHandoffV1 {
  schema_version: typeof PREHEAT_HANDOFF_SCHEMA_VERSION
  smoke_id: string
  slug: string
  title: string
  live_url: string
  capture_target_url: string
  verification: PreheatVerificationSummary
  video_seed: PreheatVideoSeed
  verified_at: string
}

export interface PreheatAssetCheck {
  url: string | null
  checked: boolean
  http_status: number | null
  content_type: string | null
  ok: boolean
  source: 'meta_og' | 'expected_og' | 'expected_hero' | 'html_img' | 'none_required'
  error?: string | null
}

export interface VerifyPreheatHtmlAndAssetsOptions {
  url: string
  allowIndexed?: boolean
  expectedOg?: string
  expectedHero?: string
  timeoutMs?: number
  fetchFn?: FetchLike
}

export interface PreheatHtmlAndAssetsResult {
  ok: boolean
  requested_url: string
  final_url: string
  http_status: number | null
  title: string | null
  h1: string | null
  robots_content: string | null
  robots_noindex: boolean
  allow_indexed: boolean
  robots_ok: boolean
  og_image: PreheatAssetCheck
  hero_image: PreheatAssetCheck
  has_form: boolean
  has_interactive_cta: boolean
  has_form_or_cta: boolean
  utm_preserved: boolean
  leak_scan: MediaLeakScanResult
  failures: string[]
  extracted_numbers: string[]
}

export interface PreheatPlaywrightResponseLike {
  url: () => string
  status: () => number
  request?: () => { method: () => string }
}

export interface PreheatPlaywrightLocatorLike {
  first: () => {
    isVisible: (opts?: Record<string, unknown>) => Promise<boolean>
    click: (opts?: Record<string, unknown>) => Promise<void>
    fill?: (value: string, opts?: Record<string, unknown>) => Promise<void>
    count?: () => Promise<number>
  }
  count?: () => Promise<number>
}

export interface PreheatPlaywrightPageLike {
  goto: (url: string, opts?: Record<string, unknown>) => Promise<unknown>
  url: () => string
  evaluate: <T = unknown>(fn: (() => T) | string) => Promise<T>
  screenshot: (opts: Record<string, unknown>) => Promise<Buffer>
  locator: (selector: string) => PreheatPlaywrightLocatorLike
  waitForTimeout?: (ms: number) => Promise<void>
  on?: (event: string, listener: (arg: PreheatPlaywrightResponseLike) => void) => void
  off?: (event: string, listener: (arg: PreheatPlaywrightResponseLike) => void) => void
}

export interface PreheatPlaywrightChromiumLike {
  launch: (opts?: Record<string, unknown>) => Promise<{
    newContext: (opts?: Record<string, unknown>) => Promise<{
      newPage: () => Promise<PreheatPlaywrightPageLike>
      close: () => Promise<void>
    }>
    close: () => Promise<void>
  }>
}

export interface PreheatBrowserVerificationResult {
  ok: boolean
  target_url: string
  qa_headers: Record<string, string>
  utm_preserved: boolean
  desktop_interaction: PreheatViewportInteractionResult
  mobile_interaction: PreheatViewportInteractionResult
  lead_verification: PreheatLeadVerificationResult
  screenshots: {
    desktop_before: string | null
    desktop_after: string | null
    mobile: string | null
  }
  failures: string[]
}

export interface PreheatBrowserRunnerArgs {
  url: string
  targetUrl: string
  qaHeaders: Record<string, string>
  desktopViewport: { width: number; height: number }
  mobileViewport: { width: number; height: number }
  outDir?: string
  testEmail?: string
  chromePath?: string
  timeoutMs: number
}

export type PreheatBrowserRunner = (
  args: PreheatBrowserRunnerArgs,
) => Promise<PreheatBrowserVerificationResult>

export interface VerifyPreheatBrowserOptions {
  url: string
  outDir?: string
  testEmail?: string
  chromePath?: string
  timeoutMs?: number
  browserRunner?: PreheatBrowserRunner
  loadPlaywright?: () => Promise<PreheatPlaywrightChromiumLike | null>
  fallbackChromiumResolver?: () => string | undefined
}

export interface PreheatHandoffValidationResult {
  ok: boolean
  errors: string[]
}

export interface PreheatVerifyCommandDeps {
  fetchFn?: FetchLike
  browserRunner?: PreheatBrowserRunner
  loadPlaywright?: () => Promise<PreheatPlaywrightChromiumLike | null>
  fallbackChromiumResolver?: () => string | undefined
}

const SHORT_LIVE_SECRET_RE = /\bsk-live-[A-Za-z0-9_-]{4,}\b/

const SAMPLE_INTERACTION_SELECTORS = [
  '[data-sample-trigger]',
  '[data-sample]',
  '[data-demo]',
  'button:has-text("Try sample")',
  'button:has-text("Load sample")',
  'button:has-text("Try example")',
  'button:has-text("Sample")',
  'button:has-text("Preview")',
  'button:has-text("Demo")',
] as const

const EMAIL_INPUT_SELECTORS = [
  'input[type="email"]',
  'input[name*="email" i]',
  'input[id*="email" i]',
  'input[placeholder*="email" i]',
] as const

const SUBMIT_BUTTON_SELECTORS = [
  'button[type="submit"]',
  'input[type="submit"]',
  'form button',
] as const

const FALLBACK_CTA_SELECTORS = [
  '[role="tab"]:not([aria-selected="true"])',
  'details summary',
  '[data-cta]',
  'button:not([type="submit"])',
] as const

const LEAD_CONFIRMATION_RE =
  /\b(?:thank(?:s|\s+you)|confirmed|confirmation|received|joined|waitlist|early\s+access|success|submitted|on\s+the\s+list|we['’]?ll\s+(?:be\s+in\s+touch|notify|email)|check\s+your\s+(?:inbox|email))\b/i

function getQaHeaders(): Record<string, string> {
  return { ...QA_ISOLATION_HEADERS }
}

/**
 * Append mandatory `utm_source=qa` so downstream video capture never pollutes live human funnels.
 */
export function buildPreheatCaptureTargetUrl(rawUrl: string): string {
  const parsed = assertSafePublicHttpUrl(rawUrl)
  parsed.searchParams.set('utm_source', 'qa')
  return parsed.toString()
}

/**
 * Append `utm_source=qa&utm_medium=preheat_verify` for automated HTTP & Playwright verification.
 */
export function buildPreheatBrowserVerifyUrl(rawUrl: string): string {
  const parsed = assertSafePublicHttpUrl(rawUrl)
  parsed.searchParams.set('utm_source', 'qa')
  parsed.searchParams.set('utm_medium', 'preheat_verify')
  return parsed.toString()
}

export function isQaIsolatedUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const utmSource = parsed.searchParams.get('utm_source')?.trim().toLowerCase() ?? ''
    return utmSource === 'qa' || utmSource === 'internal'
  } catch {
    return false
  }
}

function parseTagAttributes(tagSource: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const attrRe =
    /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
  let match: RegExpExecArray | null
  while ((match = attrRe.exec(tagSource)) !== null) {
    const key = match[1]?.toLowerCase()
    const rawVal = match[2] ?? match[3] ?? match[4] ?? ''
    if (key) {
      attrs[key] = decodeHtmlEntities(rawVal).trim()
    }
  }
  return attrs
}

function stripTagsAndDecode(rawHtmlFragment: string): string {
  return decodeHtmlEntities(
    rawHtmlFragment
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim()
}

function extractMetaContents(
  html: string,
  predicate: (attrs: Record<string, string>) => boolean,
): string[] {
  const matches: string[] = []
  const metaRe = /<meta\b[^>]*>/gi
  let match: RegExpExecArray | null
  while ((match = metaRe.exec(html)) !== null) {
    const attrs = parseTagAttributes(match[0])
    if (predicate(attrs) && typeof attrs.content === 'string' && attrs.content.length > 0) {
      matches.push(attrs.content)
    }
  }
  return matches
}

function extractFirstTagText(html: string, tagName: 'title' | 'h1'): string | null {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i')
  const match = re.exec(html)
  if (!match || !match[1]) return null
  const text = stripTagsAndDecode(match[1])
  return text.length > 0 ? text : null
}

function extractHeroImgSrc(html: string, baseUrl: string): string | null {
  const imgRe = /<img\b[^>]*>/gi
  let match: RegExpExecArray | null
  while ((match = imgRe.exec(html)) !== null) {
    const attrs = parseTagAttributes(match[0])
    const src = attrs.src?.trim()
    if (!src || src.startsWith('data:')) continue
    if (attrs.width === '1' && attrs.height === '1') continue
    if (attrs['aria-hidden'] === 'true' && attrs.width === '0') continue
    try {
      return new URL(src, baseUrl).toString()
    } catch {
      continue
    }
  }
  return null
}

function scanPreheatHtmlLeaks(input: {
  url: string
  html: string
  decodedVisibleText: string
}): MediaLeakScanResult {
  const base = scanMediaArtifactLeaks({
    url: input.url,
    html: input.html,
    textSnippets: [input.decodedVisibleText],
  })

  const extraFindings: MediaLeakFinding[] = [...base.findings]
  const seen = new Set(extraFindings.map((f) => `${f.rule}|${f.location}|${f.sample}`))
  const checkShortLiveSecret = (location: string, text: string) => {
    const m = SHORT_LIVE_SECRET_RE.exec(text)
    if (!m) return
    const sample = m[0].slice(0, 64)
    const key = `stripe_or_live_secret|${location}|${sample}`
    if (seen.has(key)) return
    seen.add(key)
    extraFindings.push({
      rule: 'stripe_or_live_secret',
      location,
      sample,
    })
  }

  checkShortLiveSecret('url', input.url)
  checkShortLiveSecret('html_raw', input.html)
  checkShortLiveSecret('html_visible_text', input.decodedVisibleText)

  return {
    clean: extraFindings.length === 0,
    checked_locations: base.checked_locations,
    findings: extraFindings,
  }
}

function extractProofNumbers(visibleText: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  const pattern =
    /\b(?:\d+(?:\.\d+)?\s*(?:%|x|s|sec|seconds|min|mins|minutes|hours|hrs|days|ms)|\$\d[\d,]*(?:\.\d{2})?(?:\/(?:mo|month|yr|year))?)\b/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(visibleText)) !== null && found.length < 5) {
    const clean = match[0].replace(/\s+/g, ' ').trim()
    const key = clean.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      found.push(clean)
    }
  }
  return found
}

async function verifyImageAssetHead(
  rawUrl: string,
  source: PreheatAssetCheck['source'],
  timeoutMs: number,
  fetchFn: FetchLike,
): Promise<PreheatAssetCheck> {
  try {
    const validated = assertSafePublicHttpUrl(rawUrl)
    const targetUrl = validated.toString()
    const qaHeaders = getQaHeaders()
    let res = await fetchSafePublicUrl(
      targetUrl,
      {
        method: 'HEAD',
        headers: {
          ...qaHeaders,
          'user-agent': USER_AGENT,
        },
      },
      timeoutMs,
      fetchFn,
    )
    let usedRangeFallback = false
    if (res.status === 405) {
      await res.body?.cancel().catch(() => {})
      usedRangeFallback = true
      res = await fetchSafePublicUrl(
        targetUrl,
        {
          method: 'GET',
          headers: {
            ...qaHeaders,
            'user-agent': USER_AGENT,
            range: 'bytes=0-0',
          },
        },
        timeoutMs,
        fetchFn,
      )
    }
    const contentType = res.headers.get('content-type')?.trim() ?? null
    await res.body?.cancel().catch(() => {})
    const statusOk = res.status === 200 || (usedRangeFallback && res.status === 206)
    const isImage = Boolean(contentType && /^image\//i.test(contentType))
    if (!statusOk) {
      return {
        url: targetUrl,
        checked: true,
        http_status: res.status,
        content_type: contentType,
        ok: false,
        source,
        error: `Expected HTTP 200 for ${source} (${targetUrl}), got HTTP ${res.status}`,
      }
    }
    if (!isImage) {
      return {
        url: targetUrl,
        checked: true,
        http_status: res.status,
        content_type: contentType,
        ok: false,
        source,
        error: `Expected image/* Content-Type for ${source} (${targetUrl}), got "${contentType ?? 'missing'}"`,
      }
    }
    return {
      url: targetUrl,
      checked: true,
      http_status: res.status,
      content_type: contentType,
      ok: true,
      source,
      error: null,
    }
  } catch (err) {
    if (err instanceof CliExecutionError && err.code === 'UNSAFE_PUBLIC_URL') {
      throw err
    }
    return {
      url: rawUrl,
      checked: true,
      http_status: null,
      content_type: null,
      ok: false,
      source,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function verifyPreheatHtmlAndAssets(
  opts: VerifyPreheatHtmlAndAssetsOptions,
): Promise<PreheatHtmlAndAssetsResult> {
  const fetchImpl = opts.fetchFn ?? fetch
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_PREHEAT_TIMEOUT_MS
  const allowIndexed = Boolean(opts.allowIndexed)

  // Validate primary URL and optional expected asset URLs up front (SSRF guard)
  const requestedUrl = buildPreheatBrowserVerifyUrl(opts.url)
  const resolvedExpectedOg = opts.expectedOg
    ? assertSafePublicHttpUrl(opts.expectedOg).toString()
    : null
  const resolvedExpectedHero = opts.expectedHero
    ? assertSafePublicHttpUrl(opts.expectedHero).toString()
    : null

  const failures: string[] = []
  let lastFetchedUrl = requestedUrl
  const trackingFetch: FetchLike = async (input, init) => {
    lastFetchedUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    return fetchImpl(input, init)
  }

  let res: Response
  try {
    res = await fetchSafePublicUrl(
      requestedUrl,
      {
        method: 'GET',
        headers: {
          ...getQaHeaders(),
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        },
      },
      timeoutMs,
      trackingFetch,
    )
  } catch (err) {
    if (err instanceof CliExecutionError && err.code === 'UNSAFE_PUBLIC_URL') {
      throw err
    }
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      requested_url: requestedUrl,
      final_url: lastFetchedUrl,
      http_status: null,
      title: null,
      h1: null,
      robots_content: null,
      robots_noindex: false,
      allow_indexed: allowIndexed,
      robots_ok: false,
      og_image: {
        url: resolvedExpectedOg,
        checked: false,
        http_status: null,
        content_type: null,
        ok: false,
        source: resolvedExpectedOg ? 'expected_og' : 'meta_og',
        error: 'Skipped because HTML GET failed',
      },
      hero_image: {
        url: resolvedExpectedHero,
        checked: false,
        http_status: null,
        content_type: null,
        ok: false,
        source: resolvedExpectedHero ? 'expected_hero' : 'none_required',
        error: 'Skipped because HTML GET failed',
      },
      has_form: false,
      has_interactive_cta: false,
      has_form_or_cta: false,
      utm_preserved: isQaIsolatedUrl(lastFetchedUrl),
      leak_scan: { clean: true, checked_locations: [], findings: [] },
      failures: [`Failed to fetch preheat page "${requestedUrl}": ${msg}`],
      extracted_numbers: [],
    }
  }

  const finalUrl = res.url && res.url.trim().length > 0 ? res.url : lastFetchedUrl
  const httpStatus = res.status
  const html = await res.text()

  if (httpStatus !== 200) {
    failures.push(`Expected HTTP 200 from "${requestedUrl}", got HTTP ${httpStatus}`)
  }

  const utmPreserved = isQaIsolatedUrl(finalUrl)
  if (!utmPreserved) {
    failures.push(
      `QA UTM attribution lost on final URL "${finalUrl}" (expected utm_source=qa or utm_source=internal)`,
    )
  }

  const title = extractFirstTagText(html, 'title')
  if (!title) {
    failures.push('Missing or empty <title> element')
  }

  const h1 = extractFirstTagText(html, 'h1')
  if (!h1) {
    failures.push('Missing or empty <h1> element')
  }

  const robotsEntries = extractMetaContents(
    html,
    (attrs) => attrs.name?.toLowerCase() === 'robots',
  )
  const robotsContent = robotsEntries.length > 0 ? robotsEntries.join(', ') : null
  const robotsNoindex = Boolean(robotsContent && /\bnoindex\b/i.test(robotsContent))
  const robotsOk = allowIndexed || robotsNoindex
  if (!robotsOk) {
    failures.push(
      `Missing noindex directive in <meta name="robots"> (got "${robotsContent ?? 'missing'}"); pass --allow-indexed only for public SEO preheat pages`,
    )
  }

  const ogMetaEntries = extractMetaContents(
    html,
    (attrs) =>
      attrs.property?.toLowerCase() === 'og:image' ||
      attrs.name?.toLowerCase() === 'og:image',
  )
  const rawOgUrl = ogMetaEntries[0] ?? null
  let resolvedPageOg: string | null = null
  if (rawOgUrl) {
    try {
      resolvedPageOg = new URL(rawOgUrl, finalUrl).toString()
    } catch {
      resolvedPageOg = rawOgUrl
    }
  }

  let ogImageCheck: PreheatAssetCheck
  if (!resolvedPageOg) {
    ogImageCheck = {
      url: resolvedExpectedOg,
      checked: false,
      http_status: null,
      content_type: null,
      ok: false,
      source: resolvedExpectedOg ? 'expected_og' : 'meta_og',
      error: resolvedExpectedOg
        ? `Missing <meta property="og:image"> (expected "${resolvedExpectedOg}")`
        : 'Missing <meta property="og:image"> tag',
    }
    failures.push(ogImageCheck.error!)
  } else if (resolvedExpectedOg && resolvedPageOg !== resolvedExpectedOg) {
    ogImageCheck = {
      url: resolvedPageOg,
      checked: false,
      http_status: null,
      content_type: null,
      ok: false,
      source: 'expected_og',
      error: `Page og:image "${resolvedPageOg}" does not match --expected-og "${resolvedExpectedOg}"`,
    }
    failures.push(ogImageCheck.error!)
  } else {
    ogImageCheck = await verifyImageAssetHead(
      resolvedPageOg,
      resolvedExpectedOg ? 'expected_og' : 'meta_og',
      timeoutMs,
      fetchImpl,
    )
    if (!ogImageCheck.ok) {
      failures.push(ogImageCheck.error ?? `og:image check failed for "${resolvedPageOg}"`)
    }
  }

  let heroImageCheck: PreheatAssetCheck
  if (resolvedExpectedHero) {
    heroImageCheck = await verifyImageAssetHead(
      resolvedExpectedHero,
      'expected_hero',
      timeoutMs,
      fetchImpl,
    )
    if (!heroImageCheck.ok) {
      failures.push(
        heroImageCheck.error ?? `Expected hero image check failed for "${resolvedExpectedHero}"`,
      )
    }
  } else {
    const htmlHeroImg = extractHeroImgSrc(html, finalUrl)
    if (htmlHeroImg) {
      heroImageCheck = await verifyImageAssetHead(htmlHeroImg, 'html_img', timeoutMs, fetchImpl)
      if (!heroImageCheck.ok) {
        failures.push(heroImageCheck.error ?? `Hero image check failed for "${htmlHeroImg}"`)
      }
    } else {
      heroImageCheck = {
        url: null,
        checked: false,
        http_status: null,
        content_type: null,
        ok: true,
        source: 'none_required',
        error: null,
      }
    }
  }

  const hasForm = /<form\b/i.test(html)
  const hasInteractiveCta =
    /<(?:button|input|textarea|select)\b/i.test(html) ||
    /\b(?:data-cta|data-sample|data-sample-trigger|data-demo|role=["']button["'])/i.test(html)
  const hasFormOrCta = hasForm || hasInteractiveCta
  if (!hasFormOrCta) {
    failures.push('Missing <form> or interactive CTA control (<button>, <input>, or CTA trigger)')
  }

  const decodedVisibleText = stripTagsAndDecode(html)
  const leakScan = scanPreheatHtmlLeaks({
    url: finalUrl,
    html,
    decodedVisibleText,
  })
  if (!leakScan.clean) {
    failures.push(
      `HTML leak scan failed (${leakScan.findings.length} finding(s)): ${leakScan.findings
        .map((f) => `${f.rule}@${f.location}`)
        .join(', ')}`,
    )
  }

  const extractedNumbers = extractProofNumbers(decodedVisibleText)

  return {
    ok: failures.length === 0,
    requested_url: requestedUrl,
    final_url: finalUrl,
    http_status: httpStatus,
    title,
    h1,
    robots_content: robotsContent,
    robots_noindex: robotsNoindex,
    allow_indexed: allowIndexed,
    robots_ok: robotsOk,
    og_image: ogImageCheck,
    hero_image: heroImageCheck,
    has_form: hasForm,
    has_interactive_cta: hasInteractiveCta,
    has_form_or_cta: hasFormOrCta,
    utm_preserved: utmPreserved,
    leak_scan: leakScan,
    failures,
    extracted_numbers: extractedNumbers,
  }
}

async function tryLoadPlaywrightChromium(): Promise<PreheatPlaywrightChromiumLike | null> {
  for (const modName of ['playwright-core', 'playwright'] as const) {
    try {
      const mod = (await import(modName)) as {
        chromium?: { launch: (opts?: Record<string, unknown>) => Promise<unknown> }
        default?: { chromium?: { launch: (opts?: Record<string, unknown>) => Promise<unknown> } }
      }
      const chromium = mod.chromium ?? mod.default?.chromium
      if (chromium && typeof chromium.launch === 'function') {
        return chromium as PreheatPlaywrightChromiumLike
      }
    } catch {
      // module unavailable
    }
  }
  return null
}

interface PageDomSnapshot {
  scrollWidth: number
  innerWidth: number
  stateText: string
  interactiveCount: number
  validationMessage: string
  alertText: string
  confirmationText: string
}

async function readPageDomSnapshot(page: PreheatPlaywrightPageLike): Promise<PageDomSnapshot> {
  const raw = await page.evaluate<Partial<PageDomSnapshot>>(() => {
    const doc = (globalThis as unknown as { document?: any }).document
    const win = globalThis as unknown as { innerWidth?: number }
    const scrollWidth = Number(doc?.documentElement?.scrollWidth ?? win?.innerWidth ?? 0)
    const innerWidth = Number(win?.innerWidth ?? scrollWidth)
    const bodyText = String(doc?.body?.innerText ?? doc?.body?.textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1200)
    const interactiveEls = doc?.querySelectorAll
      ? doc.querySelectorAll(
          'button, form, input:not([type="hidden"]), textarea, select, [role="button"], [data-sample], [data-sample-trigger], [data-demo], [data-cta]',
        )
      : []
    const emailInput = doc?.querySelector
      ? doc.querySelector('input[type="email"], input[name*="email" i], input[id*="email" i]')
      : null
    const validationMessage = String(emailInput?.validationMessage ?? '').trim()
    const alertEl = doc?.querySelector
      ? doc.querySelector('[role="alert"], [aria-invalid="true"], [data-error], .error, .field-error')
      : null
    const alertText = String(alertEl?.innerText ?? alertEl?.textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240)
    const confirmEl = doc?.querySelector
      ? doc.querySelector('[data-success], [role="status"], .success, .confirmation')
      : null
    const confirmationText = String(confirmEl?.innerText ?? confirmEl?.textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240)
    return {
      scrollWidth,
      innerWidth,
      stateText: bodyText,
      interactiveCount: Number(interactiveEls?.length ?? 0),
      validationMessage,
      alertText,
      confirmationText,
    }
  })

  return {
    scrollWidth: typeof raw?.scrollWidth === 'number' ? raw.scrollWidth : 0,
    innerWidth: typeof raw?.innerWidth === 'number' ? raw.innerWidth : 0,
    stateText: typeof raw?.stateText === 'string' ? raw.stateText : '',
    interactiveCount: typeof raw?.interactiveCount === 'number' ? raw.interactiveCount : 0,
    validationMessage: typeof raw?.validationMessage === 'string' ? raw.validationMessage : '',
    alertText: typeof raw?.alertText === 'string' ? raw.alertText : '',
    confirmationText: typeof raw?.confirmationText === 'string' ? raw.confirmationText : '',
  }
}

async function tryClickFirstVisible(
  page: PreheatPlaywrightPageLike,
  selectors: readonly string[],
): Promise<boolean> {
  for (const selector of selectors) {
    try {
      const target = page.locator(selector).first()
      if (await target.isVisible({ timeout: 800 })) {
        await target.click({ timeout: 3_000 })
        if (typeof page.waitForTimeout === 'function') {
          await page.waitForTimeout(350)
        }
        return true
      }
    } catch {
      // try next selector
    }
  }
  return false
}

async function tryFillFirstVisible(
  page: PreheatPlaywrightPageLike,
  selectors: readonly string[],
  value: string,
): Promise<boolean> {
  for (const selector of selectors) {
    try {
      const target = page.locator(selector).first()
      if (typeof target.fill === 'function' && (await target.isVisible({ timeout: 800 }))) {
        await target.fill(value, { timeout: 3_000 })
        return true
      }
    } catch {
      // try next selector
    }
  }
  return false
}

function buildSkippedViewportInteraction(viewport: {
  width: number
  height: number
}): PreheatViewportInteractionResult {
  return {
    checked: false,
    viewport: { ...viewport },
    overflow_x_px: null,
    overflow_ok: true,
    interactive_detected: false,
    interaction_kind: 'skipped',
    before_state: null,
    after_state: null,
    state_changed: false,
    passed: true,
    error: null,
  }
}

function buildSkippedLeadVerification(testEmail?: string): PreheatLeadVerificationResult {
  return {
    checked: false,
    test_email: testEmail ?? null,
    qa_isolated: true,
    qa_headers_sent: getQaHeaders(),
    submitted_url: null,
    http_status: null,
    confirmation_visible: false,
    confirmation_text: null,
    passed: true,
    skipped: true,
    error: null,
  }
}

function enforceBrowserVerificationGates(
  result: PreheatBrowserVerificationResult,
  opts: { testEmail?: string },
): PreheatBrowserVerificationResult {
  const failures = [...result.failures]
  const addFailure = (msg: string) => {
    if (!failures.includes(msg)) failures.push(msg)
  }

  if (!result.utm_preserved) {
    addFailure('Browser navigation lost QA UTM attribution (utm_source=qa)')
  }
  if (!result.desktop_interaction.overflow_ok) {
    addFailure(
      `Desktop (${result.desktop_interaction.viewport.width}x${result.desktop_interaction.viewport.height}) horizontal overflow detected (+${result.desktop_interaction.overflow_x_px ?? '?'}px > ${PREHEAT_OVERFLOW_TOLERANCE_PX}px tolerance)`,
    )
  }
  if (
    result.desktop_interaction.interactive_detected &&
    !result.desktop_interaction.state_changed
  ) {
    addFailure(
      'Desktop (1440x900) interaction did not produce a visible before/after state change',
    )
  }
  if (!result.desktop_interaction.passed) {
    addFailure(
      result.desktop_interaction.error ?? 'Desktop (1440x900) interaction check failed',
    )
  }
  if (!result.mobile_interaction.overflow_ok) {
    addFailure(
      `Mobile (${result.mobile_interaction.viewport.width}x${result.mobile_interaction.viewport.height}) horizontal overflow detected (+${result.mobile_interaction.overflow_x_px ?? '?'}px > ${PREHEAT_OVERFLOW_TOLERANCE_PX}px tolerance)`,
    )
  }
  if (!result.mobile_interaction.passed) {
    addFailure(result.mobile_interaction.error ?? 'Mobile (390x844) verification failed')
  }
  if (opts.testEmail) {
    if (!result.lead_verification.checked) {
      addFailure('QA-isolated lead verification was requested (--test-email) but not executed')
    } else if (!result.lead_verification.qa_isolated) {
      addFailure('Lead verification aborted or violated QA isolation (utm_source=qa + X-AISaaS-QA: 1)')
    } else if (!result.lead_verification.passed) {
      addFailure(
        result.lead_verification.error ??
          `QA-isolated lead submission failed (HTTP ${result.lead_verification.http_status ?? 'none'}, confirmation_visible=${result.lead_verification.confirmation_visible})`,
      )
    }
  }

  return {
    ...result,
    ok: failures.length === 0,
    failures,
  }
}

export async function verifyPreheatBrowserInteractions(
  opts: VerifyPreheatBrowserOptions,
): Promise<PreheatBrowserVerificationResult> {
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_PREHEAT_TIMEOUT_MS
  const targetUrl = buildPreheatBrowserVerifyUrl(opts.url)
  const qaHeaders = getQaHeaders()
  const resolvedOutDir = opts.outDir ? resolve(opts.outDir) : undefined

  if (opts.browserRunner) {
    const custom = await opts.browserRunner({
      url: opts.url,
      targetUrl,
      qaHeaders,
      desktopViewport: { ...PREHEAT_DESKTOP_VIEWPORT },
      mobileViewport: { ...PREHEAT_MOBILE_VIEWPORT },
      ...(resolvedOutDir ? { outDir: resolvedOutDir } : {}),
      ...(opts.testEmail ? { testEmail: opts.testEmail } : {}),
      ...(opts.chromePath ? { chromePath: opts.chromePath } : {}),
      timeoutMs,
    })
    return enforceBrowserVerificationGates(custom, { testEmail: opts.testEmail })
  }

  const chromium = await (opts.loadPlaywright ?? tryLoadPlaywrightChromium)()
  const executablePath =
    opts.chromePath?.trim() || (opts.fallbackChromiumResolver ?? resolveFallbackChromiumPath)()

  if (!chromium) {
    const errMsg =
      'Playwright Chromium is unavailable. Install playwright-core or Chromium (`npx playwright install chromium`) or pass --chrome-path <binary>.'
    return {
      ok: false,
      target_url: targetUrl,
      qa_headers: qaHeaders,
      utm_preserved: false,
      desktop_interaction: {
        ...buildSkippedViewportInteraction(PREHEAT_DESKTOP_VIEWPORT),
        checked: true,
        passed: false,
        error: errMsg,
      },
      mobile_interaction: {
        ...buildSkippedViewportInteraction(PREHEAT_MOBILE_VIEWPORT),
        checked: true,
        passed: false,
        error: errMsg,
      },
      lead_verification: opts.testEmail
        ? {
            ...buildSkippedLeadVerification(opts.testEmail),
            checked: true,
            skipped: false,
            passed: false,
            error: errMsg,
          }
        : buildSkippedLeadVerification(),
      screenshots: {
        desktop_before: null,
        desktop_after: null,
        mobile: null,
      },
      failures: [errMsg],
    }
  }

  if (resolvedOutDir) {
    mkdirSync(resolvedOutDir, { recursive: true })
  }

  const screenshots = {
    desktop_before: resolvedOutDir ? join(resolvedOutDir, 'desktop-before.png') : null,
    desktop_after: resolvedOutDir ? join(resolvedOutDir, 'desktop-after.png') : null,
    mobile: resolvedOutDir ? join(resolvedOutDir, 'mobile-390x844.png') : null,
  }

  let browser: Awaited<ReturnType<PreheatPlaywrightChromiumLike['launch']>> | undefined
  try {
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    })

    // 1. Desktop (1440x900) verification + optional QA-isolated lead verification
    const desktopCtx = await browser.newContext({
      viewport: { ...PREHEAT_DESKTOP_VIEWPORT },
      extraHTTPHeaders: qaHeaders,
    })
    let desktopUtmPreserved = false
    let desktopInteraction: PreheatViewportInteractionResult
    let leadVerification: PreheatLeadVerificationResult = buildSkippedLeadVerification()

    try {
      const desktopPage = await desktopCtx.newPage()
      await desktopPage.goto(targetUrl, { waitUntil: 'networkidle', timeout: timeoutMs })
      desktopUtmPreserved = isQaIsolatedUrl(desktopPage.url())

      const beforeSnap = await readPageDomSnapshot(desktopPage)
      const desktopOverflowPx = Math.max(0, beforeSnap.scrollWidth - beforeSnap.innerWidth)
      const desktopOverflowOk =
        beforeSnap.scrollWidth <= beforeSnap.innerWidth + PREHEAT_OVERFLOW_TOLERANCE_PX
      const desktopInteractiveDetected = beforeSnap.interactiveCount > 0

      if (screenshots.desktop_before) {
        await desktopPage.screenshot({ path: screenshots.desktop_before, fullPage: false })
      }

      let interactionKind: PreheatViewportInteractionResult['interaction_kind'] = 'none'
      let afterSnap = beforeSnap
      let visibleValidationError = false

      if (desktopInteractiveDetected) {
        const clickedSample = await tryClickFirstVisible(
          desktopPage,
          SAMPLE_INTERACTION_SELECTORS,
        )
        if (clickedSample) {
          afterSnap = await readPageDomSnapshot(desktopPage)
          if (afterSnap.stateText !== beforeSnap.stateText) {
            interactionKind = 'sample_click'
          }
        }

        if (interactionKind === 'none') {
          const filledInvalid = await tryFillFirstVisible(
            desktopPage,
            EMAIL_INPUT_SELECTORS,
            'not-an-email',
          )
          if (filledInvalid) {
            await tryClickFirstVisible(desktopPage, SUBMIT_BUTTON_SELECTORS)
            afterSnap = await readPageDomSnapshot(desktopPage)
            visibleValidationError = Boolean(
              afterSnap.validationMessage ||
                afterSnap.alertText ||
                afterSnap.stateText !== beforeSnap.stateText,
            )
            if (visibleValidationError) {
              interactionKind = 'invalid_email_validation'
            }
          }
        }

        if (interactionKind === 'none') {
          const clickedFallback = await tryClickFirstVisible(desktopPage, FALLBACK_CTA_SELECTORS)
          if (clickedFallback) {
            afterSnap = await readPageDomSnapshot(desktopPage)
            if (afterSnap.stateText !== beforeSnap.stateText) {
              interactionKind = 'cta_click'
            }
          }
        }
      }

      const afterStateComposite =
        visibleValidationError && (afterSnap.validationMessage || afterSnap.alertText)
          ? [afterSnap.stateText, afterSnap.validationMessage || afterSnap.alertText]
              .filter(Boolean)
              .join(' | ')
          : afterSnap.stateText
      const stateChanged =
        (afterStateComposite.length > 0 && afterStateComposite !== beforeSnap.stateText) ||
        visibleValidationError

      if (screenshots.desktop_after) {
        await desktopPage.screenshot({ path: screenshots.desktop_after, fullPage: false })
      }

      desktopInteraction = {
        checked: true,
        viewport: { ...PREHEAT_DESKTOP_VIEWPORT },
        overflow_x_px: desktopOverflowPx,
        overflow_ok: desktopOverflowOk,
        interactive_detected: desktopInteractiveDetected,
        interaction_kind: interactionKind,
        before_state: beforeSnap.stateText,
        after_state: afterStateComposite,
        state_changed: stateChanged,
        visible_validation_error: visibleValidationError,
        screenshot_before_path: screenshots.desktop_before,
        screenshot_after_path: screenshots.desktop_after,
        passed: desktopOverflowOk && (!desktopInteractiveDetected || stateChanged),
        error: null,
      }

      // Optional QA-isolated form submit check (--test-email)
      if (opts.testEmail) {
        const currentUrl = desktopPage.url()
        const qaIsolated = isQaIsolatedUrl(currentUrl) && qaHeaders['X-AISaaS-QA'] === '1'
        if (!qaIsolated) {
          leadVerification = {
            checked: true,
            test_email: opts.testEmail,
            qa_isolated: false,
            qa_headers_sent: qaHeaders,
            submitted_url: currentUrl,
            http_status: null,
            confirmation_visible: false,
            confirmation_text: null,
            passed: false,
            skipped: false,
            error: `Refused lead form submission because QA isolation was lost on "${currentUrl}"`,
          }
        } else {
          const preSubmitSnap = await readPageDomSnapshot(desktopPage)
          let capturedStatus: number | null = null
          let capturedResponseUrl: string | null = null
          const onResponse = (response: PreheatPlaywrightResponseLike) => {
            const method = response.request?.().method?.().toUpperCase() ?? 'POST'
            if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
              capturedStatus = response.status()
              capturedResponseUrl = response.url()
            }
          }
          desktopPage.on?.('response', onResponse)
          try {
            const filledEmail = await tryFillFirstVisible(
              desktopPage,
              EMAIL_INPUT_SELECTORS,
              opts.testEmail,
            )
            const clickedSubmit = filledEmail
              ? await tryClickFirstVisible(desktopPage, SUBMIT_BUTTON_SELECTORS)
              : false
            if (clickedSubmit && typeof desktopPage.waitForTimeout === 'function') {
              await desktopPage.waitForTimeout(600)
            }
            const postSubmitSnap = await readPageDomSnapshot(desktopPage)
            const confirmCandidate =
              postSubmitSnap.confirmationText ||
              (postSubmitSnap.stateText !== preSubmitSnap.stateText
                ? postSubmitSnap.stateText
                : '')
            const confirmationVisible = Boolean(
              postSubmitSnap.confirmationText ||
                (confirmCandidate && LEAD_CONFIRMATION_RE.test(confirmCandidate)),
            )
            const statusOk = capturedStatus === 200 || capturedStatus === 201
            const passed = filledEmail && clickedSubmit && qaIsolated && statusOk && confirmationVisible
            leadVerification = {
              checked: true,
              test_email: opts.testEmail,
              qa_isolated: qaIsolated,
              qa_headers_sent: qaHeaders,
              submitted_url: capturedResponseUrl ?? currentUrl,
              http_status: capturedStatus,
              confirmation_visible: confirmationVisible,
              confirmation_text: confirmCandidate ? confirmCandidate.slice(0, 240) : null,
              passed,
              skipped: false,
              error: passed
                ? null
                : !filledEmail
                  ? 'Could not find a visible email input for --test-email submission'
                  : !clickedSubmit
                    ? 'Could not find a visible submit button for --test-email submission'
                    : !statusOk
                      ? `Expected HTTP 200/201 from lead submission, got ${capturedStatus ?? 'no POST response'}`
                      : 'Lead submission did not render a visible confirmation state',
            }
          } finally {
            desktopPage.off?.('response', onResponse)
          }
        }
      }
    } finally {
      await desktopCtx.close().catch(() => {})
    }

    // 2. Mobile (390x844) verification
    const mobileCtx = await browser.newContext({
      viewport: { ...PREHEAT_MOBILE_VIEWPORT },
      extraHTTPHeaders: qaHeaders,
    })
    let mobileUtmPreserved = false
    let mobileInteraction: PreheatViewportInteractionResult

    try {
      const mobilePage = await mobileCtx.newPage()
      await mobilePage.goto(targetUrl, { waitUntil: 'networkidle', timeout: timeoutMs })
      mobileUtmPreserved = isQaIsolatedUrl(mobilePage.url())

      const mobileBefore = await readPageDomSnapshot(mobilePage)
      const mobileOverflowPx = Math.max(0, mobileBefore.scrollWidth - mobileBefore.innerWidth)
      const mobileOverflowOk =
        mobileBefore.scrollWidth <= mobileBefore.innerWidth + PREHEAT_OVERFLOW_TOLERANCE_PX
      const mobileInteractiveDetected = mobileBefore.interactiveCount > 0

      let mobileInteractionKind: PreheatViewportInteractionResult['interaction_kind'] = 'none'
      let mobileAfter = mobileBefore
      if (mobileInteractiveDetected) {
        const clickedSample = await tryClickFirstVisible(mobilePage, SAMPLE_INTERACTION_SELECTORS)
        if (clickedSample) {
          mobileAfter = await readPageDomSnapshot(mobilePage)
          if (mobileAfter.stateText !== mobileBefore.stateText) {
            mobileInteractionKind = 'sample_click'
          }
        }
      }

      if (screenshots.mobile) {
        await mobilePage.screenshot({ path: screenshots.mobile, fullPage: false })
      }

      const mobileStateChanged =
        mobileAfter.stateText.length > 0 && mobileAfter.stateText !== mobileBefore.stateText

      mobileInteraction = {
        checked: true,
        viewport: { ...PREHEAT_MOBILE_VIEWPORT },
        overflow_x_px: mobileOverflowPx,
        overflow_ok: mobileOverflowOk,
        interactive_detected: mobileInteractiveDetected,
        interaction_kind: mobileInteractionKind,
        before_state: mobileBefore.stateText,
        after_state: mobileAfter.stateText,
        state_changed: mobileStateChanged,
        screenshot_path: screenshots.mobile,
        passed: mobileOverflowOk,
        error: null,
      }
    } finally {
      await mobileCtx.close().catch(() => {})
    }

    const utmPreserved = desktopUtmPreserved && mobileUtmPreserved
    return enforceBrowserVerificationGates(
      {
        ok: true,
        target_url: targetUrl,
        qa_headers: qaHeaders,
        utm_preserved: utmPreserved,
        desktop_interaction: desktopInteraction,
        mobile_interaction: mobileInteraction,
        lead_verification: leadVerification,
        screenshots,
        failures: [],
      },
      { testEmail: opts.testEmail },
    )
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      target_url: targetUrl,
      qa_headers: qaHeaders,
      utm_preserved: false,
      desktop_interaction: {
        ...buildSkippedViewportInteraction(PREHEAT_DESKTOP_VIEWPORT),
        checked: true,
        passed: false,
        error: errMsg,
      },
      mobile_interaction: {
        ...buildSkippedViewportInteraction(PREHEAT_MOBILE_VIEWPORT),
        checked: true,
        passed: false,
        error: errMsg,
      },
      lead_verification: opts.testEmail
        ? {
            ...buildSkippedLeadVerification(opts.testEmail),
            checked: true,
            skipped: false,
            passed: false,
            error: errMsg,
          }
        : buildSkippedLeadVerification(),
      screenshots: {
        desktop_before: null,
        desktop_after: null,
        mobile: null,
      },
      failures: [`Playwright preheat verification failed: ${errMsg}`],
    }
  } finally {
    if (browser) {
      await browser.close().catch(() => {})
    }
  }
}

export function validatePreheatHandoff(handoff: unknown): PreheatHandoffValidationResult {
  const errors: string[] = []
  if (!handoff || typeof handoff !== 'object' || Array.isArray(handoff)) {
    return { ok: false, errors: ['Handoff payload must be a JSON object'] }
  }

  const h = handoff as Record<string, unknown>
  if (h.schema_version !== PREHEAT_HANDOFF_SCHEMA_VERSION) {
    errors.push(
      `Invalid schema_version "${String(h.schema_version ?? '')}" (expected "${PREHEAT_HANDOFF_SCHEMA_VERSION}")`,
    )
  }

  for (const field of ['smoke_id', 'slug', 'title'] as const) {
    if (typeof h[field] !== 'string' || !String(h[field]).trim()) {
      errors.push(`Missing or empty "${field}"`)
    }
  }

  if (typeof h.live_url !== 'string' || !h.live_url.trim()) {
    errors.push('Missing or empty "live_url"')
  } else {
    try {
      assertSafePublicHttpUrl(h.live_url)
    } catch (err) {
      errors.push(`Invalid live_url: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (typeof h.capture_target_url !== 'string' || !h.capture_target_url.trim()) {
    errors.push('Missing or empty "capture_target_url"')
  } else {
    try {
      assertSafePublicHttpUrl(h.capture_target_url)
      if (!isQaIsolatedUrl(h.capture_target_url)) {
        errors.push(
          'capture_target_url must include utm_source=qa or utm_source=internal for analytics isolation',
        )
      }
    } catch (err) {
      errors.push(
        `Invalid capture_target_url: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  if (
    typeof h.verified_at !== 'string' ||
    !h.verified_at.trim() ||
    Number.isNaN(Date.parse(h.verified_at))
  ) {
    errors.push('Missing or invalid ISO timestamp "verified_at"')
  }

  const verification =
    h.verification && typeof h.verification === 'object' && !Array.isArray(h.verification)
      ? (h.verification as Record<string, unknown>)
      : null

  if (!verification) {
    errors.push('Missing "verification" object')
  } else {
    if (verification.overall_status !== 'verified') {
      errors.push(
        `verification.overall_status must be "verified" (got "${String(verification.overall_status ?? '')}")`,
      )
    }
    if (verification.http_status !== 200) {
      errors.push(
        `verification.http_status must be 200 (got "${String(verification.http_status ?? '')}")`,
      )
    }
    if (typeof verification.robots_noindex !== 'boolean') {
      errors.push('verification.robots_noindex must be a boolean')
    }
    if (verification.og_image_ok !== true) {
      errors.push('verification.og_image_ok must be true')
    }
    if (verification.hero_image_ok !== true) {
      errors.push('verification.hero_image_ok must be true')
    }
    if (verification.utm_preserved !== true) {
      errors.push('verification.utm_preserved must be true')
    }

    const desktop =
      verification.desktop_interaction &&
      typeof verification.desktop_interaction === 'object' &&
      !Array.isArray(verification.desktop_interaction)
        ? (verification.desktop_interaction as Record<string, unknown>)
        : null
    if (!desktop) {
      errors.push('Missing verification.desktop_interaction')
    } else {
      const checked = desktop.checked === true
      const interactive =
        desktop.interactive_detected === true ||
        (checked && desktop.interactive_detected !== false)
      if (checked && desktop.overflow_ok !== true) {
        errors.push('verification.desktop_interaction.overflow_ok must be true')
      }
      if (checked && desktop.passed !== true) {
        errors.push('verification.desktop_interaction.passed must be true')
      }
      if (interactive && desktop.state_changed !== true) {
        errors.push(
          'verification.desktop_interaction.state_changed must be true for interactive preheat pages',
        )
      }
      if (
        interactive &&
        desktop.state_changed === true &&
        desktop.visible_validation_error !== true &&
        typeof desktop.before_state === 'string' &&
        typeof desktop.after_state === 'string' &&
        desktop.before_state === desktop.after_state
      ) {
        errors.push(
          'verification.desktop_interaction before_state and after_state must differ when state_changed is true',
        )
      }
    }

    const mobile =
      verification.mobile_interaction &&
      typeof verification.mobile_interaction === 'object' &&
      !Array.isArray(verification.mobile_interaction)
        ? (verification.mobile_interaction as Record<string, unknown>)
        : null
    if (!mobile) {
      errors.push('Missing verification.mobile_interaction')
    } else if (mobile.checked === true) {
      if (mobile.overflow_ok !== true) {
        errors.push('verification.mobile_interaction.overflow_ok must be true')
      }
      if (mobile.passed !== true) {
        errors.push('verification.mobile_interaction.passed must be true')
      }
    }

    const lead =
      verification.lead_verification &&
      typeof verification.lead_verification === 'object' &&
      !Array.isArray(verification.lead_verification)
        ? (verification.lead_verification as Record<string, unknown>)
        : null
    if (!lead) {
      errors.push('Missing verification.lead_verification')
    } else if (lead.checked === true) {
      if (lead.qa_isolated !== true) {
        errors.push('verification.lead_verification.qa_isolated must be true')
      }
      if (lead.passed !== true) {
        errors.push('verification.lead_verification.passed must be true')
      }
    }
  }

  const videoSeed =
    h.video_seed && typeof h.video_seed === 'object' && !Array.isArray(h.video_seed)
      ? (h.video_seed as Record<string, unknown>)
      : null

  if (!videoSeed) {
    errors.push('Missing "video_seed" object')
  } else {
    const langs = videoSeed.target_languages
    if (
      !Array.isArray(langs) ||
      langs.length === 0 ||
      langs.some((l) => typeof l !== 'string' || !l.trim())
    ) {
      errors.push('video_seed.target_languages must be a non-empty string array')
    }

    if (videoSeed.aspect_ratio !== '9:16' && videoSeed.aspect_ratio !== '16:9') {
      errors.push('video_seed.aspect_ratio must be "9:16" or "16:9"')
    }

    const dur = videoSeed.duration_sec_range
    if (
      !Array.isArray(dur) ||
      dur.length !== 2 ||
      typeof dur[0] !== 'number' ||
      typeof dur[1] !== 'number' ||
      !Number.isFinite(dur[0]) ||
      !Number.isFinite(dur[1]) ||
      dur[0] <= 0 ||
      dur[1] < dur[0]
    ) {
      errors.push('video_seed.duration_sec_range must be a valid [min, max] positive number tuple')
    }

    if (
      typeof videoSeed.capture_target_url !== 'string' ||
      !isQaIsolatedUrl(videoSeed.capture_target_url)
    ) {
      errors.push(
        'video_seed.capture_target_url must include utm_source=qa or utm_source=internal',
      )
    }

    const hooks = videoSeed.hook_variants
    if (
      !Array.isArray(hooks) ||
      hooks.length === 0 ||
      hooks.some((item) => typeof item !== 'string' || !item.trim())
    ) {
      errors.push('video_seed.hook_variants must be a non-empty array of non-empty strings')
    }

    const slides = videoSeed.demo_slides
    if (!Array.isArray(slides)) {
      errors.push('video_seed.demo_slides must be an array')
    } else {
      slides.forEach((slide, idx) => {
        if (!slide || typeof slide !== 'object' || Array.isArray(slide)) {
          errors.push(`video_seed.demo_slides[${idx}] must be an object`)
          return
        }
        const rec = slide as Record<string, unknown>
        for (const k of ['label', 'before_text', 'after_text'] as const) {
          if (typeof rec[k] !== 'string' || !String(rec[k]).trim()) {
            errors.push(`video_seed.demo_slides[${idx}].${k} must be a non-empty string`)
          }
        }
      })
    }

    const keyNumbers = videoSeed.key_numbers
    if (
      !Array.isArray(keyNumbers) ||
      keyNumbers.length === 0 ||
      keyNumbers.some((item) => typeof item !== 'string' || !item.trim())
    ) {
      errors.push('video_seed.key_numbers must be a non-empty array of non-empty strings')
    }

    if (
      typeof videoSeed.boundary_disclaimer !== 'string' ||
      !videoSeed.boundary_disclaimer.trim()
    ) {
      errors.push('video_seed.boundary_disclaimer must be a non-empty string')
    }

    if (typeof videoSeed.cta_line !== 'string' || !videoSeed.cta_line.trim()) {
      errors.push('video_seed.cta_line must be a non-empty string')
    }

    const seedLeakScan = scanMediaArtifactLeaks({
      url: typeof h.capture_target_url === 'string' ? h.capture_target_url : undefined,
      metadata: videoSeed,
    })
    if (!seedLeakScan.clean) {
      errors.push(
        `video_seed failed leak scan: ${seedLeakScan.findings
          .map((f) => `${f.rule}@${f.location}`)
          .join(', ')}`,
      )
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  }
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return []
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function deriveSlugFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const segments = parsed.pathname
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean)
    const tail = segments[segments.length - 1] ?? parsed.hostname
    return (
      tail
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64) || 'preheat-page'
    )
  } catch {
    return 'preheat-page'
  }
}

function truncateText(text: string | null | undefined, maxLen: number): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

export function buildPreheatHandoff(input: {
  smokeId: string
  slug: string
  title: string
  liveUrl: string
  htmlCheck: PreheatHtmlAndAssetsResult
  browserCheck?: PreheatBrowserVerificationResult | null
  hookVariants?: string[]
  keyNumbers?: string[]
  disclaimer?: string
  ctaLine?: string
  aspectRatio?: PreheatAspectRatio
  targetLanguages?: string[]
  verifiedAt?: string
}): PreheatHandoffV1 {
  const captureTargetUrl = buildPreheatCaptureTargetUrl(input.liveUrl)
  const desktopInteraction =
    input.browserCheck?.desktop_interaction ??
    buildSkippedViewportInteraction(PREHEAT_DESKTOP_VIEWPORT)
  const mobileInteraction =
    input.browserCheck?.mobile_interaction ??
    buildSkippedViewportInteraction(PREHEAT_MOBILE_VIEWPORT)
  const leadVerification =
    input.browserCheck?.lead_verification ?? buildSkippedLeadVerification()

  const utmPreserved =
    input.htmlCheck.utm_preserved && (input.browserCheck ? input.browserCheck.utm_preserved : true)
  const overallPassed = input.htmlCheck.ok && (input.browserCheck ? input.browserCheck.ok : true)

  const displayTitle = input.title.trim() || input.htmlCheck.h1 || input.htmlCheck.title || input.slug
  const shortTitle = displayTitle.split(/\s+[—–|]\s+/)[0]?.trim() || displayTitle
  const hooks =
    input.hookVariants && input.hookVariants.length > 0
      ? input.hookVariants
      : [
          `Stop doing ${shortTitle} manually every week`,
          `Preview ${shortTitle} in seconds without login`,
        ]
  const numbers =
    input.keyNumbers && input.keyNumbers.length > 0
      ? input.keyNumbers
      : input.htmlCheck.extracted_numbers.length > 0
        ? input.htmlCheck.extracted_numbers
        : ['Instant browser preview', '0 logins required']
  const disclaimer =
    input.disclaimer?.trim() ||
    'Early-access preview; sample output only, not a production guarantee.'
  const ctaLine = input.ctaLine?.trim() || `Join ${shortTitle} Early Access`
  const targetLanguages =
    input.targetLanguages && input.targetLanguages.length > 0 ? input.targetLanguages : ['en']

  const demoSlides: PreheatDemoSlide[] =
    desktopInteraction.checked &&
    desktopInteraction.before_state &&
    desktopInteraction.after_state &&
    desktopInteraction.before_state !== desktopInteraction.after_state
      ? [
          {
            label: 'Interactive preheat preview',
            before_text: truncateText(desktopInteraction.before_state, 160),
            after_text: truncateText(desktopInteraction.after_state, 160),
          },
        ]
      : [
          {
            label: 'Workflow transformation',
            before_text: 'Manual repetitive checks across scattered files',
            after_text: truncateText(displayTitle, 160),
          },
        ]

  return {
    schema_version: PREHEAT_HANDOFF_SCHEMA_VERSION,
    smoke_id: input.smokeId,
    slug: input.slug,
    title: displayTitle,
    live_url: input.liveUrl,
    capture_target_url: captureTargetUrl,
    verification: {
      overall_status: overallPassed ? 'verified' : 'failed',
      http_status: input.htmlCheck.http_status,
      robots_noindex: input.htmlCheck.robots_noindex,
      og_image_ok: input.htmlCheck.og_image.ok,
      hero_image_ok: input.htmlCheck.hero_image.ok,
      utm_preserved: utmPreserved,
      desktop_interaction: desktopInteraction,
      mobile_interaction: mobileInteraction,
      lead_verification: leadVerification,
    },
    video_seed: {
      target_languages: targetLanguages,
      aspect_ratio: input.aspectRatio ?? '9:16',
      duration_sec_range: [15, 35],
      capture_target_url: captureTargetUrl,
      hook_variants: hooks,
      demo_slides: demoSlides,
      key_numbers: numbers,
      boundary_disclaimer: disclaimer,
      cta_line: ctaLine,
    },
    verified_at: input.verifiedAt ?? new Date().toISOString(),
  }
}

export const DISCOVER_SMOKE_TEST_VERIFY_SPEC: CommandSpec = {
  id: 'discover.smoke_test.verify',
  path: ['discover', 'smoke-test', 'verify'],
  summary:
    'Deterministically verify a preheat smoke-test landing page (HTTP/HTML/noindex/OG+hero HEAD/leak scan + optional Playwright dual-viewport & QA-isolated lead check) and emit a validated preheat-handoff.v1 JSON artifact',
  inputSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'Public preheat landing page URL (https://...)',
      },
      slug: {
        type: 'string',
        description:
          'Smoke-test slug used to resolve <base-url>/early-access/<slug> when --url is omitted',
      },
      'base-url': {
        type: 'string',
        default: DEFAULT_PREHEAT_BASE_URL,
        description:
          'Base URL used with --slug when --url is omitted (default: https://aisaaskit.app)',
      },
      'smoke-id': {
        type: 'string',
        description: 'Smoke test ID recorded in the generated preheat-handoff.v1 payload',
      },
      title: {
        type: 'string',
        description: 'Optional preheat page title override for handoff metadata',
      },
      'expected-og': {
        type: 'string',
        description: 'Optional expected og:image URL to verify (HEAD 200 + image/*)',
      },
      'expected-hero': {
        type: 'string',
        description: 'Optional expected hero image URL to verify (HEAD 200 + image/*)',
      },
      'allow-indexed': {
        type: 'boolean',
        default: false,
        description:
          'Allow public SEO preheat pages that intentionally omit <meta name="robots" content="noindex">',
      },
      browser: {
        type: 'boolean',
        default: false,
        description:
          'Enable Playwright dual-viewport (1440x900 desktop & 390x844 mobile) overflow and before/after interaction verification with QA isolation',
      },
      'test-email': {
        type: 'string',
        description:
          'Optional QA-isolated email address for end-to-end form submit verification (sends X-AISaaS-QA: 1 and utm_source=qa&utm_medium=preheat_verify)',
      },
      'chrome-path': {
        type: 'string',
        description: 'Optional local Chrome/Chromium executable path override for --browser mode',
      },
      out: {
        type: 'string',
        description: 'Optional file path to write the validated preheat-handoff.v1 JSON',
      },
      'out-dir': {
        type: 'string',
        description:
          'Optional output directory for desktop-before.png, desktop-after.png, and mobile-390x844.png evidence screenshots',
      },
      hook: {
        type: 'string',
        description: 'Comma-separated video hook variants for video_seed.hook_variants',
      },
      'key-numbers': {
        type: 'string',
        description: 'Comma-separated proof numbers for video_seed.key_numbers',
      },
      disclaimer: {
        type: 'string',
        description: 'Boundary disclaimer text for video_seed.boundary_disclaimer',
      },
      'cta-line': {
        type: 'string',
        description: 'Call-to-action line for video_seed.cta_line',
      },
      'aspect-ratio': {
        type: 'string',
        enum: ['9:16', '16:9'],
        default: '9:16',
        description: 'Target video aspect ratio for video_seed (default: 9:16)',
      },
      languages: {
        type: 'string',
        description: 'Comma-separated target language codes for video_seed.target_languages (default: en)',
      },
      'timeout-ms': {
        type: 'integer',
        minimum: 1000,
        maximum: 60000,
        description: 'HTTP/browser verification timeout in milliseconds (default: 15000)',
      },
      'dry-run': {
        type: 'boolean',
        description:
          'Preview verification plan and QA-isolated URLs without performing network calls or writing files',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target environment label (default: production)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dry_run: { type: 'boolean' },
      env: { type: 'string' },
      verified: { type: 'boolean' },
      live_url: { type: 'string' },
      capture_target_url: { type: 'string' },
      browser_verify_url: { type: 'string' },
      html_check: { type: 'object' },
      browser_check: { type: ['object', 'null'] },
      handoff: { type: 'object' },
      handoff_validation: { type: 'object' },
      out_path: { type: ['string', 'null'] },
      handoff_written: { type: 'boolean' },
      failures: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['network.read', 'workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Verifying a live S0.5 preheat smoke-test page before outreach or video production and emitting a QA-isolated preheat-handoff.v1 JSON contract',
  ],
  avoidWhen: [
    'Running full authenticated SaaS app checkout walkthroughs (use `aisaaskit project qa walkthrough`)',
  ],
  examples: [
    'aisaaskit discover smoke-test verify --url https://example.com/early-access/my-tool --dry-run --json',
    'aisaaskit discover smoke-test verify --url https://example.com/early-access/my-tool --smoke-id smoke-1 --browser --out ./preheat-handoff.json --out-dir ./evidence --json',
    'aisaaskit discover smoke-test verify --slug my-app --base-url https://example.com --hook "Stop manual Monday checks,Verify in 10 seconds" --key-numbers "10s preview,0 logins" --json',
  ],
}

export async function handleDiscoverSmokeTestVerify(
  ctx: CommandContext,
  deps?: PreheatVerifyCommandDeps,
): Promise<CommandResult> {
  const envRaw = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'production').trim().toLowerCase()
  const env = envRaw === 'sandbox' ? 'sandbox' : 'production'

  const positionalUrl =
    ctx.positionals[0] && /^https?:\/\//i.test(ctx.positionals[0].trim())
      ? ctx.positionals[0].trim()
      : undefined
  const urlFlag = getStringFlag(ctx.flags, 'url')?.trim() || positionalUrl
  const slugFlag = getStringFlag(ctx.flags, 'slug')?.trim()
  const baseUrlFlag = (getStringFlag(ctx.flags, 'base-url')?.trim() || DEFAULT_PREHEAT_BASE_URL).replace(
    /\/+$/,
    '',
  )

  let liveUrl: string
  let slug: string
  if (urlFlag) {
    liveUrl = assertSafePublicHttpUrl(urlFlag).toString()
    slug = slugFlag || deriveSlugFromUrl(liveUrl)
  } else if (slugFlag) {
    assertSafePublicHttpUrl(baseUrlFlag)
    const cleanSlug = slugFlag.replace(/^\/+|\/+$/g, '')
    if (!cleanSlug) {
      throw new CliExecutionError({
        code: 'INVALID_SLUG',
        category: 'args',
        reason: 'Provided --slug is empty.',
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    liveUrl = assertSafePublicHttpUrl(
      `${baseUrlFlag}/early-access/${encodeURIComponent(cleanSlug)}`,
    ).toString()
    slug = cleanSlug
  } else {
    throw new CliExecutionError({
      code: 'MISSING_PREHEAT_TARGET',
      category: 'args',
      reason: 'Provide --url <https://...> or --slug <slug> for `discover smoke-test verify`.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const expectedOg = getStringFlag(ctx.flags, 'expected-og')?.trim() || undefined
  const expectedHero = getStringFlag(ctx.flags, 'expected-hero')?.trim() || undefined
  if (expectedOg) assertSafePublicHttpUrl(expectedOg)
  if (expectedHero) assertSafePublicHttpUrl(expectedHero)

  const smokeId = getStringFlag(ctx.flags, 'smoke-id')?.trim() || `smoke-${slug}`
  const titleOverride = getStringFlag(ctx.flags, 'title')?.trim() || undefined
  const allowIndexed = getBooleanFlag(ctx.flags, 'allow-indexed')
  const testEmail = getStringFlag(ctx.flags, 'test-email')?.trim() || undefined
  const runBrowser = getBooleanFlag(ctx.flags, 'browser') || Boolean(testEmail)
  const chromePath = getStringFlag(ctx.flags, 'chrome-path')?.trim() || undefined
  const outFlag = getStringFlag(ctx.flags, 'out')?.trim() || undefined
  const outDirFlag = getStringFlag(ctx.flags, 'out-dir')?.trim() || undefined
  const outPath = outFlag ? resolve(ctx.cwd, outFlag) : null
  const outDir = outDirFlag ? resolve(ctx.cwd, outDirFlag) : undefined

  const hookVariants = parseCsvList(getStringFlag(ctx.flags, 'hook'))
  const keyNumbers = parseCsvList(getStringFlag(ctx.flags, 'key-numbers'))
  const disclaimer = getStringFlag(ctx.flags, 'disclaimer')?.trim() || undefined
  const ctaLine = getStringFlag(ctx.flags, 'cta-line')?.trim() || undefined
  const languages = parseCsvList(getStringFlag(ctx.flags, 'languages'))

  const aspectRatioRaw = (getStringFlag(ctx.flags, 'aspect-ratio') ?? '9:16').trim()
  if (aspectRatioRaw !== '9:16' && aspectRatioRaw !== '16:9') {
    throw new CliExecutionError({
      code: 'INVALID_ASPECT_RATIO',
      category: 'args',
      reason: `Invalid --aspect-ratio "${aspectRatioRaw}". Expected "9:16" or "16:9".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const aspectRatio: PreheatAspectRatio = aspectRatioRaw

  const timeoutRaw = getStringFlag(ctx.flags, 'timeout-ms')
  let timeoutMs = DEFAULT_PREHEAT_TIMEOUT_MS
  if (timeoutRaw !== undefined && timeoutRaw.trim() !== '') {
    const parsed = Number.parseInt(timeoutRaw.trim(), 10)
    if (!Number.isFinite(parsed) || parsed < 1000 || parsed > 60_000) {
      throw new CliExecutionError({
        code: 'INVALID_TIMEOUT',
        category: 'args',
        reason: `Invalid --timeout-ms "${timeoutRaw}". Expected an integer between 1000 and 60000.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    timeoutMs = parsed
  }

  const captureTargetUrl = buildPreheatCaptureTargetUrl(liveUrl)
  const browserVerifyUrl = buildPreheatBrowserVerifyUrl(liveUrl)
  const dryRun = Boolean(ctx.dryRun || getBooleanFlag(ctx.flags, 'dry-run'))

  if (dryRun) {
    const res = okResult(DISCOVER_SMOKE_TEST_VERIFY_SPEC.id, {
      dry_run: true,
      env,
      schema_version: PREHEAT_HANDOFF_SCHEMA_VERSION,
      smoke_id: smokeId,
      slug,
      live_url: liveUrl,
      capture_target_url: captureTargetUrl,
      browser_verify_url: browserVerifyUrl,
      qa_headers: getQaHeaders(),
      allow_indexed: allowIndexed,
      browser_enabled: runBrowser,
      test_email: testEmail ?? null,
      expected_og: expectedOg ?? null,
      expected_hero: expectedHero ?? null,
      out_path: outPath,
      out_dir: outDir ?? null,
      planned_screenshots: outDir
        ? {
            desktop_before: join(outDir, 'desktop-before.png'),
            desktop_after: join(outDir, 'desktop-after.png'),
            mobile: join(outDir, 'mobile-390x844.png'),
          }
        : null,
      video_seed_preview: {
        target_languages: languages.length > 0 ? languages : ['en'],
        aspect_ratio: aspectRatio,
        duration_sec_range: [15, 35],
        capture_target_url: captureTargetUrl,
        hook_variants: hookVariants,
        key_numbers: keyNumbers,
        boundary_disclaimer: disclaimer ?? null,
        cta_line: ctaLine ?? null,
      },
      planned_checks: [
        'http_get_200_and_utm_preserved',
        allowIndexed ? 'robots_meta_optional' : 'robots_meta_noindex_required',
        'title_and_h1_present_decoded',
        'og_image_head_200_image_mime',
        expectedHero ? 'expected_hero_head_200_image_mime' : 'html_hero_img_head_if_present',
        'form_or_interactive_cta_present',
        'html_leak_scan_clean',
        ...(runBrowser
          ? [
              'playwright_desktop_1440x900_overflow_and_before_after_state',
              'playwright_mobile_390x844_overflow',
            ]
          : []),
        ...(testEmail ? ['qa_isolated_lead_submit_200_201_and_confirmation'] : []),
        'validate_preheat_handoff_v1',
      ],
    })
    res.envelope.execution = { mode: 'preview', remote_applied: false }
    return res
  }

  const htmlCheck = await verifyPreheatHtmlAndAssets({
    url: liveUrl,
    allowIndexed,
    expectedOg,
    expectedHero,
    timeoutMs,
    fetchFn: deps?.fetchFn,
  })

  let browserCheck: PreheatBrowserVerificationResult | null = null
  if (runBrowser) {
    browserCheck = await verifyPreheatBrowserInteractions({
      url: liveUrl,
      outDir,
      testEmail,
      chromePath,
      timeoutMs,
      browserRunner: deps?.browserRunner,
      loadPlaywright: deps?.loadPlaywright,
      fallbackChromiumResolver: deps?.fallbackChromiumResolver,
    })
  }

  const resolvedTitle = titleOverride || htmlCheck.h1 || htmlCheck.title || slug
  const handoff = buildPreheatHandoff({
    smokeId,
    slug,
    title: resolvedTitle,
    liveUrl,
    htmlCheck,
    browserCheck,
    hookVariants,
    keyNumbers,
    disclaimer,
    ctaLine,
    aspectRatio,
    targetLanguages: languages.length > 0 ? languages : ['en'],
  })

  const handoffValidation = validatePreheatHandoff(handoff)
  const failures = [
    ...htmlCheck.failures,
    ...(browserCheck?.failures ?? []),
    ...(handoffValidation.ok ? [] : handoffValidation.errors),
  ]
  const uniqueFailures = Array.from(new Set(failures))

  if (uniqueFailures.length > 0 || handoff.verification.overall_status !== 'verified') {
    handoff.verification.overall_status = 'failed'
    return gateFailedResult(
      DISCOVER_SMOKE_TEST_VERIFY_SPEC.id,
      {
        dry_run: false,
        env,
        verified: false,
        live_url: liveUrl,
        capture_target_url: captureTargetUrl,
        browser_verify_url: browserVerifyUrl,
        html_check: htmlCheck,
        browser_check: browserCheck,
        handoff,
        handoff_validation: handoffValidation,
        out_path: outPath,
        handoff_written: false,
        failures: uniqueFailures,
      },
      `Preheat verification failed (${uniqueFailures.length} gate failure(s)): ${uniqueFailures.join('; ')}`,
      'PREHEAT_VERIFY_GATE_FAILED',
      'Fix the reported preheat HTML/asset, robots noindex, viewport overflow, interaction state change, or QA isolation failures before running outreach or video capture.',
    )
  }

  let handoffWritten = false
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(handoff, null, 2)}\n`, 'utf8')
    handoffWritten = true
  }

  return okResult(
    DISCOVER_SMOKE_TEST_VERIFY_SPEC.id,
    {
      dry_run: false,
      env,
      verified: true,
      live_url: liveUrl,
      capture_target_url: captureTargetUrl,
      browser_verify_url: browserVerifyUrl,
      html_check: htmlCheck,
      browser_check: browserCheck,
      handoff,
      handoff_validation: handoffValidation,
      out_path: outPath,
      handoff_written: handoffWritten,
      failures: [],
    },
    { verdict: 'passed' },
  )
}
