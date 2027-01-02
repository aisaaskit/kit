import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  ReleaseRecordSchema,
  type AppGraph,
  type ReleaseRecord,
  type TargetEnv,
} from '@aisaaskit/contracts'
import { getStringFlag } from '../../../core/argv.js'
import { resolveWranglerConfigPath } from '../../../core/project-paths.js'
import type { CommandContext } from '../../../core/registry.js'
import { getLinkedApp } from '../../../core/app-links.js'
import { parseYaml } from '../../../core/yaml.js'
import { compileAppGraph } from '../graph.js'
import {
  WALKTHROUGH_DEFAULT_RETRY_COUNT,
  WALKTHROUGH_GOTO_TIMEOUT_MS,
  WALKTHROUGH_RETRY_BASE_DELAY_MS,
  type BrowserAuditPageTarget,
  type ClassifiedAppGraphPages,
  type DynamicRouteSampleGroup,
  type ParsedAuthCookie,
  type PlaywrightPageLike,
  type SampleDynamicPagesResult,
} from './types.js'

export const HTML_FAVICON_LINK_RE = /<link\b[^>]*\brel\s*=\s*["'][^"']*\bicon\b[^"']*["'][^>]*>/i

const EXCLUDED_PUBLIC_PAGES = new Set(['/account', '/admin', '/billing', '/login'])

export const AUTH_AUDIT_PAGES = new Set(['/login', '/billing', '/account'])

const MACHINE_ENDPOINT_EXACT_PATHS = new Set([
  '/llms.txt',
  '/llms-full.txt',
  '/sitemap.xml',
  '/sitemap-index.xml',
  '/robots.txt',
  '/feed.xml',
  '/rss.xml',
  '/atom.xml',
  '/manifest.json',
  '/site.webmanifest',
])

const NON_HTML_ENDPOINT_EXT_RE =
  /\.(?:txt|xml|json|rss|atom|webmanifest|ico|svg|png|webp|js|css)$/i

const DYNAMIC_ROUTE_SEGMENT_RE = /\[[^\]]+\]/

export function normalizeRoutePath(raw: string): string {
  let p = raw.trim()
  if (!p) return '/'
  if (!p.startsWith('/')) p = '/' + p
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p
}

export function parseWalkthroughRoutes(raw: string | readonly string[] | undefined): string[] {
  if (!raw) return []
  const entries = Array.isArray(raw) ? raw : [raw]
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    if (typeof entry !== 'string') continue
    for (const piece of entry.split(',')) {
      const trimmed = piece.trim()
      if (!trimmed) continue
      const normalized = normalizeRoutePath(trimmed)
      if (!seen.has(normalized)) {
        seen.add(normalized)
        out.push(normalized)
      }
    }
  }
  return out
}

const EXTERNAL_ANALYTICS_HOST_PATTERNS: readonly RegExp[] = [
  /(?:^|\.)google-analytics\.com$/i,
  /(?:^|\.)analytics\.google\.com$/i,
  /(?:^|\.)googletagmanager\.com$/i,
  /(?:^|\.)doubleclick\.net$/i,
  /(?:^|\.)googlesyndication\.com$/i,
  /(?:^|\.)cloudflareinsights\.com$/i,
  /(?:^|\.)connect\.facebook\.net$/i,
  /(?:^|\.)clarity\.ms$/i,
  /(?:^|\.)bat\.bing\.com$/i,
  /(?:^|\.)plausible\.io$/i,
  /(?:^|\.)posthog\.com$/i,
  /(?:^|\.)segment\.io$/i,
  /(?:^|\.)segment\.com$/i,
  /(?:^|\.)mixpanel\.com$/i,
  /(?:^|\.)hotjar\.com$/i,
  /(?:^|\.)intercom\.io$/i,
  /(?:^|\.)intercomcdn\.com$/i,
]

export function isExternalAnalyticsUrl(rawUrl: string, targetOrigin: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.origin === targetOrigin) return false
    const host = parsed.hostname.toLowerCase()
    return EXTERNAL_ANALYTICS_HOST_PATTERNS.some((re) => re.test(host))
  } catch {
    return false
  }
}

const STUBBED_ANALYTICS_SRI_RE =
  /Failed to find a valid digest in the 'integrity' attribute for resource '([^']+)'/i

export function isStubbedExternalAnalyticsConsoleError(
  text: string,
  targetOrigin: string,
): boolean {
  const match = STUBBED_ANALYTICS_SRI_RE.exec(text)
  if (!match) return false
  return isExternalAnalyticsUrl(match[1], targetOrigin)
}

