import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgyDaemonInvocationAllowed,
  buildAgyDaemonInvocation,
  ControlActionItem,
  ControlTicket,
  DashboardHttpClient,
  inferWikiEvalRoleForTicket,
  isPlatformCliWorkItem,
  PLATFORM_CLI_WORKITEM_RE,
  runDaemonTick,
} from '../src/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'aisaas-wiki-eval-role-'): string {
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
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  return raw ? JSON.parse(raw) : undefined
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

interface RecordedRequest {
  method: string
  pathname: string
  evalRoleHeader?: string
  body?: unknown
}

async function startEvalRoleMockServer(
  tickets: Array<Partial<ControlTicket> & { ticket_id: string; project_id: string; title: string }>,
): Promise<{
  server: Server
  baseUrl: string
  requests: RecordedRequest[]
  close: () => Promise<void>
}> {
  const now = new Date().toISOString()
  const ticketMap = new Map<string, Record<string, unknown>>()
  const requests: RecordedRequest[] = []
  let seq = 1

  for (const tk of tickets) {
    ticketMap.set(tk.ticket_id, {
      type: 'wiki_curate',
      env: 'production',
      description: 'Run wiki eval task',
      status: 'ready',
      priority: 'P2',
      symptoms: [],
      thread_seq: 0,
      assignee_agent_id: null,
      action_item_id: null,
      created_at: now,
      updated_at: now,
      ...tk,
    })
  }

  const server = createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname
    const body = method === 'GET' ? undefined : await readBody(req)
    const rawRoleHeader = req.headers['x-wiki-eval-role']
    const evalRoleHeader = Array.isArray(rawRoleHeader) ? rawRoleHeader[0] : rawRoleHeader

    requests.push({ method, pathname, evalRoleHeader, body })

    if (method === 'POST' && pathname === '/v1/control/agents/snapshot') {
      return sendJson(res, 200, { ok: true, updated_instances: 1, updated_quota_groups: 1 })
    }
    if (method === 'POST' && pathname === '/v1/control/runners/skills-heartbeat') {
      return sendJson(res, 200, { ok: true })
    }
    if (method === 'GET' && pathname === '/v1/control/action-center') {
      return sendJson(res, 200, { items: [] })
    }
    if (method === 'GET' && pathname === '/v1/control/projects') {
      return sendJson(res, 200, { projects: [] })
    }
    if (method === 'GET' && pathname === '/v1/control/tickets') {
      return sendJson(res, 200, { tickets: Array.from(ticketMap.values()) })
    }
    if (method === 'POST' && pathname === '/v1/control/cluster/dispatch') {
      return sendJson(res, 404, { error: 'not_found' })
    }
    if (method === 'POST' && pathname === '/v1/control/opportunities/kb/wiki/query') {
      return sendJson(res, 200, { matched_pages: [] })
    }
    if (method === 'POST' && pathname === '/v1/control/runs') {
      return sendJson(res, 200, { ok: true, run_id: 'run_mock', revision: 1 })
    }
    if (method === 'POST' && pathname === '/v1/control/loop-logs/batch') {
      const logs = Array.isArray((body as { logs?: unknown[] })?.logs)
        ? ((body as { logs: Array<{ log_id?: string }> }).logs ?? [])
        : []
      return sendJson(res, 200, { accepted: logs.map((l) => l.log_id ?? 'log'), duplicates: [] })
    }

    const claimMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/claim$/)
    if (method === 'POST' && claimMatch) {
      const tid = decodeURIComponent(claimMatch[1]!)
      const tk = ticketMap.get(tid)
      if (!tk) return sendJson(res, 404, { error: 'not_found' })
      tk.status = 'in_progress'
      const fencing = seq++
      return sendJson(res, 200, {
        ok: true,
        ticket: tk,
        lease: {
          lease_id: `lease-${tid}`,
          lock_key: `ticket:${tid}`,
          kind: 'ticket_lease',
          fencing_token: fencing,
          holder_agent_id: 'agent-test',
          holder_runner_id: 'runner-test',
          acquired_at: now,
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        },
        context: {
          ticket: tk,
          latest_handoff: null,
          threads: [],
          memories: [],
        },
      })
    }

    const ctxMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/context$/)
    if (method === 'GET' && ctxMatch) {
      const tid = decodeURIComponent(ctxMatch[1]!)
      const tk = ticketMap.get(tid)
      if (!tk) return sendJson(res, 404, { error: 'not_found' })
      return sendJson(res, 200, {
        ticket: tk,
        latest_handoff: null,
        threads: [],
        memories: [],
      })
    }

    const handoffMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/handoffs$/)
    if (method === 'POST' && handoffMatch) {
      const tid = decodeURIComponent(handoffMatch[1]!)
      const tk = ticketMap.get(tid)
      if (tk) tk.thread_seq = Number(tk.thread_seq ?? 0) + 1
      return sendJson(res, 200, {
        ok: true,
        handoff: { ...(body as Record<string, unknown>), thread_seq: tk?.thread_seq ?? 1 },
      })
    }

    const closeMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/close$/)
    if (method === 'POST' && closeMatch) {
      const tid = decodeURIComponent(closeMatch[1]!)
      const tk = ticketMap.get(tid)
      if (tk) tk.status = 'done'
      return sendJson(res, 200, { ticket: tk ?? { ticket_id: tid, status: 'done' }, note_persisted: true, lease_released: true })
    }

    const patchMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)$/)
    if (method === 'PATCH' && patchMatch) {
      const tid = decodeURIComponent(patchMatch[1]!)
      const tk = ticketMap.get(tid)
      if (tk && body && typeof body === 'object') {
        Object.assign(tk, body)
      }
      return sendJson(res, 200, { ticket: tk ?? { ticket_id: tid } })
    }

    if (method === 'POST' && pathname === '/v1/control/locks/release') {
      return sendJson(res, 200, { ok: true, lock_key: (body as { lock_key?: string })?.lock_key ?? '', fencing_token: 1 })
    }
    if (method === 'POST' && pathname === '/v1/control/locks/renew') {
      return sendJson(res, 200, {
        ok: true,
        lease: {
          lease_id: 'lease-renew',
          lock_key: (body as { lock_key?: string })?.lock_key ?? '',
          kind: 'ticket_lease',
          fencing_token: Number((body as { fencing_token?: number })?.fencing_token ?? 1),
          holder_agent_id: 'agent-test',
          holder_runner_id: 'runner-test',
          acquired_at: now,
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        },
      })
    }

    return sendJson(res, 404, { error: 'unhandled', pathname })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

