import { cancelResponseQuietly, createTimedAbort, readJsonWithAbort } from './_internal.js'
import type { FetchLike } from './types.js'

export const DEFAULT_DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query'
export const DEFAULT_BATCH_MAX_DOMAINS = 15
const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_CONCURRENCY = 6
const DEFAULT_DOH_MAX_CACHE_ENTRIES = 256
const DEFAULT_DOH_MAX_TTL_SECONDS = 300
const DEFAULT_DOH_NEGATIVE_TTL_SECONDS = 60
const MAX_SPF_DEPTH = 5
const MAX_SPF_FETCHES = 20
const MAX_DKIM_SELECTORS = 25
const DKIM_SELECTOR_RE = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/i

export const COMMON_DKIM_SELECTORS = [
  'google',
  'selector1',
  'selector2',
  'default',
  'k1',
  's1',
  's2',
  'dkim',
  'mail',
  'smtp',
] as const

export const DETAILED_DKIM_SELECTORS = [
  ...COMMON_DKIM_SELECTORS,
  'mandrill',
  'protonmail',
  'mailchimp',
  'pm',
  'zendesk1',
] as const

export type DnsRecordType =
  | 'A'
  | 'AAAA'
  | 'MX'
  | 'TXT'
  | 'CNAME'
  | 'NS'
  | 'SOA'
  | 'CAA'
  | 'SRV'
  | 'PTR'

export interface DohAnswer {
  name: string
  type: number
  TTL: number
  data: string
}

export interface DohResponse {
  Status: number
  Answer?: DohAnswer[]
}

export interface DohQueryOptions {
  /** Injectable fetch implementation (standard in @aisaaskit/extractors). */
  fetchImpl?: FetchLike
  /** Convenience alias for `fetchImpl`. */
  fetch?: FetchLike
  /** Request timeout in milliseconds (default: 5000). */
  timeoutMs?: number
  /** Custom DoH JSON endpoint (default: Cloudflare DoH). */
  endpoint?: string
  /** Optional abort signal. */
  signal?: AbortSignal
}

export interface DohQueryResult {
  name: string
  type: DnsRecordType
  /** DNS RCODE (0 = NOERROR, 3 = NXDOMAIN, -1 = transport/HTTP failure). */
  status: number
  ok: boolean
  nxdomain: boolean
  answers: DohAnswer[]
  error?: string
}

export type DohQueryFn = (
  name: string,
  type: DnsRecordType,
) => Promise<DohQueryResult>

export interface DohClientOptions extends DohQueryOptions {
  /** Maximum concurrent DoH requests (default: 6). */
  concurrency?: number
  /** Deduplicate identical `(name, type)` queries within this client (default: true). */
  dedupe?: boolean
  /** Maximum cached `(name, type)` entries (default: 256). */
  maxCacheEntries?: number
  /** Maximum cache TTL in seconds, capping upstream DNS TTLs (default: 300). */
  maxTtlSeconds?: number
  /** Injectable clock in ms for deterministic TTL testing. */
  now?: () => number
}

export interface DohClient {
  query: DohQueryFn
  clearCache: () => void
}

export interface SpfLookupNode {
  domain: string
  record: string | null
  depth: number
  lookups_added: number
  mechanisms: string[]
}

export type SpfQualifier = '+all' | '~all' | '-all' | '?all' | 'none'

export interface SpfReport {
  status: 'pass' | 'warn' | 'fail' | 'missing'
  record: string | null
  record_count: number
  dns_lookups: number
  max_lookups: number
  exceeds_limit: boolean
  near_limit: boolean
  qualifier: SpfQualifier
  includes: string[]
  lookup_tree: SpfLookupNode[]
  issues: string[]
}

export interface DmarcReport {
  status: 'pass' | 'warn' | 'fail' | 'missing'
  record: string | null
  policy: 'none' | 'quarantine' | 'reject' | 'missing'
  subdomain_policy: string | null
  pct: number
  rua: string[]
  ruf: string[]
  adkim: 'r' | 's'
  aspf: 'r' | 's'
  compliance_score: number
  issues: string[]
}

export interface DkimSelectorResult {
  selector: string
  host: string
  found: boolean
  key_type: string | null
  record: string | null
}

export interface DkimReport {
  status: 'pass' | 'warn' | 'skipped'
  probed_selectors: string[]
  found_selectors: DkimSelectorResult[]
  custom_selector: string | null
  issues: string[]
}

export interface MxRecordEntry {
  priority: number
  exchange: string
  ttl: number
}

export interface MxReport {
  status: 'pass' | 'missing'
  has_mx: boolean
  records: MxRecordEntry[]
  hosts: string[]
}

export interface BimiReport {
  status: 'pass' | 'missing' | 'skipped'
  record: string | null
  logo_url: string | null
  authority_url: string | null
}

export interface MtaStsReport {
  status: 'pass' | 'missing' | 'skipped'
  record: string | null
  id: string | null
}

export interface DnsFixRecord {
  protocol: 'SPF' | 'DMARC' | 'MTA-STS' | 'BIMI'
  severity: 'critical' | 'warning' | 'recommended'
  host: string
  type: 'TXT'
  value: string
  reason: string
}

export type EmailPostureGrade = 'A+' | 'A' | 'B' | 'C' | 'D' | 'F'
export type EmailDnsStatus = 'ok' | 'no_mx' | 'nxdomain' | 'lookup_failed'

export interface EmailPostureReport {
  domain: string
  dns_status: EmailDnsStatus
  deliverable: boolean
  score: number
  grade: EmailPostureGrade
  summary: string
  mx: MxReport
  spf: SpfReport
  dmarc: DmarcReport
  dkim: DkimReport
  bimi: BimiReport
  mta_sts: MtaStsReport
  warnings: string[]
  fix_records: DnsFixRecord[]
  lookup_ms: number
  checked_at: string
}

