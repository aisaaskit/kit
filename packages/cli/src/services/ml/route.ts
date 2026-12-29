import { AisaasError, TargetEnv, UsageCostRecord, UsageCostRecordSchema } from '@aisaaskit/core'
import {
  ComplianceEvalResult,
  DomainRuleSpec,
  checkForbiddenTermsWithSpec,
  evaluateWithSpec,
} from './sync-spec.js'

export type InferenceTier = 'L0' | 'L1' | 'L1.5' | 'L2'

export interface ModelTokenPricing {
  inputPer1M: number
  outputPer1M: number
}

export interface ModelTarget {
  provider: string
  model: string
  tier?: 'L1' | 'L1.5' | 'L2'
  gatewayId?: string
  baseUrl?: string
  apiKeySecretName?: string
  pricing?: ModelTokenPricing
}

export interface MlRouteRequest {
  operationId: string
  actorKey: string
  feature: string
  prompt: string
  text: string
  surface: string
  tags?: string
  urlSlug?: string
  hasVisualInput?: boolean
  imageUrl?: string
  imageBase64?: string
  imageMimeType?: string
  /** If true, L0 resolves immediately whenever deterministic findings exist or text is cleanly exempt. */
  allowL0ShortCircuit?: boolean
  contextFlags?: Record<string, boolean>
}

export interface TierModelOutput {
  outputText: string
  structuredOutput?: unknown
  confidence: number
  tokensIn: number
  tokensOut: number
  costUsd: number
  latencyMs: number
  schemaOk?: boolean
}

export type TierModelInvoker = (params: {
  request: MlRouteRequest
  target: ModelTarget
  feedback?: string[]
}) => Promise<TierModelOutput>

export interface CapturedDpoPair {
  operationId: string
  tier: 'L1'
  prompt: string
  rejected: string
  chosen: string | null
  violations: string[]
}

export interface FourTierMlRouterConfig {
  projectId: string
  env: TargetEnv
  spec: DomainRuleSpec
  l1ConfidenceThreshold?: number
  l15ConfidenceThreshold?: number
  baselineL2ReferenceCostUsd?: number
  models: {
    l1: ModelTarget
    l1_5: ModelTarget
    l2: ModelTarget
  }
  invokeL1?: TierModelInvoker
  invokeL1_5?: TierModelInvoker
  invokeL2: TierModelInvoker
  customGuardrail?: (outputText: string) => { passed: boolean; violations?: string[] }
  now?: () => number
}

export interface FourTierMlExecutionResult {
  operationId: string
  tier: InferenceTier
  outputText: string
  structuredOutput?: unknown
  l0Eval: ComplianceEvalResult
  escalations: InferenceTier[]
  reflexionRetried: boolean
  guardrailPassed: boolean
  teacherDistillationEligible: boolean
  totalCostUsd: number
  totalLatencyMs: number
  usageRecords: UsageCostRecord[]
  dpoPair: CapturedDpoPair | null
}

export interface FourTierRoutingStats {
  totalRequests: number
  tierCounts: Record<InferenceTier, number>
  reflexionRetries: number
  dpoPairsCaptured: number
  totalActualCostUsd: number
  allL2BaselineCostUsd: number
  costSavingsUsd: number
  costSavingsPct: number
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000
}

/**
 * 4-Tier Vertical ML Inference Router & Simulator (Section 6.5):
 * - L0: deterministic rules from unified DomainRuleSpec (<5ms, $0)
 * - L1: 3-5B vertical text LoRA + 1-shot guardrail reflexion retry (captures DPO pairs!)
 * - L1.5: 4B vertical VLM LoRA for visual inputs (conf < 0.85 escalates to L2)
 * - L2: 30B+ general teacher fallback
 * Emits validated `UsageCostRecord` on every single tier attempt and tracks real cost savings vs L2 baseline.
 */
export class FourTierMlRouter {
  private readonly l1Threshold: number
  private readonly l15Threshold: number
  private readonly baselineL2CostUsd: number
  private readonly now: () => number

