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
  // Dotted-quad all-numeric IPv4 with leading-zero octal segment(s) (e.g. 012.0.0.1, 10.0.0.01)
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && /(?:^|\.)0\d+/.test(host)) {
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

export type SafeFetchBatchRequest =
  | string
  | URL
  | {
      url: string | URL
      init?: RequestInit
      key?: string
    }

export interface SafeFetchBatchOptions
  extends Omit<SafeFetchOptions, 'timeoutMs' | 'onRedirect'> {
  /** Maximum concurrent in-flight requests (default: `4`). */
  concurrency?: number
  /** Total wall-clock budget in milliseconds for the entire batch (default: `15000`). */
  totalBudgetMs?: number
  /** Per-request timeout in milliseconds (default: `5000`). */
  perRequestTimeoutMs?: number
  /** Hard cap on total outbound subrequests including redirect hops (default: `40`). */
  maxSubrequests?: number
  /** Optional external AbortSignal to cancel the batch early. */
  signal?: AbortSignal
}

export type SafeFetchBatchItemStatus =
  | 'ok'
  | 'error'
  | 'timeout'
  | 'budget_exceeded'
  | 'subrequest_limit'
  | 'ssrf_blocked'

export interface SafeFetchBatchItemResult {
  index: number
  url: string
  key?: string
  ok: boolean
  status: SafeFetchBatchItemStatus
  response?: Response
  error?: string
  errorCode?: string
  durationMs: number
}

export interface SafeFetchBatchResult {
  results: SafeFetchBatchItemResult[]
  succeeded: number
  failed: number
  skipped: number
  partial: boolean
  budgetExceeded: boolean
  subrequestLimitReached: boolean
  subrequestsUsed: number
  elapsedMs: number
}

function combineAbortSignals(
  signals: ReadonlyArray<AbortSignal | null | undefined>,
): { signal: AbortSignal | undefined; cleanup: () => void } {
  const active = signals.filter((s): s is AbortSignal => Boolean(s))
  if (active.length === 0) return { signal: undefined, cleanup: () => undefined }
  if (active.length === 1) return { signal: active[0], cleanup: () => undefined }
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any(active), cleanup: () => undefined }
  }
  const controller = new AbortController()
  const listeners: Array<() => void> = []
  for (const sig of active) {
    if (sig.aborted) {
      controller.abort(sig.reason)
      return { signal: controller.signal, cleanup: () => undefined }
    }
    const onAbort = () => controller.abort(sig.reason)
    sig.addEventListener('abort', onAbort, { once: true })
    listeners.push(() => sig.removeEventListener('abort', onAbort))
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const remove of listeners) remove()
    },
  }
}

/**
 * Bounded-concurrency SSRF-safe batch fetcher with a shared wall-clock `AbortController`
 * budget and hard subrequest counter cap (Cloudflare Workers safe).
 * Preserves input order and returns structured full or partial results without rejecting the batch.
 */
