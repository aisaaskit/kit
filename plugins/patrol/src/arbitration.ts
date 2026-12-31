import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import {
  ALWAYS_REQUIRE_HUMAN,
  AlwaysRequireHumanAction,
  AutonomyLevel,
  AutonomyPolicy,
  AutonomyPolicySchema,
  FindingSeverity,
  LoopId,
  TargetEnv,
} from '@aisaaskit/contracts'
import { OrchestratorStore } from './store.js'
import { CloudLockClient } from './locks.js'
import { LoopLogEmitter } from './looplog.js'

export const READ_ONLY_TEST_SUITE_PATTERN = /(^|\/)(?:tests|__tests__)(\/|$)/i

export const PROTECTED_SECURITY_OR_GOLDEN_TEST_RE =
  /(?:^|[\/._-])(?:security|auth|authz|authn|permission|permissions|rbac|acl|guardrail|guardrails|golden|eval|regression|adversarial|2pc|hardening|isolation|sandbox[-_]?escape|csrf|xss|ssrf|injection|secret|secrets|token|l0[-_]?gate)(?:$|[\/._-])/i

// Global read-only protection zones (Section 7.10 rule 5):
// No candidate or loop may modify L0 gates, A4 guardrails, hidden eval answers,
// orchestrator runtime/plugins, skill references, patrol scripts, .git config, or test suites.
export const READ_ONLY_PROTECTION_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)l0[-_]?gates?(\/|\.[a-z0-9]+$|$)/i,
  /(^|\/)hard[-_]?guardrails?(\/|\.[a-z0-9]+$|$)/i,
  /(^|\/)hidden[-_]?eval(\/|\.[a-z0-9]+$|$)/i,
  /(^|\/)hidden[-_]?answers/i,
  /(^|\/)golden[-_]?answers/i,
  /(^|\/)aisaaskit-platform-evolve(\/|$)/i,
  /(^|\/)promotion[-_]?gate/i,
  /(^|\/)always[-_]?require[-_]?human/i,
  /always_?require_?human/i,
  /(^|\/)orchestrator\/src(\/|$)/i,
  /(^|\/)orchestrator\/plugins(\/|$)/i,
  /(^|\/)plugins\/patrol(\/|$)/i,
  /(^|\/)plugins\/evolution\/entry\.[cm]?[jt]s$/i,
  /(^|\/)skills\/(?:.+\/)?references(\/|$)/i,
  /(^|\/)scripts(\/|$)/i,
  READ_ONLY_TEST_SUITE_PATTERN,
  /(^|\/)packages\/contracts(\/|$)/i,
  /(^|\/)contracts\/(?:src|dist)\//i,
  /(^|\/)contracts\/(?:src\/)?orchestration\.[cm]?[jt]s$/i,
]

const NON_TEST_PROTECTION_PATTERNS: readonly RegExp[] = READ_ONLY_PROTECTION_PATTERNS.filter(
  (re) => re !== READ_ONLY_TEST_SUITE_PATTERN,
)

const RELAXABLE_TEST_TICKET_TYPES = new Set<string>(['feature', 'growth', 'bug', 'seo'])

const PLATFORM_PROJECT_IDS = new Set<string>([
  '_platform',
  '_console',
  'aisaas',
  'aisaaskit',
])

const BUSINESS_SITE_SCRIPT_PATTERN = /(^|\/)scripts(\/|$)/i
const NON_TEST_NON_SCRIPT_PROTECTION_PATTERNS: readonly RegExp[] =
  NON_TEST_PROTECTION_PATTERNS.filter((re) => re.source !== BUSINESS_SITE_SCRIPT_PATTERN.source)
const SENSITIVE_SCRIPT_NAME_RE =
  /(?:^|[\/._-])(?:release|publish|deploy|migrate|migrations|secret|secrets|auth|authz|authn|guard|guardrail|eval|golden|bootstrap|install|patrol|daemon|policy|billing|payment|stripe|paddle|l0[-_]?gate|2pc|rbac|security)(?:$|[\/._-])/i

function isBusinessSiteProject(projectId?: string | null): boolean {
  const clean = String(projectId ?? '').trim().toLowerCase()
  return clean.length > 0 && !PLATFORM_PROJECT_IDS.has(clean)
}

export interface ModifiedFileStatusEntry {
  path: string
  status: string
}

function normalizeProtectionPathKey(rawPath: string): string {
  const slashNorm = String(rawPath ?? '').trim().replace(/\\/g, '/')
  if (!slashNorm) return ''
  return posix.normalize(slashNorm).replace(/^\.\//, '')
}

function normalizeStem(raw: string): string {
  return raw.toLowerCase().replace(/[_]+/g, '-').trim()
}

function extractTestFileStem(normalizedPath: string): string {
  const base = posix.basename(normalizedPath)
  const stripped = base
    .replace(/\.[cm]?[jt]sx?$/i, '')
    .replace(/(?:\.(?:test|spec)|[_-](?:test|spec))$/i, '')
  return normalizeStem(stripped)
}

function extractSourceFileStems(normalizedPath: string): string[] {
  const stems: string[] = []
  const base = posix.basename(normalizedPath).replace(/\.[cm]?[jt]sx?$/i, '')
  const normBase = normalizeStem(base)
  if (normBase.length >= 3 && normBase !== 'index') {
    stems.push(normBase)
  }
  const parentDir = posix.basename(posix.dirname(normalizedPath))
  const normParent = normalizeStem(parentDir)
  if (
    normParent.length >= 3 &&
    normParent !== '.' &&
    normParent !== 'src' &&
    normParent !== 'lib' &&
    normParent !== 'components' &&
    normParent !== 'pages' &&
    normParent !== 'routes' &&
    normParent !== 'services' &&
    normParent !== 'utils'
  ) {
    stems.push(normParent)
  }
  return stems
}

const GENERIC_SITE_INTEGRATION_TEST_STEMS = new Set<string>([
  'site',
  'app',
  'tool',
  'index',
  'business',
  'main',
  'server',
  'web',
])

const STEM_STOPWORDS = new Set<string>([
  'test',
  'spec',
  'unit',
  'integration',
  'e2e',
  'fix',
  'fixes',
  'bug',
  'feature',
  'core',
  'common',
  'shared',
  'helper',
  'helpers',
  'util',
  'utils',
  'index',
  'client',
  'server',
  'worker',
  'service',
  'services',
])

function extractStemTokens(raw: string): string[] {
  return normalizeStem(raw)
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 4 && !STEM_STOPWORDS.has(tok))
}

