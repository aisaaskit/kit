import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { CliExecutionError, okResult, type CommandResult } from '../../../core/envelope.js'
import type { CommandContext } from '../../../core/registry.js'
import { assertSafePublicHttpUrl } from '../../discover/shared.js'
import { resolveFallbackChromiumPath } from '../../project/business-journey.js'

const execFileAsync = promisify(execFile)

export interface PromoteMediaViewportSpec {
  id: 'desktop' | 'tablet' | 'mobile'
  width: number
  height: number
  filename: string
}

export const PROMOTE_MEDIA_VIEWPORTS: readonly PromoteMediaViewportSpec[] = [
  { id: 'desktop', width: 1440, height: 900, filename: 'desktop-1440x900.png' },
  { id: 'tablet', width: 768, height: 1024, filename: 'tablet-768x1024.png' },
  { id: 'mobile', width: 390, height: 844, filename: 'mobile-390x844.png' },
] as const

export const PROMOTE_MEDIA_OG_DIMENSIONS = {
  width: 1200,
  height: 630,
} as const

export const PROMOTE_MEDIA_BEFORE_AFTER_DIMENSIONS = {
  width: 1280,
  height: 720,
} as const

export const MACOS_GOOGLE_CHROME_PATH =
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

export const QA_ISOLATION_HEADERS = {
  'X-AISaaS-QA': '1',
} as const

export interface CapturedMediaAsset {
  kind: 'before_screenshot' | 'after_screenshot' | 'viewport_screenshot' | 'og_card'
  path: string
  width: number
  height: number
  bytes: number
}

export interface MediaLeakFinding {
  rule: string
  location: string
  sample: string
}

export interface MediaLeakScanResult {
  clean: boolean
  checked_locations: string[]
  findings: MediaLeakFinding[]
}

