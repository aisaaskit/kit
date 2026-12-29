import { z } from 'zod'
import { TargetEnvSchema } from '@aisaaskit/core'
import { VerdictSchema } from './cli.js'

export const LoopIdSchema = z.enum([
  'L1_saas_qa_repair',
  'L2_sdk_cli_qa_repair',
  'L3_saas_growth_conversion',
  'L4_meta_evolve',
])
export type LoopId = z.infer<typeof LoopIdSchema>

export const LoopPhaseSchema = z.enum([
  'detect',
  'diagnose',
  'plan',
  'act',
  'verify',
  'attribute',
  'learn',
  'arbitrate',
])
export type LoopPhase = z.infer<typeof LoopPhaseSchema>

export const FailureCategorySchema = z.enum([
  'product_defect',
  'skill_gap',
  'model_limitation',
  'tool_or_cli_error',
  'env_or_browser_flaky',
  'provider_outage',
  'evaluation_drift',
  'permission_or_budget_blocked',
])
export type FailureCategory = z.infer<typeof FailureCategorySchema>

export const LoopLogOutcomeSchema = z.enum([
  'completed',
  'failed',
  'blocked',
  'canceled',
  'skipped',
])
export type LoopLogOutcome = z.infer<typeof LoopLogOutcomeSchema>

export const LoopLogEntrySchema = z.object({
  log_id: z.string().min(1),
  loop_id: LoopIdSchema,
  workflow_id: z.string().min(1),
  project_id: z.string().min(1), // '_platform' for cross-site L2/L4
  env: TargetEnvSchema,
  ticket_id: z.string().min(1),
  thread_id: z.string().min(1).optional(),
  run_id: z.string().min(1),
  attempt_id: z.string().min(1),
  step_id: z.string().min(1),
  phase: LoopPhaseSchema,
  graph_node_ids: z.array(z.string()).default([]),
  agent_id: z.string().min(1),
  model_profile_id: z.string().min(1),
  skill_id: z.string().min(1).optional(),
  skill_version: z.string().min(1).optional(),
  command: z.string().optional(),
  duration_ms: z.number().int().nonnegative(),
  tokens_in: z.number().int().nonnegative().default(0),
  tokens_out: z.number().int().nonnegative().default(0),
  cost_usd: z.number().finite().nonnegative().default(0),
  outcome: LoopLogOutcomeSchema,
  verdict: VerdictSchema.optional(),
  failure_category: FailureCategorySchema.nullable().default(null),
  failure_code: z.string().nullable().default(null),
  retry_of: z.string().nullable().default(null),
  caused_by_log_id: z.string().nullable().default(null),
  artifact_refs: z.array(z.string()).default([]),
  created_at: z.string().datetime(),
})
export type LoopLogEntry = z.infer<typeof LoopLogEntrySchema>

export const LoopLogBatchSchema = z.object({
  logs: z.array(LoopLogEntrySchema).min(1).max(500),
})
export type LoopLogBatch = z.infer<typeof LoopLogBatchSchema>
