import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AISAAS_RUNNER_SKILL_IDS,
  collectLocalRunnerSkillsAndPlugins,
  DAEMON_USER_AGENT,
  DashboardHttpClient,
  DashboardHttpError,
  loadDashboardConfig,
  parseDaemonCliArgs,
  QaSmokeResult,
  runDaemonTick,
  UpsertControlRunPayload,
} from '../src/index.js'

interface MockControlServerState {
  requests: Array<{ method: string; url: string; headers: Record<string, string | string[] | undefined>; body: unknown }>
  snapshots: unknown[]
  actionItems: Map<string, Record<string, unknown>>
  tickets: Map<string, Record<string, unknown>>
  handoffs: Map<string, Record<string, unknown>[]>
  memories: Record<string, unknown>[]
  locks: Map<string, { lock_key: string; kind: string; lease_id: string; fencing_token: number; holder_runner_id: string; holder_agent_id: string; expires_at: string; released: boolean }>
  lockTokens: Map<string, number>
  loopLogs: Record<string, unknown>[]
  failAcquireWith500?: boolean
  failHandoffWith500?: boolean
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return undefined
  return JSON.parse(raw)
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

async function startMockDashboardServer(expectedToken = 'test-bearer-token'): Promise<{
  server: Server
  baseUrl: string
  state: MockControlServerState
  close: () => Promise<void>
}> {
  const state: MockControlServerState = {
    requests: [],
    snapshots: [],
    actionItems: new Map(),
    tickets: new Map(),
    handoffs: new Map(),
    memories: [],
    locks: new Map(),
    lockTokens: new Map(),
    loopLogs: [],
  }

  let seq = 1

  const server = createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const urlStr = req.url ?? '/'
    const parsedUrl = new URL(urlStr, 'http://127.0.0.1')
    const pathname = parsedUrl.pathname
    const body = method === 'GET' ? undefined : await readBody(req)

    state.requests.push({ method, url: urlStr, headers: req.headers, body })

    // Auth check on /v1/*
    if (pathname.startsWith('/v1/')) {
      const auth = req.headers['authorization']
      if (auth !== `Bearer ${expectedToken}`) {
        return sendJson(res, 401, { error: 'unauthorized' })
      }
    }

    if (method === 'POST' && pathname === '/v1/control/agents/snapshot') {
      const b = (body ?? {}) as { instances?: unknown[]; quota_groups?: unknown[] }
      state.snapshots.push(b)
      return sendJson(res, 200, {
        ok: true,
        updated_instances: b.instances?.length ?? 0,
        updated_quota_groups: b.quota_groups?.length ?? 0,
      })
    }

    if (method === 'POST' && pathname === '/v1/control/action-center') {
      const b = (body ?? {}) as Record<string, unknown>
      const itemId = String(b.item_id ?? `act-mock-${seq++}`)
      const now = new Date().toISOString()
      const item = {
        item_id: itemId,
        project_id: b.project_id ?? 'aisaas-demo-sandbox',
        env: b.env ?? 'sandbox',
        kind: b.kind ?? 'finding',
        title: b.title ?? 'Mock Action Item',
        summary: b.summary ?? '',
        severity: b.severity ?? 'P2',
        autonomy_level: b.autonomy_level ?? 'A2',
        status: 'open',
        dispatchable: b.dispatchable ?? true,
        ticket_id: b.ticket_id ?? null,
        source_ref: b.source_ref ?? null,
        payload: b.payload ?? {},
        created_at: now,
        updated_at: now,
      }
      state.actionItems.set(itemId, item)
      return sendJson(res, 201, item)
    }

    if (method === 'GET' && pathname === '/v1/control/action-center') {
      const dispatchable = parsedUrl.searchParams.get('dispatchable') === 'true'
      const envFilter = parsedUrl.searchParams.get('env')
      const items = [...state.actionItems.values()].filter((i) => {
        if (dispatchable && (i.status !== 'open' || !i.dispatchable)) return false
        if (envFilter && i.env !== envFilter) return false
        return true
      })
      return sendJson(res, 200, { items })
    }

    const claimMatch = pathname.match(/^\/v1\/control\/action-center\/([^/]+)\/claim$/)
    if (method === 'POST' && claimMatch) {
      const itemId = decodeURIComponent(claimMatch[1]!)
      const item = state.actionItems.get(itemId)
      if (!item) return sendJson(res, 404, { error: 'action_item_not_found' })
      const b = (body ?? {}) as { runner_id: string; run_id: string; idempotency_key: string }
      if (item.status !== 'open') {
        if (item.claim_idempotency_key === b.idempotency_key) {
          return sendJson(res, 200, { idempotent_replay: true, ticket_id: item.ticket_id, item })
        }
        return sendJson(res, 409, { error: 'action_item_already_claimed_or_not_dispatchable' })
      }
      const now = new Date().toISOString()
      const ticketId = String(item.ticket_id ?? `TK-mock-${seq++}`)
      item.status = 'dispatched'
      item.claimed_by_runner_id = b.runner_id
      item.claimed_run_id = b.run_id
      item.claim_idempotency_key = b.idempotency_key
      item.ticket_id = ticketId
      item.updated_at = now
      if (!state.tickets.has(ticketId)) {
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
      }
      return sendJson(res, 200, { idempotent_replay: false, ticket_id: ticketId, item })
    }

    if (method === 'POST' && pathname === '/v1/control/locks/acquire') {
      if (state.failAcquireWith500) {
        return sendJson(res, 503, { error: 'lock_service_unavailable' })
      }
      const b = (body ?? {}) as {
        lock_key: string
        kind: string
        holder_runner_id: string
        holder_agent_id: string
        ttl_seconds?: number
        force_takeover?: boolean
      }
      const existing = state.locks.get(b.lock_key)
      if (existing && !existing.released && !b.force_takeover) {
        return sendJson(res, 409, { error: 'lock_held', current_holder: existing })
      }
      const nextToken = (state.lockTokens.get(b.lock_key) ?? 0) + 1
      state.lockTokens.set(b.lock_key, nextToken)
      const lease = {
        lock_key: b.lock_key,
        kind: b.kind,
        lease_id: `lease-mock-${seq++}`,
        fencing_token: nextToken,
        holder_runner_id: b.holder_runner_id,
        holder_agent_id: b.holder_agent_id,
        expires_at: new Date(Date.now() + (b.ttl_seconds ?? 300) * 1000).toISOString(),
        released: false,
      }
      state.locks.set(b.lock_key, lease)
      const { released: _r, ...wireLease } = lease
      return sendJson(res, 200, wireLease)
    }

    if (method === 'POST' && pathname === '/v1/control/locks/renew') {
      const b = (body ?? {}) as { lock_key: string; fencing_token: number; ttl_seconds?: number }
      const existing = state.locks.get(b.lock_key)
      if (!existing || existing.released || existing.fencing_token !== b.fencing_token) {
        return sendJson(res, 409, { error: 'stale_fencing_token' })
      }
      existing.expires_at = new Date(Date.now() + (b.ttl_seconds ?? 300) * 1000).toISOString()
      const { released: _r, ...wireLease } = existing
      return sendJson(res, 200, wireLease)
    }

    if (method === 'POST' && pathname === '/v1/control/locks/release') {
      const b = (body ?? {}) as { lock_key: string; fencing_token: number }
      const existing = state.locks.get(b.lock_key)
      if (!existing || existing.released || existing.fencing_token !== b.fencing_token) {
        return sendJson(res, 409, { error: 'stale_or_released' })
      }
      existing.released = true
      return sendJson(res, 200, {
        ok: true,
        lock_key: existing.lock_key,
        fencing_token: existing.fencing_token,
        released_at: new Date().toISOString(),
      })
    }

    if (method === 'POST' && pathname === '/v1/control/tickets') {
      const b = (body ?? {}) as Record<string, unknown>
      const now = new Date().toISOString()
      const ticketId = String(b.ticket_id ?? `TK-mock-${seq++}`)
      const ticket = {
        ticket_id: ticketId,
        type: b.type ?? 'bug',
        project_id: b.project_id ?? 'aisaas-demo-sandbox',
        env: b.env ?? 'sandbox',
        title: b.title ?? 'Ticket',
        status: b.status ?? 'backlog',
        priority: b.priority ?? 'P2',
        thread_seq: 0,
        created_at: now,
        updated_at: now,
      }
      state.tickets.set(ticketId, ticket)
      state.handoffs.set(ticketId, [])
      return sendJson(res, 201, ticket)
    }

    const patchTicketMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)$/)
    if (method === 'PATCH' && patchTicketMatch) {
      const ticketId = decodeURIComponent(patchTicketMatch[1]!)
      const ticket = state.tickets.get(ticketId)
      if (!ticket) return sendJson(res, 404, { error: 'ticket_not_found' })
      Object.assign(ticket, body, { updated_at: new Date().toISOString() })
      return sendJson(res, 200, ticket)
    }

    const ctxMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/context$/)
    if (method === 'GET' && ctxMatch) {
      const ticketId = decodeURIComponent(ctxMatch[1]!)
      const ticket = state.tickets.get(ticketId)
      if (!ticket) return sendJson(res, 404, { error: 'ticket_not_found' })
      const hos = state.handoffs.get(ticketId) ?? []
      return sendJson(res, 200, {
        ticket,
        latest_handoff: hos.length > 0 ? hos[hos.length - 1] : null,
        threads: [],
        memories: state.memories,
      })
    }

    const hoMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/handoffs$/)
    if (method === 'POST' && hoMatch) {
      if (state.failHandoffWith500) {
        return sendJson(res, 500, { error: 'simulated_handoff_failure' })
      }
      const ticketId = decodeURIComponent(hoMatch[1]!)
      const ticket = state.tickets.get(ticketId)
      if (!ticket) return sendJson(res, 404, { error: 'ticket_not_found' })
      const ho = (body ?? {}) as Record<string, unknown>
      const currentSeq = Number(ticket.thread_seq)
      if (Number(ho.thread_seq) !== currentSeq + 1) {
        return sendJson(res, 409, {
          error: 'thread_seq_conflict',
          current_thread_seq: currentSeq,
          expected_next_seq: currentSeq + 1,
        })
      }
      ticket.thread_seq = Number(ho.thread_seq)
      ticket.updated_at = new Date().toISOString()
      const list = state.handoffs.get(ticketId) ?? []
      list.push(ho)
      state.handoffs.set(ticketId, list)
      return sendJson(res, 201, ho)
    }

    if (method === 'POST' && pathname === '/v1/control/memories') {
      const b = (body ?? {}) as Record<string, unknown>
      const mem = {
        ...b,
        memory_id: b.memory_id ?? `mem-mock-${seq++}`,
        status: b.status ?? 'active',
        created_at: new Date().toISOString(),
      }
      state.memories.push(mem)
      return sendJson(res, 201, mem)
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

    return sendJson(res, 404, { error: 'not_found' })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock server port')
  }

  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    state,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

