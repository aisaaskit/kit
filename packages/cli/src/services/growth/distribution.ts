import { EXIT_CODES, projectApiPath, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { resolveConsoleConnection } from '../../core/console-client.js'
import { CliExecutionError, okResult, type CommandResult } from '../../core/envelope.js'
import type { CommandContext } from '../../core/registry.js'
import {
  loadJsonFileInput,
  parseOptionalFloat,
  parsePositiveInt,
  requestDashboard,
  requireAppId,
  resolveDashboardConnection,
  resolveRemoteEnv,
  wrapDashboardError,
} from './client.js'
import { DISTRIBUTION_CHANNEL_ALIASES } from './types.js'

export const DISTRIBUTION_ASSET_KINDS = [
  'directory',
  'social_post',
  'community_reply',
  'blog_syndication',
  'short_video',
  'github_rules_repo',
  'github_pr',
  'outreach',
  'store_extension',
  'newsletter',
  'other',
] as const

export type DistributionAssetKind = (typeof DISTRIBUTION_ASSET_KINDS)[number]

export const DISTRIBUTION_ASSET_STATUSES = [
  'draft',
  'pending_approval',
  'scheduled',
  'reconciling',
  'planned',
  'submitted',
  'approved',
  'live',
  'rejected',
  'needs_update',
  'deferred',
  'retired',
] as const

export type DistributionAssetStatus = (typeof DISTRIBUTION_ASSET_STATUSES)[number]

const VALID_DISTRIBUTION_KINDS = new Set<string>(DISTRIBUTION_ASSET_KINDS)

export function normalizeDistributionChannel(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  return DISTRIBUTION_CHANNEL_ALIASES[trimmed] ?? trimmed
}

function inferDistributionKind(
  explicitKind: string | undefined,
  channel: string,
): DistributionAssetKind {
  if (explicitKind && VALID_DISTRIBUTION_KINDS.has(explicitKind)) {
    return explicitKind as DistributionAssetKind
  }
  const low = channel.toLowerCase()
  if (low === 'github_rules_repo' || low.includes('rules_repo') || low.includes('rules-repo')) {
    return 'github_rules_repo'
  }
  if (low.includes('github') || low === 'pr') return 'github_pr'
  if (low.includes('chrome') || low.includes('cws') || low.includes('extension') || low.includes('store')) {
    return 'store_extension'
  }
  if (low.includes('newsletter') || low.includes('substack')) return 'newsletter'
  if (low.includes('video') || low.includes('youtube') || low.includes('tiktok') || low.includes('reels')) {
    return 'short_video'
  }
  if (low.includes('devto') || low.includes('hashnode') || low.includes('medium') || low.includes('blog')) {
    return 'blog_syndication'
  }
  if (low.includes('outreach') || low.includes('reddit') || low === 'x' || low.includes('twitter')) {
    return 'outreach'
  }
  if (VALID_DISTRIBUTION_KINDS.has(low)) {
    return low as DistributionAssetKind
  }
  return 'directory'
}

export const GROWTH_DISTRIBUTION_ADD_SPEC: CommandSpec = {
  id: 'growth.distribution.add',
  path: ['growth', 'distribution', 'add'],
  summary: 'Register or update an external distribution submission (directory, store extension, outreach, GitHub PR, newsletter)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target environment' },
      'asset-id': { type: 'string', description: 'Optional existing asset_id to update in-place without creating a duplicate' },
      channel: {
        type: 'string',
        description:
          'Distribution channel name (canonical: directory, community, producthunt, hackernews, indiehackers, github_pr, chrome_web_store, gmail, reddit, x, newsletter; common aliases auto-normalized)',
      },
      'target-name': { type: 'string', description: 'Target directory, publication, or listing title' },
      'target-url': { type: 'string', description: 'Destination directory or submission page URL' },
      'submitted-url': { type: 'string', description: 'Live listing or submitted campaign URL' },
      status: {
        type: 'string',
        enum: [...DISTRIBUTION_ASSET_STATUSES],
        description: 'Submission lifecycle status (default: submitted)',
      },
      'cost-usd': { type: 'number', description: 'Optional listing or sponsorship cost in USD' },
      notes: { type: 'string', description: 'Optional submission notes or follow-up details' },
      kind: {
        type: 'string',
        enum: [...DISTRIBUTION_ASSET_KINDS],
        description: 'Optional asset kind override',
      },
      'parent-asset-id': { type: 'string', description: 'Optional parent asset_id (e.g. reply or derivative linked to a main asset)' },
      'superseded-by': { type: 'string', description: 'Optional replacement asset_id if superseding a retired asset' },
      'retire-reason': { type: 'string', description: 'Optional retirement/deferral rationale' },
      placement: { type: 'string', description: 'Optional attribution placement tag (ak_pl, e.g. reply_x_1, bio_link)' },
      'external-post-id': { type: 'string', description: 'Optional external platform post/thread/PR ID' },
      'remote-applied': {
        type: 'string',
        enum: ['yes', 'no', 'unknown'],
        description: 'Whether the remote publication side effect was confirmed applied (yes | no | unknown)',
      },
      'utm-campaign': { type: 'string', description: 'Optional UTM campaign tag' },
      'local-version': { type: 'string', description: 'Optional local package/extension version' },
      'live-version': { type: 'string', description: 'Optional live store version' },
      file: { type: 'string', description: 'Optional JSON payload file' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      asset_id: { type: 'string' },
      channel: { type: 'string' },
      status: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Logging external launches, directory submissions, extension store updates, and backlink outreach'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth distribution add --project my-app --env production --channel directory --target-name "There Is An AI For That" --submitted-url https://my-app.com --status submitted --json',
  ],
}

