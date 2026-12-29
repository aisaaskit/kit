import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import gamesCatalog from '../content/games.json'
import { app, enrichPortalHtml, isKnownPortalRoute } from '../server/index.js'
import { HOME_FAQS } from '../web/src/data/home.js'
import { render } from '../web/src/entry-server.js'
import {
  attachPortalGameIframe,
  bindPortalGameLifecycle,
  buildPortalAdSnippet,
} from '../web/src/lib/game-sdk.js'
import {
  DEFAULT_INDEXABLE_ROBOTS,
  getPlayNextGames,
  normalizePortalRobots,
  resolveTargetEnv,
  type PortalCatalog,
} from '../web/src/lib/portal.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const indexHtml = readFileSync(resolve(here, '..', 'index.html'), 'utf8')
const catalog = gamesCatalog as PortalCatalog

function extractJsonLdTypes(html: string): string[] {
  const types: string[] = []
  const re = /<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(html)) !== null) {
    const parsed = JSON.parse(match[1]) as { '@type'?: string }
    if (parsed['@type']) types.push(parsed['@type'])
  }
  return types
}

const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&#x27;': "'",
  '&#39;': "'",
  '&apos;': "'",
  '&quot;': '"',
  '&lt;': '<',
  '&gt;': '>',
}

/** First <h1> text with React SSR text-boundary comments (`<!-- -->`), tags removed, and HTML entities decoded. */
function h1Text(html: string): string | null {
  const match = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)
  if (!match) return null
  return match[1]
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(
      /&(?:amp|#x27|#39|apos|quot|lt|gt);/gi,
      (entity) => HTML_ENTITIES[entity.toLowerCase()] ?? entity,
    )
    .replace(/\s+/g, ' ')
    .trim()
}

