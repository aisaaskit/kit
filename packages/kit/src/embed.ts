/**
 * White-hat `?embed=1` widget middleware, framing-header helpers, and
 * XSS-safe copy-paste iframe snippet generator.
 *
 * Ensures embedded widget views:
 * - Set `X-Robots-Tag: noindex, nofollow` so embed query variants never compete with canonical SEO pages
 * - Safely relax `Content-Security-Policy` `frame-ancestors` while preserving all other CSP directives
 * - Remove `X-Frame-Options` so modern & legacy browsers allow third-party iframe embedding
 * - Restrict framing relaxation to explicitly allow-listed routes when configured
 */

export const EMBED_DEFAULT_PARAM = 'embed'
export const EMBED_DEFAULT_ROBOTS_TAG = 'noindex, nofollow'
export const EMBED_DEFAULT_FRAME_ANCESTORS = '*'

export interface ApplyEmbedHeadersOptions {
  /** Allowed CSP `frame-ancestors` source list (default `'*'`). */
  frameAncestors?: string
  /** Value for `X-Robots-Tag` (default `'noindex, nofollow'`). */
  robotsTag?: string
  /** Set `X-Content-Type-Options: nosniff` and `Referrer-Policy: strict-origin-when-cross-origin` if absent (default `true`). */
  applySecurityDefaults?: boolean
}

export interface EmbedHonoContextLike {
  req: { raw?: Request; url: string }
  res: Response
}

export interface EmbedMiddlewareOptions extends ApplyEmbedHeadersOptions {
  /** Query parameter checked for embed mode (default `'embed'`). */
  paramName?: string
  /**
   * Allow-list of embeddable pathnames (exact string list or predicate).
   * Fail-closed by default: when omitted or empty, framing headers are left
   * untouched unless `allowAllPaths: true` is explicitly set.
   */
  allowedPaths?: readonly string[] | ((pathname: string, url: URL) => boolean)
  /**
   * Explicitly opt into relaxing framing headers for ALL paths on `?embed=1`
   * when `allowedPaths` is omitted (default `false`, fail-closed against clickjacking).
   */
  allowAllPaths?: boolean
}

export interface BuildEmbedSnippetOptions {
  /** Full `http://` or `https://` URL of the embeddable widget page. */
  srcUrl: string
  /** Accessible `title` attribute for the `<iframe>`. */
  title: string
  /** Iframe height in pixels or CSS length (default `560`). */
  height?: number | string
  /** Iframe width (default `'100%'`). */
  width?: number | string
  /** Brand display name for the clean attribution link. */
  brandName?: string
  /** Brand homepage or tool URL (`http://` or `https://`) for the attribution link. */
  brandUrl?: string
  /** UTM source added to the attribution link (default `'embed_widget'`). */
  utmSource?: string
  /** UTM medium added to the attribution link (default `'referral'`). */
  utmMedium?: string
  /** Optional UTM campaign added to the attribution link. */
  utmCampaign?: string
  /** Query parameter added to `srcUrl` when absent (default `'embed'`, value `'1'`). */
  embedParam?: string
  /** Native iframe loading hint (default `'lazy'`). */
  loading?: 'lazy' | 'eager'
  /** Optional iframe `sandbox` attribute tokens. */
  sandbox?: string
}

const CONTROL_OR_SEMICOLON_RE = /[\r\n\0;]/
const CONTROL_OR_CSP_DELIM_RE = /[\r\n\0;,]/

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      case "'":
        return '&#39;'
      default:
        return ch
    }
  })
}

function parseUrlInput(input: string | URL | Request): URL | null {
  if (input instanceof URL) return input
  const raw = typeof input === 'string' ? input : input.url
  if (!raw || typeof raw !== 'string') return null
  try {
    return new URL(raw, 'https://embed.invalid')
  } catch {
    return null
  }
}

function normalizePathname(pathname: string): string {
  if (!pathname || pathname === '/') return '/'
  return pathname.replace(/\/+$/, '') || '/'
}

function validateHeaderDirectiveValue(
  value: string,
  name: string,
  options?: { allowComma?: boolean },
): string {
  const trimmed = value.trim()
  const re = options?.allowComma ? CONTROL_OR_SEMICOLON_RE : CONTROL_OR_CSP_DELIM_RE
  if (!trimmed || re.test(trimmed)) {
    throw new Error(
      options?.allowComma
        ? `Invalid ${name}: must be a non-empty header value without control chars or semicolons.`
        : `Invalid ${name}: must be a non-empty header value without control chars, semicolons, or commas.`,
    )
  }
  return trimmed
}

