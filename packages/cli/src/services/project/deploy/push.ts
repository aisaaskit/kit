import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { posix, relative, resolve } from 'node:path'
import { EXIT_CODES, ReleaseRecordSchema, type ReleaseRecord } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { CliExecutionError, gateFailedResult, okResult, type CommandResult } from '../../../core/envelope.js'
import { checkGitBehindOriginDefaultBranch } from '../../../core/git.js'
import { resolveAllWranglerConfigPaths } from '../../../core/project-paths.js'
import type { CommandContext } from '../../../core/registry.js'
import { runEnvCheck } from '../env/index.js'
import { compileAppGraph, pushAppGraphToDashboard } from '../graph.js'
import { inspectProjectSdkVersions, tryReportProjectSdkHeartbeat } from '../version-policy.js'
import {
  SHIP_OPERATION_ID_RE,
  type DeployPlan,
  type DeployTopologyWorker,
  type WorkerDeployStatus,
} from './types.js'
import { DEPLOY_PUSH_SPEC } from './specs.js'
import { auditIndexNowKeyPinned } from '../distill-gates.js'
import { evaluateActiveExperimentScopeGuard } from './experiment-guard.js'
import {
  collectDefaultDeploySecrets,
  formatDirtyFilesHint,
  formatTopologyValidationError,
  getGitLineage,
  loadLocalReleases,
  readConfiguredProjectMeta,
  readJsonFileSafe,
  redactShipText,
  resolveProfileDeployTopology,
  sanitizeUrlForState,
  shipProviderMessage,
  validateControlledHost2pcProductionContext,
  validateProductionApprovalToken,
  type ProfileDeployTopologyResolution,
} from './shared.js'
import {
  acquireProductionDeployCloudLock,
  releaseProductionDeployCloudLock,
  tryRecordReleaseToDashboard,
} from './console.js'
import {
  executeWranglerDeploy,
  readWranglerCustomDomainUrl,
  resolveWranglerDeploymentTarget,
} from './wrangler.js'
import {
  formatStaleStaticAssetsMessage,
  generateBuildProof,
  inspectStalePublicStaticAssets,
} from './proof.js'
import { assessDeployPlan, findLatestValidDeployPlan } from './plan.js'
import { reconcileVerifiedDeployedUrl, runDeployVerification } from './verify.js'
import {
  markReleaseReadbackVerified,
  persistProjectEvidenceReceipt,
  type EvidenceVerificationScope,
} from '../evidence-receipt.js'

export function resolveEffectivePushTopology(
  plan: Pick<DeployPlan, 'wrangler_config' | 'deploy_topology'>,
  profileTopology: ProfileDeployTopologyResolution,
  explicitPushConfig?: string,
): {
  effectiveTopology: DeployTopologyWorker[]
  usedProfileFallback: boolean
  pushConfigOverride: string | undefined
} {
  const cleanExplicit = explicitPushConfig?.trim() || undefined
  const cleanPlanConfig = plan.wrangler_config?.trim() || undefined
  const planHasTopology = Array.isArray(plan.deploy_topology) && plan.deploy_topology.length > 0
  // Single-worker plan (`plan.wrangler_config` set and `plan.deploy_topology` empty/omitted)
  // MUST NOT fall back to multi-worker `profileTopology.workers`.
  const planIsSingleWorker = Boolean(cleanPlanConfig) && !planHasTopology

  if (cleanExplicit) {
    return {
      effectiveTopology: [],
      usedProfileFallback: false,
      pushConfigOverride: cleanExplicit,
    }
  }
  if (planHasTopology) {
    const effectiveTopology = plan.deploy_topology!
    return {
      effectiveTopology,
      usedProfileFallback: false,
      pushConfigOverride: cleanPlanConfig ?? effectiveTopology[0]?.wrangler_config ?? undefined,
    }
  }
  if (planIsSingleWorker) {
    return {
      effectiveTopology: [],
      usedProfileFallback: false,
      pushConfigOverride: cleanPlanConfig,
    }
  }
  const effectiveTopology = profileTopology.workers
  return {
    effectiveTopology,
    usedProfileFallback:
      effectiveTopology.length > 0 || Boolean(profileTopology.default_wrangler_config),
    pushConfigOverride:
      effectiveTopology[0]?.wrangler_config ?? profileTopology.default_wrangler_config ?? undefined,
  }
}

