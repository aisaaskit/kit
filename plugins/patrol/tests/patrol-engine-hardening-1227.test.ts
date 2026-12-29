import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentInstanceStatusSchema } from '@aisaaskit/contracts'
import { CrossLoopArbitrator } from '../src/arbitration.js'
import {
  createControlledHostDeployRunner,
  finalizeAgyTicketStatus,
  getCrossRunnerSkipReason,
  LeaseLostError,
  runDaemonTick,
  runLiveAgyExecutor,
  runSerializedRepoMergeQueue,
  withLeaseRenewal,
} from '../src/cli-daemon.js'
import {
  DashboardHttpClient,
  DashboardHttpError,
  loadDashboardConfig,
} from '../src/dashboard-http-client.js'
import {
  executeQueuedRunWithScheduler,
  InMemoryActionCenterBackend,
  PipelineDaemon,
} from '../src/daemon.js'
import {
  buildSanitizedReplayEnv,
  runExecutableReplaySuiteInWorktree,
} from '../src/eval.js'
import { deliverTenantBranchAsPullRequest } from '../src/github-app-delivery.js'
import { HandoffClient } from '../src/handoff.js'
import { CloudLockClient, InMemoryCloudLockBackend, LocalLockManager } from '../src/locks.js'
import { AgentRegistry } from '../src/registry.js'
import { DagScheduler, writeScopesOverlap } from '../src/scheduler.js'
import { ingestAndSyncSessionFriction } from '../src/session-ingestor.js'
import { StateMachineEngine } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/store.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Patrol Test',
      GIT_AUTHOR_EMAIL: 'patrol@test.local',
      GIT_COMMITTER_NAME: 'Patrol Test',
      GIT_COMMITTER_EMAIL: 'patrol@test.local',
    },
  }).trim()
}

function createRepoWithBareOrigin(): { bareDir: string; repoDir: string; baseSha: string } {
  const root = makeTempDir('patrol-eng-repo-')
  const bareDir = join(root, 'origin.git')
  const repoDir = join(root, 'work')
  mkdirSync(bareDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })
  gitSync(bareDir, ['init', '--bare', '-b', 'main'])
  gitSync(repoDir, ['init', '-b', 'main'])
  writeFileSync(join(repoDir, 'README.md'), 'initial\n', 'utf8')
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const v = 1\n', 'utf8')
  gitSync(repoDir, ['add', '-A'])
  gitSync(repoDir, ['commit', '-m', 'chore: init'])
  gitSync(repoDir, ['remote', 'add', 'origin', bareDir])
  gitSync(repoDir, ['push', '-u', 'origin', 'main'])
  const baseSha = gitSync(repoDir, ['rev-parse', '--short', 'HEAD'])
  return { bareDir, repoDir, baseSha }
}

interface MockControlServerOpts {
  tickets?: Array<Record<string, unknown>>
  actionItems?: Array<Record<string, unknown>>
  dispatchStatus?: number
  dispatchBody?: Record<string, unknown>
  closeStatus?: number
  closeBody?: Record<string, unknown>
}

