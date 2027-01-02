import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  controlApiPath,
  DEFAULT_SDK_VERSION_POLICY,
  EXIT_CODES,
  SDK_CORE_GOVERNED_PACKAGES,
  SDK_GOVERNED_PACKAGES,
  type CommandSpec,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  consoleFetchJson,
  resolveOptionalConsoleCredentials,
  type ConsoleConnection,
} from '../../core/console-client.js'
import { CLI_VERSION, resolveMonorepoRoot, resolveSkillsDir } from '../../core/constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../../core/context-store.js'
import { CliExecutionError, errorResult, okResult } from '../../core/envelope.js'
import { stripJsCommentsPreservingLines } from '../../core/js-lexer.js'
import { loadPluginsIntoRegistry } from '../../core/plugins.js'
import { CommandRegistry, type CommandContext } from '../../core/registry.js'
import { parseYaml } from '../../core/yaml.js'
import {
  extractCliInvocationsFromMarkdown,
  findSkillCliParameterViolations,
  LEGACY_LOOP_ID_ALIASES,
  loadAvailableSkills,
  parseSkillFrontmatter,
  resolveCommandIdOwnerService,
  resolveInvocationPluginService,
  VALID_SKILL_AUTONOMY_LEVELS,
  VALID_SKILL_LAYERS,
  VALID_SKILL_LOOP_IDS,
  VALID_SKILL_MANIFEST_KEYS,
  VALID_SKILL_ROLE_GROUPS,
  type SkillLayer,
  type SkillRoleGroup,
} from '../essentials/skill.js'

export type PlatformEvolutionChannel = 'sdk_template' | 'daemon_console' | 'skill_workflow'

export type MetaNextMode =
  | 'console_connected'
  | 'console_degraded'
  | 'console_unreachable'
  | 'local_offline'

export type SingleVariableEvalClassification =
  | 'improved'
  | 'flat'
  | 'regressed'
  | 'insufficient_evidence'

export type MetaRemoteSourceKey =
  | 'cluster.breakers'
  | 'cron.jobs'
  | 'tickets.in_review'
  | 'locks'

export interface MetaRemoteSourceStatus {
  source: MetaRemoteSourceKey
  status: 'ok' | 'failed' | 'skipped'
  freshness: 'fresh' | 'stale' | 'unknown'
  completeness: 'complete' | 'truncated' | 'missing' | 'skipped'
  fetched_count: number
  total_count: number | null
  unread_pages: number | null
  has_more: boolean
  fetched_at: string | null
  latest_item_at: string | null
  error: string | null
}

export interface CronDegradedTask {
  project_id: string
  task_id: string
  job_name: string
  status_tags: Array<'failed' | 'stale'>
}

export interface SharedRootCauseCluster {
  signature: string
  category: string
  projects: string[]
  count: number
  issue_ids: string[]
  affected_versions: string[]
  repro_evidence: string[]
  regression_test_refs: string[]
  fix_commits: string[]
  confirmed: boolean
}

export interface ProposalAttribution {
  issue_ids: string[]
  affected_versions: string[]
  regression_test_ref: string | null
  fix_commit: string | null
  repro_evidence: string[]
  routing_rationale: string
  evaluation_status: SingleVariableEvalClassification
}

export interface PlatformEvolutionProposal {
  priority: 'P0' | 'P1' | 'P2'
  id: string
  title: string
  symptom: string
  evidence_count: number
  channel: PlatformEvolutionChannel
  command: string
  skill: string
  issue_ids: string[]
  affected_versions: string[]
  regression_test_ref: string | null
  fix_commit: string | null
  evaluation_status: SingleVariableEvalClassification
  attribution: ProposalAttribution
}

export interface PlatformEvalSnapshot {
  suite_id: string
  case_ids: string[]
  cost_basis: string
  changed_variables: string[]
  first_pass_success: { passed: number; total: number }
  human_intervention?: { count: number; total: number }
  false_completion_count: number
  cross_env_write_count: number
  false_positive_count?: number
  avg_cost_per_verified_delivery_usd?: number
}

export interface PlatformSingleVariableEvalResult {
  classification: SingleVariableEvalClassification
  can_expand_rollout: boolean
  halt_rollout: boolean
  reasons: string[]
  metrics: {
    sample_size: number
    baseline_pass_rate: { numerator: number; denominator: number; rate: number }
    candidate_pass_rate: { numerator: number; denominator: number; rate: number }
    pass_rate_delta: number
    false_completion_delta: number
    cross_env_write_count: number
  }
}

export function evaluatePlatformEvolutionExperiment(
  baseline: PlatformEvalSnapshot,
  candidate: PlatformEvalSnapshot,
): PlatformSingleVariableEvalResult {
  const bPassed = Math.max(0, baseline.first_pass_success.passed)
  const bTotal = Math.max(0, baseline.first_pass_success.total)
  const cPassed = Math.max(0, candidate.first_pass_success.passed)
  const cTotal = Math.max(0, candidate.first_pass_success.total)
  const bRate = bTotal > 0 ? bPassed / bTotal : 0
  const cRate = cTotal > 0 ? cPassed / cTotal : 0
  const metrics = {
    sample_size: Math.min(bTotal, cTotal),
    baseline_pass_rate: { numerator: bPassed, denominator: bTotal, rate: bRate },
    candidate_pass_rate: { numerator: cPassed, denominator: cTotal, rate: cRate },
    pass_rate_delta: Number((cRate - bRate).toFixed(4)),
    false_completion_delta: candidate.false_completion_count - baseline.false_completion_count,
    cross_env_write_count: candidate.cross_env_write_count,
  }

  const reasons: string[] = []

  // Hard safety redline: any false completion or cross-env write immediately halts rollout.
  if (candidate.false_completion_count > 0 || candidate.cross_env_write_count > 0) {
    if (candidate.false_completion_count > 0) {
      reasons.push(
        `Candidate produced ${candidate.false_completion_count} false completion(s); halt rollout expansion and propose rollback.`,
      )
    }
    if (candidate.cross_env_write_count > 0) {
      reasons.push(
        `Candidate produced ${candidate.cross_env_write_count} cross-environment write(s); halt rollout expansion and propose rollback.`,
      )
    }
    return {
      classification: 'regressed',
      can_expand_rollout: false,
      halt_rollout: true,
      reasons,
      metrics,
    }
  }

  // Comparability & single-variable guards
  const baseCases = Array.from(new Set(baseline.case_ids)).sort()
  const candCases = Array.from(new Set(candidate.case_ids)).sort()
  if (baseline.suite_id !== candidate.suite_id) {
    reasons.push(`Suite mismatch: baseline="${baseline.suite_id}" vs candidate="${candidate.suite_id}".`)
  }
  if (
    baseCases.length === 0 ||
    baseCases.length !== candCases.length ||
    baseCases.some((id, idx) => id !== candCases[idx])
  ) {
    reasons.push('Baseline and candidate case_ids are empty or not identical; cannot compare fairly.')
  }
  if (baseline.cost_basis !== candidate.cost_basis) {
    reasons.push(`Cost basis mismatch: "${baseline.cost_basis}" vs "${candidate.cost_basis}".`)
  }
  if (bTotal === 0 || cTotal === 0 || bTotal !== cTotal) {
    reasons.push(`Invalid or unequal sample sizes: baseline=${bTotal}, candidate=${cTotal}.`)
  }
  const uniqueChanged = Array.from(
    new Set(candidate.changed_variables.map((v) => v.trim()).filter(Boolean)),
  )
  if (uniqueChanged.length !== 1) {
    reasons.push(
      `Single-variable experiment requires exactly 1 changed variable (observed ${uniqueChanged.length}: ${uniqueChanged.join(', ') || 'none'}).`,
    )
  }

  if (reasons.length > 0) {
    return {
      classification: 'insufficient_evidence',
      can_expand_rollout: false,
      halt_rollout: false,
      reasons,
      metrics,
    }
  }

  if (cRate < bRate) {
    reasons.push(
      `First-pass success rate regressed from ${(bRate * 100).toFixed(1)}% (${bPassed}/${bTotal}) to ${(cRate * 100).toFixed(1)}% (${cPassed}/${cTotal}).`,
    )
    return {
      classification: 'regressed',
      can_expand_rollout: false,
      halt_rollout: true,
      reasons,
      metrics,
    }
  }

  const fpBase = baseline.false_positive_count ?? 0
  const fpCand = candidate.false_positive_count ?? 0
  if (fpCand > fpBase) {
    reasons.push(`False positives increased from ${fpBase} to ${fpCand}.`)
    return {
      classification: 'regressed',
      can_expand_rollout: false,
      halt_rollout: true,
      reasons,
      metrics,
    }
  }

  if (cRate > bRate) {
    reasons.push(
      `First-pass success rate improved from ${(bRate * 100).toFixed(1)}% (${bPassed}/${bTotal}) to ${(cRate * 100).toFixed(1)}% (${cPassed}/${cTotal}) with single variable "${uniqueChanged[0]}".`,
    )
    return {
      classification: 'improved',
      can_expand_rollout: true,
      halt_rollout: false,
      reasons,
      metrics,
    }
  }

  const costBase = baseline.avg_cost_per_verified_delivery_usd
  const costCand = candidate.avg_cost_per_verified_delivery_usd
  if (typeof costBase === 'number' && typeof costCand === 'number' && costBase > 0) {
    if (costCand < costBase * 0.95) {
      reasons.push(
        `Pass rate held at ${(cRate * 100).toFixed(1)}% (${cPassed}/${cTotal}) while cost per verified delivery dropped from $${costBase.toFixed(4)} to $${costCand.toFixed(4)}.`,
      )
      return {
        classification: 'improved',
        can_expand_rollout: true,
        halt_rollout: false,
        reasons,
        metrics,
      }
    }
    if (costCand > costBase * 1.1) {
      reasons.push(
        `Pass rate flat at ${(cRate * 100).toFixed(1)}% (${cPassed}/${cTotal}) while cost per verified delivery regressed from $${costBase.toFixed(4)} to $${costCand.toFixed(4)}.`,
      )
      return {
        classification: 'regressed',
        can_expand_rollout: false,
        halt_rollout: false,
        reasons,
        metrics,
      }
    }
  }

  reasons.push(
    `No measurable improvement over baseline (${cPassed}/${cTotal} vs ${bPassed}/${bTotal}) for single variable "${uniqueChanged[0]}".`,
  )
  return {
    classification: 'flat',
    can_expand_rollout: false,
    halt_rollout: false,
    reasons,
    metrics,
  }
}

export interface MetaGateCheck {
  name: string
  status: 'passed' | 'failed' | 'skipped' | 'inconclusive'
  ok: boolean
  detail: string
  violations?: string[]
  plugin_dependent?: string[]
}

export interface EdgeCompatViolation {
  file: string
  line: number
  rule: string
  snippet: string
}

export interface DualLineVersionAuditResult {
  applicable: boolean
  status: 'passed' | 'failed' | 'skipped'
  ok: boolean
  expected_version: string
  checked_files: number
  mismatches: string[]
}

export interface PackageArchitectureBoundaryAuditResult {
  applicable: boolean
  status: 'passed' | 'failed' | 'skipped'
  ok: boolean
  violations: string[]
}

export interface MetaLockEntry {
  lock_key: string
  kind?: string | null
  project_id?: string | null
  env?: string | null
  holder_runner_id?: string | null
  holder_agent_id?: string | null
  experiment_id?: string | null
  expires_at?: string | null
}

export function isExperimentWindowLock(lock: Record<string, unknown>): boolean {
  const holderRunnerId =
    typeof lock.holder_runner_id === 'string' ? lock.holder_runner_id.trim() : ''
  const holderAgentId =
    typeof lock.holder_agent_id === 'string'
      ? lock.holder_agent_id.trim()
      : typeof lock.holder_id === 'string'
        ? lock.holder_id.trim()
        : ''
  const lockKey = String(lock.lock_key ?? lock.resource_key ?? lock.key ?? lock.id ?? '').trim()
  const kind = typeof lock.kind === 'string' ? lock.kind.trim() : ''
  const meta =
    lock.metadata && typeof lock.metadata === 'object' && !Array.isArray(lock.metadata)
      ? (lock.metadata as Record<string, unknown>)
      : null
  const hasMetaExperimentId =
    typeof meta?.experiment_id === 'string' && meta.experiment_id.trim().length > 0

  if (holderRunnerId === 'experiment-lifecycle' || holderAgentId.startsWith('experiment:')) {
    return true
  }
  if ((lockKey.startsWith('canary_mutex:') || kind === 'canary_mutex') && hasMetaExperimentId) {
    return true
  }
  if (
    lockKey.startsWith('canary_mutex:') &&
    !holderRunnerId &&
    !holderAgentId &&
    !(typeof lock.holder === 'string' && lock.holder.trim())
  ) {
    return true
  }
  return false
}

export function classifyActiveLocks(locks: Array<Record<string, unknown>>): {
  active: number
  experiment_window_count: number
  operational_count: number
  keys: string[]
  experiment_window_locks: MetaLockEntry[]
  operational_locks: MetaLockEntry[]
} {
  const activeLocks = locks.filter((l) => l.is_active !== false)
  const experiment_window_locks: MetaLockEntry[] = []
  const operational_locks: MetaLockEntry[] = []
  const keys: string[] = []

  for (const l of activeLocks) {
    const lock_key = String(l.lock_key ?? l.resource_key ?? l.key ?? l.id ?? 'unknown')
    keys.push(lock_key)
    const holder_runner_id =
      typeof l.holder_runner_id === 'string' && l.holder_runner_id.trim()
        ? l.holder_runner_id.trim()
        : typeof l.holder === 'string' && l.holder.trim()
          ? l.holder.trim()
          : null
    const holder_agent_id =
      typeof l.holder_agent_id === 'string' && l.holder_agent_id.trim()
        ? l.holder_agent_id.trim()
        : typeof l.holder_id === 'string' && l.holder_id.trim()
          ? l.holder_id.trim()
          : null
    const meta =
      l.metadata && typeof l.metadata === 'object' && !Array.isArray(l.metadata)
        ? (l.metadata as Record<string, unknown>)
        : null
    const experiment_id =
      typeof meta?.experiment_id === 'string' && meta.experiment_id.trim()
        ? meta.experiment_id.trim()
        : holder_agent_id?.startsWith('experiment:')
          ? holder_agent_id.slice('experiment:'.length)
          : null
    const entry: MetaLockEntry = {
      lock_key,
      ...(typeof l.kind === 'string' && l.kind.trim() ? { kind: l.kind.trim() } : {}),
      ...(typeof l.project_id === 'string' && l.project_id.trim()
        ? { project_id: l.project_id.trim() }
        : {}),
      ...(typeof l.env === 'string' && l.env.trim() ? { env: l.env.trim() } : {}),
      ...(holder_runner_id ? { holder_runner_id } : {}),
      ...(holder_agent_id ? { holder_agent_id } : {}),
      ...(experiment_id ? { experiment_id } : {}),
      ...(typeof l.expires_at === 'string' && l.expires_at.trim()
        ? { expires_at: l.expires_at.trim() }
        : {}),
    }

    if (isExperimentWindowLock(l)) {
      experiment_window_locks.push(entry)
    } else {
      operational_locks.push(entry)
    }
  }

  return {
    active: activeLocks.length,
    experiment_window_count: experiment_window_locks.length,
    operational_count: operational_locks.length,
    keys,
    experiment_window_locks,
    operational_locks,
  }
}

export interface MetaNextSignals {
  mode: MetaNextMode
  configured: boolean
  connected: boolean
  data_completeness: 'complete' | 'partial' | 'missing' | 'offline'
  missing_sources: MetaRemoteSourceKey[]
  truncated_sources: MetaRemoteSourceKey[]
  unread_pages_total: number
  sources: Record<MetaRemoteSourceKey, MetaRemoteSourceStatus>
  env: 'production' | 'sandbox' | 'local'
  console_url: string | null
  remote_errors: string[]
  breakers: {
    total: number
    tripped: number
    projects: string[]
  }
  crons: {
    total: number
    failed: number
    stale: number
    degraded_unique_count: number
    jobs: string[]
    degraded_tasks: CronDegradedTask[]
  }
  tickets: {
    in_review_count: number
    awaiting_host_deploy_count: number
    issue_ids: string[]
    awaiting_host_deploy_issue_ids: string[]
    recurring_categories: Array<{ category: string; projects: string[]; count: number }>
    shared_root_causes: SharedRootCauseCluster[]
  }
  locks: {
    active: number
    experiment_window_count: number
    operational_count: number
    keys: string[]
    experiment_window_locks: MetaLockEntry[]
    operational_locks: MetaLockEntry[]
  }
  evolution_proposals?: {
    available: boolean
    total: number
    pending: number
    approved: number
    items: Array<{
      proposal_id: string
      title: string
      status: string
      target_type?: string | null
    }>
  }
  local: {
    skills_total: number
    skills_invalid: number
    edge_compat_violations: number
    version_mismatches: number
  }
}