function parseSafeHttpUrl(rawUrl: string, fieldName: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new Error(`Invalid ${fieldName}: must be an absolute http(s) URL.`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Invalid ${fieldName}: only http:// and https:// URLs are allowed.`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${fieldName}: embedded credentials are not allowed.`)
  }
  return parsed
}

/**
 * Returns `true` when the request URL opts into embed mode via `?embed=1` or `?embed=true`.
 */
export function isEmbedRequest(
  url: string | URL | Request,
  paramName: string = EMBED_DEFAULT_PARAM,
): boolean {
  const parsed = parseUrlInput(url)
  if (!parsed) return false
  const raw = parsed.searchParams.get(paramName)
  if (raw === null) return false
  const normalized = raw.trim().toLowerCase()
  return normalized === '1' || normalized === 'true'
}

function relaxSingleCspPolicy(policy: string, replacement: string): string {
  const directives = policy
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)

  let replaced = false
  const updated: string[] = []
  for (const directive of directives) {
    const directiveName = directive.split(/\s+/, 1)[0]?.toLowerCase()
    if (directiveName === 'frame-ancestors') {
      if (!replaced) {
        updated.push(replacement)
        replaced = true
      }
      // Drop duplicate frame-ancestors directives within this policy
      continue
    }
    updated.push(directive)
  }

  if (!replaced) {
    updated.push(replacement)
  }

  return updated.join('; ')
}

/**
 * Replaces or appends the `frame-ancestors` directive inside a `Content-Security-Policy`
 * header value without clobbering any other CSP directives. Properly handles CSP3
 * comma-separated multi-policy headers by updating each policy independently.
 */
export function relaxCspFrameAncestors(
  existingCsp: string | null | undefined,
  frameAncestors: string = EMBED_DEFAULT_FRAME_ANCESTORS,
): string {
  const safeAncestors = validateHeaderDirectiveValue(frameAncestors, 'frameAncestors')
  const replacement = `frame-ancestors ${safeAncestors}`

  if (!existingCsp || !existingCsp.trim()) {
    return replacement
  }

  const policies = existingCsp
    .split(',')
    .map((policy) => policy.trim())
    .filter((policy) => policy.length > 0)

  if (policies.length === 0) {
    return replacement
  }

  return policies
    .map((policy) => relaxSingleCspPolicy(policy, replacement))
    .join(', ')
}

/**
 * Applies white-hat embed response headers:
 * - Sets `X-Robots-Tag: noindex, nofollow`
 * - Removes `X-Frame-Options`
 * - Relaxes `Content-Security-Policy` `frame-ancestors` safely (preserving all other directives)
 *
 * When passed a `Headers` instance, mutates and returns it; when passed a plain record,
 * returns a newly constructed `Headers` instance.
 */
export function applyEmbedHeaders(
  headers: Headers | Readonly<Record<string, string>>,
  options: ApplyEmbedHeadersOptions = {},
): Headers {
  const target = headers instanceof Headers ? headers : new Headers(headers)
  const frameAncestors = options.frameAncestors ?? EMBED_DEFAULT_FRAME_ANCESTORS
  const robotsTag = validateHeaderDirectiveValue(
    options.robotsTag ?? EMBED_DEFAULT_ROBOTS_TAG,
    'robotsTag',
    { allowComma: true },
  )

  target.delete('X-Frame-Options')
  target.set('X-Robots-Tag', robotsTag)
  target.set(
    'Content-Security-Policy',
    relaxCspFrameAncestors(target.get('Content-Security-Policy'), frameAncestors),
  )

  if (options.applySecurityDefaults !== false) {
    if (!target.has('X-Content-Type-Options')) {
      target.set('X-Content-Type-Options', 'nosniff')
    }
    if (!target.has('Referrer-Policy')) {
      target.set('Referrer-Policy', 'strict-origin-when-cross-origin')
    }
  }

  return target
}

/**
 * Clones a `Response` with embed framing & noindex headers applied.
 */
