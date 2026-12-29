import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { evaluateCohortRetentionAndMargin, type CohortEventRecord } from '../services/growth/cohort-economics.js'

describe('P2-02 Cohort Retention & Contribution Margin + P2-03 SDK Session Reuse', () => {
  it('P2-02: reproduces exact 5-trial / 2-within-30d (40%), day-48 exclusion, reuse vs renewal disjoint intersection, unexpired non-churn, refund & missing-cost disclosure', () => {
    const records: CohortEventRecord[] = [
      // 5 matured trials completed on 2026-02-05
      ...['f1', 'f2', 'f3', 'f4', 'f5'].map((e) => ({
        event_id: `tr_${e}`,
        entity_id: e,
        event_type: 'trial_completed' as const,
        occurred_at: '2026-02-05T00:00:00Z',
      })),
      // Duplicate event_id -> excluded
      { event_id: 'tr_f1', entity_id: 'f1', event_type: 'trial_completed', occurred_at: '2026-02-05T00:00:00Z' },
      // QA & demo traffic -> excluded
      { event_id: 'qa_1', entity_id: 'qa_firm', event_type: 'first_settlement', occurred_at: '2026-02-06T00:00:00Z', currency: 'USD', amount_major: 29, is_qa: true },
      { event_id: 'demo_1', entity_id: 'demo_firm', event_type: 'first_settlement', occurred_at: '2026-02-06T00:00:00Z', currency: 'USD', amount_major: 29, is_demo: true },
      // f1: paid day 5, reused, renewed
      { event_id: 'p1_f1', entity_id: 'f1', event_type: 'first_settlement', occurred_at: '2026-02-10T00:00:00Z', currency: 'USD', amount_major: 29, renewal_due_at: '2026-03-12T00:00:00Z' },
      { event_id: 'u2_f1', entity_id: 'f1', event_type: 'second_usage_completed', occurred_at: '2026-03-01T00:00:00Z' },
      { event_id: 'r2_f1', entity_id: 'f1', event_type: 'renewal_settlement', occurred_at: '2026-03-12T00:00:00Z', currency: 'USD', amount_major: 29 },
      // f2: paid day 10, renewed ONLY (no Period 2 reuse)
      { event_id: 'p1_f2', entity_id: 'f2', event_type: 'first_settlement', occurred_at: '2026-02-15T00:00:00Z', currency: 'USD', amount_major: 29, renewal_due_at: '2026-03-17T00:00:00Z' },
      { event_id: 'r2_f2', entity_id: 'f2', event_type: 'renewal_settlement', occurred_at: '2026-03-17T00:00:00Z', currency: 'USD', amount_major: 29 },
      // f3: paid day 48 (late, excluded from 30d rate), unexpired renewal due 2026-04-24 (> as_of)
      { event_id: 'p1_f3', entity_id: 'f3', event_type: 'first_settlement', occurred_at: '2026-03-25T00:00:00Z', currency: 'USD', amount_major: 29, renewal_due_at: '2026-04-24T00:00:00Z' },
      // f4: paid & refunded
      { event_id: 'p1_f4', entity_id: 'f4', event_type: 'first_settlement', occurred_at: '2026-02-12T00:00:00Z', currency: 'USD', amount_major: 29 },
      { event_id: 'rf_f4', entity_id: 'f4', event_type: 'refund_settled', occurred_at: '2026-02-18T00:00:00Z', currency: 'USD', amount_major: 29 },
      // f5: reused on Free without paying
      { event_id: 'u2_f5', entity_id: 'f5', event_type: 'second_usage_completed', occurred_at: '2026-03-04T00:00:00Z' },
    ]

    const report = evaluateCohortRetentionAndMargin(records, {
      dedup_unit: 'firm',
      product_model: 'subscription',
      window_start_at: '2026-02-01T00:00:00Z',
      window_end_at: '2026-04-15T00:00:00Z',
      as_of: '2026-04-15T00:00:00Z',
      variable_costs: {
        currency: 'USD',
        payment_fees: 8.5,
        ai_cost: null,
        sandbox_cost: 2,
        other_variable_cost: null,
      },
      concurrent_release_note: 'Homepage v1.2 shipped during window',
    })

    expect(report.excluded_counts).toEqual({
      duplicate_event_id: 1,
      qa: 1,
      demo: 1,
      internal: 0,
      outside_window: 0,
    })
    expect(report.funnel.matured_trial_denominator).toBe(5)
    expect(report.funnel.converted_within_window).toBe(2)
    expect(report.funnel.late_paid_after_window).toBe(1)
    expect(report.funnel.conversion_rate).toBe(0.4)
    expect(report.retention.reused_unpaid_entities).toBe(1) // f5
    expect(report.retention.paid_reused_entities).toBe(1) // f1 only
    expect(report.retention.renewal_due_entities).toBe(2) // f1 + f2 (f3 unexpired)
    expect(report.retention.renewal_settled_entities).toBe(2)
    expect(report.retention.unexpired_pending_renewal_entities).toBe(1) // f3
    expect(report.retention.reused_and_renewed_intersection).toBe(1) // f1 only (f2 renewed without reuse!)
    expect(report.retention.renewal_rate).toBe(1)
    expect(report.contribution_margin.is_net_profit).toBe(false)
    expect(report.contribution_margin.missing_cost_components).toEqual(['ai_cost', 'other_variable_cost'])
    expect(report.contribution_margin.gross_revenue).toBe(174) // 6 x $29
    expect(report.contribution_margin.refunds).toBe(29)
    expect(report.contribution_margin.known_variable_costs).toBe(10.5)
    expect(report.contribution_margin.contribution_margin).toBe(134.5)
    expect(report.priority_action.concurrent_release_interference).toBe('Homepage v1.2 shipped during window')
  })

  it('P2-02: marks renewal_status unmeasured when due denominator is 0', () => {
    const report = evaluateCohortRetentionAndMargin(
      [
        {
          event_id: 'p1',
          entity_id: 'f1',
          event_type: 'first_settlement',
          occurred_at: '2026-04-01T00:00:00Z',
          renewal_due_at: '2026-05-01T00:00:00Z',
          currency: 'USD',
          amount_major: 29,
        },
      ],
      {
        dedup_unit: 'account',
        window_start_at: '2026-04-01T00:00:00Z',
        window_end_at: '2026-04-20T00:00:00Z',
        as_of: '2026-04-15T00:00:00Z',
      },
    )
    expect(report.retention.renewal_due_entities).toBe(0)
    expect(report.retention.unexpired_pending_renewal_entities).toBe(1)
    expect(report.retention.renewal_rate).toBeNull()
    expect(report.retention.renewal_status).toBe('unmeasured')
  })

  it('P2-03: templates/tool-first/server/workspace.ts reuses commerce.getSession instead of duplicating raw accounts JOIN sessions SQL', () => {
    const workspaceSrc = readFileSync(
      resolve(process.cwd(), '../../templates/tool-first/server/workspace.ts'),
      'utf8',
    )
    expect(workspaceSrc).toContain("import { getSession } from './commerce.js'")
    expect(workspaceSrc).toContain('export function enabled(name: string)')
    expect(workspaceSrc).not.toContain('FROM accounts a JOIN sessions s ON')
  })
})
