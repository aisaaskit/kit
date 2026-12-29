import { Hono } from 'hono'
import type { ServiceBindingFetcher } from '@aisaaskit/kit/analytics'
import { createUtf8StaticTextMiddleware } from '@aisaaskit/kit/seo'
import { createCollectHandler } from '@aisaaskit/kit/tracking'
import gamesCatalog from '../content/games.json'
import { tracking } from '../shared/tracking.js'
import { HOME_FAQS } from '../web/src/data/home.js'
import {
  DEFAULT_INDEXABLE_ROBOTS,
  buildFaqPageJsonLd,
  buildGuideJsonLdBundle,
  buildGuidePageMeta,
  buildPageHeadMeta,
  buildPlayPageMeta,
  buildSolverJsonLdBundle,
  buildSolverPageMeta,
  type InfoSection,
  type PageHeadMeta,
  type PortalCatalog,
  type TargetEnv,
} from '../web/src/lib/portal.js'

interface Statement {
  bind(...values: unknown[]): Statement
  run(): Promise<unknown>
}

export interface EnvBindings {
  ENVIRONMENT?: string
  ROBOTS_NOINDEX?: string
  AISAAS_PROJECT_ID?: string
  AISAAS_DASHBOARD_URL?: string
  AISAAS_DASHBOARD_TOKEN?: string
  DASHBOARD_API_TOKEN?: string
  DASHBOARD?: ServiceBindingFetcher
  DB?: {
    prepare(query: string): Statement
    batch?(statements: Statement[]): Promise<unknown>
  }
  ASSETS?: {
    fetch(request: Request): Promise<Response>
  }
}

const catalog = gamesCatalog as PortalCatalog

const DEFAULT_HTML_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')

const INFO_ROUTE_SPECS: Record<
  InfoSection,
  { heading: string; title: string; description: string; paragraphs: readonly string[] }
> = {
  about: {
    heading: `About ${catalog.site_name}`,
    title: 'About',
    description: `Learn how ${catalog.site_name} pairs instant browser puzzle games with zero-CLS strategy guides and step-by-step solvers.`,
    paragraphs: [
      `${catalog.site_name} is an independent browser arcade built around instant-play puzzle games, clear strategy guides, and step-by-step deduction solvers. Every game launches directly in your desktop or mobile browser with zero downloads, zero login wall, and stable layouts designed to prevent unexpected visual shifts while you play.`,
      `Each title in our catalog pairs hands-on gameplay with concise rule summaries, practical heuristics, and companion solver tools so players can learn patterns at their own pace. Whether you want a quick five-minute logic break or deeper mastery of sorting, merging, and block-placement mechanics, you can move smoothly between guides, solvers, and live play.`,
    ],
  },
  privacy: {
    heading: 'Privacy Policy',
    title: 'Privacy Policy',
    description: `Privacy policy and first-party telemetry commitments for ${catalog.site_name}.`,
    paragraphs: [
      `${catalog.site_name} is designed around privacy-first browser gameplay without forced account registration or invasive cross-site behavioral tracking. You can open every puzzle game, strategy guide, and interactive solver immediately without submitting personal details, email addresses, or payment information.`,
      `We collect minimal first-party gameplay telemetry—such as page views, game load timing, and session progression—to keep games fast, diagnose rendering bugs, and improve solver accuracy. Any locally saved preferences or puzzle progress remain in your own browser storage and can be cleared whenever you choose through standard browser controls.`,
    ],
  },
  terms: {
    heading: 'Terms of Service',
    title: 'Terms of Service',
    description: `Terms of service for playing browser puzzle games and using solvers on ${catalog.site_name}.`,
    paragraphs: [
      `By accessing or playing games on ${catalog.site_name}, you agree to use our browser puzzle catalog, strategy guides, and companion solvers for personal, lawful, and non-abusive play. All games and interactive tools are provided free of charge on an as-is basis without warranties of uninterrupted availability.`,
      `Please do not attempt to scrape endpoints excessively, disrupt service infrastructure, or redistribute proprietary game assets without permission. We may update puzzle catalogs, scoring rules, solver algorithms, or these terms over time to maintain performance, security, and a reliable experience for every player.`,
    ],
  },
  contact: {
    heading: 'Contact',
    title: 'Contact',
    description: `Reach the ${catalog.site_name} team for bug reports, puzzle feedback, or partnership inquiries.`,
    paragraphs: [
      `Have a puzzle idea, strategy guide correction, solver bug report, or accessibility suggestion for ${catalog.site_name}? We welcome feedback from players, game creators, and partner studios who want to improve browser puzzle experiences across desktop and mobile devices.`,
      `When reporting a gameplay or solver issue, please include the game title, browser version, device type, and a short description of the board state or steps to reproduce. Clear reproduction details help our team verify edge cases quickly, ship dependable fixes, and keep every puzzle running smoothly.`,
    ],
  },
}

export const app = new Hono<{ Bindings: EnvBindings }>()

function isSandboxNoindex(c: { env?: EnvBindings; req: { url: string } }): boolean {
  if (c.env?.ENVIRONMENT === 'sandbox' || c.env?.ROBOTS_NOINDEX === 'true') return true
  try {
    return new URL(c.req.url).hostname.endsWith('.workers.dev')
  } catch {
    return false
  }
}

