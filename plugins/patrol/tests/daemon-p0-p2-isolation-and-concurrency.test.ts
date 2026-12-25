import { execFileSync } from 'node:child_process'
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgyDaemonInvocationAllowed,
  ClusterDispatchResult,
  ControlTicket,
  DashboardHttpClient,
  extractWorkerVersionIds,
  parseDaemonCliArgs,
  runDaemonTick,
} from '../src/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'aisaas-p0-p2-upg-'): string {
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

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Patrol Test',
      GIT_AUTHOR_EMAIL: 'patrol-test@example.com',
      GIT_COMMITTER_NAME: 'Patrol Test',
      GIT_COMMITTER_EMAIL: 'patrol-test@example.com',
    },
  }).trim()
}

function createLocalRepoWithOrigin(rootDir: string, defaultBranch = 'main'): {
  bareOriginDir: string
  repoDir: string
  initialSha: string
} {
  const bareOriginDir = join(rootDir, 'origin.git')
  const repoDir = join(rootDir, 'repo')
  mkdirSync(bareOriginDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })

  gitSync(bareOriginDir, ['init', '--bare', `-b`, defaultBranch])
  gitSync(repoDir, ['init', '-b', defaultBranch])
  gitSync(repoDir, ['config', 'user.name', 'Patrol Test'])
  gitSync(repoDir, ['config', 'user.email', 'patrol-test@example.com'])
  writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8')
  writeFileSync(join(repoDir, 'README.md'), '# Sample Repo\n', 'utf8')
  gitSync(repoDir, ['add', '.'])
  gitSync(repoDir, ['commit', '-m', 'chore: initial commit'])
  gitSync(repoDir, ['remote', 'add', 'origin', bareOriginDir])
  gitSync(repoDir, ['push', '-u', 'origin', defaultBranch])

  const initialSha = gitSync(repoDir, ['rev-parse', '--short', 'HEAD'])
  return { bareOriginDir, repoDir, initialSha }
}

interface MockServerState {
  tickets: Map<string, Record<string, unknown>>
  handoffs: Map<string, Record<string, unknown>[]>
  runs: Record<string, unknown>[]
  claimCalls: Array<{ ticket_id: string; body: Record<string, unknown> }>
  clusterDispatchCalls: Array<Record<string, unknown>>
}

