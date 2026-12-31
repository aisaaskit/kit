import {
  CompiledClientValidator,
  CompiledServerWhitelist,
  EventBatchAck,
  EventBatchAckSchema,
  EventBatchRequestSchema,
  FirstPartyEvent,
  FirstPartyEventSchema,
  TargetEnv,
  TrafficClass,
  UsageCostRecord,
} from '@aisaaskit/core'
import { resolveFetchImpl } from './_fetch.js'
import { parseOAuthUtmCookie, type OAuthAttributionPayload } from './auth.js'

export interface EdgeCfMetadata {
  country?: string
  asn?: number
  asOrganization?: string
}

export interface TrafficClassifierConfig {
  internalVisitorPrefixes?: readonly string[]
  qaUtmSources?: readonly string[]
  internalAsns?: readonly number[]
  botAsns?: readonly number[]
  botAsOrgPatterns?: readonly RegExp[]
  passiveEvents?: readonly string[]
  previewDwellThresholdMs?: number
}

const DEFAULT_INTERNAL_VISITOR_PREFIXES = [
  'internal-',
  'qa-',
  'test-',
  'ephemeral-',
] as const

export const DEFAULT_QA_UTM_SOURCES = ['qa', 'internal', 'playwright', 'patrol', 'synthetic'] as const

export const FIRST_CLASS_ATTRIBUTION_CHANNELS = [
  'direct',
  'organic_search',
  'ai_referral',
  'social',
  'referral',
  'email',
  'paid',
  'mcp',
  'chrome_extension',
  'internal',
  'other',
] as const

export type AttributionChannel = (typeof FIRST_CLASS_ATTRIBUTION_CHANNELS)[number]

export interface AttributionChannelSignals {
  channel?: string | null
  utmSource?: string | null
  firstTouchUtmSource?: string | null
  utmMedium?: string | null
  referrer?: string | null
  path?: string | null
  eventName?: string | null
  origin?: string | null
  clientHeader?: string | null
  isInternal?: boolean
  props?: Record<string, unknown>
}

const ATTRIBUTION_CHANNEL_ALIASES: Readonly<Record<string, AttributionChannel>> = {
  direct: 'direct',
  none: 'direct',
  organic: 'organic_search',
  organic_search: 'organic_search',
  search: 'organic_search',
  ai: 'ai_referral',
  ai_referral: 'ai_referral',
  social: 'social',
  referral: 'referral',
  email: 'email',
  newsletter: 'email',
  paid: 'paid',
  cpc: 'paid',
  ppc: 'paid',
  mcp: 'mcp',
  mcp_server: 'mcp',
  'mcp-server': 'mcp',
  remote_mcp: 'mcp',
  'remote-mcp': 'mcp',
  model_context_protocol: 'mcp',
  glama: 'mcp',
  smithery: 'mcp',
  mcp_registry: 'mcp',
  chrome_extension: 'chrome_extension',
  'chrome-extension': 'chrome_extension',
  cws: 'chrome_extension',
  chrome_web_store: 'chrome_extension',
  'chrome-web-store': 'chrome_extension',
  extension: 'chrome_extension',
  browser_extension: 'chrome_extension',
  'browser-extension': 'chrome_extension',
  internal: 'internal',
  qa: 'internal',
  other: 'other',
}

const AI_REFERRAL_SOURCES = new Set([
  'chatgpt',
  'openai',
  'claude',
  'anthropic',
  'perplexity',
  'gemini',
  'copilot',
  'grok',
  'deepseek',
  'you.com',
  'phind',
])

const ORGANIC_SEARCH_SOURCES = new Set([
  'google',
  'bing',
  'duckduckgo',
  'yahoo',
  'baidu',
  'yandex',
  'ecosia',
  'brave',
  'kagi',
  'startpage',
])

const SOCIAL_SOURCES = new Set([
  'x',
  'twitter',
  'reddit',
  'linkedin',
  'facebook',
  'instagram',
  'tiktok',
  'youtube',
  'threads',
  'bluesky',
  'bsky',
  'hackernews',
  'hn',
  'producthunt',
  'indiehackers',
  'github',
])

const EMAIL_SOURCES = new Set(['email', 'newsletter', 'substack', 'mailchimp', 'beehiiv', 'convertkit'])

const PAID_MEDIUMS = new Set(['cpc', 'ppc', 'paid', 'paid_social', 'paid_search', 'display', 'ads', 'ad'])

export function normalizeAttributionChannel(raw?: string | null): AttributionChannel | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return null
  return ATTRIBUTION_CHANNEL_ALIASES[normalized] ?? null
}

function classifyUtmSourceToken(
  rawSource: string,
  utmMedium?: string | null,
): AttributionChannel | null {
  const token = rawSource.trim().toLowerCase()
  if (!token) return null
  if (DEFAULT_QA_UTM_SOURCES.includes(token as (typeof DEFAULT_QA_UTM_SOURCES)[number])) {
    return 'internal'
  }
  const normalized = normalizeAttributionChannel(token)
  if (normalized === 'mcp' || normalized === 'chrome_extension' || normalized === 'internal') {
    return normalized
  }
  const med = utmMedium?.trim().toLowerCase()
  if (med && PAID_MEDIUMS.has(med)) {
    return 'paid'
  }
  if (AI_REFERRAL_SOURCES.has(token)) return 'ai_referral'
  if (ORGANIC_SEARCH_SOURCES.has(token)) return 'organic_search'
  if (SOCIAL_SOURCES.has(token)) return 'social'
  if (EMAIL_SOURCES.has(token)) return 'email'
  return null
}

function matchesHost(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

const GOOGLE_SEARCH_HOST_RE = /^(?:www\.|m\.)?google\.[a-z.]+$/
const YANDEX_SEARCH_HOST_RE = /^(?:www\.|m\.)?yandex\.[a-z.]+$/

function classifyReferrerUrl(rawReferrer: string): AttributionChannel | null {
  const trimmed = rawReferrer.trim()
  if (!trimmed) return null
  if (/^chrome-extension:\/\//i.test(trimmed)) return 'chrome_extension'
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    const pathname = parsed.pathname.toLowerCase()
    if (
      host === 'chromewebstore.google.com' ||
      (host === 'chrome.google.com' && pathname.startsWith('/webstore'))
    ) {
      return 'chrome_extension'
    }
    if (
      matchesHost(host, 'chatgpt.com') ||
      matchesHost(host, 'openai.com') ||
      matchesHost(host, 'claude.ai') ||
      matchesHost(host, 'perplexity.ai') ||
      matchesHost(host, 'gemini.google.com') ||
      matchesHost(host, 'copilot.microsoft.com')
    ) {
      return 'ai_referral'
    }
    if (
      matchesHost(host, 'glama.ai') ||
      matchesHost(host, 'smithery.ai') ||
      matchesHost(host, 'registry.modelcontextprotocol.io')
    ) {
      return 'mcp'
    }
    if (
      GOOGLE_SEARCH_HOST_RE.test(host) ||
      matchesHost(host, 'bing.com') ||
      matchesHost(host, 'duckduckgo.com') ||
      matchesHost(host, 'search.yahoo.com') ||
      matchesHost(host, 'baidu.com') ||
      YANDEX_SEARCH_HOST_RE.test(host) ||
      matchesHost(host, 'ecosia.org')
    ) {
      return 'organic_search'
    }
    if (
      host === 't.co' ||
      matchesHost(host, 'twitter.com') ||
      matchesHost(host, 'x.com') ||
      matchesHost(host, 'reddit.com') ||
      matchesHost(host, 'linkedin.com') ||
      matchesHost(host, 'news.ycombinator.com') ||
      matchesHost(host, 'producthunt.com') ||
      matchesHost(host, 'youtube.com') ||
      matchesHost(host, 'facebook.com') ||
      matchesHost(host, 'github.com')
    ) {
      return 'social'
    }
    return 'referral'
  } catch {
    return null
  }
}

/**
 * Resolve a first-class attribution channel with explicit recognition for `mcp` and `chrome_extension`
 * (via UTM params, `Origin: chrome-extension://...`, `X-AISaaS-Client`, route path, or server-side event name)
 * so they never fall into generic `other` / `direct` buckets.
 */
export function resolveAttributionChannel(
  signals: AttributionChannelSignals,
): AttributionChannel {
  if (signals.isInternal) return 'internal'

  const propChannel =
    typeof signals.props?.channel === 'string' && signals.props.channel.trim().length > 0
      ? signals.props.channel.trim()
      : undefined
  const propUtmSource =
    typeof signals.props?.utm_source === 'string' && signals.props.utm_source.trim().length > 0
      ? signals.props.utm_source.trim()
      : undefined
  const propFirstTouch =
    typeof signals.props?.first_touch_utm_source === 'string' &&
    signals.props.first_touch_utm_source.trim().length > 0
      ? signals.props.first_touch_utm_source.trim()
      : undefined
  const propUtmMedium =
    typeof signals.props?.utm_medium === 'string' && signals.props.utm_medium.trim().length > 0
      ? signals.props.utm_medium.trim()
      : undefined
  const utmMedium =
    (typeof signals.utmMedium === 'string' && signals.utmMedium.trim().length > 0
      ? signals.utmMedium.trim()
      : undefined) ?? propUtmMedium

  const utmCandidates = [
    signals.utmSource,
    signals.firstTouchUtmSource,
    propUtmSource,
    propFirstTouch,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim())

  // 0. QA / internal UTM sources ALWAYS win before explicit channel, Origin, or clientHeader
  for (const candidate of utmCandidates) {
    if (
      DEFAULT_QA_UTM_SOURCES.includes(
        candidate.toLowerCase() as (typeof DEFAULT_QA_UTM_SOURCES)[number],
      )
    ) {
      return 'internal'
    }
  }

  // 1. Explicit channel (treating empty string as unset)
  const rawChannel =
    (typeof signals.channel === 'string' && signals.channel.trim().length > 0
      ? signals.channel.trim()
      : undefined) ?? propChannel
  const explicit = normalizeAttributionChannel(rawChannel)
  if (explicit && explicit !== 'other') return explicit

  // 2. Origin / client header signals for Chrome Extension & MCP
  const origin = signals.origin?.trim().toLowerCase() ?? ''
  if (origin.startsWith('chrome-extension://')) return 'chrome_extension'

  const clientHeader = signals.clientHeader?.trim().toLowerCase() ?? ''
  if (
    clientHeader.startsWith('extension/') ||
    clientHeader === 'extension' ||
    clientHeader.startsWith('chrome-extension/') ||
    clientHeader.startsWith('chrome_extension/')
  ) {
    return 'chrome_extension'
  }
  if (clientHeader.startsWith('mcp/') || clientHeader === 'mcp') {
    return 'mcp'
  }

  // 3. UTM source / first-touch UTM source
  for (const candidate of utmCandidates) {
    const matched = classifyUtmSourceToken(candidate, utmMedium)
    if (matched) return matched
  }

  // 4. Server-side MCP / Extension event name or endpoint path signals
  const eventName = signals.eventName?.trim().toLowerCase() ?? ''
  if (eventName.startsWith('mcp_') || eventName.startsWith('mcp.')) {
    return 'mcp'
  }
  if (eventName.startsWith('extension_') || eventName.startsWith('chrome_extension_')) {
    return 'chrome_extension'
  }

  const path = signals.path?.trim().toLowerCase() ?? ''
  if (path === '/api/mcp' || path.startsWith('/api/mcp/') || path === '/mcp' || path.startsWith('/mcp/')) {
    return 'mcp'
  }

  // 5. Referrer URL
  const ref =
    (typeof signals.referrer === 'string' && signals.referrer.trim().length > 0
      ? signals.referrer.trim()
      : undefined) ??
    (typeof signals.props?.referrer === 'string' && signals.props.referrer.trim().length > 0
      ? signals.props.referrer.trim()
      : undefined)
  if (ref) {
    const refChannel = classifyReferrerUrl(ref)
    if (refChannel) return refChannel
  }

  if (utmCandidates.length > 0) return 'other'
  return 'direct'
}

export const ACQUISITION_TYPES = [
  'seo',
  'geo',
  'directory',
  'social',
  'community_reply',
  'outreach',
  'user_share',
  'hub_referral',
  'mcp',
  'chrome_extension',
  'email',
  'paid',
  'direct',
  'other',
] as const

export type AcquisitionType = (typeof ACQUISITION_TYPES)[number]

export interface AcquisitionTypeSignals extends AttributionChannelSignals {
  acquisitionType?: string | null
  utmContent?: string | null
  placement?: string | null
  firstTouchContentId?: string | null
  refShareId?: string | null
  utmCampaign?: string | null
}

const ACQUISITION_TYPE_ALIASES: Readonly<Record<string, AcquisitionType>> = {
  seo: 'seo',
  organic: 'seo',
  organic_search: 'seo',
  search: 'seo',
  geo: 'geo',
  ai: 'geo',
  ai_referral: 'geo',
  ai_search: 'geo',
  directory: 'directory',
  listing: 'directory',
  launch_directory: 'directory',
  social: 'social',
  community_reply: 'community_reply',
  'community-reply': 'community_reply',
  reply: 'community_reply',
  outreach: 'outreach',
  cold_outreach: 'outreach',
  cold_email: 'outreach',
  cold_dm: 'outreach',
  outbound: 'outreach',
  user_share: 'user_share',
  'user-share': 'user_share',
  peer_share: 'user_share',
  share_artifact: 'user_share',
  hub_referral: 'hub_referral',
  'hub-referral': 'hub_referral',
  aisaaskit_hub: 'hub_referral',
  aisaas_hub: 'hub_referral',
  persona_hub: 'hub_referral',
  mcp: 'mcp',
  mcp_server: 'mcp',
  'mcp-server': 'mcp',
  chrome_extension: 'chrome_extension',
  'chrome-extension': 'chrome_extension',
  cws: 'chrome_extension',
  email: 'email',
  newsletter: 'email',
  paid: 'paid',
  cpc: 'paid',
  ppc: 'paid',
  direct: 'direct',
  none: 'direct',
  other: 'other',
}

const USER_SHARE_SOURCES = new Set([
  'share_artifact',
  'user_share',
  'peer_share',
  'share',
])

const USER_SHARE_MEDIUMS = new Set([
  'viral_footer',
  'share',
  'user_share',
  'peer_share',
])

const HUB_REFERRAL_SOURCES = new Set([
  'aisaaskit_hub',
  'hub_referral',
  'aisaas_hub',
  'persona_hub',
  'hub',
])

const HUB_REFERRAL_MEDIUMS = new Set([
  'hub_referral',
  'hub_handoff',
  'hub_card',
  'hub',
])

const COMMUNITY_REPLY_MEDIUMS = new Set([
  'community_reply',
  'reply',
  'comment',
  'thread_reply',
])

const OUTREACH_SOURCES = new Set([
  'outreach',
  'cold_outreach',
  'cold_email',
  'dm_outreach',
  'outbound',
])

const OUTREACH_MEDIUMS = new Set([
  'outreach',
  'cold_email',
  'cold_dm',
  'outbound',
  'dm',
])

const DIRECTORY_SOURCES = new Set([
  'directory',
  'toolify',
  'theresanaiforthat',
  'taaft',
  'futurepedia',
  'futuretools',
  'aitoolsdirectory',
  'topai',
  'alternativeto',
  'g2',
  'capterra',
  'getapp',
  'trustpilot',
  'saasworthy',
  'saashub',
  'betalist',
  'uneed',
  'microlaunch',
  'tinylaunch',
  'fazier',
  'launchingnext',
  'startupstash',
  'crunchbase',
  'producthunt',
  'product_hunt',
  'appsumo',
  'indiepage',
  'openalternative',
  'devhunt',
  'aitoolnet',
  'aixploria',
  'insidr',
])

const DIRECTORY_MEDIUMS = new Set(['directory', 'listing', 'launch_directory', 'catalog'])

const DIRECTORY_REFERRER_DOMAINS = [
  'toolify.ai',
  'theresanaiforthat.com',
  'futurepedia.io',
  'futuretools.io',
  'alternativeto.net',
  'g2.com',
  'capterra.com',
  'getapp.com',
  'saashub.com',
  'betalist.com',
  'uneed.best',
  'microlaunch.net',
  'fazier.com',
  'producthunt.com',
  'devhunt.org',
  'aixploria.com',
  'openalternative.co',
  'topai.tools',
] as const

export function normalizeAcquisitionType(raw?: string | null): AcquisitionType | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return null
  return ACQUISITION_TYPE_ALIASES[normalized] ?? null
}

