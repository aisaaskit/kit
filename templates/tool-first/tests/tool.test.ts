import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { analyzeTool } from '../server/actions/analyzeTool.js'
import { enrichHtmlForRoute, isKnownAppRoute } from '../server/index.js'
import { runAnalysis } from '../server/services/analyzer.js'
import { PRERENDER_ROUTES, render } from '../web/src/entry-server.js'
import { DEFAULT_INDEXABLE_ROBOTS } from '@aisaaskit/kit/seo'
import { classifyTraffic } from '@aisaaskit/kit/tracking'

const here = fileURLToPath(new URL('.', import.meta.url))
const indexHtml = readFileSync(resolve(here, '..', 'index.html'), 'utf8')

describe('{{APP_SLUG}} core tool & isomorphic React SSR', () => {
  it('scores structured content deterministically', () => {
    const res = runAnalysis(
      {
        input: '# Heading\nThis sample page provides clear details and links to https://example.com for instant verification.',
        mode: 'quick',
      },
      'op-test-001',
    )
    expect(res.score).toBeGreaterThanOrEqual(70)
    expect(res.operation_id).toBe('op-test-001')
  })

  it('executes analyzeTool through @aisaaskit/core defineAction contract', async () => {
    const res = await analyzeTool.execute(
      { requestId: 'req-test-001', operationId: 'op-test-002' },
      {
        input: '# Heading\nThis sample page provides clear details and links to https://example.com for instant verification.',
        mode: 'quick',
      },
    )
    expect(res.ok).toBe(true)
    expect(res.terminal).toBe('done')
    expect(res.data.score).toBeGreaterThanOrEqual(70)
    expect(res.data.operation_id).toBe('op-test-002')
  })

  it('isolates utm_source=qa traffic as internal', () => {
    const req = new Request('https://example.com/e?utm_source=qa', { method: 'POST' })
    const res = classifyTraffic(req, {
      event_name: 'tool_started',
      visitor_id: 'user-123',
      path: '/',
      props: {},
    })
    expect(res.is_internal).toBe(true)
    expect(res.traffic).toBe('internal')
  })

  it('prerenders isomorphic React SSR for /, /pricing, /about, /privacy, /terms, and /refund-policy with max-image-preview:large and >= 80 SSR words', () => {
    expect(PRERENDER_ROUTES).toContain('/refund-policy')
    for (const path of ['/', '/pricing', '/about', '/privacy', '/terms', '/refund-policy']) {
      expect(isKnownAppRoute(path)).toBe(true)
      const ssrHtml = render(path)
      expect(ssrHtml).not.toContain('ssr-shell')
      const html = enrichHtmlForRoute(indexHtml, path, false, ssrHtml)
      expect(html).toContain(`<meta name="robots" content="${DEFAULT_INDEXABLE_ROBOTS}" />`)
      expect(html).toContain('max-image-preview:large')
      expect(html).toContain(`<link rel="canonical" href="https://{{DOMAIN}}${path}" />`)
      expect(html).toMatch(/<h1\b[^>]*>/)
      expect(html).toContain('href="/refund-policy"')
      const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(html)
      expect(titleMatch).not.toBeNull()
      expect((titleMatch?.[1] ?? '').length).toBeLessThanOrEqual(60)
      const visibleText = html
        .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      expect(visibleText).not.toMatch(/\bundefined\b/)
      expect(visibleText.split(/\s+/).filter(Boolean).length).toBeGreaterThanOrEqual(80)
    }

    expect(isKnownAppRoute('/unknown-route')).toBe(false)
    const notFoundHtml = enrichHtmlForRoute(indexHtml, '/unknown-route', false, render('/unknown-route'))
    expect(notFoundHtml).toContain('<meta name="robots" content="noindex, nofollow" />')
    expect(notFoundHtml).toMatch(/<h1\b[^>]*>Page Not Found<\/h1>/)
  })
})
