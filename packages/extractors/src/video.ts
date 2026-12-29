import {
  ProviderError,
  cancelResponseQuietly,
  createTimedAbort,
  extractHashtags,
  readJsonWithAbort,
  roundUsd,
  safeEmitEvent,
  safeEmitUsage,
  scrubSecrets,
  toNonNegativeInt,
} from './_internal.js'
import {
  generateOperationId,
  type CaptionTrackRef,
  type ExtractorCache,
  type ExtractorTelemetry,
  type FetchLike,
  type NormalizedVideo,
  type ProviderAttempt,
  type VideoPlatform,
} from './types.js'

export interface ParsedVideoUrl {
  platform: VideoPlatform
  videoId: string | null
  canonicalUrl: string
  originalUrl: string
  handle?: string
  isShortLink: boolean
}

export interface NormalizedSocialVideoUrl extends ParsedVideoUrl {
  cleanedUrl: string
}

const TIKTOK_HOSTS = new Set([
  'tiktok.com',
  'www.tiktok.com',
  'm.tiktok.com',
  't.tiktok.com',
  'lite.tiktok.com',
  'vt.tiktok.com',
  'vm.tiktok.com',
])

const INSTAGRAM_HOSTS = new Set([
  'instagram.com',
  'www.instagram.com',
  'm.instagram.com',
  'instagr.am',
])

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtu.be',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
])

const X_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'mobile.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
  'fxtwitter.com',
  'vxtwitter.com',
])