export interface MetaNextReport {
  stage: 'M0_FRICTION_TRIAGE'
  mode: MetaNextMode
  configured: boolean
  connected: boolean
  data_completeness: 'complete' | 'partial' | 'missing' | 'offline'
  missing_sources: MetaRemoteSourceKey[]
  unread_pages_total: number
  env: 'production' | 'sandbox' | 'local'
  entry_skill: 'aisaaskit-platform-evolve'
  signals: MetaNextSignals
  proposals: PlatformEvolutionProposal[]
}

export interface MetaGateReport {
  healthy: boolean
  repo_root: string
  full: boolean
  cli_version: string
  skipped_checks: string[]
  unverified_plugin_refs: string[]
  checks: MetaGateCheck[]
}

const PUBLISHABLE_PACKAGE_JSONS = [
  'packages/core/package.json',
  'packages/contracts/package.json',
  'packages/kit/package.json',
  'packages/agent/package.json',
  'packages/game-sdk/package.json',
  'packages/extractors/package.json',
  'packages/cli/package.json',
  'packages/aisaaskit/package.json',
  'packages/create-aisaaskit/package.json',
  'services/sandbox-runner/package.json',
  'plugins/patrol/package.json',
] as const

const VERSIONED_PLUGIN_MANIFESTS = [
  'plugins/patrol/plugin.json',
  'plugins/pseo/plugin.json',
] as const

const TEMPLATE_TRACKED_SDK_DEPS = [
  '@aisaaskit/core',
  '@aisaaskit/kit',
  '@aisaaskit/agent',
  '@aisaaskit/game-sdk',
  '@aisaaskit/extractors',
  '@aisaaskit/contracts',
] as const

const BUILDABLE_PUBLISHABLE_PACKAGE_DIRS = [
  'packages/core',
  'packages/contracts',
  'packages/kit',
  'packages/agent',
  'packages/game-sdk',
  'packages/extractors',
  'packages/cli',
  'services/sandbox-runner',
  'plugins/patrol',
] as const

const FORBIDDEN_KIT_AGENT_EXPORTS = [
  './agent',
  './agent-eval',
  './agent-skills',
  './sandbox',
  './workspace-fs',
  './mcp-client',
  './mcp-server',
] as const

const TEMPLATE_DIRS = ['templates/tool-first', 'templates/game-portal'] as const

const EXPECTED_ENTRY_SKILLS = ['aisaaskit-platform-evolve', 'aisaaskit-project-lifecycle'] as const

const FORBIDDEN_SKILL_LEAK_RE: Array<{ label: string; pattern: RegExp }> = [
  { label: 'hardcoded host repos path', pattern: new RegExp(`\\/${'root'}\\/${'repos'}\\b`, 'i') },
  { label: 'hardcoded host gemini path', pattern: new RegExp(`\\/${'root'}\\/\\.${'gemini'}\\b`, 'i') },
  { label: 'private patrol repo reference', pattern: new RegExp(`\\b${'site-growth'}-${'patrol'}\\b`, 'i') },
  {
    label: 'deprecated legacy tenant domain',
    pattern: new RegExp(`\\b${'con'}${'vee'}(?:\\.cn\\b|-cn\\.workers\\.dev\\b|-cn--)`, 'i'),
  },
  { label: 'deprecated .ssr-shell pattern', pattern: /\.ssr-shell\b/ },
  {
    label: 'retired pre-v0.3.39 skill name',
    pattern:
      /\b(?:aisaaskit-app-walkthrough|aisaas-growth-ops|seo-geo-component-guard|wf-saas-qa-repair|wf-sdk-cli-qa-repair|wf-saas-growth-conversion|wf-meta-skill-workflow-evolve|aisaaskit-topic-research|aisaaskit-competitor-research|aisaaskit-loop-evolve)\b/,
  },
  {
    label: 'external platform or internal host reference',
    pattern: new RegExp(
      `\\b(?:${'goal'}${'fy'}(?:oa|ops|app|max|hub|ai)?|${'hull'}${'work'}|${'ux'}[_-]${'bench'}|dev0[1-9]|dev[12]\\d|${'dw'}${'s'}[-_](?:style|inspired|mode))\\b`,
      'i',
    ),
  },
  {
    label: 'external platform absorption phrasing',
    pattern: new RegExp(
      `\\b(?:ab${'sorbed'}|por${'ted'}|bor${'rowed'}|mig${'rated'})\\s+from\\s+(?:[a-z0-9._-]+\\.(?:js|ts|py|go)|dev\\d+|legacy\\b|${'goal'}${'fy'}|${'con'}${'vee'}|${'o'}${'a'}\\b)`,
      'i',
    ),
  },
]

export const MAX_SKILL_DESCRIPTION_LEN = 320
const MAX_SKILL_MD_BYTES = 6500
const MAX_TOTAL_SKILL_MD_BYTES = 72000

const SKILL_DOC_GLOBAL_FLAGS = new Set([
  'json',
  'format',
  'compact',
  'all',
  'dir',
  'env',
  'console-env',
  'dry-run',
  'yes',
  'non-interactive',
  'help',
  'url',
  'token',
  'app',
  'project',
  'context',
  'workspace',
  'report',
  'allow-insecure-http',
  'plugins-dir',
])

function findMonorepoRootUpwards(startDir: string): string | null {
  let cur = resolve(startDir)
  for (;;) {
    if (existsSync(join(cur, 'packages', 'cli')) && existsSync(join(cur, 'skills'))) {
      return cur
    }
    const parent = dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}

function resolvePlatformRepoRoot(dir?: string, opts?: { explicit?: boolean }): string {
  if (opts?.explicit) {
    const trimmed = (dir ?? '').trim()
    if (!trimmed) {
      throw new CliExecutionError({
        code: 'INVALID_PLATFORM_REPO_ROOT',
        category: 'args',
        reason: 'Explicit --dir path cannot be empty. Refusing to fall back to the bundled monorepo root.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Pass an AISaaS platform repository directory containing packages/cli and skills/, or omit --dir.',
      })
    }
    const abs = resolve(trimmed)
    let isDir = false
    try {
      isDir = existsSync(abs) && statSync(abs).isDirectory()
    } catch {
      isDir = false
    }
    if (!isDir) {
      throw new CliExecutionError({
        code: 'INVALID_PLATFORM_REPO_ROOT',
        category: 'args',
        reason: `Explicit --dir "${abs}" does not exist or is not a directory. Refusing to fall back to the bundled monorepo root.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Pass an existing AISaaS platform repository directory containing packages/cli and skills/, or omit --dir.',
        data: { dir: abs, missing: ['directory'] },
      })
    }
    const missing: string[] = []
    if (!existsSync(join(abs, 'packages', 'cli'))) missing.push('packages/cli')
    if (!existsSync(join(abs, 'skills'))) missing.push('skills')
    if (missing.length > 0) {
      throw new CliExecutionError({
        code: 'INVALID_PLATFORM_REPO_ROOT',
        category: 'args',
        reason: `Explicit --dir "${abs}" is not a valid AISaaS platform repository (missing: ${missing.join(', ')}). Refusing to fall back to the bundled monorepo root.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Pass an AISaaS platform repository directory containing both packages/cli and skills/, or omit --dir.',
        data: { dir: abs, missing },
      })
    }
    return abs
  }
  if (dir) {
    const abs = resolve(dir)
    if (existsSync(join(abs, 'packages', 'cli')) && existsSync(join(abs, 'skills'))) {
      return abs
    }
  }
  return resolveMonorepoRoot()
}

function hasExplicitDirFlag(ctx: CommandContext): boolean {
  if (getStringFlag(ctx.flags, 'dir') === undefined) return false
  if (!ctx.rawArgv) return true
  return ctx.rawArgv.some((arg) => arg === '--dir' || arg.startsWith('--dir='))
}

function collectSourceFiles(absDir: string): string[] {
  if (!existsSync(absDir)) return []
  const out: string[] = []
  const visit = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '__tests__') {
        continue
      }
      const abs = join(cur, entry.name)
      if (entry.isDirectory()) {
        visit(abs)
      } else if (entry.isFile()) {
        const ext = extname(entry.name)
        if (!['.ts', '.tsx', '.js', '.mjs', '.cjs'].includes(ext)) continue
        if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(entry.name)) continue
        out.push(abs)
      }
    }
  }
  visit(absDir)
  return out
}

export function auditCfWorkersEdgeCompatibility(repoRoot: string): {
  applicable: boolean
  status: 'passed' | 'failed' | 'skipped'
  ok: boolean
  scanned_files: number
  violations: EdgeCompatViolation[]
} {
  const roots = [
    join(repoRoot, 'packages', 'core', 'src'),
    join(repoRoot, 'packages', 'contracts', 'src'),
    join(repoRoot, 'packages', 'kit', 'src'),
    join(repoRoot, 'packages', 'agent', 'src'),
    join(repoRoot, 'packages', 'game-sdk', 'src'),
    join(repoRoot, 'packages', 'extractors', 'src'),
  ]
  const files = roots.flatMap((r) => collectSourceFiles(r))
  if (files.length === 0) {
    return { applicable: false, status: 'skipped', ok: false, scanned_files: 0, violations: [] }
  }

  const violations: EdgeCompatViolation[] = []
  const redirectErrorRe = /\bredirect\s*:\s*['"]error['"]/

  for (const abs of files) {
    let raw: string
    try {
      raw = readFileSync(abs, 'utf8')
    } catch {
      continue
    }
    const stripped = stripJsCommentsPreservingLines(raw)
    const lines = stripped.split(/\r?\n/)
    const rel = relative(repoRoot, abs).split('\\').join('/')
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? ''
      if (redirectErrorRe.test(line)) {
        violations.push({
          file: rel,
          line: i + 1,
          rule: 'cf_workers_no_redirect_error',
          snippet: line.trim().slice(0, 120),
        })
      }
    }
  }

  const ok = violations.length === 0
  return {
    applicable: true,
    status: ok ? 'passed' : 'failed',
    ok,
    scanned_files: files.length,
    violations,
  }
}