const MEDIA_LEAK_RULES: ReadonlyArray<{
  rule: string
  re: RegExp
  appliesTo: 'all' | 'text_only'
}> = [
  { rule: 'gf_ticket_fragment', re: /(?:#|\?|&)?gf_ticket=[A-Za-z0-9._~%-]*/i, appliesTo: 'all' },
  { rule: 'authorization_header', re: /\bAuthorization\s*:\s*\S+/i, appliesTo: 'all' },
  { rule: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}\b/i, appliesTo: 'all' },
  { rule: 'openai_or_stripe_secret', re: /\bsk-(?:live|test|proj)?[A-Za-z0-9_-]{16,}\b/, appliesTo: 'all' },
  { rule: 'github_pat_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/, appliesTo: 'all' },
  { rule: 'jwt_token', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, appliesTo: 'all' },
  { rule: 'query_secret_token', re: /[?&#](?:access_token|id_token|refresh_token|api_key|secret_key)=[^&#\s]+/i, appliesTo: 'all' },
  { rule: 'todo_replace_placeholder', re: /\bTODO_REPLACE\b/i, appliesTo: 'all' },
  { rule: 'rendered_undefined', re: /\bundefined\b/, appliesTo: 'text_only' },
  { rule: 'rendered_nan', re: /\bNaN\b/, appliesTo: 'text_only' },
]

function stripHtmlScriptsAndStyles(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function collectMetadataStrings(
  obj: Record<string, unknown>,
  prefix = 'metadata',
): Array<{ location: string; value: string }> {
  const out: Array<{ location: string; value: string }> = []
  for (const [k, v] of Object.entries(obj)) {
    const loc = `${prefix}.${k}`
    if (typeof v === 'string') {
      out.push({ location: loc, value: v })
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectMetadataStrings(v as Record<string, unknown>, loc))
    } else if (Array.isArray(v)) {
      v.forEach((item, idx) => {
        if (typeof item === 'string') {
          out.push({ location: `${loc}[${idx}]`, value: item })
        }
      })
    }
  }
  return out
}

/**
 * Deterministic leak scanner for visual capture artifacts, URLs, HTML, and metadata.
 * Blocks publication when tokens, `#gf_ticket=`, `Authorization:`, `undefined`, `NaN`, or `TODO_REPLACE` appear.
 */
export function scanMediaArtifactLeaks(input: {
  url?: string
  html?: string
  metadata?: Record<string, unknown>
  textSnippets?: readonly string[]
}): MediaLeakScanResult {
  const findings: MediaLeakFinding[] = []
  const checkedLocations: string[] = []
  const seen = new Set<string>()

  const scanText = (location: string, text: string, isRenderedText: boolean) => {
    if (!text) return
    checkedLocations.push(location)
    for (const rule of MEDIA_LEAK_RULES) {
      if (rule.appliesTo === 'text_only' && !isRenderedText) continue
      const m = rule.re.exec(text)
      if (!m) continue
      const sample = m[0].slice(0, 64)
      const key = `${rule.rule}|${location}|${sample}`
      if (seen.has(key)) continue
      seen.add(key)
      findings.push({
        rule: rule.rule,
        location,
        sample,
      })
    }
  }

  if (typeof input.url === 'string' && input.url.trim()) {
    scanText('url', input.url, true)
  }

  if (typeof input.html === 'string' && input.html.trim()) {
    // Scan raw HTML for credential/header/placeholder leaks
    scanText('html_raw', input.html, false)
    // Scan visible rendered text (without inline JS/CSS) for undefined/NaN leaks
    const visibleText = stripHtmlScriptsAndStyles(input.html)
    scanText('html_visible_text', visibleText, true)
  }

  if (input.metadata && typeof input.metadata === 'object') {
    for (const entry of collectMetadataStrings(input.metadata)) {
      scanText(entry.location, entry.value, true)
    }
  }

  if (Array.isArray(input.textSnippets)) {
    input.textSnippets.forEach((snippet, idx) => {
      if (typeof snippet === 'string' && snippet.trim()) {
        scanText(`text[${idx}]`, snippet, true)
      }
    })
  }

  return {
    clean: findings.length === 0,
    checked_locations: checkedLocations,
    findings,
  }
}

/**
 * Append `utm_source=qa` to a public capture URL so automated promo media captures
 * never pollute live production analytics funnels.
 */
export function buildQaIsolatedCaptureUrl(rawUrl: string): string {
  assertSafePublicHttpUrl(rawUrl)
  const parsed = new URL(rawUrl)
  parsed.searchParams.set('utm_source', 'qa')
  return parsed.toString()
}

export function resolvePromoteMediaChromePath(opts?: {
  explicitChromePath?: string
  existsFn?: (p: string) => boolean
  fallbackResolver?: () => string | undefined
}): { path?: string; explicit_missing?: boolean; checked: string[] } {
  const exists = opts?.existsFn ?? existsSync
  const checked: string[] = []

  const explicit = opts?.explicitChromePath?.trim()
  if (explicit) {
    checked.push(explicit)
    if (exists(explicit)) {
      return { path: explicit, checked }
    }
    return { path: undefined, explicit_missing: true, checked }
  }

  const directCandidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    process.env.CHROME_BIN,
    MACOS_GOOGLE_CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((c): c is string => typeof c === 'string' && c.trim().length > 0)

  for (const candidate of directCandidates) {
    checked.push(candidate)
    if (exists(candidate)) {
      return { path: candidate, checked }
    }
  }

  const fallback = (opts?.fallbackResolver ?? resolveFallbackChromiumPath)()
  if (fallback) {
    checked.push(fallback)
    if (exists(fallback)) {
      return { path: fallback, checked }
    }
  }

  return { path: undefined, checked }
}

export interface PromoteMediaFfmpegPlan {
  record_seconds: number
  mp4: {
    output_path: string
    codec: 'libx264'
    pixel_format: 'yuv420p'
    movflags: '+faststart'
    args: string[]
    command: string
  }
  gif: {
    output_path: string
    palette_path: string
    pass1_args: string[]
    pass2_args: string[]
    pass1_command: string
    pass2_command: string
  }
}

function quoteShellArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=+,-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

export function buildPromoteMediaFfmpegCommands(opts: {
  inputPath: string
  mp4Path: string
  gifPath: string
  palettePath: string
  recordSeconds?: number
  fps?: number
  width?: number
}): PromoteMediaFfmpegPlan {
  const recordSeconds = Math.max(3, Math.min(60, Math.round(opts.recordSeconds ?? 15)))
  const fps = Math.max(5, Math.min(30, Math.round(opts.fps ?? 12)))
  const width = Math.max(320, Math.min(1920, Math.round(opts.width ?? 960)))

  const mp4Args = [
    '-y',
    '-i',
    opts.inputPath,
    '-t',
    String(recordSeconds),
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-an',
    opts.mp4Path,
  ]

  const pass1Filter = `fps=${fps},scale=${width}:-1:flags=lanczos,palettegen=stats_mode=diff`
  const pass1Args = [
    '-y',
    '-i',
    opts.inputPath,
    '-t',
    String(recordSeconds),
    '-vf',
    pass1Filter,
    opts.palettePath,
  ]

  const pass2Filter = `fps=${fps},scale=${width}:-1:flags=lanczos [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=5`
  const pass2Args = [
    '-y',
    '-i',
    opts.inputPath,
    '-i',
    opts.palettePath,
    '-t',
    String(recordSeconds),
    '-lavfi',
    pass2Filter,
    opts.gifPath,
  ]

  return {
    record_seconds: recordSeconds,
    mp4: {
      output_path: opts.mp4Path,
      codec: 'libx264',
      pixel_format: 'yuv420p',
      movflags: '+faststart',
      args: mp4Args,
      command: `ffmpeg ${mp4Args.map(quoteShellArg).join(' ')}`,
    },
    gif: {
      output_path: opts.gifPath,
      palette_path: opts.palettePath,
      pass1_args: pass1Args,
      pass2_args: pass2Args,
      pass1_command: `ffmpeg ${pass1Args.map(quoteShellArg).join(' ')}`,
      pass2_command: `ffmpeg ${pass2Args.map(quoteShellArg).join(' ')}`,
    },
  }
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function renderOgCardSvg(input: {
  title: string
  subtitle: string
  domain: string
}): string {
  const safeTitle = escapeXml(input.title.trim().slice(0, 72))
  const safeSubtitle = escapeXml(input.subtitle.trim().slice(0, 120))
  const safeDomain = escapeXml(input.domain.trim().slice(0, 64))

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${PROMOTE_MEDIA_OG_DIMENSIONS.width}" height="${PROMOTE_MEDIA_OG_DIMENSIONS.height}" viewBox="0 0 ${PROMOTE_MEDIA_OG_DIMENSIONS.width} ${PROMOTE_MEDIA_OG_DIMENSIONS.height}">`,
    `  <defs>`,
    `    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">`,
    `      <stop offset="0%" stop-color="#0f172a"/>`,
    `      <stop offset="100%" stop-color="#1e293b"/>`,
    `    </linearGradient>`,
    `  </defs>`,
    `  <rect width="1200" height="630" fill="url(#bg)"/>`,
    `  <rect x="48" y="48" width="1104" height="534" rx="24" fill="#111827" stroke="#334155" stroke-width="2"/>`,
    `  <text x="96" y="136" fill="#38bdf8" font-family="system-ui,-apple-system,sans-serif" font-size="28" font-weight="600">${safeDomain}</text>`,
    `  <text x="96" y="270" fill="#f8fafc" font-family="system-ui,-apple-system,sans-serif" font-size="56" font-weight="700">${safeTitle}</text>`,
    `  <text x="96" y="352" fill="#cbd5e1" font-family="system-ui,-apple-system,sans-serif" font-size="30" font-weight="400">${safeSubtitle}</text>`,
    `  <rect x="96" y="460" width="320" height="56" rx="12" fill="#0ea5e9"/>`,
    `  <text x="128" y="497" fill="#0f172a" font-family="system-ui,-apple-system,sans-serif" font-size="24" font-weight="700">Try instant live preview</text>`,
    `</svg>`,
  ].join('\n')
}

export interface BeforeAfterCapturePlan {
  width: number
  height: number
  before_url: string
  after_url: string | null
  qa_headers: Readonly<Record<string, string>>
  chrome_path: string | null
  before_path: string
  after_path: string
  after_capture_mode:
    | 'pending'
    | 'after_url'
    | 'sample_click'
    | 'skipped_no_sample_trigger'
    | 'unavailable'
}

export interface PromoteMediaPlan {
  url: string
  domain: string
  out_dir: string
  dry_run: boolean
  title: string
  og_subtitle: string
  capture_before_after: boolean
  before_after?: BeforeAfterCapturePlan
  captured_assets: CapturedMediaAsset[]
  viewports: Array<PromoteMediaViewportSpec & { output_path: string; captured: boolean }>
  og_card: {
    width: number
    height: number
    svg_path: string
    png_path: string
    svg_written: boolean
    png_captured: boolean
  }
  ffmpeg: PromoteMediaFfmpegPlan
  leak_scan: MediaLeakScanResult
  capture_status:
    | 'dry_run'
    | 'captured'
    | 'playwright_unavailable'
    | 'chrome_unavailable'
    | 'capture_error'
  chrome_hint?: string
  notices: string[]
}

export function buildPromoteMediaPlan(opts: {
  url: string
  outDir: string
  recordSeconds?: number
  title?: string
  ogSubtitle?: string
  dryRun: boolean
  captureBeforeAfter?: boolean
  afterUrl?: string
  chromePath?: string
}): PromoteMediaPlan {
  assertSafePublicHttpUrl(opts.url)
  if (opts.afterUrl) {
    assertSafePublicHttpUrl(opts.afterUrl)
  }
  const parsedUrl = new URL(opts.url)
  const domain = parsedUrl.hostname.replace(/^www\./, '')
  const outDir = resolve(opts.outDir)
  const title = opts.title?.trim() || domain
  const ogSubtitle =
    opts.ogSubtitle?.trim() || 'Instant zero-login web workflow preview & export'

  const leakScan = scanMediaArtifactLeaks({
    url: opts.url,
    metadata: { title, og_subtitle: ogSubtitle, domain },
    ...(opts.afterUrl ? { textSnippets: [opts.afterUrl] } : {}),
  })

  const rawVideoInput = join(outDir, 'demo-raw.webm')
  const mp4Path = join(outDir, 'demo.mp4')
  const gifPath = join(outDir, 'demo.gif')
  const palettePath = join(outDir, 'palette.png')

  const ffmpeg = buildPromoteMediaFfmpegCommands({
    inputPath: rawVideoInput,
    mp4Path,
    gifPath,
    palettePath,
    recordSeconds: opts.recordSeconds ?? 15,
  })

  const captureBeforeAfter = Boolean(opts.captureBeforeAfter)
  const beforeAfter: BeforeAfterCapturePlan | undefined = captureBeforeAfter
    ? {
        width: PROMOTE_MEDIA_BEFORE_AFTER_DIMENSIONS.width,
        height: PROMOTE_MEDIA_BEFORE_AFTER_DIMENSIONS.height,
        before_url: buildQaIsolatedCaptureUrl(opts.url),
        after_url: opts.afterUrl ? buildQaIsolatedCaptureUrl(opts.afterUrl) : null,
        qa_headers: { ...QA_ISOLATION_HEADERS },
        chrome_path: opts.chromePath?.trim() || null,
        before_path: join(outDir, 'before-1280x720.png'),
        after_path: join(outDir, 'after-1280x720.png'),
        after_capture_mode: 'pending',
      }
    : undefined

  return {
    url: opts.url,
    domain,
    out_dir: outDir,
    dry_run: opts.dryRun,
    title,
    og_subtitle: ogSubtitle,
    capture_before_after: captureBeforeAfter,
    ...(beforeAfter ? { before_after: beforeAfter } : {}),
    captured_assets: [],
    viewports: PROMOTE_MEDIA_VIEWPORTS.map((vp) => ({
      ...vp,
      output_path: join(outDir, vp.filename),
      captured: false,
    })),
    og_card: {
      width: PROMOTE_MEDIA_OG_DIMENSIONS.width,
      height: PROMOTE_MEDIA_OG_DIMENSIONS.height,
      svg_path: join(outDir, 'og-card.svg'),
      png_path: join(outDir, 'og-card.png'),
      svg_written: false,
      png_captured: false,
    },
    ffmpeg,
    leak_scan: leakScan,
    capture_status: 'dry_run',
    notices: [],
  }
}

export interface PromoteMediaPlaywrightPageLike {
  goto: (url: string, opts?: Record<string, unknown>) => Promise<unknown>
  setContent: (html: string) => Promise<void>
  content: () => Promise<string>
  title: () => Promise<string>
  url: () => string
  screenshot: (opts: Record<string, unknown>) => Promise<Buffer>
  setViewportSize: (size: { width: number; height: number }) => Promise<void>
  locator?: (selector: string) => {
    first: () => {
      isVisible: (opts?: Record<string, unknown>) => Promise<boolean>
      click: (opts?: Record<string, unknown>) => Promise<void>
    }
  }
  waitForTimeout?: (ms: number) => Promise<void>
}

export interface PromoteMediaPlaywrightChromiumLike {
  launch: (opts?: Record<string, unknown>) => Promise<{
    newContext: (opts?: Record<string, unknown>) => Promise<{
      newPage: () => Promise<PromoteMediaPlaywrightPageLike>
      close: () => Promise<void>
    }>
    close: () => Promise<void>
  }>
}

export interface ExecutePromoteMediaDeps {
  loadPlaywright?: () => Promise<PromoteMediaPlaywrightChromiumLike | null>
  execChromeScreenshot?: (args: {
    chromePath: string
    url: string
    outputPath: string
    width: number
    height: number
  }) => Promise<void>
  existsFn?: (p: string) => boolean
  fallbackResolver?: () => string | undefined
  statFn?: (p: string) => { size: number }
}

async function tryLoadPlaywrightChromium(): Promise<PromoteMediaPlaywrightChromiumLike | null> {
  for (const modName of ['playwright-core', 'playwright'] as const) {
    try {
      const mod = (await import(modName)) as {
        chromium?: { launch: (opts?: Record<string, unknown>) => Promise<unknown> }
        default?: { chromium?: { launch: (opts?: Record<string, unknown>) => Promise<unknown> } }
      }
      const chromium = mod.chromium ?? mod.default?.chromium
      if (chromium && typeof chromium.launch === 'function') {
        return chromium as PromoteMediaPlaywrightChromiumLike
      }
    } catch {
      // module not installed
    }
  }
  return null
}

async function defaultExecChromeScreenshot(args: {
  chromePath: string
  url: string
  outputPath: string
  width: number
  height: number
}): Promise<void> {
  await execFileAsync(
    args.chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      '--virtual-time-budget=3000',
      `--window-size=${args.width},${args.height}`,
      `--screenshot=${args.outputPath}`,
      args.url,
    ],
    { timeout: 30_000 },
  )
}

const SAMPLE_TRIGGER_SELECTORS = [
  '[data-sample-trigger]',
  '[data-sample]',
  '[data-demo]',
  'button:has-text("Try sample")',
  'button:has-text("Load sample")',
  'button:has-text("Try example")',
  'button:has-text("Sample")',
] as const

function safeFileBytes(
  filePath: string,
  buf?: Buffer,
  statFn: (p: string) => { size: number } = statSync,
): number {
  try {
    return statFn(filePath).size
  } catch {
    return buf ? buf.byteLength : 0
  }
}

export async function executePromoteMedia(
  opts: {
    url: string
    outDir: string
    recordSeconds?: number
    title?: string
    ogSubtitle?: string
    dryRun: boolean
    captureBeforeAfter?: boolean
    afterUrl?: string
    chromePath?: string
  },
  deps?: ExecutePromoteMediaDeps,
): Promise<PromoteMediaPlan> {
  const chromeProbe = resolvePromoteMediaChromePath({
    explicitChromePath: opts.chromePath,
    existsFn: deps?.existsFn,
    fallbackResolver: deps?.fallbackResolver,
  })
  const plan = buildPromoteMediaPlan({
    ...opts,
    chromePath: chromeProbe.path ?? opts.chromePath,
  })

  if (!plan.leak_scan.clean) {
    throw new CliExecutionError({
      code: 'MEDIA_LEAK_DETECTED',
      category: 'gate',
      reason: `Media artifact leak scanner detected ${plan.leak_scan.findings.length} leak(s): ${plan.leak_scan.findings.map((f) => `${f.rule}@${f.location}`).join(', ')}`,
      exitCode: EXIT_CODES.GATE_FAILED,
      retryable: false,
      hint: 'Remove sensitive tokens, query secrets, #gf_ticket fragments, or unresolved undefined/NaN/TODO_REPLACE text before generating promo media.',
      data: plan,
    })
  }

  if (opts.dryRun) {
    return plan
  }

  mkdirSync(plan.out_dir, { recursive: true })
  const ogSvg = renderOgCardSvg({
    title: plan.title,
    subtitle: plan.og_subtitle,
    domain: plan.domain,
  })
  writeFileSync(plan.og_card.svg_path, ogSvg, 'utf8')
  plan.og_card.svg_written = true

  const statFn = deps?.statFn ?? statSync
  const loadPlaywright = deps?.loadPlaywright ?? tryLoadPlaywrightChromium

  // Explicit --chrome-path that does not exist -> graceful actionable hint
  if (chromeProbe.explicit_missing) {
    plan.capture_status = 'chrome_unavailable'
    plan.chrome_hint = `Specified --chrome-path "${opts.chromePath}" was not found. Install Google Chrome (${MACOS_GOOGLE_CHROME_PATH}), pass a valid --chrome-path <binary>, or install Playwright Chromium via \`npx playwright install chromium\`.`
    if (plan.before_after) {
      plan.before_after.chrome_path = null
      plan.before_after.after_capture_mode = 'unavailable'
    }
    plan.notices.push(plan.chrome_hint)
    return plan
  }

  const chromium = await loadPlaywright()

  // Before/After 1280x720 QA-isolated capture mode
  if (plan.capture_before_after && plan.before_after) {
    const ba = plan.before_after
    if (chromium) {
      let browser: Awaited<ReturnType<PromoteMediaPlaywrightChromiumLike['launch']>> | undefined
      try {
        browser = await chromium.launch({
          headless: true,
          ...(chromeProbe.path ? { executablePath: chromeProbe.path } : {}),
        })
        const context = await browser.newContext({
          viewport: { width: ba.width, height: ba.height },
          extraHTTPHeaders: { ...QA_ISOLATION_HEADERS },
        })
        const page = await context.newPage()

        await page.goto(ba.before_url, { waitUntil: 'networkidle', timeout: 25_000 })
        const beforeHtml = await page.content()
        const beforeTitle = await page.title()
        const beforeFinalUrl = page.url()
        const beforeLeakScan = scanMediaArtifactLeaks({
          url: beforeFinalUrl,
          html: beforeHtml,
          metadata: {
            title: plan.title,
            captured_title: beforeTitle,
            og_subtitle: plan.og_subtitle,
            domain: plan.domain,
          },
        })
        plan.leak_scan = beforeLeakScan
        if (!beforeLeakScan.clean) {
          throw new CliExecutionError({
            code: 'MEDIA_LEAK_DETECTED',
            category: 'gate',
            reason: `Captured page failed media leak scan (${beforeLeakScan.findings.length} finding(s)): ${beforeLeakScan.findings.map((f) => `${f.rule}@${f.location}`).join(', ')}`,
            exitCode: EXIT_CODES.GATE_FAILED,
            retryable: false,
            hint: 'Fix sensitive token/placeholder/undefined leaks on the live page before publishing promo visuals.',
            data: plan,
          })
        }

        const beforeBuf = await page.screenshot({ path: ba.before_path, fullPage: false })
        plan.captured_assets.push({
          kind: 'before_screenshot',
          path: ba.before_path,
          width: ba.width,
          height: ba.height,
          bytes: safeFileBytes(ba.before_path, beforeBuf, statFn),
        })

        // Capture after state (either explicit --after-url or safe sample trigger on page)
        if (ba.after_url) {
          await page.goto(ba.after_url, { waitUntil: 'networkidle', timeout: 25_000 })
          const afterHtml = await page.content()
          const afterFinalUrl = page.url()
          const afterLeakScan = scanMediaArtifactLeaks({
            url: afterFinalUrl,
            html: afterHtml,
            metadata: { title: plan.title, domain: plan.domain },
          })
          if (!afterLeakScan.clean) {
            plan.leak_scan = afterLeakScan
            throw new CliExecutionError({
              code: 'MEDIA_LEAK_DETECTED',
              category: 'gate',
              reason: `Captured after-state page failed media leak scan (${afterLeakScan.findings.length} finding(s)): ${afterLeakScan.findings.map((f) => `${f.rule}@${f.location}`).join(', ')}`,
              exitCode: EXIT_CODES.GATE_FAILED,
              retryable: false,
              hint: 'Fix sensitive token/placeholder/undefined leaks on the after-state page before publishing promo visuals.',
              data: plan,
            })
          }
          const afterBuf = await page.screenshot({ path: ba.after_path, fullPage: false })
          ba.after_capture_mode = 'after_url'
          plan.captured_assets.push({
            kind: 'after_screenshot',
            path: ba.after_path,
            width: ba.width,
            height: ba.height,
            bytes: safeFileBytes(ba.after_path, afterBuf, statFn),
          })
        } else if (typeof page.locator === 'function') {
          let triggeredSample = false
          for (const selector of SAMPLE_TRIGGER_SELECTORS) {
            try {
              const target = page.locator(selector).first()
              if (await target.isVisible({ timeout: 1_000 })) {
                await target.click({ timeout: 3_000 })
                if (typeof page.waitForTimeout === 'function') {
                  await page.waitForTimeout(800)
                }
                triggeredSample = true
                break
              }
            } catch {
              // selector not present or clickable
            }
          }
          if (triggeredSample) {
            const afterBuf = await page.screenshot({ path: ba.after_path, fullPage: false })
            ba.after_capture_mode = 'sample_click'
            plan.captured_assets.push({
              kind: 'after_screenshot',
              path: ba.after_path,
              width: ba.width,
              height: ba.height,
              bytes: safeFileBytes(ba.after_path, afterBuf, statFn),
            })
          } else {
            ba.after_capture_mode = 'skipped_no_sample_trigger'
            plan.notices.push(
              'Captured before-1280x720.png; no --after-url provided and no interactive sample trigger matched on page.',
            )
          }
        } else {
          ba.after_capture_mode = 'skipped_no_sample_trigger'
        }

        await context.close()
        plan.capture_status = 'captured'
      } catch (err) {
        if (err instanceof CliExecutionError) throw err
        plan.capture_status = 'capture_error'
        plan.notices.push(
          `Headless before/after capture failed (${err instanceof Error ? err.message : String(err)}); kept og-card.svg and FFmpeg studio commands.`,
        )
      } finally {
        if (browser) {
          await browser.close().catch(() => {})
        }
      }
      return plan
    }

    // Fallback: direct local Chrome/Chromium CLI headless screenshot when Playwright is not installed
    if (chromeProbe.path) {
      const execScreenshot = deps?.execChromeScreenshot ?? defaultExecChromeScreenshot
      try {
        await execScreenshot({
          chromePath: chromeProbe.path,
          url: ba.before_url,
          outputPath: ba.before_path,
          width: ba.width,
          height: ba.height,
        })
        plan.captured_assets.push({
          kind: 'before_screenshot',
          path: ba.before_path,
          width: ba.width,
          height: ba.height,
          bytes: safeFileBytes(ba.before_path, undefined, statFn),
        })

        if (ba.after_url) {
          await execScreenshot({
            chromePath: chromeProbe.path,
            url: ba.after_url,
            outputPath: ba.after_path,
            width: ba.width,
            height: ba.height,
          })
          ba.after_capture_mode = 'after_url'
          plan.captured_assets.push({
            kind: 'after_screenshot',
            path: ba.after_path,
            width: ba.width,
            height: ba.height,
            bytes: safeFileBytes(ba.after_path, undefined, statFn),
          })
        } else {
          ba.after_capture_mode = 'skipped_no_sample_trigger'
        }

        plan.capture_status = 'captured'
        plan.notices.push(
          'Captured 1280x720 screenshot(s) via local Chrome headless CLI with utm_source=qa (install playwright-core for automatic X-AISaaS-QA header injection and sample-click interaction).',
        )
      } catch (err) {
        plan.capture_status = 'capture_error'
        plan.notices.push(
          `Local Chrome headless screenshot failed (${err instanceof Error ? err.message : String(err)}); kept og-card.svg and FFmpeg studio commands.`,
        )
      }
      return plan
    }

    // Neither Playwright nor local Chrome/Chromium binary available -> fail gracefully with actionable hint
    plan.capture_status = 'chrome_unavailable'
    ba.after_capture_mode = 'unavailable'
    plan.chrome_hint = `No local Chrome/Chromium or Playwright binary detected. Install Google Chrome (${MACOS_GOOGLE_CHROME_PATH}), pass --chrome-path <binary>, or run \`npx playwright install chromium\`.`
    plan.notices.push(plan.chrome_hint)
    return plan
  }

  // Standard 3-viewport + OG card media capture mode
  if (!chromium) {
    plan.capture_status = 'playwright_unavailable'
    plan.notices.push(
      'Playwright is unavailable in this environment; wrote 1200x630 og-card.svg and generated deterministic FFmpeg MP4/GIF studio commands.',
    )
    return plan
  }

  const executablePath = chromeProbe.path
  let browser: Awaited<ReturnType<PromoteMediaPlaywrightChromiumLike['launch']>> | undefined
  try {
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    })
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { ...QA_ISOLATION_HEADERS },
    })
    const page = await context.newPage()
    await page.goto(buildQaIsolatedCaptureUrl(plan.url), { waitUntil: 'networkidle', timeout: 25_000 })
    const capturedHtml = await page.content()
    const capturedTitle = await page.title()
    const finalUrl = page.url()

    const pageLeakScan = scanMediaArtifactLeaks({
      url: finalUrl,
      html: capturedHtml,
      metadata: {
        title: plan.title,
        captured_title: capturedTitle,
        og_subtitle: plan.og_subtitle,
        domain: plan.domain,
      },
    })
    plan.leak_scan = pageLeakScan
    if (!pageLeakScan.clean) {
      throw new CliExecutionError({
        code: 'MEDIA_LEAK_DETECTED',
        category: 'gate',
        reason: `Captured page failed media leak scan (${pageLeakScan.findings.length} finding(s)): ${pageLeakScan.findings.map((f) => `${f.rule}@${f.location}`).join(', ')}`,
        exitCode: EXIT_CODES.GATE_FAILED,
        retryable: false,
        hint: 'Fix sensitive token/placeholder/undefined leaks on the live page before publishing promo visuals.',
        data: plan,
      })
    }

    for (const vp of plan.viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      const buf = await page.screenshot({ path: vp.output_path, fullPage: false })
      vp.captured = true
      plan.captured_assets.push({
        kind: 'viewport_screenshot',
        path: vp.output_path,
        width: vp.width,
        height: vp.height,
        bytes: safeFileBytes(vp.output_path, buf, statFn),
      })
    }

    // Render 1200x630 OG card PNG via headless page
    const ogPage = await context.newPage()
    await ogPage.setViewportSize(PROMOTE_MEDIA_OG_DIMENSIONS)
    await ogPage.setContent(
      `<!doctype html><html><body style="margin:0;padding:0;overflow:hidden;">${ogSvg}</body></html>`,
    )
    const ogBuf = await ogPage.screenshot({ path: plan.og_card.png_path, fullPage: false })
    plan.og_card.png_captured = true
    plan.captured_assets.push({
      kind: 'og_card',
      path: plan.og_card.png_path,
      width: PROMOTE_MEDIA_OG_DIMENSIONS.width,
      height: PROMOTE_MEDIA_OG_DIMENSIONS.height,
      bytes: safeFileBytes(plan.og_card.png_path, ogBuf, statFn),
    })

    await context.close()
    plan.capture_status = 'captured'
  } catch (err) {
    if (err instanceof CliExecutionError) throw err
    plan.capture_status = 'capture_error'
    plan.notices.push(
      `Headless Chromium capture failed (${err instanceof Error ? err.message : String(err)}); kept og-card.svg and FFmpeg studio commands.`,
    )
  } finally {
    if (browser) {
      await browser.close().catch(() => {})
    }
  }

  return plan
}

