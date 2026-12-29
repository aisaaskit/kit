import { describe, expect, it, vi } from 'vitest'
import {
  cleanShareTextUrl,
  createOEmbedVideoProvider,
  createScrapeCreatorsVideoProvider,
  createTikHubVideoProvider,
  createVideoExtractor,
  normalizeSocialVideoUrl,
  parseVideoUrl,
  type VideoProvider,
} from '../video.js'
import { createMemoryCache, type ExtractorTelemetryEvent, type UsageCostEvent } from '../types.js'

const jsonResp = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

describe('parseVideoUrl', () => {
  it('normalizes TikTok video, photo, mobile, and short links', () => {
    const standard = parseVideoUrl(
      'https://www.tiktok.com/@shopdemo/video/7493123456789012345?is_from_webapp=1',
    )
    expect(standard).toMatchObject({
      platform: 'tiktok',
      videoId: '7493123456789012345',
      handle: 'shopdemo',
      canonicalUrl: 'https://www.tiktok.com/@shopdemo/video/7493123456789012345',
      isShortLink: false,
    })

    const mobile = parseVideoUrl('https://m.tiktok.com/v/7493123456789012345.html')
    expect(mobile.videoId).toBe('7493123456789012345')
    expect(mobile.canonicalUrl).toBe('https://www.tiktok.com/@i/video/7493123456789012345')

    const short = parseVideoUrl('https://vt.tiktok.com/ZSM12345/?utm_source=copy')
    expect(short).toMatchObject({
      platform: 'tiktok',
      videoId: null,
      isShortLink: true,
      canonicalUrl: 'https://vt.tiktok.com/ZSM12345',
    })
  })

  it('normalizes Instagram reels/posts, YouTube watch/shorts/youtu.be, X status, and unknown URLs', () => {
    expect(parseVideoUrl('https://www.instagram.com/reels/Cx9AbCdEf12/?igsh=abc')).toMatchObject({
      platform: 'instagram',
      videoId: 'Cx9AbCdEf12',
      canonicalUrl: 'https://www.instagram.com/reel/Cx9AbCdEf12/',
      isShortLink: false,
    })

    const igShare = parseVideoUrl('https://www.instagram.com/share/reel/BAJ123abcXYZ/?utm_source=ig')
    expect(igShare).toMatchObject({
      platform: 'instagram',
      videoId: null,
      canonicalUrl: 'https://www.instagram.com/share/reel/BAJ123abcXYZ/',
      isShortLink: true,
    })
    expect(igShare.handle).toBeUndefined()

    expect(parseVideoUrl('https://youtu.be/dQw4w9WgXcQ?t=42')).toMatchObject({
      platform: 'youtube',
      videoId: 'dQw4w9WgXcQ',
      canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      isShortLink: true,
    })

    expect(parseVideoUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toMatchObject({
      platform: 'youtube',
      videoId: 'dQw4w9WgXcQ',
      canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    })

    expect(parseVideoUrl('https://twitter.com/alice_dev/status/2103402474677670352?s=20')).toMatchObject({
      platform: 'x',
      videoId: '2103402474677670352',
      handle: 'alice_dev',
      canonicalUrl: 'https://x.com/alice_dev/status/2103402474677670352',
    })

    expect(parseVideoUrl('https://vimeo.com/123456789')).toMatchObject({
      platform: 'unknown',
      videoId: null,
    })
  })

  it('rejects empty, non-http, or credential-bearing URLs', () => {
    expect(() => parseVideoUrl('')).toThrow()
    expect(() => parseVideoUrl('javascript:alert(1)')).toThrow()
    expect(() => parseVideoUrl('https://user:pass@www.tiktok.com/@a/video/7493123456789012345')).toThrow()
  })
})

describe('createVideoExtractor', () => {
  it('falls back across ScrapeCreators -> TikHub -> oEmbed, records attempts, caches, and emits usage/events', async () => {
    const usages: UsageCostEvent[] = []
    const events: ExtractorTelemetryEvent[] = []
    const seenUrls: string[] = []

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      seenUrls.push(url)
      const headers = new Headers(init?.headers)

      // 1st provider: ScrapeCreators returns 429
      if (url.startsWith('https://api.scrapecreators.com/')) {
        expect(headers.get('x-api-key')).toBe('sc_secret_test')
        return jsonResp({ error: 'rate limited' }, 429)
      }

      // 2nd provider: TikHub returns HTTP 200 with region mismatch quirk
      if (url.startsWith('https://api.tikhub.io/')) {
        expect(headers.get('authorization')).toBe('Bearer th_secret_test')
        return jsonResp({ code: 200, data: { region_match: false } }, 200)
      }

      // 3rd provider: oEmbed succeeds
      if (url.startsWith('https://www.tiktok.com/oembed')) {
        return jsonResp({
          title: 'Mini vacuum demo #home #cleaning',
          author_name: 'Shop Demo',
          author_unique_id: 'shopdemo',
          thumbnail_url: 'https://cdn.example.com/thumb.jpg',
          width: 1080,
          height: 1920,
        })
      }

      throw new Error(`Unexpected URL: ${url}`)
    })

    const cache = createMemoryCache<import('../types.js').NormalizedVideo>({ defaultTtlSeconds: 60 })
    const extractor = createVideoExtractor({
      providers: [
        createScrapeCreatorsVideoProvider({ apiKey: 'sc_secret_test' }),
        createTikHubVideoProvider({ apiKey: 'th_secret_test' }),
        createOEmbedVideoProvider(),
      ],
      cache,
      fetchImpl: fetchMock,
      onUsage: (u) => {
        usages.push(u)
      },
      onEvent: (e) => {
        events.push(e)
      },
    })

    const res = await extractor.extract('https://www.tiktok.com/@shopdemo/video/7493123456789012345')
    expect(res.ok).toBe(true)
    expect(res.cached).toBe(false)
    expect(res.video?.provider).toBe('oembed')
    expect(res.video?.title).toBe('Mini vacuum demo #home #cleaning')
    expect(res.video?.hashtags).toEqual(['home', 'cleaning'])
    expect(res.attempts).toHaveLength(3)
    expect(res.attempts[0]).toMatchObject({ provider: 'scrapecreators', ok: false, httpStatus: 429 })
    expect(res.attempts[1]).toMatchObject({ provider: 'tikhub', ok: false, errorCode: 'empty_region_mismatch' })
    expect(res.attempts[2]).toMatchObject({ provider: 'oembed', ok: true, httpStatus: 200 })

    expect(usages).toHaveLength(3)
    expect(usages.every((u) => u.operation_id === res.operationId)).toBe(true)
    expect(events.some((e) => e.type === 'video.extracted')).toBe(true)

    // Second call hits cache with zero extra network calls
    const cached = await extractor.extract('https://www.tiktok.com/@shopdemo/video/7493123456789012345')
    expect(cached.ok).toBe(true)
    expect(cached.cached).toBe(true)
    expect(cached.attempts).toHaveLength(0)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('normalizes full ScrapeCreators TikTok aweme_detail with caption tracks and inline transcript', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResp({
        success: true,
        aweme_detail: {
          aweme_id: '7493123456789012345',
          desc: 'Lint roller test #fyp',
          create_time: 1730000000,
          author: { uid: '99', unique_id: 'creator1', nickname: 'Creator One', follower_count: 50000 },
          statistics: { play_count: 12000, digg_count: 850, comment_count: 34, share_count: 19 },
          video: {
            duration: 42000,
            width: 1080,
            height: 1920,
            play_addr: { url_list: ['https://v16.tiktokcdn.com/video.mp4'] },
            cla_info: {
              caption_infos: [
                {
                  caption_format: 'webvtt',
                  language_code: 'eng-US',
                  is_auto_generated: false,
                  url: 'https://v16.tiktokcdn.com/cap.vtt',
                },
              ],
            },
          },
        },
        transcript: 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello world',
      }),
    )

    const extractor = createVideoExtractor({
      providers: [createScrapeCreatorsVideoProvider({ apiKey: 'sc_key', costPerRequestUsd: 0.0025 })],
      fetchImpl: fetchMock,
    })

    const res = await extractor.extract('https://www.tiktok.com/@creator1/video/7493123456789012345')
    expect(res.ok).toBe(true)
    expect(res.video).toMatchObject({
      platform: 'tiktok',
      id: '7493123456789012345',
      durationSeconds: 42,
      mediaUrl: 'https://v16.tiktokcdn.com/video.mp4',
      inlineTranscript: 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello world',
      author: { id: '99', handle: 'creator1', name: 'Creator One', followers: 50000 },
      stats: { views: 12000, likes: 850, comments: 34, shares: 19 },
    })
    expect(res.video?.captionTracks?.[0]).toMatchObject({
      url: 'https://v16.tiktokcdn.com/cap.vtt',
      language: 'eng-US',
      format: 'webvtt',
      isAutoGenerated: false,
    })
  })

  it('supports custom providers and skips providers that do not support the platform', async () => {
    const customProvider: VideoProvider = {
      name: 'custom_ig',
      platforms: ['instagram'],
      async extract({ parsed }) {
        return {
          video: {
            platform: parsed.platform,
            id: parsed.videoId ?? 'ig-1',
            url: parsed.originalUrl,
            canonicalUrl: parsed.canonicalUrl,
            title: 'Custom IG Reel',
            provider: 'custom_ig',
          },
          costUsd: 0.001,
        }
      },
    }

    const extractor = createVideoExtractor({
      providers: [createOEmbedVideoProvider(), customProvider],
      fetchImpl: vi.fn(async () => jsonResp({})),
    })

    const res = await extractor.extract('https://www.instagram.com/reel/AbCdEf12345/')
    expect(res.ok).toBe(true)
    expect(res.video?.provider).toBe('custom_ig')
    expect(res.attempts[0]).toMatchObject({ provider: 'oembed', skipped: true })
    expect(res.attempts[1]).toMatchObject({ provider: 'custom_ig', ok: true })
  })

  it('returns { ok: false, error } without throwing when extract() receives empty or invalid URLs', async () => {
    const extractor = createVideoExtractor({
      providers: [createOEmbedVideoProvider()],
      fetchImpl: vi.fn(async () => jsonResp({})),
    })

    for (const bad of ['', '   ', 'javascript:alert(1)', 'https://user:pass@www.tiktok.com/@a/video/7493123456789012345']) {
      const res = await extractor.extract(bad)
      expect(res.ok).toBe(false)
      expect(res.video).toBeNull()
      expect(res.attempts).toEqual([])
      expect(typeof res.error).toBe('string')
      expect(res.error!.length).toBeGreaterThan(0)
    }
  })
})

