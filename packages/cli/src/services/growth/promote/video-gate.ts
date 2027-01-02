import { execFile } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { assertSafePublicHttpUrl } from '../../discover/shared.js'

const execFileAsync = promisify(execFile)

export type VideoAspect = '9:16' | '16:9'

export type VideoExecFn = (
  bin: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string }>

export const DEFAULT_VIDEO_GATE_LIMITS: Readonly<
  Record<
    VideoAspect,
    {
      minWidth: number
      targetRatio: number
      ratioTolerance: number
      minDurationSec: number
      maxDurationSec: number
    }
  >
> = {
  '9:16': {
    minWidth: 720,
    targetRatio: 9 / 16,
    ratioTolerance: 0.02,
    minDurationSec: 15,
    maxDurationSec: 35,
  },
  '16:9': {
    minWidth: 1280,
    targetRatio: 16 / 9,
    ratioTolerance: 0.02,
    minDurationSec: 5,
    maxDurationSec: 120,
  },
} as const

export const VIDEO_MIN_FILE_BYTES = 10 * 1024
export const VIDEO_MIN_FPS = 20
export const VIDEO_MAX_BLACK_RATIO = 0.25
export const VIDEO_MAX_CONTINUOUS_BLACK_SEC = 3
export const VIDEO_OPENING_WHITE_WINDOW_SEC = 3
export const VIDEO_MAX_OPENING_WHITE_SEGMENT_SEC = 0.25
export const VIDEO_MAX_OPENING_WHITE_TOTAL_SEC = 0.5
export const VIDEO_MIN_AUDIO_MEAN_VOLUME_DB = -55

const SUPPORTED_PREHEAT_HANDOFF_SCHEMAS = new Set([
  'preheat-handoff.v1',
  'preheat-handoff.v2',
])

const ALLOWED_QA_UTM_SOURCES = new Set(['qa', 'internal'])

export interface PreheatHandoffCheck {
  id: string
  passed: boolean
  message: string
}

export interface NormalizedPreheatHandoff {
  schema_version: 'preheat-handoff.v1' | 'preheat-handoff.v2'
  project_id?: string
  smoke_id?: string
  slug?: string
  title?: string
  live_url: string
  capture_target_url: string
  hook_variants: string[]
  key_numbers: string[]
  boundary_disclaimer: string
  cta?: string
  before_image?: string
  after_image?: string
}

export interface PreheatHandoffValidationResult {
  ok: boolean
  verdict: 'pass' | 'fail'
  schema_version: string | null
  failed_checks: string[]
  checks: PreheatHandoffCheck[]
  normalized?: NormalizedPreheatHandoff
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeKeyNumberEntry(item: unknown): string | null {
  if (typeof item === 'string') {
    const trimmed = item.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof item === 'number' && Number.isFinite(item)) {
    return String(item)
  }
  if (isRecord(item)) {
    const label = typeof item.label === 'string' ? item.label.trim() : ''
    const value =
      typeof item.value === 'string'
        ? item.value.trim()
        : typeof item.value === 'number' && Number.isFinite(item.value)
          ? String(item.value)
          : ''
    const text = typeof item.text === 'string' ? item.text.trim() : ''
    if (label && value) return `${label}: ${value}`
    if (value) return value
    if (text) return text
  }
  return null
}

function validateSafePublicHttpsUrl(raw: unknown): { ok: boolean; url?: URL; reason?: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, reason: 'URL is missing or empty' }
  }
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reason: `Malformed URL "${trimmed}"` }
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: `URL must use https:// (got "${parsed.protocol}")` }
  }
  try {
    assertSafePublicHttpUrl(trimmed)
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : 'URL is not a safe public HTTP(S) target',
    }
  }
  return { ok: true, url: parsed }
}

/**
 * Hard pre-shoot admission gate for `preheat-handoff.v1` / `preheat-handoff.v2`.
 * Prevents wasting render cycles on unverified preheat pages or polluting live human funnels.
 */
