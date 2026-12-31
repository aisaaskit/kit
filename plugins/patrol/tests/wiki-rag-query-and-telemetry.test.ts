import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgyDaemonInvocationAllowed,
  buildWikiQueryForWorkItem,
  DashboardHttpClient,
  formatWikiRagTelemetryLine,
  hydrateWikiKnowledgeForWorkItem,
  OpportunityWikiQueryPage,
  runDaemonTick,
} from '../src/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'aisaas-wiki-rag-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text }
  }
}

async function startWikiRagMockServer(opts: {
  wikiPages?: OpportunityWikiQueryPage[]
  wikiDelayMs?: number
  wikiStatus?: number
  ticketTitle?: string
  ticketProjectId?: string
  ticketId?: string
}) {
  const wikiQueries: string[] = []
  const ticketId = opts.ticketId ?? 'TK-wiki-rag-01'
  const projectId = opts.ticketProjectId ?? 'anglecue'
  const title =
    opts.ticketTitle ?? '[Daily Report] Paddle checkout webhook & credits quota lift (2026-12-28)'

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const method = req.method ?? 'GET'
    const body = await readBody(req)
    const send = (status: number, payload: unknown) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Connection', 'close')
      res.end(JSON.stringify(payload))
    }

    if (method === 'POST' && pathname === '/v1/control/opportunities/kb/wiki/query') {
      const q = String((body as Record<string, unknown>).query ?? '')
      wikiQueries.push(q)
      if (opts.wikiDelayMs && opts.wikiDelayMs > 0) {
        await new Promise((r) => setTimeout(r, opts.wikiDelayMs))
      }
      if (opts.wikiStatus && opts.wikiStatus >= 400) {
        return send(opts.wikiStatus, { ok: false, error: 'wiki_query_failed' })
      }
      return send(200, { ok: true, matched_pages: opts.wikiPages ?? [] })
    }
    if (method === 'GET' && pathname === '/v1/sdk-policy') {
      return send(200, { ok: true, policy: { cli: { min_required: '0.1.0' } } })
    }
    if (method === 'POST' && pathname === '/v1/control/agents/snapshot') {
      return send(200, { ok: true, updated_instances: 1, updated_quota_groups: 0 })
    }
    if (method === 'POST' && pathname === '/v1/control/runners/skills-heartbeat') {
      return send(200, { ok: true })
    }
    if (method === 'POST' && pathname === '/v1/control/runs') {
      const b = (body ?? {}) as Record<string, unknown>
      return send(200, { ok: true, run_id: b.run_id ?? 'run-1', revision: b.revision ?? 1 })
    }
    if (method === 'GET' && pathname === '/v1/control/projects') {
      return send(200, { ok: true, projects: [] })
    }
    if (method === 'GET' && pathname === '/v1/control/action-center') {
      return send(200, { ok: true, items: [] })
    }
    const baseTicket = {
      ticket_id: ticketId,
      type: 'bug',
      project_id: projectId,
      env: 'production',
      title,
      description: 'Verify wiki RAG telemetry and query normalization',
      status: 'ready',
      priority: 'P1',
      symptoms: [],
      thread_seq: 0,
      assignee_agent_id: null,
      action_item_id: null,
      created_at: '2026-12-28T00:00:00Z',
      updated_at: '2026-12-28T00:00:00Z',
    }
    if (method === 'GET' && pathname === '/v1/control/tickets') {
      return send(200, { ok: true, tickets: [baseTicket] })
    }
    if (method === 'POST' && pathname === '/v1/control/cluster/dispatch') {
      return send(404, { error: 'not_found' })
    }
    if (method === 'POST' && pathname === `/v1/control/tickets/${ticketId}/claim`) {
      return send(200, {
        ticket: { ...baseTicket, status: 'in_progress' },
        lease: {
          lease_id: 'lease-rag-1',
          lock_key: `ticket:${ticketId}`,
          fencing_token: 1,
          holder_agent_id: 'agent',
          holder_runner_id: 'runner-01',
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        },
      })
    }
    if (method === 'GET' && pathname === `/v1/control/tickets/${ticketId}/context`) {
      return send(200, {
        ticket: { ...baseTicket, status: 'in_progress' },
        latest_handoff: null,
        threads: [],
        memories: [],
      })
    }
    if (method === 'POST' && pathname === `/v1/control/tickets/${ticketId}/handoffs`) {
      return send(201, {
        handoff: {
          handoff_id: 'ho-rag-1',
          ticket_id: ticketId,
          thread_seq: 1,
          created_at: '2026-12-28T00:00:00Z',
          ...(body as Record<string, unknown>),
        },
      })
    }
    if (method === 'POST' && pathname === `/v1/control/tickets/${ticketId}/close`) {
      return send(200, { ok: true, ticket: { ...baseTicket, status: 'done' }, lease_released: true })
    }
    if (method === 'POST' && pathname === '/v1/control/locks/renew') {
      return send(200, { ok: true, expires_at: new Date(Date.now() + 300_000).toISOString() })
    }
    if (method === 'POST' && pathname === '/v1/control/locks/release') {
      return send(200, { ok: true, released: true })
    }
    if (method === 'POST' && pathname === '/v1/control/loop-logs/batch') {
      const b = (body ?? {}) as { entries?: Array<{ log_id?: string }> }
      return send(200, {
        accepted: (b.entries ?? []).map((e) => e.log_id ?? 'log'),
        duplicates: [],
      })
    }
    if (method === 'PATCH' && pathname === `/v1/control/tickets/${ticketId}`) {
      return send(200, { ticket: { ...baseTicket, status: 'in_review' } })
    }
    if (method === 'POST' && pathname === `/v1/control/tickets/${ticketId}/comments`) {
      return send(200, { ok: true, thread_seq: 2 })
    }
    return send(404, { error: `Unhandled route ${method} ${pathname}` })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock server')
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    wikiQueries,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

