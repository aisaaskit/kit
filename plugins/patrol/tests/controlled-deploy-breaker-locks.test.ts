import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createControlledHostDeployRunner,
  DashboardHttpClient,
  evaluateControlledHostDeployEligibility,
  parseDaemonCliArgs,
  runDaemonTick,
  runSerializedRepoMergeQueue,
  type HostDeployCliExecResult,
  type HostDeployCliExecutor,
  type IsolatedWorktreeHandle,
} from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join('/var/tmp', prefix))
  tempDirs.push(dir)
  return dir
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function createRepoWithOrigin(opts?: { withAisaasConfig?: boolean }): {
  bareDir: string
  repoDir: string
  baseCommit: string
} {
  const root = makeTempDir('ctrl-deploy-git-')
  const bareDir = join(root, 'origin.git')
  const repoDir = join(root, 'repo')
  mkdirSync(bareDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })
  gitSync(bareDir, ['init', '--bare', '-b', 'main'])
  gitSync(repoDir, ['init', '-b', 'main'])
  gitSync(repoDir, ['config', 'user.email', 'test@example.com'])
  gitSync(repoDir, ['config', 'user.name', 'Test Bot'])
  writeFileSync(join(repoDir, 'README.md'), 'initial\n', 'utf8')
  if (opts?.withAisaasConfig) {
    writeFileSync(
      join(repoDir, 'aisaas.config.ts'),
      'export default { projectId: "demo-site" }\n',
      'utf8',
    )
  }
  gitSync(repoDir, ['add', '.'])
  gitSync(repoDir, ['commit', '-m', 'chore: init'])
  gitSync(repoDir, ['remote', 'add', 'origin', bareDir])
  gitSync(repoDir, ['push', '-u', 'origin', 'main'])
  const baseCommit = gitSync(repoDir, ['rev-parse', '--short', 'HEAD'])
  return { bareDir, repoDir, baseCommit }
}

interface MockServerOptions {
  tickets?: Array<Record<string, unknown>>
  projects?: Array<Record<string, unknown>>
  heldLockKeys?: Record<
    string,
    { holder_id: string; expires_at?: string; metadata?: Record<string, unknown> }
  >
  failLockStatus?: number
  failBreakerStatus?: number
}

async function startMockServer(opts: MockServerOptions = {}) {
  const tickets = new Map<string, Record<string, unknown>>()
  for (const t of opts.tickets ?? []) {
    tickets.set(String(t.ticket_id), { ...t })
  }
  const acquiredLocks: Array<Record<string, unknown>> = []
  const releasedLocks: Array<Record<string, unknown>> = []
  const breakerFailures: Array<{ projectId: string; body: Record<string, unknown> }> = []
  const ticketPatches: Array<{ ticketId: string; body: Record<string, unknown> }> = []
  const ticketCloses: Array<{ ticketId: string; body: Record<string, unknown> }> = []
  let fencingSeq = 10

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname
      const method = req.method ?? 'GET'
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}

      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }

      if (method === 'POST' && path === '/v1/control/agents/snapshot') {
        return send(200, { ok: true, synced: true })
      }
      if (method === 'POST' && path === '/v1/control/runners/skills-heartbeat') {
        return send(200, { ok: true })
      }
      if (method === 'GET' && path === '/v1/control/projects') {
        return send(200, { ok: true, projects: opts.projects ?? [] })
      }
      if (method === 'GET' && (path === '/v1/control/action-items' || path === '/v1/control/action-center')) {
        return send(200, { ok: true, items: [] })
      }
      if (method === 'GET' && path === '/v1/control/tickets') {
        return send(200, { ok: true, tickets: Array.from(tickets.values()) })
      }
      if (method === 'POST' && path === '/v1/control/wiki/query') {
        return send(200, { ok: true, pages: [] })
      }
      if (method === 'POST' && path === '/v1/control/locks/acquire') {
        const key = String(body.resource_key ?? body.lock_key ?? '')
        if (opts.failLockStatus && (key.startsWith('repo:') || key.startsWith('deploy:'))) {
          return send(opts.failLockStatus, { error: 'lock_service_unavailable' })
        }
        const held = opts.heldLockKeys?.[key]
        if (held) {
          return send(409, {
            error: 'lock_held',
            holder_id: held.holder_id,
            expires_at: held.expires_at ?? new Date(Date.now() + 600_000).toISOString(),
            metadata: held.metadata ?? {},
          })
        }
        fencingSeq += 1
        acquiredLocks.push(body)
        return send(200, {
          ok: true,
          lease: {
            lease_id: `lease-${fencingSeq}`,
            lock_key: key,
            resource_key: key,
            kind: body.kind ?? 'write_scope',
            fencing_token: fencingSeq,
            holder_runner_id: body.holder_runner_id ?? 'runner-1',
            holder_agent_id: body.holder_agent_id ?? body.holder_id ?? 'agent-1',
            expires_at: new Date(Date.now() + 900_000).toISOString(),
          },
        })
      }
      if (method === 'POST' && path === '/v1/control/locks/renew') {
        return send(200, {
          ok: true,
          lease: {
            lease_id: body.lease_id ?? 'lease-1',
            lock_key: body.lock_key,
            kind: 'ticket_lease',
            fencing_token: body.fencing_token ?? 1,
            holder_runner_id: body.holder_runner_id ?? 'runner-1',
            holder_agent_id: 'agent-1',
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          },
        })
      }
      if (method === 'POST' && path === '/v1/control/locks/release') {
        releasedLocks.push(body)
        return send(200, {
          ok: true,
          lock_key: body.lock_key ?? body.resource_key,
          fencing_token: body.fencing_token ?? 1,
          released_at: new Date().toISOString(),
        })
      }
      if (method === 'POST' && path === '/v1/control/loop-logs/batch') {
        const logs = Array.isArray(body.logs) ? (body.logs as Array<{ log_id: string }>) : []
        return send(200, { ok: true, accepted: logs.map((l) => l.log_id), duplicates: [] })
      }
      if (method === 'POST' && path === '/v1/control/runs') {
        return send(200, { ok: true, run_id: body.run_id })
      }

      const breakerFailMatch = path.match(/^\/v1\/control\/cluster\/breakers\/([^/]+)\/failure$/)
      if (method === 'POST' && breakerFailMatch) {
        const projectId = decodeURIComponent(breakerFailMatch[1]!)
        breakerFailures.push({ projectId, body })
        if (opts.failBreakerStatus) {
          return send(opts.failBreakerStatus, { ok: false, error: 'breaker_store_error' })
        }
        return send(200, {
          ok: true,
          breaker: { project_id: projectId, consecutive_failures: breakerFailures.length, tripped: false },
          newly_tripped: false,
        })
      }

      const claimMatch = path.match(/^\/v1\/control\/tickets\/([^/]+)\/claim$/)
      if (method === 'POST' && claimMatch) {
        const tid = decodeURIComponent(claimMatch[1]!)
        const t = tickets.get(tid) ?? { ticket_id: tid, status: 'in_progress', thread_seq: 1 }
        t.status = 'in_progress'
        tickets.set(tid, t)
        return send(200, {
          ok: true,
          ticket: t,
          lease: {
            lease_id: `lease-${tid}`,
            lock_key: `ticket:${tid}`,
            kind: 'ticket_lease',
            fencing_token: 1,
            holder_runner_id: body.runner_id,
            holder_agent_id: body.agent_id ?? 'agent-1',
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          },
        })
      }

      const handoffMatch = path.match(/^\/v1\/control\/tickets\/([^/]+)\/handoffs$/)
      if (method === 'POST' && handoffMatch) {
        const tid = decodeURIComponent(handoffMatch[1]!)
        const t = tickets.get(tid)
        if (t) t.thread_seq = Number(t.thread_seq ?? 1) + 1
        return send(200, { ok: true, handoff: { handoff_id: `ho-${tid}`, thread_seq: body.thread_seq ?? 2, ...body } })
      }

      const closeMatch = path.match(/^\/v1\/control\/tickets\/([^/]+)\/close$/)
      if (method === 'POST' && closeMatch) {
        const tid = decodeURIComponent(closeMatch[1]!)
        ticketCloses.push({ ticketId: tid, body })
        const t = tickets.get(tid)
        if (t) t.status = 'done'
        return send(200, { ok: true, closed: true, lease_released: true })
      }

      const ticketMatch = path.match(/^\/v1\/control\/tickets\/([^/]+)(?:\/context)?$/)
      if (ticketMatch) {
        const tid = decodeURIComponent(ticketMatch[1]!)
        if (method === 'GET') {
          const t = tickets.get(tid) ?? {
            ticket_id: tid,
            project_id: 'demo-site',
            env: 'production',
            status: 'in_progress',
            thread_seq: 1,
          }
          return send(200, { ok: true, ticket: t, threads: [], memories: [], latest_handoff: null })
        }
        if (method === 'PATCH') {
          ticketPatches.push({ ticketId: tid, body })
          const t = tickets.get(tid)
          if (t && typeof body.status === 'string') t.status = body.status
          return send(200, { ok: true, ticket: t ?? { ticket_id: tid, ...body } })
        }
      }

      return send(200, { ok: true })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    acquiredLocks,
    releasedLocks,
    breakerFailures,
    ticketPatches,
    ticketCloses,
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

