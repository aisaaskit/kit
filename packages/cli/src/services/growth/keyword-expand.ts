import { createHash } from 'node:crypto'
import {
  controlApiPath,
  EXIT_CODES,
  projectApiPath,
  type CommandSpec,
} from '@aisaaskit/contracts'
import { loadAppLinksState } from '../../core/app-links.js'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../../core/argv.js'
import {
  consoleFetchJson,
  ConsoleHttpError,
  resolveConsoleConnection,
  type ConsoleConnection,
  type ConsoleTargetEnv,
  type ResolveConsoleConnectionOptions,
} from '../../core/console-client.js'
import { CLI_VERSION } from '../../core/constants.js'
import {
  resolveVaultCredentials,
  type VaultResolveResponse,
} from '../../core/credential-vault.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import type { CommandContext, CommandRegistry } from '../../core/registry.js'
import { checkTrademarks } from '../discover/index.js'
import {
  fetchSitemapUrls,
  normalizeDomainHost,
  runWithConcurrency,
} from './seo-growth-ops.js'
import {
  callOpenSeoMcpTool as callSharedOpenSeoMcpTool,
  fetchAllTrackedKeywords,
  filterActiveDomainRankTrackers,
  resolveOpenSeoMcpConfig,
  resolveOpenSeoProjectByDomain,
  type OpenSeoMcpConfig,
} from './openseo-mcp.js'
import { createConsoleAuthHttpError } from '../../core/console-client.js'

const USER_AGENT = `aisaaskit-keyword-expand/${CLI_VERSION}`
const DEFAULT_MAX_CANDIDATES = 40
const DEFAULT_BUDGET_CAP_USD = 0.25
const DEFAULT_MAX_TICKETS = 2
const HARD_MAX_TICKETS = 10
const MAX_AUTO_SEEDS = 6
const MAX_EXPLICIT_SEEDS = 8
const HARD_MAX_SEEDS = 24
const MAX_ALPHABET_SEEDS = 2
const MAX_TRACK_KEYWORDS = 15
const MAX_LOCALE_TITLE_PAGES = 12
const LOCALE_TITLE_FETCH_TIMEOUT_MS = 4_000
const LOCALE_TITLE_FETCH_CONCURRENCY = 6
const AUTOCOMPLETE_TIMEOUT_MS = 8_000
const OPENSEO_MCP_TIMEOUT_MS = 25_000

const LOCALE_PATH_SEGMENTS = new Set([
  'en',
  'es',
  'ru',
  'fr',
  'de',
  'pt',
  'ja',
  'zh',
  'ko',
  'it',
  'nl',
  'pl',
  'vi',
  'id',
  'tr',
  'ar',
  'en-us',
  'es-es',
  'pt-br',
])

const SITEMAP_BOILERPLATE_SEGMENTS = new Set([
  'index',
  'home',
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
  'register',
  'account',
  'refund',
  'refunds',
  'legal',
  'cookie',
  'cookies',
  'faq',
  'help',
  'support',
  'status',
  'api',
  'sitemap',
  '404',
  '500',
  'search',
  'changelog',
  'press',
  'careers',
  'security',
  'dmca',
])

const SITEMAP_CONTAINER_SEGMENTS = new Set([
  'tool',
  'tools',
  'guide',
  'guides',
  'blog',
  'post',
  'posts',
  'page',
  'pages',
  'article',
  'articles',
  'template',
  'templates',
  'worksheet',
  'worksheets',
  'calculator',
  'calculators',
  'game',
  'games',
  'play',
  'docs',
  'doc',
  'p',
  's',
  'c',
  'category',
  'categories',
  'tag',
  'tags',
])

const STOPWORDS_BY_LANG: Record<string, Set<string>> = {
  en: new Set([
    'a', 'an', 'the', 'and', 'or', 'for', 'to', 'of', 'in', 'on', 'with', 'by', 'at', 'from',
    'is', 'are', 'was', 'be', 'my', 'your', 'our', 'this', 'that', 'it', 'as', 'do', 'does',
    'can', 'how', 'what', 'where', 'when', 'why', 'which', 'who', 'i', 'we', 'you',
  ]),
  es: new Set([
    'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'en', 'con', 'por',
    'para', 'y', 'o', 'a', 'al', 'como', 'qué', 'que', 'cuál', 'cual', 'mi', 'tu', 'su',
  ]),
  ru: new Set([
    'и', 'в', 'во', 'на', 'с', 'со', 'по', 'для', 'из', 'к', 'от', 'до', 'или', 'как', 'что',
    'где', 'когда', 'мой', 'ваш', 'это', 'этот',
  ]),
  fr: new Set([
    'le', 'la', 'les', 'un', 'une', 'des', 'de', 'du', 'en', 'pour', 'avec', 'par', 'et', 'ou',
    'à', 'au', 'aux', 'comment', 'quel', 'quelle',
  ]),
  de: new Set([
    'der', 'die', 'das', 'ein', 'eine', 'und', 'oder', 'für', 'mit', 'von', 'zu', 'im', 'in',
    'auf', 'wie', 'was', 'wo',
  ]),
  pt: new Set([
    'o', 'a', 'os', 'as', 'um', 'uma', 'de', 'do', 'da', 'em', 'para', 'com', 'por', 'e', 'ou',
    'como', 'qual',
  ]),
}

const GENERIC_CLUSTER_FILLERS = new Set([
  'free', 'best', 'top', 'online', 'new', '2025', '2026', '2027',
  'gratis', 'gratuito', 'gratuit', 'kostenlos', 'бесплатно', 'онлайн',
  'en', 'ligne', 'para', 'imprimir', 'zum', 'ausdrucken',
])

const LANGUAGE_COUNTRY_MAP: Record<string, string> = {
  en: 'us',
  es: 'es',
  ru: 'ru',
  fr: 'fr',
  de: 'de',
  pt: 'br',
  ja: 'jp',
  ko: 'kr',
  it: 'it',
  nl: 'nl',
  pl: 'pl',
  zh: 'tw',
}

const LANGUAGE_LOCATION_CODE_MAP: Record<string, number> = {
  en: 2840, // United States
  es: 2724, // Spain
  ru: 2840, // Fallback to US (DataForSEO/OpenSEO rejects 2643)
  fr: 2250, // France
  de: 2276, // Germany
  pt: 2076, // Brazil
  ja: 2392, // Japan
  it: 2380, // Italy
  nl: 2528, // Netherlands
}

const EXTRA_TRADEMARK_RULES: ReadonlyArray<{ term: string; pattern: RegExp; reason: string }> = [
  {
    term: '75-hard',
    pattern: /\b75[\s-]?hard\b/i,
    reason: 'Andy Frisella / 75 Hard registered trademark — avoid in product name or domain',
  },
]

export type KeywordIntent = 'tool' | 'template' | 'comparison' | 'guide'
export type KeywordClassification = 'new_page' | 'expand_existing' | 'already_covered'

export interface SeedItem {
  seed: string
  source: 'flag' | 'gsc_top_query' | 'openseo_zero_hit_prompt' | 'sitemap_route'
  impressions?: number
}

export interface SitemapEntry {
  url: string
  pathname: string
  locale: string | null
  slug: string
  tokens: string[]
  page_title?: string
  page_h1?: string
  heading_tokens?: string[]
}

export interface KeywordMetricsData {
  search_volume?: number | null
  keyword_difficulty?: number | null
  cpc_usd?: number | null
  search_intent?: string | null
}

export interface KeywordCandidate {
  keyword: string
  normalized: string
  source_seed: string
  seed_source: SeedItem['source']
  source_query: string
  provider: 'google' | 'ddg' | 'seed'
  classification: KeywordClassification
  intent: KeywordIntent
  matched_url: string | null
  overlap_score: number
  trademark_caution: boolean
  trademark_hits: Array<{ term: string; reason: string }>
  opportunity_score: number
  metrics?: KeywordMetricsData
}

export interface NewPageCluster {
  cluster_id: string
  primary_keyword: string
  suggested_slug: string
  intent: KeywordIntent
  opportunity_score: number
  trademark_caution: boolean
  trademark_hits: Array<{ term: string; reason: string }>
  keywords: string[]
  variant_count: number
  seed_sources: string[]
  max_sitemap_overlap: number
  search_volume?: number | null
  keyword_difficulty?: number | null
  cpc_usd?: number | null
  rationale: string
}

export interface ExpandExistingCluster {
  existing_url: string
  opportunity_score: number
  trademark_caution: boolean
  trademark_hits: Array<{ term: string; reason: string }>
  keywords: string[]
  primary_keyword: string
  avg_overlap_score: number
  search_volume?: number | null
  keyword_difficulty?: number | null
  recommended_action: string
}

export interface AlreadyCoveredItem {
  keyword: string
  matched_url: string
  overlap_score: number
}

export interface VolumeCheckResult {
  enabled: boolean
  dry_run: boolean
  provider: 'openseo' | 'none'
  status:
    | 'disabled'
    | 'dry_run_preview'
    | 'completed'
    | 'skipped_budget_exceeded'
    | 'skipped_missing_credentials'
    | 'skipped_missing_project'
    | 'error'
  budget_cap_usd: number
  estimated_cost_usd: number
  candidates_planned: number
  checked_count: number
  credits_charged?: number
  credits_remaining?: number
  error?: string
}

export interface TrackResult {
  enabled: boolean
  dry_run: boolean
  method: 'openseo_mcp' | 'none'
  status:
    | 'disabled'
    | 'dry_run_preview'
    | 'completed'
    | 'up_to_date'
    | 'skipped_budget_exceeded'
    | 'skipped_missing_credentials'
    | 'skipped_missing_project'
    | 'skipped_missing_tracker'
    | 'error'
  openseo_project_id?: string
  tracker_id?: string
  existing_tracked_count: number
  planned_keywords: string[]
  keywords_added: string[]
  skipped_already_tracked: string[]
  added_count: number
  estimated_check_cost_usd?: number
  estimated_check_credits?: number
  error?: string
}

export interface DispatchResult {
  enabled: boolean
  dry_run: boolean
  status:
    | 'disabled'
    | 'dry_run_preview'
    | 'completed'
    | 'no_eligible_clusters'
    | 'skipped_missing_console'
    | 'error'
  max_tickets: number
  created_count: number
  skipped_duplicate_count: number
  skipped_trademark_count: number
  planned_tickets: Array<{
    fingerprint: string
    title: string
    suggested_slug: string
    primary_keyword: string
    opportunity_score: number
    priority: 'P1' | 'P2'
  }>
  created_tickets: Array<{
    ticket_id?: string
    fingerprint: string
    title: string
    suggested_slug: string
    status: string
  }>
  error?: string
}

export interface KeywordExpandOutput {
  schema_version: 1
  project_id: string | null
  domain: string | null
  env: ConsoleTargetEnv
  lang: string
  dry_run: boolean
  generated_at: string
  existing_sitemap_count: number
  locale_titles_fetched?: number
  seeds_used: string[]
  truncated_seeds?: string[]
  seed_details: SeedItem[]
  notices?: string[]
  modifiers_used: string[]
  alphabet_enabled: boolean
  autocomplete_stats: {
    queries_sent: number
    google_hits: number
    ddg_fallbacks: number
    errors_count: number
  }
  candidates_total: number
  clusters: {
    new_page: NewPageCluster[]
    expand_existing: ExpandExistingCluster[]
    already_covered: AlreadyCoveredItem[]
  }
  volume_check: VolumeCheckResult
  track_result: TrackResult
  dispatch_result: DispatchResult
}

export interface KeywordExpandInput {
  projectId?: string
  domain?: string
  siteType?: string | null
  env?: ConsoleTargetEnv
  days?: number
  seeds?: string[]
  maxSeeds?: number
  lang?: string
  modifiers?: string[]
  alphabet?: boolean
  maxCandidates?: number
  withVolume?: boolean
  budgetCapUsd?: number
  track?: boolean
  dispatch?: boolean
  maxTickets?: number
  fetchLocaleTitles?: boolean
  dryRun?: boolean
  consoleConn?: ConsoleConnection | null
  consoleOpts?: ResolveConsoleConnectionOptions
  /** Optional pre-fetched Console SEO payload (used for testing / direct injection) */
  seoPayload?: Record<string, unknown> | null
  /** Optional pre-fetched sitemap URLs (used for testing / direct injection) */
  sitemapUrls?: string[]
}

export interface KeywordExpandDeps {
  fetchImpl?: typeof fetch
  resolveVaultImpl?: (opts: {
    keys?: string[]
    env?: ConsoleTargetEnv
    consoleOpts?: ResolveConsoleConnectionOptions
    fetchImpl?: typeof fetch
  }) => Promise<VaultResolveResponse | null>
  envMap?: Record<string, string | undefined>
  alphabetDelayMs?: number
}

// ============================================================================
// Normalization, Tokenization, Stemming & Trademark Guard
// ============================================================================

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null
}

function toFiniteNum(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim().length > 0) {
    const n = Number(val)
    if (Number.isFinite(n)) return n
  }
  return null
}