export interface EmailPostureOptions extends DohQueryOptions {
  /** Probe DKIM selectors (`_domainkey`). Auto-enabled if `dkimSelector` or `dkimSelectors` is supplied. */
  checkDkim?: boolean
  /** Custom DKIM selector to probe alongside common defaults. */
  dkimSelector?: string
  /** Explicit list of DKIM selectors to probe (overrides default list). */
  dkimSelectors?: readonly string[]
  /** Use extended DKIM selector list when `checkDkim` is enabled. */
  detailedDkim?: boolean
  /** Also check `default._bimi` and `_mta-sts` TXT records (default: false). */
  checkBimiMtaSts?: boolean
  /** Maximum concurrent DoH queries for this inspection (default: 6). */
  concurrency?: number
  /** Optional custom DoH client (enables cross-domain query caching & concurrency sharing). */
  client?: DohClient
}

export interface BatchEmailPostureOptions extends EmailPostureOptions {
  /** Max unique domains to inspect in one batch (default: 15, keeping subrequests under Workers 50-subrequest limit). */
  maxDomains?: number
}

export interface BatchEmailPostureResult {
  unique_domains_checked: number
  deliverable_count: number
  invalid_domains: string[]
  results: EmailPostureReport[]
  by_domain: Record<string, EmailPostureReport>
}

export class DomainValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DomainValidationError'
  }
}

