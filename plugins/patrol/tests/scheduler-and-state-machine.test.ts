import { describe, expect, it } from 'vitest'
import {
  OrchestratorStore,
  AgentRegistry,
  StateMachineEngine,
  LocalLockManager,
  DagScheduler,
  compileTaskDag,
  checkIndependenceGate,
  executeQueuedRunWithScheduler,
  verifyModelReceipt,
  STANDARD_ROLES,
} from '../src/index.js'

const SAMPLE_AGENTS_YAML = `
runner_id: mac-local-01
max_parallel: 5
model_profiles:
  coder-pro-a:
    provider: vendor-a
    model_family: family-a
    model_version: coder-a-2026
    reasoning_tier: standard
    modalities: [text]
    supports_tools: true
    price_per_1m_in: 1.5
    price_per_1m_out: 4.5
  coder-pro-b:
    provider: vendor-b
    model_family: family-b
    model_version: coder-b-2026
    reasoning_tier: standard
    modalities: [text]
    supports_tools: true
    price_per_1m_in: 2.0
    price_per_1m_out: 6.0
  flagship-reasoner:
    provider: vendor-c
    model_family: family-c
    model_version: reasoner-flagship
    reasoning_tier: strong
    modalities: [text]
    supports_tools: true
    price_per_1m_in: 5.0
    price_per_1m_out: 15.0
quota_groups:
  coding_pool_a:
    max_parallel: 2
    rpm_limit: 60
  coding_pool_b:
    max_parallel: 1
  strong_reasoning:
    max_parallel: 1
instances:
  - agent_id: code-a1
    runtime: workspace-cli
    model_profile_id: coder-pro-a
    roles: [builder, repairer]
    quota_group_id: coding_pool_a
    slots: 1
  - agent_id: code-a2
    runtime: workspace-cli
    model_profile_id: coder-pro-a
    roles: [builder, repairer]
    quota_group_id: coding_pool_a
    slots: 1
  - agent_id: code-b1
    runtime: workspace-cli
    model_profile_id: coder-pro-b
    roles: [builder, repairer, reviewer]
    quota_group_id: coding_pool_b
    slots: 1
  - agent_id: judge-01
    runtime: workspace-cli
    model_profile_id: flagship-reasoner
    roles: [reviewer, validator, evaluator]
    quota_group_id: strong_reasoning
    slots: 1
`

