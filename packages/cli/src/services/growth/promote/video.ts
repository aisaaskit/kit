import { execFile } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { CliExecutionError, okResult, type CommandResult } from '../../../core/envelope.js'
import type { CommandContext } from '../../../core/registry.js'
import { assertSafePublicHttpUrl } from '../../discover/shared.js'
import {
  buildQaIsolatedCaptureUrl,
  executePromoteMedia,
  scanMediaArtifactLeaks,
  type MediaLeakScanResult,
} from './media.js'
import {
  buildBlindAuditChecklist,
  extractVideoReviewArtifacts,
  resolveVideoBinaryPath,
  runVideoGate,
  validatePreheatHandoffPreShoot,
  type BlindAuditChecklist,
  type PreheatHandoffValidationResult,
  type VideoAspect,
  type VideoExecFn,
  type VideoGateResult,
  type VideoReviewArtifacts,
} from './video-gate.js'

const execFileAsync = promisify(execFile)

export const VIDEO_ASPECT_DIMENSIONS: Readonly<
  Record<VideoAspect, { width: number; height: number; defaultDurationSec: number }>
> = {
  '9:16': { width: 1080, height: 1920, defaultDurationSec: 20 },
  '16:9': { width: 1280, height: 720, defaultDurationSec: 15 },
} as const

const FONT_CANDIDATES = [
  '/System/Library/Fonts/Helvetica.ttc',
  '/System/Library/Fonts/SFNS.ttf',
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
] as const

async function defaultExecVideo(
  bin: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(bin, args, {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 180_000,
    encoding: 'utf8',
  })
  return {
    stdout: typeof res.stdout === 'string' ? res.stdout : String(res.stdout ?? ''),
    stderr: typeof res.stderr === 'string' ? res.stderr : String(res.stderr ?? ''),
  }
}

function parseAspectFlag(raw: string | undefined): VideoAspect {
  if (!raw || !raw.trim()) return '9:16'
  const normalized = raw.trim()
  if (normalized === '9:16' || normalized === '16:9') return normalized
  throw new CliExecutionError({
    code: 'INVALID_VIDEO_ASPECT',
    category: 'args',
    reason: `Invalid --aspect "${raw}". Expected "9:16" or "16:9".`,
    exitCode: EXIT_CODES.INVALID_ARGS,
  })
}

function parseOptionalPositiveNumber(
  raw: string | undefined,
  flagName: string,
  min = 0.5,
  max = 600,
): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const num = Number(raw.trim())
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid --${flagName} "${raw}". Expected a number between ${min} and ${max}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return num
}

