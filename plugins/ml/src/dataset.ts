import { AisaasError, canonicalJson, sha256Hex } from '@aisaaskit/core'
import { z } from 'zod'
import { DomainRuleSpec, checkForbiddenTermsWithSpec } from './sync-spec.js'

export type PiiType =
  | 'email'
  | 'phone'
  | 'ssn'
  | 'bearer_token'
  | 'api_key'
  | 'jwt'
  | 'ip_address'

export interface PiiRedactionResult {
  redacted: string
  totalRedactions: number
  counts: Record<PiiType, number>
}

interface PiiPatternSpec {
  type: PiiType
  regex: RegExp
  replacement: string
  validate?: (match: string) => boolean
}

function isPlausiblePhoneMatch(match: string): boolean {
  const trimmed = match.trim()
  // Reject ISO dates / year-prefixed ranges such as +2026-12-19
  if (/^\+?(?:19|20)\d{2}-\d{2}-\d{2}$/.test(trimmed)) return false
  const digits = trimmed.replace(/\D/g, '')
  return digits.length >= 7 && digits.length <= 15
}

const IPV4_PATTERN =
  '(?<![\\d.])(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(?![\\d.])'
const IPV6_PATTERN =
  '(?<![0-9A-Fa-f:])(?:(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}:){1,7}:|(?:[0-9A-Fa-f]{1,4}:){1,6}:[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}:){1,5}(?::[0-9A-Fa-f]{1,4}){1,2}|(?:[0-9A-Fa-f]{1,4}:){1,4}(?::[0-9A-Fa-f]{1,4}){1,3}|(?:[0-9A-Fa-f]{1,4}:){1,3}(?::[0-9A-Fa-f]{1,4}){1,4}|(?:[0-9A-Fa-f]{1,4}:){1,2}(?::[0-9A-Fa-f]{1,4}){1,5}|[0-9A-Fa-f]{1,4}:(?::[0-9A-Fa-f]{1,4}){1,6}|:(?::[0-9A-Fa-f]{1,4}){1,7})(?![0-9A-Fa-f:])'