describe('cleanShareTextUrl & normalizeSocialVideoUrl', () => {
  it('strips invisible bidi/zero-width marks and guillemets/CJK brackets while preserving pathname and query string', () => {
    // Invisible zero-width space, RLM, BOM + guillemets
    expect(
      cleanShareTextUrl(
        '\uFEFF«\u200Bhttps://www.tiktok.com/@creator/video/7493123456789012345?is_from_webapp=1&sender_device=pc\u200F»',
      ),
    ).toBe(
      'https://www.tiktok.com/@creator/video/7493123456789012345?is_from_webapp=1&sender_device=pc',
    )

    // CJK share copy wrapping a PDP URL with query string
    expect(
      cleanShareTextUrl(
        '快来看看这个好物「https://shop.example.com/products/mini-vacuum?variant=42981&utm_source=ig」超级好用！',
      ),
    ).toBe('https://shop.example.com/products/mini-vacuum?variant=42981&utm_source=ig')

    // Multi-word share text with bare social domain (no scheme)
    expect(
      cleanShareTextUrl('Check out this reel: \u200Bwww.instagram.com/reel/Cx9AbCdEf12/?igsh=xyz123!'),
    ).toBe('www.instagram.com/reel/Cx9AbCdEf12/?igsh=xyz123')

    // Empty / whitespace-only with invisible chars
    expect(cleanShareTextUrl('\u200B\u200F\uFEFF   ')).toBe('')
  })

  it('normalizes TikTok ?item_id, embed/v3, t.tiktok.com, lite.tiktok.com, and vm.tiktok.com variants', () => {
    // ?item_id on mobile / lite / discover links
    const itemIdUrl = normalizeSocialVideoUrl(
      '「https://m.tiktok.com/h5/share/usr/123.html?item_id=7493123456789012345&lang=en」',
    )
    expect(itemIdUrl).toMatchObject({
      platform: 'tiktok',
      videoId: '7493123456789012345',
      canonicalUrl: 'https://www.tiktok.com/@i/video/7493123456789012345',
      cleanedUrl: 'https://m.tiktok.com/h5/share/usr/123.html?item_id=7493123456789012345&lang=en',
      isShortLink: false,
    })

    // embed/v3
    const embedV3 = normalizeSocialVideoUrl(
      'https://www.tiktok.com/embed/v3/7493123456789012345?autoplay=1',
    )
    expect(embedV3).toMatchObject({
      platform: 'tiktok',
      videoId: '7493123456789012345',
      canonicalUrl: 'https://www.tiktok.com/@i/video/7493123456789012345',
      cleanedUrl: 'https://www.tiktok.com/embed/v3/7493123456789012345?autoplay=1',
      isShortLink: false,
    })

    // t.tiktok.com short link
    const tShort = normalizeSocialVideoUrl('\u200Bhttps://t.tiktok.com/i18n/share/link/ZTR123abc/?r=1')
    expect(tShort).toMatchObject({
      platform: 'tiktok',
      videoId: null,
      canonicalUrl: 'https://t.tiktok.com/i18n/share/link/ZTR123abc',
      cleanedUrl: 'https://t.tiktok.com/i18n/share/link/ZTR123abc/?r=1',
      isShortLink: true,
    })

    // lite.tiktok.com short link
    const liteShort = normalizeSocialVideoUrl('«https://lite.tiktok.com/t/ZSMlite99/»')
    expect(liteShort).toMatchObject({
      platform: 'tiktok',
      videoId: null,
      canonicalUrl: 'https://lite.tiktok.com/t/ZSMlite99',
      cleanedUrl: 'https://lite.tiktok.com/t/ZSMlite99/',
      isShortLink: true,
    })

    // vm.tiktok.com short link
    const vmShort = normalizeSocialVideoUrl('Watch this: https://vm.tiktok.com/ZM8xyz123/?k=1.')
    expect(vmShort).toMatchObject({
      platform: 'tiktok',
      videoId: null,
      canonicalUrl: 'https://vm.tiktok.com/ZM8xyz123',
      cleanedUrl: 'https://vm.tiktok.com/ZM8xyz123/?k=1',
      isShortLink: true,
    })
  })

  it('normalizes Instagram /reel/, /<user>/reel/, /share/reel/, /tv/ and YouTube watch, shorts, youtu.be URLs', () => {
    // Instagram /reel/
    expect(
      normalizeSocialVideoUrl('https://www.instagram.com/reel/Cx9AbCdEf12/?igsh=abc'),
    ).toMatchObject({
      platform: 'instagram',
      videoId: 'Cx9AbCdEf12',
      canonicalUrl: 'https://www.instagram.com/reel/Cx9AbCdEf12/',
      cleanedUrl: 'https://www.instagram.com/reel/Cx9AbCdEf12/?igsh=abc',
      isShortLink: false,
    })

    // Instagram /<user>/reel/
    expect(
      normalizeSocialVideoUrl('«https://www.instagram.com/acme_brand/reel/Cx9AbCdEf12/?utm_source=ig»'),
    ).toMatchObject({
      platform: 'instagram',
      videoId: 'Cx9AbCdEf12',
      handle: 'acme_brand',
      canonicalUrl: 'https://www.instagram.com/reel/Cx9AbCdEf12/',
      cleanedUrl: 'https://www.instagram.com/acme_brand/reel/Cx9AbCdEf12/?utm_source=ig',
      isShortLink: false,
    })

    // Instagram /share/reel/ and /share/reels/
    expect(
      normalizeSocialVideoUrl('https://www.instagram.com/share/reel/BAJ123abcXYZ/?utm_source=share'),
    ).toMatchObject({
      platform: 'instagram',
      videoId: null,
      canonicalUrl: 'https://www.instagram.com/share/reel/BAJ123abcXYZ/',
      isShortLink: true,
    })
    expect(
      normalizeSocialVideoUrl('https://www.instagram.com/share/reels/BAJ123abcXYZ/'),
    ).toMatchObject({
      platform: 'instagram',
      videoId: null,
      canonicalUrl: 'https://www.instagram.com/share/reel/BAJ123abcXYZ/',
      isShortLink: true,
    })

    // Instagram /tv/
    expect(
      normalizeSocialVideoUrl('https://www.instagram.com/tv/Cx9TvVideo1/?hl=en'),
    ).toMatchObject({
      platform: 'instagram',
      videoId: 'Cx9TvVideo1',
      canonicalUrl: 'https://www.instagram.com/tv/Cx9TvVideo1/',
      cleanedUrl: 'https://www.instagram.com/tv/Cx9TvVideo1/?hl=en',
      isShortLink: false,
    })

    // YouTube watch?v=, shorts/, youtu.be/
    expect(
      normalizeSocialVideoUrl('\uFEFFhttps://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30s'),
    ).toMatchObject({
      platform: 'youtube',
      videoId: 'dQw4w9WgXcQ',
      canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      cleanedUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30s',
      isShortLink: false,
    })

    expect(
      normalizeSocialVideoUrl('「https://www.youtube.com/shorts/dQw4w9WgXcQ?feature=share」'),
    ).toMatchObject({
      platform: 'youtube',
      videoId: 'dQw4w9WgXcQ',
      canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      cleanedUrl: 'https://www.youtube.com/shorts/dQw4w9WgXcQ?feature=share',
      isShortLink: false,
    })

    expect(
      normalizeSocialVideoUrl('Check video: https://youtu.be/dQw4w9WgXcQ?si=share123'),
    ).toMatchObject({
      platform: 'youtube',
      videoId: 'dQw4w9WgXcQ',
      canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      cleanedUrl: 'https://youtu.be/dQw4w9WgXcQ?si=share123',
      isShortLink: true,
    })
  })
})