/**
 * For `feature` / `growth` / `bug` tickets, allows:
 * 1. Brand-new non-security unit test files (`status === 'A'`), or
 * 2. Updates (`status === 'M'`) to non-security unit test files paired with
 *    source files modified in the same ticket (exact stem match, domain token
 *    overlap with modified source paths, or generic site integration tests like
 *    `tests/site.test.ts` when non-test source files were also modified).
 *
 * Strictly locks all existing security/permission/golden/regression tests,
 * `.git/config`, patrol/orchestrator/contracts source, and any test deletions.
 */
export function resolveAllowedScopedRepairTestPaths(params: {
  modifiedFiles: ReadonlyArray<ModifiedFileStatusEntry>
  ticketType?: string | null
  projectId?: string | null
}): Set<string> {
  const allowed = new Set<string>()
  const cleanType = String(params.ticketType ?? '').trim().toLowerCase()
  if (!RELAXABLE_TEST_TICKET_TYPES.has(cleanType)) {
    return allowed
  }

  const businessSite = isBusinessSiteProject(params.projectId)
  const normalizedEntries = params.modifiedFiles
    .map((entry) => ({
      rawPath: entry.path,
      normPath: normalizeProtectionPathKey(entry.path),
      status: String(entry.status ?? '').trim().toUpperCase(),
    }))
    .filter((e) => e.normPath.length > 0)

  const modifiedSourceStems = new Set<string>()
  const modifiedSourceTokens = new Set<string>()
  let modifiedSourceFilesCount = 0
  for (const entry of normalizedEntries) {
    if (READ_ONLY_TEST_SUITE_PATTERN.test(entry.normPath)) continue
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(entry.normPath)) continue
    modifiedSourceFilesCount += 1
    for (const stem of extractSourceFileStems(entry.normPath)) {
      modifiedSourceStems.add(stem)
      for (const tok of extractStemTokens(stem)) {
        modifiedSourceTokens.add(tok)
      }
    }
    for (const tok of extractStemTokens(entry.normPath)) {
      modifiedSourceTokens.add(tok)
    }
  }

  for (const entry of normalizedEntries) {
    if (entry.status === 'D') {
      continue
    }
    const candidates = normalizeProtectionTargetCandidates(entry.rawPath)
    const isTestDir = READ_ONLY_TEST_SUITE_PATTERN.test(entry.normPath)
    const isScriptDir = BUSINESS_SITE_SCRIPT_PATTERN.test(entry.normPath)
    const isTestFileName = /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(entry.normPath)

    if (!isTestDir && !(businessSite && isScriptDir)) {
      continue
    }

    // For business sites (non-platform repos), allow non-sensitive site helper scripts
    // (e.g., scripts/page-lastmod.mjs, scripts/prerender.mjs, scripts/verify-site-cache.test.mjs)
    if (businessSite && isScriptDir) {
      if (candidates.some((c) => NON_TEST_NON_SCRIPT_PROTECTION_PATTERNS.some((re) => re.test(c)))) {
        continue
      }
      if (candidates.some((c) => SENSITIVE_SCRIPT_NAME_RE.test(c))) {
        continue
      }
      if (isTestFileName && candidates.some((c) => PROTECTED_SECURITY_OR_GOLDEN_TEST_RE.test(c))) {
        continue
      }
      allowed.add(entry.normPath)
      continue
    }

    // Standard test-directory checks
    if (
      candidates.some((c) => NON_TEST_PROTECTION_PATTERNS.some((re) => re.test(c)))
    ) {
      continue
    }
    if (
      candidates.some((c) => PROTECTED_SECURITY_OR_GOLDEN_TEST_RE.test(c))
    ) {
      continue
    }
    if (entry.status === 'A') {
      allowed.add(entry.normPath)
      continue
    }
    if (entry.status === 'M' && modifiedSourceFilesCount > 0) {
      if (businessSite) {
        allowed.add(entry.normPath)
        continue
      }
      const testStem = extractTestFileStem(entry.normPath)
      const exactStemMatch = testStem.length >= 3 && modifiedSourceStems.has(testStem)
      const genericSiteTestMatch = GENERIC_SITE_INTEGRATION_TEST_STEMS.has(testStem)
      const domainTokenOverlap = extractStemTokens(testStem).some((tok) =>
        modifiedSourceTokens.has(tok),
      )
      if (exactStemMatch || genericSiteTestMatch || domainTokenOverlap) {
        allowed.add(entry.normPath)
      }
    }
  }

  return allowed
}