export function normalizeDomain(raw: string): string {
  let value = String(raw ?? '').trim().toLowerCase()
  if (value.includes('@') && !value.includes('://')) {
    value = value.split('@').pop() ?? ''
  }
  value = value.replace(/^https?:\/\//i, '')
  value = value.split(/[/?#\s]/)[0] ?? ''
  value = value.replace(/:\d+$/, '')
  value = value.replace(/\.+$/, '')
  if (value.startsWith('www.') && value.split('.').length >= 3) {
    value = value.slice(4)
  }

  if (
    !value ||
    value.length > 253 ||
    !value.includes('.') ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value)
  ) {
    throw new DomainValidationError(
      'Invalid domain name. Provide a valid hostname such as example.com.',
    )
  }
  return value
}

/**
 * Unquotes Cloudflare DoH TXT RDATA chunks (e.g. `"\"v=spf1 \" \"include:...\""`).
 */
export function cleanTxtData(raw: string): string {
  const chunks = raw.match(/"([^"\\]*(?:\\.[^"\\]*)*)"/g)
  if (chunks && chunks.length > 0) {
    return chunks
      .map((c) => c.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\'))
      .join('')
  }
  return raw.replace(/^"|"$/g, '').trim()
}

/**
 * Queries Cloudflare DNS-over-HTTPS (`application/dns-json`) with bounded timeout,
 * injectable `fetch`, and edge-safe `redirect: 'manual'`.
 */
export async function queryDohRecords(
  domain: string,
  type: DnsRecordType,
  opts: DohQueryOptions = {},
): Promise<DohQueryResult> {
  const name = domain.trim().replace(/\.+$/, '').toLowerCase()
  const fetchImpl = opts.fetchImpl ?? opts.fetch ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const endpoint = opts.endpoint ?? DEFAULT_DOH_ENDPOINT

  const timed = createTimedAbort(timeoutMs, opts.signal)
  try {
    const url = `${endpoint}?name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}`
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'application/dns-json' },
      signal: timed.signal,
    })
    if (!res.ok) {
      await cancelResponseQuietly(res)
      return {
        name,
        type,
        status: -1,
        ok: false,
        nxdomain: false,
        answers: [],
        error: `DoH HTTP ${res.status}`,
      }
    }
    const payload = await readJsonWithAbort<DohResponse>(res, timed.signal)
    if (!payload || typeof payload.Status !== 'number') {
      return {
        name,
        type,
        status: -1,
        ok: false,
        nxdomain: false,
        answers: [],
        error: 'Malformed DoH JSON response',
      }
    }
    const answers = Array.isArray(payload.Answer) ? payload.Answer : []
    return {
      name,
      type,
      status: payload.Status,
      ok: true,
      nxdomain: payload.Status === 3,
      answers,
    }
  } catch (err) {
    return {
      name,
      type,
      status: -1,
      ok: false,
      nxdomain: false,
      answers: [],
      error: timed.isTimedOut()
        ? `DoH query timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err),
    }
  } finally {
    timed.cleanup()
  }
}

/**
 * Creates a DoH client with concurrency limiting, in-flight coalescing,
 * TTL-aware positive/negative response caching (never caching `!ok` failures), and LRU size bounds.
 */
export function createDohClient(opts: DohClientOptions = {}): DohClient {
  const maxConcurrency = Math.max(1, Math.floor(opts.concurrency ?? DEFAULT_CONCURRENCY))
  const dedupe = opts.dedupe !== false
  const maxCacheEntries = Math.max(
    1,
    Math.floor(opts.maxCacheEntries ?? DEFAULT_DOH_MAX_CACHE_ENTRIES),
  )
  const maxTtlSeconds = Math.max(0, opts.maxTtlSeconds ?? DEFAULT_DOH_MAX_TTL_SECONDS)
  const now = opts.now ?? (() => Date.now())

  const inFlight = new Map<string, Promise<DohQueryResult>>()
  const resolvedCache = new Map<string, { result: DohQueryResult; expiresAtMs: number }>()

  let active = 0
  const queue: Array<() => void> = []

  const runWithSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active < maxConcurrency && queue.length === 0) {
      active += 1
    } else {
      await new Promise<void>((resolve) => {
        queue.push(resolve)
      })
    }
    try {
      return await fn()
    } finally {
      const next = queue.shift()
      if (next) {
        next()
      } else {
        active -= 1
      }
    }
  }

  const computeEffectiveTtlSeconds = (res: DohQueryResult): number => {
    if (!res.ok || maxTtlSeconds <= 0) return 0
    if (res.answers.length === 0) {
      return Math.min(maxTtlSeconds, DEFAULT_DOH_NEGATIVE_TTL_SECONDS)
    }
    let minTtl = Number.POSITIVE_INFINITY
    for (const ans of res.answers) {
      if (typeof ans.TTL === 'number' && Number.isFinite(ans.TTL)) {
        minTtl = Math.min(minTtl, ans.TTL)
      }
    }
    if (!Number.isFinite(minTtl)) {
      return Math.min(maxTtlSeconds, DEFAULT_DOH_NEGATIVE_TTL_SECONDS)
    }
    if (minTtl <= 0) return 0
    return Math.min(maxTtlSeconds, minTtl)
  }

  const storeResolved = (key: string, res: DohQueryResult): void => {
    const ttlSeconds = computeEffectiveTtlSeconds(res)
    if (ttlSeconds <= 0) {
      resolvedCache.delete(key)
      return
    }
    const nowMs = now()
    if (resolvedCache.has(key)) {
      resolvedCache.delete(key)
    }
    if (resolvedCache.size >= maxCacheEntries) {
      for (const [k, existing] of resolvedCache) {
        if (nowMs >= existing.expiresAtMs) {
          resolvedCache.delete(k)
          if (resolvedCache.size < maxCacheEntries) break
        }
      }
      while (resolvedCache.size >= maxCacheEntries) {
        const oldestKey = resolvedCache.keys().next().value
        if (oldestKey === undefined) break
        resolvedCache.delete(oldestKey)
      }
    }
    resolvedCache.set(key, {
      result: res,
      expiresAtMs: nowMs + ttlSeconds * 1000,
    })
  }

  const query: DohQueryFn = (rawName, type) => {
    const normalizedName = rawName.trim().replace(/\.+$/, '').toLowerCase()
    const key = `${type}:${normalizedName}`
    if (dedupe) {
      const pending = inFlight.get(key)
      if (pending) return pending

      const cached = resolvedCache.get(key)
      if (cached) {
        if (now() < cached.expiresAtMs) {
          resolvedCache.delete(key)
          resolvedCache.set(key, cached)
          return Promise.resolve(cached.result)
        }
        resolvedCache.delete(key)
      }
    }

    const promise = runWithSlot(() => queryDohRecords(normalizedName, type, opts)).then(
      (res) => {
        if (dedupe) {
          inFlight.delete(key)
          if (res.ok) {
            storeResolved(key, res)
          } else {
            resolvedCache.delete(key)
          }
        }
        return res
      },
      (err) => {
        if (dedupe) {
          inFlight.delete(key)
          resolvedCache.delete(key)
        }
        throw err
      },
    )

    if (dedupe) {
      inFlight.set(key, promise)
    }
    return promise
  }

  return {
    query,
    clearCache: () => {
      inFlight.clear()
      resolvedCache.clear()
    },
  }
}

export function parseSpfMechanisms(record: string): {
  lookupsAdded: number
  includes: string[]
  redirect: string | null
  qualifier: SpfQualifier
  mechanisms: string[]
} {
  const tokens = record.trim().split(/\s+/).filter(Boolean)
  let lookupsAdded = 0
  const includes: string[] = []
  let redirect: string | null = null
  let qualifier: SpfQualifier = 'none'
  const mechanisms: string[] = []

  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (lower === 'v=spf1') continue
    mechanisms.push(token)

    if (/^[+\-~?]?all$/.test(lower)) {
      if (lower === 'all' || lower === '+all') qualifier = '+all'
      else if (lower === '-all') qualifier = '-all'
      else if (lower === '~all') qualifier = '~all'
      else if (lower === '?all') qualifier = '?all'
      continue
    }

    const stripped = lower.replace(/^[+\-~?]/, '')
    if (stripped.startsWith('include:')) {
      lookupsAdded += 1
      const target = stripped.slice('include:'.length).replace(/\.+$/, '')
      if (target) includes.push(target)
    } else if (stripped.startsWith('redirect=')) {
      lookupsAdded += 1
      const target = stripped.slice('redirect='.length).replace(/\.+$/, '')
      if (target) redirect = target
    } else if (
      stripped === 'a' ||
      stripped.startsWith('a:') ||
      stripped.startsWith('a/') ||
      stripped === 'mx' ||
      stripped.startsWith('mx:') ||
      stripped.startsWith('mx/') ||
      stripped === 'ptr' ||
      stripped.startsWith('ptr:') ||
      stripped.startsWith('exists:')
    ) {
      lookupsAdded += 1
    }
  }

  return { lookupsAdded, includes, redirect, qualifier, mechanisms }
}

export async function inspectSpf(
  domain: string,
  queryFn: DohQueryFn,
): Promise<SpfReport> {
  const rootRes = await queryFn(domain, 'TXT')
  if (!rootRes.ok) {
    return {
      status: 'missing',
      record: null,
      record_count: 0,
      dns_lookups: 0,
      max_lookups: 10,
      exceeds_limit: false,
      near_limit: false,
      qualifier: 'none',
      includes: [],
      lookup_tree: [],
      issues: [
        `SPF DNS lookup failed for "${domain}"${rootRes.error ? ` (${rootRes.error})` : ''}.`,
      ],
    }
  }

  const txtRecords = rootRes.answers
    .filter((a) => a.type === 16)
    .map((a) => cleanTxtData(a.data))
  const spfRecords = txtRecords.filter((r) => /^v=spf1(?:\s|$)/i.test(r))

  if (spfRecords.length === 0) {
    return {
      status: 'missing',
      record: null,
      record_count: 0,
      dns_lookups: 0,
      max_lookups: 10,
      exceeds_limit: false,
      near_limit: false,
      qualifier: 'none',
      includes: [],
      lookup_tree: [],
      issues: ['No SPF (v=spf1) TXT record found on the root domain.'],
    }
  }

  const primary = spfRecords[0]!
  const issues: string[] = []
  if (spfRecords.length > 1) {
    issues.push(
      `Multiple SPF records detected (${spfRecords.length}). RFC 7208 requires a single v=spf1 record or receivers return PermError.`,
    )
  }

  const lookupTree: SpfLookupNode[] = []
  const visited = new Set<string>([domain])
  const parsedByDomain = new Map<string, ReturnType<typeof parseSpfMechanisms>>()
  let totalLookups = 0
  let fetchBudget = MAX_SPF_FETCHES

  const rootParsed = parseSpfMechanisms(primary)
  parsedByDomain.set(domain, rootParsed)
  totalLookups += rootParsed.lookupsAdded
  lookupTree.push({
    domain,
    record: primary,
    depth: 0,
    lookups_added: rootParsed.lookupsAdded,
    mechanisms: rootParsed.mechanisms,
  })

  async function walkInclude(target: string, depth: number): Promise<void> {
    if (depth > MAX_SPF_DEPTH || fetchBudget <= 0 || visited.has(target)) return
    visited.add(target)
    fetchBudget -= 1
    const res = await queryFn(target, 'TXT')
    const rec =
      res.answers
        .filter((a) => a.type === 16)
        .map((a) => cleanTxtData(a.data))
        .find((r) => /^v=spf1(?:\s|$)/i.test(r)) ?? null
    if (!rec) {
      lookupTree.push({
        domain: target,
        record: null,
        depth,
        lookups_added: 0,
        mechanisms: [],
      })
      return
    }
    const parsed = parseSpfMechanisms(rec)
    parsedByDomain.set(target, parsed)
    totalLookups += parsed.lookupsAdded
    lookupTree.push({
      domain: target,
      record: rec,
      depth,
      lookups_added: parsed.lookupsAdded,
      mechanisms: parsed.mechanisms,
    })
    const nextTargets = [...parsed.includes]
    if (parsed.redirect) nextTargets.push(parsed.redirect)
    await Promise.all(nextTargets.map((next) => walkInclude(next, depth + 1)))
  }

  const rootChildren = [...rootParsed.includes]
  if (rootParsed.redirect) rootChildren.push(rootParsed.redirect)
  await Promise.all(rootChildren.map((child) => walkInclude(child, 1)))

  // RFC 7208 §6.1: when root SPF uses redirect= without an all mechanism, inherit the redirect target's qualifier.
  let effectiveQualifier: SpfQualifier = rootParsed.qualifier
  if (effectiveQualifier === 'none' && rootParsed.redirect) {
    let cursor: string | null = rootParsed.redirect
    const seenRedirect = new Set<string>([domain])
    while (cursor && !seenRedirect.has(cursor)) {
      seenRedirect.add(cursor)
      const targetParsed = parsedByDomain.get(cursor)
      if (!targetParsed) break
      if (targetParsed.qualifier !== 'none') {
        effectiveQualifier = targetParsed.qualifier
        break
      }
      cursor = targetParsed.redirect
    }
  }

  const exceedsLimit = totalLookups > 10
  const nearLimit = totalLookups >= 8 && totalLookups <= 10

  if (exceedsLimit) {
    issues.push(
      `SPF requires ${totalLookups} DNS lookups, exceeding the RFC 7208 limit of 10 (causes PermError and delivery failures).`,
    )
  } else if (nearLimit) {
    issues.push(
      `SPF uses ${totalLookups}/10 DNS lookups. Flatten or remove unused include: mechanisms before adding another sender.`,
    )
  }

  if (effectiveQualifier === '+all') {
    issues.push(
      'SPF ends with +all, allowing any server on the internet to spoof your domain. Change to ~all or -all immediately.',
    )
  } else if (effectiveQualifier === '?all' || effectiveQualifier === 'none') {
    issues.push(
      'SPF does not enforce softfail (~all) or hardfail (-all). Add ~all or -all at the end of your SPF record.',
    )
  }

  let status: SpfReport['status'] = 'pass'
  if (exceedsLimit || spfRecords.length > 1 || effectiveQualifier === '+all') {
    status = 'fail'
  } else if (nearLimit || effectiveQualifier === '?all' || effectiveQualifier === 'none') {
    status = 'warn'
  }

  return {
    status,
    record: primary,
    record_count: spfRecords.length,
    dns_lookups: totalLookups,
    max_lookups: 10,
    exceeds_limit: exceedsLimit,
    near_limit: nearLimit,
    qualifier: effectiveQualifier,
    includes: rootParsed.includes,
    lookup_tree: lookupTree,
    issues,
  }
}

export function parseDmarcRecord(record: string | null): DmarcReport {
  if (!record) {
    return {
      status: 'missing',
      record: null,
      policy: 'missing',
      subdomain_policy: null,
      pct: 100,
      rua: [],
      ruf: [],
      adkim: 'r',
      aspf: 'r',
      compliance_score: 0,
      issues: [
        'No DMARC record found at _dmarc. Publish a v=DMARC1 TXT record to meet mailbox provider sender requirements.',
      ],
    }
  }

  const tags = new Map<string, string>()
  for (const part of record.split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    tags.set(trimmed.slice(0, eq).trim().toLowerCase(), trimmed.slice(eq + 1).trim())
  }

  const rawPolicy = (tags.get('p') ?? '').toLowerCase()
  const policy: DmarcReport['policy'] =
    rawPolicy === 'reject' || rawPolicy === 'quarantine' || rawPolicy === 'none'
      ? rawPolicy
      : 'missing'
  const subdomainPolicy = tags.get('sp')?.toLowerCase() ?? null
  const pctNum = Number.parseInt(tags.get('pct') ?? '100', 10)
  const pct = Number.isFinite(pctNum) ? Math.min(100, Math.max(0, pctNum)) : 100
  const rua = (tags.get('rua') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const ruf = (tags.get('ruf') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const adkim = tags.get('adkim')?.toLowerCase() === 's' ? 's' : 'r'
  const aspf = tags.get('aspf')?.toLowerCase() === 's' ? 's' : 'r'

  const issues: string[] = []
  let complianceScore = 0

  if (policy === 'reject') {
    complianceScore += 75
  } else if (policy === 'quarantine') {
    complianceScore += 60
    issues.push(
      'DMARC policy is p=quarantine. Once aggregate reports confirm 100% legitimate alignment, upgrade to p=reject for full spoof protection.',
    )
  } else if (policy === 'none') {
    complianceScore += 35
    issues.push(
      'DMARC policy is p=none (monitoring only). Spoofed emails are still delivered; plan migration to p=quarantine or p=reject.',
    )
  } else {
    issues.push('DMARC record is missing a valid p= policy tag (none, quarantine, or reject).')
  }

  if (rua.length > 0) {
    complianceScore += 15
  } else {
    issues.push(
      'No rua= aggregate reporting address configured. Add rua=mailto:dmarc@yourdomain to monitor authentication failures.',
    )
  }

  if (pct < 100) {
    issues.push(
      `DMARC pct=${pct} applies enforcement to only ${pct}% of messages. Increase to pct=100 when ready.`,
    )
    complianceScore = Math.max(10, complianceScore - 10)
  } else if (policy !== 'missing') {
    complianceScore += 10
  }

  const status: DmarcReport['status'] =
    policy === 'reject' || policy === 'quarantine'
      ? 'pass'
      : policy === 'none'
        ? 'warn'
        : 'fail'

  return {
    status,
    record,
    policy,
    subdomain_policy: subdomainPolicy,
    pct,
    rua,
    ruf,
    adkim,
    aspf,
    compliance_score: Math.min(100, complianceScore),
    issues,
  }
}

export async function inspectDkim(
  domain: string,
  queryFn: DohQueryFn,
  options: {
    customSelector?: string
    selectors?: readonly string[]
    detailed?: boolean
  } = {},
): Promise<DkimReport> {
  const isValidDkimSelector = (sel: string): boolean =>
    DKIM_SELECTOR_RE.test(sel) && !sel.includes('..')

  const selectorSet = new Set<string>()
  const issues: string[] = []
  const rawCustom = options.customSelector?.trim().toLowerCase() || null
  let cleanedCustom: string | null = null
  if (rawCustom) {
    if (isValidDkimSelector(rawCustom)) {
      cleanedCustom = rawCustom
      selectorSet.add(cleanedCustom)
    } else {
      issues.push(
        `Invalid DKIM selector "${rawCustom}" ignored. Selectors must be 1-63 DNS label characters ([a-z0-9._-]).`,
      )
    }
  }

  const baseList =
    options.selectors && options.selectors.length > 0
      ? options.selectors
      : options.detailed
        ? DETAILED_DKIM_SELECTORS
        : COMMON_DKIM_SELECTORS.slice(0, 6)
  for (const s of baseList) {
    if (selectorSet.size >= MAX_DKIM_SELECTORS) break
    const clean = s.trim().toLowerCase()
    if (clean && isValidDkimSelector(clean)) {
      selectorSet.add(clean)
    }
  }

  const probed = Array.from(selectorSet)
  const results = await Promise.all(
    probed.map(async (selector): Promise<DkimSelectorResult> => {
      const host = `${selector}._domainkey.${domain}`
      const res = await queryFn(host, 'TXT')
      const txt = res.answers
        .filter((a) => a.type === 16)
        .map((a) => cleanTxtData(a.data))
        .find((r) => /v=dkim1|p=/i.test(r))
      if (!txt) {
        return { selector, host, found: false, key_type: null, record: null }
      }
      const keyMatch = /k=([a-z0-9-]+)/i.exec(txt)
      return {
        selector,
        host,
        found: true,
        key_type: keyMatch ? keyMatch[1]!.toLowerCase() : 'rsa',
        record: txt,
      }
    }),
  )

  const found = results.filter((r) => r.found)
  if (found.length === 0) {
    if (probed.length === 0) {
      issues.push('No valid DKIM selectors were provided to probe.')
    } else {
      issues.push(
        cleanedCustom
          ? `No DKIM public key found for selector "${cleanedCustom}" or probed defaults (${probed.slice(0, 5).join(', ')}). Check your ESP's DKIM selector name.`
          : `No DKIM key detected on probed selectors (${probed.join(', ')}). Supply your ESP's custom DKIM selector to verify signing.`,
      )
    }
  }

  return {
    status: found.length > 0 ? 'pass' : 'warn',
    probed_selectors: probed,
    found_selectors: found,
    custom_selector: cleanedCustom,
    issues,
  }
}

