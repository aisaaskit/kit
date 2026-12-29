import { z } from 'zod'
import { TargetEnvSchema } from '@aisaaskit/core'

// 6 Orthogonal State Machines (Section 7.7)
export const AgentInstanceStatusSchema = z.enum([
  'registered',
  'probing',
  'online',
  'paused',
  'cooldown',
  'degraded',
  'offline',
  'draining',
  'disabled',
])
export type AgentInstanceStatus = z.infer<typeof AgentInstanceStatusSchema>

export const TaskStatusSchema = z.enum([
  'pending',
  'queued',
  'leased',
  'running',
  'verifying',
  'succeeded',
  'retry_wait',
  'reconciling',
  'blocked',
  'failed',
  'canceled',
  'skipped',
])
export type TaskStatus = z.infer<typeof TaskStatusSchema>

export const TaskAttemptStatusSchema = z.enum([
  'leased',
  'running',
  'succeeded',
  'failed',
  'timed_out',
  'lost',
  'canceled',
])
export type TaskAttemptStatus = z.infer<typeof TaskAttemptStatusSchema>

export const PipelineRunStatusSchema = z.enum([
  'planned',
  'queued',
  'running',
  'blocked',
  'completed',
  'failed',
  'canceled',
])
export type PipelineRunStatus = z.infer<typeof PipelineRunStatusSchema>

export const FindingSeveritySchema = z.enum(['P0', 'P1', 'P2', 'P3', 'P4'])
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>

export const FindingStatusSchema = z.enum([
  'open',
  'triaged',
  'confirmed',
  'fixing',
  'verified',
  'closed',
  'needs_evidence',
  'reopened',
])
export type FindingStatus = z.infer<typeof FindingStatusSchema>

// Autonomy Policy A1-A4 (Section 7.8)
export const AutonomyLevelSchema = z.enum(['A1', 'A2', 'A3', 'A4'])
export type AutonomyLevel = z.infer<typeof AutonomyLevelSchema>

export const ALWAYS_REQUIRE_HUMAN = [
  'production_billing_or_refund',
  'destructive_migration',
  'skill_lock_promotion',
  'paid_external_query_over_budget',
  'minigame_qualification_or_official_submit',
  'ml_training_over_budget_or_full_promote',
] as const

export type AlwaysRequireHumanAction = (typeof ALWAYS_REQUIRE_HUMAN)[number]

export const AutonomyPolicySchema = z.object({
  level: AutonomyLevelSchema.default('A2'),
  pull_interval_seconds: z.number().int().positive().default(120),
  daily_budget_usd: z.number().finite().positive().default(15),
  auto_release_allowlist: z
    .object({
      enabled: z.boolean().default(false),
      paths: z.array(z.string()).default([]),
      require_independent_verify: z.literal(true).default(true),
      allow_schema_migrations: z.literal(false).default(false),
    })
    .default({}),
  always_require_human: z
    .array(z.enum(ALWAYS_REQUIRE_HUMAN))
    .default([...ALWAYS_REQUIRE_HUMAN])
    .refine(
      (items) => ALWAYS_REQUIRE_HUMAN.every((required) => items.includes(required)),
      {
        message: `always_require_human must include all mandatory A4 guardrails: ${ALWAYS_REQUIRE_HUMAN.join(', ')}`,
      },
    ),
})
export type AutonomyPolicy = z.infer<typeof AutonomyPolicySchema>

// WorkOrder, HandoffPacket, DurableMemory (Section 7.9)
export const WorkOrderTypeSchema = z.enum([
  'idea',
  'research',
  'competitor_research',
  'feedback',
  'feature',
  'bug',
  'sdk_bug',
  'incident',
  'ops',
  'seo',
  'growth',
  'outreach',
  'wiki_curate',
  'evolution',
])
export type WorkOrderType = z.infer<typeof WorkOrderTypeSchema>

export const WorkOrderStatusSchema = z.enum([
  'backlog',
  'ready',
  'in_progress',
  'in_review',
  'awaiting_release',
  'observing',
  'done',
  'blocked',
  'rejected',
  'reopened',
])
export type WorkOrderStatus = z.infer<typeof WorkOrderStatusSchema>

