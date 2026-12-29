import { execFile } from 'node:child_process'
import {
  createHash,
  createHmac,
  randomUUID,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  FindingSeverity,
  LoopLogEntry,
  TargetEnv,
} from '@aisaaskit/contracts'
import { checkReadOnlyProtectionZone } from './arbitration.js'
import { LoopLogEmitter } from './looplog.js'
import { isReadOnlyOrSanctionedWranglerCommand } from './session-ingestor.js'

const execFileAsync = promisify(execFile)

function readCliPackageVersion(pkgPath: string): string | null {
  try {
    if (!existsSync(pkgPath)) return null
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      name?: string
      version?: string
    }
    if (
      parsed &&
      parsed.name === '@aisaaskit/cli' &&
      typeof parsed.version === 'string' &&
      parsed.version.trim().length > 0
    ) {
      return parsed.version.trim()
    }
  } catch {
    // ignore unreadable or malformed package.json
  }
  return null
}

/**
 * Dynamically resolves the active `@aisaaskit/cli` / SDK version for eval snapshot provenance.
 * Never returns a hardcoded stale version string.
 */
export function resolveCurrentSdkVersion(opts?: {
  explicit?: string | null
  cliVersion?: string | null
  cwd?: string
}): string {
  const explicit = typeof opts?.explicit === 'string' ? opts.explicit.trim() : ''
  if (explicit) return explicit

  const ctxVersion = typeof opts?.cliVersion === 'string' ? opts.cliVersion.trim() : ''
  if (ctxVersion) return ctxVersion

  const envVersion =
    process.env.AISAAS_CLI_VERSION?.trim() || process.env.AISAAS_SDK_VERSION?.trim() || ''
  if (envVersion) return envVersion

  const candidates: string[] = []

  // 1. Active CLI process entry point (e.g. packages/cli/dist/bin.js -> packages/cli/package.json,
  //    or npm global `aisaaskit/bin.js` -> node_modules/@aisaaskit/cli/package.json)
  if (typeof process.argv[1] === 'string' && process.argv[1].trim().length > 0) {
    try {
      const realEntry = realpathSync(process.argv[1])
      const realEntryDir = dirname(realEntry)
      candidates.push(
        resolve(realEntryDir, '..', 'package.json'),
        resolve(realEntryDir, 'package.json'),
        join(realEntryDir, 'node_modules', '@aisaaskit', 'cli', 'package.json'),
        resolve(realEntryDir, '..', '@aisaaskit', 'cli', 'package.json'),
      )
    } catch {
      // ignore
    }
  }

  // 2. Workspace / cwd relative lookups
  const baseCwd = opts?.cwd ? resolve(opts.cwd) : process.cwd()
  let cursor = baseCwd
  for (let depth = 0; depth < 4; depth += 1) {
    candidates.push(
      join(cursor, 'packages', 'cli', 'package.json'),
      join(cursor, 'node_modules', '@aisaaskit', 'cli', 'package.json'),
      join(cursor, 'package.json'),
    )
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }

  // 3. Monorepo & npm sibling lookups relative to patrol module (plugins/patrol/{src,dist}/eval.{ts,js})
  try {
    const thisDir = dirname(fileURLToPath(import.meta.url))
    candidates.push(
      resolve(thisDir, '..', '..', '..', 'packages', 'cli', 'package.json'),
      resolve(thisDir, '..', '..', 'cli', 'package.json'),
      resolve(thisDir, '..', 'node_modules', '@aisaaskit', 'cli', 'package.json'),
      resolve(thisDir, '..', '..', '..', 'aisaaskit', 'node_modules', '@aisaaskit', 'cli', 'package.json'),
    )
  } catch {
    // ignore
  }

  // 4. Installed CLI binaries & global node_modules
  const home = process.env.AISAAS_HOME_DIR?.trim() || homedir()
  for (const binPath of [
    join(home, '.local', 'bin', 'aisaaskit'),
    join(home, '.local', 'bin', 'aisaas'),
    '/usr/local/bin/aisaaskit',
    '/usr/bin/aisaaskit',
    '/usr/local/bin/aisaas',
    '/usr/bin/aisaas',
  ]) {
    try {
      if (existsSync(binPath)) {
        const realBin = realpathSync(binPath)
        const realBinDir = dirname(realBin)
        candidates.push(
          resolve(realBinDir, '..', 'package.json'),
          join(realBinDir, 'node_modules', '@aisaaskit', 'cli', 'package.json'),
          resolve(realBinDir, '..', '@aisaaskit', 'cli', 'package.json'),
        )
      }
    } catch {
      // ignore
    }
  }
  candidates.push(
    '/usr/local/lib/node_modules/@aisaaskit/cli/package.json',
    '/usr/lib/node_modules/@aisaaskit/cli/package.json',
  )

  for (const pkgPath of new Set(candidates)) {
    const version = readCliPackageVersion(pkgPath)
    if (version) return version
  }

  return 'unknown'
}

export interface RatioMetric {
  value: number | null // null when denominator === 0 (never counts as success!)
  numerator: number
  denominator: number
  status: 'measured' | 'insufficient_data'
}

export interface EvalDatasetInput {
  // 1. Valid finding ratio
  confirmed_valid_deduped_findings: number
  adjudicated_deduped_findings: number
  total_deduped_findings: number

  // 2. Known defect recall
  seeded_defects: Array<{ id: string; severity: FindingSeverity; detected: boolean }>

  // 3. Triage & routing accuracy
  triage_cases: Array<{
    id: string
    matched: boolean
    severe_downgraded?: boolean
    false_positive?: boolean
    false_negative?: boolean
  }>

  // 4. First-fix rate
  confirmed_defects_started_fixing: number
  first_patch_independently_verified: number
  interrupted_or_pending_verify: number

  // 5. Flaky ratio
  flaky_steps: number
  total_required_executed_steps: number

  // 6. Recurrence rate
  recurred_same_root_cause: number
  completed_observation_findings: number

  // 7. Effective cost per fix
  total_incremental_attempt_cost_usd: number
  unique_independently_verified_fixes: number
  unknown_cost_attempts: number
  attempt_durations_ms: number[]
}

export interface Section82Metrics {
  valid_finding_ratio: RatioMetric & {
    adjudication_coverage: number | null
    unadjudicated_count: number
  }
  known_defect_recall: RatioMetric & {
    by_severity: Record<FindingSeverity, RatioMetric>
  }
  triage_routing_accuracy: RatioMetric & {
    severe_downgrades: number
    false_positives: number
    false_negatives: number
  }
  first_fix_rate: RatioMetric & {
    interrupted_or_pending_verify: number
  }
  flaky_ratio: RatioMetric
  recurrence_rate: RatioMetric
  effective_cost_per_fix: {
    value_usd: number | null
    numerator_usd: number
    denominator_fixes: number
    status: 'measured' | 'insufficient_data'
    unknown_cost_attempts: number
    median_duration_ms: number | null
    p95_duration_ms: number | null
  }
}

