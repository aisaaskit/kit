import {
  cancelResponseQuietly,
  createTimedAbort,
  readBoundedBytes,
  safeEmitEvent,
  safeEmitUsage,
} from './_internal.js'
import {
  generateOperationId,
  type CrawledHeading,
  type CrawledImage,
  type CrawledLink,
  type CrawledPage,
  type CrawledVideo,
  type ExtractorTelemetry,
  type FetchLike,
} from './types.js'

export class SsrfBlockedError extends Error {
  readonly code = 'SSRF_BLOCKED'
  readonly target: string

  constructor(target: string, reason: string) {
    super(`Blocked unsafe URL (${reason}): ${target}`)
    this.name = 'SsrfBlockedError'
    this.target = target
  }
}

export interface SafeUrlOptions {
  allowNonDefaultPorts?: boolean
  allowHttp?: boolean
}

export interface CrawlWebPageOptions extends ExtractorTelemetry {
  fetchImpl?: FetchLike
  timeoutMs?: number
  maxBytes?: number
  maxRedirects?: number
  maxTextChars?: number
  userAgent?: string
  headers?: Record<string, string>
  allowNonDefaultPorts?: boolean
  signal?: AbortSignal
  operationId?: string
}

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_REDIRECTS = 5
const DEFAULT_MAX_TEXT_CHARS = 50_000
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (compatible; AISaaSExtractor/0.1; +https://aisaaskit.dev)'

const HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ndash: '–',
  mdash: '—',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  bull: '•',
  middot: '·',
}

export function decodeHtmlEntities(input: string): string {
  return String(input ?? '').replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex) {
        const cp = Number.parseInt(hex, 16)
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match
      }
      if (dec) {
        const cp = Number.parseInt(dec, 10)
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match
      }
      const key = String(named ?? '').toLowerCase()
      return Object.prototype.hasOwnProperty.call(HTML_ENTITIES, key)
        ? HTML_ENTITIES[key]!
        : match
    },
  )
}

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  return (
    a === 0 || // 0.0.0.0/8 ("this network")
    a === 10 || // 10.0.0.0/8 (RFC 1918)
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT)
    a === 127 || // 127.0.0.0/8 (loopback)
    (a === 169 && b === 254) || // 169.254.0.0/16 (link-local & cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 (RFC 1918)
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 (IETF protocol)
    (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24 (RFC 5737 TEST-NET-1)
    (a === 192 && b === 168) || // 192.168.0.0/16 (RFC 1918)
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 (benchmarking)
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 (RFC 5737 TEST-NET-2)
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 (RFC 5737 TEST-NET-3)
    a >= 224 // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  )
}

function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw.toLowerCase()
  if (addr.startsWith('[') && addr.endsWith(']')) {
    addr = addr.slice(1, -1)
  }
  if (!addr || addr.includes('%')) return null

  // Handle dotted-quad IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(':')
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
    const ipv4Part = addr.slice(lastColon + 1)
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ipv4Part)
    if (!m) return null
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
    if (octets.some((o) => o < 0 || o > 255)) return null
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16)
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const doubleColonParts = addr.split('::')
  if (doubleColonParts.length > 2) return null

  const parseSide = (side: string): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const nums: number[] = []
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null
      nums.push(Number.parseInt(token, 16))
    }
    return nums
  }

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]!)
    return groups && groups.length === 8 ? groups : null
  }

  const left = parseSide(doubleColonParts[0]!)
  const right = parseSide(doubleColonParts[1]!)
  if (!left || !right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function isBlockedIpv6(raw: string): boolean {
  const g = parseIpv6Groups(raw)
  if (!g) return true

  const allZero = g.every((n) => n === 0)
  if (allZero) return true // :: unspecified

  const isLoopback = g.slice(0, 7).every((n) => n === 0) && g[7] === 1
  if (isLoopback) return true // ::1 loopback

  // IPv4-mapped ::ffff:0:0/96
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const a = (g[6]! >> 8) & 0xff
    const b = g[6]! & 0xff
    const c = (g[7]! >> 8) & 0xff
    const d = g[7]! & 0xff
    return isBlockedIpv4Octets(a, b, c, d)
  }

  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return true
  }

  // Deprecated IPv4-compatible ::/96
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return true
  }

  // NAT64 well-known prefix 64:ff9b::/96
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const a = (g[6]! >> 8) & 0xff
    const b = g[6]! & 0xff
    const c = (g[7]! >> 8) & 0xff
    const d = g[7]! & 0xff
    return isBlockedIpv4Octets(a, b, c, d)
  }

  // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) {
    return true
  }

  // 6to4 2002::/16 (embedded IPv4 in groups 1..2)
  if (g[0] === 0x2002) {
    const a = (g[1]! >> 8) & 0xff
    const b = g[1]! & 0xff
    const c = (g[2]! >> 8) & 0xff
    const d = g[2]! & 0xff
    if (isBlockedIpv4Octets(a, b, c, d)) return true
  }

  // ULA fc00::/7
  if ((g[0]! & 0xfe00) === 0xfc00) return true
  // Link-local fe80::/10 & deprecated site-local fec0::/10
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return true
  // Multicast ff00::/8
  if ((g[0]! & 0xff00) === 0xff00) return true
  // Discard-only 100::/64
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true
  // Teredo 2001:0000::/32
  if (g[0] === 0x2001 && g[1] === 0x0000) return true

  return false
}

