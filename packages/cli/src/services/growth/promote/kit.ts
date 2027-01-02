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

export const INTENT_POSITIVE_PATTERNS: ReadonlyArray<{ re: RegExp; weight: number; tag: string }> = [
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

export function sanitizeTrackingContent(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return cleaned || 'asset'
}

export function sanitizeTrackingPlacement(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 64)
  return cleaned
}

export function buildTrackedUrl(
  baseUrl: string,
  params: {
    path?: string
    source: string
    medium: string
    campaign: string
    content?: string
    placement?: string
  },
): string {
  const normalizedBase = /^https?:\/\//i.test(baseUrl) ? baseUrl : `https://${baseUrl}`
  const baseObj = new URL(normalizedBase)
  const url = params.path ? new URL(params.path, baseObj) : baseObj
  url.searchParams.set('utm_source', params.source)
  url.searchParams.set('utm_medium', params.medium)
  url.searchParams.set('utm_campaign', slugifyCampaign(params.campaign))
  if (params.content && params.content.trim()) {
    url.searchParams.set('utm_content', sanitizeTrackingContent(params.content))
  }
  if (params.placement && params.placement.trim()) {
    const cleanPlacement = sanitizeTrackingPlacement(params.placement)
    if (cleanPlacement) {
      url.searchParams.set('ak_pl', cleanPlacement)
    }
  }
  return url.toString()
}