const PII_PATTERNS: ReadonlyArray<PiiPatternSpec> = [
  {
    type: 'bearer_token',
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/g,
    replacement: 'Bearer [REDACTED_TOKEN]',
  },
  {
    type: 'jwt',
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  {
    type: 'api_key',
    regex:
      /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|pk_(?:live|test)_[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|(?:api[_-]?key|secret[_-]?key)\s*[:=]\s*['"]?[A-Za-z0-9._-]{10,}['"]?)\b/gi,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    type: 'ssn',
    regex: /\b\d{3}-\d{2}-\d{4}\b/g,
    replacement: '[REDACTED_SSN]',
  },
  {
    type: 'email',
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: '[REDACTED_EMAIL]',
  },
  {
    type: 'ip_address',
    regex: new RegExp(`${IPV4_PATTERN}|${IPV6_PATTERN}`, 'g'),
    replacement: '[REDACTED_IP]',
  },
  {
    type: 'phone',
    regex:
      /(?:(?<!\w)(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}\b|(?<![\w+])\+[1-9]\d{0,2}(?:[-.\s]?\(?\d{1,4}\)?){2,5}\b)/g,
    replacement: '[REDACTED_PHONE]',
    validate: isPlausiblePhoneMatch,
  },
]

/**
 * Deterministic PII redaction across emails, North American & international phone numbers,
 * SSNs, IPv4/IPv6 addresses, standalone JWTs, bearer tokens, and API keys.
 */
export function redactPii(text: string): PiiRedactionResult {
  const counts: Record<PiiType, number> = {
    email: 0,
    phone: 0,
    ssn: 0,
    bearer_token: 0,
    api_key: 0,
    jwt: 0,
    ip_address: 0,
  }
  let redacted = text
  let totalRedactions = 0

  for (const { type, regex, replacement, validate } of PII_PATTERNS) {
    regex.lastIndex = 0
    redacted = redacted.replace(regex, (match) => {
      if (validate && !validate(match)) {
        return match
      }
      counts[type] += 1
      totalRedactions += 1
      return replacement
    })
  }

  return { redacted, totalRedactions, counts }
}

export function detectResidualPii(text: string): PiiType[] {
  const found: PiiType[] = []
  for (const { type, regex, validate } of PII_PATTERNS) {
    regex.lastIndex = 0
    const matches = text.match(regex)
    if (!matches) continue
    if (!validate || matches.some((m) => validate(m))) {
      found.push(type)
    }
  }
  return found
}

export const SitePrivacyPolicySchema = z.object({
  siteId: z.string().min(1),
  privacyConsent: z.object({
    trainingOptIn: z.boolean(),
    consentVersion: z.string().optional(),
  }),
})
export type SitePrivacyPolicy = z.infer<typeof SitePrivacyPolicySchema>

export type PrivacyDropReason =
  | 'consent_not_opted_in'
  | 'kids_page_blocked'
  | 'internal_or_qa_traffic'
  | 'confidential_customer'
  | 'not_high_value_sample'

export type FlywheelSampleClass =
  | 'low_confidence_escalation'
  | 'l2_teacher_distillation'
  | 'guardrail_dpo_pair'

export const ProdTraceSchema = z.object({
  traceId: z.string().min(1),
  siteId: z.string().min(1),
  occurredAt: z.string().datetime(),
  tier: z.enum(['L0', 'L1', 'L1.5', 'L2']),
  prompt: z.string().min(1),
  inputText: z.string().min(1),
  surface: z.string().default('body_copy'),
  outputText: z.string(),
  labelClass: z.string().default('general'),
  citations: z.array(z.string()).default([]),
  confidence: z.number().min(0).max(1).optional(),
  escalated: z.boolean().default(false),
  schemaOk: z.boolean().default(true),
  guardrailPassed: z.boolean().default(true),
  guardrailRejected: z.boolean().default(false),
  rejectedOutput: z.string().optional(),
  chosenOutput: z.string().optional(),
  guardrailViolations: z.array(z.string()).default([]),
  // Privacy & traffic flags
  isKidsPage: z.boolean().default(false),
  isInternal: z.boolean().default(false),
  isQa: z.boolean().default(false),
  utmSource: z.string().optional(),
  confidentialCustomer: z.boolean().default(false),
})
export type ProdTrace = z.infer<typeof ProdTraceSchema>

export interface ExportedDatasetRecord {
  recordId: string
  contentHash: string
  sampleClass: FlywheelSampleClass
  labelClass: string
  surface: string
  prompt: string
  inputText: string
  outputText: string
  citations: string[]
  sourceTraceId: string
  piiRedactionsCount: number
}

export interface DpoPreferencePair {
  pairId: string
  contentHash: string
  sourceTraceId: string
  prompt: string
  rejected: string
  chosen: string | null
  violations: string[]
}

export interface ExportProdTracesResult {
  records: ExportedDatasetRecord[]
  dpoPairs: DpoPreferencePair[]
  stats: {
    total: number
    kept: number
    dpoPairsExtracted: number
    droppedByReason: Record<PrivacyDropReason, number>
    extractedByClass: Record<FlywheelSampleClass, number>
    totalPiiRedactions: number
  }
}

export function checkPrivacyGate(
  trace: ProdTrace,
  policy: SitePrivacyPolicy,
): { allowed: true } | { allowed: false; reason: Exclude<PrivacyDropReason, 'not_high_value_sample'> } {
  if (policy.privacyConsent.trainingOptIn !== true) {
    return { allowed: false, reason: 'consent_not_opted_in' }
  }
  if (trace.isKidsPage) {
    return { allowed: false, reason: 'kids_page_blocked' }
  }
  if (trace.isInternal || trace.isQa || trace.utmSource?.toLowerCase() === 'qa') {
    return { allowed: false, reason: 'internal_or_qa_traffic' }
  }
  if (trace.confidentialCustomer) {
    return { allowed: false, reason: 'confidential_customer' }
  }
  return { allowed: true }
}

/**
 * Extracts the 3 high-value flywheel sample classes from production traces:
 * 1. Low-confidence escalations (`confidence < confidenceThreshold` or `escalated`)
 * 2. L2 teacher distillations (`tier === 'L2' && schemaOk && guardrailPassed`)
 * 3. 1-shot guardrail rejection DPO pairs (`guardrailRejected && rejectedOutput`)
 * Enforces hard Privacy Compliance Gate & deterministic PII redaction.
 */
export function exportProdTraces(
  traces: readonly ProdTrace[],
  policy: SitePrivacyPolicy,
  options: { confidenceThreshold?: number } = {},
): ExportProdTracesResult {
  const validPolicy = SitePrivacyPolicySchema.parse(policy)
  const threshold = options.confidenceThreshold ?? 0.85

  const droppedByReason: Record<PrivacyDropReason, number> = {
    consent_not_opted_in: 0,
    kids_page_blocked: 0,
    internal_or_qa_traffic: 0,
    confidential_customer: 0,
    not_high_value_sample: 0,
  }
  const extractedByClass: Record<FlywheelSampleClass, number> = {
    low_confidence_escalation: 0,
    l2_teacher_distillation: 0,
    guardrail_dpo_pair: 0,
  }

  const records: ExportedDatasetRecord[] = []
  const dpoPairs: DpoPreferencePair[] = []
  let totalPiiRedactions = 0

  for (const rawTrace of traces) {
    const trace = ProdTraceSchema.parse(rawTrace)
    const gate = checkPrivacyGate(trace, validPolicy)
    if (!gate.allowed) {
      droppedByReason[gate.reason] += 1
      continue
    }

    const isDpo = trace.guardrailRejected && typeof trace.rejectedOutput === 'string' && trace.rejectedOutput.length > 0
    const isLowConf = trace.escalated || (trace.confidence !== undefined && trace.confidence < threshold)
    const isL2Distill = trace.tier === 'L2' && trace.schemaOk && trace.guardrailPassed

    if (!isDpo && !isLowConf && !isL2Distill) {
      droppedByReason.not_high_value_sample += 1
      continue
    }

    const sampleClass: FlywheelSampleClass = isDpo
      ? 'guardrail_dpo_pair'
      : isLowConf
        ? 'low_confidence_escalation'
        : 'l2_teacher_distillation'

    const redPrompt = redactPii(trace.prompt)
    const redInput = redactPii(trace.inputText)
    const redOutput = redactPii(trace.outputText)
    let piiCount = redPrompt.totalRedactions + redInput.totalRedactions + redOutput.totalRedactions

    const contentHash = sha256Hex(
      canonicalJson({
        prompt: redPrompt.redacted.trim().toLowerCase(),
        inputText: redInput.redacted.trim().toLowerCase(),
        surface: trace.surface,
      }),
    )

    if (isDpo && trace.rejectedOutput) {
      const redRej = redactPii(trace.rejectedOutput)
      const redChosen = trace.chosenOutput ? redactPii(trace.chosenOutput) : null
      piiCount += redRej.totalRedactions + (redChosen?.totalRedactions ?? 0)
      dpoPairs.push({
        pairId: `dpo:${trace.traceId}`,
        contentHash,
        sourceTraceId: trace.traceId,
        prompt: redPrompt.redacted,
        rejected: redRej.redacted,
        chosen: redChosen ? redChosen.redacted : null,
        violations: [...trace.guardrailViolations],
      })
    }

    totalPiiRedactions += piiCount
    extractedByClass[sampleClass] += 1

    records.push({
      recordId: `rec:${trace.traceId}`,
      contentHash,
      sampleClass,
      labelClass: trace.labelClass,
      surface: trace.surface,
      prompt: redPrompt.redacted,
      inputText: redInput.redacted,
      outputText: redOutput.redacted,
      citations: [...trace.citations],
      sourceTraceId: trace.traceId,
      piiRedactionsCount: piiCount,
    })
  }

  return {
    records,
    dpoPairs,
    stats: {
      total: traces.length,
      kept: records.length,
      dpoPairsExtracted: dpoPairs.length,
      droppedByReason,
      extractedByClass,
      totalPiiRedactions,
    },
  }
}

export interface CurateDatasetOptions {
  spec: DomainRuleSpec
  trainRatio?: number
  valRatio?: number
  goldenRatio?: number
  existingGoldenHashes?: ReadonlySet<string>
  maxImbalanceRatio?: number
  rejectForbiddenInOutputs?: boolean
}

export interface RejectedSample {
  recordId: string
  reason: string
}

export interface ClassBalanceReport {
  counts: Record<string, number>
  minCount: number
  maxCount: number
  imbalanceRatio: number
  warnings: string[]
}

export interface CuratedDataset {
  train: ExportedDatasetRecord[]
  val: ExportedDatasetRecord[]
  frozen_golden: ExportedDatasetRecord[]
  duplicatesRemoved: number
  rejectedSamples: RejectedSample[]
  classBalance: ClassBalanceReport
  leakageCheckPassed: boolean
  datasetDigest: string
}

/**
 * Deduplicates by content hash, verifies labels against unified DomainRuleSpec,
 * audits class balance, and deterministically splits into train / val / frozen_golden
 * with mathematically enforced zero overlap leakage.
 */
export function curateDataset(
  records: readonly ExportedDatasetRecord[],
  options: CurateDatasetOptions,
): CuratedDataset {
  const trainRatio = options.trainRatio ?? 0.7
  const valRatio = options.valRatio ?? 0.15
  const goldenRatio = options.goldenRatio ?? 0.15
  const ratioSum = trainRatio + valRatio + goldenRatio
  if (Math.abs(ratioSum - 1) > 1e-6) {
    throw new AisaasError('VALIDATION_ERROR', `Split ratios must sum to 1.0 (got ${ratioSum})`)
  }

  const validCitations = new Set(Object.keys(options.spec.valid_citations))
  const seenHashes = new Set<string>()
  const deduped: ExportedDatasetRecord[] = []
  const rejectedSamples: RejectedSample[] = []
  let duplicatesRemoved = 0

  for (const rec of records) {
    const recomputedHash = sha256Hex(
      canonicalJson({
        prompt: rec.prompt.trim().toLowerCase(),
        inputText: rec.inputText.trim().toLowerCase(),
        surface: rec.surface,
      }),
    )
    const normalizedRec: ExportedDatasetRecord = { ...rec, contentHash: recomputedHash }

    if (seenHashes.has(recomputedHash)) {
      duplicatesRemoved += 1
      continue
    }

    // Verify citations against closed spec vocabulary
    const badCitation = normalizedRec.citations.find((c) => !validCitations.has(c))
    if (badCitation) {
      rejectedSamples.push({
        recordId: normalizedRec.recordId,
        reason: `invalid_citation:${badCitation}`,
      })
      continue
    }

    // Optionally verify outputs contain zero forbidden terms (e.g., for rewrite / compliant labels)
    if (options.rejectForbiddenInOutputs) {
      const forbiddenHits = checkForbiddenTermsWithSpec(options.spec, normalizedRec.outputText)
      if (forbiddenHits.length > 0) {
        rejectedSamples.push({
          recordId: normalizedRec.recordId,
          reason: `forbidden_term_in_output:${forbiddenHits.join(',')}`,
        })
        continue
      }
    }

    seenHashes.add(recomputedHash)
    deduped.push(normalizedRec)
  }

  // Deterministic ordering by contentHash so splits are 100% reproducible
  const ordered = [...deduped].sort((a, b) => a.contentHash.localeCompare(b.contentHash))

  const train: ExportedDatasetRecord[] = []
  const val: ExportedDatasetRecord[] = []
  const frozen_golden: ExportedDatasetRecord[] = []

  const existingGolden = options.existingGoldenHashes ?? new Set<string>()
  const remaining: ExportedDatasetRecord[] = []

  for (const rec of ordered) {
    if (existingGolden.has(rec.contentHash)) {
      frozen_golden.push(rec)
    } else {
      remaining.push(rec)
    }
  }

  // Deterministic hash-bucket allocation for remaining records
  const totalCount = ordered.length
  const targetGolden = Math.max(frozen_golden.length, Math.round(totalCount * goldenRatio))
  const neededGolden = Math.max(0, targetGolden - frozen_golden.length)
  const targetVal = Math.round(totalCount * valRatio)

  // Assign from hash-ordered stream so every hash lands in at most one split
  for (let i = 0; i < remaining.length; i++) {
    const rec = remaining[i]
    if (i < neededGolden) {
      frozen_golden.push(rec)
    } else if (i < neededGolden + targetVal) {
      val.push(rec)
    } else {
      train.push(rec)
    }
  }

  // Hard leakage invariant check across all three splits
  const goldenSet = new Set(frozen_golden.map((r) => r.contentHash))
  const valSet = new Set(val.map((r) => r.contentHash))
  const trainSet = new Set(train.map((r) => r.contentHash))

  for (const h of trainSet) {
    if (goldenSet.has(h) || valSet.has(h)) {
      throw new AisaasError('VALIDATION_ERROR', `Dataset leakage detected for contentHash ${h}`)
    }
  }
  for (const h of valSet) {
    if (goldenSet.has(h)) {
      throw new AisaasError('VALIDATION_ERROR', `Dataset leakage detected between val and golden for ${h}`)
    }
  }

  const classBalance = auditClassBalance(deduped, options.maxImbalanceRatio ?? 5)
  const datasetDigest = sha256Hex(
    canonicalJson({
      train: train.map((r) => r.contentHash),
      val: val.map((r) => r.contentHash),
      frozen_golden: frozen_golden.map((r) => r.contentHash),
    }),
  )

  return {
    train,
    val,
    frozen_golden,
    duplicatesRemoved,
    rejectedSamples,
    classBalance,
    leakageCheckPassed: true,
    datasetDigest,
  }
}

export function auditClassBalance(
  records: readonly ExportedDatasetRecord[],
  maxImbalanceRatio = 5,
): ClassBalanceReport {
  const counts: Record<string, number> = {}
  for (const r of records) {
    const key =
      typeof r.labelClass === 'string' && r.labelClass.trim().length > 0
        ? r.labelClass
        : 'unknown'
    counts[key] = (counts[key] ?? 0) + 1
  }
  const values = Object.values(counts)
  if (values.length === 0) {
    return { counts, minCount: 0, maxCount: 0, imbalanceRatio: 1, warnings: [] }
  }
  const minCount = Math.min(...values)
  const maxCount = Math.max(...values)
  const imbalanceRatio = minCount > 0 ? Number((maxCount / minCount).toFixed(2)) : Infinity
  const warnings: string[] = []
  if (values.length > 1 && imbalanceRatio > maxImbalanceRatio) {
    warnings.push(
      `Class imbalance ratio ${imbalanceRatio}:1 exceeds threshold ${maxImbalanceRatio}:1 (min=${minCount}, max=${maxCount})`,
    )
  }
  return { counts, minCount, maxCount, imbalanceRatio, warnings }
}

export interface RawExportedDatasetInput {
  records: readonly ExportedDatasetRecord[]
  dpoPairs?: readonly DpoPreferencePair[]
}

export type DatasetAuditInput =
  | CuratedDataset
  | RawExportedDatasetInput
  | readonly ExportedDatasetRecord[]

export interface DatasetAuditReport {
  passed: boolean
  datasetFormat: 'curated' | 'raw'
  splitLeakageChecked: boolean
  recordCount: number
  leakageViolations: number
  residualPiiCount: number
  invalidCitationCount: number
  emptyOutputCount: number
  imbalanceWarnings: string[]
}

function isCuratedDatasetInput(input: DatasetAuditInput): input is CuratedDataset {
  return (
    !Array.isArray(input) &&
    typeof input === 'object' &&
    input !== null &&
    Array.isArray((input as CuratedDataset).train) &&
    Array.isArray((input as CuratedDataset).val) &&
    Array.isArray((input as CuratedDataset).frozen_golden)
  )
}

export function auditDataset(
  dataset: DatasetAuditInput,
  spec: DomainRuleSpec,
): DatasetAuditReport {
  const validCitations = new Set(Object.keys(spec.valid_citations))
  let leakageViolations = 0
  let residualPiiCount = 0
  let invalidCitationCount = 0
  let emptyOutputCount = 0

  let datasetFormat: 'curated' | 'raw'
  let splitLeakageChecked: boolean
  let allRecords: readonly ExportedDatasetRecord[]
  let dpoPairs: readonly DpoPreferencePair[] = []
  let imbalanceWarnings: string[]

  if (isCuratedDatasetInput(dataset)) {
    datasetFormat = 'curated'
    splitLeakageChecked = true

    const trainHashes = new Set(dataset.train.map((r) => r.contentHash))
    const valHashes = new Set(dataset.val.map((r) => r.contentHash))
    const goldenHashes = new Set(dataset.frozen_golden.map((r) => r.contentHash))

    for (const h of trainHashes) {
      if (valHashes.has(h) || goldenHashes.has(h)) leakageViolations += 1
    }
    for (const h of valHashes) {
      if (goldenHashes.has(h)) leakageViolations += 1
    }

    allRecords = [...dataset.train, ...dataset.val, ...dataset.frozen_golden]
    imbalanceWarnings = Array.isArray(dataset.classBalance?.warnings)
      ? dataset.classBalance.warnings
      : auditClassBalance(allRecords).warnings
  } else {
    datasetFormat = 'raw'
    splitLeakageChecked = false
    if (Array.isArray(dataset)) {
      allRecords = dataset
    } else {
      const rawObj = dataset as RawExportedDatasetInput
      allRecords = rawObj.records
      dpoPairs = Array.isArray(rawObj.dpoPairs) ? rawObj.dpoPairs : []
    }
    imbalanceWarnings = auditClassBalance(allRecords).warnings
  }

  for (const rec of allRecords) {
    const prompt = typeof rec.prompt === 'string' ? rec.prompt : ''
    const inputText = typeof rec.inputText === 'string' ? rec.inputText : ''
    const outputText = typeof rec.outputText === 'string' ? rec.outputText : ''

    if (outputText.trim().length === 0) {
      emptyOutputCount += 1
    }

    const pii = detectResidualPii(`${prompt}\n${inputText}\n${outputText}`)
    residualPiiCount += pii.length

    const citations = Array.isArray(rec.citations) ? rec.citations : []
    for (const c of citations) {
      if (!validCitations.has(c)) invalidCitationCount += 1
    }
  }

  for (const pair of dpoPairs) {
    const prompt = typeof pair.prompt === 'string' ? pair.prompt : ''
    const rejected = typeof pair.rejected === 'string' ? pair.rejected : ''
    const chosen = typeof pair.chosen === 'string' ? pair.chosen : ''
    const pii = detectResidualPii(`${prompt}\n${rejected}\n${chosen}`)
    residualPiiCount += pii.length
  }

  return {
    passed:
      leakageViolations === 0 &&
      residualPiiCount === 0 &&
      invalidCitationCount === 0 &&
      emptyOutputCount === 0,
    datasetFormat,
    splitLeakageChecked,
    recordCount: allRecords.length,
    leakageViolations,
    residualPiiCount,
    invalidCitationCount,
    emptyOutputCount,
    imbalanceWarnings,
  }
}
