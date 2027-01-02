import {
  GraphDiffSchema,
  type AppGraph,
  type GraphBreakingChange,
  type GraphDiff,
  type GraphEdge,
  type GraphNode,
} from '@aisaaskit/contracts'

export function queryAppGraph(graph: AppGraph, nodeId: string) {
  const node = graph.nodes.find((n) => n.id === nodeId)
  if (!node) return null

  const incomingEdges = graph.edges.filter((e) => e.to === nodeId)
  const outgoingEdges = graph.edges.filter((e) => e.from === nodeId)
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]))

  const affected = new Set<string>()
  for (const e of incomingEdges) affected.add(e.from)
  for (const e of outgoingEdges) affected.add(e.to)

  return {
    node,
    incoming: incomingEdges.map((e) => ({ edge: e, node: nodeById.get(e.from) ?? null })),
    outgoing: outgoingEdges.map((e) => ({ edge: e, node: nodeById.get(e.to) ?? null })),
    affected_node_ids: Array.from(affected).sort(),
  }
}

export function diffAppGraphs(base: AppGraph, head: AppGraph): GraphDiff {
  const baseNodes = new Map(base.nodes.map((n) => [n.id, n]))
  const headNodes = new Map(head.nodes.map((n) => [n.id, n]))

  const addedNodes: GraphNode[] = []
  const removedNodes: GraphNode[] = []
  const modifiedNodes: Array<{ before: GraphNode; after: GraphNode }> = []

  for (const [id, n] of headNodes.entries()) {
    const prev = baseNodes.get(id)
    if (!prev) {
      addedNodes.push(n)
    } else if (JSON.stringify(prev.meta) !== JSON.stringify(n.meta) || prev.name !== n.name) {
      modifiedNodes.push({ before: prev, after: n })
    }
  }
  for (const [id, n] of baseNodes.entries()) {
    if (!headNodes.has(id)) {
      removedNodes.push(n)
    }
  }

  const edgeKey = (e: GraphEdge) => `${e.from}|${e.kind}|${e.to}`
  const baseEdges = new Map(base.edges.map((e) => [edgeKey(e), e]))
  const headEdges = new Map(head.edges.map((e) => [edgeKey(e), e]))

  const addedEdges: GraphEdge[] = []
  const removedEdges: GraphEdge[] = []
  for (const [k, e] of headEdges.entries()) {
    if (!baseEdges.has(k)) addedEdges.push(e)
  }
  for (const [k, e] of baseEdges.entries()) {
    if (!headEdges.has(k)) removedEdges.push(e)
  }

  const findings: GraphBreakingChange[] = []
  const affectedSet = new Set<string>()

  const markAffected = (id: string) => {
    affectedSet.add(id)
    for (const e of base.edges) {
      if (e.from === id) affectedSet.add(e.to)
      if (e.to === id) affectedSet.add(e.from)
    }
    for (const e of head.edges) {
      if (e.from === id) affectedSet.add(e.to)
      if (e.to === id) affectedSet.add(e.from)
    }
  }

  for (const n of addedNodes) markAffected(n.id)
  for (const n of removedNodes) markAffected(n.id)
  for (const m of modifiedNodes) markAffected(m.after.id)

  // Detect breaking AppGraph contract changes
  for (const removed of removedNodes) {
    if (removed.kind === 'tracking_event') {
      const fedFunnels = base.edges
        .filter((e) => e.from === removed.id && e.kind === 'feeds_funnel')
        .map((e) => e.to)
      const emitters = base.edges
        .filter((e) => e.to === removed.id && e.kind === 'emits')
        .map((e) => e.from)

      if (fedFunnels.length > 0) {
        const affected = Array.from(new Set([removed.id, ...fedFunnels, ...emitters])).sort()
        affected.forEach((id) => affectedSet.add(id))
        findings.push({
          severity: 'breaking',
          code: 'FUNNEL_TRACKING_EVENT_REMOVED',
          node_id: removed.id,
          message: `Tracking event "${removed.name}" referenced by funnel(s) [${fedFunnels.join(', ')}] was removed.`,
          affected_node_ids: affected,
        })
      } else {
        findings.push({
          severity: 'warning',
          code: 'TRACKING_EVENT_REMOVED',
          node_id: removed.id,
          message: `Tracking event "${removed.name}" was removed.`,
          affected_node_ids: Array.from(new Set([removed.id, ...emitters])).sort(),
        })
      }
    } else if (removed.kind === 'table') {
      const users = base.edges
        .filter((e) => e.to === removed.id && (e.kind === 'reads' || e.kind === 'writes'))
        .map((e) => e.from)
      const affected = Array.from(new Set([removed.id, ...users])).sort()
      affected.forEach((id) => affectedSet.add(id))
      findings.push({
        severity: 'breaking',
        code: 'REFERENCED_TABLE_REMOVED',
        node_id: removed.id,
        message: `Database table "${removed.name}" was removed (previously used by ${users.length} action/job node(s)).`,
        affected_node_ids: affected,
      })
    } else if (removed.kind === 'action') {
      const callers = base.edges
        .filter((e) => e.to === removed.id && e.kind === 'page_calls')
        .map((e) => e.from)
      if (callers.length > 0) {
        const affected = Array.from(new Set([removed.id, ...callers])).sort()
        affected.forEach((id) => affectedSet.add(id))
        findings.push({
          severity: 'breaking',
          code: 'REFERENCED_ACTION_REMOVED',
          node_id: removed.id,
          message: `Action "${removed.name}" called by page(s) [${callers.join(', ')}] was removed.`,
          affected_node_ids: affected,
        })
      }
    } else if (removed.kind === 'entitlement') {
      const gated = base.edges
        .filter((e) => e.to === removed.id && e.kind === 'gated_by')
        .map((e) => e.from)
      const affected = Array.from(new Set([removed.id, ...gated])).sort()
      affected.forEach((id) => affectedSet.add(id))
      findings.push({
        severity: 'breaking',
        code: 'ENTITLEMENT_GUARD_REMOVED',
        node_id: removed.id,
        message: `Entitlement guard "${removed.name}" protecting [${gated.join(', ')}] was removed.`,
        affected_node_ids: affected,
      })
    } else if (removed.kind === 'ad_slot') {
      const pages = base.edges
        .filter((e) => e.to === removed.id && e.kind === 'renders_ad')
        .map((e) => e.from)
      if (pages.length > 0) {
        const affected = Array.from(new Set([removed.id, ...pages])).sort()
        affected.forEach((id) => affectedSet.add(id))
        findings.push({
          severity: 'breaking',
          code: 'AD_SLOT_LINK_BROKEN',
          node_id: removed.id,
          message: `Ad slot "${removed.name}" referenced by page(s) [${pages.join(', ')}] was removed.`,
          affected_node_ids: affected,
        })
      }
    }
  }

  // Also check removed gated_by or feeds_funnel edges even when node still exists
  for (const edge of removedEdges) {
    if (edge.kind === 'gated_by' && headNodes.has(edge.from)) {
      affectedSet.add(edge.from)
      affectedSet.add(edge.to)
      findings.push({
        severity: 'breaking',
        code: 'ENTITLEMENT_GUARD_REMOVED',
        node_id: edge.from,
        message: `Entitlement gate "${edge.to}" was removed from "${edge.from}".`,
        affected_node_ids: [edge.from, edge.to].sort(),
      })
    } else if (edge.kind === 'feeds_funnel' && headNodes.has(edge.to) && !removedNodes.some((n) => n.id === edge.from)) {
      affectedSet.add(edge.from)
      affectedSet.add(edge.to)
      findings.push({
        severity: 'breaking',
        code: 'FUNNEL_EDGE_BROKEN',
        node_id: edge.from,
        message: `Funnel link "${edge.from}" -> "${edge.to}" was severed.`,
        affected_node_ids: [edge.from, edge.to].sort(),
      })
    }
  }

  const hasBreaking = findings.some((f) => f.severity === 'breaking')

  return GraphDiffSchema.parse({
    base_digest: base.graph_digest,
    head_digest: head.graph_digest,
    added_nodes: addedNodes.sort((a, b) => a.id.localeCompare(b.id)),
    removed_nodes: removedNodes.sort((a, b) => a.id.localeCompare(b.id)),
    modified_nodes: modifiedNodes.sort((a, b) => a.after.id.localeCompare(b.after.id)),
    added_edges: addedEdges,
    removed_edges: removedEdges,
    affected_node_ids: Array.from(affectedSet).sort(),
    findings,
    has_breaking: hasBreaking,
  })
}

