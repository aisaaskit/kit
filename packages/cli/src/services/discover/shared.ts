import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { getStringFlag } from '../../core/argv.js'
import {
  type ConsoleTargetEnv,
  type ResolveConsoleConnectionOptions,
} from '../../core/console-client.js'
import { resolveBootstrapContext } from '../../core/context-store.js'
import type { resolveVaultCredentials } from '../../core/credential-vault.js'
import { CliExecutionError } from '../../core/envelope.js'
import type { FetchLike } from './types.js'

export const DEFAULT_TIMEOUT_MS = 8000

export const USER_AGENT = 'aisaas-cli-discover/0.1 (+https://aisaaskit.app)'

export const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

export function resolveHomeDir(): string {
  const custom = process.env.AISAAS_HOME_DIR ?? process.env.HOME
  return custom && custom.trim().length > 0 ? resolve(custom.trim()) : homedir()
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  trade: '™',
  reg: '®',
  copy: '©',
  middot: '·',
  bull: '•',
  euro: '€',
  pound: '£',
  raquo: '»',
  laquo: '«',
  times: '×',
  divide: '÷',
  lsaquo: '‹',
  rsaquo: '›',
  sect: '§',
  deg: '°',
}

const HTML_ENTITY_RE = new RegExp(
  `&(?:(${Object.keys(NAMED_HTML_ENTITIES).join('|')})|#(\\d+)|#x([0-9a-f]+));`,
  'gi',
)

function isValidUnicodeCodePoint(code: number): boolean {
  return (
    Number.isInteger(code) &&
    code > 0 &&
    code <= 0x10ffff &&
    !(code >= 0xd800 && code <= 0xdfff)
  )
}

export function decodeHtmlEntities(str: string): string {
  if (!str || !str.includes('&')) return str
  return str.replace(
    HTML_ENTITY_RE,
    (full, named?: string, dec?: string, hex?: string) => {
      if (named) {
        return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? full
      }
      if (dec) {
        const code = Number.parseInt(dec, 10)
        if (isValidUnicodeCodePoint(code)) {
          return String.fromCodePoint(code)
        }
        return full
      }
      if (hex) {
        const code = Number.parseInt(hex, 16)
        if (isValidUnicodeCodePoint(code)) {
          return String.fromCodePoint(code)
        }
        return full
      }
      return full
    },
  )
}

export function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.')
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return false
  const octets = parts.map((p) => Number.parseInt(p, 10))
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = octets
  // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 0 || a === 10 || a === 127) return true
  // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 169 && b === 254) return true
  // 172.16.0.0/12 (RFC 1918)
  if (a === 172 && b >= 16 && b <= 31) return true
  // 192.168.0.0/16 (RFC 1918)
  if (a === 192 && b === 168) return true
  // 100.64.0.0/10 (CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return true
  // 198.18.0.0/15 (RFC 2544 benchmark / Fake-IP)
  if (a === 198 && (b === 18 || b === 19)) return true
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved, including 255.255.255.255)
  if (a >= 224) return true
  return false
}

function parseIpv6Hextets(rawAddr: string): number[] | null {
  let addr = rawAddr.trim().toLowerCase()
  const zoneIdx = addr.indexOf('%')
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx)
  if (!addr) return null

  // Handle trailing embedded IPv4 dotted-quad (e.g. ::ffff:127.0.0.1, 64:ff9b::127.0.0.1, ::127.0.0.1)
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':')
    if (lastColon === -1) return null
    const ipv4Part = addr.slice(lastColon + 1)
    const ipv4Octets = ipv4Part.split('.')
    if (ipv4Octets.length !== 4 || ipv4Octets.some((p) => !/^\d{1,3}$/.test(p))) return null
    const nums = ipv4Octets.map((p) => Number.parseInt(p, 10))
    if (nums.some((n) => n < 0 || n > 255)) return null
    const hi = ((nums[0]! << 8) | nums[1]!).toString(16)
    const lo = ((nums[2]! << 8) | nums[3]!).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const doubleColonParts = addr.split('::')
  if (doubleColonParts.length > 2) return null

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return []
    const tokens = segment.split(':')
    const out: number[] = []
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
      out.push(Number.parseInt(tok, 16))
    }
    return out
  }

  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0]!)
    const right = parseGroups(doubleColonParts[1]!)
    if (!left || !right) return null
    const missing = 8 - (left.length + right.length)
    if (missing < 1) return null
    return [...left, ...new Array<number>(missing).fill(0), ...right]
  }

  const full = parseGroups(addr)
  if (!full || full.length !== 8) return null
  return full
}

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