function extractRawAuthorityHost(rawUrl: string): string {
  const afterScheme = rawUrl.replace(/^https?:\/\//i, '')
  const authority = afterScheme.split(/[/?#]/)[0] ?? ''
  const atIdx = authority.lastIndexOf('@')
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority
  if (hostPort.startsWith('[')) {
    const endBracket = hostPort.indexOf(']')
    return endBracket >= 0 ? hostPort.slice(0, endBracket + 1) : hostPort
  }
  const colonIdx = hostPort.indexOf(':')
  return (colonIdx >= 0 ? hostPort.slice(0, colonIdx) : hostPort).trim()
}

function isNumericOrObfuscatedHost(rawHost: string): boolean {
  const host = rawHost.replace(/\.+$/, '').toLowerCase()
  if (!host) return false
  const parts = host.split('.')
  const last = parts[parts.length - 1] ?? ''
  return /^(?:0x[0-9a-f]+|\d+)$/i.test(last)
}

/**
 * Strict SSRF guard: validates that `url` is a safe public http(s) URL.
 * Blocks non-http(s) protocols, credentials, localhost, .local, .internal,
 * metadata hosts, private/loopback/link-local/CGNAT/reserved IPv4 (including
 * hex/octal/integer encodings), and private/loopback/ULA/link-local/mapped IPv6.
 */
export function assertSafePublicUrl(url: string | URL, options: SafeUrlOptions = {}): URL {
  const raw = (url instanceof URL ? url.toString() : String(url ?? '')).trim()
  if (!raw) {
    throw new SsrfBlockedError(raw, 'empty_url')
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw)) {
    throw new SsrfBlockedError(raw, 'unsupported_protocol')
  }

  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new SsrfBlockedError(raw, 'invalid_url')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(raw, 'unsupported_protocol')
  }
  if (options.allowHttp === false && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(raw, 'https_required')
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError(raw, 'embedded_credentials')
  }
  if (
    !options.allowNonDefaultPorts &&
    parsed.port !== '' &&
    parsed.port !== '80' &&
    parsed.port !== '443'
  ) {
    throw new SsrfBlockedError(raw, 'non_default_port')
  }

  const rawAuthorityHost = extractRawAuthorityHost(raw)
  const rawHost = parsed.hostname.toLowerCase()

  // IPv6 literal check
  if (
    rawHost.includes(':') ||
    rawHost.startsWith('[') ||
    rawHost.endsWith(']') ||
    rawAuthorityHost.startsWith('[') ||
    rawAuthorityHost.includes(':')
  ) {
    const ipv6Target = rawHost.includes(':') ? rawHost : rawAuthorityHost
    if (isBlockedIpv6(ipv6Target)) {
      throw new SsrfBlockedError(raw, 'blocked_ipv6_address')
    }
    return parsed
  }

  const host = rawHost.replace(/\.+$/, '')
  if (!host) {
    throw new SsrfBlockedError(raw, 'empty_host')
  }

  // Blocked local / internal / cloud metadata hostnames
  if (
    host === 'localhost' ||
    host === 'localhost.localdomain' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'home.arpa' ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.localhost.localdomain') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === 'instance-data' ||
    host === 'metadata'
  ) {
    throw new SsrfBlockedError(raw, 'local_or_internal_host')
  }

  // Obfuscated / integer / hex / octal / shorthand IPv4 encodings
  if (isNumericOrObfuscatedHost(rawAuthorityHost)) {
    const dotted = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
    if (!dotted) {
      throw new SsrfBlockedError(raw, 'obfuscated_ip')
    }
    const rawParts = rawAuthorityHost.replace(/\.+$/, '').split('.')
    const hasObfuscation =
      rawParts.length !== 4 ||
      rawParts.some((p) => /^0x/i.test(p) || (p.length > 1 && p.startsWith('0')))
    if (
      hasObfuscation ||
      isBlockedIpv4Octets(
        Number(dotted[1]),
        Number(dotted[2]),
        Number(dotted[3]),
        Number(dotted[4]),
      )
    ) {
      throw new SsrfBlockedError(raw, 'private_or_obfuscated_ipv4')
    }
  }

  // Standard dotted IPv4 check
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4Match) {
    if (
      isBlockedIpv4Octets(
        Number(ipv4Match[1]),
        Number(ipv4Match[2]),
        Number(ipv4Match[3]),
        Number(ipv4Match[4]),
      )
    ) {
      throw new SsrfBlockedError(raw, 'private_ipv4_address')
    }
    return parsed
  }

  // Public DNS hostnames must have at least one dot
  if (!host.includes('.')) {
    throw new SsrfBlockedError(raw, 'single_label_host')
  }

  return parsed
}

