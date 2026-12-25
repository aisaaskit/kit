import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgyDaemonInvocationAllowed,
  AgyExecutorRunner,
  buildAgyDaemonInvocation,
  ClusterCategoryConfig,
  ClusterDispatchResult,
  ControlActionItem,
  ControlTicket,
  DashboardHttpClient,
  DEFAULT_AGY_PRINT_TIMEOUT,
  DEFAULT_SMOKE_URL,
  parseDaemonCliArgs,
  resolveLocalSkillMdPath,
  runDaemonTick,
  withLeaseRenewal,
} from '../index.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'aisaas-p0-p2-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const origAisaasHomeDir = process.env.AISAAS_HOME_DIR

afterEach(() => {
  if (origAisaasHomeDir === undefined) {
    delete process.env.AISAAS_HOME_DIR
  } else {
    process.env.AISAAS_HOME_DIR = origAisaasHomeDir
  }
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

interface MockState {
  actionCenterQueries: Array<string | null>
  ticketQueries: Array<string | null>
  lockAcquireCalls: Array<Record<string, unknown>>
  lockRenewCalls: Array<Record<string, unknown>>
  lockReleaseCalls: Array<Record<string, unknown>>
  ticketClaimCalls: Array<{ ticket_id: string; body: Record<string, unknown> }>
  ticketPatchCalls: Array<{ ticket_id: string; body: Record<string, unknown> }>
  ticketCloseCalls: Array<{ ticket_id: string; body: Record<string, unknown> }>
  clusterDispatchCalls: Array<Record<string, unknown>>
  clusterDispatchUpdates: Array<{ dispatch_id: string; body: Record<string, unknown> }>
  tickets: Map<string, Record<string, unknown>>
  actionItems: Map<string, Record<string, unknown>>
  handoffs: Map<string, Record<string, unknown>[]>
  threads: Map<string, Record<string, unknown>[]>
  memories: Map<string, Record<string, unknown>[]>
}

async function startClusterMockServer(opts: {
  actionItems?: ControlActionItem[]
  tickets?: Array<Partial<ControlTicket> & { ticket_id: string; project_id: string; title: string }>
  duplicateActionItemAcrossEnvs?: ControlActionItem
  duplicateTicketAcrossEnvs?: Partial<ControlTicket> & {
    ticket_id: string
    project_id: string
    title: string
  }
  clusterDispatches?: Record<string, ClusterDispatchResult | Record<string, unknown>>
}): Promise<{
  server: Server
  baseUrl: string
  state: MockState
  close: () => Promise<void>
}> {
  const now = new Date().toISOString()
  const state: MockState = {
    actionCenterQueries: [],
    ticketQueries: [],
    lockAcquireCalls: [],
    lockRenewCalls: [],
    lockReleaseCalls: [],
    ticketClaimCalls: [],
    ticketPatchCalls: [],
    ticketCloseCalls: [],
    clusterDispatchCalls: [],
    clusterDispatchUpdates: [],
    tickets: new Map(),
    actionItems: new Map(),
    handoffs: new Map(),
    threads: new Map(),
    memories: new Map(),
  }

  for (const item of opts.actionItems ?? []) {
    state.actionItems.set(item.item_id, { ...item })
  }
  for (const tk of opts.tickets ?? []) {
    state.tickets.set(tk.ticket_id, {
      type: 'bug',
      env: 'sandbox',
      description: '',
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
    state.handoffs.set(tk.ticket_id, [])
  }

  const locks = new Map<string, { lock_key: string; lease_id: string; fencing_token: number; released: boolean }>()
  let seq = 1

  const server = createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname
    const body = method === 'GET' ? undefined : await readBody(req)

    if (method === 'POST' && pathname === '/v1/control/agents/snapshot') {
      const b = (body ?? {}) as { instances?: unknown[]; quota_groups?: unknown[] }
      return sendJson(res, 200, {
        ok: true,
        updated_instances: b.instances?.length ?? 0,
        updated_quota_groups: b.quota_groups?.length ?? 0,
      })
    }

    if (method === 'POST' && pathname === '/v1/control/runners/skills-heartbeat') {
      return sendJson(res, 200, { ok: true })
    }

    if (method === 'POST' && pathname === '/v1/control/runs') {
      const b = (body ?? {}) as { run_id?: string; revision?: number }
      return sendJson(res, 200, { ok: true, run_id: b.run_id ?? 'run-1', revision: b.revision ?? 1 })
    }

    if (method === 'GET' && pathname === '/v1/control/projects') {
      return sendJson(res, 200, { projects: [] })
    }

    if (method === 'GET' && pathname === '/v1/control/action-center') {
      const envFilter = parsedUrl.searchParams.get('env')
      state.actionCenterQueries.push(envFilter)
      const items = [...state.actionItems.values()].filter(
        (i) => i.status === 'open' && i.dispatchable && (!envFilter || i.env === envFilter),
      )
      if (opts.duplicateActionItemAcrossEnvs) {
        const dup = state.actionItems.get(opts.duplicateActionItemAcrossEnvs.item_id)
        if (dup && dup.status === 'open' && !items.some((x) => x.item_id === dup.item_id)) {
          items.push(dup)
        }
      }
      return sendJson(res, 200, { items })
    }

    const acClaimMatch = pathname.match(/^\/v1\/control\/action-center\/([^/]+)\/claim$/)
    if (method === 'POST' && acClaimMatch) {
      const itemId = decodeURIComponent(acClaimMatch[1]!)
      const item = state.actionItems.get(itemId)
      if (!item) return sendJson(res, 404, { error: 'not_found' })
      const ticketId = String(item.ticket_id ?? `TK-ac-${itemId}`)
      item.status = 'dispatched'
      item.ticket_id = ticketId
      if (!state.tickets.has(ticketId)) {
        state.tickets.set(ticketId, {
          ticket_id: ticketId,
          type: 'bug',
          project_id: item.project_id,
          env: item.env,
          title: item.title,
          description: item.summary ?? '',
          status: 'ready',
          priority: item.severity ?? 'P2',
          symptoms: [],
          thread_seq: 0,
          action_item_id: itemId,
          created_at: now,
          updated_at: now,
        })
        state.handoffs.set(ticketId, [])
      }
      return sendJson(res, 200, { idempotent_replay: false, ticket_id: ticketId, item })
    }

    if (method === 'GET' && pathname === '/v1/control/tickets') {
      const envFilter = parsedUrl.searchParams.get('env')
      state.ticketQueries.push(envFilter)
      const tickets = [...state.tickets.values()].filter((t) => !envFilter || t.env === envFilter)
      if (opts.duplicateTicketAcrossEnvs) {
        const dup = state.tickets.get(opts.duplicateTicketAcrossEnvs.ticket_id)
        if (dup && !tickets.some((x) => x.ticket_id === dup.ticket_id)) {
          tickets.push(dup)
        }
      }
      return sendJson(res, 200, { tickets })
    }

    if (method === 'POST' && pathname === '/v1/control/cluster/dispatch') {
      if (!opts.clusterDispatches) {
        return sendJson(res, 404, { error: 'not_found' })
      }
      const b = (body ?? {}) as Record<string, unknown>
      state.clusterDispatchCalls.push(b)
      const ticketId = String(b.ticket_id ?? '')
      const matched = opts.clusterDispatches[ticketId]
      if (!matched) {
        return sendJson(res, 404, { error: 'dispatch_not_configured' })
      }
      return sendJson(res, 200, matched)
    }

    const clusterPatchMatch = pathname.match(/^\/v1\/control\/cluster\/dispatches\/([^/]+)$/)
    if (method === 'PATCH' && clusterPatchMatch) {
      const dispatchId = decodeURIComponent(clusterPatchMatch[1]!)
      const b = (body ?? {}) as Record<string, unknown>
      state.clusterDispatchUpdates.push({ dispatch_id: dispatchId, body: b })
      return sendJson(res, 200, { ok: true, dispatch_id: dispatchId, ...b })
    }

    const ticketClaimMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/claim$/)
    if (method === 'POST' && ticketClaimMatch) {
      const ticketId = decodeURIComponent(ticketClaimMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'ticket_not_found' })
      const b = (body ?? {}) as Record<string, unknown>
      state.ticketClaimCalls.push({ ticket_id: ticketId, body: b })
      const lockKey = `ticket:${ticketId}`
      const existing = locks.get(lockKey)
      if (existing && !existing.released) {
        return sendJson(res, 409, { error: 'lock_held', current_holder: existing })
      }
      const token = (existing?.fencing_token ?? 0) + 1
      const leaseId = `lease-tk-${seq++}`
      locks.set(lockKey, { lock_key: lockKey, lease_id: leaseId, fencing_token: token, released: false })
      tk.status = 'in_progress'
      return sendJson(res, 200, {
        lease: {
          lock_key: lockKey,
          lease_id: leaseId,
          holder_agent_id: String(b.holder_agent_id ?? b.agent_id ?? 'agent'),
          holder_runner_id: String(b.holder_runner_id ?? b.runner_id ?? 'runner'),
          fencing_token: token,
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        },
        ticket: tk,
      })
    }

    const ticketCloseMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/close$/)
    if (method === 'POST' && ticketCloseMatch) {
      const ticketId = decodeURIComponent(ticketCloseMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'ticket_not_found' })
      state.ticketCloseCalls.push({ ticket_id: ticketId, body: (body ?? {}) as Record<string, unknown> })
      tk.status = 'done'
      const lock = locks.get(`ticket:${ticketId}`)
      let leaseReleased = false
      if (lock && !lock.released) {
        lock.released = true
        leaseReleased = true
      }
      return sendJson(res, 200, { ...tk, note_persisted: true, lease_released: leaseReleased })
    }

    const ticketPatchMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)$/)
    if (method === 'PATCH' && ticketPatchMatch) {
      const ticketId = decodeURIComponent(ticketPatchMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'ticket_not_found' })
      const b = (body ?? {}) as Record<string, unknown>
      state.ticketPatchCalls.push({ ticket_id: ticketId, body: b })
      if (b.status) tk.status = b.status
      return sendJson(res, 200, tk)
    }

    const ticketCtxMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/context$/)
    if (method === 'GET' && ticketCtxMatch) {
      const ticketId = decodeURIComponent(ticketCtxMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'ticket_not_found' })
      const hos = state.handoffs.get(ticketId) ?? []
      return sendJson(res, 200, {
        ticket: tk,
        latest_handoff: hos.length > 0 ? hos[hos.length - 1] : null,
        threads: state.threads.get(ticketId) ?? [],
        memories: state.memories.get(ticketId) ?? [],
      })
    }

    const ticketHandoffMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/handoffs$/)
    if (method === 'POST' && ticketHandoffMatch) {
      const ticketId = decodeURIComponent(ticketHandoffMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'ticket_not_found' })
      const ho = (body ?? {}) as Record<string, unknown>
      tk.thread_seq = Number(ho.thread_seq)
      const list = state.handoffs.get(ticketId) ?? []
      list.push(ho)
      state.handoffs.set(ticketId, list)
      return sendJson(res, 201, ho)
    }

    if (method === 'POST' && pathname === '/v1/control/locks/acquire') {
      const b = (body ?? {}) as Record<string, unknown>
      state.lockAcquireCalls.push(b)
      const lockKey = String(b.lock_key)
      const existing = locks.get(lockKey)
      if (existing && !existing.released) {
        return sendJson(res, 409, { error: 'lock_held', current_holder: existing })
      }
      const token = (existing?.fencing_token ?? 0) + 1
      const leaseId = `lease-${seq++}`
      locks.set(lockKey, { lock_key: lockKey, lease_id: leaseId, fencing_token: token, released: false })
      return sendJson(res, 200, {
        lock_key: lockKey,
        kind: String(b.kind ?? 'ticket_lease'),
        lease_id: leaseId,
        fencing_token: token,
        holder_runner_id: String(b.holder_runner_id ?? 'runner'),
        holder_agent_id: String(b.holder_agent_id ?? 'agent'),
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      })
    }

    if (method === 'POST' && pathname === '/v1/control/locks/renew') {
      const b = (body ?? {}) as Record<string, unknown>
      state.lockRenewCalls.push(b)
      const existing = locks.get(String(b.lock_key))
      if (!existing || existing.released) return sendJson(res, 409, { error: 'stale_or_released' })
      return sendJson(res, 200, {
        lock_key: existing.lock_key,
        kind: 'ticket_lease',
        lease_id: existing.lease_id,
        fencing_token: existing.fencing_token,
        holder_runner_id: 'runner',
        holder_agent_id: 'agent',
        expires_at: new Date(Date.now() + Number(b.ttl_seconds ?? 300) * 1000).toISOString(),
      })
    }

    if (method === 'POST' && pathname === '/v1/control/locks/release') {
      const b = (body ?? {}) as { lock_key: string }
      state.lockReleaseCalls.push(b as unknown as Record<string, unknown>)
      const existing = locks.get(b.lock_key)
      if (!existing || existing.released) return sendJson(res, 409, { error: 'stale_or_released' })
      existing.released = true
      return sendJson(res, 200, { ok: true, lock_key: existing.lock_key, fencing_token: existing.fencing_token })
    }

    if (method === 'POST' && pathname === '/v1/control/loop-logs/batch') {
      const b = (body ?? {}) as { logs?: Array<{ log_id: string }> }
      return sendJson(res, 200, {
        accepted: (b.logs ?? []).map((l) => l.log_id),
        duplicates: [],
      })
    }

    return sendJson(res, 404, { error: 'unhandled_route', pathname })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    state,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