export function isBlockedHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, '').replace(/^\[|\]$/g, '')
  if (!host) return true
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === '::' ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:0' ||
    host === '0:0:0:0:0:0:0:1'
  ) {
    return true
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return isBlockedIpv4(host)
  }
  if (host.includes(':')) {
    const h = parseIpv6Hextets(host)
    // Fail-closed on malformed IPv6 literals
    if (!h) return true
    const h0 = h[0]!
    const h1 = h[1]!
    const h2 = h[2]!
    const h3 = h[3]!
    const h4 = h[4]!
    const h5 = h[5]!
    const h6 = h[6]!
    const h7 = h[7]!

    // Unspecified (::), loopback (::1), and deprecated IPv4-compatible (::a.b.c.d / ::xxxx:yyyy)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
      return true
    }
    // IPv4-mapped IPv6 (::ffff:0:0/96)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
      return isBlockedIpv4(hextetsToIpv4(h6, h7))
    }
    // IPv4-translated IPv6 (::ffff:0:0:0/96, RFC 2765)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
      return true
    }
    // NAT64 well-known (64:ff9b::/96) & local-use (64:ff9b:1::/48)
    if (h0 === 0x0064 && h1 === 0xff9b && ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)) {
      return true
    }
    // 6to4 (2002::/16)
    if (h0 === 0x2002) {
      return true
    }
    // Link-local (fe80::/10)
    if ((h0 & 0xffc0) === 0xfe80) {
      return true
    }
    // Unique local (fc00::/7)
    if ((h0 & 0xfe00) === 0xfc00) {
      return true
    }
    // Multicast (ff00::/8)
    if ((h0 & 0xff00) === 0xff00) {
      return true
    }
  }
  return false
}