export function parseAuthCookieHeader(raw: string, targetUrl: string): ParsedAuthCookie[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  let origin: string
  try {
    origin = new URL(targetUrl).origin
  } catch {
    origin = targetUrl
  }
  const out: ParsedAuthCookie[] = []
  for (const part of trimmed.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (!name) continue
    out.push({ name, value, url: origin })
  }
  return out
}

export function detectDeclaredProjectCapabilities(dir: string): Set<string> {
  const caps = new Set<string>()
  const addCap = (raw: string) => {
    const norm = raw.trim().toLowerCase()
    if (!norm) return
    caps.add(norm === 'mcp_server' ? 'mcp-server' : norm)
  }

  const configPath = resolve(dir, 'aisaas.config.ts')
  if (existsSync(configPath)) {
    try {
      const cfg = readFileSync(configPath, 'utf8')
      const match = /\bcapabilities\s*:\s*\[([^\]]*)\]/.exec(cfg)
      if (match?.[1]) {
        for (const item of match[1].matchAll(/['"]([^'"]+)['"]/g)) {
          if (item[1]) addCap(item[1])
        }
      }
    } catch {
      // ignore unreadable aisaas.config.ts
    }
  }

  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const profile = parseYaml(readFileSync(profilePath, 'utf8'))
      if (Array.isArray(profile.capabilities)) {
        for (const c of profile.capabilities) {
          addCap(String(c))
        }
      }
    } catch {
      // ignore malformed profile.yaml
    }
  }

  return caps
}