function readSignalString(
  primary: string | null | undefined,
  props: Record<string, unknown> | undefined,
  ...propKeys: string[]
): string | undefined {
  if (typeof primary === 'string' && primary.trim().length > 0) {
    return primary.trim()
  }
  if (!props) return undefined
  for (const key of propKeys) {
    const val = props[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
  }
  return undefined
}

function classifyReferrerForAcquisitionType(
  rawReferrer: string,
): 'hub_referral' | 'directory' | null {
  const trimmed = rawReferrer.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    if (matchesHost(host, 'aisaaskit.app')) {
      return 'hub_referral'
    }
    for (const domain of DIRECTORY_REFERRER_DOMAINS) {
      if (matchesHost(host, domain)) {
        return 'directory'
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * Resolve a dual-flywheel `AcquisitionType` from UTM, placement (`ak_pl`), share attribution
 * (`ref_share_id`), referrer, headers, and fallback `resolveAttributionChannel` signals.
 * Keeps `FIRST_CLASS_ATTRIBUTION_CHANNELS` & `resolveAttributionChannel` 100% unchanged.
 */
export function resolveAcquisitionType(signals: AcquisitionTypeSignals): AcquisitionType {
  const props = signals.props

  // 0. Explicit canonical acquisition_type
  const rawExplicit = readSignalString(signals.acquisitionType, props, 'acquisition_type')
  const explicit = normalizeAcquisitionType(rawExplicit)
  if (explicit && explicit !== 'other') {
    return explicit
  }

  const utmSource = readSignalString(signals.utmSource, props, 'utm_source')?.toLowerCase()
  const firstTouchUtmSource = readSignalString(
    signals.firstTouchUtmSource,
    props,
    'first_touch_utm_source',
  )?.toLowerCase()
  const utmMedium = readSignalString(signals.utmMedium, props, 'utm_medium')?.toLowerCase()
  const utmCampaign = readSignalString(signals.utmCampaign, props, 'utm_campaign')?.toLowerCase()
  const utmContent = readSignalString(signals.utmContent, props, 'utm_content')?.toLowerCase()
  const placement = readSignalString(signals.placement, props, 'placement', 'ak_pl')?.toLowerCase()
  const refShareId = readSignalString(signals.refShareId, props, 'ref_share_id', 'share_id')
  const referrer = readSignalString(signals.referrer, props, 'referrer')

  const sourceTokens = [utmSource, firstTouchUtmSource].filter((v): v is string => Boolean(v))

  // 1. User viral share (`ref_share_id`, `share_artifact`, `viral_footer`, `share_*` placement)
  if (
    refShareId ||
    sourceTokens.some((s) => USER_SHARE_SOURCES.has(s)) ||
    (utmMedium && USER_SHARE_MEDIUMS.has(utmMedium)) ||
    (placement && (placement.startsWith('share_') || placement.startsWith('viral_')))
  ) {
    return 'user_share'
  }

  // 2. Hub referral (`aisaaskit_hub`, `hub_referral`, `hub_*` placement, `aisaaskit.app` referrer)
  if (
    sourceTokens.some((s) => HUB_REFERRAL_SOURCES.has(s)) ||
    (utmMedium && HUB_REFERRAL_MEDIUMS.has(utmMedium)) ||
    (placement && placement.startsWith('hub_'))
  ) {
    return 'hub_referral'
  }

  // 3. Paid acquisition medium (`cpc`, `ppc`, `paid`, etc.)
  if (utmMedium && PAID_MEDIUMS.has(utmMedium)) {
    return 'paid'
  }

  // 4. Community reply (`reply_*` placement / content or reply medium — checked BEFORE generic social)
  if (
    (placement &&
      (placement.startsWith('reply_') || placement === 'reply' || placement === 'community_reply')) ||
    (utmMedium && COMMUNITY_REPLY_MEDIUMS.has(utmMedium)) ||
    sourceTokens.includes('community_reply') ||
    (utmContent && utmContent.startsWith('reply_'))
  ) {
    return 'community_reply'
  }

  // 5. Outbound outreach (cold email / cold DM / flagship snapshot outreach — BEFORE generic email/social)
  if (
    sourceTokens.some((s) => OUTREACH_SOURCES.has(s)) ||
    (utmMedium && OUTREACH_MEDIUMS.has(utmMedium)) ||
    (placement &&
      (placement.startsWith('outreach_') ||
        placement.startsWith('dm_') ||
        placement.startsWith('cold_'))) ||
    (utmCampaign && (utmCampaign.startsWith('outreach_') || utmCampaign.startsWith('cold_')))
  ) {
    return 'outreach'
  }

  // 6. AI & SaaS directories / launch listings (checked BEFORE generic social/referral)
  if (
    sourceTokens.some((s) => DIRECTORY_SOURCES.has(s)) ||
    (utmMedium && DIRECTORY_MEDIUMS.has(utmMedium)) ||
    (placement && (placement.startsWith('directory_') || placement.startsWith('listing_')))
  ) {
    return 'directory'
  }

  // 7. Direct `seo` / `geo` source tags
  if (sourceTokens.includes('geo')) return 'geo'
  if (sourceTokens.includes('seo')) return 'seo'

  // 8. Referrer host check for hub / directory domains
  if (referrer) {
    const refSpecial = classifyReferrerForAcquisitionType(referrer)
    if (refSpecial) return refSpecial
  }

  // 9. Delegate to canonical attribution channel mapping
  const channel = resolveAttributionChannel(signals)
  switch (channel) {
    case 'organic_search':
      return 'seo'
    case 'ai_referral':
      return 'geo'
    case 'mcp':
      return 'mcp'
    case 'chrome_extension':
      return 'chrome_extension'
    case 'social':
      return 'social'
    case 'email':
      return 'email'
    case 'paid':
      return 'paid'
    case 'direct':
      return 'direct'
    case 'referral':
    case 'internal':
    case 'other':
    default:
      return 'other'
  }
}

const DEFAULT_BOT_AS_ORG_PATTERNS: readonly RegExp[] = [
  /amazon/i,
  /aws/i,
  /google cloud/i,
  /googlebot/i,
  /microsoft corporation/i,
  /azure/i,
  /digitalocean/i,
  /hetzner/i,
  /ovh/i,
  /linode/i,
  /akamai/i,
  /vultr/i,
  /alibaba/i,
  /tencent cloud/i,
  /crawler|spider|headless|scraper/i,
]

export const DEFAULT_BOT_USER_AGENT_PATTERNS: readonly RegExp[] = [
  /headlesschrome/i,
  /\bheadless\b/i,
  /\bplaywright\b/i,
  /\bpuppeteer\b/i,
  /\bphantomjs\b/i,
  /\bselenium\b/i,
  /\bwebdriver\b/i,
  /\blighthouse\b/i,
  /googlebot/i,
  /bingbot/i,
  /yandexbot/i,
  /baiduspider/i,
  /duckduckbot/i,
  /applebot/i,
  /ahrefsbot/i,
  /semrushbot/i,
  /gptbot/i,
  /claudebot/i,
  /perplexitybot/i,
  /oai-searchbot/i,
  /google-inspectiontool/i,
  /facebookexternalhit/i,
  /slackbot/i,
  /discordbot/i,
  /\bcrawler\b/i,
  /\bspider\b/i,
  /\bscraper\b/i,
  /\b(?:curl|wget|undici|python-requests|go-http-client|axios|node-fetch|libwww-perl|httpie)\b/i,
]

export function isBotUserAgent(
  userAgent?: string | null,
  patterns: readonly RegExp[] = DEFAULT_BOT_USER_AGENT_PATTERNS,
): boolean {
  if (!userAgent || typeof userAgent !== 'string') return false
  const trimmed = userAgent.trim()
  if (!trimmed) return false
  return patterns.some((pattern) => pattern.test(trimmed))
}

/**
 * Unauthenticated MCP directory health checks (`initialize` / `tools/list`) emit
 * high-frequency `mcp_handshake` events without a personal API key (`auth_mode !== 'api_key'`).
 * Default these protocol probes to `bot` so they never pollute human funnels or hourly leakage.
 */
export function isUnauthenticatedMcpHandshake(
  eventName?: string | null,
  props?: Record<string, unknown> | null,
): boolean {
  if (typeof eventName !== 'string' || eventName.trim().toLowerCase() !== 'mcp_handshake') {
    return false
  }
  const rawAuthMode =
    typeof props?.auth_mode === 'string'
      ? props.auth_mode
      : typeof props?.authMode === 'string'
        ? props.authMode
        : ''
  return rawAuthMode.trim().toLowerCase() !== 'api_key'
}

export interface TrafficClassification {
  traffic: TrafficClass
  is_internal: boolean
  reasons: string[]
  suppressGa4: boolean
}

export interface ClassifyRequestSignals {
  visitorId: string
  eventName?: string
  userAgent?: string
  utmSource?: string
  firstTouchUtmSource?: string
  props?: Record<string, unknown>
  url?: string
  headers?: Headers | Record<string, string | undefined>
  cf?: EdgeCfMetadata
}

/**
 * 5-layer anti-bot & QA classifier:
 * Layer 1: visitor_id prefix match (internal/qa/test/visitor-/ephemeral-)
 * Layer 2: QA utm_source + first_touch_utm_source + internal=1 query/header/cookie
 * Layer 3: Unforgeable edge request.cf (country / asn / as_org) internal & cloud/crawler ASN detection
 * Layer 4: <2s passive-only preview/render crawler detection (session-level)
 * Layer 5: page_engaged human visitor gate (session-level)
 */
export function classifyTrafficEvent(
  signals: ClassifyRequestSignals,
  config: TrafficClassifierConfig = {},
): TrafficClassification {
  const reasons: string[] = []
  let isInternal = false
  let isBot = false

  // Layer 1: visitor_id prefix exclusion
  const prefixes = config.internalVisitorPrefixes ?? DEFAULT_INTERNAL_VISITOR_PREFIXES
  const vidLower = signals.visitorId.toLowerCase()
  for (const prefix of prefixes) {
    if (vidLower.startsWith(prefix.toLowerCase())) {
      isInternal = true
      reasons.push(`layer1_visitor_prefix:${prefix}`)
      break
    }
  }

  // Layer 2: QA utm_source + first_touch_utm_source + internal=1 / QA headers/cookies
  const qaSources = new Set((config.qaUtmSources ?? DEFAULT_QA_UTM_SOURCES).map((s) => s.toLowerCase()))
  const propsFirstTouch =
    typeof signals.props?.first_touch_utm_source === 'string'
      ? signals.props.first_touch_utm_source
      : undefined

  const utmCandidates = [
    signals.utmSource,
    signals.firstTouchUtmSource,
    propsFirstTouch,
  ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)

  for (const utm of utmCandidates) {
    if (qaSources.has(utm.trim().toLowerCase())) {
      isInternal = true
      reasons.push(`layer2_qa_utm:${utm.toLowerCase()}`)
    }
  }

  const checkUrlForQaSignals = (rawUrl: string, sourcePrefix: 'url' | 'referer') => {
    try {
      const parsed = new URL(rawUrl, 'https://example.invalid')
      for (const [rawKey, rawVal] of parsed.searchParams.entries()) {
        const key = rawKey.trim().toLowerCase()
        const val = rawVal.trim().toLowerCase()
        if (key === 'internal' && val === '1') {
          isInternal = true
          reasons.push(`layer2_${sourcePrefix === 'referer' ? 'referer_' : ''}internal_query_param`)
        } else if (key === 'qa' && (val === '1' || val === 'true')) {
          isInternal = true
          reasons.push(`layer2_${sourcePrefix === 'referer' ? 'referer_' : ''}qa_query_param`)
        } else if (key === 'utm_source' && qaSources.has(val)) {
          isInternal = true
          reasons.push(`layer2_${sourcePrefix}_utm:${val}`)
        }
      }
    } catch {
      // ignore invalid URL
    }
  }

  if (signals.url) {
    checkUrlForQaSignals(signals.url, 'url')
  }

  let headerUserAgent: string | undefined
  if (signals.headers) {
    const hdrs = signals.headers
    const getHeader = (name: string): string | undefined => {
      if (hdrs instanceof Headers) return hdrs.get(name) ?? undefined
      const key = Object.keys(hdrs).find((k) => k.toLowerCase() === name.toLowerCase())
      return key ? hdrs[key] : undefined
    }
    if (getHeader('x-aisaas-qa') === '1' || getHeader('x-internal-qa') === '1') {
      isInternal = true
      reasons.push('layer2_qa_header')
    }
    const cookie = getHeader('cookie')
    if (cookie && /(?:^|;\s*)aisaas_qa=1(?:;|$)/.test(cookie)) {
      isInternal = true
      reasons.push('layer2_qa_cookie')
    }
    const referer = getHeader('referer')
    if (referer) {
      checkUrlForQaSignals(referer, 'referer')
    }
    headerUserAgent = getHeader('user-agent')
  }

  // Layer 3a: Unauthenticated MCP handshake probes & known headless/crawler UAs
  if (isUnauthenticatedMcpHandshake(signals.eventName, signals.props)) {
    isBot = true
    reasons.push('layer3_unauthenticated_mcp_handshake')
  }
  const effectiveUserAgent =
    signals.userAgent ??
    headerUserAgent ??
    (typeof signals.props?.user_agent === 'string'
      ? signals.props.user_agent
      : typeof signals.props?.ua === 'string'
        ? signals.props.ua
        : undefined)
  if (isBotUserAgent(effectiveUserAgent)) {
    isBot = true
    reasons.push('layer3_bot_user_agent')
  }

  const hasNormalBrowserUa =
    typeof effectiveUserAgent === 'string' &&
    /mozilla\/5\.0/i.test(effectiveUserAgent) &&
    !isBotUserAgent(effectiveUserAgent)

  // Layer 3: Unforgeable edge request.cf ASN / AS Org tagging
  if (signals.cf) {
    const internalAsns = new Set(config.internalAsns ?? [])
    const botAsns = new Set(config.botAsns ?? [])
    const botPatterns = config.botAsOrgPatterns ?? DEFAULT_BOT_AS_ORG_PATTERNS

    if (signals.cf.asn !== undefined && internalAsns.has(signals.cf.asn)) {
      isInternal = true
      reasons.push(`layer3_internal_asn:${signals.cf.asn}`)
    } else if (signals.cf.asn !== undefined && botAsns.has(signals.cf.asn)) {
      isBot = true
      reasons.push(`layer3_bot_asn:${signals.cf.asn}`)
    } else if (signals.cf.asOrganization) {
      for (const pattern of botPatterns) {
        if (pattern.test(signals.cf.asOrganization)) {
          // Apple iCloud Private Relay exits via Akamai ASNs with real Safari/Mozilla/5.0 UAs;
          // do not classify as bot solely on /akamai/i when a normal non-bot browser UA is present.
          if (pattern.source.toLowerCase() === 'akamai' && hasNormalBrowserUa) {
            continue
          }
          isBot = true
          reasons.push(`layer3_bot_as_org:${signals.cf.asOrganization}`)
          break
        }
      }
    }
  }

  const traffic: TrafficClass = isInternal ? 'internal' : isBot ? 'bot' : 'human'
  return {
    traffic,
    is_internal: isInternal,
    reasons,
    suppressGa4: traffic !== 'human',
  }
}

export interface SessionEventSummary {
  event_name: string
  occurred_at: string
  traffic?: TrafficClass
  is_internal?: boolean
}

export interface SessionQualityVerdict {
  traffic: TrafficClass
  isPassivePreviewBot: boolean
  isEngagedHuman: boolean
  dwellMs: number
  reasons: string[]
}

/**
 * Layer 4 (<2s passive-only preview crawler) + Layer 5 (`page_engaged` human gate).
 */
export function evaluateSessionQuality(
  events: readonly SessionEventSummary[],
  passiveEvents: readonly string[],
  options: { previewDwellThresholdMs?: number; engagedEventName?: string } = {},
): SessionQualityVerdict {
  const thresholdMs = options.previewDwellThresholdMs ?? 2000
  const engagedEventName = options.engagedEventName ?? 'page_engaged'
  const passiveSet = new Set(passiveEvents)
  const reasons: string[] = []

  if (events.length === 0) {
    return {
      traffic: 'bot',
      isPassivePreviewBot: true,
      isEngagedHuman: false,
      dwellMs: 0,
      reasons: ['empty_session'],
    }
  }

  const timestamps = events
    .map((e) => Date.parse(e.occurred_at))
    .filter((t) => !Number.isNaN(t))
    .sort((a, b) => a - b)
  const dwellMs = timestamps.length >= 2 ? timestamps[timestamps.length - 1] - timestamps[0] : 0

  if (events.some((e) => e.is_internal || e.traffic === 'internal')) {
    reasons.push('contains_internal_traffic')
    return {
      traffic: 'internal',
      isPassivePreviewBot: false,
      isEngagedHuman: false,
      dwellMs,
      reasons,
    }
  }

  if (events.some((e) => e.traffic === 'bot')) {
    reasons.push('contains_edge_bot_traffic')
    return {
      traffic: 'bot',
      isPassivePreviewBot: false,
      isEngagedHuman: false,
      dwellMs,
      reasons,
    }
  }

  const allPassive = events.every((e) => passiveSet.has(e.event_name))
  const isPassivePreviewBot = allPassive && dwellMs < thresholdMs
  if (isPassivePreviewBot) {
    reasons.push(`layer4_passive_under_${thresholdMs}ms`)
    return {
      traffic: 'bot',
      isPassivePreviewBot: true,
      isEngagedHuman: false,
      dwellMs,
      reasons,
    }
  }

  const hasEngaged = events.some((e) => e.event_name === engagedEventName)
  if (!hasEngaged) {
    reasons.push(`layer5_missing_${engagedEventName}`)
  }

  return {
    traffic: 'human',
    isPassivePreviewBot: false,
    isEngagedHuman: hasEngaged,
    dwellMs,
    reasons,
  }
}

export interface AnalyticsIngestOptions {
  whitelist: CompiledServerWhitelist
  /**
   * Authoritative Worker runtime environment (e.g. from `c.env.ENVIRONMENT`).
   * When provided, overwrites any client-supplied `event.env` to prevent cross-env contamination.
   */
  env?: TargetEnv
  classifierConfig?: TrafficClassifierConfig
  onAccept: (events: FirstPartyEvent[]) => Promise<void> | void
  dedupStore?: Set<string>
  maxDedupEntries?: number
  maxBodyBytes?: number
}

const DEFAULT_MAX_DEDUP_ENTRIES = 50_000
const DEFAULT_MAX_ANALYTICS_BODY_BYTES = 256 * 1024

/**
 * First-party same-origin `POST /e` handler.
 * Validates against compiled `defineTracking` whitelist, enriches with unforgeable `request.cf`,
 * runs the 5-layer classifier, and deduplicates by `project_id + env + event_id`.
 */
export function createAnalyticsIngestHandler(options: AnalyticsIngestOptions) {
  const dedup = options.dedupStore ?? new Set<string>()
  const maxDedupEntries = Math.max(1, Math.floor(options.maxDedupEntries ?? DEFAULT_MAX_DEDUP_ENTRIES))
  const maxBodyBytes = Math.max(1, Math.floor(options.maxBodyBytes ?? DEFAULT_MAX_ANALYTICS_BODY_BYTES))
  const textEncoder = new TextEncoder()

  return async (request: Request, cfOverride?: EdgeCfMetadata): Promise<Response> => {
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
        status: 405,
        headers: { 'content-type': 'application/json' },
      })
    }

    const contentLengthHeader = request.headers.get('content-length')
    if (contentLengthHeader) {
      const declaredBytes = Number.parseInt(contentLengthHeader, 10)
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBodyBytes) {
        return new Response(JSON.stringify({ error: 'Payload too large' }), {
          status: 413,
          headers: { 'content-type': 'application/json' },
        })
      }
    }

    let rawJson: unknown
    try {
      const rawText = await request.text()
      if (textEncoder.encode(rawText).byteLength > maxBodyBytes) {
        return new Response(JSON.stringify({ error: 'Payload too large' }), {
          status: 413,
          headers: { 'content-type': 'application/json' },
        })
      }
      rawJson = JSON.parse(rawText)
    } catch {
      return new Response(JSON.stringify({ error: 'Invalid JSON payload' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })
    }

    const batchCandidate =
      typeof rawJson === 'object' && rawJson !== null && 'events' in rawJson
        ? rawJson
        : { events: [rawJson] }

    const parsedBatch = EventBatchRequestSchema.safeParse(batchCandidate)
    if (!parsedBatch.success) {
      return new Response(
        JSON.stringify({ error: 'Invalid event batch', issues: parsedBatch.error.issues }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }

    const cf = cfOverride ?? (request as Request & { cf?: EdgeCfMetadata }).cf
    const accepted: string[] = []
    const duplicates: string[] = []
    const rejected: Array<{ event_id: string; reason: string }> = []
    const toPersist: FirstPartyEvent[] = []
    const pendingDedupKeys: string[] = []
    const seenInBatch = new Set<string>()

    for (const evt of parsedBatch.data.events) {
      const validation = options.whitelist.validate(evt.event_name, evt.props, 'client')
      if (!validation.ok) {
        rejected.push({ event_id: evt.event_id, reason: validation.error ?? 'validation_failed' })
        continue
      }

      const authoritativeEnv = options.env ?? evt.env
      const dedupKey = `${evt.project_id}:${authoritativeEnv}:${evt.event_id}`
      if (dedup.has(dedupKey) || seenInBatch.has(dedupKey)) {
        duplicates.push(evt.event_id)
        continue
      }

      const classification = classifyTrafficEvent(
        {
          visitorId: evt.visitor_id,
          eventName: evt.event_name,
          utmSource: evt.utm_source,
          firstTouchUtmSource: evt.first_touch_utm_source,
          props: validation.data,
          url: request.url,
          headers: request.headers,
          cf,
        },
        options.classifierConfig,
      )

      const validatedProps = { ...(validation.data ?? evt.props) }
      const resolvedChannel = resolveAttributionChannel({
        utmSource: evt.utm_source,
        firstTouchUtmSource: evt.first_touch_utm_source,
        referrer:
          typeof validatedProps.referrer === 'string'
            ? validatedProps.referrer
            : request.headers.get('referer'),
        path: evt.path,
        eventName: evt.event_name,
        origin: request.headers.get('origin'),
        clientHeader: request.headers.get('x-aisaas-client'),
        isInternal: evt.is_internal || classification.is_internal,
        props: validatedProps,
      })
      const isFirstClassChannel =
        resolvedChannel === 'mcp' || resolvedChannel === 'chrome_extension'
      const nonEmptyPropChannel =
        typeof validatedProps.channel === 'string' && validatedProps.channel.trim().length > 0
          ? validatedProps.channel.trim()
          : undefined
      if (resolvedChannel === 'internal') {
        validatedProps.channel = 'internal'
      } else if (isFirstClassChannel && !nonEmptyPropChannel) {
        validatedProps.channel = resolvedChannel
      }
      const rawUtmSource = evt.utm_source?.trim() || undefined
      const effectiveUtmSource =
        rawUtmSource ?? (isFirstClassChannel ? resolvedChannel : undefined)
      const isInternal =
        evt.is_internal || classification.is_internal || resolvedChannel === 'internal'
      const traffic = isInternal ? 'internal' : classification.traffic
      const rawAcquisitionType = evt.acquisition_type?.trim() || undefined
      const resolvedAcquisitionType =
        (rawAcquisitionType
          ? normalizeAcquisitionType(rawAcquisitionType) ?? rawAcquisitionType
          : undefined) ??
        resolveAcquisitionType({
          utmSource: effectiveUtmSource,
          firstTouchUtmSource: evt.first_touch_utm_source,
          utmContent: evt.utm_content,
          placement: evt.placement,
          firstTouchContentId: evt.first_touch_content_id,
          refShareId: evt.ref_share_id,
          referrer:
            typeof validatedProps.referrer === 'string'
              ? validatedProps.referrer
              : request.headers.get('referer'),
          path: evt.path,
          eventName: evt.event_name,
          origin: request.headers.get('origin'),
          clientHeader: request.headers.get('x-aisaas-client'),
          isInternal,
          props: validatedProps,
        })

      const enriched: FirstPartyEvent = FirstPartyEventSchema.parse({
        ...evt,
        env: authoritativeEnv,
        utm_source: effectiveUtmSource,
        acquisition_type: resolvedAcquisitionType,
        props: validatedProps,
        is_internal: isInternal,
        traffic,
        country: cf?.country ?? evt.country,
        asn: cf?.asn ?? evt.asn,
        as_org: cf?.asOrganization ?? evt.as_org,
      })

      seenInBatch.add(dedupKey)
      pendingDedupKeys.push(dedupKey)
      accepted.push(enriched.event_id)
      toPersist.push(enriched)
    }

    if (toPersist.length > 0) {
      await options.onAccept(toPersist)
    }

    // Only commit dedup keys AFTER onAccept succeeds so transient storage failures can be retried
    for (const key of pendingDedupKeys) {
      while (dedup.size >= maxDedupEntries) {
        const oldest = dedup.values().next().value
        if (oldest === undefined) break
        dedup.delete(oldest)
      }
      dedup.add(key)
    }

    const ack: EventBatchAck = EventBatchAckSchema.parse({ accepted, duplicates, rejected })
    return new Response(JSON.stringify(ack), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
}

export interface AnalyticsClientOptions {
  endpoint?: string
  projectId: string
  env: TargetEnv
  actorKey: string
  visitorId: string
  validator: CompiledClientValidator
  fetchImpl?: typeof fetch
  sendBeaconImpl?: (url: string, data?: BodyInit | null) => boolean
  getVisibilityState?: () => DocumentVisibilityState
}

/**
 * Browser client helper:
 * - Same-origin `POST /e`
 * - Non-unload: `fetch('/e', { method: 'POST', keepalive: true })`
 * - `visibilityState === 'hidden'` (or unload): falls back to `navigator.sendBeacon('/e', blob)`
 */
export function createAnalyticsClient(options: AnalyticsClientOptions) {
  const endpoint = options.endpoint ?? '/e'

  return {
    async track(
      eventName: string,
      props: Record<string, unknown> = {},
      meta: {
        path?: string
        operationId?: string
        utmSource?: string
        firstTouchUtmSource?: string
        unload?: boolean
      } = {},
    ): Promise<{ sent: boolean; transport: 'fetch' | 'sendBeacon' | 'rejected'; error?: string }> {
      const check = options.validator.validate(eventName, props)
      if (!check.ok) {
        return { sent: false, transport: 'rejected', error: check.error }
      }

      const payload: FirstPartyEvent = FirstPartyEventSchema.parse({
        event_id: `evt_${crypto.randomUUID().replace(/-/g, '')}`,
        project_id: options.projectId,
        env: options.env,
        event_name: eventName,
        occurred_at: new Date().toISOString(),
        actor_key: options.actorKey,
        visitor_id: options.visitorId,
        operation_id: meta.operationId,
        path: meta.path ?? '/',
        utm_source: meta.utmSource,
        first_touch_utm_source: meta.firstTouchUtmSource,
        props: check.data ?? props,
      })

      const body = JSON.stringify({ events: [payload] })
      const visibility = options.getVisibilityState
        ? options.getVisibilityState()
        : typeof document !== 'undefined'
          ? document.visibilityState
          : 'visible'

      const shouldUseBeacon = meta.unload === true || visibility === 'hidden'
      if (shouldUseBeacon) {
        const beaconFn =
          options.sendBeaconImpl ??
          (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function'
            ? navigator.sendBeacon.bind(navigator)
            : undefined)
        if (beaconFn) {
          const blob = new Blob([body], { type: 'application/json' })
          const ok = beaconFn(endpoint, blob)
          return { sent: ok, transport: 'sendBeacon' }
        }
      }

      const fetchFn = resolveFetchImpl(options.fetchImpl)
      const res = await fetchFn(endpoint, {
        method: 'POST',
        keepalive: true,
        headers: { 'content-type': 'application/json' },
        body,
      })
      return { sent: res.ok, transport: 'fetch' }
    },
  }
}

export interface RecordServerEventInput {
  whitelist: CompiledServerWhitelist
  projectId: string
  env: TargetEnv
  eventName: string
  actorKey: string
  visitorId?: string
  operationId?: string
  path?: string
  utmSource?: string
  firstTouchUtmSource?: string
  channel?: AttributionChannel
  props?: Record<string, unknown>
  isInternal?: boolean
  /** Optional incoming Request (used for QA/Bot classification, URL utm/path extraction, and `request.cf`). */
  request?: Request
  /** Optional HTTP headers bag when `request` is not passed directly. */
  headers?: Headers | Record<string, string | undefined>
  /** Optional request URL string when `request` is not passed directly. */
  url?: string
  /** Optional edge Cloudflare metadata (`country`, `asn`, `asOrganization`). */
  cf?: EdgeCfMetadata
  /** Optional custom classifier configuration for `classifyTrafficEvent()`. */
  classifierConfig?: TrafficClassifierConfig
  sink: (event: FirstPartyEvent) => Promise<void> | void
  waitUntil?: (promise: Promise<unknown>) => void
}

/**
 * Non-browser server-side event writer (for Chrome extensions, Remote MCP, REST APIs).
 * Validates against compiled `serverWhitelist`, runs `classifyTrafficEvent()` when request/header/cf
 * signals are present (guaranteeing QA hits force `traffic: 'internal'` and are never masked by a
 * default `utm_source: 'mcp_server'`), and writes asynchronously via `ctx.waitUntil` when provided.
 */
export async function recordServerEvent(
  input: RecordServerEventInput,
): Promise<{ ok: boolean; event?: FirstPartyEvent; error?: string }> {
  const check = input.whitelist.validate(input.eventName, input.props ?? {}, 'server')
  if (!check.ok) {
    return { ok: false, error: check.error }
  }

  const headers = input.headers ?? input.request?.headers
  const url = input.url ?? input.request?.url
  const cf = input.cf ?? (input.request as (Request & { cf?: EdgeCfMetadata }) | undefined)?.cf
  const visitorId =
    input.visitorId?.trim() ||
    (headers ? extractVisitorIdFromHeaders(headers, input.actorKey) : input.actorKey)

  let urlPath: string | undefined
  let urlUtmSource: string | undefined
  if (url) {
    try {
      const parsed = new URL(url, 'https://example.invalid')
      urlPath = parsed.pathname || undefined
      const u = parsed.searchParams.get('utm_source')?.trim()
      if (u) urlUtmSource = u
    } catch {
      // ignore invalid URL
    }
  }

  const eventProps: Record<string, unknown> = { ...(check.data ?? {}) }
  const classification = classifyTrafficEvent(
    {
      visitorId,
      eventName: input.eventName,
      utmSource: input.utmSource,
      firstTouchUtmSource: input.firstTouchUtmSource,
      props: eventProps,
      url,
      headers,
      cf,
    },
    input.classifierConfig,
  )

  const preInternal = Boolean(input.isInternal) || classification.is_internal
  const effectivePath = input.path ?? urlPath ?? '/api'
  const resolvedChannel = resolveAttributionChannel({
    channel: input.channel,
    utmSource: urlUtmSource ?? input.utmSource,
    firstTouchUtmSource: input.firstTouchUtmSource,
    referrer:
      typeof eventProps.referrer === 'string'
        ? eventProps.referrer
        : readHeaderCaseInsensitive(headers, 'referer'),
    path: effectivePath,
    eventName: input.eventName,
    origin: readHeaderCaseInsensitive(headers, 'origin'),
    clientHeader: readHeaderCaseInsensitive(headers, 'x-aisaas-client'),
    isInternal: preInternal,
    props: eventProps,
  })
  const isFirstClassChannel =
    resolvedChannel === 'mcp' || resolvedChannel === 'chrome_extension'
  const nonEmptyPropChannel =
    typeof eventProps.channel === 'string' && eventProps.channel.trim().length > 0
      ? eventProps.channel.trim()
      : undefined
  const normalizedInputChannel = normalizeAttributionChannel(input.channel)
  const isInternal = preInternal || resolvedChannel === 'internal'

  if (isInternal) {
    eventProps.channel = 'internal'
  } else if ((normalizedInputChannel || isFirstClassChannel) && !nonEmptyPropChannel) {
    eventProps.channel = normalizedInputChannel ?? resolvedChannel
  }

  const qaSources = new Set(
    (input.classifierConfig?.qaUtmSources ?? DEFAULT_QA_UTM_SOURCES).map((s) => s.toLowerCase()),
  )
  const qaUtmFromSignals = [urlUtmSource, input.utmSource, input.firstTouchUtmSource]
    .map((v) => v?.trim())
    .find((v): v is string => Boolean(v && qaSources.has(v.toLowerCase())))
  const rawUtmSource = urlUtmSource || input.utmSource?.trim() || undefined
  const isDefaultMcpUtm =
    rawUtmSource !== undefined && normalizeAttributionChannel(rawUtmSource) === 'mcp'

  let effectiveUtmSource: string | undefined
  if (isInternal) {
    // QA / internal traffic MUST NEVER be masked by default `utm_source: 'mcp_server'` / `'mcp'`
    effectiveUtmSource =
      qaUtmFromSignals ??
      (classification.is_internal || isDefaultMcpUtm ? 'qa' : rawUtmSource)
  } else {
    effectiveUtmSource = rawUtmSource ?? (isFirstClassChannel ? resolvedChannel : undefined)
  }

  const traffic: TrafficClass = isInternal ? 'internal' : classification.traffic

  const event: FirstPartyEvent = FirstPartyEventSchema.parse({
    event_id: `srv_${crypto.randomUUID().replace(/-/g, '')}`,
    project_id: input.projectId,
    env: input.env,
    event_name: input.eventName,
    occurred_at: new Date().toISOString(),
    actor_key: input.actorKey,
    visitor_id: visitorId,
    operation_id: input.operationId,
    path: effectivePath,
    ...(effectiveUtmSource ? { utm_source: effectiveUtmSource } : {}),
    ...(input.firstTouchUtmSource ? { first_touch_utm_source: input.firstTouchUtmSource } : {}),
    is_internal: isInternal,
    traffic,
    ...(cf?.country ? { country: cf.country } : {}),
    ...(cf?.asn !== undefined ? { asn: cf.asn } : {}),
    ...(cf?.asOrganization ? { as_org: cf.asOrganization } : {}),
    props: eventProps,
  })

  const writePromise = Promise.resolve(input.sink(event))
  if (input.waitUntil) {
    input.waitUntil(writePromise)
  } else {
    await writePromise
  }

  return { ok: true, event }
}

/**
 * Determines whether silent GA4 may load:
 * automatically suppressed on `/r/<token>` share routes, kids pages, QA/internal traffic, and GPC.
 */
export function shouldLoadGa4(params: {
  path: string
  env: TargetEnv
  isKidsPage?: boolean
  isInternalOrQa?: boolean
  gpcEnabled?: boolean
}): boolean {
  if (params.env !== 'production') return false
  if (params.isKidsPage || params.isInternalOrQa || params.gpcEnabled) return false
  if (/^\/r\/[^/]+/.test(params.path)) return false
  return true
}

export interface ServiceBindingFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
}

export interface DashboardEventForwarderOptions {
  baseUrl?: string
  ingestUrl?: string
  projectId?: string
  env?: TargetEnv
  /** Explicitly opt in to forwarding events when `env === 'local'` to a non-loopback endpoint. Default: `false`. */
  allowLocalForwarding?: boolean
  token: string
  chunkSize?: number
  timeoutMs?: number
  maxRetries?: number
  serviceBinding?: ServiceBindingFetcher
  fetchImpl?: typeof fetch
  onError?: (err: unknown, chunkIndex: number) => void
}

export interface DashboardEventForwardResult {
  ok: boolean
  attempted: number
  queued: number
  accepted: number
  duplicates: number
  rejected: number
  unconfirmed: number
  chunksSent: number
  failedChunks: number
  errors: string[]
  rejectedIds?: string[]
  unconfirmedIds?: string[]
}

export interface EdgeExecutionContextLike {
  waitUntil?(promise: Promise<unknown>): void
}

export interface DashboardEventForwarder {
  forward(events: readonly FirstPartyEvent[]): Promise<DashboardEventForwardResult>
  forwardInBackground(
    ctx: EdgeExecutionContextLike | undefined | null,
    events: readonly FirstPartyEvent[],
  ): Promise<DashboardEventForwardResult>
}

const VALID_FORWARD_TARGET_ENVS: ReadonlySet<string> = new Set(['local', 'sandbox', 'production'])

function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

function resolveDashboardBatchUrl(
  options: {
    baseUrl?: string
    ingestUrl?: string
    projectId?: string
    env?: TargetEnv | string
    allowLocalForwarding?: boolean
    serviceBinding?: ServiceBindingFetcher
  },
  suffix: 'events/batch' | 'usage-costs/batch' | 'billing/facts',
): { url: string | null; reason?: string } {
  const direct = options.ingestUrl?.trim()
  if (direct) return { url: direct }

  const base =
    options.baseUrl?.trim().replace(/\/+$/, '') ||
    (options.serviceBinding ? 'https://dashboard.internal' : '')
  const projectId = options.projectId?.trim()
  if (!base || !projectId) return { url: null }

  const rawEnv = typeof options.env === 'string' ? options.env.trim().toLowerCase() : ''
  if (!rawEnv || !VALID_FORWARD_TARGET_ENVS.has(rawEnv)) {
    return {
      url: null,
      reason: `Dashboard forwarder blocked: invalid or missing env "${rawEnv || 'missing'}" (never defaults to production)`,
    }
  }
  if (
    rawEnv === 'local' &&
    options.allowLocalForwarding !== true &&
    !options.serviceBinding &&
    (!options.baseUrl || !isLoopbackBaseUrl(base))
  ) {
    return {
      url: null,
      reason: 'Dashboard forwarder blocked: local environment remote forwarding is disabled by default',
    }
  }

  return {
    url: `${base}/v1/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(rawEnv)}/${suffix}`,
  }
}

function resolveDashboardIngestUrl(options: DashboardEventForwarderOptions): { url: string | null; reason?: string } {
  return resolveDashboardBatchUrl(options, 'events/batch')
}

function resolveForwarderFetch(options: {
  serviceBinding?: ServiceBindingFetcher
  fetchImpl?: typeof fetch
}): typeof fetch | undefined {
  if (options.serviceBinding) {
    const binding = options.serviceBinding
    return (input, init) => binding.fetch(input, init)
  }
  if (typeof (options.fetchImpl ?? globalThis.fetch) !== 'function') {
    return undefined
  }
  return resolveFetchImpl(options.fetchImpl)
}

function safeInvokeOnError(
  onError: DashboardEventForwarderOptions['onError'],
  err: unknown,
  chunkIndex: number,
): void {
  if (!onError) return
  try {
    onError(err, chunkIndex)
  } catch {
    // never let error hook throw out of forwarder
  }
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function createTimeoutSignal(timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs)
  }
  return undefined
}

export interface ParsedAckCounts {
  valid: boolean
  queued: number
  accepted: number
  duplicates: number
  rejected: number
  unconfirmed: number
  queuedIds?: string[]
  acceptedIds?: string[]
  duplicateIds?: string[]
  rejectedIds?: string[]
  reason?: string
}

function extractReceiptIdArray(items: readonly unknown[]): string[] {
  const ids: string[] = []
  for (const item of items) {
    if (typeof item === 'string' && item.trim().length > 0) {
      ids.push(item.trim())
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>
      const id =
        typeof rec.event_id === 'string'
          ? rec.event_id
          : typeof rec.id === 'string'
            ? rec.id
            : typeof rec.operation_id === 'string'
              ? rec.operation_id
              : null
      if (id && id.trim().length > 0) ids.push(id.trim())
    }
  }
  return ids
}

export function parseAckCounts(body: unknown, chunkLength: number): ParsedAckCounts {
  const expected = Math.max(0, Math.floor(chunkLength))
  if (expected === 0) {
    return { valid: true, queued: 0, accepted: 0, duplicates: 0, rejected: 0, unconfirmed: 0 }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      valid: false,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: expected,
      reason: 'invalid_ack_body',
    }
  }
  const rec = body as Record<string, unknown>
  const parseField = (
    val: unknown,
  ):
    | { present: false }
    | { present: true; valid: false }
    | { present: true; valid: true; count: number; ids?: string[] } => {
    if (val === undefined) return { present: false }
    if (Array.isArray(val)) {
      const ids = extractReceiptIdArray(val)
      if (val.length > 0 && ids.length !== val.length) {
        return { present: true, valid: false }
      }
      return { present: true, valid: true, count: val.length, ids }
    }
    if (typeof val === 'number' && Number.isInteger(val) && val >= 0) {
      return { present: true, valid: true, count: val }
    }
    return { present: true, valid: false }
  }

  const queuedField = parseField(rec.queued)
  const accField = parseField(rec.accepted)
  const dupField = parseField(rec.duplicates)
  const rejField = parseField(rec.rejected)

  if (
    (queuedField.present && !queuedField.valid) ||
    (accField.present && !accField.valid) ||
    (dupField.present && !dupField.valid) ||
    (rejField.present && !rejField.valid)
  ) {
    return {
      valid: false,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: expected,
      reason: 'malformed_ack_counts',
    }
  }

  if (!queuedField.present && !accField.present && !dupField.present && !rejField.present) {
    return {
      valid: false,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: expected,
      reason: 'missing_ack_counts',
    }
  }

  const queued = queuedField.present && queuedField.valid ? queuedField.count : 0
  const accepted = accField.present && accField.valid ? accField.count : 0
  const duplicates = dupField.present && dupField.valid ? dupField.count : 0
  const rejected = rejField.present && rejField.valid ? rejField.count : 0
  const accounted = queued + accepted + duplicates + rejected

  if (accounted > expected) {
    return {
      valid: false,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: expected,
      reason: `ack_count_exceeds_batch (${accounted} > ${expected})`,
    }
  }

  if (rec.ok === false && rejected === 0 && accounted === expected) {
    return {
      valid: false,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: expected,
      reason: 'ack_explicit_ok_false',
    }
  }

  const unconfirmed = Math.max(0, expected - accounted)
  return {
    valid: true,
    queued,
    accepted,
    duplicates,
    rejected,
    unconfirmed,
    ...(queuedField.present && queuedField.valid && queuedField.ids ? { queuedIds: queuedField.ids } : {}),
    ...(accField.present && accField.valid && accField.ids ? { acceptedIds: accField.ids } : {}),
    ...(dupField.present && dupField.valid && dupField.ids ? { duplicateIds: dupField.ids } : {}),
    ...(rejField.present && rejField.valid && rejField.ids ? { rejectedIds: rejField.ids } : {}),
    ...(unconfirmed > 0 ? { reason: `partial_ack_unconfirmed (${unconfirmed}/${expected})` } : {}),
  }
}

async function parseForwarderReceiptResponse(
  res: Response,
  chunkLength: number,
): Promise<ParsedAckCounts> {
  const contentType = res.headers?.get('content-type')?.toLowerCase() ?? ''
  if (contentType.includes('text/html') || contentType.includes('application/xhtml')) {
    await res.text().catch(() => '')
    return {
      valid: false,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: chunkLength,
      reason: `non_json_html_response (${contentType})`,
    }
  }
  const text = await res.text().catch(() => '')
  const trimmed = text.trim()
  if (trimmed.length === 0) {
    return {
      valid: false,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: chunkLength,
      reason: 'empty_ack_body',
    }
  }
  if (/^(?:<!doctype\s+html|<html\b)/i.test(trimmed)) {
    return {
      valid: false,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: chunkLength,
      reason: 'non_json_html_response',
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return {
      valid: false,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: chunkLength,
      reason: 'unparseable_json_ack',
    }
  }
  return parseAckCounts(parsed, chunkLength)
}

function computeUnconfirmedIdsFromReceipt(
  chunkIds: readonly string[],
  counts: ParsedAckCounts,
): string[] {
  if (counts.unconfirmed <= 0 || chunkIds.length === 0) return []
  if (!counts.valid) return [...chunkIds]
  if (counts.queuedIds || counts.acceptedIds || counts.duplicateIds || counts.rejectedIds) {
    const accounted = new Set<string>([
      ...(counts.queuedIds ?? []),
      ...(counts.acceptedIds ?? []),
      ...(counts.duplicateIds ?? []),
      ...(counts.rejectedIds ?? []),
    ])
    const missing = chunkIds.filter((id) => !accounted.has(id))
    if (missing.length > 0) return missing
  }
  return [...chunkIds]
}

/**
 * Edge-safe batch event forwarder from a site Worker (`POST /e`) to the AISaaS Dashboard
 * event ingestion API. Chunks events, retries transient failures (network, 429, 5xx),
 * validates strict JSON business receipts, and never throws.
 */
export async function forwardEventsToDashboard(
  events: readonly FirstPartyEvent[],
  options: DashboardEventForwarderOptions,
): Promise<DashboardEventForwardResult> {
  if (events.length === 0) {
    return {
      ok: true,
      attempted: 0,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: 0,
      chunksSent: 0,
      failedChunks: 0,
      errors: [],
    }
  }

  const rawChunkSize = options.chunkSize ?? 100
  const chunkSize = Number.isFinite(rawChunkSize)
    ? Math.min(500, Math.max(1, Math.floor(rawChunkSize)))
    : 100
  const rawTimeout = options.timeoutMs ?? 5000
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(1, Math.floor(rawTimeout)) : 5000
  const rawRetries = options.maxRetries ?? 1
  const maxRetries = Number.isFinite(rawRetries) ? Math.max(0, Math.floor(rawRetries)) : 1

  const normalizedEvents: FirstPartyEvent[] = options.env
    ? events.map((evt) => (evt.env === options.env ? evt : { ...evt, env: options.env! }))
    : [...events]

  const chunks: FirstPartyEvent[][] = []
  for (let i = 0; i < normalizedEvents.length; i += chunkSize) {
    chunks.push(normalizedEvents.slice(i, i + chunkSize))
  }

  const resolvedUrl = resolveDashboardIngestUrl(options)
  if (!resolvedUrl.url) {
    const err = new Error(
      resolvedUrl.reason ??
        'Dashboard event forwarder requires ingestUrl or baseUrl + projectId + valid env',
    )
    safeInvokeOnError(options.onError, err, 0)
    return {
      ok: false,
      attempted: events.length,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: events.length,
      chunksSent: 0,
      failedChunks: chunks.length,
      errors: [err.message],
      unconfirmedIds: normalizedEvents.map((e) => e.event_id),
    }
  }
  const url = resolvedUrl.url

  const token = options.token?.trim()
  if (!token) {
    const err = new Error('Dashboard event forwarder requires a non-empty bearer token')
    safeInvokeOnError(options.onError, err, 0)
    return {
      ok: false,
      attempted: events.length,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: events.length,
      chunksSent: 0,
      failedChunks: chunks.length,
      errors: [err.message],
      unconfirmedIds: normalizedEvents.map((e) => e.event_id),
    }
  }

  const fetchFn = resolveForwarderFetch(options)

  if (!fetchFn) {
    const err = new Error('No fetch implementation available for Dashboard event forwarding')
    safeInvokeOnError(options.onError, err, 0)
    return {
      ok: false,
      attempted: events.length,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: events.length,
      chunksSent: 0,
      failedChunks: chunks.length,
      errors: [err.message],
      unconfirmedIds: normalizedEvents.map((e) => e.event_id),
    }
  }

  let queued = 0
  let accepted = 0
  let duplicates = 0
  let rejected = 0
  let unconfirmed = 0
  let chunksSent = 0
  let failedChunks = 0
  const errors: string[] = []
  const rejectedIds: string[] = []
  const unconfirmedIds: string[] = []

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = chunks[chunkIndex]
    const chunkIds = chunk.map((e) => e.event_id)
    const body = JSON.stringify({ events: chunk })
    let succeeded = false
    let lastError: unknown = null
    let lastMessage = `Chunk ${chunkIndex} failed`

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const signal = createTimeoutSignal(timeoutMs)
        const res = await fetchFn(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body,
          ...(signal ? { signal } : {}),
        })

        if (res.ok) {
          const counts = await parseForwarderReceiptResponse(res, chunk.length)
          if (!counts.valid) {
            lastMessage = `Chunk ${chunkIndex} unconfirmed receipt: ${counts.reason ?? 'invalid_ack'}`
            lastError = new Error(lastMessage)
            break
          }
          queued += counts.queued
          accepted += counts.accepted
          duplicates += counts.duplicates
          rejected += counts.rejected
          unconfirmed += counts.unconfirmed
          if (counts.rejectedIds?.length) rejectedIds.push(...counts.rejectedIds)
          if (counts.unconfirmed > 0) {
            unconfirmedIds.push(...computeUnconfirmedIdsFromReceipt(chunkIds, counts))
            errors.push(`Chunk ${chunkIndex} partial receipt: unconfirmed=${counts.unconfirmed}`)
          }
          if (counts.rejected > 0) {
            errors.push(`Chunk ${chunkIndex} rejected=${counts.rejected}`)
          }
          chunksSent += 1
          succeeded = true
          break
        }

        const errText = await res.text().catch(() => '')
        const retryable = res.status === 429 || res.status >= 500
        lastMessage = `Chunk ${chunkIndex} HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`
        lastError = new Error(lastMessage)

        if (retryable && attempt < maxRetries) {
          await delayMs(Math.min(500, 50 * (attempt + 1)))
          continue
        }
        break
      } catch (err) {
        lastError = err
        lastMessage = `Chunk ${chunkIndex} network error: ${err instanceof Error ? err.message : String(err)}`
        if (attempt < maxRetries) {
          await delayMs(Math.min(500, 50 * (attempt + 1)))
          continue
        }
        break
      }
    }

    if (!succeeded) {
      failedChunks += 1
      unconfirmed += chunk.length
      unconfirmedIds.push(...chunkIds)
      errors.push(lastMessage)
      safeInvokeOnError(options.onError, lastError, chunkIndex)
    }
  }

  return {
    ok: failedChunks === 0 && rejected === 0 && unconfirmed === 0,
    attempted: events.length,
    queued,
    accepted,
    duplicates,
    rejected,
    unconfirmed,
    chunksSent,
    failedChunks,
    errors,
    ...(rejectedIds.length > 0 ? { rejectedIds } : {}),
    ...(unconfirmedIds.length > 0 ? { unconfirmedIds } : {}),
  }
}