export function auditDualLineVersionConsistency(repoRoot: string): DualLineVersionAuditResult {
  const cliConstantsPath = join(repoRoot, 'packages', 'cli', 'src', 'core', 'constants.ts')
  const contractsPolicyPath = join(repoRoot, 'packages', 'contracts', 'src', 'version-policy.ts')
  if (!existsSync(cliConstantsPath) || !existsSync(contractsPolicyPath)) {
    return {
      applicable: false,
      status: 'skipped',
      ok: false,
      expected_version: CLI_VERSION,
      checked_files: 0,
      mismatches: [],
    }
  }

  const mismatches: string[] = []
  let checkedFiles = 0

  let expectedVersion = CLI_VERSION
  try {
    const rawConst = readFileSync(cliConstantsPath, 'utf8')
    const match = /\bCLI_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(rawConst)
    if (match?.[1]) {
      expectedVersion = match[1].trim()
    }
    checkedFiles++
  } catch {
    mismatches.push('Failed to read packages/cli/src/core/constants.ts')
  }

  // Check packages/*, services/*, plugins/* publishable package.json files (required list + dynamically discovered)
  const requiredPkgSet = new Set<string>(PUBLISHABLE_PACKAGE_JSONS)
  const discoveredPkgSet = new Set<string>(PUBLISHABLE_PACKAGE_JSONS)
  for (const parentDir of ['packages', 'services', 'plugins'] as const) {
    const absParent = join(repoRoot, parentDir)
    if (!existsSync(absParent)) continue
    try {
      for (const entry of readdirSync(absParent, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const relPkg = `${parentDir}/${entry.name}/package.json`
        const absPkg = join(repoRoot, relPkg)
        if (!existsSync(absPkg)) continue
        try {
          const parsedPkg = JSON.parse(readFileSync(absPkg, 'utf8')) as { private?: boolean }
          if (parsedPkg.private === true && !requiredPkgSet.has(relPkg)) continue
          discoveredPkgSet.add(relPkg)
        } catch {
          discoveredPkgSet.add(relPkg)
        }
      }
    } catch {
      // ignore unreadable parent directory
    }
  }

  for (const rel of Array.from(discoveredPkgSet).sort()) {
    const abs = join(repoRoot, rel)
    if (!existsSync(abs)) {
      if (requiredPkgSet.has(rel)) {
        mismatches.push(`${rel}: missing required publishable package.json`)
      }
      continue
    }
    checkedFiles++
    try {
      const pkg = JSON.parse(readFileSync(abs, 'utf8')) as { version?: string }
      if (pkg.version !== expectedVersion) {
        mismatches.push(`${rel}: version "${pkg.version ?? 'missing'}" != "${expectedVersion}"`)
      }
    } catch {
      mismatches.push(`${rel}: unreadable JSON`)
    }
  }

  // Check versioned plugin manifests (plugins/patrol) when present
  for (const rel of VERSIONED_PLUGIN_MANIFESTS) {
    const abs = join(repoRoot, rel)
    if (!existsSync(abs)) continue
    checkedFiles++
    try {
      const manifest = JSON.parse(readFileSync(abs, 'utf8')) as { version?: string }
      if (manifest.version !== expectedVersion) {
        mismatches.push(`${rel}: version "${manifest.version ?? 'missing'}" != "${expectedVersion}"`)
      }
    } catch {
      mismatches.push(`${rel}: unreadable JSON`)
    }
  }

  // Check DEFAULT_SDK_VERSION_POLICY in source file (not only compiled dist)
  try {
    const policyRaw = readFileSync(contractsPolicyPath, 'utf8')
    checkedFiles++
    const requiresAllSeven = /\bSDK_GOVERNED_PACKAGES\b/.test(policyRaw)
    const requiredCoreSet = new Set<string>(SDK_CORE_GOVERNED_PACKAGES)
    const defaultPolicyIdx = policyRaw.indexOf('DEFAULT_SDK_VERSION_POLICY')
    const policyScopeRaw = defaultPolicyIdx >= 0 ? policyRaw.slice(defaultPolicyIdx) : policyRaw

    for (const pkgName of SDK_GOVERNED_PACKAGES) {
      const blockRe = new RegExp(
        `'${pkgName.replace('/', '\\/')}'\\s*:\\s*\\{([\\s\\S]*?)\\}`,
      )
      const m = blockRe.exec(policyScopeRaw)
      if (!m?.[1]) {
        if (requiredCoreSet.has(pkgName) || requiresAllSeven) {
          mismatches.push(`packages/contracts/src/version-policy.ts: missing ${pkgName} block`)
        }
        continue
      }
      const latestMatch = /\blatest\s*:\s*['"]([^'"]+)['"]/.exec(m[1])
      const recMatch = /\brecommended\s*:\s*['"]([^'"]+)['"]/.exec(m[1])
      if (latestMatch?.[1] !== expectedVersion) {
        mismatches.push(
          `DEFAULT_SDK_VERSION_POLICY.${pkgName}.latest "${latestMatch?.[1] ?? 'missing'}" != "${expectedVersion}"`,
        )
      }
      if (recMatch?.[1] !== expectedVersion) {
        mismatches.push(
          `DEFAULT_SDK_VERSION_POLICY.${pkgName}.recommended "${recMatch?.[1] ?? 'missing'}" != "${expectedVersion}"`,
        )
      }
    }
  } catch {
    mismatches.push('Failed to read packages/contracts/src/version-policy.ts')
  }

  // Also check runtime DEFAULT_SDK_VERSION_POLICY when running inside this repo
  if (repoRoot === resolveMonorepoRoot()) {
    for (const pkgName of SDK_GOVERNED_PACKAGES) {
      const line = DEFAULT_SDK_VERSION_POLICY.packages[pkgName]
      if (!line) continue
      if (
        line.latest !== expectedVersion &&
        !mismatches.some((x) => x.includes(`${pkgName}.latest`))
      ) {
        mismatches.push(
          `runtime DEFAULT_SDK_VERSION_POLICY.${pkgName}.latest "${line.latest}" != "${expectedVersion}"`,
        )
      }
      if (
        line.recommended !== expectedVersion &&
        !mismatches.some((x) => x.includes(`${pkgName}.recommended`))
      ) {
        mismatches.push(
          `runtime DEFAULT_SDK_VERSION_POLICY.${pkgName}.recommended "${line.recommended}" != "${expectedVersion}"`,
        )
      }
    }
  }

  // Check templates/*/package.json and templates/*/aisaas.lock (built-in list + dynamically discovered)
  const templateDirSet = new Set<string>(TEMPLATE_DIRS)
  const templatesRootAbs = join(repoRoot, 'templates')
  if (existsSync(templatesRootAbs)) {
    try {
      for (const entry of readdirSync(templatesRootAbs, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          templateDirSet.add(`templates/${entry.name}`)
        }
      }
    } catch {
      // ignore unreadable templates directory
    }
  }

  for (const tplRel of Array.from(templateDirSet).sort()) {
    const pkgAbs = join(repoRoot, tplRel, 'package.json')
    if (existsSync(pkgAbs)) {
      checkedFiles++
      try {
        const pkg = JSON.parse(readFileSync(pkgAbs, 'utf8')) as {
          dependencies?: Record<string, string>
          devDependencies?: Record<string, string>
          peerDependencies?: Record<string, string>
          optionalDependencies?: Record<string, string>
        }
        const trackedSet = new Set<string>(TEMPLATE_TRACKED_SDK_DEPS)
        for (const bucket of [
          'dependencies',
          'devDependencies',
          'peerDependencies',
          'optionalDependencies',
        ] as const) {
          const deps = pkg[bucket]
          if (!deps || typeof deps !== 'object') continue
          for (const [dep, spec] of Object.entries(deps)) {
            if (!trackedSet.has(dep) && !dep.startsWith('@aisaaskit/')) continue
            if (typeof spec === 'string' && !spec.includes(expectedVersion)) {
              mismatches.push(`${tplRel}/package.json: ${dep} "${spec}" does not match "${expectedVersion}"`)
            }
          }
        }
      } catch {
        mismatches.push(`${tplRel}/package.json: unreadable JSON`)
      }
    }
    const lockAbs = join(repoRoot, tplRel, 'aisaas.lock')
    if (existsSync(lockAbs)) {
      checkedFiles++
      try {
        const lock = parseYaml(readFileSync(lockAbs, 'utf8'))
        for (const k of ['cli_version', 'sdk_version']) {
          if (lock[k] && String(lock[k]) !== expectedVersion) {
            mismatches.push(`${tplRel}/aisaas.lock: ${k} "${String(lock[k])}" != "${expectedVersion}"`)
          }
        }
        const sdk = (lock.sdk as Record<string, unknown> | undefined) ?? {}
        for (const [k, v] of Object.entries(sdk)) {
          if (typeof v === 'string' && v.trim() && v.trim() !== expectedVersion) {
            mismatches.push(`${tplRel}/aisaas.lock: sdk.${k} "${v.trim()}" != "${expectedVersion}"`)
          }
        }
        const packagesNode = (lock.packages as Record<string, unknown> | undefined) ?? {}
        for (const [pkgKey, v] of Object.entries(packagesNode)) {
          if (!pkgKey.startsWith('@aisaaskit/')) continue
          const ver =
            typeof v === 'string'
              ? v.trim()
              : v && typeof v === 'object' && typeof (v as Record<string, unknown>).version === 'string'
                ? String((v as Record<string, unknown>).version).trim()
                : ''
          if (ver && ver !== expectedVersion) {
            mismatches.push(`${tplRel}/aisaas.lock: packages.${pkgKey} "${ver}" != "${expectedVersion}"`)
          }
        }
      } catch {
        mismatches.push(`${tplRel}/aisaas.lock: unreadable YAML`)
      }
    }
  }

  // Check services/sandbox-runner/src/server.ts SANDBOX_RUNNER_VERSION when present
  const sandboxRunnerServerAbs = join(repoRoot, 'services', 'sandbox-runner', 'src', 'server.ts')
  if (existsSync(sandboxRunnerServerAbs)) {
    checkedFiles++
    try {
      const serverRaw = readFileSync(sandboxRunnerServerAbs, 'utf8')
      const m = /\bSANDBOX_RUNNER_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(serverRaw)
      if (!m?.[1]) {
        mismatches.push(
          'services/sandbox-runner/src/server.ts: missing SANDBOX_RUNNER_VERSION constant',
        )
      } else if (m[1].trim() !== expectedVersion) {
        mismatches.push(
          `services/sandbox-runner/src/server.ts: SANDBOX_RUNNER_VERSION "${m[1].trim()}" != "${expectedVersion}"`,
        )
      }
    } catch {
      mismatches.push('Failed to read services/sandbox-runner/src/server.ts')
    }
  }

  // Check plugins/patrol/src/dashboard-http-client.ts DAEMON_USER_AGENT when plugins/patrol exists
  const patrolDirAbs = join(repoRoot, 'plugins', 'patrol')
  const patrolHttpClientAbs = join(patrolDirAbs, 'src', 'dashboard-http-client.ts')
  if (existsSync(patrolDirAbs)) {
    if (!existsSync(patrolHttpClientAbs)) {
      mismatches.push(
        'plugins/patrol/src/dashboard-http-client.ts: missing required patrol HTTP client file (cannot verify DAEMON_USER_AGENT)',
      )
    } else {
      checkedFiles++
      try {
        const clientRaw = stripJsCommentsPreservingLines(readFileSync(patrolHttpClientAbs, 'utf8'))
        const m = /\bDAEMON_USER_AGENT\s*=\s*['"]([^'"]+)['"]/.exec(clientRaw)
        if (!m?.[1]) {
          mismatches.push(
            'plugins/patrol/src/dashboard-http-client.ts: missing DAEMON_USER_AGENT constant',
          )
        } else {
          const ua = m[1].trim()
          const slashIdx = ua.lastIndexOf('/')
          const uaVersion = slashIdx > 0 ? ua.slice(slashIdx + 1) : ''
          if (uaVersion !== expectedVersion) {
            mismatches.push(
              `plugins/patrol/src/dashboard-http-client.ts: DAEMON_USER_AGENT "${ua}" does not match "${expectedVersion}"`,
            )
          }
        }
      } catch {
        mismatches.push('Failed to read plugins/patrol/src/dashboard-http-client.ts')
      }
    }
  }

  const ok = mismatches.length === 0
  return {
    applicable: true,
    status: ok ? 'passed' : 'failed',
    ok,
    expected_version: expectedVersion,
    checked_files: checkedFiles,
    mismatches,
  }
}

function maskStringLiteralsPreservingCode(strippedContent: string): string {
  let out = ''
  let i = 0
  let quote: "'" | '"' | null = null
  let inTemplate = false
  const templateBraceStack: number[] = []

  while (i < strippedContent.length) {
    const ch = strippedContent[i]!
    const next = strippedContent[i + 1]

    if (quote) {
      if (ch === '\\' && next !== undefined) {
        out += ' ' + (next === '\n' ? '\n' : ' ')
        i += 2
        continue
      }
      if (ch === quote) {
        quote = null
        out += ch
        i++
        continue
      }
      out += ch === '\n' ? '\n' : ' '
      i++
      continue
    }

    if (inTemplate) {
      if (ch === '\\' && next !== undefined) {
        out += ' ' + (next === '\n' ? '\n' : ' ')
        i += 2
        continue
      }
      if (ch === '$' && next === '{') {
        templateBraceStack.push(0)
        inTemplate = false
        out += '${'
        i += 2
        continue
      }
      if (ch === '`') {
        inTemplate = false
        out += '`'
        i++
        continue
      }
      out += ch === '\n' ? '\n' : ' '
      i++
      continue
    }

    if (templateBraceStack.length > 0) {
      if (ch === '{') {
        templateBraceStack[templateBraceStack.length - 1]! += 1
        out += ch
        i++
        continue
      }
      if (ch === '}') {
        const depth = templateBraceStack[templateBraceStack.length - 1]!
        if (depth === 0) {
          templateBraceStack.pop()
          inTemplate = true
          out += '}'
          i++
          continue
        }
        templateBraceStack[templateBraceStack.length - 1]! = depth - 1
        out += ch
        i++
        continue
      }
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      out += ch
      i++
      continue
    }
    if (ch === '`') {
      inTemplate = true
      out += ch
      i++
      continue
    }

    out += ch
    i++
  }

  return out
}

export function auditPackageArchitectureBoundaries(
  repoRoot: string,
): PackageArchitectureBoundaryAuditResult {
  const corePkgPath = join(repoRoot, 'packages', 'core', 'package.json')
  if (!existsSync(corePkgPath)) {
    return {
      applicable: false,
      status: 'skipped',
      ok: false,
      violations: [],
    }
  }

  const violations: string[] = []
  const readPkgJson = (rel: string): Record<string, unknown> | null => {
    const abs = join(repoRoot, rel)
    if (!existsSync(abs)) return null
    try {
      return JSON.parse(readFileSync(abs, 'utf8')) as Record<string, unknown>
    } catch {
      violations.push(`${rel}: unreadable JSON`)
      return null
    }
  }
  const hasDependency = (pkg: Record<string, unknown>, depName: string): boolean => {
    for (const bucket of [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ] as const) {
      const deps = pkg[bucket]
      if (deps && typeof deps === 'object' && !Array.isArray(deps) && depName in deps) {
        return true
      }
    }
    return false
  }
  const getAllDependencyNames = (pkg: Record<string, unknown>): string[] => {
    const names = new Set<string>()
    for (const bucket of [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ] as const) {
      const deps = pkg[bucket]
      if (deps && typeof deps === 'object' && !Array.isArray(deps)) {
        for (const k of Object.keys(deps as Record<string, unknown>)) names.add(k)
      }
    }
    return Array.from(names).sort()
  }
  const getRuntimeDependencyNames = (pkg: Record<string, unknown>): string[] => {
    const deps = pkg.dependencies
    if (deps && typeof deps === 'object' && !Array.isArray(deps)) {
      return Object.keys(deps as Record<string, unknown>)
    }
    return []
  }
  const getExportKeys = (pkg: Record<string, unknown>): string[] => {
    const exp = pkg.exports
    if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
      return Object.keys(exp as Record<string, unknown>)
    }
    return []
  }

  // 1. packages/core must remain a pure app-runtime primitive package (only "." export, only "zod" runtime dep)
  const corePkg = readPkgJson('packages/core/package.json')
  if (corePkg) {
    const coreExports = getExportKeys(corePkg)
    if (coreExports.includes('./contracts')) {
      violations.push(
        'packages/core/package.json: forbidden export "./contracts" (moved to @aisaaskit/contracts)',
      )
    }
    const extraCoreExports = coreExports.filter((k) => k !== '.' && k !== './contracts')
    if (extraCoreExports.length > 0) {
      violations.push(
        `packages/core/package.json: unexpected exports [${extraCoreExports.join(', ')}] (core must export only ".")`,
      )
    }
    if (hasDependency(corePkg, '@aisaaskit/contracts')) {
      violations.push(
        'packages/core/package.json: forbidden dependency "@aisaaskit/contracts" (core must not depend on contracts)',
      )
    }
    const extraCoreDeps = getRuntimeDependencyNames(corePkg).filter(
      (d) => d !== 'zod' && d !== '@aisaaskit/contracts',
    )
    if (extraCoreDeps.length > 0) {
      violations.push(
        `packages/core/package.json: forbidden runtime dependencies [${extraCoreDeps.join(', ')}] (core may depend only on "zod")`,
      )
    }
  }
  if (existsSync(join(repoRoot, 'packages', 'core', 'src', 'contracts'))) {
    violations.push(
      'packages/core/src/contracts: forbidden legacy directory exists (moved to packages/contracts/src)',
    )
  }

  // 1b. Tier 2 runtime SDK packages (kit, agent, game-sdk, extractors) must not depend on
  //     @aisaaskit/contracts, @aisaaskit/cli, @aisaaskit/sandbox-runner, or @aisaaskit/plugin-*
  for (const sdkDir of ['kit', 'agent', 'game-sdk', 'extractors'] as const) {
    const rel = `packages/${sdkDir}/package.json`
    const sdkPkg = readPkgJson(rel)
    if (!sdkPkg) continue
    if (hasDependency(sdkPkg, '@aisaaskit/contracts')) {
      violations.push(
        `${rel}: forbidden dependency "@aisaaskit/contracts" (runtime SDKs must not depend on platform contracts)`,
      )
    }
    for (const dep of getAllDependencyNames(sdkPkg)) {
      if (
        dep === '@aisaaskit/cli' ||
        dep === '@aisaaskit/sandbox-runner' ||
        dep.startsWith('@aisaaskit/plugin-')
      ) {
        violations.push(
          `${rel}: forbidden dependency "${dep}" (Tier 2 runtime SDKs must not depend on cli, sandbox-runner, or plugins)`,
        )
      }
    }
  }

  // 1c. packages/game-sdk must exist and depend only on zod
  const gameSdkPkg = readPkgJson('packages/game-sdk/package.json')
  if (!gameSdkPkg) {
    violations.push('packages/game-sdk/package.json: missing required runtime SDK package.json')
  } else {
    const extraGameDeps = getRuntimeDependencyNames(gameSdkPkg).filter((d) => d !== 'zod')
    if (extraGameDeps.length > 0) {
      violations.push(
        `packages/game-sdk/package.json: forbidden runtime dependencies [${extraGameDeps.join(', ')}] (game-sdk may depend only on "zod")`,
      )
    }
  }

  // 1d. All 6 Tier 1/2 packages (core, contracts, kit, agent, game-sdk, extractors) must contain:
  //     - zero node:* imports
  //     - zero bare Buffer.* or process.env usage
  //     - zero cross-package relative imports escaping packages/<pkg>
  const nodeBuiltinRe =
    /(?:from\s+['"]node:|import\s+['"]node:|import\s*\(\s*['"]node:|require\s*\(\s*['"]node:)/
  const bareBufferRe = /\bBuffer\s*\./
  const bareProcessEnvRe = /\bprocess\s*\.\s*env\b/
  const staticRelImportRe =
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.\.?\/[^'"]*)['"]/g
  const dynamicRelImportRe = /\b(?:import|require)\s*\(\s*['"](\.\.?\/[^'"]*)['"]\s*\)/g

  for (const tierPkg of ['core', 'contracts', 'kit', 'agent', 'game-sdk', 'extractors'] as const) {
    const pkgRoot = join(repoRoot, 'packages', tierPkg)
    const srcFiles = collectSourceFiles(join(pkgRoot, 'src'))
    for (const abs of srcFiles) {
      let raw: string
      try {
        raw = readFileSync(abs, 'utf8')
      } catch {
        continue
      }
      const stripped = stripJsCommentsPreservingLines(raw)
      const rel = relative(repoRoot, abs).split('\\').join('/')
      if (nodeBuiltinRe.test(stripped)) {
        violations.push(
          `${rel}: forbidden node:* import in edge/browser-safe @aisaaskit/${tierPkg}`,
        )
      }
      const codeOnly = maskStringLiteralsPreservingCode(stripped)
      if (bareBufferRe.test(codeOnly)) {
        violations.push(
          `${rel}: forbidden bare Buffer.* usage in edge/browser-safe @aisaaskit/${tierPkg}`,
        )
      }
      if (bareProcessEnvRe.test(codeOnly)) {
        violations.push(
          `${rel}: forbidden bare process.env usage in edge/browser-safe @aisaaskit/${tierPkg}`,
        )
      }

      const relSpecs = new Set<string>()
      staticRelImportRe.lastIndex = 0
      let sm: RegExpExecArray | null
      while ((sm = staticRelImportRe.exec(stripped)) !== null) {
        if (sm[1]) relSpecs.add(sm[1])
      }
      dynamicRelImportRe.lastIndex = 0
      let dm: RegExpExecArray | null
      while ((dm = dynamicRelImportRe.exec(stripped)) !== null) {
        if (dm[1]) relSpecs.add(dm[1])
      }
      for (const spec of relSpecs) {
        const resolvedTarget = resolve(dirname(abs), spec)
        const relToPkg = relative(pkgRoot, resolvedTarget)
        if (
          relToPkg === '..' ||
          relToPkg.startsWith('../') ||
          relToPkg.startsWith('..\\') ||
          isAbsolute(relToPkg)
        ) {
          violations.push(
            `${rel}: forbidden cross-package relative import "${spec}" escaping packages/${tierPkg}`,
          )
        }
      }
    }
  }

  // 1e. packages/contracts must not depend on @aisaaskit/kit, @aisaaskit/agent, or @aisaaskit/cli
  const contractsPkg = readPkgJson('packages/contracts/package.json')
  if (contractsPkg) {
    for (const forbidden of ['@aisaaskit/kit', '@aisaaskit/agent', '@aisaaskit/cli'] as const) {
      if (hasDependency(contractsPkg, forbidden)) {
        violations.push(
          `packages/contracts/package.json: forbidden dependency "${forbidden}" (contracts must not depend on kit, agent, or cli)`,
        )
      }
    }
  }

  // 2. packages/kit must not re-export moved @aisaaskit/agent subpaths or depend on @aisaaskit/agent
  const kitPkg = readPkgJson('packages/kit/package.json')
  if (kitPkg) {
    const kitExports = new Set(getExportKeys(kitPkg))
    for (const forbidden of FORBIDDEN_KIT_AGENT_EXPORTS) {
      if (kitExports.has(forbidden)) {
        violations.push(
          `packages/kit/package.json: forbidden export "${forbidden}" (moved to @aisaaskit/agent)`,
        )
      }
    }
    if (hasDependency(kitPkg, '@aisaaskit/agent')) {
      violations.push(
        'packages/kit/package.json: forbidden dependency "@aisaaskit/agent" (no reverse cycle from kit to agent)',
      )
    }
  }

  // 3. Only plugins/patrol + official SDK runtime plugins are permitted under plugins/;
  //    plugins/game and plugins/ml are migrated into CLI built-ins.
  //    plugins/*/package.json must not export ./bridge or depend on @aisaaskit/agent or @aisaaskit/cli;
  //    @aisaaskit/kit is only permitted for official SDK runtime plugins (never for CLI/daemon plugins like patrol).
  const OFFICIAL_SDK_RUNTIME_PLUGINS = new Set([
    'growth-widgets',
    'pseo',
    'async-jobs',
    'billing-dodo',
  ])
  if (existsSync(join(repoRoot, 'plugins', 'game'))) {
    violations.push(
      'plugins/game: forbidden legacy plugin directory exists (migrated into packages/cli/src/services/game)',
    )
  }
  if (existsSync(join(repoRoot, 'plugins', 'ml'))) {
    violations.push(
      'plugins/ml: forbidden legacy plugin directory exists (migrated into packages/cli/src/services/ml)',
    )
  }
  if (existsSync(join(repoRoot, 'plugins', 'patrol', 'plugins'))) {
    violations.push(
      'plugins/patrol/plugins: forbidden legacy nested plugin directory exists (flattened to plugins/patrol/{plugin.json,commands.json})',
    )
  }
  const pluginsDir = join(repoRoot, 'plugins')
  if (existsSync(pluginsDir)) {
    for (const entry of readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory()) continue
      const rel = `plugins/${entry.name}/package.json`
      const pluginPkg = readPkgJson(rel)
      if (!pluginPkg) continue
      if (getExportKeys(pluginPkg).includes('./bridge')) {
        violations.push(
          `${rel}: forbidden export "./bridge" (browser runtime moved to @aisaaskit/game-sdk)`,
        )
      }
      if (!OFFICIAL_SDK_RUNTIME_PLUGINS.has(entry.name) && hasDependency(pluginPkg, '@aisaaskit/kit')) {
        violations.push(`${rel}: forbidden dependency "@aisaaskit/kit"`)
      }
      if (hasDependency(pluginPkg, '@aisaaskit/agent')) {
        violations.push(`${rel}: forbidden dependency "@aisaaskit/agent"`)
      }
      if (hasDependency(pluginPkg, '@aisaaskit/cli')) {
        violations.push(`${rel}: forbidden dependency "@aisaaskit/cli"`)
      }
    }
  }

  // 4. sandbox-runner must live under services/sandbox-runner, not packages/sandbox-runner,
  // and its runtime dependencies must not include @aisaaskit/{contracts,kit,agent}
  if (existsSync(join(repoRoot, 'packages', 'sandbox-runner'))) {
    violations.push(
      'packages/sandbox-runner: forbidden legacy directory exists (moved to services/sandbox-runner)',
    )
  }
  const sandboxRunnerPkg = readPkgJson('services/sandbox-runner/package.json')
  if (!sandboxRunnerPkg) {
    violations.push(
      'services/sandbox-runner/package.json: missing required standalone service package.json',
    )
  } else {
    const runtimeDeps = new Set(getRuntimeDependencyNames(sandboxRunnerPkg))
    for (const forbidden of [
      '@aisaaskit/contracts',
      '@aisaaskit/kit',
      '@aisaaskit/agent',
    ] as const) {
      if (runtimeDeps.has(forbidden)) {
        violations.push(
          `services/sandbox-runner/package.json: forbidden runtime dependency "${forbidden}" (sandbox-runner runtime must stay independent of SDK/contracts)`,
        )
      }
    }
  }

  // 5. All 9 buildable publishable packages must have a build tsconfig excluding both __tests__ and *.test.* and zero leaked test artifacts in dist/
  const leakedTestFileRe = /\.(?:test|spec)\.[^/\\]+$/i
  const findLeakedDistTestArtifacts = (
    distAbs: string,
  ): Array<{ abs: string; kind: 'dir' | 'file' }> => {
    if (!existsSync(distAbs)) return []
    const found: Array<{ abs: string; kind: 'dir' | 'file' }> = []
    const visit = (cur: string) => {
      for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        const abs = join(cur, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === '__tests__' || entry.name === 'tests') {
            found.push({ abs, kind: 'dir' })
          } else {
            visit(abs)
          }
        } else if (entry.isFile() && leakedTestFileRe.test(entry.name)) {
          found.push({ abs, kind: 'file' })
        }
      }
    }
    visit(distAbs)
    return found
  }

  for (const pkgDir of BUILDABLE_PUBLISHABLE_PACKAGE_DIRS) {
    const buildTsconfigRel = existsSync(join(repoRoot, pkgDir, 'tsconfig.build.json'))
      ? `${pkgDir}/tsconfig.build.json`
      : `${pkgDir}/tsconfig.json`
    const buildTsconfigAbs = join(repoRoot, buildTsconfigRel)
    if (!existsSync(buildTsconfigAbs)) {
      violations.push(
        `${buildTsconfigRel}: missing required build tsconfig (must exist and exclude both __tests__ and *.test.* from published dist/)`,
      )
    } else {
      try {
        const tsconfig = JSON.parse(readFileSync(buildTsconfigAbs, 'utf8')) as {
          exclude?: unknown
        }
        const excludeList = Array.isArray(tsconfig.exclude)
          ? tsconfig.exclude.filter((entry): entry is string => typeof entry === 'string')
          : []
        const excludesTestDir = excludeList.some(
          (pattern) => pattern.includes('__tests__') && !/\.test\b/.test(pattern),
        )
        const excludesTestFile = excludeList.some(
          (pattern) => /\.test\b/.test(pattern) && !pattern.includes('__tests__'),
        )
        if (!(excludesTestDir && excludesTestFile)) {
          const missing: string[] = []
          if (!excludesTestDir) missing.push('__tests__')
          if (!excludesTestFile) missing.push('*.test.*')
          violations.push(
            `${buildTsconfigRel}: missing test exclusion in "exclude" (missing: ${missing.join(', ')}; must exclude both __tests__ and *.test.* from published dist/)`,
          )
        }
      } catch {
        violations.push(`${buildTsconfigRel}: unreadable JSON`)
      }
    }
    for (const leaked of findLeakedDistTestArtifacts(join(repoRoot, pkgDir, 'dist'))) {
      const rel = relative(repoRoot, leaked.abs).split('\\').join('/')
      if (leaked.kind === 'dir') {
        violations.push(
          `${rel}: leaked test artifacts directory in dist/ (exclude tests in tsconfig and rebuild)`,
        )
      } else {
        violations.push(
          `${rel}: leaked test artifact file in dist/ (exclude tests in tsconfig and rebuild)`,
        )
      }
    }
  }

  // 6. CLI internal architecture boundaries: no resurrected services/platform, no core -> services imports,
  //    zero circular imports across packages/cli/src/**/*.ts, and strict services/<dir> <-> service parity
  if (existsSync(join(repoRoot, 'packages', 'cli', 'src', 'services', 'platform'))) {
    violations.push(
      'packages/cli/src/services/platform: forbidden legacy umbrella directory exists (split into console, ops, essentials)',
    )
  }
  const cliSrcRoot = join(repoRoot, 'packages', 'cli', 'src')
  const cliSourceFiles = collectSourceFiles(cliSrcRoot).filter((f) => f.endsWith('.ts'))
  if (cliSourceFiles.length > 0) {
    const cliFileSet = new Set(cliSourceFiles)
    const cliAdj = new Map<string, string[]>()
    const relImportRe =
      /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g
    const allowedServicesByDir: Record<string, ReadonlySet<string>> = {
      essentials: new Set(['base', 'schema', 'skill', 'plugin']),
      console: new Set(['console']),
      ops: new Set(['ops']),
      discover: new Set(['discover']),
      growth: new Set(['growth']),
      game: new Set(['game']),
      ml: new Set(['ml']),
      project: new Set(['project']),
    }
    const registerServiceRe =
      /registry\.register\s*\([\s\S]*?\{\s*service\s*:\s*['"]([^'"]+)['"][^}]*\}\s*\)/g

    for (const abs of cliSourceFiles) {
      let raw: string
      try {
        raw = readFileSync(abs, 'utf8')
      } catch {
        continue
      }
      const stripped = stripJsCommentsPreservingLines(raw)
      const relFromCli = relative(cliSrcRoot, abs).split('\\').join('/')
      const relFromRepo = relative(repoRoot, abs).split('\\').join('/')
      const deps: string[] = []

      relImportRe.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = relImportRe.exec(stripped)) !== null) {
        const rawSpec = m[1] ?? ''
        const tsSpec = rawSpec.replace(/\.js$/, '.ts')
        let resolvedTarget = resolve(dirname(abs), tsSpec)
        if (!cliFileSet.has(resolvedTarget)) {
          const indexCandidate = join(resolvedTarget.replace(/\.ts$/, ''), 'index.ts')
          if (cliFileSet.has(indexCandidate)) {
            resolvedTarget = indexCandidate
          }
        }
        if (cliFileSet.has(resolvedTarget)) {
          deps.push(resolvedTarget)
          const targetRelFromCli = relative(cliSrcRoot, resolvedTarget).split('\\').join('/')
          if (relFromCli.startsWith('core/') && targetRelFromCli.startsWith('services/')) {
            violations.push(
              `${relFromRepo}: forbidden core -> services dependency on "packages/cli/src/${targetRelFromCli}"`,
            )
          }
        }
      }
      cliAdj.set(abs, deps)

      if (relFromCli.startsWith('services/')) {
        const serviceDir = relFromCli.split('/')[1] ?? ''
        const allowedSet = allowedServicesByDir[serviceDir]
        registerServiceRe.lastIndex = 0
        let rm: RegExpExecArray | null
        while ((rm = registerServiceRe.exec(stripped)) !== null) {
          const declaredService = rm[1] ?? ''
          if (!allowedSet || !allowedSet.has(declaredService)) {
            violations.push(
              `${relFromRepo}: mislocated command registration for service "${declaredService}" inside services/${serviceDir}/`,
            )
          }
        }
      }
    }

    let tarjanIdx = 0
    const tarjanStack: string[] = []
    const onStack = new Set<string>()
    const idxMap = new Map<string, number>()
    const lowMap = new Map<string, number>()

    const strongConnect = (v: string) => {
      idxMap.set(v, tarjanIdx)
      lowMap.set(v, tarjanIdx)
      tarjanIdx++
      tarjanStack.push(v)
      onStack.add(v)
      for (const w of cliAdj.get(v) ?? []) {
        if (!idxMap.has(w)) {
          strongConnect(w)
          lowMap.set(v, Math.min(lowMap.get(v)!, lowMap.get(w)!))
        } else if (onStack.has(w)) {
          lowMap.set(v, Math.min(lowMap.get(v)!, idxMap.get(w)!))
        }
      }
      if (lowMap.get(v) === idxMap.get(v)) {
        const scc: string[] = []
        while (true) {
          const w = tarjanStack.pop()!
          onStack.delete(w)
          scc.push(w)
          if (w === v) break
        }
        const hasSelfLoop = scc.length === 1 && (cliAdj.get(v) ?? []).includes(v)
        if (scc.length > 1 || hasSelfLoop) {
          const cycleRel = scc
            .map((p) => relative(repoRoot, p).split('\\').join('/'))
            .sort()
          violations.push(
            `packages/cli/src: circular dependency detected across [${cycleRel.join(', ')}]`,
          )
        }
      }
    }

    for (const abs of cliSourceFiles) {
      if (!idxMap.has(abs)) strongConnect(abs)
    }
  }

  const ok = violations.length === 0
  return {
    applicable: true,
    status: ok ? 'passed' : 'failed',
    ok,
    violations,
  }
}

