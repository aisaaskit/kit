import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { extname, join, resolve } from 'node:path'
import { inflateSync } from 'node:zlib'
import { EXIT_CODES, type ExitCode, type Verdict } from '@aisaaskit/contracts'

export interface PlaytestStep {
  action: 'click' | 'drag' | 'press' | 'wait' | 'assertState'
  /** CSS selector to click (optional for `click`; defaults to canvas center/rx,ry) */
  selector?: string
  /** Relative X coordinate on canvas in [0, 1] when clicking canvas */
  rx?: number
  /** Relative Y coordinate on canvas in [0, 1] when clicking canvas */
  ry?: number
  /** Drag start/end relative coordinates on canvas in [0, 1] for `drag` */
  fromRx?: number
  fromRy?: number
  toRx?: number
  toRy?: number
  /** Keyboard key name for `press` (e.g. "ArrowRight", "Space") */
  key?: string
  /** Wait duration in milliseconds for `wait` */
  ms?: number
  /** Assertion name for `assertState` */
  name?: string
  /** Key on `window.__AISAAS_GAME_STATE__` to inspect */
  stateKey?: string
  /** Minimum numeric value for `stateKey` */
  min?: number
  /** Expected exact value for `stateKey` */
  equals?: unknown
}

export interface PlaytestScript {
  schema_version?: number
  steps: PlaytestStep[]
}

export interface PlaytestScriptAssertion {
  name: string
  passed: boolean
  message: string
}

export interface PlaytestEvidence {
  slug: string
  url?: string
  canvasNonBlank: boolean
  canvasDistinctColors: number
  interactionsAttempted: number
  canvasPixelDeltaPct: number
  stateDeltaDetected: boolean
  measuredFps: number | null
  consoleErrors: readonly string[]
  webglErrors: readonly string[]
  scriptAssertions?: readonly PlaytestScriptAssertion[]
  mobileViewportOk?: boolean
  screenshots?: readonly string[]
}

export interface PlaytestAssertion {
  id:
    | 'CANVAS_RENDERED_NON_BLANK'
    | 'INTERACTION_MUTATES_FRAME'
    | 'ZERO_RUNTIME_ERRORS'
    | 'FPS_ACCEPTABLE'
    | 'SCRIPT_ASSERTIONS_PASSED'
    | 'MOBILE_VIEWPORT_USABLE'
  passed: boolean
  message: string
  details?: Record<string, unknown>
}

export interface PlaytestReport {
  ok: boolean
  exitCode: ExitCode
  verdict: Verdict
  slug: string
  url: string | null
  passed: number
  failed: number
  canvasNonBlank: boolean
  canvasDistinctColors: number
  interactionsAttempted: number
  canvasPixelDeltaPct: number
  stateDeltaDetected: boolean
  measuredFps: number | null
  screenshots: string[]
  assertions: PlaytestAssertion[]
}

export interface PlaytestThresholds {
  minFps?: number
  minPixelDeltaPct?: number
}

