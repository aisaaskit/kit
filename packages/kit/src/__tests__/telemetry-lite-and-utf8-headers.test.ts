import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  safeWaitUntil as rootSafeWaitUntil,
  forwardFirstPartyEvent as rootForwardFirstPartyEvent,
  isBotOrQaRequest as rootIsBotOrQaRequest,
  createUtf8StaticTextMiddleware as rootCreateUtf8StaticTextMiddleware,
  buildStaticTextUtf8HeadersFile as rootBuildStaticTextUtf8HeadersFile,
  type WaitUntilContext,
} from '../index.js'
import {
  forwardFirstPartyEvent,
  isBotOrQaRequest,
  safeWaitUntil,
  type TelemetryLiteEnv,
} from '../telemetry-lite.js'
import {
  buildStaticTextUtf8HeadersFile,
  createUtf8StaticTextMiddleware,
  ensureUtf8TextContentType,
} from '../seo.js'

describe('TK-ee2a26d463bd: @aisaaskit/kit/telemetry-lite, WaitUntilContext & SEO UTF-8 guard', () => {
  describe('1. telemetry-lite zero-dependency & raw ESM compatibility', () => {
    it('contains zero import statements in source so raw ESM workerd/Miniflare can load it standalone', () => {
      const srcPath = resolve(import.meta.dirname, '..', 'telemetry-lite.ts')
      const source = readFileSync(srcPath, 'utf8')
      expect(source).not.toMatch(/^\s*import\s+/m)
      expect(rootSafeWaitUntil).toBe(safeWaitUntil)
      expect(rootForwardFirstPartyEvent).toBe(forwardFirstPartyEvent)
      expect(rootIsBotOrQaRequest).toBe(isBotOrQaRequest)
    })
  })

  describe('2. isBotOrQaRequest(req)', () => {
    it('detects QA query params, headers, cookies, referers, and bot user-agents', () => {
      expect(isBotOrQaRequest(new Request('https://example.com/?internal=1'))).toBe(true)
      expect(isBotOrQaRequest(new Request('https://example.com/?qa=1'))).toBe(true)
      expect(isBotOrQaRequest(new Request('https://example.com/?qa=true'))).toBe(true)
      expect(isBotOrQaRequest(new Request('https://example.com/?utm_source=qa'))).toBe(true)
      expect(isBotOrQaRequest(new Request('https://example.com/?utm_source=patrol'))).toBe(true)
      expect(
        isBotOrQaRequest(new Request('https://example.com/e', { headers: { 'X-AISaaS-QA': '1' } })),
      ).toBe(true)
      expect(
        isBotOrQaRequest(new Request('https://example.com/e', { headers: { 'X-Internal-QA': '1' } })),
      ).toBe(true)
      expect(
        isBotOrQaRequest(
          new Request('https://example.com/e', { headers: { cookie: 'theme=dark; aisaas_qa=1' } }),
        ),
      ).toBe(true)
      expect(
        isBotOrQaRequest(
          new Request('https://example.com/e', {
            headers: { referer: 'https://example.com/pricing?utm_source=qa' },
          }),
        ),
      ).toBe(true)
      expect(
        isBotOrQaRequest(
          new Request('https://example.com/', {
            headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' },
          }),
        ),
      ).toBe(true)
      expect(
        isBotOrQaRequest(
          new Request('https://example.com/', {
            headers: { 'user-agent': 'Mozilla/5.0 HeadlessChrome/124.0.0.0' },
          }),
        ),
      ).toBe(true)
      expect(
        isBotOrQaRequest(new Request('https://example.com/', { headers: { 'user-agent': 'curl/8.5.0' } })),
      ).toBe(true)
    })

    it('returns false for normal human requests and null/undefined', () => {
      expect(isBotOrQaRequest(undefined)).toBe(false)
      expect(isBotOrQaRequest(null)).toBe(false)
      expect(
        isBotOrQaRequest(
          new Request('https://example.com/worksheet', {
            headers: {
              'user-agent':
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
              referer: 'https://www.google.com/',
            },
          }),
        ),
      ).toBe(false)
    })
  })

  describe('3. forwardFirstPartyEvent(env, ctx, payload, req?)', () => {
    it('supports AISAAS_DASHBOARD_TOKEN and AISAAS_API_TOKEN, attaches AbortSignal, and schedules via ctx.waitUntil', async () => {
      const calls: Array<{ url: string; init?: RequestInit }> = []
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), init })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as unknown as typeof fetch

      const scheduled: Promise<unknown>[] = []
      const ctx: WaitUntilContext = {
        waitUntil(p) {
          scheduled.push(p)
        },
      }

      const envWithApiToken: TelemetryLiteEnv = {
        AISAAS_DASHBOARD_URL: 'https://console.aisaaskit.app/',
        AISAAS_API_TOKEN: 'tok_api_123',
        AISAAS_PROJECT_ID: 'nts',
        ENVIRONMENT: 'production',
      }

      const humanReq = new Request('https://nametracingsheets.com/print', {
        headers: { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0' },
      })

      const ok = await forwardFirstPartyEvent(
        envWithApiToken,
        ctx,
        { event_name: 'sheet_printed', visitor_id: 'v_123', props: { style: 'cursive' } },
        humanReq,
        { fetchImpl: mockFetch, timeoutMs: 2500 },
      )

      expect(ok).toBe(true)
      expect(scheduled).toHaveLength(1)
      await Promise.all(scheduled)

      expect(calls).toHaveLength(1)
      expect(calls[0].url).toBe(
        'https://console.aisaaskit.app/v1/projects/nts/environments/production/events/batch',
      )
      expect((calls[0].init?.headers as Record<string, string>).authorization).toBe('Bearer tok_api_123')
      expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal)

      const parsedBody = JSON.parse(String(calls[0].init?.body)) as {
        events: Array<Record<string, unknown>>
      }
      expect(parsedBody.events).toHaveLength(1)
      expect(parsedBody.events[0]).toMatchObject({
        project_id: 'nts',
        env: 'production',
        event_name: 'sheet_printed',
        visitor_id: 'v_123',
        path: '/print',
        is_internal: false,
        traffic: 'human',
        props: { style: 'cursive' },
      })

      // Falls back to /v1/events when project_id is absent, and prefers AISAAS_DASHBOARD_TOKEN
      const ok2 = await forwardFirstPartyEvent(
        {
          AISAAS_DASHBOARD_URL: 'https://console.aisaaskit.app',
          AISAAS_DASHBOARD_TOKEN: 'tok_dash_456',
          AISAAS_API_TOKEN: 'tok_api_ignored',
        },
        undefined,
        { event_name: 'contract_exported' },
        humanReq,
        { fetchImpl: mockFetch },
      )
      expect(ok2).toBe(true)
      expect(calls).toHaveLength(2)
      expect(calls[1].url).toBe('https://console.aisaaskit.app/v1/events')
      expect((calls[1].init?.headers as Record<string, string>).authorization).toBe(
        'Bearer tok_dash_456',
      )
    })

    it('skips QA/bot requests and unconfigured envs, and swallows network errors', async () => {
      const mockFetch = vi.fn(async () => {
        throw new Error('network down')
      }) as unknown as typeof fetch

      const env: TelemetryLiteEnv = {
        AISAAS_DASHBOARD_URL: 'https://console.aisaaskit.app',
        AISAAS_API_TOKEN: 'tok_123',
        AISAAS_PROJECT_ID: 'wac',
      }

      // QA request skipped
      expect(
        await forwardFirstPartyEvent(
          env,
          undefined,
          { event_name: 'page_view' },
          new Request('https://winterarccontract.com/?internal=1'),
          { fetchImpl: mockFetch },
        ),
      ).toBe(false)
      expect(mockFetch).not.toHaveBeenCalled()

      // Missing token skipped
      expect(
        await forwardFirstPartyEvent(
          { AISAAS_DASHBOARD_URL: 'https://console.aisaaskit.app' },
          undefined,
          { event_name: 'page_view' },
          undefined,
          { fetchImpl: mockFetch },
        ),
      ).toBe(false)
      expect(mockFetch).not.toHaveBeenCalled()

      // Network error swallowed cleanly
      await expect(
        forwardFirstPartyEvent(
          env,
          undefined,
          { event_name: 'page_view' },
          new Request('https://winterarccontract.com/'),
          { fetchImpl: mockFetch },
        ),
      ).resolves.toBe(false)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })

  describe('4. WaitUntilContext & safeWaitUntil(ctx, promise)', () => {
    it('handles direct WaitUntilContext, Hono throwing executionCtx getters, and rejected promises safely', async () => {
      const queued: Promise<unknown>[] = []
      const directCtx: WaitUntilContext = {
        waitUntil(p) {
          queued.push(p)
        },
      }

      expect(safeWaitUntil(directCtx, Promise.resolve('ok'))).toBe(true)
      expect(queued).toHaveLength(1)
      await Promise.all(queued)

      // Hono-style carrier whose executionCtx getter throws in Node/Vitest
      const honoNodeCtx = {
        get executionCtx(): WaitUntilContext {
          throw new Error('This context has no ExecutionContext')
        },
      }
      expect(safeWaitUntil(honoNodeCtx, Promise.reject(new Error('boom')))).toBe(false)

      // Hono-style carrier with valid executionCtx
      const workerQueued: Promise<unknown>[] = []
      const honoWorkerCtx = {
        executionCtx: {
          waitUntil(p: Promise<unknown>) {
            workerQueued.push(p)
          },
        },
      }
      expect(safeWaitUntil(honoWorkerCtx, Promise.reject(new Error('swallowed')))).toBe(true)
      expect(workerQueued).toHaveLength(1)
      await expect(workerQueued[0]).resolves.toBeUndefined()
    })
  })

  describe('5. @aisaaskit/kit/seo UTF-8 static text middleware & _headers builder', () => {
    it('appends ; charset=utf-8 for /llms.txt, /robots.txt, and /sitemap.xml without altering other routes', async () => {
      expect(rootCreateUtf8StaticTextMiddleware).toBe(createUtf8StaticTextMiddleware)
      expect(rootBuildStaticTextUtf8HeadersFile).toBe(buildStaticTextUtf8HeadersFile)

      const mw = createUtf8StaticTextMiddleware()

      for (const [path, rawCt, expectedCt] of [
        ['/llms.txt', 'text/plain', 'text/plain; charset=utf-8'],
        ['/robots.txt', 'text/plain', 'text/plain; charset=utf-8'],
        ['/sitemap.xml', 'application/xml', 'application/xml; charset=utf-8'],
      ] as const) {
        const ctx = {
          req: { url: `https://example.com${path}`, path },
          res: new Response('hello — 中文', { headers: { 'content-type': rawCt } }),
        }
        await mw(ctx, async () => {})
        expect(ctx.res.headers.get('content-type')).toBe(expectedCt)
      }

      // Non-target binary or JSON routes remain untouched
      const apiCtx = {
        req: { url: 'https://example.com/api/data', path: '/api/data' },
        res: new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }),
      }
      await mw(apiCtx, async () => {})
      expect(apiCtx.res.headers.get('content-type')).toBe('application/json')

      // Binary image untouched by helper
      const imgRes = ensureUtf8TextContentType(
        new Response('bin', { headers: { 'content-type': 'image/png' } }),
      )
      expect(imgRes.headers.get('content-type')).toBe('image/png')
    })

    it('idempotently generates and augments public/_headers while preserving existing rules', () => {
      const fresh = buildStaticTextUtf8HeadersFile()
      expect(fresh).toContain('/llms.txt\n  Content-Type: text/plain; charset=utf-8')
      expect(fresh).toContain('/robots.txt\n  Content-Type: text/plain; charset=utf-8')
      expect(fresh).toContain('/sitemap.xml\n  Content-Type: application/xml; charset=utf-8')

      const existing = `/*\n  Strict-Transport-Security: max-age=31536000\n\n/robots.txt\n  Content-Type: text/plain; charset=utf-8\n`
      const merged = buildStaticTextUtf8HeadersFile(existing)
      expect(merged).toContain('Strict-Transport-Security: max-age=31536000')
      expect(merged).toContain('/llms.txt\n  Content-Type: text/plain; charset=utf-8')
      expect(merged).toContain('/sitemap.xml\n  Content-Type: application/xml; charset=utf-8')
      expect(merged.match(/\/robots\.txt/g)).toHaveLength(1)

      // Idempotent on second pass
      expect(buildStaticTextUtf8HeadersFile(merged)).toBe(merged)
    })
  })
})