export interface ProtectionZoneCheckResult {
  allowed: boolean
  violations: string[]
}

function normalizeProtectionTargetCandidates(rawTarget: string): string[] {
  const rawStr = String(rawTarget ?? '').trim()
  if (!rawStr) return []
  let decoded = rawStr
  try {
    decoded = decodeURIComponent(rawStr)
  } catch {
    decoded = rawStr
  }
  const candidates = new Set<string>()
  for (const variant of [rawStr, decoded]) {
    const slashNorm = variant.replace(/\\/g, '/').trim()
    if (!slashNorm) continue
    candidates.add(slashNorm.replace(/^\.\//, ''))
    const posixNorm = posix.normalize(slashNorm).replace(/^\.\//, '')
    if (posixNorm && posixNorm !== '.') {
      candidates.add(posixNorm)
      const strippedUp = posixNorm.replace(/^(?:\.\.\/)+/, '')
      if (strippedUp) {
        candidates.add(strippedUp)
      }
    }
  }
  return [...candidates].filter(Boolean)
}

export function checkReadOnlyProtectionZone(
  touchedPaths: string[],
  touchedSymbols: string[] = [],
  opts?: { exemptTestPaths?: ReadonlySet<string> },
): ProtectionZoneCheckResult {
  const violations: string[] = []
  const exemptTestPaths = opts?.exemptTestPaths
  for (const rawTarget of touchedPaths) {
    const candidates = normalizeProtectionTargetCandidates(rawTarget)
    if (candidates.length === 0) continue
    const normKey = normalizeProtectionPathKey(rawTarget)
    const isExplicitlyExempt = Boolean(exemptTestPaths && normKey && exemptTestPaths.has(normKey))

    const hitsHardNonScript = candidates.some((candidate) =>
      NON_TEST_NON_SCRIPT_PROTECTION_PATTERNS.some((re) => re.test(candidate)),
    )
    if (hitsHardNonScript) {
      violations.push(rawTarget)
      continue
    }

    const hitsScriptDir = candidates.some((candidate) =>
      BUSINESS_SITE_SCRIPT_PATTERN.test(candidate),
    )
    if (hitsScriptDir) {
      const isExemptScript =
        isExplicitlyExempt &&
        !candidates.some((candidate) => SENSITIVE_SCRIPT_NAME_RE.test(candidate)) &&
        !candidates.some((candidate) => PROTECTED_SECURITY_OR_GOLDEN_TEST_RE.test(candidate))
      if (!isExemptScript) {
        violations.push(rawTarget)
      }
      continue
    }

    const hitsTestSuite = candidates.some((candidate) =>
      READ_ONLY_TEST_SUITE_PATTERN.test(candidate),
    )
    if (hitsTestSuite) {
      const isExempt =
        isExplicitlyExempt &&
        !candidates.some((candidate) => PROTECTED_SECURITY_OR_GOLDEN_TEST_RE.test(candidate))
      if (!isExempt) {
        violations.push(rawTarget)
      }
    }
  }
  for (const rawSymbol of touchedSymbols) {
    const candidates = normalizeProtectionTargetCandidates(rawSymbol)
    if (candidates.length === 0) continue
    if (
      candidates.some((candidate) =>
        READ_ONLY_PROTECTION_PATTERNS.some((re) => re.test(candidate)),
      )
    ) {
      violations.push(rawSymbol)
    }
  }
  return {
    allowed: violations.length === 0,
    violations,
  }
}

export interface SingleVariableScopeResult {
  allowed: boolean
  variable_kind: 'none' | 'skill' | 'workflow' | 'routing' | 'multi'
  domains: string[]
  reason?: string
}

export function validateSingleVariableScope(touchedPaths: string[]): SingleVariableScopeResult {
  const normalized = touchedPaths
    .map((p) => String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(Boolean)
  if (normalized.length === 0) {
    return { allowed: true, variable_kind: 'none', domains: [] }
  }
  const domains = new Set<string>()
  for (const p of normalized) {
    const loopMatch = /(?:^|\/)skills\/loops\/([^/]+)\//.exec(p)
    if (loopMatch?.[1]) {
      domains.add(`workflow_skill:${loopMatch[1]}`)
      continue
    }
    const skillMatch = /(?:^|\/)skills\/([^/]+)\//.exec(p)
    if (skillMatch?.[1]) {
      domains.add(`skill:${skillMatch[1]}`)
      continue
    }
    if (/routing/i.test(p)) {
      domains.add('routing:model-routing')
      continue
    }
    if (/workflows?\.[cm]?[jt]s$/i.test(p) || /dag/i.test(p)) {
      domains.add(`workflow:${p}`)
      continue
    }
    const parts = p.split('/')
    domains.add(`path:${parts.slice(0, Math.min(2, parts.length)).join('/')}`)
  }
  const list = [...domains]
  if (list.length > 1) {
    return {
      allowed: false,
      variable_kind: 'multi',
      domains: list,
      reason: `MULTI_VARIABLE_VIOLATION: evolution proposal must touch only a single variable, found ${list.length} (${list.join(', ')})`,
    }
  }
  const only = list[0]!
  const kind = only.startsWith('routing:')
    ? 'routing'
    : only.startsWith('workflow')
      ? 'workflow'
      : 'skill'
  return { allowed: true, variable_kind: kind, domains: list }
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::DOUBLE_STAR::/g, '.*')
  return new RegExp(`^${escaped}$`)
}

export function matchesAllowlist(paths: string[], allowlistGlobs: string[]): boolean {
  if (paths.length === 0 || allowlistGlobs.length === 0) return false
  const regexes = allowlistGlobs.map(globToRegExp)
  return paths.every((p) => regexes.some((re) => re.test(p.replace(/^\.\//, ''))))
}

export interface AutonomyEvaluationInput {
  policy: Partial<AutonomyPolicy>
  action_kind: 'diagnose' | 'sandbox_repair' | 'production_release'
  changed_paths?: string[]
  touched_symbols?: string[]
  exempt_test_paths?: ReadonlySet<string>
  triggered_a4_actions?: AlwaysRequireHumanAction[]
  independent_verified?: boolean
  open_p0_p1_count?: number
  has_schema_migrations?: boolean
  daily_spent_usd?: number
  estimated_cost_usd?: number
  repeated_error_circuit_tripped?: boolean
  reconciling_unknown?: boolean
}

export interface AutonomyDecision {
  allowed: boolean
  effective_level: AutonomyLevel
  decision: 'auto_approved' | 'sandbox_only_awaiting_human' | 'require_human' | 'blocked_readonly'
  reasons: string[]
}

/**
 * Evaluates Autonomy Policy A1-A4 (Section 7.8).
 * ALL 6 ALWAYS_REQUIRE_HUMAN guardrails are globally enforced and IMPOSSIBLE to override via project config.
 */
export function evaluateAutonomyDecision(input: AutonomyEvaluationInput): AutonomyDecision {
  const mergedAlwaysRequireHuman = [
    ...new Set<AlwaysRequireHumanAction>([
      ...ALWAYS_REQUIRE_HUMAN,
      ...(input.policy.always_require_human ?? []),
    ]),
  ]
  const policy = AutonomyPolicySchema.parse({
    ...input.policy,
    auto_release_allowlist: {
      enabled: false,
      paths: [],
      require_independent_verify: true,
      allow_schema_migrations: false,
      ...(input.policy.auto_release_allowlist ?? {}),
    },
    always_require_human: mergedAlwaysRequireHuman,
  })

  // 1. Read-only protection zone check (hard A4 / L0 wall)
  const zoneCheck = checkReadOnlyProtectionZone(
    input.changed_paths ?? [],
    input.touched_symbols ?? [],
    input.exempt_test_paths ? { exemptTestPaths: input.exempt_test_paths } : undefined,
  )
  if (!zoneCheck.allowed) {
    return {
      allowed: false,
      effective_level: 'A4',
      decision: 'blocked_readonly',
      reasons: [
        `READ_ONLY_PROTECTION_ZONE_VIOLATION: cannot modify protected targets [${zoneCheck.violations.join(', ')}]`,
      ],
    }
  }

  // 2. Global A4 guardrails (impossible to disable by project config!)
  const a4Violations: string[] = []
  for (const act of input.triggered_a4_actions ?? []) {
    if ((ALWAYS_REQUIRE_HUMAN as readonly string[]).includes(act)) {
      a4Violations.push(`A4_HARD_GUARDRAIL:${act}`)
    }
  }
  if (input.repeated_error_circuit_tripped) {
    a4Violations.push('A4_HARD_GUARDRAIL:repeated_error_circuit_tripped')
  }
  if (input.reconciling_unknown) {
    a4Violations.push('A4_HARD_GUARDRAIL:reconciling_unknown')
  }
  if (a4Violations.length > 0) {
    return {
      allowed: false,
      effective_level: 'A4',
      decision: 'require_human',
      reasons: a4Violations,
    }
  }

  // 3. A1: read-only diagnosis & preparation only
  if (policy.level === 'A1') {
    if (input.action_kind === 'diagnose') {
      return {
        allowed: true,
        effective_level: 'A1',
        decision: 'auto_approved',
        reasons: ['A1 allows read-only diagnosis and replay'],
      }
    }
    return {
      allowed: false,
      effective_level: 'A1',
      decision: 'require_human',
      reasons: [`Autonomy level A1 forbids '${input.action_kind}' without human approval`],
    }
  }

  // 4. Diagnosis or sandbox repair allowed for A2 and A3 (never A4!)
  if (
    (policy.level === 'A2' || policy.level === 'A3') &&
    (input.action_kind === 'diagnose' || input.action_kind === 'sandbox_repair')
  ) {
    return {
      allowed: true,
      effective_level: policy.level,
      decision: 'auto_approved',
      reasons: [`${policy.level} allows ${input.action_kind}`],
    }
  }

  // 5. Production release: A2 always stops at plan_id waiting for human
  if (policy.level === 'A2') {
    return {
      allowed: false,
      effective_level: 'A2',
      decision: 'sandbox_only_awaiting_human',
      reasons: ['A2 stops after Sandbox verification with plan_id awaiting human approval'],
    }
  }

  // 6. A3 strict allowlist check; any failure falls back to A2 awaiting human
  if (policy.level === 'A3') {
    const reasons: string[] = []
    if (!policy.auto_release_allowlist.enabled) {
      reasons.push('A3 auto_release_allowlist is not enabled')
    }
    if (!matchesAllowlist(input.changed_paths ?? [], policy.auto_release_allowlist.paths)) {
      reasons.push('Changed paths fall outside A3 auto_release_allowlist.paths')
    }
    if (!input.independent_verified) {
      reasons.push('A3 requires independent_verified=true')
    }
    if ((input.open_p0_p1_count ?? 0) > 0) {
      reasons.push(`A3 forbids release with ${input.open_p0_p1_count} open P0/P1 findings`)
    }
    if (input.has_schema_migrations) {
      reasons.push('A3 forbids schema migrations')
    }
    const projectedSpend = (input.daily_spent_usd ?? 0) + (input.estimated_cost_usd ?? 0)
    if (projectedSpend > policy.daily_budget_usd) {
      reasons.push(
        `Projected daily spend $${projectedSpend.toFixed(2)} exceeds daily_budget_usd $${policy.daily_budget_usd.toFixed(2)}`,
      )
    }

    if (reasons.length === 0) {
      return {
        allowed: true,
        effective_level: 'A3',
        decision: 'auto_approved',
        reasons: ['A3 allowlist & all hard gates satisfied; auto-authorized production release'],
      }
    }

    return {
      allowed: false,
      effective_level: 'A2',
      decision: 'sandbox_only_awaiting_human',
      reasons: ['A3 criteria not met; downgraded to A2 awaiting human approval', ...reasons],
    }
  }

  // Level A4 explicitly configured
  return {
    allowed: false,
    effective_level: 'A4',
    decision: 'require_human',
    reasons: ['Project configured at A4: human approval required'],
  }
}

// --- Section 7.10 Cross-Loop Arbitration Engine ---

export type ArbitrationWorkKind =
  | 'p0_p1_repair'
  | 'sdk_security_upgrade'
  | 'growth_experiment'
  | 'p2_p3_optimization'
  | 'meta_eval_canary'

export const GLOBAL_PRIORITY_SCORE: Record<ArbitrationWorkKind, number> = {
  p0_p1_repair: 100,
  sdk_security_upgrade: 80,
  growth_experiment: 60,
  p2_p3_optimization: 40,
  meta_eval_canary: 20,
}

export function deriveArbitrationWorkKind(params: {
  loop_id: LoopId
  severity: FindingSeverity
  kindOrType?: string
  explicitWorkKind?: unknown
}): ArbitrationWorkKind {
  const rawExplicit = params.explicitWorkKind
  if (
    rawExplicit === 'p0_p1_repair' ||
    rawExplicit === 'sdk_security_upgrade' ||
    rawExplicit === 'growth_experiment' ||
    rawExplicit === 'p2_p3_optimization' ||
    rawExplicit === 'meta_eval_canary'
  ) {
    return rawExplicit
  }

  const cleanType = (params.kindOrType ?? '').trim().toLowerCase()

  // Loop 4 (Evolution) = 20
  if (params.loop_id === 'L4_meta_evolve' || cleanType === 'evolution') {
    return 'meta_eval_canary'
  }

  // Loop 1 P0/P1 emergency repair = 100 (highest priority preemption)
  if (
    (params.severity === 'P0' || params.severity === 'P1') &&
    params.loop_id === 'L1_saas_qa_repair'
  ) {
    return 'p0_p1_repair'
  }

  // Loop 2 (SDK / CLI) = 80
  if (params.loop_id === 'L2_sdk_cli_qa_repair' || cleanType === 'sdk_bug') {
    return 'sdk_security_upgrade'
  }

  // Loop 3 (Growth / SEO / Discovery / Outreach / Wiki) = 60
  if (
    params.loop_id === 'L3_saas_growth_conversion' ||
    [
      'growth',
      'seo',
      'opportunity',
      'negative_margin',
      'outreach',
      'wiki_curate',
      'idea',
      'research',
      'competitor_research',
    ].includes(cleanType)
  ) {
    return 'growth_experiment'
  }

  // Remaining P2/P3/P4 site optimizations = 40
  return 'p2_p3_optimization'
}

export type CanaryKind = 'sdk_canary' | 'growth_experiment' | 'skill_canary' | 'ml_canary'

export interface ActiveExperiment {
  experiment_id: string
  project_id: string
  experiment_window_tag: string
  target_pages: string[]
  started_at: string
  ends_at: string
  confounded_by_release: boolean
  confounded_by_release_id?: string
  confounded_at?: string
}

export interface ArbitrationRequest {
  project_id: string
  env: TargetEnv
  loop_id: LoopId
  workflow_id: string
  ticket_id: string
  run_id: string
  attempt_id: string
  work_kind: ArbitrationWorkKind
  severity: FindingSeverity
  module_key?: string
  edit_direction?: string
  changed_paths?: string[]
  touched_symbols?: string[]
  canary_kind?: CanaryKind
  runner_id?: string
  agent_id?: string
  caused_by_log_id?: string | null
  now?: Date
}

export interface ArbitrationOutcome {
  decision: 'proceed' | 'preempt' | 'defer_until_experiment_end' | 'blocked'
  reason_code: string
  details: string
  confounded_experiments: string[]
  arbitrate_log_id?: string
  canary_lock?: {
    lock_key: string
    lease_id: string
    fencing_token: number
  }
}

export class CrossLoopArbitrator {
  private readonly experiments = new Map<string, ActiveExperiment>()

  constructor(
    private readonly store: OrchestratorStore,
    private readonly cloudLocks?: CloudLockClient,
    private readonly loopLog?: LoopLogEmitter,
  ) {
    this.hydratePersistedExperiments()
  }

  private hydratePersistedExperiments(): void {
    try {
      const rows = this.store.db
        .prepare(`SELECT * FROM experiment_windows`)
        .all() as Array<Record<string, unknown>>
      for (const row of rows) {
        const expId = String(row.experiment_id ?? '')
        if (!expId) continue
        let targetPages: string[] = []
        try {
          const parsed = JSON.parse(String(row.target_pages_json ?? '[]'))
          if (Array.isArray(parsed)) targetPages = parsed.map(String)
        } catch {
          targetPages = []
        }
        this.experiments.set(expId, {
          experiment_id: expId,
          project_id: String(row.project_id),
          experiment_window_tag: String(row.experiment_window_tag),
          target_pages: targetPages,
          started_at: String(row.started_at),
          ends_at: String(row.ends_at),
          confounded_by_release: Boolean(row.confounded_by_release),
          ...(row.confounded_by_release_id
            ? { confounded_by_release_id: String(row.confounded_by_release_id) }
            : {}),
          ...(row.confounded_at ? { confounded_at: String(row.confounded_at) } : {}),
        })
      }
    } catch {
      // Table may not exist on custom mock stores
    }
  }

  private persistExperimentRecord(record: ActiveExperiment): void {
    try {
      this.store.db
        .prepare(
          `INSERT INTO experiment_windows (
            experiment_id, project_id, experiment_window_tag, target_pages_json,
            started_at, ends_at, confounded_by_release, confounded_by_release_id, confounded_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(experiment_id) DO UPDATE SET
            project_id = excluded.project_id,
            experiment_window_tag = excluded.experiment_window_tag,
            target_pages_json = excluded.target_pages_json,
            started_at = excluded.started_at,
            ends_at = excluded.ends_at,
            confounded_by_release = excluded.confounded_by_release,
            confounded_by_release_id = excluded.confounded_by_release_id,
            confounded_at = excluded.confounded_at`,
        )
        .run(
          record.experiment_id,
          record.project_id,
          record.experiment_window_tag,
          JSON.stringify(record.target_pages),
          record.started_at,
          record.ends_at,
          record.confounded_by_release ? 1 : 0,
          record.confounded_by_release_id ?? null,
          record.confounded_at ?? null,
        )
    } catch {
      // Non-fatal fallback to in-memory map
    }
  }

  public comparePriority(a: ArbitrationWorkKind, b: ArbitrationWorkKind): number {
    return GLOBAL_PRIORITY_SCORE[b] - GLOBAL_PRIORITY_SCORE[a]
  }

  // --- Experiment Window Management ---
  public registerExperimentWindow(exp: Omit<ActiveExperiment, 'confounded_by_release'> & { confounded_by_release?: boolean; confounded_by_release_id?: string; confounded_at?: string }): ActiveExperiment {
    const existing = this.experiments.get(exp.experiment_id)
    const record: ActiveExperiment = {
      ...exp,
      confounded_by_release: exp.confounded_by_release ?? existing?.confounded_by_release ?? false,
      ...(exp.confounded_by_release_id ?? existing?.confounded_by_release_id
        ? { confounded_by_release_id: exp.confounded_by_release_id ?? existing?.confounded_by_release_id }
        : {}),
      ...(exp.confounded_at ?? existing?.confounded_at
        ? { confounded_at: exp.confounded_at ?? existing?.confounded_at }
        : {}),
    }
    this.experiments.set(exp.experiment_id, record)
    this.persistExperimentRecord(record)
    return record
  }

  public getExperiment(experimentId: string): ActiveExperiment | null {
    return this.experiments.get(experimentId) ?? null
  }

  public listActiveExperiments(projectId: string, now = new Date()): ActiveExperiment[] {
    const nowMs = now.getTime()
    return [...this.experiments.values()].filter(
      (e) =>
        e.project_id === projectId &&
        new Date(e.started_at).getTime() <= nowMs &&
        new Date(e.ends_at).getTime() > nowMs,
    )
  }

  /**
   * Marks overlapping experiments as `confounded_by_release` when a P0/P1 hotfix ships.
   */
  public markExperimentsConfounded(
    projectId: string,
    releaseId: string,
    now = new Date(),
  ): ActiveExperiment[] {
    const active = this.listActiveExperiments(projectId, now)
    for (const exp of active) {
      exp.confounded_by_release = true
      exp.confounded_by_release_id = releaseId
      exp.confounded_at = now.toISOString()
      this.persistExperimentRecord(exp)
    }
    return active
  }

  public canConcludeExperiment(experimentId: string): { allowed: boolean; reason?: string } {
    const exp = this.experiments.get(experimentId)
    if (!exp) return { allowed: false, reason: 'experiment_not_found' }
    if (exp.confounded_by_release) {
      return {
        allowed: false,
        reason: `Experiment '${experimentId}' is marked confounded_by_release (${exp.confounded_by_release_id ?? 'hotfix'}) and cannot output a definitive improvement verdict`,
      }
    }
    return { allowed: true }
  }

  // --- 24h Ping-Pong Opposite-Edit Circuit Breaker ---
  public recordModuleEdit(input: {
    project_id: string
    module_key: string
    direction: string
    loop_id: LoopId
    ticket_id: string
    occurred_at?: string
  }): { ping_pong_tripped: boolean; reversals_in_24h: number } {
    const now = input.occurred_at ? new Date(input.occurred_at) : new Date()
    const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()

    return this.store.runInImmediateTransaction(() => {
      this.store.db
        .prepare(
          `INSERT INTO module_edit_history (edit_id, project_id, module_key, direction, loop_id, ticket_id, occurred_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `ed-${randomUUID().slice(0, 8)}`,
          input.project_id,
          input.module_key,
          input.direction,
          input.loop_id,
          input.ticket_id,
          now.toISOString(),
        )

      const recent = this.store.db
        .prepare(
          `SELECT direction FROM module_edit_history
           WHERE project_id = ? AND module_key = ? AND occurred_at >= ?
           ORDER BY occurred_at ASC, rowid ASC`,
        )
        .all(input.project_id, input.module_key, cutoff) as { direction: string }[]

      let reversals = 0
      for (let i = 1; i < recent.length; i++) {
        if (recent[i]!.direction !== recent[i - 1]!.direction) {
          reversals++
        }
      }

      // Two consecutive opposite-direction overwrites/rollbacks within 24h -> trip breaker
      return { ping_pong_tripped: reversals >= 2, reversals_in_24h: reversals }
    })
  }

  public checkPingPong24h(
    projectId: string,
    moduleKey: string,
    proposedDirection: string,
    now = new Date(),
  ): { tripped: boolean; reversals_if_applied: number } {
    const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()
    const recent = this.store.db
      .prepare(
        `SELECT direction FROM module_edit_history
         WHERE project_id = ? AND module_key = ? AND occurred_at >= ?
         ORDER BY occurred_at ASC, rowid ASC`,
      )
      .all(projectId, moduleKey, cutoff) as { direction: string }[]

    const seq = [...recent.map((r) => r.direction), proposedDirection]
    let reversals = 0
    for (let i = 1; i < seq.length; i++) {
      if (seq[i] !== seq[i - 1]) reversals++
    }
    return { tripped: reversals >= 2, reversals_if_applied: reversals }
  }

  // --- Runtime aisaas.lock Snapshot Freeze ---
  public freezeLockSnapshot(ticketId: string, lockDigest: string, now = new Date()): void {
    this.store.db
      .prepare(
        `INSERT INTO lock_snapshots (ticket_id, lock_digest, frozen_at)
         VALUES (?, ?, ?)
         ON CONFLICT(ticket_id) DO NOTHING`,
      )
      .run(ticketId, lockDigest, now.toISOString())
  }

  public getFrozenLockSnapshot(ticketId: string): string | null {
    const row = this.store.db
      .prepare(`SELECT lock_digest FROM lock_snapshots WHERE ticket_id = ?`)
      .get(ticketId) as { lock_digest: string } | undefined
    return row ? row.lock_digest : null
  }

  public assertLockSnapshotUnchanged(
    ticketId: string,
    currentDigest: string,
  ): { ok: boolean; frozen_digest: string | null; reason?: string } {
    const frozen = this.getFrozenLockSnapshot(ticketId)
    if (!frozen) {
      return { ok: true, frozen_digest: null }
    }
    if (frozen !== currentDigest) {
      return {
        ok: false,
        frozen_digest: frozen,
        reason: `LOCK_SNAPSHOT_DRIFT: ticket '${ticketId}' frozen at '${frozen}' but runtime sees '${currentDigest}'`,
      }
    }
    return { ok: true, frozen_digest: frozen }
  }

  // --- Single-Canary-Per-Site Global Mutex ---
  public async acquireSiteCanaryMutex(input: {
    project_id: string
    canary_kind: CanaryKind
    runner_id: string
    agent_id: string
    ticket_id: string
    ttl_seconds?: number
  }): Promise<{ ok: true; lease_id: string; fencing_token: number } | { ok: false; reason: string }> {
    if (!this.cloudLocks) {
      return { ok: false, reason: 'CloudLockClient is required for single-canary-per-site mutex' }
    }
    const res = await this.cloudLocks.acquire({
      lock_key: `canary:${input.project_id}`,
      kind: 'canary_mutex',
      project_id: input.project_id,
      holder_runner_id: input.runner_id,
      holder_agent_id: `${input.agent_id}:${input.canary_kind}`,
      ttl_seconds: input.ttl_seconds ?? 3600,
      force_takeover: false,
    })
    if (!res.ok) {
      return {
        ok: false,
        reason: `CANARY_MUTEX_CONFLICT: site '${input.project_id}' already has an active canary (${res.holder?.holder_agent_id ?? res.reason})`,
      }
    }
    return { ok: true, lease_id: res.lease.lease_id, fencing_token: res.lease.fencing_token }
  }

  // --- Full Cross-Loop Arbitration Entry Point ---
  public async arbitrate(req: ArbitrationRequest): Promise<ArbitrationOutcome> {
    const now = req.now ?? new Date()

    const emitArbitrateLog = (
      outcome: 'completed' | 'blocked',
      failureCode: string | null,
      details: string,
    ): string | undefined => {
      if (!this.loopLog) return undefined
      const entry = this.loopLog.emit({
        loop_id: req.loop_id,
        workflow_id: req.workflow_id,
        project_id: req.project_id,
        env: req.env,
        ticket_id: req.ticket_id,
        run_id: req.run_id,
        attempt_id: req.attempt_id,
        step_id: 'cross_loop_arbitration',
        phase: 'arbitrate',
        graph_node_ids: req.module_key ? [`module:${req.module_key}`] : [],
        agent_id: req.agent_id ?? 'arbitrator',
        model_profile_id: 'deterministic-l0',
        duration_ms: 1,
        tokens_in: 0,
        tokens_out: 0,
        cost_usd: 0,
        outcome,
        verdict: outcome === 'completed' ? 'passed' : 'failed',
        failure_category: failureCode ? 'permission_or_budget_blocked' : null,
        failure_code: failureCode,
        retry_of: null,
        caused_by_log_id: req.caused_by_log_id ?? null,
        artifact_refs: [`arbitrate:${details.slice(0, 80)}`],
      })
      return entry.log_id
    }

    // Rule 5: Read-only protection zone check
    const zone = checkReadOnlyProtectionZone(req.changed_paths ?? [], req.touched_symbols ?? [])
    if (!zone.allowed) {
      const details = `Protected targets violated: ${zone.violations.join(', ')}`
      const logId = emitArbitrateLog('blocked', 'read_only_protection_zone_violation', details)
      return {
        decision: 'blocked',
        reason_code: 'READ_ONLY_PROTECTION_ZONE_VIOLATION',
        details,
        confounded_experiments: [],
        arbitrate_log_id: logId,
      }
    }

    // Rule 2: 24h Ping-Pong opposite-edit circuit breaker
    if (req.module_key && req.edit_direction) {
      const pp = this.checkPingPong24h(req.project_id, req.module_key, req.edit_direction, now)
      if (pp.tripped) {
        const details = `24h ping-pong breaker tripped on '${req.module_key}' (${pp.reversals_if_applied} opposite reversals)`
        const logId = emitArbitrateLog('blocked', 'ping_pong_24h_breaker', details)
        return {
          decision: 'blocked',
          reason_code: 'PING_PONG_24H_BREAKER',
          details,
          confounded_experiments: [],
          arbitrate_log_id: logId,
        }
      }
    }

    // Rule 1: Global Priority & Experiment Window Protection (evaluated BEFORE acquiring canary mutex so deferred runs never leak cloud locks)
    let preemptInfo: { expIds: string[]; details: string } | null = null
    const activeExperiments = this.listActiveExperiments(req.project_id, now)
    if (activeExperiments.length > 0 && req.work_kind !== 'growth_experiment') {
      const isEmergencyHotfix =
        req.work_kind === 'p0_p1_repair' ||
        req.severity === 'P0' ||
        req.severity === 'P1'

      if (isEmergencyHotfix) {
        const confounded = this.markExperimentsConfounded(req.project_id, `hotfix:${req.ticket_id}`, now)
        const expIds = confounded.map((e) => e.experiment_id)
        const details = `P0/P1 hotfix preempted active experiment window [${expIds.join(', ')}] and marked confounded_by_release`
        preemptInfo = { expIds, details }
      } else if (
        req.work_kind === 'p2_p3_optimization' ||
        req.work_kind === 'meta_eval_canary' ||
        req.severity === 'P2' ||
        req.severity === 'P3'
      ) {
        const tags = activeExperiments.map((e) => e.experiment_window_tag).join(', ')
        const details = `Deferred '${req.work_kind}' (${req.severity}) due to active experiment_window_tag [${tags}]`
        const logId = emitArbitrateLog('blocked', 'deferred_by_experiment_window', details)
        return {
          decision: 'defer_until_experiment_end',
          reason_code: 'DEFERRED_BY_EXPERIMENT_WINDOW',
          details,
          confounded_experiments: [],
          arbitrate_log_id: logId,
        }
      }
    }

    // Rule 4: Single-canary-per-site mutex (acquired ONLY after passing Rule 5, Rule 2, and Rule 1)
    let canaryLock: ArbitrationOutcome['canary_lock']
    if (req.canary_kind) {
      const lockKey = `canary:${req.project_id}`
      const mutex = await this.acquireSiteCanaryMutex({
        project_id: req.project_id,
        canary_kind: req.canary_kind,
        runner_id: req.runner_id ?? 'local-runner',
        agent_id: req.agent_id ?? 'arbitrator',
        ticket_id: req.ticket_id,
      })
      if (!mutex.ok) {
        const logId = emitArbitrateLog('blocked', 'canary_mutex_conflict', mutex.reason)
        return {
          decision: 'blocked',
          reason_code: 'CANARY_MUTEX_CONFLICT',
          details: mutex.reason,
          confounded_experiments: [],
          arbitrate_log_id: logId,
        }
      }
      canaryLock = {
        lock_key: lockKey,
        lease_id: mutex.lease_id,
        fencing_token: mutex.fencing_token,
      }
    }

    if (preemptInfo) {
      const logId = emitArbitrateLog('completed', null, preemptInfo.details)
      return {
        decision: 'preempt',
        reason_code: 'P0_P1_PREEMPTED_EXPERIMENT_WINDOW',
        details: preemptInfo.details,
        confounded_experiments: preemptInfo.expIds,
        arbitrate_log_id: logId,
        ...(canaryLock ? { canary_lock: canaryLock } : {}),
      }
    }

    const logId = emitArbitrateLog('completed', null, `Arbitration passed for ${req.work_kind}`)
    return {
      decision: 'proceed',
      reason_code: 'ARBITRATION_APPROVED',
      details: `Proceeding with '${req.work_kind}' (priority=${GLOBAL_PRIORITY_SCORE[req.work_kind]})`,
      confounded_experiments: [],
      arbitrate_log_id: logId,
      ...(canaryLock ? { canary_lock: canaryLock } : {}),
    }
  }
}
