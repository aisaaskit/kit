import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AisaasError,
  assertNoPlaintextSecrets,
  buildAppGraph,
  compileTrackingArtifacts,
  defineConfig,
  defineTracking,
  diffAppGraphs,
  scanPlaintextSecrets,
  type AppGraphManifest,
} from '../index.js'

describe('Batch 1: @aisaaskit/core config hardening', () => {
  it('supports paddle, stripe, polar, creem, and none in billing.provider', () => {
    for (const provider of ['paddle', 'stripe', 'polar', 'creem', 'none'] as const) {
      const cfg = defineConfig({
        project_id: `billing-${provider}`,
        layout: 'tool-first',
        envs: { local: { domain: 'localhost:4321' } },
        billing: {
          provider,
          ...(provider !== 'none' ? { secretRef: 'env:BILLING_SECRET' } : {}),
        },
      })
      expect(cfg.billing?.provider).toBe(provider)
    }
  })

  it('prevents inSensitiveKey from infecting benign *Header/*EnvKey/*Name keys and detects GOCSPX-/re_/e2b_/pdl_', () => {
    // Benign meta keys both standalone and nested inside sensitive parent objects
    expect(() =>
      scanPlaintextSecrets({
        apiKeyHeader: 'X-Api-Key',
        secretEnvKey: 'STRIPE_SECRET_KEY',
        authTokenName: 'MCP_SECRET_NOTION',
        authSecret: {
          header: 'X-Webhook-Secret',
          secretHeader: 'X-Custom-Secret',
          envKey: 'WEBHOOK_SECRET',
          secret_env_key: 'WEBHOOK_SECRET_V2',
          name: 'primary-webhook',
          secretName: 'MCP_SECRET_GITHUB',
        },
      }),
    ).not.toThrow()

    // Non-benign child under sensitive parent MUST still throw
    expect(() =>
      assertNoPlaintextSecrets({
        authSecret: {
          header: 'X-Webhook-Secret',
          fallbackValue: 'raw-unreferenced-secret',
        },
      }),
    ).toThrow(AisaasError)

    // Real secret value placed inside a benign *Name/*Header key MUST still be caught by value patterns
    const secretSamples = [
      'GOCSPX-1234567890abcdefABCDEF',
      're_1234567890abcdefABCDEF',
      'e2b_53ae129d8a1234567890',
      'pdl_apikey_1234567890abcdef',
    ]
    for (const sample of secretSamples) {
      expect(() => assertNoPlaintextSecrets({ note: sample }), sample).toThrow(AisaasError)
      expect(() => assertNoPlaintextSecrets({ secretName: sample }), `benign key ${sample}`).toThrow(
        AisaasError,
      )
    }
  })
})

