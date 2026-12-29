import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { createCliRuntime, runCli } from '../index.js'
import {
  attachFlywheelDiagnostics,
  computeD7D13ReturnRateFromEvents,
  evaluateRetentionStopLoss,
  extractD7D13ReturnRate,
  extractPeerShareConversion,
} from '../services/growth/index.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('M4 Flywheel Metrics: computeD7D13ReturnRateFromEvents', () => {
  const AS_OF = '2026-12-28T00:00:00Z'

  it('excludes QA/internal/bot events, enforces 14d maturity, uses earliest first_value t0, and counts only [t0+7d, t0+14d)', () => {
    const events = [
      // v1: matured (t0 = Dec 10), returned at Dec 17T00:00:00Z (exact +7d boundary) -> COUNTED
      { visitor_id: 'v1', event_name: 'tool_generated', occurred_at: '2026-12-12T00:00:00Z' },
      { visitor_id: 'v1', event_name: 'first_value', occurred_at: '2026-12-10T00:00:00Z' }, // earlier t0 (out of order)
      { visitor_id: 'v1', event_name: 'export_copied', occurred_at: '2026-12-17T00:00:00Z' },

      // v2: matured (t0 = Dec 10), returned at Dec 16 (+6d, too early) & Dec 24 (+14d, exclusive) -> NOT returned
      { visitor_id: 'v2', event_name: 'deliverable_created', occurred_at: '2026-12-10T00:00:00Z' },
      { visitor_id: 'v2', event_name: 'csv_exported', occurred_at: '2026-12-16T23:59:59Z' },
      { visitor_id: 'v2', event_name: 'repeat_usage', occurred_at: '2026-12-24T00:00:00Z' },

      // v3: actor_key fallback, matured (t0 = Dec 14T00:00:00Z, exact 14d before AS_OF), returned at Day 13.9 -> COUNTED
      { actor_key: 'a3', event_name: 'peer_first_value', occurred_at: '2026-12-14T00:00:00Z' },
      { actor_key: 'a3', event_name: 'share_created', occurred_at: '2026-12-27T23:00:00Z' },

      // v4: matured (t0 = Dec 11), no return -> NOT returned
      { visitor_id: 'v4', event_name: 'first_value_completed', occurred_at: '2026-12-11T00:00:00Z' },

      // v5: immature (t0 = Dec 15, only 13d before AS_OF) -> excluded from denominator, counted in immature
      { visitor_id: 'v5', event_name: 'tool_generated', occurred_at: '2026-12-15T00:00:00Z' },
      { visitor_id: 'v5', event_name: 'export_copied', occurred_at: '2026-12-23T00:00:00Z' },

      // QA, internal, and bot events must be completely ignored
      { visitor_id: 'qa1', event_name: 'tool_generated', occurred_at: '2026-12-01T00:00:00Z', is_qa: true },
      { visitor_id: 'qa1', event_name: 'export_copied', occurred_at: '2026-12-10T00:00:00Z', is_qa: true },
      { visitor_id: 'int1', event_name: 'tool_generated', occurred_at: '2026-12-01T00:00:00Z', is_internal: true },
      { visitor_id: 'int2', event_name: 'tool_generated', occurred_at: '2026-12-01T00:00:00Z', traffic: 'internal' },
      { visitor_id: 'bot1', event_name: 'tool_generated', occurred_at: '2026-12-01T00:00:00Z', traffic: 'bot' },
    ]

    const res = computeD7D13ReturnRateFromEvents(events, { asOf: AS_OF })
    expect(res).toEqual({
      rate: 0.5,
      rate_pct: 50,
      matured_activated_visitors: 4,
      returned_visitors: 2,
      immature_activated_visitors: 1,
      observation_window_days: 14,
      status: 'measured',
    })
  })

  it('returns immature_window when all activated visitors are inside the 14d window, and unmeasured when empty', () => {
    const immatureOnly = computeD7D13ReturnRateFromEvents(
      [
        { visitor_id: 'u1', event_name: 'tool_generated', occurred_at: '2026-12-20T00:00:00Z' },
        { visitor_id: 'u2', event_name: 'first_value', occurred_at: '2026-12-22T00:00:00Z' },
      ],
      { asOf: AS_OF },
    )
    expect(immatureOnly).toEqual({
      rate: null,
      rate_pct: null,
      matured_activated_visitors: 0,
      returned_visitors: 0,
      immature_activated_visitors: 2,
      observation_window_days: 14,
      status: 'immature_window',
    })

    const empty = computeD7D13ReturnRateFromEvents([], { asOf: AS_OF })
    expect(empty).toEqual({
      rate: null,
      rate_pct: null,
      matured_activated_visitors: 0,
      returned_visitors: 0,
      immature_activated_visitors: 0,
      observation_window_days: 14,
      status: 'unmeasured',
    })
  })
})