export function readJsonSafe(filePath: string): Record<string, unknown> | null {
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

export function normalizeSiteType(raw: unknown): PromoteSiteType {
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

export function stripTrailingPeriod(raw: string): string {
  return raw.trim().replace(/\.+$/, '')
}

const TEMPLATE_BOILERPLATE_PATTERNS: readonly RegExp[] = [
  /^the analyzer accepts anonymous text\b/i,
  /^use node(?:\.js)? \d+\+? and pnpm \d+/i,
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
      const hasGameBlock = /\bgame\s*:\s*\{/.test(src) || /plugin-game|@aisaaskit\/game-sdk/.test(src)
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
        .filter(
          (p): p is string =>
            Boolean(p) &&
            !/^\/(login|account|billing|api|admin)/i.test(p!) &&
            !/[\[\]*]/.test(p!),
        )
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

  const ogCandidates: Array<{ path: string; url: string }> = dir
    ? [
        { path: resolve(dir, 'public', 'og-image.png'), url: `${baseUrl}/og-image.png` },
        { path: resolve(dir, 'public', 'og.png'), url: `${baseUrl}/og.png` },
        { path: resolve(dir, 'web', 'public', 'og-image.png'), url: `${baseUrl}/og-image.png` },
        { path: resolve(dir, 'web', 'public', 'og.png'), url: `${baseUrl}/og.png` },
      ]
    : []
  const ogImageUrl = ogCandidates.find((c) => existsSync(c.path))?.url ?? null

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

export interface GeneratePromotionKitOptions {
  campaign?: string
  channels?: string[]
  assetIds?: Partial<Record<string, string>>
  placements?: Partial<Record<string, string>>
}

function fitTweetWithin280(prefix: string, url: string): string {
  const suffix = url ? `\n\n${url}` : ''
  const maxPrefix = Math.max(20, 280 - suffix.length)
  const trimmedPrefix = prefix.length <= maxPrefix ? prefix : smartTrimCopy(prefix, maxPrefix)
  return `${trimmedPrefix}${suffix}`
}

export function generatePromotionKit(
  app: PromoteAppContext,
  opts?: GeneratePromotionKitOptions,
) {
  const campaign = slugifyCampaign(opts?.campaign ?? `${app.app_id}-launch`)
  const defaultChannels = [
    'directory',
    'x',
    'reddit',
    'producthunt',
    'newsletter',
    'github_rules_repo',
    'youtube',
  ]
  const requestedChannels = new Set(
    (opts?.channels ?? defaultChannels).map((c) => c.trim().toLowerCase()),
  )
  const assetIds = opts?.assetIds ?? {}
  const placements = opts?.placements ?? {}

  const links = {
    directory: buildTrackedUrl(app.base_url, {
      source: 'directory',
      medium: 'listing',
      campaign,
      content: assetIds.directory,
      placement: placements.directory,
    }),
    x: buildTrackedUrl(app.base_url, {
      source: 'x',
      medium: 'social',
      campaign,
      content: assetIds.x,
      placement: placements.x,
    }),
    x_reply_1: buildTrackedUrl(app.base_url, {
      source: 'x',
      medium: 'social',
      campaign,
      content: assetIds.x,
      placement: placements.x_reply_1 ?? 'reply_x_1',
    }),
    x_reply_2: buildTrackedUrl(app.base_url, {
      source: 'x',
      medium: 'social',
      campaign,
      content: assetIds.x,
      placement: placements.x_reply_2 ?? 'reply_x_2',
    }),
    reddit: buildTrackedUrl(app.base_url, {
      source: 'reddit',
      medium: 'community',
      campaign,
      content: assetIds.reddit,
      placement: placements.reddit,
    }),
    hackernews: buildTrackedUrl(app.base_url, {
      source: 'hackernews',
      medium: 'community',
      campaign,
      content: assetIds.hackernews,
      placement: placements.hackernews,
    }),
    producthunt: buildTrackedUrl(app.base_url, {
      source: 'producthunt',
      medium: 'launch',
      campaign,
      content: assetIds.producthunt,
      placement: placements.producthunt,
    }),
    newsletter: buildTrackedUrl(app.base_url, {
      source: 'newsletter',
      medium: 'outreach',
      campaign,
      content: assetIds.newsletter,
      placement: placements.newsletter,
    }),
    github_rules_repo: buildTrackedUrl(app.base_url, {
      source: 'github',
      medium: 'oss_rules',
      campaign,
      content: assetIds.github_rules_repo,
      placement: placements.github_rules_repo ?? 'readme_rules_cta',
    }),
    youtube: buildTrackedUrl(app.base_url, {
      source: 'youtube',
      medium: 'video',
      campaign,
      content: assetIds.youtube,
      placement: placements.youtube ?? 'sched_youtube',
    }),
    youtube_shorts: buildTrackedUrl(app.base_url, {
      source: 'youtube',
      medium: 'video',
      campaign,
      content: assetIds.youtube_shorts ?? assetIds.youtube,
      placement: placements.youtube_shorts ?? placements.youtube ?? 'sched_youtube',
    }),
  }

  const shortTagline = smartTrimCopy(app.tagline, 60)
  const mediumTagline = smartTrimCopy(app.tagline, 160)
  const shortTaglineClean = stripTrailingPeriod(shortTagline)
  const summaryClean = ensureSentenceEnding(app.summary)
  const safeKeyRoutes = app.key_routes.filter((r) => !/[\[\]*]/.test(r))
  const routeHighlights = (safeKeyRoutes.length > 0 ? safeKeyRoutes : ['/']).slice(0, 4).join(', ')
  const capabilitiesSection = `Key capabilities & routes: ${routeHighlights}. Free instant access in the browser${app.pricing_url ? `; Pro plans at ${app.pricing_url}` : ''}.`

  const xTweets = [
    fitTweetWithin280(
      `Shipped ${app.name}: ${shortTaglineClean}.\n\nBuilt to work right in the browser with zero signup wall.\n\nTry it live:`,
      links.x,
    ),
    smartTrimCopy(
      `Why we built it: existing tools bury simple workflows behind paywalls or slow forms.\n\nCore entry pages: ${routeHighlights}\n\nEverything runs on edge SSR for instant first paint.`,
      280,
    ),
    fitTweetWithin280(
      `If you try ${app.name}, reply with the #1 edge case that breaks or is missing — shipping fixes daily.`,
      links.x,
    ),
  ].map((text, idx) => ({
    index: idx + 1,
    char_count: text.length,
    within_280: text.length <= 280,
    text,
  }))

  const xColdStartMainText = smartTrimCopy(
    `Built ${app.name}: ${shortTaglineClean}.\n\nZero signup wall — paste your own input and get an instant structured result right in the browser.\n\nReply with your edge case and I will test it live.`,
    280,
  ).replace(/https?:\/\/\S+/gi, '').trim()
  const xColdStartReply1Text = fitTweetWithin280(
    `Try ${app.name} directly in the browser (no login required):`,
    links.x_reply_1,
  )
  const xColdStartReply2Text = fitTweetWithin280(
    `Core entry pages (${routeHighlights}) — drop any failing edge case below:`,
    links.x_reply_2,
  )

  const assets: Record<string, unknown> = {}

  if (requestedChannels.has('directory')) {
    assets.directory_card = {
      ...(assetIds.directory ? { asset_id: assetIds.directory } : {}),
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
      ...(assetIds.x ? { asset_id: assetIds.x } : {}),
      approval_required: 'A4_HUMAN',
      tracked_url: links.x,
      tweets: xTweets,
      cold_start_template: {
        strategy:
          '0-link main post to avoid X link suppression during cold start, followed by Reply #1 and Reply #2 carrying tracked UTM + ak_pl placement links',
        main_post: {
          has_external_link: /https?:\/\//i.test(xColdStartMainText),
          char_count: xColdStartMainText.length,
          within_280: xColdStartMainText.length <= 280,
          text: xColdStartMainText,
        },
        reply_1: {
          placement: placements.x_reply_1 ?? 'reply_x_1',
          tracked_url: links.x_reply_1,
          char_count: xColdStartReply1Text.length,
          within_280: xColdStartReply1Text.length <= 280,
          text: xColdStartReply1Text,
        },
        reply_2: {
          placement: placements.x_reply_2 ?? 'reply_x_2',
          tracked_url: links.x_reply_2,
          char_count: xColdStartReply2Text.length,
          within_280: xColdStartReply2Text.length <= 280,
          text: xColdStartReply2Text,
        },
      },
    }
  }

  if (requestedChannels.has('reddit')) {
    assets.reddit_post = {
      ...(assetIds.reddit ? { asset_id: assetIds.reddit } : {}),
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
      ...(assetIds.producthunt ? { asset_id: assetIds.producthunt } : {}),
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
      ...(assetIds.newsletter ? { asset_id: assetIds.newsletter } : {}),
      approval_required: 'A4_HUMAN',
      tracked_url: links.newsletter,
      subject_line: `${app.name}: ${shortTaglineClean}`,
      blurb: `${app.name} — ${ensureSentenceEnding(mediumTagline)} Works right in the browser with no signup required: ${links.newsletter}`,
    }
  }

  if (
    requestedChannels.has('github_rules_repo') ||
    requestedChannels.has('github') ||
    requestedChannels.has('rules_repo')
  ) {
    const repoName = `${slugifyCampaign(app.app_id)}-rules`
    assets.github_rules_repo = {
      ...(assetIds.github_rules_repo ? { asset_id: assetIds.github_rules_repo } : {}),
      kind: 'github_rules_repo',
      approval_required: 'A4_HUMAN',
      repo_name: repoName,
      description: `Open-source validation rules, checklists, and edge-case fixtures maintained alongside ${app.name}.`,
      topics: [slugifyCampaign(app.app_id), 'rules', 'checklist', 'validation', 'open-source'],
      tracked_url: links.github_rules_repo,
      files: ['README.md', 'rules/baseline.json', 'fixtures/sample-cases.json', 'LICENSE'],
      readme_template: [
        `# ${repoName}`,
        '',
        `Open-source ruleset and reproducible edge-case fixtures for **${app.name}** — ${shortTaglineClean}.`,
        '',
        `## Instant Browser Runner`,
        '',
        `Run these checks against your own input with zero login required: [${app.name}](${links.github_rules_repo})`,
        '',
        `## Included Rules`,
        '',
        `- \`rules/baseline.json\` — machine-readable rule definitions and severity tiers`,
        `- \`fixtures/sample-cases.json\` — reproducible passing and failing test cases`,
        '',
        `## Contributing`,
        '',
        `Open an issue or PR with a minimal failing fixture to add a new rule.`,
      ].join('\n'),
      rules_json_template: {
        schema_version: 1,
        project: app.app_id,
        runner_url: links.github_rules_repo,
        rules: [
          {
            id: `${slugifyCampaign(app.app_id)}-001`,
            severity: 'error',
            title: 'Baseline structural validation check',
            reference_url: links.github_rules_repo,
          },
        ],
      },
    }
  }

  const ytTitle = smartTrimCopy(`${app.name}: ${shortTaglineClean}`, 95)
  const ytShortsTitle = `${smartTrimCopy(`${app.name} in 20s — ${shortTaglineClean}`, 86)} #shorts`
  const ytHook = smartTrimCopy(`Stop doing this manually — ${shortTaglineClean}`, 90)
  const ytCta = smartTrimCopy(`Try ${app.name} free in your browser (no login required)`, 90)
  const ytTags = Array.from(
    new Set([
      slugifyCampaign(app.app_id),
      app.site_type === 'ai_tool'
        ? 'aitools'
        : app.site_type === 'game_portal'
          ? 'browsergames'
          : 'webtools',
      'saas',
      'demo',
      'workflow',
    ]),
  )
  const ytTitleEsc = ytTitle.replace(/"/g, '\\"')
  const ytShortsTitleEsc = ytShortsTitle.replace(/"/g, '\\"')
  const ytHookEsc = ytHook.replace(/"/g, '\\"')
  const ytRender16x9Cmd = `aisaaskit growth promote video --url ${app.base_url} --project ${app.app_id} --title "${ytTitleEsc}" --hook "${ytHookEsc}" --aspect 16:9 --render --json`
  const ytRender9x16Cmd = `aisaaskit growth promote video --url ${app.base_url} --project ${app.app_id} --title "${ytShortsTitleEsc}" --hook "${ytHookEsc}" --aspect 9:16 --render --json`
  const ytPublish16x9Cmd = `aisaaskit growth publish schedule --project ${app.app_id} --platform youtube --title "${ytTitleEsc}" --tracked-url "${links.youtube}" --media <public_https_mp4_url> --env production --json`
  const ytPublish9x16Cmd = `aisaaskit growth publish schedule --project ${app.app_id} --platform youtube --title "${ytShortsTitleEsc}" --tracked-url "${links.youtube_shorts}" --media <public_https_mp4_url> --env production --json`

  if (
    requestedChannels.has('youtube') ||
    requestedChannels.has('youtube_shorts') ||
    requestedChannels.has('video')
  ) {
    const ytDescription = [
      `${app.name} — ${ensureSentenceEnding(mediumTagline)}`,
      '',
      `Try it free right in your browser (zero login required): ${links.youtube}`,
      '',
      summaryClean,
      capabilitiesSection,
      '',
      `#${ytTags.join(' #')}`,
    ].join('\n')

    const ytShortsDescription = [
      `${shortTaglineClean}.`,
      '',
      `Try ${app.name} free (no login): ${links.youtube_shorts}`,
      '',
      `#shorts #${ytTags.join(' #')}`,
    ].join('\n')

    assets.youtube = {
      ...(assetIds.youtube ? { asset_id: assetIds.youtube } : {}),
      platform: 'youtube',
      aspect: '16:9',
      resolution: '1280x720',
      title: ytTitle,
      title_char_count: ytTitle.length,
      within_95: ytTitle.length <= 95,
      hook: ytHook,
      cta: ytCta,
      tracked_url: links.youtube,
      description: ytDescription,
      tags: ytTags,
      render_command: ytRender16x9Cmd,
      publish_command: ytPublish16x9Cmd,
      publish_draft_command: ytPublish16x9Cmd.replace('--platform youtube ', '--platform youtube_draft '),
    }

    assets.youtube_shorts = {
      ...(assetIds.youtube_shorts || assetIds.youtube
        ? { asset_id: assetIds.youtube_shorts ?? assetIds.youtube }
        : {}),
      platform: 'youtube',
      format: 'shorts',
      aspect: '9:16',
      resolution: '1080x1920',
      title: ytShortsTitle,
      title_char_count: ytShortsTitle.length,
      within_95: ytShortsTitle.length <= 95,
      hook: ytHook,
      cta: ytCta,
      tracked_url: links.youtube_shorts,
      description: ytShortsDescription,
      tags: ['shorts', ...ytTags],
      render_command: ytRender9x16Cmd,
      publish_command: ytPublish9x16Cmd,
      publish_draft_command: ytPublish9x16Cmd.replace('--platform youtube ', '--platform youtube_draft '),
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
      `Render YouTube promo videos via \`${ytRender16x9Cmd}\` (16:9 demo) or \`${ytRender9x16Cmd}\` (9:16 Shorts)`,
      `Publish rendered MP4 to YouTube via \`${ytPublish16x9Cmd}\``,
    ],
  }
}