function escapeAttr(value: string | undefined): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function normalizePathname(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : '/'
}

function resolveInfoSection(clean: string): InfoSection | null {
  if (clean === '/about') return 'about'
  if (clean === '/privacy') return 'privacy'
  if (clean === '/terms') return 'terms'
  if (clean === '/contact') return 'contact'
  return null
}

export function isKnownPortalRoute(pathname: string): boolean {
  const clean = normalizePathname(pathname)
  if (clean === '/' || clean === '/games' || clean === '/tools' || resolveInfoSection(clean)) {
    return true
  }
  const activeGames = catalog.games.filter((g) => !g.archived)
  const playMatch = /^\/games\/([^/]+)\/play$/.exec(clean)
  if (playMatch) return activeGames.some((g) => g.slug === playMatch[1])
  const guideMatch = /^\/games\/([^/]+)$/.exec(clean)
  if (guideMatch) return activeGames.some((g) => g.slug === guideMatch[1])
  const solverMatch = /^\/tools\/([^/]+)$/.exec(clean)
  if (solverMatch) return activeGames.some((g) => g.solverSlug === solverMatch[1])
  return false
}

export function enrichPortalHtml(
  html: string,
  pathname: string,
  envNoindex: boolean,
  ssrRootHtml?: string,
): string {
  const env: TargetEnv = envNoindex ? 'sandbox' : 'production'
  const siteOrigin = 'https://{{DOMAIN}}'
  const clean = normalizePathname(pathname)
  const known = isKnownPortalRoute(clean)

  let meta: PageHeadMeta
  let jsonLd: Record<string, unknown>[] = []

  const playMatch = /^\/games\/([^/]+)\/play$/.exec(clean)
  const guideMatch = /^\/games\/([^/]+)$/.exec(clean)
  const solverMatch = /^\/tools\/([^/]+)$/.exec(clean)
  const infoSection = resolveInfoSection(clean)

  if (clean === '/') {
    meta = buildPageHeadMeta({
      title: 'Free Browser Puzzle Games & Solvers',
      brandSuffix: catalog.brand_suffix,
      description:
        'Play free browser puzzle games with instant step-by-step solvers, zero login wall, and smooth keyboard and touch controls.',
      canonicalUrl: `${siteOrigin}/`,
      env,
      indexTier: 'indexable',
    })
    jsonLd = [buildFaqPageJsonLd(HOME_FAQS)]
  } else if (!known) {
    meta = {
      ...buildPageHeadMeta({
        title: 'Page Not Found',
        brandSuffix: catalog.brand_suffix,
        description: `The requested page was not found on ${catalog.site_name}.`,
        canonicalUrl: `${siteOrigin}${clean}`,
        env,
        indexTier: 'business_noindex',
      }),
      robots: 'noindex, nofollow',
    }
  } else if (playMatch) {
    const game = catalog.games.find((g) => g.slug === playMatch[1] && !g.archived)!
    meta = buildPlayPageMeta(catalog, game, siteOrigin, env)
  } else if (guideMatch) {
    const game = catalog.games.find((g) => g.slug === guideMatch[1] && !g.archived)!
    meta = buildGuidePageMeta(catalog, game, siteOrigin, env)
    jsonLd = buildGuideJsonLdBundle(catalog, game, siteOrigin)
  } else if (solverMatch) {
    const game = catalog.games.find((g) => g.solverSlug === solverMatch[1] && !g.archived)!
    meta = buildSolverPageMeta(catalog, game, siteOrigin, env)
    jsonLd = buildSolverJsonLdBundle(catalog, game, siteOrigin)
  } else if (clean === '/games') {
    meta = buildPageHeadMeta({
      title: 'All Puzzle Games',
      brandSuffix: catalog.brand_suffix,
      description: 'Browse all free browser puzzle games with strategy guides and instant play.',
      canonicalUrl: `${siteOrigin}/games/`,
      env,
      indexTier: 'indexable',
    })
  } else if (clean === '/tools') {
    meta = buildPageHeadMeta({
      title: 'Puzzle Solvers',
      brandSuffix: catalog.brand_suffix,
      description:
        'Free interactive puzzle solvers with step-by-step hints and direct links into live gameplay.',
      canonicalUrl: `${siteOrigin}/tools/`,
      env,
      indexTier: 'indexable',
    })
  } else {
    const spec = INFO_ROUTE_SPECS[infoSection!]
    meta = buildPageHeadMeta({
      title: spec.title,
      brandSuffix: catalog.brand_suffix,
      description: spec.description,
      canonicalUrl: `${siteOrigin}/${infoSection}/`,
      env,
      indexTier: 'indexable',
    })
  }

  const safeTitle = escapeAttr(meta.title)
  const safeDesc = escapeAttr(meta.description)
  const safeCanonical = escapeAttr(meta.canonical)
  const robotsTag = `<meta name="robots" content="${escapeAttr(meta.robots)}" />`
  const jsonLdTags = jsonLd
    .map(
      (item) =>
        `<script type="application/ld+json">${JSON.stringify(item).replace(/</g, '\\u003c')}</script>`,
    )
    .join('\n    ')

  let next = html
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${safeTitle}</title>`)
    .replace(
      /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="description" content="${safeDesc}" />`,
    )
    .replace(
      /<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i,
      `<link rel="canonical" href="${safeCanonical}" />`,
    )
    .replace(
      /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:title" content="${safeTitle}" />`,
    )
    .replace(
      /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:description" content="${safeDesc}" />`,
    )
    .replace(
      /<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:url" content="${safeCanonical}" />`,
    )
    .replace(
      /<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="twitter:title" content="${safeTitle}" />`,
    )
    .replace(
      /<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="twitter:description" content="${safeDesc}" />`,
    )

  if (next.includes('<!--AISAAS_ROBOTS-->')) {
    next = next.replace('<!--AISAAS_ROBOTS-->', robotsTag)
  } else {
    next = next.replace(/<meta\s+name="robots"\s+content="[^"]*"\s*\/?>/i, robotsTag)
  }

  if (next.includes('<!--AISAAS_JSONLD-->')) {
    next = next.replace('<!--AISAAS_JSONLD-->', jsonLdTags)
  }

  if (ssrRootHtml !== undefined) {
    next = next.replace('<!--AISAAS_SSR_ROOT-->', () => ssrRootHtml)
  }

  return next
}