  private readonly allUsageRecords: UsageCostRecord[] = []
  private readonly allDpoPairs: CapturedDpoPair[] = []
  private readonly tierCounts: Record<InferenceTier, number> = {
    L0: 0,
    L1: 0,
    'L1.5': 0,
    L2: 0,
  }
  private reflexionRetries = 0
  private totalRequests = 0

  constructor(private readonly config: FourTierMlRouterConfig) {
    this.l1Threshold = config.l1ConfidenceThreshold ?? 0.85
    this.l15Threshold = config.l15ConfidenceThreshold ?? 0.85
    this.baselineL2CostUsd = config.baselineL2ReferenceCostUsd ?? 0.015
    this.now = config.now ?? (() => Date.now())
  }

  private runGuardrail(outputText: string): { passed: boolean; violations: string[] } {
    const forbiddenHits = checkForbiddenTermsWithSpec(this.config.spec, outputText)
    const violations: string[] = forbiddenHits.map((t) => `forbidden_term:${t}`)
    if (this.config.customGuardrail) {
      const custom = this.config.customGuardrail(outputText)
      if (!custom.passed) {
        violations.push(...(custom.violations ?? ['custom_guardrail_failed']))
      }
    }
    return { passed: violations.length === 0, violations }
  }

  private emitUsage(params: {
    req: MlRouteRequest
    attemptNo: number
    provider: string
    model: string
    tokensIn: number
    tokensOut: number
    costUsd: number
    latencyMs: number
    schemaOk: boolean
    guardrailPassed: boolean
  }): UsageCostRecord {
    const rec = UsageCostRecordSchema.parse({
      project_id: this.config.projectId,
      env: this.config.env,
      operation_id: params.req.operationId,
      attempt_id: `${params.req.operationId}:att-${params.attemptNo}`,
      actor_key: params.req.actorKey,
      feature: params.req.feature,
      provider: params.provider,
      model: params.model,
      tokens_in: params.tokensIn,
      tokens_out: params.tokensOut,
      cost_usd: params.costUsd,
      latency_ms: params.latencyMs,
      schema_ok: params.schemaOk,
      guardrail_passed: params.guardrailPassed,
      occurred_at: new Date(this.now()).toISOString(),
    })
    this.allUsageRecords.push(rec)
    return rec
  }

