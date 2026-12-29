import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import {
  controlApiPath,
  EXIT_CODES,
  type CommandSpec,
  type TargetEnv,
  type Verdict,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { authRequiredError } from '../../../core/auth-required.js'
import {
  createConsoleAuthHttpError,
  formatPlanOrCreditGateError,
  resolveConsoleConnection,
} from '../../../core/console-client.js'
import { CLI_VERSION } from '../../../core/constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../../../core/context-store.js'
import {
  CliExecutionError,
  gateFailedResult,
  makeId,
  okResult,
} from '../../../core/envelope.js'
import { CommandRegistry, type CommandContext } from '../../../core/registry.js'
import { parseYaml } from '../../../core/yaml.js'
import { uploadArtifactToDashboard } from '../../ops/artifacts.js'

// ---------------------------------------------------------------------------
// Locked @aisaaskit/agent/eval Report Contract Types
// ---------------------------------------------------------------------------

export type AgentEvalRawVerdict = 'passed' | 'failed' | 'inconclusive' | 'invalid_judge'
export type AgentEvalCompareVerdict = 'improved' | 'regressed' | 'unchanged' | 'inconclusive'

export interface AgentEvalTotals {
  total: number
  passed: number
  failed: number
  skipped: number
  pass_rate: number
}

export interface AgentEvalCanaryAssertionRecord {
  id?: string
  name: string
  tier?: string
  passed: boolean
  reason?: string
  message?: string
  details?: unknown
  [key: string]: unknown
}

export interface AgentEvalCanaryCaseRecord {
  id: string
  title?: string
  description?: string
  killed: boolean
  failed_assertions?: number
  total_assertions?: number
  reason?: string
  assertions?: AgentEvalCanaryAssertionRecord[]
  [key: string]: unknown
}

export interface AgentEvalCanarySummary {
  total: number
  killed: number
  survived: number
  kill_rate: number
  valid: boolean
  cases: AgentEvalCanaryCaseRecord[]
  results: AgentEvalCanaryCaseRecord[]
}

export interface AgentEvalCostAndLatency {
  total_cost_usd: number
  avg_cost_usd: number
  p50_latency_ms: number
  p95_latency_ms: number
  total_tokens_in: number
  total_tokens_out: number
}

export interface AgentEvalCaseRecord {
  id: string
  name?: string
  title?: string
  passed: boolean
  skipped?: boolean
  canary?: boolean
  prompt?: string
  input?: unknown
  expected?: unknown
  final_text?: string
  finalText?: string
  stop_reason?: string
  stopReason?: string
  tools_called?: string[]
  toolsCalled?: string[]
  cost_usd?: number
  costUsd?: number
  latency_ms?: number
  latencyMs?: number
  tokens_in?: number
  tokensIn?: number
  tokens_out?: number
  tokensOut?: number
  assertions?: Array<{
    name?: string
    passed: boolean
    message?: string
    reason?: string
    details?: unknown
  }>
  error?: string | null
  session?: unknown
  labels?: string[]
  [key: string]: unknown
}

export interface AgentEvalReport {
  schema_version: 1
  suite: string
  suite_version?: string
  scoring_version?: string
  verdict: AgentEvalRawVerdict
  status: 'completed' | 'failed'
  totals: AgentEvalTotals
  canary: AgentEvalCanarySummary
  cost_and_latency: AgentEvalCostAndLatency
  cases: AgentEvalCaseRecord[]
  created_at: string
}

export interface SavedAgentEvalSnapshot extends AgentEvalReport {
  eval_id: string
  project_id: string
  env: TargetEnv
  run_id?: string
  suite_path?: string
  saved_at: string
  source?: 'local' | 'remote'
}

export interface AgentEvalCommonCasesSummary {
  count: number
  ids: string[]
  baseline_passed: number
  baseline_failed: number
  baseline_pass_rate: number | null
  candidate_passed: number
  candidate_failed: number
  candidate_pass_rate: number | null
  passed_delta: number
  failed_delta: number
  pass_rate_delta: number
}

export interface AgentEvalComparisonAlignment {
  suite_match: boolean
  baseline_suite: string
  candidate_suite: string
  suite_version_match: boolean
  baseline_suite_version: string | null
  candidate_suite_version: string | null
  scoring_version_match: boolean
  baseline_scoring_version: string | null
  candidate_scoring_version: string | null
  baseline_canary_valid: boolean
  candidate_canary_valid: boolean
}

export interface AgentEvalComparison {
  baseline_ref: string
  candidate_ref: string
  verdict: AgentEvalCompareVerdict
  comparable: boolean
  promotable: boolean
  incomparability_reasons: string[]
  limitations: string[]
  alignment: AgentEvalComparisonAlignment
  baseline_verdict: AgentEvalRawVerdict
  candidate_verdict: AgentEvalRawVerdict
  baseline_totals: AgentEvalTotals
  candidate_totals: AgentEvalTotals
  common_cases: AgentEvalCommonCasesSummary
  deltas: {
    passed_delta: number
    failed_delta: number
    total_delta: number
    pass_rate_delta: number
    cost_delta_usd: number
    avg_cost_delta_usd: number
    p50_latency_delta_ms: number
    p95_latency_delta_ms: number
  }
  newly_passing: string[]
  newly_failing: string[]
  added_cases: string[]
  removed_cases: string[]
  skipped_cases: string[]
  newly_skipped: string[]
  duplicate_cases: string[]
}

export interface GoldenCaseCandidatePayload {
  source_kind: 'manual'
  source_ref: string
  project_id: string
  env: TargetEnv
  title: string
  input: Record<string, unknown>
  expected: Record<string, unknown>
  labels: string[]
}

// ---------------------------------------------------------------------------
// Project / Path / Auth Helpers
// ---------------------------------------------------------------------------

const EVAL_TIMEOUT_MS = 120_000
const DEFAULT_SUITE_CANDIDATES = ['tests/agent.eval.ts', 'tests/agent.eval.mjs', 'tests/agent.eval.js'] as const

function resolveProjectDir(ctx: CommandContext): string {
  const dirFlag = getStringFlag(ctx.flags, 'dir')
  if (dirFlag) return resolve(ctx.cwd, dirFlag)
  if (ctx.projectDir) return resolve(ctx.projectDir)
  return resolve(ctx.cwd)
}

function inferProjectIdFromDir(dir: string): string {
  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const profile = parseYaml(readFileSync(profilePath, 'utf8'))
      if (typeof profile.project_id === 'string' && profile.project_id.trim().length > 0) {
        return profile.project_id.trim()
      }
    } catch {
      // ignore malformed profile.yaml
    }
  }
  const configPath = resolve(dir, 'aisaas.config.ts')
  if (existsSync(configPath)) {
    try {
      const cfg = readFileSync(configPath, 'utf8')
      const hit = /\bprojectId\s*:\s*['"]([^'"]+)['"]/.exec(cfg)
      if (hit?.[1]?.trim()) return hit[1].trim()
    } catch {
      // ignore unreadable config
    }
  }
  return basename(dir) || 'aisaas-app'
}

function resolveTargetEnvFlag(ctx: CommandContext, defaultEnv: TargetEnv): TargetEnv {
  const raw = (ctx.env ?? getStringFlag(ctx.flags, 'env') ?? defaultEnv).trim().toLowerCase()
  if (raw === 'local' || raw === 'sandbox' || raw === 'production') {
    return raw
  }
  throw new CliExecutionError({
    code: 'INVALID_ENV',
    category: 'args',
    reason: `Invalid --env "${raw}". Expected one of: local, sandbox, production.`,
    exitCode: EXIT_CODES.INVALID_ARGS,
  })
}

function resolveEvalStateDir(projectDir: string): string {
  return resolve(projectDir, '.aisaas', 'state', 'agent-evals')
}

function resolveGoldenCandidatesPath(projectDir: string): string {
  return resolve(projectDir, '.aisaas', 'state', 'golden-candidates.json')
}

interface ControlPlaneConnection {
  baseUrl: string
  token: string
  controlEnv: 'sandbox' | 'production'
  workspaceId?: string
  contextName?: string
  allowInsecureHttp?: boolean
}

function resolveAgentControlConnection(
  ctx: CommandContext,
  env: TargetEnv,
  opts: { requireAuth: boolean },
): ControlPlaneConnection | null {
  const controlEnv: 'sandbox' | 'production' = env === 'production' ? 'production' : 'sandbox'
  const conn = resolveConsoleConnection({
    flags: ctx.flags,
    targetEnv: controlEnv,
    cwd: ctx.cwd,
    allowMissing: !opts.requireAuth,
    requireUrl: opts.requireAuth,
    requireToken: opts.requireAuth,
  })
  if (!conn.baseUrl || !conn.token) {
    return null
  }
  return {
    baseUrl: conn.baseUrl,
    token: conn.token,
    controlEnv,
    workspaceId: conn.workspaceId,
    contextName: conn.contextName,
    allowInsecureHttp: conn.allowInsecureHttp,
  }
}

class AgentEvalHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    public readonly path: string,
    public readonly controlEnv: 'sandbox' | 'production',
    public readonly baseUrl?: string,
  ) {
    const detail =
      typeof body === 'object' && body !== null
        ? String(
            (body as Record<string, unknown>).message ??
              (body as Record<string, unknown>).detail ??
              (body as Record<string, unknown>).error ??
              '',
          )
        : ''
    super(detail ? `AISaaS Console ${path} returned HTTP ${status}: ${detail}` : `AISaaS Console ${path} returned HTTP ${status}`)
    this.name = 'AgentEvalHttpError'
  }
}

async function requestAgentControlApi<T = Record<string, unknown>>(
  conn: ControlPlaneConnection,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<T> {
  const safeBaseUrl = assertSecureConsoleUrl(conn.baseUrl, {
    allowInsecureHttp: conn.allowInsecureHttp,
  })
  if (!conn.token || !conn.token.trim()) {
    throw authRequiredError({
      env: conn.controlEnv,
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
    })
  }
  const activeWorkspace =
    conn.workspaceId ?? resolveActiveWorkspaceId(undefined, { contextName: conn.contextName })
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${conn.token}`,
    'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
    ...(activeWorkspace ? { 'X-Workspace-Id': activeWorkspace } : {}),
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }

  let res: Response
  try {
    res = await fetch(`${safeBaseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    })
  } catch (err) {
    const isTimeout =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    throw new CliExecutionError({
      code: isTimeout ? 'DASHBOARD_TIMEOUT' : 'DASHBOARD_NETWORK_ERROR',
      category: 'remote',
      reason: err instanceof Error ? err.message : String(err),
      exitCode: isTimeout ? EXIT_CODES.TIMEOUT : EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
    })
  }

  const text = await res.text()
  let parsed: unknown = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = text
    }
  }

  if (!res.ok) {
    throw new AgentEvalHttpError(res.status, parsed, path, conn.controlEnv, safeBaseUrl)
  }

  return parsed as T
}

function wrapControlApiError(err: unknown): never {
  if (err instanceof CliExecutionError) throw err
  if (err instanceof AgentEvalHttpError) {
    const gateError = formatPlanOrCreditGateError({
      status: err.status,
      body: err.body,
      consoleUrl: err.baseUrl,
      endpoint: err.path,
      env: err.controlEnv,
    })
    if (gateError) {
      throw gateError
    }
    if (err.status === 401 || err.status === 403) {
      throw createConsoleAuthHttpError({
        status: err.status,
        env: err.controlEnv,
        endpoint: err.path,
        body: err.body,
        consoleUrl: err.baseUrl,
      })
    }
    const exitCode =
      err.status === 409 ? EXIT_CODES.CONTRACT_CONFLICT : EXIT_CODES.EXECUTION_FAILED
    throw new CliExecutionError({
      code: `HTTP_${err.status}`,
      category: 'dashboard_api',
      reason: err.message,
      exitCode,
      retryable: err.status >= 500 || err.status === 429,
      data: err.body,
    })
  }
  throw new CliExecutionError({
    code: 'AGENT_EVAL_REMOTE_ERROR',
    category: 'remote',
    reason: err instanceof Error ? err.message : String(err),
    exitCode: EXIT_CODES.EXECUTION_FAILED,
  })
}

