import {
  FailureCategory,
  LoopId,
  LoopPhase,
  TargetEnv,
  Verdict,
  WorkOrderType,
} from '@aisaaskit/core'
import { StandardRoleId } from './registry.js'
import {
  FindingRecord,
  IndependenceCheckResult,
  StateMachineEngine,
  VerdictRecord,
} from './state-machine.js'
import { LoopLogEmitter } from './looplog.js'

export const INSTALLED_AISAAS_SKILLS = [
  'aisaaskit-intake-triage',
  'aisaaskit-site-discovery',
  'aisaaskit-topic-research',
  'aisaaskit-competitor-research',
  'aisaaskit-dev',
  'aisaaskit-ui-craft',
  'aisaaskit-app-walkthrough',
  'wf-saas-qa-repair',
  'wf-sdk-cli-qa-repair',
  'seo-geo-component-guard',
  'aisaaskit-game-release',
  'aisaaskit-ml-loop',
  'wf-saas-growth-conversion',
  'wf-meta-skill-workflow-evolve',
] as const

export type InstalledAisaasSkill = (typeof INSTALLED_AISAAS_SKILLS)[number]

export interface WorkflowStepBlueprint {
  step_id: string
  phase: LoopPhase
  step_type: 'command' | 'skill' | 'gate'
  role_id: StandardRoleId
  command_id?: string
  skill_id?: InstalledAisaasSkill
  required_evidence?: string[]
  description: string
}

export interface ClosedLoopWorkflow {
  workflow_id:
    | 'wf-saas-qa-repair'
    | 'wf-sdk-cli-qa-repair'
    | 'wf-saas-growth-conversion'
    | 'wf-meta-skill-workflow-evolve'
  loop_id: LoopId
  work_order_type: WorkOrderType
  l1_skills: readonly InstalledAisaasSkill[]
  l2_specialists: readonly InstalledAisaasSkill[]
  default_autonomy: 'A1' | 'A2' | 'A3' | 'A4'
  steps: readonly WorkflowStepBlueprint[]
}