describe('Batch 1: AppGraph digest, edge.meta diff, reverse BFS, Gate 4 authRank, Gate 5 new islands', () => {
  it('excludes source.line from graph_digest and modified_nodes while keeping source metadata', () => {
    const baseManifest: AppGraphManifest = {
      project_id: 'line-shift-app',
      nodes: [
        {
          id: 'page:/',
          kind: 'page',
          name: '/',
          source: { file: 'web/src/pages/index.astro', line: 10 },
          meta: { is_entry: true },
        },
        {
          id: 'action:run',
          kind: 'action',
          name: 'run',
          source: { file: 'server/actions/run.ts', line: 20 },
          meta: { auth: 'required' },
        },
      ],
      edges: [{ from: 'page:/', to: 'action:run', kind: 'page_calls' }],
    }

    const shiftedManifest: AppGraphManifest = {
      project_id: 'line-shift-app',
      nodes: [
        {
          id: 'page:/',
          kind: 'page',
          name: '/',
          source: { file: 'web/src/pages/index.astro', line: 45 },
          meta: { is_entry: true },
        },
        {
          id: 'action:run',
          kind: 'action',
          name: 'run',
          source: { file: 'server/actions/run.ts', line: 99 },
          meta: { auth: 'required' },
        },
      ],
      edges: [{ from: 'page:/', to: 'action:run', kind: 'page_calls' }],
    }

    const base = buildAppGraph(baseManifest)
    const head = buildAppGraph(shiftedManifest)

    expect(head.nodes.find((n) => n.id === 'action:run')?.source.line).toBe(99)
    expect(head.graph_digest).toBe(base.graph_digest)

    const diff = diffAppGraphs(base, head)
    expect(diff.modified_nodes).toEqual([])
    expect(diff.affected_node_ids).toEqual([])
  })

  it('detects edge.meta changes, runs bounded reverse BFS up to page/job/webhook entries, and filters deleted nodes', () => {
    const base = buildAppGraph({
      project_id: 'bfs-app',
      nodes: [
        { id: 'page:/', kind: 'page', name: '/', source: { file: 'index.astro', line: 1 } },
        { id: 'job:nightly', kind: 'job', name: 'nightly', source: { file: 'cron.ts', line: 1 } },
        {
          id: 'action:webhookStripe',
          kind: 'action',
          name: 'webhookStripe',
          source: { file: 'wh.ts', line: 1 },
          meta: { kind: 'webhook' },
        },
        { id: 'action:top', kind: 'action', name: 'top', source: { file: 'top.ts', line: 1 } },
        { id: 'action:leaf', kind: 'action', name: 'leaf', source: { file: 'leaf.ts', line: 1 } },
        { id: 'table:items', kind: 'table', name: 'items', source: { file: 'db.ts', line: 1 } },
        {
          id: 'action:retired',
          kind: 'action',
          name: 'retired',
          source: { file: 'old.ts', line: 1 },
        },
        { id: 'table:old_tbl', kind: 'table', name: 'old_tbl', source: { file: 'db.ts', line: 9 } },
      ],
      edges: [
        { from: 'page:/', to: 'action:top', kind: 'page_calls' },
        { from: 'job:nightly', to: 'action:top', kind: 'triggers' },
        { from: 'action:webhookStripe', to: 'action:top', kind: 'triggers' },
        { from: 'action:top', to: 'action:leaf', kind: 'triggers' },
        {
          from: 'action:leaf',
          to: 'table:items',
          kind: 'reads',
          meta: { columns: ['id'] },
        },
        { from: 'page:/', to: 'action:retired', kind: 'page_calls' },
        { from: 'action:retired', to: 'table:old_tbl', kind: 'reads' },
      ],
    })

    // Modify ONLY edge.meta on action:leaf -> table:items, and delete action:retired + table:old_tbl
    const head = buildAppGraph({
      project_id: 'bfs-app',
      nodes: base.nodes.filter((n) => n.id !== 'action:retired' && n.id !== 'table:old_tbl'),
      edges: [
        { from: 'page:/', to: 'action:top', kind: 'page_calls' },
        { from: 'job:nightly', to: 'action:top', kind: 'triggers' },
        { from: 'action:webhookStripe', to: 'action:top', kind: 'triggers' },
        { from: 'action:top', to: 'action:leaf', kind: 'triggers' },
        {
          from: 'action:leaf',
          to: 'table:items',
          kind: 'reads',
          meta: { columns: ['id', 'status'] },
        },
      ],
    })

    const diff = diffAppGraphs(base, head)
    // Multi-hop propagation from edge.meta change reaches action:leaf -> action:top -> page:/, job:nightly, action:webhookStripe
    expect(diff.affected_node_ids).toContain('table:items')
    expect(diff.affected_node_ids).toContain('action:leaf')
    expect(diff.affected_node_ids).toContain('action:top')
    expect(diff.affected_node_ids).toContain('page:/')
    expect(diff.affected_node_ids).toContain('job:nightly')
    expect(diff.affected_node_ids).toContain('action:webhookStripe')

    // Nodes deleted in head MUST NOT appear in affected_node_ids
    expect(diff.affected_node_ids).not.toContain('action:retired')
    expect(diff.affected_node_ids).not.toContain('table:old_tbl')
  })

  it('enforces Gate 4 authRank downgrade check and Gate 5 newly introduced islands only', () => {
    const base = buildAppGraph({
      project_id: 'gate4-5-app',
      nodes: [
        {
          id: 'page:/',
          kind: 'page',
          name: '/',
          source: { file: 'index.astro', line: 1 },
          meta: { is_entry: true, links_to: ['page:/blog/linked'] },
        },
        {
          id: 'page:/blog/linked',
          kind: 'page',
          name: '/blog/linked',
          source: { file: 'linked.astro', line: 1 },
          meta: { category: 'content' },
        },
        {
          id: 'page:/blog/preexisting-orphan',
          kind: 'page',
          name: '/blog/preexisting-orphan',
          source: { file: 'legacy.astro', line: 1 },
          meta: { category: 'content' },
        },
        {
          id: 'action:purge',
          kind: 'action',
          name: 'purge',
          source: { file: 'admin.ts', line: 1 },
          meta: { auth: 'admin' },
        },
        {
          id: 'action:profile',
          kind: 'action',
          name: 'profile',
          source: { file: 'profile.ts', line: 1 },
          meta: { auth: 'required' },
        },
      ],
      edges: [],
    })

    // Downgrade action:purge admin -> required, action:profile required -> public (zero gated_by edge count change!)
    // Keep preexisting-orphan untouched, and add a new orphan page:/blog/new-orphan
    const head = buildAppGraph({
      project_id: 'gate4-5-app',
      nodes: [
        ...base.nodes.map((n) => {
          if (n.id === 'action:purge') return { ...n, meta: { auth: 'required' } }
          if (n.id === 'action:profile') return { ...n, meta: { auth: 'public' } }
          return n
        }),
        {
          id: 'page:/blog/new-orphan',
          kind: 'page',
          name: '/blog/new-orphan',
          source: { file: 'new.astro', line: 1 },
          meta: { category: 'content' },
        },
      ],
      edges: [],
    })

    const diff = diffAppGraphs(base, head)
    expect(diff.has_breaking).toBe(true)

    const gate4 = diff.findings.filter((f) => f.code === 'ENTITLEMENT_GUARD_REMOVED')
    expect(gate4.map((f) => f.node_id).sort()).toEqual(['action:profile', 'action:purge'])

    const gate5 = diff.findings.filter((f) => f.code === 'UNREACHABLE_CONTENT_ISLAND')
    expect(gate5.map((f) => f.node_id)).toEqual(['page:/blog/new-orphan'])
  })
})