// ---------------------------------------------------------------------------
// Validation & Normalization of AgentEvalReport
// ---------------------------------------------------------------------------

function finiteNumber(val: unknown, fallback = 0): number {
  const n = typeof val === 'number' ? val : Number(val)
  return Number.isFinite(n) ? n : fallback
}

function roundMetric(n: number, decimals = 6): number {
  const factor = 10 ** decimals
  return Math.round(n * factor) / factor
}

function normalizeCanaryCases(rawEntries: unknown[]): AgentEvalCanaryCaseRecord[] {
  return rawEntries
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
    .map((item, idx) => {
      const assertions: AgentEvalCanaryAssertionRecord[] | undefined = Array.isArray(item.assertions)
        ? item.assertions
            .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object' && !Array.isArray(a)))
            .map((a) => ({
              ...a,
              ...(typeof a.id === 'string' ? { id: a.id } : {}),
              name: typeof a.name === 'string' ? a.name : String(a.id ?? 'assertion'),
              ...(typeof a.tier === 'string' ? { tier: a.tier } : {}),
              passed: Boolean(a.passed),
              ...(typeof a.reason === 'string'
                ? { reason: a.reason }
                : typeof a.message === 'string'
                  ? { reason: a.message }
                  : {}),
              ...(a.details !== undefined ? { details: a.details } : {}),
            }))
        : undefined

      const failedAssertions =
        typeof item.failed_assertions === 'number' && Number.isFinite(item.failed_assertions)
          ? item.failed_assertions
          : assertions
            ? assertions.filter((a) => !a.passed).length
            : undefined

      const totalAssertions =
        typeof item.total_assertions === 'number' && Number.isFinite(item.total_assertions)
          ? item.total_assertions
          : assertions
            ? assertions.length
            : undefined

      return {
        ...item,
        id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `canary-${idx + 1}`,
        ...(typeof item.title === 'string' ? { title: item.title } : {}),
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
        killed: Boolean(item.killed),
        ...(failedAssertions !== undefined ? { failed_assertions: failedAssertions } : {}),
        ...(totalAssertions !== undefined ? { total_assertions: totalAssertions } : {}),
        ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
        ...(assertions !== undefined ? { assertions } : {}),
      }
    })
}

export function validateAndNormalizeAgentEvalReport(raw: unknown): AgentEvalReport {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliExecutionError({
      code: 'INVALID_EVAL_REPORT',
      category: 'execution',
      reason: 'Agent eval runner output is not a valid JSON object.',
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      hint: 'Ensure the eval script writes an AgentEvalReport JSON object to AISAAS_AGENT_EVAL_OUT or stdout.',
    })
  }

  const rec = raw as Record<string, unknown>
  const schemaVersion = rec.schema_version ?? 1
  if (schemaVersion !== 1) {
    throw new CliExecutionError({
      code: 'UNSUPPORTED_EVAL_SCHEMA',
      category: 'contract',
      reason: `Unsupported AgentEvalReport schema_version: ${String(schemaVersion)}. Expected 1.`,
      exitCode: EXIT_CODES.CONTRACT_CONFLICT,
    })
  }

  const suite =
    typeof rec.suite_name === 'string' && rec.suite_name.trim()
      ? rec.suite_name.trim()
      : typeof rec.suite === 'string' && rec.suite.trim()
        ? rec.suite.trim()
        : 'agent-eval'
  const suiteVersion =
    typeof rec.suite_version === 'string' && rec.suite_version.trim()
      ? rec.suite_version.trim()
      : undefined
  const scoringVersionCandidate =
    rec.scoring_version ?? rec.grader_version ?? rec.judge_version ?? rec.rubric_version
  const scoringVersion =
    typeof scoringVersionCandidate === 'string' && scoringVersionCandidate.trim()
      ? scoringVersionCandidate.trim()
      : undefined
  const rawCases = Array.isArray(rec.cases) ? (rec.cases as AgentEvalCaseRecord[]) : []

  if (!rec.totals || typeof rec.totals !== 'object' || Array.isArray(rec.totals)) {
    throw new CliExecutionError({
      code: 'INVALID_EVAL_REPORT',
      category: 'execution',
      reason: 'AgentEvalReport is missing required "totals" object.',
      exitCode: EXIT_CODES.EXECUTION_FAILED,
    })
  }
  const rawTotals = rec.totals as Record<string, unknown>
  const nonCanaryCases = rawCases.filter((c) => c && !c.canary)
  const evaluatedCases = nonCanaryCases.filter((c) => !c.skipped)
  const casesPassed = evaluatedCases.filter((c) => c.passed === true).length
  const casesFailed = evaluatedCases.filter((c) => c.passed !== true).length
  const casesSkipped = nonCanaryCases.filter((c) => Boolean(c.skipped)).length

  const declaredTotal = Math.max(0, finiteNumber(rawTotals.total, nonCanaryCases.length))
  const declaredPassed = Math.max(0, finiteNumber(rawTotals.passed, 0))
  const declaredFailed = Math.max(0, finiteNumber(rawTotals.failed, 0))
  const declaredSkipped = Math.max(0, finiteNumber(rawTotals.skipped, casesSkipped))

  const hasCases = nonCanaryCases.length > 0
  const skipped = hasCases ? Math.max(declaredSkipped, casesSkipped) : declaredSkipped
  const passed = hasCases ? casesPassed : declaredPassed
  const failed = hasCases
    ? Math.max(casesFailed, declaredFailed)
    : Math.max(declaredFailed, Math.max(0, declaredTotal - declaredPassed - declaredSkipped))
  const total = hasCases
    ? evaluatedCases.length > 0
      ? Math.max(evaluatedCases.length, passed + failed)
      : declaredTotal
    : Math.max(declaredTotal, passed + failed)
  const allSkipped =
    (nonCanaryCases.length > 0 && evaluatedCases.length === 0) ||
    (total > 0 && passed === 0 && failed === 0 && skipped >= total) ||
    (total === 0 && skipped > 0)
  const passRate =
    allSkipped || total === 0
      ? 0
      : hasCases
        ? roundMetric(passed / total)
        : rawTotals.pass_rate !== undefined && rawTotals.pass_rate !== null
          ? Math.min(finiteNumber(rawTotals.pass_rate, 0), roundMetric(passed / total))
          : roundMetric(passed / total)

  const rawCanary =
    rec.canary && typeof rec.canary === 'object' && !Array.isArray(rec.canary)
      ? (rec.canary as Record<string, unknown>)
      : {}
  const rawCanaryEntries: unknown[] =
    Array.isArray(rawCanary.results) && rawCanary.results.length > 0
      ? rawCanary.results
      : Array.isArray(rawCanary.cases) && rawCanary.cases.length > 0
        ? rawCanary.cases
        : Array.isArray(rawCanary.results)
          ? rawCanary.results
          : Array.isArray(rawCanary.cases)
            ? rawCanary.cases
            : []
  const canaryCases = normalizeCanaryCases(rawCanaryEntries)
  const declaredCanaryTotal = Math.max(0, finiteNumber(rawCanary.total, canaryCases.length))
  const canaryTotal = Math.max(declaredCanaryTotal, canaryCases.length)
  const canaryCasesKilled = canaryCases.filter((c) => c.killed).length
  const canaryCasesSurvived = canaryCases.filter((c) => !c.killed).length
  const declaredCanaryKilled =
    rawCanary.killed !== undefined
      ? Math.max(0, finiteNumber(rawCanary.killed, 0))
      : canaryCasesKilled
  const canaryKilled =
    canaryCases.length > 0
      ? Math.min(canaryTotal, Math.min(declaredCanaryKilled, canaryCasesKilled))
      : Math.min(canaryTotal, declaredCanaryKilled)
  const declaredCanarySurvived = Math.max(0, finiteNumber(rawCanary.survived, 0))
  const canarySurvived = Math.max(
    Math.max(0, canaryTotal - canaryKilled),
    canaryCasesSurvived,
    declaredCanarySurvived,
  )
  const canaryKillRate =
    canaryTotal > 0 ? roundMetric(canaryKilled / canaryTotal) : 1
  const canaryValid =
    typeof rawCanary.valid === 'boolean'
      ? rawCanary.valid && canarySurvived === 0
      : canaryTotal === 0 || canarySurvived === 0

  const rawCost =
    rec.cost_and_latency && typeof rec.cost_and_latency === 'object' && !Array.isArray(rec.cost_and_latency)
      ? (rec.cost_and_latency as Record<string, unknown>)
      : {}
  const costAndLatency: AgentEvalCostAndLatency = {
    total_cost_usd: finiteNumber(rawCost.total_cost_usd, 0),
    avg_cost_usd: finiteNumber(rawCost.avg_cost_usd, 0),
    p50_latency_ms: finiteNumber(rawCost.p50_latency_ms, 0),
    p95_latency_ms: finiteNumber(rawCost.p95_latency_ms, 0),
    total_tokens_in: finiteNumber(rawCost.total_tokens_in, 0),
    total_tokens_out: finiteNumber(rawCost.total_tokens_out, 0),
  }

  const declaredVerdict = typeof rec.verdict === 'string' ? rec.verdict : undefined
  if (
    declaredVerdict !== undefined &&
    !['passed', 'failed', 'inconclusive', 'invalid_judge'].includes(declaredVerdict)
  ) {
    throw new CliExecutionError({
      code: 'INVALID_EVAL_REPORT',
      category: 'execution',
      reason: `Invalid AgentEvalReport verdict "${declaredVerdict}".`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
    })
  }

  // Enforce anti-lie invariants on verdict
  let effectiveVerdict: AgentEvalRawVerdict
  if (declaredVerdict === 'invalid_judge' || !canaryValid || canarySurvived > 0) {
    effectiveVerdict = 'invalid_judge'
  } else if (total === 0 || allSkipped) {
    effectiveVerdict = 'inconclusive'
  } else if (declaredVerdict === 'failed' || failed > 0) {
    effectiveVerdict = 'failed'
  } else if (declaredVerdict === 'inconclusive') {
    effectiveVerdict = 'inconclusive'
  } else {
    effectiveVerdict = 'passed'
  }

  const status: 'completed' | 'failed' =
    effectiveVerdict === 'passed' || effectiveVerdict === 'inconclusive'
      ? rec.status === 'failed'
        ? 'failed'
        : 'completed'
      : 'failed'

  return {
    schema_version: 1,
    suite,
    ...(suiteVersion ? { suite_version: suiteVersion } : {}),
    ...(scoringVersion ? { scoring_version: scoringVersion } : {}),
    verdict: effectiveVerdict,
    status,
    totals: {
      total,
      passed,
      failed,
      skipped,
      pass_rate: passRate,
    },
    canary: {
      total: canaryTotal,
      killed: canaryKilled,
      survived: canarySurvived,
      kill_rate: canaryKillRate,
      valid: canaryValid,
      cases: canaryCases,
      results: canaryCases,
    },
    cost_and_latency: costAndLatency,
    cases: rawCases,
    created_at:
      typeof rec.created_at === 'string' && rec.created_at.trim()
        ? rec.created_at
        : typeof rec.finished_at === 'string' && rec.finished_at.trim()
          ? rec.finished_at
          : new Date().toISOString(),
  }
}

// ---------------------------------------------------------------------------
// Isolated Eval Suite Runner
// ---------------------------------------------------------------------------