describe('M4 Flywheel Metrics: extractD7D13ReturnRate & extractPeerShareConversion', () => {
  it('normalizes precomputed numeric ratio, structured nested object, explicit counts, and raw events', () => {
    expect(
      extractD7D13ReturnRate({
        d7_d13_return_rate: 0.125,
        matured_activated_visitors: 40,
        d7_d13_returned_visitors: 5,
      }),
    ).toEqual({
      rate: 0.125,
      rate_pct: 12.5,
      matured_activated_visitors: 40,
      returned_visitors: 5,
      immature_activated_visitors: 0,
      observation_window_days: 14,
      status: 'measured',
    })

    expect(
      extractD7D13ReturnRate({
        retention: {
          d7_d13_return_rate: {
            matured_activated_visitors: 25,
            d7_d13_returned_visitors: 2,
          },
        },
      }),
    ).toEqual({
      rate: 0.08,
      rate_pct: 8,
      matured_activated_visitors: 25,
      returned_visitors: 2,
      immature_activated_visitors: 0,
      observation_window_days: 14,
      status: 'measured',
    })

    expect(
      extractD7D13ReturnRate({
        cohort: {
          d7_d13_return_rate: 0.2,
        },
      }),
    ).toMatchObject({
      rate: 0.2,
      rate_pct: 20,
      status: 'measured',
    })

    expect(
      extractD7D13ReturnRate({
        as_of: '2026-12-28T00:00:00Z',
        value_events: [
          { visitor_id: 'v1', event_name: 'tool_generated', occurred_at: '2026-12-01T00:00:00Z' },
          { visitor_id: 'v1', event_name: 'second_usage_completed', occurred_at: '2026-12-10T00:00:00Z' },
        ],
      }),
    ).toMatchObject({
      rate: 1,
      rate_pct: 100,
      matured_activated_visitors: 1,
      returned_visitors: 1,
      status: 'measured',
    })

    expect(extractD7D13ReturnRate({ steps: [] })).toEqual({
      rate: null,
      rate_pct: null,
      matured_activated_visitors: 0,
      returned_visitors: 0,
      immature_activated_visitors: 0,
      observation_window_days: 14,
      status: 'unmeasured',
    })
  })

  it('extracts peer_share_conversion from structured payloads, events (ignoring owner self-opens & QA), and steps', () => {
    const fromStructured = extractPeerShareConversion({
      peer_share_conversion: {
        share_created: 10,
        peer_share_opened: 8,
        peer_first_value: 4,
        total_first_value: 40,
      },
    })
    expect(fromStructured).toEqual({
      share_created: 10,
      peer_share_opened: 8,
      peer_first_value: 4,
      total_first_value: 40,
      peer_share_of_activations: 0.1,
      peer_share_of_activations_pct: 10,
      peer_open_to_activation_rate: 0.5,
      viral_k_per_share: 0.4,
      viral_k_factor: 0.1,
      status: 'measured',
    })

    const fromEvents = extractPeerShareConversion({
      events: [
        { visitor_id: 'owner1', event_name: 'tool_generated', occurred_at: '2026-12-20T00:00:00Z' },
        { visitor_id: 'owner1', event_name: 'share_created', occurred_at: '2026-12-20T00:05:00Z' },
        // Owner opening own share (is_peer: false) must NOT count as peer_share_opened
        { visitor_id: 'owner1', event_name: 'share_opened', is_peer: false, occurred_at: '2026-12-20T00:06:00Z' },
        { visitor_id: 'owner2', event_name: 'tool_generated', occurred_at: '2026-12-20T01:00:00Z' },
        { visitor_id: 'owner2', event_name: 'share_created', occurred_at: '2026-12-20T01:05:00Z' },
        { visitor_id: 'peer1', event_name: 'share_opened', is_peer: true, occurred_at: '2026-12-21T00:00:00Z' },
        { visitor_id: 'peer1', event_name: 'peer_first_value', occurred_at: '2026-12-21T00:02:00Z' },
        { visitor_id: 'peer2', event_name: 'share_opened', is_peer: true, occurred_at: '2026-12-21T02:00:00Z' },
        // QA share must be ignored
        { visitor_id: 'qa_p', event_name: 'peer_first_value', is_qa: true, occurred_at: '2026-12-21T03:00:00Z' },
      ],
    })
    expect(fromEvents).toEqual({
      share_created: 2,
      peer_share_opened: 2,
      peer_first_value: 1,
      total_first_value: 3, // owner1, owner2, peer1
      peer_share_of_activations: 0.3333,
      peer_share_of_activations_pct: 33.33,
      peer_open_to_activation_rate: 0.5,
      viral_k_per_share: 0.5,
      viral_k_factor: 0.3333,
      status: 'measured',
    })

    const fromSteps = extractPeerShareConversion({
      steps: [
        { step: 'landing', count: 200 },
        { step: 'tool_generated', count: 50 },
        { step: 'share_created', count: 10 },
        { step: 'share_opened', is_peer: true, count: 5 },
        { step: 'peer_first_value', count: 2 },
      ],
    })
    expect(fromSteps).toEqual({
      share_created: 10,
      peer_share_opened: 5,
      peer_first_value: 2,
      total_first_value: 50,
      peer_share_of_activations: 0.04,
      peer_share_of_activations_pct: 4,
      peer_open_to_activation_rate: 0.4,
      viral_k_per_share: 0.2,
      viral_k_factor: 0.04,
      status: 'measured',
    })

    // Legacy funnel with zero share steps remains unmeasured
    const legacy = extractPeerShareConversion({
      steps: [
        { step: 'landing', count: 100 },
        { step: 'tool_generated', count: 20 },
      ],
    })
    expect(legacy.status).toBe('unmeasured')
    expect(legacy.peer_share_of_activations).toBeNull()
  })
})

