import { existsSync, readFileSync, statSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { type FlagValue, getStringFlag, getBooleanFlag } from '../../core/argv.js'
import { resolveControlPlaneCredentials } from '../../core/console-client.js'
import { assertSecureConsoleUrl } from '../../core/context-store.js'
import type {
  FleetTrackedCompetitor,
  PortfolioSoftConflict,
  PortfolioProjectSummary,
  PortfolioWikiSitePage,
  PortfolioSeoProjectSnapshot,
  PortfolioRemoteSnapshot,
  FetchLike,
  NicheCandidateReport,
} from './types.js'
import {
  hyphenSlug,
  normalizeHostname,
  GENERIC_SERP_PLATFORM_DOMAINS,
  fetchWithTimeout,
} from './shared.js'

function unboundedHyphenSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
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
  'bulk',
  'batch',
  'multi',
  'online',
  'free',
  'pro',
  'fast',
  'instant',
  'easy',
  'simple',
  'auto',
  'smart',
  'best',
  'ai',
  'new',
  'web',
  'app',
  'kit',
  'hub',
  'studio',
  'maker',
  'builder',
  'creator',
  'checker',
  'generator',
  'converter',
  'calculator',
  'analyzer',
  'tester',
  'editor',
  'viewer',
  'tool',
  'tools',
  'utility',
  'page',
  'pages',
  'site',
  'extractor',
  'downloader',
  'download',
  'finder',
  'tracker',
  'validator',
  'formatter',
  'solver',
  'game',
  'games',
  'puzzle',
  'puzzles',
  'portal',
  'with',
  'from',
  'into',
  'your',
  'for',
  'and',
  'the',
  'how',
  'use',
  'get',
  'board',
  'score',
  'keeper',
  'sheet',
  'sheets',
  'list',
  'lists',
  'name',
  'names',
  'check',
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
  'quick',
  'guide',
  'guides',
])

export { resolveControlPlaneCredentials } from '../../core/console-client.js'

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
  const slug = unboundedHyphenSlug(text)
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

const GENERIC_WIKI_SECTION_LABELS = new Set([
  'summary',
  'overview',
  'verdict',
  'notes',
  'note',
  'executive summary',
  'key findings',
  'key takeaways',
  'next steps',
  'target keyword',
  'target keywords',
  'core keyword',
  'core keywords',
  'primary keyword',
  'primary keywords',
  'top keywords',
  'keyword research',
  'keyword matrix',
  'competitor analysis',
  'competitive landscape',
  'site overview',
  'site summary',
  'site profile',
  'traffic overview',
  'growth strategy',
  'monetization strategy',
  'tech stack',
  'technical stack',
  'action items',
  'open questions',
  'risk assessment',
  'final verdict',
  'go no go',
  'decision log',
  'change log',
  'changelog',
  'version history',
  'search volume',
  'keyword difficulty',
  'monthly volume',
  'search intent',
  'competition level',
  'landing page',
  'landing pages',
  'page type',
  'last updated',
  'created at',
  'updated at',
  'data source',
  'reference links',
  'related pages',
  'see also',
  'table of contents',
  'quick start',
  'how it works',
  'pros and cons',
  'use cases',
  'feature matrix',
  'pricing tiers',
  'unit economics',
  'funnel metrics',
  'conversion rate',
  'organic traffic',
  'domain rating',
  'monthly visits',
  'target audience',
  'value proposition',
  'distribution channels',
  'core page',
  'core pages',
  'status summary',
  'traffic summary',
  'seo metrics',
  'geo metrics',
  'audit findings',
  'launch checklist',
  'release notes',
  'known issues',
  'backlog items',
  'todo list',
  'work orders',
  'experiment log',
])

const GENERIC_WIKI_SECTION_TOKENS = new Set([
  'summary',
  'overview',
  'verdict',
  'note',
  'notes',
  'detail',
  'details',
  'status',
  'metric',
  'metrics',
  'result',
  'results',
  'analysis',
  'report',
  'reports',
  'table',
  'section',
  'phase',
  'stage',
  'step',
  'steps',
  'plan',
  'roadmap',
  'strategy',
  'checklist',
  'profile',
  'archive',
  'index',
  'history',
  'timeline',
  'scorecard',
  'dashboard',
  'console',
  'workflow',
  'pipeline',
  'config',
  'configuration',
  'setup',
  'reference',
  'references',
  'link',
  'links',
  'resource',
  'resources',
  'keyword',
  'keywords',
  'target',
  'targets',
  'core',
  'primary',
  'secondary',
  'top',
  'high',
  'low',
  'medium',
  'roi',
  'volume',
  'difficulty',
  'intent',
  'competition',
  'level',
  'monthly',
  'search',
  'organic',
  'traffic',
  'conversion',
  'rate',
  'unit',
  'economics',
  'funnel',
  'landing',
  'executive',
  'key',
  'finding',
  'findings',
  'takeaway',
  'takeaways',
  'next',
  'action',
  'actions',
  'item',
  'items',
  'open',
  'question',
  'questions',
  'risk',
  'risks',
  'assessment',
  'final',
  'decision',
  'decisions',
  'log',
  'logs',
  'change',
  'changes',
  'version',
  'competitor',
  'competitors',
  'competitive',
  'landscape',
  'growth',
  'monetization',
  'tech',
  'technical',
  'stack',
  'architecture',
  'deployment',
  'deploy',
  'domain',
  'rating',
  'visit',
  'visits',
  'audience',
  'value',
  'proposition',
  'distribution',
  'channel',
  'channels',
  'audit',
  'launch',
  'release',
  'known',
  'issue',
  'issues',
  'backlog',
  'todo',
  'work',
  'order',
  'orders',
  'experiment',
  'experiments',
  'seo',
  'geo',
  'live',
  'planned',
  'draft',
  'done',
  'active',
  'pending',
  'blocked',
  'priority',
  'score',
  'matrix',
  'tier',
  'tiers',
  'feature',
  'features',
  'case',
  'cases',
  'pro',
  'pros',
  'con',
  'cons',
  'update',
  'updated',
  'created',
  'last',
  'type',
  'related',
  'content',
  'contents',
  'quick',
  'start',
  'how',
  'works',
  'what',
  'why',
  'when',
  'where',
  'who',
])

function isMarkdownTableSeparatorLine(line: string): boolean {
  return /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(line)
}