export function buildEmailDnsFixRecords(
  domain: string,
  spf: SpfReport,
  dmarc: DmarcReport,
  extras?: { bimi?: BimiReport; mtaSts?: MtaStsReport },
): DnsFixRecord[] {
  const fixes: DnsFixRecord[] = []

  if (spf.status === 'missing') {
    fixes.push({
      protocol: 'SPF',
      severity: 'critical',
      host: '@',
      type: 'TXT',
      value: 'v=spf1 include:_spf.google.com ~all',
      reason:
        'Authorize your legitimate sending servers (replace include: with your ESP) and soft-fail unauthorized senders.',
    })
  } else if (spf.qualifier === '+all' || spf.qualifier === 'none' || spf.qualifier === '?all') {
    // RFC 7208 §6.1: redirect= MUST be ignored if an all mechanism is present, so never append ~all.
    const hasRedirect = /\bredirect=/i.test(spf.record ?? '')
    if (!hasRedirect) {
      const base = (spf.record ?? 'v=spf1').replace(/\s*[+\-~?]?all\s*$/i, '').trim()
      fixes.push({
        protocol: 'SPF',
        severity: spf.qualifier === '+all' ? 'critical' : 'warning',
        host: '@',
        type: 'TXT',
        value: `${base} ~all`,
        reason:
          'Replace permissive SPF qualifier with ~all (softfail) or -all (hardfail) to block unauthorized senders.',
      })
    }
  }

  if (dmarc.status === 'missing') {
    fixes.push({
      protocol: 'DMARC',
      severity: 'critical',
      host: '_dmarc',
      type: 'TXT',
      value: `v=DMARC1; p=quarantine; pct=100; rua=mailto:dmarc@${domain}; adkim=r; aspf=r`,
      reason:
        'Publish a DMARC record with aggregate reporting (rua) to satisfy bulk sender authentication policies and block spoofing.',
    })
  } else if (dmarc.policy === 'none') {
    const ruaPart =
      dmarc.rua.length > 0 ? `rua=${dmarc.rua.join(',')}` : `rua=mailto:dmarc@${domain}`
    fixes.push({
      protocol: 'DMARC',
      severity: 'warning',
      host: '_dmarc',
      type: 'TXT',
      value: `v=DMARC1; p=quarantine; pct=100; ${ruaPart}; adkim=${dmarc.adkim}; aspf=${dmarc.aspf}`,
      reason:
        'Upgrade DMARC from monitoring-only (p=none) to enforcement (p=quarantine, then p=reject).',
    })
  } else if (dmarc.rua.length === 0) {
    fixes.push({
      protocol: 'DMARC',
      severity: 'recommended',
      host: '_dmarc',
      type: 'TXT',
      value: `v=DMARC1; p=${dmarc.policy}; pct=${dmarc.pct}; rua=mailto:dmarc@${domain}; adkim=${dmarc.adkim}; aspf=${dmarc.aspf}`,
      reason: 'Add an rua= address so mailbox providers send daily XML authentication reports.',
    })
  }

  if (extras?.mtaSts?.status === 'missing') {
    const id = `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}01`
    fixes.push({
      protocol: 'MTA-STS',
      severity: 'recommended',
      host: '_mta-sts',
      type: 'TXT',
      value: `v=STSv1; id=${id}`,
      reason:
        'Enable MTA-STS to enforce TLS encryption for inbound SMTP and prevent downgrade attacks.',
    })
  }

  if (extras?.bimi?.status === 'missing' && dmarc.policy === 'reject') {
    fixes.push({
      protocol: 'BIMI',
      severity: 'recommended',
      host: 'default._bimi',
      type: 'TXT',
      value: `v=BIMI1; l=https://${domain}/brand-logo.svg; a=`,
      reason:
        'Your domain enforces p=reject — add a BIMI SVG logo to display your brand avatar in supported inboxes.',
    })
  }

  return fixes
}

