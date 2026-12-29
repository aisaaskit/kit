import { AisaasError } from '@aisaaskit/core'
import { resolveFetchImpl } from './_fetch.js'

export interface SafeFetchOptions {
  maxRedirects?: number
  allowedProtocols?: readonly string[]
  allowedHosts?: readonly string[]
  /** Permits `http://` for public targets (never permits private, loopback, or cloud metadata hosts). */
  allowInsecureHttp?: boolean
  /** Permits the initial URL's exact origin when local dev HTTP is used, while still blocking all redirects to private/loopback/metadata IPs. */
  allowInitialPrivateOrigin?: boolean
  fetchImpl?: typeof fetch
  resolveHost?: (hostname: string) => Promise<string[]>
  timeoutMs?: number
  onRedirect?: (nextUrl: URL, hop: number) => void
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
])

const BLOCKED_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa']

export function hostMatchesAllowlist(hostname: string, allowlist: readonly string[]): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  for (const rawEntry of allowlist) {
    const entry = rawEntry.trim().toLowerCase().replace(/\.+$/, '')
    if (!entry) continue
    if (entry.startsWith('.')) {
      if (lower.endsWith(entry) && lower.length > entry.length) return true
    } else if (entry.startsWith('*.')) {
      const suffix = entry.slice(1)
      if (lower.endsWith(suffix) && lower.length > suffix.length) return true
    } else if (lower === entry) {
      return true
    }
  }
  return false
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return null
  const octets = match.slice(1).map((n) => Number.parseInt(n, 10))
  if (octets.some((o) => o < 0 || o > 255)) return null
  return octets as [number, number, number, number]
}

function expandIpv6(raw: string): number[] | null {
  let addr = raw
  const lastColon = addr.lastIndexOf(':')
  if (lastColon === -1) return null

  const tail = addr.slice(lastColon + 1)
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail)
    if (!v4) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const doubleColonParts = addr.split('::')
  if (doubleColonParts.length > 2) return null

  const parsePart = (part: string): number[] | null => {
    if (part === '') return []
    const tokens = part.split(':')
    const out: number[] = []
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null
      out.push(Number.parseInt(tok, 16))
    }
    return out
  }

  if (doubleColonParts.length === 1) {
    const hextets = parsePart(doubleColonParts[0])
    return hextets && hextets.length === 8 ? hextets : null
  }

  const left = parsePart(doubleColonParts[0])
  const right = parsePart(doubleColonParts[1])
  if (!left || !right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

export function isPrivateOrReservedIp(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '').split('%')[0]
  if (!host) return true

  // Multi-part hex/octal IPv4 obfuscation (e.g. 0x7f.0.0.1, 0177.0.0.1)
  if (
    /^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+)){1,3}$/i.test(host) &&
    !parseIpv4(host)
  ) {
    return true
  }
  if (/^0[0-7]+\./.test(host) || /\.0[0-7]+/.test(host)) {
    return true
  }

  // Check IPv4
  const v4 = parseIpv4(host)
  if (v4) {
    const [a, b, c] = v4
    if (a === 0) return true // 0.0.0.0/8 current network
    if (a === 10) return true // 10.0.0.0/8 private
    if (a === 127) return true // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud metadata (169.254.169.254)
    if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 private
    if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24 IETF protocol assignments
    if (a === 192 && b === 168) return true // 192.168.0.0/16 private
    if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmarking
    if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT + Alibaba metadata 100.100.100.200
    if (a >= 224) return true // multicast & reserved
    return false
  }

  // Check IPv6 via full 8-hextet expansion
  if (host.includes(':')) {
    const hextets = expandIpv6(host)
    if (!hextets) return true // fail closed on malformed IPv6 literal
    const [h0, h1, h2, h3, h4, h5] = hextets
    // ::/96 (includes ::/128, ::1, and IPv4-compatible [::127.0.0.1])
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) return true
    // ::ffff:0:0:0/96 (IPv4-translated RFC 2765)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) return true
    // 64:ff9b::/96 (NAT64 well-known prefix)
    if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true
    // 64:ff9b:1::/48 (NAT64 local-use prefix)
    if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) return true
    // 2002::/16 (6to4 tunneling)
    if (h0 === 0x2002) return true
    // fc00::/7 Unique Local, fe80::/10 Link-Local, ff00::/8 Multicast
    if ((h0 & 0xfe00) === 0xfc00) return true
    if ((h0 & 0xffc0) === 0xfe80) return true
    if ((h0 & 0xff00) === 0xff00) return true
    return false
  }

  return false
}