function makePassingSmokeResult(url: string): QaSmokeResult {
  return {
    schema_version: 1,
    command_id: 'project.qa.smoke',
    run_id: 'run-smoke-mock',
    ok: true,
    status: 'completed',
    verdict: 'passed',
    duration_ms: 42,
    command: `aisaaskit project qa smoke --url ${url} --json`,
    data: {
      url: `${url}/?utm_source=qa`,
      status_code: 200,
      passed: true,
      checks: [
        { id: 'smoke.http_ok', passed: true, severity: 'error', message: 'HTTP status 200.' },
        { id: 'smoke.ssr_word_count', passed: true, severity: 'error', message: 'SSR visible word count: 304.' },
      ],
      metrics: { ssr_word_count: 304, title_length: 39 },
    },
    error: null,
  }
}

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aisaas-daemon-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('DashboardHttpClient & Autonomous Live Daemon', () => {
  it('loads config from env vars and sandbox.env file, sends User-Agent, and exercises all /v1/control/* endpoints', async () => {
    const dir = makeTempDir()
    const envFile = join(dir, 'sandbox.env')
    writeFileSync(
      envFile,
      `# comment\nDASHBOARD_SANDBOX_URL=https://sandbox.example.dev\nDASHBOARD_API_TOKEN="file-token-123"\n`,
      'utf8',
    )

    const fromFile = loadDashboardConfig({ env: {}, envFilePath: envFile })
    expect(fromFile.baseUrl).toBe('https://sandbox.example.dev')
    expect(fromFile.token).toBe('file-token-123')
    expect(fromFile.source).toBe('sandbox_env_file')

    const fromEnv = loadDashboardConfig({
      env: {
        AISAAS_DASHBOARD_URL: 'https://override.example.dev/',
        AISAAS_DASHBOARD_TOKEN: 'env-token-456',
      },
      envFilePath: envFile,
    })
    expect(fromEnv.baseUrl).toBe('https://override.example.dev')
    expect(fromEnv.token).toBe('env-token-456')
    expect(fromEnv.source).toBe('env')

    const mock = await startMockDashboardServer('secret-test-tok')
    try {
      const client = new DashboardHttpClient({
        baseUrl: mock.baseUrl,
        token: 'secret-test-tok',
      })

      // 1. pushAgentsSnapshot
      const snap = await client.pushAgentsSnapshot({
        runner_id: 'runner-1',
        quota_groups: [{ quota_group_id: 'qg-1', max_parallel: 2 }],
        instances: [
          {
            agent_id: 'ag-1',
            model_profile_id: 'det-v1',
            roles: ['inspector'],
            quota_group_id: 'qg-1',
            slots: 2,
          },
        ],
      })
      expect(snap).toEqual({ ok: true, updated_instances: 1, updated_quota_groups: 1 })

      // Verify User-Agent header on real HTTP request
      expect(DAEMON_USER_AGENT).toBe('aisaaskit-patrol-daemon/0.7.14')
      expect(mock.state.requests[0]?.headers['user-agent']).toBe(DAEMON_USER_AGENT)

      // 2. createTicket & getTicketContext
      const ticket = await client.createTicket({
        type: 'bug',
        project_id: 'aisaas-demo-sandbox',
        env: 'sandbox',
        title: 'Test ticket',
      })
      expect(ticket.ticket_id).toMatch(/^TK-mock-/)

      // 3. acquire, renew, release global lock
      const acq = await client.acquireGlobalLock({
        lock_key: `ticket:${ticket.ticket_id}`,
        kind: 'ticket_lease',
        project_id: 'aisaas-demo-sandbox',
        env: 'sandbox',
        holder_runner_id: 'runner-1',
        holder_agent_id: 'ag-1',
        ticket_id: ticket.ticket_id,
        ttl_seconds: 120,
        force_takeover: false,
      })
      expect(acq.ok).toBe(true)
      if (!acq.ok) return

      const ren = await client.renewGlobalLock({
        lock_key: acq.lease.lock_key,
        lease_id: acq.lease.lease_id,
        fencing_token: acq.lease.fencing_token,
        ttl_seconds: 180,
      })
      expect(ren.ok).toBe(true)

      // 4. submitHandoff + addDurableMemory + getTicketContext
      const ho = await client.submitHandoff(ticket.ticket_id, {
        thread_seq: 1,
        from_agent: { runner_id: 'runner-1', agent_id: 'ag-1', model_profile_id: 'det-v1' },
        git_ref: 'feat/live-daemon-runner',
        base_commit: '34f08fe',
        verified_facts: ['http 200'],
        completed_steps: ['smoke'],
        dead_ends: [],
        next_actions: ['done'],
        open_blockers: [],
        evidence_refs: ['llog-1'],
      })
      expect(ho.ok).toBe(true)

      const mem = await client.addDurableMemory({
        scope: 'project',
        project_id: 'aisaas-demo-sandbox',
        ticket_id: ticket.ticket_id,
        symptoms: ['smoke_check'],
        summary: 'Sandbox smoke passed with 304 SSR words',
        evidence_refs: ['llog-1'],
        effective_version: '0.1.0',
        independent_verified: true,
      })
      expect(mem.memory_id).toMatch(/^mem-mock-/)

      const ctx = await client.getTicketContext(ticket.ticket_id)
      expect(ctx.ticket.thread_seq).toBe(1)
      expect(ctx.latest_handoff?.thread_seq).toBe(1)
      expect(ctx.memories.length).toBe(1)

      // Anti-leak check: dashboard token inside handoff must throw
      await expect(
        client.submitHandoff(ticket.ticket_id, {
          thread_seq: 2,
          from_agent: { runner_id: 'runner-1', agent_id: 'ag-1', model_profile_id: 'det-v1' },
          git_ref: 'main',
          base_commit: '34f08fe',
          verified_facts: ['leaked secret-test-tok'],
          completed_steps: [],
          dead_ends: [],
          next_actions: [],
          open_blockers: [],
          evidence_refs: [],
        }),
      ).rejects.toThrow(/SECURITY_VIOLATION/)

      const rel = await client.releaseGlobalLock({
        lock_key: acq.lease.lock_key,
        lease_id: acq.lease.lease_id,
        fencing_token: acq.lease.fencing_token,
      })
      expect(rel.ok).toBe(true)
    } finally {
      await mock.close()
    }
  })

  it('runs a full --once autonomous tick end-to-end against mock server (steps 1–8)', async () => {
    const mock = await startMockDashboardServer('mock-tok')
    const stateDir = makeTempDir()
    const qaRunner = vi.fn(async (url: string) => makePassingSmokeResult(url))

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'mock-tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'test-runner-1',
        smokeUrl: 'https://aisaas-demo-sandbox.example-account.workers.dev',
        autonomy: 'A2',
        env: 'sandbox',
        projectId: 'aisaas-demo-sandbox',
        seedDemoItem: true,
        stateDir,
        qaRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.status).toBe('completed')
      expect(summary.agents_synced).toEqual({ updated_instances: 2, updated_quota_groups: 1 })
      expect(summary.seeded_item_id).toBeTruthy()
      expect(summary.items_processed).toBe(1)
      expect(summary.ticket_id).toMatch(/^TK-mock-/)
      expect(summary.fencing_token).toBe(1)
      expect(summary.lock_released).toBe(true)
      expect(summary.verdict).toBe('passed')
      expect(summary.handoff_thread_seq).toBe(1)

      // QA runner invoked exactly once with target URL
      expect(qaRunner).toHaveBeenCalledTimes(1)
      expect(qaRunner).toHaveBeenCalledWith('https://aisaas-demo-sandbox.example-account.workers.dev')

      // All 3 LoopLog phases emitted locally to JSONL mirror & uploaded to Dashboard
      expect(mock.state.loopLogs.map((l) => l.phase)).toEqual(['detect', 'verify', 'learn'])
      const jsonlLines = readFileSync(join(stateDir, 'loop-logs.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { log_id: string; phase: string; caused_by_log_id: string | null })
      expect(jsonlLines).toHaveLength(3)
      expect(jsonlLines[0]?.phase).toBe('detect')
      expect(jsonlLines[1]?.caused_by_log_id).toBe(jsonlLines[0]?.log_id)
      expect(jsonlLines[2]?.caused_by_log_id).toBe(jsonlLines[1]?.log_id)

      // HandoffPacket saved at thread_seq = 1 & lock released cleanly
      const savedHandoffs = mock.state.handoffs.get(summary.ticket_id!) ?? []
      expect(savedHandoffs).toHaveLength(1)
      expect(savedHandoffs[0]?.thread_seq).toBe(1)
      const lockRecord = mock.state.locks.get(`ticket:${summary.ticket_id!}`)
      expect(lockRecord?.released).toBe(true)
    } finally {
      await mock.close()
    }
  })

  it('enforces A4 permanent human stop on ALWAYS_REQUIRE_HUMAN actions (even under --autonomy A3)', async () => {
    const mock = await startMockDashboardServer('mock-tok')
    const stateDir = makeTempDir()
    const qaRunner = vi.fn(async (url: string) => makePassingSmokeResult(url))

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'mock-tok' })

      // Seed an action item that triggers an ALWAYS_REQUIRE_HUMAN guardrail
      await client.createActionItem({
        project_id: 'aisaas-demo-sandbox',
        env: 'sandbox',
        kind: 'finding',
        title: 'Refund customer billing dispute',
        severity: 'P1',
        autonomy_level: 'A3',
        dispatchable: true,
        payload: {
          triggered_a4_actions: ['production_billing_or_refund'],
          action_kind: 'production_release',
        },
      })

      const summary = await runDaemonTick({
        client,
        runnerId: 'test-runner-a4',
        smokeUrl: 'https://aisaas-demo-sandbox.example-account.workers.dev',
        autonomy: 'A3',
        env: 'sandbox',
        projectId: 'aisaas-demo-sandbox',
        seedDemoItem: false,
        stateDir,
        qaRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.status).toBe('blocked')
      expect(summary.results).toHaveLength(1)
      const itemRes = summary.results[0]!
      expect(itemRes.status).toBe('blocked')
      expect(itemRes.executed).toBe(false)
      expect(itemRes.autonomy_decision?.effective_level).toBe('A4')
      expect(itemRes.autonomy_decision?.decision).toBe('require_human')

      // NEVER executes qa.smoke and NEVER acquires global lock!
      expect(qaRunner).not.toHaveBeenCalled()
      expect(mock.state.locks.size).toBe(0)

      // Emits phase: "arbitrate" LoopLog and marks ticket blocked
      expect(mock.state.loopLogs).toHaveLength(1)
      expect(mock.state.loopLogs[0]?.phase).toBe('arbitrate')
      expect(mock.state.loopLogs[0]?.outcome).toBe('blocked')
      expect(mock.state.tickets.get(itemRes.ticket_id!)?.status).toBe('blocked')
    } finally {
      await mock.close()
    }
  })

  it('fails closed when Dashboard Control Plane is offline (never executes work)', async () => {
    const qaRunner = vi.fn(async (url: string) => makePassingSmokeResult(url))
    const failingFetch: typeof fetch = async () => {
      throw new TypeError('fetch failed: ECONNREFUSED')
    }

    const client = new DashboardHttpClient({
      baseUrl: 'http://127.0.0.1:1',
      token: 'mock-tok',
      fetchFn: failingFetch,
      retryDelaysMs: [],
    })

    const summary = await runDaemonTick({
      client,
      runnerId: 'test-runner-offline',
      smokeUrl: 'https://aisaas-demo-sandbox.example-account.workers.dev',
      autonomy: 'A2',
      env: 'sandbox',
      projectId: 'aisaas-demo-sandbox',
      inMemoryStore: true,
      qaRunner,
    })

    expect(summary.ok).toBe(false)
    expect(summary.status).toBe('offline_fail_closed')
    expect(summary.error).toContain('unreachable')
    expect(qaRunner).not.toHaveBeenCalled()

    // Also verify DashboardHttpError offline code directly
    await expect(client.listDispatchableActionItems()).rejects.toBeInstanceOf(DashboardHttpError)
  })

  it('always releases cloud global lock on error during qa.smoke or handoff submission', async () => {
    const mock = await startMockDashboardServer('mock-tok')
    const failingQaRunner = vi.fn(async () => {
      throw new Error('simulated qa.smoke crash')
    })

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'mock-tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'test-runner-err',
        smokeUrl: 'https://aisaas-demo-sandbox.example-account.workers.dev',
        autonomy: 'A2',
        env: 'sandbox',
        projectId: 'aisaas-demo-sandbox',
        seedDemoItem: true,
        inMemoryStore: true,
        qaRunner: failingQaRunner,
      })

      expect(summary.ok).toBe(false)
      expect(summary.status).toBe('error')
      expect(summary.error).toContain('simulated qa.smoke crash')
      expect(summary.fencing_token).toBe(1)
      expect(summary.lock_released).toBe(true)

      // Verify lock was actually released on the server
      const lockRecord = mock.state.locks.get(`ticket:${summary.ticket_id!}`)
      expect(lockRecord).toBeDefined()
      expect(lockRecord?.released).toBe(true)
    } finally {
      await mock.close()
    }
  })

  it('parses CLI flags cleanly and rejects invalid autonomy/interval values', () => {
    const parsed = parseDaemonCliArgs([
      '--once',
      '--seed-demo-item',
      '--smoke-url',
      'https://aisaas-demo-sandbox.example-account.workers.dev',
      '--autonomy',
      'A3',
      '--json',
    ])
    expect(parsed.mode).toBe('once')
    expect(parsed.seedDemoItem).toBe(true)
    expect(parsed.autonomy).toBe('A3')
    expect(parsed.json).toBe(true)
    expect(parsed.env).toBe('sandbox')

    const intervalParsed = parseDaemonCliArgs(['--interval', '60', '--autonomy', 'A1'])
    expect(intervalParsed.mode).toBe('interval')
    expect(intervalParsed.intervalSeconds).toBe(60)
    expect(intervalParsed.autonomy).toBe('A1')

    expect(() => parseDaemonCliArgs(['--autonomy', 'A4'])).toThrow(/Invalid --autonomy/)
    expect(() => parseDaemonCliArgs(['--interval', '0'])).toThrow(/Invalid --interval/)
  })

  it('collectLocalRunnerSkillsAndPlugins & reportRunnerSkillsHeartbeat inspect 16 skills + plugins and tolerate 404/offline', async () => {
    const fakeHome = makeTempDir()
    const agentsSkillsDir = join(fakeHome, '.agents', 'skills')
    const codexSkillsDir = join(fakeHome, '.codex', 'skills')
    const agySkillsDir = join(fakeHome, '.gemini', 'config', 'skills')
    const fakeCliPkg = join(fakeHome, 'cli', 'package.json')
    const fakePluginRoot = join(fakeHome, 'plugins')

    mkdirSync(join(fakeHome, 'cli'), { recursive: true })
    writeFileSync(fakeCliPkg, JSON.stringify({ name: '@aisaaskit/cli', version: '0.2.3' }), 'utf8')

    mkdirSync(join(fakePluginRoot, 'ml'), { recursive: true })
    writeFileSync(
      join(fakePluginRoot, 'ml', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/plugin-ml', version: '0.1.5' }),
      'utf8',
    )

    // Populate 12 skills synced across .agents & .codex, 1 skill drifted in .codex (plus references/*.md drift test)
    for (let idx = 0; idx < AISAAS_RUNNER_SKILL_IDS.length; idx++) {
      const id = AISAAS_RUNNER_SKILL_IDS[idx]!
      const primaryDir = join(agentsSkillsDir, id)
      const codexDir = join(codexSkillsDir, id)
      const agyDir = join(agySkillsDir, id)
      mkdirSync(join(primaryDir, 'references'), { recursive: true })
      mkdirSync(join(codexDir, 'references'), { recursive: true })
      mkdirSync(join(agyDir, 'references'), { recursive: true })
      const md = `---\nname: ${id}\nversion: 1.${idx}.0\ndescription: Skill ${id}\n---\n# ${id}\n`
      writeFileSync(join(primaryDir, 'SKILL.md'), md, 'utf8')
      writeFileSync(join(codexDir, 'SKILL.md'), md, 'utf8')
      writeFileSync(join(agyDir, 'SKILL.md'), md, 'utf8')
      writeFileSync(join(primaryDir, 'references', 'guide.md'), `# Guide ${id}\n`, 'utf8')
      writeFileSync(join(agyDir, 'references', 'guide.md'), `# Guide ${id}\n`, 'utf8')
      writeFileSync(
        join(codexDir, 'references', 'guide.md'),
        idx === 0 ? `# Guide ${id}\nDrifted ref edit\n` : `# Guide ${id}\n`,
        'utf8',
      )
    }

    const collected = collectLocalRunnerSkillsAndPlugins({
      homeDir: fakeHome,
      skillsRoots: [agentsSkillsDir],
      cliPackageJsonPath: fakeCliPkg,
      pluginRoots: [fakePluginRoot],
    })

    expect(collected.cli_version).toBe('0.2.3')
    expect(collected.plugins['@aisaaskit/plugin-ml']).toBe('0.1.5')
    expect(collected.plugins['@aisaaskit/plugin-patrol']).toBe('0.7.14')
    expect(collected.skills[1]?.agents_synced).toContain('antigravity')

    // Standalone install layout: root package.json takes precedence over a stale nested manifest
    const standalonePatrolDir = join(fakeHome, 'standalone-patrol')
    mkdirSync(join(standalonePatrolDir, 'plugins', 'patrol'), { recursive: true })
    writeFileSync(
      join(standalonePatrolDir, 'package.json'),
      JSON.stringify({ name: '@aisaaskit/plugin-patrol', version: '0.4.0' }),
      'utf8',
    )
    writeFileSync(
      join(standalonePatrolDir, 'plugins', 'patrol', 'plugin.json'),
      JSON.stringify({ plugin_id: 'patrol-loop', service: 'patrol', version: '2.0.1' }),
      'utf8',
    )
    const standaloneCollected = collectLocalRunnerSkillsAndPlugins({
      homeDir: fakeHome,
      skillsRoots: [agentsSkillsDir],
      cliPackageJsonPath: fakeCliPkg,
      pluginRoots: [standalonePatrolDir, join(standalonePatrolDir, 'plugins')],
    })
    expect(standaloneCollected.plugins['@aisaaskit/plugin-patrol']).toBe('0.4.0')

    // Standalone non-/usr npm global install (`aisaaskit/bin.js` + sibling `@aisaaskit/plugin-{game,ml}`)
    const customNpmHome = makeTempDir()
    const npmPrefixLib = join(customNpmHome, 'custom-prefix', 'lib', 'node_modules')
    const metaBinPath = join(npmPrefixLib, 'aisaaskit', 'bin.js')
    mkdirSync(join(npmPrefixLib, 'aisaaskit', 'node_modules', '@aisaaskit', 'cli'), {
      recursive: true,
    })
    mkdirSync(join(npmPrefixLib, '@aisaaskit', 'plugin-game'), { recursive: true })
    mkdirSync(join(npmPrefixLib, '@aisaaskit', 'plugin-ml'), { recursive: true })
    mkdirSync(join(customNpmHome, '.local', 'bin'), { recursive: true })
    writeFileSync(metaBinPath, '#!/usr/bin/env node\n', 'utf8')
    writeFileSync(
      join(npmPrefixLib, 'aisaaskit', 'package.json'),
      JSON.stringify({ name: 'aisaaskit', version: '0.4.9' }),
      'utf8',
    )
    writeFileSync(
      join(npmPrefixLib, 'aisaaskit', 'node_modules', '@aisaaskit', 'cli', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/cli', version: '0.4.9' }),
      'utf8',
    )
    writeFileSync(
      join(npmPrefixLib, '@aisaaskit', 'plugin-game', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/plugin-game', version: '0.4.8' }),
      'utf8',
    )
    writeFileSync(
      join(npmPrefixLib, '@aisaaskit', 'plugin-ml', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/plugin-ml', version: '0.4.7' }),
      'utf8',
    )
    symlinkSync(metaBinPath, join(customNpmHome, '.local', 'bin', 'aisaaskit'))

    const npmGlobalCollected = collectLocalRunnerSkillsAndPlugins({
      homeDir: customNpmHome,
      skillsRoots: [agentsSkillsDir],
    })
    expect(npmGlobalCollected.cli_version).toBe('0.4.9')
    expect(npmGlobalCollected.plugins['@aisaaskit/plugin-game']).toBe('0.4.8')
    expect(npmGlobalCollected.plugins['@aisaaskit/plugin-ml']).toBe('0.4.7')

    // Standalone pnpm store layout (`node_modules/.pnpm/.../node_modules/@aisaaskit/cli` walks up past `.pnpm`)
    const pnpmHome = makeTempDir()
    const pnpmNm = join(pnpmHome, 'pnpm-global', 'node_modules')
    const pnpmCliDir = join(
      pnpmNm,
      '.pnpm',
      '@aisaaskit+cli@0.4.6',
      'node_modules',
      '@aisaaskit',
      'cli',
    )
    mkdirSync(pnpmCliDir, { recursive: true })
    mkdirSync(join(pnpmNm, '@aisaaskit', 'plugin-game'), { recursive: true })
    mkdirSync(join(pnpmNm, '@aisaaskit', 'plugin-ml'), { recursive: true })
    writeFileSync(
      join(pnpmCliDir, 'package.json'),
      JSON.stringify({ name: '@aisaaskit/cli', version: '0.4.6' }),
      'utf8',
    )
    writeFileSync(
      join(pnpmNm, '@aisaaskit', 'plugin-game', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/plugin-game', version: '0.4.6' }),
      'utf8',
    )
    writeFileSync(
      join(pnpmNm, '@aisaaskit', 'plugin-ml', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/plugin-ml', version: '0.4.6' }),
      'utf8',
    )
    const pnpmCollected = collectLocalRunnerSkillsAndPlugins({
      homeDir: pnpmHome,
      skillsRoots: [agentsSkillsDir],
      cliPackageJsonPath: join(pnpmCliDir, 'package.json'),
    })
    expect(pnpmCollected.cli_version).toBe('0.4.6')
    expect(pnpmCollected.plugins['@aisaaskit/plugin-game']).toBe('0.4.6')
    expect(pnpmCollected.plugins['@aisaaskit/plugin-ml']).toBe('0.4.6')
    expect(collected.skills).toHaveLength(14)
    expect(collected.skills[0]).toMatchObject({
      id: AISAAS_RUNNER_SKILL_IDS[0],
      version: '1.0.0',
      installed: true,
      drift: true,
    })
    expect(collected.skills[0]?.digest).toMatch(/^sha256:[0-9a-f]{16}$/)
    expect(collected.skills[1]?.agents_synced).toEqual(expect.arrayContaining(['agents', 'codex']))
    expect(collected.skills[1]?.drift).toBe(false)

    // 1. Old mock server without /v1/control/runners/skills-heartbeat -> 404 non-fatal
    const oldMock = await startMockDashboardServer('tok-404')
    try {
      const oldClient = new DashboardHttpClient({ baseUrl: oldMock.baseUrl, token: 'tok-404' })
      const res404 = await oldClient.reportRunnerSkillsHeartbeat({
        runner_id: 'runner-old',
        host: 'mac-mini',
        cli_version: collected.cli_version,
        daemon_env: 'sandbox',
        skills: collected.skills,
        plugins: collected.plugins,
      })
      expect(res404).toMatchObject({ ok: false, skipped: true, status: 404 })
    } finally {
      await oldMock.close()
    }

    // 2. Offline server -> non-fatal skipped
    const offlineClient = new DashboardHttpClient({
      baseUrl: 'http://127.0.0.1:1',
      token: 'tok-off',
      fetchFn: async () => {
        throw new TypeError('fetch failed')
      },
      retryDelaysMs: [],
    })
    const resOffline = await offlineClient.reportRunnerSkillsHeartbeat({
      runner_id: 'runner-off',
      host: 'mac-mini',
      cli_version: collected.cli_version,
      daemon_env: 'sandbox',
      skills: collected.skills,
      plugins: collected.plugins,
    })
    expect(resOffline.ok).toBe(false)
    if (!resOffline.ok) {
      expect(resOffline.skipped).toBe(true)
    }
  })

  it('pushes real-time POST /v1/control/runs (rev 1 -> 2), handles 409 run conflicts, and honors A4 approval_status === approved vs unapproved block', async () => {
    const receivedRuns: UpsertControlRunPayload[] = []
    const receivedSkillHeartbeats: Record<string, unknown>[] = []
    const runRevisions = new Map<string, { revision: number; terminal: boolean }>()
    const actionItems = new Map<string, Record<string, unknown>>()
    const tickets = new Map<string, Record<string, unknown>>()
    const handoffs = new Map<string, Record<string, unknown>[]>()
    const loopLogs: Record<string, unknown>[] = []
    let seq = 1

    actionItems.set('act-a4-unapproved', {
      item_id: 'act-a4-unapproved',
      project_id: 'aisaas-demo-sandbox',
      env: 'sandbox',
      kind: 'finding',
      title: 'Unapproved A4 billing refund',
      summary: 'Requires human sign-off',
      severity: 'P1',
      autonomy_level: 'A4',
      status: 'open',
      dispatchable: true,
      approval_status: 'pending',
      approved_by: null,
      payload: {
        triggered_a4_actions: ['production_billing_or_refund'],
        action_kind: 'production_release',
      },
    })

    actionItems.set('act-a4-approved', {
      item_id: 'act-a4-approved',
      project_id: 'aisaas-demo-sandbox',
      env: 'sandbox',
      kind: 'finding',
      title: 'Human-approved A4 production smoke check',
      summary: 'Approved on Dashboard by operator',
      severity: 'P1',
      autonomy_level: 'A4',
      status: 'open',
      dispatchable: true,
      approval_status: 'approved',
      approved_by: 'alice@example.test',
      approved_at: '2026-12-20T10:00:00.000Z',
      payload: {
        triggered_a4_actions: ['skill_lock_promotion'],
        action_kind: 'production_release',
      },
    })

    const server = createServer(async (req, res) => {
      const method = (req.method ?? 'GET').toUpperCase()
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = parsedUrl.pathname
      const body = method === 'GET' ? undefined : await readBody(req)

      if (method === 'POST' && pathname === '/v1/control/agents/snapshot') {
        return sendJson(res, 200, { ok: true, updated_instances: 2, updated_quota_groups: 1 })
      }
      if (method === 'POST' && pathname === '/v1/control/runners/skills-heartbeat') {
        receivedSkillHeartbeats.push(body as Record<string, unknown>)
        return sendJson(res, 200, { ok: true })
      }
      if (method === 'POST' && pathname === '/v1/control/runs') {
        const b = body as UpsertControlRunPayload
        const prev = runRevisions.get(b.run_id)
        if (prev?.terminal || (prev && b.revision <= prev.revision)) {
          return sendJson(res, 409, {
            error: prev?.terminal ? 'terminal_state_immutable' : 'stale_revision',
            current_revision: prev?.revision,
          })
        }
        const isTerminal = ['completed', 'failed', 'canceled'].includes(b.status)
        runRevisions.set(b.run_id, { revision: b.revision, terminal: isTerminal })
        receivedRuns.push(b)
        return sendJson(res, 200, { ok: true, run_id: b.run_id, revision: b.revision })
      }
      if (method === 'GET' && pathname === '/v1/control/action-center') {
        const items = [...actionItems.values()].filter((i) => i.status === 'open' && i.dispatchable)
        return sendJson(res, 200, { items })
      }
      const claimMatch = pathname.match(/^\/v1\/control\/action-center\/([^/]+)\/claim$/)
      if (method === 'POST' && claimMatch) {
        const item = actionItems.get(decodeURIComponent(claimMatch[1]!))
        if (!item) return sendJson(res, 404, { error: 'not_found' })
        const ticketId = `TK-a4-${seq++}`
        const now = new Date().toISOString()
        item.status = 'dispatched'
        item.ticket_id = ticketId
        tickets.set(ticketId, {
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
        handoffs.set(ticketId, [])
        return sendJson(res, 200, { idempotent_replay: false, ticket_id: ticketId, item })
      }
      if (method === 'POST' && pathname === '/v1/control/locks/acquire') {
        const b = body as { lock_key: string; kind: string; holder_runner_id: string; holder_agent_id: string }
        const tok = seq++
        return sendJson(res, 200, {
          lock_key: b.lock_key,
          kind: b.kind,
          lease_id: `lease-${tok}`,
          fencing_token: tok,
          holder_runner_id: b.holder_runner_id,
          holder_agent_id: b.holder_agent_id,
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        })
      }
      if (method === 'POST' && pathname === '/v1/control/locks/release') {
        const b = body as { lock_key: string; fencing_token: number }
        return sendJson(res, 200, { ok: true, lock_key: b.lock_key, fencing_token: b.fencing_token })
      }
      if (method === 'POST' && pathname === '/v1/control/loop-logs/batch') {
        const b = body as { logs?: Array<Record<string, unknown>> }
        const accepted: string[] = []
        for (const l of b.logs ?? []) {
          loopLogs.push(l)
          accepted.push(String(l.log_id))
        }
        return sendJson(res, 200, { accepted, duplicates: [] })
      }
      const patchTicket = pathname.match(/^\/v1\/control\/tickets\/([^/]+)$/)
      if (method === 'PATCH' && patchTicket) {
        const t = tickets.get(decodeURIComponent(patchTicket[1]!))
        if (!t) return sendJson(res, 404, { error: 'not_found' })
        Object.assign(t, body)
        return sendJson(res, 200, t)
      }
      const ctxMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/context$/)
      if (method === 'GET' && ctxMatch) {
        const t = tickets.get(decodeURIComponent(ctxMatch[1]!))
        if (!t) return sendJson(res, 404, { error: 'not_found' })
        return sendJson(res, 200, { ticket: t, latest_handoff: null, threads: [], memories: [] })
      }
      const hoMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/handoffs$/)
      if (method === 'POST' && hoMatch) {
        const tid = decodeURIComponent(hoMatch[1]!)
        const t = tickets.get(tid)
        if (!t) return sendJson(res, 404, { error: 'not_found' })
        const ho = body as Record<string, unknown>
        t.thread_seq = Number(ho.thread_seq)
        handoffs.get(tid)?.push(ho)
        return sendJson(res, 201, ho)
      }
      return sendJson(res, 404, { error: 'not_found' })
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('bind failed')
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const client = new DashboardHttpClient({ baseUrl, token: 'tok' })
      const qaRunner = vi.fn(async (url: string) => makePassingSmokeResult(url))

      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-transparent',
        smokeUrl: 'https://aisaas-demo-sandbox.example-account.workers.dev',
        autonomy: 'A2',
        env: 'sandbox',
        projectId: 'aisaas-demo-sandbox',
        maxItems: 2,
        inMemoryStore: true,
        qaRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.items_processed).toBe(2)

      // 1. Runner skills heartbeat sent during Step 1
      expect(receivedSkillHeartbeats).toHaveLength(1)
      expect(receivedSkillHeartbeats[0]?.runner_id).toBe('runner-transparent')
      expect(Array.isArray(receivedSkillHeartbeats[0]?.skills)).toBe(true)
      expect((receivedSkillHeartbeats[0]?.skills as unknown[]).length).toBe(14)

      // 2. Unapproved A4 item is permanently blocked
      const unapprovedRes = summary.results.find((r) => r.item_id === 'act-a4-unapproved')!
      expect(unapprovedRes.status).toBe('blocked')
      expect(unapprovedRes.executed).toBe(false)

      // 3. Approved A4 item executes cleanly and records approved_by in run metadata + LoopLog artifact_refs
      const approvedRes = summary.results.find((r) => r.item_id === 'act-a4-approved')!
      expect(approvedRes.status).toBe('completed')
      expect(approvedRes.executed).toBe(true)
      expect(qaRunner).toHaveBeenCalledTimes(1)

      const approvedRuns = receivedRuns.filter((r) => r.run_id === approvedRes.run_id)
      expect(approvedRuns).toHaveLength(2)
      expect(approvedRuns[0]?.status).toBe('running')
      expect(approvedRuns[0]?.revision).toBe(1)
      expect(approvedRuns[1]?.status).toBe('completed')
      expect(approvedRuns[1]?.revision).toBe(2)
      expect(approvedRuns[1]?.verdict).toBe('passed')
      expect(approvedRuns[1]?.metadata?.approved_by).toBe('alice@example.test')
      expect(approvedRuns[1]?.tasks?.[0]?.status).toBe('succeeded')
      expect(approvedRuns[1]?.attempts?.[0]?.status).toBe('succeeded')
      expect(approvedRuns[1]?.attempts?.[0]?.fencing_token).toBeGreaterThan(0)
      expect((approvedRuns[1]?.state_events ?? []).length).toBeGreaterThanOrEqual(4)

      const unapprovedRuns = receivedRuns.filter((r) => r.run_id === unapprovedRes.run_id)
      expect(unapprovedRuns).toHaveLength(2)
      expect(unapprovedRuns[0]?.status).toBe('running')
      expect(unapprovedRuns[0]?.revision).toBe(1)
      expect(unapprovedRuns[1]?.status).toBe('blocked')
      expect(unapprovedRuns[1]?.revision).toBe(2)

      // Verify approved_by in LoopLog artifact_refs for the approved A4 run
      const approvedLoopLogs = loopLogs.filter((l) => l.run_id === approvedRes.run_id)
      expect(approvedLoopLogs).toHaveLength(3)
      for (const l of approvedLoopLogs) {
        expect(l.artifact_refs).toEqual(
          expect.arrayContaining(['approval_status:approved', 'approved_by:alice@example.test']),
        )
      }

      // 4. Direct 409 stale_revision / terminal_state_immutable conflict returns { ok: false, conflict: true }
      const conflictRes = await client.upsertRun({
        run_id: approvedRes.run_id!,
        project_id: 'aisaas-demo-sandbox',
        env: 'sandbox',
        workflow_id: 'wf-app-walkthrough-triage',
        status: 'running',
        revision: 2,
      })
      expect(conflictRes).toMatchObject({ ok: false, conflict: true })
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
    }
  })
})
