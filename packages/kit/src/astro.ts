import type { TargetEnv } from '@aisaaskit/core'
import {
  assignExperimentCookie,
  buildZeroClsFlagBootstrapScript,
  DEFAULT_EXPERIMENT_COOKIE_NAME,
  readExperimentCookie,
  type EdgeFlagsClient,
  type FlagAssignmentInput,
  type FlagMap,
  type ZeroClsFlagBootstrapOptions,
  type ZeroClsFlagBootstrapResult,
} from './flags.js'
import {
  buildPageHeadMeta,
  DEFAULT_UTF8_STATIC_TEXT_PATHS,
  ensureUtf8TextContentType,
  renderPageHeadHtml,
  type PageIndexTier,
  type PrimaryImageOfPageInput,
} from './seo.js'
import {
  isBotOrQaRequest,
  TELEMETRY_LITE_QA_UTM_SOURCES,
} from './telemetry-lite.js'

/**
 * Zero-dependency Astro middleware & SEO `<head>` renderer for `@aisaaskit/kit`.
 * Duck-typed to match Astro's `defineMiddleware` (`(context, next) => Promise<Response>`)
 * without adding `astro` to runtime dependencies.
 */

export const ASTRO_QA_HEADER = 'x-aisaas-qa'
export const ASTRO_QA_COOKIE_NAME = 'aisaas_qa'
export const ASTRO_VISITOR_COOKIE_NAME = 'aisaas_vid'
export const ASTRO_BING_SITE_AUTH_PATH = '/BingSiteAuth.xml'

export interface AstroAisaasLocals {
  isQa: boolean
  actorKey: string
  flags: FlagMap
  assignments: Record<string, string>
  flagBootstrap: ZeroClsFlagBootstrapResult
}

export interface AstroMiddlewareContextLike {
  request: Request
  url?: URL
  locals: Record<string, unknown> & {
    aisaas?: AstroAisaasLocals
  }
}

export type AstroMiddlewareNext = () => Promise<Response> | Response

export type AstroMiddlewareHandler = (
  context: AstroMiddlewareContextLike,
  next: AstroMiddlewareNext,
) => Promise<Response>

export interface AstroAisaasMiddlewareOptions {
  /** Optional zero-CLS edge flags client (0ms local FNV-1a evaluation). */
  flagsClient?: EdgeFlagsClient
  /** Alternative custom flag evaluator when not using `EdgeFlagsClient`. */
  evaluateFlags?: (
    actorKey: string,
    context: AstroMiddlewareContextLike,
  ) => Promise<FlagMap> | FlagMap
  /** Specific flag keys to evaluate & persist in the sticky experiment cookie. */
  flagKeys?: readonly string[]
  /** Optional flag evaluation context resolver. */
  resolveFlagContext?: (context: AstroMiddlewareContextLike) => Record<string, unknown>
  /** Custom actor key resolver (defaults to `anon:<aisaas_vid>` cookie or minted visitor id). */
  resolveActorKey?: (context: AstroMiddlewareContextLike) => Promise<string> | string
  /** Sticky experiment cookie name (default: `'aisaas_exp'`). */
  experimentCookieName?: string
  /** Experiment cookie max-age in seconds (default: 30 days). */
  experimentCookieMaxAgeSec?: number
  /** Visitor cookie name used for anonymous bucketing when `resolveActorKey` is omitted (default: `'aisaas_vid'`). */
  visitorCookieName?: string
  /** Options passed to `buildZeroClsFlagBootstrapScript` for `locals.aisaas.flagBootstrap`. */
  flagBootstrapOptions?: ZeroClsFlagBootstrapOptions
  /** Optional Bing Webmaster verification key; when set, `/BingSiteAuth.xml` is served automatically with UTF-8 XML headers. */
  bingSiteAuthKey?: string
  /** Static text/XML pathnames guaranteed to carry `; charset=utf-8` (defaults to `/llms.txt`, `/robots.txt`, `/sitemap.xml`, `/BingSiteAuth.xml`). */
  utf8StaticPaths?: readonly string[]
  /** Whether to set a sticky `aisaas_qa=1` cookie when QA query params are detected (default: `true`). */
  setQaCookie?: boolean
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie') ?? ''
  if (!header) return null
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const idx = trimmed.indexOf('=')
    if (idx <= 0) continue
    if (trimmed.slice(0, idx).trim() === name) {
      return trimmed.slice(idx + 1).trim()
    }
  }
  return null
}