function isCloudMetadataIpv4(a: number, b: number, c: number, d: number): boolean {
  if (a === 169 && b === 254) return true
  if (a === 100 && b === 100 && c === 100 && d === 200) return true
  return false
}

function isCloudMetadataTarget(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '').split('%')[0]
  if (
    clean === 'metadata' ||
    clean === 'metadata.google.internal' ||
    clean === 'metadata.goog' ||
    clean === 'instance-data'
  ) {
    return true
  }
  const v4 = parseIpv4(clean)
  if (v4) {
    return isCloudMetadataIpv4(v4[0], v4[1], v4[2], v4[3])
  }
  if (clean.includes(':')) {
    const hextets = expandIpv6(clean)
    if (!hextets) return false
    const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets
    // AWS IMDSv2 IPv6 endpoint: fd00:ec2::254
    if (
      h0 === 0xfd00 &&
      h1 === 0x0ec2 &&
      h2 === 0 &&
      h3 === 0 &&
      h4 === 0 &&
      h5 === 0 &&
      h6 === 0 &&
      h7 === 0x0254
    ) {
      return true
    }
    // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), IPv4-translated (::ffff:0:0:0/96),
    // and NAT64 prefixes (64:ff9b::/96, 64:ff9b:1::/48) carrying IPv4 in the trailing 32 bits
    const hasEmbeddedTailIpv4 =
      (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0xffff || h5 === 0)) ||
      (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) ||
      (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) ||
      (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001)
    if (hasEmbeddedTailIpv4) {
      const a = (h6 >> 8) & 0xff
      const b = h6 & 0xff
      const c = (h7 >> 8) & 0xff
      const d = h7 & 0xff
      if (isCloudMetadataIpv4(a, b, c, d)) return true
    }
    // 6to4 (2002::/16) carrying IPv4 in h1..h2
    if (h0 === 0x2002) {
      const a = (h1 >> 8) & 0xff
      const b = h1 & 0xff
      const c = (h2 >> 8) & 0xff
      const d = h2 & 0xff
      if (isCloudMetadataIpv4(a, b, c, d)) return true
    }
  }
  if (hostname.includes(':')) {
    const hextets = expandIpv6(hostname)
    if (hextets) {
      const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets
      // AWS IPv6 IMDS: fd00:ec2::254
      if (
        h0 === 0xfd00 &&
        h1 === 0x0ec2 &&
        h2 === 0 &&
        h3 === 0 &&
        h4 === 0 &&
        h5 === 0 &&
        h6 === 0 &&
        h7 === 0x0254
      ) {
        return true
      }
      // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), IPv4-translated (::ffff:0:0:0/96),
      // and NAT64 well-known (64:ff9b::/96) embedding 169.254.0.0/16 or 100.100.100.200
      const isEmbeddedV4 =
        (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0xffff || h5 === 0)) ||
        (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) ||
        (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0)
      if (isEmbeddedV4) {
        if (h6 === 0xa9fe) return true
        if (h6 === 0x6464 && h7 === 0x64c8) return true
      }
    }
  }
  return false
}