describe('Controlled hostDeployRunner, Repo Breaker & Cloud Shared Locks', () => {
  it('enforces eligibility rules and parses --no-host-deploy / AISAAS_PATROL_HOST_DEPLOY', () => {
    const dirWithConfig = makeTempDir('elig-with-cfg-')
    writeFileSync(join(dirWithConfig, 'aisaas.config.ts'), 'export default {}\n', 'utf8')
    const dirNoConfig = makeTempDir('elig-no-cfg-')

    expect(
      evaluateControlledHostDeployEligibility({
        workdir: dirWithConfig,
        projectId: 'demo-site',
        env: 'production',
        envVars: {},
      }),
    ).toEqual({ eligible: true })

    expect(
      evaluateControlledHostDeployEligibility({
        workdir: dirWithConfig,
        projectId: '_platform',
        env: 'production',
        envVars: {},
      }).eligible,
    ).toBe(false)

    expect(
      evaluateControlledHostDeployEligibility({
        workdir: dirWithConfig,
        projectId: '_console',
        env: 'production',
        envVars: {},
      }).eligible,
    ).toBe(false)

    expect(
      evaluateControlledHostDeployEligibility({
        workdir: dirNoConfig,
        projectId: 'demo-site',
        env: 'production',
        envVars: {},
      }).reason,
    ).toContain('not_eligible_for_auto_deploy')

    expect(
      evaluateControlledHostDeployEligibility({
        workdir: dirWithConfig,
        projectId: 'demo-site',
        env: 'production',
        projectSummary: {
          project_id: 'demo-site',
          freeze_until: new Date(Date.now() + 86_400_000).toISOString(),
        },
        envVars: {},
      }).reason,
    ).toContain('project_frozen')

    expect(
      evaluateControlledHostDeployEligibility({
        workdir: dirWithConfig,
        projectId: 'demo-site',
        env: 'production',
        hasActiveExperiment: true,
        envVars: {},
      }).reason,
    ).toContain('active_experiment_window')

    expect(
      evaluateControlledHostDeployEligibility({
        workdir: dirWithConfig,
        projectId: 'demo-site',
        env: 'production',
        envVars: { AISAAS_PATROL_HOST_DEPLOY: '0' },
      }).eligible,
    ).toBe(false)

    expect(parseDaemonCliArgs(['--once'], {}).hostDeploy).toBe(true)
    expect(parseDaemonCliArgs(['--once', '--no-host-deploy'], {}).hostDeploy).toBe(false)
    expect(parseDaemonCliArgs(['--once'], { AISAAS_PATROL_HOST_DEPLOY: 'false' }).hostDeploy).toBe(
      false,
    )
  })

  it('acquires deploy lock, executes plan -> push --verify, returns version_id/release_id, and releases lock', async () => {
    const { repoDir, baseCommit } = createRepoWithOrigin({ withAisaasConfig: true })
    const server = await startMockServer()
    try {
      const client = new DashboardHttpClient({ baseUrl: server.baseUrl, token: 'test-tok' })
      const cliCalls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = []
      const execCli: HostDeployCliExecutor = async ({ args, env }) => {
        cliCalls.push({ args, env })
        if (args[0] === 'project' && args[1] === 'deploy' && args[2] === 'plan') {
          return {
            ok: true,
            exitCode: 0,
            command: `aisaaskit ${args.join(' ')}`,
            stdout: JSON.stringify({ ok: true, data: { plan_id: 'plan-production-0123456789' } }),
            stderr: '',
          }
        }
        if (args[0] === 'project' && args[1] === 'deploy' && args[2] === 'push') {
          return {
            ok: true,
            exitCode: 0,
            command: `aisaaskit ${args.join(' ')}`,
            stdout: JSON.stringify({
              ok: true,
              data: {
                deployed: true,
                release: {
                  release_id: 'rel-production-aabbccdd',
                  provider_version_id: 'ver-cf-12345678',
                },
              },
            }),
            stderr: '',
          }
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
      }

      const runner = createControlledHostDeployRunner({
        client,
        runnerId: 'runner-01',
        execCli,
        envVars: { AISAAS_PATROL_POST_DEPLOY_WALKTHROUGH: '0' },
      })
      const res = await runner({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-deploy-ok',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })

      expect(res.ok).toBe(true)
      expect(res.deployed).toBe(true)
      expect(res.worker_version_id).toBe('ver-cf-12345678')
      expect(res.release_id).toBe('rel-production-aabbccdd')

      // Verify deploy lock acquired with 900s TTL and released in finally
      expect(server.acquiredLocks).toHaveLength(1)
      expect(server.acquiredLocks[0]?.resource_key).toBe('deploy:demo-site:production')
      expect(server.acquiredLocks[0]?.ttl_seconds).toBe(900)
      expect(server.releasedLocks).toHaveLength(1)
      expect(server.releasedLocks[0]?.resource_key).toBe('deploy:demo-site:production')

      // Verify --verify passed, --allow-behind NOT passed, and host lock token forwarded
      expect(cliCalls).toHaveLength(2)
      expect(cliCalls[1]?.args).toContain('--verify')
      expect(cliCalls[1]?.args).not.toContain('--allow-behind')
      expect(cliCalls[1]?.env.AISAAS_DEPLOY_LOCK_KEY).toBe('deploy:demo-site:production')
      expect(Number(cliCalls[1]?.env.AISAAS_DEPLOY_LOCK_FENCING_TOKEN)).toBeGreaterThan(0)
    } finally {
      await server.close()
    }
  })

  it('runs targeted post-deploy qa walkthrough on production by default and degrades to warning on timeout/missing browser without blocking deploy', async () => {
    const { repoDir, baseCommit } = createRepoWithOrigin({ withAisaasConfig: true })
    const server = await startMockServer()
    try {
      const client = new DashboardHttpClient({ baseUrl: server.baseUrl, token: 'test-tok' })
      const wtCalls: string[][] = []
      let walkthroughMode: 'pass' | 'no_browser' | 'timeout_throw' = 'pass'

      const execCli: HostDeployCliExecutor = async ({ args }) => {
        if (args[0] === 'project' && args[1] === 'deploy' && args[2] === 'plan') {
          return {
            ok: true,
            exitCode: 0,
            command: `aisaaskit ${args.join(' ')}`,
            stdout: JSON.stringify({ ok: true, data: { plan_id: 'plan-production-wt123' } }),
            stderr: '',
          }
        }
        if (args[0] === 'project' && args[1] === 'deploy' && args[2] === 'push') {
          return {
            ok: true,
            exitCode: 0,
            command: `aisaaskit ${args.join(' ')}`,
            stdout: JSON.stringify({
              ok: true,
              data: {
                deployed: true,
                release: {
                  release_id: 'rel-production-wt123',
                  provider_version_id: 'ver-cf-wt123',
                },
              },
            }),
            stderr: '',
          }
        }
        if (args[0] === 'project' && args[1] === 'qa' && args[2] === 'walkthrough') {
          wtCalls.push(args)
          if (walkthroughMode === 'timeout_throw') {
            throw new Error('Command timed out (ETIMEDOUT)')
          }
          if (walkthroughMode === 'no_browser') {
            return {
              ok: false,
              exitCode: 6,
              command: `aisaaskit ${args.join(' ')}`,
              stdout: JSON.stringify({
                ok: false,
                verdict: 'inconclusive',
                error: {
                  code: 'CAPABILITY_UNAVAILABLE',
                  reason: "browserType.launch: Executable doesn't exist (chromium)",
                },
              }),
              stderr: '',
            }
          }
          return {
            ok: true,
            exitCode: 0,
            command: `aisaaskit ${args.join(' ')}`,
            stdout: JSON.stringify({ ok: true, verdict: 'passed', data: { passed: true } }),
            stderr: '',
          }
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
      }

      const runner = createControlledHostDeployRunner({
        client,
        runnerId: 'runner-01',
        execCli,
        envVars: {},
      })

      // 1. Happy path: runs qa walkthrough --env production --affected-by latest
      const passRes = await runner({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-wt-pass',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })
      expect(passRes.ok).toBe(true)
      expect(passRes.deployed).toBe(true)
      expect(passRes.post_deploy_walkthrough).toMatchObject({
        attempted: true,
        passed: true,
        degraded: false,
        verdict: 'passed',
      })
      expect(wtCalls[0]).toEqual([
        'project',
        'qa',
        'walkthrough',
        '--env',
        'production',
        '--affected-by',
        'latest',
        '--dir',
        repoDir,
        '--json',
      ])

      // 2. Missing browser -> degrades to warning, never blocks already-succeeded production deploy
      walkthroughMode = 'no_browser'
      const noBrowserRes = await runner({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-wt-nobrowser',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })
      expect(noBrowserRes.ok).toBe(true)
      expect(noBrowserRes.deployed).toBe(true)
      expect(noBrowserRes.post_deploy_walkthrough?.attempted).toBe(true)
      expect(noBrowserRes.post_deploy_walkthrough?.passed).toBe(false)
      expect(noBrowserRes.post_deploy_walkthrough?.degraded).toBe(true)
      expect(noBrowserRes.post_deploy_walkthrough?.warning).toContain('not blocked')

      // 3. Timeout exception -> degrades to warning, never blocks deploy
      walkthroughMode = 'timeout_throw'
      const timeoutRes = await runner({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-wt-timeout',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })
      expect(timeoutRes.ok).toBe(true)
      expect(timeoutRes.deployed).toBe(true)
      expect(timeoutRes.post_deploy_walkthrough?.degraded).toBe(true)
      expect(timeoutRes.post_deploy_walkthrough?.warning).toContain('ETIMEDOUT')
    } finally {
      await server.close()
    }
  })

  it('auto-rolls back when deploy push --verify fails, releases lock, and reports breaker failure in daemon tick', async () => {
    const { repoDir } = createRepoWithOrigin({ withAisaasConfig: true })
    const server = await startMockServer({
      tickets: [
        {
          ticket_id: 'TK-verify-fail-rb',
          project_id: 'demo-site',
          env: 'production',
          type: 'bug',
          priority: 'P1',
          status: 'ready',
          title: 'Fix checkout banner',
          description: 'Fix layout',
          thread_seq: 1,
          payload: { execution_mode: 'scoped_repair', workdir: repoDir },
          created_at: new Date().toISOString(),
        },
      ],
    })

    try {
      const client = new DashboardHttpClient({
        baseUrl: server.baseUrl,
        token: 'test-tok',
        retryDelaysMs: [10],
      })
      const cliCommands: string[] = []
      const execCli: HostDeployCliExecutor = async ({ args }) => {
        cliCommands.push(args.slice(0, 3).join(' '))
        if (args[2] === 'plan') {
          return {
            ok: true,
            exitCode: 0,
            command: `aisaaskit ${args.join(' ')}`,
            stdout: JSON.stringify({ ok: true, data: { plan_id: 'plan-production-abcdef0123' } }),
            stderr: '',
          }
        }
        if (args[2] === 'push') {
          return {
            ok: false,
            exitCode: 4,
            command: `aisaaskit ${args.join(' ')}`,
            stdout: JSON.stringify({
              ok: false,
              data: { deployed: true, release: { release_id: 'rel-production-11223344' } },
              error: {
                code: 'DEPLOY_VERIFY_FAILED',
                reason: 'Health probe returned 500 with API_KEY=sk-secretvalue1234567890',
              },
            }),
            stderr: '',
          }
        }
        if (args[2] === 'rollback') {
          return {
            ok: true,
            exitCode: 0,
            command: `aisaaskit ${args.join(' ')}`,
            stdout: JSON.stringify({
              ok: true,
              data: {
                executed: true,
                rolled_back_to: 'rel-prev',
                target_provider_version_id: 'ver-prev-001',
              },
            }),
            stderr: '',
          }
        }
        if (args[2] === 'releases') {
          return {
            ok: true,
            exitCode: 0,
            command: `aisaaskit ${args.join(' ')}`,
            stdout: JSON.stringify({
              ok: true,
              verdict: 'passed',
              data: {
                source: 'cloudflare_remote',
                remote: true,
                latest_remote_version_id: 'ver-prev-001',
                in_sync: true,
                drift_detected: false,
                remote_deployments: [
                  {
                    id: 'dep-prev',
                    version_id: 'ver-prev-001',
                    active: true,
                    matched_release_id: 'rel-prev',
                  },
                ],
              },
            }),
            stderr: '',
          }
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
      }

      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://demo-site.example.com',
        autonomy: 'A3',
        env: 'production',
        projectId: 'demo-site',
        executor: 'agy',
        inMemoryStore: true,
        enforceEvidenceGateOnMock: true,
        agyRunner: async (inv) => {
          writeFileSync(join(inv.cwd!, 'README.md'), 'updated\n', 'utf8')
          gitSync(inv.cwd!, ['add', 'README.md'])
          gitSync(inv.cwd!, ['commit', '-m', 'fix: update banner'])
          return {
            ok: true,
            verdict: 'passed',
            resolution: 'fixed',
            duration_ms: 100,
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'scoped_repair',
            command: 'mock-agy',
            exit_code: 0,
            tokens_in: 10,
            tokens_out: 10,
            cost_usd: 0.001,
            summary: 'Updated banner',
            verified_facts: [],
            completed_steps: [],
            dead_ends: [],
            next_actions: [],
            evidence_refs: [],
          }
        },
        hostVerifyRunner: async () => ({
          ok: true,
          exit_code: 0,
          command: 'pnpm test',
          stdout: 'passed',
          stderr: '',
        }),
        hostDeployRunner: createControlledHostDeployRunner({
          client,
          runnerId: 'runner-01',
          execCli,
          envVars: {},
        }),
      })

      expect(cliCommands).toEqual([
        'project deploy plan',
        'project deploy push',
        'project deploy rollback',
        'project deploy releases',
      ])
      expect(summary.results[0]?.ticket_status).toBe('in_review')
      expect(server.ticketCloses).toHaveLength(0)

      // Both repo:demo-site and deploy:demo-site:production acquired and released
      expect(server.acquiredLocks.some((l) => l.resource_key === 'repo:demo-site')).toBe(true)
      expect(server.acquiredLocks.some((l) => l.resource_key === 'deploy:demo-site:production')).toBe(
        true,
      )
      expect(server.releasedLocks.some((l) => l.resource_key === 'repo:demo-site')).toBe(true)
      expect(server.releasedLocks.some((l) => l.resource_key === 'deploy:demo-site:production')).toBe(
        true,
      )

      // Breaker failure reported with redacted secret
      expect(server.breakerFailures).toHaveLength(1)
      expect(server.breakerFailures[0]?.projectId).toBe('demo-site')
      expect(server.breakerFailures[0]?.body.ticket_id).toBe('TK-verify-fail-rb')
      expect(String(server.breakerFailures[0]?.body.reason)).toContain('auto-rollback succeeded')
      expect(String(server.breakerFailures[0]?.body.reason)).not.toContain('sk-secretvalue')
      expect(String(server.breakerFailures[0]?.body.reason)).toContain('[REDACTED]')
    } finally {
      await server.close()
    }
  })

  it('skips deploy safely on 409 deploy lock conflict without tripping breaker', async () => {
    const { repoDir, baseCommit } = createRepoWithOrigin({ withAisaasConfig: true })
    const server = await startMockServer({
      heldLockKeys: {
        'deploy:demo-site:production': { holder_id: 'cli:other-host:999' },
      },
    })
    try {
      const client = new DashboardHttpClient({ baseUrl: server.baseUrl, token: 'test-tok' })
      let cliCalled = false
      const runner = createControlledHostDeployRunner({
        client,
        runnerId: 'runner-01',
        execCli: async () => {
          cliCalled = true
          throw new Error('should not execute cli when lock is held')
        },
        envVars: {},
      })
      const res = await runner({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-lock-409',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })
      expect(cliCalled).toBe(false)
      expect(res.ok).toBe(false)
      expect(res.deployed).toBe(false)
      expect(res.skipped).toBe(true)
      expect(res.reason).toContain('deploy_lock_held')
      expect(res.reason).toContain('cli:other-host:999')
    } finally {
      await server.close()
    }
  })

  it('reports breaker failure on host verify failure and survives breaker API 500 gracefully', async () => {
    const { repoDir } = createRepoWithOrigin({ withAisaasConfig: false })
    const server = await startMockServer({
      failBreakerStatus: 500,
      tickets: [
        {
          ticket_id: 'TK-verify-fail-only',
          project_id: '_platform',
          env: 'production',
          type: 'bug',
          priority: 'P1',
          status: 'ready',
          title: 'Fix parser',
          description: 'Fix parser',
          thread_seq: 1,
          payload: { execution_mode: 'scoped_repair', workdir: repoDir },
          created_at: new Date().toISOString(),
        },
      ],
    })
    try {
      const client = new DashboardHttpClient({
        baseUrl: server.baseUrl,
        token: 'test-tok',
        retryDelaysMs: [10],
      })
      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://aisaaskit.app',
        autonomy: 'A3',
        env: 'production',
        projectId: '_platform',
        executor: 'agy',
        inMemoryStore: true,
        enforceEvidenceGateOnMock: true,
        agyRunner: async (inv) => {
          writeFileSync(join(inv.cwd!, 'README.md'), 'broken\n', 'utf8')
          gitSync(inv.cwd!, ['add', 'README.md'])
          gitSync(inv.cwd!, ['commit', '-m', 'fix: broken test'])
          return {
            ok: true,
            verdict: 'passed',
            resolution: 'fixed',
            duration_ms: 50,
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'scoped_repair',
            command: 'mock-agy',
            exit_code: 0,
            tokens_in: 10,
            tokens_out: 10,
            cost_usd: 0.001,
            summary: 'Applied fix',
            verified_facts: [],
            completed_steps: [],
            dead_ends: [],
            next_actions: [],
            evidence_refs: [],
          }
        },
        hostVerifyRunner: async () => ({
          ok: false,
          exit_code: 1,
          command: 'pnpm test',
          stdout: '',
          stderr: 'FAIL parser.test.ts TOKEN=ghp_1234567890abcdefghijklmno',
        }),
      })

      expect(summary.ok).toBe(true)
      expect(summary.results[0]?.ticket_status).toBe('in_review')
      expect(server.breakerFailures.length).toBeGreaterThanOrEqual(1)
      expect(server.breakerFailures[0]?.projectId).toBe('_platform')
      expect(server.breakerFailures[0]?.body.ticket_id).toBe('TK-verify-fail-only')
      expect(String(server.breakerFailures[0]?.body.reason)).toContain('host_verify_failed')
      expect(String(server.breakerFailures[0]?.body.reason)).not.toContain('ghp_123456')
    } finally {
      await server.close()
    }
  })

  it('runSerializedRepoMergeQueue acquires/releases cloud repo lock, aborts on 409 lock_held, and degrades gracefully when offline', async () => {
    const { repoDir, baseCommit } = createRepoWithOrigin()
    const makeWorktreeHandle = (branchName: string): IsolatedWorktreeHandle => {
      const wtDir = join(makeTempDir('mq-wt-'), 'wt')
      gitSync(repoDir, ['worktree', 'add', '-b', branchName, wtDir, 'HEAD'])
      writeFileSync(join(wtDir, 'README.md'), `change-${branchName}\n`, 'utf8')
      gitSync(wtDir, ['add', 'README.md'])
      gitSync(wtDir, ['commit', '-m', `feat: ${branchName}`])
      return {
        mainRepoPath: repoDir,
        worktreePath: wtDir,
        effectiveWorkdir: wtDir,
        worktreeBranch: branchName,
        baseRef: 'origin/main',
        defaultBranch: 'main',
        baseCommit,
        createdSymlinks: [],
      }
    }

    // Case 1: 409 lock_held safely aborts merge without pushing
    const conflictServer = await startMockServer({
      heldLockKeys: {
        'repo:demo-site': { holder_id: 'runner-other:agent-2' },
      },
    })
    try {
      const conflictClient = new DashboardHttpClient({
        baseUrl: conflictServer.baseUrl,
        token: 'test-tok',
      })
      const wtConflict = makeWorktreeHandle('wt-conflict')
      const res = await runSerializedRepoMergeQueue({
        handle: wtConflict,
        allowRemotePush: true,
        cloudLock: {
          client: conflictClient,
          projectId: 'demo-site',
          runnerId: 'runner-01',
          maxConflictRetries: 1,
          retryDelayMs: 10,
        },
      })
      expect(res.ok).toBe(false)
      expect(res.pushed).toBe(false)
      expect(res.error).toContain('MERGE_QUEUE_CLOUD_LOCK_HELD')
      expect(res.error).toContain('runner-other:agent-2')
    } finally {
      await conflictServer.close()
    }

    // Case 2: Console returns 500 -> graceful degradation succeeds
    const offlineServer = await startMockServer({ failLockStatus: 500 })
    try {
      const offlineClient = new DashboardHttpClient({
        baseUrl: offlineServer.baseUrl,
        token: 'test-tok',
        retryDelaysMs: [10],
      })
      const wtDegrade = makeWorktreeHandle('wt-degrade')
      const res = await runSerializedRepoMergeQueue({
        handle: wtDegrade,
        allowRemotePush: true,
        cloudLock: {
          client: offlineClient,
          projectId: 'demo-site',
          runnerId: 'runner-01',
        },
      })
      expect(res.ok).toBe(true)
      expect(res.pushed).toBe(true)
    } finally {
      await offlineServer.close()
    }
  })

  it('P0-03: separates push, walkthrough, rollback, and final online version across all 6 paths & rejects empty/invalid/dry-run/inconclusive/mismatch false positives', async () => {
    const { repoDir, baseCommit } = createRepoWithOrigin({ withAisaasConfig: true })

    // --- Path 1: Normal deploy (walkthrough disabled) + negative push guards ---
    const server1 = await startMockServer()
    try {
      const client = new DashboardHttpClient({ baseUrl: server1.baseUrl, token: 'test-tok' })

      // 1a. Normal deploy records independent state fields cleanly
      const normalRunner = createControlledHostDeployRunner({
        client,
        runnerId: 'runner-01',
        envVars: { AISAAS_PATROL_POST_DEPLOY_WALKTHROUGH: '0' },
        execCli: async ({ args }) => {
          if (args[2] === 'plan') {
            return {
              ok: true,
              exitCode: 0,
              command: `aisaaskit ${args.join(' ')}`,
              stdout: JSON.stringify({ ok: true, data: { plan_id: 'plan-norm-1' } }),
              stderr: '',
            }
          }
          return {
            ok: true,
            exitCode: 0,
            command: `aisaaskit ${args.join(' ')}`,
            stdout: JSON.stringify({
              ok: true,
              verdict: 'passed',
              data: {
                deployed: true,
                release: { release_id: 'rel-norm-1', provider_version_id: 'ver-norm-1' },
              },
            }),
            stderr: '',
          }
        },
      })
      const normalRes = await normalRunner({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-p003-normal',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })
      expect(normalRes).toMatchObject({
        ok: true,
        deployed: true,
        push_executed: true,
        online_version_id: 'ver-norm-1',
        walkthrough_verdict: null,
        walkthrough_verification_status: 'skipped',
        rollback_executed: false,
        rolled_back: false,
        rolled_back_to: null,
        post_rollback_version_id: null,
        final_online_version_id: 'ver-norm-1',
      })

      // 1b. Push dry-run/preview MUST NEVER be recorded as passed
      const dryPushRunner = createControlledHostDeployRunner({
        client,
        runnerId: 'runner-01',
        envVars: { AISAAS_PATROL_POST_DEPLOY_WALKTHROUGH: '0' },
        execCli: async ({ args }) => {
          if (args[2] === 'plan') {
            return {
              ok: true,
              exitCode: 0,
              command: 'plan',
              stdout: JSON.stringify({ ok: true, data: { plan_id: 'plan-dry' } }),
              stderr: '',
            }
          }
          return {
            ok: true,
            exitCode: 0,
            command: 'push',
            stdout: JSON.stringify({
              ok: true,
              verdict: 'passed',
              data: {
                dry_run: true,
                deployed: true,
                release: { release_id: 'rel-dry', provider_version_id: 'ver-dry' },
              },
            }),
            stderr: '',
          }
        },
      })
      const dryPushRes = await dryPushRunner({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-p003-dry',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })
      expect(dryPushRes.ok).toBe(false)
      expect(dryPushRes.deployed).toBe(false)
      expect(dryPushRes.push_executed).toBe(false)

      // 1c. Push exiting 0 with empty/invalid JSON stdout MUST NEVER be recorded as passed
      const emptyPushRunner = createControlledHostDeployRunner({
        client,
        runnerId: 'runner-01',
        envVars: { AISAAS_PATROL_POST_DEPLOY_WALKTHROUGH: '0' },
        execCli: async ({ args }) => {
          if (args[2] === 'plan') {
            return {
              ok: true,
              exitCode: 0,
              command: 'plan',
              stdout: JSON.stringify({ ok: true, data: { plan_id: 'plan-empty' } }),
              stderr: '',
            }
          }
          return { ok: true, exitCode: 0, command: 'push', stdout: '', stderr: '' }
        },
      })
      const emptyPushRes = await emptyPushRunner({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-p003-empty-push',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })
      expect(emptyPushRes.ok).toBe(false)
      expect(emptyPushRes.push_executed).toBe(false)
      expect(emptyPushRes.human_verification_required).toBe(true)

      expect(server1.acquiredLocks.length).toBe(3)
      expect(server1.releasedLocks.length).toBe(3)
    } finally {
      await server1.close()
    }

    // --- Path 2: Degraded walkthrough (empty stdout, invalid JSON, inconclusive, dry-run, version mismatch) NEVER passes and prevents ticket auto-close ---
    const server2 = await startMockServer({
      tickets: [
        {
          ticket_id: 'TK-p003-degraded-wt',
          project_id: 'demo-site',
          env: 'production',
          type: 'bug',
          priority: 'P1',
          status: 'ready',
          title: 'Deploy fix with degraded walkthrough',
          description: 'Must not auto-close when walkthrough is unverified',
          thread_seq: 1,
          payload: { execution_mode: 'scoped_repair', workdir: repoDir },
          created_at: new Date().toISOString(),
        },
      ],
    })
    try {
      const client = new DashboardHttpClient({ baseUrl: server2.baseUrl, token: 'test-tok' })
      const wtCases: Array<{ label: string; stdout: string }> = [
        { label: 'empty_stdout', stdout: '' },
        { label: 'invalid_json', stdout: 'not json {{{' },
        {
          label: 'explicit_inconclusive',
          stdout: JSON.stringify({ ok: true, verdict: 'inconclusive', data: { required: 0, passed: 0 } }),
        },
        {
          label: 'dry_run_walkthrough',
          stdout: JSON.stringify({ ok: true, verdict: 'passed', data: { dry_run: true, passed: true } }),
        },
        {
          label: 'version_mismatch',
          stdout: JSON.stringify({
            ok: true,
            verdict: 'passed',
            data: { passed: true, provider_version_id: 'ver-stale-old' },
          }),
        },
      ]

      for (const tc of wtCases) {
        const wtRunner = createControlledHostDeployRunner({
          client,
          runnerId: 'runner-01',
          envVars: {},
          execCli: async ({ args }) => {
            if (args[2] === 'plan') {
              return {
                ok: true,
                exitCode: 0,
                command: 'plan',
                stdout: JSON.stringify({ ok: true, data: { plan_id: 'plan-wt' } }),
                stderr: '',
              }
            }
            if (args[2] === 'push') {
              return {
                ok: true,
                exitCode: 0,
                command: 'push',
                stdout: JSON.stringify({
                  ok: true,
                  verdict: 'passed',
                  data: {
                    deployed: true,
                    release: { release_id: 'rel-wt-1', provider_version_id: 'ver-wt-1' },
                  },
                }),
                stderr: '',
              }
            }
            return { ok: true, exitCode: 0, command: 'project qa walkthrough', stdout: tc.stdout, stderr: '' }
          },
        })
        const res = await wtRunner({
          workdir: repoDir,
          projectId: 'demo-site',
          env: 'production',
          ticketId: `TK-wt-${tc.label}`,
          headCommit: baseCommit,
        autonomyLevel: 'A3',
        })
        expect(res.ok, tc.label).toBe(true)
        expect(res.deployed, tc.label).toBe(true)
        expect(res.push_executed, tc.label).toBe(true)
        expect(res.online_version_id, tc.label).toBe('ver-wt-1')
        expect(res.final_online_version_id, tc.label).toBe('ver-wt-1')
        expect(res.walkthrough_verdict, tc.label).toBe('inconclusive')
        expect(res.walkthrough_verification_status, tc.label).toBe('unverified')
        expect(res.post_deploy_walkthrough, tc.label).toMatchObject({
          attempted: true,
          passed: false,
          verified: false,
          degraded: true,
          verification_status: 'unverified',
          verdict: 'inconclusive',
        })
      }

      // End-to-end daemon tick with degraded walkthrough -> deploy stays live, breaker NOT tripped, ticket CANNOT auto-close!
      const tickSummary = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://demo-site.example.com',
        autonomy: 'A3',
        env: 'production',
        projectId: 'demo-site',
        executor: 'agy',
        inMemoryStore: true,
        enforceEvidenceGateOnMock: true,
        agyRunner: async (inv) => {
          writeFileSync(join(inv.cwd!, 'README.md'), 'degraded-wt-change\n', 'utf8')
          gitSync(inv.cwd!, ['add', 'README.md'])
          gitSync(inv.cwd!, ['commit', '-m', 'fix: degraded wt change'])
          return {
            ok: true,
            verdict: 'passed',
            resolution: 'fixed',
            duration_ms: 50,
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'scoped_repair',
            command: 'mock-agy',
            exit_code: 0,
            tokens_in: 10,
            tokens_out: 10,
            cost_usd: 0.001,
            summary: 'Applied fix',
            verified_facts: [],
            completed_steps: [],
            dead_ends: [],
            next_actions: [],
            evidence_refs: [],
          }
        },
        hostVerifyRunner: async () => ({
          ok: true,
          exit_code: 0,
          command: 'pnpm test',
          stdout: 'passed',
          stderr: '',
        }),
        hostDeployRunner: createControlledHostDeployRunner({
          client,
          runnerId: 'runner-01',
          envVars: {},
          execCli: async ({ args }) => {
            if (args[2] === 'plan') {
              return {
                ok: true,
                exitCode: 0,
                command: 'plan',
                stdout: JSON.stringify({ ok: true, data: { plan_id: 'plan-wt-tick' } }),
                stderr: '',
              }
            }
            if (args[2] === 'push') {
              return {
                ok: true,
                exitCode: 0,
                command: 'push',
                stdout: JSON.stringify({
                  ok: true,
                  verdict: 'passed',
                  data: {
                    deployed: true,
                    release: { release_id: 'rel-wt-tick', provider_version_id: 'ver-wt-tick' },
                  },
                }),
                stderr: '',
              }
            }
            return {
              ok: true,
              exitCode: 0,
              command: 'project qa walkthrough',
              stdout: JSON.stringify({ ok: true, verdict: 'inconclusive', data: { required: 0 } }),
              stderr: '',
            }
          },
        }),
      })
      expect(tickSummary.results[0]?.ticket_status).toBe('in_review')
      expect(server2.ticketCloses).toHaveLength(0)
      expect(server2.breakerFailures).toHaveLength(0)
      expect(
        server2.ticketPatches.some((p) => String(p.body.note).includes('[Unverified Walkthrough]')),
      ).toBe(true)
      expect(server2.releasedLocks.some((l) => l.resource_key === 'deploy:demo-site:production')).toBe(
        true,
      )
      expect(server2.releasedLocks.some((l) => l.resource_key === 'repo:demo-site')).toBe(true)
    } finally {
      await server2.close()
    }

    // --- Path 3 (clean rollback + verified readback), Path 4 (rollback failure / empty stdout preserves deployed=true), Path 5 (rollback executed but readback mismatch / readback failure preserves deployed=true) ---
    const server345 = await startMockServer()
    try {
      const client = new DashboardHttpClient({ baseUrl: server345.baseUrl, token: 'test-tok' })

      const makeVerifyFailRunner = (opts: {
        rollbackRes: HostDeployCliExecResult | 'throw'
        readbackRes?: HostDeployCliExecResult | 'throw'
      }) =>
        createControlledHostDeployRunner({
          client,
          runnerId: 'runner-01',
          envVars: {},
          execCli: async ({ args }) => {
            if (args[2] === 'plan') {
              return {
                ok: true,
                exitCode: 0,
                command: 'plan',
                stdout: JSON.stringify({ ok: true, data: { plan_id: 'plan-rb' } }),
                stderr: '',
              }
            }
            if (args[2] === 'push') {
              return {
                ok: false,
                exitCode: 4,
                command: 'push',
                stdout: JSON.stringify({
                  ok: false,
                  data: {
                    deployed: true,
                    release: { release_id: 'rel-bad-1', provider_version_id: 'ver-bad-1' },
                  },
                  error: { code: 'DEPLOY_VERIFY_FAILED', reason: 'Health probe 500' },
                }),
                stderr: '',
              }
            }
            if (args[2] === 'rollback') {
              if (opts.rollbackRes === 'throw') throw new Error('Rollback ETIMEDOUT')
              return opts.rollbackRes
            }
            if (args[2] === 'releases') {
              if (opts.readbackRes === 'throw') throw new Error('Readback ETIMEDOUT')
              if (!opts.readbackRes) throw new Error('Unexpected readback call')
              return opts.readbackRes
            }
            throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
          },
        })

      // Path 3: Clean rollback + matching post-rollback readback
      const cleanRbRes = await makeVerifyFailRunner({
        rollbackRes: {
          ok: true,
          exitCode: 0,
          command: 'rollback',
          stdout: JSON.stringify({
            ok: true,
            verdict: 'passed',
            data: {
              executed: true,
              rolled_back_to: 'rel-prev-good',
              target_provider_version_id: 'ver-prev-good',
            },
          }),
          stderr: '',
        },
        readbackRes: {
          ok: true,
          exitCode: 0,
          command: 'releases',
          stdout: JSON.stringify({
            ok: true,
            verdict: 'passed',
            data: {
              latest_remote_version_id: 'ver-prev-good',
              in_sync: true,
              drift_detected: false,
            },
          }),
          stderr: '',
        },
      })({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-p003-path3',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })
      expect(cleanRbRes).toMatchObject({
        ok: false,
        deployed: false,
        push_executed: true,
        online_version_id: 'ver-bad-1',
        walkthrough_verdict: null,
        rollback_executed: true,
        rolled_back: true,
        rolled_back_to: 'rel-prev-good',
        post_rollback_version_id: 'ver-prev-good',
        final_online_version_id: 'ver-prev-good',
        human_verification_required: false,
      })

      // Path 4a: Rollback exits 0 with EMPTY stdout -> MUST NOT mark rolled_back=true, MUST preserve deployed=true
      const emptyRbRes = await makeVerifyFailRunner({
        rollbackRes: { ok: true, exitCode: 0, command: 'rollback', stdout: '', stderr: '' },
      })({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-p003-path4-empty',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })
      expect(emptyRbRes).toMatchObject({
        ok: false,
        deployed: true,
        push_executed: true,
        online_version_id: 'ver-bad-1',
        rollback_executed: false,
        rolled_back: false,
        rolled_back_to: null,
        post_rollback_version_id: null,
        final_online_version_id: 'ver-bad-1',
        human_verification_required: true,
      })
      expect(emptyRbRes.human_verification_warning).toContain('human verification required')

      // Path 4b: Rollback fails (exit 1) -> MUST preserve deployed=true (never flip deployed to false!)
      const failedRbRes = await makeVerifyFailRunner({
        rollbackRes: {
          ok: false,
          exitCode: 1,
          command: 'rollback',
          stdout: JSON.stringify({
            ok: false,
            error: { code: 'WRANGLER_ROLLBACK_FAILED', reason: 'Cloudflare API 500' },
          }),
          stderr: 'Cloudflare API 500',
        },
      })({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-p003-path4-fail',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })
      expect(failedRbRes).toMatchObject({
        ok: false,
        deployed: true,
        push_executed: true,
        online_version_id: 'ver-bad-1',
        rollback_executed: false,
        rolled_back: false,
        rolled_back_to: null,
        post_rollback_version_id: null,
        final_online_version_id: 'ver-bad-1',
        human_verification_required: true,
      })
      expect(failedRbRes.human_verification_warning).toContain('ver-bad-1')

      // Path 5a: Rollback executed (executed=true, rolled_back_to='rel-prev-good') BUT readback shows MISMATCH ('ver-bad-1' still live!)
      const mismatchRbRes = await makeVerifyFailRunner({
        rollbackRes: {
          ok: true,
          exitCode: 0,
          command: 'rollback',
          stdout: JSON.stringify({
            ok: true,
            verdict: 'passed',
            data: {
              executed: true,
              rolled_back_to: 'rel-prev-good',
              target_provider_version_id: 'ver-prev-good',
            },
          }),
          stderr: '',
        },
        readbackRes: {
          ok: true,
          exitCode: 0,
          command: 'releases',
          stdout: JSON.stringify({
            ok: true,
            verdict: 'inconclusive',
            data: {
              latest_remote_version_id: 'ver-bad-1',
              in_sync: false,
              drift_detected: true,
            },
          }),
          stderr: '',
        },
      })({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-p003-path5-mismatch',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })
      expect(mismatchRbRes).toMatchObject({
        ok: false,
        deployed: true,
        push_executed: true,
        online_version_id: 'ver-bad-1',
        rollback_executed: true,
        rolled_back: false,
        rolled_back_to: 'rel-prev-good',
        post_rollback_version_id: 'ver-bad-1',
        final_online_version_id: 'ver-bad-1',
        human_verification_required: true,
      })
      expect(mismatchRbRes.human_verification_warning).toContain('mismatch')

      // Path 5b: Rollback executed BUT readback fails/throws -> preserves last known deployed/online state + warns
      const readbackFailRes = await makeVerifyFailRunner({
        rollbackRes: {
          ok: true,
          exitCode: 0,
          command: 'rollback',
          stdout: JSON.stringify({
            ok: true,
            verdict: 'passed',
            data: {
              executed: true,
              rolled_back_to: 'rel-prev-good',
              target_provider_version_id: 'ver-prev-good',
            },
          }),
          stderr: '',
        },
        readbackRes: 'throw',
      })({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-p003-path5-rb-throw',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })
      expect(readbackFailRes).toMatchObject({
        ok: false,
        deployed: true,
        push_executed: true,
        online_version_id: 'ver-bad-1',
        rollback_executed: true,
        rolled_back: false,
        rolled_back_to: 'rel-prev-good',
        post_rollback_version_id: null,
        final_online_version_id: 'ver-bad-1',
        human_verification_required: true,
      })
      expect(readbackFailRes.human_verification_warning).toContain('Readback ETIMEDOUT')

      // All 5 runs released deploy locks cleanly
      expect(server345.acquiredLocks.length).toBe(5)
      expect(server345.releasedLocks.length).toBe(5)
    } finally {
      await server345.close()
    }

    // --- Path 6: Full success (production deploy + verified walkthrough passing cleanly -> ticket auto-closes to done, locks released, 0 breaker failures) ---
    const { repoDir: repoDir6 } = createRepoWithOrigin({ withAisaasConfig: true })
    const server6 = await startMockServer({
      tickets: [
        {
          ticket_id: 'TK-p003-full-success',
          project_id: 'demo-site',
          env: 'production',
          type: 'bug',
          priority: 'P1',
          status: 'ready',
          title: 'Deploy verified fix',
          description: 'Full success path',
          thread_seq: 1,
          payload: { execution_mode: 'scoped_repair', workdir: repoDir6 },
          created_at: new Date().toISOString(),
        },
      ],
    })
    try {
      const client = new DashboardHttpClient({ baseUrl: server6.baseUrl, token: 'test-tok' })
      const summary6 = await runDaemonTick({
        client,
        runnerId: 'runner-01',
        smokeUrl: 'https://demo-site.example.com',
        autonomy: 'A3',
        env: 'production',
        projectId: 'demo-site',
        executor: 'agy',
        inMemoryStore: true,
        enforceEvidenceGateOnMock: true,
        agyRunner: async (inv) => {
          writeFileSync(join(inv.cwd!, 'README.md'), 'verified-full-success\n', 'utf8')
          gitSync(inv.cwd!, ['add', 'README.md'])
          gitSync(inv.cwd!, ['commit', '-m', 'fix: verified full success'])
          return {
            ok: true,
            verdict: 'passed',
            resolution: 'fixed',
            duration_ms: 50,
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'scoped_repair',
            command: 'mock-agy',
            exit_code: 0,
            tokens_in: 10,
            tokens_out: 10,
            cost_usd: 0.001,
            summary: 'Verified production fix',
            verified_facts: [],
            completed_steps: [],
            dead_ends: [],
            next_actions: [],
            evidence_refs: [],
          }
        },
        hostVerifyRunner: async () => ({
          ok: true,
          exit_code: 0,
          command: 'pnpm test',
          stdout: 'passed',
          stderr: '',
        }),
        hostDeployRunner: createControlledHostDeployRunner({
          client,
          runnerId: 'runner-01',
          envVars: {},
          execCli: async ({ args }) => {
            if (args[2] === 'plan') {
              return {
                ok: true,
                exitCode: 0,
                command: 'plan',
                stdout: JSON.stringify({ ok: true, data: { plan_id: 'plan-full-6' } }),
                stderr: '',
              }
            }
            if (args[2] === 'push') {
              return {
                ok: true,
                exitCode: 0,
                command: 'push',
                stdout: JSON.stringify({
                  ok: true,
                  verdict: 'passed',
                  data: {
                    deployed: true,
                    release: { release_id: 'rel-full-6', provider_version_id: 'ver-full-6' },
                  },
                }),
                stderr: '',
              }
            }
            return {
              ok: true,
              exitCode: 0,
              command: 'project qa walkthrough',
              stdout: JSON.stringify({
                ok: true,
                verdict: 'passed',
                data: { required: 2, passed: 2, failed: 0, provider_version_id: 'ver-full-6' },
              }),
              stderr: '',
            }
          },
        }),
      })
      expect(summary6.results[0]?.ticket_status).toBe('done')
      expect(server6.ticketCloses).toHaveLength(1)
      expect(server6.breakerFailures).toHaveLength(0)
      expect(server6.releasedLocks.some((l) => l.resource_key === 'repo:demo-site')).toBe(true)
      expect(
        server6.releasedLocks.some((l) => l.resource_key === 'deploy:demo-site:production'),
      ).toBe(true)
    } finally {
      await server6.close()
    }
  })

  it('[P0-8] createControlledHostDeployRunner never self-forges AISAAS_DEPLOY_APPROVAL_TOKEN on production when unconfigured, and forwards explicit token when configured', async () => {
    const { repoDir, baseCommit } = createRepoWithOrigin({ withAisaasConfig: true })
    const server = await startMockServer()
    try {
      const client = new DashboardHttpClient({ baseUrl: server.baseUrl, token: 'test-tok' })
      const recordedCalls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = []

      const makeExec = (): HostDeployCliExecutor => async ({ args, env }) => {
        recordedCalls.push({ args: [...args], env: { ...env } })
        if (args[2] === 'plan') {
          return {
            ok: true,
            exitCode: 0,
            command: 'plan',
            stdout: JSON.stringify({ ok: true, data: { plan_id: 'plan-no-forge' } }),
            stderr: '',
          }
        }
        return {
          ok: true,
          exitCode: 0,
          command: 'push',
          stdout: JSON.stringify({
            ok: true,
            verdict: 'passed',
            data: {
              deployed: true,
              release: { release_id: 'rel-no-forge', provider_version_id: 'ver-no-forge' },
            },
          }),
          stderr: '',
        }
      }

      // 1. Without AISAAS_DEPLOY_APPROVAL_TOKEN -> must NOT forge patrol-host-deploy:* token in env or CLI args
      const unconfiguredRunner = createControlledHostDeployRunner({
        client,
        runnerId: 'runner-01',
        execCli: makeExec(),
        envVars: {
          AISAAS_PATROL_POST_DEPLOY_WALKTHROUGH: '0',
          AISAAS_DEPLOY_APPROVAL_TOKEN: '   ',
        },
      })
      await unconfiguredRunner({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-no-forge',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })

      expect(recordedCalls).toHaveLength(2)
      expect(recordedCalls[0]?.env.AISAAS_DEPLOY_APPROVAL_TOKEN).toBeUndefined()
      expect(recordedCalls[1]?.env.AISAAS_DEPLOY_APPROVAL_TOKEN).toBeUndefined()
      expect(recordedCalls[1]?.args).not.toContain('--approval-token')
      expect(JSON.stringify(recordedCalls)).not.toContain('patrol-host-deploy:')

      // 2. With explicit AISAAS_DEPLOY_APPROVAL_TOKEN -> forwards cleanly on production, and strips on sandbox
      recordedCalls.length = 0
      const explicitRunner = createControlledHostDeployRunner({
        client,
        runnerId: 'runner-01',
        execCli: makeExec(),
        envVars: {
          AISAAS_PATROL_POST_DEPLOY_WALKTHROUGH: '0',
          AISAAS_DEPLOY_APPROVAL_TOKEN: 'explicit-human-prod-approval-2026',
        },
      })
      await explicitRunner({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'production',
        ticketId: 'TK-explicit-prod',
        headCommit: baseCommit,
        autonomyLevel: 'A3',
      })
      expect(recordedCalls[1]?.env.AISAAS_DEPLOY_APPROVAL_TOKEN).toBe(
        'explicit-human-prod-approval-2026',
      )
      expect(recordedCalls[1]?.args).toContain('--approval-token')
      expect(
        recordedCalls[1]?.args[recordedCalls[1]!.args.indexOf('--approval-token') + 1],
      ).toBe('explicit-human-prod-approval-2026')

      recordedCalls.length = 0
      await explicitRunner({
        workdir: repoDir,
        projectId: 'demo-site',
        env: 'sandbox',
        ticketId: 'TK-sandbox-clean',
        headCommit: baseCommit,
      })
      expect(recordedCalls[1]?.env.AISAAS_DEPLOY_APPROVAL_TOKEN).toBeUndefined()
      expect(recordedCalls[1]?.args).not.toContain('--approval-token')
    } finally {
      await server.close()
    }
  })
})
