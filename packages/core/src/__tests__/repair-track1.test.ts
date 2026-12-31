import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AisaasError,
  MAX_SYSTEM_ENVELOPE_STRING_LENGTH,
  SiteConfigSchema,
  UsageCostRecordSchema,
  assertNoPlaintextSecrets,
  buildAppGraph,
  canonicalJson,
  compileTrackingArtifacts,
  defineAction,
  defineConfig,
  defineTracking,
  diffAppGraphs,
  isAisaasError,
  queryAppGraph,
  type AppGraphManifest,
} from '../index.js'

describe('Repair Track 1: tracking.ts hardening', () => {
  it('blocks prototype property lookup in validateEvent and hasEntity', () => {
    const tracking = defineTracking({
      entities: {
        items: {
          'item-unversioned': { kind: 'tool' },
          'item-versioned': { version: '1.2.0', kind: 'game' },
        },
      },
      events: {
        page_view: {
          source: 'both',
          passive: true,
          properties: z.object({}),
          destinations: ['first_party'],
        },
      },
    })

    expect(tracking.validateEvent('toString', {}).ok).toBe(false)
    expect(tracking.validateEvent('constructor', {}).ok).toBe(false)
    expect(tracking.validateEvent('__proto__', {}).ok).toBe(false)
    expect(tracking.validateEvent('valueOf', {}).ok).toBe(false)

    expect(tracking.hasEntity('toString')).toBe(false)
    expect(tracking.hasEntity('constructor')).toBe(false)
    expect(tracking.hasEntity('hasOwnProperty')).toBe(false)

    // Unversioned entity returns false when a version is supplied
    expect(tracking.hasEntity('item-unversioned')).toBe(true)
    expect(tracking.hasEntity('item-unversioned', '1.0.0')).toBe(false)
    expect(tracking.hasEntity('item-versioned', '1.2.0')).toBe(true)
    expect(tracking.hasEntity('item-versioned', '2.0.0')).toBe(false)
  })

  it('fails closed in hasEntity when entities.registry is set without items', () => {
    const tracking = defineTracking({
      entities: {
        registry: './content/catalog.json',
      },
      events: {
        game_start: {
          source: 'client',
          passive: false,
          properties: z.object({}),
          destinations: ['first_party'],
        },
      },
    })

    expect(tracking.hasEntity('any-game')).toBe(false)
    expect(tracking.hasEntity('any-game', '1.0.0')).toBe(false)
  })

  it('caps preserved system envelope strings, deduplicates destinations, and freezes compiled arrays', () => {
    const trackingA = defineTracking({
      entities: { items: { e1: { version: '1.0.0' } } },
      events: {
        tool_run: {
          source: 'both',
          passive: false,
          properties: z.object({ tool: z.string() }),
          destinations: ['first_party', 'ga4', 'first_party'],
        },
      },
    })
    const trackingB = defineTracking({
      entities: { items: { e1: { version: '1.0.0' } } },
      events: {
        tool_run: {
          source: 'both',
          passive: false,
          properties: z.object({ tool: z.string() }),
          destinations: ['ga4', 'first_party'],
        },
      },
    })

    const hugeReferrer = 'https://example.com/' + 'a'.repeat(5000)
    const validated = trackingA.validateEvent('tool_run', {
      tool: 'calc',
      referrer: hugeReferrer,
    })
    expect(validated.ok).toBe(true)
    expect(typeof validated.data?.referrer).toBe('string')
    expect((validated.data?.referrer as string).length).toBe(MAX_SYSTEM_ENVELOPE_STRING_LENGTH)

    const artA = compileTrackingArtifacts(trackingA)
    const artB = compileTrackingArtifacts(trackingB)
    expect(artA.digest).toBe(artB.digest)

    expect(Object.isFrozen(trackingA.eventNames)).toBe(true)
    expect(Object.isFrozen(trackingA.passiveEvents)).toBe(true)
    expect(Object.isFrozen(trackingA.activeEvents)).toBe(true)
    expect(Object.isFrozen(artA.clientValidator.allowedEvents)).toBe(true)
    expect(Object.isFrozen(artA.serverWhitelist.allowedEvents)).toBe(true)
    expect(Object.isFrozen(artA.serverWhitelist.clientAllowedEvents)).toBe(true)
    expect(Object.isFrozen(artA.serverWhitelist.serverAllowedEvents)).toBe(true)
    expect(Object.isFrozen(artA.serverWhitelist.entityIds)).toBe(true)
    expect(Object.isFrozen(artA.dashboardPassiveEvents)).toBe(true)
    expect(Object.isFrozen(artA.dashboardActiveEvents)).toBe(true)
    expect(Object.isFrozen(artA.ga4Events)).toBe(true)
  })
})

