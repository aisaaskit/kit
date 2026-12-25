import { z } from 'zod'
import { AisaasError } from '../errors.js'
import { TargetEnv, TargetEnvSchema } from './cli.js'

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
