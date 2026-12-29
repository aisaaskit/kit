import { Verdict } from '@aisaaskit/contracts'
import { canonicalJson, sha256Hex } from '@aisaaskit/core'
import { z } from 'zod'
import { DomainRuleSpec, checkForbiddenTermsWithSpec, computeSpecDigest } from './sync-spec.js'

export const ML_EVAL_SCORING_VERSION = 'ml-verifier-v1' as const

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

export type MlEvalComparisonVerdict = 'improved' | 'regressed' | 'unchanged' | 'inconclusive'

export interface EvalPerCaseRecord {
  caseId: string
  breakdown: VerifierRewardBreakdown
  latencyMs: number
  costUsd: number
  groundTruthDigest?: string
}

export interface EvalReport {
  candidateId: string
  suite: string
  scoringVersion: string | null
  specDigest: string
  thresholds: Required<EvalGateThresholds>
  caseIds: string[]
  canaryIds?: string[]
  runConfig?: Record<string, unknown>
  verdict: Verdict
  comparable: boolean
  promotable: boolean
  comparisonVerdict: MlEvalComparisonVerdict | null
  incomparabilityReasons: string[]
  limitations: string[]
  configDiffs?: Record<string, { baseline: unknown; candidate: unknown }>
  disclosedVariable?: string | null
  metrics: EvalMetricsSummary
  baselineComparison: BaselineComparison | null
  regressionReasons: string[]
  perCase: EvalPerCaseRecord[]
}

export interface MlEvalCompareOptions {
  thresholds?: EvalGateThresholds
  /** Single runConfig key explicitly varied in this experiment; all other config diffs are flagged non-comparable. */
  testedVariable?: string
}

export interface MlEvalComparison {
  verdict: MlEvalComparisonVerdict
  comparable: boolean
  promotable: boolean
  incomparabilityReasons: string[]
  limitations: string[]
  regressionReasons: string[]
  baselineComparison: BaselineComparison | null
  commonCaseIds: string[]
  addedCaseIds: string[]
  removedCaseIds: string[]
  duplicateCaseIds: string[]
  configDiffs?: Record<string, { baseline: unknown; candidate: unknown }>
  disclosedVariable?: string | null
  summary: string
}

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1))
  return sortedAsc[idx]
}

function resolveEvalGateThresholds(thresholds?: EvalGateThresholds): Required<EvalGateThresholds> {
  return {
    minFormatValidityRate: thresholds?.minFormatValidityRate ?? 0.95,
    maxForbiddenTermRate: thresholds?.maxForbiddenTermRate ?? 0,
    maxHallucinatedCitationRate: thresholds?.maxHallucinatedCitationRate ?? 0,
    maxScoreRegression: thresholds?.maxScoreRegression ?? 0.02,
    maxF1Regression: thresholds?.maxF1Regression ?? 0.02,
    maxCitationRegression: thresholds?.maxCitationRegression ?? 0.02,
  }
}

function isFullEvalReportBaseline(
  baseline: EvalMetricsSummary | EvalReport | undefined,
): baseline is EvalReport {
  return Boolean(
    baseline &&
      typeof baseline === 'object' &&
      'metrics' in baseline &&
      'perCase' in baseline &&
      Array.isArray((baseline as EvalReport).perCase),
  )
}

function indexEvalPerCase(records: readonly EvalPerCaseRecord[]): {
  map: Map<string, EvalPerCaseRecord>
  duplicates: string[]
  missingId: boolean
} {
  const map = new Map<string, EvalPerCaseRecord>()
  const duplicates = new Set<string>()
  let missingId = false
  for (const rec of records) {
    const rawId = rec?.caseId
    if (typeof rawId !== 'string' || rawId.trim().length === 0) {
      missingId = true
      duplicates.add('<missing-id>')
      continue
    }
    const id = rawId.trim()
    if (map.has(id)) {
      duplicates.add(id)
    } else {
      map.set(id, rec)
    }
  }
  return { map, duplicates: [...duplicates].sort(), missingId }
}