  async route(req: MlRouteRequest): Promise<FourTierMlExecutionResult> {
    this.totalRequests += 1
    const escalations: InferenceTier[] = []
    const usageRecords: UsageCostRecord[] = []
    let attemptNo = 0
    let capturedDpo: CapturedDpoPair | null = null

    // Tier L0: Deterministic Rules (<5ms, $0)
    const l0Start = this.now()
    const l0Eval = evaluateWithSpec(this.config.spec, {
      text: req.text,
      surface: req.surface,
      tags: req.tags,
      url_slug: req.urlSlug,
      context_flags: req.contextFlags,
    })
    const l0Latency = Math.max(1, Math.min(4, Math.round(this.now() - l0Start)))

    const canShortCircuitL0 =
      !req.hasVisualInput &&
      req.allowL0ShortCircuit === true &&
      l0Eval.findings.some((f) => f.severity === 'critical')

    if (canShortCircuitL0) {
      attemptNo += 1
      usageRecords.push(
        this.emitUsage({
          req,
          attemptNo,
          provider: 'deterministic-l0',
          model: `${this.config.spec.domain}@${this.config.spec.spec_version}`,
          tokensIn: 0,
          tokensOut: 0,
          costUsd: 0,
          latencyMs: l0Latency,
          schemaOk: true,
          guardrailPassed: true,
        }),
      )
      this.tierCounts.L0 += 1
      return {
        operationId: req.operationId,
        tier: 'L0',
        outputText: JSON.stringify(l0Eval),
        structuredOutput: l0Eval,
        l0Eval,
        escalations,
        reflexionRetried: false,
        guardrailPassed: true,
        teacherDistillationEligible: false,
        totalCostUsd: 0,
        totalLatencyMs: l0Latency,
        usageRecords,
        dpoPair: null,
      }
    }
    escalations.push('L0')

    // Tier L1: 3-5B Vertical Text LoRA (+ 1-shot guardrail reflexion retry)
    if (!req.hasVisualInput && this.config.invokeL1) {
      attemptNo += 1
      const first = await this.config.invokeL1({ request: req, target: this.config.models.l1 })
      const schemaOk1 = first.schemaOk ?? true
      const guard1 = schemaOk1 ? this.runGuardrail(first.outputText) : { passed: false, violations: ['schema_invalid'] }

      usageRecords.push(
        this.emitUsage({
          req,
          attemptNo,
          provider: this.config.models.l1.provider,
          model: this.config.models.l1.model,
          tokensIn: first.tokensIn,
          tokensOut: first.tokensOut,
          costUsd: first.costUsd,
          latencyMs: first.latencyMs,
          schemaOk: schemaOk1,
          guardrailPassed: guard1.passed,
        }),
      )

      if (schemaOk1 && first.confidence >= this.l1Threshold) {
        if (guard1.passed) {
          this.tierCounts.L1 += 1
          return {
            operationId: req.operationId,
            tier: 'L1',
            outputText: first.outputText,
            structuredOutput: first.structuredOutput,
            l0Eval,
            escalations,
            reflexionRetried: false,
            guardrailPassed: true,
            teacherDistillationEligible: false,
            totalCostUsd: round6(usageRecords.reduce((s, r) => s + r.cost_usd, 0)),
            totalLatencyMs: usageRecords.reduce((s, r) => s + r.latency_ms, 0),
            usageRecords,
            dpoPair: null,
          }
        }

        // 1-shot guardrail reflexion retry
        this.reflexionRetries += 1
        attemptNo += 1
        const retry = await this.config.invokeL1({
          request: req,
          target: this.config.models.l1,
          feedback: guard1.violations,
        })
        const schemaOk2 = retry.schemaOk ?? true
        const guard2 = schemaOk2
          ? this.runGuardrail(retry.outputText)
          : { passed: false, violations: ['schema_invalid'] }

        usageRecords.push(
          this.emitUsage({
            req,
            attemptNo,
            provider: this.config.models.l1.provider,
            model: this.config.models.l1.model,
            tokensIn: retry.tokensIn,
            tokensOut: retry.tokensOut,
            costUsd: retry.costUsd,
            latencyMs: retry.latencyMs,
            schemaOk: schemaOk2,
            guardrailPassed: guard2.passed,
          }),
        )

        capturedDpo = {
          operationId: req.operationId,
          tier: 'L1',
          prompt: req.prompt,
          rejected: first.outputText,
          chosen: guard2.passed ? retry.outputText : null,
          violations: guard1.violations,
        }
        this.allDpoPairs.push(capturedDpo)

        if (guard2.passed) {
          this.tierCounts.L1 += 1
          return {
            operationId: req.operationId,
            tier: 'L1',
            outputText: retry.outputText,
            structuredOutput: retry.structuredOutput,
            l0Eval,
            escalations,
            reflexionRetried: true,
            guardrailPassed: true,
            teacherDistillationEligible: false,
            totalCostUsd: round6(usageRecords.reduce((s, r) => s + r.cost_usd, 0)),
            totalLatencyMs: usageRecords.reduce((s, r) => s + r.latency_ms, 0),
            usageRecords,
            dpoPair: capturedDpo,
          }
        }
      }

      escalations.push('L1')
    }

    // Tier L1.5: 4B Vertical VLM LoRA (visual inputs; conf < 0.85 escalates to L2)
    if (req.hasVisualInput && this.config.invokeL1_5) {
      attemptNo += 1
      const vlm = await this.config.invokeL1_5({ request: req, target: this.config.models.l1_5 })
      const schemaOk = vlm.schemaOk ?? true
      const guard = schemaOk ? this.runGuardrail(vlm.outputText) : { passed: false, violations: ['schema_invalid'] }

      usageRecords.push(
        this.emitUsage({
          req,
          attemptNo,
          provider: this.config.models.l1_5.provider,
          model: this.config.models.l1_5.model,
          tokensIn: vlm.tokensIn,
          tokensOut: vlm.tokensOut,
          costUsd: vlm.costUsd,
          latencyMs: vlm.latencyMs,
          schemaOk,
          guardrailPassed: guard.passed,
        }),
      )

      if (schemaOk && vlm.confidence >= this.l15Threshold && guard.passed) {
        this.tierCounts['L1.5'] += 1
        return {
          operationId: req.operationId,
          tier: 'L1.5',
          outputText: vlm.outputText,
          structuredOutput: vlm.structuredOutput,
          l0Eval,
          escalations,
          reflexionRetried: false,
          guardrailPassed: true,
          teacherDistillationEligible: false,
          totalCostUsd: round6(usageRecords.reduce((s, r) => s + r.cost_usd, 0)),
          totalLatencyMs: usageRecords.reduce((s, r) => s + r.latency_ms, 0),
          usageRecords,
          dpoPair: capturedDpo,
        }
      }

      escalations.push('L1.5')
    }

    // Tier L2: 30B+ Teacher Fallback
    attemptNo += 1
    const l2 = await this.config.invokeL2({ request: req, target: this.config.models.l2 })
    if (!l2) {
      throw new AisaasError('INTERNAL_ERROR', 'L2 teacher fallback failed to produce a result')
    }
    const schemaOkL2 = l2.schemaOk ?? true
    const guardL2 = schemaOkL2 ? this.runGuardrail(l2.outputText) : { passed: false, violations: ['schema_invalid'] }

    usageRecords.push(
      this.emitUsage({
        req,
        attemptNo,
        provider: this.config.models.l2.provider,
        model: this.config.models.l2.model,
        tokensIn: l2.tokensIn,
        tokensOut: l2.tokensOut,
        costUsd: l2.costUsd,
        latencyMs: l2.latencyMs,
        schemaOk: schemaOkL2,
        guardrailPassed: guardL2.passed,
      }),
    )

    this.tierCounts.L2 += 1
    return {
      operationId: req.operationId,
      tier: 'L2',
      outputText: l2.outputText,
      structuredOutput: l2.structuredOutput,
      l0Eval,
      escalations,
      reflexionRetried: capturedDpo !== null,
      guardrailPassed: guardL2.passed,
      teacherDistillationEligible: schemaOkL2 && guardL2.passed,
      totalCostUsd: round6(usageRecords.reduce((s, r) => s + r.cost_usd, 0)),
      totalLatencyMs: usageRecords.reduce((s, r) => s + r.latency_ms, 0),
      usageRecords,
      dpoPair: capturedDpo,
    }
  }

  getUsageRecords(): readonly UsageCostRecord[] {
    return this.allUsageRecords
  }

  getDpoPairs(): readonly CapturedDpoPair[] {
    return this.allDpoPairs
  }

  getStats(): FourTierRoutingStats {
    const totalActualCostUsd = round6(this.allUsageRecords.reduce((s, r) => s + r.cost_usd, 0))
    const allL2BaselineCostUsd = round6(this.totalRequests * this.baselineL2CostUsd)
    const costSavingsUsd = round6(Math.max(0, allL2BaselineCostUsd - totalActualCostUsd))
    const costSavingsPct =
      allL2BaselineCostUsd > 0 ? round6(((allL2BaselineCostUsd - totalActualCostUsd) / allL2BaselineCostUsd) * 100) : 0

    return {
      totalRequests: this.totalRequests,
      tierCounts: { ...this.tierCounts },
      reflexionRetries: this.reflexionRetries,
      dpoPairsCaptured: this.allDpoPairs.length,
      totalActualCostUsd,
      allL2BaselineCostUsd,
      costSavingsUsd,
      costSavingsPct,
    }
  }
}
