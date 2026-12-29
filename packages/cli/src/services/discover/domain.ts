import { resolveNs, resolve4, resolve6, resolveCname, resolveMx } from 'node:dns/promises'
import { domainToASCII } from 'node:url'
import type { FetchLike, SuggestResult, DomainCheckEntry } from './types.js'
import {
  fetchWithTimeout,
  readResponseTextWithTimeout,
  runWithConcurrency,
  isBlockedHost,
  DEFAULT_TIMEOUT_MS,
} from './shared.js'

const DOMAIN_SEED_STOP_WORDS = new Set([
  'free',
  'best',
  'online',
  'the',
  'for',
  'and',
  'with',
  'how',
  'to',
])

const DOMAIN_SEED_ARCHETYPE_WORDS = new Set([
  'tool',
  'tools',
  'generator',
  'extractor',
  'calculator',
  'converter',
  'checker',
  'downloader',
  'analyzer',
  'validator',
  'formatter',
  'maker',
  'builder',
])

const DOMAIN_SEED_FILLER_WORDS = new Set([
  ...DOMAIN_SEED_STOP_WORDS,
  ...DOMAIN_SEED_ARCHETYPE_WORDS,
])

const DOMAIN_WORD_SHORTENERS: Record<string, string> = {
  transcript: 'script',
  transcription: 'script',
  generator: 'gen',
  calculator: 'calc',
  converter: 'conv',
  extractor: 'extract',
  analyzer: 'analyze',
  validator: 'valid',
  formatter: 'format',
  downloader: 'dl',
  worksheets: 'sheets',
  worksheet: 'sheet',
  assistant: 'assist',
  dashboard: 'dash',
  directory: 'dir',
  calendar: 'cal',
}

export function generateCandidateDomainsFromSeed(seed: string): string[] {
  const rawWords: string[] = [...(seed.toLowerCase().match(/[a-z0-9]+/g) ?? [])]
  if (rawWords.length === 0) return []

  // For 3+ word seeds, drop generic filler/archetype modifiers while keeping at least 2 core words
  let coreWords: string[] = rawWords
  if (rawWords.length >= 3) {
    const filtered = rawWords.filter((w) => !DOMAIN_SEED_FILLER_WORDS.has(w))
    if (filtered.length >= 2) {
      coreWords = filtered.slice(0, 2)
    } else if (filtered.length === 1) {
      const coreWord = filtered[0]!
      const coreIdx = rawWords.indexOf(coreWord)
      // Prefer a trailing archetype word (e.g. "generator", "calculator") over leading stop words ("free", "best")
      const second =
        rawWords.slice(coreIdx + 1).find((w) => DOMAIN_SEED_ARCHETYPE_WORDS.has(w)) ??
        rawWords.find((w) => w !== coreWord && DOMAIN_SEED_ARCHETYPE_WORDS.has(w)) ??
        rawWords.find((w) => w !== coreWord && !DOMAIN_SEED_STOP_WORDS.has(w))
      coreWords = second ? [coreWord, DOMAIN_WORD_SHORTENERS[second] ?? second] : filtered
    } else {
      const archetypes = rawWords.filter((w) => DOMAIN_SEED_ARCHETYPE_WORDS.has(w))
      coreWords = archetypes.length > 0 ? archetypes.slice(0, 2) : rawWords.slice(0, 2)
    }
  } else if (rawWords.length === 2) {
    coreWords = rawWords.slice(0, 2)
  }

  let primaryRoot = coreWords.join('')
  if (primaryRoot.length > 16 && coreWords.length >= 2) {
    const s0 = DOMAIN_WORD_SHORTENERS[coreWords[0]!] ?? coreWords[0]!
    const s1 = DOMAIN_WORD_SHORTENERS[coreWords[1]!] ?? coreWords[1]!
    const shortened = [s0, s1].join('')
    primaryRoot = shortened.length <= 18 ? shortened : shortened.slice(0, 16)
  }
  if (primaryRoot.length > 18) {
    primaryRoot = primaryRoot.slice(0, 16)
  }

  // Build a <=14-char brand stem so `<short>kit`, `get<short>`, `<short>hq` stay strictly <=18 chars
  let shortStem = primaryRoot
  if (shortStem.length > 14) {
    if (coreWords[0] && coreWords[0].length >= 4 && coreWords[0].length <= 14) {
      shortStem = coreWords[0]
    } else {
      shortStem = primaryRoot.slice(0, 14)
    }
  }

  const rawCandidates = [
    `${primaryRoot}.com`,
    `${primaryRoot}.app`,
    `${primaryRoot}.io`,
    `${shortStem}kit.com`,
    `get${shortStem}.com`,
    `${shortStem}hq.com`,
  ]

  const out: string[] = []
  const seen = new Set<string>()
  for (const cand of rawCandidates) {
    const rootLabel = cand.split('.')[0] ?? ''
    if (rootLabel.length < 3 || rootLabel.length > 18) continue
    if (seen.has(cand)) continue
    seen.add(cand)
    out.push(cand)
  }
  return out
}

