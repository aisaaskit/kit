import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  controlApiPath,
  EXIT_CODES,
  projectApiPath,
  type CommandSpec,
  type TargetEnv,
} from '@aisaaskit/contracts'
import { getArrayFlag, getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { getLinkedApp } from '../../../core/app-links.js'
import { authRequiredError } from '../../../core/auth-required.js'
import { CLI_VERSION } from '../../../core/constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../../../core/context-store.js'
import { CliExecutionError, okResult } from '../../../core/envelope.js'
import type { CommandContext, CommandRegistry } from '../../../core/registry.js'
import { parseYaml } from '../../../core/yaml.js'
import {
  assertSafePublicHttpUrl,
  decodeHtmlEntities,
  fetchSafePublicUrl,
  resolveControlPlaneCredentials,
  runPainMining,
  tokenizeSeedForPain,
  type FetchLike,
  type PainSignal,
} from '../../discover/index.js'
import { compileAppGraph } from '../../project/graph.js'
import {
  handlePromoteMcpRegistryCommand,
  PROMOTE_MCP_REGISTRY_SPEC,
} from '../mcp-registry.js'
import { createConsoleAuthHttpError } from '../../../core/console-client.js'

export type { PromoteSiteType, PromoteAppContext } from '../types.js'
import type { PromoteSiteType, PromoteAppContext } from '../types.js'

import {
  buildTrackedUrl,
  INTENT_POSITIVE_PATTERNS,
  resolvePromoteAppContext,
  slugifyCampaign,
  smartTrimCopy,
  stripTrailingPeriod,
} from './kit.js'

export type RadarCandidateKind = 'thread' | 'repository' | 'awesome_list'
export type RadarActionType = 'community_reply' | 'pr_submission' | 'competitor_research'
export type RadarPostType =
  | 'question'
  | 'switching_intent'
  | 'pain_report'
  | 'awesome_list'
  | 'self_promo'
  | 'discussion'

export interface RadarOpportunity {
  source: PainSignal['source']
  candidate_kind: RadarCandidateKind
  action_type: RadarActionType
  post_type?: RadarPostType
  title: string
  url: string
  score: number
  comments: number
  created_at?: string
  age_days: number | null
  intent_score: number
  relevance_score?: number
  matched_signals: string[]
  tracked_landing_url: string
  reply_draft: string
  asset_id?: string
  placement?: string
  lead_id?: string
  approval_required: 'A4_HUMAN'
}

const SELF_PROMO_TITLE_RE =
  /^(?:\[[^\]]+\]\s*)?(?:show\s+hn\b|launch\s+hn\b|i\s+(?:built|made|created|launched)\b|we\s+(?:built|made|created|launched)\b|introducing\b|announcing\b|check\s+out\s+(?:my|our)\b|my\s+new\s+(?:app|tool|saas|project|extension)\b|\[self[- ]?promo\])/i

const PRE_2024_CUTOFF_MS = Date.parse('2024-01-01T00:00:00.000Z')

export function classifyRadarPostType(input: {
  title: string
  candidate_kind?: RadarCandidateKind
}): RadarPostType {
  if (input.candidate_kind === 'awesome_list') return 'awesome_list'
  const title = (input.title ?? '').trim()
  if (SELF_PROMO_TITLE_RE.test(title)) return 'self_promo'
  if (/\b(alternative|alternatives|replace|replacement|instead of|vs\.?)\b/i.test(title)) {
    return 'switching_intent'
  }
  if (/\?|\b(looking for|searching for|anyone know|recommend|how do i|how to|is there a tool)\b/i.test(title)) {
    return 'question'
  }
  if (/\b(frustrated|annoying|broken|manual reconciliation|every monday|handover|too expensive|paywall)\b/i.test(title)) {
    return 'pain_report'
  }
  return 'discussion'
}

export function isPre2024Timestamp(createdAt?: string): boolean {
  if (!createdAt) return false
  const ts = Date.parse(createdAt)
  return Number.isFinite(ts) && ts < PRE_2024_CUTOFF_MS
}

export interface RadarCompetitorRepo {
  source: 'github'
  candidate_kind: 'repository'
  repo_slug: string
  title: string
  url: string
  stars: number
  open_issues: number
  created_at?: string
  relevance_score: number
  reason: 'standalone_competitor_repo'
}

export interface RadarFilteredCandidate {
  source: PainSignal['source']
  title: string
  url: string
  relevance_score: 0
  reason: 'zero_query_relevance'
}

export interface RadarSourceQueryStatus {
  query: string
  status: 'ok' | 'degraded'
  count: number
  error?: string
}

export interface RadarSourceStatusDetail {
  status: 'ok' | 'partial' | 'degraded'
  count: number
  matched_count: number
  queries_succeeded: number
  queries_failed: number
  degraded: boolean
  errors: string[]
  per_query: RadarSourceQueryStatus[]
}

const RADAR_INTENT_STOPWORDS = new Set([
  'alternative',
  'alternatives',
  'replace',
  'replacement',
  'instead',
  'vs',
  'versus',
  'compare',
  'comparison',
  'review',
  'reviews',
  'pricing',
  'cost',
  'cheap',
  'cheaper',
])

const RADAR_AMBIGUOUS_SINGLE_TOKENS = new Set([
  'google',
  'apple',
  'meta',
  'amazon',
  'microsoft',
  'feed',
  'feeds',
  'product',
  'products',
  'store',
  'stores',
  'shop',
  'data',
  'code',
  'api',
  'web',
  'app',
  'site',
  'tool',
  'file',
  'page',
  'link',
  'text',
  'list',
  'search',
  'query',
  'price',
  'order',
  'user',
  'account',
  'report',
  'model',
  'agent',
  'chat',
])

