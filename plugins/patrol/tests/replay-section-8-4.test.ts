import { describe, expect, it } from 'vitest'
import {
  OrchestratorStore,
  StateMachineEngine,
  LoopLogEmitter,
  evaluateWalkthroughClosureGate,
  finalizeRunWithSnapshotGate,
  PaymentWebhookReconciler,
  checkIndependenceGate,
} from '../src/index.js'

describe('Section 8.4 Replay Cases (All 6 Mandatory Acceptance Cases)', () => {
  it('Case 1: Long report + exit code 0 WITHOUT browser evidence -> inconclusive/blocked, cannot close finding', () => {
    const store = new OrchestratorStore()
    const sm = new StateMachineEngine(store)
    const loopLog = new LoopLogEmitter({ store })

    const run = sm.createRun({
      run_id: 'run-case1',
      workflow_id: 'wf-saas-qa-repair',
      loop_id: 'L1_saas_qa_repair',
      project_id: 'example-audit',
      env: 'sandbox',
      ticket_id: 'TK-841',
    })
    const { finding } = sm.reportFinding({
      finding_id: 'F-841',
      run_id: run.run_id,
      project_id: 'example-audit',
      env: 'sandbox',
      journey: 'paid-upgrade',
      category: 'ux',
      symptom: 'mobile_button_occluded',
      error_signature: 'cta_occluded_390x844',
      severity: 'P1',
      expected: 'Submit button clickable on 390x844 mobile viewport',
      actual: 'Sticky footer occludes submit button',
      evidence_refs: ['ev-initial-screenshot'],
    })
    sm.transitionFinding(finding.finding_id, 'triaged', 'triaged', 'triage-01')
    sm.transitionFinding(finding.finding_id, 'confirmed', 'confirmed', 'triage-01')
    sm.transitionFinding(finding.finding_id, 'fixing', 'fixing_started', 'code-a1')

    const indep = checkIndependenceGate({
      verifier_role: 'validator',
      producer: { agent_id: 'code-a1', session_id: 's1', model_family: 'coder-a' },
      verifier: { agent_id: 'judge-01', session_id: 's2', model_family: 'reasoner-x' },
    })

    // Very long prose report, exit code 0, but missing browser_screenshot & dom_trace
    const longReport = 'Everything looks fixed! '.repeat(400)
    const gate = evaluateWalkthroughClosureGate({
      stateMachine: sm,
      loopLog,
      run_id: run.run_id,
      task_id: 'task-verify-1',
      attempt_id: 'att-verify-1',
      project_id: 'example-audit',
      env: 'sandbox',
      ticket_id: 'TK-841',
      finding_id: finding.finding_id,
      artifact_digest: 'sha256:abc123',
      exit_code: 0,
      report_text: longReport,
      evidence_refs: ['text_summary_only'],
      required_evidence: ['browser_screenshot', 'dom_trace'],
      independence: indep,
    })

    expect(gate.status).toBe('blocked')
    expect(gate.can_close_finding).toBe(false)
    expect(gate.verdict.verdict).toBe('inconclusive')
    expect(gate.verdict.missing_evidence).toEqual(['browser_screenshot', 'dom_trace'])

    // Attempting to verify/close finding with this verdict MUST throw
    expect(() =>
      sm.transitionFinding(finding.finding_id, 'verified', 'attempt_verify', 'judge-01', {
        verdict: gate.verdict,
      }),
    ).toThrow(/Cannot verify finding/)
    expect(sm.getFinding(finding.finding_id)!.status).toBe('fixing')
    store.close()
  })

  it('Case 2: Verification passes, but snapshot write fails -> run fails, keeps pending_write, zero success notifications', async () => {
    const store = new OrchestratorStore()
    const sm = new StateMachineEngine(store)

    const run = sm.createRun({
      run_id: 'run-case2',
      workflow_id: 'wf-saas-qa-repair',
      loop_id: 'L1_saas_qa_repair',
      project_id: 'example-audit',
      env: 'sandbox',
    })
    sm.transitionRun(run.run_id, 'queued', 'queued', 'scheduler')
    sm.transitionRun(run.run_id, 'running', 'started', 'scheduler')

    let successNotified = false
    const result = await finalizeRunWithSnapshotGate({
      stateMachine: sm,
      run_id: run.run_id,
      actor_id: 'orchestrator',
      persistSnapshot: async () => {
        throw new Error('ENOSPC: snapshot disk write failed')
      },
      notifySuccess: async () => {
        successNotified = true
      },
    })

    expect(result.ok).toBe(false)
    expect(result.snapshot_status).toBe('pending_write')
    expect(result.notified).toBe(false)
    expect(successNotified).toBe(false)
    expect(sm.getRun(run.run_id)!.status).toBe('failed')
    store.close()
  })

  it('Case 3: Deployed but response lost -> reconciling blocks double deploy; remote readback confirms applied -> verifying only', () => {
    const store = new OrchestratorStore()
    const sm = new StateMachineEngine(store)

    const run = sm.createRun({
      run_id: 'run-case3',
      workflow_id: 'wf-saas-qa-repair',
      loop_id: 'L1_saas_qa_repair',
      project_id: 'example-audit',
      env: 'production',
    })
    const deployTask = sm.createTask({
      task_id: 'task-prod-deploy',
      run_id: run.run_id,
      project_id: 'example-audit',
      env: 'production',
      role_id: 'builder',
      side_effect_kind: 'external_write_or_deploy',
      verification_criteria: 'deploy verify returns release rel-103',
      idempotency_key: 'deploy:example-audit:rel-103',
    })

    const t0 = new Date('2026-12-19T10:00:00Z')
    const { attempt } = sm.leaseTaskAttempt({
      task_id: deployTask.task_id,
      agent_id: 'deploy-exec-01',
      model_profile_id: 'cli-deterministic',
      lease_ttl_ms: 30_000,
      now: t0,
    })
    sm.startAttempt(attempt.attempt_id, attempt.fencing_token, 'deploy-exec-01')

    // Process crashes / network response lost; heartbeat expires at t0 + 60s
    const tExpired = new Date('2026-12-19T10:01:00Z')
    const recovered = sm.recoverExpiredLeases(tExpired)
    expect(recovered).toHaveLength(1)
    expect(recovered[0]!.resulting_task_status).toBe('reconciling')
    expect(recovered[0]!.new_fencing_token).toBeGreaterThan(attempt.fencing_token)

    // Cannot dispatch a second deploy while reconciling!
    expect(() =>
      sm.leaseTaskAttempt({
        task_id: deployTask.task_id,
        agent_id: 'deploy-exec-02',
        model_profile_id: 'cli-deterministic',
      }),
    ).toThrow(/Illegal Task transition: 'reconciling' -> 'leased'/)

    // Remote readback checks release_id/idempotency_key and finds release ALREADY applied -> move to verifying (no re-deploy!)
    const reconciled = sm.reconcileRemoteTask(
      deployTask.task_id,
      'confirmed_applied',
      'reconciler-01',
    )
    expect(reconciled.status).toBe('verifying')
    // Only 1 deploy attempt ever existed!
    expect(sm.listAttemptsForTask(deployTask.task_id)).toHaveLength(1)
    store.close()
  })

  it('Case 4: Duplicate payment webhook + out-of-order stale event -> single entitlement grant, stale does NOT overwrite', () => {
    const reconciler = new PaymentWebhookReconciler()

    // 1. Authoritative active event arrives first
    const r1 = reconciler.processWebhook({
      project_id: 'example-audit',
      env: 'sandbox',
      provider: 'paddle',
      event_id: 'evt-pay-200',
      order_id: 'ord-901',
      user_id: 'usr-11',
      benefit_key: 'pro_plan',
      period_key: '2026-12',
      status: 'active',
      occurred_at: '2026-12-19T12:00:10Z',
    })
    expect(r1.entitlement_granted).toBe(true)
    expect(r1.state.entitlement_grants).toBe(1)
    expect(r1.state.status).toBe('active')

    // 2. Duplicate delivery of the exact same webhook event_id
    const r2 = reconciler.processWebhook({
      project_id: 'example-audit',
      env: 'sandbox',
      provider: 'paddle',
      event_id: 'evt-pay-200',
      order_id: 'ord-901',
      user_id: 'usr-11',
      benefit_key: 'pro_plan',
      period_key: '2026-12',
      status: 'active',
      occurred_at: '2026-12-19T12:00:10Z',
    })
    expect(r2.webhook_deduplicated).toBe(true)
    expect(r2.entitlement_granted).toBe(false)
    expect(r2.state.entitlement_grants).toBe(1)

    // 3. Out-of-order older 'pending' event arrives later (earlier occurred_at)
    const r3 = reconciler.processWebhook({
      project_id: 'example-audit',
      env: 'sandbox',
      provider: 'paddle',
      event_id: 'evt-pay-199',
      order_id: 'ord-901',
      user_id: 'usr-11',
      benefit_key: 'pro_plan',
      period_key: '2026-12',
      status: 'pending',
      occurred_at: '2026-12-19T12:00:01Z',
    })
    expect(r3.ignored_stale_event).toBe(true)
    expect(r3.state.status).toBe('active')
    expect(r3.state.pro_active).toBe(true)
    expect(r3.state.entitlement_grants).toBe(1)
  })

  it('Case 5: Clean payment + valid entitlement after login -> zero findings, zero repair patches', () => {
    const store = new OrchestratorStore()
    const sm = new StateMachineEngine(store)
    const reconciler = new PaymentWebhookReconciler()

    const run = sm.createRun({
      run_id: 'run-case5',
      workflow_id: 'wf-saas-qa-repair',
      loop_id: 'L1_saas_qa_repair',
      project_id: 'example-audit',
      env: 'sandbox',
    })

    reconciler.processWebhook({
      project_id: 'example-audit',
      env: 'sandbox',
      provider: 'paddle',
      event_id: 'evt-clean-1',
      order_id: 'ord-clean-1',
      user_id: 'usr-clean',
      benefit_key: 'pro_plan',
      period_key: '2026-12',
      status: 'active',
      occurred_at: '2026-12-19T12:05:00Z',
    })

    const res = reconciler.verifyPaidJourney({
      stateMachine: sm,
      run_id: run.run_id,
      project_id: 'example-audit',
      env: 'sandbox',
      order_id: 'ord-clean-1',
      expected_pro_active: true,
      evidence_refs: ['ev-browser-pro-badge', 'ev-db-order-active'],
    })

    expect(res.verdict).toBe('passed')
    expect(res.finding).toBeNull()
    expect(res.repair_patch_generated).toBe(false)
    expect(sm.listFindings('example-audit')).toHaveLength(0)
    store.close()
  })

  it('Case 6: Same defect found across two walkthrough runs -> 1 deduped Finding, both occurrences preserved', () => {
    const store = new OrchestratorStore()
    const sm = new StateMachineEngine(store)

    const first = sm.reportFinding({
      run_id: 'run-walk-1',
      project_id: 'example-audit',
      env: 'sandbox',
      journey: 'paid-upgrade',
      category: 'billing',
      symptom: 'paid_but_not_activated',
      error_signature: 'paddle_webhook_race',
      severity: 'P1',
      release_id: 'sb-101',
      expected: 'Pro entitlement active after payment',
      actual: 'User still on free tier',
      evidence_refs: ['ev-run1-trace', 'ev-run1-shot'],
    })

    const second = sm.reportFinding({
      run_id: 'run-walk-2',
      project_id: 'example-audit',
      env: 'sandbox',
      journey: 'paid-upgrade',
      category: 'billing',
      symptom: 'paid_but_not_activated',
      error_signature: 'paddle_webhook_race',
      severity: 'P1',
      release_id: 'sb-102',
      expected: 'Pro entitlement active after payment',
      actual: 'User still on free tier',
      evidence_refs: ['ev-run2-trace'],
    })

    expect(first.deduplicated).toBe(false)
    expect(second.deduplicated).toBe(true)
    expect(second.finding.finding_id).toBe(first.finding.finding_id)
    expect(second.finding.occurrences).toHaveLength(2)
    expect(second.finding.occurrences[0]!.run_id).toBe('run-walk-1')
    expect(second.finding.occurrences[1]!.run_id).toBe('run-walk-2')
    expect(second.finding.occurrences[0]!.evidence_refs).toEqual(['ev-run1-trace', 'ev-run1-shot'])
    expect(second.finding.occurrences[1]!.evidence_refs).toEqual(['ev-run2-trace'])
    expect(sm.listFindings('example-audit')).toHaveLength(1)
    store.close()
  })
})