export function normalizeLangCode(raw?: string): string {
  const clean = (raw ?? 'en').trim().toLowerCase().split(/[-_]/)[0]
  return clean && /^[a-z]{2,3}$/.test(clean) ? clean : 'en'
}

export function normalizeKeywordText(raw: string): string {
  return raw
    .replace(/["'“”‘’]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function stemKeywordToken(token: string): string {
  const t = token.toLowerCase()
  if (t.length <= 3) return t
  // Light English plural/suffix normalization while preserving numbers and non-Latin tokens
  if (/^[a-z]+$/.test(t)) {
    if (t.endsWith('ies') && t.length > 4) return `${t.slice(0, -3)}y`
    if (t.endsWith('ches') || t.endsWith('shes') || t.endsWith('xes') || t.endsWith('zes')) {
      return t.slice(0, -2)
    }
    if (t.endsWith('s') && !t.endsWith('ss') && !t.endsWith('us') && !t.endsWith('is')) {
      return t.slice(0, -1)
    }
  }
  return t
}

export function tokenizeKeyword(text: string, lang = 'en'): string[] {
  const normalized = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
  const rawTokens = normalized.match(/[\p{L}\p{N}]+/gu) ?? []
  const stops = STOPWORDS_BY_LANG[normalizeLangCode(lang)] ?? STOPWORDS_BY_LANG.en
  const out: string[] = []
  const seen = new Set<string>()
  for (const tok of rawTokens) {
    if (tok.length === 1 && !/^\d$/.test(tok)) continue
    if (stops.has(tok)) continue
    const stemmed = stemKeywordToken(tok)
    if (!stemmed || seen.has(stemmed)) continue
    seen.add(stemmed)
    out.push(stemmed)
  }
  return out
}

export function slugifyKeywordPath(keyword: string, lang = 'en'): string {
  const cleanLang = normalizeLangCode(lang)
  const ascii = keyword
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\p{L}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  const slug = ascii || 'page'
  return cleanLang !== 'en' ? `/${cleanLang}/${slug}` : `/${slug}`
}

export function checkKeywordTrademarks(text: string): Array<{ term: string; reason: string }> {
  const hits = [...checkTrademarks(text)]
  const seen = new Set(hits.map((h) => h.term))
  for (const rule of EXTRA_TRADEMARK_RULES) {
    if (!seen.has(rule.term) && rule.pattern.test(text)) {
      hits.push({ term: rule.term, reason: rule.reason })
      seen.add(rule.term)
    }
  }
  return hits
}

// ============================================================================
// Stage A: Sitemap Parsing & Automatic Seed Extraction
// ============================================================================

export function parseSitemapEntries(urls: readonly string[], lang = 'en'): SitemapEntry[] {
  const entries: SitemapEntry[] = []
  const seen = new Set<string>()
  for (const rawUrl of urls) {
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      continue
    }
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/'
    if (seen.has(pathname)) continue
    seen.add(pathname)

    const segments = pathname
      .split('/')
      .map((s) => {
        try {
          return decodeURIComponent(s).trim().toLowerCase()
        } catch {
          return s.trim().toLowerCase()
        }
      })
      .filter(Boolean)

    let locale: string | null = null
    const contentSegments: string[] = []
    segments.forEach((seg, idx) => {
      if (idx === 0 && LOCALE_PATH_SEGMENTS.has(seg)) {
        locale = seg.split('-')[0]
        return
      }
      if (SITEMAP_CONTAINER_SEGMENTS.has(seg) && idx < segments.length - 1) {
        return
      }
      contentSegments.push(seg)
    })

    const isLocaleOnlyRoot = segments.length === 1 && locale !== null && contentSegments.length === 0
    const effectiveSegments =
      contentSegments.length > 0 ? contentSegments : isLocaleOnlyRoot ? [] : segments
    const slug = effectiveSegments
      .join('-')
      .replace(/\.html?$/i, '')
      .replace(/[^a-z0-9\p{L}-]+/gu, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '')

    let tokens = tokenizeKeyword(slug.replace(/-/g, ' '), locale ?? lang)
    // Homepage `/` (or locale root `/es`) has empty slug; extract domain root tokens so it
    // participates in anti-cannibalization checks even before HTML title/H1 enrichment.
    if (tokens.length === 0 && (pathname === '/' || isLocaleOnlyRoot)) {
      const hostLabel = parsed.hostname
        .toLowerCase()
        .replace(/^www\./, '')
        .split('.')[0] ?? ''
      const domainPhrase = hostLabel.replace(/[-_]+/g, ' ').trim()
      if (domainPhrase) {
        tokens = tokenizeKeyword(domainPhrase, locale ?? lang)
      }
    }
    entries.push({
      url: rawUrl,
      pathname,
      locale,
      slug,
      tokens,
    })
  }
  return entries
}

function decodeHtmlEntitiesBasic(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&laquo;/gi, '«')
    .replace(/&raquo;/gi, '»')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
}

export function extractHtmlTitleAndH1(html: string): { title: string; h1: string } {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const h1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)
  const clean = (raw: string | undefined): string =>
    raw
      ? decodeHtmlEntitiesBasic(raw.replace(/<[^>]+>/g, ' '))
          .replace(/\s+/g, ' ')
          .trim()
      : ''
  return {
    title: clean(titleMatch?.[1]),
    h1: clean(h1Match?.[1]),
  }
}