function hasQaQueryParam(url: URL): boolean {
  for (const [rawKey, rawVal] of url.searchParams.entries()) {
    const key = rawKey.trim().toLowerCase()
    const val = rawVal.trim().toLowerCase()
    if (key === 'internal' && val === '1') return true
    if (key === 'qa' && (val === '1' || val === 'true')) return true
    if (key === 'utm_source' && TELEMETRY_LITE_QA_UTM_SOURCES.includes(val)) return true
  }
  return false
}

function generateVisitorId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().replace(/-/g, '')
    }
  } catch {
    // fallback
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

function isLocalHttpUrl(url: URL): boolean {
  return (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  )
}

function cloneWithHeaders(
  response: Response,
  extraHeaders: Record<string, string>,
  cookiesToAppend: readonly string[],
): Response {
  const headers = new Headers(response.headers)
  for (const [k, v] of Object.entries(extraHeaders)) {
    headers.set(k, v)
  }
  for (const cookie of cookiesToAppend) {
    headers.append('set-cookie', cookie)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * Astro `defineMiddleware`-compatible middleware:
 * - Detects QA isolation (`?utm_source=qa`, `/?internal=1`, `X-AISaaS-QA: 1`, `aisaas_qa=1`)
 * - Serves `/BingSiteAuth.xml` (when `bingSiteAuthKey` is configured) and enforces `; charset=utf-8`
 *   on static text/XML assets (`/llms.txt`, `/robots.txt`, `/sitemap.xml`, `/BingSiteAuth.xml`)
 * - Evaluates zero-CLS edge flags, sets sticky experiment cookies, and injects `context.locals.aisaas`
 */
export function createAstroAisaasMiddleware(
  opts: AstroAisaasMiddlewareOptions = {},
): AstroMiddlewareHandler {
  const expCookieName = opts.experimentCookieName ?? DEFAULT_EXPERIMENT_COOKIE_NAME
  const visitorCookieName = opts.visitorCookieName ?? ASTRO_VISITOR_COOKIE_NAME
  const setQaCookie = opts.setQaCookie !== false
  const utf8Paths = new Set(
    (
      opts.utf8StaticPaths ?? [
        ...DEFAULT_UTF8_STATIC_TEXT_PATHS,
        ASTRO_BING_SITE_AUTH_PATH,
      ]
    ).map((p) => (p.startsWith('/') ? p.toLowerCase() : `/${p.toLowerCase()}`)),
  )

  return async (
    context: AstroMiddlewareContextLike,
    next: AstroMiddlewareNext,
  ): Promise<Response> => {
    const request = context.request
    const parsedUrl = context.url ?? new URL(request.url, 'https://localhost')
    const pathname = parsedUrl.pathname
    const lowerPath = pathname.toLowerCase()

    // 1. Optional direct BingSiteAuth.xml responder
    if (
      opts.bingSiteAuthKey &&
      opts.bingSiteAuthKey.trim().length > 0 &&
      lowerPath === ASTRO_BING_SITE_AUTH_PATH.toLowerCase()
    ) {
      const xml = `<?xml version="1.0"?>\n<users>\n\t<user>${escapeXml(opts.bingSiteAuthKey.trim())}</user>\n</users>\n`
      return new Response(xml, {
        status: 200,
        headers: {
          'content-type': 'application/xml; charset=utf-8',
          'cache-control': 'public, max-age=3600',
        },
      })
    }

    const cookiesToAppend: string[] = []
    const secureCookie = !isLocalHttpUrl(parsedUrl)
    const secureAttr = secureCookie ? '; Secure' : ''

    // 2. QA isolation
    const isQa = isBotOrQaRequest(request)
    if (isQa && setQaCookie && hasQaQueryParam(parsedUrl)) {
      cookiesToAppend.push(
        `${ASTRO_QA_COOKIE_NAME}=1; Path=/; Max-Age=86400; SameSite=Lax${secureAttr}`,
      )
    }

    // 3. Actor resolution + Zero-CLS edge flags evaluation
    let actorKey: string
    if (opts.resolveActorKey) {
      actorKey = await opts.resolveActorKey(context)
    } else {
      let vid = readCookie(request, visitorCookieName)
      if (!vid && (opts.flagsClient || opts.evaluateFlags)) {
        vid = generateVisitorId()
        cookiesToAppend.push(
          `${visitorCookieName}=${encodeURIComponent(vid)}; Path=/; Max-Age=31536000; SameSite=Lax${secureAttr}`,
        )
      }
      actorKey = `anon:${vid ?? 'ephemeral'}`
    }

    let flags: FlagMap = {}
    let assignments: Record<string, string> = readExperimentCookie(request, expCookieName)

    if (opts.flagsClient || opts.evaluateFlags) {
      const flagCtx: Record<string, unknown> = {
        path: pathname,
        ...(request.headers.get('cf-ipcountry')
          ? { country: request.headers.get('cf-ipcountry') }
          : {}),
        ...(opts.resolveFlagContext ? opts.resolveFlagContext(context) : {}),
      }

      flags = opts.evaluateFlags
        ? await opts.evaluateFlags(actorKey, context)
        : await opts.flagsClient!.evaluate(
            actorKey,
            flagCtx,
            opts.flagKeys ? [...opts.flagKeys] : undefined,
          )

      const cookieResult = assignExperimentCookie({
        request,
        flags,
        cookieName: expCookieName,
        maxAgeSec: opts.experimentCookieMaxAgeSec,
        secure: secureCookie,
        activeKeys: opts.flagKeys,
      })
      assignments = cookieResult.assignments
      if (cookieResult.changed && cookieResult.cookieValue.length > 0) {
        cookiesToAppend.push(cookieResult.setCookieHeader)
      }
    }

    const flagBootstrap = buildZeroClsFlagBootstrapScript(
      Object.keys(assignments).length > 0 ? assignments : flags,
      opts.flagBootstrapOptions,
    )

    // 4. Populate `context.locals.aisaas`
    if (!context.locals || typeof context.locals !== 'object') {
      context.locals = {}
    }
    context.locals.aisaas = {
      isQa,
      actorKey,
      flags,
      assignments,
      flagBootstrap,
    }

    // 5. Execute downstream Astro route handler
    let response = await next()

    // 6. Enforce UTF-8 charset on static text/XML files (including BingSiteAuth.xml)
    if (utf8Paths.has(lowerPath)) {
      response = ensureUtf8TextContentType(response, pathname)
    }

    // 7. Attach QA header & Set-Cookie headers
    const extraHeaders: Record<string, string> = {}
    if (isQa) {
      extraHeaders[ASTRO_QA_HEADER] = '1'
    }
    if (Object.keys(extraHeaders).length > 0 || cookiesToAppend.length > 0) {
      response = cloneWithHeaders(response, extraHeaders, cookiesToAppend)
    }

    return response
  }
}

// ============================================================================
// Astro SEO `<head>` HTML Renderer (canonical/hreflang/OG/JSON-LD/msvalidate.01)
// ============================================================================

export interface AstroSeoHeadInput {
  title: string
  brandSuffix?: string
  description: string
  canonicalUrl: string
  /** Target deployment environment (default: `'production'`). Non-production always forces `noindex, nofollow`. */
  env?: TargetEnv
  indexTier?: PageIndexTier
  noindex?: boolean
  robots?: string
  alternates?: Array<{ hreflang: string; href: string }>
  hreflangLinks?: ReadonlyArray<{ hreflang: string; href: string }>
  defaultLocaleHref?: string
  ogType?: string
  ogImage?: string
  ogSiteName?: string
  ogLocale?: string
  twitterCard?: string
  twitterSite?: string
  primaryImageOfPage?: PrimaryImageOfPageInput
  jsonLd?: Record<string, unknown> | ReadonlyArray<Record<string, unknown>>
  /** Bing Webmaster Tools verification token (`<meta name="msvalidate.01" content="..." />`). */
  msvalidate?: string
  /** Optional Google Search Console verification token (`<meta name="google-site-verification" ... />`). */
  googleSiteVerification?: string
  /** Optional additional `<meta>` tags. */
  extraMeta?: ReadonlyArray<{ name?: string; property?: string; content: string }>
  /** Optional zero-CLS flag bootstrap script (or raw assignments) embedded inside `<head>`. */
  flagBootstrap?: ZeroClsFlagBootstrapResult | FlagAssignmentInput
}

function isZeroClsBootstrapResult(
  value: ZeroClsFlagBootstrapResult | FlagAssignmentInput,
): value is ZeroClsFlagBootstrapResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ZeroClsFlagBootstrapResult).scriptTag === 'string' &&
    typeof (value as ZeroClsFlagBootstrapResult).inlineScript === 'string'
  )
}

