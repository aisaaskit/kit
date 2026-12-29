import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ASR_MAX_AUDIO_BYTES,
  cleanAsrSegments,
  createDirectCaptionProvider,
  createOpenAICompatibleAsrProvider,
  createTranscriptExtractor,
  dedupeTranscriptSegments,
  formatTranscriptMarkdown,
  formatTranscriptPlain,
  formatTranscriptSrt,
  parseSrt,
  parseWebVtt,
} from '../transcript.js'
import { createMemoryCache, type TranscriptResult, type UsageCostEvent } from '../types.js'

describe('subtitle parsing, deduplication & formatters', () => {
  it('parses WebVTT with BOM, NOTE/STYLE blocks, tags, entities, and optional hours', () => {
    const vtt = [
      '\uFEFFWEBVTT',
      '',
      'NOTE ignore this comment',
      '',
      'STYLE',
      '::cue { color: white; }',
      '',
      '1',
      '00:00.500 --> 00:02.250 align:start',
      '<c>Hello &amp; welcome</c>',
      '',
      '00:01:02.000 --> 00:01:05.500',
      '<i>Second</i> line &quot;quoted&quot;',
    ].join('\n')

    const segments = parseWebVtt(vtt)
    expect(segments).toEqual([
      { startSeconds: 0.5, endSeconds: 2.25, text: 'Hello & welcome' },
      { startSeconds: 62, endSeconds: 65.5, text: 'Second line "quoted"' },
    ])
  })

  it('parses SRT and formats Plain / SRT / Markdown outputs cleanly', () => {
    const srt = [
      '1',
      '00:00:00,000 --> 00:00:02,500',
      'First line here.',
      '',
      '2',
      '00:00:02,500 --> 00:00:05,125',
      'Second <b>bold</b> line.',
    ].join('\r\n')

    const segments = parseSrt(srt)
    expect(segments).toEqual([
      { startSeconds: 0, endSeconds: 2.5, text: 'First line here.' },
      { startSeconds: 2.5, endSeconds: 5.125, text: 'Second bold line.' },
    ])

    expect(formatTranscriptPlain(segments)).toBe('First line here. Second bold line.')
    expect(formatTranscriptSrt(segments)).toBe(
      '1\n00:00:00,000 --> 00:00:02,500\nFirst line here.\n\n2\n00:00:02,500 --> 00:00:05,125\nSecond bold line.',
    )

    const md = formatTranscriptMarkdown(segments, {
      title: 'Demo Video',
      source: 'captions',
      language: 'en',
    })
    expect(md).toContain('# Demo Video')
    expect(md).toContain('> Source: captions | Language: en')
    expect(md).toContain('- `[00:00]` First line here.')
    expect(md).toContain('- `[00:02]` Second bold line.')
  })

  it('deduplicates repeated and rolling caption cues and cleans Whisper hallucinations', () => {
    const deduped = dedupeTranscriptSegments([
      { startSeconds: 0, endSeconds: 1, text: 'Hello world' },
      { startSeconds: 1, endSeconds: 2, text: 'Hello world' },
      { startSeconds: 2, endSeconds: 3, text: 'Hello world how are you' },
      { startSeconds: 3, endSeconds: 4, text: '   ' },
    ])
    expect(deduped).toEqual([
      { startSeconds: 0, endSeconds: 2, text: 'Hello world' },
      { startSeconds: 2, endSeconds: 3, text: 'how are you' },
    ])

    const cleaned = cleanAsrSegments([
      { start: 0, end: 2, text: ' ♪ Music ♪ ' },
      { start: 2, end: 6, text: 'This product works great.', no_speech_prob: 0.05 },
      { start: 6, end: 8, text: 'Thank you for watching!' },
      { start: 8, end: 10, text: 'Sous-titrage Société Radio-Canada' },
      { start: 10, end: 12, text: 'mumble', no_speech_prob: 0.9, avg_logprob: -1.2 },
    ])
    expect(cleaned).toEqual([
      { startSeconds: 2, endSeconds: 6, text: 'This product works great.' },
    ])
  })
})