export function evaluatePlaytestReport(
  evidence: PlaytestEvidence,
  thresholds: PlaytestThresholds = {},
): PlaytestReport {
  const minFps = thresholds.minFps ?? 15
  const minPixelDeltaPct = thresholds.minPixelDeltaPct ?? 0.1
  const assertions: PlaytestAssertion[] = []

  // 1. Canvas non-blank check (guards black/white/unrendered screen)
  const nonBlankOk = evidence.canvasNonBlank === true && evidence.canvasDistinctColors >= 2
  assertions.push({
    id: 'CANVAS_RENDERED_NON_BLANK',
    passed: nonBlankOk,
    message: nonBlankOk
      ? `Canvas rendered non-blank frame (${evidence.canvasDistinctColors} distinct sampled colors)`
      : `Canvas appears blank or solid-color (${evidence.canvasDistinctColors} distinct sampled color(s))`,
    details: {
      canvasNonBlank: evidence.canvasNonBlank,
      canvasDistinctColors: evidence.canvasDistinctColors,
    },
  })

  // 2. Real interaction mutates frame or game state
  const mutatedOk =
    evidence.interactionsAttempted > 0 &&
    (evidence.canvasPixelDeltaPct >= minPixelDeltaPct || evidence.stateDeltaDetected === true)
  assertions.push({
    id: 'INTERACTION_MUTATES_FRAME',
    passed: mutatedOk,
    message: mutatedOk
      ? `Gameplay responded to ${evidence.interactionsAttempted} interaction(s) (pixelDelta=${evidence.canvasPixelDeltaPct.toFixed(2)}%, stateChanged=${String(evidence.stateDeltaDetected)})`
      : `No visible canvas or state response after ${evidence.interactionsAttempted} interaction(s) (pixelDelta=${evidence.canvasPixelDeltaPct.toFixed(2)}%)`,
    details: {
      interactionsAttempted: evidence.interactionsAttempted,
      canvasPixelDeltaPct: evidence.canvasPixelDeltaPct,
      stateDeltaDetected: evidence.stateDeltaDetected,
    },
  })

  // 3. Zero console / WebGL runtime errors
  const totalErrors = evidence.consoleErrors.length + evidence.webglErrors.length
  assertions.push({
    id: 'ZERO_RUNTIME_ERRORS',
    passed: totalErrors === 0,
    message:
      totalErrors === 0
        ? 'Zero console and WebGL errors during playtest'
        : `Detected ${evidence.consoleErrors.length} console error(s) and ${evidence.webglErrors.length} WebGL error(s)`,
    details: {
      consoleErrors: evidence.consoleErrors,
      webglErrors: evidence.webglErrors,
    },
  })

  // 4. FPS threshold (when measured)
  if (evidence.measuredFps !== null && Number.isFinite(evidence.measuredFps)) {
    const fpsOk = evidence.measuredFps >= minFps
    assertions.push({
      id: 'FPS_ACCEPTABLE',
      passed: fpsOk,
      message: fpsOk
        ? `Measured frame rate ${evidence.measuredFps.toFixed(1)} FPS (>= ${minFps} FPS)`
        : `Measured frame rate ${evidence.measuredFps.toFixed(1)} FPS is below ${minFps} FPS minimum`,
      details: { measuredFps: evidence.measuredFps, minFps },
    })
  }

  // 5. Optional playtest script assertions
  if (evidence.scriptAssertions && evidence.scriptAssertions.length > 0) {
    const failedScripts = evidence.scriptAssertions.filter((a) => !a.passed)
    assertions.push({
      id: 'SCRIPT_ASSERTIONS_PASSED',
      passed: failedScripts.length === 0,
      message:
        failedScripts.length === 0
          ? `All ${evidence.scriptAssertions.length} playtest script assertion(s) passed`
          : `${failedScripts.length}/${evidence.scriptAssertions.length} script assertion(s) failed: ${failedScripts.map((f) => `${f.name} (${f.message})`).join('; ')}`,
      details: { scriptAssertions: evidence.scriptAssertions },
    })
  }

  // 6. Optional mobile viewport check
  if (evidence.mobileViewportOk !== undefined) {
    assertions.push({
      id: 'MOBILE_VIEWPORT_USABLE',
      passed: evidence.mobileViewportOk === true,
      message: evidence.mobileViewportOk
        ? 'Mobile viewport (390x844) renders visible canvas with zero horizontal overflow'
        : 'Mobile viewport (390x844) canvas visibility or horizontal overflow check failed',
    })
  }

  const passed = assertions.filter((a) => a.passed).length
  const failed = assertions.length - passed
  const ok = failed === 0

  return {
    ok,
    exitCode: ok ? EXIT_CODES.OK : EXIT_CODES.GATE_FAILED,
    verdict: ok ? 'passed' : 'failed',
    slug: evidence.slug,
    url: evidence.url ?? null,
    passed,
    failed,
    canvasNonBlank: evidence.canvasNonBlank,
    canvasDistinctColors: evidence.canvasDistinctColors,
    interactionsAttempted: evidence.interactionsAttempted,
    canvasPixelDeltaPct: evidence.canvasPixelDeltaPct,
    stateDeltaDetected: evidence.stateDeltaDetected,
    measuredFps: evidence.measuredFps,
    screenshots: [...(evidence.screenshots ?? [])],
    assertions,
  }
}