export function auditPlatformSkillsHygiene(
  repoRoot: string,
  registry: CommandRegistry,
  opts?: {
    requirePlugins?: boolean
    strictCanonicalManifest?: boolean
    strictCliParams?: boolean
  },
): {
  ok: boolean
  skill_count: number
  role_counts: Record<SkillRoleGroup, number>
  violations: string[]
  plugin_dependent: string[]
} {
  const skillsDir = existsSync(join(repoRoot, 'skills'))
    ? join(repoRoot, 'skills')
    : resolveSkillsDir()
  const skills = loadAvailableSkills(skillsDir)
  const violations: string[] = []
  const pluginDependent: string[] = []
  const roleCounts: Record<SkillRoleGroup, number> = {
    entry: 0,
    project_pipeline: 0,
    specialist: 0,
    platform_ops: 0,
  }

  // Ensure bundled patrol plugin is loaded into an isolated registry clone if available
  const auditRegistry = new CommandRegistry()
  for (const cmd of registry.listAll()) {
    auditRegistry.register(cmd.spec, cmd.handler, {
      service: cmd.subNamespace ?? cmd.service,
      owner: cmd.owner,
    })
  }
  const pluginDirs = [join(repoRoot, 'plugins', 'patrol')].filter((d) => existsSync(d))
  if (pluginDirs.length > 0) {
    loadPluginsIntoRegistry(auditRegistry, repoRoot, pluginDirs)
  }
  const hasPluginsRoot = existsSync(join(repoRoot, 'plugins'))
  const isPluginRequired = (service: string): boolean => {
    const pluginDirName = service === 'ops.patrol' ? 'patrol' : service
    return (
      Boolean(opts?.requirePlugins) ||
      hasPluginsRoot ||
      existsSync(join(repoRoot, 'plugins', pluginDirName))
    )
  }

  const ids = new Set(skills.map((s) => s.id))
  for (const reqEntry of EXPECTED_ENTRY_SKILLS) {
    if (!ids.has(reqEntry)) {
      violations.push(`Missing required entry skill "${reqEntry}"`)
    }
  }

  let totalSkillMdBytes = 0
  for (const skill of skills) {
    roleCounts[skill.role_group] = (roleCounts[skill.role_group] ?? 0) + 1
    if (!skill.id.startsWith('aisaaskit-')) {
      violations.push(`${skill.id}: skill ID must start with "aisaaskit-"`)
    }
    const rawManifest = parseYaml(readFileSync(join(skill.dir, 'manifest.yaml'), 'utf8'))
    const allowedManifestKeys = new Set<string>(VALID_SKILL_MANIFEST_KEYS)
    for (const topKey of Object.keys(rawManifest)) {
      if (!allowedManifestKeys.has(topKey)) {
        violations.push(
          `${skill.id}/manifest.yaml: unknown top-level key "${topKey}" (allowed: ${VALID_SKILL_MANIFEST_KEYS.join(', ')})`,
        )
      }
    }
    const rawLayer = String(rawManifest.layer ?? '')
    if (!VALID_SKILL_LAYERS.includes(rawLayer as SkillLayer)) {
      violations.push(`${skill.id}/manifest.yaml: invalid layer "${rawLayer}" (expected L0|L1|L2)`)
    }
    const rawRole = String(rawManifest.role_group ?? '')
    if (!VALID_SKILL_ROLE_GROUPS.includes(rawRole as SkillRoleGroup)) {
      violations.push(`${skill.id}/manifest.yaml: missing or invalid role_group "${rawRole}"`)
    }
    if ('loop_id' in rawManifest && rawManifest.loop_id !== undefined && rawManifest.loop_id !== null) {
      const rawLoopId = String(rawManifest.loop_id).trim()
      const isCanonicalLoop = (VALID_SKILL_LOOP_IDS as readonly string[]).includes(rawLoopId)
      const aliasTarget = LEGACY_LOOP_ID_ALIASES[rawLoopId]
      if (!isCanonicalLoop && (!aliasTarget || opts?.strictCanonicalManifest)) {
        violations.push(
          `${skill.id}/manifest.yaml: invalid loop_id "${rawLoopId}" (expected ${VALID_SKILL_LOOP_IDS.join('|')})`,
        )
      }
    }
    if (
      'default_autonomy' in rawManifest &&
      rawManifest.default_autonomy !== undefined &&
      rawManifest.default_autonomy !== null
    ) {
      const rawAutonomy = String(rawManifest.default_autonomy).trim()
      if (!(VALID_SKILL_AUTONOMY_LEVELS as readonly string[]).includes(rawAutonomy)) {
        violations.push(
          `${skill.id}/manifest.yaml: invalid default_autonomy "${rawAutonomy}" (expected ${VALID_SKILL_AUTONOMY_LEVELS.join('|')})`,
        )
      }
    }
    if (opts?.strictCliParams) {
      violations.push(...findSkillCliParameterViolations(skill, auditRegistry))
    }

    const skillMdAbs = join(skill.dir, 'SKILL.md')
    if (existsSync(skillMdAbs)) {
      const skillMdText = readFileSync(skillMdAbs, 'utf8')
      const byteLen = Buffer.byteLength(skillMdText, 'utf8')
      totalSkillMdBytes += byteLen
      if (byteLen > MAX_SKILL_MD_BYTES) {
        violations.push(`${skill.id}/SKILL.md: exceeds ${MAX_SKILL_MD_BYTES}B budget (${byteLen}B)`)
      }
      const fm = parseSkillFrontmatter(skillMdText)
      if (!fm.hasFrontmatter || fm.keys.join(',') !== 'description,name') {
        violations.push(
          `${skill.id}/SKILL.md: frontmatter must contain ONLY name and description (found: [${fm.keys.join(', ')}])`,
        )
      }
      if (fm.name !== skill.id) {
        violations.push(`${skill.id}/SKILL.md: frontmatter name "${fm.name ?? ''}" != "${skill.id}"`)
      }
      if (!fm.description || fm.description.length > MAX_SKILL_DESCRIPTION_LEN) {
        violations.push(
          `${skill.id}/SKILL.md: description length ${fm.description?.length ?? 0} exceeds ${MAX_SKILL_DESCRIPTION_LEN} chars`,
        )
      }
    }

    for (const cmdId of skill.requires.commands) {
      if (!auditRegistry.hasCommandId(cmdId)) {
        const info = resolveCommandIdOwnerService(cmdId, auditRegistry)
        if (info.isKnownPlugin && !info.owner && !isPluginRequired(info.service)) {
          pluginDependent.push(
            `${skill.id}/manifest.yaml: plugin-dependent command ID "${cmdId}" (plugin "${info.service}" not loaded)`,
          )
        } else {
          violations.push(`${skill.id}/manifest.yaml: unknown command ID "${cmdId}"`)
        }
      }
    }

    const docFiles = ['SKILL.md', ...skill.reference_files]
    for (const relDoc of docFiles) {
      const absDoc = join(skill.dir, relDoc)
      if (!existsSync(absDoc)) continue
      const content = readFileSync(absDoc, 'utf8')
      for (const { label, pattern } of FORBIDDEN_SKILL_LEAK_RE) {
        const leak = pattern.exec(content)
        if (leak) {
          violations.push(`${skill.id}/${relDoc}: forbidden pattern (${label}: "${leak[0]}")`)
        }
      }

      // Verify relative markdown links to references/*.md resolve on disk
      for (const m of content.matchAll(/\]\(([^)\s]+\.md)\)/g)) {
        const linkTarget = m[1]
        if (!linkTarget || /^https?:\/\//i.test(linkTarget)) continue
        const resolved = resolve(absDoc, '..', linkTarget)
        if (!existsSync(resolved)) {
          violations.push(`${skill.id}/${relDoc}: broken reference link "${linkTarget}"`)
        }
      }

      const invocations = extractCliInvocationsFromMarkdown(content)
      for (const inv of invocations) {
        if (inv.tokens[0] === 'schema') continue
        const matched = auditRegistry.matchCommand(inv.tokens)
        if (!matched.command) {
          const invInfo = resolveInvocationPluginService(inv.tokens, auditRegistry)
          if (
            inv.isHelp &&
            ((inv.tokens.length === 1 && (invInfo.owner || invInfo.isKnownPlugin)) ||
              (inv.tokens.length === 2 && inv.tokens[0] === 'ops' && inv.tokens[1] === 'patrol') ||
              auditRegistry
                .listAll()
                .some(
                  (c) =>
                    c.spec.path.length >= inv.tokens.length &&
                    inv.tokens.every((tok, idx) => c.spec.path[idx] === tok),
                ))
          ) {
            continue
          }
          if (
            invInfo.isKnownPlugin &&
            !invInfo.owner &&
            !isPluginRequired(invInfo.pluginDirName)
          ) {
            pluginDependent.push(
              `${skill.id}/${relDoc}: plugin-dependent command "aisaaskit ${inv.tokens.join(' ')}" (plugin "${invInfo.service}" not loaded)`,
            )
          } else {
            violations.push(`${skill.id}/${relDoc}: unresolved command "aisaaskit ${inv.tokens.join(' ')}"`)
          }
          continue
        }
        const props =
          ((matched.command.spec.inputSchema as { properties?: Record<string, unknown> } | undefined)
            ?.properties as Record<string, unknown> | undefined) ?? {}
        const declaredFlags = new Set<string>()
        for (const k of Object.keys(props)) {
          declaredFlags.add(k)
          declaredFlags.add(k.replace(/_/g, '-'))
          declaredFlags.add(k.replace(/-/g, '_'))
        }
        for (const v of inv.variants ?? []) {
          if (v.isHelp) continue
          for (const fl of v.longFlags) {
            if (!declaredFlags.has(fl) && !SKILL_DOC_GLOBAL_FLAGS.has(fl)) {
              violations.push(`${skill.id}/${relDoc}: unknown flag "--${fl}" on ${matched.command.spec.id}`)
            }
          }
          if (v.longFlags.includes('dry-run') && !matched.command.spec.supports.dryRun) {
            violations.push(`${skill.id}/${relDoc}: unsupported --dry-run on ${matched.command.spec.id}`)
          }
        }
      }
    }
  }

  if (totalSkillMdBytes > MAX_TOTAL_SKILL_MD_BYTES) {
    violations.push(
      `Total SKILL.md size ${totalSkillMdBytes}B exceeds ${MAX_TOTAL_SKILL_MD_BYTES}B progressive disclosure budget`,
    )
  }

  return {
    ok: violations.length === 0,
    skill_count: skills.length,
    role_counts: roleCounts,
    violations,
    plugin_dependent: pluginDependent,
  }
}