/**
 * Creates a reusable edge-safe Dashboard event forwarder with Cloudflare Workers
 * `ctx.waitUntil(...)` background dispatch support.
 */
export function createDashboardEventForwarder(
  options: DashboardEventForwarderOptions,
): DashboardEventForwarder {
  const forward = (events: readonly FirstPartyEvent[]): Promise<DashboardEventForwardResult> =>
    forwardEventsToDashboard(events, options)

  const forwardInBackground = (
    ctx: EdgeExecutionContextLike | undefined | null,
    events: readonly FirstPartyEvent[],
  ): Promise<DashboardEventForwardResult> => {
    const promise = forward(events)
    if (ctx && typeof ctx.waitUntil === 'function') {
      try {
        ctx.waitUntil(promise)
      } catch {
        // ignore waitUntil hook failures; promise still executes safely
      }
    }
    return promise
  }

  return {
    forward,
    forwardInBackground,
  }
}

export type DashboardUsageCostRecord = UsageCostRecord

export interface DashboardUsageCostForwarderOptions {
  baseUrl?: string
  ingestUrl?: string
  projectId?: string
  env?: TargetEnv
  allowLocalForwarding?: boolean
  token: string
  chunkSize?: number
  timeoutMs?: number
  maxRetries?: number
  /** Skip records marked `is_qa: true` or `traffic_class: 'qa'` (default: `true`). */
  skipQa?: boolean
  serviceBinding?: ServiceBindingFetcher
  fetchImpl?: typeof fetch
  onError?: (err: unknown, chunkIndex: number) => void
}

