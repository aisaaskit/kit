import {
  ProviderError,
  cancelResponseQuietly,
  createTimedAbort,
  readBoundedBytes,
  readJsonWithAbort,
  roundUsd,
  safeEmitEvent,
  safeEmitUsage,
  scrubSecrets,
} from './_internal.js'
import {
  generateOperationId,
  type ExtractorCache,
  type ExtractorTelemetry,
  type FetchLike,
  type NormalizedVideo,
  type ProviderAttempt,
  type TranscriptResult,
  type TranscriptSegment,
} from './types.js'
import { assertSafePublicUrl, decodeHtmlEntities, SsrfBlockedError } from './web.js'

export interface CaptionParseOptions {
  maxSeconds?: number
  maxCues?: number
  maxChars?: number
  onTruncated?: () => void
}

const DEFAULT_CAPTION_MAX_BYTES = 512 * 1024
export const DEFAULT_ASR_MAX_AUDIO_BYTES = 12 * 1024 * 1024
const DEFAULT_MAX_REDIRECTS = 5

// Known Whisper hallucination phrases over silence/music + subtitle credit lines.
const HALLUCINATED_PHRASES = new Set([
  'thank you',
  'thank you very much',
  'thank you for watching',
  'thanks for watching',
  'thank you so much for watching',
  'you',
  'bye',
  'music',
  'musique',
  'música',
  'musica',
  'musik',
  'applause',
  'laughter',
  'silence',
  'ご視聴ありがとうございました',
  'продолжение следует',
])

const SUBTITLE_CREDIT_RE =
  /^(?:sous-titrage|sous-titres|subtitles? by|subtitled by|captions? by|transcribed by|transcription by|translated by|untertitel|untertitelung|altyazı|ondertiteling|ondertitels|sottotitoli|subtítulos|legendas|napisy|субтитры|字幕)(?![\p{L}\p{N}])/iu

function parseTimestampToSeconds(value: string): number | null {
  const cleaned = value.trim().replace(',', '.')
  const m = /^(?:(\d{1,3}):)?(\d{1,4}):(\d{2})(?:\.(\d{1,3}))?$/.exec(cleaned)
  if (!m) return null
  const hasHours = m[1] !== undefined
  const hours = hasHours ? Number(m[1]) : 0
  const minutes = Number(m[2])
  const seconds = Number(m[3])
  const millisRaw = (m[4] ?? '0').padEnd(3, '0')
  const millis = Number(millisRaw)
  if ((hasHours && minutes > 59) || seconds > 59) return null
  const total = hours * 3600 + minutes * 60 + seconds + millis / 1000
  return Math.round(total * 1000) / 1000
}

