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
import { runPromoteRadar } from './radar.js'
import {
  analyzePromotionGap,
  computePromotionRoi,
  fetchDashboardJsonOptional,
  resolvePromoteEnv,
  type DistributionAssetRecord,
} from './gap-roi.js'

export * from './kit.js'
export * from './radar.js'
export * from './gap-roi.js'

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
}