export const WorkOrderSchema = z.object({
  ticket_id: z.string().min(1),
  type: WorkOrderTypeSchema,
  project_id: z.string().min(1),
  env: TargetEnvSchema.default('sandbox'),
  title: z.string().min(1),
  status: WorkOrderStatusSchema.default('backlog'),
  priority: FindingSeveritySchema.default('P2'),
  lock_snapshot_digest: z.string().optional(),
  thread_seq: z.number().int().nonnegative().default(0),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
})
export type WorkOrder = z.infer<typeof WorkOrderSchema>

export const HandoffPacketSchema = z.object({
  handoff_id: z.string().min(1),
  ticket_id: z.string().min(1),
  thread_seq: z.number().int().positive(),
  from_agent: z.object({
    runner_id: z.string().min(1),
    agent_id: z.string().min(1),
    model_profile_id: z.string().min(1),
  }),
  git_ref: z.string().min(1),
  base_commit: z.string().min(1),
  verified_facts: z.array(z.string()).default([]),
  completed_steps: z.array(z.string()).default([]),
  dead_ends: z.array(z.string()).default([]),
  next_actions: z.array(z.string()).default([]),
  open_blockers: z.array(z.string()).default([]),
  evidence_refs: z.array(z.string()).default([]),
  created_at: z.string().datetime().optional(),
})
export type HandoffPacket = z.infer<typeof HandoffPacketSchema>

export const MemoryScopeSchema = z.enum(['ticket', 'project', 'platform'])
export type MemoryScope = z.infer<typeof MemoryScopeSchema>

export const MemoryStatusSchema = z.enum(['active', 'deprecated', 'superseded'])
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>

export const DurableMemorySchema = z.object({
  memory_id: z.string().min(1),
  scope: MemoryScopeSchema,
  project_id: z.string().optional(),
  ticket_id: z.string().min(1),
  symptoms: z.array(z.string()).min(1),
  summary: z.string().min(1),
  evidence_refs: z.array(z.string()).min(1),
  effective_version: z.string().min(1),
  invalidation_condition: z.string().optional(),
  status: MemoryStatusSchema.default('active'),
  created_at: z.string().datetime(),
})
export type DurableMemory = z.infer<typeof DurableMemorySchema>

// Global Cloud Logical Locks (/v1/control/locks/*)
export const GlobalLockKindSchema = z.enum([
  'deploy',
  'canary_mutex',
  'experiment_window',
  'write_scope',
  'ticket_lease',
])
export type GlobalLockKind = z.infer<typeof GlobalLockKindSchema>

export const GlobalLockAcquireSchema = z.object({
  lock_key: z.string().min(1),
  kind: GlobalLockKindSchema,
  project_id: z.string().min(1),
  env: TargetEnvSchema.optional(),
  holder_runner_id: z.string().min(1),
  holder_agent_id: z.string().min(1),
  ticket_id: z.string().optional(),
  ttl_seconds: z.number().int().min(10).max(2592000).default(300),
  force_takeover: z.boolean().default(false),
})
export type GlobalLockAcquire = z.infer<typeof GlobalLockAcquireSchema>

export const GlobalLockLeaseSchema = z.object({
  lock_key: z.string().min(1),
  kind: GlobalLockKindSchema,
  lease_id: z.string().min(1),
  fencing_token: z.number().int().positive(),
  holder_runner_id: z.string().min(1),
  holder_agent_id: z.string().min(1),
  expires_at: z.string().datetime(),
})
export type GlobalLockLease = z.infer<typeof GlobalLockLeaseSchema>

export const StateEventSchema = z.object({
  event_id: z.string().min(1),
  aggregate_type: z.enum(['agent', 'task', 'attempt', 'run', 'finding', 'ticket']),
  aggregate_id: z.string().min(1),
  revision: z.number().int().positive(),
  from_state: z.string().min(1),
  to_state: z.string().min(1),
  fencing_token: z.number().int().nonnegative(),
  reason_code: z.string().min(1),
  actor_id: z.string().min(1),
  occurred_at: z.string().datetime(),
})
export type StateEvent = z.infer<typeof StateEventSchema>