function gradeFromScore(score: number): EmailPostureGrade {
  if (score >= 95) return 'A+'
  if (score >= 85) return 'A'
  if (score >= 70) return 'B'
  if (score >= 55) return 'C'
  if (score >= 35) return 'D'
  return 'F'
}

function computeEmailPostureScore(params: {
  dnsStatus: EmailDnsStatus
  spf: SpfReport
  dmarc: DmarcReport
  dkim: DkimReport
  mxCount: number
  bimi: BimiReport
  mtaSts: MtaStsReport
}): { score: number; grade: EmailPostureGrade } {
  if (params.dnsStatus === 'nxdomain' || params.dnsStatus === 'lookup_failed') {
    return { score: 0, grade: 'F' }
  }

  let earned = 0
  let maxPossible = 0

  // SPF (weight 30)
  maxPossible += 30
  if (params.spf.status === 'pass') earned += 30
  else if (params.spf.status === 'warn') earned += 20
  else if (params.spf.status === 'fail') earned += 8

  // DMARC (weight 40)
  maxPossible += 40
  if (params.dmarc.policy === 'reject') earned += 35
  else if (params.dmarc.policy === 'quarantine') earned += 28
  else if (params.dmarc.policy === 'none') earned += 16
  if (params.dmarc.rua.length > 0 && params.dmarc.policy !== 'missing') earned += 5

  // MX (weight 15 when extras/DKIM skipped, 10 when full suite checked)
  const hasDkimCheck = params.dkim.status !== 'skipped'
  const hasExtrasCheck = params.bimi.status !== 'skipped' || params.mtaSts.status !== 'skipped'
  const mxWeight = hasDkimCheck && hasExtrasCheck ? 10 : 15
  maxPossible += mxWeight
  if (params.mxCount > 0) earned += mxWeight

  if (hasDkimCheck) {
    maxPossible += 15
    if (params.dkim.found_selectors.length > 0) earned += 15
  }

  if (hasExtrasCheck) {
    if (params.mtaSts.status !== 'skipped') {
      maxPossible += 3
      if (params.mtaSts.status === 'pass') earned += 3
    }
    if (params.bimi.status !== 'skipped') {
      maxPossible += 2
      if (params.bimi.status === 'pass') earned += 2
    }
  }

  const normalized = maxPossible > 0 ? Math.round((earned / maxPossible) * 100) : 0
  const score = Math.min(100, Math.max(0, normalized))
  return { score, grade: gradeFromScore(score) }
}