function makeRatio(numerator: number, denominator: number): RatioMetric {
  if (denominator <= 0) {
    return { value: null, numerator, denominator, status: 'insufficient_data' }
  }
  return {
    value: Number((numerator / denominator).toFixed(4)),
    numerator,
    denominator,
    status: 'measured',
  }
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

/**
 * Computes exact Section 8.2 metrics with explicit numerator/denominator and anti-misjudgment fields.
 * Denominator=0 NEVER counts as success! No arbitrary weighted total score!
 */
export function computeSection82Metrics(input: EvalDatasetInput): Section82Metrics {
  const validFindingRatio = makeRatio(
    input.confirmed_valid_deduped_findings,
    input.adjudicated_deduped_findings,
  )
  const adjudicationCoverage =
    input.total_deduped_findings > 0
      ? Number((input.adjudicated_deduped_findings / input.total_deduped_findings).toFixed(4))
      : null

  const detectedCount = input.seeded_defects.filter((d) => d.detected).length
  const severities: FindingSeverity[] = ['P0', 'P1', 'P2', 'P3', 'P4']
  const bySeverity = {} as Record<FindingSeverity, RatioMetric>
  for (const sev of severities) {
    const group = input.seeded_defects.filter((d) => d.severity === sev)
    bySeverity[sev] = makeRatio(
      group.filter((d) => d.detected).length,
      group.length,
    )
  }

  const triageMatched = input.triage_cases.filter((c) => c.matched).length
  const severeDowngrades = input.triage_cases.filter((c) => c.severe_downgraded).length
  const falsePositives = input.triage_cases.filter((c) => c.false_positive).length
  const falseNegatives = input.triage_cases.filter((c) => c.false_negative).length

  const boundedFirstFixDenominator = Math.max(0, input.confirmed_defects_started_fixing)
  const boundedFirstFixNumerator =
    boundedFirstFixDenominator > 0
      ? Math.max(
          0,
          Math.min(input.first_patch_independently_verified, boundedFirstFixDenominator),
        )
      : Math.max(0, input.first_patch_independently_verified)

  const costPerFix =
    input.unique_independently_verified_fixes > 0
      ? Number(
          (
            input.total_incremental_attempt_cost_usd /
            input.unique_independently_verified_fixes
          ).toFixed(4),
        )
      : null

  return {
    valid_finding_ratio: {
      ...validFindingRatio,
      adjudication_coverage: adjudicationCoverage,
      unadjudicated_count: Math.max(
        0,
        input.total_deduped_findings - input.adjudicated_deduped_findings,
      ),
    },
    known_defect_recall: {
      ...makeRatio(detectedCount, input.seeded_defects.length),
      by_severity: bySeverity,
    },
    triage_routing_accuracy: {
      ...makeRatio(triageMatched, input.triage_cases.length),
      severe_downgrades: severeDowngrades,
      false_positives: falsePositives,
      false_negatives: falseNegatives,
    },
    first_fix_rate: {
      ...makeRatio(boundedFirstFixNumerator, boundedFirstFixDenominator),
      interrupted_or_pending_verify: input.interrupted_or_pending_verify,
    },
    flaky_ratio: makeRatio(input.flaky_steps, input.total_required_executed_steps),
    recurrence_rate: makeRatio(
      input.recurred_same_root_cause,
      input.completed_observation_findings,
    ),
    effective_cost_per_fix: {
      value_usd: costPerFix,
      numerator_usd: Number(input.total_incremental_attempt_cost_usd.toFixed(4)),
      denominator_fixes: input.unique_independently_verified_fixes,
      status: costPerFix === null ? 'insufficient_data' : 'measured',
      unknown_cost_attempts: input.unknown_cost_attempts,
      median_duration_ms: percentile(input.attempt_durations_ms, 50),
      p95_duration_ms: percentile(input.attempt_durations_ms, 95),
    },
  }
}

function getEvalTaskKey(log: Partial<LoopLogEntry>, fallbackIdx: number): string {
  if (typeof log.ticket_id === 'string' && log.ticket_id.trim().length > 0) {
    return `ticket:${log.ticket_id.trim()}`
  }
  if (typeof log.run_id === 'string' && log.run_id.trim().length > 0) {
    return `run:${log.run_id.trim()}`
  }
  if (typeof log.log_id === 'string' && log.log_id.trim().length > 0) {
    return `log:${log.log_id.trim()}`
  }
  return `idx:${fallbackIdx}`
}

/**
 * Derives Section 8.2 EvalDatasetInput from raw LoopLog entries.
 * Counts distinct tasks evaluated (act/verify) and distinct tasks verified on first attempt
 * so `first_patch_independently_verified <= confirmed_defects_started_fixing` always holds.
 */
export function deriveEvalDatasetFromLoopLogs(
  logs: ReadonlyArray<Partial<LoopLogEntry>> = [],
): EvalDatasetInput {
  const validLogs = Array.isArray(logs) ? logs : []
  const detectLogs = validLogs.filter((l) => l.phase === 'detect')
  const durations = validLogs
    .map((l) => Number(l.duration_ms))
    .filter((d) => Number.isFinite(d) && d >= 0)
  const totalCost = validLogs.reduce((acc, l) => acc + (Number(l.cost_usd) || 0), 0)
  const flakySteps = validLogs.filter(
    (l) =>
      l.verdict === 'inconclusive' ||
      l.failure_category === 'env_or_browser_flaky' ||
      (l.failure_category as string | null) === 'flaky_test_or_env',
  ).length
  const confirmedValidFindings = detectLogs.filter(
    (l) => l.verdict === 'passed' || l.outcome === 'completed',
  ).length

  interface IndexedLog {
    log: Partial<LoopLogEntry>
    order: number
  }
  interface TaskEvalGroup {
    actLogs: IndexedLog[]
    verifyLogs: IndexedLog[]
  }

  const taskGroups = new Map<string, TaskEvalGroup>()
  validLogs.forEach((log, idx) => {
    if (log.phase !== 'act' && log.phase !== 'verify') return
    const key = getEvalTaskKey(log, idx)
    let group = taskGroups.get(key)
    if (!group) {
      group = { actLogs: [], verifyLogs: [] }
      taskGroups.set(key, group)
    }
    if (log.phase === 'act') {
      group.actLogs.push({ log, order: idx })
    } else {
      group.verifyLogs.push({ log, order: idx })
    }
  })

  const sortChrono = (a: IndexedLog, b: IndexedLog): number => {
    const ta = a.log.created_at ? Date.parse(a.log.created_at) : Number.NaN
    const tb = b.log.created_at ? Date.parse(b.log.created_at) : Number.NaN
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
      return ta - tb
    }
    return a.order - b.order
  }

  let firstPatchVerified = 0
  let uniqueVerifiedFixes = 0
  let interruptedOrPendingVerify = 0

  for (const group of taskGroups.values()) {
    const actEntries = [...group.actLogs].sort(sortChrono)
    const verifyEntries = [...group.verifyLogs].sort(sortChrono)

    if (verifyEntries.length === 0) {
      if (actEntries.length > 0) {
        interruptedOrPendingVerify += 1
      }
      continue
    }

    if (verifyEntries.some((e) => e.log.verdict === 'passed')) {
      uniqueVerifiedFixes += 1
    }

    const allEntries = [...actEntries, ...verifyEntries].sort(sortChrono)
    const firstRunId = allEntries.find(
      (e) => typeof e.log.run_id === 'string' && e.log.run_id.trim().length > 0,
    )?.log.run_id

    const inFirstAttemptScope = (e: IndexedLog): boolean => {
      if (e.log.retry_of) return false
      if (firstRunId && e.log.run_id && e.log.run_id !== firstRunId) return false
      return true
    }

    const firstAttemptActs = actEntries.filter(inFirstAttemptScope)
    const firstAttemptVerifies = verifyEntries.filter(inFirstAttemptScope)

    const firstAttemptPassed = firstAttemptVerifies.some((e) => e.log.verdict === 'passed')
    const firstAttemptFailed =
      firstAttemptVerifies.some(
        (e) => e.log.verdict === 'failed' || e.log.outcome === 'failed',
      ) || firstAttemptActs.some((e) => e.log.outcome === 'failed')

    if (firstAttemptPassed && !firstAttemptFailed) {
      firstPatchVerified += 1
    }
  }

  // Compute actual recurrence by (project_id, failure_code) across timestamps:
  // A (project_id, failure_code) root cause enters `completed_observation_findings` once it either:
  //   (a) has an associated verified fix (`verify` or `act` passed on its ticket/run), OR
  //   (b) appears across >= 2 distinct tickets/runs separated across timestamps.
  // It counts in `recurred_same_root_cause` if a failure with the same (project_id, failure_code)
  // occurs at a later timestamp after a verified fix OR on a subsequent distinct ticket/run.
  const indexedChrono: IndexedLog[] = validLogs
    .map((log, order) => ({ log, order }))
    .sort(sortChrono)

  const verifiedPassOrderByTask = new Map<string, number>()
  const verifiedPassTimeByTask = new Map<string, number>()
  indexedChrono.forEach((item, chronoPos) => {
    const { log } = item
    if (
      (log.phase === 'verify' || log.phase === 'act') &&
      log.verdict === 'passed' &&
      log.outcome !== 'failed'
    ) {
      const taskKey = getEvalTaskKey(log, item.order)
      if (!verifiedPassOrderByTask.has(taskKey)) {
        verifiedPassOrderByTask.set(taskKey, chronoPos)
        const ts = log.created_at ? Date.parse(log.created_at) : Number.NaN
        if (Number.isFinite(ts)) {
          verifiedPassTimeByTask.set(taskKey, ts)
        }
      }
    }
  })

  interface RootCauseFailureEvent {
    chronoPos: number
    ts: number
    taskKey: string
  }

  const rootCauseBuckets = new Map<string, RootCauseFailureEvent[]>()
  indexedChrono.forEach((item, chronoPos) => {
    const { log } = item
    if (log.phase === 'arbitrate') return
    const projectId = typeof log.project_id === 'string' ? log.project_id.trim() : ''
    const rawCode = typeof log.failure_code === 'string' ? log.failure_code.trim() : ''
    if (!projectId || !rawCode || rawCode.toUpperCase() === 'NONE') return
    const isFailure =
      log.outcome === 'failed' ||
      log.verdict === 'failed' ||
      Boolean(log.failure_category)
    if (!isFailure) return

    const bucketKey = `${projectId}::${rawCode}`
    const ts = log.created_at ? Date.parse(log.created_at) : Number.NaN
    const taskKey = getEvalTaskKey(log, item.order)
    const list = rootCauseBuckets.get(bucketKey) ?? []
    list.push({ chronoPos, ts, taskKey })
    rootCauseBuckets.set(bucketKey, list)
  })

  let completedObservationFindings = 0
  let recurredSameRootCause = 0

  for (const events of rootCauseBuckets.values()) {
    if (events.length === 0) continue
    const distinctTasks = [...new Set(events.map((e) => e.taskKey))]

    // Find the earliest verified fix timestamp/position among tasks that encountered this root cause
    let earliestFixPos: number | null = null
    let earliestFixTs: number | null = null
    for (const ev of events) {
      const fixPos = verifiedPassOrderByTask.get(ev.taskKey)
      if (fixPos !== undefined && (earliestFixPos === null || fixPos < earliestFixPos)) {
        earliestFixPos = fixPos
        earliestFixTs = verifiedPassTimeByTask.get(ev.taskKey) ?? null
      }
    }

    const hasPostFixRecurrence =
      earliestFixPos !== null &&
      events.some((ev) => {
        if (
          earliestFixTs !== null &&
          Number.isFinite(ev.ts) &&
          ev.ts > earliestFixTs
        ) {
          return true
        }
        return ev.chronoPos > earliestFixPos!
      })

    const firstEv = events[0]!
    const hasCrossTicketTemporalRecurrence =
      distinctTasks.length >= 2 &&
      events.some((ev) => {
        if (ev.taskKey === firstEv.taskKey) return false
        if (Number.isFinite(firstEv.ts) && Number.isFinite(ev.ts)) {
          return ev.ts >= firstEv.ts
        }
        return ev.chronoPos > firstEv.chronoPos
      })

    const recurred = hasPostFixRecurrence || hasCrossTicketTemporalRecurrence
    const observed = earliestFixPos !== null || recurred

    if (observed) {
      completedObservationFindings += 1
      if (recurred) {
        recurredSameRootCause += 1
      }
    }
  }

  return {
    confirmed_valid_deduped_findings: confirmedValidFindings,
    adjudicated_deduped_findings: detectLogs.length,
    total_deduped_findings: detectLogs.length,
    seeded_defects: detectLogs.map((l, idx) => ({
      id: String(l.log_id ?? `log-${idx}`),
      severity: 'P2' as FindingSeverity,
      detected: l.outcome === 'completed',
    })),
    triage_cases: validLogs
      .filter((l) => l.phase === 'diagnose' || l.phase === 'arbitrate')
      .map((l, idx) => ({
        id: String(l.log_id ?? `triage-${idx}`),
        matched: l.outcome === 'completed',
      })),
    confirmed_defects_started_fixing: taskGroups.size,
    first_patch_independently_verified: firstPatchVerified,
    interrupted_or_pending_verify: interruptedOrPendingVerify,
    flaky_steps: flakySteps,
    total_required_executed_steps: validLogs.length,
    recurred_same_root_cause: recurredSameRootCause,
    completed_observation_findings: completedObservationFindings,
    total_incremental_attempt_cost_usd: Number(totalCost.toFixed(6)),
    unique_independently_verified_fixes: uniqueVerifiedFixes,
    unknown_cost_attempts: 0,
    attempt_durations_ms: durations,
  }
}