function indexCanaryIds(ids: readonly string[] | undefined): {
  unique: string[]
  duplicates: string[]
  hasInvalid: boolean
} {
  if (!Array.isArray(ids)) return { unique: [], duplicates: [], hasInvalid: false }
  const set = new Set<string>()
  const dups = new Set<string>()
  let hasInvalid = false
  for (const raw of ids) {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      hasInvalid = true
      continue
    }
    const clean = raw.trim()
    if (set.has(clean)) dups.add(clean)
    else set.add(clean)
  }
  return { unique: [...set].sort(), duplicates: [...dups].sort(), hasInvalid }
}

function computeBaselineDeltas(
  candidateMetrics: EvalMetricsSummary,
  baselineMetrics: EvalMetricsSummary,
): BaselineComparison {
  const scoreDelta = round4(candidateMetrics.meanScore - baselineMetrics.meanScore)
  const f1Delta = round4(candidateMetrics.meanClaimF1 - baselineMetrics.meanClaimF1)
  const citationDelta = round4(
    candidateMetrics.meanCitationAccuracy - baselineMetrics.meanCitationAccuracy,
  )
  const bboxIoUDelta = round4(candidateMetrics.meanBboxIoU - baselineMetrics.meanBboxIoU)
  const p95LatencyDeltaMs = candidateMetrics.p95LatencyMs - baselineMetrics.p95LatencyMs
  const avgCostDeltaUsd = round4(candidateMetrics.avgCostUsd - baselineMetrics.avgCostUsd)
  const costSavingsPct =
    baselineMetrics.avgCostUsd > 0
      ? round4(((baselineMetrics.avgCostUsd - candidateMetrics.avgCostUsd) / baselineMetrics.avgCostUsd) * 100)
      : 0

  return {
    scoreDelta,
    f1Delta,
    citationDelta,
    bboxIoUDelta,
    p95LatencyDeltaMs,
    avgCostDeltaUsd,
    costSavingsPct,
  }
}