export async function safeFetchBatch(
  requests: ReadonlyArray<SafeFetchBatchRequest>,
  options: SafeFetchBatchOptions = {},
): Promise<SafeFetchBatchResult> {
  const startedAt = Date.now()
  const total = requests.length
  if (total === 0) {
    return {
      results: [],
      succeeded: 0,
      failed: 0,
      skipped: 0,
      partial: false,
      budgetExceeded: false,
      subrequestLimitReached: false,
      subrequestsUsed: 0,
      elapsedMs: 0,
    }
  }

  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 4))
  const totalBudgetMs =
    options.totalBudgetMs !== undefined && Number.isFinite(options.totalBudgetMs)
      ? Math.max(1, Math.floor(options.totalBudgetMs))
      : 15_000
  const perRequestTimeoutMs =
    options.perRequestTimeoutMs !== undefined && Number.isFinite(options.perRequestTimeoutMs)
      ? Math.max(1, Math.floor(options.perRequestTimeoutMs))
      : 5_000
  const maxSubrequests =
    options.maxSubrequests !== undefined && Number.isFinite(options.maxSubrequests)
      ? Math.max(0, Math.floor(options.maxSubrequests))
      : 40

  const deadlineAt = startedAt + totalBudgetMs
  const batchController = new AbortController()
  let budgetExceeded = false
  let subrequestLimitReached = false
  let subrequestsUsed = 0

  const budgetTimer = setTimeout(() => {
    budgetExceeded = true
    batchController.abort(new DOMException('Total batch time budget exceeded.', 'TimeoutError'))
  }, totalBudgetMs)
  if (typeof budgetTimer === 'object' && budgetTimer !== null && 'unref' in budgetTimer) {
    ;(budgetTimer as { unref?: () => void }).unref?.()
  }

  const onExternalAbort = () => {
    batchController.abort(options.signal?.reason)
  }
  if (options.signal) {
    if (options.signal.aborted) {
      batchController.abort(options.signal.reason)
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }

  const results = new Array<SafeFetchBatchItemResult>(total)
  let nextIndex = 0

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex++
      if (idx >= total) return

      const rawReq = requests[idx]
      const urlInput =
        typeof rawReq === 'string' || rawReq instanceof URL ? rawReq : rawReq.url
      const reqInit =
        typeof rawReq === 'string' || rawReq instanceof URL ? {} : (rawReq.init ?? {})
      const reqKey =
        typeof rawReq === 'string' || rawReq instanceof URL ? undefined : rawReq.key
      const urlLabel = urlInput instanceof URL ? urlInput.toString() : String(urlInput)

      const itemStart = Date.now()
      const remainingBudgetMs = deadlineAt - itemStart

      if (batchController.signal.aborted || remainingBudgetMs <= 0) {
        if (remainingBudgetMs <= 0) budgetExceeded = true
        results[idx] = {
          index: idx,
          url: urlLabel,
          ...(reqKey !== undefined ? { key: reqKey } : {}),
          ok: false,
          status: 'budget_exceeded',
          error: 'Total batch time budget exceeded',
          errorCode: 'BUDGET_EXCEEDED',
          durationMs: 0,
        }
        continue
      }

      if (subrequestsUsed >= maxSubrequests) {
        subrequestLimitReached = true
        results[idx] = {
          index: idx,
          url: urlLabel,
          ...(reqKey !== undefined ? { key: reqKey } : {}),
          ok: false,
          status: 'subrequest_limit',
          error: `Subrequest cap (${maxSubrequests}) reached`,
          errorCode: 'SUBREQUEST_LIMIT_REACHED',
          durationMs: 0,
        }
        continue
      }

      subrequestsUsed += 1
      const effectiveTimeoutMs = Math.max(1, Math.min(perRequestTimeoutMs, remainingBudgetMs))
      const { signal: combinedSignal, cleanup: cleanupSignal } = combineAbortSignals([
        batchController.signal,
        reqInit.signal,
      ])

      try {
        const response = await safeFetch(
          urlInput,
          {
            ...reqInit,
            ...(combinedSignal ? { signal: combinedSignal } : {}),
          },
          {
            maxRedirects: options.maxRedirects,
            allowedProtocols: options.allowedProtocols,
            allowedHosts: options.allowedHosts,
            allowInsecureHttp: options.allowInsecureHttp,
            allowInitialPrivateOrigin: options.allowInitialPrivateOrigin,
            fetchImpl: options.fetchImpl,
            resolveHost: options.resolveHost,
            timeoutMs: effectiveTimeoutMs,
            onRedirect: () => {
              if (subrequestsUsed >= maxSubrequests) {
                subrequestLimitReached = true
                throw new AisaasError(
                  'RATE_LIMITED',
                  `Subrequest cap (${maxSubrequests}) reached during redirect`,
                )
              }
              subrequestsUsed += 1
            },
          },
        )
        results[idx] = {
          index: idx,
          url: urlLabel,
          ...(reqKey !== undefined ? { key: reqKey } : {}),
          ok: true,
          status: 'ok',
          response,
          durationMs: Math.max(0, Date.now() - itemStart),
        }
      } catch (err) {
        const durationMs = Math.max(0, Date.now() - itemStart)
        const errMessage = err instanceof Error ? err.message : String(err)
        const errCode =
          err instanceof AisaasError
            ? err.code
            : err instanceof Error
              ? err.name
              : undefined

        let itemStatus: SafeFetchBatchItemStatus = 'error'
        if (err instanceof AisaasError && err.code === 'SSRF_BLOCKED') {
          itemStatus = 'ssrf_blocked'
        } else if (
          err instanceof AisaasError &&
          err.code === 'RATE_LIMITED' &&
          subrequestLimitReached
        ) {
          itemStatus = 'subrequest_limit'
        } else if (
          budgetExceeded ||
          (batchController.signal.aborted && !options.signal?.aborted) ||
          Date.now() - startedAt >= totalBudgetMs
        ) {
          budgetExceeded = true
          itemStatus = 'budget_exceeded'
        } else if (
          (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
          /timed?\s*out/i.test(errMessage)
        ) {
          itemStatus = 'timeout'
        }

        results[idx] = {
          index: idx,
          url: urlLabel,
          ...(reqKey !== undefined ? { key: reqKey } : {}),
          ok: false,
          status: itemStatus,
          error: errMessage,
          ...(errCode ? { errorCode: errCode } : {}),
          durationMs,
        }
      } finally {
        cleanupSignal()
      }
    }
  }

  try {
    const workerCount = Math.min(concurrency, total)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
  } finally {
    clearTimeout(budgetTimer)
    options.signal?.removeEventListener('abort', onExternalAbort)
  }

  let succeeded = 0
  let failed = 0
  let skipped = 0
  for (const item of results) {
    if (item.ok) {
      succeeded += 1
    } else if (item.status === 'budget_exceeded' || item.status === 'subrequest_limit') {
      skipped += 1
    } else {
      failed += 1
    }
  }

  return {
    results,
    succeeded,
    failed,
    skipped,
    partial: succeeded < total,
    budgetExceeded,
    subrequestLimitReached,
    subrequestsUsed,
    elapsedMs: Math.max(0, Date.now() - startedAt),
  }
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

  const parsed = parseByteRangeHeader(rangeHeader, total)
  if (parsed.kind === 'full' || parsed.kind === 'unsupported') {
    return new Response(data.slice(), {
      status: 200,
      headers: {
        ...baseHeaders,
        'content-length': String(total),
      },
    })
  }
  if (parsed.kind === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, 'content-range': `bytes */${total}` },
    })
  }

  const chunk = data.slice(parsed.start, parsed.end + 1)
  return new Response(chunk, {
    status: 206,
    headers: {
      ...baseHeaders,
      'content-range': `bytes ${parsed.start}-${parsed.end}/${total}`,
      'content-length': String(chunk.byteLength),
    },
  })
}

