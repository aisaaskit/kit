import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  controlApiPath,
  EXIT_CODES,
  projectApiPath,
  type CommandSpec,
  type TargetEnv,
} from '@aisaaskit/core/contracts'
import { getArrayFlag, getBooleanFlag, getStringFlag } from '../core/argv.js'
import { getLinkedApp } from '../core/app-links.js'
import { authRequiredError } from '../core/auth-required.js'
import { CLI_VERSION } from '../core/constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../core/context-store.js'
import { CliExecutionError, okResult } from '../core/envelope.js'
import type { CommandContext, CommandRegistry } from '../core/registry.js'
import { parseYaml } from '../core/yaml.js'
import {
  assertSafePublicHttpUrl,
  decodeHtmlEntities,
  fetchSafePublicUrl,
  resolveControlPlaneCredentials,
  runPainMining,
  tokenizeSeedForPain,
  type FetchLike,
  type PainSignal,
} from './discover.js'
import { compileAppGraph } from './graph.js'
import { createConsoleAuthHttpError } from './version-policy.js'

export type PromoteSiteType = 'tool' | 'ai_tool' | 'game_portal'

export interface PromoteAppContext {
  app_id: string
  name: string
  domain: string | null
  base_url: string
  site_type: PromoteSiteType
  tagline: string
  summary: string
  key_routes: string[]
  og_image_url: string | null
  pricing_url: string | null
  has_free_tier: boolean
  has_mcp?: boolean
  has_extension?: boolean
}

export interface DirectoryTarget {
  id: string
  name: string
  channel: 'directory' | 'community' | 'github' | 'store'
  submit_url: string
  priority: 'P0' | 'P1' | 'P2'
  cost: 'free' | 'freemium' | 'paid'
  site_types: PromoteSiteType[]
  requires?: 'mcp' | 'extension'
  free_tier_available?: boolean
  free_tier_constraint?: string
  auth_gate?: string
  tagline_max_chars?: number
  notes: string
}

export const CURATED_PROMOTE_DIRECTORY: readonly DirectoryTarget[] = [
  {
    id: 'saashub',
    name: 'SaaSHub',
    channel: 'directory',
    submit_url: 'https://www.saashub.com/services/submit',
    priority: 'P0',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    free_tier_constraint:
      'Free submission & instant Alternatives edits; main description edits require manual review',
    auth_gate: 'cloudflare_challenge',
    notes: 'High-DR alternatives directory; strong long-tail referral + GEO citation signal',
  },
  {
    id: 'alternativeto',
    name: 'AlternativeTo',
    channel: 'directory',
    submit_url: 'https://alternativeto.net/manage-apps/',
    priority: 'P0',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    notes: 'High commercial intent "alternative to X" traffic and LLM citation source',
  },
  {
    id: 'producthunt',
    name: 'Product Hunt',
    channel: 'community',
    submit_url: 'https://www.producthunt.com/posts/new',
    priority: 'P0',
    cost: 'free',
    site_types: ['tool', 'ai_tool', 'game_portal'],
    notes: 'Launch-day traffic spike + authoritative backlink',
  },
  {
    id: 'show-hn',
    name: 'Hacker News (Show HN)',
    channel: 'community',
    submit_url: 'https://news.ycombinator.com/submit',
    priority: 'P0',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    notes: 'High-signal technical feedback; lead with architecture/problem, zero marketing fluff',
  },
  {
    id: 'taaft',
    name: "There's An AI For That",
    channel: 'directory',
    submit_url: 'https://theresanaiforthat.com/submit/',
    priority: 'P1',
    cost: 'freemium',
    site_types: ['ai_tool'],
    notes: 'Large AI tool discovery aggregator',
  },
  {
    id: 'toolify',
    name: 'Toolify.ai',
    channel: 'directory',
    submit_url: 'https://www.toolify.ai/submit',
    priority: 'P1',
    cost: 'freemium',
    site_types: ['ai_tool'],
    notes: 'High-traffic AI directory with category rankings',
  },
  {
    id: 'futurepedia',
    name: 'Futurepedia',
    channel: 'directory',
    submit_url: 'https://www.futurepedia.io/submit-tool',
    priority: 'P1',
    cost: 'freemium',
    site_types: ['ai_tool'],
    notes: 'Curated AI tool showcase and newsletter feeder',
  },
  {
    id: 'betalist',
    name: 'BetaList',
    channel: 'directory',
    submit_url: 'https://betalist.com/submit',
    priority: 'P1',
    cost: 'freemium',
    site_types: ['tool', 'ai_tool'],
    notes: 'Early-adopter signup channel for new SaaS & utilities',
  },
  {
    id: 'indiehackers',
    name: 'Indie Hackers',
    channel: 'community',
    submit_url: 'https://www.indiehackers.com/products/new',
    priority: 'P1',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    notes: 'Builder community product page + milestone build-in-public posts',
  },
  {
    id: 'uneed',
    name: 'Uneed',
    channel: 'directory',
    submit_url: 'https://www.uneed.best/submit-a-tool',
    priority: 'P1',
    cost: 'freemium',
    site_types: ['tool', 'ai_tool'],
    free_tier_constraint:
      '1 active product per account in $0 free queue (~50-60d wait); extra products remain unpublished drafts',
    auth_gate: 'account_login',
    notes: 'High-engagement indie tool launch queue with free scheduled launch slot',
  },
  {
    id: 'microlaunch',
    name: 'Microlaunch',
    channel: 'community',
    submit_url: 'https://microlaunch.net',
    priority: 'P1',
    cost: 'paid',
    site_types: ['tool', 'ai_tool'],
    free_tier_available: false,
    free_tier_constraint: 'Paid-only Pro Launch; no $0 free launch queue available',
    auth_gate: 'paid_only',
    notes: 'Extended weekly/monthly SaaS & AI launchpad with sustained discovery beyond 24h',
  },
  {
    id: 'peerlist',
    name: 'Peerlist Launchpad',
    channel: 'community',
    submit_url: 'https://peerlist.io/launchpad',
    priority: 'P1',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    free_tier_constraint:
      'Free unlimited product pages; weekly Launchpad ranking requires profile verification',
    auth_gate: 'profile_verification',
    tagline_max_chars: 60,
    notes: 'Weekly builder launchpad (Mondays) with high technical/B2B trust and featured badges',
  },
  {
    id: 'devhunt',
    name: 'DevHunt',
    channel: 'community',
    submit_url: 'https://devhunt.org',
    priority: 'P2',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    notes: 'Community-voted weekly launchpad for developer tools, APIs, CLIs, and AI utilities',
  },
  {
    id: 'saasearch',
    name: 'SaaSearch',
    channel: 'directory',
    submit_url: 'https://saasearch.io',
    priority: 'P2',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    notes: 'SaaS & AI product search index; free organic listing and backlink',
  },
  {
    id: 'firstindexed',
    name: 'FirstIndexed',
    channel: 'directory',
    submit_url: 'https://firstindexed.com',
    priority: 'P2',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    notes: 'New website directory with AI-readiness grade & structured-data audit',
  },
  {
    id: 'aitoolsmarketer',
    name: 'AI Tools for Marketers',
    channel: 'directory',
    submit_url: 'https://aitoolsmarketer.com/submit/',
    priority: 'P2',
    cost: 'freemium',
    site_types: ['ai_tool'],
    notes: 'Curated marketer-focused AI directory with free editorial queue (3-4 weeks)',
  },
  {
    id: 'glama-mcp',
    name: 'Glama MCP Directory',
    channel: 'directory',
    submit_url: 'https://glama.ai/mcp/servers',
    priority: 'P0',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    requires: 'mcp',
    auth_gate: 'github_oauth_and_glama_json',
    notes: 'High-traffic hosted MCP server directory; claimable for badge and direct AI discovery',
  },
  {
    id: 'official-mcp-registry',
    name: 'Official MCP Registry',
    channel: 'directory',
    submit_url: 'https://registry.modelcontextprotocol.io/',
    priority: 'P0',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    requires: 'mcp',
    notes: 'Canonical Model Context Protocol registry feeding downstream MCP directories',
  },
  {
    id: 'mcptry',
    name: 'mcptry',
    channel: 'directory',
    submit_url: 'https://mcptry.com',
    priority: 'P1',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    requires: 'mcp',
    auth_gate: 'account_login_and_mcptry_verify_txt',
    notes: 'Automated MCP server scorer & directory (claimable for +5 score & 30-min uptime alerts)',
  },
  {
    id: 'pulsemcp',
    name: 'PulseMCP',
    channel: 'directory',
    submit_url: 'https://www.pulsemcp.com/submit',
    priority: 'P1',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    requires: 'mcp',
    notes: 'Major community MCP server directory tracking popularity, trends, and daily additions',
  },
  {
    id: 'smithery',
    name: 'Smithery',
    channel: 'directory',
    submit_url: 'https://smithery.ai/new',
    priority: 'P1',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    requires: 'mcp',
    notes: 'Developer-focused MCP catalog with client integration snippets',
  },
  {
    id: 'mcpso',
    name: 'MCP.so',
    channel: 'directory',
    submit_url: 'https://mcp.so/submit',
    priority: 'P2',
    cost: 'free',
    site_types: ['tool', 'ai_tool'],
    requires: 'mcp',
    notes: 'Large community MCP server index for long-tail AI tool discovery',
  },
  {
    id: 'extensionlaunch',
    name: 'ExtensionLaunch',
    channel: 'directory',
    submit_url: 'https://extensionlaunch.com/submit',
    priority: 'P1',
    cost: 'freemium',
    site_types: ['tool', 'ai_tool'],
    requires: 'extension',
    free_tier_available: false,
    free_tier_constraint:
      '1/day global free slot (UTC 00:00 reset) + mandatory public Facebook share; bare CWS URL preview returns HTTP 400',
    auth_gate: 'facebook_share',
    notes: 'Chrome Web Store extension directory with permanent dofollow backlink (free daily slots)',
  },
  {
    id: 'github-awesome',
    name: 'GitHub Awesome Lists (Niche PR)',
    channel: 'github',
    submit_url: 'https://github.com/sindresorhus/awesome',
    priority: 'P0',
    cost: 'free',
    site_types: ['tool', 'ai_tool', 'game_portal'],
    notes: 'Submit focused PRs to category-specific awesome-* repositories for durable organic + AI citations',
  },
  {
    id: 'itch-io',
    name: 'itch.io (HTML5 Web Embed)',
    channel: 'store',
    submit_url: 'https://itch.io/game/new',
    priority: 'P0',
    cost: 'free',
    site_types: ['game_portal'],
    notes: 'Fast zero-gate web game distribution with player community feedback',
  },
  {
    id: 'crazygames',
    name: 'CrazyGames Developer Portal',
    channel: 'store',
    submit_url: 'https://developer.crazygames.com/',
    priority: 'P0',
    cost: 'free',
    site_types: ['game_portal'],
    notes: 'Major HTML5 game distribution portal with rev-share',
  },
  {
    id: 'poki',
    name: 'Poki for Developers',
    channel: 'store',
    submit_url: 'https://developers.poki.com/',
    priority: 'P1',
    cost: 'free',
    site_types: ['game_portal'],
    notes: 'High-volume web gaming portal for polished mobile-first titles',
  },
]