function normalizeStructuredWikiPhrase(raw: string, opts?: { isHeading?: boolean }): string | null {
  if (!raw) return null
  if (/https?:\/\/|\bwww\./i.test(raw)) return null

  let clean = raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .trim()

  if (opts?.isHeading) {
    clean = clean.replace(/^\d+(?:\.\d+)*[.)、]\s*/, '').replace(/\s*#+\s*$/, '').trim()
  }

  clean = clean
    .replace(/\s*[(\（][^)\）]{1,40}[)\）]\s*$/g, '')
    .replace(/^["'“”‘’]+|["'“”‘’:：]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (clean.length < 4 || clean.length > 80) return null
  if (
    clean.includes('/') ||
    clean.includes('\\') ||
    clean.includes('://') ||
    clean.includes('?') ||
    clean.includes('=') ||
    clean.includes('--') ||
    clean.includes(';') ||
    clean.includes('{') ||
    clean.includes('}') ||
    clean.includes('[') ||
    clean.includes(']') ||
    clean.includes('<') ||
    clean.includes('>') ||
    /[.!?](?:\s|$)/.test(clean)
  ) {
    return null
  }
  if (
    /\.(sql|ts|js|mjs|cjs|json|jsonc|yaml|yml|toml|html|css|md|astro|webp|png|svg|csv|pdf|com|app|org|io|net|co|dev|ai)\b/i.test(
      clean,
    ) ||
    /^[0-9a-f]{7,40}$/i.test(clean) ||
    /^[A-Z0-9_]{3,}$/.test(clean) ||
    /^[\d,.$€£¥%+~<>≤≥\-–—: ]+(?:k|m|b|mo|yr|ms|s|kb|mb|gb|usd|cny|%)?$/i.test(clean)
  ) {
    return null
  }

  const lower = clean.toLowerCase()
  const labelKey = lower.replace(/[^a-z0-9]+/g, ' ').trim()
  if (!labelKey || GENERIC_WIKI_SECTION_LABELS.has(labelKey)) return null

  const words = clean.split(/\s+/).filter(Boolean)
  if (words.length === 0 || words.length > 8) return null
  const slugTokens = unboundedHyphenSlug(clean).split('-').filter(Boolean)
  const alphaTokens = slugTokens.filter((t) => /[a-z]{2,}/i.test(t))
  if (slugTokens.length < 2 || alphaTokens.length < 2) return null

  const hasNonGenericToken = slugTokens.some(
    (tok) =>
      !GENERIC_COLLISION_SEED_STOPWORDS.has(tok) &&
      !SOFT_CONFLICT_EXTRA_STOPWORDS.has(tok) &&
      !GENERIC_WIKI_SECTION_TOKENS.has(tok),
  )
  if (!hasNonGenericToken) return null

  return clean
}

export function extractWikiFrontmatterKeywords(text: string): string[] {
  if (!text) return []
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!fmMatch) return []
  const fmBody = fmMatch[1] ?? ''
  const seen = new Set<string>()
  const out: string[] = []
  const pushItem = (raw: string) => {
    const clean = raw
      .trim()
      .replace(/^["'`]+|["'`]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!clean || clean.length < 3 || clean.length > 90) return
    const key = clean.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(clean)
    }
  }

  const lines = fmBody.split(/\r?\n/)
  const targetKeys = new Set(['core_keywords', 'keywords', 'target_queries', 'domain_tags'])
  let activeListKey: string | null = null
  for (const line of lines) {
    const keyMatch = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (keyMatch) {
      const k = keyMatch[1]!.toLowerCase()
      const val = (keyMatch[2] ?? '').trim()
      if (!targetKeys.has(k)) {
        activeListKey = null
        continue
      }
      if (!val) {
        activeListKey = k
        continue
      }
      activeListKey = null
      const unwrapped =
        val.startsWith('[') && val.endsWith(']') ? val.slice(1, -1) : val
      for (const part of unwrapped.split(/[,;]/)) {
        pushItem(part)
      }
      continue
    }
    if (activeListKey) {
      const itemMatch = /^\s*-\s+(.+)$/.exec(line)
      if (itemMatch) {
        pushItem(itemMatch[1] ?? '')
      } else if (line.trim().length > 0) {
        activeListKey = null
      }
    }
  }
  return out
}

export function extractWikiStructuredPhrases(text: string): string[] {
  if (!text) return []
  const stripped = text
    .replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/~~~[\s\S]*?~~~/g, '\n')

  const seen = new Set<string>()
  const phrases: string[] = []
  const pushCandidate = (raw: string, opts?: { isHeading?: boolean }) => {
    const clean = normalizeStructuredWikiPhrase(raw, opts)
    if (!clean) return
    const key = clean.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      phrases.push(clean)
    }
  }

  const lines = stripped.split(/\r?\n/)
  let inTableBody = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const trimmed = line.trim()
    if (!trimmed) {
      inTableBody = false
      continue
    }

    if (isMarkdownTableSeparatorLine(trimmed)) {
      inTableBody = true
      continue
    }

    const nextLine = lines[i + 1]?.trim() ?? ''
    if (nextLine && isMarkdownTableSeparatorLine(nextLine)) {
      // Skip markdown table header row immediately preceding the separator line.
      continue
    }

    const headingMatch = /^#{2,4}\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      inTableBody = false
      pushCandidate(headingMatch[1] ?? '', { isHeading: true })
      continue
    }

    const isPipeRow = (inTableBody && trimmed.includes('|')) || /^\s*\|.+\|\s*$/.test(trimmed)
    if (isPipeRow) {
      const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '')
      const cells = inner.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim())
      for (const cell of cells) {
        if (!cell) continue
        pushCandidate(cell)
      }
      continue
    }

    inTableBody = false
    const boldRegex = /\*\*([^*\n]{3,100})\*\*/g
    let boldMatch: RegExpExecArray | null
    while ((boldMatch = boldRegex.exec(line)) !== null) {
      pushCandidate(boldMatch[1] ?? '')
    }
  }

  return phrases
}

const EXTRA_GENERIC_SERP_SOFT_CONFLICT_DOMAINS = new Set([
  'adobe.com',
  'hubspot.com',
  'ahrefs.com',
  'semrush.com',
  'w3.org',
  'cloudflare.com',
  'stripe.com',
  'notion.so',
  'figma.com',
  'vercel.com',
])

function isGenericSoftConflictHost(host: string): boolean {
  if (!host) return true
  if (GENERIC_SERP_PLATFORM_DOMAINS.has(host) || EXTRA_GENERIC_SERP_SOFT_CONFLICT_DOMAINS.has(host)) {
    return true
  }
  for (const base of GENERIC_SERP_PLATFORM_DOMAINS) {
    if (host.endsWith(`.${base}`)) return true
  }
  for (const base of EXTRA_GENERIC_SERP_SOFT_CONFLICT_DOMAINS) {
    if (host.endsWith(`.${base}`)) return true
  }
  return false
}