/**
 * Inspects a domain's email authentication & deliverability posture over DNS-over-HTTPS:
 * MX records, SPF (`v=spf1` with recursive RFC 7208 10-lookup check), DMARC (`_dmarc`),
 * optional DKIM selector probing, and optional BIMI/MTA-STS checks.
 */
export async function inspectDomainEmailPosture(
  rawDomain: string,
  opts: EmailPostureOptions = {},
): Promise<EmailPostureReport> {
  const startedAt = Date.now()
  const domain = normalizeDomain(rawDomain)
  const client =
    opts.client ??
    createDohClient({
      fetchImpl: opts.fetchImpl ?? opts.fetch,
      timeoutMs: opts.timeoutMs,
      endpoint: opts.endpoint,
      signal: opts.signal,
      concurrency: opts.concurrency,
    })

  const shouldCheckDkim = Boolean(
    opts.checkDkim || opts.dkimSelector || (opts.dkimSelectors && opts.dkimSelectors.length > 0),
  )
  const shouldCheckExtras = Boolean(opts.checkBimiMtaSts)

  const rootTxtHolder: { res: DohQueryResult | null } = { res: null }
  const spfQueryFn: DohQueryFn = async (name, type) => {
    const res = await client.query(name, type)
    if (
      type === 'TXT' &&
      name.trim().replace(/\.+$/, '').toLowerCase() === domain &&
      rootTxtHolder.res === null
    ) {
      rootTxtHolder.res = res
    }
    return res
  }

  const [mxRes, spf, dmarcRes, dkim, bimiRes, mtaStsRes] = await Promise.all([
    client.query(domain, 'MX'),
    inspectSpf(domain, spfQueryFn),
    client.query(`_dmarc.${domain}`, 'TXT'),
    shouldCheckDkim
      ? inspectDkim(domain, client.query, {
          customSelector: opts.dkimSelector,
          selectors: opts.dkimSelectors,
          detailed: opts.detailedDkim,
        })
      : Promise.resolve<DkimReport>({
          status: 'skipped',
          probed_selectors: [],
          found_selectors: [],
          custom_selector: null,
          issues: [],
        }),
    shouldCheckExtras ? client.query(`default._bimi.${domain}`, 'TXT') : Promise.resolve(null),
    shouldCheckExtras ? client.query(`_mta-sts.${domain}`, 'TXT') : Promise.resolve(null),
  ])

  const mxRecords: MxRecordEntry[] = mxRes.answers
    .filter((a) => a.type === 15 && typeof a.data === 'string')
    .map((a) => {
      const parts = a.data.trim().split(/\s+/)
      const priority = Number.parseInt(parts[0] ?? '10', 10)
      const exchange = (parts[1] ?? parts[0] ?? '').replace(/\.+$/, '').toLowerCase()
      return {
        priority: Number.isFinite(priority) ? priority : 10,
        exchange,
        ttl: a.TTL ?? 300,
      }
    })
    .filter((r) => Boolean(r.exchange) && r.exchange !== '.')
    .sort((a, b) => a.priority - b.priority)

  const rootTxtRes = rootTxtHolder.res
  const transportErrors = [
    !mxRes.ok ? `MX: ${mxRes.error ?? 'lookup failed'}` : null,
    rootTxtRes && !rootTxtRes.ok
      ? `SPF TXT: ${rootTxtRes.error ?? 'lookup failed'}`
      : null,
    !dmarcRes.ok ? `DMARC TXT: ${dmarcRes.error ?? 'lookup failed'}` : null,
  ].filter((e): e is string => Boolean(e))

  const dnsStatus: EmailDnsStatus =
    transportErrors.length > 0
      ? 'lookup_failed'
      : mxRes.nxdomain
        ? 'nxdomain'
        : mxRecords.length > 0
          ? 'ok'
          : 'no_mx'

  const dmarcRaw =
    dmarcRes.ok
      ? (dmarcRes.answers
          .filter((a) => a.type === 16)
          .map((a) => cleanTxtData(a.data))
          .find((r) => /^v=dmarc1\b/i.test(r)) ?? null)
      : null
  const dmarc: DmarcReport = dmarcRes.ok
    ? parseDmarcRecord(dmarcRaw)
    : {
        ...parseDmarcRecord(null),
        issues: [
          `DMARC DNS lookup failed for "${domain}"${dmarcRes.error ? ` (${dmarcRes.error})` : ''}.`,
        ],
      }

  const bimiRaw =
    bimiRes?.answers
      .filter((a) => a.type === 16)
      .map((a) => cleanTxtData(a.data))
      .find((r) => /^v=bimi1\b/i.test(r)) ?? null
  const bimi: BimiReport = shouldCheckExtras
    ? {
        status: bimiRaw ? 'pass' : 'missing',
        record: bimiRaw,
        logo_url: bimiRaw ? (/l=([^;\s]+)/i.exec(bimiRaw)?.[1] ?? null) : null,
        authority_url: bimiRaw ? (/a=([^;\s]+)/i.exec(bimiRaw)?.[1] ?? null) : null,
      }
    : { status: 'skipped', record: null, logo_url: null, authority_url: null }

  const mtaStsRaw =
    mtaStsRes?.answers
      .filter((a) => a.type === 16)
      .map((a) => cleanTxtData(a.data))
      .find((r) => /^v=stsv1\b/i.test(r)) ?? null
  const mtaSts: MtaStsReport = shouldCheckExtras
    ? {
        status: mtaStsRaw ? 'pass' : 'missing',
        record: mtaStsRaw,
        id: mtaStsRaw ? (/id=([^;\s]+)/i.exec(mtaStsRaw)?.[1] ?? null) : null,
      }
    : { status: 'skipped', record: null, id: null }

  const { score, grade } = computeEmailPostureScore({
    dnsStatus,
    spf,
    dmarc,
    dkim,
    mxCount: mxRecords.length,
    bimi,
    mtaSts,
  })

  const warnings: string[] = []
  if (dnsStatus === 'nxdomain') {
    warnings.push(`Domain "${domain}" does not exist in DNS (NXDOMAIN).`)
  } else if (dnsStatus === 'lookup_failed') {
    warnings.push(
      `DNS lookup failed for "${domain}" (${transportErrors.join('; ')}).`,
    )
  } else {
    if (mxRecords.length === 0) {
      warnings.push(
        'No MX records published — this domain cannot receive inbound mail or bounce reports.',
      )
    }
    warnings.push(...spf.issues, ...dmarc.issues, ...dkim.issues)
    if (mtaSts.status === 'missing') {
      warnings.push('Consider publishing _mta-sts to enforce inbound TLS encryption.')
    }
  }

  const fixRecords =
    dnsStatus === 'nxdomain' || dnsStatus === 'lookup_failed'
      ? []
      : buildEmailDnsFixRecords(domain, spf, dmarc, { bimi, mtaSts })

  const lookupMs = Math.max(1, Date.now() - startedAt)
  const dkimSummary =
    dkim.status === 'skipped'
      ? 'skipped'
      : dkim.found_selectors.length > 0
        ? `${dkim.found_selectors.length} selector(s)`
        : 'unverified'
  const summary =
    dnsStatus === 'lookup_failed'
      ? `${domain}: DNS lookup failed (${transportErrors.join('; ')}); email posture could not be determined.`
      : `${domain} scored ${score}/100 (Grade ${grade}): ` +
        `MX ${mxRecords.length} record(s), ` +
        `SPF ${spf.status.toUpperCase()} (${spf.dns_lookups}/10 lookups), ` +
        `DMARC ${dmarc.policy === 'missing' ? 'MISSING' : `p=${dmarc.policy}`}, ` +
        `DKIM ${dkimSummary}.`

  return {
    domain,
    dns_status: dnsStatus,
    deliverable: dnsStatus === 'ok' && mxRecords.length > 0,
    score,
    grade,
    summary,
    mx: {
      status: mxRecords.length > 0 ? 'pass' : 'missing',
      has_mx: mxRecords.length > 0,
      records: mxRecords,
      hosts: mxRecords.map((r) => r.exchange),
    },
    spf,
    dmarc,
    dkim,
    bimi,
    mta_sts: mtaSts,
    warnings,
    fix_records: fixRecords,
    lookup_ms: lookupMs,
    checked_at: new Date().toISOString(),
  }
}

