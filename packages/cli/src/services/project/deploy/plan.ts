import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, relative, resolve } from 'node:path'
import { EXIT_CODES, TargetEnvSchema, type TargetEnv } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { CliExecutionError, gateFailedResult, okResult, type CommandResult } from '../../../core/envelope.js'
import { getGitHeadSha, isGitClean, listDirtyGitFiles } from '../../../core/git.js'
import type { CommandContext } from '../../../core/registry.js'
import { parseYaml } from '../../../core/yaml.js'
import { scanMigrationsWithRemoteSync } from '../db.js'
import {
  getWranglerExplicitEnvPreflightWarning,
  inspectWranglerEnvironments,
  runEnvCheck,
} from '../env/index.js'
import { compileAppGraph } from '../graph.js'
import { inspectProjectSdkVersions } from '../version-policy.js'
import type { DeployPlan, DeployPlanIssue, DeployPlanReadiness } from './types.js'
import { DEPLOY_PLAN_SPEC } from './specs.js'
import { evaluateActiveExperimentScopeGuard } from './experiment-guard.js'
import {
  formatDirtyFilesHint,
  formatTopologyValidationError,
  getGitLineage,
  readJsonFileSafe,
  resolveProfileDeployTopology,
} from './shared.js'
import { resolveWranglerDeploymentTarget } from './wrangler.js'
import {
  formatStaleStaticAssetsMessage,
  generateBuildProof,
  hasBuildProofFilesDrifted,
  inspectStalePublicStaticAssets,
  readBuildProofForEnv,
  refreshStaleGraphIfNeeded,
  resolveWorkerAssetsDir,
} from './proof.js'

/**
 * Read-only plan validity judgement shared by `project deploy push`, `--plan latest`
 * resolution, and `next`. Never writes, never touches the network.
 */
export function assessDeployPlan(
  plan: DeployPlan,
  env: TargetEnv,
  opts: {
    nowMs?: number
    projectId?: string | null
    lineage?: { commit_sha: string; clean_head: boolean; dirty_files?: string[] } | null
    buildProofDigest?: string | null
    graphDigest?: string | null
    buildProofFilesChanged?: boolean
  } = {},
): DeployPlanIssue[] {
  const issues: DeployPlanIssue[] = []
  const nowMs = opts.nowMs ?? Date.now()
  if (plan.env !== env) {
    issues.push({ code: 'PLAN_ENV_MISMATCH', detail: `plan targets "${plan.env}", requested "${env}"` })
  }
  const expiresMs = Date.parse(plan.expires_at)
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    issues.push({ code: 'PLAN_EXPIRED', detail: `plan expired at ${plan.expires_at}` })
  }
  const blockers = Array.isArray(plan.blockers)
    ? plan.blockers.filter((b): b is string => typeof b === 'string' && b.trim().length > 0)
    : []
  if (
    plan.preview_only !== false ||
    blockers.length > 0 ||
    (plan as DeployPlan & { verdict?: unknown }).verdict === 'blocked'
  ) {
    issues.push({
      code: 'PLAN_PREVIEW_ONLY',
      detail: blockers.length > 0 ? blockers.join(', ') : 'plan was generated in preview_only mode',
    })
  }
  if (plan.has_destructive_migrations) {
    issues.push({
      code: 'DESTRUCTIVE_MIGRATION_IN_PLAN',
      detail: 'plan contains destructive database migrations which cannot be auto-deployed',
    })
  }
  if (plan.worker_bundled !== true) {
    issues.push({
      code: 'NO_WORKER_BUNDLE',
      detail: 'worker bundle was not generated during planning',
    })
  }
  if (opts.projectId && plan.project_id && plan.project_id !== opts.projectId) {
    issues.push({
      code: 'PLAN_PROJECT_MISMATCH',
      detail: `plan targets project "${plan.project_id}", current project is "${opts.projectId}"`,
    })
  }
  if (opts.lineage) {
    if (opts.lineage.commit_sha !== plan.commit_sha) {
      issues.push({
        code: 'PLAN_INPUTS_CHANGED',
        detail: `HEAD ${opts.lineage.commit_sha.slice(0, 7)} differs from plan commit ${String(plan.commit_sha).slice(0, 7)}`,
      })
    }
    if (!opts.lineage.clean_head) {
      const dirtyFiles = opts.lineage.dirty_files ?? []
      issues.push({
        code: 'DIRTY_GIT_HEAD',
        detail:
          dirtyFiles.length > 0
            ? formatDirtyFilesHint(dirtyFiles)
            : 'working tree has uncommitted changes since planning',
      })
    }
  }
  if (opts.graphDigest && plan.graph_digest && opts.graphDigest !== plan.graph_digest) {
    issues.push({
      code: 'BUILD_PROOF_CHANGED',
      detail: 'AppGraph digest changed since plan was generated',
    })
  } else if (opts.buildProofDigest && plan.build_proof_digest && opts.buildProofDigest !== plan.build_proof_digest) {
    issues.push({
      code: 'BUILD_PROOF_CHANGED',
      detail: 'build-proof digest changed since plan was generated',
    })
  } else if (opts.buildProofFilesChanged) {
    issues.push({
      code: 'BUILD_PROOF_CHANGED',
      detail: 'build input files changed on disk since plan was generated',
    })
  }
  return issues
}

