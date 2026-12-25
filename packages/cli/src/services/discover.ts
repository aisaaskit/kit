import { createHash, randomBytes } from 'node:crypto'
import { resolveNs, resolve4 } from 'node:dns/promises'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { EXIT_CODES, type CommandSpec } from '@aisaaskit/core/contracts'
import { getArrayFlag, getBooleanFlag, getStringFlag, type FlagValue } from '../core/argv.js'
import { resolveConsoleConnection } from '../core/console-client.js'
import {
  assertSecureConsoleUrl,
  resolveActiveWorkspaceId,
  resolveBootstrapContext,
  resolveGlobalConfigDir,
} from '../core/context-store.js'
import { resolveVaultCredentials } from '../core/credential-vault.js'
import { CliExecutionError, okResult } from '../core/envelope.js'
import { CommandRegistry } from '../core/registry.js'

export type FetchLike = typeof fetch

const DEFAULT_TIMEOUT_MS = 8000
const DEFAULT_PAIN_TIMEOUT_MS = 4000
const MAX_BATCH_BRIEF_SEEDS = 10
const BRIEF_BATCH_CONCURRENCY = 5
export const MAX_BATCH_SPY_URLS = 10
export const DEFAULT_SPY_BATCH_CONCURRENCY = 3
export const MAX_SPY_BATCH_CONCURRENCY = 5
const USER_AGENT = 'aisaas-cli-discover/0.1 (+https://aisaaskit.app)'
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

function resolveHomeDir(): string {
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
}

export function decodeHtmlEntities(str: string): string {
  if (!str || !str.includes('&')) return str
  return str.replace(
    /&(?:(amp|lt|gt|quot|apos|nbsp|mdash|ndash|hellip|rsquo|lsquo|rdquo|ldquo)|#(\d+)|#x([0-9a-f]+));/gi,
    (full, named?: string, dec?: string, hex?: string) => {
      if (named) {
        return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? full
      }
      if (dec) {
        const code = Number.parseInt(dec, 10)
        if (Number.isInteger(code) && code > 0 && code <= 0x10ffff) {
          return String.fromCodePoint(code)
        }
        return full
      }
      if (hex) {
        const code = Number.parseInt(hex, 16)
        if (Number.isInteger(code) && code > 0 && code <= 0x10ffff) {
          return String.fromCodePoint(code)
        }
        return full
      }
      return full
    },
  )
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map((p) => Number.parseInt(p, 10))
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = octets
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

function isBlockedHost(rawHostname: string): boolean {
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
    // IPv4-mapped IPv6 in dotted form (::ffff:127.0.0.1) or hex form (::ffff:7f00:1)
    const dottedMapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host)
    if (dottedMapped) return isBlockedIpv4(dottedMapped[1])
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
    if (hexMapped) {
      const hi = Number.parseInt(hexMapped[1], 16)
      const lo = Number.parseInt(hexMapped[2], 16)
      const ip = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
      return isBlockedIpv4(ip)
    }
    const firstHextet = host.split(':')[0] ?? ''
    if (/^fe[89ab][0-9a-f]?$/i.test(firstHextet) || /^f[cd][0-9a-f]{2}$/i.test(firstHextet)) {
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

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'com.au',
  'net.au',
  'org.au',
  'com.cn',
  'net.cn',
  'org.cn',
  'co.jp',
  'ne.jp',
  'or.jp',
  'com.br',
  'co.in',
  'com.sg',
  'com.tw',
  'co.kr',
])

function extractRegistrableDomain(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/\.+$/, '').replace(/^www\./, '')
  const parts = clean.split('.').filter(Boolean)
  if (parts.length <= 2) return clean
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`
  }
  return lastTwo
}

function sharesRegistrableDomain(targetHostname: string, candidateHostname: string): boolean {
  const a = targetHostname.trim().toLowerCase().replace(/\.+$/, '').replace(/^www\./, '')
  const b = candidateHostname.trim().toLowerCase().replace(/\.+$/, '').replace(/^www\./, '')
  if (!a || !b) return false
  if (a === b || b.endsWith(`.${a}`) || a.endsWith(`.${b}`)) return true
  return extractRegistrableDomain(a) === extractRegistrableDomain(b)
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export async function fetchSafePublicUrl(
  rawUrl: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl: FetchLike = fetch,
  maxRedirects = 3,
): Promise<Response> {
  let currentUrl = assertSafePublicHttpUrl(rawUrl)
  let currentInit: RequestInit = { ...init, redirect: 'manual' }

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetchWithTimeout(currentUrl.toString(), currentInit, timeoutMs, fetchImpl)
    if (!REDIRECT_STATUSES.has(res.status)) {
      return res
    }
    const location = res.headers.get('location')
    if (!location) {
      return res
    }
    if (hop >= maxRedirects) {
      throw new CliExecutionError({
        code: 'TOO_MANY_REDIRECTS',
        category: 'network',
        reason: `Exceeded maximum of ${maxRedirects} redirects while fetching "${rawUrl}".`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
      })
    }
    const nextUrl = new URL(location, currentUrl)
    currentUrl = assertSafePublicHttpUrl(nextUrl.toString())
    if (res.status === 303 && currentInit.method && currentInit.method.toUpperCase() !== 'HEAD') {
      currentInit = { ...currentInit, method: 'GET', body: undefined, redirect: 'manual' }
    }
  }
  throw new CliExecutionError({
    code: 'TOO_MANY_REDIRECTS',
    category: 'network',
    reason: `Exceeded maximum of ${maxRedirects} redirects while fetching "${rawUrl}".`,
    exitCode: EXIT_CODES.EXECUTION_FAILED,
  })
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchImpl(url, {
      ...init,
      headers: {
        'user-agent': USER_AGENT,
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer)
  }
}

function slugifySeed(seed: string): string {
  return seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 24)
}

function hyphenSlug(seed: string): string {
  return seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
}

const DOMAIN_SEED_FILLER_WORDS = new Set([
  'free',
  'best',
  'online',
  'the',
  'for',
  'and',
  'with',
  'how',
  'to',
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
    if (filtered.length >= 2) coreWords = filtered.slice(0, 2)
    else if (filtered.length === 1) {
      const second = rawWords.find((w) => w !== filtered[0])
      coreWords = second ? [filtered[0], DOMAIN_WORD_SHORTENERS[second] ?? second] : filtered
    } else {
      coreWords = rawWords.slice(0, 2)
    }
  } else if (rawWords.length === 2) {
    coreWords = rawWords.slice(0, 2)
  }

  let primaryRoot = coreWords.join('')
  if (primaryRoot.length > 16 && coreWords.length >= 2) {
    const shortened = [coreWords[0], DOMAIN_WORD_SHORTENERS[coreWords[1]] ?? coreWords[1]].join('')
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

export interface SuggestResult {
  query: string
  expanded: boolean
  count: number
  suggestions: Array<{ keyword: string; source_query: string }>
  errors: string[]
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
  const rawQueries = expanded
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
  const ddgLocale = `${country.toLowerCase()}-${lang.toLowerCase()}`

  const results = await Promise.allSettled(
    queries.map(async (q) => {
      const url = `https://suggestqueries.google.com/complete/search?client=firefox&hl=${encodeURIComponent(lang)}&gl=${encodeURIComponent(country)}&q=${encodeURIComponent(q)}`
      let list: string[] = []
      let googleErr: Error | null = null
      try {
        const res = await fetchWithTimeout(url, {}, DEFAULT_TIMEOUT_MS, fetchImpl)
        if (!res.ok) throw new Error(`HTTP ${res.status} for "${q}"`)
        const data = (await res.json()) as unknown
        list = Array.isArray(data) && Array.isArray(data[1]) ? (data[1] as unknown[]).map(String) : []
      } catch (err) {
        googleErr = err instanceof Error ? err : new Error(String(err))
      }

      // Fallback to DuckDuckGo autocomplete when Google Suggest is empty or unreachable
      if (list.length === 0) {
        try {
          const ddgUrl = `https://duckduckgo.com/ac/?q=${encodeURIComponent(q)}&kl=${encodeURIComponent(ddgLocale)}&type=list`
          const ddgRes = await fetchWithTimeout(ddgUrl, {}, DEFAULT_TIMEOUT_MS, fetchImpl)
          if (ddgRes.ok) {
            const ddgData = (await ddgRes.json()) as unknown
            if (Array.isArray(ddgData) && Array.isArray(ddgData[1])) {
              list = (ddgData[1] as unknown[]).map(String)
            }
          }
        } catch {
          // keep original google error if present
        }
      }

      if (list.length === 0 && googleErr) throw googleErr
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
          ? requiredTokens.filter((t) => kwTokens.has(t) || kwLower.includes(t)).length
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

export interface PainSignal {
  source: 'hackernews' | 'github' | 'reddit'
  signal_kind?: 'user_pain' | 'supply_repo'
  title: string
  score: number
  comments: number
  url: string
  created_at?: string
  relevance_score?: number
  matched_snippet?: string
  matched_tokens?: string[]
}

export interface PainResult {
  query: string
  total: number
  filtered_irrelevant_count: number
  filtered_noise_count: number
  source_status: Record<string, string>
  signals: PainSignal[]
}

export const PAIN_SIGNAL_MAX_RAW_TITLE_CHARS = 300
export const PAIN_SIGNAL_MAX_DISPLAY_TITLE_CHARS = 180

export type PainSignalNoiseReason =
  | 'empty_title'
  | 'raw_title_too_long'
  | 'markdown_readme_dump'
  | 'url_wall'
  | 'zero_seed_token_overlap'

export interface PainSignalQualityResult {
  accepted: boolean
  reason?: PainSignalNoiseReason
  normalized_title: string
}

export function normalizePainSignalTitle(
  rawTitle: string,
  maxChars = PAIN_SIGNAL_MAX_DISPLAY_TITLE_CHARS,
): string {
  const collapsed = rawTitle.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  const slice = collapsed.slice(0, Math.max(1, maxChars - 1))
  const lastSpace = slice.lastIndexOf(' ')
  const cut = lastSpace >= Math.floor(maxChars * 0.5) ? slice.slice(0, lastSpace) : slice
  return `${cut.replace(/[,;:\-–—]+$/, '').trim()}…`
}

function detectPainSignalStructuralNoise(rawText: string): Exclude<PainSignalNoiseReason, 'zero_seed_token_overlap'> | null {
  const trimmed = rawText.trim()
  if (!trimmed) return 'empty_title'
  if (trimmed.length > PAIN_SIGNAL_MAX_RAW_TITLE_CHARS) return 'raw_title_too_long'

  // Multi-paragraph markdown README dump indicators
  const newlineCount = (trimmed.match(/\r?\n/g) ?? []).length
  if (newlineCount >= 2 || /\r?\n\s*\r?\n/.test(trimmed)) {
    return 'markdown_readme_dump'
  }
  if (
    /^\s*#{1,6}\s+\S/m.test(trimmed) ||
    /—\s*#{1,6}\s+\S/.test(trimmed) ||
    /(?:^|\s)#{2,6}\s+\S/.test(trimmed) ||
    /```/.test(trimmed) ||
    /(?:\[[^\]]{1,80}\]\(https?:\/\/[^)]+\)[\s\S]*?){2,}/.test(trimmed)
  ) {
    return 'markdown_readme_dump'
  }

  // URL walls (3+ URLs, or 2+ URLs dominating the title text)
  const urlMatches = trimmed.match(/(?:https?:\/\/|www\.)\S+/gi) ?? []
  if (urlMatches.length >= 3) {
    return 'url_wall'
  }
  if (urlMatches.length >= 2) {
    const urlChars = urlMatches.reduce((sum, u) => sum + u.length, 0)
    if (urlChars / trimmed.length >= 0.45) {
      return 'url_wall'
    }
  }

  return null
}

export function assessPainSignalQuality(
  signal: {
    source: 'hackernews' | 'github' | 'reddit' | string
    title: string
  },
  seedQuery: string,
): PainSignalQualityResult {
  const rawTitle = typeof signal.title === 'string' ? signal.title : ''
  const structuralReason = detectPainSignalStructuralNoise(rawTitle)
  if (structuralReason) {
    return {
      accepted: false,
      reason: structuralReason,
      normalized_title: normalizePainSignalTitle(rawTitle),
    }
  }

  const normalizedTitle = normalizePainSignalTitle(rawTitle)

  // Require at least one lexical seed token overlap for GitHub/generic/Reddit sources
  const checkLexicalOverlap = signal.source !== 'hackernews'
  if (checkLexicalOverlap) {
    const { rawTokens, meaningfulTokens } = tokenizeSeedForPain(seedQuery)
    const lexicalTokens = meaningfulTokens.length > 0 ? meaningfulTokens : rawTokens
    if (lexicalTokens.length > 0) {
      const titleTokens = buildTokenSet(normalizedTitle)
      const hasOverlap = lexicalTokens.some(
        (tok) => titleTokens.has(tok) || titleTokens.has(stemSimpleToken(tok)),
      )
      if (!hasOverlap) {
        return {
          accepted: false,
          reason: 'zero_seed_token_overlap',
          normalized_title: normalizedTitle,
        }
      }
    }
  }

  return {
    accepted: true,
    normalized_title: normalizedTitle,
  }
}

export function filterAndNormalizePainSignals(
  signals: readonly PainSignal[],
  seedQuery: string,
): { signals: PainSignal[]; filtered_noise_count: number } {
  const kept: PainSignal[] = []
  let filteredNoiseCount = 0
  for (const sig of signals) {
    const quality = assessPainSignalQuality(sig, seedQuery)
    if (!quality.accepted) {
      filteredNoiseCount++
      continue
    }
    kept.push({
      ...sig,
      title: quality.normalized_title,
    })
  }
  return { signals: kept, filtered_noise_count: filteredNoiseCount }
}

const PAIN_GENERIC_STOPWORDS = new Set([
  'error',
  'errors',
  'tool',
  'tools',
  'checker',
  'checkers',
  'check',
  'checks',
  'validator',
  'validators',
  'validate',
  'validation',
  'free',
  'online',
  'best',
  'how',
  'guide',
  'guides',
  'app',
  'apps',
  'site',
  'sites',
  'issue',
  'issues',
  'bug',
  'bugs',
  'fix',
  'fixes',
  'fixing',
  'help',
  'helper',
  'test',
  'tester',
  'testing',
  'generator',
  'builder',
  'maker',
  'analyzer',
  'analyser',
  'converter',
  'calculator',
  'formatter',
  'viewer',
  'editor',
  'finder',
  'tracker',
  'solver',
  'plugin',
  'software',
  'service',
  'platform',
  'system',
  'support',
  'problem',
  'problems',
  'fail',
  'fails',
  'failed',
  'failing',
  'failure',
  'warning',
  'warnings',
  'debug',
  'the',
  'for',
  'and',
  'with',
  'from',
  'into',
  'your',
  'that',
  'this',
  'are',
  'was',
  'were',
  'can',
  'not',
  'all',
  'new',
  'use',
  'using',
  'get',
  'make',
  'why',
  'what',
  'when',
  'where',
  'who',
])

const PAIN_AMBIGUOUS_SINGLE_TOKENS = new Set([
  'feed',
  'feeds',
  'product',
  'products',
  'catalog',
  'catalogs',
  'data',
  'file',
  'files',
  'code',
  'text',
  'list',
  'page',
  'pages',
  'link',
  'links',
  'form',
  'forms',
  'email',
  'image',
  'images',
  'video',
  'audio',
  'search',
  'query',
  'score',
  'price',
  'order',
  'store',
  'google',
  'api',
  'web',
  'server',
  'client',
  'user',
  'users',
  'account',
  'report',
  'reports',
  'table',
  'chart',
  'graph',
  'model',
  'agent',
  'prompt',
  'chat',
  'sync',
  'export',
  'import',
  'log',
  'logs',
  'status',
  'event',
  'events',
  'update',
  'updates',
  'config',
  'schema',
  'extractor',
  'extractors',
  'extract',
  'scraper',
  'scrapers',
  'scrape',
  'cleaner',
  'cleaners',
  'clean',
  'parser',
  'parsers',
  'parse',
  'scanner',
  'scanners',
  'scan',
])

function stemSimpleToken(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) {
    return `${token.slice(0, -3)}y`
  }
  if (token.length > 3 && /(?:sh|ch|x|z|s)es$/.test(token)) {
    return token.slice(0, -2)
  }
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) {
    return token.slice(0, -1)
  }
  return token
}

function buildTokenSet(text: string): Set<string> {
  const out = new Set<string>()
  for (const tok of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (tok.length < 2) continue
    out.add(tok)
    out.add(stemSimpleToken(tok))
  }
  return out
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function containsPhrase(text: string, phrase: string): boolean {
  const clean = phrase.trim().toLowerCase()
  if (!clean) return false
  const parts = clean.split(/\s+/).filter(Boolean).map(escapeRegExp)
  if (parts.length === 0) return false
  const pattern = parts.join('[\\s\\-_/]+')
  return new RegExp(`(?:^|[^a-z0-9])${pattern}(?:$|[^a-z0-9])`, 'i').test(text)
}

export function splitPainQueryOrClauses(query: string): string[] {
  const trimmed = query.trim()
  if (!trimmed) return []
  const rawParts = trimmed.split(/\s+OR\s+/)
  if (rawParts.length <= 1) return [trimmed]
  const clauses: string[] = []
  const seen = new Set<string>()
  for (const part of rawParts) {
    let clean = part.trim()
    while (clean.startsWith('(') && clean.endsWith(')') && clean.length >= 2) {
      clean = clean.slice(1, -1).trim()
    }
    if (
      ((clean.startsWith('"') && clean.endsWith('"')) ||
        (clean.startsWith("'") && clean.endsWith("'"))) &&
      clean.length >= 2
    ) {
      clean = clean.slice(1, -1).trim()
    }
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    clauses.push(clean)
  }
  return clauses.length > 0 ? clauses : [trimmed]
}

function formatGithubPainSearchQuery(query: string): string {
  const clauses = splitPainQueryOrClauses(query)
  if (clauses.length <= 1) return query
  return `(${clauses.map((c) => (/\s/.test(c) ? `"${c}"` : c)).join(' OR ')})`
}

export function tokenizeSeedForPain(seed: string): {
  normalizedPhrase: string
  rawTokens: string[]
  meaningfulTokens: string[]
} {
  const normalizedPhrase = seed
    .toLowerCase()
    .replace(/[^a-z0-9.+-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const rawTokens = Array.from(
    new Set((seed.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length >= 2)),
  )
  const meaningfulTokens = rawTokens.filter(
    (t) => t.length >= 3 && !PAIN_GENERIC_STOPWORDS.has(t),
  )
  return { normalizedPhrase, rawTokens, meaningfulTokens }
}

export interface GithubIssueCandidate {
  title: string
  body?: string | null
  labels?: ReadonlyArray<string | { name?: unknown }> | null
  repoSlug?: string | null
}

export interface GithubRepoCandidate {
  fullName: string
  description?: string | null
  topics?: ReadonlyArray<string> | null
}

export interface PainSignalCandidate {
  source: 'hackernews' | 'github' | 'reddit'
  title: string
  body?: string | null
  url?: string | null
  kind?: 'repo' | 'issue' | 'story' | 'comment' | 'post'
  repoSlug?: string | null
  labels?: ReadonlyArray<string | { name?: unknown }> | null
  topics?: ReadonlyArray<string> | null
}

export interface PainRelevanceAssessment {
  relevant: boolean
  relevance_score: number
  matched_meaningful_tokens: string[]
  matched_seed_tokens: string[]
  phrase_match: boolean
  reason: string
  matched_snippet?: string
}

const PAIN_PROXIMITY_WINDOW_CHARS = 160

const MEGA_LIST_REPO_PATTERNS: RegExp[] = [
  /(?:^|\/)awesome(?:[-_.].*)?$/i,
  /(?:^|\/)(?:[a-z0-9]+[-_.])*projects?[-_.]?lists?$/i,
  /(?:^|\/)(?:major|minor|mini|student|college|beginner|final[-_.]?year)[-_.]?projects?(?:[-_.].*)?$/i,
  /(?:^|\/)(?:free-programming-books|public-apis|build-your-own-x|developer-roadmap|coding-interview-university|system-design-primer|project-based-learning|every-programmer-should-know|the-art-of-command-line|papers-we-love|tech-interview-handbook|best-websites-a-programmer-should-visit|awesome-public-datasets)(?:$|[-_.])/i,
  /(?:^|\/)(?:curated|resource|resources|tools|links|bookmarks?|reading|study|project[-_.]?ideas?)(?:[-_.][a-z0-9]+)?[-_.]?lists?$/i,
]

const MEGA_LIST_TEXT_PATTERNS: RegExp[] = [
  /\b(?:curated\s+list\s+of|awesome\s+list\s+of|major\s+project\s+list|student\s+project\s+list|list\s+of\s+(?:major|minor|mini|student|final[- ]year|programming|open[- ]source)\s+projects|project\s+ideas?\s+list|mega[- ]?list\s+of)\b/i,
]

const ECOMMERCE_FEED_SEED_ANCHORS = new Set([
  'product',
  'products',
  'shopping',
  'catalog',
  'catalogs',
  'merchant',
  'gmc',
  'shopify',
  'woocommerce',
  'ecommerce',
  'sku',
  'gtin',
  'retail',
  'inventory',
  'store',
  'marketplace',
])

const NON_ECOMMERCE_FEED_SEED_MARKERS = new Set([
  'podcast',
  'podcasts',
  'rss',
  'atom',
  'news',
  'blog',
  'mcp',
  'llm',
  'llms',
  'social',
  'activitypub',
  'mastodon',
  'syndication',
])

const OFF_DOMAIN_FEED_COLLISION_PATTERN =
  /\b(?:podcast|podcasts|podcatcher|episode|episodes|opml|rss|atom\s+feed|syndication|rss\s+reader|feed\s+reader|news\s+reader|news\s+feed|blog\s+feed|tech\s+feeds?|feed\s+aggregator|news\s+aggregator|hacker\s+news|hacker[-_\s]+feeds?|feeds?[-_\s]+cli|substack|newsletter\s+feed|apple\s+podcasts?|spotify\s+podcasts?|itunes|mcp|model\s+context\s+protocol|memory\s+server|issue\s+memory|agent\s+memory|coding\s+assistant|code\s+assistant|ai\s+coding|llm|llms|langchain|langgraph|langwatch|openai|anthropic|claude|rag|embeddings?|vector\s+db|vector\s+store|trace\s+feed|telemetry\s+feed|observability)\b/i

const ECOMMERCE_FEED_CONTEXT_PATTERN =
  /\b(?:ecommerce|e-commerce|shopify|woocommerce|magento|prestashop|bigcommerce|opencart|shopware|merchant\s+center|google\s+merchant|google\s+shopping|shopping\s+feed|product\s+feed|product\s+catalog|gmc|gtin|mpn|sku|skus|ean|upc|google[-_ ]listings|google[-_ ]channel|meta\s+catalog|facebook\s+catalog|tiktok\s+shop|amazon\s+feed|seller\s+central|storefront|checkout|merchant\s+disapproval|sale_price|g:(?:gtin|price|id|mpn|availability|brand))\b/i

export function isMegaListOrDirectoryRepo(
  repoSlug?: string | null,
  titleOrDescription?: string | null,
): boolean {
  const slug = (repoSlug ?? '').trim().toLowerCase()
  if (slug && MEGA_LIST_REPO_PATTERNS.some((re) => re.test(slug))) {
    return true
  }
  const text = (titleOrDescription ?? '').trim().toLowerCase()
  if (text && MEGA_LIST_TEXT_PATTERNS.some((re) => re.test(text))) {
    return true
  }
  return false
}

function isEcommerceFeedSeed(query: string): boolean {
  const tokens = buildTokenSet(query)
  if (!tokens.has('feed')) return false
  for (const nonEcom of NON_ECOMMERCE_FEED_SEED_MARKERS) {
    if (tokens.has(nonEcom)) return false
  }
  for (const anchor of ECOMMERCE_FEED_SEED_ANCHORS) {
    if (tokens.has(anchor)) return true
  }
  return false
}

function hasTokenProximityCooccurrence(
  text: string,
  tokens: string[],
  maxWindowChars = PAIN_PROXIMITY_WINDOW_CHARS,
  requiredAnchorTokens?: string[],
): boolean {
  if (!text || tokens.length < 2) return false
  const uniqueTokens = Array.from(new Set(tokens.map((t) => t.toLowerCase())))
  if (uniqueTokens.length < 2) return false

  const anchorSet = new Set(
    (requiredAnchorTokens ?? []).flatMap((t) => {
      const low = t.toLowerCase()
      return [low, stemSimpleToken(low)]
    }),
  )
  const targetMap = new Map<string, number>()
  uniqueTokens.forEach((tok, idx) => {
    targetMap.set(tok, idx)
    targetMap.set(stemSimpleToken(tok), idx)
  })

  const occurrences: Array<{ start: number; end: number; tokenIdx: number; isAnchor: boolean }> = []
  for (const m of text.toLowerCase().matchAll(/[a-z0-9]+/g)) {
    const word = m[0]
    if (word.length < 2) continue
    const stemmed = stemSimpleToken(word)
    const idx = targetMap.get(word) ?? targetMap.get(stemmed)
    if (idx === undefined) continue
    const start = m.index ?? 0
    occurrences.push({
      start,
      end: start + word.length,
      tokenIdx: idx,
      isAnchor: anchorSet.size === 0 || anchorSet.has(word) || anchorSet.has(stemmed),
    })
  }

  for (let i = 0; i < occurrences.length; i++) {
    const a = occurrences[i]
    for (let j = i + 1; j < occurrences.length; j++) {
      const b = occurrences[j]
      if (b.start - a.end > maxWindowChars) break
      if (b.tokenIdx !== a.tokenIdx && (anchorSet.size === 0 || a.isAnchor || b.isAnchor)) {
        return true
      }
    }
  }
  return false
}

function stripHtmlForPain(raw: string): string {
  if (!raw) return ''
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function truncateSnippet(raw: string, maxLen = 140): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  const slice = clean.slice(0, maxLen - 1)
  const lastSpace = slice.lastIndexOf(' ')
  const cut = lastSpace >= Math.floor(maxLen * 0.5) ? slice.slice(0, lastSpace) : slice
  return `${cut.replace(/[,;:\-–—]+$/, '').trim()}…`
}

function extractMatchedSnippet(opts: {
  title: string
  body?: string
  matchedTokens: string[]
  normalizedPhrase: string
}): string | undefined {
  const cleanTitle = opts.title.replace(/\s+/g, ' ').trim()
  const cleanBody = (opts.body ?? '').replace(/\s+/g, ' ').trim()
  const tokens = Array.from(new Set(opts.matchedTokens.map((t) => t.toLowerCase()).filter(Boolean)))
  if (!cleanTitle && !cleanBody) return undefined

  const titleSet = buildTokenSet(cleanTitle)
  const hasTok = (tok: string, set: Set<string>) => set.has(tok) || set.has(stemSimpleToken(tok))
  const titleMatches = tokens.filter((t) => hasTok(t, titleSet))

  // Prefer the title directly when it already carries the full phrase or all/2+ matched tokens (or no body exists)
  if (
    cleanTitle &&
    (!cleanBody ||
      (opts.normalizedPhrase.length >= 4 && containsPhrase(cleanTitle, opts.normalizedPhrase)) ||
      titleMatches.length >= Math.min(2, Math.max(1, tokens.length)))
  ) {
    return truncateSnippet(cleanTitle, 140)
  }

  // Otherwise extract a tight window from body around the phrase or matched token(s)
  if (cleanBody) {
    const bodyLower = cleanBody.toLowerCase()
    let anchorIdx = -1
    if (opts.normalizedPhrase.length >= 4) {
      anchorIdx = bodyLower.indexOf(opts.normalizedPhrase)
    }
    if (anchorIdx < 0) {
      for (const tok of tokens) {
        const re = new RegExp(`\\b${escapeRegExp(tok)}`, 'i')
        const m = re.exec(cleanBody)
        if (m && (anchorIdx < 0 || m.index < anchorIdx)) {
          anchorIdx = m.index
        }
      }
    }
    if (anchorIdx >= 0) {
      const windowStart = Math.max(0, anchorIdx - 45)
      const windowEnd = Math.min(cleanBody.length, windowStart + 140)
      let rawWin = cleanBody.slice(windowStart, windowEnd)
      if (windowStart > 0) {
        const firstSpace = rawWin.indexOf(' ')
        if (firstSpace > 0 && firstSpace < 20) rawWin = rawWin.slice(firstSpace + 1)
        rawWin = `…${rawWin.trim()}`
      }
      if (windowEnd < cleanBody.length) {
        rawWin = truncateSnippet(rawWin, 140)
      }
      return rawWin.trim()
    }
  }

  return cleanTitle ? truncateSnippet(cleanTitle, 140) : truncateSnippet(cleanBody, 140)
}

function extractGithubSlugFromUrl(url?: string | null): string {
  if (!url) return ''
  const match = /github\.com\/([^/]+\/[^/?#]+)/i.exec(url)
  return match?.[1] ?? ''
}

export function evaluatePainSignalRelevance(
  query: string,
  candidate: PainSignalCandidate,
): PainRelevanceAssessment {
  const clauses = splitPainQueryOrClauses(query)
  if (clauses.length > 1) {
    let best: PainRelevanceAssessment | null = null
    for (const clause of clauses) {
      const assessment = evaluateSingleClausePainSignalRelevance(clause, candidate)
      if (!best) {
        best = assessment
        continue
      }
      if (assessment.relevant !== best.relevant) {
        if (assessment.relevant) best = assessment
        continue
      }
      if (assessment.relevance_score !== best.relevance_score) {
        if (assessment.relevance_score > best.relevance_score) best = assessment
        continue
      }
      if (assessment.phrase_match !== best.phrase_match) {
        if (assessment.phrase_match) best = assessment
        continue
      }
      if (assessment.matched_meaningful_tokens.length > best.matched_meaningful_tokens.length) {
        best = assessment
      }
    }
    if (best) return best
  }
  return evaluateSingleClausePainSignalRelevance(query, candidate)
}

function evaluateSingleClausePainSignalRelevance(
  query: string,
  candidate: PainSignalCandidate,
): PainRelevanceAssessment {
  const kind =
    candidate.kind ??
    (candidate.source === 'github'
      ? 'issue'
      : candidate.source === 'hackernews'
        ? 'story'
        : 'post')
  const { normalizedPhrase, rawTokens, meaningfulTokens } = tokenizeSeedForPain(query)
  const repoSlug = (candidate.repoSlug ?? extractGithubSlugFromUrl(candidate.url)).trim()

  if (
    isMegaListOrDirectoryRepo(repoSlug, candidate.title) ||
    (kind === 'repo' && isMegaListOrDirectoryRepo(repoSlug, candidate.body))
  ) {
    return {
      relevant: false,
      relevance_score: 0,
      matched_meaningful_tokens: [],
      matched_seed_tokens: [],
      phrase_match: false,
      reason: 'mega_list_or_directory_repo',
    }
  }

  const hasToken = (tok: string, set: Set<string>) => set.has(tok) || set.has(stemSimpleToken(tok))
  const specificSeedTokens = meaningfulTokens.filter((t) => !PAIN_AMBIGUOUS_SINGLE_TOKENS.has(t))

  if (kind === 'repo') {
    const topics = Array.isArray(candidate.topics) ? candidate.topics.filter(Boolean) : []
    const repoName = repoSlug || candidate.title || ''
    const description = typeof candidate.body === 'string' ? candidate.body : ''
    const repoNameText = repoName.toLowerCase()
    const primaryText = [repoName, description, ...topics].join(' ').toLowerCase()
    const repoNameSet = buildTokenSet(repoNameText)
    const primarySet = buildTokenSet(primaryText)

    const matchedMeaningful = meaningfulTokens.filter((t) => hasToken(t, primarySet))
    const matchedRaw = rawTokens.filter((t) => hasToken(t, primarySet))
    const fullPhrase = normalizedPhrase.length >= 4 && containsPhrase(primaryText, normalizedPhrase)

    if (
      isEcommerceFeedSeed(query) &&
      OFF_DOMAIN_FEED_COLLISION_PATTERN.test(primaryText) &&
      !ECOMMERCE_FEED_CONTEXT_PATTERN.test(primaryText)
    ) {
      return {
        relevant: false,
        relevance_score: 0,
        matched_meaningful_tokens: matchedMeaningful,
        matched_seed_tokens: matchedRaw,
        phrase_match: false,
        reason: 'off_domain_feed_collision',
      }
    }

    const matchedSpecific = specificSeedTokens.filter((t) => hasToken(t, primarySet))
    let relevant = false
    let reason = 'insufficient_domain_token_overlap'

    if (meaningfulTokens.length >= 2) {
      if (specificSeedTokens.length > 0 && matchedSpecific.length === 0) {
        reason = 'missing_specific_domain_anchor'
      } else if (fullPhrase) {
        relevant = true
        reason = 'full_seed_phrase_match'
      } else if (matchedMeaningful.length >= 2) {
        relevant = true
        reason = 'multi_meaningful_primary_match'
      } else if (
        meaningfulTokens.length === 2 &&
        matchedMeaningful.length === 1 &&
        !PAIN_AMBIGUOUS_SINGLE_TOKENS.has(matchedMeaningful[0]) &&
        hasToken(matchedMeaningful[0], repoNameSet) &&
        meaningfulTokens.some((t) => t !== matchedMeaningful[0] && PAIN_AMBIGUOUS_SINGLE_TOKENS.has(t))
      ) {
        relevant = true
        reason = 'specific_repo_name_anchor_match'
      } else {
        reason = 'single_or_generic_token_only'
      }
    } else if (meaningfulTokens.length === 1) {
      const tok = meaningfulTokens[0]
      const isSpecificDomainToken = tok.length >= 4 && !PAIN_AMBIGUOUS_SINGLE_TOKENS.has(tok)
      if (fullPhrase) {
        relevant = true
        reason = 'full_seed_phrase_match'
      } else if (isSpecificDomainToken && hasToken(tok, primarySet)) {
        relevant = true
        reason = 'specific_single_domain_token_match'
      } else {
        reason = 'ambiguous_generic_token_only'
      }
    } else if (fullPhrase) {
      relevant = true
      reason = 'full_seed_phrase_match'
    }

    const denom = Math.max(1, meaningfulTokens.length)
    let relevanceScore = Math.round((matchedMeaningful.length / denom) * 65)
    if (fullPhrase) relevanceScore += 25
    if (rawTokens.length >= 2 && matchedRaw.length === rawTokens.length) relevanceScore += 10
    relevanceScore = Math.max(0, Math.min(100, relevanceScore))

    const snippet = relevant
      ? extractMatchedSnippet({
          title: description ? `${repoName} — ${description}` : repoName,
          matchedTokens: matchedMeaningful.length > 0 ? matchedMeaningful : matchedRaw,
          normalizedPhrase,
        })
      : undefined

    return {
      relevant,
      relevance_score: relevant ? Math.max(1, relevanceScore) : 0,
      matched_meaningful_tokens: matchedMeaningful,
      matched_seed_tokens: matchedRaw,
      phrase_match: fullPhrase,
      reason,
      ...(snippet ? { matched_snippet: snippet } : {}),
    }
  }

  const labelNames = Array.isArray(candidate.labels)
    ? candidate.labels
        .map((l) => (typeof l === 'string' ? l : l && typeof l.name === 'string' ? l.name : ''))
        .filter(Boolean)
    : []

  const rawTitle = (candidate.title ?? '').trim()
  const rawBody = typeof candidate.body === 'string' ? candidate.body.slice(0, 4000) : ''
  const titleText = rawTitle.toLowerCase()
  const primaryText =
    candidate.source === 'github'
      ? [rawTitle, repoSlug, ...labelNames].join(' ').toLowerCase()
      : rawTitle.toLowerCase()
  const bodyText = rawBody.toLowerCase()
  const urlSlugText = (candidate.url ?? '').toLowerCase()
  const combinedText = `${primaryText} ${bodyText}`.trim()
  const collisionCheckText = `${combinedText} ${urlSlugText}`.trim()

  const primarySet = buildTokenSet(primaryText)
  const combinedSet = buildTokenSet(combinedText)

  const matchedMeaningfulPrimary = meaningfulTokens.filter((t) => hasToken(t, primarySet))
  const matchedMeaningfulAll = meaningfulTokens.filter((t) => hasToken(t, combinedSet))
  const matchedRawPrimary = rawTokens.filter((t) => hasToken(t, primarySet))
  const matchedRawAll = rawTokens.filter((t) => hasToken(t, combinedSet))

  if (
    isEcommerceFeedSeed(query) &&
    OFF_DOMAIN_FEED_COLLISION_PATTERN.test(collisionCheckText) &&
    !ECOMMERCE_FEED_CONTEXT_PATTERN.test(combinedText)
  ) {
    return {
      relevant: false,
      relevance_score: 0,
      matched_meaningful_tokens: matchedMeaningfulAll,
      matched_seed_tokens: matchedRawAll,
      phrase_match: false,
      reason: 'off_domain_feed_collision',
    }
  }

  const fullPhrasePrimary =
    normalizedPhrase.length >= 4 && containsPhrase(primaryText, normalizedPhrase)
  const fullPhraseBody =
    normalizedPhrase.length >= 4 && containsPhrase(bodyText, normalizedPhrase)
  const fullPhraseAll = fullPhrasePrimary || fullPhraseBody

  let meaningfulPairPrimary = false
  let meaningfulPairBody = false
  for (let i = 0; i < meaningfulTokens.length - 1; i++) {
    const pair = `${meaningfulTokens[i]} ${meaningfulTokens[i + 1]}`
    if (!meaningfulPairPrimary && containsPhrase(primaryText, pair)) {
      meaningfulPairPrimary = true
    }
    if (!meaningfulPairBody && containsPhrase(bodyText, pair)) {
      meaningfulPairBody = true
    }
  }
  const titleAndOpeningBody = `${titleText} ${bodyText.slice(0, 220)}`.trim()
  const bodyProximityMeaningful =
    matchedMeaningfulAll.length >= 2 &&
    (hasTokenProximityCooccurrence(bodyText, matchedMeaningfulAll, PAIN_PROXIMITY_WINDOW_CHARS) ||
      hasTokenProximityCooccurrence(
        titleAndOpeningBody,
        matchedMeaningfulAll,
        PAIN_PROXIMITY_WINDOW_CHARS,
      ))

  const matchedSpecificPrimary = specificSeedTokens.filter((t) => hasToken(t, primarySet))
  const matchedSpecificAll = specificSeedTokens.filter((t) => hasToken(t, combinedSet))

  let relevant = false
  let reason = 'insufficient_domain_token_overlap'

  if (meaningfulTokens.length >= 2) {
    if (matchedMeaningfulPrimary.length === 0) {
      reason = 'no_primary_domain_anchor'
    } else if (specificSeedTokens.length > 0 && matchedSpecificAll.length === 0) {
      reason = 'missing_specific_domain_anchor'
    } else if (specificSeedTokens.length > 0 && matchedSpecificPrimary.length === 0) {
      const specificInProximity =
        hasTokenProximityCooccurrence(
          bodyText,
          matchedMeaningfulAll,
          PAIN_PROXIMITY_WINDOW_CHARS,
          matchedSpecificAll,
        ) ||
        hasTokenProximityCooccurrence(
          titleAndOpeningBody,
          matchedMeaningfulAll,
          PAIN_PROXIMITY_WINDOW_CHARS,
          matchedSpecificAll,
        )
      if (specificInProximity) {
        relevant = true
        reason = fullPhraseAll ? 'full_seed_phrase_match' : 'multi_meaningful_combined_match'
      } else {
        reason = 'body_tokens_too_distant'
      }
    } else if (fullPhrasePrimary) {
      relevant = true
      reason = 'full_seed_phrase_match'
    } else if (matchedMeaningfulPrimary.length >= 2) {
      relevant = true
      reason = 'multi_meaningful_primary_match'
    } else if (matchedMeaningfulAll.length >= 2 && matchedMeaningfulPrimary.length >= 1) {
      if (
        fullPhraseBody ||
        meaningfulPairBody ||
        (specificSeedTokens.length > 0 && bodyProximityMeaningful)
      ) {
        relevant = true
        reason = fullPhraseBody ? 'full_seed_phrase_match' : 'multi_meaningful_combined_match'
      } else {
        reason = 'body_tokens_too_distant'
      }
    } else {
      reason = 'single_or_generic_token_only'
    }
  } else if (meaningfulTokens.length === 1) {
    const tok = meaningfulTokens[0]
    const isSpecificDomainToken = tok.length >= 4 && !PAIN_AMBIGUOUS_SINGLE_TOKENS.has(tok)
    if (fullPhrasePrimary) {
      relevant = true
      reason = 'full_seed_phrase_match'
    } else if (!hasToken(tok, primarySet)) {
      reason = 'no_primary_domain_anchor'
    } else if (isSpecificDomainToken) {
      if (rawTokens.length === 1 || candidate.source === 'hackernews') {
        relevant = true
        reason = 'specific_single_domain_token_match'
      } else if (
        matchedRawPrimary.length >= 2 ||
        fullPhraseBody ||
        hasTokenProximityCooccurrence(bodyText, matchedRawAll, PAIN_PROXIMITY_WINDOW_CHARS) ||
        hasTokenProximityCooccurrence(titleAndOpeningBody, matchedRawAll, PAIN_PROXIMITY_WINDOW_CHARS)
      ) {
        relevant = true
        reason = fullPhraseBody ? 'full_seed_phrase_match' : 'specific_domain_token_plus_seed_token'
      } else {
        reason = matchedRawAll.length < 2 ? 'missing_secondary_seed_token' : 'body_tokens_too_distant'
      }
    } else {
      reason = 'ambiguous_generic_token_only'
    }
  } else if (fullPhrasePrimary) {
    relevant = true
    reason = 'full_seed_phrase_match'
  }

  const denom = Math.max(1, meaningfulTokens.length)
  const primaryRatio = matchedMeaningfulPrimary.length / denom
  const bodyOnlyCount = Math.max(0, matchedMeaningfulAll.length - matchedMeaningfulPrimary.length)
  const bodyRatio = bodyOnlyCount / denom
  let relevanceScore = Math.round(primaryRatio * 60 + bodyRatio * 20)
  if (fullPhrasePrimary) relevanceScore += 25
  else if (fullPhraseBody) relevanceScore += 15
  else if (meaningfulPairPrimary) relevanceScore += 15
  else if (meaningfulPairBody) relevanceScore += 8
  if (rawTokens.length >= 2 && matchedRawAll.length === rawTokens.length) {
    relevanceScore += 10
  }
  relevanceScore = Math.max(0, Math.min(100, relevanceScore))

  const snippet = relevant
    ? extractMatchedSnippet({
        title: rawTitle,
        body: rawBody,
        matchedTokens: matchedMeaningfulAll.length > 0 ? matchedMeaningfulAll : matchedRawAll,
        normalizedPhrase,
      })
    : undefined

  return {
    relevant,
    relevance_score: relevant ? Math.max(1, relevanceScore) : relevanceScore,
    matched_meaningful_tokens: matchedMeaningfulAll,
    matched_seed_tokens: matchedRawAll,
    phrase_match: fullPhraseAll,
    reason,
    ...(snippet ? { matched_snippet: snippet } : {}),
  }
}

export function evaluateGithubRepoRelevance(
  query: string,
  candidate: GithubRepoCandidate,
): PainRelevanceAssessment {
  return evaluatePainSignalRelevance(query, {
    source: 'github',
    kind: 'repo',
    title: candidate.fullName,
    repoSlug: candidate.fullName,
    body: candidate.description,
    topics: candidate.topics,
  })
}

export function evaluateGithubIssueRelevance(
  query: string,
  candidate: GithubIssueCandidate,
): PainRelevanceAssessment {
  return evaluatePainSignalRelevance(query, {
    source: 'github',
    kind: 'issue',
    title: candidate.title,
    body: candidate.body,
    labels: candidate.labels,
    repoSlug: candidate.repoSlug,
  })
}

function resolveOptionalGithubToken(allowHostConfigFallback: boolean): string | undefined {
  const envTok = (process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN)?.trim()
  if (envTok) return envTok
  if (!allowHostConfigFallback) return undefined
  const ghHostsPath = join(resolveHomeDir(), '.config', 'gh', 'hosts.yml')
  if (!existsSync(ghHostsPath)) return undefined
  try {
    const raw = readFileSync(ghHostsPath, 'utf8')
    const match = /^\s*oauth_token:\s*([^\s#]+)/m.exec(raw)
    const tok = match?.[1]?.replace(/^["']|["']$/g, '').trim()
    return tok || undefined
  } catch {
    return undefined
  }
}

async function resolveOptionalRedditAccessToken(
  fetchImpl: FetchLike,
): Promise<string | undefined> {
  const envTok = process.env.REDDIT_ACCESS_TOKEN?.trim()
  if (envTok) return envTok
  const vault = await resolveVaultCredentials({
    keys: ['reddit_access_token'],
    env: 'production',
    fetchImpl: fetchImpl as typeof fetch,
  }).catch(() => null)
  const vaultTok =
    vault?.credentials?.reddit_access_token?.payload?.value?.trim() ||
    vault?.env_vars?.REDDIT_ACCESS_TOKEN?.trim()
  return vaultTok || undefined
}

function parseRedditSubmissionsPayload(json: unknown): PainSignal[] {
  if (!json || typeof json !== 'object') return []
  const rec = json as Record<string, unknown>
  let rawPosts: Array<Record<string, unknown>> = []
  if (Array.isArray(rec.data)) {
    rawPosts = rec.data.filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object'))
  } else if (rec.data && typeof rec.data === 'object') {
    const children = (rec.data as { children?: Array<{ data?: Record<string, unknown> }> }).children
    if (Array.isArray(children)) {
      rawPosts = children
        .map((c) => c?.data)
        .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object'))
    }
  }

  return rawPosts.map((d): PainSignal => {
    const sub = String(d.subreddit ?? 'all')
    const rawPermalink = typeof d.permalink === 'string' ? d.permalink : ''
    let url = 'https://www.reddit.com'
    if (rawPermalink.startsWith('http://') || rawPermalink.startsWith('https://')) {
      url = rawPermalink
    } else if (rawPermalink.startsWith('/')) {
      url = `https://www.reddit.com${rawPermalink}`
    } else if (typeof d.full_link === 'string' && /^https?:\/\//.test(d.full_link)) {
      url = d.full_link
    } else if (d.id) {
      url = `https://www.reddit.com/r/${sub}/comments/${String(d.id)}/`
    }
    return {
      source: 'reddit',
      title: decodeHtmlEntities(`[r/${sub}] ${String(d.title ?? '')}`).trim(),
      score: Number(d.score ?? 0),
      comments: Number(d.num_comments ?? 0),
      url,
      created_at:
        typeof d.created_utc === 'number'
          ? new Date(d.created_utc * 1000).toISOString()
          : undefined,
    }
  })
}

