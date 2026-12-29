import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentRegistry,
  LocalLockManager,
  OrchestratorStore,
  signHumanApprovalToken,
  StateMachineEngine,
} from '../src/index.js'
import { execute as executePatrol } from '../entry.mjs'

const tempDirs: string[] = []
const envRestore: Array<[string, string | undefined]> = []

function makeTempDir(prefix = 'aisaas-patrol-hardening-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function setTempEnv(key: string, value: string | undefined): void {
  envRestore.push([key, process.env[key]])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

afterEach(() => {
  while (envRestore.length > 0) {
    const [k, v] = envRestore.pop()!
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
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

interface MockControlPlaneState {
  runs: Map<string, { run: Record<string, unknown>; tasks: Array<Record<string, unknown>> }>
  upsertedRuns: Array<Record<string, unknown>>
  evaluations: Array<Record<string, unknown>>
  proposals: Array<Record<string, unknown>>
  decisions: Array<{ proposalId: string; body: Record<string, unknown> }>
  rollbacks: Array<Record<string, unknown>>
  agents: Array<Record<string, unknown>>
  quotaGroups: Array<Record<string, unknown>>
  snapshots: Array<Record<string, unknown>>
  agentStatusPatches: Array<{ agentId: string; body: Record<string, unknown> }>
  loopLogQueries: string[]
  loopLogs: Array<Record<string, unknown>>
  headersSeen: Array<{ path: string; auth?: string; workspace?: string }>
}

async function startMockControlPlane(opts?: {
  agents?: Array<Record<string, unknown>>
  quotaGroups?: Array<Record<string, unknown>>
  runs?: Array<{ run: Record<string, unknown>; tasks?: Array<Record<string, unknown>> }>
  proposals?: Array<Record<string, unknown>>
  loopLogs?: Array<Record<string, unknown>>
  disableAgentPatch?: boolean
}): Promise<{ baseUrl: string; state: MockControlPlaneState; close: () => Promise<void> }> {
  const runsMap = new Map<
    string,
    { run: Record<string, unknown>; tasks: Array<Record<string, unknown>> }
  >()
  for (const r of opts?.runs ?? []) {
    runsMap.set(String(r.run.run_id), { run: r.run, tasks: r.tasks ?? [] })
  }

  const state: MockControlPlaneState = {
    runs: runsMap,
    upsertedRuns: [],
    evaluations: [],
    proposals: [...(opts?.proposals ?? [])],
    decisions: [],
    rollbacks: [],
    agents: [...(opts?.agents ?? [])],
    quotaGroups: [...(opts?.quotaGroups ?? [])],
    snapshots: [],
    agentStatusPatches: [],
    loopLogQueries: [],
    loopLogs: [...(opts?.loopLogs ?? [])],
    headersSeen: [],
  }

  const server: Server = createServer(async (req, res) => {
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = urlObj.pathname
    state.headersSeen.push({
      path: `${req.method} ${pathname}${urlObj.search}`,
      auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      workspace:
        typeof req.headers['x-workspace-id'] === 'string'
          ? req.headers['x-workspace-id']
          : undefined,
    })

    if (req.method === 'POST' && pathname === '/v1/control/runs') {
      const body = (await readBody(req)) as Record<string, unknown>
      state.upsertedRuns.push(body)
      state.runs.set(String(body.run_id), {
        run: body,
        tasks: Array.isArray(body.tasks) ? (body.tasks as Array<Record<string, unknown>>) : [],
      })
      return sendJson(res, 200, { ok: true, run_id: body.run_id, revision: body.revision ?? 1 })
    }

    const runMatch = /^\/v1\/control\/runs\/([^/]+)$/.exec(pathname)
    if (req.method === 'GET' && runMatch) {
      const id = decodeURIComponent(runMatch[1]!)
      const found = state.runs.get(id)
      if (!found) return sendJson(res, 404, { error: 'run_not_found' })
      return sendJson(res, 200, { run: found.run, tasks: found.tasks })
    }

    if (req.method === 'GET' && pathname === '/v1/control/loop-logs') {
      state.loopLogQueries.push(urlObj.search)
      return sendJson(res, 200, { logs: state.loopLogs })
    }

    if (req.method === 'POST' && pathname === '/v1/control/evaluations') {
      const body = (await readBody(req)) as Record<string, unknown>
      state.evaluations.push(body)
      return sendJson(res, 200, { ok: true, evaluation_id: body.evaluation_id })
    }

    if (req.method === 'GET' && pathname === '/v1/control/evolution/proposals') {
      return sendJson(res, 200, { proposals: state.proposals })
    }

    if (req.method === 'POST' && pathname === '/v1/control/evolution/proposals') {
      const body = (await readBody(req)) as Record<string, unknown>
      state.proposals.push(body)
      return sendJson(res, 200, { ok: true, proposal_id: body.proposal_id })
    }

    const decisionMatch = /^\/v1\/control\/evolution\/proposals\/([^/]+)\/decision$/.exec(pathname)
    if (req.method === 'POST' && decisionMatch) {
      const proposalId = decodeURIComponent(decisionMatch[1]!)
      const body = (await readBody(req)) as Record<string, unknown>
      state.decisions.push({ proposalId, body })
      return sendJson(res, 200, { ok: true })
    }

    if (req.method === 'POST' && pathname === '/v1/control/evolution/rollbacks') {
      const body = (await readBody(req)) as Record<string, unknown>
      state.rollbacks.push(body)
      return sendJson(res, 200, { ok: true })
    }

    if (req.method === 'GET' && pathname === '/v1/control/agents') {
      return sendJson(res, 200, { instances: state.agents, quota_groups: state.quotaGroups })
    }

    const patchAgentMatch = /^\/v1\/control\/agents\/([^/]+)\/status$/.exec(pathname)
    if (req.method === 'PATCH' && patchAgentMatch) {
      if (opts?.disableAgentPatch) {
        return sendJson(res, 404, { error: 'not_implemented' })
      }
      const agentId = decodeURIComponent(patchAgentMatch[1]!)
      const body = (await readBody(req)) as Record<string, unknown>
      state.agentStatusPatches.push({ agentId, body })
      const hit = state.agents.find((a) => a.agent_id === agentId)
      if (hit && body.status) hit.status = body.status
      return sendJson(res, 200, { ok: true })
    }

    if (req.method === 'POST' && pathname === '/v1/control/agents/snapshot') {
      const body = (await readBody(req)) as Record<string, unknown>
      state.snapshots.push(body)
      if (Array.isArray(body.instances)) {
        const runnerId = String(body.runner_id ?? '')
        state.agents = [
          ...state.agents.filter((a) => String(a.runner_id ?? '') !== runnerId),
          ...(body.instances as Array<Record<string, unknown>>),
        ]
      }
      return sendJson(res, 200, {
        ok: true,
        updated_instances: Array.isArray(body.instances) ? body.instances.length : 0,
        updated_quota_groups: Array.isArray(body.quota_groups) ? body.quota_groups.length : 0,
      })
    }

    return sendJson(res, 404, { error: 'not_found', pathname })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    state,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

function writeSavedLoginConfig(homeDir: string, baseUrl: string, token: string, workspace = 'ws-saved-1'): void {
  const cfgDir = join(homeDir, '.config', 'aisaas')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(
    join(cfgDir, 'config.json'),
    JSON.stringify(
      {
        active_context: 'sandbox-ctx',
        contexts: {
          'sandbox-ctx': {
            dashboard_url: baseUrl,
            token,
            workspace,
            default_env: 'sandbox',
          },
        },
      },
      null,
      2,
    ),
    'utf8',
  )
}

describe('Patrol commands.json contract & command-layer hardening (12-27)', () => {
  it('enforces commands.json schema contract: optional workflow with --loop, declared write-command flags, and accurate effects/auth/risk', () => {
    const commands = JSON.parse(
      readFileSync(join(process.cwd(), 'commands.json'), 'utf8'),
    ) as Array<{
      id: string
      inputSchema: { required?: string[]; properties?: Record<string, unknown> }
      effects: { local: string; remote: string }
      auth: string
      risk: string
    }>

    const byId = new Map(commands.map((c) => [c.id, c]))

    // 1. plan & run no longer force workflow in required
    expect(byId.get('ops.patrol.plan')!.inputSchema.required).not.toContain('workflow')
    expect(byId.get('ops.patrol.run')!.inputSchema.required).not.toContain('workflow')

    // 2. Declared flags preventing UNKNOWN_FLAG on write commands
    const rollbackProps = byId.get('ops.patrol.evolve.rollback')!.inputSchema.properties!
    expect(rollbackProps).toHaveProperty('lock-file')
    expect(rollbackProps).toHaveProperty('to-digest')

    const daemonProps = byId.get('ops.patrol.daemon')!.inputSchema.properties!
    expect(daemonProps).toHaveProperty('env-file')
    expect(daemonProps).toHaveProperty('interval')
    expect(daemonProps).toHaveProperty('max-items')
    expect(daemonProps).toHaveProperty('dashboard-url')
    expect(daemonProps).toHaveProperty('workspace')
    expect(daemonProps).toHaveProperty('context')
    expect(daemonProps).toHaveProperty('console-env')
    expect(daemonProps).toHaveProperty('allow-insecure-http')

    const promoteProps = byId.get('ops.patrol.evolve.promote')!.inputSchema.properties!
    expect(promoteProps).toHaveProperty('verdict-file')

    const retryProps = byId.get('ops.patrol.retry')!.inputSchema.properties!
    expect(retryProps).toHaveProperty('task-id')

    for (const agentCmdId of [
      'ops.patrol.agent.show',
      'ops.patrol.agent.probe',
      'ops.patrol.agent.drain',
      'ops.patrol.agent.enable',
    ]) {
      const props = byId.get(agentCmdId)!.inputSchema.properties!
      expect(props).toHaveProperty('agent-id')
      expect(props).toHaveProperty('env-file')
      expect(props).toHaveProperty('dashboard-url')
      expect(props).toHaveProperty('workspace')
      expect(props).toHaveProperty('context')
      expect(props).toHaveProperty('console-env')
      expect(props).toHaveProperty('allow-insecure-http')
    }

    // 3. Corrected effects, auth, risk metadata
    expect(byId.get('ops.patrol.agent.register')!.effects.remote).toBe('write')
    expect(byId.get('ops.patrol.agent.register')!.auth).toBe('optional')
    expect(byId.get('ops.patrol.evolve.propose')!.effects.remote).toBe('write')
    expect(byId.get('ops.patrol.evolve.propose')!.risk).toBe('medium')
    expect(byId.get('ops.patrol.loops')!.effects).toEqual({ local: 'write', remote: 'write' })
    expect(byId.get('ops.patrol.eval.run')!.effects.remote).toBe('write')
    expect(byId.get('ops.patrol.eval.run')!.risk).toBe('high')
    expect(byId.get('ops.patrol.evolve.test')!.effects).toEqual({ local: 'write', remote: 'read' })
    expect(byId.get('ops.patrol.evolve.test')!.risk).toBe('high')
    expect(byId.get('ops.patrol.cancel')!.effects.remote).toBe('write')
    expect(byId.get('ops.patrol.agent.drain')!.effects.local).toBe('write')
    expect(byId.get('ops.patrol.agent.enable')!.effects.local).toBe('write')
  })

  it('pipeline: plan/run require workflow||loop (with shorthand support), run never fake-succeeds without taskExecutor, syncs real SQLite tasks via saved login credentials', async () => {
    const dir = makeTempDir()
    const stateDir = join(dir, 'state')
    const homeDir = join(dir, 'home')

    // Missing both --workflow and --loop throws MISSING_REQUIRED_FLAG
    await expect(
      executePatrol('ops.patrol.plan', { flags: { project: 'demo', env: 'sandbox' } }),
    ).rejects.toMatchObject({ code: 'MISSING_REQUIRED_FLAG' })

    await expect(
      executePatrol('ops.patrol.run', { flags: { project: 'demo', env: 'sandbox' } }),
    ).rejects.toMatchObject({ code: 'MISSING_REQUIRED_FLAG' })

    // Shorthand --loop L1_qa works without --workflow
    const shorthandPlan = await executePatrol('ops.patrol.plan', {
      flags: { project: 'demo', env: 'sandbox', loop: 'L1_qa' },
    })
    expect(shorthandPlan.workflow_id).toBe('aisaaskit-loop-qa')
    expect(shorthandPlan.loop_id).toBe('L1_saas_qa_repair')

    // Register agents, then run WITHOUT ctx.taskExecutor -> MUST NOT fake-succeed!
    const agentsYaml = join(dir, 'agents.yaml')
    writeFileSync(
      agentsYaml,
      [
        'runner_id: runner-no-fake',
        'quota_groups:',
        '  qg-1:',
        '    max_parallel: 2',
        'instances:',
        '  - agent_id: ag-1',
        '    model_profile_id: gemini-pro',
        '    quota_group_id: qg-1',
        '    roles: [planner, inspector, triage, repairer, validator]',
      ].join('\n'),
      'utf8',
    )

    const mock = await startMockControlPlane()
    writeSavedLoginConfig(homeDir, mock.baseUrl, 'saved-login-tok-123', 'ws-patrol-99')
    setTempEnv('AISAAS_HOME_DIR', homeDir)

    try {
      // No --url passed! Must auto-connect via saved config.json credentials and forward X-Workspace-Id
      const runOut = await executePatrol('ops.patrol.run', {
        cwd: dir,
        flags: {
          project: 'demo-app',
          env: 'sandbox',
          loop: 'L1_qa',
          'agents-config': agentsYaml,
          'state-dir': stateDir,
        },
      })
      expect(runOut.status).toBe('queued')
      expect(runOut.execution_mode).toBe('queued_for_daemon')
      expect(String(runOut.hint ?? '')).toContain('ops patrol daemon')
      expect(runOut.executed_tasks).toBeUndefined()
      expect(runOut.remote_synced).toBe(true)

      // Verify remote upsertRun sent REAL SQLite task states (first task queued, downstream pending; zero fake 'succeeded')
      expect(mock.state.upsertedRuns).toHaveLength(1)
      const upserted = mock.state.upsertedRuns[0]!
      expect(upserted.status).toBe('queued')
      const syncedTasks = upserted.tasks as Array<{ status: string }>
      expect(syncedTasks.length).toBe(6)
      expect(syncedTasks.every((t) => t.status !== 'succeeded')).toBe(true)
      expect(syncedTasks[0]?.status).toBe('queued')
      expect(syncedTasks.slice(1).every((t) => t.status === 'pending')).toBe(true)

      const runPostHeader = mock.state.headersSeen.find((h) => h.path === 'POST /v1/control/runs')
      expect(runPostHeader?.auth).toBe('Bearer saved-login-tok-123')
      expect(runPostHeader?.workspace).toBe('ws-patrol-99')

      // ops patrol loops supports L1_qa/L2_sdk/L3_growth/L4_evolve shorthands + --console-env
      const loopsRes = await executePatrol('ops.patrol.loops', {
        flags: {
          'loop-id': 'L2_sdk',
          'console-env': 'sandbox',
        },
      })
      expect(loopsRes.source).toBe('dashboard')
      expect(mock.state.loopLogQueries[0]).toContain('loop_id=L2_sdk_cli_qa_repair')
    } finally {
      await mock.close()
    }
  })

  it('pipeline: resume/retry/cancel refuse silent fake success, enforce strict state machine rules, and preserve active local_locks on cancel', async () => {
    const dir = makeTempDir()
    const stateDir = join(dir, 'state')
    const homeDir = join(dir, 'home')
    const mock = await startMockControlPlane()
    writeSavedLoginConfig(homeDir, mock.baseUrl, 'saved-tok-rrc')
    setTempEnv('AISAAS_HOME_DIR', homeDir)

    try {
      // 1. Unknown runId in non-local mode returns explicit run_not_found (never silent ok)
      const missingResume = await executePatrol('ops.patrol.resume', {
        positionals: ['run-missing-999'],
        flags: { env: 'sandbox', 'state-dir': stateDir },
      })
      expect(missingResume.error).toBe('run_not_found')

      const missingRetry = await executePatrol('ops.patrol.retry', {
        flags: { id: 'run-missing-999', task: 'step_1', env: 'sandbox', 'state-dir': stateDir },
      })
      expect(missingRetry.error).toBe('run_not_found')

      const missingCancel = await executePatrol('ops.patrol.cancel', {
        positionals: ['run-missing-999'],
        flags: { env: 'sandbox', 'state-dir': stateDir },
      })
      expect(missingCancel.error).toBe('run_not_found')

      // 2. Seed a local run with tasks in various states & an active local lock
      const runOut = await executePatrol('ops.patrol.run', {
        cwd: dir,
        flags: {
          project: 'site-sm',
          env: 'sandbox',
          workflow: 'aisaaskit-loop-qa',
          'state-dir': stateDir,
        },
      })
      const runId = String(runOut.run_id)
      const store = new OrchestratorStore(join(stateDir, 'orchestrator.sqlite'))
      try {
        const sm = new StateMachineEngine(store)
        const locks = new LocalLockManager(store)
        const t1 = `${runId}:step_graph_diff`
        const t2 = `${runId}:step_walkthrough`
        const tFailed = `${runId}:step_failed_branch`

        sm.transitionRun(runId, 'running', 'started', 'test')

        // t1 -> succeeded
        sm.transitionTask(t1, 'leased', 'leased', 'test')
        sm.transitionTask(t1, 'running', 'running', 'test')
        sm.transitionTask(t1, 'succeeded', 'done', 'test')

        // t2 -> running + hold an active local lock
        sm.transitionTask(t2, 'queued', 'q', 'test')
        sm.transitionTask(t2, 'leased', 'l', 'test')
        sm.transitionTask(t2, 'running', 'r', 'test')
        locks.acquireBatch([
          {
            lock_key: `worktree:${runId}:t2`,
            lock_kind: 'worktree',
            owner_task_id: t2,
            owner_attempt_id: `att-${runId}-t2`,
            agent_id: 'ag-1',
            fencing_token: 1,
            ttl_ms: 60_000,
          },
        ])

        // tFailed -> failed (parallel branch depending on succeeded t1)
        sm.createTask({
          task_id: tFailed,
          run_id: runId,
          project_id: 'site-sm',
          env: 'sandbox',
          role_id: 'inspector',
          step_type: 'command',
          depends_on: [t1],
          base_commit: 'HEAD',
          write_scope: [],
          verification_criteria: 'verify failed branch',
          side_effect_kind: 'read_only',
          initial_status: 'queued',
          actor_id: 'test',
        })
        sm.transitionTask(tFailed, 'leased', 'l', 'test')
        sm.transitionTask(tFailed, 'failed', 'boom', 'test')
      } finally {
        store.close()
      }

      // retry rejects running & succeeded tasks, allows failed task
      await expect(
        executePatrol('ops.patrol.retry', {
          flags: { id: runId, task: 'step_walkthrough', env: 'local', 'state-dir': stateDir },
        }),
      ).rejects.toThrow(/in status 'running'/)

      await expect(
        executePatrol('ops.patrol.retry', {
          flags: { id: runId, task: 'step_graph_diff', env: 'local', 'state-dir': stateDir },
        }),
      ).rejects.toThrow(/in status 'succeeded'/)

      const retryFailed = await executePatrol('ops.patrol.retry', {
        flags: { id: runId, task: 'step_failed_branch', env: 'local', 'state-dir': stateDir },
      })
      expect(retryFailed.status).toBe('attempt_scheduled')
      expect(retryFailed.previous_status).toBe('failed')

      // Missing task on existing run returns task_not_found
      const missingTask = await executePatrol('ops.patrol.retry', {
        flags: { id: runId, task: 'step_nonexistent', env: 'local', 'state-dir': stateDir },
      })
      expect(missingTask.error).toBe('task_not_found')

      // cancel MUST NOT delete active local_locks, reports reconcile_in_flight: false & active_locks_remaining: 1,
      // AND syncs via saved login credentials without --url
      const cancelRes = await executePatrol('ops.patrol.cancel', {
        positionals: [runId],
        flags: { env: 'sandbox', 'state-dir': stateDir },
      })
      expect(cancelRes.status).toBe('canceled')
      expect(cancelRes.reconcile_in_flight).toBe(false)
      expect(cancelRes.active_locks_remaining).toBe(1)
      expect(cancelRes.remote_synced).toBe(true)

      const verifyStore = new OrchestratorStore(join(stateDir, 'orchestrator.sqlite'))
      try {
        const remainingLocks = new LocalLockManager(verifyStore).listActive()
        expect(remainingLocks).toHaveLength(1)
        expect(remainingLocks[0]?.lock_key).toBe(`worktree:${runId}:t2`)
      } finally {
        verifyStore.close()
      }

      // retry rejects when parent run is canceled
      await expect(
        executePatrol('ops.patrol.retry', {
          flags: { id: runId, task: 'step_reproduce_and_repair', env: 'local', 'state-dir': stateDir },
        }),
      ).rejects.toThrow(/terminal state 'canceled'/)

      // Seed a failed run -> cancel refuses to overwrite failed -> canceled, resume refuses terminal failed!
      const failedRun = await executePatrol('ops.patrol.run', {
        cwd: dir,
        flags: { project: 'site-sm', env: 'local', workflow: 'aisaaskit-loop-qa', 'state-dir': stateDir },
      })
      const failStore = new OrchestratorStore(join(stateDir, 'orchestrator.sqlite'))
      try {
        new StateMachineEngine(failStore).transitionRun(failedRun.run_id, 'failed', 'fatal_err', 'test')
      } finally {
        failStore.close()
      }
      await expect(
        executePatrol('ops.patrol.cancel', {
          positionals: [failedRun.run_id],
          flags: { env: 'local', 'state-dir': stateDir },
        }),
      ).rejects.toThrow(/already failed/)

      await expect(
        executePatrol('ops.patrol.resume', {
          positionals: [failedRun.run_id],
          flags: { env: 'local', 'state-dir': stateDir },
        }),
      ).rejects.toThrow(/terminal state 'failed'/)
    } finally {
      await mock.close()
    }
  })

  it('evolution & eval: enforces promote triple-gate (blind replay, single-var union, terminal & token replay), authentic rollback history/targeting/remote-sync, string[] notices, and saved-login remote sync', async () => {
    const dir = makeTempDir()
    const stateDir = join(dir, 'state')
    const homeDir = join(dir, 'home')
    const lockFile = join(dir, 'aisaas.lock')
    const secret = 'hardening-a4-signing-secret-2026'
    setTempEnv('AISAAS_APPROVAL_SIGNING_SECRET', secret)

    const mock = await startMockControlPlane()
    writeSavedLoginConfig(homeDir, mock.baseUrl, 'saved-evo-tok', 'ws-evo-1')
    setTempEnv('AISAAS_HOME_DIR', homeDir)

    try {
      // 1. eval.run syncs to Control Plane via saved login config without explicit --url
      const evalFixture = join(dir, 'eval-ds.json')
      writeFileSync(
        evalFixture,
        JSON.stringify({
          confirmed_valid_deduped_findings: 5,
          adjudicated_deduped_findings: 5,
          total_deduped_findings: 5,
          seeded_defects: [{ id: 'd1', severity: 'P1', detected: true }],
          triage_cases: [],
          confirmed_defects_started_fixing: 2,
          first_patch_independently_verified: 2,
          interrupted_or_pending_verify: 0,
          flaky_steps: 0,
          total_required_executed_steps: 5,
          recurred_same_root_cause: 0,
          completed_observation_findings: 0,
          total_incremental_attempt_cost_usd: 0.1,
          unique_independently_verified_fixes: 2,
          unknown_cost_attempts: 0,
          attempt_durations_ms: [100],
          sample_count: 5,
        }),
        'utf8',
      )
      const evalRes = await executePatrol('ops.patrol.eval.run', {
        cwd: dir,
        flags: {
          suite: 'patrol-gates',
          target: 'aisaaskit-loop-qa@1.0.0',
          project: 'site-evo',
          env: 'sandbox',
          fixture: evalFixture,
          'state-dir': stateDir,
        },
      })
      expect(evalRes.remote_synced).toBe(true)
      expect(mock.state.evaluations).toHaveLength(1)

      // 2. evolve.test notices are strictly string[] (never mixed with objects)
      const unknownTest = await executePatrol('ops.patrol.evolve.test', {
        cwd: dir,
        flags: { id: 'evp-missing-xyz', suite: 'patrol-gates', env: 'local', 'state-dir': stateDir },
      })
      expect(Array.isArray(unknownTest.notices)).toBe(true)
      expect(unknownTest.notices.length).toBe(1)
      expect(unknownTest.notices.every((n: unknown) => typeof n === 'string')).toBe(true)

      // 3. Seed proposals to test all 3 promote gates
      mkdirSync(stateDir, { recursive: true })
      const proposalsFile = join(stateDir, 'evolution-proposals.json')
      writeFileSync(
        proposalsFile,
        JSON.stringify(
          [
            {
              proposal_id: 'evp-untested',
              status: 'pending',
              target_workflow: 'aisaaskit-loop-qa',
              target_skill: 'aisaaskit-dev',
              touched_paths: ['skills/aisaaskit-dev/SKILL.md'],
            },
            {
              proposal_id: 'evp-multi-bypass',
              status: 'pending',
              promotable: true,
              last_test_verdict: 'improved',
              target_workflow: 'aisaaskit-loop-qa',
              target_skill: 'aisaaskit-dev',
              touched_paths: ['skills/aisaaskit-dev/SKILL.md', 'skills/aisaaskit-seo-geo/SKILL.md'],
            },
            {
              proposal_id: 'evp-rejected',
              status: 'rejected',
              promotable: true,
              last_test_verdict: 'improved',
              target_workflow: 'aisaaskit-loop-qa',
              target_skill: 'aisaaskit-dev',
              touched_paths: ['skills/aisaaskit-dev/SKILL.md'],
            },
            {
              proposal_id: 'evp-v1',
              status: 'pending',
              promotable: true,
              last_test_verdict: 'improved',
              candidate_version: '1.1.0',
              target_workflow: 'aisaaskit-loop-qa',
              target_skill: 'aisaaskit-dev',
              touched_paths: ['skills/aisaaskit-dev/SKILL.md'],
            },
            {
              proposal_id: 'evp-v2',
              status: 'pending',
              promotable: true,
              last_test_verdict: 'improved',
              candidate_version: '1.2.0',
              target_workflow: 'aisaaskit-loop-qa',
              target_skill: 'aisaaskit-dev',
              touched_paths: ['skills/aisaaskit-dev/SKILL.md'],
            },
          ],
          null,
          2,
        ),
        'utf8',
      )

      // Gate A: Untested proposal without --comparison MUST be blocked even with valid signed A4 token
      const tokUntested = signHumanApprovalToken({ proposalId: 'evp-untested', secret })
      const blockedUntested = await executePatrol('ops.patrol.evolve.promote', {
        cwd: dir,
        flags: {
          id: 'evp-untested',
          'approval-token': tokUntested,
          env: 'sandbox',
          'state-dir': stateDir,
          'lock-file': lockFile,
        },
      })
      expect(blockedUntested.promoted).toBe(false)
      expect(blockedUntested.blocked).toBe(true)
      expect(String(blockedUntested.reasons?.[0] ?? '')).toContain('BLIND_REPLAY_REQUIRED')

      // Gate B: Single-variable bypass blocked on UNION of stored + explicit paths (both test & promote!)
      const testBypass = await executePatrol('ops.patrol.evolve.test', {
        cwd: dir,
        flags: {
          id: 'evp-multi-bypass',
          suite: 'patrol-gates',
          'touched-paths': 'skills/aisaaskit-dev/SKILL.md',
          env: 'local',
          'state-dir': stateDir,
        },
      })
      expect(testBypass.promotable).toBe(false)
      expect(testBypass.verdict).toBe('regressed')

      const tokBypass = signHumanApprovalToken({ proposalId: 'evp-multi-bypass', secret })
      const promoteBypass = await executePatrol('ops.patrol.evolve.promote', {
        cwd: dir,
        flags: {
          id: 'evp-multi-bypass',
          'approval-token': tokBypass,
          'touched-paths': 'skills/aisaaskit-dev/SKILL.md',
          env: 'sandbox',
          'state-dir': stateDir,
          'lock-file': lockFile,
        },
      })
      expect(promoteBypass.promoted).toBe(false)
      expect(promoteBypass.blocked).toBe(true)

      // Gate C1: Terminal status ('rejected') cannot be promoted
      const tokRejected = signHumanApprovalToken({ proposalId: 'evp-rejected', secret })
      const promoteRejected = await executePatrol('ops.patrol.evolve.promote', {
        cwd: dir,
        flags: {
          id: 'evp-rejected',
          'approval-token': tokRejected,
          env: 'sandbox',
          'state-dir': stateDir,
          'lock-file': lockFile,
        },
      })
      expect(promoteRejected.promoted).toBe(false)
      expect(promoteRejected.blocked).toBe(true)
      expect(String(promoteRejected.reasons?.[0] ?? '')).toContain('PROPOSAL_TERMINAL_STATE')

      // Promote v1 then v2 (syncing to Control Plane via saved login credentials without --url)
      const tokV1 = signHumanApprovalToken({ proposalId: 'evp-v1', secret })
      const promoV1 = await executePatrol('ops.patrol.evolve.promote', {
        cwd: dir,
        flags: {
          id: 'evp-v1',
          'approval-token': tokV1,
          env: 'sandbox',
          'state-dir': stateDir,
          'lock-file': lockFile,
        },
      })
      expect(promoV1.promoted).toBe(true)
      expect(promoV1.remote_synced).toBe(true)
      const v1Digest = String(promoV1.promoted_digest)
      expect(v1Digest).toMatch(/^sha256:/)

      // Gate C2: Already promoted proposal rejected + token replay rejected!
      const replayPromo = await executePatrol('ops.patrol.evolve.promote', {
        cwd: dir,
        flags: {
          id: 'evp-v1',
          'approval-token': tokV1,
          env: 'sandbox',
          'state-dir': stateDir,
          'lock-file': lockFile,
        },
      })
      expect(replayPromo.promoted).toBe(false)
      expect(replayPromo.blocked).toBe(true)

      // Reset evp-v1 status manually to pending to specifically test token replay guard in isolation
      const rawProps = JSON.parse(readFileSync(proposalsFile, 'utf8')) as Array<Record<string, unknown>>
      const v1Prop = rawProps.find((p) => p.proposal_id === 'evp-v1')!
      v1Prop.status = 'pending'
      writeFileSync(proposalsFile, JSON.stringify(rawProps, null, 2), 'utf8')

      const replayTokenBlocked = await executePatrol('ops.patrol.evolve.promote', {
        cwd: dir,
        flags: {
          id: 'evp-v1',
          'approval-token': tokV1,
          env: 'sandbox',
          'state-dir': stateDir,
          'lock-file': lockFile,
        },
      })
      expect(replayTokenBlocked.promoted).toBe(false)
      expect(replayTokenBlocked.blocked).toBe(true)
      expect(replayTokenBlocked.replay_token_rejected).toBe(true)

      // Restore v1 status to promoted & promote v2
      v1Prop.status = 'promoted'
      writeFileSync(proposalsFile, JSON.stringify(rawProps, null, 2), 'utf8')

      const tokV2 = signHumanApprovalToken({ proposalId: 'evp-v2', secret })
      const promoV2 = await executePatrol('ops.patrol.evolve.promote', {
        cwd: dir,
        flags: {
          id: 'evp-v2',
          'approval-token': tokV2,
          env: 'sandbox',
          'state-dir': stateDir,
          'lock-file': lockFile,
        },
      })
      expect(promoV2.promoted).toBe(true)

      // Rollback rejects unknown version without --to-digest (no fabricated digest!)
      await expect(
        executePatrol('ops.patrol.evolve.rollback', {
          cwd: dir,
          flags: {
            workflow: 'aisaaskit-dev',
            'to-version': '9.9.9-bogus',
            env: 'sandbox',
            'state-dir': stateDir,
            'lock-file': lockFile,
          },
        }),
      ).rejects.toThrow(/not found in lock\/proposal history/)

      // Rollback to historical 1.1.0 restores REAL historical digest, ONLY marks evp-v2 rolled_back (keeps evp-v1 promoted!), AND syncs to remote Control Plane!
      const rbRes = await executePatrol('ops.patrol.evolve.rollback', {
        cwd: dir,
        flags: {
          workflow: 'aisaaskit-dev',
          'to-version': '1.1.0',
          env: 'sandbox',
          'state-dir': stateDir,
          'lock-file': lockFile,
        },
      })
      expect(rbRes.rolled_back).toBe(true)
      expect(rbRes.digest).toBe(v1Digest)
      expect(rbRes.rolled_back_proposal_ids).toEqual(['evp-v2'])
      expect(rbRes.remote_synced).toBe(true)

      const lockAfterRb = JSON.parse(readFileSync(lockFile, 'utf8')) as {
        skills: Record<string, { version: string; digest: string }>
      }
      expect(lockAfterRb.skills['aisaaskit-dev']?.version).toBe('1.1.0')
      expect(lockAfterRb.skills['aisaaskit-dev']?.digest).toBe(v1Digest)

      const propsAfterRb = JSON.parse(readFileSync(proposalsFile, 'utf8')) as Array<Record<string, unknown>>
      expect(propsAfterRb.find((p) => p.proposal_id === 'evp-v2')?.status).toBe('rolled_back')
      expect(propsAfterRb.find((p) => p.proposal_id === 'evp-v1')?.status).toBe('promoted')
      expect(
        mock.state.decisions.some(
          (d) => d.proposalId === 'evp-v2' && d.body.decision === 'rollback',
        ),
      ).toBe(true)
    } finally {
      await mock.close()
    }
  })

  it('agent: conserves paused/other in pool stats, local probe/drain/enable use AgentRegistry state machine, remote probe syncs status, and 404 fallback preserves sibling agents', async () => {
    const dir = makeTempDir()
    const stateDir = join(dir, 'state')
    const credFile = join(dir, 'agent.cred')
    writeFileSync(credFile, 'valid-cred', 'utf8')

    // 1. Local AgentRegistry state machine: probe online failure updates revision + state_events + last_probe_at
    const agentsYaml = join(dir, 'agents.yaml')
    writeFileSync(
      agentsYaml,
      [
        'runner_id: runner-local-ag',
        'quota_groups:',
        '  qg-main:',
        '    max_parallel: 2',
        'instances:',
        '  - agent_id: ag-health',
        '    model_profile_id: gemini-pro',
        '    quota_group_id: qg-main',
        '    roles: [inspector]',
        `    credential_ref: file:${credFile}`,
      ].join('\n'),
      'utf8',
    )
    await executePatrol('ops.patrol.agent.register', {
      cwd: dir,
      flags: { file: agentsYaml, env: 'local', 'state-dir': stateDir },
    })
    const probeOnline = await executePatrol('ops.patrol.agent.probe', {
      flags: { id: 'ag-health', env: 'local', 'state-dir': stateDir },
    })
    expect(probeOnline.online).toBe(1)
    const revBeforeFail = Number(probeOnline.instances[0].revision)

    // Remove credential file so online agent fails health check -> must go through registry.probeAgent!
    rmSync(credFile)
    const probeFail = await executePatrol('ops.patrol.agent.probe', {
      flags: { id: 'ag-health', env: 'local', 'state-dir': stateDir },
    })
    expect(probeFail.online).toBe(0)
    expect(probeFail.instances[0].status).toBe('offline')
    expect(Number(probeFail.instances[0].revision)).toBeGreaterThan(revBeforeFail)
    expect(typeof probeFail.instances[0].last_probe_at).toBe('string')

    const store = new OrchestratorStore(join(stateDir, 'orchestrator.sqlite'))
    try {
      const events = store.getStateEvents('agent', 'ag-health')
      expect(events.some((e) => e.from_state === 'probing' && e.to_state === 'offline')).toBe(true)
    } finally {
      store.close()
    }

    // Illegal local drain of offline agent throws via AgentRegistry.drainAgent
    await expect(
      executePatrol('ops.patrol.agent.drain', {
        flags: { id: 'ag-health', env: 'local', 'state-dir': stateDir },
      }),
    ).rejects.toThrow(/Cannot drain agent in status 'offline'/)

    // 2. Remote pool aggregation conserves online + draining + paused + offline + other === total,
    // remote probe syncs status back, and 404 snapshot fallback preserves all sibling agents on same runner!
    const mock = await startMockControlPlane({
      disableAgentPatch: true,
      agents: [
        {
          agent_id: 'ag-r1-online',
          runner_id: 'runner-1',
          model_profile_id: 'gemini-pro',
          roles: ['repairer'],
          quota_group_id: 'qg-r1',
          slots: 1,
          active_leases: 0,
          status: 'online',
        },
        {
          agent_id: 'ag-r1-paused',
          runner_id: 'runner-1',
          model_profile_id: 'gemini-pro',
          roles: ['repairer'],
          quota_group_id: 'qg-r1',
          slots: 1,
          active_leases: 0,
          status: 'paused',
        },
        {
          agent_id: 'ag-r1-degraded',
          runner_id: 'runner-1',
          model_profile_id: 'gemini-pro',
          roles: ['repairer'],
          quota_group_id: 'qg-r1',
          slots: 1,
          active_leases: 0,
          status: 'degraded',
        },
        {
          agent_id: 'ag-r1-offline',
          runner_id: 'runner-1',
          model_profile_id: 'gemini-pro',
          roles: ['repairer'],
          quota_group_id: 'qg-r1',
          slots: 1,
          active_leases: 0,
          status: 'offline',
        },
      ],
      quotaGroups: [{ quota_group_id: 'qg-r1', max_parallel: 4, active_count: 0 }],
    })

    try {
      const poolRes = await executePatrol('ops.patrol.agent.list', {
        flags: { url: mock.baseUrl, workspace: 'ws-ag-1', 'by-pool': true },
      })
      const repPool = poolRes.pools.find((p: { role: string }) => p.role === 'repairer')
      expect(repPool.total).toBe(4)
      expect(repPool.online).toBe(1)
      expect(repPool.paused).toBe(1)
      expect(repPool.offline).toBe(1)
      expect(repPool.other).toBe(1)
      expect(repPool.draining).toBe(0)
      expect(repPool.online + repPool.draining + repPool.paused + repPool.offline + repPool.other).toBe(
        repPool.total,
      )
      expect(
        mock.state.headersSeen.some(
          (h) => h.path === 'GET /v1/control/agents' && h.workspace === 'ws-ag-1',
        ),
      ).toBe(true)

      // Remote probe transitions ag-r1-offline -> online and syncs back via full-runner snapshot (preserving all 4 agents!)
      const remoteProbe = await executePatrol('ops.patrol.agent.probe', {
        flags: { url: mock.baseUrl, id: 'ag-r1-offline', env: 'sandbox' },
      })
      expect(remoteProbe.remote_synced).toBe(true)
      expect(remoteProbe.online).toBe(1)
      expect(mock.state.snapshots).toHaveLength(1)
      const probeSnapInstances = (mock.state.snapshots[0]!.instances ?? []) as Array<{
        agent_id: string
        status: string
      }>
      expect(probeSnapInstances).toHaveLength(4)
      expect(probeSnapInstances.find((i) => i.agent_id === 'ag-r1-offline')?.status).toBe('online')
      expect(probeSnapInstances.find((i) => i.agent_id === 'ag-r1-paused')?.status).toBe('paused')

      // Remote drain on 404 fallback pushes ALL 4 sibling instances for runner-1, updating only ag-r1-online
      await executePatrol('ops.patrol.agent.drain', {
        flags: { url: mock.baseUrl, id: 'ag-r1-online', env: 'sandbox' },
      })
      expect(mock.state.snapshots).toHaveLength(2)
      const drainSnapInstances = (mock.state.snapshots[1]!.instances ?? []) as Array<{
        agent_id: string
        status: string
      }>
      expect(drainSnapInstances).toHaveLength(4)
      expect(drainSnapInstances.find((i) => i.agent_id === 'ag-r1-online')?.status).toBe('draining')
      expect(drainSnapInstances.find((i) => i.agent_id === 'ag-r1-paused')?.status).toBe('paused')
    } finally {
      await mock.close()
    }
  })
})