export async function enrichSitemapEntriesWithLocaleTitles(
  entries: SitemapEntry[],
  lang: string,
  fetchImpl: typeof fetch = fetch,
  maxPages = MAX_LOCALE_TITLE_PAGES,
): Promise<number> {
  if (entries.length === 0 || maxPages <= 0) return 0
  const cleanLang = normalizeLangCode(lang)

  const localeMatched = entries.filter(
    (e) => e.locale === cleanLang && !SITEMAP_BOILERPLATE_SEGMENTS.has(e.slug),
  )
  const pool =
    localeMatched.length > 0
      ? localeMatched
      : entries.filter((e) => e.locale === null && !SITEMAP_BOILERPLATE_SEGMENTS.has(e.slug))

  if (pool.length === 0) return 0

  // Prioritize ASCII/Latin slug pages first since they carry zero native-script tokens
  // for non-Latin locales (e.g. `/ru/what-is-winter-arc`), while preserving relative order.
  const ordered = [
    ...pool.filter((e) => /^[\x00-\x7F]+$/.test(e.slug)),
    ...pool.filter((e) => !/^[\x00-\x7F]+$/.test(e.slug)),
  ].slice(0, maxPages)

  let enrichedCount = 0
  await runWithConcurrency(ordered, LOCALE_TITLE_FETCH_CONCURRENCY, async (entry) => {
    try {
      const res = await fetchImpl(entry.url, {
        headers: {
          'User-Agent': USER_AGENT,
          'X-AISaaS-QA': '1',
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(LOCALE_TITLE_FETCH_TIMEOUT_MS),
      })
      if (!res.ok) return
      const contentType = res.headers.get('content-type') ?? ''
      if (contentType && !/html|xhtml|text\/plain/i.test(contentType)) return
      const html = await res.text()
      if (!html) return

      const { title, h1 } = extractHtmlTitleAndH1(html)
      if (!title && !h1) return
      if (title) entry.page_title = title
      if (h1) entry.page_h1 = h1

      const headingTokens = tokenizeKeyword(`${title} ${h1}`, entry.locale ?? cleanLang)
      if (headingTokens.length > 0) {
        entry.heading_tokens = headingTokens
        const merged = new Set(entry.tokens)
        for (const tok of headingTokens) {
          merged.add(tok)
        }
        entry.tokens = [...merged]
        enrichedCount++
      }
    } catch {
      // Best-effort lightweight enrichment; never fail keyword-expand on individual page timeouts
    }
  })

  return enrichedCount
}

function cleanPromptToSeed(promptText: string, topic?: string): string | null {
  const trimmedTopic = (topic ?? '').trim()
  let cleaned = promptText
    .trim()
    .replace(/^(?:how\s+(?:do\s+i|can\s+i|can\s+a\s+\w+\s+\w+|to)\s+|what\s+is\s+the\s+best\s+|what\s+are\s+the\s+best\s+|where\s+can\s+i\s+(?:find|search|get)\s+|which\s+\w+\s+)/i, '')
    .replace(/\b(?:for\s+my\s+\w+(?:\s+\w+)?|on\s+my\s+\w+(?:\s+\w+)?|in\s+202[4-9]|for\s+us\s+\w+\s+brands?)\b/gi, '')
    .replace(/[?!.,;:"'()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  const TRAILING_DANGLING = new Set([
    'to',
    'for',
    'and',
    'or',
    'of',
    'in',
    'on',
    'with',
    'into',
    'from',
    'by',
    'at',
    'a',
    'an',
    'the',
    'my',
    'your',
    'is',
    'are',
  ])
  const trimDangling = (arr: string[]): string[] => {
    const out = [...arr]
    while (out.length > 2 && TRAILING_DANGLING.has(out[out.length - 1]!.toLowerCase())) {
      out.pop()
    }
    return out
  }

  const words = cleaned.split(' ').filter((w) => w.length > 1)
  if (words.length >= 2 && words.length <= 6) {
    return trimDangling(words).join(' ').toLowerCase()
  }
  if (words.length > 6) {
    // Prefer a concise 4-5 word phrase from the cleaned prompt without dangling prepositions
    return trimDangling(words.slice(0, 5)).join(' ').toLowerCase()
  }
  if (trimmedTopic && trimmedTopic.length >= 3 && trimmedTopic.length <= 50) {
    return trimmedTopic.replace(/[&/]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
  }
  return null
}

function isBrandedOrNoisySeed(
  query: string,
  domain?: string | null,
  projectId?: string | null,
  lang = 'en',
): boolean {
  if (/[:;]/.test(query)) return true
  const norm = normalizeKeywordText(query)
  if (!norm || norm.length < 3 || norm.length > 65) return true
  if (/^(?:here\s+is|this\s+is|there\s+are)\b/i.test(norm)) return true
  const words = norm.split(' ').filter(Boolean)
  if (words.length < 2 || words.length > 7) return true
  if (lang === 'en' && /[\u0400-\u04FF\u4E00-\u9FFF\u0600-\u06FF]/.test(norm)) return true
  if (lang === 'ru' && !/[\u0400-\u04FF]/.test(norm)) return true
  if (domain) {
    const brandStem = normalizeDomainHost(domain).split('.')[0] ?? ''
    if (brandStem.length >= 4 && norm === brandStem) return true
  }
  if (projectId && projectId.length >= 4 && norm === projectId.toLowerCase()) return true
  return false
}

export function extractAutoSeeds(params: {
  seoPayload: Record<string, unknown> | null
  sitemapEntries: readonly SitemapEntry[]
  domain?: string | null
  projectId?: string | null
  lang?: string
  maxSeeds?: number
}): SeedItem[] {
  const maxSeeds = params.maxSeeds ?? MAX_AUTO_SEEDS
  const lang = normalizeLangCode(params.lang)
  const out: SeedItem[] = []
  const seen = new Set<string>()

  const pushSeed = (raw: string, source: SeedItem['source'], impressions?: number): void => {
    if (out.length >= maxSeeds) return
    const norm = normalizeKeywordText(raw)
    if (!norm || seen.has(norm)) return
    if (isBrandedOrNoisySeed(norm, params.domain, params.projectId, lang)) return
    seen.add(norm)
    out.push({ seed: norm, source, ...(impressions !== undefined ? { impressions } : {}) })
  }

  // 1. Console GSC 28d high-impression queries (up to 3)
  const rawQueries = Array.isArray(params.seoPayload?.top_queries)
    ? params.seoPayload.top_queries
    : Array.isArray(params.seoPayload?.queries)
      ? params.seoPayload.queries
      : []

  const gscQueries: Array<{ query: string; impressions: number }> = []
  for (const item of rawQueries) {
    const rec = asObj(item)
    if (!rec) continue
    const query = typeof rec.query === 'string' ? rec.query.trim() : ''
    const impressions = toFiniteNum(rec.impressions) ?? 0
    if (!query) continue
    gscQueries.push({ query, impressions })
  }
  gscQueries.sort((a, b) => b.impressions - a.impressions)
  let gscAdded = 0
  for (const q of gscQueries) {
    if (gscAdded >= 3 || out.length >= maxSeeds) break
    const before = out.length
    pushSeed(q.query, 'gsc_top_query', q.impressions)
    if (out.length > before) gscAdded++
  }

  // 2. Console OpenSEO zero-hit AI prompts (up to 2)
  const openseo = asObj(params.seoPayload?.openseo)
  const geoIntel = asObj(openseo?.geo_intelligence)
  const zeroHitPrompts = Array.isArray(geoIntel?.zero_hit_prompts)
    ? geoIntel.zero_hit_prompts
    : Array.isArray(openseo?.zero_hit_prompts)
      ? openseo.zero_hit_prompts
      : []

  let promptAdded = 0
  for (const item of zeroHitPrompts) {
    if (promptAdded >= 2 || out.length >= maxSeeds) break
    const rec = asObj(item)
    const text = typeof rec?.text === 'string' ? rec.text : typeof item === 'string' ? item : ''
    const topic = typeof rec?.topic === 'string' ? rec.topic : undefined
    const derived = cleanPromptToSeed(text, topic)
    if (!derived) continue
    const before = out.length
    pushSeed(derived, 'openseo_zero_hit_prompt')
    if (out.length > before) promptAdded++
  }

  // 3. Sitemap top routes (fill remaining slots)
  const sortedEntries = [...params.sitemapEntries]
    .filter((e) => {
      if (!e.slug || e.pathname === '/') return false
      if (SITEMAP_BOILERPLATE_SEGMENTS.has(e.slug)) return false
      if (e.tokens.length < 2 || e.tokens.length > 6) return false
      if (lang !== 'en' && e.locale && e.locale !== lang) return false
      return true
    })
    .sort((a, b) => a.pathname.split('/').length - b.pathname.split('/').length || a.slug.length - b.slug.length)

  for (const entry of sortedEntries) {
    if (out.length >= maxSeeds) break
    const phrase = entry.slug.replace(/-/g, ' ')
    pushSeed(phrase, 'sitemap_route')
  }

  return out
}

// ============================================================================
// Stage B: Language-Aware Modifiers & Autocomplete Expansion
// ============================================================================

export function resolveDefaultModifiers(lang = 'en', siteType?: string | null): string[] {
  const cleanLang = normalizeLangCode(lang)
  if (cleanLang === 'es') {
    return ['gratis', 'para imprimir', 'online', 'plantilla', 'generador', 'pdf']
  }
  if (cleanLang === 'ru') {
    return ['бесплатно', 'онлайн', 'шаблон', 'генератор', 'pdf', 'распечатать']
  }
  if (cleanLang === 'fr') {
    return ['gratuit', 'en ligne', 'modèle', 'générateur', 'à imprimer', 'pdf']
  }
  if (cleanLang === 'de') {
    return ['kostenlos', 'online', 'vorlage', 'generator', 'zum ausdrucken', 'pdf']
  }
  if (cleanLang === 'pt') {
    return ['grátis', 'online', 'modelo', 'gerador', 'para imprimir', 'pdf']
  }

  const normalizedType = (siteType ?? '').toLowerCase()
  if (normalizedType.includes('game')) {
    return ['free', 'online', 'unblocked', 'solver', 'daily', 'strategy']
  }
  if (normalizedType.includes('saas') || normalizedType.includes('compliance') || normalizedType.includes('audit')) {
    return ['free', 'online', 'checker', 'template', 'generator', 'vs']
  }
  return ['free', 'printable', 'online', 'template', 'generator', 'vs']
}

const PREFIX_STYLE_MODIFIERS = new Set([
  'free',
  'best',
  'how to',
  'plantilla',
  'generador',
  'modèle',
  'générateur',
  'modelo',
  'gerador',
  'шаблон',
  'генератор',
])

export function buildExpansionQueries(
  seeds: readonly SeedItem[],
  modifiers: readonly string[],
  alphabet = false,
): Array<{ query: string; seedItem: SeedItem }> {
  const queries: Array<{ query: string; seedItem: SeedItem }> = []
  const seen = new Set<string>()

  const addQuery = (query: string, seedItem: SeedItem) => {
    const norm = query.replace(/\s+/g, ' ').trim().toLowerCase()
    if (!norm || seen.has(norm)) return
    seen.add(norm)
    queries.push({ query: norm, seedItem })
  }

  const cappedModifiers = modifiers.slice(0, 6)
  for (const seedItem of seeds) {
    const base = seedItem.seed.trim()
    if (!base) continue
    addQuery(base, seedItem)
    for (const rawMod of cappedModifiers) {
      const mod = rawMod.trim().toLowerCase()
      if (!mod || base.includes(mod)) continue
      if (PREFIX_STYLE_MODIFIERS.has(mod)) {
        addQuery(`${mod} ${base}`, seedItem)
      } else {
        addQuery(`${base} ${mod}`, seedItem)
      }
    }
  }

  if (alphabet) {
    const letters = 'abcdefghijklmnopqrstuvwxyz'.split('')
    for (const seedItem of seeds.slice(0, MAX_ALPHABET_SEEDS)) {
      const base = seedItem.seed.trim()
      if (!base) continue
      for (const ch of letters) {
        addQuery(`${base} ${ch}`, seedItem)
      }
    }
  }

  return queries
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

async function fetchAutocompleteSingle(
  query: string,
  lang: string,
  country: string,
  fetchImpl: typeof fetch,
): Promise<{ suggestions: string[]; provider: 'google' | 'ddg'; error?: string }> {
  const googleUrl = `https://suggestqueries.google.com/complete/search?client=firefox&hl=${encodeURIComponent(lang)}&gl=${encodeURIComponent(country)}&q=${encodeURIComponent(query)}`
  let googleError: string | undefined

  try {
    const res = await fetchImpl(googleUrl, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(AUTOCOMPLETE_TIMEOUT_MS),
    })
    if (res.ok) {
      const data = (await res.json()) as unknown
      if (Array.isArray(data) && Array.isArray(data[1])) {
        const list = (data[1] as unknown[]).map((x) => String(x).trim()).filter(Boolean)
        if (list.length > 0) {
          return { suggestions: list, provider: 'google' }
        }
      }
    } else {
      googleError = `Google Suggest HTTP ${res.status}`
    }
  } catch (err) {
    googleError = err instanceof Error ? err.message : String(err)
  }

  // DuckDuckGo Suggest fallback
  const ddgLocale = `${country.toLowerCase()}-${lang.toLowerCase()}`
  const ddgUrl = `https://duckduckgo.com/ac/?q=${encodeURIComponent(query)}&kl=${encodeURIComponent(ddgLocale)}&type=list`
  try {
    const ddgRes = await fetchImpl(ddgUrl, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(AUTOCOMPLETE_TIMEOUT_MS),
    })
    if (ddgRes.ok) {
      const ddgData = (await ddgRes.json()) as unknown
      if (Array.isArray(ddgData) && Array.isArray(ddgData[1])) {
        const list = (ddgData[1] as unknown[]).map((x) => String(x).trim()).filter(Boolean)
        if (list.length > 0) {
          return { suggestions: list, provider: 'ddg' }
        }
      }
    }
  } catch (err) {
    return {
      suggestions: [],
      provider: 'ddg',
      error: googleError ?? (err instanceof Error ? err.message : String(err)),
    }
  }

  return { suggestions: [], provider: 'google', ...(googleError ? { error: googleError } : {}) }
}

// ============================================================================
// Stage C: Intent Detection, Anti-Cannibalization Classification & Clustering
// ============================================================================

export function detectKeywordIntent(keyword: string): KeywordIntent {
  const lower = keyword.toLowerCase()
  if (
    /\b(vs|versus|alternative|alternatives|compare|comparison|better than|diferencia|comparar)\b/i.test(
      lower,
    ) ||
    /(?:против|сравнение|аналог)/i.test(lower)
  ) {
    return 'comparison'
  }
  if (
    /\b(generator|calculator|checker|converter|maker|builder|validator|scanner|solver|extractor|analyzer|audit|tool|online|generador|calculadora|verificador|générateur|gerador)\b/i.test(
      lower,
    ) ||
    /(?:генератор|калькулятор|проверка|онлайн)/i.test(lower)
  ) {
    return 'tool'
  }
  if (
    /\b(template|templates|printable|worksheet|worksheets|sheet|sheets|pdf|contract|checklist|sample|example|form|plantilla|para imprimir|hoja|hojas|modèle|vorlage|modelo|imprimir)\b/i.test(
      lower,
    ) ||
    /(?:шаблон|распечатать|бланк|таблица)/i.test(lower)
  ) {
    return 'template'
  }
  return 'guide'
}

const CYRILLIC_TRANSLIT_MAP: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
}

function toCrossScriptPhoneticKey(token: string): string | null {
  let latin: string
  if (/[\u0400-\u04FF]/.test(token)) {
    let out = ''
    for (const ch of token.toLowerCase()) {
      out += CYRILLIC_TRANSLIT_MAP[ch] ?? ch
    }
    latin = out
  } else if (/^[a-z]+$/.test(token)) {
    latin = token
  } else {
    return null
  }
  const normalized = latin
    .replace(/w/g, 'v')
    .replace(/ph/g, 'f')
    .replace(/c(?!h)/g, 'k')
  return normalized.length >= 3 ? normalized : null
}

export function classifyCandidateAgainstSite(params: {
  keyword: string
  sitemapEntries: readonly SitemapEntry[]
  gscQueries?: ReadonlyMap<string, { impressions: number; clicks: number; position: number }>
  lang?: string
}): {
  classification: KeywordClassification
  matched_url: string | null
  overlap_score: number
} {
  const lang = normalizeLangCode(params.lang)
  const candNorm = normalizeKeywordText(params.keyword)
  const candTokens = tokenizeKeyword(candNorm, lang)
  const candTokenSet = new Set(candTokens)
  const candHasCyrillic = /[\u0400-\u04FF]/.test(candNorm)
  const candSlug = candNorm
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\p{L}]+/gu, '-')
    .replace(/^-+|-+$/g, '')

  let bestUrl: string | null = null
  let bestScore = 0
  let bestRankScore = 0
  let bestExactSlug = false
  let bestCandCoverage = 0
  let bestEntryCoverage = 0
  let bestOverlapCount = 0
  let bestExtraTokens = candTokens.length
  let bestMatchedViaHeading = false
  let bestHeadingExactSubstring = false

  // When a non-English locale has dedicated localized routes in sitemap (e.g. /ru/*, /es/*),
  // match candidates strictly against that locale's pages instead of English root routes (locale === null).
  const hasTargetLocaleEntries =
    lang !== 'en' && params.sitemapEntries.some((e) => e.locale === lang)

  for (const entry of params.sitemapEntries) {
    if (entry.tokens.length === 0) continue
    // If the candidate targets a non-EN language and entry is explicitly a different locale, penalize match
    if (lang !== 'en' && entry.locale && entry.locale !== lang) continue
    if (hasTargetLocaleEntries && entry.locale !== lang) continue
    if (lang === 'en' && entry.locale && entry.locale !== 'en') continue

    const exactSlug = Boolean(entry.slug) && entry.slug === candSlug
    const entryTokenSet = new Set(entry.tokens)
    const hasHeadingTokens = Array.isArray(entry.heading_tokens) && entry.heading_tokens.length > 0
    const enableCrossScript =
      hasHeadingTokens &&
      (candHasCyrillic || entry.tokens.some((tok) => /[\u0400-\u04FF]/.test(tok)))
    const entryPhoneticSet = enableCrossScript
      ? new Set(
          entry.tokens
            .map((tok) => toCrossScriptPhoneticKey(tok))
            .filter((k): k is string => k !== null),
        )
      : null

    let overlapCount = 0
    for (const tok of candTokenSet) {
      if (entryTokenSet.has(tok)) {
        overlapCount++
      } else if (entryPhoneticSet) {
        const pk = toCrossScriptPhoneticKey(tok)
        if (pk && entryPhoneticSet.has(pk)) {
          overlapCount++
        }
      }
    }

    const headingBlob = hasHeadingTokens
      ? normalizeKeywordText(`${entry.page_title ?? ''} ${entry.page_h1 ?? ''}`)
      : ''
    const headingExactSubstring =
      Boolean(headingBlob) && candNorm.length >= 4 && headingBlob.includes(candNorm)

    if (!exactSlug && overlapCount === 0 && !headingExactSubstring) continue

    const unionSize = new Set([...candTokens, ...entry.tokens]).size || 1
    const jaccard = overlapCount / unionSize
    const candCoverage = candTokens.length > 0 ? overlapCount / candTokens.length : 0
    const entryCoverage = entry.tokens.length > 0 ? overlapCount / entry.tokens.length : 0
    const extraTokens = Math.max(0, candTokens.length - overlapCount)
    const baseCombined = 0.45 * jaccard + 0.3 * candCoverage + 0.25 * entryCoverage

    let combined = exactSlug ? 1 : Number(baseCombined.toFixed(3))
    if (
      !exactSlug &&
      hasHeadingTokens &&
      ((extraTokens === 0 && overlapCount >= 2) ||
        (overlapCount >= 3 && candCoverage >= 0.75) ||
        headingExactSubstring)
    ) {
      const effectiveDenom = Math.max(
        candTokens.length,
        Math.min(entry.tokens.length, candTokens.length + 2),
      )
      const normJaccard = overlapCount / effectiveDenom
      const headingBoosted =
        0.35 * normJaccard +
        0.55 * candCoverage +
        0.1 * entryCoverage +
        (headingExactSubstring ? 0.1 : 0)
      combined = Number(Math.min(0.99, Math.max(baseCombined, headingBoosted)).toFixed(3))
    }

    const localeTieBreak = lang !== 'en' && entry.locale === lang ? 0.02 : 0
    const exactSubTieBreak = headingExactSubstring ? 0.03 : 0
    const rankScore = combined + localeTieBreak + exactSubTieBreak

    if (rankScore > bestRankScore || (exactSlug && !bestExactSlug)) {
      bestScore = combined
      bestRankScore = rankScore
      bestUrl = entry.url
      bestExactSlug = exactSlug
      bestCandCoverage = candCoverage
      bestEntryCoverage = entryCoverage
      bestOverlapCount = overlapCount
      bestExtraTokens = extraTokens
      bestMatchedViaHeading = hasHeadingTokens
      bestHeadingExactSubstring = headingExactSubstring
    }
  }

  // 1. Exact slug or near-identical intent already covered by an existing page
  if (
    bestUrl &&
    (bestExactSlug ||
      (bestCandCoverage >= 0.85 && bestEntryCoverage >= 0.85) ||
      (bestExtraTokens === 0 && bestOverlapCount >= 2 && bestEntryCoverage >= 0.75) ||
      (bestMatchedViaHeading &&
        bestExtraTokens === 0 &&
        (bestOverlapCount >= 3 || bestHeadingExactSubstring || bestScore >= 0.74)))
  ) {
    return {
      classification: 'already_covered',
      matched_url: bestUrl,
      overlap_score: Number(bestScore.toFixed(3)),
    }
  }

  // 2. Strong overlap with an existing page, adding long-tail modifier/angle -> expand_existing
  if (
    bestUrl &&
    (bestScore >= 0.45 ||
      (bestOverlapCount >= 2 && bestEntryCoverage >= 0.5) ||
      (bestMatchedViaHeading && bestExtraTokens === 0 && bestOverlapCount >= 2))
  ) {
    return {
      classification: 'expand_existing',
      matched_url: bestUrl,
      overlap_score: Number(bestScore.toFixed(3)),
    }
  }

  // 3. Also check if GSC already has impressions for this exact query and we have a partial match URL
  if (bestUrl && bestOverlapCount >= 1 && params.gscQueries?.has(candNorm)) {
    return {
      classification: 'expand_existing',
      matched_url: bestUrl,
      overlap_score: Number(Math.max(bestScore, 0.45).toFixed(3)),
    }
  }

  return {
    classification: 'new_page',
    matched_url: bestUrl,
    overlap_score: Number(bestScore.toFixed(3)),
  }
}

