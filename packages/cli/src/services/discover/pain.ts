import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ResolveConsoleConnectionOptions } from '../../core/console-client.js'
import { resolveVaultCredentials } from '../../core/credential-vault.js'
import {
  PAIN_SIGNAL_MAX_DISPLAY_TITLE_CHARS,
  type PainSignalNoiseReason,
  PAIN_SIGNAL_MAX_RAW_TITLE_CHARS,
  type PainSignalQualityResult,
  type PainSignal,
  type PainSignalCandidate,
  type PainRelevanceAssessment,
  type GithubRepoCandidate,
  type GithubIssueCandidate,
  type FetchLike,
  type PainResult,
} from './types.js'
import {
  decodeHtmlEntities,
  resolveHomeDir,
  fetchWithTimeout,
  BROWSER_USER_AGENT,
  buildDiscoverVaultOptions,
} from './shared.js'

const DEFAULT_PAIN_TIMEOUT_MS = 4000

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
    const clauses = splitPainQueryOrClauses(seedQuery)
    const lexicalTokens = Array.from(
      new Set(
        clauses.flatMap((clause) => {
          const { rawTokens, meaningfulTokens } = tokenizeSeedForPain(clause)
          return meaningfulTokens.length > 0 ? meaningfulTokens : rawTokens
        }),
      ),
    )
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

const STRONG_DOMAIN_SHORT_TOKENS = new Set([
  // 3-letter strong domain acronyms
  'ocr',
  'pdf',
  'seo',
  'csv',
  'crm',
  'sql',
  'api',
  'dns',
  'ssl',
  'svg',
  'png',
  'gif',
  'mcp',
  'gmc',
  'roi',
  'cpc',
  'ads',
  'tax',
  'vat',
  'erp',
  'b2b',
  'pos',
  'cms',
  'lms',
  'ats',
  'hrm',
  'vpn',
  'ssh',
  'jwt',
  'xml',
  'yml',
  'rss',
  'eml',
  'ics',
  'dxf',
  'cad',
  'utm',
  'ctr',
  'cpm',
  'ltv',
  'cac',
  'mrr',
  'arr',
  'kpi',
  'kpis',
  // 2-letter strong domain terms
  'ai',
  'qr',
  '3d',
  's3',
  'hr',
  'ui',
  'ux',
  'db',
  'js',
  'ts',
  'go',
  'py',
])

const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]+/g
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/

const STEM_IE_PLURALS = new Set([
  'cookies',
  'movies',
  'calories',
  'zombies',
  'selfies',
  'indies',
  'freebies',
  'rookies',
  'brownies',
  'genies',
])

const STEM_INVARIANT_S = new Set(['series', 'species', 'news'])

const STEM_CHE_PLURALS = new Set([
  'caches',
  'niches',
  'headaches',
  'avalanches',
  'psyches',
])

const STEM_SINGLE_S_ES_PLURALS = new Set([
  'aliases',
  'statuses',
  'viruses',
  'buses',
  'gases',
  'lenses',
  'canvases',
  'bonuses',
  'focuses',
  'pluses',
  'atlases',
  'campuses',
  'choruses',
  'corpuses',
  'geniuses',
])

export function stemSimpleToken(token: string): string {
  if (token.length <= 3 || CJK_CHAR_RE.test(token)) return token
  if (STEM_INVARIANT_S.has(token)) return token
  if (STEM_IE_PLURALS.has(token)) return token.slice(0, -1)
  if (STEM_CHE_PLURALS.has(token)) return token.slice(0, -1)
  if (STEM_SINGLE_S_ES_PLURALS.has(token)) {
    return token.endsWith('es') ? token.slice(0, -2) : token
  }
  if (token.length > 4 && token.endsWith('ies')) {
    return `${token.slice(0, -3)}y`
  }
  // Strip -es for -shes, -ches, -xes, -zes, -sses (NOT single -ses like databases/expenses/licenses/courses)
  if (/(?:sh|ch|x|z|ss)es$/.test(token)) {
    return token.slice(0, -2)
  }
  if (token.endsWith('s') && !token.endsWith('ss')) {
    return token.slice(0, -1)
  }
  return token
}

