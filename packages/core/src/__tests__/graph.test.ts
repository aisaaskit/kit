import { describe, expect, it } from 'vitest'
import {
  APP_GRAPH_SCHEMA,
  AppGraphManifest,
  buildAppGraph,
  diffAppGraphs,
  queryAppGraph,
} from '../index.js'

function createCompleteManifest(): AppGraphManifest {
  return {
    project_id: 'example-suite',
    commit_sha: 'abc1234',
    nodes: [
      {
        id: 'page:/',
        kind: 'page',
        name: '/',
        source: { file: 'web/src/pages/index.astro', line: 1 },
        meta: { is_entry: true, links_to: ['page:/games/hex'] },
      },
      {
        id: 'page:/r/[token]',
        kind: 'page',
        name: '/r/[token]',
        source: { file: 'web/src/pages/r/[token].astro', line: 1 },
        meta: { shared: true },
      },
      {
        id: 'page:/games/hex',
        kind: 'page',
        name: '/games/hex',
        source: { file: 'web/src/pages/games/hex.astro', line: 1 },
        meta: { category: 'game' },
      },
      {
        id: 'action:scanStore',
        kind: 'action',
        name: 'scanStore',
        source: { file: 'server/actions/scan.ts', line: 12 },
      },
      {
        id: 'table:scans',
        kind: 'table',
        name: 'scans',
        source: { file: 'database/schema.ts', line: 20 },
        meta: { columns: ['id', 'owner_key', 'report_json'] },
      },
      {
        id: 'tracking_event:scan_completed',
        kind: 'tracking_event',
        name: 'scan_completed',
        source: { file: 'shared/tracking.ts', line: 30 },
        meta: { passive: false },
      },
      {
        id: 'funnel:activation',
        kind: 'funnel',
        name: 'activation',
        source: { file: '.aisaas/profile.yaml', line: 15 },
      },
      {
        id: 'entitlement:storeScan',
        kind: 'entitlement',
        name: 'storeScan',
        source: { file: 'server/entitlements.ts', line: 8 },
      },
      {
        id: 'model:text-fast',
        kind: 'model',
        name: 'text-fast',
        source: { file: 'server/ai.ts', line: 5 },
      },
      {
        id: 'job:reconcileScans',
        kind: 'job',
        name: 'reconcileScans',
        source: { file: 'server/jobs/reconcile.ts', line: 10 },
      },
      {
        id: 'ad_slot:game_banner',
        kind: 'ad_slot',
        name: 'game_banner',
        source: { file: 'web/src/components/AdSlot.astro', line: 4 },
      },
      {
        id: 'channel:mcp',
        kind: 'channel',
        name: 'mcp',
        source: { file: 'aisaas.config.ts', line: 18 },
      },
    ],
    edges: [
      { from: 'page:/', to: 'action:scanStore', kind: 'page_calls' },
      { from: 'action:scanStore', to: 'table:scans', kind: 'writes' },
      { from: 'job:reconcileScans', to: 'table:scans', kind: 'reads' },
      { from: 'action:scanStore', to: 'tracking_event:scan_completed', kind: 'emits' },
      { from: 'tracking_event:scan_completed', to: 'funnel:activation', kind: 'feeds_funnel' },
      { from: 'action:scanStore', to: 'entitlement:storeScan', kind: 'gated_by' },
      { from: 'page:/r/[token]', to: 'entitlement:storeScan', kind: 'gated_by' },
      { from: 'action:scanStore', to: 'model:text-fast', kind: 'invokes_model' },
      { from: 'job:reconcileScans', to: 'action:scanStore', kind: 'triggers' },
      { from: 'page:/games/hex', to: 'ad_slot:game_banner', kind: 'renders_ad' },
      { from: 'action:scanStore', to: 'channel:mcp', kind: 'distributes_to' },
    ],
  }
}