function computeCandidateOpportunityScore(params: {
  keyword: string
  intent: KeywordIntent
  seedSource: SeedItem['source']
  classification: KeywordClassification
  overlapScore: number
  trademarkCaution: boolean
  metrics?: KeywordMetricsData
}): number {
  let score = 46

  // Intent weight
  if (params.intent === 'tool') score += 14
  else if (params.intent === 'template') score += 12
  else if (params.intent === 'comparison') score += 10
  else score += 5

  // Seed provenance boost
  if (params.seedSource === 'openseo_zero_hit_prompt') score += 14
  else if (params.seedSource === 'gsc_top_query') score += 11
  else if (params.seedSource === 'flag') score += 8
  else score += 5

  // Word-count sweet spot (long-tail 3-6 words convert and rank faster)
  const words = params.keyword.split(/\s+/).filter(Boolean).length
  if (words >= 3 && words <= 6) score += 8
  else if (words === 2) score += 4

  // Anti-cannibalization cleanliness for new_page
  if (params.classification === 'new_page') {
    if (params.overlapScore <= 0.15) score += 8
    else if (params.overlapScore <= 0.3) score += 4
  } else if (params.classification === 'expand_existing') {
    score += 4
  }

  // Quantitative OpenSEO volume / KD adjustment
  const vol = params.metrics?.search_volume
  const kd = params.metrics?.keyword_difficulty
  if (typeof vol === 'number' && Number.isFinite(vol)) {
    if (vol >= 1000) score += 14
    else if (vol >= 300) score += 10
    else if (vol >= 50) score += 6
    else if (vol === 0) score -= 8
  }
  if (typeof kd === 'number' && Number.isFinite(kd)) {
    if (kd <= 20) score += 8
    else if (kd <= 35) score += 4
    else if (kd >= 65) score -= 12
    else if (kd >= 50) score -= 6
  }

  // Trademark caution penalty
  if (params.trademarkCaution) score -= 15

  return Math.max(5, Math.min(100, Math.round(score)))
}

function canonicalClusterToken(token: string, lang: string): string {
  if (lang === 'en' && token.length >= 4 && token.endsWith('s') && !token.endsWith('ss')) {
    return token.slice(0, -1)
  }
  return token
}

function buildTopicClusterKey(keyword: string, intent: KeywordIntent, lang: string): string {
  const cleanLang = normalizeLangCode(lang)
  const rawTokens = tokenizeKeyword(keyword, cleanLang).filter((t) => !GENERIC_CLUSTER_FILLERS.has(t))
  const base = rawTokens.length > 0 ? rawTokens : tokenizeKeyword(keyword, cleanLang)
  // Preserve distinguishing modifiers instead of truncating to 3 tokens (prevents merging e.g. python vs rust)
  const canonical = Array.from(new Set(base.map((t) => canonicalClusterToken(t, cleanLang)))).sort()
  return `${cleanLang}:${intent}:${canonical.join('-') || 'topic'}`
}

export function clusterCandidates(
  candidates: readonly KeywordCandidate[],
  lang = 'en',
): {
  new_page: NewPageCluster[]
  expand_existing: ExpandExistingCluster[]
  already_covered: AlreadyCoveredItem[]
} {
  const newPageMap = new Map<string, KeywordCandidate[]>()
  const expandMap = new Map<string, KeywordCandidate[]>()
  const alreadyCovered: AlreadyCoveredItem[] = []

  for (const cand of candidates) {
    if (cand.classification === 'already_covered') {
      alreadyCovered.push({
        keyword: cand.keyword,
        matched_url: cand.matched_url ?? '/',
        overlap_score: cand.overlap_score,
      })
      continue
    }
    if (cand.classification === 'expand_existing' && cand.matched_url) {
      const list = expandMap.get(cand.matched_url) ?? []
      list.push(cand)
      expandMap.set(cand.matched_url, list)
      continue
    }
    const clusterKey = buildTopicClusterKey(cand.keyword, cand.intent, lang)
    const list = newPageMap.get(clusterKey) ?? []
    list.push(cand)
    newPageMap.set(clusterKey, list)
  }

  const newPageClusters: NewPageCluster[] = []
  for (const [clusterKey, items] of newPageMap.entries()) {
    const sorted = [...items].sort(
      (a, b) =>
        b.opportunity_score - a.opportunity_score ||
        (b.metrics?.search_volume ?? -1) - (a.metrics?.search_volume ?? -1) ||
        a.keyword.length - b.keyword.length,
    )
    const primary = sorted[0]
    const variantBonus = Math.min(10, (sorted.length - 1) * 3)
    const compositeScore = Math.min(100, primary.opportunity_score + variantBonus)
    const trademarkHitsMap = new Map<string, { term: string; reason: string }>()
    for (const item of sorted) {
      for (const hit of item.trademark_hits) {
        trademarkHitsMap.set(hit.term, hit)
      }
    }
    const trademarkHits = [...trademarkHitsMap.values()]
    const suggestedSlug = slugifyKeywordPath(primary.keyword, lang)
    const seedSources = Array.from(new Set(sorted.map((s) => s.seed_source)))
    const maxOverlap = Math.max(...sorted.map((s) => s.overlap_score))

    const volumes = sorted
      .map((s) => s.metrics?.search_volume)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    const kds = sorted
      .map((s) => s.metrics?.keyword_difficulty)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    const cpcs = sorted
      .map((s) => s.metrics?.cpc_usd)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))

    const topVolume = volumes.length > 0 ? Math.max(...volumes) : undefined
    const bestKd = kds.length > 0 ? Math.min(...kds) : undefined
    const maxCpc = cpcs.length > 0 ? Math.max(...cpcs) : undefined

    const rationaleParts: string[] = [
      `Uncovered ${primary.intent} intent (${sorted.length} variant${sorted.length > 1 ? 's' : ''})`,
      `sitemap overlap ${(maxOverlap * 100).toFixed(0)}%`,
    ]
    if (topVolume !== undefined) rationaleParts.push(`vol ${topVolume}`)
    if (bestKd !== undefined) rationaleParts.push(`KD ${bestKd}`)
    if (trademarkHits.length > 0) {
      rationaleParts.push(`trademark caution: ${trademarkHits.map((h) => h.term).join(', ')}`)
    }

    newPageClusters.push({
      cluster_id: clusterKey,
      primary_keyword: primary.keyword,
      suggested_slug: suggestedSlug,
      intent: primary.intent,
      opportunity_score: compositeScore,
      trademark_caution: trademarkHits.length > 0,
      trademark_hits: trademarkHits,
      keywords: sorted.map((s) => s.keyword),
      variant_count: sorted.length,
      seed_sources: seedSources,
      max_sitemap_overlap: Number(maxOverlap.toFixed(3)),
      ...(topVolume !== undefined ? { search_volume: topVolume } : {}),
      ...(bestKd !== undefined ? { keyword_difficulty: bestKd } : {}),
      ...(maxCpc !== undefined ? { cpc_usd: Number(maxCpc.toFixed(2)) } : {}),
      rationale: rationaleParts.join('; '),
    })
  }
  newPageClusters.sort(
    (a, b) =>
      b.opportunity_score - a.opportunity_score ||
      b.variant_count - a.variant_count ||
      a.primary_keyword.localeCompare(b.primary_keyword),
  )

  const expandExistingClusters: ExpandExistingCluster[] = []
  for (const [existingUrl, items] of expandMap.entries()) {
    const sorted = [...items].sort(
      (a, b) =>
        b.opportunity_score - a.opportunity_score ||
        (b.metrics?.search_volume ?? -1) - (a.metrics?.search_volume ?? -1),
    )
    const primary = sorted[0]
    const avgOverlap =
      sorted.reduce((sum, item) => sum + item.overlap_score, 0) / Math.max(sorted.length, 1)
    const trademarkHitsMap = new Map<string, { term: string; reason: string }>()
    for (const item of sorted) {
      for (const hit of item.trademark_hits) {
        trademarkHitsMap.set(hit.term, hit)
      }
    }
    const trademarkHits = [...trademarkHitsMap.values()]
    const volumes = sorted
      .map((s) => s.metrics?.search_volume)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    const kds = sorted
      .map((s) => s.metrics?.keyword_difficulty)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))

    const topKeywordsPreview = sorted
      .slice(0, 2)
      .map((s) => `"${s.keyword}"`)
      .join(', ')

    expandExistingClusters.push({
      existing_url: existingUrl,
      opportunity_score: Math.min(100, primary.opportunity_score + Math.min(8, (sorted.length - 1) * 2)),
      trademark_caution: trademarkHits.length > 0,
      trademark_hits: trademarkHits,
      keywords: sorted.map((s) => s.keyword),
      primary_keyword: primary.keyword,
      avg_overlap_score: Number(avgOverlap.toFixed(3)),
      ...(volumes.length > 0 ? { search_volume: Math.max(...volumes) } : {}),
      ...(kds.length > 0 ? { keyword_difficulty: Math.min(...kds) } : {}),
      recommended_action: `Add H2 section, Answer Capsule & FAQ covering ${topKeywordsPreview} (avoid creating duplicate page)`,
    })
  }
  expandExistingClusters.sort(
    (a, b) =>
      b.opportunity_score - a.opportunity_score ||
      b.keywords.length - a.keywords.length ||
      a.existing_url.localeCompare(b.existing_url),
  )

  alreadyCovered.sort((a, b) => b.overlap_score - a.overlap_score || a.keyword.localeCompare(b.keyword))

  return {
    new_page: newPageClusters,
    expand_existing: expandExistingClusters,
    already_covered: alreadyCovered,
  }
}

// ============================================================================
// Stage D: OpenSEO MCP Client (shared via openseo-mcp.ts)
// ============================================================================

type OpenSeoConfig = OpenSeoMcpConfig

async function resolveOpenSeoVaultConfig(opts: {
  env: ConsoleTargetEnv
  consoleOpts?: ResolveConsoleConnectionOptions
  deps: KeywordExpandDeps
}): Promise<OpenSeoConfig | null> {
  return resolveOpenSeoMcpConfig({
    env: opts.env,
    consoleOpts: opts.consoleOpts,
    deps: opts.deps,
    throwOnMissingBaseUrl: false,
  })
}

async function callOpenSeoMcpTool(
  cfg: OpenSeoConfig,
  toolName: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  return callSharedOpenSeoMcpTool(cfg, toolName, args, fetchImpl, {
    timeoutMs: OPENSEO_MCP_TIMEOUT_MS,
    userAgent: USER_AGENT,
  })
}