export async function runGoogleSuggest(
  query: string,
  opts?: { expand?: boolean; lang?: string; country?: string; fetchImpl?: FetchLike },
): Promise<SuggestResult> {
  const lang = opts?.lang ?? 'en'
  const country = opts?.country ?? 'us'
  const expanded = Boolean(opts?.expand)
  const fetchImpl = opts?.fetchImpl ?? fetch

  const baseTrimmed = query.trim()
  const baseLower = baseTrimmed.toLowerCase()
  const isEnglishExpandable = /^en(?:$|[-_])/i.test(lang.trim()) && /[a-zA-Z]/.test(baseTrimmed)
  const rawQueries =
    expanded && isEnglishExpandable
      ? [
          baseTrimmed,
          ...(baseLower.startsWith('free ') ? [] : [`free ${baseTrimmed}`]),
          ...(baseLower.startsWith('best ') ? [] : [`best ${baseTrimmed}`]),
          ...(baseLower.endsWith(' online') ? [] : [`${baseTrimmed} online`]),
          ...(baseLower.endsWith(' generator') ? [] : [`${baseTrimmed} generator`]),
          ...(baseLower.endsWith(' checker') ? [] : [`${baseTrimmed} checker`]),
          ...(baseLower.startsWith('how to ') ? [] : [`how to ${baseTrimmed}`]),
        ]
      : [baseTrimmed]
  const queries = Array.from(new Set(rawQueries))

  const seen = new Set<string>()
  const rawSuggestions: Array<{ keyword: string; source_query: string; order: number }> = []
  const errors: string[] = []
  const baseLang = lang.trim().toLowerCase().split(/[-_]/)[0] || 'en'
  const ddgLocale = `${country.trim().toLowerCase()}-${baseLang}`

  const results = await Promise.allSettled(
    queries.map(async (q) => {
      const url = `https://suggestqueries.google.com/complete/search?client=firefox&ie=utf-8&oe=utf-8&hl=${encodeURIComponent(lang)}&gl=${encodeURIComponent(country)}&q=${encodeURIComponent(q)}`
      let list: string[] = []
      let googleErr: Error | null = null
      try {
        const res = await fetchWithTimeout(url, {}, DEFAULT_TIMEOUT_MS, fetchImpl)
        if (!res.ok) throw new Error(`HTTP ${res.status} for "${q}"`)
        const text = await readResponseTextWithTimeout(res, DEFAULT_TIMEOUT_MS, 512 * 1024)
        const data = JSON.parse(text) as unknown
        list = Array.isArray(data) && Array.isArray(data[1]) ? (data[1] as unknown[]).map(String) : []
      } catch (err) {
        googleErr = err instanceof Error ? err : new Error(String(err))
      }

      // Fallback to DuckDuckGo autocomplete when Google Suggest is empty or unreachable
      let ddgErr: Error | null = null
      if (list.length === 0) {
        try {
          const ddgUrl = `https://duckduckgo.com/ac/?q=${encodeURIComponent(q)}&kl=${encodeURIComponent(ddgLocale)}&type=list`
          const ddgRes = await fetchWithTimeout(ddgUrl, {}, DEFAULT_TIMEOUT_MS, fetchImpl)
          if (!ddgRes.ok) {
            ddgErr = new Error(`DDG HTTP ${ddgRes.status} for "${q}"`)
          } else {
            const ddgText = await readResponseTextWithTimeout(ddgRes, DEFAULT_TIMEOUT_MS, 512 * 1024)
            const ddgData = JSON.parse(ddgText) as unknown
            if (Array.isArray(ddgData) && Array.isArray(ddgData[1])) {
              list = (ddgData[1] as unknown[]).map(String)
            }
          }
        } catch (err) {
          ddgErr = err instanceof Error ? err : new Error(String(err))
        }
      }

      if (list.length === 0 && (googleErr || ddgErr)) {
        if (googleErr && ddgErr) {
          throw new Error(`${googleErr.message}; DDG fallback failed: ${ddgErr.message}`)
        }
        throw googleErr ?? ddgErr!
      }
      return { q, list }
    }),
  )

  let orderIdx = 0
  for (const r of results) {
    if (r.status === 'rejected') {
      errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason))
      continue
    }
    for (const kw of r.value.list) {
      const norm = kw.trim().toLowerCase()
      if (!norm || seen.has(norm)) continue
      seen.add(norm)
      rawSuggestions.push({ keyword: kw.trim(), source_query: r.value.q, order: orderIdx++ })
    }
  }

  // Relevance filtering & ranking: require overlap with at least one meaningful seed token
  // when --expand is used, and always keep high-relevance suggestions first.
  const rawSeedTokens = baseLower.match(/[a-z0-9]+/g) ?? []
  const meaningfulSeedTokens = rawSeedTokens.filter(
    (t) => t.length >= 3 && !DOMAIN_SEED_FILLER_WORDS.has(t),
  )
  const requiredTokens =
    meaningfulSeedTokens.length > 0
      ? meaningfulSeedTokens
      : rawSeedTokens.filter((t) => t.length >= 2)

  const scored = rawSuggestions
    .map((item) => {
      const kwLower = item.keyword.toLowerCase()
      const kwTokens = new Set(kwLower.match(/[a-z0-9]+/g) ?? [])
      const overlap =
        requiredTokens.length > 0
          ? requiredTokens.filter((t) => kwTokens.has(t) || (t.length > 3 && kwLower.includes(t)))
              .length
          : 1
      const containsFullSeed = baseLower.length > 0 && kwLower.includes(baseLower) ? 1 : 0
      return { ...item, overlap, containsFullSeed }
    })
    .filter((item) => !(expanded && requiredTokens.length > 0 && item.overlap === 0))

  scored.sort(
    (a, b) =>
      b.containsFullSeed - a.containsFullSeed ||
      b.overlap - a.overlap ||
      a.order - b.order,
  )

  const suggestions = scored.map(({ keyword, source_query }) => ({ keyword, source_query }))

  return { query, expanded, count: suggestions.length, suggestions, errors }
}