export const PROMOTE_MEDIA_SPEC: CommandSpec = {
  id: 'growth.promote.media',
  path: ['growth', 'promote', 'media'],
  summary:
    'Generate deterministic visual promo studio plan & artifacts (3-viewport or 1280x720 before/after QA-isolated screenshots, 1200x630 OG card, H.264 +faststart MP4 & 2-pass palette GIF FFmpeg commands, and leak scan)',
  risk: 'low',
  effects: { local: 'write', remote: 'read' },
  auth: 'optional',
  permissions: ['workspace.write', 'network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Public target URL to capture visuals and OG card for' },
      'after-url': {
        type: 'string',
        description: 'Optional second public URL (e.g. sample result state) captured as after-1280x720.png when --capture-before-after is set',
      },
      'capture-before-after': {
        type: 'boolean',
        description:
          'Capture 1280x720 before/after PNG screenshots via headless Chrome/Chromium into .aisaas/media/<project>/ with QA analytics isolation (utm_source=qa & X-AISaaS-QA: 1)',
      },
      'out-dir': {
        type: 'string',
        description: 'Output directory for screenshots, OG card, and FFmpeg artifacts (default: .aisaas/media)',
      },
      'output-dir': {
        type: 'string',
        description: 'Alias for --out-dir; output directory for captured screenshots (default with --capture-before-after: .aisaas/media/<project>)',
      },
      'chrome-path': {
        type: 'string',
        description: 'Explicit local Chrome or Chromium executable path override for headless capture',
      },
      'record-seconds': {
        type: 'integer',
        minimum: 3,
        maximum: 60,
        default: 15,
        description: 'Target demo clip duration in seconds for FFmpeg MP4/GIF commands (default: 15)',
      },
      title: { type: 'string', description: 'Optional OG card title override' },
      'og-subtitle': { type: 'string', description: 'Optional OG card subtitle override' },
      project: { type: 'string', description: 'Optional project ID (used for .aisaas/media/<project>/ default output path)' },
      dir: { type: 'string', description: 'Optional local project directory' },
    },
    required: ['url'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      out_dir: { type: 'string' },
      dry_run: { type: 'boolean' },
      capture_before_after: { type: 'boolean' },
      before_after: { type: 'object' },
      captured_assets: { type: 'array' },
      viewports: { type: 'array' },
      og_card: { type: 'object' },
      ffmpeg: { type: 'object' },
      leak_scan: { type: 'object' },
      capture_status: { type: 'string' },
      chrome_hint: { type: 'string' },
    },
  },
  useWhen: [
    'Generating launch screenshots (desktop/tablet/mobile or 1280x720 before/after), 1200x630 OG cards, and safe MP4/GIF FFmpeg recipes with automated secret/placeholder leak scanning',
  ],
  avoidWhen: ['Running full functional QA walkthroughs (use `aisaaskit project qa walkthrough`)'],
  examples: [
    'aisaaskit growth promote media --url https://example.com --dry-run --json',
    'aisaaskit growth promote media --url https://example.com --project my-app --capture-before-after --dry-run --json',
    'aisaaskit growth promote media --url https://example.com --out-dir ./media --record-seconds 15 --title "My Tool" --og-subtitle "Zero-login preview" --json',
  ],
}