export function isNonHtmlEndpointPath(rawPath: string): boolean {
  const normalized = normalizeRoutePath(rawPath).toLowerCase()
  const pathname = normalized.split(/[?#]/)[0] ?? normalized
  return (
    MACHINE_ENDPOINT_EXACT_PATHS.has(pathname) ||
    NON_HTML_ENDPOINT_EXT_RE.test(pathname)
  )
}

export function isDynamicRoutePattern(rawPath: string): boolean {
  const normalized = normalizeRoutePath(rawPath)
  return DYNAMIC_ROUTE_SEGMENT_RE.test(normalized) || /[\[\]]/.test(normalized)
}

export function classifyAppGraphPages(
  dir: string,
  precompiledGraph?: AppGraph,
): ClassifiedAppGraphPages {
  const graph = precompiledGraph ?? compileAppGraph(dir)
  const seenHtml = new Set<string>()
  const htmlPages: string[] = []
  const nonHtmlSet = new Set<string>()
  const dynamicSet = new Set<string>()

  const addHtml = (raw: string) => {
    const normalized = normalizeRoutePath(raw)
    if (isDynamicRoutePattern(normalized)) {
      dynamicSet.add(normalized)
      return
    }
    if (isNonHtmlEndpointPath(normalized)) {
      nonHtmlSet.add(normalized)
      return
    }
    if (EXCLUDED_PUBLIC_PAGES.has(normalized)) return
    if (seenHtml.has(normalized)) return
    seenHtml.add(normalized)
    htmlPages.push(normalized)
  }

  addHtml('/')
  for (const node of graph.nodes) {
    if (node.kind === 'page') {
      addHtml(node.name)
    }
  }
  return {
    html_pages: htmlPages,
    non_html_paths: Array.from(nonHtmlSet).sort(),
    dynamic_paths: Array.from(dynamicSet).sort(),
  }
}

export function resolvePublicAppGraphPages(dir: string, precompiledGraph?: AppGraph): string[] {
  return classifyAppGraphPages(dir, precompiledGraph).html_pages
}

export function resolveAuthAppGraphPages(dir: string, precompiledGraph?: AppGraph): string[] {
  const graph = precompiledGraph ?? compileAppGraph(dir)
  const found = new Set<string>()

  for (const node of graph.nodes) {
    if (node.kind === 'page') {
      const normalized = normalizeRoutePath(node.name)
      if (AUTH_AUDIT_PAGES.has(normalized)) {
        found.add(normalized)
      }
    }
  }

  const pageRoots = [
    resolve(dir, 'web', 'src', 'pages'),
    resolve(dir, 'src', 'pages'),
    resolve(dir, 'site', 'pages'),
  ]
  for (const pagesRoot of pageRoots) {
    if (!existsSync(pagesRoot)) continue
    for (const authRoute of AUTH_AUDIT_PAGES) {
      const slug = authRoute.slice(1)
      const pascalName = `${slug.charAt(0).toUpperCase()}${slug.slice(1)}Page`
      const candidates = [
        join(pagesRoot, `${pascalName}.tsx`),
        join(pagesRoot, `${pascalName}.jsx`),
        join(pagesRoot, `${slug}.astro`),
        join(pagesRoot, `${slug}.tsx`),
        join(pagesRoot, `${slug}.html`),
        join(pagesRoot, slug, 'index.astro'),
        join(pagesRoot, slug, 'index.tsx'),
        join(pagesRoot, slug, 'index.html'),
      ]
      if (candidates.some((c) => existsSync(c))) {
        found.add(authRoute)
      }
    }
  }

  return Array.from(found).sort()
}

export function resolveAppPagesForBrowserAudit(
  dir: string,
  precompiledGraph?: AppGraph,
): BrowserAuditPageTarget[] {
  const graph = precompiledGraph ?? compileAppGraph(dir)
  const publicPages = resolvePublicAppGraphPages(dir, graph)
  const authPages = resolveAuthAppGraphPages(dir, graph)
  const seen = new Set<string>()
  const targets: BrowserAuditPageTarget[] = []

  for (const p of publicPages) {
    if (seen.has(p)) continue
    seen.add(p)
    targets.push({ path: p, role: 'public' })
  }
  for (const p of authPages) {
    if (seen.has(p)) continue
    seen.add(p)
    targets.push({ path: p, role: 'auth' })
  }
  return targets
}

function splitRouteSegments(routePath: string): string[] {
  return normalizeRoutePath(routePath)
    .split('/')
    .filter((s) => s.length > 0)
}

function isDynamicSegmentToken(seg: string): boolean {
  return seg.startsWith(':') || (seg.startsWith('[') && seg.endsWith(']')) || seg === '*'
}

function matchExplicitDynamicPattern(routeSegments: readonly string[], pattern: string): string | null {
  const patSegments = splitRouteSegments(pattern)
  if (patSegments.length !== routeSegments.length || patSegments.length < 2) return null
  let hasDynamic = false
  for (let i = 0; i < patSegments.length; i++) {
    const p = patSegments[i]!
    const r = routeSegments[i]!
    if (isDynamicSegmentToken(p)) {
      hasDynamic = true
      continue
    }
    if (p !== r) return null
  }
  if (!hasDynamic) return null
  return '/' + patSegments.map((p) => (isDynamicSegmentToken(p) ? ':slug' : p)).join('/')
}

/**
 * Keeps all core conversion / auth / top-level static routes (depth <= 1) and
 * reduces repeated nested dynamic route families (e.g. /games/:slug, /games/:slug/play,
 * /guides/:slug, /tools/:slug) to representative samples per pattern.
 */
export function sampleDynamicAuditPages(
  targets: readonly BrowserAuditPageTarget[],
  options?: {
    dynamicPatterns?: readonly string[]
    samplesPerPattern?: number
  },
): SampleDynamicPagesResult {
  const samplesPerPattern = Math.max(1, Math.floor(options?.samplesPerPattern ?? 1))
  const explicitPatterns = (options?.dynamicPatterns ?? [])
    .map((p) => normalizeRoutePath(p))
    .filter((p) => isDynamicRoutePattern(p))

  const explicitMatched = new Map<number, string>()
  const inferredCandidates = new Map<string, Array<{ idx: number; segments: string[] }>>()

  for (let idx = 0; idx < targets.length; idx++) {
    const target = targets[idx]!
    if (target.role === 'auth') continue
    const segments = splitRouteSegments(target.path)
    if (segments.length <= 1) continue

    let matchedPattern: string | null = null
    for (const pat of explicitPatterns) {
      matchedPattern = matchExplicitDynamicPattern(segments, pat)
      if (matchedPattern) break
    }
    if (matchedPattern) {
      explicitMatched.set(idx, matchedPattern)
      continue
    }

    const bucketKey = `${segments.length}:${segments[0]!}`
    const list = inferredCandidates.get(bucketKey) ?? []
    list.push({ idx, segments })
    inferredCandidates.set(bucketKey, list)
  }

  const indexToPattern = new Map<number, string>(explicitMatched)
  for (const entries of inferredCandidates.values()) {
    if (entries.length < 2) continue
    const segLen = entries[0]!.segments.length
    const patternParts: string[] = [entries[0]!.segments[0]!]
    let dynamicCount = 0
    const varyingPositions: number[] = []
    for (let pos = 1; pos < segLen; pos++) {
      const distinct = new Set(entries.map((e) => e.segments[pos]!))
      if (distinct.size > 1) {
        varyingPositions.push(pos)
      }
    }
    if (varyingPositions.length === 0) continue
    for (let pos = 1; pos < segLen; pos++) {
      if (varyingPositions.includes(pos)) {
        dynamicCount += 1
        patternParts.push(varyingPositions.length === 1 ? ':slug' : `:param${dynamicCount}`)
      } else {
        patternParts.push(entries[0]!.segments[pos]!)
      }
    }
    const inferredPattern = '/' + patternParts.join('/')
    for (const entry of entries) {
      indexToPattern.set(entry.idx, inferredPattern)
    }
  }

  const groupMap = new Map<string, { sampled: string[]; omitted: string[] }>()
  const keptTargets: BrowserAuditPageTarget[] = []
  const omittedPaths: string[] = []

  for (let idx = 0; idx < targets.length; idx++) {
    const target = targets[idx]!
    const pattern = indexToPattern.get(idx)
    if (!pattern) {
      keptTargets.push(target)
      continue
    }
    let group = groupMap.get(pattern)
    if (!group) {
      group = { sampled: [], omitted: [] }
      groupMap.set(pattern, group)
    }
    if (group.sampled.length < samplesPerPattern) {
      group.sampled.push(target.path)
      keptTargets.push(target)
    } else {
      group.omitted.push(target.path)
      omittedPaths.push(target.path)
    }
  }

  const groups: DynamicRouteSampleGroup[] = Array.from(groupMap.entries()).map(([pattern, g]) => ({
    pattern,
    sampled: g.sampled,
    total: g.sampled.length + g.omitted.length,
    omitted: g.omitted,
  }))

  return {
    targets: keptTargets,
    groups,
    omitted_paths: omittedPaths,
  }
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const worker = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      results[idx] = await fn(items[idx]!, idx)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()))
  return results
}