function resolveProjectIdForPlanCheck(projectDir: string): string {
  const configPath = resolve(projectDir, 'aisaas.config.ts')
  if (existsSync(configPath)) {
    try {
      const content = readFileSync(configPath, 'utf8')
      const idMatch = /(?:projectId|project_id|id|slug|name)\s*:\s*['"]([a-zA-Z0-9._-]+)['"]/.exec(content)
      if (idMatch?.[1]) return idMatch[1]
    } catch {
      // ignore unreadable config
    }
  }
  const profilePath = resolve(projectDir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const profile = parseYaml(readFileSync(profilePath, 'utf8'))
      if (typeof profile.project_id === 'string' && profile.project_id.trim()) {
        return profile.project_id.trim()
      }
      if (typeof profile.name === 'string' && profile.name.trim()) {
        return profile.name.trim()
      }
    } catch {
      // ignore unreadable profile
    }
  }
  return basename(resolve(projectDir)) || 'aisaas-app'
}

function assessLocalDeployPlans(
  projectDir: string,
  env: TargetEnv,
  opts: { nowMs?: number; projectId?: string | null } = {},
): Array<{
  planId: string
  plan: DeployPlan
  filePath: string
  blockers: string[]
  issues: DeployPlanIssue[]
}> {
  const plans = listDeployPlans(projectDir, env)
  if (plans.length === 0) return []
  const head = getGitHeadSha(projectDir)
  const cleanHead = head ? isGitClean(projectDir, { ignoreAisaasMetadata: true }) : false
  const lineage = head
    ? {
        commit_sha: head,
        clean_head: cleanHead,
        dirty_files: cleanHead
          ? []
          : listDirtyGitFiles(projectDir, { ignoreAisaasMetadata: true, limit: 10 }),
      }
    : null
  const savedGraph = readJsonFileSafe<{ graph_digest?: unknown }>(resolve(projectDir, '.aisaas', 'graph.json'))
  const graphDigest =
    typeof savedGraph?.graph_digest === 'string' && savedGraph.graph_digest.trim().length > 0
      ? savedGraph.graph_digest.trim()
      : null
  const effectiveProjectId =
    opts.projectId !== undefined ? opts.projectId : resolveProjectIdForPlanCheck(projectDir)
  const { proof: savedProof } = readBuildProofForEnv(projectDir, env)

  return plans.map((c) => {
    const buildProofDigest = savedProof ? savedProof.build_proof_digest : null
    const buildProofFilesChanged =
      savedProof &&
      savedProof.build_proof_digest === c.plan.build_proof_digest &&
      Array.isArray(savedProof.files)
        ? hasBuildProofFilesDrifted(projectDir, savedProof.files)
        : false
    return {
      planId: c.planId,
      plan: c.plan,
      filePath: c.filePath,
      blockers: Array.isArray(c.plan.blockers) ? c.plan.blockers.filter((b) => typeof b === 'string') : [],
      issues: assessDeployPlan(c.plan, env, {
        nowMs: opts.nowMs,
        projectId: effectiveProjectId,
        lineage,
        graphDigest,
        buildProofDigest,
        buildProofFilesChanged,
      }),
    }
  })
}