describe('Repair Track 1: sha256.ts canonicalJson', () => {
  it('invokes toJSON (fixing Date collision), handles special values, and guards against cycles', () => {
    const d1 = new Date('2026-01-01T00:00:00.000Z')
    const d2 = new Date('2026-01-02T00:00:00.000Z')
    expect(canonicalJson(d1)).toBe('"2026-01-01T00:00:00.000Z"')
    expect(canonicalJson(d1)).not.toBe(canonicalJson(d2))
    expect(canonicalJson({ at: d1 })).toBe('{"at":"2026-01-01T00:00:00.000Z"}')

    // Custom toJSON returning undefined is omitted as object property, null at top-level/array
    const customUndef = { toJSON: () => undefined }
    expect(canonicalJson({ keep: 1, drop: customUndef })).toBe('{"keep":1}')
    expect(canonicalJson([customUndef])).toBe('[null]')

    // Top-level undefined / non-finite / function / symbol
    expect(canonicalJson(undefined)).toBe('null')
    expect(canonicalJson(Number.NaN)).toBe('null')
    expect(canonicalJson(Number.POSITIVE_INFINITY)).toBe('null')
    expect(canonicalJson(Number.NEGATIVE_INFINITY)).toBe('null')
    expect(canonicalJson(() => {})).toBe('null')
    expect(canonicalJson(Symbol('s'))).toBe('null')

    // Arrays serialize undefined/function/symbol/non-finite as null
    expect(
      canonicalJson([1, undefined, () => {}, Symbol('x'), Number.NaN, Number.POSITIVE_INFINITY]),
    ).toBe('[1,null,null,null,null,null]')

    // Objects omit undefined/function/symbol and serialize non-finite numbers as null
    expect(
      canonicalJson({
        z: 1,
        a: undefined,
        fn: () => {},
        sym: Symbol('k'),
        badNum: Number.NaN,
      }),
    ).toBe('{"badNum":null,"z":1}')

    // Shared DAG references succeed
    const shared = { x: 1 }
    expect(canonicalJson([shared, shared])).toBe('[{"x":1},{"x":1}]')

    // Cycles throw TypeError
    const cyclicObj: Record<string, unknown> = { a: 1 }
    cyclicObj.self = cyclicObj
    expect(() => canonicalJson(cyclicObj)).toThrow(TypeError)

    const cyclicArr: unknown[] = []
    cyclicArr.push(cyclicArr)
    expect(() => canonicalJson(cyclicArr)).toThrow(TypeError)

    const cyclicToJson = {
      toJSON() {
        return this
      },
    }
    expect(() => canonicalJson(cyclicToJson)).toThrow(TypeError)
  })
})

describe('Repair Track 1: core schema tightening', () => {
  it('requires finite budget/cost numbers in SiteConfigSchema and UsageCostRecordSchema', () => {
    expect(
      SiteConfigSchema.safeParse({
        project_id: 'demo',
        layout: 'tool-first',
        envs: { local: { domain: 'localhost' } },
        ai: { globalDailyCostCapUsd: Number.POSITIVE_INFINITY },
      }).success,
    ).toBe(false)

    expect(
      UsageCostRecordSchema.safeParse({
        project_id: 'p1',
        env: 'sandbox',
        operation_id: 'op1',
        attempt_id: 'at1',
        actor_key: 'u:1',
        feature: 'scan',
        provider: 'openai',
        model: 'gpt-4o-mini',
        tokens_in: 10,
        tokens_out: 20,
        cost_usd: Number.NaN,
        latency_ms: 100,
        schema_ok: true,
        guardrail_passed: true,
        occurred_at: '2026-12-20T00:00:00Z',
      }).success,
    ).toBe(false)
  })
})

