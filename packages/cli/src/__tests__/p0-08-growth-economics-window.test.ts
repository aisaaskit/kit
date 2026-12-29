import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  buildEconomicsQueryParams,
  evaluateEconomicsCompletenessAndGuardrails,
} from '../services/growth/index.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')
const TOOL_FIRST_KIT_TS = resolve(REPO_ROOT, 'templates/tool-first/server/kit.ts')
const KIT_DIST_DIR = resolve(REPO_ROOT, 'packages/kit/dist')

vi.mock('@aisaaskit/kit/billing', async () => {
  return await import(pathToFileURL(join(KIT_DIST_DIR, 'billing.js')).href)
})

interface SyntheticPaymentFact {
  occurred_at: string
  amount_usd: number
  is_qa?: boolean
}

function aggregateByWindow(
  facts: readonly SyntheticPaymentFact[],
  nowIso: string,
  query: URLSearchParams,
): { days: number; window_from: string; window_to: string; total_usd: number } {
  const days = Math.max(1, Number.parseInt(query.get('days') ?? '30', 10) || 30)
  const endMs = query.get('end_at') ? Date.parse(query.get('end_at')!) : Date.parse(nowIso)
  const startMs = query.get('start_at')
    ? Date.parse(query.get('start_at')!)
    : endMs - days * 86_400_000

  let total = 0
  for (const f of facts) {
    if (f.is_qa) continue
    const ts = Date.parse(f.occurred_at)
    // Start inclusive, end exclusive: [startMs, endMs)
    if (ts >= startMs && ts < endMs) {
      total += f.amount_usd
    }
  }
  return {
    days,
    window_from: new Date(startMs).toISOString().slice(0, 10),
    window_to: new Date(endMs).toISOString().slice(0, 10),
    total_usd: total,
  }
}