export async function assertSafeUrl(
  rawUrl: string | URL,
  options: Pick<
    SafeFetchOptions,
    'allowedProtocols' | 'allowedHosts' | 'allowInsecureHttp' | 'resolveHost'
  > & { exemptedOrigin?: string } = {},
): Promise<URL> {
  if (typeof rawUrl === 'string' && (!rawUrl.trim() || /[\r\n]/.test(rawUrl))) {
    throw new AisaasError('SSRF_BLOCKED', 'URL must be a single-line non-empty URL')
  }

  let parsed: URL
  try {
    parsed = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(rawUrl.trim())
  } catch {
    throw new AisaasError('SSRF_BLOCKED', `Invalid URL "${String(rawUrl)}"`)
  }

  if (parsed.username || parsed.password) {
    throw new AisaasError('SSRF_BLOCKED', 'URL must not embed credentials')
  }

  const allowedProtocols =
    options.allowedProtocols ?? (options.allowInsecureHttp ? ['http:', 'https:'] : ['https:'])
  const isExemptOrigin =
    Boolean(options.exemptedOrigin) && parsed.origin === options.exemptedOrigin
  const effectiveProtocols =
    options.allowedProtocols ??
    (options.allowInsecureHttp || isExemptOrigin ? ['http:', 'https:'] : ['https:'])

  // Block non-HTTP(S) protocols before inspecting hostnames
  if (
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'https:' &&
    !allowedProtocols.includes(parsed.protocol)
  ) {
    throw new AisaasError('SSRF_BLOCKED', `Blocked URL protocol "${parsed.protocol}"`)
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!hostname) {
    throw new AisaasError('SSRF_BLOCKED', 'Blocked empty URL hostname')
  }

  // Cloud metadata targets are ALWAYS blocked (even when allowInsecureHttp or allowInitialPrivateOrigin is set)
  if (isCloudMetadataTarget(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new AisaasError('SSRF_BLOCKED', `Blocked private/loopback/metadata IP "${hostname}"`)
    }
    throw new AisaasError('SSRF_BLOCKED', `Blocked cloud metadata host "${hostname}"`)
  }

  if (!isExemptOrigin) {
    if (
      BLOCKED_HOSTNAMES.has(hostname) ||
      BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
    ) {
      throw new AisaasError('SSRF_BLOCKED', `Blocked internal/loopback hostname "${hostname}"`)
    }

    // Decimal/octal/hex integer IP obfuscation guard (e.g. http://2130706433 or http://0x7f000001)
    if (/^\d+$/.test(hostname) || /^0x[0-9a-f]+$/i.test(hostname)) {
      throw new AisaasError('SSRF_BLOCKED', `Blocked obfuscated numeric host "${hostname}"`)
    }

    if (isPrivateOrReservedIp(hostname)) {
      throw new AisaasError('SSRF_BLOCKED', `Blocked private/loopback/metadata IP "${hostname}"`)
    }
  }

  if (!effectiveProtocols.includes(parsed.protocol)) {
    throw new AisaasError('SSRF_BLOCKED', `Blocked URL protocol "${parsed.protocol}"`)
  }

  if (!isExemptOrigin && options.resolveHost) {
    const resolvedIps = await options.resolveHost(hostname)
    for (const ip of resolvedIps) {
      if (isPrivateOrReservedIp(ip)) {
        throw new AisaasError(
          'SSRF_BLOCKED',
          `Hostname "${hostname}" resolved to blocked private/metadata IP "${ip}"`,
        )
      }
    }
  }

  if (options.allowedHosts && options.allowedHosts.length > 0) {
    if (!hostMatchesAllowlist(hostname, options.allowedHosts)) {
      throw new AisaasError(
        'SSRF_BLOCKED',
        `URL host "${hostname}" is not in the configured allowedHosts list`,
      )
    }
  }

  return parsed
}

const SENSITIVE_REDIRECT_HEADERS = ['authorization', 'cookie', 'proxy-authorization'] as const