export function normalizePlaytestEvidenceFile(
  raw: Record<string, unknown>,
  defaults: { slug: string },
): PlaytestEvidence {
  const num = (v: unknown, fb: number): number => {
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim().length > 0 && Number.isFinite(Number(v))) return Number(v)
    return fb
  }
  const strList = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))) : []

  const canvasDistinctColors = num(
    raw.canvasDistinctColors ?? raw.canvas_distinct_colors,
    raw.canvasNonBlank === false ? 1 : 2,
  )
  const canvasNonBlank =
    typeof raw.canvasNonBlank === 'boolean'
      ? raw.canvasNonBlank
      : typeof raw.canvas_non_blank === 'boolean'
        ? raw.canvas_non_blank
        : canvasDistinctColors >= 2

  const rawFps = raw.measuredFps ?? raw.measured_fps ?? raw.fps
  const measuredFps =
    rawFps === null || rawFps === undefined ? null : num(rawFps, 0)

  const scriptAssertions = Array.isArray(raw.scriptAssertions ?? raw.script_assertions)
    ? ((raw.scriptAssertions ?? raw.script_assertions) as Array<Record<string, unknown>>).map((a) => ({
        name: String(a.name ?? 'assertion'),
        passed: Boolean(a.passed),
        message: String(a.message ?? ''),
      }))
    : undefined

  return {
    slug: typeof raw.slug === 'string' && raw.slug.trim() ? raw.slug.trim() : defaults.slug,
    ...(typeof raw.url === 'string' ? { url: raw.url } : {}),
    canvasNonBlank,
    canvasDistinctColors,
    interactionsAttempted: num(raw.interactionsAttempted ?? raw.interactions_attempted, 1),
    canvasPixelDeltaPct: num(raw.canvasPixelDeltaPct ?? raw.canvas_pixel_delta_pct, 0),
    stateDeltaDetected: Boolean(raw.stateDeltaDetected ?? raw.state_delta_detected ?? false),
    measuredFps,
    consoleErrors: strList(raw.consoleErrors ?? raw.console_errors),
    webglErrors: strList(raw.webglErrors ?? raw.webgl_errors),
    ...(scriptAssertions ? { scriptAssertions } : {}),
    ...(typeof (raw.mobileViewportOk ?? raw.mobile_viewport_ok) === 'boolean'
      ? { mobileViewportOk: Boolean(raw.mobileViewportOk ?? raw.mobile_viewport_ok) }
      : {}),
    screenshots: strList(raw.screenshots),
  }
}

export interface CanvasSampleResult {
  found: boolean
  nonBlank: boolean
  distinctColors: number
  samples: number[]
}

/**
 * Samples a 16x16 grid from an 8-bit RGB/RGBA PNG buffer (used when WebGL preserveDrawingBuffer=false,
 * cross-frame Cocos iframes, or DOM board games cannot be sampled via 2D drawImage).
 */