export type DashboardUsageCostForwardResult = DashboardEventForwardResult

export interface DashboardUsageCostForwarder {
  forward(records: readonly DashboardUsageCostRecord[]): Promise<DashboardUsageCostForwardResult>
  forwardInBackground(
    ctx: EdgeExecutionContextLike | undefined | null,
    records: readonly DashboardUsageCostRecord[],
  ): Promise<DashboardUsageCostForwardResult>
}

function isQaUsageCostRecord(record: DashboardUsageCostRecord): boolean {
  return record.is_qa === true || record.traffic_class === 'qa'
}

/**
 * Edge-safe batch UsageCostRecord forwarder targeting
 * `/v1/projects/:id/environments/:env/usage-costs/batch`.
 * Supports optional Cloudflare Service Binding (`serviceBinding`) to prevent same-account Worker Error 1042.
 * Skips QA-flagged records (`is_qa: true` or `traffic_class: 'qa'`) by default unless `skipQa: false`.
 * Chunks records, retries transient failures (network, 429, 5xx), validates strict JSON receipts, and never throws.
 */
export async function forwardUsageCostsToDashboard(
  records: readonly DashboardUsageCostRecord[],
  options: DashboardUsageCostForwarderOptions,
): Promise<DashboardUsageCostForwardResult> {
  const skipQa = options.skipQa !== false
  const filteredRecords = skipQa ? records.filter((rec) => !isQaUsageCostRecord(rec)) : records

  if (filteredRecords.length === 0) {
    return {
      ok: true,
      attempted: 0,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: 0,
      chunksSent: 0,
      failedChunks: 0,
      errors: [],
    }
  }

  const rawChunkSize = options.chunkSize ?? 100
  const chunkSize = Number.isFinite(rawChunkSize)
    ? Math.min(500, Math.max(1, Math.floor(rawChunkSize)))
    : 100
  const rawTimeout = options.timeoutMs ?? 5000
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(1, Math.floor(rawTimeout)) : 5000
  const rawRetries = options.maxRetries ?? 1
  const maxRetries = Number.isFinite(rawRetries) ? Math.max(0, Math.floor(rawRetries)) : 1

  const chunks: DashboardUsageCostRecord[][] = []
  for (let i = 0; i < filteredRecords.length; i += chunkSize) {
    chunks.push(filteredRecords.slice(i, i + chunkSize))
  }

  const resolvedUrl = resolveDashboardBatchUrl(options, 'usage-costs/batch')
  if (!resolvedUrl.url) {
    const err = new Error(
      resolvedUrl.reason ??
        'Dashboard usage-cost forwarder requires ingestUrl or (baseUrl|serviceBinding) + projectId + valid env',
    )
    safeInvokeOnError(options.onError, err, 0)
    return {
      ok: false,
      attempted: filteredRecords.length,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: filteredRecords.length,
      chunksSent: 0,
      failedChunks: chunks.length,
      errors: [err.message],
      unconfirmedIds: filteredRecords.map((r) => r.attempt_id || r.operation_id),
    }
  }
  const url = resolvedUrl.url

  const token = options.token?.trim()
  if (!token) {
    const err = new Error('Dashboard usage-cost forwarder requires a non-empty bearer token')
    safeInvokeOnError(options.onError, err, 0)
    return {
      ok: false,
      attempted: filteredRecords.length,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: filteredRecords.length,
      chunksSent: 0,
      failedChunks: chunks.length,
      errors: [err.message],
      unconfirmedIds: filteredRecords.map((r) => r.attempt_id || r.operation_id),
    }
  }

  const fetchFn = resolveForwarderFetch(options)
  if (!fetchFn) {
    const err = new Error('No fetch implementation available for Dashboard usage-cost forwarding')
    safeInvokeOnError(options.onError, err, 0)
    return {
      ok: false,
      attempted: filteredRecords.length,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: filteredRecords.length,
      chunksSent: 0,
      failedChunks: chunks.length,
      errors: [err.message],
      unconfirmedIds: filteredRecords.map((r) => r.attempt_id || r.operation_id),
    }
  }

  let queued = 0
  let accepted = 0
  let duplicates = 0
  let rejected = 0
  let unconfirmed = 0
  let chunksSent = 0
  let failedChunks = 0
  const errors: string[] = []
  const rejectedIds: string[] = []
  const unconfirmedIds: string[] = []

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = chunks[chunkIndex]
    const chunkIds = chunk.map((r) => r.attempt_id || r.operation_id)
    const body = JSON.stringify({ records: chunk })
    let succeeded = false
    let lastError: unknown = null
    let lastMessage = `Chunk ${chunkIndex} failed`

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const signal = createTimeoutSignal(timeoutMs)
        const res = await fetchFn(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body,
          ...(signal ? { signal } : {}),
        })

        if (res.ok) {
          const counts = await parseForwarderReceiptResponse(res, chunk.length)
          if (!counts.valid) {
            lastMessage = `Chunk ${chunkIndex} unconfirmed receipt: ${counts.reason ?? 'invalid_ack'}`
            lastError = new Error(lastMessage)
            break
          }
          queued += counts.queued
          accepted += counts.accepted
          duplicates += counts.duplicates
          rejected += counts.rejected
          unconfirmed += counts.unconfirmed
          if (counts.rejectedIds?.length) rejectedIds.push(...counts.rejectedIds)
          if (counts.unconfirmed > 0) {
            unconfirmedIds.push(...computeUnconfirmedIdsFromReceipt(chunkIds, counts))
            errors.push(`Chunk ${chunkIndex} partial receipt: unconfirmed=${counts.unconfirmed}`)
          }
          if (counts.rejected > 0) {
            errors.push(`Chunk ${chunkIndex} rejected=${counts.rejected}`)
          }
          chunksSent += 1
          succeeded = true
          break
        }

        const errText = await res.text().catch(() => '')
        const retryable = res.status === 429 || res.status >= 500
        lastMessage = `Chunk ${chunkIndex} HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`
        lastError = new Error(lastMessage)

        if (retryable && attempt < maxRetries) {
          await delayMs(Math.min(500, 50 * (attempt + 1)))
          continue
        }
        break
      } catch (err) {
        lastError = err
        lastMessage = `Chunk ${chunkIndex} network error: ${err instanceof Error ? err.message : String(err)}`
        if (attempt < maxRetries) {
          await delayMs(Math.min(500, 50 * (attempt + 1)))
          continue
        }
        break
      }
    }

    if (!succeeded) {
      failedChunks += 1
      unconfirmed += chunk.length
      unconfirmedIds.push(...chunkIds)
      errors.push(lastMessage)
      safeInvokeOnError(options.onError, lastError, chunkIndex)
    }
  }

  return {
    ok: failedChunks === 0 && rejected === 0 && unconfirmed === 0,
    attempted: filteredRecords.length,
    queued,
    accepted,
    duplicates,
    rejected,
    unconfirmed,
    chunksSent,
    failedChunks,
    errors,
    ...(rejectedIds.length > 0 ? { rejectedIds } : {}),
    ...(unconfirmedIds.length > 0 ? { unconfirmedIds } : {}),
  }
}