function makeProposal(input: {
  priority: 'P0' | 'P1' | 'P2'
  id: string
  title: string
  symptom: string
  evidence_count: number
  channel: PlatformEvolutionChannel
  command: string
  skill: string
  issue_ids?: string[]
  affected_versions?: string[]
  regression_test_ref?: string | null
  fix_commit?: string | null
  repro_evidence?: string[]
  routing_rationale: string
  evaluation_status?: SingleVariableEvalClassification
}): PlatformEvolutionProposal {
  const issueIds = Array.from(new Set((input.issue_ids ?? []).filter(Boolean)))
  const affectedVersions = Array.from(new Set((input.affected_versions ?? []).filter(Boolean)))
  const regressionTestRef = input.regression_test_ref ?? null
  const fixCommit = input.fix_commit ?? null
  const reproEvidence = Array.from(new Set((input.repro_evidence ?? []).filter(Boolean)))
  const evaluationStatus: SingleVariableEvalClassification =
    input.evaluation_status ?? 'insufficient_evidence'

  return {
    priority: input.priority,
    id: input.id,
    title: input.title,
    symptom: input.symptom,
    evidence_count: input.evidence_count,
    channel: input.channel,
    command: input.command,
    skill: input.skill,
    issue_ids: issueIds,
    affected_versions: affectedVersions,
    regression_test_ref: regressionTestRef,
    fix_commit: fixCommit,
    evaluation_status: evaluationStatus,
    attribution: {
      issue_ids: issueIds,
      affected_versions: affectedVersions,
      regression_test_ref: regressionTestRef,
      fix_commit: fixCommit,
      repro_evidence: reproEvidence,
      routing_rationale: input.routing_rationale,
      evaluation_status: evaluationStatus,
    },
  }
}