export interface RangedR2ObjectLike {
  size: number
  body?: ReadableStream<Uint8Array> | null
  arrayBuffer?: () => Promise<ArrayBuffer>
  httpMetadata?: { contentType?: string; cacheControl?: string }
  httpEtag?: string
  etag?: string
}

export interface RangedR2BucketLike {
  head(key: string): Promise<{
    size: number
    httpMetadata?: { contentType?: string; cacheControl?: string }
    httpEtag?: string
    etag?: string
  } | null>
  get(
    key: string,
    options?: { range?: { offset?: number; length?: number; suffix?: number } },
  ): Promise<RangedR2ObjectLike | null>
}

export type RangedAssetSource =
  | Uint8Array
  | ArrayBuffer
  | Blob
  | RangedR2ObjectLike
  | { bucket: RangedR2BucketLike; key: string }

export interface ServeRangedAssetOptions {
  contentType?: string
  cacheControl?: string
  etag?: string
}

type ParsedByteRange =
  | { kind: 'full' }
  | { kind: 'unsupported' }
  | { kind: 'range'; start: number; end: number }
  | { kind: 'unsatisfiable' }

function parseByteRangeHeader(rangeHeader: string | null, total: number): ParsedByteRange {
  const trimmed = rangeHeader?.trim()
  if (!trimmed) {
    return { kind: 'full' }
  }
  // RFC 9110 §14.2: ignore unrecognized range units (non-bytes) and serve 200 full representation
  if (!/^bytes=/i.test(trimmed)) {
    return { kind: 'unsupported' }
  }
  const spec = trimmed.slice(6).trim()
  // Multi-range requests (e.g. `bytes=0-10, 20-30`) fall back to 200 full representation
  if (!spec || spec.includes(',')) {
    return { kind: 'unsupported' }
  }
  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (!match) {
    return { kind: 'unsupported' }
  }
  const [, startStr, endStr] = match
  if (startStr === '' && endStr === '') {
    return { kind: 'unsupported' }
  }
  if (total <= 0) {
    return { kind: 'unsatisfiable' }
  }
  if (startStr === '' && endStr !== '') {
    const suffix = Number.parseInt(endStr, 10)
    if (Number.isNaN(suffix) || suffix <= 0) {
      return { kind: 'unsatisfiable' }
    }
    return {
      kind: 'range',
      start: Math.max(0, total - suffix),
      end: total - 1,
    }
  }
  const start = Number.parseInt(startStr, 10)
  const rawEnd = endStr === '' ? total - 1 : Number.parseInt(endStr, 10)
  if (Number.isNaN(start) || Number.isNaN(rawEnd) || start < 0 || start >= total || rawEnd < start) {
    return { kind: 'unsatisfiable' }
  }
  return {
    kind: 'range',
    start,
    end: Math.min(rawEnd, total - 1),
  }
}