const INVISIBLE_BIDI_AND_ZW_RE = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g
const LEADING_WRAPPER_CHARS_RE = /^[\s"'`«»「」『』“”‘’<>(\[{\u3000]+/
const TRAILING_WRAPPER_CHARS_RE = /[\s"'`«»「」『』“”‘’<>)\]}\u3000.,;!。，；！]+$/

function stripBalancedTrailingPunctuation(candidate: string): string {
  let out = candidate.trim()
  while (out.length > 0) {
    const last = out[out.length - 1]!
    if ('"\'`«»「」『』“”‘’<>.,;!。，；！'.includes(last)) {
      out = out.slice(0, -1)
      continue
    }
    if (last === ')' || last === ']' || last === '}') {
      const openChar = last === ')' ? '(' : last === ']' ? '[' : '{'
      const openCount = out.split(openChar).length - 1
      const closeCount = out.split(last).length - 1
      if (closeCount > openCount) {
        out = out.slice(0, -1)
        continue
      }
    }
    break
  }
  return out
}

/**
 * Cleans messy mobile share text into a clean URL string:
 * - Strips invisible bidi/zero-width marks (`\u200B-\u200F`, `\u202A-\u202E`, `\uFEFF`, etc.).
 * - Strips surrounding quotes/guillemets (`«»「」""''`).
 * - Extracts embedded `http(s)://` (or bare domain) URLs from surrounding copy/share text.
 * - Preserves video/PDP pathname and query parameters needed for oEmbed/thumbnail checks.
 */
export function cleanShareTextUrl(raw: string): string {
  const stripped = String(raw ?? '')
    .replace(INVISIBLE_BIDI_AND_ZW_RE, '')
    .trim()
  if (!stripped) return ''

  // 1. Prefer explicit http(s):// URL embedded anywhere inside share text
  const httpMatch = /https?:\/\/[^\s"'`<>«»「」『』“”‘’\u3000]+/i.exec(stripped)
  if (httpMatch) {
    return stripBalancedTrailingPunctuation(httpMatch[0])
  }

  // 2. Fallback: look for bare social/web host URL inside multi-word share text
  const bareMatch =
    /\b(?:(?:www|m|t|lite|vm|vt|music|mobile)\.)?(?:tiktok\.com|instagram\.com|instagr\.am|youtube\.com|youtu\.be|youtube-nocookie\.com|x\.com|twitter\.com)\/[^\s"'`<>«»「」『』“”‘’\u3000]+/i.exec(
      stripped,
    )
  if (bareMatch) {
    return stripBalancedTrailingPunctuation(bareMatch[0])
  }

  // 3. Otherwise strip surrounding wrappers/quotes on direct input
  return stripped.replace(LEADING_WRAPPER_CHARS_RE, '').replace(TRAILING_WRAPPER_CHARS_RE, '').trim()
}

function normalizeSocialVideoUrlCore(rawInput: string): NormalizedSocialVideoUrl {
  const cleaned = cleanShareTextUrl(rawInput)
  if (!cleaned) {
    throw new Error('Video URL cannot be empty')
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(cleaned) && !/^https?:\/\//i.test(cleaned)) {
    throw new Error(`Unsupported video URL protocol: ${cleaned}`)
  }
  const withScheme = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`

  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new Error(`Invalid video URL: ${cleaned}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported video URL protocol: ${url.protocol}`)
  }
  if (url.username || url.password) {
    throw new Error('Video URL must not contain embedded credentials')
  }

  const host = url.hostname.toLowerCase().replace(/\.+$/, '')
  const pathname = url.pathname

  // 1. TikTok
  if (TIKTOK_HOSTS.has(host)) {
    // Direct user video/photo path
    const userVideo = /^\/@([^/]+)\/(?:video|photo)\/(\d{8,30})\/?$/i.exec(pathname)
    if (userVideo) {
      const handle = userVideo[1]!
      const id = userVideo[2]!
      const kind = pathname.toLowerCase().includes('/photo/') ? 'photo' : 'video'
      return {
        platform: 'tiktok',
        videoId: id,
        handle,
        canonicalUrl: `https://www.tiktok.com/@${handle}/${kind}/${id}`,
        originalUrl: cleaned,
        cleanedUrl: cleaned,
        isShortLink: false,
      }
    }

    // Mobile / share / embed v2 & v3 paths
    const shareOrMobile =
      /^\/v\/(\d{8,30})(?:\.html)?\/?$/i.exec(pathname) ??
      /^\/(?:(?:i18n\/)?share\/)?(?:video|photo)\/(\d{8,30})\/?$/i.exec(pathname) ??
      /^\/embed\/v[23]\/(\d{8,30})\/?$/i.exec(pathname)
    if (shareOrMobile) {
      const id = shareOrMobile[1]!
      return {
        platform: 'tiktok',
        videoId: id,
        canonicalUrl: `https://www.tiktok.com/@i/video/${id}`,
        originalUrl: cleaned,
        cleanedUrl: cleaned,
        isShortLink: false,
      }
    }

    // Query parameter ?item_id=<digits> (common on m.tiktok.com, t.tiktok.com, lite.tiktok.com, discover)
    const itemIdParam = url.searchParams.get('item_id')?.trim()
    if (itemIdParam && /^\d{8,30}$/.test(itemIdParam)) {
      return {
        platform: 'tiktok',
        videoId: itemIdParam,
        canonicalUrl: `https://www.tiktok.com/@i/video/${itemIdParam}`,
        originalUrl: cleaned,
        cleanedUrl: cleaned,
        isShortLink: false,
      }
    }

    // Short links: vm.tiktok.com, vt.tiktok.com, t.tiktok.com, lite.tiktok.com, or */t/<token>
    if (
      host === 'vt.tiktok.com' ||
      host === 'vm.tiktok.com' ||
      host === 't.tiktok.com' ||
      host === 'lite.tiktok.com' ||
      /^\/t\/[A-Za-z0-9_-]+\/?$/.test(pathname)
    ) {
      const cleanPath = pathname.replace(/\/+$/, '') || '/'
      return {
        platform: 'tiktok',
        videoId: null,
        canonicalUrl: `https://${host}${cleanPath}`,
        originalUrl: cleaned,
        cleanedUrl: cleaned,
        isShortLink: true,
      }
    }

    return {
      platform: 'tiktok',
      videoId: null,
      canonicalUrl: `https://${host}${pathname.replace(/\/+$/, '') || '/'}${url.search}`,
      originalUrl: cleaned,
      cleanedUrl: cleaned,
      isShortLink: false,
    }
  }

  // 2. Instagram
  if (INSTAGRAM_HOSTS.has(host)) {
    const shareMatch = /^\/share\/(?:(reel|reels|p|tv)\/)?([A-Za-z0-9_-]{5,64})\/?$/i.exec(pathname)
    if (shareMatch) {
      const rawType = shareMatch[1]?.toLowerCase()
      const shareType = rawType ? `${rawType === 'reels' ? 'reel' : rawType}/` : ''
      const token = shareMatch[2]!
      return {
        platform: 'instagram',
        videoId: null,
        canonicalUrl: `https://www.instagram.com/share/${shareType}${token}/`,
        originalUrl: cleaned,
        cleanedUrl: cleaned,
        isShortLink: true,
      }
    }

    const match =
      /^\/(?:([A-Za-z0-9._]+)\/)?(reel|reels|p|tv)\/([A-Za-z0-9_-]{5,40})\/?$/i.exec(pathname)
    if (match) {
      const rawUser = match[1]
      const handle = rawUser && rawUser.toLowerCase() !== 'share' ? rawUser : undefined
      const segment = match[2]!.toLowerCase() === 'reels' ? 'reel' : match[2]!.toLowerCase()
      const id = match[3]!
      return {
        platform: 'instagram',
        videoId: id,
        ...(handle ? { handle } : {}),
        canonicalUrl: `https://www.instagram.com/${segment}/${id}/`,
        originalUrl: cleaned,
        cleanedUrl: cleaned,
        isShortLink: false,
      }
    }
    return {
      platform: 'instagram',
      videoId: null,
      canonicalUrl: `https://www.instagram.com${pathname.replace(/\/+$/, '') || '/'}${url.search}`,
      originalUrl: cleaned,
      cleanedUrl: cleaned,
      isShortLink: false,
    }
  }

  // 3. YouTube
  if (YOUTUBE_HOSTS.has(host)) {
    let id: string | null = null
    let isShortLink = false
    if (host === 'youtu.be' || host === 'www.youtu.be') {
      const m = /^\/([A-Za-z0-9_-]{11})(?:\/|$)/.exec(pathname)
      if (m) {
        id = m[1]!
        isShortLink = true
      }
    } else if (pathname === '/watch') {
      const v = url.searchParams.get('v')
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) id = v
    } else {
      const m = /^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})(?:\/|$)/.exec(pathname)
      if (m) id = m[1]!
    }
    return {
      platform: 'youtube',
      videoId: id,
      canonicalUrl: id
        ? `https://www.youtube.com/watch?v=${id}`
        : `https://www.youtube.com${pathname.replace(/\/+$/, '') || '/'}${url.search}`,
      originalUrl: cleaned,
      cleanedUrl: cleaned,
      isShortLink,
    }
  }

  // 4. X / Twitter
  if (X_HOSTS.has(host)) {
    const match =
      /^\/(?:i\/web|([A-Za-z0-9_]{1,30}))\/status(?:es)?\/(\d{6,25})(?:\/.*)?$/i.exec(pathname)
    if (match) {
      const rawHandle = match[1]
      const id = match[2]!
      const handle = rawHandle && rawHandle.toLowerCase() !== 'i' ? rawHandle : undefined
      return {
        platform: 'x',
        videoId: id,
        ...(handle ? { handle } : {}),
        canonicalUrl: `https://x.com/${handle ?? 'i'}/status/${id}`,
        originalUrl: cleaned,
        cleanedUrl: cleaned,
        isShortLink: false,
      }
    }
    return {
      platform: 'x',
      videoId: null,
      canonicalUrl: `https://x.com${pathname.replace(/\/+$/, '') || '/'}${url.search}`,
      originalUrl: cleaned,
      cleanedUrl: cleaned,
      isShortLink: false,
    }
  }

  return {
    platform: 'unknown',
    videoId: null,
    canonicalUrl: url.toString(),
    originalUrl: cleaned,
    cleanedUrl: cleaned,
    isShortLink: false,
  }
}

