import { describe, expect, it } from 'vitest'
import {
  buildWalkthroughPassSummary,
  evaluateWalkthroughProdGuard,
  type WalkthroughJourneySummaryInput,
} from '../services/project/qa/prod-guard.js'

describe('evaluateWalkthroughProdGuard', () => {
  it('allows high-risk write endpoints in local and sandbox environments without blocking', () => {
    const highRiskCases = [
      { method: 'POST', endpointOrPath: '/api/billing/checkout' },
      { method: 'DELETE', endpointOrPath: '/api/items/1' },
      { method: 'POST', endpointOrPath: '/api/notify/send-email' },
      { method: 'POST', endpointOrPath: '/api/admin/reset-db', risk: 'destructive' },
      { action: 'submit', method: 'POST', endpointOrPath: '/api/jobs', risk: 'stress' },
    ]

    for (const env of ['local', 'sandbox'] as const) {
      for (const item of highRiskCases) {
        const decision = evaluateWalkthroughProdGuard({ env, ...item })
        expect(decision).toEqual({ blocked: false })
      }
    }
  })

  it('never false-blocks read-only page visits or GET/HEAD checks in production', () => {
    const readOnlyCases = [
      { action: 'visit', endpointOrPath: '/billing' },
      { action: 'visit', endpointOrPath: '/billing/portal' },
      { action: 'visit', endpointOrPath: '/pricing' },
      { action: 'visit', endpointOrPath: '/account' },
      { action: 'visit', endpointOrPath: '/checkout/success?session_id=cs_live_123' },
      { action: 'visit', endpointOrPath: '/games/chaos-alchemy' },
      { method: 'GET', endpointOrPath: '/api/health' },
      { method: 'GET', endpointOrPath: '/api/billing/config' },
      { method: 'GET', endpointOrPath: '/checkout/success' },
      { method: 'HEAD', endpointOrPath: '/pricing' },
    ]

    for (const item of readOnlyCases) {
      const decision = evaluateWalkthroughProdGuard({ env: 'production', ...item })
      expect(decision, `Expected ${JSON.stringify(item)} not to be blocked`).toEqual({
        blocked: false,
      })
    }
  })

  it('blocks production billing mutations, destructive writes, external sends, and stress workloads with PROD_GUARD_STOPPED', () => {
    const checkoutDecision = evaluateWalkthroughProdGuard({
      env: 'production',
      action: 'submit',
      method: 'POST',
      endpointOrPath: '/api/billing/checkout',
      payload: { plan: 'pro' },
    })
    expect(checkoutDecision.blocked).toBe(true)
    expect(checkoutDecision.category).toBe('billing_mutation')
    expect(checkoutDecision.reason_code).toBe('PROD_GUARD_STOPPED')
    expect(checkoutDecision.matched_token).toBe('/checkout')
    expect(checkoutDecision.detail).toMatch(/^Production guard stopped billing_mutation/)

    const deleteDecision = evaluateWalkthroughProdGuard({
      env: 'production',
      method: 'DELETE',
      endpointOrPath: '/api/items/1',
    })
    expect(deleteDecision).toMatchObject({
      blocked: true,
      category: 'destructive_write',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: 'HTTP DELETE',
    })

    const purgeDecision = evaluateWalkthroughProdGuard({
      env: 'production',
      action: 'submit',
      method: 'POST',
      endpointOrPath: '/api/admin/reset-db',
    })
    expect(purgeDecision).toMatchObject({
      blocked: true,
      category: 'destructive_write',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: '/reset-db',
    })

    const emailDecision = evaluateWalkthroughProdGuard({
      env: 'production',
      method: 'POST',
      endpointOrPath: '/api/notify/send-email',
      payload: { to: 'customer@example.com' },
    })
    expect(emailDecision).toMatchObject({
      blocked: true,
      category: 'external_send',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: 'send-email',
    })

    const payloadOutboundDecision = evaluateWalkthroughProdGuard({
      env: 'production',
      action: 'submit',
      method: 'POST',
      endpointOrPath: '/api/rpc',
      payload: { action: 'mass_notify' },
    })
    expect(payloadOutboundDecision).toMatchObject({
      blocked: true,
      category: 'external_send',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: 'mass_notify',
    })

    const riskStressDecision = evaluateWalkthroughProdGuard({
      env: 'production',
      action: 'visit',
      endpointOrPath: '/pricing',
      risk: 'stress',
    })
    expect(riskStressDecision).toMatchObject({
      blocked: true,
      category: 'stress_workload',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: 'stress',
    })

    const concurrencyStressDecision = evaluateWalkthroughProdGuard({
      env: 'production',
      action: 'visit',
      endpointOrPath: '/api/health',
      payload: { concurrency: 16 },
    })
    expect(concurrencyStressDecision).toMatchObject({
      blocked: true,
      category: 'stress_workload',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: 'concurrency>1',
    })

    const pathChaosDecision = evaluateWalkthroughProdGuard({
      env: 'production',
      method: 'POST',
      endpointOrPath: '/api/debug/fault-injection',
    })
    expect(pathChaosDecision).toMatchObject({
      blocked: true,
      category: 'stress_workload',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: 'fault-injection',
    })
  })

  it('does not false-block explicitly read-only compute POST endpoints with partial substring overlaps in production', () => {
    const benignWriteCases = [
      {
        action: 'submit',
        method: 'POST',
        endpointOrPath: '/api/extract',
        risk: 'readonly',
        payload: { text: 'The radio broadcast discussed stress relief and EV charger stations.' },
      },
      {
        action: 'submit',
        method: 'POST',
        endpointOrPath: '/api/canvas/drag-and-drop',
        risk: 'read_only',
        payload: { concurrency: 1 },
      },
      {
        action: 'submit',
        method: 'POST',
        endpointOrPath: '/api/ev-charger/estimate',
        risk: 'read-only',
        payload: { kw: 22 },
      },
    ]

    for (const item of benignWriteCases) {
      const decision = evaluateWalkthroughProdGuard({ env: 'production', ...item })
      expect(decision, `Expected benign read-only compute ${item.endpointOrPath} to pass`).toEqual({
        blocked: false,
      })
    }

    // risk: 'readonly' must NEVER bypass explicit billing/destructive/external-send/stress checks
    const readonlyCheckout = evaluateWalkthroughProdGuard({
      env: 'production',
      action: 'submit',
      method: 'POST',
      endpointOrPath: '/api/billing/checkout',
      risk: 'readonly',
    })
    expect(readonlyCheckout).toMatchObject({
      blocked: true,
      category: 'billing_mutation',
      reason_code: 'PROD_GUARD_STOPPED',
    })
  })

  it('fails closed on unannotated production mutations, unknown risk tags, URL-encoded/query/camelCase/GraphQL bypasses, and array stuffing', () => {
    // Unannotated POST / PUT / PATCH / submit actions default-deny as prod_mutation
    expect(
      evaluateWalkthroughProdGuard({
        env: 'production',
        method: 'POST',
        endpointOrPath: '/api/orders',
        payload: { sku: 'pro-seat' },
      }),
    ).toMatchObject({
      blocked: true,
      category: 'prod_mutation',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: 'POST',
    })

    expect(
      evaluateWalkthroughProdGuard({
        env: 'production',
        method: 'PUT',
        endpointOrPath: '/api/profile',
        payload: { displayName: 'QA' },
      }),
    ).toMatchObject({
      blocked: true,
      category: 'prod_mutation',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: 'PUT',
    })

    // Unknown or typo non-empty risk tags fail-closed as prod_mutation
    for (const riskTag of ['high', 'mutation', 'critical', 'billing_mutations']) {
      expect(
        evaluateWalkthroughProdGuard({
          env: 'production',
          action: 'visit',
          method: 'GET',
          endpointOrPath: '/pricing',
          risk: riskTag,
        }),
      ).toMatchObject({
        blocked: true,
        category: 'prod_mutation',
        reason_code: 'PROD_GUARD_STOPPED',
        matched_token: riskTag,
      })
    }

    // URL-encoded path segment bypass: /api/billing/%63heckout
    expect(
      evaluateWalkthroughProdGuard({
        env: 'production',
        action: 'submit',
        method: 'POST',
        endpointOrPath: '/api/billing/%63heckout',
      }),
    ).toMatchObject({
      blocked: true,
      category: 'billing_mutation',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: '/checkout',
    })

    // Query parameter & punctuation delimiters: POST /api/rpc?op=delete, user.delete, billing:checkout, createCheckoutSession
    expect(
      evaluateWalkthroughProdGuard({
        env: 'production',
        action: 'submit',
        method: 'POST',
        endpointOrPath: '/api/rpc?op=delete',
      }),
    ).toMatchObject({
      blocked: true,
      category: 'destructive_write',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: '/delete',
    })

    expect(
      evaluateWalkthroughProdGuard({
        env: 'production',
        action: 'submit',
        method: 'POST',
        endpointOrPath: '/api/rpc',
        payload: { action: 'user.delete' },
      }),
    ).toMatchObject({
      blocked: true,
      category: 'destructive_write',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: '/delete',
    })

    expect(
      evaluateWalkthroughProdGuard({
        env: 'production',
        action: 'submit',
        method: 'POST',
        endpointOrPath: '/api/rpc',
        payload: { action: 'billing:checkout' },
      }),
    ).toMatchObject({
      blocked: true,
      category: 'billing_mutation',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: '/checkout',
    })

    expect(
      evaluateWalkthroughProdGuard({
        env: 'production',
        action: 'submit',
        method: 'POST',
        endpointOrPath: '/api/rpc',
        payload: { operationName: 'createCheckoutSession' },
      }),
    ).toMatchObject({
      blocked: true,
      category: 'billing_mutation',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: '/checkout',
    })

    // GraphQL mutations: destructive and generic mutations both blocked
    expect(
      evaluateWalkthroughProdGuard({
        env: 'production',
        action: 'submit',
        method: 'POST',
        endpointOrPath: '/api/graphql',
        payload: { query: 'mutation { deleteAccount(id: "42") { ok } }' },
      }),
    ).toMatchObject({
      blocked: true,
      category: 'destructive_write',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: '/delete',
    })

    expect(
      evaluateWalkthroughProdGuard({
        env: 'production',
        action: 'submit',
        method: 'POST',
        endpointOrPath: '/api/graphql',
        risk: 'readonly',
        payload: { query: 'mutation UpdateBio { updateProfile(bio: "hi") { id } }' },
      }),
    ).toMatchObject({
      blocked: true,
      category: 'prod_mutation',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: 'graphql_mutation',
    })

    // 250-item array stuffing must NOT exhaust budget before inspecting sibling action / concurrency keys
    const stuffedResetPayload = {
      items: Array.from({ length: 250 }, (_, i) => ({ id: i, label: `row-${i}` })),
      action: 'reset-db',
    }
    expect(
      evaluateWalkthroughProdGuard({
        env: 'production',
        action: 'submit',
        method: 'POST',
        endpointOrPath: '/api/rpc',
        risk: 'readonly',
        payload: stuffedResetPayload,
      }),
    ).toMatchObject({
      blocked: true,
      category: 'destructive_write',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: '/reset-db',
    })

    const stuffedStressPayload = {
      items: Array.from({ length: 250 }, (_, i) => `item-${i}`),
      concurrency: 64,
    }
    expect(
      evaluateWalkthroughProdGuard({
        env: 'production',
        action: 'submit',
        method: 'POST',
        endpointOrPath: '/api/extract',
        risk: 'readonly',
        payload: stuffedStressPayload,
      }),
    ).toMatchObject({
      blocked: true,
      category: 'stress_workload',
      reason_code: 'PROD_GUARD_STOPPED',
      matched_token: 'concurrency>1',
    })
  })

  it('explicitly permits production writes when allowProdWrite is true', () => {
    const decision = evaluateWalkthroughProdGuard({
      env: 'production',
      action: 'submit',
      method: 'POST',
      endpointOrPath: '/api/billing/checkout',
      risk: 'billing_mutation',
      allowProdWrite: true,
    })
    expect(decision).toEqual({ blocked: false })
  })
})