function inferRangedAssetContentType(reqUrl: string, fallback = 'application/octet-stream'): string {
  try {
    const pathname = new URL(reqUrl, 'https://example.invalid').pathname.toLowerCase()
    if (pathname.endsWith('.mp4') || pathname.endsWith('.m4v')) return 'video/mp4'
    if (pathname.endsWith('.webm')) return 'video/webm'
    if (pathname.endsWith('.mov')) return 'video/quicktime'
    if (pathname.endsWith('.mp3')) return 'audio/mpeg'
    if (pathname.endsWith('.wav')) return 'audio/wav'
    if (pathname.endsWith('.ogg')) return 'audio/ogg'
    if (pathname.endsWith('.pdf')) return 'application/pdf'
  } catch {
    // ignore invalid URL
  }
  return fallback
}

function isBucketRef(
  source: RangedAssetSource,
): source is { bucket: RangedR2BucketLike; key: string } {
  return (
    Boolean(source) &&
    typeof source === 'object' &&
    'bucket' in source &&
    'key' in source &&
    typeof (source as { bucket?: { get?: unknown } }).bucket?.get === 'function'
  )
}

function isR2ObjectLike(source: RangedAssetSource): source is RangedR2ObjectLike {
  return (
    Boolean(source) &&
    typeof source === 'object' &&
    !(source instanceof Uint8Array) &&
    !(source instanceof ArrayBuffer) &&
    !(typeof Blob !== 'undefined' && source instanceof Blob) &&
    'size' in source &&
    typeof (source as RangedR2ObjectLike).size === 'number'
  )
}

/**
 * Lightweight RFC 9110 HTTP Range asset responder for `Uint8Array`, `ArrayBuffer`, `Blob`,
 * `R2ObjectBody`, or `{ bucket, key }` R2 references.
 * Handles `GET` & `HEAD`, `Accept-Ranges: bytes`, `206 Partial Content`, and
 * `416 Range Not Satisfiable` (solving Safari/iOS `<video>` MP4 playback requirements).
 */