describe('M4 Flywheel Metrics: evaluateRetentionStopLoss & attachFlywheelDiagnostics', () => {
  it('triggers P1 stop-loss only when >=2 completed 14d experiments, measured D7-D13 < 10%, AND known $0 revenue', () => {
    const lowD7 = extractD7D13ReturnRate({
      d7_d13_return_rate: 0.06,
      matured_activated_visitors: 50,
      d7_d13_returned_visitors: 3,
    })

    const triggered = evaluateRetentionStopLoss(
      {
        revenue_usd: 0,
        experiments: [
          { id: 'exp-1', window_days: 14, status: 'completed' },
          { id: 'exp-2', window_days: 14, status: 'evaluated' },
          { id: 'exp-3', window_days: 7, status: 'completed' },
        ],
      },
      lowD7,
      { projectId: 'demoapp' },
    )
    expect(triggered).toEqual({
      triggered: true,
      code: 'low_d7_d13_retention_zero_revenue',
      severity: 'P1',
      completed_14d_experiments: 2,
      d7_d13_return_rate: 0.06,
      revenue_usd: 0,
      recommendation: 'add_weekly_patrol_or_freeze',
      suggested_actions: [
        'Add Weekly Patrol Digest / recurring monitoring hook',
        'Or run project freeze to stop zero-retention bleed',
      ],
      freeze_command: 'aisaaskit project freeze --project demoapp --env production --json',
    })

    // Missing revenue MUST NOT false-positive
    const missingRevenue = evaluateRetentionStopLoss(
      { completed_14d_experiments: 3 },
      lowD7,
      { projectId: 'demoapp' },
    )
    expect(missingRevenue.triggered).toBe(false)

    // Positive revenue MUST NOT trigger
    const hasRevenue = evaluateRetentionStopLoss(
      { completed_14d_experiments: 3, settled_revenue_usd: 19 },
      lowD7,
    )
    expect(hasRevenue.triggered).toBe(false)

    // D7-D13 >= 10% MUST NOT trigger
    const healthyD7 = extractD7D13ReturnRate({ d7_d13_return_rate: 0.1 })
    const healthyRes = evaluateRetentionStopLoss(
      { completed_14d_experiments: 3, revenue_usd: 0 },
      healthyD7,
    )
    expect(healthyRes.triggered).toBe(false)

    // < 2 completed 14d experiments MUST NOT trigger
    const oneExp = evaluateRetentionStopLoss(
      {
        revenue_usd: 0,
        experiments: [
          { id: 'exp-1', window_days: 14, status: 'completed' },
          { id: 'exp-2', window_days: 14, status: 'running' },
        ],
      },
      lowD7,
    )
    expect(oneExp.triggered).toBe(false)
  })

  it('attachFlywheelDiagnostics preserves keys, appends deduplicated P1 alert without mutating input', () => {
    const input: Record<string, unknown> = {
      project_id: 'alpha',
      first_value_rate: 0.25,
      completed_14d_experiments: 2,
      d7_d13_return_rate: 0.05,
      paid_conversions: 0,
      alerts: [{ code: 'existing_alert', severity: 'P2' }],
    }
    const attached = attachFlywheelDiagnostics(input, { projectId: 'alpha' })
    expect(attached.first_value_rate).toBe(0.25)
    expect((input.alerts as unknown[]).length).toBe(1) // input not mutated
    expect((attached.alerts as Array<{ code: string }>).map((a) => a.code)).toEqual([
      'existing_alert',
      'low_d7_d13_retention_zero_revenue',
    ])

    // Re-attaching deduplicates the P1 alert
    const attachedTwice = attachFlywheelDiagnostics(attached, { projectId: 'alpha' })
    expect((attachedTwice.alerts as Array<{ code: string }>).filter((a) => a.code === 'low_d7_d13_retention_zero_revenue')).toHaveLength(1)
  })
})

