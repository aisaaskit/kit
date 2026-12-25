import { Verdict } from '@aisaaskit/core'
import { z } from 'zod'
import { DomainRuleSpec, checkForbiddenTermsWithSpec } from './sync-spec.js'

export const BboxNormSchema = z
  .tuple([
    z.number().int().min(0).max(1000),
    z.number().int().min(0).max(1000),
    z.number().int().min(0).max(1000),
    z.number().int().min(0).max(1000),
  ])
  .refine(([x1, y1, x2, y2]) => x1 <= x2 && y1 <= y2, {
    message: 'bbox_norm must satisfy x1 <= x2 and y1 <= y2 within [0..1000]',
  })
export type BboxNorm = z.infer<typeof BboxNormSchema>

export const ViolationPredictionSchema = z.object({
  category: z.string().min(1),
  citation_code: z.string().min(1),
  matched_text: z.string().optional(),
  safe_rewrite: z.string().optional(),
  bbox_norm: BboxNormSchema.optional(),
})
export type ViolationPrediction = z.infer<typeof ViolationPredictionSchema>

export const ClaimAuditOutputSchema = z.object({
  is_compliant: z.boolean(),
  violations: z.array(ViolationPredictionSchema),
})
export type ClaimAuditOutput = z.infer<typeof ClaimAuditOutputSchema>

export interface VerifierRewardBreakdown {
  total: number
  r_format: number
  r_claim_f1: number
  r_bbox_iou: number
  r_citation: number
  penalty_hallucinated_citation: number
  penalty_forbidden_term: number
  penalty_loop: number
  penalty_false_alarm: number
  hallucinated_citations: string[]
  forbidden_term_hits: string[]
  parse_error: string | null
}

const THINK_RE = /<think>([\s\S]*?)<\/think>/i
const JSON_FENCE_RE = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/

/**
 * Exact Intersection-over-Union over normalized [0..1000] bounding boxes [x1, y1, x2, y2].
 */
export function computeBboxIoU(boxA: BboxNorm, boxB: BboxNorm): number {
  const [ax1, ay1, ax2, ay2] = boxA
  const [bx1, by1, bx2, by2] = boxB
  const ix1 = Math.max(ax1, bx1)
  const iy1 = Math.max(ay1, by1)
  const ix2 = Math.min(ax2, bx2)
  const iy2 = Math.min(ay2, by2)
  const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1)
  if (inter === 0) return 0
  const areaA = Math.max(0, ax2 - ax1) * Math.max(0, ay2 - ay1)
  const areaB = Math.max(0, bx2 - bx1) * Math.max(0, by2 - by1)
  const union = areaA + areaB - inter
  return union > 0 ? inter / union : 0
}

function multisetF1(predItems: readonly string[], gtItems: readonly string[]): number {
  if (predItems.length === 0 && gtItems.length === 0) return 1
  if (predItems.length === 0 || gtItems.length === 0) return 0
  const pc = new Map<string, number>()
  const gc = new Map<string, number>()
  for (const item of predItems) pc.set(item, (pc.get(item) ?? 0) + 1)
  for (const item of gtItems) gc.set(item, (gc.get(item) ?? 0) + 1)
  let tp = 0
  for (const [k, count] of pc.entries()) {
    tp += Math.min(count, gc.get(k) ?? 0)
  }
  if (tp === 0) return 0
  const prec = tp / predItems.length
  const rec = tp / gtItems.length
  return (2 * prec * rec) / (prec + rec)
}

function detectRepetitionLoop(text: string): boolean {
  const words = text.toLowerCase().match(/\w+/g) ?? []
  if (words.length < 30) return false
  const counts = new Map<string, number>()
  for (let i = 0; i <= words.length - 5; i++) {
    const gram = words.slice(i, i + 5).join(' ')
    const next = (counts.get(gram) ?? 0) + 1
    if (next >= 4) return true
    counts.set(gram, next)
  }
  return false
}

function extractJsonPayload(completion: string): { thinkText: string | null; jsonStr: string } {
  const thinkMatch = THINK_RE.exec(completion)
  const thinkText = thinkMatch ? thinkMatch[1].trim() : null
  const remainder = completion.replace(THINK_RE, '').trim()

  const fence = JSON_FENCE_RE.exec(remainder)
  if (fence) {
    return { thinkText, jsonStr: fence[1].trim() }
  }

  const firstBrace = remainder.indexOf('{')
  const lastBrace = remainder.lastIndexOf('}')
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return { thinkText, jsonStr: remainder.slice(firstBrace, lastBrace + 1) }
  }
  return { thinkText, jsonStr: remainder }
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000
}