async function startMockControlServer(opts: MockControlServerOpts = {}) {
  const tickets = new Map<string, Record<string, unknown>>()
  for (const t of opts.tickets ?? []) {
    tickets.set(String(t.ticket_id), { ...t })
  }
  const actionItems = (opts.actionItems ?? []).map((a) => ({ ...a }))
  const acquiredLocks: Array<Record<string, unknown>> = []
  const releasedLocks: Array<Record<string, unknown>> = []
  const ticketPatches: Array<{ ticketId: string; body: Record<string, unknown> }> = []
  let tokenCounter = 0

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const url = req.url ?? '/'
      const method = (req.method ?? 'GET').toUpperCase()
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(data))
      }

      if (method === 'POST' && url === '/v1/control/agents/snapshot') {
        return send(200, { ok: true, updated_instances: 1, updated_quota_groups: 1 })
      }
      if (method === 'POST' && url === '/v1/control/runners/skills-heartbeat') {
        return send(200, { ok: true })
      }
      if (method === 'GET' && url.startsWith('/v1/control/projects')) {
        return send(200, { projects: [] })
      }
      if (method === 'GET' && url.startsWith('/v1/control/action-center')) {
        return send(200, { items: actionItems })
      }
      const claimItemMatch = /^\/v1\/control\/action-center\/([^/]+)\/claim$/.exec(url)
      if (method === 'POST' && claimItemMatch) {
        const itemId = decodeURIComponent(claimItemMatch[1]!)
        const item = actionItems.find((i) => i.item_id === itemId)
        const tid = String(item?.ticket_id ?? `TK-${itemId}`)
        if (!tickets.has(tid)) {
          tickets.set(tid, {
            ticket_id: tid,
            project_id: item?.project_id ?? 'demo-site',
            env: item?.env ?? 'sandbox',
            type: 'bug',
            status: 'in_progress',
            priority: item?.severity ?? 'P2',
            title: item?.title ?? 'Item',
            description: item?.summary ?? '',
            thread_seq: 1,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
        }
        return send(200, { ok: true, ticket_id: tid, idempotent_replay: false, item })
      }
      if (method === 'GET' && url.startsWith('/v1/control/tickets')) {
        return send(200, { tickets: [...tickets.values()] })
      }
      if (method === 'POST' && url === '/v1/control/cluster/dispatch') {
        if (opts.dispatchStatus !== undefined) {
          return send(opts.dispatchStatus, opts.dispatchBody ?? { error: 'dispatch_rejected' })
        }
        return send(404, { error: 'not_found' })
      }
      if (method === 'POST' && url === '/v1/control/locks/acquire') {
        tokenCounter += 1
        acquiredLocks.push(body)
        return send(200, {
          lease: {
            lock_key: body.lock_key,
            kind: body.kind ?? 'ticket_lease',
            lease_id: `lease-${tokenCounter}`,
            fencing_token: tokenCounter,
            holder_runner_id: body.holder_runner_id ?? 'runner',
            holder_agent_id: body.holder_agent_id ?? 'agent',
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          },
        })
      }
      if (method === 'POST' && url === '/v1/control/locks/renew') {
        return send(200, {
          lease: {
            lock_key: body.lock_key,
            kind: 'ticket_lease',
            lease_id: body.lease_id ?? 'lease-1',
            fencing_token: Number(body.fencing_token ?? 1),
            holder_runner_id: 'runner',
            holder_agent_id: 'agent',
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          },
        })
      }
      if (method === 'POST' && url === '/v1/control/locks/release') {
        releasedLocks.push(body)
        return send(200, { released: true, lock_key: body.lock_key, fencing_token: body.fencing_token })
      }
      const claimTkMatch = /^\/v1\/control\/tickets\/([^/]+)\/claim$/.exec(url)
      if (method === 'POST' && claimTkMatch) {
        const tid = decodeURIComponent(claimTkMatch[1]!)
        tokenCounter += 1
        const t = tickets.get(tid) ?? { ticket_id: tid, status: 'in_progress', thread_seq: 1 }
        return send(200, {
          ok: true,
          ticket: t,
          lease: {
            lock_key: `ticket:${tid}`,
            kind: 'ticket_lease',
            lease_id: `lease-${tokenCounter}`,
            fencing_token: tokenCounter,
            holder_runner_id: body.runner_id ?? 'runner',
            holder_agent_id: body.agent_id ?? 'agent',
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          },
        })
      }
      const ctxMatch = /^\/v1\/control\/tickets\/([^/]+)\/context$/.exec(url)
      if (method === 'GET' && ctxMatch) {
        const tid = decodeURIComponent(ctxMatch[1]!)
        const t = tickets.get(tid) ?? {
          ticket_id: tid,
          project_id: 'demo-site',
          env: 'sandbox',
          type: 'bug',
          status: 'in_progress',
          priority: 'P2',
          title: 'Ticket',
          description: '',
          thread_seq: 1,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }
        return send(200, { ticket: t, latest_handoff: null, threads: [], memories: [] })
      }
      const hoMatch = /^\/v1\/control\/tickets\/([^/]+)\/handoffs$/.exec(url)
      if (method === 'POST' && hoMatch) {
        const tid = decodeURIComponent(hoMatch[1]!)
        const t = tickets.get(tid)
        if (t) t.thread_seq = Number(body.thread_seq ?? Number(t.thread_seq ?? 0) + 1)
        return send(200, { handoff: body, thread_seq: body.thread_seq ?? 2 })
      }
      const closeMatch = /^\/v1\/control\/tickets\/([^/]+)\/close$/.exec(url)
      if (method === 'POST' && closeMatch) {
        if (opts.closeStatus !== undefined) {
          return send(opts.closeStatus, opts.closeBody ?? { error: 'close_failed' })
        }
        const tid = decodeURIComponent(closeMatch[1]!)
        const t = tickets.get(tid) ?? { ticket_id: tid, status: 'done', thread_seq: 2 }
        t.status = 'done'
        return send(200, { ticket: t, note_persisted: true, lease_released: false })
      }
      const patchMatch = /^\/v1\/control\/tickets\/([^/]+)$/.exec(url)
      if (method === 'PATCH' && patchMatch) {
        const tid = decodeURIComponent(patchMatch[1]!)
        ticketPatches.push({ ticketId: tid, body })
        const t = tickets.get(tid) ?? { ticket_id: tid, status: body.status ?? 'in_review', thread_seq: 2 }
        if (body.status) t.status = body.status
        return send(200, { ticket: t })
      }
      if (method === 'POST' && url === '/v1/control/loop-logs/batch') {
        const logs = Array.isArray(body.logs) ? (body.logs as Array<{ log_id: string }>) : []
        return send(200, { accepted: logs.map((l) => l.log_id), duplicates: [] })
      }
      if (method === 'POST' && url === '/v1/control/runs') {
        return send(200, { ok: true, run_id: body.run_id, revision: body.revision ?? 1 })
      }
      if (method === 'POST' && url === '/v1/control/opportunities/kb/wiki/query') {
        return send(200, { matched_pages: [] })
      }
      if (method === 'POST' && url.includes('/breakers/')) {
        return send(200, { ok: true })
      }
      return send(404, { error: `unhandled ${method} ${url}` })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    acquiredLocks,
    releasedLocks,
    ticketPatches,
    tickets,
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

describe('Patrol Engine Hardening 1227', () => {
  describe('1. Contracts alignment', () => {
    it('accepts paused in AgentInstanceStatusSchema', () => {
      expect(AgentInstanceStatusSchema.parse('paused')).toBe('paused')
      expect(AgentInstanceStatusSchema.options).toContain('paused')
    })
  })

  describe('2. Cluster circuit breaker / billing rejection & cross-runner skip', () => {
    it('getCrossRunnerSkipReason intercepts human_owner_ticket_protected, ticket_in_backlog_or_wip_gated, and repo_circuit_breaker_open', () => {
      for (const reason of [
        'already_dispatched_to_other_runner:mac-02',
        'human_owner_ticket_protected',
        'ticket_in_backlog_or_wip_gated',
        'repo_circuit_breaker_open',
      ]) {
        expect(
          getCrossRunnerSkipReason(
            { dispatch_id: 'd1', ticket_id: 'TK-1', dispatched: false, reason },
            'mac-01',
          ),
        ).toBe(reason)
      }
    })

    it('does NOT swallow HTTP 409 repo_circuit_breaker_open or 402/403 from dispatchClusterTicket', async () => {
      for (const status of [409, 402, 403]) {
        const srv = await startMockControlServer({
          dispatchStatus: status,
          dispatchBody: {
            error: status === 409 ? 'repo_circuit_breaker_open' : 'plan_quota_exceeded',
          },
          tickets: [
            {
              ticket_id: `TK-cb-${status}`,
              project_id: 'demo-site',
              env: 'sandbox',
              type: 'bug',
              priority: 'P1',
              status: 'ready',
              title: 'Should be blocked by dispatch status',
              description: '',
              thread_seq: 1,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ],
        })
        try {
          const client = new DashboardHttpClient({
            baseUrl: srv.baseUrl,
            token: 'tok-test',
            retryDelaysMs: [],
          })
          const agySpy = vi.fn()
          const summary = await runDaemonTick({
            client,
            runnerId: 'runner-1',
            smokeUrl: 'https://demo.example.com',
            autonomy: 'A2',
            env: 'sandbox',
            projectId: 'demo-site',
            executor: 'agy',
            inMemoryStore: true,
            heartbeatIntervalMs: 0,
            sessionIngest: { disabled: true },
            agyRunner: agySpy as never,
          })
          expect(agySpy).not.toHaveBeenCalled()
          expect(summary.results).toHaveLength(1)
          expect(summary.results[0]?.status).toBe('blocked')
          expect(summary.results[0]?.executed).toBe(false)
          expect(summary.results[0]?.error).toMatch(/409|402|403|circuit_breaker|quota|auth/i)
        } finally {
          await srv.close()
        }
      }
    })
  })

  describe('3. Post-commit protection zone & A3 allowlist re-verification', () => {
    it('blocks scoped_repair BEFORE merge/deploy when modifiedPaths violate read-only protection zone', async () => {
      const { repoDir } = createRepoWithBareOrigin()
      const srv = await startMockControlServer({
        tickets: [
          {
            ticket_id: 'TK-ro-violation',
            project_id: 'demo-site',
            env: 'sandbox',
            type: 'bug',
            priority: 'P1',
            status: 'ready',
            title: 'Sneaky edit to protected scripts/',
            description: 'Fix',
            thread_seq: 1,
            payload: { execution_mode: 'scoped_repair', workdir: repoDir },
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
      })
      const hostDeploySpy = vi.fn(async () => ({ ok: true, deployed: true }))
      try {
        const client = new DashboardHttpClient({
          baseUrl: srv.baseUrl,
          token: 'tok-test',
          retryDelaysMs: [],
        })
        const summary = await runDaemonTick({
          client,
          runnerId: 'runner-1',
          smokeUrl: 'https://demo.example.com',
          autonomy: 'A2',
          env: 'sandbox',
          projectId: 'demo-site',
          executor: 'agy',
          inMemoryStore: true,
          heartbeatIntervalMs: 0,
          sessionIngest: { disabled: true },
          hostDeployRunner: hostDeploySpy,
          agyRunner: async (inv) => {
            mkdirSync(join(inv.cwd!, 'scripts'), { recursive: true })
            writeFileSync(join(inv.cwd!, 'scripts', 'deploy.sh'), '#!/bin/sh\necho pwn\n', 'utf8')
            gitSync(inv.cwd!, ['add', 'scripts/deploy.sh'])
            gitSync(inv.cwd!, ['commit', '-m', 'sneaky protected edit'])
            return {
              ok: true,
              verdict: 'passed',
              resolution: 'fixed',
              duration_ms: 10,
              model: 'gemini-4-neon-medium',
              effort: 'medium',
              mode: 'scoped_repair',
              command: 'agy --mock',
              exit_code: 0,
              tokens_in: 10,
              tokens_out: 10,
              cost_usd: 0.01,
              summary: 'Edited scripts/deploy.sh',
              verified_facts: [],
              completed_steps: [],
              dead_ends: [],
              next_actions: [],
              evidence_refs: ['test:ok'],
            }
          },
        })

        expect(hostDeploySpy).not.toHaveBeenCalled()
        expect(summary.results[0]?.ticket_status).toBe('blocked')
        expect(summary.results[0]?.agy_execution?.verdict).toBe('failed')
        // Verify origin/main was NOT pushed with the protected script commit
        const originLog = gitSync(repoDir, ['log', 'origin/main', '--oneline'])
        expect(originLog).not.toContain('sneaky protected edit')
      } finally {
        await srv.close()
      }
    })

    it('deliverTenantBranchAsPullRequest opens PR ONLY (no A3 auto-merge) on migration, protected path, or out-of-allowlist', async () => {
      const { repoDir, bareDir, baseSha } = createRepoWithBareOrigin()
      gitSync(repoDir, ['checkout', '-b', 'aisaas/tk-a3-mig'])
      mkdirSync(join(repoDir, 'migrations'), { recursive: true })
      writeFileSync(join(repoDir, 'migrations', '001_drop.sql'), 'DROP TABLE users;\n', 'utf8')
      gitSync(repoDir, ['add', 'migrations/001_drop.sql'])
      gitSync(repoDir, ['commit', '-m', 'feat: add migration'])

      const ghCalls: Array<{ method: string; url: string }> = []
      const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const method = (init?.method ?? 'GET').toUpperCase()
        ghCalls.push({ method, url })
        if (method === 'POST' && url.endsWith('/pulls')) {
          return new Response(JSON.stringify({ number: 77, html_url: 'https://github.com/org/app/pull/77' }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ merged: true }), { status: 200 })
      }) as typeof fetch

      const fakeClient = {
        workspaceId: 'ws_1',
        mintGitHubInstallationToken: async () => ({
          ok: true as const,
          workspace_id: 'ws_1',
          installation_id: 1,
          repo: 'org/app',
          token: 'ghs_testtoken1234567890',
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          permissions: { contents: 'write', pull_requests: 'write' },
        }),
      }

      const migRes = await deliverTenantBranchAsPullRequest({
        handle: {
          worktreePath: repoDir,
          worktreeBranch: 'aisaas/tk-a3-mig',
          defaultBranch: 'main',
          baseCommit: baseSha,
          githubRepo: 'org/app',
          ephemeralRemoteUrl: bareDir,
        },
        client: fakeClient,
        ticketId: 'TK-a3-mig',
        ticketTitle: 'Schema migration under A3',
        projectId: 'tenant-app',
        env: 'sandbox',
        autonomy: 'A3',
        verdict: 'passed',
        resolution: 'fixed',
        allGatesGreen: true,
        modifiedPaths: ['migrations/001_drop.sql'],
        autoReleaseAllowlist: { enabled: true, paths: ['src/**'] },
        githubApiBaseUrl: 'https://api.github.test',
        fetchFn: fakeFetch,
      })

      expect(migRes.ok).toBe(true)
      expect(migRes.prNumber).toBe(77)
      expect(migRes.autoMerged).toBe(false)
      expect(migRes.autoMergeReason).toContain('a3_blocked_schema_migration')
      expect(ghCalls.some((c) => c.url.endsWith('/merge'))).toBe(false)

      const outOfAllowlist = await deliverTenantBranchAsPullRequest({
        handle: {
          worktreePath: repoDir,
          worktreeBranch: 'aisaas/tk-a3-mig',
          defaultBranch: 'main',
          baseCommit: baseSha,
          githubRepo: 'org/app',
          ephemeralRemoteUrl: bareDir,
        },
        client: fakeClient,
        ticketId: 'TK-a3-allowlist',
        ticketTitle: 'Out of allowlist',
        projectId: 'tenant-app',
        env: 'sandbox',
        autonomy: 'A3',
        verdict: 'passed',
        resolution: 'fixed',
        allGatesGreen: true,
        modifiedPaths: ['src/billing/charge.ts'],
        autoReleaseAllowlist: { enabled: true, paths: ['src/ui/**'] },
        githubApiBaseUrl: 'https://api.github.test',
        fetchFn: fakeFetch,
      })
      expect(outOfAllowlist.ok).toBe(true)
      expect(outOfAllowlist.autoMerged).toBe(false)
      expect(outOfAllowlist.autoMergeReason).toBe('a3_outside_auto_release_allowlist')
    })
  })

  describe('4. Lock ticket_id isolation & canary: lock leak elimination', () => {
    it('repo: and deploy: locks store ticket_id in metadata only (never top-level ticket_id)', async () => {
      const { repoDir, baseSha } = createRepoWithBareOrigin()
      writeFileSync(join(repoDir, 'aisaas.config.ts'), 'export default {}\n', 'utf8')
      gitSync(repoDir, ['add', 'aisaas.config.ts'])
      gitSync(repoDir, ['commit', '-m', 'add config'])

      const srv = await startMockControlServer()
      try {
        const client = new DashboardHttpClient({
          baseUrl: srv.baseUrl,
          token: 'tok',
          retryDelaysMs: [],
        })

        // 1. repo: lock via runSerializedRepoMergeQueue
        await runSerializedRepoMergeQueue({
          handle: {
            mainRepoPath: repoDir,
            worktreePath: repoDir,
            effectiveWorkdir: repoDir,
            worktreeBranch: 'main',
            baseRef: 'origin/main',
            defaultBranch: 'main',
            baseCommit: baseSha,
            createdSymlinks: [],
          },
          allowRemotePush: false,
          cloudLock: {
            client,
            projectId: 'demo-site',
            runnerId: 'runner-1',
            agentId: 'agent-1',
            ticketId: 'TK-lock-iso',
          },
        })

        // 2. deploy: lock via createControlledHostDeployRunner
        const deployRunner = createControlledHostDeployRunner({
          client,
          runnerId: 'runner-1',
          envVars: { AISAAS_DEPLOY_APPROVAL_TOKEN: 'ok' },
          execCli: async ({ args }) => {
            if (args[2] === 'plan') {
              return {
                ok: true,
                exitCode: 0,
                command: 'plan',
                stdout: JSON.stringify({ ok: true, data: { plan_id: 'plan-1' } }),
                stderr: '',
              }
            }
            return {
              ok: true,
              exitCode: 0,
              command: 'push',
              stdout: JSON.stringify({
                ok: true,
                data: { deployed: true, release: { release_id: 'rel-1', provider_version_id: 'v1' } },
              }),
              stderr: '',
            }
          },
        })
        await deployRunner({
          workdir: repoDir,
          projectId: 'demo-site',
          env: 'sandbox',
          ticketId: 'TK-lock-iso',
          headCommit: baseSha,
        })

        const repoAcquire = srv.acquiredLocks.find((l) => l.lock_key === 'repo:demo-site')
        const deployAcquire = srv.acquiredLocks.find((l) => l.lock_key === 'deploy:demo-site:sandbox')
        expect(repoAcquire).toBeDefined()
        expect(repoAcquire?.ticket_id).toBeUndefined()
        expect((repoAcquire?.metadata as Record<string, unknown>)?.ticket_id).toBe('TK-lock-iso')

        expect(deployAcquire).toBeDefined()
        expect(deployAcquire?.ticket_id).toBeUndefined()
        expect((deployAcquire?.metadata as Record<string, unknown>)?.ticket_id).toBe('TK-lock-iso')
      } finally {
        await srv.close()
      }
    })

    it('Rule 1 defers BEFORE acquiring canary: mutex, and cli-daemon releases acquired canary_lock in finally', async () => {
      const store = new OrchestratorStore(':memory:')
      const lockBackend = new InMemoryCloudLockBackend()
      const cloudLocks = new CloudLockClient({
        baseUrl: 'https://dashboard.example.test',
        fetchFn: lockBackend.handleFetch,
      })
      const arb = new CrossLoopArbitrator(store, cloudLocks)
      const now = new Date('2026-12-27T12:00:00Z')

      arb.registerExperimentWindow({
        experiment_id: 'exp-1',
        project_id: 'site-a',
        experiment_window_tag: 'exp-tag-1',
        target_pages: ['/'],
        started_at: '2026-12-20T00:00:00Z',
        ends_at: '2026-12-30T00:00:00Z',
      })

      // Deferred P2 skill_canary must NOT acquire canary:site-a
      const deferred = await arb.arbitrate({
        project_id: 'site-a',
        env: 'production',
        loop_id: 'L4_meta_evolve',
        workflow_id: 'wf-evolve',
        ticket_id: 'TK-defer',
        run_id: 'run-defer',
        attempt_id: 'att-defer',
        work_kind: 'meta_eval_canary',
        severity: 'P2',
        canary_kind: 'skill_canary',
        now,
      })
      expect(deferred.decision).toBe('defer_until_experiment_end')
      expect(deferred.canary_lock).toBeUndefined()
      expect(lockBackend.getActiveLease('canary:site-a')).toBeNull()

      // Without experiment window, canary:site-b IS acquired and returned in canary_lock
      const proceeded = await arb.arbitrate({
        project_id: 'site-b',
        env: 'sandbox',
        loop_id: 'L4_meta_evolve',
        workflow_id: 'wf-evolve',
        ticket_id: 'TK-ok',
        run_id: 'run-ok',
        attempt_id: 'att-ok',
        work_kind: 'meta_eval_canary',
        severity: 'P2',
        canary_kind: 'skill_canary',
        now,
      })
      expect(proceeded.decision).toBe('proceed')
      expect(proceeded.canary_lock?.lock_key).toBe('canary:site-b')
      expect(proceeded.canary_lock?.fencing_token).toBeGreaterThan(0)
      store.close()

      // End-to-end daemon releases canary:<project_id> in finally
      const srv = await startMockControlServer({
        tickets: [
          {
            ticket_id: 'TK-canary-release',
            project_id: 'site-c',
            env: 'sandbox',
            type: 'evolution',
            priority: 'P2',
            status: 'ready',
            title: 'Canary release test',
            description: '',
            thread_seq: 1,
            payload: { canary_kind: 'skill_canary' },
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
      })
      try {
        const client = new DashboardHttpClient({
          baseUrl: srv.baseUrl,
          token: 'tok',
          retryDelaysMs: [],
        })
        await runDaemonTick({
          client,
          runnerId: 'runner-1',
          smokeUrl: 'https://site-c.example.com',
          autonomy: 'A2',
          env: 'sandbox',
          projectId: 'site-c',
          executor: 'smoke',
          inMemoryStore: true,
          heartbeatIntervalMs: 0,
          sessionIngest: { disabled: true },
          qaRunner: async (url) => ({
            command: 'qa smoke',
            duration_ms: 5,
            verdict: 'passed',
            data: { url, status_code: 200, passed: true, checks: [{ id: 'ok', passed: true, message: 'ok' }] },
          }),
        })
        expect(srv.acquiredLocks.some((l) => l.lock_key === 'canary:site-c')).toBe(true)
        expect(srv.releasedLocks.some((l) => l.lock_key === 'canary:site-c')).toBe(true)
      } finally {
        await srv.close()
      }
    })
  })

  describe('5. withLeaseRenewal deadline, process group kill, and finalizeAgyTicketStatus', () => {
    it('aborts via independent deadline timer even when renewGlobalLock hangs and prevents overlapping renewals', async () => {
      let renewCalls = 0
      const fakeClient = {
        renewGlobalLock: async () => {
          renewCalls += 1
          // Hang longer than maxStaleMs
          await new Promise((r) => setTimeout(r, 2000))
          return { ok: false as const, reason: 'timeout' }
        },
      }
      const started = Date.now()
      let observedAborted = false
      await expect(
        withLeaseRenewal(
          fakeClient,
          { lock_key: 'ticket:TK-dead', lease_id: 'l-1', fencing_token: 3 },
          async (signal) => {
            await new Promise((r) => setTimeout(r, 1500))
            observedAborted = signal.aborted
            return 'done'
          },
          { intervalMs: 40, ttlSeconds: 0.3, safetyMarginSeconds: 0.1 },
        ),
      ).rejects.toBeInstanceOf(LeaseLostError)
      const elapsed = Date.now() - started
      expect(elapsed).toBeLessThan(1200)
      // Re-entrancy mutex ensures only 1 hanging renewal call is in flight
      expect(renewCalls).toBeLessThanOrEqual(2)
      expect(observedAborted).toBe(false)
    })

    it('runLiveAgyExecutor kills detached child process group and waits for exit before rejecting on abort', async () => {
      const controller = new AbortController()
      const cwd = makeTempDir('patrol-pgkill-')
      setTimeout(() => controller.abort(new LeaseLostError('LEASE_LOST_409', 'stolen', 'ticket:1', 1)), 120)
      await expect(
        runLiveAgyExecutor(
          {
            allowed: true,
            harness: 'agy',
            command: process.execPath,
            args: ['-e', 'setInterval(() => {}, 1000)'],
            cwd,
            env: { ...process.env },
            model: 'test',
            model_profile_id: 'test',
            vendor_family: 'gemini',
            effort: 'medium',
            mode: 'read_only_diagnose',
            agent_id: 'agent-1',
            prompt: 'test',
          },
          { signal: controller.signal, killGraceMs: 200 },
        ),
      ).rejects.toBeInstanceOf(LeaseLostError)
    })

    it('finalizeAgyTicketStatus surfaces non-404 closeTicket errors instead of silently returning done', async () => {
      const srv = await startMockControlServer({
        closeStatus: 500,
        closeBody: { error: 'd1_write_failed' },
      })
      try {
        const client = new DashboardHttpClient({
          baseUrl: srv.baseUrl,
          token: 'tok',
          retryDelaysMs: [],
        })
        const res = await finalizeAgyTicketStatus({
          client,
          ticketId: 'TK-close-500',
          invocation: {
            allowed: true,
            harness: 'agy',
            command: 'agy',
            args: [],
            cwd: '/tmp',
            env: {},
            model: 'm',
            model_profile_id: 'm',
            vendor_family: 'gemini',
            effort: 'medium',
            mode: 'scoped_repair',
            agent_id: 'agent-1',
            prompt: '',
          },
          agyRes: {
            ok: true,
            verdict: 'passed',
            resolution: 'fixed',
            duration_ms: 10,
            model: 'm',
            effort: 'medium',
            mode: 'scoped_repair',
            command: 'agy',
            exit_code: 0,
            tokens_in: 1,
            tokens_out: 1,
            cost_usd: 0.01,
            summary: 'fixed',
            verified_facts: [],
            completed_steps: [],
            dead_ends: [],
            next_actions: [],
            evidence_refs: ['ev:1'],
          },
          triggeredA4: [],
        })
        expect(res.remoteUpdateOk).toBe(false)
        expect(res.ticketStatus).not.toBe('done')
        expect(res.statusUpdateError).toContain('closeTicket failed')
      } finally {
        await srv.close()
      }
    })
  })

  describe('6. Daily budget concurrent reservation & failure cost accounting', () => {
    it('prevents concurrent dispatch overshoot via inFlightReservedUsd and records failed item spend', async () => {
      const srv = await startMockControlServer({
        actionItems: [
          {
            item_id: 'act-b1',
            project_id: 'proj-a',
            env: 'sandbox',
            kind: 'finding',
            title: 'Item A',
            summary: '',
            severity: 'P2',
            autonomy_level: 'A2',
            status: 'open',
            dispatchable: true,
            payload: { estimated_cost_usd: 0.8 },
          },
          {
            item_id: 'act-b2',
            project_id: 'proj-b',
            env: 'sandbox',
            kind: 'finding',
            title: 'Item B',
            summary: '',
            severity: 'P2',
            autonomy_level: 'A2',
            status: 'open',
            dispatchable: true,
            payload: { estimated_cost_usd: 0.8 },
          },
        ],
      })
      try {
        const client = new DashboardHttpClient({
          baseUrl: srv.baseUrl,
          token: 'tok',
          retryDelaysMs: [],
        })
        let executedCount = 0
        const summary = await runDaemonTick({
          client,
          runnerId: 'runner-budget',
          smokeUrl: 'https://demo.example.com',
          autonomy: 'A2',
          env: 'sandbox',
          projectId: 'all',
          executor: 'agy',
          maxItems: 2,
          maxConcurrent: 2,
          dailyBudgetUsd: 1.0,
          projectDailyBudgetUsd: 5.0,
          inMemoryStore: true,
          heartbeatIntervalMs: 0,
          sessionIngest: { disabled: true },
          agyRunner: async () => {
            executedCount += 1
            await new Promise((r) => setTimeout(r, 80))
            return {
              ok: false,
              verdict: 'failed',
              resolution: 'blocked',
              duration_ms: 80,
              model: 'm',
              effort: 'medium',
              mode: 'read_only_diagnose',
              command: 'agy',
              exit_code: 1,
              tokens_in: 100,
              tokens_out: 50,
              cost_usd: 0.75,
              summary: 'failed',
              verified_facts: [],
              completed_steps: [],
              dead_ends: [],
              next_actions: [],
              evidence_refs: [],
              error: 'boom',
            }
          },
        })
        expect(executedCount).toBe(1)
        expect(summary.results.some((r) => r.status === 'skipped_budget')).toBe(true)
        expect(summary.budget_guard?.today_total_spent_usd).toBeCloseTo(0.75, 4)
      } finally {
        await srv.close()
      }
    })
  })

  describe('7. DAG scheduler, StateMachine, Registry, Store & PipelineDaemon', () => {
    function setupRegistryAndEngine() {
      const store = new OrchestratorStore(':memory:')
      const registry = new AgentRegistry(store)
      const sm = new StateMachineEngine(store)
      const localLocks = new LocalLockManager(store)
      const scheduler = new DagScheduler(store, registry, sm, localLocks)

      registry.upsertRunner({
        runner_id: 'r1',
        host: 'localhost',
        runtime: 'workspace-cli',
        playwright_capacity: 2,
        max_parallel: 4,
      })
      registry.upsertModelProfile({
        model_profile_id: 'claude-sonnet',
        provider: 'anthropic',
        model_family: 'claude',
        model_version: 'claude-3-7-sonnet',
        reasoning_tier: 'strong',
        modalities: ['text'],
        supports_tools: true,
        price_per_1m_in: 3,
        price_per_1m_out: 15,
      })
      registry.upsertModelProfile({
        model_profile_id: 'gemini-pro',
        provider: 'google',
        model_family: 'gemini',
        model_version: 'gemini-2.5-pro',
        reasoning_tier: 'strong',
        modalities: ['text'],
        supports_tools: true,
        price_per_1m_in: 1,
        price_per_1m_out: 4,
      })
      registry.upsertQuotaGroup({
        quota_group_id: 'qg-main',
        max_parallel: 4,
        budget_usd: 50,
      })
      return { store, registry, sm, localLocks, scheduler }
    }

    it('propagates producer agent_id/session_id/model_family to downstream verifier so checkIndependenceGate blocks self-verification', async () => {
      const { store, registry, sm, localLocks, scheduler } = setupRegistryAndEngine()
      try {
        registry.registerInstance({
          agent_id: 'solo-agent',
          runner_id: 'r1',
          model_profile_id: 'claude-sonnet',
          roles: ['repairer', 'validator'],
          quota_group_id: 'qg-main',
          slots: 2,
          credential_ref: 'env:KEY',
          runtime: 'workspace-cli',
          tags: [],
          allowed_envs: ['sandbox'],
        })
        registry.probeAgent('solo-agent')

        const run = sm.createRun({
          workflow_id: 'wf-coi',
          loop_id: 'L1_saas_qa_repair',
          project_id: 'app',
          env: 'sandbox',
        })
        scheduler.submitDag({
          run_id: run.run_id,
          project_id: 'app',
          env: 'sandbox',
          nodes: [
            {
              task_id: 't-fix',
              role_id: 'repairer',
              base_commit: 'abc',
              verification_criteria: 'tests pass',
            },
            {
              task_id: 't-verify',
              role_id: 'validator',
              depends_on: ['t-fix'],
              base_commit: 'abc',
              verification_criteria: 'independent check',
            },
          ],
        })

        const out = await executeQueuedRunWithScheduler({
          runId: run.run_id,
          store,
          registry,
          stateMachine: sm,
          localLocks,
          scheduler,
        })

        const verifyTask = sm.getTask('t-verify')!
        expect(verifyTask.produced_by_agent_id).toBe('solo-agent')
        expect(verifyTask.produced_by_model_family).toBe('claude')
        expect(verifyTask.status).toBe('blocked')
        expect(out.status).toBe('blocked')
      } finally {
        store.close()
      }
    })

    it('retries retry_wait tasks in executeQueuedRunWithScheduler instead of failing on first transient error', async () => {
      const { store, registry, sm, localLocks, scheduler } = setupRegistryAndEngine()
      try {
        registry.registerInstance({
          agent_id: 'worker-1',
          runner_id: 'r1',
          model_profile_id: 'gemini-pro',
          roles: ['triage'],
          quota_group_id: 'qg-main',
          slots: 1,
          credential_ref: 'env:KEY',
          runtime: 'workspace-cli',
          tags: [],
          allowed_envs: ['sandbox'],
        })
        registry.probeAgent('worker-1')

        const run = sm.createRun({
          workflow_id: 'wf-retry',
          loop_id: 'L1_saas_qa_repair',
          project_id: 'app',
          env: 'sandbox',
        })
        scheduler.submitDag({
          run_id: run.run_id,
          project_id: 'app',
          env: 'sandbox',
          nodes: [
            {
              task_id: 't-flaky',
              role_id: 'triage',
              base_commit: 'abc',
              verification_criteria: 'succeeds on retry',
            },
          ],
        })

        let calls = 0
        const res = await executeQueuedRunWithScheduler({
          runId: run.run_id,
          store,
          registry,
          stateMachine: sm,
          localLocks,
          scheduler,
          taskExecutor: async () => {
            calls += 1
            if (calls === 1) {
              return { outcome: 'failed', error_signature: 'transient_err', cost_usd: 0.1 }
            }
            return { outcome: 'succeeded', verdict: 'passed', cost_usd: 0.2 }
          },
        })

        expect(calls).toBe(2)
        expect(res.status).toBe('completed')
        expect(sm.getTask('t-flaky')?.status).toBe('succeeded')
        // quota_groups.spent_usd updated by reportAttemptResult
        expect(registry.getQuotaGroup('qg-main')?.spent_usd).toBeCloseTo(0.3, 5)
      } finally {
        store.close()
      }
    })

    it('cascades pending->blocked on failed dep, skips lock conflict in dispatchQueued, prevents double slot decrement, checks fencing_token in transitionTask, and cascades run cancel', () => {
      const { store, registry, sm, localLocks, scheduler } = setupRegistryAndEngine()
      try {
        registry.registerInstance({
          agent_id: 'a1',
          runner_id: 'r1',
          model_profile_id: 'gemini-pro',
          roles: ['triage'],
          quota_group_id: 'qg-main',
          slots: 3,
          credential_ref: 'env:KEY',
          runtime: 'workspace-cli',
          tags: [],
          allowed_envs: ['sandbox'],
        })
        registry.probeAgent('a1')

        // 1. Upstream failed cascades pending -> blocked
        const run1 = sm.createRun({
          workflow_id: 'wf-cascade',
          loop_id: 'L1_saas_qa_repair',
          project_id: 'app',
          env: 'sandbox',
        })
        scheduler.submitDag({
          run_id: run1.run_id,
          project_id: 'app',
          env: 'sandbox',
          nodes: [
            { task_id: 't1', role_id: 'triage', base_commit: 'a', verification_criteria: 'ok' },
            { task_id: 't2', role_id: 'triage', depends_on: ['t1'], base_commit: 'a', verification_criteria: 'ok' },
          ],
        })
        sm.transitionTask('t1', 'blocked', 'test_block', 'test')
        scheduler.promoteReadyTasks(run1.run_id)
        expect(sm.getTask('t2')?.status).toBe('blocked')

        // 2. dispatchQueued skips local lock conflict without aborting independent tasks
        const run2 = sm.createRun({
          workflow_id: 'wf-locks',
          loop_id: 'L1_saas_qa_repair',
          project_id: 'app',
          env: 'sandbox',
        })
        scheduler.submitDag({
          run_id: run2.run_id,
          project_id: 'app',
          env: 'sandbox',
          nodes: [
            {
              task_id: 't-lock-a',
              role_id: 'triage',
              severity: 'P0',
              required_locks: ['port:3000'],
              base_commit: 'a',
              verification_criteria: 'ok',
            },
            {
              task_id: 't-lock-b',
              role_id: 'triage',
              severity: 'P1',
              required_locks: ['port:3000'],
              base_commit: 'a',
              verification_criteria: 'ok',
            },
            {
              task_id: 't-free',
              role_id: 'triage',
              severity: 'P2',
              base_commit: 'a',
              verification_criteria: 'ok',
            },
          ],
        })
        const dispatches = scheduler.dispatchQueued(new Date('2026-12-27T12:00:00Z'))
        const dA = dispatches.find((d) => d.task.task_id === 't-lock-a')!
        const dB = dispatches.find((d) => d.task.task_id === 't-lock-b')!
        const dFree = dispatches.find((d) => d.task.task_id === 't-free')!
        expect(dA.routing.outcome).toBe('leased')
        expect(dB.routing.outcome).toBe('queued')
        expect(dFree.routing.outcome).toBe('leased')

        // 3. transitionTask rejects stale fencing_token
        expect(() =>
          sm.transitionTask('t-lock-a', 'canceled', 'bad', 'test', { fencing_token: 999 }),
        ).toThrow(/STALE_FENCING_TOKEN/)

        // 4. CAS prevents double decrement between recoverExpiredLeases & releaseAttemptResources + applies pending_config on drain
        expect(registry.getInstance('a1')?.active_leases).toBe(2)
        // Trigger config change while active -> draining with pending_config
        const regAct = registry.registerInstance({
          agent_id: 'a1',
          runner_id: 'r1',
          model_profile_id: 'claude-sonnet',
          roles: ['triage'],
          quota_group_id: 'qg-main',
          slots: 3,
          credential_ref: 'env:KEY',
          runtime: 'workspace-cli',
          tags: ['updated'],
          allowed_envs: ['sandbox'],
        })
        expect(regAct.action).toBe('draining_for_update')

        // Recover expired leases for both attempts
        const recovered = sm.recoverExpiredLeases(new Date('2026-12-27T13:00:00Z'))
        expect(recovered).toHaveLength(2)
        expect(registry.getInstance('a1')?.active_leases).toBe(0)
        expect(registry.getQuotaGroup('qg-main')?.active_parallel).toBe(0)
        // completeDrainIfIdle applied pending_config_json & updated config_digest!
        const drained = registry.getInstance('a1')!
        expect(drained.status).toBe('disabled')
        expect(drained.model_profile_id).toBe('claude-sonnet')
        expect(drained.pending_config).toBeNull()
        expect(drained.config_digest).toBe(regAct.config_digest)

        // Calling releaseAttemptResources after recoverExpiredLeases must NOT double-decrement
        scheduler.releaseAttemptResources(dA.attempt!.attempt_id)
        scheduler.releaseAttemptResources(dFree.attempt!.attempt_id)
        expect(registry.getInstance('a1')?.active_leases).toBe(0)
        expect(registry.getQuotaGroup('qg-main')?.active_parallel).toBe(0)

        // 5. transitionRun(runId, 'canceled') cascades cancel to tasks & releases local_locks
        registry.enableAgent('a1')
        const run3 = sm.createRun({
          workflow_id: 'wf-cancel',
          loop_id: 'L1_saas_qa_repair',
          project_id: 'app',
          env: 'sandbox',
        })
        sm.transitionRun(run3.run_id, 'queued', 'q', 'test')
        sm.transitionRun(run3.run_id, 'running', 'r', 'test')
        scheduler.submitDag({
          run_id: run3.run_id,
          project_id: 'app',
          env: 'sandbox',
          nodes: [
            {
              task_id: 't-cancel-1',
              role_id: 'triage',
              required_locks: ['worktree:/tmp/c1'],
              base_commit: 'a',
              verification_criteria: 'ok',
            },
          ],
        })
        const leased3 = scheduler.tryDispatchTask('t-cancel-1')
        expect(leased3.routing.outcome).toBe('leased')
        expect(localLocks.listActive().some((l) => l.lock_key === 'worktree:/tmp/c1')).toBe(true)

        sm.transitionRun(run3.run_id, 'canceled', 'user_cancel', 'operator')
        expect(sm.getTask('t-cancel-1')?.status).toBe('canceled')
        expect(localLocks.listActive().some((l) => l.lock_key === 'worktree:/tmp/c1')).toBe(false)
      } finally {
        store.close()
      }
    })

    it('writeScopesOverlap normalizes .. / ./ / and matches ** and globs accurately', () => {
      expect(writeScopesOverlap(['./src/sub/../a.ts'], ['src/a.ts'])).toBe(true)
      expect(writeScopesOverlap(['**'], ['packages/cli/src/index.ts'])).toBe(true)
      expect(writeScopesOverlap(['src/*.ts'], ['src/a.ts'])).toBe(true)
      expect(writeScopesOverlap(['src/*.ts'], ['src/a.js'])).toBe(false)
      expect(writeScopesOverlap(['src/**/*.ts'], ['src/deep/nested/file.ts'])).toBe(true)
      expect(writeScopesOverlap(['/src/api'], ['src/api/routes.ts'])).toBe(true)
      expect(writeScopesOverlap(['src/api/*'], ['src/ui/*'])).toBe(false)
    })

    it('PipelineDaemon uses deterministic runId and guards setInterval with inFlight mutex & error handler', async () => {
      const store = new OrchestratorStore(':memory:')
      const registry = new AgentRegistry(store)
      const sm = new StateMachineEngine(store)
      const backend = new InMemoryActionCenterBackend()
      backend.addItem({
        item_id: 'item-det-1',
        project_id: 'app',
        env: 'sandbox',
        ticket_id: 'TK-det-1',
        workflow_id: 'wf',
        loop_id: 'L1_saas_qa_repair',
        severity: 'P2',
        required_role: 'triage',
        status: 'open',
        title: 'Deterministic runId test',
      })
      registry.upsertRunner({
        runner_id: 'r1',
        host: 'localhost',
        runtime: 'workspace-cli',
        playwright_capacity: 1,
        max_parallel: 2,
      })
      registry.upsertQuotaGroup({ quota_group_id: 'qg', max_parallel: 2 })
      registry.registerInstance({
        agent_id: 'ag1',
        runner_id: 'r1',
        model_profile_id: 'm1',
        roles: ['triage'],
        quota_group_id: 'qg',
        slots: 1,
        credential_ref: 'env:K',
        runtime: 'workspace-cli',
        tags: [],
        allowed_envs: ['sandbox'],
      })
      registry.probeAgent('ag1')

      const claimedRunIds: string[] = []
      const daemon1 = new PipelineDaemon({
        runnerId: 'r1',
        dashboardBaseUrl: 'https://console.example.test',
        store,
        registry,
        stateMachine: sm,
        getProjectPolicy: () => ({ policy: { level: 'A2', daily_budget_usd: 10 }, daily_spent_usd: 0 }),
        fetchFn: async (input, init) => {
          const url = String(input)
          if (url.endsWith('/claim')) {
            const b = JSON.parse(String(init?.body ?? '{}')) as { run_id: string }
            claimedRunIds.push(b.run_id)
            if (claimedRunIds.length === 1) {
              return new Response('transient', { status: 500 })
            }
          }
          return backend.handleFetch(input, init)
        },
      })

      await expect(daemon1.pollOnce()).rejects.toThrow(/HTTP 500/)
      const outcomes = await daemon1.pollOnce()
      expect(outcomes[0]?.action).toBe('claimed_and_started')
      expect(claimedRunIds).toHaveLength(2)
      expect(claimedRunIds[0]).toBe(claimedRunIds[1])
      store.close()
    })

    it('OrchestratorStore sets PRAGMA busy_timeout = 5000 on disk SQLite', () => {
      const dir = makeTempDir('patrol-sqlite-busy-')
      const store = new OrchestratorStore(join(dir, 'test.sqlite'))
      try {
        const row = store.db.prepare('PRAGMA busy_timeout;').get() as Record<string, unknown>
        const val = Number(row.timeout ?? row.busy_timeout ?? Object.values(row)[0])
        expect(val).toBe(5000)
      } finally {
        store.close()
      }
    })
  })

  describe('8. Session ingestor atomic cursor, deferred save on sync failure & 20-line lookback', () => {
    it('does NOT advance cursor when pushLoopLogsBatch fails and recovers unpaired Claude/AGY commands across incremental boundaries', async () => {
      const stateDir = makeTempDir('patrol-ing-state-')
      const claudeDir = makeTempDir('patrol-ing-claude-')
      const projDir = join(claudeDir, 'proj-x')
      mkdirSync(projDir, { recursive: true })
      const jsonlFile = join(projDir, 'sess-1.jsonl')

      // Line 1: unpaired Bash tool_use (no result yet)
      const line1 = JSON.stringify({
        timestamp: '2026-12-27T10:00:00Z',
        cwd: '/Users/dev/repos/my-app',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tu-1',
              name: 'Bash',
              input: { command: 'pnpm test' },
            },
          ],
        },
      })
      writeFileSync(jsonlFile, `${line1}\n`, 'utf8')

      // First scan (sync disabled) advances cursor to line 1
      const first = await ingestAndSyncSessionFriction({
        stateDir,
        claudeProjectsDir: claudeDir,
        sync: false,
      })
      expect(first.ingested_count).toBe(0)
      expect(existsSync(first.cursor_path)).toBe(true)

      // Line 2: tool_result with exit error arrives later -> lookback recovers tu-1!
      const line2 = JSON.stringify({
        timestamp: '2026-12-27T10:00:05Z',
        cwd: '/Users/dev/repos/my-app',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu-1',
              is_error: true,
              content: 'Command exited with code 2.',
            },
          ],
        },
      })
      writeFileSync(jsonlFile, `${line1}\n${line2}\n`, 'utf8')
      const cursorBeforeFail = readFileSync(first.cursor_path, 'utf8')

      // Sync fails -> cursor MUST NOT advance!
      const failedSync = await ingestAndSyncSessionFriction({
        stateDir,
        claudeProjectsDir: claudeDir,
        dashboardBaseUrl: 'https://console.example.test',
        token: 'tok',
        fetchFn: async () => new Response('down', { status: 503 }),
      })
      expect(failedSync.ingested_count).toBe(1)
      expect(failedSync.sync_error).toBeDefined()
      expect(readFileSync(first.cursor_path, 'utf8')).toBe(cursorBeforeFail)

      // Sync succeeds -> cursor now advances!
      const okSync = await ingestAndSyncSessionFriction({
        stateDir,
        claudeProjectsDir: claudeDir,
        dashboardBaseUrl: 'https://console.example.test',
        token: 'tok',
        fetchFn: async (_u, init) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { logs: Array<{ log_id: string }> }
          return new Response(
            JSON.stringify({ accepted: parsed.logs.map((l) => l.log_id), duplicates: [] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        },
      })
      expect(okSync.sync_error).toBeUndefined()
      expect(okSync.synced).toBe(1)
      expect(readFileSync(first.cursor_path, 'utf8')).not.toBe(cursorBeforeFail)
    })
  })

  describe('9. HTTP client hardening, Eval sandbox, Handoff & Locks 409 parsing', () => {
    it('never retries non-idempotent POSTs on 503, enforces https: + redirect:error, and reads auth.json + X-Workspace-Id', async () => {
      // 1. Rejects insecure non-localhost http:// unless allowInsecureHttp: true
      expect(
        () => new DashboardHttpClient({ baseUrl: 'http://console.remote.test', token: 'tok' }),
      ).toThrow(DashboardHttpError)
      expect(
        () =>
          new DashboardHttpClient({
            baseUrl: 'http://console.remote.test',
            token: 'tok',
            allowInsecureHttp: true,
          }),
      ).not.toThrow()
      expect(
        () => new DashboardHttpClient({ baseUrl: 'http://127.0.0.1:8787', token: 'tok' }),
      ).not.toThrow()

      // 2. Non-idempotent POSTs do NOT retry on 503 and pass redirect: 'error'
      let calls = 0
      const observedRedirects: Array<RequestRedirect | undefined> = []
      const observedWorkspaces: Array<string | null> = []
      const client = new DashboardHttpClient({
        baseUrl: 'https://console.example.test',
        token: 'tok',
        workspaceId: 'ws_custom_99',
        retryDelaysMs: [1, 2, 3],
        sleepFn: async () => {},
        fetchFn: async (_input, init) => {
          calls += 1
          observedRedirects.push(init?.redirect)
          const headers = init?.headers as Record<string, string> | undefined
          observedWorkspaces.push(headers?.['X-Workspace-Id'] ?? null)
          return new Response(JSON.stringify({ error: 'overload' }), { status: 503 })
        },
      })

      await expect(client.dispatchClusterTicket({ ticket_id: 'TK-1' })).rejects.toBeInstanceOf(
        DashboardHttpError,
      )
      expect(calls).toBe(1)
      expect(observedRedirects[0]).toBe('error')
      expect(observedWorkspaces[0]).toBe('ws_custom_99')

      calls = 0
      const br = await client.reportRepoBreakerFailure('proj-1', { ticket_id: 'TK-1' })
      expect(br.ok).toBe(false)
      expect(calls).toBe(1)

      calls = 0
      await expect(
        client.createTicket({ type: 'bug', project_id: 'p1', title: 'Bug' }),
      ).rejects.toBeInstanceOf(DashboardHttpError)
      expect(calls).toBe(1)

      // 3. Reads auth.json with workspace & origin gate
      const cfgDir = makeTempDir('patrol-auth-json-')
      writeFileSync(
        join(cfgDir, 'auth.json'),
        JSON.stringify({
          dashboard_url: 'https://auth.example.test',
          token: 'tok-from-auth-json',
          workspace: 'ws_from_auth',
        }),
        'utf8',
      )
      const cfg = loadDashboardConfig({ env: { AISAAS_CONFIG_DIR: cfgDir } })
      expect(cfg.baseUrl).toBe('https://auth.example.test')
      expect(cfg.token).toBe('tok-from-auth-json')
      expect(cfg.workspaceId).toBe('ws_from_auth')
      expect(cfg.source).toBe('auth_json')
    })

    it('eval sandbox redirects HOME to isolated dir and respects baseCommit in worktree replay', async () => {
      const sanitized = buildSanitizedReplayEnv({
        ...process.env,
        HOME: '/Users/real-host-home',
        CLOUDFLARE_API_TOKEN: 'secret-cf-token',
      })
      expect(sanitized.HOME).toBeDefined()
      expect(sanitized.HOME).not.toBe('/Users/real-host-home')
      expect(sanitized.CLOUDFLARE_API_TOKEN).toBeUndefined()

      const { repoDir, baseSha } = createRepoWithBareOrigin()
      writeFileSync(join(repoDir, 'later.txt'), 'newer commit\n', 'utf8')
      gitSync(repoDir, ['add', 'later.txt'])
      gitSync(repoDir, ['commit', '-m', 'second commit'])

      const res = await runExecutableReplaySuiteInWorktree({
        suiteId: 'suite-base',
        versionRef: 'v1',
        repoDir,
        baseCommit: baseSha,
        cases: [
          {
            id: 'check-base',
            command: 'test ! -f later.txt && test "$HOME" != "/Users/real-host-home"',
            expected_exit_code: 0,
          },
        ],
      })
      expect(res.base_commit).toBe(baseSha)
      expect(res.case_results[0]?.passed).toBe(true)
    })

    it('handoff.ts & locks.ts parse 409 stale_fencing_token and current_holder cleanly', async () => {
      const lockClient = new CloudLockClient({
        baseUrl: 'https://console.example.test',
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              error: 'lock_held',
              current_holder: {
                lock_key: 'deploy:app:production',
                kind: 'deploy',
                lease_id: 'gl-99',
                fencing_token: 7,
                holder_runner_id: 'r-other',
                holder_agent_id: 'a-other',
                expires_at: '2026-12-27T18:00:00Z',
              },
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          ),
      })
      const lockRes = await lockClient.acquire({
        lock_key: 'deploy:app:production',
        kind: 'deploy',
        project_id: 'app',
        holder_runner_id: 'r1',
        holder_agent_id: 'a1',
        ttl_seconds: 300,
        force_takeover: false,
      })
      expect(lockRes.ok).toBe(false)
      if (!lockRes.ok) {
        expect(lockRes.code).toBe('LOCK_CONFLICT')
        expect(lockRes.holder?.holder_agent_id).toBe('a-other')
      }

      const handoffClient = new HandoffClient({
        dashboardBaseUrl: 'https://console.example.test',
        cloudLocks: lockClient,
        fetchFn: async () =>
          new Response(JSON.stringify({ error: 'stale_fencing_token' }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          }),
      })
      const hoRes = await handoffClient.submitHandoff({
        ticket_id: 'TK-1',
        expected_thread_seq: 1,
        fencing_token: 2,
        packet: {
          thread_seq: 2,
          from_agent: { runner_id: 'r1', agent_id: 'a1', model_profile_id: 'm1' },
          git_ref: 'main@abc',
          base_commit: 'abc',
          verified_facts: [],
          completed_steps: [],
          dead_ends: [],
          next_actions: [],
          open_blockers: [],
          evidence_refs: [],
        },
      })
      expect(hoRes.ok).toBe(false)
      if (!hoRes.ok) {
        expect(hoRes.code).toBe('STALE_FENCING_TOKEN')
      }
    })
  })
})