function getAttr(tag: string, attrName: string): string | undefined {
  const re = new RegExp(
    `\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`,
    'i',
  )
  const m = re.exec(tag)
  if (!m) return undefined
  return decodeHtmlEntities((m[1] ?? m[2] ?? m[3] ?? '').trim())
}

function stripTags(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article|\/header|\/footer)\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function resolveOptionalUrl(rawHref: string | undefined, baseUrl: string): string | undefined {
  if (!rawHref) return undefined
  const trimmed = rawHref.trim()
  if (!trimmed || /^(?:javascript|data|mailto|tel|blob):/i.test(trimmed) || trimmed === '#') {
    return undefined
  }
  try {
    const resolved = new URL(trimmed, baseUrl)
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return undefined
    return resolved.toString()
  } catch {
    return undefined
  }
}

export interface ExtractedHtmlPage {
  title: string
  description: string
  canonical?: string
  lang?: string
  openGraph: Record<string, string>
  jsonLd: unknown[]
  headings: CrawledHeading[]
  text: string
  links: CrawledLink[]
  images: CrawledImage[]
  videos: CrawledVideo[]
}

/**
 * Pure HTML parser extracting metadata, OpenGraph, JSON-LD, headings, clean text,
 * links, images, and videos using edge-safe regex/string scanning (no DOM dependency).
 */
