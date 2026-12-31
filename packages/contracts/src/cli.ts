import { z } from 'zod'
export { TargetEnvSchema, type TargetEnv } from '@aisaaskit/core'

export const EffectSchema = z.enum(['none', 'read', 'write', 'destructive'])
export type Effect = z.infer<typeof EffectSchema>

export const RiskLevelSchema = z.enum(['low', 'medium', 'high'])
export type RiskLevel = z.infer<typeof RiskLevelSchema>

export const ConfirmationModeSchema = z.enum(['none', 'required', 'production'])
export type ConfirmationMode = z.infer<typeof ConfirmationModeSchema>

export const OutputModeSchema = z.enum(['json', 'jsonl', 'interactive'])
export type OutputMode = z.infer<typeof OutputModeSchema>

export const EXIT_CODES = {
  OK: 0,
  EXECUTION_FAILED: 1,
  INVALID_ARGS: 2,
  CAPABILITY_UNAVAILABLE: 3,
  AWAITING_AUTH: 4,
  TIMEOUT: 5,
  FORBIDDEN: 6,
  GATE_FAILED: 7,
  BUDGET_EXCEEDED: 8,
  CONTRACT_CONFLICT: 9,
} as const

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES]

/**
 * Canonical error code indicating remote state reconciliation is required before retrying
 * or proceeding with a mutating / dual-flywheel workflow step.
 */
export const RECONCILING_REQUIRED = 'RECONCILING_REQUIRED' as const

export const CLI_ERROR_CODES = {
  RECONCILING_REQUIRED,
} as const

export type CliErrorCode = (typeof CLI_ERROR_CODES)[keyof typeof CLI_ERROR_CODES]

export const CliStatusSchema = z.enum([
  'accepted',
  'running',
  'blocked',
  'completed',
  'failed',
  'canceled',
])
export type CliStatus = z.infer<typeof CliStatusSchema>

export const VerdictSchema = z.enum([
  'passed',
  'failed',
  'inconclusive',
  'not_applicable',
])
export type Verdict = z.infer<typeof VerdictSchema>

export const CliErrorSchema = z.object({
  code: z.string(),
  category: z.string(),
  reason: z.string(),
  retryable: z.boolean(),
  hint: z.string().optional(),
  exit_code: z.number().int().min(1).max(9),
  details: z.record(z.unknown()).optional(),
})
export type CliError = z.infer<typeof CliErrorSchema>

export const CliEnvelopeSchema = z.object({
  schema_version: z.literal(1),
  command_id: z.string(),
  run_id: z.string().optional(),
  request_id: z.string().optional(),
  ok: z.boolean(),
  status: CliStatusSchema,
  verdict: VerdictSchema.optional(),
  data: z.unknown().nullable(),
  error: CliErrorSchema.nullable(),
  notices: z.array(z.string()),
  // Machine-decision fields (additive, API 2.0 compatible). `can_proceed` reports whether this
  // command's own gates are satisfied; it never grants authorization for follow-up writes.
  target: z
    .object({
      project_id: z.string().nullable(),
      dir: z.string().nullable(),
      env: z.string().nullable(),
    })
    .optional(),
  execution: z
    .object({
      mode: z.enum(['read', 'preview', 'apply']),
      // false = no remote side effect possible; null = unknown/unconfirmed; true = confirmed applied
      remote_applied: z.boolean().nullable(),
    })
    .optional(),
  can_proceed: z.boolean().optional(),
  next_actions: z.array(z.unknown()).optional(),
})
export type CliEnvelope<T = unknown> = Omit<z.infer<typeof CliEnvelopeSchema>, 'data'> & {
  data: T | null
}

export type JsonSchema = Record<string, unknown>

export type AuthMode = 'none' | 'optional' | 'required'

export interface CommandSpec {
  id: string
  path: readonly string[]
  summary: string
  inputSchema: JsonSchema
  outputSchema: JsonSchema
  effects: { local: Effect; remote: Effect }
  auth?: AuthMode
  risk: RiskLevel
  permissions: string[]
  confirmation: ConfirmationMode
  mayIncurCost: boolean
  supports: { dryRun: boolean; async: boolean; resume: boolean }
  outputMode: OutputMode
  useWhen: string[]
  avoidWhen: string[]
  examples: string[]
}

const PLUGIN_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const PLUGIN_ENCODED_TRAVERSAL_RE = /%2e|%2f|%5c/i

const SafePluginRelativePathSchema = z
  .string()
  .min(1)
  .refine(
    (p) => {
      if (PLUGIN_CONTROL_CHAR_RE.test(p) || PLUGIN_ENCODED_TRAVERSAL_RE.test(p)) return false
      const trimmed = p.trim()
      if (trimmed.length === 0 || trimmed !== p) return false
      if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false
      if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return false
      const segments = trimmed.split(/[\\/]/)
      return !segments.includes('..')
    },
    {
      message:
        'Plugin path must be a clean relative path without control chars, encoded traversal, leading "/", or ".." segments',
    },
  )

export const PluginManifestSchema = z.object({
  plugin_id: z.string().min(1),
  version: z.string().min(1),
  service: z
    .string()
    .regex(
      /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/,
      'Plugin service must be a lowercase top-level domain (e.g. "game") or dotted sub-namespace (e.g. "platform.patrol")',
    ),
  cli_api: z.string().min(1),
  commands: SafePluginRelativePathSchema,
  entry: SafePluginRelativePathSchema,
  requires: z.array(z.string()).default([]),
})
export type PluginManifest = z.infer<typeof PluginManifestSchema>