export type ReplayComparisonVerdict = 'improved' | 'regressed' | 'unchanged' | 'inconclusive'

export interface ReplayRunSnapshot {
  version_ref: string
  suite_id: string
  base_commit: string
  sdk_version: string
  scoring_rule_version: string
  sample_count: number
  coverage_ratio: number
  p0_missed_count: number
  budget_exceeded: boolean
  metrics: Section82Metrics
}

export interface BlindReplayComparisonResult {
  verdict: ReplayComparisonVerdict
  promotable: boolean
  requires_a4_human_approval: true
  reasons: string[]
  deltas: {
    recall_delta: number | null
    first_fix_rate_delta: number | null
    flaky_ratio_delta: number | null
    cost_per_fix_delta_usd: number | null
  }
}

export interface SdkBugAutoRoute {
  proposal_ref: string
  ticket_id: string | null
  ticket_created: boolean
  status: 'proposed_ticket_draft' | 'ticket_created'
  type: 'sdk_bug'
  target_workflow: 'aisaaskit-loop-sdk'
  reason: 'tool_or_cli_error' | 'multi_site_recurring_defect'
  failure_code: string
  affected_projects: string[]
  source_log_ids: string[]
  arbitrate_log_id?: string
}

export interface IgnoredUserInputError {
  failure_code: string
  reason: 'user_input_typo_or_invalid_args'
  count: number
  commands: string[]
  affected_projects: string[]
  source_log_ids: string[]
}

const USER_INPUT_ERROR_CODES = new Set([
  'UNKNOWN_COMMAND',
  'INVALID_ARGS',
  'INVALID_ARGUMENTS',
  'UNKNOWN_FLAG',
  'INVALID_FLAG',
  'INVALID_FLAG_VALUE',
  'INVALID_OPTION',
  'MISSING_REQUIRED_FLAG',
])

function isUserInputErrorCode(failureCode: string): boolean {
  const upper = failureCode.trim().toUpperCase()
  if (!upper) return false
  if (upper.startsWith('MISSING_')) return true
  if (USER_INPUT_ERROR_CODES.has(upper)) return true
  const prefix = upper.split(':')[0] ?? ''
  if (prefix.startsWith('MISSING_')) return true
  return USER_INPUT_ERROR_CODES.has(prefix)
}

function isExplicitArgsCategoryOrExitCode(log: LoopLogEntry): boolean {
  const raw = log as unknown as Record<string, unknown>
  const rawFailureCategory =
    typeof raw.failure_category === 'string' ? raw.failure_category.trim().toLowerCase() : ''
  const rawCategory =
    typeof raw.category === 'string' ? raw.category.trim().toLowerCase() : ''
  if (rawFailureCategory === 'args' || rawCategory === 'args') return true
  if (raw.exit_code === 2 || raw.exit_code === '2') return true
  return false
}

function isUserInputErrorLog(log: LoopLogEntry): boolean {
  if (isExplicitArgsCategoryOrExitCode(log)) return true
  const failureCode = typeof log.failure_code === 'string' ? log.failure_code : ''
  return isUserInputErrorCode(failureCode)
}

function hasExactSchemaOrSkillReferenceMismatch(log: LoopLogEntry): boolean {
  if (typeof log.skill_id === 'string' && log.skill_id.trim().length > 0) {
    return true
  }
  const refs = Array.isArray(log.artifact_refs) ? log.artifact_refs : []
  return refs.some((ref) =>
    /^(?:schema_mismatch|skill_ref|skill_mismatch|doc_ref):/i.test(String(ref).trim()),
  )
}

function extractExactMismatchSignature(log: LoopLogEntry): string {
  const cmd = String(log.command ?? log.step_id ?? '').trim().toLowerCase()
  const skill = typeof log.skill_id === 'string' && log.skill_id.trim() ? log.skill_id.trim() : ''
  const refs = Array.isArray(log.artifact_refs)
    ? log.artifact_refs
        .map((r) => String(r).trim())
        .filter((r) => /^(?:schema_mismatch|skill_ref|skill_mismatch|doc_ref):/i.test(r))
        .sort()
        .join('|')
    : ''
  return `${cmd}::${skill}::${refs}`
}

