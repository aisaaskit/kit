import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentsSnapshotPayload,
  AgyDaemonInvocationAllowed,
  ControlTicket,
  DashboardHttpClient,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_WIKI_PROMPT_MAX_CHARS,
  formatRelevantWikiKnowledgeLines,
  OpportunityWikiQueryPage,
  resolveConcurrencyScopeKey,
  runDaemonTick,
  startBackgroundHeartbeatLoop,
} from '../src/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'aisaas-hb-scope-'): string {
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

interface MockControlState {
  snapshotCalls: Array<{ ts: number; body: Record<string, unknown> }>
  skillsHeartbeatCalls: Array<{ ts: number; body: Record<string, unknown> }>
  wikiQueryCalls: Array<{ ts: number; body: Record<string, unknown> }>
  tickets: Map<string, Record<string, unknown>>
}

async function startHeartbeatMockServer(opts: {
  tickets?: Array<Partial<ControlTicket> & { ticket_id: string; project_id: string; title: string }>
  snapshotDelayMs?: number
  failNextSnapshots?: number
  wikiPages?: OpportunityWikiQueryPage[]
  wikiStatus?: number
  wikiDelayMs?: number
}): Promise<{
  server: Server
  baseUrl: string
  state: MockControlState
  close: () => Promise<void>
}> {
  const now = new Date().toISOString()
  const state: MockControlState = {
    snapshotCalls: [],
    skillsHeartbeatCalls: [],
    wikiQueryCalls: [],
    tickets: new Map(),
  }
  const locks = new Map<string, { lock_key: string; lease_id: string; fencing_token: number; released: boolean }>()
  let seq = 1
  let remainingFailures = opts.failNextSnapshots ?? 0

  for (const tk of opts.tickets ?? []) {
    state.tickets.set(tk.ticket_id, {
      type: 'sdk_bug',
      env: 'production',
      description: '',
      status: 'ready',
      priority: 'P1',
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

    if (method === 'POST' && pathname === '/v1/control/agents/snapshot') {
      const b = (body ?? {}) as Record<string, unknown>
      state.snapshotCalls.push({ ts: Date.now(), body: b })
      if (opts.snapshotDelayMs && opts.snapshotDelayMs > 0) {
        await new Promise((r) => setTimeout(r, opts.snapshotDelayMs))
      }
      if (remainingFailures > 0) {
        remainingFailures -= 1
        return sendJson(res, 503, { error: 'transient_overload' })
      }
      const instances = Array.isArray(b.instances) ? b.instances : []
      const qgs = Array.isArray(b.quota_groups) ? b.quota_groups : []
      return sendJson(res, 200, {
        ok: true,
        updated_instances: instances.length,
        updated_quota_groups: qgs.length,
      })
    }
    if (method === 'POST' && pathname === '/v1/control/runners/skills-heartbeat') {
      state.skillsHeartbeatCalls.push({ ts: Date.now(), body: (body ?? {}) as Record<string, unknown> })
      return sendJson(res, 200, { ok: true })
    }
    if (method === 'POST' && pathname === '/v1/control/runs') {
      const b = (body ?? {}) as Record<string, unknown>
      return sendJson(res, 200, { ok: true, run_id: b.run_id ?? 'run-1', revision: b.revision ?? 1 })
    }
    if (method === 'GET' && pathname === '/v1/control/projects') {
      return sendJson(res, 200, { projects: [] })
    }
    if (method === 'GET' && pathname === '/v1/control/action-center') {
      return sendJson(res, 200, { items: [] })
    }
    if (method === 'GET' && pathname === '/v1/control/tickets') {
      const envFilter = parsedUrl.searchParams.get('env')
      const tickets = [...state.tickets.values()].filter((t) => !envFilter || t.env === envFilter)
      return sendJson(res, 200, { tickets })
    }
    if (method === 'POST' && pathname === '/v1/control/cluster/dispatch') {
      return sendJson(res, 404, { error: 'not_found' })
    }
    if (method === 'POST' && pathname === '/v1/control/opportunities/kb/wiki/query') {
      state.wikiQueryCalls.push({ ts: Date.now(), body: (body ?? {}) as Record<string, unknown> })
      if (opts.wikiDelayMs && opts.wikiDelayMs > 0) {
        await new Promise((r) => setTimeout(r, opts.wikiDelayMs))
      }
      if (opts.wikiStatus && opts.wikiStatus !== 200) {
        return sendJson(res, opts.wikiStatus, { error: 'wiki_unavailable' })
      }
      return sendJson(res, 200, {
        ok: true,
        query: String((body as Record<string, unknown> | undefined)?.query ?? ''),
        matched_pages: opts.wikiPages ?? [],
      })
    }

    const claimMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/claim$/)
    if (method === 'POST' && claimMatch) {
      const ticketId = decodeURIComponent(claimMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'not_found' })
      const b = (body ?? {}) as Record<string, unknown>
      const lockKey = `ticket:${ticketId}`
      const existing = locks.get(lockKey)
      if (existing && !existing.released) {
        return sendJson(res, 409, { error: 'lock_held' })
      }
      const token = (existing?.fencing_token ?? 0) + 1
      const leaseId = `lease-${seq++}`
      locks.set(lockKey, { lock_key: lockKey, lease_id: leaseId, fencing_token: token, released: false })
      tk.status = 'in_progress'
      return sendJson(res, 200, {
        lease: {
          lock_key: lockKey,
          lease_id: leaseId,
          holder_agent_id: String(b.holder_agent_id ?? 'agent'),
          holder_runner_id: String(b.holder_runner_id ?? 'runner'),
          fencing_token: token,
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        },
        ticket: tk,
      })
    }

    const contextMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/context$/)
    if (method === 'GET' && contextMatch) {
      const ticketId = decodeURIComponent(contextMatch[1]!)
      const tk = state.tickets.get(ticketId)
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
      const ticketId = decodeURIComponent(handoffMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'not_found' })
      const b = (body ?? {}) as Record<string, unknown>
      tk.thread_seq = Number(b.thread_seq ?? 1)
      return sendJson(res, 201, {
        handoff: {
          handoff_id: `ho-${seq++}`,
          ticket_id: ticketId,
          thread_seq: tk.thread_seq,
          created_at: new Date().toISOString(),
          ...b,
        },
      })
    }

    const closeMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/close$/)
    if (method === 'POST' && closeMatch) {
      const ticketId = decodeURIComponent(closeMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'not_found' })
      tk.status = 'done'
      const lock = locks.get(`ticket:${ticketId}`)
      if (lock) lock.released = true
      return sendJson(res, 200, { ok: true, ticket: tk, lease_released: true })
    }

    const patchMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)$/)
    if (method === 'PATCH' && patchMatch) {
      const ticketId = decodeURIComponent(patchMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'not_found' })
      const b = (body ?? {}) as Record<string, unknown>
      if (typeof b.status === 'string') tk.status = b.status
      return sendJson(res, 200, { ticket: tk })
    }

    if (method === 'POST' && pathname === '/v1/control/locks/release') {
      const b = (body ?? {}) as Record<string, unknown>
      const lock = locks.get(String(b.lock_key ?? ''))
      if (lock) lock.released = true
      return sendJson(res, 200, { ok: true })
    }
    if (method === 'POST' && pathname === '/v1/control/locks/renew') {
      return sendJson(res, 200, { ok: true, expires_at: new Date(Date.now() + 300_000).toISOString() })
    }
    if (method === 'POST' && pathname === '/v1/control/loop-logs/batch') {
      const b = (body ?? {}) as { entries?: Array<{ log_id?: string }> }
      return sendJson(res, 200, {
        accepted: (b.entries ?? []).map((e) => e.log_id ?? 'log'),
        duplicates: [],
      })
    }

    return sendJson(res, 404, { error: `Unhandled route ${method} ${pathname}` })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('P0-1: Independent background heartbeat loop', () => {
  it('defaults to 120s, guards overlapping beats with inFlight, survives transient errors, and stops cleanly', async () => {
    expect(DEFAULT_HEARTBEAT_INTERVAL_MS).toBe(120_000)

    const mock = await startHeartbeatMockServer({
      snapshotDelayMs: 60,
      failNextSnapshots: 1,
    })
    const errors: unknown[] = []
    const beats: Array<{ ok: boolean; skipped?: boolean }> = []
    const sampleSnapshot: AgentsSnapshotPayload = {
      runner_id: 'runner-01',
      quota_groups: [{ quota_group_id: 'qg-runner', max_parallel: 3, active_count: 0 }],
      instances: [
        {
          agent_id: 'runner-neon-high',
          runner_id: 'runner-01',
          runtime: 'workspace-cli',
          model_profile_id: 'gemini-4-neon-high',
          model_family: 'gemini',
          roles: ['coder'],
          quota_group_id: 'qg-runner',
          slots: 1,
          active_leases: 0,
          status: 'online',
          credential_ref: 'env:TEST',
          config_digest: 'test',
          last_probe_at: '2026-01-01T00:00:00.000Z',
        },
      ],
    }

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok', retryDelaysMs: [] })
      const hb = startBackgroundHeartbeatLoop({
        client,
        runnerId: 'runner-01',
        env: 'all',
        intervalMs: 25,
        getSnapshotPayload: () => sampleSnapshot,
        collectSkills: () => ({ cli_version: '0.3.25', skills: [], plugins: [] }),
        onError: (err) => errors.push(err),
        onBeat: (res) => beats.push(res),
      })

      expect(hb.isActive()).toBe(true)

      // Let several intervals fire: first fails with 503, overlapping ticks get skipped by inFlight, subsequent beat succeeds
      await new Promise((r) => setTimeout(r, 360))
      hb.stop()
      expect(hb.isActive()).toBe(false)

      // Allow any already in-flight HTTP request (snapshotDelayMs=60) started before stop() to finish
      await new Promise((r) => setTimeout(r, 120))
      const countAtStop = mock.state.snapshotCalls.length
      await new Promise((r) => setTimeout(r, 120))
      // After stop(), no further heartbeats should be dispatched (allow at most 0 new starts)
      expect(mock.state.snapshotCalls.length).toBe(countAtStop)

      expect(errors.length).toBeGreaterThanOrEqual(1)
      expect(beats.some((b) => b.skipped === true)).toBe(true)
      expect(beats.some((b) => b.ok === true && !b.skipped)).toBe(true)
      expect(mock.state.skillsHeartbeatCalls.length).toBeGreaterThanOrEqual(1)

      // Verify last_probe_at was refreshed away from stale 2026-01-01 timestamp
      const lastSnap = mock.state.snapshotCalls[mock.state.snapshotCalls.length - 1]!.body as {
        instances: Array<{ last_probe_at: string }>
      }
      expect(lastSnap.instances[0]!.last_probe_at).not.toBe('2026-01-01T00:00:00.000Z')
    } finally {
      await mock.close()
    }
  })

  it('fires background heartbeats while a long-running agy ticket is executing inside runDaemonTick and cleans up on exit', async () => {
    const tmpDir = makeTempDir()
    const mock = await startHeartbeatMockServer({
      tickets: [
        {
          ticket_id: 'TK-hb-long-1',
          project_id: '_platform',
          title: 'CLI: long running test task',
          priority: 'P1',
        },
      ],
    })

    let snapshotsAtTicketStart = 0
    let snapshotsAtTicketEnd = 0

    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => {
      snapshotsAtTicketStart = mock.state.snapshotCalls.length
      // Hold ticket execution across multiple background heartbeat intervals
      await new Promise((r) => setTimeout(r, 230))
      snapshotsAtTicketEnd = mock.state.snapshotCalls.length
      return {
        ok: true,
        verdict: 'passed' as const,
        resolution: 'fixed' as const,
        duration_ms: 230,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: inv.command,
        exit_code: 0,
        tokens_in: 100,
        tokens_out: 40,
        cost_usd: 0.001,
        summary: 'Completed long ticket while background heartbeat stayed alive.',
        verified_facts: ['heartbeat verified'],
        completed_steps: ['done'],
        dead_ends: [],
        next_actions: [],
        open_blockers: [],
        evidence_refs: [],
      }
    })

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://dtcshield.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: '_platform',
        maxItems: 1,
        maxConcurrent: 1,
        heartbeatIntervalMs: 50,
        inMemoryStore: true,
        reposRootDir: tmpDir,
        appsConfigPath: join(tmpDir, 'apps.json'),
        defaultResearchCwd: tmpDir,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.items_processed).toBe(1)
      // At least 2 background heartbeat snapshots must have fired DURING ticket execution itself
      expect(snapshotsAtTicketStart).toBeGreaterThanOrEqual(1)
      expect(snapshotsAtTicketEnd - snapshotsAtTicketStart).toBeGreaterThanOrEqual(2)

      const countAfterTick = mock.state.snapshotCalls.length
      await new Promise((r) => setTimeout(r, 140))
      // Timer must be cleaned up on tick exit — no further heartbeats
      expect(mock.state.snapshotCalls.length).toBe(countAfterTick)
    } finally {
      await mock.close()
    }
  })
})