export const CLOSED_LOOP_WORKFLOWS: Record<ClosedLoopWorkflow['workflow_id'], ClosedLoopWorkflow> = {
  'wf-saas-qa-repair': {
    workflow_id: 'wf-saas-qa-repair',
    loop_id: 'L1_saas_qa_repair',
    work_order_type: 'bug',
    l1_skills: ['aisaaskit-app-walkthrough', 'aisaaskit-dev'],
    l2_specialists: ['seo-geo-component-guard', 'aisaaskit-ui-craft', 'aisaaskit-game-release'],
    default_autonomy: 'A2',
    steps: [
      {
        step_id: 'step_graph_diff',
        phase: 'plan',
        step_type: 'command',
        role_id: 'planner',
        command_id: 'project.graph.diff',
        description: 'Compute affected AppGraph nodes and enforce breaking-change gate',
      },
      {
        step_id: 'step_walkthrough',
        phase: 'detect',
        step_type: 'command',
        role_id: 'inspector',
        command_id: 'qa.walkthrough',
        required_evidence: ['browser_screenshot', 'dom_trace'],
        description: 'Run targeted QA-tagged Playwright walkthrough across desktop & mobile',
      },
      {
        step_id: 'step_triage_and_resolve',
        phase: 'diagnose',
        step_type: 'skill',
        role_id: 'triage',
        command_id: 'ops.ticket.create',
        skill_id: 'aisaaskit-app-walkthrough',
        description: 'Deduplicate, classify severity, file ticket, and resolve L2 specialist skill',
      },
      {
        step_id: 'step_reproduce_and_repair',
        phase: 'act',
        step_type: 'skill',
        role_id: 'repairer',
        skill_id: 'aisaaskit-dev',
        description: 'Write failing regression test first, apply minimal fix in isolated worktree',
      },
      {
        step_id: 'step_independent_verify',
        phase: 'verify',
        step_type: 'gate',
        role_id: 'validator',
        command_id: 'qa.walkthrough',
        required_evidence: ['browser_screenshot', 'regression_test_pass'],
        description: 'Independent cross-instance/session verification on Sandbox',
      },
      {
        step_id: 'step_plan_and_release',
        phase: 'attribute',
        step_type: 'gate',
        role_id: 'validator',
        command_id: 'deploy.plan',
        description: 'Generate plan_id and enforce A1-A4 release authorization + readback',
      },
    ],
  },
  'wf-sdk-cli-qa-repair': {
    workflow_id: 'wf-sdk-cli-qa-repair',
    loop_id: 'L2_sdk_cli_qa_repair',
    work_order_type: 'sdk_bug',
    l1_skills: ['wf-sdk-cli-qa-repair', 'aisaaskit-dev'],
    l2_specialists: ['wf-sdk-cli-qa-repair', 'seo-geo-component-guard'],
    default_autonomy: 'A2',
    steps: [
      {
        step_id: 'step_sdk_audit',
        phase: 'detect',
        step_type: 'command',
        role_id: 'inspector',
        command_id: 'base.doctor',
        required_evidence: ['schema_contract_diff', 'plugin_isolation_check'],
        description: 'Run CLI schema --all contract audit, exit codes, and plugin isolation checks',
      },
      {
        step_id: 'step_sdk_diagnose',
        phase: 'diagnose',
        step_type: 'skill',
        role_id: 'diagnostician',
        skill_id: 'wf-sdk-cli-qa-repair',
        description: 'Isolate SDK/CLI contract drift or cross-site recurring defect root cause',
      },
      {
        step_id: 'step_sdk_fix_and_test',
        phase: 'act',
        step_type: 'skill',
        role_id: 'repairer',
        skill_id: 'aisaaskit-dev',
        description: 'Add failing contract/unit test and minimal SDK/CLI patch in isolated worktree',
      },
      {
        step_id: 'step_four_base_gates',
        phase: 'verify',
        step_type: 'gate',
        role_id: 'validator',
        command_id: 'project.verify',
        required_evidence: [
          'schema_contract_diff',
          'app_init_cold_start',
          'app_adopt_compat',
          'multi_agent_smoke',
        ],
        description: 'Pass all 4 base gates (schema/plugin, app init, app adopt, multi-agent smoke)',
      },
      {
        step_id: 'step_single_site_canary',
        phase: 'attribute',
        step_type: 'gate',
        role_id: 'validator',
        description: 'Single-site canary verification before rolling out aisaas.lock upgrades',
      },
    ],
  },
  'wf-saas-growth-conversion': {
    workflow_id: 'wf-saas-growth-conversion',
    loop_id: 'L3_saas_growth_conversion',
    work_order_type: 'growth',
    l1_skills: ['wf-saas-growth-conversion'],
    l2_specialists: ['seo-geo-component-guard', 'aisaaskit-game-release', 'aisaaskit-ml-loop'],
    default_autonomy: 'A2',
    steps: [
      {
        step_id: 'step_tracking_health_check',
        phase: 'detect',
        step_type: 'gate',
        role_id: 'growth-analyst',
        command_id: 'growth.sync.status',
        required_evidence: ['tracking_schema_healthy'],
        description: 'Verify defineTracking health & external sources before attributing drops',
      },
      {
        step_id: 'step_opportunity_diagnose',
        phase: 'diagnose',
        step_type: 'skill',
        role_id: 'growth-analyst',
        command_id: 'growth.diagnose',
        skill_id: 'wf-saas-growth-conversion',
        description: 'Analyze funnel drop-offs, SEO/GEO gaps, and negative-margin users',
      },
      {
        step_id: 'step_experiment_plan',
        phase: 'plan',
        step_type: 'skill',
        role_id: 'planner',
        command_id: 'growth.experiment.create',
        skill_id: 'wf-saas-growth-conversion',
        description: 'Lock hypothesis, baseline, min sample, guardrails, and experiment_window_tag',
      },
      {
        step_id: 'step_ship_and_walkthrough_guard',
        phase: 'act',
        step_type: 'command',
        role_id: 'builder',
        command_id: 'qa.walkthrough',
        required_evidence: ['browser_screenshot'],
        description: 'Ship variant and trigger L1 dual-viewport walkthrough to protect billing/UX',
      },
      {
        step_id: 'step_experiment_attribute',
        phase: 'attribute',
        step_type: 'gate',
        role_id: 'evaluator',
        command_id: 'growth.experiment.evaluate',
        description: 'Evaluate outcome after observation window; reject if confounded_by_release',
      },
    ],
  },
  'wf-meta-skill-workflow-evolve': {
    workflow_id: 'wf-meta-skill-workflow-evolve',
    loop_id: 'L4_meta_evolve',
    work_order_type: 'evolution',
    l1_skills: ['wf-meta-skill-workflow-evolve'],
    l2_specialists: ['wf-sdk-cli-qa-repair', 'aisaaskit-ml-loop'],
    default_autonomy: 'A4',
    steps: [
      {
        step_id: 'step_looplog_aggregate',
        phase: 'detect',
        step_type: 'command',
        role_id: 'evaluator',
        command_id: 'patrol.loops',
        description: 'Aggregate LoopLog x AppGraph hotspots across L1/L2/L3',
      },
      {
        step_id: 'step_failure_attribution',
        phase: 'diagnose',
        step_type: 'skill',
        role_id: 'evaluator',
        skill_id: 'wf-meta-skill-workflow-evolve',
        description: 'Classify failures into 8 FailureCategory enums and route tool_or_cli_error to L2',
      },
      {
        step_id: 'step_propose_single_var_candidate',
        phase: 'plan',
        step_type: 'command',
        role_id: 'planner',
        command_id: 'patrol.evolve.propose',
        description: 'Generate single-variable candidate patch outside read-only protection zone',
      },
      {
        step_id: 'step_blind_replay_compare',
        phase: 'verify',
        step_type: 'gate',
        role_id: 'evaluator',
        command_id: 'patrol.eval.compare',
        required_evidence: ['blind_replay_report'],
        description: 'Run blind replay on hidden held-out suite with identical baseline & budget',
      },
      {
        step_id: 'step_a4_promotion_gate',
        phase: 'learn',
        step_type: 'gate',
        role_id: 'evaluator',
        command_id: 'patrol.evolve.promote',
        description: 'Require A4 human approval before writing candidate to aisaas.lock',
      },
    ],
  },
}

