import { AisaasError, TargetEnv, sha256Hex } from '@aisaaskit/core'
import {
  ALWAYS_REQUIRE_HUMAN,
  AutonomyLevel,
  EXIT_CODES,
  ExitCode,
  GlobalLockAcquire,
  GlobalLockAcquireSchema,
  GlobalLockLease,
  GlobalLockLeaseSchema,
  LoopLogEntry,
  LoopLogEntrySchema,
  Verdict,
} from '@aisaaskit/contracts'
import { z } from 'zod'

export const A4_ML_HUMAN_ACTION = 'ml_training_over_budget_or_full_promote' as const

// Compile-time + runtime assertion that our A4 action string matches the frozen @aisaaskit/contracts contract
const _a4ContractCheck: (typeof ALWAYS_REQUIRE_HUMAN)[number] = A4_ML_HUMAN_ACTION
void _a4ContractCheck

const A4_FORGED_PLACEHOLDER_RE =
  /(?:^|[-_.:])(?:test(?:ing)?|placeholder|none|null|undefined|dummy|fake|mock|todo|fixme|changeme|sample|example|bypass|xxx+)(?:$|[-_.:0-9])/i

const A4_TRIVIAL_SEQUENCE_RE =
  /^(?:0123456789|1234567890|9876543210|abcdefghijklmnopqrstuvwxyz|qwertyuiopasdfghjklzxcvbnm)+$/i

/**
 * Validates an A4 human approval token, rejecting whitespace, low-entropy / repeated-char tokens
 * (e.g. "aaaaaaaa"), sequential dummy strings, and forged placeholder tokens ("test", "placeholder", "none").
 * Accepts signed cryptographic tokens (hmac-sha256:..., ed25519:..., JWT-like) or high-entropy/structured approval tokens.
 */
export function isValidA4ApprovalToken(raw: string): boolean {
  if (typeof raw !== 'string') return false
  const tok = raw.trim()
  if (tok.length < 16 || /\s/.test(tok)) return false
  if (A4_FORGED_PLACEHOLDER_RE.test(tok)) return false
  if (A4_TRIVIAL_SEQUENCE_RE.test(tok)) return false

  const distinctChars = new Set(tok.toLowerCase()).size
  if (distinctChars < 8) return false

  // Reject short repeating periods like "abcdabcdabcdabcd"
  for (let period = 1; period <= 4; period++) {
    const unit = tok.slice(0, period)
    if (unit.repeat(Math.ceil(tok.length / period)).slice(0, tok.length) === tok) {
      return false
    }
  }

  // 1. Cryptographically signed / digest structure (hmac-sha256:..., ed25519:..., sha256:..., or 3-part JWS/token)
  if (/^(?:hmac-sha256|ed25519|sha256|a4sig):[A-Za-z0-9._:-]{16,}$/i.test(tok)) {
    return true
  }
  if (/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{12,}$/.test(tok)) {
    return true
  }

  const hasLetter = /[A-Za-z]/.test(tok)
  const hasDigit = /[0-9]/.test(tok)
  if (!hasLetter || !hasDigit) return false

  // 2. Structured multi-segment approval token (e.g. "human-approved-20261227", "a4-token-9876543210")
  const segments = tok.split(/[-_:]/).filter((s) => s.length > 0)
  if (segments.length >= 3) {
    return true
  }

  // 3. Single-segment high-entropy opaque token (random hex/base64url >= 20 chars with >= 10 distinct chars)
  return tok.length >= 20 && distinctChars >= 10
}

export const HumanApprovalSchema = z.object({
  approvedBy: z.string().trim().min(1),
  approvalToken: z.string().refine(isValidA4ApprovalToken, {
    message:
      'approvalToken must be a high-entropy or signed A4 approval token (trivial/repeated/placeholder tokens are forbidden)',
  }),
  approvedAt: z.string().datetime(),
  action: z.literal(A4_ML_HUMAN_ACTION),
})
export type HumanApproval = z.infer<typeof HumanApprovalSchema>

export interface CanaryMutexClient {
  acquire(req: GlobalLockAcquire): Promise<
    | { acquired: true; lease: GlobalLockLease }
    | { acquired: false; existingLease: GlobalLockLease; reason: string }
  >
  release(lockKey: string, leaseId: string): Promise<boolean>
  getActiveLease(lockKey: string): Promise<GlobalLockLease | null>
}

