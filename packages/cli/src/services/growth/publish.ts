import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { controlApiPath, EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  consoleFetchJson,
  resolveConsoleConnection,
  type ConsoleConnection,
} from '../../core/console-client.js'
import { CliExecutionError, okResult, type CommandResult } from '../../core/envelope.js'
import type { CommandContext } from '../../core/registry.js'

type ControlEnv = 'sandbox' | 'production'

export const PUBLISH_PLATFORMS = [
  'devto',
  'hashnode',
  'github_rules_repo',
  'x_official',
  'reddit_draft',
  'hn_draft',
  'directory_draft',
] as const

export type PublishPlatform = (typeof PUBLISH_PLATFORMS)[number]

export const HUMAN_APPROVAL_PLATFORMS: ReadonlySet<PublishPlatform> = new Set<PublishPlatform>([
  'reddit_draft',
  'hn_draft',
  'directory_draft',
])

export const OFFICIAL_API_PLATFORMS: ReadonlySet<PublishPlatform> = new Set<PublishPlatform>([
  'devto',
  'hashnode',
  'github_rules_repo',
  'x_official',
])

export type PublishAutonomyLevel = 'A4_human_approval' | 'L1_delayed'

export interface PublishPlatformPolicy {
  platform: PublishPlatform
  autonomy_level: PublishAutonomyLevel
  requires_human_approval: boolean
  is_official_api: boolean
}

export function isValidPublishPlatform(raw: string): raw is PublishPlatform {
  return (PUBLISH_PLATFORMS as readonly string[]).includes(raw)
}

export function resolvePublishPlatformPolicy(platform: PublishPlatform): PublishPlatformPolicy {
  const isDraftOnly = HUMAN_APPROVAL_PLATFORMS.has(platform)
  return {
    platform,
    autonomy_level: isDraftOnly ? 'A4_human_approval' : 'L1_delayed',
    requires_human_approval: isDraftOnly,
    is_official_api: !isDraftOnly,
  }
}

