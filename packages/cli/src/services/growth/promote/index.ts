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
  CURATED_PROMOTE_DIRECTORY,
  generatePromotionKit,
  resolvePromoteAppContext,
  smartTrimCopy,
  type DirectoryTarget,
} from './kit.js'
import {
  applyRadarOpportunityAttribution,
  classifyRadarPostType,
  isPre2024Timestamp,
  runPromoteRadar,
} from './radar.js'
import {
  analyzePromotionGap,
  buildContentFunnelRoiReport,
  computePromotionRoi,
  fetchDashboardJsonOptional,
  resolvePromoteEnv,
  type DistributionAssetRecord,
} from './gap-roi.js'
import {
  handlePromoteMediaCommand,
  PROMOTE_MEDIA_SPEC,
} from './media.js'
import {
  derivePublishDedupKey,
  resolvePublishPlatformPolicy,
  validateIsoTimestamp,
  type PublishPlatform,
} from '../publish.js'

export * from './kit.js'
export * from './radar.js'
export * from './gap-roi.js'
export * from './media.js'
export * from './video-gate.js'
export * from './video.js'

const PROMOTE_KIT_SPEC: CommandSpec = {
  id: 'growth.promote.kit',
  path: ['growth', 'promote', 'kit'],
  summary:
    'Generate multi-channel launch & creator promo kit (Directory card, X thread, Reddit post, Product Hunt, Newsletter, GitHub rules repo, YouTube / YouTube Shorts video metadata) with standardized UTM links',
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
        description: 'Comma-separated channels: directory,x,reddit,producthunt,newsletter,github_rules_repo,youtube,youtube_shorts',
      },
      register: {
        type: 'boolean',
        description:
          'Register draft distribution assets in Console first to obtain asset_id and inject utm_content=<asset_id> and ak_pl=<placement> into every generated link',
      },
      schedule: {
        type: 'boolean',
        description:
          'After generating channel copy and registering distribution_assets, schedule qualifying channels (github_rules_repo, x_official, reddit_draft) into Console POST /v1/control/publish-schedules with utm_content=<asset_id>&ak_pl=...',
      },
      'scheduled-for': {
        type: 'string',
        description:
          'Optional ISO-8601 UTC publish timestamp applied when --schedule is passed',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Console environment when --register or --schedule is passed (default: production)',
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
      registered_assets: { type: 'array' },
      scheduled_posts: { type: 'array' },
    },
  },
  useWhen: ['Preparing launch or feature-release promotional copy and UTM links across multiple creator channels'],
  avoidWhen: ['Posting directly to personal social accounts (this command generates reviewable drafts only)'],
  examples: [
    'aisaaskit growth promote kit --project my-app --json',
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
      'save-leads': {
        type: 'boolean',
        description:
          'Save qualifying opportunities (excluding self_promo and pre-2024 posts) to Console via POST /v1/control/leads and inject ak_pl=reply_<lead_id>',
      },
      'asset-id': {
        type: 'string',
        description: 'Optional distribution asset_id to inject as utm_content=<asset_id> in reply links',
      },
      placement: {
        type: 'string',
        description: 'Optional placement tag (ak_pl) for generated reply tracked links (default when --save-leads: reply_<lead_id>)',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Console environment when --triage or --save-leads is enabled (default: production)',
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
    'aisaaskit growth promote radar --project my-app --query "saas compliance check" --json',
    'aisaaskit growth promote radar --project my-app --query "csv data cleaner" --competitor competitor-a --limit 8 --json',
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
    'aisaaskit growth promote gap --project my-app --env production --json',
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
    'aisaaskit growth promote roi --project my-app --days 14 --env production --json',
  ],
}