/**
 * Multi-dimensional deterministic Verifier (aligned with GRPO / RLVR reward formula):
 *   R = 0.20 * R_format
 *     + 0.35 * R_claim_F1
 *     + 0.20 * R_bbox_IoU
 *     + 0.25 * R_citation
 *     - penalty_hallucinated_citation
 *     - penalty_forbidden_term
 *     - penalty_loop
 *     - penalty_false_alarm
 * Clamped to [-1.0, 1.0].
 */
export function scoreSinglePrediction(
  completion: string,
  groundTruth: ClaimAuditOutput,
  spec: DomainRuleSpec,
  options: { maxThinkWords?: number } = {},
): VerifierRewardBreakdown {
  const gt = ClaimAuditOutputSchema.parse(groundTruth)
  const maxThinkWords = options.maxThinkWords ?? 260
  const { thinkText, jsonStr } = extractJsonPayload(completion)
  const penaltyLoop = thinkText && detectRepetitionLoop(thinkText) ? 0.3 : 0

  let pred: ClaimAuditOutput
  try {
    const raw = JSON.parse(jsonStr)
    pred = ClaimAuditOutputSchema.parse(raw)
  } catch (err) {
    const total = Math.max(-1, -0.5 - penaltyLoop)
    return {
      total: round4(total),
      r_format: 0,
      r_claim_f1: 0,
      r_bbox_iou: 0,
      r_citation: 0,
      penalty_hallucinated_citation: 0,
      penalty_forbidden_term: 0,
      penalty_loop: round4(penaltyLoop),
      penalty_false_alarm: 0,
      hallucinated_citations: [],
      forbidden_term_hits: [],
      parse_error: ((err as Error).message || 'Invalid JSON').slice(0, 160),
    }
  }

  // 1) Format reward (0.20 weight)
  let rFormat = 1
  if (thinkText !== null) {
    const words = thinkText.split(/\s+/).filter(Boolean).length
    if (words > maxThinkWords) {
      const overflowRatio = Math.min(1, (words - maxThinkWords) / maxThinkWords)
      rFormat = Math.max(0.3, 1 - 0.7 * overflowRatio)
    }
  }

  // 2) Claim Category F1 (0.35 weight)
  const predCats = pred.violations.map((v) => v.category)
  const gtCats = gt.violations.map((v) => v.category)
  const rClaimF1 = multisetF1(predCats, gtCats)

  // 3) False-alarm penalty
  const penaltyFalseAlarm = gt.is_compliant && (!pred.is_compliant || pred.violations.length > 0) ? 0.25 : 0

  // 4) Citation accuracy (0.25 weight) + hallucinated citation penalty
  const validCitations = new Set(Object.keys(spec.valid_citations))
  const predCites = pred.violations.map((v) => v.citation_code)
  const gtCites = gt.violations.map((v) => v.citation_code)
  const hallucinatedCitations = predCites.filter((c) => !validCitations.has(c))
  const penaltyHallucinated = Math.min(0.7, 0.35 * hallucinatedCitations.length)
  const rCitation = multisetF1(predCites, gtCites)

  // 5) Forbidden-term penalty on proposed safe_rewrite strings
  const rewriteCorpus = pred.violations
    .map((v) => v.safe_rewrite ?? '')
    .filter(Boolean)
    .join('\n')
  const forbiddenTermHits = checkForbiddenTermsWithSpec(spec, rewriteCorpus)
  const penaltyForbiddenTerm = Math.min(0.5, 0.25 * forbiddenTermHits.length)

  // 6) Normalized [0..1000] bbox_norm IoU (0.20 weight)
  const gtBoxes = gt.violations.map((v) => v.bbox_norm).filter((b): b is BboxNorm => b !== undefined)
  const predBoxes = pred.violations.map((v) => v.bbox_norm).filter((b): b is BboxNorm => b !== undefined)
  let rBboxIoU: number
  if (gtBoxes.length === 0 && predBoxes.length === 0) {
    rBboxIoU = 1
  } else if (gtBoxes.length === 0 || predBoxes.length === 0) {
    rBboxIoU = 0
  } else {
    const used = new Set<number>()
    let iouSum = 0
    for (const gBox of gtBoxes) {
      let bestIoU = 0
      let bestIdx = -1
      for (let j = 0; j < predBoxes.length; j++) {
        if (used.has(j)) continue
        const iou = computeBboxIoU(predBoxes[j], gBox)
        if (iou > bestIoU) {
          bestIoU = iou
          bestIdx = j
        }
      }
      if (bestIdx >= 0) used.add(bestIdx)
      iouSum += bestIoU
    }
    rBboxIoU = iouSum / Math.max(gtBoxes.length, predBoxes.length)
  }

  const rawTotal =
    0.2 * rFormat +
    0.35 * rClaimF1 +
    0.2 * rBboxIoU +
    0.25 * rCitation -
    penaltyHallucinated -
    penaltyForbiddenTerm -
    penaltyLoop -
    penaltyFalseAlarm

  const clamped = Math.max(-1, Math.min(1, rawTotal))

  return {
    total: round4(clamped),
    r_format: round4(rFormat),
    r_claim_f1: round4(rClaimF1),
    r_bbox_iou: round4(rBboxIoU),
    r_citation: round4(rCitation),
    penalty_hallucinated_citation: round4(penaltyHallucinated),
    penalty_forbidden_term: round4(penaltyForbiddenTerm),
    penalty_loop: round4(penaltyLoop),
    penalty_false_alarm: round4(penaltyFalseAlarm),
    hallucinated_citations: hallucinatedCitations,
    forbidden_term_hits: forbiddenTermHits,
    parse_error: null,
  }
}