function cleanCueText(raw: string): string {
  return decodeHtmlEntities(
    raw
      .replace(/<[^>]*>/g, '')
      .replace(/[\u0000-\u001f]/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Parses a WebVTT subtitle string into normalized `TranscriptSegment[]`.
 */
export function parseWebVtt(
  input: string,
  options: CaptionParseOptions = {},
): TranscriptSegment[] {
  const raw = String(input ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  if (!/^WEBVTT(?:\s|$)/i.test(raw)) return []

  const maxSeconds = options.maxSeconds ?? Number.POSITIVE_INFINITY
  const maxCues = options.maxCues ?? 5000
  const maxChars = options.maxChars ?? 200_000

  const blocks = raw.split(/\n\s*\n/)
  const timingRe = /^(\S+)[ \t]+-->[ \t]+(\S+)/
  const segments: TranscriptSegment[] = []
  let totalChars = 0

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd())
    const first = (lines[0] ?? '').trim()
    if (!first || /^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/i.test(first)) continue

    const timingIdx = lines.findIndex((l) => timingRe.test(l.trim()))
    if (timingIdx < 0) continue

    const timingMatch = timingRe.exec(lines[timingIdx]!.trim())
    if (!timingMatch) continue

    const startSeconds = parseTimestampToSeconds(timingMatch[1]!)
    const endSeconds = parseTimestampToSeconds(timingMatch[2]!)
    if (startSeconds === null || endSeconds === null || startSeconds < 0 || endSeconds <= startSeconds) {
      continue
    }
    if (endSeconds > maxSeconds) {
      options.onTruncated?.()
      continue
    }

    const fullText = cleanCueText(lines.slice(timingIdx + 1).join(' '))
    if (!fullText) continue
    const text = fullText.slice(0, 1000)

    if (segments.length >= maxCues || totalChars + text.length > maxChars) {
      options.onTruncated?.()
      break
    }

    totalChars += text.length
    segments.push({ startSeconds, endSeconds, text })
    if (fullText.length > text.length) {
      options.onTruncated?.()
      continue
    }
  }

  return segments
}

/**
 * Parses an SRT subtitle string into normalized `TranscriptSegment[]`.
 */
export function parseSrt(input: string, options: CaptionParseOptions = {}): TranscriptSegment[] {
  const raw = String(input ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  if (!raw) return []

  const maxSeconds = options.maxSeconds ?? Number.POSITIVE_INFINITY
  const maxCues = options.maxCues ?? 5000
  const maxChars = options.maxChars ?? 200_000

  const blocks = raw.split(/\n\s*\n/)
  const timingRe = /^(\S+)[ \t]+-->[ \t]+(\S+)/
  const segments: TranscriptSegment[] = []
  let totalChars = 0

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    if (lines.length < 2) continue

    const timingIdx = lines.findIndex((l) => timingRe.test(l))
    if (timingIdx < 0) continue

    const timingMatch = timingRe.exec(lines[timingIdx]!)
    if (!timingMatch) continue

    const startSeconds = parseTimestampToSeconds(timingMatch[1]!)
    const endSeconds = parseTimestampToSeconds(timingMatch[2]!)
    if (startSeconds === null || endSeconds === null || startSeconds < 0 || endSeconds <= startSeconds) {
      continue
    }
    if (endSeconds > maxSeconds) {
      options.onTruncated?.()
      continue
    }

    const fullText = cleanCueText(lines.slice(timingIdx + 1).join(' '))
    if (!fullText) continue
    const text = fullText.slice(0, 1000)

    if (segments.length >= maxCues || totalChars + text.length > maxChars) {
      options.onTruncated?.()
      break
    }

    totalChars += text.length
    segments.push({ startSeconds, endSeconds, text })
    if (fullText.length > text.length) {
      options.onTruncated?.()
      continue
    }
  }

  return segments
}

/**
 * Removes empty segments, collapses consecutive identical cues, and trims rolling-caption overlaps.
 */
export function dedupeTranscriptSegments(segments: ReadonlyArray<TranscriptSegment>): TranscriptSegment[] {
  const out: TranscriptSegment[] = []
  for (const seg of segments) {
    const text = seg.text.replace(/\s+/g, ' ').trim()
    if (!text) continue
    if (!Number.isFinite(seg.startSeconds) || !Number.isFinite(seg.endSeconds)) continue
    if (seg.startSeconds < 0 || seg.endSeconds < seg.startSeconds) continue

    const prev = out[out.length - 1]
    if (prev) {
      const prevNorm = normalizeForComparison(prev.text)
      const currNorm = normalizeForComparison(text)
      if (prevNorm && currNorm === prevNorm) {
        prev.endSeconds = Math.max(prev.endSeconds, seg.endSeconds)
        continue
      }
      // Rolling captions where current cue starts with exact previous cue text
      if (prevNorm && currNorm.startsWith(`${prevNorm} `) && text.toLowerCase().startsWith(prev.text.toLowerCase())) {
        const delta = text.slice(prev.text.length).trim()
        if (delta) {
          out.push({
            ...seg,
            text: delta,
          })
          continue
        }
      }
    }

    out.push({ ...seg, text })
  }
  return out
}

/**
 * Cleans raw Whisper/ASR verbose_json segments by dropping music symbols,
 * subtitle credits, low-confidence non-speech segments, and known hallucinations.
 */
export function cleanAsrSegments(
  segments: ReadonlyArray<{
    start?: unknown
    end?: unknown
    text?: unknown
    no_speech_prob?: unknown
    avg_logprob?: unknown
  }>,
): TranscriptSegment[] {
  if (!Array.isArray(segments)) return []
  const cleaned: TranscriptSegment[] = []
  for (const seg of segments) {
    const start = Number(seg?.start)
    const end = Number(seg?.end)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      continue
    }
    const text = String(seg?.text ?? '')
      .replace(/[♪♫♬]/g, ' ')
      .replace(/[\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1000)
    const norm = normalizeForComparison(text)
    if (!norm || HALLUCINATED_PHRASES.has(norm) || SUBTITLE_CREDIT_RE.test(text)) {
      continue
    }
    if (Number(seg?.no_speech_prob) > 0.6 && Number(seg?.avg_logprob) < -0.8) {
      continue
    }
    cleaned.push({
      startSeconds: Math.round(start * 1000) / 1000,
      endSeconds: Math.round(end * 1000) / 1000,
      text,
    })
  }
  return cleaned
}

function formatSrtTimestamp(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0)
  const totalMs = Math.round(safe * 1000)
  const hrs = Math.floor(totalMs / 3_600_000)
  const mins = Math.floor((totalMs % 3_600_000) / 60_000)
  const secs = Math.floor((totalMs % 60_000) / 1000)
  const ms = totalMs % 1000
  return (
    `${String(hrs).padStart(2, '0')}:` +
    `${String(mins).padStart(2, '0')}:` +
    `${String(secs).padStart(2, '0')},` +
    `${String(ms).padStart(3, '0')}`
  )
}

function formatClockTimestamp(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
  const hrs = Math.floor(safe / 3600)
  const mins = Math.floor((safe % 3600) / 60)
  const secs = safe % 60
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

/**
 * Formats transcript segments as clean plain text.
 */
export function formatTranscriptPlain(
  segments: ReadonlyArray<TranscriptSegment>,
  separator = ' ',
): string {
  return segments
    .map((s) => s.text.trim())
    .filter(Boolean)
    .join(separator)
}

/**
 * Formats transcript segments as a valid SubRip (`.srt`) string.
 */
export function formatTranscriptSrt(segments: ReadonlyArray<TranscriptSegment>): string {
  return segments
    .filter((s) => s.text.trim().length > 0)
    .map(
      (seg, idx) =>
        `${idx + 1}\n${formatSrtTimestamp(seg.startSeconds)} --> ${formatSrtTimestamp(seg.endSeconds)}\n${seg.text.trim()}`,
    )
    .join('\n\n')
}

/**
 * Formats transcript segments as Markdown with optional metadata header & timestamps.
 */
export function formatTranscriptMarkdown(
  segments: ReadonlyArray<TranscriptSegment>,
  options: {
    title?: string
    source?: string
    language?: string
    includeTimestamps?: boolean
  } = {},
): string {
  const includeTimestamps = options.includeTimestamps ?? true
  const lines: string[] = []
  if (options.title) {
    lines.push(`# ${options.title}`, '')
  }
  const metaParts: string[] = []
  if (options.source) metaParts.push(`Source: ${options.source}`)
  if (options.language) metaParts.push(`Language: ${options.language}`)
  if (metaParts.length > 0) {
    lines.push(`> ${metaParts.join(' | ')}`, '')
  }

  for (const seg of segments) {
    const text = seg.text.trim()
    if (!text) continue
    const speakerPrefix = seg.speaker ? `**${seg.speaker}**: ` : ''
    if (includeTimestamps) {
      lines.push(`- \`[${formatClockTimestamp(seg.startSeconds)}]\` ${speakerPrefix}${text}`)
    } else {
      lines.push(`${speakerPrefix}${text}`)
    }
  }
  return lines.join('\n')
}

export interface TranscriptExtractInput {
  url?: string
  video?: NormalizedVideo
  captionUrl?: string
  inlineVtt?: string
  inlineSrt?: string
  audioUrl?: string
  audioBytes?: ArrayBuffer | Uint8Array | Blob
  audioFilename?: string
  audioContentType?: string
  language?: string
  durationSeconds?: number
  cacheKey?: string
  bypassCache?: boolean
  signal?: AbortSignal
  operationId?: string
}

export interface CaptionProviderResult {
  segments: TranscriptSegment[]
  language?: string
  isAutoGenerated?: boolean
  truncated?: boolean
  source?: 'captions' | 'inline'
  httpStatus?: number
  costUsd?: number
}

export interface CaptionProvider {
  name: string
  extract: (ctx: {
    input: TranscriptExtractInput
    fetchImpl: FetchLike
    signal?: AbortSignal
    timeoutMs: number
  }) => Promise<CaptionProviderResult | null>
}

export interface AsrProviderResult {
  segments: TranscriptSegment[]
  text?: string
  language?: string
  durationSeconds?: number
  model?: string
  httpStatus?: number
  costUsd?: number
}

export interface AsrProvider {
  name: string
  transcribe: (ctx: {
    input: TranscriptExtractInput
    fetchImpl: FetchLike
    signal?: AbortSignal
    timeoutMs: number
  }) => Promise<AsrProviderResult | null>
}

export interface DirectCaptionProviderOptions {
  name?: string
  maxBytes?: number
  timeoutMs?: number
  allowedHosts?: string[]
  parseOptions?: CaptionParseOptions
}

function hostMatchesAllowlist(hostname: string, allowlist: string[]): boolean {
  const lower = hostname.toLowerCase()
  return allowlist.some((allowed) => {
    const clean = allowed.toLowerCase().replace(/^\.+/, '')
    return lower === clean || lower.endsWith(`.${clean}`)
  })
}

async function fetchBytesWithSafeRedirects(params: {
  initialUrl: string
  fetchImpl: FetchLike
  timeoutMs: number
  maxBytes: number
  maxRedirects?: number
  allowedHosts?: string[]
  headers?: Record<string, string>
  signal?: AbortSignal
  timeoutCode: string
  networkCode: string
  httpCodePrefix: string
  httpLabel: string
  hostNotAllowedCode?: string
  secrets?: ReadonlyArray<string | undefined>
}): Promise<{ bytes: Uint8Array<ArrayBuffer>; response: Response; finalUrl: string }> {
  const maxRedirects = params.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const deadlineMs = Date.now() + params.timeoutMs
  const initialParsed = assertSafePublicUrl(params.initialUrl)
  if (
    params.allowedHosts &&
    params.allowedHosts.length > 0 &&
    !hostMatchesAllowlist(initialParsed.hostname, params.allowedHosts)
  ) {
    throw new ProviderError(
      params.hostNotAllowedCode ?? 'host_not_allowed',
      `Disallowed ${params.httpLabel.toLowerCase()} host: ${initialParsed.hostname}`,
    )
  }

  let currentUrl = initialParsed.toString()

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const remaining = deadlineMs - Date.now()
    if (remaining <= 0) {
      throw new ProviderError(
        params.timeoutCode,
        `${params.httpLabel} timed out after ${params.timeoutMs}ms`,
      )
    }

    const timed = createTimedAbort(remaining, params.signal)
    try {
      const response = await params.fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: timed.signal,
        ...(params.headers ? { headers: params.headers } : {}),
      })

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        await cancelResponseQuietly(response)
        if (!location) {
          throw new ProviderError(
            `${params.httpCodePrefix}${response.status}`,
            `${params.httpLabel} redirect (${response.status}) missing Location header`,
            { httpStatus: response.status },
          )
        }
        if (hop >= maxRedirects) {
          throw new ProviderError(
            'too_many_redirects',
            `${params.httpLabel} exceeded max redirects (${maxRedirects})`,
          )
        }
        const nextUrl = new URL(location, currentUrl)
        assertSafePublicUrl(nextUrl)
        if (
          params.allowedHosts &&
          params.allowedHosts.length > 0 &&
          !hostMatchesAllowlist(nextUrl.hostname, params.allowedHosts)
        ) {
          throw new ProviderError(
            params.hostNotAllowedCode ?? 'host_not_allowed',
            `Disallowed redirect host: ${nextUrl.hostname}`,
          )
        }
        currentUrl = nextUrl.toString()
        continue
      }

      if (!response.ok) {
        await cancelResponseQuietly(response)
        throw new ProviderError(
          `${params.httpCodePrefix}${response.status}`,
          `${params.httpLabel} HTTP ${response.status}`,
          { httpStatus: response.status },
        )
      }

      const { bytes } = await readBoundedBytes(response, params.maxBytes, timed.signal)
      return { bytes, response, finalUrl: response.url || currentUrl }
    } catch (err) {
      if (err instanceof ProviderError || err instanceof SsrfBlockedError) {
        throw err
      }
      if (timed.isTimedOut()) {
        throw new ProviderError(
          params.timeoutCode,
          scrubSecrets(err instanceof Error ? err.message : String(err), params.secrets ?? []),
        )
      }
      if (err instanceof Error && /maxBytes/i.test(err.message)) {
        throw err
      }
      throw new ProviderError(
        params.networkCode,
        scrubSecrets(err instanceof Error ? err.message : String(err), params.secrets ?? []),
      )
    } finally {
      timed.cleanup()
    }
  }

  throw new ProviderError(
    'too_many_redirects',
    `${params.httpLabel} exceeded max redirects (${maxRedirects})`,
  )
}