export function registerPromoteService(registry: CommandRegistry): void {
  registry.registerService('growth', 'builtin')

  registry.register(PROMOTE_KIT_SPEC, async (ctx) => {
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
    const shouldSchedule = getBooleanFlag(ctx.flags, 'schedule')
    const scheduledForRaw = getStringFlag(ctx.flags, 'scheduled-for')?.trim() || undefined
    const scheduledForIso = scheduledForRaw
      ? validateIsoTimestamp(scheduledForRaw, 'scheduled-for')
      : undefined
    const shouldRegister = getBooleanFlag(ctx.flags, 'register') || shouldSchedule
    const env = resolvePromoteEnv(ctx)

    const assetIds: Partial<Record<string, string>> = {}
    const placements: Partial<Record<string, string>> = {}
    const registeredAssets: Array<Record<string, unknown>> = []
    const scheduledPosts: Array<Record<string, unknown>> = []
    const notices: string[] = []

    if (shouldRegister) {
      const channelSpecs: Array<{
        key: string
        channel: string
        kind: string
        placement: string
        title: string
      }> = [
        { key: 'directory', channel: 'directory', kind: 'directory', placement: 'directory_listing', title: `${app.name} Directory Card` },
        { key: 'x', channel: 'x', kind: 'social_post', placement: 'social_x_post', title: `${app.name} X Launch Post` },
        { key: 'reddit', channel: 'reddit', kind: 'community_reply', placement: 'reply_reddit_launch', title: `${app.name} Reddit Launch Post` },
        { key: 'producthunt', channel: 'producthunt', kind: 'directory', placement: 'directory_producthunt', title: `${app.name} Product Hunt Launch` },
        { key: 'newsletter', channel: 'newsletter', kind: 'newsletter', placement: 'outreach_newsletter', title: `${app.name} Newsletter Blurb` },
        { key: 'github_rules_repo', channel: 'github_rules_repo', kind: 'github_rules_repo', placement: 'readme_rules_cta', title: `${app.name} Open-Source Rules Repo` },
        { key: 'youtube', channel: 'youtube', kind: 'short_video', placement: 'sched_youtube', title: `${app.name} YouTube Demo Video` },
      ]
      const activeSet = new Set(
        (channels ?? channelSpecs.map((c) => c.key)).map((c) => c.trim().toLowerCase()),
      )
      const effectiveCampaign = campaign ?? `${app.app_id}-launch`

      for (const spec of channelSpecs) {
        const matched =
          activeSet.has(spec.key) ||
          (spec.key === 'x' && activeSet.has('twitter')) ||
          (spec.key === 'github_rules_repo' && (activeSet.has('github') || activeSet.has('rules_repo'))) ||
          (spec.key === 'youtube' && (activeSet.has('youtube_shorts') || activeSet.has('video')))
        if (!matched) continue

        placements[spec.key] = spec.placement
        const regRes = await fetchDashboardJsonOptional<Record<string, unknown>>(
          ctx,
          env,
          projectApiPath(app.app_id, env, '/distributions'),
          'POST',
          {
            kind: spec.kind,
            channel: spec.channel,
            title: spec.title,
            target_name: spec.title,
            status: 'draft',
            placement: spec.placement,
            utm_campaign: effectiveCampaign,
            url: app.base_url,
          },
        )
        if (regRes.ok) {
          const data = regRes.data ?? {}
          const nested =
            data.asset && typeof data.asset === 'object'
              ? (data.asset as Record<string, unknown>)
              : null
          const resolvedId = String(
            data.asset_id ?? data.id ?? nested?.asset_id ?? nested?.id ?? '',
          ).trim()
          if (resolvedId) {
            assetIds[spec.key] = resolvedId
          }
          registeredAssets.push({
            channel: spec.key,
            kind: spec.kind,
            placement: spec.placement,
            asset_id: resolvedId || null,
            status: 'draft',
          })
        } else {
          notices.push(`register_draft_skipped:${spec.key}:${regRes.reason}`)
        }
      }
    }

    const kit = generatePromotionKit(app, {
      campaign,
      channels,
      ...(shouldRegister ? { assetIds, placements } : {}),
    })

    if (shouldSchedule) {
      interface ScheduleCandidate {
        channel: string
        platform: PublishPlatform
        title: string
        body: string
        tracked_url: string
        canonical_url: string
        angle_key: string
        asset_id?: string
        tags?: string[]
      }

      const scheduleCandidates: ScheduleCandidate[] = []
      const rulesAsset = kit.assets.github_rules_repo as
        | {
            repo_name?: string
            readme_template?: string
            tracked_url?: string
            topics?: string[]
          }
        | undefined
      if (rulesAsset && typeof rulesAsset.readme_template === 'string') {
        scheduleCandidates.push({
          channel: 'github_rules_repo',
          platform: 'github_rules_repo',
          title: `${app.name} Open-Source Rules Repo (${rulesAsset.repo_name ?? `${app.app_id}-rules`})`,
          body: rulesAsset.readme_template,
          tracked_url: rulesAsset.tracked_url ?? kit.utm_links.github_rules_repo,
          canonical_url: app.base_url,
          angle_key: `${kit.campaign}:github_rules_repo`,
          ...(assetIds.github_rules_repo ? { asset_id: assetIds.github_rules_repo } : {}),
          ...(Array.isArray(rulesAsset.topics) ? { tags: rulesAsset.topics } : {}),
        })
      }

      const xAsset = kit.assets.x_thread as
        | {
            cold_start_template?: {
              main_post?: { text?: string }
              reply_1?: { text?: string; tracked_url?: string }
              reply_2?: { text?: string; tracked_url?: string }
            }
          }
        | undefined
      if (xAsset?.cold_start_template?.main_post?.text) {
        const reply1Url = xAsset.cold_start_template.reply_1?.tracked_url ?? kit.utm_links.x_reply_1
        const bodyParts = [
          xAsset.cold_start_template.main_post.text,
          xAsset.cold_start_template.reply_1?.text
            ? `---\n[Reply 1]\n${xAsset.cold_start_template.reply_1.text}`
            : '',
          xAsset.cold_start_template.reply_2?.text
            ? `---\n[Reply 2]\n${xAsset.cold_start_template.reply_2.text}`
            : '',
        ].filter(Boolean)
        scheduleCandidates.push({
          channel: 'x',
          platform: 'x_official',
          title: `${app.name} X Cold-Start Thread (${kit.campaign})`,
          body: bodyParts.join('\n\n'),
          tracked_url: reply1Url,
          canonical_url: app.base_url,
          angle_key: `${kit.campaign}:x_official`,
          ...(assetIds.x ? { asset_id: assetIds.x } : {}),
        })
      }

      const redditAsset = kit.assets.reddit_post as
        | {
            title?: string
            body?: string
            tracked_url?: string
          }
        | undefined
      if (redditAsset && typeof redditAsset.title === 'string' && typeof redditAsset.body === 'string') {
        scheduleCandidates.push({
          channel: 'reddit',
          platform: 'reddit_draft',
          title: redditAsset.title,
          body: redditAsset.body,
          tracked_url: redditAsset.tracked_url ?? kit.utm_links.reddit,
          canonical_url: app.base_url,
          angle_key: `${kit.campaign}:reddit_draft`,
          ...(assetIds.reddit ? { asset_id: assetIds.reddit } : {}),
        })
      }

      for (const item of scheduleCandidates) {
        const policy = resolvePublishPlatformPolicy(item.platform)
        const schedRes = await fetchDashboardJsonOptional<Record<string, unknown>>(
          ctx,
          env,
          controlApiPath('/publish-schedules'),
          'POST',
          {
            project_id: app.app_id,
            platform: item.platform,
            title: item.title,
            body_markdown: item.body,
            canonical_url: item.canonical_url,
            tracked_url: item.tracked_url,
            autonomy_mode: policy.autonomy_level,
            autonomy_level: policy.autonomy_level,
            angle_key: item.angle_key,
            dedup_key: derivePublishDedupKey(app.app_id, item.platform, item.title, item.angle_key),
            ...(item.tags && item.tags.length > 0 ? { tags: item.tags } : {}),
            ...(item.asset_id ? { asset_id: item.asset_id } : {}),
            ...(scheduledForIso ? { scheduled_for: scheduledForIso } : {}),
          },
        )
        if (schedRes.ok) {
          const data = schedRes.data ?? {}
          const nested =
            data.schedule && typeof data.schedule === 'object'
              ? (data.schedule as Record<string, unknown>)
              : null
          const scheduleId = String(
            data.schedule_id ?? data.id ?? nested?.schedule_id ?? nested?.id ?? '',
          ).trim()
          const resolvedStatus = String(
            data.status ??
              nested?.status ??
              (policy.requires_human_approval ? 'awaiting_a4' : 'queued_l1'),
          )
          scheduledPosts.push({
            channel: item.channel,
            platform: item.platform,
            autonomy_level: policy.autonomy_level,
            asset_id: item.asset_id ?? null,
            tracked_url: item.tracked_url,
            schedule_id: scheduleId || null,
            status: resolvedStatus,
          })
        } else {
          notices.push(`schedule_post_skipped:${item.platform}:${schedRes.reason}`)
        }
      }
    }

    return okResult(
      'growth.promote.kit',
      {
        ...kit,
        ...(shouldRegister ? { registered: true, env, registered_assets: registeredAssets } : {}),
        ...(shouldSchedule ? { scheduled: true, scheduled_posts: scheduledPosts } : {}),
      },
      notices.length > 0 ? { notices } : undefined,
    )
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
    const saveLeads = getBooleanFlag(ctx.flags, 'save-leads')
    const assetId = getStringFlag(ctx.flags, 'asset-id')?.trim() || undefined
    const explicitPlacement = getStringFlag(ctx.flags, 'placement')?.trim() || undefined
    const env = resolvePromoteEnv(ctx)

    const report = await runPromoteRadar({
      app,
      query: queryInput,
      competitor,
      extraPositionals: ctx.positionals,
      sources,
      days,
      limit,
      assetId,
      placement: explicitPlacement,
    })

    let triagedCount = 0
    const triageNotices: string[] = []
    const savedLeads: Array<Record<string, unknown>> = []
    let skippedSelfPromoCount = 0
    let skippedPre2024Count = 0

    if (saveLeads && report.opportunities.length > 0) {
      for (let i = 0; i < report.opportunities.length; i += 1) {
        const opp = report.opportunities[i]!
        const postType = opp.post_type ?? classifyRadarPostType(opp)
        if (postType === 'self_promo') {
          skippedSelfPromoCount += 1
          continue
        }
        if (isPre2024Timestamp(opp.created_at)) {
          skippedPre2024Count += 1
          continue
        }
        const externalId = `${opp.source}:${opp.url.replace(/^https?:\/\//i, '').replace(/\/+$/, '')}`.slice(0, 240)
        const res = await fetchDashboardJsonOptional<Record<string, unknown>>(
          ctx,
          env,
          controlApiPath('/leads'),
          'POST',
          {
            project_id: app.app_id,
            post_type: postType,
            source_platform: opp.source,
            external_id: externalId,
            url: opp.url,
            title: opp.title,
            excerpt: smartTrimCopy(opp.title, 240),
            reply_draft: opp.reply_draft,
            intent_score: opp.intent_score,
            ...(opp.created_at ? { source_published_at: opp.created_at } : {}),
            ...(assetId ? { asset_id: assetId, source_asset_id: assetId } : {}),
          },
        )
        if (res.ok) {
          const data = res.data ?? {}
          const nested =
            data.lead && typeof data.lead === 'object'
              ? (data.lead as Record<string, unknown>)
              : null
          const acceptedArr = Array.isArray(data.accepted)
            ? (data.accepted as Array<Record<string, unknown>>)
            : null
          const rejectedArr = Array.isArray(data.rejected)
            ? (data.rejected as Array<Record<string, unknown>>)
            : null
          const firstAccepted = acceptedArr?.[0] ?? null
          if (acceptedArr && acceptedArr.length === 0 && rejectedArr && rejectedArr.length > 0) {
            const reason = String(rejectedArr[0]?.reason ?? 'rejected_by_console')
            triageNotices.push(`save_lead_rejected:${reason}`)
            continue
          }
          const leadId = String(
            data.lead_id ?? data.id ?? nested?.lead_id ?? nested?.id ?? firstAccepted?.lead_id ?? firstAccepted?.id ?? '',
          ).trim()
          const targetPlacement = explicitPlacement ?? (leadId ? `reply_${leadId}` : undefined)
          const updatedOpp = applyRadarOpportunityAttribution(opp, app, {
            assetId,
            placement: targetPlacement,
            leadId: leadId || undefined,
          })
          report.opportunities[i] = updatedOpp
          savedLeads.push({
            lead_id: leadId || null,
            source_platform: opp.source,
            post_type: postType,
            url: opp.url,
            placement: updatedOpp.placement ?? null,
            tracked_landing_url: updatedOpp.tracked_landing_url,
          })
        } else {
          triageNotices.push(`save_lead_skipped:${res.reason}`)
        }
      }
    }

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
      ...(saveLeads
        ? {
            saved_leads_count: savedLeads.length,
            saved_leads: savedLeads,
            skipped_self_promo_count: skippedSelfPromoCount,
            skipped_pre_2024_count: skippedPre2024Count,
          }
        : {}),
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

    // Dual-Flywheel primary path: try Console per-content true attribution funnel first
    const contentFunnelPath = projectApiPath(appId, env, `/content-funnel?days=${days}`)
    const contentFunnelRes = await fetchDashboardJsonOptional<Record<string, unknown>>(
      ctx,
      env,
      contentFunnelPath,
      'GET',
      undefined,
      { timeoutMs: 8_000 },
    )
    if (!contentFunnelRes.ok && (contentFunnelRes.status === 401 || contentFunnelRes.status === 403)) {
      throw createConsoleAuthHttpError({
        status: contentFunnelRes.status,
        env,
        endpoint: contentFunnelPath,
      })
    }
    if (contentFunnelRes.ok && contentFunnelRes.data && typeof contentFunnelRes.data === 'object') {
      const hasContentArray =
        Array.isArray(contentFunnelRes.data.items) ||
        Array.isArray(contentFunnelRes.data.contents) ||
        Array.isArray(contentFunnelRes.data.rows) ||
        Array.isArray(contentFunnelRes.data.assets)
      if (hasContentArray) {
        const cfReport = buildContentFunnelRoiReport({
          appId,
          windowDays: days,
          rawPayload: contentFunnelRes.data,
        })
        return okResult('growth.promote.roi', {
          ...cfReport,
          env,
        })
      }
    }

    const [sourceRes, distRes, revRes] = await Promise.all([
      fetchDashboardJsonOptional<{
        rows?: Array<{ channel: string; visitors: number; conversions: number; conversion_pct?: number }>
        visitors?: number
        window_days?: number
        days?: number
      }>(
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
        window_days?: number
        days?: number
        totals?: {
          total_revenue_usd?: number
          revenue_usd?: number
          ai_cost_usd?: number
          ai_usage_cost_usd?: number
        }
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

    // Fail closed on auth errors from ANY endpoint
    const failedAuthStatuses = [
      { res: sourceRes, path: projectApiPath(appId, env, `/breakdown?by=source&days=${days}`) },
      { res: revRes, path: projectApiPath(appId, env, `/revenue?days=${days}`) },
      { res: distRes, path: projectApiPath(appId, env, '/distributions') },
    ]
    for (const item of failedAuthStatuses) {
      if (!item.res.ok && (item.res.status === 401 || item.res.status === 403)) {
        throw createConsoleAuthHttpError({
          status: item.res.status,
          env,
          endpoint: item.path,
        })
      }
    }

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
      throw new CliExecutionError({
        code: 'CONTROL_PLANE_UNAVAILABLE',
        category: 'remote',
        reason: `Unable to reach AISaaS Console for promote roi (${sourceRes.reason}).`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable: true,
      })
    }

    const endpointErrors: Array<{ endpoint: string; reason: string; status?: number }> = []
    const notices: string[] = []
    if (!sourceRes.ok) {
      endpointErrors.push({
        endpoint: '/breakdown?by=source',
        reason: sourceRes.reason,
        ...(sourceRes.status !== undefined ? { status: sourceRes.status } : {}),
      })
      notices.push(`breakdown_failed: /breakdown?by=source failed (${sourceRes.reason}); channel visitor/conversion data is incomplete.`)
    }
    if (!revRes.ok) {
      endpointErrors.push({
        endpoint: '/revenue',
        reason: revRes.reason,
        ...(revRes.status !== undefined ? { status: revRes.status } : {}),
      })
      notices.push(`revenue_failed: /revenue failed (${revRes.reason}); revenue & AI cost metrics could not be loaded.`)
    }
    if (!distRes.ok) {
      endpointErrors.push({
        endpoint: '/distributions',
        reason: distRes.reason,
        ...(distRes.status !== undefined ? { status: distRes.status } : {}),
      })
      notices.push(`distributions_failed: /distributions failed (${distRes.reason}); distribution asset counts unavailable.`)
    }

    const sourceWindowDays =
      sourceRes.ok &&
      typeof (sourceRes.data.window_days ?? sourceRes.data.days) === 'number' &&
      Number.isFinite(sourceRes.data.window_days ?? sourceRes.data.days)
        ? Number(sourceRes.data.window_days ?? sourceRes.data.days)
        : undefined
    const revWindowDays =
      revRes.ok &&
      typeof (revRes.data.window_days ?? revRes.data.days) === 'number' &&
      Number.isFinite(revRes.data.window_days ?? revRes.data.days)
        ? Number(revRes.data.window_days ?? revRes.data.days)
        : undefined
    const windowMismatch =
      (sourceWindowDays !== undefined && sourceWindowDays !== days) ||
      (revWindowDays !== undefined && revWindowDays !== days)
    const effectiveWindowDays = sourceWindowDays ?? revWindowDays ?? days
    if (windowMismatch) {
      notices.push(
        `window_mismatch: requested ${days}d window, but Console returned actual window_days=${effectiveWindowDays} (breakdown=${sourceWindowDays ?? 'n/a'}d, revenue=${revWindowDays ?? 'n/a'}d).`,
      )
    }

    const channels = sourceRes.ok && Array.isArray(sourceRes.data.rows) ? sourceRes.data.rows : []
    const totalVisitorsOverride =
      sourceRes.ok &&
      typeof sourceRes.data.visitors === 'number' &&
      Number.isFinite(sourceRes.data.visitors) &&
      sourceRes.data.visitors >= 0
        ? sourceRes.data.visitors
        : undefined
    const distributions = distRes.ok ? (distRes.data.assets ?? distRes.data.items ?? []) : []
    const revTotals =
      revRes.ok && revRes.data.totals && typeof revRes.data.totals === 'object'
        ? revRes.data.totals
        : undefined
    const totalRevenueUsd = revRes.ok
      ? Number(
          revTotals?.total_revenue_usd ??
            revTotals?.revenue_usd ??
            revRes.data.total_revenue_usd ??
            revRes.data.revenue_usd ??
            revRes.data.layers?.net_revenue_usd ??
            0,
        ) || 0
      : 0
    const totalAiCostUsd = revRes.ok
      ? Number(
          revTotals?.ai_cost_usd ??
            revTotals?.ai_usage_cost_usd ??
            revRes.data.ai_usage_cost_usd ??
            revRes.data.ai_cost_usd ??
            revRes.data.layers?.ai_usage_cost_usd ??
            0,
        ) || 0
      : 0

    const roi = computePromotionRoi({
      appId,
      windowDays: effectiveWindowDays,
      channels,
      distributions,
      totalRevenueUsd,
      totalAiCostUsd,
      totalVisitorsOverride,
    })

    const combinedBlindSpots = [...roi.blind_spots]
    for (const errItem of endpointErrors) {
      combinedBlindSpots.push(`Endpoint ${errItem.endpoint} failed (${errItem.reason}) — metrics are partial/degraded.`)
    }
    if (windowMismatch) {
      combinedBlindSpots.push(
        `Window mismatch: requested ${days}d but backend returned ${effectiveWindowDays}d.`,
      )
    }

    return okResult(
      'growth.promote.roi',
      {
        ...roi,
        blind_spots: combinedBlindSpots,
        env,
        ...(windowMismatch ? { requested_window_days: days, window_mismatch: true } : {}),
        ...(endpointErrors.length > 0 ? { degraded: true, endpoint_errors: endpointErrors } : {}),
      },
      notices.length > 0 ? { notices } : undefined,
    )
  })

  registry.register(PROMOTE_MCP_REGISTRY_SPEC, async (ctx) => {
    const app = resolvePromoteAppContext({
      projectDir: ctx.projectDir ?? getStringFlag(ctx.flags, 'dir') ?? ctx.cwd,
      appId: ctx.project ?? getStringFlag(ctx.flags, 'project'),
      explicitUrl: getStringFlag(ctx.flags, 'site-url'),
    })
    const env = resolvePromoteEnv(ctx)
    return handlePromoteMcpRegistryCommand(ctx, app, env)
  })

  registry.register(PROMOTE_MEDIA_SPEC, handlePromoteMediaCommand, {
    service: 'growth',
    owner: 'builtin',
  })
}

