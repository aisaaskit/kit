import { describe, expect, it } from 'vitest'
import {
  applyEmbedHeaders,
  buildEmbedSnippet,
  createEmbedMiddleware,
  isEmbedRequest,
  relaxCspFrameAncestors,
  withEmbedResponse,
  type EmbedHonoContextLike,
} from '../embed.js'

describe('@aisaaskit/kit/embed', () => {
  it('detects ?embed=1 and ?embed=true requests across strings, URLs, and Request objects', () => {
    expect(isEmbedRequest('https://tool.example.com/checker?embed=1')).toBe(true)
    expect(isEmbedRequest('https://tool.example.com/checker?foo=bar&embed=true')).toBe(true)
    expect(isEmbedRequest('/checker?embed=1')).toBe(true)
    expect(isEmbedRequest(new URL('https://tool.example.com/checker?embed=1'))).toBe(true)
    expect(isEmbedRequest(new Request('https://tool.example.com/checker?embed=1'))).toBe(true)

    expect(isEmbedRequest('https://tool.example.com/checker')).toBe(false)
    expect(isEmbedRequest('https://tool.example.com/checker?embed=0')).toBe(false)
    expect(isEmbedRequest('https://tool.example.com/checker?embed=false')).toBe(false)
    expect(isEmbedRequest('https://tool.example.com/checker?widget=1', 'widget')).toBe(true)
  })

  it('safely relaxes CSP frame-ancestors while preserving existing directives and stripping X-Frame-Options', () => {
    expect(relaxCspFrameAncestors(null)).toBe('frame-ancestors *')
    expect(
      relaxCspFrameAncestors(
        "default-src 'self'; script-src 'self' https://cdn.example.com; frame-ancestors 'none'; object-src 'none'",
      ),
    ).toBe(
      "default-src 'self'; script-src 'self' https://cdn.example.com; frame-ancestors *; object-src 'none'",
    )
    expect(
      relaxCspFrameAncestors("default-src 'self'", "'self' https://partner.example.com"),
    ).toBe("default-src 'self'; frame-ancestors 'self' https://partner.example.com")

    const headers = new Headers({
      'Content-Type': 'text/html; charset=utf-8',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
    })
    applyEmbedHeaders(headers)

    expect(headers.get('X-Frame-Options')).toBeNull()
    expect(headers.get('X-Robots-Tag')).toBe('noindex, nofollow')
    expect(headers.get('Content-Security-Policy')).toBe("default-src 'self'; frame-ancestors *")
    expect(headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin')

    // Rejects CRLF / semicolon injection in CSP directive values
    expect(() => relaxCspFrameAncestors(null, '*; script-src *')).toThrow(/Invalid frameAncestors/i)
  })

  it('Hono-compatible createEmbedMiddleware only relaxes allowed embed paths', async () => {
    const middleware = createEmbedMiddleware({
      allowedPaths: ['/widget', '/calculator/'],
    })

    const runCase = async (url: string) => {
      const ctx: EmbedHonoContextLike = {
        req: { url, raw: new Request(url) },
        res: new Response('<html>ok</html>', {
          status: 200,
          headers: {
            'Content-Type': 'text/html',
            'X-Frame-Options': 'DENY',
            'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
          },
        }),
      }
      await middleware(ctx, async () => undefined)
      return ctx.res
    }

    // Allowed path with ?embed=1 -> relaxed + noindex
    const embedded = await runCase('https://app.example.com/calculator?embed=1')
    expect(embedded.headers.get('X-Frame-Options')).toBeNull()
    expect(embedded.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')
    expect(embedded.headers.get('Content-Security-Policy')).toBe(
      "default-src 'self'; frame-ancestors *",
    )

    // Non-embed request on allowed path -> unchanged (remains clickjacking-protected)
    const normal = await runCase('https://app.example.com/calculator')
    expect(normal.headers.get('X-Frame-Options')).toBe('DENY')
    expect(normal.headers.get('X-Robots-Tag')).toBeNull()
    expect(normal.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'")

    // Disallowed path (e.g. /billing) with ?embed=1 -> unchanged
    const blockedPath = await runCase('https://app.example.com/billing?embed=1')
    expect(blockedPath.headers.get('X-Frame-Options')).toBe('DENY')
    expect(blockedPath.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'")

    // withEmbedResponse helper
    const cloned = withEmbedResponse(normal, { frameAncestors: 'https://docs.partner.test' })
    expect(cloned.headers.get('X-Frame-Options')).toBeNull()
    expect(cloned.headers.get('Content-Security-Policy')).toBe(
      "default-src 'self'; frame-ancestors https://docs.partner.test",
    )
  })

  it('buildEmbedSnippet generates XSS-safe iframe HTML with clean UTM attribution backlink', () => {
    const snippet = buildEmbedSnippet({
      srcUrl: 'https://app.example.com/quick-check',
      title: 'Quick Check <Widget> "v1"',
      height: 620,
      brandName: 'Acme & Co',
      brandUrl: 'https://app.example.com/',
      utmSource: 'partner_blog',
    })

    expect(snippet).toContain('src="https://app.example.com/quick-check?embed=1"')
    expect(snippet).toContain('title="Quick Check &lt;Widget&gt; &quot;v1&quot;"')
    expect(snippet).toContain('height="620"')
    expect(snippet).toContain('loading="lazy"')
    expect(snippet).toContain(
      'href="https://app.example.com/?utm_source=partner_blog&amp;utm_medium=referral"',
    )
    expect(snippet).toContain('>Acme &amp; Co</a>')
    expect(snippet).toContain('rel="noopener"')

    // Rejects javascript: XSS URLs
    expect(() =>
      buildEmbedSnippet({
        srcUrl: 'javascript:alert(1)',
        title: 'Bad',
      }),
    ).toThrow(/http:\/\/ and https:\/\//i)

    expect(() =>
      buildEmbedSnippet({
        srcUrl: 'https://app.example.com/tool',
        title: 'Good',
        brandName: 'Evil',
        brandUrl: 'javascript:alert(1)',
      }),
    ).toThrow(/http:\/\/ and https:\/\//i)
  })

  it('P1-9 & P1-10: handles CSP3 comma-separated multi-policy headers, fails closed by default in createEmbedMiddleware, and validates numeric snippet dimensions', async () => {
    // P1-9: Multi-policy CSP3 header updates every policy independently
    const multiCsp =
      "default-src 'self'; frame-ancestors 'none', script-src 'self'; frame-ancestors 'self', img-src https:"
    expect(relaxCspFrameAncestors(multiCsp, 'https://partner.example.com')).toBe(
      "default-src 'self'; frame-ancestors https://partner.example.com, script-src 'self'; frame-ancestors https://partner.example.com, img-src https:; frame-ancestors https://partner.example.com",
    )

    // Rejects comma injection inside frameAncestors directive value
    expect(() => relaxCspFrameAncestors(null, '*, default-src *')).toThrow(/Invalid frameAncestors/i)

    // P1-10a: createEmbedMiddleware fails closed when allowedPaths is omitted or empty unless allowAllPaths: true
    const runWith = async (mw: ReturnType<typeof createEmbedMiddleware>, url: string) => {
      const ctx: EmbedHonoContextLike = {
        req: { url, raw: new Request(url) },
        res: new Response('<html>ok</html>', {
          status: 200,
          headers: {
            'X-Frame-Options': 'DENY',
            'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
          },
        }),
      }
      await mw(ctx, async () => undefined)
      return ctx.res
    }

    const defaultClosed = await runWith(createEmbedMiddleware(), 'https://app.example.com/billing?embed=1')
    expect(defaultClosed.headers.get('X-Frame-Options')).toBe('DENY')
    expect(defaultClosed.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'")

    const emptyAllowedClosed = await runWith(
      createEmbedMiddleware({ allowedPaths: [] }),
      'https://app.example.com/widget?embed=1',
    )
    expect(emptyAllowedClosed.headers.get('X-Frame-Options')).toBe('DENY')

    const explicitAllowAll = await runWith(
      createEmbedMiddleware({ allowAllPaths: true }),
      'https://app.example.com/any?embed=1',
    )
    expect(explicitAllowAll.headers.get('X-Frame-Options')).toBeNull()
    expect(explicitAllowAll.headers.get('Content-Security-Policy')).toBe(
      "default-src 'self'; frame-ancestors *",
    )

    // P1-10b: buildEmbedSnippet validates numeric height and width with Number.isFinite and > 0
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -50]) {
      expect(() =>
        buildEmbedSnippet({
          srcUrl: 'https://app.example.com/widget',
          title: 'Widget',
          height: bad,
        }),
      ).toThrow(/Invalid height/i)
      expect(() =>
        buildEmbedSnippet({
          srcUrl: 'https://app.example.com/widget',
          title: 'Widget',
          width: bad,
        }),
      ).toThrow(/Invalid width/i)
    }
  })
})