export interface EvalCaseInput {
  caseId: string
  completion: string
  groundTruth: ClaimAuditOutput
  latencyMs: number
  costUsd: number
}

export interface EvalMetricsSummary {
  sampleCount: number
  meanScore: number
  formatValidityRate: number
  meanClaimF1: number
  meanBboxIoU: number
  meanCitationAccuracy: number
  forbiddenTermViolationRate: number
  hallucinatedCitationRate: number
  p50LatencyMs: number
  p95LatencyMs: number
  avgCostUsd: number
  totalCostUsd: number
}

export interface BaselineComparison {
  scoreDelta: number
  f1Delta: number
  citationDelta: number
  bboxIoUDelta: number
  p95LatencyDeltaMs: number
  avgCostDeltaUsd: number
  costSavingsPct: number
}

export interface EvalGateThresholds {
  minFormatValidityRate?: number
  maxForbiddenTermRate?: number
  maxHallucinatedCitationRate?: number
  maxScoreRegression?: number
  maxF1Regression?: number
  maxCitationRegression?: number
}

export interface EvalReport {
  candidateId: string
  suite: string
  verdict: Verdict
  metrics: EvalMetricsSummary
  baselineComparison: BaselineComparison | null
  regressionReasons: string[]
  perCase: Array<{ caseId: string; breakdown: VerifierRewardBreakdown; latencyMs: number; costUsd: number }>
}

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1))
  return sortedAsc[idx]
}

