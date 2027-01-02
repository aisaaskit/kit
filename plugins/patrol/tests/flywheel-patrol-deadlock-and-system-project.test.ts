import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SMOKE_URL,
  WIKI_PREFIXED_SLUG_RE,
  extractCandidateWikiSlugs,
  isSystemOrVirtualProjectId,
  isVirtualNonRepoProjectId,
  resolveProjectLocalDir,
  runDaemonTick,
  verifyRemoteApiOpsEvidence,
  type AgyDaemonInvocationAllowed,
  type AgyExecutionResult,
} from '../src/cli-daemon.js'
import { DashboardHttpClient } from '../src/dashboard-http-client.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makePassingAgyResult(overrides: Partial<AgyExecutionResult> = {}): AgyExecutionResult {
  return {
    ok: true,
    verdict: 'passed',
    resolution: 'needs_review',
    duration_ms: 1500,
    model: 'gemini-4-neon-medium',
    effort: 'medium',
    mode: 'research_analysis',
    command: 'agy -p ...',
    exit_code: 0,
    tokens_in: 1200,
    tokens_out: 480,
    cost_usd: 0.012,
    summary:
      'Completed deep weekly opportunity pre-research synthesis covering US search demand, 5 competitor pricing gaps, zero-OAuth technical feasibility on Cloudflare Workers, and clear Go recommendation with 28-day monetization path.',
    verified_facts: [
      'US keyword cluster shows 14.2k monthly searches with KD <= 24 and zero instant free browser calculators in top 5 SERP.',
      'Top 3 incumbent SaaS vendors gate CSV export behind $49-$99/mo tiers with mandatory sales onboarding.',
    ],
    completed_steps: [
      'Evaluated US search demand and SERP paywall gaps across 4 core keywords',
      'Completed 6D competitor teardown and Cloudflare Workers zero-OAuth feasibility check',
    ],
    dead_ends: [],
    next_actions: ['Proceed to S0 smoke test and keyword lock'],
    open_blockers: [],
    evidence_refs: ['topic/us-invoice-audit-opportunity', 'synthesis/invoice-audit-go-nogo'],
    ...overrides,
  }
}

