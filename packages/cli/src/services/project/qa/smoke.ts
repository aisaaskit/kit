import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { EXIT_CODES, TargetEnvSchema, type AppGraph, type TargetEnv } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import {
  CliExecutionError,
  errorResult,
  gateFailedResult,
  okResult,
  withNormalizedCheckStatus,
  type CommandResult,
} from '../../../core/envelope.js'
import type { CommandContext } from '../../../core/registry.js'
import { getLinkedApp } from '../../../core/app-links.js'
import { fetchSafePublicUrl } from '../../discover/shared.js'
import {
  auditHtmlDocument,
  auditProjectSeoGeo,
  computeSeoGeoAuditScore,
  hasVideoObjectJsonLd,
  inspectLlmsTxtContent,
  type HtmlSmokeReport,
  type SeoCheckResult,
} from '../seo-audit.js'
import {
  WALKTHROUGH_DEFAULT_RETRY_COUNT,
  WALKTHROUGH_GOTO_TIMEOUT_MS,
  type FaviconProbeOutcome,
  type MachineEndpointCheckResult,
  type ServeDistFreshnessResult,
} from './types.js'
import { QA_SEO_SPEC, QA_SMOKE_SPEC } from './specs.js'
import {
  classifyAppGraphPages,
  fetchWithTransientRetry,
  fetchWithTransientSmokeRetry,
  formatSmokeNetworkCause,
  HTML_FAVICON_LINK_RE,
  inferProjectIdFromDir,
  inferSmokeTargetEnvFromUrl,
  isTransientHttpStatus,
  isTransientSmokeFetchError,
  mapWithConcurrency,
  normalizeRoutePath,
  resolveQaProjectDir,
  resolveSmokeTargetUrl,
  SMOKE_FETCH_RETRY_DELAYS_MS,
} from './shared.js'
import { ensureFreshDistForServe, withEphemeralLocalServer } from './server.js'
import {
  persistProjectEvidenceReceipt,
  resolveProjectReceiptMetadata,
  type EvidenceVerificationScope,
} from '../evidence-receipt.js'

async function probeOriginFaviconIco(
  origin: string,
  cache: Map<string, Promise<FaviconProbeOutcome>>,
): Promise<FaviconProbeOutcome> {
  const existing = cache.get(origin)
  if (existing) return existing
  const promise = (async (): Promise<FaviconProbeOutcome> => {
    const faviconUrl = new URL('/favicon.ico', origin).toString()
    try {
      let res = await fetchWithTransientSmokeRetry(faviconUrl, () => ({
        method: 'HEAD',
        headers: {
          'X-AISaaS-QA': '1',
          'User-Agent': 'AISaaS-QA-Smoke/1.0',
        },
        signal: AbortSignal.timeout(5000),
      }))
      if (res.status === 405 || res.status === 501) {
        res = await fetchWithTransientSmokeRetry(faviconUrl, () => ({
          method: 'GET',
          headers: {
            'X-AISaaS-QA': '1',
            'User-Agent': 'AISaaS-QA-Smoke/1.0',
          },
          signal: AbortSignal.timeout(5000),
        }))
      }
      return { status: res.status }
    } catch (err) {
      return { status: null, cause: formatSmokeNetworkCause(err) }
    }
  })()
  cache.set(origin, promise)
  return promise
}

async function evaluateLiveFaviconCheck(
  html: string,
  effectiveUrl: string,
  cache: Map<string, Promise<FaviconProbeOutcome>>,
): Promise<SeoCheckResult> {
  if (HTML_FAVICON_LINK_RE.test(html)) {
    return {
      id: 'smoke.favicon',
      passed: true,
      severity: 'error',
      message: 'Favicon declared via <link rel="icon"> in HTML.',
      details: { via: 'html_link' },
    }
  }
  const origin = new URL(effectiveUrl).origin
  const faviconUrl = new URL('/favicon.ico', origin).toString()
  const { status, cause } = await probeOriginFaviconIco(origin, cache)
  const passed = status !== null && status < 400
  return {
    id: 'smoke.favicon',
    passed,
    severity: 'error',
    message: passed
      ? `Favicon available at ${faviconUrl} (HTTP ${status}).`
      : `Missing favicon: no <link rel="icon"> in HTML and ${faviconUrl} returned ${
          status === null ? `network error${cause ? ` (${cause})` : ''}` : `HTTP ${status}`
        }.`,
    details: {
      via: 'favicon_ico',
      url: faviconUrl,
      status_code: status,
      ...(status === null && cause
        ? {
            stage: 'favicon_fetch',
            error_category: 'network',
            retryable: true,
            cause,
          }
        : {}),
    },
  }
}