function buildTimeoutSignal(
  timeoutMs: number | undefined,
  existingSignal: AbortSignal | null | undefined,
): { signal: AbortSignal | undefined; cleanup: () => void } {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { signal: existingSignal ?? undefined, cleanup: () => undefined }
  }
  const hasAbortTimeout =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
  const hasAbortAny =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function'

  if (hasAbortTimeout) {
    const timeoutSig = AbortSignal.timeout(Math.floor(timeoutMs))
    if (!existingSignal) {
      return { signal: timeoutSig, cleanup: () => undefined }
    }
    if (hasAbortAny) {
      return { signal: AbortSignal.any([existingSignal, timeoutSig]), cleanup: () => undefined }
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation timed out.', 'TimeoutError'))
  }, Math.floor(timeoutMs))
  const onExternalAbort = () => controller.abort(existingSignal?.reason)
  if (existingSignal) {
    if (existingSignal.aborted) {
      clearTimeout(timer)
      controller.abort(existingSignal.reason)
      return { signal: controller.signal, cleanup: () => undefined }
    }
    existingSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      existingSignal?.removeEventListener('abort', onExternalAbort)
    },
  }
}

/**
 * SSRF-hardened fetch: validates the initial URL AND every redirect hop manually,
 * honors `options.timeoutMs`, strips sensitive headers on cross-origin redirects,
 * cancels intermediate redirect bodies, and converts POST->GET on 301/302/303.
 */
export async function safeFetch(
  inputUrl: string | URL,
  init: RequestInit = {},
  options: SafeFetchOptions = {},
): Promise<Response> {
  const fetchFn = resolveFetchImpl(options.fetchImpl)
  const maxRedirects = options.maxRedirects ?? 5
  let initialExemptedOrigin: string | undefined
  if (options.allowInitialPrivateOrigin) {
    try {
      const preParsed = inputUrl instanceof URL ? inputUrl : new URL(String(inputUrl).trim())
      initialExemptedOrigin = preParsed.origin
    } catch {
      // let assertSafeUrl throw SSRF_BLOCKED below
    }
  }
  let currentUrl = await assertSafeUrl(inputUrl, {
    ...options,
    ...(initialExemptedOrigin ? { exemptedOrigin: initialExemptedOrigin } : {}),
  })
  let currentMethod = (init.method ?? 'GET').toUpperCase()
  let currentBody = init.body
  const currentHeaders = new Headers(init.headers)
  const { signal, cleanup } = buildTimeoutSignal(options.timeoutMs, init.signal)

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const hopInit: RequestInit = {
        ...init,
        method: currentMethod,
        headers: currentHeaders,
        redirect: 'manual',
        ...(signal ? { signal } : {}),
      }
      if (currentBody === undefined) {
        delete hopInit.body
      } else {
        hopInit.body = currentBody
      }

      const response = await fetchFn(currentUrl.toString(), hopInit)

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        if (!location) return response
        await response.body?.cancel().catch(() => undefined)
        if (hop === maxRedirects) {
          throw new AisaasError('SSRF_BLOCKED', `Exceeded maximum redirect hops (${maxRedirects})`)
        }
        const nextUrl = new URL(location, currentUrl)
        options.onRedirect?.(nextUrl, hop + 1)
        // Redirect targets NEVER inherit allowInitialPrivateOrigin: 302 to 127.0.0.1 / 169.254.169.254 is always blocked!
        const safeNextUrl = await assertSafeUrl(nextUrl, options)

        if (safeNextUrl.origin !== currentUrl.origin) {
          for (const hdr of SENSITIVE_REDIRECT_HEADERS) {
            currentHeaders.delete(hdr)
          }
        }

        if (
          (response.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD') ||
          ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
        ) {
          currentMethod = 'GET'
          currentBody = undefined
          currentHeaders.delete('content-length')
          currentHeaders.delete('content-type')
        }

        currentUrl = safeNextUrl
        continue
      }

      return response
    }

    throw new AisaasError('SSRF_BLOCKED', 'Redirect loop terminated')
  } finally {
    cleanup()
  }
}

export interface SafeFetchWithAllowlistOptions
  extends Omit<
    SafeFetchOptions,
    'allowedHosts' | 'allowedProtocols' | 'allowInsecureHttp' | 'allowInitialPrivateOrigin'
  > {
  /** Required non-empty hostname allowlist (exact host, `.domain.com`, or `*.domain.com`). */
  allowedHosts: readonly string[]
}