/**
 * Creates a reusable edge-safe Dashboard usage-cost forwarder with Cloudflare Workers
 * `ctx.waitUntil(...)` background dispatch and Service Binding support.
 */
export function createDashboardUsageCostForwarder(
  options: DashboardUsageCostForwarderOptions,
): DashboardUsageCostForwarder {
  const forward = (
    records: readonly DashboardUsageCostRecord[],
  ): Promise<DashboardUsageCostForwardResult> => forwardUsageCostsToDashboard(records, options)

  const forwardInBackground = (
    ctx: EdgeExecutionContextLike | undefined | null,
    records: readonly DashboardUsageCostRecord[],
  ): Promise<DashboardUsageCostForwardResult> => {
    const promise = forward(records)
    if (ctx && typeof ctx.waitUntil === 'function') {
      try {
        ctx.waitUntil(promise)
      } catch {
        // ignore waitUntil hook failures; promise still executes safely
      }
    }
    return promise
  }

  return {
    forward,
    forwardInBackground,
  }
}

const ZERO_DECIMAL_CURRENCIES = [
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'ISK',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
] as const

const THREE_DECIMAL_CURRENCIES = ['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'] as const

const TWO_DECIMAL_CURRENCIES = [
  'AED',
  'AFN',
  'ALL',
  'AMD',
  'ANG',
  'AOA',
  'ARS',
  'AUD',
  'AWG',
  'AZN',
  'BAM',
  'BBD',
  'BDT',
  'BGN',
  'BMD',
  'BND',
  'BOB',
  'BRL',
  'BSD',
  'BTN',
  'BWP',
  'BYN',
  'BZD',
  'CAD',
  'CDF',
  'CHF',
  'CNY',
  'COP',
  'CRC',
  'CUP',
  'CVE',
  'CZK',
  'DKK',
  'DOP',
  'DZD',
  'EGP',
  'ERN',
  'ETB',
  'EUR',
  'FJD',
  'FKP',
  'GBP',
  'GEL',
  'GHS',
  'GIP',
  'GMD',
  'GTQ',
  'GYD',
  'HKD',
  'HNL',
  'HRK',
  'HTG',
  'HUF',
  'IDR',
  'ILS',
  'INR',
  'IRR',
  'JMD',
  'KES',
  'KGS',
  'KHR',
  'KYD',
  'KZT',
  'LAK',
  'LBP',
  'LKR',
  'LRD',
  'LSL',
  'MAD',
  'MDL',
  'MKD',
  'MMK',
  'MNT',
  'MOP',
  'MUR',
  'MVR',
  'MWK',
  'MXN',
  'MYR',
  'MZN',
  'NAD',
  'NGN',
  'NIO',
  'NOK',
  'NPR',
  'NZD',
  'PAB',
  'PEN',
  'PGK',
  'PHP',
  'PKR',
  'PLN',
  'QAR',
  'RON',
  'RSD',
  'RUB',
  'SAR',
  'SBD',
  'SCR',
  'SDG',
  'SEK',
  'SGD',
  'SHP',
  'SLE',
  'SLL',
  'SOS',
  'SRD',
  'SSP',
  'STN',
  'SYP',
  'SZL',
  'THB',
  'TJS',
  'TMT',
  'TOP',
  'TRY',
  'TTD',
  'TWD',
  'TZS',
  'UAH',
  'USD',
  'UYU',
  'UZS',
  'VES',
  'WST',
  'XCD',
  'YER',
  'ZAR',
  'ZMW',
  'ZWL',
] as const

