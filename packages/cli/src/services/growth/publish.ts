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
import {
  evaluatePublishContentQa,
  evaluatePublishContentQaAsync,
  parseMarkdownTitleAndBody,
  type ContentReviewStage,
} from './content-qa.js'

type ControlEnv = 'sandbox' | 'production'

export const PUBLISH_PLATFORMS = [
  'devto',
  'hashnode',
  'github_rules_repo',
  'x_official',
  'youtube',
  'reddit_draft',
  'hn_draft',
  'directory_draft',
  'youtube_draft',
] as const

export type PublishPlatform = (typeof PUBLISH_PLATFORMS)[number]

export const HUMAN_APPROVAL_PLATFORMS: ReadonlySet<PublishPlatform> = new Set<PublishPlatform>([
  'reddit_draft',
  'hn_draft',
  'directory_draft',
  'youtube_draft',
])

export const OFFICIAL_API_PLATFORMS: ReadonlySet<PublishPlatform> = new Set<PublishPlatform>([
  'devto',
  'hashnode',
  'github_rules_repo',
  'x_official',
  'youtube',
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

export function validatePublicHttpsMediaUrls(
  urls: string[],
  platform: PublishPlatform,
): void {
  if (platform !== 'youtube' && platform !== 'youtube_draft') return
  for (const raw of urls) {
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      throw new CliExecutionError({
        code: 'INVALID_MEDIA_URL',
        category: 'args',
        reason: `Invalid media URL "${raw}" for --platform ${platform}. Expected a public HTTPS URL (e.g. https://cdn.example.com/demo.mp4).`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Upload your rendered .mp4 video to public HTTPS storage (e.g. R2/CDN) before scheduling via --media / --media-urls.',
      })
    }
    const host = parsed.hostname.toLowerCase()
    const isPrivateHost =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    if (parsed.protocol !== 'https:' || isPrivateHost) {
      throw new CliExecutionError({
        code: 'INVALID_MEDIA_URL',
        category: 'args',
        reason: `Media URL "${raw}" for --platform ${platform} must be a public HTTPS URL (not http:// or localhost).`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Provide a publicly accessible https://.../*.mp4 URL via --media or --media-urls.',
      })
    }
  }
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
    'Inspect which official multi-platform publishing adapters (devto, hashnode, github_rules_repo, x_official, youtube) have configured credentials vs missing Vault keys',
  inputSchema: {
    type: 'object',
    properties: {
      ...COMMON_PUBLISH_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      adapters: { type: 'object' },
      summary: { type: 'object' },
    },
  },
  effects: { local: 'read', remote: 'read' },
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
    'Schedule a deduplicated multi-platform post in Console (enforces A4_human_approval for reddit_draft/hn_draft/directory_draft/youtube_draft and L1_delayed for official API platforms including youtube)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved from --project or cwd)' },
      platform: {
        type: 'string',
        enum: [...PUBLISH_PLATFORMS],
        description:
          'Target publishing platform (official API L1_delayed: devto, hashnode, github_rules_repo, x_official, youtube; human-gated A4_human_approval: reddit_draft, hn_draft, directory_draft, youtube_draft)',
      },
      title: { type: 'string', description: 'Post title, video title (<=95 chars for YouTube), or thread headline' },
      'body-file': { type: 'string', description: 'Path to UTF-8 markdown or text file for post body / video description' },
      body: { type: 'string', description: 'Inline post body / video description text (mutually exclusive with --body-file)' },
      'canonical-url': { type: 'string', description: 'Canonical article/landing URL for SEO attribution' },
      'tracked-url': { type: 'string', description: 'Tracked URL carrying utm_content=<asset_id>&ak_pl=<placement>' },
      tags: { type: 'string', description: 'Comma-separated platform tags (e.g. webdev,typescript,saas)' },
      media: {
        type: 'string',
        description: 'Alias for --media-urls: comma-separated public HTTPS image or .mp4 video URL(s) to attach',
      },
      'media-urls': {
        type: 'string',
        description: 'Comma-separated public HTTPS image/video media URLs to attach (e.g. .png, .mp4 for youtube)',
      },
      'scheduled-for': { type: 'string', description: 'Optional ISO-8601 scheduled publish timestamp (UTC)' },
      'angle-key': { type: 'string', description: 'Optional deduplication angle key for this campaign/post' },
      'asset-id': { type: 'string', description: 'Optional Console distribution_assets asset_id for attribution linkage' },
      'dedup-key': { type: 'string', description: 'Optional explicit deduplication key override' },
      force: { type: 'boolean', description: 'Override 14-day angle dedup or non-fatal content QA hard-block' },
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
    'aisaaskit growth publish schedule --project my-app --platform youtube --title "MyApp 20s Demo" --body "Try it free: https://my-app.com/?utm_source=youtube&ak_pl=sched_youtube" --media https://cdn.my-app.com/demo.mp4 --env production --json',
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
  const mediaUrls = parseCsvList(
    [getStringFlag(ctx.flags, 'media-urls'), getStringFlag(ctx.flags, 'media')]
      .filter((s): s is string => Boolean(s && s.trim()))
      .join(','),
  )
  validatePublicHttpsMediaUrls(mediaUrls, platformRaw)
  const scheduledForRaw = getStringFlag(ctx.flags, 'scheduled-for')?.trim() || undefined
  const scheduledFor = scheduledForRaw
    ? validateIsoTimestamp(scheduledForRaw, 'scheduled-for')
    : undefined
  const angleKey = getStringFlag(ctx.flags, 'angle-key')?.trim() || undefined
  const assetId = getStringFlag(ctx.flags, 'asset-id')?.trim() || undefined
  const explicitDedupKey = getStringFlag(ctx.flags, 'dedup-key')?.trim() || undefined
  const force = getBooleanFlag(ctx.flags, 'force')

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
    ...(force ? { force: true } : {}),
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
  effects: { local: 'read', remote: 'read' },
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
      'scheduled-for': { type: 'string', description: 'Optional ISO-8601 dispatch timestamp when queuing a safe API draft into L1_delayed' },
      'force-queue-l1': { type: 'boolean', description: 'Explicitly request L1_delayed queueing (still rejected by Console for strict A4 platforms)' },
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
  const scheduledFor = getStringFlag(ctx.flags, 'scheduled-for')?.trim() || undefined
  const forceQueueL1 =
    ctx.flags['force-queue-l1'] !== undefined
      ? getBooleanFlag(ctx.flags, 'force-queue-l1')
      : undefined
  const notes = getStringFlag(ctx.flags, 'notes')?.trim() || undefined

  if (scheduledFor && !Number.isFinite(Date.parse(scheduledFor))) {
    throw new CliExecutionError({
      code: 'INVALID_SCHEDULED_FOR',
      category: 'args',
      reason: `Invalid --scheduled-for timestamp "${scheduledFor}". Provide a valid ISO-8601 UTC timestamp.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const payload: Record<string, unknown> = {
    ...(publishedUrl ? { published_url: publishedUrl } : {}),
    ...(externalPostId ? { external_post_id: externalPostId } : {}),
    ...(scheduledFor ? { scheduled_for: scheduledFor } : {}),
    ...(forceQueueL1 !== undefined ? { force_queue_l1: forceQueueL1 } : {}),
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
      checked_l1_due: { type: 'integer' },
      enqueued: { type: 'integer' },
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

// --- 6b. growth publish auto-draft (Phase 3B report-to-platform syndication auto-drafter) ---

export const GROWTH_PUBLISH_AUTO_DRAFT_SPEC: CommandSpec = {
  id: 'growth.publish.auto_draft',
  path: ['growth', 'publish', 'auto-draft'],
  summary:
    'Scan fleet /reports/index.json feeds and auto-draft attributed syndication schedules (default A4_human_approval)',
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description: 'Optional single project_id filter (defaults to all active workspace projects with reports_index_url)',
      },
      platforms: {
        type: 'string',
        description: 'Comma-separated target platforms (default: devto,reddit_draft)',
      },
      'max-per-project': {
        type: 'integer',
        minimum: 1,
        maximum: 5,
        description: 'Max new drafts created per project in one run (default: 1)',
      },
      'max-total': {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        description: 'Max total new drafts created across the fleet in one run (default: 4)',
      },
      'autonomy-mode': {
        type: 'string',
        enum: ['A4_human_approval', 'L1_delayed'],
        description: 'Autonomy mode for safe API platforms (default: A4_human_approval; reddit_draft/hn_draft always enforce A4)',
      },
      'notify-feishu': {
        type: 'boolean',
        description: 'Send consolidated Feishu approval card when new drafts are created',
      },
      ...COMMON_PUBLISH_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dry_run: { type: 'boolean' },
      projects_scanned: { type: 'integer' },
      reports_discovered: { type: 'integer' },
      drafts_created: { type: 'integer' },
      created: { type: 'array' },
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
  useWhen: [
    'Generating deduplicated, utm_content-tracked syndication drafts automatically from published site reports',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit growth publish auto-draft --dry-run --env production --json',
    'aisaaskit growth publish auto-draft --project my-app --platforms devto,reddit_draft --max-per-project 2 --env production --json',
  ],
}

export async function handleGrowthPublishAutoDraft(ctx: CommandContext): Promise<CommandResult> {
  const env = resolveControlEnv(ctx)
  const project = getStringFlag(ctx.flags, 'project')?.trim() || undefined
  const rawPlatforms = getStringFlag(ctx.flags, 'platforms')?.trim() || undefined
  const platforms = rawPlatforms
    ? rawPlatforms
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
    : undefined
  if (platforms) {
    for (const p of platforms) {
      if (!isValidPublishPlatform(p)) {
        throw new CliExecutionError({
          code: 'INVALID_PUBLISH_PLATFORM',
          category: 'args',
          reason: `Invalid platform "${p}" in --platforms. Allowed: ${PUBLISH_PLATFORMS.join(', ')}.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
    }
  }
  const maxPerProject = parseOptionalBoundedInt(
    getStringFlag(ctx.flags, 'max-per-project'),
    'max-per-project',
    1,
    5,
  )
  const maxTotal = parseOptionalBoundedInt(
    getStringFlag(ctx.flags, 'max-total'),
    'max-total',
    1,
    20,
  )
  const rawAutonomy = getStringFlag(ctx.flags, 'autonomy-mode')?.trim() || undefined
  if (rawAutonomy && rawAutonomy !== 'A4_human_approval' && rawAutonomy !== 'L1_delayed') {
    throw new CliExecutionError({
      code: 'INVALID_AUTONOMY_MODE',
      category: 'args',
      reason: `Invalid --autonomy-mode "${rawAutonomy}". Allowed: A4_human_approval, L1_delayed.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const notifyFeishu =
    ctx.flags['notify-feishu'] !== undefined
      ? getBooleanFlag(ctx.flags, 'notify-feishu')
      : undefined

  const payload: Record<string, unknown> = {
    dry_run: ctx.dryRun,
    ...(project ? { project_id: project } : {}),
    ...(platforms && platforms.length > 0 ? { platforms } : {}),
    ...(maxPerProject !== undefined ? { max_per_project: maxPerProject } : {}),
    ...(maxTotal !== undefined ? { max_total: maxTotal } : {}),
    ...(rawAutonomy ? { autonomy_mode: rawAutonomy } : {}),
    ...(notifyFeishu !== undefined ? { notify_feishu: notifyFeishu } : {}),
  }

  const conn = resolveControlConn(ctx, env)
  const data = await consoleFetchJson<Record<string, unknown>>(
    conn,
    controlApiPath('/publish-schedules/auto-draft'),
    {
      method: 'POST',
      body: payload,
      maxRetries: 0,
    },
  )
  const res = okResult(GROWTH_PUBLISH_AUTO_DRAFT_SPEC.id, data)
  res.envelope.execution = {
    mode: ctx.dryRun ? 'preview' : 'apply',
    remote_applied: !ctx.dryRun,
  }
  return res
}

// --- 6c. growth publish sync-metrics (Phase 3B external social/blog metrics pull-back) ---

export const GROWTH_PUBLISH_SYNC_METRICS_SPEC: CommandSpec = {
  id: 'growth.publish.sync_metrics',
  path: ['growth', 'publish', 'sync-metrics'],
  summary:
    'Pull live external views, reactions, comments, canonical backlinks & high-intent comment leads from Dev.to, Hashnode, GitHub, HN, Reddit & YouTube into Console',
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description: 'Optional project_id filter (defaults to all active workspace distribution assets)',
      },
      ...COMMON_PUBLISH_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      assets_scanned: { type: 'integer' },
      assets_updated: { type: 'integer' },
      leads_created: { type: 'integer' },
      errors: { type: 'array' },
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
  useWhen: [
    'Pulling live external page views, reactions, canonical backlink health, and high-intent comment leads for published syndication assets',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit growth publish sync-metrics --project my-app --env production --json',
    'aisaaskit growth publish sync-metrics --env production --json',
  ],
}

export async function handleGrowthPublishSyncMetrics(ctx: CommandContext): Promise<CommandResult> {
  const env = resolveControlEnv(ctx)
  const project = getStringFlag(ctx.flags, 'project')?.trim() || undefined
  const payload: Record<string, unknown> = {
    env,
    ...(project ? { project_id: project } : {}),
  }
  const path = controlApiPath('/social-metrics/sync')
  if (ctx.dryRun) {
    const res = okResult(GROWTH_PUBLISH_SYNC_METRICS_SPEC.id, {
      dry_run: true,
      env,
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
  const res = okResult(GROWTH_PUBLISH_SYNC_METRICS_SPEC.id, data)
  res.envelope.execution = { mode: 'apply', remote_applied: true }
  return res
}

// --- 6d. growth publish qa-check (Strict 3-state content QA gate: pass | needs_media | fail) ---

export const GROWTH_PUBLISH_QA_CHECK_SPEC: CommandSpec = {
  id: 'growth.publish.qa_check',
  path: ['growth', 'publish', 'qa-check'],
  summary:
    'Run strict 3-state deterministic content QA gates (pass | needs_media | fail) on a local markdown file, inline draft, or Console publish schedule before approval/dispatch',
  inputSchema: {
    type: 'object',
    properties: {
      'schedule-id': {
        type: 'string',
        description: 'Optional Console schedule_id to fetch and audit (also accepted as positional argument)',
      },
      file: {
        type: 'string',
        description: 'Optional local markdown draft file path to audit offline',
      },
      'body-file': {
        type: 'string',
        description: 'Alias for --file',
      },
      platform: {
        type: 'string',
        description: 'Target platform (e.g. devto, x_official, youtube, youtube_draft, reddit_draft, hn_draft, hashnode)',
      },
      title: {
        type: 'string',
        description: 'Draft title (auto-extracted from frontmatter or leading # Heading when auditing a file)',
      },
      body: {
        type: 'string',
        description: 'Inline markdown/plain body text to audit offline',
      },
      'tracked-url': {
        type: 'string',
        description: 'Optional tracked attribution URL to validate Asset-First utm_content hygiene',
      },
      'asset-id': {
        type: 'string',
        description: 'Expected distribution asset ID (e.g. dist-abc123) that utm_content must bind to',
      },
      'site-domain': {
        type: 'string',
        description: 'Own-site domain(s) (comma-separated) whose links in body must return live HTTP 200',
      },
      offline: {
        type: 'boolean',
        description: 'Skip live HTTP 200 own-site link verification when running offline',
      },
      media: {
        type: 'string',
        description: 'Alias for --media-urls: comma-separated attached visual/video media URLs',
      },
      'media-urls': {
        type: 'string',
        description: 'Comma-separated attached visual media URLs',
      },
      'media-count': {
        type: 'integer',
        minimum: 0,
        maximum: 50,
        description: 'Number of attached visual media assets',
      },
      'require-media': {
        type: 'boolean',
        description: 'Require at least 1 visual asset at pre_publish stage (returns needs_media exit 7 if missing)',
      },
      stage: {
        type: 'string',
        enum: ['pre_media', 'pre_publish'],
        description: 'Two-stage review phase: pre_media (text-first check) or pre_publish (final check including media)',
      },
      'min-words': {
        type: 'integer',
        minimum: 1,
        maximum: 10000,
        description: 'Optional minimum word/CJK character count threshold (default: 10)',
      },
      ...COMMON_PUBLISH_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      verdict: { type: 'string', enum: ['pass', 'needs_media', 'fail'] },
      platform: { type: 'string' },
      stage: { type: 'string' },
      pass_count: { type: 'integer' },
      total_gates: { type: 'integer' },
      failed_gates: { type: 'array' },
      needs_media_gates: { type: 'array' },
      gates: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Verifying title/body numeric consistency, X 0-link/280-char caps, placeholder/localhost leaks, Asset-First UTM hygiene, and visual media completeness before approving or publishing',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit growth publish qa-check --file ./post.md --platform devto --stage pre_media --json',
    'aisaaskit growth publish qa-check psch_123 --env production --json',
  ],
}

export async function handleGrowthPublishQaCheck(ctx: CommandContext): Promise<CommandResult> {
  const scheduleId = (getStringFlag(ctx.flags, 'schedule-id') ?? ctx.positionals[0] ?? '').trim()
  const filePath = (getStringFlag(ctx.flags, 'file') ?? getStringFlag(ctx.flags, 'body-file') ?? '').trim()
  let title = getStringFlag(ctx.flags, 'title')?.trim() ?? ''
  let body = getStringFlag(ctx.flags, 'body') ?? ''
  let platform = getStringFlag(ctx.flags, 'platform')?.trim() ?? ''
  let trackedUrl = getStringFlag(ctx.flags, 'tracked-url')?.trim() || null
  let assetId = getStringFlag(ctx.flags, 'asset-id')?.trim() || null
  const siteDomains = parseCsvList(getStringFlag(ctx.flags, 'site-domain'))
  const offline = getBooleanFlag(ctx.flags, 'offline')
  let mediaUrls = parseCsvList(
    [getStringFlag(ctx.flags, 'media-urls'), getStringFlag(ctx.flags, 'media')]
      .filter((s): s is string => Boolean(s && s.trim()))
      .join(','),
  )
  const mediaCount = parseOptionalBoundedInt(getStringFlag(ctx.flags, 'media-count'), 'media-count', 0, 50)
  const minWords = parseOptionalBoundedInt(getStringFlag(ctx.flags, 'min-words'), 'min-words', 1, 10000)
  const requireMedia = getBooleanFlag(ctx.flags, 'require-media')
  const rawStage = getStringFlag(ctx.flags, 'stage')?.trim() || 'pre_publish'
  const stage: ContentReviewStage =
    rawStage === 'pre_media' || rawStage === 'pre_publish' ? rawStage : 'pre_publish'

  if (filePath) {
    const abs = resolve(ctx.cwd, filePath)
    if (!existsSync(abs)) {
      throw new CliExecutionError({
        code: 'FILE_NOT_FOUND',
        category: 'args',
        reason: `Cannot read draft file: ${filePath}`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const parsed = parseMarkdownTitleAndBody(readFileSync(abs, 'utf8'))
    body = parsed.body
    if (!title && parsed.title) title = parsed.title
    if (!platform && parsed.platform) platform = parsed.platform
  } else if (scheduleId) {
    const env = resolveControlEnv(ctx)
    const conn = resolveControlConn(ctx, env)
    const fetched = await consoleFetchJson<{ ok?: boolean; schedule?: Record<string, unknown> }>(
      conn,
      controlApiPath(`/publish-schedules/${encodeURIComponent(scheduleId)}`),
      { method: 'GET' },
    )
    const sched = fetched.schedule ?? (fetched as unknown as Record<string, unknown>)
    if (!title && typeof sched.title === 'string') title = sched.title
    if (!body && typeof sched.body_markdown === 'string') body = sched.body_markdown
    if (!platform && typeof sched.platform === 'string') platform = sched.platform
    if (!trackedUrl && typeof sched.tracked_url === 'string') trackedUrl = sched.tracked_url
    if (!assetId) {
      const schedAssetId =
        typeof sched.asset_id === 'string' && sched.asset_id.trim()
          ? sched.asset_id.trim()
          : typeof sched.distribution_asset_id === 'string' && sched.distribution_asset_id.trim()
            ? sched.distribution_asset_id.trim()
            : null
      if (schedAssetId) assetId = schedAssetId
    }
    if (mediaUrls.length === 0 && Array.isArray(sched.media_urls)) {
      mediaUrls = sched.media_urls.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
    }
  }

  if (!body.trim() && !title.trim()) {
    throw new CliExecutionError({
      code: 'MISSING_QA_INPUT',
      category: 'args',
      reason: 'Provide --schedule-id <id>, --file <path>, or --title + --body for `aisaaskit growth publish qa-check`.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const qa = await evaluatePublishContentQaAsync({
    title,
    body,
    platform,
    trackedUrl,
    assetId,
    siteDomains,
    offline,
    mediaUrls,
    mediaCount,
    requireMedia,
    stage,
    minWords,
  })

  if (qa.verdict === 'fail') {
    const failedSummary = qa.gates
      .filter((g) => g.status === 'fail')
      .map((g) => `${g.code}: ${g.message}`)
      .join('; ')
    const res = okResult(GROWTH_PUBLISH_QA_CHECK_SPEC.id, {
      ...(scheduleId ? { schedule_id: scheduleId } : {}),
      ...qa,
    })
    res.exitCode = EXIT_CODES.GATE_FAILED
    res.envelope.ok = false
    res.envelope.status = 'failed'
    res.envelope.verdict = 'failed'
    res.envelope.can_proceed = false
    res.envelope.error = {
      code: qa.failed_gates.includes('title_body_number_mismatch')
        ? 'TITLE_BODY_NUMBER_MISMATCH'
        : 'CONTENT_QA_FAILED',
      category: 'gate',
      reason: `Content QA failed (${qa.failed_gates.join(', ')}): ${failedSummary}`,
      retryable: false,
      exit_code: EXIT_CODES.GATE_FAILED,
      hint: 'Fix the failing gate(s) and re-run `aisaaskit growth publish qa-check`.',
    }
    return res
  }

  if (qa.verdict === 'needs_media') {
    const res = okResult(GROWTH_PUBLISH_QA_CHECK_SPEC.id, {
      ...(scheduleId ? { schedule_id: scheduleId } : {}),
      ...qa,
    })
    res.exitCode = EXIT_CODES.GATE_FAILED
    res.envelope.ok = false
    res.envelope.status = 'failed'
    res.envelope.verdict = 'failed'
    res.envelope.can_proceed = false
    res.envelope.error = {
      code: 'CONTENT_QA_NEEDS_MEDIA',
      category: 'gate',
      reason: `Content QA requires visual media for pre_publish review on ${qa.platform} (verdict=needs_media).`,
      retryable: false,
      exit_code: EXIT_CODES.GATE_FAILED,
      hint: 'Attach screenshots/video via `aisaaskit growth promote media` or pass --media-urls / --media-count, then re-run qa-check.',
    }
    return res
  }

  const res = okResult(GROWTH_PUBLISH_QA_CHECK_SPEC.id, {
    ...(scheduleId ? { schedule_id: scheduleId } : {}),
    ...qa,
  })
  res.envelope.verdict = 'passed'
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
      fleet_summary: { type: 'object' },
      work_orders_created: { type: 'array' },
      pipeline_health_7d: { type: 'object' },
      skill_adoption_7d: { type: 'object' },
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
