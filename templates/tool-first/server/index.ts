import { registerCommerce } from './commerce'
import { KIT_CHECKOUT_CSP, resolveTargetEnv } from './kit.js'
import { registerWorkspace, enabled, event } from './workspace'
import { tracking } from '../shared/tracking'
import { Hono } from 'hono'
import type { ServiceBindingFetcher } from '@aisaaskit/kit/analytics'
import {
  buildFaqPageJsonLd,
  buildWebApplicationJsonLd,
  createUtf8StaticTextMiddleware,
  ensureUtf8TextContentType,
} from '@aisaaskit/kit/seo'
import { executeActionWithParsedInput } from '@aisaaskit/core'
import { analyzeTool } from './actions/analyzeTool.js'
import { classifyTraffic, createCollectHandler } from '@aisaaskit/kit/tracking'
import { FAQ_ITEMS, LANDING_META, PRICING_FAQ_ITEMS } from '../web/src/data/landing.js'

interface Statement {
  bind(...values: unknown[]): Statement
  run(): Promise<unknown>
  all<T = unknown>(): Promise<{ results: T[] }>
  first<T>(): Promise<T | null>
}
export interface EnvBindings {
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  PADDLE_ENV?: string
  PADDLE_API_KEY?: string
  PADDLE_WEBHOOK_SECRET?: string
  PADDLE_PRICE_ID?: string
  PADDLE_MONTHLY_PRICE_ID?: string
  PADDLE_LIFETIME_PRICE_ID?: string
  PADDLE_CLIENT_TOKEN?: string
  ENVIRONMENT?: string
  ROBOTS_NOINDEX?: string
  AISAAS_PROJECT_ID?: string
  AISAAS_CONSOLE_URL?: string
  AISAAS_CONTROL_TOKEN?: string
  AISAAS_DASHBOARD_URL?: string
  AISAAS_DASHBOARD_TOKEN?: string
  DASHBOARD_API_TOKEN?: string
  DASHBOARD?: ServiceBindingFetcher
  DB: {
    prepare(query: string): Statement
    batch(statements: Statement[]): Promise<unknown>
  }
  ASSETS?: {
    fetch(request: Request): Promise<Response>
  }
}

export { resolveTargetEnv }

const DEFAULT_HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: https:",
  "font-src 'self' data: https://fonts.gstatic.com",
  "connect-src 'self' https://cloudflareinsights.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')

interface RouteSeoSpec {
  title: string
  description: string
  canonicalPath: string
  noindex: boolean
  notFound?: boolean
  jsonLd: Record<string, unknown>[]
}

