import { z } from 'zod'
import { AisaasError, TargetEnv, TargetEnvSchema } from '@aisaaskit/core'

const INVALID_PROJECT_ID_CHARS = /[/\\?#\x00-\x1f\x7f]/
const ENCODED_TRAVERSAL_PATTERN = /%2e|%2f|%5c/i
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/

function validateProjectId(projectId: string): string {
  if (typeof projectId !== 'string') {
    throw new AisaasError('VALIDATION_ERROR', 'projectId must be a non-empty string')
  }
  const trimmed = projectId.trim()
  if (
    trimmed.length === 0 ||
    trimmed !== projectId ||
    trimmed === '.' ||
    trimmed === '..' ||
    INVALID_PROJECT_ID_CHARS.test(trimmed) ||
    ENCODED_TRAVERSAL_PATTERN.test(trimmed)
  ) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid projectId "${projectId}": must be a non-empty identifier without path traversal or URI delimiters`,
    )
  }
  return trimmed
}

function validateAndNormalizeRelPath(relPath: string): string {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new AisaasError('VALIDATION_ERROR', 'API relPath must be a non-empty string')
  }
  if (CONTROL_CHAR_PATTERN.test(relPath)) {
    throw new AisaasError('VALIDATION_ERROR', 'API relPath must not contain control characters')
  }
  if (relPath.includes('#')) {
    throw new AisaasError('VALIDATION_ERROR', `Invalid API relPath "${relPath}": fragments (#) are forbidden`)
  }
  if (relPath.startsWith('//')) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid API relPath "${relPath}": leading "//" is forbidden`,
    )
  }

  const queryIndex = relPath.indexOf('?')
  const rawPathPart = queryIndex === -1 ? relPath : relPath.slice(0, queryIndex)
  const queryPart = queryIndex === -1 ? '' : relPath.slice(queryIndex)

  if (rawPathPart.length === 0 || (queryIndex !== -1 && rawPathPart === '/')) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid API relPath "${relPath}": path segment before query string is required`,
    )
  }
  if (rawPathPart.includes('\\')) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid API relPath "${relPath}": backslashes are forbidden`,
    )
  }
  if (ENCODED_TRAVERSAL_PATTERN.test(rawPathPart)) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid API relPath "${relPath}": encoded traversal sequences (%2e/%2f/%5c) are forbidden`,
    )
  }

  const cleanPath = rawPathPart.startsWith('/') ? rawPathPart : `/${rawPathPart}`
  if (cleanPath.startsWith('//')) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid API relPath "${relPath}": leading "//" is forbidden`,
    )
  }

  const segments = cleanPath.split('/')
  if (segments.some((seg) => seg === '..')) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid API relPath "${relPath}": parent directory traversal ("..") is forbidden`,
    )
  }

  return `${cleanPath}${queryPart}`
}