export function detectSerpCompetitorSoftConflicts(
  serpResults: Array<{ domain?: string; url?: string }>,
  trackedCompetitors: FleetTrackedCompetitor[],
): PortfolioSoftConflict[] {
  if (serpResults.length === 0 || trackedCompetitors.length === 0) return []
  const serpHosts = new Set<string>()
  for (const r of serpResults) {
    const host = normalizeHostname(r.domain ?? r.url ?? '')
    if (!host || isGenericSoftConflictHost(host)) continue
    serpHosts.add(host)
  }
  if (serpHosts.size === 0) return []

  const bySite = new Map<string, { domains: string[]; names: string[] }>()
  for (const comp of trackedCompetitors) {
    const compHost = normalizeHostname(comp.domain)
    if (!compHost || isGenericSoftConflictHost(compHost)) continue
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
      shared_tokens: entry.domains.slice(0, 5).map((d) => extractRegistrableDomainRoot(d) || d.split('.')[0] || d),
      overlap_score: Math.min(90, 70 + entry.domains.length * 10),
      source_ref: `console:${site}/seo`,
      reason: `SERP competitor(s) [${entry.domains.slice(0, 3).join(', ')}] overlap with ${site} tracked competitor(s) (${label}).`,
    })
  }
  return out
}

const SHORT_COLLISION_DOMAIN_TERMS = new Set([
  'qr',
  'ip',
  'js',
  'ts',
  '3d',
  '2d',
  'db',
  'ui',
  'ux',
  'ai',
  'ar',
  'vr',
  'hr',
  'pr',
  'cv',
  'qa',
  'os',
  'io',
  'id',
])

const COMMON_DOMAIN_TLDS = new Set([
  'com',
  'io',
  'app',
  'ai',
  'dev',
  'net',
  'org',
  'co',
  'tools',
  'xyz',
  'me',
  'gg',
  'sh',
  'so',
  'to',
  'cc',
  'tv',
  'us',
  'uk',
  'de',
  'fr',
  'jp',
  'cn',
  'ca',
  'au',
  'info',
  'biz',
  'tech',
  'site',
  'online',
  'store',
  'cloud',
  'pro',
  'studio',
  'design',
  'digital',
  'software',
  'page',
  'pages',
  'workers',
])

function isMeaningfulCollisionToken(token: string): boolean {
  return (
    (token.length >= 3 || SHORT_COLLISION_DOMAIN_TERMS.has(token)) &&
    !GENERIC_COLLISION_SEED_STOPWORDS.has(token)
  )
}

function stripDomainTlds(domain: string | undefined): string {
  if (!domain) return ''
  const host = normalizeHostname(domain)
  if (!host) return ''
  const labels = host.split('.').filter(Boolean)
  while (labels.length > 1 && COMMON_DOMAIN_TLDS.has(labels[labels.length - 1]!)) {
    labels.pop()
  }
  return labels.join('.')
}

function extractRegistrableDomainRoot(domain: string | undefined): string {
  const stem = stripDomainTlds(domain)
  if (!stem) return ''
  const labels = stem.split('.').filter(Boolean)
  return (labels[labels.length - 1] ?? '').toLowerCase()
}

function slugContainsOnWordBoundary(haystackSlug: string, needleSlug: string): boolean {
  if (!haystackSlug || !needleSlug) return false
  return (
    haystackSlug === needleSlug ||
    haystackSlug.startsWith(`${needleSlug}-`) ||
    haystackSlug.endsWith(`-${needleSlug}`) ||
    haystackSlug.includes(`-${needleSlug}-`)
  )
}

const PORTFOLIO_COLLISION_CONCURRENCY = 6
const WIKI_SITE_PAGES_MAX = 500
const WIKI_SITE_MAX_PAGINATION_REQUESTS = 10
const PORTFOLIO_MAIN_TIMEOUT_MS = 12_000
const PORTFOLIO_SUBREQUEST_TIMEOUT_MS = 6_000

async function fetchWikiSitePagesWithPagination(
  baseUrl: string,
  authHeaders: Record<string, string>,
  fetchImpl: FetchLike,
): Promise<{ pages: PortfolioWikiSitePage[]; failed: boolean; error?: string }> {
  const collected: PortfolioWikiSitePage[] = []
  const seenSlugs = new Set<string>()
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  let offset = 0
  let firstRequestFailed = false
  let lastError: string | undefined

  for (let reqIdx = 0; reqIdx < WIKI_SITE_MAX_PAGINATION_REQUESTS && collected.length < WIKI_SITE_PAGES_MAX; reqIdx++) {
    const remaining = WIKI_SITE_PAGES_MAX - collected.length
    const limit = Math.min(WIKI_SITE_PAGES_MAX, Math.max(1, remaining))
    let url = `${baseUrl}/v1/control/opportunities/kb/wiki/pages?limit=${limit}&include_markdown=1&page_type=site`
    if (cursor) {
      url += `&cursor=${encodeURIComponent(cursor)}`
    } else if (offset > 0) {
      url += `&offset=${offset}`
    }

    let wRes: Response
    try {
      wRes = await fetchWithTimeout(
        url,
        { headers: authHeaders, redirect: 'error' },
        PORTFOLIO_SUBREQUEST_TIMEOUT_MS,
        fetchImpl,
      )
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      if (reqIdx === 0) firstRequestFailed = true
      break
    }
    if (!wRes.ok) {
      lastError = `HTTP ${wRes.status}`
      if (reqIdx === 0) firstRequestFailed = true
      break
    }

    let wText = ''
    try {
      wText = await wRes.text()
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      if (reqIdx === 0) firstRequestFailed = true
      break
    }
    if (!wText) break

    let wJson: {
      pages?: PortfolioWikiSitePage[]
      next_cursor?: unknown
      nextCursor?: unknown
      has_more?: unknown
      hasMore?: unknown
      total?: unknown
      data?: {
        pages?: PortfolioWikiSitePage[]
        next_cursor?: unknown
        nextCursor?: unknown
        has_more?: unknown
        hasMore?: unknown
        total?: unknown
      }
    }
    try {
      wJson = JSON.parse(wText) as typeof wJson
    } catch {
      lastError = 'INVALID_JSON'
      if (reqIdx === 0) firstRequestFailed = true
      break
    }

    const rawPages = Array.isArray(wJson.pages)
      ? wJson.pages
      : Array.isArray(wJson.data?.pages)
        ? wJson.data.pages
        : []
    if (rawPages.length === 0) break

    offset += rawPages.length

    let addedCount = 0
    let duplicateSiteCount = 0
    for (const p of rawPages) {
      if (!((p.slug ?? '').startsWith('site/') || p.page_type === 'site')) continue
      const slugKey = (p.slug ?? '').trim().toLowerCase()
      if (slugKey) {
        if (seenSlugs.has(slugKey)) {
          duplicateSiteCount++
          continue
        }
        seenSlugs.add(slugKey)
      }
      collected.push(p)
      addedCount++
      if (collected.length >= WIKI_SITE_PAGES_MAX) break
    }

    if (collected.length >= WIKI_SITE_PAGES_MAX) break
    if (addedCount === 0 && duplicateSiteCount === rawPages.length) break

    const rawNextCursor =
      wJson.next_cursor ?? wJson.nextCursor ?? wJson.data?.next_cursor ?? wJson.data?.nextCursor
    const nextCursor = typeof rawNextCursor === 'string' && rawNextCursor.trim() ? rawNextCursor.trim() : undefined
    if (nextCursor && !seenCursors.has(nextCursor)) {
      seenCursors.add(nextCursor)
      cursor = nextCursor
      continue
    }

    const hasMore =
      wJson.has_more === true ||
      wJson.hasMore === true ||
      wJson.data?.has_more === true ||
      wJson.data?.hasMore === true
    const rawTotal = wJson.total ?? wJson.data?.total
    const total = typeof rawTotal === 'number' && Number.isFinite(rawTotal) ? rawTotal : undefined
    if (hasMore || (total !== undefined && offset < Math.min(total, WIKI_SITE_PAGES_MAX))) {
      cursor = undefined
      continue
    }
    break
  }

  return {
    pages: collected,
    failed: firstRequestFailed,
    ...(lastError ? { error: lastError } : {}),
  }
}