async function startUpgradeMockServer(opts: {
  tickets: Array<Partial<ControlTicket> & { ticket_id: string; project_id: string; title: string }>
  clusterDispatches?: Record<string, ClusterDispatchResult | Record<string, unknown>>
}): Promise<{
  server: Server
  baseUrl: string
  state: MockServerState
  close: () => Promise<void>
}> {
  const now = new Date().toISOString()
  const state: MockServerState = {
    tickets: new Map(),
    handoffs: new Map(),
    runs: [],
    claimCalls: [],
    clusterDispatchCalls: [],
  }
  const locks = new Map<string, { lock_key: string; lease_id: string; fencing_token: number; released: boolean }>()
  let seq = 1

  for (const tk of opts.tickets) {
    state.tickets.set(tk.ticket_id, {
      type: 'bug',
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
    state.handoffs.set(tk.ticket_id, [])
  }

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
      const b = (body ?? {}) as Record<string, unknown>
      state.runs.push(b)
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
      if (!opts.clusterDispatches) return sendJson(res, 404, { error: 'not_found' })
      const b = (body ?? {}) as Record<string, unknown>
      state.clusterDispatchCalls.push(b)
      const matched = opts.clusterDispatches[String(b.ticket_id ?? '')]
      if (!matched) return sendJson(res, 404, { error: 'not_configured' })
      return sendJson(res, 200, matched)
    }
    if (method === 'PATCH' && /^\/v1\/control\/cluster\/dispatches\/[^/]+$/.test(pathname)) {
      return sendJson(res, 200, { ok: true })
    }

    const claimMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/claim$/)
    if (method === 'POST' && claimMatch) {
      const ticketId = decodeURIComponent(claimMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'not_found' })
      const b = (body ?? {}) as Record<string, unknown>
      state.claimCalls.push({ ticket_id: ticketId, body: b })
      const lockKey = `ticket:${ticketId}`
      const existing = locks.get(lockKey)
      if (existing && !existing.released) {
        return sendJson(res, 409, { error: 'lock_held', current_holder: existing })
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

    const closeMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/close$/)
    if (method === 'POST' && closeMatch) {
      const ticketId = decodeURIComponent(closeMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'not_found' })
      tk.status = 'done'
      const lock = locks.get(`ticket:${ticketId}`)
      let leaseReleased = false
      if (lock && !lock.released) {
        lock.released = true
        leaseReleased = true
      }
      return sendJson(res, 200, { ...tk, note_persisted: true, lease_released: leaseReleased })
    }

    const patchMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)$/)
    if (method === 'PATCH' && patchMatch) {
      const ticketId = decodeURIComponent(patchMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'not_found' })
      const b = (body ?? {}) as Record<string, unknown>
      if (b.status) tk.status = b.status
      return sendJson(res, 200, tk)
    }

    const ctxMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/context$/)
    if (method === 'GET' && ctxMatch) {
      const ticketId = decodeURIComponent(ctxMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'not_found' })
      const hos = state.handoffs.get(ticketId) ?? []
      return sendJson(res, 200, {
        ticket: tk,
        latest_handoff: hos.length > 0 ? hos[hos.length - 1] : null,
        threads: [],
        memories: [],
      })
    }

    const hoMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/handoffs$/)
    if (method === 'POST' && hoMatch) {
      const ticketId = decodeURIComponent(hoMatch[1]!)
      const tk = state.tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'not_found' })
      const ho = (body ?? {}) as Record<string, unknown>
      tk.thread_seq = Number(ho.thread_seq)
      state.handoffs.get(ticketId)?.push(ho)
      return sendJson(res, 201, ho)
    }

    if (method === 'POST' && pathname === '/v1/control/locks/release') {
      const b = (body ?? {}) as { lock_key: string }
      const existing = locks.get(b.lock_key)
      if (existing) existing.released = true
      return sendJson(res, 200, { ok: true, lock_key: b.lock_key, fencing_token: existing?.fencing_token ?? 1 })
    }

    if (method === 'POST' && pathname === '/v1/control/loop-logs/batch') {
      const b = (body ?? {}) as { logs?: Array<{ log_id: string }> }
      return sendJson(res, 200, { accepted: (b.logs ?? []).map((l) => l.log_id), duplicates: [] })
    }

    return sendJson(res, 404, { error: 'unhandled', pathname })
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