describe('Patrol daemon PLATFORM_CLI_WORKITEM_RE scope for discover wiki', () => {
  it('matches `discover wiki` commands as well as legacy `wiki query|write|eval`', () => {
    expect(PLATFORM_CLI_WORKITEM_RE.test('Fix aisaaskit discover wiki query timeout')).toBe(true)
    expect(PLATFORM_CLI_WORKITEM_RE.test('Harden discover wiki source remove --env production')).toBe(true)
    expect(PLATFORM_CLI_WORKITEM_RE.test('Support discover wiki eval review flags')).toBe(true)
    expect(PLATFORM_CLI_WORKITEM_RE.test('Legacy wiki query / wiki write / wiki eval support')).toBe(true)

    expect(
      isPlatformCliWorkItem({
        project_id: 'aisaaskit',
        type: 'bug',
        title: 'discover wiki lint fails on stale pages',
      }),
    ).toBe(true)

    expect(
      isPlatformCliWorkItem({
        project_id: 'aisaaskit',
        type: 'bug',
        title: 'Update marketing site hero copy on aisaaskit.app',
      }),
    ).toBe(false)
  })
})

describe('inferWikiEvalRoleForTicket', () => {
  it('returns judge or optimizer from meta.eval_role (case-insensitive)', () => {
    expect(inferWikiEvalRoleForTicket({ meta: { eval_role: 'judge' } })).toBe('judge')
    expect(inferWikiEvalRoleForTicket({ meta: { eval_role: '  OPTIMIZER ' } })).toBe('optimizer')
    expect(
      inferWikiEvalRoleForTicket({
        meta: { eval_role: 'judge' },
        title: '[Wiki Eval Optimize] precedence check',
      }),
    ).toBe('judge')
  })

  it('returns judge or optimizer from type or category', () => {
    expect(inferWikiEvalRoleForTicket({ type: 'wiki_eval_judge' })).toBe('judge')
    expect(inferWikiEvalRoleForTicket({ type: 'WIKI_EVAL_OPTIMIZE' })).toBe('optimizer')
    expect(inferWikiEvalRoleForTicket({ category: 'wiki_eval_judge' })).toBe('judge')
    expect(inferWikiEvalRoleForTicket({ category: 'Wiki_Eval_Optimize' })).toBe('optimizer')
  })

  it('returns judge or optimizer from [Wiki Eval Judge] / [Wiki Eval Optimize] title prefix', () => {
    expect(inferWikiEvalRoleForTicket({ title: '[Wiki Eval Judge] Score run wer-123' })).toBe('judge')
    expect(inferWikiEvalRoleForTicket({ title: '[wiki eval optimize] Close train gaps for wer-123' })).toBe(
      'optimizer',
    )
    expect(inferWikiEvalRoleForTicket({ title: 'Follow-up on [Wiki Eval Judge] report' })).toBeNull()
  })

  it('returns null for normal tickets, invalid roles, null, or undefined', () => {
    expect(inferWikiEvalRoleForTicket(null)).toBeNull()
    expect(inferWikiEvalRoleForTicket(undefined)).toBeNull()
    expect(inferWikiEvalRoleForTicket({})).toBeNull()
    expect(inferWikiEvalRoleForTicket({ title: 'Fix billing webhook', type: 'bug', meta: { eval_role: 'other' } })).toBeNull()
  })
})