function parseAutoSubtitle(raw: string, parseOptions?: CaptionParseOptions): TranscriptSegment[] {
  const trimmed = raw.replace(/^\uFEFF/, '').trimStart()
  if (/^WEBVTT(?:\s|$)/i.test(trimmed)) {
    return parseWebVtt(trimmed, parseOptions)
  }
  return parseSrt(trimmed, parseOptions)
}

/**
 * Direct subtitle/caption provider: inspects inline WebVTT/SRT first (0 network calls),
 * then downloads caption tracks or explicit `captionUrl` with SSRF & byte-size guards.
 */
export function createDirectCaptionProvider(
  options: DirectCaptionProviderOptions = {},
): CaptionProvider {
  const name = options.name ?? 'direct_captions'
  const maxBytes = options.maxBytes ?? DEFAULT_CAPTION_MAX_BYTES

  return {
    name,
    async extract(ctx): Promise<CaptionProviderResult | null> {
      let truncated = false
      const parseOpts: CaptionParseOptions = {
        ...options.parseOptions,
        onTruncated: () => {
          truncated = true
          options.parseOptions?.onTruncated?.()
        },
      }

      // 1. Inline WebVTT / SRT (zero network calls)
      const inlineVtt = ctx.input.inlineVtt ?? ctx.input.video?.inlineTranscript
      if (inlineVtt && inlineVtt.trim()) {
        const segments = parseAutoSubtitle(inlineVtt, parseOpts)
        if (segments.length > 0) {
          const track0 = ctx.input.video?.captionTracks?.[0]
          return {
            segments,
            language: ctx.input.language ?? track0?.language,
            isAutoGenerated: track0?.isAutoGenerated,
            truncated,
            source: 'inline',
            costUsd: 0,
          }
        }
      }

      if (ctx.input.inlineSrt && ctx.input.inlineSrt.trim()) {
        const segments = parseSrt(ctx.input.inlineSrt, parseOpts)
        if (segments.length > 0) {
          return {
            segments,
            language: ctx.input.language,
            truncated,
            source: 'inline',
            costUsd: 0,
          }
        }
      }

      // 2. Remote caption URLs
      const candidates: Array<{ url: string; language?: string; isAutoGenerated?: boolean }> = []
      if (ctx.input.captionUrl) {
        candidates.push({ url: ctx.input.captionUrl, language: ctx.input.language })
      }
      for (const track of ctx.input.video?.captionTracks ?? []) {
        if (track.url) {
          candidates.push({
            url: track.url,
            language: track.language,
            isAutoGenerated: track.isAutoGenerated,
          })
        }
      }
      if (candidates.length === 0) return null

      let lastErr: Error | null = null
      for (const candidate of candidates) {
        let fetched: { bytes: Uint8Array<ArrayBuffer>; response: Response; finalUrl: string }
        try {
          fetched = await fetchBytesWithSafeRedirects({
            initialUrl: candidate.url,
            fetchImpl: ctx.fetchImpl,
            timeoutMs: options.timeoutMs ?? ctx.timeoutMs,
            maxBytes,
            allowedHosts: options.allowedHosts,
            headers: { accept: 'text/vtt,text/plain;q=0.9,application/x-subrip;q=0.8' },
            signal: ctx.signal,
            timeoutCode: 'caption_timeout',
            networkCode: 'caption_network_error',
            httpCodePrefix: 'http_',
            httpLabel: 'Caption',
            hostNotAllowedCode: 'caption_host_not_allowed',
          })
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error(String(err))
          continue
        }

        const text = new TextDecoder('utf-8', { fatal: false }).decode(fetched.bytes)
        truncated = false
        const segments = parseAutoSubtitle(text, parseOpts)
        if (segments.length > 0) {
          return {
            segments,
            language: candidate.language ?? ctx.input.language,
            isAutoGenerated: candidate.isAutoGenerated,
            truncated,
            source: 'captions',
            httpStatus: fetched.response.status,
            costUsd: 0,
          }
        }
      }

      if (lastErr) throw lastErr
      return null
    },
  }
}