describe('createTranscriptExtractor', () => {
  it('uses inline WebVTT directly with zero network calls and caches result', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('Should not perform any fetch for inline VTT')
    })
    const cache = createMemoryCache<TranscriptResult>({ defaultTtlSeconds: 120 })
    const extractor = createTranscriptExtractor({
      captionProviders: [createDirectCaptionProvider()],
      cache,
      fetchImpl: fetchMock,
    })

    const first = await extractor.extract({
      cacheKey: 'vid-1',
      inlineVtt: 'WEBVTT\n\n00:00:00.000 --> 00:00:03.000\nDirect inline caption text.',
      language: 'en',
    })
    expect(first.status).toBe('available')
    expect(first.source).toBe('inline')
    expect(first.text).toBe('Direct inline caption text.')
    expect(fetchMock).not.toHaveBeenCalled()

    const second = await extractor.extract({ cacheKey: 'vid-1' })
    expect(second.status).toBe('available')
    expect(second.cached).toBe(true)
    expect(second.text).toBe('Direct inline caption text.')
  })

  it('falls back to OpenAI-compatible ASR when captions fail or are missing, and emits usage cost', async () => {
    const usages: UsageCostEvent[] = []
    const audioBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === 'https://cdn.example.com/missing.vtt') {
        return new Response('not found', { status: 404 })
      }
      if (url === 'https://cdn.example.com/audio.mp4') {
        return new Response(audioBytes, {
          status: 200,
          headers: {
            'content-type': 'video/mp4',
            'content-length': String(audioBytes.byteLength),
          },
        })
      }
      if (url === 'https://openrouter.ai/api/v1/audio/transcriptions') {
        const headers = new Headers(init?.headers)
        expect(headers.get('authorization')).toBe('Bearer or_secret_asr')
        expect(init?.body).toBeInstanceOf(FormData)
        const form = init?.body as FormData
        expect(form.get('model')).toBe('openai/whisper-large-v3')
        expect(form.get('response_format')).toBe('verbose_json')
        expect(JSON.parse(String(form.get('provider')))).toEqual({
          only: ['deepinfra'],
          allow_fallbacks: false,
        })
        return new Response(
          JSON.stringify({
            language: 'english',
            duration: 30,
            usage: { seconds: 30, cost: 0.000225 },
            segments: [
              { start: 0, end: 4, text: 'This lint roller saved my couch.' },
              { start: 29, end: 30, text: 'Thank you.' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const extractor = createTranscriptExtractor({
      captionProviders: [createDirectCaptionProvider()],
      asrProviders: [
        createOpenAICompatibleAsrProvider({
          name: 'openrouter_whisper',
          apiKey: 'or_secret_asr',
          endpoint: 'https://openrouter.ai/api/v1/audio/transcriptions',
          model: 'openai/whisper-large-v3',
          providerRouting: { only: ['deepinfra'], allow_fallbacks: false },
        }),
      ],
      fetchImpl: fetchMock,
      onUsage: (u) => {
        usages.push(u)
      },
    })

    const res = await extractor.extract({
      captionUrl: 'https://cdn.example.com/missing.vtt',
      audioUrl: 'https://cdn.example.com/audio.mp4',
    })

    expect(res.status).toBe('available')
    expect(res.source).toBe('asr')
    expect(res.provider).toBe('openrouter_whisper')
    expect(res.language).toBe('english')
    expect(res.text).toBe('This lint roller saved my couch.')
    expect(res.segments).toHaveLength(1)
    expect(res.attempts).toHaveLength(2)
    expect(res.attempts[0]).toMatchObject({ provider: 'direct_captions', ok: false, httpStatus: 404 })
    expect(res.attempts[1]).toMatchObject({ provider: 'openrouter_whisper', ok: true, httpStatus: 200 })

    const asrUsage = usages.find((u) => u.provider === 'openrouter_whisper')
    expect(asrUsage).toMatchObject({
      ok: true,
      model: 'openai/whisper-large-v3',
      unit_type: 'audio_seconds',
      units: 30,
      cost_usd: 0.000225,
    })
  })

  it('follows safe 302 redirects on caption downloads and blocks unsafe redirect targets', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'https://cdn.example.com/cap-start.vtt') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://assets.example.com/final.vtt' },
        })
      }
      if (url === 'https://assets.example.com/final.vtt') {
        return new Response('WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nRedirected caption works.', {
          status: 200,
          headers: { 'content-type': 'text/vtt' },
        })
      }
      if (url === 'https://cdn.example.com/cap-ssrf.vtt') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const extractor = createTranscriptExtractor({
      captionProviders: [createDirectCaptionProvider({ allowedHosts: ['example.com'] })],
      fetchImpl: fetchMock,
    })

    const ok = await extractor.extract({ captionUrl: 'https://cdn.example.com/cap-start.vtt' })
    expect(ok.status).toBe('available')
    expect(ok.text).toBe('Redirected caption works.')

    const blocked = await extractor.extract({ captionUrl: 'https://cdn.example.com/cap-ssrf.vtt' })
    expect(blocked.status).toBe('unavailable')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('parses WebVTT minutes > 59 without hours, continues after oversized cue, and cleans data.text hallucinations', async () => {
    const hugeCue = 'A'.repeat(1200)
    let truncatedCount = 0
    const vtt = [
      'WEBVTT',
      '',
      '00:00.000 --> 00:02.000',
      hugeCue,
      '',
      '75:12.500 --> 75:15.000',
      'Cue after oversized line.',
    ].join('\n')

    const segments = parseWebVtt(vtt, {
      onTruncated: () => {
        truncatedCount += 1
      },
    })
    expect(truncatedCount).toBe(1)
    expect(segments).toHaveLength(2)
    expect(segments[0]!.text).toHaveLength(1000)
    expect(segments[1]).toEqual({
      startSeconds: 75 * 60 + 12.5,
      endSeconds: 75 * 60 + 15,
      text: 'Cue after oversized line.',
    })

    // ASR data.text fallback cleans Whisper hallucinations when cleanHallucinations is enabled
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ text: 'Thank you for watching.', duration: 5 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const extractor = createTranscriptExtractor({
      captionProviders: [],
      asrProviders: [
        createOpenAICompatibleAsrProvider({
          apiKey: 'test_asr_key',
          cleanHallucinations: true,
        }),
      ],
      fetchImpl: fetchMock,
    })
    const res = await extractor.extract({ audioBytes: new Uint8Array([1, 2, 3, 4]) })
    expect(res.status).toBe('unavailable')
    expect(res.reason).toBe('no_speech')
  })

  it('times out slow caption response bodies after headers', async () => {
    const slowBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('WEBVTT\n\n'))
      },
    })
    const fetchMock = vi.fn(async () =>
      new Response(slowBody, { status: 200, headers: { 'content-type': 'text/vtt' } }),
    )
    const extractor = createTranscriptExtractor({
      captionProviders: [createDirectCaptionProvider({ timeoutMs: 80 })],
      fetchImpl: fetchMock,
    })
    const started = Date.now()
    const res = await extractor.extract({ captionUrl: 'https://cdn.example.com/slow.vtt' })
    expect(res.status).toBe('unavailable')
    expect(res.reason).toBe('caption_timeout')
    expect(Date.now() - started).toBeLessThan(1_500)
  })

  it('defaults ASR audio limit to 12MB while allowing explicit 24MB override without extra buffer copy', async () => {
    expect(DEFAULT_ASR_MAX_AUDIO_BYTES).toBe(12 * 1024 * 1024)

    const thirteenMb = new Uint8Array(13 * 1024 * 1024)
    const defaultExtractor = createTranscriptExtractor({
      captionProviders: [],
      asrProviders: [createOpenAICompatibleAsrProvider({ apiKey: 'asr_key' })],
      fetchImpl: vi.fn(async () => new Response('{}', { status: 200 })),
    })
    const tooLarge = await defaultExtractor.extract({ audioBytes: thirteenMb })
    expect(tooLarge.status).toBe('unavailable')
    expect(tooLarge.reason).toBe('audio_too_large')

    const explicit24MbExtractor = createTranscriptExtractor({
      captionProviders: [],
      asrProviders: [
        createOpenAICompatibleAsrProvider({
          apiKey: 'asr_key',
          maxAudioBytes: 24 * 1024 * 1024,
        }),
      ],
      fetchImpl: vi.fn(async () =>
        new Response(
          JSON.stringify({
            duration: 12,
            segments: [{ start: 0, end: 3, text: 'Explicit 24MB override succeeded.' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    })
    const allowed = await explicit24MbExtractor.extract({ audioBytes: thirteenMb })
    expect(allowed.status).toBe('available')
    expect(allowed.text).toBe('Explicit 24MB override succeeded.')
  })
})