async function resolveOpenSeoProject(
  cfg: OpenSeoConfig,
  domain: string,
  fetchImpl: typeof fetch,
): Promise<{ id: string; locationCode?: number; languageCode?: string } | null> {
  const proj = await resolveOpenSeoProjectByDomain(cfg, domain, fetchImpl, {
    timeoutMs: OPENSEO_MCP_TIMEOUT_MS,
    userAgent: USER_AGENT,
  })
  if (!proj) return null
  return {
    id: proj.id,
    locationCode: proj.locationCode,
    languageCode: proj.languageCode,
  }
}

function estimateKeywordMetricsCostUsd(keywordCount: number): number {
  if (keywordCount <= 0) return 0
  // Conservative estimate for DataForSEO Labs keyword overview via OpenSEO (non-clickstream)
  return Number((0.015 + keywordCount * 0.0005).toFixed(4))
}

// ============================================================================
// Stage E: Main Orchestrator (`executeKeywordExpand`)
// ============================================================================

export function buildExpansionTicketFingerprint(
  projectId: string,
  lang: string,
  suggestedSlug: string,
): string {
  const hash = createHash('sha256')
    .update(`${projectId.toLowerCase()}|${normalizeLangCode(lang)}|${suggestedSlug.toLowerCase()}`)
    .digest('hex')
    .slice(0, 12)
  return `kw-expand:${projectId.toLowerCase()}:${hash}`
}

export function compareKeywordCandidates(a: KeywordCandidate, b: KeywordCandidate): number {
  const aCovered = a.classification === 'already_covered' ? 1 : 0
  const bCovered = b.classification === 'already_covered' ? 1 : 0
  return (
    aCovered - bCovered ||
    b.opportunity_score - a.opportunity_score ||
    a.keyword.localeCompare(b.keyword)
  )
}

/**
 * Select up to `maxCandidates` candidates without starving later seeds on score ties:
 * 1. Phase 1 (Round-Robin Floor): guarantee each seed with actionable candidates a fair
 *    round-robin floor (up to 3 per seed) in seed order before global top-up.
 * 2. Phase 2 (Fair Global Top-Up): fill remaining slots by highest opportunity_score first
 *    (actionable before already_covered), breaking score ties by lowest already-selected
 *    count per seed rather than raw alphabetical keyword order.
 */
export function selectBalancedCandidates(
  allCandidates: KeywordCandidate[],
  seedDetails: SeedItem[],
  maxCandidates: number,
): KeywordCandidate[] {
  if (allCandidates.length <= maxCandidates) {
    return [...allCandidates].sort(compareKeywordCandidates)
  }

  const seedOrder: string[] = []
  const seedIndexMap = new Map<string, number>()
  const registerSeed = (seed: string) => {
    if (!seedIndexMap.has(seed)) {
      seedIndexMap.set(seed, seedOrder.length)
      seedOrder.push(seed)
    }
  }
  for (const s of seedDetails) registerSeed(s.seed)
  for (const c of allCandidates) registerSeed(c.source_seed)

  const actionableQueues = new Map<string, KeywordCandidate[]>()
  const coveredQueues = new Map<string, KeywordCandidate[]>()
  for (const seed of seedOrder) {
    actionableQueues.set(seed, [])
    coveredQueues.set(seed, [])
  }

  for (const candidate of allCandidates) {
    const bucket =
      candidate.classification === 'already_covered'
        ? coveredQueues.get(candidate.source_seed)!
        : actionableQueues.get(candidate.source_seed)!
    bucket.push(candidate)
  }
  for (const q of actionableQueues.values()) q.sort(compareKeywordCandidates)
  for (const q of coveredQueues.values()) q.sort(compareKeywordCandidates)

  const selected: KeywordCandidate[] = []
  const selectedBySeed = new Map<string, number>()
  const takeFrom = (seed: string, queue: KeywordCandidate[]) => {
    const item = queue.shift()
    if (!item) return
    selected.push(item)
    selectedBySeed.set(seed, (selectedBySeed.get(seed) ?? 0) + 1)
  }

  // Phase 1: Per-seed round-robin floor for actionable (new_page / expand_existing) candidates
  const activeActionableSeeds = seedOrder.filter((s) => (actionableQueues.get(s)?.length ?? 0) > 0)
  if (activeActionableSeeds.length > 0) {
    const perSeedFloor = Math.max(1, Math.min(3, Math.floor(maxCandidates / activeActionableSeeds.length)))
    for (let round = 0; round < perSeedFloor && selected.length < maxCandidates; round++) {
      for (const seed of activeActionableSeeds) {
        if (selected.length >= maxCandidates) break
        const q = actionableQueues.get(seed)!
        if (q.length > 0) takeFrom(seed, q)
      }
    }
  }

  // Phase 2: Global top-up (actionable first, then covered) with fairness-aware tie-breaking
  const fillFromQueues = (queues: Map<string, KeywordCandidate[]>) => {
    while (selected.length < maxCandidates) {
      let bestSeed: string | null = null
      let bestCandidate: KeywordCandidate | null = null
      let bestSelectedCount = Number.POSITIVE_INFINITY
      let bestSeedIdx = Number.POSITIVE_INFINITY

      for (const seed of seedOrder) {
        const q = queues.get(seed)
        if (!q || q.length === 0) continue
        const head = q[0]!
        const selCount = selectedBySeed.get(seed) ?? 0
        const seedIdx = seedIndexMap.get(seed) ?? Number.POSITIVE_INFINITY

        if (
          !bestCandidate ||
          head.opportunity_score > bestCandidate.opportunity_score ||
          (head.opportunity_score === bestCandidate.opportunity_score &&
            (selCount < bestSelectedCount ||
              (selCount === bestSelectedCount &&
                (seedIdx < bestSeedIdx ||
                  (seedIdx === bestSeedIdx &&
                    head.keyword.localeCompare(bestCandidate.keyword) < 0)))))
        ) {
          bestSeed = seed
          bestCandidate = head
          bestSelectedCount = selCount
          bestSeedIdx = seedIdx
        }
      }

      if (!bestSeed) break
      takeFrom(bestSeed, queues.get(bestSeed)!)
    }
  }

  fillFromQueues(actionableQueues)
  fillFromQueues(coveredQueues)

  return selected.sort(compareKeywordCandidates)
}

