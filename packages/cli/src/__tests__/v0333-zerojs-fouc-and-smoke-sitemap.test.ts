import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { captureZeroJsPageAudit } from '../services/project/qa/index.js'

const servers: Array<ReturnType<typeof createServer>> = []

async function startTestServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string }> {
  const srv = createServer(handler)
  servers.push(srv)
  await new Promise<void>((resolvePromise) => srv.listen(0, '127.0.0.1', resolvePromise))
  const addr = srv.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server')
  return { url: `http://127.0.0.1:${addr.port}` }
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()
    if (srv) {
      await new Promise<void>((resolvePromise) => srv.close(() => resolvePromise()))
    }
  }
})

describe('v0.3.33 regression: visual.zero_js_fouc stylesheet load, ResponsivePicture inline styles, qa smoke sitemap_image_count', () => {
  it('captureZeroJsPageAudit waits for load state (stylesheets) before evaluating zero-JS layout', async () => {
    const callOrder: string[] = []
    let stylesheetsLoaded = false

    const mockPage = {
      on: () => {},
      goto: async (_url: string, opts?: Record<string, unknown>) => {
        callOrder.push(`goto:${String(opts?.waitUntil ?? '')}`)
        if (opts?.waitUntil === 'load') {
          stylesheetsLoaded = true
        }
        return { status: () => 200 }
      },
      waitForLoadState: async (state: string) => {
        callOrder.push(`waitForLoadState:${state}`)
        if (state === 'load') {
          stylesheetsLoaded = true
        }
      },
      evaluate: async <T = unknown>() => {
        callOrder.push(`evaluate:loaded=${stylesheetsLoaded}`)
        return {
          viewportWidth: 1280,
          viewportHeight: 800,
          documentScrollWidth: stylesheetsLoaded ? 1280 : 1392,
          documentClientWidth: 1280,
          hasStylesheets: true,
          headerExists: true,
          headerHeight: 56,
          headerOverflowPx: 0,
          rawTextLength: 240,
          styledElementCount: stylesheetsLoaded ? 12 : 0,
          hasSsrShell: true,
        } as T
      },
      screenshot: async () => {},
    }

    const mockBrowser = {
      newContext: async () => ({
        route: async () => {},
        newPage: async () => mockPage,
        close: async () => {},
      }),
      close: async () => {},
    }

    const finding = await captureZeroJsPageAudit({
      browser: mockBrowser,
      pageUrlStr: 'https://example-sandbox.example-account.workers.dev/',
      targetOrigin: 'https://example-sandbox.example-account.workers.dev',
      path: '/',
      viewport: { width: 1280, height: 800 },
    })

    expect(finding).not.toBeNull()
    expect(finding?.id).toBe('visual.zero_js_fouc')
    expect(finding?.passed).toBe(true)
    expect(stylesheetsLoaded).toBe(true)
    expect(callOrder.some((c) => c === 'waitForLoadState:load' || c === 'goto:load')).toBe(true)
  })

  it('template ResponsivePicture.tsx sets inline maxWidth/height on <img> and resets horizontal margin on <figure>', () => {
    const repoRoot = resolve(import.meta.dirname, '..', '..', '..', '..')
    for (const templateName of ['tool-first', 'game-portal']) {
      const picPath = resolve(repoRoot, 'templates', templateName, 'web', 'src', 'components', 'ResponsivePicture.tsx')
      const src = readFileSync(picPath, 'utf8')
      expect(src).toMatch(/style=\{\{[^}]*maxWidth:\s*['"]100%['"][^}]*height:\s*['"]auto['"][^}]*\}\}/)
      expect(src).toMatch(/<figure[^>]*style=\{\{[^}]*(?:margin:\s*0|marginInline:\s*0)[^}]*\}\}/)
    }
  })

  it('qa smoke aligns smoke.image_sitemap_and_hreflang sitemap_image_count with qa seo across multiple pages (fetching sitemap once)', async () => {
    let sitemapFetchCount = 0
    const fillerWords = Array.from({ length: 90 }, (_, i) => `word${i}`).join(' ')
    const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url>
    <loc>http://127.0.0.1/</loc>
    <image:image><image:loc>http://127.0.0.1/images/og-raw.webp</image:loc></image:image>
  </url>
  <url>
    <loc>http://127.0.0.1/pricing</loc>
    <image:image><image:loc>http://127.0.0.1/images/pricing.webp</image:loc></image:image>
  </url>
</urlset>`

    const live = await startTestServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('User-agent: *\nAllow: /\n')
        return
      }
      if (path === '/llms.txt') {
        res.writeHead(200, { 'content-type': 'text/markdown' })
        res.end('# Tool\n\n> Fast online utility.\n')
        return
      }
      if (path === '/sitemap.xml') {
        sitemapFetchCount++
        res.writeHead(200, { 'content-type': 'application/xml' })
        res.end(sitemapXml)
        return
      }
      if (path === '/favicon.ico') {
        res.writeHead(200, { 'content-type': 'image/x-icon' })
        res.end('ico')
        return
      }
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(
        `<!doctype html><html><head><title>Tool ${path} — Fast Utility</title><link rel="canonical" href="http://127.0.0.1${path}" /><link rel="icon" href="/favicon.ico" /><meta name="robots" content="index, follow, max-image-preview:large" /><meta property="og:image" content="http://127.0.0.1/og.png" /><meta property="og:image:width" content="1200" /><meta property="og:image:height" content="630" /><meta name="twitter:image" content="http://127.0.0.1/og.png" /></head><body><h1>Tool ${path}</h1><p class="answer-capsule">Short answer: works offline.</p><p>${fillerWords}</p></body></html>`,
      )
    })

    const smokeRes = await runCli(['project', 'qa', 'smoke', '--url', `${live.url}/`, '--paths', '/,/pricing', '--json'])
    expect(smokeRes.exitCode).toBe(EXIT_CODES.OK)
    const smokeParsed = JSON.parse(smokeRes.stdout) as {
      ok: boolean
      data: {
        pages: Array<{
          path: string
          checks: Array<{ id: string; details?: Record<string, unknown> }>
        }>
      }
    }
    expect(smokeParsed.ok).toBe(true)
    expect(sitemapFetchCount).toBe(1)
    for (const page of smokeParsed.data.pages) {
      const imgCheck = page.checks.find((c) => c.id === 'smoke.image_sitemap_and_hreflang')
      expect(imgCheck?.details?.sitemap_image_count).toBe(2)
    }

    const seoRes = await runCli(['project', 'qa', 'seo', '--url', `${live.url}/`, '--json'])
    expect(seoRes.exitCode).toBe(EXIT_CODES.OK)
    const seoParsed = JSON.parse(seoRes.stdout) as {
      ok: boolean
      data: {
        checks: Array<{ id: string; details?: Record<string, unknown> }>
      }
    }
    const seoImgCheck = seoParsed.data.checks.find((c) => c.id === 'smoke.image_sitemap_and_hreflang')
    expect(seoImgCheck?.details?.sitemap_image_count).toBe(2)
  })
})