describe('Repair Track 1: action.ts & errors.ts', () => {
  it('returns INTERNAL_ERROR (500) on parseOutput failure, 401 vs 403 for admin auth, and guards finite cost cap', async () => {
    expect(() =>
      defineAction({
        name: 'badCapNaN',
        summary: 'Bad cap',
        input: z.object({}),
        output: z.object({}),
        effect: 'read',
        auth: 'public',
        entitlement: {
          feature: 'f',
          reserve: 1,
          bucket: 'delivery',
          globalDailyCostCapUsd: Number.NaN,
        },
        async handler(ctx) {
          return ctx.done({})
        },
      }),
    ).toThrow(AisaasError)

    expect(() =>
      defineAction({
        name: 'badCapInf',
        summary: 'Bad cap',
        input: z.object({}),
        output: z.object({}),
        effect: 'read',
        auth: 'public',
        entitlement: {
          feature: 'f',
          reserve: 1,
          bucket: 'delivery',
          globalDailyCostCapUsd: Number.POSITIVE_INFINITY,
        },
        async handler(ctx) {
          return ctx.done({})
        },
      }),
    ).toThrow(AisaasError)

    const buggyAction = defineAction({
      name: 'buggyOutput',
      summary: 'Returns malformed output',
      input: z.object({}),
      output: z.object({ count: z.number().int() }),
      effect: 'read',
      auth: 'public',
      async handler(ctx) {
        return ctx.done({ count: 'not-a-number' as unknown as number })
      },
    })

    try {
      await buggyAction.execute({ requestId: 'r1', operationId: 'o1' }, {})
      expect.unreachable('should have thrown')
    } catch (err) {
      expect(isAisaasError(err)).toBe(true)
      if (isAisaasError(err)) {
        expect(err.code).toBe('INTERNAL_ERROR')
        expect(err.status).toBe(500)
      }
    }

    const adminAction = defineAction({
      name: 'adminOnly',
      summary: 'Admin op',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      effect: 'write',
      auth: 'admin',
      async handler(ctx) {
        return ctx.done({ ok: true })
      },
    })

    // Unauthenticated -> 401 UNAUTHORIZED
    await expect(
      adminAction.execute({ requestId: 'r1', operationId: 'o1' }, {}),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', status: 401 })

    // Anonymous actor -> 401 UNAUTHORIZED
    await expect(
      adminAction.execute(
        {
          requestId: 'r2',
          operationId: 'o2',
          actor: { kind: 'anonymous', key: 'anon:1' },
          user: { id: 'u1', role: 'admin' },
        },
        {},
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', status: 401 })

    // Authenticated non-admin -> 403 FORBIDDEN
    await expect(
      adminAction.execute(
        {
          requestId: 'r3',
          operationId: 'o3',
          actor: { kind: 'user', key: 'user:u1', userId: 'u1' },
          user: { id: 'u1', role: 'user' },
        },
        {},
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 })

    // Authenticated admin -> succeeds
    const okRes = await adminAction.execute(
      {
        requestId: 'r4',
        operationId: 'o4',
        actor: { kind: 'user', key: 'user:a1', userId: 'a1' },
        user: { id: 'a1', role: 'admin' },
      },
      {},
    )
    expect(okRes.data).toEqual({ ok: true })
  })

  it('defaults retryable=true for RATE_LIMITED and CIRCUIT_OPEN and supports cross-realm isAisaasError brand', () => {
    const rl = new AisaasError('RATE_LIMITED', 'slow down')
    const cb = new AisaasError('CIRCUIT_OPEN', 'upstream open')
    const val = new AisaasError('VALIDATION_ERROR', 'bad input')
    const rlNoRetry = new AisaasError('RATE_LIMITED', 'hard stop', { retryable: false })

    expect(rl.retryable).toBe(true)
    expect(cb.retryable).toBe(true)
    expect(val.retryable).toBe(false)
    expect(rlNoRetry.retryable).toBe(false)

    expect(isAisaasError(rl)).toBe(true)
    expect(isAisaasError(new Error('plain'))).toBe(false)
    expect(isAisaasError(null)).toBe(false)

    const crossRealmErr = Object.assign(new Error('from another realm'), {
      [Symbol.for('@aisaaskit/core/AisaasError')]: true,
      code: 'RATE_LIMITED',
      status: 429,
    })
    expect(isAisaasError(crossRealmErr)).toBe(true)
  })
})

describe('Repair Track 1: config.ts secrets & pairwise env isolation', () => {
  it('detects unanchored tokens, new token formats, expanded sensitive keys, arrays under sensitive keys, and handles cycles', () => {
    const tokenPayloads = [
      'Bearer sk-1234567890abcdef',
      'header pdl_ntfset_01h1234567890abcdef',
      'webhook whsec_1234567890abcdef',
      `token ${'github_' + 'pat_11ABCDEFG_1234567890abcdef'}`,
      'oauth gho_1234567890abcdefghij123456',
      `aws ${'AKIA' + 'IOSFODNN7EXAMPLE'} end`,
      'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    ]

    for (const payload of tokenPayloads) {
      expect(() => assertNoPlaintextSecrets({ note: payload }), payload).toThrow(AisaasError)
    }

    const sensitiveKeys = [
      'apiToken',
      'bearerToken',
      'githubToken',
      'cfToken',
      'refreshToken',
      'hmacKey',
      'encryptionKey',
    ]
    for (const key of sensitiveKeys) {
      expect(() => assertNoPlaintextSecrets({ [key]: 'raw-plaintext-val' }), key).toThrow(
        AisaasError,
      )
      expect(() => assertNoPlaintextSecrets({ [key]: 'env:SAFE_REF_1' }), `${key} ref`).not.toThrow()
    }

    // Inherited sensitive-key context into arrays
    expect(() =>
      assertNoPlaintextSecrets({ apiTokens: ['env:OK_TOKEN', 'raw-leaked-token'] }),
    ).toThrow(AisaasError)
    expect(() =>
      assertNoPlaintextSecrets({ apiTokens: ['env:OK_TOKEN_1', 'secret://tokens/2'] }),
    ).not.toThrow()

    // Cycle guard does not stack overflow
    const cyclic: Record<string, unknown> = { safe: 'hello' }
    cyclic.self = cyclic
    expect(() => assertNoPlaintextSecrets(cyclic)).not.toThrow()
  })

  it('enforces pairwise env isolation across local, sandbox, and production for domain (case-insensitive), workerName, d1DatabaseId, r2Bucket, ga4MeasurementId', () => {
    // local vs production case-insensitive domain collision
    expect(() =>
      defineConfig({
        project_id: 'iso-1',
        layout: 'tool-first',
        envs: {
          local: { domain: 'Example.COM' },
          production: { domain: 'example.com' },
        },
      }),
    ).toThrow(/same domain/)

    // local vs sandbox workerName collision
    expect(() =>
      defineConfig({
        project_id: 'iso-2',
        layout: 'tool-first',
        envs: {
          local: { domain: 'localhost:4321', workerName: 'shared-worker' },
          sandbox: { domain: 'sb.example.com', workerName: 'shared-worker' },
        },
      }),
    ).toThrow(/same workerName/)

    // sandbox vs production ga4MeasurementId collision
    expect(() =>
      defineConfig({
        project_id: 'iso-3',
        layout: 'tool-first',
        envs: {
          sandbox: { domain: 'sb.example.com', ga4MeasurementId: 'G-ABCDEF1234' },
          production: { domain: 'example.com', ga4MeasurementId: 'g-abcdef1234' },
        },
      }),
    ).toThrow(/same GA4 measurement ID/)
  })
})

describe('Repair Track 1: graph.ts edge conflicts, cycles, depth, Gate 2 & Gate 4', () => {
  it('rejects conflicting duplicate edges with GRAPH_INVALID and deduplicates identical edges', () => {
    const baseNodes: AppGraphManifest['nodes'] = [
      { id: 'action:a', kind: 'action', name: 'a', source: { file: 'a.ts', line: 1 } },
      { id: 'table:t', kind: 'table', name: 't', source: { file: 't.ts', line: 1 } },
    ]

    // Identical duplicate edges deduplicate cleanly
    const deduped = buildAppGraph({
      project_id: 'p1',
      nodes: baseNodes,
      edges: [
        { from: 'action:a', to: 'table:t', kind: 'reads', meta: { cols: ['id'] } },
        { from: 'action:a', to: 'table:t', kind: 'reads', meta: { cols: ['id'] } },
      ],
    })
    expect(deduped.edges).toHaveLength(1)

    // Conflicting duplicate edges throw GRAPH_INVALID
    expect(() =>
      buildAppGraph({
        project_id: 'p1',
        nodes: baseNodes,
        edges: [
          { from: 'action:a', to: 'table:t', kind: 'reads', meta: { cols: ['id'] } },
          { from: 'action:a', to: 'table:t', kind: 'reads', meta: { cols: ['email'] } },
        ],
      }),
    ).toThrow(AisaasError)
  })

  it('excludes self-node from queryAppGraph cycles and validates depth', () => {
    const graph = buildAppGraph({
      project_id: 'cycle-test',
      nodes: [
        { id: 'action:a', kind: 'action', name: 'a', source: { file: 'a.ts', line: 1 } },
        { id: 'action:b', kind: 'action', name: 'b', source: { file: 'b.ts', line: 1 } },
      ],
      edges: [
        { from: 'action:a', to: 'action:b', kind: 'triggers' },
        { from: 'action:b', to: 'action:a', kind: 'triggers' },
      ],
    })

    const res = queryAppGraph(graph, 'action:a', { direction: 'both', depth: 5 })
    expect(res.upstream_ids).toEqual(['action:b'])
    expect(res.downstream_ids).toEqual(['action:b'])
    expect(res.upstream_ids).not.toContain('action:a')
    expect(res.downstream_ids).not.toContain('action:a')

    // depth=0 returns only root
    const zero = queryAppGraph(graph, 'action:a', { depth: 0 })
    expect(zero.upstream_ids).toEqual([])
    expect(zero.downstream_ids).toEqual([])
    expect(zero.nodes.map((n) => n.id)).toEqual(['action:a'])

    // Invalid depths throw VALIDATION_ERROR
    expect(() => queryAppGraph(graph, 'action:a', { depth: -1 })).toThrow(AisaasError)
    expect(() => queryAppGraph(graph, 'action:a', { depth: 1.5 })).toThrow(AisaasError)
    expect(() => queryAppGraph(graph, 'action:a', { depth: Number.NaN })).toThrow(AisaasError)
    expect(() => queryAppGraph(graph, 'action:a', { depth: Number.NEGATIVE_INFINITY })).toThrow(
      AisaasError,
    )
  })

  it('Gate 2 checks headNodes.has(e.from) & deduplicates consumers; Gate 4 catches partial entitlement removal & deduplicates', () => {
    const base = buildAppGraph({
      project_id: 'gates-test',
      nodes: [
        { id: 'action:rw', kind: 'action', name: 'rw', source: { file: 'rw.ts', line: 1 } },
        { id: 'action:gone', kind: 'action', name: 'gone', source: { file: 'g.ts', line: 1 } },
        {
          id: 'table:shared',
          kind: 'table',
          name: 'shared',
          source: { file: 's.ts', line: 1 },
          meta: { columns: ['id', 'secret'] },
        },
        { id: 'table:retired', kind: 'table', name: 'retired', source: { file: 'r.ts', line: 1 } },
        { id: 'entitlement:auth', kind: 'entitlement', name: 'auth', source: { file: 'e.ts', line: 1 } },
        { id: 'entitlement:pro', kind: 'entitlement', name: 'pro', source: { file: 'e.ts', line: 2 } },
      ],
      edges: [
        { from: 'action:rw', to: 'table:shared', kind: 'reads' },
        { from: 'action:rw', to: 'table:shared', kind: 'writes' },
        { from: 'action:gone', to: 'table:retired', kind: 'reads' },
        { from: 'action:rw', to: 'entitlement:auth', kind: 'gated_by' },
        { from: 'action:rw', to: 'entitlement:pro', kind: 'gated_by' },
      ],
    })

    // 1. Delete table:retired AND action:gone together -> NO Gate 2 false positive!
    // 2. Drop column from table:shared (action:rw both reads & writes) -> consumer deduplicated!
    // 3. Remove only entitlement:pro (keeping entitlement:auth) -> Gate 4 catches partial removal!
    const head = buildAppGraph({
      project_id: 'gates-test',
      nodes: [
        { id: 'action:rw', kind: 'action', name: 'rw', source: { file: 'rw.ts', line: 1 } },
        {
          id: 'table:shared',
          kind: 'table',
          name: 'shared',
          source: { file: 's.ts', line: 1 },
          meta: { columns: ['id'] },
        },
        { id: 'entitlement:auth', kind: 'entitlement', name: 'auth', source: { file: 'e.ts', line: 1 } },
        { id: 'entitlement:pro', kind: 'entitlement', name: 'pro', source: { file: 'e.ts', line: 2 } },
      ],
      edges: [
        { from: 'action:rw', to: 'table:shared', kind: 'reads' },
        { from: 'action:rw', to: 'table:shared', kind: 'writes' },
        { from: 'action:rw', to: 'entitlement:auth', kind: 'gated_by' },
      ],
    })

    const diff = diffAppGraphs(base, head)
    const tableFindings = diff.findings.filter((f) => f.code === 'TABLE_DEPENDENCY_BROKEN')
    expect(tableFindings).toHaveLength(1)
    expect(tableFindings[0].node_id).toBe('table:shared')
    expect(tableFindings[0].affected_node_ids).toEqual(['action:rw'])

    const gate4Findings = diff.findings.filter((f) => f.code === 'ENTITLEMENT_GUARD_REMOVED')
    expect(gate4Findings).toHaveLength(1)
    expect(gate4Findings[0].node_id).toBe('action:rw')
    expect(gate4Findings[0].affected_node_ids).toEqual(['action:rw', 'entitlement:pro'])

    // Removing BOTH guards simultaneously produces a single deduplicated finding (not two)
    const headNoGuards = buildAppGraph({
      project_id: 'gates-test',
      nodes: head.nodes,
      edges: head.edges.filter((e) => e.kind !== 'gated_by'),
    })
    const diffNoGuards = diffAppGraphs(base, headNoGuards)
    const gate4NoGuards = diffNoGuards.findings.filter((f) => f.code === 'ENTITLEMENT_GUARD_REMOVED')
    expect(gate4NoGuards).toHaveLength(1)
    expect(gate4NoGuards[0].affected_node_ids).toEqual([
      'action:rw',
      'entitlement:auth',
      'entitlement:pro',
    ])

    // Replacing entitlement:pro with entitlement:enterprise (1-for-1) is NOT flagged as breaking
    const headReplaced = buildAppGraph({
      project_id: 'gates-test',
      nodes: [
        ...head.nodes,
        {
          id: 'entitlement:enterprise',
          kind: 'entitlement',
          name: 'enterprise',
          source: { file: 'e.ts', line: 3 },
        },
      ],
      edges: [
        ...head.edges,
        { from: 'action:rw', to: 'entitlement:enterprise', kind: 'gated_by' },
      ],
    })
    const diffReplaced = diffAppGraphs(base, headReplaced)
    expect(diffReplaced.findings.filter((f) => f.code === 'ENTITLEMENT_GUARD_REMOVED')).toHaveLength(0)
  })
})