export function withEmbedResponse(
  response: Response,
  options: ApplyEmbedHeadersOptions = {},
): Response {
  const headers = new Headers(response.headers)
  applyEmbedHeaders(headers, options)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * Hono-compatible middleware that applies `applyEmbedHeaders` to responses
 * served for `?embed=1` requests (optionally scoped to `allowedPaths`).
 */
export function createEmbedMiddleware(
  options: EmbedMiddlewareOptions = {},
): (c: EmbedHonoContextLike, next: () => Promise<void>) => Promise<void> {
  const paramName = options.paramName ?? EMBED_DEFAULT_PARAM
  const allowedSet = Array.isArray(options.allowedPaths)
    ? new Set(options.allowedPaths.map(normalizePathname))
    : null
  const allowedFn = typeof options.allowedPaths === 'function' ? options.allowedPaths : null
  const allowAllPaths = options.allowAllPaths === true

  return async (c, next) => {
    await next()
    const rawUrl = c.req.raw?.url ?? c.req.url
    const parsed = parseUrlInput(rawUrl)
    if (!parsed || !isEmbedRequest(parsed, paramName)) {
      return
    }
    const normPath = normalizePathname(parsed.pathname)
    if (allowedSet) {
      if (!allowedSet.has(normPath)) {
        return
      }
    } else if (allowedFn) {
      if (!allowedFn(normPath, parsed)) {
        return
      }
    } else if (!allowAllPaths) {
      return
    }
    if (c.res) {
      c.res = withEmbedResponse(c.res, options)
    }
  }
}

/**
 * Builds a clean, XSS-safe copy-paste HTML embed snippet (`<iframe>` + optional
 * white-hat attribution backlink with UTM parameters).
 */
export function buildEmbedSnippet(options: BuildEmbedSnippetOptions): string {
  const srcParsed = parseSafeHttpUrl(options.srcUrl, 'srcUrl')
  const embedParam = (options.embedParam ?? EMBED_DEFAULT_PARAM).trim() || EMBED_DEFAULT_PARAM
  if (!srcParsed.searchParams.has(embedParam)) {
    srcParsed.searchParams.set(embedParam, '1')
  }

  const title = options.title.trim()
  if (!title) {
    throw new Error('buildEmbedSnippet requires a non-empty accessible `title`.')
  }

  const heightRaw = options.height ?? 560
  let heightAttr: string
  if (typeof heightRaw === 'number') {
    if (!Number.isFinite(heightRaw) || heightRaw <= 0) {
      throw new Error('Invalid height: numeric height must be a finite positive number.')
    }
    heightAttr = String(Math.max(100, Math.round(heightRaw)))
  } else {
    heightAttr = heightRaw.trim() || '560'
  }

  const widthRaw = options.width ?? '100%'
  let widthAttr: string
  if (typeof widthRaw === 'number') {
    if (!Number.isFinite(widthRaw) || widthRaw <= 0) {
      throw new Error('Invalid width: numeric width must be a finite positive number.')
    }
    widthAttr = String(Math.max(100, Math.round(widthRaw)))
  } else {
    widthAttr = widthRaw.trim() || '100%'
  }
  const loading = options.loading === 'eager' ? 'eager' : 'lazy'
  const sandboxAttr = options.sandbox?.trim()
    ? ` sandbox="${escapeHtml(options.sandbox.trim())}"`
    : ''

  const iframeHtml = `<iframe src="${escapeHtml(srcParsed.toString())}" title="${escapeHtml(title)}" width="${escapeHtml(widthAttr)}" height="${escapeHtml(heightAttr)}" loading="${loading}" referrerpolicy="strict-origin-when-cross-origin" style="border:0;border-radius:12px;overflow:hidden;"${sandboxAttr}></iframe>`

  const brandName = options.brandName?.trim()
  const brandUrlRaw = options.brandUrl?.trim()
  if (!brandName || !brandUrlRaw) {
    return iframeHtml
  }

  const brandParsed = parseSafeHttpUrl(brandUrlRaw, 'brandUrl')
  const utmSource = (options.utmSource ?? 'embed_widget').trim()
  const utmMedium = (options.utmMedium ?? 'referral').trim()
  if (utmSource && !brandParsed.searchParams.has('utm_source')) {
    brandParsed.searchParams.set('utm_source', utmSource)
  }
  if (utmMedium && !brandParsed.searchParams.has('utm_medium')) {
    brandParsed.searchParams.set('utm_medium', utmMedium)
  }
  if (options.utmCampaign?.trim() && !brandParsed.searchParams.has('utm_campaign')) {
    brandParsed.searchParams.set('utm_campaign', options.utmCampaign.trim())
  }

  const attributionHtml = `<p style="margin:6px 0 0;font-size:12px;color:#64748b;">Powered by <a href="${escapeHtml(brandParsed.toString())}" target="_blank" rel="noopener">${escapeHtml(brandName)}</a></p>`
  return `${iframeHtml}\n${attributionHtml}`
}
