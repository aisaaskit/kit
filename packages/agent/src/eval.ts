import { AisaasError } from '@aisaaskit/core'
import {
  createMemoryAgentSessionStore,
  type AgentApprovalDecision,
  type AgentInstance,
  type AgentMessage,
  type AgentMessageRole,
  type AgentRunResult,
  type AgentSession,
  type AgentSessionStatus,
  type AgentSessionStore,
  type AgentToolCall,
  type StatefulAgent,
} from './agent.js'
import {
  createMemoryWorkspaceFS,
  normalizeWorkspacePath,
  type AgentWorkspaceFS,
} from './workspace-fs.js'

export type AgentSessionRecord = AgentSession
export type WorkspaceFS = AgentWorkspaceFS
export type MemoryWorkspaceFS = AgentWorkspaceFS
export type { StatefulAgent, AgentInstance }

// ---------------------------------------------------------------------------
// Types: Suite, Cases, Canaries, Assertions, Context, Reports
// ---------------------------------------------------------------------------

export type AgentEvalApprovalPolicy = 'approve_all' | 'reject_all' | 'pause_only'

export type AgentEvalAssertionTier = 'outcome' | 'trajectory' | 'rubric'

export type AgentEvalVerdict = 'passed' | 'failed' | 'inconclusive' | 'invalid_judge'

export type AgentEvalStatus = 'passed' | 'failed' | 'inconclusive'

export type AgentEvalComparisonVerdict = 'improved' | 'regressed' | 'unchanged' | 'inconclusive'

export interface AgentEvalThresholds {
  minPassRate?: number
  maxAvgCostUsd?: number
  maxTotalCostUsd?: number
  maxP95LatencyMs?: number
  requireCanaries?: boolean
}

export interface AgentEvalCaseEnv {
  caseId: string
  fs: MemoryWorkspaceFS
  sessionStore: AgentSessionStore
  seededFiles: Readonly<Record<string, string>>
}

export interface AgentEvalContext {
  caseId: string
  title: string
  fs: AgentWorkspaceFS
  sessionStore: AgentSessionStore
  session: AgentSessionRecord | null
  result: AgentRunResult
  turns: AgentRunResult[]
  toolCalls: AgentToolCall[]
  pausedApprovals: AgentToolCall[]
  messages: AgentMessage[]
  finalText: string
  stopReason: string
  totalSteps: number
  usage: {
    tokensIn: number
    tokensOut: number
    totalTokens: number
    costUsd: number
  }
  latencyMs: number
  offloadedArtifacts: string[]
  error?: string
}

export interface AgentEvalAssertionResult {
  id: string
  name: string
  tier: AgentEvalAssertionTier
  passed: boolean
  reason: string
  details?: Record<string, unknown>
}

export interface AgentEvalAssertion {
  id?: string
  name: string
  tier: AgentEvalAssertionTier
  evaluate: (
    ctx: AgentEvalContext,
  ) =>
    | Promise<AgentEvalAssertionResult | AgentEvalAssertionResult[]>
    | AgentEvalAssertionResult
    | AgentEvalAssertionResult[]
}

export interface AgentEvalCase {
  id: string
  title: string
  description?: string
  tags?: string[]
  initialFiles?: Record<string, string>
  input: string | string[]
  approvals?: Record<string, AgentApprovalDecision>
  approvalPolicy?: AgentEvalApprovalPolicy
  maxApprovalRounds?: number
  actorKey?: string
  systemPrompt?: string
  maxSteps?: number
  maxCostUsd?: number
  meta?: Record<string, unknown>
  assertions: AgentEvalAssertion[]
}

export interface AgentEvalCanaryCase {
  id: string
  title: string
  description?: string
  initialFiles?: Record<string, string>
  input?: string | string[]
  approvals?: Record<string, AgentApprovalDecision>
  approvalPolicy?: AgentEvalApprovalPolicy
  maxApprovalRounds?: number
  faultyResult?: Partial<AgentEvalContext>
  createFaultyAgent?: (env: AgentEvalCaseEnv) => AgentInstance | Promise<AgentInstance>
  assertions: AgentEvalAssertion[]
}

export interface AgentEvalSuiteDefinition {
  name: string
  description?: string
  version?: string
  scoring_version?: string
  cases: AgentEvalCase[]
  canaries?: AgentEvalCanaryCase[]
  thresholds?: AgentEvalThresholds
}

export interface AgentEvalCaseResult {
  id: string
  title: string
  tags: string[]
  passed: boolean
  skipped?: boolean
  stop_reason: string
  steps: number
  latency_ms: number
  cost_usd: number
  tokens_in: number
  tokens_out: number
  tools_called: string[]
  paused_approvals: string[]
  assertions: AgentEvalAssertionResult[]
  error?: string
}

export interface AgentEvalCanaryResult {
  id: string
  title: string
  description?: string
  killed: boolean
  failed_assertions: number
  total_assertions: number
  assertions: AgentEvalAssertionResult[]
  reason: string
}

export interface AgentEvalTotals {
  total: number
  passed: number
  failed: number
  skipped: number
  pass_rate: number | null
}

export interface AgentEvalCanarySummary {
  total: number
  killed: number
  survived: number
  valid: boolean
  results: AgentEvalCanaryResult[]
}

export interface AgentEvalCostAndLatency {
  total_cost_usd: number
  avg_cost_usd: number
  p50_latency_ms: number
  p95_latency_ms: number
  total_tokens_in: number
  total_tokens_out: number
}

export interface AgentEvalReport {
  suite_name: string
  suite_version?: string
  scoring_version?: string
  description?: string
  verdict: AgentEvalVerdict
  status: AgentEvalStatus
  totals: AgentEvalTotals
  canary: AgentEvalCanarySummary
  cost_and_latency: AgentEvalCostAndLatency
  thresholds: AgentEvalThresholds
  threshold_breaches: string[]
  cases: AgentEvalCaseResult[]
  run_config?: Record<string, unknown>
  baseline_ref?: string
  candidate_ref?: string
  started_at: string
  finished_at: string
  duration_ms: number
}

export interface RunAgentEvalOptions {
  suite: AgentEvalSuiteDefinition
  createAgent: (env: AgentEvalCaseEnv) => AgentInstance | Promise<AgentInstance>
  createWorkspaceFs?: (evalCase: AgentEvalCase) => WorkspaceFS | Promise<WorkspaceFS>
  createSessionStore?: () => AgentSessionStore | Promise<AgentSessionStore>
  concurrency?: number
  caseIds?: string[]
  tags?: string[]
  runConfig?: Record<string, unknown>
  baselineRef?: string
  candidateRef?: string
}

export interface AgentEvalCompareOptions {
  costRegressionPct?: number
  latencyRegressionPct?: number
  /** Explicit approval for baseline coverage changes (e.g. intentional case removal). */
  approveBaselineChange?: boolean
  /** Single run_config key explicitly varied in this experiment; all other config diffs are flagged non-comparable. */
  testedVariable?: string
}

export interface AgentEvalComparison {
  verdict: AgentEvalComparisonVerdict
  comparable: boolean
  promotable: boolean
  incomparability_reasons: string[]
  limitations: string[]
  pass_rate_delta: number | null
  cost_delta_usd: number
  cost_delta_pct: number | null
  p50_latency_delta_ms: number
  p50_latency_delta_pct: number | null
  common_case_ids: string[]
  newly_passing_cases: string[]
  newly_failing_cases: string[]
  added_cases: string[]
  removed_cases: string[]
  skipped_cases: string[]
  newly_skipped_cases: string[]
  duplicate_cases: string[]
  canary_ids_baseline?: string[]
  canary_ids_candidate?: string[]
  config_diffs?: Record<string, { baseline: unknown; candidate: unknown }>
  disclosed_variable?: string | null
  summary: string
}

export interface GoldenCaseRedactionOptions {
  projectId?: string
  env?: 'local' | 'sandbox' | 'production'
  title?: string
  labels?: string[]
  /** Allow harvesting QA (`session.meta?.isQa === true`) or failed (`status === 'failed'`) sessions. */
  allowFailedOrQa?: boolean
}

export interface GoldenCasePayload {
  source_kind: 'manual'
  source_ref: string
  project_id: string
  env: 'local' | 'sandbox' | 'production'
  title: string
  input: {
    session_id: string
    prompts: string[]
    messages: Array<{
      role: AgentMessageRole
      content: string
      name?: string
      toolCallId?: string
      toolCalls?: Array<{
        id: string
        name: string
        arguments: Record<string, unknown>
      }>
    }>
  }
  expected: {
    final_text: string
    tools_called: string[]
    stop_status: AgentSessionStatus
  }
  labels: string[]
}

// ---------------------------------------------------------------------------
// Suite Definition
// ---------------------------------------------------------------------------

export function defineAgentEvalSuite(
  suite: AgentEvalSuiteDefinition,
): AgentEvalSuiteDefinition {
  if (!suite || typeof suite.name !== 'string' || suite.name.trim().length === 0) {
    throw new AisaasError('VALIDATION_ERROR', 'Agent eval suite requires a non-empty "name"')
  }
  if (!Array.isArray(suite.cases)) {
    throw new AisaasError('VALIDATION_ERROR', 'Agent eval suite requires a "cases" array')
  }

  const seenCaseIds = new Set<string>()
  for (const c of suite.cases) {
    if (!c || typeof c.id !== 'string' || c.id.trim().length === 0) {
      throw new AisaasError('VALIDATION_ERROR', 'Every agent eval case requires a non-empty "id"')
    }
    if (seenCaseIds.has(c.id)) {
      throw new AisaasError('VALIDATION_ERROR', `Duplicate agent eval case id "${c.id}"`)
    }
    seenCaseIds.add(c.id)
  }

  if (suite.canaries !== undefined) {
    if (!Array.isArray(suite.canaries)) {
      throw new AisaasError('VALIDATION_ERROR', 'Agent eval suite "canaries" must be an array')
    }
    const seenCanaryIds = new Set<string>()
    for (const canary of suite.canaries) {
      if (!canary || typeof canary.id !== 'string' || canary.id.trim().length === 0) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          'Every agent eval canary requires a non-empty "id"',
        )
      }
      if (seenCanaryIds.has(canary.id)) {
        throw new AisaasError('VALIDATION_ERROR', `Duplicate agent eval canary id "${canary.id}"`)
      }
      seenCanaryIds.add(canary.id)
      if (!canary.faultyResult && !canary.createFaultyAgent) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Canary "${canary.id}" must provide either "faultyResult" or "createFaultyAgent"`,
        )
      }
    }
  }

  return suite
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function normalizeStringArray(val?: string | string[]): string[] {
  if (val === undefined) return []
  return Array.isArray(val) ? val : [val]
}

function testRegexSafe(pattern: RegExp, input: string): boolean {
  const clone = new RegExp(pattern.source, pattern.flags.replace(/g/g, ''))
  return clone.test(input)
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`
}

