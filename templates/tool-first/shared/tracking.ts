import { z } from 'zod'

export const EXPORT_FORMATS = [
  'text',
  'json',
  'png',
  'svg',
  'pdf',
  'csv',
  'html',
  'print',
  'markdown',
] as const

export type ExportFormat = (typeof EXPORT_FORMATS)[number]

export type TrackingValueRole =
  | 'engagement'
  | 'first_value'
  | 'deliverable'
  | 'repeat_usage'
  | 'paid_trigger'
  | 'paid_outcome'
  | 'lifecycle'

export interface TrackingEventDef<T extends z.ZodTypeAny = z.ZodTypeAny> {
  source: 'client' | 'server' | 'both'
  passive: boolean
  /** Optional product-value classification for outcome analytics. */
  valueRole?: TrackingValueRole
  /** Marks isolated template starter demo events to replace per real product. */
  demoFallback?: boolean
  properties: T
  destinations: ReadonlyArray<'first_party' | 'ga4'>
}

export const OutcomeContractSchema = z.object({
  status: z.enum(['template_demo', 'custom']).default('template_demo'),
  target_persona: z.string().min(1),
  first_value_action: z.string().min(1),
  deliverable_artifact: z.string().min(1),
  repeat_usage_event: z.string().min(1),
  paid_trigger_source: z.string().min(1),
  paid_outcome_event: z.string().min(1).optional(),
  demo_fallback: z
    .object({
      enabled: z.boolean(),
      funnel_id: z.string().min(1),
      events: z.array(z.string().min(1)),
    })
    .optional(),
})

export type OutcomeContract = z.infer<typeof OutcomeContractSchema>

export const DEMO_FALLBACK_TRACKING_EVENTS = [
  'tool_generated',
  'demo_paid',
  'csv_exported',
] as const

/**
 * Extensible product-value contract mirrored in `.aisaas/profile.yaml` (`outcome_contract`).
 * Template demo funnel events (`tool_generated`, `demo_paid`, `csv_exported`) stay isolated
 * under `demo_fallback` so new apps can replace them cleanly without breaking verification.
 */
export const outcomeContract: OutcomeContract = {
  status: 'template_demo',
  target_persona:
    'Solo builders and content teams verifying draft readiness before publishing',
  first_value_action: 'tool_generated',
  deliverable_artifact:
    'Deterministic readiness score report with actionable heading, link, and length edits',
  repeat_usage_event: 'export_copied',
  paid_trigger_source: 'upgrade_intent',
  paid_outcome_event: 'payment_confirmed',
  demo_fallback: {
    enabled: true,
    funnel_id: 'core_tool',
    events: [...DEMO_FALLBACK_TRACKING_EVENTS],
  },
}

export function defineTracking<
  TEvents extends Record<string, TrackingEventDef>,
>(config: { events: TEvents; outcomeContract?: OutcomeContract }) {
  return config
}

export const tracking = defineTracking({
  outcomeContract,
  events: {
    page_view: {
      source: 'client',
      passive: true,
      properties: z.object({}).passthrough(),
      destinations: ['first_party'],
    },
    page_engaged: {
      source: 'client',
      passive: false,
      valueRole: 'engagement',
      properties: z.object({
        trigger: z.enum(['scroll', 'tap', 'key', 'time']),
      }),
      destinations: ['first_party'],
    },
    tool_started: {
      source: 'both',
      passive: false,
      valueRole: 'engagement',
      properties: z.object({
        mode: z.enum(['quick', 'detailed']),
      }),
      destinations: ['first_party', 'ga4'],
    },
    tool_generated: {
      source: 'server',
      passive: false,
      valueRole: 'first_value',
      demoFallback: true,
      properties: z.object({
        durationMs: z.number().int().nonnegative(),
        score: z.number().int().min(0).max(100),
      }),
      destinations: ['first_party', 'ga4'],
    },
    signed_in: {
      source: 'server',
      passive: false,
      valueRole: 'lifecycle',
      properties: z.object({}).passthrough(),
      destinations: ['first_party'],
    },
    payment_confirmed: {
      source: 'server',
      passive: false,
      valueRole: 'paid_outcome',
      properties: z.object({}).passthrough(),
      destinations: ['first_party'],
    },
    payment_revoked: {
      source: 'server',
      passive: false,
      valueRole: 'lifecycle',
      properties: z.object({}).passthrough(),
      destinations: ['first_party'],
    },
    demo_paid: {
      source: 'server',
      passive: false,
      valueRole: 'paid_outcome',
      demoFallback: true,
      properties: z.object({}).passthrough(),
      destinations: ['first_party'],
    },
    csv_exported: {
      source: 'server',
      passive: false,
      valueRole: 'deliverable',
      demoFallback: true,
      properties: z.object({}).passthrough(),
      destinations: ['first_party'],
    },
    export_copied: {
      source: 'client',
      passive: false,
      valueRole: 'repeat_usage',
      properties: z.object({
        format: z.enum(EXPORT_FORMATS),
      }),
      destinations: ['first_party'],
    },
    upgrade_intent: {
      source: 'server',
      passive: false,
      valueRole: 'paid_trigger',
      properties: z.object({
        placement: z.string(),
        trigger_source: z.string().optional(),
      }),
      destinations: ['first_party', 'ga4'],
    },
    share_created: {
      source: 'both',
      passive: false,
      valueRole: 'deliverable',
      properties: z
        .object({
          artifact_id: z.string().optional(),
          kind: z.string().optional(),
          white_label: z.boolean().optional(),
        })
        .passthrough(),
      destinations: ['first_party', 'ga4'],
    },
    share_opened: {
      source: 'both',
      passive: false,
      valueRole: 'engagement',
      properties: z
        .object({
          artifact_id: z.string(),
          is_peer: z.boolean(),
        })
        .passthrough(),
      destinations: ['first_party', 'ga4'],
    },
    peer_first_value: {
      source: 'both',
      passive: false,
      valueRole: 'first_value',
      properties: z
        .object({
          share_id: z.string(),
          is_peer: z.boolean(),
        })
        .passthrough(),
      destinations: ['first_party', 'ga4'],
    },
    workflow_next_step_clicked: {
      source: 'client',
      passive: false,
      valueRole: 'repeat_usage',
      properties: z
        .object({
          from_tool: z.string(),
          to_tool: z.string(),
          hub_slug: z.string().nullable().optional(),
          requires_pro: z.boolean().optional(),
        })
        .passthrough(),
      destinations: ['first_party', 'ga4'],
    },
  },
})

export type TrackingEventName = keyof typeof tracking.events

export const ALLOWED_TRACKING_EVENTS = new Set<string>(
  Object.keys(tracking.events),
)