function isGenericStopword(token: string): boolean {
  const low = token.toLowerCase()
  return PAIN_GENERIC_STOPWORDS.has(low) || PAIN_GENERIC_STOPWORDS.has(stemSimpleToken(low))
}

function isAmbiguousSingleToken(token: string): boolean {
  const low = token.toLowerCase()
  return (
    PAIN_AMBIGUOUS_SINGLE_TOKENS.has(low) ||
    PAIN_AMBIGUOUS_SINGLE_TOKENS.has(stemSimpleToken(low))
  )
}

function isStrongDomainShortToken(token: string): boolean {
  const low = token.toLowerCase()
  return (
    STRONG_DOMAIN_SHORT_TOKENS.has(low) ||
    STRONG_DOMAIN_SHORT_TOKENS.has(stemSimpleToken(low))
  )
}

function extractCjkTokens(text: string): string[] {
  const out: string[] = []
  for (const seg of text.match(CJK_RUN_RE) ?? []) {
    if (seg.length < 2) continue
    out.push(seg)
    if (seg.length > 2) {
      for (let i = 0; i <= seg.length - 2; i++) {
        out.push(seg.slice(i, i + 2))
      }
    }
  }
  return out
}

export function buildTokenSet(text: string): Set<string> {
  const out = new Set<string>()
  const lower = text.toLowerCase()
  for (const tok of lower.match(/[a-z0-9]+/g) ?? []) {
    if (tok.length < 2) continue
    out.add(tok)
    out.add(stemSimpleToken(tok))
  }
  for (const cjkTok of extractCjkTokens(lower)) {
    out.add(cjkTok)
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

function stripBalancedOuterParens(input: string): string {
  let s = input.trim()
  while (s.length >= 2 && s.startsWith('(') && s.endsWith(')')) {
    let depth = 0
    let wrapsWhole = true
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') depth++
      else if (s[i] === ')') {
        depth--
        if (depth === 0 && i < s.length - 1) {
          wrapsWhole = false
          break
        }
      }
    }
    if (!wrapsWhole || depth !== 0) break
    s = s.slice(1, -1).trim()
  }
  return s
}

function unwrapClauseDelimiters(raw: string): string {
  let clean = raw.trim()
  let prev = ''
  while (clean !== prev) {
    prev = clean
    clean = stripBalancedOuterParens(clean)
    if (
      ((clean.startsWith('"') && clean.endsWith('"')) ||
        (clean.startsWith("'") && clean.endsWith("'"))) &&
      clean.length >= 2
    ) {
      clean = clean.slice(1, -1).trim()
    }
  }
  return clean
}

export function splitPainQueryOrClauses(query: string): string[] {
  const unwrapped = stripBalancedOuterParens(query.trim())
  if (!unwrapped) return []
  const rawParts = unwrapped.split(/\s+OR\s+/)
  if (rawParts.length <= 1) {
    const single = unwrapClauseDelimiters(unwrapped)
    return single ? [single] : [unwrapped]
  }
  const clauses: string[] = []
  const seen = new Set<string>()
  for (const part of rawParts) {
    const clean = unwrapClauseDelimiters(part)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    clauses.push(clean)
  }
  return clauses.length > 0 ? clauses : [unwrapped]
}

function formatGithubPainSearchQuery(query: string): string {
  const clauses = splitPainQueryOrClauses(query)
  if (clauses.length <= 1) return query.trim()
  return `(${clauses
    .map((c) => {
      const stripped = c.replace(/^["']+|["']+$/g, '').trim()
      if (!stripped) return c
      return /\s/.test(stripped) ? `"${stripped.replace(/"/g, '')}"` : stripped
    })
    .join(' OR ')})`
}

export function tokenizeSeedForPain(seed: string): {
  normalizedPhrase: string
  rawTokens: string[]
  meaningfulTokens: string[]
} {
  const lower = seed.toLowerCase()
  const normalizedPhrase = lower
    .replace(/[^a-z0-9.+-\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const asciiTokens = (lower.match(/[a-z0-9]+/g) ?? []).filter((t) => t.length >= 2)
  const cjkTokens = extractCjkTokens(lower)
  const rawTokens = Array.from(new Set([...asciiTokens, ...cjkTokens]))
  const meaningfulTokens = rawTokens.filter(
    (t) =>
      (CJK_CHAR_RE.test(t) || isStrongDomainShortToken(t) || t.length >= 3) &&
      !isGenericStopword(t),
  )
  return { normalizedPhrase, rawTokens, meaningfulTokens }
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
  /\b(?:ecommerce|e-commerce|shopify|woocommerce|magento|prestashop|bigcommerce|opencart|shopware|merchant\s+center|google\s+merchant|google\s+shopping|shopping\s+feed|product\s+feed|product\s+catalog|gmc|gtin|mpn|sku|skus|ean|upc|google[-_ ]listings|google[-_ ]channel|meta\s+catalog|facebook\s+catalog|tiktok\s+shop|amazon\s+feed|seller\s+central|storefront|checkout|merchant\s+disapproval|sale_price|retail|inventory|marketplace|(?<!vector\s)store|g:(?:gtin|price|id|mpn|availability|brand))\b/i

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
  const lowerText = text.toLowerCase()
  for (const m of lowerText.matchAll(/[a-z0-9]+/g)) {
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
  for (const [tok, idx] of targetMap.entries()) {
    if (!CJK_CHAR_RE.test(tok)) continue
    let pos = lowerText.indexOf(tok)
    while (pos !== -1) {
      occurrences.push({
        start: pos,
        end: pos + tok.length,
        tokenIdx: idx,
        isAnchor: anchorSet.size === 0 || anchorSet.has(tok),
      })
      pos = lowerText.indexOf(tok, pos + 1)
    }
  }
  occurrences.sort((a, b) => a.start - b.start)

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
  const phraseMinLen = CJK_CHAR_RE.test(opts.normalizedPhrase) ? 2 : 4
  if (
    cleanTitle &&
    (!cleanBody ||
      (opts.normalizedPhrase.length >= phraseMinLen && containsPhrase(cleanTitle, opts.normalizedPhrase)) ||
      titleMatches.length >= Math.min(2, Math.max(1, tokens.length)))
  ) {
    return truncateSnippet(cleanTitle, 140)
  }

  // Otherwise extract a tight window from body around the phrase or matched token(s)
  if (cleanBody) {
    const bodyLower = cleanBody.toLowerCase()
    let anchorIdx = -1
    if (opts.normalizedPhrase.length >= phraseMinLen) {
      anchorIdx = bodyLower.indexOf(opts.normalizedPhrase)
    }
    if (anchorIdx < 0) {
      for (const tok of tokens) {
        const variants = Array.from(new Set([tok, stemSimpleToken(tok)].filter(Boolean)))
        for (const variant of variants) {
          if (CJK_CHAR_RE.test(variant)) {
            const idx = bodyLower.indexOf(variant)
            if (idx >= 0 && (anchorIdx < 0 || idx < anchorIdx)) {
              anchorIdx = idx
            }
          } else {
            const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(variant)}`, 'i')
            const m = re.exec(cleanBody)
            if (m) {
              const matchedIdx = m.index + (m[0].length - variant.length)
              if (anchorIdx < 0 || matchedIdx < anchorIdx) {
                anchorIdx = matchedIdx
              }
            }
          }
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
  const specificSeedTokens = meaningfulTokens.filter((t) => !isAmbiguousSingleToken(t))
  const phraseMinLen = CJK_CHAR_RE.test(normalizedPhrase) ? 2 : 4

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
    const fullPhrase = normalizedPhrase.length >= phraseMinLen && containsPhrase(primaryText, normalizedPhrase)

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
        !isAmbiguousSingleToken(matchedMeaningful[0]) &&
        hasToken(matchedMeaningful[0], repoNameSet) &&
        meaningfulTokens.some((t) => t !== matchedMeaningful[0] && isAmbiguousSingleToken(t))
      ) {
        relevant = true
        reason = 'specific_repo_name_anchor_match'
      } else {
        reason = 'single_or_generic_token_only'
      }
    } else if (meaningfulTokens.length === 1) {
      const tok = meaningfulTokens[0]
      const isSpecificDomainToken =
        (CJK_CHAR_RE.test(tok) || isStrongDomainShortToken(tok) || tok.length >= 4) &&
        !isAmbiguousSingleToken(tok)
      if (fullPhrase && (rawTokens.length >= 2 || isSpecificDomainToken)) {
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
    normalizedPhrase.length >= phraseMinLen && containsPhrase(primaryText, normalizedPhrase)
  const fullPhraseBody =
    normalizedPhrase.length >= phraseMinLen && containsPhrase(bodyText, normalizedPhrase)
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
    const isSpecificDomainToken =
      (CJK_CHAR_RE.test(tok) || isStrongDomainShortToken(tok) || tok.length >= 4) &&
      !isAmbiguousSingleToken(tok)
    if (fullPhrasePrimary && (rawTokens.length >= 2 || isSpecificDomainToken)) {
      relevant = true
      reason = 'full_seed_phrase_match'
    } else if (!hasToken(tok, primarySet)) {
      reason = 'no_primary_domain_anchor'
    } else if (isSpecificDomainToken) {
      if (rawTokens.length === 1 || candidate.source === 'hackernews' || candidate.source === 'reddit') {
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

const DIRECTORY_SUBMISSION_SPAM_RE =
  /^(?:directory\s+suggestion|suggest\s+|add\s+.*\s+to\s+(?:awesome|directory|list))/i

const SHOW_HN_PREFIX_RE = /^show\s+hn\b/i

export function extractGithubComOauthTokenFromHostsYml(raw: string): string | undefined {
  const lines = raw.split(/\r?\n/)
  let inGithubComBlock = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (!/^\s/.test(line)) {
      const hostMatch = /^["']?([^"':\s]+)["']?\s*:\s*(?:#.*)?$/.exec(trimmed)
      inGithubComBlock = Boolean(hostMatch && hostMatch[1].toLowerCase() === 'github.com')
      continue
    }
    if (inGithubComBlock) {
      const tokMatch = /^\s+oauth_token\s*:\s*(.+)$/.exec(line)
      if (tokMatch?.[1]) {
        const rawVal = tokMatch[1].replace(/\s+#.*$/, '').trim()
        const tok = rawVal.replace(/^["']|["']$/g, '').trim()
        if (tok) return tok
      }
    }
  }
  return undefined
}

function resolveOptionalGithubToken(allowHostConfigFallback: boolean): string | undefined {
  const envTok = (process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN)?.trim()
  if (envTok) return envTok
  if (!allowHostConfigFallback) return undefined
  const ghHostsPath = join(resolveHomeDir(), '.config', 'gh', 'hosts.yml')
  if (!existsSync(ghHostsPath)) return undefined
  try {
    const raw = readFileSync(ghHostsPath, 'utf8')
    return extractGithubComOauthTokenFromHostsYml(raw)
  } catch {
    return undefined
  }
}

function normalizePainSignalUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    u.hash = ''
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '')
    for (const key of Array.from(u.searchParams.keys())) {
      if (/^(?:utm_|fbclid$|gclid$|ref$)/i.test(key)) {
        u.searchParams.delete(key)
      }
    }
    if (u.pathname.length > 1) {
      u.pathname = u.pathname.replace(/\/+$/, '')
    }
    return u.toString()
  } catch {
    return trimmed.toLowerCase().replace(/#.*$/, '').replace(/\/+$/, '')
  }
}

async function resolveOptionalRedditAccessToken(
  fetchImpl: FetchLike,
  consoleOpts?: ResolveConsoleConnectionOptions,
): Promise<string | undefined> {
  const envTok = process.env.REDDIT_ACCESS_TOKEN?.trim()
  if (envTok) return envTok
  const vault = await resolveVaultCredentials(
    buildDiscoverVaultOptions(['reddit_access_token'], fetchImpl, consoleOpts),
  ).catch(() => null)
  const vaultTok =
    vault?.credentials?.reddit_access_token?.payload?.value?.trim() ||
    vault?.env_vars?.REDDIT_ACCESS_TOKEN?.trim()
  return vaultTok || undefined
}

interface ParsedRedditPost {
  subreddit: string
  rawTitle: string
  selftext: string
  score: number
  comments: number
  url: string
  created_at?: string
}

function parseRedditSubmissionsPayload(json: unknown): ParsedRedditPost[] {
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

  return rawPosts.map((d): ParsedRedditPost => {
    const sub = String(d.subreddit ?? 'all').trim() || 'all'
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
      subreddit: sub,
      rawTitle: decodeHtmlEntities(String(d.title ?? '')).trim(),
      selftext: typeof d.selftext === 'string' ? decodeHtmlEntities(d.selftext).trim() : '',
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
  opts?: {
    limit?: number
    timeoutMs?: number
    fetchImpl?: FetchLike
    consoleOpts?: ResolveConsoleConnectionOptions
  },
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
      const hnClauses = splitPainQueryOrClauses(query)
      const hnQueries = hnClauses.length > 1 ? hnClauses : [query]
      const hnFetchLimit = Math.min(20, Math.max(limit * 2, 10))
      const perClauseLimit =
        hnQueries.length > 1
          ? Math.min(20, Math.max(Math.ceil((limit * 2) / hnQueries.length), 10))
          : hnFetchLimit

      const clauseResults = await Promise.allSettled(
        hnQueries.map(async (clauseQuery) => {
          const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(clauseQuery)}&tags=(story,ask_hn,show_hn)&hitsPerPage=${perClauseLimit}`
          const res = await fetchWithTimeout(url, {}, timeoutMs, fetchImpl)
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const json = (await res.json()) as { hits?: Array<Record<string, unknown>> }
          return Array.isArray(json.hits) ? json.hits : []
        }),
      )

      const fulfilledHits: Array<Record<string, unknown>> = []
      let firstError: unknown = null
      let fulfilledCount = 0
      const seenHitIds = new Set<string>()
      const seenHitUrls = new Set<string>()

      for (const cr of clauseResults) {
        if (cr.status === 'fulfilled') {
          fulfilledCount++
          for (const h of cr.value) {
            const objId = h.objectID ? String(h.objectID) : ''
            const itemUrl = h.url
              ? String(h.url)
              : objId
                ? `https://news.ycombinator.com/item?id=${objId}`
                : ''
            const normUrl = itemUrl ? normalizePainSignalUrl(itemUrl) : ''
            if (objId && seenHitIds.has(objId)) continue
            if (normUrl && seenHitUrls.has(normUrl)) continue
            if (objId) seenHitIds.add(objId)
            if (normUrl) seenHitUrls.add(normUrl)
            fulfilledHits.push(h)
          }
        } else if (firstError === null) {
          firstError = cr.reason
        }
      }

      if (fulfilledCount === 0) {
        throw firstError ?? new Error('HN search unavailable')
      }

      let filteredIrrelevantCount = 0
      let filteredNoiseCount = 0
      const kept: PainSignal[] = []
      for (const h of fulfilledHits) {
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
          title: rawTitle,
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
        const signalKind: 'user_pain' | 'supply_repo' = SHOW_HN_PREFIX_RE.test(rawTitle)
          ? 'supply_repo'
          : 'user_pain'
        kept.push({
          source: 'hackernews',
          signal_kind: signalKind,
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
      statusSummary: string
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
            if (
              detectPainSignalStructuralNoise(r.full_name) ||
              (description.trim().length > 0 && detectPainSignalStructuralNoise(description))
            ) {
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
            const assembledRawTitle = `${String(r.full_name)}${description ? ` — ${description}` : ''}`
            const normalizedTitle = normalizePainSignalTitle(assembledRawTitle)
            const matchedTokens =
              relevance.matched_meaningful_tokens.length > 0
                ? relevance.matched_meaningful_tokens
                : relevance.matched_seed_tokens
            kept.push({
              source: 'github',
              signal_kind: 'supply_repo',
              title: normalizedTitle,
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
            if (detectPainSignalStructuralNoise(decodedTitle)) {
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

            const assembledRawTitle = `[issue] ${repoSlug ? `${repoSlug}: ` : ''}${decodedTitle}`
            const normalizedTitle = normalizePainSignalTitle(assembledRawTitle)

            const reactions =
              item.reactions && typeof item.reactions === 'object'
                ? Number((item.reactions as Record<string, unknown>).total_count ?? 0)
                : 0
            const commentCount = Number(item.comments ?? 0)
            const matchedTokens =
              relevance.matched_meaningful_tokens.length > 0
                ? relevance.matched_meaningful_tokens
                : relevance.matched_seed_tokens
            const signalKind: 'user_pain' | 'supply_repo' = DIRECTORY_SUBMISSION_SPAM_RE.test(
              decodedTitle,
            )
              ? 'supply_repo'
              : 'user_pain'
            relevantIssues.push({
              source: 'github',
              signal_kind: signalKind,
              title: normalizedTitle,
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
              (b.signal_kind === 'supply_repo' ? 0 : 1) - (a.signal_kind === 'supply_repo' ? 0 : 1) ||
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
          const normUrl = sig.url ? normalizePainSignalUrl(sig.url) : ''
          if (normUrl && seenUrls.has(normUrl)) continue
          if (normUrl) seenUrls.add(normUrl)
          combined.push(sig)
        }
      }
      if (issuesSettled.status === 'fulfilled') {
        filteredIrrelevantCount += issuesSettled.value.filteredIrrelevantCount
        filteredNoiseCount += issuesSettled.value.filteredNoiseCount
        for (const sig of issuesSettled.value.kept) {
          const normUrl = sig.url ? normalizePainSignalUrl(sig.url) : ''
          if (normUrl && seenUrls.has(normUrl)) continue
          if (normUrl) seenUrls.add(normUrl)
          combined.push(sig)
        }
      }

      let statusSummary: string
      if (reposSettled.status === 'fulfilled' && issuesSettled.status === 'fulfilled') {
        statusSummary = `ok (${combined.length})`
      } else if (reposSettled.status === 'fulfilled' && issuesSettled.status === 'rejected') {
        const errMsg =
          issuesSettled.reason instanceof Error
            ? issuesSettled.reason.message
            : String(issuesSettled.reason)
        statusSummary = `partial: repos=${reposSettled.value.kept.length}, issues=degraded (${errMsg})`
      } else {
        const errMsg =
          reposSettled.status === 'rejected'
            ? reposSettled.reason instanceof Error
              ? reposSettled.reason.message
              : String(reposSettled.reason)
            : 'unknown'
        const issuesCount = issuesSettled.status === 'fulfilled' ? issuesSettled.value.kept.length : 0
        statusSummary = `partial: repos=degraded (${errMsg}), issues=${issuesCount}`
      }

      return { signals: combined, filteredIrrelevantCount, filteredNoiseCount, statusSummary }
    })(),
    (async (): Promise<{
      signals: PainSignal[]
      filteredIrrelevantCount: number
      filteredNoiseCount: number
    }> => {
      const redditToken = await resolveOptionalRedditAccessToken(fetchImpl, opts?.consoleOpts)
      const redditFetchLimit = Math.min(25, Math.max(limit * 2, 10))
      const endpoints: Array<{
        name: string
        url: string
        headers: Record<string, string>
        authenticated?: boolean
      }> = []

      if (redditToken) {
        endpoints.push({
          name: 'oauth.reddit.com',
          url: `https://oauth.reddit.com/search?q=${encodeURIComponent(query)}&sort=top&t=year&limit=${redditFetchLimit}&raw_json=1`,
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
          url: `https://old.reddit.com/search.json?q=${encodeURIComponent(query)}&sort=top&t=year&limit=${redditFetchLimit}&raw_json=1`,
          headers: { accept: 'application/json', 'user-agent': BROWSER_USER_AGENT },
        },
        {
          name: 'www.reddit.com',
          url: `https://www.reddit.com/search.json?q=${encodeURIComponent(query)}&sort=top&t=year&limit=${redditFetchLimit}&raw_json=1`,
          headers: { accept: 'application/json', 'user-agent': BROWSER_USER_AGENT },
        },
        {
          name: 'api.pullpush.io',
          url: `https://api.pullpush.io/reddit/search/submission/?q=${encodeURIComponent(query)}&size=${redditFetchLimit}&sort=desc&sort_type=score`,
          headers: { accept: 'application/json' },
        },
      )

      let lastErr: Error | null = null
      let hadOkEmpty = false
      let filteredNoiseFromEmpty = 0
      let filteredIrrelevantFromEmpty = 0
      let sawAuthBlock403 = false
      let sawOauthAuthError = false
      let sawOauthRateLimit429 = false
      let sawPublicRateLimit429 = false
      let sawTimeoutOrAbort = false

      for (const ep of endpoints) {
        try {
          const res = await fetchWithTimeout(ep.url, { headers: ep.headers }, timeoutMs, fetchImpl)
          if (!res.ok) {
            if (ep.authenticated && res.status === 429) {
              sawOauthRateLimit429 = true
            } else if (ep.authenticated && (res.status === 401 || res.status === 403)) {
              sawOauthAuthError = true
            } else if (res.status === 401 || res.status === 403) {
              sawAuthBlock403 = true
            } else if (res.status === 429) {
              sawPublicRateLimit429 = true
            }
            lastErr = new Error(`${ep.name} HTTP ${res.status}`)
            continue
          }
          const json = (await res.json()) as unknown
          const parsed = parseRedditSubmissionsPayload(json)
          if (parsed.length > 0) {
            let filteredIrrelevantCount = 0
            let filteredNoiseCount = 0
            const kept: PainSignal[] = []
            for (const post of parsed) {
              if (detectPainSignalStructuralNoise(post.rawTitle)) {
                filteredNoiseCount++
                continue
              }
              const relevance = evaluatePainSignalRelevance(query, {
                source: 'reddit',
                kind: 'post',
                title: post.rawTitle,
                body: post.selftext,
                url: post.url,
              })
              if (!relevance.relevant) {
                if (
                  relevance.matched_seed_tokens.length === 0 &&
                  relevance.reason !== 'mega_list_or_directory_repo' &&
                  relevance.reason !== 'off_domain_feed_collision'
                ) {
                  filteredNoiseCount++
                } else {
                  filteredIrrelevantCount++
                }
                continue
              }
              const displayTitle = normalizePainSignalTitle(`[r/${post.subreddit}] ${post.rawTitle}`)
              const matchedTokens =
                relevance.matched_meaningful_tokens.length > 0
                  ? relevance.matched_meaningful_tokens
                  : relevance.matched_seed_tokens
              kept.push({
                source: 'reddit',
                signal_kind: 'user_pain',
                title: displayTitle,
                score: post.score,
                comments: post.comments,
                url: post.url,
                created_at: post.created_at,
                relevance_score: relevance.relevance_score,
                ...(relevance.matched_snippet ? { matched_snippet: relevance.matched_snippet } : {}),
                ...(matchedTokens.length > 0 ? { matched_tokens: matchedTokens } : {}),
              })
            }
            if (kept.length > 0) {
              return {
                signals: kept.slice(0, limit),
                filteredIrrelevantCount,
                filteredNoiseCount,
              }
            }
            filteredNoiseFromEmpty = filteredNoiseCount
            filteredIrrelevantFromEmpty = filteredIrrelevantCount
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
      if (hadOkEmpty) {
        return {
          signals: [],
          filteredIrrelevantCount: filteredIrrelevantFromEmpty,
          filteredNoiseCount: filteredNoiseFromEmpty,
        }
      }
      if (sawOauthRateLimit429) {
        throw new Error(
          'HTTP 429 rate-limited by oauth.reddit.com; wait before retrying or reduce request rate',
        )
      }
      if (sawOauthAuthError) {
        throw new Error(
          'HTTP 401/403 from oauth.reddit.com; refresh reddit_access_token in Console Vault or REDDIT_ACCESS_TOKEN',
        )
      }
      if (sawAuthBlock403) {
        throw new Error(
          'HTTP 403 from Reddit public search (VPS/datacenter IP blocked); configure REDDIT_ACCESS_TOKEN or store reddit_access_token in Console Vault (aisaaskit console cred set --key reddit_access_token --value <token>)',
        )
      }
      if (sawPublicRateLimit429) {
        throw new Error(
          'HTTP 429 rate-limited by Reddit public search; retry later or configure REDDIT_ACCESS_TOKEN',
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
    sourceStatus.github = ghRes.value.statusSummary
    signals.push(...ghRes.value.signals)
    filteredIrrelevantCount += ghRes.value.filteredIrrelevantCount
    filteredNoiseCount += ghRes.value.filteredNoiseCount
  } else {
    sourceStatus.github = `degraded: ${ghRes.reason instanceof Error ? ghRes.reason.message : String(ghRes.reason)}`
  }
  if (redditRes.status === 'fulfilled') {
    sourceStatus.reddit = `ok (${redditRes.value.signals.length})`
    signals.push(...redditRes.value.signals)
    filteredIrrelevantCount += redditRes.value.filteredIrrelevantCount
    filteredNoiseCount += redditRes.value.filteredNoiseCount
  } else {
    sourceStatus.reddit = `degraded: ${redditRes.reason instanceof Error ? redditRes.reason.message : String(redditRes.reason)}`
  }

  const isUserPain = (s: PainSignal): number => (s.signal_kind === 'supply_repo' ? 0 : 1)
  const normalizedEngagement = (s: PainSignal): number =>
    Math.log2(1 + Math.max(0, s.score)) + 0.5 * Math.log2(1 + Math.max(0, s.comments))
  const combinedRankScore = (s: PainSignal): number =>
    (s.relevance_score ?? 50) + normalizedEngagement(s) * 4

  signals.sort(
    (a, b) =>
      isUserPain(b) - isUserPain(a) ||
      combinedRankScore(b) - combinedRankScore(a) ||
      b.score - a.score,
  )

  // Cross-source deduplication by normalized URL (keeping highest-ranked signal)
  const dedupedSignals: PainSignal[] = []
  const seenCrossSourceUrls = new Set<string>()
  for (const sig of signals) {
    const normUrl = sig.url ? normalizePainSignalUrl(sig.url) : ''
    if (normUrl && seenCrossSourceUrls.has(normUrl)) continue
    if (normUrl) seenCrossSourceUrls.add(normUrl)
    dedupedSignals.push(sig)
  }

  return {
    query,
    total: dedupedSignals.length,
    filtered_irrelevant_count: filteredIrrelevantCount,
    filtered_noise_count: filteredNoiseCount,
    source_status: sourceStatus,
    signals: dedupedSignals,
  }
}
