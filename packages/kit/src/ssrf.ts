import { AisaasError } from '@aisaaskit/core'
import {
  hostMatchesAllowlist,
  isPrivateOrReservedIp,
  safeFetch,
  safeFetchBatch,
  safeFetchWithAllowlist,
  type SafeFetchBatchItemResult,
  type SafeFetchBatchItemStatus,
  type SafeFetchBatchOptions,
  type SafeFetchBatchRequest,
  type SafeFetchBatchResult,
  type SafeFetchOptions,
  type SafeFetchWithAllowlistOptions,
} from './edge.js'

export {
  hostMatchesAllowlist,
  safeFetch,
  safeFetchBatch,
  safeFetchWithAllowlist,
  type SafeFetchBatchItemResult,
  type SafeFetchBatchItemStatus,
  type SafeFetchBatchOptions,
  type SafeFetchBatchRequest,
  type SafeFetchBatchResult,
  type SafeFetchOptions,
  type SafeFetchWithAllowlistOptions,
}

export interface PublicUrlGuardOptions {
  /** Human-readable resource label for error messages (default: 'URL'). */
  label?: string
  /** Allow `http://` for public hosts (never permits private/loopback/metadata hosts; default: false). */
  allowInsecureHttp?: boolean
  /** Optional host allowlist (exact hostname, `.domain.com`, or `*.domain.com`). */
  allowedHosts?: ReadonlyArray<string>
}

export function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return null
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as const
  if (octets.some((n) => n < 0 || n > 255)) return null
  return [octets[0], octets[1], octets[2], octets[3]]
}

export function isPrivateIpv4(octets: [number, number, number, number]): boolean {
  return isPrivateOrReservedIp(octets.join('.'))
}

export function isBlockedPrivateHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host) return true
  if (
    host === 'localhost' ||
    host === 'localhost.localdomain' ||
    host === 'ip6-localhost' ||
    host === 'ip6-loopback' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === 'instance-data' ||
    host === 'metadata'
  ) {
    return true
  }

  // Decimal / hex / octal single-number IPv4 tricks (e.g. 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return true

  return isPrivateOrReservedIp(host)
}

export function assertSafePublicUrl(rawUrl: string, opts?: PublicUrlGuardOptions): URL {
  const label = opts?.label ?? 'URL'
  const trimmed = rawUrl.trim()
  if (!trimmed || /[\r\n]/.test(trimmed)) {
    throw new AisaasError('VALIDATION_ERROR', `${label} must be a single-line non-empty URL.`, {
      status: 400,
    })
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new AisaasError('VALIDATION_ERROR', `Invalid ${label} "${rawUrl}".`, { status: 400 })
  }

  if (parsed.username || parsed.password) {
    throw new AisaasError('VALIDATION_ERROR', `${label} must not embed credentials.`, {
      status: 400,
    })
  }

  const allowHttp = Boolean(opts?.allowInsecureHttp)
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `${label} must use https:// (received "${parsed.protocol}").`,
      { status: 400 },
    )
  }

  if (isBlockedPrivateHost(parsed.hostname)) {
    throw new AisaasError(
      'FORBIDDEN',
      `Refusing to access private, loopback, or metadata host "${parsed.hostname}".`,
      { status: 403 },
    )
  }

  if (opts?.allowedHosts && opts.allowedHosts.length > 0) {
    if (!hostMatchesAllowlist(parsed.hostname, opts.allowedHosts)) {
      throw new AisaasError(
        'FORBIDDEN',
        `${label} host "${parsed.hostname}" is not in the configured allowedHosts list.`,
        { status: 403 },
      )
    }
  }

  return parsed
}

export function isSafePublicUrl(
  rawUrl: string,
  opts?: Omit<PublicUrlGuardOptions, 'label'>,
): boolean {
  try {
    assertSafePublicUrl(rawUrl, opts)
    return true
  } catch {
    return false
  }
}