export async function executeKeywordExpand(
  input: KeywordExpandInput,
  deps: KeywordExpandDeps = {},
): Promise<KeywordExpandOutput> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const env: ConsoleTargetEnv = input.env ?? 'production'
  const days = input.days && input.days > 0 ? input.days : 28
  const lang = normalizeLangCode(input.lang)
  const country = LANGUAGE_COUNTRY_MAP[lang] ?? 'us'
  const dryRun = Boolean(input.dryRun)
  const maxCandidates = Math.max(5, Math.min(200, input.maxCandidates ?? DEFAULT_MAX_CANDIDATES))
  const budgetCapUsd = Math.max(0, input.budgetCapUsd ?? DEFAULT_BUDGET_CAP_USD)
  const maxTickets = Math.max(1, Math.min(HARD_MAX_TICKETS, input.maxTickets ?? DEFAULT_MAX_TICKETS))
  const alphabetEnabled = Boolean(input.alphabet)

  const projectId = input.projectId?.trim() || null
  let domain = input.domain ? normalizeDomainHost(input.domain) : null
  let siteType: string | null = input.siteType ?? null
  let seoPayload: Record<string, unknown> | null = input.seoPayload ?? null

  const conn = input.consoleConn ?? null

  // 1. Resolve domain & Console SEO context concurrently
  const fetchProjectCatalogMeta = async (): Promise<void> => {
    if (!projectId) return
    if (!domain) {
      const linked = loadAppLinksState().apps?.[projectId]
      if (linked?.domain) domain = normalizeDomainHost(linked.domain)
    }
    if (!conn || (domain && siteType)) return
    const listRes = await consoleFetchJson<{ projects?: Array<Record<string, unknown>> }>(
      conn,
      controlApiPath('/projects'),
      { method: 'GET', fetchImpl },
    ).catch(() => null)
    const match = (listRes?.projects ?? []).find(
      (p) => String(p.project_id ?? p.app_id ?? '').trim() === projectId,
    )
    if (match) {
      if (!domain && typeof match.domain === 'string' && match.domain.trim()) {
        domain = normalizeDomainHost(match.domain)
      }
      if (!siteType && typeof match.site_type === 'string' && match.site_type.trim()) {
        siteType = match.site_type.trim()
      }
    }
  }

  const fetchSeoTelemetry = async (): Promise<void> => {
    if (seoPayload !== null || !projectId || !conn) return
    const qs = new URLSearchParams({ days: String(days) })
    try {
      seoPayload = await consoleFetchJson<Record<string, unknown>>(
        conn,
        projectApiPath(projectId, env, `/seo?${qs.toString()}`),
        { method: 'GET', fetchImpl },
      )
    } catch (err) {
      if (err instanceof ConsoleHttpError && err.status === 404) {
        seoPayload = await consoleFetchJson<Record<string, unknown>>(
          conn,
          projectApiPath(projectId, env, `/seo/performance?${qs.toString()}`),
          { method: 'GET', fetchImpl },
        ).catch(() => null)
      }
    }
  }

  // Run catalog lookup + SEO telemetry concurrently; if domain is already known, also crawl sitemap in parallel!
  let sitemapUrls: string[] = input.sitemapUrls ? [...input.sitemapUrls] : []
  const initialSitemapPromise =
    input.sitemapUrls === undefined && domain
      ? fetchSitemapUrls(`https://${domain}/sitemap.xml`, fetchImpl).catch(() => [] as string[])
      : Promise.resolve(null)

  const [, , initialSitemap] = await Promise.all([
    fetchProjectCatalogMeta(),
    fetchSeoTelemetry(),
    initialSitemapPromise,
  ])

  if (initialSitemap !== null) {
    sitemapUrls = initialSitemap
  } else if (input.sitemapUrls === undefined && domain) {
    sitemapUrls = await fetchSitemapUrls(`https://${domain}/sitemap.xml`, fetchImpl).catch(() => [] as string[])
  }

  const sitemapEntries = parseSitemapEntries(sitemapUrls, lang)

  // Cross-language title/H1 semantic deduplication:
  // For non-English locales (or when explicitly enabled via --fetch-locale-titles),
  // concurrently fetch up to 12 existing locale pages (4s timeout, best-effort) and merge
  // their <title>/<h1> tokens into SitemapEntry.tokens so Latin-slug pages (e.g. /ru/what-is-winter-arc)
  // are accurately matched against native-script queries (zero extra overhead for default --lang en).
  const shouldFetchLocaleTitles =
    input.fetchLocaleTitles !== undefined ? Boolean(input.fetchLocaleTitles) : lang !== 'en'
  const localeTitlesFetched =
    shouldFetchLocaleTitles && sitemapEntries.length > 0
      ? await enrichSitemapEntriesWithLocaleTitles(sitemapEntries, lang, fetchImpl)
      : 0

  // Build GSC query lookup for classification & seed metadata
  const gscQueryMap = new Map<string, { impressions: number; clicks: number; position: number }>()
  const rawGscQueries = Array.isArray(seoPayload?.top_queries)
    ? seoPayload.top_queries
    : Array.isArray(seoPayload?.queries)
      ? seoPayload.queries
      : []
  for (const item of rawGscQueries) {
    const rec = asObj(item)
    if (!rec || typeof rec.query !== 'string') continue
    const norm = normalizeKeywordText(rec.query)
    if (!norm) continue
    gscQueryMap.set(norm, {
      impressions: toFiniteNum(rec.impressions) ?? 0,
      clicks: toFiniteNum(rec.clicks) ?? 0,
      position: toFiniteNum(rec.position ?? rec.avg_position) ?? 0,
    })
  }

  // 2. Seeds resolution (explicit --seeds OR automatic extraction from GSC + OpenSEO zero-hit + sitemap)
  const maxExplicitSeeds = Math.max(
    1,
    Math.min(HARD_MAX_SEEDS, input.maxSeeds ?? MAX_EXPLICIT_SEEDS),
  )
  const executionNotices: string[] = []
  const dedupedExplicitSeeds = Array.from(
    new Set((input.seeds ?? []).map((s) => normalizeKeywordText(s)).filter(Boolean)),
  )
  const explicitSeeds = dedupedExplicitSeeds.slice(0, maxExplicitSeeds)
  const truncatedSeeds = dedupedExplicitSeeds.slice(maxExplicitSeeds)
  if (truncatedSeeds.length > 0) {
    const preview = truncatedSeeds.slice(0, 5).join(', ')
    const suffix = truncatedSeeds.length > 5 ? ` (+${truncatedSeeds.length - 5} more)` : ''
    executionNotices.push(
      `Explicit --seeds provided ${dedupedExplicitSeeds.length} unique seeds, exceeding cap ${maxExplicitSeeds}; truncated ${truncatedSeeds.length} seed(s): ${preview}${suffix}. Pass --max-seeds <n> (up to ${HARD_MAX_SEEDS}) to expand more seeds.`,
    )
  }

  const seedDetails: SeedItem[] =
    explicitSeeds.length > 0
      ? explicitSeeds.map((seed) => ({ seed, source: 'flag' as const }))
      : extractAutoSeeds({
          seoPayload,
          sitemapEntries,
          domain,
          projectId,
          lang,
          maxSeeds: MAX_AUTO_SEEDS,
        })

  if (alphabetEnabled && seedDetails.length > MAX_ALPHABET_SEEDS) {
    executionNotices.push(
      `Alphabet mode (--alphabet) expands a..z for the first ${MAX_ALPHABET_SEEDS} seeds only (${seedDetails.length - MAX_ALPHABET_SEEDS} remaining seed(s) use modifier expansion only).`,
    )
  }

  const modifiersUsed =
    input.modifiers && input.modifiers.length > 0
      ? Array.from(new Set(input.modifiers.map((m) => m.trim().toLowerCase()).filter(Boolean)))
      : resolveDefaultModifiers(lang, siteType)

  // 3. Zero-cost multi-source autocomplete expansion
  const queryPlan = buildExpansionQueries(seedDetails, modifiersUsed, alphabetEnabled)
  const alphabetDelayMs = deps.alphabetDelayMs ?? (alphabetEnabled ? 60 : 0)

  let googleHits = 0
  let ddgFallbacks = 0
  let errorsCount = 0

  const rawSuggestionMap = new Map<
    string,
    {
      keyword: string
      source_seed: string
      seed_source: SeedItem['source']
      source_query: string
      provider: 'google' | 'ddg' | 'seed'
    }
  >()

  const concurrency = alphabetEnabled ? 3 : 5
  await runWithConcurrency(queryPlan, concurrency, async (planItem, idx) => {
    if (alphabetDelayMs > 0 && idx > 0) {
      await sleep(alphabetDelayMs)
    }
    const res = await fetchAutocompleteSingle(planItem.query, lang, country, fetchImpl)
    if (res.error) errorsCount++
    if (res.suggestions.length > 0) {
      if (res.provider === 'google') googleHits++
      else ddgFallbacks++
    }

    const seedTokens = tokenizeKeyword(planItem.seedItem.seed, lang)
    for (const rawKw of res.suggestions) {
      const norm = normalizeKeywordText(rawKw)
      if (!norm || norm.length < 3 || norm.length > 90) continue
      if (rawSuggestionMap.has(norm)) continue

      // Relevance guard: require either >=2 overlapping seed tokens OR at least one distinctive token (len >= 5)
      // so polysemous short tokens like "arc" don't drift into unrelated topics (e.g. "arc welder").
      const kwTokens = tokenizeKeyword(norm, lang)
      let hitCount = 0
      let hasDistinctiveHit = false
      for (const st of seedTokens) {
        if (kwTokens.includes(st) || norm.includes(st)) {
          hitCount++
          if (st.length >= 5) hasDistinctiveHit = true
        }
      }
      const overlapsSeed =
        seedTokens.length === 0 ||
        hitCount >= Math.min(2, seedTokens.length) ||
        hasDistinctiveHit
      if (!overlapsSeed) continue

      rawSuggestionMap.set(norm, {
        keyword: rawKw.trim().replace(/\s+/g, ' '),
        source_seed: planItem.seedItem.seed,
        seed_source: planItem.seedItem.source,
        source_query: planItem.query,
        provider: res.provider,
      })
    }
  })

  // Also include non-flag auto-extracted seeds (like zero-hit prompt phrases) if autocomplete returned few hits
  for (const s of seedDetails) {
    if (!rawSuggestionMap.has(s.seed)) {
      rawSuggestionMap.set(s.seed, {
        keyword: s.seed,
        source_seed: s.seed,
        seed_source: s.source,
        source_query: s.seed,
        provider: 'seed',
      })
    }
  }

  // 4. Anti-cannibalization classification, trademark guard & initial scoring
  const allCandidates: KeywordCandidate[] = []
  for (const [normalized, item] of rawSuggestionMap.entries()) {
    const cls = classifyCandidateAgainstSite({
      keyword: item.keyword,
      sitemapEntries,
      gscQueries: gscQueryMap,
      lang,
    })
    const intent = detectKeywordIntent(item.keyword)
    const trademarkHits = checkKeywordTrademarks(item.keyword)
    const trademarkCaution = trademarkHits.length > 0
    const score = computeCandidateOpportunityScore({
      keyword: item.keyword,
      intent,
      seedSource: item.seed_source,
      classification: cls.classification,
      overlapScore: cls.overlap_score,
      trademarkCaution,
    })
    allCandidates.push({
      keyword: item.keyword,
      normalized,
      source_seed: item.source_seed,
      seed_source: item.seed_source,
      source_query: item.source_query,
      provider: item.provider,
      classification: cls.classification,
      intent,
      matched_url: cls.matched_url,
      overlap_score: cls.overlap_score,
      trademark_caution: trademarkCaution,
      trademark_hits: trademarkHits,
      opportunity_score: score,
    })
  }

  // Rank and cap to maxCandidates via per-seed round-robin floor + fair global top-up
  const cappedCandidates = selectBalancedCandidates(allCandidates, seedDetails, maxCandidates)

  // Shared OpenSEO session cache if either --with-volume or --track is requested
  let openSeoCfg: OpenSeoConfig | null | undefined
  let openSeoProject: { id: string; locationCode?: number; languageCode?: string } | null | undefined

  const getOpenSeoConfig = async (): Promise<OpenSeoConfig | null> => {
    if (openSeoCfg === undefined) {
      openSeoCfg = await resolveOpenSeoVaultConfig({
        env,
        consoleOpts: input.consoleOpts,
        deps,
      })
    }
    return openSeoCfg
  }

  const getOpenSeoProject = async (cfg: OpenSeoConfig): Promise<{ id: string; locationCode?: number; languageCode?: string } | null> => {
    if (openSeoProject === undefined) {
      openSeoProject = domain ? await resolveOpenSeoProject(cfg, domain, fetchImpl) : null
    }
    return openSeoProject
  }

  // Shared cumulative USD budget pool across --with-volume and --track
  let remainingBudgetUsd = budgetCapUsd

  // 5. Optional Quantitative Volume Check (--with-volume, budget-capped!)
  const actionableCandidates = cappedCandidates.filter((c) => c.classification !== 'already_covered')
  const volumeCheck: VolumeCheckResult = {
    enabled: Boolean(input.withVolume),
    dry_run: dryRun,
    provider: 'none',
    status: 'disabled',
    budget_cap_usd: budgetCapUsd,
    estimated_cost_usd: 0,
    candidates_planned: 0,
    checked_count: 0,
  }

  if (input.withVolume) {
    volumeCheck.provider = 'openseo'
    // Respect budget cap by trimming batch size if needed
    let plannedKeywords = actionableCandidates.map((c) => c.keyword).slice(0, 100)
    while (
      plannedKeywords.length > 0 &&
      estimateKeywordMetricsCostUsd(plannedKeywords.length) > remainingBudgetUsd
    ) {
      plannedKeywords = plannedKeywords.slice(0, Math.floor(plannedKeywords.length / 2))
    }

    const estCost = estimateKeywordMetricsCostUsd(plannedKeywords.length)
    volumeCheck.candidates_planned = plannedKeywords.length
    volumeCheck.estimated_cost_usd = estCost

    if (plannedKeywords.length === 0 || estCost > remainingBudgetUsd) {
      volumeCheck.status = 'skipped_budget_exceeded'
      volumeCheck.error = `Estimated volume lookup cost exceeds --budget-cap-usd ($${budgetCapUsd.toFixed(2)}).`
    } else if (dryRun) {
      volumeCheck.status = 'dry_run_preview'
      remainingBudgetUsd = Math.max(0, Number((remainingBudgetUsd - estCost).toFixed(6)))
    } else {
      const cfg = await getOpenSeoConfig()
      if (!cfg) {
        volumeCheck.status = 'skipped_missing_credentials'
        volumeCheck.error =
          'openseo_api_key / OPENSEO_BASE_URL unavailable in Console DB Credential Vault or local env (set via `aisaaskit console cred set --key openseo_api_key --value <key> --base-url https://your-openseo-host.example`).'
      } else {
        try {
          const proj = await getOpenSeoProject(cfg)
          if (!proj) {
            volumeCheck.status = 'skipped_missing_project'
            volumeCheck.error = `No OpenSEO project found for domain "${domain ?? ''}".`
          } else {
            const locationCode = LANGUAGE_LOCATION_CODE_MAP[lang] ?? proj.locationCode ?? 2840
            const metricsRes = await callOpenSeoMcpTool(
              cfg,
              'get_keyword_metrics',
              {
                projectId: proj.id,
                keywords: plannedKeywords,
                locationCode,
                languageCode: lang,
                includeMonthlyTrends: false,
                includeClickstreamData: false,
              },
              fetchImpl,
            )
            const rows = Array.isArray(metricsRes.keywords) ? metricsRes.keywords : []
            const byKw = new Map<string, KeywordMetricsData>()
            for (const row of rows) {
              const rec = asObj(row)
              if (!rec) continue
              const kw = typeof rec.keyword === 'string' ? normalizeKeywordText(rec.keyword) : ''
              if (!kw) continue
              byKw.set(kw, {
                search_volume: toFiniteNum(rec.searchVolume ?? rec.search_volume ?? rec.volume),
                keyword_difficulty: toFiniteNum(
                  rec.keywordDifficulty ?? rec.keyword_difficulty ?? rec.kd,
                ),
                cpc_usd: toFiniteNum(rec.cpc ?? rec.cpc_usd),
                search_intent:
                  typeof rec.searchIntent === 'string'
                    ? rec.searchIntent
                    : typeof rec.search_intent === 'string'
                      ? rec.search_intent
                      : null,
              })
            }

            let matchedCount = 0
            for (const cand of cappedCandidates) {
              const m = byKw.get(cand.normalized)
              if (!m) continue
              cand.metrics = m
              cand.opportunity_score = computeCandidateOpportunityScore({
                keyword: cand.keyword,
                intent: cand.intent,
                seedSource: cand.seed_source,
                classification: cand.classification,
                overlapScore: cand.overlap_score,
                trademarkCaution: cand.trademark_caution,
                metrics: m,
              })
              matchedCount++
            }

            const meta = asObj(metricsRes.meta)
            volumeCheck.checked_count = matchedCount
            volumeCheck.status = 'completed'
            const charged = toFiniteNum(meta?.creditsCharged)
            const remaining = toFiniteNum(meta?.creditsRemaining)
            if (charged !== null) volumeCheck.credits_charged = charged
            if (remaining !== null) volumeCheck.credits_remaining = remaining
            remainingBudgetUsd = Math.max(0, Number((remainingBudgetUsd - estCost).toFixed(6)))
          }
        } catch (err) {
          volumeCheck.status = 'error'
          volumeCheck.error = err instanceof Error ? err.message : String(err)
        }
      }
    }
  }

  // 6. Cluster candidates into new_page / expand_existing / already_covered
  const clusters = clusterCandidates(cappedCandidates, lang)

  // 7. Optional OpenSEO Rank Tracker Sync (--track)
  const trackResult: TrackResult = {
    enabled: Boolean(input.track),
    dry_run: dryRun,
    method: 'none',
    status: 'disabled',
    existing_tracked_count: 0,
    planned_keywords: [],
    keywords_added: [],
    skipped_already_tracked: [],
    added_count: 0,
  }

  if (input.track) {
    trackResult.method = 'openseo_mcp'
    // Select top unique high-scoring keywords from new_page primary keywords + expand_existing primary keywords
    const candidateTrackPool: string[] = []
    const seenTrack = new Set<string>()
    const addTrackCand = (kw: string) => {
      const norm = normalizeKeywordText(kw)
      if (!norm || seenTrack.has(norm) || candidateTrackPool.length >= MAX_TRACK_KEYWORDS) return
      seenTrack.add(norm)
      candidateTrackPool.push(kw)
    }
    for (const c of clusters.new_page) addTrackCand(c.primary_keyword)
    for (const c of clusters.expand_existing) addTrackCand(c.primary_keyword)

    const cfg = await getOpenSeoConfig()
    if (!cfg) {
      trackResult.planned_keywords = candidateTrackPool
      trackResult.status = dryRun ? 'dry_run_preview' : 'skipped_missing_credentials'
      if (!dryRun) {
        trackResult.error = 'openseo_api_key unavailable in Console DB Credential Vault.'
      }
    } else {
      try {
        const proj = await getOpenSeoProject(cfg)
        if (!proj) {
          trackResult.planned_keywords = candidateTrackPool
          trackResult.status = dryRun ? 'dry_run_preview' : 'skipped_missing_project'
          if (!dryRun) {
            trackResult.error = `No OpenSEO project found for domain "${domain ?? ''}".`
          }
        } else {
          trackResult.openseo_project_id = proj.id
          const trackersRes = await callOpenSeoMcpTool(
            cfg,
            'get_rank_tracker',
            { projectId: proj.id },
            fetchImpl,
          )
          const activeTrackers = filterActiveDomainRankTrackers(trackersRes, domain ?? '')
          const activeRec = activeTrackers[0] ?? null
          const trackerId = typeof activeRec?.id === 'string' ? activeRec.id : undefined

          if (!trackerId) {
            trackResult.planned_keywords = candidateTrackPool
            trackResult.status = dryRun ? 'dry_run_preview' : 'skipped_missing_tracker'
            if (!dryRun) {
              trackResult.error = `No active OpenSEO Rank Tracker configured for domain "${domain ?? proj.id}".`
            }
          } else {
            trackResult.tracker_id = trackerId
            const existingKeywords = await fetchAllTrackedKeywords(
              cfg,
              proj.id,
              trackerId,
              fetchImpl,
              { timeoutMs: OPENSEO_MCP_TIMEOUT_MS, userAgent: USER_AGENT },
            )
            const existingSet = new Set<string>(existingKeywords.map((kw) => normalizeKeywordText(kw)))
            trackResult.existing_tracked_count = existingSet.size

            const toAdd: string[] = []
            const skippedAlready: string[] = []
            for (const kw of candidateTrackPool) {
              if (existingSet.has(normalizeKeywordText(kw))) {
                skippedAlready.push(kw)
              } else {
                toAdd.push(kw)
              }
            }
            trackResult.skipped_already_tracked = skippedAlready
            trackResult.planned_keywords = toAdd

            if (toAdd.length === 0) {
              trackResult.status = 'up_to_date'
            } else {
              const scheduleInterval = String(activeRec?.scheduleInterval ?? 'manual').toLowerCase()
              let maxScheduledCredits: number | undefined
              let estimateFailedError: string | null = null

              if (scheduleInterval !== 'manual') {
                try {
                  const estRes = await callOpenSeoMcpTool(
                    cfg,
                    'estimate_rank_tracker_cost',
                    { projectId: proj.id, trackerId, additionalKeywords: toAdd },
                    fetchImpl,
                  )
                  if (estRes.status === 'error') {
                    estimateFailedError = String(
                      estRes.message ?? 'OpenSEO estimate_rank_tracker_cost returned status=error',
                    )
                  } else {
                    const schedEst = asObj(estRes.scheduledEstimate)
                    const estData = asObj(estRes.data)
                    const estCostUsd = toFiniteNum(
                      schedEst?.costUsd ?? estData?.costUsd ?? estRes.costUsd,
                    )
                    const estCredits = toFiniteNum(
                      schedEst?.costCredits ?? estData?.costCredits ?? estRes.costCredits,
                    )
                    if (estCostUsd === null) {
                      estimateFailedError =
                        'OpenSEO estimate_rank_tracker_cost returned no numeric costUsd'
                    } else {
                      trackResult.estimated_check_cost_usd = estCostUsd
                      if (estCredits !== null) {
                        trackResult.estimated_check_credits = estCredits
                        maxScheduledCredits = Math.ceil(estCredits)
                      }
                    }
                  }
                } catch (estErr) {
                  estimateFailedError = estErr instanceof Error ? estErr.message : String(estErr)
                }
              }

              // Fail-closed: never write keywords to a scheduled tracker when cost estimation fails
              if (estimateFailedError) {
                trackResult.status = 'error'
                trackResult.error = `Fail-closed: refusing to write keywords because scheduled tracker cost estimation failed (${estimateFailedError}).`
              } else if (
                trackResult.estimated_check_cost_usd !== undefined &&
                trackResult.estimated_check_cost_usd > remainingBudgetUsd
              ) {
                trackResult.status = 'skipped_budget_exceeded'
                trackResult.error = `Estimated scheduled tracker check cost ($${trackResult.estimated_check_cost_usd.toFixed(3)}) exceeds remaining budget ($${remainingBudgetUsd.toFixed(3)} of $${budgetCapUsd.toFixed(2)} cap).`
              } else if (dryRun) {
                trackResult.status = 'dry_run_preview'
                if (trackResult.estimated_check_cost_usd !== undefined) {
                  remainingBudgetUsd = Math.max(
                    0,
                    Number((remainingBudgetUsd - trackResult.estimated_check_cost_usd).toFixed(6)),
                  )
                }
              } else {
                const addRes = await callOpenSeoMcpTool(
                  cfg,
                  'add_rank_tracking_keywords',
                  {
                    projectId: proj.id,
                    trackerId,
                    keywords: toAdd,
                    ...(maxScheduledCredits ? { maxEstimatedScheduledCheckCredits: maxScheduledCredits } : {}),
                  },
                  fetchImpl,
                )
                if (addRes.status === 'error') {
                  trackResult.status = 'error'
                  trackResult.error = String(
                    addRes.message ?? 'OpenSEO add_rank_tracking_keywords returned status=error',
                  )
                } else {
                  const addedCount = toFiniteNum(addRes.added) ?? toAdd.length
                  trackResult.added_count = addedCount
                  trackResult.keywords_added = toAdd
                  trackResult.status = 'completed'
                  if (trackResult.estimated_check_cost_usd !== undefined) {
                    remainingBudgetUsd = Math.max(
                      0,
                      Number((remainingBudgetUsd - trackResult.estimated_check_cost_usd).toFixed(6)),
                    )
                  }
                }
              }
            }
          }
        }
      } catch (err) {
        trackResult.status = 'error'
        trackResult.error = err instanceof Error ? err.message : String(err)
      }
    }
  }

  // 8. Optional Console Ticket Dispatch (--dispatch, strictly capped by --max-tickets & fingerprint deduped!)
  const dispatchResult: DispatchResult = {
    enabled: Boolean(input.dispatch),
    dry_run: dryRun,
    status: 'disabled',
    max_tickets: maxTickets,
    created_count: 0,
    skipped_duplicate_count: 0,
    skipped_trademark_count: 0,
    planned_tickets: [],
    created_tickets: [],
  }

  if (input.dispatch) {
    const effectiveProjectId = projectId ?? domain ?? 'unknown'
    // Filter out trademark-caution clusters from automatic new-page ticket creation
    const eligibleClusters: NewPageCluster[] = []
    for (const cluster of clusters.new_page) {
      if (cluster.trademark_caution) {
        dispatchResult.skipped_trademark_count++
        continue
      }
      eligibleClusters.push(cluster)
    }

    // Fetch existing active tickets with pagination for fingerprint deduplication when Console is available
    const existingFingerprints = new Set<string>()
    const existingTextBlobs: string[] = []
    if (conn && projectId) {
      const TICKET_PAGE_SIZE = 100
      const MAX_TICKET_PAGES = 20
      const seenTicketIds = new Set<string>()
      for (let page = 0; page < MAX_TICKET_PAGES; page++) {
        const offset = page * TICKET_PAGE_SIZE
        const existingRes = await consoleFetchJson<{
          tickets?: Array<Record<string, unknown>>
          total?: number
          has_more?: boolean
        }>(
          conn,
          `${controlApiPath('/tickets')}?project_id=${encodeURIComponent(projectId)}&env=${encodeURIComponent(env)}&limit=${TICKET_PAGE_SIZE}&offset=${offset}`,
          { method: 'GET', fetchImpl },
        ).catch(() => null)
        const pageTickets = Array.isArray(existingRes?.tickets) ? existingRes!.tickets : []
        if (pageTickets.length === 0) break

        let newInPage = 0
        for (const t of pageTickets) {
          const tid = String(t.ticket_id ?? t.id ?? '')
          if (tid) {
            if (seenTicketIds.has(tid)) continue
            seenTicketIds.add(tid)
          }
          newInPage++
          const st = String(t.status ?? '').toLowerCase()
          if (st === 'done' || st === 'rejected' || st === 'cancelled') continue
          const title = String(t.title ?? '').toLowerCase()
          const desc = String(t.description ?? '').toLowerCase()
          const dedupKey = typeof t.dedup_key === 'string' ? t.dedup_key.toLowerCase().trim() : ''
          if (dedupKey) existingFingerprints.add(dedupKey)
          const symptoms = Array.isArray(t.symptoms) ? t.symptoms.map((s) => String(s).toLowerCase()) : []
          for (const sym of symptoms) {
            if (sym.startsWith('kw-expand:')) existingFingerprints.add(sym)
          }
          existingTextBlobs.push(`${title}\n${desc}`)
        }
        if (pageTickets.length < TICKET_PAGE_SIZE && existingRes?.has_more !== true) break
        if (newInPage === 0) break
      }
    }

    const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const toCreate: Array<{
      cluster: NewPageCluster
      fingerprint: string
      title: string
      priority: 'P1' | 'P2'
      description: string
    }> = []

    for (const cluster of eligibleClusters) {
      if (toCreate.length >= maxTickets) break
      const fingerprint = buildExpansionTicketFingerprint(
        effectiveProjectId,
        lang,
        cluster.suggested_slug,
      )
      const slugLower = cluster.suggested_slug.toLowerCase()
      const kwLower = cluster.primary_keyword.toLowerCase()
      const slugBoundaryRe = new RegExp(
        `(?:^|[\\s\`"'(\\[])(${escapeRegex(slugLower)})(?=$|[\\s\`"')\\].,;:!?])`,
        'i',
      )
      const kwBoundaryRe = new RegExp(
        `(?:^|[^\\p{L}\\p{N}])(${escapeRegex(kwLower)})(?=$|[^\\p{L}\\p{N}])`,
        'iu',
      )
      const isDuplicate =
        existingFingerprints.has(fingerprint) ||
        existingTextBlobs.some(
          (blob) =>
            blob.includes(fingerprint) ||
            slugBoundaryRe.test(blob) ||
            kwBoundaryRe.test(blob),
        )

      if (isDuplicate) {
        dispatchResult.skipped_duplicate_count++
        continue
      }

      const priority: 'P1' | 'P2' = cluster.opportunity_score >= 75 ? 'P1' : 'P2'
      const title = `[SEO Expand] Build ${cluster.suggested_slug} (${cluster.primary_keyword})`
      const metricsLine =
        cluster.search_volume !== undefined || cluster.keyword_difficulty !== undefined
          ? `- Volume / KD / CPC: vol=${cluster.search_volume ?? 'n/a'}, kd=${cluster.keyword_difficulty ?? 'n/a'}, cpc=$${cluster.cpc_usd ?? 'n/a'}`
          : '- Volume / KD: not queried (zero-cost autocomplete signal)'
      const description = [
        `Automated SEO keyword expansion ticket generated by \`aisaaskit growth keyword-expand\`.`,
        `- Fingerprint: ${fingerprint}`,
        `- Target Domain: ${domain ?? 'n/a'}`,
        `- Language: ${lang}`,
        `- Suggested Route: ${cluster.suggested_slug}`,
        `- Intent: ${cluster.intent}`,
        `- Opportunity Score: ${cluster.opportunity_score}/100`,
        metricsLine,
        `- Primary Keyword: ${cluster.primary_keyword}`,
        `- Variant Keywords (${cluster.keywords.length}): ${cluster.keywords.slice(0, 8).join(', ')}`,
        `- Rationale: ${cluster.rationale}`,
        ``,
        `### Acceptance Checklist`,
        `1. Ship SSR/static landing page at \`${cluster.suggested_slug}\` with >= 60 visible SSR words, Answer Capsule, and ComparisonTable/FAQ matching JSON-LD.`,
        `2. Include \`max-image-preview:large\`, canonical URL, OG/Twitter image, and add route to \`sitemap.xml\`.`,
        `3. Run \`aisaaskit project qa seo\` + \`aisaaskit growth indexnow --with-bing\` after deploy.`,
      ].join('\n')

      toCreate.push({ cluster, fingerprint, title, priority, description })
    }

    dispatchResult.planned_tickets = toCreate.map((item) => ({
      fingerprint: item.fingerprint,
      title: item.title,
      suggested_slug: item.cluster.suggested_slug,
      primary_keyword: item.cluster.primary_keyword,
      opportunity_score: item.cluster.opportunity_score,
      priority: item.priority,
    }))

    if (toCreate.length === 0) {
      dispatchResult.status = 'no_eligible_clusters'
    } else if (dryRun) {
      dispatchResult.status = 'dry_run_preview'
    } else if (!conn || !projectId) {
      dispatchResult.status = 'skipped_missing_console'
      dispatchResult.error = 'Console connection and --project are required to create expansion tickets.'
    } else {
      try {
        for (const item of toCreate) {
          const payload = {
            project_id: projectId,
            app_id: projectId,
            env,
            type: 'seo',
            status: 'ready',
            priority: item.priority,
            title: item.title,
            description: item.description,
            dedup_key: item.fingerprint,
            symptoms: [
              'keyword_expand',
              `intent:${item.cluster.intent}`,
              `lang:${lang}`,
              item.fingerprint,
            ],
          }

          let created: Record<string, unknown>
          try {
            created = await consoleFetchJson<Record<string, unknown>>(
              conn,
              controlApiPath('/tickets'),
              { method: 'POST', body: payload, fetchImpl },
            )
          } catch (err) {
            if (err instanceof ConsoleHttpError && err.status === 400) {
              created = await consoleFetchJson<Record<string, unknown>>(
                conn,
                controlApiPath('/tickets'),
                {
                  method: 'POST',
                  body: { ...payload, type: 'growth', symptoms: ['seo', ...payload.symptoms] },
                  fetchImpl,
                },
              )
            } else {
              throw err
            }
          }

          if (created.deduplicated === true) {
            dispatchResult.skipped_duplicate_count++
            continue
          }

          const ticketObj = asObj(created.ticket) ?? created
          dispatchResult.created_tickets.push({
            ticket_id:
              typeof ticketObj.ticket_id === 'string'
                ? ticketObj.ticket_id
                : typeof ticketObj.id === 'string'
                  ? ticketObj.id
                  : undefined,
            fingerprint: item.fingerprint,
            title: item.title,
            suggested_slug: item.cluster.suggested_slug,
            status: String(ticketObj.status ?? 'ready'),
          })
          dispatchResult.created_count++
        }
        dispatchResult.status = 'completed'
      } catch (err) {
        dispatchResult.status = 'error'
        dispatchResult.error = err instanceof Error ? err.message : String(err)
      }
    }
  }

  return {
    schema_version: 1,
    project_id: projectId,
    domain,
    env,
    lang,
    dry_run: dryRun,
    generated_at: new Date().toISOString(),
    existing_sitemap_count: sitemapEntries.length,
    ...(localeTitlesFetched > 0 ? { locale_titles_fetched: localeTitlesFetched } : {}),
    seeds_used: seedDetails.map((s) => s.seed),
    ...(truncatedSeeds.length > 0 ? { truncated_seeds: truncatedSeeds } : {}),
    seed_details: seedDetails,
    ...(executionNotices.length > 0 ? { notices: executionNotices } : {}),
    modifiers_used: modifiersUsed,
    alphabet_enabled: alphabetEnabled,
    autocomplete_stats: {
      queries_sent: queryPlan.length,
      google_hits: googleHits,
      ddg_fallbacks: ddgFallbacks,
      errors_count: errorsCount,
    },
    candidates_total: cappedCandidates.length,
    clusters,
    volume_check: volumeCheck,
    track_result: trackResult,
    dispatch_result: dispatchResult,
  }
}