export async function serveRangedAsset(
  req: Request,
  bodyOrR2: RangedAssetSource,
  contentTypeOrOptions?: string | ServeRangedAssetOptions,
): Promise<Response> {
  const method = req.method.toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response(null, {
      status: 405,
      headers: { allow: 'GET, HEAD' },
    })
  }

  const opts: ServeRangedAssetOptions =
    typeof contentTypeOrOptions === 'string'
      ? { contentType: contentTypeOrOptions }
      : (contentTypeOrOptions ?? {})

  const rangeHeader = req.headers.get('range')

  if (isBucketRef(bodyOrR2)) {
    const head = await bodyOrR2.bucket.head(bodyOrR2.key)
    if (!head) {
      return new Response(null, { status: 404 })
    }
    const total = Math.max(0, Math.floor(head.size))
    const resolvedContentType =
      opts.contentType ??
      head.httpMetadata?.contentType ??
      inferRangedAssetContentType(req.url)
    const baseHeaders: Record<string, string> = {
      'content-type': resolvedContentType,
      'accept-ranges': 'bytes',
      ...(opts.cacheControl ?? head.httpMetadata?.cacheControl
        ? { 'cache-control': (opts.cacheControl ?? head.httpMetadata?.cacheControl)! }
        : {}),
      ...(opts.etag ?? head.httpEtag ?? head.etag
        ? { etag: (opts.etag ?? head.httpEtag ?? head.etag)! }
        : {}),
    }

    const parsed = parseByteRangeHeader(rangeHeader, total)
    if (parsed.kind === 'unsatisfiable') {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'content-range': `bytes */${total}` },
      })
    }

    if (parsed.kind === 'full' || parsed.kind === 'unsupported') {
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { ...baseHeaders, 'content-length': String(total) },
        })
      }
      const obj = await bodyOrR2.bucket.get(bodyOrR2.key)
      if (!obj) return new Response(null, { status: 404 })
      const body = obj.body ?? (obj.arrayBuffer ? await obj.arrayBuffer() : new Uint8Array(0))
      return new Response(body, {
        status: 200,
        headers: { ...baseHeaders, 'content-length': String(total) },
      })
    }

    const length = parsed.end - parsed.start + 1
    const rangeHeaders: Record<string, string> = {
      ...baseHeaders,
      'content-range': `bytes ${parsed.start}-${parsed.end}/${total}`,
      'content-length': String(length),
    }
    if (method === 'HEAD') {
      return new Response(null, { status: 206, headers: rangeHeaders })
    }
    const rangedObj = await bodyOrR2.bucket.get(bodyOrR2.key, {
      range: { offset: parsed.start, length },
    })
    if (!rangedObj) return new Response(null, { status: 404 })
    const body =
      rangedObj.body ??
      (rangedObj.arrayBuffer ? await rangedObj.arrayBuffer() : new Uint8Array(0))
    return new Response(body, { status: 206, headers: rangeHeaders })
  }

  let total: number
  let detectedType: string | undefined
  let detectedCacheControl: string | undefined
  let detectedEtag: string | undefined
  const isBlob = typeof Blob !== 'undefined' && bodyOrR2 instanceof Blob

  if (bodyOrR2 instanceof Uint8Array) {
    total = bodyOrR2.byteLength
  } else if (bodyOrR2 instanceof ArrayBuffer) {
    total = bodyOrR2.byteLength
  } else if (isBlob) {
    total = bodyOrR2.size
    detectedType = bodyOrR2.type || undefined
  } else if (isR2ObjectLike(bodyOrR2)) {
    total = Math.max(0, Math.floor(bodyOrR2.size))
    detectedType = bodyOrR2.httpMetadata?.contentType
    detectedCacheControl = bodyOrR2.httpMetadata?.cacheControl
    detectedEtag = bodyOrR2.httpEtag ?? bodyOrR2.etag
  } else {
    throw new AisaasError('VALIDATION_ERROR', 'Unsupported asset source for serveRangedAsset')
  }

  const resolvedContentType =
    opts.contentType ?? detectedType ?? inferRangedAssetContentType(req.url)
  const baseHeaders: Record<string, string> = {
    'content-type': resolvedContentType,
    'accept-ranges': 'bytes',
    ...(opts.cacheControl ?? detectedCacheControl
      ? { 'cache-control': (opts.cacheControl ?? detectedCacheControl)! }
      : {}),
    ...(opts.etag ?? detectedEtag ? { etag: (opts.etag ?? detectedEtag)! } : {}),
  }

  const parsed = parseByteRangeHeader(rangeHeader, total)
  if (parsed.kind === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, 'content-range': `bytes */${total}` },
    })
  }

  if (parsed.kind === 'full' || parsed.kind === 'unsupported') {
    const fullHeaders = { ...baseHeaders, 'content-length': String(total) }
    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers: fullHeaders })
    }
    if (bodyOrR2 instanceof Uint8Array) {
      return new Response(bodyOrR2.slice(), { status: 200, headers: fullHeaders })
    }
    if (bodyOrR2 instanceof ArrayBuffer) {
      return new Response(new Uint8Array(bodyOrR2).slice(), { status: 200, headers: fullHeaders })
    }
    if (isBlob) {
      return new Response(bodyOrR2, { status: 200, headers: fullHeaders })
    }
    const r2Obj = bodyOrR2 as RangedR2ObjectLike
    const fullBody =
      r2Obj.body ??
      (typeof r2Obj.arrayBuffer === 'function' ? await r2Obj.arrayBuffer() : new Uint8Array(0))
    return new Response(fullBody, { status: 200, headers: fullHeaders })
  }

  const length = parsed.end - parsed.start + 1
  const rangeHeaders: Record<string, string> = {
    ...baseHeaders,
    'content-range': `bytes ${parsed.start}-${parsed.end}/${total}`,
    'content-length': String(length),
  }
  if (method === 'HEAD') {
    return new Response(null, { status: 206, headers: rangeHeaders })
  }
  if (isBlob) {
    return new Response(bodyOrR2.slice(parsed.start, parsed.end + 1), {
      status: 206,
      headers: rangeHeaders,
    })
  }
  if (bodyOrR2 instanceof Uint8Array) {
    return new Response(bodyOrR2.slice(parsed.start, parsed.end + 1), {
      status: 206,
      headers: rangeHeaders,
    })
  }
  if (bodyOrR2 instanceof ArrayBuffer) {
    return new Response(new Uint8Array(bodyOrR2, parsed.start, length).slice(), {
      status: 206,
      headers: rangeHeaders,
    })
  }
  const r2Obj = bodyOrR2 as RangedR2ObjectLike
  let bytes: Uint8Array
  if (typeof r2Obj.arrayBuffer === 'function') {
    bytes = new Uint8Array(await r2Obj.arrayBuffer())
  } else if (r2Obj.body) {
    bytes = new Uint8Array(await new Response(r2Obj.body).arrayBuffer())
  } else {
    bytes = new Uint8Array(0)
  }
  return new Response(bytes.slice(parsed.start, parsed.end + 1), {
    status: 206,
    headers: rangeHeaders,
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