export function assertSafePublicHttpUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim()
  if (/[\r\n]/.test(trimmed)) {
    throw new CliExecutionError({
      code: 'UNSAFE_PUBLIC_URL',
      category: 'args',
      reason: 'URL must not contain newline characters.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new CliExecutionError({
      code: 'UNSAFE_PUBLIC_URL',
      category: 'args',
      reason: `Invalid public URL "${rawUrl}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliExecutionError({
      code: 'UNSAFE_PUBLIC_URL',
      category: 'args',
      reason: `Unsupported URL protocol "${parsed.protocol}" in "${rawUrl}". Only http:// and https:// are allowed.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new CliExecutionError({
      code: 'UNSAFE_PUBLIC_URL',
      category: 'args',
      reason: `Refusing request to private, loopback, or link-local host "${parsed.hostname}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return parsed
}

const NATIVE_FETCH: FetchLike = globalThis.fetch
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const SENSITIVE_REDIRECT_HEADERS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-aisaas-qa',
] as const

function isTransparentProxyFakeIpv4(ip: string): boolean {
  const parts = ip.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map((p) => Number.parseInt(p, 10))
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  return octets[0] === 198 && (octets[1] === 18 || octets[1] === 19)
}

async function assertResolvedDnsIsPublic(hostname: string, timeoutMs: number): Promise<void> {
  const cleanHost = hostname.trim().replace(/^\[|\]$/g, '')
  if (!cleanHost || isIP(cleanHost) !== 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  let addresses: Array<{ address: string; family: number }>
  try {
    addresses = await Promise.race([
      dnsLookup(cleanHost, { all: true }),
      new Promise<Array<{ address: string; family: number }>>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS lookup timeout')), Math.max(1, timeoutMs))
      }),
    ])
  } catch {
    return
  } finally {
    if (timer) clearTimeout(timer)
  }
  for (const entry of addresses) {
    // Allow RFC 2544 / Clash & Surge TUN Fake-IP (198.18.0.0/15) ONLY when returned
    // by local DNS for a domain name (literal http://198.18.x.x is still blocked above).
    if (isTransparentProxyFakeIpv4(entry.address)) continue
    if (isBlockedHost(entry.address)) {
      throw new CliExecutionError({
        code: 'UNSAFE_PUBLIC_URL',
        category: 'args',
        reason: `Refusing request to host "${hostname}" resolving to private or blocked IP "${entry.address}".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
  }
}

export async function fetchSafePublicUrl(
  rawUrl: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl: FetchLike = fetch,
  maxRedirects = 3,
): Promise<Response> {
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS
  const deadline = Date.now() + effectiveTimeoutMs
  let currentUrl = assertSafePublicHttpUrl(rawUrl)
  let currentInit: RequestInit = { ...init, redirect: 'manual' }

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    }
    if (fetchImpl === NATIVE_FETCH) {
      await assertResolvedDnsIsPublic(currentUrl.hostname, remainingMs)
    }
    const postDnsRemainingMs = deadline - Date.now()
    if (postDnsRemainingMs <= 0) {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    }

    const res = await fetchWithTimeout(currentUrl.toString(), currentInit, postDnsRemainingMs, fetchImpl)
    if (!REDIRECT_STATUSES.has(res.status)) {
      return res
    }
    const location = res.headers.get('location')
    if (!location) {
      return res
    }
    await res.body?.cancel().catch(() => {})
    if (hop >= maxRedirects) {
      throw new CliExecutionError({
        code: 'TOO_MANY_REDIRECTS',
        category: 'network',
        reason: `Exceeded maximum of ${maxRedirects} redirects while fetching "${rawUrl}".`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
      })
    }
    let nextUrl: URL
    try {
      nextUrl = new URL(location, currentUrl)
    } catch {
      throw new CliExecutionError({
        code: 'UNSAFE_PUBLIC_URL',
        category: 'args',
        reason: `Invalid redirect Location header "${location}" from "${currentUrl.toString()}".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const validatedNextUrl = assertSafePublicHttpUrl(nextUrl.toString())
    const nextHeaders = new Headers(currentInit.headers)
    if (validatedNextUrl.origin !== currentUrl.origin) {
      for (const h of SENSITIVE_REDIRECT_HEADERS) {
        nextHeaders.delete(h)
      }
    }
    const currentMethod = currentInit.method?.toUpperCase()
    const shouldDowngradeToGet =
      (res.status === 303 && Boolean(currentMethod) && currentMethod !== 'HEAD') ||
      ((res.status === 301 || res.status === 302) && currentMethod === 'POST')

    if (shouldDowngradeToGet) {
      nextHeaders.delete('content-length')
      nextHeaders.delete('content-type')
      currentInit = {
        ...currentInit,
        headers: nextHeaders,
        method: 'GET',
        body: undefined,
        redirect: 'manual',
      }
    } else {
      currentInit = {
        ...currentInit,
        headers: nextHeaders,
        redirect: 'manual',
      }
    }
    currentUrl = validatedNextUrl
  }
  throw new CliExecutionError({
    code: 'TOO_MANY_REDIRECTS',
    category: 'network',
    reason: `Exceeded maximum of ${maxRedirects} redirects while fetching "${rawUrl}".`,
    exitCode: EXIT_CODES.EXECUTION_FAILED,
  })
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  const callerSignal = init.signal
  const onCallerAbort = () => controller.abort(callerSignal?.reason)
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason)
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
  }
  const timer = setTimeout(
    () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    effectiveTimeoutMs,
  )
  const headers = new Headers(init.headers)
  if (!headers.has('user-agent')) {
    headers.set('user-agent', USER_AGENT)
  }
  try {
    return await fetchImpl(url, {
      ...init,
      headers,
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer)
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort)
    }
  }
}

export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024

export async function readResponseTextWithTimeout(
  res: Response,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
): Promise<string> {
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS
  const effectiveMaxBytes =
    Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_MAX_RESPONSE_BYTES

  if (!res.body || typeof res.body.getReader !== 'function') {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const text = await Promise.race([
        res.text(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new DOMException('Response body read timed out', 'TimeoutError')),
            effectiveTimeoutMs,
          )
        }),
      ])
      const buf = Buffer.from(text, 'utf8')
      if (buf.byteLength > effectiveMaxBytes) {
        return buf.subarray(0, effectiveMaxBytes).toString('utf8')
      }
      return text
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let totalBytes = 0
  let out = ''
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    reader.cancel().catch(() => {})
  }, effectiveTimeoutMs)

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (timedOut) {
        throw new DOMException('Response body read timed out', 'TimeoutError')
      }
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = effectiveMaxBytes - totalBytes
      if (value.byteLength >= remaining) {
        out += decoder.decode(value.subarray(0, remaining), { stream: false })
        totalBytes = effectiveMaxBytes
        await reader.cancel().catch(() => {})
        return out
      }
      out += decoder.decode(value, { stream: true })
      totalBytes += value.byteLength
    }
    out += decoder.decode()
    return out
  } finally {
    clearTimeout(timer)
    try {
      reader.releaseLock()
    } catch {
      // ignore if already released
    }
  }
}

export function slugifySeed(seed: string): string {
  return seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 24)
}

export function normalizeSlugUnbounded(seed: string): string {
  return seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

export function hyphenSlug(seed: string): string {
  return normalizeSlugUnbounded(seed).slice(0, 32)
}

export const GENERIC_SERP_PLATFORM_DOMAINS = new Set([
  'google.com',
  'youtube.com',
  'reddit.com',
  'wikipedia.org',
  'github.com',
  'medium.com',
  'amazon.com',
  'etsy.com',
  'pinterest.com',
  'quora.com',
  'facebook.com',
  'instagram.com',
  'tiktok.com',
  'twitter.com',
  'x.com',
  'linkedin.com',
  'apple.com',
  'microsoft.com',
  'shopify.com',
  'wordpress.org',
  'wordpress.com',
  'canva.com',
  'fda.gov',
  'nih.gov',
  'cdc.gov',
  'ftc.gov',
])

export function normalizeHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`)
    return parsed.hostname.replace(/^www\./, '').replace(/\.+$/, '')
  } catch {
    const rawHost = (trimmed.replace(/^https?:\/\//, '').split(/[/?#]/)[0] ?? '').replace(
      /^www\./,
      '',
    )
    const withoutPort = rawHost.startsWith('[')
      ? rawHost.replace(/\]:\d+$/, ']')
      : rawHost.replace(/:\d+$/, '')
    return withoutPort.replace(/\.+$/, '')
  }
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const normalizedConcurrency =
    Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 1
  const results = new Array<R>(items.length)
  let cursor = 0
  let aborted = false
  const workerCount = Math.min(normalizedConcurrency, items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!aborted) {
        const idx = cursor++
        if (idx >= items.length) break
        try {
          results[idx] = await worker(items[idx], idx)
        } catch (err) {
          aborted = true
          throw err
        }
      }
    }),
  )
  return results
}