describe('P0 #3, P1 #6a/6b, P2 #8 daemon hardening', () => {
  it('P1 #6b: parses --env all (while keeping sandbox default) and polls production + sandbox with dedup & env preservation', async () => {
    expect(parseDaemonCliArgs(['--once'], {}).env).toBe('sandbox')
    expect(parseDaemonCliArgs(['--once', '--env', 'all'], {}).env).toBe('all')
    expect(parseDaemonCliArgs(['--once', '--env', 'production'], {}).env).toBe('production')
    expect(() => parseDaemonCliArgs(['--once', '--env', 'staging'], {})).toThrow()

    const prodActionItem: ControlActionItem = {
      item_id: 'act-prod-1',
      project_id: 'shopguard',
      env: 'production',
      kind: 'finding',
      title: 'Prod landing check',
      summary: 'Verify production landing headers',
      severity: 'P1',
      autonomy_level: 'A2',
      status: 'open',
      dispatchable: true,
      ticket_id: 'TK-ac-prod-1',
      payload: { action_kind: 'diagnose', smoke_url: 'https://shopguard.com' },
    }
    const sandboxActionItem: ControlActionItem = {
      item_id: 'act-sbx-1',
      project_id: 'rankcraft',
      env: 'sandbox',
      kind: 'finding',
      title: 'Sandbox compare check',
      summary: 'Verify sandbox compare route',
      severity: 'P2',
      autonomy_level: 'A2',
      status: 'open',
      dispatchable: true,
      ticket_id: 'TK-ac-sbx-1',
      payload: { action_kind: 'diagnose', smoke_url: 'https://rankcraft.com' },
    }
    const prodTicket = {
      ticket_id: 'TK-prod-1',
      type: 'bug' as const,
      project_id: 'shopguard',
      env: 'production' as const,
      title: 'Prod scanner header bug',
      status: 'ready',
      priority: 'P1' as const,
    }
    const sandboxTicket = {
      ticket_id: 'TK-sbx-1',
      type: 'bug' as const,
      project_id: 'rankcraft',
      env: 'sandbox' as const,
      title: 'Sandbox button alignment',
      status: 'ready',
      priority: 'P2' as const,
    }

    const mock = await startClusterMockServer({
      actionItems: [prodActionItem, sandboxActionItem],
      duplicateActionItemAcrossEnvs: prodActionItem,
      tickets: [prodTicket, sandboxTicket],
      duplicateTicketAcrossEnvs: prodTicket,
      clusterDispatches: {
        'TK-ac-prod-1': {
          dispatch_id: 'disp-ac-prod-1',
          ticket_id: 'TK-ac-prod-1',
          dispatched: true,
          env: 'production',
          status: 'running',
          selected_agent: { agent_id: 'cloud-runner-inspector', runner_id: 'runner-01' },
        },
        'TK-ac-sbx-1': {
          dispatch_id: 'disp-ac-sbx-1',
          ticket_id: 'TK-ac-sbx-1',
          dispatched: true,
          env: 'sandbox',
          status: 'running',
          selected_agent: { agent_id: 'cloud-runner-inspector', runner_id: 'runner-01' },
        },
        'TK-prod-1': {
          dispatch_id: 'disp-tk-prod-1',
          ticket_id: 'TK-prod-1',
          dispatched: true,
          env: 'production',
          status: 'running',
          selected_agent: { agent_id: 'cloud-runner-coder', runner_id: 'runner-01' },
        },
        'TK-sbx-1': {
          dispatch_id: 'disp-tk-sbx-1',
          ticket_id: 'TK-sbx-1',
          dispatched: true,
          env: 'sandbox',
          status: 'running',
          selected_agent: { agent_id: 'cloud-runner-coder', runner_id: 'runner-01' },
        },
      },
    })

    const qaRunner = vi.fn(async (url: string) => ({
      command_id: 'qa.smoke',
      ok: true,
      status: 'completed',
      verdict: 'passed' as const,
      duration_ms: 25,
      command: `aisaaskit qa smoke --url ${url} --json`,
      data: {
        url,
        status_code: 200,
        passed: true,
        checks: [{ id: 'http_ok', passed: true, severity: 'error', message: '200 OK' }],
        metrics: {},
      },
      error: null,
    }))

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://shopguard.com',
        autonomy: 'A2',
        executor: 'smoke',
        env: 'all',
        projectId: 'shopguard',
        maxItems: 10,
        inMemoryStore: true,
        qaRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.env).toBe('all')
      expect(mock.state.actionCenterQueries).toEqual(['production', 'sandbox'])
      expect(mock.state.ticketQueries).toEqual(['production', 'sandbox'])
      // Deduplicated across env queries: exactly 2 action items + 2 standalone tickets = 4
      expect(summary.items_polled).toBe(4)
      expect(summary.items_processed).toBe(4)

      const envByItemId = new Map(summary.results.map((r) => [r.item_id, r.env]))
      expect(envByItemId.get('act-prod-1')).toBe('production')
      expect(envByItemId.get('act-sbx-1')).toBe('sandbox')
      expect(envByItemId.get('ticket:TK-prod-1')).toBe('production')
      expect(envByItemId.get('ticket:TK-sbx-1')).toBe('sandbox')

      // Preserves each item's/ticket's own env on locks, ticket claims, and cluster dispatches
      // (ordered by CrossLoopArbitrator priority: P1 repair [100] preempts P2 optimization [40])
      expect(mock.state.lockAcquireCalls.map((c) => [c.lock_key, c.env])).toEqual([
        ['ticket:TK-ac-prod-1', 'production'],
        ['ticket:TK-ac-sbx-1', 'sandbox'],
      ])
      expect(mock.state.ticketClaimCalls.map((c) => [c.ticket_id, c.body.env])).toEqual([
        ['TK-prod-1', 'production'],
        ['TK-sbx-1', 'sandbox'],
      ])
      expect(
        mock.state.clusterDispatchCalls.map((c) => [c.ticket_id, c.env, c.runner_id, c.mark_running]),
      ).toEqual([
        ['TK-ac-prod-1', 'production', 'runner-01', true],
        ['TK-prod-1', 'production', 'runner-01', true],
        ['TK-ac-sbx-1', 'sandbox', 'runner-01', true],
        ['TK-sbx-1', 'sandbox', 'runner-01', true],
      ])
    } finally {
      await mock.close()
    }
  })

  it('P0 #3: passes runner_id & mark_running=true and skips cross-runner tasks without stealing or mutating dispatch state', async () => {
    const mock = await startClusterMockServer({
      actionItems: [
        {
          item_id: 'act-stolen-by-mac',
          project_id: 'shopguard',
          env: 'production',
          kind: 'finding',
          title: 'Action item assigned to mac-01',
          summary: 'Should not be stolen by runner-01',
          severity: 'P1',
          autonomy_level: 'A2',
          status: 'open',
          dispatchable: true,
          ticket_id: 'TK-ac-mac',
          payload: { action_kind: 'diagnose' },
        },
      ],
      tickets: [
        {
          ticket_id: 'TK-other-runner-reason',
          type: 'bug',
          project_id: 'shopguard',
          env: 'production',
          title: 'Already dispatched to mac-01 (dispatched=false reason)',
          status: 'ready',
          priority: 'P0',
        },
        {
          ticket_id: 'TK-other-runner-agent',
          type: 'bug',
          project_id: 'rankcraft',
          env: 'production',
          title: 'Selected agent belongs to mac-01',
          status: 'ready',
          priority: 'P1',
        },
      ],
      clusterDispatches: {
        'TK-ac-mac': {
          ok: true,
          dispatched: false,
          reused: true,
          reason: 'already_dispatched_to_other_runner:mac-01',
          dispatch: {
            dispatch_id: 'disp-mac-ac',
            ticket_id: 'TK-ac-mac',
            selected_runner_id: 'mac-01',
            status: 'running',
          },
        },
        'TK-other-runner-reason': {
          ok: true,
          dispatched: false,
          reused: true,
          ticket_id: 'TK-other-runner-reason',
          reason: 'already_dispatched_to_other_runner:mac-01',
        },
        'TK-other-runner-agent': {
          ok: true,
          dispatched: true,
          dispatch: {
            dispatch_id: 'disp-mac-tk',
            ticket_id: 'TK-other-runner-agent',
            selected_agent_id: 'mac-neon-high',
            selected_runner_id: 'mac-01',
            status: 'scheduled',
          },
        },
      },
    })

    const agyRunner = vi.fn(async () => {
      throw new Error('agyRunner must NEVER be called for cross-runner tasks')
    })

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      // Verify direct client parsing preserves `reused` & `dispatched: false` even without dispatch_id
      const directRes = await client.dispatchClusterTicket({
        ticket_id: 'TK-other-runner-reason',
        env: 'production',
        actor: 'daemon:runner-01',
        runner_id: 'runner-01',
        mark_running: true,
      })
      expect(directRes?.dispatched).toBe(false)
      expect(directRes?.reused).toBe(true)
      expect(directRes?.reason).toBe('already_dispatched_to_other_runner:mac-01')

      // Reset call log before tick
      mock.state.clusterDispatchCalls.length = 0

      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://shopguard.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: 'shopguard',
        maxItems: 5,
        inMemoryStore: true,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.items_processed).toBe(3)
      expect(agyRunner).not.toHaveBeenCalled()
      expect(mock.state.lockAcquireCalls).toHaveLength(0)
      expect(mock.state.ticketClaimCalls).toHaveLength(0)
      // Must NOT complete/mutate another runner's dispatch record!
      expect(mock.state.clusterDispatchUpdates).toHaveLength(0)

      for (const r of summary.results) {
        expect(r.status).toBe('skipped_lock_conflict')
        expect(r.executed).toBe(false)
        expect(r.error).toContain('mac-01')
      }

      for (const call of mock.state.clusterDispatchCalls) {
        expect(call.runner_id).toBe('runner-01')
        expect(call.mark_running).toBe(true)
      }
    } finally {
      await mock.close()
    }
  })

  it('P1 #6a: processActionItem consults cluster scheduler, injects skill & selected agent, clamps A1 mode, and reports completeClusterDispatch', async () => {
    const tmpRoot = makeTempDir()
    const repoDir = join(tmpRoot, 'shopguard-repo')
    mkdirSync(repoDir, { recursive: true })
    const appsJsonPath = join(tmpRoot, 'apps.json')
    writeFileSync(
      appsJsonPath,
      JSON.stringify({ apps: { shopguard: { app_id: 'shopguard', local_dir: repoDir } } }),
      'utf8',
    )
    const agentsYamlPath = join(tmpRoot, 'agents.yaml')
    writeFileSync(
      agentsYamlPath,
      [
        'runner_id: runner-01',
        'model_profiles:',
        '  - model_profile_id: gemini-4-neon-high',
        '    cli_args: ["--model", "gemini-4-neon-high", "--effort", "high"]',
        '    tier: flagship',
        'instances:',
        '  - agent_id: cloud-runner-neon-high',
        '    model_profile_id: gemini-4-neon-high',
        '    roles: [reviewer, diagnostician, repairer]',
        '    quota_group_id: qg-cloud-runner',
        '    slots: 1',
      ].join('\n'),
      'utf8',
    )

    const seoCategory: ClusterCategoryConfig = {
      category_id: 'seo_geo_audit',
      skill_id: 'site-seo-geo-audit',
      skill_prompt: 'Verify canonical URLs and structured data JSON-LD.',
      execution_mode: 'scoped_repair',
      auto_close_on_pass: false,
      require_human_review: true,
    }

    const mock = await startClusterMockServer({
      actionItems: [
        {
          item_id: 'act-cluster-1',
          project_id: 'shopguard',
          env: 'production',
          kind: 'opportunity',
          title: 'Fix missing canonical on /pricing',
          summary: 'Ensure canonical tag matches production origin',
          severity: 'P1',
          autonomy_level: 'A1',
          status: 'open',
          dispatchable: true,
          ticket_id: 'TK-ac-cluster-1',
          payload: { action_kind: 'diagnose' },
        },
        {
          item_id: 'act-cluster-fail',
          project_id: 'shopguard',
          env: 'production',
          kind: 'finding',
          title: 'Trigger executor throw to verify finally failure reporting',
          summary: 'Error path test',
          severity: 'P2',
          autonomy_level: 'A2',
          status: 'open',
          dispatchable: true,
          ticket_id: 'TK-ac-cluster-fail',
          payload: { action_kind: 'diagnose' },
        },
      ],
      clusterDispatches: {
        'TK-ac-cluster-1': {
          dispatch_id: 'disp-ac-001',
          ticket_id: 'TK-ac-cluster-1',
          dispatched: true,
          env: 'production',
          status: 'running',
          category: seoCategory,
          selected_agent: {
            agent_id: 'cloud-runner-neon-high',
            runner_id: 'runner-01',
            model_profile_id: 'gemini-4-neon-high',
          },
        },
        'TK-ac-cluster-fail': {
          dispatch_id: 'disp-ac-fail',
          ticket_id: 'TK-ac-cluster-fail',
          dispatched: true,
          env: 'production',
          status: 'running',
          category: seoCategory,
          selected_agent: {
            agent_id: 'cloud-runner-neon-high',
            runner_id: 'runner-01',
            model_profile_id: 'gemini-4-neon-high',
          },
        },
      },
    })

    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => {
      if (inv.prompt.includes('act-cluster-fail')) {
        throw new Error('simulated_agy_crash')
      }
      return {
        ok: true,
        verdict: 'passed' as const,
        resolution: 'fixed' as const,
        duration_ms: 420,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: `${inv.command} --model ${inv.model}`,
        exit_code: 0,
        tokens_in: 300,
        tokens_out: 120,
        cost_usd: 0.002,
        summary: 'Read-only canonical audit complete.',
        verified_facts: ['Canonical missing on /pricing'],
        completed_steps: ['inspect_head'],
        dead_ends: [],
        next_actions: ['Approve canonical fix PR'],
        open_blockers: [],
        evidence_refs: ['head:pricing'],
      }
    })

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://shopguard.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: 'shopguard',
        maxItems: 5,
        inMemoryStore: true,
        agentsConfigPath: agentsYamlPath,
        appsConfigPath: appsJsonPath,
        agyRunner,
      })

      expect(summary.items_processed).toBe(2)

      // Item 1: A1 clamps scoped_repair -> read_only_diagnose, injects skill + selected agent, completes dispatch
      const first = summary.results[0]!
      expect(first.status).toBe('completed')
      expect(first.ticket_status).toBe('in_review')
      expect(first.cluster_dispatch).toEqual({
        dispatch_id: 'disp-ac-001',
        category_id: 'seo_geo_audit',
        skill_id: 'site-seo-geo-audit',
        execution_mode: 'read_only_diagnose',
        selected_agent_id: 'cloud-runner-neon-high',
        status: 'completed',
      })

      const firstInv = agyRunner.mock.calls[0]![0]
      expect(firstInv.mode).toBe('read_only_diagnose')
      expect(firstInv.agent_id).toBe('cloud-runner-neon-high')
      expect(firstInv.model).toBe('gemini-4-neon-high')
      expect(firstInv.prompt).toContain('ASSIGNED SKILL: site-seo-geo-audit')
      expect(firstInv.prompt).toContain(
        'Skill Guidance: Verify canonical URLs and structured data JSON-LD.',
      )

      // Item 2: threw during execution -> completeClusterDispatch('failed') called in catch/finally
      const second = summary.results[1]!
      expect(second.status).toBe('error')

      expect(mock.state.clusterDispatchUpdates).toEqual([
        {
          dispatch_id: 'disp-ac-001',
          body: { status: 'completed', note: 'Read-only canonical audit complete.' },
        },
        {
          dispatch_id: 'disp-ac-fail',
          body: { status: 'failed', note: 'simulated_agy_crash' },
        },
      ])
    } finally {
      await mock.close()
    }
  })

  it('P2 #8: injects explicit local SKILL.md path when present and clean ~/.agents/skills fallback when absent', () => {
    const fakeHome = makeTempDir('aisaas-skill-home-')
    const customSkillDir = join(fakeHome, '.agents', 'skills', 'custom-test-skill')
    mkdirSync(customSkillDir, { recursive: true })
    const customSkillMd = join(customSkillDir, 'SKILL.md')
    writeFileSync(customSkillMd, '# Custom Test Skill\n', 'utf8')

    process.env.AISAAS_HOME_DIR = fakeHome

    expect(resolveLocalSkillMdPath('custom-test-skill')).toBe(customSkillMd)
    expect(resolveLocalSkillMdPath('nonexistent-skill-xyz')).toBe(
      '~/.agents/skills/nonexistent-skill-xyz/SKILL.md',
    )

    const baseItem: ControlActionItem = {
      item_id: 'act-skill-1',
      project_id: 'shopguard',
      env: 'sandbox',
      kind: 'finding',
      title: 'Check skill injection',
      summary: 'Verify SKILL.md path injection',
      severity: 'P2',
      autonomy_level: 'A2',
      status: 'open',
      dispatchable: true,
      payload: { action_kind: 'diagnose' },
    }

    const withExisting = buildAgyDaemonInvocation({
      item: baseItem,
      autonomy: 'A2',
      assignedSkillId: 'custom-test-skill',
      skillGuidance: 'Follow strict evidence rules.',
    })
    expect(withExisting.allowed).toBe(true)
    if (withExisting.allowed) {
      expect(withExisting.prompt).toContain('ASSIGNED SKILL: custom-test-skill')
      expect(withExisting.prompt).toContain(
        `FIRST STEP: Read the full skill specification at ${customSkillMd} before taking any action, and strictly follow its workflow and guardrails.`,
      )
      expect(withExisting.prompt).toContain('Skill Guidance: Follow strict evidence rules.')
    }

    const withFallback = buildAgyDaemonInvocation({
      item: baseItem,
      autonomy: 'A2',
      assignedSkillId: 'nonexistent-skill-xyz',
    })
    expect(withFallback.allowed).toBe(true)
    if (withFallback.allowed) {
      expect(withFallback.prompt).toContain('ASSIGNED SKILL: nonexistent-skill-xyz')
      expect(withFallback.prompt).toContain(
        'FIRST STEP: Read the full skill specification at ~/.agents/skills/nonexistent-skill-xyz/SKILL.md before taking any action, and strictly follow its workflow and guardrails.',
      )
      expect(withFallback.prompt).not.toContain('Skill Guidance:')
    }
  })

  it('Cross-agent memory continuity: injects prior handoff, human review threads, and durable memories when a replacement agent picks up a reopened ticket', async () => {
    const ticketId = 'TK-cross-agent-001'
    const mock = await startClusterMockServer({
      tickets: [
        {
          ticket_id: ticketId,
          project_id: 'adpulse',
          env: 'production',
          type: 'bug',
          priority: 'P1',
          status: 'reopened',
          title: 'IG /share/ link extraction fails on redirect',
          description: 'Users pasting /share/ URLs hit 400 error.',
          symptoms: ['400 on /share/'],
          thread_seq: 2,
        },
      ],
      clusterDispatches: {
        [ticketId]: {
          ok: true,
          dispatched: true,
          dispatch: {
            dispatch_id: 'dsp-cross-002',
            ticket_id: ticketId,
            status: 'running',
            selected_agent_id: 'cloud-runner-agy-coder-carbon-01',
            selected_runner_id: 'runner-01',
            selected_model_profile: 'gemini-4-carbon-high',
          },
          category: {
            category_key: 'bug',
            skill_id: 'wf-saas-qa-repair',
            skill_prompt: 'Isolate root cause and patch with regression tests.',
            execution_mode: 'scoped_repair',
            auto_close_on_pass: true,
            require_human_review: false,
            preferred_roles: ['coder'],
          },
        },
      },
    })

    try {
      // Prior Agent A (now offline / different machine & model) left a structured HandoffPacket
      mock.state.handoffs.set(ticketId, [
        {
          handoff_id: 'ho-prev-agent-a',
          ticket_id: ticketId,
          thread_seq: 1,
          from_agent: {
            runner_id: 'mac-01',
            agent_id: 'mac-claude-coder-01',
            model_profile_id: 'claude-opus-4-6',
          },
          git_ref: 'fix/ig-share',
          base_commit: 'abc1234',
          verified_facts: ['Reproduced 400 error on /share/reel/xyz redirect chain.'],
          completed_steps: ['Captured redirect response headers in sandbox.'],
          dead_ends: ['Direct HEAD request fails with 405 on Instagram edge.'],
          open_blockers: ['Need fallback GET with Range header.'],
          next_actions: ['Patch redirect resolver to use GET and add regression unit test.'],
          evidence_refs: ['log:ig-share-400'],
          created_at: '2026-12-24T01:30:00.000Z',
        },
      ])
      mock.state.threads.set(ticketId, [
        {
          ticket_id: ticketId,
          thread_seq: 2,
          entry_type: 'comment',
          author_id: 'owner-wang',
          author_role: 'human',
          body: '请同时兼容 /tv/ 和 /share/ 两种短链格式，并且不要破坏现有 reels 解析。',
          created_at: '2026-12-24T01:45:00.000Z',
        },
      ])
      mock.state.memories.set(ticketId, [
        {
          memory_id: 'mem-adpulse-1',
          scope: 'project',
          project_id: 'adpulse',
          ticket_id: ticketId,
          symptoms: ['web worker deploy order'],
          summary: 'Frontend changes require deploying web worker before both.',
          evidence_refs: ['doc:adpulse-adpulse-web'],
          effective_version: '1.0.0',
          status: 'active',
          created_at: '2026-12-20T00:00:00.000Z',
        },
      ])

      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok-test' })
      const capturedPrompts: string[] = []
      const agyRunner: AgyExecutorRunner = async (inv) => {
        capturedPrompts.push(inv.prompt)
        return {
          ok: true,
          verdict: 'passed',
          resolution: 'fixed',
          duration_ms: 100,
          model: inv.model,
          effort: inv.effort,
          mode: inv.mode,
          command: inv.command,
          exit_code: 0,
          tokens_in: 120,
          tokens_out: 60,
          cost_usd: 0.001,
          summary: 'Fixed both /share/ and /tv/ redirects using prior handoff context.',
          verified_facts: ['Both /share/ and /tv/ resolve cleanly with GET fallback.'],
          completed_steps: ['Patched resolver and verified unit tests.'],
          dead_ends: [],
          next_actions: [],
          open_blockers: [],
          evidence_refs: ['test:ig-share-tv'],
        }
      }

      const tick = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        projectId: 'adpulse',
        env: 'production',
        smokeUrl: 'https://adpulse.app',
        autonomy: 'A2',
        executor: 'agy',
        inMemoryStore: true,
        agyRunner,
      })

      expect(tick.ok).toBe(true)
      expect(tick.items_processed).toBe(1)
      expect(capturedPrompts).toHaveLength(1)
      const prompt = capturedPrompts[0]!
      expect(prompt).toContain('PRIOR TICKET MEMORY & CROSS-AGENT HANDOFF CONTEXT:')
      expect(prompt).toContain('ho-prev-agent-a by mac-claude-coder-01 (claude-opus-4-6, runner=mac-01)')
      expect(prompt).toContain('Reproduced 400 error on /share/reel/xyz redirect chain.')
      expect(prompt).toContain('Dead Ends (DO NOT REPEAT):')
      expect(prompt).toContain('Direct HEAD request fails with 405 on Instagram edge.')
      expect(prompt).toContain('请同时兼容 /tv/ 和 /share/ 两种短链格式')
      expect(prompt).toContain('Frontend changes require deploying web worker before both.')
    } finally {
      await mock.close()
    }
  })

  it('P0-2a: withLeaseRenewal periodically calls renewGlobalLock during an async run and stops renewing after completion or error', async () => {
    expect(DEFAULT_AGY_PRINT_TIMEOUT).toBe('15m')

    const renewGlobalLock = vi.fn(async (input: Record<string, unknown>) => ({
      ok: true as const,
      lease: {
        lock_key: String(input.lock_key),
        kind: 'ticket_lease' as const,
        lease_id: String(input.lease_id ?? 'lease-1'),
        fencing_token: Number(input.fencing_token),
        holder_runner_id: 'runner-01',
        holder_agent_id: 'agent-1',
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      },
    }))

    const lease = {
      lock_key: 'ticket:TK-renew-1',
      lease_id: 'lease-renew-1',
      fencing_token: 7,
    }

    // Without lease: runs fn directly without renewing
    const noLeaseResult = await withLeaseRenewal(
      { renewGlobalLock },
      null,
      async () => 'no-lease-ok',
      { intervalMs: 15, ttlSeconds: 300 },
    )
    expect(noLeaseResult).toBe('no-lease-ok')
    expect(renewGlobalLock).not.toHaveBeenCalled()

    // With lease: renews during async work and stops immediately after completion
    const result = await withLeaseRenewal(
      { renewGlobalLock },
      lease,
      async () => {
        await new Promise((r) => setTimeout(r, 75))
        return 'done-ok'
      },
      { intervalMs: 20, ttlSeconds: 300 },
    )
    expect(result).toBe('done-ok')
    const countAfterCompletion = renewGlobalLock.mock.calls.length
    expect(countAfterCompletion).toBeGreaterThanOrEqual(2)
    expect(renewGlobalLock.mock.calls[0]?.[0]).toEqual({
      lock_key: 'ticket:TK-renew-1',
      lease_id: 'lease-renew-1',
      fencing_token: 7,
      ttl_seconds: 300,
    })

    // Wait longer than interval to verify timer was cleared
    await new Promise((r) => setTimeout(r, 70))
    expect(renewGlobalLock.mock.calls.length).toBe(countAfterCompletion)

    // Best-effort: renew errors never crash the run, and fn errors still clear timer
    const failingRenew = vi.fn(async () => {
      throw new Error('transient network error')
    })
    await expect(
      withLeaseRenewal(
        { renewGlobalLock: failingRenew },
        lease,
        async () => {
          await new Promise((r) => setTimeout(r, 50))
          throw new Error('runner_boom')
        },
        { intervalMs: 15, ttlSeconds: 300 },
      ),
    ).rejects.toThrow('runner_boom')
    const failCountAfterThrow = failingRenew.mock.calls.length
    expect(failCountAfterThrow).toBeGreaterThanOrEqual(1)
    await new Promise((r) => setTimeout(r, 60))
    expect(failingRenew.mock.calls.length).toBe(failCountAfterThrow)
  })

  it('P0-3: omits DEFAULT_SMOKE_URL from _platform and research_analysis prompts unless explicitly set, and adds EFFICIENCY line', async () => {
    const platformItem: ControlActionItem = {
      item_id: 'act-platform-1',
      project_id: '_platform',
      env: 'production',
      kind: 'finding',
      title: 'Audit platform queue health',
      summary: 'Inspect cluster dispatch latency',
      severity: 'P2',
      autonomy_level: 'A2',
      status: 'open',
      dispatchable: true,
      payload: { action_kind: 'diagnose' },
    }
    const platformInv = buildAgyDaemonInvocation({
      item: platformItem,
      autonomy: 'A2',
      smokeUrl: DEFAULT_SMOKE_URL,
    })
    expect(platformInv.allowed).toBe(true)
    if (platformInv.allowed) {
      expect(platformInv.prompt).not.toContain('aisaas-demo-sandbox')
      expect(platformInv.prompt).not.toContain('- target_url:')
      expect(platformInv.prompt).toContain(
        '- EFFICIENCY: Prefer `aisaaskit` CLI (`aisaaskit growth ...`, `aisaaskit ops ...`) over raw `wrangler d1` or ad-hoc curl workarounds, and ALWAYS conclude with the required structured JSON block.',
      )
    }

    // Explicit smoke_url on _platform IS respected
    const platformExplicitInv = buildAgyDaemonInvocation({
      item: {
        ...platformItem,
        payload: { action_kind: 'diagnose', smoke_url: 'https://console.aisaaskit.app' },
      },
      autonomy: 'A2',
      smokeUrl: DEFAULT_SMOKE_URL,
    })
    expect(platformExplicitInv.allowed).toBe(true)
    if (platformExplicitInv.allowed) {
      expect(platformExplicitInv.prompt).toContain('- target_url: https://console.aisaaskit.app')
    }

    // End-to-end tick for both a _platform ticket and a research_analysis ticket without explicit smoke_url
    const mock = await startClusterMockServer({
      tickets: [
        {
          ticket_id: 'TK-platform-ops',
          type: 'ops',
          project_id: '_platform',
          env: 'production',
          title: 'Check platform skill heartbeats',
          status: 'ready',
          priority: 'P1',
        },
        {
          ticket_id: 'TK-research-dtc',
          type: 'research',
          project_id: 'shopguard',
          env: 'production',
          title: 'Competitor pricing teardown',
          status: 'ready',
          priority: 'P2',
        },
      ],
    })

    const capturedPrompts = new Map<string, string>()
    const agyRunner: AgyExecutorRunner = async (inv) => {
      if (inv.prompt.includes('TK-platform-ops')) capturedPrompts.set('TK-platform-ops', inv.prompt)
      if (inv.prompt.includes('TK-research-dtc')) capturedPrompts.set('TK-research-dtc', inv.prompt)
      return {
        ok: true,
        verdict: 'passed',
        resolution: 'needs_review',
        duration_ms: 50,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: inv.command,
        exit_code: 0,
        tokens_in: 50,
        tokens_out: 30,
        cost_usd: 0.001,
        summary: 'Completed analysis.',
        verified_facts: ['Fact 1'],
        completed_steps: ['step_1'],
        dead_ends: [],
        next_actions: [],
        open_blockers: [],
        evidence_refs: [],
      }
    }

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: DEFAULT_SMOKE_URL,
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: '_platform',
        maxItems: 5,
        inMemoryStore: true,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.items_processed).toBe(2)

      const platformPrompt = capturedPrompts.get('TK-platform-ops')!
      expect(platformPrompt).toBeTruthy()
      expect(platformPrompt).not.toContain('aisaas-demo-sandbox')
      expect(platformPrompt).not.toContain('- target_url:')
      expect(platformPrompt).toContain('- EFFICIENCY: Prefer `aisaaskit` CLI')

      const researchPrompt = capturedPrompts.get('TK-research-dtc')!
      expect(researchPrompt).toBeTruthy()
      expect(researchPrompt).not.toContain('aisaas-demo-sandbox')
      expect(researchPrompt).not.toContain('- target_url:')
      expect(researchPrompt).toContain('- EFFICIENCY: Prefer `aisaaskit` CLI')
    } finally {
      await mock.close()
    }
  })

  it('P0-2b: early-close race protection preserves externally closed rejected/done ticket status on both standalone tickets and action items', async () => {
    const mock = await startClusterMockServer({
      actionItems: [
        {
          item_id: 'act-race-done',
          project_id: 'shopguard',
          env: 'production',
          kind: 'finding',
          title: 'Action item closed externally during agy run',
          summary: 'Simulate operator closing ticket as done mid-run',
          severity: 'P1',
          autonomy_level: 'A2',
          status: 'open',
          dispatchable: true,
          ticket_id: 'TK-ac-race-done',
          payload: { action_kind: 'diagnose' },
        },
      ],
      tickets: [
        {
          ticket_id: 'TK-standalone-race-rejected',
          type: 'bug',
          project_id: 'shopguard',
          env: 'production',
          title: 'Standalone ticket rejected externally during agy run',
          status: 'ready',
          priority: 'P1',
        },
      ],
      clusterDispatches: {
        'TK-ac-race-done': {
          dispatch_id: 'disp-race-ac',
          ticket_id: 'TK-ac-race-done',
          dispatched: true,
          env: 'production',
          status: 'running',
          selected_agent: { agent_id: 'cloud-runner-inspector', runner_id: 'runner-01' },
        },
        'TK-standalone-race-rejected': {
          dispatch_id: 'disp-race-tk',
          ticket_id: 'TK-standalone-race-rejected',
          dispatched: true,
          env: 'production',
          status: 'running',
          selected_agent: { agent_id: 'cloud-runner-coder', runner_id: 'runner-01' },
        },
      },
    })

    const agyRunner: AgyExecutorRunner = async (inv) => {
      // Simulate external operator closing/rejecting the tickets WHILE agy is running!
      if (inv.prompt.includes('TK-ac-race-done')) {
        const tk = mock.state.tickets.get('TK-ac-race-done')
        if (tk) tk.status = 'done'
      }
      if (inv.prompt.includes('TK-standalone-race-rejected')) {
        const tk = mock.state.tickets.get('TK-standalone-race-rejected')
        if (tk) tk.status = 'rejected'
      }
      return {
        ok: true,
        verdict: 'passed',
        resolution: 'needs_review',
        duration_ms: 80,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: inv.command,
        exit_code: 0,
        tokens_in: 100,
        tokens_out: 40,
        cost_usd: 0.001,
        summary: 'Finished after external close.',
        verified_facts: ['Verified state'],
        completed_steps: ['inspect'],
        dead_ends: [],
        next_actions: [],
        open_blockers: [],
        evidence_refs: [],
      }
    }

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://shopguard.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: 'shopguard',
        maxItems: 5,
        inMemoryStore: true,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.items_processed).toBe(2)

      // Neither ticket was overwritten via PATCH or POST /close after external close!
      expect(mock.state.ticketCloseCalls).toHaveLength(0)
      expect(mock.state.ticketPatchCalls).toHaveLength(0)

      // Ticket statuses remain untouched on server and reflected in TickItemSummary
      expect(mock.state.tickets.get('TK-ac-race-done')?.status).toBe('done')
      expect(mock.state.tickets.get('TK-standalone-race-rejected')?.status).toBe('rejected')

      const acRes = summary.results.find((r) => r.ticket_id === 'TK-ac-race-done')!
      const tkRes = summary.results.find((r) => r.ticket_id === 'TK-standalone-race-rejected')!
      expect(acRes.ticket_status).toBe('done')
      expect(acRes.lock?.released).toBe(true)
      expect(tkRes.ticket_status).toBe('rejected')
      expect(tkRes.lock?.released).toBe(true)

      // Both cluster dispatches marked 'completed' with external-close note
      expect(mock.state.clusterDispatchUpdates).toEqual([
        {
          dispatch_id: 'disp-race-ac',
          body: { status: 'completed', note: 'Ticket already closed externally during run' },
        },
        {
          dispatch_id: 'disp-race-tk',
          body: { status: 'completed', note: 'Ticket already closed externally during run' },
        },
      ])
    } finally {
      await mock.close()
    }
  })
})