export const GROWTH_DISTRIBUTION_LIST_SPEC: CommandSpec = {
  id: 'growth.distribution.list',
  path: ['growth', 'distribution', 'list'],
  summary: 'List tracked external distribution submissions and version drift for an app',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      channel: { type: 'string', description: 'Optional channel filter' },
      status: { type: 'string', description: 'Optional status filter' },
      'include-retired': {
        type: 'boolean',
        default: false,
        description: 'Include retired and deferred distribution assets in the listing',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      total: { type: 'number' },
      assets: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Auditing directory coverage, pending submissions, and store extension version parity'],
  avoidWhen: [],
  examples: ['aisaaskit growth distribution list --project chaos --env production --json'],
}

export const GROWTH_DISTRIBUTION_DELETE_SPEC: CommandSpec = {
  id: 'growth.distribution.delete',
  path: ['growth', 'distribution', 'delete'],
  summary: 'Delete a tracked distribution asset by asset_id (e.g. duplicate or obsolete submission)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      'asset-id': { type: 'string', description: 'Distribution asset ID to delete (or pass as positional argument)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      deleted: { type: 'boolean' },
      asset_id: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Removing duplicate or erroneous distribution ledger rows'],
  avoidWhen: [],
  examples: ['aisaaskit growth distribution delete dist-6c84ed0ae65e --project my-app --env production --json'],
}

export const GROWTH_DISTRIBUTION_SYNC_PRS_SPEC: CommandSpec = {
  id: 'growth.distribution.sync_prs',
  path: ['growth', 'distribution', 'sync-prs'],
  summary: 'Sync live GitHub PR state (open/merged/closed) and blocking comments for tracked github_pr distribution assets',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      apply: { type: 'boolean', description: 'Write drifted PR statuses (merged -> live, closed -> rejected) back to Console' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      checked_count: { type: 'number' },
      drift_count: { type: 'number' },
      updated_count: { type: 'number' },
      prs: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking whether tracked Awesome-list / directory GitHub PRs were merged, closed, or blocked by bot comments'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth distribution sync-prs --project my-app --env production --json',
    'aisaaskit growth distribution sync-prs --project my-app --env production --apply --json',
  ],
}

export async function handleGrowthDistributionAdd(ctx: CommandContext): Promise<CommandResult> {
  const fileData = loadJsonFileInput(ctx.cwd, getStringFlag(ctx.flags, 'file'))
  const appId =
    (
      getStringFlag(ctx.flags, 'project') ??
      ctx.project ??
      (typeof fileData.app === 'string' ? fileData.app : undefined) ??
      (typeof fileData.project_id === 'string' ? fileData.project_id : undefined) ??
      ''
    ).trim() || requireAppId(ctx)
  const env = resolveRemoteEnv(ctx, 'production')

  const rawChannel = (
    getStringFlag(ctx.flags, 'channel') ??
    (typeof fileData.channel === 'string' ? fileData.channel : undefined) ??
    ''
  ).trim()
  if (!rawChannel) {
    throw new CliExecutionError({
      code: 'MISSING_CHANNEL',
      category: 'args',
      reason: 'Required --channel <channel> (or channel in --file) is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const channel = normalizeDistributionChannel(rawChannel)

  const targetName = (
    getStringFlag(ctx.flags, 'target-name') ??
    (typeof fileData.target_name === 'string' ? fileData.target_name : undefined) ??
    (typeof fileData.title === 'string' ? fileData.title : undefined) ??
    channel
  ).trim()
  const targetUrl = (
    getStringFlag(ctx.flags, 'target-url') ??
    (typeof fileData.target_url === 'string' ? fileData.target_url : undefined) ??
    ''
  ).trim() || undefined
  const submittedUrl = (
    getStringFlag(ctx.flags, 'submitted-url') ??
    (typeof fileData.submitted_url === 'string' ? fileData.submitted_url : undefined) ??
    (typeof fileData.url === 'string' ? fileData.url : undefined) ??
    ''
  ).trim() || undefined
  const status = (
    getStringFlag(ctx.flags, 'status') ??
    (typeof fileData.status === 'string' ? fileData.status : undefined) ??
    'submitted'
  ).trim()
  const costUsd = parseOptionalFloat(ctx.flags['cost-usd'] ?? fileData.cost_usd)
  const notes = (
    getStringFlag(ctx.flags, 'notes') ??
    (typeof fileData.notes === 'string' ? fileData.notes : undefined) ??
    ''
  ).trim() || undefined
  const explicitKind = (
    getStringFlag(ctx.flags, 'kind') ??
    (typeof fileData.kind === 'string' ? fileData.kind : undefined) ??
    ''
  ).trim() || undefined
  const kind = inferDistributionKind(explicitKind, channel)
  const utmCampaign = (
    getStringFlag(ctx.flags, 'utm-campaign') ??
    (typeof fileData.utm_campaign === 'string' ? fileData.utm_campaign : undefined) ??
    ''
  ).trim() || undefined
  const localVersion = (
    getStringFlag(ctx.flags, 'local-version') ??
    (typeof fileData.local_version === 'string' ? fileData.local_version : undefined) ??
    ''
  ).trim() || undefined
  const liveVersion = (
    getStringFlag(ctx.flags, 'live-version') ??
    (typeof fileData.live_version === 'string' ? fileData.live_version : undefined) ??
    ''
  ).trim() || undefined
  const assetId = (
    getStringFlag(ctx.flags, 'asset-id') ??
    (typeof fileData.asset_id === 'string' ? fileData.asset_id : undefined) ??
    ''
  ).trim() || undefined
  const parentAssetId = (
    getStringFlag(ctx.flags, 'parent-asset-id') ??
    (typeof fileData.parent_asset_id === 'string' ? fileData.parent_asset_id : undefined) ??
    ''
  ).trim() || undefined
  const supersededBy = (
    getStringFlag(ctx.flags, 'superseded-by') ??
    (typeof fileData.superseded_by === 'string' ? fileData.superseded_by : undefined) ??
    ''
  ).trim() || undefined
  const retireReason = (
    getStringFlag(ctx.flags, 'retire-reason') ??
    (typeof fileData.retire_reason === 'string' ? fileData.retire_reason : undefined) ??
    ''
  ).trim() || undefined
  const placement = (
    getStringFlag(ctx.flags, 'placement') ??
    (typeof fileData.placement === 'string' ? fileData.placement : undefined) ??
    ''
  ).trim() || undefined
  const externalPostId = (
    getStringFlag(ctx.flags, 'external-post-id') ??
    (typeof fileData.external_post_id === 'string' ? fileData.external_post_id : undefined) ??
    ''
  ).trim() || undefined
  const remoteApplied = (
    getStringFlag(ctx.flags, 'remote-applied') ??
    (typeof fileData.remote_applied === 'string' ? fileData.remote_applied : undefined) ??
    ''
  ).trim() || undefined
  const effectiveUrl = submittedUrl ?? targetUrl

  const payload: Record<string, unknown> = {
    ...fileData,
    ...(assetId ? { asset_id: assetId } : {}),
    kind,
    channel,
    title: targetName,
    target_name: targetName,
    status,
    ...(effectiveUrl ? { url: effectiveUrl } : {}),
    ...(targetUrl ? { target_url: targetUrl } : {}),
    ...(submittedUrl ? { submitted_url: submittedUrl } : {}),
    ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
    ...(notes ? { notes } : {}),
    ...(parentAssetId ? { parent_asset_id: parentAssetId } : {}),
    ...(supersededBy ? { superseded_by: supersededBy } : {}),
    ...(retireReason ? { retire_reason: retireReason } : {}),
    ...(placement ? { placement } : {}),
    ...(externalPostId ? { external_post_id: externalPostId } : {}),
    ...(remoteApplied ? { remote_applied: remoteApplied } : {}),
    ...(utmCampaign ? { utm_campaign: utmCampaign } : {}),
    ...(localVersion ? { local_version: localVersion } : {}),
    ...(liveVersion ? { live_version: liveVersion } : {}),
  }

  if (ctx.dryRun) {
    return okResult(GROWTH_DISTRIBUTION_ADD_SPEC.id, {
      dry_run: true,
      app_id: appId,
      env,
      payload,
    })
  }

  const conn = resolveDashboardConnection(ctx, env)!
  try {
    const data = await requestDashboard(
      conn,
      'POST',
      projectApiPath(appId, env, '/distributions'),
      payload,
    )
    return okResult(GROWTH_DISTRIBUTION_ADD_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthDistributionList(ctx: CommandContext): Promise<CommandResult> {
  const appId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')
  const rawChannel = getStringFlag(ctx.flags, 'channel')?.trim()
  const channel = rawChannel ? normalizeDistributionChannel(rawChannel) : undefined
  const status = getStringFlag(ctx.flags, 'status')?.trim()
  const includeRetired = getBooleanFlag(ctx.flags, 'include-retired')
  const conn = resolveDashboardConnection(ctx, env)!

  try {
    const qs = new URLSearchParams()
    if (channel) qs.set('channel', channel)
    if (status) qs.set('status', status)
    if (includeRetired) qs.set('include_retired', 'true')
    const suffix = qs.toString() ? `/distributions?${qs.toString()}` : '/distributions'
    const data = await requestDashboard<Record<string, unknown>>(
      conn,
      'GET',
      projectApiPath(appId, env, suffix),
    )
    if (data && typeof data === 'object' && Array.isArray(data.assets) && (channel || status)) {
      const filtered = (data.assets as Array<Record<string, unknown>>).filter((a) => {
        if (channel && normalizeDistributionChannel(String(a.channel ?? '')) !== channel) return false
        if (status && String(a.status ?? '') !== status) return false
        return true
      })
      return okResult(GROWTH_DISTRIBUTION_LIST_SPEC.id, {
        ...data,
        total: filtered.length,
        assets: filtered,
      })
    }
    return okResult(GROWTH_DISTRIBUTION_LIST_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthDistributionDelete(ctx: CommandContext): Promise<CommandResult> {
  const assetId = (getStringFlag(ctx.flags, 'asset-id') ?? ctx.positionals[0] ?? '').trim()
  if (!assetId) {
    throw new CliExecutionError({
      code: 'MISSING_ASSET_ID',
      category: 'args',
      reason: 'Required distribution <asset_id> (or --asset-id <id>) is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit growth distribution list --project <id> --env production --json` to inspect asset IDs.',
    })
  }
  const appId = requireAppId(ctx)
  const env = resolveRemoteEnv(ctx, 'production')
  if (ctx.dryRun) {
    return okResult(GROWTH_DISTRIBUTION_DELETE_SPEC.id, {
      dry_run: true,
      app_id: appId,
      env,
      asset_id: assetId,
    })
  }
  const conn = resolveDashboardConnection(ctx, env)!
  try {
    const data = await requestDashboard(
      conn,
      'DELETE',
      projectApiPath(appId, env, `/distributions/${encodeURIComponent(assetId)}`),
    )
    return okResult(GROWTH_DISTRIBUTION_DELETE_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}

const NON_GITHUB_SLASH_PAIRS = new Set([
  'ui/ux',
  'ux/ui',
  'ci/cd',
  'qa/qc',
  'a/b',
  'i/o',
  'fe/be',
  'b2b/b2c',
  'ios/android',
  'web/mobile',
  'seo/geo',
  'and/or',
  'yes/no',
  'true/false',
  'http/https',
  'read/write',
  'input/output',
  'pros/cons',
  'pr/issue',
  'saas/paas',
])

function isValidGithubRepoSlug(owner: string, repo: string): boolean {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner)) return false
  if (!/^[A-Za-z0-9_.-]{2,100}$/.test(repo)) return false
  // Reject numeric date/fraction pairs like 2026/12 or 10/20
  if (/^\d+$/.test(owner) || /^\d+$/.test(repo)) return false
  const pair = `${owner}/${repo}`.toLowerCase()
  if (NON_GITHUB_SLASH_PAIRS.has(pair)) return false
  // Reject tiny acronym pairs where both sides are <= 2 chars (e.g. UI/UX, US/EU, Q1/Q2)
  if (owner.length <= 2 && repo.length <= 2) return false
  return true
}

export async function handleGrowthDistributionSyncPrs(ctx: CommandContext): Promise<CommandResult> {
  const appId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')
  const apply = getBooleanFlag(ctx.flags, 'apply') && !ctx.dryRun
  const conn = resolveDashboardConnection(ctx, env)!

  try {
    const listData = await requestDashboard<Record<string, unknown>>(
      conn,
      'GET',
      projectApiPath(appId, env, '/distributions'),
    )
    const assets = Array.isArray(listData?.assets)
      ? (listData.assets as Array<Record<string, unknown>>)
      : []
    const prUrlRegex = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(pull|issues)\/(\d+)/i
    const prShortRegex = /\b([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{2,100})#(\d+)\b/g
    const repoSlugRegex = /(?:^|[\s([{"'])([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{2,100})(?=$|[\s)\]}"',:;!?#])/g
    const prNumRegex = /#(\d+)\b/
    const ghToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''
    const ghHeaders: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'AISaaS-CLI/0.3',
      ...(ghToken ? { Authorization: `Bearer ${ghToken}` } : {}),
    }

    const prs: Array<Record<string, unknown>> = []
    let driftCount = 0
    let updatedCount = 0

    for (const asset of assets) {
      const isGithubAsset =
        String(asset.channel ?? '').toLowerCase() === 'github_pr' ||
        String(asset.kind ?? '').toLowerCase() === 'github_pr'
      const candidates = [asset.target_url, asset.url, asset.title, asset.notes]
        .map((v) => (typeof v === 'string' ? v : ''))
        .join(' ')
      let owner = ''
      let repo = ''
      let prNumber = 0
      let itemType: 'pull' | 'issues' = 'pull'
      const urlMatch = prUrlRegex.exec(candidates)
      if (urlMatch) {
        owner = urlMatch[1]
        repo = urlMatch[2]
        itemType = urlMatch[3].toLowerCase() === 'issues' ? 'issues' : 'pull'
        prNumber = Number(urlMatch[4])
      } else if (isGithubAsset) {
        for (const m of candidates.matchAll(prShortRegex)) {
          if (isValidGithubRepoSlug(m[1]!, m[2]!)) {
            owner = m[1]!
            repo = m[2]!
            prNumber = Number(m[3])
            break
          }
        }
        if (!owner) {
          const notesStr = [asset.title, asset.notes].map((v) => (typeof v === 'string' ? v : '')).join(' ')
          const cleanNotes = notesStr.replace(/https?:\/\/\S+/g, ' ')
          const numMatch = prNumRegex.exec(cleanNotes)
          if (numMatch) {
            for (const m of cleanNotes.matchAll(repoSlugRegex)) {
              if (isValidGithubRepoSlug(m[1]!, m[2]!)) {
                owner = m[1]!
                repo = m[2]!
                prNumber = Number(numMatch[1])
                break
              }
            }
          }
        }
      }
      if (!owner || !repo || !Number.isFinite(prNumber) || prNumber <= 0) continue
      const prUrl = `https://github.com/${owner}/${repo}/${itemType}/${prNumber}`
      const consoleStatus = String(asset.status ?? 'submitted')

      let ghState: 'open' | 'merged' | 'completed' | 'closed' | 'unknown' = 'unknown'
      let expectedStatus = consoleStatus
      let latestComment: string | null = null
      let fetchError: string | null = null

      try {
        const apiSegment = itemType === 'issues' ? 'issues' : 'pulls'
        const prRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/${apiSegment}/${prNumber}`, {
          headers: ghHeaders,
          signal: AbortSignal.timeout(10_000),
        })
        if (!prRes.ok) {
          fetchError = `github_http_${prRes.status}`
        } else {
          const prJson = (await prRes.json()) as {
            state?: string
            state_reason?: string | null
            merged?: boolean
            merged_at?: string | null
            comments?: number
          }
          if (itemType === 'issues') {
            if (prJson.state === 'open') {
              ghState = 'open'
              expectedStatus = 'submitted'
            } else if (prJson.state === 'closed') {
              if (prJson.state_reason === 'completed') {
                ghState = 'completed'
                expectedStatus = 'live'
              } else if (
                prJson.state_reason === 'not_planned' ||
                prJson.state_reason === 'duplicate'
              ) {
                ghState = 'closed'
                expectedStatus = 'rejected'
              } else {
                // state_reason is null/undefined/unknown: do NOT misclassify as live
                ghState = 'closed'
                expectedStatus = 'needs_update'
              }
            }
          } else if (prJson.merged || prJson.merged_at) {
            ghState = 'merged'
            expectedStatus = 'live'
          } else if (prJson.state === 'closed') {
            ghState = 'closed'
            expectedStatus = 'rejected'
          } else if (prJson.state === 'open') {
            ghState = 'open'
            expectedStatus = 'submitted'
          }
          if (typeof prJson.comments === 'number' && prJson.comments > 0) {
            const cRes = await fetch(
              `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments?sort=created&direction=desc&per_page=5`,
              { headers: ghHeaders, signal: AbortSignal.timeout(8_000) },
            )
            if (cRes.ok) {
              const comments = (await cRes.json()) as Array<{ user?: { login?: string }; body?: string }>
              const newest = comments[0]
              if (newest?.body) {
                const snippet = newest.body.replace(/\s+/g, ' ').trim().slice(0, 180)
                latestComment = `${newest.user?.login ?? 'user'}: ${snippet}`
              }
            }
          }
        }
      } catch (err) {
        fetchError = err instanceof Error ? err.message : String(err)
      }

      const hasDrift = ghState !== 'unknown' && expectedStatus !== consoleStatus
      if (hasDrift) driftCount += 1

      let updated = false
      if (hasDrift && apply) {
        const syncNote = `Synced from GitHub ${itemType === 'issues' ? 'Issue' : 'PR'} (${ghState}): ${prUrl}`
        const existingNotes = typeof asset.notes === 'string' ? asset.notes.trim() : ''
        const mergedNotes = existingNotes
          ? existingNotes.includes(syncNote)
            ? existingNotes
            : `${existingNotes}\n${syncNote}`
          : syncNote
        const localVersion =
          typeof asset.local_version === 'string' && asset.local_version.trim()
            ? asset.local_version.trim()
            : undefined
        const liveVersion =
          typeof asset.live_version === 'string' && asset.live_version.trim()
            ? asset.live_version.trim()
            : undefined
        const utmCampaign =
          typeof asset.utm_campaign === 'string' && asset.utm_campaign.trim()
            ? asset.utm_campaign.trim()
            : undefined
        const costUsd =
          typeof asset.cost_usd === 'number' && Number.isFinite(asset.cost_usd)
            ? asset.cost_usd
            : undefined

        await requestDashboard(conn, 'POST', projectApiPath(appId, env, '/distributions'), {
          ...(asset.asset_id ? { asset_id: String(asset.asset_id) } : {}),
          channel: String(asset.channel ?? 'github_pr'),
          kind: String(asset.kind ?? 'github_pr'),
          target_name: String(asset.title ?? asset.target_name ?? `${owner}/${repo}#${prNumber}`),
          title: String(asset.title ?? `${owner}/${repo}#${prNumber}`),
          target_url: prUrl,
          url: String(asset.url ?? prUrl),
          submitted_url: String(asset.submitted_url ?? asset.url ?? prUrl),
          status: expectedStatus,
          notes: mergedNotes,
          ...(localVersion ? { local_version: localVersion } : {}),
          ...(liveVersion ? { live_version: liveVersion } : {}),
          ...(utmCampaign ? { utm_campaign: utmCampaign } : {}),
          ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
        })
        updated = true
        updatedCount += 1
      }

      prs.push({
        asset_id: asset.asset_id ?? null,
        title: asset.title ?? `${owner}/${repo}#${prNumber}`,
        repo: `${owner}/${repo}`,
        pr_number: prNumber,
        pr_url: prUrl,
        console_status: consoleStatus,
        github_state: ghState,
        expected_status: expectedStatus,
        drift: hasDrift,
        updated,
        ...(latestComment ? { latest_comment: latestComment } : {}),
        ...(fetchError ? { error: fetchError } : {}),
      })
    }

    return okResult(GROWTH_DISTRIBUTION_SYNC_PRS_SPEC.id, {
      project_id: appId,
      env,
      checked_count: prs.length,
      drift_count: driftCount,
      updated_count: updatedCount,
      dry_run: ctx.dryRun || !apply,
      prs,
    })
  } catch (err) {
    wrapDashboardError(err)
  }
}

export const GROWTH_DISTRIBUTION_RETIRE_SPEC: CommandSpec = {
  id: 'growth.distribution.retire',
  path: ['growth', 'distribution', 'retire'],
  summary: 'Retire or defer a tracked distribution asset with optional superseding asset_id and rationale',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      'asset-id': { type: 'string', description: 'Distribution asset ID to retire (or pass as positional argument)' },
      'superseded-by': { type: 'string', description: 'Optional replacement asset_id superseding this asset' },
      reason: { type: 'string', description: 'Optional retirement or deferral rationale (mapped to retire_reason)' },
      status: {
        type: 'string',
        enum: ['retired', 'deferred'],
        default: 'retired',
        description: 'Target lifecycle state: retired or deferred (default: retired)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      asset_id: { type: 'string' },
      status: { type: 'string' },
      superseded_by: { type: ['string', 'null'] },
      retire_reason: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Retiring obsolete, replaced, or deferred distribution assets while preserving historical attribution'],
  avoidWhen: ['Permanently deleting duplicate/accidental rows (use `aisaaskit growth distribution delete`)'],
  examples: [
    'aisaaskit growth distribution retire dist-abc123 --project my-app --reason "Replaced by v2 launch thread" --superseded-by dist-def456 --json',
    'aisaaskit growth distribution retire dist-abc123 --project my-app --status deferred --reason "Wait for Pro launch" --json',
  ],
}

export const GROWTH_DISTRIBUTION_RECONCILE_SPEC: CommandSpec = {
  id: 'growth.distribution.reconcile',
  path: ['growth', 'distribution', 'reconcile'],
  summary: 'Reconcile an unconfirmed/reconciling distribution asset by recording whether the remote publish succeeded',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      'asset-id': { type: 'string', description: 'Distribution asset ID to reconcile (or pass as positional argument)' },
      'remote-applied': {
        type: 'string',
        enum: ['yes', 'no', 'unknown'],
        description: 'Reconciliation verdict: yes (confirmed live), no (confirmed not published), or unknown (still investigating)',
      },
      'live-url': { type: 'string', description: 'Confirmed live post/listing URL' },
      'console-url': { type: 'string', description: 'Optional Console base URL override when passing --url as the live post URL' },
      'external-post-id': { type: 'string', description: 'Confirmed external platform post/thread/PR ID' },
      notes: { type: 'string', description: 'Optional reconciliation verification notes' },
    },
    required: ['remote-applied'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      asset_id: { type: 'string' },
      remote_applied: { type: 'string' },
      status: { type: 'string' },
      live_url: { type: ['string', 'null'] },
      external_post_id: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Resolving a reconciling distribution asset after a post-dispatch network timeout or manual verification'],
  avoidWhen: ['Registering a brand-new distribution asset (use `aisaaskit growth distribution add`)'],
  examples: [
    'aisaaskit growth distribution reconcile dist-abc123 --project my-app --remote-applied yes --live-url https://x.com/user/status/123 --external-post-id 123 --json',
    'aisaaskit growth distribution reconcile dist-abc123 --project my-app --remote-applied no --notes "Verified not posted" --json',
  ],
}

export const GROWTH_DISTRIBUTION_CONTENT_FUNNEL_SPEC: CommandSpec = {
  id: 'growth.distribution.content_funnel',
  path: ['growth', 'distribution', 'content-funnel'],
  summary: 'Fetch per-content dual-flywheel attribution funnel (direct vs reply visitors, 2a sample vs 2b own-input, paid orders, net revenue)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      days: { type: 'integer', minimum: 1, maximum: 365, default: 28, description: 'Lookback window in days (default: 28)' },
      'include-retired': {
        type: 'boolean',
        default: false,
        description: 'Include retired and deferred content assets in the attribution funnel',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      window_days: { type: 'integer' },
      include_retired: { type: 'boolean' },
      items: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Evaluating per-content asset ROI across 2a sample views, 2b own-input activations, and settled revenue'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth distribution content-funnel --project my-app --days 28 --json',
    'aisaaskit growth distribution content-funnel --project my-app --days 28 --include-retired --json',
  ],
}

export const GROWTH_DISTRIBUTION_VERIFY_DIRECTORIES_SPEC: CommandSpec = {
  id: 'growth.distribution.verify_directories',
  path: ['growth', 'distribution', 'verify-directories'],
  summary: 'Trigger Console verification of tracked directory listings and backlink liveness for a project',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      verified_count: { type: 'integer' },
      results: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying directory submissions and updating live/broken status in Console'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth distribution verify-directories --project my-app --env production --json',
  ],
}

export const GROWTH_DISTRIBUTION_WAKE_LEADS_SPEC: CommandSpec = {
  id: 'growth.distribution.wake_leads',
  path: ['growth', 'distribution', 'wake-leads'],
  summary: 'Fetch dormant or due-for-followup leads eligible to be re-engaged for a project',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      leads: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Identifying high-intent or previously touched leads ready for a wake-up follow-up after shipping a new capability or fix'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth distribution wake-leads --project my-app --env production --json',
  ],
}

export async function handleGrowthDistributionRetire(ctx: CommandContext): Promise<CommandResult> {
  const assetId = (getStringFlag(ctx.flags, 'asset-id') ?? ctx.positionals[0] ?? '').trim()
  if (!assetId) {
    throw new CliExecutionError({
      code: 'MISSING_ASSET_ID',
      category: 'args',
      reason: 'Required distribution <asset_id> (or --asset-id <id>) is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit growth distribution list --project <id> --env production --json` to inspect asset IDs.',
    })
  }
  const appId = requireAppId(ctx)
  const env = resolveRemoteEnv(ctx, 'production')
  const supersededBy = getStringFlag(ctx.flags, 'superseded-by')?.trim() || undefined
  const retireReason = getStringFlag(ctx.flags, 'reason')?.trim() || undefined
  const status = (getStringFlag(ctx.flags, 'status')?.trim() || 'retired') as 'retired' | 'deferred'

  const payload: Record<string, unknown> = {
    status,
    ...(supersededBy ? { superseded_by: supersededBy } : {}),
    ...(retireReason ? { retire_reason: retireReason } : {}),
  }

  if (ctx.dryRun) {
    return okResult(GROWTH_DISTRIBUTION_RETIRE_SPEC.id, {
      dry_run: true,
      app_id: appId,
      env,
      asset_id: assetId,
      payload,
    })
  }

  const conn = resolveDashboardConnection(ctx, env)!
  try {
    const data = await requestDashboard(
      conn,
      'POST',
      projectApiPath(appId, env, `/distributions/${encodeURIComponent(assetId)}/retire`),
      payload,
    )
    return okResult(GROWTH_DISTRIBUTION_RETIRE_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthDistributionReconcile(ctx: CommandContext): Promise<CommandResult> {
  const assetId = (getStringFlag(ctx.flags, 'asset-id') ?? ctx.positionals[0] ?? '').trim()
  if (!assetId) {
    throw new CliExecutionError({
      code: 'MISSING_ASSET_ID',
      category: 'args',
      reason: 'Required distribution <asset_id> (or --asset-id <id>) is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit growth distribution list --project <id> --env production --json` to inspect asset IDs.',
    })
  }
  const appId = requireAppId(ctx)
  const env = resolveRemoteEnv(ctx, 'production')
  const remoteApplied = getStringFlag(ctx.flags, 'remote-applied')?.trim() as
    | 'yes'
    | 'no'
    | 'unknown'
    | undefined
  if (!remoteApplied || !['yes', 'no', 'unknown'].includes(remoteApplied)) {
    throw new CliExecutionError({
      code: 'MISSING_REMOTE_APPLIED',
      category: 'args',
      reason: 'Required --remote-applied <yes|no|unknown> is missing or invalid.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const explicitLiveUrl = getStringFlag(ctx.flags, 'live-url')?.trim() || undefined
  const explicitConsoleUrl = getStringFlag(ctx.flags, 'console-url')?.trim() || undefined
  const rawUrlFlag = getStringFlag(ctx.flags, 'url')?.trim() || undefined
  const hasTokenFlag = Boolean(getStringFlag(ctx.flags, 'token')?.trim())

  let liveUrl = explicitLiveUrl
  let effectiveCtxForConn = ctx

  if (!liveUrl && explicitConsoleUrl && rawUrlFlag) {
    liveUrl = rawUrlFlag
    effectiveCtxForConn = {
      ...ctx,
      flags: { ...ctx.flags, url: explicitConsoleUrl },
    }
  } else if (!liveUrl && rawUrlFlag && !hasTokenFlag) {
    const flagsWithoutUrl = { ...ctx.flags }
    delete flagsWithoutUrl.url
    const configuredConn = resolveConsoleConnection({
      flags: flagsWithoutUrl,
      cwd: ctx.cwd,
      targetEnv: env,
      allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      allowMissing: true,
    })
    if (configuredConn.baseUrl && configuredConn.baseUrl !== rawUrlFlag) {
      liveUrl = rawUrlFlag
      effectiveCtxForConn = { ...ctx, flags: flagsWithoutUrl }
    }
  } else if (explicitConsoleUrl) {
    effectiveCtxForConn = {
      ...ctx,
      flags: { ...ctx.flags, url: explicitConsoleUrl },
    }
  }

  const externalPostId = getStringFlag(ctx.flags, 'external-post-id')?.trim() || undefined
  const notes = getStringFlag(ctx.flags, 'notes')?.trim() || undefined

  const payload: Record<string, unknown> = {
    remote_applied: remoteApplied,
    ...(externalPostId ? { external_post_id: externalPostId } : {}),
    ...(liveUrl ? { live_url: liveUrl } : {}),
    ...(notes ? { notes } : {}),
  }

  if (ctx.dryRun) {
    return okResult(GROWTH_DISTRIBUTION_RECONCILE_SPEC.id, {
      dry_run: true,
      app_id: appId,
      env,
      asset_id: assetId,
      payload,
    })
  }

  const conn = resolveDashboardConnection(effectiveCtxForConn, env)!
  try {
    const data = await requestDashboard(
      conn,
      'POST',
      projectApiPath(appId, env, `/distributions/${encodeURIComponent(assetId)}/reconcile`),
      payload,
    )
    const res = okResult(GROWTH_DISTRIBUTION_RECONCILE_SPEC.id, data)
    res.envelope.execution = {
      mode: 'apply',
      remote_applied: remoteApplied === 'yes' ? true : remoteApplied === 'no' ? false : null,
    }
    return res
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthDistributionContentFunnel(
  ctx: CommandContext,
): Promise<CommandResult> {
  const appId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')
  const days = Math.min(365, parsePositiveInt(ctx.flags.days, 28))
  const includeRetired = getBooleanFlag(ctx.flags, 'include-retired')
  const conn = resolveDashboardConnection(ctx, env)!

  try {
    const qs = new URLSearchParams({
      days: String(days),
      include_retired: includeRetired ? 'true' : 'false',
    })
    const data = await requestDashboard(
      conn,
      'GET',
      projectApiPath(appId, env, `/content-funnel?${qs.toString()}`),
    )
    return okResult(GROWTH_DISTRIBUTION_CONTENT_FUNNEL_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthDistributionVerifyDirectories(
  ctx: CommandContext,
): Promise<CommandResult> {
  const appId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')

  if (ctx.dryRun) {
    return okResult(GROWTH_DISTRIBUTION_VERIFY_DIRECTORIES_SPEC.id, {
      dry_run: true,
      project_id: appId,
      env,
      endpoint: projectApiPath(appId, env, '/distributions/verify-directories'),
    })
  }

  const conn = resolveDashboardConnection(ctx, env)!
  try {
    const data = await requestDashboard(
      conn,
      'POST',
      projectApiPath(appId, env, '/distributions/verify-directories'),
      {},
    )
    return okResult(GROWTH_DISTRIBUTION_VERIFY_DIRECTORIES_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthDistributionWakeLeads(
  ctx: CommandContext,
): Promise<CommandResult> {
  const appId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')
  const conn = resolveDashboardConnection(ctx, env)!

  try {
    const data = await requestDashboard(
      conn,
      'GET',
      projectApiPath(appId, env, '/wake-leads'),
    )
    return okResult(GROWTH_DISTRIBUTION_WAKE_LEADS_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}