/** Unified ISO-4217 minor-unit exponent map (0-, 2-, and 3-decimal currencies). */
export const ISO_CURRENCY_MINOR_UNITS: Readonly<Record<string, number>> = Object.freeze({
  ...Object.fromEntries(ZERO_DECIMAL_CURRENCIES.map((c) => [c, 0])),
  ...Object.fromEntries(TWO_DECIMAL_CURRENCIES.map((c) => [c, 2])),
  ...Object.fromEntries(THREE_DECIMAL_CURRENCIES.map((c) => [c, 3])),
})

export function normalizeCurrencyCode(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null
  const upper = raw.trim().toUpperCase()
  return /^[A-Z]{3}$/.test(upper) ? upper : null
}

/**
 * Return the ISO-4217 minor-unit decimal exponent (`0`, `2`, or `3`) for a known currency,
 * or `null` when currency is missing/unrecognized so unknown precisions are never silently divided by 100.
 */
export function getCurrencyMinorUnitExponent(currency?: string | null): number | null {
  const code = normalizeCurrencyCode(currency)
  if (!code) return null
  return Object.prototype.hasOwnProperty.call(ISO_CURRENCY_MINOR_UNITS, code)
    ? ISO_CURRENCY_MINOR_UNITS[code]!
    : null
}

export function parseMinorUnitsInt(raw?: string | number | null): number | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'string' && raw.trim().length === 0) return null
  const num = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(num)) return null
  return Math.abs(Math.round(num))
}

export function minorUnitsToMajor(
  raw: string | number | null | undefined,
  currency?: string | null,
): number | undefined {
  const minor = parseMinorUnitsInt(raw)
  if (minor === null) return undefined
  const exp = getCurrencyMinorUnitExponent(currency)
  if (exp === null) return undefined
  if (exp === 0) return minor
  return Number((minor / 10 ** exp).toFixed(exp))
}

export interface VerifiedFxConversion {
  rateToUsd: number
  source: string
  asOf: string
}

/**
 * Convert native integer minor units to USD major units ONLY when `currency === 'USD'`
 * or when an explicit verified FX conversion is provided. Never mislabels JPY/EUR/KWD raw values as USD.
 */
export function minorUnitsToUsd(
  raw: string | number | null | undefined,
  currency?: string | null,
  fx?: VerifiedFxConversion | null,
): number | undefined {
  const minor = parseMinorUnitsInt(raw)
  if (minor === null) return undefined
  const code = normalizeCurrencyCode(currency)
  if (!code) return undefined
  if (code === 'USD') {
    return Number((minor / 100).toFixed(2))
  }
  if (
    fx &&
    typeof fx.rateToUsd === 'number' &&
    Number.isFinite(fx.rateToUsd) &&
    fx.rateToUsd > 0 &&
    typeof fx.source === 'string' &&
    fx.source.trim().length > 0 &&
    typeof fx.asOf === 'string' &&
    fx.asOf.trim().length > 0
  ) {
    const major = minorUnitsToMajor(minor, code)
    if (major === undefined) return undefined
    return Number((major * fx.rateToUsd).toFixed(6))
  }
  return undefined
}

export type DashboardPaymentFactType =
  | 'subscription_charge'
  | 'one_time_charge'
  | 'refund'
  | 'chargeback'
  | 'fee'

export type DashboardPaymentFactInterval = 'month' | 'year' | 'week' | 'one_time'

export type DashboardPaymentFactPlanMode = 'subscription' | 'one_time'

export type DashboardPaymentFactStatus =
  | 'paid'
  | 'settled'
  | 'refunded'
  | 'failed'
  | 'disputed'

export interface DashboardPaymentFact {
  provider?: string
  event_id: string
  order_id?: string
  subscription_id?: string
  actor_key: string
  fact_type: DashboardPaymentFactType
  plan_mode?: DashboardPaymentFactPlanMode
  billing_interval?: DashboardPaymentFactInterval
  /** Explicit subscription billing interval in months (`1`, `3`, `6`, `12`, ...); omitted/`null` for one-time payments. */
  billing_interval_months?: number | null
  /** Backwards-compatible alias kept in sync with `billing_interval_months` for subscriptions. */
  period_months?: number
  /** Exact integer gross amount in native currency minor units. */
  gross_minor?: number
  /** Exact integer refund amount in native currency minor units. */
  refund_minor?: number
  /** Exact integer fee amount in native currency minor units. */
  fee_minor?: number
  /** ISO-4217 minor-unit decimal exponent for `currency` (`0`, `2`, `3`, or `null` if unknown). */
  currency_minor_unit_exponent?: number | null
  /** Populated ONLY when `currency === 'USD'` or an explicit verified FX conversion is provided. */
  gross_usd?: number
  refund_usd?: number
  fee_usd?: number
  fx_rate_to_usd?: number
  fx_source?: string
  fx_as_of?: string
  currency?: string
  status?: DashboardPaymentFactStatus
  occurred_at: string
  diagnostics?: string[]
}

export interface BuildDashboardPaymentFactInput {
  provider?: string
  event_id: string
  order_id?: string
  subscription_id?: string
  actor_key: string
  fact_type: DashboardPaymentFactType
  plan_mode?: DashboardPaymentFactPlanMode
  billing_interval?: DashboardPaymentFactInterval
  billing_interval_months?: number | null
  gross_minor?: string | number | null
  refund_minor?: string | number | null
  fee_minor?: string | number | null
  currency?: string | null
  fx?: VerifiedFxConversion | null
  status?: DashboardPaymentFactStatus
  occurred_at: string
  diagnostics?: readonly string[]
}

/**
 * Construct a normalized `DashboardPaymentFact` carrying exact integer native minor units,
 * validated ISO currency precision, USD major fields ONLY for USD (or verified FX), and
 * explicit `billing_interval_months` / `plan_mode` without silently defaulting one-time or annual plans to 1-month MRR.
 */