function listDeployPlans(
  projectDir: string,
  env: TargetEnv,
): Array<{ planId: string; plan: DeployPlan; filePath: string }> {
  const plansDir = resolve(projectDir, '.aisaas', 'state', 'plans')
  if (!existsSync(plansDir)) return []

  const planFileRe = new RegExp(`^plan-${env}-[a-f0-9]{10}\\.json$`)
  const candidates: Array<{
    planId: string
    plan: DeployPlan
    filePath: string
    sortTs: number
    mtimeMs: number
  }> = []

  let entries: string[]
  try {
    entries = readdirSync(plansDir)
  } catch {
    return []
  }

  for (const entry of entries) {
    if (!planFileRe.test(entry)) continue
    const filePath = resolve(plansDir, entry)
    const expectedId = entry.slice(0, -'.json'.length)
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const plan = parsed as DeployPlan
      if (plan.plan_id !== expectedId) continue
      const mtimeMs = statSync(filePath).mtimeMs
      const createdMs = Date.parse(plan.created_at)
      const sortTs = Number.isFinite(createdMs) ? createdMs : mtimeMs
      candidates.push({ planId: expectedId, plan, filePath, sortTs, mtimeMs })
    } catch {
      // Ignore malformed plan files
    }
  }

  candidates.sort((a, b) => {
    if (b.sortTs !== a.sortTs) return b.sortTs - a.sortTs
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs
    return b.planId.localeCompare(a.planId)
  })
  return candidates.map(({ planId, plan, filePath }) => ({ planId, plan, filePath }))
}

export function findLatestValidDeployPlan(
  projectDir: string,
  env: TargetEnv,
  nowOrOpts: number | { nowMs?: number; projectId?: string | null } = Date.now(),
): { planId: string; plan: DeployPlan; filePath: string } | null {
  const opts = typeof nowOrOpts === 'number' ? { nowMs: nowOrOpts } : nowOrOpts
  const assessed = assessLocalDeployPlans(projectDir, env, opts)
  const valid = assessed.find((a) => a.issues.length === 0)
  return valid ? { planId: valid.planId, plan: valid.plan, filePath: valid.filePath } : null
}

/**
 * Local, read-only answer to "would `project deploy push --plan <id>` pass its plan gates right now?".
 * Uses the same {@link assessDeployPlan} judgement as push plus the current git HEAD/cleanliness.
 * The worker bundle digest is NOT recomputed here; push re-verifies it (BUILD_PROOF_CHANGED).
 */
export function inspectDeployPlanReadiness(
  projectDir: string,
  env: TargetEnv,
  opts: { nowMs?: number; projectId?: string | null } = {},
): DeployPlanReadiness {
  const assessed = assessLocalDeployPlans(projectDir, env, opts)
  if (assessed.length === 0) {
    return {
      env,
      ready: false,
      plan_id: null,
      blockers: [],
      issues: [{ code: 'NO_DEPLOY_PLAN', detail: `no deploy plan generated for "${env}" yet` }],
    }
  }
  const valid = assessed.find((a) => a.issues.length === 0)
  if (valid) return { env, ready: true, plan_id: valid.planId, blockers: [], issues: [] }
  const newest = assessed[0]!
  return { env, ready: false, plan_id: newest.planId, blockers: newest.blockers, issues: newest.issues }
}

