import {
  APP_GRAPH_SCHEMA,
  AppGraph,
  AppGraphSchema,
  GraphBreakingChange,
  GraphDiff,
  GraphDiffSchema,
  GraphEdge,
  GraphEdgeKind,
  GraphEdgeSchema,
  GraphNode,
  GraphNodeKind,
  GraphNodeSchema,
  SourceLocation,
} from './contracts/graph.js'
import { AisaasError } from './errors.js'
import { canonicalJson, sha256Hex } from './sha256.js'

export interface AppGraphManifestNode {
  id: string
  kind: GraphNodeKind
  name: string
  source: SourceLocation
  meta?: Record<string, unknown>
}

export interface AppGraphManifestEdge {
  from: string
  to: string
  kind: GraphEdgeKind
  meta?: Record<string, unknown>
}

export interface AppGraphManifest {
  project_id: string
  commit_sha?: string
  nodes: AppGraphManifestNode[]
  edges: AppGraphManifestEdge[]
}

export interface GraphQueryOptions {
  direction?: 'upstream' | 'downstream' | 'both'
  depth?: number
}

export interface GraphQueryResult {
  root: GraphNode | null
  nodes: GraphNode[]
  edges: GraphEdge[]
  upstream_ids: string[]
  downstream_ids: string[]
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function edgeKey(edge: Pick<GraphEdge, 'from' | 'kind' | 'to'>): string {
  return `${edge.from}\0${edge.kind}\0${edge.to}`
}

function compareEdges(a: GraphEdge, b: GraphEdge): number {
  return (
    compareStrings(a.from, b.from) ||
    compareStrings(a.kind, b.kind) ||
    compareStrings(a.to, b.to)
  )
}

function normalizeNodeIdentity(node: GraphNode) {
  return {
    id: node.id,
    kind: node.kind,
    name: node.name,
    source: { file: node.source.file },
    meta: node.meta,
  }
}

const MAX_AFFECTED_REVERSE_BFS_DEPTH = 16

function isEntryBoundaryNode(node: GraphNode | undefined): boolean {
  if (!node) return false
  const kind = node.kind as string
  return (
    kind === 'page' ||
    kind === 'job' ||
    kind === 'webhook' ||
    node.meta.kind === 'webhook' ||
    node.meta.entry === 'webhook' ||
    node.id.startsWith('webhook:')
  )
}

function getAuthRank(auth: unknown): number {
  if (auth === 'admin') return 2
  if (auth === 'required') return 1
  return 0
}

export function buildAppGraph(manifest: AppGraphManifest): AppGraph {
  if (!manifest.project_id || manifest.project_id.trim().length === 0) {
    throw new AisaasError('GRAPH_INVALID', 'AppGraphManifest.project_id is required')
  }

  const nodeMap = new Map<string, GraphNode>()
  for (const rawNode of manifest.nodes) {
    const parsed = GraphNodeSchema.parse({
      ...rawNode,
      meta: rawNode.meta ?? {},
    })
    const existing = nodeMap.get(parsed.id)
    if (existing) {
      if (
        canonicalJson(normalizeNodeIdentity(existing)) !==
        canonicalJson(normalizeNodeIdentity(parsed))
      ) {
        throw new AisaasError(
          'GRAPH_INVALID',
          `Duplicate node ID "${parsed.id}" with conflicting definition`,
          { details: { nodeId: parsed.id } },
        )
      }
      continue
    }
    nodeMap.set(parsed.id, parsed)
  }

  const edgeMap = new Map<string, GraphEdge>()
  for (const rawEdge of manifest.edges) {
    const parsed = GraphEdgeSchema.parse({
      ...rawEdge,
      meta: rawEdge.meta ?? {},
    })
    if (!nodeMap.has(parsed.from)) {
      throw new AisaasError(
        'GRAPH_INVALID',
        `Edge "${parsed.from} --${parsed.kind}--> ${parsed.to}" references missing source node "${parsed.from}"`,
      )
    }
    if (!nodeMap.has(parsed.to)) {
      throw new AisaasError(
        'GRAPH_INVALID',
        `Edge "${parsed.from} --${parsed.kind}--> ${parsed.to}" references missing target node "${parsed.to}"`,
      )
    }
    const key = edgeKey(parsed)
    const existingEdge = edgeMap.get(key)
    if (existingEdge) {
      if (canonicalJson(existingEdge) !== canonicalJson(parsed)) {
        throw new AisaasError(
          'GRAPH_INVALID',
          `Duplicate edge "${parsed.from} --${parsed.kind}--> ${parsed.to}" with conflicting definition`,
          { details: { from: parsed.from, kind: parsed.kind, to: parsed.to } },
        )
      }
      continue
    }
    edgeMap.set(key, parsed)
  }

  const nodes = [...nodeMap.values()].sort((a, b) => compareStrings(a.id, b.id))
  const edges = [...edgeMap.values()].sort(compareEdges)

  const graph_digest = sha256Hex(
    canonicalJson({
      schema: APP_GRAPH_SCHEMA,
      project_id: manifest.project_id,
      nodes: nodes.map(normalizeNodeIdentity),
      edges,
    }),
  )

  return AppGraphSchema.parse({
    schema: APP_GRAPH_SCHEMA,
    project_id: manifest.project_id,
    ...(manifest.commit_sha !== undefined ? { commit_sha: manifest.commit_sha } : {}),
    graph_digest,
    nodes,
    edges,
  })
}

export function queryAppGraph(
  graph: AppGraph,
  nodeId: string,
  options: GraphQueryOptions = {},
): GraphQueryResult {
  const direction = options.direction ?? 'both'
  if (
    options.depth !== undefined &&
    options.depth !== Number.POSITIVE_INFINITY &&
    (!Number.isInteger(options.depth) || options.depth < 0)
  ) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `queryAppGraph depth must be a non-negative integer or Infinity (got ${String(options.depth)})`,
    )
  }
  const maxDepth = options.depth ?? Number.POSITIVE_INFINITY

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]))
  const root = nodeById.get(nodeId) ?? null
  if (!root) {
    return {
      root: null,
      nodes: [],
      edges: [],
      upstream_ids: [],
      downstream_ids: [],
    }
  }

  const outgoing = new Map<string, GraphEdge[]>()
  const incoming = new Map<string, GraphEdge[]>()
  for (const edge of graph.edges) {
    const outList = outgoing.get(edge.from) ?? []
    outList.push(edge)
    outgoing.set(edge.from, outList)

    const inList = incoming.get(edge.to) ?? []
    inList.push(edge)
    incoming.set(edge.to, inList)
  }

  const upstreamIds = new Set<string>()
  const downstreamIds = new Set<string>()
  const visitedNodes = new Set<string>([nodeId])
  const collectedEdges = new Map<string, GraphEdge>()

  if (direction === 'upstream' || direction === 'both') {
    const queue: Array<{ id: string; depth: number }> = [{ id: nodeId, depth: 0 }]
    const seen = new Set<string>([nodeId])
    while (queue.length > 0) {
      const curr = queue.shift()!
      if (curr.depth >= maxDepth) continue
      for (const edge of incoming.get(curr.id) ?? []) {
        collectedEdges.set(edgeKey(edge), edge)
        visitedNodes.add(edge.from)
        if (edge.from !== nodeId) {
          upstreamIds.add(edge.from)
        }
        if (!seen.has(edge.from)) {
          seen.add(edge.from)
          queue.push({ id: edge.from, depth: curr.depth + 1 })
        }
      }
    }
  }

  if (direction === 'downstream' || direction === 'both') {
    const queue: Array<{ id: string; depth: number }> = [{ id: nodeId, depth: 0 }]
    const seen = new Set<string>([nodeId])
    while (queue.length > 0) {
      const curr = queue.shift()!
      if (curr.depth >= maxDepth) continue
      for (const edge of outgoing.get(curr.id) ?? []) {
        collectedEdges.set(edgeKey(edge), edge)
        visitedNodes.add(edge.to)
        if (edge.to !== nodeId) {
          downstreamIds.add(edge.to)
        }
        if (!seen.has(edge.to)) {
          seen.add(edge.to)
          queue.push({ id: edge.to, depth: curr.depth + 1 })
        }
      }
    }
  }

  const nodes = [...visitedNodes]
    .map((id) => nodeById.get(id)!)
    .filter(Boolean)
    .sort((a, b) => compareStrings(a.id, b.id))

  const edges = [...collectedEdges.values()].sort(compareEdges)

  return {
    root,
    nodes,
    edges,
    upstream_ids: [...upstreamIds].sort(compareStrings),
    downstream_ids: [...downstreamIds].sort(compareStrings),
  }
}