export async function handlePromoteMediaCommand(ctx: CommandContext): Promise<CommandResult> {
  const url = (getStringFlag(ctx.flags, 'url') ?? ctx.positionals[0] ?? '').trim()
  if (!url) {
    throw new CliExecutionError({
      code: 'MISSING_URL',
      category: 'args',
      reason: 'Required --url <publicUrl> is missing for `aisaaskit growth promote media`.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const captureBeforeAfter = getBooleanFlag(ctx.flags, 'capture-before-after')
  const afterUrl = getStringFlag(ctx.flags, 'after-url')?.trim() || undefined
  const chromePath = getStringFlag(ctx.flags, 'chrome-path')?.trim() || undefined
  const outDirFlag = (getStringFlag(ctx.flags, 'output-dir') ?? getStringFlag(ctx.flags, 'out-dir'))?.trim()
  const baseDir = ctx.projectDir ?? getStringFlag(ctx.flags, 'dir') ?? ctx.cwd
  const projectSlugRaw = (ctx.project ?? getStringFlag(ctx.flags, 'project') ?? '').trim()

  let outDir: string
  if (outDirFlag) {
    outDir = resolve(ctx.cwd, outDirFlag)
  } else if (captureBeforeAfter) {
    let derivedSlug = projectSlugRaw
    if (!derivedSlug) {
      try {
        derivedSlug = new URL(url).hostname.replace(/^www\./i, '')
      } catch {
        derivedSlug = 'site'
      }
    }
    const safeSlug =
      derivedSlug
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64) || 'site'
    outDir = resolve(baseDir, '.aisaas', 'media', safeSlug)
  } else {
    outDir = resolve(baseDir, '.aisaas', 'media')
  }

  const recordSecondsRaw = getStringFlag(ctx.flags, 'record-seconds')
  const recordSeconds = recordSecondsRaw ? Number.parseInt(recordSecondsRaw, 10) : 15
  const title = getStringFlag(ctx.flags, 'title')?.trim() || undefined
  const ogSubtitle = getStringFlag(ctx.flags, 'og-subtitle')?.trim() || undefined

  const result = await executePromoteMedia({
    url,
    outDir,
    recordSeconds: Number.isFinite(recordSeconds) ? recordSeconds : 15,
    title,
    ogSubtitle,
    dryRun: ctx.dryRun,
    captureBeforeAfter,
    afterUrl,
    chromePath,
  })

  return okResult(PROMOTE_MEDIA_SPEC.id, result, {
    notices: result.notices.length > 0 ? result.notices : undefined,
  })
}