function sanitizeErrorSnippet(raw: string): string {
  return raw
    .replace(/(https?:\/\/)[^@\s/]+@/gi, '$1***@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240)
}

export function formatSmokeNetworkCause(err: unknown): string {
  const describeSingle = (value: unknown, depth = 0): string => {
    if (!value || depth > 3) return ''
    if (typeof value === 'string') return value.trim()
    if (typeof value !== 'object') return String(value)

    const rec = value as {
      name?: unknown
      code?: unknown
      message?: unknown
      cause?: unknown
      errors?: unknown
    }

    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : ''
    const code = typeof rec.code === 'string' && rec.code.trim() ? rec.code.trim() : ''
    const msg = typeof rec.message === 'string' && rec.message.trim() ? rec.message.trim() : ''

    let nested = ''
    if (rec.cause !== undefined && rec.cause !== value) {
      nested = describeSingle(rec.cause, depth + 1)
    } else if (Array.isArray(rec.errors) && rec.errors.length > 0) {
      nested = describeSingle(rec.errors[0], depth + 1)
    }

    const baseParts: string[] = []
    if (code && !msg.includes(code)) {
      baseParts.push(code)
    }
    if (msg) {
      if (name && (name === 'AbortError' || name === 'TimeoutError') && !msg.includes(name)) {
        baseParts.push(`${name}: ${msg}`)
      } else {
        baseParts.push(msg)
      }
    } else if (name && !baseParts.includes(name)) {
      baseParts.push(name)
    }
    const base = baseParts.join(': ')

    if (nested && (!base || !nested.includes(base))) {
      if (!base) return nested
      return `${base}: ${nested}`
    }
    return base || nested
  }

  const formatted = sanitizeErrorSnippet(describeSingle(err))
  return formatted || 'network request failed'
}

export function isTransientHttpStatus(status: number): boolean {
  return status >= 500 && status <= 599
}

export function isTransientNetworkOrTimeoutError(err: unknown): boolean {
  const cause = formatSmokeNetworkCause(err)
  return /(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)|TimeoutError|AbortError|timed?\s*out|timeout\s+\d+\s*ms\s+exceeded|socket hang up|fetch failed|TLS|net::ERR_(?:CONNECTION_RESET|TIMED_OUT|CONNECTION_TIMED_OUT|NETWORK_CHANGED|HTTP2_PROTOCOL_ERROR|SSL_PROTOCOL_ERROR|EMPTY_RESPONSE))/i.test(
    cause,
  )
}

function defaultRetryDelayMs(attempt: number, baseDelayMs: number): number {
  if (baseDelayMs <= 0) return 0
  return baseDelayMs * 2 ** attempt
}