function clampTitle(rawTitle: string): string {
  if (rawTitle.length <= 60) return rawTitle
  return `${rawTitle.slice(0, 57).trimEnd()}...`
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function resolveRouteSeo(pathname: string): RouteSeoSpec {
  const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : '/'
  const siteOrigin = 'https://{{DOMAIN}}'
  const appName = '{{APP_NAME}}'

  if (cleanPath === '/') {
    return {
      title: clampTitle(LANDING_META.title),
      description: LANDING_META.description,
      canonicalPath: '/',
      noindex: false,
      jsonLd: [
        buildWebApplicationJsonLd({
          name: appName,
          url: `${siteOrigin}/`,
          description: LANDING_META.description,
          applicationCategory: 'UtilitiesApplication',
          operatingSystem: 'Web',
          price: '0',
          priceCurrency: 'USD',
        }),
        buildFaqPageJsonLd(FAQ_ITEMS),
      ],
    }
  }
  if (cleanPath === '/pricing') {
    const description = `Compare ${appName} Free, Pro Monthly, and Lifetime Pass plans. Start free with zero login wall and upgrade anytime.`
    return {
      title: clampTitle(`Pricing — ${appName}`),
      description,
      canonicalPath: '/pricing',
      noindex: false,
      jsonLd: [
        buildWebApplicationJsonLd({
          name: appName,
          url: `${siteOrigin}/pricing`,
          description,
          applicationCategory: 'UtilitiesApplication',
          operatingSystem: 'Web',
          price: '0',
          priceCurrency: 'USD',
        }),
        buildFaqPageJsonLd(PRICING_FAQ_ITEMS),
      ],
    }
  }
  if (cleanPath === '/billing') {
    return {
      title: clampTitle(`Billing & Plans — ${appName}`),
      description: `Choose a ${appName} plan, launch Paddle checkout, or run Sandbox rehearsal upgrades.`,
      canonicalPath: '/billing',
      noindex: true,
      jsonLd: [],
    }
  }
  if (cleanPath === '/account') {
    return {
      title: clampTitle(`Account Center — ${appName}`),
      description: `Manage your ${appName} profile, subscription status, and billing history.`,
      canonicalPath: '/account',
      noindex: true,
      jsonLd: [],
    }
  }
  if (cleanPath === '/login') {
    return {
      title: clampTitle(`Sign In — ${appName}`),
      description: `Sign in to ${appName} with your Google account to manage your profile, billing, and Pro exports.`,
      canonicalPath: '/login',
      noindex: true,
      jsonLd: [],
    }
  }
  if (cleanPath === '/about') {
    return {
      title: clampTitle(`About — ${appName}`),
      description: `Learn how ${appName} checks draft readiness with deterministic scoring, zero login wall, and privacy-first Cloudflare Workers.`,
      canonicalPath: '/about',
      noindex: false,
      jsonLd: [],
    }
  }
  if (cleanPath === '/privacy') {
    return {
      title: clampTitle(`Privacy Policy — ${appName}`),
      description: `Privacy policy and data handling commitments for ${appName}.`,
      canonicalPath: '/privacy',
      noindex: false,
      jsonLd: [],
    }
  }
  if (cleanPath === '/terms') {
    return {
      title: clampTitle(`Terms of Service — ${appName}`),
      description: `Terms of service for ${appName}.`,
      canonicalPath: '/terms',
      noindex: false,
      jsonLd: [],
    }
  }
  if (cleanPath === '/refund-policy') {
    return {
      title: clampTitle(`Refund Policy — ${appName}`),
      description: `14-day refund policy, subscription cancellation terms, and billing support for ${appName}.`,
      canonicalPath: '/refund-policy',
      noindex: false,
      jsonLd: [],
    }
  }
  return {
    title: clampTitle(`Page Not Found — ${appName}`),
    description: `The requested page was not found on ${appName}.`,
    canonicalPath: cleanPath,
    noindex: true,
    notFound: true,
    jsonLd: [],
  }
}

const DEFAULT_INDEXABLE_ROBOTS =
  'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1'

export function isKnownAppRoute(pathname: string): boolean {
  return !resolveRouteSeo(pathname).notFound
}

export function enrichHtmlForRoute(
  html: string,
  pathname: string,
  envNoindex: boolean,
  ssrRootHtml?: string,
): string {
  const seo = resolveRouteSeo(pathname)
  const canonicalUrl = `https://{{DOMAIN}}${seo.canonicalPath}`
  const safeTitle = escapeHtml(seo.title)
  const safeDesc = escapeHtml(seo.description)
  const safeCanonical = escapeHtml(canonicalUrl)
  const robotsTag =
    envNoindex || seo.noindex
      ? '<meta name="robots" content="noindex, nofollow" />'
      : `<meta name="robots" content="${DEFAULT_INDEXABLE_ROBOTS}" />`
  const jsonLdTags = seo.jsonLd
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

export const app = new Hono<{ Bindings: EnvBindings }>()

export function ensureUtf8ContentType(res: Response): Response {
  return ensureUtf8TextContentType(res)
}

app.use('*', createUtf8StaticTextMiddleware())

if (typeof app.onError === 'function') {
  app.onError((err, c) => {
    console.error('[worker-error]', err)
    if (c.req.path.startsWith('/api/')) {
      return c.json({ ok: false, error: 'Internal server error' }, 500)
    }
    return c.text('Internal Server Error', 500)
  })
}

function isSandboxNoindex(c: {
  env?: EnvBindings
  req: { url: string }
}): boolean {
  if (c.env?.ENVIRONMENT === 'sandbox' || c.env?.ROBOTS_NOINDEX === 'true')
    return true
  try {
    return new URL(c.req.url).hostname.endsWith('.workers.dev')
  } catch {
    return false
  }
}

function needsCheckoutCsp(pathname: string): boolean {
  return (
    pathname === '/billing' ||
    pathname === '/billing/' ||
    pathname === '/pricing' ||
    pathname === '/pricing/' ||
    pathname.startsWith('/api/billing/')
  )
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
  try {
    const pathname = new URL(c.req.url).pathname
    if (needsCheckoutCsp(pathname)) {
      c.header('Content-Security-Policy', KIT_CHECKOUT_CSP)
    } else if ((c.res.headers.get('content-type') || '').includes('text/html')) {
      c.header('Content-Security-Policy', DEFAULT_HTML_CSP)
    }
  } catch {
    // Ignore malformed URLs
  }
})

registerWorkspace(app)
registerCommerce(app)

app.get('/favicon.ico', (c) => c.redirect('/favicon.svg', 301))

app.get('/robots.txt', async (c) => {
  if (isSandboxNoindex(c)) {
    return c.text('User-agent: *\nDisallow: /\n', 200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Robots-Tag': 'noindex, nofollow',
    })
  }
  if (c.env?.ASSETS) {
    return ensureUtf8ContentType(await c.env.ASSETS.fetch(c.req.raw))
  }
  return c.text('User-agent: *\nAllow: /\n')
})