export function resolveWorkflowByLoopId(loopOrWorkflowId: string): ClosedLoopWorkflow | null {
  const key = loopOrWorkflowId.trim()
  if (!key) return null
  if (key in CLOSED_LOOP_WORKFLOWS) {
    return CLOSED_LOOP_WORKFLOWS[key as ClosedLoopWorkflow['workflow_id']]
  }
  for (const wf of Object.values(CLOSED_LOOP_WORKFLOWS)) {
    if (wf.loop_id === key) return wf
  }
  return null
}

// --- L2 Specialist Skill Resolver (Section 7.2) ---

export interface SpecialistRule {
  skill_id: InstalledAisaasSkill
  version: string
  categories: string[]
  symptoms: string[]
  required_permissions: string[]
  required_evidence: string[]
}

export const SPECIALIST_RULES: readonly SpecialistRule[] = [
  {
    skill_id: 'aisaaskit-dev',
    version: '1.0.0',
    categories: ['billing', 'entitlement'],
    symptoms: ['paid_but_not_activated', 'webhook_duplicate', 'webhook_out_of_order'],
    required_permissions: ['logs.read', 'db.read', 'workspace.write'],
    required_evidence: ['order_record', 'webhook_timeline', 'entitlement_state'],
  },
  {
    skill_id: 'aisaaskit-dev',
    version: '1.0.0',
    categories: ['auth'],
    symptoms: ['lost_anonymous_result_after_login', 'oauth_callback_failed'],
    required_permissions: ['logs.read', 'workspace.write'],
    required_evidence: ['session_before_after', 'ownership_binding'],
  },
  {
    skill_id: 'aisaaskit-app-walkthrough',
    version: '1.0.0',
    categories: ['ux', 'layout'],
    symptoms: ['mobile_button_occluded', 'horizontal_overflow', 'cls_shift'],
    required_permissions: ['browser.playwright', 'workspace.write'],
    required_evidence: ['browser_screenshot', 'viewport_trace'],
  },
  {
    skill_id: 'seo-geo-component-guard',
    version: '1.0.0',
    categories: ['seo'],
    symptoms: ['impressions_drop', 'ctr_drop', 'index_missing'],
    required_permissions: ['analytics.read'],
    required_evidence: ['gsc_query_page', 'release_history'],
  },
  {
    skill_id: 'seo-geo-component-guard',
    version: '1.0.0',
    categories: ['geo'],
    symptoms: ['citation_rate_drop', 'missing_llms_txt'],
    required_permissions: ['analytics.read'],
    required_evidence: ['fixed_prompt_samples', 'source_urls'],
  },
  {
    skill_id: 'aisaaskit-game-release',
    version: '1.0.0',
    categories: ['game'],
    symptoms: ['asset_budget_exceeded', 'ad_hygiene_violation', 'gameplay_loop_blocked'],
    required_permissions: ['browser.playwright', 'workspace.write'],
    required_evidence: ['browser_screenshot', 'bundle_size_report'],
  },
  {
    skill_id: 'wf-sdk-cli-qa-repair',
    version: '1.1.0',
    categories: ['sdk', 'cli'],
    symptoms: ['schema_contract_drift', 'plugin_namespace_collision', 'exit_code_mismatch'],
    required_permissions: ['workspace.read'],
    required_evidence: ['schema_contract_diff'],
  },
  {
    skill_id: 'aisaaskit-ml-loop',
    version: '1.0.0',
    categories: ['ml', 'model_routing'],
    symptoms: ['rule_parity_drift', 'small_model_regression', 'canary_routing_error'],
    required_permissions: ['analytics.read', 'workspace.write'],
    required_evidence: ['eval_scorecard'],
  },
]