async function sleepRetryDelay(ms: number): Promise<void> {
  if (ms <= 0) return
  await new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

export async function fetchWithTransientRetry(
  url: string,
  init: Omit<RequestInit, 'signal'> = {},
  opts?: {
    fetchImpl?: typeof fetch
    timeoutMs?: number
    maxRetries?: number
    baseDelayMs?: number
  },
): Promise<Response> {
  const fetchImpl = opts?.fetchImpl ?? fetch
  const timeoutMs = opts?.timeoutMs ?? WALKTHROUGH_GOTO_TIMEOUT_MS
  const maxRetries = Math.max(0, opts?.maxRetries ?? WALKTHROUGH_DEFAULT_RETRY_COUNT)
  const baseDelayMs =
    opts?.baseDelayMs ?? (process.env.VITEST ? 0 : WALKTHROUGH_RETRY_BASE_DELAY_MS)

  let lastErr: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (isTransientHttpStatus(res.status) && attempt < maxRetries) {
        try {
          await res.body?.cancel?.()
        } catch {
          // ignore body cancel error
        }
        await sleepRetryDelay(defaultRetryDelayMs(attempt, baseDelayMs))
        continue
      }
      return res
    } catch (err) {
      lastErr = err
      if (attempt < maxRetries && isTransientNetworkOrTimeoutError(err)) {
        await sleepRetryDelay(defaultRetryDelayMs(attempt, baseDelayMs))
        continue
      }
      throw err
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(formatSmokeNetworkCause(lastErr))
}

export async function gotoWithTransientRetry(
  page: PlaywrightPageLike,
  url: string,
  opts?: {
    timeoutMs?: number
    maxRetries?: number
    baseDelayMs?: number
    waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit'
    onRetry?: (attempt: number, reason: string) => void
  },
): Promise<{ status?: () => number } | null | undefined> {
  const timeoutMs = opts?.timeoutMs ?? WALKTHROUGH_GOTO_TIMEOUT_MS
  const maxRetries = Math.max(0, opts?.maxRetries ?? WALKTHROUGH_DEFAULT_RETRY_COUNT)
  const baseDelayMs =
    opts?.baseDelayMs ?? (process.env.VITEST ? 0 : WALKTHROUGH_RETRY_BASE_DELAY_MS)
  const waitUntil = opts?.waitUntil ?? 'domcontentloaded'

  let lastErr: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const gotoRes = (await page.goto(url, {
        waitUntil,
        timeout: timeoutMs,
      })) as { status?: () => number } | null | undefined
      const status = typeof gotoRes?.status === 'function' ? gotoRes.status() : null
      if (typeof status === 'number' && isTransientHttpStatus(status) && attempt < maxRetries) {
        opts?.onRetry?.(attempt + 1, `HTTP ${status}`)
        await sleepRetryDelay(defaultRetryDelayMs(attempt, baseDelayMs))
        continue
      }
      return gotoRes
    } catch (err) {
      lastErr = err
      if (attempt < maxRetries && isTransientNetworkOrTimeoutError(err)) {
        opts?.onRetry?.(attempt + 1, formatSmokeNetworkCause(err))
        await sleepRetryDelay(defaultRetryDelayMs(attempt, baseDelayMs))
        continue
      }
      throw err
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(formatSmokeNetworkCause(lastErr))
}

export const SMOKE_FETCH_RETRY_DELAYS_MS = [150, 350] as const

const TRANSIENT_SMOKE_NETWORK_RE =
  /UND_ERR_SOCKET|ECONNRESET|ETIMEDOUT|EPIPE|other side closed|socket hang up|EAI_AGAIN/i

const NON_TRANSIENT_SMOKE_NETWORK_RE =
  /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ERR_INVALID|CERT_|UNABLE_TO_VERIFY|AbortError|TimeoutError/i

export function isTransientSmokeFetchError(err: unknown): boolean {
  if (!err) return false
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return false
  }
  const causeText = formatSmokeNetworkCause(err)
  if (NON_TRANSIENT_SMOKE_NETWORK_RE.test(causeText)) {
    return false
  }
  if (TRANSIENT_SMOKE_NETWORK_RE.test(causeText)) {
    return true
  }
  return /\bfetch failed\b/i.test(causeText)
}

