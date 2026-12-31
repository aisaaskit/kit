import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentRegistry,
  AgyDaemonInvocationAllowed,
  buildAgentsSnapshotFromYaml,
  buildAgyDaemonInvocation,
  ControlActionItem,
  DashboardHttpClient,
  OrchestratorStore,
  parseAgyJsonOutput,
  parseDaemonCliArgs,
  runDaemonTick,
  signHumanApprovalToken,
  StateMachineEngine,
} from '../src/index.js'
// Unified Patrol v2.0.1 plugin ESM adapter (imports built dist modules)
import { execute as executePatrol } from '../entry.mjs'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aisaas-plugins-agy-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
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

async function startMockDashboard(seed: {
  loopLogs?: Record<string, unknown>[]
  agents?: Record<string, unknown>[]
  quotaGroups?: Record<string, unknown>[]
  locks?: Record<string, unknown>[]
  actionItems?: ControlActionItem[]
  evolutionProposals?: Record<string, unknown>[]
} = {}): Promise<{
  server: Server
  baseUrl: string
  state: {
    loopLogs: Record<string, unknown>[]
    agents: Record<string, unknown>[]
    quotaGroups: Record<string, unknown>[]
    evolutionProposals: Record<string, unknown>[]
    snapshots: Record<string, unknown>[]
    handoffs: Map<string, Record<string, unknown>[]>
    tickets: Map<string, Record<string, unknown>>
    locks: Map<string, { lock_key: string; fencing_token: number; released: boolean }>
    lockQueries: string[]
    authHeaders: string[]
    actionItems: Map<string, Record<string, unknown>>
  }
  close: () => Promise<void>
}> {
  const state = {
    loopLogs: [...(seed.loopLogs ?? [])],
    agents: (seed.agents ?? []).map((a) => ({ ...a })),
    quotaGroups: (seed.quotaGroups ?? []).map((q) => ({ ...q })),
    evolutionProposals: (seed.evolutionProposals ?? []).map((p) => ({ ...p })),
    snapshots: [] as Record<string, unknown>[],
    handoffs: new Map<string, Record<string, unknown>[]>(),
    tickets: new Map<string, Record<string, unknown>>(),
    locks: new Map<string, { lock_key: string; fencing_token: number; released: boolean }>(),
    lockQueries: [] as string[],
    authHeaders: [] as string[],
    actionItems: new Map<string, Record<string, unknown>>(),
  }
  for (const item of seed.actionItems ?? []) {
    state.actionItems.set(item.item_id, { ...item })
  }

  let seq = 1
  const server = createServer(async (req, res) => {
    if (typeof req.headers.authorization === 'string') {
      state.authHeaders.push(req.headers.authorization)
    }
    const method = (req.method ?? 'GET').toUpperCase()
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname
    const body = method === 'GET' ? undefined : await readBody(req)

    if (method === 'GET' && pathname === '/v1/control/loop-logs') {
      const projectId = parsedUrl.searchParams.get('project_id')
      const runId = parsedUrl.searchParams.get('run_id')
      const outcome = parsedUrl.searchParams.get('outcome')
      const logs = state.loopLogs.filter((l) => {
        if (projectId && l.project_id !== projectId) return false
        if (runId && l.run_id !== runId) return false
        if (outcome && l.outcome !== outcome) return false
        return true
      })
      return sendJson(res, 200, { logs })
    }

    if (method === 'GET' && pathname === '/v1/control/evolution/proposals') {
      const statusFilter = parsedUrl.searchParams.get('status')
      const proposals = state.evolutionProposals.filter((p) => {
        if (statusFilter && p.status !== statusFilter) return false
        return true
      })
      return sendJson(res, 200, { proposals })
    }

    if (method === 'GET' && pathname === '/v1/control/agents') {
      return sendJson(res, 200, { instances: state.agents, quota_groups: state.quotaGroups })
    }

    if (method === 'GET' && pathname === '/v1/control/locks') {
      state.lockQueries.push(parsedUrl.search)
      return sendJson(res, 200, { locks: seed.locks ?? [] })
    }

    if (method === 'POST' && pathname === '/v1/control/agents/snapshot') {
      const b = (body ?? {}) as {
        runner_id?: string
        instances?: Array<Record<string, unknown>>
        quota_groups?: Array<Record<string, unknown>>
      }
      state.snapshots.push(b as Record<string, unknown>)
      for (const inst of b.instances ?? []) {
        const idx = state.agents.findIndex((a) => a.agent_id === inst.agent_id)
        if (idx >= 0) state.agents[idx] = { ...state.agents[idx], ...inst }
        else state.agents.push({ ...inst })
      }
      for (const qg of b.quota_groups ?? []) {
        const idx = state.quotaGroups.findIndex((q) => q.quota_group_id === qg.quota_group_id)
        if (idx >= 0) state.quotaGroups[idx] = { ...state.quotaGroups[idx], ...qg }
        else state.quotaGroups.push({ ...qg })
      }
      return sendJson(res, 200, {
        ok: true,
        updated_instances: b.instances?.length ?? 0,
        updated_quota_groups: b.quota_groups?.length ?? 0,
      })
    }

    if (method === 'GET' && pathname === '/v1/control/action-center') {
      const envFilter = parsedUrl.searchParams.get('env')
      const items = [...state.actionItems.values()].filter((i) => {
        if (i.status !== 'open' || !i.dispatchable) return false
        if (envFilter && i.env !== envFilter) return false
        return true
      })
      return sendJson(res, 200, { items })
    }

    const claimMatch = pathname.match(/^\/v1\/control\/action-center\/([^/]+)\/claim$/)
    if (method === 'POST' && claimMatch) {
      const itemId = decodeURIComponent(claimMatch[1]!)
      const item = state.actionItems.get(itemId)
      if (!item) return sendJson(res, 404, { error: 'not_found' })
      const ticketId = `TK-agy-${seq++}`
      const now = new Date().toISOString()
      item.status = 'dispatched'
      item.ticket_id = ticketId
      state.tickets.set(ticketId, {
        ticket_id: ticketId,
        type: 'bug',
        project_id: item.project_id,
        env: item.env,
        title: item.title,
        status: 'ready',
        priority: item.severity,
        thread_seq: 0,
        created_at: now,
        updated_at: now,
      })
      state.handoffs.set(ticketId, [])
      return sendJson(res, 200, { idempotent_replay: false, ticket_id: ticketId, item })
    }

    if (method === 'POST' && pathname === '/v1/control/locks/acquire') {
      const b = (body ?? {}) as { lock_key: string; kind: string; holder_runner_id: string; holder_agent_id: string }
      const token = seq++
      state.locks.set(b.lock_key, { lock_key: b.lock_key, fencing_token: token, released: false })
      return sendJson(res, 200, {
        lock_key: b.lock_key,
        kind: b.kind,
        lease_id: `lease-${token}`,
        fencing_token: token,
        holder_runner_id: b.holder_runner_id,
        holder_agent_id: b.holder_agent_id,
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      })
    }

    if (method === 'POST' && pathname === '/v1/control/locks/release') {
      const b = (body ?? {}) as { lock_key: string; fencing_token: number }
      const rec = state.locks.get(b.lock_key)
      if (rec) rec.released = true
      return sendJson(res, 200, { ok: true, lock_key: b.lock_key, fencing_token: b.fencing_token })
    }

    if (method === 'POST' && pathname === '/v1/control/loop-logs/batch') {
      const b = (body ?? {}) as { logs?: Array<{ log_id: string }> }
      const accepted: string[] = []
      for (const l of b.logs ?? []) {
        state.loopLogs.push(l as Record<string, unknown>)
        accepted.push(l.log_id)
      }
      return sendJson(res, 200, { accepted, duplicates: [] })
    }

    if (method === 'POST' && pathname === '/v1/control/tickets') {
      const b = (body ?? {}) as Record<string, unknown>
      const ticketId =
        typeof b.ticket_id === 'string' && b.ticket_id.trim()
          ? b.ticket_id.trim()
          : `TK-cp-${seq++}`
      const now = new Date().toISOString()
      const ticket = {
        ticket_id: ticketId,
        type: String(b.type ?? 'sdk_bug'),
        project_id: String(b.project_id ?? '_platform'),
        env: String(b.env ?? 'sandbox'),
        title: String(b.title ?? 'Untitled ticket'),
        description: String(b.description ?? ''),
        status: String(b.status ?? 'backlog'),
        priority: String(b.priority ?? 'P2'),
        symptoms: Array.isArray(b.symptoms) ? b.symptoms : [],
        thread_seq: 0,
        created_at: now,
        updated_at: now,
      }
      state.tickets.set(ticketId, ticket)
      state.handoffs.set(ticketId, [])
      return sendJson(res, 200, { ticket })
    }

    const patchTicket = pathname.match(/^\/v1\/control\/tickets\/([^/]+)$/)
    if (method === 'PATCH' && patchTicket) {
      const ticket = state.tickets.get(decodeURIComponent(patchTicket[1]!))
      if (!ticket) return sendJson(res, 404, { error: 'not_found' })
      Object.assign(ticket, body)
      return sendJson(res, 200, ticket)
    }

    const ctxMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/context$/)
    if (method === 'GET' && ctxMatch) {
      const ticketId = decodeURIComponent(ctxMatch[1]!)
      const ticket = state.tickets.get(ticketId)
      if (!ticket) return sendJson(res, 404, { error: 'not_found' })
      return sendJson(res, 200, { ticket, latest_handoff: null, threads: [], memories: [] })
    }

    const hoMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/handoffs$/)
    if (method === 'POST' && hoMatch) {
      const ticketId = decodeURIComponent(hoMatch[1]!)
      const ticket = state.tickets.get(ticketId)
      if (!ticket) return sendJson(res, 404, { error: 'not_found' })
      const ho = (body ?? {}) as Record<string, unknown>
      ticket.thread_seq = Number(ho.thread_seq)
      state.handoffs.get(ticketId)?.push(ho)
      return sendJson(res, 201, ho)
    }

    return sendJson(res, 404, { error: 'not_found' })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('bind failed')

  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    state,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

function makeSampleActionItem(overrides: Partial<ControlActionItem> = {}): ControlActionItem {
  return {
    item_id: 'act-001',
    project_id: 'aisaas-demo-sandbox',
    env: 'sandbox',
    kind: 'finding',
    title: 'Check checkout pricing layout regression',
    summary: 'Mobile CTA overlaps footer on 390px viewport',
    severity: 'P2',
    autonomy_level: 'A2',
    status: 'open',
    dispatchable: true,
    payload: {
      workflow_id: 'aisaaskit-loop-qa',
      loop_id: 'L1_saas_qa_repair',
      required_role: 'inspector',
      action_kind: 'diagnose',
      smoke_url: 'https://aisaas-demo-sandbox.example-account.workers.dev',
    },
    ...overrides,
  }
}

describe('Unified patrol v2.0.1 CLI plugin execute() routes across all 23 commands', () => {
  it('patrol.eval.*: run (fixture & live dashboard), compare, and report (--id & positional)', async () => {
    const dir = makeTempDir()

    const baseDataset = {
      confirmed_valid_deduped_findings: 8,
      adjudicated_deduped_findings: 10,
      total_deduped_findings: 12,
      seeded_defects: [
        { id: 'd1', severity: 'P0', detected: true },
        { id: 'd2', severity: 'P1', detected: true },
        { id: 'd3', severity: 'P1', detected: false },
        { id: 'd4', severity: 'P2', detected: true },
      ],
      triage_cases: [
        { id: 'c1', matched: true },
        { id: 'c2', matched: true },
      ],
      confirmed_defects_started_fixing: 5,
      first_patch_independently_verified: 3,
      interrupted_or_pending_verify: 0,
      flaky_steps: 2,
      total_required_executed_steps: 20,
      recurred_same_root_cause: 0,
      completed_observation_findings: 0,
      total_incremental_attempt_cost_usd: 1.5,
      unique_independently_verified_fixes: 3,
      unknown_cost_attempts: 0,
      attempt_durations_ms: [1000, 2000, 3000],
      sample_count: 10,
      base_commit: 'abc123',
    }
    const candDataset = {
      ...baseDataset,
      seeded_defects: [
        { id: 'd1', severity: 'P0', detected: true },
        { id: 'd2', severity: 'P1', detected: true },
        { id: 'd3', severity: 'P1', detected: true },
        { id: 'd4', severity: 'P2', detected: true },
      ],
      first_patch_independently_verified: 4,
      flaky_steps: 1,
      total_incremental_attempt_cost_usd: 1.4,
      unique_independently_verified_fixes: 4,
    }

    const baseFile = join(dir, 'baseline.json')
    const candFile = join(dir, 'candidate.json')
    writeFileSync(baseFile, JSON.stringify(baseDataset), 'utf8')
    writeFileSync(candFile, JSON.stringify(candDataset), 'utf8')

    // 1. patrol.eval.run from fixture
    const runRes = await executePatrol('ops.patrol.eval.run', {
      cwd: dir,
      flags: { suite: 'patrol-gates', target: 'aisaaskit-loop-qa@1.0.0', fixture: baseFile },
    })
    expect(runRes.eval_run_id).toMatch(/^eval-/)
    expect(runRes.source).toBe('fixture')
    expect(runRes.metrics.known_defect_recall.value).toBe(0.75)
    expect(runRes.metrics.recurrence_rate.status).toBe('insufficient_data')
    expect(runRes.snapshot.suite_id).toBe('patrol-gates')

    // 2. patrol.eval.compare -> improved
    const cmpRes = await executePatrol('ops.patrol.eval.compare', {
      cwd: dir,
      flags: { suite: 'patrol-gates', baseline: baseFile, candidate: candFile },
    })
    expect(cmpRes.verdict).toBe('improved')
    expect(cmpRes.promotable).toBe(true)
    expect(cmpRes.requires_a4_human_approval).toBe(true)

    // 3. patrol.eval.compare with read-only protection zone violation -> regressed
    const blockedCmp = await executePatrol('ops.patrol.eval.compare', {
      cwd: dir,
      flags: {
        suite: 'patrol-gates',
        baseline: baseFile,
        candidate: candFile,
        'touched-paths': 'eval/hidden-answers/patrol.json',
      },
    })
    expect(blockedCmp.verdict).toBe('regressed')
    expect(blockedCmp.promotable).toBe(false)

    // 4. patrol.eval.run & patrol.eval.report against live mock Dashboard /v1/control/loop-logs
    const mock = await startMockDashboard({
      loopLogs: [
        {
          log_id: 'llog-1',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'aisaaskit-loop-qa',
          project_id: 'site-alpha',
          env: 'sandbox',
          ticket_id: 'TK-1',
          run_id: 'run-live-1',
          attempt_id: 'att-1',
          step_id: 'step_detect',
          phase: 'detect',
          graph_node_ids: ['page:/'],
          agent_id: 'inspector-1',
          model_profile_id: 'gemini-pro',
          duration_ms: 1200,
          tokens_in: 300,
          tokens_out: 100,
          cost_usd: 0.01,
          outcome: 'completed',
          verdict: 'passed',
          failure_category: null,
          failure_code: null,
          retry_of: null,
          caused_by_log_id: null,
          artifact_refs: [],
          created_at: new Date().toISOString(),
        },
        {
          log_id: 'llog-2',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'aisaaskit-loop-qa',
          project_id: 'site-alpha',
          env: 'sandbox',
          ticket_id: 'TK-1',
          run_id: 'run-live-1',
          attempt_id: 'att-1',
          step_id: 'step_verify',
          phase: 'verify',
          graph_node_ids: ['page:/'],
          agent_id: 'validator-1',
          model_profile_id: 'gemini-pro',
          duration_ms: 1500,
          tokens_in: 400,
          tokens_out: 120,
          cost_usd: 0.02,
          outcome: 'completed',
          verdict: 'passed',
          failure_category: null,
          failure_code: null,
          retry_of: null,
          caused_by_log_id: 'llog-1',
          artifact_refs: [],
          created_at: new Date().toISOString(),
        },
      ],
    })
    try {
      const liveRun = await executePatrol('ops.patrol.eval.run', {
        flags: {
          suite: 'patrol-gates',
          target: 'aisaaskit-loop-qa@1.0.0',
          app: 'site-alpha',
          url: mock.baseUrl,
        },
      })
      expect(liveRun.source).toBe('dashboard_loop_logs')
      expect(liveRun.sample_count).toBe(2)
      expect(liveRun.metrics.first_fix_rate.value).toBe(1)

      const liveReport = await executePatrol('ops.patrol.eval.report', {
        positionals: ['run-live-1'],
        flags: {
          app: 'site-alpha',
          url: mock.baseUrl,
        },
      })
      expect(liveReport.source).toBe('dashboard_loop_logs')
      expect(liveReport.run_id).toBe('run-live-1')
      expect(liveReport.log_count).toBe(2)
      expect(liveReport.metrics.effective_cost_per_fix.value_usd).toBe(0.03)
    } finally {
      await mock.close()
    }

    // 5. patrol.eval.report with multiple verify passed logs for same task/run never exceeds first_fix_rate 1.0
    const dupMock = await startMockDashboard({
      loopLogs: [
        {
          log_id: 'llog-dup-act-1',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'aisaaskit-loop-qa',
          project_id: 'site-alpha',
          env: 'sandbox',
          ticket_id: 'TK-DUP',
          run_id: 'run-dup-1',
          attempt_id: 'att-dup-1',
          step_id: 'step_act',
          phase: 'act',
          graph_node_ids: ['page:/'],
          agent_id: 'repairer-1',
          model_profile_id: 'gemini-pro',
          duration_ms: 1000,
          tokens_in: 200,
          tokens_out: 50,
          cost_usd: 0.01,
          outcome: 'completed',
          verdict: 'passed',
          failure_category: null,
          failure_code: null,
          retry_of: null,
          caused_by_log_id: null,
          artifact_refs: [],
          created_at: '2026-12-20T12:00:00Z',
        },
        {
          log_id: 'llog-dup-ver-1',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'aisaaskit-loop-qa',
          project_id: 'site-alpha',
          env: 'sandbox',
          ticket_id: 'TK-DUP',
          run_id: 'run-dup-1',
          attempt_id: 'att-dup-1',
          step_id: 'step_verify_unit',
          phase: 'verify',
          graph_node_ids: ['page:/'],
          agent_id: 'validator-1',
          model_profile_id: 'gemini-pro',
          duration_ms: 800,
          tokens_in: 150,
          tokens_out: 40,
          cost_usd: 0.01,
          outcome: 'completed',
          verdict: 'passed',
          failure_category: null,
          failure_code: null,
          retry_of: null,
          caused_by_log_id: 'llog-dup-act-1',
          artifact_refs: [],
          created_at: '2026-12-20T12:01:00Z',
        },
        {
          log_id: 'llog-dup-ver-2',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'aisaaskit-loop-qa',
          project_id: 'site-alpha',
          env: 'sandbox',
          ticket_id: 'TK-DUP',
          run_id: 'run-dup-1',
          attempt_id: 'att-dup-1',
          step_id: 'step_verify_smoke',
          phase: 'verify',
          graph_node_ids: ['page:/'],
          agent_id: 'validator-1',
          model_profile_id: 'gemini-pro',
          duration_ms: 900,
          tokens_in: 150,
          tokens_out: 40,
          cost_usd: 0.01,
          outcome: 'completed',
          verdict: 'passed',
          failure_category: null,
          failure_code: null,
          retry_of: null,
          caused_by_log_id: 'llog-dup-act-1',
          artifact_refs: [],
          created_at: '2026-12-20T12:02:00Z',
        },
      ],
    })
    try {
      const dupReport = await executePatrol('ops.patrol.eval.report', {
        flags: {
          id: 'run-dup-1',
          project: 'site-alpha', // legacy internal caller fallback
          url: dupMock.baseUrl,
        },
      })
      expect(dupReport.metrics.first_fix_rate.numerator).toBe(1)
      expect(dupReport.metrics.first_fix_rate.denominator).toBe(1)
      expect(dupReport.metrics.first_fix_rate.value).toBe(1)
      expect(dupReport.metrics.first_fix_rate.value).toBeLessThanOrEqual(1)
    } finally {
      await dupMock.close()
    }
  })

  it('patrol.evolve.*: list (Control Plane & local store), propose (--skill), test, promote (strict A4 gate), and rollback', async () => {
    const dir = makeTempDir()
    const logsFile = join(dir, 'logs.json')
    writeFileSync(
      logsFile,
      JSON.stringify([
        {
          log_id: 'llog-gap-1',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'aisaaskit-loop-qa',
          project_id: 'site-alpha',
          env: 'sandbox',
          ticket_id: 'TK-10',
          run_id: 'run-121',
          attempt_id: 'att-1',
          step_id: 'step_triage',
          phase: 'diagnose',
          graph_node_ids: ['page:/pricing'],
          agent_id: 'triage-1',
          model_profile_id: 'gemini-pro',
          skill_id: 'aisaaskit-project-walkthrough',
          duration_ms: 800,
          tokens_in: 200,
          tokens_out: 50,
          cost_usd: 0.005,
          outcome: 'failed',
          verdict: 'failed',
          failure_category: 'skill_gap',
          failure_code: 'missing_mobile_check',
          retry_of: null,
          caused_by_log_id: null,
          artifact_refs: [],
          created_at: new Date().toISOString(),
        },
      ]),
      'utf8',
    )

    // 0. patrol.evolve.list from Control Plane & local store
    const localProposalsFile = join(dir, 'proposals.json')
    writeFileSync(
      localProposalsFile,
      JSON.stringify([
        { proposal_id: 'evp-local-1', status: 'pending', target_workflow: 'aisaaskit-loop-qa' },
        { proposal_id: 'evp-local-2', status: 'promoted', target_workflow: 'aisaaskit-loop-qa' },
      ]),
      'utf8',
    )
    const localListed = await executePatrol('ops.patrol.evolve.list', {
      cwd: dir,
      flags: { file: localProposalsFile, status: 'pending' },
    })
    expect(localListed.source).toBe('local_store')
    expect(localListed.count).toBe(1)
    expect(localListed.proposals[0].proposal_id).toBe('evp-local-1')

    const mock = await startMockDashboard({
      evolutionProposals: [
        { proposal_id: 'evp-cp-1', status: 'pending', target_workflow: 'aisaaskit-loop-qa' },
        { proposal_id: 'evp-cp-2', status: 'rejected', target_workflow: 'aisaaskit-loop-qa' },
      ],
    })
    try {
      const cpListed = await executePatrol('ops.patrol.evolve.list', {
        flags: { env: 'sandbox', status: 'pending', url: mock.baseUrl },
      })
      expect(cpListed.source).toBe('control_plane')
      expect(cpListed.count).toBe(1)
      expect(cpListed.proposals[0].proposal_id).toBe('evp-cp-1')
    } finally {
      await mock.close()
    }

    // 1. patrol.evolve.propose from LoopLog evidence with --skill
    const propRes = await executePatrol('ops.patrol.evolve.propose', {
      cwd: dir,
      flags: {
        workflow: 'aisaaskit-loop-qa',
        run: 'run-121',
        skill: 'aisaaskit-project-walkthrough',
        file: logsFile,
      },
    })
    expect(propRes.proposal_id).toMatch(/^evp-/)
    expect(propRes.skill).toBe('aisaaskit-project-walkthrough')
    expect(propRes.proposals).toHaveLength(1)
    expect(propRes.requires_a4_approval).toBe(true)

    // 2. patrol.evolve.test blocks read-only protection zone (supports positional <proposal-id>)
    const zoneBlocked = await executePatrol('ops.patrol.evolve.test', {
      positionals: ['evp-bad'],
      flags: {
        suite: 'patrol-gates',
        'touched-paths': 'packages/cli/src/l0-gates/gate.ts',
      },
    })
    expect(zoneBlocked.id).toBe('evp-bad')
    expect(zoneBlocked.verdict).toBe('regressed')
    expect(zoneBlocked.promotable).toBe(false)
    expect(zoneBlocked.protection_zone.allowed).toBe(false)

    // 3. patrol.evolve.promote MUST block without valid human A4 approval token
    const blockedNoToken = await executePatrol('ops.patrol.evolve.promote', {
      flags: { id: propRes.proposal_id, env: 'sandbox' },
    })
    expect(blockedNoToken.promoted).toBe(false)
    expect(blockedNoToken.blocked).toBe(true)
    expect(blockedNoToken.requires_a4_human_approval).toBe(true)
    expect(blockedNoToken.decision).toBe('require_human')

    const prevSigningSecret = process.env.AISAAS_APPROVAL_SIGNING_SECRET
    process.env.AISAAS_APPROVAL_SIGNING_SECRET = 'test-plugins-a4-signing-secret-999'
    const validSignedToken = signHumanApprovalToken({
      proposalId: String(propRes.proposal_id),
      secret: 'test-plugins-a4-signing-secret-999',
      approver: 'human-owner',
    })
    try {
      // 4. patrol.evolve.promote blocks read-only protection zone EVEN with approval token
      const blockedZone = await executePatrol('ops.patrol.evolve.promote', {
        flags: {
          id: propRes.proposal_id,
          'approval-token': validSignedToken,
          env: 'production',
          'touched-paths': 'packages/core/src/always-require-human.ts',
        },
      })
      expect(blockedZone.promoted).toBe(false)
      expect(blockedZone.blocked).toBe(true)
      expect(blockedZone.decision).toBe('blocked_readonly')

      // 5. patrol.evolve.promote succeeds with valid A4 signed human approval token & passing blind replay comparison
      const comparisonFile = join(dir, 'passing-comparison.json')
      writeFileSync(
        comparisonFile,
        JSON.stringify({ verdict: 'improved', promotable: true, reasons: [] }),
        'utf8',
      )
      const promoted = await executePatrol('ops.patrol.evolve.promote', {
        cwd: dir,
        flags: {
          proposal: propRes.proposal_id,
          'approval-token': validSignedToken,
          comparison: comparisonFile,
          env: 'sandbox',
          'touched-paths': 'skills/aisaaskit-project-walkthrough/SKILL.md',
          'dry-run': true,
        },
      })
      expect(promoted.blocked).toBe(false)
      expect(promoted.human_approval_verified).toBe(true)
      expect(promoted.dry_run).toBe(true)
      expect(promoted.promoted).toBe(false)
      expect(promoted.approval_token_digest).toMatch(/^sha256:/)
      expect(JSON.stringify(promoted)).not.toContain(validSignedToken)
    } finally {
      if (prevSigningSecret === undefined) delete process.env.AISAAS_APPROVAL_SIGNING_SECRET
      else process.env.AISAAS_APPROVAL_SIGNING_SECRET = prevSigningSecret
    }

    // 6. patrol.evolve.rollback (requires verifiable historical digest or --to-digest)
    const rollback = await executePatrol('ops.patrol.evolve.rollback', {
      flags: {
        workflow: 'aisaaskit-loop-qa',
        'to-version': '1.0.0',
        'to-digest': 'sha256:0123456789abcdef01234567',
        env: 'production',
        'dry-run': true,
      },
    })
    expect(rollback.known_workflow).toBe(true)
    expect(rollback.to_version).toBe('1.0.0')
    expect(rollback.env).toBe('production')
    expect(rollback.lock_action).toBe('revert_to_version')
  })

  it('patrol top-level pipeline & loops commands: plan, daemon (--max-tasks), status (--tasks), run (--ticket), resume, retry, cancel, and loops (--sync)', async () => {
    const dir = makeTempDir()

    // 1. patrol.plan compiles real workflow DAG from workflows.ts
    const plan = await executePatrol('ops.patrol.plan', {
      flags: { app: 'example-audit', env: 'sandbox', workflow: 'aisaaskit-loop-qa' },
    })
    expect(plan.valid).toBe(true)
    expect(plan.app).toBe('example-audit')
    expect(plan.loop_id).toBe('L1_saas_qa_repair')
    expect(plan.ordered_ids).toEqual([
      'step_graph_diff',
      'step_walkthrough',
      'step_triage_and_resolve',
      'step_reproduce_and_repair',
      'step_independent_verify',
      'step_plan_and_release',
    ])
    expect(plan.nodes).toHaveLength(6)

    // 2. patrol.daemon delegates argv (including --max-tasks, --app & --url) to runDaemonCli
    const mockDaemonCli = vi.fn(async (_argv: string[]) => 0)
    const daemonRes = await executePatrol('ops.patrol.daemon', {
      flags: {
        once: true,
        executor: 'agy',
        autonomy: 'A1',
        app: 'example-audit',
        env: 'sandbox',
        url: 'https://cp.example.test',
        'max-tasks': 3,
        json: true,
      },
      runDaemonCli: mockDaemonCli,
    })
    expect(daemonRes.exit_code).toBe(0)
    expect(daemonRes.status).toBe('completed')
    expect(mockDaemonCli).toHaveBeenCalledWith([
      '--once',
      '--autonomy',
      'A1',
      '--executor',
      'agy',
      '--app',
      'example-audit',
      '--env',
      'sandbox',
      '--url',
      'https://cp.example.test',
      '--max-items',
      '3',
      '--json',
    ])

    // 3. patrol.status (merged show + tasks) & patrol.loops (local read, remote read, and --sync batch upload)
    const mock = await startMockDashboard({
      loopLogs: [
        {
          log_id: 'llog-p1',
          project_id: 'example-audit',
          env: 'sandbox',
          workflow_id: 'aisaaskit-loop-qa',
          run_id: 'run-102',
          attempt_id: 'att-1',
          step_id: 'step_walkthrough',
          phase: 'detect',
          agent_id: 'inspector-01',
          model_profile_id: 'gemini-pro',
          outcome: 'completed',
          verdict: 'passed',
          duration_ms: 450,
          tokens_in: 120,
          tokens_out: 40,
          cost_usd: 0.002,
        },
      ],
      locks: [{ lock_key: 'ticket:TK-1', fencing_token: 3 }],
    })
    try {
      const statusRes = await executePatrol('ops.patrol.status', {
        positionals: ['run-102'],
        flags: { tasks: true, url: mock.baseUrl },
      })
      expect(statusRes.run_id).toBe('run-102')
      expect(statusRes.include_tasks).toBe(true)
      expect(statusRes.log_count).toBe(1)
      expect(statusRes.task_count).toBe(1)
      expect(statusRes.tasks[0].step_id).toBe('step_walkthrough')
      expect(statusRes.dag_nodes).toHaveLength(6)
      expect(statusRes.active_locks).toHaveLength(1)

      // Local JSONL LoopLogs read + batch --sync to Dashboard
      const localLoopsJsonl = join(dir, 'loops.jsonl')
      writeFileSync(
        localLoopsJsonl,
        [
          JSON.stringify({
            log_id: 'llog-local-1',
            project_id: 'example-audit',
            env: 'sandbox',
            run_id: 'run-200',
            outcome: 'completed',
            phase: 'detect',
          }),
          JSON.stringify({
            log_id: 'llog-local-2',
            project_id: 'example-audit',
            env: 'local',
            run_id: 'run-201',
            outcome: 'failed',
            phase: 'verify',
          }),
        ].join('\n') + '\n',
        'utf8',
      )

      const localRead = await executePatrol('ops.patrol.loops', {
        cwd: dir,
        flags: { file: localLoopsJsonl, outcome: 'failed', limit: 10 },
      })
      expect(localRead.source).toBe('local_jsonl')
      expect(localRead.count).toBe(1)
      expect(localRead.logs[0].log_id).toBe('llog-local-2')

      const syncRes = await executePatrol('ops.patrol.loops', {
        cwd: dir,
        flags: {
          file: localLoopsJsonl,
          env: 'sandbox',
          sync: true,
          url: mock.baseUrl,
        },
      })
      expect(syncRes.mode).toBe('sync')
      expect(syncRes.synced).toBe(2)
      expect(syncRes.accepted).toEqual(['llog-local-1', 'llog-local-2'])

      const remoteSandboxLoops = await executePatrol('ops.patrol.loops', {
        flags: {
          app: 'example-audit',
          env: 'sandbox',
          url: mock.baseUrl,
        },
      })
      expect(remoteSandboxLoops.source).toBe('dashboard')
      expect(remoteSandboxLoops.count).toBe(2)

      const remoteAllLoops = await executePatrol('ops.patrol.loops', {
        flags: {
          app: 'example-audit',
          url: mock.baseUrl,
        },
      })
      expect(remoteAllLoops.source).toBe('dashboard')
      expect(remoteAllLoops.count).toBe(3)
    } finally {
      await mock.close()
    }

    // 4. Structured responses for patrol.run / resume / retry / cancel
    const runStateDir = join(dir, 'run-state')
    const runResp = await executePatrol('ops.patrol.run', {
      flags: {
        app: 'example-audit',
        env: 'production',
        workflow: 'aisaaskit-loop-qa',
        ticket: 'TK-777',
        autonomy: 'A2',
        'state-dir': runStateDir,
      },
    })
    expect(runResp.ticket_id).toBe('TK-777')
    expect(runResp.status).toBe('awaiting_human_approval')
    expect(runResp.autonomy_decision.allowed).toBe(false)

    // Resume a real persisted run (not a nonexistent run)
    const resumeResp = await executePatrol('ops.patrol.resume', {
      positionals: [runResp.run_id],
      flags: { env: 'local', 'state-dir': runStateDir },
    })
    expect(resumeResp.action).toBe('resume')
    expect(resumeResp.reconcile_expired_leases).toBe(true)

    // Mark a task as blocked so retry legally re-queues it
    const retryStore = new OrchestratorStore(join(runStateDir, 'orchestrator.sqlite'))
    try {
      const retrySm = new StateMachineEngine(retryStore)
      retrySm.transitionTask(`${runResp.run_id}:step_walkthrough`, 'blocked', 'test_blocked', 'test')
    } finally {
      retryStore.close()
    }
    const retryResp = await executePatrol('ops.patrol.retry', {
      flags: { id: runResp.run_id, task: 'step_walkthrough', env: 'local', 'state-dir': runStateDir },
    })
    expect(retryResp.action).toBe('retry')
    expect(retryResp.task_id).toBe('step_walkthrough')

    const cancelResp = await executePatrol('ops.patrol.cancel', {
      positionals: [runResp.run_id],
      flags: { env: 'local', 'state-dir': runStateDir },
    })
    expect(cancelResp.action).toBe('cancel')
    expect(cancelResp.reconcile_in_flight).toBe(true)
  })

  it('patrol.agent.*: list, show (--id & positional), locks, probe, and register (--dry-run)', async () => {
    const dir = makeTempDir()
    const yamlPath = join(dir, 'agents.yaml')
    writeFileSync(
      yamlPath,
      [
        'runner_id: runner-test',
        'quota_groups:',
        '  default:',
        '    max_parallel: 2',
        'instances:',
        '  - agent_id: code-a1',
        '    model_profile_id: gemini-pro',
        '    roles: [inspector, repairer]',
        '    quota_group_id: default',
      ].join('\n'),
      'utf8',
    )

    const regRes = await executePatrol('ops.patrol.agent.register', {
      cwd: dir,
      flags: { file: yamlPath, 'dry-run': true },
    })
    expect(regRes.runner_id).toBe('runner-test')
    expect(regRes.dry_run).toBe(true)
    expect(regRes.actions).toHaveLength(1)

    const mock = await startMockDashboard({
      agents: [
        { agent_id: 'code-a1', status: 'online', roles: ['inspector', 'repairer'] },
        { agent_id: 'visual-01', status: 'offline', roles: ['inspector'] },
      ],
      locks: [{ lock_key: 'ticket:TK-9', fencing_token: 2 }],
    })
    try {
      const listed = await executePatrol('ops.patrol.agent.list', {
        flags: { url: mock.baseUrl, status: 'online' },
      })
      expect(listed.by_pool).toBe(false)
      expect(listed.instances).toHaveLength(1)
      expect(listed.instances[0].agent_id).toBe('code-a1')
      expect(listed.pools).toHaveLength(2)

      const shown = await executePatrol('ops.patrol.agent.show', {
        flags: { url: mock.baseUrl, id: 'code-a1' },
      })
      expect(shown.agent_id).toBe('code-a1')

      const shownPositional = await executePatrol('ops.patrol.agent.show', {
        positionals: ['code-a1'],
        flags: { url: mock.baseUrl },
      })
      expect(shownPositional.agent_id).toBe('code-a1')

      const notFound = await executePatrol('ops.patrol.agent.show', {
        flags: { url: mock.baseUrl, id: 'does-not-exist' },
      })
      expect(notFound).toEqual({ error: 'agent_not_found', agent_id: 'does-not-exist' })

      const probed = await executePatrol('ops.patrol.agent.probe', {
        flags: { url: mock.baseUrl, id: 'code-a1' },
      })
      expect(probed.online).toBe(1)
      expect(probed.total).toBe(1)

      const locks = await executePatrol('ops.patrol.agent.locks', {
        flags: { url: mock.baseUrl },
      })
      expect(locks.locks).toHaveLength(1)
    } finally {
      await mock.close()
    }
  })

  it('patrol.agent.list --by-pool aggregates instances by role (with unassigned fallback) and patrol.agent.drain/enable mutate Dashboard snapshot', async () => {
    const probeTs = '2026-12-20T08:00:00.000Z'
    const mock = await startMockDashboard({
      agents: [
        {
          agent_id: 'agy-insp-1',
          runner_id: 'runner-01',
          runtime: 'workspace-cli',
          model_profile_id: 'gemini-2.5-pro',
          model_family: 'gemini',
          roles: ['inspector', 'triage'],
          quota_group_id: 'agy_runner_account',
          slots: 2,
          active_leases: 0,
          busy_state: 'idle',
          status: 'online',
          credential_ref: 'file:~/.gemini/oauth',
          config_digest: 'sha256:abc',
          last_probe_at: probeTs,
        },
        {
          agent_id: 'agy-rep-1',
          runner_id: 'runner-01',
          runtime: 'workspace-cli',
          model_profile_id: 'gemini-2.5-pro',
          model_family: 'gemini',
          roles: ['inspector', 'repairer'],
          quota_group_id: 'agy_runner_account',
          slots: 1,
          active_leases: 1,
          busy_state: 'full',
          status: 'online',
          last_probe_at: probeTs,
        },
        {
          agent_id: 'agy-drain-1',
          runner_id: 'runner-01',
          runtime: 'workspace-cli',
          model_profile_id: 'gemini-2.5-pro',
          model_family: 'gemini',
          roles: ['repairer'],
          quota_group_id: 'agy_backup_account',
          slots: 1,
          active_leases: 0,
          busy_state: 'idle',
          status: 'draining',
          last_probe_at: probeTs,
        },
        {
          agent_id: 'agy-off-1',
          runner_id: 'runner-01',
          runtime: 'workspace-cli',
          model_profile_id: 'gemini-2.5-pro',
          model_family: 'gemini',
          roles: [],
          quota_group_id: 'agy_runner_account',
          slots: 1,
          active_leases: 0,
          busy_state: 'idle',
          status: 'offline',
          last_probe_at: null,
        },
      ],
      quotaGroups: [
        {
          quota_group_id: 'agy_runner_account',
          max_parallel: 3,
          active_count: 1,
          rpm_limit: null,
          tpm_limit: null,
          daily_budget_usd: 25,
          cooldown_until: null,
        },
        {
          quota_group_id: 'agy_backup_account',
          max_parallel: 2,
          active_count: 0,
          rpm_limit: 60,
          tpm_limit: null,
          daily_budget_usd: null,
          cooldown_until: null,
        },
      ],
    })

    try {
      // 1. patrol.agent.list --by-pool aggregates by role sorted alphabetically, with unassigned fallback
      const poolsRes = await executePatrol('ops.patrol.agent.list', {
        flags: { url: mock.baseUrl, 'by-pool': true },
      })
      expect(poolsRes.by_pool).toBe(true)
      expect(poolsRes.total_instances).toBe(4)
      expect(poolsRes.total_pools).toBe(4)
      expect(poolsRes.quota_groups).toHaveLength(2)
      expect(poolsRes.pools).toEqual([
        {
          role: 'inspector',
          total: 2,
          online: 2,
          idle: 1,
          busy: 1,
          draining: 0,
          paused: 0,
          offline: 0,
          other: 0,
          agents: ['agy-insp-1', 'agy-rep-1'],
          quota_groups: ['agy_runner_account'],
        },
        {
          role: 'repairer',
          total: 2,
          online: 1,
          idle: 0,
          busy: 1,
          draining: 1,
          paused: 0,
          offline: 0,
          other: 0,
          agents: ['agy-rep-1', 'agy-drain-1'],
          quota_groups: ['agy_runner_account', 'agy_backup_account'],
        },
        {
          role: 'triage',
          total: 1,
          online: 1,
          idle: 1,
          busy: 0,
          draining: 0,
          paused: 0,
          offline: 0,
          other: 0,
          agents: ['agy-insp-1'],
          quota_groups: ['agy_runner_account'],
        },
        {
          role: 'unassigned',
          total: 1,
          online: 0,
          idle: 0,
          busy: 0,
          draining: 0,
          paused: 0,
          offline: 1,
          other: 0,
          agents: ['agy-off-1'],
          quota_groups: ['agy_runner_account'],
        },
      ])

      // 2. patrol.agent.drain --dry-run does NOT mutate Dashboard
      const dryDrain = await executePatrol('ops.patrol.agent.drain', {
        flags: {
          url: mock.baseUrl,
          id: 'agy-insp-1',
          env: 'sandbox',
          'dry-run': true,
        },
      })
      expect(dryDrain).toEqual({
        ok: true,
        dry_run: true,
        agent_id: 'agy-insp-1',
        previous_status: 'online',
        next_status: 'draining',
      })
      expect(mock.state.snapshots).toHaveLength(0)

      // 3. patrol.agent.drain posts full-runner snapshot preserving sibling agents & all fields
      const drained = await executePatrol('ops.patrol.agent.drain', {
        positionals: ['agy-insp-1'],
        flags: { url: mock.baseUrl, env: 'sandbox' },
      })
      expect(drained).toEqual({
        ok: true,
        agent_id: 'agy-insp-1',
        runner_id: 'runner-01',
        previous_status: 'online',
        status: 'draining',
        synced: true,
      })
      expect(mock.state.snapshots).toHaveLength(1)
      const drainSnap = mock.state.snapshots[0] as {
        runner_id: string
        quota_groups: Array<Record<string, unknown>>
        instances: Array<Record<string, unknown>>
      }
      expect(drainSnap.runner_id).toBe('runner-01')
      expect(drainSnap.quota_groups).toEqual([
        {
          quota_group_id: 'agy_runner_account',
          max_parallel: 3,
          active_count: 1,
          daily_budget_usd: 25,
          cooldown_until: null,
        },
        {
          quota_group_id: 'agy_backup_account',
          max_parallel: 2,
          active_count: 0,
          rpm_limit: 60,
          cooldown_until: null,
        },
      ])
      expect(drainSnap.instances).toHaveLength(4)
      expect(drainSnap.instances.find((i) => i.agent_id === 'agy-insp-1')).toEqual({
        agent_id: 'agy-insp-1',
        runner_id: 'runner-01',
        runtime: 'workspace-cli',
        model_profile_id: 'gemini-2.5-pro',
        model_family: 'gemini',
        roles: ['inspector', 'triage'],
        quota_group_id: 'agy_runner_account',
        slots: 2,
        active_leases: 0,
        status: 'draining',
        credential_ref: 'file:~/.gemini/oauth',
        config_digest: 'sha256:abc',
        last_probe_at: probeTs,
      })
      expect(drainSnap.instances.map((i) => i.agent_id)).toEqual([
        'agy-insp-1',
        'agy-rep-1',
        'agy-drain-1',
        'agy-off-1',
      ])

      // 4. patrol.agent.enable posts real snapshot transitioning draining -> online
      const enabled = await executePatrol('ops.patrol.agent.enable', {
        flags: { url: mock.baseUrl, id: 'agy-insp-1', env: 'sandbox' },
      })
      expect(enabled).toEqual({
        ok: true,
        agent_id: 'agy-insp-1',
        runner_id: 'runner-01',
        previous_status: 'draining',
        status: 'online',
        synced: true,
      })
      expect(mock.state.snapshots).toHaveLength(2)
      const enableSnap = mock.state.snapshots[1] as { instances: Array<Record<string, unknown>> }
      expect(enableSnap.instances[0]?.status).toBe('online')

      // 5. Missing agent throws agent_not_found
      await expect(
        executePatrol('ops.patrol.agent.drain', {
          flags: { url: mock.baseUrl, id: 'missing-agent', env: 'sandbox' },
        }),
      ).rejects.toThrow(/agent_not_found/)
    } finally {
      await mock.close()
    }
  })

  it('patrol.agent.locks passes env & active_only=true by default, supports --all & --app, and defensively filters released/expired and cross-env locks', async () => {
    const mock = await startMockDashboard({
      locks: [
        {
          lock_key: 'deploy:demo:sandbox',
          env: 'sandbox',
          status: 'active',
          is_active: true,
          fencing_token: 1,
        },
        {
          lock_key: 'scope-lock-1',
          scope_key: 'canary:demo:sandbox:slot1',
          status: 'active',
          fencing_token: 2,
        },
        {
          lock_key: 'meta-lock-1',
          metadata: { env: 'sandbox' },
          is_active: true,
          fencing_token: 3,
        },
        {
          lock_key: 'deploy:demo:sandbox:old',
          env: 'sandbox',
          status: 'released',
          is_active: false,
          fencing_token: 4,
        },
        {
          lock_key: 'deploy:demo:sandbox:exp',
          env: 'sandbox',
          status: 'expired',
          fencing_token: 5,
        },
        {
          lock_key: 'deploy:prod-site:production',
          env: 'production',
          status: 'released',
          is_active: false,
          fencing_token: 6,
        },
        {
          lock_key: 'deploy:prod-site:production:live',
          env: 'production',
          status: 'active',
          is_active: true,
          fencing_token: 7,
        },
      ],
    })

    try {
      // 1. Default --env sandbox sends ?env=sandbox&active_only=true and excludes released/expired & production locks
      const sandboxActive = await executePatrol('ops.patrol.agent.locks', {
        flags: { url: mock.baseUrl, env: 'sandbox' },
      })
      expect(mock.state.lockQueries[0]).toBe('?env=sandbox&active_only=true')
      expect(sandboxActive.locks.map((l: { lock_key: string }) => l.lock_key)).toEqual([
        'deploy:demo:sandbox',
        'scope-lock-1',
        'meta-lock-1',
      ])

      // 2. --env sandbox --all passes all=true, includes released/expired sandbox locks, still excludes production locks
      const sandboxAll = await executePatrol('ops.patrol.agent.locks', {
        flags: { url: mock.baseUrl, env: 'sandbox', all: true },
      })
      expect(mock.state.lockQueries[1]).toBe('?env=sandbox&all=true')
      expect(sandboxAll.locks.map((l: { lock_key: string }) => l.lock_key)).toEqual([
        'deploy:demo:sandbox',
        'scope-lock-1',
        'meta-lock-1',
        'deploy:demo:sandbox:old',
        'deploy:demo:sandbox:exp',
      ])

      // 3. No --env with default active_only=true returns only active locks across envs (no released production locks)
      const activeOnly = await executePatrol('ops.patrol.agent.locks', {
        flags: { url: mock.baseUrl },
      })
      expect(mock.state.lockQueries[2]).toBe('?active_only=true')
      expect(activeOnly.locks.map((l: { lock_key: string }) => l.lock_key)).toEqual([
        'deploy:demo:sandbox',
        'scope-lock-1',
        'meta-lock-1',
        'deploy:prod-site:production:live',
      ])

      // 4. --all without --env passes all=true and returns full history
      const allLocks = await executePatrol('ops.patrol.agent.locks', {
        flags: { url: mock.baseUrl, all: true },
      })
      expect(mock.state.lockQueries[3]).toBe('?all=true')
      expect(allLocks.locks).toHaveLength(7)

      // 5. --env sandbox --app demo passes project_id alongside env & active_only=true
      await executePatrol('ops.patrol.agent.locks', {
        flags: { url: mock.baseUrl, env: 'sandbox', app: 'demo' },
      })
      expect(mock.state.lockQueries[4]).toBe('?env=sandbox&active_only=true&project_id=demo')
    } finally {
      await mock.close()
    }
  })

  it('resolves global ctx.dryRun, flags.url precedence over legacy dashboard-url, and flags.token / AISAAS_CONTROL_TOKEN', async () => {
    // 1. ctx.dryRun works as global CLI flag when flags['dry-run'] is omitted
    const dryPlan = await executePatrol('ops.patrol.plan', {
      dryRun: true,
      flags: { app: 'example-audit', env: 'sandbox', workflow: 'aisaaskit-loop-qa' },
    })
    expect(dryPlan.dry_run).toBe(true)

    const dryRunWf = await executePatrol('ops.patrol.run', {
      dryRun: true,
      flags: { app: 'example-audit', env: 'sandbox', workflow: 'aisaaskit-loop-qa' },
    })
    expect(dryRunWf.dry_run).toBe(true)
    expect(dryRunWf.status).toBe('dry_run_planned')

    const dryRollback = await executePatrol('ops.patrol.evolve.rollback', {
      dryRun: true,
      flags: {
        workflow: 'aisaaskit-loop-qa',
        'to-version': '1.0.0',
        'to-digest': 'sha256:0123456789abcdef01234567',
        env: 'sandbox',
      },
    })
    expect(dryRollback.dry_run).toBe(true)
    expect(dryRollback.rolled_back).toBe(false)

    // 2. flags.url wins over legacy dashboard-url, and flags.token / AISAAS_CONTROL_TOKEN authenticate requests
    const mock = await startMockDashboard({
      agents: [{ agent_id: 'code-a1', status: 'online', roles: ['inspector'] }],
    })
    const prevControlTok = process.env.AISAAS_CONTROL_TOKEN
    try {
      await executePatrol('ops.patrol.agent.drain', {
        dryRun: true,
        flags: {
          url: mock.baseUrl,
          'dashboard-url': 'http://127.0.0.1:1',
          token: 'explicit-flag-tok',
          id: 'code-a1',
          env: 'sandbox',
        },
      })
      expect(mock.state.authHeaders).toContain('Bearer explicit-flag-tok')
      expect(mock.state.snapshots).toHaveLength(0)

      process.env.AISAAS_CONTROL_TOKEN = 'control-env-tok'
      await executePatrol('ops.patrol.agent.list', {
        flags: { url: mock.baseUrl },
      })
      expect(mock.state.authHeaders).toContain('Bearer control-env-tok')
    } finally {
      if (prevControlTok === undefined) delete process.env.AISAAS_CONTROL_TOKEN
      else process.env.AISAAS_CONTROL_TOKEN = prevControlTok
      await mock.close()
    }
  })
})

describe('cli-daemon agy CLI subprocess executor & A1-A4 safety guards', () => {
  it('parses --executor and AISAAS_DAEMON_EXECUTOR env var with default smoke, plus both modern (--app, --url) and standalone systemd (--project, --dashboard-url, --env-file) flags', () => {
    const def = parseDaemonCliArgs(['--once'], {})
    expect(def.executor).toBe('smoke')

    const fromEnv = parseDaemonCliArgs(['--once'], { AISAAS_DAEMON_EXECUTOR: 'agy' })
    expect(fromEnv.executor).toBe('agy')

    const fromFlag = parseDaemonCliArgs(
      ['--once', '--executor', 'agy', '--agents-config', '/tmp/custom-agents.yaml'],
      {},
    )
    expect(fromFlag.executor).toBe('agy')
    expect(fromFlag.agentsConfigPath).toBe('/tmp/custom-agents.yaml')

    // Production runner systemd invocation compatibility (--project, --dashboard-url, --env-file)
    const systemdArgs = parseDaemonCliArgs(
      [
        '--interval',
        '120',
        '--project',
        'chaos',
        '--dashboard-url',
        'https://dashboard.prod.test',
        '--env-file',
        '/etc/aisaas/prod.env',
      ],
      {},
    )
    expect(systemdArgs.projectId).toBe('chaos')
    expect(systemdArgs.dashboardUrl).toBe('https://dashboard.prod.test')
    expect(systemdArgs.envFilePath).toBe('/etc/aisaas/prod.env')

    // Unified CLI contract flags (--app, --url, --token, --max-tasks, --interval-seconds)
    const modernArgs = parseDaemonCliArgs(
      [
        '--interval-seconds',
        '90',
        '--app',
        'wac',
        '--url',
        'https://cp.prod.test',
        '--token',
        'tok-xyz',
        '--max-tasks',
        '4',
      ],
      {},
    )
    expect(modernArgs.intervalSeconds).toBe(90)
    expect(modernArgs.projectId).toBe('wac')
    expect(modernArgs.dashboardUrl).toBe('https://cp.prod.test')
    expect(modernArgs.token).toBe('tok-xyz')
    expect(modernArgs.maxItems).toBe(4)

    expect(() => parseDaemonCliArgs(['--executor', 'invalid'], {})).toThrow(/Invalid --executor/)
  })

  it('buildAgyDaemonInvocation builds exact agy CLI args, SSH_CONNECTION=local env, and reads model/effort from agents.yaml', () => {
    const dir = makeTempDir()
    const yamlPath = join(dir, 'agents.yaml')
    writeFileSync(
      yamlPath,
      [
        'runner_id: runner-prod',
        'model_profiles:',
        '  claude-strong:',
        '    provider: anthropic',
        '    model_family: claude',
        '    model_version: claude-sonnet-4-6',
        '    effort: high',
        '    reasoning_tier: strong',
        'quota_groups:',
        '  qg-main:',
        '    max_parallel: 2',
        'instances:',
        '  - agent_id: inspector-01',
        '    model_profile_id: claude-strong',
        '    roles: [inspector, diagnostician]',
        '    quota_group_id: qg-main',
      ].join('\n'),
      'utf8',
    )

    // A1 read-only diagnostic mode
    const a1Inv = buildAgyDaemonInvocation({
      item: makeSampleActionItem({ autonomy_level: 'A1' }),
      autonomy: 'A2', // effective autonomy MUST downgrade to stricter A1!
      ticketId: 'TK-100',
      runId: 'run-100',
      agentsConfigPath: yamlPath,
      baseEnv: { PATH: '/usr/bin' },
    })

    expect(a1Inv.allowed).toBe(true)
    if (!a1Inv.allowed) return
    expect(a1Inv.effective_autonomy).toBe('A1')
    expect(a1Inv.mode).toBe('read_only_diagnose')
    expect(a1Inv.command).toBe('agy')
    expect(a1Inv.model).toBe('claude-sonnet-4-6')
    expect(a1Inv.effort).toBe('high')
    expect(a1Inv.env.SSH_CONNECTION).toBe('local')
    expect(a1Inv.args).toEqual([
      '-p',
      a1Inv.prompt,
      '--model',
      'claude-sonnet-4-6',
      '--effort',
      'high',
      '--mode',
      'auto',
      '--dangerously-skip-permissions',
      '--output-format',
      'json',
      '--print-timeout',
      '15m',
    ])
    expect(a1Inv.prompt).toContain('A1 READ-ONLY DIAGNOSTIC MODE')
    expect(a1Inv.prompt).toContain('NEVER mutate production')
    expect(a1Inv.prompt).toContain('NEVER deploy')

    // A2 scoped safe repair mode
    const a2Inv = buildAgyDaemonInvocation({
      item: makeSampleActionItem({
        autonomy_level: 'A2',
        payload: {
          action_kind: 'sandbox_repair',
          required_role: 'repairer',
          workdir: '/tmp/worktree-fix',
          branch: 'fix/layout-overflow',
        },
      }),
      autonomy: 'A2',
      agentsConfig: {
        agents: {
          repairer: { model: 'gemini-2.5-pro', effort: 'medium' },
        },
      },
      baseEnv: {},
    })
    expect(a2Inv.allowed).toBe(true)
    if (!a2Inv.allowed) return
    expect(a2Inv.effective_autonomy).toBe('A2')
    expect(a2Inv.mode).toBe('scoped_repair')
    expect(a2Inv.model).toBe('gemini-2.5-pro')
    expect(a2Inv.effort).toBe('medium')
    expect(a2Inv.cwd).toBe('/tmp/worktree-fix')
    expect(a2Inv.env.SSH_CONNECTION).toBe('local')
    expect(a2Inv.prompt).toContain('A2 ACTION-FIRST SCOPED EXECUTION MODE')
    expect(a2Inv.prompt).toContain("branch 'fix/layout-overflow'")
    expect(a2Inv.prompt).toContain('ACTION-FIRST DEFAULT')
  })

  it('buildAgyDaemonInvocation strictly blocks A4 items, ALWAYS_REQUIRE_HUMAN triggers, A1 repair attempts, and protection zone violations', () => {
    // 1. Item autonomy_level === A4 -> blocked
    const a4Item = buildAgyDaemonInvocation({
      item: makeSampleActionItem({ autonomy_level: 'A4' }),
      autonomy: 'A3',
    })
    expect(a4Item.allowed).toBe(false)
    if (!a4Item.allowed) {
      expect(a4Item.effective_autonomy).toBe('A4')
      expect(a4Item.autonomy_decision.decision).toBe('require_human')
    }

    // 2. ALWAYS_REQUIRE_HUMAN guardrail triggered -> blocked
    const a4Guardrail = buildAgyDaemonInvocation({
      item: makeSampleActionItem({
        autonomy_level: 'A2',
        payload: { triggered_a4_actions: ['destructive_migration'], action_kind: 'sandbox_repair' },
      }),
      autonomy: 'A3',
    })
    expect(a4Guardrail.allowed).toBe(false)
    if (!a4Guardrail.allowed) {
      expect(a4Guardrail.effective_autonomy).toBe('A4')
      expect(a4Guardrail.blocked_reason).toContain('destructive_migration')
    }

    // 3. A1 forbids sandbox_repair -> blocked
    const a1Repair = buildAgyDaemonInvocation({
      item: makeSampleActionItem({
        autonomy_level: 'A1',
        payload: { action_kind: 'sandbox_repair' },
      }),
      autonomy: 'A1',
    })
    expect(a1Repair.allowed).toBe(false)

    // 4. Read-only protection zone path -> blocked_readonly
    const roZone = buildAgyDaemonInvocation({
      item: makeSampleActionItem({
        autonomy_level: 'A2',
        payload: {
          action_kind: 'sandbox_repair',
          changed_paths: ['packages/cli/src/l0-gates/checker.ts'],
        },
      }),
      autonomy: 'A2',
    })
    expect(roZone.allowed).toBe(false)
    if (!roZone.allowed) {
      expect(roZone.autonomy_decision.decision).toBe('blocked_readonly')
    }
  })

  it('parseAgyJsonOutput extracts JSON result, tokens, cost, and verdict', () => {
    const parsed = parseAgyJsonOutput(
      JSON.stringify({
        duration_ms: 4321,
        total_cost_usd: 0.0125,
        usage: { input_tokens: 1500, output_tokens: 320 },
        result: JSON.stringify({
          verdict: 'passed',
          summary: 'Verified mobile checkout layout fix locally',
          verified_facts: ['Viewport 390px has zero horizontal overflow'],
          completed_steps: ['run_playwright_check'],
          dead_ends: [],
          next_actions: ['Await human A2 release sign-off'],
          evidence_refs: ['screenshot:mobile-390.png'],
        }),
      }),
      {
        model: 'gemini-2.5-pro',
        effort: 'medium',
        mode: 'read_only_diagnose',
        command: 'agy -p <prompt>',
        durationMs: 100,
        exitCode: 0,
      },
    )

    expect(parsed.ok).toBe(true)
    expect(parsed.verdict).toBe('passed')
    expect(parsed.duration_ms).toBe(4321)
    expect(parsed.tokens_in).toBe(1500)
    expect(parsed.tokens_out).toBe(320)
    expect(parsed.cost_usd).toBe(0.0125)
    expect(parsed.verified_facts).toContain('Viewport 390px has zero horizontal overflow')
    expect(parsed.evidence_refs).toContain('screenshot:mobile-390.png')
  })

  it('runDaemonTick with executor=agy executes A1/A2 via agyRunner, emits LoopLog + HandoffPacket, and blocks A4 items without invoking agyRunner', async () => {
    const a1Item = makeSampleActionItem({
      item_id: 'act-agy-a1',
      autonomy_level: 'A1',
      title: 'Read-only diagnostic check',
    })
    const a4Item = makeSampleActionItem({
      item_id: 'act-agy-a4',
      autonomy_level: 'A4',
      title: 'Production billing refund (A4)',
    })

    const mock = await startMockDashboard({ actionItems: [a1Item, a4Item] })
    const stateDir = makeTempDir()
    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => ({
      ok: true,
      verdict: 'passed' as const,
      duration_ms: 2150,
      model: inv.model,
      effort: inv.effort,
      mode: inv.mode,
      command: `${inv.command} --model ${inv.model}`,
      exit_code: 0,
      tokens_in: 900,
      tokens_out: 210,
      cost_usd: 0.008,
      summary: 'Read-only diagnostic completed cleanly',
      verified_facts: ['Homepage HTTP 200 and zero console errors'],
      completed_steps: ['inspect_dom'],
      dead_ends: [],
      next_actions: ['No production mutation needed'],
      evidence_refs: ['trace:home-ok'],
    }))

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-agy-test',
        smokeUrl: 'https://aisaas-demo-sandbox.example-account.workers.dev',
        autonomy: 'A2',
        executor: 'agy',
        env: 'sandbox',
        projectId: 'aisaas-demo-sandbox',
        maxItems: 2,
        stateDir,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.items_processed).toBe(2)

      // Item 1 (A1) executed via agyRunner in read_only_diagnose mode
      const res1 = summary.results.find((r) => r.item_id === 'act-agy-a1')!
      expect(res1.status).toBe('completed')
      expect(res1.executed).toBe(true)
      expect(res1.agy_execution?.mode).toBe('read_only_diagnose')
      expect(res1.agy_execution?.tokens_in).toBe(900)
      expect(res1.agy_execution?.tokens_out).toBe(210)
      expect(res1.lock?.released).toBe(true)
      expect(res1.handoff?.thread_seq).toBe(1)

      // Item 2 (A4) strictly blocked and NEVER invoked agyRunner!
      const res2 = summary.results.find((r) => r.item_id === 'act-agy-a4')!
      expect(res2.status).toBe('blocked')
      expect(res2.executed).toBe(false)
      expect(res2.autonomy_decision?.effective_level).toBe('A4')
      expect(res2.lock).toBeUndefined()

      expect(agyRunner).toHaveBeenCalledTimes(1)
      const invArg = agyRunner.mock.calls[0]![0]
      expect(invArg.env.SSH_CONNECTION).toBe('local')
      expect(invArg.mode).toBe('read_only_diagnose')

      // LoopLogs emitted: 3 for A1 (detect, diagnose, learn) + 1 for A4 (arbitrate)
      expect(mock.state.loopLogs).toHaveLength(4)
      expect(mock.state.loopLogs.map((l) => l.phase)).toEqual([
        'detect',
        'diagnose',
        'learn',
        'arbitrate',
      ])
      expect(mock.state.loopLogs[1]?.tokens_in).toBe(900)
      expect(mock.state.loopLogs[1]?.tokens_out).toBe(210)
      expect(mock.state.loopLogs[1]?.cost_usd).toBe(0.008)

      // HandoffPacket uploaded for A1 ticket & ticket status transitioned to in_review
      const ho = mock.state.handoffs.get(res1.ticket_id!) ?? []
      expect(ho).toHaveLength(1)
      expect(ho[0]?.thread_seq).toBe(1)
      expect(mock.state.tickets.get(res1.ticket_id!)?.status).toBe('in_review')
      expect(mock.state.tickets.get(res1.ticket_id!)?.assignee_agent_id).toBe(invArg.agent_id)
    } finally {
      await mock.close()
    }
  })

  it('resolveAgyAgentConfig & buildAgyDaemonInvocation parse array-style model_profiles, cli_args, tier, and binary from runner agents.yaml', () => {
    const dir = makeTempDir()
    const yamlPath = join(dir, 'runner-agents.yaml')
    writeFileSync(
      yamlPath,
      [
        'runner_id: runner-01',
        'binary: /usr/local/bin/agy',
        'model_profiles:',
        '  - model_profile_id: gemini-helium-low',
        '    provider: antigravity',
        '    model_family: gemini-helium',
        '    cli_args: ["--model", "gemini-helium-low", "--effort", "low", "--output-format", "json"]',
        '    tier: fast',
        '  - model_profile_id: gemini-4-carbon-medium',
        '    provider: antigravity',
        '    model_family: gemini-carbon',
        '    cli_args: ["--model", "gemini-4-carbon-medium", "--effort", "medium", "--output-format", "json"]',
        '    tier: multimodal',
        '  - model_profile_id: gemini-4-carbon-high',
        '    provider: antigravity',
        '    model_family: gemini-carbon',
        '    cli_args: ["--model", "gemini-4-carbon-high", "--effort", "high", "--output-format", "json"]',
        '    tier: coding',
        '  - model_profile_id: gemini-4-neon-high',
        '    provider: antigravity',
        '    model_family: gemini-neon',
        '    cli_args: ["--model", "gemini-4-neon-high", "--effort", "high", "--output-format", "json"]',
        '    tier: flagship',
        'instances:',
        '  - agent_id: runner-agy-triage-01',
        '    model_profile_id: gemini-helium-low',
        '    roles: [triage, growth-analyst]',
        '  - agent_id: runner-agy-coder-carbon-01',
        '    model_profile_id: gemini-4-carbon-high',
        '    roles: [builder, repairer]',
        '  - agent_id: runner-agy-judge-neon-01',
        '    model_profile_id: gemini-4-neon-high',
        '    roles: [planner, diagnostician, reviewer]',
        '  - agent_id: runner-agy-visual-01',
        '    model_profile_id: gemini-4-carbon-medium',
        '    roles: [inspector]',
      ].join('\n'),
      'utf8',
    )

    const inspInv = buildAgyDaemonInvocation({
      item: makeSampleActionItem({ autonomy_level: 'A2', payload: { required_role: 'inspector', action_kind: 'diagnose' } }),
      autonomy: 'A2',
      agentsConfigPath: yamlPath,
    })
    expect(inspInv.allowed).toBe(true)
    if (!inspInv.allowed) return
    expect(inspInv.command).toBe('/usr/local/bin/agy')
    expect(inspInv.agent_id).toBe('runner-agy-visual-01')
    expect(inspInv.model).toBe('gemini-4-carbon-medium')
    expect(inspInv.effort).toBe('medium')

    const repairInv = buildAgyDaemonInvocation({
      item: makeSampleActionItem({ autonomy_level: 'A2', payload: { action_kind: 'sandbox_repair' } }),
      autonomy: 'A2',
      agentsConfigPath: yamlPath,
    })
    expect(repairInv.allowed).toBe(true)
    if (!repairInv.allowed) return
    expect(repairInv.agent_id).toBe('runner-agy-coder-carbon-01')
    expect(repairInv.model).toBe('gemini-4-carbon-high')
    expect(repairInv.effort).toBe('high')

    const triageInv = buildAgyDaemonInvocation({
      item: makeSampleActionItem({ autonomy_level: 'A1', payload: { required_role: 'triage', action_kind: 'diagnose' } }),
      autonomy: 'A2',
      agentsConfigPath: yamlPath,
    })
    expect(triageInv.allowed).toBe(true)
    if (!triageInv.allowed) return
    expect(triageInv.agent_id).toBe('runner-agy-triage-01')
    expect(triageInv.model).toBe('gemini-helium-low')
    expect(triageInv.effort).toBe('low')
  })

  it('parseAgyJsonOutput parses agy 1.6.1 response/duration_seconds envelope and captures verbatim error/stderr into verified_facts', () => {
    // 1. agy 1.6.1 SUCCESS with fenced JSON inside `response` and `duration_seconds`
    const okParsed = parseAgyJsonOutput(
      JSON.stringify({
        conversation_id: 'b2dc3be9-f85b-4c02-9023-38c52f86474a',
        status: 'SUCCESS',
        response: '```json\n{"verdict":"passed","summary":"Smoke verified","verified_facts":["HTTP 200 OK"],"next_actions":["None"]}\n```\n',
        duration_seconds: 6.475,
        num_turns: 1,
        usage: { input_tokens: 20626, output_tokens: 185, thinking_tokens: 167, total_tokens: 20811 },
      }),
      {
        model: 'gemini-4-carbon-medium',
        effort: 'medium',
        mode: 'read_only_diagnose',
        command: '/usr/local/bin/agy -p <prompt>',
        durationMs: 100,
        exitCode: 0,
      },
    )
    expect(okParsed.ok).toBe(true)
    expect(okParsed.verdict).toBe('passed')
    expect(okParsed.duration_ms).toBe(6475)
    expect(okParsed.tokens_in).toBe(20626)
    expect(okParsed.tokens_out).toBe(185)
    expect(okParsed.summary).toBe('Smoke verified')
    expect(okParsed.verified_facts).toEqual(['HTTP 200 OK'])

    // 2. agy 1.6.1 ERROR envelope -> error surfaced in error, summary, and verified_facts
    const errParsed = parseAgyJsonOutput(
      JSON.stringify({
        conversation_id: '',
        status: 'ERROR',
        response: '',
        error: 'invalid model selection (--model "gemini-2.5-pro" --effort "medium"): --effort is not supported for model "gemini-2.5-pro"',
        duration_seconds: 0,
        finished_reason: 'error',
      }),
      {
        model: 'gemini-2.5-pro',
        effort: 'medium',
        mode: 'read_only_diagnose',
        command: '/usr/local/bin/agy -p <prompt>',
        durationMs: 50,
        exitCode: 1,
        stderr: 'error: invalid model selection (--model "gemini-2.5-pro" --effort "medium")',
      },
    )
    expect(errParsed.ok).toBe(false)
    expect(errParsed.verdict).toBe('failed')
    expect(errParsed.error).toContain('invalid model selection')
    expect(errParsed.summary).toContain('invalid model selection')
    expect(errParsed.verified_facts[0]).toContain('invalid model selection')

    // 3. Stderr-only failure (empty stdout, exit=3) -> stderr captured verbatim
    const stderrOnly = parseAgyJsonOutput('', {
      model: 'gemini-4-carbon-medium',
      effort: 'medium',
      mode: 'read_only_diagnose',
      command: '/usr/local/bin/agy -p <prompt>',
      durationMs: 80,
      exitCode: 3,
      stderr: 'error: Individual quota reached. Resets in 3m48s.',
    })
    expect(stderrOnly.ok).toBe(false)
    expect(stderrOnly.verdict).toBe('failed')
    expect(stderrOnly.error).toContain('Individual quota reached')
    expect(stderrOnly.verified_facts[0]).toContain('Individual quota reached')
  })

  it('runDaemonTick marks ticket blocked and embeds error detail into loop_logs when agy execution fails', async () => {
    const item = makeSampleActionItem({ item_id: 'act-agy-fail', autonomy_level: 'A1' })
    const mock = await startMockDashboard({ actionItems: [item] })
    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) =>
      parseAgyJsonOutput('', {
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: inv.command,
        durationMs: 120,
        exitCode: 3,
        stderr: 'RESOURCE_EXHAUSTED: Individual quota reached',
      }),
    )

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://aisaas-demo-sandbox.example-account.workers.dev',
        autonomy: 'A2',
        executor: 'agy',
        env: 'sandbox',
        projectId: 'aisaas-demo-sandbox',
        inMemoryStore: true,
        agyRunner,
      })
      const res = summary.results[0]!
      expect(res.status).toBe('failed')
      expect(mock.state.tickets.get(res.ticket_id!)?.status).toBe('blocked')
      const diagLog = mock.state.loopLogs.find((l) => l.phase === 'diagnose')
      expect(diagLog?.artifact_refs).toEqual(
        expect.arrayContaining([expect.stringContaining('error:stderr: RESOURCE_EXHAUSTED')]),
      )
      const ho = mock.state.handoffs.get(res.ticket_id!) ?? []
      expect(ho[0]?.verified_facts).toEqual(
        expect.arrayContaining([expect.stringContaining('RESOURCE_EXHAUSTED')]),
      )
    } finally {
      await mock.close()
    }
  })

  it('buildAgentsSnapshotFromYaml preserves declared quota_groups array/map without creating spurious qg-<runner_id>', async () => {
    const fixedTs = '2026-12-20T08:15:00.000Z'

    // 1. quota_groups as array (runner agents.yaml format) + instance-level override
    const fromArray = buildAgentsSnapshotFromYaml(
      {
        runner_id: 'runner-01',
        quota_groups: [
          {
            quota_group_id: 'agy_runner_account',
            max_parallel: 3,
            daily_budget_usd: 25,
            rpm_limit: 60,
            tpm_limit: 120000,
            active_count: 1,
          },
          {
            quota_group_id: 'agy_overflow',
            max_parallel: 2,
            active_leases: 0,
          },
        ],
        agents: [
          {
            agent_id: 'agy-inspector-1',
            model_profile_id: 'gemini-2.5-pro',
            roles: ['inspector', 'triage'],
            slots: 2,
          },
          {
            agent_id: 'agy-repairer-1',
            model_profile_id: 'gemini-2.5-pro',
            roles: ['repairer'],
            quota_group_id: 'agy_overflow',
            slots: 1,
          },
        ],
      },
      'runner-01',
      fixedTs,
    )

    expect(fromArray).not.toBeNull()
    expect(fromArray!.runner_id).toBe('runner-01')
    expect(fromArray!.quota_groups).toEqual([
      {
        quota_group_id: 'agy_runner_account',
        max_parallel: 3,
        active_count: 1,
        rpm_limit: 60,
        tpm_limit: 120000,
        daily_budget_usd: 25,
        cooldown_until: null,
      },
      {
        quota_group_id: 'agy_overflow',
        max_parallel: 2,
        active_leases: 0,
        cooldown_until: null,
      },
    ])
    // Must NEVER emit spurious qg-runner-01!
    expect(fromArray!.quota_groups!.map((q) => q.quota_group_id)).not.toContain('qg-runner-01')
    expect(fromArray!.instances![0]?.quota_group_id).toBe('agy_runner_account')
    expect(fromArray!.instances![1]?.quota_group_id).toBe('agy_overflow')

    // 2. quota_groups as map + instances array
    const fromMap = buildAgentsSnapshotFromYaml(
      {
        runner_id: 'runner-map',
        quota_groups: {
          'qg-primary': { max_parallel: 4, budget_usd: 40 },
        },
        instances: [
          { agent_id: 'inst-1', model_profile_id: 'claude-sonnet-4-6', roles: ['inspector'] },
        ],
      },
      'runner-map',
      fixedTs,
    )
    expect(fromMap!.quota_groups).toEqual([
      {
        quota_group_id: 'qg-primary',
        max_parallel: 4,
        active_count: 0,
        daily_budget_usd: 40,
        cooldown_until: null,
      },
    ])
    expect(fromMap!.instances![0]?.quota_group_id).toBe('qg-primary')

    // 3. Fallback to qg-<runner_id> ONLY when neither quota_groups nor quota_group_id is configured
    const fallbackSnap = buildAgentsSnapshotFromYaml(
      {
        runner_id: 'runner-bare',
        agents: [{ agent_id: 'bare-1', roles: ['inspector'] }],
      },
      'runner-bare',
      fixedTs,
    )
    expect(fallbackSnap!.quota_groups).toHaveLength(1)
    expect(fallbackSnap!.quota_groups![0]?.quota_group_id).toBe('qg-runner-bare')
    expect(fallbackSnap!.instances![0]?.quota_group_id).toBe('qg-runner-bare')

    // 4. End-to-end runDaemonTick with executor=agy & agents.yaml posts exact declared quota_groups
    const dir = makeTempDir()
    const yamlPath = join(dir, 'agents.yaml')
    writeFileSync(
      yamlPath,
      [
        'runner_id: runner-01',
        'quota_groups:',
        '  - quota_group_id: agy_runner_account',
        '    max_parallel: 3',
        '    daily_budget_usd: 25',
        'instances:',
        '  - agent_id: agy-inspector-01',
        '    model_profile_id: gemini-2.5-pro',
        '    roles: [inspector, triage]',
        '    quota_group_id: agy_runner_account',
        '    slots: 2',
      ].join('\n'),
      'utf8',
    )
    const mock = await startMockDashboard({ actionItems: [] })
    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://aisaas-demo-sandbox.example-account.workers.dev',
        autonomy: 'A1',
        executor: 'agy',
        env: 'sandbox',
        projectId: 'aisaas-demo-sandbox',
        agentsConfigPath: yamlPath,
        inMemoryStore: true,
      })
      expect(summary.ok).toBe(true)
      expect(mock.state.snapshots).toHaveLength(1)
      const pushed = mock.state.snapshots[0] as {
        runner_id: string
        quota_groups: Array<{ quota_group_id: string; max_parallel: number; daily_budget_usd?: number }>
        instances: Array<{ agent_id: string; quota_group_id: string }>
      }
      expect(pushed.runner_id).toBe('runner-01')
      expect(pushed.quota_groups).toHaveLength(1)
      expect(pushed.quota_groups[0]).toMatchObject({
        quota_group_id: 'agy_runner_account',
        max_parallel: 3,
        daily_budget_usd: 25,
      })
      expect(pushed.instances).toHaveLength(1)
      expect(pushed.instances[0]).toMatchObject({
        agent_id: 'agy-inspector-01',
        quota_group_id: 'agy_runner_account',
      })
    } finally {
      await mock.close()
    }
  })

  it('persists real ~/.config/aisaas/agents.yaml schema across register/list/show/probe/drain/enable (--env local), rejects draining probe, and blocks cross-origin bootstrapped token leak', async () => {
    const dir = makeTempDir()
    const stateDir = join(dir, 'state')
    const yamlPath = join(dir, 'real-agents.yaml')
    writeFileSync(
      yamlPath,
      [
        'runner_id: mac-local-01',
        'quota_group_id: agy_primary',
        'max_parallel: 3',
        'daily_budget_usd: 20',
        'model_profiles:',
        '  - model_profile_id: gemini-pro',
        '    cli_args: ["--model", "gemini-2.5-pro"]',
        '    tier: coding',
        '  - model_profile_id: gemini-vision',
        '    cli_args: ["--model", "gemini-2.5-pro"]',
        '    tier: multimodal',
        'agents:',
        '  - agent_id: local-insp-1',
        '    model_profile_id: gemini-vision',
        '    roles: [inspector, triage]',
        '    slots: 2',
        '    binary: node',
        '  - agent_id: local-rep-1',
        '    model_profile_id: gemini-pro',
        '    roles: [repairer]',
        '    slots: 1',
      ].join('\n'),
      'utf8',
    )

    // 1. First register -> created; second register -> unchanged (persisted in SQLite!)
    const reg1 = await executePatrol('ops.patrol.agent.register', {
      cwd: dir,
      flags: { file: yamlPath, env: 'local', 'state-dir': stateDir },
    })
    expect(reg1.actions.map((a: { action: string }) => a.action)).toEqual(['created', 'created'])

    const reg2 = await executePatrol('ops.patrol.agent.register', {
      cwd: dir,
      flags: { file: yamlPath, env: 'local', 'state-dir': stateDir },
    })
    expect(reg2.actions.map((a: { action: string }) => a.action)).toEqual(['unchanged', 'unchanged'])

    // 2. Local list/show/probe/drain/enable without remote calls
    const probed = await executePatrol('ops.patrol.agent.probe', {
      flags: { env: 'local', 'state-dir': stateDir },
    })
    expect(probed.online).toBe(2)

    // When active_leases === 0, AgentRegistry.drainAgent transitions online -> draining -> disabled
    const drained = await executePatrol('ops.patrol.agent.drain', {
      positionals: ['local-rep-1'],
      flags: { env: 'local', 'state-dir': stateDir },
    })
    expect(drained.status).toBe('disabled')

    // Re-enable brings disabled agent back online through probeAgent
    const enabled = await executePatrol('ops.patrol.agent.enable', {
      positionals: ['local-rep-1'],
      flags: { env: 'local', 'state-dir': stateDir },
    })
    expect(enabled.status).toBe('online')

    // When active_leases > 0, AgentRegistry.drainAgent holds in 'draining' and probe rejects
    const leaseStore = new OrchestratorStore(join(stateDir, 'orchestrator.sqlite'))
    try {
      leaseStore.db.prepare(`UPDATE agent_instances SET active_leases = 1 WHERE agent_id = 'local-rep-1'`).run()
    } finally {
      leaseStore.close()
    }
    const drainingBusy = await executePatrol('ops.patrol.agent.drain', {
      positionals: ['local-rep-1'],
      flags: { env: 'local', 'state-dir': stateDir },
    })
    expect(drainingBusy.status).toBe('draining')

    await expect(
      executePatrol('ops.patrol.agent.probe', {
        positionals: ['local-rep-1'],
        flags: { env: 'local', 'state-dir': stateDir },
      }),
    ).rejects.toThrow(/draining/)

    // Release lease & finish drain -> re-enable
    const releaseStore = new OrchestratorStore(join(stateDir, 'orchestrator.sqlite'))
    try {
      releaseStore.db.prepare(`UPDATE agent_instances SET active_leases = 0 WHERE agent_id = 'local-rep-1'`).run()
      new AgentRegistry(releaseStore).completeDrainIfIdle('local-rep-1', 'test')
    } finally {
      releaseStore.close()
    }
    const reEnabled = await executePatrol('ops.patrol.agent.enable', {
      positionals: ['local-rep-1'],
      flags: { env: 'local', 'state-dir': stateDir },
    })
    expect(reEnabled.status).toBe('online')

    const localList = await executePatrol('ops.patrol.agent.list', {
      flags: { env: 'local', 'state-dir': stateDir, 'by-pool': true },
    })
    expect(localList.total_instances).toBe(2)
    expect(localList.pools.map((p: { role: string }) => p.role)).toEqual([
      'inspector',
      'repairer',
      'triage',
    ])

    // 3. Bootstrapped token from prod.env MUST NOT leak to cross-origin --url
    const mock = await startMockDashboard({ agents: [] })
    const prevTok = process.env.AISAAS_CONTROL_TOKEN
    const prevBootTok = process.env.AISAAS_BOOTSTRAPPED_TOKEN
    const prevBootUrl = process.env.AISAAS_BOOTSTRAPPED_URL
    try {
      process.env.AISAAS_CONTROL_TOKEN = 'secret-prod-token-do-not-leak'
      process.env.AISAAS_BOOTSTRAPPED_TOKEN = '1'
      process.env.AISAAS_BOOTSTRAPPED_URL = 'https://console.aisaaskit.app'

      await executePatrol('ops.patrol.agent.list', {
        flags: { url: mock.baseUrl },
      })
      expect(mock.state.authHeaders).toEqual([])
    } finally {
      if (prevTok === undefined) delete process.env.AISAAS_CONTROL_TOKEN
      else process.env.AISAAS_CONTROL_TOKEN = prevTok
      if (prevBootTok === undefined) delete process.env.AISAAS_BOOTSTRAPPED_TOKEN
      else process.env.AISAAS_BOOTSTRAPPED_TOKEN = prevBootTok
      if (prevBootUrl === undefined) delete process.env.AISAAS_BOOTSTRAPPED_URL
      else process.env.AISAAS_BOOTSTRAPPED_URL = prevBootUrl
      await mock.close()
    }
  })

  it('persists stateful round-trips for patrol.run/status/cancel, eval.run/report/compare, and evolve.propose/list/test/promote/rollback with strict protection zone & token guards', async () => {
    const dir = makeTempDir()
    const stateDir = join(dir, 'state')

    // 1. Pipeline persistence: run -> status -> cancel -> resume terminal rejected
    const createdRun = await executePatrol('ops.patrol.run', {
      cwd: dir,
      flags: {
        app: 'site-alpha',
        env: 'local',
        workflow: 'aisaaskit-loop-qa',
        autonomy: 'A2',
        'state-dir': stateDir,
      },
    })
    expect(createdRun.persisted).toBe(true)
    expect(createdRun.status).toBe('queued')

    const statusBefore = await executePatrol('ops.patrol.status', {
      cwd: dir,
      positionals: [createdRun.run_id],
      flags: { env: 'local', tasks: true, 'state-dir': stateDir },
    })
    expect(statusBefore.status).toBe('queued')
    expect(statusBefore.task_count).toBe(6)

    const canceled = await executePatrol('ops.patrol.cancel', {
      cwd: dir,
      positionals: [createdRun.run_id],
      flags: { env: 'local', 'state-dir': stateDir },
    })
    expect(canceled.status).toBe('canceled')

    await expect(
      executePatrol('ops.patrol.resume', {
        cwd: dir,
        positionals: [createdRun.run_id],
        flags: { env: 'local', 'state-dir': stateDir },
      }),
    ).rejects.toThrow(/terminal state 'canceled'/)

    // 2. Eval persistence: eval.run -> eval.report <eval_run_id> -> eval.compare <base_eval_id> <cand_eval_id>
    const baseFixture = join(dir, 'eval-base.json')
    const candFixture = join(dir, 'eval-cand.json')
    const baseDs = {
      confirmed_valid_deduped_findings: 8,
      adjudicated_deduped_findings: 10,
      total_deduped_findings: 10,
      seeded_defects: [
        { id: '1', severity: 'P0', detected: true },
        { id: '2', severity: 'P1', detected: false },
      ],
      triage_cases: [],
      confirmed_defects_started_fixing: 4,
      first_patch_independently_verified: 2,
      interrupted_or_pending_verify: 0,
      flaky_steps: 1,
      total_required_executed_steps: 10,
      recurred_same_root_cause: 0,
      completed_observation_findings: 0,
      total_incremental_attempt_cost_usd: 0.4,
      unique_independently_verified_fixes: 2,
      unknown_cost_attempts: 0,
      attempt_durations_ms: [500],
      sample_count: 10,
      base_commit: 'sha-same',
    }
    writeFileSync(baseFixture, JSON.stringify(baseDs), 'utf8')
    writeFileSync(
      candFixture,
      JSON.stringify({
        ...baseDs,
        seeded_defects: [
          { id: '1', severity: 'P0', detected: true },
          { id: '2', severity: 'P1', detected: true },
        ],
        first_patch_independently_verified: 4,
        unique_independently_verified_fixes: 4,
      }),
      'utf8',
    )

    const evalBase = await executePatrol('ops.patrol.eval.run', {
      cwd: dir,
      flags: {
        suite: 'patrol-gates',
        target: 'aisaaskit-loop-qa@1.0.0',
        fixture: baseFixture,
        'state-dir': stateDir,
      },
    })
    const evalCand = await executePatrol('ops.patrol.eval.run', {
      cwd: dir,
      flags: {
        suite: 'patrol-gates',
        target: 'aisaaskit-loop-qa@1.1.0',
        fixture: candFixture,
        'state-dir': stateDir,
      },
    })

    const reportById = await executePatrol('ops.patrol.eval.report', {
      cwd: dir,
      positionals: [evalBase.eval_run_id],
      flags: { 'state-dir': stateDir },
    })
    expect(reportById.source).toBe('local_eval_store')
    expect(reportById.eval_run_id).toBe(evalBase.eval_run_id)

    const compareByVersionRef = await executePatrol('ops.patrol.eval.compare', {
      cwd: dir,
      flags: {
        suite: 'patrol-gates',
        baseline: 'aisaaskit-loop-qa@1.0.0',
        candidate: 'aisaaskit-loop-qa@1.1.0',
        'state-dir': stateDir,
      },
    })
    expect(compareByVersionRef.verdict).toBe('improved')
    expect(compareByVersionRef.promotable).toBe(true)

    // 3. Evolution persistence & security gates (src/l0-gates.ts, multi-variable, trivial token, rollback validation)
    const loopLogsFile = join(dir, 'evolve-logs.json')
    writeFileSync(
      loopLogsFile,
      JSON.stringify([
        {
          log_id: 'll-ev-1',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'aisaaskit-loop-qa',
          project_id: 'site-alpha',
          env: 'local',
          ticket_id: 'TK-EV1',
          run_id: 'run-ev1',
          attempt_id: 'att-1',
          step_id: 'step_walkthrough',
          phase: 'detect',
          graph_node_ids: [],
          agent_id: 'insp-1',
          model_profile_id: 'gemini-pro',
          skill_id: 'aisaaskit-project-walkthrough',
          duration_ms: 500,
          tokens_in: 100,
          tokens_out: 40,
          cost_usd: 0.002,
          outcome: 'failed',
          verdict: 'failed',
          failure_category: 'skill_gap',
          failure_code: 'missed_hydration_error',
          retry_of: null,
          caused_by_log_id: null,
          artifact_refs: [],
          created_at: new Date().toISOString(),
        },
      ]),
      'utf8',
    )

    // Protection zone blocks file-extension src/l0-gates.ts!
    const blockedL0File = await executePatrol('ops.patrol.evolve.test', {
      cwd: dir,
      positionals: ['evp-l0-file'],
      flags: { suite: 'patrol-gates', 'touched-paths': 'src/l0-gates.ts' },
    })
    expect(blockedL0File.verdict).toBe('regressed')
    expect(blockedL0File.protection_zone.allowed).toBe(false)

    // Multi-variable scope blocks touching two distinct skills!
    const blockedMultiVar = await executePatrol('ops.patrol.evolve.propose', {
      cwd: dir,
      flags: {
        workflow: 'aisaaskit-loop-qa',
        file: loopLogsFile,
        'touched-paths': 'skills/aisaaskit-dev/SKILL.md,skills/aisaaskit-loop-growth/SKILL.md',
        'state-dir': stateDir,
      },
    })
    expect(blockedMultiVar.blocked).toBe(true)
    expect(blockedMultiVar.rejected_by_single_variable_gate).toBe(true)

    // Valid single-variable propose persists -> list -> test -> promote rejects trivial token -> promote succeeds -> rollback updates status
    const proposed = await executePatrol('ops.patrol.evolve.propose', {
      cwd: dir,
      flags: {
        workflow: 'aisaaskit-loop-qa',
        skill: 'aisaaskit-project-walkthrough',
        env: 'local',
        file: loopLogsFile,
        'state-dir': stateDir,
      },
    })
    expect(proposed.proposal_id).toMatch(/^evp-/)

    const listedBefore = await executePatrol('ops.patrol.evolve.list', {
      cwd: dir,
      flags: { env: 'local', status: 'pending', 'state-dir': stateDir },
    })
    expect(listedBefore.count).toBe(1)

    const tested = await executePatrol('ops.patrol.evolve.test', {
      cwd: dir,
      positionals: [proposed.proposal_id],
      flags: {
        suite: 'patrol-gates',
        baseline: evalBase.eval_run_id,
        candidate: evalCand.eval_run_id,
        'state-dir': stateDir,
      },
    })
    expect(tested.verdict).toBe('improved')
    expect(tested.promotable).toBe(true)

    const trivialTokenBlocked = await executePatrol('ops.patrol.evolve.promote', {
      cwd: dir,
      positionals: [proposed.proposal_id],
      flags: { 'approval-token': '12345678', env: 'local', 'state-dir': stateDir },
    })
    expect(trivialTokenBlocked.blocked).toBe(true)
    expect(trivialTokenBlocked.promoted).toBe(false)

    const prevRoundtripSecret = process.env.AISAAS_APPROVAL_SIGNING_SECRET
    process.env.AISAAS_APPROVAL_SIGNING_SECRET = 'roundtrip-a4-signing-secret-2026'
    let realPromote: Record<string, unknown>
    try {
      const signedRoundtripTok = signHumanApprovalToken({
        proposalId: String(proposed.proposal_id),
        secret: 'roundtrip-a4-signing-secret-2026',
        approver: 'maintainer@aisaaskit.app',
      })
      realPromote = await executePatrol('ops.patrol.evolve.promote', {
        cwd: dir,
        positionals: [proposed.proposal_id],
        flags: {
          'approval-token': signedRoundtripTok,
          env: 'local',
          'state-dir': stateDir,
        },
      })
    } finally {
      if (prevRoundtripSecret === undefined) delete process.env.AISAAS_APPROVAL_SIGNING_SECRET
      else process.env.AISAAS_APPROVAL_SIGNING_SECRET = prevRoundtripSecret
    }
    expect(realPromote.promoted).toBe(true)
    expect(realPromote.blocked).toBe(false)

    await expect(
      executePatrol('ops.patrol.evolve.rollback', {
        cwd: dir,
        flags: {
          workflow: 'nonexistent-bogus-workflow',
          'to-version': '1.0.0',
          env: 'local',
          'state-dir': stateDir,
        },
      }),
    ).rejects.toThrow(/Unknown workflow/)

    const rolledBack = await executePatrol('ops.patrol.evolve.rollback', {
      cwd: dir,
      flags: {
        workflow: 'aisaaskit-loop-qa',
        'to-version': '1.0.0',
        'to-digest': 'sha256:222222222222222222222222',
        env: 'local',
        'state-dir': stateDir,
      },
    })
    expect(rolledBack.rolled_back).toBe(true)

    const listedRolledBack = await executePatrol('ops.patrol.evolve.list', {
      cwd: dir,
      flags: { env: 'local', status: 'rolled_back', 'state-dir': stateDir },
    })
    expect(listedRolledBack.count).toBe(1)
  })

  it('Regression (TK-1e27ffec013d): patrol.plan emits only real 9 installed skills & registered commands, and patrol.evolve.propose filters UNKNOWN_COMMAND typos and separates proposal_ref drafts from real persisted tickets', async () => {
    const dir = makeTempDir()
    const stateDir = join(dir, 'state')
    const realNineSkills = new Set([
      'aisaaskit-project-lifecycle',
      'aisaaskit-intake-triage',
      'aisaaskit-site-discovery',
      'aisaaskit-research',
      'aisaaskit-dev',
      'aisaaskit-ui-craft',
      'aisaaskit-project-walkthrough',
      'aisaaskit-loop-qa',
      'aisaaskit-loop-sdk',
      'aisaaskit-seo-geo',
      'aisaaskit-game-release',
      'aisaaskit-ml-loop',
      'aisaaskit-loop-growth',
      'aisaaskit-platform-evolve',
    ])
    const realRegisteredCommands = new Set([
      'base.doctor',
      'project.deploy.plan',
      'growth.diagnose',
      'growth.experiment.create',
      'growth.experiment.evaluate',
      'growth.sync.status',
      'ops.ticket.create',
      'ops.patrol.eval.compare',
      'ops.patrol.evolve.promote',
      'ops.patrol.evolve.propose',
      'ops.patrol.loops',
      'project.graph.diff',
      'project.verify',
      'project.qa.walkthrough',
    ])

    // 1. patrol.plan across all 4 loops (using --loop alias as reported in TK-1e27ffec013d)
    for (const [loopId, expectedWorkflow] of [
      ['L1_saas_qa_repair', 'aisaaskit-loop-qa'],
      ['L2_sdk_cli_qa_repair', 'aisaaskit-loop-sdk'],
      ['L3_saas_growth_conversion', 'aisaaskit-loop-growth'],
      ['L4_meta_evolve', 'aisaaskit-platform-evolve'],
    ] as const) {
      const plan = await executePatrol('ops.patrol.plan', {
        flags: { app: 'hscodekit', env: 'sandbox', loop: loopId },
      })
      expect(plan.valid).toBe(true)
      expect(plan.workflow_id).toBe(expectedWorkflow)
      expect(plan.loop_id).toBe(loopId)
      for (const s of [...plan.l1_skills, ...plan.l2_specialists]) {
        expect(realNineSkills.has(s), `${loopId} included nonexistent skill "${s}"`).toBe(true)
      }
      for (const node of plan.nodes) {
        if (node.skill_id) {
          expect(
            realNineSkills.has(node.skill_id),
            `${loopId}.${node.task_id} included nonexistent skill "${node.skill_id}"`,
          ).toBe(true)
          expect(node.skill_id).not.toBe('aisaas-app-repair')
        }
        if (node.command_id) {
          expect(
            realRegisteredCommands.has(node.command_id),
            `${loopId}.${node.task_id} included nonexistent command "${node.command_id}"`,
          ).toBe(true)
          expect(node.command_id).not.toBe('qa.finding.triage')
        }
      }
    }

    // 2. patrol.evolve.propose against Dashboard Control Plane with mixed typo + real SDK error logs
    const mock = await startMockDashboard({
      loopLogs: [
        {
          log_id: 'llog-typo-hscodekit',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'cli:cli',
          project_id: 'hscodekit',
          env: 'sandbox',
          ticket_id: 'cli-interactive',
          run_id: 'run-hk-1',
          attempt_id: 'attempt-1',
          step_id: 'cli.dispatch',
          phase: 'detect',
          graph_node_ids: [],
          agent_id: 'cli-local',
          model_profile_id: 'deterministic-cli',
          command: 'growth opportunities',
          duration_ms: 12,
          tokens_in: 0,
          tokens_out: 0,
          cost_usd: 0,
          outcome: 'failed',
          verdict: 'not_applicable',
          failure_category: 'tool_or_cli_error',
          failure_code: 'UNKNOWN_COMMAND',
          retry_of: null,
          caused_by_log_id: null,
          artifact_refs: [],
          created_at: '2026-12-21T10:00:00Z',
        },
        {
          log_id: 'llog-real-sdk-err',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'aisaaskit-loop-qa',
          project_id: 'hscodekit',
          env: 'sandbox',
          ticket_id: 'TK-HK-9',
          run_id: 'run-hk-2',
          attempt_id: 'attempt-1',
          step_id: 'step_walkthrough',
          phase: 'detect',
          graph_node_ids: ['page:/'],
          agent_id: 'inspector-01',
          model_profile_id: 'vision-pro',
          command: 'project.qa.walkthrough',
          duration_ms: 800,
          tokens_in: 100,
          tokens_out: 50,
          cost_usd: 0.002,
          outcome: 'failed',
          verdict: 'failed',
          failure_category: 'tool_or_cli_error',
          failure_code: 'cli_wrangler_binding_mismatch',
          retry_of: null,
          caused_by_log_id: null,
          artifact_refs: [],
          created_at: '2026-12-21T10:05:00Z',
        },
      ],
    })

    try {
      // 2a. Default (no --create-tickets): typo filtered to ignored_user_input_errors; real SDK bug is a draft with ticket_created: false & ticket_id: null
      const draftRes = await executePatrol('ops.patrol.evolve.propose', {
        cwd: dir,
        flags: {
          env: 'sandbox',
          url: mock.baseUrl,
          token: 'test-token',
          'state-dir': stateDir,
        },
      })
      expect(draftRes.ignored_user_input_errors).toHaveLength(1)
      expect(draftRes.ignored_user_input_errors[0].failure_code).toBe('UNKNOWN_COMMAND')
      expect(draftRes.ignored_user_input_errors[0].commands).toEqual(['growth opportunities'])

      expect(draftRes.sdk_bug_routes).toHaveLength(1)
      const draftRoute = draftRes.sdk_bug_routes[0]
      expect(draftRoute.failure_code).toBe('cli_wrangler_binding_mismatch')
      expect(draftRoute.proposal_ref).toMatch(/^prop-sdk-/)
      expect(draftRoute.ticket_id).toBeNull()
      expect(draftRoute.ticket_created).toBe(false)
      expect(draftRoute.status).toBe('proposed_ticket_draft')
      expect(JSON.stringify(draftRes)).not.toMatch(/TK-SDK-/)
      expect(mock.state.tickets.size).toBe(0)

      // 2b. With --create-tickets: actually persists ticket in Control Plane and returns real ticket_id + ticket_created: true
      const createdRes = await executePatrol('ops.patrol.evolve.propose', {
        cwd: dir,
        flags: {
          env: 'sandbox',
          url: mock.baseUrl,
          token: 'test-token',
          'create-tickets': true,
          'state-dir': stateDir,
        },
      })
      expect(createdRes.ignored_user_input_errors).toHaveLength(1)
      expect(createdRes.sdk_bug_routes).toHaveLength(1)
      const persistedRoute = createdRes.sdk_bug_routes[0]
      expect(persistedRoute.proposal_ref).toMatch(/^prop-sdk-/)
      expect(persistedRoute.ticket_created).toBe(true)
      expect(persistedRoute.status).toBe('ticket_created')
      expect(typeof persistedRoute.ticket_id).toBe('string')
      expect(mock.state.tickets.has(persistedRoute.ticket_id)).toBe(true)
    } finally {
      await mock.close()
    }
  })
})