export function diffAppGraphs(base: AppGraph, head: AppGraph): GraphDiff {
  const baseNodes = new Map(base.nodes.map((n) => [n.id, n]))
  const headNodes = new Map(head.nodes.map((n) => [n.id, n]))

  const baseEdges = new Map(base.edges.map((e) => [edgeKey(e), e]))
  const headEdges = new Map(head.edges.map((e) => [edgeKey(e), e]))

  const added_nodes: GraphNode[] = []
  const removed_nodes: GraphNode[] = []
  const modified_nodes: Array<{ before: GraphNode; after: GraphNode }> = []

  for (const [id, node] of headNodes) {
    const prev = baseNodes.get(id)
    if (!prev) {
      added_nodes.push(node)
    } else if (
      canonicalJson(normalizeNodeIdentity(prev)) !== canonicalJson(normalizeNodeIdentity(node))
    ) {
      modified_nodes.push({ before: prev, after: node })
    }
  }
  for (const [id, node] of baseNodes) {
    if (!headNodes.has(id)) {
      removed_nodes.push(node)
    }
  }

  const added_edges: GraphEdge[] = []
  const removed_edges: GraphEdge[] = []
  const modified_edges: Array<{ before: GraphEdge; after: GraphEdge }> = []
  for (const [key, edge] of headEdges) {
    const prevEdge = baseEdges.get(key)
    if (!prevEdge) {
      added_edges.push(edge)
    } else if (canonicalJson(prevEdge.meta) !== canonicalJson(edge.meta)) {
      modified_edges.push({ before: prevEdge, after: edge })
    }
  }
  for (const [key, edge] of baseEdges) {
    if (!headEdges.has(key)) {
      removed_edges.push(edge)
    }
  }

  added_nodes.sort((a, b) => compareStrings(a.id, b.id))
  removed_nodes.sort((a, b) => compareStrings(a.id, b.id))
  modified_nodes.sort((a, b) => compareStrings(a.after.id, b.after.id))
  added_edges.sort(compareEdges)
  removed_edges.sort(compareEdges)

  // Compute bounded reverse BFS affected_node_ids up to page/job/webhook entry nodes,
  // plus forward dependent funnel/channel nodes, excluding nodes deleted in head.
  const directlyChanged = new Set<string>()
  for (const n of added_nodes) directlyChanged.add(n.id)
  for (const n of removed_nodes) directlyChanged.add(n.id)
  for (const m of modified_nodes) directlyChanged.add(m.after.id)
  for (const e of added_edges) {
    directlyChanged.add(e.from)
    directlyChanged.add(e.to)
  }
  for (const e of removed_edges) {
    directlyChanged.add(e.from)
    directlyChanged.add(e.to)
  }
  for (const m of modified_edges) {
    directlyChanged.add(m.after.from)
    directlyChanged.add(m.after.to)
  }

  const affected = new Set<string>(directlyChanged)
  const allEdges = [...base.edges, ...head.edges]
  const incomingByTarget = new Map<string, GraphEdge[]>()
  for (const edge of allEdges) {
    const list = incomingByTarget.get(edge.to) ?? []
    list.push(edge)
    incomingByTarget.set(edge.to, list)

    // Forward dependency for funnel & channel edges (tracking_event -> funnel, page/action -> channel)
    if (
      (edge.kind === 'feeds_funnel' || edge.kind === 'distributes_to') &&
      directlyChanged.has(edge.from)
    ) {
      affected.add(edge.to)
    }
  }

  const bfsQueue: Array<{ id: string; depth: number }> = [...directlyChanged].map((id) => ({
    id,
    depth: 0,
  }))
  const bfsDepthByNode = new Map<string, number>()
  for (const id of directlyChanged) {
    bfsDepthByNode.set(id, 0)
  }

  while (bfsQueue.length > 0) {
    const curr = bfsQueue.shift()!
    if (curr.depth >= MAX_AFFECTED_REVERSE_BFS_DEPTH) continue
    const currNode = headNodes.get(curr.id) ?? baseNodes.get(curr.id)
    if (curr.depth > 0 && isEntryBoundaryNode(currNode)) {
      continue
    }
    for (const edge of incomingByTarget.get(curr.id) ?? []) {
      const nextId = edge.from
      affected.add(nextId)
      const nextDepth = curr.depth + 1
      const prevDepth = bfsDepthByNode.get(nextId)
      if (prevDepth === undefined || nextDepth < prevDepth) {
        bfsDepthByNode.set(nextId, nextDepth)
        bfsQueue.push({ id: nextId, depth: nextDepth })
      }
    }
  }

  const findings: GraphBreakingChange[] = []

  // Gate 1: Deleting a tracking_event fed into a funnel (or breaking its feeds_funnel edge)
  for (const removed of removed_nodes) {
    if (removed.kind === 'tracking_event') {
      const impactedFunnels = base.edges
        .filter((e) => e.kind === 'feeds_funnel' && e.from === removed.id)
        .map((e) => e.to)
        .filter((funnelId) => headNodes.has(funnelId))
        .sort(compareStrings)
      if (impactedFunnels.length > 0) {
        findings.push({
          severity: 'breaking',
          code: 'TRACKING_EVENT_FUNNEL_BROKEN',
          node_id: removed.id,
          message: `Removed tracking_event "${removed.id}" that feeds active funnel(s): ${impactedFunnels.join(', ')}`,
          affected_node_ids: impactedFunnels,
        })
      }
    }
  }
  for (const edge of removed_edges) {
    if (edge.kind === 'feeds_funnel' && headNodes.has(edge.from) && headNodes.has(edge.to)) {
      findings.push({
        severity: 'breaking',
        code: 'TRACKING_EVENT_FUNNEL_BROKEN',
        node_id: edge.from,
        message: `Disconnected tracking_event "${edge.from}" from active funnel "${edge.to}"`,
        affected_node_ids: [edge.to],
      })
    }
  }

  // Gate 2: Deleting a table read/written by an action or job (or destructive table column removal)
  for (const removed of removed_nodes) {
    if (removed.kind === 'table') {
      const consumers = [
        ...new Set(
          base.edges
            .filter(
              (e) =>
                (e.kind === 'reads' || e.kind === 'writes') &&
                e.to === removed.id &&
                headNodes.has(e.from) &&
                (baseNodes.get(e.from)?.kind === 'action' || baseNodes.get(e.from)?.kind === 'job'),
            )
            .map((e) => e.from),
        ),
      ].sort(compareStrings)
      if (consumers.length > 0) {
        findings.push({
          severity: 'breaking',
          code: 'TABLE_DEPENDENCY_BROKEN',
          node_id: removed.id,
          message: `Removed table "${removed.id}" referenced by action/job(s): ${consumers.join(', ')}`,
          affected_node_ids: consumers,
        })
      }
    }
  }
  for (const mod of modified_nodes) {
    if (mod.after.kind === 'table') {
      const beforeCols = Array.isArray(mod.before.meta.columns)
        ? (mod.before.meta.columns as string[])
        : []
      const afterCols = new Set(
        Array.isArray(mod.after.meta.columns) ? (mod.after.meta.columns as string[]) : [],
      )
      const droppedCols = beforeCols.filter((c) => !afterCols.has(c))
      if (droppedCols.length > 0 || mod.after.meta.breaking === true) {
        const consumers = [
          ...new Set(
            head.edges
              .filter(
                (e) =>
                  (e.kind === 'reads' || e.kind === 'writes') &&
                  e.to === mod.after.id &&
                  (headNodes.get(e.from)?.kind === 'action' ||
                    headNodes.get(e.from)?.kind === 'job'),
              )
              .map((e) => e.from),
          ),
        ].sort(compareStrings)
        if (consumers.length > 0) {
          findings.push({
            severity: 'breaking',
            code: 'TABLE_DEPENDENCY_BROKEN',
            node_id: mod.after.id,
            message: `Breaking schema change on table "${mod.after.id}"${droppedCols.length > 0 ? ` (dropped columns: ${droppedCols.join(', ')})` : ''} impacting: ${consumers.join(', ')}`,
            affected_node_ids: consumers,
          })
        }
      }
    }
  }

  // Gate 3: Disconnecting ad_slot from page
  const pagesWithRemovedAd = new Map<string, string[]>()
  for (const edge of removed_edges) {
    if (edge.kind === 'renders_ad' && headNodes.has(edge.from)) {
      const pageNode = headNodes.get(edge.from)!
      if (pageNode.meta.ads_disabled === true || pageNode.meta.kids_safe === true) {
        continue
      }
      const list = pagesWithRemovedAd.get(edge.from) ?? []
      list.push(edge.to)
      pagesWithRemovedAd.set(edge.from, list)
    }
  }
  for (const [pageId, removedSlots] of pagesWithRemovedAd) {
    const remainingSlots = head.edges.filter((e) => e.kind === 'renders_ad' && e.from === pageId)
    if (remainingSlots.length === 0) {
      findings.push({
        severity: 'breaking',
        code: 'AD_SLOT_DISCONNECTED',
        node_id: pageId,
        message: `Page "${pageId}" lost all ad_slot connections (removed: ${removedSlots.sort(compareStrings).join(', ')})`,
        affected_node_ids: [pageId, ...removedSlots.sort(compareStrings)],
      })
    }
  }

  // Gate 4: Removing entitlement guard(s) (partial or full) from a shared/gated page or action
  const removedGuardsByNode = new Map<string, Set<string>>()
  for (const edge of removed_edges) {
    if (edge.kind === 'gated_by' && headNodes.has(edge.from)) {
      const guardedNode = headNodes.get(edge.from)!
      if (guardedNode.kind === 'page' || guardedNode.kind === 'action') {
        const guards = removedGuardsByNode.get(edge.from) ?? new Set<string>()
        guards.add(edge.to)
        removedGuardsByNode.set(edge.from, guards)
      }
    }
  }
  for (const [guardedNodeId, removedGuardSet] of removedGuardsByNode) {
    const guardedNode = headNodes.get(guardedNodeId)!
    const removedGuards = [...removedGuardSet].sort(compareStrings)
    const addedGuards = added_edges.filter(
      (e) => e.kind === 'gated_by' && e.from === guardedNodeId,
    )
    if (addedGuards.length < removedGuards.length) {
      findings.push({
        severity: 'breaking',
        code: 'ENTITLEMENT_GUARD_REMOVED',
        node_id: guardedNodeId,
        message: `Removed entitlement guard(s) "${removedGuards.join(', ')}" from ${guardedNode.kind} "${guardedNodeId}" without replacement`,
        affected_node_ids: [guardedNodeId, ...removedGuards],
      })
    }
  }
  for (const mod of modified_nodes) {
    if (mod.after.kind === 'action' || mod.after.kind === 'page') {
      const beforeRank = getAuthRank(mod.before.meta.auth)
      const afterRank = getAuthRank(mod.after.meta.auth)
      if (afterRank < beforeRank) {
        const fromAuth = String(mod.before.meta.auth)
        const toAuth = String(mod.after.meta.auth ?? 'public')
        findings.push({
          severity: 'breaking',
          code: 'ENTITLEMENT_GUARD_REMOVED',
          node_id: mod.after.id,
          message: `Downgraded auth guard on ${mod.after.kind} "${mod.after.id}" from "${fromAuth}" to "${toAuth}"`,
          affected_node_ids: [mod.after.id],
        })
      }
    }
  }

  // Gate 5: Unreachable game/content island warning (only newly introduced islands: headIslands \ baseIslands)
  const baseIslandNodeIds = new Set(
    detectUnreachableIslands(base)
      .map((f) => f.node_id)
      .filter((id): id is string => typeof id === 'string'),
  )
  const islandFindings = detectUnreachableIslands(head).filter(
    (f) => !f.node_id || !baseIslandNodeIds.has(f.node_id),
  )
  findings.push(...islandFindings)

  // Deduplicate findings deterministically
  const dedupedFindings: GraphBreakingChange[] = []
  const seenFindingKeys = new Set<string>()
  for (const finding of findings) {
    const fKey = `${finding.severity}\0${finding.code}\0${finding.node_id ?? ''}\0${finding.message}`
    if (!seenFindingKeys.has(fKey)) {
      seenFindingKeys.add(fKey)
      dedupedFindings.push(finding)
    }
  }

  const has_breaking = dedupedFindings.some((f) => f.severity === 'breaking')
  const survivingAffected = [...affected]
    .filter((id) => headNodes.has(id))
    .sort(compareStrings)

  return GraphDiffSchema.parse({
    base_digest: base.graph_digest,
    head_digest: head.graph_digest,
    added_nodes,
    removed_nodes,
    modified_nodes,
    added_edges,
    removed_edges,
    affected_node_ids: survivingAffected,
    findings: dedupedFindings,
    has_breaking,
  })
}