export function handleDeployPlan(ctx: CommandContext): CommandResult {
  const envRaw = getStringFlag(ctx.flags, 'env')
  const parsedEnv = TargetEnvSchema.safeParse(envRaw)
  if (!parsedEnv.success) {
    throw new CliExecutionError({
      code: 'MISSING_REQUIRED_ENV',
      category: 'args',
      reason: 'project deploy plan requires explicit --env <local|sandbox|production>.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const env = parsedEnv.data
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const explicitConfigOverride = getStringFlag(ctx.flags, 'config')
  const topology = resolveProfileDeployTopology(dir)
  if (!explicitConfigOverride) {
    const topologyValidationError = formatTopologyValidationError(topology)
    if (topologyValidationError) {
      return gateFailedResult(
        DEPLOY_PLAN_SPEC.id,
        {
          env,
          deploy_topology: topology.workers,
          cycles: topology.cycles,
          duplicate_names: topology.duplicate_names,
          unknown_dependencies: topology.unknown_dependencies,
        },
        `project deploy plan blocked: invalid deploy topology in .aisaas/profile.yaml (${topologyValidationError}).`,
        'DEPLOY_TOPOLOGY_INVALID',
        'Fix duplicate worker names, unknown depends_on targets, or dependency cycles in .aisaas/profile.yaml.',
      )
    }
    if (topology.missing_configs.length > 0) {
      return gateFailedResult(
        DEPLOY_PLAN_SPEC.id,
        {
          env,
          deploy_topology: topology.workers,
          missing_configs: topology.missing_configs,
        },
        `project deploy plan blocked: .aisaas/profile.yaml declares missing wrangler_config path(s): ${topology.missing_configs.join(', ')}.`,
        'DEPLOY_TOPOLOGY_CONFIG_MISSING',
        'Fix the wrangler_config paths in .aisaas/profile.yaml or pass --config <path> explicitly.',
      )
    }
  }
  const configOverride = explicitConfigOverride ?? topology.default_wrangler_config ?? undefined
  const resolvedTopologyWorkers =
    !explicitConfigOverride && topology.workers.length > 0
      ? topology.workers.map((w) => {
          const target = resolveWranglerDeploymentTarget(dir, env, w.wrangler_config)
          return {
            ...w,
            worker_name: target.workerName,
          }
        })
      : undefined

  // Run env isolation pre-check
  const envCheck = runEnvCheck(dir, env, { configPath: configOverride })
  if (!envCheck.passed) {
    return gateFailedResult(
      DEPLOY_PLAN_SPEC.id,
      { env, env_check: envCheck },
      `project deploy plan blocked: environment isolation check failed for "${env}".`,
      'DEPLOY_ENV_CHECK_FAILED',
    )
  }

  // Run SDK dual-line version policy gate (min_required hard block, recommended warning)
  const sdkPolicy = inspectProjectSdkVersions(dir)
  if (!sdkPolicy.report.passed) {
    return gateFailedResult(
      DEPLOY_PLAN_SPEC.id,
      { env, sdk_version_policy: sdkPolicy.report },
      `project deploy plan blocked: ${sdkPolicy.report.violations.join('; ')}`,
      'SDK_VERSION_BELOW_MIN_REQUIRED',
      sdkPolicy.report.recommended_action ?? 'Run `aisaaskit project upgrade --apply`.',
    )
  }

  // Fail closed if public/ static assets are stale or missing in Worker assets.directory
  const staticAssetsSync = inspectStalePublicStaticAssets(dir, env, configOverride)
  if (staticAssetsSync.stale_assets.length > 0) {
    return gateFailedResult(
      DEPLOY_PLAN_SPEC.id,
      {
        env,
        public_dir: staticAssetsSync.public_dir,
        assets_dir: staticAssetsSync.assets_dir,
        stale_assets: staticAssetsSync.stale_assets,
      },
      formatStaleStaticAssetsMessage('project deploy plan', staticAssetsSync),
      'STALE_STATIC_ASSETS',
      'Run npm run build before project deploy plan',
    )
  }

  // Scope-Aware active experiment guard (blocks frozen experiment routes; backend/infra zero-conflict passes with scope_safe: true)
  const overrideExperimentGuard = getBooleanFlag(ctx.flags, 'override-experiment-guard')
  const experimentGuard = evaluateActiveExperimentScopeGuard(dir, {
    override: overrideExperimentGuard,
  })
  if (!experimentGuard.passed) {
    return gateFailedResult(
      DEPLOY_PLAN_SPEC.id,
      {
        env,
        scope_safe: experimentGuard.scope_safe,
        experiment_scope_guard: experimentGuard,
      },
      experimentGuard.message,
      experimentGuard.code ?? 'ACTIVE_EXPERIMENT_SCOPE_CONFLICT',
      experimentGuard.hint,
    )
  }

  const lineage = getGitLineage(dir)
  if (env === 'production' && lineage.behind_origin_count !== null && lineage.behind_origin_count > 0) {
    return gateFailedResult(
      DEPLOY_PLAN_SPEC.id,
      { env, git_lineage: lineage },
      `Local branch is behind origin by ${lineage.behind_origin_count} commit(s). Pull before planning production deploy.`,
      'GIT_BEHIND_ORIGIN',
    )
  }

  const graph = compileAppGraph(dir)
  const graphRefresh = refreshStaleGraphIfNeeded(dir, graph)
  const { environments } = inspectWranglerEnvironments(dir, configOverride)
  const hasExplicitMultiEnv = environments.some(
    (e) => e.env === 'sandbox' || e.env === 'production',
  )
  const envSummary =
    environments.find((e) => e.env === env) ??
    (!hasExplicitMultiEnv ? environments.find((e) => e.env === 'local') : undefined)
  const migrations = scanMigrationsWithRemoteSync(dir, env, configOverride).filter(
    (m) => !m.applied,
  )

  const proof = generateBuildProof(
    dir,
    graph.project_id,
    env,
    lineage.commit_sha,
    lineage.clean_head,
    configOverride,
  )
  const stateDir = resolve(dir, '.aisaas', 'state')
  const plansDir = resolve(stateDir, 'plans')
  mkdirSync(plansDir, { recursive: true })

  const envProofPath = resolve(stateDir, `build-proof-${env}.json`)
  const legacyProofPath = resolve(stateDir, 'build-proof.json')
  const proofPayloadJson = JSON.stringify(proof, null, 2) + '\n'
  writeFileSync(envProofPath, proofPayloadJson, 'utf8')
  writeFileSync(legacyProofPath, proofPayloadJson, 'utf8')
  const proofPath = envProofPath

  const shortHash = createHash('sha256')
    .update(`${graph.project_id}:${env}:${lineage.commit_sha}:${proof.build_proof_digest}:${Date.now()}`)
    .digest('hex')
    .slice(0, 10)
  const planId = `plan-${env}-${shortHash}`
  const now = Date.now()
  const blockers = []
  if (!lineage.is_git_repo) blockers.push('NO_GIT_HEAD')
  else if (!lineage.clean_head) blockers.push('DIRTY_GIT_HEAD')
  if (envCheck.preview_only) blockers.push('UNRESOLVED_BINDINGS')
  if (env === 'local') blockers.push('LOCAL_ONLY')
  if (!proof.worker_bundled) blockers.push('NO_WORKER_BUNDLE')
  const hasStaticAssets =
    proof.files.some((f) => f.path.startsWith('dist/')) ||
    resolveWorkerAssetsDir(dir, env, configOverride) !== null
  if (!hasStaticAssets) blockers.push('NO_STATIC_BUILD')
  const dirtyGitHint =
    blockers.includes('DIRTY_GIT_HEAD') ? formatDirtyFilesHint(lineage.dirty_files) : undefined
  const blockerDetails: Record<string, Record<string, unknown>> = {}
  if (blockers.includes('DIRTY_GIT_HEAD')) {
    blockerDetails.DIRTY_GIT_HEAD = {
      dirty_files: lineage.dirty_files,
      hint: dirtyGitHint,
    }
  }
  const plan: DeployPlan = {
    blockers,
    ...(lineage.dirty_files.length > 0 ? { dirty_files: lineage.dirty_files } : {}),
    ...(Object.keys(blockerDetails).length > 0 ? { blocker_details: blockerDetails } : {}),
    ...(dirtyGitHint ? { hint: dirtyGitHint } : {}),
    preview_only: blockers.length > 0,
    worker_bundled: proof.worker_bundled,
    plan_id: planId,
    project_id: graph.project_id,
    env,
    worker_name: envSummary?.worker_name ?? `${graph.project_id}-${env}`,
    ...(configOverride ? { wrangler_config: configOverride } : {}),
    ...(resolvedTopologyWorkers ? { deploy_topology: resolvedTopologyWorkers } : {}),
    commit_sha: lineage.commit_sha,
    clean_head: lineage.clean_head,
    behind_origin_count: lineage.behind_origin_count,
    graph_digest: graph.graph_digest,
    build_proof_path: relative(dir, proofPath),
    build_proof_digest: proof.build_proof_digest,
    pending_migrations: migrations.map((m) => m.file),
    has_destructive_migrations: migrations.some((m) => m.destructive),
    resources: {
      d1_ids: envSummary?.d1_ids ?? [],
      r2_buckets: envSummary?.r2_buckets ?? [],
      kv_ids: envSummary?.kv_ids ?? [],
    },
    requires_approval: env === 'production',
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 30 * 60 * 1000).toISOString(),
  }

  writeFileSync(resolve(plansDir, `${planId}.json`), JSON.stringify(plan, null, 2) + '\n', 'utf8')

  const notices: string[] = []
  const envPreflightWarning = getWranglerExplicitEnvPreflightWarning(dir, env, configOverride)
  if (envPreflightWarning) {
    notices.push(envPreflightWarning)
  }
  if (graphRefresh.refreshed) {
    const detail = graphRefresh.newest_source_file
      ? `${graphRefresh.reason}: ${graphRefresh.newest_source_file}`
      : graphRefresh.reason
    notices.push(
      `Auto-refreshed stale .aisaas/graph.json (${detail}, digest ${graph.graph_digest.slice(0, 10)}).`,
    )
  }
  if (plan.preview_only) notices.push('Preview only: ' + blockers.join(', '))
  if (blockers.includes('DIRTY_GIT_HEAD')) {
    notices.push(`DIRTY_GIT_HEAD: ${dirtyGitHint ?? formatDirtyFilesHint(lineage.dirty_files)}.`)
  }
  for (const w of sdkPolicy.report.warnings) notices.push(w)
  if (experimentGuard.overridden) notices.push(experimentGuard.message)

  return okResult(
    DEPLOY_PLAN_SPEC.id,
    {
      ...plan,
      scope_safe: experimentGuard.scope_safe,
      experiment_scope_guard: experimentGuard,
      graph_refreshed: graphRefresh.refreshed,
      graph_refresh_reason: graphRefresh.reason,
      sdk_version_status: sdkPolicy.report.status,
    },
    {
      verdict: plan.preview_only ? 'inconclusive' : 'passed',
      notices,
    },
  )
}