export function parseCsvList(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

export function validateIsoTimestamp(raw: string, flagName = 'scheduled-for'): string {
  const trimmed = raw.trim()
  const ms = Date.parse(trimmed)
  if (!trimmed || Number.isNaN(ms)) {
    throw new CliExecutionError({
      code: 'INVALID_TIMESTAMP',
      category: 'args',
      reason: `Invalid ISO-8601 timestamp "${raw}" for --${flagName}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Pass an ISO-8601 UTC timestamp such as 2026-12-31T15:00:00Z.',
    })
  }
  return new Date(ms).toISOString()
}

export function derivePublishDedupKey(
  projectId: string,
  platform: PublishPlatform,
  title: string,
  angleKey?: string,
): string {
  const rawBasis = (angleKey?.trim() || title.trim()).toLowerCase()
  const slug =
    rawBasis
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 72) || 'post'
  return `${projectId.trim().toLowerCase()}:${platform}:${slug}`
}

const COMMON_PUBLISH_CONTROL_FLAGS = {
  env: {
    type: 'string',
    enum: ['sandbox', 'production'],
    default: 'production',
    description: 'Target Control Plane environment (default: production)',
  },
  'console-env': {
    type: 'string',
    enum: ['sandbox', 'production'],
    description: 'Override which Console instance credentials to use',
  },
  url: { type: 'string', description: 'Override Console base URL' },
  token: { type: 'string', description: 'Override Console bearer token' },
} as const

function resolveControlEnv(ctx: CommandContext, fallback: ControlEnv = 'production'): ControlEnv {
  const raw = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? '').trim().toLowerCase()
  if (raw === 'sandbox') return 'sandbox'
  if (raw === 'production') return 'production'
  return fallback
}

function resolveControlConn(ctx: CommandContext, env: ControlEnv): ConsoleConnection {
  const consoleEnvRaw =
    getStringFlag(ctx.flags, 'console-env')?.trim() ??
    getStringFlag(ctx.flags, 'console_env')?.trim()
  const consoleEnv: ControlEnv | undefined =
    consoleEnvRaw === 'sandbox' || consoleEnvRaw === 'production' ? consoleEnvRaw : undefined
  return resolveConsoleConnection({
    targetEnv: env,
    ...(consoleEnv ? { consoleEnv } : {}),
    flags: ctx.flags,
    cwd: ctx.cwd,
    allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
    requireUrl: true,
    requireToken: true,
  })
}

function parseOptionalBoundedInt(
  raw: string | undefined,
  flagName: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined || !raw.trim()) return undefined
  const trimmed = raw.trim()
  if (!/^-?\d+$/.test(trimmed)) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid integer value "${raw}" for --${flagName}. Expected an integer between ${min} and ${max}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const n = Number.parseInt(trimmed, 10)
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Out-of-range integer value "${raw}" for --${flagName}. Expected between ${min} and ${max}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return n
}

// --- 1. growth publish adapters ---

export const GROWTH_PUBLISH_ADAPTERS_SPEC: CommandSpec = {
  id: 'growth.publish.adapters',
  path: ['growth', 'publish', 'adapters'],
  summary:
    'Inspect which official multi-platform publishing adapters (devto, hashnode, github_rules_repo, x_official) have configured credentials vs missing Vault keys',
  inputSchema: {
    type: 'object',
    properties: {
      ...COMMON_PUBLISH_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      adapters: { type: 'array' },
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
  useWhen: ['Checking which official publisher adapters are ready before scheduling multi-platform distribution posts'],
  avoidWhen: [],
  examples: ['aisaaskit growth publish adapters --env production --json'],
}

export async function handleGrowthPublishAdapters(ctx: CommandContext): Promise<CommandResult> {
  const env = resolveControlEnv(ctx)
  const conn = resolveControlConn(ctx, env)
  const data = await consoleFetchJson<Record<string, unknown>>(
    conn,
    controlApiPath('/publish-adapters/status'),
    { method: 'GET' },
  )
  return okResult(GROWTH_PUBLISH_ADAPTERS_SPEC.id, data)
}

// --- 2. growth publish schedule ---

export const GROWTH_PUBLISH_SCHEDULE_SPEC: CommandSpec = {
  id: 'growth.publish.schedule',
  path: ['growth', 'publish', 'schedule'],
  summary:
    'Schedule a deduplicated multi-platform post in Console (enforces A4_human_approval for reddit_draft/hn_draft and L1_delayed for official API platforms)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved from --project or cwd)' },
      platform: {
        type: 'string',
        enum: [...PUBLISH_PLATFORMS],
        description:
          'Target publishing platform (official API L1_delayed: devto, hashnode, github_rules_repo, x_official; human-gated A4_human_approval: reddit_draft, hn_draft)',
      },
      title: { type: 'string', description: 'Post title or thread headline' },
      'body-file': { type: 'string', description: 'Path to UTF-8 markdown or text file for post body' },
      body: { type: 'string', description: 'Inline post body text (mutually exclusive with --body-file)' },
      'canonical-url': { type: 'string', description: 'Canonical article/landing URL for SEO attribution' },
      'tracked-url': { type: 'string', description: 'Tracked URL carrying utm_content=<asset_id>&ak_pl=<placement>' },
      tags: { type: 'string', description: 'Comma-separated platform tags (e.g. webdev,typescript,saas)' },
      'media-urls': { type: 'string', description: 'Comma-separated public image/media URLs to attach' },
      'scheduled-for': { type: 'string', description: 'Optional ISO-8601 scheduled publish timestamp (UTC)' },
      'angle-key': { type: 'string', description: 'Optional deduplication angle key for this campaign/post' },
      'asset-id': { type: 'string', description: 'Optional Console distribution_assets asset_id for attribution linkage' },
      'dedup-key': { type: 'string', description: 'Optional explicit deduplication key override' },
      ...COMMON_PUBLISH_CONTROL_FLAGS,
    },
    required: ['project', 'platform', 'title'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      schedule_id: { type: 'string' },
      platform: { type: 'string' },
      autonomy_level: { type: 'string' },
      status: { type: 'string' },
    },
  },
  effects: { local: 'read', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Scheduling an attributed multi-platform post or A4 human-review draft into Console'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth publish schedule --project my-app --platform devto --title "Zero-Login CSV Validation" --body-file ./post.md --canonical-url https://my-app.com/blog/csv --tags webdev,csv --env production --json',
    'aisaaskit growth publish schedule --project my-app --platform reddit_draft --title "Built a fast CSV reconciler" --body "Feedback welcome" --tracked-url "https://my-app.com/?utm_source=reddit&utm_content=dist_1&ak_pl=reply_reddit_launch" --env production --json',
  ],
}

export async function handleGrowthPublishSchedule(ctx: CommandContext): Promise<CommandResult> {
  const env = resolveControlEnv(ctx)
  const projectId = (getStringFlag(ctx.flags, 'project') ?? ctx.project ?? '').trim()
  if (!projectId) {
    throw new CliExecutionError({
      code: 'MISSING_PROJECT_ID',
      category: 'args',
      reason: 'Required --project <id> is missing for `aisaaskit growth publish schedule`.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Pass `--project <id>` or run inside a linked project directory.',
    })
  }

  const platformRaw = (getStringFlag(ctx.flags, 'platform') ?? '').trim().toLowerCase()
  if (!platformRaw || !isValidPublishPlatform(platformRaw)) {
    throw new CliExecutionError({
      code: 'INVALID_PUBLISH_PLATFORM',
      category: 'args',
      reason: `Invalid or missing --platform "${platformRaw}". Expected one of: ${PUBLISH_PLATFORMS.join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const title = (getStringFlag(ctx.flags, 'title') ?? '').trim()
  if (!title) {
    throw new CliExecutionError({
      code: 'MISSING_PUBLISH_TITLE',
      category: 'args',
      reason: 'Required --title "<title>" is missing for `aisaaskit growth publish schedule`.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const bodyFileRaw = getStringFlag(ctx.flags, 'body-file')?.trim() || undefined
  const inlineBodyRaw = getStringFlag(ctx.flags, 'body')
  if (bodyFileRaw && inlineBodyRaw !== undefined) {
    throw new CliExecutionError({
      code: 'CONFLICTING_BODY_FLAGS',
      category: 'args',
      reason: 'Pass either --body-file <path> or --body <text>, not both.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  let body: string | undefined
  if (bodyFileRaw) {
    const absBodyPath = resolve(ctx.cwd, bodyFileRaw)
    if (!existsSync(absBodyPath)) {
      throw new CliExecutionError({
        code: 'BODY_FILE_NOT_FOUND',
        category: 'args',
        reason: `Body file not found: ${absBodyPath}`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    body = readFileSync(absBodyPath, 'utf8')
  } else if (inlineBodyRaw !== undefined) {
    body = inlineBodyRaw
  }

  const canonicalUrl = getStringFlag(ctx.flags, 'canonical-url')?.trim() || undefined
  const trackedUrl = getStringFlag(ctx.flags, 'tracked-url')?.trim() || undefined
  const tags = parseCsvList(getStringFlag(ctx.flags, 'tags'))
  const mediaUrls = parseCsvList(getStringFlag(ctx.flags, 'media-urls'))
  const scheduledForRaw = getStringFlag(ctx.flags, 'scheduled-for')?.trim() || undefined
  const scheduledFor = scheduledForRaw
    ? validateIsoTimestamp(scheduledForRaw, 'scheduled-for')
    : undefined
  const angleKey = getStringFlag(ctx.flags, 'angle-key')?.trim() || undefined
  const assetId = getStringFlag(ctx.flags, 'asset-id')?.trim() || undefined
  const explicitDedupKey = getStringFlag(ctx.flags, 'dedup-key')?.trim() || undefined

  const policy = resolvePublishPlatformPolicy(platformRaw)
  const dedupKey = explicitDedupKey ?? derivePublishDedupKey(projectId, platformRaw, title, angleKey)

  const payload: Record<string, unknown> = {
    project_id: projectId,
    platform: platformRaw,
    title,
    autonomy_mode: policy.autonomy_level,
    autonomy_level: policy.autonomy_level,
    angle_key: angleKey ?? dedupKey,
    dedup_key: dedupKey,
    ...(body !== undefined ? { body_markdown: body } : {}),
    ...(canonicalUrl ? { canonical_url: canonicalUrl } : {}),
    ...(trackedUrl ? { tracked_url: trackedUrl } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(mediaUrls.length > 0 ? { media_urls: mediaUrls } : {}),
    ...(scheduledFor ? { scheduled_for: scheduledFor } : {}),
    ...(assetId ? { asset_id: assetId } : {}),
  }

  const path = controlApiPath('/publish-schedules')
  if (ctx.dryRun) {
    const res = okResult(GROWTH_PUBLISH_SCHEDULE_SPEC.id, {
      dry_run: true,
      env,
      path,
      autonomy_level: policy.autonomy_level,
      requires_human_approval: policy.requires_human_approval,
      payload,
    })
    res.envelope.execution = { mode: 'preview', remote_applied: false }
    return res
  }

  const conn = resolveControlConn(ctx, env)
  const data = await consoleFetchJson<Record<string, unknown>>(conn, path, {
    method: 'POST',
    body: payload,
    maxRetries: 0,
  })
  return okResult(GROWTH_PUBLISH_SCHEDULE_SPEC.id, {
    ...data,
    autonomy_level: data.autonomy_level ?? policy.autonomy_level,
  })
}

// --- 3. growth publish list ---

export const GROWTH_PUBLISH_LIST_SPEC: CommandSpec = {
  id: 'growth.publish.list',
  path: ['growth', 'publish', 'list'],
  summary: 'List scheduled, pending-approval, published, and cancelled multi-platform publish jobs in Console',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID filter' },
      platform: {
        type: 'string',
        enum: [...PUBLISH_PLATFORMS],
        description: 'Optional platform filter',
      },
      status: {
        type: 'string',
        description:
          'Optional status filter (e.g. draft, awaiting_a4, queued_l1, publishing, published, reconciling, failed, cancelled, rate_limited, awaiting_credential)',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 500,
        default: 50,
        description: 'Max publish schedules to return (default: 50)',
      },
      ...COMMON_PUBLISH_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      total: { type: 'integer' },
      schedules: { type: 'array' },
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
  useWhen: ['Auditing queued, pending A4 approval, or completed multi-platform publish schedules'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth publish list --env production --json',
    'aisaaskit growth publish list --project my-app --platform devto --status scheduled --env production --json',
  ],
}

export async function handleGrowthPublishList(ctx: CommandContext): Promise<CommandResult> {
  const env = resolveControlEnv(ctx)
  const conn = resolveControlConn(ctx, env)
  const qs = new URLSearchParams()
  const projectId = getStringFlag(ctx.flags, 'project')?.trim()
  const platformRaw = getStringFlag(ctx.flags, 'platform')?.trim().toLowerCase()
  const status = getStringFlag(ctx.flags, 'status')?.trim()
  const limit = parseOptionalBoundedInt(getStringFlag(ctx.flags, 'limit'), 'limit', 1, 500)

  if (platformRaw && !isValidPublishPlatform(platformRaw)) {
    throw new CliExecutionError({
      code: 'INVALID_PUBLISH_PLATFORM',
      category: 'args',
      reason: `Invalid --platform "${platformRaw}". Expected one of: ${PUBLISH_PLATFORMS.join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  if (projectId) qs.set('project_id', projectId)
  if (platformRaw) qs.set('platform', platformRaw)
  if (status) qs.set('status', status)
  if (limit !== undefined) qs.set('limit', String(limit))

  const path = `${controlApiPath('/publish-schedules')}${qs.toString() ? `?${qs.toString()}` : ''}`
  const data = await consoleFetchJson<Record<string, unknown>>(conn, path, { method: 'GET' })
  return okResult(GROWTH_PUBLISH_LIST_SPEC.id, data)
}

// --- 4. growth publish approve ---

export const GROWTH_PUBLISH_APPROVE_SPEC: CommandSpec = {
  id: 'growth.publish.approve',
  path: ['growth', 'publish', 'approve'],
  summary:
    'Approve a pending publish schedule in Console (optionally recording manual published_url and external_post_id for A4 drafts)',
  inputSchema: {
    type: 'object',
    properties: {
      'schedule-id': { type: 'string', description: 'Schedule ID to approve (or pass as positional argument)' },
      'published-url': { type: 'string', description: 'Optional live published URL (e.g. after manually posting an A4 draft)' },
      'external-post-id': { type: 'string', description: 'Optional external platform post/thread ID' },
      notes: { type: 'string', description: 'Optional approval notes' },
      ...COMMON_PUBLISH_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      schedule_id: { type: 'string' },
      status: { type: 'string' },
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
  useWhen: ['Approving an A4_human_approval draft or confirming a manually published Reddit/HN post URL'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth publish approve sched_123 --published-url https://reddit.com/r/saas/comments/xyz --external-post-id xyz --env production --json',
  ],
}

export async function handleGrowthPublishApprove(ctx: CommandContext): Promise<CommandResult> {
  const env = resolveControlEnv(ctx)
  const scheduleId = (getStringFlag(ctx.flags, 'schedule-id') ?? ctx.positionals[0] ?? '').trim()
  if (!scheduleId) {
    throw new CliExecutionError({
      code: 'MISSING_SCHEDULE_ID',
      category: 'args',
      reason: 'Required <schedule_id> (or --schedule-id <id>) is missing for `aisaaskit growth publish approve`.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const publishedUrl = getStringFlag(ctx.flags, 'published-url')?.trim() || undefined
  const externalPostId = getStringFlag(ctx.flags, 'external-post-id')?.trim() || undefined
  const notes = getStringFlag(ctx.flags, 'notes')?.trim() || undefined

  const payload: Record<string, unknown> = {
    ...(publishedUrl ? { published_url: publishedUrl } : {}),
    ...(externalPostId ? { external_post_id: externalPostId } : {}),
    ...(notes ? { notes } : {}),
  }

  const path = controlApiPath(`/publish-schedules/${encodeURIComponent(scheduleId)}/approve`)
  if (ctx.dryRun) {
    const res = okResult(GROWTH_PUBLISH_APPROVE_SPEC.id, {
      dry_run: true,
      env,
      schedule_id: scheduleId,
      path,
      payload,
    })
    res.envelope.execution = { mode: 'preview', remote_applied: false }
    return res
  }

  const conn = resolveControlConn(ctx, env)
  const data = await consoleFetchJson<Record<string, unknown>>(conn, path, {
    method: 'POST',
    body: payload,
    maxRetries: 0,
  })
  return okResult(GROWTH_PUBLISH_APPROVE_SPEC.id, data)
}

// --- 5. growth publish cancel ---

export const GROWTH_PUBLISH_CANCEL_SPEC: CommandSpec = {
  id: 'growth.publish.cancel',
  path: ['growth', 'publish', 'cancel'],
  summary: 'Cancel a pending or scheduled publish job in AISaaS Console before dispatch',
  inputSchema: {
    type: 'object',
    properties: {
      'schedule-id': { type: 'string', description: 'Schedule ID to cancel (or pass as positional argument)' },
      reason: { type: 'string', description: 'Optional cancellation rationale' },
      ...COMMON_PUBLISH_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      schedule_id: { type: 'string' },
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
  useWhen: ['Cancelling an outdated or superseded scheduled publish job before it executes'],
  avoidWhen: [],
  examples: ['aisaaskit growth publish cancel sched_123 --env production --json'],
}

export async function handleGrowthPublishCancel(ctx: CommandContext): Promise<CommandResult> {
  const env = resolveControlEnv(ctx)
  const scheduleId = (getStringFlag(ctx.flags, 'schedule-id') ?? ctx.positionals[0] ?? '').trim()
  if (!scheduleId) {
    throw new CliExecutionError({
      code: 'MISSING_SCHEDULE_ID',
      category: 'args',
      reason: 'Required <schedule_id> (or --schedule-id <id>) is missing for `aisaaskit growth publish cancel`.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const reason = getStringFlag(ctx.flags, 'reason')?.trim() || undefined
  const payload: Record<string, unknown> = {
    ...(reason ? { reason } : {}),
  }

  const path = controlApiPath(`/publish-schedules/${encodeURIComponent(scheduleId)}/cancel`)
  if (ctx.dryRun) {
    const res = okResult(GROWTH_PUBLISH_CANCEL_SPEC.id, {
      dry_run: true,
      env,
      schedule_id: scheduleId,
      path,
      payload,
    })
    res.envelope.execution = { mode: 'preview', remote_applied: false }
    return res
  }

  const conn = resolveControlConn(ctx, env)
  const data = await consoleFetchJson<Record<string, unknown>>(conn, path, {
    method: 'POST',
    body: payload,
    maxRetries: 0,
  })
  return okResult(GROWTH_PUBLISH_CANCEL_SPEC.id, data)
}

// --- 6. growth publish run-due ---

export const GROWTH_PUBLISH_RUN_DUE_SPEC: CommandSpec = {
  id: 'growth.publish.run_due',
  path: ['growth', 'publish', 'run-due'],
  summary: 'Trigger immediate dispatch of due L1_delayed publish schedules in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        description: 'Optional max due schedules to execute in this tick',
      },
      ...COMMON_PUBLISH_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      processed: { type: 'integer' },
      results: { type: 'array' },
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
  useWhen: ['Running due scheduled API publications immediately instead of waiting for the next cron tick'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth publish run-due --env production --json',
    'aisaaskit growth publish run-due --dry-run --env production --json',
  ],
}

export async function handleGrowthPublishRunDue(ctx: CommandContext): Promise<CommandResult> {
  const env = resolveControlEnv(ctx)
  const limit = parseOptionalBoundedInt(getStringFlag(ctx.flags, 'limit'), 'limit', 1, 100)
  const payload: Record<string, unknown> = {
    ...(ctx.dryRun ? { dry_run: true } : {}),
    ...(limit !== undefined ? { limit } : {}),
  }

  const conn = resolveControlConn(ctx, env)
  const data = await consoleFetchJson<Record<string, unknown>>(
    conn,
    controlApiPath('/publish-schedules/run-due'),
    {
      method: 'POST',
      body: payload,
      maxRetries: 0,
    },
  )
  const res = okResult(GROWTH_PUBLISH_RUN_DUE_SPEC.id, data)
  res.envelope.execution = {
    mode: ctx.dryRun ? 'preview' : 'apply',
    remote_applied: !ctx.dryRun,
  }
  return res
}

// --- 7. growth review weekly (Phase 3 Console Automation) ---

export const GROWTH_REVIEW_WEEKLY_SPEC: CommandSpec = {
  id: 'growth.review.weekly',
  path: ['growth', 'review', 'weekly'],
  summary:
    'Run automated fleet-wide weekly growth review in Console (supports --dry-run, --notify-feishu, and --auto-create-work-orders)',
  inputSchema: {
    type: 'object',
    properties: {
      'notify-feishu': {
        type: 'boolean',
        description: 'Deliver the weekly growth review summary card to configured Feishu webhook',
      },
      'auto-create-work-orders': {
        type: 'boolean',
        description: 'Automatically open follow-up growth/repair work orders for flagged fleet sites',
      },
      days: {
        type: 'integer',
        minimum: 1,
        maximum: 90,
        description: 'Optional rolling review window in days',
      },
      ...COMMON_PUBLISH_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dry_run: { type: 'boolean' },
      summary: { type: 'object' },
      work_orders_created: { type: 'integer' },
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
  useWhen: ['Running the weekly fleet-wide growth, retention, and distribution review with optional Feishu digest and auto work orders'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth review weekly --dry-run --env production --json',
    'aisaaskit growth review weekly --notify-feishu --auto-create-work-orders --env production --json',
  ],
}

export async function handleGrowthReviewWeekly(ctx: CommandContext): Promise<CommandResult> {
  const env = resolveControlEnv(ctx)
  const days = parseOptionalBoundedInt(getStringFlag(ctx.flags, 'days'), 'days', 1, 90)
  const notifyFeishu =
    ctx.flags['notify-feishu'] !== undefined
      ? getBooleanFlag(ctx.flags, 'notify-feishu')
      : undefined
  const autoCreateWorkOrders =
    ctx.flags['auto-create-work-orders'] !== undefined
      ? getBooleanFlag(ctx.flags, 'auto-create-work-orders')
      : undefined

  const payload: Record<string, unknown> = {
    dry_run: ctx.dryRun,
    ...(notifyFeishu !== undefined ? { notify_feishu: notifyFeishu } : {}),
    ...(autoCreateWorkOrders !== undefined
      ? { auto_create_work_orders: autoCreateWorkOrders }
      : {}),
    ...(days !== undefined ? { days } : {}),
  }

  const conn = resolveControlConn(ctx, env)
  const data = await consoleFetchJson<Record<string, unknown>>(
    conn,
    controlApiPath('/growth/weekly-review'),
    {
      method: 'POST',
      body: payload,
      maxRetries: 0,
    },
  )
  const res = okResult(GROWTH_REVIEW_WEEKLY_SPEC.id, data)
  res.envelope.execution = {
    mode: ctx.dryRun ? 'preview' : 'apply',
    remote_applied: !ctx.dryRun,
  }
  return res
}
