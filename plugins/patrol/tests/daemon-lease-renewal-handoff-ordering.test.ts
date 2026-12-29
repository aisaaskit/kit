import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  runDaemonTick,
  type PostWorktreeMainRepoSyncResult,
} from '../src/cli-daemon.js'
import { DashboardHttpClient } from '../src/dashboard-http-client.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'patrol-lease-handoff-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function createRepoWithOrigin(): { repoDir: string; originDir: string } {
  const root = makeTempDir('patrol-repo-origin-')
  const originDir = join(root, 'origin.git')
  const repoDir = join(root, 'aisaas')
  execFileSync('git', ['init', '--bare', originDir], { stdio: 'ignore' })
  execFileSync('git', ['clone', originDir, repoDir], { stdio: 'ignore' })
  gitSync(repoDir, ['config', 'user.name', 'Test Bot'])
  gitSync(repoDir, ['config', 'user.email', 'test@aisaaskit.app'])
  gitSync(repoDir, ['checkout', '-B', 'main'])
  writeFileSync(join(repoDir, 'README.md'), '# aisaas\n', 'utf8')
  gitSync(repoDir, ['add', 'README.md'])
  gitSync(repoDir, ['commit', '-m', 'init'])
  gitSync(repoDir, ['push', '-u', 'origin', 'main'])
  gitSync(originDir, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  return { repoDir, originDir }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
}

interface LeaseRecord {
  lock_key: string
  lease_id: string
  fencing_token: number
  expires_at_ms: number
  released: boolean
}

interface MockServerOptions {
  leaseWindowMs: number
  tickets?: Array<Record<string, unknown>>
  actionItems?: Array<Record<string, unknown>>
  onEvent?: (event: string) => void
}

async function startLeaseEnforcingControlServer(opts: MockServerOptions) {
  const leasesByKey = new Map<string, LeaseRecord>()
  const leasesByToken = new Map<number, LeaseRecord>()
  const renewCounts = new Map<string, number>()
  const handoffSubmissions: Array<{ ticketId: string; fencingToken?: number; ok: boolean; atMs: number }> = []
  const closedTickets: string[] = []
  const releasedLocks: string[] = []
  let tokenSeq = 100
  let handoffSeq = 1

  const ticketMap = new Map<string, Record<string, unknown>>()
  for (const t of opts.tickets ?? []) {
    ticketMap.set(String(t.ticket_id), { ...t })
  }
  const actionItems = (opts.actionItems ?? []).map((a) => ({ ...a }))

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    const method = req.method ?? 'GET'

    if (path === '/v1/control/agents/snapshot' && method === 'POST') {
      return sendJson(res, 200, { ok: true, synced: true })
    }
    if (path === '/v1/control/runners/skills-heartbeat' && method === 'POST') {
      return sendJson(res, 200, { ok: true })
    }
    if ((path === '/v1/control/action-items' || path === '/v1/control/action-center') && method === 'GET') {
      return sendJson(res, 200, { ok: true, items: actionItems })
    }
    if (
      (path.match(/^\/v1\/control\/action-items\/[^/]+\/claim$/) ||
        path.match(/^\/v1\/control\/action-center\/[^/]+\/claim$/)) &&
      method === 'POST'
    ) {
      const itemId = decodeURIComponent(path.split('/')[4] ?? '')
      const item = actionItems.find((a) => a.item_id === itemId)
      return sendJson(res, 200, {
        ok: true,
        ticket_id: String(item?.ticket_id ?? `TK-${itemId}`),
        item: item ?? { item_id: itemId, status: 'claimed' },
      })
    }
    if (path === '/v1/control/tickets' && method === 'GET') {
      return sendJson(res, 200, { ok: true, tickets: Array.from(ticketMap.values()) })
    }
    if (path === '/v1/control/wiki/query' && method === 'POST') {
      return sendJson(res, 200, { ok: true, pages: [] })
    }
    if (path === '/v1/control/locks/acquire' && method === 'POST') {
      const body = await readJsonBody(req)
      const lockKey = String(body.lock_key)
      tokenSeq += 1
      const rec: LeaseRecord = {
        lock_key: lockKey,
        lease_id: `lease-${tokenSeq}`,
        fencing_token: tokenSeq,
        expires_at_ms: Date.now() + opts.leaseWindowMs,
        released: false,
      }
      leasesByKey.set(lockKey, rec)
      leasesByToken.set(tokenSeq, rec)
      return sendJson(res, 200, {
        ok: true,
        lease: {
          lease_id: rec.lease_id,
          lock_key: rec.lock_key,
          kind: body.kind ?? 'ticket_lease',
          holder_runner_id: body.holder_runner_id ?? 'runner-1',
          holder_agent_id: body.holder_agent_id ?? 'agent-1',
          fencing_token: rec.fencing_token,
          acquired_at: new Date().toISOString(),
          expires_at: new Date(rec.expires_at_ms).toISOString(),
          released_at: null,
        },
      })
    }
    if (path === '/v1/control/locks/renew' && method === 'POST') {
      const body = await readJsonBody(req)
      const lockKey = String(body.lock_key)
      const token = Number(body.fencing_token)
      const rec = leasesByKey.get(lockKey)
      if (!rec || rec.released || rec.fencing_token !== token || Date.now() > rec.expires_at_ms) {
        return sendJson(res, 409, {
          ok: false,
          code: 'LOCK_LOST',
          error: 'stale_fencing_token',
        })
      }
      rec.expires_at_ms = Date.now() + opts.leaseWindowMs
      renewCounts.set(lockKey, (renewCounts.get(lockKey) ?? 0) + 1)
      opts.onEvent?.(`renew:${lockKey}`)
      return sendJson(res, 200, {
        ok: true,
        lease: {
          lease_id: rec.lease_id,
          lock_key: rec.lock_key,
          kind: 'ticket_lease',
          holder_runner_id: 'runner-1',
          holder_agent_id: 'agent-1',
          fencing_token: rec.fencing_token,
          acquired_at: new Date().toISOString(),
          expires_at: new Date(rec.expires_at_ms).toISOString(),
          released_at: null,
        },
      })
    }
    if (path === '/v1/control/locks/release' && method === 'POST') {
      const body = await readJsonBody(req)
      const lockKey = String(body.lock_key)
      const rec = leasesByKey.get(lockKey)
      if (rec) rec.released = true
      releasedLocks.push(lockKey)
      opts.onEvent?.(`lock_released:${lockKey}`)
      return sendJson(res, 200, {
        ok: true,
        lock_key: lockKey,
        fencing_token: Number(body.fencing_token ?? 0),
        released_at: new Date().toISOString(),
      })
    }
    if (path.match(/^\/v1\/control\/tickets\/[^/]+\/claim$/) && method === 'POST') {
      const ticketId = decodeURIComponent(path.split('/')[4] ?? '')
      const lockKey = `ticket:${ticketId}`
      tokenSeq += 1
      const rec: LeaseRecord = {
        lock_key: lockKey,
        lease_id: `lease-${tokenSeq}`,
        fencing_token: tokenSeq,
        expires_at_ms: Date.now() + opts.leaseWindowMs,
        released: false,
      }
      leasesByKey.set(lockKey, rec)
      leasesByToken.set(tokenSeq, rec)
      const t = ticketMap.get(ticketId)
      if (t) t.status = 'in_progress'
      return sendJson(res, 200, {
        ok: true,
        ticket: t ?? { ticket_id: ticketId, status: 'in_progress' },
        lease: {
          lease_id: rec.lease_id,
          lock_key: rec.lock_key,
          kind: 'ticket_lease',
          holder_runner_id: 'runner-1',
          holder_agent_id: 'agent-1',
          fencing_token: rec.fencing_token,
          acquired_at: new Date().toISOString(),
          expires_at: new Date(rec.expires_at_ms).toISOString(),
          released_at: null,
        },
      })
    }
    if (path.match(/^\/v1\/control\/tickets\/[^/]+\/context$/) && method === 'GET') {
      const ticketId = decodeURIComponent(path.split('/')[4] ?? '')
      const t = ticketMap.get(ticketId) ?? {
        ticket_id: ticketId,
        project_id: '_platform',
        env: 'production',
        type: 'sdk_bug',
        title: ticketId,
        status: 'in_progress',
        priority: 'P1',
        thread_seq: 1,
      }
      return sendJson(res, 200, {
        ok: true,
        ticket: { thread_seq: 1, ...t },
        threads: [],
        latest_handoff: null,
        durable_memories: [],
      })
    }
    if (path.match(/^\/v1\/control\/tickets\/[^/]+\/handoffs?$/) && method === 'POST') {
      const ticketId = decodeURIComponent(path.split('/')[4] ?? '')
      const body = await readJsonBody(req)
      const token = typeof body.fencing_token === 'number' ? body.fencing_token : undefined
      const rec = token !== undefined ? leasesByToken.get(token) : undefined
      if (!rec || rec.released || Date.now() > rec.expires_at_ms) {
        handoffSubmissions.push({ ticketId, fencingToken: token, ok: false, atMs: Date.now() })
        opts.onEvent?.(`handoff_stale:${ticketId}`)
        return sendJson(res, 409, {
          ok: false,
          code: 'STALE_FENCING_TOKEN',
          error: 'stale_fencing_token',
        })
      }
      handoffSubmissions.push({ ticketId, fencingToken: token, ok: true, atMs: Date.now() })
      opts.onEvent?.(`handoff_submitted:${ticketId}`)
      const hid = `ho-${handoffSeq++}`
      return sendJson(res, 200, {
        ok: true,
        thread_seq: Number(body.thread_seq ?? 2),
        handoff: {
          handoff_id: hid,
          ticket_id: ticketId,
          thread_seq: Number(body.thread_seq ?? 2),
          from_agent: body.from_agent,
          git_ref: body.git_ref ?? 'main@HEAD',
          base_commit: body.base_commit ?? 'abc1234',
          verified_facts: body.verified_facts ?? [],
          completed_steps: body.completed_steps ?? [],
          dead_ends: body.dead_ends ?? [],
          next_actions: body.next_actions ?? [],
          open_blockers: body.open_blockers ?? [],
          evidence_refs: body.evidence_refs ?? [],
          created_at: new Date().toISOString(),
        },
      })
    }
    if (path.match(/^\/v1\/control\/tickets\/[^/]+\/close$/) && method === 'POST') {
      const ticketId = decodeURIComponent(path.split('/')[4] ?? '')
      const body = await readJsonBody(req)
      const token = typeof body.fencing_token === 'number' ? body.fencing_token : undefined
      const rec = token !== undefined ? leasesByToken.get(token) : undefined
      if (rec) rec.released = true
      const t = ticketMap.get(ticketId)
      if (t) t.status = 'done'
      closedTickets.push(ticketId)
      opts.onEvent?.(`ticket_closed:${ticketId}`)
      return sendJson(res, 200, {
        ok: true,
        ticket: t ?? { ticket_id: ticketId, status: 'done' },
        lease_released: true,
      })
    }
    if (path.match(/^\/v1\/control\/tickets\/[^/]+$/) && method === 'PATCH') {
      const ticketId = decodeURIComponent(path.split('/')[4] ?? '')
      const body = await readJsonBody(req)
      const t = ticketMap.get(ticketId)
      if (t && typeof body.status === 'string') t.status = body.status
      return sendJson(res, 200, { ok: true, ticket: t ?? { ticket_id: ticketId } })
    }
    if (path === '/v1/control/loop-logs/batch' && method === 'POST') {
      const body = await readJsonBody(req)
      const logs = Array.isArray(body.logs) ? body.logs : []
      return sendJson(res, 200, {
        ok: true,
        accepted: logs.map((l: Record<string, unknown>) => String(l.log_id ?? 'log')),
        duplicates: [],
      })
    }
    if (path === '/v1/control/runs' && method === 'POST') {
      return sendJson(res, 200, { ok: true })
    }
    return sendJson(res, 404, { ok: false, error: `unhandled ${method} ${path}` })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    renewCounts,
    handoffSubmissions,
    closedTickets,
    releasedLocks,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('Patrol daemon lease renewal through post-executor steps & pre-rebuild handoff submission', () => {
  it('keeps lease heartbeat alive during slow hostVerify + hostDeploy and submits handoff BEFORE post-worktree CLI rebuild', async () => {
    const { repoDir } = createRepoWithOrigin()
    const events: string[] = []
    const mock = await startLeaseEnforcingControlServer({
      leaseWindowMs: 280,
      onEvent: (ev) => events.push(ev),
      tickets: [
        {
          ticket_id: 'TK-lease-post-exec-1',
          project_id: '_platform',
          env: 'production',
          type: 'sdk_bug',
          title: 'Fix CLI contract regression',
          description: 'Scoped repair with slow host verify and CLI rebuild',
          status: 'ready',
          priority: 'P1',
          thread_seq: 1,
          payload: {
            execution_mode: 'scoped_repair',
            workdir: repoDir,
          },
        },
      ],
    })

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-test',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: '_platform',
        inMemoryStore: true,
        leaseRenewalIntervalMs: 70,
        leaseTtlSeconds: 1,
        enforceEvidenceGateOnMock: true,
        agyRunner: async (inv) => {
          writeFileSync(join(inv.cwd!, 'fix-1.txt'), 'fixed\n', 'utf8')
          gitSync(inv.cwd!, ['add', 'fix-1.txt'])
          gitSync(inv.cwd!, ['commit', '-m', 'fix: ticket 1'])
          events.push('agy_done:TK-lease-post-exec-1')
          return {
            ok: true,
            verdict: 'passed',
            resolution: 'fixed',
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'scoped_repair',
            duration_ms: 40,
            tokens_in: 100,
            tokens_out: 50,
            cost_usd: 0.01,
            exit_code: 0,
            command: 'mock-agy',
            summary: 'Fixed CLI contract regression',
            verified_facts: ['commit created'],
            completed_steps: ['edit', 'commit'],
            dead_ends: [],
            next_actions: [],
            open_blockers: [],
            evidence_refs: ['vitest:pass'],
          }
        },
        hostVerifyRunner: async () => {
          events.push('host_verify_start')
          // Exceeds 280ms leaseWindowMs! Lease MUST keep renewing during hostVerify.
          await new Promise((r) => setTimeout(r, 420))
          events.push('host_verify_done')
          return { ok: true, exit_code: 0, command: 'vitest run', stdout: 'ok', stderr: '' }
        },
        hostDeployRunner: async () => {
          events.push('host_deploy_start')
          await new Promise((r) => setTimeout(r, 200))
          events.push('host_deploy_done')
          return { ok: true, worker_version_id: 'ver-123' }
        },
        syncMainRepoRunner: async (): Promise<PostWorktreeMainRepoSyncResult> => {
          events.push('sync_main_repo_start')
          await new Promise((r) => setTimeout(r, 350))
          events.push('sync_main_repo_done')
          return { synced: true, headAdvanced: true, cliRebuilt: true, cliBuildOk: true }
        },
      })

      expect(summary.ok).toBe(true)
      expect(summary.results[0]?.status).toBe('completed')
      expect(summary.results[0]?.ticket_status).toBe('done')
      expect(mock.handoffSubmissions).toHaveLength(1)
      expect(mock.handoffSubmissions[0]?.ok).toBe(true)
      expect(mock.renewCounts.get('ticket:TK-lease-post-exec-1') ?? 0).toBeGreaterThanOrEqual(4)

      const handoffIdx = events.indexOf('handoff_submitted:TK-lease-post-exec-1')
      const closeIdx = events.indexOf('ticket_closed:TK-lease-post-exec-1')
      const syncStartIdx = events.indexOf('sync_main_repo_start')
      expect(handoffIdx).toBeGreaterThan(-1)
      expect(closeIdx).toBeGreaterThan(handoffIdx)
      expect(syncStartIdx).toBeGreaterThan(closeIdx)
    } finally {
      await mock.close()
    }
  })

  it('submits each concurrent _platform ticket handoff immediately without STALE_FENCING_TOKEN even when post-worktree CLI rebuild is slow', async () => {
    const { repoDir } = createRepoWithOrigin()
    const events: string[] = []
    const mock = await startLeaseEnforcingControlServer({
      leaseWindowMs: 320,
      onEvent: (ev) => events.push(ev),
      tickets: [
        {
          ticket_id: 'TK-conc-1',
          project_id: '_platform',
          env: 'production',
          type: 'sdk_bug',
          title: 'Fix package A in packages/kit',
          description: 'First concurrent platform ticket',
          status: 'ready',
          priority: 'P1',
          thread_seq: 1,
          payload: {
            execution_mode: 'scoped_repair',
            workdir: repoDir,
            scope_key: '_platform:kit',
          },
        },
        {
          ticket_id: 'TK-conc-2',
          project_id: '_platform',
          env: 'production',
          type: 'sdk_bug',
          title: 'Fix package B in templates/tool-first',
          description: 'Second concurrent platform ticket',
          status: 'ready',
          priority: 'P1',
          thread_seq: 1,
          payload: {
            execution_mode: 'scoped_repair',
            workdir: repoDir,
            scope_key: '_platform:template',
          },
        },
      ],
    })

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-conc',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: '_platform',
        maxItems: 2,
        maxConcurrent: 2,
        inMemoryStore: true,
        leaseRenewalIntervalMs: 80,
        leaseTtlSeconds: 1,
        enforceEvidenceGateOnMock: true,
        agyRunner: async (inv) => {
          const isFirst = inv.ticket_id === 'TK-conc-1'
          // Ticket 2 finishes slightly after Ticket 1 so it rebases onto Ticket 1's push
          await new Promise((r) => setTimeout(r, isFirst ? 50 : 180))
          const fname = isFirst ? 'kit-fix.txt' : 'template-fix.txt'
          writeFileSync(join(inv.cwd!, fname), `${inv.ticket_id}\n`, 'utf8')
          gitSync(inv.cwd!, ['add', fname])
          gitSync(inv.cwd!, ['commit', '-m', `fix: ${inv.ticket_id}`])
          return {
            ok: true,
            verdict: 'passed',
            resolution: 'fixed',
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'scoped_repair',
            duration_ms: isFirst ? 50 : 180,
            tokens_in: 100,
            tokens_out: 50,
            cost_usd: 0.01,
            exit_code: 0,
            command: 'mock-agy',
            summary: `Fixed ${inv.ticket_id}`,
            verified_facts: ['commit created'],
            completed_steps: ['edit', 'commit'],
            dead_ends: [],
            next_actions: [],
            open_blockers: [],
            evidence_refs: ['vitest:pass'],
          }
        },
        hostVerifyRunner: async () => {
          // Longer than 320ms lease window so both tickets MUST renew during hostVerify & post-rebase verify
          await new Promise((r) => setTimeout(r, 380))
          return { ok: true, exit_code: 0, command: 'vitest run', stdout: 'ok', stderr: '' }
        },
        syncMainRepoRunner: async (): Promise<PostWorktreeMainRepoSyncResult> => {
          events.push('sync_main_repo_start')
          await new Promise((r) => setTimeout(r, 400))
          events.push('sync_main_repo_done')
          return { synced: true, headAdvanced: true, cliRebuilt: true, cliBuildOk: true }
        },
      })

      expect(summary.ok).toBe(true)
      expect(summary.results).toHaveLength(2)
      for (const r of summary.results) {
        expect(r.status).toBe('completed')
        expect(r.ticket_status).toBe('done')
      }
      expect(mock.handoffSubmissions).toHaveLength(2)
      expect(mock.handoffSubmissions.every((h) => h.ok)).toBe(true)

      // Whichever ticket finishes first MUST submit its handoff and close BEFORE any post-worktree rebuild starts
      const handoff1Idx = events.indexOf('handoff_submitted:TK-conc-1')
      const handoff2Idx = events.indexOf('handoff_submitted:TK-conc-2')
      const firstHandoffIdx = Math.min(handoff1Idx, handoff2Idx)
      const firstSyncIdx = events.indexOf('sync_main_repo_start')
      expect(handoff1Idx).toBeGreaterThan(-1)
      expect(handoff2Idx).toBeGreaterThan(-1)
      expect(firstSyncIdx).toBeGreaterThan(firstHandoffIdx)
    } finally {
      await mock.close()
    }
  })

  it('keeps lease heartbeat alive for action_item scoped_repair and submits handoff before post-worktree rebuild', async () => {
    const { repoDir } = createRepoWithOrigin()
    const events: string[] = []
    const mock = await startLeaseEnforcingControlServer({
      leaseWindowMs: 280,
      onEvent: (ev) => events.push(ev),
      actionItems: [
        {
          item_id: 'act-lease-1',
          project_id: '_platform',
          env: 'production',
          kind: 'sdk_bug',
          title: 'Action item CLI repair',
          summary: 'Action item with slow hostVerify and rebuild',
          severity: 'P1',
          autonomy_level: 'A2',
          status: 'open',
          dispatchable: true,
          ticket_id: 'TK-act-lease-1',
          payload: {
            execution_mode: 'scoped_repair',
            workdir: repoDir,
          },
        },
      ],
    })

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-act',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: '_platform',
        inMemoryStore: true,
        leaseRenewalIntervalMs: 70,
        leaseTtlSeconds: 1,
        enforceEvidenceGateOnMock: true,
        agyRunner: async (inv) => {
          writeFileSync(join(inv.cwd!, 'act-fix.txt'), 'fixed\n', 'utf8')
          gitSync(inv.cwd!, ['add', 'act-fix.txt'])
          gitSync(inv.cwd!, ['commit', '-m', 'fix: action item'])
          return {
            ok: true,
            verdict: 'passed',
            resolution: 'fixed',
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'scoped_repair',
            duration_ms: 40,
            tokens_in: 100,
            tokens_out: 50,
            cost_usd: 0.01,
            exit_code: 0,
            command: 'mock-agy',
            summary: 'Fixed action item',
            verified_facts: ['commit created'],
            completed_steps: ['edit', 'commit'],
            dead_ends: [],
            next_actions: [],
            open_blockers: [],
            evidence_refs: ['vitest:pass'],
          }
        },
        hostVerifyRunner: async () => {
          await new Promise((r) => setTimeout(r, 420))
          return { ok: true, exit_code: 0, command: 'vitest run', stdout: 'ok', stderr: '' }
        },
        syncMainRepoRunner: async (): Promise<PostWorktreeMainRepoSyncResult> => {
          events.push('sync_main_repo_start')
          await new Promise((r) => setTimeout(r, 200))
          events.push('sync_main_repo_done')
          return { synced: true, headAdvanced: true, cliRebuilt: true, cliBuildOk: true }
        },
      })

      expect(summary.ok).toBe(true)
      expect(summary.results[0]?.status).toBe('completed')
      expect(summary.results[0]?.ticket_status).toBe('done')
      expect(mock.handoffSubmissions).toHaveLength(1)
      expect(mock.handoffSubmissions[0]?.ok).toBe(true)

      const handoffIdx = events.indexOf('handoff_submitted:TK-act-lease-1')
      const syncStartIdx = events.indexOf('sync_main_repo_start')
      expect(handoffIdx).toBeGreaterThan(-1)
      expect(syncStartIdx).toBeGreaterThan(handoffIdx)
    } finally {
      await mock.close()
    }
  })
})
