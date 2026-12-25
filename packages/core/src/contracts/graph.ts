import { z } from 'zod'

export const APP_GRAPH_SCHEMA = 'aisaas.app.graph/v1' as const

export const GraphNodeKindSchema = z.enum([
  'page',
  'action',
  'table',
  'tracking_event',
  'funnel',
  'entitlement',
  'model',
  'job',
  'ad_slot',
  'channel',
])
export type GraphNodeKind = z.infer<typeof GraphNodeKindSchema>

export const GraphEdgeKindSchema = z.enum([
  'page_calls',
  'reads',
  'writes',
  'emits',
  'feeds_funnel',
  'gated_by',
  'invokes_model',
  'triggers',
  'renders_ad',
  'distributes_to',
])
export type GraphEdgeKind = z.infer<typeof GraphEdgeKindSchema>

export const SourceLocationSchema = z.object({
  file: z.string().min(1),
  line: z.number().int().positive(),
})
export type SourceLocation = z.infer<typeof SourceLocationSchema>

export const GraphNodeSchema = z.object({
  id: z.string().min(1),
  kind: GraphNodeKindSchema,
  name: z.string().min(1),
  source: SourceLocationSchema,
  meta: z.record(z.unknown()).default({}),
})
export type GraphNode = z.infer<typeof GraphNodeSchema>

export const GraphEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  kind: GraphEdgeKindSchema,
  meta: z.record(z.unknown()).default({}),
})
export type GraphEdge = z.infer<typeof GraphEdgeSchema>

export const AppGraphSchema = z.object({
  schema: z.literal(APP_GRAPH_SCHEMA),
  project_id: z.string().min(1),
  commit_sha: z.string().optional(),
  graph_digest: z.string().min(1),
  nodes: z.array(GraphNodeSchema),
  edges: z.array(GraphEdgeSchema),
})
export type AppGraph = z.infer<typeof AppGraphSchema>

export const GraphChangeSeveritySchema = z.enum(['breaking', 'warning', 'info'])
export type GraphChangeSeverity = z.infer<typeof GraphChangeSeveritySchema>

export const GraphBreakingChangeSchema = z.object({
  severity: GraphChangeSeveritySchema,
  code: z.string(),
  node_id: z.string().optional(),
  message: z.string(),
  affected_node_ids: z.array(z.string()).default([]),
})
export type GraphBreakingChange = z.infer<typeof GraphBreakingChangeSchema>

export const GraphDiffSchema = z.object({
  base_digest: z.string(),
  head_digest: z.string(),
  added_nodes: z.array(GraphNodeSchema),
  removed_nodes: z.array(GraphNodeSchema),
  modified_nodes: z.array(z.object({ before: GraphNodeSchema, after: GraphNodeSchema })),
  added_edges: z.array(GraphEdgeSchema),
  removed_edges: z.array(GraphEdgeSchema),
  affected_node_ids: z.array(z.string()),
  findings: z.array(GraphBreakingChangeSchema),
  has_breaking: z.boolean(),
})
export type GraphDiff = z.infer<typeof GraphDiffSchema>