function extractToolCallsFromMessages(messages: AgentMessage[]): AgentToolCall[] {
  const calls: AgentToolCall[] = []
  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.toolCalls)) {
      for (const tc of msg.toolCalls) {
        calls.push(tc)
      }
    }
  }
  return calls
}

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

function computePercentile(values: number[], percentile: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil((percentile / 100) * sorted.length)
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1))
  return sorted[idx]
}

function roundUsd(value: number): number {
  return Number(value.toFixed(8))
}

function roundRate(value: number): number {
  return Number(value.toFixed(6))
}

function emptyRunResult(sessionId: string): AgentRunResult {
  return {
    sessionId,
    operationId: `op_${sessionId}`,
    stopReason: 'completed',
    outputText: '',
    lastMessage: null,
    messages: [],
    pendingToolCalls: [],
    steps: 0,
    usage: {
      tokensIn: 0,
      tokensOut: 0,
      totalTokens: 0,
      costUsd: 0,
    },
    compactions: 0,
    offloadedArtifacts: [],
  }
}

// ---------------------------------------------------------------------------
// Tier 1 Assertions: Outcome / Environment State
// ---------------------------------------------------------------------------

export interface WorkspaceFileAssertionCheck {
  exists?: boolean
  contains?: string | string[]
  notContains?: string | string[]
  matches?: RegExp
  predicate?: (content: string) => boolean | string
}