export async function runPainMining(
  query: string,
  opts?: { limit?: number; timeoutMs?: number; fetchImpl?: FetchLike },
): Promise<PainResult> {
  const limit = Math.max(1, Math.min(20, opts?.limit ?? 8))
  const timeoutMs =
    typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.max(1, Math.round(opts.timeoutMs))
      : DEFAULT_PAIN_TIMEOUT_MS
  const usingDefaultFetch = opts?.fetchImpl === undefined
  const fetchImpl = opts?.fetchImpl ?? fetch
  const signals: PainSignal[] = []
  const sourceStatus: Record<string, string> = {}

  const [hnRes, ghRes, redditRes] = await Promise.allSettled([
    (async (): Promise<{
      signals: PainSignal[]
      filteredIrrelevantCount: number
      filteredNoiseCount: number
    }> => {
      const hnFetchLimit = Math.min(20, Math.max(limit * 2, 10))
      const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=(story,ask_hn,show_hn)&hitsPerPage=${hnFetchLimit}`
      const res = await fetchWithTimeout(url, {}, timeoutMs, fetchImpl)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = (await res.json()) as { hits?: Array<Record<string, unknown>> }
      const hits = Array.isArray(json.hits) ? json.hits : []
      let filteredIrrelevantCount = 0
      let filteredNoiseCount = 0
      const kept: PainSignal[] = []
      for (const h of hits) {
        const rawTitle = decodeHtmlEntities(String(h.title ?? h.story_title ?? '')).trim()
        if (!rawTitle) continue
        if (detectPainSignalStructuralNoise(rawTitle)) {
          filteredNoiseCount++
          continue
        }
        const title = normalizePainSignalTitle(rawTitle)
        const rawBody =
          typeof h.story_text === 'string'
            ? h.story_text
            : typeof h.comment_text === 'string'
              ? h.comment_text
              : ''
        const storyText = stripHtmlForPain(rawBody)
        const itemUrl = h.url
          ? String(h.url)
          : `https://news.ycombinator.com/item?id=${String(h.objectID ?? '')}`
        const relevance = evaluatePainSignalRelevance(query, {
          source: 'hackernews',
          kind: 'story',
          title,
          body: storyText,
          url: itemUrl,
        })
        if (!relevance.relevant) {
          filteredIrrelevantCount++
          continue
        }
        const matchedTokens =
          relevance.matched_meaningful_tokens.length > 0
            ? relevance.matched_meaningful_tokens
            : relevance.matched_seed_tokens
        kept.push({
          source: 'hackernews',
          title,
          score: Number(h.points ?? 0),
          comments: Number(h.num_comments ?? 0),
          url: itemUrl,
          created_at: h.created_at ? String(h.created_at) : undefined,
          relevance_score: relevance.relevance_score,
          ...(relevance.matched_snippet ? { matched_snippet: relevance.matched_snippet } : {}),
          ...(matchedTokens.length > 0 ? { matched_tokens: matchedTokens } : {}),
        })
      }
      return { signals: kept.slice(0, limit), filteredIrrelevantCount, filteredNoiseCount }
    })(),
    (async (): Promise<{
      signals: PainSignal[]
      filteredIrrelevantCount: number
      filteredNoiseCount: number
    }> => {
      const ghToken = resolveOptionalGithubToken(usingDefaultFetch)
      const ghHeaders: Record<string, string> = { accept: 'application/vnd.github+json' }
      if (ghToken) ghHeaders.authorization = `Bearer ${ghToken}`

      const issueLimit = Math.max(1, Math.ceil(limit / 2))
      const issueFetchLimit = Math.min(20, Math.max(issueLimit * 3, 10))
      const repoFetchLimit = Math.min(20, Math.max(limit * 2, 10))
      const ghSearchQuery = formatGithubPainSearchQuery(query)
      const reposUrl = `https://api.github.com/search/repositories?q=${encodeURIComponent(ghSearchQuery)}+in:name,description&sort=stars&per_page=${repoFetchLimit}`
      const issuesUrl = `https://api.github.com/search/issues?q=${encodeURIComponent(ghSearchQuery)}+is:issue+in:title,body&per_page=${issueFetchLimit}`

      const [reposSettled, issuesSettled] = await Promise.allSettled([
        (async (): Promise<{
          kept: PainSignal[]
          filteredIrrelevantCount: number
          filteredNoiseCount: number
        }> => {
          const res = await fetchWithTimeout(reposUrl, { headers: ghHeaders }, timeoutMs, fetchImpl)
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const json = (await res.json()) as { items?: Array<Record<string, unknown>> }
          const items = Array.isArray(json.items) ? json.items : []
          let filteredIrrelevantCount = 0
          let filteredNoiseCount = 0
          const kept: PainSignal[] = []
          for (const r of items) {
            if (typeof r.full_name !== 'string' || r.full_name.length === 0) continue
            const description = typeof r.description === 'string' ? r.description : ''
            const assembledRawTitle = `${String(r.full_name)}${description ? ` — ${description}` : ''}`
            if (detectPainSignalStructuralNoise(assembledRawTitle)) {
              filteredNoiseCount++
              continue
            }
            const topics = Array.isArray(r.topics)
              ? r.topics.filter((t): t is string => typeof t === 'string')
              : []
            const relevance = evaluateGithubRepoRelevance(query, {
              fullName: r.full_name,
              description,
              topics,
            })
            if (!relevance.relevant) {
              filteredIrrelevantCount++
              continue
            }
            const quality = assessPainSignalQuality(
              { source: 'github', title: assembledRawTitle },
              query,
            )
            if (!quality.accepted) {
              filteredNoiseCount++
              continue
            }
            const matchedTokens =
              relevance.matched_meaningful_tokens.length > 0
                ? relevance.matched_meaningful_tokens
                : relevance.matched_seed_tokens
            kept.push({
              source: 'github',
              signal_kind: 'supply_repo',
              title: quality.normalized_title,
              score: Number(r.stargazers_count ?? 0),
              comments: Number(r.open_issues_count ?? 0),
              url: String(r.html_url ?? ''),
              relevance_score: relevance.relevance_score,
              ...(relevance.matched_snippet ? { matched_snippet: relevance.matched_snippet } : {}),
              ...(matchedTokens.length > 0 ? { matched_tokens: matchedTokens } : {}),
              created_at: r.updated_at ? String(r.updated_at) : undefined,
            })
          }
          return { kept: kept.slice(0, limit), filteredIrrelevantCount, filteredNoiseCount }
        })(),
        (async (): Promise<{
          kept: PainSignal[]
          filteredIrrelevantCount: number
          filteredNoiseCount: number
        }> => {
          const res = await fetchWithTimeout(issuesUrl, { headers: ghHeaders }, timeoutMs, fetchImpl)
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const json = (await res.json()) as { items?: Array<Record<string, unknown>> }
          const items = Array.isArray(json.items) ? json.items : []
          const candidates = items.filter(
            (item) =>
              typeof item.title === 'string' &&
              item.title.trim().length > 0 &&
              !item.pull_request &&
              !item.full_name,
          )

          let filteredIrrelevantCount = 0
          let filteredNoiseCount = 0
          const relevantIssues: PainSignal[] = []
          for (const item of candidates) {
            const repoApiUrl = typeof item.repository_url === 'string' ? item.repository_url : ''
            const htmlUrl = typeof item.html_url === 'string' ? item.html_url : ''
            const repoFromApi = /\/repos\/([^/]+\/[^/]+)$/.exec(repoApiUrl)?.[1]
            const repoFromHtml = /github\.com\/([^/]+\/[^/]+)\/issues\//.exec(htmlUrl)?.[1]
            const repoSlug = repoFromApi ?? repoFromHtml ?? ''
            const decodedTitle = decodeHtmlEntities(String(item.title).trim())
            const assembledRawTitle = `[issue] ${repoSlug ? `${repoSlug}: ` : ''}${decodedTitle}`
            if (detectPainSignalStructuralNoise(decodedTitle) || detectPainSignalStructuralNoise(assembledRawTitle)) {
              filteredNoiseCount++
              continue
            }
            const body = typeof item.body === 'string' ? item.body : ''
            const labels = Array.isArray(item.labels)
              ? (item.labels as ReadonlyArray<string | { name?: unknown }>)
              : []

            const relevance = evaluateGithubIssueRelevance(query, {
              title: decodedTitle,
              body,
              labels,
              repoSlug,
            })
            if (!relevance.relevant) {
              filteredIrrelevantCount++
              continue
            }

            const quality = assessPainSignalQuality(
              { source: 'github', title: assembledRawTitle },
              query,
            )
            if (!quality.accepted) {
              filteredNoiseCount++
              continue
            }

            const reactions =
              item.reactions && typeof item.reactions === 'object'
                ? Number((item.reactions as Record<string, unknown>).total_count ?? 0)
                : 0
            const commentCount = Number(item.comments ?? 0)
            const matchedTokens =
              relevance.matched_meaningful_tokens.length > 0
                ? relevance.matched_meaningful_tokens
                : relevance.matched_seed_tokens
            relevantIssues.push({
              source: 'github',
              title: quality.normalized_title,
              score: reactions + commentCount,
              comments: commentCount,
              url: htmlUrl,
              relevance_score: relevance.relevance_score,
              ...(relevance.matched_snippet ? { matched_snippet: relevance.matched_snippet } : {}),
              ...(matchedTokens.length > 0 ? { matched_tokens: matchedTokens } : {}),
              created_at: item.updated_at
                ? String(item.updated_at)
                : item.created_at
                  ? String(item.created_at)
                  : undefined,
            })
          }

          relevantIssues.sort(
            (a, b) =>
              (b.relevance_score ?? 0) - (a.relevance_score ?? 0) ||
              Math.log2(1 + Math.max(0, b.score)) - Math.log2(1 + Math.max(0, a.score)),
          )

          return {
            kept: relevantIssues.slice(0, issueLimit),
            filteredIrrelevantCount,
            filteredNoiseCount,
          }
        })(),
      ])

      if (reposSettled.status === 'rejected' && issuesSettled.status === 'rejected') {
        throw reposSettled.reason
      }

      const combined: PainSignal[] = []
      const seenUrls = new Set<string>()
      let filteredIrrelevantCount = 0
      let filteredNoiseCount = 0
      if (reposSettled.status === 'fulfilled') {
        filteredIrrelevantCount += reposSettled.value.filteredIrrelevantCount
        filteredNoiseCount += reposSettled.value.filteredNoiseCount
        for (const sig of reposSettled.value.kept) {
          if (sig.url && seenUrls.has(sig.url)) continue
          if (sig.url) seenUrls.add(sig.url)
          combined.push(sig)
        }
      }
      if (issuesSettled.status === 'fulfilled') {
        filteredIrrelevantCount += issuesSettled.value.filteredIrrelevantCount
        filteredNoiseCount += issuesSettled.value.filteredNoiseCount
        for (const sig of issuesSettled.value.kept) {
          if (sig.url && seenUrls.has(sig.url)) continue
          if (sig.url) seenUrls.add(sig.url)
          combined.push(sig)
        }
      }
      return { signals: combined, filteredIrrelevantCount, filteredNoiseCount }
    })(),
    (async (): Promise<{ signals: PainSignal[]; filteredNoiseCount: number }> => {
      const redditToken = await resolveOptionalRedditAccessToken(fetchImpl)
      const endpoints: Array<{
        name: string
        url: string
        headers: Record<string, string>
        authenticated?: boolean
      }> = []

      if (redditToken) {
        endpoints.push({
          name: 'oauth.reddit.com',
          url: `https://oauth.reddit.com/search?q=${encodeURIComponent(query)}&sort=top&t=year&limit=${limit}&raw_json=1`,
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${redditToken}`,
            'user-agent': 'aisaaskit-cli/1.0 (+https://aisaaskit.app)',
          },
          authenticated: true,
        })
      }

      endpoints.push(
        {
          name: 'old.reddit.com',
          url: `https://old.reddit.com/search.json?q=${encodeURIComponent(query)}&sort=top&t=year&limit=${limit}&raw_json=1`,
          headers: { accept: 'application/json', 'user-agent': BROWSER_USER_AGENT },
        },
        {
          name: 'www.reddit.com',
          url: `https://www.reddit.com/search.json?q=${encodeURIComponent(query)}&sort=top&t=year&limit=${limit}&raw_json=1`,
          headers: { accept: 'application/json', 'user-agent': BROWSER_USER_AGENT },
        },
        {
          name: 'api.pullpush.io',
          url: `https://api.pullpush.io/reddit/search/submission/?q=${encodeURIComponent(query)}&size=${limit}&sort=desc&sort_type=score`,
          headers: { accept: 'application/json' },
        },
      )

      let lastErr: Error | null = null
      let hadOkEmpty = false
      let filteredNoiseFromEmpty = 0
      let sawAuthBlock403 = false
      let sawOauthAuthError = false
      let sawTimeoutOrAbort = false

      for (const ep of endpoints) {
        try {
          const res = await fetchWithTimeout(ep.url, { headers: ep.headers }, timeoutMs, fetchImpl)
          if (!res.ok) {
            if (ep.authenticated && (res.status === 401 || res.status === 403)) {
              sawOauthAuthError = true
            } else if (res.status === 401 || res.status === 403) {
              sawAuthBlock403 = true
            }
            lastErr = new Error(`${ep.name} HTTP ${res.status}`)
            continue
          }
          const json = (await res.json()) as unknown
          const parsed = parseRedditSubmissionsPayload(json)
          if (parsed.length > 0) {
            const cleaned = filterAndNormalizePainSignals(parsed, query)
            if (cleaned.signals.length > 0) {
              return {
                signals: cleaned.signals.slice(0, limit),
                filteredNoiseCount: cleaned.filtered_noise_count,
              }
            }
            filteredNoiseFromEmpty = cleaned.filtered_noise_count
            hadOkEmpty = true
            break
          }
          hadOkEmpty = true
        } catch (err) {
          const errObj = err instanceof Error ? err : new Error(String(err))
          if (
            errObj.name === 'AbortError' ||
            /abort|timeout/i.test(errObj.message)
          ) {
            sawTimeoutOrAbort = true
          }
          lastErr = errObj
        }
      }
      if (hadOkEmpty) return { signals: [], filteredNoiseCount: filteredNoiseFromEmpty }
      if (sawOauthAuthError) {
        throw new Error(
          'HTTP 401/403 from oauth.reddit.com; refresh reddit_access_token in Console Vault or REDDIT_ACCESS_TOKEN',
        )
      }
      if (sawAuthBlock403) {
        throw new Error(
          'HTTP 403 from Reddit public search (VPS/datacenter IP blocked); configure REDDIT_ACCESS_TOKEN or store reddit_access_token in Console Vault (aisaaskit growth cred set reddit_access_token ...)',
        )
      }
      if (sawTimeoutOrAbort) {
        throw new Error(
          `Reddit endpoints timed out after ${timeoutMs}ms per attempt; configure REDDIT_ACCESS_TOKEN or Console Vault reddit_access_token for oauth.reddit.com`,
        )
      }
      throw lastErr ?? new Error('Reddit search unavailable')
    })(),
  ])

  let filteredIrrelevantCount = 0
  let filteredNoiseCount = 0

  if (hnRes.status === 'fulfilled') {
    sourceStatus.hackernews = `ok (${hnRes.value.signals.length})`
    signals.push(...hnRes.value.signals)
    filteredIrrelevantCount += hnRes.value.filteredIrrelevantCount
    filteredNoiseCount += hnRes.value.filteredNoiseCount
  } else {
    sourceStatus.hackernews = `degraded: ${hnRes.reason instanceof Error ? hnRes.reason.message : String(hnRes.reason)}`
  }
  if (ghRes.status === 'fulfilled') {
    sourceStatus.github = `ok (${ghRes.value.signals.length})`
    signals.push(...ghRes.value.signals)
    filteredIrrelevantCount += ghRes.value.filteredIrrelevantCount
    filteredNoiseCount += ghRes.value.filteredNoiseCount
  } else {
    sourceStatus.github = `degraded: ${ghRes.reason instanceof Error ? ghRes.reason.message : String(ghRes.reason)}`
  }
  if (redditRes.status === 'fulfilled') {
    sourceStatus.reddit = `ok (${redditRes.value.signals.length})`
    signals.push(...redditRes.value.signals)
    filteredNoiseCount += redditRes.value.filteredNoiseCount
  } else {
    sourceStatus.reddit = `degraded: ${redditRes.reason instanceof Error ? redditRes.reason.message : String(redditRes.reason)}`
  }

  signals.sort((a, b) => b.score - a.score || (b.relevance_score ?? 0) - (a.relevance_score ?? 0))
  return {
    query,
    total: signals.length,
    filtered_irrelevant_count: filteredIrrelevantCount,
    filtered_noise_count: filteredNoiseCount,
    source_status: sourceStatus,
    signals,
  }
}

