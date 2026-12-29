import { z } from 'zod'
import { TargetEnvSchema } from './env.js'

export const TrackingDestinationSchema = z.enum(['first_party', 'ga4'])
export type TrackingDestination = z.infer<typeof TrackingDestinationSchema>

export const TrackingSourceSchema = z.enum(['client', 'server', 'both'])
export type TrackingSource = z.infer<typeof TrackingSourceSchema>

export const TrafficClassSchema = z.enum(['human', 'internal', 'bot'])
export type TrafficClass = z.infer<typeof TrafficClassSchema>

export const FirstPartyEventSchema = z.object({
  event_id: z.string().min(1),
  project_id: z.string().min(1),
  env: TargetEnvSchema,
  event_name: z.string().min(1),
  occurred_at: z.string().datetime(),
  actor_key: z.string().min(1),
  visitor_id: z.string().min(1),
  session_id: z.string().min(1).optional(),
  operation_id: z.string().trim().min(1).optional(),
  attempt_id: z.string().trim().min(1).optional(),
  path: z.string().min(1),
  is_internal: z.boolean().default(false),
  traffic: TrafficClassSchema.default('human'),
  utm_source: z.string().optional(),
  first_touch_utm_source: z.string().optional(),
  country: z.string().optional(),
  asn: z.number().int().optional(),
  as_org: z.string().optional(),
  schema_version: z.string().default('1.0.0'),
  props: z.record(z.unknown()).default({}),
})
export type FirstPartyEvent = z.infer<typeof FirstPartyEventSchema>

export const EventBatchRequestSchema = z.object({
  events: z.array(FirstPartyEventSchema).min(1).max(500),
})
export type EventBatchRequest = z.infer<typeof EventBatchRequestSchema>

export const EventBatchAckSchema = z.object({
  accepted: z.array(z.string()),
  duplicates: z.array(z.string()),
  rejected: z.array(z.object({ event_id: z.string(), reason: z.string() })),
})
export type EventBatchAck = z.infer<typeof EventBatchAckSchema>

export const UsageTrafficClassSchema = z.enum(['human', 'qa', 'bot', 'internal'])
export type UsageTrafficClass = z.infer<typeof UsageTrafficClassSchema>

export const UsageCostRecordSchema = z.object({
  project_id: z.string().min(1),
  env: TargetEnvSchema,
  operation_id: z.string().trim().min(1),
  attempt_id: z.string().trim().min(1),
  actor_key: z.string().min(1),
  feature: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  tokens_in: z.number().int().nonnegative(),
  tokens_out: z.number().int().nonnegative(),
  cost_usd: z.number().finite().nonnegative(),
  latency_ms: z.number().int().nonnegative(),
  ok: z.boolean().optional(),
  error_code: z.string().nullable().optional(),
  schema_ok: z.boolean(),
  guardrail_passed: z.boolean(),
  occurred_at: z.string().datetime(),
  is_qa: z.boolean().optional(),
  traffic_class: UsageTrafficClassSchema.optional(),
})
export type UsageCostRecord = z.infer<typeof UsageCostRecordSchema>