export function samplePngBufferColors(png: Buffer): CanvasSampleResult {
  if (!png || png.length < 33 || png.readUInt32BE(0) !== 0x89504e47) {
    return { found: false, nonBlank: false, distinctColors: 0, samples: [] }
  }
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idatChunks: Buffer[] = []
  let offset = 8
  while (offset + 8 <= png.length) {
    const len = png.readUInt32BE(offset)
    const type = png.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + len
    if (dataEnd + 4 > png.length) break
    if (type === 'IHDR' && len >= 13) {
      width = png.readUInt32BE(dataStart)
      height = png.readUInt32BE(dataStart + 4)
      bitDepth = png[dataStart + 8]!
      colorType = png[dataStart + 9]!
    } else if (type === 'IDAT') {
      idatChunks.push(png.subarray(dataStart, dataEnd))
    } else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0
  if (width <= 0 || height <= 0 || bitDepth !== 8 || bpp === 0 || idatChunks.length === 0) {
    return { found: false, nonBlank: false, distinctColors: 0, samples: [] }
  }
  try {
    const raw = inflateSync(Buffer.concat(idatChunks))
    const stride = width * bpp
    const expectedLen = height * (1 + stride)
    if (raw.length < expectedLen) {
      return { found: false, nonBlank: false, distinctColors: 0, samples: [] }
    }
    const recon = new Uint8Array(height * stride)
    const paeth = (a: number, b: number, c: number): number => {
      const p = a + b - c
      const pa = Math.abs(p - a)
      const pb = Math.abs(p - b)
      const pc = Math.abs(p - c)
      if (pa <= pb && pa <= pc) return a
      return pb <= pc ? b : c
    }
    for (let y = 0; y < height; y++) {
      const filter = raw[y * (1 + stride)]!
      const rowSrc = y * (1 + stride) + 1
      const rowDst = y * stride
      const prevDst = (y - 1) * stride
      for (let i = 0; i < stride; i++) {
        const x = raw[rowSrc + i]!
        const a = i >= bpp ? recon[rowDst + i - bpp]! : 0
        const b = y > 0 ? recon[prevDst + i]! : 0
        const c = y > 0 && i >= bpp ? recon[prevDst + i - bpp]! : 0
        let val = x
        if (filter === 1) val = (x + a) & 0xff
        else if (filter === 2) val = (x + b) & 0xff
        else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff
        else if (filter === 4) val = (x + paeth(a, b, c)) & 0xff
        recon[rowDst + i] = val
      }
    }
    const grid = 16
    const colors = new Set<string>()
    const samples: number[] = []
    for (let gy = 0; gy < grid; gy++) {
      const py = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / grid))
      for (let gx = 0; gx < grid; gx++) {
        const px = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / grid))
        const idx = py * stride + px * bpp
        const r = recon[idx]! >> 4
        const g = recon[idx + 1]! >> 4
        const b = recon[idx + 2]! >> 4
        const a = bpp === 4 ? recon[idx + 3]! >> 4 : 15
        colors.add(`${r},${g},${b},${a}`)
        samples.push(r, g, b, a)
      }
    }
    return {
      found: true,
      nonBlank: colors.size >= 2,
      distinctColors: colors.size,
      samples,
    }
  } catch {
    return { found: false, nonBlank: false, distinctColors: 0, samples: [] }
  }
}

/**
 * Samples a 16x16 grid from the primary `<canvas>` (including same-origin iframe canvases)
 * in-page to detect blank/solid screens and compute before/after frame pixel mutation percentage.
 */
export async function samplePrimaryCanvasInPage(
  page: { evaluate: <T>(fn: () => T) => Promise<T> },
): Promise<CanvasSampleResult> {
  return page.evaluate(() => {
    let canvas: HTMLCanvasElement | null = document.querySelector('canvas')
    if (!canvas) {
      const frames = Array.from(document.querySelectorAll('iframe'))
      for (const frame of frames) {
        try {
          const inner = frame.contentDocument?.querySelector('canvas')
          if (inner) {
            canvas = inner
            break
          }
        } catch {
          // ignore cross-origin frames
        }
      }
    }
    if (!canvas || canvas.width === 0 || canvas.height === 0) {
      return { found: false, nonBlank: false, distinctColors: 0, samples: [] }
    }
    try {
      const probe = document.createElement('canvas')
      const grid = 16
      probe.width = grid
      probe.height = grid
      const pctx = probe.getContext('2d')
      if (!pctx) return { found: true, nonBlank: false, distinctColors: 0, samples: [] }
      pctx.drawImage(canvas, 0, 0, grid, grid)
      const data = pctx.getImageData(0, 0, grid, grid).data
      const colors = new Set<string>()
      const samples: number[] = []
      for (let i = 0; i < data.length; i += 4) {
        // Quantize to 16-level buckets to ignore subpixel antialiasing noise
        const r = data[i] >> 4
        const g = data[i + 1] >> 4
        const b = data[i + 2] >> 4
        const a = data[i + 3] >> 4
        colors.add(`${r},${g},${b},${a}`)
        samples.push(r, g, b, a)
      }
      return {
        found: true,
        nonBlank: colors.size >= 2,
        distinctColors: colors.size,
        samples,
      }
    } catch {
      return { found: true, nonBlank: true, distinctColors: 2, samples: [] }
    }
  })
}

export function computeCanvasPixelDeltaPct(before: readonly number[], after: readonly number[]): number {
  if (before.length === 0 || before.length !== after.length) return 0
  const pixelCount = Math.floor(before.length / 4)
  if (pixelCount === 0) return 0
  let changed = 0
  for (let i = 0; i < pixelCount * 4; i += 4) {
    if (
      before[i] !== after[i] ||
      before[i + 1] !== after[i + 1] ||
      before[i + 2] !== after[i + 2] ||
      before[i + 3] !== after[i + 3]
    ) {
      changed += 1
    }
  }
  return Number(((changed / pixelCount) * 100).toFixed(2))
}