// ============================================================================
// Command Specification & Registration (`aisaaskit growth keyword-expand`)
// ============================================================================

export const GROWTH_KEYWORD_EXPAND_SPEC: CommandSpec = {
  id: 'growth.keyword.expand',
  path: ['growth', 'keyword-expand'],
  summary:
    'Expand new SEO/GEO keywords for an existing production site with sitemap anti-cannibalization deduplication, intent clustering (new_page vs expand_existing), optional budget-capped OpenSEO volume check, Rank Tracker sync, and ready ticket dispatch',
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description: 'Target project ID (required unless --domain is provided)',
      },
      domain: {
        type: 'string',
        description: 'Target site domain (e.g. my-app.com); auto-resolved from Console when --project is specified',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Console environment (default: production)',
      },
      seeds: {
        type: 'string',
        description: `Optional comma-separated seed keywords (default cap: ${MAX_EXPLICIT_SEEDS}, configurable via --max-seeds up to ${HARD_MAX_SEEDS}); omit to auto-extract from Console GSC 28d top queries, OpenSEO zero-hit prompts, and sitemap top routes`,
      },
      'max-seeds': {
        type: 'number',
        default: MAX_EXPLICIT_SEEDS,
        description: `Maximum explicit --seeds to expand (default: ${MAX_EXPLICIT_SEEDS}, max: ${HARD_MAX_SEEDS})`,
      },
      lang: {
        type: 'string',
        default: 'en',
        description: 'Target language code (e.g. en, es, ru, fr, de, pt); selects localized modifiers (default: en)',
      },
      modifiers: {
        type: 'string',
        description: 'Optional comma-separated modifier words (e.g. free,printable,online,template,generator,vs); defaults to smart language/site-type set',
      },
      alphabet: {
        type: 'boolean',
        default: false,
        description: 'Enable Alphabet Soup (seed + a..z) deep autocomplete expansion with concurrency and polite delay control',
      },
      'max-candidates': {
        type: 'number',
        default: DEFAULT_MAX_CANDIDATES,
        description: 'Maximum ranked candidates to keep (default: 40)',
      },
      'with-volume': {
        type: 'boolean',
        default: false,
        description: 'Query real monthly search volume, KD, and CPC via OpenSEO using Console DB Vault openseo_api_key (guarded by --budget-cap-usd)',
      },
      'budget-cap-usd': {
        type: 'number',
        default: DEFAULT_BUDGET_CAP_USD,
        description: 'Maximum USD budget cap for --with-volume and --track OpenSEO calls (default: 0.25)',
      },
      track: {
        type: 'boolean',
        default: false,
        description: 'Add high-scoring untracked candidates to the site OpenSEO Rank Tracker (deduplicated; previewed under --dry-run)',
      },
      dispatch: {
        type: 'boolean',
        default: false,
        description: 'Dispatch ready SEO expansion tickets to Console for top new_page clusters with fingerprint deduplication (guarded by --max-tickets)',
      },
      'max-tickets': {
        type: 'number',
        default: DEFAULT_MAX_TICKETS,
        description: 'Maximum SEO expansion tickets to create when --dispatch is enabled (default: 2)',
      },
      days: {
        type: 'number',
        default: 28,
        description: 'Console GSC telemetry lookback window in days (default: 28)',
      },
      'fetch-locale-titles': {
        type: 'boolean',
        description:
          'Fetch <title> and <h1> from up to 12 existing sitemap pages for semantic deduplication (auto-enabled for non-English --lang; disabled by default for --lang en)',
      },
      url: {
        type: 'string',
        description: 'Optional Console base URL override',
      },
      token: {
        type: 'string',
        description: 'Optional Console API token override',
      },
      'allow-insecure-http': {
        type: 'boolean',
        description: 'Allow http:// Console URL for local testing',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      schema_version: { type: 'number' },
      project_id: { type: ['string', 'null'] },
      domain: { type: ['string', 'null'] },
      existing_sitemap_count: { type: 'number' },
      seeds_used: { type: 'array' },
      candidates_total: { type: 'number' },
      clusters: { type: 'object' },
      volume_check: { type: 'object' },
      track_result: { type: 'object' },
      dispatch_result: { type: 'object' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'optional',
  risk: 'low',
  permissions: ['dashboard.read', 'dashboard.write', 'network.read', 'network.write'],
  confirmation: 'none',
  mayIncurCost: true,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Expanding new long-tail SEO/GEO keywords for an existing production site without cannibalizing existing sitemap pages',
    'Clustering uncovered search intents into new_page vs expand_existing opportunities and optionally syncing to OpenSEO Rank Tracker or dispatching ready SEO tickets',
  ],
  avoidWhen: [
    'Evaluating brand-new zero-to-one site ideas before launch (use `aisaaskit discover brief` instead)',
  ],
  examples: [
    'aisaaskit growth keyword-expand --project my-app --env production --dry-run --json',
    'aisaaskit growth keyword-expand --project my-app --env production --lang es --modifiers gratis,online,pdf --max-candidates 40 --json',
    'aisaaskit growth keyword-expand --project my-app --env production --with-volume --budget-cap-usd 0.25 --track --dispatch --max-tickets 2 --dry-run --json',
  ],
}