export async function handleDeployPush(ctx: CommandContext): Promise<CommandResult> {
  const env = ctx.env
  if (!env) {
    throw new CliExecutionError({
      code: 'MISSING_REQUIRED_ENV',
      category: 'args',
      reason: 'project deploy push requires explicit --env <local|sandbox|production>.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const rawPlanId = getStringFlag(ctx.flags, 'plan')
  if (!rawPlanId) {
    const latestValid = findLatestValidDeployPlan(dir, env)
    const hint = latestValid
      ? `Latest valid plan for ${env}: ${latestValid.planId}. Run \`aisaaskit project deploy push --env ${env} --plan ${latestValid.planId} --json\` (or \`--plan latest\`), or generate a fresh plan via \`aisaaskit project deploy plan --env ${env} --json\`.`
      : `Run \`aisaaskit project deploy plan --env ${env} --json\` first to generate a plan_id.`
    throw new CliExecutionError({
      code: 'MISSING_DEPLOY_PLAN',
      category: 'args',
      reason: 'project deploy push requires a valid --plan <plan_id>. Passing --yes cannot bypass deployment planning.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint,
    })
  }

  let planId = rawPlanId.trim()
  let resolvedFromLatest = false
  if (planId.toLowerCase() === 'latest') {
    const latestValid = findLatestValidDeployPlan(dir, env)
    if (!latestValid) {
      throw new CliExecutionError({
        code: 'NO_VALID_DEPLOY_PLAN',
        category: 'authorization',
        reason: `No valid, non-expired, non-preview deploy plan found for "${env}". --yes cannot authorize deployment without a valid plan.`,
        exitCode: EXIT_CODES.FORBIDDEN,
        hint: `Run \`aisaaskit project deploy plan --env ${env} --json\` first.`,
      })
    }
    planId = latestValid.planId
    resolvedFromLatest = true
  }

  const planFile = resolve(dir, '.aisaas', 'state', 'plans', `${planId}.json`)
  if (!/^plan-(local|sandbox|production)-[a-f0-9]{10}$/.test(planId) || !existsSync(planFile)) {
    throw new CliExecutionError({
      code: 'INVALID_DEPLOY_PLAN',
      category: 'authorization',
      reason: `Deploy plan "${planId}" was not found. --yes cannot authorize deployment without a valid plan.`,
      exitCode: EXIT_CODES.FORBIDDEN,
      hint: `Generate a valid plan via \`aisaaskit project deploy plan --env ${env} --json\`.`,
    })
  }

  const plan = readJsonFileSafe<DeployPlan>(planFile)
  if (!plan || typeof plan !== 'object') {
    throw new CliExecutionError({
      code: 'INVALID_DEPLOY_PLAN',
      category: 'authorization',
      reason: `Deploy plan "${planId}" is corrupted or unreadable JSON.`,
      exitCode: EXIT_CODES.FORBIDDEN,
      hint: `Generate a fresh plan via \`aisaaskit project deploy plan --env ${env} --json\`.`,
    })
  }
  const planIssueCodes = new Set(assessDeployPlan(plan, env).map((i) => i.code))
  if (planIssueCodes.has('PLAN_ENV_MISMATCH')) {
    throw new CliExecutionError({
      code: 'PLAN_ENV_MISMATCH',
      category: 'gate',
      reason: `Plan "${planId}" targets env "${plan.env}", but project deploy push requested "${env}".`,
      exitCode: EXIT_CODES.GATE_FAILED,
    })
  }

  if (planIssueCodes.has('PLAN_EXPIRED')) {
    throw new CliExecutionError({
      code: 'PLAN_EXPIRED',
      category: 'gate',
      reason: `Deploy plan "${planId}" expired at ${plan.expires_at}. Generate a fresh plan.`,
      exitCode: EXIT_CODES.GATE_FAILED,
    })
  }

  const explicitPushConfig = getStringFlag(ctx.flags, 'config')
  const profileTopology = resolveProfileDeployTopology(dir)
  const { effectiveTopology, usedProfileFallback, pushConfigOverride } =
    resolveEffectivePushTopology(plan, profileTopology, explicitPushConfig)

  if (usedProfileFallback) {
    const topologyValidationError = formatTopologyValidationError(profileTopology)
    if (topologyValidationError) {
      return gateFailedResult(
        DEPLOY_PUSH_SPEC.id,
        {
          plan_id: planId,
          env,
          deploy_topology: profileTopology.workers,
          cycles: profileTopology.cycles,
          duplicate_names: profileTopology.duplicate_names,
          unknown_dependencies: profileTopology.unknown_dependencies,
        },
        `project deploy push blocked: invalid deploy topology in .aisaas/profile.yaml (${topologyValidationError}).`,
        'DEPLOY_TOPOLOGY_INVALID',
        'Fix duplicate worker names, unknown depends_on targets, or dependency cycles in .aisaas/profile.yaml.',
      )
    }
    if (profileTopology.missing_configs.length > 0) {
      return gateFailedResult(
        DEPLOY_PUSH_SPEC.id,
        {
          plan_id: planId,
          env,
          deploy_topology: profileTopology.workers,
          missing_configs: profileTopology.missing_configs,
        },
        `project deploy push blocked: .aisaas/profile.yaml declares missing wrangler_config path(s): ${profileTopology.missing_configs.join(', ')}.`,
        'DEPLOY_TOPOLOGY_CONFIG_MISSING',
        'Fix the wrangler_config paths in .aisaas/profile.yaml or pass --config <path> explicitly.',
      )
    }
  }
  // Re-verify env isolation
  const envCheck = runEnvCheck(dir, env, { configPath: pushConfigOverride })
  if (!envCheck.passed) {
    return gateFailedResult(
      DEPLOY_PUSH_SPEC.id,
      { plan_id: planId, env_check: envCheck },
      'project deploy push blocked: environment isolation check failed.',
      'DEPLOY_ENV_CHECK_FAILED',
    )
  }

  // Re-verify SDK dual-line version policy (hard block on min_required / blocked_versions)
  const sdkPolicy = inspectProjectSdkVersions(dir)
  if (!sdkPolicy.report.passed) {
    return gateFailedResult(
      DEPLOY_PUSH_SPEC.id,
      { plan_id: planId, sdk_version_policy: sdkPolicy.report },
      `project deploy push blocked: ${sdkPolicy.report.violations.join('; ')}`,
      'SDK_VERSION_BELOW_MIN_REQUIRED',
      sdkPolicy.report.recommended_action ?? 'Run `aisaaskit project upgrade --apply`.',
    )
  }

  // Re-verify static asset sync between public/ and Worker assets.directory
  const staticAssetsSync = inspectStalePublicStaticAssets(dir, env, pushConfigOverride)
  if (staticAssetsSync.stale_assets.length > 0) {
    return gateFailedResult(
      DEPLOY_PUSH_SPEC.id,
      {
        plan_id: planId,
        env,
        public_dir: staticAssetsSync.public_dir,
        assets_dir: staticAssetsSync.assets_dir,
        stale_assets: staticAssetsSync.stale_assets,
      },
      formatStaleStaticAssetsMessage('project deploy push', staticAssetsSync),
      'STALE_STATIC_ASSETS',
      'Run npm run build before project deploy plan',
    )
  }

  // Re-verify pinned IndexNow key immutability unless --allow-indexnow-key-rotation is passed
  const allowIndexNowRotation = getBooleanFlag(ctx.flags, 'allow-indexnow-key-rotation')
  const indexNowPin = auditIndexNowKeyPinned(dir, { allowRotation: allowIndexNowRotation })
  if (!indexNowPin.passed) {
    return gateFailedResult(
      DEPLOY_PUSH_SPEC.id,
      {
        plan_id: planId,
        env,
        indexnow_key_pin: indexNowPin,
      },
      indexNowPin.message,
      indexNowPin.code ?? 'INDEXNOW_KEY_DRIFT',
      indexNowPin.hint,
    )
  }

  // Re-verify Scope-Aware active experiment guard unless --override-experiment-guard is passed
  const overrideExperimentGuard = getBooleanFlag(ctx.flags, 'override-experiment-guard')
  const experimentGuard = evaluateActiveExperimentScopeGuard(dir, {
    override: overrideExperimentGuard,
  })
  if (!experimentGuard.passed) {
    return gateFailedResult(
      DEPLOY_PUSH_SPEC.id,
      {
        plan_id: planId,
        env,
        scope_safe: experimentGuard.scope_safe,
        experiment_scope_guard: experimentGuard,
      },
      experimentGuard.message,
      experimentGuard.code ?? 'ACTIVE_EXPERIMENT_SCOPE_CONFLICT',
      experimentGuard.hint,
    )
  }

  // Block destructive pending migrations
  if (plan.has_destructive_migrations) {
    throw new CliExecutionError({
      code: 'DESTRUCTIVE_MIGRATION_IN_PLAN',
      category: 'authorization',
      reason: 'Plan contains destructive database migrations which cannot be auto-deployed.',
      exitCode: EXIT_CODES.AWAITING_AUTH,
    })
  }

  // Production authorization enforcement: `--yes` ONLY skips prompts, NEVER grants auth!
  // For explicitly authorized A3 non-protected sites executed inside the Patrol Daemon's
  // controlled Host 2PC runner holding an active Console deploy lock and valid HMAC host signature,
  // accept the verified controlled Host 2PC context when no manual approval token was supplied.
  const approvalToken =
    getStringFlag(ctx.flags, 'approval-token') ?? process.env.AISAAS_DEPLOY_APPROVAL_TOKEN
  let host2pcApprovalContext: {
    autonomy: 'A3'
    projectId: string
    ticketId: string
    leaseId: string
    lockKey: string
    fencingToken: number
  } | null = null
  if (env === 'production' && !ctx.dryRun) {
    const approvalCheck = validateProductionApprovalToken(approvalToken)
    if (!approvalCheck.ok) {
      if (approvalCheck.reason === 'missing') {
        const controlledCheck = validateControlledHost2pcProductionContext(process.env, {
          env,
          projectId: plan.project_id,
        })
        if (controlledCheck.ok) {
          host2pcApprovalContext = {
            autonomy: controlledCheck.autonomy,
            projectId: controlledCheck.projectId,
            ticketId: controlledCheck.ticketId,
            leaseId: controlledCheck.leaseId,
            lockKey: controlledCheck.lockKey,
            fencingToken: controlledCheck.fencingToken,
          }
        } else {
          throw new CliExecutionError({
            code: 'PRODUCTION_APPROVAL_REQUIRED',
            category: 'authorization',
            reason:
              'Production deployment requires explicit auditable approval (--approval-token or AISAAS_DEPLOY_APPROVAL_TOKEN). Flag --yes alone does not grant production authorization.',
            exitCode: EXIT_CODES.AWAITING_AUTH,
            hint: 'Use --dry-run to verify the plan or supply a valid approval token.',
            data: {
              plan_id: planId,
              env,
              yes_flag_passed: ctx.yes,
              requires_approval: true,
            },
          })
        }
      } else {
        throw new CliExecutionError({
          code:
            approvalCheck.reason === 'forged_prefix'
              ? 'UNAUTHORIZED_APPROVAL_TOKEN'
              : 'INVALID_APPROVAL_TOKEN',
          category: 'authorization',
          reason: approvalCheck.detail,
          exitCode:
            approvalCheck.reason === 'forged_prefix'
              ? EXIT_CODES.FORBIDDEN
              : EXIT_CODES.AWAITING_AUTH,
          hint: 'Supply a valid human/Console-issued production approval token (at least 8 characters, never self-signed).',
          data: {
            plan_id: planId,
            env,
            rejection_reason: approvalCheck.reason,
            requires_approval: true,
          },
        })
      }
    }
  }

  const lineage = getGitLineage(dir)
  const allowBehind = getBooleanFlag(ctx.flags, 'allow-behind')
  let behindOriginNotice: string | null = null
  if (env === 'production' && !allowBehind && lineage.is_git_repo) {
    const behindCheck = checkGitBehindOriginDefaultBranch(dir, { fetch: true })
    if (behindCheck.checked && behindCheck.behindCount !== null && behindCheck.behindCount > 0) {
      return gateFailedResult(
        DEPLOY_PUSH_SPEC.id,
        {
          plan_id: planId,
          env,
          head_commit: lineage.commit_sha,
          target_ref: behindCheck.targetRef,
          behind_origin_count: behindCheck.behindCount,
          fetched: behindCheck.fetched,
        },
        `project deploy push blocked: local HEAD (${lineage.commit_sha.slice(0, 7)}) is behind ${behindCheck.targetRef} by ${behindCheck.behindCount} commit(s). Pull/rebase onto ${behindCheck.targetRef} before deploying production (or pass --allow-behind to override).`,
        'GIT_BEHIND_ORIGIN',
        `Run \`git fetch origin && git pull --rebase\` then re-run \`aisaaskit project deploy plan --env production && aisaaskit project deploy push --env production --plan latest\`.`,
      )
    }
    if (!behindCheck.fetched && behindCheck.targetRef) {
      behindOriginNotice = `Warning: lightweight \`git fetch origin\` did not succeed; compared HEAD against cached ${behindCheck.targetRef}.`
    }
  }
  const graph = compileAppGraph(dir)
  const projectIssues = assessDeployPlan(plan, env, { projectId: graph.project_id })
  if (projectIssues.some((i) => i.code === 'PLAN_PROJECT_MISMATCH')) {
    return gateFailedResult(
      DEPLOY_PUSH_SPEC.id,
      { plan_id: planId, plan_project_id: plan.project_id, project_id: graph.project_id },
      `Deploy plan "${planId}" targets project "${plan.project_id}", but current project is "${graph.project_id}".`,
      'PLAN_PROJECT_MISMATCH',
    )
  }
  const proof = generateBuildProof(
    dir,
    graph.project_id,
    env,
    lineage.commit_sha,
    lineage.clean_head,
    pushConfigOverride,
  )
  if (
    proof.build_proof_digest !== plan.build_proof_digest ||
    graph.graph_digest !== plan.graph_digest ||
    plan.plan_id !== planId ||
    lineage.commit_sha !== plan.commit_sha
  ) {
    return gateFailedResult(
      DEPLOY_PUSH_SPEC.id,
      { plan_id: planId },
      'Deployment inputs changed. Generate a fresh plan.',
      'BUILD_PROOF_CHANGED',
    )
  }
  const previewBlockers: string[] = []
  const effectiveDirtyFiles = !lineage.clean_head
    ? lineage.dirty_files.length > 0
      ? lineage.dirty_files
      : (plan.dirty_files ?? [])
    : []
  const dirtyGitHint = !lineage.clean_head
    ? formatDirtyFilesHint(effectiveDirtyFiles)
    : undefined
  if (env === 'local') {
    previewBlockers.push('Target env is "local" (local plans are preview-only)')
  }
  if (!lineage.clean_head) {
    previewBlockers.push(
      effectiveDirtyFiles.length > 0
        ? `Git working tree has uncommitted changes in: ${effectiveDirtyFiles.join(', ')} (commit or stash before planning)`
        : 'Git working tree has uncommitted changes (commit or stash before planning)',
    )
  }
  if (!proof.worker_bundled) {
    previewBlockers.push('Worker bundle missing or unbuilt (run build before planning)')
  }
  if (envCheck.preview_only) {
    const envCheckDetails = envCheck.findings
      .filter((f) => f.severity === 'error' || f.code === 'UNRESOLVED_BINDINGS')
      .map((f) => `${f.code}: ${f.message}`)
    previewBlockers.push(
      envCheckDetails.length > 0
        ? `Environment isolation check marked preview_only (${envCheckDetails.join('; ')})`
        : 'Environment isolation check marked preview_only',
    )
  }
  if (planIssueCodes.has('PLAN_PREVIEW_ONLY')) {
    const rawPlanReasons = [
      ...(Array.isArray(plan.blockers) ? plan.blockers : []),
      ...(Array.isArray((plan as DeployPlan & { reasons?: unknown }).reasons)
        ? ((plan as DeployPlan & { reasons?: unknown[] }).reasons ?? []).filter(
            (r): r is string => typeof r === 'string',
          )
        : []),
    ]
      .map((s) => s.trim())
      .filter((s, idx, arr) => s.length > 0 && arr.indexOf(s) === idx)
    previewBlockers.push(
      rawPlanReasons.length > 0
        ? `Deploy plan was generated in preview_only mode (${rawPlanReasons.join(', ')})`
        : 'Deploy plan was generated in preview_only mode',
    )
  }

  const previewOnly = previewBlockers.length > 0
  const planResolveNotices = [
    ...(resolvedFromLatest ? [`Resolved --plan latest to ${planId}.`] : []),
    ...(behindOriginNotice ? [behindOriginNotice] : []),
    ...(indexNowPin.overridden ? [indexNowPin.message] : []),
    ...(experimentGuard.overridden ? [experimentGuard.message] : []),
  ]
  const pushBlockerDetails: Record<string, Record<string, unknown>> = {
    ...(plan.blocker_details ?? {}),
    ...(!lineage.clean_head
      ? {
          DIRTY_GIT_HEAD: {
            dirty_files: effectiveDirtyFiles,
            hint: dirtyGitHint,
          },
        }
      : {}),
  }
  const result = {
    plan_id: planId,
    ...(resolvedFromLatest ? { resolved_from_plan_alias: 'latest' as const } : {}),
    env,
    worker_name: plan.worker_name,
    ...(pushConfigOverride ? { wrangler_config: pushConfigOverride } : {}),
    ...(effectiveTopology.length > 0 ? { deploy_topology: effectiveTopology } : {}),
    scope_safe: experimentGuard.scope_safe,
    experiment_scope_guard: experimentGuard,
    preview_only: previewOnly,
    ...(previewBlockers.length > 0 ? { preview_blockers: previewBlockers } : {}),
    ...(effectiveDirtyFiles.length > 0 ? { dirty_files: effectiveDirtyFiles } : {}),
    ...(Object.keys(pushBlockerDetails).length > 0 ? { blocker_details: pushBlockerDetails } : {}),
    dry_run: ctx.dryRun,
    deployed: false,
    remote_applied: false,
    release_id: null,
    version_id: null,
    provider_version_id: null,
    deployed_url: null,
  }
  if (ctx.dryRun)
    return okResult(DEPLOY_PUSH_SPEC.id, result, {
      verdict: previewOnly ? 'inconclusive' : 'passed',
      notices: planResolveNotices,
    })
  if (previewOnly)
    return gateFailedResult(
      DEPLOY_PUSH_SPEC.id,
      { ...result, preview_blockers: previewBlockers },
      `Preview plans cannot be released (${previewBlockers.join('; ')}). Resolve blockers and re-plan.`,
      'PLAN_PREVIEW_ONLY',
      dirtyGitHint,
    )
  const consoleEnvRaw = (
    getStringFlag(ctx.flags, 'console-env') ??
    getStringFlag(ctx.flags, 'console_env')
  )?.trim()
  const consoleEnv: 'sandbox' | 'production' | undefined =
    consoleEnvRaw === 'sandbox' || consoleEnvRaw === 'production' ? consoleEnvRaw : undefined

  const isSimulated =
    getBooleanFlag(ctx.flags, 'simulate') ||
    process.env.AISAAS_DEPLOY_SIMULATE === '1' ||
    (process.env.VITEST === 'true' && process.env.AISAAS_DEPLOY_FORCE_EXEC !== '1')

  // When Host 2PC environment variables are used to authorize a production push without a manual
  // approval token, ALWAYS verify the cloud lock lease against Console before even simulated push.
  if (isSimulated) {
    if (host2pcApprovalContext) {
      const verifiedHostLock = await acquireProductionDeployCloudLock({
        projectId: plan.project_id,
        env,
        planId,
        commitSha: plan.commit_sha,
        dir,
        flags: ctx.flags,
        ...(consoleEnv ? { consoleEnv } : {}),
      })
      if (verifiedHostLock.notice) {
        planResolveNotices.push(verifiedHostLock.notice)
      }
    }
    return okResult(
      DEPLOY_PUSH_SPEC.id,
      { ...result, simulated: true, remote_applied: false },
      { verdict: 'inconclusive', notices: planResolveNotices },
    )
  }

  const deployCloudLockRes = await acquireProductionDeployCloudLock({
    projectId: plan.project_id,
    env,
    planId,
    commitSha: plan.commit_sha,
    dir,
    flags: ctx.flags,
    ...(consoleEnv ? { consoleEnv } : {}),
  })
  const acquiredDeployLock = deployCloudLockRes.lock
  if (deployCloudLockRes.notice) {
    planResolveNotices.push(deployCloudLockRes.notice)
  }

  try {
    const configOverride = pushConfigOverride
    const deployAllWorkers =
      getBooleanFlag(ctx.flags, 'all-workers') || (!explicitPushConfig && effectiveTopology.length > 1)
    const operationIdRaw = getStringFlag(ctx.flags, 'operation-id')?.trim()
    const deploymentMessage =
      operationIdRaw && SHIP_OPERATION_ID_RE.test(operationIdRaw)
        ? shipProviderMessage(operationIdRaw)
        : undefined
    const primaryTarget = resolveWranglerDeploymentTarget(dir, env, configOverride)
    const orderedTopologyConfigs: Array<{ name?: string; relative: string }> =
      !explicitPushConfig && effectiveTopology.length > 0
        ? effectiveTopology.map((w) => ({ name: w.name, relative: w.wrangler_config }))
        : deployAllWorkers && !explicitPushConfig
          ? resolveAllWranglerConfigPaths(dir).map((c) => ({ relative: c.relative }))
          : []
    const execResult = await executeWranglerDeploy(dir, env, configOverride, deploymentMessage)
    if (!execResult.versionId) {
      throw new CliExecutionError({
        code: 'WRANGLER_RECEIPT_MISSING',
        category: 'remote',
        reason: 'Wrangler returned no Version ID. Check the provider before retrying. No release recorded.',
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable: false,
      })
    }
    const rawPrimaryUrl =
      execResult.deployedUrl ??
      sanitizeUrlForState(getStringFlag(ctx.flags, 'site-url')) ??
      readConfiguredProjectMeta(dir, env).domain ??
      readWranglerCustomDomainUrl(primaryTarget.configPath, env) ??
      undefined
    const sanitizedPrimaryUrl = sanitizeUrlForState(rawPrimaryUrl) ?? undefined
    const primaryConfigRel = configOverride?.trim()
      ? relative(dir, resolve(dir, configOverride.trim())).split('\\').join(posix.sep)
      : orderedTopologyConfigs[0]?.relative ??
        (primaryTarget.configPath
          ? relative(dir, primaryTarget.configPath).split('\\').join(posix.sep)
          : 'wrangler.jsonc')
    const workerStatuses: WorkerDeployStatus[] = [
      {
        ...(orderedTopologyConfigs[0]?.name ? { name: orderedTopologyConfigs[0].name } : {}),
        role: 'primary',
        wrangler_config: primaryConfigRel,
        worker_name: primaryTarget.workerName ?? plan.worker_name,
        status: 'deployed',
        version_id: execResult.versionId,
        deployed_url: sanitizedPrimaryUrl ?? null,
      },
    ]
    const secondaryDeployments: Array<{
      name?: string
      wrangler_config: string
      worker_name: string | null
      version_id: string | null
      deployed_url: string | null
      command: string
    }> = []
    if (deployAllWorkers && !explicitPushConfig && orderedTopologyConfigs.length > 1) {
      const secondaryConfigs = orderedTopologyConfigs.filter((c) => c.relative !== primaryConfigRel)
      const pushSecrets = collectDefaultDeploySecrets()
      for (let idx = 0; idx < secondaryConfigs.length; idx++) {
        const sec = secondaryConfigs[idx]!
        const secTarget = resolveWranglerDeploymentTarget(dir, env, sec.relative)
        try {
          const secExec = await executeWranglerDeploy(dir, env, sec.relative, deploymentMessage)
          if (!secExec.versionId) {
            throw new CliExecutionError({
              code: 'WRANGLER_RECEIPT_MISSING',
              category: 'remote',
              reason: `Secondary worker "${secTarget.workerName ?? sec.relative}" returned no Version ID.`,
              exitCode: EXIT_CODES.EXECUTION_FAILED,
              retryable: false,
            })
          }
          const secCleanUrl = sanitizeUrlForState(secExec.deployedUrl)
          secondaryDeployments.push({
            ...(sec.name ? { name: sec.name } : {}),
            wrangler_config: sec.relative,
            worker_name: secTarget.workerName,
            version_id: secExec.versionId,
            deployed_url: secCleanUrl,
            command: secExec.command,
          })
          workerStatuses.push({
            ...(sec.name ? { name: sec.name } : {}),
            role: 'secondary',
            wrangler_config: sec.relative,
            worker_name: secTarget.workerName,
            status: 'deployed',
            version_id: secExec.versionId,
            deployed_url: secCleanUrl,
          })
        } catch (secErr) {
          const errCode = secErr instanceof CliExecutionError ? secErr.code : 'WRANGLER_DEPLOY_FAILED'
          const errReason = redactShipText(
            secErr instanceof CliExecutionError
              ? secErr.reason
              : secErr instanceof Error
                ? secErr.message
                : String(secErr),
            pushSecrets,
          )
          workerStatuses.push({
            ...(sec.name ? { name: sec.name } : {}),
            role: 'secondary',
            wrangler_config: sec.relative,
            worker_name: secTarget.workerName,
            status: 'failed',
            version_id: null,
            deployed_url: null,
            error_code: errCode,
            error_reason: errReason,
          })
          for (const rem of secondaryConfigs.slice(idx + 1)) {
            const remTarget = resolveWranglerDeploymentTarget(dir, env, rem.relative)
            workerStatuses.push({
              ...(rem.name ? { name: rem.name } : {}),
              role: 'secondary',
              wrangler_config: rem.relative,
              worker_name: remTarget.workerName,
              status: 'pending',
              version_id: null,
              deployed_url: null,
            })
          }
          const succeededWorkers = workerStatuses
            .filter((w) => w.status === 'deployed')
            .map((w) => `${w.worker_name ?? w.wrangler_config} (${w.wrangler_config})`)
          const failedWorkers = workerStatuses
            .filter((w) => w.status === 'failed')
            .map((w) => `${w.worker_name ?? w.wrangler_config} (${w.wrangler_config})`)
          const pendingWorkers = workerStatuses
            .filter((w) => w.status === 'pending')
            .map((w) => `${w.worker_name ?? w.wrangler_config} (${w.wrangler_config})`)
          throw new CliExecutionError({
            code: 'DEPLOY_PARTIAL_ALL_WORKERS',
            category: 'remote',
            reason: `Partial --all-workers deploy: primary deployed [${succeededWorkers.join(', ')}], but secondary failed [${failedWorkers.join(', ')}]${pendingWorkers.length > 0 ? ` (pending: ${pendingWorkers.join(', ')})` : ''}: ${errReason}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            retryable: false,
            hint: `Do not re-submit primary automatically; inspect and deploy failed secondary worker(s) directly with \`--config <wrangler-config>\`.`,
            data: {
              env,
              plan_id: planId,
              deployed: false,
              partial: true,
              primary_deployed: true,
              remote_applied: true,
              release_id: null,
              version_id: execResult.versionId,
              provider_version_id: execResult.versionId,
              deployed_url: sanitizedPrimaryUrl ?? null,
              primary_worker: workerStatuses[0],
              secondary_deployments: secondaryDeployments,
              workers: workerStatuses,
              succeeded_workers: succeededWorkers,
              failed_workers: failedWorkers,
              pending_workers: pendingWorkers,
              retried_without_api_token: execResult.retriedWithoutApiToken,
            },
          })
        }
      }
    }
    const providerVersionId = execResult.versionId
    const executedCommand = execResult.command
    const deployedUrl = sanitizedPrimaryUrl
    const releaseId = `rel-${env}-${createHash('sha256')
      .update(`${planId}:${providerVersionId}:${Date.now()}`)
      .digest('hex')
      .slice(0, 8)}`
    const release: ReleaseRecord = ReleaseRecordSchema.parse({
      release_id: releaseId,
      project_id: plan.project_id,
      env,
      commit_sha: plan.commit_sha.length >= 7 ? plan.commit_sha : '0000000',
      artifact_digest: plan.build_proof_digest,
      provider_version_id: providerVersionId,
      ...(deployedUrl ? { deployed_url: deployedUrl } : {}),
      build_proof_digest: plan.build_proof_digest,
      deployed_at: new Date().toISOString(),
    })

    if (!ctx.dryRun) {
      const releasesFile = resolve(dir, '.aisaas', 'state', 'releases.json')
      mkdirSync(resolve(dir, '.aisaas', 'state'), { recursive: true })
      const existing = loadLocalReleases(dir)
      existing.push(release)
      writeFileSync(releasesFile, JSON.stringify(existing, null, 2) + '\n', 'utf8')
    }

    // Best-effort auto-push latest AppGraph to Dashboard after successful deployment
    const pushNotices: string[] = [...planResolveNotices]
    if (execResult.retriedWithoutApiToken) {
      pushNotices.push(
        'Automatically retried `wrangler deploy` without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
      )
    }
    if (execResult.retriedTransientNetwork) {
      pushNotices.push(
        'Automatically retried `wrangler deploy` after a transient network error and succeeded.',
      )
    }
    let graphPush: { pushed: boolean; graph_id?: string; error?: string } = { pushed: false }
    try {
      const res = await pushAppGraphToDashboard(graph, env, {
        projectDir: dir,
        ...(consoleEnv ? { consoleEnv } : {}),
      })
      graphPush = {
        pushed: res.ok,
        ...(res.graph_id ? { graph_id: res.graph_id } : {}),
        ...(res.error ? { error: res.error } : {}),
      }
      if (!res.ok) {
        pushNotices.push(`AppGraph auto-push skipped/failed (${res.error ?? `HTTP ${res.status}`}). Run \`aisaaskit project graph push --env ${env}\` manually.`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      graphPush = { pushed: false, error: msg }
      pushNotices.push(`AppGraph auto-push failed (${msg}).`)
    }

    // Best-effort release record to Dashboard
    if (!ctx.dryRun) {
      await tryRecordReleaseToDashboard({
        dir,
        release,
        env,
        ...(consoleEnv ? { consoleEnv } : {}),
      })
    }

    // Best-effort non-blocking SDK version heartbeat after successful deployment
    await tryReportProjectSdkHeartbeat({
      dir,
      projectId: plan.project_id,
      env,
      source: 'deploy',
      dryRun: ctx.dryRun,
    })

    const simulated = false
    const pushPayload = {
      dry_run: ctx.dryRun,
      simulated,
      deployed: true,
      primary_deployed: true,
      remote_applied: !simulated,
      executed_command: executedCommand,
      retried_without_api_token: execResult.retriedWithoutApiToken,
      plan_id: planId,
      ...(resolvedFromLatest ? { resolved_from_plan_alias: 'latest' as const } : {}),
      env,
      worker_name: plan.worker_name,
      release_id: release.release_id,
      version_id: release.provider_version_id ?? null,
      provider_version_id: release.provider_version_id ?? null,
      deployed_url: deployedUrl ?? null,
      release,
      ...(secondaryDeployments.length > 0 ? { secondary_deployments: secondaryDeployments } : {}),
      ...(deployAllWorkers && workerStatuses.length > 1 ? { workers: workerStatuses } : {}),
      ...(host2pcApprovalContext
        ? {
            approval_source: 'host_2pc_controlled_daemon' as const,
            host_2pc_approval: {
              autonomy: host2pcApprovalContext.autonomy,
              project_id: host2pcApprovalContext.projectId,
              ticket_id: host2pcApprovalContext.ticketId,
              lock_key: host2pcApprovalContext.lockKey,
              fencing_token: host2pcApprovalContext.fencingToken,
            },
          }
        : {}),
      graph_push: graphPush,
    }

    if (getBooleanFlag(ctx.flags, 'verify')) {
      const verification = await runDeployVerification({
        dir,
        env,
        appId: getStringFlag(ctx.flags, 'project') ?? plan.project_id,
        siteUrl: sanitizeUrlForState(getStringFlag(ctx.flags, 'site-url')) ?? deployedUrl,
        configOverride,
      })
      const { deployed_url: verifiedDeployedUrl, release: reconciledRelease } =
        reconcileVerifiedDeployedUrl(deployedUrl, release, verification.payload)
      pushNotices.push(...verification.notices)
      const verifiedAt = new Date().toISOString()
      const verificationScope: EvidenceVerificationScope =
        env === 'production'
          ? 'production_readback'
          : env === 'sandbox'
            ? 'sandbox_deployed'
            : 'local_miniflare'
      persistProjectEvidenceReceipt({
        dir,
        fileName: `deploy-verify-${env}.json`,
        dryRun: ctx.dryRun,
        receipt: {
          ok: verification.payload.verified,
          status: verification.payload.verified ? 'completed' : 'failed',
          verdict: verification.payload.verified ? 'passed' : 'failed',
          can_proceed: verification.payload.verified,
          project_id: reconciledRelease.project_id,
          env,
          release_id: reconciledRelease.release_id,
          commit_sha: reconciledRelease.commit_sha,
          build_digest: reconciledRelease.build_proof_digest ?? reconciledRelease.artifact_digest,
          executed_at: verifiedAt,
          verification_scope: verificationScope,
          runtime_verified: verification.payload.health_ok,
          data: verification.payload,
        },
      })
      if (verification.payload.verified) {
        markReleaseReadbackVerified({
          dir,
          releaseId: reconciledRelease.release_id,
          env,
          deployedUrl: verifiedDeployedUrl,
          verifiedAt,
          dryRun: ctx.dryRun,
        })
      }
      if (!verification.payload.verified) {
        const isStaleBundle = verification.payload.bundle_match === false
        const failedAssetSummary = verification.payload.asset_checks
          .filter((a) => !a.ok)
          .map((a) => `${a.kind} ${a.path} (HTTP ${a.status})`)
          .join(', ')
        const reason = isStaleBundle
          ? `project deploy push succeeded (${releaseId}), but post-deploy verification failed for "${env}": live homepage ${verification.payload.homepage_check?.url ?? '/'} still serves stale build assets (expected: ${verification.payload.expected_local_assets.join(', ')}; served: ${verification.payload.served_homepage_assets.join(', ') || 'none'}).`
          : failedAssetSummary
            ? `project deploy push succeeded (${releaseId}), but post-deploy verification failed for "${env}": referenced static asset(s) not ready: ${failedAssetSummary}.`
            : `project deploy push succeeded (${releaseId}), but post-deploy verification failed for "${env}".`
        return gateFailedResult(
          DEPLOY_PUSH_SPEC.id,
          {
            ...pushPayload,
            deployed_url: verifiedDeployedUrl,
            release: reconciledRelease,
            verification: verification.payload,
          },
          reason,
          isStaleBundle ? 'STALE_DEPLOYMENT_SERVED' : 'DEPLOY_VERIFY_FAILED',
          isStaleBundle
            ? 'Wait a few seconds for Cloudflare edge propagation to complete and re-run `aisaaskit project deploy verify`, or confirm the latest local dist/ was deployed.'
            : undefined,
        )
      }
      return okResult(
        DEPLOY_PUSH_SPEC.id,
        {
          ...pushPayload,
          deployed_url: verifiedDeployedUrl,
          release: reconciledRelease,
          verification: verification.payload,
        },
        { verdict: 'passed', notices: pushNotices },
      )
    }

    return okResult(DEPLOY_PUSH_SPEC.id, pushPayload, { verdict: 'passed', notices: pushNotices })
  } finally {
    await releaseProductionDeployCloudLock(acquiredDeployLock)
  }
}