export function resolveSpecialistSkill(input: {
  category: string
  symptom: string
  granted_permissions: string[]
}): {
  matched: boolean
  skill_id: string | null
  skill_version: string | null
  blocked_reason: string | null
  excluded: Array<{ skill_id: string; reason: string }>
} {
  const excluded: Array<{ skill_id: string; reason: string }> = []
  let best: SpecialistRule | null = null

  for (const rule of SPECIALIST_RULES) {
    if (!rule.categories.includes(input.category)) {
      excluded.push({ skill_id: rule.skill_id, reason: 'category_mismatch' })
      continue
    }
    if (!rule.symptoms.includes(input.symptom)) {
      excluded.push({ skill_id: rule.skill_id, reason: 'symptom_mismatch' })
      continue
    }
    const missingPerms = rule.required_permissions.filter(
      (p) => !input.granted_permissions.includes(p),
    )
    if (missingPerms.length > 0) {
      return {
        matched: false,
        skill_id: rule.skill_id,
        skill_version: rule.version,
        blocked_reason: `MISSING_PERMISSIONS:${missingPerms.join(',')}`,
        excluded,
      }
    }
    best = rule
    break
  }

  if (!best) {
    return {
      matched: false,
      skill_id: null,
      skill_version: null,
      blocked_reason: 'NO_MATCHING_SPECIALIST_FALLBACK_READONLY_DIAGNOSE',
      excluded,
    }
  }

  return {
    matched: true,
    skill_id: best.skill_id,
    skill_version: best.version,
    blocked_reason: null,
    excluded,
  }
}

// --- Section 8.4 Replay Case Gates ---

/**
 * Section 8.4 Case 1:
 * Even if an agent outputs a long report with exit code 0, if required browser evidence is missing,
 * the verification verdict is forced to `inconclusive` and the finding CANNOT be closed!
 */