export function extractHtmlPage(
  html: string,
  baseUrl: string,
  options: { maxTextChars?: number } = {},
): ExtractedHtmlPage {
  const maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS
  const rawHtml = String(html ?? '')

  // Strip HTML comments before extracting lang and JSON-LD so commented-out blocks are ignored
  const withoutComments = rawHtml.replace(/<!--[\s\S]*?-->/g, ' ')

  // Extract <html lang="...">
  const htmlTagMatch = /<html\b[^>]*>/i.exec(withoutComments)
  const lang = htmlTagMatch ? getAttr(htmlTagMatch[0], 'lang') : undefined

  // Extract JSON-LD before stripping <script> tags
  const jsonLd: unknown[] = []
  const jsonLdRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  let jm: RegExpExecArray | null
  while ((jm = jsonLdRe.exec(withoutComments)) !== null) {
    const attrs = jm[1] ?? ''
    const typeVal = getAttr(`<script ${attrs}>`, 'type')?.toLowerCase()
    if (typeVal && typeVal.includes('ld+json')) {
      const body = (jm[2] ?? '').trim()
      if (!body) continue
      try {
        const parsed: unknown = JSON.parse(body)
        if (Array.isArray(parsed)) {
          jsonLd.push(...parsed)
        } else if (parsed !== null && parsed !== undefined) {
          jsonLd.push(parsed)
        }
      } catch {
        // Skip malformed JSON-LD blocks gracefully.
      }
    }
  }

  // Strip non-content elements
  const cleaned = withoutComments
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<template\b[\s\S]*?<\/template>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')

  // Meta tags (description + OpenGraph)
  let description = ''
  const openGraph: Record<string, string> = {}
  for (const m of cleaned.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0]
    const content = getAttr(tag, 'content')
    if (content === undefined) continue
    const name = getAttr(tag, 'name')?.toLowerCase()
    const property = getAttr(tag, 'property')?.toLowerCase()
    if (name === 'description' && !description) {
      description = content
    }
    const ogKey = property?.startsWith('og:')
      ? property.slice(3)
      : name?.startsWith('og:')
        ? name.slice(3)
        : undefined
    if (ogKey && !(ogKey in openGraph)) {
      openGraph[ogKey] = content
    }
  }
  if (!description && openGraph.description) {
    description = openGraph.description
  }

  // Canonical link
  let canonical: string | undefined
  for (const m of cleaned.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0]
    const rel = getAttr(tag, 'rel')?.toLowerCase().split(/\s+/) ?? []
    if (rel.includes('canonical')) {
      const href = getAttr(tag, 'href')
      canonical = resolveOptionalUrl(href, baseUrl)
      if (canonical) break
    }
  }

  // Title
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(cleaned)
  const title = (titleMatch ? stripTags(titleMatch[1] ?? '').replace(/\s+/g, ' ') : '') || openGraph.title || ''

  // Headings h1..h6
  const headings: CrawledHeading[] = []
  for (const hm of cleaned.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const level = Number(hm[1])
    const text = stripTags(hm[2] ?? '').replace(/\s+/g, ' ').trim()
    if (text) headings.push({ level, text })
  }

  // Links
  const links: CrawledLink[] = []
  const seenLinks = new Set<string>()
  for (const am of cleaned.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const tag = `<a ${am[1] ?? ''}>`
    const href = resolveOptionalUrl(getAttr(tag, 'href'), baseUrl)
    if (!href || seenLinks.has(href)) continue
    seenLinks.add(href)
    const text = stripTags(am[2] ?? '').replace(/\s+/g, ' ').trim()
    const rel = getAttr(tag, 'rel')
    links.push({ href, text, ...(rel ? { rel } : {}) })
  }

  // Images
  const images: CrawledImage[] = []
  const seenImages = new Set<string>()
  const addImage = (rawSrc: string | undefined, alt?: string) => {
    const src = resolveOptionalUrl(rawSrc, baseUrl)
    if (!src || seenImages.has(src)) return
    seenImages.add(src)
    images.push({ src, ...(alt ? { alt } : {}) })
  }
  for (const im of cleaned.matchAll(/<img\b[^>]*>/gi)) {
    const tag = im[0]
    const src = getAttr(tag, 'src') ?? getAttr(tag, 'data-src')
    const alt = getAttr(tag, 'alt')
    addImage(src, alt)
  }
  if (openGraph.image) {
    addImage(openGraph.image, openGraph['image:alt'])
  }

  // Videos
  const videos: CrawledVideo[] = []
  const seenVideos = new Set<string>()
  const addVideo = (rawSrc: string | undefined, type?: string, poster?: string) => {
    const src = resolveOptionalUrl(rawSrc, baseUrl)
    if (!src || seenVideos.has(src)) return
    seenVideos.add(src)
    const resolvedPoster = resolveOptionalUrl(poster, baseUrl)
    videos.push({
      src,
      ...(type ? { type } : {}),
      ...(resolvedPoster ? { poster: resolvedPoster } : {}),
    })
  }
  for (const vm of cleaned.matchAll(/<video\b([^>]*)>([\s\S]*?)<\/video>/gi)) {
    const tag = `<video ${vm[1] ?? ''}>`
    const body = vm[2] ?? ''
    const poster = getAttr(tag, 'poster')
    const directSrc = getAttr(tag, 'src')
    if (directSrc) {
      addVideo(directSrc, getAttr(tag, 'type'), poster)
    }
    for (const sm of body.matchAll(/<source\b[^>]*>/gi)) {
      const sTag = sm[0]
      addVideo(getAttr(sTag, 'src'), getAttr(sTag, 'type'), poster)
    }
  }
  if (openGraph.video) {
    addVideo(openGraph.video, openGraph['video:type'])
  }

  // Clean readable text (prefer <main> or <body>)
  const mainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(cleaned)
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(cleaned)
  const textSource = mainMatch?.[1] ?? bodyMatch?.[1] ?? cleaned
  const text = stripTags(textSource).slice(0, maxTextChars)

  return {
    title,
    description,
    ...(canonical ? { canonical } : {}),
    ...(lang ? { lang } : {}),
    openGraph,
    jsonLd,
    headings,
    text,
    links,
    images,
    videos,
  }
}

/**
 * SSRF-safe web page crawler with timeout, maxBytes cap, redirect validation,
 * and structured HTML metadata/content extraction.
 */