export async function fetchWithTransientSmokeRetry(
  url: string,
  buildInit: () => RequestInit,
): Promise<Response> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= SMOKE_FETCH_RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await fetch(url, buildInit())
    } catch (err) {
      lastErr = err
      const delayMs = SMOKE_FETCH_RETRY_DELAYS_MS[attempt]
      if (delayMs === undefined || !isTransientSmokeFetchError(err)) {
        throw err
      }
      await new Promise((r) => setTimeout(r, delayMs))
    }
  }
  throw lastErr
}

function stripJsonCommentsAndTrailingCommas(raw: string): string {
  const withoutComments = raw.replace(
    /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match) => (match.startsWith('"') ? match : ''),
  )
  return withoutComments.replace(/,\s*([}\]])/g, '$1')
}

function normalizeHostToHttpsUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed.replace(/\/+$/, '')
  }
  const hostOnly = trimmed
    .replace(/\/\*.*$/, '')
    .replace(/\/+.*$/, '')
    .replace(/^\*\./, '')
    .trim()
  if (!hostOnly || !hostOnly.includes('.')) return null
  return `https://${hostOnly}`
}

function extractReleaseUrl(item: Record<string, unknown>): string | null {
  for (const key of ['deployed_url', 'url', 'worker_url', 'preview_url'] as const) {
    const val = item[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
  }
  return null
}

function extractReleaseTimestamp(item: Record<string, unknown>): string {
  for (const key of ['deployed_at', 'created_at', 'timestamp'] as const) {
    const val = item[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
  }
  return ''
}

export function inferProjectIdFromDir(projectDir: string): string | undefined {
  const profilePath = resolve(projectDir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const parsed = parseYaml(readFileSync(profilePath, 'utf8'))
      if (typeof parsed.project_id === 'string' && parsed.project_id.trim()) {
        return parsed.project_id.trim()
      }
    } catch {
      // ignore malformed profile
    }
  }
  const cfgPath = resolve(projectDir, 'aisaas.config.ts')
  if (existsSync(cfgPath)) {
    try {
      const raw = readFileSync(cfgPath, 'utf8')
      const m = raw.match(/projectId\s*:\s*['"]([^'"]+)['"]/)
      if (m?.[1]?.trim()) return m[1].trim()
    } catch {
      // ignore
    }
  }
  return undefined
}

export function resolveQaProjectDir(ctx: CommandContext, explicitPositionalDir?: string): string {
  const explicitDirFlag = getStringFlag(ctx.flags, 'dir')
  if (explicitDirFlag) {
    return resolve(ctx.cwd, explicitDirFlag)
  }
  if (explicitPositionalDir) {
    return resolve(ctx.cwd, explicitPositionalDir)
  }
  const appId = ctx.project ?? getStringFlag(ctx.flags, 'project')
  if (appId) {
    const linked = getLinkedApp(appId)
    if (linked?.local_dir && existsSync(linked.local_dir)) {
      return resolve(linked.local_dir)
    }
  }
  if (ctx.projectDir) {
    return resolve(ctx.projectDir)
  }
  return resolve(ctx.cwd)
}

function resolveWranglerSandboxUrl(projectDir: string, appId?: string): string | null {
  const wranglerCfg = resolveWranglerConfigPath(projectDir)
  if (!wranglerCfg || !existsSync(wranglerCfg.absolute)) return null
  const raw = readFileSync(wranglerCfg.absolute, 'utf8')

  const extractRouteUrl = (routeEntry: unknown): string | null => {
    if (typeof routeEntry === 'string') {
      return normalizeHostToHttpsUrl(routeEntry)
    }
    if (routeEntry && typeof routeEntry === 'object') {
      const pattern = (routeEntry as { pattern?: unknown }).pattern
      if (typeof pattern === 'string') {
        return normalizeHostToHttpsUrl(pattern)
      }
    }
    return null
  }

  let sandboxWorkerName: string | null = null
  if (wranglerCfg.absolute.endsWith('.json') || wranglerCfg.absolute.endsWith('.jsonc')) {
    try {
      const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw)) as {
        name?: unknown
        env?: {
          sandbox?: {
            name?: unknown
            route?: unknown
            routes?: unknown[]
            vars?: Record<string, unknown>
          }
        }
      }
      const sb = parsed?.env?.sandbox
      if (sb) {
        if (Array.isArray(sb.routes)) {
          for (const r of sb.routes) {
            const url = extractRouteUrl(r)
            if (url) return url
          }
        }
        if (sb.route) {
          const url = extractRouteUrl(sb.route)
          if (url) return url
        }
        if (sb.vars && typeof sb.vars === 'object') {
          for (const key of ['SITE_URL', 'PUBLIC_SITE_URL', 'APP_URL', 'BASE_URL'] as const) {
            const val = sb.vars[key]
            if (typeof val === 'string' && /^https?:\/\//i.test(val.trim())) {
              return val.trim().replace(/\/+$/, '')
            }
          }
        }
        if (typeof sb.name === 'string' && sb.name.trim()) {
          sandboxWorkerName = sb.name.trim()
        }
      }
      if (!sandboxWorkerName && typeof parsed?.name === 'string' && parsed.name.trim()) {
        sandboxWorkerName = parsed.name.trim().endsWith('-sandbox')
          ? parsed.name.trim()
          : `${parsed.name.trim()}-sandbox`
      }
    } catch {
      // fall through to regex inspection
    }
  } else {
    // wrangler.toml [env.sandbox]
    const sbSectionMatch = /\[env\.sandbox\]([\s\S]*?)(?:\n\[|$)/.exec(raw)
    if (sbSectionMatch?.[1]) {
      const sec = sbSectionMatch[1]
      const routeMatch = /\broute\s*=\s*["']([^"']+)["']/.exec(sec)
      if (routeMatch?.[1]) {
        const url = normalizeHostToHttpsUrl(routeMatch[1])
        if (url) return url
      }
      const nameMatch = /\bname\s*=\s*["']([^"']+)["']/.exec(sec)
      if (nameMatch?.[1]?.trim()) {
        sandboxWorkerName = nameMatch[1].trim()
      }
    }
  }

  // Direct *.workers.dev URL mentioned in wrangler config
  const directWorkersMatch = /https?:\/\/[a-z0-9-]+-sandbox\.[a-z0-9-]+\.workers\.dev/i.exec(raw)
  if (directWorkersMatch?.[0]) {
    return directWorkersMatch[0].replace(/\/+$/, '')
  }

  if (sandboxWorkerName) {
    // Infer workers.dev account subdomain from env, wrangler config, aisaas.config.ts, or apps.json
    const subdomainSources: string[] = [
      process.env.CLOUDFLARE_WORKERS_SUBDOMAIN ?? '',
      raw,
    ]
    const cfgPath = resolve(projectDir, 'aisaas.config.ts')
    if (existsSync(cfgPath)) {
      try {
        subdomainSources.push(readFileSync(cfgPath, 'utf8'))
      } catch {
        // ignore
      }
    }
    const linkedDomain = appId ? getLinkedApp(appId)?.domain : undefined
    if (linkedDomain) subdomainSources.push(linkedDomain)

    const envSub = process.env.CLOUDFLARE_WORKERS_SUBDOMAIN?.trim()
    if (envSub) {
      return `https://${sandboxWorkerName}.${envSub.replace(/\.workers\.dev$/i, '')}.workers.dev`
    }
    for (const src of subdomainSources) {
      const m = /\.([a-z0-9-]+)\.workers\.dev/i.exec(src)
      if (m?.[1]) {
        return `https://${sandboxWorkerName}.${m[1]}.workers.dev`
      }
    }
  }

  return null
}