describe('P1-3: Fine-grained _platform sub-module concurrency scope resolution', () => {
  it('keeps strict per-site mutex for non-_platform projects', () => {
    expect(
      resolveConcurrencyScopeKey({
        project_id: 'dtcshield',
        title: 'CLI: fix console plugin-game dashboard',
      }),
    ).toBe('dtcshield')
    expect(
      resolveConcurrencyScopeKey({
        project_id: 'listvaro',
        title: 'Fix credits checkout',
      }),
    ).toBe('listvaro')
    expect(
      resolveConcurrencyScopeKey({
        project_id: 'chaoschemy',
        title: 'Update game pack assets',
      }),
    ).toBe('chaoschemy')
  })

  it('maps every _platform sub-module deterministically and falls back to _platform:general', () => {
    // plugin-game (including built-in packages/cli/src/services/game)
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Fix plugin-game asset budget validator',
      }),
    ).toBe('_platform:plugin-game')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'aisaas-plugin-game: add game policy audit',
      }),
    ).toBe('_platform:plugin-game')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        summary: 'Ship new game-portal template and game pack checker',
      }),
    ).toBe('_platform:plugin-game')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        summary: 'Fix packages/cli/src/services/game/pack.ts budget enforcement',
      }),
    ).toBe('_platform:plugin-game')

    // plugin-ml (including built-in packages/cli/src/services/ml)
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Upgrade plugin-ml quantization pipeline',
      }),
    ).toBe('_platform:plugin-ml')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        summary: 'Fix aisaas-plugin-ml canary routing',
      }),
    ).toBe('_platform:plugin-ml')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        summary: 'Refactor packages/cli/src/services/ml/eval.ts golden scorer',
      }),
    ).toBe('_platform:plugin-ml')

    // wiki
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Scheduled wiki_curate refresh',
      }),
    ).toBe('_platform:wiki')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        summary: 'Run wiki eval over opportunity-kb articles',
      }),
    ).toBe('_platform:wiki')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Nightly sync',
        payload: { workflow: 'opportunity wiki sync' },
      }),
    ).toBe('_platform:wiki')

    // dashboard
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Fix aisaas-dashboard cluster status badge',
      }),
    ).toBe('_platform:dashboard')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        summary: 'Add pagination to /v1/control/tickets and /v1/console/overview',
      }),
    ).toBe('_platform:dashboard')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Console agent heartbeat timeout tuning',
      }),
    ).toBe('_platform:dashboard')

    // kit
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Fix @aisaaskit/kit SSR hydration',
      }),
    ).toBe('_platform:kit')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        summary: 'Update packages/kit AgentChat component',
      }),
    ).toBe('_platform:kit')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Fix credits ledger idempotency',
      }),
    ).toBe('_platform:kit')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Add email bounce webhook handler',
      }),
    ).toBe('_platform:kit')

    // cli (including real-world CLI ticket scaffolding credits/email!)
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: "CLI: add native 'project add credits' and 'project add email' capability scaffolds",
      }),
    ).toBe('_platform:cli')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Fix @aisaaskit/cli exit code mapping',
      }),
    ).toBe('_platform:cli')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        summary: 'Refactor packages/cli discover ranking',
      }),
    ).toBe('_platform:cli')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Improve qa smoke diagnostics',
      }),
    ).toBe('_platform:cli')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Add discover keyword clustering',
      }),
    ).toBe('_platform:cli')

    // v0.4.0+ foundation, plugin & service packages (contracts, agent, game-sdk, sandbox-runner, core, plugin-patrol, extractors, cli wrappers)
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Add schema field in @aisaaskit/contracts',
      }),
    ).toBe('_platform:contracts')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        summary: 'Refactor packages/agent tool streaming loop',
      }),
    ).toBe('_platform:agent')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Update @aisaaskit/game-sdk channel schema',
      }),
    ).toBe('_platform:game-sdk')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        summary: 'Fix services/sandbox-runner container cleanup',
      }),
    ).toBe('_platform:sandbox-runner')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Fix packages/core error serialization',
      }),
    ).toBe('_platform:core')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Fix @aisaaskit/plugin-patrol dashboard lock renewal',
      }),
    ).toBe('_platform:plugin-patrol')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        summary: 'Harden plugins/patrol protection zone rules',
      }),
    ).toBe('_platform:plugin-patrol')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Add DNS helper in @aisaaskit/extractors',
      }),
    ).toBe('_platform:extractors')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        summary: 'Fix packages/extractors PDF text fallback',
      }),
    ).toBe('_platform:extractors')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        summary: 'Update packages/aisaaskit wrapper bin shim',
      }),
    ).toBe('_platform:cli')
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Fix packages/create-aisaaskit interactive prompt',
      }),
    ).toBe('_platform:cli')

    // fallback
    expect(
      resolveConcurrencyScopeKey({
        project_id: '_platform',
        title: 'Clean up stray root documentation links',
      }),
    ).toBe('_platform:general')
  })

  it('executes disjoint _platform sub-module tickets concurrently while serializing same sub-module tickets', async () => {
    const tmpDir = makeTempDir()
    const mock = await startHeartbeatMockServer({
      tickets: [
        {
          ticket_id: 'TK-plat-cli-1',
          project_id: '_platform',
          title: 'CLI: add project add credits scaffold',
          priority: 'P0',
          created_at: '2026-12-25T01:00:00.000Z',
        },
        {
          ticket_id: 'TK-plat-cli-2',
          project_id: '_platform',
          title: 'CLI: fix discover timeout (same _platform:cli scope — must serialize)',
          priority: 'P0',
          created_at: '2026-12-25T01:01:00.000Z',
        },
        {
          ticket_id: 'TK-plat-game-1',
          project_id: '_platform',
          title: 'Fix plugin-game asset pack budget check',
          priority: 'P1',
          created_at: '2026-12-25T01:02:00.000Z',
        },
        {
          ticket_id: 'TK-plat-dash-1',
          project_id: '_platform',
          title: 'Fix aisaas-dashboard /v1/control/agents filter',
          priority: 'P1',
          created_at: '2026-12-25T01:03:00.000Z',
        },
      ],
    })

    const scopeByTicket: Record<string, string> = {
      'TK-plat-cli-1': '_platform:cli',
      'TK-plat-cli-2': '_platform:cli',
      'TK-plat-game-1': '_platform:plugin-game',
      'TK-plat-dash-1': '_platform:dashboard',
    }

    let activeGlobal = 0
    let peakGlobal = 0
    const activeByScope = new Map<string, number>()
    const peakByScope = new Map<string, number>()

    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => {
      const tkMatch = inv.prompt.match(/ticket_id:\s*(\S+)/)
      const tkId = tkMatch?.[1] ?? 'unknown'
      const scope = scopeByTicket[tkId] ?? 'unknown'

      activeGlobal += 1
      peakGlobal = Math.max(peakGlobal, activeGlobal)
      const cur = (activeByScope.get(scope) ?? 0) + 1
      activeByScope.set(scope, cur)
      peakByScope.set(scope, Math.max(peakByScope.get(scope) ?? 0, cur))

      await new Promise((r) => setTimeout(r, 90))

      activeByScope.set(scope, (activeByScope.get(scope) ?? 1) - 1)
      activeGlobal -= 1

      return {
        ok: true,
        verdict: 'passed' as const,
        resolution: 'fixed' as const,
        duration_ms: 90,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: inv.command,
        exit_code: 0,
        tokens_in: 100,
        tokens_out: 30,
        cost_usd: 0.001,
        summary: `Completed ${tkId} (${scope})`,
        verified_facts: [`${scope} done`],
        completed_steps: ['done'],
        dead_ends: [],
        next_actions: [],
        open_blockers: [],
        evidence_refs: [],
      }
    })

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://dtcshield.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: '_platform',
        maxItems: 4,
        maxConcurrent: 3,
        heartbeatIntervalMs: 0,
        inMemoryStore: true,
        reposRootDir: tmpDir,
        appsConfigPath: join(tmpDir, 'apps.json'),
        defaultResearchCwd: tmpDir,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.items_processed).toBe(4)
      expect(summary.results.every((r) => r.status === 'completed')).toBe(true)
      // All 3 disjoint _platform sub-modules ran in parallel!
      expect(peakGlobal).toBe(3)
      // Same sub-module (_platform:cli) was strictly serialized!
      expect(peakByScope.get('_platform:cli')).toBe(1)
      expect(peakByScope.get('_platform:plugin-game')).toBe(1)
      expect(peakByScope.get('_platform:dashboard')).toBe(1)
    } finally {
      await mock.close()
    }
  })
})