export async function crawlWebPage(
  url: string,
  options: CrawlWebPageOptions = {},
): Promise<CrawledPage> {
  const operationId = options.operationId ?? generateOperationId('web')
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const safeOpts: SafeUrlOptions = { allowNonDefaultPorts: options.allowNonDefaultPorts }

  const initialParsed = assertSafePublicUrl(url, safeOpts)
  const startedAt = Date.now()
  const deadlineMs = startedAt + timeoutMs

  let currentUrl = initialParsed.toString()
  const redirectChain: string[] = []
  let finalResponse: Response | null = null
  let activeTimed: ReturnType<typeof createTimedAbort> | null = null

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const remaining = deadlineMs - Date.now()
      if (remaining <= 0) {
        throw new Error(`Crawl timed out after ${timeoutMs}ms`)
      }

      const timed = createTimedAbort(remaining, options.signal)
      let response: Response
      try {
        response = await fetchImpl(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: timed.signal,
          headers: {
            'user-agent': options.userAgent ?? DEFAULT_USER_AGENT,
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7',
            ...(options.headers ?? {}),
          },
        })
      } catch (err) {
        timed.cleanup()
        if (timed.isTimedOut()) {
          throw new Error(`Crawl timed out after ${timeoutMs}ms`)
        }
        throw err
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        await cancelResponseQuietly(response)
        timed.cleanup()
        if (!location) {
          throw new Error(`Redirect response (${response.status}) missing Location header`)
        }
        if (hop >= maxRedirects) {
          throw new Error(`Too many redirects (max ${maxRedirects})`)
        }
        const nextResolved = new URL(location, currentUrl)
        assertSafePublicUrl(nextResolved, safeOpts)
        redirectChain.push(currentUrl)
        currentUrl = nextResolved.toString()
        continue
      }

      finalResponse = response
      activeTimed = timed
      break
    }

    if (!finalResponse) {
      throw new Error(`Too many redirects (max ${maxRedirects})`)
    }

    let bytes: Uint8Array<ArrayBuffer>
    try {
      if (!finalResponse.ok) {
        const status = finalResponse.status
        await cancelResponseQuietly(finalResponse)
        throw new Error(`HTTP ${status} fetching ${currentUrl}`)
      }

      const bodyResult = await readBoundedBytes(finalResponse, maxBytes, activeTimed?.signal)
      bytes = bodyResult.bytes
    } catch (err) {
      if (activeTimed?.isTimedOut()) {
        throw new Error(`Crawl timed out after ${timeoutMs}ms`)
      }
      throw err
    } finally {
      activeTimed?.cleanup()
      activeTimed = null
    }
    const contentType = finalResponse.headers.get('content-type') ?? 'text/html'
    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
    const finalUrl = finalResponse.url || currentUrl
    const isHtml =
      contentType.toLowerCase().includes('html') ||
      contentType.toLowerCase().includes('xhtml') ||
      /<!doctype\s+html|<html\b/i.test(decoded.slice(0, 512))

    const extracted = isHtml
      ? extractHtmlPage(decoded, finalUrl, { maxTextChars: options.maxTextChars })
      : {
          title: '',
          description: '',
          openGraph: {},
          jsonLd: [],
          headings: [],
          text: decoded.trim().slice(0, options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS),
          links: [],
          images: [],
          videos: [],
        }

    const latencyMs = Math.max(0, Date.now() - startedAt)
    const page: CrawledPage = {
      url: initialParsed.toString(),
      finalUrl,
      status: finalResponse.status,
      contentType,
      fetchedAt: new Date().toISOString(),
      latencyMs,
      bytes: bytes.byteLength,
      ...extracted,
      redirectChain,
    }

    safeEmitUsage(options.onUsage, {
      operation_id: operationId,
      module: 'web',
      provider: 'direct_http',
      unit_type: 'page',
      units: 1,
      cost_usd: 0,
      latency_ms: latencyMs,
      ok: true,
      http_status: finalResponse.status,
      error_code: null,
      occurred_at: page.fetchedAt,
      meta: { bytes: bytes.byteLength, redirects: redirectChain.length },
    })

    safeEmitEvent(options.onEvent, {
      type: 'web.crawled',
      module: 'web',
      operation_id: operationId,
      provider: 'direct_http',
      latency_ms: latencyMs,
      ok: true,
      occurred_at: page.fetchedAt,
      data: { url: page.url, finalUrl: page.finalUrl, status: page.status, bytes: page.bytes },
    })

    return page
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt)
    const message = err instanceof Error ? err.message : String(err)
    const errorCode = err instanceof SsrfBlockedError ? err.code : 'crawl_failed'

    safeEmitUsage(options.onUsage, {
      operation_id: operationId,
      module: 'web',
      provider: 'direct_http',
      unit_type: 'page',
      units: 1,
      cost_usd: 0,
      latency_ms: latencyMs,
      ok: false,
      http_status: finalResponse?.status ?? null,
      error_code: errorCode,
      occurred_at: new Date().toISOString(),
    })

    safeEmitEvent(options.onEvent, {
      type: 'web.failed',
      module: 'web',
      operation_id: operationId,
      provider: 'direct_http',
      latency_ms: latencyMs,
      ok: false,
      error: message,
      occurred_at: new Date().toISOString(),
    })

    throw err
  }
}