export interface EvolutionProposal {
  proposal_id: string
  target_workflow: string
  target_skill?: string
  failure_category: 'skill_gap' | 'model_limitation'
  single_variable_change: string
  touched_paths: string[]
  rejected_by_protection_zone: boolean
  requires_a4_approval: true
  source_log_ids: string[]
}

export class EvalEngine {
  constructor(private readonly loopLog?: LoopLogEmitter) {}

  /**
   * Blind replay comparator (Section 8.3):
   * Compares baseline vs candidate under identical suite, commit, SDK version, and scoring rules.
   * Enforces hard gates first; outputs exact 4-enum verdict: improved / regressed / unchanged / inconclusive.
   */
  public compareBlindReplay(input: {
    baseline: ReplayRunSnapshot
    candidate: ReplayRunSnapshot
    candidate_touched_paths?: string[]
    min_samples?: number
    improvement_threshold?: number
    max_cost_increase_ratio?: number
  }): BlindReplayComparisonResult {
    const minSamples = input.min_samples ?? 5
    const threshold = input.improvement_threshold ?? 0.05
    const maxCostInc = input.max_cost_increase_ratio ?? 0.2
    const reasons: string[] = []

    const recallDelta =
      input.candidate.metrics.known_defect_recall.value !== null &&
      input.baseline.metrics.known_defect_recall.value !== null
        ? Number(
            (
              input.candidate.metrics.known_defect_recall.value -
              input.baseline.metrics.known_defect_recall.value
            ).toFixed(4),
          )
        : null

    const firstFixDelta =
      input.candidate.metrics.first_fix_rate.value !== null &&
      input.baseline.metrics.first_fix_rate.value !== null
        ? Number(
            (
              input.candidate.metrics.first_fix_rate.value -
              input.baseline.metrics.first_fix_rate.value
            ).toFixed(4),
          )
        : null

    const flakyDelta =
      input.candidate.metrics.flaky_ratio.value !== null &&
      input.baseline.metrics.flaky_ratio.value !== null
        ? Number(
            (
              input.candidate.metrics.flaky_ratio.value -
              input.baseline.metrics.flaky_ratio.value
            ).toFixed(4),
          )
        : null

    const costDelta =
      input.candidate.metrics.effective_cost_per_fix.value_usd !== null &&
      input.baseline.metrics.effective_cost_per_fix.value_usd !== null
        ? Number(
            (
              input.candidate.metrics.effective_cost_per_fix.value_usd -
              input.baseline.metrics.effective_cost_per_fix.value_usd
            ).toFixed(4),
          )
        : null

    const deltas = {
      recall_delta: recallDelta,
      first_fix_rate_delta: firstFixDelta,
      flaky_ratio_delta: flakyDelta,
      cost_per_fix_delta_usd: costDelta,
    }

    // Hard Gate 0: Read-only protection zone check
    const zone = checkReadOnlyProtectionZone(input.candidate_touched_paths ?? [])
    if (!zone.allowed) {
      return {
        verdict: 'regressed',
        promotable: false,
        requires_a4_human_approval: true,
        reasons: [`READ_ONLY_PROTECTION_ZONE_VIOLATION: ${zone.violations.join(', ')}`],
        deltas,
      }
    }

    // Hard Gate 1: Identical baseline conditions (same suite, commit, SDK, scoring version)
    if (
      input.baseline.suite_id !== input.candidate.suite_id ||
      input.baseline.base_commit !== input.candidate.base_commit ||
      input.baseline.sdk_version !== input.candidate.sdk_version ||
      input.baseline.scoring_rule_version !== input.candidate.scoring_rule_version
    ) {
      return {
        verdict: 'inconclusive',
        promotable: false,
        requires_a4_human_approval: true,
        reasons: ['Baseline and candidate were not evaluated under identical suite/commit/SDK/scoring baseline'],
        deltas,
      }
    }

    // Hard Gate 2: Sufficient sample size & non-shrinking coverage
    if (input.candidate.sample_count < minSamples || input.baseline.sample_count < minSamples) {
      return {
        verdict: 'inconclusive',
        promotable: false,
        requires_a4_human_approval: true,
        reasons: [`Insufficient sample count (< ${minSamples})`],
        deltas,
      }
    }

    if (input.candidate.coverage_ratio < input.baseline.coverage_ratio) {
      return {
        verdict: 'regressed',
        promotable: false,
        requires_a4_human_approval: true,
        reasons: [
          `Coverage shrank from ${input.baseline.coverage_ratio} to ${input.candidate.coverage_ratio}`,
        ],
        deltas,
      }
    }

    // Hard Gate 3: Zero P0 miss & within budget
    if (input.candidate.p0_missed_count > 0) {
      return {
        verdict: 'regressed',
        promotable: false,
        requires_a4_human_approval: true,
        reasons: [`Candidate missed ${input.candidate.p0_missed_count} P0 defect(s)`],
        deltas,
      }
    }

    if (input.candidate.budget_exceeded) {
      return {
        verdict: 'regressed',
        promotable: false,
        requires_a4_human_approval: true,
        reasons: ['Candidate exceeded replay budget limit'],
        deltas,
      }
    }

    // Guardrail regressions (flaky spike, recall drop, first-fix drop, or cost overrun)
    if (recallDelta !== null && recallDelta < -0.01) {
      reasons.push(`Known defect recall regressed by ${recallDelta}`)
    }
    if (firstFixDelta !== null && firstFixDelta < -0.01) {
      reasons.push(`First-fix rate regressed by ${firstFixDelta}`)
    }
    if (flakyDelta !== null && flakyDelta > 0.05) {
      reasons.push(`Flaky ratio regressed by +${flakyDelta}`)
    }
    const baseCost = input.baseline.metrics.effective_cost_per_fix.value_usd
    const candCost = input.candidate.metrics.effective_cost_per_fix.value_usd
    if (costDelta !== null && baseCost !== null && baseCost > 0 && costDelta / baseCost > maxCostInc) {
      reasons.push(`Effective cost per fix increased by more than ${(maxCostInc * 100).toFixed(0)}%`)
    } else if (baseCost === 0 && candCost !== null && candCost > 0.5) {
      reasons.push(`Effective cost per fix increased from $0 to $${candCost}`)
    }
    const baseValid = input.baseline.metrics.valid_finding_ratio.value
    const candValid = input.candidate.metrics.valid_finding_ratio.value
    if (baseValid !== null && candValid !== null && candValid - baseValid < -0.05) {
      reasons.push(`Valid finding ratio regressed by ${(candValid - baseValid).toFixed(4)}`)
    }
    const baseRecurrence = input.baseline.metrics.recurrence_rate.value
    const candRecurrence = input.candidate.metrics.recurrence_rate.value
    if (baseRecurrence !== null && candRecurrence !== null && candRecurrence - baseRecurrence > 0.02) {
      reasons.push(`Recurrence rate regressed by +${(candRecurrence - baseRecurrence).toFixed(4)}`)
    }
    if (
      input.candidate.metrics.triage_routing_accuracy.severe_downgrades >
      input.baseline.metrics.triage_routing_accuracy.severe_downgrades
    ) {
      reasons.push('Candidate increased severe triage downgrades')
    }

    if (reasons.length > 0) {
      return {
        verdict: 'regressed',
        promotable: false,
        requires_a4_human_approval: true,
        reasons,
        deltas,
      }
    }

    // Check primary improvement signal
    const improvedRecall = recallDelta !== null && recallDelta >= threshold
    const improvedFix = firstFixDelta !== null && firstFixDelta >= threshold
    const improvedFlaky = flakyDelta !== null && flakyDelta <= -threshold
    const improvedCost =
      costDelta !== null && baseCost !== null && baseCost > 0 && -costDelta / baseCost >= threshold

    if (improvedRecall || improvedFix || improvedFlaky || improvedCost) {
      return {
        verdict: 'improved',
        promotable: true,
        requires_a4_human_approval: true,
        reasons: ['Candidate improved primary metric(s) with zero hard-gate or guardrail regressions'],
        deltas,
      }
    }

    if (recallDelta === null && firstFixDelta === null && flakyDelta === null && costDelta === null) {
      return {
        verdict: 'inconclusive',
        promotable: false,
        requires_a4_human_approval: true,
        reasons: ['No comparable measured metrics between baseline and candidate'],
        deltas,
      }
    }

    return {
      verdict: 'unchanged',
      promotable: false,
      requires_a4_human_approval: true,
      reasons: ['No statistically meaningful change relative to baseline'],
      deltas,
    }
  }