describe('Wiki Read-Before-Act auto-injection', () => {
  it('prioritizes pitfall > playbook > synthesis, caps at ~1200 chars, injects into agy prompt, and falls back silently on errors/timeouts', async () => {
    // 1. Unit check on prioritization + length cap
    const formatted = formatRelevantWikiKnowledgeLines([
      {
        slug: 'topic/random-note',
        page_type: 'topic',
        title: 'Generic topic',
        summary: 'Background topic note.',
        match_score: 99,
      },
      {
        slug: 'synthesis/credits-pricing',
        page_type: 'synthesis',
        title: 'Credits Pricing Synthesis',
        summary: 'Credits-first conversion outperformed subscriptions across two sites.',
        match_score: 10,
      },
      {
        slug: 'playbook/wrangler-deploy',
        page_type: 'playbook',
        title: 'Wrangler Safe Deploy Playbook',
        summary: 'Always pass --config wrangler.jsonc and verify Worker Version ID.',
        match_score: 5,
      },
      {
        slug: 'pitfall/d1-migration-drift',
        page_type: 'pitfall',
        title: 'D1 Migration Drift Pitfall',
        summary: 'Never reuse an existing migration number; check migrations/ first.',
        match_score: 2,
      },
    ])
    const sectionText = formatted.join('\n')
    expect(sectionText).toContain('RELEVANT OPPORTUNITY WIKI KNOWLEDGE (Read Before Acting):')
    expect(sectionText.length).toBeLessThanOrEqual(DEFAULT_WIKI_PROMPT_MAX_CHARS)
    const idxPitfall = sectionText.indexOf('[pitfall]')
    const idxPlaybook = sectionText.indexOf('[playbook]')
    const idxSynthesis = sectionText.indexOf('[synthesis]')
    const idxTopic = sectionText.indexOf('[topic]')
    expect(idxPitfall).toBeGreaterThan(-1)
    expect(idxPlaybook).toBeGreaterThan(idxPitfall)
    expect(idxSynthesis).toBeGreaterThan(idxPlaybook)
    expect(idxTopic).toBeGreaterThan(idxSynthesis)

    // 2. Live prompt injection via runDaemonTick
    const tmpDir = makeTempDir()
    const mock = await startHeartbeatMockServer({
      tickets: [
        {
          ticket_id: 'TK-wiki-inject-1',
          project_id: 'dtcshield',
          title: 'Fix D1 migration drift in credits worker',
          priority: 'P1',
        },
      ],
      wikiPages: [
        {
          slug: 'playbook/dtcshield-deploy',
          page_type: 'playbook',
          title: 'DTCShield Deploy',
          summary: 'Deploy worker/ with --config wrangler.jsonc.',
        },
        {
          slug: 'pitfall/credits-quota-lift',
          page_type: 'pitfall',
          title: 'Paid Quota Lift',
          summary: 'Paid upgrades must immediately lift free daily caps.',
        },
      ],
    })

    let capturedPrompt = ''
    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => {
      capturedPrompt = inv.prompt
      return {
        ok: true,
        verdict: 'passed' as const,
        resolution: 'fixed' as const,
        duration_ms: 10,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: inv.command,
        exit_code: 0,
        tokens_in: 50,
        tokens_out: 20,
        cost_usd: 0.0005,
        summary: 'Done',
        verified_facts: ['ok'],
        completed_steps: ['done'],
        dead_ends: [],
        next_actions: [],
        open_blockers: [],
        evidence_refs: [],
      }
    })

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://dtcshield.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: 'dtcshield',
        maxItems: 1,
        maxConcurrent: 1,
        heartbeatIntervalMs: 0,
        inMemoryStore: true,
        reposRootDir: tmpDir,
        appsConfigPath: join(tmpDir, 'apps.json'),
        defaultResearchCwd: tmpDir,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(mock.state.wikiQueryCalls.length).toBe(1)
      expect(String(mock.state.wikiQueryCalls[0]!.body.query)).toContain('dtcshield')
      expect(capturedPrompt).toContain('RELEVANT OPPORTUNITY WIKI KNOWLEDGE (Read Before Acting):')
      expect(capturedPrompt.indexOf('[pitfall]')).toBeLessThan(capturedPrompt.indexOf('[playbook]'))
    } finally {
      await mock.close()
    }

    // 3. Graceful silent fallback on 500 error & timeout
    const errMock = await startHeartbeatMockServer({ wikiStatus: 500 })
    const slowMock = await startHeartbeatMockServer({ wikiDelayMs: 250 })
    try {
      const errClient = new DashboardHttpClient({ baseUrl: errMock.baseUrl, token: 'tok' })
      expect(await errClient.queryOpportunityWiki({ query: 'credits', limit: 4, timeoutMs: 500 })).toEqual([])

      const slowClient = new DashboardHttpClient({ baseUrl: slowMock.baseUrl, token: 'tok' })
      expect(await slowClient.queryOpportunityWiki({ query: 'credits', limit: 4, timeoutMs: 60 })).toEqual([])
    } finally {
      await errMock.close()
      await slowMock.close()
    }
  })
})