export function resolveSmokeTargetUrl(
  projectDir: string,
  env: TargetEnv,
  appId?: string,
): { url: string; source: 'releases' | 'config' | 'wrangler' | 'app_links' } | null {
  const releaseCandidates = [
    resolve(projectDir, '.aisaas', 'state', 'releases.json'),
    resolve(projectDir, '.aisaas', 'releases.json'),
  ]
  const releases: ReleaseRecord[] = []
  const seenIds = new Set<string>()
  for (const file of releaseCandidates) {
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      const list: unknown[] = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { releases?: unknown }).releases)
          ? (parsed as { releases: unknown[] }).releases
          : parsed &&
              typeof parsed === 'object' &&
              (parsed as Record<string, unknown>)[env] &&
              typeof (parsed as Record<string, unknown>)[env] === 'object'
            ? [{ env, ...((parsed as Record<string, unknown>)[env] as Record<string, unknown>) }]
            : []
      for (const item of list) {
        const res = ReleaseRecordSchema.safeParse(item)
        if (res.success && res.data.deployed_url && res.data.deployed_url.trim().length > 0) {
          if (!seenIds.has(res.data.release_id)) {
            seenIds.add(res.data.release_id)
            releases.push(res.data)
          }
        } else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>
          if (rec.env !== env) continue
          const extractedUrl = extractReleaseUrl(rec)
          if (!extractedUrl) continue
          const recId =
            typeof rec.release_id === 'string' && rec.release_id.trim()
              ? rec.release_id.trim()
              : `raw:${extractedUrl}:${releases.length}`
          if (!seenIds.has(recId)) {
            seenIds.add(recId)
            releases.push({
              release_id: recId,
              project_id: typeof rec.project_id === 'string' ? rec.project_id : 'unknown',
              env,
              commit_sha: typeof rec.commit_sha === 'string' ? rec.commit_sha : '0000000',
              artifact_digest: typeof rec.artifact_digest === 'string' ? rec.artifact_digest : 'unknown',
              deployed_at: extractReleaseTimestamp(rec),
              deployed_url: extractedUrl,
            })
          }
        }
      }
    } catch {
      // ignore malformed releases file
    }
  }

  const envReleasesWithUrl = releases
    .filter((r) => r.env === env && typeof r.deployed_url === 'string' && r.deployed_url.trim().length > 0)
    .sort((a, b) => {
      const ta = Date.parse(a.deployed_at)
      const tb = Date.parse(b.deployed_at)
      if (Number.isNaN(ta) || Number.isNaN(tb)) return 0
      return ta - tb
    })
  const latestRelease = envReleasesWithUrl[envReleasesWithUrl.length - 1]
  if (latestRelease?.deployed_url) {
    return { url: latestRelease.deployed_url.trim(), source: 'releases' }
  }

  const cfgPath = resolve(projectDir, 'aisaas.config.ts')
  if (existsSync(cfgPath)) {
    const content = readFileSync(cfgPath, 'utf8')
    const domain = content.match(new RegExp(`\\b${env}\\s*:\\s*['"](https?://[^'"]+)['"]`))?.[1]
    if (domain) {
      return { url: domain.trim(), source: 'config' }
    }
    const bareEnvDomain = content.match(
      new RegExp(`\\b${env}\\s*:\\s*['"]([a-zA-Z0-9.-]+\\.[a-zA-Z]{2,})['"]`),
    )?.[1]
    if (bareEnvDomain) {
      const normalized = normalizeHostToHttpsUrl(bareEnvDomain)
      if (normalized) {
        return { url: normalized, source: 'config' }
      }
    }
    if (env === 'production') {
      const bareDomain = content.match(/\bdomain\s*:\s*['"]([^'"]+)['"]/)?.[1]
      const normalized = bareDomain ? normalizeHostToHttpsUrl(bareDomain) : null
      if (normalized) {
        return { url: normalized, source: 'config' }
      }
    }
  }

  if (env === 'sandbox') {
    const wranglerUrl = resolveWranglerSandboxUrl(projectDir, appId)
    if (wranglerUrl) {
      return { url: wranglerUrl, source: 'wrangler' }
    }
  }

  if (env === 'production' && appId) {
    const linkedDomain = getLinkedApp(appId)?.domain
    if (linkedDomain && linkedDomain.trim().length > 0) {
      const normalized = normalizeHostToHttpsUrl(linkedDomain)
      if (normalized) {
        return { url: normalized, source: 'app_links' }
      }
    }
  }

  return null
}