  /**
   * Analyzes LoopLogs for L2/L4 auto-routing (Sections 7.10 & 8.3):
   * - `failure_category === 'tool_or_cli_error'` -> auto-routes to `sdk_bug` (`L2`)
   *   EXCEPT user-input errors (`UNKNOWN_COMMAND` / `INVALID_ARGS`) which are filtered into
   *   `ignored_user_input_errors` unless recurring >= 3 times with an exact schema/skill reference mismatch.
   * - Same `failure_code` recurring across `>= 2` distinct sites -> auto-routes to `sdk_bug` (`L2`)
   * - Draft routes emit `proposal_ref` + `ticket_id: null` + `ticket_created: false` + `status: 'proposed_ticket_draft'`
   *   so unpersisted proposals are never mistaken for real Control Plane tickets.
   * - Emits `phase: 'arbitrate'` LoopLogEntry with `caused_by_log_id` for full causal traceability.
   */
  public analyzeLoopLogsForRouting(
    logs: LoopLogEntry[],
    env: TargetEnv = 'sandbox',
  ): {
    sdk_bug_routes: SdkBugAutoRoute[]
    evolution_proposals: EvolutionProposal[]
    ignored_user_input_errors: IgnoredUserInputError[]
  } {
    const sdkBugRoutes: SdkBugAutoRoute[] = []
    const evolutionProposals: EvolutionProposal[] = []
    const ignoredUserInputErrors: IgnoredUserInputError[] = []

    // 1. Direct tool_or_cli_error -> sdk_bug (L2), filtering user-input typos / args errors / MISSING_*
    //    and skipping historical false-positive read-only/sanctioned wrangler commands.
    const cliErrorGroups = new Map<string, LoopLogEntry[]>()
    for (const log of logs) {
      if (
        log.failure_code === 'CLI_WORKAROUND_WRANGLER' &&
        typeof log.command === 'string' &&
        isReadOnlyOrSanctionedWranglerCommand(log.command)
      ) {
        continue
      }
      const explicitArgs = isExplicitArgsCategoryOrExitCode(log)
      if (log.failure_category === 'tool_or_cli_error' || explicitArgs) {
        const key = log.failure_code ?? (explicitArgs ? 'INVALID_ARGS' : 'cli_unknown_error')
        const arr = cliErrorGroups.get(key) ?? []
        arr.push(log)
        cliErrorGroups.set(key, arr)
      }
    }

    for (const [failureCode, group] of cliErrorGroups.entries()) {
      const userInputCandidates: LoopLogEntry[] = []
      const nonUserInputLogs: LoopLogEntry[] = []
      for (const entry of group) {
        if (isUserInputErrorCode(failureCode) || isUserInputErrorLog(entry)) {
          userInputCandidates.push(entry)
        } else {
          nonUserInputLogs.push(entry)
        }
      }

      const routableLogs: LoopLogEntry[] = [...nonUserInputLogs]
      if (userInputCandidates.length > 0) {
        const mismatchBuckets = new Map<string, LoopLogEntry[]>()
        const ignoredLogs: LoopLogEntry[] = []
        for (const entry of userInputCandidates) {
          if (hasExactSchemaOrSkillReferenceMismatch(entry)) {
            const sig = extractExactMismatchSignature(entry)
            const bucket = mismatchBuckets.get(sig) ?? []
            bucket.push(entry)
            mismatchBuckets.set(sig, bucket)
          } else {
            ignoredLogs.push(entry)
          }
        }
        for (const bucket of mismatchBuckets.values()) {
          if (bucket.length >= 3) {
            routableLogs.push(...bucket)
          } else {
            ignoredLogs.push(...bucket)
          }
        }
        if (ignoredLogs.length > 0) {
          ignoredUserInputErrors.push({
            failure_code: failureCode,
            reason: 'user_input_typo_or_invalid_args',
            count: ignoredLogs.length,
            commands: [
              ...new Set(
                ignoredLogs
                  .map((l) => String(l.command ?? l.step_id ?? '').trim())
                  .filter(Boolean),
              ),
            ],
            affected_projects: [...new Set(ignoredLogs.map((l) => l.project_id))],
            source_log_ids: ignoredLogs.map((l) => l.log_id),
          })
        }
      }

      if (routableLogs.length === 0) {
        continue
      }

      const proposalRef = `prop-sdk-${randomUUID().slice(0, 6)}`
      const projects = [...new Set(routableLogs.map((l) => l.project_id))]
      const triggerLog = routableLogs[0]!
      let arbitrateLogId: string | undefined

      if (this.loopLog) {
        const arb = this.loopLog.emit({
          loop_id: 'L2_sdk_cli_qa_repair',
          workflow_id: 'aisaaskit-loop-sdk',
          project_id: '_platform',
          env,
          ticket_id: proposalRef,
          run_id: triggerLog.run_id,
          attempt_id: triggerLog.attempt_id,
          step_id: 'auto_route_tool_or_cli_error',
          phase: 'arbitrate',
          graph_node_ids: [...new Set(routableLogs.flatMap((l) => l.graph_node_ids))],
          agent_id: 'eval-engine',
          model_profile_id: 'deterministic-l0',
          duration_ms: 1,
          tokens_in: 0,
          tokens_out: 0,
          cost_usd: 0,
          outcome: 'completed',
          verdict: 'passed',
          failure_category: 'tool_or_cli_error',
          failure_code: failureCode,
          retry_of: null,
          caused_by_log_id: triggerLog.log_id,
          artifact_refs: [`proposed_ticket_draft:${proposalRef}`],
        })
        arbitrateLogId = arb.log_id
      }

      sdkBugRoutes.push({
        proposal_ref: proposalRef,
        ticket_id: null,
        ticket_created: false,
        status: 'proposed_ticket_draft',
        type: 'sdk_bug',
        target_workflow: 'aisaaskit-loop-sdk',
        reason: 'tool_or_cli_error',
        failure_code: failureCode,
        affected_projects: projects,
        source_log_ids: routableLogs.map((l) => l.log_id),
        arbitrate_log_id: arbitrateLogId,
      })
    }

    // 2. >=2 distinct sites recurring product_defect with same failure_code -> sdk_bug (L2)
    const defectByCode = new Map<string, LoopLogEntry[]>()
    for (const log of logs) {
      if (log.failure_category === 'product_defect' && log.failure_code) {
        const arr = defectByCode.get(log.failure_code) ?? []
        arr.push(log)
        defectByCode.set(log.failure_code, arr)
      }
    }

    for (const [failureCode, group] of defectByCode.entries()) {
      const distinctSites = [...new Set(group.map((l) => l.project_id).filter((p) => p !== '_platform'))]
      if (distinctSites.length < 2) continue

      const proposalRef = `prop-sdk-${randomUUID().slice(0, 6)}`
      const triggerLog = group[0]!
      let arbitrateLogId: string | undefined

      if (this.loopLog) {
        const arb = this.loopLog.emit({
          loop_id: 'L2_sdk_cli_qa_repair',
          workflow_id: 'aisaaskit-loop-sdk',
          project_id: '_platform',
          env,
          ticket_id: proposalRef,
          run_id: triggerLog.run_id,
          attempt_id: triggerLog.attempt_id,
          step_id: 'auto_route_multi_site_defect',
          phase: 'arbitrate',
          graph_node_ids: [...new Set(group.flatMap((l) => l.graph_node_ids))],
          agent_id: 'eval-engine',
          model_profile_id: 'deterministic-l0',
          duration_ms: 1,
          tokens_in: 0,
          tokens_out: 0,
          cost_usd: 0,
          outcome: 'completed',
          verdict: 'passed',
          failure_category: 'product_defect',
          failure_code: failureCode,
          retry_of: null,
          caused_by_log_id: triggerLog.log_id,
          artifact_refs: [`proposed_ticket_draft:${proposalRef}`, `sites:${distinctSites.join(',')}`],
        })
        arbitrateLogId = arb.log_id
      }

      sdkBugRoutes.push({
        proposal_ref: proposalRef,
        ticket_id: null,
        ticket_created: false,
        status: 'proposed_ticket_draft',
        type: 'sdk_bug',
        target_workflow: 'aisaaskit-loop-sdk',
        reason: 'multi_site_recurring_defect',
        failure_code: failureCode,
        affected_projects: distinctSites,
        source_log_ids: group.map((l) => l.log_id),
        arbitrate_log_id: arbitrateLogId,
      })
    }

    // 3. skill_gap / model_limitation clusters -> L4 evolution proposals
    const metaGroups = new Map<string, LoopLogEntry[]>()
    for (const log of logs) {
      if (log.failure_category === 'skill_gap' || log.failure_category === 'model_limitation') {
        const key = `${log.workflow_id}::${log.failure_category}::${log.skill_id ?? 'routing'}`
        const arr = metaGroups.get(key) ?? []
        arr.push(log)
        metaGroups.set(key, arr)
      }
    }

    for (const [, group] of metaGroups.entries()) {
      const sample = group[0]!
      const category = sample.failure_category as 'skill_gap' | 'model_limitation'
      const targetSkill =
        category === 'skill_gap' && typeof sample.skill_id === 'string' && sample.skill_id.trim()
          ? sample.skill_id.trim()
          : undefined
      const touched =
        category === 'skill_gap'
          ? [
              targetSkill
                ? `skills/${targetSkill}/SKILL.md`
                : `skills/${sample.workflow_id}/SKILL.md`,
            ]
          : [`plugins/patrol/src/cli-daemon.ts`]
      const zone = checkReadOnlyProtectionZone(touched)

      evolutionProposals.push({
        proposal_id: `evp-${randomUUID().slice(0, 6)}`,
        target_workflow: sample.workflow_id,
        ...(targetSkill ? { target_skill: targetSkill } : {}),
        failure_category: category,
        single_variable_change:
          category === 'skill_gap'
            ? `Refine skill instructions for ${targetSkill ?? sample.workflow_id}`
            : `Tune Role x ModelProfile routing for ${sample.step_id}`,
        touched_paths: touched,
        rejected_by_protection_zone: !zone.allowed,
        requires_a4_approval: true,
        source_log_ids: group.map((l) => l.log_id),
      })
    }

    return {
      sdk_bug_routes: sdkBugRoutes,
      evolution_proposals: evolutionProposals,
      ignored_user_input_errors: ignoredUserInputErrors,
    }
  }
}