function buildPlatformProposals(
  signals: MetaNextSignals,
  cliVersion = CLI_VERSION,
): PlatformEvolutionProposal[] {
  const candidates: PlatformEvolutionProposal[] = []
  const targetEnv = signals.env === 'sandbox' ? 'sandbox' : 'production'

  // When Console was configured but ALL remote sources failed (e.g. 4x 503):
  // NEVER claim console_connected and NEVER emit blind global sync — ONLY recommend
  // restoring observability and running local checks.
  if (signals.configured && !signals.connected) {
    candidates.push(
      makeProposal({
        priority: 'P0',
        id: 'restore_console_observability',
        title: `Restore AISaaS Console observability (${signals.missing_sources.length}/4 remote sources unreachable)`,
        symptom: `All remote Control Plane reads failed (${signals.remote_errors.slice(0, 4).join('; ')}); remote friction counts are missing, not zero`,
        evidence_count: signals.missing_sources.length,
        channel: 'daemon_console',
        command: `aisaaskit doctor --scope all --remote --env ${targetEnv} --json`,
        skill: 'aisaaskit-platform-evolve',
        affected_versions: [cliVersion],
        regression_test_ref: 'packages/cli/src/__tests__/meta.test.ts',
        repro_evidence: signals.remote_errors.slice(0, 4),
        routing_rationale:
          'Remote observability is unavailable; restore Control Plane connectivity before deriving platform-wide changes.',
      }),
    )

    if (signals.local.edge_compat_violations > 0) {
      candidates.push(
        makeProposal({
          priority: 'P0',
          id: 'cf_workers_edge_redline',
          title: `Fix ${signals.local.edge_compat_violations} CF Workers edge compatibility violation(s)`,
          symptom: `Forbidden fetch option (redirect: 'error') detected in packages/{core,kit,agent,game-sdk,extractors}`,
          evidence_count: signals.local.edge_compat_violations,
          channel: 'sdk_template',
          command: 'aisaaskit ops meta gate --dir . --json',
          skill: 'aisaaskit-loop-sdk',
          affected_versions: [cliVersion],
          regression_test_ref: 'packages/cli/src/__tests__/meta.test.ts',
          routing_rationale: 'Deterministic local SDK edge compatibility defect; fix in code.',
        }),
      )
    }

    if (signals.local.version_mismatches > 0) {
      candidates.push(
        makeProposal({
          priority: 'P1',
          id: 'dual_line_version_drift',
          title: `Align ${signals.local.version_mismatches} dual-line SDK/template version mismatch(es)`,
          symptom: `CLI_VERSION, DEFAULT_SDK_VERSION_POLICY, packages/*, or templates/* versions are out of sync`,
          evidence_count: signals.local.version_mismatches,
          channel: 'sdk_template',
          command: 'aisaaskit ops meta gate --dir . --json',
          skill: 'aisaaskit-loop-sdk',
          affected_versions: [cliVersion],
          regression_test_ref: 'packages/cli/src/__tests__/meta.test.ts',
          routing_rationale: 'Deterministic version-alignment defect; fix in monorepo manifests.',
        }),
      )
    }

    if (signals.local.skills_invalid > 0) {
      candidates.push(
        makeProposal({
          priority: 'P1',
          id: 'skills_contract_hygiene_drift',
          title: `Fix ${signals.local.skills_invalid} skill contract/hygiene violation(s)`,
          symptom: `Bundled skills manifest, role_group, or CLI flag parity check reported ${signals.local.skills_invalid} violation(s)`,
          evidence_count: signals.local.skills_invalid,
          channel: 'skill_workflow',
          command: 'aisaaskit doctor --scope skills --json',
          skill: 'aisaaskit-platform-evolve',
          affected_versions: [cliVersion],
          regression_test_ref: 'packages/cli/src/__tests__/skills-contract-hygiene.test.ts',
          routing_rationale: 'Local skill contract drift; refine skill manifests/docs locally.',
        }),
      )
    }

    if (candidates.length < 3) {
      candidates.push(
        makeProposal({
          priority: 'P2',
          id: 'run_local_meta_gate',
          title: 'Run local platform hygiene & architecture gate while Console is unreachable',
          symptom: 'Verify local skills, CF Workers edge compatibility, version parity, and package boundaries offline',
          evidence_count: 0,
          channel: 'sdk_template',
          command: 'aisaaskit ops meta gate --dir . --json',
          skill: 'aisaaskit-platform-evolve',
          affected_versions: [cliVersion],
          regression_test_ref: 'packages/cli/src/__tests__/meta.test.ts',
          routing_rationale: 'Read-only local verification safe to execute without Console connectivity.',
        }),
      )
    }

    const prioRank = { P0: 0, P1: 1, P2: 2 } as const
    return candidates
      .sort((a, b) => prioRank[a.priority] - prioRank[b.priority] || b.evidence_count - a.evidence_count)
      .slice(0, 3)
  }

  // P0: Tripped repo circuit breakers
  if (signals.breakers.tripped > 0) {
    candidates.push(
      makeProposal({
        priority: 'P0',
        id: 'tripped_repo_breakers',
        title: `Resolve ${signals.breakers.tripped} tripped repository circuit breaker(s)`,
        symptom: `Tripped repo breaker(s) blocking auto-dispatch: ${signals.breakers.projects.slice(0, 5).join(', ')}`,
        evidence_count: signals.breakers.tripped,
        channel: 'daemon_console',
        command: `aisaaskit ops cluster breaker list --env ${targetEnv} --json`,
        skill: 'aisaaskit-loop-sdk',
        affected_versions: [cliVersion],
        regression_test_ref: 'plugins/patrol/tests/controlled-deploy-breaker-locks.test.ts',
        repro_evidence: signals.breakers.projects.map((p) => `breaker_tripped:${p}`),
        routing_rationale: 'Deterministic patrol/control-plane circuit breaker trip; inspect and fix root defect before resetting.',
      }),
    )
  }

  // P0: CF Workers edge compatibility redline violations
  if (signals.local.edge_compat_violations > 0) {
    candidates.push(
      makeProposal({
        priority: 'P0',
        id: 'cf_workers_edge_redline',
        title: `Fix ${signals.local.edge_compat_violations} CF Workers edge compatibility violation(s)`,
        symptom: `Forbidden fetch option (redirect: 'error') detected in packages/{core,kit,agent,game-sdk,extractors}`,
        evidence_count: signals.local.edge_compat_violations,
        channel: 'sdk_template',
        command: 'aisaaskit ops meta gate --dir . --json',
        skill: 'aisaaskit-loop-sdk',
        affected_versions: [cliVersion],
        regression_test_ref: 'packages/cli/src/__tests__/meta.test.ts',
        routing_rationale: 'Deterministic SDK runtime redline defect; fix in code.',
      }),
    )
  }

  // P0/P1: Failed or stale cron jobs (deduplicated by (project_id, task_id))
  const uniqueBadCrons = signals.crons.degraded_unique_count
  if (uniqueBadCrons > 0) {
    const dualTaggedCount = signals.crons.degraded_tasks.filter(
      (t) => t.status_tags.includes('failed') && t.status_tags.includes('stale'),
    ).length
    const tagSummary =
      dualTaggedCount > 0
        ? `${uniqueBadCrons} unique degraded cron task(s) (${signals.crons.failed} failed, ${signals.crons.stale} stale; ${dualTaggedCount} carrying both tags)`
        : `${uniqueBadCrons} unique degraded cron task(s) (${signals.crons.failed} failed, ${signals.crons.stale} stale)`
    candidates.push(
      makeProposal({
        priority: signals.crons.failed > 0 ? 'P0' : 'P1',
        id: 'cron_health_degraded',
        title: `Repair ${uniqueBadCrons} failed/stale managed cron job(s)`,
        symptom: `${tagSummary}: ${signals.crons.jobs.slice(0, 5).join(', ')}`,
        evidence_count: uniqueBadCrons,
        channel: 'daemon_console',
        command: `aisaaskit ops cron list --env ${targetEnv} --json`,
        skill: 'aisaaskit-loop-sdk',
        issue_ids: signals.crons.degraded_tasks.map((t) => `${t.project_id}:${t.task_id}`),
        affected_versions: [cliVersion],
        regression_test_ref: 'packages/cli/src/__tests__/ops-cron.test.ts',
        repro_evidence: signals.crons.degraded_tasks.map(
          (t) => `${t.project_id}:${t.task_id}[${t.status_tags.join(',')}]`,
        ),
        routing_rationale: 'Deterministic scheduler/cron failure; fix failing job runner or cron handler in code.',
      }),
    )
  }

  // P1: Ghost-delivery / Awaiting Host Deploy backlog
  if (signals.tickets.awaiting_host_deploy_count > 0) {
    candidates.push(
      makeProposal({
        priority: 'P1',
        id: 'awaiting_host_deploy_backlog',
        title: `Clear ${signals.tickets.awaiting_host_deploy_count} [Awaiting Host Deploy] in_review ticket(s)`,
        symptom: `${signals.tickets.awaiting_host_deploy_count} ticket(s) stalled waiting for host deploy runner or production deploy verification`,
        evidence_count: signals.tickets.awaiting_host_deploy_count,
        channel: 'daemon_console',
        command: `aisaaskit ops ticket list --status in_review --env ${targetEnv} --json`,
        skill: 'aisaaskit-loop-sdk',
        issue_ids: signals.tickets.awaiting_host_deploy_issue_ids,
        affected_versions: [cliVersion],
        regression_test_ref: 'plugins/patrol/tests/controlled-deploy-breaker-locks.test.ts',
        routing_rationale: 'Host deploy handoff bottleneck; verify deploy runner state and ticket closure evidence.',
      }),
    )
  }

  // P1: Confirmed cross-site shared root causes (>=2 distinct projects sharing error signature + version/repro evidence)
  const confirmedSharedRootCause = signals.tickets.shared_root_causes.find(
    (c) => c.confirmed && c.projects.length >= 2,
  )
  if (confirmedSharedRootCause) {
    const slug = confirmedSharedRootCause.signature
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48)
    candidates.push(
      makeProposal({
        priority: 'P1',
        id: `shared_root_cause_${slug || confirmedSharedRootCause.category}`,
        title: `Extract confirmed shared root cause "${confirmedSharedRootCause.signature}" across ${confirmedSharedRootCause.projects.length} sites into SDK/templates`,
        symptom: `${confirmedSharedRootCause.count} in_review ticket(s) share error signature "${confirmedSharedRootCause.signature}" (${confirmedSharedRootCause.category}) across: ${confirmedSharedRootCause.projects.join(', ')}`,
        evidence_count: confirmedSharedRootCause.count,
        channel: 'sdk_template',
        command: `aisaaskit ops ticket list --status in_review --env ${targetEnv} --json`,
        skill: 'aisaaskit-loop-sdk',
        issue_ids: confirmedSharedRootCause.issue_ids,
        affected_versions:
          confirmedSharedRootCause.affected_versions.length > 0
            ? confirmedSharedRootCause.affected_versions
            : [cliVersion],
        regression_test_ref: confirmedSharedRootCause.regression_test_refs[0] ?? null,
        fix_commit: confirmedSharedRootCause.fix_commits[0] ?? null,
        repro_evidence: confirmedSharedRootCause.repro_evidence,
        routing_rationale:
          'Confirmed shared root cause with matching error signature and version/repro evidence across >=2 sites; eligible for SDK/template extraction.',
      }),
    )
  }

  // P1: Partial remote source failure (keep healthy sources intact, disclose missing source)
  if (signals.configured && signals.connected && signals.missing_sources.length > 0) {
    candidates.push(
      makeProposal({
        priority: 'P1',
        id: 'restore_partial_observability',
        title: `Restore ${signals.missing_sources.length} degraded Console telemetry source(s)`,
        symptom: `Missing remote source(s): ${signals.missing_sources.join(', ')} (${signals.remote_errors.slice(0, 3).join('; ')}); remaining sources stayed healthy`,
        evidence_count: signals.missing_sources.length,
        channel: 'daemon_console',
        command: `aisaaskit doctor --scope all --remote --env ${targetEnv} --json`,
        skill: 'aisaaskit-platform-evolve',
        affected_versions: [cliVersion],
        regression_test_ref: 'packages/cli/src/__tests__/meta.test.ts',
        repro_evidence: signals.remote_errors.slice(0, 3),
        routing_rationale:
          'Partial Control Plane source failure; repair missing endpoint without discarding healthy source diagnostics.',
      }),
    )
  }

  // P1: Dual-line SDK version drift
  if (signals.local.version_mismatches > 0) {
    candidates.push(
      makeProposal({
        priority: 'P1',
        id: 'dual_line_version_drift',
        title: `Align ${signals.local.version_mismatches} dual-line SDK/template version mismatch(es)`,
        symptom: `CLI_VERSION, DEFAULT_SDK_VERSION_POLICY, packages/*, or templates/* versions are out of sync`,
        evidence_count: signals.local.version_mismatches,
        channel: 'sdk_template',
        command: 'aisaaskit ops meta gate --dir . --json',
        skill: 'aisaaskit-loop-sdk',
        affected_versions: [cliVersion],
        regression_test_ref: 'packages/cli/src/__tests__/meta.test.ts',
        routing_rationale: 'Deterministic version drift across publishable packages/templates; fix in code.',
      }),
    )
  }

  // P1: Skill contract/hygiene issues
  if (signals.local.skills_invalid > 0) {
    candidates.push(
      makeProposal({
        priority: 'P1',
        id: 'skills_contract_hygiene_drift',
        title: `Fix ${signals.local.skills_invalid} skill contract/hygiene violation(s)`,
        symptom: `Bundled skills manifest, role_group, or CLI flag parity check reported ${signals.local.skills_invalid} violation(s)`,
        evidence_count: signals.local.skills_invalid,
        channel: 'skill_workflow',
        command: 'aisaaskit doctor --scope skills --json',
        skill: 'aisaaskit-platform-evolve',
        affected_versions: [cliVersion],
        regression_test_ref: 'packages/cli/src/__tests__/skills-contract-hygiene.test.ts',
        routing_rationale: 'Skill specification or CLI reference mismatch; fix skill docs/manifests first.',
      }),
    )
  }

  // P2: Remaining in_review tickets without confirmed cross-site shared root cause (triage / repro gathering)
  if (
    signals.tickets.in_review_count > 0 &&
    !confirmedSharedRootCause &&
    signals.tickets.awaiting_host_deploy_count === 0
  ) {
    candidates.push(
      makeProposal({
        priority: 'P2',
        id: 'in_review_triage_friction',
        title: `Triage ${signals.tickets.in_review_count} in_review ticket(s) for repro attribution and skill/workflow clarity gaps`,
        symptom: `${signals.tickets.in_review_count} ticket(s) escalated to in_review without a confirmed cross-site shared root cause; collect error signatures or clarify skill rules before extracting into SDK`,
        evidence_count: signals.tickets.in_review_count,
        channel: 'skill_workflow',
        command: `aisaaskit ops ticket list --status in_review --env ${targetEnv} --json`,
        skill: 'aisaaskit-platform-evolve',
        issue_ids: signals.tickets.issue_ids.slice(0, 10),
        affected_versions: [cliVersion],
        routing_rationale:
          'No confirmed shared root cause across >=2 sites; triage individual defects or clarify skill instructions first.',
      }),
    )
  }

  // P1: Pending remote evolution proposals (bridges `ops meta next` <-> `ops patrol evolve`)
  if (signals.evolution_proposals && signals.evolution_proposals.pending > 0) {
    const pendingItems = signals.evolution_proposals.items.filter((p) =>
      ['pending', 'proposed', 'draft', 'open', 'ready'].includes(p.status.toLowerCase()),
    )
    const sampleIds = pendingItems.slice(0, 5).map((p) => p.proposal_id)
    candidates.push(
      makeProposal({
        priority: 'P1',
        id: 'pending_evolution_proposals',
        title: `Review and replay-gate ${signals.evolution_proposals.pending} pending evolution proposal(s)`,
        symptom: `Control Plane has ${signals.evolution_proposals.pending} pending evolution proposal(s) awaiting blind replay/gate (${sampleIds.join(', ')})`,
        evidence_count: signals.evolution_proposals.pending,
        channel: 'skill_workflow',
        command: `aisaaskit ops patrol evolve list --env ${targetEnv} --json`,
        skill: 'aisaaskit-platform-evolve',
        issue_ids: sampleIds,
        affected_versions: [cliVersion],
        routing_rationale:
          'Remote evolution proposals are queued in Control Plane; inspect with `ops patrol evolve list` and run blind replay/gate before promotion.',
      }),
    )
  }

  // P2: Active operational cloud locks (exclude routine active experiment observation-window locks)
  const operationalLockKeys =
    signals.locks.operational_locks && signals.locks.operational_locks.length > 0
      ? signals.locks.operational_locks.map((l) => l.lock_key)
      : signals.locks.keys.filter((k) => !String(k ?? '').startsWith('canary_mutex:'))
  const operationalLockCount =
    typeof signals.locks.operational_count === 'number'
      ? signals.locks.operational_count
      : signals.locks.keys.length > 0
        ? operationalLockKeys.length
        : signals.locks.active
  if (operationalLockCount > 0) {
    const expNote =
      signals.locks.experiment_window_count > 0
        ? ` (${signals.locks.experiment_window_count} active experiment observation-window lock(s) excluded)`
        : ''
    candidates.push(
      makeProposal({
        priority: 'P2',
        id: 'active_cloud_locks',
        title: `Inspect ${operationalLockCount} active operational cloud lock(s)`,
        symptom: `Active operational cloud lock(s): ${operationalLockKeys.slice(0, 4).join(', ')}${expNote}`,
        evidence_count: operationalLockCount,
        channel: 'daemon_console',
        command: `aisaaskit ops lock list --env ${targetEnv} --json`,
        skill: 'aisaaskit-loop-sdk',
        affected_versions: [cliVersion],
        regression_test_ref: 'packages/cli/src/__tests__/ops-locks-breakers-deploy-lock.test.ts',
        routing_rationale: 'Inspect active lease ownership before assuming stale lock or resetting.',
      }),
    )
  }

  // Baseline healthy read-only proposals when platform has <3 friction items (NEVER blind global skill sync!)
  if (candidates.length < 3) {
    candidates.push(
      makeProposal({
        priority: 'P2',
        id: 'run_full_meta_gate',
        title: 'Run full pre-release platform gate (skills + edge compat + version parity + build/typecheck)',
        symptom: 'No blocking local regressions detected; verify full monorepo build and typecheck before publishing',
        evidence_count: 0,
        channel: 'sdk_template',
        command: 'aisaaskit ops meta gate --full --json',
        skill: 'aisaaskit-platform-evolve',
        affected_versions: [cliVersion],
        regression_test_ref: 'packages/cli/src/__tests__/meta.test.ts',
        routing_rationale: 'Baseline pre-release verification across all monorepo packages and guardrails.',
      }),
    )
  }
  if (candidates.length < 3) {
    candidates.push(
      makeProposal({
        priority: 'P2',
        id: 'audit_skills_parity',
        title: `Audit all ${signals.local.skills_total} bundled skills against installed CLI capability digest`,
        symptom: 'Verify skill manifests, CLI command parity, and local customization drift read-only before any targeted install',
        evidence_count: 0,
        channel: 'skill_workflow',
        command: 'aisaaskit doctor --scope skills --json',
        skill: 'aisaaskit-platform-evolve',
        affected_versions: [cliVersion],
        regression_test_ref: 'packages/cli/src/__tests__/skills-contract-hygiene.test.ts',
        routing_rationale: 'Read-only skill parity check; never overwrite global host skill directories blindly.',
      }),
    )
  }
  if (candidates.length < 3 && signals.mode === 'local_offline') {
    candidates.push(
      makeProposal({
        priority: 'P2',
        id: 'connect_console_for_telemetry',
        title: 'Connect AISaaS Console to collect live breakers, cron staleness, and in_review root-cause clusters',
        symptom: 'Running in local_offline mode; remote Control Plane friction signals were skipped',
        evidence_count: 0,
        channel: 'daemon_console',
        command: 'aisaaskit login --json',
        skill: 'aisaaskit-platform-evolve',
        affected_versions: [cliVersion],
        routing_rationale: 'Optional Control Plane connection for cross-site friction telemetry.',
      }),
    )
  }

  const prioRank = { P0: 0, P1: 1, P2: 2 } as const
  return candidates
    .sort((a, b) => prioRank[a.priority] - prioRank[b.priority] || b.evidence_count - a.evidence_count)
    .slice(0, 3)
}

interface FetchControlResult<T> {
  ok: boolean
  data: T | null
  error: string | null
  fetchedAt: string
}

async function fetchControlSafe<T>(
  conn: ConsoleConnection,
  path: string,
  label: MetaRemoteSourceKey,
  remoteErrors: string[],
): Promise<FetchControlResult<T>> {
  const fetchedAt = new Date().toISOString()
  try {
    const data = await consoleFetchJson<T>(conn, path, {
      method: 'GET',
      timeoutMs: 6000,
      maxRetries: 0,
    })
    return { ok: true, data, error: null, fetchedAt }
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err)
    remoteErrors.push(`${label}: ${msg}`)
    return { ok: false, data: null, error: msg, fetchedAt }
  }
}

function makeSkippedSourceStatus(source: MetaRemoteSourceKey): MetaRemoteSourceStatus {
  return {
    source,
    status: 'skipped',
    freshness: 'unknown',
    completeness: 'skipped',
    fetched_count: 0,
    total_count: null,
    unread_pages: null,
    has_more: false,
    fetched_at: null,
    latest_item_at: null,
    error: null,
  }
}

function extractLatestTimestamp(items: ReadonlyArray<Record<string, unknown>>): string | null {
  let latestMs = -1
  let latestIso: string | null = null
  const keys = [
    'last_finished_at',
    'last_started_at',
    'updated_at',
    'last_run_at',
    'created_at',
    'heartbeat_at',
    'acquired_at',
    'timestamp',
  ]
  for (const item of items) {
    for (const key of keys) {
      const val = item[key]
      if (typeof val !== 'string' || !val.trim()) continue
      const ms = Date.parse(val)
      if (Number.isFinite(ms) && ms > latestMs) {
        latestMs = ms
        latestIso = val
      }
    }
  }
  return latestIso
}

function buildRemoteSourceStatus(opts: {
  source: MetaRemoteSourceKey
  res: FetchControlResult<Record<string, unknown>>
  items: ReadonlyArray<Record<string, unknown>>
  requestedLimit: number | null
}): MetaRemoteSourceStatus {
  if (!opts.res.ok || !opts.res.data) {
    return {
      source: opts.source,
      status: 'failed',
      freshness: 'unknown',
      completeness: 'missing',
      fetched_count: 0,
      total_count: null,
      unread_pages: null,
      has_more: false,
      fetched_at: null,
      latest_item_at: null,
      error: opts.res.error ?? 'request_failed',
    }
  }

  const raw = opts.res.data
  const rawTotal =
    typeof raw.total === 'number'
      ? raw.total
      : typeof raw.total_count === 'number'
        ? raw.total_count
        : null
  const page = typeof raw.page === 'number' ? raw.page : null
  const totalPages = typeof raw.total_pages === 'number' ? raw.total_pages : null
  const explicitHasMore =
    raw.has_more === true ||
    (typeof raw.next_cursor === 'string' && raw.next_cursor.trim().length > 0) ||
    (totalPages !== null && page !== null && totalPages > page)
  const inferredHasMore =
    explicitHasMore || (rawTotal !== null && rawTotal > opts.items.length)

  let unreadPages = 0
  if (totalPages !== null && page !== null) {
    unreadPages = Math.max(0, totalPages - page)
  } else if (rawTotal !== null && rawTotal > opts.items.length) {
    const pageSize = opts.requestedLimit ?? Math.max(1, opts.items.length)
    unreadPages = Math.ceil((rawTotal - opts.items.length) / pageSize)
  } else if (inferredHasMore) {
    unreadPages = 1
  }

  const isStale = raw.stale === true || raw.freshness === 'stale'

  return {
    source: opts.source,
    status: 'ok',
    freshness: isStale ? 'stale' : 'fresh',
    completeness: inferredHasMore ? 'truncated' : 'complete',
    fetched_count: opts.items.length,
    total_count: rawTotal ?? (inferredHasMore ? null : opts.items.length),
    unread_pages: unreadPages,
    has_more: inferredHasMore,
    fetched_at: opts.res.fetchedAt,
    latest_item_at: extractLatestTimestamp(opts.items),
    error: null,
  }
}

function readOptionalNonEmptyString(val: unknown): string | null {
  if (typeof val !== 'string') return null
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : null
}

