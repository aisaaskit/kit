import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgyDaemonInvocationAllowed,
  ClusterCategoryConfig,
  ClusterDispatchResult,
  ControlActionItem,
  ControlTicket,
  DashboardHttpClient,
  detectTriggeredA4ActionsFromText,
  isProjectFrozen,
  parseAgyJsonOutput,
  resolveProjectLocalDir,
  runDaemonTick,
} from '../src/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'aisaas-ticket-daemon-'): string {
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

interface TicketMockState {
  requests: Array<{ method: string; pathname: string; query: string; body: unknown }>
  actionItems: Map<string, Record<string, unknown>>
  tickets: Map<string, Record<string, unknown>>
  projects: Map<string, Record<string, unknown>>
  handoffs: Map<string, Record<string, unknown>[]>
  locks: Map<string, { lock_key: string; lease_id: string; fencing_token: number; released: boolean }>
  loopLogs: Record<string, unknown>[]
  closeCalls: Array<{ ticket_id: string; body: Record<string, unknown> }>
  claimCalls: Array<{ ticket_id: string; body: Record<string, unknown> }>
  patchCalls: Array<{ ticket_id: string; body: Record<string, unknown> }>
  clusterDispatchCalls: Array<Record<string, unknown>>
  clusterDispatchUpdates: Array<{ dispatch_id: string; body: Record<string, unknown> }>
}