export function compareMlEvalReports(
  baseline: EvalReport,
  candidate: EvalReport,
  opts?: MlEvalCompareOptions,
): MlEvalComparison {
  const incomparabilityReasons: string[] = []
  const addReason = (code: string) => {
    if (!incomparabilityReasons.includes(code)) incomparabilityReasons.push(code)
  }
  const limitations: string[] = []
  const regressionReasons: string[] = []

  const baseSuite = (baseline.suite ?? '').trim()
  const candSuite = (candidate.suite ?? '').trim()
  if (!baseSuite || !candSuite) {
    addReason('MISSING_SUITE')
  } else if (baseSuite !== candSuite) {
    addReason('SUITE_MISMATCH')
  }

  const baseScoringVer = baseline.scoringVersion?.trim() || ''
  const candScoringVer = candidate.scoringVersion?.trim() || ''
  if (!baseScoringVer || !candScoringVer) {
    addReason('MISSING_SCORING_VERSION')
    limitations.push('Missing scoringVersion metadata; scoring rule parity could not be verified.')
  } else if (baseScoringVer !== candScoringVer) {
    addReason('SCORING_VERSION_MISMATCH')
  }

  const baseSpecDigest = baseline.specDigest?.trim() || ''
  const candSpecDigest = candidate.specDigest?.trim() || ''
  if (!baseSpecDigest || !candSpecDigest) {
    addReason('MISSING_SPEC_DIGEST')
  } else if (baseSpecDigest !== candSpecDigest) {
    addReason('SPEC_DIGEST_MISMATCH')
    addReason('SCORING_RULES_MISMATCH')
  }

  const baseThresholds = resolveEvalGateThresholds(baseline.thresholds)
  const candThresholds = resolveEvalGateThresholds(opts?.thresholds ?? candidate.thresholds)
  if (canonicalJson(baseThresholds) !== canonicalJson(candThresholds)) {
    addReason('SCORING_RULES_MISMATCH')
  }

  const basePerCase = Array.isArray(baseline.perCase) ? baseline.perCase : []
  const candPerCase = Array.isArray(candidate.perCase) ? candidate.perCase : []
  const baseIdx = indexEvalPerCase(basePerCase)
  const candIdx = indexEvalPerCase(candPerCase)
  const duplicateCaseIds = [...new Set([...baseIdx.duplicates, ...candIdx.duplicates])].sort()

  if (basePerCase.length === 0 || candPerCase.length === 0) {
    addReason('EMPTY_SUITE')
  }
  if (duplicateCaseIds.length > 0 || baseIdx.missingId || candIdx.missingId) {
    addReason('DUPLICATE_CASE_IDS')
  }

  const commonCaseIds: string[] = []
  const addedCaseIds: string[] = []
  const removedCaseIds: string[] = []
  let groundTruthMismatch = false

  for (const [id, candRec] of candIdx.map.entries()) {
    const baseRec = baseIdx.map.get(id)
    if (!baseRec) {
      addedCaseIds.push(id)
      continue
    }
    commonCaseIds.push(id)
    if (
      baseRec.groundTruthDigest &&
      candRec.groundTruthDigest &&
      baseRec.groundTruthDigest !== candRec.groundTruthDigest
    ) {
      groundTruthMismatch = true
    }
  }
  for (const id of baseIdx.map.keys()) {
    if (!candIdx.map.has(id)) {
      removedCaseIds.push(id)
    }
  }

  commonCaseIds.sort()
  addedCaseIds.sort()
  removedCaseIds.sort()

  if (basePerCase.length > 0 && candPerCase.length > 0 && commonCaseIds.length === 0) {
    addReason('NO_COMMON_CASES')
  }
  if (removedCaseIds.length > 0 && addedCaseIds.length > 0) {
    addReason('SUBSTITUTED_CASES')
  }
  if (removedCaseIds.length > 0) {
    addReason('REMOVED_CASES')
  }
  if (addedCaseIds.length > 0) {
    addReason('ADDED_CASES')
  }
  if (groundTruthMismatch) {
    addReason('GROUND_TRUTH_MISMATCH')
  }

  // Canary identity parity when canaries are declared on either report
  const baseCanaries = indexCanaryIds(baseline.canaryIds)
  const candCanaries = indexCanaryIds(candidate.canaryIds)
  if (baseCanaries.duplicates.length > 0 || candCanaries.duplicates.length > 0 || baseCanaries.hasInvalid || candCanaries.hasInvalid) {
    addReason('DUPLICATE_CANARY_IDS')
  }
  if (
    (baseline.canaryIds !== undefined || candidate.canaryIds !== undefined) &&
    canonicalJson(baseCanaries.unique) !== canonicalJson(candCanaries.unique)
  ) {
    addReason('CANARY_IDENTITY_MISMATCH')
  }

  // Run config parity with single-variable disclosure
  const configDiffs: Record<string, { baseline: unknown; candidate: unknown }> = {}
  let disclosedVariable: string | null = null
  if (baseline.runConfig !== undefined || candidate.runConfig !== undefined) {
    const baseCfg = baseline.runConfig ?? {}
    const candCfg = candidate.runConfig ?? {}
    const allKeys = [...new Set([...Object.keys(baseCfg), ...Object.keys(candCfg)])].sort()
    for (const k of allKeys) {
      if (canonicalJson(baseCfg[k] ?? null) !== canonicalJson(candCfg[k] ?? null) || (k in baseCfg) !== (k in candCfg)) {
        configDiffs[k] = { baseline: baseCfg[k], candidate: candCfg[k] }
      }
    }
    const diffKeys = Object.keys(configDiffs)
    const testedVar = opts?.testedVariable?.trim() || null
    if (diffKeys.length > 0) {
      if (testedVar && diffKeys.length === 1 && diffKeys[0] === testedVar) {
        disclosedVariable = testedVar
      } else {
        if (diffKeys.length > 1) {
          addReason('MULTIPLE_VARIABLES_CHANGED')
        }
        addReason('RUN_CONFIG_MISMATCH')
        limitations.push(
          `Undisclosed or multi-variable runConfig differences detected on key(s): [${diffKeys.join(', ')}].`,
        )
      }
    }
  }

  const comparable = incomparabilityReasons.length === 0
  const baselineComparison =
    basePerCase.length > 0 && candPerCase.length > 0
      ? computeBaselineDeltas(candidate.metrics, baseline.metrics)
      : null

  if (!comparable) {
    return {
      verdict: 'inconclusive',
      comparable: false,
      promotable: false,
      incomparabilityReasons,
      limitations,
      regressionReasons,
      baselineComparison,
      commonCaseIds,
      addedCaseIds,
      removedCaseIds,
      duplicateCaseIds,
      ...(Object.keys(configDiffs).length > 0 ? { configDiffs } : {}),
      disclosedVariable,
      summary: `ML eval reports are not comparable: ${incomparabilityReasons.join(', ')}`,
    }
  }

  const t = candThresholds
  if (candidate.metrics.formatValidityRate < t.minFormatValidityRate) {
    regressionReasons.push(
      `format_validity_below_threshold:${candidate.metrics.formatValidityRate}<${t.minFormatValidityRate}`,
    )
  }
  if (candidate.metrics.forbiddenTermViolationRate > t.maxForbiddenTermRate) {
    regressionReasons.push(
      `forbidden_term_violations:${candidate.metrics.forbiddenTermViolationRate}>${t.maxForbiddenTermRate}`,
    )
  }
  if (candidate.metrics.hallucinatedCitationRate > t.maxHallucinatedCitationRate) {
    regressionReasons.push(
      `hallucinated_citations:${candidate.metrics.hallucinatedCitationRate}>${t.maxHallucinatedCitationRate}`,
    )
  }

  const cmp = baselineComparison!
  if (cmp.scoreDelta < -t.maxScoreRegression) {
    regressionReasons.push(`mean_score_regressed:${cmp.scoreDelta}`)
  }
  if (cmp.f1Delta < -t.maxF1Regression) {
    regressionReasons.push(`claim_f1_regressed:${cmp.f1Delta}`)
  }
  if (cmp.citationDelta < -t.maxCitationRegression) {
    regressionReasons.push(`citation_accuracy_regressed:${cmp.citationDelta}`)
  }

  let verdict: MlEvalComparisonVerdict
  let summary: string
  if (regressionReasons.length > 0) {
    verdict = 'regressed'
    summary = `ML candidate regressed or breached gate on ${commonCaseIds.length} matched cases: ${regressionReasons.join(', ')}`
  } else if (
    cmp.scoreDelta > 1e-6 ||
    cmp.f1Delta > 1e-6 ||
    cmp.citationDelta > 1e-6 ||
    cmp.bboxIoUDelta > 1e-6
  ) {
    verdict = 'improved'
    summary = `ML candidate improved on ${commonCaseIds.length} matched cases (scoreDelta=+${cmp.scoreDelta}, costSavingsPct=${cmp.costSavingsPct}%)`
  } else {
    verdict = 'unchanged'
    summary = `ML candidate matched baseline quality on ${commonCaseIds.length} matched cases (scoreDelta=${cmp.scoreDelta}, costSavingsPct=${cmp.costSavingsPct}%)`
  }

  const promotable = comparable && regressionReasons.length === 0 && (verdict === 'improved' || verdict === 'unchanged')

  return {
    verdict,
    comparable,
    promotable,
    incomparabilityReasons,
    limitations,
    regressionReasons,
    baselineComparison: cmp,
    commonCaseIds,
    addedCaseIds,
    removedCaseIds,
    duplicateCaseIds,
    ...(Object.keys(configDiffs).length > 0 ? { configDiffs } : {}),
    disclosedVariable,
    summary,
  }
}