export interface OpenAICompatibleAsrProviderOptions {
  name?: string
  apiKey: string
  endpoint?: string
  model?: string
  providerRouting?: Record<string, unknown>
  headers?: Record<string, string>
  maxAudioBytes?: number
  costPerMinuteUsd?: number
  timeoutMs?: number
  cleanHallucinations?: boolean
}

/**
 * OpenAI-compatible multipart `/audio/transcriptions` ASR provider.
 * Works with Groq, OpenAI, OpenRouter (including `providerRouting`), and Workers AI gateways.
 */
export function createOpenAICompatibleAsrProvider(
  options: OpenAICompatibleAsrProviderOptions,
): AsrProvider {
  const name = options.name ?? 'openai_compatible_asr'
  const endpoint = options.endpoint ?? 'https://api.openai.com/v1/audio/transcriptions'
  const model = options.model ?? 'whisper-1'
  const maxAudioBytes = options.maxAudioBytes ?? DEFAULT_ASR_MAX_AUDIO_BYTES
  const costPerMinuteUsd = options.costPerMinuteUsd ?? 0.006
  const cleanHallucinations = options.cleanHallucinations ?? true

  return {
    name,
    async transcribe(ctx): Promise<AsrProviderResult | null> {
      const apiKey = options.apiKey.trim()
      if (!apiKey) {
        throw new ProviderError('asr_not_configured', `${name} apiKey is required`)
      }

      let audioBlob: Blob
      let filename = ctx.input.audioFilename ?? 'audio.mp4'

      if (ctx.input.audioBytes) {
        const inputBytes = ctx.input.audioBytes
        const byteLength = inputBytes instanceof Blob ? inputBytes.size : inputBytes.byteLength
        if (byteLength === 0) {
          throw new ProviderError('empty_audio', 'Provided audio buffer is empty')
        }
        if (byteLength > maxAudioBytes) {
          throw new ProviderError(
            'audio_too_large',
            `Audio size (${byteLength}) exceeds maxAudioBytes (${maxAudioBytes})`,
          )
        }
        const contentType = ctx.input.audioContentType ?? 'audio/mpeg'
        if (inputBytes instanceof Blob) {
          audioBlob = inputBytes
        } else if (inputBytes instanceof ArrayBuffer) {
          audioBlob = new Blob([inputBytes], { type: contentType })
        } else {
          const part: BlobPart =
            inputBytes.buffer instanceof ArrayBuffer
              ? new Uint8Array(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength)
              : new Uint8Array(inputBytes)
          audioBlob = new Blob([part], { type: contentType })
        }
      } else {
        const mediaUrl = ctx.input.audioUrl ?? ctx.input.video?.audioUrl ?? ctx.input.video?.mediaUrl
        if (!mediaUrl) return null

        const { bytes, response: mediaResp } = await fetchBytesWithSafeRedirects({
          initialUrl: mediaUrl,
          fetchImpl: ctx.fetchImpl,
          timeoutMs: Math.min(15_000, options.timeoutMs ?? ctx.timeoutMs),
          maxBytes: maxAudioBytes,
          signal: ctx.signal,
          timeoutCode: 'media_timeout',
          networkCode: 'media_network_error',
          httpCodePrefix: 'media_http_',
          httpLabel: 'Media download',
          secrets: [apiKey],
        })
        if (bytes.byteLength === 0) {
          throw new ProviderError('empty_audio', 'Downloaded audio file is empty')
        }
        const ct = mediaResp.headers.get('content-type') ?? ctx.input.audioContentType ?? 'video/mp4'
        audioBlob = new Blob([bytes], { type: ct })
        if (!ctx.input.audioFilename) {
          filename = ct.includes('mpeg') ? 'audio.mp3' : ct.includes('wav') ? 'audio.wav' : 'audio.mp4'
        }
      }

      const form = new FormData()
      form.set('model', model)
      form.set('response_format', 'verbose_json')
      if (ctx.input.language) {
        form.set('language', ctx.input.language)
      }
      if (options.providerRouting) {
        form.set('provider', JSON.stringify(options.providerRouting))
      }
      form.set('file', audioBlob, filename)

      const timed = createTimedAbort(options.timeoutMs ?? ctx.timeoutMs, ctx.signal)
      let response: Response
      let data: {
        text?: unknown
        language?: unknown
        duration?: unknown
        usage?: { seconds?: unknown; cost?: unknown }
        segments?: Array<{
          start?: unknown
          end?: unknown
          text?: unknown
          no_speech_prob?: unknown
          avg_logprob?: unknown
        }>
      } | null
      try {
        response = await ctx.fetchImpl(endpoint, {
          method: 'POST',
          signal: timed.signal,
          headers: {
            authorization: `Bearer ${apiKey}`,
            ...(options.headers ?? {}),
          },
          body: form,
        })

        if (!response.ok) {
          await cancelResponseQuietly(response)
          throw new ProviderError(`http_${response.status}`, `${name} returned HTTP ${response.status}`, {
            httpStatus: response.status,
            retryable: response.status === 429 || response.status >= 500,
          })
        }

        data = await readJsonWithAbort<NonNullable<typeof data>>(response, timed.signal)
      } catch (err) {
        if (err instanceof ProviderError) throw err
        throw new ProviderError(
          timed.isTimedOut() ? 'asr_timeout' : 'asr_network_error',
          scrubSecrets(err instanceof Error ? err.message : String(err), [apiKey]),
          { retryable: true },
        )
      } finally {
        timed.cleanup()
      }

      if (!data || typeof data !== 'object') {
        throw new ProviderError('asr_invalid_response', `${name} returned invalid JSON`, {
          httpStatus: response.status,
        })
      }

      let segments: TranscriptSegment[] = []
      if (Array.isArray(data.segments) && data.segments.length > 0) {
        segments = cleanHallucinations
          ? cleanAsrSegments(data.segments)
          : data.segments
              .map((s) => ({
                startSeconds: Math.max(0, Number(s.start) || 0),
                endSeconds: Math.max(0, Number(s.end) || 0),
                text: String(s.text ?? '').trim(),
              }))
              .filter((s) => s.text.length > 0 && s.endSeconds > s.startSeconds)
      } else if (typeof data.text === 'string' && data.text.trim()) {
        const dur =
          Number(data.duration) > 0
            ? Number(data.duration)
            : Number(ctx.input.durationSeconds ?? ctx.input.video?.durationSeconds ?? 1)
        const safeDur = Number.isFinite(dur) && dur > 0 ? dur : 1
        segments = cleanHallucinations
          ? cleanAsrSegments([{ start: 0, end: safeDur, text: data.text }])
          : [{ startSeconds: 0, endSeconds: safeDur, text: data.text.trim() }]
      }

      if (segments.length === 0) {
        throw new ProviderError('no_speech', `${name} detected no spoken segments`, {
          httpStatus: response.status,
        })
      }

      const durationSeconds =
        Number(data.duration) > 0
          ? Number(data.duration)
          : Number(data.usage?.seconds) > 0
            ? Number(data.usage?.seconds)
            : ctx.input.durationSeconds ??
              ctx.input.video?.durationSeconds ??
              segments[segments.length - 1]?.endSeconds

      const providerCost = Number(data.usage?.cost)
      const costUsd =
        Number.isFinite(providerCost) && providerCost >= 0
          ? roundUsd(providerCost)
          : roundUsd(((durationSeconds ?? 0) / 60) * costPerMinuteUsd)

      return {
        segments,
        text: formatTranscriptPlain(segments),
        language: typeof data.language === 'string' && data.language.trim() ? data.language.trim() : ctx.input.language,
        durationSeconds,
        model,
        httpStatus: response.status,
        costUsd,
      }
    },
  }
}