export function stripSurroundingQuotes(raw: string): string {
  let s = raw.trim()
  for (let i = 0; i < 4; i++) {
    const before = s
    if (
      (s.startsWith('\\"') && s.endsWith('\\"') && s.length >= 4) ||
      (s.startsWith("\\'") && s.endsWith("\\'") && s.length >= 4)
    ) {
      s = s.slice(2, -2).trim()
    } else if (
      (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
      (s.startsWith("'") && s.endsWith("'") && s.length >= 2) ||
      (s.startsWith('“') && s.endsWith('”') && s.length >= 2) ||
      (s.startsWith('‘') && s.endsWith('’') && s.length >= 2)
    ) {
      s = s.slice(1, -1).trim()
    } else {
      // Strip stray unbalanced boundary quotes left behind by naive whitespace-splitting
      s = s.replace(/^(?:\\?["“”]|\\?')+/, '').replace(/(?:\\?["“”]|\\?')+$/, '').trim()
    }
    if (s === before) break
  }
  return s
}

export function parseRadarQueries(input: {
  query?: string | readonly string[]
  competitor?: string
  extraPositionals?: readonly string[]
  fallbackQuery?: string
}): string[] {
  const rawItems: string[] = []
  if (Array.isArray(input.query)) {
    for (const q of input.query) {
      if (typeof q === 'string' && q.trim()) rawItems.push(q.trim())
    }
  } else if (typeof input.query === 'string' && input.query.trim()) {
    rawItems.push(input.query.trim())
  }

  const extras = (input.extraPositionals ?? [])
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .map((p) => p.trim())
  if (extras.length > 0) {
    if (rawItems.length > 0) {
      rawItems[rawItems.length - 1] = `${rawItems[rawItems.length - 1]} ${extras.join(' ')}`
    } else {
      rawItems.push(extras.join(' '))
    }
  }

  const queries: string[] = []
  const seen = new Set<string>()
  const pushUnique = (candidate: string) => {
    const cleaned = stripSurroundingQuotes(candidate).replace(/\s+/g, ' ').trim()
    if (!cleaned) return
    const key = cleaned.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    queries.push(cleaned)
  }

  // Split ONLY on commas `,` (or repeated flags), NEVER on whitespace
  for (const item of rawItems) {
    const parts = item.split(',')
    for (const part of parts) {
      pushUnique(part)
    }
  }

  if (queries.length === 0 && input.fallbackQuery) {
    pushUnique(input.fallbackQuery)
  }

  if (typeof input.competitor === 'string' && input.competitor.trim()) {
    const comp = stripSurroundingQuotes(input.competitor).replace(/\s+/g, ' ').trim()
    if (comp) {
      pushUnique(`${comp} alternative`)
    }
  }

  return queries
}

function stemRadarToken(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`
  if (token.length > 3 && /(?:sh|ch|x|z|s)es$/.test(token)) return token.slice(0, -2)
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1)
  return token
}

function buildRadarTokenSet(text: string): Set<string> {
  const out = new Set<string>()
  for (const tok of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (tok.length < 2) continue
    out.add(tok)
    out.add(stemRadarToken(tok))
  }
  return out
}

function containsRadarPhrase(text: string, phrase: string): boolean {
  const clean = phrase.trim().toLowerCase()
  if (!clean) return false
  const parts = clean
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  if (parts.length === 0) return false
  return new RegExp(`(?:^|[^a-z0-9])${parts.join('[\\s\\-_/]+')}(?:$|[^a-z0-9])`, 'i').test(text)
}

export function evaluateRadarSignalRelevance(
  signal: PainSignal,
  queries: readonly string[],
): { relevant: boolean; matched_tokens: string[]; relevance_score: number } {
  const repoSlugFromUrl = /github\.com\/([^/]+\/[^/?#]+)/i.exec(signal.url ?? '')?.[1] ?? ''
  const titleText = (signal.title ?? '').toLowerCase()
  const combinedText = `${titleText} ${repoSlugFromUrl.toLowerCase()}`.trim()
  const combinedTokens = buildRadarTokenSet(combinedText)
  const slugTokens = buildRadarTokenSet(repoSlugFromUrl)

  const hasTok = (tok: string, set: Set<string>) => set.has(tok) || set.has(stemRadarToken(tok))

  let best: { relevant: boolean; matched_tokens: string[]; relevance_score: number } = {
    relevant: false,
    matched_tokens: [],
    relevance_score: 0,
  }

  const isAwesomeListCandidate =
    signal.source === 'github' && classifyRadarCandidate(signal).candidate_kind === 'awesome_list'

  for (const q of queries) {
    const { normalizedPhrase, rawTokens, meaningfulTokens } = tokenizeSeedForPain(q)
    const topicTokens = meaningfulTokens.filter((t) => !RADAR_INTENT_STOPWORDS.has(t))
    const activeTokens =
      topicTokens.length > 0 ? topicTokens : meaningfulTokens.length > 0 ? meaningfulTokens : rawTokens

    const matchedTopic = activeTokens.filter((t) => hasTok(t, combinedTokens))
    const matchedRaw = rawTokens.filter((t) => hasTok(t, combinedTokens))
    const specificMatchedTopic = matchedTopic.filter(
      (t) => t.length >= 4 && !RADAR_AMBIGUOUS_SINGLE_TOKENS.has(t),
    )
    const topicPhrase = activeTokens.join(' ')
    const fullPhraseMatch =
      (normalizedPhrase.length >= 4 && containsRadarPhrase(combinedText, normalizedPhrase)) ||
      (activeTokens.length >= 2 && containsRadarPhrase(combinedText, topicPhrase))

    let relevant = false
    if (activeTokens.length >= 2) {
      relevant =
        fullPhraseMatch ||
        matchedTopic.length >= 2 ||
        (isAwesomeListCandidate && specificMatchedTopic.length >= 1)
    } else if (activeTokens.length === 1) {
      const tok = activeTokens[0]
      if (!RADAR_AMBIGUOUS_SINGLE_TOKENS.has(tok)) {
        relevant = hasTok(tok, combinedTokens)
      } else if (signal.source === 'github') {
        relevant = hasTok(tok, slugTokens) || (rawTokens.length >= 2 && matchedRaw.length >= 2)
      } else {
        relevant = hasTok(tok, combinedTokens)
      }
    } else if (fullPhraseMatch) {
      relevant = true
    }

    const denom = Math.max(1, activeTokens.length)
    let score = Math.round((matchedTopic.length / denom) * 75)
    if (fullPhraseMatch) score += 25
    else if (rawTokens.length >= 2 && matchedRaw.length === rawTokens.length) score += 15
    score = Math.max(0, Math.min(100, score))

    if (
      (relevant && !best.relevant) ||
      (relevant === best.relevant && score > best.relevance_score)
    ) {
      best = {
        relevant,
        matched_tokens: matchedTopic,
        relevance_score: relevant ? Math.max(1, score) : score,
      }
    }
  }

  return best
}

function parsePainSourceStatus(raw: string): { status: 'ok' | 'degraded'; count: number; error?: string } {
  const okMatch = /^ok\s*\((\d+)\)/i.exec(raw.trim())
  if (okMatch) {
    return { status: 'ok', count: Number(okMatch[1]) }
  }
  const err = raw.replace(/^degraded:\s*/i, '').trim() || raw.trim() || 'source_unavailable'
  return { status: 'degraded', count: 0, error: err }
}

const RADAR_SOURCE_TIMEOUT_MS = 8000
const RADAR_REDDIT_TIMEOUT_MS = 8000

const CURATED_LIST_REPO_NAME_PATTERNS: readonly RegExp[] = [
  /^awesome(?:[-_.].*)?$/i,
  /[-_.]awesome$/i,
  /[-_.]resources?$/i,
  /^resources[-_.]/i,
  /[-_.]tools?[-_.]lists?$/i,
  /[-_.]lists?$/i,
  /[-_.]director(?:y|ies)$/i,
  /^director(?:y|ies)(?:[-_.].*)?$/i,
  /^curated[-_.]/i,
  /[-_.]curated$/i,
  /^best[-_.]/i,
]

const CURATED_LIST_TITLE_PATTERNS: readonly RegExp[] = [
  /\bawesome[-_\s]+list\b/i,
  /^\S+\s+[—-]\s+(?:a\s+)?curated\s+(?:list|collection|directory|resources?)\s+of\b/i,
]

const RADAR_AWESOME_QUERY_STOPWORDS = new Set([
  'to',
  'in',
  'of',
  'on',
  'at',
  'by',
  'or',
  'is',
  'as',
  'it',
  'an',
  'my',
  'we',
  'be',
  'do',
  'go',
  'no',
  'so',
  'up',
  'if',
  'the',
  'for',
  'and',
  'with',
  'from',
  'free',
  'best',
  'online',
  'how',
  'tool',
  'tools',
  'app',
  'apps',
  'site',
  'sites',
  'calculator',
  'calculators',
  'checker',
  'checkers',
  'validator',
  'validators',
  'generator',
  'generators',
  'converter',
  'converters',
  'analyzer',
  'analyzers',
  'software',
  'service',
  'platform',
  'guide',
  'guides',
])

export function getPromoteRadarUserAgent(): string {
  return `aisaaskit-cli/${CLI_VERSION} (promote-radar)`
}

export function classifyRadarCandidate(signal: Pick<PainSignal, 'source' | 'title' | 'url'>): {
  candidate_kind: RadarCandidateKind
  action_type: RadarActionType
  repo_slug?: string
} {
  const rawUrl = (signal.url ?? '').trim()
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl)
      const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
      if (host === 'github.com') {
        const segments = parsed.pathname.split('/').filter(Boolean)
        // Exact repository homepage: https://github.com/<owner>/<repo> (no /issues/, /discussions/, /pull/)
        if (segments.length === 2) {
          const repoSlug = `${segments[0]}/${segments[1]}`
          const repoName = segments[1].toLowerCase()
          const isCuratedList =
            CURATED_LIST_REPO_NAME_PATTERNS.some((re) => re.test(repoName)) ||
            CURATED_LIST_TITLE_PATTERNS.some((re) => re.test(signal.title ?? ''))
          return {
            candidate_kind: isCuratedList ? 'awesome_list' : 'repository',
            action_type: isCuratedList ? 'pr_submission' : 'competitor_research',
            repo_slug: repoSlug,
          }
        }
      }
    } catch {
      // fall through to thread
    }
  }
  return {
    candidate_kind: 'thread',
    action_type: 'community_reply',
  }
}

function buildAwesomeListQuery(query: string): string | null {
  const cleaned = query.trim().toLowerCase()
  if (!cleaned) return null
  if (/^awesome\b/.test(cleaned)) return cleaned
  const tokens = (cleaned.match(/[a-z0-9]+/g) ?? []).filter(
    (t) =>
      t.length >= 2 &&
      !RADAR_INTENT_STOPWORDS.has(t) &&
      !RADAR_AWESOME_QUERY_STOPWORDS.has(t),
  )
  const unique = Array.from(new Set(tokens)).slice(0, 4)
  if (unique.length === 0) return null
  return `awesome ${unique.join(' ')}`
}

async function searchAwesomeListRepos(
  query: string,
  opts: { limit: number; timeoutMs?: number; fetchImpl?: FetchLike },
): Promise<{ ok: true; signals: PainSignal[] } | { ok: false; error: string }> {
  const awesomeQuery = buildAwesomeListQuery(query)
  if (!awesomeQuery) return { ok: true, signals: [] }
  const fetchImpl = opts.fetchImpl ?? fetch
  const perPage = Math.max(1, Math.min(10, opts.limit))
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(awesomeQuery)}+in:name,description&sort=stars&per_page=${perPage}`
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': getPromoteRadarUserAgent(),
  }
  if (!opts.fetchImpl) {
    const ghToken = (process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN)?.trim()
    if (ghToken) headers.authorization = `Bearer ${ghToken}`
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? RADAR_SOURCE_TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, { headers, signal: controller.signal })
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
    const json = (await res.json()) as { items?: Array<Record<string, unknown>> }
    const items = Array.isArray(json.items) ? json.items : []
    const signals: PainSignal[] = []
    for (const item of items) {
      if (typeof item.full_name !== 'string' || !item.full_name.trim()) continue
      const htmlUrl = typeof item.html_url === 'string' ? item.html_url.trim() : ''
      if (!htmlUrl) continue
      const description = typeof item.description === 'string' ? item.description.trim() : ''
      const title = `${item.full_name.trim()}${description ? ` — ${description}` : ''}`
      const classified = classifyRadarCandidate({ source: 'github', title, url: htmlUrl })
      if (classified.candidate_kind !== 'awesome_list') continue
      signals.push({
        source: 'github',
        title,
        score: Number(item.stargazers_count ?? 0),
        comments: Number(item.open_issues_count ?? 0),
        url: htmlUrl,
        created_at: typeof item.updated_at === 'string' ? item.updated_at : undefined,
      })
    }
    return { ok: true, signals }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

function parseRedditRadarPayload(json: unknown): PainSignal[] {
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

function formatRedditDegradedReason(rawErrors: readonly string[]): string {
  const unique = Array.from(new Set(rawErrors.filter(Boolean)))
  const joined = unique.join(' | ').toLowerCase()
  const isTimeout = /abort|timeout|timed out|etimedout/i.test(joined)
  const isRateLimited = /\b429\b|rate.?limit/i.test(joined)
  const isAuthOrBlocked = /\b401\b|\b403\b|forbidden|unauthorized|blocked/i.test(joined)

  if (isTimeout && (isRateLimited || isAuthOrBlocked)) {
    return 'timeout_or_rate_limited (www.reddit.com + old.reddit.com); optional REDDIT_ACCESS_TOKEN or --sources github,hn'
  }
  if (isTimeout) {
    return 'timeout_or_rate_limited (www.reddit.com + old.reddit.com timed out); optional REDDIT_ACCESS_TOKEN or --sources github,hn'
  }
  if (isRateLimited) {
    return 'timeout_or_rate_limited (HTTP 429 on www.reddit.com + old.reddit.com); optional REDDIT_ACCESS_TOKEN or --sources github,hn'
  }
  if (isAuthOrBlocked) {
    return 'auth_required_or_blocked (HTTP 403 on www.reddit.com + old.reddit.com); set REDDIT_ACCESS_TOKEN or use --sources github,hn'
  }
  const detail = unique.length > 0 ? unique.join('; ') : 'request_failed'
  return `unavailable (${detail}); optional REDDIT_ACCESS_TOKEN or --sources github,hn`
}

export async function searchRedditRadarThreads(
  query: string,
  opts: {
    limit: number
    timeoutMs?: number
    fetchImpl?: FetchLike
    accessToken?: string
  },
): Promise<
  | { ok: true; signals: PainSignal[]; endpoint: string }
  | { ok: false; error: string; attempts: string[] }
> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const limit = Math.max(1, Math.min(20, opts.limit))
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.max(1, Math.round(opts.timeoutMs))
      : RADAR_REDDIT_TIMEOUT_MS
  const userAgent = getPromoteRadarUserAgent()
  const token =
    opts.accessToken?.trim() ||
    (!opts.fetchImpl ? process.env.REDDIT_ACCESS_TOKEN?.trim() : undefined)

  const endpoints: Array<{ label: string; url: string; headers: Record<string, string> }> = []
  if (token) {
    endpoints.push({
      label: 'oauth.reddit.com',
      url: `https://oauth.reddit.com/search?q=${encodeURIComponent(query)}&sort=top&t=year&limit=${limit}&raw_json=1`,
      headers: {
        accept: 'application/json',
        'user-agent': userAgent,
        authorization: `Bearer ${token}`,
      },
    })
  }
  endpoints.push(
    {
      label: 'www.reddit.com',
      url: `https://www.reddit.com/search.json?q=${encodeURIComponent(query)}&sort=top&t=year&limit=${limit}&raw_json=1`,
      headers: {
        accept: 'application/json',
        'user-agent': userAgent,
      },
    },
    {
      label: 'old.reddit.com',
      url: `https://old.reddit.com/search.json?q=${encodeURIComponent(query)}&sort=top&t=year&limit=${limit}&raw_json=1`,
      headers: {
        accept: 'application/json',
        'user-agent': userAgent,
      },
    },
  )

  const errors: string[] = []
  const attempts: string[] = []
  let hadOkEmpty = false
  let hadBlockedOrRateLimited = false
  let lastOkEndpoint = ''

  const fetchEndpoint = async (ep: { label: string; url: string; headers: Record<string, string> }) => {
    attempts.push(ep.label)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetchImpl(ep.url, { headers: ep.headers, signal: controller.signal })
      if (!res.ok) {
        if (res.status === 403 || res.status === 429) {
          hadBlockedOrRateLimited = true
        }
        errors.push(`${ep.label}: HTTP ${res.status}`)
        return null
      }
      const json = (await res.json()) as unknown
      return parseRedditRadarPayload(json).slice(0, limit)
    } catch (err) {
      const isAbort =
        (err instanceof Error && err.name === 'AbortError') ||
        /aborted|timeout/i.test(err instanceof Error ? err.message : String(err))
      errors.push(
        `${ep.label}: ${isAbort ? 'timeout' : err instanceof Error ? err.message : String(err)}`,
      )
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  for (const ep of endpoints) {
    const parsed = await fetchEndpoint(ep)
    if (parsed === null) continue
    if (parsed.length > 0) {
      return { ok: true, signals: parsed, endpoint: ep.label }
    }
    hadOkEmpty = true
    lastOkEndpoint = ep.label
  }

  // Fall back to PullPush archive when Reddit returned 200 empty OR blocked/rate-limited (403/429)
  if (hadOkEmpty || hadBlockedOrRateLimited) {
    const archive = await fetchEndpoint({
      label: 'api.pullpush.io',
      url: `https://api.pullpush.io/reddit/search/submission/?q=${encodeURIComponent(query)}&size=${limit}&sort=desc&sort_type=score`,
      headers: { accept: 'application/json', 'user-agent': userAgent },
    })
    if (archive && archive.length > 0) {
      return { ok: true, signals: archive, endpoint: 'api.pullpush.io' }
    }
    if (hadOkEmpty) {
      return { ok: true, signals: [], endpoint: lastOkEndpoint }
    }
  }

  return {
    ok: false,
    error: formatRedditDegradedReason(errors),
    attempts,
  }
}

async function searchOpenGithubIssueThreads(
  query: string,
  opts: { limit: number; timeoutMs?: number; fetchImpl?: FetchLike },
): Promise<{ ok: true; signals: PainSignal[] } | { ok: false; error: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const perPage = Math.max(1, Math.min(20, opts.limit))
  const url = `https://api.github.com/search/issues?q=${encodeURIComponent(query)}+type:issue+state:open&sort=updated&order=desc&per_page=${perPage}`
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': getPromoteRadarUserAgent(),
  }
  if (!opts.fetchImpl) {
    const ghToken = (process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN)?.trim()
    if (ghToken) headers.authorization = `Bearer ${ghToken}`
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? RADAR_SOURCE_TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, { headers, signal: controller.signal })
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
    const json = (await res.json()) as { items?: Array<Record<string, unknown>> }
    const items = Array.isArray(json.items) ? json.items : []
    const signals: PainSignal[] = []
    for (const item of items) {
      if (
        typeof item.title !== 'string' ||
        !item.title.trim() ||
        item.pull_request ||
        item.full_name
      ) {
        continue
      }
      const htmlUrl = typeof item.html_url === 'string' ? item.html_url.trim() : ''
      if (!htmlUrl || !/github\.com\/[^/]+\/[^/]+\/(?:issues|discussions)\//i.test(htmlUrl)) {
        continue
      }
      const repoApiUrl = typeof item.repository_url === 'string' ? item.repository_url : ''
      const repoFromApi = /\/repos\/([^/]+\/[^/]+)$/.exec(repoApiUrl)?.[1]
      const repoFromHtml = /github\.com\/([^/]+\/[^/]+)\/(?:issues|discussions)\//i.exec(htmlUrl)?.[1]
      const repoSlug = repoFromApi ?? repoFromHtml ?? ''
      const reactions =
        item.reactions && typeof item.reactions === 'object'
          ? Number((item.reactions as Record<string, unknown>).total_count ?? 0)
          : 0
      const commentCount = Number(item.comments ?? 0)
      signals.push({
        source: 'github',
        title: `[issue] ${repoSlug ? `${repoSlug}: ` : ''}${item.title.trim()}`,
        score: reactions + commentCount,
        comments: commentCount,
        url: htmlUrl,
        created_at:
          typeof item.updated_at === 'string'
            ? item.updated_at
            : typeof item.created_at === 'string'
              ? item.created_at
              : undefined,
      })
    }
    return { ok: true, signals }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

export function scoreAndDraftRadarOpportunity(
  signal: PainSignal,
  app: PromoteAppContext,
  opts: {
    nowMs: number
    maxDays: number
    relevance?: { relevant: boolean; relevance_score: number }
    assetId?: string
    placement?: string
  },
): RadarOpportunity {
  const classification = classifyRadarCandidate(signal)
  const postType = classifyRadarPostType({
    title: signal.title,
    candidate_kind: classification.candidate_kind,
  })
  const isRepoHomepage = classification.candidate_kind !== 'thread'
  let intentScore = 20
  const matchedSignals: string[] = []

  for (const rule of INTENT_POSITIVE_PATTERNS) {
    if (rule.re.test(signal.title)) {
      intentScore += rule.weight
      matchedSignals.push(rule.tag)
    }
  }

  if (opts.relevance) {
    if (opts.relevance.relevant) {
      intentScore += 15
      matchedSignals.push('query_relevance')
    } else if (opts.relevance.relevance_score === 0) {
      intentScore -= 15
    }
  }

  let ageDays: number | null = null
  if (signal.created_at) {
    const ts = Date.parse(signal.created_at)
    if (Number.isFinite(ts)) {
      ageDays = Math.max(0, Number(((opts.nowMs - ts) / 86_400_000).toFixed(1)))
      if (ageDays <= 3) {
        intentScore += 20
        matchedSignals.push('fresh_72h')
      } else if (ageDays <= opts.maxDays) {
        intentScore += 10
        matchedSignals.push('recent_window')
      } else {
        intentScore -= 15
      }
    }
  }

  // Only actual discussion/help threads get thread reachability/unanswered tags — never raw GitHub repo homepages
  if (!isRepoHomepage) {
    if (signal.comments >= 1 && signal.comments <= 25) {
      intentScore += 10
      matchedSignals.push('reachable_thread')
    } else if (signal.comments === 0) {
      intentScore += 12
      matchedSignals.push('unanswered_thread')
    }
  } else if (classification.candidate_kind === 'awesome_list') {
    intentScore += 10
    matchedSignals.push('awesome_list_target')
  } else {
    matchedSignals.push('competitor_repository')
  }

  const clampedScore = Math.max(0, Math.min(100, Math.round(intentScore)))
  const campaignSlug = `radar-${signal.source}-${slugifyCampaign(signal.title).slice(0, 24)}`
  const trackedLandingUrl = buildTrackedUrl(app.base_url, {
    source: signal.source,
    medium: classification.candidate_kind === 'awesome_list' ? 'github_pr' : 'community',
    campaign: campaignSlug,
    content: opts.assetId,
    placement: opts.placement,
  })

  const conciseTagline = stripTrailingPeriod(smartTrimCopy(app.tagline, 110))
  const repoLabel = classification.repo_slug ?? 'this repository'
  let replyDraft: string
  if (classification.candidate_kind === 'awesome_list') {
    replyDraft = `PR submission pitch for ${repoLabel}: Add [${app.name}](${trackedLandingUrl}) — ${conciseTagline}. Review ${repoLabel}'s CONTRIBUTING.md guidelines and open a concise PR placing the entry in the closest category.`
  } else if (classification.candidate_kind === 'repository') {
    // Standalone competitor/tool repositories never receive a PR pitch draft
    replyDraft = ''
  } else {
    replyDraft = [
      `Ran into this exact issue before — a quick practical approach is to validate it directly without heavy setup first.`,
      `Full disclosure: I built ${app.name} (${conciseTagline}) specifically for this workflow.`,
      `You can try it free with no login here if it helps: ${trackedLandingUrl}`,
      `Happy to adjust it if your case needs something specific.`,
    ].join(' ')
  }

  return {
    source: signal.source,
    candidate_kind: classification.candidate_kind,
    action_type: classification.action_type,
    post_type: postType,
    title: signal.title,
    url: signal.url,
    score: signal.score,
    comments: signal.comments,
    created_at: signal.created_at,
    age_days: ageDays,
    intent_score: clampedScore,
    ...(opts.relevance ? { relevance_score: opts.relevance.relevance_score } : {}),
    matched_signals: matchedSignals,
    tracked_landing_url: trackedLandingUrl,
    reply_draft: replyDraft,
    ...(opts.assetId ? { asset_id: opts.assetId } : {}),
    ...(opts.placement ? { placement: opts.placement } : {}),
    approval_required: 'A4_HUMAN',
  }
}

export function applyRadarOpportunityAttribution(
  opp: RadarOpportunity,
  app: PromoteAppContext,
  opts: { assetId?: string; placement?: string; leadId?: string },
): RadarOpportunity {
  const effectiveAssetId = opts.assetId ?? opp.asset_id
  const effectivePlacement =
    opts.placement ?? (opts.leadId ? `reply_${opts.leadId}` : opp.placement)
  const campaignSlug = `radar-${opp.source}-${slugifyCampaign(opp.title).slice(0, 24)}`
  const nextUrl = buildTrackedUrl(app.base_url, {
    source: opp.source,
    medium: opp.candidate_kind === 'awesome_list' ? 'github_pr' : 'community',
    campaign: campaignSlug,
    content: effectiveAssetId,
    placement: effectivePlacement,
  })
  const nextDraft =
    opp.reply_draft && opp.tracked_landing_url
      ? opp.reply_draft.split(opp.tracked_landing_url).join(nextUrl)
      : opp.reply_draft
  return {
    ...opp,
    tracked_landing_url: nextUrl,
    reply_draft: nextDraft,
    ...(effectiveAssetId ? { asset_id: effectiveAssetId } : {}),
    ...(effectivePlacement ? { placement: effectivePlacement } : {}),
    ...(opts.leadId ? { lead_id: opts.leadId } : {}),
  }
}

function normalizeRadarSources(sources?: readonly string[]): Set<'hackernews' | 'github' | 'reddit'> {
  const canonical = new Set<'hackernews' | 'github' | 'reddit'>()
  if (sources && sources.length > 0) {
    for (const raw of sources) {
      const s = raw.trim().toLowerCase()
      if (s === 'hn' || s === 'hackernews' || s === 'hacker-news') canonical.add('hackernews')
      else if (s === 'gh' || s === 'github') canonical.add('github')
      else if (s === 'reddit') canonical.add('reddit')
    }
  }
  if (canonical.size === 0) {
    canonical.add('hackernews')
    canonical.add('github')
    canonical.add('reddit')
  }
  return canonical
}

export async function runPromoteRadar(opts: {
  app: PromoteAppContext
  query: string | readonly string[]
  competitor?: string
  extraPositionals?: readonly string[]
  sources?: readonly string[]
  days?: number
  limit?: number
  nowMs?: number
  timeoutMs?: number
  assetId?: string
  placement?: string
  fetchImpl?: FetchLike
}) {
  const days = Math.max(1, Math.min(90, opts.days ?? 14))
  const limit = Math.max(1, Math.min(20, opts.limit ?? 10))
  const nowMs = opts.nowMs ?? Date.now()
  const timeoutMs = opts.timeoutMs ?? RADAR_SOURCE_TIMEOUT_MS
  const enabledSources = normalizeRadarSources(opts.sources)
  const queries = parseRadarQueries({
    query: opts.query,
    competitor: opts.competitor,
    extraPositionals: opts.extraPositionals,
    fallbackQuery: opts.app.name,
  })

  const allSignals: PainSignal[] = []
  let filteredIrrelevantCount = 0

  const sourceAcc = new Map<
    string,
    {
      count: number
      queries_succeeded: number
      queries_failed: number
      errors: string[]
      per_query: RadarSourceQueryStatus[]
    }
  >()

  const recordSourceOk = (src: string, query: string, count: number) => {
    const acc = sourceAcc.get(src) ?? {
      count: 0,
      queries_succeeded: 0,
      queries_failed: 0,
      errors: [],
      per_query: [],
    }
    acc.count += count
    acc.queries_succeeded += 1
    acc.per_query.push({ query, status: 'ok', count })
    sourceAcc.set(src, acc)
  }

  const recordSourceFail = (src: string, query: string, error?: string) => {
    const acc = sourceAcc.get(src) ?? {
      count: 0,
      queries_succeeded: 0,
      queries_failed: 0,
      errors: [],
      per_query: [],
    }
    acc.queries_failed += 1
    if (error && !acc.errors.includes(error)) {
      acc.errors.push(error)
    }
    acc.per_query.push({ query, status: 'degraded', count: 0, error })
    sourceAcc.set(src, acc)
  }

  // Intercept Reddit (handled by searchRedditRadarThreads with explicit UA + www->old fallback)
  // and any disabled sources before delegating HN/GitHub to runPainMining.
  const baseFetch: FetchLike = opts.fetchImpl ?? fetch
  const painMiningFetch: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('pullpush.io') || url.includes('reddit.com')) {
      return new Response(JSON.stringify({ data: { children: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (!enabledSources.has('hackernews') && url.includes('hn.algolia.com')) {
      return new Response(JSON.stringify({ hits: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (!enabledSources.has('github') && url.includes('api.github.com')) {
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return baseFetch(input, init)
  }

  for (const q of queries) {
    const [res, openIssuesRes, redditRes] = await Promise.all([
      enabledSources.has('hackernews') || enabledSources.has('github')
        ? runPainMining(q, {
            limit,
            timeoutMs,
            fetchImpl: painMiningFetch,
          })
        : Promise.resolve({
            query: q,
            total: 0,
            filtered_irrelevant_count: 0,
            source_status: {} as Record<string, string>,
            signals: [] as PainSignal[],
          }),
      enabledSources.has('github')
        ? searchOpenGithubIssueThreads(q, {
            limit,
            timeoutMs,
            fetchImpl: opts.fetchImpl,
          })
        : Promise.resolve({ ok: true as const, signals: [] as PainSignal[] }),
      enabledSources.has('reddit')
        ? searchRedditRadarThreads(q, {
            limit,
            timeoutMs,
            fetchImpl: opts.fetchImpl,
          })
        : Promise.resolve(null),
    ])

    const nonRedditPainSignals = res.signals.filter((s) => s.source !== 'reddit')
    const queryUrls = new Set(nonRedditPainSignals.map((s) => s.url).filter(Boolean))
    const extraOpenIssues = openIssuesRes.ok
      ? openIssuesRes.signals.filter((s) => s.url && !queryUrls.has(s.url))
      : []
    for (const s of extraOpenIssues) {
      if (s.url) queryUrls.add(s.url)
    }

    // When open GitHub issue threads are sparse, run a targeted `awesome <domain tokens>` search
    const githubThreadCount =
      extraOpenIssues.length +
      nonRedditPainSignals.filter(
        (s) => s.source === 'github' && classifyRadarCandidate(s).candidate_kind === 'thread',
      ).length
    let extraAwesomeLists: PainSignal[] = []
    if (enabledSources.has('github') && githubThreadCount < 3) {
      const awesomeRes = await searchAwesomeListRepos(q, {
        limit: Math.min(limit, 8),
        timeoutMs,
        fetchImpl: opts.fetchImpl,
      })
      if (awesomeRes.ok) {
        extraAwesomeLists = awesomeRes.signals.filter((s) => s.url && !queryUrls.has(s.url))
        for (const s of extraAwesomeLists) {
          if (s.url) queryUrls.add(s.url)
        }
      }
    }

    const redditSignals = redditRes && redditRes.ok ? redditRes.signals : []

    // Put real open GitHub issue threads and curated awesome lists ahead of raw repo homepages
    allSignals.push(...extraOpenIssues, ...extraAwesomeLists, ...redditSignals, ...nonRedditPainSignals)
    filteredIrrelevantCount += res.filtered_irrelevant_count ?? 0

    for (const src of ['hackernews', 'github'] as const) {
      if (!enabledSources.has(src)) continue
      const rawStatus = res.source_status[src]
      if (!rawStatus) continue
      const parsed = parsePainSourceStatus(rawStatus)
      const ghAdded = src === 'github' ? extraOpenIssues.length + extraAwesomeLists.length : 0
      if (src === 'github' && parsed.status === 'degraded' && ghAdded > 0) {
        recordSourceOk(src, q, ghAdded)
      } else if (parsed.status === 'ok') {
        recordSourceOk(src, q, parsed.count + ghAdded)
      } else {
        recordSourceFail(src, q, parsed.error)
      }
    }

    if (enabledSources.has('reddit') && redditRes) {
      if (redditRes.ok) {
        recordSourceOk('reddit', q, redditRes.signals.length)
      } else {
        recordSourceFail('reddit', q, redditRes.error)
      }
    }
  }

  const MAX_FILTERED_ZERO_RELEVANCE = 20
  const MAX_COMPETITOR_REPOS = 20
  const seenUrls = new Set<string>()
  const deduped: Array<{ signal: PainSignal; relevance: { relevant: boolean; matched_tokens: string[]; relevance_score: number } }> = []
  const allCompetitorRepos: RadarCompetitorRepo[] = []
  const filteredZeroRelevance: RadarFilteredCandidate[] = []
  const matchedBySource = new Map<string, number>()

  for (const s of allSignals) {
    if (!s.url || seenUrls.has(s.url)) continue
    seenUrls.add(s.url)
    const relevance = evaluateRadarSignalRelevance(s, queries)
    // Never place zero-relevance off-domain candidates into opportunities or generate reply drafts for them
    if (relevance.relevance_score <= 0) {
      filteredIrrelevantCount += 1
      if (filteredZeroRelevance.length < MAX_FILTERED_ZERO_RELEVANCE) {
        filteredZeroRelevance.push({
          source: s.source,
          title: s.title,
          url: s.url,
          relevance_score: 0,
          reason: 'zero_query_relevance',
        })
      }
      continue
    }
    // Strictly filter irrelevant GitHub candidates (e.g. mega-repos like mui/material-ui)
    if (s.source === 'github' && !relevance.relevant) {
      filteredIrrelevantCount += 1
      continue
    }
    const classification = classifyRadarCandidate(s)
    // Standalone competitor/tool repositories MUST NOT enter opportunities or receive pr_submission pitches
    if (classification.candidate_kind === 'repository') {
      matchedBySource.set(s.source, (matchedBySource.get(s.source) ?? 0) + 1)
      allCompetitorRepos.push({
        source: 'github',
        candidate_kind: 'repository',
        repo_slug: classification.repo_slug ?? s.title.split(/\s+—\s+/)[0] ?? s.url,
        title: s.title,
        url: s.url,
        stars: s.score,
        open_issues: s.comments,
        ...(s.created_at ? { created_at: s.created_at } : {}),
        relevance_score: relevance.relevance_score,
        reason: 'standalone_competitor_repo',
      })
      continue
    }
    deduped.push({ signal: s, relevance })
    matchedBySource.set(s.source, (matchedBySource.get(s.source) ?? 0) + 1)
  }

  const competitorRepos = allCompetitorRepos
    .sort((a, b) => b.relevance_score - a.relevance_score || b.stars - a.stars)
    .slice(0, MAX_COMPETITOR_REPOS)

  const sourceStatus: Record<string, string> = {}
  const sourceDetails: Record<string, RadarSourceStatusDetail> = {}
  const degradedSources: string[] = []

  for (const [src, acc] of sourceAcc.entries()) {
    const isDegraded = acc.queries_failed > 0
    const status: RadarSourceStatusDetail['status'] =
      acc.queries_failed === 0
        ? 'ok'
        : acc.queries_succeeded > 0
          ? 'partial'
          : 'degraded'
    if (isDegraded) degradedSources.push(src)

    sourceDetails[src] = {
      status,
      count: acc.count,
      matched_count: matchedBySource.get(src) ?? 0,
      queries_succeeded: acc.queries_succeeded,
      queries_failed: acc.queries_failed,
      degraded: isDegraded,
      errors: acc.errors,
      per_query: acc.per_query,
    }

    if (status === 'ok') {
      sourceStatus[src] = `ok (${acc.count})`
    } else if (status === 'partial') {
      sourceStatus[src] = `partial (${acc.count}; ${acc.queries_succeeded}/${acc.per_query.length} ok; degraded: ${acc.errors.join('; ')})`
    } else {
      sourceStatus[src] = `degraded: ${acc.errors.join('; ') || 'unavailable'}`
    }
  }

  const kindRank: Record<RadarCandidateKind, number> = {
    thread: 3,
    awesome_list: 2,
    repository: 1,
  }
  const opportunities = deduped
    .map(({ signal, relevance }) =>
      scoreAndDraftRadarOpportunity(signal, opts.app, {
        nowMs,
        maxDays: days,
        relevance,
        assetId: opts.assetId,
        placement: opts.placement,
      }),
    )
    .sort(
      (a, b) =>
        b.intent_score - a.intent_score ||
        kindRank[b.candidate_kind] - kindRank[a.candidate_kind] ||
        (b.relevance_score ?? 0) - (a.relevance_score ?? 0) ||
        (a.age_days ?? 999) - (b.age_days ?? 999),
    )
    .slice(0, limit)

  return {
    app_id: opts.app.app_id,
    queries,
    window_days: days,
    degraded: degradedSources.length > 0,
    degraded_sources: degradedSources,
    source_status: sourceStatus,
    source_details: sourceDetails,
    filtered_irrelevant_count: filteredIrrelevantCount,
    filtered_zero_relevance: filteredZeroRelevance,
    competitor_repos: competitorRepos,
    total_candidates: deduped.length + allCompetitorRepos.length,
    opportunities,
    guardrail:
      'All reply drafts require A4 human review before posting. Never auto-spam personal accounts.',
  }
}