function parsePositiveIntFlag(raw: FlagValue | undefined, fallback: number): number {
  if (raw === undefined || typeof raw === 'boolean') return fallback
  const str = Array.isArray(raw) ? raw[raw.length - 1] : raw
  const n = Number.parseInt(String(str ?? '').trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function parseNonNegativeFloatFlag(raw: FlagValue | undefined, fallback: number): number {
  if (raw === undefined || typeof raw === 'boolean') return fallback
  const str = Array.isArray(raw) ? raw[raw.length - 1] : raw
  const n = Number.parseFloat(String(str ?? '').trim())
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function parseCsvFlag(raw: FlagValue | undefined): string[] {
  if (raw === undefined || typeof raw === 'boolean') return []
  const values = Array.isArray(raw) ? raw : [raw]
  return values
    .flatMap((v) => String(v).split(','))
    .map((s) => s.trim())
    .filter(Boolean)
}

export function registerKeywordExpandCommands(registry: CommandRegistry): void {
  registry.register(
    GROWTH_KEYWORD_EXPAND_SPEC,
    async (ctx: CommandContext) => {
      const env: ConsoleTargetEnv =
        (getStringFlag(ctx.flags, 'env') ?? ctx.env) === 'sandbox' ? 'sandbox' : 'production'
      const projectId = (getStringFlag(ctx.flags, 'project') ?? ctx.project ?? '').trim() || undefined
      const domain = getStringFlag(ctx.flags, 'domain')?.trim() || undefined

      if (!projectId && !domain) {
        throw new CliExecutionError({
          code: 'MISSING_TARGET',
          category: 'args',
          reason: 'Required `--project <id>` or `--domain <domain>` is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: `aisaaskit growth keyword-expand --project my-app --dry-run --json`',
        })
      }

      const flagUrl = getStringFlag(ctx.flags, 'url')?.trim()
      const flagToken = getStringFlag(ctx.flags, 'token')?.trim()
      const allowInsecureHttp = getBooleanFlag(ctx.flags, 'allow-insecure-http')
      const consoleOpts: ResolveConsoleConnectionOptions = {
        ...(flagUrl ? { url: flagUrl } : {}),
        ...(flagToken ? { token: flagToken } : {}),
        ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
      }

      const conn = resolveConsoleConnection({
        ...consoleOpts,
        targetEnv: env,
        allowMissing: true,
        requireUrl: false,
        requireToken: false,
      })

      const seeds = parseCsvFlag(ctx.flags.seeds)
      const maxSeeds =
        ctx.flags['max-seeds'] === undefined
          ? undefined
          : parsePositiveIntFlag(ctx.flags['max-seeds'], MAX_EXPLICIT_SEEDS)
      const modifiers = parseCsvFlag(ctx.flags.modifiers)
      const lang = normalizeLangCode(getStringFlag(ctx.flags, 'lang'))
      const alphabet = getBooleanFlag(ctx.flags, 'alphabet')
      const maxCandidates = parsePositiveIntFlag(ctx.flags['max-candidates'], DEFAULT_MAX_CANDIDATES)
      const withVolume = getBooleanFlag(ctx.flags, 'with-volume')
      const budgetCapUsd = parseNonNegativeFloatFlag(ctx.flags['budget-cap-usd'], DEFAULT_BUDGET_CAP_USD)
      const track = getBooleanFlag(ctx.flags, 'track')
      const dispatch = getBooleanFlag(ctx.flags, 'dispatch')
      const maxTickets = parsePositiveIntFlag(ctx.flags['max-tickets'], DEFAULT_MAX_TICKETS)
      const days = parsePositiveIntFlag(ctx.flags.days, 28)
      const fetchLocaleTitles =
        ctx.flags['fetch-locale-titles'] === undefined
          ? undefined
          : getBooleanFlag(ctx.flags, 'fetch-locale-titles')

      try {
        const result = await executeKeywordExpand({
          projectId,
          domain,
          env,
          days,
          seeds: seeds.length > 0 ? seeds : undefined,
          ...(maxSeeds !== undefined ? { maxSeeds } : {}),
          lang,
          modifiers: modifiers.length > 0 ? modifiers : undefined,
          alphabet,
          maxCandidates,
          withVolume,
          budgetCapUsd,
          track,
          dispatch,
          maxTickets,
          fetchLocaleTitles,
          dryRun: Boolean(ctx.dryRun || getBooleanFlag(ctx.flags, 'dry-run')),
          consoleConn: conn?.baseUrl && conn?.token ? conn : null,
          consoleOpts,
        })

        const notices: string[] = []
        if (result.dry_run) {
          notices.push('Dry-run mode: no OpenSEO credits spent, no Rank Tracker writes, and no Console tickets created.')
        }
        if (result.seeds_used.length === 0) {
          notices.push('No seeds could be extracted automatically; pass `--seeds <k1,k2,...>` explicitly.')
        }
        if (result.notices && result.notices.length > 0) {
          notices.push(...result.notices)
        }

        return okResult(GROWTH_KEYWORD_EXPAND_SPEC.id, result, {
          verdict: 'passed',
          ...(notices.length > 0 ? { notices } : {}),
        })
      } catch (err) {
        if (err instanceof ConsoleHttpError && (err.status === 401 || err.status === 403)) {
          throw createConsoleAuthHttpError({
            status: err.status,
            env,
            endpoint: err.path,
            body: err.responseBody,
          })
        }
        if (err instanceof CliExecutionError) throw err
        throw new CliExecutionError({
          code: 'KEYWORD_EXPAND_FAILED',
          category: 'execution',
          reason: err instanceof Error ? err.message : String(err),
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      }
    },
    { service: 'growth', owner: 'builtin' },
  )
}