export function evaluateOgImageCheck(targetDir: string): SeoCheckResult {
  const root = resolve(targetDir)
  const candidateFiles: string[] = []
  const pushIfExists = (absPath: string) => {
    if (existsSync(absPath) && !candidateFiles.includes(absPath)) {
      candidateFiles.push(absPath)
    }
  }

  // Primary HTML shell, layout & entry candidates (React+Vite index.html first)
  pushIfExists(resolve(root, 'index.html'))
  pushIfExists(resolve(root, 'web', 'src', 'layouts', 'BaseLayout.astro'))
  for (const layoutDir of [
    resolve(root, 'web', 'src', 'layouts'),
    resolve(root, 'src', 'layouts'),
    resolve(root, 'site', 'layouts'),
  ]) {
    if (!existsSync(layoutDir)) continue
    try {
      for (const entry of readdirSync(layoutDir).sort()) {
        if (entry.endsWith('.astro') || entry.endsWith('.tsx')) {
          pushIfExists(join(layoutDir, entry))
        }
      }
    } catch {
      // ignore
    }
  }

  for (const rel of [
    'index.html',
    'web/src/pages/HomePage.tsx',
    'web/src/pages/index.tsx',
    'web/src/pages/index.astro',
    'src/pages/index.astro',
    'site/pages/index.astro',
    'web/src/pages/index.html',
    'public/index.html',
    'worker/public/pages/home.html',
    'worker/public/index.html',
    'dist/index.html',
    'web/dist/index.html',
  ]) {
    pushIfExists(resolve(root, rel))
  }

  const OG_META_TAG_RE = /<meta\b[^>]*\b(?:property|name)\s*=\s*["']og:image["'][^>]*>/i
  const OG_CONTENT_STR_RE = /\bcontent\s*=\s*["']([^"']*)["']/i
  const OG_CONTENT_EXPR_RE = /\bcontent\s*=\s*\{([^}]+)\}/i
  const KIT_OG_HELPER_RE =
    /\b(?:buildPageHeadMeta|renderPageHeadHtml|buildSeoHead|buildPageSeoHead)\s*\([\s\S]{0,800}?\b(?:ogImage|ogImageUrl|image)\s*:/i

  for (const absFile of candidateFiles) {
    let content = ''
    try {
      content = readFileSync(absFile, 'utf8')
    } catch {
      continue
    }
    const relSource = relative(root, absFile).replace(/\\/g, '/')
    const tagMatch = OG_META_TAG_RE.exec(content)
    if (tagMatch) {
      const tag = tagMatch[0]
      const literalVal = OG_CONTENT_STR_RE.exec(tag)?.[1]?.trim()
      const exprVal = OG_CONTENT_EXPR_RE.exec(tag)?.[1]?.trim()
      const extractedValue = literalVal ?? (exprVal ? `{${exprVal}}` : null)

      let isPlaceholder = Boolean(extractedValue && /preview-placeholder/i.test(extractedValue))
      if (!isPlaceholder && exprVal) {
        // Check if the expression references a variable/default pointing to preview-placeholder in the same file
        const varNames = exprVal.match(/[a-zA-Z_$][a-zA-Z0-9_$]*/g) ?? []
        for (const vn of varNames) {
          const defRe = new RegExp(`\\b${vn}\\b[^\\n;]{0,120}preview-placeholder`, 'i')
          if (defRe.test(content)) {
            isPlaceholder = true
            break
          }
        }
      }

      const ogWidthMatch = /<meta\b[^>]*\b(?:property|name)\s*=\s*["']og:image:width["'][^>]*\bcontent\s*=\s*["'](\d+)["'][^>]*>/i.exec(content)
      const ogHeightMatch = /<meta\b[^>]*\b(?:property|name)\s*=\s*["']og:image:height["'][^>]*\bcontent\s*=\s*["'](\d+)["'][^>]*>/i.exec(content)
      const ogWidth = ogWidthMatch ? Number.parseInt(ogWidthMatch[1], 10) : null
      const ogHeight = ogHeightMatch ? Number.parseInt(ogHeightMatch[1], 10) : null
      const hasDimensionsMeta = ogWidth !== null && ogHeight !== null
      const matchesRecommended = hasDimensionsMeta ? ogWidth === 1200 && ogHeight === 630 : null

      if (isPlaceholder) {
        return {
          id: 'seo.og_image',
          passed: true,
          severity: 'warning',
          message: `og:image meta tag found in ${relSource}, but still points to preview-placeholder — replace with a branded 1200x630 social preview image before launch.`,
          details: {
            present: true,
            placeholder: true,
            source: relSource,
            value: extractedValue,
            width: ogWidth,
            height: ogHeight,
            has_dimensions_meta: hasDimensionsMeta,
            recommended_dimensions: '1200x630',
            matches_recommended_1200x630: matchesRecommended,
          },
        }
      }

      if (hasDimensionsMeta && !matchesRecommended) {
        return {
          id: 'seo.og_image',
          passed: true,
          severity: 'warning',
          message: `og:image meta tag found in ${relSource}, but declared dimensions ${ogWidth}x${ogHeight} differ from recommended 1200x630.`,
          details: {
            present: true,
            placeholder: false,
            source: relSource,
            value: extractedValue,
            width: ogWidth,
            height: ogHeight,
            has_dimensions_meta: true,
            recommended_dimensions: '1200x630',
            matches_recommended_1200x630: false,
          },
        }
      }

      return {
        id: 'seo.og_image',
        passed: true,
        severity: 'error',
        message: hasDimensionsMeta
          ? `og:image meta tag (1200x630) found in ${relSource}.`
          : `og:image meta tag found in ${relSource}.`,
        details: {
          present: true,
          placeholder: false,
          source: relSource,
          value: extractedValue,
          width: ogWidth,
          height: ogHeight,
          has_dimensions_meta: hasDimensionsMeta,
          recommended_dimensions: '1200x630',
          matches_recommended_1200x630: matchesRecommended,
        },
      }
    }

    const helperMatch = KIT_OG_HELPER_RE.exec(content)
    if (helperMatch) {
      const isPlaceholder = /preview-placeholder/i.test(helperMatch[0])
      return {
        id: 'seo.og_image',
        passed: true,
        severity: isPlaceholder ? 'warning' : 'error',
        message: isPlaceholder
          ? `og:image configured via @aisaaskit/kit/seo in ${relSource}, but still points to preview-placeholder — replace with a branded 1200x630 social preview image before launch.`
          : `og:image configured via @aisaaskit/kit/seo in ${relSource}.`,
        details: {
          present: true,
          placeholder: isPlaceholder,
          source: relSource,
          via: 'kit_seo_helper',
        },
      }
    }
  }

  return {
    id: 'seo.og_image',
    passed: true,
    severity: 'warning',
    message:
      'Warning: missing <meta property="og:image"> in index.html, layout/entry templates, or built HTML — add a 1200x630 og:image meta tag for rich social sharing previews.',
    details: {
      present: false,
      placeholder: false,
      warning: true,
    },
  }
}

/**
 * Matches thin HTML5 game play shells (`/games/<slug>/play`) that explicitly use
 * `noindex, follow` in production so guide pages own search indexing.
 */
export function isExplicitThinPlayRoute(pathname: string): boolean {
  return /^\/games\/[^/]+\/play\/?$/i.test(pathname.trim())
}

const PRIVATE_NOINDEX_EXACT_ROUTES = new Set([
  '/account',
  '/billing',
  '/login',
  '/logout',
  '/signup',
  '/manage',
  '/admin',
  '/app',
  '/dashboard',
  '/settings',
  '/404',
])

const PRIVATE_NOINDEX_PREFIXES = [
  '/account/',
  '/billing/',
  '/manage/',
  '/portal/',
  '/admin/',
  '/app/',
  '/dashboard/',
  '/settings/',
] as const

function normalizePrivateRoutePathname(urlOrPath: string): string {
  let rawPathname = urlOrPath.trim()
  if (/^https?:\/\//i.test(rawPathname)) {
    try {
      rawPathname = new URL(rawPathname).pathname
    } catch {
      rawPathname = rawPathname.split(/[?#]/)[0] ?? ''
    }
  } else {
    rawPathname = rawPathname.split(/[?#]/)[0] ?? ''
  }
  if (!rawPathname) return ''
  const withLeadingSlash = rawPathname.startsWith('/') ? rawPathname : `/${rawPathname}`
  const collapsed = withLeadingSlash.replace(/\/{2,}/g, '/')
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '').toLowerCase() : '/'
}

/**
 * Matches standard private/authenticated/utility app routes that are intentionally
 * `noindex, nofollow` in production and may render short guest gates (<60 SSR words).
 * Public indexable routes (`/`, `/pricing`, `/about`, `/vs/*`, `/*-checklist`, etc.)
 * always return `false`.
 */
export function isPrivateNoindexAppRoute(pathname: string): boolean {
  const normalized = normalizePrivateRoutePathname(pathname)
  if (!normalized) return false
  if (PRIVATE_NOINDEX_EXACT_ROUTES.has(normalized)) return true
  return PRIVATE_NOINDEX_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

/**
 * Exempts standard private/app noindex routes from production `smoke.noindex` failure
 * and the public SEO 60-word SSR floor during `project qa smoke` / `live-smoke`, while keeping
 * HTTP 200, canonical, title, zero_undefined, FAQ JSON-LD, and sandbox noindex checks enforced.
 */
export function applyPrivateAppRouteSmokeExemptions(
  report: HtmlSmokeReport,
  urlOrPath: string,
  opts?: { explicitAllowNoindex?: boolean; requireNoindex?: boolean },
): HtmlSmokeReport {
  const normalizedPath = normalizePrivateRoutePathname(urlOrPath)
  if (!isPrivateNoindexAppRoute(normalizedPath)) {
    return report
  }

  let modified = false
  const updatedChecks = report.checks.map((check) => {
    if (
      check.id === 'smoke.noindex' &&
      opts?.explicitAllowNoindex !== false &&
      !opts?.requireNoindex
    ) {
      modified = true
      return {
        ...check,
        passed: true,
        status: 'pass' as const,
        message: report.metrics.noindex
          ? `Private/app route (${normalizedPath}) is exempt from production noindex failure (noindex detected).`
          : `Private/app route (${normalizedPath}) allows noindex (no noindex directive detected).`,
        details: {
          ...(check.details ?? {}),
          private_app_route: true,
          exempt_route: normalizedPath,
        },
      }
    }
    if (check.id === 'smoke.ssr_word_count' && !check.passed) {
      modified = true
      return {
        ...check,
        passed: true,
        status: 'pass' as const,
        severity: 'error' as const,
        message: `Private/app route (${normalizedPath}) is exempt from public SEO 60-word SSR floor (observed ${report.metrics.ssr_word_count} words).`,
        details: {
          ...(check.details ?? {}),
          private_app_route: true,
          exempt_route: normalizedPath,
          ssr_word_count: report.metrics.ssr_word_count,
          min_words_exempt: true,
          not_applicable: true,
        },
      }
    }
    return check
  })

  if (!modified) return report
  return {
    ...report,
    checks: updatedChecks,
    passed: updatedChecks.every((c) => c.passed),
  }
}

export function robotsPolicy(url: string, env?: string, explicitAllowNoindex?: boolean) {
  let local = false
  let pathname = '/'
  try {
    const parsed = new URL(url)
    local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
    pathname = parsed.pathname
  } catch {
    local = false
  }
  if (env === 'production' && explicitAllowNoindex === undefined && isExplicitThinPlayRoute(pathname)) {
    return {
      requireNoindex: true,
      allowNoindex: true,
      noindexRule: 'thin_play_route' as const,
    }
  }
  if (explicitAllowNoindex === undefined && isPrivateNoindexAppRoute(pathname)) {
    return {
      requireNoindex: env === 'sandbox',
      allowNoindex: true,
      privateAppRoute: true as const,
    }
  }
  const allowNoindex =
    explicitAllowNoindex !== undefined
      ? explicitAllowNoindex
      : env === 'sandbox' || (env !== 'production' && (env === 'local' || local))
  return {
    requireNoindex: env === 'sandbox' && explicitAllowNoindex !== false,
    allowNoindex,
  }
}

export function evaluateSandboxRobotsTxt(
  robotsUrl: string,
  statusCode: number | null,
  body: string | null,
): {
  id: 'smoke.sandbox_robots_txt'
  passed: boolean
  severity: 'error' | 'warning'
  message: string
  details: Record<string, unknown>
} {
  if (statusCode === null || statusCode < 200 || statusCode >= 300 || body === null) {
    return {
      id: 'smoke.sandbox_robots_txt',
      passed: true,
      severity: 'warning',
      message:
        statusCode === null
          ? `Sandbox /robots.txt could not be fetched (${robotsUrl}); no explicit "Allow: /" detected.`
          : `Sandbox /robots.txt returned HTTP ${statusCode}; no explicit "Allow: /" detected.`,
      details: { url: robotsUrl, status_code: statusCode },
    }
  }

  const lines = body
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter(Boolean)

  const hasDisallowRoot = lines.some((line) => /^disallow\s*:\s*\/\s*$/i.test(line))
  const hasAllowRoot = lines.some((line) => /^allow\s*:\s*\/\s*$/i.test(line))

  if (hasAllowRoot && !hasDisallowRoot) {
    return {
      id: 'smoke.sandbox_robots_txt',
      passed: false,
      severity: 'error',
      message:
        'Sandbox /robots.txt explicitly allows indexing ("Allow: /") without "Disallow: /". Serve "Disallow: /" on sandbox.',
      details: {
        url: robotsUrl,
        status_code: statusCode,
        has_allow_root: true,
        has_disallow_root: false,
      },
    }
  }

  return {
    id: 'smoke.sandbox_robots_txt',
    passed: true,
    severity: 'error',
    message: hasDisallowRoot
      ? 'Sandbox /robots.txt blocks indexing with "Disallow: /".'
      : 'Sandbox /robots.txt does not explicitly "Allow: /" (no indexing leak detected).',
    details: {
      url: robotsUrl,
      status_code: statusCode,
      has_allow_root: hasAllowRoot,
      has_disallow_root: hasDisallowRoot,
    },
  }
}

const NON_HTML_SITEMAP_EXT = /\.(?:xml|json|zip|gz|png|jpe?g|webp|gif|svg|ico|pdf|txt|js|mjs|css|woff2?|mp3|mp4|wav|csv)$/i

export function parseSitemapXml(
  xml: string,
  baseOrigin: string,
): { isIndex: boolean; childSitemaps: string[]; paths: string[] } {
  const isIndex = /<\s*(?:[a-z0-9_-]+:)?sitemapindex\b/i.test(xml)
  const locs: string[] = []
  const locRe = /<\s*(?:[a-z0-9_-]+:)?loc\s*>([\s\S]*?)<\s*\/\s*(?:[a-z0-9_-]+:)?loc\s*>/gi
  let m: RegExpExecArray | null
  while ((m = locRe.exec(xml)) !== null) {
    const raw = m[1]
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .trim()
    if (raw) locs.push(raw)
  }
  if (isIndex) {
    return { isIndex: true, childSitemaps: Array.from(new Set(locs)), paths: [] }
  }
  const paths = new Set<string>()
  for (const loc of locs) {
    try {
      const u = new URL(loc, baseOrigin)
      if (u.origin !== baseOrigin) continue
      if (NON_HTML_SITEMAP_EXT.test(u.pathname)) continue
      paths.add(normalizeRoutePath(u.pathname))
    } catch {
      // ignore invalid URL entries
    }
  }
  return { isIndex: false, childSitemaps: [], paths: Array.from(paths) }
}

export async function discoverSitemapPaths(
  sitemapSpec: string | true,
  baseOrigin: string,
  cwd: string,
  maxPages = 100,
  fetchImpl: typeof fetch = fetch,
): Promise<{ sitemapUrl: string; discoveredCount: number; paths: string[]; sitemapXml: string }> {
  const target =
    sitemapSpec === true
      ? new URL('/sitemap.xml', baseOrigin).toString()
      : sitemapSpec.trim()

  const loadXml = async (source: string): Promise<string> => {
    if (!/^https?:\/\//i.test(source)) {
      const abs = resolve(cwd, source)
      if (!existsSync(abs)) {
        throw new CliExecutionError({
          code: 'SITEMAP_NOT_FOUND',
          category: 'args',
          reason: `Local sitemap file "${source}" not found.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      return readFileSync(abs, 'utf8')
    }
    const res = await fetchImpl(source, {
      headers: { 'X-AISaaS-QA': '1', 'User-Agent': 'AISaaS-QA-Smoke/1.0' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      throw new CliExecutionError({
        code: 'SITEMAP_FETCH_FAILED',
        category: 'network',
        reason: `Failed to fetch sitemap "${source}" (HTTP ${res.status}).`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable: true,
      })
    }
    return res.text()
  }

  const rootXml = await loadXml(target)
  const xmlParts: string[] = [rootXml]
  const parsed = parseSitemapXml(rootXml, baseOrigin)
  const allPaths = new Set<string>(parsed.paths)
  if (parsed.isIndex) {
    for (const childUrl of parsed.childSitemaps.slice(0, 10)) {
      try {
        const childXml = await loadXml(childUrl)
        xmlParts.push(childXml)
        const childParsed = parseSitemapXml(childXml, baseOrigin)
        for (const p of childParsed.paths) allPaths.add(p)
      } catch {
        // tolerate individual failing child sitemap while still scanning reachable entries
      }
    }
  }
  const ordered = Array.from(allPaths)
  return {
    sitemapUrl: target,
    discoveredCount: ordered.length,
    paths: ordered.slice(0, maxPages),
    sitemapXml: xmlParts.join('\n'),
  }
}

const VERIFICATION_MACHINE_ASSET_PATHS = [
  '/sitemap.xml',
  '/robots.txt',
  '/llms.txt',
  '/.well-known/mcp/server-card.json',
] as const

const GOOGLE_VERIFICATION_HTML_RE = /^google[^/]*\.html$/i

export function discoverMachineAndVerificationEndpoints(
  dir: string,
  precompiledGraph?: AppGraph,
): string[] {
  const found = new Set<string>()
  const publicDirs = [
    resolve(dir, 'public'),
    resolve(dir, 'web', 'public'),
    resolve(dir, 'worker', 'public'),
  ]

  for (const pubDir of publicDirs) {
    if (!existsSync(pubDir)) continue
    for (const rel of ['sitemap.xml', 'robots.txt', 'llms.txt', '.well-known/mcp/server-card.json']) {
      if (existsSync(resolve(pubDir, rel))) {
        found.add(`/${rel}`)
      }
    }
    try {
      for (const entry of readdirSync(pubDir)) {
        if (GOOGLE_VERIFICATION_HTML_RE.test(entry)) {
          found.add(`/${entry}`)
        }
      }
    } catch {
      // ignore unreadable public dir
    }
  }

  if (precompiledGraph) {
    const exactSet = new Set<string>(VERIFICATION_MACHINE_ASSET_PATHS)
    for (const node of precompiledGraph.nodes) {
      if (node.kind !== 'page') continue
      const normalized = normalizeRoutePath(node.name)
      if (
        exactSet.has(normalized) ||
        GOOGLE_VERIFICATION_HTML_RE.test(normalized.replace(/^\/+/, ''))
      ) {
        found.add(normalized)
      }
    }
  }

  return Array.from(found).sort()
}

export async function checkMachineAndVerificationEndpoints(
  baseUrl: string,
  endpoints: readonly string[],
  fetchImpl: typeof fetch = fetch,
  opts?: {
    timeoutMs?: number
    maxRetries?: number
    retryBaseDelayMs?: number
  },
): Promise<{
  passed: boolean
  checks: MachineEndpointCheckResult[]
  failures: string[]
}> {
  if (endpoints.length === 0) {
    return { passed: true, checks: [], failures: [] }
  }
  const baseOrigin = new URL(baseUrl).origin
  const checks = await mapWithConcurrency([...endpoints], 4, async (ep): Promise<MachineEndpointCheckResult> => {
    const normalized = normalizeRoutePath(ep)
    const targetUrl = new URL(normalized, baseOrigin).toString()
    try {
      const res = await fetchWithTransientRetry(
        targetUrl,
        {
          method: 'GET',
          redirect: 'manual',
          headers: { 'X-AISaaS-QA': '1' },
        },
        {
          fetchImpl,
          timeoutMs: opts?.timeoutMs ?? WALKTHROUGH_GOTO_TIMEOUT_MS,
          maxRetries: opts?.maxRetries ?? WALKTHROUGH_DEFAULT_RETRY_COUNT,
          baseDelayMs: opts?.retryBaseDelayMs,
        },
      )
      const loc = res.headers?.get?.('location') ?? null
      const ct = res.headers?.get?.('content-type') ?? ''
      if (res.status === 200) {
        if (/\.(?:txt|xml|html)$/i.test(normalized)) {
          const bodyText = typeof res.text === 'function' ? await res.text() : ''
          const hasNonAscii = /[^\x00-\x7F]/.test(bodyText)
          const mediaType = ct.split(';')[0]?.trim().toLowerCase() ?? ''
          const isTextOrXml = mediaType.startsWith('text/') || mediaType === 'application/xml'
          const hasUtf8Charset = /;\s*charset\s*=\s*["']?utf-8["']?(?:\s*;|\s*$)/i.test(ct)
          if (hasNonAscii && isTextOrXml && !hasUtf8Charset) {
            return {
              path: normalized,
              url: targetUrl,
              status: 200,
              passed: false,
              content_type: ct || null,
              message: `${normalized} contains UTF-8 characters but Content-Type "${ct}" omits charset=utf-8 (causes browser mojibake)`,
            }
          }
        }
        return {
          path: normalized,
          url: targetUrl,
          status: 200,
          passed: true,
          ...(ct ? { content_type: ct } : {}),
          message: `${normalized} returned HTTP 200`,
        }
      }
      if (res.status >= 300 && res.status < 400) {
        return {
          path: normalized,
          url: targetUrl,
          status: res.status,
          passed: false,
          redirect_location: loc,
          message: `${normalized} returned HTTP ${res.status} redirect${loc ? ` -> ${loc}` : ''} (expected HTTP 200 without redirect)`,
        }
      }
      return {
        path: normalized,
        url: targetUrl,
        status: res.status,
        passed: false,
        message: `${normalized} returned HTTP ${res.status} (expected HTTP 200)`,
      }
    } catch (err) {
      return {
        path: normalized,
        url: targetUrl,
        status: 0,
        passed: false,
        message: `${normalized} network error: ${formatSmokeNetworkCause(err)}`,
      }
    }
  })

  const failures = checks.filter((c) => !c.passed).map((c) => c.message)
  return {
    passed: failures.length === 0,
    checks,
    failures,
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const SAFE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

async function fetchSameOriginOrSafePublicUrl(
  rawUrl: string,
  baseOrigin: string,
  init: RequestInit,
  fetchFn: typeof fetch,
  timeoutMs = 10_000,
): Promise<Response> {
  const parsedOrigin = new URL(baseOrigin).origin
  const parsedTarget = new URL(rawUrl, `${parsedOrigin}/`)
  const isSameOrigin = parsedTarget.origin === parsedOrigin
  const isLoopbackOrigin = LOOPBACK_HOSTS.has(new URL(parsedOrigin).hostname.toLowerCase())

  const buildHeaders = (includeQa: boolean): Headers => {
    const h = new Headers(init.headers)
    if (!includeQa) {
      h.delete('x-aisaas-qa')
    }
    return h
  }

  if (isSameOrigin && isLoopbackOrigin) {
    let currentUrl = parsedTarget
    let currentHeaders = buildHeaders(true)
    const deadline = Date.now() + timeoutMs
    for (let hop = 0; hop <= 3; hop += 1) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      }
      const res = await fetchFn(currentUrl.toString(), {
        ...init,
        headers: currentHeaders,
        redirect: 'manual',
        signal: AbortSignal.timeout(remaining),
      })
      if (!SAFE_REDIRECT_STATUSES.has(res.status)) {
        return res
      }
      const location = res.headers.get('location')
      if (!location) return res
      await res.body?.cancel().catch(() => {})
      if (hop >= 3) {
        throw new Error(`Too many redirects fetching ${rawUrl}`)
      }
      const nextUrl = new URL(location, currentUrl)
      if (nextUrl.origin !== parsedOrigin) {
        return fetchSafePublicUrl(
          nextUrl.toString(),
          { ...init, headers: buildHeaders(false) },
          Math.max(1, deadline - Date.now()),
          fetchFn,
          Math.max(0, 3 - hop - 1),
        )
      }
      currentUrl = nextUrl
      currentHeaders = buildHeaders(true)
    }
  }

  return fetchSafePublicUrl(
    parsedTarget.toString(),
    { ...init, headers: buildHeaders(isSameOrigin) },
    timeoutMs,
    fetchFn,
  )
}

export async function collectSampleSitemapCandidates(
  sitemapXml: string,
  origin: string,
  primaryPathname: string,
  opts: { cwd?: string; fetchImpl?: typeof fetch; maxDiscovered?: number } = {},
): Promise<Array<{ url: string; path: string; depth: number }>> {
  const parsedRoot = parseSitemapXml(sitemapXml, origin)
  let paths: string[] = parsedRoot.paths
  if (parsedRoot.isIndex) {
    const baseFetch = opts.fetchImpl ?? globalThis.fetch
    const safeFetch: typeof fetch = (input, init) =>
      fetchSameOriginOrSafePublicUrl(String(input), origin, init ?? {}, baseFetch, 15_000)
    try {
      const discovered = await discoverSitemapPaths(
        true,
        origin,
        opts.cwd ?? process.cwd(),
        opts.maxDiscovered ?? 500,
        safeFetch,
      )
      paths = discovered.paths
    } catch {
      paths = []
    }
  }

  const normalizedPrimary = normalizeRoutePath(primaryPathname)
  const seenPaths = new Set<string>([normalizedPrimary])
  const candidates: Array<{ url: string; path: string; depth: number }> = []
  for (const rawPath of paths) {
    const normPath = normalizeRoutePath(rawPath)
    if (seenPaths.has(normPath)) continue
    seenPaths.add(normPath)
    const depth = normPath.split('/').filter(Boolean).length
    candidates.push({
      url: new URL(normPath, `${origin}/`).toString(),
      path: normPath,
      depth,
    })
  }
  candidates.sort((a, b) => b.depth - a.depth || a.path.localeCompare(b.path))
  return candidates
}

export async function auditReportsIndexVideoLinkage(
  origin: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<SeoCheckResult | null> {
  const qaHeaders = { 'X-AISaaS-QA': '1', 'User-Agent': 'aisaaskit-qa-video-linkage/1.0' }
  const normalizedOrigin = origin.replace(/\/+$/, '')
  const indexUrl = new URL('/reports/index.json', `${normalizedOrigin}/`).toString()
  let parsed: unknown
  try {
    const res = await fetchSameOriginOrSafePublicUrl(
      indexUrl,
      normalizedOrigin,
      { headers: qaHeaders },
      fetchFn,
      8_000,
    )
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return null
    }
    const ct = (res.headers.get('content-type') ?? '').toLowerCase()
    const raw = await res.text()
    if (!ct.includes('json') && !raw.trim().startsWith('[') && !raw.trim().startsWith('{')) {
      return null
    }
    parsed = JSON.parse(raw)
  } catch {
    return null
  }

  const rawItems: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? Array.isArray((parsed as { reports?: unknown[] }).reports)
        ? (parsed as { reports: unknown[] }).reports
        : Array.isArray((parsed as { items?: unknown[] }).items)
          ? (parsed as { items: unknown[] }).items
          : []
      : []

  const videoEntries = rawItems
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
    .map((item) => ({
      id: typeof item.id === 'string' ? item.id : typeof item.slug === 'string' ? item.slug : undefined,
      video_url: typeof item.video_url === 'string' ? item.video_url.trim() : '',
      canonical_url:
        typeof item.canonical_url === 'string' && item.canonical_url.trim()
          ? item.canonical_url.trim()
          : typeof item.url === 'string' && item.url.trim()
            ? item.url.trim()
            : null,
    }))
    .filter((e) => e.video_url.length > 0)

  if (videoEntries.length === 0) return null

  const checkedItems: Array<{
    id?: string
    video_url: string
    video_status: number
    range_ok: boolean
    canonical_url: string | null
    canonical_status: number | null
    has_video_object_jsonld: boolean | null
    ok: boolean
    errors: string[]
  }> = []
  const failures: string[] = []

  for (const entry of videoEntries.slice(0, 10)) {
    const errors: string[] = []
    let resolvedVideoUrl = entry.video_url
    try {
      resolvedVideoUrl = new URL(entry.video_url, `${origin.replace(/\/+$/, '')}/`).toString()
    } catch {
      errors.push(`invalid video_url "${entry.video_url}"`)
    }

    let videoStatus = 0
    if (errors.length === 0) {
      let vRes: Response | null = null
      try {
        vRes = await fetchSameOriginOrSafePublicUrl(
          resolvedVideoUrl,
          normalizedOrigin,
          {
            method: 'GET',
            headers: { ...qaHeaders, Range: 'bytes=0-1023' },
          },
          fetchFn,
          10_000,
        )
        videoStatus = vRes.status
      } catch (err) {
        videoStatus = 0
        if (err instanceof CliExecutionError && err.code === 'UNSAFE_PUBLIC_URL') {
          errors.push(`video_url ${resolvedVideoUrl} blocked by SSRF guard: ${err.reason}`)
        }
      } finally {
        await vRes?.body?.cancel().catch(() => {})
      }
      if (errors.length === 0 && videoStatus !== 200 && videoStatus !== 206) {
        errors.push(`video_url ${resolvedVideoUrl} returned HTTP ${videoStatus} (expected 200 or 206 Range)`)
      }
    }

    let canonicalStatus: number | null = null
    let hasVideoJsonLd: boolean | null = null
    if (entry.canonical_url) {
      let cRes: Response | null = null
      try {
        const resolvedCanon = new URL(entry.canonical_url, `${normalizedOrigin}/`).toString()
        cRes = await fetchSameOriginOrSafePublicUrl(
          resolvedCanon,
          normalizedOrigin,
          {
            method: 'GET',
            headers: qaHeaders,
          },
          fetchFn,
          10_000,
        )
        canonicalStatus = cRes.status
        if (!cRes.ok) {
          await cRes.body?.cancel().catch(() => {})
          hasVideoJsonLd = false
          errors.push(`canonical_url ${resolvedCanon} returned HTTP ${cRes.status}`)
        } else {
          const html = await cRes.text()
          hasVideoJsonLd = hasVideoObjectJsonLd(html)
          if (!hasVideoJsonLd) {
            errors.push(`canonical_url ${resolvedCanon} is missing VideoObject JSON-LD`)
          }
        }
      } catch (err) {
        await cRes?.body?.cancel().catch(() => {})
        canonicalStatus = 0
        hasVideoJsonLd = false
        errors.push(
          err instanceof CliExecutionError && err.code === 'UNSAFE_PUBLIC_URL'
            ? `canonical_url ${entry.canonical_url} blocked by SSRF guard: ${err.reason}`
            : `canonical_url ${entry.canonical_url} failed to fetch`,
        )
      }
    }

    const ok = errors.length === 0
    if (!ok) {
      failures.push(...errors)
    }
    checkedItems.push({
      ...(entry.id ? { id: entry.id } : {}),
      video_url: resolvedVideoUrl,
      video_status: videoStatus,
      range_ok: videoStatus === 200 || videoStatus === 206,
      canonical_url: entry.canonical_url,
      canonical_status: canonicalStatus,
      has_video_object_jsonld: hasVideoJsonLd,
      ok,
      errors,
    })
  }

  return {
    id: 'seo.reports_video_linkage',
    passed: failures.length === 0,
    severity: 'error',
    message:
      failures.length === 0
        ? `Verified ${checkedItems.length} /reports/index.json video_url entry(s) (200/206 Range + VideoObject JSON-LD).`
        : `/reports/index.json video_url linkage failed (${failures.length} issue(s)): ${failures.slice(0, 3).join('; ')}`,
    details: {
      index_url: indexUrl,
      checked_count: checkedItems.length,
      items: checkedItems,
      failures,
    },
  }
}

export async function handleQaSmoke(ctx: CommandContext): Promise<CommandResult> {
  let urlArg = getStringFlag(ctx.flags, 'url')
  const fileArg = getStringFlag(ctx.flags, 'file')
  const appId = ctx.project ?? getStringFlag(ctx.flags, 'project')
  const dir = resolveQaProjectDir(ctx)
  const resolvedProjectId = appId ?? inferProjectIdFromDir(dir)
  if (resolvedProjectId && !ctx.flags.project) {
    ctx.flags.project = resolvedProjectId
  }
  const pathsArg = getStringFlag(ctx.flags, 'paths')
  const allPagesFlag = getBooleanFlag(ctx.flags, 'all-pages')
  const sitemapFlag = getBooleanFlag(ctx.flags, 'sitemap')
  const sitemapUrlArg = getStringFlag(ctx.flags, 'sitemap-url')?.trim()
  const sitemapSpec: string | true | null = sitemapUrlArg ? sitemapUrlArg : sitemapFlag ? true : null
  const maxPagesFlag = Math.max(
    1,
    Math.min(500, Number(getStringFlag(ctx.flags, 'max-pages') ?? 100) || 100),
  )
  const serveFlag = getBooleanFlag(ctx.flags, 'serve')
  const noBuildFlag = getBooleanFlag(ctx.flags, 'no-build')
  const envRaw = ctx.env ?? getStringFlag(ctx.flags, 'env')
  let targetEnv: TargetEnv | undefined
  if (envRaw !== undefined) {
    const parsedEnv = TargetEnvSchema.safeParse(envRaw)
    if (!parsedEnv.success) {
      throw new CliExecutionError({
        code: 'INVALID_ENV',
        category: 'args',
        reason: `Invalid --env "${envRaw}". Expected local, sandbox, or production.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    targetEnv = parsedEnv.data
  }

  if (fileArg && (pathsArg || allPagesFlag || sitemapSpec || serveFlag)) {
    throw new CliExecutionError({
      code: 'CONFLICTING_SMOKE_FLAGS',
      category: 'args',
      reason: '--file cannot be combined with --paths, --all-pages, --sitemap, or --serve.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const explicitAllowNoindex =
    ctx.flags['allow-noindex'] !== undefined
      ? getBooleanFlag(ctx.flags, 'allow-noindex')
      : undefined

  let resolvedFrom: 'flag' | 'file' | 'releases' | 'config' | 'wrangler' | 'app_links' | 'serve' = fileArg
    ? 'file'
    : serveFlag && !urlArg
      ? 'serve'
      : 'flag'

  if (!urlArg && !fileArg && !serveFlag && targetEnv) {
    const auto = resolveSmokeTargetUrl(dir, targetEnv, resolvedProjectId)
    if (auto) {
      urlArg = auto.url
      resolvedFrom = auto.source
    }
  }

  if (!urlArg && !fileArg && !serveFlag && (!targetEnv || targetEnv === 'production')) {
    const linkedDomain = resolvedProjectId ? getLinkedApp(resolvedProjectId)?.domain : undefined
    if (linkedDomain && linkedDomain.trim().length > 0) {
      const cleanHost = linkedDomain.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
      urlArg = `https://${cleanHost}`
      resolvedFrom = 'app_links'
    }
  }

  let inferredTargetEnv: TargetEnv | undefined
  if (urlArg && !targetEnv) {
    const inferred = inferSmokeTargetEnvFromUrl(urlArg, dir)
    if (inferred) {
      targetEnv = inferred
      inferredTargetEnv = inferred
      if (!ctx.flags.env) {
        ctx.flags.env = inferred
      }
    }
  }

  if (!urlArg && !fileArg && !serveFlag) {
    throw new CliExecutionError({
      code: 'MISSING_SMOKE_TARGET',
      category: 'args',
      reason:
        'project qa smoke requires --url <url>, --serve, --file <html-file>, --project <project> with a linked domain (`aisaaskit project link`), or --env <sandbox|production> with a deployed URL in .aisaas/state/releases.json, .aisaas/releases.json, aisaas.config.ts, or wrangler.jsonc.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  let requestedPaths: string[] | null = null
  let skippedNonHtmlPaths: string[] = []
  let skippedDynamicPaths: string[] = []
  if (pathsArg || allPagesFlag) {
    const pathSet = new Set<string>()
    if (allPagesFlag) {
      const classified = classifyAppGraphPages(dir)
      for (const p of classified.html_pages) pathSet.add(p)
      skippedNonHtmlPaths = classified.non_html_paths
      skippedDynamicPaths = classified.dynamic_paths
    }
    if (pathsArg) {
      for (const segment of pathsArg.split(',')) {
        const trimmed = segment.trim()
        if (!trimmed) continue
        pathSet.add(normalizeRoutePath(trimmed))
      }
    }
    requestedPaths = pathSet.size > 0 ? Array.from(pathSet) : ['/']
  }

  const runSmokeCheck = async (
    resolvedBaseUrl?: string,
    effectiveEnv?: TargetEnv,
    serveBuildInfo?: ServeDistFreshnessResult,
  ) => {
    const serveDistFields = serveBuildInfo?.stale_dist_detected
      ? {
          stale_dist_detected: true,
          rebuilt_stale_dist: serveBuildInfo.rebuilt_stale_dist,
          stale_files_sample: serveBuildInfo.stale_files_sample,
          ...(serveBuildInfo.warning ? { stale_dist_warning: serveBuildInfo.warning } : {}),
        }
      : {}
    const serveNotices = serveBuildInfo?.warning ? [serveBuildInfo.warning] : []
    const faviconProbeCache = new Map<string, Promise<FaviconProbeOutcome>>()
    const sitemapXmlCache = new Map<string, Promise<string | null>>()
    const getSitemapXmlForOrigin = (originUrl: string): Promise<string | null> => {
      let origin: string
      try {
        origin = new URL(originUrl).origin
      } catch {
        return Promise.resolve(null)
      }
      const existing = sitemapXmlCache.get(origin)
      if (existing) return existing
      const pending = (async () => {
        try {
          const res = await fetch(`${origin}/sitemap.xml`, {
            headers: {
              'X-AISaaS-QA': '1',
              'User-Agent': 'AISaaS-QA-Smoke/1.0',
            },
            signal: AbortSignal.timeout(10_000),
          })
          return res.ok ? await res.text() : null
        } catch {
          return null
        }
      })()
      sitemapXmlCache.set(origin, pending)
      return pending
    }

    interface SmokeNetworkFailure {
      stage: 'fetch' | 'favicon_fetch'
      error_category: 'network'
      retryable: true
      cause: string
    }

    const checkLiveUrl = async (
      targetUrlStr: string,
      relPath?: string,
    ): Promise<{
      report: HtmlSmokeReport
      policy: ReturnType<typeof robotsPolicy>
      networkFailure?: SmokeNetworkFailure
    }> => {
      const tagged = new URL(targetUrlStr)
      if (!tagged.searchParams.has('utm_source')) {
        tagged.searchParams.set('utm_source', 'qa')
      }
      const effectiveUrl = tagged.toString()
      const policy = robotsPolicy(effectiveUrl, effectiveEnv, explicitAllowNoindex)

      let robotsHeader: string | null = null
      let statusCode = 0
      let html = ''
      let fetchErr: unknown = undefined
      let fetchOk = false
      for (let attempt = 0; attempt <= SMOKE_FETCH_RETRY_DELAYS_MS.length; attempt++) {
        try {
          const res = await fetch(effectiveUrl, {
            headers: {
              'X-AISaaS-QA': '1',
              'User-Agent': 'AISaaS-QA-Smoke/1.0',
            },
            signal: AbortSignal.timeout(15_000),
          })
          robotsHeader = res.headers.get('x-robots-tag')
          statusCode = res.status
          html = await res.text()
          fetchOk = true
          break
        } catch (err) {
          fetchErr = err
          const delayMs = SMOKE_FETCH_RETRY_DELAYS_MS[attempt]
          if (delayMs !== undefined && isTransientSmokeFetchError(err)) {
            await new Promise((r) => setTimeout(r, delayMs))
            continue
          }
          break
        }
      }
      if (!fetchOk) {
        const cause = formatSmokeNetworkCause(fetchErr)
        const networkFailure: SmokeNetworkFailure = {
          stage: 'fetch',
          error_category: 'network',
          retryable: true,
          cause,
        }
        const report: HtmlSmokeReport = {
          url: effectiveUrl,
          status_code: 0,
          passed: false,
          score: 0,
          grade: 'F',
          checks: [
            {
              id: 'smoke.fetch',
              passed: false,
              severity: 'error',
              message: `Network error fetching ${effectiveUrl}: ${cause}`,
              details: {
                ...(relPath ? { path: relPath } : {}),
                url: effectiveUrl,
                ...networkFailure,
              },
            },
          ],
          metrics: {
            title: '',
            title_length: 0,
            canonical: null,
            noindex: false,
            ssr_word_count: 0,
            faq_jsonld_count: 0,
          },
        }
        return { report, policy, networkFailure }
      }

      const sitemapXml = await getSitemapXmlForOrigin(effectiveUrl)
      const report = applyPrivateAppRouteSmokeExemptions(
        auditHtmlDocument(html, {
          url: effectiveUrl,
          statusCode,
          robotsHeader,
          sitemapXml,
          ...policy,
        }),
        effectiveUrl,
        { explicitAllowNoindex, requireNoindex: policy.requireNoindex },
      )

      const faviconCheck = await evaluateLiveFaviconCheck(html, effectiveUrl, faviconProbeCache)
      const existingFaviconIdx = report.checks.findIndex((c) => c.id === 'smoke.favicon')
      if (existingFaviconIdx >= 0) {
        report.checks[existingFaviconIdx] = faviconCheck
      } else {
        report.checks.push(faviconCheck)
      }
      report.passed = report.checks.every((c) => c.passed)

      const faviconNetCause =
        !faviconCheck.passed &&
        faviconCheck.details?.error_category === 'network' &&
        typeof faviconCheck.details?.cause === 'string'
          ? faviconCheck.details.cause
          : undefined
      const networkFailure: SmokeNetworkFailure | undefined = faviconNetCause
        ? {
            stage: 'favicon_fetch',
            error_category: 'network',
            retryable: true,
            cause: faviconNetCause,
          }
        : undefined

      return { report, policy, ...(networkFailure ? { networkFailure } : {}) }
    }

    const checkSandboxRobots = async (originUrl: string): Promise<SeoCheckResult | null> => {
      if (effectiveEnv !== 'sandbox') return null
      const robotsUrl = new URL('/robots.txt', new URL(originUrl).origin).toString()
      let robotsStatus: number | null = null
      let robotsBody: string | null = null
      try {
        const robotsRes = await fetch(robotsUrl, {
          headers: {
            'X-AISaaS-QA': '1',
            'User-Agent': 'AISaaS-QA-Smoke/1.0',
          },
          signal: AbortSignal.timeout(5000),
        })
        robotsStatus = robotsRes.status
        robotsBody = await robotsRes.text()
      } catch {
        robotsStatus = null
        robotsBody = null
      }
      return evaluateSandboxRobotsTxt(robotsUrl, robotsStatus, robotsBody)
    }

    if (fileArg) {
      const absFile = resolve(ctx.cwd, fileArg)
      if (!existsSync(absFile)) {
        throw new CliExecutionError({
          code: 'SMOKE_FILE_NOT_FOUND',
          category: 'args',
          reason: `File "${fileArg}" not found.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const html = readFileSync(absFile, 'utf8')
      const effectiveUrl = `file://${absFile}`
      const policy = robotsPolicy(effectiveUrl, effectiveEnv, explicitAllowNoindex)
      const report = auditHtmlDocument(html, {
        url: effectiveUrl,
        statusCode: 200,
        robotsHeader: null,
        ...policy,
      })
      const payload = {
        ...report,
        ...(resolvedProjectId ? { project_id: resolvedProjectId } : {}),
        resolved_from: resolvedFrom,
        robots_policy: policy,
      }
      if (!report.passed) {
        return gateFailedResult(
          QA_SMOKE_SPEC.id,
          payload,
          `project qa smoke failed (${report.checks.filter((c) => !c.passed).length} check(s) failed).`,
          'QA_SMOKE_FAILED',
        )
      }
      return okResult(QA_SMOKE_SPEC.id, payload, { verdict: 'passed' })
    }

    const liveUrl = resolvedBaseUrl!
    let effectiveRequestedPaths = requestedPaths
    let sitemapInfo: { sitemapUrl: string; discoveredCount: number } | null = null
    if (sitemapSpec) {
      const baseOrigin = new URL(liveUrl).origin
      const discovered = await discoverSitemapPaths(sitemapSpec, baseOrigin, ctx.cwd, maxPagesFlag)
      sitemapInfo = { sitemapUrl: discovered.sitemapUrl, discoveredCount: discovered.discoveredCount }
      if (discovered.sitemapXml) {
        sitemapXmlCache.set(baseOrigin, Promise.resolve(discovered.sitemapXml))
      }
      const merged = new Set<string>(effectiveRequestedPaths ?? [])
      for (const p of discovered.paths) merged.add(p)
      effectiveRequestedPaths = merged.size > 0 ? Array.from(merged) : ['/']
    }
    if (!effectiveRequestedPaths) {
      const singlePath = normalizeRoutePath(new URL(liveUrl).pathname)
      const { report, policy, networkFailure } = await checkLiveUrl(liveUrl, singlePath)
      const sandboxCheck =
        networkFailure?.stage === 'fetch' ? null : await checkSandboxRobots(report.url)
      if (sandboxCheck) {
        report.checks.push(sandboxCheck)
      }
      const reportsVideoCheck =
        networkFailure?.stage === 'fetch'
          ? null
          : await auditReportsIndexVideoLinkage(new URL(report.url).origin)
      if (reportsVideoCheck) {
        report.checks.push(reportsVideoCheck)
      }
      if (sandboxCheck || reportsVideoCheck) {
        report.passed = report.checks.every((c) => c.passed)
      }
      const networkFailures = networkFailure ? 1 : 0
      const singlePageRecord = {
        path: singlePath,
        url: report.url,
        status: report.status_code,
        status_code: report.status_code,
        ok: report.passed,
        passed: report.passed,
        ...(networkFailure
          ? {
              stage: networkFailure.stage,
              error_category: networkFailure.error_category,
              retryable: networkFailure.retryable,
              cause: networkFailure.cause,
            }
          : {}),
        checks: report.checks,
        metrics: report.metrics,
      }
      const payload = {
        ...report,
        network_failures: networkFailures,
        ...(networkFailure
          ? {
              status: report.status_code,
              ok: false,
              stage: networkFailure.stage,
              error_category: networkFailure.error_category,
              retryable: networkFailure.retryable,
              cause: networkFailure.cause,
              pages: [singlePageRecord],
            }
          : {}),
        ...(resolvedProjectId ? { project_id: resolvedProjectId } : {}),
        ...(inferredTargetEnv ? { inferred_env: inferredTargetEnv } : {}),
        ...serveDistFields,
        resolved_from: resolvedFrom,
        robots_policy: policy,
      }
      if (!report.passed) {
        if (networkFailure) {
          return errorResult(
            QA_SMOKE_SPEC.id,
            new CliExecutionError({
              code: 'SMOKE_NETWORK_FAILED',
              category: 'network',
              reason: `project qa smoke network error on ${report.url} (stage=${networkFailure.stage}): ${networkFailure.cause}`,
              exitCode: EXIT_CODES.EXECUTION_FAILED,
              retryable: true,
              hint: 'Check network connectivity or target server availability and retry `project qa smoke`.',
              data: payload,
              verdict: 'failed',
            }),
            { notices: serveNotices },
          )
        }
        return gateFailedResult(
          QA_SMOKE_SPEC.id,
          payload,
          `project qa smoke failed (${report.checks.filter((c) => !c.passed).length} check(s) failed).`,
          'QA_SMOKE_FAILED',
        )
      }
      return okResult(QA_SMOKE_SPEC.id, payload, { verdict: 'passed', notices: serveNotices })
    }

    // Multi-page concurrent smoke check (max 4 at a time)
    const baseOrigin = new URL(liveUrl).origin
    const pageEntries = await mapWithConcurrency(effectiveRequestedPaths, 4, async (relPath) => {
      const fullUrl = new URL(relPath, baseOrigin).toString()
      const { report, policy, networkFailure } = await checkLiveUrl(fullUrl, relPath)
      return { path: relPath, report, policy, networkFailure }
    })

    const sandboxCheck = await checkSandboxRobots(baseOrigin)
    const reportsVideoCheck = await auditReportsIndexVideoLinkage(baseOrigin)
    const pages = pageEntries.map(({ path, report, networkFailure }) => ({
      path,
      url: report.url,
      status: report.status_code,
      status_code: report.status_code,
      ok: report.passed,
      passed: report.passed,
      ...(networkFailure
        ? {
            stage: networkFailure.stage,
            error_category: networkFailure.error_category,
            retryable: networkFailure.retryable,
            cause: networkFailure.cause,
          }
        : {}),
      checks: report.checks,
      metrics: report.metrics,
    }))

    const flattenedChecks: SeoCheckResult[] = pageEntries.flatMap(({ path, report }) =>
      report.checks.map((c) => ({
        ...c,
        details: { ...(c.details ?? {}), path },
      })),
    )
    if (sandboxCheck) {
      flattenedChecks.push(sandboxCheck)
    }
    if (reportsVideoCheck) {
      flattenedChecks.push(reportsVideoCheck)
    }

    const rootEntry = pageEntries[0]!
    const failedPages = pages.filter((p) => !p.passed).length
    const networkFailedEntries = pageEntries.filter((e) => Boolean(e.networkFailure))
    const networkFailures = networkFailedEntries.length
    const allPassed =
      failedPages === 0 &&
      (sandboxCheck ? sandboxCheck.passed : true) &&
      (reportsVideoCheck ? reportsVideoCheck.passed : true)

    const payload = {
      url: rootEntry.report.url,
      status_code: rootEntry.report.status_code,
      passed: allPassed,
      ...(resolvedProjectId ? { project_id: resolvedProjectId } : {}),
      ...(inferredTargetEnv ? { inferred_env: inferredTargetEnv } : {}),
      ...serveDistFields,
      total_pages: pages.length,
      failed_pages: failedPages,
      network_failures: networkFailures,
      ...(sitemapInfo
        ? {
            sitemap_url: sitemapInfo.sitemapUrl,
            sitemap_discovered_count: sitemapInfo.discoveredCount,
          }
        : {}),
      pages,
      ...(allPagesFlag || skippedNonHtmlPaths.length > 0
        ? { skipped_non_html_paths: skippedNonHtmlPaths }
        : {}),
      ...(skippedDynamicPaths.length > 0
        ? { skipped_dynamic_paths: skippedDynamicPaths }
        : {}),
      checks: flattenedChecks,
      metrics: rootEntry.report.metrics,
      resolved_from: resolvedFrom,
      robots_policy: rootEntry.policy,
    }

    if (!allPassed) {
      if (networkFailures > 0) {
        const netSummary = networkFailedEntries
          .slice(0, 3)
          .map((e) => `${e.path} (${e.networkFailure!.stage}: ${e.networkFailure!.cause})`)
          .join('; ')
        return errorResult(
          QA_SMOKE_SPEC.id,
          new CliExecutionError({
            code: 'SMOKE_NETWORK_FAILED',
            category: 'network',
            reason: `project qa smoke failed (${failedPages}/${pages.length} page(s) failed; ${networkFailures} network failure(s): ${netSummary}).`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            retryable: true,
            hint: 'Check network connectivity or target server availability and retry `project qa smoke`.',
            data: payload,
            verdict: 'failed',
          }),
          { notices: serveNotices },
        )
      }
      return gateFailedResult(
        QA_SMOKE_SPEC.id,
        payload,
        `project qa smoke failed (${failedPages}/${pages.length} page(s) failed).`,
        'QA_SMOKE_FAILED',
      )
    }
    return okResult(QA_SMOKE_SPEC.id, payload, { verdict: 'passed', notices: serveNotices })
  }

  if (serveFlag && !urlArg) {
    const serveBuildInfo = ensureFreshDistForServe(dir, { noBuild: noBuildFlag })
    return withEphemeralLocalServer(dir, (baseUrl) =>
      runSmokeCheck(baseUrl, targetEnv ?? 'local', serveBuildInfo),
    )
  }
  return runSmokeCheck(urlArg, targetEnv)
}

export async function handleQaSeo(ctx: CommandContext): Promise<CommandResult> {
  const explicitUrlFlag = getStringFlag(ctx.flags, 'url')?.trim()
  const firstPositional = ctx.positionals[0]?.trim()
  const positionalIsUrl = Boolean(
    !explicitUrlFlag && firstPositional && /^https?:\/\//i.test(firstPositional),
  )
  const liveUrlFlag = explicitUrlFlag || (positionalIsUrl ? firstPositional : undefined)
  if (liveUrlFlag) {
    let parsedUrl: URL
    try {
      parsedUrl = new URL(liveUrlFlag)
    } catch {
      throw new CliExecutionError({
        code: 'INVALID_URL',
        category: 'args',
        reason: `Invalid --url "${liveUrlFlag}".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const origin = parsedUrl.origin
    const headers = { 'X-AISaaS-QA': '1', 'User-Agent': 'aisaaskit-seo-audit/1.0' }
    const fetchTextSafe = async (
      target: string,
    ): Promise<{
      status: number
      text: string | null
      contentType: string | null
      robotsHeader: string | null
      transientError: string | null
    }> => {
      try {
        const res = await fetchWithTransientRetry(
          target,
          { headers },
          { timeoutMs: 10_000, maxRetries: WALKTHROUGH_DEFAULT_RETRY_COUNT },
        )
        const txt = await res.text()
        if (isTransientHttpStatus(res.status)) {
          return {
            status: res.status,
            text: null,
            contentType: res.headers.get('content-type'),
            robotsHeader: res.headers.get('x-robots-tag'),
            transientError: `HTTP ${res.status}`,
          }
        }
        return {
          status: res.status,
          text: res.ok ? txt : null,
          contentType: res.headers.get('content-type'),
          robotsHeader: res.headers.get('x-robots-tag'),
          transientError: null,
        }
      } catch (err) {
        return {
          status: 0,
          text: null,
          contentType: null,
          robotsHeader: null,
          transientError: formatSmokeNetworkCause(err),
        }
      }
    }

    const explicitProjectId = (ctx.project ?? getStringFlag(ctx.flags, 'project'))?.trim()
    const strictBing = getBooleanFlag(ctx.flags, 'strict-bing')
    const projectDirCandidate = resolveQaProjectDir(
      ctx,
      positionalIsUrl ? undefined : ctx.positionals[0],
    )
    const hasLocalAisaasManifest =
      existsSync(projectDirCandidate) &&
      [
        'aisaas.lock',
        'aisaas.config.ts',
        'aisaas.config.js',
        'aisaas.config.mjs',
        'aisaas.config.json',
        '.aisaas/profile.yaml',
      ].some((rel) => existsSync(resolve(projectDirCandidate, rel)))
    const isBoundAisaasAudit = Boolean(explicitProjectId || hasLocalAisaasManifest)
    const explicitEnv = ctx.env ?? getStringFlag(ctx.flags, 'env')
    const inferredEnv = inferSmokeTargetEnvFromUrl(
      parsedUrl.toString(),
      hasLocalAisaasManifest ? projectDirCandidate : undefined,
    )
    const isLoopbackHost = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(
      parsedUrl.hostname.toLowerCase(),
    )
    const effectiveEnv =
      explicitEnv ??
      inferredEnv ??
      (!isLoopbackHost && parsedUrl.protocol === 'https:' ? 'production' : undefined)
    const explicitAllowNoindex =
      ctx.flags['allow-noindex'] !== undefined
        ? getBooleanFlag(ctx.flags, 'allow-noindex')
        : undefined
    const requireBingVerification = strictBing || effectiveEnv === 'production'
    const advisoryBingVerification =
      !strictBing && !isBoundAisaasAudit && requireBingVerification

    const rawSampleSitemap = getStringFlag(ctx.flags, 'sample-sitemap')
    const allPagesFlag = getBooleanFlag(ctx.flags, 'all-pages')
    let sampleSitemapLimit = 0
    if (rawSampleSitemap !== undefined) {
      const parsedLimit = Number.parseInt(rawSampleSitemap, 10)
      if (!Number.isFinite(parsedLimit) || parsedLimit < 1 || parsedLimit > 50) {
        throw new CliExecutionError({
          code: 'INVALID_FLAG_VALUE',
          category: 'args',
          reason: `Invalid --sample-sitemap "${rawSampleSitemap}" (expected integer 1..50).`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      sampleSitemapLimit = parsedLimit
    } else if (allPagesFlag) {
      sampleSitemapLimit = 50
    }

    const [pageRes, robotsRes, llmsRes, sitemapRes, bingRes, reportsVideoCheck] = await Promise.all([
      fetchTextSafe(parsedUrl.toString()),
      fetchTextSafe(`${origin}/robots.txt`),
      fetchTextSafe(`${origin}/llms.txt`),
      fetchTextSafe(`${origin}/sitemap.xml`),
      fetchTextSafe(`${origin}/BingSiteAuth.xml`),
      auditReportsIndexVideoLinkage(origin),
    ])
    const htmlReport = auditHtmlDocument(pageRes.text ?? '', {
      url: parsedUrl.toString(),
      statusCode: pageRes.status,
      robotsHeader: pageRes.robotsHeader,
      robotsTxt: robotsRes.text,
      llmsTxt: llmsRes.text,
      sitemapXml: sitemapRes.text,
      robotsTxtProbeError: robotsRes.transientError,
      llmsTxtProbeError: llmsRes.transientError,
      sitemapXmlProbeError: sitemapRes.transientError,
      bingSiteAuthXml: bingRes.text,
      bingSiteAuthStatus: bingRes.status,
      bingSiteAuthProbeError: bingRes.transientError,
      requireBingVerification,
      advisoryBingVerification,
      enforceUtf8StaticHeaders: !isLoopbackHost || explicitEnv === 'production',
      staticTextContentTypes: {
        robots: robotsRes.contentType,
        llms: llmsRes.contentType,
        sitemap: sitemapRes.contentType,
        bingSiteAuth: bingRes.contentType,
      },
      ...robotsPolicy(parsedUrl.toString(), effectiveEnv, explicitAllowNoindex),
    })

    const extraChecks: SeoCheckResult[] = []
    if (reportsVideoCheck) {
      extraChecks.push(reportsVideoCheck)
    }

    let sampledPagesSummary:
      | Array<{
          url: string
          path: string
          status_code: number
          passed: boolean
          canonical: string | null
          msvalidate_present: boolean
          answer_card_top30_passed: boolean
          failed_checks: string[]
        }>
      | undefined
    let llmsFullInfo:
      | { url: string; status_code: number; present: boolean; bytes: number }
      | undefined

    if (sampleSitemapLimit > 0) {
      // 1. Check /llms-full.txt existence when sampling sitemap / auditing all pages
      const llmsFullUrl = `${origin}/llms-full.txt`
      const llmsFullRes = await fetchTextSafe(llmsFullUrl)
      const llmsFullAudit = llmsFullRes.text ? inspectLlmsTxtContent(llmsFullRes.text) : null
      const llmsFullOk = Boolean(llmsFullRes.status >= 200 && llmsFullRes.status < 300 && llmsFullAudit?.valid)
      llmsFullInfo = {
        url: llmsFullUrl,
        status_code: llmsFullRes.status,
        present: llmsFullOk,
        bytes: llmsFullAudit?.bytes ?? 0,
      }
      extraChecks.push({
        id: 'geo.llms_full_txt_present',
        passed: llmsFullOk,
        severity: 'error',
        message: llmsFullOk
          ? `Valid non-empty Markdown /llms-full.txt found (${llmsFullAudit!.bytes} bytes).`
          : `Missing or invalid /llms-full.txt (status=${llmsFullRes.status}).`,
        details: llmsFullInfo,
      })

      // 2. Sample secondary/dynamic routes from /sitemap.xml (supports sitemapindex, CDATA, &amp;, filters non-HTML)
      const primaryPathname = normalizeRoutePath(parsedUrl.pathname)
      const candidateUrls = await collectSampleSitemapCandidates(
        sitemapRes.text ?? '',
        origin,
        primaryPathname,
        { cwd: projectDirCandidate },
      )
      const selected = candidateUrls.slice(0, sampleSitemapLimit)
      const enforceSampleBing = requireBingVerification && !advisoryBingVerification

      sampledPagesSummary = await mapWithConcurrency(selected, 4, async (item) => {
        const res = await fetchTextSafe(item.url)
        const docReport = auditHtmlDocument(res.text ?? '', {
          url: item.url,
          statusCode: res.status,
          robotsHeader: res.robotsHeader,
          bingSiteAuthXml: bingRes.text,
          bingSiteAuthStatus: bingRes.status,
          requireBingVerification: enforceSampleBing,
          advisoryBingVerification,
          ...robotsPolicy(item.url, effectiveEnv, explicitAllowNoindex),
        })
        const canonCheck = docReport.checks.find((c) => c.id === 'smoke.canonical')
        const top30Check = docReport.checks.find((c) => c.id === 'geo.answer_card_top30')
        const bingCheck = docReport.checks.find((c) => c.id === 'seo.bing_permanent_verification')
        const msvalidatePresent = Boolean(
          bingCheck?.details?.msvalidate_present ??
            /<meta\b[^>]*\bname\s*=\s*["']msvalidate\.01["'][^>]*>/i.test(res.text ?? ''),
        )
        const failedIds: string[] = []
        if (!(res.status >= 200 && res.status < 300)) failedIds.push('smoke.http_ok')
        if (canonCheck && !canonCheck.passed) failedIds.push('smoke.canonical')
        if (top30Check && !top30Check.passed) failedIds.push('geo.answer_card_top30')
        if (enforceSampleBing && !msvalidatePresent) failedIds.push('seo.bing_permanent_verification')
        return {
          url: item.url,
          path: item.path,
          status_code: res.status,
          passed: failedIds.length === 0,
          canonical: docReport.metrics.canonical,
          msvalidate_present: msvalidatePresent,
          answer_card_top30_passed: top30Check ? top30Check.passed : true,
          failed_checks: failedIds,
        }
      })

      const failedSamples = sampledPagesSummary.filter((s) => !s.passed)
      extraChecks.push({
        id: 'seo.sitemap_sampled_pages',
        passed: failedSamples.length === 0,
        severity: 'error',
        message:
          sampledPagesSummary.length === 0
            ? 'No secondary same-origin URLs found in /sitemap.xml to sample.'
            : failedSamples.length === 0
              ? `Sampled ${sampledPagesSummary.length} sitemap route(s): all passed canonical, msvalidate.01, and geo.answer_card_top30.`
              : `${failedSamples.length}/${sampledPagesSummary.length} sampled sitemap route(s) failed: ${failedSamples
                  .slice(0, 3)
                  .map((s) => `${s.path} [${s.failed_checks.join(', ')}]`)
                  .join('; ')}`,
        details: {
          sampled_count: sampledPagesSummary.length,
          failed_count: failedSamples.length,
          pages: sampledPagesSummary,
        },
      })
    }

    const allChecks =
      extraChecks.length > 0
        ? withNormalizedCheckStatus([...htmlReport.checks, ...extraChecks], {
            treatPassedWarningAsWarn: true,
          })
        : htmlReport.checks
    const { score, grade } =
      extraChecks.length > 0
        ? computeSeoGeoAuditScore(allChecks)
        : { score: htmlReport.score, grade: htmlReport.grade }
    const passedCount = allChecks.filter((c) => c.passed).length
    const failedCount = allChecks.length - passedCount
    const livePayload = {
      mode: 'live_url',
      url: parsedUrl.toString(),
      status_code: pageRes.status,
      passed: failedCount === 0,
      score,
      grade,
      total: allChecks.length,
      passed_count: passedCount,
      failed_count: failedCount,
      metrics: htmlReport.metrics,
      ...(sampledPagesSummary ? { sampled_pages: sampledPagesSummary } : {}),
      ...(llmsFullInfo ? { llms_full_txt: llmsFullInfo } : {}),
      checks: allChecks,
    }
    const notices = allChecks
      .filter((c) => c.severity === 'warning')
      .map((c) => c.message)
    const seoReceiptEnv: TargetEnv =
      effectiveEnv === 'production' || effectiveEnv === 'sandbox' || effectiveEnv === 'local'
        ? effectiveEnv
        : 'local'
    const seoVerificationScope: EvidenceVerificationScope =
      seoReceiptEnv === 'production'
        ? 'production_readback'
        : seoReceiptEnv === 'sandbox'
          ? 'sandbox_deployed'
          : 'local_browser'
    const seoMeta = resolveProjectReceiptMetadata({
      dir: projectDirCandidate,
      env: seoReceiptEnv,
      projectId: ctx.project ?? getStringFlag(ctx.flags, 'project'),
    })
    const seoRes = livePayload.passed
      ? okResult(QA_SEO_SPEC.id, livePayload, { verdict: 'passed', notices })
      : gateFailedResult(
          QA_SEO_SPEC.id,
          livePayload,
          `Live SEO/GEO audit failed (${failedCount}/${livePayload.total} checks failed).`,
          'SEO_GEO_AUDIT_FAILED',
        )
    persistProjectEvidenceReceipt({
      dir: projectDirCandidate,
      fileName: `qa-seo-${seoReceiptEnv}.json`,
      dryRun: ctx.dryRun,
      receipt: {
        ...seoRes.envelope,
        can_proceed: livePayload.passed,
        ...seoMeta,
        verification_scope: seoVerificationScope,
        runtime_verified: livePayload.passed,
      },
    })
    return seoRes
  }

  const targetDir = resolveQaProjectDir(ctx, ctx.positionals[0])
  if (!existsSync(targetDir)) {
    throw new CliExecutionError({
      code: 'DIR_NOT_FOUND',
      category: 'args',
      reason: `Directory "${targetDir}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const report = auditProjectSeoGeo(targetDir)
  const ogImageCheck = evaluateOgImageCheck(targetDir)
  const checks = withNormalizedCheckStatus([...report.checks, ogImageCheck], {
    treatPassedWarningAsWarn: true,
  })
  const passedCount = checks.filter((c) => c.passed).length
  const failedCount = checks.length - passedCount
  const { score, grade } = computeSeoGeoAuditScore(checks)
  const enrichedReport = {
    ...report,
    checks,
    score,
    grade,
    total: checks.length,
    passed_count: passedCount,
    failed_count: failedCount,
    passed: failedCount === 0,
  }
  const notices = checks
    .filter((c) => c.severity === 'warning')
    .map((c) => c.message)

  const staticEnv: TargetEnv = ctx.env ?? 'local'
  const staticMeta = resolveProjectReceiptMetadata({
    dir: targetDir,
    env: staticEnv,
    projectId: ctx.project ?? getStringFlag(ctx.flags, 'project'),
  })
  const staticRes = enrichedReport.passed
    ? okResult(QA_SEO_SPEC.id, enrichedReport, { verdict: 'passed', notices })
    : gateFailedResult(
        QA_SEO_SPEC.id,
        enrichedReport,
        `SEO/GEO audit failed (${enrichedReport.failed_count}/${enrichedReport.total} checks failed).`,
        'SEO_GEO_AUDIT_FAILED',
      )
  persistProjectEvidenceReceipt({
    dir: targetDir,
    fileName: `qa-seo-${staticEnv}.json`,
    dryRun: ctx.dryRun,
    receipt: {
      ...staticRes.envelope,
      can_proceed: false,
      ...staticMeta,
      verification_scope: 'static' as EvidenceVerificationScope,
      runtime_verified: false,
    },
  })
  return staticRes
}