/**
 * Fail-closed allowlisted outbound HTTPS fetch primitive for Cloudflare Workers & Node.
 * - Forces `redirect: 'manual'` on every hop (compatible with CF Workers `<2026-12-22`).
 * - Requires a non-empty `allowedHosts` list (throws `VALIDATION_ERROR` if empty).
 * - Enforces `https:` only and validates initial URL + every redirect hop against `allowedHosts`
 *   and the private/loopback/cloud-metadata IP blocklist (`169.254.169.254`, `127/8`, `10/8`,
 *   `172.16/12`, `192.168/16`, `::1`, `fc00::/7`, etc.).
 */
export async function safeFetchWithAllowlist(
  inputUrl: string | URL,
  options: SafeFetchWithAllowlistOptions,
  init: RequestInit = {},
): Promise<Response> {
  const normalizedAllowlist = (options?.allowedHosts ?? [])
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry.length > 0)
  if (normalizedAllowlist.length === 0) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'safeFetchWithAllowlist requires a non-empty allowedHosts list',
      { status: 400 },
    )
  }

  return safeFetch(inputUrl, init, {
    ...options,
    allowedHosts: normalizedAllowlist,
    allowedProtocols: ['https:'],
    allowInsecureHttp: false,
    allowInitialPrivateOrigin: false,
  })
}

/**
 * `.mp4` / binary HTTP `206 Partial Content` Range byte slicer.
 */
export function serveRangeResponse(
  data: Uint8Array,
  rangeHeader: string | null,
  options: { contentType?: string; cacheControl?: string } = {},
): Response {
  const total = data.byteLength
  const contentType = options.contentType ?? 'video/mp4'
  const baseHeaders: Record<string, string> = {
    'content-type': contentType,
    'accept-ranges': 'bytes',
    ...(options.cacheControl ? { 'cache-control': options.cacheControl } : {}),
  }

  if (!rangeHeader) {
    return new Response(data.slice(), {
      status: 200,
      headers: {
        ...baseHeaders,
        'content-length': String(total),
      },
    })
  }

  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
  if (!match || total === 0) {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, 'content-range': `bytes */${total}` },
    })
  }

  const [, startStr, endStr] = match
  let start: number
  let end: number

  if (startStr === '' && endStr !== '') {
    const suffix = Number.parseInt(endStr, 10)
    if (Number.isNaN(suffix) || suffix <= 0) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'content-range': `bytes */${total}` },
      })
    }
    start = Math.max(0, total - suffix)
    end = total - 1
  } else {
    start = Number.parseInt(startStr, 10)
    end = endStr === '' ? total - 1 : Number.parseInt(endStr, 10)
    if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= total || end < start) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'content-range': `bytes */${total}` },
      })
    }
    end = Math.min(end, total - 1)
  }

  const chunk = data.slice(start, end + 1)
  return new Response(chunk, {
    status: 206,
    headers: {
      ...baseHeaders,
      'content-range': `bytes ${start}-${end}/${total}`,
      'content-length': String(chunk.byteLength),
    },
  })
}

/**
 * Rewrites literal `@` in static asset pathnames (e.g. `/img/hero@2x.webp`) to `%40`
 * internally so Cloudflare Static Assets does not emit a `307` redirect.
 */
export function rewriteAtAssetRequest(request: Request): Request {
  const url = new URL(request.url)
  if (!url.pathname.includes('@')) {
    return request
  }
  const encodedPath = url.pathname
    .split('/')
    .map((segment) => segment.replaceAll('@', '%40'))
    .join('/')
  const rewrittenUrl = `${url.origin}${encodedPath}${url.search}`
  return new Request(rewrittenUrl, request)
}

/**
 * Zero-copy streaming response forwarder (avoids buffering large upstream bodies in Worker memory).
 */