export function evaluateWalkthroughClosureGate(input: {
  stateMachine: StateMachineEngine
  loopLog?: LoopLogEmitter
  run_id: string
  task_id: string
  attempt_id: string
  project_id: string
  env: TargetEnv
  ticket_id: string
  finding_id: string
  artifact_digest: string
  exit_code: number
  report_text: string
  evidence_refs: string[]
  required_evidence: string[]
  independence: IndependenceCheckResult
}): {
  can_close_finding: boolean
  verdict: VerdictRecord
  status: 'passed' | 'blocked'
  reason: string
} {
  const verdict = input.stateMachine.recordVerdict({
    run_id: input.run_id,
    task_id: input.task_id,
    attempt_id: input.attempt_id,
    artifact_digest: input.artifact_digest,
    verdict: input.exit_code === 0 ? 'passed' : 'failed',
    evidence_refs: input.evidence_refs,
    required_evidence: input.required_evidence,
    independence: input.independence,
  })

  const canClose =
    verdict.verdict === 'passed' &&
    verdict.missing_evidence.length === 0 &&
    verdict.independent_verified &&
    !verdict.superseded

  const reason = canClose
    ? 'All required browser evidence present and independently verified'
    : `BLOCKED: missing required evidence [${verdict.missing_evidence.join(', ')}] despite exit_code=${input.exit_code} and report_length=${input.report_text.length}`

  if (input.loopLog) {
    input.loopLog.emit({
      loop_id: 'L1_saas_qa_repair',
      workflow_id: 'wf-saas-qa-repair',
      project_id: input.project_id,
      env: input.env,
      ticket_id: input.ticket_id,
      run_id: input.run_id,
      attempt_id: input.attempt_id,
      step_id: 'step_independent_verify',
      phase: 'verify',
      graph_node_ids: [`finding:${input.finding_id}`],
      agent_id: 'validator-gate',
      model_profile_id: 'deterministic-l0',
      duration_ms: 5,
      tokens_in: 0,
      tokens_out: 0,
      cost_usd: 0,
      outcome: canClose ? 'completed' : 'blocked',
      verdict: verdict.verdict,
      failure_category: canClose ? null : 'evaluation_drift',
      failure_code: canClose ? null : 'missing_browser_evidence',
      retry_of: null,
      caused_by_log_id: null,
      artifact_refs: input.evidence_refs,
    })
  }

  return {
    can_close_finding: canClose,
    verdict,
    status: canClose ? 'passed' : 'blocked',
    reason,
  }
}

/**
 * Section 8.4 Case 2:
 * Persist-before-notify invariant: if verification passed, we MUST persist the run snapshot
 * BEFORE firing any success notification. If snapshot persistence fails, run transitions to `failed`,
 * retains pending snapshot state, and NEVER fires success notification!
 */
export async function finalizeRunWithSnapshotGate(input: {
  stateMachine: StateMachineEngine
  run_id: string
  actor_id: string
  persistSnapshot: () => Promise<void> | void
  notifySuccess: (runId: string) => Promise<void> | void
}): Promise<{ ok: boolean; snapshot_status: 'committed' | 'pending_write'; notified: boolean; error?: string }> {
  try {
    await input.persistSnapshot()
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    input.stateMachine.transitionRun(
      input.run_id,
      'failed',
      'snapshot_write_failed',
      input.actor_id,
    )
    return {
      ok: false,
      snapshot_status: 'pending_write',
      notified: false,
      error: message,
    }
  }

  input.stateMachine.transitionRun(
    input.run_id,
    'completed',
    'snapshot_committed_verified',
    input.actor_id,
  )
  await input.notifySuccess(input.run_id)
  return {
    ok: true,
    snapshot_status: 'committed',
    notified: true,
  }
}

// --- Section 8.4 Cases 4 & 5: Payment Webhook Dedup + Out-of-Order Guard + Clean Verification ---

export interface PaymentWebhookEvent {
  project_id: string
  env: TargetEnv
  provider: string
  event_id: string
  order_id: string
  user_id: string
  benefit_key: string
  period_key: string
  status: 'pending' | 'paid' | 'active' | 'past_due' | 'canceled'
  occurred_at: string
}

const STATUS_PRIORITY: Record<PaymentWebhookEvent['status'], number> = {
  pending: 1,
  paid: 2,
  active: 3,
  past_due: 4,
  canceled: 5,
}

export interface SubscriptionState {
  order_id: string
  user_id: string
  status: PaymentWebhookEvent['status']
  last_occurred_at: string
  entitlement_grants: number
  pro_active: boolean
}

export class PaymentWebhookReconciler {
  private readonly processedWebhookKeys = new Set<string>()
  private readonly grantedBenefitKeys = new Set<string>()
  private readonly subscriptions = new Map<string, SubscriptionState>()