/**
 * Cleans share text and normalizes social video URLs across TikTok (`?item_id=`, `embed/v3`,
 * `t.tiktok.com`, `lite.tiktok.com`, `m.tiktok.com`, `vm/vt.tiktok.com`), Instagram (`/reel/`,
 * `/<username>/reel/`, `/share/reel/`, `/tv/`, `/p/`), YouTube (`watch?v=`, `shorts/`, `youtu.be/`),
 * X, and generic video/PDP URLs while preserving `cleanedUrl` pathname and query parameters.
 */
export function normalizeSocialVideoUrl(raw: string): NormalizedSocialVideoUrl {
  return normalizeSocialVideoUrlCore(raw)
}

/**
 * Classifies and normalizes a video URL across TikTok, Instagram, YouTube, X, or unknown.
 * Extracts canonical URL and platform video ID when present.
 */
export function parseVideoUrl(input: string): ParsedVideoUrl {
  const { cleanedUrl: _cleanedUrl, ...parsed } = normalizeSocialVideoUrlCore(input)
  return parsed
}

export interface VideoProviderContext {
  parsed: ParsedVideoUrl
  fetchImpl: FetchLike
  signal?: AbortSignal
  timeoutMs: number
  operationId: string
}

export interface VideoProviderResult {
  video: NormalizedVideo
  httpStatus?: number
  costUsd?: number
}

export interface VideoProvider {
  name: string
  platforms?: VideoPlatform[]
  supports?: (parsed: ParsedVideoUrl) => boolean
  extract: (ctx: VideoProviderContext) => Promise<VideoProviderResult>
}

export interface ScrapeCreatorsVideoProviderOptions {
  apiKey: string
  baseUrl?: string
  timeoutMs?: number
  costPerRequestUsd?: number
  getTranscript?: boolean
  name?: string
}

export interface TikHubVideoProviderOptions {
  apiKey: string
  baseUrl?: string
  timeoutMs?: number
  costPerRequestUsd?: number
  name?: string
}

export interface OEmbedVideoProviderOptions {
  timeoutMs?: number
  name?: string
}

export interface VideoExtractorOptions extends ExtractorTelemetry {
  providers: VideoProvider[]
  cache?: ExtractorCache<NormalizedVideo>
  cacheTtlSeconds?: number
  timeoutMs?: number
  fetchImpl?: FetchLike
}

export interface VideoExtractOptions {
  bypassCache?: boolean
  signal?: AbortSignal
  operationId?: string
}

export interface VideoExtractionResult {
  ok: boolean
  video: NormalizedVideo | null
  parsed: ParsedVideoUrl
  cached: boolean
  operationId: string
  attempts: ProviderAttempt[]
  latencyMs: number
  error?: string
}

export interface VideoExtractor {
  extract(url: string, options?: VideoExtractOptions): Promise<VideoExtractionResult>
}

function normalizeCaptionTracks(rawTracks: unknown): CaptionTrackRef[] {
  if (!Array.isArray(rawTracks)) return []
  const tracks: CaptionTrackRef[] = []
  for (const item of rawTracks) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const urlCandidate =
      typeof r.url === 'string' && r.url
        ? r.url
        : Array.isArray(r.url_list) && typeof r.url_list[0] === 'string'
          ? r.url_list[0]
          : ''
    if (!urlCandidate) continue
    const fmtRaw = String(r.caption_format ?? r.format ?? '').toLowerCase()
    const format: CaptionTrackRef['format'] =
      fmtRaw === 'webvtt' || fmtRaw === 'vtt'
        ? 'webvtt'
        : fmtRaw === 'srt'
          ? 'srt'
          : fmtRaw === 'ttml'
            ? 'ttml'
            : 'unknown'
    const lang = String(r.language_code ?? r.lang ?? r.language ?? '').trim() || undefined
    const auto = r.is_auto_generated
    tracks.push({
      url: urlCandidate,
      ...(lang ? { language: lang } : {}),
      format,
      isAutoGenerated: auto === true || auto === 1 || auto === '1',
    })
  }
  return tracks
}