export function validatePreheatHandoffPreShoot(
  handoff: unknown,
  opts?: { requireKeyNumbers?: boolean },
): PreheatHandoffValidationResult {
  const checks: PreheatHandoffCheck[] = []

  if (!isRecord(handoff)) {
    checks.push({
      id: 'handoff_object',
      passed: false,
      message: 'Preheat handoff payload must be a JSON object.',
    })
    return {
      ok: false,
      verdict: 'fail',
      schema_version: null,
      failed_checks: ['handoff_object'],
      checks,
    }
  }

  const schemaVersionRaw =
    typeof handoff.schema_version === 'string' ? handoff.schema_version.trim() : ''
  const schemaOk = SUPPORTED_PREHEAT_HANDOFF_SCHEMAS.has(schemaVersionRaw)
  checks.push({
    id: 'schema_version',
    passed: schemaOk,
    message: schemaOk
      ? `Supported schema_version "${schemaVersionRaw}".`
      : `Unsupported or missing schema_version "${schemaVersionRaw || '(empty)'}" (expected preheat-handoff.v1 or preheat-handoff.v2).`,
  })

  const verification = isRecord(handoff.verification) ? handoff.verification : null
  const overallStatus =
    verification && typeof verification.overall_status === 'string'
      ? verification.overall_status.trim().toLowerCase()
      : ''
  const verifiedOk = overallStatus === 'verified'
  checks.push({
    id: 'verification_verified',
    passed: verifiedOk,
    message: verifiedOk
      ? 'verification.overall_status is "verified".'
      : `verification.overall_status must be "verified" before shooting (got "${overallStatus || 'missing'}").`,
  })

  const liveUrlCheck = validateSafePublicHttpsUrl(handoff.live_url)
  checks.push({
    id: 'live_url_https',
    passed: liveUrlCheck.ok,
    message: liveUrlCheck.ok
      ? `live_url is a safe public https:// URL (${liveUrlCheck.url!.origin}).`
      : `live_url failed safe public https:// validation: ${liveUrlCheck.reason}.`,
  })

  const captureUrlCheck = validateSafePublicHttpsUrl(handoff.capture_target_url)
  const captureUtmSource = captureUrlCheck.ok
    ? (captureUrlCheck.url!.searchParams.get('utm_source') ?? '').trim().toLowerCase()
    : ''
  const captureQaOk = captureUrlCheck.ok && ALLOWED_QA_UTM_SOURCES.has(captureUtmSource)
  checks.push({
    id: 'capture_target_url_qa_isolated',
    passed: captureQaOk,
    message: captureQaOk
      ? `capture_target_url enforces QA isolation (utm_source=${captureUtmSource}).`
      : !captureUrlCheck.ok
        ? `capture_target_url failed safe public https:// validation: ${captureUrlCheck.reason}.`
        : `capture_target_url must include utm_source=qa or utm_source=internal to avoid polluting live human funnels (got utm_source="${captureUtmSource || 'missing'}").`,
  })

  const videoSeed = isRecord(handoff.video_seed) ? handoff.video_seed : null
  const hookVariants = Array.isArray(videoSeed?.hook_variants)
    ? videoSeed.hook_variants
        .filter((h): h is string => typeof h === 'string')
        .map((h) => h.trim())
        .filter((h) => h.length > 0)
    : []
  const hooksOk = hookVariants.length >= 1
  checks.push({
    id: 'video_seed_hook_variants',
    passed: hooksOk,
    message: hooksOk
      ? `video_seed.hook_variants provides ${hookVariants.length} hook variant(s).`
      : 'video_seed.hook_variants must include at least 1 non-empty hook string.',
  })

  const keyNumbersProvided = videoSeed !== null && videoSeed.key_numbers !== undefined
  const keyNumbers = Array.isArray(videoSeed?.key_numbers)
    ? videoSeed.key_numbers
        .map((item) => normalizeKeyNumberEntry(item))
        .filter((item): item is string => item !== null)
    : []
  const keyNumbersRequired = Boolean(opts?.requireKeyNumbers) || keyNumbersProvided
  const keyNumbersOk = !keyNumbersRequired || keyNumbers.length >= 1
  checks.push({
    id: 'video_seed_key_numbers',
    passed: keyNumbersOk,
    message: keyNumbersOk
      ? keyNumbers.length >= 1
        ? `video_seed.key_numbers provides ${keyNumbers.length} verified proof metric(s).`
        : 'video_seed.key_numbers omitted (optional when not provided).'
      : 'video_seed.key_numbers must contain at least 1 non-empty metric when provided or required.',
  })

  const boundaryDisclaimer =
    typeof videoSeed?.boundary_disclaimer === 'string'
      ? videoSeed.boundary_disclaimer.trim()
      : ''
  const disclaimerOk = boundaryDisclaimer.length > 0
  checks.push({
    id: 'video_seed_boundary_disclaimer',
    passed: disclaimerOk,
    message: disclaimerOk
      ? 'video_seed.boundary_disclaimer is non-empty.'
      : 'video_seed.boundary_disclaimer is required and must be non-empty.',
  })

  const failedChecks = checks.filter((c) => !c.passed).map((c) => c.id)
  const ok = failedChecks.length === 0

  let normalized: NormalizedPreheatHandoff | undefined
  if (ok && liveUrlCheck.url && captureUrlCheck.url) {
    const projectId =
      typeof handoff.project_id === 'string' && handoff.project_id.trim()
        ? handoff.project_id.trim()
        : typeof handoff.app_id === 'string' && handoff.app_id.trim()
          ? handoff.app_id.trim()
          : undefined
    const smokeId =
      typeof handoff.smoke_id === 'string' && handoff.smoke_id.trim()
        ? handoff.smoke_id.trim()
        : undefined
    const slug =
      typeof handoff.slug === 'string' && handoff.slug.trim() ? handoff.slug.trim() : undefined
    const title =
      typeof handoff.title === 'string' && handoff.title.trim()
        ? handoff.title.trim()
        : typeof videoSeed?.title === 'string' && videoSeed.title.trim()
          ? videoSeed.title.trim()
          : undefined
    const cta =
      typeof videoSeed?.cta_line === 'string' && videoSeed.cta_line.trim()
        ? videoSeed.cta_line.trim()
        : typeof videoSeed?.cta === 'string' && videoSeed.cta.trim()
          ? videoSeed.cta.trim()
          : typeof handoff.cta === 'string' && handoff.cta.trim()
            ? handoff.cta.trim()
            : undefined
    const desktopInteraction =
      verification && isRecord(verification.desktop_interaction)
        ? verification.desktop_interaction
        : null
    const beforeImage =
      typeof desktopInteraction?.screenshot_before_path === 'string' &&
      desktopInteraction.screenshot_before_path.trim()
        ? desktopInteraction.screenshot_before_path.trim()
        : undefined
    const afterImage =
      typeof desktopInteraction?.screenshot_after_path === 'string' &&
      desktopInteraction.screenshot_after_path.trim()
        ? desktopInteraction.screenshot_after_path.trim()
        : undefined

    normalized = {
      schema_version: schemaVersionRaw as 'preheat-handoff.v1' | 'preheat-handoff.v2',
      ...(projectId ? { project_id: projectId } : {}),
      ...(smokeId ? { smoke_id: smokeId } : {}),
      ...(slug ? { slug } : {}),
      ...(title ? { title } : {}),
      live_url: liveUrlCheck.url.toString(),
      capture_target_url: captureUrlCheck.url.toString(),
      hook_variants: hookVariants,
      key_numbers: keyNumbers,
      boundary_disclaimer: boundaryDisclaimer,
      ...(cta ? { cta } : {}),
      ...(beforeImage ? { before_image: beforeImage } : {}),
      ...(afterImage ? { after_image: afterImage } : {}),
    }
  }

  return {
    ok,
    verdict: ok ? 'pass' : 'fail',
    schema_version: schemaVersionRaw || null,
    failed_checks: failedChecks,
    checks,
    ...(normalized ? { normalized } : {}),
  }
}