describe('buildWalkthroughPassSummary', () => {
  it('returns pass_rate: null and business_passed: false when all journeys are not_evaluated or empty', () => {
    const journeys: WalkthroughJourneySummaryInput[] = [
      { id: 'j_route_filtered_1', status: 'skipped' },
      {
        id: 'j_route_filtered_2',
        status: 'skipped',
        verification_status: 'not_evaluated',
      },
    ]

    const summary = buildWalkthroughPassSummary({
      journeys,
      runtimeVerified: true,
    })

    expect(summary.selected_count).toBe(0)
    expect(summary.not_evaluated_count).toBe(2)
    expect(summary.not_evaluated_journeys).toEqual(['j_route_filtered_1', 'j_route_filtered_2'])
    expect(summary.pass_rate_denominator).toBe(0)
    expect(summary.pass_rate).toBeNull()
    expect(summary.business_verdict).toBe('not_evaluated')
    expect(summary.business_passed).toBe(false)
  })

  it('keeps STATIC_ONLY_UNVERIFIED and PROD_GUARD_STOPPED journeys in denominator and prevents false pass', () => {
    const staticSummary = buildWalkthroughPassSummary({
      runtimeVerified: false,
      journeys: [
        {
          id: 'j_static_1',
          status: 'passed',
          verification_status: 'unverified',
          unverified_reason: 'STATIC_ONLY_UNVERIFIED',
          detail: 'AppGraph nodes checked without live runtime',
        },
      ],
    })

    expect(staticSummary.selected_count).toBe(1)
    expect(staticSummary.passed_count).toBe(0)
    expect(staticSummary.unverified_count).toBe(1)
    expect(staticSummary.pass_rate_denominator).toBe(1)
    expect(staticSummary.pass_rate).toBe(0)
    expect(staticSummary.business_verdict).toBe('unverified')
    expect(staticSummary.business_passed).toBe(false)
    expect(staticSummary.protection_stops).toEqual([
      {
        id: 'j_static_1',
        reason_code: 'STATIC_ONLY_UNVERIFIED',
        detail: 'AppGraph nodes checked without live runtime',
      },
    ])

    const prodGuardSummary = buildWalkthroughPassSummary({
      runtimeVerified: true,
      journeys: [
        { id: 'j_landing', status: 'passed', verification_status: 'passed' },
        { id: 'j_pricing', status: 'passed', verification_status: 'passed' },
        {
          id: 'j_checkout_submit',
          status: 'skipped',
          verification_status: 'unverified',
          unverified_reason: 'PROD_GUARD_STOPPED',
          detail: 'Production guard stopped billing_mutation on POST submit /api/billing/checkout',
        },
        {
          id: 'j_out_of_scope',
          status: 'skipped',
        },
      ],
    })

    expect(prodGuardSummary.not_evaluated_journeys).toEqual(['j_out_of_scope'])
    expect(prodGuardSummary.selected_journeys).toEqual([
      'j_landing',
      'j_pricing',
      'j_checkout_submit',
    ])
    expect(prodGuardSummary.selected_count).toBe(3)
    expect(prodGuardSummary.evaluated_count).toBe(2)
    expect(prodGuardSummary.passed_count).toBe(2)
    expect(prodGuardSummary.unverified_count).toBe(1)
    expect(prodGuardSummary.pass_rate_denominator).toBe(3)
    expect(prodGuardSummary.pass_rate).toBe(0.6667)
    expect(prodGuardSummary.business_verdict).toBe('unverified')
    expect(prodGuardSummary.business_passed).toBe(false)
    expect(prodGuardSummary.protection_stops).toEqual([
      {
        id: 'j_checkout_submit',
        reason_code: 'PROD_GUARD_STOPPED',
        detail: 'Production guard stopped billing_mutation on POST submit /api/billing/checkout',
      },
    ])
  })

  it('distinguishes failed, issues_found, unverified (!runtimeVerified), and passed verdicts strictly', () => {
    const failedSummary = buildWalkthroughPassSummary({
      runtimeVerified: true,
      extraIssuesCount: 2,
      journeys: [
        { id: 'j_ok', status: 'passed' },
        { id: 'j_broken', status: 'failed' },
      ],
    })
    expect(failedSummary.business_verdict).toBe('failed')
    expect(failedSummary.business_passed).toBe(false)
    expect(failedSummary.pass_rate).toBe(0.5)

    const issuesSummary = buildWalkthroughPassSummary({
      runtimeVerified: true,
      extraIssuesCount: 1,
      journeys: [{ id: 'j_ok', status: 'passed' }],
    })
    expect(issuesSummary.business_verdict).toBe('issues_found')
    expect(issuesSummary.business_passed).toBe(false)
    expect(issuesSummary.pass_rate).toBe(1)

    const noRuntimeSummary = buildWalkthroughPassSummary({
      runtimeVerified: false,
      journeys: [{ id: 'j_ok', status: 'passed' }],
    })
    expect(noRuntimeSummary.business_verdict).toBe('unverified')
    expect(noRuntimeSummary.business_passed).toBe(false)

    const passedSummary = buildWalkthroughPassSummary({
      runtimeVerified: true,
      journeys: [
        { id: 'j_home', status: 'passed', verification_status: 'passed' },
        { id: 'j_tool', status: 'passed' },
      ],
    })
    expect(passedSummary.selected_count).toBe(2)
    expect(passedSummary.evaluated_count).toBe(2)
    expect(passedSummary.passed_count).toBe(2)
    expect(passedSummary.failed_count).toBe(0)
    expect(passedSummary.unverified_count).toBe(0)
    expect(passedSummary.pass_rate_denominator).toBe(2)
    expect(passedSummary.pass_rate).toBe(1)
    expect(passedSummary.execution_completed).toBe(true)
    expect(passedSummary.business_verdict).toBe('passed')
    expect(passedSummary.business_passed).toBe(true)
    expect(passedSummary.protection_stops).toEqual([])
  })

  it('honors explicit verification_status precedence over legacy status and handles selected_count === 0 with extra issues/unverified', () => {
    // UNSUPPORTED_STEP_ACTION carries legacy status: 'failed' + explicit verification_status: 'unverified'
    const unsupportedSummary = buildWalkthroughPassSummary({
      runtimeVerified: true,
      journeys: [
        { id: 'j_home', status: 'passed', verification_status: 'passed' },
        {
          id: 'j_unsupported',
          status: 'failed',
          verification_status: 'unverified',
          unverified_reason: 'UNSUPPORTED_STEP_ACTION',
          detail: 'Unsupported step action hover_magic',
        },
      ],
    })
    expect(unsupportedSummary.failed_journeys).toEqual([])
    expect(unsupportedSummary.unverified_journeys).toEqual(['j_unsupported'])
    expect(unsupportedSummary.protection_stops).toEqual([
      {
        id: 'j_unsupported',
        reason_code: 'UNSUPPORTED_STEP_ACTION',
        detail: 'Unsupported step action hover_magic',
      },
    ])
    expect(unsupportedSummary.business_verdict).toBe('unverified')
    expect(unsupportedSummary.business_passed).toBe(false)

    // Explicit verification_status: 'failed' still counts as failed even if legacy status is 'passed'
    const explicitFailSummary = buildWalkthroughPassSummary({
      runtimeVerified: true,
      journeys: [{ id: 'j_explicit_fail', status: 'passed', verification_status: 'failed' }],
    })
    expect(explicitFailSummary.failed_journeys).toEqual(['j_explicit_fail'])
    expect(explicitFailSummary.business_verdict).toBe('failed')

    // selected_count === 0 with extraIssuesCount > 0 -> issues_found
    const zeroSelectedIssues = buildWalkthroughPassSummary({
      runtimeVerified: true,
      extraIssuesCount: 1,
      extraUnverifiedCount: 2,
      journeys: [{ id: 'j_skipped', status: 'skipped', verification_status: 'not_evaluated' }],
    })
    expect(zeroSelectedIssues.selected_count).toBe(0)
    expect(zeroSelectedIssues.business_verdict).toBe('issues_found')
    expect(zeroSelectedIssues.business_passed).toBe(false)

    // selected_count === 0 with extraUnverifiedCount > 0 -> unverified
    const zeroSelectedUnverified = buildWalkthroughPassSummary({
      runtimeVerified: true,
      extraUnverifiedCount: 1,
      journeys: [],
    })
    expect(zeroSelectedUnverified.selected_count).toBe(0)
    expect(zeroSelectedUnverified.business_verdict).toBe('unverified')
    expect(zeroSelectedUnverified.business_passed).toBe(false)
  })
})
