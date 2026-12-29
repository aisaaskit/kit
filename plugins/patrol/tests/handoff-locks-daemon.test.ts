import { describe, expect, it } from 'vitest'
import {
  OrchestratorStore,
  AgentRegistry,
  StateMachineEngine,
  CloudLockClient,
  CloudLockError,
  InMemoryCloudLockBackend,
  HandoffClient,
  InMemoryTicketCloudBackend,
  CrossLoopArbitrator,
  PipelineDaemon,
  InMemoryActionCenterBackend,
} from '../src/index.js'

describe('Cross-Host Handoff, Cloud Lock Preemption, Offline Prod Deploy Block & Safe Pull Daemon', () => {
  it('Host A hands off with dead_ends & crashes; Host B takes over with incremented fencing_token, invalidating Host A', async () => {
    const storeA = new OrchestratorStore()
    const storeB = new OrchestratorStore()
    const lockBackend = new InMemoryCloudLockBackend()
    const ticketBackend = new InMemoryTicketCloudBackend(lockBackend)

    const nowIso = new Date().toISOString()
    ticketBackend.seedTicket({
      ticket_id: 'TK-104',
      type: 'bug',
      project_id: 'example-audit',
      env: 'sandbox',
      title: 'Paddle out-of-order webhook overwrites active subscription',
      status: 'in_progress',
      priority: 'P1',
      lock_snapshot_digest: 'sha256:lock-v1',
      thread_seq: 0,
      created_at: nowIso,
      updated_at: nowIso,
    })

    const cloudLocksA = new CloudLockClient({
      baseUrl: 'https://dashboard.example.test',
      fetchFn: lockBackend.handleFetch,
    })
    const cloudLocksB = new CloudLockClient({
      baseUrl: 'https://dashboard.example.test',
      fetchFn: lockBackend.handleFetch,
    })

    const arbA = new CrossLoopArbitrator(storeA, cloudLocksA)
    const arbB = new CrossLoopArbitrator(storeB, cloudLocksB)

    const handoffA = new HandoffClient({
      dashboardBaseUrl: 'https://dashboard.example.test',
      cloudLocks: cloudLocksA,
      arbitrator: arbA,
      fetchFn: ticketBackend.handleFetch,
    })
    const handoffB = new HandoffClient({
      dashboardBaseUrl: 'https://dashboard.example.test',
      cloudLocks: cloudLocksB,
      arbitrator: arbB,
      fetchFn: ticketBackend.handleFetch,
    })

    // Host A checks out TK-104
    const checkoutA = await handoffA.checkoutTicket({
      ticket_id: 'TK-104',
      project_id: 'example-audit',
      runner_id: 'host-a',
      agent_id: 'code-a1',
      model_profile_id: 'coder-pro-a',
    })
    expect(checkoutA.lease.fencing_token).toBe(1)

    // Host A submits verified durable memory & HandoffPacket with dead_ends
    await handoffA.addDurableMemory({
      scope: 'project',
      project_id: 'example-audit',
      ticket_id: 'TK-104',
      symptoms: ['webhook_duplicate'],
      summary: 'Always compare provider occurred_at before transitioning subscription status',
      evidence_refs: ['ev-203'],
      effective_version: '1.0.0',
      status: 'active',
      independent_verified: true,
    })

    // Unverified speculation rejected!
    await expect(
      handoffA.addDurableMemory({
        scope: 'project',
        project_id: 'example-audit',
        ticket_id: 'TK-104',
        symptoms: ['guess'],
        summary: 'Maybe cache is stale',
        evidence_refs: ['ev-none'],
        effective_version: '1.0.0',
        status: 'active',
        independent_verified: false,
      }),
    ).rejects.toThrow(/MEMORY_POLLUTION_REJECTED/)

    const submitA = await handoffA.submitHandoff({
      ticket_id: 'TK-104',
      expected_thread_seq: 0,
      fencing_token: checkoutA.lease.fencing_token,
      packet: {
        thread_seq: 1,
        from_agent: { runner_id: 'host-a', agent_id: 'code-a1', model_profile_id: 'coder-pro-a' },
        git_ref: 'wip/TK-104-paddle-order',
        base_commit: '0123456789abcdef0123456789abcdef01234567',
        verified_facts: ['Duplicate webhook dedup works; out-of-order old event overwrote active status'],
        completed_steps: ['Added failing regression test tests/paddle-order.test.ts'],
        dead_ends: ['Do NOT sort by webhook received_at; compare provider occurred_at instead'],
        next_actions: ['Patch server/services/billing.ts and run aisaaskit app verify'],
        open_blockers: [],
        evidence_refs: ['ev-203', 'ev-204'],
      },
    })
    expect(submitA.ok).toBe(true)

    // Host A terminates; Host B (different account + heterogeneous model) takes over TK-104!
    const checkoutB = await handoffB.checkoutTicket({
      ticket_id: 'TK-104',
      project_id: 'example-audit',
      runner_id: 'host-b',
      agent_id: 'code-b1',
      model_profile_id: 'coder-pro-b',
      force_takeover: true,
    })

    expect(checkoutB.lease.fencing_token).toBe(2)
    expect(checkoutB.context.latest_handoff).not.toBeNull()
    expect(checkoutB.context.latest_handoff!.git_ref).toBe('wip/TK-104-paddle-order')
    expect(checkoutB.context.latest_handoff!.dead_ends).toContain(
      'Do NOT sort by webhook received_at; compare provider occurred_at instead',
    )
    expect(checkoutB.context.memories).toHaveLength(1)
    expect(arbB.getFrozenLockSnapshot('TK-104')).toBe('sha256:lock-v1')

    // Stale Host A wakes up and tries to submit with old fencing_token=1 -> REJECTED!
    const staleHostA = await handoffA.submitHandoff({
      ticket_id: 'TK-104',
      expected_thread_seq: 1,
      fencing_token: checkoutA.lease.fencing_token,
      packet: {
        thread_seq: 2,
        from_agent: { runner_id: 'host-a', agent_id: 'code-a1', model_profile_id: 'coder-pro-a' },
        git_ref: 'wip/stale',
        base_commit: '0123456789abcdef0123456789abcdef01234567',
        verified_facts: [],
        completed_steps: [],
        dead_ends: [],
        next_actions: [],
        open_blockers: [],
        evidence_refs: [],
      },
    })
    expect(staleHostA.ok).toBe(false)
    if (!staleHostA.ok) {
      expect(staleHostA.code).toBe('STALE_FENCING_TOKEN')
    }

    storeA.close()
    storeB.close()
  })

  it('Multi-host prod deploy mutex allows only one host; offline cloud explicitly blocks production deploy', async () => {
    const lockBackend = new InMemoryCloudLockBackend()
    const clientA = new CloudLockClient({
      baseUrl: 'https://dashboard.example.test',
      fetchFn: lockBackend.handleFetch,
    })
    const clientB = new CloudLockClient({
      baseUrl: 'https://dashboard.example.test',
      fetchFn: lockBackend.handleFetch,
    })

    // Host A acquires production deploy lock
    const leaseA = await clientA.acquireDeployLockOrFail({
      project_id: 'example-audit',
      env: 'production',
      runner_id: 'host-a',
      agent_id: 'deploy-a',
    })
    expect(leaseA.fencing_token).toBe(1)

    // Host B concurrently tries to acquire same production deploy lock -> LOCK_CONFLICT
    await expect(
      clientB.acquireDeployLockOrFail({
        project_id: 'example-audit',
        env: 'production',
        runner_id: 'host-b',
        agent_id: 'deploy-b',
      }),
    ).rejects.toMatchObject({ code: 'LOCK_CONFLICT' })

    // Release Host A lock, then take cloud OFFLINE
    await clientA.release({
      lock_key: leaseA.lock_key,
      lease_id: leaseA.lease_id,
      fencing_token: leaseA.fencing_token,
    })
    lockBackend.offline = true

    // Offline cloud MUST block production deploy!
    let caught: unknown
    try {
      await clientA.acquireDeployLockOrFail({
        project_id: 'example-audit',
        env: 'production',
        runner_id: 'host-a',
        agent_id: 'deploy-a',
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CloudLockError)
    expect((caught as CloudLockError).code).toBe('CLOUD_UNREACHABLE_PROD_DEPLOY_BLOCKED')
  })

  it('PipelineDaemon safe pull claims action item idempotently and skips duplicates/over-budget items', async () => {
    const store = new OrchestratorStore()
    const registry = new AgentRegistry(store)
    const sm = new StateMachineEngine(store)
    const actionBackend = new InMemoryActionCenterBackend()

    registry.upsertRunner({
      runner_id: 'runner-1',
      host: 'mac',
      runtime: 'workspace-cli',
      playwright_capacity: 2,
      max_parallel: 4,
    })
    registry.upsertModelProfile({
      model_profile_id: 'coder-pro',
      provider: 'p',
      model_family: 'f',
      model_version: 'v1',
      reasoning_tier: 'standard',
      modalities: ['text'],
      supports_tools: true,
      price_per_1m_in: 1,
      price_per_1m_out: 2,
    })
    registry.upsertQuotaGroup({ quota_group_id: 'qg-1', max_parallel: 2 })
    registry.registerInstance({
      agent_id: 'rep-01',
      runner_id: 'runner-1',
      model_profile_id: 'coder-pro',
      roles: ['repairer'],
      quota_group_id: 'qg-1',
      slots: 1,
      credential_ref: 'env:CODER_KEY',
      runtime: 'workspace-cli',
      tags: [],
      allowed_envs: ['sandbox'],
    })
    registry.probeAgent('rep-01')

    actionBackend.addItem({
      item_id: 'act-p1-billing',
      project_id: 'example-audit',
      env: 'sandbox',
      workflow_id: 'aisaaskit-loop-qa',
      loop_id: 'L1_saas_qa_repair',
      severity: 'P1',
      required_role: 'repairer',
      estimated_cost_usd: 1.5,
      status: 'open',
      title: 'Fix P1 billing activation delay',
    })
    actionBackend.addItem({
      item_id: 'act-over-budget',
      project_id: 'tight-budget-site',
      env: 'sandbox',
      workflow_id: 'aisaaskit-loop-qa',
      loop_id: 'L1_saas_qa_repair',
      severity: 'P2',
      required_role: 'repairer',
      estimated_cost_usd: 5.0,
      status: 'open',
      title: 'Expensive refactor',
    })

    const daemon = new PipelineDaemon({
      runnerId: 'runner-1',
      dashboardBaseUrl: 'https://dashboard.example.test',
      store,
      registry,
      stateMachine: sm,
      fetchFn: actionBackend.handleFetch,
      getProjectPolicy: (pid) =>
        pid === 'tight-budget-site'
          ? { policy: { level: 'A2', daily_budget_usd: 2 }, daily_spent_usd: 1.5 }
          : { policy: { level: 'A2', daily_budget_usd: 15 }, daily_spent_usd: 1 },
    })

    // First poll: claims P1 billing item, skips over-budget item
    const poll1 = await daemon.pollOnce()
    expect(poll1.find((p) => p.item_id === 'act-p1-billing')!.action).toBe('claimed_and_started')
    expect(poll1.find((p) => p.item_id === 'act-over-budget')!.action).toBe('skipped_budget')
    expect(actionBackend.items.get('act-p1-billing')!.status).toBe('dispatched')

    // Re-open item artificially to verify local idempotency still prevents duplicate run
    actionBackend.items.get('act-p1-billing')!.status = 'open'
    const poll2 = await daemon.pollOnce()
    expect(poll2.find((p) => p.item_id === 'act-p1-billing')!.action).toBe('skipped_already_claimed')

    store.close()
  })
})