function detectUnreachableIslands(graph: AppGraph): GraphBreakingChange[] {
  const pages = graph.nodes.filter((n) => n.kind === 'page')
  const checkablePages = pages.filter(
    (p) =>
      p.meta.category === 'game' ||
      p.meta.category === 'content' ||
      p.meta.island_check === true,
  )
  if (checkablePages.length === 0) return []

  const pageIds = new Set(pages.map((p) => p.id))
  const entryPages = pages.filter(
    (p) => p.meta.is_entry === true || p.name === '/' || p.id === 'page:/',
  )

  const adjacency = new Map<string, string[]>()
  for (const page of pages) {
    const rawLinks = page.meta.links_to
    if (Array.isArray(rawLinks)) {
      adjacency.set(
        page.id,
        rawLinks.filter((target): target is string => typeof target === 'string' && pageIds.has(target)),
      )
    }
  }

  const reachable = new Set<string>()
  const queue = entryPages.map((p) => p.id)
  for (const id of queue) reachable.add(id)

  while (queue.length > 0) {
    const curr = queue.shift()!
    for (const next of adjacency.get(curr) ?? []) {
      if (!reachable.has(next)) {
        reachable.add(next)
        queue.push(next)
      }
    }
  }

  const warnings: GraphBreakingChange[] = []
  for (const page of checkablePages) {
    if (entryPages.some((e) => e.id === page.id)) continue
    if (!reachable.has(page.id)) {
      warnings.push({
        severity: 'warning',
        code: 'UNREACHABLE_CONTENT_ISLAND',
        node_id: page.id,
        message: `Page "${page.id}" (${String(page.meta.category ?? 'content')}) is an unreachable island from entry pages`,
        affected_node_ids: [page.id],
      })
    }
  }

  return warnings
}