function normalizeSeoSnapshotEntry(
  pid: string,
  raw: unknown,
): PortfolioSeoProjectSnapshot {
  if (!raw || typeof raw !== 'object') return { queries: [], competitors: [] }
  const obj = raw as Record<string, unknown>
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
  for (const listCandidate of [
    obj.queries,
    obj.top_queries,
    obj.tracked_keywords,
    obj.tracked_queries,
  ]) {
    if (!Array.isArray(listCandidate)) continue
    for (const item of listCandidate) {
      if (typeof item === 'string') pushQuery(item)
      else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        pushQuery(rec.query ?? rec.keyword ?? rec.term)
      }
    }
  }
  const competitors: FleetTrackedCompetitor[] = []
  if (Array.isArray(obj.competitors)) {
    for (const comp of obj.competitors) {
      if (!comp || typeof comp !== 'object') continue
      const c = comp as Record<string, unknown>
      if (c.own === true) continue
      const domain = typeof c.domain === 'string' ? normalizeHostname(c.domain) : ''
      const name = typeof c.name === 'string' ? c.name.trim() : ''
      const site = typeof c.site === 'string' && c.site.trim() ? c.site.trim() : pid
      if (domain) {
        competitors.push({ site, domain, name: name || domain })
      }
    }
  }
  return { queries, competitors }
}