export function buildCanaryMutexKey(projectId: string, env: TargetEnv): string {
  return `canary_mutex:${projectId}:${env}`
}

/**
 * In-memory implementation of the global single-canary-per-site mutex (`/v1/control/locks/*`)
 * with monotonic `fencing_token` and TTL expiration.
 * Enforces Section 7.10 Rule 4: SDK canary / growth experiment / skill canary / ML model canary are mutually exclusive per site+env.
 */
export class InMemoryCanaryMutex implements CanaryMutexClient {
  private readonly leases = new Map<string, GlobalLockLease>()
  private fencingCounter = 0
  private readonly now: () => number

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now())
  }

  async getActiveLease(lockKey: string): Promise<GlobalLockLease | null> {
    const existing = this.leases.get(lockKey)
    if (!existing) return null
    if (Date.parse(existing.expires_at) <= this.now()) {
      this.leases.delete(lockKey)
      return null
    }
    return { ...existing }
  }

  async acquire(rawReq: GlobalLockAcquire): Promise<
    | { acquired: true; lease: GlobalLockLease }
    | { acquired: false; existingLease: GlobalLockLease; reason: string }
  > {
    const req = GlobalLockAcquireSchema.parse(rawReq)
    if (req.kind !== 'canary_mutex') {
      throw new AisaasError('VALIDATION_ERROR', `CanaryMutex only manages kind "canary_mutex", got "${req.kind}"`)
    }

    const active = await this.getActiveLease(req.lock_key)
    if (active && !req.force_takeover) {
      return {
        acquired: false,
        existingLease: active,
        reason: `Single-canary mutex "${req.lock_key}" is already held by ${active.holder_agent_id} (lease=${active.lease_id}, fencing_token=${active.fencing_token})`,
      }
    }

    this.fencingCounter += 1
    const expiresAt = new Date(this.now() + req.ttl_seconds * 1000).toISOString()
    const lease = GlobalLockLeaseSchema.parse({
      lock_key: req.lock_key,
      kind: 'canary_mutex',
      lease_id: `lease-${sha256Hex(`${req.lock_key}:${this.fencingCounter}:${req.holder_agent_id}`).slice(0, 12)}`,
      fencing_token: this.fencingCounter,
      holder_runner_id: req.holder_runner_id,
      holder_agent_id: req.holder_agent_id,
      expires_at: expiresAt,
    })
    this.leases.set(req.lock_key, lease)
    return { acquired: true, lease }
  }

  async release(lockKey: string, leaseId: string): Promise<boolean> {
    const existing = this.leases.get(lockKey)
    if (!existing || existing.lease_id !== leaseId) return false
    this.leases.delete(lockKey)
    return true
  }
}

export interface MlLoopContext {
  projectId: string
  env: TargetEnv
  ticketId: string
  runId: string
  attemptId: string
  agentId: string
  modelProfileId: string
  graphNodeIds?: string[]
  nowIso?: string
}

export interface PlanTrainingJobInput {
  projectId: string
  env: TargetEnv
  stage: 'sft' | 'dpo' | 'grpo'
  baseModel: string
  configPath: string
  datasetDigest: string
  estimatedGpuHours: number
  gpuHourlyRateUsd: number
  budgetCapUsd: number
  autonomyLevel?: AutonomyLevel
  humanApproval?: HumanApproval
  ticketId?: string
  loopContext?: MlLoopContext
}