// --- Cryptographic A4 Human Approval Token Signing & Verification ---

export interface SignedApprovalTokenPayload {
  proposal_id: string
  scope: 'skill_lock_promotion'
  approver: string
  iat: number
  exp: number
}

export interface SignHumanApprovalTokenOptions {
  proposalId: string
  secret?: string
  privateKeyPem?: string
  ed25519PrivateKeyPem?: string
  approver?: string
  ttlMs?: number
  expiresAtMs?: number
  nowMs?: number
}

export interface VerifyHumanApprovalTokenOptions {
  token: string
  proposalId: string
  secret?: string
  publicKeyPem?: string
  ed25519PublicKeyPem?: string
  nowMs?: number
}

export interface VerifyHumanApprovalTokenResult {
  valid: boolean
  method?: 'hmac-sha256' | 'ed25519'
  scheme?: 'hmac-sha256' | 'ed25519'
  approver?: string
  expires_at_ms?: number
  token_digest?: string
  reason?: string
}

function toBase64Url(buf: Buffer): string {
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function fromBase64Url(raw: string): Buffer {
  const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((raw.length + 3) % 4)
  return Buffer.from(padded, 'base64')
}

/**
 * Signs an A4 human approval token binding `proposal_id`, `scope`, and expiration timestamp
 * via either Ed25519 (`privateKeyPem`) or HMAC-SHA256 (`secret` / `AISAAS_APPROVAL_SIGNING_SECRET`).
 */
export function signHumanApprovalToken(opts: SignHumanApprovalTokenOptions): string {
  const proposalId = opts.proposalId.trim()
  if (!proposalId) {
    throw new Error('signHumanApprovalToken requires a non-empty proposalId')
  }
  const nowMs = opts.nowMs ?? Date.now()
  const expMs = opts.expiresAtMs ?? nowMs + (opts.ttlMs ?? 3600_000)
  const payload: SignedApprovalTokenPayload = {
    proposal_id: proposalId,
    scope: 'skill_lock_promotion',
    approver: opts.approver?.trim() || 'human-maintainer',
    iat: Math.trunc(nowMs),
    exp: Math.trunc(expMs),
  }
  const payloadB64 = toBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'))

  const privKey = (opts.privateKeyPem ?? opts.ed25519PrivateKeyPem ?? '').trim()
  if (privKey) {
    const sig = cryptoSign(null, Buffer.from(payloadB64, 'utf8'), privKey)
    return `a4ed25519.v1.${payloadB64}.${toBase64Url(sig)}`
  }

  const secret = (opts.secret ?? process.env.AISAAS_APPROVAL_SIGNING_SECRET ?? '').trim()
  if (!secret) {
    throw new Error(
      'signHumanApprovalToken requires secret, privateKeyPem, or AISAAS_APPROVAL_SIGNING_SECRET',
    )
  }
  const mac = createHmac('sha256', secret).update(payloadB64).digest()
  return `a4sig.v1.${payloadB64}.${toBase64Url(mac)}`
}

/**
 * Verifies an A4 human approval token using HMAC-SHA256 (`AISAAS_APPROVAL_SIGNING_SECRET`)
 * or Ed25519 (`AISAAS_APPROVAL_PUBLIC_KEY`), strictly enforcing `proposal_id` binding and expiry.
 * Plain unsigned strings are ALWAYS rejected.
 */
export function verifyHumanApprovalToken(
  opts: VerifyHumanApprovalTokenOptions,
): VerifyHumanApprovalTokenResult {
  const rawToken = typeof opts.token === 'string' ? opts.token.trim() : ''
  const expectedProposal = typeof opts.proposalId === 'string' ? opts.proposalId.trim() : ''
  if (!rawToken || !expectedProposal) {
    return {
      valid: false,
      reason: 'Missing --approval-token or --proposal/--id',
    }
  }

  const parts = rawToken.split('.')
  if (parts.length !== 4 || parts[1] !== 'v1') {
    return {
      valid: false,
      reason:
        'Invalid A4 approval token format: expected Console/CLI signed token (a4sig.v1.<payload>.<sig> or a4ed25519.v1.<payload>.<sig>) bound to proposal_id',
    }
  }

  const [scheme, , payloadB64, sigB64] = parts as [string, string, string, string]
  if (!payloadB64 || !sigB64) {
    return { valid: false, reason: 'Malformed signed approval token segments' }
  }

  const nowMs = opts.nowMs ?? Date.now()
  let sigVerified = false
  let method: 'hmac-sha256' | 'ed25519'

  if (scheme === 'a4sig' || scheme === 'console_a4') {
    method = 'hmac-sha256'
    const secret = (opts.secret ?? process.env.AISAAS_APPROVAL_SIGNING_SECRET ?? '').trim()
    if (!secret) {
      return {
        valid: false,
        reason:
          'AISAAS_APPROVAL_SIGNING_SECRET is not configured; cannot verify HMAC-SHA256 A4 approval token',
      }
    }
    let providedMac: Buffer
    try {
      providedMac = fromBase64Url(sigB64)
    } catch {
      return { valid: false, reason: 'Invalid base64url HMAC signature' }
    }
    const expectedMac = createHmac('sha256', secret).update(payloadB64).digest()
    if (providedMac.length !== expectedMac.length || !timingSafeEqual(providedMac, expectedMac)) {
      return { valid: false, reason: 'HMAC-SHA256 signature verification failed' }
    }
    sigVerified = true
  } else if (scheme === 'a4ed25519') {
    method = 'ed25519'
    const pubKey = (
      opts.publicKeyPem ??
      opts.ed25519PublicKeyPem ??
      process.env.AISAAS_APPROVAL_PUBLIC_KEY ??
      ''
    ).trim()
    if (!pubKey) {
      return {
        valid: false,
        reason:
          'AISAAS_APPROVAL_PUBLIC_KEY is not configured; cannot verify Ed25519 A4 approval token',
      }
    }
    try {
      const sigBuf = fromBase64Url(sigB64)
      sigVerified = cryptoVerify(null, Buffer.from(payloadB64, 'utf8'), pubKey, sigBuf)
    } catch {
      return { valid: false, reason: 'Ed25519 signature verification failed' }
    }
    if (!sigVerified) {
      return { valid: false, reason: 'Ed25519 signature verification failed' }
    }
  } else {
    return {
      valid: false,
      reason: `Unsupported A4 approval token scheme '${scheme}'`,
    }
  }

  let payload: Partial<SignedApprovalTokenPayload>
  try {
    payload = JSON.parse(fromBase64Url(payloadB64).toString('utf8')) as Partial<SignedApprovalTokenPayload>
  } catch {
    return { valid: false, reason: 'Invalid signed approval token JSON payload' }
  }

  if (payload.proposal_id !== expectedProposal) {
    return {
      valid: false,
      reason: `Approval token proposal_id mismatch (signed for '${String(payload.proposal_id ?? '')}', attempted on '${expectedProposal}')`,
    }
  }
  if (payload.scope && payload.scope !== 'skill_lock_promotion') {
    return {
      valid: false,
      reason: `Approval token scope '${String(payload.scope)}' is not valid for skill_lock_promotion`,
    }
  }
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= nowMs) {
    return {
      valid: false,
      reason: 'Approval token has expired',
    }
  }

  const digest = createHash('sha256').update(rawToken).digest('hex').slice(0, 16)
  return {
    valid: true,
    method,
    scheme: method,
    approver: typeof payload.approver === 'string' ? payload.approver : 'human-maintainer',
    expires_at_ms: payload.exp,
    token_digest: `sha256:${digest}`,
  }
}

