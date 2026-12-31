import { describe, expect, it } from 'vitest'
import * as core from '@aisaaskit/core'
import {
  CLI_ERROR_CODES,
  DualFlywheelAcquisitionTypeSchema,
  DualFlywheelAttributionRowSchema,
  DualFlywheelFunnelSplitSchema,
  DualFlywheelReconciliationSummarySchema,
  EXIT_CODES,
  NON_RETURN_EMAIL_EVENTS,
  OWN_INPUT_PREVIEW_EVENTS,
  RECONCILING_REQUIRED,
  ReportsIndexPayloadSchema,
  SAMPLE_VIEW_EVENTS,
} from '../index.js'
import * as cliSubpath from '../cli.js'
import * as dashboardApiSubpath from '../dashboard-api.js'

describe('@aisaaskit/contracts: dual-flywheel & RECONCILING_REQUIRED additive contracts', () => {
  it('exports RECONCILING_REQUIRED without modifying numeric EXIT_CODES values', () => {
    expect(RECONCILING_REQUIRED).toBe('RECONCILING_REQUIRED')
    expect(CLI_ERROR_CODES.RECONCILING_REQUIRED).toBe('RECONCILING_REQUIRED')
    expect(cliSubpath.RECONCILING_REQUIRED).toBe('RECONCILING_REQUIRED')
    expect(cliSubpath.CLI_ERROR_CODES.RECONCILING_REQUIRED).toBe('RECONCILING_REQUIRED')

    expect(EXIT_CODES).toEqual({
      OK: 0,
      EXECUTION_FAILED: 1,
      INVALID_ARGS: 2,
      CAPABILITY_UNAVAILABLE: 3,
      AWAITING_AUTH: 4,
      TIMEOUT: 5,
      FORBIDDEN: 6,
      GATE_FAILED: 7,
      BUDGET_EXCEEDED: 8,
      CONTRACT_CONFLICT: 9,
    })
  })

  it('re-exports core dual-flywheel event helper constants identically', () => {
    expect(SAMPLE_VIEW_EVENTS).toBe(core.SAMPLE_VIEW_EVENTS)
    expect(OWN_INPUT_PREVIEW_EVENTS).toBe(core.OWN_INPUT_PREVIEW_EVENTS)
    expect(NON_RETURN_EMAIL_EVENTS).toBe(core.NON_RETURN_EMAIL_EVENTS)
  })

  it('validates additive dual-flywheel Dashboard API Zod schemas', () => {
    expect(DualFlywheelAcquisitionTypeSchema.options).toEqual([
      'seo',
      'geo',
      'directory',
      'social',
      'community_reply',
      'outreach',
      'user_share',
      'hub_referral',
      'mcp',
      'chrome_extension',
      'email',
      'paid',
      'direct',
      'other',
    ])
    expect(dashboardApiSubpath.DualFlywheelAcquisitionTypeSchema).toBe(
      DualFlywheelAcquisitionTypeSchema,
    )

    const split = DualFlywheelFunnelSplitSchema.parse({
      visitors: 100,
      sample_viewed_visitors: 65,
      own_input_preview_visitors: 28,
      paid_visitors: 3,
      sample_to_own_input_rate: 0.4308,
      own_input_rate: 0.28,
    })
    expect(split.sample_viewed_visitors).toBe(65)
    expect(split.own_input_preview_visitors).toBe(28)
    expect(
      DualFlywheelFunnelSplitSchema.safeParse({
        visitors: 10,
        sample_viewed_visitors: 5,
        own_input_preview_visitors: 2,
        own_input_rate: 1.5,
      }).success,
    ).toBe(false)

    const row = DualFlywheelAttributionRowSchema.parse({
      acquisition_type: 'hub_referral',
      utm_source: 'aisaaskit_hub',
      utm_content: 'shopify_checkout_benchmark',
      placement: 'hub_card',
      visitors: 42,
      sample_viewed: 30,
      own_input_preview_done: 14,
      signups: 5,
      paid_conversions: 1,
      revenue_usd: 19,
    })
    expect(row.acquisition_type).toBe('hub_referral')

    const reconcile = DualFlywheelReconciliationSummarySchema.parse({
      status: 'reconciling_required',
      error_code: RECONCILING_REQUIRED,
      unreconciled_count: 2,
      checked_at: '2026-12-30T12:00:00.000Z',
    })
    expect(reconcile.error_code).toBe('RECONCILING_REQUIRED')
    expect(
      DualFlywheelReconciliationSummarySchema.safeParse({
        status: 'reconciling_required',
        error_code: 'OTHER',
        checked_at: '2026-12-30T12:00:00.000Z',
      }).success,
    ).toBe(false)

    const reportsIndex = ReportsIndexPayloadSchema.parse({
      generated_at: '2026-12-30T12:00:00.000Z',
      site: {
        project_id: 'demo-audit',
        name: 'DemoAudit',
        origin: 'https://demoaudit.example.com',
      },
      count: 1,
      reports: [
        {
          id: 'rpt_01',
          title: 'Shopify Checkout Benchmark',
          url: 'https://demoaudit.example.com/r/tok_abc',
          score: 86,
          verdict: 'Needs Fixes',
          tags: ['shopify', 'checkout'],
        },
      ],
    })
    expect(reportsIndex.schema_version).toBe(1)
    expect(reportsIndex.reports).toHaveLength(1)
  })
})