function readJsonFileStrict(filePath: string, label: string): unknown {
  const absPath = resolve(filePath)
  if (!existsSync(absPath)) {
    throw new CliExecutionError({
      code: 'FILE_NOT_FOUND',
      category: 'args',
      reason: `${label} file not found: ${absPath}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  try {
    return JSON.parse(readFileSync(absPath, 'utf8')) as unknown
  } catch (err) {
    throw new CliExecutionError({
      code: 'INVALID_JSON_FILE',
      category: 'args',
      reason: `Failed to parse ${label} JSON (${absPath}): ${err instanceof Error ? err.message : String(err)}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
}

function escapeFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'")
}

function wrapTextLines(input: string, maxCharsPerLine: number, maxLines: number): string {
  const cleaned = input.replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  const words = cleaned.split(' ')
  const lines: string[] = []
  let current = ''

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word
    if (candidate.length <= maxCharsPerLine) {
      current = candidate
    } else if (!current) {
      lines.push(word.slice(0, maxCharsPerLine))
      if (lines.length >= maxLines) break
    } else {
      lines.push(current)
      current = word
      if (lines.length >= maxLines) break
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current.slice(0, maxCharsPerLine))
  }
  return lines.slice(0, maxLines).join('\n')
}

function resolveAvailableFontPath(): string | null {
  for (const candidate of FONT_CANDIDATES) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

async function detectDrawtextSupport(
  ffmpegBin: string,
  execFn: VideoExecFn,
): Promise<boolean> {
  try {
    const res = await execFn(ffmpegBin, ['-hide_banner', '-filters'])
    return /\bdrawtext\b/.test(`${res.stdout}\n${res.stderr}`)
  } catch {
    return false
  }
}

export interface VideoStoryboardScene {
  scene: 'hook' | 'before' | 'after' | 'cta'
  duration_sec: number
  badge: string
  headline: string
  subtext: string
  bg_hex: string
  accent_hex: string
  image_path: string | null
}

export interface VideoHandoffArtifact {
  schema_version: 'video-handoff.v1'
  status: 'dry_run' | 'planned' | 'rendered' | 'gate_failed'
  rendered: boolean
  dry_run: boolean
  project?: string
  title: string
  hook: string
  cta: string
  aspect: VideoAspect
  resolution: { width: number; height: number }
  duration_sec: number
  live_url: string | null
  capture_target_url: string | null
  after_url: string | null
  key_numbers: string[]
  boundary_disclaimer: string | null
  out_dir: string
  mp4_path: string
  poster_path: string
  contact_strip_path: string
  handoff_json_path: string
  before_image: string | null
  after_image: string | null
  storyboard: VideoStoryboardScene[]
  handoff_validation?: PreheatHandoffValidationResult
  leak_scan: MediaLeakScanResult
  review_artifacts: VideoReviewArtifacts | null
  video_gate: VideoGateResult | null
  blind_audit_checklist: BlindAuditChecklist
  notices: string[]
}

export interface ExecutePromoteVideoOptions {
  handoffPath?: string
  handoffData?: unknown
  url?: string
  afterUrl?: string
  project?: string
  title?: string
  hook?: string
  cta?: string
  aspect?: VideoAspect
  durationSec?: number
  beforeImage?: string
  afterImage?: string
  outDir: string
  render: boolean
  dryRun: boolean
  captureScreenshots?: boolean
  ffmpegPath?: string
  ffprobePath?: string
}

export interface ExecutePromoteVideoDeps {
  execFn?: VideoExecFn
}

function buildStoryboard(opts: {
  aspect: VideoAspect
  durationSec: number
  title: string
  hook: string
  cta: string
  domain: string
  keyNumbers: string[]
  boundaryDisclaimer: string | null
  beforeImage: string | null
  afterImage: string | null
}): { scenes: VideoStoryboardScene[]; fadeSec: number; sceneDurationSec: number } {
  const fadeSec = 0.5
  const sceneDurationSec = Number(((opts.durationSec + 3 * fadeSec) / 4).toFixed(3))
  const metricLine =
    opts.keyNumbers.length > 0
      ? opts.keyNumbers.slice(0, 2).join('  |  ')
      : 'Deterministic workflow preview — zero setup required'
  const disclaimerLine =
    opts.boundaryDisclaimer || 'Results shown reflect verified sample workflow output.'

  const scenes: VideoStoryboardScene[] = [
    {
      scene: 'hook',
      duration_sec: sceneDurationSec,
      badge: '0-3S HOOK',
      headline: opts.hook,
      subtext: opts.title,
      bg_hex: '#0f172a',
      accent_hex: '#38bdf8',
      image_path: null,
    },
    {
      scene: 'before',
      duration_sec: sceneDurationSec,
      badge: 'BEFORE',
      headline: `Manual ${opts.title} workflow bottleneck`,
      subtext: opts.beforeImage
        ? 'Live captured starting state'
        : 'Slow manual checks, fragmented tools, and missed edge cases',
      bg_hex: '#172554',
      accent_hex: '#f59e0b',
      image_path: opts.beforeImage,
    },
    {
      scene: 'after',
      duration_sec: sceneDurationSec,
      badge: 'AFTER PROOF',
      headline: metricLine,
      subtext: opts.afterImage
        ? 'Verified live output state'
        : `${opts.title} produces instant verifiable output`,
      bg_hex: '#064e3b',
      accent_hex: '#10b981',
      image_path: opts.afterImage,
    },
    {
      scene: 'cta',
      duration_sec: sceneDurationSec,
      badge: 'TRY IT LIVE',
      headline: opts.cta,
      subtext: `${opts.domain} — ${disclaimerLine}`,
      bg_hex: '#1e1b4b',
      accent_hex: '#38bdf8',
      image_path: null,
    },
  ]

  return { scenes, fadeSec, sceneDurationSec }
}

async function renderStoryboardMp4(opts: {
  mp4Path: string
  aspect: VideoAspect
  scenes: VideoStoryboardScene[]
  fadeSec: number
  sceneDurationSec: number
  ffmpegBin: string
  execFn: VideoExecFn
}): Promise<{ usedDrawtext: boolean }> {
  const { width, height } = VIDEO_ASPECT_DIMENSIONS[opts.aspect]
  const fps = 24
  const isVertical = opts.aspect === '9:16'
  const cardX = isVertical ? 64 : 64
  const cardY = isVertical ? 140 : 48
  const cardW = width - cardX * 2
  const cardH = height - cardY * 2
  const maxHeadlineChars = isVertical ? 24 : 42
  const maxSubtextChars = isVertical ? 34 : 58

  const hasDrawtext = await detectDrawtextSupport(opts.ffmpegBin, opts.execFn)
  const fontPath = resolveAvailableFontPath()
  const textTmpDir = hasDrawtext ? mkdtempSync(join(tmpdir(), 'aisaas-video-txt-')) : null

  try {
    const inputArgs: string[] = []
    const filterSteps: string[] = []
    let nextInputIdx = 0

    for (let i = 0; i < opts.scenes.length; i += 1) {
      const scene = opts.scenes[i]!
      const bgLabel = `bg${i}`
      const outLabel = `s${i}`
      const hasImage = Boolean(scene.image_path && existsSync(scene.image_path))

      const baseOps: string[] = [
        `color=c=${scene.bg_hex}:s=${width}x${height}:r=${fps}:d=${opts.sceneDurationSec}`,
        `drawbox=x=${cardX}:y=${cardY}:w=${cardW}:h=${cardH}:color=#1e293b@0.96:t=fill`,
        `drawbox=x=${cardX}:y=${cardY}:w=${cardW}:h=14:color=${scene.accent_hex}@1.0:t=fill`,
        `drawbox=x=${cardX + 48}:y=${cardY + 56}:w=${isVertical ? 300 : 240}:h=56:color=${scene.accent_hex}@0.22:t=fill`,
      ]

      if (!hasImage) {
        // Add structured visual proof bars so scenes remain visually rich even without screenshots
        const barY = isVertical ? cardY + 760 : cardY + 340
        const barW = cardW - 144
        baseOps.push(
          `drawbox=x=${cardX + 72}:y=${barY}:w=${barW}:h=${isVertical ? 440 : 200}:color=#0f172a@0.88:t=fill`,
          `drawbox=x=${cardX + 112}:y=${barY + 48}:w=${Math.round(barW * 0.72)}:h=28:color=${scene.accent_hex}@0.85:t=fill`,
          `drawbox=x=${cardX + 112}:y=${barY + 104}:w=${Math.round(barW * 0.56)}:h=22:color=#94a3b8@0.55:t=fill`,
          `drawbox=x=${cardX + 112}:y=${barY + 150}:w=${Math.round(barW * 0.82)}:h=22:color=#64748b@0.45:t=fill`,
        )
      }

      if (hasDrawtext && textTmpDir) {
        const badgeFile = join(textTmpDir, `badge-${i}.txt`)
        const headFile = join(textTmpDir, `head-${i}.txt`)
        const subFile = join(textTmpDir, `sub-${i}.txt`)
        writeFileSync(badgeFile, scene.badge, 'utf8')
        writeFileSync(headFile, wrapTextLines(scene.headline, maxHeadlineChars, 3), 'utf8')
        writeFileSync(subFile, wrapTextLines(scene.subtext, maxSubtextChars, 4), 'utf8')

        const fontOpt = fontPath ? `:fontfile='${escapeFilterPath(fontPath)}'` : ''
        const badgeSize = isVertical ? 34 : 26
        const headSize = isVertical ? 60 : 44
        const subSize = isVertical ? 34 : 24
        const textX = cardX + 64
        const badgeY = cardY + 68
        const headY = isVertical ? cardY + 170 : cardY + 132
        const subY = hasImage
          ? isVertical
            ? cardY + cardH - 180
            : cardY + cardH - 86
          : isVertical
            ? cardY + 470
            : cardY + 240

        baseOps.push(
          `drawtext=expansion=none:textfile='${escapeFilterPath(badgeFile)}'${fontOpt}:fontsize=${badgeSize}:fontcolor=${scene.accent_hex}:x=${textX}:y=${badgeY}`,
          `drawtext=expansion=none:textfile='${escapeFilterPath(headFile)}'${fontOpt}:fontsize=${headSize}:fontcolor=#f8fafc:line_spacing=14:x=${textX}:y=${headY}`,
          `drawtext=expansion=none:textfile='${escapeFilterPath(subFile)}'${fontOpt}:fontsize=${subSize}:fontcolor=#cbd5e1:line_spacing=10:x=${textX}:y=${subY}`,
        )
      }

      if (hasImage && scene.image_path) {
        const imgIdx = nextInputIdx
        nextInputIdx += 1
        inputArgs.push(
          '-framerate',
          String(fps),
          '-loop',
          '1',
          '-t',
          String(opts.sceneDurationSec),
          '-i',
          scene.image_path,
        )

        const frameW = cardW - 112
        const frameH = isVertical ? 940 : 320
        const overlayY = isVertical ? cardY + 440 : cardY + 230
        filterSteps.push(`${baseOps.join(',')},format=yuv420p[${bgLabel}]`)
        filterSteps.push(
          `[${imgIdx}:v]scale=${frameW}:${frameH}:force_original_aspect_ratio=decrease,fps=${fps},format=yuv420p[img${i}]`,
        )
        filterSteps.push(
          `[${bgLabel}][img${i}]overlay=(W-w)/2:${overlayY}:shortest=1,fps=${fps},settb=1/${fps},format=yuv420p[${outLabel}]`,
        )
      } else {
        filterSteps.push(`${baseOps.join(',')},fps=${fps},settb=1/${fps},format=yuv420p[${outLabel}]`)
      }
    }

    const offset1 = Number((opts.sceneDurationSec - opts.fadeSec).toFixed(3))
    const offset2 = Number((opts.sceneDurationSec * 2 - opts.fadeSec * 2).toFixed(3))
    const offset3 = Number((opts.sceneDurationSec * 3 - opts.fadeSec * 3).toFixed(3))

    filterSteps.push(
      `[s0][s1]xfade=transition=slideleft:duration=${opts.fadeSec}:offset=${offset1}[x01]`,
      `[x01][s2]xfade=transition=smoothleft:duration=${opts.fadeSec}:offset=${offset2}[x02]`,
      `[x02][s3]xfade=transition=fade:duration=${opts.fadeSec}:offset=${offset3},format=yuv420p[vout]`,
    )

    await opts.execFn(opts.ffmpegBin, [
      '-y',
      ...inputArgs,
      '-filter_complex',
      filterSteps.join(';'),
      '-map',
      '[vout]',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      '-an',
      opts.mp4Path,
    ])

    return { usedDrawtext: hasDrawtext }
  } finally {
    if (textTmpDir) {
      rmSync(textTmpDir, { recursive: true, force: true })
    }
  }
}

export async function executePromoteVideo(
  opts: ExecutePromoteVideoOptions,
  deps?: ExecutePromoteVideoDeps,
): Promise<VideoHandoffArtifact> {
  const aspect: VideoAspect = opts.aspect ?? '9:16'
  const dims = VIDEO_ASPECT_DIMENSIONS[aspect]
  const durationSec = opts.durationSec ?? dims.defaultDurationSec
  const outDir = resolve(opts.outDir)
  const notices: string[] = []

  // 1. Pre-shoot hard admission gate when --handoff is supplied
  let handoffValidation: PreheatHandoffValidationResult | undefined
  if (opts.handoffPath || opts.handoffData !== undefined) {
    const rawHandoff =
      opts.handoffData !== undefined
        ? opts.handoffData
        : readJsonFileStrict(opts.handoffPath!, 'Preheat handoff')
    handoffValidation = validatePreheatHandoffPreShoot(rawHandoff)
    if (!handoffValidation.ok) {
      throw new CliExecutionError({
        code: 'PREHEAT_HANDOFF_REJECTED',
        category: 'gate',
        reason: `Preheat handoff failed pre-shoot admission gate (${handoffValidation.failed_checks.join(', ')}).`,
        exitCode: EXIT_CODES.GATE_FAILED,
        retryable: false,
        hint: 'Ensure verification.overall_status === "verified", live_url is https://, capture_target_url includes utm_source=qa or utm_source=internal, and video_seed has hook_variants + boundary_disclaimer.',
        data: { handoff_validation: handoffValidation },
      })
    }
  }

  const normalized = handoffValidation?.normalized
  const rawUrl = opts.url?.trim() || normalized?.live_url || ''
  const afterUrl = opts.afterUrl?.trim() || null

  if (!rawUrl && !opts.beforeImage) {
    throw new CliExecutionError({
      code: 'MISSING_VIDEO_SOURCE',
      category: 'args',
      reason:
        'Provide --handoff <preheat-handoff.json>, --url <https://...>, or --before-image <png> for `aisaaskit growth promote video`.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  if (rawUrl) {
    assertSafePublicHttpUrl(rawUrl)
  }
  if (afterUrl) {
    assertSafePublicHttpUrl(afterUrl)
  }

  let domain = 'example.com'
  if (rawUrl) {
    domain = new URL(rawUrl).hostname.replace(/^www\./i, '')
  }

  const captureTargetUrl = normalized?.capture_target_url
    ? normalized.capture_target_url
    : rawUrl
      ? buildQaIsolatedCaptureUrl(rawUrl)
      : null

  const title = opts.title?.trim() || normalized?.title || domain
  const hook =
    opts.hook?.trim() ||
    normalized?.hook_variants[0] ||
    `See how ${title} cuts manual work in seconds`
  const cta = opts.cta?.trim() || normalized?.cta || `Try ${title} live`
  const keyNumbers = normalized?.key_numbers ?? []
  const boundaryDisclaimer = normalized?.boundary_disclaimer ?? null
  const project = opts.project?.trim() || normalized?.project_id || normalized?.slug

  let beforeImage = opts.beforeImage?.trim() ? resolve(opts.beforeImage.trim()) : null
  let afterImage = opts.afterImage?.trim() ? resolve(opts.afterImage.trim()) : null

  if (!beforeImage && normalized?.before_image) {
    const candidate = resolve(normalized.before_image)
    if (existsSync(candidate)) beforeImage = candidate
  }
  if (!afterImage && normalized?.after_image) {
    const candidate = resolve(normalized.after_image)
    if (existsSync(candidate)) afterImage = candidate
  }

  if (beforeImage && !existsSync(beforeImage)) {
    throw new CliExecutionError({
      code: 'MISSING_IMAGE_FILE',
      category: 'args',
      reason: `Specified --before-image does not exist: ${beforeImage}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (afterImage && !existsSync(afterImage)) {
    throw new CliExecutionError({
      code: 'MISSING_IMAGE_FILE',
      category: 'args',
      reason: `Specified --after-image does not exist: ${afterImage}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  // 2. Deterministic secret/token/placeholder leak scan across all inputs
  const leakScan = scanMediaArtifactLeaks({
    ...(rawUrl ? { url: rawUrl } : {}),
    metadata: {
      title,
      hook,
      cta,
      domain,
      ...(project ? { project } : {}),
      ...(boundaryDisclaimer ? { boundary_disclaimer: boundaryDisclaimer } : {}),
      ...(keyNumbers.length > 0 ? { key_numbers: keyNumbers } : {}),
    },
    textSnippets: [
      ...(afterUrl ? [afterUrl] : []),
      ...(captureTargetUrl ? [captureTargetUrl] : []),
    ],
  })

  if (!leakScan.clean) {
    throw new CliExecutionError({
      code: 'MEDIA_LEAK_DETECTED',
      category: 'gate',
      reason: `Video metadata/URLs failed leak scanner (${leakScan.findings.length} finding(s)): ${leakScan.findings.map((f) => `${f.rule}@${f.location}`).join(', ')}`,
      exitCode: EXIT_CODES.GATE_FAILED,
      retryable: false,
      hint: 'Remove tokens, #gf_ticket fragments, Authorization headers, or undefined/NaN/TODO_REPLACE placeholders before generating video assets.',
      data: { leak_scan: leakScan },
    })
  }

  const mp4Filename = aspect === '9:16' ? 'promo-9x16.mp4' : 'promo-16x9.mp4'
  const mp4Path = join(outDir, mp4Filename)
  const posterPath = join(outDir, 'poster.png')
  const contactStripPath = join(outDir, 'contact-strip.png')
  const handoffJsonPath = join(outDir, 'video-handoff.json')

  const planStoryboard = buildStoryboard({
    aspect,
    durationSec,
    title,
    hook,
    cta,
    domain,
    keyNumbers,
    boundaryDisclaimer,
    beforeImage,
    afterImage,
  })

  const checklist = buildBlindAuditChecklist({
    title,
    aspect,
    liveUrl: rawUrl || undefined,
    posterPath,
    contactStripPath,
    mp4Path,
    boundaryDisclaimer: boundaryDisclaimer ?? undefined,
    keyNumbers,
  })

  // Dry-run or plan-only mode writes zero files
  if (opts.dryRun || !opts.render) {
    return {
      schema_version: 'video-handoff.v1',
      status: opts.dryRun ? 'dry_run' : 'planned',
      rendered: false,
      dry_run: opts.dryRun,
      ...(project ? { project } : {}),
      title,
      hook,
      cta,
      aspect,
      resolution: { width: dims.width, height: dims.height },
      duration_sec: durationSec,
      live_url: rawUrl || null,
      capture_target_url: captureTargetUrl,
      after_url: afterUrl,
      key_numbers: keyNumbers,
      boundary_disclaimer: boundaryDisclaimer,
      out_dir: outDir,
      mp4_path: mp4Path,
      poster_path: posterPath,
      contact_strip_path: contactStripPath,
      handoff_json_path: handoffJsonPath,
      before_image: beforeImage,
      after_image: afterImage,
      storyboard: planStoryboard.scenes,
      ...(handoffValidation ? { handoff_validation: handoffValidation } : {}),
      leak_scan: leakScan,
      review_artifacts: null,
      video_gate: null,
      blind_audit_checklist: checklist,
      notices,
    }
  }

  // 3. Render mode: prepare output directory & optional QA-isolated screenshot capture
  mkdirSync(outDir, { recursive: true })

  if (opts.captureScreenshots && rawUrl && (!beforeImage || !afterImage)) {
    try {
      const mediaCapture = await executePromoteMedia({
        url: captureTargetUrl ?? rawUrl,
        ...(afterUrl ? { afterUrl } : {}),
        outDir,
        title,
        dryRun: false,
        captureBeforeAfter: true,
      })
      const capturedBefore = mediaCapture.captured_assets.find(
        (a) => a.kind === 'before_screenshot',
      )
      const capturedAfter = mediaCapture.captured_assets.find(
        (a) => a.kind === 'after_screenshot',
      )
      if (!beforeImage && capturedBefore && existsSync(capturedBefore.path)) {
        beforeImage = capturedBefore.path
      }
      if (!afterImage && capturedAfter && existsSync(capturedAfter.path)) {
        afterImage = capturedAfter.path
      }
      if (mediaCapture.capture_status !== 'captured') {
        notices.push(
          `QA screenshot capture status=${mediaCapture.capture_status}; using deterministic high-contrast scene cards for uncaptured slots.`,
        )
      }
    } catch (err) {
      if (err instanceof CliExecutionError) throw err
      notices.push(
        `QA screenshot capture fell back to deterministic scene cards (${err instanceof Error ? err.message : String(err)}).`,
      )
    }
  }

  const finalStoryboard = buildStoryboard({
    aspect,
    durationSec,
    title,
    hook,
    cta,
    domain,
    keyNumbers,
    boundaryDisclaimer,
    beforeImage,
    afterImage,
  })

  const execFn = deps?.execFn ?? defaultExecVideo
  const ffmpegBin = resolveVideoBinaryPath('ffmpeg', opts.ffmpegPath)
  const ffprobeBin = resolveVideoBinaryPath('ffprobe', opts.ffprobePath)

  const renderInfo = await renderStoryboardMp4({
    mp4Path,
    aspect,
    scenes: finalStoryboard.scenes,
    fadeSec: finalStoryboard.fadeSec,
    sceneDurationSec: finalStoryboard.sceneDurationSec,
    ffmpegBin,
    execFn,
  })
  if (!renderInfo.usedDrawtext) {
    notices.push('FFmpeg drawtext filter unavailable; rendered geometric scene cards without text overlay.')
  }

  // 4. Automatically run deterministic video-gate and extract poster + contact-strip
  const videoGate = await runVideoGate({
    filePath: mp4Path,
    aspect,
    ffmpegPath: ffmpegBin,
    ffprobePath: ffprobeBin,
    ...(deps?.execFn ? { execFn: deps.execFn } : {}),
  })

  const reviewArtifacts = await extractVideoReviewArtifacts({
    filePath: mp4Path,
    outDir,
    durationSec: videoGate.probe.duration_sec || durationSec,
    fps: videoGate.probe.fps || 24,
    aspect,
    ffmpegPath: ffmpegBin,
    ffprobePath: ffprobeBin,
    ...(deps?.execFn ? { execFn: deps.execFn } : {}),
  })

  const handoffArtifact: VideoHandoffArtifact = {
    schema_version: 'video-handoff.v1',
    status: videoGate.ok ? 'rendered' : 'gate_failed',
    rendered: true,
    dry_run: false,
    ...(project ? { project } : {}),
    title,
    hook,
    cta,
    aspect,
    resolution: { width: dims.width, height: dims.height },
    duration_sec: videoGate.probe.duration_sec || durationSec,
    live_url: rawUrl || null,
    capture_target_url: captureTargetUrl,
    after_url: afterUrl,
    key_numbers: keyNumbers,
    boundary_disclaimer: boundaryDisclaimer,
    out_dir: outDir,
    mp4_path: mp4Path,
    poster_path: reviewArtifacts.poster_path,
    contact_strip_path: reviewArtifacts.contact_strip_path,
    handoff_json_path: handoffJsonPath,
    before_image: beforeImage,
    after_image: afterImage,
    storyboard: finalStoryboard.scenes,
    ...(handoffValidation ? { handoff_validation: handoffValidation } : {}),
    leak_scan: leakScan,
    review_artifacts: reviewArtifacts,
    video_gate: videoGate,
    blind_audit_checklist: checklist,
    notices,
  }

  writeFileSync(handoffJsonPath, `${JSON.stringify(handoffArtifact, null, 2)}\n`, 'utf8')
  return handoffArtifact
}

export const GROWTH_PROMOTE_VIDEO_GATE_SPEC: CommandSpec = {
  id: 'growth.promote.video_gate',
  path: ['growth', 'promote', 'video-gate'],
  summary:
    'Run deterministic FFprobe/FFmpeg video quality gate (h264/yuv420p, aspect, duration, faststart, blackdetect, optional audio volume) plus optional preheat-handoff pre-shoot admission and review frame extraction',
  risk: 'low',
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  inputSchema: {
    type: 'object',
    properties: {
      file: {
        type: 'string',
        description: 'Path to MP4 video file to audit (also accepted as positional argument)',
      },
      aspect: {
        type: 'string',
        enum: ['9:16', '16:9'],
        default: '9:16',
        description: 'Target aspect ratio contract: 9:16 (Shorts/Reels) or 16:9 (demo clip)',
      },
      'min-duration': {
        type: 'number',
        description: 'Override minimum duration in seconds (defaults: 15s for 9:16, 5s for 16:9)',
      },
      'max-duration': {
        type: 'number',
        description: 'Override maximum duration in seconds (defaults: 35s for 9:16, 120s for 16:9)',
      },
      'require-audio': {
        type: 'boolean',
        description: 'Fail gate when no audio track exists or mean volume is below -55 dB',
      },
      'extract-review-frames': {
        type: 'boolean',
        description: 'Extract poster.png (~25% mark) and 4-frame contact-strip.png for blind visual audit',
      },
      'out-dir': {
        type: 'string',
        description: 'Output directory for extracted review frames (defaults to the video file directory)',
      },
      handoff: {
        type: 'string',
        description: 'Optional preheat-handoff.json path to validate pre-shoot admission alongside the video gate',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      verdict: { type: 'string', enum: ['pass', 'fail'] },
      file: { type: 'string' },
      aspect: { type: 'string' },
      probe: { type: 'object' },
      black_segments: { type: 'array' },
      failed_gates: { type: 'array' },
      gates: { type: 'array' },
      handoff_validation: { type: 'object' },
      review_artifacts: { type: 'object' },
      blind_audit_checklist: { type: 'object' },
    },
  },
  useWhen: [
    'Verifying rendered promo MP4 clips meet universal H.264/yuv420p playback, aspect ratio, duration, and non-black visual gates before publishing',
  ],
  avoidWhen: ['Publishing content directly to social networks (use `aisaaskit growth publish schedule`)'],
  examples: [
    'aisaaskit growth promote video-gate --file ./media/promo-9x16.mp4 --aspect 9:16 --extract-review-frames --json',
    'aisaaskit growth promote video-gate --file ./media/promo-16x9.mp4 --aspect 16:9 --handoff ./preheat-handoff.json --json',
  ],
}

function resolveBooleanAndPossiblePositional(
  flags: CommandContext['flags'],
  key: string,
): { enabled: boolean; leakedPositional?: string } {
  const raw = flags[key]
  if (raw === undefined) return { enabled: false }
  if (typeof raw === 'boolean') return { enabled: raw }
  const val = Array.isArray(raw) ? raw[raw.length - 1] ?? '' : raw
  const lowered = val.trim().toLowerCase()
  if (lowered === 'true' || lowered === '1') return { enabled: true }
  if (lowered === 'false' || lowered === '0') return { enabled: false }
  return { enabled: true, leakedPositional: val }
}

export async function handleGrowthPromoteVideoGate(ctx: CommandContext): Promise<CommandResult> {
  const requireAudioFlag = resolveBooleanAndPossiblePositional(ctx.flags, 'require-audio')
  const extractFramesFlag = resolveBooleanAndPossiblePositional(ctx.flags, 'extract-review-frames')

  const rawFile = (
    getStringFlag(ctx.flags, 'file') ??
    ctx.positionals[0] ??
    requireAudioFlag.leakedPositional ??
    extractFramesFlag.leakedPositional ??
    ''
  ).trim()

  if (!rawFile) {
    throw new CliExecutionError({
      code: 'MISSING_VIDEO_FILE',
      category: 'args',
      reason: 'Required --file <mp4> (or positional <file>) is missing for `aisaaskit growth promote video-gate`.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const filePath = resolve(ctx.cwd, rawFile)
  const aspect = parseAspectFlag(getStringFlag(ctx.flags, 'aspect'))
  const minDurationSec = parseOptionalPositiveNumber(
    getStringFlag(ctx.flags, 'min-duration'),
    'min-duration',
    0.5,
    600,
  )
  const maxDurationSec = parseOptionalPositiveNumber(
    getStringFlag(ctx.flags, 'max-duration'),
    'max-duration',
    0.5,
    600,
  )
  if (
    minDurationSec !== undefined &&
    maxDurationSec !== undefined &&
    minDurationSec > maxDurationSec
  ) {
    throw new CliExecutionError({
      code: 'INVALID_DURATION_RANGE',
      category: 'args',
      reason: `--min-duration (${minDurationSec}) cannot exceed --max-duration (${maxDurationSec}).`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const handoffFlag = getStringFlag(ctx.flags, 'handoff')?.trim()
  let handoffValidation: PreheatHandoffValidationResult | undefined
  if (handoffFlag) {
    const handoffJson = readJsonFileStrict(resolve(ctx.cwd, handoffFlag), 'Preheat handoff')
    handoffValidation = validatePreheatHandoffPreShoot(handoffJson)
  }

  const gateResult = await runVideoGate({
    filePath,
    aspect,
    minDurationSec,
    maxDurationSec,
    requireAudio: requireAudioFlag.enabled,
  })

  let reviewArtifacts: VideoReviewArtifacts | undefined
  let blindAuditChecklist: BlindAuditChecklist | undefined
  if (extractFramesFlag.enabled && existsSync(filePath) && gateResult.probe.duration_sec > 0) {
    const outDirFlag = getStringFlag(ctx.flags, 'out-dir')?.trim()
    const targetOutDir = outDirFlag ? resolve(ctx.cwd, outDirFlag) : undefined
    reviewArtifacts = await extractVideoReviewArtifacts({
      filePath,
      outDir: targetOutDir,
      durationSec: gateResult.probe.duration_sec,
      fps: gateResult.probe.fps || 24,
      aspect,
    })
    blindAuditChecklist = buildBlindAuditChecklist({
      title: handoffValidation?.normalized?.title,
      aspect,
      liveUrl: handoffValidation?.normalized?.live_url,
      posterPath: reviewArtifacts.poster_path,
      contactStripPath: reviewArtifacts.contact_strip_path,
      mp4Path: filePath,
      boundaryDisclaimer: handoffValidation?.normalized?.boundary_disclaimer,
      keyNumbers: handoffValidation?.normalized?.key_numbers,
    })
  }

  const handoffOk = !handoffValidation || handoffValidation.ok
  const overallOk = gateResult.ok && handoffOk
  const combinedFailed = [
    ...gateResult.failed_gates,
    ...(handoffValidation && !handoffValidation.ok
      ? handoffValidation.failed_checks.map((c) => `handoff:${c}`)
      : []),
  ]

  const payload = {
    ...gateResult,
    ok: overallOk,
    verdict: overallOk ? ('pass' as const) : ('fail' as const),
    failed_gates: combinedFailed,
    ...(handoffValidation ? { handoff_validation: handoffValidation } : {}),
    ...(reviewArtifacts ? { review_artifacts: reviewArtifacts } : {}),
    ...(blindAuditChecklist ? { blind_audit_checklist: blindAuditChecklist } : {}),
  }

  if (!overallOk) {
    const res = okResult(GROWTH_PROMOTE_VIDEO_GATE_SPEC.id, payload)
    res.exitCode = EXIT_CODES.GATE_FAILED
    res.envelope.ok = false
    res.envelope.status = 'failed'
    res.envelope.verdict = 'failed'
    res.envelope.can_proceed = false
    res.envelope.error = {
      code: 'VIDEO_GATE_FAILED',
      category: 'gate',
      reason: `Video quality gate failed (${combinedFailed.join(', ')}).`,
      retryable: false,
      exit_code: EXIT_CODES.GATE_FAILED,
      hint: 'Re-encode with H.264/yuv420p/+faststart at exact aspect ratio and target duration without black-frame collapse, then re-run `aisaaskit growth promote video-gate`.',
    }
    return res
  }

  const res = okResult(GROWTH_PROMOTE_VIDEO_GATE_SPEC.id, payload)
  res.envelope.verdict = 'passed'
  return res
}

export const GROWTH_PROMOTE_VIDEO_SPEC: CommandSpec = {
  id: 'growth.promote.video',
  path: ['growth', 'promote', 'video'],
  summary:
    'Plan and deterministically render H.264/yuv420p +faststart promo videos (9:16 Shorts/Reels or 16:9 demos) with preheat-handoff pre-shoot admission, leak scanning, review frames, and automatic video-gate verification',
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
      handoff: {
        type: 'string',
        description: 'Path to verified preheat-handoff.json (enforces pre-shoot admission gate)',
      },
      url: {
        type: 'string',
        description: 'Public https:// target landing URL',
      },
      'after-url': {
        type: 'string',
        description: 'Optional public https:// URL for the After/output state',
      },
      project: {
        type: 'string',
        description: 'Optional project ID (used for .aisaas/media/<project>/video default output directory)',
      },
      dir: {
        type: 'string',
        description: 'Optional local project directory',
      },
      title: {
        type: 'string',
        description: 'Video title / product headline',
      },
      hook: {
        type: 'string',
        description: 'Opening 0-3s hook text (defaults to first video_seed.hook_variants entry from handoff)',
      },
      cta: {
        type: 'string',
        description: 'Closing CTA headline displayed on the endcard',
      },
      aspect: {
        type: 'string',
        enum: ['9:16', '16:9'],
        default: '9:16',
        description: 'Target video aspect ratio: 9:16 (1080x1920) or 16:9 (1280x720)',
      },
      duration: {
        type: 'number',
        description: 'Target video duration in seconds (default: 20 for 9:16, 15 for 16:9)',
      },
      'before-image': {
        type: 'string',
        description: 'Optional local PNG/JPG image path composed into the Before scene',
      },
      'after-image': {
        type: 'string',
        description: 'Optional local PNG/JPG image path composed into the After scene',
      },
      'capture-screenshots': {
        type: 'boolean',
        description: 'Optionally capture live QA-isolated 1280x720 before/after screenshots via Playwright/Chrome when --render is set and image paths are omitted',
      },
      'out-dir': {
        type: 'string',
        description: 'Output directory for rendered MP4, poster.png, contact-strip.png, and video-handoff.json',
      },
      render: {
        type: 'boolean',
        description: 'Execute local FFmpeg render pipeline, extract review frames, and automatically run video-gate',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      schema_version: { type: 'string' },
      status: { type: 'string' },
      rendered: { type: 'boolean' },
      mp4_path: { type: 'string' },
      poster_path: { type: 'string' },
      contact_strip_path: { type: 'string' },
      video_gate: { type: 'object' },
      blind_audit_checklist: { type: 'object' },
      leak_scan: { type: 'object' },
    },
  },
  useWhen: [
    'Generating deterministic 9:16 Shorts/Reels or 16:9 promo videos with pre-shoot preheat verification, leak checks, poster/contact-strip review frames, and automated FFprobe quality gating',
  ],
  avoidWhen: [
    'Only capturing static screenshots or OG cards (use `aisaaskit growth promote media`)',
  ],
  examples: [
    'aisaaskit growth promote video --url https://example.com --project my-app --title "My App" --hook "Cut manual triage in half" --aspect 9:16 --dry-run --json',
    'aisaaskit growth promote video --handoff ./preheat-handoff.json --aspect 9:16 --render --json',
  ],
}

export async function handleGrowthPromoteVideo(ctx: CommandContext): Promise<CommandResult> {
  const handoffFlag = getStringFlag(ctx.flags, 'handoff')?.trim()
  const url = getStringFlag(ctx.flags, 'url')?.trim() || undefined
  const afterUrl = getStringFlag(ctx.flags, 'after-url')?.trim() || undefined
  const project = (ctx.project ?? getStringFlag(ctx.flags, 'project') ?? '').trim() || undefined
  const title = getStringFlag(ctx.flags, 'title')?.trim() || undefined
  const hook = getStringFlag(ctx.flags, 'hook')?.trim() || undefined
  const cta = getStringFlag(ctx.flags, 'cta')?.trim() || undefined
  const aspect = parseAspectFlag(getStringFlag(ctx.flags, 'aspect'))
  const durationSec = parseOptionalPositiveNumber(
    getStringFlag(ctx.flags, 'duration'),
    'duration',
    3,
    180,
  )
  const beforeImageFlag = getStringFlag(ctx.flags, 'before-image')?.trim()
  const afterImageFlag = getStringFlag(ctx.flags, 'after-image')?.trim()
  const shouldRender = getBooleanFlag(ctx.flags, 'render')
  const captureScreenshots = getBooleanFlag(ctx.flags, 'capture-screenshots')

  const baseDir = ctx.projectDir ?? getStringFlag(ctx.flags, 'dir') ?? ctx.cwd
  const outDirFlag = getStringFlag(ctx.flags, 'out-dir')?.trim()

  let outDir: string
  if (outDirFlag) {
    outDir = resolve(ctx.cwd, outDirFlag)
  } else {
    let derivedSlug = project ?? ''
    if (!derivedSlug && url) {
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
        .slice(0, 64) || 'video'
    outDir = resolve(baseDir, '.aisaas', 'media', safeSlug, 'video')
  }

  const result = await executePromoteVideo({
    ...(handoffFlag ? { handoffPath: resolve(ctx.cwd, handoffFlag) } : {}),
    url,
    afterUrl,
    project,
    title,
    hook,
    cta,
    aspect,
    durationSec,
    ...(beforeImageFlag ? { beforeImage: resolve(ctx.cwd, beforeImageFlag) } : {}),
    ...(afterImageFlag ? { afterImage: resolve(ctx.cwd, afterImageFlag) } : {}),
    outDir,
    render: shouldRender,
    dryRun: ctx.dryRun,
    captureScreenshots,
  })

  if (result.rendered && result.video_gate && !result.video_gate.ok) {
    const res = okResult(GROWTH_PROMOTE_VIDEO_SPEC.id, result, {
      notices: result.notices.length > 0 ? result.notices : undefined,
    })
    res.exitCode = EXIT_CODES.GATE_FAILED
    res.envelope.ok = false
    res.envelope.status = 'failed'
    res.envelope.verdict = 'failed'
    res.envelope.can_proceed = false
    res.envelope.error = {
      code: 'VIDEO_GATE_FAILED',
      category: 'gate',
      reason: `Rendered video failed automated video-gate (${result.video_gate.failed_gates.join(', ')}).`,
      retryable: false,
      exit_code: EXIT_CODES.GATE_FAILED,
      hint: 'Adjust --duration, --aspect, or input images and re-run `aisaaskit growth promote video --render`.',
    }
    return res
  }

  const res = okResult(GROWTH_PROMOTE_VIDEO_SPEC.id, result, {
    notices: result.notices.length > 0 ? result.notices : undefined,
  })
  if (result.rendered && result.video_gate?.ok) {
    res.envelope.verdict = 'passed'
  }
  return res
}