describe('{{APP_SLUG}} game-portal server & SEO', () => {
  it('enriches play page as noindex, follow in production with isomorphic React SSR', () => {
    const html = enrichPortalHtml(
      indexHtml,
      '/games/water-sort-alchemy/play/',
      false,
      render('/games/water-sort-alchemy/play/'),
    )
    expect(html).toContain('<meta name="robots" content="noindex, follow" />')
    expect(html).toContain('<link rel="canonical" href="https://{{DOMAIN}}/games/water-sort-alchemy/play/" />')
    expect(h1Text(html)).toBe('Play Water Sort Alchemy')
    expect(html).not.toContain('ssr-shell')
  })

  it('enriches guide, solver, home, and about routes with canonical URLs, JSON-LD, and isomorphic React SSR', () => {
    const guideHtml = enrichPortalHtml(
      indexHtml,
      '/games/water-sort-alchemy/',
      false,
      render('/games/water-sort-alchemy/'),
    )
    expect(guideHtml).toContain(
      '<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />',
    )
    expect(guideHtml).toContain('<link rel="canonical" href="https://{{DOMAIN}}/games/water-sort-alchemy/" />')
    expect(guideHtml).toContain('<meta property="og:url" content="https://{{DOMAIN}}/games/water-sort-alchemy/" />')
    expect(guideHtml).toContain('<meta property="og:title" content="Water Sort Alchemy — Guide &amp; Play | {{APP_NAME}}" />')
    expect(guideHtml).toContain('<meta name="twitter:title" content="Water Sort Alchemy — Guide &amp; Play | {{APP_NAME}}" />')
    expect(guideHtml).toContain(
      '<meta property="og:description" content="Pour elemental potions between glass flasks until every tube holds a single pure color." />',
    )
    expect(guideHtml).toContain(
      '<meta name="twitter:description" content="Pour elemental potions between glass flasks until every tube holds a single pure color." />',
    )
    expect(extractJsonLdTypes(guideHtml)).toEqual(['VideoGame', 'FAQPage', 'BreadcrumbList'])

    const solverHtml = enrichPortalHtml(
      indexHtml,
      '/tools/water-sort-solver/',
      false,
      render('/tools/water-sort-solver/'),
    )
    expect(solverHtml).toContain(
      '<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />',
    )
    expect(solverHtml).toContain('<link rel="canonical" href="https://{{DOMAIN}}/tools/water-sort-solver/" />')
    expect(extractJsonLdTypes(solverHtml)).toEqual([
      'WebApplication',
      'HowTo',
      'FAQPage',
      'BreadcrumbList',
    ])

    const homeHtml = enrichPortalHtml(indexHtml, '/', false, render('/'))
    expect(homeHtml).toContain(
      '<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />',
    )
    expect(homeHtml).toMatch(/<section\b[^>]*id="faq"/)
    expect(homeHtml).toContain(HOME_FAQS[0].question)
    expect(extractJsonLdTypes(homeHtml)).toEqual(['FAQPage'])

    const aboutHtml = enrichPortalHtml(indexHtml, '/about/', false, render('/about/'))
    expect(aboutHtml).toContain(
      '<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />',
    )
    expect(aboutHtml).toContain('<link rel="canonical" href="https://{{DOMAIN}}/about/" />')
    expect(h1Text(aboutHtml)).toBe(`About ${catalog.site_name}`)
  })

  it('renders >= 75 visible SSR words and valid SEO head on all trust/info routes', () => {
    const infoRoutes = [
      { path: '/about/', canonical: 'https://{{DOMAIN}}/about/', h1: `About ${catalog.site_name}` },
      { path: '/privacy/', canonical: 'https://{{DOMAIN}}/privacy/', h1: 'Privacy Policy' },
      { path: '/terms/', canonical: 'https://{{DOMAIN}}/terms/', h1: 'Terms of Service' },
      { path: '/contact/', canonical: 'https://{{DOMAIN}}/contact/', h1: 'Contact' },
    ]

    for (const route of infoRoutes) {
      const html = enrichPortalHtml(indexHtml, route.path, false, render(route.path))
      expect(html).toContain(`<link rel="canonical" href="${route.canonical}" />`)
      expect(h1Text(html)).toBe(route.h1)
      expect(html).toContain('rel="icon"')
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
      expect(visibleText.split(/\s+/).filter(Boolean).length).toBeGreaterThanOrEqual(75)
    }
  })

  it('marks unknown routes as noindex, nofollow and returns HTTP 404 without ETag', async () => {
    expect(isKnownPortalRoute('/does-not-exist')).toBe(false)
    expect(isKnownPortalRoute('/games/missing-game')).toBe(false)

    const unknownHtml = enrichPortalHtml(
      indexHtml,
      '/does-not-exist',
      false,
      render('/does-not-exist'),
    )
    expect(unknownHtml).toContain('<meta name="robots" content="noindex, nofollow" />')
    expect(h1Text(unknownHtml)).toBe('Page Not Found')

    const res = await app.request(
      'https://example.test/does-not-exist',
      { method: 'GET' },
      {
        ENVIRONMENT: 'production',
        ROBOTS_NOINDEX: 'false',
        ASSETS: {
          async fetch() {
            return new Response(indexHtml, {
              status: 200,
              headers: {
                'content-type': 'text/html; charset=utf-8',
                etag: '"stale-etag"',
              },
            })
          },
        },
      },
    )
    expect(res.status).toBe(404)
    expect(res.headers.get('etag')).toBeNull()
    expect(res.headers.get('strict-transport-security')).toContain('max-age=31536000')
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow')
  })

  it('serves /api/health with ok: true', async () => {
    const res = await app.request('https://example.test/api/health', {}, { ENVIRONMENT: 'local' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; service: string; env: string }
    expect(body.ok).toBe(true)
    expect(body.service).toBe('{{APP_SLUG}}')
    expect(body.env).toBe('local')
  })

  it('isolates QA traffic on POST /e as internal', async () => {
    const recorded: unknown[][] = []
    const stubDb = {
      prepare() {
        return {
          bind(...values: unknown[]) {
            return {
              bind() {
                return this
              },
              async run() {
                recorded.push(values)
                return { success: true }
              },
            }
          },
          async run() {
            return { success: true }
          },
        }
      },
      async batch(statements: Array<{ run(): Promise<unknown> }>) {
        for (const stmt of statements) await stmt.run()
        return []
      },
    }

    const res = await app.request(
      'https://example.test/e?utm_source=qa',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aisaas-qa': '1',
        },
        body: JSON.stringify({
          events: [
            {
              event_id: 'evt-qa-001',
              event_name: 'game_loaded',
              visitor_id: 'v_qa_visitor_01',
              path: '/games/water-sort-alchemy/play/',
              props: {
                game_slug: 'water-sort-alchemy',
                game_version: '1.2.0',
                load_ms: 42,
              },
            },
          ],
        }),
      },
      { ENVIRONMENT: 'sandbox', DB: stubDb },
    )
    expect(res.status).toBe(200)
    const payload = (await res.json()) as { ok: boolean; accepted?: number }
    expect(payload.ok).toBe(true)
    expect(recorded.length).toBeGreaterThanOrEqual(1)
    expect(recorded[0]).toContain('internal')
    expect(recorded[0]).toContain(1)
  })

  it('normalizes legacy bare index, follow robots directives without weakening noindex tiers', () => {
    expect(normalizePortalRobots('index, follow', 'production', 'indexable')).toBe(
      DEFAULT_INDEXABLE_ROBOTS,
    )
    expect(normalizePortalRobots(DEFAULT_INDEXABLE_ROBOTS, 'production', 'indexable')).toBe(
      DEFAULT_INDEXABLE_ROBOTS,
    )
    expect(normalizePortalRobots('noindex, follow', 'production', 'thin_play')).toBe(
      'noindex, follow',
    )
    expect(normalizePortalRobots('noindex, follow', 'production', 'business_noindex')).toBe(
      'noindex, follow',
    )
    expect(normalizePortalRobots('index, follow', 'sandbox', 'indexable')).toBe('noindex, nofollow')
  })

  it('resolves non-archived Play Next recommendations via getPlayNextGames', () => {
    const next = getPlayNextGames(catalog, 'water-sort-alchemy')
    const slugs = next.map((g) => g.slug)
    expect(slugs.length).toBeGreaterThanOrEqual(2)
    expect(slugs).toEqual(expect.arrayContaining(['rune-blocks', 'potion-2048']))
    expect(slugs).not.toContain('water-sort-alchemy')
    expect(next.every((g) => !g.archived && Boolean(g.slug))).toBe(true)
    expect(getPlayNextGames(catalog, 'unknown-game')).toEqual([])
  })

  it('defaults resolveTargetEnv unknown/empty environment safely to local and wires @aisaaskit/game-sdk ads & iframe host', () => {
    expect(resolveTargetEnv('')).toBe('local')
    expect(resolveTargetEnv('staging')).toBe('local')
    expect(resolveTargetEnv('local')).toBe('local')
    expect(resolveTargetEnv('sandbox')).toBe('sandbox')
    expect(resolveTargetEnv('production')).toBe('production')

    const prevEnv = process.env.ENVIRONMENT
    const prevAisaasEnv = process.env.AISAAS_ENV
    const prevNoindex = process.env.ROBOTS_NOINDEX
    try {
      delete process.env.ENVIRONMENT
      delete process.env.AISAAS_ENV
      delete process.env.ROBOTS_NOINDEX
      expect(resolveTargetEnv()).toBe('local')
    } finally {
      if (prevEnv !== undefined) process.env.ENVIRONMENT = prevEnv
      if (prevAisaasEnv !== undefined) process.env.AISAAS_ENV = prevAisaasEnv
      if (prevNoindex !== undefined) process.env.ROBOTS_NOINDEX = prevNoindex
    }

    const normalAd = buildPortalAdSnippet(catalog, catalog.games[0], {
      publisherId: 'ca-pub-1234567890',
    })
    expect(normalAd.enabled).toBe(true)
    expect(normalAd.provider).toBe('h5_ads')

    const kidsAd = buildPortalAdSnippet(catalog, { kids: true })
    expect(kidsAd.enabled).toBe(false)
    expect(kidsAd.reason).toBe('kids_or_school_page_zero_ads')

    const qaAd = buildPortalAdSnippet(catalog, catalog.games[0], { isQaTraffic: true })
    expect(qaAd.enabled).toBe(false)

    const lifecycle = bindPortalGameLifecycle({}, { env: {} })
    expect(lifecycle.bridge.host).toBe('headless')
    lifecycle.unbind()

    const host = attachPortalGameIframe({
      iframe: { contentWindow: null },
      allowedOrigins: ['https://games.example.test'],
    })
    expect(host.allowedOrigins).toEqual(['https://games.example.test'])
    host.dispose()
  })
})