function resolveSuiteFilePath(dir: string, cwd: string, suiteFlag?: string): string {
  if (suiteFlag && suiteFlag.trim().length > 0) {
    const trimmed = suiteFlag.trim()
    const fromDir = resolve(dir, trimmed)
    if (existsSync(fromDir) && statSync(fromDir).isFile()) return fromDir
    const fromCwd = resolve(cwd, trimmed)
    if (existsSync(fromCwd) && statSync(fromCwd).isFile()) return fromCwd
    throw new CliExecutionError({
      code: 'EVAL_SUITE_NOT_FOUND',
      category: 'args',
      reason: `Agent eval suite file not found: "${trimmed}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Pass an existing file via --suite <file> or run `aisaaskit project add agent` to scaffold tests/agent.eval.ts.',
    })
  }

  for (const rel of DEFAULT_SUITE_CANDIDATES) {
    const abs = resolve(dir, rel)
    if (existsSync(abs) && statSync(abs).isFile()) {
      return abs
    }
  }

  throw new CliExecutionError({
    code: 'EVAL_SUITE_NOT_FOUND',
    category: 'args',
    reason: `No agent eval suite found in "${dir}" (checked ${DEFAULT_SUITE_CANDIDATES.join(', ')}).`,
    exitCode: EXIT_CODES.INVALID_ARGS,
    hint: 'Run `aisaaskit project add agent` to scaffold tests/agent.eval.ts or pass --suite <file>.',
  })
}

const EVAL_ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g

function isLikelyAgentEvalReportObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false
  const rec = val as Record<string, unknown>
  return 'totals' in rec || 'verdict' in rec
}

function findMatchingClosingBrace(text: string, openIdx: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i]!
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

export function extractReportJsonFromStdout(stdout: string): unknown {
  const trimmed = stdout.replace(EVAL_ANSI_RE, '').trim()
  if (!trimmed) return null

  try {
    const direct = JSON.parse(trimmed) as unknown
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct
    }
  } catch {
    // Fall through to resilient scanning
  }

  // Scan balanced JSON objects in stdout and prefer the final valid AgentEvalReport object
  let lastReportCandidate: Record<string, unknown> | null = null
  let lastFallbackObject: Record<string, unknown> | null = null
  let failedParses = 0
  let i = 0
  while (i < trimmed.length) {
    const openIdx = trimmed.indexOf('{', i)
    if (openIdx === -1) break
    const closeIdx = findMatchingClosingBrace(trimmed, openIdx)
    if (closeIdx === -1) {
      i = openIdx + 1
      failedParses++
      if (failedParses > 64) break
      continue
    }
    const candidate = trimmed.slice(openIdx, closeIdx + 1)
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>
        if (isLikelyAgentEvalReportObject(rec)) {
          lastReportCandidate = rec
        } else if ('schema_version' in rec || 'cases' in rec || 'suite' in rec) {
          lastFallbackObject = rec
        }
        i = closeIdx + 1
        continue
      }
    } catch {
      failedParses++
      if (failedParses > 128) break
    }
    i = openIdx + 1
  }

  return lastReportCandidate ?? lastFallbackObject
}

function detectNodeTypeStrippingSupport(): { supported: boolean; needsExperimentalFlag: boolean } {
  const features = process.features as { typescript?: string | boolean } | undefined
  if (features?.typescript) {
    return { supported: true, needsExperimentalFlag: false }
  }
  const [majorStr, minorStr] = process.versions.node.split('.')
  const major = Number(majorStr ?? 0)
  const minor = Number(minorStr ?? 0)
  if (major > 23 || (major === 23 && minor >= 6)) {
    return { supported: true, needsExperimentalFlag: false }
  }
  if (major > 22 || (major === 22 && minor >= 6)) {
    return { supported: true, needsExperimentalFlag: true }
  }
  return { supported: false, needsExperimentalFlag: false }
}

export function resolveEvalRunnerCommand(opts: {
  suitePath: string
  projectDir: string
  tmpOutPath: string
  cwd?: string
  platform?: NodeJS.Platform
  existsFn?: (path: string) => boolean
  nodeSupportsTypeStripping?: boolean
}): {
  cmd: string
  args: string[]
  envOverrides: Record<string, string>
  runner: 'local_tsx' | 'hoisted_tsx' | 'cwd_tsx' | 'node_ts' | 'node'
} {
  const existsFn = opts.existsFn ?? existsSync
  const platform = opts.platform ?? process.platform
  const ext = extname(opts.suitePath).toLowerCase()
  const isTs = ext === '.ts' || ext === '.mts'

  const resolveTsxInDir = (
    dir: string,
  ): { cmd: string; args: string[] } | null => {
    for (const relEntry of ['cli.mjs', 'cli.cjs'] as const) {
      const jsEntry = resolve(dir, 'node_modules', 'tsx', 'dist', relEntry)
      if (existsFn(jsEntry)) {
        return {
          cmd: process.execPath,
          args: [jsEntry, opts.suitePath, '--report-out', opts.tmpOutPath],
        }
      }
    }
    // On Windows, never spawn `.bin/tsx.cmd` directly (Node throws EINVAL without shell).
    if (platform !== 'win32') {
      const binTsx = resolve(dir, 'node_modules', '.bin', 'tsx')
      if (existsFn(binTsx)) {
        return {
          cmd: binTsx,
          args: [opts.suitePath, '--report-out', opts.tmpOutPath],
        }
      }
    }
    return null
  }

  if (isTs) {
    const startDir = resolve(opts.projectDir)
    const checkedDirs: string[] = []
    let currentDir = startDir
    while (true) {
      checkedDirs.push(currentDir)
      const found = resolveTsxInDir(currentDir)
      if (found) {
        return {
          cmd: found.cmd,
          args: found.args,
          envOverrides: {},
          runner: currentDir === startDir ? 'local_tsx' : 'hoisted_tsx',
        }
      }
      const parentDir = dirname(currentDir)
      if (parentDir === currentDir) break
      currentDir = parentDir
    }

    if (opts.cwd) {
      const explicitCwd = resolve(opts.cwd)
      if (!checkedDirs.includes(explicitCwd)) {
        checkedDirs.push(explicitCwd)
        const found = resolveTsxInDir(explicitCwd)
        if (found) {
          return {
            cmd: found.cmd,
            args: found.args,
            envOverrides: {},
            runner: 'cwd_tsx',
          }
        }
      }
    }

    const detected = detectNodeTypeStrippingSupport()
    const canUseNodeTs =
      opts.nodeSupportsTypeStripping !== undefined
        ? opts.nodeSupportsTypeStripping
        : detected.supported
    if (canUseNodeTs) {
      const nodeArgs =
        opts.nodeSupportsTypeStripping === true
          ? [opts.suitePath, '--report-out', opts.tmpOutPath]
          : detected.needsExperimentalFlag
            ? ['--experimental-strip-types', opts.suitePath, '--report-out', opts.tmpOutPath]
            : [opts.suitePath, '--report-out', opts.tmpOutPath]
      return {
        cmd: process.execPath,
        args: nodeArgs,
        envOverrides: {},
        runner: 'node_ts',
      }
    }
    throw new CliExecutionError({
      code: 'EVAL_RUNNER_MISSING',
      category: 'execution',
      reason: `No local TypeScript eval runner found for "${opts.suitePath}" (searched node_modules upward from ${startDir}, and Node native TypeScript stripping is unavailable). Implicit \`npx\` downloads are disabled for offline reproducibility.`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      hint: 'Install a pinned local `tsx` devDependency (e.g. `pnpm add -D tsx` or `npm install --save-dev tsx`), use Node >=22.6 with TypeScript stripping, or run a `.mjs` eval suite.',
    })
  }

  return {
    cmd: process.execPath,
    args: [opts.suitePath, '--report-out', opts.tmpOutPath],
    envOverrides: {},
    runner: 'node',
  }
}