describe('Registry, DAG Compiler, QuotaGroup Concurrency, 429 Fallback, COI & Fencing', () => {
  it('supports all 9 standard roles, idempotent YAML registration, health probe, graceful drain, and receipt verification', () => {
    expect(Object.keys(STANDARD_ROLES)).toEqual(
      expect.arrayContaining([
        'triage',
        'growth-analyst',
        'planner',
        'diagnostician',
        'builder',
        'repairer',
        'inspector',
        'reviewer',
        'validator',
        'evaluator',
      ]),
    )

    expect(verifyModelReceipt('coder-a-2026', 'coder-a-2026').receipt_status).toBe('verified')
    expect(verifyModelReceipt('coder-a-2026', null).receipt_status).toBe('unverified')

    const store = new OrchestratorStore()
    const registry = new AgentRegistry(store)

    // Dry run does not persist
    const dry = registry.registerFromYamlOrJson(SAMPLE_AGENTS_YAML, { dryRun: true })
    expect(dry.dry_run).toBe(true)
    expect(dry.actions.every((a) => a.action === 'created')).toBe(true)
    expect(registry.listInstances()).toHaveLength(0)

    // Real registration
    const first = registry.registerFromYamlOrJson(SAMPLE_AGENTS_YAML)
    expect(first.actions.every((a) => a.action === 'created')).toBe(true)
    expect(registry.getInstance('code-a1')!.status).toBe('registered')
    expect(registry.getInstance('code-a1')!.busyness).toBe('idle')

    // Idempotent repeat -> unchanged
    const second = registry.registerFromYamlOrJson(SAMPLE_AGENTS_YAML)
    expect(second.actions.every((a) => a.action === 'unchanged')).toBe(true)

    // Health probe: registered -> probing -> online
    const probed = registry.probeAgent('code-a1')
    expect(probed.status).toBe('online')
    const events = store.getStateEvents('agent', 'code-a1').map((e) => `${e.from_state}->${e.to_state}`)
    expect(events).toEqual(['none->registered', 'registered->probing', 'probing->online'])

    // Graceful drain when idle: online -> draining -> disabled
    const drained = registry.drainAgent('code-a1')
    expect(drained.status).toBe('disabled')
    const drainEvents = store
      .getStateEvents('agent', 'code-a1')
      .slice(-2)
      .map((e) => `${e.from_state}->${e.to_state}`)
    expect(drainEvents).toEqual(['online->draining', 'draining->disabled'])

    // Reject plaintext secrets in credential_ref
    expect(() =>
      registry.registerInstance({
        agent_id: 'bad-secret-agent',
        runner_id: 'mac-local-01',
        model_profile_id: 'coder-pro-a',
        roles: ['builder'],
        quota_group_id: 'coding_pool_a',
        slots: 1,
        credential_ref: 'sk-1234567890abcdefghijklmnop',
        runtime: 'workspace-cli',
        tags: [],
        allowed_envs: ['sandbox'],
      }),
    ).toThrow(/plaintext secret/)

    store.close()
  })

  it('DAG compiler rejects cycles, overlapping write_scope without serial edge, and missing verification criteria', () => {
    // 1. Cycle rejected
    expect(() =>
      compileTaskDag([
        {
          task_id: 't1',
          role_id: 'builder',
          depends_on: ['t2'],
          base_commit: 'abc1234',
          verification_criteria: 'tests pass',
        },
        {
          task_id: 't2',
          role_id: 'builder',
          depends_on: ['t1'],
          base_commit: 'abc1234',
          verification_criteria: 'tests pass',
        },
      ]),
    ).toThrow(/cycle/i)

    // 2. Overlapping write_scope without serial edge rejected
    expect(() =>
      compileTaskDag([
        {
          task_id: 't1',
          role_id: 'builder',
          base_commit: 'abc1234',
          write_scope: ['server/services/**'],
          verification_criteria: 'unit tests pass',
        },
        {
          task_id: 't2',
          role_id: 'builder',
          base_commit: 'abc1234',
          write_scope: ['server/services/billing.ts'],
          verification_criteria: 'billing tests pass',
        },
      ]),
    ).toThrow(/overlapping write_scope/i)

    // 3. Same write_scope WITH serial edge accepted!
    const valid = compileTaskDag([
      {
        task_id: 't1',
        role_id: 'builder',
        base_commit: 'abc1234',
        write_scope: ['server/services/billing.ts'],
        verification_criteria: 'unit tests pass',
      },
      {
        task_id: 't2',
        role_id: 'builder',
        depends_on: ['t1'],
        base_commit: 'abc1234',
        write_scope: ['server/services/billing.ts'],
        verification_criteria: 'billing tests pass',
      },
    ])
    expect(valid.ordered_ids).toEqual(['t1', 't2'])
    expect(valid.nodes.get('t1')!.critical_path_depth).toBe(1)
    expect(valid.nodes.get('t2')!.critical_path_depth).toBe(0)

    // 4. Missing verification_criteria rejected
    expect(() =>
      compileTaskDag([
        {
          task_id: 't-no-verify',
          role_id: 'builder',
          base_commit: 'abc1234',
          verification_criteria: '   ',
        },
      ]),
    ).toThrow(/verification_criteria/)
  })

  it('Shared QuotaGroup max_parallel=2 with 3 tasks -> 2 parallel + 1 queued; 429 cooldown -> automatic fallback handoff', () => {
    const store = new OrchestratorStore()
    const registry = new AgentRegistry(store)
    const sm = new StateMachineEngine(store)
    const localLocks = new LocalLockManager(store)
    const scheduler = new DagScheduler(store, registry, sm, localLocks)

    registry.registerFromYamlOrJson(SAMPLE_AGENTS_YAML)
    // Bring ONLY coding_pool_a agents online first (max_parallel=2) so 3 tasks saturate pool_a!
    registry.probeAgent('code-a1')
    registry.probeAgent('code-a2')

    const run = sm.createRun({
      run_id: 'run-qg',
      workflow_id: 'aisaaskit-loop-qa',
      loop_id: 'L1_saas_qa_repair',
      project_id: 'example-audit',
      env: 'sandbox',
    })

    scheduler.submitDag({
      run_id: run.run_id,
      project_id: 'example-audit',
      env: 'sandbox',
      nodes: [
        {
          task_id: 'build-ui',
          role_id: 'builder',
          severity: 'P1',
          base_commit: 'abc1234',
          write_scope: ['web/ui/**'],
          required_locks: ['worktree:/tmp/wt-ui'],
          verification_criteria: 'ui tests pass',
        },
        {
          task_id: 'build-api',
          role_id: 'builder',
          severity: 'P1',
          base_commit: 'abc1234',
          write_scope: ['server/actions/**'],
          required_locks: ['worktree:/tmp/wt-api'],
          verification_criteria: 'api tests pass',
        },
        {
          task_id: 'build-seo',
          role_id: 'builder',
          severity: 'P2',
          base_commit: 'abc1234',
          write_scope: ['web/seo/**'],
          required_locks: ['worktree:/tmp/wt-seo'],
          verification_criteria: 'seo tests pass',
        },
      ],
    })

    const t0 = new Date('2026-12-19T14:00:00Z')
    const dispatches = scheduler.dispatchQueued(t0)
    const leased = dispatches.filter((d) => d.routing.outcome === 'leased')
    const queued = dispatches.filter((d) => d.routing.outcome === 'queued')

    expect(leased).toHaveLength(2)
    expect(queued).toHaveLength(1)
    expect(queued[0]!.task.task_id).toBe('build-seo')
    expect(registry.getQuotaGroup('coding_pool_a')!.active_parallel).toBe(2)

    // Now bring fallback QuotaGroup agent (code-b1 in coding_pool_b) online and inject 429 on first leased attempt!
    registry.probeAgent('code-b1')
    const firstAttempt = leased[0]!.attempt!
    sm.startAttempt(firstAttempt.attempt_id, firstAttempt.fencing_token, firstAttempt.agent_id)

    const fallback = scheduler.handleRateLimit429({
      attempt_id: firstAttempt.attempt_id,
      cooldown_ms: 60_000,
      now: t0,
    })

    // coding_pool_a agents are now in cooldown
    expect(registry.getInstance('code-a1')!.status).toBe('cooldown')
    expect(registry.getInstance('code-a2')!.status).toBe('cooldown')
    // Task automatically fell back to idle QuotaGroup coding_pool_b (code-b1)!
    expect(fallback.fallback_dispatch.routing.outcome).toBe('leased')
    expect(fallback.fallback_dispatch.routing.selected_agent_id).toBe('code-b1')
    expect(fallback.fallback_dispatch.attempt!.attempt_no).toBe(2)

    // After cooldown expires, coding_pool_a agents recover to online
    const tAfter = new Date('2026-12-19T14:02:00Z')
    const recovered = registry.expireCooldowns(tAfter)
    expect(recovered).toEqual(expect.arrayContaining(['code-a1', 'code-a2']))
    expect(registry.getInstance('code-a1')!.status).toBe('online')

    store.close()
  })

  it('Hard Conflict-of-Interest Gate blocks self-review, same-session review, and enforces cross-model-family for high risk', () => {
    // Same agent_id blocked
    const selfReview = checkIndependenceGate({
      verifier_role: 'reviewer',
      producer: { agent_id: 'code-b1', session_id: 'sess-1', model_family: 'family-b' },
      verifier: { agent_id: 'code-b1', session_id: 'sess-2', model_family: 'family-b' },
    })
    expect(selfReview.allowed).toBe(false)
    expect(selfReview.instance_independent).toBe(false)
    expect(selfReview.reason).toContain('CONFLICT_OF_INTEREST')

    // Same session_id blocked
    const sameSession = checkIndependenceGate({
      verifier_role: 'validator',
      producer: { agent_id: 'code-a1', session_id: 'sess-shared', model_family: 'family-a' },
      verifier: { agent_id: 'judge-01', session_id: 'sess-shared', model_family: 'family-c' },
    })
    expect(sameSession.allowed).toBe(false)
    expect(sameSession.session_independent).toBe(false)

    // Same model_family blocked when model_family_independent is required
    const sameFamily = checkIndependenceGate({
      verifier_role: 'evaluator',
      producer: { agent_id: 'code-a1', session_id: 'sess-1', model_family: 'family-a' },
      verifier: { agent_id: 'code-a2', session_id: 'sess-2', model_family: 'family-a' },
      required_level: 'model_family_independent',
    })
    expect(sameFamily.allowed).toBe(false)
    expect(sameFamily.model_family_independent).toBe(false)

    // Scheduler also excludes the producer automatically when dispatching review task
    const store = new OrchestratorStore()
    const registry = new AgentRegistry(store)
    const sm = new StateMachineEngine(store)
    const localLocks = new LocalLockManager(store)
    const scheduler = new DagScheduler(store, registry, sm, localLocks)

    registry.registerFromYamlOrJson(SAMPLE_AGENTS_YAML)
    // Only bring code-b1 online (which has role 'reviewer') and make it the producer of the patch!
    registry.probeAgent('code-b1')
    const run = sm.createRun({
      run_id: 'run-coi',
      workflow_id: 'aisaaskit-loop-qa',
      loop_id: 'L1_saas_qa_repair',
      project_id: 'example-audit',
      env: 'sandbox',
    })
    sm.createTask({
      task_id: 'review-1',
      run_id: run.run_id,
      project_id: 'example-audit',
      env: 'sandbox',
      role_id: 'reviewer',
      verification_criteria: 'independent review passed',
      produced_by: { agent_id: 'code-b1', session_id: 'sess-b1', model_family: 'family-b' },
    })

    // Since code-b1 is the ONLY online reviewer and it produced the patch, scheduler must NOT assign code-b1!
    const res = scheduler.tryDispatchTask('review-1')
    expect(res.routing.selected_agent_id).toBeNull()
    expect(res.routing.rejected_candidates.some((r) => r.agent_id === 'code-b1' && r.reason.includes('CONFLICT_OF_INTEREST'))).toBe(true)

    // Bring independent judge-01 online -> now review-1 dispatches to judge-01!
    registry.probeAgent('judge-01')
    const res2 = scheduler.tryDispatchTask('review-1')
    expect(res2.routing.outcome).toBe('leased')
    expect(res2.routing.selected_agent_id).toBe('judge-01')
    store.close()
  })

  it('Rejects stale fencing_token & stale revision late reports to audit_logs only + 2x error circuit breaker + flaky/superseded verdicts', () => {
    const store = new OrchestratorStore()
    const sm = new StateMachineEngine(store)

    const run = sm.createRun({
      run_id: 'run-fence',
      workflow_id: 'aisaaskit-loop-qa',
      loop_id: 'L1_saas_qa_repair',
      project_id: 'example-audit',
      env: 'sandbox',
    })

    // 1. Stale fencing_token late report after heartbeat expiry + recovery
    const task = sm.createTask({
      task_id: 'task-wt-1',
      run_id: run.run_id,
      project_id: 'example-audit',
      env: 'sandbox',
      role_id: 'repairer',
      side_effect_kind: 'isolated_worktree',
      verification_criteria: 'regression test passes',
    })
    const t0 = new Date('2026-12-19T15:00:00Z')
    const { attempt: att1 } = sm.leaseTaskAttempt({
      task_id: task.task_id,
      agent_id: 'code-a1',
      model_profile_id: 'coder-pro-a',
      lease_ttl_ms: 10_000,
      now: t0,
    })
    sm.startAttempt(att1.attempt_id, att1.fencing_token, 'code-a1')

    // Lease expires -> isolated_worktree task safely transitions retry_wait -> queued with bumped fencing_token!
    const rec = sm.recoverExpiredLeases(new Date('2026-12-19T15:01:00Z'))
    expect(rec[0]!.resulting_task_status).toBe('queued')

    // New attempt att2 takes over with higher fencing_token
    const { attempt: att2 } = sm.leaseTaskAttempt({
      task_id: task.task_id,
      agent_id: 'code-a2',
      model_profile_id: 'coder-pro-a',
    })
    expect(att2.fencing_token).toBeGreaterThan(att1.fencing_token)
    sm.startAttempt(att2.attempt_id, att2.fencing_token, 'code-a2')

    // Old crashed instance code-a1 wakes up late and tries to report succeeded with stale fencing_token!
    const staleReport = sm.reportAttemptResult({
      attempt_id: att1.attempt_id,
      fencing_token: att1.fencing_token,
      outcome: 'succeeded',
      actor_id: 'code-a1',
      cost_usd: 0.12,
    })
    expect(staleReport.accepted).toBe(false)
    expect(staleReport.reason).toBe('stale_fencing_token')
    expect(sm.getTask(task.task_id)!.status).toBe('running') // Unchanged!
    expect(store.getAuditLogs(att1.attempt_id)).toHaveLength(1)
    expect(store.getAuditLogs(att1.attempt_id)[0]!.reason_code).toBe('stale_fencing_token_rejected')

    // 2. 2x same error_signature without new evidence -> circuit breaker trips to blocked
    const taskCb = sm.createTask({
      task_id: 'task-cb',
      run_id: run.run_id,
      project_id: 'example-audit',
      env: 'sandbox',
      role_id: 'repairer',
      verification_criteria: 'tests pass',
    })
    const { attempt: cb1 } = sm.leaseTaskAttempt({
      task_id: taskCb.task_id,
      agent_id: 'code-a1',
      model_profile_id: 'coder-pro-a',
    })
    sm.startAttempt(cb1.attempt_id, cb1.fencing_token, 'code-a1')
    const fail1 = sm.reportAttemptResult({
      attempt_id: cb1.attempt_id,
      fencing_token: cb1.fencing_token,
      outcome: 'failed',
      actor_id: 'code-a1',
      error_signature: 'TS2322:type_mismatch',
      evidence_digest: 'ev-same',
    })
    expect(fail1.task!.status).toBe('retry_wait')

    sm.transitionTask(taskCb.task_id, 'queued', 'retry_1', 'scheduler')
    const { attempt: cb2 } = sm.leaseTaskAttempt({
      task_id: taskCb.task_id,
      agent_id: 'code-a1',
      model_profile_id: 'coder-pro-a',
    })
    sm.startAttempt(cb2.attempt_id, cb2.fencing_token, 'code-a1')
    const fail2 = sm.reportAttemptResult({
      attempt_id: cb2.attempt_id,
      fencing_token: cb2.fencing_token,
      outcome: 'failed',
      actor_id: 'code-a1',
      error_signature: 'TS2322:type_mismatch',
      evidence_digest: 'ev-same',
    })
    expect(fail2.reason).toBe('circuit_breaker_tripped')
    expect(fail2.task!.status).toBe('blocked')

    // 3. Flaky & Superseded verdict tags
    const vFail = sm.recordVerdict({
      run_id: run.run_id,
      task_id: task.task_id,
      attempt_id: 'att-v1',
      artifact_digest: 'art-v1',
      verdict: 'failed',
      evidence_refs: ['browser_screenshot'],
    })
    expect(vFail.flaky).toBe(false)

    const vRetryPass = sm.recordVerdict({
      run_id: run.run_id,
      task_id: task.task_id,
      attempt_id: 'att-v2',
      artifact_digest: 'art-v1',
      verdict: 'passed',
      evidence_refs: ['browser_screenshot'],
    })
    expect(vRetryPass.flaky).toBe(true)
    expect(vRetryPass.superseded).toBe(false)

    // New artifact produced -> supersedes old verdicts
    const supersededCount = sm.supersedeStaleVerdicts(run.run_id, 'art-v2')
    expect(supersededCount).toBe(2)
    expect(sm.getVerdict(vRetryPass.verdict_id)!.superseded).toBe(true)

    store.close()
  })

  it('[P0-8] enforces strict independent_verified === true on verifying -> succeeded in StateMachineEngine and executeQueuedRunWithScheduler', async () => {
    const store = new OrchestratorStore()
    const registry = new AgentRegistry(store)
    const sm = new StateMachineEngine(store)
    const localLocks = new LocalLockManager(store)
    const scheduler = new DagScheduler(store, registry, sm, localLocks)

    registry.registerFromYamlOrJson(SAMPLE_AGENTS_YAML)
    registry.probeAgent('code-a1')
    registry.probeAgent('judge-01')

    // 1. Direct StateMachineEngine check: omitted options or undefined independent_verified MUST throw!
    const runDirect = sm.createRun({
      run_id: 'run-strict-verify',
      workflow_id: 'aisaaskit-loop-qa',
      loop_id: 'L1_saas_qa_repair',
      project_id: 'demo-app',
      env: 'sandbox',
    })
    const repairTask = sm.createTask({
      task_id: 'repair-strict-1',
      run_id: runDirect.run_id,
      project_id: 'demo-app',
      env: 'sandbox',
      role_id: 'repairer',
      verification_criteria: 'tests pass',
    })
    const { attempt } = sm.leaseTaskAttempt({
      task_id: repairTask.task_id,
      agent_id: 'code-a1',
      model_profile_id: 'coder-pro-a',
    })
    sm.startAttempt(attempt.attempt_id, attempt.fencing_token, 'code-a1')
    const rep = sm.reportAttemptResult({
      attempt_id: attempt.attempt_id,
      fencing_token: attempt.fencing_token,
      outcome: 'succeeded',
      actor_id: 'code-a1',
    })
    expect(rep.task?.status).toBe('verifying')

    expect(() =>
      sm.transitionTask(repairTask.task_id, 'succeeded', 'unverified_omit', 'scheduler'),
    ).toThrow(/without independent verification/)
    expect(() =>
      sm.transitionTask(repairTask.task_id, 'succeeded', 'unverified_undef', 'scheduler', {
        fencing_token: attempt.fencing_token,
      }),
    ).toThrow(/without independent verification/)
    expect(() =>
      sm.transitionTask(repairTask.task_id, 'succeeded', 'unverified_false', 'scheduler', {
        fencing_token: attempt.fencing_token,
        independent_verified: false,
      }),
    ).toThrow(/without independent verification/)

    const verifiedOk = sm.transitionTask(
      repairTask.task_id,
      'succeeded',
      'verified_explicit_true',
      'judge-01',
      {
        fencing_token: attempt.fencing_token,
        independent_verified: true,
      },
    )
    expect(verifiedOk.status).toBe('succeeded')

    // 2. executeQueuedRunWithScheduler WITHOUT downstream verifier task and WITHOUT verifyTask callback
    //    must NOT self-certify builder/repairer task to 'succeeded'!
    const runSolo = sm.createRun({
      run_id: 'run-solo-builder',
      workflow_id: 'aisaaskit-loop-qa',
      loop_id: 'L1_saas_qa_repair',
      project_id: 'demo-app',
      env: 'sandbox',
    })
    scheduler.submitDag({
      run_id: runSolo.run_id,
      project_id: 'demo-app',
      env: 'sandbox',
      nodes: [
        {
          task_id: 'solo-build',
          role_id: 'builder',
          base_commit: 'abc1234',
          verification_criteria: 'must be independently verified',
        },
      ],
    })
    const soloOut = await executeQueuedRunWithScheduler({
      runId: runSolo.run_id,
      store,
      registry,
      stateMachine: sm,
      scheduler,
      localLocks,
    })
    expect(soloOut.tasks[0]?.status).toBe('verifying')
    expect(soloOut.succeeded_tasks).toBe(0)
    expect(soloOut.status).not.toBe('completed')

    // 3. executeQueuedRunWithScheduler WITH explicit verifyTask callback: false -> failed, true -> succeeded
    const runCbFail = sm.createRun({
      run_id: 'run-cb-fail',
      workflow_id: 'aisaaskit-loop-qa',
      loop_id: 'L1_saas_qa_repair',
      project_id: 'demo-app',
      env: 'sandbox',
    })
    scheduler.submitDag({
      run_id: runCbFail.run_id,
      project_id: 'demo-app',
      env: 'sandbox',
      nodes: [
        {
          task_id: 'cb-fail-build',
          role_id: 'repairer',
          base_commit: 'abc1234',
          verification_criteria: 'callback verification',
        },
      ],
    })
    const cbFailOut = await executeQueuedRunWithScheduler({
      runId: runCbFail.run_id,
      store,
      registry,
      stateMachine: sm,
      scheduler,
      localLocks,
      verifyTask: async () => ({ verified: false, reason: 'regression test failed' }),
    })
    expect(cbFailOut.tasks[0]?.status).toBe('failed')
    expect(cbFailOut.status).toBe('failed')

    const runCbPass = sm.createRun({
      run_id: 'run-cb-pass',
      workflow_id: 'aisaaskit-loop-qa',
      loop_id: 'L1_saas_qa_repair',
      project_id: 'demo-app',
      env: 'sandbox',
    })
    scheduler.submitDag({
      run_id: runCbPass.run_id,
      project_id: 'demo-app',
      env: 'sandbox',
      nodes: [
        {
          task_id: 'cb-pass-build',
          role_id: 'repairer',
          base_commit: 'abc1234',
          verification_criteria: 'callback verification',
        },
      ],
    })
    const cbPassOut = await executeQueuedRunWithScheduler({
      runId: runCbPass.run_id,
      store,
      registry,
      stateMachine: sm,
      scheduler,
      localLocks,
      verifyTask: async () => true,
    })
    expect(cbPassOut.tasks[0]?.status).toBe('succeeded')
    expect(cbPassOut.status).toBe('completed')

    store.close()
  })
})