const INTENT_POSITIVE_PATTERNS: ReadonlyArray<{ re: RegExp; weight: number; tag: string }> = [
  { re: /\b(looking for|searching for|need a|anyone know|recommend|recommendations)\b/i, weight: 28, tag: 'active_seeking' },
  { re: /\b(alternative|alternatives|replace|replacement|instead of|vs\.?)\b/i, weight: 26, tag: 'switching_intent' },
  { re: /\b(how do i|how to|best way to|best tool|is there a tool|workflow for)\b/i, weight: 22, tag: 'how_to_problem' },
  { re: /\b(free|open source|no login|fast|simple|lightweight|online tool)\b/i, weight: 14, tag: 'utility_fit' },
  { re: /\b(frustrated|annoying|broken|too expensive|pricing|paywall|sucks)\b/i, weight: 18, tag: 'competitor_pain' },
  { re: /\?/, weight: 10, tag: 'question_post' },
]

export function slugifyCampaign(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'launch'
  )
}

export function buildTrackedUrl(
  baseUrl: string,
  params: {
    path?: string
    source: string
    medium: string
    campaign: string
    content?: string
  },
): string {
  const normalizedBase = /^https?:\/\//i.test(baseUrl) ? baseUrl : `https://${baseUrl}`
  const url = new URL(params.path ?? '/', normalizedBase)
  url.searchParams.set('utm_source', params.source)
  url.searchParams.set('utm_medium', params.medium)
  url.searchParams.set('utm_campaign', slugifyCampaign(params.campaign))
  if (params.content) {
    url.searchParams.set('utm_content', slugifyCampaign(params.content))
  }
  return url.toString()
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function normalizeSiteType(raw: unknown): PromoteSiteType {
  if (raw === 'ai_tool' || raw === 'game_portal' || raw === 'tool') return raw
  return 'tool'
}

const TRAILING_DANGLING_CONNECTOR_RE =
  /\s+(?:and|or|but|nor|for|with|to|of|in|on|at|by|from|into|onto|via|as|the|a|an|is|are|was|were|be|been|that|which|who|whom|whose|this|these|those|it|its|their|our|your)$/i

export function smartTrimCopy(raw: string, maxLen: number): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  if (!cleaned || maxLen <= 0) return ''
  if (cleaned.length <= maxLen) return cleaned

  // 1. Prefer trimming at the last complete sentence boundary within budget
  const minSentenceLen = Math.min(maxLen, Math.max(20, Math.floor(maxLen * 0.45)))
  const sentenceEndRe = /[.!?](?=\s|$)/g
  let lastSentenceEnd = -1
  let match: RegExpExecArray | null
  while ((match = sentenceEndRe.exec(cleaned)) !== null) {
    const endIdx = match.index + 1
    if (endIdx > maxLen) break
    if (endIdx >= minSentenceLen) {
      lastSentenceEnd = endIdx
    }
  }
  if (lastSentenceEnd > 0) {
    return cleaned.slice(0, lastSentenceEnd).trim()
  }

  // 2. Fall back to the last complete word boundary within budget (never mid-word)
  let candidate: string
  const probe = cleaned.slice(0, maxLen + 1)
  const lastSpace = probe.lastIndexOf(' ')
  if (lastSpace > 0) {
    candidate = cleaned.slice(0, lastSpace).trim()
  } else {
    candidate = cleaned.slice(0, maxLen).trim()
  }

  // 3. Clean dangling trailing punctuation & connector words
  const minKeepLen = Math.min(candidate.length, Math.max(12, Math.floor(maxLen * 0.35)))
  for (let guard = 0; guard < 5; guard++) {
    const before = candidate
    candidate = candidate.replace(/[,;:\-–—(/|&]+$/g, '').trim()
    const stripped = candidate.replace(TRAILING_DANGLING_CONNECTOR_RE, '').trim()
    if (stripped.length >= minKeepLen) {
      candidate = stripped
    }
    candidate = candidate.replace(/[,;:\-–—(/|&]+$/g, '').trim()
    if (candidate === before) break
  }

  return candidate
}

function ensureSentenceEnding(raw: string): string {
  const trimmed = raw.replace(/\s+/g, ' ').trim().replace(/[,;:\-–—]+$/g, '').trim()
  if (!trimmed) return ''
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function stripTrailingPeriod(raw: string): string {
  return raw.trim().replace(/\.+$/, '')
}

const TEMPLATE_BOILERPLATE_PATTERNS: readonly RegExp[] = [
  /^the analyzer accepts anonymous text\b/i,
  /^use node \d+ and pnpm \d+/i,
  /^fast,\s*zero-login instant web analyzer built with astro ssr and cloudflare workers\.?$/i,
  /^run fast,\s*login-free structured analysis with zero-js ssr first paint/i,
  /^run fast,\s*login-free structured analysis with clear metrics and privacy-first reporting\.?$/i,
  /^check a draft for heading structure,\s*references and length\b/i,
  /^deliver an instant,\s*login-free first-paint tool experience/i,
]

function isTemplateBoilerplate(text: string): boolean {
  const normalized = text.replace(/\s+/g, ' ').trim()
  return TEMPLATE_BOILERPLATE_PATTERNS.some((re) => re.test(normalized))
}

function isUsableCopy(val: unknown): val is string {
  if (typeof val !== 'string') return false
  const trimmed = val.replace(/\s+/g, ' ').trim()
  if (trimmed.length < 12) return false
  if (/\{\{[^}]+\}\}|\$\{[^}]+\}/.test(trimmed)) return false
  if (isTemplateBoilerplate(trimmed)) return false
  return true
}

function extractJsStringProperty(src: string, propPattern: string): string | undefined {
  const re = new RegExp(
    `(?:^|[,{\\s])(?:${propPattern})\\s*:\\s*(?:"((?:[^"\\\\]|\\\\.)+)"|'((?:[^'\\\\]|\\\\.)+)'|\`((?:[^\`\\\\$]|\\\\.)+)\`)`,
    'm',
  )
  const m = re.exec(src)
  const raw = m?.[1] ?? m?.[2] ?? m?.[3]
  if (!raw) return undefined
  const unescaped = raw
    .replace(/\\n/g, ' ')
    .replace(/\\(["'`\\])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  return isUsableCopy(unescaped) ? unescaped : undefined
}

function readAisaasConfigTs(dir: string): {
  projectId?: string
  name?: string
  productionUrl?: string
  siteType?: PromoteSiteType
  hasAiCapability?: boolean
  hasMcpCapability?: boolean
  hasBilling?: boolean
  tagline?: string
  description?: string
} | null {
  for (const filename of ['aisaas.config.ts', 'aisaas.config.mjs', 'aisaas.config.js']) {
    const filePath = resolve(dir, filename)
    if (!existsSync(filePath)) continue
    try {
      const src = readFileSync(filePath, 'utf8')
      const projectId = /\bprojectId\s*:\s*['"`]([^'"`]+)['"`]/.exec(src)?.[1]?.trim()
      const name = /\bname\s*:\s*['"`]([^'"`]+)['"`]/.exec(src)?.[1]?.trim()
      const productionUrl = /\bproduction\s*:\s*['"`](https?:\/\/[^'"`]+)['"`]/.exec(src)?.[1]?.trim()
      const explicitType = /\bsite_?type\s*:\s*['"`](tool|tool-first|ai_tool|game_portal)['"`]/i.exec(src)?.[1]?.toLowerCase()
      const capsMatch = /\bcapabilities\s*:\s*\[([\s\S]*?)\]/.exec(src)?.[1] ?? ''
      const capabilities = Array.from(capsMatch.matchAll(/['"`]([^'"`]+)['"`]/g)).map((m) =>
        m[1].trim().toLowerCase(),
      )
      const hasAiCapability =
        capabilities.includes('ai') || /\bai\s*:\s*\{/.test(src) || /plugin-ml/.test(src)
      const hasMcpCapability =
        capabilities.includes('mcp') || /\bmcp\s*:\s*\{/.test(src) || /\/api\/mcp\b/i.test(src)
      const hasGameBlock = /\bgame\s*:\s*\{/.test(src) || /plugin-game/.test(src)
      const siteType: PromoteSiteType | undefined =
        explicitType === 'game_portal'
          ? 'game_portal'
          : explicitType === 'ai_tool'
            ? 'ai_tool'
            : hasGameBlock
              ? 'game_portal'
              : hasAiCapability
                ? 'ai_tool'
                : explicitType === 'tool' || explicitType === 'tool-first'
                  ? 'tool'
                  : undefined
      const hasBilling = /\bbilling\s*:\s*\{/.test(src) || capabilities.includes('billing')
      const seoBlock = /\bseo\s*:\s*\{([\s\S]*?)\}/.exec(src)?.[1]
      const tagline =
        (seoBlock ? extractJsStringProperty(seoBlock, 'tagline') : undefined) ??
        extractJsStringProperty(src, 'tagline')
      const description =
        (seoBlock ? extractJsStringProperty(seoBlock, 'description') : undefined) ??
        extractJsStringProperty(src, 'description')
      return {
        projectId,
        name,
        productionUrl,
        siteType,
        hasAiCapability,
        hasMcpCapability,
        hasBilling,
        tagline,
        description,
      }
    } catch {
      return null
    }
  }
  return null
}

function readProfileYaml(dir: string): {
  projectId?: string
  name?: string
  domain?: string
  siteType?: PromoteSiteType
  hasAiCapability?: boolean
  hasMcpCapability?: boolean
  tagline?: string
  description?: string
} | null {
  for (const rel of [resolve(dir, '.aisaas', 'profile.yaml'), resolve(dir, 'profile.yaml')]) {
    if (!existsSync(rel)) continue
    try {
      const parsed = parseYaml(readFileSync(rel, 'utf8')) as Record<string, unknown> | null
      if (!parsed || typeof parsed !== 'object') continue
      const seo =
        parsed.seo && typeof parsed.seo === 'object' && !Array.isArray(parsed.seo)
          ? (parsed.seo as Record<string, unknown>)
          : undefined
      const projectId =
        typeof parsed.project_id === 'string' && parsed.project_id.trim() && !parsed.project_id.includes('{{')
          ? parsed.project_id.trim()
          : undefined
      const name =
        typeof parsed.name === 'string' && parsed.name.trim() && !parsed.name.includes('{{')
          ? parsed.name.trim()
          : undefined
      const domain =
        typeof parsed.domain === 'string' && parsed.domain.trim() && !parsed.domain.includes('{{')
          ? parsed.domain.trim()
          : undefined
      const capabilities = Array.isArray(parsed.capabilities)
        ? parsed.capabilities
            .filter((c): c is string => typeof c === 'string')
            .map((c) => c.trim().toLowerCase())
        : []
      const hasAiCapability = capabilities.includes('ai')
      const hasMcpCapability = capabilities.includes('mcp')
      const rawType = typeof parsed.site_type === 'string' ? parsed.site_type.trim().toLowerCase() : undefined
      const siteType: PromoteSiteType | undefined =
        rawType === 'game_portal'
          ? 'game_portal'
          : rawType === 'ai_tool'
            ? 'ai_tool'
            : hasAiCapability
              ? 'ai_tool'
              : rawType === 'tool' || rawType === 'tool-first'
                ? 'tool'
                : undefined
      const taglineCandidate = [seo?.tagline, parsed.tagline].find(isUsableCopy)
      const descCandidate = [seo?.description, parsed.description, parsed.summary].find(isUsableCopy)
      return {
        projectId,
        name,
        domain,
        siteType,
        hasAiCapability,
        hasMcpCapability,
        tagline: taglineCandidate?.replace(/\s+/g, ' ').trim(),
        description: descCandidate?.replace(/\s+/g, ' ').trim(),
      }
    } catch {
      continue
    }
  }
  return null
}

function readLlmsTxtSummary(dir: string): {
  title?: string
  tagline?: string
  description?: string
} | null {
  const candidates = [
    resolve(dir, 'public', 'llms.txt'),
    resolve(dir, 'web', 'public', 'llms.txt'),
    resolve(dir, 'llms.txt'),
  ]
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue
    try {
      const lines = readFileSync(filePath, 'utf8').split(/\r?\n/)
      let title: string | undefined
      const blockquoteLines: string[] = []
      const proseLines: string[] = []
      let inCodeFence = false

      for (const raw of lines) {
        const line = raw.trim()
        if (line.startsWith('```') || line.startsWith('~~~')) {
          inCodeFence = !inCodeFence
          continue
        }
        if (inCodeFence) continue
        if (line.startsWith('##')) {
          // Stop at section headings once we've read the header/intro block
          if (title || blockquoteLines.length > 0 || proseLines.length > 0) break
          continue
        }
        if (line.startsWith('# ')) {
          const t = line.slice(2).replace(/[*_`]/g, '').trim()
          if (t && !/\{\{[^}]+\}\}/.test(t)) title = t
          continue
        }
        if (line.startsWith('>')) {
          const cleaned = line
            .replace(/^>+\s*/, '')
            .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/[*_`~]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
          if (cleaned) blockquoteLines.push(cleaned)
          continue
        }
        if (!line) {
          if (proseLines.length > 0) break
          continue
        }
        if (line.startsWith('-') || line.startsWith('*') || line.startsWith('!') || line.startsWith('|')) {
          if (proseLines.length > 0) break
          continue
        }
        const cleaned = line
          .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, '')
          .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
          .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
          .replace(/[*_`~]/g, '')
          .replace(/\s+/g, ' ')
          .trim()
        if (cleaned.length >= 20) proseLines.push(cleaned)
      }

      const blockquote = blockquoteLines.join(' ').replace(/\s+/g, ' ').trim()
      const prose = proseLines.join(' ').replace(/\s+/g, ' ').trim()
      const validBlockquote = isUsableCopy(blockquote) ? blockquote : undefined
      const validProse = isUsableCopy(prose) ? prose : undefined

      if (validBlockquote || validProse) {
        const tagline = validBlockquote ?? validProse
        const description =
          validBlockquote && validProse && !validProse.toLowerCase().includes(validBlockquote.toLowerCase())
            ? `${ensureSentenceEnding(validBlockquote)} ${validProse}`
            : (validProse ?? validBlockquote)
        return { title, tagline, description }
      }
    } catch {
      continue
    }
  }
  return null
}

function readLandingSeoMetadata(dir: string): { tagline?: string; description?: string } | null {
  // 1. Structured landing metadata modules (e.g. templates/tool-first/web/src/data/landing.ts)
  const dataCandidates = [
    resolve(dir, 'web', 'src', 'data', 'landing.ts'),
    resolve(dir, 'src', 'data', 'landing.ts'),
    resolve(dir, 'web', 'src', 'data', 'site.ts'),
    resolve(dir, 'src', 'data', 'site.ts'),
  ]
  for (const filePath of dataCandidates) {
    if (!existsSync(filePath)) continue
    try {
      const src = readFileSync(filePath, 'utf8')
      const block =
        /\b(?:LANDING_META|SITE_META|SEO_META|PAGE_META)\s*=\s*\{([\s\S]*?)\}/.exec(src)?.[1] ?? src
      const tagline = extractJsStringProperty(block, 'tagline')
      const description = extractJsStringProperty(block, 'description')
      if (tagline || description) {
        return { tagline, description }
      }
    } catch {
      // continue
    }
  }

  // 2. HTML / Astro / Next layout / landing entry files with <meta name="description"> or `export const metadata`
  const pageCandidates = [
    resolve(dir, 'web', 'src', 'pages', 'index.astro'),
    resolve(dir, 'src', 'pages', 'index.astro'),
    resolve(dir, 'web', 'src', 'layouts', 'BaseLayout.astro'),
    resolve(dir, 'src', 'layouts', 'BaseLayout.astro'),
    resolve(dir, 'src', 'layouts', 'Layout.astro'),
    resolve(dir, 'src', 'app', 'layout.tsx'),
    resolve(dir, 'app', 'layout.tsx'),
    resolve(dir, 'index.html'),
    resolve(dir, 'web', 'index.html'),
  ]
  for (const filePath of pageCandidates) {
    if (!existsSync(filePath)) continue
    try {
      const src = readFileSync(filePath, 'utf8')
      const metaDesc =
        /<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]+content=["']([^"']+)["']/i.exec(
          src,
        )?.[1] ??
        /<meta[^>]+content=["']([^"']+)["'][^>]+(?:name|property)=["'](?:description|og:description)["']/i.exec(
          src,
        )?.[1]
      if (isUsableCopy(metaDesc)) {
        return { description: metaDesc.replace(/\s+/g, ' ').trim() }
      }
      const nextMetaBlock = /\bexport\s+const\s+metadata\b[\s\S]*?=\s*\{([\s\S]*?)\}/.exec(src)?.[1]
      if (nextMetaBlock) {
        const desc = extractJsStringProperty(nextMetaBlock, 'description')
        if (desc) return { description: desc }
      }
      const layoutPropDesc =
        /<(?:BaseLayout|Layout)[^>]*\bdescription=(?:"([^"]+)"|'([^']+)')/i.exec(src)
      const layoutDescVal = layoutPropDesc?.[1] ?? layoutPropDesc?.[2]
      if (isUsableCopy(layoutDescVal)) {
        return { description: layoutDescVal.replace(/\s+/g, ' ').trim() }
      }
    } catch {
      // continue
    }
  }

  return null
}

function readReadmeSummary(dir: string): string {
  const readmePath = resolve(dir, 'README.md')
  if (!existsSync(readmePath)) return ''
  try {
    const lines = readFileSync(readmePath, 'utf8').split(/\r?\n/)
    let inCodeFence = false
    let paragraphLines: string[] = []

    const flushParagraph = (): string | null => {
      if (paragraphLines.length === 0) return null
      const joined = paragraphLines.join(' ').replace(/\s+/g, ' ').trim()
      paragraphLines = []
      if (!isUsableCopy(joined)) return null
      return smartTrimCopy(joined, 240)
    }

    for (const raw of lines) {
      const line = raw.trim()
      if (line.startsWith('```') || line.startsWith('~~~')) {
        inCodeFence = !inCodeFence
        const found = flushParagraph()
        if (found) return found
        continue
      }
      if (inCodeFence) continue
      if (!line) {
        const found = flushParagraph()
        if (found) return found
        continue
      }
      if (
        line.startsWith('#') ||
        line.startsWith('!') ||
        line.startsWith('[![') ||
        line.startsWith('>') ||
        line.startsWith('|') ||
        line.startsWith('<') ||
        /^[-*_]{3,}$/.test(line) ||
        /^[-*+]\s+/.test(line) ||
        /^\d+\.\s+/.test(line)
      ) {
        const found = flushParagraph()
        if (found) return found
        continue
      }
      const cleaned = line
        .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/[*_`~]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
      if (cleaned.length >= 20) {
        paragraphLines.push(cleaned)
      }
    }
    const trailing = flushParagraph()
    if (trailing) return trailing
  } catch {
    // ignore
  }
  return ''
}

export function resolvePromoteAppContext(opts: {
  projectDir?: string
  appId?: string
  explicitUrl?: string
  explicitSiteType?: string
}): PromoteAppContext {
  const linked = opts.appId ? getLinkedApp(opts.appId) : null
  const requestedDir = opts.projectDir ? resolve(opts.projectDir) : undefined
  const hasProjectMarker = (d?: string): boolean =>
    Boolean(
      d &&
        existsSync(d) &&
        (existsSync(resolve(d, 'aisaas.config.ts')) ||
          existsSync(resolve(d, 'aisaas.json')) ||
          existsSync(resolve(d, 'profile.yaml')) ||
          existsSync(resolve(d, 'package.json'))),
    )
  const dir =
    hasProjectMarker(requestedDir)
      ? requestedDir
      : linked?.local_dir && existsSync(linked.local_dir)
        ? resolve(linked.local_dir)
        : requestedDir
  const aisaasConfigTs = dir ? readAisaasConfigTs(dir) : null
  const profileYaml = dir ? readProfileYaml(dir) : null
  const aisaasJson = dir ? readJsonSafe(resolve(dir, 'aisaas.json')) : null
  const landingMeta = dir ? readLandingSeoMetadata(dir) : null
  const llmsTxt = dir ? readLlmsTxtSummary(dir) : null
  const pkgJson = dir ? readJsonSafe(resolve(dir, 'package.json')) : null

  const appId =
    opts.appId ??
    aisaasConfigTs?.projectId ??
    profileYaml?.projectId ??
    (typeof aisaasJson?.project_id === 'string' && aisaasJson.project_id.trim()
      ? aisaasJson.project_id.trim()
      : typeof aisaasJson?.app_id === 'string' && aisaasJson.app_id.trim()
        ? aisaasJson.app_id.trim()
        : dir
          ? basename(dir)
          : 'app')

  const name =
    aisaasConfigTs?.name ||
    profileYaml?.name ||
    (typeof aisaasJson?.name === 'string' && aisaasJson.name.trim()) ||
    (typeof linked?.name === 'string' && linked.name.trim()) ||
    (typeof pkgJson?.name === 'string' && pkgJson.name.trim().replace(/^@[^/]+\//, '')) ||
    appId

  const rawDomain =
    profileYaml?.domain ||
    (typeof aisaasJson?.domain === 'string' && aisaasJson.domain.trim()) ||
    (typeof linked?.domain === 'string' && linked.domain.trim()) ||
    null

  let baseUrl =
    opts.explicitUrl?.trim() ||
    aisaasConfigTs?.productionUrl ||
    (rawDomain ? `https://${rawDomain.replace(/^https?:\/\//i, '')}` : `https://${appId}.example.com`)
  if (!/^https?:\/\//i.test(baseUrl)) baseUrl = `https://${baseUrl}`
  baseUrl = baseUrl.replace(/\/+$/, '')

  let domain = rawDomain
  if (!domain) {
    try {
      domain = new URL(baseUrl).hostname
    } catch {
      domain = null
    }
  }

  let keyRoutes: string[] = ['/']
  let pricingUrl: string | null = aisaasConfigTs?.hasBilling ? `${baseUrl}/pricing` : null
  let graphHasMcp = false
  if (dir && existsSync(dir)) {
    try {
      const graph = compileAppGraph(dir)
      const extractRoute = (n: { name: string; meta: Record<string, unknown> }): string | null => {
        const candidate =
          typeof n.meta?.route === 'string'
            ? n.meta.route
            : typeof n.meta?.path === 'string'
              ? n.meta.path
              : n.name
        return typeof candidate === 'string' && candidate.startsWith('/') ? candidate : null
      }
      const pageRoutes = graph.nodes
        .filter((n) => n.kind === 'page')
        .map((n) => extractRoute(n))
        .filter((p): p is string => Boolean(p) && !/^\/(login|account|billing|api|admin)/i.test(p!))
      if (pageRoutes.length > 0) {
        keyRoutes = Array.from(new Set(pageRoutes)).slice(0, 8)
      }
      const hasPricing = graph.nodes.some((n) => {
        if (n.kind !== 'page') return false
        const route = extractRoute(n)
        return Boolean(route && /\/pricing/i.test(route))
      })
      if (hasPricing) {
        pricingUrl = `${baseUrl}/pricing`
      }
      graphHasMcp = graph.nodes.some((n) => {
        const route = extractRoute(n)
        return Boolean(route && /\/mcp\b/i.test(route))
      })
    } catch {
      // Non-fatal: continue with manifest/package metadata
    }
  }

  const jsonCapabilities = Array.isArray(aisaasJson?.capabilities)
    ? aisaasJson.capabilities
        .filter((c): c is string => typeof c === 'string')
        .map((c) => c.trim().toLowerCase())
    : []
  const jsonHasAiCapability = jsonCapabilities.includes('ai')
  const hasAiCapability = Boolean(
    aisaasConfigTs?.hasAiCapability || profileYaml?.hasAiCapability || jsonHasAiCapability,
  )
  const hasMcp = Boolean(
    aisaasConfigTs?.hasMcpCapability ||
      profileYaml?.hasMcpCapability ||
      jsonCapabilities.includes('mcp') ||
      graphHasMcp,
  )
  const hasExtension = Boolean(
    dir &&
      [
        resolve(dir, 'extension', 'manifest.json'),
        resolve(dir, 'chrome-extension', 'manifest.json'),
        resolve(dir, 'browser-extension', 'manifest.json'),
        resolve(dir, 'extensions', 'chrome', 'manifest.json'),
      ].some((p) => existsSync(p)),
  )
  const rawSiteType =
    opts.explicitSiteType ?? aisaasJson?.site_type ?? profileYaml?.siteType ?? aisaasConfigTs?.siteType
  const siteType: PromoteSiteType =
    !opts.explicitSiteType &&
    hasAiCapability &&
    (rawSiteType === undefined ||
      rawSiteType === null ||
      rawSiteType === 'tool' ||
      rawSiteType === 'tool-first')
      ? 'ai_tool'
      : normalizeSiteType(rawSiteType)

  const jsonTagline = isUsableCopy(aisaasJson?.tagline) ? aisaasJson.tagline.trim() : undefined
  const jsonDesc =
    (isUsableCopy(aisaasJson?.description) ? aisaasJson.description.trim() : undefined) ||
    (isUsableCopy(aisaasJson?.summary) ? aisaasJson.summary.trim() : undefined)
  const pkgDesc = isUsableCopy(pkgJson?.description) ? pkgJson.description.trim() : undefined

  // Priority: structured SEO metadata (aisaas.config.ts -> profile.yaml -> aisaas.json -> landing meta -> public/llms.txt -> package.json) strictly ahead of README prose
  const explicitTagline =
    aisaasConfigTs?.tagline ||
    profileYaml?.tagline ||
    jsonTagline ||
    landingMeta?.tagline ||
    llmsTxt?.tagline ||
    ''

  const seoDescription =
    aisaasConfigTs?.description ||
    profileYaml?.description ||
    jsonDesc ||
    landingMeta?.description ||
    llmsTxt?.description ||
    pkgDesc ||
    ''

  const readmeSummary = !seoDescription && !explicitTagline && dir ? readReadmeSummary(dir) : ''
  const rawTagline = explicitTagline || seoDescription || readmeSummary
  const rawSummary = seoDescription || explicitTagline || readmeSummary

  const tagline =
    rawTagline.length > 0
      ? smartTrimCopy(rawTagline, 155)
      : siteType === 'ai_tool'
        ? `${name}: fast browser-based AI workflow tool with instant zero-login preview.`
        : siteType === 'game_portal'
          ? `${name}: instant browser mini-games with zero install required.`
          : `${name}: fast, zero-login web utility built for instant results.`

  const summary =
    rawSummary.length > 0
      ? ensureSentenceEnding(smartTrimCopy(rawSummary, 360))
      : `${name} helps users get immediate value directly in the browser without forced signup walls. Core pages: ${keyRoutes.slice(0, 4).join(', ')}.`

  const ogImageUrl =
    dir && existsSync(resolve(dir, 'public', 'og.png'))
      ? `${baseUrl}/og.png`
      : dir && existsSync(resolve(dir, 'public', 'og-image.png'))
        ? `${baseUrl}/og-image.png`
        : `${baseUrl}/og.png`

  return {
    app_id: appId,
    name,
    domain,
    base_url: baseUrl,
    site_type: siteType,
    tagline,
    summary,
    key_routes: keyRoutes,
    og_image_url: ogImageUrl,
    pricing_url: pricingUrl,
    has_free_tier: true,
    has_mcp: hasMcp,
    has_extension: hasExtension,
  }
}

export function generatePromotionKit(
  app: PromoteAppContext,
  opts?: { campaign?: string; channels?: string[] },
) {
  const campaign = slugifyCampaign(opts?.campaign ?? `${app.app_id}-launch`)
  const requestedChannels = new Set(
    (opts?.channels ?? ['directory', 'x', 'reddit', 'producthunt', 'newsletter']).map((c) =>
      c.trim().toLowerCase(),
    ),
  )

  const links = {
    directory: buildTrackedUrl(app.base_url, { source: 'directory', medium: 'listing', campaign }),
    x: buildTrackedUrl(app.base_url, { source: 'x', medium: 'social', campaign }),
    reddit: buildTrackedUrl(app.base_url, { source: 'reddit', medium: 'community', campaign }),
    hackernews: buildTrackedUrl(app.base_url, { source: 'hackernews', medium: 'community', campaign }),
    producthunt: buildTrackedUrl(app.base_url, { source: 'producthunt', medium: 'launch', campaign }),
    newsletter: buildTrackedUrl(app.base_url, { source: 'newsletter', medium: 'outreach', campaign }),
  }

  const shortTagline = smartTrimCopy(app.tagline, 60)
  const mediumTagline = smartTrimCopy(app.tagline, 160)
  const shortTaglineClean = stripTrailingPeriod(shortTagline)
  const summaryClean = ensureSentenceEnding(app.summary)
  const routeHighlights = app.key_routes.slice(0, 4).join(', ')
  const capabilitiesSection = `Key capabilities & routes: ${routeHighlights}. Free instant access in the browser${app.pricing_url ? `; Pro plans at ${app.pricing_url}` : ''}.`

  const xTweets = [
    `Shipped ${app.name}: ${shortTaglineClean}.\n\nBuilt to work right in the browser with zero signup wall.\n\nTry it live: ${links.x}`,
    `Why we built it: existing tools bury simple workflows behind paywalls or slow forms.\n\nCore entry pages: ${routeHighlights}\n\nEverything runs on edge SSR for instant first paint.`,
    `If you try ${app.name}, reply with the #1 edge case that breaks or is missing — shipping fixes daily.\n\nLink: ${links.x}`,
  ].map((text, idx) => ({
    index: idx + 1,
    char_count: text.length,
    within_280: text.length <= 280,
    text,
  }))

  const assets: Record<string, unknown> = {}

  if (requestedChannels.has('directory')) {
    assets.directory_card = {
      name: app.name,
      short_tagline_60: shortTagline,
      tagline_160: mediumTagline,
      long_description: [summaryClean, capabilitiesSection].filter(Boolean).join('\n\n'),
      pricing_model: app.pricing_url ? 'Freemium' : 'Free',
      category:
        app.site_type === 'ai_tool'
          ? 'AI Productivity & Workflow'
          : app.site_type === 'game_portal'
            ? 'Browser Games / Casual'
            : 'Web Utilities & Productivity',
      submitted_url: links.directory,
      og_image_url: app.og_image_url,
    }
  }

  if (requestedChannels.has('x') || requestedChannels.has('twitter')) {
    assets.x_thread = {
      approval_required: 'A4_HUMAN',
      tracked_url: links.x,
      tweets: xTweets,
    }
  }

  if (requestedChannels.has('reddit')) {
    assets.reddit_post = {
      approval_required: 'A4_HUMAN',
      tracked_url: links.reddit,
      anti_spam_guidance:
        'Lead with the concrete workflow/problem you solved and invite critique. Disclose you built it; avoid superlatives.',
      title: `I built ${app.name} to solve a recurring workflow headache (${shortTaglineClean})`,
      body: [
        `Hey everyone — I kept running into friction with existing tools (slow UI, forced logins, or bloated setups), so I put together ${app.name}.`,
        '',
        `What it does: ${summaryClean}`,
        '',
        `You can test it directly with no account required here: ${links.reddit}`,
        '',
        'Would genuinely appreciate blunt feedback on what feels missing or clunky.',
      ].join('\n'),
    }
  }

  if (requestedChannels.has('producthunt')) {
    assets.product_hunt = {
      approval_required: 'A4_HUMAN',
      tracked_url: links.producthunt,
      tagline_60: shortTagline,
      maker_first_comment: [
        `Hi Product Hunt! Maker of ${app.name} here.`,
        '',
        `We built ${app.name} so you can get first value in seconds without hitting a signup wall (${routeHighlights}).`,
        '',
        `Try it free here: ${links.producthunt}`,
        'Drop any edge cases or feature requests below — I will be in the thread all day.',
      ].join('\n'),
    }
  }

  if (requestedChannels.has('newsletter')) {
    assets.newsletter_blurb = {
      approval_required: 'A4_HUMAN',
      tracked_url: links.newsletter,
      subject_line: `${app.name}: ${shortTaglineClean}`,
      blurb: `${app.name} — ${ensureSentenceEnding(mediumTagline)} Works right in the browser with no signup required: ${links.newsletter}`,
    }
  }

  return {
    app_id: app.app_id,
    campaign,
    base_url: app.base_url,
    site_type: app.site_type,
    utm_links: links,
    assets,
    next_steps: [
      `Track submissions with \`aisaaskit growth distribution add --project ${app.app_id} --env production --channel directory --target-name "<name>" --submitted-url "${links.directory}" --status submitted --json\``,
      `Find live high-intent conversations via \`aisaaskit growth promote radar --project ${app.app_id} --json\``,
    ],
  }
}

export type RadarCandidateKind = 'thread' | 'repository' | 'awesome_list'
export type RadarActionType = 'community_reply' | 'pr_submission' | 'competitor_research'

export interface RadarOpportunity {
  source: PainSignal['source']
  candidate_kind: RadarCandidateKind
  action_type: RadarActionType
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
  approval_required: 'A4_HUMAN'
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
  return `aisaas-cli/${CLI_VERSION} (promote-radar)`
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
  let lastOkEndpoint = ''

  const fetchEndpoint = async (ep: { label: string; url: string; headers: Record<string, string> }) => {
    attempts.push(ep.label)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetchImpl(ep.url, { headers: ep.headers, signal: controller.signal })
      if (!res.ok) {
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

  // Only supplement with archive index when at least one Reddit endpoint responded 200 with empty results
  if (hadOkEmpty) {
    const archive = await fetchEndpoint({
      label: 'api.pullpush.io',
      url: `https://api.pullpush.io/reddit/search/submission/?q=${encodeURIComponent(query)}&size=${limit}&sort=desc&sort_type=score`,
      headers: { accept: 'application/json', 'user-agent': userAgent },
    })
    if (archive && archive.length > 0) {
      return { ok: true, signals: archive, endpoint: 'api.pullpush.io' }
    }
    return { ok: true, signals: [], endpoint: lastOkEndpoint }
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
  opts: { nowMs: number; maxDays: number; relevance?: { relevant: boolean; relevance_score: number } },
): RadarOpportunity {
  const classification = classifyRadarCandidate(signal)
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
    approval_required: 'A4_HUMAN',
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
      scoreAndDraftRadarOpportunity(signal, opts.app, { nowMs, maxDays: days, relevance }),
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

export interface DistributionAssetRecord {
  asset_id?: string
  kind?: string
  channel?: string
  title?: string | null
  target_name?: string | null
  url?: string | null
  submitted_url?: string | null
  listing_url?: string | null
  status?: string
}

function resolveAssetLabel(asset: DistributionAssetRecord): string {
  const raw = asset.target_name ?? asset.title ?? asset.channel ?? asset.asset_id ?? ''
  return typeof raw === 'string' ? raw.trim() : ''
}

function resolveAssetUrl(asset: DistributionAssetRecord): string {
  const raw = asset.listing_url ?? asset.url ?? asset.submitted_url ?? ''
  return typeof raw === 'string' ? raw.trim() : ''
}

const GENERIC_CHANNEL_BUCKETS = new Set([
  'directory',
  'community',
  'store',
  'outreach',
  'referral',
  'social',
  'newsletter',
  'email',
  'blog',
  'other',
])

const CATALOG_TARGET_ALIASES: Readonly<Record<string, { aliases: readonly string[]; hosts: readonly string[] }>> = {
  saashub: {
    aliases: ['saashub'],
    hosts: ['saashub.com'],
  },
  alternativeto: {
    aliases: ['alternativeto', 'altto'],
    hosts: ['alternativeto.net'],
  },
  producthunt: {
    aliases: ['producthunt', 'ph'],
    hosts: ['producthunt.com'],
  },
  'show-hn': {
    aliases: ['showhn', 'hackernews', 'hackernewsshowhn', 'ycombinator', 'hn'],
    hosts: ['news.ycombinator.com'],
  },
  taaft: {
    aliases: ['taaft', 'theresanaiforthat'],
    hosts: ['theresanaiforthat.com'],
  },
  toolify: {
    aliases: ['toolify', 'toolifyai'],
    hosts: ['toolify.ai'],
  },
  futurepedia: {
    aliases: ['futurepedia', 'futurepediaio'],
    hosts: ['futurepedia.io'],
  },
  betalist: {
    aliases: ['betalist'],
    hosts: ['betalist.com'],
  },
  indiehackers: {
    aliases: ['indiehackers'],
    hosts: ['indiehackers.com'],
  },
  uneed: {
    aliases: ['uneed', 'uneedbest'],
    hosts: ['uneed.best'],
  },
  microlaunch: {
    aliases: ['microlaunch', 'microlaunchnet'],
    hosts: ['microlaunch.net'],
  },
  peerlist: {
    aliases: ['peerlist', 'peerlistlaunchpad'],
    hosts: ['peerlist.io'],
  },
  devhunt: {
    aliases: ['devhunt', 'devhuntorg'],
    hosts: ['devhunt.org'],
  },
  saasearch: {
    aliases: ['saasearch', 'saasearchio', 'saasearchlaunches'],
    hosts: ['saasearch.io'],
  },
  firstindexed: {
    aliases: ['firstindexed', 'firstindexedcom'],
    hosts: ['firstindexed.com'],
  },
  aitoolsmarketer: {
    aliases: ['aitoolsmarketer', 'aitoolsformarketers'],
    hosts: ['aitoolsmarketer.com'],
  },
  'glama-mcp': {
    aliases: ['glama', 'glamamcp', 'glamamcpdirectory'],
    hosts: ['glama.ai'],
  },
  'official-mcp-registry': {
    aliases: ['officialmcpregistry', 'mcpregistry', 'modelcontextprotocol'],
    hosts: ['registry.modelcontextprotocol.io'],
  },
  mcptry: {
    aliases: ['mcptry', 'mcptrycom'],
    hosts: ['mcptry.com'],
  },
  pulsemcp: {
    aliases: ['pulsemcp', 'pulsemcpcom'],
    hosts: ['pulsemcp.com'],
  },
  smithery: {
    aliases: ['smithery', 'smitheryai'],
    hosts: ['smithery.ai'],
  },
  mcpso: {
    aliases: ['mcpso'],
    hosts: ['mcp.so'],
  },
  extensionlaunch: {
    aliases: ['extensionlaunch', 'extensionlaunchcom'],
    hosts: ['extensionlaunch.com'],
  },
  'github-awesome': {
    aliases: ['githubawesome', 'githubawesomelists', 'githubawesomelistsnichepr', 'awesomelist', 'awesomelists', 'githubpr'],
    hosts: ['github.com'],
  },
  'itch-io': {
    aliases: ['itchio', 'itch', 'itchiohtml5webembed'],
    hosts: ['itch.io'],
  },
  crazygames: {
    aliases: ['crazygames', 'crazygamesdeveloperportal'],
    hosts: ['crazygames.com', 'developer.crazygames.com'],
  },
  poki: {
    aliases: ['poki', 'pokifordevelopers'],
    hosts: ['poki.com', 'developers.poki.com'],
  },
}

function normalizeTargetSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

function normalizeRootHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^(?:www|developers?|m)\./, '')
}

function matchAssetToCatalogTarget(
  asset: DistributionAssetRecord,
  entry: DirectoryTarget,
): boolean {
  const rule = CATALOG_TARGET_ALIASES[entry.id]
  const entryIdNorm = normalizeTargetSlug(entry.id)
  const entryNameNorm = normalizeTargetSlug(entry.name)
  const aliasSet = new Set<string>([entryIdNorm, entryNameNorm, ...(rule?.aliases ?? [])])
  const hostSet = new Set<string>(rule?.hosts.map(normalizeRootHost) ?? [])
  try {
    hostSet.add(normalizeRootHost(new URL(entry.submit_url).hostname))
  } catch {
    // ignore
  }

  const rawLabels = [asset.target_name, asset.title, asset.channel, asset.kind]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim())

  for (const label of rawLabels) {
    const norm = normalizeTargetSlug(label)
    if (!norm || GENERIC_CHANNEL_BUCKETS.has(norm)) continue
    if (aliasSet.has(norm)) return true
    if (entry.id === 'github-awesome' && (norm.includes('awesome') || norm === 'github' || norm === 'githubpr')) {
      return true
    }
    for (const alias of aliasSet) {
      if (alias.length >= 5 && norm.includes(alias)) return true
    }
  }

  const rawUrls = [asset.listing_url, asset.url, asset.submitted_url]
    .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
    .map((u) => u.trim())

  for (const rawUrl of rawUrls) {
    try {
      const parsed = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`)
      const host = normalizeRootHost(parsed.hostname)
      const hostMatched = Array.from(hostSet).some((h) => host === h || host.endsWith(`.${h}`))
      if (hostMatched) {
        if (entry.id === 'github-awesome') {
          const isAwesomePath = /awesome/i.test(parsed.pathname)
          const isGithubChannel = /^(?:github|github_pr)$/i.test(asset.channel ?? '')
          if (isAwesomePath || isGithubChannel) return true
        } else {
          return true
        }
      }
      const utmSource = parsed.searchParams.get('utm_source')
      if (utmSource) {
        const utmNorm = normalizeTargetSlug(utmSource)
        if (utmNorm && !GENERIC_CHANNEL_BUCKETS.has(utmNorm) && aliasSet.has(utmNorm)) {
          return true
        }
      }
    } catch {
      const lower = rawUrl.toLowerCase()
      if (Array.from(hostSet).some((h) => lower.includes(h))) {
        if (entry.id !== 'github-awesome' || lower.includes('awesome')) return true
      }
    }
  }

  return false
}

function hasMcpSignalInAssets(assets: DistributionAssetRecord[]): boolean {
  return assets.some((a) => {
    const joined = [a.channel, a.target_name, a.title, a.url, a.listing_url, a.submitted_url]
      .filter((v): v is string => typeof v === 'string')
      .join(' ')
      .toLowerCase()
    return /\b(mcp|glama|mcptry|modelcontextprotocol)\b|\/api\/mcp/.test(joined)
  })
}

function hasExtensionSignalInAssets(assets: DistributionAssetRecord[]): boolean {
  return assets.some((a) => {
    if (a.kind === 'store_extension') return true
    const joined = [a.channel, a.target_name, a.title, a.url, a.listing_url, a.submitted_url]
      .filter((v): v is string => typeof v === 'string')
      .join(' ')
      .toLowerCase()
    return /chromewebstore|chrome[_-]?web[_-]?store|extensionlaunch/.test(joined)
  })
}

export function isFreeTierEligibleTarget(entry: DirectoryTarget): boolean {
  if (entry.cost === 'paid') return false
  if (entry.free_tier_available === false) return false
  return true
}

export async function analyzePromotionGap(opts: {
  app: PromoteAppContext
  existingAssets: DistributionAssetRecord[]
  verifyLinks?: boolean
  freeOnly?: boolean
  fetchImpl?: FetchLike
}) {
  const fetchImpl = opts.fetchImpl ?? fetch
  const effectiveHasMcp = Boolean(opts.app.has_mcp || hasMcpSignalInAssets(opts.existingAssets))
  const effectiveHasExtension = Boolean(
    opts.app.has_extension || hasExtensionSignalInAssets(opts.existingAssets),
  )
  const baseCatalog = CURATED_PROMOTE_DIRECTORY.filter((entry) => {
    if (!entry.site_types.includes(opts.app.site_type)) return false
    if (entry.requires === 'mcp' && !effectiveHasMcp) return false
    if (entry.requires === 'extension' && !effectiveHasExtension) return false
    return true
  })
  const excludedByFreeOnly = opts.freeOnly
    ? baseCatalog
        .filter((entry) => !isFreeTierEligibleTarget(entry))
        .map((entry) => ({
          id: entry.id,
          name: entry.name,
          cost: entry.cost,
          free_tier_constraint: entry.free_tier_constraint ?? null,
          auth_gate: entry.auth_gate ?? null,
        }))
    : []
  const matchingCatalog = opts.freeOnly
    ? baseCatalog.filter((entry) => isFreeTierEligibleTarget(entry))
    : baseCatalog

  const matchedCatalogIds = new Set<string>()
  const matchedAssetIndices = new Set<number>()

  for (const entry of matchingCatalog) {
    for (let idx = 0; idx < opts.existingAssets.length; idx++) {
      if (matchAssetToCatalogTarget(opts.existingAssets[idx], entry)) {
        matchedCatalogIds.add(entry.id)
        matchedAssetIndices.add(idx)
      }
    }
  }

  const matchedTargets = matchingCatalog
    .filter((entry) => matchedCatalogIds.has(entry.id))
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      channel: entry.channel,
      priority: entry.priority,
    }))

  const unmatchedSubmitted = opts.existingAssets
    .filter((_, idx) => !matchedAssetIndices.has(idx))
    .map((asset) => ({
      target_name: resolveAssetLabel(asset) || 'unnamed_asset',
      channel: asset.channel ?? asset.kind ?? 'custom',
      url: resolveAssetUrl(asset) || null,
      status: asset.status ?? 'submitted',
    }))

  const missingTargets = matchingCatalog
    .filter((entry) => !matchedCatalogIds.has(entry.id))
    .map((entry) => {
      const trackedUrl = buildTrackedUrl(opts.app.base_url, {
        source: entry.id,
        medium: entry.channel,
        campaign: `${opts.app.app_id}-dir`,
      })
      return {
        ...entry,
        tracked_submit_url: trackedUrl,
        register_command: `aisaaskit growth distribution add --project ${opts.app.app_id} --env production --channel ${entry.channel === 'github' ? 'github_pr' : entry.channel} --target-name "${entry.name}" --submitted-url "${trackedUrl}" --status submitted --json`,
      }
    })

  const linkChecks: Array<{
    target_name: string
    url: string
    ok: boolean
    http_status: number | null
    error?: string
  }> = []

  if (opts.verifyLinks) {
    const urlsToVerify = opts.existingAssets
      .map((a) => ({
        target_name: resolveAssetLabel(a) || 'unnamed_asset',
        url: resolveAssetUrl(a),
      }))
      .filter((item) => /^https?:\/\//i.test(item.url))
      .slice(0, 15)

    const settled = await Promise.allSettled(
      urlsToVerify.map(async (item) => {
        try {
          assertSafePublicHttpUrl(item.url)
          const res = await fetchSafePublicUrl(
            item.url,
            { method: 'HEAD' },
            6000,
            fetchImpl,
          )
          return {
            target_name: item.target_name,
            url: item.url,
            ok: res.status >= 200 && res.status < 400,
            http_status: res.status,
          }
        } catch (err) {
          return {
            target_name: item.target_name,
            url: item.url,
            ok: false,
            http_status: null,
            error: (err as Error)?.message ?? String(err),
          }
        }
      }),
    )

    for (const r of settled) {
      if (r.status === 'fulfilled') linkChecks.push(r.value)
    }
  }

  const deadLinks = linkChecks.filter((c) => !c.ok)
  const catalogTotal = matchingCatalog.length
  const catalogMatchedCount = matchedTargets.length
  const unmatchedSubmittedCount = unmatchedSubmitted.length
  const missingCount = catalogTotal - catalogMatchedCount
  const coveragePct =
    catalogTotal > 0 ? Math.round((catalogMatchedCount / catalogTotal) * 100) : 100
  const coverageSummary =
    unmatchedSubmittedCount > 0
      ? `${catalogMatchedCount}/${catalogTotal} curated catalog targets covered (${coveragePct}%); ${unmatchedSubmittedCount} additional submission(s) are on custom/non-catalog channels.`
      : `${catalogMatchedCount}/${catalogTotal} curated catalog targets covered (${coveragePct}%).`

  return {
    app_id: opts.app.app_id,
    site_type: opts.app.site_type,
    catalog_total: catalogTotal,
    catalog_matched_count: catalogMatchedCount,
    unmatched_submitted_count: unmatchedSubmittedCount,
    submitted_total: opts.existingAssets.length,
    submitted_count: opts.existingAssets.length,
    missing_count: missingCount,
    coverage_pct: coveragePct,
    coverage_summary: coverageSummary,
    matched_targets: matchedTargets,
    unmatched_submitted: unmatchedSubmitted,
    missing_targets: missingTargets,
    ...(opts.freeOnly
      ? {
          free_only: true,
          excluded_by_free_only: excludedByFreeOnly,
        }
      : {}),
    ...(opts.verifyLinks
      ? {
          verified_links: linkChecks,
          dead_links_count: deadLinks.length,
          dead_links: deadLinks,
        }
      : {}),
  }
}

export interface PromoteRoiChannelRow {
  channel: string
  visitors: number
  conversions: number
  conversion_pct: number
  tracked_assets: number
  estimated_revenue_usd: number
  rpv_usd: number | null
  recommendation: 'SCALE' | 'OPTIMIZE' | 'PRUNE' | 'NO_TRAFFIC_YET'
}

export function computePromotionRoi(input: {
  appId: string
  windowDays: number
  channels: Array<{ channel: string; visitors: number; conversions: number; conversion_pct?: number }>
  distributions: DistributionAssetRecord[]
  totalRevenueUsd: number
  totalAiCostUsd: number
}) {
  const totalVisitors = input.channels.reduce((acc, c) => acc + Math.max(0, c.visitors), 0)
  const totalConversions = input.channels.reduce((acc, c) => acc + Math.max(0, c.conversions), 0)

  const distCountByBucket = new Map<string, number>()
  for (const d of input.distributions) {
    const bucket = normalizeDistributionBucket(d.kind ?? d.channel ?? 'referral')
    distCountByBucket.set(bucket, (distCountByBucket.get(bucket) ?? 0) + 1)
  }

  const rows: PromoteRoiChannelRow[] = input.channels.map((ch) => {
    const vis = Math.max(0, ch.visitors)
    const conv = Math.max(0, ch.conversions)
    const convPct = ch.conversion_pct ?? (vis > 0 ? Number(((conv / vis) * 100).toFixed(2)) : 0)
    const share =
      totalConversions > 0 ? conv / totalConversions : totalVisitors > 0 ? vis / totalVisitors : 0
    const estRev = Number((input.totalRevenueUsd * share).toFixed(2))
    const rpv = vis > 0 ? Number((estRev / vis).toFixed(4)) : null
    const trackedAssets = distCountByBucket.get(ch.channel.toLowerCase()) ?? 0

    let recommendation: PromoteRoiChannelRow['recommendation'] = 'OPTIMIZE'
    if (vis === 0) {
      recommendation = 'NO_TRAFFIC_YET'
    } else if (convPct >= 15 || (rpv !== null && rpv >= 0.05)) {
      recommendation = 'SCALE'
    } else if (vis >= 50 && conv === 0) {
      recommendation = 'PRUNE'
    }

    return {
      channel: ch.channel,
      visitors: vis,
      conversions: conv,
      conversion_pct: convPct,
      tracked_assets: trackedAssets,
      estimated_revenue_usd: estRev,
      rpv_usd: rpv,
      recommendation,
    }
  })

  rows.sort((a, b) => b.estimated_revenue_usd - a.estimated_revenue_usd || b.conversions - a.conversions || b.visitors - a.visitors)

  const directRow = rows.find((r) => r.channel.toLowerCase() === 'direct')
  const directSharePct =
    totalVisitors > 0 && directRow ? Number(((directRow.visitors / totalVisitors) * 100).toFixed(1)) : 0

  const blindSpots: string[] = []
  if (directSharePct >= 50) {
    blindSpots.push(
      `Direct traffic is ${directSharePct}% of total visitors — add standardized UTM links via \`aisaaskit growth promote kit\` to avoid attribution loss.`,
    )
  }
  if (input.distributions.length === 0) {
    blindSpots.push(
      'No external distribution assets registered yet — run `aisaaskit growth promote gap` to discover high-leverage directories.',
    )
  }
  if (input.totalRevenueUsd === 0 && totalVisitors >= 30) {
    blindSpots.push('Revenue is $0 across active traffic — check monetization/checkout funnel before scaling paid or outbound promo.')
  }

  return {
    app_id: input.appId,
    window_days: input.windowDays,
    summary: {
      total_visitors: totalVisitors,
      total_conversions: totalConversions,
      total_revenue_usd: Number(input.totalRevenueUsd.toFixed(2)),
      total_ai_cost_usd: Number(input.totalAiCostUsd.toFixed(4)),
      net_margin_usd: Number((input.totalRevenueUsd - input.totalAiCostUsd).toFixed(4)),
      portfolio_rpv_usd: totalVisitors > 0 ? Number((input.totalRevenueUsd / totalVisitors).toFixed(4)) : null,
      tracked_distributions: input.distributions.length,
    },
    channels: rows,
    blind_spots: blindSpots,
  }
}

function normalizeDistributionBucket(channel: string): string {
  const c = channel.trim().toLowerCase()
  if (
    c === 'directory' ||
    c === 'github_pr' ||
    c === 'outreach' ||
    c === 'newsletter' ||
    c === 'store' ||
    c === 'store_extension' ||
    c === 'chrome_web_store' ||
    c === 'chrome-web-store' ||
    c === 'gmail' ||
    c === 'email'
  ) {
    return 'referral'
  }
  if (
    c === 'reddit' ||
    c === 'x' ||
    c === 'twitter' ||
    c === 'community' ||
    c === 'producthunt' ||
    c === 'hackernews' ||
    c === 'indiehackers'
  ) {
    return 'social'
  }
  return c
}

async function fetchDashboardJsonOptional<T>(
  ctx: CommandContext,
  env: 'sandbox' | 'production',
  path: string,
  method: 'GET' | 'POST' = 'GET',
  body?: unknown,
): Promise<{ ok: true; data: T } | { ok: false; reason: string; status?: number }> {
  const creds = resolveControlPlaneCredentials(env)
  const flagUrl = getStringFlag(ctx.flags, 'url')?.trim()
  const flagToken = getStringFlag(ctx.flags, 'token')?.trim()
  const rawBaseUrl = (flagUrl || creds.dashboardUrl || '').trim()
  const token = (flagToken || creds.token || '').trim()

  if (!rawBaseUrl) {
    return { ok: false, reason: 'dashboard_url_not_configured' }
  }

  const baseUrl = assertSecureConsoleUrl(rawBaseUrl, {
    allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
  })

  if (!token) {
    return { ok: false, reason: 'auth_token_not_configured' }
  }

  const activeWorkspace = resolveActiveWorkspaceId(getStringFlag(ctx.flags, 'workspace'), {
    contextName: getStringFlag(ctx.flags, 'context'),
  })
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
    'User-Agent': `aisaas-cli/${CLI_VERSION}`,
    ...(activeWorkspace ? { 'X-Workspace-Id': activeWorkspace } : {}),
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      return { ok: false, reason: `HTTP ${res.status}`, status: res.status }
    }
    const text = await res.text()
    try {
      const json = (text ? JSON.parse(text) : {}) as T
      return { ok: true, data: json }
    } catch {
      return { ok: false, reason: 'invalid_json_response', status: res.status }
    }
  } catch (err) {
    return { ok: false, reason: (err as Error)?.message ?? String(err) }
  }
}

function resolvePromoteEnv(ctx: CommandContext): 'sandbox' | 'production' {
  const raw = (ctx.env ?? getStringFlag(ctx.flags, 'env') ?? 'production') as TargetEnv
  return raw === 'sandbox' ? 'sandbox' : 'production'
}

const PROMOTE_KIT_SPEC: CommandSpec = {
  id: 'growth.promote.kit',
  path: ['growth', 'promote', 'kit'],
  summary:
    'Generate multi-channel launch & creator promo kit (Directory card, X thread, Reddit post, Product Hunt, Newsletter) with standardized UTM links',
  risk: 'low',
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Local project directory' },
      'site-url': { type: 'string', description: 'Explicit site URL override (e.g. https://example.com)' },
      'site-type': { type: 'string', enum: ['tool', 'ai_tool', 'game_portal'], description: 'Site archetype override' },
      campaign: { type: 'string', description: 'UTM campaign slug (default: <project>-launch)' },
      channels: {
        type: 'string',
        description: 'Comma-separated channels: directory,x,reddit,producthunt,newsletter',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      app_id: { type: 'string' },
      campaign: { type: 'string' },
      utm_links: { type: 'object' },
      assets: { type: 'object' },
    },
  },
  useWhen: ['Preparing launch or feature-release promotional copy and UTM links across multiple creator channels'],
  avoidWhen: ['Posting directly to personal social accounts (this command generates reviewable drafts only)'],
  examples: [
    'aisaaskit growth promote kit --project shopguard --json',
    'aisaaskit growth promote kit --dir ./my-tool --campaign v2-release --channels directory,x,reddit --json',
  ],
}

const PROMOTE_RADAR_SPEC: CommandSpec = {
  id: 'growth.promote.radar',
  path: ['growth', 'promote', 'radar'],
  summary:
    'Scan live Reddit, Hacker News, and GitHub discussions for high-intent help threads and draft value-first A4-gated replies with UTM links',
  risk: 'low',
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  permissions: ['network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Local project directory' },
      query: { type: 'string', description: 'Primary problem/keyword query (defaults to project name/domain)' },
      competitor: { type: 'string', description: 'Optional competitor name to hunt switching-intent threads' },
      days: { type: 'number', description: 'Freshness boost window in days (default: 14)' },
      limit: { type: 'number', description: 'Max ranked opportunities to return (default: 10)' },
      'site-url': { type: 'string', description: 'Explicit site URL override for UTM links' },
      sources: {
        type: 'string',
        description: 'Comma-separated sources to scan: github,hn,reddit (default: github,hn,reddit)',
      },
      triage: {
        type: 'boolean',
        description: 'Push top high-intent opportunities into Console Action Center as A4 human-review items',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      app_id: { type: 'string' },
      filtered_irrelevant_count: { type: 'number' },
      filtered_zero_relevance: { type: 'array' },
      competitor_repos: { type: 'array' },
      opportunities: { type: 'array' },
      guardrail: { type: 'string' },
    },
  },
  useWhen: ['Finding real people currently asking for a solution your site solves, without cold-spamming'],
  avoidWhen: ['Auto-posting replies without human approval (always review drafts first)'],
  examples: [
    'aisaaskit growth promote radar --project shopguard --query "shopify compliance check" --json',
    'aisaaskit growth promote radar --project rankcraft --query "amazon listing audit" --competitor helium10 --limit 8 --json',
  ],
}

const PROMOTE_GAP_SPEC: CommandSpec = {
  id: 'growth.promote.gap',
  path: ['growth', 'promote', 'gap'],
  summary:
    'Diff tracked distribution submissions against curated high-DR directories/stores/awesome-lists and optionally verify live backlinks',
  risk: 'low',
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  permissions: ['dashboard.read', 'network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Local project directory' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target environment (default: production)' },
      'site-type': { type: 'string', enum: ['tool', 'ai_tool', 'game_portal'], description: 'Site archetype override' },
      'site-url': { type: 'string', description: 'Explicit site URL override' },
      verify: { type: 'boolean', description: 'Run live HTTP liveness check on already-submitted listing URLs' },
      'free-only': { type: 'boolean', description: 'Filter out paid-only or unreliable free-tier directories (e.g. Microlaunch, ExtensionLaunch)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      app_id: { type: 'string' },
      coverage_pct: { type: 'number' },
      missing_targets: { type: 'array' },
    },
  },
  useWhen: ['Auditing directory/store submission gaps and checking whether existing backlinks are still live'],
  avoidWhen: ['Recording a newly completed submission (use `aisaaskit growth distribution add`)'],
  examples: [
    'aisaaskit growth promote gap --project shopguard --env production --json',
    'aisaaskit growth promote gap --project chaos --site-type game_portal --verify --json',
  ],
}

const PROMOTE_ROI_SPEC: CommandSpec = {
  id: 'growth.promote.roi',
  path: ['growth', 'promote', 'roi'],
  summary:
    'Attribute visitors, core conversions, revenue, and RPV across promotion channels and distribution assets with blind-spot disclosure',
  risk: 'low',
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target environment (default: production)' },
      days: { type: 'number', description: 'Rolling attribution window in days (default: 7)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      app_id: { type: 'string' },
      summary: { type: 'object' },
      channels: { type: 'array' },
      blind_spots: { type: 'array' },
    },
  },
  useWhen: ['Measuring which promotion channels and directories actually drove conversions and revenue (RPV)'],
  avoidWhen: ['Debugging raw site bugs or indexing errors (use `aisaaskit growth diagnose`)'],
  examples: [
    'aisaaskit growth promote roi --project shopguard --days 14 --env production --json',
  ],
}

export function registerPromoteService(registry: CommandRegistry): void {
  registry.registerService('growth', 'builtin')

  registry.register(PROMOTE_KIT_SPEC, (ctx) => {
    const app = resolvePromoteAppContext({
      projectDir: ctx.projectDir ?? getStringFlag(ctx.flags, 'dir') ?? ctx.cwd,
      appId: ctx.project ?? getStringFlag(ctx.flags, 'project'),
      explicitUrl: getStringFlag(ctx.flags, 'site-url'),
      explicitSiteType: getStringFlag(ctx.flags, 'site-type'),
    })
    const campaign = getStringFlag(ctx.flags, 'campaign')
    const channelsRaw = getStringFlag(ctx.flags, 'channels')
    const channels = channelsRaw
      ? channelsRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined
    const kit = generatePromotionKit(app, { campaign, channels })
    return okResult('growth.promote.kit', kit)
  })

  registry.register(PROMOTE_RADAR_SPEC, async (ctx) => {
    const app = resolvePromoteAppContext({
      projectDir: ctx.projectDir ?? getStringFlag(ctx.flags, 'dir') ?? ctx.cwd,
      appId: ctx.project ?? getStringFlag(ctx.flags, 'project'),
      explicitUrl: getStringFlag(ctx.flags, 'site-url'),
    })
    const rawQueries = getArrayFlag(ctx.flags, 'query')
    const queryInput = rawQueries.length > 0 ? rawQueries : ctx.positionals.length > 0 ? [] : [app.name]
    const competitor = getStringFlag(ctx.flags, 'competitor')?.trim()
    const sourcesRaw = getStringFlag(ctx.flags, 'sources')
    const sources = sourcesRaw
      ? sourcesRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined
    const days = Number(getStringFlag(ctx.flags, 'days') ?? 14) || 14
    const limit = Number(getStringFlag(ctx.flags, 'limit') ?? 10) || 10
    const triage = getBooleanFlag(ctx.flags, 'triage')
    const env = resolvePromoteEnv(ctx)

    const report = await runPromoteRadar({
      app,
      query: queryInput,
      competitor,
      extraPositionals: ctx.positionals,
      sources,
      days,
      limit,
    })

    let triagedCount = 0
    const triageNotices: string[] = []
    if (triage && report.opportunities.length > 0) {
      const top = report.opportunities.filter((o) => o.intent_score >= 45).slice(0, 3)
      for (const opp of top) {
        const res = await fetchDashboardJsonOptional(
          ctx,
          env,
          controlApiPath('/action-center'),
          'POST',
          {
            project_id: app.app_id,
            env,
            kind: 'opportunity',
            title: `[Promote Radar] ${opp.source}: ${smartTrimCopy(opp.title, 90)}`,
            summary: `Intent ${opp.intent_score}/100 | URL: ${opp.url} | Draft: ${opp.reply_draft}`,
            severity: 'P3',
            autonomy_level: 'A4',
            dispatchable: false,
            dedup_key: `promote_radar:${app.app_id}:${opp.url}`,
            payload: {
              source: opp.source,
              url: opp.url,
              intent_score: opp.intent_score,
              tracked_landing_url: opp.tracked_landing_url,
              reply_draft: opp.reply_draft,
            },
          },
        )
        if (res.ok) triagedCount += 1
        else triageNotices.push(`triage_skipped:${res.reason}`)
      }
    }

    return okResult('growth.promote.radar', {
      ...report,
      ...(triage ? { triaged_a4_items: triagedCount } : {}),
    }, {
      notices: triageNotices.length > 0 ? triageNotices : undefined,
    })
  })

  registry.register(PROMOTE_GAP_SPEC, async (ctx) => {
    const app = resolvePromoteAppContext({
      projectDir: ctx.projectDir ?? getStringFlag(ctx.flags, 'dir') ?? ctx.cwd,
      appId: ctx.project ?? getStringFlag(ctx.flags, 'project'),
      explicitUrl: getStringFlag(ctx.flags, 'site-url'),
      explicitSiteType: getStringFlag(ctx.flags, 'site-type'),
    })
    const env = resolvePromoteEnv(ctx)
    const verifyLinks = getBooleanFlag(ctx.flags, 'verify')
    const freeOnly = getBooleanFlag(ctx.flags, 'free-only')

    const distRes = await fetchDashboardJsonOptional<{ assets?: DistributionAssetRecord[]; items?: DistributionAssetRecord[] }>(
      ctx,
      env,
      projectApiPath(app.app_id, env, '/distributions'),
    )
    const existingAssets = distRes.ok
      ? (distRes.data.assets ?? distRes.data.items ?? [])
      : []

    const gapReport = await analyzePromotionGap({
      app,
      existingAssets,
      verifyLinks,
      freeOnly,
    })

    return okResult('growth.promote.gap', {
      ...gapReport,
      env,
      offline_fallback: !distRes.ok,
    }, {
      notices: !distRes.ok
        ? [`Console distribution ledger unavailable (${distRes.reason}); showing full curated catalog.`]
        : undefined,
    })
  })

  registry.register(PROMOTE_ROI_SPEC, async (ctx) => {
    const appId = ctx.project ?? getStringFlag(ctx.flags, 'project')
    if (!appId) {
      throw new CliExecutionError({
        code: 'MISSING_PROJECT_ID',
        category: 'args',
        reason: 'Missing required `--project <id>` for `aisaaskit growth promote roi`.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Pass `--project <id>` or run inside a linked project repository.',
      })
    }
    const env = resolvePromoteEnv(ctx)
    const days = Math.max(1, Math.min(90, Number(getStringFlag(ctx.flags, 'days') ?? 7) || 7))

    const [sourceRes, distRes, revRes] = await Promise.all([
      fetchDashboardJsonOptional<{ rows?: Array<{ channel: string; visitors: number; conversions: number; conversion_pct?: number }> }>(
        ctx,
        env,
        projectApiPath(appId, env, `/breakdown?by=source&days=${days}`),
      ),
      fetchDashboardJsonOptional<{ assets?: DistributionAssetRecord[]; items?: DistributionAssetRecord[] }>(
        ctx,
        env,
        projectApiPath(appId, env, '/distributions'),
      ),
      fetchDashboardJsonOptional<{
        total_revenue_usd?: number
        revenue_usd?: number
        ai_usage_cost_usd?: number
        ai_cost_usd?: number
        layers?: { net_revenue_usd?: number; ai_usage_cost_usd?: number }
      }>(
        ctx,
        env,
        projectApiPath(appId, env, `/revenue?days=${days}`),
      ),
    ])

    if (!sourceRes.ok && !distRes.ok && !revRes.ok) {
      if (
        sourceRes.reason === 'dashboard_url_not_configured' ||
        sourceRes.reason === 'auth_token_not_configured'
      ) {
        throw authRequiredError({
          env,
          legacyCode:
            sourceRes.reason === 'dashboard_url_not_configured'
              ? 'MISSING_CONTROL_URL'
              : 'MISSING_CONTROL_TOKEN',
          missing: sourceRes.reason === 'dashboard_url_not_configured' ? ['url'] : ['token'],
        })
      }
      const statuses = [sourceRes.status, distRes.status, revRes.status].filter(
        (s): s is number => typeof s === 'number',
      )
      if (statuses.includes(401)) {
        throw createConsoleAuthHttpError({
          status: 401,
          env,
          endpoint: projectApiPath(appId, env, `/revenue?days=${days}`),
        })
      }
      if (statuses.includes(403)) {
        throw createConsoleAuthHttpError({
          status: 403,
          env,
          endpoint: projectApiPath(appId, env, `/revenue?days=${days}`),
        })
      }
      throw new CliExecutionError({
        code: 'CONTROL_PLANE_UNAVAILABLE',
        category: 'remote',
        reason: `Unable to reach AISaaS Console for promote roi (${sourceRes.reason}).`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable: true,
      })
    }

    const channels = sourceRes.ok && Array.isArray(sourceRes.data.rows) ? sourceRes.data.rows : []
    const distributions = distRes.ok ? (distRes.data.assets ?? distRes.data.items ?? []) : []
    const totalRevenueUsd = revRes.ok
      ? Number(
          revRes.data.total_revenue_usd ??
            revRes.data.revenue_usd ??
            revRes.data.layers?.net_revenue_usd ??
            0,
        ) || 0
      : 0
    const totalAiCostUsd = revRes.ok
      ? Number(
          revRes.data.ai_usage_cost_usd ??
            revRes.data.ai_cost_usd ??
            revRes.data.layers?.ai_usage_cost_usd ??
            0,
        ) || 0
      : 0

    const roi = computePromotionRoi({
      appId,
      windowDays: days,
      channels,
      distributions,
      totalRevenueUsd,
      totalAiCostUsd,
    })

    return okResult('growth.promote.roi', {
      ...roi,
      env,
    })
  })
}