export function isNonRoutableOrFakeIp(ip: string): boolean {
  const trimmed = ip.trim()
  const rawParts = trimmed.split('.')
  if (rawParts.length !== 4 || rawParts.some((p) => !/^\d{1,3}$/.test(p))) {
    return true
  }
  const parts = rawParts.map((p) => Number.parseInt(p, 10))
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true
  }
  const [a, b] = parts
  // RFC 2544 benchmark / Clash Fake-IP range (198.18.0.0/15)
  if (a === 198 && (b === 18 || b === 19)) return true
  // Loopback (127.0.0.0/8) or unspecified (0.0.0.0/8)
  if (a === 127 || a === 0) return true
  // RFC 1918 private ranges (10/8, 172.16/12, 192.168/16)
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  // CGNAT (100.64.0.0/10)
  if (a === 100 && b >= 64 && b <= 127) return true
  // Link-local (169.254.0.0/16)
  if (a === 169 && b === 254) return true
  // Multicast / reserved (224.0.0.0/4, 240.0.0.0/4)
  if (a >= 224) return true
  return false
}

const DNS_CHECK_TIMEOUT_MS = 5000

function withDnsTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('DNS lookup timeout')), Math.max(1, ms))
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

async function hasDnsRecord(domain: string, timeoutMs = DNS_CHECK_TIMEOUT_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  const run = async <T>(fn: () => Promise<T>): Promise<T | null> => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return null
    try {
      return await withDnsTimeout(fn(), remaining)
    } catch {
      return null
    }
  }

  const ns = await run(() => resolveNs(domain))
  if (ns && ns.length > 0) return true

  const a = await run(() => resolve4(domain))
  if (a && a.some((ip) => !isNonRoutableOrFakeIp(ip))) return true

  const aaaa = await run(() => resolve6(domain))
  if (aaaa && aaaa.some((ip) => !isBlockedHost(ip))) return true

  const cname = await run(() => resolveCname(domain))
  if (cname && cname.length > 0) return true

  const mx = await run(() => resolveMx(domain))
  if (mx && mx.length > 0) return true

  return false
}