async function runSuiteInChildProcess(opts: {
  suitePath: string
  projectDir: string
  projectId: string
  env: TargetEnv
  evalId: string
}): Promise<{ report: AgentEvalReport; exitCode: number; stderr: string }> {
  const tmpOutPath = join(tmpdir(), `aisaas-agent-eval-${opts.evalId}-${process.pid}.json`)
  const { cmd, args, envOverrides, runner } = resolveEvalRunnerCommand({
    suitePath: opts.suitePath,
    projectDir: opts.projectDir,
    tmpOutPath,
  })

  try {
    const execResult = await new Promise<{
      code: number | null
      signal: NodeJS.Signals | null
      stdout: string
      stderr: string
      timedOut: boolean
    }>((resolvePromise, rejectPromise) => {
      const child = spawn(cmd, args, {
        cwd: opts.projectDir,
        detached: process.platform !== 'win32',
        env: {
          ...process.env,
          NPM_CONFIG_UPDATE_NOTIFIER: 'false',
          NO_UPDATE_NOTIFIER: '1',
          ...envOverrides,
          AISAAS_AGENT_EVAL_OUT: tmpOutPath,
          AISAAS_EVAL_ENV: opts.env,
          AISAAS_PROJECT_ID: opts.projectId,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      const killChildGroup = () => {
        if (child.pid && process.platform !== 'win32') {
          try {
            process.kill(-child.pid, 'SIGKILL')
            return
          } catch {
            // Fall through to direct child kill
          }
        }
        try {
          child.kill('SIGKILL')
        } catch {
          // Process may have already exited
        }
      }

      let stdout = ''
      let stderr = ''
      let timedOut = false

      const onSignal = (sig: NodeJS.Signals) => {
        killChildGroup()
        process.exitCode = sig === 'SIGINT' ? 130 : 143
      }
      process.on('SIGINT', onSignal)
      process.on('SIGTERM', onSignal)

      const cleanupListeners = () => {
        clearTimeout(timer)
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
      }

      const timer = setTimeout(() => {
        timedOut = true
        killChildGroup()
      }, EVAL_TIMEOUT_MS)

      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', (err) => {
        cleanupListeners()
        rejectPromise(err)
      })
      child.on('close', (code, signal) => {
        cleanupListeners()
        resolvePromise({ code, signal, stdout, stderr, timedOut })
      })
    })

    if (execResult.timedOut) {
      throw new CliExecutionError({
        code: 'EVAL_TIMEOUT',
        category: 'execution',
        reason: `Agent eval suite "${opts.suitePath}" timed out after ${EVAL_TIMEOUT_MS}ms.`,
        exitCode: EXIT_CODES.TIMEOUT,
        retryable: true,
      })
    }

    let rawReport: unknown = null
    if (existsSync(tmpOutPath)) {
      const fileText = readFileSync(tmpOutPath, 'utf8').trim()
      if (fileText.length > 0) {
        try {
          rawReport = JSON.parse(fileText)
        } catch (err) {
          throw new CliExecutionError({
            code: 'INVALID_EVAL_REPORT',
            category: 'execution',
            reason: `Failed to parse AISAAS_AGENT_EVAL_OUT JSON: ${err instanceof Error ? err.message : String(err)}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
          })
        }
      }
    }

    if (rawReport === null) {
      rawReport = extractReportJsonFromStdout(execResult.stdout)
    }

    if (rawReport === null) {
      const nodeTsHint =
        runner === 'node_ts' &&
        /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX|ERR_MODULE_NOT_FOUND|Cannot find module/i.test(
          execResult.stderr,
        )
          ? 'Install local `tsx` (`pnpm add -D tsx`) in the project to execute TypeScript suites with non-strippable syntax or extensionless/JS-mapped imports.'
          : undefined
      throw new CliExecutionError({
        code: 'EVAL_RUNNER_FAILED',
        category: 'execution',
        reason: `Eval suite exited with code ${execResult.code ?? -1} and produced no valid AgentEvalReport JSON.${execResult.stderr.trim() ? ` Stderr: ${execResult.stderr.trim().slice(0, 500)}` : ''}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        ...(nodeTsHint ? { hint: nodeTsHint } : {}),
      })
    }

    const report = validateAndNormalizeAgentEvalReport(rawReport)
    return {
      report,
      exitCode: execResult.code ?? 0,
      stderr: execResult.stderr,
    }
  } catch (err) {
    if (err instanceof CliExecutionError) throw err
    throw new CliExecutionError({
      code: 'EVAL_RUNNER_FAILED',
      category: 'execution',
      reason: `Failed to execute eval suite "${opts.suitePath}": ${err instanceof Error ? err.message : String(err)}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
    })
  } finally {
    if (existsSync(tmpOutPath)) {
      try {
        rmSync(tmpOutPath, { force: true })
      } catch {
        // ignore temp cleanup failure
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Local & Remote Snapshot Loader
// ---------------------------------------------------------------------------

function normalizeSnapshotObject(
  raw: Record<string, unknown>,
  fallbackId: string,
  source: 'local' | 'remote',
  projectId: string,
  env: TargetEnv,
): SavedAgentEvalSnapshot {
  // Handle nested { report: {...} } shape
  const reportCandidate =
    raw.report && typeof raw.report === 'object' && !Array.isArray(raw.report)
      ? (raw.report as Record<string, unknown>)
      : raw

  // Handle remote Dashboard evaluation record shape ({ evaluation_id, suite, verdict, status, metrics: { total, passed, failed, skipped, pass_rate, canary, cost_and_latency, raw_verdict } })
  if (!('totals' in reportCandidate) && raw.metrics && typeof raw.metrics === 'object') {
    const metrics = raw.metrics as Record<string, unknown>
    const rawVerdict =
      typeof metrics.raw_verdict === 'string'
        ? metrics.raw_verdict
        : typeof raw.verdict === 'string'
          ? raw.verdict
          : 'inconclusive'
    const synthesized = validateAndNormalizeAgentEvalReport({
      schema_version: 1,
      suite: typeof raw.suite === 'string' ? raw.suite : 'agent-eval',
      ...(typeof raw.suite_name === 'string' ? { suite_name: raw.suite_name } : {}),
      ...(typeof metrics.suite_version === 'string'
        ? { suite_version: metrics.suite_version }
        : typeof raw.suite_version === 'string'
          ? { suite_version: raw.suite_version }
          : {}),
      ...(typeof metrics.scoring_version === 'string'
        ? { scoring_version: metrics.scoring_version }
        : typeof raw.scoring_version === 'string'
          ? { scoring_version: raw.scoring_version }
          : {}),
      verdict: rawVerdict,
      status: raw.status === 'failed' ? 'failed' : 'completed',
      totals: {
        total: finiteNumber(metrics.total, 0),
        passed: finiteNumber(metrics.passed, 0),
        failed: finiteNumber(metrics.failed, 0),
        skipped: finiteNumber(metrics.skipped, 0),
        pass_rate: finiteNumber(metrics.pass_rate, 0),
      },
      canary:
        metrics.canary && typeof metrics.canary === 'object'
          ? metrics.canary
          : { total: 0, killed: 0, survived: 0, kill_rate: 1, valid: true, cases: [] },
      cost_and_latency:
        metrics.cost_and_latency && typeof metrics.cost_and_latency === 'object'
          ? metrics.cost_and_latency
          : {
              total_cost_usd: 0,
              avg_cost_usd: 0,
              p50_latency_ms: 0,
              p95_latency_ms: 0,
              total_tokens_in: 0,
              total_tokens_out: 0,
            },
      cases: Array.isArray(raw.cases) ? raw.cases : [],
      created_at:
        typeof raw.created_at === 'string' ? raw.created_at : new Date().toISOString(),
    })

    return {
      ...synthesized,
      eval_id: String(raw.evaluation_id ?? raw.eval_id ?? raw.id ?? fallbackId),
      project_id: String(raw.project_id ?? projectId),
      env:
        raw.env === 'local' || raw.env === 'sandbox' || raw.env === 'production'
          ? raw.env
          : env,
      run_id: typeof raw.run_id === 'string' ? raw.run_id : undefined,
      saved_at: String(raw.saved_at ?? raw.created_at ?? synthesized.created_at),
      source,
    }
  }

  const normalized = validateAndNormalizeAgentEvalReport(reportCandidate)
  return {
    ...normalized,
    eval_id: String(raw.eval_id ?? raw.evaluation_id ?? fallbackId),
    project_id: String(raw.project_id ?? projectId),
    env:
      raw.env === 'local' || raw.env === 'sandbox' || raw.env === 'production'
        ? raw.env
        : env,
    run_id: typeof raw.run_id === 'string' ? raw.run_id : undefined,
    suite_path: typeof raw.suite_path === 'string' ? raw.suite_path : undefined,
    saved_at: String(raw.saved_at ?? normalized.created_at),
    source,
  }
}

function loadLocalEvalSnapshot(
  ref: string,
  dir: string,
  cwd: string,
  projectId: string,
  env: TargetEnv,
): SavedAgentEvalSnapshot | null {
  const stateDir = resolveEvalStateDir(dir)
  const candidates = [
    resolve(dir, ref),
    resolve(cwd, ref),
    resolve(stateDir, `${ref}.json`),
    resolve(stateDir, ref),
  ]

  for (const filePath of candidates) {
    if (existsSync(filePath) && statSync(filePath).isFile()) {
      let parsed: unknown
      try {
        parsed = JSON.parse(readFileSync(filePath, 'utf8'))
      } catch (err) {
        throw new CliExecutionError({
          code: 'INVALID_EVAL_SNAPSHOT',
          category: 'args',
          reason: `Failed to parse eval snapshot "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new CliExecutionError({
          code: 'INVALID_EVAL_SNAPSHOT',
          category: 'args',
          reason: `Expected JSON object in eval snapshot "${filePath}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const fallbackId = basename(filePath, '.json')
      return normalizeSnapshotObject(
        parsed as Record<string, unknown>,
        fallbackId,
        'local',
        projectId,
        env,
      )
    }
  }

  return null
}

async function fetchRemoteEvalSnapshot(
  ctx: CommandContext,
  ref: string,
  projectId: string,
  env: TargetEnv,
): Promise<SavedAgentEvalSnapshot | null> {
  const conn = resolveAgentControlConnection(ctx, env, { requireAuth: false })
  if (!conn) return null

  const qs = new URLSearchParams()
  if (projectId) qs.set('project_id', projectId)
  if (env) qs.set('env', env)
  const listPath = controlApiPath(`/evaluations${qs.toString() ? `?${qs.toString()}` : ''}`)

  let payload: unknown
  try {
    payload = await requestAgentControlApi<unknown>(conn, 'GET', listPath)
  } catch (err) {
    wrapControlApiError(err)
  }

  let items: Record<string, unknown>[] = []
  if (Array.isArray(payload)) {
    items = payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>
    const listCandidate = obj.evaluations ?? obj.items ?? obj.data
    if (Array.isArray(listCandidate)) {
      items = listCandidate.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    } else if ('evaluation_id' in obj || 'eval_id' in obj) {
      items = [obj]
    }
  }

  const matched = items.find(
    (item) =>
      String(item.evaluation_id ?? '') === ref ||
      String(item.eval_id ?? '') === ref ||
      String(item.id ?? '') === ref,
  )
  if (!matched) return null

  return normalizeSnapshotObject(matched, ref, 'remote', projectId, env)
}

async function loadEvalSnapshot(
  ctx: CommandContext,
  ref: string,
  dir: string,
  projectId: string,
  env: TargetEnv,
): Promise<SavedAgentEvalSnapshot> {
  const local = loadLocalEvalSnapshot(ref, dir, ctx.cwd, projectId, env)
  if (local) return local

  const remote = await fetchRemoteEvalSnapshot(ctx, ref, projectId, env)
  if (remote) return remote

  throw new CliExecutionError({
    code: 'EVAL_SNAPSHOT_NOT_FOUND',
    category: 'args',
    reason: `Agent eval snapshot "${ref}" not found locally in .aisaas/state/agent-evals/ or in Control Plane.`,
    exitCode: EXIT_CODES.INVALID_ARGS,
    hint: 'Pass a valid local eval ID (e.g. eval-agent-xxxxxxxx), JSON file path, or configure Control Plane credentials.',
  })
}

// ---------------------------------------------------------------------------
// Comparison Engine
// ---------------------------------------------------------------------------

export function compareEvalSnapshots(
  baseline: SavedAgentEvalSnapshot,
  candidate: SavedAgentEvalSnapshot,
  refs?: { baselineRef?: string; candidateRef?: string; approveBaselineChange?: boolean },
): AgentEvalComparison {
  const indexSnapshotCases = (cases: readonly AgentEvalCaseRecord[]) => {
    const map = new Map<string, AgentEvalCaseRecord>()
    const duplicates = new Set<string>()
    const skipped = new Set<string>()
    for (const c of cases) {
      if (!c || c.canary) continue
      const id = typeof c.id === 'string' ? c.id.trim() : ''
      if (!id) {
        duplicates.add('<missing-id>')
        continue
      }
      if (map.has(id)) {
        duplicates.add(id)
      } else {
        map.set(id, c)
      }
      if (c.skipped === true) {
        skipped.add(id)
      }
    }
    return { map, duplicates, skipped }
  }

  const baseIdx = indexSnapshotCases(baseline.cases ?? [])
  const candIdx = indexSnapshotCases(candidate.cases ?? [])

  const duplicateCases = [...new Set([...baseIdx.duplicates, ...candIdx.duplicates])].sort()
  const skippedCases = [...new Set([...baseIdx.skipped, ...candIdx.skipped])].sort()

  const commonCaseIds: string[] = []
  const newlyPassing: string[] = []
  const newlyFailing: string[] = []
  const addedCases: string[] = []
  const removedCases: string[] = []
  const newlySkipped: string[] = []
  const addedFailingCases: string[] = []

  for (const [id, candCase] of candIdx.map.entries()) {
    const baseCase = baseIdx.map.get(id)
    if (!baseCase) {
      addedCases.push(id)
      if (!candCase.skipped && !candCase.passed) {
        addedFailingCases.push(id)
      }
      continue
    }
    if (!baseCase.skipped && candCase.skipped) {
      newlySkipped.push(id)
      continue
    }
    if (baseCase.skipped || candCase.skipped) {
      continue
    }
    commonCaseIds.push(id)
    if (!baseCase.passed && candCase.passed) {
      newlyPassing.push(id)
    } else if (baseCase.passed && !candCase.passed) {
      newlyFailing.push(id)
    }
  }
  for (const id of baseIdx.map.keys()) {
    if (!candIdx.map.has(id)) {
      removedCases.push(id)
    }
  }

  commonCaseIds.sort()
  newlyPassing.sort()
  newlyFailing.sort()
  addedCases.sort()
  removedCases.sort()
  newlySkipped.sort()

  const baseEvaluated = [...baseIdx.map.values()].filter((c) => !c.skipped).length
  const candEvaluated = [...candIdx.map.values()].filter((c) => !c.skipped).length
  const baseAllSkipped =
    (baseIdx.map.size > 0 && baseEvaluated === 0) ||
    (baseline.totals.total === 0 && baseline.totals.skipped > 0) ||
    (baseline.totals.total > 0 &&
      baseline.totals.passed === 0 &&
      baseline.totals.failed === 0 &&
      baseline.totals.skipped >= baseline.totals.total)
  const candAllSkipped =
    (candIdx.map.size > 0 && candEvaluated === 0) ||
    (candidate.totals.total === 0 && candidate.totals.skipped > 0) ||
    (candidate.totals.total > 0 &&
      candidate.totals.passed === 0 &&
      candidate.totals.failed === 0 &&
      candidate.totals.skipped >= candidate.totals.total)

  const baseEmpty = baseline.totals.total === 0 && !baseAllSkipped
  const candEmpty = candidate.totals.total === 0 && !candAllSkipped

  const incomparabilityReasons: string[] = []
  const limitations: string[] = []

  const baseSuite = (baseline.suite ?? '').trim()
  const candSuite = (candidate.suite ?? '').trim()
  const suiteMatch = baseSuite === candSuite
  if (!suiteMatch) {
    incomparabilityReasons.push('SUITE_MISMATCH')
  }

  const baseSuiteVer = baseline.suite_version?.trim() ?? null
  const candSuiteVer = candidate.suite_version?.trim() ?? null
  const suiteVersionMatch = baseSuiteVer === candSuiteVer
  if ((baseSuiteVer || candSuiteVer) && !suiteVersionMatch) {
    incomparabilityReasons.push('SUITE_VERSION_MISMATCH')
  } else if (!baseSuiteVer && !candSuiteVer) {
    limitations.push('Missing suite_version metadata; suite definition parity could not be verified.')
  }

  const baseScoringVer = baseline.scoring_version?.trim() ?? null
  const candScoringVer = candidate.scoring_version?.trim() ?? null
  const scoringVersionMatch = baseScoringVer === candScoringVer
  if ((baseScoringVer || candScoringVer) && !scoringVersionMatch) {
    incomparabilityReasons.push('SCORING_VERSION_MISMATCH')
  } else if (!baseScoringVer && !candScoringVer) {
    limitations.push('Missing scoring_version metadata; scoring rule parity could not be verified.')
  }

  const baseCanaryCases = Array.isArray(baseline.canary.results) && baseline.canary.results.length > 0
    ? baseline.canary.results
    : Array.isArray(baseline.canary.cases)
      ? baseline.canary.cases
      : []
  const candCanaryCases = Array.isArray(candidate.canary.results) && candidate.canary.results.length > 0
    ? candidate.canary.results
    : Array.isArray(candidate.canary.cases)
      ? candidate.canary.cases
      : []
  const baseCanaryTotal = Math.max(Math.max(0, baseline.canary.total), baseCanaryCases.length)
  const candCanaryTotal = Math.max(Math.max(0, candidate.canary.total), candCanaryCases.length)
  const baseCanaryKilled =
    baseCanaryCases.length > 0
      ? Math.min(baseCanaryTotal, Math.min(Math.max(0, baseline.canary.killed), baseCanaryCases.filter((c) => c.killed).length))
      : Math.min(baseCanaryTotal, Math.max(0, baseline.canary.killed))
  const candCanaryKilled =
    candCanaryCases.length > 0
      ? Math.min(candCanaryTotal, Math.min(Math.max(0, candidate.canary.killed), candCanaryCases.filter((c) => c.killed).length))
      : Math.min(candCanaryTotal, Math.max(0, candidate.canary.killed))
  const baseCanarySurvived = Math.max(
    Math.max(0, baseCanaryTotal - baseCanaryKilled),
    baseCanaryCases.filter((c) => !c.killed).length,
    Math.max(0, baseline.canary.survived),
  )
  const candCanarySurvived = Math.max(
    Math.max(0, candCanaryTotal - candCanaryKilled),
    candCanaryCases.filter((c) => !c.killed).length,
    Math.max(0, candidate.canary.survived),
  )
  const baseCanaryValid =
    baseline.verdict !== 'invalid_judge' &&
    baseline.canary.valid &&
    baseCanarySurvived === 0
  const candCanaryValid =
    candidate.verdict !== 'invalid_judge' &&
    candidate.canary.valid &&
    candCanarySurvived === 0

  const baseCaseFailedCount = [...baseIdx.map.values()].filter((c) => !c.skipped && !c.passed).length
  const candCaseFailedCount = [...candIdx.map.values()].filter((c) => !c.skipped && !c.passed).length
  const baseEffectiveFailed =
    baseIdx.map.size > 0
      ? Math.max(baseCaseFailedCount, baseline.totals.failed)
      : Math.max(
          baseline.totals.failed,
          Math.max(0, baseline.totals.total - baseline.totals.passed - baseline.totals.skipped),
        )
  const candEffectiveFailed =
    candIdx.map.size > 0
      ? Math.max(candCaseFailedCount, candidate.totals.failed)
      : Math.max(
          candidate.totals.failed,
          Math.max(0, candidate.totals.total - candidate.totals.passed - candidate.totals.skipped),
        )
  const baseEffectiveVerdict: AgentEvalRawVerdict = !baseCanaryValid
    ? 'invalid_judge'
    : baseEmpty || baseAllSkipped || baseline.verdict === 'inconclusive'
      ? 'inconclusive'
      : baseline.verdict === 'failed' || baseEffectiveFailed > 0
        ? 'failed'
        : 'passed'
  const candEffectiveVerdict: AgentEvalRawVerdict = !candCanaryValid
    ? 'invalid_judge'
    : candEmpty || candAllSkipped || candidate.verdict === 'inconclusive'
      ? 'inconclusive'
      : candidate.verdict === 'failed' || candEffectiveFailed > 0
        ? 'failed'
        : 'passed'

  if (!baseCanaryValid) {
    incomparabilityReasons.push('BASELINE_INVALID_JUDGE')
  }
  if (baseCanaryTotal > 0 && candCanaryTotal < baseCanaryTotal) {
    incomparabilityReasons.push('CANARY_COVERAGE_REDUCED')
  }
  if (duplicateCases.length > 0) {
    incomparabilityReasons.push('DUPLICATE_CASE_IDS')
  }
  if (baseAllSkipped || candAllSkipped) {
    incomparabilityReasons.push('ALL_CASES_SKIPPED')
  }
  if (baseEmpty || candEmpty) {
    incomparabilityReasons.push('EMPTY_SUITE')
  }

  const hasPerCaseRecords = baseIdx.map.size > 0 && candIdx.map.size > 0
  const missingCaseRecords =
    (baseline.totals.total > 0 && baseIdx.map.size === 0) ||
    (candidate.totals.total > 0 && candIdx.map.size === 0)
  if (
    hasPerCaseRecords &&
    commonCaseIds.length === 0 &&
    !baseEmpty &&
    !candEmpty &&
    !baseAllSkipped &&
    !candAllSkipped
  ) {
    incomparabilityReasons.push('NO_COMMON_CASES')
  }
  if (missingCaseRecords) {
    incomparabilityReasons.push('MISSING_CASE_RECORDS')
    limitations.push(
      'One or both snapshots lack per-case records (summary-only record); improvement and promotion are blocked until per-case parity is verified.',
    )
    if (candidate.totals.total < baseline.totals.total) {
      incomparabilityReasons.push('REMOVED_CASES')
    }
    if (candidate.totals.skipped > baseline.totals.skipped) {
      incomparabilityReasons.push('NEWLY_SKIPPED_CASES')
    }
  }
  if (removedCases.length > 0) {
    incomparabilityReasons.push('REMOVED_CASES')
  }
  if (newlySkipped.length > 0) {
    incomparabilityReasons.push('NEWLY_SKIPPED_CASES')
  }
  if (addedCases.length > 0) {
    limitations.push(
      `Candidate added ${addedCases.length} new case(s) not present in baseline: ${addedCases.join(', ')}.`,
    )
  }

  // Primary comparison metrics computed on common cases when per-case records are available
  let commonBaselinePassed = 0
  let commonBaselineFailed = 0
  let commonCandidatePassed = 0
  let commonCandidateFailed = 0
  for (const id of commonCaseIds) {
    if (baseIdx.map.get(id)?.passed) commonBaselinePassed += 1
    else commonBaselineFailed += 1
    if (candIdx.map.get(id)?.passed) commonCandidatePassed += 1
    else commonCandidateFailed += 1
  }
  const commonBaselinePassRate =
    commonCaseIds.length > 0 ? roundMetric(commonBaselinePassed / commonCaseIds.length) : null
  const commonCandidatePassRate =
    commonCaseIds.length > 0 ? roundMetric(commonCandidatePassed / commonCaseIds.length) : null
  const commonPassedDelta = commonCandidatePassed - commonBaselinePassed
  const commonFailedDelta = commonCandidateFailed - commonBaselineFailed
  const commonPassRateDelta =
    commonBaselinePassRate !== null && commonCandidatePassRate !== null
      ? roundMetric(commonCandidatePassRate - commonBaselinePassRate)
      : 0

  const passedDelta = hasPerCaseRecords
    ? commonPassedDelta
    : candidate.totals.passed - baseline.totals.passed
  const failedDelta = hasPerCaseRecords
    ? commonFailedDelta
    : candEffectiveFailed - baseEffectiveFailed
  const totalDelta = candidate.totals.total - baseline.totals.total
  const passRateDelta = hasPerCaseRecords
    ? commonPassRateDelta
    : roundMetric(candidate.totals.pass_rate - baseline.totals.pass_rate)
  const costDeltaUsd = roundMetric(
    candidate.cost_and_latency.total_cost_usd - baseline.cost_and_latency.total_cost_usd,
  )
  const avgCostDeltaUsd = roundMetric(
    candidate.cost_and_latency.avg_cost_usd - baseline.cost_and_latency.avg_cost_usd,
  )
  const p50LatencyDeltaMs = roundMetric(
    candidate.cost_and_latency.p50_latency_ms - baseline.cost_and_latency.p50_latency_ms,
    3,
  )
  const p95LatencyDeltaMs = roundMetric(
    candidate.cost_and_latency.p95_latency_ms - baseline.cost_and_latency.p95_latency_ms,
    3,
  )

  const hardIncomparableReasons = incomparabilityReasons.filter(
    (r) => r !== 'REMOVED_CASES' && r !== 'NEWLY_SKIPPED_CASES' && r !== 'CANARY_COVERAGE_REDUCED',
  )
  const nonMissingHardReasons = hardIncomparableReasons.filter((r) => r !== 'MISSING_CASE_RECORDS')
  const coverageShrinkReasons = incomparabilityReasons.filter(
    (r) => r === 'REMOVED_CASES' || r === 'NEWLY_SKIPPED_CASES' || r === 'CANARY_COVERAGE_REDUCED',
  )
  const approvedShrinkOnly =
    Boolean(refs?.approveBaselineChange) &&
    hardIncomparableReasons.length === 0 &&
    !incomparabilityReasons.includes('CANARY_COVERAGE_REDUCED')

  const comparable =
    hardIncomparableReasons.length === 0 &&
    (coverageShrinkReasons.length === 0 || approvedShrinkOnly)

  let verdict: AgentEvalCompareVerdict
  if (!candCanaryValid) {
    verdict = 'regressed'
  } else if (nonMissingHardReasons.length > 0) {
    verdict = 'inconclusive'
  } else if (
    baseEffectiveVerdict === 'inconclusive' ||
    candEffectiveVerdict === 'inconclusive'
  ) {
    verdict = 'inconclusive'
  } else if (
    newlyFailing.length > 0 ||
    passRateDelta < -1e-9 ||
    failedDelta > 0
  ) {
    verdict = 'regressed'
  } else if (missingCaseRecords) {
    verdict = 'inconclusive'
  } else if (coverageShrinkReasons.length > 0 && !approvedShrinkOnly) {
    verdict = 'inconclusive'
  } else if (addedFailingCases.length > 0) {
    verdict = 'inconclusive'
  } else if (newlyPassing.length > 0) {
    verdict = 'improved'
  } else {
    verdict = 'unchanged'
  }

  const promotable =
    comparable &&
    candCanaryValid &&
    coverageShrinkReasons.length === 0 &&
    addedFailingCases.length === 0 &&
    candEffectiveVerdict === 'passed' &&
    (verdict === 'improved' || verdict === 'unchanged')

  return {
    baseline_ref: refs?.baselineRef ?? baseline.eval_id,
    candidate_ref: refs?.candidateRef ?? candidate.eval_id,
    verdict,
    comparable,
    promotable,
    incomparability_reasons: incomparabilityReasons,
    limitations,
    alignment: {
      suite_match: suiteMatch,
      baseline_suite: baseSuite,
      candidate_suite: candSuite,
      suite_version_match: suiteVersionMatch,
      baseline_suite_version: baseSuiteVer,
      candidate_suite_version: candSuiteVer,
      scoring_version_match: scoringVersionMatch,
      baseline_scoring_version: baseScoringVer,
      candidate_scoring_version: candScoringVer,
      baseline_canary_valid: baseCanaryValid,
      candidate_canary_valid: candCanaryValid,
    },
    baseline_verdict: baseEffectiveVerdict,
    candidate_verdict: candEffectiveVerdict,
    baseline_totals: baseline.totals,
    candidate_totals: candidate.totals,
    common_cases: {
      count: commonCaseIds.length,
      ids: commonCaseIds,
      baseline_passed: commonBaselinePassed,
      baseline_failed: commonBaselineFailed,
      baseline_pass_rate: commonBaselinePassRate,
      candidate_passed: commonCandidatePassed,
      candidate_failed: commonCandidateFailed,
      candidate_pass_rate: commonCandidatePassRate,
      passed_delta: commonPassedDelta,
      failed_delta: commonFailedDelta,
      pass_rate_delta: commonPassRateDelta,
    },
    deltas: {
      passed_delta: passedDelta,
      failed_delta: failedDelta,
      total_delta: totalDelta,
      pass_rate_delta: passRateDelta,
      cost_delta_usd: costDeltaUsd,
      avg_cost_delta_usd: avgCostDeltaUsd,
      p50_latency_delta_ms: p50LatencyDeltaMs,
      p95_latency_delta_ms: p95LatencyDeltaMs,
    },
    newly_passing: newlyPassing,
    newly_failing: newlyFailing,
    added_cases: addedCases,
    removed_cases: removedCases,
    skipped_cases: skippedCases,
    newly_skipped: newlySkipped,
    duplicate_cases: duplicateCases,
  }
}

// ---------------------------------------------------------------------------
// PII & Secret Redaction for Harvested Golden Cases
// ---------------------------------------------------------------------------

const REDACTION_PATTERNS: ReadonlyArray<{ re: RegExp; replacement: string }> = [
  {
    re: /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
    replacement: 'Bearer [REDACTED_TOKEN]',
  },
  {
    re: /\bsk(?:-[A-Za-z0-9_-]{6,}|_(?:live|test)_[A-Za-z0-9_-]{6,})\b/g,
    replacement: '[REDACTED_KEY]',
  },
  {
    re: /\bpdl_[A-Za-z0-9_-]{4,}\b/g,
    replacement: '[REDACTED_KEY]',
  },
  {
    re: /\bwhsec_[A-Za-z0-9_-]{4,}\b/g,
    replacement: '[REDACTED_SECRET]',
  },
  {
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: '[REDACTED_EMAIL]',
  },
]

const SENSITIVE_FIELD_RE =
  /^(?:authorization|x-api-key|api_?key|access_?token|refresh_?token|secret|client_secret|webhook_secret|password|bearer_token)$/i

export function redactSensitiveText(
  input: string,
  counter?: { count: number },
): string {
  let out = input
  for (const { re, replacement } of REDACTION_PATTERNS) {
    re.lastIndex = 0
    out = out.replace(re, () => {
      if (counter) counter.count += 1
      return replacement
    })
  }
  return out
}

export function redactSensitiveValue<T>(
  value: T,
  counter?: { count: number },
): T {
  if (typeof value === 'string') {
    return redactSensitiveText(value, counter) as unknown as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValue(item, counter)) as unknown as T
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_FIELD_RE.test(k) && typeof v === 'string' && v.trim().length > 0) {
        const redactedByPattern = redactSensitiveText(v, counter)
        if (redactedByPattern === v) {
          if (counter) counter.count += 1
          out[k] = '[REDACTED]'
        } else {
          out[k] = redactedByPattern
        }
      } else {
        out[k] = redactSensitiveValue(v, counter)
      }
    }
    return out as T
  }
  return value
}

function loadSessionsFromFile(filePath: string): Record<string, unknown>[] {
  const raw = readFileSync(filePath, 'utf8').trim()
  if (!raw) return []

  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) {
        return parsed.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      }
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>
        if (Array.isArray(obj.sessions)) {
          return obj.sessions.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
        }
        if (Array.isArray(obj.items)) {
          return obj.items.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
        }
        return [obj]
      }
    } catch {
      // fall through to JSONL parsing
    }
  }

  const records: Record<string, unknown>[] = []
  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim()
    if (!line) continue
    try {
      const parsed = JSON.parse(line) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        records.push(parsed as Record<string, unknown>)
      }
    } catch (err) {
      throw new CliExecutionError({
        code: 'INVALID_SESSION_FILE',
        category: 'args',
        reason: `Invalid JSON on line ${i + 1} of "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
  }
  return records
}

const FAILURE_SESSION_STOP_REASONS = new Set([
  'error',
  'max_steps',
  'max_steps_exceeded',
  'max_cost',
  'max_cost_exceeded',
  'budget_exceeded',
  'tool_loop_detected',
])

function hasNonEmptyFinalAssistantReply(messages: unknown): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (!msg || typeof msg !== 'object') continue
    const rec = msg as Record<string, unknown>
    const role = typeof rec.role === 'string' ? rec.role.toLowerCase() : ''
    if (role === 'user') {
      return false
    }
    if (role === 'assistant') {
      const content = typeof rec.content === 'string' ? rec.content.trim() : ''
      return content.length > 0
    }
  }
  return false
}

const NON_FAILURE_SESSION_STOP_REASONS = new Set([
  'completed',
  'awaiting_approval',
  'end_turn',
  'stop',
])

function isQaSessionRecord(rec: Record<string, unknown>): boolean {
  if (rec.isQa === true || rec.is_qa === true) return true
  const topTrafficClass = String(rec.traffic_class ?? rec.trafficClass ?? '')
    .trim()
    .toLowerCase()
  if (topTrafficClass === 'qa') return true
  if (rec.meta && typeof rec.meta === 'object' && !Array.isArray(rec.meta)) {
    const meta = rec.meta as Record<string, unknown>
    if (meta.isQa === true || meta.is_qa === true) return true
    const metaTrafficClass = String(meta.traffic_class ?? meta.trafficClass ?? '')
      .trim()
      .toLowerCase()
    if (metaTrafficClass === 'qa') return true
  }
  return false
}

export function isFailedSessionRecord(rec: Record<string, unknown>): boolean {
  if (isQaSessionRecord(rec)) return false
  if (rec.failed === true || rec.passed === false) return true
  const status = typeof rec.status === 'string' ? rec.status.toLowerCase() : ''
  if (status === 'failed' || status === 'error' || status === 'aborted') return true
  const stopReason = String(rec.stopReason ?? rec.stop_reason ?? '').trim().toLowerCase()
  if (FAILURE_SESSION_STOP_REASONS.has(stopReason)) {
    return true
  }
  const errorValue = rec.error ?? rec.lastError ?? rec.last_error
  if (errorValue !== undefined && errorValue !== null && String(errorValue).trim().length > 0) {
    return true
  }
  if (NON_FAILURE_SESSION_STOP_REASONS.has(stopReason)) {
    return false
  }
  // Legacy / interrupted sessions stuck in non-terminal `active` without a final assistant reply
  if (status === 'active' && !hasNonEmptyFinalAssistantReply(rec.messages)) {
    return true
  }
  // If status/passed not explicitly marked successful, treat as harvestable candidate
  if (!status && rec.passed === undefined && rec.failed === undefined) {
    return true
  }
  return false
}

function harvestCandidatesFromEvalSnapshot(
  snapshot: SavedAgentEvalSnapshot,
  projectId: string,
  env: TargetEnv,
  limit: number,
  counter: { count: number },
): GoldenCaseCandidatePayload[] {
  const failedCases = snapshot.cases
    .filter((c) => c && c.passed === false && !c.canary && !c.skipped)
    .slice(0, limit)

  return failedCases.map((c, idx) => {
    const rawCaseId = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : `case-${idx + 1}`
    const caseId = redactSensitiveText(rawCaseId, counter)
    const rawTitle = String(c.title ?? c.name ?? rawCaseId)
    const redactedTitle = redactSensitiveText(rawTitle, counter)
    const failedAssertions = Array.isArray(c.assertions)
      ? c.assertions.filter((a) => a && a.passed === false)
      : []

    const rawInput: Record<string, unknown> = {}
    if (c.prompt !== undefined) rawInput.prompt = c.prompt
    if (c.input !== undefined) {
      if (c.input && typeof c.input === 'object' && !Array.isArray(c.input)) {
        Object.assign(rawInput, c.input as Record<string, unknown>)
      } else {
        rawInput.input = c.input
      }
    }
    if (c.session !== undefined) rawInput.session = c.session
    if (Object.keys(rawInput).length === 0) {
      rawInput.case_id = caseId
      rawInput.suite = snapshot.suite
    }

    const rawExpected: Record<string, unknown> = {}
    if (c.expected !== undefined) {
      if (c.expected && typeof c.expected === 'object' && !Array.isArray(c.expected)) {
        Object.assign(rawExpected, c.expected as Record<string, unknown>)
      } else {
        rawExpected.expected = c.expected
      }
    }
    if (failedAssertions.length > 0) {
      rawExpected.failed_assertions = failedAssertions
    }
    if (c.error) {
      rawExpected.observed_error = c.error
    }
    if (c.final_text ?? c.finalText) {
      rawExpected.observed_final_text = c.final_text ?? c.finalText
    }
    if (c.tools_called ?? c.toolsCalled) {
      rawExpected.observed_tools_called = c.tools_called ?? c.toolsCalled
    }
    if (Object.keys(rawExpected).length === 0) {
      rawExpected.must_pass = true
    }

    const labels = Array.from(
      new Set([
        'agent-eval',
        'harvested',
        ...(Array.isArray(c.labels) ? c.labels.map(String) : []),
      ]),
    )

    return {
      source_kind: 'manual',
      source_ref: redactSensitiveText(`${snapshot.eval_id}#${caseId}`, counter),
      project_id: projectId,
      env,
      title: `Regression: ${redactedTitle}`,
      input: redactSensitiveValue(rawInput, counter),
      expected: redactSensitiveValue(rawExpected, counter),
      labels,
    }
  })
}

function harvestCandidatesFromSessions(
  sessions: Record<string, unknown>[],
  sourceLabel: string,
  projectId: string,
  env: TargetEnv,
  limit: number,
  counter: { count: number },
): GoldenCaseCandidatePayload[] {
  const failed = sessions.filter(isFailedSessionRecord).slice(0, limit)
  return failed.map((sess, idx) => {
    const rawSessionId = String(sess.sessionId ?? sess.session_id ?? sess.id ?? `session-${idx + 1}`)
    const sessionId = redactSensitiveText(rawSessionId, counter)
    const messages = Array.isArray(sess.messages) ? sess.messages : []
    const firstUserMsg = messages.find(
      (m) => m && typeof m === 'object' && (m as Record<string, unknown>).role === 'user',
    ) as Record<string, unknown> | undefined
    const rawPrompt = String(sess.prompt ?? firstUserMsg?.content ?? '')
    // Redact PII/secrets BEFORE slicing for title so emails/tokens straddling the 80-char boundary never leak.
    const redactedPrompt = rawPrompt ? redactSensitiveText(rawPrompt, counter) : ''
    const redactedSessionTitle =
      typeof sess.title === 'string' && sess.title.trim()
        ? redactSensitiveText(sess.title.trim(), counter)
        : ''
    const titleBase = redactedSessionTitle
      ? redactedSessionTitle.slice(0, 80)
      : redactedPrompt
        ? redactedPrompt.slice(0, 80)
        : `Failed session ${sessionId}`

    const rawInput: Record<string, unknown> = {
      session_id: sessionId,
      ...(redactedPrompt ? { prompt: redactedPrompt } : {}),
      ...(messages.length > 0 ? { messages } : {}),
      ...(sess.metadata ? { metadata: sess.metadata } : {}),
    }

    const observedError = sess.error ?? sess.lastError ?? sess.last_error
    const rawExpected: Record<string, unknown> = {
      must_complete_without_error: true,
      ...(sess.stopReason ?? sess.stop_reason
        ? { observed_stop_reason: sess.stopReason ?? sess.stop_reason }
        : {}),
      ...(observedError ? { observed_error: observedError } : {}),
      ...(Array.isArray(sess.toolsCalled ?? sess.tools_called)
        ? { observed_tools_called: sess.toolsCalled ?? sess.tools_called }
        : {}),
    }

    return {
      source_kind: 'manual',
      source_ref: redactSensitiveText(`${sourceLabel}#${sessionId}`, counter),
      project_id: projectId,
      env,
      title: `Session regression: ${titleBase}`,
      input: redactSensitiveValue(rawInput, counter),
      expected: redactSensitiveValue(rawExpected, counter),
      labels: ['agent-eval', 'harvested', 'session-failure'],
    }
  })
}

function findLatestLocalEvalId(dir: string): string | null {
  const stateDir = resolveEvalStateDir(dir)
  if (!existsSync(stateDir)) return null
  const files = readdirSync(stateDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({
      id: basename(f, '.json'),
      mtimeMs: statSync(resolve(stateDir, f)).mtimeMs,
    }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  return files[0]?.id ?? null
}

// ---------------------------------------------------------------------------
// Command Specifications
// ---------------------------------------------------------------------------

const AGENT_EVAL_RUN_SPEC: CommandSpec = {
  id: 'console.ai.eval.run',
  path: ['console', 'ai', 'eval', 'run'],
  summary:
    'Run an agent eval suite in an isolated child process, enforce canary anti-lie checks, save a local snapshot, and optionally compare against a baseline or push to Console',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Linked AISaaS project ID' },
      dir: { type: 'string', description: 'Project directory path' },
      env: {
        type: 'string',
        enum: ['local', 'sandbox', 'production'],
        default: 'local',
        description: 'Target environment label (default: local)',
      },
      suite: {
        type: 'string',
        description: 'Path to agent eval suite (.ts or .mjs); auto-detects tests/agent.eval.ts or tests/agent.eval.mjs',
      },
      baseline: {
        type: 'string',
        description: 'Optional baseline eval ID or snapshot JSON file path for immediate regression comparison',
      },
      push: {
        type: 'boolean',
        description: 'Push evaluation scorecard to AISaaS Console POST /v1/control/evaluations',
      },
      url: { type: 'string', description: 'AISaaS Console URL override' },
      token: { type: 'string', description: 'Control Plane API bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      eval_id: { type: 'string' },
      project_id: { type: 'string' },
      env: { type: 'string' },
      suite: { type: 'string' },
      suite_version: { type: 'string' },
      suite_path: { type: 'string' },
      snapshot_path: { type: 'string' },
      verdict: { type: 'string', enum: ['passed', 'failed', 'inconclusive', 'invalid_judge'] },
      report: { type: 'object' },
      comparison: { type: 'object' },
      pushed: { type: 'boolean' },
      remote_applied: { type: 'boolean' },
      artifact_ref: { type: 'string' },
      dashboard_response: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'low',
  permissions: ['agent.eval.run'],
  confirmation: 'none',
  mayIncurCost: true,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Running agent tool-trajectory, guardrail, and canary evals before deploying or promoting changes',
    'Recording an agent evaluation scorecard to AISaaS Console with --push or checking regressions with --baseline',
  ],
  avoidWhen: [
    'Running static repository verification (use `aisaaskit project verify`) or browser E2E walkthroughs (use `aisaaskit project qa walkthrough`)',
  ],
  examples: [
    'aisaaskit console ai eval run --dir . --json',
    'aisaaskit console ai eval run --project my-agent --suite tests/agent.eval.ts --baseline eval-agent-a1b2c3d4 --json',
    'aisaaskit console ai eval run --project my-agent --env sandbox --push --json',
  ],
}

const AGENT_EVAL_COMPARE_SPEC: CommandSpec = {
  id: 'console.ai.eval.compare',
  path: ['console', 'ai', 'eval', 'compare'],
  summary:
    'Compare two local or remote agent eval scorecards and compute pass-rate, cost, latency, and case-level deltas',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Linked AISaaS project ID' },
      dir: { type: 'string', description: 'Project directory path' },
      env: {
        type: 'string',
        enum: ['local', 'sandbox', 'production'],
        description: 'Environment scope for remote evaluation lookup',
      },
      baseline: { type: 'string', description: 'Baseline eval ID or JSON snapshot path' },
      candidate: { type: 'string', description: 'Candidate eval ID or JSON snapshot path' },
      'approve-baseline-change': {
        type: 'boolean',
        description: 'Explicitly acknowledge an approved baseline coverage change (still computes deltas on common cases only)',
      },
      url: { type: 'string', description: 'AISaaS Console URL override' },
      token: { type: 'string', description: 'Control Plane API bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      baseline_ref: { type: 'string' },
      candidate_ref: { type: 'string' },
      verdict: { type: 'string', enum: ['improved', 'regressed', 'unchanged', 'inconclusive'] },
      comparable: { type: 'boolean' },
      promotable: { type: 'boolean' },
      incomparability_reasons: { type: 'array', items: { type: 'string' } },
      limitations: { type: 'array', items: { type: 'string' } },
      alignment: { type: 'object' },
      baseline_totals: { type: 'object' },
      candidate_totals: { type: 'object' },
      common_cases: { type: 'object' },
      deltas: { type: 'object' },
      newly_passing: { type: 'array', items: { type: 'string' } },
      newly_failing: { type: 'array', items: { type: 'string' } },
      added_cases: { type: 'array', items: { type: 'string' } },
      removed_cases: { type: 'array', items: { type: 'string' } },
      skipped_cases: { type: 'array', items: { type: 'string' } },
      newly_skipped: { type: 'array', items: { type: 'string' } },
      duplicate_cases: { type: 'array', items: { type: 'string' } },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['agent.eval.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Diffing a candidate prompt/model/tool change against a baseline eval snapshot',
  ],
  avoidWhen: [
    'Executing a fresh eval run (use `aisaaskit console ai eval run --baseline <ref>`)',
  ],
  examples: [
    'aisaaskit console ai eval compare eval-agent-11111111 eval-agent-22222222 --json',
    'aisaaskit console ai eval compare --baseline eval-agent-11111111 --candidate eval-agent-22222222 --dir . --json',
  ],
}

const AGENT_EVAL_HARVEST_SPEC: CommandSpec = {
  id: 'console.ai.eval.harvest',
  path: ['console', 'ai', 'eval', 'harvest'],
  summary:
    'Harvest failed agent sessions or failed eval cases, redact PII/secrets, save local golden candidates, and optionally push to Console',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Linked AISaaS project ID' },
      dir: { type: 'string', description: 'Project directory path' },
      env: {
        type: 'string',
        enum: ['local', 'sandbox', 'production'],
        default: 'sandbox',
        description: 'Target environment label (default: sandbox)',
      },
      'session-file': {
        type: 'string',
        description: 'Path to JSON or JSONL file of failed AgentSessionRecord objects',
      },
      'from-eval': {
        type: 'string',
        description: 'Eval ID or snapshot file path to harvest failed cases from',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        description: 'Maximum number of golden case candidates to harvest (default: 10)',
      },
      push: {
        type: 'boolean',
        description: 'Push harvested golden cases to AISaaS Console POST /v1/control/golden-cases',
      },
      url: { type: 'string', description: 'AISaaS Console URL override' },
      token: { type: 'string', description: 'Control Plane API bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      source: { type: 'string' },
      dry_run: { type: 'boolean' },
      harvested_count: { type: 'number' },
      redactions_count: { type: 'number' },
      output_path: { type: 'string' },
      pushed: { type: 'boolean' },
      pushed_count: { type: 'number' },
      candidates: { type: 'array', items: { type: 'object' } },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['agent.eval.harvest'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Turning failed agent sessions or failing eval cases into redacted regression golden cases',
    'Pushing harvested golden cases into the unified AISaaS Console golden-cases bank with --push',
  ],
  avoidWhen: [
    'Running an eval suite (use `aisaaskit console ai eval run`)',
  ],
  examples: [
    'aisaaskit console ai eval harvest --from-eval eval-agent-a1b2c3d4 --dir . --json',
    'aisaaskit console ai eval harvest --session-file ./failed-sessions.jsonl --env sandbox --push --json',
    'aisaaskit console ai eval harvest --from-eval eval-agent-a1b2c3d4 --dry-run --json',
  ],
}

// ---------------------------------------------------------------------------
// Service Registration & Handlers
// ---------------------------------------------------------------------------

export function registerAgentEvalService(registry: CommandRegistry): void {
  registry.registerService('console', 'builtin')

  // 1. aisaaskit console ai eval run
  registry.register(AGENT_EVAL_RUN_SPEC, async (ctx) => {
    const dir = resolveProjectDir(ctx)
    const projectId = ctx.project ?? getStringFlag(ctx.flags, 'project') ?? inferProjectIdFromDir(dir)
    const env = resolveTargetEnvFlag(ctx, 'local')
    const suiteFlag = getStringFlag(ctx.flags, 'suite')
    const baselineFlag = getStringFlag(ctx.flags, 'baseline')?.trim()
    const push = getBooleanFlag(ctx.flags, 'push')

    const suitePath = resolveSuiteFilePath(dir, ctx.cwd, suiteFlag)

    // Validate Control Plane auth up front when --push is requested so we fail fast with AUTH_REQUIRED (exit 4)
    const pushConn = push ? resolveAgentControlConnection(ctx, env, { requireAuth: true }) : null

    const evalId = `eval-agent-${randomBytes(4).toString('hex')}`
    const runId = makeId('run')

    const { report } = await runSuiteInChildProcess({
      suitePath,
      projectDir: dir,
      projectId,
      env,
      evalId,
    })

    // Save local snapshot to .aisaas/state/agent-evals/<eval_id>.json
    const stateDir = resolveEvalStateDir(dir)
    mkdirSync(stateDir, { recursive: true })
    const snapshotAbsPath = resolve(stateDir, `${evalId}.json`)
    const snapshotRelPath = relative(dir, snapshotAbsPath).split('\\').join('/')
    const snapshotRecord: SavedAgentEvalSnapshot = {
      ...report,
      eval_id: evalId,
      project_id: projectId,
      env,
      run_id: runId,
      suite_path: relative(dir, suitePath).split('\\').join('/'),
      saved_at: new Date().toISOString(),
      source: 'local',
    }
    const snapshotTmpPath = `${snapshotAbsPath}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(snapshotTmpPath, JSON.stringify(snapshotRecord, null, 2) + '\n', 'utf8')
    renameSync(snapshotTmpPath, snapshotAbsPath)

    // Optional baseline comparison
    let comparison: AgentEvalComparison | undefined
    if (baselineFlag) {
      const baselineSnap = await loadEvalSnapshot(ctx, baselineFlag, dir, projectId, env)
      comparison = compareEvalSnapshots(baselineSnap, snapshotRecord, {
        baselineRef: baselineFlag,
        candidateRef: evalId,
      })
    }

    // Optional push to unified Dashboard POST /v1/control/evaluations
    let pushed = false
    let dashboardResponse: unknown = undefined
    let artifactRef: string | undefined = undefined
    if (push && pushConn) {
      // Redact secrets/PII before uploading eval trace JSON to R2 (best-effort, never throws)
      const redactedSnapshot = redactSensitiveValue(snapshotRecord)
      const artifactUpload = await uploadArtifactToDashboard({
        dashboardUrl: pushConn.baseUrl,
        token: pushConn.token,
        projectId,
        env,
        kind: 'eval_trace',
        filename: `${evalId}.json`,
        contentType: 'application/json',
        content: JSON.stringify(redactedSnapshot, null, 2),
      })
      if (artifactUpload.ok) {
        artifactRef = artifactUpload.ref
      }

      const normalizedBaselineRef = baselineFlag && baselineFlag.length > 0 ? baselineFlag : undefined
      const normalizedCandidateRef = evalId.trim().length > 0 ? evalId.trim() : undefined
      const dashboardPayload: Record<string, unknown> = {
        evaluation_id: evalId,
        project_id: projectId,
        env,
        run_id: runId,
        suite: report.suite,
        ...(normalizedBaselineRef ? { baseline_ref: normalizedBaselineRef } : {}),
        ...(normalizedCandidateRef ? { candidate_ref: normalizedCandidateRef } : {}),
        status: report.verdict === 'passed' ? 'completed' : 'failed',
        verdict: report.verdict === 'invalid_judge' ? 'failed' : report.verdict,
        revision: 1,
        metrics: {
          ...report.totals,
          ...(report.suite_version ? { suite_version: report.suite_version } : {}),
          ...(report.scoring_version ? { scoring_version: report.scoring_version } : {}),
          canary: report.canary,
          cost_and_latency: report.cost_and_latency,
          raw_verdict: report.verdict,
        },
        evidence_refs: artifactRef ? [snapshotRelPath, artifactRef] : [snapshotRelPath],
      }
      try {
        dashboardResponse = await requestAgentControlApi(
          pushConn,
          'POST',
          controlApiPath('/evaluations'),
          dashboardPayload,
        )
        pushed = true
      } catch (err) {
        wrapControlApiError(err)
      }
    }

    const resultData = {
      eval_id: evalId,
      project_id: projectId,
      env,
      run_id: runId,
      suite: report.suite,
      ...(report.suite_version ? { suite_version: report.suite_version } : {}),
      suite_path: snapshotRecord.suite_path,
      snapshot_path: snapshotRelPath,
      verdict: report.verdict,
      report,
      ...(comparison ? { comparison } : {}),
      pushed,
      remote_applied: Boolean(pushed),
      ...(artifactRef ? { artifact_ref: artifactRef } : {}),
      ...(dashboardResponse !== undefined ? { dashboard_response: dashboardResponse } : {}),
    }

    if (report.verdict === 'invalid_judge') {
      return gateFailedResult(
        AGENT_EVAL_RUN_SPEC.id,
        resultData,
        `Agent eval judge is invalid: ${report.canary.survived}/${report.canary.total} canary counterexample(s) survived.`,
        'AGENT_EVAL_INVALID_JUDGE',
        'Tighten eval assertions so all known-bad canary counterexamples are killed before trusting this suite.',
      )
    }

    if (report.verdict === 'failed') {
      return gateFailedResult(
        AGENT_EVAL_RUN_SPEC.id,
        resultData,
        `Agent eval suite "${report.suite}" failed (${report.totals.passed}/${report.totals.total} passed, ${report.totals.failed} failed).`,
        'AGENT_EVAL_FAILED',
        `Inspect ${snapshotRelPath} or run \`aisaaskit console ai eval harvest --from-eval ${evalId}\` to capture failing regressions.`,
      )
    }

    if (comparison?.verdict === 'regressed') {
      return gateFailedResult(
        AGENT_EVAL_RUN_SPEC.id,
        resultData,
        `Agent eval regressed against baseline "${comparison.baseline_ref}" (pass_rate delta: ${comparison.deltas.pass_rate_delta}, newly failing: ${comparison.newly_failing.length}).`,
        'AGENT_EVAL_REGRESSED',
        `Compare details with \`aisaaskit console ai eval compare ${comparison.baseline_ref} ${evalId} --json\`.`,
      )
    }

    if (report.verdict === 'inconclusive') {
      return okResult(AGENT_EVAL_RUN_SPEC.id, resultData, {
        runId,
        verdict: 'inconclusive',
        notices: [
          `AGENT_EVAL_INCONCLUSIVE: Suite "${report.suite}" produced 0 evaluated cases (total=${report.totals.total}, skipped=${report.totals.skipped}). Add/enable cases before using this suite as a release gate.`,
        ],
      })
    }

    if (comparison?.verdict === 'inconclusive') {
      const reasonsText =
        comparison.incomparability_reasons.length > 0
          ? comparison.incomparability_reasons.join(', ')
          : 'INCOMPARABLE_SNAPSHOTS'
      return okResult(AGENT_EVAL_RUN_SPEC.id, resultData, {
        runId,
        verdict: 'inconclusive',
        notices: [
          `AGENT_EVAL_INCONCLUSIVE: Baseline comparison against "${comparison.baseline_ref}" is inconclusive (${reasonsText}); auto-promotion blocked.`,
          ...comparison.limitations,
        ],
      })
    }

    return okResult(AGENT_EVAL_RUN_SPEC.id, resultData, {
      runId,
      verdict: 'passed',
    })
  }, { service: 'console', owner: 'builtin' })

  // 2. aisaaskit console ai eval compare <baseline> <candidate>
  registry.register(AGENT_EVAL_COMPARE_SPEC, async (ctx) => {
    const dir = resolveProjectDir(ctx)
    const projectId = ctx.project ?? getStringFlag(ctx.flags, 'project') ?? inferProjectIdFromDir(dir)
    const env = resolveTargetEnvFlag(ctx, 'local')

    const baselineRef = (getStringFlag(ctx.flags, 'baseline') ?? ctx.positionals[0] ?? '').trim()
    const candidateRef = (getStringFlag(ctx.flags, 'candidate') ?? ctx.positionals[1] ?? '').trim()

    if (!baselineRef || !candidateRef) {
      throw new CliExecutionError({
        code: 'MISSING_EVAL_REF',
        category: 'args',
        reason: 'Both baseline and candidate eval references are required.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Usage: `aisaaskit console ai eval compare <baseline> <candidate> --json` or pass `--baseline <ref> --candidate <ref>`.',
      })
    }

    const baselineSnap = await loadEvalSnapshot(ctx, baselineRef, dir, projectId, env)
    const candidateSnap = await loadEvalSnapshot(ctx, candidateRef, dir, projectId, env)
    const approveBaselineChange = getBooleanFlag(ctx.flags, 'approve-baseline-change')
    const comparison = compareEvalSnapshots(baselineSnap, candidateSnap, {
      baselineRef,
      candidateRef,
      approveBaselineChange,
    })

    if (comparison.verdict === 'regressed') {
      return gateFailedResult(
        AGENT_EVAL_COMPARE_SPEC.id,
        comparison,
        `Candidate "${candidateRef}" regressed against baseline "${baselineRef}" (pass_rate delta: ${comparison.deltas.pass_rate_delta}, newly failing: ${comparison.newly_failing.length}).`,
        'AGENT_EVAL_REGRESSED',
      )
    }

    const envelopeVerdict: Verdict =
      comparison.verdict === 'inconclusive'
        ? 'inconclusive'
        : comparison.candidate_verdict === 'failed' || comparison.candidate_verdict === 'invalid_judge'
          ? 'failed'
          : comparison.promotable
            ? 'passed'
            : 'inconclusive'
    const notices: string[] = []
    if (comparison.verdict === 'inconclusive') {
      const reasons =
        comparison.incomparability_reasons.length > 0
          ? comparison.incomparability_reasons.join(', ')
          : 'INSUFFICIENT_OR_INCOMPARABLE_DATA'
      notices.push(
        `AGENT_EVAL_INCONCLUSIVE: Comparison between "${baselineRef}" and "${candidateRef}" is inconclusive (${reasons}); auto-promotion blocked.`,
      )
    } else if (!comparison.promotable) {
      notices.push(
        `AGENT_EVAL_NOT_PROMOTABLE: Candidate "${candidateRef}" has verdict "${comparison.candidate_verdict}"; auto-promotion blocked until candidate passes.`,
      )
    }
    for (const lim of comparison.limitations) {
      notices.push(lim)
    }
    return okResult(AGENT_EVAL_COMPARE_SPEC.id, comparison, {
      verdict: envelopeVerdict,
      ...(notices.length > 0 ? { notices } : {}),
    })
  }, { service: 'console', owner: 'builtin' })

  // 3. aisaaskit console ai eval harvest
  registry.register(AGENT_EVAL_HARVEST_SPEC, async (ctx) => {
    const dir = resolveProjectDir(ctx)
    const projectId = ctx.project ?? getStringFlag(ctx.flags, 'project') ?? inferProjectIdFromDir(dir)
    const env = resolveTargetEnvFlag(ctx, 'sandbox')
    const sessionFileFlag = getStringFlag(ctx.flags, 'session-file')?.trim()
    const fromEvalFlag = getStringFlag(ctx.flags, 'from-eval')?.trim()
    const limitRaw = getStringFlag(ctx.flags, 'limit')
    const limit = limitRaw ? Math.max(1, Number.parseInt(limitRaw, 10) || 10) : 10
    const push = getBooleanFlag(ctx.flags, 'push')
    const dryRun = ctx.dryRun

    // Validate Control Plane auth up front if --push is active (and not --dry-run)
    const pushConn =
      push && !dryRun ? resolveAgentControlConnection(ctx, env, { requireAuth: true }) : null

    const redactionCounter = { count: 0 }
    let sourceLabel = ''
    let candidates: GoldenCaseCandidatePayload[] = []

    if (fromEvalFlag) {
      const snap = await loadEvalSnapshot(ctx, fromEvalFlag, dir, projectId, env)
      sourceLabel = `eval:${snap.eval_id}`
      candidates = harvestCandidatesFromEvalSnapshot(snap, projectId, env, limit, redactionCounter)
    } else if (sessionFileFlag) {
      const absFromDir = resolve(dir, sessionFileFlag)
      const absFromCwd = resolve(ctx.cwd, sessionFileFlag)
      const sessionPath = existsSync(absFromDir) ? absFromDir : absFromCwd
      if (!existsSync(sessionPath) || !statSync(sessionPath).isFile()) {
        throw new CliExecutionError({
          code: 'SESSION_FILE_NOT_FOUND',
          category: 'args',
          reason: `Session file not found: "${sessionFileFlag}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      sourceLabel = `session-file:${basename(sessionPath)}`
      const sessions = loadSessionsFromFile(sessionPath)
      candidates = harvestCandidatesFromSessions(
        sessions,
        basename(sessionPath),
        projectId,
        env,
        limit,
        redactionCounter,
      )
    } else {
      const latestEvalId = findLatestLocalEvalId(dir)
      if (!latestEvalId) {
        throw new CliExecutionError({
          code: 'HARVEST_SOURCE_REQUIRED',
          category: 'args',
          reason: 'No --from-eval, --session-file, or local eval snapshot found to harvest from.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Pass `--from-eval <eval-id>` or `--session-file <path>` (or run `aisaaskit console ai eval run` first).',
        })
      }
      const snap = await loadEvalSnapshot(ctx, latestEvalId, dir, projectId, env)
      sourceLabel = `eval:${snap.eval_id}`
      candidates = harvestCandidatesFromEvalSnapshot(snap, projectId, env, limit, redactionCounter)
    }

    const outAbsPath = resolveGoldenCandidatesPath(dir)
    const outRelPath = relative(dir, outAbsPath).split('\\').join('/')

    if (!dryRun) {
      mkdirSync(resolve(dir, '.aisaas', 'state'), { recursive: true })
      const outTmpPath = `${outAbsPath}.${randomBytes(4).toString('hex')}.tmp`
      writeFileSync(
        outTmpPath,
        JSON.stringify(
          {
            schema_version: 1,
            project_id: projectId,
            env,
            source: sourceLabel,
            generated_at: new Date().toISOString(),
            redactions_count: redactionCounter.count,
            candidates,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      )
      renameSync(outTmpPath, outAbsPath)
    }

    const pushedCases: unknown[] = []
    if (push && !dryRun && pushConn) {
      for (const candidate of candidates) {
        try {
          const resp = await requestAgentControlApi(
            pushConn,
            'POST',
            controlApiPath('/golden-cases'),
            candidate,
          )
          pushedCases.push(resp)
        } catch (err) {
          wrapControlApiError(err)
        }
      }
    }

    const notices: string[] = []
    if (dryRun) {
      notices.push('Dry-run preview: golden candidates not written to disk or pushed to AISaaS Console.')
    }
    if (candidates.length === 0) {
      notices.push(`No failed cases or sessions matched harvest criteria from ${sourceLabel}.`)
    }

    return okResult(
      AGENT_EVAL_HARVEST_SPEC.id,
      {
        project_id: projectId,
        env,
        source: sourceLabel,
        dry_run: dryRun,
        harvested_count: candidates.length,
        redactions_count: redactionCounter.count,
        output_path: outRelPath,
        pushed: Boolean(push && !dryRun),
        pushed_count: pushedCases.length,
        ...(pushedCases.length > 0 ? { pushed_cases: pushedCases } : {}),
        candidates,
      },
      {
        verdict: candidates.length > 0 ? 'passed' : 'inconclusive',
        notices,
      },
    )
  }, { service: 'console', owner: 'builtin' })
}