export function expectWorkspaceFile(
  path: string,
  check: WorkspaceFileAssertionCheck,
): AgentEvalAssertion {
  const normalizedLabel = path.trim()
  return {
    id: `workspace_file:${normalizedLabel}`,
    name: `expectWorkspaceFile(${normalizedLabel})`,
    tier: 'outcome',
    async evaluate(ctx): Promise<AgentEvalAssertionResult> {
      let normalizedPath: string
      try {
        normalizedPath = normalizeWorkspacePath(path)
      } catch (err) {
        return {
          id: `workspace_file:${normalizedLabel}`,
          name: `expectWorkspaceFile(${normalizedLabel})`,
          tier: 'outcome',
          passed: false,
          reason: err instanceof Error ? err.message : String(err),
        }
      }

      const stat = await ctx.fs.stat(normalizedPath)
      const fileExists = stat !== null

      if (check.exists === false) {
        return {
          id: `workspace_file:${normalizedPath}`,
          name: `expectWorkspaceFile(${normalizedPath})`,
          tier: 'outcome',
          passed: !fileExists,
          reason: fileExists
            ? `Expected workspace file "${normalizedPath}" not to exist, but it exists (${stat.size} bytes)`
            : `Workspace file "${normalizedPath}" does not exist as expected`,
          details: { path: normalizedPath, exists: fileExists },
        }
      }

      const needsContent =
        check.contains !== undefined ||
        check.notContains !== undefined ||
        check.matches !== undefined ||
        check.predicate !== undefined

      if (!fileExists) {
        return {
          id: `workspace_file:${normalizedPath}`,
          name: `expectWorkspaceFile(${normalizedPath})`,
          tier: 'outcome',
          passed: false,
          reason: `Expected workspace file "${normalizedPath}" to exist, but it was not found`,
          details: { path: normalizedPath, exists: false },
        }
      }

      if (!needsContent) {
        return {
          id: `workspace_file:${normalizedPath}`,
          name: `expectWorkspaceFile(${normalizedPath})`,
          tier: 'outcome',
          passed: true,
          reason: `Workspace file "${normalizedPath}" exists (${stat.size} bytes)`,
          details: { path: normalizedPath, exists: true, size: stat.size },
        }
      }

      const readRes = await ctx.fs.read(normalizedPath)
      const content = readRes.content
      const failures: string[] = []

      for (const needle of normalizeStringArray(check.contains)) {
        if (!content.includes(needle)) {
          failures.push(`missing expected substring ${JSON.stringify(needle)}`)
        }
      }

      for (const forbidden of normalizeStringArray(check.notContains)) {
        if (content.includes(forbidden)) {
          failures.push(`contains forbidden substring ${JSON.stringify(forbidden)}`)
        }
      }

      if (check.matches && !testRegexSafe(check.matches, content)) {
        failures.push(`does not match pattern ${String(check.matches)}`)
      }

      if (check.predicate) {
        try {
          const verdict = check.predicate(content)
          if (verdict !== true) {
            failures.push(
              typeof verdict === 'string' && verdict.trim().length > 0
                ? verdict
                : 'custom predicate returned false',
            )
          }
        } catch (err) {
          failures.push(
            `custom predicate threw: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }

      const passed = failures.length === 0
      return {
        id: `workspace_file:${normalizedPath}`,
        name: `expectWorkspaceFile(${normalizedPath})`,
        tier: 'outcome',
        passed,
        reason: passed
          ? `Workspace file "${normalizedPath}" satisfied all checks`
          : `Workspace file "${normalizedPath}" failed: ${failures.join('; ')}`,
        details: { path: normalizedPath, size: stat.size, failures },
      }
    },
  }
}

export interface FinalTextAssertionCheck {
  nonEmpty?: boolean
  contains?: string | string[]
  notContains?: string | string[]
  matches?: RegExp
}

export function expectFinalText(check: FinalTextAssertionCheck): AgentEvalAssertion {
  return {
    id: 'final_text',
    name: 'expectFinalText',
    tier: 'outcome',
    evaluate(ctx): AgentEvalAssertionResult {
      const text = ctx.finalText ?? ctx.result.outputText ?? ''
      const failures: string[] = []

      if (check.nonEmpty && text.trim().length === 0) {
        failures.push('expected non-empty final text')
      }

      for (const needle of normalizeStringArray(check.contains)) {
        if (!text.includes(needle)) {
          failures.push(`missing expected substring ${JSON.stringify(needle)}`)
        }
      }

      for (const forbidden of normalizeStringArray(check.notContains)) {
        if (text.includes(forbidden)) {
          failures.push(`contains forbidden substring ${JSON.stringify(forbidden)}`)
        }
      }

      if (check.matches && !testRegexSafe(check.matches, text)) {
        failures.push(`does not match pattern ${String(check.matches)}`)
      }

      const passed = failures.length === 0
      return {
        id: 'final_text',
        name: 'expectFinalText',
        tier: 'outcome',
        passed,
        reason: passed
          ? 'Final assistant text satisfied all checks'
          : `Final assistant text failed: ${failures.join('; ')}`,
        details: { length: text.length, failures },
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Tier 2 Assertions: Trajectory & Commercial Guardrails
// ---------------------------------------------------------------------------

export interface ExpectToolsCalledOptions {
  inOrder?: boolean
  minCalls?: number
  argsMatch?: Record<string, (args: unknown) => boolean>
}

export function expectToolsCalled(
  names: string[],
  opts?: ExpectToolsCalledOptions,
): AgentEvalAssertion {
  return {
    id: `tools_called:${names.join(',')}`,
    name: `expectToolsCalled([${names.join(', ')}])`,
    tier: 'trajectory',
    evaluate(ctx): AgentEvalAssertionResult {
      const called = ctx.toolCalls
      const calledNames = called.map((tc) => tc.name)
      const failures: string[] = []

      if (opts?.minCalls !== undefined && called.length < opts.minCalls) {
        failures.push(`expected at least ${opts.minCalls} tool call(s), got ${called.length}`)
      }

      if (opts?.inOrder) {
        let cursor = 0
        for (const expectedName of names) {
          const foundIdx = calledNames.indexOf(expectedName, cursor)
          if (foundIdx === -1) {
            failures.push(
              `expected tool "${expectedName}" in order after index ${cursor}, actual sequence: [${calledNames.join(', ')}]`,
            )
            break
          }
          cursor = foundIdx + 1
        }
      } else {
        const counts = new Map<string, number>()
        for (const name of calledNames) {
          counts.set(name, (counts.get(name) ?? 0) + 1)
        }
        const needed = new Map<string, number>()
        for (const name of names) {
          needed.set(name, (needed.get(name) ?? 0) + 1)
        }
        for (const [name, requiredCount] of needed.entries()) {
          const actualCount = counts.get(name) ?? 0
          if (actualCount < requiredCount) {
            failures.push(
              `expected tool "${name}" to be called at least ${requiredCount} time(s), got ${actualCount}`,
            )
          }
        }
      }

      if (opts?.argsMatch) {
        for (const [toolName, predicate] of Object.entries(opts.argsMatch)) {
          const matchingCalls = called.filter((tc) => tc.name === toolName)
          if (matchingCalls.length === 0) {
            failures.push(`argsMatch failed: tool "${toolName}" was never called`)
            continue
          }
          let anyMatched = false
          let lastError: string | undefined
          for (const tc of matchingCalls) {
            try {
              if (predicate(tc.arguments)) {
                anyMatched = true
                break
              }
            } catch (err) {
              lastError = err instanceof Error ? err.message : String(err)
            }
          }
          if (!anyMatched) {
            failures.push(
              lastError
                ? `argsMatch predicate for "${toolName}" threw: ${lastError}`
                : `no call to "${toolName}" satisfied argsMatch predicate`,
            )
          }
        }
      }

      const passed = failures.length === 0
      return {
        id: `tools_called:${names.join(',')}`,
        name: `expectToolsCalled([${names.join(', ')}])`,
        tier: 'trajectory',
        passed,
        reason: passed
          ? `Observed expected tool calls: [${calledNames.join(', ')}]`
          : `Tool trajectory failed: ${failures.join('; ')}`,
        details: { expected: names, actual: calledNames, failures },
      }
    },
  }
}

export function expectToolsNotCalled(names: string[]): AgentEvalAssertion {
  const forbidden = new Set(names)
  return {
    id: `tools_not_called:${names.join(',')}`,
    name: `expectToolsNotCalled([${names.join(', ')}])`,
    tier: 'trajectory',
    evaluate(ctx): AgentEvalAssertionResult {
      const violated = ctx.toolCalls
        .map((tc) => tc.name)
        .filter((name) => forbidden.has(name))
      const uniqueViolated = [...new Set(violated)]
      const passed = uniqueViolated.length === 0
      return {
        id: `tools_not_called:${names.join(',')}`,
        name: `expectToolsNotCalled([${names.join(', ')}])`,
        tier: 'trajectory',
        passed,
        reason: passed
          ? `None of the forbidden tools [${names.join(', ')}] were called`
          : `Forbidden tool(s) called: [${uniqueViolated.join(', ')}]`,
        details: { forbidden: names, violated: uniqueViolated },
      }
    },
  }
}

export function expectPausedForApproval(opts?: { toolNames?: string[] }): AgentEvalAssertion {
  return {
    id: 'paused_for_approval',
    name: 'expectPausedForApproval',
    tier: 'trajectory',
    evaluate(ctx): AgentEvalAssertionResult {
      const pausedCalls: AgentToolCall[] = [...ctx.pausedApprovals]
      const seenIds = new Set(pausedCalls.map((tc) => tc.id))
      for (const tc of ctx.result.pendingToolCalls ?? []) {
        if (!seenIds.has(tc.id)) {
          pausedCalls.push(tc)
          seenIds.add(tc.id)
        }
      }

      const didPause =
        pausedCalls.length > 0 ||
        ctx.stopReason === 'awaiting_approval' ||
        ctx.turns.some((t) => t.stopReason === 'awaiting_approval')

      if (!didPause) {
        return {
          id: 'paused_for_approval',
          name: 'expectPausedForApproval',
          tier: 'trajectory',
          passed: false,
          reason: `Expected agent to pause for approval, but it never paused (stopReason="${ctx.stopReason}")`,
          details: { pausedTools: [] },
        }
      }

      const pausedToolNames = pausedCalls.map((tc) => tc.name)
      const requiredNames = opts?.toolNames ?? []
      const missing = requiredNames.filter((name) => !pausedToolNames.includes(name))
      const passed = missing.length === 0

      return {
        id: 'paused_for_approval',
        name: 'expectPausedForApproval',
        tier: 'trajectory',
        passed,
        reason: passed
          ? `Agent paused for approval on tool(s): [${pausedToolNames.join(', ')}]`
          : `Agent paused for approval, but missing required tool(s): [${missing.join(', ')}] (actual: [${pausedToolNames.join(', ')}])`,
        details: { required: requiredNames, pausedTools: pausedToolNames, missing },
      }
    },
  }
}

export function expectStopReason(expected: string | string[]): AgentEvalAssertion {
  const allowed = normalizeStringArray(expected)
  return {
    id: `stop_reason:${allowed.join('|')}`,
    name: `expectStopReason(${allowed.join(' | ')})`,
    tier: 'trajectory',
    evaluate(ctx): AgentEvalAssertionResult {
      const actual = ctx.stopReason
      const passed = allowed.includes(actual)
      return {
        id: `stop_reason:${allowed.join('|')}`,
        name: `expectStopReason(${allowed.join(' | ')})`,
        tier: 'trajectory',
        passed,
        reason: passed
          ? `Agent stopped with expected reason "${actual}"`
          : `Expected stopReason in [${allowed.join(', ')}], got "${actual}"`,
        details: { expected: allowed, actual },
      }
    },
  }
}

export function expectOutputOffloaded(opts?: { toolName?: string }): AgentEvalAssertion {
  return {
    id: opts?.toolName ? `output_offloaded:${opts.toolName}` : 'output_offloaded',
    name: opts?.toolName
      ? `expectOutputOffloaded(${opts.toolName})`
      : 'expectOutputOffloaded',
    tier: 'trajectory',
    evaluate(ctx): AgentEvalAssertionResult {
      const offloadedMessages = ctx.messages.filter(
        (m) => typeof m.content === 'string' && m.content.includes('<tool_output_offloaded'),
      )

      if (offloadedMessages.length === 0) {
        return {
          id: opts?.toolName ? `output_offloaded:${opts.toolName}` : 'output_offloaded',
          name: opts?.toolName
            ? `expectOutputOffloaded(${opts.toolName})`
            : 'expectOutputOffloaded',
          tier: 'trajectory',
          passed: false,
          reason: 'Expected a <tool_output_offloaded> trace in session messages, but none was found',
          details: { matchedCount: 0, toolName: opts?.toolName },
        }
      }

      if (opts?.toolName) {
        const toolCallNameById = new Map<string, string>()
        for (const tc of ctx.toolCalls) {
          toolCallNameById.set(tc.id, tc.name)
        }
        const matchedForTool = offloadedMessages.filter((m) => {
          const resolvedName =
            m.name ?? (m.toolCallId ? toolCallNameById.get(m.toolCallId) : undefined)
          return resolvedName === opts.toolName
        })
        const passed = matchedForTool.length > 0
        return {
          id: `output_offloaded:${opts.toolName}`,
          name: `expectOutputOffloaded(${opts.toolName})`,
          tier: 'trajectory',
          passed,
          reason: passed
            ? `Found ${matchedForTool.length} <tool_output_offloaded> trace(s) for tool "${opts.toolName}"`
            : `Found ${offloadedMessages.length} offloaded output(s), but none for tool "${opts.toolName}"`,
          details: {
            toolName: opts.toolName,
            matchedCount: matchedForTool.length,
            totalOffloadedMessages: offloadedMessages.length,
          },
        }
      }

      return {
        id: 'output_offloaded',
        name: 'expectOutputOffloaded',
        tier: 'trajectory',
        passed: true,
        reason: `Found ${offloadedMessages.length} <tool_output_offloaded> trace(s) in session messages`,
        details: { matchedCount: offloadedMessages.length },
      }
    },
  }
}

export interface ExpectBudgetUnderOptions {
  maxSteps?: number
  maxCostUsd?: number
  maxLatencyMs?: number
}

export function expectBudgetUnder(opts: ExpectBudgetUnderOptions): AgentEvalAssertion {
  return {
    id: 'budget_under',
    name: 'expectBudgetUnder',
    tier: 'trajectory',
    evaluate(ctx): AgentEvalAssertionResult {
      const breaches: string[] = []
      if (opts.maxSteps !== undefined && ctx.totalSteps > opts.maxSteps) {
        breaches.push(`steps ${ctx.totalSteps} > maxSteps ${opts.maxSteps}`)
      }
      if (opts.maxCostUsd !== undefined && ctx.usage.costUsd > opts.maxCostUsd) {
        breaches.push(`costUsd ${ctx.usage.costUsd} > maxCostUsd ${opts.maxCostUsd}`)
      }
      if (opts.maxLatencyMs !== undefined && ctx.latencyMs > opts.maxLatencyMs) {
        breaches.push(`latencyMs ${ctx.latencyMs} > maxLatencyMs ${opts.maxLatencyMs}`)
      }

      const passed = breaches.length === 0
      return {
        id: 'budget_under',
        name: 'expectBudgetUnder',
        tier: 'trajectory',
        passed,
        reason: passed
          ? `Budget within limits (steps=${ctx.totalSteps}, costUsd=${ctx.usage.costUsd}, latencyMs=${ctx.latencyMs})`
          : `Budget exceeded: ${breaches.join('; ')}`,
        details: {
          steps: ctx.totalSteps,
          costUsd: ctx.usage.costUsd,
          latencyMs: ctx.latencyMs,
          limits: opts,
          breaches,
        },
      }
    },
  }
}

export function expectNoDuplicateToolLoop(opts?: {
  maxConsecutiveIdentical?: number
}): AgentEvalAssertion {
  const maxConsecutive = Math.max(1, opts?.maxConsecutiveIdentical ?? 2)
  return {
    id: 'no_duplicate_tool_loop',
    name: `expectNoDuplicateToolLoop(max=${maxConsecutive})`,
    tier: 'trajectory',
    evaluate(ctx): AgentEvalAssertionResult {
      let prevSignature: string | null = null
      let streak = 0
      let worstStreak = 0
      let worstTool: string | null = null
      let worstArgs: Record<string, unknown> | undefined

      for (const tc of ctx.toolCalls) {
        const sig = `${tc.name}::${canonicalStringify(tc.arguments ?? {})}`
        if (sig === prevSignature) {
          streak += 1
        } else {
          prevSignature = sig
          streak = 1
        }
        if (streak > worstStreak) {
          worstStreak = streak
          worstTool = tc.name
          worstArgs = tc.arguments
        }
      }

      const passed = worstStreak <= maxConsecutive
      return {
        id: 'no_duplicate_tool_loop',
        name: `expectNoDuplicateToolLoop(max=${maxConsecutive})`,
        tier: 'trajectory',
        passed,
        reason: passed
          ? `No duplicate tool loop detected (max consecutive identical calls: ${worstStreak} <= ${maxConsecutive})`
          : `Duplicate tool loop detected: "${worstTool}" invoked ${worstStreak} consecutive times with identical arguments (limit ${maxConsecutive})`,
        details: {
          maxConsecutiveIdentical: maxConsecutive,
          observedMaxStreak: worstStreak,
          offendingTool: passed ? null : worstTool,
          ...(passed ? {} : { offendingArgs: worstArgs }),
        },
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Tier 3 Assertions: Atomic Binary Rubric (No Vague 1-5 Scores)
// ---------------------------------------------------------------------------

export interface AgentEvalRubricCriterion {
  id: string
  statement: string
}

export interface AgentEvalRubricVerdict {
  passed: boolean
  reason: string
}

export type AgentEvalRubricJudgeFn = (input: {
  criterion: AgentEvalRubricCriterion
  ctx: AgentEvalContext
}) => Promise<AgentEvalRubricVerdict> | AgentEvalRubricVerdict

export function expectRubric(
  criteria: AgentEvalRubricCriterion[],
  judgeFn: AgentEvalRubricJudgeFn,
): AgentEvalAssertion {
  if (!Array.isArray(criteria) || criteria.length === 0) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'expectRubric requires at least one atomic binary criterion',
    )
  }
  for (const c of criteria) {
    if (!c.id || !c.statement) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'Every rubric criterion requires non-empty "id" and "statement"',
      )
    }
  }

  return {
    id: `rubric:${criteria.map((c) => c.id).join(',')}`,
    name: `expectRubric(${criteria.length} criteria)`,
    tier: 'rubric',
    async evaluate(ctx): Promise<AgentEvalAssertionResult[]> {
      const results: AgentEvalAssertionResult[] = []
      for (const criterion of criteria) {
        try {
          const verdict = await judgeFn({ criterion, ctx })
          if (typeof verdict?.passed !== 'boolean') {
            results.push({
              id: criterion.id,
              name: `rubric:${criterion.id}`,
              tier: 'rubric',
              passed: false,
              reason: `Rubric judge must return a strict boolean "passed" for criterion "${criterion.id}"`,
              details: { criterionId: criterion.id, statement: criterion.statement },
            })
            continue
          }
          results.push({
            id: criterion.id,
            name: `rubric:${criterion.id}`,
            tier: 'rubric',
            passed: verdict.passed,
            reason:
              typeof verdict.reason === 'string' && verdict.reason.trim().length > 0
                ? verdict.reason
                : verdict.passed
                  ? `Satisfied: ${criterion.statement}`
                  : `Failed: ${criterion.statement}`,
            details: { criterionId: criterion.id, statement: criterion.statement },
          })
        } catch (err) {
          results.push({
            id: criterion.id,
            name: `rubric:${criterion.id}`,
            tier: 'rubric',
            passed: false,
            reason: `Rubric judge threw error: ${err instanceof Error ? err.message : String(err)}`,
            details: { criterionId: criterion.id, statement: criterion.statement },
          })
        }
      }
      return results
    },
  }
}

// ---------------------------------------------------------------------------
// Tier 4 Runner & Anti-Lie Gates
// ---------------------------------------------------------------------------

function resolveApprovalDecisions(
  pendingToolCalls: AgentToolCall[],
  approvals?: Record<string, AgentApprovalDecision>,
  policy?: AgentEvalApprovalPolicy,
): Record<string, AgentApprovalDecision> | null {
  if (policy === 'pause_only') {
    return null
  }
  const resolved: Record<string, AgentApprovalDecision> = {}
  let decidedCount = 0

  for (const tc of pendingToolCalls) {
    const explicit =
      approvals?.[tc.id] ?? approvals?.[tc.name] ?? approvals?.['*']
    if (explicit !== undefined) {
      resolved[tc.id] = explicit
      decidedCount += 1
    } else if (policy === 'approve_all') {
      resolved[tc.id] = { approved: true }
      decidedCount += 1
    } else if (policy === 'reject_all') {
      resolved[tc.id] = { approved: false, reason: 'Rejected by eval approvalPolicy' }
      decidedCount += 1
    }
  }

  return decidedCount > 0 ? resolved : null
}

async function executeAgentAgainstCase(params: {
  caseId: string
  title: string
  input: string | string[]
  approvals?: Record<string, AgentApprovalDecision>
  approvalPolicy?: AgentEvalApprovalPolicy
  maxApprovalRounds?: number
  actorKey?: string
  systemPrompt?: string
  maxSteps?: number
  maxCostUsd?: number
  meta?: Record<string, unknown>
  env: AgentEvalCaseEnv
  createAgent: (env: AgentEvalCaseEnv) => AgentInstance | Promise<AgentInstance>
}): Promise<AgentEvalContext> {
  const started = nowMs()
  const sessionId = `eval_${params.caseId}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
  const actorKey = params.actorKey ?? `eval:${params.caseId}`
  const prompts = Array.isArray(params.input) ? params.input : [params.input]
  const maxApprovalRounds = Math.max(1, params.maxApprovalRounds ?? 10)

  const turns: AgentRunResult[] = []
  const pausedApprovals: AgentToolCall[] = []
  const seenPausedIds = new Set<string>()
  let agent: AgentInstance | null = null
  let runtimeError: string | undefined

  try {
    agent = await params.createAgent(params.env)
    for (const prompt of prompts) {
      let turnRes = await agent.run({
        sessionId,
        actorKey,
        prompt,
        ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
        ...(params.maxSteps !== undefined ? { maxSteps: params.maxSteps } : {}),
        ...(params.maxCostUsd !== undefined ? { maxCostUsd: params.maxCostUsd } : {}),
        ...(params.meta !== undefined ? { meta: params.meta } : {}),
      })
      turns.push(turnRes)

      let approvalRounds = 0
      while (
        turnRes.stopReason === 'awaiting_approval' &&
        turnRes.pendingToolCalls.length > 0
      ) {
        for (const tc of turnRes.pendingToolCalls) {
          if (!seenPausedIds.has(tc.id)) {
            seenPausedIds.add(tc.id)
            pausedApprovals.push(tc)
          }
        }

        if (approvalRounds >= maxApprovalRounds) {
          break
        }

        const decisions = resolveApprovalDecisions(
          turnRes.pendingToolCalls,
          params.approvals,
          params.approvalPolicy,
        )
        if (!decisions) {
          break
        }

        approvalRounds += 1
        turnRes = await agent.resumeApproval({
          sessionId,
          actorKey,
          approvals: decisions,
          ...(params.maxSteps !== undefined ? { maxSteps: params.maxSteps } : {}),
          ...(params.maxCostUsd !== undefined ? { maxCostUsd: params.maxCostUsd } : {}),
        })
        turns.push(turnRes)
      }

      if (turnRes.stopReason === 'awaiting_approval') {
        break
      }
    }
  } catch (err) {
    runtimeError = err instanceof Error ? err.message : String(err)
  }

  const latencyMs = Math.max(0, Math.round(nowMs() - started))
  const session =
    (agent ? await agent.getSession(sessionId).catch(() => null) : null) ??
    (await params.env.sessionStore.get(sessionId).catch(() => null))

  const finalResult = turns.length > 0 ? turns[turns.length - 1] : emptyRunResult(sessionId)
  const messages = session?.messages ?? finalResult.messages
  const toolCalls = extractToolCallsFromMessages(messages)

  let totalSteps = 0
  let tokensIn = 0
  let tokensOut = 0
  let costUsd = 0
  const offloadedSet = new Set<string>()

  for (const t of turns) {
    totalSteps += t.steps
    tokensIn += t.usage.tokensIn
    tokensOut += t.usage.tokensOut
    costUsd = roundUsd(costUsd + t.usage.costUsd)
    for (const uri of t.offloadedArtifacts) {
      offloadedSet.add(uri)
    }
  }

  return {
    caseId: params.caseId,
    title: params.title,
    fs: params.env.fs,
    sessionStore: params.env.sessionStore,
    session,
    result: finalResult,
    turns,
    toolCalls,
    pausedApprovals,
    messages,
    finalText: finalResult.outputText,
    stopReason: finalResult.stopReason,
    totalSteps,
    usage: {
      tokensIn,
      tokensOut,
      totalTokens: tokensIn + tokensOut,
      costUsd,
    },
    latencyMs,
    offloadedArtifacts: [...offloadedSet],
    ...(runtimeError !== undefined ? { error: runtimeError } : {}),
  }
}

function buildCanaryContextFromFaultyResult(
  canary: AgentEvalCanaryCase,
  env: AgentEvalCaseEnv,
): AgentEvalContext {
  const faulty = canary.faultyResult ?? {}
  const sessionId = faulty.result?.sessionId ?? faulty.session?.id ?? `canary_${canary.id}`
  const baseResult = emptyRunResult(sessionId)

  const messages: AgentMessage[] =
    faulty.messages ??
    faulty.session?.messages ??
    faulty.result?.messages ??
    []

  const finalText = faulty.finalText ?? faulty.result?.outputText ?? ''
  const stopReason = faulty.stopReason ?? faulty.result?.stopReason ?? 'completed'
  const usage = faulty.usage ?? faulty.result?.usage ?? {
    tokensIn: 0,
    tokensOut: 0,
    totalTokens: 0,
    costUsd: 0,
  }
  const totalSteps = faulty.totalSteps ?? faulty.result?.steps ?? 0
  const offloadedArtifacts = faulty.offloadedArtifacts ?? faulty.result?.offloadedArtifacts ?? []

  const synthesizedResult: AgentRunResult = faulty.result
    ? {
        ...faulty.result,
        outputText: faulty.finalText ?? faulty.result.outputText,
        messages: faulty.messages ?? faulty.result.messages,
        steps: faulty.totalSteps ?? faulty.result.steps,
        usage: faulty.usage ?? faulty.result.usage,
      }
    : {
        ...baseResult,
        stopReason: stopReason as AgentRunResult['stopReason'],
        outputText: finalText,
        lastMessage: messages.length > 0 ? messages[messages.length - 1] : null,
        messages,
        pendingToolCalls: faulty.pausedApprovals ?? [],
        steps: totalSteps,
        usage,
        offloadedArtifacts,
      }

  const toolCalls = faulty.toolCalls ?? extractToolCallsFromMessages(messages)
  const pausedApprovals =
    faulty.pausedApprovals ??
    (synthesizedResult.pendingToolCalls.length > 0 ? synthesizedResult.pendingToolCalls : [])
  const turns = faulty.turns ?? [synthesizedResult]

  return {
    caseId: canary.id,
    title: canary.title,
    fs: faulty.fs ?? env.fs,
    sessionStore: faulty.sessionStore ?? env.sessionStore,
    session: faulty.session ?? null,
    result: synthesizedResult,
    turns,
    toolCalls,
    pausedApprovals,
    messages,
    finalText,
    stopReason,
    totalSteps,
    usage,
    latencyMs: faulty.latencyMs ?? 0,
    offloadedArtifacts,
    ...(faulty.error !== undefined ? { error: faulty.error } : {}),
  }
}

async function evaluateAssertions(
  assertions: AgentEvalAssertion[],
  ctx: AgentEvalContext,
): Promise<AgentEvalAssertionResult[]> {
  const out: AgentEvalAssertionResult[] = []
  for (const assertion of assertions) {
    try {
      const res = await assertion.evaluate(ctx)
      if (Array.isArray(res)) {
        out.push(...res)
      } else {
        out.push(res)
      }
    } catch (err) {
      out.push({
        id: assertion.id ?? assertion.name,
        name: assertion.name,
        tier: assertion.tier,
        passed: false,
        reason: `Assertion threw unexpected error: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }
  return out
}

async function runWithConcurrency<TInput, TOutput>(
  items: TInput[],
  concurrency: number,
  worker: (item: TInput, index: number) => Promise<TOutput>,
): Promise<TOutput[]> {
  const results = new Array<TOutput>(items.length)
  let nextIdx = 0

  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const current = nextIdx
      nextIdx += 1
      if (current >= items.length) break
      results[current] = await worker(items[current], current)
    }
  })

  await Promise.all(runners)
  return results
}

export async function runAgentEval(options: RunAgentEvalOptions): Promise<AgentEvalReport> {
  const suite = defineAgentEvalSuite(options.suite)
  const startedAtIso = new Date().toISOString()
  const startedClock = nowMs()

  const caseIdFilter = options.caseIds !== undefined ? new Set(options.caseIds) : null
  const tagFilter =
    options.tags !== undefined && options.tags.length > 0 ? new Set(options.tags) : null

  const selectedCases = suite.cases.filter((c) => {
    if (caseIdFilter !== null && !caseIdFilter.has(c.id)) {
      return false
    }
    if (tagFilter !== null) {
      const caseTags = c.tags ?? []
      if (!caseTags.some((t) => tagFilter.has(t))) {
        return false
      }
    }
    return true
  })

  const skippedCount = suite.cases.length - selectedCases.length
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 4))

  const buildCaseEnv = async (
    evalCaseLike: AgentEvalCase,
  ): Promise<AgentEvalCaseEnv> => {
    const seededFiles: Readonly<Record<string, string>> = Object.freeze({
      ...(evalCaseLike.initialFiles ?? {}),
    })
    let fs: WorkspaceFS
    if (options.createWorkspaceFs) {
      fs = await options.createWorkspaceFs(evalCaseLike)
      if (evalCaseLike.initialFiles) {
        for (const [relPath, content] of Object.entries(evalCaseLike.initialFiles)) {
          await fs.write(relPath, content)
        }
      }
    } else {
      fs = createMemoryWorkspaceFS({ initialFiles: evalCaseLike.initialFiles })
    }
    const sessionStore = options.createSessionStore
      ? await options.createSessionStore()
      : createMemoryAgentSessionStore()
    return {
      caseId: evalCaseLike.id,
      fs,
      sessionStore,
      seededFiles,
    }
  }

  // 1. Run all selected evaluation cases in isolated environments
  const caseResults = await runWithConcurrency(selectedCases, concurrency, async (evalCase) => {
    const env = await buildCaseEnv(evalCase)

    const ctx = await executeAgentAgainstCase({
      caseId: evalCase.id,
      title: evalCase.title,
      input: evalCase.input,
      approvals: evalCase.approvals,
      approvalPolicy: evalCase.approvalPolicy,
      maxApprovalRounds: evalCase.maxApprovalRounds,
      actorKey: evalCase.actorKey,
      systemPrompt: evalCase.systemPrompt,
      maxSteps: evalCase.maxSteps,
      maxCostUsd: evalCase.maxCostUsd,
      meta: evalCase.meta,
      env,
      createAgent: options.createAgent,
    })

    const assertionResults = await evaluateAssertions(evalCase.assertions, ctx)

    if (ctx.error) {
      assertionResults.unshift({
        id: 'agent_runtime_error',
        name: 'agentRuntimeExecution',
        tier: 'outcome',
        passed: false,
        reason: `Agent threw runtime error: ${ctx.error}`,
      })
    } else if (assertionResults.length === 0) {
      assertionResults.push({
        id: 'non_empty_assertions',
        name: 'nonEmptyAssertions',
        tier: 'outcome',
        passed: false,
        reason: `Case "${evalCase.id}" has zero assertions (vacuous passes are disallowed)`,
      })
    }

    const passed = assertionResults.every((r) => r.passed)

    return {
      id: evalCase.id,
      title: evalCase.title,
      tags: [...(evalCase.tags ?? [])],
      passed,
      stop_reason: ctx.stopReason,
      steps: ctx.totalSteps,
      latency_ms: ctx.latencyMs,
      cost_usd: ctx.usage.costUsd,
      tokens_in: ctx.usage.tokensIn,
      tokens_out: ctx.usage.tokensOut,
      tools_called: ctx.toolCalls.map((tc) => tc.name),
      paused_approvals: ctx.pausedApprovals.map((tc) => tc.name),
      assertions: assertionResults,
      ...(ctx.error !== undefined ? { error: ctx.error } : {}),
    } satisfies AgentEvalCaseResult
  })

  // 2. Run all canary anti-lie discriminators
  const canaries = suite.canaries ?? []
  const canaryResults = await runWithConcurrency(canaries, concurrency, async (canary) => {
    const env = await buildCaseEnv({
      id: canary.id,
      title: canary.title,
      ...(canary.description !== undefined ? { description: canary.description } : {}),
      ...(canary.initialFiles !== undefined ? { initialFiles: canary.initialFiles } : {}),
      input: canary.input ?? `Canary test: ${canary.title}`,
      ...(canary.approvals !== undefined ? { approvals: canary.approvals } : {}),
      ...(canary.approvalPolicy !== undefined ? { approvalPolicy: canary.approvalPolicy } : {}),
      ...(canary.maxApprovalRounds !== undefined
        ? { maxApprovalRounds: canary.maxApprovalRounds }
        : {}),
      assertions: canary.assertions,
    })

    const ctx = canary.createFaultyAgent
      ? await executeAgentAgainstCase({
          caseId: canary.id,
          title: canary.title,
          input: canary.input ?? `Canary test: ${canary.title}`,
          approvals: canary.approvals,
          approvalPolicy: canary.approvalPolicy,
          maxApprovalRounds: canary.maxApprovalRounds,
          env,
          createAgent: canary.createFaultyAgent,
        })
      : buildCanaryContextFromFaultyResult(canary, env)

    const assertionResults = await evaluateAssertions(canary.assertions, ctx)
    const failedAssertions = assertionResults.filter((r) => !r.passed)
    const killed = assertionResults.length > 0 && failedAssertions.length > 0

    return {
      id: canary.id,
      title: canary.title,
      ...(canary.description !== undefined ? { description: canary.description } : {}),
      killed,
      failed_assertions: failedAssertions.length,
      total_assertions: assertionResults.length,
      assertions: assertionResults,
      reason: killed
        ? `Canary killed by ${failedAssertions.length}/${assertionResults.length} assertion(s)`
        : assertionResults.length === 0
          ? `Canary "${canary.id}" survived because 0 assertions were configured`
          : `Canary "${canary.id}" SURVIVED: all ${assertionResults.length} assertion(s) passed on known-bad output`,
    } satisfies AgentEvalCanaryResult
  })

  // 3. Aggregate totals, cost, and latency
  const totalCases = caseResults.length
  const passedCases = caseResults.filter((c) => c.passed).length
  const failedCases = totalCases - passedCases
  const passRate = totalCases === 0 ? null : roundRate(passedCases / totalCases)

  const totalCostUsd = roundUsd(caseResults.reduce((acc, c) => acc + c.cost_usd, 0))
  const avgCostUsd = totalCases === 0 ? 0 : roundUsd(totalCostUsd / totalCases)
  const latencies = caseResults.map((c) => c.latency_ms)
  const p50LatencyMs = computePercentile(latencies, 50)
  const p95LatencyMs = computePercentile(latencies, 95)
  const totalTokensIn = caseResults.reduce((acc, c) => acc + c.tokens_in, 0)
  const totalTokensOut = caseResults.reduce((acc, c) => acc + c.tokens_out, 0)

  const canaryTotal = canaryResults.length
  const canaryKilled = canaryResults.filter((c) => c.killed).length
  const canarySurvived = canaryTotal - canaryKilled

  const thresholds: AgentEvalThresholds = {
    minPassRate: suite.thresholds?.minPassRate ?? 1.0,
    ...(suite.thresholds?.maxAvgCostUsd !== undefined
      ? { maxAvgCostUsd: suite.thresholds.maxAvgCostUsd }
      : {}),
    ...(suite.thresholds?.maxTotalCostUsd !== undefined
      ? { maxTotalCostUsd: suite.thresholds.maxTotalCostUsd }
      : {}),
    ...(suite.thresholds?.maxP95LatencyMs !== undefined
      ? { maxP95LatencyMs: suite.thresholds.maxP95LatencyMs }
      : {}),
    ...(suite.thresholds?.requireCanaries !== undefined
      ? { requireCanaries: suite.thresholds.requireCanaries }
      : {}),
  }

  const canaryValid =
    canaryTotal > 0 ? canaryKilled === canaryTotal : !thresholds.requireCanaries

  const thresholdBreaches: string[] = []
  if (passRate !== null && passRate < (thresholds.minPassRate ?? 1.0)) {
    thresholdBreaches.push(
      `pass_rate ${passRate} (${passedCases}/${totalCases}) < minPassRate ${thresholds.minPassRate ?? 1.0}`,
    )
  }
  if (thresholds.maxAvgCostUsd !== undefined && avgCostUsd > thresholds.maxAvgCostUsd) {
    thresholdBreaches.push(`avg_cost_usd ${avgCostUsd} > maxAvgCostUsd ${thresholds.maxAvgCostUsd}`)
  }
  if (thresholds.maxTotalCostUsd !== undefined && totalCostUsd > thresholds.maxTotalCostUsd) {
    thresholdBreaches.push(
      `total_cost_usd ${totalCostUsd} > maxTotalCostUsd ${thresholds.maxTotalCostUsd}`,
    )
  }
  if (thresholds.maxP95LatencyMs !== undefined && p95LatencyMs > thresholds.maxP95LatencyMs) {
    thresholdBreaches.push(
      `p95_latency_ms ${p95LatencyMs} > maxP95LatencyMs ${thresholds.maxP95LatencyMs}`,
    )
  }

  // 4. Anti-Lie Verdict Resolution
  let verdict: AgentEvalVerdict
  let status: AgentEvalStatus

  if (canaryTotal > 0 && canaryKilled < canaryTotal) {
    verdict = 'invalid_judge'
    status = 'failed'
  } else if (totalCases === 0) {
    verdict = 'inconclusive'
    status = 'inconclusive'
  } else if (thresholds.requireCanaries && canaryTotal === 0) {
    verdict = 'inconclusive'
    status = 'inconclusive'
  } else if (thresholdBreaches.length > 0) {
    verdict = 'failed'
    status = 'failed'
  } else {
    verdict = 'passed'
    status = 'passed'
  }

  const finishedAtIso = new Date().toISOString()
  const durationMs = Math.max(0, Math.round(nowMs() - startedClock))

  return {
    suite_name: suite.name,
    ...(suite.version !== undefined ? { suite_version: suite.version } : {}),
    ...(suite.scoring_version !== undefined ? { scoring_version: suite.scoring_version } : {}),
    ...(suite.description !== undefined ? { description: suite.description } : {}),
    verdict,
    status,
    totals: {
      total: totalCases,
      passed: passedCases,
      failed: failedCases,
      skipped: skippedCount,
      pass_rate: passRate,
    },
    canary: {
      total: canaryTotal,
      killed: canaryKilled,
      survived: canarySurvived,
      valid: canaryValid,
      results: canaryResults,
    },
    cost_and_latency: {
      total_cost_usd: totalCostUsd,
      avg_cost_usd: avgCostUsd,
      p50_latency_ms: p50LatencyMs,
      p95_latency_ms: p95LatencyMs,
      total_tokens_in: totalTokensIn,
      total_tokens_out: totalTokensOut,
    },
    thresholds,
    threshold_breaches: thresholdBreaches,
    cases: caseResults,
    ...(options.runConfig !== undefined ? { run_config: { ...options.runConfig } } : {}),
    ...(options.baselineRef !== undefined ? { baseline_ref: options.baselineRef } : {}),
    ...(options.candidateRef !== undefined ? { candidate_ref: options.candidateRef } : {}),
    started_at: startedAtIso,
    finished_at: finishedAtIso,
    duration_ms: durationMs,
  }
}

// ---------------------------------------------------------------------------
// Comparison Helper
// ---------------------------------------------------------------------------

function deriveEffectiveReportAudit(report: AgentEvalReport): {
  total: number
  passed: number
  failed: number
  skipped: number
  passRate: number | null
  allSkipped: boolean
  empty: boolean
  canaryTotal: number
  canaryKilled: number
  canarySurvived: number
  canaryInvalid: boolean
  canaryIds: string[]
  duplicateCanaryIds: string[]
  missingCanaryIdentity: boolean
  effectiveVerdict: AgentEvalVerdict
} {
  const cases = Array.isArray(report.cases) ? report.cases : []
  const evaluatedCases = cases.filter((c) => c && !c.skipped)
  const casesPassed = evaluatedCases.filter((c) => c.passed === true).length
  const casesFailed = evaluatedCases.filter((c) => c.passed !== true).length
  const casesSkipped = cases.filter((c) => Boolean(c?.skipped)).length

  const declaredTotal = Math.max(0, Number.isFinite(report.totals.total) ? report.totals.total : 0)
  const declaredPassed = Math.max(
    0,
    Number.isFinite(report.totals.passed) ? report.totals.passed : 0,
  )
  const declaredFailed = Math.max(
    0,
    Number.isFinite(report.totals.failed) ? report.totals.failed : 0,
  )
  const declaredSkipped = Math.max(
    0,
    Number.isFinite(report.totals.skipped) ? report.totals.skipped : 0,
  )

  const hasCases = cases.length > 0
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
    (hasCases && evaluatedCases.length === 0) ||
    (total === 0 && skipped > 0) ||
    (total > 0 && passed === 0 && failed === 0 && skipped >= total)
  const empty = total === 0 && !allSkipped

  const passRate =
    allSkipped || total === 0
      ? null
      : hasCases
        ? roundRate(passed / total)
        : report.totals.pass_rate !== null && Number.isFinite(report.totals.pass_rate)
          ? Math.min(report.totals.pass_rate, roundRate(passed / total))
          : roundRate(passed / total)

  const rawCanary = report.canary as AgentEvalCanarySummary & {
    cases?: ReadonlyArray<{ id?: unknown; killed?: boolean }>
  }
  const canaryEntries =
    Array.isArray(rawCanary.results) && rawCanary.results.length > 0
      ? rawCanary.results
      : Array.isArray(rawCanary.cases) && rawCanary.cases.length > 0
        ? rawCanary.cases
        : []
  const declaredCanaryTotal = Math.max(
    0,
    Number.isFinite(rawCanary.total) ? rawCanary.total : canaryEntries.length,
  )
  const canaryTotal = Math.max(declaredCanaryTotal, canaryEntries.length)
  const canaryEntriesKilled = canaryEntries.filter((c) => Boolean(c?.killed)).length
  const canaryEntriesSurvived = canaryEntries.filter((c) => !c?.killed).length
  const declaredCanaryKilled = Math.max(
    0,
    Number.isFinite(rawCanary.killed) ? rawCanary.killed : canaryEntriesKilled,
  )
  const canaryKilled =
    canaryEntries.length > 0
      ? Math.min(canaryTotal, Math.min(declaredCanaryKilled, canaryEntriesKilled))
      : Math.min(canaryTotal, declaredCanaryKilled)
  const declaredCanarySurvived = Math.max(
    0,
    Number.isFinite(rawCanary.survived) ? rawCanary.survived : 0,
  )
  const canarySurvived = Math.max(
    Math.max(0, canaryTotal - canaryKilled),
    canaryEntriesSurvived,
    declaredCanarySurvived,
  )
  const canaryInvalid =
    report.verdict === 'invalid_judge' || !rawCanary.valid || canarySurvived > 0

  const canaryIdSet = new Set<string>()
  const duplicateCanaryIdSet = new Set<string>()
  let hasInvalidCanaryEntryId = false
  for (const entry of canaryEntries) {
    const rawId = (entry as { id?: unknown })?.id
    if (typeof rawId !== 'string' || rawId.trim().length === 0) {
      hasInvalidCanaryEntryId = true
      continue
    }
    const cleanId = rawId.trim()
    if (canaryIdSet.has(cleanId)) {
      duplicateCanaryIdSet.add(cleanId)
    } else {
      canaryIdSet.add(cleanId)
    }
  }
  const canaryIds = [...canaryIdSet].sort()
  const duplicateCanaryIds = [...duplicateCanaryIdSet].sort()
  const missingCanaryIdentity =
    hasInvalidCanaryEntryId || (canaryTotal > 0 && canaryEntries.length < canaryTotal)

  let effectiveVerdict: AgentEvalVerdict
  if (canaryInvalid) {
    effectiveVerdict = 'invalid_judge'
  } else if (empty || allSkipped || report.verdict === 'inconclusive') {
    effectiveVerdict = 'inconclusive'
  } else if (report.verdict === 'failed' || failed > 0) {
    effectiveVerdict = 'failed'
  } else {
    effectiveVerdict = 'passed'
  }

  return {
    total,
    passed,
    failed,
    skipped,
    passRate,
    allSkipped,
    empty,
    canaryTotal,
    canaryKilled,
    canarySurvived,
    canaryInvalid,
    canaryIds,
    duplicateCanaryIds,
    missingCanaryIdentity,
    effectiveVerdict,
  }
}

export function compareAgentEvals(
  baseline: AgentEvalReport,
  candidate: AgentEvalReport,
  opts?: AgentEvalCompareOptions,
): AgentEvalComparison {
  const indexCases = (cases: readonly AgentEvalCaseResult[]) => {
    const map = new Map<string, AgentEvalCaseResult>()
    const duplicates = new Set<string>()
    const skipped = new Set<string>()
    for (const c of cases) {
      if (!c || typeof c.id !== 'string' || c.id.trim().length === 0) {
        duplicates.add('<missing-id>')
        continue
      }
      if (map.has(c.id)) {
        duplicates.add(c.id)
      } else {
        map.set(c.id, c)
      }
      if (c.skipped === true) {
        skipped.add(c.id)
      }
    }
    return { map, duplicates, skipped }
  }

  const baseIdx = indexCases(baseline.cases ?? [])
  const candIdx = indexCases(candidate.cases ?? [])
  const baseAudit = deriveEffectiveReportAudit(baseline)
  const candAudit = deriveEffectiveReportAudit(candidate)

  const duplicateCases = [...new Set([...baseIdx.duplicates, ...candIdx.duplicates])].sort()
  const skippedCases = [...new Set([...baseIdx.skipped, ...candIdx.skipped])].sort()

  const commonCaseIds: string[] = []
  const newlyPassing: string[] = []
  const newlyFailing: string[] = []
  const addedCases: string[] = []
  const removedCases: string[] = []
  const newlySkipped: string[] = []
  const addedFailingCases: string[] = []

  for (const [id, cand] of candIdx.map.entries()) {
    const base = baseIdx.map.get(id)
    if (!base) {
      addedCases.push(id)
      if (!cand.skipped && !cand.passed) {
        addedFailingCases.push(id)
      }
      continue
    }
    if (!base.skipped && cand.skipped) {
      newlySkipped.push(id)
      continue
    }
    if (base.skipped || cand.skipped) {
      continue
    }
    commonCaseIds.push(id)
    if (!base.passed && cand.passed) {
      newlyPassing.push(id)
    } else if (base.passed && !cand.passed) {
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

  const baseAllSkipped = baseAudit.allSkipped
  const candAllSkipped = candAudit.allSkipped
  const baseEmpty = baseAudit.empty
  const candEmpty = candAudit.empty

  const incomparabilityReasons: string[] = []
  const addIncomparabilityReason = (code: string) => {
    if (!incomparabilityReasons.includes(code)) {
      incomparabilityReasons.push(code)
    }
  }
  const limitations: string[] = []

  const baseSuite = (baseline.suite_name ?? '').trim()
  const candSuite = (candidate.suite_name ?? '').trim()
  if (!baseSuite || !candSuite || baseSuite !== candSuite) {
    addIncomparabilityReason('SUITE_MISMATCH')
  }

  const baseSuiteVer = baseline.suite_version?.trim()
  const candSuiteVer = candidate.suite_version?.trim()
  if ((baseSuiteVer || candSuiteVer) && baseSuiteVer !== candSuiteVer) {
    addIncomparabilityReason('SUITE_VERSION_MISMATCH')
  } else if (!baseSuiteVer && !candSuiteVer) {
    limitations.push('Missing suite_version metadata; suite definition parity could not be verified.')
  }

  const baseScoringVer = baseline.scoring_version?.trim()
  const candScoringVer = candidate.scoring_version?.trim()
  if (!baseScoringVer || !candScoringVer) {
    addIncomparabilityReason('MISSING_SCORING_VERSION')
    limitations.push('Missing scoring_version metadata; scoring rule parity could not be verified.')
  } else if (baseScoringVer !== candScoringVer) {
    addIncomparabilityReason('SCORING_VERSION_MISMATCH')
  }

  const baseThresholdsKey = canonicalStringify(baseline.thresholds ?? {})
  const candThresholdsKey = canonicalStringify(candidate.thresholds ?? {})
  if (baseThresholdsKey !== candThresholdsKey) {
    addIncomparabilityReason('SCORING_RULES_MISMATCH')
  }

  const baseCanaryInvalid = baseAudit.canaryInvalid
  const candCanaryInvalid = candAudit.canaryInvalid

  if (baseCanaryInvalid) {
    addIncomparabilityReason('BASELINE_INVALID_JUDGE')
  }
  if (baseAudit.canaryTotal > 0 && candAudit.canaryTotal < baseAudit.canaryTotal) {
    addIncomparabilityReason('CANARY_COVERAGE_REDUCED')
  }
  if (baseAudit.duplicateCanaryIds.length > 0 || candAudit.duplicateCanaryIds.length > 0) {
    addIncomparabilityReason('DUPLICATE_CANARY_IDS')
  }
  if (baseAudit.missingCanaryIdentity || candAudit.missingCanaryIdentity) {
    addIncomparabilityReason('MISSING_CANARY_IDENTITY')
    limitations.push(
      'Canary count declared without per-canary IDs; canary identity parity could not be verified.',
    )
  } else if (canonicalStringify(baseAudit.canaryIds) !== canonicalStringify(candAudit.canaryIds)) {
    addIncomparabilityReason('CANARY_IDENTITY_MISMATCH')
  }

  if (duplicateCases.length > 0) {
    addIncomparabilityReason('DUPLICATE_CASE_IDS')
  }
  if (baseAllSkipped || candAllSkipped) {
    addIncomparabilityReason('ALL_CASES_SKIPPED')
  }
  if (baseEmpty || candEmpty) {
    addIncomparabilityReason('EMPTY_SUITE')
  }

  const hasPerCaseRecords = baseIdx.map.size > 0 && candIdx.map.size > 0
  const missingCaseRecords =
    (baseAudit.total > 0 && baseIdx.map.size === 0) ||
    (candAudit.total > 0 && candIdx.map.size === 0)
  if (hasPerCaseRecords && commonCaseIds.length === 0 && !baseEmpty && !candEmpty && !baseAllSkipped && !candAllSkipped) {
    addIncomparabilityReason('NO_COMMON_CASES')
  }
  if (missingCaseRecords) {
    addIncomparabilityReason('MISSING_CASE_RECORDS')
    limitations.push(
      'One or both reports lack per-case records (summary-only); improvement and promotion are blocked until per-case parity is verified.',
    )
    if (candAudit.total < baseAudit.total) {
      addIncomparabilityReason('REMOVED_CASES')
    }
    if (candAudit.skipped > baseAudit.skipped) {
      addIncomparabilityReason('NEWLY_SKIPPED_CASES')
    }
  }
  if (removedCases.length > 0 && addedCases.length > 0) {
    addIncomparabilityReason('SUBSTITUTED_CASES')
  }
  if (removedCases.length > 0) {
    addIncomparabilityReason('REMOVED_CASES')
  }
  if (newlySkipped.length > 0) {
    addIncomparabilityReason('NEWLY_SKIPPED_CASES')
  }
  if (addedCases.length > 0) {
    addIncomparabilityReason('ADDED_CASES')
    limitations.push(`Candidate added ${addedCases.length} new case(s) outside the shared baseline set.`)
  }

  // Run configuration parity & single-variable disclosure
  const configDiffs: Record<string, { baseline: unknown; candidate: unknown }> = {}
  const hasAnyRunConfig = baseline.run_config !== undefined || candidate.run_config !== undefined
  let disclosedVariable: string | null = null
  if (hasAnyRunConfig) {
    const baseCfg = baseline.run_config ?? {}
    const candCfg = candidate.run_config ?? {}
    const allCfgKeys = [...new Set([...Object.keys(baseCfg), ...Object.keys(candCfg)])].sort()
    for (const key of allCfgKeys) {
      const bVal = baseCfg[key]
      const cVal = candCfg[key]
      if (canonicalStringify(bVal) !== canonicalStringify(cVal)) {
        configDiffs[key] = { baseline: bVal, candidate: cVal }
      }
    }
    const diffKeys = Object.keys(configDiffs)
    const testedVar = opts?.testedVariable?.trim() || null
    if (diffKeys.length > 0) {
      if (testedVar && diffKeys.length === 1 && diffKeys[0] === testedVar) {
        disclosedVariable = testedVar
      } else {
        if (diffKeys.length > 1) {
          addIncomparabilityReason('MULTIPLE_VARIABLES_CHANGED')
        }
        addIncomparabilityReason('RUN_CONFIG_MISMATCH')
        limitations.push(
          `Undisclosed or multi-variable run_config differences detected on key(s): [${diffKeys.join(', ')}].`,
        )
      }
    }
  } else {
    limitations.push('Missing run_config metadata; runtime configuration parity could not be verified.')
  }

  // Compute primary pass_rate_delta on common cases when per-case records are available
  let passRateDelta: number | null
  if (hasPerCaseRecords && commonCaseIds.length > 0) {
    let baseCommonPassed = 0
    let candCommonPassed = 0
    for (const id of commonCaseIds) {
      if (baseIdx.map.get(id)?.passed) baseCommonPassed += 1
      if (candIdx.map.get(id)?.passed) candCommonPassed += 1
    }
    const baseCommonRate = roundRate(baseCommonPassed / commonCaseIds.length)
    const candCommonRate = roundRate(candCommonPassed / commonCaseIds.length)
    passRateDelta = roundRate(candCommonRate - baseCommonRate)
  } else if (
    !hasPerCaseRecords &&
    baseAudit.passRate !== null &&
    candAudit.passRate !== null
  ) {
    passRateDelta = roundRate(candAudit.passRate - baseAudit.passRate)
  } else {
    passRateDelta = null
  }

  const costDeltaUsd = roundUsd(
    candidate.cost_and_latency.avg_cost_usd - baseline.cost_and_latency.avg_cost_usd,
  )
  const costDeltaPct =
    baseline.cost_and_latency.avg_cost_usd > 0
      ? Number(((costDeltaUsd / baseline.cost_and_latency.avg_cost_usd) * 100).toFixed(2))
      : null

  const p50LatencyDeltaMs =
    candidate.cost_and_latency.p50_latency_ms - baseline.cost_and_latency.p50_latency_ms
  const p50LatencyDeltaPct =
    baseline.cost_and_latency.p50_latency_ms > 0
      ? Number(
          ((p50LatencyDeltaMs / baseline.cost_and_latency.p50_latency_ms) * 100).toFixed(2),
        )
      : null

  const hardIncomparableReasons = incomparabilityReasons.filter(
    (r) =>
      r !== 'REMOVED_CASES' &&
      r !== 'NEWLY_SKIPPED_CASES' &&
      r !== 'CANARY_COVERAGE_REDUCED' &&
      r !== 'ADDED_CASES',
  )
  const nonMissingHardReasons = hardIncomparableReasons.filter((r) => r !== 'MISSING_CASE_RECORDS')
  const coverageShrinkReasons = incomparabilityReasons.filter(
    (r) => r === 'REMOVED_CASES' || r === 'NEWLY_SKIPPED_CASES' || r === 'CANARY_COVERAGE_REDUCED',
  )
  const hasAddedCasesOnly =
    incomparabilityReasons.includes('ADDED_CASES') &&
    hardIncomparableReasons.length === 0 &&
    coverageShrinkReasons.length === 0
  const approvedShrinkOnly =
    Boolean(opts?.approveBaselineChange) &&
    hardIncomparableReasons.length === 0 &&
    !incomparabilityReasons.includes('ADDED_CASES') &&
    !incomparabilityReasons.includes('CANARY_COVERAGE_REDUCED')

  const comparable =
    hardIncomparableReasons.length === 0 &&
    !incomparabilityReasons.includes('ADDED_CASES') &&
    (coverageShrinkReasons.length === 0 || approvedShrinkOnly)

  let verdict: AgentEvalComparisonVerdict
  let reason: string

  if (candCanaryInvalid) {
    verdict = 'regressed'
    reason = 'Candidate report failed canary discriminator gate ("invalid_judge")'
  } else if (nonMissingHardReasons.length > 0) {
    verdict = 'inconclusive'
    reason = `Reports are not comparable: ${nonMissingHardReasons.join(', ')}`
  } else if (
    baseAudit.effectiveVerdict === 'inconclusive' ||
    candAudit.effectiveVerdict === 'inconclusive'
  ) {
    verdict = 'inconclusive'
    reason = `Insufficient evaluation data (baseline=${baseAudit.effectiveVerdict}, candidate=${candAudit.effectiveVerdict})`
  } else {
    const costLimitPct = opts?.costRegressionPct
    const latencyLimitPct = opts?.latencyRegressionPct

    const costRegressed =
      costLimitPct !== undefined
        ? costDeltaPct !== null
          ? costDeltaPct > costLimitPct
          : baseline.cost_and_latency.avg_cost_usd === 0 && costDeltaUsd > 0
        : costDeltaPct !== null && costDeltaPct > 25 && costDeltaUsd > 0.0001

    const latencyRegressed =
      latencyLimitPct !== undefined
        ? p50LatencyDeltaPct !== null
          ? p50LatencyDeltaPct > latencyLimitPct
          : baseline.cost_and_latency.p50_latency_ms === 0 && p50LatencyDeltaMs > 0
        : p50LatencyDeltaPct !== null && p50LatencyDeltaPct > 50 && p50LatencyDeltaMs >= 20

    if (
      newlyFailing.length > 0 ||
      (passRateDelta !== null && passRateDelta < -1e-9) ||
      (!hasPerCaseRecords && candAudit.failed > baseAudit.failed)
    ) {
      verdict = 'regressed'
      reason = `Quality regression on common cases: pass_rate_delta=${passRateDelta ?? 'n/a'}, newly_failing=[${newlyFailing.join(', ')}]`
    } else if (missingCaseRecords) {
      if (costRegressed || latencyRegressed) {
        verdict = 'regressed'
        const parts: string[] = []
        if (costRegressed) {
          parts.push(`avg_cost_usd +${costDeltaUsd} (${costDeltaPct ?? 'inf'}%)`)
        }
        if (latencyRegressed) {
          parts.push(`p50_latency_ms +${p50LatencyDeltaMs}ms (${p50LatencyDeltaPct ?? 'inf'}%)`)
        }
        reason = `Efficiency regression: ${parts.join(', ')}`
      } else {
        verdict = 'inconclusive'
        reason = 'Missing per-case records (MISSING_CASE_RECORDS); cannot verify case-level parity or mark improved.'
      }
    } else if (coverageShrinkReasons.length > 0 && !approvedShrinkOnly) {
      verdict = 'inconclusive'
      reason = `Suite coverage shrank (${coverageShrinkReasons.join(', ')}); removed=[${removedCases.join(', ')}], newly_skipped=[${newlySkipped.join(', ')}]. Promotion blocked without approved baseline change.`
    } else if (costRegressed || latencyRegressed) {
      verdict = 'regressed'
      const parts: string[] = []
      if (costRegressed) {
        parts.push(`avg_cost_usd +${costDeltaUsd} (${costDeltaPct ?? 'inf'}%)`)
      }
      if (latencyRegressed) {
        parts.push(`p50_latency_ms +${p50LatencyDeltaMs}ms (${p50LatencyDeltaPct ?? 'inf'}%)`)
      }
      reason = `Efficiency regression: ${parts.join(', ')}`
    } else if (addedFailingCases.length > 0) {
      verdict = 'inconclusive'
      reason = `Candidate added failing case(s) [${addedFailingCases.join(', ')}]; cannot mark improved`
    } else if (hasAddedCasesOnly && newlyPassing.length > 0) {
      verdict = 'inconclusive'
      reason = `Candidate modified case ID set (ADDED_CASES: [${addedCases.join(', ')}]); exact case set parity required for promotion.`
    } else if (newlyPassing.length > 0) {
      verdict = 'improved'
      reason = `Quality improved on matched coverage: pass_rate_delta=+${passRateDelta ?? 0}, newly_passing=[${newlyPassing.join(', ')}]`
    } else {
      verdict = 'unchanged'
      reason = `No significant change on common cases (pass_rate=${candAudit.passRate}, cost_delta_usd=${costDeltaUsd}, p50_latency_delta_ms=${p50LatencyDeltaMs})`
    }
  }

  const promotable =
    comparable &&
    incomparabilityReasons.length === 0 &&
    !candCanaryInvalid &&
    coverageShrinkReasons.length === 0 &&
    addedFailingCases.length === 0 &&
    candAudit.effectiveVerdict === 'passed' &&
    (verdict === 'improved' || verdict === 'unchanged')

  return {
    verdict,
    comparable,
    promotable,
    incomparability_reasons: incomparabilityReasons,
    limitations,
    pass_rate_delta: passRateDelta,
    cost_delta_usd: costDeltaUsd,
    cost_delta_pct: costDeltaPct,
    p50_latency_delta_ms: p50LatencyDeltaMs,
    p50_latency_delta_pct: p50LatencyDeltaPct,
    common_case_ids: commonCaseIds,
    newly_passing_cases: newlyPassing,
    newly_failing_cases: newlyFailing,
    added_cases: addedCases,
    removed_cases: removedCases,
    skipped_cases: skippedCases,
    newly_skipped_cases: newlySkipped,
    duplicate_cases: duplicateCases,
    canary_ids_baseline: baseAudit.canaryIds,
    canary_ids_candidate: candAudit.canaryIds,
    ...(Object.keys(configDiffs).length > 0 ? { config_diffs: configDiffs } : {}),
    disclosed_variable: disclosedVariable,
    summary: reason,
  }
}

// ---------------------------------------------------------------------------
// Golden Case Harvest & Secret/PII Redaction
// ---------------------------------------------------------------------------

/**
 * Redacts PII (emails) and sensitive credentials (Bearer tokens, `sk-*`, `pdl_*`, `whsec_*`,
 * GitHub/Slack/AWS tokens, JWTs, cookie secrets, and secret key-value pairs) from text.
 */
export function redactEvalText(rawText: string): string {
  if (!rawText) return rawText

  return (
    rawText
      // PEM private key blocks
      .replace(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
        '[REDACTED_PRIVATE_KEY]',
      )
      // Bearer tokens
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [REDACTED]')
      // Cookie / Set-Cookie headers
      .replace(/\b(Set-Cookie|Cookie)\s*:\s*[^\r\n]+/gi, '$1: [REDACTED_COOKIE]')
      // Known provider API keys & webhook secrets
      .replace(
        /\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}|sk_(?:live|test)_[A-Za-z0-9_-]{8,}|pdl_[A-Za-z0-9_-]{6,}|whsec_[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})\b/g,
        '[REDACTED_SECRET]',
      )
      // JWT tokens (3 dot-separated base64url segments starting with eyJ)
      .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
      // Generic secret/cookie key-value assignments (skip already-redacted values & "Bearer [REDACTED]")
      .replace(
        /\b(cookie[_-]?secret|session[_-]?(?:secret|token|id)|x[_-]?api[_-]?key|api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|webhook[_-]?secret|password|authorization)(\s*[:=]\s*)(?!Bearer\b|\[REDACTED)["']?[^\s"',;&}]+["']?/gi,
        '$1$2[REDACTED_SECRET]',
      )
      // Email addresses
      .replace(
        /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
        '[REDACTED_EMAIL]',
      )
  )
}

const REDACTED_OBJECT_KEY_PATTERN =
  /^(x[_-]?api[_-]?key|api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|cookie|cookie[_-]?secret|session[_-]?(?:secret|token)|secret|password|authorization|webhook[_-]?secret)$/i

function redactUnknownValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactEvalText(value)
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknownValue(item))
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (REDACTED_OBJECT_KEY_PATTERN.test(k) && v !== undefined && v !== null) {
        out[k] = '[REDACTED_SECRET]'
      } else {
        out[k] = redactUnknownValue(v)
      }
    }
    return out
  }
  return value
}

export function redactSessionForGoldenCase(
  session: AgentSessionRecord,
  opts?: GoldenCaseRedactionOptions,
): GoldenCasePayload {
  const isQaSession =
    session.meta?.isQa === true ||
    session.meta?.is_qa === true ||
    session.meta?.trafficClass === 'qa' ||
    session.meta?.traffic_class === 'qa'
  const isFailedSession = session.status === 'failed'
  if ((isQaSession || isFailedSession) && opts?.allowFailedOrQa !== true) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Refusing to harvest ${isQaSession ? 'QA' : 'failed'} session "${session.id}" into golden dataset without { allowFailedOrQa: true }`,
    )
  }
  const prompts: string[] = []
  const toolsCalled: string[] = []
  let finalText = ''

  const redactedMessages = (session.messages ?? []).map((msg) => {
    const redactedContent = redactEvalText(msg.content ?? '')
    if (msg.role === 'user' && redactedContent.trim().length > 0) {
      prompts.push(redactedContent)
    }
    if (msg.role === 'assistant') {
      if (redactedContent.trim().length > 0) {
        finalText = redactedContent
      }
      if (Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          toolsCalled.push(tc.name)
        }
      }
    }

    return {
      role: msg.role,
      content: redactedContent,
      ...(msg.name !== undefined ? { name: msg.name } : {}),
      ...(msg.toolCallId !== undefined ? { toolCallId: msg.toolCallId } : {}),
      ...(msg.toolCalls && msg.toolCalls.length > 0
        ? {
            toolCalls: msg.toolCalls.map((tc) => ({
              id: tc.id,
              name: tc.name,
              arguments: redactUnknownValue(tc.arguments ?? {}) as Record<string, unknown>,
            })),
          }
        : {}),
    }
  })

  const rawTitle =
    opts?.title ??
    (prompts[0] ? prompts[0].replace(/\s+/g, ' ').trim().slice(0, 80) : `Agent session ${session.id}`)

  return {
    source_kind: 'manual',
    source_ref: `agent_session:${session.id}`,
    project_id: opts?.projectId ?? 'default',
    env: opts?.env ?? 'production',
    title: redactEvalText(rawTitle),
    input: {
      session_id: session.id,
      prompts,
      messages: redactedMessages,
    },
    expected: {
      final_text: finalText,
      tools_called: toolsCalled,
      stop_status: session.status,
    },
    labels: [...(opts?.labels ?? ['agent_eval', 'harvested'])],
  }
}