export function projectApiPath(projectId: string, env: TargetEnv, relPath: string): string {
  const validProjectId = validateProjectId(projectId)
  const parsedEnv = TargetEnvSchema.safeParse(env)
  if (!parsedEnv.success) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid target env "${String(env)}": must be one of local, sandbox, production`,
    )
  }
  const cleanRel = validateAndNormalizeRelPath(relPath)
  return `/v1/projects/${encodeURIComponent(validProjectId)}/environments/${encodeURIComponent(parsedEnv.data)}${cleanRel}`
}

export function controlApiPath(relPath: string): string {
  const cleanRel = validateAndNormalizeRelPath(relPath)
  return `/v1/control${cleanRel}`
}

export const ReleaseRecordSchema = z.object({
  release_id: z.string().min(1),
  project_id: z.string().min(1),
  env: TargetEnvSchema,
  commit_sha: z.string().min(7),
  artifact_digest: z.string().min(1),
  provider_version_id: z.string().optional(),
  deployed_url: z.string().url().optional(),
  build_proof_digest: z.string().optional(),
  deployed_at: z.string().datetime(),
})
export type ReleaseRecord = z.infer<typeof ReleaseRecordSchema>

export const ChangeLogRequestSchema = z.object({
  title: z.string().min(1),
  hypothesis: z.string().min(1),
  metric: z.string().min(1),
  direction: z.enum(['up', 'down']),
  guardrails: z.array(z.string()).default([]),
  release_id: z.string().min(1),
  commit_sha: z.string().min(7),
  finding_ids: z.array(z.string()).default([]),
  run_id: z.string().optional(),
  deployed_at: z.string().datetime(),
  idempotency_key: z.string().min(1),
})
export type ChangeLogRequest = z.infer<typeof ChangeLogRequestSchema>

export const ActionCenterClaimSchema = z.object({
  runner_id: z.string().min(1),
  run_id: z.string().min(1),
  idempotency_key: z.string().min(1),
})
export type ActionCenterClaim = z.infer<typeof ActionCenterClaimSchema>

export const PolicyFeedbackSchema = z.object({
  channel: z.string().min(1),
  project_id: z.string().min(1),
  ticket_id: z.string().min(1),
  rejection_reason: z.string().min(1),
  proposed_rule_id: z.string().optional(),
  evidence_refs: z.array(z.string()).default([]),
})
export type PolicyFeedback = z.infer<typeof PolicyFeedbackSchema>

export const DualFlywheelAcquisitionTypeSchema = z.enum([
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
])
export type DualFlywheelAcquisitionType = z.infer<typeof DualFlywheelAcquisitionTypeSchema>

export const DualFlywheelFunnelSplitSchema = z.object({
  visitors: z.number().int().nonnegative(),
  sample_viewed_visitors: z.number().int().nonnegative(),
  own_input_preview_visitors: z.number().int().nonnegative(),
  paid_visitors: z.number().int().nonnegative().default(0),
  sample_to_own_input_rate: z.number().finite().min(0).max(1).nullable().optional(),
  own_input_rate: z.number().finite().min(0).max(1).nullable().optional(),
})
export type DualFlywheelFunnelSplit = z.infer<typeof DualFlywheelFunnelSplitSchema>

export const DualFlywheelAttributionRowSchema = z.object({
  acquisition_type: z.string().min(1),
  utm_source: z.string().nullable().optional(),
  utm_content: z.string().nullable().optional(),
  placement: z.string().nullable().optional(),
  visitors: z.number().int().nonnegative(),
  sample_viewed: z.number().int().nonnegative().default(0),
  own_input_preview_done: z.number().int().nonnegative().default(0),
  signups: z.number().int().nonnegative().default(0),
  paid_conversions: z.number().int().nonnegative().default(0),
  revenue_usd: z.number().finite().nonnegative().default(0),
})
export type DualFlywheelAttributionRow = z.infer<typeof DualFlywheelAttributionRowSchema>

export const DualFlywheelReconciliationSummarySchema = z.object({
  status: z.enum(['ok', 'reconciling_required']),
  error_code: z.literal('RECONCILING_REQUIRED').optional(),
  unreconciled_count: z.number().int().nonnegative().default(0),
  checked_at: z.string().datetime(),
  details: z.record(z.unknown()).optional(),
})
export type DualFlywheelReconciliationSummary = z.infer<
  typeof DualFlywheelReconciliationSummarySchema
>

export const ReportsIndexEntrySchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1).optional(),
  title: z.string().min(1),
  url: z.string().min(1),
  kind: z.string().min(1).optional(),
  summary: z.string().optional(),
  target_domain: z.string().optional(),
  score: z.number().finite().nullable().optional(),
  verdict: z.string().nullable().optional(),
  og_image_url: z.string().optional(),
  published_at: z.string().datetime().optional(),
  updated_at: z.string().datetime().optional(),
  tags: z.array(z.string()).default([]),
})
export type ReportsIndexEntry = z.infer<typeof ReportsIndexEntrySchema>

export const ReportsIndexPayloadSchema = z.object({
  schema_version: z.literal(1).default(1),
  generated_at: z.string().datetime(),
  site: z
    .object({
      project_id: z.string().min(1).optional(),
      name: z.string().min(1).optional(),
      origin: z.string().url().optional(),
    })
    .optional(),
  count: z.number().int().nonnegative(),
  reports: z.array(ReportsIndexEntrySchema),
})
export type ReportsIndexPayloadContract = z.infer<typeof ReportsIndexPayloadSchema>