/**
 * Inspects multiple domains with automatic domain normalization/deduplication,
 * shared DoH query caching, and bounded concurrency.
 */
export async function inspectDomainsEmailPosture(
  rawDomains: readonly string[],
  opts: BatchEmailPostureOptions = {},
): Promise<BatchEmailPostureResult> {
  const maxDomains = Math.max(1, Math.floor(opts.maxDomains ?? DEFAULT_BATCH_MAX_DOMAINS))
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? DEFAULT_CONCURRENCY))

  const uniqueDomains: string[] = []
  const seen = new Set<string>()
  const invalidDomains: string[] = []

  for (const raw of rawDomains) {
    if (uniqueDomains.length >= maxDomains) break
    try {
      const normalized = normalizeDomain(raw)
      if (!seen.has(normalized)) {
        seen.add(normalized)
        uniqueDomains.push(normalized)
      }
    } catch {
      const trimmed = String(raw ?? '').trim()
      if (trimmed) invalidDomains.push(trimmed)
    }
  }

  const sharedClient =
    opts.client ??
    createDohClient({
      fetchImpl: opts.fetchImpl ?? opts.fetch,
      timeoutMs: opts.timeoutMs,
      endpoint: opts.endpoint,
      signal: opts.signal,
      concurrency,
      dedupe: true,
    })

  const results: EmailPostureReport[] = new Array(uniqueDomains.length)
  let nextIdx = 0

  const workerCount = Math.min(concurrency, uniqueDomains.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx
        nextIdx += 1
        if (idx >= uniqueDomains.length) break
        const domain = uniqueDomains[idx]!
        results[idx] = await inspectDomainEmailPosture(domain, {
          ...opts,
          client: sharedClient,
        })
      }
    }),
  )

  const byDomain: Record<string, EmailPostureReport> = {}
  let deliverableCount = 0
  for (const report of results) {
    byDomain[report.domain] = report
    if (report.deliverable) deliverableCount += 1
  }

  return {
    unique_domains_checked: results.length,
    deliverable_count: deliverableCount,
    invalid_domains: invalidDomains,
    results,
    by_domain: byDomain,
  }
}