async function startDeadlockMockServer(opts: {
  tickets?: Array<Record<string, unknown>>
  actionItems?: Array<Record<string, unknown>>
  wikiPages?: Record<string, { slug: string; title?: string; updated_at?: string; markdown?: string }>
  wikiLint?: { ok: boolean; healthy: boolean; issues_count: number; total_pages?: number }
}) {
  const closeCalls: Array<{ ticketId: string; body: Record<string, unknown> }> = []
  const patchCalls: Array<{ ticketId: string; body: Record<string, unknown> }> = []
  const handoffCalls: Array<{ ticketId: string; body: Record<string, unknown> }> = []
  const wikiPages = opts.wikiPages ?? {}
  let nextFencing = 1

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    res.setHeader('content-type', 'application/json')

    if (req.method === 'GET' && (url.pathname === '/v1/control/action-center' || url.pathname === '/v1/control/action-items')) {
      res.end(JSON.stringify({ ok: true, items: opts.actionItems ?? [] }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/v1/control/projects') {
      res.end(JSON.stringify({ ok: true, projects: [] }))
      return
    }
    if (req.method === 'POST' && /^\/v1\/control\/action-(?:items|center)\/[^/]+\/claim$/.test(url.pathname)) {
      const itemId = decodeURIComponent(url.pathname.split('/')[4]!)
      const found = (opts.actionItems ?? []).find((i) => i.item_id === itemId)
      res.end(
        JSON.stringify({
          ok: true,
          claimed: true,
          ticket_id: String(found?.ticket_id ?? `TK-${itemId}`),
          item: found ?? null,
        }),
      )
      return
    }
    if (req.method === 'GET' && url.pathname === '/v1/control/tickets') {
      res.end(JSON.stringify({ ok: true, tickets: opts.tickets ?? [] }))
      return
    }
    if (req.method === 'POST' && /^\/v1\/control\/tickets\/[^/]+\/claim$/.test(url.pathname)) {
      const ticketId = decodeURIComponent(url.pathname.split('/')[4]!)
      const tk = (opts.tickets ?? []).find((t) => t.ticket_id === ticketId)
      const fencing = nextFencing++
      res.end(
        JSON.stringify({
          ok: true,
          claimed: true,
          ticket: { ...(tk ?? { ticket_id: ticketId }), status: 'in_progress' },
          lease: {
            lease_id: `lease-${ticketId}-${fencing}`,
            lock_key: `ticket:${ticketId}`,
            kind: 'ticket_lease',
            fencing_token: fencing,
            holder_runner_id: 'runner-opp-01',
            holder_agent_id: 'agent-1',
            acquired_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          },
          context: { ticket: tk ?? { ticket_id: ticketId }, handoffs: [], comments: [] },
        }),
      )
      return
    }
    if (req.method === 'GET' && /^\/v1\/control\/tickets\/[^/]+\/context$/.test(url.pathname)) {
      const ticketId = decodeURIComponent(url.pathname.split('/')[4]!)
      const tk = (opts.tickets ?? []).find((t) => t.ticket_id === ticketId)
      res.end(JSON.stringify({ ok: true, ticket: tk ?? { ticket_id: ticketId, status: 'in_progress' }, handoffs: [], comments: [] }))
      return
    }
    if (req.method === 'POST' && /^\/v1\/control\/tickets\/[^/]+\/handoffs$/.test(url.pathname)) {
      const ticketId = decodeURIComponent(url.pathname.split('/')[4]!)
      handoffCalls.push({ ticketId, body })
      const savedHandoff = {
        ...body,
        handoff_id: String(body.handoff_id ?? `ho-${handoffCalls.length}`),
        ticket_id: ticketId,
        thread_seq: handoffCalls.length,
        created_at: String(body.created_at ?? new Date().toISOString()),
      }
      res.end(JSON.stringify({ ok: true, handoff: savedHandoff, thread_seq: handoffCalls.length }))
      return
    }
    if (req.method === 'POST' && /^\/v1\/control\/tickets\/[^/]+\/close$/.test(url.pathname)) {
      const ticketId = decodeURIComponent(url.pathname.split('/')[4]!)
      closeCalls.push({ ticketId, body })
      res.end(JSON.stringify({ ok: true, status: 'done', lease_released: true }))
      return
    }
    if (req.method === 'PATCH' && /^\/v1\/control\/tickets\/[^/]+$/.test(url.pathname)) {
      const ticketId = decodeURIComponent(url.pathname.split('/')[4]!)
      patchCalls.push({ ticketId, body })
      res.end(JSON.stringify({ ok: true, status: body.status ?? 'in_review' }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/v1/control/locks/acquire') {
      const fencing = nextFencing++
      res.end(
        JSON.stringify({
          ok: true,
          lease: {
            lock_key: body.lock_key,
            lease_id: `lease-${fencing}`,
            kind: String(body.kind ?? 'ticket_lease'),
            fencing_token: fencing,
            holder_runner_id: String(body.holder_runner_id ?? 'runner-opp-01'),
            holder_agent_id: String(body.holder_agent_id ?? 'agent-1'),
            acquired_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          },
        }),
      )
      return
    }
    if (req.method === 'POST' && (url.pathname === '/v1/control/locks/renew' || url.pathname === '/v1/control/locks/release')) {
      res.end(JSON.stringify({ ok: true, released: true, lease: { lease_id: String(body.lease_id ?? 'lease'), lock_key: String(body.lock_key ?? 'lock'), kind: 'ticket_lease', fencing_token: Number(body.fencing_token ?? 1), holder_runner_id: 'runner-opp-01', holder_agent_id: 'agent-1', acquired_at: new Date().toISOString(), expires_at: new Date(Date.now() + 300_000).toISOString() } }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/v1/control/opportunities/kb/wiki/pages') {
      res.end(JSON.stringify({ ok: true, pages: Object.values(wikiPages) }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/v1/control/opportunities/kb/wiki/page') {
      const slug = url.searchParams.get('slug') ?? ''
      const page = wikiPages[slug]
      if (!page) {
        res.statusCode = 404
        res.end(JSON.stringify({ ok: false, error: 'not_found' }))
        return
      }
      res.end(JSON.stringify({ ok: true, page }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/v1/control/opportunities/kb/wiki/lint') {
      res.end(JSON.stringify(opts.wikiLint ?? { ok: true, healthy: false, issues_count: 3, total_pages: 10 }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/v1/control/opportunities/kb/wiki/query') {
      res.end(JSON.stringify({ ok: true, matched_pages: [] }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/v1/control/cluster/dispatch') {
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'not_found' }))
      return
    }
    if (req.method === 'POST' && (url.pathname === '/v1/control/runs' || url.pathname === '/v1/control/loop-logs/batch')) {
      res.end(JSON.stringify({ ok: true, accepted: [], duplicates: [] }))
      return
    }
    res.end(JSON.stringify({ ok: true }))
  })

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
  const addr = server.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    closeCalls,
    patchCalls,
    handoffCalls,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

describe('Worktree D: Patrol Daemon Deadlock Fixes & System Project Protection', () => {
  it('expands WIKI_PREFIXED_SLUG_RE to match all Karpathy LLM Wiki prefixes (topic, synthesis, pitfall, partner, incident_log + legacy)', () => {
    const sampleText = [
      'Referenced [[topic/shopify-payout-reconciliation]] and synthesis/weekly-opportunity-go-nogo.',
      'Linked pitfall/cloudflare-d1-busy-timeout, partner/devto-creator-outreach, and incident_log/2027-01-cron-stall.',
      'Also checked site/dtcshield, playbook/seo-indexing, and competitor/rival-tool.',
    ].join('\n')

    const slugs = extractCandidateWikiSlugs([sampleText])
    expect(slugs).toEqual(
      expect.arrayContaining([
        'topic/shopify-payout-reconciliation',
        'synthesis/weekly-opportunity-go-nogo',
        'pitfall/cloudflare-d1-busy-timeout',
        'partner/devto-creator-outreach',
        'incident_log/2027-01-cron-stall',
        'site/dtcshield',
        'playbook/seo-indexing',
        'competitor/rival-tool',
      ]),
    )

    for (const expected of [
      'topic/wcag-audit',
      'synthesis/q1-micro-saas',
      'pitfall/cors-extra-headers',
      'partner/agency-lead-1',
      'incident_log/dns-ttl-spike',
    ]) {
      WIKI_PREFIXED_SLUG_RE.lastIndex = 0
      expect(WIKI_PREFIXED_SLUG_RE.test(expected)).toBe(true)
    }
  })

  it('protects all _* system/virtual projects (_new_opportunity, _platform, _console) from probing <reposRoot>/_* or apps.json', () => {
    const reposRoot = makeTempDir('patrol-sys-proj-')
    const bogusOppRepo = join(reposRoot, '_new_opportunity')
    const bogusPlatformDir = join(reposRoot, '_platform')
    const bogusCustomVirtual = join(reposRoot, '_wiki_virtual')
    const realAisaasDir = join(reposRoot, 'aisaas')
    const realConsoleDir = join(reposRoot, 'aisaas-dashboard')
    mkdirSync(bogusOppRepo, { recursive: true })
    mkdirSync(bogusPlatformDir, { recursive: true })
    mkdirSync(bogusCustomVirtual, { recursive: true })
    mkdirSync(realAisaasDir, { recursive: true })
    mkdirSync(realConsoleDir, { recursive: true })

    const appsJsonPath = join(reposRoot, 'apps.json')
    writeFileSync(
      appsJsonPath,
      JSON.stringify({
        apps: {
          _new_opportunity: { app_id: '_new_opportunity', local_dir: bogusOppRepo },
          _wiki_virtual: { app_id: '_wiki_virtual', local_dir: bogusCustomVirtual },
        },
      }),
      'utf8',
    )

    expect(isSystemOrVirtualProjectId('_new_opportunity')).toBe(true)
    expect(isSystemOrVirtualProjectId('_platform')).toBe(true)
    expect(isSystemOrVirtualProjectId('_console')).toBe(true)
    expect(isSystemOrVirtualProjectId('dtcshield')).toBe(false)

    expect(isVirtualNonRepoProjectId('_new_opportunity')).toBe(true)
    expect(isVirtualNonRepoProjectId('_wiki_virtual')).toBe(true)
    expect(isVirtualNonRepoProjectId('_platform')).toBe(false)
    expect(isVirtualNonRepoProjectId('_console')).toBe(false)

    // _new_opportunity and any other _* virtual project MUST NEVER resolve to <reposRoot>/_*
    expect(
      resolveProjectLocalDir('_new_opportunity', { reposRootDir: reposRoot, appsConfigPath: appsJsonPath }),
    ).toBeUndefined()
    expect(
      resolveProjectLocalDir('_wiki_virtual', { reposRootDir: reposRoot, appsConfigPath: appsJsonPath }),
    ).toBeUndefined()

    // _platform and _console still resolve to their real repos, never to <reposRoot>/_platform
    expect(
      resolveProjectLocalDir('_platform', { reposRootDir: reposRoot, appsConfigPath: appsJsonPath }),
    ).toBe(realAisaasDir)
    expect(
      resolveProjectLocalDir('_console', { reposRootDir: reposRoot, appsConfigPath: appsJsonPath }),
    ).toBe(realConsoleDir)

    // When neither aisaas nor aisaas-dashboard exists, _platform/_console MUST NOT fall through to <reposRoot>/_platform
    const emptyRepos = makeTempDir('patrol-empty-repos-')
    mkdirSync(join(emptyRepos, '_platform'), { recursive: true })
    mkdirSync(join(emptyRepos, '_console'), { recursive: true })
    expect(
      resolveProjectLocalDir('_platform', { reposRootDir: emptyRepos, appsConfigPath: join(emptyRepos, 'none.json') }),
    ).toBeUndefined()
    expect(
      resolveProjectLocalDir('_console', { reposRootDir: emptyRepos, appsConfigPath: join(emptyRepos, 'none.json') }),
    ).toBeUndefined()
  })

  it('resolves Catch-22 deadlock in verifyRemoteApiOpsEvidence for opportunity_weekly_brief while keeping strict verification for wiki_curate', async () => {
    const mockClient = {
      getWikiEvalRun: vi.fn(async () => null),
      listWikiEvalRuns: vi.fn(async () => []),
      lintOpportunityWiki: vi.fn(async () => ({ ok: true, healthy: false, issues_count: 2 })),
      getOpportunityWikiPage: vi.fn(async () => null),
      listOpportunityWikiPages: vi.fn(async () => []),
    }

    // 1. Complete structured handoff for opportunity_weekly_brief (NO direct wiki write!) -> verified + autoCloseEligible!
    const briefVerified = await verifyRemoteApiOpsEvidence({
      client: mockClient,
      mode: 'research_analysis',
      ticketTitle: '[机会预研 82] Shopify Tax Remittance Calculator Micro-SaaS',
      ticketDescription:
        'Deliver your structured Go/No-Go synthesis directly in your ticket handoff — DO NOT attempt to run `wiki write` directly; Console ticket-close hook automatically ingests your structured handoff into the Opportunity Wiki.',
      ticketType: 'research',
      ticketSymptoms: ['opportunity_weekly_brief', 'opportunity_topic:topic-tax-82'],
      payload: { execution_mode: 'research_analysis', opportunity_topic_id: 'topic-tax-82' },
      agyRes: makePassingAgyResult(),
      runStartedAtMs: Date.now() - 5000,
    })
    expect(briefVerified.verified).toBe(true)
    expect(briefVerified.autoCloseEligible).toBe(true)
    expect(briefVerified.kind).toBe('research_analysis')
    expect(briefVerified.verifiedEvidenceRefs).toContain(
      'remote_verify:research_handoff_complete:server_wiki_ingest',
    )

    // 2. Incomplete handoff (short summary < 120 chars or < 2 facts) -> MUST STILL fail closed
    const incompleteSummary = await verifyRemoteApiOpsEvidence({
      client: mockClient,
      mode: 'research_analysis',
      ticketTitle: '[机会预研 82] Short Summary Case',
      ticketType: 'research',
      ticketSymptoms: ['opportunity_weekly_brief'],
      agyRes: makePassingAgyResult({ summary: 'Too short summary under 120 characters.' }),
      runStartedAtMs: Date.now() - 5000,
    })
    expect(incompleteSummary.verified).toBe(false)
    expect(incompleteSummary.autoCloseEligible).toBe(false)

    const incompleteFacts = await verifyRemoteApiOpsEvidence({
      client: mockClient,
      mode: 'research_analysis',
      ticketTitle: '[机会预研 82] Few Facts Case',
      ticketType: 'research',
      ticketSymptoms: ['opportunity_weekly_brief'],
      agyRes: makePassingAgyResult({ verified_facts: ['Only one fact'] }),
      runStartedAtMs: Date.now() - 5000,
    })
    expect(incompleteFacts.verified).toBe(false)
    expect(incompleteFacts.autoCloseEligible).toBe(false)

    // 3. Strict remote-write verification MUST remain enforced for wiki_curate even with a complete handoff!
    const wikiCurateUnverified = await verifyRemoteApiOpsEvidence({
      client: mockClient,
      mode: 'remote_api_ops',
      ticketTitle: '[周度知识库治理] 2027-W01 Wiki Lint & Dedup',
      ticketType: 'wiki_curate',
      assignedSkillId: 'aisaaskit-platform-evolve',
      agyRes: makePassingAgyResult({ mode: 'remote_api_ops', resolution: 'fixed' }),
      runStartedAtMs: Date.now() - 5000,
    })
    expect(wikiCurateUnverified.verified).toBe(false)
    expect(wikiCurateUnverified.kind).toBe('wiki_curate')
    expect(wikiCurateUnverified.autoCloseEligible).toBe(false)

    // 4. When Console Wiki already has a synthesis/* page referenced in handoff, readback matches via expanded WIKI_PREFIXED_SLUG_RE
    const clientWithSynthesis = {
      ...mockClient,
      getOpportunityWikiPage: vi.fn(async (slug: string) =>
        slug === 'synthesis/invoice-audit-go-nogo'
          ? {
              slug,
              title: 'Invoice Audit Go/No-Go',
              updated_at: new Date().toISOString(),
              markdown: '# Invoice Audit Synthesis\n\nComplete market demand, pricing teardown, and Cloudflare Workers execution plan over 120 characters.',
            }
          : null,
      ),
    }
    const readbackVerified = await verifyRemoteApiOpsEvidence({
      client: clientWithSynthesis,
      mode: 'research_analysis',
      ticketTitle: '[机会预研 88] Invoice Audit',
      ticketType: 'research',
      agyRes: makePassingAgyResult(),
      runStartedAtMs: Date.now() - 5000,
    })
    expect(readbackVerified.verified).toBe(true)
    expect(readbackVerified.verifiedEvidenceRefs).toContain(
      'remote_verify:wiki_research:synthesis/invoice-audit-go-nogo',
    )
  })

  it('end-to-end tick: _new_opportunity weekly brief skips worktree/smokeUrl and closes done without Catch-22 deadlock', async () => {
    const fallbackCwd = makeTempDir('patrol-opp-research-cwd-')
    const worktreeBase = makeTempDir('patrol-opp-wt-base-')
    const reposRoot = makeTempDir('patrol-opp-repos-')
    mkdirSync(join(reposRoot, '_new_opportunity'), { recursive: true })

    const mock = await startDeadlockMockServer({
      tickets: [
        {
          ticket_id: 'TK-opp-weekly-84',
          project_id: '_new_opportunity',
          env: 'production',
          type: 'research',
          priority: 'P1',
          status: 'ready',
          title: '[机会预研 84] Zero-OAuth EU VAT Number Bulk Validator',
          description:
            'STRICT READ-ONLY RESEARCH BRIEF — DO NOT attempt to run `wiki write` directly; Console ticket-close hook automatically ingests your structured handoff into the Opportunity Wiki (referencing [[topic/eu-vat-bulk-validator]]).',
          symptoms: [
            'opportunity_weekly_brief',
            'opportunity_topic:topic-vat-84',
            'execution_mode:research_analysis',
          ],
          payload: {
            execution_mode: 'research_analysis',
            no_repo_mutation: true,
            opportunity_topic_id: 'topic-vat-84',
          },
        },
      ],
    })

    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) =>
      makePassingAgyResult({
        mode: inv.mode,
        model: inv.model,
        effort: inv.effort,
        command: inv.command,
        resolution: 'needs_review',
      }),
    )

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok', retryDelaysMs: [] })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-opp-01',
        env: 'production',
        autonomy: 'A2',
        executor: 'agy',
        smokeUrl: DEFAULT_SMOKE_URL,
        inMemoryStore: true,
        reposRootDir: reposRoot,
        appsConfigPath: join(reposRoot, 'missing-apps.json'),
        worktreeBaseDir: worktreeBase,
        defaultResearchCwd: fallbackCwd,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.results).toHaveLength(1)
      const res = summary.results[0]!
      expect(res.ticket_id).toBe('TK-opp-weekly-84')
      expect(res.ticket_status).toBe('done')
      expect(res.agy_execution?.mode).toBe('research_analysis')
      expect(res.agy_execution?.cwd).toBe(fallbackCwd)
      expect(res.agy_execution?.cwd).not.toContain('_new_opportunity')
      expect(res.agy_execution?.cwd).not.toContain('wt-tk-')

      // Prompt must omit default smoke URL for _new_opportunity
      const inv = agyRunner.mock.calls[0]![0]
      expect(inv.prompt).not.toContain(DEFAULT_SMOKE_URL)

      // Closed as done (so Console's ingestTicketOutcomeToWiki hook fires automatically)
      expect(mock.closeCalls).toHaveLength(1)
      expect(mock.closeCalls[0]?.ticketId).toBe('TK-opp-weekly-84')
      expect(String(mock.closeCalls[0]?.body.note)).toContain(
        'remote_verify:research_handoff_complete:server_wiki_ingest',
      )
      expect(mock.patchCalls.filter((p) => p.body.status === 'in_review')).toHaveLength(0)
    } finally {
      await mock.close()
    }
  })
})
