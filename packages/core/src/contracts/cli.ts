import { z } from 'zod'

export const TargetEnvSchema = z.enum(['local', 'sandbox', 'production'])
export type TargetEnv = z.infer<typeof TargetEnvSchema>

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

const SafePluginRelativePathSchema = z
  .string()
  .min(1)
  .refine(
    (p) => {
      const trimmed = p.trim()
      if (trimmed.length === 0) return false
      if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false
      if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return false
      const segments = trimmed.split(/[\\/]/)
      return !segments.includes('..')
    },
    {
      message:
        'Plugin path must be a relative path without leading "/" or ".." traversal segments',
    },
  )

export const PluginManifestSchema = z.object({
  plugin_id: z.string().min(1),
  version: z.string().min(1),
  service: z.string().regex(/^[a-z][a-z0-9-]*$/),
  cli_api: z.string().min(1),
  commands: SafePluginRelativePathSchema,
  entry: SafePluginRelativePathSchema,
  requires: z.array(z.string()).default([]),
})
export type PluginManifest = z.infer<typeof PluginManifestSchema>