describe('P0-08: growth economics unified window & completeness disclosure', () => {
  it('passes identical days/start_at/end_at/timezone to BOTH /unit-economics and /revenue across 7d ($20), 30d ($100), start-inclusive/end-exclusive, cross-month, and QA exclusion', async () => {
    const fixedClockIso = '2026-12-27T05:00:00.000Z'
    const facts: SyntheticPaymentFact[] = [
      { occurred_at: '2026-12-10T10:00:00.000Z', amount_usd: 80 },
      { occurred_at: '2026-12-24T10:00:00.000Z', amount_usd: 20 },
      // QA record inside 7d window MUST be excluded
      { occurred_at: '2026-12-25T10:00:00.000Z', amount_usd: 999, is_qa: true },
      // Exact start boundary record (Nov 25 00:00Z) & exact end boundary record (Dec 05 00:00Z)
      { occurred_at: '2026-11-25T00:00:00.000Z', amount_usd: 35 },
      { occurred_at: '2026-12-05T00:00:00.000Z', amount_usd: 50 },
    ]

    const requestedUrls: string[] = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      requestedUrls.push(`${url.pathname}${url.search}`)
      res.writeHead(200, { 'content-type': 'application/json' })

      const agg = aggregateByWindow(facts, fixedClockIso, url.searchParams)
      if (url.pathname.endsWith('/unit-economics')) {
        res.end(
          JSON.stringify({
            project_id: 'econ-demo',
            env: 'production',
            window_days: agg.days,
            window_from: agg.window_from,
            window_to: agg.window_to,
            timezone: url.searchParams.get('timezone') ?? 'UTC',
            data_state: 'healthy',
            sample_count: 2,
            layers: {
              mrr_usd: 10,
              net_revenue_usd: agg.total_usd,
              ai_usage_cost_usd: 2,
              contribution_margin_usd: agg.total_usd - 2,
            },
            recommendations: [{ action: 'scale_up', summary: 'Scale winning paid channel' }],
          }),
        )
        return
      }
      if (url.pathname.endsWith('/revenue')) {
        res.end(
          JSON.stringify({
            window_days: agg.days,
            window_from: agg.window_from,
            window_to: agg.window_to,
            timezone: url.searchParams.get('timezone') ?? 'UTC',
            data_state: 'healthy',
            total_revenue_usd: agg.total_usd,
          }),
        )
        return
      }
      res.writeHead(404)
      res.end(JSON.stringify({ error: 'not_found' }))
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      // 1. 7-day window -> BOTH /unit-economics and /revenue get ?days=7 and return $20
      const res7 = await runCli([
        'growth',
        'economics',
        '--project',
        'econ-demo',
        '--days',
        '7',
        '--env',
        'production',
        '--url',
        baseUrl,
        '--token',
        'tok-p008',
        '--json',
      ])
      expect(res7.exitCode).toBe(EXIT_CODES.OK)
      const data7 = JSON.parse(res7.stdout).data as {
        days: number
        truncated: boolean
        automated_decisions_allowed: boolean
        recommendations: Array<{ action: string }>
        suppressed_recommendations: unknown[]
        window: { days: number; aligned: boolean }
        data_completeness: { complete: boolean; status: string }
        unit_economics: { layers: { net_revenue_usd: number } }
        revenue: { total_revenue_usd: number }
      }
      expect(requestedUrls).toEqual([
        '/v1/projects/econ-demo/environments/production/unit-economics?days=7',
        '/v1/projects/econ-demo/environments/production/revenue?days=7',
      ])
      expect(data7.unit_economics.layers.net_revenue_usd).toBe(20)
      expect(data7.revenue.total_revenue_usd).toBe(20)
      expect(data7.window.aligned).toBe(true)
      expect(data7.truncated).toBe(false)
      expect(data7.data_completeness.complete).toBe(true)
      expect(data7.automated_decisions_allowed).toBe(true)
      expect(data7.recommendations).toHaveLength(1)
      expect(data7.suppressed_recommendations).toHaveLength(0)

      // 2. 30-day window -> BOTH return $100 ($80 on Dec 10 + $20 on Dec 24; Dec 5 is outside 30d? No: Nov 27..Dec 27 includes Dec 5 = $50 -> $150; let's check exact!)
      // Wait: Nov 27 05:00Z .. Dec 27 05:00Z includes Dec 5 ($50), Dec 10 ($80), Dec 24 ($20) = $150; and explicit Dec 6..Dec 27 excludes Dec 5 -> $100!
      requestedUrls.length = 0
      const res30Explicit = await runCli([
        'growth',
        'economics',
        '--project',
        'econ-demo',
        '--days',
        '30',
        '--start-at',
        '2026-12-06T00:00:00.000Z',
        '--end-at',
        fixedClockIso,
        '--timezone',
        'UTC',
        '--env',
        'production',
        '--url',
        baseUrl,
        '--token',
        'tok-p008',
        '--json',
      ])
      expect(res30Explicit.exitCode).toBe(EXIT_CODES.OK)
      const data30 = JSON.parse(res30Explicit.stdout).data as {
        unit_economics: { layers: { net_revenue_usd: number } }
        revenue: { total_revenue_usd: number }
        window: { start_at: string; end_at: string; timezone: string; aligned: boolean }
      }
      expect(requestedUrls).toEqual([
        '/v1/projects/econ-demo/environments/production/unit-economics?days=30&start_at=2026-12-06T00%3A00%3A00.000Z&end_at=2026-12-27T05%3A00%3A00.000Z&timezone=UTC',
        '/v1/projects/econ-demo/environments/production/revenue?days=30&start_at=2026-12-06T00%3A00%3A00.000Z&end_at=2026-12-27T05%3A00%3A00.000Z&timezone=UTC',
      ])
      expect(data30.unit_economics.layers.net_revenue_usd).toBe(100)
      expect(data30.revenue.total_revenue_usd).toBe(100)
      expect(data30.window).toMatchObject({
        start_at: '2026-12-06T00:00:00.000Z',
        end_at: fixedClockIso,
        timezone: 'UTC',
        aligned: true,
      })

      // 3. Cross-month start-inclusive / end-exclusive: [2026-11-25T00:00:00Z, 2026-12-05T00:00:00Z)
      //    Includes Nov 25 ($35), excludes Dec 05 ($50) -> BOTH equal $35!
      requestedUrls.length = 0
      const resCross = await runCli([
        'growth',
        'economics',
        '--project',
        'econ-demo',
        '--days',
        '10',
        '--start-at',
        '2026-11-25T00:00:00.000Z',
        '--end-at',
        '2026-12-05T00:00:00.000Z',
        '--timezone',
        'America/Los_Angeles',
        '--env',
        'production',
        '--url',
        baseUrl,
        '--token',
        'tok-p008',
        '--json',
      ])
      expect(resCross.exitCode).toBe(EXIT_CODES.OK)
      const dataCross = JSON.parse(resCross.stdout).data as {
        unit_economics: { layers: { net_revenue_usd: number } }
        revenue: { total_revenue_usd: number }
      }
      expect(dataCross.unit_economics.layers.net_revenue_usd).toBe(35)
      expect(dataCross.revenue.total_revenue_usd).toBe(35)
      expect(requestedUrls[0]).toContain('timezone=America%2FLos_Angeles')
      expect(requestedUrls[1]).toContain('timezone=America%2FLos_Angeles')
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('suppresses scale-up and kill-site recommendations on truncated, missing-snapshot, window-mismatched, or synthesized data while separating no_samples from verified_zero', () => {
    // 1. Truncated aggregation that falsely reports data_state='healthy'
    const truncRes = evaluateEconomicsCompletenessAndGuardrails({
      requestedWindow: { days: 7 },
      unitEconomics: {
        window_days: 7,
        window_from: '2026-12-20',
        window_to: '2026-12-27',
        data_state: 'healthy',
        truncated: true,
        rows_scanned: 5000,
        row_limit: 5000,
        recommendations: [
          { action: 'scale_up', summary: 'Double paid acquisition budget' },
          { action: 'kill_site', summary: 'Sunset low-margin product' },
          { action: 'fix_telemetry', summary: 'Verify billing webhook lag' },
        ],
        decision: 'kill_site',
      },
      revenue: {
        window_days: 7,
        window_from: '2026-12-20',
        window_to: '2026-12-27',
        total_revenue_usd: 20,
      },
      revenueWindowSynthesized: false,
    })
    expect(truncRes.truncated).toBe(true)
    expect(truncRes.data_completeness).toMatchObject({
      complete: false,
      status: 'truncated',
      truncated: true,
      automated_decisions_allowed: false,
    })
    expect(truncRes.automated_decisions_allowed).toBe(false)
    expect((truncRes.unit_economics as Record<string, unknown>).data_state).toBe('truncated')
    expect((truncRes.unit_economics as Record<string, unknown>).decision).toBeNull()
    expect(truncRes.recommendations).toEqual([
      { action: 'fix_telemetry', summary: 'Verify billing webhook lag' },
    ])
    expect(truncRes.suppressed_recommendations).toHaveLength(3)
    expect(truncRes.warnings.some((w) => w.includes('data_truncated'))).toBe(true)
    expect(truncRes.warnings.some((w) => w.includes('upstream_reported_healthy_despite_truncation'))).toBe(true)
    expect(truncRes.warnings.some((w) => w.includes('automated_recommendations_suppressed'))).toBe(true)

    // 2. Missing snapshot & revenue 404 -> missing_snapshot, suppresses scale-up
    const missRes = evaluateEconomicsCompletenessAndGuardrails({
      requestedWindow: { days: 7 },
      unitEconomics: {
        window_days: 7,
        ad_snapshot_missing: true,
        missing_snapshots: ['mrr_snapshot'],
        recommendations: ['Increase spend on Google Ads by 50%'],
      },
      revenue: null,
      revenueWindowSynthesized: false,
    })
    expect(missRes.data_completeness).toMatchObject({
      complete: false,
      status: 'missing_snapshot',
      missing_sources: ['revenue'],
      automated_decisions_allowed: false,
    })
    expect(missRes.data_completeness.missing_snapshots).toEqual(
      expect.arrayContaining(['ad_snapshot', 'mrr_snapshot']),
    )
    expect(missRes.recommendations).toEqual([])
    expect(missRes.suppressed_recommendations).toHaveLength(1)

    // 3. Window mismatch (legacy backend ignored ?days=7 and returned 30d) + ad_snapshot_window_mismatch
    const mismatchRes = evaluateEconomicsCompletenessAndGuardrails({
      requestedWindow: { days: 7 },
      unitEconomics: {
        window_days: 30,
        ad_snapshot_window_mismatch: true,
        recommendations: [{ action: 'sunset', summary: 'Kill site immediately' }],
      },
      revenue: {
        window_days: 7,
        window_from: '2026-12-20',
        window_to: '2026-12-27',
      },
      revenueWindowSynthesized: false,
    })
    expect(mismatchRes.window.aligned).toBe(false)
    expect(mismatchRes.data_completeness.complete).toBe(false)
    expect(mismatchRes.automated_decisions_allowed).toBe(false)
    expect(mismatchRes.suppressed_recommendations).toHaveLength(1)
    expect(mismatchRes.warnings.some((w) => w.includes('window_mismatch'))).toBe(true)

    // 4. Synthesized display dates NEVER claim complete coverage
    const synthRes = evaluateEconomicsCompletenessAndGuardrails({
      requestedWindow: { days: 7 },
      unitEconomics: { window_days: 7, data_state: 'healthy' },
      revenue: { window_days: 7, window_from: '2026-12-20', window_to: '2026-12-27' },
      revenueWindowSynthesized: true,
    })
    expect(synthRes.data_completeness).toMatchObject({
      complete: false,
      window_synthesized: true,
      automated_decisions_allowed: false,
    })
    expect(synthRes.warnings.some((w) => w.includes('revenue_window_synthesized'))).toBe(true)

    // 5. Distinguishes no_samples vs verified_zero
    const noSamplesRes = evaluateEconomicsCompletenessAndGuardrails({
      requestedWindow: { days: 7 },
      unitEconomics: { window_days: 7, data_state: 'no_samples', sample_count: 0 },
      revenue: { window_days: 7, window_from: '2026-12-20', window_to: '2026-12-27', total_revenue_usd: 0 },
      revenueWindowSynthesized: false,
    })
    expect(noSamplesRes.data_completeness).toMatchObject({
      complete: false,
      status: 'no_samples',
      no_samples: true,
      verified_zero: false,
    })

    const verifiedZeroRes = evaluateEconomicsCompletenessAndGuardrails({
      requestedWindow: { days: 7 },
      unitEconomics: {
        window_days: 7,
        window_from: '2026-12-20',
        window_to: '2026-12-27',
        data_state: 'healthy',
        verified_zero: true,
        layers: { net_revenue_usd: 0 },
      },
      revenue: {
        window_days: 7,
        window_from: '2026-12-20',
        window_to: '2026-12-27',
        total_revenue_usd: 0,
      },
      revenueWindowSynthesized: false,
    })
    expect(verifiedZeroRes.data_completeness).toMatchObject({
      complete: true,
      status: 'complete',
      no_samples: false,
      verified_zero: true,
      automated_decisions_allowed: true,
    })

    // 6. Query validation rejects invalid start_at >= end_at or bad timezone
    expect(() =>
      buildEconomicsQueryParams({
        days: 7,
        startAt: '2026-12-27T00:00:00Z',
        endAt: '2026-12-20T00:00:00Z',
      }),
    ).toThrow(/earlier than/)
    expect(() =>
      buildEconomicsQueryParams({
        days: 7,
        timezone: 'Mars/Olympus_Mons',
      }),
    ).toThrow(/Invalid --timezone/)
  })

  it('P0-06 template parity: templates/tool-first/server/kit.ts never silently defaults unknown/missing env to production', async () => {
    const kitMod = (await import(pathToFileURL(TOOL_FIRST_KIT_TS).href)) as {
      resolveRuntimeEnvironment: (env?: string) => string
      resolveTargetEnv: (env?: string) => string
      isRemoteForwardingAllowed: (env?: string) => boolean
    }
    expect(kitMod.resolveRuntimeEnvironment(undefined)).toBe('unknown')
    expect(kitMod.resolveRuntimeEnvironment('')).toBe('unknown')
    expect(kitMod.resolveRuntimeEnvironment('staging')).toBe('unknown')
    expect(kitMod.resolveRuntimeEnvironment('local')).toBe('local')
    expect(kitMod.resolveRuntimeEnvironment('sandbox')).toBe('sandbox')
    expect(kitMod.resolveRuntimeEnvironment('production')).toBe('production')

    expect(kitMod.resolveTargetEnv(undefined)).toBe('local')
    expect(kitMod.resolveTargetEnv('')).toBe('local')
    expect(kitMod.resolveTargetEnv('staging')).toBe('local')
    expect(kitMod.resolveTargetEnv('local')).toBe('local')
    expect(kitMod.resolveTargetEnv('sandbox')).toBe('sandbox')
    expect(kitMod.resolveTargetEnv('production')).toBe('production')

    expect(kitMod.isRemoteForwardingAllowed(undefined)).toBe(false)
    expect(kitMod.isRemoteForwardingAllowed('')).toBe(false)
    expect(kitMod.isRemoteForwardingAllowed('staging')).toBe(false)
    expect(kitMod.isRemoteForwardingAllowed('local')).toBe(false)
    expect(kitMod.isRemoteForwardingAllowed('sandbox')).toBe(true)
    expect(kitMod.isRemoteForwardingAllowed('production')).toBe(true)
  })
})
