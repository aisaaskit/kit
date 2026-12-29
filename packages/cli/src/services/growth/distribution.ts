import { EXIT_CODES, projectApiPath, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { CliExecutionError, okResult, type CommandResult } from '../../core/envelope.js'
import type { CommandContext } from '../../core/registry.js'
import {
  loadJsonFileInput,
  parseOptionalFloat,
  requestDashboard,
  requireAppId,
  resolveDashboardConnection,
  resolveRemoteEnv,
  wrapDashboardError,
} from './client.js'
import { DISTRIBUTION_CHANNEL_ALIASES } from './types.js'

export function normalizeDistributionChannel(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  return DISTRIBUTION_CHANNEL_ALIASES[trimmed] ?? trimmed
}

function inferDistributionKind(
  explicitKind: string | undefined,
  channel: string,
): 'directory' | 'outreach' | 'store_extension' | 'github_pr' | 'newsletter' | 'other' {
  const validKinds = new Set([
    'directory',
    'outreach',
    'store_extension',
    'github_pr',
    'newsletter',
    'other',
  ])
  if (explicitKind && validKinds.has(explicitKind)) {
    return explicitKind as
      | 'directory'
      | 'outreach'
      | 'store_extension'
      | 'github_pr'
      | 'newsletter'
      | 'other'
  }
  const low = channel.toLowerCase()
  if (low.includes('github') || low === 'pr') return 'github_pr'
  if (low.includes('chrome') || low.includes('cws') || low.includes('extension') || low.includes('store')) {
    return 'store_extension'
  }
  if (low.includes('newsletter') || low.includes('substack')) return 'newsletter'
  if (low.includes('outreach') || low.includes('reddit') || low === 'x' || low.includes('twitter')) {
    return 'outreach'
  }
  if (validKinds.has(low)) {
    return low as 'directory' | 'outreach' | 'store_extension' | 'github_pr' | 'newsletter' | 'other'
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
        enum: ['planned', 'submitted', 'approved', 'live', 'rejected', 'needs_update'],
        description: 'Submission lifecycle status (default: submitted)',
      },
      'cost-usd': { type: 'number', description: 'Optional listing or sponsorship cost in USD' },
      notes: { type: 'string', description: 'Optional submission notes or follow-up details' },
      kind: {
        type: 'string',
        enum: ['directory', 'outreach', 'store_extension', 'github_pr', 'newsletter', 'other'],
        description: 'Optional asset kind override',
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
  const conn = resolveDashboardConnection(ctx, env)!

  try {
    const qs = new URLSearchParams()
    if (channel) qs.set('channel', channel)
    if (status) qs.set('status', status)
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