const ASCII_DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const VALID_DOMAIN_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/

function validateAndNormalizeDomain(rawDomain: string): {
  valid: boolean
  domain: string
  asciiDomain: string
} {
  const cleaned = rawDomain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/?#].*$/, '')

  if (
    !cleaned ||
    /\s/.test(cleaned) ||
    cleaned.includes(':') ||
    cleaned.includes('@') ||
    cleaned.includes('_') ||
    cleaned.startsWith('.') ||
    cleaned.includes('..')
  ) {
    return { valid: false, domain: cleaned, asciiDomain: '' }
  }

  const domain = cleaned.endsWith('.') ? cleaned.slice(0, -1) : cleaned
  if (!domain) {
    return { valid: false, domain: cleaned, asciiDomain: '' }
  }

  const rawLabels = domain.split('.')
  if (rawLabels.length < 2 || rawLabels.some((lbl) => !lbl || lbl.startsWith('-') || lbl.endsWith('-'))) {
    return { valid: false, domain, asciiDomain: '' }
  }

  const asciiDomain = domainToASCII(domain).toLowerCase()
  if (!asciiDomain || asciiDomain.length > 253) {
    return { valid: false, domain, asciiDomain: '' }
  }

  const labels = asciiDomain.split('.')
  if (labels.length < 2) {
    return { valid: false, domain, asciiDomain: '' }
  }
  for (const label of labels) {
    if (label.length < 1 || label.length > 63 || !ASCII_DOMAIN_LABEL_RE.test(label)) {
      return { valid: false, domain, asciiDomain: '' }
    }
  }
  const tld = labels[labels.length - 1]!
  if (/^\d+$/.test(tld) || !VALID_DOMAIN_TLD_RE.test(tld)) {
    return { valid: false, domain, asciiDomain: '' }
  }

  return { valid: true, domain: asciiDomain, asciiDomain }
}

const DOMAIN_CHECK_CONCURRENCY = 6