if (typeof app.onError === 'function') {
  app.onError((err, c) => {
    console.error('[portal-error]', err)
    if (c.req.path.startsWith('/api/')) {
      return c.json({ ok: false, error: 'Internal server error' }, 500)
    }
    return c.text('Internal Server Error', 500)
  })
}

app.use('*', async (c, next) => {
  await next()
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  if (c.req.url.startsWith('https://')) {
    c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  }
  if (isSandboxNoindex(c)) {
    c.header('X-Robots-Tag', 'noindex, nofollow')
  }
  if ((c.res.headers.get('content-type') || '').includes('text/html')) {
    c.header('Content-Security-Policy', DEFAULT_HTML_CSP)
  }
})

app.use('*', createUtf8StaticTextMiddleware())

app.get('/favicon.ico', (c) => c.redirect('/favicon.svg', 301))

app.get('/robots.txt', async (c) => {
  if (isSandboxNoindex(c)) {
    return c.text('User-agent: *\nDisallow: /\n', 200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Robots-Tag': 'noindex, nofollow',
    })
  }
  if (c.env?.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw)
  }
  return c.text('User-agent: *\nAllow: /\n')
})

app.get('/api/health', (c) => {
  return c.json({
    ok: true,
    service: '{{APP_SLUG}}',
    env: c.env?.ENVIRONMENT ?? 'local',
    noindex: isSandboxNoindex(c),
    timestamp: new Date().toISOString(),
  })
})

// Same-origin first-party event collector; env/project are stamped server-side by kit
const collectEvents = createCollectHandler({ projectId: '{{APP_SLUG}}', events: tracking.events })
app.post('/e', collectEvents)
app.post('/api/events', collectEvents)

app.all('*', async (c) => {
  if (c.env?.ASSETS) {
    const pathname = new URL(c.req.url).pathname
    const clean = normalizePathname(pathname)
    const isRouteNavigation =
      c.req.method === 'GET' &&
      !/^\/google[a-f0-9]+\.html$/i.test(pathname) &&
      !/\.[a-z0-9]{1,8}$/i.test(clean)

    let assetRes: Response | null = null
    if (isRouteNavigation && clean !== '/') {
      const known = isKnownPortalRoute(clean)
      const prerenderPath = known ? `${clean}/index.html` : '/404.html'
      const candidate = await c.env.ASSETS.fetch(
        new Request(new URL(prerenderPath, c.req.url), c.req.raw),
      )
      if (candidate.ok && (candidate.headers.get('content-type') || '').includes('text/html')) {
        assetRes = candidate
      }
    }
    if (!assetRes) {
      assetRes = await c.env.ASSETS.fetch(c.req.raw)
    }

    const contentType = assetRes.headers.get('content-type') || ''
    if (c.req.method === 'GET' && contentType.includes('text/html')) {
      // Serve Google Search Console HTML verification files verbatim with HTTP 200.
      if (/^\/google[a-f0-9]+\.html$/i.test(pathname) && assetRes.ok) {
        return new Response(assetRes.body, {
          status: 200,
          headers: assetRes.headers,
        })
      }
      const known = isKnownPortalRoute(pathname)
      const rawHtml = await assetRes.text()
      const enriched = enrichPortalHtml(rawHtml, pathname, isSandboxNoindex(c))
      const headers = new Headers(assetRes.headers)
      headers.delete('content-length')
      headers.delete('etag')
      headers.set('content-type', 'text/html; charset=utf-8')
      if (!known) {
        headers.set('x-robots-tag', 'noindex, nofollow')
      }
      return new Response(enriched, { status: known ? 200 : 404, headers })
    }
    return new Response(assetRes.body, assetRes)
  }
  return c.text('Not Found', 404)
})

export default app