function normalizeAwemeDetail(
  aweme: Record<string, unknown>,
  parsed: ParsedVideoUrl,
  providerName: string,
  inlineTranscript?: string,
  raw?: unknown,
): NormalizedVideo {
  const id = String(aweme.aweme_id ?? aweme.id ?? parsed.videoId ?? '')
  const authorObj = (aweme.author ?? {}) as Record<string, unknown>
  const statsObj = (aweme.statistics ?? aweme.stats ?? {}) as Record<string, unknown>
  const videoObj = (aweme.video ?? {}) as Record<string, unknown>
  const musicObj = (aweme.music ?? {}) as Record<string, unknown>

  const handle =
    String(authorObj.unique_id ?? authorObj.uniqueId ?? parsed.handle ?? '').trim() || undefined
  const desc = String(aweme.desc ?? aweme.title ?? '').trim()

  const rawDuration = Number(videoObj.duration ?? aweme.duration)
  const durationSeconds = Number.isFinite(rawDuration) && rawDuration > 0
    ? rawDuration > 1000
      ? Math.round((rawDuration / 1000) * 100) / 100
      : rawDuration
    : undefined

  const playAddr = videoObj.play_addr as { url_list?: unknown[] } | undefined
  const mediaUrl =
    (Array.isArray(playAddr?.url_list) && typeof playAddr.url_list[0] === 'string'
      ? playAddr.url_list[0]
      : typeof videoObj.playAddr === 'string'
        ? videoObj.playAddr
        : undefined)

  const cover = videoObj.cover as { url_list?: unknown[] } | undefined
  const thumbnailUrl =
    (Array.isArray(cover?.url_list) && typeof cover.url_list[0] === 'string'
      ? cover.url_list[0]
      : typeof videoObj.cover === 'string'
        ? videoObj.cover
        : undefined)

  const musicPlay = musicObj.play_url as { url_list?: unknown[] } | undefined
  const audioUrl =
    Array.isArray(musicPlay?.url_list) && typeof musicPlay.url_list[0] === 'string'
      ? musicPlay.url_list[0]
      : typeof musicObj.playUrl === 'string'
        ? musicObj.playUrl
        : undefined

  const claInfo = videoObj.cla_info as { caption_infos?: unknown[] } | undefined
  const captionTracks = normalizeCaptionTracks(claInfo?.caption_infos)

  const createTime = Number(aweme.create_time ?? aweme.createTime)
  const publishedAt =
    Number.isFinite(createTime) && createTime > 0
      ? new Date(createTime * 1000).toISOString()
      : undefined

  const canonicalUrl = id
    ? `https://www.tiktok.com/@${handle ?? 'i'}/video/${id}`
    : parsed.canonicalUrl

  const avatarThumb = authorObj.avatar_thumb as { url_list?: unknown[] } | undefined
  const avatarUrl =
    Array.isArray(avatarThumb?.url_list) && typeof avatarThumb.url_list[0] === 'string'
      ? avatarThumb.url_list[0]
      : typeof authorObj.avatarThumb === 'string'
        ? authorObj.avatarThumb
        : undefined

  return {
    platform: 'tiktok',
    id,
    url: parsed.originalUrl,
    canonicalUrl,
    ...(desc ? { title: desc.slice(0, 200), description: desc } : {}),
    author: {
      ...(authorObj.uid || authorObj.id ? { id: String(authorObj.uid ?? authorObj.id) } : {}),
      ...(handle ? { handle } : {}),
      ...(authorObj.nickname ? { name: String(authorObj.nickname) } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(toNonNegativeInt(authorObj.follower_count) !== undefined
        ? { followers: toNonNegativeInt(authorObj.follower_count) }
        : {}),
    },
    stats: {
      ...(toNonNegativeInt(statsObj.play_count ?? statsObj.playCount) !== undefined
        ? { views: toNonNegativeInt(statsObj.play_count ?? statsObj.playCount) }
        : {}),
      ...(toNonNegativeInt(statsObj.digg_count ?? statsObj.diggCount) !== undefined
        ? { likes: toNonNegativeInt(statsObj.digg_count ?? statsObj.diggCount) }
        : {}),
      ...(toNonNegativeInt(statsObj.comment_count ?? statsObj.commentCount) !== undefined
        ? { comments: toNonNegativeInt(statsObj.comment_count ?? statsObj.commentCount) }
        : {}),
      ...(toNonNegativeInt(statsObj.share_count ?? statsObj.shareCount) !== undefined
        ? { shares: toNonNegativeInt(statsObj.share_count ?? statsObj.shareCount) }
        : {}),
      ...(toNonNegativeInt(statsObj.collect_count ?? statsObj.collectCount) !== undefined
        ? { bookmarks: toNonNegativeInt(statsObj.collect_count ?? statsObj.collectCount) }
        : {}),
    },
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(toNonNegativeInt(videoObj.width) !== undefined ? { width: toNonNegativeInt(videoObj.width) } : {}),
    ...(toNonNegativeInt(videoObj.height) !== undefined ? { height: toNonNegativeInt(videoObj.height) } : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(mediaUrl ? { mediaUrl } : {}),
    ...(audioUrl ? { audioUrl } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    hashtags: extractHashtags(desc),
    ...(captionTracks.length > 0 ? { captionTracks } : {}),
    ...(inlineTranscript ? { inlineTranscript } : {}),
    provider: providerName,
    raw,
  }
}

function normalizeGenericPlatformPayload(
  data: Record<string, unknown>,
  parsed: ParsedVideoUrl,
  providerName: string,
  raw?: unknown,
): NormalizedVideo {
  const id = String(
    data.id ??
      data.rest_id ??
      data.shortcode ??
      data.video_id ??
      data.videoId ??
      parsed.videoId ??
      '',
  )
  const title =
    typeof data.title === 'string' && data.title.trim()
      ? data.title.trim()
      : typeof data.full_text === 'string' && data.full_text.trim()
        ? data.full_text.trim().slice(0, 200)
        : typeof data.text === 'string' && data.text.trim()
          ? data.text.trim().slice(0, 200)
          : undefined
  const description =
    typeof data.description === 'string'
      ? data.description.trim()
      : typeof data.caption === 'string'
        ? data.caption.trim()
        : typeof data.full_text === 'string'
          ? data.full_text.trim()
          : typeof data.text === 'string'
            ? data.text.trim()
            : undefined

  const owner = (data.author ?? data.owner ?? data.user ?? data.channel ?? {}) as Record<
    string,
    unknown
  >
  const handle =
    String(
      owner.username ?? owner.screen_name ?? owner.handle ?? parsed.handle ?? '',
    ).trim() || undefined
  const name = String(owner.name ?? owner.full_name ?? owner.title ?? '').trim() || undefined

  const views = toNonNegativeInt(
    data.view_count ?? data.viewCount ?? data.views ?? data.video_view_count,
  )
  const likes = toNonNegativeInt(
    data.like_count ?? data.likeCount ?? data.likes ?? data.favorite_count,
  )
  const comments = toNonNegativeInt(
    data.comment_count ?? data.commentCount ?? data.comments ?? data.reply_count,
  )
  const shares = toNonNegativeInt(
    data.share_count ?? data.shareCount ?? data.retweet_count ?? data.shares,
  )
  const durationSeconds =
    typeof data.duration === 'number' && Number.isFinite(data.duration) && data.duration > 0
      ? data.duration
      : typeof data.video_duration === 'number' &&
          Number.isFinite(data.video_duration) &&
          data.video_duration > 0
        ? data.video_duration
        : undefined
  const thumbnailUrl =
    typeof data.thumbnail_url === 'string'
      ? data.thumbnail_url
      : typeof data.thumbnail === 'string'
        ? data.thumbnail
        : typeof data.display_url === 'string'
          ? data.display_url
          : undefined
  const mediaUrl =
    typeof data.video_url === 'string'
      ? data.video_url
      : typeof data.media_url === 'string'
        ? data.media_url
        : undefined
  const inlineTranscript =
    typeof data.transcript === 'string' && data.transcript.trim() ? data.transcript : undefined

  return {
    platform: parsed.platform,
    id,
    url: parsed.originalUrl,
    canonicalUrl: parsed.canonicalUrl,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(handle || name || owner.id
      ? {
          author: {
            ...(owner.id ? { id: String(owner.id) } : {}),
            ...(handle ? { handle } : {}),
            ...(name ? { name } : {}),
          },
        }
      : {}),
    ...(views !== undefined || likes !== undefined || comments !== undefined || shares !== undefined
      ? {
          stats: {
            ...(views !== undefined ? { views } : {}),
            ...(likes !== undefined ? { likes } : {}),
            ...(comments !== undefined ? { comments } : {}),
            ...(shares !== undefined ? { shares } : {}),
          },
        }
      : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(mediaUrl ? { mediaUrl } : {}),
    hashtags: extractHashtags(description ?? title),
    ...(inlineTranscript ? { inlineTranscript } : {}),
    provider: providerName,
    raw,
  }
}

/**
 * Built-in ScrapeCreators video metadata adapter (`x-api-key` auth, supports TikTok/IG/YouTube/X).
 */
export function createScrapeCreatorsVideoProvider(
  options: ScrapeCreatorsVideoProviderOptions,
): VideoProvider {
  const name = options.name ?? 'scrapecreators'
  const baseUrl = (options.baseUrl ?? 'https://api.scrapecreators.com').replace(/\/+$/, '')
  const costPerRequestUsd = options.costPerRequestUsd ?? 0.002
  const getTranscript = options.getTranscript ?? true

  return {
    name,
    platforms: ['tiktok', 'instagram', 'youtube', 'x'],
    async extract(ctx): Promise<VideoProviderResult> {
      const apiKey = options.apiKey.trim()
      if (!apiKey) {
        throw new ProviderError('provider_not_configured', `${name} apiKey is required`)
      }

      const targetUrl =
        ctx.parsed.platform === 'tiktok' && ctx.parsed.videoId
          ? `https://www.tiktok.com/@i/video/${encodeURIComponent(ctx.parsed.videoId)}`
          : ctx.parsed.canonicalUrl

      let endpointPath: string
      const query = new URLSearchParams({ url: targetUrl })
      switch (ctx.parsed.platform) {
        case 'tiktok':
          endpointPath = '/v2/tiktok/video'
          if (getTranscript) query.set('get_transcript', 'true')
          break
        case 'instagram':
          endpointPath = '/v1/instagram/post'
          break
        case 'youtube':
          endpointPath = '/v1/youtube/video'
          break
        case 'x':
          endpointPath = '/v1/twitter/tweet'
          break
        default:
          throw new ProviderError(
            'unsupported_platform',
            `${name} does not support platform "${ctx.parsed.platform}"`,
          )
      }

      const reqUrl = `${baseUrl}${endpointPath}?${query.toString()}`
      const timed = createTimedAbort(options.timeoutMs ?? ctx.timeoutMs, ctx.signal)
      let response: Response
      let body: Record<string, unknown> | null
      try {
        response = await ctx.fetchImpl(reqUrl, {
          method: 'GET',
          signal: timed.signal,
          headers: {
            'x-api-key': apiKey,
            accept: 'application/json',
          },
        })

        if (!response.ok) {
          await cancelResponseQuietly(response)
          throw new ProviderError(
            `http_${response.status}`,
            `${name} returned HTTP ${response.status}`,
            {
              httpStatus: response.status,
              retryable: response.status === 429 || response.status >= 500,
            },
          )
        }

        body = await readJsonWithAbort<Record<string, unknown>>(response, timed.signal)
      } catch (err) {
        if (err instanceof ProviderError) throw err
        throw new ProviderError(
          timed.isTimedOut() ? 'timeout' : 'network_error',
          scrubSecrets(err instanceof Error ? err.message : String(err), [apiKey]),
          { retryable: true },
        )
      } finally {
        timed.cleanup()
      }

      if (!body || typeof body !== 'object' || body.success === false) {
        throw new ProviderError('empty_response', `${name} returned empty or unsuccessful payload`, {
          httpStatus: response.status,
          retryable: true,
        })
      }

      if (ctx.parsed.platform === 'tiktok') {
        const aweme = (body.aweme_detail ?? (body.data as Record<string, unknown> | undefined)?.aweme_detail) as
          | Record<string, unknown>
          | undefined
        if (!aweme || typeof aweme !== 'object') {
          throw new ProviderError('video_not_found', `${name} returned no aweme_detail`, {
            httpStatus: response.status,
          })
        }
        const inlineTranscript =
          typeof body.transcript === 'string' && body.transcript.trim()
            ? body.transcript
            : undefined
        return {
          video: normalizeAwemeDetail(aweme, ctx.parsed, name, inlineTranscript, body),
          httpStatus: response.status,
          costUsd: costPerRequestUsd,
        }
      }

      const payload =
        body.data && typeof body.data === 'object' && !Array.isArray(body.data)
          ? (body.data as Record<string, unknown>)
          : body
      return {
        video: normalizeGenericPlatformPayload(payload, ctx.parsed, name, body),
        httpStatus: response.status,
        costUsd: costPerRequestUsd,
      }
    },
  }
}

function detectTikHubEmptyReason(body: Record<string, unknown>): string | null {
  const data = body.data
  if (data === undefined || data === null) return 'no_data'
  if (typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 0) {
    return 'no_data'
  }
  const serialized = JSON.stringify(data).slice(0, 4000)
  if (/"region_match"\s*:\s*false/.test(serialized) || /region mismatch/i.test(serialized)) {
    return 'region_mismatch'
  }
  if (/user not login/i.test(serialized)) return 'login_required'
  if (
    typeof data === 'object' &&
    !Array.isArray(data) &&
    (data as Record<string, unknown>).code === 0 &&
    Object.keys(data).length <= 2
  ) {
    return 'no_data'
  }
  return null
}

/**
 * Built-in TikHub video metadata adapter (`Bearer` auth, detects TikHub HTTP 200 empty/region-mismatch quirks).
 */
export function createTikHubVideoProvider(options: TikHubVideoProviderOptions): VideoProvider {
  const name = options.name ?? 'tikhub'
  const baseUrl = (options.baseUrl ?? 'https://api.tikhub.io').replace(/\/+$/, '')
  const costPerRequestUsd = options.costPerRequestUsd ?? 0.001

  return {
    name,
    platforms: ['tiktok', 'x', 'instagram', 'youtube'],
    async extract(ctx): Promise<VideoProviderResult> {
      const apiKey = options.apiKey.trim()
      if (!apiKey) {
        throw new ProviderError('provider_not_configured', `${name} apiKey is required`)
      }

      let endpointPath: string
      const query = new URLSearchParams()
      switch (ctx.parsed.platform) {
        case 'tiktok':
          if (ctx.parsed.videoId) {
            endpointPath = '/api/v1/tiktok/app/v3/fetch_one_video_v3'
            query.set('aweme_id', ctx.parsed.videoId)
          } else {
            endpointPath = '/api/v1/tiktok/app/v3/fetch_one_video_by_share_url'
            query.set('share_url', ctx.parsed.canonicalUrl)
          }
          break
        case 'x':
          if (!ctx.parsed.videoId) {
            throw new ProviderError('missing_video_id', 'TikHub X detail requires a tweet ID')
          }
          endpointPath = '/api/v1/twitter/web/fetch_tweet_detail'
          query.set('tweet_id', ctx.parsed.videoId)
          break
        case 'instagram':
          endpointPath = '/api/v1/instagram/v1/fetch_post_by_url'
          query.set('post_url', ctx.parsed.canonicalUrl)
          break
        case 'youtube':
          if (!ctx.parsed.videoId) {
            throw new ProviderError('missing_video_id', 'TikHub YouTube detail requires a video ID')
          }
          endpointPath = '/api/v1/youtube/web/get_video_info'
          query.set('video_id', ctx.parsed.videoId)
          break
        default:
          throw new ProviderError(
            'unsupported_platform',
            `${name} does not support platform "${ctx.parsed.platform}"`,
          )
      }

      const reqUrl = `${baseUrl}${endpointPath}?${query.toString()}`
      const timed = createTimedAbort(options.timeoutMs ?? ctx.timeoutMs, ctx.signal)
      let response: Response
      let body: Record<string, unknown> | null
      try {
        response = await ctx.fetchImpl(reqUrl, {
          method: 'GET',
          signal: timed.signal,
          headers: {
            authorization: `Bearer ${apiKey}`,
            accept: 'application/json',
          },
        })
        body = await readJsonWithAbort<Record<string, unknown>>(response, timed.signal)
      } catch (err) {
        if (err instanceof ProviderError) throw err
        throw new ProviderError(
          timed.isTimedOut() ? 'timeout' : 'network_error',
          scrubSecrets(err instanceof Error ? err.message : String(err), [apiKey]),
          { retryable: true },
        )
      } finally {
        timed.cleanup()
      }

      const appCode = Number(body?.code)
      if (!response.ok || (Number.isInteger(appCode) && appCode >= 400)) {
        const status = response.ok ? appCode : response.status
        throw new ProviderError(`http_${status}`, `${name} returned status ${status}`, {
          httpStatus: response.status,
          retryable: status === 400 || status === 429 || status >= 500,
        })
      }

      if (!body || typeof body !== 'object') {
        throw new ProviderError('invalid_response', `${name} returned unreadable JSON`, {
          httpStatus: response.status,
        })
      }

      const emptyReason = detectTikHubEmptyReason(body)
      if (emptyReason) {
        throw new ProviderError(`empty_${emptyReason}`, `${name} returned empty payload (${emptyReason})`, {
          httpStatus: response.status,
          retryable: emptyReason !== 'login_required',
        })
      }

      const data = body.data as Record<string, unknown>
      if (ctx.parsed.platform === 'tiktok') {
        const aweme = (data.aweme_detail ??
          (data.itemInfo as Record<string, unknown> | undefined)?.itemStruct ??
          data.itemStruct) as Record<string, unknown> | undefined
        if (!aweme || typeof aweme !== 'object') {
          throw new ProviderError('video_not_found', `${name} returned no TikTok video detail`, {
            httpStatus: response.status,
          })
        }
        return {
          video: normalizeAwemeDetail(aweme, ctx.parsed, name, undefined, body),
          httpStatus: response.status,
          costUsd: costPerRequestUsd,
        }
      }

      return {
        video: normalizeGenericPlatformPayload(data, ctx.parsed, name, body),
        httpStatus: response.status,
        costUsd: costPerRequestUsd,
      }
    },
  }
}

/**
 * Built-in zero-cost oEmbed fallback provider (supports TikTok, YouTube, X).
 */
export function createOEmbedVideoProvider(options: OEmbedVideoProviderOptions = {}): VideoProvider {
  const name = options.name ?? 'oembed'

  return {
    name,
    platforms: ['tiktok', 'youtube', 'x'],
    async extract(ctx): Promise<VideoProviderResult> {
      let endpoint: string
      switch (ctx.parsed.platform) {
        case 'tiktok':
          endpoint = `https://www.tiktok.com/oembed?url=${encodeURIComponent(ctx.parsed.canonicalUrl)}`
          break
        case 'youtube':
          endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(ctx.parsed.canonicalUrl)}&format=json`
          break
        case 'x':
          endpoint = `https://publish.twitter.com/oembed?url=${encodeURIComponent(ctx.parsed.canonicalUrl)}`
          break
        default:
          throw new ProviderError(
            'unsupported_platform',
            `${name} does not support platform "${ctx.parsed.platform}"`,
          )
      }

      const timed = createTimedAbort(options.timeoutMs ?? ctx.timeoutMs, ctx.signal)
      let response: Response
      let data: Record<string, unknown> | null
      try {
        response = await ctx.fetchImpl(endpoint, {
          method: 'GET',
          signal: timed.signal,
          headers: { accept: 'application/json' },
        })

        if (!response.ok) {
          await cancelResponseQuietly(response)
          throw new ProviderError(`http_${response.status}`, `${name} returned HTTP ${response.status}`, {
            httpStatus: response.status,
          })
        }

        data = await readJsonWithAbort<Record<string, unknown>>(response, timed.signal)
      } catch (err) {
        if (err instanceof ProviderError) throw err
        throw new ProviderError(
          timed.isTimedOut() ? 'timeout' : 'network_error',
          err instanceof Error ? err.message : String(err),
          { retryable: true },
        )
      } finally {
        timed.cleanup()
      }

      if (!data || typeof data !== 'object') {
        throw new ProviderError('invalid_response', `${name} returned invalid JSON`, {
          httpStatus: response.status,
        })
      }

      const title = typeof data.title === 'string' ? data.title.trim() : undefined
      const authorName = typeof data.author_name === 'string' ? data.author_name.trim() : undefined
      const handle =
        typeof data.author_unique_id === 'string'
          ? data.author_unique_id.trim()
          : ctx.parsed.handle
      const thumbnailUrl =
        typeof data.thumbnail_url === 'string' ? data.thumbnail_url : undefined
      const id =
        String(data.embed_product_id ?? ctx.parsed.videoId ?? '').trim() || ctx.parsed.canonicalUrl

      return {
        video: {
          platform: ctx.parsed.platform,
          id,
          url: ctx.parsed.originalUrl,
          canonicalUrl: ctx.parsed.canonicalUrl,
          ...(title ? { title, description: title } : {}),
          ...(authorName || handle
            ? {
                author: {
                  ...(handle ? { handle } : {}),
                  ...(authorName ? { name: authorName } : {}),
                },
              }
            : {}),
          ...(toNonNegativeInt(data.width) !== undefined
            ? { width: toNonNegativeInt(data.width) }
            : {}),
          ...(toNonNegativeInt(data.height) !== undefined
            ? { height: toNonNegativeInt(data.height) }
            : {}),
          ...(thumbnailUrl ? { thumbnailUrl } : {}),
          hashtags: extractHashtags(title),
          provider: name,
          raw: data,
        },
        httpStatus: response.status,
        costUsd: 0,
      }
    },
  }
}

/**
 * Creates a multi-provider video extractor with ordered fallback, optional caching,
 * attempt diagnostics, usage metering, and telemetry events.
 */
export function createVideoExtractor(options: VideoExtractorOptions): VideoExtractor {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const defaultTimeoutMs = options.timeoutMs ?? 15_000

  return {
    async extract(url: string, extractOptions: VideoExtractOptions = {}): Promise<VideoExtractionResult> {
      const startedAt = Date.now()
      const operationId = extractOptions.operationId ?? generateOperationId('vid')
      let parsed: ParsedVideoUrl
      try {
        parsed = parseVideoUrl(url)
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err)
        const totalLatency = Math.max(0, Date.now() - startedAt)
        const rawTrimmed = typeof url === 'string' ? url.trim() : ''
        const fallbackParsed: ParsedVideoUrl = {
          platform: 'unknown',
          videoId: null,
          canonicalUrl: rawTrimmed,
          originalUrl: rawTrimmed,
          isShortLink: false,
        }
        safeEmitEvent(options.onEvent, {
          type: 'video.failed',
          module: 'video',
          operation_id: operationId,
          latency_ms: totalLatency,
          ok: false,
          error: errorMessage,
          occurred_at: new Date().toISOString(),
          data: { platform: 'unknown', attempts: 0 },
        })
        return {
          ok: false,
          video: null,
          parsed: fallbackParsed,
          cached: false,
          operationId,
          attempts: [],
          latencyMs: totalLatency,
          error: errorMessage,
        }
      }
      const cacheKey = `video:${parsed.platform}:${parsed.videoId ?? parsed.canonicalUrl}`

      if (options.cache && !extractOptions.bypassCache) {
        try {
          const cached = await options.cache.get(cacheKey)
          if (cached) {
            const latencyMs = Math.max(0, Date.now() - startedAt)
            safeEmitEvent(options.onEvent, {
              type: 'video.cache_hit',
              module: 'video',
              operation_id: operationId,
              provider: cached.provider,
              latency_ms: latencyMs,
              ok: true,
              cached: true,
              occurred_at: new Date().toISOString(),
              data: { platform: parsed.platform, videoId: parsed.videoId },
            })
            return {
              ok: true,
              video: { ...cached, cached: true },
              parsed,
              cached: true,
              operationId,
              attempts: [],
              latencyMs,
            }
          }
        } catch {
          // Cache read failures fall through cleanly to live providers.
        }
      }

      const attempts: ProviderAttempt[] = []
      let lastError = 'No compatible video provider configured'

      for (let i = 0; i < options.providers.length; i += 1) {
        const provider = options.providers[i]!
        const supported = provider.supports
          ? provider.supports(parsed)
          : !provider.platforms || provider.platforms.includes(parsed.platform)

        if (!supported) {
          attempts.push({
            provider: provider.name,
            ok: false,
            latencyMs: 0,
            skipped: true,
            errorCode: 'unsupported_platform',
          })
          continue
        }

        const attemptStarted = Date.now()
        const attemptId = `${operationId}:att-${i + 1}`
        try {
          const res = await provider.extract({
            parsed,
            fetchImpl,
            signal: extractOptions.signal,
            timeoutMs: defaultTimeoutMs,
            operationId,
          })
          const attemptLatency = Math.max(0, Date.now() - attemptStarted)
          attempts.push({
            provider: provider.name,
            ok: true,
            latencyMs: attemptLatency,
            ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
          })

          const costUsd = roundUsd(res.costUsd ?? 0)
          safeEmitUsage(options.onUsage, {
            operation_id: operationId,
            attempt_id: attemptId,
            module: 'video',
            provider: provider.name,
            unit_type: 'request',
            units: 1,
            cost_usd: costUsd,
            latency_ms: attemptLatency,
            ok: true,
            http_status: res.httpStatus ?? 200,
            error_code: null,
            occurred_at: new Date().toISOString(),
            meta: { platform: parsed.platform, videoId: res.video.id },
          })

          const normalized: NormalizedVideo = { ...res.video, provider: provider.name, cached: false }

          if (options.cache) {
            try {
              await options.cache.set(cacheKey, normalized, options.cacheTtlSeconds)
            } catch {
              // Cache write failures never fail extraction.
            }
          }

          const totalLatency = Math.max(0, Date.now() - startedAt)
          safeEmitEvent(options.onEvent, {
            type: 'video.extracted',
            module: 'video',
            operation_id: operationId,
            provider: provider.name,
            latency_ms: totalLatency,
            ok: true,
            cached: false,
            occurred_at: new Date().toISOString(),
            data: { platform: normalized.platform, videoId: normalized.id, attempts: attempts.length },
          })

          return {
            ok: true,
            video: normalized,
            parsed,
            cached: false,
            operationId,
            attempts,
            latencyMs: totalLatency,
          }
        } catch (err) {
          const attemptLatency = Math.max(0, Date.now() - attemptStarted)
          const errorCode = err instanceof ProviderError ? err.code : 'provider_error'
          const httpStatus = err instanceof ProviderError ? err.httpStatus : undefined
          const errorMessage = err instanceof Error ? err.message : String(err)
          lastError = errorMessage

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
            module: 'video',
            provider: provider.name,
            unit_type: 'request',
            units: 1,
            cost_usd: 0,
            latency_ms: attemptLatency,
            ok: false,
            http_status: httpStatus ?? null,
            error_code: errorCode,
            occurred_at: new Date().toISOString(),
            meta: { platform: parsed.platform },
          })

          safeEmitEvent(options.onEvent, {
            type: 'video.provider_failed',
            module: 'video',
            operation_id: operationId,
            provider: provider.name,
            latency_ms: attemptLatency,
            ok: false,
            error: errorMessage,
            occurred_at: new Date().toISOString(),
          })
        }
      }

      const totalLatency = Math.max(0, Date.now() - startedAt)
      safeEmitEvent(options.onEvent, {
        type: 'video.failed',
        module: 'video',
        operation_id: operationId,
        latency_ms: totalLatency,
        ok: false,
        error: lastError,
        occurred_at: new Date().toISOString(),
        data: { platform: parsed.platform, attempts: attempts.length },
      })

      return {
        ok: false,
        video: null,
        parsed,
        cached: false,
        operationId,
        attempts,
        latencyMs: totalLatency,
        error: lastError,
      }
    },
  }
}