export function resolveVideoBinaryPath(
  kind: 'ffmpeg' | 'ffprobe',
  explicitPath?: string,
  existsFn: (p: string) => boolean = existsSync,
): string {
  const explicit = explicitPath?.trim()
  if (explicit) return explicit

  const envVal =
    kind === 'ffmpeg' ? process.env.FFMPEG_BIN?.trim() : process.env.FFPROBE_BIN?.trim()
  if (envVal) return envVal

  const candidates =
    kind === 'ffmpeg'
      ? ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']
      : ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', '/usr/bin/ffprobe']

  for (const candidate of candidates) {
    if (existsFn(candidate)) return candidate
  }
  return kind
}

async function defaultVideoExecFn(
  bin: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(bin, args, {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
    encoding: 'utf8',
  })
  return {
    stdout: typeof res.stdout === 'string' ? res.stdout : String(res.stdout ?? ''),
    stderr: typeof res.stderr === 'string' ? res.stderr : String(res.stderr ?? ''),
  }
}

export interface VideoBlackSegment {
  start_sec: number
  end_sec: number
  duration_sec: number
}

export interface VideoWhiteSegment {
  start_sec: number
  end_sec: number
  duration_sec: number
}

export interface VideoProbeSummary {
  width: number
  height: number
  duration_sec: number
  codec: string | null
  pix_fmt: string | null
  fps: number
  bitrate_bps: number
  format_name: string | null
  has_audio: boolean
  audio_mean_volume_db: number | null
  moov_before_mdat: boolean | null
  size_bytes: number
}

export interface VideoGateItem {
  id: string
  passed: boolean
  status: 'pass' | 'fail'
  message: string
  note?: string
}

export interface VideoGateResult {
  ok: boolean
  verdict: 'pass' | 'fail'
  file: string
  aspect: VideoAspect
  probe: VideoProbeSummary
  black_segments: VideoBlackSegment[]
  opening_white_segments: VideoWhiteSegment[]
  failed_gates: string[]
  gates: VideoGateItem[]
}

export interface RunVideoGateOptions {
  filePath: string
  aspect?: VideoAspect
  minDurationSec?: number
  maxDurationSec?: number
  requireAudio?: boolean
  ffprobePath?: string
  ffmpegPath?: string
  execFn?: VideoExecFn
  existsFn?: (p: string) => boolean
  statFn?: (p: string) => { size: number }
}

interface FfprobeStream {
  codec_type?: string
  codec_name?: string
  pix_fmt?: string
  width?: number
  height?: number
  avg_frame_rate?: string
  r_frame_rate?: string
  duration?: string
  bit_rate?: string
}

interface FfprobeJson {
  format?: {
    format_name?: string
    duration?: string
    size?: string
    bit_rate?: string
  }
  streams?: FfprobeStream[]
}

export function parseFfprobeFrameRate(raw: string | undefined): number {
  if (!raw || typeof raw !== 'string') return 0
  const trimmed = raw.trim()
  if (!trimmed) return 0
  if (trimmed.includes('/')) {
    const [numStr, denStr] = trimmed.split('/')
    const num = Number.parseFloat(numStr ?? '')
    const den = Number.parseFloat(denStr ?? '')
    if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return 0
    return Number((num / den).toFixed(3))
  }
  const parsed = Number.parseFloat(trimmed)
  return Number.isFinite(parsed) && parsed > 0 ? Number(parsed.toFixed(3)) : 0
}

export function parseBlackDetectOutput(output: string): VideoBlackSegment[] {
  const segments: VideoBlackSegment[] = []
  const re =
    /black_start:([0-9]+(?:\.[0-9]+)?)\s+black_end:([0-9]+(?:\.[0-9]+)?)\s+black_duration:([0-9]+(?:\.[0-9]+)?)/g
  for (const match of output.matchAll(re)) {
    const startSec = Number.parseFloat(match[1]!)
    const endSec = Number.parseFloat(match[2]!)
    const durationSec = Number.parseFloat(match[3]!)
    if (
      Number.isFinite(startSec) &&
      Number.isFinite(endSec) &&
      Number.isFinite(durationSec) &&
      durationSec >= 0
    ) {
      segments.push({
        start_sec: Number(startSec.toFixed(3)),
        end_sec: Number(endSec.toFixed(3)),
        duration_sec: Number(durationSec.toFixed(3)),
      })
    }
  }
  return segments
}

export function parseMeanVolumeDb(output: string): number | null {
  const match = /mean_volume:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*dB/i.exec(output)
  if (!match) return null
  const val = Number.parseFloat(match[1]!)
  return Number.isFinite(val) ? Number(val.toFixed(2)) : null
}

/**
 * Inspect top-level ISO BMFF / MP4 box order to see if `moov` precedes `mdat` (+faststart).
 */