export async function checkDomainAvailability(
  domains: readonly string[],
  opts?: { fetchImpl?: FetchLike; dnsCheckImpl?: (domain: string) => Promise<boolean> },
): Promise<DomainCheckEntry[]> {
  const fetchImpl = opts?.fetchImpl ?? fetch
  const dnsCheck = opts?.dnsCheckImpl ?? hasDnsRecord

  return runWithConcurrency(domains, DOMAIN_CHECK_CONCURRENCY, async (rawDomain): Promise<DomainCheckEntry> => {
    const validated = validateAndNormalizeDomain(rawDomain)
    if (!validated.valid) {
      return {
        domain: validated.domain,
        status: 'unknown',
        method: 'rdap',
        detail: 'Invalid domain syntax.',
      }
    }

    const domain = validated.asciiDomain
    const tld = domain.split('.').pop() ?? ''
    const usesRdapOrg = !(tld === 'com' || tld === 'net')
    const rdapUrl = usesRdapOrg
      ? `https://rdap.org/domain/${encodeURIComponent(domain)}`
      : `https://rdap.verisign.com/${tld}/v1/domain/${encodeURIComponent(domain)}`

    try {
      const res = await fetchWithTimeout(
        rdapUrl,
        { headers: { accept: 'application/rdap+json, application/json' } },
        DEFAULT_TIMEOUT_MS,
        fetchImpl,
      )
      if (res.status === 404) {
        let rdapUnsupportedTld = false
        if (usesRdapOrg) {
          if (res.url) {
            try {
              const finalHost = new URL(res.url).hostname.toLowerCase()
              if (finalHost === 'rdap.org' || finalHost.endsWith('.rdap.org')) {
                rdapUnsupportedTld = true
              }
            } catch {
              // ignore invalid res.url
            }
          } else {
            try {
              const body = await readResponseTextWithTimeout(res, DEFAULT_TIMEOUT_MS, 64 * 1024)
              if (/rdap\.org|no rdap service|not found in bootstrap/i.test(body)) {
                rdapUnsupportedTld = true
              }
            } catch {
              // ignore body read error
            }
          }
        }

        const dnsExists = await dnsCheck(domain)
        if (dnsExists) {
          return {
            domain,
            status: 'registered',
            method: 'dns',
            detail: 'RDAP returned 404 but live DNS NS/A records exist.',
          }
        }
        if (rdapUnsupportedTld) {
          return {
            domain,
            status: 'unknown',
            method: 'rdap',
            detail: 'RDAP registry unsupported for this TLD and no DNS records detected (verify with registrar).',
          }
        }
        return {
          domain,
          status: 'available',
          method: 'rdap',
          detail: 'Not found in RDAP registry and no DNS records detected.',
        }
      }
      if (res.ok) {
        let registrar: string | undefined
        let expiresAt: string | undefined
        try {
          const text = await readResponseTextWithTimeout(res, DEFAULT_TIMEOUT_MS, 512 * 1024)
          const data = JSON.parse(text) as {
            events?: Array<{ eventAction?: string; eventDate?: string }>
            entities?: Array<{ roles?: string[]; vcardArray?: unknown[] }>
          }
          const exp = data.events?.find((e) => e.eventAction === 'expiration')
          if (exp?.eventDate) expiresAt = exp.eventDate.slice(0, 10)
          const regEntity = data.entities?.find((e) => e.roles?.includes('registrar'))
          if (regEntity && Array.isArray(regEntity.vcardArray) && Array.isArray(regEntity.vcardArray[1])) {
            const fn = (regEntity.vcardArray[1] as unknown[]).find(
              (row) => Array.isArray(row) && row[0] === 'fn',
            ) as unknown[] | undefined
            if (fn && typeof fn[3] === 'string') registrar = fn[3]
          }
        } catch {
          // ignore parse failure
        }
        return {
          domain,
          status: 'registered',
          method: 'rdap',
          registrar,
          expires_at: expiresAt,
          detail: registrar ? `Registered via ${registrar}` : 'Registered in RDAP.',
        }
      }
    } catch {
      // fall through to DNS
    }

    const dnsExists = await dnsCheck(domain)
    return {
      domain,
      status: dnsExists ? 'registered' : 'unknown',
      method: 'dns',
      detail: dnsExists
        ? 'Live DNS records exist (RDAP unavailable).'
        : 'RDAP unavailable and no DNS records found (verify with registrar).',
    }
  })
}