/**
 * Renders complete, HTML-escaped `<head>` SEO tags for Astro (`<Fragment set:html={renderAstroSeoHead(meta)} />`):
 * canonical, hreflang, layered robots, OpenGraph, Twitter Card, XSS-safe JSON-LD,
 * Bing `msvalidate.01`, optional Google verification, and optional zero-CLS flag bootstrap script.
 */
export function renderAstroSeoHead(meta: AstroSeoHeadInput): string {
  const headMeta = buildPageHeadMeta({
    title: meta.title,
    brandSuffix: meta.brandSuffix,
    description: meta.description,
    canonicalUrl: meta.canonicalUrl,
    env: meta.env ?? 'production',
    indexTier: meta.indexTier,
    noindex: meta.noindex,
    robots: meta.robots,
    alternates: meta.alternates,
    hreflangLinks: meta.hreflangLinks,
    defaultLocaleHref: meta.defaultLocaleHref,
    primaryImageOfPage: meta.primaryImageOfPage,
  })

  const jsonLdList: Record<string, unknown>[] = meta.jsonLd
    ? Array.isArray(meta.jsonLd)
      ? [...meta.jsonLd]
      : [meta.jsonLd as Record<string, unknown>]
    : []

  const baseHtml = renderPageHeadHtml(headMeta, {
    ogType: meta.ogType ?? 'website',
    ogImage: meta.ogImage,
    twitterCard: meta.twitterCard,
    primaryImageOfPage: meta.primaryImageOfPage,
    jsonLd: jsonLdList,
  })

  const extraLines: string[] = []

  if (meta.ogSiteName && meta.ogSiteName.trim().length > 0) {
    extraLines.push(
      `<meta property="og:site_name" content="${escapeHtmlAttr(meta.ogSiteName.trim())}" />`,
    )
  }
  if (meta.ogLocale && meta.ogLocale.trim().length > 0) {
    extraLines.push(
      `<meta property="og:locale" content="${escapeHtmlAttr(meta.ogLocale.trim())}" />`,
    )
  }
  if (meta.twitterSite && meta.twitterSite.trim().length > 0) {
    extraLines.push(
      `<meta name="twitter:site" content="${escapeHtmlAttr(meta.twitterSite.trim())}" />`,
    )
  }
  if (meta.msvalidate && meta.msvalidate.trim().length > 0) {
    extraLines.push(
      `<meta name="msvalidate.01" content="${escapeHtmlAttr(meta.msvalidate.trim())}" />`,
    )
  }
  if (meta.googleSiteVerification && meta.googleSiteVerification.trim().length > 0) {
    extraLines.push(
      `<meta name="google-site-verification" content="${escapeHtmlAttr(meta.googleSiteVerification.trim())}" />`,
    )
  }
  if (meta.extraMeta) {
    for (const tag of meta.extraMeta) {
      if (!tag || typeof tag.content !== 'string') continue
      if (tag.name && tag.name.trim()) {
        extraLines.push(
          `<meta name="${escapeHtmlAttr(tag.name.trim())}" content="${escapeHtmlAttr(tag.content)}" />`,
        )
      } else if (tag.property && tag.property.trim()) {
        extraLines.push(
          `<meta property="${escapeHtmlAttr(tag.property.trim())}" content="${escapeHtmlAttr(tag.content)}" />`,
        )
      }
    }
  }
  if (meta.flagBootstrap) {
    const bootstrap = isZeroClsBootstrapResult(meta.flagBootstrap)
      ? meta.flagBootstrap
      : buildZeroClsFlagBootstrapScript(meta.flagBootstrap)
    extraLines.push(bootstrap.scriptTag)
  }

  return extraLines.length > 0 ? `${baseHtml}\n${extraLines.join('\n')}` : baseHtml
}
