import { describe, expect, it, vi } from 'vitest'
import {
  createCommentExtractor,
  createScrapeCreatorsCommentProvider,
  exportCommentsToCsv,
  exportCommentsToJson,
  exportCommentsToMarkdown,
  isLikelySpamComment,
  type CommentProvider,
} from '../comments.js'
import type { CommentItem, UsageCostEvent } from '../types.js'

describe('createCommentExtractor', () => {
  it('paginates across cursors, respects minIntervalMs, deduplicates, filters spam, and falls back on page 1 error', async () => {
    const sleepCalls: number[] = []
    const usages: UsageCostEvent[] = []

    const failingPrimary: CommentProvider = {
      name: 'primary_down',
      async fetchPage() {
        throw new Error('Upstream 503')
      },
    }

    const pages = new Map<string, { comments: CommentItem[]; nextCursor: string | null; hasMore: boolean }>([
      [
        'start',
        {
          comments: [
            { id: '1', text: 'Does this fit a 2024 model?', authorHandle: 'buyer1', likes: 12, replies: 1 },
            { id: '1', text: 'Does this fit a 2024 model?', authorHandle: 'buyer1', likes: 12, replies: 1 }, // dup ID
            { id: '2', text: '   ', authorHandle: 'empty', likes: 0, replies: 0 }, // empty
            { id: '3', text: 'DM me for guaranteed profit in crypto!', authorHandle: 'bot99', likes: 0, replies: 0 }, // spam
          ],
          nextCursor: 'cursor-2',
          hasMore: true,
        },
      ],
      [
        'cursor-2',
        {
          comments: [
            { id: '4', text: 'Does this fit a 2024 model?', authorHandle: 'buyer1', likes: 12, replies: 1 }, // dup text+author
            { id: '5', text: 'Shipped fast and works great!', authorHandle: 'buyer2', likes: 5, replies: 0 },
          ],
          nextCursor: 'cursor-2', // stuck cursor -> loop guard must stop!
          hasMore: true,
        },
      ],
    ])

    const fallbackProvider: CommentProvider = {
      name: 'mock_comments',
      async fetchPage(req) {
        const key = req.cursor ? String(req.cursor) : 'start'
        const p = pages.get(key) ?? { comments: [], nextCursor: null, hasMore: false }
        return { ...p, total: 100, httpStatus: 200, costUsd: 0.002 }
      },
    }

    const extractor = createCommentExtractor({
      providers: [failingPrimary, fallbackProvider],
      maxPages: 5,
      maxComments: 50,
      minIntervalMs: 100,
      filterSpam: true,
      sleepImpl: async (ms) => {
        sleepCalls.push(ms)
      },
      onUsage: (u) => {
        usages.push(u)
      },
    })

    const res = await extractor.extract('https://www.tiktok.com/@shopdemo/video/7493123456789012345')
    expect(res.ok).toBe(true)
    expect(res.provider).toBe('mock_comments')
    expect(res.pagesFetched).toBe(2)
    expect(res.hasMore).toBe(false) // stuck cursor stopped pagination
    expect(res.comments.map((c) => c.id)).toEqual(['1', '5'])
    expect(res.filteredCount).toBe(2) // empty + spam
    expect(res.dedupedCount).toBe(2) // dup ID + dup text
    expect(sleepCalls.length).toBe(1)
    expect(sleepCalls[0]).toBeGreaterThan(0)
    expect(usages).toHaveLength(3) // 1 failed primary + 2 fallback pages
  })

  it('normalizes ScrapeCreators TikTok comments response shape', async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = new URL(String(url))
      expect(parsed.pathname).toBe('/v1/tiktok/video/comments')
      expect(parsed.searchParams.get('url')).toBe('https://www.tiktok.com/@i/video/7493123456789012345')
      expect(new Headers(init?.headers).get('x-api-key')).toBe('sc_cmt_key')
      return new Response(
        JSON.stringify({
          comments: [
            {
              cid: '7499000000000000001',
              text: 'Love this shade!',
              digg_count: 14,
              reply_comment_total: 2,
              create_time: 1730000000,
              user: { unique_id: 'alice', nickname: 'Alice' },
            },
          ],
          cursor: 50,
          has_more: 0,
          total: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const extractor = createCommentExtractor({
      providers: [createScrapeCreatorsCommentProvider({ apiKey: 'sc_cmt_key' })],
      fetchImpl: fetchMock,
    })

    const res = await extractor.extract('https://www.tiktok.com/@shopdemo/video/7493123456789012345')
    expect(res.ok).toBe(true)
    expect(res.comments).toHaveLength(1)
    expect(res.comments[0]).toMatchObject({
      id: '7499000000000000001',
      text: 'Love this shade!',
      authorHandle: 'alice',
      authorName: 'Alice',
      likes: 14,
      replies: 2,
    })
  })
})

describe('comment exporters & spam detector', () => {
  it('protects CSV against RFC 4180 special chars and spreadsheet formula injection', () => {
    const comments: CommentItem[] = [
      {
        id: '1',
        authorHandle: '=HYPERLINK("http://evil.test","click")',
        authorName: 'Bob, "The" Builder',
        text: '=CMD|\' /C calc\'!A0',
        likes: 10,
        replies: 2,
        createdAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: '2',
        authorHandle: '@admin',
        authorName: '+1234567',
        text: '-2+3\nmultiline, "quoted"',
        likes: 0,
        replies: 0,
      },
      {
        id: '3',
        authorHandle: 'normal_user',
        authorName: 'Normal',
        text: '  =SUM(A1:A10)',
        likes: 3,
        replies: 1,
      },
    ]

    const csv = exportCommentsToCsv(comments)
    const lines = csv.split('\r\n')
    expect(lines[0]).toBe('id,authorHandle,authorName,text,likes,replies,createdAt')
    // Formula cells are prefixed with single quote and RFC-4180 escaped
    expect(lines[1]).toContain(`"'=HYPERLINK(""http://evil.test"",""click"")"`)
    expect(lines[1]).toContain(`"Bob, ""The"" Builder"`)
    expect(lines[1]).toContain(`'=CMD|' /C calc'!A0`)
    // Leading @, +, -, and leading-space = are all neutralized
    expect(csv).toContain(`'@admin`)
    expect(csv).toContain(`'+1234567`)
    expect(csv).toContain(`"'-2+3\nmultiline, ""quoted"""`)
    expect(csv).toContain(`'  =SUM(A1:A10)`)
  })

  it('exports JSON and Markdown cleanly and detects obvious spam', () => {
    const comments: CommentItem[] = [
      {
        id: 'c1',
        authorHandle: 'jane',
        text: 'Great video | very clear!',
        likes: 42,
        replies: 3,
        createdAt: '2026-12-20T12:00:00.000Z',
      },
    ]

    const json = JSON.parse(exportCommentsToJson(comments, { metadata: { videoId: 'v1' } }))
    expect(json.count).toBe(1)
    expect(json.metadata).toEqual({ videoId: 'v1' })
    expect(json.comments[0].id).toBe('c1')

    const md = exportCommentsToMarkdown(comments, { title: 'Video Comments' })
    expect(md).toContain('# Video Comments')
    expect(md).toContain('| @jane | Great video \\| very clear! | 42 | 3 | 2026-12-20 |')

    expect(isLikelySpamComment({ id: 's1', text: 'WhatsApp me for crypto signals', likes: 0, replies: 0 })).toBe(true)
    expect(isLikelySpamComment({ id: 's2', text: '@a @b @c', likes: 0, replies: 0 })).toBe(true)
    expect(
      isLikelySpamComment({
        id: 's3',
        text: 'Buy now https://s1.example/a https://s2.example/b https://s3.example/c',
        likes: 0,
        replies: 0,
      }),
    ).toBe(true)
    expect(
      isLikelySpamComment({
        id: 'ok2',
        text: 'Compare https://a.example/1 and https://b.example/2',
        likes: 1,
        replies: 0,
      }),
    ).toBe(false)
    expect(isLikelySpamComment({ id: 'ok', text: 'Where can I buy this?', likes: 1, replies: 0 })).toBe(false)
  })
})