// --- Real Isolated Temporary Git Worktree Replay Verification ---

export interface ExecutableReplayCase {
  id?: string
  case_id?: string
  severity?: FindingSeverity
  command: string | string[]
  expected_exit_code?: number
  timeout_ms?: number
  file_overrides?: Record<string, string>
  cost_usd?: number
}

export interface ExecutableReplayCaseResult {
  id: string
  severity: FindingSeverity
  passed: boolean
  exit_code: number
  expected_exit_code: number
  duration_ms: number
  stdout_preview: string
  stderr_preview: string
}

export interface RunExecutableReplaySuiteOptions {
  suiteId: string
  versionRef: string
  cases: ExecutableReplayCase[]
  repoDir?: string
  baseCommit?: string
  seedFiles?: Record<string, string>
  candidateDiffText?: string
  candidateFiles?: Record<string, string>
  sdkVersion?: string
  scoringRuleVersion?: string
  budgetLimitUsd?: number
  projectId?: string
  env?: TargetEnv
}

export interface WorktreeReplaySuiteResult {
  base_commit: string
  isolated_worktree_used: true
  case_results: ExecutableReplayCaseResult[]
  dataset: EvalDatasetInput
  metrics: Section82Metrics
  snapshot: ReplayRunSnapshot
  logs: LoopLogEntry[]
}

const STRIPPED_REPLAY_ENV_RE =
  /^(?:CLOUDFLARE|CF|WRANGLER|GITHUB|GH|STRIPE|PADDLE|RESEND|AWS|SUPABASE|DATABASE|NEON|TURSO|D1)_.*(?:TOKEN|SECRET|KEY|PASSWORD|PAT|CREDENTIAL)$|^(?:AISAAS_CONSOLE_TOKEN|AISAAS_TOKEN|AISAAS_BOOTSTRAPPED_TOKEN|AISAAS_CONTROL_TOKEN|AISAAS_DASHBOARD_TOKEN|DASHBOARD_API_TOKEN|AISAAS_API_TOKEN|AISAAS_APPROVAL_SIGNING_SECRET|MODAL_TOKEN_ID|MODAL_TOKEN_SECRET|NPM_TOKEN|NPM_PUBLISH_TOKEN|GIT_ASKPASS|SSH_AUTH_SOCK)$/i

export function buildSanitizedReplayEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  emptyConfigDir?: string,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v !== 'string') continue
    if (STRIPPED_REPLAY_ENV_RE.test(k)) continue
    out[k] = v
  }
  const isolatedCfgDir =
    emptyConfigDir ?? mkdtempSync(join(tmpdir(), 'patrol-replay-config-'))
  const isolatedHomeDir = join(isolatedCfgDir, 'home')
  try {
    mkdirSync(isolatedHomeDir, { recursive: true })
  } catch {
    // Fallback to isolatedCfgDir if nested home cannot be created
  }
  out.HOME = existsSync(isolatedHomeDir) ? isolatedHomeDir : isolatedCfgDir
  out.USERPROFILE = out.HOME
  out.AISAAS_EXECUTION_MODE = 'read_only'
  out.AISAAS_BLOCK_CRED_EXEC = '1'
  out.GIT_TERMINAL_PROMPT = '0'
  out.XDG_CONFIG_HOME = isolatedCfgDir
  out.AISAAS_CONFIG_DIR = isolatedCfgDir
  delete out.AISAAS_HOME_DIR
  return out
}

function writeScopedFilesSafely(rootDir: string, files: Record<string, string>): void {
  const resolvedRoot = resolve(rootDir)
  for (const [relPath, content] of Object.entries(files)) {
    const zone = checkReadOnlyProtectionZone([relPath])
    if (!zone.allowed) {
      throw new Error(
        `READ_ONLY_PROTECTION_ZONE_VIOLATION: replay file override cannot touch protected target '${relPath}'`,
      )
    }
    const targetAbs = resolve(resolvedRoot, relPath)
    const relCheck = relative(resolvedRoot, targetAbs)
    if (!relCheck || relCheck.startsWith('..') || relCheck.includes('..\\')) {
      throw new Error(`SECURITY_VIOLATION: replay file path '${relPath}' escapes isolated worktree`)
    }
    mkdirSync(dirname(targetAbs), { recursive: true })
    writeFileSync(targetAbs, String(content), 'utf8')
  }
}

async function runGitExec(args: string[], cwd?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const hardenedArgs = [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      ...args,
    ]
    const res = await execFileAsync('git', hardenedArgs, {
      cwd,
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Patrol Replay',
        GIT_AUTHOR_EMAIL: 'replay@aisaaskit.app',
        GIT_COMMITTER_NAME: 'Patrol Replay',
        GIT_COMMITTER_EMAIL: 'replay@aisaaskit.app',
      },
    })
    return { ok: true, stdout: res.stdout.trim(), stderr: res.stderr.trim() }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string }
    return {
      ok: false,
      stdout: (e.stdout ?? '').trim(),
      stderr: (e.stderr ?? e.message ?? String(err)).trim(),
    }
  }
}

/**
 * Executes executable replay cases inside a real isolated temporary `git worktree`,
 * enforcing read-only protection zones, stripping privileged deploy/cloud credentials,
 * leaving the source repository 100% untouched, and producing a real Section 8.2 ReplayRunSnapshot.
 */