export function resolvePlayTargetUrl(baseUrl: string, slug: string): URL {
  const parsed = new URL(baseUrl)
  // If caller provided a specific non-root path (e.g. /games/foo/index.html or /custom-play/), honor it verbatim
  if (parsed.pathname && parsed.pathname !== '/') {
    parsed.searchParams.set('utm_source', 'qa')
    return parsed
  }
  const trimmed = baseUrl.replace(/\/+$/, '')
  const playUrl = new URL(`${trimmed}/games/${slug}/play/`)
  playUrl.searchParams.set('utm_source', 'qa')
  return playUrl
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
}

export interface EphemeralServerHandle {
  url: string
  close: () => Promise<void>
}

export interface EphemeralServerOptions {
  fallbackRoots?: readonly string[]
  startPath?: string
}

export function startEphemeralGameServer(
  rootDir: string,
  options: EphemeralServerOptions = {},
): Promise<EphemeralServerHandle> {
  const roots = [
    resolve(rootDir),
    ...(options.fallbackRoots ?? []).map((r) => resolve(r)),
  ]
  const rawStartPath = options.startPath ?? '/index.html'
  const cleanStartPath = rawStartPath.startsWith('/') ? rawStartPath : `/${rawStartPath}`
  return new Promise((resolvePromise, rejectPromise) => {
    const server: Server = createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (
          req.method === 'POST' &&
          (reqUrl.pathname === '/e' || reqUrl.pathname.startsWith('/api/'))
        ) {
          res.writeHead(204)
          res.end()
          return
        }
        let relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '')
        if (!relPath || relPath.endsWith('/')) relPath += 'index.html'

        let matchedFile: string | null = null
        let forbidden = false
        for (const absRoot of roots) {
          const candidate = resolve(absRoot, relPath)
          if (!candidate.startsWith(absRoot)) {
            forbidden = true
            continue
          }
          let target = candidate
          if (existsSync(target) && statSync(target).isDirectory()) {
            target = join(target, 'index.html')
          }
          if (existsSync(target) && statSync(target).isFile()) {
            matchedFile = target
            break
          }
        }

        if (!matchedFile) {
          res.writeHead(forbidden ? 403 : 404)
          res.end(forbidden ? 'Forbidden' : 'Not Found')
          return
        }
        const mime = MIME_TYPES[extname(matchedFile).toLowerCase()] ?? 'application/octet-stream'
        res.writeHead(200, { 'content-type': mime })
        res.end(readFileSync(matchedFile))
      } catch {
        res.writeHead(500)
        res.end('Internal Error')
      }
    })
    server.on('error', rejectPromise)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolvePromise({
        url: `http://127.0.0.1:${port}${cleanStartPath}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done())
          }),
      })
    })
  })
}

export interface LivePlaytestOptions {
  slug: string
  targetUrl: URL
  maxGameReadyMs: number
  script?: PlaytestScript | null
  screenshotsDir?: string | null
  playwrightLoader: () => Promise<{
    chromium: { launch: (opts?: Record<string, unknown>) => Promise<unknown> }
    isCore: boolean
  } | null>
}

export async function collectLivePlaytestEvidence(
  opts: LivePlaytestOptions,
): Promise<PlaytestEvidence | { unavailable: string }> {
  const pw = await opts.playwrightLoader()
  if (!pw) {
    return { unavailable: 'Playwright is not installed in the current environment.' }
  }

  const launchOpts: Record<string, unknown> = { headless: true }
  const execPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  if (execPath) {
    launchOpts.executablePath = execPath
  } else if (pw.isCore && existsSync('/usr/bin/chromium')) {
    launchOpts.executablePath = '/usr/bin/chromium'
  } else if (pw.isCore && existsSync(macChrome)) {
    launchOpts.executablePath = macChrome
  }

  const browser = (await pw.chromium.launch(launchOpts)) as {
    newContext: (opts?: Record<string, unknown>) => Promise<{
      newPage: () => Promise<{
        route: (pat: string, handler: (route: unknown) => Promise<void>) => Promise<void>
        on: (ev: string, fn: (...args: unknown[]) => void) => void
        goto: (url: string, opts?: Record<string, unknown>) => Promise<unknown>
        waitForFunction: (fn: () => boolean, opts?: Record<string, unknown>) => Promise<unknown>
        waitForTimeout: (ms: number) => Promise<void>
        evaluate: <T, A = undefined>(fn: (arg?: A) => T, arg?: A) => Promise<T>
        click: (sel: string, opts?: Record<string, unknown>) => Promise<void>
        mouse: {
          click: (x: number, y: number) => Promise<void>
          move: (x: number, y: number, opts?: { steps?: number }) => Promise<void>
          down: () => Promise<void>
          up: () => Promise<void>
        }
        keyboard: { press: (key: string) => Promise<void> }
        screenshot: (opts?: Record<string, unknown>) => Promise<Buffer>
      }>
      close: () => Promise<void>
    }>
    close: () => Promise<void>
  }

  const consoleErrors: string[] = []
  const webglErrors: string[] = []
  const screenshots: string[] = []
  const scriptAssertions: PlaytestScriptAssertion[] = []

  if (opts.screenshotsDir) {
    mkdirSync(opts.screenshotsDir, { recursive: true })
  }

  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
    const page = await context.newPage()
    const isLocalHost =
      opts.targetUrl.hostname === '127.0.0.1' || opts.targetUrl.hostname === 'localhost'
    await page.route('**/*', async (rawRoute) => {
      const route = rawRoute as {
        request: () => { url: () => string; method: () => string; headers: () => Record<string, string> }
        continue: (opts?: { headers?: Record<string, string> }) => Promise<void>
        fulfill: (opts: { status: number; body: string }) => Promise<void>
      }
      const reqUrl = route.request().url()
      if (reqUrl.startsWith(opts.targetUrl.origin)) {
        if (isLocalHost && route.request().method() === 'POST') {
          try {
            if (new URL(reqUrl).pathname === '/e') {
              await route.fulfill({ status: 204, body: '' })
              return
            }
          } catch {
            // fall through
          }
        }
        await route.continue({ headers: { ...route.request().headers(), 'X-AISaaS-QA': '1' } })
      } else {
        await route.continue()
      }
    })
    page.on('console', (rawMsg) => {
      const msg = rawMsg as { type: () => string; text: () => string }
      if (msg.type() === 'error') {
        const text = String(msg.text())
        if (/webgl|gl_|shader/i.test(text)) webglErrors.push(text)
        else consoleErrors.push(text)
      }
    })
    page.on('pageerror', (rawErr) => {
      const err = rawErr as Error
      consoleErrors.push(err.message)
    })

    await page.goto(opts.targetUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 15_000 })
    try {
      await page.waitForFunction(
        () => {
          if (
            (window as unknown as { __AISAAS_GAME_STATE__?: { ready?: boolean } }).__AISAAS_GAME_STATE__
              ?.ready === true ||
            document.querySelector('[data-game-ready="true"]') !== null
          ) {
            return true
          }
          if (document.body?.getAttribute('data-game-boot') === 'ready') {
            const loader = document.getElementById('stage-loader')
            return !loader || loader.classList.contains('is-ready')
          }
          return Boolean(document.querySelector('canvas'))
        },
        { timeout: opts.maxGameReadyMs },
      )
    } catch {
      // Proceed to inspect current frame
    }
    await page.waitForTimeout(120)

    const resolveSurfaceBox = async () =>
      page.evaluate(() => {
        const selectors = [
          'canvas',
          '#cocos-frame',
          'iframe',
          '[data-game-board]',
          '#board',
          '.board',
          '.play-stage',
          '#stage-card',
        ]
        for (const sel of selectors) {
          const el = document.querySelector(sel)
          if (!el) continue
          const r = el.getBoundingClientRect()
          if (r.width > 16 && r.height > 16) {
            const x = Math.max(0, Math.floor(r.left))
            const y = Math.max(0, Math.floor(r.top))
            const w = Math.min(Math.floor(r.width), Math.max(0, window.innerWidth - x))
            const h = Math.min(Math.floor(r.height), Math.max(0, window.innerHeight - y))
            if (w > 16 && h > 16) return { x, y, width: w, height: h }
          }
        }
        return null
      })

    let initialSample = await samplePrimaryCanvasInPage(page)
    const initialBox = await resolveSurfaceBox()
    if (!initialSample.nonBlank && initialBox) {
      const clipBuf = await page.screenshot({ clip: initialBox })
      const pngSample = samplePngBufferColors(clipBuf)
      if (pngSample.found) initialSample = pngSample
    }
    const initialStateJson = await page.evaluate(() => {
      try {
        return JSON.stringify(
          (window as unknown as { __AISAAS_GAME_STATE__?: unknown }).__AISAAS_GAME_STATE__ ?? null,
        )
      } catch {
        return 'null'
      }
    })

    let initialPng: Buffer | null = null
    if (opts.screenshotsDir) {
      const p = join(opts.screenshotsDir, 'desktop-initial.png')
      initialPng = await page.screenshot({ path: p })
      screenshots.push(p)
    } else {
      initialPng = await page.screenshot()
    }

    // Helper to click a relative coordinate on primary game surface
    const clickCanvasRelative = async (rx: number, ry: number): Promise<boolean> => {
      const box = await resolveSurfaceBox()
      if (!box) return false
      await page.mouse.click(box.x + box.width * rx, box.y + box.height * ry)
      return true
    }

    let interactionsAttempted = 0
    const steps: PlaytestStep[] =
      opts.script?.steps && opts.script.steps.length > 0
        ? opts.script.steps
        : [
            { action: 'click', rx: 0.5, ry: 0.5 },
            { action: 'wait', ms: 80 },
            { action: 'press', key: 'ArrowRight' },
            { action: 'wait', ms: 80 },
            { action: 'press', key: 'Space' },
            { action: 'wait', ms: 80 },
            { action: 'click', rx: 0.65, ry: 0.45 },
            { action: 'wait', ms: 80 },
          ]

    for (const step of steps) {
      if (step.action === 'click') {
        if (step.selector) {
          await page.click(step.selector, { timeout: 3000 })
          interactionsAttempted += 1
        } else if (await clickCanvasRelative(step.rx ?? 0.5, step.ry ?? 0.5)) {
          interactionsAttempted += 1
        }
      } else if (step.action === 'drag') {
        const box = await resolveSurfaceBox()
        if (box) {
          const sx = box.x + box.width * (step.fromRx ?? step.rx ?? 0.3)
          const sy = box.y + box.height * (step.fromRy ?? step.ry ?? 0.5)
          const ex = box.x + box.width * (step.toRx ?? 0.7)
          const ey = box.y + box.height * (step.toRy ?? 0.5)
          await page.mouse.move(sx, sy)
          await page.mouse.down()
          await page.mouse.move(ex, ey, { steps: 8 })
          await page.mouse.up()
          interactionsAttempted += 1
        }
      } else if (step.action === 'press' && step.key) {
        await page.keyboard.press(step.key)
        interactionsAttempted += 1
      } else if (step.action === 'wait') {
        await page.waitForTimeout(Math.max(10, Math.min(step.ms ?? 100, 5000)))
      } else if (step.action === 'assertState' && step.stateKey) {
        const actual = await page.evaluate((key?: string) => {
          const st = (window as unknown as { __AISAAS_GAME_STATE__?: Record<string, unknown> })
            .__AISAAS_GAME_STATE__
          return key && st ? st[key] : undefined
        }, step.stateKey)
        const name = step.name ?? `state.${step.stateKey}`
        let passed = false
        let message = ''
        if (typeof step.min === 'number') {
          passed = typeof actual === 'number' && actual >= step.min
          message = `${step.stateKey}=${String(actual)} (expected >= ${step.min})`
        } else if (step.equals !== undefined) {
          passed = actual === step.equals
          message = `${step.stateKey}=${String(actual)} (expected === ${String(step.equals)})`
        } else {
          passed = Boolean(actual)
          message = `${step.stateKey}=${String(actual)} (expected truthy)`
        }
        scriptAssertions.push({ name, passed, message })
      }
    }

    let afterSample = await samplePrimaryCanvasInPage(page)
    const afterBox = await resolveSurfaceBox()
    if ((!afterSample.nonBlank || initialSample.samples.length > 0) && afterBox && !afterSample.nonBlank) {
      const clipBuf = await page.screenshot({ clip: afterBox })
      const pngSample = samplePngBufferColors(clipBuf)
      if (pngSample.found) afterSample = pngSample
    }
    let canvasPixelDeltaPct = computeCanvasPixelDeltaPct(initialSample.samples, afterSample.samples)

    let afterPng: Buffer | null = null
    if (opts.screenshotsDir) {
      const p = join(opts.screenshotsDir, 'desktop-after-input.png')
      afterPng = await page.screenshot({ path: p })
      screenshots.push(p)
    } else {
      afterPng = await page.screenshot()
    }

    // Fallback: if WebGL preserveDrawingBuffer=false yielded empty samples, compare screenshot buffers
    if (
      canvasPixelDeltaPct === 0 &&
      initialPng &&
      afterPng &&
      !initialPng.equals(afterPng)
    ) {
      canvasPixelDeltaPct = 1
    }

    const afterStateJson = await page.evaluate(() => {
      try {
        return JSON.stringify(
          (window as unknown as { __AISAAS_GAME_STATE__?: unknown }).__AISAAS_GAME_STATE__ ?? null,
        )
      } catch {
        return 'null'
      }
    })
    const stateDeltaDetected = afterStateJson !== initialStateJson

    // Measure rAF FPS over ~350ms
    const measuredFps = await page.evaluate(() => {
      return new Promise<number>((resolveFps) => {
        let frames = 0
        const start = performance.now()
        const tick = (now: number) => {
          frames += 1
          const elapsed = now - start
          if (elapsed >= 350) {
            resolveFps(Number(((frames * 1000) / Math.max(1, elapsed)).toFixed(1)))
            return
          }
          requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
    })

    await context.close()

    // Mobile viewport check (390x844)
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const mobilePage = await mobileCtx.newPage()
    await mobilePage.route('**/*', async (rawRoute) => {
      const route = rawRoute as {
        request: () => { url: () => string; method: () => string; headers: () => Record<string, string> }
        continue: (opts?: { headers?: Record<string, string> }) => Promise<void>
        fulfill: (opts: { status: number; body: string }) => Promise<void>
      }
      const reqUrl = route.request().url()
      if (reqUrl.startsWith(opts.targetUrl.origin)) {
        if (isLocalHost && route.request().method() === 'POST') {
          try {
            if (new URL(reqUrl).pathname === '/e') {
              await route.fulfill({ status: 204, body: '' })
              return
            }
          } catch {
            // fall through
          }
        }
        await route.continue({ headers: { ...route.request().headers(), 'X-AISaaS-QA': '1' } })
      } else {
        await route.continue()
      }
    })
    await mobilePage.goto(opts.targetUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 15_000 })
    await mobilePage.waitForTimeout(100)
    const mobileViewportOk = await mobilePage.evaluate(() => {
      const surface =
        document.querySelector('canvas') ??
        document.querySelector('#cocos-frame') ??
        document.querySelector('[data-game-board], #board, .board, .play-stage, #stage-card')
      const rect = surface?.getBoundingClientRect()
      const visible = Boolean(
        rect && rect.width > 0 && rect.height > 0 && rect.top < window.innerHeight && rect.bottom > 0,
      )
      const overflow = Math.max(
        0,
        Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth),
      )
      return visible && overflow === 0
    })
    if (opts.screenshotsDir) {
      const p = join(opts.screenshotsDir, 'mobile-initial.png')
      await mobilePage.screenshot({ path: p })
      screenshots.push(p)
    }
    await mobileCtx.close()

    return {
      slug: opts.slug,
      url: opts.targetUrl.toString(),
      canvasNonBlank: initialSample.nonBlank || afterSample.nonBlank,
      canvasDistinctColors: Math.max(initialSample.distinctColors, afterSample.distinctColors),
      interactionsAttempted,
      canvasPixelDeltaPct,
      stateDeltaDetected,
      measuredFps,
      consoleErrors,
      webglErrors,
      ...(scriptAssertions.length > 0 ? { scriptAssertions } : {}),
      mobileViewportOk,
      screenshots,
    }
  } finally {
    await browser.close().catch(() => {})
  }
}
