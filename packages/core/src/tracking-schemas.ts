import { z } from 'zod'
import { TargetEnvSchema } from './env.js'

export const TrackingDestinationSchema = z.enum(['first_party', 'ga4'])
export type TrackingDestination = z.infer<typeof TrackingDestinationSchema>

export const TrackingSourceSchema = z.enum(['client', 'server', 'both'])
export type TrackingSource = z.infer<typeof TrackingSourceSchema>

export const TrafficClassSchema = z.enum(['human', 'internal', 'bot'])
export type TrafficClass = z.infer<typeof TrafficClassSchema>

/**
 * Dual-flywheel 2a sample/demo view events (zero-input inspection, distinct from 2b own-input preview).
 */
export const SAMPLE_VIEW_EVENTS = [
  'sample_viewed',
  'demo_viewed',
  'sample_report_viewed',
  'example_viewed',
] as const
export type SampleViewEvent = (typeof SAMPLE_VIEW_EVENTS)[number]

/**
 * Dual-flywheel 2b own-input preview / first-value activation events.
 */
export const OWN_INPUT_PREVIEW_EVENTS = [
  'own_input_preview_done',
  'tool_generated',
  'first_value',
  'first_value_completed',
  'peer_first_value',
  'deliverable_created',
] as const
export type OwnInputPreviewEvent = (typeof OWN_INPUT_PREVIEW_EVENTS)[number]

/**
 * Passive / outbound email lifecycle events that must not be counted as active D7-D13 product returns.
 */
export const NON_RETURN_EMAIL_EVENTS = [
  'email_sent',
  'email_delivered',
  'email_opened',
  'email_bounced',
  'email_unsubscribed',
  'email_subscribed',
  'email_captured',
  'drip_email_sent',
  'lifecycle_email_sent',
  'weekly_patrol_email_sent',
] as const
export type NonReturnEmailEvent = (typeof NON_RETURN_EMAIL_EVENTS)[number]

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
  utm_content: z.string().optional(),
  placement: z.string().optional(),
  acquisition_type: z.string().optional(),
  first_touch_content_id: z.string().optional(),
  ref_share_id: z.string().optional(),
  cross_domain_vid: z.string().optional(),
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