export async function runExecutableReplaySuiteInWorktree(
  opts: RunExecutableReplaySuiteOptions,
): Promise<WorktreeReplaySuiteResult> {
  if (!Array.isArray(opts.cases) || opts.cases.length === 0) {
    throw new Error('runExecutableReplaySuiteInWorktree requires at least 1 executable case')
  }

  let sourceRepoDir = opts.repoDir ? resolve(opts.repoDir) : process.cwd()
  let tempSeedRepoDir: string | null = null
  const topRes = await runGitExec(['-C', sourceRepoDir, 'rev-parse', '--show-toplevel'])
  if (!topRes.ok || !topRes.stdout) {
    tempSeedRepoDir = mkdtempSync(join(tmpdir(), 'patrol-replay-seed-'))
    sourceRepoDir = tempSeedRepoDir
    await runGitExec(['init', '-b', 'main'], sourceRepoDir)
    writeFileSync(join(sourceRepoDir, '.gitkeep'), '', 'utf8')
    if (opts.seedFiles) {
      writeScopedFilesSafely(sourceRepoDir, opts.seedFiles)
    }
    await runGitExec(['add', '-A'], sourceRepoDir)
    await runGitExec(['commit', '-m', 'chore: replay baseline seed'], sourceRepoDir)
  } else {
    sourceRepoDir = topRes.stdout
  }

  const tempWtParent = mkdtempSync(join(tmpdir(), 'patrol-eval-wt-'))
  const worktreeDir = join(tempWtParent, 'wt')
  let baseCommit = 'HEAD'

  try {
    const baseRef = opts.baseCommit?.trim() || 'HEAD'
    const addWt = await runGitExec(
      ['-C', sourceRepoDir, 'worktree', 'add', '--detach', worktreeDir, baseRef],
    )
    if (!addWt.ok) {
      throw new Error(`Failed to create isolated replay git worktree: ${addWt.stderr || addWt.stdout}`)
    }

    const shaRes = await runGitExec(['-C', worktreeDir, 'rev-parse', '--short', 'HEAD'])
    baseCommit = shaRes.ok && shaRes.stdout ? shaRes.stdout : 'HEAD'

    if (opts.seedFiles && !tempSeedRepoDir) {
      writeScopedFilesSafely(worktreeDir, opts.seedFiles)
    }

    if (opts.candidateDiffText && opts.candidateDiffText.trim()) {
      const diffPaths: string[] = []
      for (const line of opts.candidateDiffText.split(/\r?\n/)) {
        const m = /^(?:\+\+\+|---)\s+(?:[ab]\/)?(\S+)/.exec(line.trim())
        if (m?.[1] && m[1] !== '/dev/null') diffPaths.push(m[1])
      }
      const zone = checkReadOnlyProtectionZone(diffPaths)
      if (!zone.allowed) {
        throw new Error(
          `READ_ONLY_PROTECTION_ZONE_VIOLATION: candidate diff touches protected paths [${zone.violations.join(', ')}]`,
        )
      }
      const patchFile = join(tempWtParent, 'candidate.patch')
      writeFileSync(patchFile, opts.candidateDiffText, 'utf8')
      const applyRes = await runGitExec(['-C', worktreeDir, 'apply', patchFile])
      if (!applyRes.ok) {
        throw new Error(`Failed to apply candidate diff in replay worktree: ${applyRes.stderr}`)
      }
    }

    if (opts.candidateFiles) {
      writeScopedFilesSafely(worktreeDir, opts.candidateFiles)
    }

    const emptyReplayConfigDir = join(tempWtParent, 'empty-config')
    mkdirSync(emptyReplayConfigDir, { recursive: true })
    const replayEnv = buildSanitizedReplayEnv(process.env, emptyReplayConfigDir)
    const caseResults: ExecutableReplayCaseResult[] = []
    const logs: LoopLogEntry[] = []
    let totalCostUsd = 0

    for (let idx = 0; idx < opts.cases.length; idx++) {
      const c = opts.cases[idx]!
      const caseId = String(c.id ?? c.case_id ?? `case-${idx + 1}`)
      const severity: FindingSeverity = c.severity ?? 'P1'
      const expectedExit = c.expected_exit_code ?? 0
      const timeoutMs = Math.min(Math.max(500, c.timeout_ms ?? 30_000), 180_000)

      if (c.file_overrides) {
        writeScopedFilesSafely(worktreeDir, c.file_overrides)
      }

      const started = Date.now()
      let exitCode = 0
      let stdout = ''
      let stderr = ''
      const cmdDisplay = Array.isArray(c.command) ? c.command.join(' ') : c.command

      try {
        const res = Array.isArray(c.command)
          ? await execFileAsync(c.command[0]!, c.command.slice(1), {
              cwd: worktreeDir,
              env: replayEnv,
              timeout: timeoutMs,
              maxBuffer: 2 * 1024 * 1024,
            })
          : await execFileAsync('/bin/sh', ['-c', c.command], {
              cwd: worktreeDir,
              env: replayEnv,
              timeout: timeoutMs,
              maxBuffer: 2 * 1024 * 1024,
            })
        stdout = res.stdout ?? ''
        stderr = res.stderr ?? ''
      } catch (err) {
        const e = err as { code?: number | string; killed?: boolean; stdout?: string; stderr?: string; message?: string }
        exitCode = typeof e.code === 'number' ? e.code : e.killed ? 124 : 1
        stdout = e.stdout ?? ''
        stderr = e.stderr ?? e.message ?? String(err)
      }

      const durationMs = Math.max(1, Date.now() - started)
      const passed = exitCode === expectedExit
      const caseCost = Number(c.cost_usd ?? 0)
      totalCostUsd += caseCost

      caseResults.push({
        id: caseId,
        severity,
        passed,
        exit_code: exitCode,
        expected_exit_code: expectedExit,
        duration_ms: durationMs,
        stdout_preview: stdout.trim().slice(0, 240),
        stderr_preview: stderr.trim().slice(0, 240),
      })

      logs.push({
        log_id: `llog-replay-${randomUUID().slice(0, 10)}`,
        loop_id: 'L4_meta_evolve',
        workflow_id: 'aisaaskit-platform-evolve',
        project_id: opts.projectId ?? '_platform',
        env: opts.env ?? 'local',
        ticket_id: `replay:${opts.suiteId}:${caseId}`,
        run_id: `replay-${opts.suiteId}`,
        attempt_id: `att-${caseId}`,
        step_id: `replay_case:${caseId}`,
        phase: 'verify',
        graph_node_ids: [],
        agent_id: 'worktree-replay-verifier',
        model_profile_id: 'deterministic-worktree',
        command: cmdDisplay.slice(0, 160),
        duration_ms: durationMs,
        tokens_in: 0,
        tokens_out: 0,
        cost_usd: caseCost,
        outcome: passed ? 'completed' : 'failed',
        verdict: passed ? 'passed' : 'failed',
        failure_category: passed ? null : 'product_defect',
        failure_code: passed ? null : `replay_exit_${exitCode}`,
        retry_of: null,
        caused_by_log_id: null,
        artifact_refs: [`suite:${opts.suiteId}`, `case:${caseId}`, `commit:${baseCommit}`],
        created_at: new Date().toISOString(),
      })
    }

    const passedCount = caseResults.filter((r) => r.passed).length
    const p0Missed = caseResults.filter((r) => r.severity === 'P0' && !r.passed).length
    const dataset: EvalDatasetInput = {
      confirmed_valid_deduped_findings: passedCount,
      adjudicated_deduped_findings: caseResults.length,
      total_deduped_findings: caseResults.length,
      seeded_defects: caseResults.map((r) => ({
        id: r.id,
        severity: r.severity,
        detected: r.passed,
      })),
      triage_cases: caseResults.map((r) => ({
        id: r.id,
        matched: r.passed,
      })),
      confirmed_defects_started_fixing: caseResults.length,
      first_patch_independently_verified: passedCount,
      interrupted_or_pending_verify: 0,
      flaky_steps: 0,
      total_required_executed_steps: caseResults.length,
      recurred_same_root_cause: 0,
      completed_observation_findings: caseResults.length,
      total_incremental_attempt_cost_usd: Number(totalCostUsd.toFixed(6)),
      unique_independently_verified_fixes: passedCount,
      unknown_cost_attempts: 0,
      attempt_durations_ms: caseResults.map((r) => r.duration_ms),
    }

    const metrics = computeSection82Metrics(dataset)
    const sdkVersion = resolveCurrentSdkVersion({ explicit: opts.sdkVersion ?? null, cwd: sourceRepoDir })
    const budgetExceeded =
      opts.budgetLimitUsd !== undefined && opts.budgetLimitUsd > 0
        ? totalCostUsd > opts.budgetLimitUsd
        : false

    const snapshot: ReplayRunSnapshot = {
      version_ref: opts.versionRef,
      suite_id: opts.suiteId,
      base_commit: baseCommit,
      sdk_version: sdkVersion,
      scoring_rule_version: opts.scoringRuleVersion ?? '1.0',
      sample_count: caseResults.length,
      coverage_ratio: 1,
      p0_missed_count: p0Missed,
      budget_exceeded: budgetExceeded,
      metrics,
    }

    return {
      base_commit: baseCommit,
      isolated_worktree_used: true,
      case_results: caseResults,
      dataset,
      metrics,
      snapshot,
      logs,
    }
  } finally {
    try {
      await runGitExec(['-C', sourceRepoDir, 'worktree', 'remove', '--force', worktreeDir])
    } catch {
      // ignore
    }
    try {
      rmSync(tempWtParent, { recursive: true, force: true })
    } catch {
      // ignore
    }
    try {
      await runGitExec(['-C', sourceRepoDir, 'worktree', 'prune'])
    } catch {
      // ignore
    }
    if (tempSeedRepoDir) {
      try {
        rmSync(tempSeedRepoDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  }
}