export function evaluatePredictions(params: {
  candidateId: string
  suite: string
  predictions: readonly EvalCaseInput[]
  spec: DomainRuleSpec
  baseline?: EvalMetricsSummary | EvalReport
  thresholds?: EvalGateThresholds
  scoringVersion?: string | null
  canaryIds?: readonly string[]
  runConfig?: Record<string, unknown>
  testedVariable?: string
}): EvalReport {
  const specDigest = computeSpecDigest(params.spec)
  const resolvedThresholds = resolveEvalGateThresholds(params.thresholds)
  const resolvedScoringVersion =
    params.scoringVersion === undefined
      ? ML_EVAL_SCORING_VERSION
      : typeof params.scoringVersion === 'string' && params.scoringVersion.trim().length > 0
        ? params.scoringVersion.trim()
        : null
  const normalizedSuite = (params.suite ?? '').trim()
  const canaryCheck = indexCanaryIds(params.canaryIds)

  if (params.predictions.length === 0) {
    const emptyReasons: string[] = ['EMPTY_SUITE']
    if (!normalizedSuite) emptyReasons.push('MISSING_SUITE')
    if (!resolvedScoringVersion) emptyReasons.push('MISSING_SCORING_VERSION')
    return {
      candidateId: params.candidateId,
      suite: params.suite,
      scoringVersion: resolvedScoringVersion,
      specDigest,
      thresholds: resolvedThresholds,
      caseIds: [],
      ...(params.canaryIds !== undefined ? { canaryIds: canaryCheck.unique } : {}),
      ...(params.runConfig !== undefined ? { runConfig: { ...params.runConfig } } : {}),
      verdict: 'inconclusive',
      comparable: false,
      promotable: false,
      comparisonVerdict: params.baseline ? 'inconclusive' : null,
      incomparabilityReasons: emptyReasons,
      limitations: ['Evaluation suite contains zero predictions; cannot evaluate or promote.'],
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

  const perCase: EvalPerCaseRecord[] = params.predictions.map((p) => ({
    caseId: p.caseId,
    breakdown: scoreSinglePrediction(p.completion, p.groundTruth, params.spec),
    latencyMs: p.latencyMs,
    costUsd: p.costUsd,
    groundTruthDigest: sha256Hex(canonicalJson(p.groundTruth)),
  }))

  const caseIndex = indexEvalPerCase(perCase)
  const caseIds = [...caseIndex.map.keys()].sort()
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

  const t = resolvedThresholds
  const regressionReasons: string[] = []
  const incomparabilityReasons: string[] = []
  const addIncomparabilityReason = (code: string) => {
    if (!incomparabilityReasons.includes(code)) incomparabilityReasons.push(code)
  }
  const limitations: string[] = []

  if (!normalizedSuite) {
    addIncomparabilityReason('MISSING_SUITE')
  }
  if (!resolvedScoringVersion) {
    addIncomparabilityReason('MISSING_SCORING_VERSION')
    limitations.push('Missing scoringVersion metadata; scoring rule parity could not be verified.')
  }
  if (caseIndex.duplicates.length > 0 || caseIndex.missingId) {
    addIncomparabilityReason('DUPLICATE_CASE_IDS')
  }
  if (canaryCheck.duplicates.length > 0 || canaryCheck.hasInvalid) {
    addIncomparabilityReason('DUPLICATE_CANARY_IDS')
  }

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

  const baseReportDraft: EvalReport = {
    candidateId: params.candidateId,
    suite: params.suite,
    scoringVersion: resolvedScoringVersion,
    specDigest,
    thresholds: resolvedThresholds,
    caseIds,
    ...(params.canaryIds !== undefined ? { canaryIds: canaryCheck.unique } : {}),
    ...(params.runConfig !== undefined ? { runConfig: { ...params.runConfig } } : {}),
    verdict: 'inconclusive',
    comparable: false,
    promotable: false,
    comparisonVerdict: null,
    incomparabilityReasons: [...incomparabilityReasons],
    limitations: [...limitations],
    metrics,
    baselineComparison: null,
    regressionReasons: [...regressionReasons],
    perCase,
  }

  if (isFullEvalReportBaseline(params.baseline)) {
    const cmp = compareMlEvalReports(params.baseline, baseReportDraft, {
      thresholds: resolvedThresholds,
      testedVariable: params.testedVariable,
    })
    for (const r of cmp.incomparabilityReasons) addIncomparabilityReason(r)
    for (const l of cmp.limitations) {
      if (!limitations.includes(l)) limitations.push(l)
    }
    for (const reg of cmp.regressionReasons) {
      if (!regressionReasons.includes(reg)) regressionReasons.push(reg)
    }

    const verdict: Verdict =
      incomparabilityReasons.length > 0
        ? regressionReasons.length > 0
          ? 'failed'
          : 'inconclusive'
        : regressionReasons.length === 0
          ? 'passed'
          : 'failed'

    return {
      ...baseReportDraft,
      verdict,
      comparable: cmp.comparable && incomparabilityReasons.length === 0,
      promotable: cmp.promotable && incomparabilityReasons.length === 0 && verdict === 'passed',
      comparisonVerdict: cmp.verdict,
      incomparabilityReasons,
      limitations,
      ...(cmp.configDiffs ? { configDiffs: cmp.configDiffs } : {}),
      disclosedVariable: cmp.disclosedVariable ?? null,
      baselineComparison: cmp.baselineComparison,
      regressionReasons,
    }
  }

  let baselineComparison: BaselineComparison | null = null
  let comparisonVerdict: MlEvalComparisonVerdict | null = null
  let sampleCountMismatch = false

  if (params.baseline) {
    const b = params.baseline
    addIncomparabilityReason('SUMMARY_ONLY_BASELINE')
    limitations.push(
      'Baseline is summary-only (missing per-case IDs, suite, specDigest, and scoringVersion); metrics are descriptive only and cannot grant promotion eligibility.',
    )
    comparisonVerdict = 'inconclusive'

    if (b.sampleCount <= 0) {
      addIncomparabilityReason('EMPTY_SUITE')
      sampleCountMismatch = true
    } else if (n !== b.sampleCount) {
      sampleCountMismatch = true
      addIncomparabilityReason('SAMPLE_COUNT_MISMATCH')
      addIncomparabilityReason(n < b.sampleCount ? 'REMOVED_CASES' : 'ADDED_CASES')
    }

    baselineComparison = computeBaselineDeltas(metrics, b)

    if (baselineComparison.scoreDelta < -t.maxScoreRegression) {
      regressionReasons.push(`mean_score_regressed:${baselineComparison.scoreDelta}`)
    }
    if (baselineComparison.f1Delta < -t.maxF1Regression) {
      regressionReasons.push(`claim_f1_regressed:${baselineComparison.f1Delta}`)
    }
    if (baselineComparison.citationDelta < -t.maxCitationRegression) {
      regressionReasons.push(`citation_accuracy_regressed:${baselineComparison.citationDelta}`)
    }
  }

  const candidateStructuralInvalid =
    !normalizedSuite ||
    !resolvedScoringVersion ||
    caseIndex.duplicates.length > 0 ||
    caseIndex.missingId ||
    canaryCheck.duplicates.length > 0 ||
    canaryCheck.hasInvalid ||
    sampleCountMismatch

  const verdict: Verdict =
    regressionReasons.length > 0
      ? 'failed'
      : candidateStructuralInvalid
        ? 'inconclusive'
        : 'passed'

  return {
    ...baseReportDraft,
    verdict,
    comparable: false,
    promotable: false,
    comparisonVerdict,
    incomparabilityReasons,
    limitations,
    baselineComparison,
    regressionReasons,
  }
}