describe('Patrol Daemon Auto-RAG query normalization and structured telemetry', () => {
  it('strips noisy template prefixes and weights project_id + core business entities', () => {
    const q1 = buildWikiQueryForWorkItem(
      'anglecue',
      '[Daily Report] Paddle checkout webhook & credits quota lift (2026-12-28)',
    )
    expect(q1).not.toMatch(/Daily Report/i)
    expect(q1).not.toContain('2026-12-28')
    expect(q1.startsWith('anglecue anglecue ')).toBe(true)
    expect((q1.match(/\bPaddle\b/g) ?? []).length).toBeGreaterThanOrEqual(2)
    expect((q1.match(/\bcheckout\b/g) ?? []).length).toBeGreaterThanOrEqual(2)
    expect((q1.match(/\bwebhook\b/g) ?? []).length).toBeGreaterThanOrEqual(2)

    const q2 = buildWikiQueryForWorkItem(
      'dtcshield',
      '[P1] [Daily Patrol] dtcshield (dtcshield.com) llms.txt & supplement facts QA failure',
    )
    expect(q2).not.toMatch(/Daily Patrol/i)
    expect(q2).not.toContain('[P1]')
    expect(q2.startsWith('dtcshield ')).toBe(true)
    expect((q2.match(/\bdtcshield\b/gi) ?? []).length).toBeGreaterThanOrEqual(2)
    expect((q2.match(/llms\.txt/g) ?? []).length).toBeGreaterThanOrEqual(2)

    const q3 = buildWikiQueryForWorkItem(
      'dtcshield',
      '[GEO Auto-Evo] supplement facts label maker 引用率优化',
    )
    expect(q3).not.toMatch(/GEO Auto-Evo/i)
    expect(q3.startsWith('dtcshield dtcshield ')).toBe(true)
    expect(q3).toContain('supplement facts label maker')

    const q4 = buildWikiQueryForWorkItem(
      'chaos',
      '【自动化监控】AdSense CLS 抖动告警 2026-12-27',
    )
    expect(q4).not.toContain('自动化监控')
    expect(q4).not.toContain('2026-12-27')
    expect(q4.startsWith('chaos chaos ')).toBe(true)
    expect((q4.match(/\bAdSense\b/g) ?? []).length).toBeGreaterThanOrEqual(2)
    expect((q4.match(/\bCLS\b/g) ?? []).length).toBeGreaterThanOrEqual(2)

    const q5 = buildWikiQueryForWorkItem(
      '_platform',
      '[机会预研 03] Shopify 退货合规 SaaS 定价与竞品拆解',
    )
    expect(q5).not.toContain('_platform')
    expect(q5).not.toContain('机会预研')
    expect((q5.match(/\bShopify\b/g) ?? []).length).toBeGreaterThanOrEqual(2)
    expect((q5.match(/\bSaaS\b/g) ?? []).length).toBeGreaterThanOrEqual(2)

    const q6 = buildWikiQueryForWorkItem(
      'listvaro',
      '[机会预研 XX] [Shopify] CSV export D1 migration',
    )
    expect(q6).not.toContain('机会预研')
    expect(q6).toContain('Shopify')
    expect(q6.length).toBeLessThanOrEqual(240)

    // Fallback when title consists solely of noisy tags
    const q7 = buildWikiQueryForWorkItem('wac', '[Daily Patrol]')
    expect(q7).toContain('wac')
    expect(q7.length).toBeGreaterThan(0)
  })

  it('formats exact single-line wiki_rag telemetry and detects hits vs timeout vs HTTP error', async () => {
    expect(
      formatWikiRagTelemetryLine({
        ticketId: 'TK-123',
        projectId: 'dtcshield',
        hits: 2,
        timedOut: false,
        latencyMs: 47.4,
        slugs: ['site/dtcshield', 'pitfall/d1-migration'],
      }),
    ).toBe(
      '[patrol-daemon] wiki_rag ticket=TK-123 project=dtcshield hits=2 timeout=false latency_ms=47 slugs=site/dtcshield,pitfall/d1-migration',
    )

    expect(
      formatWikiRagTelemetryLine({
        ticketId: 'TK-999',
        projectId: '_platform',
        hits: 0,
        timedOut: true,
        latencyMs: 3001,
        slugs: [],
      }),
    ).toBe(
      '[patrol-daemon] wiki_rag ticket=TK-999 project=_platform hits=0 timeout=true latency_ms=3001 slugs=none',
    )

    const slowMock = await startWikiRagMockServer({ wikiDelayMs: 250 })
    const errMock = await startWikiRagMockServer({ wikiStatus: 500 })
    try {
      const slowClient = new DashboardHttpClient({ baseUrl: slowMock.baseUrl, token: 'tok' })
      const slowLogs: string[] = []
      const slowRes = await hydrateWikiKnowledgeForWorkItem({
        client: slowClient,
        ticketId: 'TK-timeout-1',
        projectId: 'anglecue',
        title: '[Daily Patrol] Paddle checkout failure',
        timeoutMs: 60,
        onLog: (line) => slowLogs.push(line),
      })
      expect(slowRes.timedOut).toBe(true)
      expect(slowRes.pages).toEqual([])
      expect(slowLogs).toHaveLength(1)
      expect(slowLogs[0]).toMatch(
        /^\[patrol-daemon\] wiki_rag ticket=TK-timeout-1 project=anglecue hits=0 timeout=true latency_ms=\d+ slugs=none$/,
      )

      const errClient = new DashboardHttpClient({ baseUrl: errMock.baseUrl, token: 'tok' })
      const errLogs: string[] = []
      const errRes = await hydrateWikiKnowledgeForWorkItem({
        client: errClient,
        ticketId: 'TK-err-1',
        projectId: 'listvaro',
        title: '[自动化监控] D1 migration error',
        timeoutMs: 500,
        onLog: (line) => errLogs.push(line),
      })
      expect(errRes.timedOut).toBe(false)
      expect(errRes.pages).toEqual([])
      expect(errLogs).toHaveLength(1)
      expect(errLogs[0]).toMatch(
        /^\[patrol-daemon\] wiki_rag ticket=TK-err-1 project=listvaro hits=0 timeout=false latency_ms=\d+ slugs=none$/,
      )
    } finally {
      await slowMock.close()
      await errMock.close()
    }
  })

  it('emits structured wiki_rag telemetry and sends cleaned weighted query during runDaemonTick', async () => {
    const tmpDir = makeTempDir()
    const mock = await startWikiRagMockServer({
      ticketId: 'TK-live-rag-1',
      ticketProjectId: 'anglecue',
      ticketTitle: '[Daily Report] Paddle checkout webhook & credits quota lift (2026-12-28)',
      wikiPages: [
        {
          slug: 'playbook/tool-site-monetization-ads-vs-paddle-credits',
          page_type: 'playbook',
          title: 'Tool Site Monetization',
          summary: 'Plan A credits-first with Paddle checkout.',
        },
        {
          slug: 'pitfall/credits-quota-lift',
          page_type: 'pitfall',
          title: 'Paid Quota Lift',
          summary: 'Paid upgrades must immediately lift free daily caps.',
        },
      ],
    })

    const ragLogs: string[] = []
    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => ({
      ok: true,
      verdict: 'passed' as const,
      resolution: 'fixed' as const,
      duration_ms: 10,
      model: inv.model,
      effort: inv.effort,
      mode: inv.mode,
      command: inv.command,
      exit_code: 0,
      tokens_in: 40,
      tokens_out: 15,
      cost_usd: 0.0003,
      summary: 'Done',
      verified_facts: ['ok'],
      completed_steps: ['done'],
      dead_ends: [],
      next_actions: [],
      open_blockers: [],
      evidence_refs: [],
    }))

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://anglecue.app',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: 'anglecue',
        maxItems: 1,
        maxConcurrent: 1,
        heartbeatIntervalMs: 0,
        inMemoryStore: true,
        reposRootDir: tmpDir,
        appsConfigPath: join(tmpDir, 'apps.json'),
        defaultResearchCwd: tmpDir,
        agyRunner,
        onWikiRagLog: (line) => ragLogs.push(line),
      })

      expect(summary.ok, JSON.stringify(summary)).toBe(true)
      expect(mock.wikiQueries).toHaveLength(1)
      expect(mock.wikiQueries[0]).not.toMatch(/Daily Report/i)
      expect(mock.wikiQueries[0]).toContain('anglecue anglecue')
      expect(mock.wikiQueries[0]).toContain('Paddle')

      expect(ragLogs).toHaveLength(1)
      expect(ragLogs[0]).toMatch(
        /^\[patrol-daemon\] wiki_rag ticket=TK-live-rag-1 project=anglecue hits=2 timeout=false latency_ms=\d+ slugs=playbook\/tool-site-monetization-ads-vs-paddle-credits,pitfall\/credits-quota-lift$/,
      )
    } finally {
      await mock.close()
    }
  })
})