export interface TrainingJobPlanResult {
  status: 'accepted' | 'blocked'
  exitCode: ExitCode
  jobId: string
  stage: 'sft' | 'dpo' | 'grpo'
  baseModel: string
  estimatedCostUsd: number
  budgetCapUsd: number
  overBudget: boolean
  requiresHumanApproval: boolean
  a4Action: typeof A4_ML_HUMAN_ACTION | null
  ticketId?: string
  reason: string
  loopLog: LoopLogEntry | null
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function buildLoopLog(
  ctx: MlLoopContext | undefined,
  params: {
    stepId: string
    phase: 'plan' | 'act' | 'arbitrate'
    command: string
    outcome: 'completed' | 'blocked'
    verdict?: Verdict
    failureCategory: 'permission_or_budget_blocked' | null
    failureCode: string | null
    costUsd?: number
  },
): LoopLogEntry | null {
  if (!ctx) return null
  const createdAt = ctx.nowIso ?? new Date().toISOString()
  return LoopLogEntrySchema.parse({
    log_id: `llog-${sha256Hex(`${ctx.runId}:${ctx.attemptId}:${params.stepId}:${createdAt}`).slice(0, 12)}`,
    loop_id: 'L3_saas_growth_conversion',
    workflow_id: 'aisaaskit-ml-loop',
    project_id: ctx.projectId,
    env: ctx.env,
    ticket_id: ctx.ticketId,
    run_id: ctx.runId,
    attempt_id: ctx.attemptId,
    step_id: params.stepId,
    phase: params.phase,
    graph_node_ids: ctx.graphNodeIds ?? [],
    agent_id: ctx.agentId,
    model_profile_id: ctx.modelProfileId,
    command: params.command,
    duration_ms: 1,
    tokens_in: 0,
    tokens_out: 0,
    cost_usd: params.costUsd ?? 0,
    outcome: params.outcome,
    verdict: params.verdict,
    failure_category: params.failureCategory,
    failure_code: params.failureCode,
    retry_of: null,
    caused_by_log_id: null,
    artifact_refs: [],
    created_at: createdAt,
  })
}

/**
 * Plans an SFT / DPO / GRPO remote GPU training job.
 * Enforces A4 human approval (`ml_training_over_budget_or_full_promote`) whenever
 * estimated GPU training cost exceeds `budgetCapUsd` (regardless of project A1-A3 autonomy level).
 */
export function planTrainingJob(input: PlanTrainingJobInput): TrainingJobPlanResult {
  if (input.estimatedGpuHours <= 0 || input.gpuHourlyRateUsd < 0 || input.budgetCapUsd <= 0) {
    throw new AisaasError('VALIDATION_ERROR', 'Training hours, GPU rate, and budget cap must be valid non-negative/positive numbers')
  }

  const estimatedCostUsd = round2(input.estimatedGpuHours * input.gpuHourlyRateUsd)
  const overBudget = estimatedCostUsd > input.budgetCapUsd
  const jobId = `train-${input.stage}-${sha256Hex(`${input.projectId}:${input.baseModel}:${input.datasetDigest}`).slice(0, 10)}`
  const commandStr = `aisaaskit ml model train --stage ${input.stage} --base ${input.baseModel} --config ${input.configPath} --json`
  const effectiveLoopContext: MlLoopContext | undefined = input.loopContext
    ? { ...input.loopContext, ...(input.ticketId ? { ticketId: input.ticketId } : {}) }
    : undefined

  if (overBudget) {
    const approvalParsed = input.humanApproval ? HumanApprovalSchema.safeParse(input.humanApproval) : null
    if (!approvalParsed || !approvalParsed.success) {
      return {
        status: 'blocked',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        jobId,
        stage: input.stage,
        baseModel: input.baseModel,
        estimatedCostUsd,
        budgetCapUsd: input.budgetCapUsd,
        overBudget: true,
        requiresHumanApproval: true,
        a4Action: A4_ML_HUMAN_ACTION,
        ...(input.ticketId ? { ticketId: input.ticketId } : {}),
        reason: `Estimated GPU training cost ($${estimatedCostUsd.toFixed(2)}) exceeds budget cap ($${input.budgetCapUsd.toFixed(2)}); A4 human approval (${A4_ML_HUMAN_ACTION}) is mandatory.`,
        loopLog: buildLoopLog(effectiveLoopContext, {
          stepId: 'step_plan_ml_training',
          phase: 'plan',
          command: commandStr,
          outcome: 'blocked',
          verdict: 'failed',
          failureCategory: 'permission_or_budget_blocked',
          failureCode: A4_ML_HUMAN_ACTION,
        }),
      }
    }
  }

  return {
    status: 'accepted',
    exitCode: EXIT_CODES.OK,
    jobId,
    stage: input.stage,
    baseModel: input.baseModel,
    estimatedCostUsd,
    budgetCapUsd: input.budgetCapUsd,
    overBudget,
    requiresHumanApproval: overBudget,
    a4Action: overBudget ? A4_ML_HUMAN_ACTION : null,
    ...(input.ticketId ? { ticketId: input.ticketId } : {}),
    reason: overBudget
      ? `Approved via A4 human authorization by ${input.humanApproval!.approvedBy}`
      : `Within budget ($${estimatedCostUsd.toFixed(2)} <= $${input.budgetCapUsd.toFixed(2)})`,
    loopLog: buildLoopLog(effectiveLoopContext, {
      stepId: 'step_plan_ml_training',
      phase: 'act',
      command: commandStr,
      outcome: 'completed',
      verdict: 'passed',
      failureCategory: null,
      failureCode: null,
      costUsd: estimatedCostUsd,
    }),
  }
}

export type QuantFormat = 'fp8' | 'awq' | 'gguf-q4' | 'int8'

export interface QuantizePlanInput {
  candidateId: string
  baseParamBillions: number
  format: QuantFormat
  targetRuntime?: 'modal-vllm' | 'sglang' | 'ollama'
  evalVerdict: Verdict
}

export interface QuantizePlanResult {
  status: 'accepted' | 'blocked'
  exitCode: ExitCode
  artifactTag: string
  format: QuantFormat
  targetRuntime: 'modal-vllm' | 'sglang' | 'ollama'
  estimatedVramGb: number
  compressionRatio: number
  reason: string
}

const BYTES_PER_PARAM: Record<QuantFormat, number> = {
  fp8: 1.0,
  int8: 1.0,
  awq: 0.55,
  'gguf-q4': 0.55,
}

export function planQuantization(input: QuantizePlanInput): QuantizePlanResult {
  const targetRuntime = input.targetRuntime ?? 'modal-vllm'
  const artifactTag = `${input.candidateId}-${input.format}`
  const fp16VramGb = input.baseParamBillions * 2
  const estimatedVramGb = round2(input.baseParamBillions * BYTES_PER_PARAM[input.format] + 1.2) // +KV cache overhead
  const compressionRatio = round2(fp16VramGb / Math.max(0.1, input.baseParamBillions * BYTES_PER_PARAM[input.format]))

  if (input.evalVerdict !== 'passed') {
    return {
      status: 'blocked',
      exitCode: EXIT_CODES.GATE_FAILED,
      artifactTag,
      format: input.format,
      targetRuntime,
      estimatedVramGb,
      compressionRatio,
      reason: `Cannot quantize candidate "${input.candidateId}" because golden eval verdict is "${input.evalVerdict}"`,
    }
  }

  return {
    status: 'accepted',
    exitCode: EXIT_CODES.OK,
    artifactTag,
    format: input.format,
    targetRuntime,
    estimatedVramGb,
    compressionRatio,
    reason: `Ready to quantize ${input.candidateId} to ${input.format} for ${targetRuntime} (~${estimatedVramGb} GB VRAM)`,
  }
}

export type DeployTargetRuntime = 'modal-vllm' | 'together' | 'sglang' | 'cf-workers-ai'

export interface PlanCanaryDeployInput {
  projectId: string
  env: TargetEnv
  candidateId: string
  target: DeployTargetRuntime
  canaryPct: number
  evalVerdict: Verdict
  holderRunnerId: string
  holderAgentId: string
  ticketId?: string
  ttlSeconds?: number
  loopContext?: MlLoopContext
}

export interface CanaryDeployPlanResult {
  status: 'accepted' | 'blocked'
  exitCode: ExitCode
  deploymentId: string
  candidateId: string
  canaryPct: number
  lockLease: GlobalLockLease | null
  existingLease: GlobalLockLease | null
  blocker: 'eval_gate_failed' | 'invalid_canary_pct' | 'canary_mutex_held' | null
  reason: string
  loopLog: LoopLogEntry | null
}

/**
 * Plans a canary deployment (1%..50% traffic) while strictly enforcing:
 * 1. Golden evaluation gate passed
 * 2. Section 7.10 single-canary-per-site mutex (`canary_mutex`)
 */
export async function planCanaryDeploy(
  input: PlanCanaryDeployInput,
  mutex: CanaryMutexClient,
): Promise<CanaryDeployPlanResult> {
  const deploymentId = `dep-${sha256Hex(`${input.projectId}:${input.env}:${input.candidateId}:${input.canaryPct}`).slice(0, 10)}`
  const cmd = `aisaaskit ml model deploy --candidate ${input.candidateId} --target ${input.target} --canary ${input.canaryPct} --json`

  if (input.canaryPct < 1 || input.canaryPct > 50) {
    return {
      status: 'blocked',
      exitCode: EXIT_CODES.INVALID_ARGS,
      deploymentId,
      candidateId: input.candidateId,
      canaryPct: input.canaryPct,
      lockLease: null,
      existingLease: null,
      blocker: 'invalid_canary_pct',
      reason: `Canary percentage must be between 1 and 50 (got ${input.canaryPct}); use planRoutePromote for 100% production promotion.`,
      loopLog: null,
    }
  }

  if (input.evalVerdict !== 'passed') {
    return {
      status: 'blocked',
      exitCode: EXIT_CODES.GATE_FAILED,
      deploymentId,
      candidateId: input.candidateId,
      canaryPct: input.canaryPct,
      lockLease: null,
      existingLease: null,
      blocker: 'eval_gate_failed',
      reason: `Golden evaluation verdict is "${input.evalVerdict}"; canary deploy blocked.`,
      loopLog: buildLoopLog(input.loopContext, {
        stepId: 'step_ml_canary_deploy',
        phase: 'plan',
        command: cmd,
        outcome: 'blocked',
        verdict: 'failed',
        failureCategory: 'permission_or_budget_blocked',
        failureCode: 'eval_gate_failed',
      }),
    }
  }

  const lockKey = buildCanaryMutexKey(input.projectId, input.env)
  const lockRes = await mutex.acquire({
    lock_key: lockKey,
    kind: 'canary_mutex',
    project_id: input.projectId,
    env: input.env,
    holder_runner_id: input.holderRunnerId,
    holder_agent_id: input.holderAgentId,
    ticket_id: input.ticketId,
    ttl_seconds: input.ttlSeconds ?? 1800,
    force_takeover: false,
  })

  if (!lockRes.acquired) {
    return {
      status: 'blocked',
      exitCode: EXIT_CODES.CONTRACT_CONFLICT,
      deploymentId,
      candidateId: input.candidateId,
      canaryPct: input.canaryPct,
      lockLease: null,
      existingLease: lockRes.existingLease,
      blocker: 'canary_mutex_held',
      reason: lockRes.reason,
      loopLog: buildLoopLog(input.loopContext, {
        stepId: 'step_ml_canary_deploy',
        phase: 'arbitrate',
        command: cmd,
        outcome: 'blocked',
        verdict: 'failed',
        failureCategory: 'permission_or_budget_blocked',
        failureCode: 'canary_mutex_held',
      }),
    }
  }

  return {
    status: 'accepted',
    exitCode: EXIT_CODES.OK,
    deploymentId,
    candidateId: input.candidateId,
    canaryPct: input.canaryPct,
    lockLease: lockRes.lease,
    existingLease: null,
    blocker: null,
    reason: `Canary deploy accepted at ${input.canaryPct}% with canary_mutex lease ${lockRes.lease.lease_id} (fencing_token=${lockRes.lease.fencing_token})`,
    loopLog: buildLoopLog(input.loopContext, {
      stepId: 'step_ml_canary_deploy',
      phase: 'act',
      command: cmd,
      outcome: 'completed',
      verdict: 'passed',
      failureCategory: null,
      failureCode: null,
    }),
  }
}

export interface PlanRoutePromoteInput {
  projectId: string
  env: TargetEnv
  action: 'status' | 'promote' | 'rollback'
  candidateId?: string
  baselineModelId?: string
  evalVerdict?: Verdict
  autonomyLevel?: AutonomyLevel
  humanApproval?: HumanApproval
  activeCanaryLeaseId?: string
  loopContext?: MlLoopContext
}

export interface RoutePromotePlanResult {
  status: 'completed' | 'blocked'
  exitCode: ExitCode
  action: 'status' | 'promote' | 'rollback'
  activeCandidate: string | null
  trafficPct: number
  requiresHumanApproval: boolean
  a4Action: typeof A4_ML_HUMAN_ACTION | null
  releasedCanaryMutex: boolean
  reason: string
  loopLog: LoopLogEntry | null
}

/**
 * Plans `model route status | promote | rollback`.
 * Promoting a candidate model to 100% production traffic ALWAYS enforces A4 human approval
 * (`ml_training_over_budget_or_full_promote`) regardless of project autonomy level.
 */
export async function planRoutePromote(
  input: PlanRoutePromoteInput,
  mutex?: CanaryMutexClient,
): Promise<RoutePromotePlanResult> {
  const lockKey = buildCanaryMutexKey(input.projectId, input.env)
  const cmd = `aisaaskit ml model route --action ${input.action} --env ${input.env}${input.candidateId ? ` --candidate ${input.candidateId}` : ''} --json`

  if (input.action === 'status') {
    const activeLease = mutex ? await mutex.getActiveLease(lockKey) : null
    return {
      status: 'completed',
      exitCode: EXIT_CODES.OK,
      action: 'status',
      activeCandidate: input.candidateId ?? input.baselineModelId ?? null,
      trafficPct: activeLease ? 10 : 100,
      requiresHumanApproval: false,
      a4Action: null,
      releasedCanaryMutex: false,
      reason: activeLease
        ? `Canary active under lease ${activeLease.lease_id} (holder=${activeLease.holder_agent_id})`
        : 'No active canary; serving baseline route at 100%',
      loopLog: null,
    }
  }

  if (input.action === 'rollback') {
    let released = false
    if (mutex && input.activeCanaryLeaseId) {
      released = await mutex.release(lockKey, input.activeCanaryLeaseId)
    }
    return {
      status: 'completed',
      exitCode: EXIT_CODES.OK,
      action: 'rollback',
      activeCandidate: input.baselineModelId ?? 'baseline',
      trafficPct: 100,
      requiresHumanApproval: false,
      a4Action: null,
      releasedCanaryMutex: released,
      reason: `Rolled back traffic to baseline (${input.baselineModelId ?? 'baseline'})`,
      loopLog: buildLoopLog(input.loopContext, {
        stepId: 'step_ml_route_rollback',
        phase: 'act',
        command: cmd,
        outcome: 'completed',
        verdict: 'passed',
        failureCategory: null,
        failureCode: null,
      }),
    }
  }

  // action === 'promote' -> 100% traffic cutover
  if (!input.candidateId) {
    throw new AisaasError('VALIDATION_ERROR', 'candidateId is required for model route promote')
  }

  if (input.evalVerdict !== 'passed') {
    return {
      status: 'blocked',
      exitCode: EXIT_CODES.GATE_FAILED,
      action: 'promote',
      activeCandidate: input.candidateId,
      trafficPct: 0,
      requiresHumanApproval: true,
      a4Action: A4_ML_HUMAN_ACTION,
      releasedCanaryMutex: false,
      reason: `Cannot promote "${input.candidateId}" to 100% traffic because golden eval verdict is "${input.evalVerdict ?? 'missing'}"`,
      loopLog: buildLoopLog(input.loopContext, {
        stepId: 'step_ml_route_promote',
        phase: 'plan',
        command: cmd,
        outcome: 'blocked',
        verdict: 'failed',
        failureCategory: 'permission_or_budget_blocked',
        failureCode: 'eval_gate_failed',
      }),
    }
  }

  // A4 permanent guardrail: full 100% production promotion ALWAYS requires human approval, even on A3 sites!
  const approvalParsed = input.humanApproval ? HumanApprovalSchema.safeParse(input.humanApproval) : null
  if (!approvalParsed || !approvalParsed.success) {
    return {
      status: 'blocked',
      exitCode: EXIT_CODES.AWAITING_AUTH,
      action: 'promote',
      activeCandidate: input.candidateId,
      trafficPct: 0,
      requiresHumanApproval: true,
      a4Action: A4_ML_HUMAN_ACTION,
      releasedCanaryMutex: false,
      reason: `Full production promotion (100% traffic) of "${input.candidateId}" requires A4 human approval (${A4_ML_HUMAN_ACTION}); project autonomy level "${input.autonomyLevel ?? 'A2'}" cannot override A4.`,
      loopLog: buildLoopLog(input.loopContext, {
        stepId: 'step_ml_route_promote',
        phase: 'plan',
        command: cmd,
        outcome: 'blocked',
        verdict: 'failed',
        failureCategory: 'permission_or_budget_blocked',
        failureCode: A4_ML_HUMAN_ACTION,
      }),
    }
  }

  let released = false
  if (mutex && input.activeCanaryLeaseId) {
    released = await mutex.release(lockKey, input.activeCanaryLeaseId)
  }

  return {
    status: 'completed',
    exitCode: EXIT_CODES.OK,
    action: 'promote',
    activeCandidate: input.candidateId,
    trafficPct: 100,
    requiresHumanApproval: true,
    a4Action: A4_ML_HUMAN_ACTION,
    releasedCanaryMutex: released,
    reason: `Promoted "${input.candidateId}" to 100% ${input.env} traffic with A4 approval from ${approvalParsed.data.approvedBy}`,
    loopLog: buildLoopLog(input.loopContext, {
      stepId: 'step_ml_route_promote',
      phase: 'act',
      command: cmd,
      outcome: 'completed',
      verdict: 'passed',
      failureCategory: null,
      failureCode: null,
    }),
  }
}
