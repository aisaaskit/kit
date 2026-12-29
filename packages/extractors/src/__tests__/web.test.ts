import { describe, expect, it, vi } from 'vitest'
import { assertSafePublicUrl, crawlWebPage, extractHtmlPage, SsrfBlockedError } from '../web.js'

describe('assertSafePublicUrl (SSRF guard)', () => {
  it('allows valid public http(s) URLs and public IPv4/IPv6 addresses', () => {
    expect(assertSafePublicUrl('https://example.com/path?q=1').hostname).toBe('example.com')
    expect(assertSafePublicUrl('http://sub.domain.org:80/hello').hostname).toBe('sub.domain.org')
    expect(assertSafePublicUrl('https://1.1.1.1/dns').hostname).toBe('1.1.1.1')
    expect(assertSafePublicUrl('https://[2606:4700:4700::1111]/').hostname).toBe('[2606:4700:4700::1111]')
  })

  it('blocks non-http(s), credentials, non-default ports, local/internal hostnames, private IPv4, obfuscated IPs, and private/mapped IPv6', () => {
    const blockedCases = [
      '',
      'file:///etc/passwd',
      'ftp://example.com/file',
      'javascript:alert(1)',
      'gopher://127.0.0.1:6379/_INFO',
      'https://user:pass@example.com/',
      'https://example.com:8080/',
      'http://localhost/',
      'http://localhost.localdomain/',
      'http://sub.localhost/',
      'http://printer.local/',
      'http://service.internal/',
      'http://home.arpa/',
      'http://router.home.arpa/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.goog/',
      'http://redis/',
      'http://127.0.0.1/',
      'http://127.255.0.1/',
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://172.31.255.255/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://0.0.0.0/',
      'http://100.64.0.1/',
      'http://224.0.0.1/',
      'http://2130706433/', // integer 127.0.0.1
      'http://0x7f000001/', // hex 127.0.0.1
      'http://0177.0.0.1/', // octal 127.0.0.1
      'http://127.1/', // shorthand 127.0.0.1
      'http://[::1]/',
      'http://[::]/',
      'http://[fc00::1]/',
      'http://[fd12:3456::1]/',
      'http://[fe80::1]/',
      'http://[ff02::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://[::ffff:10.0.0.1]/',
      'http://[::ffff:192.168.1.5]/',
      'http://[::ffff:0:127.0.0.1]/',
      'http://[::ffff:0:169.254.169.254]/',
      'http://[::ffff:0:1.1.1.1]/',
      'http://[64:ff9b::127.0.0.1]/',
      'http://[64:ff9b:1::1]/',
      'http://192.0.2.1/',
      'http://198.51.100.42/',
      'http://203.0.113.7/',
    ]

    for (const target of blockedCases) {
      expect(() => assertSafePublicUrl(target), `expected blocked: ${target}`).toThrow(SsrfBlockedError)
    }
  })
})