export async function fetchPortfolioRemoteSnapshot(
  fetchImpl: FetchLike = fetch,
  opts?: {
    concurrency?: number
    consoleEnv?: 'production' | 'sandbox'
    contextName?: string
    workspaceId?: string
    flags?: Record<string, FlagValue>
  },
): Promise<PortfolioRemoteSnapshot> {
  const rawEnvFlag = opts?.flags ? getStringFlag(opts.flags, 'env') : undefined
  const rawConsoleEnvFlag = opts?.flags
    ? getStringFlag(opts.flags, 'console-env') ?? getStringFlag(opts.flags, 'console_env')
    : undefined
  const resolvedConsoleEnv: 'production' | 'sandbox' | undefined =
    opts?.consoleEnv === 'sandbox' || opts?.consoleEnv === 'production'
      ? opts.consoleEnv
      : rawConsoleEnvFlag === 'sandbox' || rawConsoleEnvFlag === 'production'
        ? rawConsoleEnvFlag
        : undefined
  const envName: 'production' | 'sandbox' =
    rawEnvFlag === 'sandbox'
      ? 'sandbox'
      : rawEnvFlag === 'production'
        ? 'production'
        : resolvedConsoleEnv ??
          (process.env.AISAAS_ENV === 'sandbox' ? 'sandbox' : 'production')
  const credOpts = {
    ...opts,
    ...(resolvedConsoleEnv ? { consoleEnv: resolvedConsoleEnv } : {}),
  }
  const { dashboardUrl, token, workspaceId } = resolveControlPlaneCredentials(envName, credOpts)
  if (!dashboardUrl || !token) {
    return {
      projects: [],
      wikiSitePages: [],
      graphsByProject: {},
      seoByProject: {},
      portfolioChecked: false,
      portfolioUnverified: true,
      error: 'not_authenticated',
    }
  }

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

    // Fast path: prefer backend aggregated portfolio-snapshot endpoint
    try {
      const snapRes = await fetchWithTimeout(
        `${baseUrl}/v1/control/opportunities/portfolio-snapshot?env=${encodeURIComponent(envName)}`,
        { headers: authHeaders, redirect: 'error' },
        PORTFOLIO_MAIN_TIMEOUT_MS,
        fetchImpl,
      )
      if (snapRes.status === 401 || snapRes.status === 403) {
        return {
          projects: [],
          wikiSitePages: [],
          graphsByProject: {},
          seoByProject: {},
          portfolioChecked: false,
          portfolioUnverified: true,
          error: `HTTP ${snapRes.status}`,
        }
      }
      if (snapRes.ok) {
        const snapText = await snapRes.text()
        if (snapText) {
          let snapJson: Record<string, unknown> | null = null
          try {
            snapJson = JSON.parse(snapText) as Record<string, unknown>
          } catch {
            snapJson = null
          }
          const root = (
            snapJson && snapJson.data && typeof snapJson.data === 'object'
              ? snapJson.data
              : snapJson
          ) as Record<string, unknown> | null
          if (root && Array.isArray(root.projects)) {
            const projects = root.projects as PortfolioProjectSummary[]
            const rawWiki = root.wiki_site_pages ?? root.wikiSitePages
            const wikiSitePages = Array.isArray(rawWiki) ? (rawWiki as PortfolioWikiSitePage[]) : []
            const rawGraphs = (root.graphs_by_project ?? root.graphsByProject) as
              | Record<string, unknown>
              | undefined
            const graphsByProject: Record<string, Array<Record<string, unknown>>> = {}
            if (rawGraphs && typeof rawGraphs === 'object') {
              for (const [pid, nodes] of Object.entries(rawGraphs)) {
                if (Array.isArray(nodes)) {
                  graphsByProject[pid] = nodes as Array<Record<string, unknown>>
                }
              }
            }
            const rawSeo = (root.seo_by_project ?? root.seoByProject) as
              | Record<string, unknown>
              | undefined
            const seoByProject: Record<string, PortfolioSeoProjectSnapshot> = {}
            if (rawSeo && typeof rawSeo === 'object') {
              for (const [pid, snap] of Object.entries(rawSeo)) {
                seoByProject[pid] = normalizeSeoSnapshotEntry(pid, snap)
              }
            }
            const rawZeroRev = root.zero_revenue_prod_sites_count ?? root.zeroRevenueProdSitesCount
            const zeroRevenueProdSitesCount =
              typeof rawZeroRev === 'number' && Number.isFinite(rawZeroRev) && rawZeroRev >= 0
                ? Math.floor(rawZeroRev)
                : undefined

            return {
              projects,
              wikiSitePages,
              graphsByProject,
              seoByProject,
              ...(zeroRevenueProdSitesCount !== undefined ? { zeroRevenueProdSitesCount } : {}),
              portfolioChecked: true,
              portfolioUnverified: false,
            }
          }
        }
      }
      // 404 or non-snapshot response -> fall back to legacy multi-endpoint fetch below
    } catch {
      // Fallback to legacy multi-endpoint fetch (if network is down, /v1/control/projects will also fail cleanly)
    }

    const res = await fetchWithTimeout(
      `${baseUrl}/v1/control/projects`,
      { headers: authHeaders, redirect: 'error' },
      PORTFOLIO_MAIN_TIMEOUT_MS,
      fetchImpl,
    )
    if (!res.ok) {
      return {
        projects: [],
        wikiSitePages: [],
        graphsByProject: {},
        seoByProject: {},
        portfolioChecked: false,
        portfolioUnverified: true,
        error: `HTTP ${res.status}`,
      }
    }
    const rawText = await res.text()
    let json: {
      projects?: PortfolioProjectSummary[]
    } = {}
    if (rawText) {
      try {
        json = JSON.parse(rawText) as typeof json
      } catch {
        return {
          projects: [],
          wikiSitePages: [],
          graphsByProject: {},
          seoByProject: {},
          portfolioChecked: false,
          portfolioUnverified: true,
          error: 'INVALID_JSON',
        }
      }
    }
    const projects = Array.isArray(json.projects) ? json.projects : []

    const wikiPromise = fetchWikiSitePagesWithPagination(baseUrl, authHeaders, fetchImpl)

    const seoPromise = allSettledWithConcurrency(
      projects,
      concurrency,
      async (p) => {
        const pid = (p.project_id ?? p.id ?? '').trim()
        if (!pid) {
          return {
            pid: '',
            queries: [] as string[],
            competitors: [] as FleetTrackedCompetitor[],
            failed: false,
          }
        }
        const sRes = await fetchWithTimeout(
          `${baseUrl}/v1/projects/${encodeURIComponent(pid)}/environments/${envName}/seo?days=28`,
          { headers: authHeaders, redirect: 'error' },
          PORTFOLIO_SUBREQUEST_TIMEOUT_MS,
          fetchImpl,
        )
        if (!sRes.ok) {
          return {
            pid,
            queries: [] as string[],
            competitors: [] as FleetTrackedCompetitor[],
            failed: sRes.status >= 500 || sRes.status === 401 || sRes.status === 403,
            error: `HTTP ${sRes.status}`,
          }
        }
        const sText = await sRes.text()
        if (!sText) {
          return {
            pid,
            queries: [] as string[],
            competitors: [] as FleetTrackedCompetitor[],
            failed: false,
          }
        }
        let sJson: Record<string, unknown> = {}
        try {
          sJson = JSON.parse(sText) as Record<string, unknown>
        } catch {
          return {
            pid,
            queries: [] as string[],
            competitors: [] as FleetTrackedCompetitor[],
            failed: true,
            error: 'INVALID_JSON',
          }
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
        return { pid, queries, competitors, failed: false }
      },
    )

    const [graphSettled, wikiOutcome, seoSettled] = await Promise.all([
      allSettledWithConcurrency(
        projects,
        concurrency,
        async (p) => {
          const pid = (p.project_id ?? p.id ?? '').trim()
          if (!pid) return { pid: '', nodes: [] as Array<Record<string, unknown>>, failed: false }
          const graphPaths = [
            `${baseUrl}/v1/projects/${encodeURIComponent(pid)}/environments/${envName}/graphs/latest`,
            `${baseUrl}/v1/projects/${encodeURIComponent(pid)}/environments/${envName}/graph`,
          ]
          let sawServerFailure = false
          let lastErr: string | undefined
          for (const gUrl of graphPaths) {
            const gRes = await fetchWithTimeout(
              gUrl,
              { headers: authHeaders, redirect: 'error' },
              PORTFOLIO_SUBREQUEST_TIMEOUT_MS,
              fetchImpl,
            )
            if (!gRes.ok) {
              if (gRes.status >= 500 || gRes.status === 401 || gRes.status === 403) {
                sawServerFailure = true
                lastErr = `HTTP ${gRes.status}`
              }
              continue
            }
            const gText = await gRes.text()
            let gJson: {
              nodes?: Array<Record<string, unknown>>
              graph?: { nodes?: Array<Record<string, unknown>> }
            } = {}
            if (gText) {
              try {
                gJson = JSON.parse(gText) as typeof gJson
              } catch {
                sawServerFailure = true
                lastErr = 'INVALID_JSON'
                continue
              }
            }
            const nodes = Array.isArray(gJson.nodes)
              ? gJson.nodes
              : Array.isArray(gJson.graph?.nodes)
                ? gJson.graph.nodes
                : []
            return { pid, nodes, failed: false }
          }
          return {
            pid,
            nodes: [] as Array<Record<string, unknown>>,
            failed: sawServerFailure,
            ...(lastErr ? { error: lastErr } : {}),
          }
        },
      ),
      wikiPromise,
      seoPromise,
    ])

    const graphsByProject: Record<string, Array<Record<string, unknown>>> = {}
    let graphAttempted = 0
    let graphFailed = 0
    const subErrors: string[] = []
    for (const outcome of graphSettled) {
      graphAttempted++
      if (outcome.status === 'fulfilled') {
        if (outcome.value.pid) {
          graphsByProject[outcome.value.pid] = outcome.value.nodes
        }
        if (outcome.value.failed) {
          graphFailed++
          if (outcome.value.error) subErrors.push(`graph:${outcome.value.error}`)
        }
      } else {
        graphFailed++
        subErrors.push(`graph:${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`)
      }
    }

    const seoByProject: Record<string, PortfolioSeoProjectSnapshot> = {}
    let seoAttempted = 0
    let seoFailed = 0
    for (const outcome of seoSettled) {
      seoAttempted++
      if (outcome.status === 'fulfilled') {
        if (outcome.value.pid) {
          seoByProject[outcome.value.pid] = {
            queries: outcome.value.queries,
            competitors: outcome.value.competitors,
          }
        }
        if (outcome.value.failed) {
          seoFailed++
          if (outcome.value.error) subErrors.push(`seo:${outcome.value.error}`)
        }
      } else {
        seoFailed++
        subErrors.push(`seo:${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`)
      }
    }

    const wikiSitePages = wikiOutcome.pages
    if (wikiOutcome.failed) {
      subErrors.push(`wiki:${wikiOutcome.error ?? 'failed'}`)
    }

    // If projects exist but all sub-channels (AppGraph + SEO + Wiki) failed massively, mark unverified
    const allGraphsFailed = graphAttempted > 0 && graphFailed === graphAttempted
    const allSeoFailed = seoAttempted > 0 && seoFailed === seoAttempted
    const subRequestsMassivelyFailed =
      projects.length > 0 && allGraphsFailed && allSeoFailed && wikiOutcome.failed

    return {
      projects,
      wikiSitePages,
      graphsByProject,
      seoByProject,
      portfolioChecked: true,
      portfolioUnverified: subRequestsMassivelyFailed,
      ...(subRequestsMassivelyFailed
        ? {
            error: `subrequests_failed (${Array.from(new Set(subErrors)).slice(0, 4).join('; ')})`,
          }
        : {}),
    }
  } catch (err) {
    return {
      projects: [],
      wikiSitePages: [],
      graphsByProject: {},
      seoByProject: {},
      portfolioChecked: false,
      portfolioUnverified: true,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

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
    remoteSnapshot?: PortfolioRemoteSnapshot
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
  zero_revenue_prod_sites_count?: number
}> {
  const snapshot = opts?.remoteSnapshot ?? (await fetchPortfolioRemoteSnapshot(fetchImpl, opts))
  if (!snapshot.portfolioChecked) {
    return {
      checked: false,
      ...(snapshot.portfolioUnverified ? { portfolio_unverified: true } : {}),
      ...(snapshot.error ? { error: snapshot.error } : {}),
      existing_count: 0,
      conflicts: [],
      soft_conflicts: [],
    }
  }

  const projects = snapshot.projects
  const wikiPages = snapshot.wikiSitePages
  const graphsByProject = snapshot.graphsByProject
  const seoByProject = snapshot.seoByProject

  const seedSlug = unboundedHyphenSlug(seed)
  const rawTokens = seedSlug.split('-').filter(Boolean)
  const meaningfulTokens = rawTokens.filter((t) => isMeaningfulCollisionToken(t))
  const seedCoreSlug = meaningfulTokens.join('-')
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

  const orderedPids: string[] = []
  const seenPids = new Set<string>()
  for (const p of projects) {
    const pid = p.project_id ?? p.id ?? p.name ?? ''
    const trimmedPid = (p.project_id ?? p.id ?? '').trim()
    if (trimmedPid && !seenPids.has(trimmedPid)) {
      seenPids.add(trimmedPid)
      orderedPids.push(trimmedPid)
    }
    const domainStem = stripDomainTlds(p.domain)
    const projectRawText = `${pid} ${p.name ?? ''} ${domainStem}`.toLowerCase()
    const projectTokenList = projectRawText.split(/[^a-z0-9]+/).filter(Boolean)
    const projectTokenSet = new Set(projectTokenList)
    const projectCoreTokensSet = new Set(
      projectTokenList.filter((t) => isMeaningfulCollisionToken(t)),
    )
    const projectFieldSlugs = new Set<string>()
    const projectFieldCoreSlugs = new Set<string>()
    for (const field of [pid, p.name ?? '', domainStem]) {
      const fieldSlug = unboundedHyphenSlug(field)
      if (!fieldSlug) continue
      projectFieldSlugs.add(fieldSlug)
      const fieldMeaningful = fieldSlug
        .split('-')
        .filter((t) => t && isMeaningfulCollisionToken(t))
      if (fieldMeaningful.length > 0) {
        projectFieldCoreSlugs.add(fieldMeaningful.join('-'))
      }
    }

    const projectHits = meaningfulTokens.filter((t) => projectTokenSet.has(t)).length
    const exactSeedMatch =
      seedSlug.length >= 6 &&
      meaningfulTokens.length > 0 &&
      (projectFieldSlugs.has(seedSlug) ||
        projectTokenSet.has(seedSlug.replace(/-/g, '')) ||
        Array.from(projectFieldSlugs).some((fs) => slugContainsOnWordBoundary(fs, seedSlug)))
    const exactProjectSlugMatch = Boolean(seedSlug) && projectFieldSlugs.has(seedSlug)
    const singleConceptProjectMatch =
      seedCoreSlug.length > 0 &&
      (projectFieldCoreSlugs.has(seedCoreSlug) ||
        (meaningfulTokens.length === 1 && projectCoreTokensSet.has(seedCoreSlug)))
    if (exactSeedMatch || exactProjectSlugMatch || singleConceptProjectMatch || projectHits >= 2) {
      addConflict(`${pid} (${p.domain ?? '-'})`)
    }
  }

  for (const extraPid of [...Object.keys(graphsByProject), ...Object.keys(seoByProject)]) {
    if (extraPid && !seenPids.has(extraPid)) {
      seenPids.add(extraPid)
      orderedPids.push(extraPid)
    }
  }

  let routesChecked = 0
  for (const pid of orderedPids) {
    const nodes = graphsByProject[pid]
    if (!Array.isArray(nodes)) continue
    const projectMatches: Array<{ route: string; score: number }> = []

    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue
      const route = extractRouteFromGraphNode(node)
      if (!route) continue
      routesChecked++

      const normalizedRouteForSlug = route.replace(/^\/(?:[a-z]{2}\/)?(?:tools|games)(?=\/)/i, '')
      const routeSlug = unboundedHyphenSlug(normalizedRouteForSlug)
      if (!routeSlug) continue
      const routeRawTokens = routeSlug.split('-').filter(Boolean)
      const routeMeaningfulTokens = routeRawTokens.filter((t) => isMeaningfulCollisionToken(t))
      const routeMeaningfulSet = new Set(routeMeaningfulTokens)
      const routeCoreSlug = routeMeaningfulTokens.join('-')

      let matchScore = 0
      if (seedSlug && routeSlug === seedSlug) {
        matchScore = 100
      } else if (seedCoreSlug && routeCoreSlug && seedCoreSlug === routeCoreSlug) {
        matchScore = 90
      } else if (
        seedSlug.length >= 6 &&
        routeSlug.length >= 6 &&
        meaningfulTokens.length >= 2 &&
        routeMeaningfulTokens.length > 0 &&
        (slugContainsOnWordBoundary(routeSlug, seedSlug) ||
          slugContainsOnWordBoundary(seedSlug, routeSlug))
      ) {
        matchScore = 80
      } else if (meaningfulTokens.length > 0 && routeMeaningfulTokens.length > 0) {
        const matchedRouteTokens = meaningfulTokens.filter((t) => routeMeaningfulSet.has(t))
        const hitCount = matchedRouteTokens.length
        const isStrongSingleToken = (tok: string): boolean =>
          tok.length >= 6 || SHORT_COLLISION_DOMAIN_TERMS.has(tok)
        const coversSingleConceptRoute =
          routeMeaningfulTokens.length === 1 &&
          hitCount === 1 &&
          isStrongSingleToken(matchedRouteTokens[0]!)
        const coversSingleConceptSeed =
          meaningfulTokens.length === 1 &&
          hitCount === 1 &&
          isStrongSingleToken(matchedRouteTokens[0]!)
        if (hitCount >= 2 || coversSingleConceptRoute || coversSingleConceptSeed) {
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

  // 1. Wiki site/* semantic & summary soft-conflict detection
  for (const page of wikiPages) {
    const slug = (page.slug ?? '').trim()
    if (!slug) continue
    const site = slug.replace(/^site\//, '')
    const wikiText = `${page.summary ?? ''}\n${page.markdown ?? ''}`
    const frontmatterKeywords = extractWikiFrontmatterKeywords(page.markdown ?? '')
    const rawBacktickPhrases = extractWikiBacktickPhrases(wikiText)
    const backtickPhrases: string[] = []
    const backtickLowerSet = new Set<string>()
    for (const phrase of [...frontmatterKeywords, ...rawBacktickPhrases]) {
      const key = phrase.toLowerCase()
      if (!backtickLowerSet.has(key)) {
        backtickLowerSet.add(key)
        backtickPhrases.push(phrase)
      }
    }
    const structuredPhrases = extractWikiStructuredPhrases(wikiText).filter(
      (p) => !backtickLowerSet.has(p.toLowerCase()),
    )
    const semanticTerms: string[] = []
    const seenSemanticTerms = new Set<string>()
    const semanticShared = new Set<string>()
    let semanticTopScore = 0
    const backtickSummaryTerms: string[] = []
    const seenBacktickSummaryTerms = new Set<string>()
    const backtickSummaryShared = new Set<string>()

    const addSemanticTerm = (term: string) => {
      const key = term.toLowerCase()
      if (!seenSemanticTerms.has(key)) {
        seenSemanticTerms.add(key)
        semanticTerms.push(term)
      }
    }

    const addBacktickSummaryTerm = (term: string) => {
      const key = term.toLowerCase()
      if (!seenBacktickSummaryTerms.has(key)) {
        seenBacktickSummaryTerms.add(key)
        backtickSummaryTerms.push(term)
      }
    }

    for (const phrase of backtickPhrases) {
      const phraseSlug = unboundedHyphenSlug(phrase)
      if (!phraseSlug) continue
      const phrasePairs = extractMeaningfulSoftTokenPairs(phrase)
      if (phrasePairs.length < 2) continue
      const phraseNormSet = new Set(phrasePairs.map((p) => p.norm))
      const shared = seedSoftPairs.filter((p) => phraseNormSet.has(p.norm)).map((p) => p.raw)

      if (phraseSlug === seedSlug) {
        addSemanticTerm(phrase)
        for (const s of shared) semanticShared.add(s)
        semanticTopScore = Math.max(semanticTopScore, 95)
      } else if (shared.length >= 2) {
        addSemanticTerm(phrase)
        for (const s of shared) semanticShared.add(s)
        semanticTopScore = Math.max(semanticTopScore, Math.min(90, 50 + shared.length * 15))
      } else if (shared.length === 1 && seedSoftPairs.length >= 2 && shared[0]!.length >= 6) {
        addBacktickSummaryTerm(phrase)
        backtickSummaryShared.add(shared[0]!)
      }
    }

    for (const phrase of structuredPhrases) {
      const phraseSlug = unboundedHyphenSlug(phrase)
      if (!phraseSlug) continue
      const phrasePairs = extractMeaningfulSoftTokenPairs(phrase)
      const phraseNormSet = new Set(phrasePairs.map((p) => p.norm))
      const shared = seedSoftPairs.filter((p) => phraseNormSet.has(p.norm)).map((p) => p.raw)

      if (phraseSlug === seedSlug) {
        addSemanticTerm(phrase)
        for (const s of shared) semanticShared.add(s)
        semanticTopScore = Math.max(semanticTopScore, 95)
      } else if (shared.length >= 2) {
        addSemanticTerm(phrase)
        for (const s of shared) semanticShared.add(s)
        semanticTopScore = Math.max(semanticTopScore, Math.min(90, 50 + shared.length * 15))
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
    } else if (backtickSummaryTerms.length > 0) {
      const terms = backtickSummaryTerms.slice(0, 5)
      const sharedArr = Array.from(backtickSummaryShared)
      softConflicts.push({
        site,
        source: 'wiki_site',
        match_type: 'wiki_summary',
        matched_terms: terms,
        shared_tokens: sharedArr,
        overlap_score: Math.min(68, 55 + Math.max(0, sharedArr.length - 1) * 6),
        source_ref: `wiki:${slug}`,
        reason: `Wiki ${slug} mentions related multi-word phrase(s) (${terms.slice(0, 3).join(', ')}) sharing token(s) [${sharedArr.join(', ')}].`,
      })
    }

    if (semanticTerms.length === 0 && backtickSummaryTerms.length === 0 && seedSoftPairs.length >= 2) {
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
          overlap_score: Math.min(68, 55 + Math.max(0, shared.length - 2) * 6),
          source_ref: `wiki:${slug}`,
          reason: `Wiki ${slug} summary overlaps with seed core tokens [${shared.join(', ')}].`,
        })
      }
    }
  }

  // 2. Console fleet tracked keywords & competitors soft-conflict detection
  let trackedKeywordsChecked = 0
  const trackedCompetitors: FleetTrackedCompetitor[] = []
  for (const pid of orderedPids) {
    const seoSnap = seoByProject[pid]
    if (!seoSnap) continue
    const { queries, competitors } = seoSnap
    trackedKeywordsChecked += queries.length
    trackedCompetitors.push(...competitors)

    const matchedQueries: string[] = []
    const sharedQueryTokens = new Set<string>()
    let topQueryScore = 0

    for (const q of queries) {
      const qSlug = unboundedHyphenSlug(q)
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
      const domainRoot = extractRegistrableDomainRoot(comp.domain)
      const domainRootSlug = unboundedHyphenSlug(domainRoot)
      const nameSlug = unboundedHyphenSlug(comp.name)
      const nameNorm = normalizeSoftToken(comp.name)
      const rootNorm = normalizeSoftToken(domainRoot)
      const domainRootIsGeneric =
        !domainRoot ||
        domainRoot.length < 5 ||
        GENERIC_COLLISION_SEED_STOPWORDS.has(domainRoot) ||
        SOFT_CONFLICT_EXTRA_STOPWORDS.has(domainRoot)
      const nameIsGeneric =
        !nameNorm ||
        nameNorm.length < 5 ||
        GENERIC_COLLISION_SEED_STOPWORDS.has(nameNorm) ||
        SOFT_CONFLICT_EXTRA_STOPWORDS.has(nameNorm)
      const hit =
        (!domainRootIsGeneric &&
          (seedSoftNormSet.has(rootNorm) || slugContainsOnWordBoundary(seedSlug, domainRootSlug))) ||
        (!nameIsGeneric &&
          (seedSoftNormSet.has(nameNorm) ||
            (nameSlug.length >= 5 && slugContainsOnWordBoundary(seedSlug, nameSlug))))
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
    ...(snapshot.portfolioUnverified ? { portfolio_unverified: true } : {}),
    ...(snapshot.error ? { error: snapshot.error } : {}),
    existing_count: projects.length,
    routes_checked: routesChecked,
    wiki_sites_checked: wikiPages.length,
    tracked_keywords_checked: trackedKeywordsChecked,
    conflicts,
    soft_conflicts: softConflicts,
    tracked_competitors: trackedCompetitors,
    ...(snapshot.zeroRevenueProdSitesCount !== undefined
      ? { zero_revenue_prod_sites_count: snapshot.zeroRevenueProdSitesCount }
      : {}),
  }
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

const TRADEMARK_NEGATIVE_EXCLUSIONS: Record<string, ReadonlyArray<RegExp>> = {
  uno: [/(?:^|-)arduino-uno(?=-|$)/g, /(?:^|-)numero-uno(?=-|$)/g],
  jeopardy: [/(?:^|-)(?:double|in)-jeopardy(?=-|$)/g],
  monopoly: [
    /(?:^|-)(?:antitrust|natural|government|state|market|economic|legal|regulatory)-monopoly(?=-|$)/g,
    /(?:^|-)monopoly-(?:power|law|regulation|antitrust|economics|pricing|market)(?=-|$)/g,
  ],
}

const TRADEMARK_NON_BRAND_INFLECTIONS = new Set([
  'monopolies',
  'monopolize',
  'monopolizes',
  'monopolized',
  'monopolizing',
  'monopolist',
  'monopolists',
  'monopolistic',
  'jeopardize',
  'jeopardizes',
  'jeopardized',
  'jeopardizing',
])

const TRADEMARK_STRICT_BRAND_COMPOUNDS = new Set([
  'wordle',
  'roblox',
  'yahtzee',
  'scrabble',
  'gta6',
])

function stripTrademarkExclusions(normalizedSlug: string, term: string): string {
  const exclusions = TRADEMARK_NEGATIVE_EXCLUSIONS[term]
  if (!exclusions || exclusions.length === 0) return normalizedSlug
  let result = normalizedSlug
  for (const re of exclusions) {
    re.lastIndex = 0
    result = result.replace(re, '-')
  }
  return result.replace(/-+/g, '-').replace(/^-+|-+$/g, '')
}

export function checkTrademarks(text: string): Array<{ term: string; reason: string }> {
  const normalized = unboundedHyphenSlug(text)
  if (!normalized) return []
  const hits: Array<{ term: string; reason: string }> = []
  for (const rule of TRADEMARK_REDLINES) {
    const sanitized = stripTrademarkExclusions(normalized, rule.term)
    if (!sanitized) continue
    const tokens = sanitized.split('-').filter(Boolean)
    const tokenSet = new Set(tokens)

    if (rule.term.includes('-')) {
      const compactTerm = rule.term.replace(/-/g, '')
      if (
        slugContainsOnWordBoundary(sanitized, rule.term) ||
        slugContainsOnWordBoundary(sanitized, compactTerm)
      ) {
        hits.push(rule)
      }
      continue
    }

    if (tokenSet.has(rule.term) || sanitized === rule.term) {
      hits.push(rule)
      continue
    }

    // Split alpha+digit forms (e.g. "gta6" matches "gta 6" / "gta-6")
    const alphaNumMatch = /^([a-z]+)(\d+)$/.exec(rule.term)
    if (alphaNumMatch) {
      const hyphenatedVariant = `${alphaNumMatch[1]}-${alphaNumMatch[2]}`
      if (slugContainsOnWordBoundary(sanitized, hyphenatedVariant)) {
        hits.push(rule)
        continue
      }
    }

    // Compound brand tokens (e.g. "wordlesolver", "robloxstudio") without catching short generic "uno"
    if (TRADEMARK_STRICT_BRAND_COMPOUNDS.has(rule.term)) {
      if (tokens.some((tok) => tok.startsWith(rule.term) || tok.endsWith(rule.term))) {
        hits.push(rule)
        continue
      }
    } else if (rule.term.length >= 6) {
      if (
        tokens.some(
          (tok) =>
            !TRADEMARK_NON_BRAND_INFLECTIONS.has(tok) &&
            (tok.startsWith(rule.term) || tok.endsWith(rule.term)),
        )
      ) {
        hits.push(rule)
      }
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

  const addSlugVariants = (raw: string) => {
    const clean = hyphenSlug(raw)
    if (!clean) return
    const base = clean.replace(/-solver$/, '')
    slugs.add(clean)
    if (base) {
      slugs.add(base)
      slugs.add(`${base}-solver`)
    }
  }

  const gamesJson = resolve(excludeDir, 'content', 'games.json')
  if (existsSync(gamesJson)) {
    try {
      const parsed = JSON.parse(readFileSync(gamesJson, 'utf8')) as {
        games?: Array<{ slug?: string; solverSlug?: string }>
      }
      for (const g of parsed.games ?? []) {
        if (g.slug) addSlugVariants(g.slug)
        if (g.solverSlug) addSlugVariants(g.solverSlug)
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
      addSlugVariants(clean)
    }
  }
  return slugs
}

export function evaluateNiches(input: {
  topic: string
  candidates?: string[]
  excludeDir?: string
  existingSlugs?: ReadonlySet<string>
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
  const existing = input.existingSlugs ?? collectExistingPortfolioSlugs(input.excludeDir)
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
    const baseSlug = slug.replace(/-solver$/, '')
    const trademarkHits = checkTrademarks(raw)
    const overlapsPortfolio =
      existing.has(slug) ||
      existing.has(`${slug}-solver`) ||
      (Boolean(baseSlug) && existing.has(baseSlug))
    const solverToGameFit = puzzleHints.test(`${input.topic} ${raw}`)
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
      trademarkHits.length > 0 ? 'blocked' : overlapsPortfolio ? 'caution' : 'recommended'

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
