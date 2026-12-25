import { describe, expect, it } from 'vitest'
import {
  ALWAYS_REQUIRE_HUMAN,
  APP_GRAPH_SCHEMA,
  AutonomyPolicySchema,
  EXIT_CODES,
  LoopLogEntrySchema,
  controlApiPath,
  projectApiPath,
} from '../index.js'

describe('Wave 0 frozen contracts', () => {
  it('enforces dual-scope dashboard API paths', () => {
    expect(projectApiPath('demo', 'sandbox', '/events/batch')).toBe(
      '/v1/projects/demo/environments/sandbox/events/batch',
    )
    expect(controlApiPath('/locks/acquire')).toBe('/v1/control/locks/acquire')
  })

  it('validates LoopLog with 8-enum failure_category and causal link', () => {
    const parsed = LoopLogEntrySchema.parse({
      log_id: 'llog-1',
      loop_id: 'L1_saas_qa_repair',
      workflow_id: 'wf-saas-qa-repair',
      project_id: 'example-audit',
      env: 'sandbox',
      ticket_id: 'TK-104',
      run_id: 'run-102',
      attempt_id: 'att-102-01',
      step_id: 'step_verify',
      phase: 'verify',
      graph_node_ids: ['page:/r/[token]', 'tracking_event:share_filter'],
      agent_id: 'visual-01',
      model_profile_id: 'vision-pro',
      duration_ms: 1200,
      outcome: 'completed',
      verdict: 'failed',
      failure_category: 'product_defect',
      failure_code: 'tracking_event_dropped_400',
      created_at: '2026-12-19T12:10:00Z',
    })
    expect(parsed.failure_category).toBe('product_defect')
    expect(parsed.caused_by_log_id).toBeNull()
  })

  it('enforces all 6 A4 hard guardrails and exit codes', () => {
    const policy = AutonomyPolicySchema.parse({ auto_release_allowlist: {} })
    expect(policy.always_require_human).toEqual([...ALWAYS_REQUIRE_HUMAN])
    expect(ALWAYS_REQUIRE_HUMAN).toHaveLength(6)
    expect(APP_GRAPH_SCHEMA).toBe('aisaas.app.graph/v1')
    expect(EXIT_CODES.GATE_FAILED).toBe(7)
    expect(EXIT_CODES.CONTRACT_CONFLICT).toBe(9)
  })
})