function normalizeDiscoverTargetEnv(raw: string | undefined): ConsoleTargetEnv | undefined {
  const lowered = raw?.trim().toLowerCase()
  if (lowered === 'production' || lowered === 'prod') return 'production'
  if (lowered === 'sandbox' || lowered === 'staging') return 'sandbox'
  if (lowered === 'local') return 'local'
  return undefined
}

export function buildDiscoverVaultOptions(
  keys: string[],
  fetchImpl?: FetchLike,
  consoleOpts?: ResolveConsoleConnectionOptions,
): NonNullable<Parameters<typeof resolveVaultCredentials>[0]> {
  const flags = consoleOpts?.flags
  const envMap = consoleOpts?.env ?? consoleOpts?.processEnv ?? process.env

  const rawConsoleEnv = (
    consoleOpts?.consoleEnv ??
    (flags ? getStringFlag(flags, 'console-env') ?? getStringFlag(flags, 'console_env') : undefined) ??
    envMap.AISAAS_CONSOLE_ENV
  )
    ?.trim()
    .toLowerCase()
  const explicitConsoleEnv: 'production' | 'sandbox' | undefined =
    rawConsoleEnv === 'production' || rawConsoleEnv === 'sandbox' ? rawConsoleEnv : undefined

  const explicitTargetEnv =
    consoleOpts?.targetEnv ??
    (flags ? normalizeDiscoverTargetEnv(getStringFlag(flags, 'env')) : undefined)

  const envVarEnv = normalizeDiscoverTargetEnv(envMap.AISAAS_ENV)

  const explicitContextFlag =
    (consoleOpts?.contextName ?? (flags ? getStringFlag(flags, 'context') : undefined))?.trim() ||
    undefined
  const explicitContextEnv = envMap.AISAAS_CONTEXT?.trim() || undefined
  const explicitWorkspace =
    (consoleOpts?.workspaceId ?? (flags ? getStringFlag(flags, 'workspace') : undefined))?.trim() ||
    undefined

  let ctxProfile: ReturnType<typeof resolveBootstrapContext> | null = null
  try {
    ctxProfile = resolveBootstrapContext({
      argv: explicitContextFlag ? ['--context', explicitContextFlag] : undefined,
      env: envMap,
      homeDir: consoleOpts?.homeOverride,
    })
  } catch {
    ctxProfile = null
  }

  const explicitContextProfileEnv =
    ctxProfile && (ctxProfile.source === 'flag' || ctxProfile.source === 'env')
      ? ctxProfile.profile?.default_env
      : undefined
  const activeContextProfileEnv =
    ctxProfile && ctxProfile.source === 'active_context'
      ? ctxProfile.profile?.default_env
      : undefined

  let resolvedEnv: ConsoleTargetEnv | undefined =
    explicitConsoleEnv ??
    explicitTargetEnv ??
    explicitContextProfileEnv ??
    envVarEnv ??
    activeContextProfileEnv

  const hasExplicitOverride = Boolean(
    explicitConsoleEnv ||
      explicitTargetEnv ||
      explicitContextFlag ||
      explicitContextEnv ||
      envVarEnv ||
      explicitWorkspace,
  )
  if (!resolvedEnv && !hasExplicitOverride) {
    resolvedEnv = 'production'
  }

  return {
    keys,
    ...(resolvedEnv ? { env: resolvedEnv } : {}),
    ...(consoleOpts ? { consoleOpts } : {}),
    ...(fetchImpl ? { fetchImpl: fetchImpl as typeof fetch } : {}),
  }
}
