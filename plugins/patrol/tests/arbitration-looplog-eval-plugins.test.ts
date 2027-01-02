import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ALWAYS_REQUIRE_HUMAN, PluginManifestSchema, CommandSpec } from '@aisaaskit/contracts'
import {
  OrchestratorStore,
  CloudLockClient,
  InMemoryCloudLockBackend,
  LoopLogEmitter,
  CrossLoopArbitrator,
  evaluateAutonomyDecision,
  checkReadOnlyProtectionZone,
  EvalEngine,
  computeSection82Metrics,
  deriveEvalDatasetFromLoopLogs,
  CLOSED_LOOP_WORKFLOWS,
  INSTALLED_AISAAS_SKILLS,
  ROLE_ALIASES,
  SPECIALIST_RULES,
  STANDARD_ROLES,
  loadDynamicSpecialistRules,
  normalizeStandardRoleAlias,
  resolveSpecialistSkill,
} from '../src/index.js'

describe('Autonomy A1-A4, Cross-Loop Arbitration, LoopLog, EvalEngine & CLI Plugins', () => {
  it('Enforces Autonomy A1-A4 and makes all 6 ALWAYS_REQUIRE_HUMAN guardrails impossible to override', () => {
    // A1: allows diagnose, blocks sandbox_repair
    expect(
      evaluateAutonomyDecision({ policy: { level: 'A1' }, action_kind: 'diagnose' }).allowed,
    ).toBe(true)
    expect(
      evaluateAutonomyDecision({ policy: { level: 'A1' }, action_kind: 'sandbox_repair' }).allowed,
    ).toBe(false)

    // A2: allows sandbox_repair, stops production_release awaiting human
    expect(
      evaluateAutonomyDecision({ policy: { level: 'A2' }, action_kind: 'sandbox_repair' }).allowed,
    ).toBe(true)
    const a2Prod = evaluateAutonomyDecision({
      policy: { level: 'A2' },
      action_kind: 'production_release',
    })
    expect(a2Prod.allowed).toBe(false)
    expect(a2Prod.decision).toBe('sandbox_only_awaiting_human')

    // A3: auto-approves ONLY when allowlist + independent verify + zero P0/P1 + zero migrations + within budget
    const a3Policy = {
      level: 'A3' as const,
      daily_budget_usd: 15,
      auto_release_allowlist: {
        enabled: true,
        paths: ['web/src/content/**', 'web/src/components/seo/**'],
        require_independent_verify: true as const,
        allow_schema_migrations: false as const,
      },
      // Even if a misconfigured project tries to clear always_require_human: []
      always_require_human: [],
    }

    const a3Pass = evaluateAutonomyDecision({
      policy: a3Policy,
      action_kind: 'production_release',
      changed_paths: ['web/src/content/faq.md', 'web/src/components/seo/Meta.astro'],
      independent_verified: true,
      open_p0_p1_count: 0,
      has_schema_migrations: false,
      daily_spent_usd: 2,
      estimated_cost_usd: 1,
    })
    expect(a3Pass.allowed).toBe(true)
    expect(a3Pass.effective_level).toBe('A3')

    // Outside allowlist -> downgraded to A2 awaiting human
    const a3Out = evaluateAutonomyDecision({
      policy: a3Policy,
      action_kind: 'production_release',
      changed_paths: ['server/services/billing.ts'],
      independent_verified: true,
      open_p0_p1_count: 0,
      has_schema_migrations: false,
      daily_spent_usd: 2,
      estimated_cost_usd: 1,
    })
    expect(a3Out.allowed).toBe(false)
    expect(a3Out.effective_level).toBe('A2')

    // ALL 6 ALWAYS_REQUIRE_HUMAN guardrails ALWAYS require human regardless of project config!
    expect(ALWAYS_REQUIRE_HUMAN).toHaveLength(6)
    for (const guardrail of ALWAYS_REQUIRE_HUMAN) {
      const dec = evaluateAutonomyDecision({
        policy: a3Policy,
        action_kind: 'production_release',
        changed_paths: ['web/src/content/faq.md'],
        independent_verified: true,
        open_p0_p1_count: 0,
        has_schema_migrations: false,
        triggered_a4_actions: [guardrail],
      })
      expect(dec.allowed).toBe(false)
      expect(dec.effective_level).toBe('A4')
      expect(dec.decision).toBe('require_human')
      expect(dec.reasons[0]).toContain(guardrail)
    }
  })

  it('Cross-loop arbitration: P3 deferred during experiment window, P0 hotfix marks confounded_by_release, 24h ping-pong breaker, single-canary mutex, read-only protection zone', async () => {
    const store = new OrchestratorStore()
    const lockBackend = new InMemoryCloudLockBackend()
    const cloudLocks = new CloudLockClient({
      baseUrl: 'https://dashboard.example.test',
      fetchFn: lockBackend.handleFetch,
    })
    const loopLog = new LoopLogEmitter({ store })
    const arb = new CrossLoopArbitrator(store, cloudLocks, loopLog)

    const now = new Date('2026-12-19T12:00:00Z')

    // 1. Start a 14-day growth conversion experiment holding the site canary mutex
    const expMutex = await arb.acquireSiteCanaryMutex({
      project_id: 'example-audit',
      canary_kind: 'growth_experiment',
      runner_id: 'mac-01',
      agent_id: 'growth-01',
      ticket_id: 'TK-EXP-1',
    })
    expect(expMutex.ok).toBe(true)

    // 2. Concurrent SDK canary / Skill canary / ML canary on same site MUST be blocked by single-canary-per-site mutex!
    for (const kind of ['sdk_canary', 'skill_canary', 'ml_canary'] as const) {
      const blockedCanary = await arb.arbitrate({
        project_id: 'example-audit',
        env: 'production',
        loop_id: kind === 'sdk_canary' ? 'L2_sdk_cli_qa_repair' : 'L4_meta_evolve',
        workflow_id:
          kind === 'sdk_canary' ? 'aisaaskit-loop-sdk' : 'aisaaskit-platform-evolve',
        ticket_id: `TK-${kind}`,
        run_id: `run-${kind}`,
        attempt_id: `att-${kind}`,
        work_kind: kind === 'sdk_canary' ? 'sdk_security_upgrade' : 'meta_eval_canary',
        severity: 'P2',
        canary_kind: kind,
        now,
      })
      expect(blockedCanary.decision).toBe('blocked')
      expect(blockedCanary.reason_code).toBe('CANARY_MUTEX_CONFLICT')
    }

    // Register active 14-day experiment window tag before testing Rule 1 deferral & P0 preemption
    arb.registerExperimentWindow({
      experiment_id: 'exp-pricing-14d',
      project_id: 'example-audit',
      experiment_window_tag: 'exp-pricing-14d',
      target_pages: ['/pricing'],
      started_at: '2026-12-15T00:00:00Z',
      ends_at: '2026-12-29T00:00:00Z',
    })

    // 3. P3 UI optimization is deferred due to active experiment_window_tag
    const p3Res = await arb.arbitrate({
      project_id: 'example-audit',
      env: 'production',
      loop_id: 'L1_saas_qa_repair',
      workflow_id: 'aisaaskit-loop-qa',
      ticket_id: 'TK-P3-UI',
      run_id: 'run-p3',
      attempt_id: 'att-p3',
      work_kind: 'p2_p3_optimization',
      severity: 'P3',
      now,
    })
    expect(p3Res.decision).toBe('defer_until_experiment_end')
    expect(p3Res.reason_code).toBe('DEFERRED_BY_EXPERIMENT_WINDOW')

    // 4. P0 payment hotfix preempts experiment window AND marks experiment `confounded_by_release`!
    const p0Trigger = loopLog.emit({
      loop_id: 'L1_saas_qa_repair',
      workflow_id: 'aisaaskit-loop-qa',
      project_id: 'example-audit',
      env: 'production',
      ticket_id: 'TK-P0-PAY',
      run_id: 'run-p0',
      attempt_id: 'att-p0',
      step_id: 'step_detect_p0',
      phase: 'detect',
      graph_node_ids: ['action:billing.checkout'],
      agent_id: 'inspector-01',
      model_profile_id: 'vision-pro',
      duration_ms: 1200,
      tokens_in: 500,
      tokens_out: 100,
      cost_usd: 0.004,
      outcome: 'completed',
      verdict: 'failed',
      failure_category: 'product_defect',
      failure_code: 'checkout_500',
      retry_of: null,
      caused_by_log_id: null,
      artifact_refs: ['ev-p0'],
    })

    const p0Res = await arb.arbitrate({
      project_id: 'example-audit',
      env: 'production',
      loop_id: 'L1_saas_qa_repair',
      workflow_id: 'aisaaskit-loop-qa',
      ticket_id: 'TK-P0-PAY',
      run_id: 'run-p0',
      attempt_id: 'att-p0',
      work_kind: 'p0_p1_repair',
      severity: 'P0',
      caused_by_log_id: p0Trigger.log_id,
      now,
    })
    expect(p0Res.decision).toBe('preempt')
    expect(p0Res.confounded_experiments).toEqual(['exp-pricing-14d'])
    expect(arb.getExperiment('exp-pricing-14d')!.confounded_by_release).toBe(true)
    expect(arb.canConcludeExperiment('exp-pricing-14d').allowed).toBe(false)

    // Verify arbitrate LoopLog was emitted with caused_by_log_id!
    const arbLogs = loopLog.query({ phase: 'arbitrate', ticket_id: 'TK-P0-PAY' })
    expect(arbLogs).toHaveLength(1)
    expect(arbLogs[0]!.caused_by_log_id).toBe(p0Trigger.log_id)

    // 5. 24h Ping-Pong opposite-edit circuit breaker -> blocked
    arb.recordModuleEdit({
      project_id: 'example-audit',
      module_key: 'pricing-cta',
      direction: 'add_trial_badge',
      loop_id: 'L3_saas_growth_conversion',
      ticket_id: 'TK-G1',
      occurred_at: '2026-12-19T06:00:00Z',
    })
    arb.recordModuleEdit({
      project_id: 'example-audit',
      module_key: 'pricing-cta',
      direction: 'revert_trial_badge',
      loop_id: 'L1_saas_qa_repair',
      ticket_id: 'TK-B1',
      occurred_at: '2026-12-19T09:00:00Z',
    })
    const pingPong = await arb.arbitrate({
      project_id: 'example-audit',
      env: 'sandbox',
      loop_id: 'L3_saas_growth_conversion',
      workflow_id: 'aisaaskit-loop-growth',
      ticket_id: 'TK-G2',
      run_id: 'run-g2',
      attempt_id: 'att-g2',
      work_kind: 'growth_experiment',
      severity: 'P2',
      module_key: 'pricing-cta',
      edit_direction: 'add_trial_badge',
      now,
    })
    expect(pingPong.decision).toBe('blocked')
    expect(pingPong.reason_code).toBe('PING_PONG_24H_BREAKER')

    // 6. Runtime aisaas.lock snapshot freeze detects mid-flight drift
    arb.freezeLockSnapshot('TK-LOCK-1', 'digest-v1')
    expect(arb.assertLockSnapshotUnchanged('TK-LOCK-1', 'digest-v1').ok).toBe(true)
    expect(arb.assertLockSnapshotUnchanged('TK-LOCK-1', 'digest-v2').ok).toBe(false)

    // 7. Read-only protection zone blocks L0 gates, A4 guardrails, hidden answers, patrol runtime/plugins, and contracts orchestration
    for (const target of [
      'packages/cli/src/l0-gates/verify.ts',
      'eval/hidden-answers/patrol-suite.json',
      'skills/loops/aisaaskit-platform-evolve/promotion-gate.ts',
      'packages/core/src/always-require-human.ts',
      'packages/contracts/src/orchestration.ts',
      'packages/contracts/src/version-policy.ts',
      'packages/contracts/src/index.ts',
      'packages/contracts/src/cli.ts',
      'packages/contracts/package.json',
      'packages/contracts/dist/index.js',
      'plugins/patrol/src/arbitration.ts',
      'plugins/patrol/src/eval.ts',
      'plugins/patrol/src/cli-daemon.ts',
      'plugins/patrol/plugin.json',
      'plugins/patrol/package.json',
      'plugins/patrol/tsconfig.json',
      'plugins/patrol/dist/cli-daemon.js',
      'plugins/patrol/entry.mjs',
      'plugins/patrol/commands/evolution.mjs',
      'skills/aisaaskit-dev/../../plugins/patrol/src/arbitration.ts',
    ]) {
      expect(checkReadOnlyProtectionZone([target]).allowed).toBe(false)
      const zoneBlocked = await arb.arbitrate({
        project_id: '_platform',
        env: 'sandbox',
        loop_id: 'L4_meta_evolve',
        workflow_id: 'aisaaskit-platform-evolve',
        ticket_id: 'TK-EVO-BAD',
        run_id: 'run-evo',
        attempt_id: 'att-evo',
        work_kind: 'meta_eval_canary',
        severity: 'P3',
        changed_paths: [target],
        now,
      })
      expect(zoneBlocked.decision).toBe('blocked')
      expect(zoneBlocked.reason_code).toBe('READ_ONLY_PROTECTION_ZONE_VIOLATION')
    }

    store.close()
  })

  it('LoopLog JSONL mirror + async batch sync + EvalEngine Section 8.2 metrics, blind replay & sdk_bug auto-routing', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'aisaas-looplog-'))
    const jsonlPath = join(tmpDir, 'loop-logs.jsonl')
    const store = new OrchestratorStore()
    const receivedBatches: unknown[] = []

    const loopLog = new LoopLogEmitter({
      store,
      jsonlPath,
      dashboardBaseUrl: 'https://dashboard.example.test',
      fetchFn: async (_url, init) => {
        receivedBatches.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
    })

    // Emit tool_or_cli_error log AND two-site recurring product_defect logs
    const cliErrLog = loopLog.emit({
      loop_id: 'L1_saas_qa_repair',
      workflow_id: 'aisaaskit-loop-qa',
      project_id: 'site-alpha',
      env: 'sandbox',
      ticket_id: 'TK-A1',
      run_id: 'run-a1',
      attempt_id: 'att-a1',
      step_id: 'step_walkthrough',
      phase: 'detect',
      graph_node_ids: ['page:/pricing'],
      agent_id: 'visual-01',
      model_profile_id: 'vision-pro',
      duration_ms: 4000,
      tokens_in: 1200,
      tokens_out: 200,
      cost_usd: 0.01,
      outcome: 'failed',
      verdict: 'inconclusive',
      failure_category: 'tool_or_cli_error',
      failure_code: 'cli_wrangler_binding_mismatch',
      retry_of: null,
      caused_by_log_id: null,
      artifact_refs: ['ev-cli-err'],
    })

    const defectSite1 = loopLog.emit({
      loop_id: 'L1_saas_qa_repair',
      workflow_id: 'aisaaskit-loop-qa',
      project_id: 'site-alpha',
      env: 'sandbox',
      ticket_id: 'TK-A2',
      run_id: 'run-a2',
      attempt_id: 'att-a2',
      step_id: 'step_verify',
      phase: 'verify',
      graph_node_ids: ['tracking_event:scan_completed'],
      agent_id: 'visual-01',
      model_profile_id: 'vision-pro',
      duration_ms: 3500,
      tokens_in: 900,
      tokens_out: 150,
      cost_usd: 0.008,
      outcome: 'completed',
      verdict: 'failed',
      failure_category: 'product_defect',
      failure_code: 'qa_traffic_leak_into_ga4',
      retry_of: null,
      caused_by_log_id: null,
      artifact_refs: ['ev-s1'],
    })

    const defectSite2 = loopLog.emit({
      loop_id: 'L3_saas_growth_conversion',
      workflow_id: 'aisaaskit-loop-growth',
      project_id: 'site-beta',
      env: 'sandbox',
      ticket_id: 'TK-B2',
      run_id: 'run-b2',
      attempt_id: 'att-b2',
      step_id: 'step_tracking_health_check',
      phase: 'detect',
      graph_node_ids: ['tracking_event:scan_completed'],
      agent_id: 'growth-01',
      model_profile_id: 'flash-mini',
      duration_ms: 1500,
      tokens_in: 400,
      tokens_out: 80,
      cost_usd: 0.002,
      outcome: 'completed',
      verdict: 'failed',
      failure_category: 'product_defect',
      failure_code: 'qa_traffic_leak_into_ga4',
      retry_of: null,
      caused_by_log_id: null,
      artifact_refs: ['ev-s2'],
    })

    const evalEngine = new EvalEngine(loopLog)
    const routing = evalEngine.analyzeLoopLogsForRouting([cliErrLog, defectSite1, defectSite2])

    // Both tool_or_cli_error AND >=2-site recurring defect auto-routed to sdk_bug (L2)!
    expect(routing.sdk_bug_routes).toHaveLength(2)
    const cliRoute = routing.sdk_bug_routes.find((r) => r.reason === 'tool_or_cli_error')!
    const multiSiteRoute = routing.sdk_bug_routes.find(
      (r) => r.reason === 'multi_site_recurring_defect',
    )!
    expect(cliRoute.target_workflow).toBe('aisaaskit-loop-sdk')
    expect(cliRoute.proposal_ref).toMatch(/^prop-sdk-/)
    expect(cliRoute.ticket_id).toBeNull()
    expect(cliRoute.ticket_created).toBe(false)
    expect(cliRoute.status).toBe('proposed_ticket_draft')
    expect(multiSiteRoute.affected_projects).toEqual(['site-alpha', 'site-beta'])
    expect(multiSiteRoute.proposal_ref).toMatch(/^prop-sdk-/)
    expect(multiSiteRoute.ticket_id).toBeNull()
    expect(multiSiteRoute.ticket_created).toBe(false)
    expect(multiSiteRoute.status).toBe('proposed_ticket_draft')

    // Verify arbitrate logs link back via caused_by_log_id!
    const arbLogs = loopLog.query({ phase: 'arbitrate' })
    expect(arbLogs).toHaveLength(2)
    expect(arbLogs.map((l) => l.caused_by_log_id)).toEqual(
      expect.arrayContaining([cliErrLog.log_id, defectSite1.log_id]),
    )

    // Verify JSONL mirror & batch sync
    const lines = readFileSync(jsonlPath, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(5) // 3 initial + 2 arbitrate logs
    const flush = await loopLog.flushBatch()
    expect(flush.synced).toBe(5)
    expect(flush.remaining).toBe(0)
    expect(receivedBatches).toHaveLength(1)

    // Verify Section 8.2 exact metrics + blind replay comparator
    const baseMetrics = computeSection82Metrics({
      confirmed_valid_deduped_findings: 8,
      adjudicated_deduped_findings: 10,
      total_deduped_findings: 12,
      seeded_defects: [
        { id: 'd1', severity: 'P0', detected: true },
        { id: 'd2', severity: 'P1', detected: true },
        { id: 'd3', severity: 'P1', detected: false },
        { id: 'd4', severity: 'P2', detected: true },
      ],
      triage_cases: [
        { id: 'c1', matched: true },
        { id: 'c2', matched: true },
        { id: 'c3', matched: false, severe_downgraded: true },
      ],
      confirmed_defects_started_fixing: 5,
      first_patch_independently_verified: 3,
      interrupted_or_pending_verify: 1,
      flaky_steps: 2,
      total_required_executed_steps: 20,
      recurred_same_root_cause: 0,
      completed_observation_findings: 0, // Denominator=0 -> insufficient_data, NEVER success!
      total_incremental_attempt_cost_usd: 1.5,
      unique_independently_verified_fixes: 3,
      unknown_cost_attempts: 0,
      attempt_durations_ms: [1000, 2000, 3000, 5000, 10000],
    })

    expect(baseMetrics.valid_finding_ratio.value).toBe(0.8)
    expect(baseMetrics.valid_finding_ratio.unadjudicated_count).toBe(2)
    expect(baseMetrics.known_defect_recall.value).toBe(0.75)
    expect(baseMetrics.known_defect_recall.by_severity.P0.value).toBe(1)
    expect(baseMetrics.first_fix_rate.value).toBe(0.6)
    expect(baseMetrics.flaky_ratio.value).toBe(0.1)
    expect(baseMetrics.recurrence_rate.value).toBeNull()
    expect(baseMetrics.recurrence_rate.status).toBe('insufficient_data')
    expect(baseMetrics.effective_cost_per_fix.value_usd).toBe(0.5)
    expect(baseMetrics.effective_cost_per_fix.median_duration_ms).toBe(3000)

    const candMetrics = computeSection82Metrics({
      confirmed_valid_deduped_findings: 9,
      adjudicated_deduped_findings: 10,
      total_deduped_findings: 12,
      seeded_defects: [
        { id: 'd1', severity: 'P0', detected: true },
        { id: 'd2', severity: 'P1', detected: true },
        { id: 'd3', severity: 'P1', detected: true },
        { id: 'd4', severity: 'P2', detected: true },
      ],
      triage_cases: [
        { id: 'c1', matched: true },
        { id: 'c2', matched: true },
        { id: 'c3', matched: true },
      ],
      confirmed_defects_started_fixing: 5,
      first_patch_independently_verified: 4,
      interrupted_or_pending_verify: 0,
      flaky_steps: 1,
      total_required_executed_steps: 20,
      recurred_same_root_cause: 0,
      completed_observation_findings: 0,
      total_incremental_attempt_cost_usd: 1.4,
      unique_independently_verified_fixes: 4,
      unknown_cost_attempts: 0,
      attempt_durations_ms: [900, 1800, 2500, 4000, 8000],
    })

    const baseSnap = {
      version_ref: 'aisaaskit-loop-qa@1.0.0',
      suite_id: 'patrol-gates',
      base_commit: 'abc1234',
      sdk_version: '0.1.0',
      scoring_rule_version: '1.0',
      sample_count: 10,
      coverage_ratio: 1.0,
      p0_missed_count: 0,
      budget_exceeded: false,
      metrics: baseMetrics,
    }
    const candSnap = {
      ...baseSnap,
      version_ref: 'aisaaskit-loop-qa@1.0.1',
      metrics: candMetrics,
    }

    // Improved
    const improved = evalEngine.compareBlindReplay({ baseline: baseSnap, candidate: candSnap })
    expect(improved.verdict).toBe('improved')
    expect(improved.promotable).toBe(true)
    expect(improved.requires_a4_human_approval).toBe(true)

    // Regressed (P0 miss)
    const regressed = evalEngine.compareBlindReplay({
      baseline: baseSnap,
      candidate: { ...candSnap, p0_missed_count: 1 },
    })
    expect(regressed.verdict).toBe('regressed')
    expect(regressed.promotable).toBe(false)

    // Unchanged
    const unchanged = evalEngine.compareBlindReplay({ baseline: baseSnap, candidate: baseSnap })
    expect(unchanged.verdict).toBe('unchanged')
    expect(unchanged.promotable).toBe(false)

    // Inconclusive (too few samples)
    const inconclusive = evalEngine.compareBlindReplay({
      baseline: baseSnap,
      candidate: { ...candSnap, sample_count: 2 },
    })
    expect(inconclusive.verdict).toBe('inconclusive')
    expect(inconclusive.promotable).toBe(false)

    // Workflow registry & L2 specialist resolver
    expect(Object.keys(CLOSED_LOOP_WORKFLOWS)).toEqual([
      'aisaaskit-loop-qa',
      'aisaaskit-loop-sdk',
      'aisaaskit-loop-growth',
      'aisaaskit-platform-evolve',
    ])
    const resolved = resolveSpecialistSkill({
      category: 'billing',
      symptom: 'paid_but_not_activated',
      granted_permissions: ['logs.read', 'db.read', 'workspace.write'],
    })
    expect(resolved.matched).toBe(true)
    expect(resolved.skill_id).toBe('aisaaskit-dev')

    store.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('Validates unified flattened patrol CLI plugin: sole root plugin.json, no nested plugins/ dir, <=3 depth, zero collisions, strict kebab-case, zero legacy app flags & remote-write env parity', () => {
    const pkgRoot = resolve(import.meta.dirname, '..')
    // Legacy nested plugins/patrol/plugins/ directory must not exist
    expect(existsSync(resolve(pkgRoot, 'plugins'))).toBe(false)

    const pkgRaw = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as {
      version: string
    }
    const manifestRaw = JSON.parse(readFileSync(join(pkgRoot, 'plugin.json'), 'utf8'))
    const manifest = PluginManifestSchema.parse(manifestRaw)
    expect(manifest.version).toBe(pkgRaw.version)
    expect(manifest).toEqual({
      plugin_id: 'aisaaskit-plugin-patrol',
      version: '0.8.3',
      service: 'ops.patrol',
      cli_api: '^2.0.0',
      commands: './commands.json',
      entry: './entry.mjs',
      requires: [
        'project.qa.walkthrough',
        'ops.ticket.close',
        'skill.resolve',
        'project.verify',
      ],
    })

    const commands = JSON.parse(
      readFileSync(join(pkgRoot, manifest.commands), 'utf8'),
    ) as CommandSpec[]
    for (const cmd of commands) {
      const props = (cmd.inputSchema?.properties ?? {}) as Record<string, unknown>
      expect('app' in props, `${cmd.id} must not expose legacy "app" flag`).toBe(false)
    }

    const expectedIds = [
      'ops.patrol.init',
      'ops.patrol.daemon',
      'ops.patrol.plan',
      'ops.patrol.run',
      'ops.patrol.status',
      'ops.patrol.cancel',
      'ops.patrol.resume',
      'ops.patrol.retry',
      'ops.patrol.loops',
      'ops.patrol.agent.list',
      'ops.patrol.agent.show',
      'ops.patrol.agent.register',
      'ops.patrol.agent.probe',
      'ops.patrol.agent.drain',
      'ops.patrol.agent.enable',
      'ops.patrol.agent.locks',
      'ops.patrol.eval.run',
      'ops.patrol.eval.compare',
      'ops.patrol.eval.report',
      'ops.patrol.evolve.list',
      'ops.patrol.evolve.propose',
      'ops.patrol.evolve.test',
      'ops.patrol.evolve.promote',
      'ops.patrol.evolve.rollback',
    ]
    expect(commands.map((c) => c.id)).toEqual(expectedIds)
    expect(commands).toHaveLength(24)

    const globalFlags = new Set([
      'json',
      'format',
      'dir',
      'env',
      'dry-run',
      'yes',
      'help',
      'url',
      'token',
      'app',
    ])
    const seenPaths: string[][] = []

    for (const cmd of commands) {
      expect(cmd.path[0]).toBe('ops')
      expect(cmd.path[1]).toBe('patrol')
      expect(cmd.path.length).toBeGreaterThanOrEqual(3)
      expect(cmd.path.length).toBeLessThanOrEqual(4)
      expect(cmd.id).toBe(cmd.path.join('.'))
      expect(cmd.summary.length).toBeGreaterThan(5)
      expect(cmd.examples.length).toBeGreaterThan(0)

      // Zero verb-as-noun prefix collisions
      for (const prev of seenPaths) {
        const minLen = Math.min(prev.length, cmd.path.length)
        const isPrefix = prev.slice(0, minLen).join(' ') === cmd.path.slice(0, minLen).join(' ')
        expect(isPrefix, `Path collision between "${prev.join(' ')}" and "${cmd.path.join(' ')}"`).toBe(
          false,
        )
      }
      seenPaths.push([...cmd.path])

      const schema = cmd.inputSchema as {
        required?: string[]
        properties?: Record<string, { type?: string; enum?: string[] }>
      }
      const props = schema.properties ?? {}
      const propKeys = Object.keys(props)

      for (const key of propKeys) {
        expect(key, `${cmd.id} flag "${key}" must be strict kebab-case`).toMatch(/^[a-z][a-z0-9-]*$/)
        expect(key, `${cmd.id} must use --project instead of legacy --app`).not.toBe('app')
        expect(
          key,
          `${cmd.id} must rely on global --dry-run (supports.dryRun) instead of inputSchema.properties`,
        ).not.toBe('dry-run')
      }

      for (const reqKey of schema.required ?? []) {
        expect(props, `${cmd.id} required "${reqKey}" missing in properties`).toHaveProperty(reqKey)
      }

      for (const ex of cmd.examples) {
        expect(ex.startsWith(`aisaaskit ${cmd.path.join(' ')}`)).toBe(true)
        expect(ex).not.toMatch(/--app(?:\s|=|$)/)
        expect(ex).not.toContain('--dashboard-url')
        expect(ex).not.toContain('--env-file')
        if (/(?:^|\s)--dry-run(?:\s|=|$)/.test(ex)) {
          expect(cmd.supports.dryRun, `${cmd.id} example passes --dry-run so supports.dryRun must be true`).toBe(
            true,
          )
        }
        for (const m of ex.matchAll(/(?:^|\s)--([a-zA-Z0-9][a-zA-Z0-9_-]*)(?==|\s|$)/g)) {
          const flag = m[1]!
          expect(
            propKeys.includes(flag) || globalFlags.has(flag),
            `${cmd.id} example flag "--${flag}" not declared in inputSchema.properties`,
          ).toBe(true)
        }
      }

      if (cmd.effects.remote === 'write' || cmd.effects.remote === 'destructive') {
        expect(props, `${cmd.id} remote write/destructive must declare env`).toHaveProperty('env')
        for (const ex of cmd.examples) {
          expect(ex, `${cmd.id} remote write/destructive example must pass --env`).toMatch(
            /(?:^|\s)--env(?:\s|=)/,
          )
        }
      }
    }

    const daemonCmd = commands.find((c) => c.id === 'ops.patrol.daemon')!
    const daemonProps = (daemonCmd.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
    expect(daemonProps).toHaveProperty('smoke-url')
    expect(daemonProps).toHaveProperty('url')

    const evalCompareCmd = commands.find((c) => c.id === 'ops.patrol.eval.compare')!
    const evolveTestCmd = commands.find((c) => c.id === 'ops.patrol.evolve.test')!
    expect(evalCompareCmd.summary.toLowerCase()).toContain('blind replay')
    expect(evolveTestCmd.summary.toLowerCase()).toContain('pre-promotion safety gate')
    expect(evolveTestCmd.summary).toContain('touched-paths')
  })

  it('Bounds first_fix_rate <= 1.0 across duplicate verify logs, act/verify mismatches, retries, and direct input', () => {
    // 1. Multiple verify passed logs for the same task/run + act-only task + verify-only task + retry-fixed task
    const logs = [
      // TK-MULTI: 1 act + 3 verify passed logs in same run -> counts as 1/1, never 3/1
      {
        log_id: 'l-1',
        ticket_id: 'TK-MULTI',
        run_id: 'run-1',
        attempt_id: 'att-1',
        phase: 'act' as const,
        outcome: 'completed' as const,
        verdict: 'passed' as const,
        retry_of: null,
        duration_ms: 500,
        cost_usd: 0.01,
        created_at: '2026-12-20T10:00:00Z',
      },
      {
        log_id: 'l-2',
        ticket_id: 'TK-MULTI',
        run_id: 'run-1',
        attempt_id: 'att-1',
        phase: 'verify' as const,
        outcome: 'completed' as const,
        verdict: 'passed' as const,
        retry_of: null,
        duration_ms: 400,
        cost_usd: 0.01,
        created_at: '2026-12-20T10:01:00Z',
      },
      {
        log_id: 'l-3',
        ticket_id: 'TK-MULTI',
        run_id: 'run-1',
        attempt_id: 'att-1',
        phase: 'verify' as const,
        outcome: 'completed' as const,
        verdict: 'passed' as const,
        retry_of: null,
        duration_ms: 300,
        cost_usd: 0.01,
        created_at: '2026-12-20T10:02:00Z',
      },
      {
        log_id: 'l-4',
        ticket_id: 'TK-MULTI',
        run_id: 'run-1',
        attempt_id: 'att-1',
        phase: 'verify' as const,
        outcome: 'completed' as const,
        verdict: 'passed' as const,
        retry_of: null,
        duration_ms: 200,
        cost_usd: 0.01,
        created_at: '2026-12-20T10:03:00Z',
      },
      // TK-VERIFY-ONLY: 2 verify passed logs without act log -> counts as 1/1 distinct task
      {
        log_id: 'l-5',
        ticket_id: 'TK-VERIFY-ONLY',
        run_id: 'run-2',
        attempt_id: 'att-2',
        phase: 'verify' as const,
        outcome: 'completed' as const,
        verdict: 'passed' as const,
        retry_of: null,
        duration_ms: 300,
        cost_usd: 0.01,
        created_at: '2026-12-20T10:04:00Z',
      },
      {
        log_id: 'l-6',
        ticket_id: 'TK-VERIFY-ONLY',
        run_id: 'run-2',
        attempt_id: 'att-2',
        phase: 'verify' as const,
        outcome: 'completed' as const,
        verdict: 'passed' as const,
        retry_of: null,
        duration_ms: 300,
        cost_usd: 0.01,
        created_at: '2026-12-20T10:05:00Z',
      },
      // TK-PENDING: act only, no verify yet -> in denominator & interrupted_or_pending_verify
      {
        log_id: 'l-7',
        ticket_id: 'TK-PENDING',
        run_id: 'run-3',
        attempt_id: 'att-3',
        phase: 'act' as const,
        outcome: 'completed' as const,
        verdict: 'passed' as const,
        retry_of: null,
        duration_ms: 300,
        cost_usd: 0.01,
        created_at: '2026-12-20T10:06:00Z',
      },
      // TK-RETRY: failed on first attempt, passed on retry -> 0 for first_fix_rate, 1 for unique fixes
      {
        log_id: 'l-8',
        ticket_id: 'TK-RETRY',
        run_id: 'run-4',
        attempt_id: 'att-4a',
        phase: 'act' as const,
        outcome: 'completed' as const,
        verdict: 'passed' as const,
        retry_of: null,
        duration_ms: 300,
        cost_usd: 0.01,
        created_at: '2026-12-20T10:07:00Z',
      },
      {
        log_id: 'l-9',
        ticket_id: 'TK-RETRY',
        run_id: 'run-4',
        attempt_id: 'att-4a',
        phase: 'verify' as const,
        outcome: 'completed' as const,
        verdict: 'failed' as const,
        retry_of: null,
        duration_ms: 300,
        cost_usd: 0.01,
        created_at: '2026-12-20T10:08:00Z',
      },
      {
        log_id: 'l-10',
        ticket_id: 'TK-RETRY',
        run_id: 'run-4',
        attempt_id: 'att-4b',
        phase: 'verify' as const,
        outcome: 'completed' as const,
        verdict: 'passed' as const,
        retry_of: 'att-4a',
        duration_ms: 300,
        cost_usd: 0.01,
        created_at: '2026-12-20T10:09:00Z',
      },
    ]

    const derived = deriveEvalDatasetFromLoopLogs(logs)
    expect(derived.confirmed_defects_started_fixing).toBe(4)
    expect(derived.first_patch_independently_verified).toBe(2) // TK-MULTI + TK-VERIFY-ONLY
    expect(derived.unique_independently_verified_fixes).toBe(3) // + TK-RETRY
    expect(derived.interrupted_or_pending_verify).toBe(1) // TK-PENDING

    const metrics = computeSection82Metrics(derived)
    expect(metrics.first_fix_rate.numerator).toBe(2)
    expect(metrics.first_fix_rate.denominator).toBe(4)
    expect(metrics.first_fix_rate.value).toBe(0.5)
    expect(metrics.first_fix_rate.value!).toBeLessThanOrEqual(1)

    // 2. Even if raw EvalDatasetInput has numerator > denominator (e.g. 48/44), computeSection82Metrics bounds it <= 1.0
    const bounded = computeSection82Metrics({
      confirmed_valid_deduped_findings: 0,
      adjudicated_deduped_findings: 0,
      total_deduped_findings: 0,
      seeded_defects: [],
      triage_cases: [],
      confirmed_defects_started_fixing: 44,
      first_patch_independently_verified: 48,
      interrupted_or_pending_verify: 0,
      flaky_steps: 0,
      total_required_executed_steps: 92,
      recurred_same_root_cause: 0,
      completed_observation_findings: 0,
      total_incremental_attempt_cost_usd: 0,
      unique_independently_verified_fixes: 44,
      unknown_cost_attempts: 0,
      attempt_durations_ms: [],
    })
    expect(bounded.first_fix_rate.numerator).toBe(44)
    expect(bounded.first_fix_rate.denominator).toBe(44)
    expect(bounded.first_fix_rate.value).toBe(1)
  })

  it('Regression (TK-1e27ffec013d): CLOSED_LOOP_WORKFLOWS, SPECIALIST_RULES & STANDARD_ROLES only reference the 14 unified installed skills and real CLI commands', () => {
    const realSkills = new Set<string>([
      'aisaaskit-project-lifecycle',
      'aisaaskit-intake-triage',
      'aisaaskit-site-discovery',
      'aisaaskit-research',
      'aisaaskit-dev',
      'aisaaskit-ui-craft',
      'aisaaskit-project-walkthrough',
      'aisaaskit-loop-qa',
      'aisaaskit-loop-sdk',
      'aisaaskit-seo-geo',
      'aisaaskit-game-release',
      'aisaaskit-ml-loop',
      'aisaaskit-loop-growth',
      'aisaaskit-platform-evolve',
    ])
    expect([...INSTALLED_AISAAS_SKILLS].sort()).toEqual([...realSkills].sort())

    const realRegisteredCommands = new Set<string>([
      'base.doctor',
      'project.deploy.plan',
      'growth.diagnose',
      'growth.experiment.create',
      'growth.experiment.evaluate',
      'growth.sync.status',
      'ops.ticket.create',
      'ops.patrol.eval.compare',
      'ops.patrol.evolve.promote',
      'ops.patrol.evolve.propose',
      'ops.patrol.loops',
      'project.graph.diff',
      'project.verify',
      'project.qa.walkthrough',
    ])

    const forbiddenPhantomItems = new Set<string>([
      'qa.finding.triage',
      'qa.sdk-audit',
      'growth.source.check',
      'aisaas-app-repair',
      'oauth-diagnose',
      'billing-entitlement-repair',
      'webhook-idempotency',
      'mobile-layout-review',
      'job-reliability',
      'game-walkthrough',
    ])

    for (const wf of Object.values(CLOSED_LOOP_WORKFLOWS)) {
      for (const s of [...wf.l1_skills, ...wf.l2_specialists]) {
        expect(realSkills.has(s), `${wf.workflow_id} references unknown skill "${s}"`).toBe(true)
        expect(forbiddenPhantomItems.has(s)).toBe(false)
      }
      for (const step of wf.steps) {
        if (step.skill_id) {
          expect(
            realSkills.has(step.skill_id),
            `${wf.workflow_id}.${step.step_id} references unknown skill "${step.skill_id}"`,
          ).toBe(true)
          expect(forbiddenPhantomItems.has(step.skill_id)).toBe(false)
        }
        if (step.command_id) {
          expect(
            realRegisteredCommands.has(step.command_id),
            `${wf.workflow_id}.${step.step_id} references unregistered command "${step.command_id}"`,
          ).toBe(true)
          expect(forbiddenPhantomItems.has(step.command_id)).toBe(false)
        }
      }
    }

    for (const rule of SPECIALIST_RULES) {
      expect(realSkills.has(rule.skill_id)).toBe(true)
      expect(rule.version).toBe('3.0.2')
    }
    expect(SPECIALIST_RULES.some((r) => r.skill_id === 'aisaaskit-ui-craft')).toBe(true)
    expect(SPECIALIST_RULES.some((r) => r.skill_id === 'aisaaskit-research')).toBe(true)

    for (const role of Object.values(STANDARD_ROLES)) {
      for (const s of role.allowed_skills) {
        expect(realSkills.has(s), `STANDARD_ROLES.${role.role_id} references unknown skill "${s}"`).toBe(
          true,
        )
      }
    }
    expect(STANDARD_ROLES.repairer.allowed_skills).toContain('aisaaskit-loop-qa')
    expect(STANDARD_ROLES.diagnostician.allowed_skills).toContain('aisaaskit-loop-qa')
    expect(STANDARD_ROLES.validator.allowed_skills).toContain('aisaaskit-loop-qa')
    expect(STANDARD_ROLES.triage.allowed_skills).toContain('aisaaskit-project-lifecycle')
    expect(STANDARD_ROLES.planner.allowed_skills).toContain('aisaaskit-project-lifecycle')

    // ROLE_ALIASES & normalizeStandardRoleAlias
    expect(ROLE_ALIASES).toEqual({
      coder: 'repairer',
      debugger: 'diagnostician',
      architect: 'planner',
      researcher: 'planner',
      analyst: 'growth-analyst',
      growth: 'growth-analyst',
      seo: 'growth-analyst',
      ops: 'triage',
      qa: 'inspector',
    })
    expect(normalizeStandardRoleAlias('coder')).toBe('repairer')
    expect(normalizeStandardRoleAlias('debugger')).toBe('diagnostician')
    expect(normalizeStandardRoleAlias('architect')).toBe('planner')
    expect(normalizeStandardRoleAlias('researcher')).toBe('planner')
    expect(normalizeStandardRoleAlias('analyst')).toBe('growth-analyst')
    expect(normalizeStandardRoleAlias('growth')).toBe('growth-analyst')
    expect(normalizeStandardRoleAlias('seo')).toBe('growth-analyst')
    expect(normalizeStandardRoleAlias('ops')).toBe('triage')
    expect(normalizeStandardRoleAlias('qa')).toBe('inspector')
    expect(normalizeStandardRoleAlias('repairer')).toBe('repairer')
    expect(normalizeStandardRoleAlias('unknown-role')).toBeNull()

    // Dynamic manifest specialist resolution + fallback compatibility
    const dynRules = loadDynamicSpecialistRules()
    expect(dynRules.length).toBeGreaterThanOrEqual(5)
    const uiResolved = resolveSpecialistSkill({
      category: 'ui',
      symptom: 'ai_slop',
      granted_permissions: ['workspace.read', 'workspace.write', 'qa.run'],
    })
    expect(uiResolved.matched).toBe(true)
    expect(uiResolved.skill_id).toBe('aisaaskit-ui-craft')
    expect(uiResolved.skill_version).toBe('3.0.2')

    const researchResolved = resolveSpecialistSkill({
      category: 'research',
      symptom: 'competitor_gap',
      granted_permissions: ['dashboard.read', 'network.read', 'workspace.read'],
    })
    expect(researchResolved.matched).toBe(true)
    expect(researchResolved.skill_id).toBe('aisaaskit-research')
    expect(researchResolved.skill_version).toBe('3.0.2')

    const customSkillsRoot = mkdtempSync(join(tmpdir(), 'patrol-dyn-skills-'))
    try {
      const customSeoDir = join(customSkillsRoot, 'aisaaskit-seo-geo')
      mkdirSync(customSeoDir, { recursive: true })
      writeFileSync(
        join(customSeoDir, 'manifest.yaml'),
        [
          'id: aisaaskit-seo-geo',
          'version: 3.4.2',
          'layer: L2',
          'role_group: specialist',
          'kind: guard',
          'triggers:',
          '  categories: [seo]',
          '  symptoms: [hreflang_redirect_loop]',
          'requires:',
          '  commands: [base.doctor]',
          '  permissions: [workspace.read]',
          'outputs: [seo_audit]',
        ].join('\n') + '\n',
        'utf8',
      )
      const dynHit = resolveSpecialistSkill({
        category: 'seo',
        symptom: 'hreflang_redirect_loop',
        granted_permissions: ['workspace.read'],
        skillsDir: customSkillsRoot,
      })
      expect(dynHit.matched).toBe(true)
      expect(dynHit.skill_id).toBe('aisaaskit-seo-geo')
      expect(dynHit.skill_version).toBe('3.4.2')

      const dynBlocked = resolveSpecialistSkill({
        category: 'seo',
        symptom: 'hreflang_redirect_loop',
        granted_permissions: [],
        skillsDir: customSkillsRoot,
      })
      expect(dynBlocked.matched).toBe(false)
      expect(dynBlocked.blocked_reason).toBe('MISSING_PERMISSIONS:workspace.read')

      // Fallback rule still works and inherits real manifest version 3.4.2
      const fallbackHit = resolveSpecialistSkill({
        category: 'seo',
        symptom: 'impressions_drop',
        granted_permissions: ['analytics.read'],
        skillsDir: customSkillsRoot,
      })
      expect(fallbackHit.matched).toBe(true)
      expect(fallbackHit.skill_id).toBe('aisaaskit-seo-geo')
      expect(fallbackHit.skill_version).toBe('3.4.2')
    } finally {
      rmSync(customSkillsRoot, { recursive: true, force: true })
    }
  })

  it('Regression (TK-1e27ffec013d): EvalEngine ignores UNKNOWN_COMMAND / INVALID_ARGS user typos unless recurring >= 3x with exact schema/skill mismatch, and never emits phantom TK-SDK ticket_ids', () => {
    const evalEngine = new EvalEngine()
    const baseLog = {
      loop_id: 'L1_saas_qa_repair' as const,
      workflow_id: 'cli:cli',
      project_id: 'hscodekit',
      env: 'sandbox' as const,
      ticket_id: 'cli-interactive',
      run_id: 'run-typo-1',
      attempt_id: 'attempt-1',
      step_id: 'cli.dispatch',
      phase: 'detect' as const,
      graph_node_ids: [],
      agent_id: 'cli-local',
      model_profile_id: 'deterministic-cli',
      duration_ms: 15,
      tokens_in: 0,
      tokens_out: 0,
      cost_usd: 0,
      outcome: 'failed' as const,
      verdict: 'not_applicable' as const,
      failure_category: 'tool_or_cli_error' as const,
      retry_of: null,
      caused_by_log_id: null,
      artifact_refs: [],
      created_at: '2026-12-21T12:00:00Z',
    }

    // 1. User typos (UNKNOWN_COMMAND for `growth opportunities` & INVALID_ARGS) -> ignored_user_input_errors, NOT sdk_bug_routes!
    const typoRouting = evalEngine.analyzeLoopLogsForRouting([
      { ...baseLog, log_id: 'log-typo-1', command: 'growth opportunities', failure_code: 'UNKNOWN_COMMAND' },
      { ...baseLog, log_id: 'log-typo-2', command: 'growth opportunities', failure_code: 'UNKNOWN_COMMAND' },
      { ...baseLog, log_id: 'log-typo-3', command: 'growth opportunities', failure_code: 'UNKNOWN_COMMAND' },
      { ...baseLog, log_id: 'log-args-1', command: 'growth.audit', failure_code: 'INVALID_ARGS' },
    ])
    expect(typoRouting.sdk_bug_routes).toHaveLength(0)
    expect(typoRouting.ignored_user_input_errors).toHaveLength(2)
    expect(typoRouting.ignored_user_input_errors.map((e) => e.failure_code).sort()).toEqual([
      'INVALID_ARGS',
      'UNKNOWN_COMMAND',
    ])

    // 2. Recurring >= 3 times WITH exact schema/skill reference mismatch DOES escalate as proposed_ticket_draft (ticket_id: null, ticket_created: false)
    const driftLogs = [1, 2, 3].map((i) => ({
      ...baseLog,
      log_id: `log-drift-${i}`,
      command: 'growth.opportunities',
      skill_id: 'aisaaskit-loop-growth',
      failure_code: 'UNKNOWN_COMMAND',
      artifact_refs: ['skill_ref:aisaaskit-loop-growth', 'schema_mismatch:growth.opportunities'],
    }))
    const driftRouting = evalEngine.analyzeLoopLogsForRouting(driftLogs)
    expect(driftRouting.ignored_user_input_errors).toHaveLength(0)
    expect(driftRouting.sdk_bug_routes).toHaveLength(1)
    expect(driftRouting.sdk_bug_routes[0]!.target_workflow).toBe('aisaaskit-loop-sdk')
    expect(driftRouting.sdk_bug_routes[0]!.proposal_ref).toMatch(/^prop-sdk-/)
    expect(driftRouting.sdk_bug_routes[0]!.ticket_id).toBeNull()
    expect(driftRouting.sdk_bug_routes[0]!.ticket_created).toBe(false)
    expect(driftRouting.sdk_bug_routes[0]!.status).toBe('proposed_ticket_draft')
  })

  it('Emits current flat skill paths and protected patrol runtime path for skill_gap & model_limitation evolution proposals', () => {
    const evalEngine = new EvalEngine()
    const baseLog = {
      loop_id: 'L1_saas_qa_repair' as const,
      workflow_id: 'aisaaskit-loop-qa',
      project_id: 'dtcshield',
      env: 'sandbox' as const,
      ticket_id: 'TK-EVO-PATH',
      run_id: 'run-evo-path',
      attempt_id: 'attempt-1',
      step_id: 'step_verify',
      phase: 'verify' as const,
      graph_node_ids: ['page:/pricing'],
      agent_id: 'qa-01',
      model_profile_id: 'gemini-4-neon-high',
      duration_ms: 400,
      tokens_in: 120,
      tokens_out: 40,
      cost_usd: 0.002,
      outcome: 'failed' as const,
      verdict: 'failed' as const,
      retry_of: null,
      caused_by_log_id: null,
      artifact_refs: [],
      created_at: '2026-12-26T12:00:00Z',
    }

    const routing = evalEngine.analyzeLoopLogsForRouting([
      {
        ...baseLog,
        log_id: 'log-skill-gap-workflow',
        failure_category: 'skill_gap',
        failure_code: 'missing_step_guidance',
      },
      {
        ...baseLog,
        log_id: 'log-model-limit',
        failure_category: 'model_limitation',
        failure_code: 'reasoning_limit',
      },
    ])

    const skillProposal = routing.evolution_proposals.find((p) => p.failure_category === 'skill_gap')!
    expect(skillProposal.touched_paths).toEqual(['skills/aisaaskit-loop-qa/SKILL.md'])
    expect(skillProposal.rejected_by_protection_zone).toBe(false)

    const modelProposal = routing.evolution_proposals.find(
      (p) => p.failure_category === 'model_limitation',
    )!
    expect(modelProposal.touched_paths).toEqual(['plugins/patrol/src/cli-daemon.ts'])
    expect(modelProposal.rejected_by_protection_zone).toBe(true)
  })
})