export function evaluatePredictions(params: {
  candidateId: string
  suite: string
  predictions: readonly EvalCaseInput[]
  spec: DomainRuleSpec
  baseline?: EvalMetricsSummary
  thresholds?: EvalGateThresholds
}): EvalReport {
  if (params.predictions.length === 0) {
    return {
      candidateId: params.candidateId,
      suite: params.suite,
      verdict: 'inconclusive',
      metrics: {
        sampleCount: 0,
        meanScore: 0,
        formatValidityRate: 0,
        meanClaimF1: 0,
        meanBboxIoU: 0,
        meanCitationAccuracy: 0,
        forbiddenTermViolationRate: 0,
        hallucinatedCitationRate: 0,
        p50LatencyMs: 0,
        p95LatencyMs: 0,
        avgCostUsd: 0,
        totalCostUsd: 0,
      },
      baselineComparison: null,
      regressionReasons: ['empty_golden_suite'],
      perCase: [],
    }
  }

  const perCase = params.predictions.map((p) => ({
    caseId: p.caseId,
    breakdown: scoreSinglePrediction(p.completion, p.groundTruth, params.spec),
    latencyMs: p.latencyMs,
    costUsd: p.costUsd,
  }))

  const n = perCase.length
  const meanScore = round4(perCase.reduce((s, x) => s + x.breakdown.total, 0) / n)
  const formatValidityRate = round4(perCase.filter((x) => x.breakdown.parse_error === null).length / n)
  const meanClaimF1 = round4(perCase.reduce((s, x) => s + x.breakdown.r_claim_f1, 0) / n)
  const meanBboxIoU = round4(perCase.reduce((s, x) => s + x.breakdown.r_bbox_iou, 0) / n)
  const meanCitationAccuracy = round4(perCase.reduce((s, x) => s + x.breakdown.r_citation, 0) / n)
  const forbiddenTermViolationRate = round4(
    perCase.filter((x) => x.breakdown.forbidden_term_hits.length > 0).length / n,
  )
  const hallucinatedCitationRate = round4(
    perCase.filter((x) => x.breakdown.hallucinated_citations.length > 0).length / n,
  )

  const sortedLatencies = perCase.map((x) => x.latencyMs).sort((a, b) => a - b)
  const p50LatencyMs = percentile(sortedLatencies, 50)
  const p95LatencyMs = percentile(sortedLatencies, 95)
  const totalCostUsd = round4(perCase.reduce((s, x) => s + x.costUsd, 0))
  const avgCostUsd = round4(totalCostUsd / n)

  const metrics: EvalMetricsSummary = {
    sampleCount: n,
    meanScore,
    formatValidityRate,
    meanClaimF1,
    meanBboxIoU,
    meanCitationAccuracy,
    forbiddenTermViolationRate,
    hallucinatedCitationRate,
    p50LatencyMs,
    p95LatencyMs,
    avgCostUsd,
    totalCostUsd,
  }

  const t = {
    minFormatValidityRate: params.thresholds?.minFormatValidityRate ?? 0.95,
    maxForbiddenTermRate: params.thresholds?.maxForbiddenTermRate ?? 0,
    maxHallucinatedCitationRate: params.thresholds?.maxHallucinatedCitationRate ?? 0,
    maxScoreRegression: params.thresholds?.maxScoreRegression ?? 0.02,
    maxF1Regression: params.thresholds?.maxF1Regression ?? 0.02,
    maxCitationRegression: params.thresholds?.maxCitationRegression ?? 0.02,
  }

  const regressionReasons: string[] = []
  if (formatValidityRate < t.minFormatValidityRate) {
    regressionReasons.push(
      `format_validity_below_threshold:${formatValidityRate}<${t.minFormatValidityRate}`,
    )
  }
  if (forbiddenTermViolationRate > t.maxForbiddenTermRate) {
    regressionReasons.push(
      `forbidden_term_violations:${forbiddenTermViolationRate}>${t.maxForbiddenTermRate}`,
    )
  }
  if (hallucinatedCitationRate > t.maxHallucinatedCitationRate) {
    regressionReasons.push(
      `hallucinated_citations:${hallucinatedCitationRate}>${t.maxHallucinatedCitationRate}`,
    )
  }

  let baselineComparison: BaselineComparison | null = null
  if (params.baseline) {
    const b = params.baseline
    const scoreDelta = round4(meanScore - b.meanScore)
    const f1Delta = round4(meanClaimF1 - b.meanClaimF1)
    const citationDelta = round4(meanCitationAccuracy - b.meanCitationAccuracy)
    const bboxIoUDelta = round4(meanBboxIoU - b.meanBboxIoU)
    const p95LatencyDeltaMs = p95LatencyMs - b.p95LatencyMs
    const avgCostDeltaUsd = round4(avgCostUsd - b.avgCostUsd)
    const costSavingsPct = b.avgCostUsd > 0 ? round4(((b.avgCostUsd - avgCostUsd) / b.avgCostUsd) * 100) : 0

    baselineComparison = {
      scoreDelta,
      f1Delta,
      citationDelta,
      bboxIoUDelta,
      p95LatencyDeltaMs,
      avgCostDeltaUsd,
      costSavingsPct,
    }

    if (scoreDelta < -t.maxScoreRegression) {
      regressionReasons.push(`mean_score_regressed:${scoreDelta}`)
    }
    if (f1Delta < -t.maxF1Regression) {
      regressionReasons.push(`claim_f1_regressed:${f1Delta}`)
    }
    if (citationDelta < -t.maxCitationRegression) {
      regressionReasons.push(`citation_accuracy_regressed:${citationDelta}`)
    }
  }

  return {
    candidateId: params.candidateId,
    suite: params.suite,
    verdict: regressionReasons.length === 0 ? 'passed' : 'failed',
    metrics,
    baselineComparison,
    regressionReasons,
    perCase,
  }
}