describe('@aisaaskit/core: AppGraph compiler, query, and diff gates', () => {
  it('deterministically compiles all 10 node kinds & 10 edge kinds with stable SHA-256 digest', () => {
    const manifestA = createCompleteManifest()
    const manifestB: AppGraphManifest = {
      ...manifestA,
      commit_sha: 'def5678',
      nodes: [...manifestA.nodes].reverse(),
      edges: [...manifestA.edges].reverse(),
    }

    const graphA = buildAppGraph(manifestA)
    const graphB = buildAppGraph(manifestB)

    expect(graphA.schema).toBe(APP_GRAPH_SCHEMA)
    expect(graphA.graph_digest).toMatch(/^[0-9a-f]{64}$/)
    expect(graphA.graph_digest).toBe(graphB.graph_digest)
    expect(graphA.nodes).toEqual(graphB.nodes)
    expect(graphA.edges).toEqual(graphB.edges)

    // Sorted lexicographically
    const nodeIds = graphA.nodes.map((n) => n.id)
    expect(nodeIds).toEqual([...nodeIds].sort())
  })

  it('queries upstream, downstream, and both with depth control', () => {
    const graph = buildAppGraph(createCompleteManifest())

    const up1 = queryAppGraph(graph, 'table:scans', { direction: 'upstream', depth: 1 })
    expect(up1.upstream_ids).toEqual(['action:scanStore', 'job:reconcileScans'])
    expect(up1.downstream_ids).toEqual([])

    const up2 = queryAppGraph(graph, 'table:scans', { direction: 'upstream', depth: 2 })
    expect(up2.upstream_ids).toEqual(['action:scanStore', 'job:reconcileScans', 'page:/'])

    const down1 = queryAppGraph(graph, 'action:scanStore', { direction: 'downstream', depth: 1 })
    expect(down1.downstream_ids).toEqual([
      'channel:mcp',
      'entitlement:storeScan',
      'model:text-fast',
      'table:scans',
      'tracking_event:scan_completed',
    ])

    const both1 = queryAppGraph(graph, 'action:scanStore', { direction: 'both', depth: 1 })
    expect(both1.upstream_ids).toEqual(['job:reconcileScans', 'page:/'])
    expect(both1.downstream_ids).toContain('table:scans')
  })

  it('flags all 4 breaking gates and unreachable content island warning on diffAppGraphs', () => {
    const base = buildAppGraph(createCompleteManifest())

    // Build head violating all 5 gates at once:
    // 1. Delete tracking_event:scan_completed feeding funnel:activation
    // 2. Delete table:scans read/written by action:scanStore & job:reconcileScans
    // 3. Disconnect ad_slot:game_banner from page:/games/hex
    // 4. Remove entitlement:storeScan guard from page:/r/[token]
    // 5. Add unreachable game island page:/games/orphan
    const baseManifest = createCompleteManifest()
    const headManifest: AppGraphManifest = {
      project_id: baseManifest.project_id,
      nodes: [
        ...baseManifest.nodes.filter(
          (n) => n.id !== 'tracking_event:scan_completed' && n.id !== 'table:scans',
        ),
        {
          id: 'page:/games/orphan',
          kind: 'page',
          name: '/games/orphan',
          source: { file: 'web/src/pages/games/orphan.astro', line: 1 },
          meta: { category: 'game' },
        },
      ],
      edges: baseManifest.edges.filter(
        (e) =>
          e.from !== 'tracking_event:scan_completed' &&
          e.to !== 'tracking_event:scan_completed' &&
          e.to !== 'table:scans' &&
          !(e.from === 'page:/games/hex' && e.kind === 'renders_ad') &&
          !(e.from === 'page:/r/[token]' && e.kind === 'gated_by'),
      ),
    }

    const head = buildAppGraph(headManifest)
    const diff = diffAppGraphs(base, head)

    expect(diff.has_breaking).toBe(true)
    expect(diff.removed_nodes.map((n) => n.id)).toEqual([
      'table:scans',
      'tracking_event:scan_completed',
    ])
    expect(diff.added_nodes.map((n) => n.id)).toEqual(['page:/games/orphan'])

    // 1-hop reverse affected nodes include consumers of deleted table and funnel fed by deleted event
    expect(diff.affected_node_ids).toContain('action:scanStore')
    expect(diff.affected_node_ids).toContain('job:reconcileScans')
    expect(diff.affected_node_ids).toContain('funnel:activation')

    const codes = diff.findings.map((f) => `${f.severity}:${f.code}`)
    expect(codes).toContain('breaking:TRACKING_EVENT_FUNNEL_BROKEN')
    expect(codes).toContain('breaking:TABLE_DEPENDENCY_BROKEN')
    expect(codes).toContain('breaking:AD_SLOT_DISCONNECTED')
    expect(codes).toContain('breaking:ENTITLEMENT_GUARD_REMOVED')
    expect(codes).toContain('warning:UNREACHABLE_CONTENT_ISLAND')
  })

  it('passes cleanly with zero breaking findings on safe additive changes', () => {
    const base = buildAppGraph(createCompleteManifest())
    const nextManifest = createCompleteManifest()
    nextManifest.nodes.push({
      id: 'table:audit_logs',
      kind: 'table',
      name: 'audit_logs',
      source: { file: 'database/schema.ts', line: 60 },
    })
    const head = buildAppGraph(nextManifest)
    const diff = diffAppGraphs(base, head)

    expect(diff.has_breaking).toBe(false)
    expect(diff.findings).toEqual([])
  })
})