export function buildDashboardPaymentFact(
  input: BuildDashboardPaymentFactInput,
): DashboardPaymentFact {
  const diagnostics: string[] = [...(input.diagnostics ?? [])]
  const rawCurrency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : ''
  const currency = normalizeCurrencyCode(rawCurrency)
  const exponent = currency ? getCurrencyMinorUnitExponent(currency) : null

  if (!rawCurrency) {
    diagnostics.push('missing_currency')
  } else if (!currency || exponent === null) {
    diagnostics.push(`unknown_currency_precision:${rawCurrency}`)
  }

  const grossMinor = parseMinorUnitsInt(input.gross_minor)
  const refundMinor = parseMinorUnitsInt(input.refund_minor)
  const feeMinor = parseMinorUnitsInt(input.fee_minor)

  const hasVerifiedFx = Boolean(
    currency &&
      currency !== 'USD' &&
      exponent !== null &&
      input.fx &&
      typeof input.fx.rateToUsd === 'number' &&
      Number.isFinite(input.fx.rateToUsd) &&
      input.fx.rateToUsd > 0 &&
      typeof input.fx.source === 'string' &&
      input.fx.source.trim().length > 0 &&
      typeof input.fx.asOf === 'string' &&
      input.fx.asOf.trim().length > 0,
  )

  const grossUsd =
    grossMinor !== null && currency ? minorUnitsToUsd(grossMinor, currency, input.fx) : undefined
  const refundUsd =
    refundMinor !== null && currency ? minorUnitsToUsd(refundMinor, currency, input.fx) : undefined
  const feeUsd =
    feeMinor !== null && currency ? minorUnitsToUsd(feeMinor, currency, input.fx) : undefined

  const isOneTime =
    input.plan_mode === 'one_time' ||
    input.billing_interval === 'one_time' ||
    input.fact_type === 'one_time_charge'
  const planMode: DashboardPaymentFactPlanMode =
    input.plan_mode ?? (isOneTime ? 'one_time' : 'subscription')

  let billingInterval: DashboardPaymentFactInterval | undefined = input.billing_interval
  let intervalMonths: number | undefined

  if (planMode === 'one_time') {
    billingInterval = 'one_time'
    intervalMonths = undefined
  } else {
    const explicitMonths =
      typeof input.billing_interval_months === 'number' &&
      Number.isInteger(input.billing_interval_months) &&
      input.billing_interval_months > 0
        ? input.billing_interval_months
        : undefined
    if (explicitMonths !== undefined) {
      intervalMonths = explicitMonths
      if (!billingInterval) {
        billingInterval = explicitMonths === 12 ? 'year' : 'month'
      }
    } else if (billingInterval === 'year') {
      intervalMonths = 12
    } else if (billingInterval === 'month') {
      intervalMonths = 1
    } else if (billingInterval !== 'week') {
      diagnostics.push('unknown_billing_interval')
    }
  }

  return {
    ...(input.provider ? { provider: input.provider } : {}),
    event_id: input.event_id,
    ...(input.order_id ? { order_id: input.order_id } : {}),
    ...(input.subscription_id ? { subscription_id: input.subscription_id } : {}),
    actor_key: input.actor_key,
    fact_type: input.fact_type,
    plan_mode: planMode,
    ...(billingInterval ? { billing_interval: billingInterval } : {}),
    ...(intervalMonths !== undefined
      ? { billing_interval_months: intervalMonths, period_months: intervalMonths }
      : {}),
    ...(grossMinor !== null ? { gross_minor: grossMinor } : {}),
    ...(refundMinor !== null ? { refund_minor: refundMinor } : {}),
    ...(feeMinor !== null ? { fee_minor: feeMinor } : {}),
    ...(currency
      ? { currency, currency_minor_unit_exponent: exponent }
      : rawCurrency
        ? { currency: rawCurrency, currency_minor_unit_exponent: null }
        : { currency_minor_unit_exponent: null }),
    ...(grossUsd !== undefined ? { gross_usd: grossUsd } : {}),
    ...(refundUsd !== undefined ? { refund_usd: refundUsd } : {}),
    ...(feeUsd !== undefined ? { fee_usd: feeUsd } : {}),
    ...(hasVerifiedFx && input.fx
      ? {
          fx_rate_to_usd: input.fx.rateToUsd,
          fx_source: input.fx.source.trim(),
          fx_as_of: input.fx.asOf.trim(),
        }
      : {}),
    ...(input.status ? { status: input.status } : {}),
    occurred_at: input.occurred_at,
    ...(diagnostics.length > 0 ? { diagnostics: Array.from(new Set(diagnostics)) } : {}),
  }
}

export interface DashboardPaymentFactForwarderOptions {
  baseUrl?: string
  ingestUrl?: string
  projectId?: string
  env?: TargetEnv
  allowLocalForwarding?: boolean
  token: string
  chunkSize?: number
  timeoutMs?: number
  maxRetries?: number
  serviceBinding?: ServiceBindingFetcher
  fetchImpl?: typeof fetch
  onError?: (err: unknown, chunkIndex: number) => void
}

export type DashboardPaymentFactForwardResult = DashboardEventForwardResult

export interface DashboardPaymentFactForwarder {
  forward(facts: readonly DashboardPaymentFact[]): Promise<DashboardPaymentFactForwardResult>
  forwardInBackground(
    ctx: EdgeExecutionContextLike | undefined | null,
    facts: readonly DashboardPaymentFact[],
  ): Promise<DashboardPaymentFactForwardResult>
}

/**
 * Edge-safe batch payment-fact forwarder targeting Dashboard
 * `POST /v1/projects/:id/environments/:env/billing/facts` (or custom `ingestUrl`).
 * Supports optional Cloudflare Service Binding (`serviceBinding`) to prevent same-account Worker Error 1042.
 * Chunks facts, retries transient failures (network, 429, 5xx), validates strict JSON receipts, and never throws.
 */
export async function forwardPaymentFactsToDashboard(
  facts: readonly DashboardPaymentFact[],
  options: DashboardPaymentFactForwarderOptions,
): Promise<DashboardPaymentFactForwardResult> {
  if (facts.length === 0) {
    return {
      ok: true,
      attempted: 0,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: 0,
      chunksSent: 0,
      failedChunks: 0,
      errors: [],
    }
  }

  const rawChunkSize = options.chunkSize ?? 100
  const chunkSize = Number.isFinite(rawChunkSize)
    ? Math.min(500, Math.max(1, Math.floor(rawChunkSize)))
    : 100
  const rawTimeout = options.timeoutMs ?? 5000
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(1, Math.floor(rawTimeout)) : 5000
  const rawRetries = options.maxRetries ?? 1
  const maxRetries = Number.isFinite(rawRetries) ? Math.max(0, Math.floor(rawRetries)) : 1

  const chunks: DashboardPaymentFact[][] = []
  for (let i = 0; i < facts.length; i += chunkSize) {
    chunks.push(facts.slice(i, i + chunkSize))
  }

  const resolvedUrl = resolveDashboardBatchUrl(options, 'billing/facts')
  if (!resolvedUrl.url) {
    const err = new Error(
      resolvedUrl.reason ??
        'Dashboard payment-fact forwarder requires ingestUrl or (baseUrl|serviceBinding) + projectId + valid env',
    )
    safeInvokeOnError(options.onError, err, 0)
    return {
      ok: false,
      attempted: facts.length,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: facts.length,
      chunksSent: 0,
      failedChunks: chunks.length,
      errors: [err.message],
      unconfirmedIds: facts.map((f) => f.event_id),
    }
  }
  const url = resolvedUrl.url

  const token = options.token?.trim()
  if (!token) {
    const err = new Error('Dashboard payment-fact forwarder requires a non-empty bearer token')
    safeInvokeOnError(options.onError, err, 0)
    return {
      ok: false,
      attempted: facts.length,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: facts.length,
      chunksSent: 0,
      failedChunks: chunks.length,
      errors: [err.message],
      unconfirmedIds: facts.map((f) => f.event_id),
    }
  }

  const fetchFn = resolveForwarderFetch(options)
  if (!fetchFn) {
    const err = new Error('No fetch implementation available for Dashboard payment-fact forwarding')
    safeInvokeOnError(options.onError, err, 0)
    return {
      ok: false,
      attempted: facts.length,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: facts.length,
      chunksSent: 0,
      failedChunks: chunks.length,
      errors: [err.message],
      unconfirmedIds: facts.map((f) => f.event_id),
    }
  }

  let queued = 0
  let accepted = 0
  let duplicates = 0
  let rejected = 0
  let unconfirmed = 0
  let chunksSent = 0
  let failedChunks = 0
  const errors: string[] = []
  const rejectedIds: string[] = []
  const unconfirmedIds: string[] = []

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = chunks[chunkIndex]
    const chunkIds = chunk.map((f) => f.event_id)
    const body = JSON.stringify({ facts: chunk })
    let succeeded = false
    let lastError: unknown = null
    let lastMessage = `Chunk ${chunkIndex} failed`

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const signal = createTimeoutSignal(timeoutMs)
        const res = await fetchFn(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body,
          ...(signal ? { signal } : {}),
        })

        if (res.ok) {
          const counts = await parseForwarderReceiptResponse(res, chunk.length)
          if (!counts.valid) {
            lastMessage = `Chunk ${chunkIndex} unconfirmed receipt: ${counts.reason ?? 'invalid_ack'}`
            lastError = new Error(lastMessage)
            break
          }
          queued += counts.queued
          accepted += counts.accepted
          duplicates += counts.duplicates
          rejected += counts.rejected
          unconfirmed += counts.unconfirmed
          if (counts.rejectedIds?.length) rejectedIds.push(...counts.rejectedIds)
          if (counts.unconfirmed > 0) {
            unconfirmedIds.push(...computeUnconfirmedIdsFromReceipt(chunkIds, counts))
            errors.push(`Chunk ${chunkIndex} partial receipt: unconfirmed=${counts.unconfirmed}`)
          }
          if (counts.rejected > 0) {
            errors.push(`Chunk ${chunkIndex} rejected=${counts.rejected}`)
          }
          chunksSent += 1
          succeeded = true
          break
        }

        const errText = await res.text().catch(() => '')
        const retryable = res.status === 429 || res.status >= 500
        lastMessage = `Chunk ${chunkIndex} HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`
        lastError = new Error(lastMessage)

        if (retryable && attempt < maxRetries) {
          await delayMs(Math.min(500, 50 * (attempt + 1)))
          continue
        }
        break
      } catch (err) {
        lastError = err
        lastMessage = `Chunk ${chunkIndex} network error: ${err instanceof Error ? err.message : String(err)}`
        if (attempt < maxRetries) {
          await delayMs(Math.min(500, 50 * (attempt + 1)))
          continue
        }
        break
      }
    }

    if (!succeeded) {
      failedChunks += 1
      unconfirmed += chunk.length
      unconfirmedIds.push(...chunkIds)
      errors.push(lastMessage)
      safeInvokeOnError(options.onError, lastError, chunkIndex)
    }
  }

  return {
    ok: failedChunks === 0 && rejected === 0 && unconfirmed === 0,
    attempted: facts.length,
    queued,
    accepted,
    duplicates,
    rejected,
    unconfirmed,
    chunksSent,
    failedChunks,
    errors,
    ...(rejectedIds.length > 0 ? { rejectedIds } : {}),
    ...(unconfirmedIds.length > 0 ? { unconfirmedIds } : {}),
  }
}

/**
 * Creates a reusable edge-safe Dashboard payment-fact forwarder with Cloudflare Workers
 * `ctx.waitUntil(...)` background dispatch and Service Binding support.
 */
export function createDashboardPaymentFactForwarder(
  options: DashboardPaymentFactForwarderOptions,
): DashboardPaymentFactForwarder {
  const forward = (facts: readonly DashboardPaymentFact[]): Promise<DashboardPaymentFactForwardResult> =>
    forwardPaymentFactsToDashboard(facts, options)

  const forwardInBackground = (
    ctx: EdgeExecutionContextLike | undefined | null,
    facts: readonly DashboardPaymentFact[],
  ): Promise<DashboardPaymentFactForwardResult> => {
    const promise = forward(facts)
    if (ctx && typeof ctx.waitUntil === 'function') {
      try {
        ctx.waitUntil(promise)
      } catch {
        // ignore waitUntil hook failures; promise still executes safely
      }
    }
    return promise
  }

  return {
    forward,
    forwardInBackground,
  }
}

export interface ConversionDedupStoreLike {
  has(key: string): boolean | Promise<boolean>
  add(key: string): unknown | Promise<unknown>
  delete?(key: string): unknown | Promise<unknown>
}

export interface RecordServerConversionInput {
  projectId: string
  env: TargetEnv
  eventName: string
  actorKey: string
  /** Optional explicit visitorId; falls back to `X-Visitor-Id` header, cookie, or `actorKey`. */
  visitorId?: string
  /** Optional incoming Request (extracts `X-Visitor-Id`, QA headers/cookies, URL params, path, and `request.cf`). */
  request?: Request
  /** Optional headers bag when `request` is not passed directly. */
  headers?: Headers | Record<string, string | undefined>
  /** Optional request URL string when `request` is not passed directly. */
  url?: string
  cf?: EdgeCfMetadata
  path?: string
  operationId?: string
  utmSource?: string
  firstTouchUtmSource?: string
  props?: Record<string, unknown>
  isInternal?: boolean
  classifierConfig?: TrafficClassifierConfig
  whitelist?: CompiledServerWhitelist
  /** Optional idempotency key to prevent duplicate server-side conversion emissions. */
  idempotencyKey?: string
  dedupStore?: ConversionDedupStoreLike
  /** Local 1P sink (e.g. D1 insert). */
  sink?: (event: FirstPartyEvent) => Promise<void> | void
  /** Optional Dashboard event forwarder or forwarder options. */
  forwarder?: DashboardEventForwarder | DashboardEventForwarderOptions
  /** Optional Cloudflare Workers ExecutionContext for reliable `ctx.waitUntil(...)` delivery. */
  ctx?: EdgeExecutionContextLike | null
  waitUntil?: (promise: Promise<unknown>) => void
}

export interface RecordServerConversionDeliveryResult {
  ok: boolean
  confirmed: boolean
  sinkConfirmed: boolean
  forwardConfirmed: boolean
  forwardResult?: DashboardEventForwardResult
  error?: string
}

export interface RecordServerConversionResult {
  ok: boolean
  deduplicated: boolean
  /** True when delivery was scheduled asynchronously via `waitUntil`. */
  queued?: boolean
  /** True once all configured destinations (`sink` and/or `forwarder`) have confirmed delivery (or prior dedup hit). */
  confirmed?: boolean
  visitorId: string
  classification: TrafficClassification
  event?: FirstPartyEvent
  forwardResult?: DashboardEventForwardResult
  /** Resolves with the background delivery outcome when scheduled via `waitUntil`. */
  deliveryPromise?: Promise<RecordServerConversionDeliveryResult>
  error?: string
}

const DEFAULT_CONVERSION_DEDUP_MAX = 50_000
const DEFAULT_CONVERSION_INFLIGHT_TTL_MS = 30_000
const defaultServerConversionDedup = new Set<string>()

interface ConversionInFlightEntry {
  expiresAtMs: number
  promise: Promise<RecordServerConversionDeliveryResult>
}

interface ConversionDestinationState {
  sinkConfirmed: boolean
  forwardConfirmed: boolean
}

const conversionInFlightByStore = new WeakMap<object, Map<string, ConversionInFlightEntry>>()
const conversionDestStateByStore = new WeakMap<object, Map<string, ConversionDestinationState>>()

function getInFlightMap(store: ConversionDedupStoreLike): Map<string, ConversionInFlightEntry> {
  const key = store as unknown as object
  let map = conversionInFlightByStore.get(key)
  if (!map) {
    map = new Map()
    conversionInFlightByStore.set(key, map)
  }
  return map
}

function getDestStateMap(store: ConversionDedupStoreLike): Map<string, ConversionDestinationState> {
  const key = store as unknown as object
  let map = conversionDestStateByStore.get(key)
  if (!map) {
    map = new Map()
    conversionDestStateByStore.set(key, map)
  }
  return map
}