describe('Batch 1: tracking .strict() envelope extraction & schema digest', () => {
  it('supports .strict() Zod schemas with SYSTEM_ENVELOPE_PROP_KEYS while still rejecting unknown keys', () => {
    const tracking = defineTracking({
      events: {
        checkout_click: {
          source: 'client',
          passive: false,
          properties: z
            .object({
              plan: z.enum(['pro', 'team']),
            })
            .strict(),
          destinations: ['first_party'],
        },
      },
    })

    const validWithEnvelope = tracking.validateEvent(
      'checkout_click',
      {
        plan: 'pro',
        session_id: 'sess-abc',
        device_class: 'desktop',
        utm_source: 'google',
        is_qa: false,
      },
      'client',
    )
    expect(validWithEnvelope.ok).toBe(true)
    expect(validWithEnvelope.data).toEqual({
      plan: 'pro',
      session_id: 'sess-abc',
      device_class: 'desktop',
      utm_source: 'google',
      is_qa: false,
    })

    // Non-envelope extra keys must STILL fail .strict()
    const invalidRogueKey = tracking.validateEvent(
      'checkout_click',
      {
        plan: 'pro',
        session_id: 'sess-abc',
        rogue_field: 'not-allowed',
      },
      'client',
    )
    expect(invalidRogueKey.ok).toBe(false)
  })

  it('changes compiled tracking digest when top-level event schema shape changes', () => {
    const t1 = defineTracking({
      events: {
        ev: {
          source: 'client',
          passive: false,
          properties: z.object({ a: z.string() }),
          destinations: ['first_party'],
        },
      },
    })
    const t2 = defineTracking({
      events: {
        ev: {
          source: 'client',
          passive: false,
          properties: z.object({ a: z.string(), b: z.number() }),
          destinations: ['first_party'],
        },
      },
    })
    const t3 = defineTracking({
      events: {
        ev: {
          source: 'client',
          passive: false,
          properties: z.object({ a: z.number() }),
          destinations: ['first_party'],
        },
      },
    })

    const d1 = compileTrackingArtifacts(t1).digest
    const d2 = compileTrackingArtifacts(t2).digest
    const d3 = compileTrackingArtifacts(t3).digest
    expect(d1).not.toBe(d2)
    expect(d1).not.toBe(d3)
    expect(d2).not.toBe(d3)
  })
})