export interface DomainCheckEntry {
  domain: string
  status: 'available' | 'registered' | 'unknown'
  method: 'rdap' | 'dns'
  registrar?: string
  expires_at?: string
  detail: string
}

export function isNonRoutableOrFakeIp(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false
  }
  const [a, b] = parts
  // RFC 2544 benchmark / Clash Fake-IP range (198.18.0.0/15)
  if (a === 198 && (b === 18 || b === 19)) return true
  // Loopback (127.0.0.0/8) or unspecified (0.0.0.0/8)
  if (a === 127 || a === 0) return true
  return false
}

async function hasDnsRecord(domain: string): Promise<boolean> {
  try {
    const ns = await resolveNs(domain)
    if (ns.length > 0) return true
  } catch {
    // ignore
  }
  try {
    const a = await resolve4(domain)
    if (a.some((ip) => !isNonRoutableOrFakeIp(ip))) return true
  } catch {
    // ignore
  }
  return false
}

export async function checkDomainAvailability(
  domains: readonly string[],
  opts?: { fetchImpl?: FetchLike; dnsCheckImpl?: (domain: string) => Promise<boolean> },
): Promise<DomainCheckEntry[]> {
  const fetchImpl = opts?.fetchImpl ?? fetch
  const dnsCheck = opts?.dnsCheckImpl ?? hasDnsRecord

  return Promise.all(
    domains.map(async (rawDomain): Promise<DomainCheckEntry> => {
      const domain = rawDomain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
      const tld = domain.split('.').pop() ?? ''
      const rdapUrl =
        tld === 'com' || tld === 'net'
          ? `https://rdap.verisign.com/${tld}/v1/domain/${encodeURIComponent(domain)}`
          : `https://rdap.org/domain/${encodeURIComponent(domain)}`

      try {
        const res = await fetchWithTimeout(
          rdapUrl,
          { headers: { accept: 'application/rdap+json, application/json' } },
          DEFAULT_TIMEOUT_MS,
          fetchImpl,
        )
        if (res.status === 404) {
          const dnsExists = await dnsCheck(domain)
          if (dnsExists) {
            return {
              domain,
              status: 'registered',
              method: 'dns',
              detail: 'RDAP returned 404 but live DNS NS/A records exist.',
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
            const data = (await res.json()) as {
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
    }),
  )
}

export interface CompetitorPricingSignals {
  pricing_url: string | null
  pricing_page_fetched: boolean
  pricing_http_status: number | null
  billing_providers: string[]
  models: string[]
  has_free_tier: boolean
  has_subscription: boolean
  has_payg_credits: boolean
  has_enterprise: boolean
  detected_prices: string[]
}

export interface CompetitorSpySeoGeo {
  has_robots_txt: boolean
  has_llms_txt: boolean
  has_sitemap_in_robots: boolean
  has_sitemap_xml: boolean
  sitemap_url_count: number
  is_sitemap_index: boolean
  has_canonical: boolean
  has_pricing_link: boolean
  jsonld_types: string[]
}

export interface WafDetectionResult {
  blocked: boolean
  provider: string | null
  reason: string | null
}

const WAF_BLOCK_HTTP_STATUSES = new Set([403, 429, 503])

export function detectWafChallenge(
  status: number,
  headers: Headers,
  title: string | null,
  html: string,
): WafDetectionResult {
  const isWafStatus = WAF_BLOCK_HTTP_STATUSES.has(status)
  const server = (headers.get('server') ?? '').toLowerCase()
  const cfMitigated = (headers.get('cf-mitigated') ?? '').toLowerCase()
  const cfRay = headers.get('cf-ray')
  const vercelMitigated = (headers.get('x-vercel-mitigated') ?? '').toLowerCase()
  const vercelId = headers.get('x-vercel-id')
  const vercelChallenge = headers.get('x-vercel-challenge-token')
  const amznWafAction = (headers.get('x-amzn-waf-action') ?? '').toLowerCase()
  const amzCfId = headers.get('x-amz-cf-id')
  const datadomeHeader = headers.get('x-datadome')
  const akamaiHeader = headers.get('x-akamai-transformed')
  const titleTrimmed = (title ?? '').trim()

  const inferProviderFromHeaders = (): string | null => {
    if (server.includes('cloudflare') || cfRay) return 'cloudflare'
    if (server.includes('vercel') || vercelId || vercelChallenge) return 'vercel'
    if (amzCfId || server.includes('cloudfront') || server.includes('awselb')) return 'aws-waf'
    if (datadomeHeader) return 'datadome'
    if (akamaiHeader || server.includes('akamai')) return 'akamai'
    return null
  }

  // 1. Provider-specific challenge signatures (valid even on HTTP 200 JS interstitials)
  if (
    cfMitigated === 'challenge' ||
    /^(?:just a moment\.{0,3}|attention required!?\s*\|\s*cloudflare|checking your browser)$/i.test(titleTrimmed) ||
    /\/cdn-cgi\/challenge-platform|cf-browser-verification|_cf_chl_opt|cf-challenge-running|__cf_chl_tk/i.test(html)
  ) {
    return {
      blocked: true,
      provider: 'cloudflare',
      reason: `HTTP ${status} (Cloudflare challenge${titleTrimmed ? `: "${titleTrimmed}"` : ''})`,
    }
  }

  if (
    vercelMitigated === 'challenge' ||
    Boolean(vercelChallenge) ||
    /vercel security checkpoint/i.test(titleTrimmed) ||
    /vercel security checkpoint|__vercel_challenge|_vcrcs/i.test(html)
  ) {
    return {
      blocked: true,
      provider: 'vercel',
      reason: `HTTP ${status} (Vercel Security Checkpoint${titleTrimmed ? `: "${titleTrimmed}"` : ''})`,
    }
  }

  if (
    amznWafAction === 'challenge' ||
    amznWafAction === 'captcha' ||
    /awswaf|aws-waf-captcha/i.test(html)
  ) {
    return {
      blocked: true,
      provider: 'aws-waf',
      reason: `HTTP ${status} (AWS WAF challenge)`,
    }
  }

  if (datadomeHeader || /geo\.captcha-delivery\.com|datadome\.co\/captcha/i.test(html)) {
    return {
      blocked: true,
      provider: 'datadome',
      reason: `HTTP ${status} (DataDome bot challenge)`,
    }
  }

  if (/_incapsula_resource|incapsula incident id/i.test(html)) {
    return {
      blocked: true,
      provider: 'imperva',
      reason: `HTTP ${status} (Imperva/Incapsula challenge)`,
    }
  }

  if (/_pxhd|px-captcha|access to this page has been denied/i.test(html)) {
    return {
      blocked: true,
      provider: 'perimeterx',
      reason: `HTTP ${status} (PerimeterX/HUMAN challenge)`,
    }
  }

  if (/ddos-guard/i.test(titleTrimmed) || /check\.ddos-guard\.net/i.test(html)) {
    return {
      blocked: true,
      provider: 'ddos-guard',
      reason: `HTTP ${status} (DDoS-Guard challenge)`,
    }
  }

  if (/sucuri website firewall|access denied - sucuri/i.test(html)) {
    return {
      blocked: true,
      provider: 'sucuri',
      reason: `HTTP ${status} (Sucuri WAF block)`,
    }
  }

  if (/access denied.*edgesuite|reference #[0-9a-f.]+.*akamai/i.test(html)) {
    return {
      blocked: true,
      provider: 'akamai',
      reason: `HTTP ${status} (Akamai WAF block)`,
    }
  }

  // 2. Generic bot-challenge page markers (even on HTTP 200)
  if (
    /^(?:access denied|attention required|verify you are human|bot verification|security check|human verification)$/i.test(
      titleTrimmed,
    ) ||
    /verify you are human|checking if the site connection is secure|enable javascript and cookies to continue|we'?re verifying your browser/i.test(
      html,
    )
  ) {
    const provider = inferProviderFromHeaders() ?? 'unknown'
    return {
      blocked: true,
      provider,
      reason: `HTTP ${status} (Bot challenge${titleTrimmed ? `: "${titleTrimmed}"` : ''})`,
    }
  }

  // 3. HTTP 403 / 429 / 503 status fallback
  if (isWafStatus) {
    const provider = inferProviderFromHeaders() ?? 'unknown'
    return {
      blocked: true,
      provider,
      reason: `HTTP ${status} (${provider !== 'unknown' ? `${provider} ` : ''}WAF/rate-limit block${titleTrimmed ? `: "${titleTrimmed}"` : ''})`,
    }
  }

  return { blocked: false, provider: null, reason: null }
}

export interface CompetitorSpyReport {
  url: string
  origin: string
  http_status: number
  blocked_by_waf: boolean
  waf_provider: string | null
  waf_reason: string | null
  unverified: boolean
  title: string | null
  title_length: number
  h1: string | null
  monetization: string[]
  pricing_signals: CompetitorPricingSignals | null
  ads_txt_entries: number
  tech_stack: string[]
  seo_geo: CompetitorSpySeoGeo | null
}

const NON_HTML_PRICING_EXT_RE = /\.(?:md|txt|pdf|json|xml|css|js|mjs|cjs|svg|png|jpe?g|webp|gif|ico|woff2?|ttf|zip)$/i

function detectHtmlMonetizationProviders(html: string): {
  adProviders: string[]
  billingProviders: string[]
} {
  const adProviders: string[] = []
  const billingProviders: string[] = []

  if (/googlesyndication\.com|ca-pub-\d+/i.test(html)) adProviders.push('Google AdSense')
  if (/mediavine\.com/i.test(html)) adProviders.push('Mediavine')
  if (/ezoic\.net|ezojs\.com/i.test(html)) adProviders.push('Ezoic')
  if (/adthrive\.com|cafemedia\.com/i.test(html)) adProviders.push('Raptive/AdThrive')

  if (/cdn\.paddle\.com|paddle\.js|paddle\.com/i.test(html)) billingProviders.push('Paddle')
  if (/js\.stripe\.com|checkout\.stripe\.com|billing\.stripe\.com|buy\.stripe\.com/i.test(html)) {
    billingProviders.push('Stripe')
  }
  if (/lemonsqueezy\.com/i.test(html)) billingProviders.push('LemonSqueezy')
  if (/polar\.sh/i.test(html)) billingProviders.push('Polar')
  if (/gumroad\.com/i.test(html)) billingProviders.push('Gumroad')
  if (/js\.chargebee\.com|chargebee\.com/i.test(html)) billingProviders.push('Chargebee')
  if (/js\.recurly\.com|recurly\.com/i.test(html)) billingProviders.push('Recurly')
  if (/fastspring\.com/i.test(html)) billingProviders.push('FastSpring')
  if (/braintreegateway\.com|braintreepayments\.com/i.test(html)) billingProviders.push('Braintree')

  return { adProviders, billingProviders }
}

function extractSameOriginPricingUrl(html: string, baseUrl: URL): string | null {
  const hrefRegex = /href=["']([^"']*pricing[^"']*)["']/gi
  let match: RegExpExecArray | null
  while ((match = hrefRegex.exec(html)) !== null) {
    const rawHref = match[1]?.trim()
    if (!rawHref || /^(?:mailto:|javascript:|tel:|data:)/i.test(rawHref)) continue
    try {
      const candidate = new URL(rawHref, baseUrl)
      candidate.hash = ''
      if (candidate.origin !== baseUrl.origin) continue
      if (NON_HTML_PRICING_EXT_RE.test(candidate.pathname)) continue
      if (candidate.pathname === baseUrl.pathname && candidate.search === baseUrl.search) continue
      const safe = assertSafePublicHttpUrl(candidate.toString())
      return safe.toString()
    } catch {
      // ignore unsafe or malformed href
    }
  }
  return null
}

function extractPricingPageSignals(
  html: string,
  billingProviders: readonly string[],
): Omit<CompetitorPricingSignals, 'pricing_url' | 'pricing_page_fetched' | 'pricing_http_status' | 'billing_providers'> {
  const visibleText = decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' '),
  ).trim()

  const priceMatches = visibleText.match(
    /(?:\$|€|£)\s*\d+(?:,\d{3})*(?:\.\d{1,2})?(?:\s*\/\s*(?:mo(?:nth)?|yr|year|seat|user|credit|k)\b)?/gi,
  )
  const detectedPrices = Array.from(
    new Set(
      (priceMatches ?? []).map((p) =>
        p
          .replace(/\s+/g, '')
          .replace(/\/month$/i, '/mo')
          .replace(/\/year$/i, '/yr'),
      ),
    ),
  ).slice(0, 12)

  const hasFreeTier =
    /\bfree\s+(?:plan|tier|trial|account|forever|credits?|starter)\b|\bstart\s+for\s+free\b|\$\s*0(?:\.00)?(?:\s*\/|\b)/i.test(
      visibleText,
    )
  const hasSubscription =
    /(?:(?:\$|€|£)\s*\d+(?:,\d{3})*(?:\.\d{1,2})?\s*\/\s*(?:mo(?:nth)?|yr|year)\b)|\b(?:per\s+month|\/mo(?:nth)?|billed\s+(?:monthly|annually|yearly)|monthly\s+(?:plan|billing|subscription)|annual\s+(?:plan|billing|subscription)|recurring\s+subscription)\b/i.test(
      visibleText,
    )
  const hasPaygCredits =
    /\b(?:pay[\s-]+as[\s-]+you[\s-]+go|payg|credit\s+pack|buy\s+credits?|one[\s-]+time\s+(?:payment|purchase|pack)|prepaid\s+credits?|\d[\d,]*\s+credits?\b)\b/i.test(
      visibleText,
    )
  const hasEnterprise =
    /\b(?:enterprise\s+(?:plan|tier|pricing)|custom\s+pricing|contact\s+sales|talk\s+to\s+sales)\b/i.test(
      visibleText,
    )

  const models: string[] = []
  const hasPaidEvidence =
    detectedPrices.length > 0 || hasSubscription || hasPaygCredits || hasEnterprise || billingProviders.length > 0

  if (hasSubscription) models.push('SaaS Subscription')
  if (hasPaygCredits) models.push('PAYG / Credits')
  if (hasFreeTier && hasPaidEvidence) models.push('Freemium')
  if (hasEnterprise) models.push('Enterprise')
  if (models.length === 0 && detectedPrices.length > 0) models.push('Paid SaaS')

  return {
    models,
    has_free_tier: hasFreeTier,
    has_subscription: hasSubscription,
    has_payg_credits: hasPaygCredits,
    has_enterprise: hasEnterprise,
    detected_prices: detectedPrices,
  }
}

function isValidSitemapXml(body: string): boolean {
  const trimmed = body.trim()
  if (!trimmed || /^<!doctype\s+html/i.test(trimmed) || /^<html\b/i.test(trimmed)) {
    return false
  }
  return /<(?:urlset|sitemapindex|loc)\b/i.test(trimmed)
}

export async function runCompetitorSpy(
  targetUrl: string,
  opts?: { fetchImpl?: FetchLike },
): Promise<CompetitorSpyReport> {
  const fetchImpl = opts?.fetchImpl ?? fetch
  const normalized = /^https?:\/\//i.test(targetUrl) ? targetUrl : `https://${targetUrl}`
  const parsed = assertSafePublicHttpUrl(normalized)
  const origin = parsed.origin
  const defaultSitemapUrl = `${origin}/sitemap.xml`

  const [homeRes, adsRes, robotsRes, llmsRes, sitemapRes] = await Promise.allSettled([
    fetchSafePublicUrl(parsed.toString(), {}, DEFAULT_TIMEOUT_MS, fetchImpl),
    fetchSafePublicUrl(`${origin}/ads.txt`, {}, 5000, fetchImpl),
    fetchSafePublicUrl(`${origin}/robots.txt`, {}, 5000, fetchImpl),
    fetchSafePublicUrl(`${origin}/llms.txt`, {}, 5000, fetchImpl),
    fetchSafePublicUrl(defaultSitemapUrl, {}, 5000, fetchImpl),
  ])

  if (homeRes.status === 'rejected') {
    if (homeRes.reason instanceof CliExecutionError) {
      throw homeRes.reason
    }
    throw new CliExecutionError({
      code: 'DISCOVER_SPY_FETCH_FAILED',
      category: 'network',
      reason: `Failed to fetch ${normalized}: ${homeRes.reason instanceof Error ? homeRes.reason.message : String(homeRes.reason)}`,
      exitCode: EXIT_CODES.TIMEOUT,
      retryable: true,
    })
  }

  const res = homeRes.value
  const html = await res.text()
  const headers = res.headers

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : null

  const waf = detectWafChallenge(res.status, headers, title, html)
  if (waf.blocked) {
    const blockedTech = new Set<string>()
    const serverHeader = (headers.get('server') ?? '').toLowerCase()
    if (serverHeader.includes('cloudflare') || headers.get('cf-ray') || waf.provider === 'cloudflare') {
      blockedTech.add('Cloudflare')
    }
    if (headers.get('x-vercel-id') || serverHeader.includes('vercel') || waf.provider === 'vercel') {
      blockedTech.add('Vercel')
    }
    return {
      url: normalized,
      origin,
      http_status: res.status,
      blocked_by_waf: true,
      waf_provider: waf.provider,
      waf_reason: waf.reason,
      unverified: true,
      title,
      title_length: title?.length ?? 0,
      h1: null,
      monetization: [],
      pricing_signals: null,
      ads_txt_entries: 0,
      tech_stack: Array.from(blockedTech),
      seo_geo: null,
    }
  }

  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)
  const h1 = h1Match ? decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()) : null

  const monetization = new Set<string>()
  const billingProviders = new Set<string>()
  const htmlLow = html.toLowerCase()
  const homeProviders = detectHtmlMonetizationProviders(html)
  for (const p of homeProviders.adProviders) monetization.add(p)
  for (const p of homeProviders.billingProviders) {
    monetization.add(p)
    billingProviders.add(p)
  }

  const hasPricingLink = /href=["'][^"']*pricing[^"']*["']/i.test(html)
  const isTargetPricingPage = /\/pricing(?:\/|$)/i.test(parsed.pathname)

  let pricingSignals: CompetitorPricingSignals = {
    pricing_url: isTargetPricingPage ? parsed.toString() : null,
    pricing_page_fetched: false,
    pricing_http_status: null,
    billing_providers: Array.from(billingProviders),
    models: [],
    has_free_tier: false,
    has_subscription: false,
    has_payg_credits: false,
    has_enterprise: false,
    detected_prices: [],
  }

  if (isTargetPricingPage) {
    const extracted = extractPricingPageSignals(html, Array.from(billingProviders))
    for (const m of extracted.models) monetization.add(m)
    pricingSignals = {
      pricing_url: parsed.toString(),
      pricing_page_fetched: true,
      pricing_http_status: res.status,
      billing_providers: Array.from(billingProviders),
      ...extracted,
    }
  } else if (hasPricingLink) {
    const matchedPricingUrl = extractSameOriginPricingUrl(html, parsed)
    const fallbackPricingUrl = `${origin}/pricing`
    const pricingCandidates: string[] = []
    if (matchedPricingUrl) pricingCandidates.push(matchedPricingUrl)
    if (!pricingCandidates.includes(fallbackPricingUrl)) pricingCandidates.push(fallbackPricingUrl)

    for (const candidateUrl of pricingCandidates) {
      try {
        const safePricingUrl = assertSafePublicHttpUrl(candidateUrl)
        if (safePricingUrl.origin !== origin) continue
        const pricingRes = await fetchSafePublicUrl(safePricingUrl.toString(), {}, 5000, fetchImpl)
        pricingSignals.pricing_url = safePricingUrl.toString()
        pricingSignals.pricing_http_status = pricingRes.status
        if (pricingRes.ok) {
          const pricingHtml = await pricingRes.text()
          const pageProviders = detectHtmlMonetizationProviders(pricingHtml)
          for (const p of pageProviders.adProviders) monetization.add(p)
          for (const p of pageProviders.billingProviders) {
            monetization.add(p)
            billingProviders.add(p)
          }
          const extracted = extractPricingPageSignals(pricingHtml, Array.from(billingProviders))
          for (const m of extracted.models) monetization.add(m)
          pricingSignals = {
            pricing_url: safePricingUrl.toString(),
            pricing_page_fetched: true,
            pricing_http_status: pricingRes.status,
            billing_providers: Array.from(billingProviders),
            ...extracted,
          }
          break
        }
      } catch {
        // ignore network/timeout errors on optional pricing page fetch
      }
    }
  }

  let adsTxtEntries = 0
  if (adsRes.status === 'fulfilled' && adsRes.value.ok) {
    const adsBody = await adsRes.value.text()
    const validLines = adsBody
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && l.includes(','))
    adsTxtEntries = validLines.length
    if (adsTxtEntries > 0) {
      if (/google\.com,\s*pub-/i.test(adsBody)) monetization.add('Google AdSense (ads.txt)')
      if (/mediavine/i.test(adsBody)) monetization.add('Mediavine (ads.txt)')
      if (/ezoic/i.test(adsBody)) monetization.add('Ezoic (ads.txt)')
    }
  }

  const tech = new Set<string>()
  const serverHeader = (headers.get('server') ?? '').toLowerCase()
  const poweredBy = (headers.get('x-powered-by') ?? '').toLowerCase()
  if (serverHeader.includes('cloudflare') || headers.get('cf-ray')) tech.add('Cloudflare')
  if (headers.get('x-vercel-id') || serverHeader.includes('vercel')) tech.add('Vercel')
  if (htmlLow.includes('astro-island') || /generator"[^>]*content="astro/i.test(html)) tech.add('Astro')
  if (htmlLow.includes('__next_data__') || htmlLow.includes('/_next/static') || poweredBy.includes('next.js')) tech.add('Next.js')
  if (htmlLow.includes('__nuxt')) tech.add('Nuxt')
  if (htmlLow.includes('wp-content/') || htmlLow.includes('wp-includes/')) tech.add('WordPress')
  if (htmlLow.includes('cdn.shopify.com')) tech.add('Shopify')
  if (htmlLow.includes('webflow.com') || htmlLow.includes('data-wf-site')) tech.add('Webflow')

  const jsonldTypes = new Set<string>()
  const ldRegex = /<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi
  let m: RegExpExecArray | null
  while ((m = ldRegex.exec(html)) !== null) {
    try {
      const parsedLd = JSON.parse(m[1]) as unknown
      const collect = (node: unknown) => {
        if (!node || typeof node !== 'object') return
        if (Array.isArray(node)) {
          node.forEach(collect)
          return
        }
        const rec = node as Record<string, unknown>
        if (typeof rec['@type'] === 'string') jsonldTypes.add(rec['@type'])
        else if (Array.isArray(rec['@type'])) rec['@type'].forEach((t) => jsonldTypes.add(String(t)))
        if (Array.isArray(rec['@graph'])) collect(rec['@graph'])
      }
      collect(parsedLd)
    } catch {
      // ignore malformed competitor JSON-LD
    }
  }

  let hasRobots = false
  let hasSitemapInRobots = false
  let declaredRobotsSitemapUrl: string | null = null
  if (robotsRes.status === 'fulfilled' && robotsRes.value.ok) {
    const robotsText = await robotsRes.value.text()
    hasRobots = robotsText.trim().length > 0 && !robotsText.trim().startsWith('<!')
    const sitemapLine = /^sitemap:\s*(https?:\/\/\S+)/im.exec(robotsText)
    hasSitemapInRobots = /^sitemap:/im.test(robotsText)
    if (sitemapLine?.[1]) declaredRobotsSitemapUrl = sitemapLine[1].trim()
  }

  let hasSitemapXml = false
  let sitemapUrlCount = 0
  let isSitemapIndex = false
  let sitemapXmlBody: string | null = null

  if (sitemapRes.status === 'fulfilled' && sitemapRes.value.ok) {
    const candidateXml = await sitemapRes.value.text()
    if (isValidSitemapXml(candidateXml)) {
      sitemapXmlBody = candidateXml
    }
  }
  if (!sitemapXmlBody && declaredRobotsSitemapUrl && declaredRobotsSitemapUrl !== defaultSitemapUrl) {
    try {
      const safeSitemapUrl = assertSafePublicHttpUrl(declaredRobotsSitemapUrl)
      if (sharesRegistrableDomain(parsed.hostname, safeSitemapUrl.hostname)) {
        const altRes = await fetchSafePublicUrl(safeSitemapUrl.toString(), {}, 5000, fetchImpl)
        if (altRes.ok) {
          const altXml = await altRes.text()
          if (isValidSitemapXml(altXml)) {
            sitemapXmlBody = altXml
          }
        }
      }
    } catch {
      // ignore unsafe or failing fallback sitemap
    }
  }
  if (sitemapXmlBody) {
    hasSitemapXml = true
    sitemapUrlCount = (sitemapXmlBody.match(/<loc\b[^>]*>[\s\S]*?<\/loc>/gi) ?? []).length
    isSitemapIndex = /<sitemapindex\b/i.test(sitemapXmlBody)
  }

  let hasLlms = false
  if (llmsRes.status === 'fulfilled' && llmsRes.value.ok) {
    const llmsText = await llmsRes.value.text()
    hasLlms = llmsText.trim().length > 20 && !llmsText.trim().startsWith('<!')
  }

  return {
    url: normalized,
    origin,
    http_status: res.status,
    blocked_by_waf: false,
    waf_provider: null,
    waf_reason: null,
    unverified: false,
    title,
    title_length: title?.length ?? 0,
    h1,
    monetization: Array.from(monetization),
    pricing_signals: pricingSignals,
    ads_txt_entries: adsTxtEntries,
    tech_stack: Array.from(tech),
    seo_geo: {
      has_robots_txt: hasRobots,
      has_llms_txt: hasLlms,
      has_sitemap_in_robots: hasSitemapInRobots,
      has_sitemap_xml: hasSitemapXml,
      sitemap_url_count: sitemapUrlCount,
      is_sitemap_index: isSitemapIndex,
      has_canonical: /<link[^>]+rel=["']canonical["']/i.test(html),
      has_pricing_link: hasPricingLink,
      jsonld_types: Array.from(jsonldTypes),
    },
  }
}

export interface CompetitorSpyBatchItem {
  url: string
  ok: boolean
  data: CompetitorSpyReport | null
  error: string | null
}

export interface CompetitorSpyBatchComparison {
  titles: Array<{
    url: string
    title: string | null
    h1: string | null
    title_length: number
  }>
  pricing_signals: Array<{
    url: string
    has_pricing_link: boolean
    pricing_url: string | null
    pricing_page_fetched: boolean
    monetization: string[]
    models: string[]
    has_free_tier: boolean
    has_subscription: boolean
    has_payg_credits: boolean
    detected_prices: string[]
    ads_txt_entries: number
  }>
  monetization_signals: Record<string, number>
  tech_signals: Record<string, number>
  seo_geo_coverage: {
    has_robots_txt: number
    has_llms_txt: number
    has_sitemap_xml: number
    has_canonical: number
    has_pricing_link: number
    jsonld_types: Record<string, number>
    avg_sitemap_url_count: number
  }
  avg_title_length: number
}

export interface CompetitorSpyBatchReport {
  batch: true
  total: number
  succeeded: number
  failed: number
  concurrency: number
  results: CompetitorSpyBatchItem[]
  comparison: CompetitorSpyBatchComparison
}

export function normalizeSpyUrl(raw: string): string {
  const trimmed = raw.trim()
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}

export function normalizeAndDedupeSpyUrls(rawUrls: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of rawUrls) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const normalized = normalizeSpyUrl(trimmed)
    let dedupeKey = normalized.toLowerCase()
    try {
      dedupeKey = new URL(normalized).href
    } catch {
      // Keep lowercased normalized string for malformed URLs so per-URL execution reports the error
    }
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    out.push(normalized)
  }
  return out
}