describe('Daemon P0-1, P0-2, P1-5, P2-6 upgrades', () => {
  it('P0-1: skips other-runner and human tickets without head-of-line blocking and processes subsequent local ticket even with maxItems=1', async () => {
    const tmpRoot = makeTempDir()
    const repoDir = join(tmpRoot, 'shopguard')
    mkdirSync(repoDir, { recursive: true })
    const appsJsonPath = join(tmpRoot, 'apps.json')
    writeFileSync(
      appsJsonPath,
      JSON.stringify({ apps: { shopguard: { app_id: 'shopguard', local_dir: repoDir } } }),
      'utf8',
    )

    const mock = await startUpgradeMockServer({
      tickets: [
        {
          ticket_id: 'TK-hol-mac-dispatch',
          project_id: 'shopguard',
          title: 'Scheduled for mac-01 via cluster dispatch',
          priority: 'P0',
          created_at: '2026-12-24T01:00:00.000Z',
        },
        {
          ticket_id: 'TK-hol-mac-assignee',
          project_id: 'shopguard',
          title: 'Explicitly assigned to mac-neon-high',
          priority: 'P0',
          assignee_agent_id: 'mac-neon-high',
          created_at: '2026-12-24T01:01:00.000Z',
        },
        {
          ticket_id: 'TK-hol-human-owner',
          project_id: 'shopguard',
          title: 'Assigned to human-owner',
          priority: 'P0',
          assignee_agent_id: 'human-owner',
          created_at: '2026-12-24T01:02:00.000Z',
        },
        {
          ticket_id: 'TK-hol-cloud-runner-target',
          project_id: 'shopguard',
          title: 'Local runner-01 ready ticket after other-runner tickets',
          priority: 'P1',
          created_at: '2026-12-24T01:03:00.000Z',
        },
      ],
      clusterDispatches: {
        'TK-hol-mac-dispatch': {
          ok: true,
          dispatched: false,
          reused: true,
          reason: 'already_dispatched_to_other_runner:mac-01',
          dispatch: {
            dispatch_id: 'disp-mac-1',
            ticket_id: 'TK-hol-mac-dispatch',
            selected_runner_id: 'mac-01',
            status: 'scheduled',
          },
        },
        'TK-hol-cloud-runner-target': {
          dispatch_id: 'disp-cloud-runner-1',
          ticket_id: 'TK-hol-cloud-runner-target',
          dispatched: true,
          env: 'production',
          status: 'running',
          selected_agent: { agent_id: 'cloud-runner-agy-coder-neon-01', runner_id: 'runner-01' },
        },
      },
    })

    const executedTickets: string[] = []
    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => {
      const m = inv.prompt.match(/ticket_id:\s*(\S+)/)
      if (m?.[1]) executedTickets.push(m[1])
      return {
        ok: true,
        verdict: 'passed' as const,
        resolution: 'fixed' as const,
        duration_ms: 120,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: `${inv.command}`,
        exit_code: 0,
        tokens_in: 100,
        tokens_out: 50,
        cost_usd: 0.001,
        summary: 'Fixed local ticket despite mac-01 tickets ahead in queue.',
        verified_facts: ['Executed local ticket'],
        completed_steps: ['verify_fix'],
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
        smokeUrl: 'https://shopguard.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: 'shopguard',
        maxItems: 1,
        maxConcurrent: 1,
        inMemoryStore: true,
        appsConfigPath: appsJsonPath,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.status).toBe('completed')
      expect(executedTickets).toEqual(['TK-hol-cloud-runner-target'])
      expect(agyRunner).toHaveBeenCalledTimes(1)
      expect(mock.state.claimCalls.map((c) => c.ticket_id)).toEqual(['TK-hol-cloud-runner-target'])
      expect(mock.state.tickets.get('TK-hol-cloud-runner-target')?.status).toBe('done')
      // Primary summary fields must point to the actually executed ticket, not the skipped head-of-line item
      expect(summary.ticket_id).toBe('TK-hol-cloud-runner-target')
      expect(summary.verdict).toBe('passed')
    } finally {
      await mock.close()
    }
  })

  it('P0-2 & P1-5: creates isolated /var/tmp/wt-tk-* worktree with node_modules symlink & TMPDIR=/var/tmp, records real git commit + Worker Version ID in Handoff, and cleans up in finally on both success and failure', async () => {
    const tmpRoot = makeTempDir()
    const { repoDir, initialSha } = createLocalRepoWithOrigin(tmpRoot, 'main')
    // Populate node_modules in main repo to verify safe symlinking
    mkdirSync(join(repoDir, 'node_modules', 'demo-pkg'), { recursive: true })
    writeFileSync(join(repoDir, 'node_modules', 'demo-pkg', 'index.js'), 'module.exports = 42\n', 'utf8')

    const appsJsonPath = join(tmpRoot, 'apps.json')
    writeFileSync(
      appsJsonPath,
      JSON.stringify({ apps: { shopguard: { app_id: 'shopguard', local_dir: repoDir } } }),
      'utf8',
    )

    const workerVersionId = 'ff2e0312-a87e-4eac-a056-e12eecd66e5c'
    const mock = await startUpgradeMockServer({
      tickets: [
        {
          ticket_id: 'TK-wt-success',
          project_id: 'shopguard',
          title: 'Ship SEO fix in isolated worktree',
          priority: 'P1',
        },
        {
          ticket_id: 'TK-wt-failure',
          project_id: 'shopguard',
          title: 'Trigger agy error to test finally worktree cleanup',
          priority: 'P2',
        },
      ],
    })

    const observedCwds: string[] = []
    let newCommitSha = ''

    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => {
      expect(inv.cwd).toBeTruthy()
      const wtCwd = inv.cwd!
      observedCwds.push(wtCwd)

      // Must be isolated under /var/tmp/wt-tk-* and NOT the main repo dir
      expect(wtCwd).toMatch(/^\/var\/tmp\/wt-tk-/)
      expect(wtCwd).not.toBe(repoDir)
      expect(existsSync(wtCwd)).toBe(true)
      expect(inv.env.TMPDIR).toBe('/var/tmp')
      expect(inv.prompt).toContain('隔离 worktree')
      expect(inv.prompt).toContain('严禁修改原主仓目录')

      // Safe symlink of node_modules is active inside worktree
      const wtNm = join(wtCwd, 'node_modules')
      expect(lstatSync(wtNm).isSymbolicLink()).toBe(true)
      expect(existsSync(join(wtNm, 'demo-pkg', 'index.js'))).toBe(true)

      if (inv.prompt.includes('TK-wt-failure')) {
        // Dirty the worktree then throw to verify finally still force-removes it
        writeFileSync(join(wtCwd, 'dirty-untracked.txt'), 'temp\n', 'utf8')
        throw new Error('simulated_agy_timeout')
      }

      // Make a real git commit inside the isolated worktree
      writeFileSync(join(wtCwd, 'seo-fix.txt'), 'canonical fixed\n', 'utf8')
      gitSync(wtCwd, ['add', 'seo-fix.txt'])
      gitSync(wtCwd, ['commit', '-m', 'fix(seo): update canonical tag'])
      newCommitSha = gitSync(wtCwd, ['rev-parse', '--short', 'HEAD'])

      return {
        ok: true,
        verdict: 'passed' as const,
        resolution: 'fixed' as const,
        duration_ms: 350,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: `${inv.command}`,
        exit_code: 0,
        tokens_in: 500,
        tokens_out: 180,
        cost_usd: 0.002,
        summary: `Deployed production Worker. Current Version ID: ${workerVersionId}`,
        verified_facts: ['Unit tests green and production 200 OK'],
        completed_steps: ['commit_and_deploy'],
        dead_ends: [],
        next_actions: [],
        open_blockers: [],
        evidence_refs: ['https://shopguard.com'],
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
        maxItems: 2,
        maxConcurrent: 1,
        inMemoryStore: true,
        appsConfigPath: appsJsonPath,
        agyRunner,
      })

      expect(observedCwds).toHaveLength(2)
      expect(newCommitSha).toBeTruthy()
      expect(newCommitSha).not.toBe(initialSha)

      // Both isolated worktrees MUST be removed in finally (success AND thrown error!)
      for (const wt of observedCwds) {
        expect(existsSync(wt)).toBe(false)
      }
      // Main repo MUST remain 100% clean, untouched, with node_modules intact and worktree list pruned
      expect(gitSync(repoDir, ['status', '--porcelain'])).toBe('')
      expect(existsSync(join(repoDir, 'seo-fix.txt'))).toBe(false)
      expect(existsSync(join(repoDir, 'node_modules', 'demo-pkg', 'index.js'))).toBe(true)
      const wtListLines = gitSync(repoDir, ['worktree', 'list', '--porcelain'])
        .split('\n')
        .filter((l) => l.startsWith('worktree '))
      expect(wtListLines).toHaveLength(1)

      // P1-5: Handoff MUST contain real base_commit, real git_ref, and Worker Version ID (zero hardcoded placeholders!)
      const handoffs = mock.state.handoffs.get('TK-wt-success') ?? []
      expect(handoffs).toHaveLength(1)
      const ho = handoffs[0]!
      expect(ho.base_commit).toBe(initialSha)
      expect(ho.git_ref).toBe(`main@${newCommitSha}`)
      expect(String(ho.base_commit)).not.toContain('sandbox-live')
      expect(String(ho.git_ref)).not.toContain('feat/live-daemon-runner')
      expect(ho.verified_facts).toEqual(
        expect.arrayContaining([
          `cloudflare_worker_version_id: ${workerVersionId}`,
          `git_commit: ${initialSha} -> ${newCommitSha} (main@${newCommitSha})`,
        ]),
      )
      expect(ho.evidence_refs).toEqual(
        expect.arrayContaining([`worker_version:${workerVersionId}`, `commit:${newCommitSha}`]),
      )

      // Control run metadata also received worker_version_ids and updated commit_sha
      const completedRun = mock.state.runs.find(
        (r) => r.ticket_id === 'TK-wt-success' && r.status === 'completed',
      )
      expect(completedRun?.commit_sha).toBe(newCommitSha)
      expect((completedRun?.metadata as Record<string, unknown>)?.worker_version_ids).toEqual([
        workerVersionId,
      ])

      // Also verify extractWorkerVersionIds across various wrangler/JSON formats
      expect(
        extractWorkerVersionIds({
          summary: 'Uploaded shopguard (Version ID: 30c5e194-1111-2222-3333-444455556666)',
          verified_facts: ['Worker Version ID: 60baa3e7-aaaa-bbbb-cccc-ddddeeeeffff'],
          completed_steps: [],
          evidence_refs: [],
        }),
      ).toEqual([
        '30c5e194-1111-2222-3333-444455556666',
        '60baa3e7-aaaa-bbbb-cccc-ddddeeeeffff',
      ])

      expect(summary.results).toHaveLength(2)
      expect(summary.results[0]?.status).toBe('completed')
      expect(summary.results[1]?.status).toBe('error')
    } finally {
      await mock.close()
    }
  })

  it('P2-6: supports --max-concurrent (default 2, 1=serial) with cross-project parallelism and strict per-project mutual exclusion', async () => {
    // CLI argument parsing contract
    const defaultParsed = parseDaemonCliArgs(['--once'], {})
    expect(defaultParsed.maxConcurrent).toBe(2)
    expect(defaultParsed.maxItems).toBe(2)

    const serialParsed = parseDaemonCliArgs(['--once', '--max-concurrent', '1'], {})
    expect(serialParsed.maxConcurrent).toBe(1)
    expect(serialParsed.maxItems).toBe(1)

    const customParsed = parseDaemonCliArgs(['--once', '--max-concurrent', '3', '--max-items', '6'], {})
    expect(customParsed.maxConcurrent).toBe(3)
    expect(customParsed.maxItems).toBe(6)

    expect(() => parseDaemonCliArgs(['--once', '--max-concurrent', '0'], {})).toThrow(
      /Invalid --max-concurrent/,
    )

    const tmpRoot = makeTempDir()
    const projADir = join(tmpRoot, 'proj-a')
    const projBDir = join(tmpRoot, 'proj-b')
    mkdirSync(projADir, { recursive: true })
    mkdirSync(projBDir, { recursive: true })
    const appsJsonPath = join(tmpRoot, 'apps.json')
    writeFileSync(
      appsJsonPath,
      JSON.stringify({
        apps: {
          shopguard: { app_id: 'shopguard', local_dir: projADir },
          rankcraft: { app_id: 'rankcraft', local_dir: projBDir },
        },
      }),
      'utf8',
    )

    const mock = await startUpgradeMockServer({
      tickets: [
        {
          ticket_id: 'TK-par-A1',
          project_id: 'shopguard',
          title: 'Project A task 1',
          priority: 'P0',
          created_at: '2026-12-24T01:00:00.000Z',
        },
        {
          ticket_id: 'TK-par-A2',
          project_id: 'shopguard',
          title: 'Project A task 2 (must wait for A1)',
          priority: 'P0',
          created_at: '2026-12-24T01:01:00.000Z',
        },
        {
          ticket_id: 'TK-par-B1',
          project_id: 'rankcraft',
          title: 'Project B task 1 (must run in parallel with A1)',
          priority: 'P1',
          created_at: '2026-12-24T01:02:00.000Z',
        },
      ],
    })

    let activeGlobal = 0
    let peakGlobal = 0
    const activeByProject = new Map<string, number>()
    const peakByProject = new Map<string, number>()

    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => {
      const projMatch = inv.prompt.match(/project_id:\s*(\S+)/)
      const proj = projMatch?.[1] ?? 'unknown'

      activeGlobal += 1
      peakGlobal = Math.max(peakGlobal, activeGlobal)
      const projActive = (activeByProject.get(proj) ?? 0) + 1
      activeByProject.set(proj, projActive)
      peakByProject.set(proj, Math.max(peakByProject.get(proj) ?? 0, projActive))

      // Hold long enough to guarantee overlap if cross-project concurrency works
      await new Promise((r) => setTimeout(r, 90))

      activeByProject.set(proj, (activeByProject.get(proj) ?? 1) - 1)
      activeGlobal -= 1

      return {
        ok: true,
        verdict: 'passed' as const,
        resolution: 'fixed' as const,
        duration_ms: 90,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: `${inv.command}`,
        exit_code: 0,
        tokens_in: 120,
        tokens_out: 40,
        cost_usd: 0.001,
        summary: `Completed ${proj} task.`,
        verified_facts: [`${proj} verified`],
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
        smokeUrl: 'https://shopguard.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: 'shopguard',
        maxItems: 3,
        maxConcurrent: 2,
        inMemoryStore: true,
        appsConfigPath: appsJsonPath,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.items_processed).toBe(3)
      expect(summary.results.every((r) => r.status === 'completed')).toBe(true)
      // Cross-project tasks (shopguard + rankcraft) ran concurrently!
      expect(peakGlobal).toBe(2)
      // Same-project tasks (shopguard A1 & A2) NEVER ran concurrently!
      expect(peakByProject.get('shopguard')).toBe(1)
      expect(peakByProject.get('rankcraft')).toBe(1)
    } finally {
      await mock.close()
    }
  })

  it('P0-2 & P2-6: supports subdir workdir (amazon-listing-audit) on origin/master with node_modules symlink and serial maxConcurrent=1 fallback', async () => {
    const tmpRoot = makeTempDir()
    const { repoDir, initialSha } = createLocalRepoWithOrigin(tmpRoot, 'master')
    const subAppDir = join(repoDir, 'amazon-listing-audit')
    mkdirSync(join(subAppDir, 'node_modules', 'astro-mock'), { recursive: true })
    writeFileSync(join(subAppDir, 'package.json'), '{"name":"rankcraft"}\n', 'utf8')
    writeFileSync(join(subAppDir, 'node_modules', 'astro-mock', 'index.js'), 'export default 1\n', 'utf8')
    gitSync(repoDir, ['add', 'amazon-listing-audit/package.json'])
    gitSync(repoDir, ['commit', '-m', 'chore: add amazon-listing-audit subdir'])
    gitSync(repoDir, ['push', 'origin', 'master'])
    const latestMasterSha = gitSync(repoDir, ['rev-parse', '--short', 'HEAD'])
    expect(latestMasterSha).not.toBe(initialSha)

    const appsJsonPath = join(tmpRoot, 'apps.json')
    writeFileSync(
      appsJsonPath,
      JSON.stringify({
        apps: {
          rankcraft: { app_id: 'rankcraft', local_dir: subAppDir },
          shopguard: { app_id: 'shopguard', local_dir: join(tmpRoot, 'non-git-dir') },
        },
      }),
      'utf8',
    )
    mkdirSync(join(tmpRoot, 'non-git-dir'), { recursive: true })

    const mock = await startUpgradeMockServer({
      tickets: [
        {
          ticket_id: 'TK-subdir-master',
          project_id: 'rankcraft',
          title: 'Subdir rankcraft ticket on origin/master',
          priority: 'P1',
        },
        {
          ticket_id: 'TK-serial-second',
          project_id: 'shopguard',
          title: 'Second project ticket under maxConcurrent=1',
          priority: 'P1',
        },
      ],
    })

    let active = 0
    let peak = 0
    let rankcraftWtCwd = ''

    const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => {
      active += 1
      peak = Math.max(peak, active)
      if (inv.prompt.includes('TK-subdir-master')) {
        rankcraftWtCwd = inv.cwd!
        expect(rankcraftWtCwd).toMatch(/^\/var\/tmp\/wt-tk-TK-subdir-master-.*\/amazon-listing-audit$/)
        expect(lstatSync(join(rankcraftWtCwd, 'node_modules')).isSymbolicLink()).toBe(true)
        expect(existsSync(join(rankcraftWtCwd, 'node_modules', 'astro-mock', 'index.js'))).toBe(true)
      }
      await new Promise((r) => setTimeout(r, 50))
      active -= 1
      return {
        ok: true,
        verdict: 'passed' as const,
        resolution: 'fixed' as const,
        duration_ms: 50,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: `${inv.command}`,
        exit_code: 0,
        tokens_in: 100,
        tokens_out: 40,
        cost_usd: 0.001,
        summary: 'Completed task cleanly.',
        verified_facts: ['Verified'],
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
        smokeUrl: 'https://rankcraft.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: 'rankcraft',
        maxItems: 2,
        maxConcurrent: 1,
        inMemoryStore: true,
        appsConfigPath: appsJsonPath,
        agyRunner,
      })

      expect(summary.ok).toBe(true)
      expect(summary.items_processed).toBe(2)
      expect(peak).toBe(1)
      expect(rankcraftWtCwd).toBeTruthy()
      expect(existsSync(rankcraftWtCwd)).toBe(false)
      const ho = (mock.state.handoffs.get('TK-subdir-master') ?? [])[0]!
      expect(ho.base_commit).toBe(latestMasterSha)
      expect(ho.git_ref).toBe(`master@${latestMasterSha}`)
      // Non-git fallback has zero hardcoded sandbox-live / feat/live-daemon-runner
      const ho2 = (mock.state.handoffs.get('TK-serial-second') ?? [])[0]!
      expect(ho2.base_commit).toBe('unknown')
      expect(ho2.git_ref).toBe('no-git-repo')
    } finally {
      await mock.close()
    }
  })
})