  public processWebhook(evt: PaymentWebhookEvent): {
    webhook_deduplicated: boolean
    entitlement_granted: boolean
    ignored_stale_event: boolean
    state: SubscriptionState
  } {
    // Dedup domain 2: project_id + env + provider + event_id
    const webhookKey = `${evt.project_id}:${evt.env}:${evt.provider}:${evt.event_id}`
    const benefitKey = `${evt.project_id}:${evt.env}:${evt.order_id}:${evt.benefit_key}:${evt.period_key}`

    const existing = this.subscriptions.get(evt.order_id)
    if (this.processedWebhookKeys.has(webhookKey) && existing) {
      return {
        webhook_deduplicated: true,
        entitlement_granted: false,
        ignored_stale_event: false,
        state: { ...existing },
      }
    }
    this.processedWebhookKeys.add(webhookKey)

    // Out-of-order guard: compare provider occurred_at (never overwrite newer authoritative state with stale event)
    if (existing) {
      const existingTs = new Date(existing.last_occurred_at).getTime()
      const incomingTs = new Date(evt.occurred_at).getTime()
      if (
        incomingTs < existingTs ||
        (incomingTs === existingTs && STATUS_PRIORITY[evt.status] < STATUS_PRIORITY[existing.status])
      ) {
        return {
          webhook_deduplicated: false,
          entitlement_granted: false,
          ignored_stale_event: true,
          state: { ...existing },
        }
      }
    }

    let granted = false
    let grantsCount = existing?.entitlement_grants ?? 0
    if ((evt.status === 'paid' || evt.status === 'active') && !this.grantedBenefitKeys.has(benefitKey)) {
      this.grantedBenefitKeys.add(benefitKey)
      grantsCount += 1
      granted = true
    }

    const nextState: SubscriptionState = {
      order_id: evt.order_id,
      user_id: evt.user_id,
      status: evt.status,
      last_occurred_at: evt.occurred_at,
      entitlement_grants: grantsCount,
      pro_active: evt.status === 'active' || evt.status === 'paid',
    }
    this.subscriptions.set(evt.order_id, nextState)

    return {
      webhook_deduplicated: false,
      entitlement_granted: granted,
      ignored_stale_event: false,
      state: { ...nextState },
    }
  }

  public getState(orderId: string): SubscriptionState | null {
    const s = this.subscriptions.get(orderId)
    return s ? { ...s } : null
  }

  /**
   * Section 8.4 Case 5: Clean payment + valid entitlement produces zero findings and zero repair patches.
   */
  public verifyPaidJourney(input: {
    stateMachine: StateMachineEngine
    run_id: string
    project_id: string
    env: TargetEnv
    order_id: string
    expected_pro_active: boolean
    evidence_refs: string[]
  }): { verdict: Verdict; finding: FindingRecord | null; repair_patch_generated: boolean } {
    const state = this.subscriptions.get(input.order_id)
    const ok = Boolean(state && state.pro_active === input.expected_pro_active && state.entitlement_grants === 1)
    if (ok) {
      return { verdict: 'passed', finding: null, repair_patch_generated: false }
    }
    const { finding } = input.stateMachine.reportFinding({
      run_id: input.run_id,
      project_id: input.project_id,
      env: input.env,
      journey: 'paid-upgrade',
      category: 'billing',
      symptom: 'paid_but_not_activated',
      error_signature: `order_entitlement_mismatch:${input.order_id}`,
      severity: 'P1',
      expected: 'Pro entitlement active with exactly 1 grant',
      actual: state ? `status=${state.status}, grants=${state.entitlement_grants}` : 'order missing',
      evidence_refs: input.evidence_refs,
    })
    return { verdict: 'failed', finding, repair_patch_generated: false }
  }
}

export function classifyFailureToLoop(failureCategory: FailureCategory): LoopId {
  if (failureCategory === 'tool_or_cli_error') return 'L2_sdk_cli_qa_repair'
  if (failureCategory === 'product_defect') return 'L1_saas_qa_repair'
  return 'L4_meta_evolve'
}