app.get('/api/qa/counts', async (c) => {
  if (
    c.env.ENVIRONMENT !== 'local' ||
    !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(new URL(c.req.url).hostname)
  )
    return c.notFound()
  const visitor = c.req.header('x-visitor-id') ?? null
  const { results } = await c.env.DB.prepare(
    'SELECT event_name AS name,count(*) AS count FROM first_party_events WHERE is_internal=1 AND (? IS NULL OR visitor_id=?) GROUP BY event_name ORDER BY min(rowid)',
  )
    .bind(visitor, visitor)
    .all()
  return c.json(results)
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

app.post('/api/tool/analyze', async (c) => {
  const startedAt = Date.now()
  let rawBody: unknown
  try {
    rawBody = await c.req.json()
  } catch {
    return c.json({ ok: false, error: 'Invalid JSON body' }, 400)
  }

  // Parse once with the action's own schema, then run the parsed-input path so transforms
  // (trim/default/...) are applied exactly once.
  const parsed = analyzeTool.input.safeParse(rawBody)
  if (!parsed.success) {
    return c.json(
      {
        ok: false,
        error: 'Validation failed',
        issues: parsed.error.issues,
      },
      400,
    )
  }

  const operationId = `op-${crypto.randomUUID().slice(0, 12)}`
  const execution = await executeActionWithParsedInput(
    analyzeTool,
    {
      requestId: c.req.header('x-request-id') ?? crypto.randomUUID(),
      operationId,
    },
    parsed.data,
  )
  const result = execution.data
  const durationMs = Date.now() - startedAt
  const traffic = classifyTraffic(
    c.req.raw,
    {
      event_name: 'tool_generated',
      visitor_id: c.req.header('x-visitor-id') ?? 'anon',
      path: '/api/tool/analyze',
      props: {},
    },
  )

  if (!c.env?.DB) return c.json({ error: 'Database unavailable' }, 503)
  {
    const analysis = c.env.DB.prepare(
      'INSERT INTO analyses (id, operation_id, actor_key, mode, score, word_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(
      crypto.randomUUID(),
      operationId,
      traffic.is_internal ? 'qa-internal' : 'anon',
      parsed.data.mode,
      result.score,
      result.word_count,
      result.generated_at,
    )
    const statements = [analysis]
    if (enabled('analytics'))
      statements.push(
        event(c, 'tool_started', { mode: parsed.data.mode }),
        event(c, 'tool_generated', { durationMs, score: result.score }),
      )
    await c.env.DB.batch(statements)
  }

  return c.json({
    ok: true,
    data: result,
    meta: {
      duration_ms: durationMs,
      events: enabled('analytics') ? ['tool_started', 'tool_generated'] : [],
      is_internal: traffic.is_internal,
    },
  })
})

// Same-origin first-party event collector (Section 3.5); env/project are stamped server-side by kit
const collectEvents = createCollectHandler({
  projectId: '{{APP_SLUG}}',
  events: tracking.events,
  enabled: () => enabled('analytics'),
  requireDatabase: true,
})
app.post('/e', collectEvents)
app.post('/api/events', collectEvents)

// Must match PRERENDER_ROUTES in web/src/entry-server.tsx (consumed by scripts/prerender.mjs).
// Dynamic known routes (e.g. /p/:token, /portal/:token added to resolveRouteSeo) are NOT in this
// set and therefore fetch /spa-shell.html so React mounts cleanly via createRoot() without #418.
const PRERENDERED_STATIC_ROUTES = new Set<string>([
  '/',
  '/pricing',
  '/billing',
  '/account',
  '/login',
  '/about',
  '/privacy',
  '/terms',
  '/refund-policy',
])

app.all('*', async (c) => {
  const pathname = new URL(c.req.url).pathname
  const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : '/'
  const normalizedPath = cleanPath.toLowerCase()
  if (normalizedPath === '/spa-shell.html' || normalizedPath === '/spa-shell') {
    return c.text('Not Found', 404, { 'X-Robots-Tag': 'noindex, nofollow' })
  }

  if (c.env?.ASSETS) {
    const isRouteNavigation =
      c.req.method === 'GET' &&
      !/^\/google[a-f0-9]+\.html$/i.test(pathname) &&
      !/\.[a-z0-9]{1,8}$/i.test(cleanPath)

    let assetRes: Response | null = null
    if (isRouteNavigation && cleanPath !== '/') {
      const known = isKnownAppRoute(cleanPath)
      const targetAssetPath = !known
        ? '/404.html'
        : PRERENDERED_STATIC_ROUTES.has(cleanPath)
          ? `${cleanPath}/index.html`
          : '/spa-shell.html'
      const candidate = await c.env.ASSETS.fetch(
        new Request(new URL(targetAssetPath, c.req.url), c.req.raw),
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
        return ensureUtf8ContentType(
          new Response(assetRes.body, {
            status: 200,
            headers: assetRes.headers,
          }),
        )
      }
      const known = isKnownAppRoute(pathname)
      const rawHtml = await assetRes.text()
      const enriched = enrichHtmlForRoute(rawHtml, pathname, isSandboxNoindex(c))
      const headers = new Headers(assetRes.headers)
      headers.delete('content-length')
      headers.delete('etag')
      headers.set('content-type', 'text/html; charset=utf-8')
      if (!known) {
        headers.set('x-robots-tag', 'noindex, nofollow')
      }
      return new Response(enriched, { status: known ? 200 : 404, headers })
    }
    return ensureUtf8ContentType(assetRes)
  }
  return c.text('Not Found', 404)
})

export async function scheduled(
  event: { cron?: string; scheduledTime?: number },
  env: EnvBindings,
  ctx?: { waitUntil(promise: Promise<unknown>): void },
): Promise<void> {
  if (!env?.DB || !enabled('credits')) return
  const run = (async () => {
    try {
      const [{ createCreditsLedger }, { runManagedCron }] = await Promise.all([
        import('@aisaaskit/kit/credits'),
        import('@aisaaskit/kit/jobs'),
      ])
      const projectId = env.AISAAS_PROJECT_ID?.trim() || '{{APP_SLUG}}'
      await runManagedCron(
        {
          jobName: `${projectId}:credits-maintenance`,
          projectId,
          scheduleLabel: event?.cron || '0 * * * *',
          consoleUrl: env.AISAAS_CONSOLE_URL || env.AISAAS_DASHBOARD_URL,
          controlToken:
            env.AISAAS_CONTROL_TOKEN || env.AISAAS_DASHBOARD_TOKEN || env.DASHBOARD_API_TOKEN,
        },
        async () => {
          const ledger = createCreditsLedger(env.DB)
          await ledger.init()
          const result = await ledger.runMaintenance()
          return {
            summary: `reclaimed=${result.reclaimedReservations} expired_grants=${result.expiredGrants}`,
          }
        },
      )
    } catch (err) {
      console.error('[scheduled-credits-maintenance]', err)
    }
  })()
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(run)
  } else {
    await run
  }
}

export default {
  fetch: app.fetch,
  scheduled,
}