function isForwardDeliveryConfirmed(result: DashboardEventForwardResult): boolean {
  return (
    result.ok &&
    result.failedChunks === 0 &&
    result.rejected === 0 &&
    result.unconfirmed === 0 &&
    (result.queued > 0 || result.accepted > 0 || result.duplicates > 0)
  )
}

function readHeaderCaseInsensitive(
  headers: Headers | Record<string, string | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined
  if (headers instanceof Headers) {
    const val = headers.get(name)
    return val !== null && val.trim().length > 0 ? val.trim() : undefined
  }
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.trim().length > 0) {
      return v.trim()
    }
  }
  return undefined
}

/**
 * Extracts a normalized visitor identifier from incoming HTTP headers (supporting `X-Visitor-Id`
 * from Chrome extensions / API clients, or `aisaas_vid` cookie) with safe fallback.
 */
export function extractVisitorIdFromHeaders(
  headers: Headers | Record<string, string | undefined> | undefined,
  fallback?: string,
): string {
  const headerVid = readHeaderCaseInsensitive(headers, 'x-visitor-id')
  if (headerVid) return headerVid

  const cookie = readHeaderCaseInsensitive(headers, 'cookie')
  if (cookie) {
    const m = /(?:^|;\s*)aisaas_vid=([^;]+)/.exec(cookie)
    if (m?.[1]?.trim()) {
      return decodeURIComponent(m[1].trim())
    }
  }

  return fallback && fallback.trim().length > 0 ? fallback.trim() : 'anonymous'
}

function deterministicConversionEventId(dedupKey: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < dedupKey.length; i++) {
    const c = dedupKey.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= c ^ (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  const hex = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
  return `conv_${hex}`
}

function isDashboardEventForwarder(
  value: DashboardEventForwarder | DashboardEventForwarderOptions,
): value is DashboardEventForwarder {
  return typeof (value as DashboardEventForwarder).forward === 'function'
}

/**
 * Server-side conversion fallback helper:
 * - Extracts `visitorId` (prioritizing explicit `visitorId` or `X-Visitor-Id` from Chrome extensions).
 * - Detects QA/internal markers (`X-AISaaS-QA`, `?utm_source=qa`, `aisaas_qa=1`, internal visitor prefixes, `request.cf`).
 * - Deduplicates via optional `idempotencyKey`.
 * - Forwards normalized 1P conversion events reliably via `sink` and/or `forwarder`, scheduling
 *   in `ctx.waitUntil(...)` when a Worker ExecutionContext is provided.
 */
export async function recordServerConversion(
  input: RecordServerConversionInput,
): Promise<RecordServerConversionResult> {
  const headers = input.headers ?? input.request?.headers
  const url = input.url ?? input.request?.url
  const cf = input.cf ?? (input.request as (Request & { cf?: EdgeCfMetadata }) | undefined)?.cf

  const visitorId =
    input.visitorId?.trim() || extractVisitorIdFromHeaders(headers, input.actorKey)

  let parsedPath = input.path
  let parsedUtmSource = input.utmSource
  if (url) {
    try {
      const parsed = new URL(url, 'https://example.invalid')
      if (!parsedPath) parsedPath = parsed.pathname || '/api'
      if (!parsedUtmSource) {
        const u = parsed.searchParams.get('utm_source')
        if (u && u.trim().length > 0) parsedUtmSource = u.trim()
      }
    } catch {
      // ignore invalid URL
    }
  }

  const classification = classifyTrafficEvent(
    {
      visitorId,
      eventName: input.eventName,
      utmSource: parsedUtmSource,
      firstTouchUtmSource: input.firstTouchUtmSource,
      props: input.props,
      url,
      headers,
      cf,
    },
    input.classifierConfig,
  )

  const propsInput = input.props ?? {}
  let validatedProps: Record<string, unknown> = propsInput
  if (input.whitelist) {
    const check = input.whitelist.validate(input.eventName, propsInput, 'server')
    if (!check.ok) {
      return {
        ok: false,
        deduplicated: false,
        visitorId,
        classification,
        error: check.error,
      }
    }
    validatedProps = check.data ?? {}
  }

  const dedupKey = input.idempotencyKey?.trim()
    ? `${input.projectId}:${input.env}:${input.eventName}:${input.idempotencyKey.trim()}`
    : null
  const store = input.dedupStore ?? defaultServerConversionDedup
  const inFlightMap = getInFlightMap(store)
  const destStateMap = getDestStateMap(store)

  const waitUntilFn =
    input.waitUntil ??
    (input.ctx && typeof input.ctx.waitUntil === 'function'
      ? input.ctx.waitUntil.bind(input.ctx)
      : undefined)

  const findActiveInFlight = (): ConversionInFlightEntry | undefined => {
    if (!dedupKey) return undefined
    const existing = inFlightMap.get(dedupKey)
    if (!existing) return undefined
    if (existing.expiresAtMs <= Date.now()) {
      inFlightMap.delete(dedupKey)
      return undefined
    }
    return existing
  }

  const coalesceInFlight = async (
    existing: ConversionInFlightEntry,
  ): Promise<RecordServerConversionResult> => {
    if (waitUntilFn) {
      waitUntilFn(existing.promise)
      return {
        ok: true,
        deduplicated: true,
        queued: true,
        confirmed: false,
        visitorId,
        classification,
        deliveryPromise: existing.promise,
      }
    }
    const outcome = await existing.promise
    return {
      ok: outcome.ok,
      deduplicated: true,
      queued: false,
      confirmed: outcome.confirmed,
      visitorId,
      classification,
      ...(outcome.forwardResult ? { forwardResult: outcome.forwardResult } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    }
  }

  if (dedupKey) {
    const alreadyInFlight = findActiveInFlight()
    if (alreadyInFlight) {
      return coalesceInFlight(alreadyInFlight)
    }
    const alreadySeen = await store.has(dedupKey)
    if (alreadySeen) {
      return {
        ok: true,
        deduplicated: true,
        queued: false,
        confirmed: true,
        visitorId,
        classification,
      }
    }
    // Re-check in-flight lock after async store.has() to safely coalesce concurrent callers
    const racedInFlight = findActiveInFlight()
    if (racedInFlight) {
      return coalesceInFlight(racedInFlight)
    }
  }

  const isInternal = Boolean(input.isInternal) || classification.is_internal
  const traffic: TrafficClass = isInternal ? 'internal' : classification.traffic
  const eventId = dedupKey
    ? deterministicConversionEventId(dedupKey)
    : `conv_${crypto.randomUUID().replace(/-/g, '')}`

  const event: FirstPartyEvent = FirstPartyEventSchema.parse({
    event_id: eventId,
    project_id: input.projectId,
    env: input.env,
    event_name: input.eventName,
    occurred_at: new Date().toISOString(),
    actor_key: input.actorKey,
    visitor_id: visitorId,
    operation_id: input.operationId,
    path: parsedPath ?? '/api',
    utm_source: parsedUtmSource,
    first_touch_utm_source: input.firstTouchUtmSource,
    is_internal: isInternal,
    traffic,
    country: cf?.country,
    asn: cf?.asn,
    as_org: cf?.asOrganization,
    props: validatedProps,
  })

  const markConfirmedDedup = async () => {
    if (!dedupKey) return
    if (store === defaultServerConversionDedup) {
      while (defaultServerConversionDedup.size >= DEFAULT_CONVERSION_DEDUP_MAX) {
        const oldest = defaultServerConversionDedup.values().next().value
        if (oldest === undefined) break
        defaultServerConversionDedup.delete(oldest)
      }
    }
    await store.add(dedupKey)
    destStateMap.delete(dedupKey)
  }

  const resolvedForwarder = input.forwarder
    ? isDashboardEventForwarder(input.forwarder)
      ? input.forwarder
      : createDashboardEventForwarder(input.forwarder)
    : undefined

  const needsSink = Boolean(input.sink)
  const needsForward = Boolean(resolvedForwarder)

  const runDelivery = async (): Promise<RecordServerConversionDeliveryResult> => {
    const destState: ConversionDestinationState = (dedupKey ? destStateMap.get(dedupKey) : undefined) ?? {
      sinkConfirmed: !needsSink,
      forwardConfirmed: !needsForward,
    }
    if (!needsSink) destState.sinkConfirmed = true
    if (!needsForward) destState.forwardConfirmed = true

    const errs: string[] = []
    let forwardResult: DashboardEventForwardResult | undefined

    if (needsSink && !destState.sinkConfirmed) {
      try {
        await input.sink!(event)
        destState.sinkConfirmed = true
      } catch (err) {
        errs.push(`sink error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (needsForward && !destState.forwardConfirmed) {
      try {
        forwardResult = await resolvedForwarder!.forward([event])
        if (isForwardDeliveryConfirmed(forwardResult)) {
          destState.forwardConfirmed = true
        } else {
          const reason =
            forwardResult.errors[0] ??
            `forward unconfirmed (rejected=${forwardResult.rejected}, unconfirmed=${forwardResult.unconfirmed})`
          errs.push(reason)
        }
      } catch (err) {
        errs.push(`forward error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const confirmed = destState.sinkConfirmed && destState.forwardConfirmed
    if (dedupKey) {
      if (confirmed) {
        try {
          await markConfirmedDedup()
        } catch {
          // keep destination state if permanent dedup store fails transiently
          destStateMap.set(dedupKey, destState)
        }
      } else {
        while (destStateMap.size >= DEFAULT_CONVERSION_DEDUP_MAX) {
          const oldest = destStateMap.keys().next().value
          if (oldest === undefined) break
          destStateMap.delete(oldest)
        }
        destStateMap.set(dedupKey, destState)
      }
    }

    return {
      ok: confirmed,
      confirmed,
      sinkConfirmed: destState.sinkConfirmed,
      forwardConfirmed: destState.forwardConfirmed,
      ...(forwardResult ? { forwardResult } : {}),
      ...(errs.length > 0 ? { error: errs.join('; ') } : {}),
    }
  }

  let deliveryPromise: Promise<RecordServerConversionDeliveryResult>
  if (dedupKey) {
    let entryRef: ConversionInFlightEntry | undefined
    deliveryPromise = Promise.resolve()
      .then(() => runDelivery())
      .finally(() => {
        if (inFlightMap.get(dedupKey) === entryRef) {
          inFlightMap.delete(dedupKey)
        }
      })
    entryRef = {
      expiresAtMs: Date.now() + DEFAULT_CONVERSION_INFLIGHT_TTL_MS,
      promise: deliveryPromise,
    }
    inFlightMap.set(dedupKey, entryRef)
  } else {
    deliveryPromise = runDelivery()
  }

  if (waitUntilFn) {
    waitUntilFn(deliveryPromise)
    return {
      ok: true,
      deduplicated: false,
      queued: true,
      confirmed: false,
      visitorId,
      classification,
      event,
      deliveryPromise,
    }
  }

  const outcome = await deliveryPromise

  return {
    ok: outcome.ok,
    deduplicated: false,
    queued: false,
    confirmed: outcome.confirmed,
    visitorId,
    classification,
    event,
    ...(outcome.forwardResult ? { forwardResult: outcome.forwardResult } : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
  }
}

export interface ServerConversionRecorderDefaults {
  projectId: string
  env: TargetEnv
  whitelist?: CompiledServerWhitelist
  classifierConfig?: TrafficClassifierConfig
  dedupStore?: ConversionDedupStoreLike
  sink?: (event: FirstPartyEvent) => Promise<void> | void
  forwarder?: DashboardEventForwarder | DashboardEventForwarderOptions
}

export function createServerConversionRecorder(defaults: ServerConversionRecorderDefaults) {
  const dedupStore = defaults.dedupStore ?? new Set<string>()
  return (
    input: Omit<RecordServerConversionInput, 'projectId' | 'env'> & {
      projectId?: string
      env?: TargetEnv
    },
  ): Promise<RecordServerConversionResult> =>
    recordServerConversion({
      ...defaults,
      dedupStore,
      ...input,
      projectId: input.projectId ?? defaults.projectId,
      env: input.env ?? defaults.env,
    })
}

export interface RecordOAuthSignInInput
  extends Omit<RecordServerConversionInput, 'eventName' | 'actorKey'> {
  /** Signed-in user/account identifier. */
  userId: string
  /** Optional explicit actor key (defaults to `user:${userId}`). */
  actorKey?: string
  /** OAuth provider name (e.g. `'google'`, `'github'`). */
  provider?: string
  /** Whether this sign-in created a brand-new account. */
  isNewUser?: boolean
  /** Override emitted event name (defaults to `'signed_in'`). */
  eventName?: string
  /** Cookie name used for cross-redirect attribution passthrough (defaults to `'oauth_utm'`). */
  oauthUtmCookieName?: string
  /** Optional pre-parsed OAuth attribution payload (overrides cookie lookup when provided). */
  attribution?: OAuthAttributionPayload | null
}

/**
 * Server-side OAuth sign-in event helper:
 * - Reads the short-lived `oauth_utm` cookie from the callback request to restore UTM attribution
 *   and QA isolation markers that would otherwise be stripped during cross-origin OAuth redirects.
 * - Delegates directly to `recordServerConversion` with `eventName: 'signed_in'`.
 */
export async function recordOAuthSignIn(
  input: RecordOAuthSignInInput,
): Promise<RecordServerConversionResult> {
  const attribution =
    input.attribution !== undefined
      ? input.attribution
      : parseOAuthUtmCookie(input.headers ?? input.request, input.oauthUtmCookieName)

  const utmSource = input.utmSource ?? attribution?.utm_source
  const firstTouchUtmSource = input.firstTouchUtmSource ?? attribution?.first_touch_utm_source
  const isInternal = Boolean(input.isInternal) || Boolean(attribution?.qa)

  const mergedProps: Record<string, unknown> = {
    ...(attribution?.utm_medium ? { utm_medium: attribution.utm_medium } : {}),
    ...(attribution?.utm_campaign ? { utm_campaign: attribution.utm_campaign } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.isNewUser !== undefined ? { is_new_user: input.isNewUser } : {}),
    ...(input.props ?? {}),
  }

  return recordServerConversion({
    ...input,
    eventName: input.eventName ?? 'signed_in',
    actorKey: input.actorKey ?? `user:${input.userId}`,
    ...(utmSource ? { utmSource } : {}),
    ...(firstTouchUtmSource ? { firstTouchUtmSource } : {}),
    isInternal,
    props: mergedProps,
  })
}