export function inspectMp4MoovBeforeMdat(filePath: string): boolean | null {
  let fd: number | null = null
  try {
    const size = statSync(filePath).size
    if (size < 16) return null
    fd = openSync(filePath, 'r')
    let offset = 0
    const header = Buffer.alloc(16)
    let moovOffset: number | null = null
    let mdatOffset: number | null = null

    for (let iter = 0; iter < 64 && offset + 8 <= size; iter += 1) {
      const readBytes = readSync(fd, header, 0, Math.min(16, size - offset), offset)
      if (readBytes < 8) break
      const boxSize32 = header.readUInt32BE(0)
      const boxType = header.subarray(4, 8).toString('ascii')
      let boxSize = boxSize32
      if (boxSize32 === 1) {
        if (readBytes < 16) break
        const big = header.readBigUInt64BE(8)
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) break
        boxSize = Number(big)
      } else if (boxSize32 === 0) {
        boxSize = size - offset
      }
      if (boxSize < 8) break

      if (boxType === 'moov' && moovOffset === null) moovOffset = offset
      if (boxType === 'mdat' && mdatOffset === null) mdatOffset = offset
      if (moovOffset !== null && mdatOffset !== null) break

      offset += boxSize
    }

    if (moovOffset === null || mdatOffset === null) return null
    return moovOffset < mdatOffset
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Deterministic FFprobe + FFmpeg quality gate for promo MP4 deliverables.
 */
export async function runVideoGate(opts: RunVideoGateOptions): Promise<VideoGateResult> {
  const aspect: VideoAspect = opts.aspect ?? '9:16'
  const limits = DEFAULT_VIDEO_GATE_LIMITS[aspect]
  const minDurationSec = opts.minDurationSec ?? limits.minDurationSec
  const maxDurationSec = opts.maxDurationSec ?? limits.maxDurationSec
  const requireAudio = Boolean(opts.requireAudio)
  const filePath = resolve(opts.filePath)
  const existsFn = opts.existsFn ?? existsSync
  const statFn = opts.statFn ?? statSync
  const execFn = opts.execFn ?? defaultVideoExecFn

  const probe: VideoProbeSummary = {
    width: 0,
    height: 0,
    duration_sec: 0,
    codec: null,
    pix_fmt: null,
    fps: 0,
    bitrate_bps: 0,
    format_name: null,
    has_audio: false,
    audio_mean_volume_db: null,
    moov_before_mdat: null,
    size_bytes: 0,
  }
  const blackSegments: VideoBlackSegment[] = []
  const openingWhiteSegments: VideoWhiteSegment[] = []
  const gates: VideoGateItem[] = []

  const pushGate = (id: string, passed: boolean, message: string, note?: string) => {
    gates.push({
      id,
      passed,
      status: passed ? 'pass' : 'fail',
      message,
      ...(note ? { note } : {}),
    })
  }

  // Gate 1: file_exists_and_non_empty (> 10 KB)
  const fileExists = existsFn(filePath)
  if (fileExists) {
    try {
      probe.size_bytes = statFn(filePath).size
    } catch {
      probe.size_bytes = 0
    }
  }
  const fileSizeOk = fileExists && probe.size_bytes > VIDEO_MIN_FILE_BYTES
  pushGate(
    'file_exists_and_non_empty',
    fileSizeOk,
    fileSizeOk
      ? `File exists and is ${probe.size_bytes} bytes (> ${VIDEO_MIN_FILE_BYTES} bytes).`
      : !fileExists
        ? `Video file does not exist at ${filePath}.`
        : `Video file is too small (${probe.size_bytes} bytes <= ${VIDEO_MIN_FILE_BYTES} bytes).`,
  )

  if (!fileExists) {
    pushGate('video_stream_codec', false, 'Skipped ffprobe because video file does not exist.')
    pushGate('resolution_and_aspect', false, 'Skipped resolution check because video file does not exist.')
    pushGate('duration_window', false, 'Skipped duration check because video file does not exist.')
    pushGate('faststart_moov', false, 'Skipped container/bitrate/fps check because video file does not exist.')
    pushGate('no_black_frame_collapse', false, 'Skipped blackdetect because video file does not exist.')
    pushGate('no_opening_white_flash', false, 'Skipped opening white-flash check because video file does not exist.')
    pushGate(
      'audio_track_check',
      !requireAudio,
      requireAudio
        ? 'Skipped audio check because video file does not exist.'
        : 'silent_visual_only (video file missing).',
      requireAudio ? undefined : 'silent_visual_only',
    )
    const failedGates = gates.filter((g) => !g.passed).map((g) => g.id)
    return {
      ok: false,
      verdict: 'fail',
      file: filePath,
      aspect,
      probe,
      black_segments: blackSegments,
      opening_white_segments: openingWhiteSegments,
      failed_gates: failedGates,
      gates,
    }
  }

  // Probe container & streams via ffprobe (even if size <= 10 KB, so all defect gates are reported)
  const ffprobeBin = resolveVideoBinaryPath('ffprobe', opts.ffprobePath, existsFn)
  const ffmpegBin = resolveVideoBinaryPath('ffmpeg', opts.ffmpegPath, existsFn)

  let probeJson: FfprobeJson | null = null
  let probeError: string | null = null
  try {
    const res = await execFn(ffprobeBin, [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ])
    probeJson = JSON.parse(res.stdout) as FfprobeJson
  } catch (err) {
    probeError = err instanceof Error ? err.message : String(err)
  }

  if (probeJson) {
    const streams = Array.isArray(probeJson.streams) ? probeJson.streams : []
    const videoStream = streams.find((s) => s.codec_type === 'video')
    const audioStream = streams.find((s) => s.codec_type === 'audio')

    probe.format_name = probeJson.format?.format_name ?? null
    probe.has_audio = Boolean(audioStream)
    const rawDuration = probeJson.format?.duration ?? videoStream?.duration
    const parsedDuration = rawDuration ? Number.parseFloat(rawDuration) : 0
    probe.duration_sec =
      Number.isFinite(parsedDuration) && parsedDuration > 0
        ? Number(parsedDuration.toFixed(3))
        : 0

    const rawBitrate = probeJson.format?.bit_rate ?? videoStream?.bit_rate
    const parsedBitrate = rawBitrate ? Number.parseInt(rawBitrate, 10) : 0
    probe.bitrate_bps = Number.isFinite(parsedBitrate) && parsedBitrate > 0 ? parsedBitrate : 0

    if (probe.size_bytes === 0 && probeJson.format?.size) {
      const parsedSize = Number.parseInt(probeJson.format.size, 10)
      if (Number.isFinite(parsedSize) && parsedSize > 0) {
        probe.size_bytes = parsedSize
      }
    }

    if (videoStream) {
      probe.codec = videoStream.codec_name ?? null
      probe.pix_fmt = videoStream.pix_fmt ?? null
      probe.width = typeof videoStream.width === 'number' ? videoStream.width : 0
      probe.height = typeof videoStream.height === 'number' ? videoStream.height : 0
      probe.fps =
        parseFfprobeFrameRate(videoStream.avg_frame_rate) ||
        parseFfprobeFrameRate(videoStream.r_frame_rate)
    }
  }

  if (existsSync(filePath)) {
    probe.moov_before_mdat = inspectMp4MoovBeforeMdat(filePath)
  }

  // Gate 2: video_stream_codec (h264 + yuv420p)
  const codecOk =
    probeError === null && probe.codec === 'h264' && probe.pix_fmt === 'yuv420p'
  pushGate(
    'video_stream_codec',
    codecOk,
    codecOk
      ? `Video stream is h264 with yuv420p pixel format.`
      : probeError
        ? `ffprobe failed: ${probeError}`
        : `Expected codec=h264 and pix_fmt=yuv420p (got codec=${probe.codec ?? 'none'}, pix_fmt=${probe.pix_fmt ?? 'none'}).`,
  )

  // Gate 3: resolution_and_aspect
  let resolutionOk = false
  let resolutionMessage = ''
  if (probe.width > 0 && probe.height > 0) {
    const actualRatio = probe.width / probe.height
    const ratioDelta = Math.abs(actualRatio - limits.targetRatio) / limits.targetRatio
    const orientationOk =
      aspect === '9:16' ? probe.height > probe.width : probe.width > probe.height
    const minWidthOk = probe.width >= limits.minWidth
    const ratioOk = ratioDelta <= limits.ratioTolerance
    resolutionOk = orientationOk && minWidthOk && ratioOk
    resolutionMessage = resolutionOk
      ? `Resolution ${probe.width}x${probe.height} matches ${aspect} within 2% (delta ${(ratioDelta * 100).toFixed(2)}%).`
      : `Resolution ${probe.width}x${probe.height} failed ${aspect} constraints (orientationOk=${orientationOk}, minWidth>=${limits.minWidth}:${minWidthOk}, ratioDelta=${(ratioDelta * 100).toFixed(2)}%<=2%:${ratioOk}).`
  } else {
    resolutionMessage = `Missing valid video dimensions (${probe.width}x${probe.height}).`
  }
  pushGate('resolution_and_aspect', resolutionOk, resolutionMessage)

  // Gate 4: duration_window
  const durationOk =
    probe.duration_sec >= minDurationSec && probe.duration_sec <= maxDurationSec
  pushGate(
    'duration_window',
    durationOk,
    durationOk
      ? `Duration ${probe.duration_sec}s is within [${minDurationSec}s, ${maxDurationSec}s].`
      : `Duration ${probe.duration_sec}s is outside required window [${minDurationSec}s, ${maxDurationSec}s].`,
  )

  // Gate 5: faststart_moov (mp4 container format, non-zero bitrate, fps >= 20)
  const formatLower = (probe.format_name ?? '').toLowerCase()
  const isMp4Format = formatLower.split(',').some((tok) => tok.trim() === 'mp4')
  const bitrateOk = probe.bitrate_bps > 0
  const fpsOk = probe.fps >= VIDEO_MIN_FPS
  const faststartOk = isMp4Format && bitrateOk && fpsOk
  pushGate(
    'faststart_moov',
    faststartOk,
    faststartOk
      ? `MP4 container valid (bitrate=${probe.bitrate_bps} bps, fps=${probe.fps}${probe.moov_before_mdat !== null ? `, moov_before_mdat=${probe.moov_before_mdat}` : ''}).`
      : `MP4 faststart/stream check failed (mp4=${isMp4Format}, bitrate=${probe.bitrate_bps}bps>0:${bitrateOk}, fps=${probe.fps}>=${VIDEO_MIN_FPS}:${fpsOk}).`,
  )

  // Gate 6: no_black_frame_collapse
  if (probeError !== null) {
    pushGate('no_black_frame_collapse', false, `Skipped blackdetect after ffprobe failure: ${probeError}`)
  } else {
    try {
      const bdRes = await execFn(ffmpegBin, [
        '-i',
        filePath,
        '-vf',
        'blackdetect=d=1.5:pix_th=0.10',
        '-an',
        '-f',
        'null',
        '-',
      ])
      const parsedSegments = parseBlackDetectOutput(`${bdRes.stderr}\n${bdRes.stdout}`)
      blackSegments.push(...parsedSegments)
      const totalBlackSec = parsedSegments.reduce((acc, s) => acc + s.duration_sec, 0)
      const maxContinuousBlackSec = parsedSegments.reduce(
        (acc, s) => Math.max(acc, s.duration_sec),
        0,
      )
      const blackRatio = probe.duration_sec > 0 ? totalBlackSec / probe.duration_sec : 0
      const blackOk =
        blackRatio <= VIDEO_MAX_BLACK_RATIO &&
        maxContinuousBlackSec < VIDEO_MAX_CONTINUOUS_BLACK_SEC
      pushGate(
        'no_black_frame_collapse',
        blackOk,
        blackOk
          ? `No black-frame collapse detected (segments=${parsedSegments.length}, total=${totalBlackSec.toFixed(2)}s, ratio=${(blackRatio * 100).toFixed(1)}%).`
          : `Black-frame collapse detected: total_black=${totalBlackSec.toFixed(2)}s (${(blackRatio * 100).toFixed(1)}% > 25% limit) or continuous=${maxContinuousBlackSec.toFixed(2)}s (>= 3.0s limit).`,
      )
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      const isMissingBin = /\bENOENT\b|not found/i.test(errMsg)
      pushGate(
        'no_black_frame_collapse',
        false,
        isMissingBin
          ? `FFmpeg binary not found (${ffmpegBin}); install ffmpeg (e.g. \`apt-get install -y ffmpeg\` or \`brew install ffmpeg\`) to run black-frame collapse detection.`
          : `FFmpeg blackdetect execution failed: ${errMsg}`,
      )
    }
  }

  // Gate 6b: no_opening_white_flash (first 3s pure-white / white-flash frame anomaly detection via negate + blackdetect)
  if (probeError !== null) {
    pushGate(
      'no_opening_white_flash',
      false,
      `Skipped opening white-flash check after ffprobe failure: ${probeError}`,
    )
  } else {
    try {
      const wdRes = await execFn(ffmpegBin, [
        '-t',
        String(VIDEO_OPENING_WHITE_WINDOW_SEC),
        '-i',
        filePath,
        '-vf',
        'scale=320:-2,negate,blackdetect=d=0.15:pix_th=0.10',
        '-an',
        '-f',
        'null',
        '-',
      ])
      const parsedWhite = parseBlackDetectOutput(`${wdRes.stderr}\n${wdRes.stdout}`).filter(
        (seg) => seg.start_sec < VIDEO_OPENING_WHITE_WINDOW_SEC,
      )
      openingWhiteSegments.push(...parsedWhite)
      const totalWhiteSec = parsedWhite.reduce((acc, s) => acc + s.duration_sec, 0)
      const maxWhiteSegSec = parsedWhite.reduce((acc, s) => Math.max(acc, s.duration_sec), 0)
      const whiteOk =
        maxWhiteSegSec < VIDEO_MAX_OPENING_WHITE_SEGMENT_SEC &&
        totalWhiteSec < VIDEO_MAX_OPENING_WHITE_TOTAL_SEC
      pushGate(
        'no_opening_white_flash',
        whiteOk,
        whiteOk
          ? `No pure-white/flash-white frames in opening ${VIDEO_OPENING_WHITE_WINDOW_SEC}s (segments=${parsedWhite.length}, total=${totalWhiteSec.toFixed(2)}s).`
          : `Opening ${VIDEO_OPENING_WHITE_WINDOW_SEC}s pure-white/flash-white anomaly detected: segments=${parsedWhite.length}, max_segment=${maxWhiteSegSec.toFixed(2)}s (limit < ${VIDEO_MAX_OPENING_WHITE_SEGMENT_SEC}s), total=${totalWhiteSec.toFixed(2)}s (limit < ${VIDEO_MAX_OPENING_WHITE_TOTAL_SEC}s).`,
      )
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      const isMissingBin = /\bENOENT\b|not found/i.test(errMsg)
      pushGate(
        'no_opening_white_flash',
        false,
        isMissingBin
          ? `FFmpeg binary not found (${ffmpegBin}); install ffmpeg (e.g. \`apt-get install -y ffmpeg\` or \`brew install ffmpeg\`) to run opening 3s white-flash detection.`
          : `FFmpeg opening white-flash detection failed: ${errMsg}`,
        isMissingBin ? 'ffmpeg_unavailable' : undefined,
      )
    }
  }

  // Gate 7: audio_track_check
  if (requireAudio) {
    if (!probe.has_audio) {
      pushGate(
        'audio_track_check',
        false,
        'Missing audio stream while --require-audio is enabled.',
      )
    } else {
      try {
        const volRes = await execFn(ffmpegBin, [
          '-i',
          filePath,
          '-af',
          'volumedetect',
          '-vn',
          '-f',
          'null',
          '-',
        ])
        const meanDb = parseMeanVolumeDb(`${volRes.stderr}\n${volRes.stdout}`)
        probe.audio_mean_volume_db = meanDb
        const audioLoudEnough =
          meanDb !== null && meanDb >= VIDEO_MIN_AUDIO_MEAN_VOLUME_DB
        pushGate(
          'audio_track_check',
          audioLoudEnough,
          audioLoudEnough
            ? `Audio stream verified (mean_volume=${meanDb} dB >= ${VIDEO_MIN_AUDIO_MEAN_VOLUME_DB} dB).`
            : meanDb === null
              ? 'Audio stream present but volumedetect could not measure mean_volume.'
              : `Audio stream is effectively silent (mean_volume=${meanDb} dB < ${VIDEO_MIN_AUDIO_MEAN_VOLUME_DB} dB).`,
        )
      } catch (err) {
        pushGate(
          'audio_track_check',
          false,
          `FFmpeg volumedetect failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  } else if (probe.has_audio) {
    pushGate('audio_track_check', true, 'Audio stream present.')
  } else {
    pushGate(
      'audio_track_check',
      true,
      'silent_visual_only: no audio stream (permitted when --require-audio is not set).',
      'silent_visual_only',
    )
  }

  const failedGates = gates.filter((g) => !g.passed).map((g) => g.id)
  const ok = failedGates.length === 0
  return {
    ok,
    verdict: ok ? 'pass' : 'fail',
    file: filePath,
    aspect,
    probe,
    black_segments: blackSegments,
    opening_white_segments: openingWhiteSegments,
    failed_gates: failedGates,
    gates,
  }
}

export interface ExtractVideoReviewArtifactsOptions {
  filePath: string
  outDir?: string
  durationSec?: number
  fps?: number
  aspect?: VideoAspect
  ffmpegPath?: string
  ffprobePath?: string
  execFn?: VideoExecFn
}

export interface VideoReviewArtifacts {
  out_dir: string
  poster_path: string
  poster_timestamp_sec: number
  poster_bytes: number
  contact_strip_path: string
  contact_strip_layout: '4x1' | '2x2'
  contact_strip_frames: number[]
  contact_strip_bytes: number
}

/**
 * Extract `poster.png` (~25% mark) and a 4-frame opening/timeline `contact-strip.png`
 * via FFmpeg `select`/`tile` for human or spoiler-free cross-model blind visual audit.
 */
export async function extractVideoReviewArtifacts(
  opts: ExtractVideoReviewArtifactsOptions,
): Promise<VideoReviewArtifacts> {
  const filePath = resolve(opts.filePath)
  const outDir = resolve(opts.outDir ?? dirname(filePath))
  mkdirSync(outDir, { recursive: true })

  const execFn = opts.execFn ?? defaultVideoExecFn
  const ffmpegBin = resolveVideoBinaryPath('ffmpeg', opts.ffmpegPath)
  const ffprobeBin = resolveVideoBinaryPath('ffprobe', opts.ffprobePath)

  let durationSec = opts.durationSec ?? 0
  let fps = opts.fps ?? 0
  let aspect: VideoAspect = opts.aspect ?? '9:16'

  if (durationSec <= 0 || fps <= 0) {
    try {
      const pr = await execFn(ffprobeBin, [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        filePath,
      ])
      const data = JSON.parse(pr.stdout) as FfprobeJson
      const vs = (data.streams ?? []).find((s) => s.codec_type === 'video')
      if (durationSec <= 0) {
        const d = Number.parseFloat(data.format?.duration ?? vs?.duration ?? '0')
        if (Number.isFinite(d) && d > 0) durationSec = d
      }
      if (fps <= 0 && vs) {
        fps = parseFfprobeFrameRate(vs.avg_frame_rate) || parseFfprobeFrameRate(vs.r_frame_rate)
      }
      if (!opts.aspect && vs?.width && vs?.height) {
        aspect = vs.width > vs.height ? '16:9' : '9:16'
      }
    } catch {
      // fall through to safe defaults
    }
  }

  if (durationSec <= 0) durationSec = 16
  if (fps <= 0) fps = 24

  const posterTs = Number(
    Math.max(0.2, Math.min(Math.max(0.2, durationSec - 0.25), Math.min(2.0, durationSec * 0.12))).toFixed(2),
  )
  const posterPath = join(outDir, 'poster.png')
  await execFn(ffmpegBin, [
    '-y',
    '-i',
    filePath,
    '-ss',
    String(posterTs),
    '-frames:v',
    '1',
    posterPath,
  ])

  const totalFrames = Math.max(4, Math.floor(durationSec * fps))
  const rawIndices = [0.08, 0.33, 0.62, 0.88].map((ratio) =>
    Math.max(0, Math.min(totalFrames - 1, Math.floor(totalFrames * ratio))),
  )
  // Guarantee 4 strictly increasing frame indices even on very short clips
  const frameIndices: number[] = []
  for (let i = 0; i < rawIndices.length; i += 1) {
    const prev = i > 0 ? frameIndices[i - 1]! : -1
    const next = Math.max(prev + 1, rawIndices[i]!)
    frameIndices.push(Math.min(totalFrames - 1, next))
  }

  const layout: '4x1' | '2x2' = aspect === '16:9' ? '2x2' : '4x1'
  const tileWidth = aspect === '16:9' ? 480 : 360
  const selectExpr = frameIndices.map((idx) => `eq(n,${idx})`).join('+')
  const contactStripPath = join(outDir, 'contact-strip.png')

  await execFn(ffmpegBin, [
    '-y',
    '-i',
    filePath,
    '-vf',
    `select='${selectExpr}',scale=${tileWidth}:-2,tile=${layout}`,
    '-fps_mode',
    'vfr',
    '-frames:v',
    '1',
    contactStripPath,
  ])

  const safeBytes = (p: string): number => {
    try {
      return statSync(p).size
    } catch {
      return 0
    }
  }

  return {
    out_dir: outDir,
    poster_path: posterPath,
    poster_timestamp_sec: posterTs,
    poster_bytes: safeBytes(posterPath),
    contact_strip_path: contactStripPath,
    contact_strip_layout: layout,
    contact_strip_frames: frameIndices,
    contact_strip_bytes: safeBytes(contactStripPath),
  }
}

export interface BlindAuditChecklistItem {
  id: string
  order: number
  title: string
  artifact_hint: string
  prompt: string
  pass_criteria: string
  fail_signals: string[]
}

export interface BlindAuditChecklist {
  schema_version: 'blind-audit-checklist.v1'
  spoiler_free: true
  reviewer_instructions: string
  target: {
    title: string
    aspect: VideoAspect
    live_url?: string
    poster_path?: string
    contact_strip_path?: string
    mp4_path?: string
    boundary_disclaimer?: string
    key_numbers?: string[]
  }
  checks: BlindAuditChecklistItem[]
}

export function buildBlindAuditChecklist(meta: {
  title?: string
  aspect?: VideoAspect
  liveUrl?: string
  posterPath?: string
  contactStripPath?: string
  mp4Path?: string
  boundaryDisclaimer?: string
  keyNumbers?: string[]
}): BlindAuditChecklist {
  const aspect: VideoAspect = meta.aspect ?? '9:16'
  const title = meta.title?.trim() || 'Untitled promo video'

  return {
    schema_version: 'blind-audit-checklist.v1',
    spoiler_free: true,
    reviewer_instructions:
      'Perform a blind review using ONLY the title, poster.png, contact-strip.png, and video playback. Do not assume author intent; fail any item with missing visual evidence or unverified claims.',
    target: {
      title,
      aspect,
      ...(meta.liveUrl ? { live_url: meta.liveUrl } : {}),
      ...(meta.posterPath ? { poster_path: meta.posterPath } : {}),
      ...(meta.contactStripPath ? { contact_strip_path: meta.contactStripPath } : {}),
      ...(meta.mp4Path ? { mp4_path: meta.mp4Path } : {}),
      ...(meta.boundaryDisclaimer ? { boundary_disclaimer: meta.boundaryDisclaimer } : {}),
      ...(meta.keyNumbers && meta.keyNumbers.length > 0 ? { key_numbers: meta.keyNumbers } : {}),
    },
    checks: [
      {
        id: 'title_poster_click_intent',
        order: 1,
        title: 'Title & Poster Click-Intent Check',
        artifact_hint: meta.posterPath ?? 'poster.png',
        prompt:
          'Viewing ONLY the title and poster frame for 2 seconds, what concrete problem or outcome does this video promise, and would the target audience click without extra caption context?',
        pass_criteria:
          'Problem/value proposition is legible on mobile scale, crisp contrast, zero clipped text, and clear single click reason.',
        fail_signals: [
          'Generic abstract graphic or dark blank screen',
          'Illegible tiny text or cropped headline in vertical safe zone',
          'Title promises something disconnected from poster visual',
        ],
      },
      {
        id: 'opening_hook_retention_0_3s',
        order: 2,
        title: '0-3s Opening Hook Retention',
        artifact_hint: `${meta.contactStripPath ?? 'contact-strip.png'} (frame 1) & opening 3s`,
        prompt:
          'Inspect the opening 3 seconds (frame 1 of contact-strip.png). Does the viewer immediately see the pain point or visual contrast rather than a logo fade-in or static loading screen?',
        pass_criteria:
          'First frame delivers an immediate readable hook with non-black visuals and clear visual pacing into the proof scene.',
        fail_signals: [
          'Slow logo intro, blank/black frames, or spinner/loading state',
          'Wall of dense paragraph text unreadable within 3 seconds',
        ],
      },
      {
        id: 'before_after_visual_proof',
        order: 3,
        title: 'Before / After Visual Proof',
        artifact_hint: `${meta.contactStripPath ?? 'contact-strip.png'} (frames 2-3)`,
        prompt:
          'Compare the mid-timeline frames (Before vs After). Is the transformation visually verifiable from concrete UI/data evidence rather than slogan-only slides?',
        pass_criteria:
          'Distinct Before and After states show tangible input-to-output value aligned with the real product workflow.',
        fail_signals: [
          'Before and After frames look visually identical',
          'Only vague buzzwords with no concrete artifact or workflow state',
        ],
      },
      {
        id: 'no_leaked_tokens_or_pii',
        order: 4,
        title: 'No Leaked Tokens, Secrets, PII, or Broken UI',
        artifact_hint: `${meta.contactStripPath ?? 'contact-strip.png'} & full playback`,
        prompt:
          'Scan every frame, URL bar, and overlay for sensitive tokens (#gf_ticket=, Bearer/Authorization, API keys), personal PII, localhost URLs, or broken renders (undefined, NaN, TODO_REPLACE).',
        pass_criteria:
          'Zero credentials, internal paths, personal emails/customer data, or placeholder/broken template strings visible.',
        fail_signals: [
          'Visible #gf_ticket=, sk-*, ghp_*, JWT, or Authorization header',
          'Rendered "undefined", "NaN", "TODO_REPLACE", or localhost/127.0.0.1 URL',
          'Real customer PII or unredacted private credentials',
        ],
      },
      {
        id: 'cta_and_number_parity',
        order: 5,
        title: 'CTA, Key Numbers & Landing Page Parity',
        artifact_hint: `${meta.contactStripPath ?? 'contact-strip.png'} (frame 4) vs ${meta.liveUrl ?? 'landing page'}`,
        prompt:
          'Cross-check every metric/price/percentage, CTA destination, and boundary disclaimer in the video against the live landing page. Are all numbers truthful and consistent with zero exaggerated guarantees?',
        pass_criteria:
          'All numbers, pricing, CTA domain/label, and boundary disclaimer match the live landing page verbatim.',
        fail_signals: [
          'Numeric mismatch between hook/overlay and live landing page',
          'Unverified 100% guarantee claims or missing boundary disclaimer',
          'Broken or mismatched CTA destination URL',
        ],
      },
    ],
  }
}
