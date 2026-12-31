import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES, GlobalLockAcquireSchema } from '@aisaaskit/contracts'
import {
  analyzePromotionGap,
  buildSeoMatrixSiteRow,
  classifyCandidateAgainstSite,
  clusterCandidates,
  computePromotionRoi,
  detectIndexNowKeyInDirs,
  executeIndexNowPush,
  executeKeywordExpand,
  fetchSitemapUrls,
  generatePromotionKit,
  parseEd25519PrivateKey,
  parseSitemapEntries,
  parseSitemapXmlUrls,
  probeLiveSiteSeoSignals,
  resolvePromoteAppContext,
  runCli,
  runPromoteMcpRegistry,
  runPromoteRadar,
  deriveEd25519PublicKeyBase64,
  type KeywordCandidate,
  type PromoteAppContext,
} from '../index.js'
import {
  buildEconomicsQueryParams,
  computeMcpFunnel,
  detectCwsBotInstallInflation,
  evaluateCohortRetentionAndMargin,
  evaluateEconomicsCompletenessAndGuardrails,
} from '../services/growth/index.js'
import {
  callOpenSeoMcpTool,
  fetchAllTrackedKeywords,
  filterActiveDomainRankTrackers,
  parseOpenSeoMcpPayload,
  resolveOpenSeoProjectByDomain,
} from '../services/growth/openseo-mcp.js'
import { executeOpenSeoRun } from '../services/growth/openseo-run.js'
import { executeOpenSeoInit } from '../services/growth/openseo-init.js'

const tempDirs: string[] = []
const activeServers: Server[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string }> {
  const server = createServer(handler)
  activeServers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as AddressInfo
  return { server, url: `http://127.0.0.1:${addr.port}` }
}