export function parseSpyUrlsFlag(rawValues: readonly string[]): string[] {
  const tokens: string[] = []
  for (const raw of rawValues) {
    for (const part of raw.split(/[\s,]+/)) {
      const trimmed = part.trim()
      if (trimmed) tokens.push(trimmed)
    }
  }
  return tokens
}

export async function runCompetitorSpyBatch(
  rawUrls: readonly string[],
  opts?: { concurrency?: number; fetchImpl?: FetchLike },
): Promise<CompetitorSpyBatchReport> {
  const urls = normalizeAndDedupeSpyUrls(rawUrls)
  if (urls.length === 0) {
    throw new CliExecutionError({
      code: 'MISSING_URL',
      category: 'args',
      reason: 'Required --url <https://...> or --urls <u1,u2,...> is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (urls.length > MAX_BATCH_SPY_URLS) {
    throw new CliExecutionError({
      code: 'SPY_BATCH_LIMIT_EXCEEDED',
      category: 'args',
      reason: `Batch spy supports at most ${MAX_BATCH_SPY_URLS} unique URLs per request (received ${urls.length}).`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const rawConcurrency = opts?.concurrency ?? DEFAULT_SPY_BATCH_CONCURRENCY
  const concurrency = Math.max(
    1,
    Math.min(
      Number.isFinite(rawConcurrency) ? Math.floor(rawConcurrency) : DEFAULT_SPY_BATCH_CONCURRENCY,
      MAX_SPY_BATCH_CONCURRENCY,
    ),
  )

  const results = await runWithConcurrency<string, CompetitorSpyBatchItem>(
    urls,
    concurrency,
    async (targetUrl) => {
      try {
        const report = await runCompetitorSpy(targetUrl, { fetchImpl: opts?.fetchImpl })
        if (report.blocked_by_waf) {
          return {
            url: report.url,
            ok: false,
            data: report,
            error: `Blocked by WAF (${report.waf_provider ?? 'unknown'}, HTTP ${report.http_status}) — SEO/GEO signals unverified`,
          }
        }
        return {
          url: report.url,
          ok: true,
          data: report,
          error: null,
        }
      } catch (err) {
        const message =
          err instanceof CliExecutionError
            ? err.reason
            : err instanceof Error
              ? err.message
              : String(err)
        return {
          url: targetUrl,
          ok: false,
          data: null,
          error: message,
        }
      }
    },
  )

  const succeededReports = results
    .filter(
      (
        item,
      ): item is CompetitorSpyBatchItem & {
        ok: true
        data: CompetitorSpyReport & { seo_geo: CompetitorSpySeoGeo; pricing_signals: CompetitorPricingSignals }
      } =>
        item.ok &&
        item.data !== null &&
        !item.data.blocked_by_waf &&
        item.data.seo_geo !== null &&
        item.data.pricing_signals !== null,
    )
    .map((item) => item.data)

  const monetizationSignals: Record<string, number> = {}
  const techSignals: Record<string, number> = {}
  const jsonldTypes: Record<string, number> = {}
  let hasRobotsCount = 0
  let hasLlmsCount = 0
  let hasSitemapXmlCount = 0
  let hasCanonicalCount = 0
  let hasPricingLinkCount = 0
  let totalTitleLength = 0
  let totalSitemapUrls = 0

  for (const rep of succeededReports) {
    totalTitleLength += rep.title_length
    totalSitemapUrls += rep.seo_geo.sitemap_url_count
    if (rep.seo_geo.has_robots_txt) hasRobotsCount++
    if (rep.seo_geo.has_llms_txt) hasLlmsCount++
    if (rep.seo_geo.has_sitemap_xml) hasSitemapXmlCount++
    if (rep.seo_geo.has_canonical) hasCanonicalCount++
    if (rep.seo_geo.has_pricing_link) hasPricingLinkCount++
    for (const m of rep.monetization) {
      monetizationSignals[m] = (monetizationSignals[m] ?? 0) + 1
    }
    for (const t of rep.tech_stack) {
      techSignals[t] = (techSignals[t] ?? 0) + 1
    }
    for (const j of rep.seo_geo.jsonld_types) {
      jsonldTypes[j] = (jsonldTypes[j] ?? 0) + 1
    }
  }

  const succeededCount = succeededReports.length
  const failedCount = results.length - succeededCount

  return {
    batch: true,
    total: results.length,
    succeeded: succeededCount,
    failed: failedCount,
    concurrency,
    results,
    comparison: {
      titles: succeededReports.map((r) => ({
        url: r.url,
        title: r.title,
        h1: r.h1,
        title_length: r.title_length,
      })),
      pricing_signals: succeededReports.map((r) => ({
        url: r.url,
        has_pricing_link: r.seo_geo.has_pricing_link,
        pricing_url: r.pricing_signals.pricing_url,
        pricing_page_fetched: r.pricing_signals.pricing_page_fetched,
        monetization: r.monetization,
        models: r.pricing_signals.models,
        has_free_tier: r.pricing_signals.has_free_tier,
        has_subscription: r.pricing_signals.has_subscription,
        has_payg_credits: r.pricing_signals.has_payg_credits,
        detected_prices: r.pricing_signals.detected_prices,
        ads_txt_entries: r.ads_txt_entries,
      })),
      monetization_signals: monetizationSignals,
      tech_signals: techSignals,
      seo_geo_coverage: {
        has_robots_txt: hasRobotsCount,
        has_llms_txt: hasLlmsCount,
        has_sitemap_xml: hasSitemapXmlCount,
        has_canonical: hasCanonicalCount,
        has_pricing_link: hasPricingLinkCount,
        jsonld_types: jsonldTypes,
        avg_sitemap_url_count: succeededCount > 0 ? Math.round(totalSitemapUrls / succeededCount) : 0,
      },
      avg_title_length: succeededCount > 0 ? Math.round(totalTitleLength / succeededCount) : 0,
    },
  }
}

const GENERIC_PORTFOLIO_ROUTES = new Set([
  '/',
  '/404',
  '/500',
  '/pricing',
  '/privacy',
  '/privacy-policy',
  '/terms',
  '/terms-of-service',
  '/login',
  '/signin',
  '/signup',
  '/register',
  '/logout',
  '/account',
  '/dashboard',
  '/settings',
  '/about',
  '/contact',
  '/refunds',
  '/refund-policy',
  '/changelog',
  '/guide',
  '/blog',
  '/docs',
  '/faq',
  '/help',
  '/games',
  '/tools',
  '/checkout',
  '/pro-checkout',
])

const GENERIC_COLLISION_SEED_STOPWORDS = new Set([
  'free',
  'best',
  'online',
  'tool',
  'tools',
  'generator',
  'checker',
  'maker',
  'builder',
  'calculator',
  'converter',
  'extractor',
  'downloader',
  'download',
  'analyzer',
  'viewer',
  'editor',
  'finder',
  'tracker',
  'tester',
  'validator',
  'formatter',
  'solver',
  'game',
  'games',
  'puzzle',
  'puzzles',
  'portal',
  'site',
  'page',
  'pages',
  'with',
  'from',
  'into',
  'your',
  'contract',
  'contracts',
  'board',
  'score',
  'keeper',
  'sheet',
  'sheets',
  'list',
  'lists',
  'name',
  'names',
  'risk',
  'clause',
  'check',
  'audit',
  'rule',
  'rules',
  'test',
  'tests',
  'speed',
  'daily',
  'weekly',
  'template',
  'templates',
  'class',
  'classroom',
  'digital',
  'simple',
  'quick',
  'smart',
  'instant',
  'guide',
  'guides',
])

export function resolveControlPlaneCredentials(
  envName: 'production' | 'sandbox',
  opts?: {
    consoleEnv?: 'production' | 'sandbox'
    contextName?: string
    workspaceId?: string
    flags?: Record<string, FlagValue>
    homeOverride?: string
  },
): {
  dashboardUrl?: string
  token?: string
  workspaceId?: string
} {
  if (opts?.flags || opts?.contextName || opts?.workspaceId || opts?.homeOverride) {
    try {
      const conn = resolveConsoleConnection({
        targetEnv: envName,
        ...(opts.consoleEnv ? { consoleEnv: opts.consoleEnv } : {}),
        ...(opts.contextName ? { contextName: opts.contextName } : {}),
        ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        ...(opts.flags ? { flags: opts.flags } : {}),
        ...(opts.homeOverride ? { homeOverride: opts.homeOverride } : {}),
        allowMissing: true,
        requireUrl: false,
        requireToken: false,
      })
      return {
        dashboardUrl: conn.baseUrl?.trim() || undefined,
        token: conn.token?.trim() || undefined,
        workspaceId: conn.workspaceId,
      }
    } catch (err) {
      if (err instanceof CliExecutionError && err.code === 'CONTEXT_NOT_FOUND') {
        throw err
      }
    }
  }

  const effectiveConsoleEnv: 'production' | 'sandbox' =
    opts?.consoleEnv ??
    (process.env.AISAAS_CONSOLE_ENV === 'production' || process.env.AISAAS_CONSOLE_ENV === 'sandbox'
      ? process.env.AISAAS_CONSOLE_ENV
      : envName)

  let dashboardUrl =
    process.env.AISAAS_CONSOLE_URL ??
    process.env.AISAAS_CONTROL_URL ??
    (effectiveConsoleEnv === 'sandbox'
      ? process.env.DASHBOARD_SANDBOX_URL
      : process.env.DASHBOARD_PROD_URL) ??
    process.env.AISAAS_DASHBOARD_URL ??
    process.env.DASHBOARD_URL
  let token =
    process.env.AISAAS_CONSOLE_TOKEN ??
    process.env.AISAAS_DASHBOARD_TOKEN ??
    process.env.AISAAS_API_TOKEN ??
    process.env.DASHBOARD_API_TOKEN ??
    process.env.AISAAS_CONTROL_TOKEN ??
    process.env.AISAAS_TOKEN

  const configDir = resolveGlobalConfigDir()
  const authJsonPath = join(configDir, 'auth.json')
  if ((!dashboardUrl || !token) && existsSync(authJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(authJsonPath, 'utf8')) as Record<string, unknown>
      const profiles =
        parsed.profiles && typeof parsed.profiles === 'object'
          ? (parsed.profiles as Record<string, unknown>)
          : undefined
      const scoped =
        (profiles?.[effectiveConsoleEnv] && typeof profiles[effectiveConsoleEnv] === 'object'
          ? (profiles[effectiveConsoleEnv] as Record<string, unknown>)
          : undefined) ??
        (parsed[effectiveConsoleEnv] && typeof parsed[effectiveConsoleEnv] === 'object'
          ? (parsed[effectiveConsoleEnv] as Record<string, unknown>)
          : undefined)

      const pickStr = (obj: Record<string, unknown> | undefined, keys: string[]): string | undefined => {
        if (!obj) return undefined
        for (const k of keys) {
          const val = obj[k]
          if (typeof val === 'string' && val.trim().length > 0) return val.trim()
        }
        return undefined
      }

      const urlKeys = [
        'console_url',
        'dashboard_url',
        'control_url',
        'url',
        'dashboardUrl',
        'controlUrl',
        'AISAAS_CONSOLE_URL',
        'AISAAS_CONTROL_URL',
        'AISAAS_DASHBOARD_URL',
        'DASHBOARD_URL',
      ]
      const tokenKeys = [
        'token',
        'api_token',
        'access_token',
        'control_token',
        'apiToken',
        'AISAAS_CONSOLE_TOKEN',
        'AISAAS_CONTROL_TOKEN',
        'AISAAS_API_TOKEN',
        'DASHBOARD_API_TOKEN',
      ]

      if (!dashboardUrl) dashboardUrl = pickStr(scoped, urlKeys) ?? pickStr(parsed, urlKeys)
      if (!token) token = pickStr(scoped, tokenKeys) ?? pickStr(parsed, tokenKeys)
    } catch {
      // ignore malformed auth.json
    }
  }

  const envFile = join(configDir, effectiveConsoleEnv === 'sandbox' ? 'sandbox.env' : 'prod.env')
  if ((!dashboardUrl || !token) && existsSync(envFile)) {
    try {
      const raw = readFileSync(envFile, 'utf8')
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim().replace(/^export\s+/, '')
        if (!trimmed || trimmed.startsWith('#')) continue
        const eqIdx = trimmed.indexOf('=')
        if (eqIdx <= 0) continue
        const key = trimmed.slice(0, eqIdx).trim()
        const val = trimmed
          .slice(eqIdx + 1)
          .trim()
          .replace(/^["']|["']$/g, '')
        if (!val) continue
        if (
          !dashboardUrl &&
          (key === 'AISAAS_CONSOLE_URL' ||
            key === 'AISAAS_CONTROL_URL' ||
            key === 'AISAAS_DASHBOARD_URL' ||
            key === 'DASHBOARD_URL' ||
            (effectiveConsoleEnv === 'sandbox'
              ? key === 'DASHBOARD_SANDBOX_URL'
              : key === 'DASHBOARD_PROD_URL'))
        ) {
          dashboardUrl = val
        }
        if (
          !token &&
          (key === 'AISAAS_CONSOLE_TOKEN' ||
            key === 'AISAAS_DASHBOARD_TOKEN' ||
            key === 'AISAAS_API_TOKEN' ||
            key === 'DASHBOARD_API_TOKEN' ||
            key === 'AISAAS_CONTROL_TOKEN' ||
            key === 'AISAAS_TOKEN')
        ) {
          token = val
        }
      }
    } catch {
      // ignore unreadable env file
    }
  }

  if (!dashboardUrl || !token) {
    try {
      const boot = resolveBootstrapContext()
      const bootEnv = boot.profile?.default_env ?? 'production'
      if (boot.profile && bootEnv === effectiveConsoleEnv) {
        if (!dashboardUrl && boot.profile.dashboard_url) {
          dashboardUrl = boot.profile.dashboard_url
        }
        if (!token && boot.profile.token) {
          token = boot.profile.token
        }
      }
    } catch {
      // ignore malformed config.json
    }
  }

  return {
    dashboardUrl: dashboardUrl?.trim() || undefined,
    token: token?.trim() || undefined,
    workspaceId: resolveActiveWorkspaceId(),
  }
}

function extractRouteFromGraphNode(node: Record<string, unknown>): string | null {
  const isPageNode =
    node.kind === 'page' ||
    (typeof node.id === 'string' && node.id.startsWith('page:')) ||
    typeof node.route === 'string' ||
    typeof node.path === 'string'
  if (!isPageNode) return null

  const candidate =
    (typeof node.route === 'string' ? node.route : undefined) ??
    (typeof node.path === 'string' ? node.path : undefined) ??
    (typeof node.name === 'string' && node.name.startsWith('/') ? node.name : undefined) ??
    (typeof node.label === 'string' && node.label.startsWith('/') ? node.label : undefined) ??
    (typeof node.id === 'string' && node.id.startsWith('page:') ? node.id.slice('page:'.length) : undefined)

  if (!candidate) return null
  let clean = candidate.split(/[?#]/)[0]?.trim() ?? ''
  if (!clean) return null
  if (!clean.startsWith('/')) clean = `/${clean}`
  if (clean.length > 1) clean = clean.replace(/\/+$/, '')
  if (!clean || clean === '/' || clean.includes('[') || clean.includes(']') || clean.includes(':')) {
    return null
  }
  const lower = clean.toLowerCase()
  if (GENERIC_PORTFOLIO_ROUTES.has(lower)) return null
  const withoutLocale = lower.replace(/^\/[a-z]{2}(?=\/|$)/, '') || '/'
  if (GENERIC_PORTFOLIO_ROUTES.has(withoutLocale)) return null
  return clean
}

export interface PortfolioSoftConflict {
  site: string
  source: 'wiki_site' | 'tracked_keyword' | 'tracked_competitor'
  match_type: 'semantic_keyword' | 'competitor_overlap' | 'wiki_summary'
  matched_terms: string[]
  shared_tokens: string[]
  overlap_score: number
  source_ref: string
  reason: string
}

export interface FleetTrackedCompetitor {
  site: string
  domain: string
  name: string
}

const SOFT_CONFLICT_EXTRA_STOPWORDS = new Set([
  'with',
  'from',
  'that',
  'this',
  'your',
  'have',
  'will',
  'into',
  'over',
  'under',
  'using',
  'used',
  'more',
  'most',
  'page',
  'pages',
  'site',
  'sites',
  'apps',
  'data',
  'list',
  'file',
  'files',
  'code',
  'open',
  'source',
  'guide',
  'tips',
  'ideas',
  'template',
  'templates',
  'example',
  'examples',
  'sample',
  'samples',
  'review',
  'reviews',
  'alternative',
  'alternatives',
  'pricing',
  'price',
  'cost',
  'comparison',
  'compare',
  'versus',
])

const GENERIC_SERP_PLATFORM_DOMAINS = new Set([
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

function normalizeSoftToken(token: string): string {
  const clean = token.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (
    clean.length >= 5 &&
    clean.endsWith('s') &&
    !clean.endsWith('ss') &&
    !clean.endsWith('us') &&
    !clean.endsWith('is')
  ) {
    return clean.slice(0, -1)
  }
  return clean
}

function extractMeaningfulSoftTokenPairs(text: string): Array<{ raw: string; norm: string }> {
  const slug = hyphenSlug(text)
  if (!slug) return []
  const seen = new Set<string>()
  const out: Array<{ raw: string; norm: string }> = []
  for (const raw of slug.split('-')) {
    if (!raw || raw.length < 4) continue
    if (GENERIC_COLLISION_SEED_STOPWORDS.has(raw) || SOFT_CONFLICT_EXTRA_STOPWORDS.has(raw)) continue
    const norm = normalizeSoftToken(raw)
    if (
      norm.length < 4 ||
      GENERIC_COLLISION_SEED_STOPWORDS.has(norm) ||
      SOFT_CONFLICT_EXTRA_STOPWORDS.has(norm)
    ) {
      continue
    }
    if (!seen.has(norm)) {
      seen.add(norm)
      out.push({ raw, norm })
    }
  }
  return out
}

function extractWikiBacktickPhrases(text: string): string[] {
  if (!text) return []
  const seen = new Set<string>()
  const phrases: string[] = []
  const regex = /`([^`\n]{3,80})`/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    const raw = (match[1] ?? '').trim()
    if (!raw) continue
    if (
      raw.includes('/') ||
      raw.includes('://') ||
      raw.includes('?') ||
      raw.includes('=') ||
      raw.includes('--') ||
      raw.startsWith('#') ||
      raw.startsWith('.') ||
      /\.(sql|ts|js|mjs|cjs|json|jsonc|yaml|yml|toml|html|css|md|astro|webp|png|svg)$/i.test(raw) ||
      /^[0-9a-f]{7,40}$/i.test(raw) ||
      /^[A-Z0-9_]{3,}$/.test(raw)
    ) {
      continue
    }
    const lower = raw.toLowerCase()
    if (/^[a-z0-9-]+\.(com|app|org|io|net|co|dev|ai)$/i.test(lower)) continue
    if (!/[a-z]/i.test(lower)) continue
    const words = lower.split(/\s+/).filter(Boolean)
    if (words.length === 0 || words.length > 8) continue
    if (!seen.has(lower)) {
      seen.add(lower)
      phrases.push(raw)
    }
  }
  return phrases
}

function normalizeHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`)
    return parsed.hostname.replace(/^www\./, '')
  } catch {
    return trimmed.replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0] ?? ''
  }
}

export function detectSerpCompetitorSoftConflicts(
  serpResults: Array<{ domain?: string; url?: string }>,
  trackedCompetitors: FleetTrackedCompetitor[],
): PortfolioSoftConflict[] {
  if (serpResults.length === 0 || trackedCompetitors.length === 0) return []
  const serpHosts = new Set<string>()
  for (const r of serpResults) {
    const host = normalizeHostname(r.domain ?? r.url ?? '')
    if (!host || GENERIC_SERP_PLATFORM_DOMAINS.has(host)) continue
    serpHosts.add(host)
  }
  if (serpHosts.size === 0) return []

  const bySite = new Map<string, { domains: string[]; names: string[] }>()
  for (const comp of trackedCompetitors) {
    const compHost = normalizeHostname(comp.domain)
    if (!compHost || GENERIC_SERP_PLATFORM_DOMAINS.has(compHost)) continue
    const matched = Array.from(serpHosts).some(
      (h) => h === compHost || h.endsWith(`.${compHost}`) || compHost.endsWith(`.${h}`),
    )
    if (!matched) continue
    const entry = bySite.get(comp.site) ?? { domains: [], names: [] }
    if (!entry.domains.includes(compHost)) entry.domains.push(compHost)
    if (comp.name && !entry.names.includes(comp.name)) entry.names.push(comp.name)
    bySite.set(comp.site, entry)
  }

  const out: PortfolioSoftConflict[] = []
  for (const [site, entry] of bySite.entries()) {
    const label = entry.names.length > 0 ? entry.names.slice(0, 3).join(', ') : entry.domains.slice(0, 3).join(', ')
    out.push({
      site,
      source: 'tracked_competitor',
      match_type: 'competitor_overlap',
      matched_terms: entry.domains.slice(0, 5),
      shared_tokens: entry.domains.slice(0, 5).map((d) => d.split('.')[0] ?? d),
      overlap_score: Math.min(90, 70 + entry.domains.length * 10),
      source_ref: `console:${site}/seo`,
      reason: `SERP competitor(s) [${entry.domains.slice(0, 3).join(', ')}] overlap with ${site} tracked competitor(s) (${label}).`,
    })
  }
  return out
}

const PORTFOLIO_COLLISION_CONCURRENCY = 6

async function allSettledWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  if (items.length === 0) return []
  const cap = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<PromiseSettledResult<R>>(items.length)
  let nextIdx = 0

  await Promise.all(
    Array.from({ length: cap }, async () => {
      while (true) {
        const idx = nextIdx++
        if (idx >= items.length) break
        try {
          const value = await worker(items[idx]!)
          results[idx] = { status: 'fulfilled', value }
        } catch (reason) {
          results[idx] = { status: 'rejected', reason }
        }
      }
    }),
  )
  return results
}

export async function checkPortfolioCollisions(
  seed: string,
  fetchImpl: FetchLike = fetch,
  opts?: {
    concurrency?: number
    consoleEnv?: 'production' | 'sandbox'
    contextName?: string
    workspaceId?: string
    flags?: Record<string, FlagValue>
  },
): Promise<{
  checked: boolean
  portfolio_unverified?: boolean
  error?: string
  existing_count: number
  routes_checked?: number
  wiki_sites_checked?: number
  tracked_keywords_checked?: number
  conflicts: string[]
  soft_conflicts: PortfolioSoftConflict[]
  tracked_competitors?: FleetTrackedCompetitor[]
}> {
  const rawEnvFlag = opts?.flags ? getStringFlag(opts.flags, 'env') : undefined
  const envName: 'production' | 'sandbox' =
    rawEnvFlag === 'sandbox'
      ? 'sandbox'
      : rawEnvFlag === 'production'
        ? 'production'
        : process.env.AISAAS_ENV === 'sandbox'
          ? 'sandbox'
          : 'production'
  const { dashboardUrl, token, workspaceId } = resolveControlPlaneCredentials(envName, opts)
  if (!dashboardUrl || !token) return { checked: false, existing_count: 0, conflicts: [], soft_conflicts: [] }

  const concurrency = Math.max(1, opts?.concurrency ?? PORTFOLIO_COLLISION_CONCURRENCY)

  try {
    const baseUrl = assertSecureConsoleUrl(dashboardUrl, {
      allowInsecureHttp: opts?.flags ? getBooleanFlag(opts.flags, 'allow-insecure-http') : false,
    })
    const authHeaders: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(workspaceId ? { 'x-workspace-id': workspaceId } : {}),
    }
    const res = await fetchWithTimeout(
      `${baseUrl}/v1/control/projects`,
      { headers: authHeaders, redirect: 'error' },
      5000,
      fetchImpl,
    )
    if (!res.ok) {
      return {
        checked: false,
        portfolio_unverified: true,
        error: `HTTP ${res.status}`,
        existing_count: 0,
        conflicts: [],
        soft_conflicts: [],
      }
    }
    const rawText = await res.text()
    let json: {
      projects?: Array<{ project_id?: string; id?: string; name?: string; domain?: string }>
    } = {}
    if (rawText) {
      try {
        json = JSON.parse(rawText) as typeof json
      } catch {
        return {
          checked: false,
          portfolio_unverified: true,
          error: 'INVALID_JSON',
          existing_count: 0,
          conflicts: [],
          soft_conflicts: [],
        }
      }
    }
    const projects = Array.isArray(json.projects) ? json.projects : []

    const seedSlug = hyphenSlug(seed)
    const rawTokens = seedSlug.split('-').filter(Boolean)
    const meaningfulTokens = rawTokens.filter(
      (t) => t.length >= 4 && !GENERIC_COLLISION_SEED_STOPWORDS.has(t),
    )
    const fallbackTokens = meaningfulTokens.length > 0 ? meaningfulTokens : rawTokens.filter((t) => t.length >= 4)
    const seedSoftPairs = extractMeaningfulSoftTokenPairs(seed)
    const seedSoftNormSet = new Set(seedSoftPairs.map((p) => p.norm))

    const conflicts: string[] = []
    const seenConflicts = new Set<string>()
    const addConflict = (entry: string) => {
      if (!seenConflicts.has(entry)) {
        seenConflicts.add(entry)
        conflicts.push(entry)
      }
    }

    const minTokensForConflict = fallbackTokens.length >= 2 ? 2 : 1
    for (const p of projects) {
      const pid = p.project_id ?? p.id ?? p.name ?? ''
      const hay = `${pid} ${p.name ?? ''} ${p.domain ?? ''}`.toLowerCase()
      const projectHits = fallbackTokens.filter((t) => hay.includes(t)).length
      if ((seedSlug.length >= 6 && hay.includes(seedSlug)) || projectHits >= minTokensForConflict) {
        addConflict(`${pid} (${p.domain ?? '-'})`)
      }
    }

    let routesChecked = 0
    const wikiPromise = fetchWithTimeout(
      `${baseUrl}/v1/control/opportunities/kb/wiki/pages?limit=100&include_markdown=1&page_type=site`,
      { headers: authHeaders, redirect: 'error' },
      3500,
      fetchImpl,
    )
      .then(async (wRes) => {
        if (!wRes.ok) return [] as Array<{ slug?: string; page_type?: string; title?: string; summary?: string; markdown?: string }>
        const wText = await wRes.text()
        if (!wText) return []
        const wJson = JSON.parse(wText) as {
          pages?: Array<{ slug?: string; page_type?: string; title?: string; summary?: string; markdown?: string }>
          data?: { pages?: Array<{ slug?: string; page_type?: string; title?: string; summary?: string; markdown?: string }> }
        }
        const pages = Array.isArray(wJson.pages)
          ? wJson.pages
          : Array.isArray(wJson.data?.pages)
            ? wJson.data.pages
            : []
        return pages.filter((p) => (p.slug ?? '').startsWith('site/') || p.page_type === 'site')
      })
      .catch(() => [] as Array<{ slug?: string; page_type?: string; title?: string; summary?: string; markdown?: string }>)

    const seoPromise = allSettledWithConcurrency(
      projects,
      concurrency,
      async (p) => {
        const pid = (p.project_id ?? p.id ?? '').trim()
        if (!pid) return { pid: '', queries: [] as string[], competitors: [] as FleetTrackedCompetitor[] }
        const sRes = await fetchWithTimeout(
          `${baseUrl}/v1/projects/${encodeURIComponent(pid)}/environments/${envName}/seo?days=28`,
          { headers: authHeaders, redirect: 'error' },
          3500,
          fetchImpl,
        )
        if (!sRes.ok) return { pid, queries: [] as string[], competitors: [] as FleetTrackedCompetitor[] }
        const sText = await sRes.text()
        if (!sText) return { pid, queries: [] as string[], competitors: [] as FleetTrackedCompetitor[] }
        let sJson: Record<string, unknown> = {}
        try {
          sJson = JSON.parse(sText) as Record<string, unknown>
        } catch {
          return { pid, queries: [] as string[], competitors: [] as FleetTrackedCompetitor[] }
        }
        const root = (sJson.data && typeof sJson.data === 'object' ? sJson.data : sJson) as Record<string, unknown>
        const queries: string[] = []
        const seenQ = new Set<string>()
        const pushQuery = (val: unknown) => {
          if (typeof val !== 'string') return
          const clean = val.trim().replace(/^"+|"+$/g, '')
          if (!clean || clean.length > 100) return
          const key = clean.toLowerCase()
          if (!seenQ.has(key)) {
            seenQ.add(key)
            queries.push(clean)
          }
        }
        for (const listCandidate of [root.top_queries, root.queries, root.tracked_keywords]) {
          if (!Array.isArray(listCandidate)) continue
          for (const item of listCandidate) {
            if (typeof item === 'string') pushQuery(item)
            else if (item && typeof item === 'object') {
              const obj = item as Record<string, unknown>
              pushQuery(obj.query ?? obj.keyword ?? obj.term)
            }
          }
        }
        const openseoObj = root.openseo && typeof root.openseo === 'object' ? (root.openseo as Record<string, unknown>) : null
        if (openseoObj && Array.isArray(openseoObj.tracked_keywords)) {
          for (const item of openseoObj.tracked_keywords) {
            if (typeof item === 'string') pushQuery(item)
            else if (item && typeof item === 'object') {
              const obj = item as Record<string, unknown>
              pushQuery(obj.keyword ?? obj.query ?? obj.term)
            }
          }
        }
        const competitors: FleetTrackedCompetitor[] = []
        const geoIntel =
          openseoObj?.geo_intelligence && typeof openseoObj.geo_intelligence === 'object'
            ? (openseoObj.geo_intelligence as Record<string, unknown>)
            : null
        if (geoIntel && Array.isArray(geoIntel.competitors)) {
          for (const comp of geoIntel.competitors) {
            if (!comp || typeof comp !== 'object') continue
            const c = comp as Record<string, unknown>
            if (c.own === true) continue
            const domain = typeof c.domain === 'string' ? normalizeHostname(c.domain) : ''
            const name = typeof c.name === 'string' ? c.name.trim() : ''
            if (domain) {
              competitors.push({ site: pid, domain, name: name || domain })
            }
          }
        }
        return { pid, queries, competitors }
      },
    )

    const [graphSettled, wikiPages, seoSettled] = await Promise.all([
      allSettledWithConcurrency(
        projects,
        concurrency,
        async (p) => {
          const pid = (p.project_id ?? p.id ?? '').trim()
          if (!pid) return { pid: '', nodes: [] as Array<Record<string, unknown>> }
          const graphPaths = [
            `${baseUrl}/v1/projects/${encodeURIComponent(pid)}/environments/${envName}/graphs/latest`,
            `${baseUrl}/v1/projects/${encodeURIComponent(pid)}/environments/${envName}/graph`,
          ]
          for (const gUrl of graphPaths) {
            const gRes = await fetchWithTimeout(
              gUrl,
              { headers: authHeaders, redirect: 'error' },
              3500,
              fetchImpl,
            )
            if (!gRes.ok) continue
            const gText = await gRes.text()
            let gJson: {
              nodes?: Array<Record<string, unknown>>
              graph?: { nodes?: Array<Record<string, unknown>> }
            } = {}
            if (gText) {
              try {
                gJson = JSON.parse(gText) as typeof gJson
              } catch {
                continue
              }
            }
            const nodes = Array.isArray(gJson.nodes)
              ? gJson.nodes
              : Array.isArray(gJson.graph?.nodes)
                ? gJson.graph.nodes
                : []
            return { pid, nodes }
          }
          return { pid, nodes: [] as Array<Record<string, unknown>> }
        },
      ),
      wikiPromise,
      seoPromise,
    ])

    for (const outcome of graphSettled) {
      if (outcome.status !== 'fulfilled' || !outcome.value.pid) continue
      const { pid, nodes } = outcome.value
      const projectMatches: Array<{ route: string; score: number }> = []

      for (const node of nodes) {
        if (!node || typeof node !== 'object') continue
        const route = extractRouteFromGraphNode(node)
        if (!route) continue
        routesChecked++

        const routeSlug = hyphenSlug(route)
        if (!routeSlug) continue
        const routeTokens = new Set(routeSlug.split('-').filter(Boolean))

        let matchScore = 0
        if (seedSlug && routeSlug === seedSlug) {
          matchScore = 100
        } else if (seedSlug.length >= 6 && (routeSlug.includes(seedSlug) || seedSlug.includes(routeSlug))) {
          matchScore = 80
        } else if (fallbackTokens.length > 0) {
          const matchedRouteTokens = fallbackTokens.filter((t) => routeTokens.has(t))
          const hitCount = matchedRouteTokens.length
          const neededHits = fallbackTokens.length >= 2 ? 2 : 1
          const hasDistinctiveLongToken = matchedRouteTokens.some((t) => t.length >= 9)
          if (hitCount >= neededHits || hasDistinctiveLongToken) {
            matchScore = hitCount * 30
          }
        }

        if (matchScore > 0) {
          projectMatches.push({ route, score: matchScore })
        }
      }

      projectMatches.sort((a, b) => b.score - a.score || a.route.length - b.route.length || a.route.localeCompare(b.route))
      for (const m of projectMatches.slice(0, 5)) {
        addConflict(`${pid}:${m.route}`)
      }
    }

    const softConflicts: PortfolioSoftConflict[] = []

    // 1. Wiki site/* semantic & competitor soft-conflict detection
    for (const page of wikiPages) {
      const slug = (page.slug ?? '').trim()
      if (!slug) continue
      const site = slug.replace(/^site\//, '')
      const phrases = extractWikiBacktickPhrases(`${page.summary ?? ''}\n${page.markdown ?? ''}`)
      const semanticTerms: string[] = []
      const semanticShared = new Set<string>()
      let semanticTopScore = 0
      const competitorTerms: string[] = []
      const competitorShared = new Set<string>()

      for (const phrase of phrases) {
        const phraseSlug = hyphenSlug(phrase)
        if (!phraseSlug) continue
        const phrasePairs = extractMeaningfulSoftTokenPairs(phrase)
        const phraseNormSet = new Set(phrasePairs.map((p) => p.norm))
        const shared = seedSoftPairs.filter((p) => phraseNormSet.has(p.norm)).map((p) => p.raw)

        if (phraseSlug === seedSlug) {
          semanticTerms.push(phrase)
          for (const s of shared) semanticShared.add(s)
          semanticTopScore = Math.max(semanticTopScore, 95)
        } else if (shared.length >= 2) {
          semanticTerms.push(phrase)
          for (const s of shared) semanticShared.add(s)
          semanticTopScore = Math.max(semanticTopScore, Math.min(90, 50 + shared.length * 15))
        } else if (
          phrasePairs.length === 1 &&
          phrase.split(/\s+/).length === 1 &&
          phrasePairs[0]!.raw.length >= 6 &&
          seedSoftNormSet.has(phrasePairs[0]!.norm)
        ) {
          competitorTerms.push(phrase)
          competitorShared.add(phrasePairs[0]!.raw)
        }
      }

      if (semanticTerms.length > 0) {
        const terms = semanticTerms.slice(0, 5)
        const sharedArr = Array.from(semanticShared)
        softConflicts.push({
          site,
          source: 'wiki_site',
          match_type: 'semantic_keyword',
          matched_terms: terms,
          shared_tokens: sharedArr,
          overlap_score: semanticTopScore,
          source_ref: `wiki:${slug}`,
          reason: `Wiki ${slug} targets overlapping keyword(s) (${terms.slice(0, 3).join(', ')}) sharing core tokens [${sharedArr.join(', ')}].`,
        })
      }

      if (competitorTerms.length > 0) {
        const terms = competitorTerms.slice(0, 5)
        const sharedArr = Array.from(competitorShared)
        softConflicts.push({
          site,
          source: 'wiki_site',
          match_type: 'competitor_overlap',
          matched_terms: terms,
          shared_tokens: sharedArr,
          overlap_score: 85,
          source_ref: `wiki:${slug}`,
          reason: `Wiki ${slug} already tracks competitor/brand term(s) (${terms.join(', ')}) referenced in seed.`,
        })
      }

      if (semanticTerms.length === 0 && competitorTerms.length === 0 && seedSoftPairs.length >= 2) {
        const summaryPairs = extractMeaningfulSoftTokenPairs(`${page.title ?? ''} ${page.summary ?? ''}`)
        const summaryNormSet = new Set(summaryPairs.map((p) => p.norm))
        const shared = seedSoftPairs.filter((p) => summaryNormSet.has(p.norm)).map((p) => p.raw)
        const minSummaryHits = Math.max(2, Math.ceil(seedSoftPairs.length * 0.5))
        if (shared.length >= minSummaryHits) {
          softConflicts.push({
            site,
            source: 'wiki_site',
            match_type: 'wiki_summary',
            matched_terms: [page.title ?? slug],
            shared_tokens: shared,
            overlap_score: Math.min(72, 40 + shared.length * 12),
            source_ref: `wiki:${slug}`,
            reason: `Wiki ${slug} summary overlaps with seed core tokens [${shared.join(', ')}].`,
          })
        }
      }
    }

    // 2. Console fleet tracked keywords & competitors soft-conflict detection
    let trackedKeywordsChecked = 0
    const trackedCompetitors: FleetTrackedCompetitor[] = []
    for (const outcome of seoSettled) {
      if (outcome.status !== 'fulfilled' || !outcome.value.pid) continue
      const { pid, queries, competitors } = outcome.value
      trackedKeywordsChecked += queries.length
      trackedCompetitors.push(...competitors)

      const matchedQueries: string[] = []
      const sharedQueryTokens = new Set<string>()
      let topQueryScore = 0

      for (const q of queries) {
        const qSlug = hyphenSlug(q)
        if (!qSlug) continue
        const qNormSet = new Set(extractMeaningfulSoftTokenPairs(q).map((p) => p.norm))
        const shared = seedSoftPairs.filter((p) => qNormSet.has(p.norm)).map((p) => p.raw)
        if (qSlug === seedSlug) {
          matchedQueries.push(q)
          for (const s of shared) sharedQueryTokens.add(s)
          topQueryScore = Math.max(topQueryScore, 95)
        } else if (shared.length >= 2) {
          matchedQueries.push(q)
          for (const s of shared) sharedQueryTokens.add(s)
          topQueryScore = Math.max(topQueryScore, Math.min(88, 50 + shared.length * 15))
        }
      }

      if (matchedQueries.length > 0) {
        const terms = matchedQueries.slice(0, 5)
        const sharedArr = Array.from(sharedQueryTokens)
        softConflicts.push({
          site: pid,
          source: 'tracked_keyword',
          match_type: 'semantic_keyword',
          matched_terms: terms,
          shared_tokens: sharedArr,
          overlap_score: topQueryScore,
          source_ref: `console:${pid}/seo`,
          reason: `Console tracked/GSC queries for ${pid} (${terms.slice(0, 3).join(', ')}) overlap on core tokens [${sharedArr.join(', ')}].`,
        })
      }

      const matchedCompNames: string[] = []
      const matchedCompTokens: string[] = []
      for (const comp of competitors) {
        const domainRoot = (comp.domain.split('.')[0] ?? '').toLowerCase()
        const nameNorm = normalizeSoftToken(comp.name)
        const rootNorm = normalizeSoftToken(domainRoot)
        const hit =
          (domainRoot.length >= 5 && (seedSoftNormSet.has(rootNorm) || seedSlug.includes(domainRoot))) ||
          (nameNorm.length >= 5 && seedSoftNormSet.has(nameNorm))
        if (hit) {
          matchedCompNames.push(comp.domain)
          if (domainRoot) matchedCompTokens.push(domainRoot)
        }
      }
      if (matchedCompNames.length > 0) {
        softConflicts.push({
          site: pid,
          source: 'tracked_competitor',
          match_type: 'competitor_overlap',
          matched_terms: matchedCompNames.slice(0, 5),
          shared_tokens: Array.from(new Set(matchedCompTokens)),
          overlap_score: 85,
          source_ref: `console:${pid}/seo`,
          reason: `Seed targets competitor (${matchedCompNames.slice(0, 3).join(', ')}) already tracked by ${pid}.`,
        })
      }
    }

    softConflicts.sort(
      (a, b) => b.overlap_score - a.overlap_score || a.site.localeCompare(b.site) || a.source.localeCompare(b.source),
    )

    return {
      checked: true,
      existing_count: projects.length,
      routes_checked: routesChecked,
      wiki_sites_checked: wikiPages.length,
      tracked_keywords_checked: trackedKeywordsChecked,
      conflicts,
      soft_conflicts: softConflicts,
      tracked_competitors: trackedCompetitors,
    }
  } catch (err) {
    return {
      checked: false,
      portfolio_unverified: true,
      error: err instanceof Error ? err.message : String(err),
      existing_count: 0,
      conflicts: [],
      soft_conflicts: [],
    }
  }
}

const DISCOVER_SUGGEST_SPEC: CommandSpec = {
  id: 'discover.suggest',
  path: ['discover', 'suggest'],
  summary: 'Expand real-time long-tail keyword ideas via Google Autocomplete (zero-cost)',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Seed keyword to expand' },
      expand: { type: 'boolean', description: 'Expand with modifier prefixes/suffixes (free, best, online, generator, checker, how to)' },
      lang: { type: 'string', description: 'Language code (default: en)' },
      country: { type: 'string', description: 'Country code (default: us)' },
    },
    required: ['query'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      count: { type: 'number' },
      suggestions: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Capturing real-time long-tail search intent and emerging terms before full keyword research'],
  avoidWhen: [],
  examples: ['aisaaskit discover suggest --query "faq schema generator" --expand'],
}

const DISCOVER_PAIN_SPEC: CommandSpec = {
  id: 'discover.pain',
  path: ['discover', 'pain'],
  summary: 'Mine real user pain points and OSS demand from Hacker News, GitHub, and Reddit (zero-cost)',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Topic or problem space to search' },
      limit: { type: 'number', description: 'Max items per source (1..20, default: 8)' },
      'timeout-ms': { type: 'number', description: 'Per-source HTTP timeout in milliseconds (default: 4000)' },
    },
    required: ['query'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      total: { type: 'number' },
      filtered_irrelevant_count: { type: 'number' },
      filtered_noise_count: { type: 'number' },
      signals: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Validating real developer/user pain points and open-source demand for a new tool or AI SaaS idea'],
  avoidWhen: [],
  examples: ['aisaaskit discover pain --query "llms.txt generator" --limit 6'],
}

const DISCOVER_DOMAIN_SPEC: CommandSpec = {
  id: 'discover.domain',
  path: ['discover', 'domain'],
  summary: 'Check domain availability via RDAP + DNS fallback (zero-cost)',
  inputSchema: {
    type: 'object',
    properties: {
      names: { type: 'string', description: 'Comma-separated domain names (e.g. a.com,b.app)' },
      seed: { type: 'string', description: 'Auto-generate candidate domains from a keyword seed' },
      'available-only': { type: 'boolean', description: 'Return only domains verified as available' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      total_checked: { type: 'number' },
      checked_count: { type: 'number' },
      available_count: { type: 'number' },
      available_only: { type: 'boolean' },
      domains: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking exact-match or brandable domain availability before scaffolding a new site'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover domain --seed "faq schema"',
    'aisaaskit discover domain --names "a.com,b.app" --available-only --json',
  ],
}

const DISCOVER_SPY_SPEC: CommandSpec = {
  id: 'discover.spy',
  path: ['discover', 'spy'],
  summary: 'Inspect one or multiple competitor sites (--urls batch mode) for monetization (AdSense/Paddle/Stripe), ads.txt, tech stack, and GEO/SEO posture',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Competitor URL (https://...); repeatable for batch mode' },
      urls: {
        type: 'string',
        description:
          'Comma-, whitespace-, or newline-separated list of competitor URLs to spy concurrently (max 10 unique URLs)',
      },
      concurrency: {
        type: 'number',
        description: 'Concurrent fetches in batch mode (default: 3, max: 5)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      http_status: { type: 'number' },
      blocked_by_waf: { type: 'boolean' },
      waf_provider: { type: ['string', 'null'] },
      waf_reason: { type: ['string', 'null'] },
      unverified: { type: 'boolean' },
      monetization: { type: 'array' },
      pricing_signals: { type: ['object', 'null'] },
      tech_stack: { type: 'array' },
      seo_geo: { type: ['object', 'null'] },
      batch: { type: 'boolean' },
      total: { type: 'number' },
      succeeded: { type: 'number' },
      failed: { type: 'number' },
      results: { type: 'array' },
      comparison: { type: 'object' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying how top-ranking competitors monetize and finding SEO/GEO weaknesses to beat them'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover spy --url https://shopguard.com',
    'aisaaskit discover spy --urls https://a.com,https://b.com,https://c.com --concurrency 3 --json',
  ],
}

export const TRADEMARK_REDLINES: ReadonlyArray<{ term: string; reason: string }> = [
  { term: 'wordle', reason: 'NYT registered trademark — do not use in domain or product brand' },
  { term: 'jeopardy', reason: 'Sony/Jeopardy Productions registered trademark' },
  { term: 'family-feud', reason: 'Fremantle registered trademark' },
  { term: 'yahtzee', reason: 'Hasbro registered trademark' },
  { term: 'scrabble', reason: 'Hasbro/Mattel registered trademark' },
  { term: 'monopoly', reason: 'Hasbro registered trademark' },
  { term: 'uno', reason: 'Mattel registered trademark' },
  { term: 'phase-10', reason: 'Mattel registered trademark' },
  { term: 'dry-january', reason: 'Alcohol Change UK registered trademark' },
  { term: '75-hard', reason: 'Andy Frisella / 75 Hard registered trademark — avoid in domain or product brand' },
  { term: 'gta6', reason: 'Rockstar Games trademark + heavy media lock-in' },
  { term: 'roblox', reason: 'Roblox Corp trademark + minors compliance overhead' },
]

export function checkTrademarks(text: string): Array<{ term: string; reason: string }> {
  const normalized = hyphenSlug(text)
  const tokens = new Set(normalized.split('-').filter(Boolean))
  const hits: Array<{ term: string; reason: string }> = []
  for (const rule of TRADEMARK_REDLINES) {
    if (rule.term.includes('-')) {
      if (normalized.includes(rule.term)) hits.push(rule)
    } else if (tokens.has(rule.term) || normalized === rule.term) {
      hits.push(rule)
    }
  }
  return hits
}

const IGNORED_LOCAL_PAGE_ENTRIES = new Set([
  'index',
  '404',
  '500',
  'about',
  'pricing',
  'privacy',
  'privacy-policy',
  'terms',
  'terms-of-service',
  'contact',
  'login',
  'signin',
  'signup',
  'account',
  'refunds',
  'api',
  'tools',
  'games',
  'blog',
  'docs',
  'auth',
])

export function collectExistingPortfolioSlugs(excludeDir?: string): Set<string> {
  const slugs = new Set<string>()
  if (!excludeDir || !existsSync(excludeDir)) return slugs

  const gamesJson = resolve(excludeDir, 'content', 'games.json')
  if (existsSync(gamesJson)) {
    try {
      const parsed = JSON.parse(readFileSync(gamesJson, 'utf8')) as {
        games?: Array<{ slug?: string; solverSlug?: string }>
      }
      for (const g of parsed.games ?? []) {
        if (g.slug) slugs.add(hyphenSlug(g.slug))
        if (g.solverSlug) {
          slugs.add(hyphenSlug(g.solverSlug))
          slugs.add(hyphenSlug(g.solverSlug.replace(/-solver$/, '')))
        }
      }
    } catch {
      // ignore malformed json
    }
  }

  const scanDirs: Array<{ parts: string[]; filterGeneric: boolean }> = [
    { parts: ['content', 'pages', 'tools'], filterGeneric: false },
    { parts: ['content', 'pages', 'games'], filterGeneric: false },
    { parts: ['web', 'src', 'pages'], filterGeneric: true },
    { parts: ['web', 'src', 'pages', 'tools'], filterGeneric: false },
    { parts: ['web', 'src', 'pages', 'games'], filterGeneric: false },
    { parts: ['src', 'pages'], filterGeneric: true },
    { parts: ['src', 'pages', 'tools'], filterGeneric: false },
    { parts: ['src', 'pages', 'games'], filterGeneric: false },
    { parts: ['public', 'games'], filterGeneric: false },
    { parts: ['games'], filterGeneric: false },
  ]

  for (const { parts, filterGeneric } of scanDirs) {
    const dir = resolve(excludeDir, ...parts)
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue
    for (const entry of readdirSync(dir)) {
      if (
        entry.startsWith('[') ||
        entry.startsWith('_') ||
        entry.startsWith('.') ||
        entry === 'index.html' ||
        entry === 'index.astro' ||
        entry === 'index.tsx' ||
        entry === 'index.ts'
      ) {
        continue
      }
      const clean = hyphenSlug(entry.replace(/\.(html|astro|mdx?|tsx|ts)$/, ''))
      if (!clean) continue
      if (filterGeneric && IGNORED_LOCAL_PAGE_ENTRIES.has(clean)) continue
      slugs.add(clean)
      slugs.add(clean.replace(/-solver$/, ''))
    }
  }
  return slugs
}

export interface NicheCandidateReport {
  slug: string
  score: number
  trademark_hits: Array<{ term: string; reason: string }>
  overlaps_portfolio: boolean
  solver_to_game_fit: boolean
  verdict: 'recommended' | 'caution' | 'blocked'
  reasons: string[]
}

export function evaluateNiches(input: {
  topic: string
  candidates?: string[]
  excludeDir?: string
  template?: 'game-portal' | 'tool-first'
}): {
  topic: string
  template: 'game-portal' | 'tool-first'
  recommended: NicheCandidateReport[]
  candidates: NicheCandidateReport[]
  blocked_trademarks: Array<{ slug: string; hits: Array<{ term: string; reason: string }> }>
  overlaps: string[]
} {
  const template = input.template ?? 'game-portal'
  const existing = collectExistingPortfolioSlugs(input.excludeDir)
  const puzzleHints =
    /puzzle|grid|logic|solver|sort|chess|maze|block|card|number|hitori|akari|light-up|futoshiki|kakuro|hashi|slitherlink|nonogram|kenken|nurikabe/i

  const reports: NicheCandidateReport[] = []
  const blockedTrademarks: Array<{ slug: string; hits: Array<{ term: string; reason: string }> }> = []
  const overlaps: string[] = []
  const rawCandidates =
    input.candidates && input.candidates.length > 0 ? input.candidates : [input.topic]

  for (const raw of rawCandidates) {
    const slug = hyphenSlug(raw)
    if (!slug) continue
    const trademarkHits = checkTrademarks(slug)
    const overlapsPortfolio = existing.has(slug) || existing.has(`${slug}-solver`)
    const solverToGameFit = puzzleHints.test(`${input.topic} ${slug}`)
    const reasons: string[] = []
    let score = 60

    if (trademarkHits.length > 0) {
      score = 0
      blockedTrademarks.push({ slug, hits: trademarkHits })
      reasons.push(`Trademark redline: ${trademarkHits.map((h) => h.term).join(', ')}`)
      if (overlapsPortfolio) {
        overlaps.push(slug)
        reasons.push('Overlaps with existing portfolio tool/game')
      }
    } else {
      if (overlapsPortfolio) {
        score -= 40
        overlaps.push(slug)
        reasons.push('Overlaps with existing portfolio tool/game')
      }
      if (solverToGameFit && template === 'game-portal') {
        score += 25
        reasons.push('Strong Solver-to-Game dual-mode funnel fit')
      }
      if (slug.length >= 4 && slug.length <= 24) {
        score += 10
        reasons.push('Clean, concise URL slug length')
      }
      if (!overlapsPortfolio) {
        reasons.push('Zero trademark conflicts and zero portfolio overlap')
      }
    }

    const verdict: NicheCandidateReport['verdict'] =
      trademarkHits.length > 0 ? 'blocked' : overlapsPortfolio || score < 60 ? 'caution' : 'recommended'

    reports.push({
      slug,
      score: Math.max(0, Math.min(100, score)),
      trademark_hits: trademarkHits,
      overlaps_portfolio: overlapsPortfolio,
      solver_to_game_fit: solverToGameFit,
      verdict,
      reasons,
    })
  }

  reports.sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug))
  return {
    topic: input.topic,
    template,
    recommended: reports.filter((r) => r.verdict === 'recommended'),
    candidates: reports,
    blocked_trademarks: blockedTrademarks,
    overlaps: [...new Set(overlaps)].sort(),
  }
}

export interface SerpResultItem {
  position: number
  title: string
  domain: string
  url: string
  kind:
    | 'ugc_forum'
    | 'editorial_blog'
    | 'emd_competitor'
    | 'game_portal'
    | 'dictionary_reference'
    | 'authority_giant'
    | 'other'
}

const AUTHORITY_GIANT_DOMAIN_RE =
  /(?:^|\.)(?:wikipedia\.org|microsoft\.com|cloudflare\.com|google\.com|apple\.com|mozilla\.org|amazon\.com|aws\.amazon\.com|adobe\.com|canva\.com|hubspot\.com|shopify\.com|stripe\.com|semrush\.com|ahrefs\.com|moz\.com|forbes\.com|ibm\.com|oracle\.com|cisco\.com|w3\.org|web\.dev|ietf\.org|owasp\.org|cloudflare\.net|github\.io|gov|edu|ac\.uk)$/i

const DICTIONARY_TRANSLATION_DOMAIN_RE =
  /(?:^|\.)(?:dictionary\.cambridge\.org|iciba\.com|dict\.cn|youdao\.com|merriam-webster\.com|oxfordlearnersdictionaries\.com|oed\.com|collinsdictionary\.com|dictionary\.com|thesaurus\.com|ldoceonline\.com|macmillandictionary\.com|vocabulary\.com|thefreedictionary\.com|wordreference\.com|linguee\.com|reverso\.net|wiktionary\.org|urbandictionary\.com|deepl\.com|fanyi\.baidu\.com|translate\.baidu\.com|fanyi\.qq\.com|fanyi\.sogou\.com|haici\.com|hjenglish\.com)$/i

const DICTIONARY_TRANSLATION_URL_RE =
  /^https?:\/\/(?:(?:[^/]+\.)?bing\.com\/dict(?:\/|$|\?)|translate\.google\.[^/]+(?:\/|$|\?))/i

const DICTIONARY_TITLE_CUE_RE =
  /(?:是什么意思|在线翻译|在线词典|词典|音标|例句|\b(?:english meaning|dictionary|thesaurus|definition of|meaning of|pronunciation|synonyms|antonyms)\b)/i

export function isDictionaryOrTranslationResult(domain: string, url?: string): boolean {
  const cleanDomain = domain.trim().toLowerCase().replace(/^www\./, '')
  if (cleanDomain && DICTIONARY_TRANSLATION_DOMAIN_RE.test(cleanDomain)) return true
  if (cleanDomain && /^translate\.google\./i.test(cleanDomain)) return true
  if (url && DICTIONARY_TRANSLATION_URL_RE.test(url.trim())) return true
  return false
}

export function classifySerpDomain(
  domain: string,
  query: string,
  url?: string,
): SerpResultItem['kind'] {
  const d = domain.toLowerCase()
  if (isDictionaryOrTranslationResult(d, url)) {
    return 'dictionary_reference'
  }
  if (/(?:reddit\.com|quora\.com|youtube\.com|pinterest\.|facebook\.com|stackexchange\.com|fandom\.com|github\.com)/.test(d)) {
    return 'ugc_forum'
  }
  if (/(?:poki\.com|crazygames\.com|itch\.io|coolmathgames\.com|nytimes\.com|puzzle-)/.test(d)) {
    return 'game_portal'
  }
  if (AUTHORITY_GIANT_DOMAIN_RE.test(d)) {
    return 'authority_giant'
  }
  const queryTokens = hyphenSlug(query).split('-').filter((t) => t.length >= 4)
  if (queryTokens.length > 0 && queryTokens.every((t) => d.includes(t))) {
    return 'emd_competitor'
  }
  if (/(?:medium\.com|wikihow\.com|blog|guide|tips)/.test(d)) {
    return 'editorial_blog'
  }
  return 'other'
}

export function computeSerpWeaknessScore(results: readonly SerpResultItem[]): number {
  const nonDict = results.filter(
    (r) => r.kind !== 'dictionary_reference' && !isDictionaryOrTranslationResult(r.domain, r.url),
  )
  if (nonDict.length === 0) return 0
  let pts = 0
  for (const r of nonDict) {
    if (r.kind === 'ugc_forum') pts += 12
    else if (r.kind === 'editorial_blog') pts += 10
    else if (r.kind === 'other') pts -= 2
    else if (r.kind === 'game_portal') pts -= 4
    else if (r.kind === 'emd_competitor') pts -= 8
    else if (r.kind === 'authority_giant') pts -= 9
  }
  return Math.max(0, Math.min(100, Math.round(50 + pts)))
}

export interface SerpQualityAssessment {
  degraded: boolean
  reason?: string
  dictionary_count: number
  dictionary_ratio: number
  cjk_locale_mismatch_count: number
  multi_word_coverage_ratio: number
  effective_weakness_score: number
  warning?: string
}

export function assessSerpQuality(
  results: readonly SerpResultItem[],
  query: string,
): SerpQualityAssessment {
  if (results.length === 0) {
    return {
      degraded: true,
      reason: 'empty_serp',
      dictionary_count: 0,
      dictionary_ratio: 0,
      cjk_locale_mismatch_count: 0,
      multi_word_coverage_ratio: 0,
      effective_weakness_score: 0,
      warning: 'No SERP results returned; competition is unverified (verify via OpenSEO MCP).',
    }
  }

  const isDict = (r: SerpResultItem) =>
    r.kind === 'dictionary_reference' || isDictionaryOrTranslationResult(r.domain, r.url)

  const dictionaryCount = results.filter(isDict).length
  const dictionaryRatio = dictionaryCount / results.length
  const top3DictCount = results.slice(0, 3).filter(isDict).length
  const nonDictResults = results.filter((r) => !isDict(r))

  const englishQuery = isEnglishOnlyQuery(query)
  const cjkRe = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/
  const cjkMismatchCount = englishQuery ? results.filter((r) => cjkRe.test(r.title)).length : 0
  const cjkRatio = cjkMismatchCount / results.length

  const { rawTokens } = tokenizeSeedForPain(query)
  const isMultiWordSeed = rawTokens.length >= 2
  const definitionTitleCount = results.filter((r) => DICTIONARY_TITLE_CUE_RE.test(r.title)).length

  let multiTokenMatchCount = 0
  for (const r of nonDictResults) {
    const tokenSet = buildTokenSet(`${r.title} ${r.url} ${r.domain}`)
    const matched = rawTokens.filter((t) => tokenSet.has(t) || tokenSet.has(stemSimpleToken(t)))
    if (matched.length >= 2) {
      multiTokenMatchCount++
    }
  }

  const multiWordCoverageRatio = isMultiWordSeed ? multiTokenMatchCount / results.length : 1

  let degraded = false
  let reason: string | undefined

  if (dictionaryCount === results.length || dictionaryRatio >= 0.5 || top3DictCount >= 2) {
    degraded = true
    reason = 'dictionary_or_single_token_fallback'
  } else if (
    isMultiWordSeed &&
    (dictionaryCount >= 1 || definitionTitleCount >= Math.ceil(results.length / 2)) &&
    multiTokenMatchCount === 0
  ) {
    degraded = true
    reason = 'dictionary_or_single_token_fallback'
  } else if (englishQuery && cjkRatio >= 0.5) {
    degraded = true
    reason = 'locale_mismatch_fallback'
  } else if (isMultiWordSeed && multiWordCoverageRatio < 0.3) {
    degraded = true
    reason = 'dictionary_or_single_token_fallback'
  }

  const rawWeakness = computeSerpWeaknessScore(results)
  const effectiveWeakness = degraded
    ? nonDictResults.length === 0
      ? 0
      : Math.min(50, rawWeakness)
    : rawWeakness

  const warning = degraded
    ? reason === 'locale_mismatch_fallback'
      ? `SERP results degraded (locale_mismatch_fallback: ${cjkMismatchCount}/${results.length} non-English titles for English seed "${query}"); weakness score neutralized to ${effectiveWeakness}. Verify real US/EN SERP via OpenSEO MCP.`
      : `SERP results degraded (dictionary_or_single_token_fallback: ${dictionaryCount}/${results.length} dictionary/translation hits, ${Math.round(multiWordCoverageRatio * 100)}% multi-word coverage for "${query}"); weakness score neutralized to ${effectiveWeakness}. Verify real competition via OpenSEO MCP.`
    : undefined

  return {
    degraded,
    ...(reason ? { reason } : {}),
    dictionary_count: dictionaryCount,
    dictionary_ratio: Number(dictionaryRatio.toFixed(2)),
    cjk_locale_mismatch_count: cjkMismatchCount,
    multi_word_coverage_ratio: Number(multiWordCoverageRatio.toFixed(2)),
    effective_weakness_score: effectiveWeakness,
    ...(warning ? { warning } : {}),
  }
}

export interface KeywordMetrics {
  search_volume?: number
  keyword_difficulty?: number
  cpc_usd?: number
  competition?: number
  competition_level?: string
  main_intent?: string
}

function isAntiBotOrCaptchaHtml(html: string): boolean {
  return (
    /<title>\s*(?:captcha|verify you are human|just a moment|robot or human|security check|ddg[-\s]*captcha)/i.test(
      html,
    ) || /class=["'][^"']*anomaly-modal/i.test(html)
  )
}

const CN_PORTAL_DOMAINS_RE =
  /(?:^|\.)(?:baidu\.com|zhihu\.com|csdn\.net|sogou\.com|so\.com|jianshu\.com|cnblogs\.com|163\.com|sina\.com\.cn|qq\.com)$/i

function isEnglishOnlyQuery(query: string): boolean {
  return /[a-zA-Z]/.test(query) && !/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(query)
}

function pushOrganicSerpItem(
  items: SerpResultItem[],
  seenUrls: Set<string>,
  rawHref: string,
  rawTitleHtml: string,
  query: string,
  skipHostRe?: RegExp,
  explicitDomain?: string,
): void {
  if (items.length >= 10) return
  const cleanExplicitDomain = explicitDomain
    ? explicitDomain
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/\/.*$/, '')
        .replace(/^www\./, '')
    : ''
  let href = decodeHtmlEntities(rawHref).trim()
  if (!href && cleanExplicitDomain) {
    href = `https://${cleanExplicitDomain}/`
  }
  let urlHost = ''
  try {
    const u = new URL(href)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return
    urlHost = u.hostname.replace(/^www\./, '').toLowerCase()
  } catch {
    return
  }
  const domain = cleanExplicitDomain || urlHost
  if (!domain || (skipHostRe && skipHostRe.test(domain))) return
  if (isEnglishOnlyQuery(query) && CN_PORTAL_DOMAINS_RE.test(domain)) return
  if (seenUrls.has(href)) return
  const title = decodeHtmlEntities(rawTitleHtml.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim())
  if (!title) return
  seenUrls.add(href)
  const classifyHref =
    cleanExplicitDomain && (urlHost === 'google.com' || urlHost.endsWith('.google.com'))
      ? `https://${domain}/`
      : href
  items.push({
    position: items.length + 1,
    title,
    domain,
    url: href,
    kind: classifySerpDomain(domain, query, classifyHref),
  })
}

export function parseDuckDuckGoHtml(html: string, query: string): SerpResultItem[] {
  if (isAntiBotOrCaptchaHtml(html)) return []
  const items: SerpResultItem[] = []
  const seenUrls = new Set<string>()
  const patterns = [
    /<a[^>]+class=["'][^"']*result__a[^"']*["'][^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    /<a[^>]+href=["']([^"']+)["'][^>]+class=["'][^"']*result-link[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi,
    /<a[^>]+class=["'][^"']*result-link[^"']*["'][^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
  ]

  for (const re of patterns) {
    for (const m of html.matchAll(re)) {
      if (items.length >= 10) break
      let rawHref = decodeHtmlEntities(m[1])
      if (rawHref.includes('/y.js') || rawHref.includes('ad_domain=')) continue
      if (rawHref.startsWith('//')) rawHref = `https:${rawHref}`
      const uddgMatch = /[?&]uddg=([^&]+)/.exec(rawHref)
      if (uddgMatch) {
        try {
          rawHref = decodeURIComponent(uddgMatch[1])
        } catch {
          // keep raw
        }
      }
      pushOrganicSerpItem(items, seenUrls, rawHref, m[2], query, /(?:^|\.)duckduckgo\.com$/i)
    }
    if (items.length > 0) break
  }
  return items
}

export function parseBraveSearchHtml(html: string, query: string): SerpResultItem[] {
  if (isAntiBotOrCaptchaHtml(html)) return []
  const items: SerpResultItem[] = []
  const seenUrls = new Set<string>()
  const re =
    /<div[^>]+class=["'][^"']*\bsnippet\b[^"']*["'][\s\S]*?<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  for (const m of html.matchAll(re)) {
    if (items.length >= 10) break
    const anchorInner = m[2]
    const titleInner =
      /<(?:div|span)[^>]+class=["'][^"']*(?:snippet-title|\btitle\b)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span)>/i.exec(
        anchorInner,
      )?.[1] ?? anchorInner
    pushOrganicSerpItem(items, seenUrls, m[1], titleInner, query, /(?:^|\.)brave\.com$/i)
  }
  return items
}

export function parseBingRss(xml: string, query: string): SerpResultItem[] {
  const items: SerpResultItem[] = []
  const seenUrls = new Set<string>()
  const itemRe = /<item>([\s\S]*?)<\/item>/gi
  for (const m of xml.matchAll(itemRe)) {
    if (items.length >= 10) break
    const block = m[1]
    const rawTitle = /<title>([\s\S]*?)<\/title>/i
      .exec(block)?.[1]
      ?.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1')
    const rawLink = /<link>([\s\S]*?)<\/link>/i
      .exec(block)?.[1]
      ?.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1')
    if (!rawTitle || !rawLink) continue
    pushOrganicSerpItem(items, seenUrls, rawLink, rawTitle, query, /(?:^|\.)bing\.com$/i)
  }
  return items
}

export function parseYahooSearchHtml(html: string, query: string): SerpResultItem[] {
  if (isAntiBotOrCaptchaHtml(html)) return []
  const items: SerpResultItem[] = []
  const seenUrls = new Set<string>()
  const re =
    /<h3[^>]+class=["'][^"']*\btitle\b[^"']*["'][^>]*>\s*<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  for (const m of html.matchAll(re)) {
    if (items.length >= 10) break
    let rawHref = decodeHtmlEntities(m[1])
    const ruMatch = /\/RU=([^/]+)\//.exec(rawHref)
    if (ruMatch) {
      try {
        rawHref = decodeURIComponent(ruMatch[1])
      } catch {
        // keep raw
      }
    }
    const cleanedTitle = m[2].replace(/<span[^>]*>[\s\S]*?<\/span>/gi, ' ')
    pushOrganicSerpItem(items, seenUrls, rawHref, cleanedTitle, query, /(?:^|\.)yahoo\.com$/i)
  }
  return items
}

export function parseBingHtml(html: string, query: string): SerpResultItem[] {
  if (isAntiBotOrCaptchaHtml(html)) return []
  const items: SerpResultItem[] = []
  const seenUrls = new Set<string>()
  const re = /<li[^>]+class=["'][^"']*\bb_algo\b[^"']*["'][\s\S]*?<h2[^>]*>\s*<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  for (const m of html.matchAll(re)) {
    if (items.length >= 10) break
    let rawHref = decodeHtmlEntities(m[1])
    const uParam = /[?&]u=a1([A-Za-z0-9_-]+)/.exec(rawHref)
    if (uParam) {
      try {
        const decoded = Buffer.from(uParam[1], 'base64url').toString('utf8')
        if (/^https?:\/\//.test(decoded)) rawHref = decoded
      } catch {
        // keep raw
      }
    }
    pushOrganicSerpItem(items, seenUrls, rawHref, m[2], query, /(?:^|\.)bing\.com$/i)
  }
  return items
}

interface QuantitativeSeoConfig {
  provider: 'openseo' | 'dataforseo'
  openseoUrl?: string
  openseoKey?: string
  dataforseoLogin?: string
  dataforseoPassword?: string
}

async function resolveQuantitativeSeoConfig(fetchImpl?: typeof fetch): Promise<QuantitativeSeoConfig | null> {
  // 1. Vault-first: read decrypted platform credentials from Console DB Credential Vault
  let openseoUrl: string | undefined
  let openseoKey: string | undefined
  const vault = await resolveVaultCredentials({
    keys: ['openseo_api_key'],
    env: 'production',
    fetchImpl,
  }).catch(() => null)
  const vaultOpenSeo = vault?.credentials?.openseo_api_key
  if (vaultOpenSeo?.payload?.value) {
    openseoKey = vaultOpenSeo.payload.value.trim()
    openseoUrl = (
      vaultOpenSeo.payload.base_url ||
      vaultOpenSeo.env_vars?.OPENSEO_API_URL ||
      'https://mcp.example.com'
    ).trim()
  }

  // 2. Offline/test fallback: process.env and ~/.config/aisaas/discover.json
  if (!openseoUrl) openseoUrl = process.env.OPENSEO_API_URL?.trim()
  if (!openseoKey) openseoKey = process.env.OPENSEO_API_KEY?.trim()
  let dataforseoLogin = process.env.DATAFORSEO_LOGIN?.trim()
  let dataforseoPassword = process.env.DATAFORSEO_PASSWORD?.trim()

  const discoverJsonPath = join(resolveHomeDir(), '.config', 'aisaas', 'discover.json')
  if ((!openseoUrl || !openseoKey || !dataforseoLogin || !dataforseoPassword) && existsSync(discoverJsonPath)) {
    try {
      const cfg = JSON.parse(readFileSync(discoverJsonPath, 'utf8')) as Record<string, unknown>
      const str = (keys: string[]) => {
        for (const k of keys) {
          const v = cfg[k]
          if (typeof v === 'string' && v.trim()) return v.trim()
        }
        return undefined
      }
      if (!openseoUrl) openseoUrl = str(['openseo_api_url', 'openseoApiUrl', 'OPENSEO_API_URL'])
      if (!openseoKey) openseoKey = str(['openseo_api_key', 'openseoApiKey', 'OPENSEO_API_KEY'])
      if (!dataforseoLogin) dataforseoLogin = str(['dataforseo_login', 'dataforseoLogin', 'DATAFORSEO_LOGIN'])
      if (!dataforseoPassword) {
        dataforseoPassword = str(['dataforseo_password', 'dataforseoPassword', 'DATAFORSEO_PASSWORD'])
      }
    } catch {
      // ignore invalid discover.json
    }
  }

  if (openseoUrl && openseoKey) {
    return { provider: 'openseo', openseoUrl: openseoUrl.replace(/\/+$/, ''), openseoKey }
  }
  if (dataforseoLogin && dataforseoPassword) {
    return { provider: 'dataforseo', dataforseoLogin, dataforseoPassword }
  }
  return null
}

function extractOptionalMetrics(obj: unknown): KeywordMetrics | undefined {
  if (!obj || typeof obj !== 'object') return undefined
  const rec = obj as Record<string, unknown>
  const info =
    rec.keyword_info && typeof rec.keyword_info === 'object'
      ? (rec.keyword_info as Record<string, unknown>)
      : undefined
  const props =
    rec.keyword_properties && typeof rec.keyword_properties === 'object'
      ? (rec.keyword_properties as Record<string, unknown>)
      : undefined

  const rawVol = rec.search_volume ?? rec.searchVolume ?? rec.volume ?? info?.search_volume ?? info?.searchVolume
  const rawKd =
    rec.keyword_difficulty ??
    rec.keywordDifficulty ??
    rec.kd ??
    rec.difficulty ??
    props?.keyword_difficulty ??
    props?.keywordDifficulty
  const rawCpc = rec.cpc_usd ?? rec.cpcUsd ?? rec.cpc ?? info?.cpc
  const rawComp = rec.competition ?? info?.competition
  const rawCompLevel = rec.competition_level ?? rec.competitionLevel ?? info?.competition_level ?? info?.competitionLevel
  const rawIntent =
    rec.main_intent ?? rec.mainIntent ?? rec.search_intent ?? rec.searchIntent ?? rec.intent

  const metrics: KeywordMetrics = {}
  if (rawVol !== undefined && rawVol !== null && Number.isFinite(Number(rawVol))) {
    metrics.search_volume = Number(rawVol)
  }
  if (rawKd !== undefined && rawKd !== null && Number.isFinite(Number(rawKd))) {
    metrics.keyword_difficulty = Number(rawKd)
  }
  if (rawCpc !== undefined && rawCpc !== null && Number.isFinite(Number(rawCpc))) {
    metrics.cpc_usd = Number(rawCpc)
  }
  if (rawComp !== undefined && rawComp !== null && typeof rawComp !== 'boolean' && Number.isFinite(Number(rawComp))) {
    metrics.competition = Number(rawComp)
  }
  if (typeof rawCompLevel === 'string' && rawCompLevel.trim()) {
    metrics.competition_level = rawCompLevel.trim().toUpperCase()
  }
  if (typeof rawIntent === 'string' && rawIntent.trim()) {
    metrics.main_intent = rawIntent.trim().toLowerCase()
  }
  return Object.keys(metrics).length > 0 ? metrics : undefined
}

const cachedOpenSeoProjectIdByUrl = new Map<string, string>()

function parseOpenSeoMcpPayload(rawText: string): Record<string, unknown> | null {
  let jsonText = rawText.trim()
  if (!jsonText) return null
  if (!jsonText.startsWith('{') && jsonText.includes('data:')) {
    const dataLines = jsonText
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.startsWith('{'))
    if (dataLines.length > 0) {
      jsonText = dataLines[dataLines.length - 1]
    }
  }
  try {
    const parsed = JSON.parse(jsonText) as {
      error?: unknown
      result?: {
        isError?: boolean
        structuredContent?: Record<string, unknown>
        content?: Array<{ text?: string }>
      }
    }
    if (parsed.error || parsed.result?.isError) return null
    if (parsed.result?.structuredContent && typeof parsed.result.structuredContent === 'object') {
      return parsed.result.structuredContent
    }
    const text = parsed.result?.content?.[0]?.text
    if (typeof text === 'string' && text.trim().startsWith('{')) {
      return JSON.parse(text) as Record<string, unknown>
    }
  } catch {
    return null
  }
  return null
}

function createOpenSeoMcpClient(
  cfg: QuantitativeSeoConfig,
  timeoutMs: number,
  fetchImpl: FetchLike,
): {
  mcpUrl: string
  callTool: (name: string, args: Record<string, unknown>, customTimeoutMs?: number) => Promise<Record<string, unknown> | null>
  resolveProjectId: () => Promise<string | undefined>
} | null {
  if (cfg.provider !== 'openseo' || !cfg.openseoUrl || !cfg.openseoKey) return null
  const mcpUrl = cfg.openseoUrl.endsWith('/mcp') ? cfg.openseoUrl : `${cfg.openseoUrl}/mcp`
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${cfg.openseoKey}`,
    'x-api-key': cfg.openseoKey,
    'user-agent': USER_AGENT,
  }
  const callTool = async (name: string, args: Record<string, unknown>, customTimeoutMs = timeoutMs) => {
    const res = await fetchWithTimeout(
      mcpUrl,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      },
      customTimeoutMs,
      fetchImpl,
    )
    if (!res.ok) return null
    return parseOpenSeoMcpPayload(await res.text())
  }
  const resolveProjectId = async (): Promise<string | undefined> => {
    let projectId = cachedOpenSeoProjectIdByUrl.get(mcpUrl)
    if (!projectId) {
      const projPayload = await callTool('list_projects', {}, Math.max(timeoutMs, 10_000))
      const projects = Array.isArray(projPayload?.projects) ? projPayload.projects : []
      const firstValid = projects.find(
        (p): p is { id: string } =>
          Boolean(p && typeof p === 'object' && typeof (p as Record<string, unknown>).id === 'string'),
      )
      if (!firstValid) return undefined
      projectId = firstValid.id
      cachedOpenSeoProjectIdByUrl.set(mcpUrl, projectId)
    }
    return projectId
  }
  return { mcpUrl, callTool, resolveProjectId }
}

const OPENSEO_KEYWORDS_BATCH_LIMIT = 700

export interface DiscoverKeywordMetricsRow {
  keyword: string
  cache_hit: boolean
  search_volume?: number
  keyword_difficulty?: number
  cpc_usd?: number
  competition?: number
  competition_level?: string
  main_intent?: string
  metrics?: KeywordMetrics
}

export interface DiscoverKeywordsReport {
  provider?: 'openseo'
  location_code: number
  language_code: string
  total: number
  fetched_count: number
  cache_hit_count: number
  missing_count: number
  mcp_calls: number
  elapsed_ms: number
  degraded: boolean
  degrade_reason?: string
  credits_charged?: number
  credits_remaining?: number
  keywords: DiscoverKeywordMetricsRow[]
}

export function parseDiscoverKeywordsInput(opts: {
  queriesRaw?: string
  filePath?: string
  positionals?: string[]
}): string[] {
  const chunks: string[] = []
  if (opts.queriesRaw) {
    chunks.push(opts.queriesRaw)
  }
  if (opts.filePath) {
    const content = readFileSync(opts.filePath, 'utf8')
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      chunks.push(trimmed)
    }
  }
  if (chunks.length === 0 && opts.positionals && opts.positionals.length > 0) {
    chunks.push(opts.positionals.join(','))
  }

  const deduped: string[] = []
  const seen = new Set<string>()
  for (const chunk of chunks) {
    for (const part of chunk.split(/[,\n;]+/)) {
      const cleaned = part.trim()
      if (!cleaned) continue
      const key = cleaned.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(cleaned)
    }
  }
  return deduped
}

async function fetchOpenSeoMcpKeywordMetricsBatch(
  cfg: QuantitativeSeoConfig,
  keywords: string[],
  opts: {
    locationCode: number
    languageCode: string
    timeoutMs: number
    fetchImpl: FetchLike
  },
): Promise<{
  ok: boolean
  byKeyword: Map<string, KeywordMetrics>
  mcpCalls: number
  creditsCharged?: number
  creditsRemaining?: number
  reason?: string
}> {
  const byKeyword = new Map<string, KeywordMetrics>()
  if (keywords.length === 0) {
    return { ok: true, byKeyword, mcpCalls: 0 }
  }
  const client = createOpenSeoMcpClient(cfg, opts.timeoutMs, opts.fetchImpl)
  if (!client) {
    return { ok: false, byKeyword, mcpCalls: 0, reason: 'missing_openseo_credentials' }
  }
  const projectId = await client.resolveProjectId()
  if (!projectId) {
    return { ok: false, byKeyword, mcpCalls: 0, reason: 'missing_openseo_project' }
  }

  let mcpCalls = 0
  let creditsChargedTotal = 0
  let hasCreditsCharged = false
  let creditsRemaining: number | undefined

  for (let i = 0; i < keywords.length; i += OPENSEO_KEYWORDS_BATCH_LIMIT) {
    const batch = keywords.slice(i, i + OPENSEO_KEYWORDS_BATCH_LIMIT)
    mcpCalls += 1
    const metricsPayload = await client.callTool(
      'get_keyword_metrics',
      {
        projectId,
        keywords: batch,
        locationCode: opts.locationCode,
        languageCode: opts.languageCode,
        includeMonthlyTrends: false,
        includeClickstreamData: false,
      },
      opts.timeoutMs,
    )
    if (!metricsPayload) {
      return {
        ok: false,
        byKeyword,
        mcpCalls,
        ...(hasCreditsCharged ? { creditsCharged: creditsChargedTotal } : {}),
        ...(creditsRemaining !== undefined ? { creditsRemaining } : {}),
        reason: 'openseo_mcp_failed',
      }
    }
    const rows = Array.isArray(metricsPayload.keywords) ? metricsPayload.keywords : []
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const rec = row as Record<string, unknown>
      const kw = typeof rec.keyword === 'string' ? rec.keyword.trim().toLowerCase() : ''
      if (!kw) continue
      const extracted = extractOptionalMetrics(rec)
      if (extracted) {
        byKeyword.set(kw, extracted)
      }
    }
    const meta =
      metricsPayload.meta && typeof metricsPayload.meta === 'object'
        ? (metricsPayload.meta as Record<string, unknown>)
        : undefined
    const charged = meta?.creditsCharged ?? meta?.credits_charged
    if (charged !== undefined && charged !== null && Number.isFinite(Number(charged))) {
      creditsChargedTotal += Number(charged)
      hasCreditsCharged = true
    }
    const remaining = meta?.creditsRemaining ?? meta?.credits_remaining
    if (remaining !== undefined && remaining !== null && Number.isFinite(Number(remaining))) {
      creditsRemaining = Number(remaining)
    }
  }

  return {
    ok: true,
    byKeyword,
    mcpCalls,
    ...(hasCreditsCharged ? { creditsCharged: creditsChargedTotal } : {}),
    ...(creditsRemaining !== undefined ? { creditsRemaining } : {}),
  }
}

export async function lookupKeywordsWithCache(opts: {
  keywords: string[]
  locationCode?: number
  languageCode?: string
  cacheDir?: string
  cacheTtlHours?: number
  timeoutMs?: number
  offline?: boolean
  noCache?: boolean
  dryRun?: boolean
  fetchImpl?: FetchLike
}): Promise<DiscoverKeywordsReport> {
  const startedAt = Date.now()
  const locationCode =
    typeof opts.locationCode === 'number' && Number.isFinite(opts.locationCode) && opts.locationCode > 0
      ? Math.trunc(opts.locationCode)
      : 2840
  const languageCode = (opts.languageCode?.trim() || 'en').toLowerCase()
  const ttlMs = (opts.cacheTtlHours ?? 24) * 3600 * 1000
  const cacheDir = opts.cacheDir
    ? resolve(opts.cacheDir)
    : join(resolveHomeDir(), '.config', 'aisaas', 'cache', 'keywords')
  const timeoutMs = opts.timeoutMs ?? 15_000
  const fetchImpl = opts.fetchImpl ?? fetch

  const cacheFileFor = (keyword: string): string => {
    const cacheKey = createHash('sha256')
      .update(`${locationCode}:${languageCode}:${keyword.trim().toLowerCase()}`)
      .digest('hex')
      .slice(0, 16)
    return join(cacheDir, `kw-${cacheKey}.json`)
  }

  const cachedByKey = new Map<string, KeywordMetrics>()
  const uncached: string[] = []

  for (const kw of opts.keywords) {
    const normalized = kw.trim().toLowerCase()
    let hit: KeywordMetrics | undefined
    if (!opts.noCache) {
      const cacheFile = cacheFileFor(kw)
      if (existsSync(cacheFile)) {
        try {
          const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
            cached_at?: number
            metrics?: KeywordMetrics
          }
          if (parsed.cached_at && Date.now() - parsed.cached_at < ttlMs && parsed.metrics) {
            hit = parsed.metrics
          }
        } catch {
          // ignore corrupt cache
        }
      }
    }
    if (hit) {
      cachedByKey.set(normalized, hit)
    } else {
      uncached.push(kw)
    }
  }

  let fetchedByKey = new Map<string, KeywordMetrics>()
  let mcpCalls = 0
  let degraded = false
  let degradeReason: string | undefined
  let provider: 'openseo' | undefined = cachedByKey.size > 0 ? 'openseo' : undefined
  let creditsCharged: number | undefined
  let creditsRemaining: number | undefined

  if (uncached.length > 0) {
    if (opts.offline) {
      degraded = true
      degradeReason = 'offline_mode_cache_miss'
    } else {
      const quantConfig = await resolveQuantitativeSeoConfig(fetchImpl)
      if (!quantConfig || quantConfig.provider !== 'openseo') {
        degraded = true
        degradeReason = 'missing_openseo_credentials'
      } else {
        provider = 'openseo'
        try {
          const batchRes = await fetchOpenSeoMcpKeywordMetricsBatch(quantConfig, uncached, {
            locationCode,
            languageCode,
            timeoutMs,
            fetchImpl,
          })
          mcpCalls = batchRes.mcpCalls
          fetchedByKey = batchRes.byKeyword
          creditsCharged = batchRes.creditsCharged
          creditsRemaining = batchRes.creditsRemaining
          if (!batchRes.ok) {
            degraded = true
            degradeReason = batchRes.reason ?? 'openseo_mcp_failed'
          }
          if (!opts.dryRun && fetchedByKey.size > 0) {
            mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
            const now = Date.now()
            for (const kw of uncached) {
              const metrics = fetchedByKey.get(kw.trim().toLowerCase())
              if (!metrics) continue
              const cacheFile = cacheFileFor(kw)
              const tmpCache = `${cacheFile}.${randomBytes(4).toString('hex')}.tmp`
              writeFileSync(
                tmpCache,
                JSON.stringify(
                  {
                    keyword: kw,
                    location_code: locationCode,
                    language_code: languageCode,
                    provider: 'openseo',
                    cached_at: now,
                    metrics,
                  },
                  null,
                  2,
                ),
                { encoding: 'utf8', mode: 0o600 },
              )
              renameSync(tmpCache, cacheFile)
            }
          }
        } catch (err) {
          degraded = true
          degradeReason = `openseo_mcp_error:${err instanceof Error ? err.message : String(err)}`
        }
      }
    }
  }

  let cacheHitCount = 0
  let fetchedCount = 0
  let missingCount = 0
  const rows: DiscoverKeywordMetricsRow[] = opts.keywords.map((kw) => {
    const normalized = kw.trim().toLowerCase()
    const cachedMetrics = cachedByKey.get(normalized)
    if (cachedMetrics) {
      cacheHitCount += 1
      return {
        keyword: kw,
        cache_hit: true,
        ...cachedMetrics,
        metrics: cachedMetrics,
      }
    }
    const fetchedMetrics = fetchedByKey.get(normalized)
    if (fetchedMetrics) {
      fetchedCount += 1
      return {
        keyword: kw,
        cache_hit: false,
        ...fetchedMetrics,
        metrics: fetchedMetrics,
      }
    }
    missingCount += 1
    return {
      keyword: kw,
      cache_hit: false,
    }
  })

  return {
    ...(provider ? { provider } : {}),
    location_code: locationCode,
    language_code: languageCode,
    total: rows.length,
    fetched_count: fetchedCount,
    cache_hit_count: cacheHitCount,
    missing_count: missingCount,
    mcp_calls: mcpCalls,
    elapsed_ms: Math.max(0, Date.now() - startedAt),
    degraded,
    ...(degradeReason ? { degrade_reason: degradeReason } : {}),
    ...(creditsCharged !== undefined ? { credits_charged: creditsCharged } : {}),
    ...(creditsRemaining !== undefined ? { credits_remaining: creditsRemaining } : {}),
    keywords: rows,
  }
}

async function fetchOpenSeoMcpKeywordMetrics(
  cfg: QuantitativeSeoConfig,
  query: string,
  timeoutMs: number,
  fetchImpl: FetchLike,
): Promise<KeywordMetrics | undefined> {
  const client = createOpenSeoMcpClient(cfg, timeoutMs, fetchImpl)
  if (!client) return undefined
  const projectId = await client.resolveProjectId()
  if (!projectId) return undefined

  const metricsPayload = await client.callTool('get_keyword_metrics', {
    projectId,
    keywords: [query],
    locationCode: 2840,
    languageCode: 'en',
    includeMonthlyTrends: false,
    includeClickstreamData: false,
  })
  const rows = Array.isArray(metricsPayload?.keywords) ? metricsPayload.keywords : []
  const exact =
    rows.find(
      (r) =>
        r &&
        typeof r === 'object' &&
        String((r as Record<string, unknown>).keyword ?? '').toLowerCase() === query.trim().toLowerCase(),
    ) ?? rows[0]
  return extractOptionalMetrics(exact)
}

async function fetchOpenSeoMcpSerp(
  cfg: QuantitativeSeoConfig,
  query: string,
  timeoutMs: number,
  fetchImpl: FetchLike,
): Promise<{ results: SerpResultItem[]; keyword_metrics?: KeywordMetrics } | null> {
  const client = createOpenSeoMcpClient(cfg, Math.max(timeoutMs, 25_000), fetchImpl)
  if (!client) return null
  const projectId = await client.resolveProjectId()
  if (!projectId) return null

  const serpPayload = await client.callTool(
    'get_serp_results',
    {
      projectId,
      queries: [{ keyword: query, locationCode: 2840, languageCode: 'en' }],
      depth: 10,
    },
    Math.max(timeoutMs, 25_000),
  )
  if (!serpPayload) return null

  let rawList: unknown[] = []
  if (Array.isArray(serpPayload.results)) {
    const matchedGroup =
      serpPayload.results.find(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          Array.isArray((entry as Record<string, unknown>).items) &&
          String((entry as Record<string, unknown>).keyword ?? '').toLowerCase() === query.trim().toLowerCase(),
      ) ??
      serpPayload.results.find(
        (entry) => entry && typeof entry === 'object' && Array.isArray((entry as Record<string, unknown>).items),
      )
    if (matchedGroup && typeof matchedGroup === 'object' && Array.isArray((matchedGroup as Record<string, unknown>).items)) {
      rawList = (matchedGroup as Record<string, unknown>).items as unknown[]
    } else {
      rawList = serpPayload.results
    }
  } else if (Array.isArray(serpPayload.items)) {
    rawList = serpPayload.items
  } else if (Array.isArray(serpPayload.organic)) {
    rawList = serpPayload.organic
  }

  const results: SerpResultItem[] = []
  const seen = new Set<string>()
  for (const row of rawList) {
    if (!row || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    if (typeof r.type === 'string' && r.type !== 'organic') continue
    const url = typeof r.url === 'string' ? r.url : ''
    const title = typeof r.title === 'string' ? r.title : ''
    const domain = typeof r.domain === 'string' ? r.domain : undefined
    if ((url || domain) && title) {
      pushOrganicSerpItem(results, seen, url, title, query, undefined, domain)
    }
  }
  if (results.length === 0) return null
  const keywordMetrics = extractOptionalMetrics(serpPayload.metrics ?? serpPayload.keyword_metrics)
  return { results, ...(keywordMetrics ? { keyword_metrics: keywordMetrics } : {}) }
}

async function queryQuantitativeSerpProvider(
  cfg: QuantitativeSeoConfig,
  query: string,
  timeoutMs: number,
  fetchImpl: FetchLike,
): Promise<{ provider: 'openseo' | 'dataforseo'; results: SerpResultItem[]; keyword_metrics?: KeywordMetrics } | null> {
  if (cfg.provider === 'openseo' && cfg.openseoUrl && cfg.openseoKey) {
    // 1. Primary path: OpenSEO MCP /mcp tools/call get_serp_results
    try {
      const mcpSerp = await fetchOpenSeoMcpSerp(cfg, query, timeoutMs, fetchImpl)
      if (mcpSerp && mcpSerp.results.length > 0) {
        return {
          provider: 'openseo',
          results: mcpSerp.results,
          ...(mcpSerp.keyword_metrics ? { keyword_metrics: mcpSerp.keyword_metrics } : {}),
        }
      }
    } catch {
      // fall through to legacy REST fallback for custom proxies/tests
    }

    // 2. Legacy REST fallback (custom self-hosted REST adapters)
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${cfg.openseoKey}`,
      'x-api-key': cfg.openseoKey,
      'user-agent': USER_AGENT,
    }
    const [serpSettled, metricsSettled] = await Promise.allSettled([
      fetchWithTimeout(
        `${cfg.openseoUrl}/serp`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ query, keyword: query, queries: [query], location_code: 2840, language_code: 'en', depth: 10 }),
        },
        timeoutMs,
        fetchImpl,
      ),
      fetchWithTimeout(
        `${cfg.openseoUrl}/keywords/metrics`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ keyword: query, keywords: [query], location_code: 2840, language_code: 'en' }),
        },
        timeoutMs,
        fetchImpl,
      ),
    ])

    if (serpSettled.status !== 'fulfilled' || !serpSettled.value.ok) return null
    const sJson = (await serpSettled.value.json()) as Record<string, unknown>
    const rawList =
      (Array.isArray(sJson.results) ? sJson.results : undefined) ??
      (Array.isArray(sJson.items) ? sJson.items : undefined) ??
      (Array.isArray(sJson.organic) ? sJson.organic : undefined) ??
      []

    const results: SerpResultItem[] = []
    const seen = new Set<string>()
    for (const row of rawList) {
      if (!row || typeof row !== 'object') continue
      const r = row as Record<string, unknown>
      if (typeof r.type === 'string' && r.type !== 'organic') continue
      const url = typeof r.url === 'string' ? r.url : ''
      const title = typeof r.title === 'string' ? r.title : ''
      if (url && title) {
        pushOrganicSerpItem(results, seen, url, title, query)
      }
    }
    if (results.length === 0) return null

    let keywordMetrics = extractOptionalMetrics(sJson.metrics ?? sJson.keyword_metrics)
    if (!keywordMetrics && metricsSettled.status === 'fulfilled' && metricsSettled.value.ok) {
      try {
        const mJson = (await metricsSettled.value.json()) as Record<string, unknown>
        const firstRow =
          (Array.isArray(mJson.metrics) ? mJson.metrics[0] : undefined) ??
          (Array.isArray(mJson.keywords) ? mJson.keywords[0] : undefined) ??
          (Array.isArray(mJson.items) ? mJson.items[0] : undefined) ??
          (Array.isArray(mJson.data) ? mJson.data[0] : undefined) ??
          mJson
        keywordMetrics = extractOptionalMetrics(firstRow)
      } catch {
        // optional metrics
      }
    }
    return { provider: 'openseo', results, ...(keywordMetrics ? { keyword_metrics: keywordMetrics } : {}) }
  }

  if (cfg.provider === 'dataforseo' && cfg.dataforseoLogin && cfg.dataforseoPassword) {
    const basic = Buffer.from(`${cfg.dataforseoLogin}:${cfg.dataforseoPassword}`).toString('base64')
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Basic ${basic}`,
    }
    const [serpSettled, metricsSettled] = await Promise.allSettled([
      fetchWithTimeout(
        'https://api.dataforseo.com/v3/serp/google/organic/live/regular',
        {
          method: 'POST',
          headers,
          body: JSON.stringify([{ keyword: query, location_code: 2840, language_code: 'en', depth: 10 }]),
        },
        timeoutMs,
        fetchImpl,
      ),
      fetchWithTimeout(
        'https://api.dataforseo.com/v3/dataforseo_labs/google/keyword_overview/live',
        {
          method: 'POST',
          headers,
          body: JSON.stringify([{ keywords: [query], location_code: 2840, language_code: 'en' }]),
        },
        timeoutMs,
        fetchImpl,
      ),
    ])

    if (serpSettled.status !== 'fulfilled' || !serpSettled.value.ok) return null
    const sJson = (await serpSettled.value.json()) as {
      tasks?: Array<{ result?: Array<{ items?: Array<Record<string, unknown>> }> }>
    }
    const rawItems = sJson.tasks?.[0]?.result?.[0]?.items ?? []
    const results: SerpResultItem[] = []
    const seen = new Set<string>()
    for (const item of rawItems) {
      if (item.type && item.type !== 'organic') continue
      const url = typeof item.url === 'string' ? item.url : ''
      const title = typeof item.title === 'string' ? item.title : ''
      if (url && title) {
        pushOrganicSerpItem(results, seen, url, title, query)
      }
    }
    if (results.length === 0) return null

    let keywordMetrics: KeywordMetrics | undefined
    if (metricsSettled.status === 'fulfilled' && metricsSettled.value.ok) {
      try {
        const mJson = (await metricsSettled.value.json()) as {
          tasks?: Array<{ result?: Array<Record<string, unknown>> }>
        }
        const res0 = mJson.tasks?.[0]?.result?.[0]
        const item0 = Array.isArray(res0?.items) ? res0.items[0] : res0
        keywordMetrics = extractOptionalMetrics(item0)
      } catch {
        // optional metrics
      }
    }
    return { provider: 'dataforseo', results, ...(keywordMetrics ? { keyword_metrics: keywordMetrics } : {}) }
  }

  return null
}

export async function probeSerpWithCache(opts: {
  query: string
  dir?: string
  cacheDir?: string
  cacheTtlHours?: number
  timeoutMs?: number
  offline?: boolean
  dryRun?: boolean
  fetchImpl?: FetchLike
}): Promise<{
  query: string
  provider?: string
  cache_hit: boolean
  degraded: boolean
  serp_degraded: boolean
  degrade_reason?: string
  serp_degradation_reason?: string
  warning?: string
  results: SerpResultItem[]
  serp_weakness_score: number
  keyword_metrics?: KeywordMetrics
}> {
  const ttlMs = (opts.cacheTtlHours ?? 24) * 3600 * 1000
  const cacheDir = opts.cacheDir
    ? resolve(opts.cacheDir)
    : opts.dir
      ? resolve(opts.dir, '.aisaas', 'cache', 'discover')
      : join(resolveHomeDir(), '.config', 'aisaas', 'cache', 'serp')
  const cacheKey = createHash('sha256').update(opts.query.trim().toLowerCase()).digest('hex').slice(0, 16)
  const cacheFile = join(cacheDir, `serp-${cacheKey}.json`)

  if (existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
        cached_at?: number
        provider?: string
        results?: SerpResultItem[]
        keyword_metrics?: KeywordMetrics
      }
      if (cached.cached_at && Date.now() - cached.cached_at < ttlMs && Array.isArray(cached.results)) {
        const normalizedResults = cached.results.map((r) => ({
          ...r,
          kind: classifySerpDomain(r.domain, opts.query, r.url),
        }))
        const quality = assessSerpQuality(normalizedResults, opts.query)
        if (!quality.degraded || opts.offline) {
          let keywordMetrics = cached.keyword_metrics
          if (!keywordMetrics && !opts.offline) {
            const timeoutMs = opts.timeoutMs ?? 6000
            const fetchImpl = opts.fetchImpl ?? fetch
            try {
              const quantConfig = await resolveQuantitativeSeoConfig(fetchImpl)
              if (quantConfig?.provider === 'openseo') {
                keywordMetrics = await fetchOpenSeoMcpKeywordMetrics(
                  quantConfig,
                  opts.query,
                  Math.max(timeoutMs, 10_000),
                  fetchImpl,
                )
                if (keywordMetrics && !opts.dryRun) {
                  mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
                  const tmpCache = `${cacheFile}.${randomBytes(4).toString('hex')}.tmp`
                  writeFileSync(
                    tmpCache,
                    JSON.stringify(
                      {
                        ...cached,
                        query: opts.query,
                        keyword_metrics: keywordMetrics,
                      },
                      null,
                      2,
                    ),
                    { encoding: 'utf8', mode: 0o600 },
                  )
                  renameSync(tmpCache, cacheFile)
                }
              }
            } catch {
              // non-fatal; return cached SERP without metrics
            }
          }
          return {
            query: opts.query,
            ...(cached.provider ? { provider: cached.provider } : {}),
            cache_hit: true,
            degraded: quality.degraded,
            serp_degraded: quality.degraded,
            ...(quality.reason
              ? { degrade_reason: quality.reason, serp_degradation_reason: quality.reason }
              : {}),
            ...(quality.warning ? { warning: quality.warning } : {}),
            results: normalizedResults,
            serp_weakness_score: quality.effective_weakness_score,
            ...(keywordMetrics ? { keyword_metrics: keywordMetrics } : {}),
          }
        }
      }
    } catch {
      // ignore corrupt cache
    }
  }

  if (opts.offline) {
    return {
      query: opts.query,
      cache_hit: false,
      degraded: true,
      serp_degraded: true,
      degrade_reason: 'offline_mode_cache_miss',
      serp_degradation_reason: 'offline_mode_cache_miss',
      results: [],
      serp_weakness_score: 0,
    }
  }

  const timeoutMs = opts.timeoutMs ?? 6000
  const fetchImpl = opts.fetchImpl ?? fetch

  const quantConfig = await resolveQuantitativeSeoConfig(fetchImpl)
  let mcpKeywordMetrics: KeywordMetrics | undefined
  if (quantConfig) {
    // 1. Instant OpenSEO MCP keyword metrics (<1s: Volume / KD / CPC)
    if (quantConfig.provider === 'openseo') {
      try {
        mcpKeywordMetrics = await fetchOpenSeoMcpKeywordMetrics(
          quantConfig,
          opts.query,
          Math.max(timeoutMs, 10_000),
          fetchImpl,
        )
      } catch {
        // non-fatal; continue with SERP cascade
      }
    }
    try {
      const quant = await queryQuantitativeSerpProvider(quantConfig, opts.query, timeoutMs, fetchImpl)
      if (quant && quant.results.length > 0) {
        const mergedMetrics = quant.keyword_metrics ?? mcpKeywordMetrics
        const quality = assessSerpQuality(quant.results, opts.query)
        if (!opts.dryRun && !quality.degraded) {
          mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
          const tmpCache = `${cacheFile}.${randomBytes(4).toString('hex')}.tmp`
          writeFileSync(
            tmpCache,
            JSON.stringify(
              {
                query: opts.query,
                provider: quant.provider,
                cached_at: Date.now(),
                results: quant.results,
                ...(mergedMetrics ? { keyword_metrics: mergedMetrics } : {}),
              },
              null,
              2,
            ),
            { encoding: 'utf8', mode: 0o600 },
          )
          renameSync(tmpCache, cacheFile)
        }
        return {
          query: opts.query,
          provider: quant.provider,
          cache_hit: false,
          degraded: quality.degraded,
          serp_degraded: quality.degraded,
          ...(quality.reason
            ? { degrade_reason: quality.reason, serp_degradation_reason: quality.reason }
            : {}),
          ...(quality.warning ? { warning: quality.warning } : {}),
          results: quant.results,
          serp_weakness_score: quality.effective_weakness_score,
          ...(mergedMetrics ? { keyword_metrics: mergedMetrics } : {}),
        }
      }
    } catch {
      // fall through to public zero-cost SERP cascade
    }
  }

  const browserHeaders = {
    'user-agent': BROWSER_USER_AGENT,
    'accept-language': 'en-US,en;q=0.9',
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  }

  const publicEngines: Array<{
    name: string
    request: () => Promise<Response>
    parse: (body: string) => SerpResultItem[]
  }> = [
    {
      name: 'duckduckgo_lite',
      request: () =>
        fetchWithTimeout(
          'https://lite.duckduckgo.com/lite/',
          {
            method: 'POST',
            headers: {
              ...browserHeaders,
              'content-type': 'application/x-www-form-urlencoded',
              origin: 'https://lite.duckduckgo.com',
              referer: 'https://lite.duckduckgo.com/',
            },
            body: `q=${encodeURIComponent(opts.query)}&kl=us-en`,
          },
          timeoutMs,
          fetchImpl,
        ),
      parse: (body) => parseDuckDuckGoHtml(body, opts.query),
    },
    {
      name: 'brave_html',
      request: () =>
        fetchWithTimeout(
          `https://search.brave.com/search?q=${encodeURIComponent(opts.query)}&source=web&hl=en&gl=us`,
          { headers: browserHeaders },
          timeoutMs,
          fetchImpl,
        ),
      parse: (body) => parseBraveSearchHtml(body, opts.query),
    },
    {
      name: 'bing_rss',
      request: () =>
        fetchWithTimeout(
          `https://www.bing.com/search?q=${encodeURIComponent(opts.query)}&format=rss&setlang=en-US&cc=US&mkt=en-US&hl=en&gl=us`,
          {
            headers: {
              'user-agent': BROWSER_USER_AGENT,
              'accept-language': 'en-US,en;q=0.9',
              cookie: '_EDGE_S=mkt=en-US&ui=en-US',
              accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
            },
          },
          timeoutMs,
          fetchImpl,
        ),
      parse: (body) => parseBingRss(body, opts.query),
    },
    {
      name: 'yahoo_html',
      request: () =>
        fetchWithTimeout(
          `https://search.yahoo.com/search?p=${encodeURIComponent(opts.query)}&vl=lang_en&hl=en&gl=us&ei=UTF-8`,
          { headers: browserHeaders },
          timeoutMs,
          fetchImpl,
        ),
      parse: (body) => parseYahooSearchHtml(body, opts.query),
    },
    {
      name: 'bing_html',
      request: () =>
        fetchWithTimeout(
          `https://www.bing.com/search?q=${encodeURIComponent(opts.query)}&setlang=en-US&cc=US&mkt=en-US&hl=en&gl=us`,
          {
            headers: {
              ...browserHeaders,
              cookie: '_EDGE_S=mkt=en-US&ui=en-US',
            },
          },
          timeoutMs,
          fetchImpl,
        ),
      parse: (body) => parseBingHtml(body, opts.query),
    },
  ]

  const failureReasons: string[] = []
  let firstDegraded: {
    provider: string
    results: SerpResultItem[]
    quality: SerpQualityAssessment
  } | null = null

  for (const engine of publicEngines) {
    try {
      const res = await engine.request()
      if (res.status !== 200) {
        failureReasons.push(`${engine.name}:http_${res.status}`)
        continue
      }
      const body = await res.text()
      const results = engine.parse(body)
      if (results.length === 0) {
        failureReasons.push(`${engine.name}:empty_or_challenge`)
        continue
      }
      const quality = assessSerpQuality(results, opts.query)
      if (quality.degraded) {
        failureReasons.push(`${engine.name}:${quality.reason ?? 'degraded'}`)
        if (!firstDegraded) {
          firstDegraded = { provider: engine.name, results, quality }
        }
        continue
      }
      if (!opts.dryRun) {
        mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
        const tmpCache = `${cacheFile}.${randomBytes(4).toString('hex')}.tmp`
        writeFileSync(
          tmpCache,
          JSON.stringify(
            {
              query: opts.query,
              provider: engine.name,
              cached_at: Date.now(),
              results,
              ...(mcpKeywordMetrics ? { keyword_metrics: mcpKeywordMetrics } : {}),
            },
            null,
            2,
          ),
          { encoding: 'utf8', mode: 0o600 },
        )
        renameSync(tmpCache, cacheFile)
      }
      return {
        query: opts.query,
        provider: engine.name,
        cache_hit: false,
        degraded: false,
        serp_degraded: false,
        results,
        serp_weakness_score: quality.effective_weakness_score,
        ...(mcpKeywordMetrics ? { keyword_metrics: mcpKeywordMetrics } : {}),
      }
    } catch (err) {
      failureReasons.push(`${engine.name}:${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (firstDegraded) {
    const reason = firstDegraded.quality.reason ?? 'dictionary_or_single_token_fallback'
    return {
      query: opts.query,
      provider: firstDegraded.provider,
      cache_hit: false,
      degraded: true,
      serp_degraded: true,
      degrade_reason: reason,
      serp_degradation_reason: reason,
      ...(firstDegraded.quality.warning ? { warning: firstDegraded.quality.warning } : {}),
      results: firstDegraded.results,
      serp_weakness_score: firstDegraded.quality.effective_weakness_score,
      ...(mcpKeywordMetrics ? { keyword_metrics: mcpKeywordMetrics } : {}),
    }
  }

  const finalReason = failureReasons.length > 0 ? failureReasons.join('; ') : 'empty_serp_or_challenge'
  return {
    query: opts.query,
    cache_hit: false,
    degraded: true,
    serp_degraded: true,
    degrade_reason: finalReason,
    serp_degradation_reason: finalReason,
    results: [],
    serp_weakness_score: 0,
    ...(mcpKeywordMetrics ? { keyword_metrics: mcpKeywordMetrics } : {}),
  }
}

const DISCOVER_KEYWORDS_SPEC: CommandSpec = {
  id: 'discover.keywords',
  path: ['discover', 'keywords'],
  summary:
    'Batch-fetch keyword Volume, KD, CPC, competition, and main intent via Console Vault OpenSEO MCP with disk caching',
  inputSchema: {
    type: 'object',
    properties: {
      queries: {
        type: 'string',
        description: 'Comma- or newline-separated keywords to query in a single OpenSEO batch (up to 700 per call)',
      },
      file: {
        type: 'string',
        description: 'Path to a newline- or comma-separated keyword file (blank lines and # comments ignored)',
      },
      location: { type: 'number', description: 'OpenSEO location code (default: 2840 for US)' },
      lang: { type: 'string', description: 'OpenSEO language code (default: en)' },
      'cache-dir': {
        type: 'string',
        description: 'Optional directory override for keyword metrics disk cache (defaults to ~/.config/aisaas/cache/keywords)',
      },
      'cache-ttl-hours': { type: 'number', description: 'Cache TTL in hours (default: 24)' },
      'timeout-ms': { type: 'number', description: 'HTTP timeout in ms (default: 15000)' },
      offline: { type: 'boolean', description: 'Read cache only without live network fetch' },
      'no-cache': { type: 'boolean', description: 'Bypass disk cache read and force fresh OpenSEO fetch' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      location_code: { type: 'number' },
      language_code: { type: 'string' },
      total: { type: 'number' },
      fetched_count: { type: 'number' },
      cache_hit_count: { type: 'number' },
      missing_count: { type: 'number' },
      mcp_calls: { type: 'number' },
      elapsed_ms: { type: 'number' },
      degraded: { type: 'boolean' },
      degrade_reason: { type: 'string' },
      keywords: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.read', 'network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Batch-checking Volume, KD, CPC, competition, and intent for multiple keywords in a single OpenSEO MCP call without triggering SERP requests',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit discover keywords --queries "csv validator,json formatter,email cleaner" --json',
    'aisaaskit discover keywords --file ./keywords.txt --location 2840 --lang en --json',
  ],
}

const DISCOVER_SERP_SPEC: CommandSpec = {
  id: 'discover.serp',
  path: ['discover', 'serp'],
  summary: 'Probe page-1 SERP competitor composition with disk caching and offline/timeout degradation',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query to probe' },
      'cache-dir': {
        type: 'string',
        description: 'Optional directory override for SERP disk cache (defaults to ~/.config/aisaas/cache/serp)',
      },
      'cache-ttl-hours': { type: 'number', description: 'Cache TTL in hours (default: 24)' },
      'timeout-ms': { type: 'number', description: 'HTTP timeout in ms (default: 6000)' },
      offline: { type: 'boolean', description: 'Read cache only without live network fetch' },
    },
    required: ['query'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      cache_hit: { type: 'boolean' },
      degraded: { type: 'boolean' },
      serp_degraded: { type: 'boolean' },
      serp_degradation_reason: { type: 'string' },
      results: { type: 'array' },
      serp_weakness_score: { type: 'number' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.read', 'network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Probing whether page-1 SERPs are held by weak UGC/blogs or strong EMDs (zero-cost)'],
  avoidWhen: [],
  examples: ['aisaaskit discover serp --query "hitori solver"'],
}

export interface OpportunityScoreInput {
  trademarkClean: boolean
  portfolioConflictsCount: number
  serpWeaknessScore: number
  serpDegraded?: boolean
  painSignals: ReadonlyArray<{ score: number; comments?: number; signal_kind?: 'user_pain' | 'supply_repo' }>
  filteredIrrelevantPainCount?: number
  suggestionsCount: number
  availableDomainsCount: number
  checkedDomainsCount: number
  keywordMetrics?: KeywordMetrics
}

export interface OpportunityScoreBreakdown {
  total: number
  trademark_blocked: boolean
  serp_raw_score: number
  serp_degraded: boolean
  serp_weight: number
  serp_component: number
  pain_raw_score: number
  pain_count_score: number
  pain_engagement_score: number
  pain_signal_count: number
  pain_user_signal_count: number
  pain_supply_repo_count: number
  pain_filtered_irrelevant_count: number
  pain_weight: number
  pain_component: number
  suggest_raw_score: number
  suggest_weight: number
  suggest_component: number
  domain_raw_score: number
  domain_weight: number
  domain_component: number
  seo_economics_adjustment: number
  portfolio_penalty: number
}

const MAX_SINGLE_SIGNAL_ENGAGEMENT_PTS = 10

export function computeSingleSignalEngagementScore(signal: {
  score: number
  comments?: number
}): number {
  const eng = Math.max(0, Number(signal.score) || 0) + Math.max(0, Number(signal.comments) || 0)
  if (eng <= 0) return 0
  return Math.min(MAX_SINGLE_SIGNAL_ENGAGEMENT_PTS, Math.round(Math.log2(1 + eng) * 1.5))
}

export function computeSeoEconomicsAdjustment(metrics?: KeywordMetrics): number {
  if (!metrics) return 0
  let adj = 0
  if (typeof metrics.keyword_difficulty === 'number' && Number.isFinite(metrics.keyword_difficulty)) {
    const kd = metrics.keyword_difficulty
    if (kd >= 65) adj -= 28
    else if (kd >= 45) adj -= 16
    else if (kd >= 30) adj -= 6
    else if (kd <= 15) adj += 10
    else if (kd <= 25) adj += 5
  }
  if (typeof metrics.search_volume === 'number' && Number.isFinite(metrics.search_volume)) {
    const vol = metrics.search_volume
    if (vol < 100) adj -= 18
    else if (vol < 300) adj -= 8
    else if (vol >= 2000) adj += 10
    else if (vol >= 800) adj += 5
  }
  if (typeof metrics.cpc_usd === 'number' && Number.isFinite(metrics.cpc_usd)) {
    const cpc = metrics.cpc_usd
    if (cpc >= 5) adj += 6
    else if (cpc >= 2) adj += 3
  }
  return Math.max(-35, Math.min(20, adj))
}

export function computeOpportunityScoreBreakdown(
  input: OpportunityScoreInput,
): OpportunityScoreBreakdown {
  const filteredIrrelevant = Math.max(0, input.filteredIrrelevantPainCount ?? 0)
  const serpDegraded = Boolean(input.serpDegraded)
  const userPainSignals = input.painSignals.filter((s) => s.signal_kind !== 'supply_repo')
  const supplyRepoSignals = input.painSignals.filter((s) => s.signal_kind === 'supply_repo')

  if (!input.trademarkClean) {
    return {
      total: 0,
      trademark_blocked: true,
      serp_raw_score: 0,
      serp_degraded: serpDegraded,
      serp_weight: 0.45,
      serp_component: 0,
      pain_raw_score: 0,
      pain_count_score: 0,
      pain_engagement_score: 0,
      pain_signal_count: input.painSignals.length,
      pain_user_signal_count: userPainSignals.length,
      pain_supply_repo_count: supplyRepoSignals.length,
      pain_filtered_irrelevant_count: filteredIrrelevant,
      pain_weight: 0.25,
      pain_component: 0,
      suggest_raw_score: 0,
      suggest_weight: 0.15,
      suggest_component: 0,
      domain_raw_score: 0,
      domain_weight: 0.15,
      domain_component: 0,
      seo_economics_adjustment: 0,
      portfolio_penalty: 0,
    }
  }

  const clampedSerp = Math.max(0, Math.min(100, input.serpWeaknessScore))
  const serpScore = serpDegraded ? Math.min(50, clampedSerp) : clampedSerp

  // Separate genuine user pain (issues/HN/Reddit = 1.0x) from GitHub supply repos (0.35x, capped)
  const effectivePainUnits = userPainSignals.length + Math.min(2.5, supplyRepoSignals.length * 0.35)
  const painCountScore = Math.min(60, Math.round(effectivePainUnits * 10))
  const cappedEngageSum =
    userPainSignals.reduce((sum, s) => sum + computeSingleSignalEngagementScore(s), 0) +
    Math.min(
      12,
      Math.round(
        supplyRepoSignals.reduce((sum, s) => sum + computeSingleSignalEngagementScore(s), 0) * 0.35,
      ),
    )
  const painEngageScore = Math.min(40, cappedEngageSum)
  const painScore = Math.min(100, painCountScore + painEngageScore)

  const suggestScore = Math.min(100, Math.round((Math.max(0, input.suggestionsCount) / 20) * 100))

  const domainScore =
    input.availableDomainsCount > 0
      ? Math.min(
          100,
          40 + Math.round((input.availableDomainsCount / Math.max(1, input.checkedDomainsCount)) * 60),
        )
      : 0

  const serpComponent = Number((serpScore * 0.45).toFixed(2))
  const painComponent = Number((painScore * 0.25).toFixed(2))
  const suggestComponent = Number((suggestScore * 0.15).toFixed(2))
  const domainComponent = Number((domainScore * 0.15).toFixed(2))
  const seoEconomicsAdjustment = computeSeoEconomicsAdjustment(input.keywordMetrics)
  const portfolioPenalty = input.portfolioConflictsCount > 0 ? 40 : 0

  let score = Math.round(
    serpScore * 0.45 + painScore * 0.25 + suggestScore * 0.15 + domainScore * 0.15,
  )
  score += seoEconomicsAdjustment
  score -= portfolioPenalty
  const total = Math.max(0, Math.min(100, score))

  return {
    total,
    trademark_blocked: false,
    serp_raw_score: serpScore,
    serp_degraded: serpDegraded,
    serp_weight: 0.45,
    serp_component: serpComponent,
    pain_raw_score: painScore,
    pain_count_score: painCountScore,
    pain_engagement_score: painEngageScore,
    pain_signal_count: input.painSignals.length,
    pain_user_signal_count: userPainSignals.length,
    pain_supply_repo_count: supplyRepoSignals.length,
    pain_filtered_irrelevant_count: filteredIrrelevant,
    pain_weight: 0.25,
    pain_component: painComponent,
    suggest_raw_score: suggestScore,
    suggest_weight: 0.15,
    suggest_component: suggestComponent,
    domain_raw_score: domainScore,
    domain_weight: 0.15,
    domain_component: domainComponent,
    seo_economics_adjustment: seoEconomicsAdjustment,
    portfolio_penalty: portfolioPenalty,
  }
}

export function computeOpportunityScore(input: OpportunityScoreInput): number {
  return computeOpportunityScoreBreakdown(input).total
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workerCount = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor++
        results[idx] = await worker(items[idx], idx)
      }
    }),
  )
  return results
}

const DISCOVER_BRIEF_SPEC: CommandSpec = {
  id: 'discover.brief',
  path: ['discover', 'brief'],
  summary: 'Run end-to-end zero-cost new-site discovery (trademark gate + suggestions + pain + domains + portfolio collision check; supports batch --seeds ranking)',
  inputSchema: {
    type: 'object',
    properties: {
      seed: { type: 'string', description: 'Target niche or core keyword seed' },
      seeds: {
        type: 'string',
        description:
          'Comma-separated list of candidate niche seeds to evaluate concurrently and rank side-by-side (e.g. "dmarc analyzer,pdf accessibility checker,llms txt generator")',
      },
      'site-type': { type: 'string', enum: ['tool', 'ai_tool', 'game_portal'], description: 'Planned site archetype (default: tool)' },
      competitor: { type: 'string', description: 'Optional top competitor URL to spy on' },
      'exclude-dir': { type: 'string', description: 'Optional local site repo to scan for overlapping tools/games' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      mode: { type: 'string' },
      seed: { type: 'string' },
      opportunity_score: { type: 'number' },
      score_breakdown: { type: 'object' },
      filtered_irrelevant_count: { type: 'number' },
      filtered_noise_count: { type: 'number' },
      serp_degraded: { type: 'boolean' },
      serp_degradation_reason: { type: 'string' },
      recommendation: { type: 'string' },
      available_domains: { type: 'array' },
      niche_evaluation: { type: 'object' },
      next_init_command: { type: 'string' },
      ranked: { type: 'array' },
      results: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Evaluating one or multiple brand-new site ideas before running `aisaaskit project init`'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover brief --seed "llms txt generator" --site-type tool',
    'aisaaskit discover brief --seeds "dmarc analyzer,pdf accessibility checker,llms txt generator" --site-type tool --json',
  ],
}

function resolveMultiWordQuery(
  primaryFlag: string | undefined,
  positionals: readonly string[],
): string {
  const parts: string[] = []
  if (primaryFlag && primaryFlag.trim().length > 0) parts.push(primaryFlag.trim())
  for (const p of positionals) {
    if (p.trim().length > 0) parts.push(p.trim())
  }
  return parts.join(' ').trim()
}

export function registerDiscoverService(registry: CommandRegistry): void {
  registry.registerService('discover', 'builtin')

  registry.register(
    DISCOVER_SUGGEST_SPEC,
    async (ctx) => {
      const query = resolveMultiWordQuery(getStringFlag(ctx.flags, 'query'), ctx.positionals)
      if (!query) {
        throw new CliExecutionError({
          code: 'MISSING_QUERY',
          category: 'args',
          reason: 'Required --query <seed> is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const expand = getBooleanFlag(ctx.flags, 'expand')
      const lang = getStringFlag(ctx.flags, 'lang') ?? 'en'
      const country = getStringFlag(ctx.flags, 'country') ?? 'us'
      const data = await runGoogleSuggest(query, { expand, lang, country })
      return okResult(DISCOVER_SUGGEST_SPEC.id, data, {
        notices: data.errors.length > 0 ? [`Some suggestion queries failed: ${data.errors.join('; ')}`] : [],
      })
    },
    { service: 'discover', owner: 'builtin' },
  )

  registry.register(
    DISCOVER_PAIN_SPEC,
    async (ctx) => {
      const query = resolveMultiWordQuery(getStringFlag(ctx.flags, 'query'), ctx.positionals)
      if (!query) {
        throw new CliExecutionError({
          code: 'MISSING_QUERY',
          category: 'args',
          reason: 'Required --query <topic> is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const limitRaw = getStringFlag(ctx.flags, 'limit')
      const limit = limitRaw ? Number(limitRaw) : 8
      const timeoutRaw = getStringFlag(ctx.flags, 'timeout-ms') ?? getStringFlag(ctx.flags, 'timeoutMs')
      const parsedTimeout = timeoutRaw ? Number(timeoutRaw) : undefined
      const data = await runPainMining(query, {
        limit: Number.isFinite(limit) ? limit : 8,
        ...(parsedTimeout !== undefined && Number.isFinite(parsedTimeout) && parsedTimeout > 0
          ? { timeoutMs: parsedTimeout }
          : {}),
      })
      return okResult(DISCOVER_PAIN_SPEC.id, data)
    },
    { service: 'discover', owner: 'builtin' },
  )

  registry.register(
    DISCOVER_DOMAIN_SPEC,
    async (ctx) => {
      const namesRaw = getStringFlag(ctx.flags, 'names')
      const seedFlag = getStringFlag(ctx.flags, 'seed')
      const positionalTokens = ctx.positionals
        .flatMap((p) => p.split(','))
        .map((s) => s.trim())
        .filter(Boolean)
      const positionalsLookLikeDomains =
        !seedFlag &&
        positionalTokens.length > 0 &&
        positionalTokens.every((t) => /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$/.test(t))
      const seedRaw = seedFlag ?? ctx.positionals.join(' ').trim()
      let candidateDomains: string[] = []
      if (namesRaw) {
        candidateDomains = namesRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      } else if (positionalsLookLikeDomains) {
        candidateDomains = positionalTokens
      } else if (seedRaw) {
        candidateDomains = generateCandidateDomainsFromSeed(seedRaw)
      }
      if (candidateDomains.length === 0) {
        throw new CliExecutionError({
          code: 'MISSING_DOMAIN_INPUT',
          category: 'args',
          reason: 'Provide --names <a.com,b.app> or --seed "<keyword>".',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const availableOnly =
        getBooleanFlag(ctx.flags, 'available-only') || getBooleanFlag(ctx.flags, 'availableOnly')
      const allDomains = await checkDomainAvailability(candidateDomains)
      const availableEntries = allDomains.filter((d) => d.status === 'available')
      const available = availableEntries.map((d) => d.domain)
      const domains = availableOnly ? availableEntries : allDomains
      return okResult(DISCOVER_DOMAIN_SPEC.id, {
        total_checked: allDomains.length,
        checked_count: allDomains.length,
        available_count: available.length,
        available_only: availableOnly,
        available_domains: available,
        domains,
      })
    },
    { service: 'discover', owner: 'builtin' },
  )

  registry.register(
    DISCOVER_SPY_SPEC,
    async (ctx) => {
      const rawUrlsFlags = getArrayFlag(ctx.flags, 'urls')
      const rawUrlFlags = getArrayFlag(ctx.flags, 'url')
      const hasUrlsFlag = rawUrlsFlags.length > 0

      const collectedUrls: string[] = [
        ...parseSpyUrlsFlag(rawUrlsFlags),
        ...rawUrlFlags.map((u) => u.trim()).filter(Boolean),
      ]
      if (collectedUrls.length === 0) {
        for (const pos of ctx.positionals) {
          const trimmed = pos.trim()
          if (trimmed) collectedUrls.push(trimmed)
        }
      }

      if (collectedUrls.length === 0) {
        throw new CliExecutionError({
          code: 'MISSING_URL',
          category: 'args',
          reason: 'Required --url <https://...> or --urls <u1,u2,...> is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const isBatchMode =
        hasUrlsFlag ||
        rawUrlFlags.length > 1 ||
        (rawUrlFlags.length === 0 && ctx.positionals.length > 1)

      if (!isBatchMode) {
        const report = await runCompetitorSpy(collectedUrls[0])
        if (report.blocked_by_waf) {
          throw new CliExecutionError({
            code: 'DISCOVER_SPY_WAF_BLOCKED',
            category: 'network',
            reason: `Target ${report.url} was blocked by WAF (${report.waf_provider ?? 'unknown'}, HTTP ${report.http_status}) — SEO/GEO signals are unverified.`,
            exitCode: EXIT_CODES.FORBIDDEN,
            retryable: true,
            hint: 'Inspect the target in a real browser or via a non-blocked endpoint instead of trusting WAF challenge HTML.',
            data: report,
            verdict: 'inconclusive',
          })
        }
        return okResult(DISCOVER_SPY_SPEC.id, report)
      }

      const concurrencyRaw = getStringFlag(ctx.flags, 'concurrency')
      let concurrency = DEFAULT_SPY_BATCH_CONCURRENCY
      if (concurrencyRaw !== undefined) {
        const parsedConc = Number(concurrencyRaw)
        if (!Number.isFinite(parsedConc) || parsedConc < 1) {
          throw new CliExecutionError({
            code: 'INVALID_CONCURRENCY',
            category: 'args',
            reason: `Invalid --concurrency "${concurrencyRaw}". Expected a positive integer (max ${MAX_SPY_BATCH_CONCURRENCY}).`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        concurrency = Math.min(Math.floor(parsedConc), MAX_SPY_BATCH_CONCURRENCY)
      }

      const batchReport = await runCompetitorSpyBatch(collectedUrls, { concurrency })
      if (batchReport.succeeded === 0) {
        const allBlockedByWaf =
          batchReport.results.length > 0 &&
          batchReport.results.every((r) => r.data?.blocked_by_waf === true)
        throw new CliExecutionError({
          code: allBlockedByWaf ? 'DISCOVER_SPY_WAF_BLOCKED' : 'DISCOVER_SPY_BATCH_ALL_FAILED',
          category: 'network',
          reason: `All ${batchReport.total} competitor URL(s) failed: ${batchReport.results
            .map((r) => `${r.url} (${r.error ?? 'unknown error'})`)
            .join('; ')}`,
          exitCode: allBlockedByWaf ? EXIT_CODES.FORBIDDEN : EXIT_CODES.TIMEOUT,
          retryable: true,
          ...(allBlockedByWaf
            ? {
                hint: 'Inspect WAF-blocked targets in a real browser instead of trusting challenge HTML.',
                verdict: 'inconclusive' as const,
              }
            : {}),
          data: batchReport,
        })
      }

      const notices = batchReport.results
        .filter((r) => !r.ok)
        .map((r) => `Batch spy failed for ${r.url}: ${r.error ?? 'unknown error'}`)

      return okResult(DISCOVER_SPY_SPEC.id, batchReport, { notices })
    },
    { service: 'discover', owner: 'builtin' },
  )

  registry.register(
    DISCOVER_KEYWORDS_SPEC,
    async (ctx) => {
      const queriesRaw = getStringFlag(ctx.flags, 'queries')
      const fileFlag = getStringFlag(ctx.flags, 'file')
      let resolvedFile: string | undefined
      if (fileFlag) {
        resolvedFile = resolve(ctx.cwd, fileFlag)
        if (!existsSync(resolvedFile)) {
          throw new CliExecutionError({
            code: 'FILE_NOT_FOUND',
            category: 'args',
            reason: `Keyword file not found: ${resolvedFile}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
      }
      const keywords = parseDiscoverKeywordsInput({
        queriesRaw,
        filePath: resolvedFile,
        positionals: ctx.positionals,
      })
      if (keywords.length === 0) {
        throw new CliExecutionError({
          code: 'MISSING_QUERIES',
          category: 'args',
          reason: 'Provide --queries "k1,k2,..." or --file <path> with at least one keyword.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const locationRaw = getStringFlag(ctx.flags, 'location')
      const langRaw = getStringFlag(ctx.flags, 'lang')
      const cacheDirFlag = getStringFlag(ctx.flags, 'cache-dir')
      const ttlRaw = getStringFlag(ctx.flags, 'cache-ttl-hours') ?? getStringFlag(ctx.flags, 'cacheTtlHours')
      const timeoutRaw = getStringFlag(ctx.flags, 'timeout-ms') ?? getStringFlag(ctx.flags, 'timeoutMs')
      const offline = getBooleanFlag(ctx.flags, 'offline')
      const noCache = getBooleanFlag(ctx.flags, 'no-cache') || getBooleanFlag(ctx.flags, 'noCache')

      const report = await lookupKeywordsWithCache({
        keywords,
        ...(locationRaw ? { locationCode: Number(locationRaw) } : {}),
        ...(langRaw ? { languageCode: langRaw } : {}),
        ...(cacheDirFlag ? { cacheDir: resolve(ctx.cwd, cacheDirFlag) } : {}),
        cacheTtlHours: ttlRaw ? Number(ttlRaw) : 24,
        timeoutMs: timeoutRaw ? Number(timeoutRaw) : 15_000,
        offline,
        noCache,
        dryRun: ctx.dryRun,
      })

      const notices: string[] = []
      if (report.degraded) {
        if (report.degrade_reason === 'missing_openseo_credentials') {
          notices.push(
            'openseo_api_key unavailable in Console Vault or local env (set via `aisaaskit growth cred set --key openseo_api_key --value <key>`).',
          )
        } else {
          notices.push(`Batch keyword lookup degraded (${report.degrade_reason ?? 'unknown'}).`)
        }
      }

      return okResult(DISCOVER_KEYWORDS_SPEC.id, report, { notices })
    },
    { service: 'discover', owner: 'builtin' },
  )

  registry.register(
    DISCOVER_SERP_SPEC,
    async (ctx) => {
      const query = resolveMultiWordQuery(getStringFlag(ctx.flags, 'query'), ctx.positionals)
      if (!query) {
        throw new CliExecutionError({
          code: 'MISSING_QUERY',
          category: 'args',
          reason: 'Required --query "<keyword>" is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const cacheDirFlag = getStringFlag(ctx.flags, 'cache-dir')
      const legacyDirFlag = getStringFlag(ctx.flags, 'dir')
      const ttlRaw = getStringFlag(ctx.flags, 'cache-ttl-hours') ?? getStringFlag(ctx.flags, 'cacheTtlHours')
      const timeoutRaw = getStringFlag(ctx.flags, 'timeout-ms') ?? getStringFlag(ctx.flags, 'timeoutMs')
      const offline = getBooleanFlag(ctx.flags, 'offline')
      const report = await probeSerpWithCache({
        query,
        ...(cacheDirFlag
          ? { cacheDir: resolve(ctx.cwd, cacheDirFlag) }
          : legacyDirFlag
            ? { dir: resolve(ctx.cwd, legacyDirFlag) }
            : {}),
        cacheTtlHours: ttlRaw ? Number(ttlRaw) : 24,
        timeoutMs: timeoutRaw ? Number(timeoutRaw) : 6000,
        offline,
        dryRun: ctx.dryRun,
      })
      return okResult(DISCOVER_SERP_SPEC.id, report, {
        notices: report.degraded
          ? [report.warning ?? `SERP probe degraded (${report.degrade_reason ?? 'unknown'}); verify with OpenSEO MCP.`]
          : [],
      })
    },
    { service: 'discover', owner: 'builtin' },
  )

  registry.register(
    DISCOVER_BRIEF_SPEC,
    async (ctx) => {
      const seedsRaw = getStringFlag(ctx.flags, 'seeds')
      const parsedSeeds: string[] = []
      let rawSeedCount = 0
      if (seedsRaw) {
        const seenSeeds = new Set<string>()
        for (const part of seedsRaw.split(',')) {
          const trimmed = part.trim()
          if (!trimmed) continue
          const key = trimmed.toLowerCase()
          if (seenSeeds.has(key)) continue
          seenSeeds.add(key)
          rawSeedCount++
          if (parsedSeeds.length < MAX_BATCH_BRIEF_SEEDS) {
            parsedSeeds.push(trimmed)
          }
        }
      }

      const singleSeed =
        parsedSeeds.length > 0
          ? ''
          : resolveMultiWordQuery(
              getStringFlag(ctx.flags, 'seed') ?? getStringFlag(ctx.flags, 'topic'),
              ctx.positionals,
            )

      if (parsedSeeds.length === 0 && !singleSeed) {
        throw new CliExecutionError({
          code: 'MISSING_SEED',
          category: 'args',
          reason: 'Required --seed "<keyword>" or --seeds "<seed1>,<seed2>" is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const siteType = getStringFlag(ctx.flags, 'site-type') ?? 'tool'
      const competitorUrl = getStringFlag(ctx.flags, 'competitor')
      const excludeDirRaw = getStringFlag(ctx.flags, 'exclude-dir') ?? getStringFlag(ctx.flags, 'excludeDir')
      let excludeDir: string | undefined
      if (excludeDirRaw !== undefined) {
        const resolvedExclude = resolve(ctx.cwd, excludeDirRaw)
        if (!excludeDirRaw.trim() || !existsSync(resolvedExclude)) {
          throw new CliExecutionError({
            code: 'EXCLUDE_DIR_NOT_FOUND',
            category: 'args',
            reason: `Excluded portfolio directory not found: ${resolvedExclude}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        excludeDir = resolvedExclude
      }

      const templateName: 'game-portal' | 'tool-first' = siteType === 'game_portal' ? 'game-portal' : 'tool-first'
      const localSlugs = collectExistingPortfolioSlugs(excludeDir)

      const evaluateSeedBrief = async (seed: string) => {
        const compact = slugifySeed(seed) || 'newtool'
        const recommendedSlug = hyphenSlug(seed) || 'new-tool'
        const trademarkHits = checkTrademarks(seed)
        const localOverlap = localSlugs.has(recommendedSlug) || localSlugs.has(`${recommendedSlug}-solver`)
        const nicheEvaluation = evaluateNiches({
          topic: seed,
          template: templateName,
          excludeDir,
        })
        const generatedDomains = generateCandidateDomainsFromSeed(seed)
        const candidateDomains =
          generatedDomains.length > 0
            ? generatedDomains
            : [`${compact.slice(0, 14)}.com`, `${compact.slice(0, 14)}kit.com`]

        const [suggest, pain, domains, portfolio, serp, competitor] = await Promise.all([
          runGoogleSuggest(seed, { expand: true }),
          runPainMining(seed, { limit: 5 }),
          checkDomainAvailability(candidateDomains),
          checkPortfolioCollisions(seed, fetch, { flags: ctx.flags }),
          probeSerpWithCache({ query: seed, dryRun: true }),
          competitorUrl ? runCompetitorSpy(competitorUrl).catch(() => null) : Promise.resolve(null),
        ])

        const availableDomains = domains.filter((d) => d.status === 'available').map((d) => d.domain)
        const bestDomain: string | null = availableDomains[0] ?? null
        const hasDemand = suggest.count >= 5 || pain.total >= 3
        const hasStrongSerpWeakness = !serp.degraded && serp.serp_weakness_score >= 65
        const serpHeavilySaturated = !serp.degraded && serp.results.length >= 5 && serp.serp_weakness_score <= 30
        const highKdSaturated =
          typeof serp.keyword_metrics?.keyword_difficulty === 'number' &&
          serp.keyword_metrics.keyword_difficulty >= 55
        const tinySearchVolume =
          typeof serp.keyword_metrics?.search_volume === 'number' &&
          serp.keyword_metrics.search_volume < 100
        const allConflicts = [
          ...portfolio.conflicts,
          ...(localOverlap ? [`local:${recommendedSlug}`] : []),
        ]
        const hasConflict = allConflicts.length > 0
        const serpCompetitorSoftConflicts = detectSerpCompetitorSoftConflicts(
          serp.results,
          portfolio.tracked_competitors ?? [],
        )
        const softConflicts: PortfolioSoftConflict[] = [...portfolio.soft_conflicts]
        for (const sc of serpCompetitorSoftConflicts) {
          const alreadyHas = softConflicts.some(
            (existing) =>
              existing.site === sc.site &&
              existing.source === sc.source &&
              existing.matched_terms.join(',') === sc.matched_terms.join(','),
          )
          if (!alreadyHas) softConflicts.push(sc)
        }
        softConflicts.sort(
          (a, b) => b.overlap_score - a.overlap_score || a.site.localeCompare(b.site) || a.source.localeCompare(b.source),
        )

        const scoreBreakdown = computeOpportunityScoreBreakdown({
          trademarkClean: trademarkHits.length === 0,
          portfolioConflictsCount: allConflicts.length,
          serpWeaknessScore: serp.serp_weakness_score,
          serpDegraded: serp.degraded,
          painSignals: pain.signals,
          filteredIrrelevantPainCount: pain.filtered_irrelevant_count,
          suggestionsCount: suggest.count,
          availableDomainsCount: availableDomains.length,
          checkedDomainsCount: domains.length,
          keywordMetrics: serp.keyword_metrics,
        })
        const opportunityScore = scoreBreakdown.total

        let recommendation: 'go_verify_openseo' | 'watch' | 'caution_conflict' | 'blocked_trademark' = 'watch'
        if (trademarkHits.length > 0) recommendation = 'blocked_trademark'
        else if (hasConflict) recommendation = 'caution_conflict'
        else if (
          (hasDemand || hasStrongSerpWeakness) &&
          !serpHeavilySaturated &&
          !highKdSaturated &&
          !tinySearchVolume &&
          (opportunityScore >= 50 || hasStrongSerpWeakness) &&
          availableDomains.length > 0
        ) {
          recommendation = 'go_verify_openseo'
        }

        const nextOpenseoPrompt = `Call openseo research_keywords / get_keyword_metrics (US, en) for "${seed}" and top long-tails [${suggest.suggestions
          .slice(0, 5)
          .map((s) => `"${s.keyword}"`)
          .join(', ')}], plus get_serp_results for "${seed}" to verify KD <= 25 and weak top-10 pages.`

        const nextInitCommand = bestDomain
          ? `aisaaskit project init ${recommendedSlug} --template ${templateName} --domain ${bestDomain}`
          : `aisaaskit project init ${recommendedSlug} --template ${templateName}`

        const warnings: string[] = []
        if (serp.degraded) {
          warnings.push(
            serp.warning ??
              `SERP results degraded (${serp.degrade_reason ?? 'unverified'}); weakness score neutralized (${serp.serp_weakness_score}). Verify via OpenSEO MCP.`,
          )
        }
        if (highKdSaturated) {
          warnings.push(
            `OpenSEO reports high keyword difficulty (KD=${serp.keyword_metrics?.keyword_difficulty}) for "${seed}" — target lower-KD long-tail modifiers before committing.`,
          )
        }
        if (tinySearchVolume) {
          warnings.push(
            `OpenSEO reports very low monthly search volume (${serp.keyword_metrics?.search_volume}/mo) for "${seed}".`,
          )
        }
        if (pain.filtered_irrelevant_count > 0) {
          warnings.push(
            `Filtered ${pain.filtered_irrelevant_count} irrelevant HN/GitHub pain signal(s) that did not match core domain tokens for "${seed}".`,
          )
        }
        if (pain.filtered_noise_count > 0) {
          warnings.push(
            `Filtered ${pain.filtered_noise_count} noisy/oversized pain signal(s) (README dumps, URL walls, or off-topic titles) for "${seed}".`,
          )
        }
        if (softConflicts.length > 0) {
          const summaryList = softConflicts
            .slice(0, 3)
            .map((sc) => `${sc.site} (${sc.source}: ${sc.matched_terms.slice(0, 2).join(', ')})`)
            .join('; ')
          warnings.push(
            `Cross-site semantic/competitor cannibalization risk (${softConflicts.length}): ${summaryList}. Review overlap before launching a separate site.`,
          )
        }

        if (competitor?.blocked_by_waf) {
          warnings.push(
            `Competitor spy for ${competitor.url} was blocked by WAF (${competitor.waf_provider ?? 'unknown'}, HTTP ${competitor.http_status}); SEO/GEO signals are unverified.`,
          )
        }
        if (portfolio.portfolio_unverified) {
          warnings.push(
            `Portfolio collision check against AISaaS Console failed (${portfolio.error ?? 'network error'}); portfolio_unverified=true.`,
          )
        }

        const notices: string[] = [
          'Combine this zero-cost brief with OpenSEO MCP (KD / Volume / CPC / SERP) before committing to domain purchase.',
          ...warnings,
        ]
        if (availableDomains.length === 0) {
          notices.push(
            'No available .com candidate domain found for this seed — brainstorm an alternate brandable name and run `aisaaskit discover domain --names ...` before passing --domain.',
          )
        }

        const payload = {
          seed,
          site_type: siteType,
          opportunity_score: opportunityScore,
          score_breakdown: scoreBreakdown,
          recommendation,
          trademark_clean: trademarkHits.length === 0,
          trademark_hits: trademarkHits,
          recommended_slug: recommendedSlug,
          suggested_domain: bestDomain,
          longtail_count: suggest.count,
          pain_signal_count: pain.total,
          filtered_irrelevant_count: pain.filtered_irrelevant_count,
          filtered_noise_count: pain.filtered_noise_count,
          serp_weakness_score: serp.serp_weakness_score,
          serp_degraded: serp.degraded,
          ...(serp.degraded && serp.degrade_reason
            ? { serp_degradation_reason: serp.degrade_reason }
            : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(serp.keyword_metrics ? { keyword_metrics: serp.keyword_metrics } : {}),
          available_domains: availableDomains,
          portfolio_checked: portfolio.checked || Boolean(excludeDir),
          ...(portfolio.portfolio_unverified ? { portfolio_unverified: true } : {}),
          portfolio_conflicts: allConflicts,
          soft_conflicts: softConflicts,
          niche_evaluation: nicheEvaluation,
          next_openseo_prompt: nextOpenseoPrompt,
          next_init_command: nextInitCommand,
          top_suggestions: suggest.suggestions.slice(0, 10),
          top_pain_signals: pain.signals.slice(0, 8),
          top_serp_results: serp.results.slice(0, 10),
          domain_checks: domains,
          ...(competitor ? { competitor_spy: competitor } : {}),
        }

        const verdict: 'passed' | 'failed' =
          recommendation === 'caution_conflict' || recommendation === 'blocked_trademark' ? 'failed' : 'passed'

        return { payload, notices, warnings, verdict }
      }

      if (parsedSeeds.length > 0) {
        const batchEntries = await runWithConcurrency(
          parsedSeeds,
          BRIEF_BATCH_CONCURRENCY,
          (seedItem) => evaluateSeedBrief(seedItem),
        )

        batchEntries.sort(
          (a, b) =>
            b.payload.opportunity_score - a.payload.opportunity_score ||
            b.payload.serp_weakness_score - a.payload.serp_weakness_score ||
            a.payload.seed.localeCompare(b.payload.seed),
        )

        const ranked = batchEntries.map((entry, idx) => ({
          rank: idx + 1,
          seed: entry.payload.seed,
          opportunity_score: entry.payload.opportunity_score,
          score_breakdown: entry.payload.score_breakdown,
          recommendation: entry.payload.recommendation,
          trademark_clean: entry.payload.trademark_clean,
          portfolio_conflicts: entry.payload.portfolio_conflicts,
          soft_conflicts: entry.payload.soft_conflicts,
          serp_weakness_score: entry.payload.serp_weakness_score,
          serp_degraded: entry.payload.serp_degraded,
          ...(entry.payload.serp_degradation_reason
            ? { serp_degradation_reason: entry.payload.serp_degradation_reason }
            : {}),
          ...(entry.payload.keyword_metrics ? { keyword_metrics: entry.payload.keyword_metrics } : {}),
          pain_count: entry.payload.pain_signal_count,
          filtered_irrelevant_count: entry.payload.filtered_irrelevant_count,
          filtered_noise_count: entry.payload.filtered_noise_count,
          suggestions_count: entry.payload.longtail_count,
          available_domains_count: entry.payload.available_domains.length,
          top_available_domains: entry.payload.available_domains.slice(0, 3),
        }))

        const notices: string[] = [
          'Combine top-ranked seeds with OpenSEO MCP (KD / Volume / CPC / SERP) before committing to domain purchase.',
        ]
        for (const entry of batchEntries) {
          for (const w of entry.warnings) {
            notices.push(`[${entry.payload.seed}] ${w}`)
          }
        }
        if (rawSeedCount > MAX_BATCH_BRIEF_SEEDS) {
          notices.push(
            `Evaluated first ${MAX_BATCH_BRIEF_SEEDS} deduplicated seeds (received ${rawSeedCount}; capped at ${MAX_BATCH_BRIEF_SEEDS}).`,
          )
        }

        const hasViableCandidate = batchEntries.some((entry) => entry.verdict === 'passed')
        return okResult(
          DISCOVER_BRIEF_SPEC.id,
          {
            mode: 'batch',
            site_type: siteType,
            count: batchEntries.length,
            ranked,
            results: batchEntries.map((entry) => entry.payload),
          },
          {
            verdict: hasViableCandidate ? 'passed' : 'failed',
            notices,
          },
        )
      }

      const single = await evaluateSeedBrief(singleSeed)
      return okResult(DISCOVER_BRIEF_SPEC.id, single.payload, {
        verdict: single.verdict,
        notices: single.notices,
      })
    },
    { service: 'discover', owner: 'builtin' },
  )
}