async function startTicketMockServer(opts: {
  tickets?: Array<Partial<ControlTicket> & { ticket_id: string; project_id: string; title: string }>
  actionItems?: ControlActionItem[]
  projects?: Array<Record<string, unknown>>
  clusterCategories?: Array<ClusterCategoryConfig | Record<string, unknown>>
  clusterDispatches?: Record<string, ClusterDispatchResult | Record<string, unknown>>
  return404OnListTickets?: boolean
} = {}): Promise<{
  server: Server
  baseUrl: string
  state: TicketMockState
  close: () => Promise<void>
}> {
  const now = new Date().toISOString()
  const state: TicketMockState = {
    requests: [],
    actionItems: new Map(),
    tickets: new Map(),
    projects: new Map(),
    handoffs: new Map(),
    locks: new Map(),
    loopLogs: [],
    closeCalls: [],
    claimCalls: [],
    patchCalls: [],
    clusterDispatchCalls: [],
    clusterDispatchUpdates: [],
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
  for (const proj of opts.projects ?? []) {
    state.projects.set(String(proj.project_id), { ...proj })
  }

  let seq = 1
  const server = createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname
    const body = method === 'GET' ? undefined : await readBody(req)
    state.requests.push({ method, pathname, query: parsedUrl.search, body })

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
      return sendJson(res, 200, { projects: [...state.projects.values()] })
    }

    if (method === 'GET' && pathname === '/v1/control/action-center') {
      const envFilter = parsedUrl.searchParams.get('env')
      const items = [...state.actionItems.values()].filter(
        (i) => i.status === 'open' && i.dispatchable && (!envFilter || i.env === envFilter),
      )
      return sendJson(res, 200, { items })
    }

    const acClaimMatch = pathname.match(/^\/v1\/control\/action-center\/([^/]+)\/claim$/)
    if (method === 'POST' && acClaimMatch) {
      const itemId = decodeURIComponent(acClaimMatch[1]!)
      const item = state.actionItems.get(itemId)
      if (!item) return sendJson(res, 404, { error: 'not_found' })
      const ticketId = String(item.ticket_id ?? `TK-ac-${seq++}`)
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

    if (method === 'GET' && pathname === '/v1/control/cluster/categories') {
      if (!opts.clusterCategories) {
        return sendJson(res, 404, { error: 'not_found' })
      }
      return sendJson(res, 200, { categories: opts.clusterCategories })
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

    const clusterDispatchPatchMatch = pathname.match(/^\/v1\/control\/cluster\/dispatches\/([^/]+)$/)
    if (method === 'PATCH' && clusterDispatchPatchMatch) {
      if (!opts.clusterDispatches) {
        return sendJson(res, 404, { error: 'not_found' })
      }
      const dispatchId = decodeURIComponent(clusterDispatchPatchMatch[1]!)
      const b = (body ?? {}) as Record<string, unknown>
      state.clusterDispatchUpdates.push({ dispatch_id: dispatchId, body: b })
      return sendJson(res, 200, { ok: true, dispatch_id: dispatchId, ...b })
    }

    if (method === 'GET' && pathname === '/v1/control/tickets') {
      if (opts.return404OnListTickets) {
        return sendJson(res, 404, { error: 'not_found' })
      }
      const envFilter = parsedUrl.searchParams.get('env')
      const projectFilter = parsedUrl.searchParams.get('project_id')
      const tickets = [...state.tickets.values()].filter((t) => {
        if (envFilter && t.env !== envFilter) return false
        if (projectFilter && t.project_id !== projectFilter) return false
        return true
      })
      return sendJson(res, 200, { tickets })
    }

    const ticketClaimMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/claim$/)
    if (method === 'POST' && ticketClaimMatch) {
      const ticketId = decodeURIComponent(ticketClaimMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'ticket_not_found' })
      const b = (body ?? {}) as Record<string, unknown>
      state.claimCalls.push({ ticket_id: ticketId, body: b })
      const lockKey = `ticket:${ticketId}`
      const existing = state.locks.get(lockKey)
      if (existing && !existing.released) {
        return sendJson(res, 409, { error: 'lock_held', current_holder: existing })
      }
      const token = (existing?.fencing_token ?? 0) + 1
      const leaseId = `lease-tk-${seq++}`
      state.locks.set(lockKey, { lock_key: lockKey, lease_id: leaseId, fencing_token: token, released: false })
      tk.status = 'in_progress'
      tk.assignee_agent_id = String(b.holder_agent_id ?? b.agent_id ?? 'agent')
      tk.updated_at = new Date().toISOString()
      return sendJson(res, 200, {
        lease: {
          lock_key: lockKey,
          lease_id: leaseId,
          holder: tk.assignee_agent_id,
          holder_agent_id: tk.assignee_agent_id,
          holder_runner_id: String(b.holder_runner_id ?? b.runner_id ?? 'runner'),
          fencing_token: token,
          acquired_at: now,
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
      const b = (body ?? {}) as Record<string, unknown>
      state.closeCalls.push({ ticket_id: ticketId, body: b })
      tk.status = 'done'
      tk.updated_at = new Date().toISOString()
      const lock = state.locks.get(`ticket:${ticketId}`)
      let leaseReleased = false
      if (lock && !lock.released) {
        lock.released = true
        leaseReleased = true
      }
      return sendJson(res, 200, {
        ...tk,
        note_persisted: Boolean(b.note),
        lease_released: leaseReleased,
      })
    }

    const ticketPatchMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)$/)
    if (method === 'PATCH' && ticketPatchMatch) {
      const ticketId = decodeURIComponent(ticketPatchMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'ticket_not_found' })
      const b = (body ?? {}) as Record<string, unknown>
      state.patchCalls.push({ ticket_id: ticketId, body: b })
      Object.assign(tk, {
        ...(b.status ? { status: b.status } : {}),
        ...(b.assignee_agent_id !== undefined ? { assignee_agent_id: b.assignee_agent_id } : {}),
        updated_at: new Date().toISOString(),
      })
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
        threads: [],
        memories: [],
      })
    }

    const ticketHandoffMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/handoffs$/)
    if (method === 'POST' && ticketHandoffMatch) {
      const ticketId = decodeURIComponent(ticketHandoffMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'ticket_not_found' })
      const ho = (body ?? {}) as Record<string, unknown>
      const currentSeq = Number(tk.thread_seq)
      if (Number(ho.thread_seq) !== currentSeq + 1) {
        return sendJson(res, 409, {
          error: 'thread_seq_conflict',
          current_thread_seq: currentSeq,
          expected_next_seq: currentSeq + 1,
        })
      }
      tk.thread_seq = Number(ho.thread_seq)
      const list = state.handoffs.get(ticketId) ?? []
      list.push(ho)
      state.handoffs.set(ticketId, list)
      return sendJson(res, 201, ho)
    }

    if (method === 'POST' && pathname === '/v1/control/locks/acquire') {
      const b = (body ?? {}) as { lock_key: string; kind: string; holder_runner_id: string; holder_agent_id: string }
      const existing = state.locks.get(b.lock_key)
      if (existing && !existing.released) {
        return sendJson(res, 409, { error: 'lock_held', current_holder: existing })
      }
      const token = (existing?.fencing_token ?? 0) + 1
      const leaseId = `lease-${seq++}`
      state.locks.set(b.lock_key, { lock_key: b.lock_key, lease_id: leaseId, fencing_token: token, released: false })
      return sendJson(res, 200, {
        lock_key: b.lock_key,
        kind: b.kind,
        lease_id: leaseId,
        fencing_token: token,
        holder_runner_id: b.holder_runner_id,
        holder_agent_id: b.holder_agent_id,
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      })
    }

    if (method === 'POST' && pathname === '/v1/control/locks/release') {
      const b = (body ?? {}) as { lock_key: string; fencing_token: number }
      const existing = state.locks.get(b.lock_key)
      if (!existing || existing.released) {
        return sendJson(res, 409, { error: 'stale_or_released' })
      }
      existing.released = true
      return sendJson(res, 200, { ok: true, lock_key: existing.lock_key, fencing_token: existing.fencing_token })
    }

    if (method === 'POST' && pathname === '/v1/control/loop-logs/batch') {
      const b = (body ?? {}) as { logs?: Array<Record<string, unknown>> }
      const accepted: string[] = []
      for (const l of b.logs ?? []) {
        state.loopLogs.push(l)
        accepted.push(String(l.log_id))
      }
      return sendJson(res, 200, { accepted, duplicates: [] })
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

describe('Resident standalone ticket-repair daemon', () => {
  it('picks up ready standalone ticket, resolves local repo cwd from apps.json, runs scoped_repair, and auto-closes (done/fixed)', async () => {
    const tmpRoot = makeTempDir()
    const repoDir = join(tmpRoot, 'dtcshield-repo')
    const stateDir = join(tmpRoot, 'state')
    mkdirSync(repoDir, { recursive: true })

    const appsJsonPath = join(tmpRoot, 'apps.json')
    writeFileSync(
      appsJsonPath,
      JSON.stringify({
        schema_version: 1,
        apps: {
          dtcshield: { app_id: 'dtcshield', local_dir: repoDir, domain: 'dtcshield.com' },
        },
      }),
      'utf8',
    )

    const futureFreeze = new Date(Date.now() + 86_400_000).toISOString()
    const mock = await startTicketMockServer({
      projects: [
        { project_id: 'dtcshield', freeze_until: null, is_frozen: false },
        { project_id: 'frozen-site', freeze_until: futureFreeze, is_frozen: true },
      ],
      tickets: [
        {
          ticket_id: 'TK-ready-fix',
          type: 'bug',
          project_id: 'dtcshield',
          env: 'sandbox',
          title: 'Fix broken canonical tag on /pricing',
          description: 'Canonical URL points to staging domain on /pricing page.',
          status: 'ready',
          priority: 'P1',
        },
        {
          ticket_id: 'TK-backlog-skip',
          type: 'bug',
          project_id: 'dtcshield',
          env: 'sandbox',
          title: 'Backlog item should be skipped',
          status: 'backlog',
          priority: 'P2',
        },
        {
          ticket_id: 'TK-frozen-skip',
          type: 'seo',
          project_id: 'frozen-site',
          env: 'sandbox',
          title: 'Should skip frozen project',
          status: 'ready',
          priority: 'P0',
        },
      ],
    })

    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => ({
      ok: true,
      verdict: 'passed' as const,
      resolution: 'fixed' as const,
      duration_ms: 1420,
      model: inv.model,
      effort: inv.effort,
      mode: inv.mode,
      command: `${inv.command} --model ${inv.model}`,
      exit_code: 0,
      tokens_in: 1200,
      tokens_out: 310,
      cost_usd: 0.009,
      summary: 'Updated canonical URL helper to use production origin and verified tests pass.',
      verified_facts: ['Canonical tag on /pricing now renders https://dtcshield.com/pricing'],
      completed_steps: ['edit_canonical_helper', 'run_unit_tests'],
      dead_ends: [],
      next_actions: [],
      open_blockers: [],
      evidence_refs: ['test:canonical-pass'],
    }))

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-ticket-test',
        smokeUrl: 'https://dtcshield.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'sandbox',
        projectId: 'dtcshield',
        maxItems: 5,
        stateDir,
        appsConfigPath: appsJsonPath,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.status).toBe('completed')
      expect(summary.tickets_polled).toBe(1)
      expect(summary.items_processed).toBe(1)

      const res = summary.results[0]!
      expect(res.ticket_id).toBe('TK-ready-fix')
      expect(res.status).toBe('completed')
      expect(res.ticket_status).toBe('done')
      expect(res.agy_execution?.mode).toBe('scoped_repair')
      expect(res.agy_execution?.resolution).toBe('fixed')
      expect(res.agy_execution?.cwd).toBe(repoDir)
      expect(res.lock?.released).toBe(true)
      expect(res.handoff?.thread_seq).toBe(1)

      // Verify agy ran inside the resolved local repo dir
      expect(agyRunner).toHaveBeenCalledTimes(1)
      const inv = agyRunner.mock.calls[0]![0]
      expect(inv.cwd).toBe(repoDir)
      expect(inv.mode).toBe('scoped_repair')
      expect(inv.prompt).toContain('"resolution": "fixed"|"needs_review"|"blocked"')
      expect(inv.prompt).toContain('"open_blockers"')

      // Verify claim & auto-close endpoints were called
      expect(mock.state.claimCalls).toHaveLength(1)
      expect(mock.state.claimCalls[0]?.ticket_id).toBe('TK-ready-fix')
      expect(mock.state.closeCalls).toHaveLength(1)
      expect(mock.state.closeCalls[0]?.ticket_id).toBe('TK-ready-fix')
      expect(mock.state.closeCalls[0]?.body.reason).toBe('fixed')
      expect(mock.state.closeCalls[0]?.body.author).toBe(inv.agent_id)
      expect(mock.state.tickets.get('TK-ready-fix')?.status).toBe('done')
      expect(mock.state.locks.get('ticket:TK-ready-fix')?.released).toBe(true)

      // Backlog and frozen project tickets were untouched
      expect(mock.state.tickets.get('TK-backlog-skip')?.status).toBe('backlog')
      expect(mock.state.tickets.get('TK-frozen-skip')?.status).toBe('ready')
    } finally {
      await mock.close()
    }
  })

  it('transitions standalone ticket with resolution=needs_review to in_review without auto-closing', async () => {
    const tmpRoot = makeTempDir()
    const reposRoot = join(tmpRoot, 'repos')
    const repoDir = join(reposRoot, 'listvaro')
    mkdirSync(repoDir, { recursive: true })

    const mock = await startTicketMockServer({
      tickets: [
        {
          ticket_id: 'TK-needs-review',
          type: 'feedback',
          project_id: 'listvaro',
          env: 'sandbox',
          title: 'Redesign CSV export dialog copy',
          description: 'Users asked for clearer column headers on export.',
          status: 'open',
          priority: 'P2',
        },
      ],
    })

    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => ({
      ok: true,
      verdict: 'passed' as const,
      resolution: 'needs_review' as const,
      duration_ms: 980,
      model: inv.model,
      effort: inv.effort,
      mode: inv.mode,
      command: `${inv.command} --model ${inv.model}`,
      exit_code: 0,
      tokens_in: 600,
      tokens_out: 180,
      cost_usd: 0.004,
      summary: 'Drafted UX copy options; needs product owner approval before shipping.',
      verified_facts: ['Located dialog copy in src/components/ExportModal.astro'],
      completed_steps: ['inspect_export_modal'],
      dead_ends: [],
      next_actions: ['Human review of proposed copy changes'],
      open_blockers: [],
      evidence_refs: ['file:ExportModal.astro'],
    }))

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-review-test',
        smokeUrl: 'https://listvaro.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'sandbox',
        projectId: 'listvaro',
        maxItems: 2,
        inMemoryStore: true,
        appsConfigPath: join(tmpRoot, 'missing-apps.json'),
        reposRootDir: reposRoot,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      const res = summary.results[0]!
      expect(res.ticket_id).toBe('TK-needs-review')
      expect(res.ticket_status).toBe('in_review')
      expect(res.lock?.released).toBe(true)

      // Fallback to /repos/<project_id> resolved correctly
      expect(agyRunner.mock.calls[0]![0].cwd).toBe(repoDir)

      // Must NOT auto-close; must transition to in_review
      expect(mock.state.closeCalls).toHaveLength(0)
      expect(mock.state.tickets.get('TK-needs-review')?.status).toBe('in_review')
      expect(mock.state.locks.get('ticket:TK-needs-review')?.released).toBe(true)
    } finally {
      await mock.close()
    }
  })

  it('blocks standalone ticket triggering A4 keyword without invoking agy or claiming lock', async () => {
    const mock = await startTicketMockServer({
      tickets: [
        {
          ticket_id: 'TK-a4-refund',
          type: 'ops',
          project_id: 'dtcshield',
          env: 'sandbox',
          title: 'Issue Paddle refund for customer order #8821',
          description: 'Customer requested production billing refund.',
          status: 'ready',
          priority: 'P1',
        },
        {
          ticket_id: 'TK-a4-migration',
          type: 'bug',
          project_id: 'dtcshield',
          env: 'sandbox',
          title: 'Run destructive_migration to DROP TABLE legacy_sessions',
          status: 'reopened',
          priority: 'P0',
        },
      ],
    })

    const agyRunner = vi.fn()

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-a4-test',
        smokeUrl: 'https://dtcshield.com',
        autonomy: 'A3',
        executor: 'agy',
        env: 'sandbox',
        projectId: 'dtcshield',
        maxItems: 5,
        inMemoryStore: true,
        agyRunner,
      })

      expect(summary.status).toBe('blocked')
      expect(summary.items_processed).toBe(2)
      expect(summary.results.every((r) => r.status === 'blocked' && !r.executed)).toBe(true)

      // NEVER invoked agy and NEVER claimed locks
      expect(agyRunner).toHaveBeenCalledTimes(0)
      expect(mock.state.claimCalls).toHaveLength(0)
      expect(mock.state.closeCalls).toHaveLength(0)

      // Both tickets marked blocked on Dashboard + arbitrate LoopLogs emitted
      expect(mock.state.tickets.get('TK-a4-refund')?.status).toBe('blocked')
      expect(mock.state.tickets.get('TK-a4-migration')?.status).toBe('blocked')
      expect(mock.state.loopLogs).toHaveLength(2)
      expect(mock.state.loopLogs.every((l) => l.phase === 'arbitrate' && l.outcome === 'blocked')).toBe(true)
    } finally {
      await mock.close()
    }
  })

  it('runs idea & competitor_research tickets in read-only research_analysis mode with _platform fallback cwd and transitions to in_review (never auto-closes)', async () => {
    const tmpRoot = makeTempDir()
    const researchFallbackDir = join(tmpRoot, 'platform-workspace')
    mkdirSync(researchFallbackDir, { recursive: true })

    const mock = await startTicketMockServer({
      tickets: [
        {
          ticket_id: 'TK-comp-research',
          type: 'competitor_research',
          project_id: '_platform',
          env: 'sandbox',
          title: 'Competitor analysis: AI invoice checker SaaS landscape',
          description: 'Analyze top 5 competitors, pricing, SEO gaps, and feasibility for a new micro-SaaS.',
          status: 'ready',
          priority: 'P2',
        },
      ],
    })

    // Even if the model mistakenly returns resolution='fixed', research tickets MUST NEVER auto-close!
    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => ({
      ok: true,
      verdict: 'passed' as const,
      resolution: 'fixed' as const,
      duration_ms: 2100,
      model: inv.model,
      effort: inv.effort,
      mode: inv.mode,
      command: `${inv.command} --model ${inv.model}`,
      exit_code: 0,
      tokens_in: 1800,
      tokens_out: 720,
      cost_usd: 0.014,
      summary: 'Completed competitor matrix covering 5 SaaS tools, pricing tiers, and 3 low-KD SEO gaps.',
      verified_facts: [
        'Top 3 competitors charge $29-$79/mo with no free instant PDF checker',
        'High-intent long-tail keyword "free invoice gst validator" has low competition',
      ],
      completed_steps: ['market_demand_scan', 'competitor_pricing_audit', 'seo_gap_analysis'],
      dead_ends: [],
      next_actions: ['Human review to decide whether to greenlight MVP site discovery'],
      open_blockers: [],
      evidence_refs: ['report:competitor-matrix'],
    }))

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-research-test',
        smokeUrl: 'https://aisaas-demo-sandbox.example-account.workers.dev',
        autonomy: 'A3',
        executor: 'agy',
        env: 'sandbox',
        projectId: 'aisaas-demo-sandbox',
        maxItems: 2,
        inMemoryStore: true,
        appsConfigPath: join(tmpRoot, 'missing-apps.json'),
        reposRootDir: join(tmpRoot, 'empty-repos'),
        defaultResearchCwd: researchFallbackDir,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.items_processed).toBe(1)
      const res = summary.results[0]!
      expect(res.ticket_id).toBe('TK-comp-research')
      expect(res.ticket_status).toBe('in_review')
      expect(res.agy_execution?.mode).toBe('research_analysis')
      expect(res.agy_execution?.cwd).toBe(researchFallbackDir)
      expect(res.handoff?.thread_seq).toBe(1)
      expect(res.lock?.released).toBe(true)

      // Verify prompt enforced read-only research analysis mode
      const inv = agyRunner.mock.calls[0]![0]
      expect(inv.mode).toBe('research_analysis')
      expect(inv.cwd).toBe(researchFallbackDir)
      expect(inv.prompt).toContain('RESEARCH & ANALYSIS MODE (READ-ONLY')
      expect(inv.prompt).toContain('Do NOT make blind code edits')

      // NEVER auto-closed; transitioned to in_review for human Feishu notification
      expect(mock.state.closeCalls).toHaveLength(0)
      expect(mock.state.tickets.get('TK-comp-research')?.status).toBe('in_review')
      expect(mock.state.handoffs.get('TK-comp-research')).toHaveLength(1)
    } finally {
      await mock.close()
    }
  })

  it('falls back gracefully to empty list when mock server returns 404 on GET /v1/control/tickets', async () => {
    const mock = await startTicketMockServer({ return404OnListTickets: true })
    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const tickets = await client.listDispatchableTickets({ env: 'sandbox' })
      expect(tickets).toEqual([])

      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-404-test',
        smokeUrl: 'https://aisaas-demo-sandbox.example-account.workers.dev',
        autonomy: 'A2',
        executor: 'agy',
        env: 'sandbox',
        projectId: 'aisaas-demo-sandbox',
        inMemoryStore: true,
        agyRunner: vi.fn(),
      })

      expect(summary.ok).toBe(true)
      expect(summary.status).toBe('idle')
      expect(summary.items_polled).toBe(0)
      expect(summary.tickets_polled).toBe(0)
    } finally {
      await mock.close()
    }
  })

  it('auto-closes action-center scoped_repair ticket when resolution=fixed and deduplicates linked standalone tickets', async () => {
    const tmpRoot = makeTempDir()
    const repoDir = join(tmpRoot, 'wac-repo')
    mkdirSync(repoDir, { recursive: true })
    const appsJsonPath = join(tmpRoot, 'apps.json')
    writeFileSync(
      appsJsonPath,
      JSON.stringify({ apps: { wac: { app_id: 'wac', local_dir: repoDir } } }),
      'utf8',
    )

    const actionItem: ControlActionItem = {
      item_id: 'act-wac-1',
      project_id: 'wac',
      env: 'sandbox',
      kind: 'finding',
      title: 'Fix missing meta description on /es/',
      summary: 'Spanish landing page missing meta description.',
      severity: 'P2',
      autonomy_level: 'A2',
      status: 'open',
      dispatchable: true,
      ticket_id: 'TK-linked-1',
      payload: { action_kind: 'sandbox_repair', required_role: 'repairer' },
    }

    const mock = await startTicketMockServer({
      actionItems: [actionItem],
      tickets: [
        {
          ticket_id: 'TK-linked-1',
          type: 'seo',
          project_id: 'wac',
          env: 'sandbox',
          title: 'Fix missing meta description on /es/',
          status: 'ready',
          priority: 'P2',
          action_item_id: 'act-wac-1',
        },
      ],
    })

    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => ({
      ok: true,
      verdict: 'passed' as const,
      resolution: 'fixed' as const,
      duration_ms: 900,
      model: inv.model,
      effort: inv.effort,
      mode: inv.mode,
      command: `${inv.command} --model ${inv.model}`,
      exit_code: 0,
      tokens_in: 500,
      tokens_out: 150,
      cost_usd: 0.003,
      summary: 'Added localized meta description to /es/ page and passed astro build.',
      verified_facts: ['dist/es/index.html contains meta description'],
      completed_steps: ['update_es_meta', 'astro_build'],
      dead_ends: [],
      next_actions: [],
      open_blockers: [],
      evidence_refs: ['build:ok'],
    }))

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-ac-autoclose',
        smokeUrl: 'https://winterarccontract.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'sandbox',
        projectId: 'wac',
        maxItems: 5,
        inMemoryStore: true,
        appsConfigPath: appsJsonPath,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      // Linked standalone ticket was deduplicated against polledItems -> only processed once!
      expect(summary.tickets_polled).toBe(0)
      expect(summary.items_processed).toBe(1)
      expect(agyRunner).toHaveBeenCalledTimes(1)
      expect(agyRunner.mock.calls[0]![0].cwd).toBe(repoDir)
      expect(summary.results[0]?.ticket_status).toBe('done')
      expect(mock.state.closeCalls).toHaveLength(1)
      expect(mock.state.tickets.get('TK-linked-1')?.status).toBe('done')
    } finally {
      await mock.close()
    }
  })

  it('helper unit checks: parseAgyJsonOutput resolution/open_blockers, detectTriggeredA4ActionsFromText, isProjectFrozen, resolveProjectLocalDir', () => {
    const parsed = parseAgyJsonOutput(
      JSON.stringify({
        response: JSON.stringify({
          verdict: 'passed',
          resolution: 'fixed',
          summary: 'All checks green',
          verified_facts: ['tests passed'],
          completed_steps: ['fix_bug'],
          dead_ends: [],
          next_actions: [],
          open_blockers: [],
          evidence_refs: ['test:ok'],
        }),
      }),
      {
        model: 'gemini-4-carbon-medium',
        effort: 'medium',
        mode: 'scoped_repair',
        command: 'agy -p <prompt>',
        durationMs: 120,
        exitCode: 0,
      },
    )
    expect(parsed.resolution).toBe('fixed')
    expect(parsed.open_blockers).toEqual([])

    expect(detectTriggeredA4ActionsFromText('Issue Paddle refund for order #42')).toContain(
      'production_billing_or_refund',
    )
    expect(detectTriggeredA4ActionsFromText('Please run DROP TABLE users in D1')).toContain(
      'destructive_migration',
    )
    expect(detectTriggeredA4ActionsFromText('Fix CSS button alignment on pricing page')).toEqual([])

    expect(isProjectFrozen('2099-12-31')).toBe(true)
    expect(isProjectFrozen('2020-01-01')).toBe(false)
    expect(isProjectFrozen(null, true)).toBe(true)

    const tmpRoot = makeTempDir()
    const repoA = join(tmpRoot, 'my-site')
    mkdirSync(repoA, { recursive: true })
    expect(resolveProjectLocalDir('my-site', { appsConfigPath: join(tmpRoot, 'none.json'), reposRootDir: tmpRoot })).toBe(
      repoA,
    )
    expect(resolveProjectLocalDir('nonexistent-site', { appsConfigPath: join(tmpRoot, 'none.json'), reposRootDir: tmpRoot })).toBeUndefined()
  })

  it('routes standalone ticket via /v1/control/cluster/dispatch, injects category skill_id & skill_prompt, selects matching agents.yaml instance, respects auto_close_on_pass=false -> in_review, and marks dispatch running -> completed', async () => {
    const tmpRoot = makeTempDir()
    const repoDir = join(tmpRoot, 'dtcshield-repo')
    mkdirSync(repoDir, { recursive: true })

    const appsJsonPath = join(tmpRoot, 'apps.json')
    writeFileSync(
      appsJsonPath,
      JSON.stringify({
        schema_version: 1,
        apps: {
          dtcshield: { app_id: 'dtcshield', local_dir: repoDir, domain: 'dtcshield.com' },
        },
      }),
      'utf8',
    )

    const agentsYamlPath = join(tmpRoot, 'agents.yaml')
    writeFileSync(
      agentsYamlPath,
      [
        'runner_id: test-runner-cluster',
        'binary: /usr/local/bin/agy',
        'model_profiles:',
        '  - model_profile_id: gemini-4-carbon-high',
        '    cli_args: ["--model", "gemini-4-carbon-high", "--effort", "high"]',
        '    tier: coding',
        '  - model_profile_id: gemini-4-neon-high',
        '    cli_args: ["--model", "gemini-4-neon-high", "--effort", "high"]',
        '    tier: flagship',
        'instances:',
        '  - agent_id: local-agy-coder',
        '    model_profile_id: gemini-4-carbon-high',
        '    roles: [builder, repairer]',
        '    quota_group_id: qg-test',
        '    slots: 1',
        '  - agent_id: local-agy-judge',
        '    model_profile_id: gemini-4-neon-high',
        '    roles: [reviewer, diagnostician]',
        '    quota_group_id: qg-test',
        '    slots: 1',
      ].join('\n'),
      'utf8',
    )

    const seoCategory: ClusterCategoryConfig = {
      category_id: 'seo_geo_audit',
      label: 'SEO & GEO Audit',
      ticket_types: ['seo'],
      skill_id: 'site-seo-geo-audit',
      skill_prompt: 'Audit schema markup, canonicals, and AI search citations before editing.',
      execution_mode: 'scoped_repair',
      auto_close_on_pass: false,
      require_human_review: true,
    }

    const mock = await startTicketMockServer({
      clusterCategories: [seoCategory],
      clusterDispatches: {
        'TK-cluster-seo': {
          dispatch_id: 'disp-seo-001',
          ticket_id: 'TK-cluster-seo',
          env: 'sandbox',
          status: 'dispatched',
          category: seoCategory,
          selected_agent: {
            agent_id: 'local-agy-judge',
            model_profile_id: 'gemini-4-neon-high',
          },
        },
      },
      tickets: [
        {
          ticket_id: 'TK-cluster-seo',
          type: 'seo',
          project_id: 'dtcshield',
          env: 'sandbox',
          title: 'Improve structured data coverage on /scanner',
          description: 'Add SoftwareApplication JSON-LD and verify canonical tags.',
          status: 'ready',
          priority: 'P1',
        },
      ],
    })

    // Even when agy reports resolution='fixed', category auto_close_on_pass=false MUST keep it in_review
    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => ({
      ok: true,
      verdict: 'passed' as const,
      resolution: 'fixed' as const,
      duration_ms: 1150,
      model: inv.model,
      effort: inv.effort,
      mode: inv.mode,
      command: `${inv.command} --model ${inv.model}`,
      exit_code: 0,
      tokens_in: 950,
      tokens_out: 280,
      cost_usd: 0.008,
      summary: 'Added SoftwareApplication JSON-LD and verified canonical rendering.',
      verified_facts: ['JSON-LD validates with schema.org SoftwareApplication'],
      completed_steps: ['audit_schema', 'patch_scanner_head'],
      dead_ends: [],
      next_actions: ['Human review before deploying SEO schema update'],
      open_blockers: [],
      evidence_refs: ['schema:ok'],
    }))

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const cats = await client.listClusterCategories()
      expect(cats).toHaveLength(1)
      expect(cats[0]?.skill_id).toBe('site-seo-geo-audit')

      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-cluster-test',
        smokeUrl: 'https://dtcshield.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'sandbox',
        projectId: 'dtcshield',
        maxItems: 5,
        inMemoryStore: true,
        agentsConfigPath: agentsYamlPath,
        appsConfigPath: appsJsonPath,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.items_processed).toBe(1)

      const res = summary.results[0]!
      expect(res.ticket_id).toBe('TK-cluster-seo')
      expect(res.status).toBe('completed')
      expect(res.ticket_status).toBe('in_review')
      expect(res.cluster_dispatch).toEqual({
        dispatch_id: 'disp-seo-001',
        category_id: 'seo_geo_audit',
        skill_id: 'site-seo-geo-audit',
        execution_mode: 'scoped_repair',
        selected_agent_id: 'local-agy-judge',
        status: 'completed',
      })

      // Verify cluster dispatch API was invoked before agy
      expect(mock.state.clusterDispatchCalls).toHaveLength(1)
      expect(mock.state.clusterDispatchCalls[0]).toEqual({
        ticket_id: 'TK-cluster-seo',
        env: 'sandbox',
        actor: 'daemon:runner-cluster-test',
        runner_id: 'runner-cluster-test',
        mark_running: true,
      })

      // Verify agy received injected skill_id & skill_prompt and matched selected_agent from agents.yaml
      expect(agyRunner).toHaveBeenCalledTimes(1)
      const inv = agyRunner.mock.calls[0]![0]
      expect(inv.agent_id).toBe('local-agy-judge')
      expect(inv.model_profile_id).toBe('gemini-4-neon-high')
      expect(inv.model).toBe('gemini-4-neon-high')
      expect(inv.effort).toBe('high')
      expect(inv.mode).toBe('scoped_repair')
      expect(inv.prompt).toContain('ASSIGNED SKILL: site-seo-geo-audit')
      expect(inv.prompt).toContain('FIRST STEP: Read the full skill specification at ')
      expect(inv.prompt).toContain(
        'Skill Guidance: Audit schema markup, canonicals, and AI search citations before editing.',
      )

      // auto_close_on_pass: false -> MUST NOT auto-close; transitions to in_review
      expect(mock.state.closeCalls).toHaveLength(0)
      expect(mock.state.tickets.get('TK-cluster-seo')?.status).toBe('in_review')

      // Dispatch lifecycle: running -> completed
      expect(mock.state.clusterDispatchUpdates).toHaveLength(2)
      expect(mock.state.clusterDispatchUpdates[0]).toEqual({
        dispatch_id: 'disp-seo-001',
        body: { status: 'running' },
      })
      expect(mock.state.clusterDispatchUpdates[1]?.dispatch_id).toBe('disp-seo-001')
      expect(mock.state.clusterDispatchUpdates[1]?.body.status).toBe('completed')
      expect(String(mock.state.clusterDispatchUpdates[1]?.body.note)).toContain(
        'SoftwareApplication JSON-LD',
      )
    } finally {
      await mock.close()
    }
  })

  it('cluster client methods fall back gracefully on 404 and match local agents.yaml by model_profile_id + honor execution_mode override', async () => {
    const tmpRoot = makeTempDir()
    const repoDir = join(tmpRoot, 'listvaro-repo')
    mkdirSync(repoDir, { recursive: true })
    const appsJsonPath = join(tmpRoot, 'apps.json')
    writeFileSync(
      appsJsonPath,
      JSON.stringify({ apps: { listvaro: { app_id: 'listvaro', local_dir: repoDir } } }),
      'utf8',
    )
    const agentsYamlPath = join(tmpRoot, 'agents.yaml')
    writeFileSync(
      agentsYamlPath,
      [
        'runner_id: test-runner-profile',
        'model_profiles:',
        '  - model_profile_id: gemini-helium-low',
        '    cli_args: ["--model", "gemini-helium-low", "--effort", "low"]',
        '    tier: fast',
        '  - model_profile_id: gemini-4-neon-high',
        '    cli_args: ["--model", "gemini-4-neon-high", "--effort", "high"]',
        '    tier: flagship',
        'instances:',
        '  - agent_id: local-fast-triage',
        '    model_profile_id: gemini-helium-low',
        '    roles: [triage, inspector]',
        '    quota_group_id: qg-test',
        '    slots: 1',
        '  - agent_id: local-flagship-judge',
        '    model_profile_id: gemini-4-neon-high',
        '    roles: [diagnostician, reviewer]',
        '    quota_group_id: qg-test',
        '    slots: 1',
      ].join('\n'),
      'utf8',
    )

    // 1. Verify 404 graceful fallbacks on older server without /v1/control/cluster/*
    const legacyMock = await startTicketMockServer({})
    try {
      const legacyClient = new DashboardHttpClient({ baseUrl: legacyMock.baseUrl, token: 'tok' })
      expect(await legacyClient.listClusterCategories()).toEqual([])
      expect(
        await legacyClient.dispatchClusterTicket({ ticket_id: 'TK-missing', env: 'sandbox' }),
      ).toBeNull()
      await expect(
        legacyClient.completeClusterDispatch('disp-missing', { status: 'completed' }),
      ).resolves.toBeUndefined()
    } finally {
      await legacyMock.close()
    }

    // 2. Verify live Console envelope ({ ok, dispatched, dispatch: { selected_agent_id, selected_model_profile }, category: { category_key, preferred_model_profile } })
    //    + model_profile_id fallback selection + execution_mode='read_only_diagnose' override on a bug ticket
    const mock = await startTicketMockServer({
      clusterDispatches: {
        'TK-diag-override': {
          ok: true,
          dispatched: true,
          dry_run: false,
          dispatch: {
            dispatch_id: 'disp-diag-002',
            ticket_id: 'TK-diag-override',
            project_id: 'listvaro',
            env: 'sandbox',
            category_key: 'incident_triage',
            skill_id: 'site-funnel-forensics',
            execution_mode: 'read_only_diagnose',
            selected_agent_id: 'remote-agent-not-in-local-yaml',
            selected_runner_id: 'runner-profile-test',
            selected_model_profile: 'gemini-4-neon-high',
            status: 'scheduled',
          },
          category: {
            category_key: 'incident_triage',
            label: 'Incident Triage',
            skill_id: 'site-funnel-forensics',
            skill_prompt: 'Inspect D1 session trails read-only without mutating repository files.',
            execution_mode: 'read_only_diagnose',
            preferred_roles: ['diagnostician'],
            preferred_model_profile: 'gemini-4-neon-high',
            auto_close_on_pass: false,
            require_human_review: true,
            enabled: true,
          },
        },
      },
      tickets: [
        {
          ticket_id: 'TK-diag-override',
          type: 'bug',
          project_id: 'listvaro',
          env: 'sandbox',
          title: 'Investigate sudden funnel drop on /compare',
          status: 'ready',
          priority: 'P1',
        },
      ],
    })

    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => ({
      ok: true,
      verdict: 'passed' as const,
      resolution: 'needs_review' as const,
      duration_ms: 820,
      model: inv.model,
      effort: inv.effort,
      mode: inv.mode,
      command: `${inv.command} --model ${inv.model}`,
      exit_code: 0,
      tokens_in: 400,
      tokens_out: 140,
      cost_usd: 0.004,
      summary: 'Isolated funnel drop to third-party script timeout on mobile.',
      verified_facts: ['D1 session trails show 42% exit before tool_use'],
      completed_steps: ['query_d1_trails'],
      dead_ends: [],
      next_actions: ['Defer non-critical third-party script'],
      open_blockers: [],
      evidence_refs: ['d1:trails'],
    }))

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-profile-test',
        smokeUrl: 'https://listvaro.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'sandbox',
        projectId: 'listvaro',
        maxItems: 2,
        inMemoryStore: true,
        agentsConfigPath: agentsYamlPath,
        appsConfigPath: appsJsonPath,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      const inv = agyRunner.mock.calls[0]![0]
      // Matched local instance via model_profile_id when agent_id was absent locally
      expect(inv.agent_id).toBe('local-flagship-judge')
      expect(inv.model_profile_id).toBe('gemini-4-neon-high')
      expect(inv.model).toBe('gemini-4-neon-high')
      expect(inv.mode).toBe('read_only_diagnose')
      expect(inv.prompt).toContain('ASSIGNED SKILL: site-funnel-forensics')
      expect(inv.prompt).toContain('FIRST STEP: Read the full skill specification at ')
      expect(mock.state.clusterDispatchUpdates.map((u) => u.body.status)).toEqual([
        'running',
        'completed',
      ])
    } finally {
      await mock.close()
    }
  })
})