export interface TranscriptExtractorOptions extends ExtractorTelemetry {
  captionProviders?: CaptionProvider[]
  asrProviders?: AsrProvider[]
  cache?: ExtractorCache<TranscriptResult>
  cacheTtlSeconds?: number
  dedupe?: boolean
  timeoutMs?: number
  fetchImpl?: FetchLike
}

export interface TranscriptExtractor {
  extract(input: TranscriptExtractInput): Promise<TranscriptResult>
}

function buildTranscriptCacheKey(input: TranscriptExtractInput): string | null {
  if (input.cacheKey) return input.cacheKey
  if (input.video?.id) return `transcript:${input.video.platform}:${input.video.id}`
  if (input.url) return `transcript:url:${input.url}`
  if (input.captionUrl) return `transcript:caption:${input.captionUrl}`
  if (input.audioUrl) return `transcript:audio:${input.audioUrl}`
  return null
}

/**
 * Creates a two-stage transcript extractor: tries direct subtitle/caption providers first,
 * then falls back to ASR providers, with optional caching, deduplication, and usage telemetry.
 */
export function createTranscriptExtractor(
  options: TranscriptExtractorOptions = {},
): TranscriptExtractor {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const defaultTimeoutMs = options.timeoutMs ?? 30_000
  const shouldDedupe = options.dedupe ?? true
  const captionProviders =
    options.captionProviders ?? [createDirectCaptionProvider()]
  const asrProviders = options.asrProviders ?? []

  return {
    async extract(input: TranscriptExtractInput): Promise<TranscriptResult> {
      const startedAt = Date.now()
      const operationId = input.operationId ?? generateOperationId('tr')
      const cacheKey = buildTranscriptCacheKey(input)

      if (options.cache && cacheKey && !input.bypassCache) {
        try {
          const cached = await options.cache.get(cacheKey)
          if (cached && cached.status === 'available') {
            const latencyMs = Math.max(0, Date.now() - startedAt)
            safeEmitEvent(options.onEvent, {
              type: 'transcript.cache_hit',
              module: 'transcript',
              operation_id: operationId,
              provider: cached.provider,
              latency_ms: latencyMs,
              ok: true,
              cached: true,
              occurred_at: new Date().toISOString(),
            })
            return {
              ...cached,
              cached: true,
              operationId,
              attempts: [],
              latencyMs,
            }
          }
        } catch {
          // Ignore cache read failures.
        }
      }

      const attempts: ProviderAttempt[] = []
      let attemptSeq = 0
      let lastReason = 'no_captions_or_asr'

      // Stage 1: Caption / subtitle providers
      for (const provider of captionProviders) {
        attemptSeq += 1
        const attemptId = `${operationId}:att-${attemptSeq}`
        const t0 = Date.now()
        try {
          const res = await provider.extract({
            input,
            fetchImpl,
            signal: input.signal,
            timeoutMs: defaultTimeoutMs,
          })
          const attemptLatency = Math.max(0, Date.now() - t0)
          if (!res || res.segments.length === 0) {
            attempts.push({
              provider: provider.name,
              ok: false,
              latencyMs: attemptLatency,
              errorCode: 'no_captions',
            })
            lastReason = 'no_captions'
            continue
          }

          const segments = shouldDedupe ? dedupeTranscriptSegments(res.segments) : res.segments
          if (segments.length === 0) {
            attempts.push({
              provider: provider.name,
              ok: false,
              latencyMs: attemptLatency,
              errorCode: 'empty_captions',
            })
            lastReason = 'empty_captions'
            continue
          }

          attempts.push({
            provider: provider.name,
            ok: true,
            latencyMs: attemptLatency,
            ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
          })

          const result: TranscriptResult = {
            status: 'available',
            source: res.source ?? 'captions',
            provider: provider.name,
            ...(res.language ? { language: res.language } : {}),
            ...(res.isAutoGenerated !== undefined ? { isAutoGenerated: res.isAutoGenerated } : {}),
            text: formatTranscriptPlain(segments),
            segments,
            durationSeconds:
              input.durationSeconds ??
              input.video?.durationSeconds ??
              segments[segments.length - 1]?.endSeconds,
            ...(res.truncated ? { truncated: true } : {}),
            cached: false,
            operationId,
            attempts,
            latencyMs: Math.max(0, Date.now() - startedAt),
          }

          safeEmitUsage(options.onUsage, {
            operation_id: operationId,
            attempt_id: attemptId,
            module: 'transcript',
            provider: provider.name,
            unit_type: 'request',
            units: 1,
            cost_usd: roundUsd(res.costUsd ?? 0),
            latency_ms: attemptLatency,
            ok: true,
            http_status: res.httpStatus ?? 200,
            error_code: null,
            occurred_at: new Date().toISOString(),
            meta: { source: result.source, segments: segments.length },
          })

          if (options.cache && cacheKey) {
            try {
              await options.cache.set(cacheKey, result, options.cacheTtlSeconds)
            } catch {
              // Ignore cache write failures.
            }
          }

          safeEmitEvent(options.onEvent, {
            type: 'transcript.extracted',
            module: 'transcript',
            operation_id: operationId,
            provider: provider.name,
            latency_ms: result.latencyMs,
            ok: true,
            cached: false,
            occurred_at: new Date().toISOString(),
            data: { source: result.source, segments: segments.length },
          })

          return result
        } catch (err) {
          const attemptLatency = Math.max(0, Date.now() - t0)
          const errorCode = err instanceof ProviderError ? err.code : 'caption_error'
          const httpStatus = err instanceof ProviderError ? err.httpStatus : undefined
          const errorMessage = err instanceof Error ? err.message : String(err)
          lastReason = errorCode

          attempts.push({
            provider: provider.name,
            ok: false,
            latencyMs: attemptLatency,
            ...(httpStatus !== undefined ? { httpStatus } : {}),
            errorCode,
            errorMessage,
          })

          safeEmitUsage(options.onUsage, {
            operation_id: operationId,
            attempt_id: attemptId,
            module: 'transcript',
            provider: provider.name,
            unit_type: 'request',
            units: 1,
            cost_usd: 0,
            latency_ms: attemptLatency,
            ok: false,
            http_status: httpStatus ?? null,
            error_code: errorCode,
            occurred_at: new Date().toISOString(),
          })
        }
      }

      // Stage 2: ASR fallback providers
      for (const provider of asrProviders) {
        attemptSeq += 1
        const attemptId = `${operationId}:att-${attemptSeq}`
        const t0 = Date.now()
        try {
          const res = await provider.transcribe({
            input,
            fetchImpl,
            signal: input.signal,
            timeoutMs: defaultTimeoutMs,
          })
          const attemptLatency = Math.max(0, Date.now() - t0)
          if (!res || res.segments.length === 0) {
            attempts.push({
              provider: provider.name,
              ok: false,
              latencyMs: attemptLatency,
              errorCode: 'no_audio_or_speech',
            })
            lastReason = 'no_audio_or_speech'
            continue
          }

          const segments = shouldDedupe ? dedupeTranscriptSegments(res.segments) : res.segments
          if (segments.length === 0) {
            attempts.push({
              provider: provider.name,
              ok: false,
              latencyMs: attemptLatency,
              errorCode: 'no_speech',
            })
            lastReason = 'no_speech'
            continue
          }

          attempts.push({
            provider: provider.name,
            ok: true,
            latencyMs: attemptLatency,
            ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
          })

          const durationSeconds =
            res.durationSeconds ??
            input.durationSeconds ??
            input.video?.durationSeconds ??
            segments[segments.length - 1]?.endSeconds

          const result: TranscriptResult = {
            status: 'available',
            source: 'asr',
            provider: provider.name,
            ...(res.language ? { language: res.language } : {}),
            isAutoGenerated: true,
            text: formatTranscriptPlain(segments),
            segments,
            durationSeconds,
            cached: false,
            operationId,
            attempts,
            latencyMs: Math.max(0, Date.now() - startedAt),
          }

          safeEmitUsage(options.onUsage, {
            operation_id: operationId,
            attempt_id: attemptId,
            module: 'transcript',
            provider: provider.name,
            ...(res.model ? { model: res.model } : {}),
            unit_type: 'audio_seconds',
            units: Math.ceil(durationSeconds ?? 0),
            cost_usd: roundUsd(res.costUsd ?? 0),
            latency_ms: attemptLatency,
            ok: true,
            http_status: res.httpStatus ?? 200,
            error_code: null,
            occurred_at: new Date().toISOString(),
            meta: { source: 'asr', segments: segments.length },
          })

          if (options.cache && cacheKey) {
            try {
              await options.cache.set(cacheKey, result, options.cacheTtlSeconds)
            } catch {
              // Ignore cache write failures.
            }
          }

          safeEmitEvent(options.onEvent, {
            type: 'transcript.extracted',
            module: 'transcript',
            operation_id: operationId,
            provider: provider.name,
            latency_ms: result.latencyMs,
            ok: true,
            cached: false,
            occurred_at: new Date().toISOString(),
            data: { source: 'asr', segments: segments.length, durationSeconds },
          })

          return result
        } catch (err) {
          const attemptLatency = Math.max(0, Date.now() - t0)
          const errorCode = err instanceof ProviderError ? err.code : 'asr_error'
          const httpStatus = err instanceof ProviderError ? err.httpStatus : undefined
          const errorMessage = err instanceof Error ? err.message : String(err)
          lastReason = errorCode

          attempts.push({
            provider: provider.name,
            ok: false,
            latencyMs: attemptLatency,
            ...(httpStatus !== undefined ? { httpStatus } : {}),
            errorCode,
            errorMessage,
          })

          safeEmitUsage(options.onUsage, {
            operation_id: operationId,
            attempt_id: attemptId,
            module: 'transcript',
            provider: provider.name,
            unit_type: 'audio_seconds',
            units: 0,
            cost_usd: 0,
            latency_ms: attemptLatency,
            ok: false,
            http_status: httpStatus ?? null,
            error_code: errorCode,
            occurred_at: new Date().toISOString(),
          })
        }
      }

      const latencyMs = Math.max(0, Date.now() - startedAt)
      safeEmitEvent(options.onEvent, {
        type: 'transcript.unavailable',
        module: 'transcript',
        operation_id: operationId,
        latency_ms: latencyMs,
        ok: false,
        error: lastReason,
        occurred_at: new Date().toISOString(),
      })

      return {
        status: 'unavailable',
        source: 'none',
        provider: 'none',
        text: '',
        segments: [],
        cached: false,
        operationId,
        attempts,
        latencyMs,
        reason: lastReason,
      }
    },
  }
}