describe('Patrol eval role propagation into child process env and ticket HTTP calls', () => {
  function makeItem(overrides: Partial<ControlActionItem>): ControlActionItem {
    return {
      item_id: 'item-1',
      project_id: '_platform',
      env: 'production',
      kind: 'wiki_curate',
      title: 'Regular platform ticket',
      summary: '',
      severity: 'P2',
      autonomy_level: 'A2',
      status: 'open',
      dispatchable: true,
      payload: {},
      ...overrides,
    }
  }

  it('sets AISAAS_WIKI_EVAL_ROLE in invocation.env for judge/optimizer and strips inherited value for normal tickets', () => {
    const judgeInv = buildAgyDaemonInvocation({
      item: makeItem({
        title: '[Wiki Eval Judge] Review wer-001',
        payload: { execution_mode: 'read_only_diagnose' },
      }),
      autonomy: 'A2',
      baseEnv: { PATH: '/usr/bin' },
    })
    expect(judgeInv.allowed).toBe(true)
    if (judgeInv.allowed) {
      expect(judgeInv.env.AISAAS_WIKI_EVAL_ROLE).toBe('judge')
      expect(judgeInv.env.AISAAS_EXECUTION_MODE).toBe('read_only')
    }

    const optInv = buildAgyDaemonInvocation({
      item: makeItem({
        title: '[Wiki Eval Optimize] Improve train recall',
        payload: { meta: { eval_role: 'optimizer' } },
      }),
      autonomy: 'A2',
      baseEnv: { PATH: '/usr/bin', AISAAS_WIKI_EVAL_ROLE: 'judge' },
    })
    expect(optInv.allowed).toBe(true)
    if (optInv.allowed) {
      expect(optInv.env.AISAAS_WIKI_EVAL_ROLE).toBe('optimizer')
    }

    // Normal ticket MUST NOT inherit AISAAS_WIKI_EVAL_ROLE from parent process env
    const normalInv = buildAgyDaemonInvocation({
      item: makeItem({
        title: 'Normal CLI bug fix',
        kind: 'sdk_bug',
      }),
      autonomy: 'A2',
      baseEnv: { PATH: '/usr/bin', AISAAS_WIKI_EVAL_ROLE: 'judge' },
    })
    expect(normalInv.allowed).toBe(true)
    if (normalInv.allowed) {
      expect(normalInv.env.AISAAS_WIKI_EVAL_ROLE).toBeUndefined()
    }
  })

  it('propagates AISAAS_WIKI_EVAL_ROLE to worker env and x-wiki-eval-role header to ticket HTTP calls without cross-ticket leakage', async () => {
    const mock = await startEvalRoleMockServer([
      {
        ticket_id: 'tk-judge-1',
        project_id: '_platform',
        type: 'wiki_curate',
        title: '[Wiki Eval Judge] Evaluate wer-901',
      },
      {
        ticket_id: 'tk-opt-1',
        project_id: '_platform',
        type: 'wiki_curate',
        title: '[Wiki Eval Optimize] Optimize train gaps for wer-901',
      },
      {
        ticket_id: 'tk-normal-1',
        project_id: '_platform',
        type: 'bug',
        title: 'Fix unrelated patrol log formatting',
      },
    ])

    const seenEnvByTicket = new Map<string, string | undefined>()
    const originalEnvRole = process.env.AISAAS_WIKI_EVAL_ROLE
    process.env.AISAAS_WIKI_EVAL_ROLE = 'judge' // ensure leaked parent env does NOT pollute tk-normal-1

    try {
      const stateDir = makeTempDir('patrol-eval-role-state-')
      const client = new DashboardHttpClient({
        baseUrl: mock.baseUrl,
        token: 'tok_test_patrol',
        retryDelaysMs: [],
      })

      const tick = await runDaemonTick({
        client,
        runnerId: 'runner-eval-test',
        env: 'production',
        autonomy: 'A2',
        executor: 'agy',
        stateDir,
        inMemoryStore: true,
        defaultResearchCwd: stateDir,
        maxConcurrent: 1,
        maxItems: 3,
        agyRunner: async (inv: AgyDaemonInvocationAllowed) => {
          const match = inv.prompt.match(/- ticket_id: ([^\n]+)/)
          const tid = match?.[1]?.trim() ?? 'unknown'
          seenEnvByTicket.set(tid, inv.env.AISAAS_WIKI_EVAL_ROLE)
          return {
            ok: true,
            verdict: 'passed',
            resolution: 'needs_review',
            duration_ms: 5,
            model: inv.model,
            effort: inv.effort,
            mode: inv.mode,
            command: inv.command,
            exit_code: 0,
            tokens_in: 10,
            tokens_out: 10,
            cost_usd: 0.001,
            summary: `Completed ${tid}`,
            verified_facts: ['verified'],
            completed_steps: ['step1'],
            dead_ends: [],
            next_actions: [],
            evidence_refs: [],
          }
        },
      })

      expect(tick.results).toHaveLength(3)
      expect(seenEnvByTicket.get('tk-judge-1')).toBe('judge')
      expect(seenEnvByTicket.get('tk-opt-1')).toBe('optimizer')
      expect(seenEnvByTicket.get('tk-normal-1')).toBeUndefined()

      // Verify Patrol's own ticket HTTP calls (handoff / update) sent x-wiki-eval-role per ticket
      const judgeHandoffs = mock.requests.filter(
        (r) => r.method === 'POST' && r.pathname === '/v1/control/tickets/tk-judge-1/handoffs',
      )
      const judgeUpdates = mock.requests.filter(
        (r) =>
          (r.method === 'PATCH' && r.pathname === '/v1/control/tickets/tk-judge-1') ||
          (r.method === 'POST' && r.pathname === '/v1/control/tickets/tk-judge-1/close'),
      )
      expect(judgeHandoffs.length).toBeGreaterThan(0)
      expect(judgeHandoffs.every((r) => r.evalRoleHeader === 'judge')).toBe(true)
      expect(judgeUpdates.length).toBeGreaterThan(0)
      expect(judgeUpdates.every((r) => r.evalRoleHeader === 'judge')).toBe(true)

      const optHandoffs = mock.requests.filter(
        (r) => r.method === 'POST' && r.pathname === '/v1/control/tickets/tk-opt-1/handoffs',
      )
      const optUpdates = mock.requests.filter(
        (r) =>
          (r.method === 'PATCH' && r.pathname === '/v1/control/tickets/tk-opt-1') ||
          (r.method === 'POST' && r.pathname === '/v1/control/tickets/tk-opt-1/close'),
      )
      expect(optHandoffs.length).toBeGreaterThan(0)
      expect(optHandoffs.every((r) => r.evalRoleHeader === 'optimizer')).toBe(true)
      expect(optUpdates.length).toBeGreaterThan(0)
      expect(optUpdates.every((r) => r.evalRoleHeader === 'optimizer')).toBe(true)

      const normalTicketCalls = mock.requests.filter((r) =>
        r.pathname.startsWith('/v1/control/tickets/tk-normal-1'),
      )
      expect(normalTicketCalls.length).toBeGreaterThan(0)
      expect(normalTicketCalls.every((r) => r.evalRoleHeader === undefined)).toBe(true)
    } finally {
      if (originalEnvRole === undefined) delete process.env.AISAAS_WIKI_EVAL_ROLE
      else process.env.AISAAS_WIKI_EVAL_ROLE = originalEnvRole
      await mock.close()
    }
  })
})