export function createZeroCopyStreamResponse(
  upstream: Response,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers(upstream.headers)
  for (const [k, v] of Object.entries(extraHeaders)) {
    headers.set(k, v)
  }
  if (!upstream.body) {
    return new Response(null, { status: upstream.status, headers })
  }
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  void upstream.body.pipeTo(writable).catch(() => {
    // caller aborted stream
  })
  return new Response(readable, { status: upstream.status, headers })
}

export interface CronBudgetOptions {
  maxSubrequests?: number
  maxStatements?: number
}

export interface CronBudgetTask<T = unknown> {
  id: string
  priority: number // lower number = higher priority (e.g. 1 runs before 10)
  estimatedSubrequests?: number
  estimatedStatements?: number
  run: (budget: CronTaskBudgetHandle) => Promise<T>
}

export interface CronTaskBudgetHandle {
  consumeSubrequest(count?: number): boolean
  consumeStatement(count?: number): boolean
  remaining(): { subrequests: number; statements: number }
}

export interface CronBudgetRunReport {
  executed: string[]
  deferred: Array<{ id: string; reason: string }>
  failed: Array<{ id: string; error: string }>
  usedSubrequests: number
  usedStatements: number
  remainingSubrequests: number
  remainingStatements: number
}

/**
 * Workers Free friendly Cron subrequest & SQL statement priority budget manager
 * (defaults: `{ maxSubrequests: 45, maxStatements: 45 }`).
 */
export class CronBudgetManager {
  private readonly maxSubrequests: number
  private readonly maxStatements: number
  private usedSubrequests = 0
  private usedStatements = 0

  constructor(options: CronBudgetOptions = {}) {
    this.maxSubrequests = options.maxSubrequests ?? 45
    this.maxStatements = options.maxStatements ?? 45
  }

  get remainingSubrequests(): number {
    return Math.max(0, this.maxSubrequests - this.usedSubrequests)
  }

  get remainingStatements(): number {
    return Math.max(0, this.maxStatements - this.usedStatements)
  }

  canAfford(subrequests = 0, statements = 0): boolean {
    return (
      this.usedSubrequests + subrequests <= this.maxSubrequests &&
      this.usedStatements + statements <= this.maxStatements
    )
  }

  consumeSubrequest(count = 1): boolean {
    if (this.usedSubrequests + count > this.maxSubrequests) return false
    this.usedSubrequests += count
    return true
  }

  consumeStatement(count = 1): boolean {
    if (this.usedStatements + count > this.maxStatements) return false
    this.usedStatements += count
    return true
  }

  async runTasks(tasks: readonly CronBudgetTask[]): Promise<CronBudgetRunReport> {
    const sorted = [...tasks].sort((a, b) => a.priority - b.priority)
    const executed: string[] = []
    const deferred: Array<{ id: string; reason: string }> = []
    const failed: Array<{ id: string; error: string }> = []

    const handle: CronTaskBudgetHandle = {
      consumeSubrequest: (count = 1) => this.consumeSubrequest(count),
      consumeStatement: (count = 1) => this.consumeStatement(count),
      remaining: () => ({
        subrequests: this.remainingSubrequests,
        statements: this.remainingStatements,
      }),
    }

    for (const task of sorted) {
      const needSub = task.estimatedSubrequests ?? 0
      const needStmt = task.estimatedStatements ?? 0
      if (!this.canAfford(needSub, needStmt)) {
        deferred.push({
          id: task.id,
          reason: `budget_exceeded(need sub=${needSub},stmt=${needStmt}; rem sub=${this.remainingSubrequests},stmt=${this.remainingStatements})`,
        })
        continue
      }

      try {
        await task.run(handle)
        executed.push(task.id)
      } catch (err) {
        failed.push({
          id: task.id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    return {
      executed,
      deferred,
      failed,
      usedSubrequests: this.usedSubrequests,
      usedStatements: this.usedStatements,
      remainingSubrequests: this.remainingSubrequests,
      remainingStatements: this.remainingStatements,
    }
  }
}