describe('M4 CLI Integration: growth funnel, diagnose, audit & CommandSpec schemas', () => {
  it('declares d7_d13_return_rate, peer_share_conversion, and retention_stop_loss in CommandSpec outputSchemas', () => {
    const { registry } = createCliRuntime({ cwd: process.cwd() })
    for (const id of ['growth.funnel', 'growth.diagnose', 'growth.audit']) {
      const cmd = registry.listAll().find((c) => c.spec.id === id)
      expect(cmd, `Command ${id} must exist`).toBeDefined()
      const props = (cmd!.spec.outputSchema as { properties?: Record<string, unknown> })?.properties ?? {}
      expect(props).toHaveProperty('d7_d13_return_rate')
      expect(props).toHaveProperty('peer_share_conversion')
      expect(props).toHaveProperty('retention_stop_loss')
    }
  })

  it('wires flywheel diagnostics into growth funnel, growth diagnose, and growth audit (including per-site P1 propagation)', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/funnel')) {
        return Response.json({
          steps: [
            { step: 'landing', count: 100 },
            { step: 'tool_generated', count: 40 },
            { step: 'share_created', count: 8 },
            { step: 'peer_share_opened', count: 6 },
            { step: 'peer_first_value', count: 3 },
          ],
          first_value_rate: 0.4,
          tracking_inversions: [],
          d7_d13_return_rate: 0.15,
          matured_activated_visitors: 20,
          d7_d13_returned_visitors: 3,
        })
      }
      if (url.pathname.endsWith('/diagnose')) {
        return Response.json({
          project_id: 'demo',
          completed_14d_experiments: 2,
          d7_d13_return_rate: 0.04,
          matured_activated_visitors: 25,
          d7_d13_returned_visitors: 1,
          revenue_usd: 0,
          peer_share_conversion: {
            share_created: 5,
            peer_share_opened: 4,
            peer_first_value: 2,
            total_first_value: 25,
          },
        })
      }
      if (url.pathname === '/v1/control/audit') {
        return Response.json({
          summary: { total_visitors: 300, total_revenue_usd: 0 },
          sites: [
            {
              project_id: 'bleeding-app',
              domain: 'bleeding.test',
              visitors: 200,
              revenue_usd: 0,
              completed_14d_experiments: 2,
              d7_d13_return_rate: 0.05,
              matured_activated_visitors: 20,
              d7_d13_returned_visitors: 1,
              mcp_and_extensions: {
                cws: { installs: 80, pageViews: 4, latestUsers7d: 1 },
              },
            },
            {
              project_id: 'healthy-app',
              domain: 'healthy.test',
              visitors: 100,
              revenue_usd: 49,
              completed_14d_experiments: 2,
              d7_d13_return_rate: 0.22,
            },
          ],
        })
      }
      return new Response('not found', { status: 404 })
    })

    // 1. growth funnel
    const funnelRes = await runCli([
      'growth', 'funnel', '--project', 'demo', '--days', '28', '--env', 'production',
      '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(funnelRes.exitCode).toBe(EXIT_CODES.OK)
    const funnelData = JSON.parse(funnelRes.stdout).data
    expect(funnelData.first_value_rate).toBe(0.4)
    expect(funnelData.tracking_inversions).toEqual([])
    expect(funnelData.steps).toHaveLength(5)
    expect(funnelData.d7_d13_return_rate).toMatchObject({
      rate: 0.15,
      rate_pct: 15,
      status: 'measured',
    })
    expect(funnelData.peer_share_conversion).toMatchObject({
      share_created: 8,
      peer_share_opened: 6,
      peer_first_value: 3,
      total_first_value: 40,
      peer_share_of_activations: 0.075,
      viral_k_per_share: 0.375,
      status: 'measured',
    })

    // 2. growth diagnose
    const diagRes = await runCli([
      'growth', 'diagnose', '--project', 'demo', '--days', '14', '--env', 'production',
      '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(diagRes.exitCode).toBe(EXIT_CODES.OK)
    const diagData = JSON.parse(diagRes.stdout).data
    expect(diagData.d7_d13_return_rate.rate).toBe(0.04)
    expect(diagData.peer_share_conversion.viral_k_per_share).toBe(0.4)
    expect(diagData.retention_stop_loss).toMatchObject({
      triggered: true,
      code: 'low_d7_d13_retention_zero_revenue',
      severity: 'P1',
      freeze_command: 'aisaaskit project freeze --project demo --env production --json',
    })
    expect(
      (diagData.alerts as Array<{ code: string; severity: string }>).some(
        (a) => a.code === 'low_d7_d13_retention_zero_revenue' && a.severity === 'P1',
      ),
    ).toBe(true)

    // 3. growth audit
    const auditRes = await runCli([
      'growth', 'audit', '--days', '14', '--env', 'production',
      '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(auditRes.exitCode).toBe(EXIT_CODES.OK)
    const auditData = JSON.parse(auditRes.stdout).data
    const bleeding = auditData.sites.find((s: { project_id: string }) => s.project_id === 'bleeding-app')
    const healthy = auditData.sites.find((s: { project_id: string }) => s.project_id === 'healthy-app')
    expect(bleeding.cws_diagnostics.bot_install_inflation_suspected).toBe(true)
    expect(bleeding.retention_stop_loss.triggered).toBe(true)
    expect(healthy.retention_stop_loss.triggered).toBe(false)
    const topAlerts = auditData.alerts as Array<{ code: string; project_id?: string; severity: string }>
    expect(topAlerts.some((a) => a.code === 'cws_bot_install_inflation' && a.project_id === 'bleeding-app')).toBe(true)
    expect(topAlerts.some((a) => a.code === 'low_d7_d13_retention_zero_revenue' && a.project_id === 'bleeding-app' && a.severity === 'P1')).toBe(true)
    expect(topAlerts.some((a) => a.project_id === 'healthy-app')).toBe(false)
  })
})
