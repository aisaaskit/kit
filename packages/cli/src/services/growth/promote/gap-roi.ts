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
import {
  ConsoleHttpError,
  consoleFetchJson,
  createConsoleAuthHttpError,
  resolveConsoleConnection,
} from '../../../core/console-client.js'

export type { PromoteSiteType, PromoteAppContext } from '../types.js'
import type { PromoteSiteType, PromoteAppContext } from '../types.js'

import {
  buildTrackedUrl,
  CURATED_PROMOTE_DIRECTORY,
  resolvePromoteAppContext,
  type DirectoryTarget,
} from './kit.js'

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
    aliases: ['githubawesome', 'githubawesomelists', 'githubawesomelistsnichepr', 'awesomelist', 'awesomelists'],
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
    if (entry.id === 'github-awesome' && norm.includes('awesome')) {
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
          if (isAwesomePath) return true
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
  let verifiableLinksTotal = 0
  let verifyTruncated = false

  if (opts.verifyLinks) {
    const allVerifiable = opts.existingAssets
      .map((a) => ({
        target_name: resolveAssetLabel(a) || 'unnamed_asset',
        url: resolveAssetUrl(a),
      }))
      .filter((item) => /^https?:\/\//i.test(item.url))
    verifiableLinksTotal = allVerifiable.length
    verifyTruncated = allVerifiable.length > 15
    const urlsToVerify = allVerifiable.slice(0, 15)

    const settled = await Promise.allSettled(
      urlsToVerify.map(async (item) => {
        try {
          assertSafePublicHttpUrl(item.url)
          let res = await fetchSafePublicUrl(
            item.url,
            { method: 'HEAD' },
            6000,
            fetchImpl,
          )
          if (res.status === 403 || res.status === 405) {
            res = await fetchSafePublicUrl(
              item.url,
              { method: 'GET' },
              6000,
              fetchImpl,
            )
          }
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
          verified_links_total: verifiableLinksTotal,
          truncated: verifyTruncated,
          dead_links_count: deadLinks.length,
          dead_links: deadLinks,
        }
      : {}),
  }
}

export const MIN_PROMOTE_ROI_SAMPLE_VISITORS = 30

export interface PromoteRoiChannelRow {
  channel: string
  visitors: number
  conversions: number
  conversion_pct: number
  tracked_assets: number
  estimated_revenue_usd: number
  rpv_usd: number | null
  recommendation: 'SCALE' | 'OPTIMIZE' | 'PRUNE' | 'NO_TRAFFIC_YET' | 'COLLECT_MORE_DATA'
}

export interface ContentFunnelRoiRow {
  asset_id: string
  title: string
  channel: string
  kind: string
  status: string
  utm_content: string | null
  placement: string | null
  direct_visitors: number
  reply_visitors: number
  total_visitors: number
  sample_viewed_2a: number
  own_input_2b: number
  paid_orders: number
  net_revenue_usd: number
  platform_clicks: number | null
  rpv_usd: number | null
  sample_size_sufficient: boolean
  recommendation: 'SCALE' | 'OPTIMIZE' | 'PRUNE' | 'NO_TRAFFIC_YET' | 'COLLECT_MORE_DATA'
}

function readOptionalFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function readNonNegInt(raw: unknown): number {
  const n = readOptionalFiniteNumber(raw)
  return n !== null && n > 0 ? Math.trunc(n) : 0
}

export function buildContentFunnelRoiReport(input: {
  appId: string
  windowDays: number
  rawPayload: Record<string, unknown>
}) {
  const rawItems = Array.isArray(input.rawPayload.items)
    ? input.rawPayload.items
    : Array.isArray(input.rawPayload.contents)
      ? input.rawPayload.contents
      : Array.isArray(input.rawPayload.rows)
        ? input.rawPayload.rows
        : Array.isArray(input.rawPayload.assets)
          ? input.rawPayload.assets
          : []

  const contents: ContentFunnelRoiRow[] = []
  let totalDirect = 0
  let totalReply = 0
  let totalVisitors = 0
  let totalSample2a = 0
  let totalOwn2b = 0
  let totalPaidOrders = 0
  let totalNetRev = 0
  let missingPlatformClicksCount = 0
  let lowSampleAssetsCount = 0

  for (const item of rawItems) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const directVisitors = readNonNegInt(rec.direct_visitors ?? rec.direct_uv)
    const replyVisitors = readNonNegInt(rec.reply_visitors ?? rec.reply_uv)
    const explicitTotal = readOptionalFiniteNumber(rec.total_visitors ?? rec.visitors)
    const rowVisitors =
      explicitTotal !== null && explicitTotal >= 0
        ? Math.max(Math.trunc(explicitTotal), directVisitors + replyVisitors)
        : directVisitors + replyVisitors
    const sample2a = readNonNegInt(
      rec.sample_viewed_2a ?? rec.sample_viewed ?? rec.sample_viewed_visitors,
    )
    const own2b = readNonNegInt(
      rec.own_input_2b ?? rec.own_input_preview_done ?? rec.own_input_preview_visitors,
    )
    const paidOrders = readNonNegInt(rec.paid_orders ?? rec.paid_conversions ?? rec.orders)
    const netRevenueUsd = Number(
      Math.max(0, readOptionalFiniteNumber(rec.net_revenue_usd ?? rec.revenue_usd) ?? 0).toFixed(2),
    )
    const platformClicks = readOptionalFiniteNumber(rec.platform_clicks ?? rec.clicks)
    if (platformClicks === null) missingPlatformClicksCount += 1

    const rpvUsd = rowVisitors > 0 ? Number((netRevenueUsd / rowVisitors).toFixed(4)) : null
    const sampleSufficient = rowVisitors >= MIN_PROMOTE_ROI_SAMPLE_VISITORS
    if (rowVisitors > 0 && !sampleSufficient) lowSampleAssetsCount += 1

    const own2bRate = rowVisitors > 0 ? own2b / rowVisitors : 0
    let recommendation: ContentFunnelRoiRow['recommendation'] = 'OPTIMIZE'
    if (rowVisitors === 0) {
      recommendation = 'NO_TRAFFIC_YET'
    } else if (rowVisitors < MIN_PROMOTE_ROI_SAMPLE_VISITORS) {
      // Strict low-sample guard: NEVER recommend PRUNE when visitors < 30
      recommendation = 'COLLECT_MORE_DATA'
    } else if (paidOrders > 0 || (own2b >= 3 && own2bRate >= 0.15)) {
      recommendation = 'SCALE'
    } else if (rowVisitors >= 50 && own2b === 0 && paidOrders === 0) {
      recommendation = 'PRUNE'
    }

    totalDirect += directVisitors
    totalReply += replyVisitors
    totalVisitors += rowVisitors
    totalSample2a += sample2a
    totalOwn2b += own2b
    totalPaidOrders += paidOrders
    totalNetRev += netRevenueUsd

    contents.push({
      asset_id: String(rec.asset_id ?? rec.id ?? 'unknown'),
      title: String(rec.title ?? rec.target_name ?? rec.asset_id ?? 'untitled'),
      channel: String(rec.channel ?? 'other'),
      kind: String(rec.kind ?? 'other'),
      status: String(rec.status ?? 'live'),
      utm_content:
        typeof rec.utm_content === 'string' && rec.utm_content.trim()
          ? rec.utm_content.trim()
          : null,
      placement:
        typeof rec.placement === 'string' && rec.placement.trim() ? rec.placement.trim() : null,
      direct_visitors: directVisitors,
      reply_visitors: replyVisitors,
      total_visitors: rowVisitors,
      sample_viewed_2a: sample2a,
      own_input_2b: own2b,
      paid_orders: paidOrders,
      net_revenue_usd: netRevenueUsd,
      platform_clicks: platformClicks !== null ? Math.max(0, Math.trunc(platformClicks)) : null,
      rpv_usd: rpvUsd,
      sample_size_sufficient: sampleSufficient,
      recommendation,
    })
  }

  contents.sort(
    (a, b) =>
      b.net_revenue_usd - a.net_revenue_usd ||
      b.own_input_2b - a.own_input_2b ||
      b.total_visitors - a.total_visitors,
  )

  const blindSpots: string[] = []
  if (missingPlatformClicksCount > 0) {
    blindSpots.push(
      `platform_clicks is unavailable (reported honestly as null) for ${missingPlatformClicksCount}/${contents.length} content asset(s); first-party landing visitors are used instead.`,
    )
  }
  if (lowSampleAssetsCount > 0) {
    blindSpots.push(
      `${lowSampleAssetsCount} content asset(s) have < ${MIN_PROMOTE_ROI_SAMPLE_VISITORS} visitors and are guarded as COLLECT_MORE_DATA (never PRUNE).`,
    )
  }

  const effectiveWindowDays =
    readOptionalFiniteNumber(input.rawPayload.window_days ?? input.rawPayload.days) ??
    input.windowDays

  return {
    app_id: input.appId,
    window_days: Math.trunc(effectiveWindowDays),
    source: 'content_funnel' as const,
    min_sample_visitors: MIN_PROMOTE_ROI_SAMPLE_VISITORS,
    summary: {
      total_assets: contents.length,
      total_visitors: totalVisitors,
      direct_visitors: totalDirect,
      reply_visitors: totalReply,
      sample_viewed_2a: totalSample2a,
      own_input_2b: totalOwn2b,
      paid_orders: totalPaidOrders,
      net_revenue_usd: Number(totalNetRev.toFixed(2)),
      total_revenue_usd: Number(totalNetRev.toFixed(2)),
      portfolio_rpv_usd:
        totalVisitors > 0 ? Number((totalNetRev / totalVisitors).toFixed(4)) : null,
      low_sample_assets_count: lowSampleAssetsCount,
    },
    contents,
    channels: contents.map((c) => ({
      channel: c.channel,
      asset_id: c.asset_id,
      visitors: c.total_visitors,
      conversions: c.own_input_2b,
      conversion_pct:
        c.total_visitors > 0 ? Number(((c.own_input_2b / c.total_visitors) * 100).toFixed(2)) : 0,
      tracked_assets: 1,
      estimated_revenue_usd: c.net_revenue_usd,
      rpv_usd: c.rpv_usd,
      recommendation: c.recommendation,
    })),
    blind_spots: blindSpots,
  }
}

export function computePromotionRoi(input: {
  appId: string
  windowDays: number
  channels: Array<{ channel: string; visitors: number; conversions: number; conversion_pct?: number }>
  distributions: DistributionAssetRecord[]
  totalRevenueUsd: number
  totalAiCostUsd: number
  totalVisitorsOverride?: number
}) {
  const summedChannelVisitors = input.channels.reduce((acc, c) => acc + Math.max(0, c.visitors), 0)
  const totalVisitors =
    typeof input.totalVisitorsOverride === 'number' &&
    Number.isFinite(input.totalVisitorsOverride) &&
    input.totalVisitorsOverride >= 0
      ? input.totalVisitorsOverride
      : summedChannelVisitors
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
      totalConversions > 0
        ? conv / totalConversions
        : summedChannelVisitors > 0
          ? vis / summedChannelVisitors
          : 0
    const estRev = Number((input.totalRevenueUsd * share).toFixed(2))
    const rpv = vis > 0 ? Number((estRev / vis).toFixed(4)) : null
    const trackedAssets = distCountByBucket.get(ch.channel.toLowerCase()) ?? 0

    let recommendation: PromoteRoiChannelRow['recommendation'] = 'OPTIMIZE'
    if (vis === 0) {
      recommendation = 'NO_TRAFFIC_YET'
    } else if (vis < MIN_PROMOTE_ROI_SAMPLE_VISITORS) {
      recommendation = 'COLLECT_MORE_DATA'
    } else if (
      vis >= MIN_PROMOTE_ROI_SAMPLE_VISITORS &&
      conv >= 3 &&
      (convPct >= 15 || (rpv !== null && rpv >= 0.05))
    ) {
      recommendation = 'SCALE'
    } else if (conv < 3 && (convPct >= 15 || (rpv !== null && rpv >= 0.05))) {
      recommendation = 'COLLECT_MORE_DATA'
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

export async function fetchDashboardJsonOptional<T>(
  ctx: CommandContext,
  env: 'sandbox' | 'production',
  path: string,
  method: 'GET' | 'POST' = 'GET',
  body?: unknown,
  opts?: { timeoutMs?: number },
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

  const resolvedConn = resolveConsoleConnection({
    targetEnv: env,
    flags: ctx.flags,
    cwd: ctx.cwd,
    allowMissing: true,
  })
  const activeWorkspace =
    resolvedConn.workspaceId ??
    resolveActiveWorkspaceId(getStringFlag(ctx.flags, 'workspace'), {
      contextName: getStringFlag(ctx.flags, 'context'),
    })

  try {
    const data = await consoleFetchJson<T>(
      {
        ...resolvedConn,
        baseUrl,
        token,
        ...(activeWorkspace ? { workspaceId: activeWorkspace } : {}),
        allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      },
      path,
      {
        method,
        ...(body !== undefined ? { body } : {}),
        timeoutMs: opts?.timeoutMs ?? 15_000,
        maxRetries: 0,
      },
    )
    return { ok: true, data }
  } catch (err) {
    if (err instanceof ConsoleHttpError) {
      return { ok: false, reason: `HTTP ${err.status}`, status: err.status }
    }
    if (err instanceof CliExecutionError) {
      const errData =
        err.data && typeof err.data === 'object' && !Array.isArray(err.data)
          ? (err.data as Record<string, unknown>)
          : null
      const status =
        typeof errData?.http_status === 'number'
          ? errData.http_status
          : typeof errData?.status === 'number'
            ? errData.status
            : err.code === 'AUTH_TOKEN_EXPIRED' || err.code === 'AUTH_REQUIRED' || err.code === 'AUTH_INVALID_TOKEN'
              ? 401
              : err.code === 'FORBIDDEN' || err.code === 'PLAN_UPGRADE_REQUIRED' || err.code === 'PLAN_QUOTA_EXCEEDED'
                ? 403
                : err.code === 'INSUFFICIENT_PATROL_CREDITS' || err.code === 'INSUFFICIENT_CREDITS'
                  ? 402
                  : undefined
      return { ok: false, reason: err.reason || err.code, ...(status !== undefined ? { status } : {}) }
    }
    return { ok: false, reason: (err as Error)?.message ?? String(err) }
  }
}

export function resolvePromoteEnv(ctx: CommandContext): 'sandbox' | 'production' {
  const raw = (ctx.env ?? getStringFlag(ctx.flags, 'env') ?? 'production') as TargetEnv
  return raw === 'sandbox' ? 'sandbox' : 'production'
}