export function inferSmokeTargetEnvFromUrl(
  urlStr: string,
  projectDir?: string,
  appId?: string,
): TargetEnv | undefined {
  let parsed: URL
  try {
    parsed = new URL(urlStr)
  } catch {
    return undefined
  }
  const host = parsed.hostname.toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost')) {
    return 'local'
  }
  if (projectDir) {
    for (const candidateEnv of ['sandbox', 'production'] as const) {
      const configured = resolveSmokeTargetUrl(projectDir, candidateEnv, appId)
      if (!configured?.url) continue
      try {
        if (new URL(configured.url).hostname.toLowerCase() === host) {
          return candidateEnv
        }
      } catch {
        // ignore unparseable configured URL
      }
    }
  }
  if (host.startsWith('sandbox.') || host.includes('-sandbox.')) {
    return 'sandbox'
  }
  return undefined
}

export function resolveFailClosedWalkthroughTargetEnv(
  explicitEnv: TargetEnv | undefined,
  baseUrl: string | undefined,
  projectDir: string,
  serveFlag: boolean,
  appId?: string,
): TargetEnv {
  if (explicitEnv) return explicitEnv
  if (serveFlag) return 'local'
  if (baseUrl) {
    const inferred = inferSmokeTargetEnvFromUrl(baseUrl, projectDir, appId)
    if (inferred === 'local' || inferred === 'sandbox' || inferred === 'production') {
      return inferred
    }
    // Fail closed for unknown remote non-loopback hosts so production guards activate by default.
    return 'production'
  }
  return 'local'
}