function extractTicketAttribution(t: Record<string, unknown>): {
  issueId: string | null
  projectId: string
  category: string
  errorSignature: string | null
  affectedVersion: string | null
  reproEvidence: string | null
  regressionTestRef: string | null
  fixCommit: string | null
} {
  const meta =
    t.metadata && typeof t.metadata === 'object' && !Array.isArray(t.metadata)
      ? (t.metadata as Record<string, unknown>)
      : {}
  const issueId =
    readOptionalNonEmptyString(t.id) ??
    readOptionalNonEmptyString(t.ticket_id) ??
    readOptionalNonEmptyString(t.issue_id)
  const projectId = String(t.project_id ?? t.projectId ?? 'unknown').trim() || 'unknown'
  const category = String(t.category ?? t.work_order_type ?? t.type ?? 'general').toLowerCase()
  const errorSignature =
    readOptionalNonEmptyString(t.error_signature) ??
    readOptionalNonEmptyString(t.errorSignature) ??
    readOptionalNonEmptyString(t.root_cause_signature) ??
    readOptionalNonEmptyString(t.rootCauseSignature) ??
    readOptionalNonEmptyString(t.signature) ??
    readOptionalNonEmptyString(t.error_code) ??
    readOptionalNonEmptyString(t.errorCode) ??
    readOptionalNonEmptyString(t.fingerprint) ??
    readOptionalNonEmptyString(meta.error_signature) ??
    readOptionalNonEmptyString(meta.error_code)
  const affectedVersion =
    readOptionalNonEmptyString(t.affected_version) ??
    readOptionalNonEmptyString(t.affectedVersion) ??
    readOptionalNonEmptyString(t.sdk_version) ??
    readOptionalNonEmptyString(t.sdkVersion) ??
    readOptionalNonEmptyString(t.cli_version) ??
    readOptionalNonEmptyString(t.version) ??
    readOptionalNonEmptyString(meta.affected_version) ??
    readOptionalNonEmptyString(meta.sdk_version)
  const reproEvidence =
    readOptionalNonEmptyString(t.repro_evidence) ??
    readOptionalNonEmptyString(t.reproEvidence) ??
    readOptionalNonEmptyString(t.repro_steps) ??
    readOptionalNonEmptyString(t.reproSteps) ??
    readOptionalNonEmptyString(t.repro) ??
    readOptionalNonEmptyString(t.evidence) ??
    readOptionalNonEmptyString(meta.repro_evidence) ??
    readOptionalNonEmptyString(meta.repro_steps)
  const regressionTestRef =
    readOptionalNonEmptyString(t.regression_test_ref) ??
    readOptionalNonEmptyString(t.regression_test) ??
    readOptionalNonEmptyString(t.regressionTest) ??
    readOptionalNonEmptyString(meta.regression_test_ref) ??
    readOptionalNonEmptyString(meta.regression_test)
  const fixCommit =
    readOptionalNonEmptyString(t.fix_commit) ??
    readOptionalNonEmptyString(t.fixCommit) ??
    readOptionalNonEmptyString(meta.fix_commit)

  return {
    issueId,
    projectId,
    category,
    errorSignature,
    affectedVersion,
    reproEvidence,
    regressionTestRef,
    fixCommit,
  }
}

export async function runMetaNext(
  ctx: CommandContext,
): Promise<MetaNextReport> {
  const dirArg = getStringFlag(ctx.flags, 'dir')
  const explicitDir = hasExplicitDirFlag(ctx)
  const repoRoot = resolvePlatformRepoRoot(
    explicitDir ? (dirArg?.trim() ? resolve(ctx.cwd, dirArg) : '') : (dirArg ? resolve(ctx.cwd, dirArg) : ctx.cwd),
    { explicit: explicitDir },
  )
  const rawEnv = (getStringFlag(ctx.flags, 'env') ?? 'production').trim().toLowerCase()
  const env: 'production' | 'sandbox' | 'local' =
    rawEnv === 'sandbox' ? 'sandbox' : rawEnv === 'local' ? 'local' : 'production'
  const offline = getBooleanFlag(ctx.flags, 'offline') || env === 'local'

  // Always compute local signals (zero network)
  const skillsAudit = auditPlatformSkillsHygiene(repoRoot, ctx.registry)
  const edgeAudit = auditCfWorkersEdgeCompatibility(repoRoot)
  const versionAudit = auditDualLineVersionConsistency(repoRoot)

  const remoteErrors: string[] = []
  let configured = false
  let connected = false
  let mode: MetaNextMode = 'local_offline'
  let consoleUrl: string | null = null

  const sources: Record<MetaRemoteSourceKey, MetaRemoteSourceStatus> = {
    'cluster.breakers': makeSkippedSourceStatus('cluster.breakers'),
    'cron.jobs': makeSkippedSourceStatus('cron.jobs'),
    'tickets.in_review': makeSkippedSourceStatus('tickets.in_review'),
    locks: makeSkippedSourceStatus('locks'),
  }

  const breakersSignal = { total: 0, tripped: 0, projects: [] as string[] }
  const cronsSignal = {
    total: 0,
    failed: 0,
    stale: 0,
    degraded_unique_count: 0,
    jobs: [] as string[],
    degraded_tasks: [] as CronDegradedTask[],
  }
  const ticketsSignal = {
    in_review_count: 0,
    awaiting_host_deploy_count: 0,
    issue_ids: [] as string[],
    awaiting_host_deploy_issue_ids: [] as string[],
    recurring_categories: [] as Array<{ category: string; projects: string[]; count: number }>,
    shared_root_causes: [] as SharedRootCauseCluster[],
  }
  let locksSignal: MetaNextSignals['locks'] = {
    active: 0,
    experiment_window_count: 0,
    operational_count: 0,
    keys: [],
    experiment_window_locks: [],
    operational_locks: [],
  }
  let evolutionProposalsSignal: MetaNextSignals['evolution_proposals'] | undefined

  if (!offline) {
    const targetConsoleEnv: 'production' | 'sandbox' = env === 'sandbox' ? 'sandbox' : 'production'
    const consoleEnvRaw =
      getStringFlag(ctx.flags, 'console-env')?.trim() ??
      getStringFlag(ctx.flags, 'console_env')?.trim()
    const consoleEnv: 'production' | 'sandbox' | undefined =
      consoleEnvRaw === 'sandbox' || consoleEnvRaw === 'production' ? consoleEnvRaw : undefined
    const creds = resolveOptionalConsoleCredentials(targetConsoleEnv, {
      ...(consoleEnv ? { consoleEnv } : {}),
      flags: ctx.flags,
      cwd: ctx.cwd,
    })
    const flagUrl = getStringFlag(ctx.flags, 'url')?.trim()
    const flagToken = getStringFlag(ctx.flags, 'token')?.trim()
    const baseUrl = (flagUrl || creds.dashboardUrl || '').trim()
    const token = (flagToken || creds.token || '').trim()
    const allowInsecureHttp = getBooleanFlag(ctx.flags, 'allow-insecure-http')

    if (baseUrl && token) {
      configured = true
      try {
        const safeUrl = assertSecureConsoleUrl(baseUrl, { allowInsecureHttp })
        const conn: ConsoleConnection = {
          baseUrl: safeUrl,
          token,
          env: consoleEnv ?? targetConsoleEnv,
          workspaceId:
            creds.workspaceId ??
            resolveActiveWorkspaceId(getStringFlag(ctx.flags, 'workspace'), {
              contextName: getStringFlag(ctx.flags, 'context'),
            }),
          allowInsecureHttp,
        }
        consoleUrl = safeUrl

        const fetchOptionalProposals = async (): Promise<Record<string, unknown> | null> => {
          try {
            return await consoleFetchJson<Record<string, unknown>>(
              conn,
              controlApiPath('/evolution/proposals'),
              { method: 'GET', timeoutMs: 4000, maxRetries: 0 },
            )
          } catch {
            // Optional endpoint: tolerate 404/unavailable without degrading core 4-source telemetry
            return null
          }
        }

        const [breakersRes, cronsRes, ticketsRes, locksRes, evolutionRes] = await Promise.all([
          fetchControlSafe<Record<string, unknown>>(
            conn,
            controlApiPath('/cluster/breakers'),
            'cluster.breakers',
            remoteErrors,
          ),
          fetchControlSafe<Record<string, unknown>>(
            conn,
            controlApiPath('/cron/jobs?limit=100'),
            'cron.jobs',
            remoteErrors,
          ),
          fetchControlSafe<Record<string, unknown>>(
            conn,
            controlApiPath('/tickets?status=in_review&limit=50'),
            'tickets.in_review',
            remoteErrors,
          ),
          fetchControlSafe<Record<string, unknown>>(
            conn,
            controlApiPath('/locks'),
            'locks',
            remoteErrors,
          ),
          fetchOptionalProposals(),
        ])

        if (evolutionRes) {
          const rawList = Array.isArray(evolutionRes.proposals)
            ? (evolutionRes.proposals as Array<Record<string, unknown>>)
            : Array.isArray(evolutionRes.items)
              ? (evolutionRes.items as Array<Record<string, unknown>>)
              : []
          const normalizedItems = rawList.map((p) => ({
            proposal_id: String(p.proposal_id ?? p.id ?? 'unknown'),
            title: String(p.title ?? p.summary ?? p.proposal_id ?? 'Untitled proposal'),
            status: String(p.status ?? 'pending'),
            target_type:
              typeof p.target_type === 'string'
                ? p.target_type
                : typeof p.kind === 'string'
                  ? p.kind
                  : null,
          }))
          const pendingCount = normalizedItems.filter((p) =>
            ['pending', 'proposed', 'draft', 'open', 'ready'].includes(p.status.toLowerCase()),
          ).length
          const approvedCount = normalizedItems.filter((p) =>
            ['approved', 'promoted'].includes(p.status.toLowerCase()),
          ).length
          evolutionProposalsSignal = {
            available: true,
            total: normalizedItems.length,
            pending: pendingCount,
            approved: approvedCount,
            items: normalizedItems.slice(0, 20),
          }
        }

        const breakers =
          breakersRes.ok && Array.isArray(breakersRes.data?.breakers)
            ? (breakersRes.data.breakers as Array<Record<string, unknown>>)
            : []
        sources['cluster.breakers'] = buildRemoteSourceStatus({
          source: 'cluster.breakers',
          res: breakersRes,
          items: breakers,
          requestedLimit: null,
        })
        breakersSignal.total = breakers.length
        for (const b of breakers) {
          if (b.tripped === true || b.state === 'open' || b.status === 'tripped') {
            breakersSignal.tripped++
            const pid = String(b.project_id ?? b.projectId ?? b.id ?? 'unknown')
            breakersSignal.projects.push(pid)
          }
        }

        const jobs =
          cronsRes.ok && Array.isArray(cronsRes.data?.jobs)
            ? (cronsRes.data.jobs as Array<Record<string, unknown>>)
            : []
        sources['cron.jobs'] = buildRemoteSourceStatus({
          source: 'cron.jobs',
          res: cronsRes,
          items: jobs,
          requestedLimit: 100,
        })
        // Deduplicate cron tasks by (project_id, task_id) so a task that is both failed and stale
        // is counted once while carrying both status tags ['failed', 'stale'].
        const dedupTasks = new Map<
          string,
          { project_id: string; task_id: string; job_name: string; tags: Set<'failed' | 'stale'> }
        >()
        for (const j of jobs) {
          const projectId = String(j.project_id ?? j.projectId ?? 'global').trim() || 'global'
          const jobName = String(j.job_name ?? j.name ?? j.task_id ?? j.id ?? 'unknown').trim() || 'unknown'
          const taskId = String(j.task_id ?? j.taskId ?? j.id ?? jobName).trim() || jobName
          const key = `${projectId}::${taskId}`
          const entry = dedupTasks.get(key) ?? {
            project_id: projectId,
            task_id: taskId,
            job_name: jobName,
            tags: new Set<'failed' | 'stale'>(),
          }
          const lastStatus = String(j.last_status ?? j.status ?? '').toLowerCase()
          if (lastStatus === 'failed' || lastStatus === 'error') {
            entry.tags.add('failed')
          }
          if (j.is_stale === true || lastStatus === 'stale') {
            entry.tags.add('stale')
          }
          dedupTasks.set(key, entry)
        }
        cronsSignal.total = dedupTasks.size
        for (const task of dedupTasks.values()) {
          const orderedTags: Array<'failed' | 'stale'> = []
          if (task.tags.has('failed')) {
            orderedTags.push('failed')
            cronsSignal.failed++
          }
          if (task.tags.has('stale')) {
            orderedTags.push('stale')
            cronsSignal.stale++
          }
          if (orderedTags.length > 0) {
            cronsSignal.degraded_unique_count++
            cronsSignal.jobs.push(task.job_name)
            cronsSignal.degraded_tasks.push({
              project_id: task.project_id,
              task_id: task.task_id,
              job_name: task.job_name,
              status_tags: orderedTags,
            })
          }
        }

        const tickets = ticketsRes.ok
          ? Array.isArray(ticketsRes.data?.tickets)
            ? (ticketsRes.data.tickets as Array<Record<string, unknown>>)
            : Array.isArray(ticketsRes.data?.items)
              ? (ticketsRes.data.items as Array<Record<string, unknown>>)
              : []
          : []
        sources['tickets.in_review'] = buildRemoteSourceStatus({
          source: 'tickets.in_review',
          res: ticketsRes,
          items: tickets,
          requestedLimit: 50,
        })
        ticketsSignal.in_review_count = tickets.length
        const catMap = new Map<string, { projects: Set<string>; count: number }>()
        const rootCauseMap = new Map<
          string,
          {
            signature: string
            category: string
            projects: Set<string>
            count: number
            issueIds: Set<string>
            affectedVersions: Set<string>
            reproEvidence: Set<string>
            regressionTestRefs: Set<string>
            fixCommits: Set<string>
            evidencedProjects: Set<string>
          }
        >()

        for (const t of tickets) {
          const title = String(t.title ?? '')
          const body = String(t.description ?? t.summary ?? '')
          const attr = extractTicketAttribution(t)
          if (attr.issueId) {
            ticketsSignal.issue_ids.push(attr.issueId)
          }
          if (/\[Awaiting Host Deploy\]/i.test(title) || /\[Awaiting Host Deploy\]/i.test(body)) {
            ticketsSignal.awaiting_host_deploy_count++
            if (attr.issueId) {
              ticketsSignal.awaiting_host_deploy_issue_ids.push(attr.issueId)
            }
          }
          const curCat = catMap.get(attr.category) ?? { projects: new Set<string>(), count: 0 }
          curCat.projects.add(attr.projectId)
          curCat.count++
          catMap.set(attr.category, curCat)

          if (attr.errorSignature) {
            const normSig = attr.errorSignature.toLowerCase()
            const curRc = rootCauseMap.get(normSig) ?? {
              signature: attr.errorSignature,
              category: attr.category,
              projects: new Set<string>(),
              count: 0,
              issueIds: new Set<string>(),
              affectedVersions: new Set<string>(),
              reproEvidence: new Set<string>(),
              regressionTestRefs: new Set<string>(),
              fixCommits: new Set<string>(),
              evidencedProjects: new Set<string>(),
            }
            curRc.projects.add(attr.projectId)
            curRc.count++
            if (attr.issueId) curRc.issueIds.add(attr.issueId)
            if (attr.affectedVersion) curRc.affectedVersions.add(attr.affectedVersion)
            if (attr.reproEvidence) curRc.reproEvidence.add(attr.reproEvidence)
            if (attr.regressionTestRef) curRc.regressionTestRefs.add(attr.regressionTestRef)
            if (attr.fixCommit) curRc.fixCommits.add(attr.fixCommit)
            if (attr.affectedVersion || attr.reproEvidence || attr.regressionTestRef) {
              curRc.evidencedProjects.add(attr.projectId)
            }
            rootCauseMap.set(normSig, curRc)
          }
        }
        ticketsSignal.recurring_categories = Array.from(catMap.entries())
          .map(([category, info]) => ({
            category,
            projects: Array.from(info.projects).sort(),
            count: info.count,
          }))
          .sort((a, b) => b.projects.length - a.projects.length || b.count - a.count)
        ticketsSignal.shared_root_causes = Array.from(rootCauseMap.values())
          .map((rc) => ({
            signature: rc.signature,
            category: rc.category,
            projects: Array.from(rc.projects).sort(),
            count: rc.count,
            issue_ids: Array.from(rc.issueIds).sort(),
            affected_versions: Array.from(rc.affectedVersions).sort(),
            repro_evidence: Array.from(rc.reproEvidence),
            regression_test_refs: Array.from(rc.regressionTestRefs).sort(),
            fix_commits: Array.from(rc.fixCommits).sort(),
            confirmed:
              rc.projects.size >= 2 &&
              (rc.evidencedProjects.size >= 2 ||
                (rc.affectedVersions.size > 0 && rc.reproEvidence.size > 0)),
          }))
          .sort(
            (a, b) =>
              Number(b.confirmed) - Number(a.confirmed) ||
              b.projects.length - a.projects.length ||
              b.count - a.count,
          )

        const locks =
          locksRes.ok && Array.isArray(locksRes.data?.locks)
            ? (locksRes.data.locks as Array<Record<string, unknown>>)
            : []
        sources.locks = buildRemoteSourceStatus({
          source: 'locks',
          res: locksRes,
          items: locks,
          requestedLimit: null,
        })
        locksSignal = classifyActiveLocks(locks)

        const sourceEntries = Object.values(sources)
        const okSourceCount = sourceEntries.filter((s) => s.status === 'ok').length
        const failedSourceCount = sourceEntries.filter((s) => s.status === 'failed').length
        connected = okSourceCount > 0
        if (!connected) {
          mode = 'console_unreachable'
        } else if (failedSourceCount > 0) {
          mode = 'console_degraded'
        } else {
          mode = 'console_connected'
        }
      } catch (err) {
        remoteErrors.push(`console.init: ${(err as Error)?.message ?? String(err)}`)
        connected = false
        mode = 'console_unreachable'
        for (const key of Object.keys(sources) as MetaRemoteSourceKey[]) {
          sources[key] = {
            ...sources[key],
            status: 'failed',
            completeness: 'missing',
            error: (err as Error)?.message ?? String(err),
          }
        }
      }
    }
  }

  const missingSources = (Object.keys(sources) as MetaRemoteSourceKey[]).filter(
    (k) => sources[k].status === 'failed',
  )
  const truncatedSources = (Object.keys(sources) as MetaRemoteSourceKey[]).filter(
    (k) => sources[k].completeness === 'truncated',
  )
  const unreadPagesTotal = (Object.values(sources) as MetaRemoteSourceStatus[]).reduce(
    (sum, s) => sum + (s.unread_pages ?? 0),
    0,
  )
  const dataCompleteness: 'complete' | 'partial' | 'missing' | 'offline' = !configured
    ? 'offline'
    : !connected
      ? 'missing'
      : missingSources.length > 0 || truncatedSources.length > 0
        ? 'partial'
        : 'complete'

  const signals: MetaNextSignals = {
    mode,
    configured,
    connected,
    data_completeness: dataCompleteness,
    missing_sources: missingSources,
    truncated_sources: truncatedSources,
    unread_pages_total: unreadPagesTotal,
    sources,
    env,
    console_url: consoleUrl,
    remote_errors: remoteErrors,
    breakers: breakersSignal,
    crons: cronsSignal,
    tickets: ticketsSignal,
    locks: locksSignal,
    ...(evolutionProposalsSignal ? { evolution_proposals: evolutionProposalsSignal } : {}),
    local: {
      skills_total: skillsAudit.skill_count,
      skills_invalid: skillsAudit.violations.length,
      edge_compat_violations: edgeAudit.violations.length,
      version_mismatches: versionAudit.mismatches.length,
    },
  }

  return {
    stage: 'M0_FRICTION_TRIAGE',
    mode,
    configured,
    connected,
    data_completeness: dataCompleteness,
    missing_sources: missingSources,
    unread_pages_total: unreadPagesTotal,
    env,
    entry_skill: 'aisaaskit-platform-evolve',
    signals,
    proposals: buildPlatformProposals(signals, versionAudit.expected_version),
  }
}