afterEach(async () => {
  vi.unstubAllGlobals()
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!
    await new Promise<void>((r) => srv.close(() => r()))
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('1. Contracts: GlobalLockAcquireSchema ttl_seconds up to 30d', () => {
  it('allows 14d canary_mutex (1209600s) and 30d max (2592000s) while rejecting >30d and preserving default', () => {
    const base = {
      lock_key: 'exp:demo:canary',
      kind: 'canary_mutex' as const,
      project_id: 'demo',
      holder_runner_id: 'runner-1',
      holder_agent_id: 'agent-1',
    }
    expect(GlobalLockAcquireSchema.parse(base).ttl_seconds).toBe(300)
    expect(GlobalLockAcquireSchema.parse({ ...base, ttl_seconds: 1209600 }).ttl_seconds).toBe(1209600)
    expect(GlobalLockAcquireSchema.parse({ ...base, ttl_seconds: 2592000 }).ttl_seconds).toBe(2592000)
    expect(() => GlobalLockAcquireSchema.parse({ ...base, ttl_seconds: 2592001 })).toThrow()
  })
})

describe('2. audit-diagnose.ts: --days validation, breakdown shapes, CWS/MCP, execution.mode, direct routes', () => {
  it('rejects out-of-range --days (-5, 0, 99999) with INVALID_FLAG_VALUE exit code 2', async () => {
    for (const badDays of ['-5', '0', '99999', '7.5']) {
      const res = await runCli([
        'growth',
        'audit',
        '--days',
        badDays,
        '--env',
        'production',
        '--url',
        'https://dash.test',
        '--token',
        'tok',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(res.stdout).error.code).toBe('INVALID_FLAG_VALUE')
    }
  })

  it('normalizes breakdown rows for --by ai/mcp/error, forwards --limit, and computes mcp_funnel accurately', async () => {
    const seenUrls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      seenUrls.push(url)
      if (url.includes('/breakdown?by=ai_referrals')) {
        return Response.json({
          by: 'ai_referrals',
          window_days: 7,
          by_source: [{ source: 'chatgpt.com', visitors: 25, conversions: 5 }],
          top_landings: [{ path: '/tool', visitors: 20 }],
        })
      }
      if (url.includes('/mcp?')) {
        return Response.json({
          window_days: 7,
          by_method: [
            { method: 'initialize', calls: 10 },
            { method: 'tools/list', calls: 10 },
            { method: 'tools/call', calls: 8 },
          ],
          by_tool: [
            { tool: 'search_docs', calls: 5, ok: 4, err: 1 },
            { tool: 'scaffold', calls: 3, ok: 3, err: 0 },
          ],
        })
      }
      if (url.includes('/errors?')) {
        return Response.json({
          window_days: 7,
          open_findings: [{ id: 'f1', code: 'E_OPEN' }],
          event_failures: [{ id: 'ev1', code: 'E_EVENT' }],
          snapshot_error_breakdown: [{ bucket: 'gsc', count: 2 }],
        })
      }
      return new Response('not found', { status: 404 })
    })

    const aiRes = await runCli([
      'growth', 'breakdown', '--project', 'demo', '--by', 'ai', '--days', '7', '--limit', '10',
      '--env', 'production', '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(aiRes.exitCode).toBe(EXIT_CODES.OK)
    const aiData = JSON.parse(aiRes.stdout).data
    expect(aiData.rows).toHaveLength(1)
    expect(aiData.by_source).toHaveLength(1)
    expect(aiData.top_landings).toHaveLength(1)

    const mcpRes = await runCli([
      'growth', 'breakdown', '--project', 'demo', '--by', 'mcp', '--days', '7', '--limit', '15',
      '--env', 'production', '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(mcpRes.exitCode).toBe(EXIT_CODES.OK)
    const mcpData = JSON.parse(mcpRes.stdout).data
    expect(mcpData.rows).toHaveLength(2)
    expect(mcpData.mcp_funnel).toEqual({
      handshakes: 20,
      tool_calls: 8,
      tool_successes: 7,
      tool_errors: 1,
      handshake_to_call_pct: 40,
      tool_success_rate_pct: 87.5,
    })
    expect(seenUrls.some((u) => u.includes('/mcp?days=7&limit=15'))).toBe(true)

    const errRes = await runCli([
      'growth', 'breakdown', '--project', 'demo', '--by', 'error', '--days', '7', '--limit', '12',
      '--env', 'production', '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(errRes.exitCode).toBe(EXIT_CODES.OK)
    const errData = JSON.parse(errRes.stdout).data
    expect(errData.rows).toHaveLength(3)
    expect(errData.rows.map((r: { source: string }) => r.source)).toEqual([
      'open_findings',
      'event_failures',
      'snapshot_error_breakdown',
    ])
    expect(seenUrls.some((u) => u.includes('/errors?days=7&limit=12'))).toBe(true)
  })

  it('reads mcp_and_extensions for CWS & mcp_funnel in diagnose, uses summary in digest without 404 probes, and sets execution.mode=read without --triage', async () => {
    const requestedPaths: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      requestedPaths.push(`${init?.method ?? 'GET'} ${url.pathname}`)
      if (url.pathname === '/v1/control/audit') {
        return Response.json({
          summary: {
            total_visitors: 512,
            total_gsc_clicks: 42,
            total_gsc_impressions: 900,
            total_revenue_usd: 199,
          },
          sites: [
            {
              project_id: 'extsite',
              domain: 'extsite.test',
              visitors: 512,
              mcp_and_extensions: {
                cws: { installs: 100, pageViews: 10, latestUsers7d: 2 },
              },
            },
          ],
        })
      }
      if (url.pathname.endsWith('/diagnose')) {
        return Response.json({
          project_id: 'extsite',
          mcp_and_extensions: {
            cws: { installs: 80, pageViews: 8, latestUsers7d: 3 },
            mcp: {
              by_method: [{ method: 'initialize', calls: 40 }],
              by_tool: [{ tool: 'run_check', calls: 10, ok: 9, err: 1 }],
            },
          },
        })
      }
      if (url.pathname.endsWith('/sources')) {
        return Response.json({ sources: [{ name: 'gsc', status: 'ok' }] })
      }
      if (url.pathname.endsWith('/sync-runs')) {
        return Response.json({ sync_runs: [{ run_id: 'sr-1', started_at: '2026-12-27T00:00:00Z' }] })
      }
      if (url.pathname === '/v1/control/sync/trigger') {
        return Response.json({ ok: true, triggered: true })
      }
      if (url.pathname === '/v1/control/action-items/triage-alerts') {
        return Response.json({ ok: true, triaged: 1 })
      }
      return new Response('not found', { status: 404 })
    })

    // 1. audit without --triage -> execution.mode === 'read', no /digest 404 probe, summary read into markdown
    const auditRead = await runCli([
      'growth', 'audit', '--days', '7', '--digest', '--env', 'production',
      '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(auditRead.exitCode).toBe(EXIT_CODES.OK)
    const auditEnv = JSON.parse(auditRead.stdout)
    expect(auditEnv.execution.mode).toBe('read')
    expect(auditEnv.execution.remote_applied).toBe(false)
    expect(auditEnv.data.digest.summary_markdown).toContain('512 visitors')
    expect(auditEnv.data.digest.summary_markdown).toContain('Revenue $199')
    expect(auditEnv.data.digest.summary_markdown).toContain('[P2 cws_bot_install_inflation]')
    expect(requestedPaths.some((p) => p.includes('/digest'))).toBe(false)

    // 2. audit with --triage -> execution.mode === 'apply'
    const auditTriage = await runCli([
      'growth', 'audit', '--days', '7', '--triage', '--env', 'production',
      '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(auditTriage.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(auditTriage.stdout).execution.mode).toBe('apply')

    // 3. diagnose reads mcp_and_extensions for both CWS and mcp_funnel
    const diagRes = await runCli([
      'growth', 'diagnose', '--project', 'extsite', '--days', '7', '--env', 'production',
      '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(diagRes.exitCode).toBe(EXIT_CODES.OK)
    const diagData = JSON.parse(diagRes.stdout).data
    expect(diagData.cws_diagnostics.bot_install_inflation_suspected).toBe(true)
    expect(diagData.mcp_funnel).toMatchObject({
      handshakes: 40,
      tool_calls: 10,
      tool_successes: 9,
      handshake_to_call_pct: 25,
      tool_success_rate_pct: 90,
    })

    // 4. sync status & sync run skip nonexistent legacy endpoints
    requestedPaths.length = 0
    const syncStatusRes = await runCli([
      'growth', 'sync', 'status', '--project', 'extsite', '--env', 'production',
      '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(syncStatusRes.exitCode).toBe(EXIT_CODES.OK)
    expect(requestedPaths.some((p) => p.includes('/sources/check') || p.includes('/sync/status'))).toBe(false)

    requestedPaths.length = 0
    const syncRunRes = await runCli([
      'growth', 'sync', 'run', '--project', 'extsite', '--env', 'production', '--days', '7',
      '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(syncRunRes.exitCode).toBe(EXIT_CODES.OK)
    expect(requestedPaths).toEqual(['POST /v1/control/sync/trigger'])

    // Direct helper test
    expect(
      detectCwsBotInstallInflation({
        mcp_and_extensions: { cws: { installs: 50, pageViews: 4, latestUsers7d: 1 } },
      })?.diagnostics.bot_install_inflation_suspected,
    ).toBe(true)
    expect(
      computeMcpFunnel(
        {
          by_method: [{ method: 'initialize', calls: 10 }],
          by_tool: [{ tool: 't1', calls: 4, ok: 4 }],
        },
        [{ tool: 't1', calls: 4, ok: 4 }],
      ).handshake_to_call_pct,
    ).toBe(40)
  })
})

describe('3. economics.ts & cohort-economics.ts fixes', () => {
  it('validates --days, omits default days=7 when --start-at/--end-at passed without --days, checks completeness.is_complete & mrr_breakdown, reads revenue.totals, and exposes qa_excluded.qa_cost_usd', async () => {
    expect(() => buildEconomicsQueryParams({ days: 0 })).toThrow(/1 and 365/)
    expect(() => buildEconomicsQueryParams({ days: 400 })).toThrow(/1 and 365/)

    const { params, window } = buildEconomicsQueryParams({
      startAt: '2026-12-01T00:00:00Z',
      endAt: '2026-12-16T00:00:00Z',
    })
    expect(params.has('days')).toBe(false)
    expect(params.get('start_at')).toBe('2026-12-01T00:00:00Z')
    expect(params.get('end_at')).toBe('2026-12-16T00:00:00Z')

    const evalAligned = evaluateEconomicsCompletenessAndGuardrails({
      requestedWindow: window,
      unitEconomics: {
        window_days: 15,
        window_from: '2026-12-01',
        window_to: '2026-12-16',
        data_state: 'healthy',
        qa_excluded: { qa_cost_usd: 1.25, qa_events: 14 },
        layers: { net_revenue_usd: 0 },
      },
      revenue: {
        window_days: 15,
        window_from: '2026-12-01',
        window_to: '2026-12-16',
        totals: { total_revenue_usd: 0 },
      },
      revenueWindowSynthesized: false,
    })
    expect(evalAligned.window.aligned).toBe(true)
    expect(evalAligned.data_completeness.complete).toBe(true)
    expect(evalAligned.data_completeness.verified_zero).toBe(true)
    expect(evalAligned.qa_excluded?.qa_cost_usd).toBe(1.25)

    const evalIncomplete = evaluateEconomicsCompletenessAndGuardrails({
      requestedWindow: { days: 7 },
      unitEconomics: {
        window_days: 7,
        window_from: '2026-12-20',
        window_to: '2026-12-27',
        completeness: { is_complete: false },
        mrr_breakdown: { missing_subscription_snapshot: true },
      },
      revenue: {
        window_days: 7,
        window_from: '2026-12-20',
        window_to: '2026-12-27',
        totals: { total_revenue_usd: 120 },
      },
      revenueWindowSynthesized: false,
    })
    expect(evalIncomplete.data_completeness.complete).toBe(false)
    expect(evalIncomplete.data_completeness.missing_snapshots).toContain('subscription_snapshot')
    expect(evalIncomplete.automated_decisions_allowed).toBe(false)
  })

  it('cohort-economics: preserves partial refund conversion, rejects invalid occurred_at, caps renewal_rate <= 1, handles out-of-order renewal_due_at, and blocks missing currency/vc mismatch', () => {
    const report = evaluateCohortRetentionAndMargin(
      [
        { event_id: 'tr1', entity_id: 'u1', event_type: 'trial_completed', occurred_at: '2026-02-05T00:00:00Z' },
        // Partial refund ($5 of $29) MUST NOT wipe out first-month conversion
        { event_id: 'p1', entity_id: 'u1', event_type: 'first_settlement', occurred_at: '2026-02-06T00:00:00Z', currency: 'USD', amount_major: 29, renewal_due_at: '2026-03-08T00:00:00Z' },
        { event_id: 'rf1', entity_id: 'u1', event_type: 'refund_settled', occurred_at: '2026-02-07T00:00:00Z', currency: 'USD', amount_major: 5 },
        // Out-of-order renewal_due_at on u2: newer event (Feb 20 -> May 01) followed by older event (Feb 10 -> Mar 12)
        { event_id: 'p2_new', entity_id: 'u2', event_type: 'subscription_canceled', occurred_at: '2026-02-20T00:00:00Z', renewal_due_at: '2026-05-01T00:00:00Z' },
        { event_id: 'p2_old', entity_id: 'u2', event_type: 'first_settlement', occurred_at: '2026-02-10T00:00:00Z', currency: 'USD', amount_major: 29, renewal_due_at: '2026-03-12T00:00:00Z' },
        // Invalid occurred_at (NaN) must be excluded into outside_window
        { event_id: 'bad_ts', entity_id: 'u3', event_type: 'first_settlement', occurred_at: 'not-a-date', currency: 'USD', amount_major: 99 },
        // Prior-cohort cross-window renewal (legacy_user had no first_settlement in this cohort) must NOT push renewal_rate > 1
        { event_id: 'r_legacy_1', entity_id: 'legacy_1', event_type: 'renewal_settlement', occurred_at: '2026-02-15T00:00:00Z', currency: 'USD', amount_major: 29 },
        { event_id: 'r_legacy_2', entity_id: 'legacy_2', event_type: 'renewal_settlement', occurred_at: '2026-02-16T00:00:00Z', currency: 'USD', amount_major: 29 },
        { event_id: 'r_u1', entity_id: 'u1', event_type: 'renewal_settlement', occurred_at: '2026-03-08T00:00:00Z', currency: 'USD', amount_major: 29 },
      ],
      {
        dedup_unit: 'user',
        window_start_at: '2026-02-01T00:00:00Z',
        window_end_at: '2026-04-15T00:00:00Z',
        as_of: '2026-04-15T00:00:00Z',
      },
    )

    expect(report.excluded_counts.outside_window).toBe(1) // bad_ts rejected
    expect(report.funnel.converted_within_window).toBe(1) // u1 preserved despite partial refund
    expect(report.retention.renewal_settled_entities).toBe(1) // only u1 (not legacy_1/legacy_2)
    expect(report.retention.renewal_rate).toBeLessThanOrEqual(1)

    // Out-of-order renewal_due_at preservation (unexpired pending when newer due_at > as_of)
    const outOfOrderReport = evaluateCohortRetentionAndMargin(
      [
        { event_id: 'e_later', entity_id: 'u_ord', event_type: 'second_usage_completed', occurred_at: '2026-02-20T00:00:00Z', renewal_due_at: '2026-05-01T00:00:00Z' },
        { event_id: 'e_earlier', entity_id: 'u_ord', event_type: 'first_settlement', occurred_at: '2026-02-10T00:00:00Z', currency: 'USD', amount_major: 29, renewal_due_at: '2026-03-12T00:00:00Z' },
      ],
      {
        dedup_unit: 'user',
        window_start_at: '2026-02-01T00:00:00Z',
        window_end_at: '2026-04-15T00:00:00Z',
        as_of: '2026-04-15T00:00:00Z',
      },
    )
    expect(outOfOrderReport.retention.unexpired_pending_renewal_entities).toBe(1)
    expect(outOfOrderReport.retention.renewal_due_entities).toBe(0)

    // Missing currency on monetary record must NOT fabricate USD; blocks margin cleanly
    const missingCurReport = evaluateCohortRetentionAndMargin(
      [
        { event_id: 'm1', entity_id: 'u1', event_type: 'first_settlement', occurred_at: '2026-02-10T00:00:00Z', amount_major: 50 },
      ],
      {
        dedup_unit: 'user',
        window_start_at: '2026-02-01T00:00:00Z',
        window_end_at: '2026-04-15T00:00:00Z',
        as_of: '2026-04-15T00:00:00Z',
        variable_costs: { currency: 'EUR', payment_fees: 2 },
      },
    )
    expect(missingCurReport.contribution_margin.multi_currency_blocked).toBe(true)
    expect(missingCurReport.contribution_margin.currencies_seen).toEqual([])
    expect(missingCurReport.priority_action.action).toBe('fix_currency_fx_measurement')
  })
})

describe('4. experiments.ts: stable deployed_at/idempotency, auto growth-ledger.json sync, evaluate ?evaluate=1 & auto-resolve running exp', () => {
  it('keeps default deployed_at & idempotency_key stable across retries, syncs local growth-ledger.json, and auto-resolves running experiment with ?evaluate=1', async () => {
    const projectDir = makeTempDir('aisaas-exp-ledger-')
    writeFileSync(join(projectDir, 'package.json'), JSON.stringify({ name: 'demo' }))

    const requests: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
      requests.push({ method, url, body })

      if (method === 'POST' && url.endsWith('/changes')) {
        return Response.json({ change_id: 'chg-101', idempotent_replay: false, change: body }, { status: 201 })
      }
      if (method === 'POST' && url.endsWith('/experiments')) {
        return Response.json(
          { experiment_id: 'exp-101', status: 'running', window_days: 14, started_at: '2026-12-27T00:00:00Z' },
          { status: 201 },
        )
      }
      if (method === 'GET' && url.endsWith('/experiments')) {
        return Response.json({
          experiments: [
            { experiment_id: 'exp-old', status: 'stopped' },
            { experiment_id: 'exp-101', status: 'running' },
          ],
        })
      }
      if (method === 'GET' && url.includes('/experiments/exp-101/evaluate?evaluate=1')) {
        return Response.json({
          experiment_id: 'exp-101',
          verdict: { outcome: 'inconclusive', sample_size: 42 },
        })
      }
      return new Response('not found', { status: 404 })
    })

    // 1. Two consecutive dry-run change logs yield identical deployed_at and idempotency_key
    const d1 = await runCli([
      'growth', 'change', 'log', '--project', 'demo', '--dir', projectDir,
      '--env', 'production', '--summary', 'Headline CTA update', '--dry-run', '--json',
    ])
    const d2 = await runCli([
      'growth', 'change', 'log', '--project', 'demo', '--dir', projectDir,
      '--env', 'production', '--summary', 'Headline CTA update', '--dry-run', '--json',
    ])
    const p1 = JSON.parse(d1.stdout).data.payload
    const p2 = JSON.parse(d2.stdout).data.payload
    expect(p1.idempotency_key).toBe(p2.idempotency_key)
    expect(p1.deployed_at).toBe(p2.deployed_at)

    // 2. Live change log + experiment create auto-sync .aisaas/state/growth-ledger.json
    const chgRes = await runCli([
      'growth', 'change', 'log', '--project', 'demo', '--dir', projectDir,
      '--env', 'production', '--summary', 'Headline CTA update',
      '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(chgRes.exitCode).toBe(EXIT_CODES.OK)

    const expRes = await runCli([
      'growth', 'experiment', 'create', '--project', 'demo', '--dir', projectDir,
      '--env', 'production', '--change-id', 'chg-101', '--name', 'CTA Test',
      '--hypothesis', 'Lifts conversion', '--primary-metric', 'first_value_rate',
      '--window-days', '14', '--min-sample-size', '200',
      '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(expRes.exitCode).toBe(EXIT_CODES.OK)

    const ledgerPath = join(projectDir, '.aisaas', 'state', 'growth-ledger.json')
    expect(existsSync(ledgerPath)).toBe(true)
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
    expect(ledger.changes).toHaveLength(1)
    expect(ledger.experiments).toHaveLength(1)
    expect(ledger.active_hypotheses).toHaveLength(1)
    expect(ledger.active_hypotheses[0]).toMatchObject({
      change_id: 'chg-101',
      experiment_id: 'exp-101',
      status: 'running',
      window_days: 14,
      min_sample_size: 200,
    })

    // 3. Evaluate omitting <experiment_id> auto-resolves sole running experiment and appends ?evaluate=1
    const evalRes = await runCli([
      'growth', 'experiment', 'evaluate', '--project', 'demo', '--env', 'production',
      '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(evalRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(evalRes.stdout).data.experiment_id).toBe('exp-101')
    expect(requests.some((r) => r.url.endsWith('/experiments/exp-101/evaluate?evaluate=1'))).toBe(true)
  })
})

describe('5. distribution.ts: alias normalization in list & sync-prs fidelity', () => {
  it('normalizes --channel alias in list and preserves versions/utm/notes, fetches latest comments desc, rejects duplicate/null issues as live, and ignores UI/UX & 2026/12', async () => {
    const postedPayloads: Array<Record<string, unknown>> = []
    const ghUrls: string[] = []

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.includes('/distributions?channel=chrome_web_store')) {
        return Response.json({
          total: 1,
          assets: [{ asset_id: 'a1', channel: 'chrome_web_store', status: 'live' }],
        })
      }
      if (method === 'GET' && url.endsWith('/distributions')) {
        return Response.json({
          assets: [
            {
              asset_id: 'pr-1',
              channel: 'github_pr',
              kind: 'github_pr',
              title: 'UI/UX refresh 2026/12 awesome-org/awesome-tools #42',
              notes: 'Initial note',
              local_version: '1.2.0',
              live_version: '1.1.0',
              utm_campaign: 'q4-launch',
              status: 'submitted',
            },
            {
              asset_id: 'issue-dup',
              channel: 'github_pr',
              kind: 'github_pr',
              title: 'Duplicate issue',
              url: 'https://github.com/awesome-org/awesome-tools/issues/55',
              status: 'submitted',
            },
            {
              asset_id: 'issue-null',
              channel: 'github_pr',
              kind: 'github_pr',
              title: 'Null reason issue',
              url: 'https://github.com/awesome-org/awesome-tools/issues/56',
              status: 'submitted',
            },
            {
              asset_id: 'noise-only',
              channel: 'github_pr',
              kind: 'github_pr',
              title: 'UI/UX check 2026/12 #99',
              status: 'submitted',
            },
          ],
        })
      }
      if (method === 'POST' && url.endsWith('/distributions')) {
        postedPayloads.push(JSON.parse(String(init?.body)))
        return Response.json({ ok: true })
      }
      if (url.includes('api.github.com')) {
        ghUrls.push(url)
        if (url.endsWith('/pulls/42')) {
          return Response.json({ state: 'closed', merged: true, comments: 12 })
        }
        if (url.includes('/issues/42/comments')) {
          return Response.json([
            { user: { login: 'maintainer' }, body: 'Merged, thanks!' },
            { user: { login: 'bot' }, body: 'Older comment' },
          ])
        }
        if (url.endsWith('/issues/55')) {
          return Response.json({ state: 'closed', state_reason: 'duplicate', comments: 0 })
        }
        if (url.endsWith('/issues/56')) {
          return Response.json({ state: 'closed', state_reason: null, comments: 0 })
        }
      }
      return new Response('not found', { status: 404 })
    })

    const listRes = await runCli([
      'growth', 'distribution', 'list', '--project', 'demo', '--channel', 'cws',
      '--env', 'production', '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(listRes.stdout).data.total).toBe(1)

    const syncRes = await runCli([
      'growth', 'distribution', 'sync-prs', '--project', 'demo', '--apply',
      '--env', 'production', '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(syncRes.exitCode).toBe(EXIT_CODES.OK)
    const syncData = JSON.parse(syncRes.stdout).data
    // noise-only ("UI/UX check 2026/12 #99") must NOT be queried
    expect(syncData.checked_count).toBe(3)
    expect(ghUrls.some((u) => u.includes('UI/UX') || u.includes('2026/12'))).toBe(false)
    expect(ghUrls.some((u) => u.includes('/issues/42/comments?sort=created&direction=desc&per_page=5'))).toBe(true)

    const pr1 = syncData.prs.find((p: { asset_id: string }) => p.asset_id === 'pr-1')
    expect(pr1.latest_comment).toContain('maintainer: Merged, thanks!')

    const dupIssue = syncData.prs.find((p: { asset_id: string }) => p.asset_id === 'issue-dup')
    expect(dupIssue.expected_status).toBe('rejected')
    expect(dupIssue.expected_status).not.toBe('live')

    const nullIssue = syncData.prs.find((p: { asset_id: string }) => p.asset_id === 'issue-null')
    expect(nullIssue.expected_status).not.toBe('live')

    const pr1Post = postedPayloads.find((p) => p.asset_id === 'pr-1')!
    expect(pr1Post.local_version).toBe('1.2.0')
    expect(pr1Post.live_version).toBe('1.1.0')
    expect(pr1Post.utm_campaign).toBe('q4-launch')
    expect(String(pr1Post.notes)).toContain('Initial note')
    expect(String(pr1Post.notes)).toContain('Synced from GitHub PR')
  })
})

describe('6. promote/* & mcp-registry.ts fixes', () => {
  it('promote roi reads revenue.totals, surfaces partial errors & window_mismatch, uses deduped visitors, and gates SCALE with min sample size', async () => {
    const lowSampleRoi = computePromotionRoi({
      appId: 'demo',
      windowDays: 7,
      channels: [
        { channel: 'social', visitors: 5, conversions: 2 }, // 40% conv but <20 visitors & <3 conv
        { channel: 'organic', visitors: 25, conversions: 2 }, // >=20 visitors but <3 conv
        { channel: 'referral', visitors: 30, conversions: 6 }, // >=20 visitors & >=3 conv -> SCALE
      ],
      distributions: [],
      totalRevenueUsd: 100,
      totalAiCostUsd: 5,
      totalVisitorsOverride: 48, // deduplicated visitors < sum (60)
    })
    expect(lowSampleRoi.summary.total_visitors).toBe(48)
    expect(lowSampleRoi.channels.find((c) => c.channel === 'social')?.recommendation).toBe('COLLECT_MORE_DATA')
    expect(lowSampleRoi.channels.find((c) => c.channel === 'organic')?.recommendation).toBe('COLLECT_MORE_DATA')
    expect(lowSampleRoi.channels.find((c) => c.channel === 'referral')?.recommendation).toBe('SCALE')

    const srv = await startServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url?.includes('/breakdown')) {
        res.end(JSON.stringify({ window_days: 30, visitors: 40, rows: [{ channel: 'social', visitors: 30, conversions: 5 }] }))
      } else if (req.url?.includes('/revenue')) {
        res.end(JSON.stringify({ window_days: 30, totals: { total_revenue_usd: 250, ai_cost_usd: 15 } }))
      } else if (req.url?.includes('/distributions')) {
        res.statusCode = 500
        res.end(JSON.stringify({ error: 'db_error' }))
      } else {
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'not_found' }))
      }
    })
    const roiRes = await runCli([
      'growth', 'promote', 'roi', '--project', 'demo', '--days', '7',
      '--env', 'production', '--url', srv.url, '--token', 'tok', '--allow-insecure-http', '--json',
    ])
    expect(roiRes.exitCode).toBe(EXIT_CODES.OK)
    const env = JSON.parse(roiRes.stdout)
    expect(env.data.summary.total_revenue_usd).toBe(250)
    expect(env.data.summary.total_ai_cost_usd).toBe(15)
    expect(env.data.summary.total_visitors).toBe(40)
    expect(env.data.window_days).toBe(30)
    expect(env.data.window_mismatch).toBe(true)
    expect(env.data.degraded).toBe(true)
    expect(env.notices.some((n: string) => n.includes('window_mismatch'))).toBe(true)
    expect(env.notices.some((n: string) => n.includes('distributions_failed'))).toBe(true)
  })

  it('promote gap --verify retries GET on HEAD 403/405, discloses truncation >15, and does not falsely mark github-awesome from generic github_pr', async () => {
    const app: PromoteAppContext = {
      app_id: 'demo',
      name: 'Demo',
      domain: 'demo.test',
      base_url: 'https://demo.test',
      site_type: 'tool',
      tagline: 'Demo tool',
      summary: 'Demo summary',
      key_routes: ['/'],
      og_image_url: null,
      pricing_url: null,
      has_free_tier: true,
    }
    const methodsSeen: string[] = []
    const assets = [
      { channel: 'github_pr', title: 'Regular PR to foo/bar', url: 'https://github.com/foo/bar/pull/1', status: 'submitted' },
      ...Array.from({ length: 16 }, (_, i) => ({
        channel: 'directory',
        target_name: `Dir ${i + 1}`,
        listing_url: `https://dir${i + 1}.example.com/demo`,
        status: 'live',
      })),
    ]
    const gap = await analyzePromotionGap({
      app,
      existingAssets: assets,
      verifyLinks: true,
      fetchImpl: (async (_input, init) => {
        const m = init?.method ?? 'GET'
        methodsSeen.push(m)
        if (m === 'HEAD') return new Response('', { status: 405 })
        return new Response('ok', { status: 200 })
      }) as typeof fetch,
    })
    expect(gap.missing_targets.some((t) => t.id === 'github-awesome')).toBe(true)
    expect(gap.truncated).toBe(true)
    expect(gap.verified_links).toHaveLength(15)
    expect(gap.dead_links_count).toBe(0)
    expect(methodsSeen).toContain('GET')
  })

  it('promote kit strips dynamic route brackets and returns null og_image_url when absent on disk; radar falls back to pullpush on Reddit 403/429', async () => {
    const dir = makeTempDir('aisaas-kit-dyn-')
    writeFileSync(join(dir, 'aisaas.json'), JSON.stringify({ project_id: 'dates', name: 'Dates', domain: 'dates.test' }))
    const resolved = resolvePromoteAppContext({ projectDir: dir, appId: 'dates' })
    expect(resolved.og_image_url).toBeNull()

    const kit = generatePromotionKit({
      ...resolved,
      key_routes: ['/', '/[...page]', '/[n]-days-from-today', '/calculator'],
    })
    const serialized = JSON.stringify(kit)
    expect(serialized).not.toContain('[...page]')
    expect(serialized).not.toContain('[n]-days-from-today')
    expect(serialized).toContain('/calculator')

    let pullpushCalled = false
    const radar = await runPromoteRadar({
      app: resolved,
      query: 'date calculator',
      sources: ['reddit'],
      fetchImpl: (async (input) => {
        const url = String(input)
        if (url.includes('reddit.com')) return new Response('blocked', { status: 403 })
        if (url.includes('api.pullpush.io')) {
          pullpushCalled = true
          return Response.json({
            data: [
              {
                id: 'abc',
                subreddit: 'productivity',
                title: 'Looking for a fast date calculator alternative?',
                score: 15,
                num_comments: 4,
                created_utc: Math.floor(Date.now() / 1000) - 3600,
              },
            ],
          })
        }
        return Response.json({})
      }) as typeof fetch,
    })
    expect(pullpushCalled).toBe(true)
    expect(radar.opportunities).toHaveLength(1)
  })

  it('mcp-registry: --dry-run --write has zero disk writes, unifies www. origin, parses escaped PEM & URL-safe base64, and attaches AbortSignal', async () => {
    const { privateKey } = generateKeyPairSync('ed25519')
    const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string
    const escapedPem = pem.replace(/\n/g, '\\n')
    const der = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer
    const rawSeed = der.subarray(der.length - 32)
    const urlSafeMultilineB64 = rawSeed
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
      .replace(/(.{16})/g, '$1\n')

    const pub1 = deriveEd25519PublicKeyBase64(parseEd25519PrivateKey(pem))
    const pub2 = deriveEd25519PublicKeyBase64(parseEd25519PrivateKey(escapedPem))
    const pub3 = deriveEd25519PublicKeyBase64(parseEd25519PrivateKey(urlSafeMultilineB64))
    expect(pub2).toBe(pub1)
    expect(pub3).toBe(pub1)

    const tmpDir = makeTempDir('mcp-reg-nodisk-')
    const fetchedUrls: string[] = []
    let sawSignal = false
    const dry = await runPromoteMcpRegistry({
      app: {
        app_id: 'wwwsite',
        name: 'WWWSite',
        domain: 'www.wwwsite.app',
        base_url: 'https://www.wwwsite.app',
        site_type: 'tool',
        tagline: 'Hosted MCP server',
        summary: 'Hosted MCP server',
        key_routes: ['/'],
        og_image_url: null,
        pricing_url: null,
        has_free_tier: true,
        has_mcp: true,
      },
      projectDir: tmpDir,
      env: 'production',
      dryRun: true,
      writeServerJson: true,
      resolvePrivateKey: async () => pem,
      fetchImpl: (async (input, init) => {
        fetchedUrls.push(String(input))
        if (init?.signal) sawSignal = true
        if (String(input).endsWith('/.well-known/mcp-registry-auth')) {
          return new Response(`v=MCPv1; k=ed25519; p=${pub1}`, { status: 200 })
        }
        return new Response('', { status: 404 })
      }) as typeof fetch,
    })
    expect(dry.wrote_server_json).toBe(false)
    expect(existsSync(join(tmpDir, 'server.json'))).toBe(false)
    expect(dry.domain).toBe('wwwsite.app')
    expect(fetchedUrls.every((u) => !u.includes('www.wwwsite.app'))).toBe(true)
    expect(sawSignal).toBe(true)
  })
})

describe('7. OpenSEO shared client, openseo-run/init, keyword-expand, seo & seo-growth-ops fixes', () => {
  it('openseo-mcp sends x-api-key, filters SSE ping frames, strictly rejects wrong-domain projects, filters inactive/foreign trackers, and paginates keywords', async () => {
    const ssePayload = [
      'event: ping',
      'data: {"type":"ping"}',
      '',
      'event: message',
      'data: {"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"projects":[{"id":"p-other","domain":"other.com"}]}}}',
    ].join('\n')
    expect(parseOpenSeoMcpPayload(ssePayload)).toEqual({
      projects: [{ id: 'p-other', domain: 'other.com' }],
    })

    let sawApiKeyHeader = false
    const cfg = { apiKey: 'oseo-key-1', mcpUrl: 'https://openseo.test/mcp', source: 'env_fallback' }
    const wrongDomainProj = await resolveOpenSeoProjectByDomain(cfg, 'target.com', (async (_u, init) => {
      const headers = init?.headers as Record<string, string>
      if (headers['x-api-key'] === 'oseo-key-1') sawApiKeyHeader = true
      return new Response(ssePayload, { status: 200 })
    }) as typeof fetch)
    expect(sawApiKeyHeader).toBe(true)
    expect(wrongDomainProj).toBeNull()

    const filtered = filterActiveDomainRankTrackers(
      {
        configs: [
          { id: 't-inactive', domain: 'target.com', isActive: false },
          { id: 't-foreign', domain: 'other.com', isActive: true },
          { id: 't-good', domain: 'www.target.com', isActive: true },
        ],
      },
      'target.com',
    )
    expect(filtered.map((t) => t.id)).toEqual(['t-good'])

    const allKws = await fetchAllTrackedKeywords(
      cfg,
      'p1',
      't-good',
      (async (_u, init) => {
        const body = JSON.parse(String(init?.body)) as { params: { arguments: { offset: number } } }
        const offset = body.params.arguments.offset
        if (offset === 0) {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: { structuredContent: { results: { rows: [{ keyword: 'kw1' }, { keyword: 'kw2' }], total: 3 } } },
          })
        }
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: { structuredContent: { results: { rows: [{ keyword: 'kw3' }], total: 3 } } },
        })
      }) as typeof fetch,
      { pageSize: 2 },
    )
    expect(allKws).toEqual(['kw1', 'kw2', 'kw3'])
    expect(callOpenSeoMcpTool).toBeTypeOf('function')
  })

  it('openseo-run respects --max-cost-usd 0, catches rank run error, rejects invalid --mode; openseo-init checks addRes error & invalid --env', async () => {
    const badMode = await runCli([
      'growth', 'openseo', 'run', '--domain', 'demo.test', '--mode', 'bogus', '--env', 'production', '--json',
    ])
    expect(badMode.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badMode.stdout).error.code).toBe('INVALID_FLAG_VALUE')

    const badEnv = await runCli([
      'growth', 'openseo', 'init', '--domain', 'demo.test', '--env', 'staging', '--json',
    ])
    expect(badEnv.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

    // --max-cost-usd 0 MUST enforce $0 cap (not reset to $1.0)
    await expect(
      executeOpenSeoRun(
        { domain: 'demo.test', maxCostUsd: 0, dryRun: false, env: 'production' },
        {
          envMap: { OPENSEO_API_KEY: 'k', OPENSEO_BASE_URL: 'https://openseo.test' },
          resolveVaultImpl: async () => null,
          fetchImpl: (async (_u, init) => {
            const tool = JSON.parse(String(init?.body)).params.name
            if (tool === 'list_projects') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { projects: [{ id: 'p1', domain: 'demo.test' }] } } })
            }
            return Response.json({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { status: 'success', data: { runNowCostUsd: 0.02 } } },
            })
          }) as typeof fetch,
        },
      ),
    ).rejects.toMatchObject({ code: 'COST_CAP_EXCEEDED' })

    // rawRankRun.status === 'error' throws OPENSEO_RANK_RUN_FAILED
    await expect(
      executeOpenSeoRun(
        { domain: 'demo.test', mode: 'rank', maxCostUsd: 1, dryRun: false, env: 'production' },
        {
          envMap: { OPENSEO_API_KEY: 'k', OPENSEO_BASE_URL: 'https://openseo.test' },
          resolveVaultImpl: async () => null,
          fetchImpl: (async (_u, init) => {
            const tool = JSON.parse(String(init?.body)).params.name
            if (tool === 'list_projects') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { projects: [{ id: 'p1', domain: 'demo.test' }] } } })
            }
            if (tool === 'get_rank_tracker') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { configs: [{ id: 't1', domain: 'demo.test', isActive: true }] } } })
            }
            if (tool === 'estimate_rank_tracker_cost') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { costUsd: 0.01, costCredits: 10 } } })
            }
            return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { status: 'error', message: 'quota exhausted' } } })
          }) as typeof fetch,
        },
      ),
    ).rejects.toMatchObject({ code: 'OPENSEO_RANK_RUN_FAILED' })

    // openseo-init checks addRes.status === 'error'
    await expect(
      executeOpenSeoInit(
        { domain: 'demo.test', keywords: ['kw1'], linkGsc: false, env: 'production' },
        {
          envMap: { OPENSEO_API_KEY: 'k', OPENSEO_BASE_URL: 'https://openseo.test' },
          resolveVaultImpl: async () => null,
          fetchImpl: (async (_u, init) => {
            const tool = JSON.parse(String(init?.body)).params.name
            if (tool === 'list_projects') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { projects: [{ id: 'p1', domain: 'demo.test' }] } } })
            }
            if (tool === 'get_rank_tracker') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { configs: [{ id: 't1', domain: 'demo.test', isActive: true, scheduleInterval: 'manual' }] } } })
            }
            return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { status: 'error', message: 'limit reached' } } })
          }) as typeof fetch,
        },
      ),
    ).rejects.toMatchObject({ code: 'OPENSEO_ADD_KEYWORDS_FAILED' })
  })

  it('keyword-expand: handles malformed % path, homepage anti-cannibalization, distinct cluster keys (python vs rust), shared budget + fail-closed --track, and dedup_key/deduplicated dispatch', async () => {
    // 1. Malformed % path does not throw & homepage participates in anti-cannibalization
    const entries = parseSitemapEntries([
      'https://invoice-maker.example.com/',
      'https://invoice-maker.example.com/bad-%E0%A4%A-path',
    ])
    expect(entries).toHaveLength(2)
    const homeCls = classifyCandidateAgainstSite({
      keyword: 'invoice maker',
      sitemapEntries: entries,
      lang: 'en',
    })
    expect(homeCls.classification).toBe('already_covered')
    expect(homeCls.matched_url).toBe('https://invoice-maker.example.com/')

    // 2. buildTopicClusterKey preserves trailing modifiers (python vs rust must NOT merge)
    const mkCand = (keyword: string): KeywordCandidate => ({
      keyword,
      normalized: keyword,
      source_seed: 'api rate limiter',
      seed_source: 'flag',
      source_query: 'api rate limiter',
      provider: 'google',
      classification: 'new_page',
      intent: 'guide',
      matched_url: null,
      overlap_score: 0,
      trademark_caution: false,
      trademark_hits: [],
      opportunity_score: 70,
    })
    const clustered = clusterCandidates([
      mkCand('api rate limiter python'),
      mkCand('api rate limiter rust'),
    ])
    expect(clustered.new_page).toHaveLength(2)

    // 3. Fail-closed --track when estimate_rank_tracker_cost fails + dispatch dedup_key & deduplicated handling
    let addKeywordsCalled = false
    const postedDispatchPayloads: Array<Record<string, unknown>> = []
    const srv = await startServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.method === 'GET' && req.url?.startsWith('/v1/control/tickets')) {
        // Existing ticket mentions /pdf-merger (must NOT false-match /pdf)
        res.end(JSON.stringify({ tickets: [{ ticket_id: 't1', status: 'ready', title: 'Build /pdf-merger', description: 'syntax guide' }] }))
        return
      }
      if (req.method === 'POST' && req.url === '/v1/control/tickets') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          postedDispatchPayloads.push(body)
          res.end(JSON.stringify({ deduplicated: true, ticket: { ticket_id: 't-dup', status: 'ready' } }))
        })
        return
      }
      res.statusCode = 404
      res.end('{}')
    })

    const res = await executeKeywordExpand(
      {
        projectId: 'demo',
        domain: 'demo.test',
        env: 'production',
        seeds: ['tax calculator'],
        modifiers: ['online'],
        sitemapUrls: ['https://demo.test/'],
        seoPayload: { top_queries: [] },
        withVolume: true,
        budgetCapUsd: 0.25,
        track: true,
        dispatch: true,
        maxTickets: 1,
        dryRun: false,
        consoleConn: { baseUrl: srv.url, token: 'tok', env: 'production', allowInsecureHttp: true },
      },
      {
        envMap: { OPENSEO_API_KEY: 'k', OPENSEO_BASE_URL: 'https://openseo.test' },
        resolveVaultImpl: async () => null,
        fetchImpl: (async (input, init) => {
          const u = String(input)
          if (u.startsWith('https://suggestqueries.google.com/')) {
            return Response.json(['tax calculator', ['tax calculator online']])
          }
          if (u === 'https://openseo.test/mcp') {
            const tool = JSON.parse(String(init?.body)).params.name
            if (tool === 'list_projects') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { projects: [{ id: 'p1', domain: 'demo.test' }] } } })
            }
            if (tool === 'get_keyword_metrics') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { keywords: [{ keyword: 'tax calculator online', searchVolume: 500, keywordDifficulty: 15 }] } } })
            }
            if (tool === 'get_rank_tracker') {
              const args = JSON.parse(String(init?.body)).params.arguments
              if (!args.trackerId) {
                return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { configs: [{ id: 't1', domain: 'demo.test', isActive: true, scheduleInterval: 'weekly' }] } } })
              }
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { results: { rows: [] } } } })
            }
            if (tool === 'estimate_rank_tracker_cost') {
              return new Response('server error', { status: 500 })
            }
            if (tool === 'add_rank_tracking_keywords') {
              addKeywordsCalled = true
              return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { added: 1 } } })
            }
          }
          return fetch(input, init)
        }) as typeof fetch,
      },
    )

    expect(addKeywordsCalled).toBe(false)
    expect(res.track_result.status).toBe('error')
    expect(res.track_result.error).toContain('Fail-closed')
    // Dispatch must pass dedup_key and NOT increment created_count when server responds deduplicated: true
    expect(postedDispatchPayloads).toHaveLength(1)
    expect(postedDispatchPayloads[0]!.dedup_key).toMatch(/^kw-expand:demo:/)
    expect(res.dispatch_result.created_count).toBe(0)
    expect(res.dispatch_result.skipped_duplicate_count).toBe(1)
  })

  it('seo & seo-growth-ops: direct /seo, propagates 401 on seo-matrix, consumes geo_sweep, expands sitemapindex & CDATA, chunks Bing by 500, enforces same-origin sitemap, and accepts 8..128 char IndexNow keys', async () => {
    // 1. CDATA parsing & same-origin child sitemap guard
    const cdataXml = `<urlset><url><loc><![CDATA[https://site.test/a]]></loc></url></urlset>`
    expect(parseSitemapXmlUrls(cdataXml).urls).toEqual(['https://site.test/a'])

    const fetchedSitemaps: string[] = []
    const safeUrls = await fetchSitemapUrls('https://site.test/sitemap.xml', (async (input) => {
      const u = String(input)
      fetchedSitemaps.push(u)
      if (u === 'https://site.test/sitemap.xml') {
        return new Response(
          `<sitemapindex>
            <sitemap><loc>https://site.test/sitemap-1.xml</loc></sitemap>
            <sitemap><loc>https://evil.other/secret.xml</loc></sitemap>
          </sitemapindex>`,
          { status: 200 },
        )
      }
      return new Response(cdataXml, { status: 200 })
    }) as typeof fetch)
    expect(safeUrls).toEqual(['https://site.test/a'])
    expect(fetchedSitemaps).not.toContain('https://evil.other/secret.xml')

    // 2. IndexNow key detection supports protocol 8..128 alphanumeric/hyphen keys
    const keyDir = makeTempDir('indexnow-key-len-')
    writeFileSync(join(keyDir, 'my-indexnow-key-2026.txt'), 'my-indexnow-key-2026\n')
    expect(detectIndexNowKeyInDirs([keyDir])?.key).toBe('my-indexnow-key-2026')

    // 3. Bing SubmitUrlBatch chunks >500 URLs into batches of 500
    const bingBatchSizes: number[] = []
    const urls550 = Array.from({ length: 550 }, (_, i) => `https://batch.test/p/${i}`)
    const pushRes = await executeIndexNowPush(
      {
        domain: 'batch.test',
        key: 'my-indexnow-key-2026',
        urls: urls550,
        withBing: true,
        dryRun: false,
      },
      {
        envMap: { BING_API_KEY: 'bing-k' },
        resolveVaultImpl: async () => null,
        fetchImpl: (async (input, init) => {
          const u = String(input)
          if (u.includes('SubmitUrlBatch')) {
            const body = JSON.parse(String(init?.body)) as { urlList: string[] }
            bingBatchSizes.push(body.urlList.length)
            return new Response('{}', { status: 200 })
          }
          return new Response('', { status: 200 })
        }) as typeof fetch,
      },
    )
    expect(pushRes.bing.submitted).toBe(true)
    expect(bingBatchSizes).toEqual([500, 50])

    // 4. probeLiveSiteSeoSignals expands <sitemapindex> for image & hreflang & URL counts
    const probe = await probeLiveSiteSeoSignals('idx.test', (async (input) => {
      const u = String(input)
      if (u === 'https://idx.test/') {
        return new Response('<html><head><meta name="robots" content="max-image-preview:large" /></head><body><table><tr><td>ok</td></tr></table></body></html>', { status: 200 })
      }
      if (u === 'https://idx.test/sitemap.xml') {
        return new Response(
          `<sitemapindex><sitemap><loc>https://idx.test/sitemap-pages.xml</loc></sitemap></sitemapindex>`,
          { status: 200 },
        )
      }
      if (u === 'https://idx.test/sitemap-pages.xml') {
        return new Response(
          `<urlset xmlns:image="http://www.google.com/schemas/sitemap-image/1.1" xmlns:xhtml="http://www.w3.org/1999/xhtml">
            <url><loc>https://idx.test/p1</loc><image:image><image:loc>https://idx.test/i1.png</image:loc></image:image><xhtml:link rel="alternate" hreflang="es" href="https://idx.test/es/p1" /></url>
            <url><loc>https://idx.test/p2</loc></url>
          </urlset>`,
          { status: 200 },
        )
      }
      if (u === 'https://idx.test/robots.txt') return new Response('User-agent: *\nAllow: /\n', { status: 200 })
      if (u === 'https://idx.test/llms.txt') return new Response('# Idx\n- [Home](https://idx.test/)\n', { status: 200 })
      return new Response('', { status: 404 })
    }) as typeof fetch)
    expect(probe.sitemap_url_count).toBe(2)
    expect(probe.image_sitemap_count).toBe(1)
    expect(probe.sitemap_hreflang_count).toBe(1)

    // 5. buildSeoMatrixSiteRow consumes geo_sweep fallback
    const row = buildSeoMatrixSiteRow(
      { project_id: 'demo', domain: 'demo.test' },
      {
        geo_sweep: {
          observations: 30,
          mentions: 9,
          citations: 6,
          engines_cited: 3,
          engines_total: 5,
        },
      },
      null,
    )
    expect(row.openseo.ai_observations).toBe(30)
    expect(row.openseo.ai_mentions).toBe(9)
    expect(row.openseo.ai_citations).toBe(6)
    expect(row.openseo.ai_citation_rate_pct).toBe(20)
    expect(row.openseo.engines_cited).toBe(3)

    // 6. growth seo hits /seo directly (not /seo/performance) and seo-matrix surfaces 401
    const seoUrls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const u = String(input)
      seoUrls.push(u)
      if (u.includes('/v1/control/projects')) return new Response('unauthorized', { status: 401 })
      if (u.includes('/seo?')) return Response.json({ gsc: { clicks: 11, impressions: 222 } })
      return new Response('not found', { status: 404 })
    })

    const seoRes = await runCli([
      'growth', 'seo', '--project', 'demo', '--days', '7', '--env', 'production',
      '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(seoRes.exitCode).toBe(EXIT_CODES.OK)
    expect(seoUrls.some((u) => u.includes('/seo/performance'))).toBe(false)
    expect(JSON.parse(seoRes.stdout).data.gsc_clicks).toBe(11)

    const matrix401 = await runCli([
      'growth', 'seo-matrix', '--env', 'production', '--no-live-probe',
      '--url', 'https://dash.test', '--token', 'tok', '--json',
    ])
    expect(matrix401.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
  })
})