describe('crawlWebPage & extractHtmlPage', () => {
  it('follows safe redirects, extracts full HTML metadata, JSON-LD, headings, text, links, images, videos', async () => {
    const html = `<!doctype html>
<html lang="en-US">
  <head>
    <title>Acme &amp; Co — Product Page</title>
    <meta name="description" content="Best &quot;widget&quot; on earth." />
    <meta property="og:title" content="Acme Widget OG" />
    <meta property="og:image" content="/og-cover.jpg" />
    <meta property="og:video" content="https://cdn.example.com/promo.mp4" />
    <link rel="canonical" href="/products/widget" />
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Acme Widget"}</script>
    <script>console.log("ignore me")</script>
    <style>.hidden { display: none; }</style>
  </head>
  <body>
    <main>
      <h1>Acme Widget</h1>
      <h2>Key Benefits</h2>
      <p>Fast, durable, and edge-native.</p>
      <a href="/docs" rel="noopener">Read Docs</a>
      <a href="javascript:void(0)">Ignore JS</a>
      <img src="/hero.png" alt="Hero image" />
      <video poster="/poster.jpg">
        <source src="/clip.webm" type="video/webm" />
      </video>
    </main>
  </body>
</html>`

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'https://example.com/start') {
        return new Response(null, {
          status: 301,
          headers: { location: 'https://example.com/products/widget' },
        })
      }
      if (url === 'https://example.com/products/widget') {
        return new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const page = await crawlWebPage('https://example.com/start', { fetchImpl: fetchMock })
    expect(page.finalUrl).toBe('https://example.com/products/widget')
    expect(page.redirectChain).toEqual(['https://example.com/start'])
    expect(page.lang).toBe('en-US')
    expect(page.title).toBe('Acme & Co — Product Page')
    expect(page.description).toBe('Best "widget" on earth.')
    expect(page.canonical).toBe('https://example.com/products/widget')
    expect(page.openGraph).toMatchObject({ title: 'Acme Widget OG', image: '/og-cover.jpg' })
    expect(page.jsonLd).toEqual([
      { '@context': 'https://schema.org', '@type': 'Product', name: 'Acme Widget' },
    ])
    expect(page.headings).toEqual([
      { level: 1, text: 'Acme Widget' },
      { level: 2, text: 'Key Benefits' },
    ])
    expect(page.text).toContain('Fast, durable, and edge-native.')
    expect(page.text).not.toContain('ignore me')
    expect(page.links).toEqual([
      { href: 'https://example.com/docs', text: 'Read Docs', rel: 'noopener' },
    ])
    expect(page.images).toEqual([
      { src: 'https://example.com/hero.png', alt: 'Hero image' },
      { src: 'https://example.com/og-cover.jpg' },
    ])
    expect(page.videos).toEqual([
      {
        src: 'https://example.com/clip.webm',
        type: 'video/webm',
        poster: 'https://example.com/poster.jpg',
      },
      { src: 'https://cdn.example.com/promo.mp4' },
    ])
  })

  it('blocks SSRF redirect to private/metadata IP before fetching target', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'https://public.example.com/bounce') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        })
      }
      throw new Error(`SSRF target should never be fetched: ${url}`)
    })

    await expect(
      crawlWebPage('https://public.example.com/bounce', { fetchImpl: fetchMock }),
    ).rejects.toThrow(SsrfBlockedError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('enforces maxBytes limit on oversized responses', async () => {
    const hugeBody = 'a'.repeat(4096)
    const fetchMock = vi.fn(async () => new Response(hugeBody, { status: 200 }))

    await expect(
      crawlWebPage('https://example.com/big', { fetchImpl: fetchMock, maxBytes: 512 }),
    ).rejects.toThrow(/maxBytes/)
  })

  it('handles malformed JSON-LD gracefully without throwing', () => {
    const extracted = extractHtmlPage(
      '<html><head><script type="application/ld+json">{bad json</script><title>OK</title></head><body>Hi</body></html>',
      'https://example.com/',
    )
    expect(extracted.title).toBe('OK')
    expect(extracted.jsonLd).toEqual([])
  })

  it('ignores JSON-LD inside HTML comments', () => {
    const html = `<html><head>
      <!-- <script type="application/ld+json">{"@type":"FakeCommented"}</script> -->
      <script type="application/ld+json">{"@type":"RealProduct"}</script>
      <title>Comment Test</title>
    </head><body>Hi</body></html>`
    const extracted = extractHtmlPage(html, 'https://example.com/')
    expect(extracted.jsonLd).toEqual([{ '@type': 'RealProduct' }])
  })

  it('aborts slow response bodies after headers when timeoutMs elapses', async () => {
    const slowStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('<html><body>partial'))
        // Never closes -> stalls body reading
      },
    })
    const fetchMock = vi.fn(async () =>
      new Response(slowStream, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    )

    const started = Date.now()
    await expect(
      crawlWebPage('https://example.com/slow-body', { fetchImpl: fetchMock, timeoutMs: 80 }),
    ).rejects.toThrow(/timed out/i)
    expect(Date.now() - started).toBeLessThan(1_500)
  })
})