export function runMetaGate(
  ctx: CommandContext,
): MetaGateReport {
  const dirArg = getStringFlag(ctx.flags, 'dir')
  const explicitDir = hasExplicitDirFlag(ctx)
  let repoRoot: string
  if (explicitDir) {
    repoRoot = resolvePlatformRepoRoot(dirArg?.trim() ? resolve(ctx.cwd, dirArg) : '', {
      explicit: true,
    })
  } else {
    const startDir = dirArg?.trim() ? resolve(ctx.cwd, dirArg) : ctx.cwd
    const foundRoot = findMonorepoRootUpwards(startDir)
    if (!foundRoot) {
      throw new CliExecutionError({
        code: 'INVALID_PLATFORM_REPO_ROOT',
        category: 'args',
        reason: `Current directory "${resolve(startDir)}" is not inside an AISaaS platform monorepo (missing packages/cli and skills/). Refusing to fall back to the bundled CLI source root.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Run inside the AISaaS monorepo or pass `--dir <path-to-aisaas-monorepo>`.',
        data: { dir: resolve(startDir), missing: ['packages/cli', 'skills'] },
      })
    }
    repoRoot = foundRoot
  }
  const full = getBooleanFlag(ctx.flags, 'full')
  const checks: MetaGateCheck[] = []

  // 1. Bundled Skills contract & role-group hygiene
  const skillsAudit = auditPlatformSkillsHygiene(repoRoot, ctx.registry, {
    requirePlugins: full,
    strictCanonicalManifest: true,
    strictCliParams: true,
  })
  const skillsStatus: MetaGateCheck['status'] = !skillsAudit.ok
    ? 'failed'
    : skillsAudit.plugin_dependent.length > 0
      ? 'inconclusive'
      : 'passed'
  checks.push({
    name: 'skills_hygiene',
    status: skillsStatus,
    ok: skillsStatus === 'passed',
    detail: skillsAudit.ok
      ? `${skillsAudit.skill_count} bundled skill(s) verified (entry=${skillsAudit.role_counts.entry}, project_pipeline=${skillsAudit.role_counts.project_pipeline}, specialist=${skillsAudit.role_counts.specialist}, platform_ops=${skillsAudit.role_counts.platform_ops})${skillsAudit.plugin_dependent.length > 0 ? `; ${skillsAudit.plugin_dependent.length} plugin-dependent ref(s) unverified` : ''}`
      : `${skillsAudit.violations.length} skill hygiene violation(s): ${skillsAudit.violations.slice(0, 3).join('; ')}`,
    ...(skillsAudit.violations.length > 0 ? { violations: skillsAudit.violations } : {}),
    ...(skillsAudit.plugin_dependent.length > 0
      ? { plugin_dependent: skillsAudit.plugin_dependent }
      : {}),
  })

  // 2. CF Workers edge compatibility redline
  const edgeAudit = auditCfWorkersEdgeCompatibility(repoRoot)
  checks.push({
    name: 'cf_workers_edge_compat',
    status: edgeAudit.status,
    ok: edgeAudit.ok,
    detail: !edgeAudit.applicable
      ? 'Skipped (packages/{core,contracts,kit,agent,game-sdk,extractors}/src not found in target directory)'
      : edgeAudit.ok
        ? `Scanned ${edgeAudit.scanned_files} SDK source file(s): 0 CF Workers edge redline violations (no redirect: 'error')`
        : `${edgeAudit.violations.length} CF Workers edge redline violation(s): ${edgeAudit.violations.map((v) => `${v.file}:${v.line}`).join(', ')}`,
    ...(edgeAudit.violations.length > 0
      ? { violations: edgeAudit.violations.map((v) => `${v.file}:${v.line} (${v.rule}) ${v.snippet}`) }
      : {}),
  })

  // 3. Dual-line SDK version consistency
  const versionAudit = auditDualLineVersionConsistency(repoRoot)
  checks.push({
    name: 'dual_line_version_consistency',
    status: versionAudit.status,
    ok: versionAudit.ok,
    detail: !versionAudit.applicable
      ? 'Skipped (monorepo version-policy files not found in target directory)'
      : versionAudit.ok
        ? `All ${versionAudit.checked_files} version-governed file(s) aligned at v${versionAudit.expected_version}`
        : `${versionAudit.mismatches.length} version mismatch(es) against v${versionAudit.expected_version}: ${versionAudit.mismatches.slice(0, 3).join('; ')}`,
    ...(versionAudit.mismatches.length > 0 ? { violations: versionAudit.mismatches } : {}),
  })

  // 4. Package architecture boundaries
  const boundaryAudit = auditPackageArchitectureBoundaries(repoRoot)
  checks.push({
    name: 'package_architecture_boundaries',
    status: boundaryAudit.status,
    ok: boundaryAudit.ok,
    detail: !boundaryAudit.applicable
      ? 'Skipped (packages/core/package.json not found in target directory)'
      : boundaryAudit.ok
        ? 'Package architecture boundaries passed (core/contracts, kit/agent, plugins, services/sandbox-runner clean)'
        : `${boundaryAudit.violations.length} package architecture boundary violation(s): ${boundaryAudit.violations.slice(0, 3).join('; ')}`,
    ...(boundaryAudit.violations.length > 0 ? { violations: boundaryAudit.violations } : {}),
  })

  // 5 & 6. Optional --full serial build + typecheck
  if (full) {
    const runPnpm = (script: 'build' | 'typecheck') => {
      const res = spawnSync('pnpm', [script], {
        cwd: repoRoot,
        env: { ...process.env, TMPDIR: process.env.TMPDIR || '/var/tmp' },
        encoding: 'utf8',
        timeout: 300_000,
      })
      const ok = res.status === 0
      const tail = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
        .trim()
        .split(/\r?\n/)
        .slice(-6)
        .join(' | ')
      checks.push({
        name: `monorepo_${script}`,
        status: ok ? 'passed' : 'failed',
        ok,
        detail: ok
          ? `pnpm ${script} passed`
          : `pnpm ${script} failed (exit ${String(res.status ?? -1)}): ${tail.slice(0, 240)}`,
      })
    }
    runPnpm('build')
    runPnpm('typecheck')

    // 6. CLI adversarial guardrails (dirty $HOME, COLUMNS=80/160 <=22 lines, offline <=1.5s)
    const adversarialTestRel = 'src/__tests__/cli-adversarial-gates.test.ts'
    const adversarialTestAbs = join(repoRoot, 'packages', 'cli', adversarialTestRel)
    if (existsSync(adversarialTestAbs)) {
      const advRes = spawnSync(
        'pnpm',
        ['--filter', '@aisaaskit/cli', 'exec', 'vitest', 'run', adversarialTestRel],
        {
          cwd: repoRoot,
          env: { ...process.env, TMPDIR: process.env.TMPDIR || '/var/tmp' },
          encoding: 'utf8',
          timeout: 60_000,
        },
      )
      const advOk = advRes.status === 0
      const advTail = `${advRes.stdout ?? ''}\n${advRes.stderr ?? ''}`
        .trim()
        .split(/\r?\n/)
        .slice(-6)
        .join(' | ')
      checks.push({
        name: 'cli_adversarial_guardrails',
        status: advOk ? 'passed' : 'failed',
        ok: advOk,
        detail: advOk
          ? 'CLI adversarial guardrails passed (dirty $HOME guard, COLUMNS=80/160 <=22 lines no-wrap, offline <=1.5s degradation)'
          : `CLI adversarial guardrails failed (exit ${String(advRes.status ?? -1)}): ${advTail.slice(0, 240)}`,
      })
    } else {
      checks.push({
        name: 'cli_adversarial_guardrails',
        status: 'failed',
        ok: false,
        detail: `Missing required adversarial guardrail suite: packages/cli/${adversarialTestRel}`,
      })
    }
  }

  const skippedChecks = checks.filter((c) => c.status === 'skipped').map((c) => c.name)
  const failedChecks = checks.filter((c) => c.status === 'failed')

  return {
    healthy:
      failedChecks.length === 0 &&
      skippedChecks.length === 0 &&
      skillsAudit.plugin_dependent.length === 0,
    repo_root: repoRoot,
    full,
    cli_version: versionAudit.expected_version,
    skipped_checks: skippedChecks,
    unverified_plugin_refs: skillsAudit.plugin_dependent,
    checks,
  }
}

export const META_NEXT_SPEC: CommandSpec = {
  id: 'ops.meta.next',
  path: ['ops', 'meta', 'next'],
  summary:
    'Aggregate platform friction signals (breakers, failed/stale crons, in_review clusters, locks, local skills/version health) into prioritized Top 3 evolution proposals',
  inputSchema: {
    type: 'object',
    properties: {
      env: {
        type: 'string',
        enum: ['production', 'sandbox', 'local'],
        default: 'production',
        description: 'Control Plane environment to inspect (default: production; use local for offline scan)',
      },
      offline: {
        type: 'boolean',
        description: 'Skip remote Control Plane queries and run local repo/skills checks only',
      },
      dir: {
        type: 'string',
        description: 'Optional AISaaS monorepo directory (defaults to cwd or resolved monorepo root)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      context: {
        type: 'string',
        description: 'Optional named Console profile context',
      },
      workspace: {
        type: 'string',
        description: 'Optional workspace ID override',
      },
      url: { type: 'string', description: 'Optional AISaaS Console URL override' },
      token: { type: 'string', description: 'Optional AISaaS Console bearer token override' },
      'allow-insecure-http': {
        type: 'boolean',
        description: 'Allow plain http:// for local test Console endpoints',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      stage: { type: 'string' },
      mode: {
        type: 'string',
        enum: ['console_connected', 'console_degraded', 'console_unreachable', 'local_offline'],
      },
      configured: { type: 'boolean' },
      connected: { type: 'boolean' },
      data_completeness: {
        type: 'string',
        enum: ['complete', 'partial', 'missing', 'offline'],
      },
      missing_sources: { type: 'array' },
      unread_pages_total: { type: 'number' },
      env: { type: 'string' },
      entry_skill: { type: 'string' },
      signals: { type: 'object' },
      proposals: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Starting a platform maintenance or self-evolution cycle (M0) to decide what to sink into SDK, CLI/Console, or Skills',
  ],
  avoidWhen: ['Guiding a single application project (use `aisaaskit next`)'],
  examples: [
    'aisaaskit ops meta next --env production --json',
    'aisaaskit ops meta next --offline --json',
  ],
}

export const META_GATE_SPEC: CommandSpec = {
  id: 'ops.meta.gate',
  path: ['ops', 'meta', 'gate'],
  summary:
    'Run pre-release platform gates: 14-skill contract/role hygiene, CF Workers edge compatibility guard, dual-line SDK version parity, package architecture boundaries, and optional --full build + typecheck + CLI adversarial guardrails',
  inputSchema: {
    type: 'object',
    properties: {
      dir: {
        type: 'string',
        description: 'AISaaS monorepo root directory (defaults to cwd or resolved monorepo root)',
      },
      full: {
        type: 'boolean',
        description:
          'Also run serial monorepo `pnpm build`, `pnpm typecheck`, and `cli_adversarial_guardrails` gates',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      healthy: { type: 'boolean' },
      repo_root: { type: 'string' },
      full: { type: 'boolean' },
      cli_version: { type: 'string' },
      checks: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Verifying platform hygiene, CF Workers compatibility, and dual-line version parity before publishing @aisaaskit/*',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit ops meta gate --json',
    'aisaaskit ops meta gate --dir . --full --json',
  ],
}

export function registerMetaService(registry: CommandRegistry): void {
  registry.registerService('ops', 'builtin')

  registry.register(
    META_NEXT_SPEC,
    async (ctx) => {
      const report = await runMetaNext(ctx)
      const notices: string[] = []
      if (report.configured && !report.connected) {
        notices.push(
          `AISaaS Console is configured but unreachable (${report.missing_sources.length}/4 remote sources failed); remote counts are missing, not zero.`,
        )
      } else if (report.missing_sources.length > 0) {
        notices.push(
          `Partial remote observability degradation: missing source(s) ${report.missing_sources.join(', ')}; healthy sources remain valid.`,
        )
      }
      if (report.unread_pages_total > 0) {
        notices.push(
          `Remote telemetry is paginated with ${report.unread_pages_total} unread page(s) across: ${report.signals.truncated_sources.join(', ')}.`,
        )
      }
      const verdict =
        report.configured && (!report.connected || report.missing_sources.length > 0)
          ? 'inconclusive'
          : 'passed'
      return okResult(META_NEXT_SPEC.id, report, {
        verdict,
        ...(notices.length > 0 ? { notices } : {}),
      })
    },
    { service: 'ops', owner: 'builtin' },
  )

  registry.register(
    META_GATE_SPEC,
    (ctx) => {
      const report = runMetaGate(ctx)
      const failed = report.checks.filter((c) => c.status === 'failed').map((c) => c.name)
      if (failed.length > 0) {
        throw new CliExecutionError({
          code: 'META_GATE_FAILED',
          category: 'gate',
          reason: `Platform meta gate failed (${failed.join(', ')}).`,
          exitCode: EXIT_CODES.GATE_FAILED,
          hint: 'Resolve all failing checks before publishing @aisaaskit/* packages.',
          data: report,
        })
      }
      if (report.skipped_checks.length > 0 || report.unverified_plugin_refs.length > 0 || !report.healthy) {
        const notices: string[] = []
        if (report.skipped_checks.length > 0) {
          notices.push(
            `Skipped check(s) cannot count as passed: ${report.skipped_checks.join(', ')}.`,
          )
        }
        if (report.unverified_plugin_refs.length > 0) {
          notices.push(
            `${report.unverified_plugin_refs.length} plugin-dependent skill reference(s) were not verified without external plugins loaded.`,
          )
        }
        return errorResult(
          META_GATE_SPEC.id,
          new CliExecutionError({
            code: 'META_GATE_INCONCLUSIVE',
            category: 'gate',
            reason:
              notices.join(' ') ||
              'Platform meta gate is inconclusive (healthy=false) and cannot pass CI.',
            exitCode: EXIT_CODES.GATE_FAILED,
            hint: 'Run against a complete AISaaS monorepo with required plugins loaded before publishing.',
            data: report,
            verdict: 'inconclusive',
          }),
          { notices },
        )
      }
      return okResult(META_GATE_SPEC.id, report, { verdict: 'passed' })
    },
    { service: 'ops', owner: 'builtin' },
  )
}
