import { randomBytes } from 'node:crypto'
import { basename, posix, relative, resolve } from 'node:path'
import {
  EXIT_CODES,
  TargetEnvSchema,
  type ExitCode,
  type ReleaseRecord,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../../../core/argv.js'
import {
  CliExecutionError,
  errorResult,
  makeId,
  okResult,
  type CommandResult,
} from '../../../core/envelope.js'
import { resolveAllWranglerConfigPaths } from '../../../core/project-paths.js'
import type { CommandContext } from '../../../core/registry.js'
import { compileAppGraph } from '../graph.js'
import {
  SHIP_OPERATION_ID_RE,
  type DeployPlan,
  type ShipNextAction,
  type ShipOperationInput,
  type ShipOperationState,
  type ShipReadBack,
  type ShipStepName,
  type ShipStepRecord,
  type WorkerDeployStatus,
} from './types.js'
import { DEPLOY_SHIP_SPEC } from './specs.js'
import {
  appendLocalReleaseAtomic,
  collectDefaultDeploySecrets,
  extractUrlSecretValues,
  getGitLineage,
  readConfiguredProjectMeta,
  readJsonFileSafe,
  redactShipText,
  sanitizeReleaseUrls,
  sanitizeUrlForState,
  sanitizeVerificationForState,
  shipProviderMessage,
  validateProductionApprovalToken,
} from './shared.js'
import { assessDeployPlan } from './plan.js'
import {
  acquireShipLock,
  buildReconciledShipRelease,
  buildShipNextActions,
  computeLocalShipInputsDigest,
  computeShipInputDigest,
  diffShipInputs,
  formatWorkersSummary,
  invokeShipPipelineCommand,
  readBackAllWorkersShipDeployment,
  readBackShipDeployment,
  readShipStateDetailed,
  shipRemoteAppliedFromPushState,
  shipStatePaths,
  writeShipState,
} from './ship-state.js'

export async function handleDeployShip(ctx: CommandContext): Promise<CommandResult> {
  const envRaw = getStringFlag(ctx.flags, 'env') ?? ctx.env
  const parsedEnv = TargetEnvSchema.safeParse(envRaw)
  if (!parsedEnv.success) {
    throw new CliExecutionError({
      code: 'MISSING_REQUIRED_ENV',
      category: 'args',
      reason: 'project deploy ship requires explicit --env <local|sandbox|production>.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const env = parsedEnv.data
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const projectFlag = getStringFlag(ctx.flags, 'project') ?? ctx.project
  const approvalToken =
    getStringFlag(ctx.flags, 'approval-token') ?? process.env.AISAAS_DEPLOY_APPROVAL_TOKEN
  const simulateFlag = getBooleanFlag(ctx.flags, 'simulate')
  const rawSiteUrlFlag = getStringFlag(ctx.flags, 'site-url')
  const siteUrlFlag = sanitizeUrlForState(rawSiteUrlFlag) ?? undefined
  const configOverride = getStringFlag(ctx.flags, 'config')
  const allWorkersFlag = getBooleanFlag(ctx.flags, 'all-workers')
  const allowBehindFlag = getBooleanFlag(ctx.flags, 'allow-behind')
  const allPagesFlag = getBooleanFlag(ctx.flags, 'all-pages')
  const hasAllowNoindexFlag = ctx.flags['allow-noindex'] !== undefined
  const allowNoindexFlag = hasAllowNoindexFlag
    ? getBooleanFlag(ctx.flags, 'allow-noindex')
    : env === 'sandbox'
  const skipGraphPush = getBooleanFlag(ctx.flags, 'skip-graph-push')
  const skipSmoke = getBooleanFlag(ctx.flags, 'skip-smoke')
  const walkthroughFlag = getBooleanFlag(ctx.flags, 'walkthrough')
  const skipWalkthrough = getBooleanFlag(ctx.flags, 'skip-walkthrough')
  const shouldRunWalkthroughStep = walkthroughFlag || env === 'production'
  const skipRegister = getBooleanFlag(ctx.flags, 'skip-register')
  const resumeFlag = getStringFlag(ctx.flags, 'resume')?.trim()
  const consoleUrlFlag = getStringFlag(ctx.flags, 'url')
  const consoleTokenFlag = getStringFlag(ctx.flags, 'token')
  const allowInsecureHttp = getBooleanFlag(ctx.flags, 'allow-insecure-http')

  const secretsToRedact = collectDefaultDeploySecrets([
    approvalToken,
    consoleTokenFlag,
    ...extractUrlSecretValues(rawSiteUrlFlag),
    ...extractUrlSecretValues(consoleUrlFlag),
  ])

  if (resumeFlag !== undefined) {
    if (!SHIP_OPERATION_ID_RE.test(resumeFlag)) {
      throw new CliExecutionError({
        code: 'INVALID_OPERATION_ID',
        category: 'args',
        reason: `Invalid --resume operation_id "${resumeFlag}". Expected format: ship-<env>-<12hex>.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const resumeEnv = resumeFlag.split('-')[1]
    if (resumeEnv && resumeEnv !== env) {
      throw new CliExecutionError({
        code: 'SHIP_OPERATION_ENV_MISMATCH',
        category: 'gate',
        reason: `Cannot resume operation "${resumeFlag}" (env "${resumeEnv}") against requested env "${env}".`,
        exitCode: EXIT_CODES.GATE_FAILED,
      })
    }
  }

  // Fail fast on missing or forged/invalid production approval before locking or running any pipeline stage
  if (env === 'production' && !ctx.dryRun) {
    const approvalCheck = validateProductionApprovalToken(approvalToken)
    if (!approvalCheck.ok) {
      if (approvalCheck.reason === 'missing') {
        throw new CliExecutionError({
          code: 'PRODUCTION_APPROVAL_REQUIRED',
          category: 'authorization',
          reason:
            'Production deployment requires explicit auditable approval (--approval-token or AISAAS_DEPLOY_APPROVAL_TOKEN). Flag --yes alone does not grant production authorization.',
          exitCode: EXIT_CODES.AWAITING_AUTH,
          hint: 'Use --dry-run to preview the ship pipeline or supply a valid approval token.',
          data: {
            env,
            yes_flag_passed: ctx.yes,
            requires_approval: true,
          },
        })
      }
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
          env,
          rejection_reason: approvalCheck.reason,
          requires_approval: true,
        },
      })
    }
  }

  const workflowRunId = makeId('run')
  const steps: ShipStepRecord[] = []
  const notices: string[] = []
  const initialLineage = getGitLineage(dir)
  let initialGraphDigest: string | null = null
  let initialGraphProjectId: string | null = null
  try {
    const compiled = compileAppGraph(dir)
    initialGraphDigest = compiled.graph_digest
    initialGraphProjectId = compiled.project_id
  } catch {
    // Defer graph errors to the pipeline steps
  }
  let resolvedProjectId: string | null =
    projectFlag ?? initialGraphProjectId ?? readConfiguredProjectMeta(dir, env).projectId
  let planId: string | null = null
  let release: ReleaseRecord | null = null
  let deployedUrl: string | null = siteUrlFlag ?? null
  let verificationData: Record<string, unknown> | null = null
  let smokeData: Record<string, unknown> | null = null
  let walkthroughData: Record<string, unknown> | null = null
  let registrationData: Record<string, unknown> | null = null
  let retriedWithoutApiToken = false
  let simulated = false
  let resumed = false
  let shipState: ShipOperationState | null = null
  let remoteAppliedOverride: boolean | null | undefined

  const { statePath, lockPath } = shipStatePaths(dir, env)
  const relStatePath = relative(dir, statePath).split('\\').join(posix.sep)
  const currentInput: ShipOperationInput = {
    project_id: resolvedProjectId,
    env,
    commit_sha: initialLineage.commit_sha,
    clean_head: initialLineage.clean_head,
    graph_digest: initialGraphDigest,
    local_inputs_digest: computeLocalShipInputsDigest(dir, env, configOverride, allWorkersFlag),
    config: configOverride ?? null,
    all_workers: allWorkersFlag,
  }
  const currentInputDigest = computeShipInputDigest(currentInput)

  const buildNextActions = (
    failedStep: ShipStepName | null,
    remoteApplied: boolean | null,
  ): ShipNextAction[] =>
    buildShipNextActions({
      failedStep,
      remoteApplied,
      dryRun: ctx.dryRun,
      env,
      dir,
      resolvedProjectId,
      shipState,
    })

  const computeRemoteApplied = (): boolean | null => {
    if (remoteAppliedOverride !== undefined) return remoteAppliedOverride
    if (ctx.dryRun || simulated) return false
    if (shipState) return shipRemoteAppliedFromPushState(shipState.push.state)
    return Boolean(release)
  }

  const buildOperationSummary = () => {
    if (!shipState) return null
    return {
      operation_id: shipState.operation_id,
      workflow_run_id: workflowRunId,
      attempt: shipState.attempt,
      resumed,
      status: shipState.status,
      env: shipState.env,
      project_id: shipState.input.project_id,
      input_digest: shipState.input_digest,
      plan_id: shipState.plan_id,
      provider_message: shipState.provider_message,
      push_state: shipState.push.state,
      remote_applied: shipRemoteAppliedFromPushState(shipState.push.state),
      ...(shipState.push.primary_deployed !== undefined
        ? { primary_deployed: shipState.push.primary_deployed }
        : {}),
      ...(shipState.push.workers && shipState.push.workers.length > 0
        ? { workers: shipState.push.workers }
        : {}),
      read_back: shipState.push.read_back,
      state_path: relStatePath,
    }
  }

  const buildShipPayload = (failedStep: ShipStepName | null, shipped: boolean) => {
    const remoteApplied = computeRemoteApplied()
    const cleanRelease = release ? sanitizeReleaseUrls(release) : null
    const cleanDeployedUrl = sanitizeUrlForState(deployedUrl)
    const cleanVerification = sanitizeVerificationForState(verificationData)
    const workers = shipState?.push.workers
    return {
      shipped,
      dry_run: ctx.dryRun,
      simulated,
      env,
      project_id: resolvedProjectId,
      plan_id: planId,
      release_id: cleanRelease?.release_id ?? null,
      provider_version_id: cleanRelease?.provider_version_id ?? null,
      deployed_url: cleanDeployedUrl,
      remote_applied: remoteApplied,
      retried_without_api_token: retriedWithoutApiToken,
      failed_step: failedStep,
      steps,
      release: cleanRelease,
      verification: cleanVerification,
      smoke: smokeData,
      walkthrough: walkthroughData,
      registration: registrationData,
      ...(shipState?.push.primary_deployed !== undefined
        ? { primary_deployed: shipState.push.primary_deployed }
        : {}),
      ...(workers && workers.length > 0
        ? {
            workers,
            succeeded_workers: workers
              .filter((w) => w.status === 'deployed')
              .map((w) => `${w.worker_name ?? w.wrangler_config} (${w.wrangler_config})`),
            failed_workers: workers
              .filter((w) => w.status !== 'deployed')
              .map((w) => `${w.worker_name ?? w.wrangler_config} (${w.wrangler_config}: ${w.status})`),
          }
        : {}),
      operation: buildOperationSummary(),
      next_actions: buildNextActions(failedStep, remoteApplied),
    }
  }

  const buildStepErrorResult = (opts: {
    failedStep: ShipStepName | null
    code: string
    reason: string
    exitCode: ExitCode
    retryable?: boolean
    hint?: string
    verdict?: 'failed' | 'inconclusive'
  }) =>
    errorResult(
      DEPLOY_SHIP_SPEC.id,
      new CliExecutionError({
        code: opts.code,
        category: opts.exitCode === EXIT_CODES.GATE_FAILED ? 'gate' : 'execution',
        reason: redactShipText(opts.reason, secretsToRedact),
        exitCode: opts.exitCode,
        retryable: opts.retryable ?? false,
        hint: opts.hint ? redactShipText(opts.hint, secretsToRedact) : undefined,
        data: buildShipPayload(opts.failedStep, false),
        verdict: opts.verdict ?? 'failed',
      }),
      { notices: notices.map((n) => redactShipText(n, secretsToRedact)), runId: workflowRunId },
    )

  const invokePipelineCommand = (
    commandId: string,
    flags: Record<string, FlagValue>,
    opts?: { dryRun?: boolean },
  ) =>
    invokeShipPipelineCommand({
      ctx,
      env,
      dir,
      resolvedProjectId,
      secretsToRedact,
      notices,
      commandId,
      flags,
      dryRun: opts?.dryRun,
    })

  const persistShipState = (): void => {
    if (!shipState || ctx.dryRun || simulateFlag) return
    writeShipState(statePath, shipState)
  }

  const getMultiWorkerConfigs = (state: ShipOperationState | null): Array<{ relative: string }> => {
    const useAll = state ? state.input.all_workers : allWorkersFlag
    const cfg = state ? state.input.config : configOverride ?? null
    if (!useAll || cfg) return []
    const all = resolveAllWranglerConfigPaths(dir)
    return all.length > 1 ? all : []
  }

  const reconcilePushFromReadBack = (
    rb: Extract<ShipReadBack, { status: 'found' }>,
    targetState: ShipOperationState | null = shipState,
    opts?: { workers?: WorkerDeployStatus[] },
  ): ReleaseRecord => {
    const { release: reconciled, validUrl } = buildReconciledShipRelease({
      rb,
      dir,
      env,
      configOverride,
      siteUrlFlag,
      deployedUrl,
      targetState,
      planId,
      resolvedProjectId,
      currentInput,
      currentInputDigest,
    })
    appendLocalReleaseAtomic(dir, reconciled)
    release = reconciled
    if (!siteUrlFlag && validUrl) deployedUrl = validUrl
    if (targetState) {
      targetState.status = 'in_progress'
      targetState.push.state = 'applied'
      targetState.push.release = reconciled
      targetState.push.deployed_url = sanitizeUrlForState(deployedUrl ?? validUrl)
      targetState.push.error_code = null
      targetState.push.read_back = rb
      targetState.push.primary_deployed = true
      if (opts?.workers) targetState.push.workers = opts.workers
      if (!ctx.dryRun && !simulateFlag) {
        writeShipState(statePath, targetState)
      }
    }
    return reconciled
  }


  // Read-only validation if `--resume` is passed alongside `--dry-run` or `--simulate`
  if ((ctx.dryRun || simulateFlag) && resumeFlag) {
    const readRes = readShipStateDetailed(statePath, env)
    if (readRes.kind === 'corrupt') {
      remoteAppliedOverride = null
      return buildStepErrorResult({
        failedStep: null,
        code: 'SHIP_STATE_UNREADABLE',
        reason: `Persisted ship state "${relStatePath}" is unreadable (${readRes.reason}); refusing automatic resume.`,
        exitCode: EXIT_CODES.GATE_FAILED,
        verdict: 'inconclusive',
      })
    }
    if (readRes.kind === 'missing' || readRes.state.operation_id !== resumeFlag) {
      return buildStepErrorResult({
        failedStep: null,
        code: 'SHIP_OPERATION_NOT_FOUND',
        reason: `No ship operation "${resumeFlag}" found for env "${env}".`,
        exitCode: EXIT_CODES.GATE_FAILED,
      })
    }
    const changed = diffShipInputs(readRes.state.input, currentInput)
    if (changed.length > 0) {
      return buildStepErrorResult({
        failedStep: null,
        code: 'SHIP_INPUTS_CHANGED',
        reason: `Refusing to resume operation "${resumeFlag}": inputs changed (${changed.join(', ')}).`,
        exitCode: EXIT_CODES.GATE_FAILED,
      })
    }
  }

  // Real execution acquires exclusive per-project/env lock and manages durable redacted state
  let shipLock: { acquired: true; release: () => void } | null = null
  if (!ctx.dryRun && !simulateFlag) {
    const lockRes = acquireShipLock(lockPath)
    if (!lockRes.acquired) {
      const existingPeek = readShipStateDetailed(statePath, env)
      if (existingPeek.kind === 'ok') shipState = existingPeek.state
      remoteAppliedOverride =
        existingPeek.kind === 'ok'
          ? shipRemoteAppliedFromPushState(existingPeek.state.push.state)
          : null
      const holderDesc = lockRes.holder
        ? `pid ${lockRes.holder.pid} on ${lockRes.holder.host} since ${lockRes.holder.started_at}`
        : 'another process'
      return buildStepErrorResult({
        failedStep: null,
        code: 'DEPLOY_SHIP_LOCKED',
        reason: `Another project deploy ship operation is already in progress for "${resolvedProjectId ?? basename(dir)}" (${env}) (${holderDesc}).`,
        exitCode: EXIT_CODES.GATE_FAILED,
        retryable: true,
        hint: 'Wait for the active project deploy ship process to finish before retrying.',
      })
    }
    shipLock = lockRes
  }

  try {
    if (!ctx.dryRun && !simulateFlag) {
      const readRes = readShipStateDetailed(statePath, env)
      if (readRes.kind === 'corrupt') {
        remoteAppliedOverride = null
        return buildStepErrorResult({
          failedStep: null,
          code: 'SHIP_STATE_UNREADABLE',
          reason: `Persisted ship state "${relStatePath}" is unreadable or incompatible (${readRes.reason}). Refusing to overwrite or replay automatically.`,
          exitCode: EXIT_CODES.GATE_FAILED,
          verdict: 'inconclusive',
          hint: `Inspect "${relStatePath}" and remote deployment status before continuing.`,
        })
      }

      if (resumeFlag) {
        if (readRes.kind === 'missing' || readRes.state.operation_id !== resumeFlag) {
          return buildStepErrorResult({
            failedStep: null,
            code: 'SHIP_OPERATION_NOT_FOUND',
            reason: `Cannot resume ship operation "${resumeFlag}" for env "${env}": no matching persisted operation found.`,
            exitCode: EXIT_CODES.GATE_FAILED,
          })
        }
        const existing = readRes.state
        const changed = diffShipInputs(existing.input, currentInput)
        if (changed.length > 0) {
          shipState = existing
          return buildStepErrorResult({
            failedStep: null,
            code: 'SHIP_INPUTS_CHANGED',
            reason: `Refusing to resume operation "${resumeFlag}" (plan ${existing.plan_id ?? 'none'}): inputs changed since original run (${changed.join(', ')}).`,
            exitCode: EXIT_CODES.GATE_FAILED,
            hint: 'Re-run `aisaaskit project deploy ship` without `--resume` to generate a fresh plan and operation for the updated inputs.',
          })
        }
        if (existing.status === 'completed') {
          shipState = existing
          resumed = true
          planId = existing.plan_id
          release = existing.push.release
          deployedUrl = siteUrlFlag ?? existing.push.deployed_url ?? deployedUrl
          verificationData = existing.push.verification
          retriedWithoutApiToken = existing.push.retried_without_api_token
          notices.push(`Operation ${existing.operation_id} already completed; returning recorded receipt without re-submitting.`)
          return okResult(DEPLOY_SHIP_SPEC.id, buildShipPayload(null, Boolean(release)), {
            verdict: 'passed',
            notices,
            runId: workflowRunId,
          })
        }
        shipState = existing
        shipState.attempt += 1
        resumed = true
        persistShipState()
      } else if (readRes.kind === 'ok' && readRes.state.status !== 'completed') {
        const existing = readRes.state
        const changed = diffShipInputs(existing.input, currentInput)
        if (changed.length === 0) {
          shipState = existing
          shipState.attempt += 1
          resumed = true
          persistShipState()
        } else if (existing.push.state === 'unknown' || existing.push.state === 'submitting') {
          // Unresolved in-flight push exists for prior inputs -> read back before deciding!
          const multiConfigs = getMultiWorkerConfigs(existing)
          if (multiConfigs.length > 1) {
            const mrb = readBackAllWorkersShipDeployment(
              dir,
              env,
              multiConfigs,
              existing.provider_message,
              secretsToRedact,
            )
            existing.push.read_back = mrb.primary
            existing.push.workers = mrb.workers
            if (mrb.kind === 'unknown') {
              existing.push.state = 'unknown'
              existing.status = 'blocked_unknown'
              shipState = existing
              persistShipState()
              return buildStepErrorResult({
                failedStep: 'push',
                code: 'DEPLOY_SHIP_OUTCOME_UNKNOWN',
                reason: `Previous multi-worker ship operation "${existing.operation_id}" has an unknown push outcome (${mrb.reason}). Refusing to submit a new deployment until resolved.`,
                exitCode: EXIT_CODES.EXECUTION_FAILED,
                verdict: 'inconclusive',
                retryable: false,
              })
            }
            if (mrb.kind === 'partial') {
              existing.push.state = 'partial'
              existing.push.primary_deployed = true
              existing.status = 'blocked_unknown'
              shipState = existing
              persistShipState()
              const summary = formatWorkersSummary(mrb.workers)
              return buildStepErrorResult({
                failedStep: 'push',
                code: 'DEPLOY_PARTIAL_ALL_WORKERS',
                reason: `Previous multi-worker ship operation "${existing.operation_id}" partially deployed (deployed: [${summary.succeeded}]; incomplete/failed: [${summary.incomplete}]) and local inputs changed (${changed.join(', ')}). Refusing to re-submit automatically.`,
                exitCode: EXIT_CODES.EXECUTION_FAILED,
                verdict: 'inconclusive',
                retryable: false,
              })
            }
            if (mrb.kind === 'all_found') {
              shipState = existing
              planId = existing.plan_id
              reconcilePushFromReadBack(mrb.primary, existing, { workers: mrb.workers })
              return buildStepErrorResult({
                failedStep: 'push',
                code: 'SHIP_INPUTS_CHANGED',
                reason: `Previous ship operation "${existing.operation_id}" was confirmed applied remotely (version ${mrb.primary.version_id ?? 'unknown'}), but local inputs changed (${changed.join(', ')}). Refusing to resume old plan.`,
                exitCode: EXIT_CODES.GATE_FAILED,
              })
            }
            notices.push(
              `Previous operation ${existing.operation_id} did not land remotely and inputs changed (${changed.join(', ')}); starting a fresh operation.`,
            )
          } else {
            const rb = readBackShipDeployment(
              dir,
              env,
              existing.input.config ?? configOverride,
              existing.provider_message,
              secretsToRedact,
            )
            existing.push.read_back = rb
            if (rb.status === 'unavailable') {
              existing.push.state = 'unknown'
              existing.status = 'blocked_unknown'
              shipState = existing
              persistShipState()
              return buildStepErrorResult({
                failedStep: 'push',
                code: 'DEPLOY_SHIP_OUTCOME_UNKNOWN',
                reason: `Previous ship operation "${existing.operation_id}" has an unknown push outcome and provider read-back is unavailable (${rb.reason}). Refusing to submit a new deployment until resolved.`,
                exitCode: EXIT_CODES.EXECUTION_FAILED,
                verdict: 'inconclusive',
                retryable: false,
              })
            }
            if (rb.status === 'found') {
              shipState = existing
              planId = existing.plan_id
              reconcilePushFromReadBack(rb, existing)
              return buildStepErrorResult({
                failedStep: 'push',
                code: 'SHIP_INPUTS_CHANGED',
                reason: `Previous ship operation "${existing.operation_id}" was confirmed applied remotely (version ${rb.version_id ?? 'unknown'}), but local inputs changed (${changed.join(', ')}). Refusing to resume old plan.`,
                exitCode: EXIT_CODES.GATE_FAILED,
              })
            }
            // Confirmed not_found -> previous push never landed; safe to start a fresh operation
            notices.push(
              `Previous operation ${existing.operation_id} did not land remotely and inputs changed (${changed.join(', ')}); starting a fresh operation.`,
            )
          }
        } else {
          notices.push(
            `Previous incomplete operation ${existing.operation_id} (plan ${existing.plan_id ?? 'none'}) was not resumed because inputs changed (${changed.join(', ')}); starting a fresh operation.`,
          )
        }
      }

      if (!shipState) {
        const opId = `ship-${env}-${randomBytes(6).toString('hex')}`
        const nowIso = new Date().toISOString()
        shipState = {
          schema_version: 1,
          operation_id: opId,
          status: 'in_progress',
          attempt: 1,
          env,
          input: currentInput,
          input_digest: currentInputDigest,
          plan_id: null,
          plan_build_proof_digest: null,
          provider_message: shipProviderMessage(opId),
          last_failed_step: null,
          steps: {},
          push: {
            state: 'pending',
            release: null,
            deployed_url: null,
            verified: false,
            retried_without_api_token: false,
            error_code: null,
            read_back: null,
            verification: null,
          },
          created_at: nowIso,
          updated_at: nowIso,
        }
        persistShipState()
      }
    }

    const verifyRecoveredPush = async (): Promise<CommandResult | null> => {
      if (ctx.dryRun || simulateFlag || !shipState || shipState.push.verified) return null
      const verifyRes = await invokePipelineCommand('project.deploy.verify', {
        env,
        dir,
        ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
        ...(deployedUrl ? { 'site-url': deployedUrl } : {}),
        ...(configOverride ? { config: configOverride } : {}),
      })
      if (!verifyRes.ok) {
        if (verifyRes.data) verificationData = verifyRes.data
        shipState.last_failed_step = 'push'
        persistShipState()
        steps.push({
          step: 'push',
          command: 'project.deploy.verify',
          status: 'failed',
          duration_ms: verifyRes.durationMs,
          ok: false,
          exit_code: verifyRes.exitCode,
          retryable: verifyRes.retryable,
          request_id: verifyRes.requestId,
          run_id: verifyRes.runId,
          error_code: verifyRes.code,
          error_reason: verifyRes.reason,
        })
        return buildStepErrorResult({
          failedStep: 'push',
          code: verifyRes.code || 'DEPLOY_VERIFY_FAILED',
          reason: `project deploy ship confirmed push was applied, but post-deploy verify failed: ${verifyRes.reason}`,
          exitCode: verifyRes.exitCode,
          retryable: verifyRes.retryable,
          hint: verifyRes.hint,
        })
      }
      verificationData = (verifyRes.result.envelope.data ?? {}) as Record<string, unknown>
      shipState.push.verified = true
      shipState.push.verification = verificationData
      persistShipState()
      return null
    }

    // Step 1: project graph push
    if (skipGraphPush) {
      steps.push({
        step: 'graph_push',
        command: 'project.graph.push',
        status: 'skipped',
        duration_ms: 0,
        ok: true,
        exit_code: 0,
        reason: 'skip_graph_push_flag',
      })
    } else if (shipState?.steps.graph_push?.status === 'passed') {
      steps.push({
        step: 'graph_push',
        command: 'project.graph.push',
        status: 'skipped',
        duration_ms: 0,
        ok: true,
        exit_code: 0,
        reused: true,
        request_id: shipState.steps.graph_push.request_id,
        run_id: shipState.steps.graph_push.run_id,
        reason: 'already_completed',
        summary: shipState.steps.graph_push.summary,
      })
    } else {
      const graphRes = await invokePipelineCommand(
        'project.graph.push',
        {
          env,
          dir,
          ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
          ...(consoleUrlFlag ? { url: consoleUrlFlag } : {}),
          ...(consoleTokenFlag ? { token: consoleTokenFlag } : {}),
          ...(allowInsecureHttp ? { 'allow-insecure-http': true } : {}),
        },
        { dryRun: ctx.dryRun },
      )
      if (!graphRes.ok) {
        if (shipState) {
          shipState.last_failed_step = 'graph_push'
          persistShipState()
        }
        steps.push({
          step: 'graph_push',
          command: 'project.graph.push',
          status: 'failed',
          duration_ms: graphRes.durationMs,
          ok: false,
          exit_code: graphRes.exitCode,
          retryable: graphRes.retryable,
          request_id: graphRes.requestId,
          run_id: graphRes.runId,
          error_code: graphRes.code,
          error_reason: graphRes.reason,
        })
        return buildStepErrorResult({
          failedStep: 'graph_push',
          code: graphRes.code || 'DEPLOY_SHIP_GRAPH_PUSH_FAILED',
          reason: `project deploy ship failed at step "graph_push": ${graphRes.reason}`,
          exitCode: graphRes.exitCode,
          retryable: graphRes.retryable,
          hint: graphRes.hint ?? 'Fix the AppGraph push error or pass --skip-graph-push to bypass.',
        })
      }
      const gData = (graphRes.result.envelope.data ?? {}) as Record<string, unknown>
      if (typeof gData.project_id === 'string' && gData.project_id.trim()) {
        resolvedProjectId = gData.project_id.trim()
      }
      const gSummary = {
        pushed: Boolean(gData.pushed),
        graph_id: gData.graph_id ?? null,
        graph_digest: gData.graph_digest ?? null,
        node_count: gData.node_count ?? null,
        edge_count: gData.edge_count ?? null,
      }
      if (shipState) {
        shipState.steps.graph_push = {
          status: 'passed',
          request_id: graphRes.requestId,
          run_id: graphRes.runId,
          summary: gSummary,
        }
        persistShipState()
      }
      steps.push({
        step: 'graph_push',
        command: 'project.graph.push',
        status: ctx.dryRun ? 'dry_run' : 'passed',
        duration_ms: graphRes.durationMs,
        ok: true,
        exit_code: graphRes.exitCode,
        request_id: graphRes.requestId,
        run_id: graphRes.runId,
        verdict: graphRes.result.envelope.verdict,
        summary: gSummary,
      })
    }

    // Step 2: project deploy plan
    const canReuseSavedPlan = (() => {
      if (!shipState?.plan_id) return false
      if (
        shipState.push.state === 'applied' ||
        shipState.push.state === 'partial' ||
        shipState.push.state === 'unknown' ||
        shipState.push.state === 'submitting'
      ) {
        return true
      }
      const savedPlanFile = resolve(dir, '.aisaas', 'state', 'plans', `${shipState.plan_id}.json`)
      const savedPlan = readJsonFileSafe<DeployPlan>(savedPlanFile)
      return Boolean(savedPlan && assessDeployPlan(savedPlan, env, { projectId: resolvedProjectId }).length === 0)
    })()

    if (canReuseSavedPlan && shipState?.plan_id) {
      planId = shipState.plan_id
      steps.push({
        step: 'plan',
        command: 'project.deploy.plan',
        status: 'skipped',
        duration_ms: 0,
        ok: true,
        exit_code: 0,
        reused: true,
        request_id: shipState.steps.plan?.request_id,
        run_id: shipState.steps.plan?.run_id,
        reason: 'already_completed',
        summary: shipState.steps.plan?.summary ?? { plan_id: planId },
      })
    } else {
      const planRes = await invokePipelineCommand('project.deploy.plan', {
        env,
        dir,
        ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
        ...(configOverride ? { config: configOverride } : {}),
      })
      if (!planRes.ok) {
        if (shipState) {
          shipState.last_failed_step = 'plan'
          persistShipState()
        }
        steps.push({
          step: 'plan',
          command: 'project.deploy.plan',
          status: 'failed',
          duration_ms: planRes.durationMs,
          ok: false,
          exit_code: planRes.exitCode,
          retryable: planRes.retryable,
          request_id: planRes.requestId,
          run_id: planRes.runId,
          error_code: planRes.code,
          error_reason: planRes.reason,
        })
        return buildStepErrorResult({
          failedStep: 'plan',
          code: planRes.code || 'DEPLOY_SHIP_PLAN_FAILED',
          reason: `project deploy ship failed at step "plan": ${planRes.reason}`,
          exitCode: planRes.exitCode,
          retryable: planRes.retryable,
          hint: planRes.hint,
        })
      }
      const planData = (planRes.result.envelope.data ?? {}) as Record<string, unknown>
      planId = typeof planData.plan_id === 'string' ? planData.plan_id : null
      if (!resolvedProjectId && typeof planData.project_id === 'string' && planData.project_id.trim()) {
        resolvedProjectId = planData.project_id.trim()
      }
      const planSummary = {
        plan_id: planId,
        worker_name: planData.worker_name ?? null,
        commit_sha: planData.commit_sha ?? null,
        preview_only: Boolean(planData.preview_only),
        blockers: Array.isArray(planData.blockers) ? planData.blockers : [],
        ...(Array.isArray(planData.dirty_files) && planData.dirty_files.length > 0
          ? { dirty_files: planData.dirty_files }
          : {}),
        ...(planData.blocker_details && typeof planData.blocker_details === 'object'
          ? { blocker_details: planData.blocker_details }
          : {}),
      }
      steps.push({
        step: 'plan',
        command: 'project.deploy.plan',
        status: ctx.dryRun ? 'dry_run' : 'passed',
        duration_ms: planRes.durationMs,
        ok: true,
        exit_code: planRes.exitCode,
        request_id: planRes.requestId,
        run_id: planRes.runId,
        verdict: planRes.result.envelope.verdict,
        summary: planSummary,
      })

      if (!planId) {
        if (shipState) {
          shipState.last_failed_step = 'plan'
          persistShipState()
        }
        return buildStepErrorResult({
          failedStep: 'plan',
          code: 'DEPLOY_SHIP_PLAN_MISSING',
          reason: 'project deploy ship failed at step "plan": project deploy plan did not return a plan_id.',
          exitCode: EXIT_CODES.GATE_FAILED,
        })
      }

      if (shipState) {
        shipState.plan_id = planId
        shipState.plan_build_proof_digest =
          typeof planData.build_proof_digest === 'string' ? planData.build_proof_digest : null
        shipState.steps.plan = {
          status: 'passed',
          request_id: planRes.requestId,
          run_id: planRes.runId,
          summary: planSummary,
        }
        persistShipState()
      }
    }

    // Step 3: project deploy push --plan <plan_id> --verify (with read-back before any re-submit)
    let pushHandled = false
    if (shipState && shipState.push.state === 'applied') {
      if (!shipState.push.release) {
        remoteAppliedOverride = null
        shipState.status = 'blocked_unknown'
        shipState.last_failed_step = 'push'
        persistShipState()
        return buildStepErrorResult({
          failedStep: 'push',
          code: 'SHIP_STATE_UNREADABLE',
          reason: `Persisted ship state "${relStatePath}" marks push as applied for operation "${shipState.operation_id}", but release receipt is missing. Refusing to submit a duplicate deployment.`,
          exitCode: EXIT_CODES.GATE_FAILED,
          verdict: 'inconclusive',
          retryable: false,
          hint: `Inspect "${relStatePath}" and remote deployment status before continuing.`,
        })
      }
      release = sanitizeReleaseUrls(shipState.push.release)
      if (!siteUrlFlag && shipState.push.deployed_url) {
        deployedUrl = sanitizeUrlForState(shipState.push.deployed_url)
      }
      retriedWithoutApiToken = shipState.push.retried_without_api_token
      verificationData = sanitizeVerificationForState(shipState.push.verification)
      const verifyErr = await verifyRecoveredPush()
      if (verifyErr) return verifyErr
      steps.push({
        step: 'push',
        command: 'project.deploy.push',
        status: 'skipped',
        duration_ms: 0,
        ok: true,
        exit_code: 0,
        reused: true,
        request_id: shipState.steps.push?.request_id,
        run_id: shipState.steps.push?.run_id,
        reason: 'already_completed',
        summary: shipState.steps.push?.summary ?? {
          deployed: true,
          simulated: false,
          release_id: release.release_id,
          provider_version_id: release.provider_version_id ?? null,
          deployed_url: sanitizeUrlForState(deployedUrl),
          verified: shipState.push.verified,
        },
      })
      pushHandled = true
    } else if (shipState && shipState.push.state === 'partial') {
      const workers = shipState.push.workers ?? []
      const summary = formatWorkersSummary(workers)
      steps.push({
        step: 'push',
        command: 'project.deploy.push',
        status: 'failed',
        duration_ms: 0,
        ok: false,
        exit_code: EXIT_CODES.EXECUTION_FAILED,
        retryable: false,
        error_code: 'DEPLOY_PARTIAL_ALL_WORKERS',
        error_reason: `Prior --all-workers push partially deployed (deployed: [${summary.succeeded}]; incomplete/failed: [${summary.incomplete}]); refusing to re-submit primary worker.`,
      })
      return buildStepErrorResult({
        failedStep: 'push',
        code: 'DEPLOY_PARTIAL_ALL_WORKERS',
        reason: `Operation "${shipState.operation_id}" partially deployed (primary already deployed: [${summary.succeeded}]; incomplete/failed: [${summary.incomplete}]). Refusing to re-submit primary worker.`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        verdict: 'inconclusive',
        retryable: false,
        hint: `Inspect failed secondary worker(s) and deploy them explicitly with \`--config <wrangler-config>\` before completing.`,
      })
    } else if (
      shipState &&
      (shipState.push.state === 'unknown' || shipState.push.state === 'submitting')
    ) {
      const multiConfigs = getMultiWorkerConfigs(shipState)
      if (multiConfigs.length > 1) {
        const mrb = readBackAllWorkersShipDeployment(
          dir,
          env,
          multiConfigs,
          shipState.provider_message,
          secretsToRedact,
        )
        shipState.push.read_back = mrb.primary
        shipState.push.workers = mrb.workers
        if (mrb.kind === 'unknown') {
          shipState.push.state = 'unknown'
          shipState.status = 'blocked_unknown'
          shipState.last_failed_step = 'push'
          persistShipState()
          steps.push({
            step: 'push',
            command: 'project.deploy.push',
            status: 'failed',
            duration_ms: 0,
            ok: false,
            exit_code: EXIT_CODES.EXECUTION_FAILED,
            retryable: false,
            error_code: 'DEPLOY_SHIP_OUTCOME_UNKNOWN',
            error_reason: `Prior multi-worker push outcome is unknown (${mrb.reason}); blocking automatic re-submit.`,
          })
          return buildStepErrorResult({
            failedStep: 'push',
            code: 'DEPLOY_SHIP_OUTCOME_UNKNOWN',
            reason: `Prior multi-worker push outcome for operation "${shipState.operation_id}" is unknown (${mrb.reason}). Automatic re-submit is blocked.`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            verdict: 'inconclusive',
            retryable: false,
            hint: `Verify remote deployment status across all workers (tag "${shipState.provider_message}") before retrying.`,
          })
        }
        if (mrb.kind === 'partial') {
          shipState.push.state = 'partial'
          shipState.push.primary_deployed = true
          shipState.push.error_code = 'DEPLOY_PARTIAL_ALL_WORKERS'
          shipState.status = 'blocked_unknown'
          shipState.last_failed_step = 'push'
          persistShipState()
          const summary = formatWorkersSummary(mrb.workers)
          steps.push({
            step: 'push',
            command: 'project.deploy.push',
            status: 'failed',
            duration_ms: 0,
            ok: false,
            exit_code: EXIT_CODES.EXECUTION_FAILED,
            retryable: false,
            error_code: 'DEPLOY_PARTIAL_ALL_WORKERS',
            error_reason: `Read-back found partial multi-worker deployment (deployed: [${summary.succeeded}]; incomplete/failed: [${summary.incomplete}]).`,
          })
          return buildStepErrorResult({
            failedStep: 'push',
            code: 'DEPLOY_PARTIAL_ALL_WORKERS',
            reason: `Read-back confirmed primary worker deployed [${summary.succeeded}] for operation "${shipState.operation_id}", but secondary worker(s) are incomplete/failed [${summary.incomplete}]. Blocking automatic re-submit and refusing to mark shipped.`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            verdict: 'inconclusive',
            retryable: false,
            hint: `Deploy the failed secondary worker(s) explicitly with \`--config <wrangler-config>\` rather than re-submitting primary.`,
          })
        }
        if (mrb.kind === 'all_found') {
          const reconciled = reconcilePushFromReadBack(mrb.primary, shipState, { workers: mrb.workers })
          notices.push(
            `Read-back confirmed all workers for prior push "${shipState.operation_id}" landed remotely (primary version ${reconciled.provider_version_id ?? 'unknown'}); skipped duplicate upload.`,
          )
          const verifyErr = await verifyRecoveredPush()
          if (verifyErr) return verifyErr
          const pushSummary = {
            deployed: true,
            simulated: false,
            recovered_via_readback: true,
            release_id: reconciled.release_id,
            provider_version_id: reconciled.provider_version_id ?? null,
            deployed_url: sanitizeUrlForState(deployedUrl),
            verified: shipState.push.verified,
            retried_without_api_token: false,
          }
          shipState.steps.push = { status: 'passed', summary: pushSummary }
          persistShipState()
          steps.push({
            step: 'push',
            command: 'project.deploy.push',
            status: 'passed',
            duration_ms: 0,
            ok: true,
            exit_code: 0,
            verdict: 'passed',
            summary: pushSummary,
          })
          pushHandled = true
        } else {
          shipState.status = 'in_progress'
          shipState.push.state = 'not_applied'
          shipState.push.error_code = null
          persistShipState()
        }
      } else {
        const rb = readBackShipDeployment(dir, env, configOverride, shipState.provider_message, secretsToRedact)
        shipState.push.read_back = rb
        if (rb.status === 'unavailable') {
          shipState.push.state = 'unknown'
          shipState.status = 'blocked_unknown'
          shipState.last_failed_step = 'push'
          persistShipState()
          steps.push({
            step: 'push',
            command: 'project.deploy.push',
            status: 'failed',
            duration_ms: 0,
            ok: false,
            exit_code: EXIT_CODES.EXECUTION_FAILED,
            retryable: false,
            error_code: 'DEPLOY_SHIP_OUTCOME_UNKNOWN',
            error_reason: `Prior push outcome is unknown and provider read-back is unavailable (${rb.reason}); blocking automatic re-submit.`,
          })
          return buildStepErrorResult({
            failedStep: 'push',
            code: 'DEPLOY_SHIP_OUTCOME_UNKNOWN',
            reason: `Prior push outcome for operation "${shipState.operation_id}" is unknown and provider read-back failed (${rb.reason}). Automatic re-submit is blocked.`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            verdict: 'inconclusive',
            retryable: false,
            hint: `Verify remote deployment status (tag "${shipState.provider_message}") then re-run \`aisaaskit project deploy ship --env ${env} --resume ${shipState.operation_id}\`.`,
          })
        }
        if (rb.status === 'found') {
          const reconciled = reconcilePushFromReadBack(rb)
          notices.push(
            `Read-back confirmed prior push "${shipState.operation_id}" landed remotely (version ${reconciled.provider_version_id ?? 'unknown'}); skipped duplicate upload.`,
          )
          const verifyErr = await verifyRecoveredPush()
          if (verifyErr) return verifyErr
          const pushSummary = {
            deployed: true,
            simulated: false,
            recovered_via_readback: true,
            release_id: reconciled.release_id,
            provider_version_id: reconciled.provider_version_id ?? null,
            deployed_url: sanitizeUrlForState(deployedUrl),
            verified: shipState.push.verified,
            retried_without_api_token: false,
          }
          shipState.steps.push = { status: 'passed', summary: pushSummary }
          persistShipState()
          steps.push({
            step: 'push',
            command: 'project.deploy.push',
            status: 'passed',
            duration_ms: 0,
            ok: true,
            exit_code: 0,
            verdict: 'passed',
            summary: pushSummary,
          })
          pushHandled = true
        } else {
          // Confirmed not_found -> previous attempt never landed remotely; safe to submit now
          shipState.status = 'in_progress'
          shipState.push.state = 'not_applied'
          shipState.push.error_code = null
          persistShipState()
        }
      }
    }

    if (!pushHandled) {
      if (shipState) {
        shipState.push.state = 'submitting'
        shipState.push.error_code = null
        shipState.push.read_back = null
        persistShipState()
      }
      const pushRes = await invokePipelineCommand(
        'project.deploy.push',
        {
          env,
          dir,
          plan: planId!,
          verify: !ctx.dryRun && !simulateFlag,
          ...(shipState ? { 'operation-id': shipState.operation_id } : {}),
          ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
          ...(approvalToken ? { 'approval-token': approvalToken } : {}),
          ...(simulateFlag ? { simulate: true } : {}),
          ...(siteUrlFlag ? { 'site-url': siteUrlFlag } : {}),
          ...(configOverride ? { config: configOverride } : {}),
          ...(allWorkersFlag ? { 'all-workers': true } : {}),
          ...(allowBehindFlag ? { 'allow-behind': true } : {}),
          ...(consoleUrlFlag ? { url: consoleUrlFlag } : {}),
          ...(consoleTokenFlag ? { token: consoleTokenFlag } : {}),
          ...(allowInsecureHttp ? { 'allow-insecure-http': true } : {}),
        },
        { dryRun: ctx.dryRun },
      )

      if (!pushRes.ok) {
        const failData = pushRes.data ?? {}
        if (failData.release && typeof failData.release === 'object') {
          release = sanitizeReleaseUrls(failData.release as ReleaseRecord)
        }
        if (!siteUrlFlag && typeof failData.deployed_url === 'string' && failData.deployed_url) {
          deployedUrl = sanitizeUrlForState(failData.deployed_url)
        }
        if (failData.verification && typeof failData.verification === 'object') {
          verificationData = sanitizeVerificationForState(failData.verification as Record<string, unknown>)
        }
        if (failData.retried_without_api_token === true) {
          retriedWithoutApiToken = true
        }

        // Case 0 (--all-workers partial deploy): primary succeeded, secondary worker(s) failed -> NEVER mark not_applied and NEVER mark shipped!
        if (
          shipState &&
          failData.deployed !== true &&
          (failData.primary_deployed === true ||
            failData.partial === true ||
            pushRes.code === 'DEPLOY_PARTIAL_ALL_WORKERS')
        ) {
          const workers = Array.isArray(failData.workers)
            ? (failData.workers as WorkerDeployStatus[]).map((w) => ({
                ...w,
                deployed_url: sanitizeUrlForState(w.deployed_url),
                ...(w.error_reason
                  ? { error_reason: redactShipText(w.error_reason, secretsToRedact) }
                  : {}),
              }))
            : undefined
          shipState.status = 'blocked_unknown'
          shipState.push.state = 'partial'
          shipState.push.primary_deployed = true
          shipState.push.workers = workers
          shipState.push.retried_without_api_token = retriedWithoutApiToken
          shipState.push.error_code = pushRes.code || 'DEPLOY_PARTIAL_ALL_WORKERS'
          shipState.last_failed_step = 'push'
          persistShipState()
          steps.push({
            step: 'push',
            command: 'project.deploy.push',
            status: 'failed',
            duration_ms: pushRes.durationMs,
            ok: false,
            exit_code: pushRes.exitCode,
            retryable: false,
            request_id: pushRes.requestId,
            run_id: pushRes.runId,
            error_code: 'DEPLOY_PARTIAL_ALL_WORKERS',
            error_reason: pushRes.reason,
          })
          return buildStepErrorResult({
            failedStep: 'push',
            code: 'DEPLOY_PARTIAL_ALL_WORKERS',
            reason: `project deploy ship partially deployed at step "push" (primary already deployed; refusing to re-submit primary): ${pushRes.reason}`,
            exitCode: pushRes.exitCode,
            verdict: 'inconclusive',
            retryable: false,
            hint:
              pushRes.hint ??
              'Inspect failed secondary worker(s) and deploy them explicitly with `--config <wrangler-config>`.',
          })
        }

        // Case 1: Push itself succeeded, only post-deploy `--verify` failed
        if (shipState && failData.deployed === true && release) {
          shipState.push = {
            state: 'applied',
            release,
            deployed_url: sanitizeUrlForState(deployedUrl),
            verified: false,
            retried_without_api_token: retriedWithoutApiToken,
            error_code: pushRes.code,
            read_back: null,
            verification: verificationData,
            primary_deployed: true,
          }
          shipState.last_failed_step = 'push'
          persistShipState()
          steps.push({
            step: 'push',
            command: 'project.deploy.push',
            status: 'failed',
            duration_ms: pushRes.durationMs,
            ok: false,
            exit_code: pushRes.exitCode,
            retryable: pushRes.retryable,
            request_id: pushRes.requestId,
            run_id: pushRes.runId,
            error_code: pushRes.code,
            error_reason: pushRes.reason,
          })
          return buildStepErrorResult({
            failedStep: 'push',
            code: pushRes.code || 'DEPLOY_VERIFY_FAILED',
            reason: `project deploy ship failed at step "push": ${pushRes.reason}`,
            exitCode: pushRes.exitCode,
            retryable: pushRes.retryable,
            hint: pushRes.hint,
          })
        }

        // Case 2: Ambiguous outcome (missing receipt or transient/timeout drop after upload started) -> read back!
        const isAmbiguousPushFailure =
          Boolean(shipState) &&
          (pushRes.code === 'WRANGLER_RECEIPT_MISSING' ||
            (pushRes.code === 'WRANGLER_DEPLOY_FAILED' &&
              (pushRes.retryable || failData.timed_out === true)) ||
            pushRes.code === 'STEP_EXCEPTION')

        if (shipState && isAmbiguousPushFailure) {
          const multiConfigs = getMultiWorkerConfigs(shipState)
          if (multiConfigs.length > 1) {
            const mrb = readBackAllWorkersShipDeployment(
              dir,
              env,
              multiConfigs,
              shipState.provider_message,
              secretsToRedact,
            )
            shipState.push.read_back = mrb.primary
            shipState.push.workers = mrb.workers
            if (mrb.kind === 'all_found') {
              const reconciled = reconcilePushFromReadBack(mrb.primary, shipState, {
                workers: mrb.workers,
              })
              notices.push(
                `Push response was lost (${pushRes.code}), and provider read-back confirmed all workers deployed (primary version "${reconciled.provider_version_id ?? 'unknown'}"); skipped duplicate upload.`,
              )
              const verifyErr = await verifyRecoveredPush()
              if (verifyErr) return verifyErr
              const pushSummary = {
                deployed: true,
                simulated: false,
                recovered_via_readback: true,
                release_id: reconciled.release_id,
                provider_version_id: reconciled.provider_version_id ?? null,
                deployed_url: sanitizeUrlForState(deployedUrl),
                verified: shipState.push.verified,
                retried_without_api_token: retriedWithoutApiToken,
              }
              shipState.steps.push = {
                status: 'passed',
                request_id: pushRes.requestId,
                run_id: pushRes.runId,
                summary: pushSummary,
              }
              persistShipState()
              steps.push({
                step: 'push',
                command: 'project.deploy.push',
                status: 'passed',
                duration_ms: pushRes.durationMs,
                ok: true,
                exit_code: 0,
                request_id: pushRes.requestId,
                run_id: pushRes.runId,
                verdict: 'passed',
                summary: pushSummary,
              })
              pushHandled = true
            } else if (mrb.kind === 'partial') {
              shipState.push.state = 'partial'
              shipState.push.primary_deployed = true
              shipState.push.error_code = 'DEPLOY_PARTIAL_ALL_WORKERS'
              shipState.status = 'blocked_unknown'
              shipState.last_failed_step = 'push'
              persistShipState()
              const summary = formatWorkersSummary(mrb.workers)
              steps.push({
                step: 'push',
                command: 'project.deploy.push',
                status: 'failed',
                duration_ms: pushRes.durationMs,
                ok: false,
                exit_code: EXIT_CODES.EXECUTION_FAILED,
                retryable: false,
                request_id: pushRes.requestId,
                run_id: pushRes.runId,
                error_code: 'DEPLOY_PARTIAL_ALL_WORKERS',
                error_reason: `Push response was lost (${pushRes.code}) and read-back shows partial multi-worker deployment (deployed: [${summary.succeeded}]; incomplete/failed: [${summary.incomplete}]).`,
              })
              return buildStepErrorResult({
                failedStep: 'push',
                code: 'DEPLOY_PARTIAL_ALL_WORKERS',
                reason: `Push response was lost (${pushRes.code}) and read-back confirmed primary worker deployed [${summary.succeeded}], while secondary worker(s) are incomplete/failed [${summary.incomplete}]. Automatic re-submit is blocked.`,
                exitCode: EXIT_CODES.EXECUTION_FAILED,
                verdict: 'inconclusive',
                retryable: false,
                hint: `Inspect and deploy failed secondary worker(s) explicitly with \`--config <wrangler-config>\`.`,
              })
            } else if (mrb.kind === 'unknown') {
              shipState.push.state = 'unknown'
              shipState.push.error_code = 'DEPLOY_SHIP_OUTCOME_UNKNOWN'
              shipState.status = 'blocked_unknown'
              shipState.last_failed_step = 'push'
              persistShipState()
              steps.push({
                step: 'push',
                command: 'project.deploy.push',
                status: 'failed',
                duration_ms: pushRes.durationMs,
                ok: false,
                exit_code: EXIT_CODES.EXECUTION_FAILED,
                retryable: false,
                request_id: pushRes.requestId,
                run_id: pushRes.runId,
                error_code: 'DEPLOY_SHIP_OUTCOME_UNKNOWN',
                error_reason: `Push response was lost (${pushRes.code}) and multi-worker read-back is inconclusive (${mrb.reason}).`,
              })
              return buildStepErrorResult({
                failedStep: 'push',
                code: 'DEPLOY_SHIP_OUTCOME_UNKNOWN',
                reason: `Push response was lost (${pushRes.code}) and multi-worker read-back is inconclusive (${mrb.reason}). Remote state is unknown; automatic re-submit is blocked.`,
                exitCode: EXIT_CODES.EXECUTION_FAILED,
                verdict: 'inconclusive',
                retryable: false,
              })
            } else {
              shipState.push.state = 'not_applied'
              shipState.push.error_code = pushRes.code
              shipState.last_failed_step = 'push'
              persistShipState()
              steps.push({
                step: 'push',
                command: 'project.deploy.push',
                status: 'failed',
                duration_ms: pushRes.durationMs,
                ok: false,
                exit_code: pushRes.exitCode,
                retryable: true,
                request_id: pushRes.requestId,
                run_id: pushRes.runId,
                error_code: pushRes.code,
                error_reason: pushRes.reason,
              })
              return buildStepErrorResult({
                failedStep: 'push',
                code: pushRes.code || 'DEPLOY_SHIP_PUSH_FAILED',
                reason: `project deploy ship failed at step "push" (read-back confirmed remote was not updated): ${pushRes.reason}`,
                exitCode: pushRes.exitCode,
                retryable: true,
                hint: pushRes.hint,
              })
            }
          } else {
            const rb = readBackShipDeployment(
              dir,
              env,
              configOverride,
              shipState.provider_message,
              secretsToRedact,
            )
            shipState.push.read_back = rb
            if (rb.status === 'found') {
              const reconciled = reconcilePushFromReadBack(rb)
              notices.push(
                `Push response was lost (${pushRes.code}), but provider read-back confirmed deployment "${reconciled.provider_version_id ?? 'unknown'}" for operation ${shipState.operation_id}; skipped duplicate upload.`,
              )
              const verifyErr = await verifyRecoveredPush()
              if (verifyErr) return verifyErr
              const pushSummary = {
                deployed: true,
                simulated: false,
                recovered_via_readback: true,
                release_id: reconciled.release_id,
                provider_version_id: reconciled.provider_version_id ?? null,
                deployed_url: sanitizeUrlForState(deployedUrl),
                verified: shipState.push.verified,
                retried_without_api_token: retriedWithoutApiToken,
              }
              shipState.steps.push = {
                status: 'passed',
                request_id: pushRes.requestId,
                run_id: pushRes.runId,
                summary: pushSummary,
              }
              persistShipState()
              steps.push({
                step: 'push',
                command: 'project.deploy.push',
                status: 'passed',
                duration_ms: pushRes.durationMs,
                ok: true,
                exit_code: 0,
                request_id: pushRes.requestId,
                run_id: pushRes.runId,
                verdict: 'passed',
                summary: pushSummary,
              })
              pushHandled = true
            } else if (rb.status === 'unavailable') {
              shipState.push.state = 'unknown'
              shipState.push.error_code = 'DEPLOY_SHIP_OUTCOME_UNKNOWN'
              shipState.status = 'blocked_unknown'
              shipState.last_failed_step = 'push'
              persistShipState()
              steps.push({
                step: 'push',
                command: 'project.deploy.push',
                status: 'failed',
                duration_ms: pushRes.durationMs,
                ok: false,
                exit_code: EXIT_CODES.EXECUTION_FAILED,
                retryable: false,
                request_id: pushRes.requestId,
                run_id: pushRes.runId,
                error_code: 'DEPLOY_SHIP_OUTCOME_UNKNOWN',
                error_reason: `Push response was lost (${pushRes.code}) and provider read-back is unavailable (${rb.reason}).`,
              })
              return buildStepErrorResult({
                failedStep: 'push',
                code: 'DEPLOY_SHIP_OUTCOME_UNKNOWN',
                reason: `Push response was lost (${pushRes.code}) and provider read-back is unavailable (${rb.reason}). Remote state is unknown; automatic re-submit is blocked.`,
                exitCode: EXIT_CODES.EXECUTION_FAILED,
                verdict: 'inconclusive',
                retryable: false,
                hint: `Inspect remote deployment status (tag "${shipState.provider_message}") before running \`aisaaskit project deploy ship --env ${env} --resume ${shipState.operation_id}\`.`,
              })
            } else {
              // Confirmed not_found -> did not land remotely
              shipState.push.state = 'not_applied'
              shipState.push.error_code = pushRes.code
              shipState.last_failed_step = 'push'
              persistShipState()
              steps.push({
                step: 'push',
                command: 'project.deploy.push',
                status: 'failed',
                duration_ms: pushRes.durationMs,
                ok: false,
                exit_code: pushRes.exitCode,
                retryable: true,
                request_id: pushRes.requestId,
                run_id: pushRes.runId,
                error_code: pushRes.code,
                error_reason: pushRes.reason,
              })
              return buildStepErrorResult({
                failedStep: 'push',
                code: pushRes.code || 'DEPLOY_SHIP_PUSH_FAILED',
                reason: `project deploy ship failed at step "push" (read-back confirmed remote was not updated): ${pushRes.reason}`,
                exitCode: pushRes.exitCode,
                retryable: true,
                hint: pushRes.hint,
              })
            }
          }
        }

        // Case 3: Definite pre-submit or non-transient failure
        if (!pushHandled) {
          if (shipState) {
            shipState.push.state = 'not_applied'
            shipState.push.error_code = pushRes.code
            shipState.last_failed_step = 'push'
            persistShipState()
          }
          steps.push({
            step: 'push',
            command: 'project.deploy.push',
            status: 'failed',
            duration_ms: pushRes.durationMs,
            ok: false,
            exit_code: pushRes.exitCode,
            retryable: pushRes.retryable,
            request_id: pushRes.requestId,
            run_id: pushRes.runId,
            error_code: pushRes.code,
            error_reason: pushRes.reason,
          })
          return buildStepErrorResult({
            failedStep: 'push',
            code: pushRes.code || 'DEPLOY_SHIP_PUSH_FAILED',
            reason: `project deploy ship failed at step "push": ${pushRes.reason}`,
            exitCode: pushRes.exitCode,
            retryable: pushRes.retryable,
            hint: pushRes.hint,
          })
        }
      } else {
        const pData = (pushRes.result.envelope.data ?? {}) as Record<string, unknown>
        simulated = Boolean(pData.simulated)
        retriedWithoutApiToken = Boolean(pData.retried_without_api_token)
        if (pData.release && typeof pData.release === 'object') {
          release = sanitizeReleaseUrls(pData.release as ReleaseRecord)
        }
        if (!siteUrlFlag && typeof pData.deployed_url === 'string' && pData.deployed_url) {
          deployedUrl = sanitizeUrlForState(pData.deployed_url)
        }
        if (pData.verification && typeof pData.verification === 'object') {
          verificationData = sanitizeVerificationForState(pData.verification as Record<string, unknown>)
        }
        const pushWorkers = Array.isArray(pData.workers)
          ? (pData.workers as WorkerDeployStatus[]).map((w) => ({
              ...w,
              deployed_url: sanitizeUrlForState(w.deployed_url),
            }))
          : undefined
        const pushSummary = {
          deployed: Boolean(pData.deployed),
          simulated,
          release_id: release?.release_id ?? null,
          provider_version_id: release?.provider_version_id ?? null,
          deployed_url: sanitizeUrlForState(deployedUrl),
          verified: verificationData ? Boolean(verificationData.verified) : null,
          retried_without_api_token: retriedWithoutApiToken,
        }
        if (shipState) {
          shipState.push = {
            state: simulated ? 'not_applied' : 'applied',
            release,
            deployed_url: sanitizeUrlForState(deployedUrl),
            verified: !simulated && Boolean(verificationData?.verified ?? true),
            retried_without_api_token: retriedWithoutApiToken,
            error_code: null,
            read_back: null,
            verification: verificationData,
            primary_deployed: !simulated,
            ...(pushWorkers ? { workers: pushWorkers } : {}),
          }
          shipState.steps.push = {
            status: 'passed',
            request_id: pushRes.requestId,
            run_id: pushRes.runId,
            summary: pushSummary,
          }
          persistShipState()
        }
        steps.push({
          step: 'push',
          command: 'project.deploy.push',
          status: ctx.dryRun ? 'dry_run' : 'passed',
          duration_ms: pushRes.durationMs,
          ok: true,
          exit_code: pushRes.exitCode,
          request_id: pushRes.requestId,
          run_id: pushRes.runId,
          verdict: pushRes.result.envelope.verdict,
          summary: pushSummary,
        })
      }
    }

    // Step 4: project qa smoke
    if (skipSmoke || ctx.dryRun || simulated) {
      steps.push({
        step: 'smoke',
        command: 'project.qa.smoke',
        status: 'skipped',
        duration_ms: 0,
        ok: true,
        exit_code: 0,
        reason: skipSmoke ? 'skip_smoke_flag' : ctx.dryRun ? 'dry_run' : 'simulated',
      })
    } else if (shipState?.steps.smoke?.status === 'passed') {
      smokeData = shipState.steps.smoke.summary ?? null
      steps.push({
        step: 'smoke',
        command: 'project.qa.smoke',
        status: 'skipped',
        duration_ms: 0,
        ok: true,
        exit_code: 0,
        reused: true,
        request_id: shipState.steps.smoke.request_id,
        run_id: shipState.steps.smoke.run_id,
        reason: 'already_completed',
        summary: shipState.steps.smoke.summary,
      })
    } else {
      const smokeRes = await invokePipelineCommand('project.qa.smoke', {
        env,
        dir,
        ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
        ...(deployedUrl ? { url: deployedUrl } : {}),
        'allow-noindex': allowNoindexFlag,
        ...(allPagesFlag ? { 'all-pages': true } : {}),
      })
      if (!smokeRes.ok) {
        if (smokeRes.data) smokeData = smokeRes.data
        if (shipState) {
          shipState.last_failed_step = 'smoke'
          persistShipState()
        }
        steps.push({
          step: 'smoke',
          command: 'project.qa.smoke',
          status: 'failed',
          duration_ms: smokeRes.durationMs,
          ok: false,
          exit_code: smokeRes.exitCode,
          retryable: smokeRes.retryable,
          request_id: smokeRes.requestId,
          run_id: smokeRes.runId,
          error_code: smokeRes.code,
          error_reason: smokeRes.reason,
        })
        return buildStepErrorResult({
          failedStep: 'smoke',
          code: smokeRes.code || 'DEPLOY_SHIP_SMOKE_FAILED',
          reason: `project deploy ship failed at step "smoke": ${smokeRes.reason}`,
          exitCode: smokeRes.exitCode,
          retryable: smokeRes.retryable,
          hint: smokeRes.hint ?? 'Inspect the failing smoke checks and re-run after fixing.',
        })
      }
      smokeData = (smokeRes.result.envelope.data ?? {}) as Record<string, unknown>
      const cleanSmokeUrl = sanitizeUrlForState(
        typeof smokeData.url === 'string' ? smokeData.url : deployedUrl,
      )
      if (typeof smokeData.url === 'string' && cleanSmokeUrl) {
        smokeData = { ...smokeData, url: cleanSmokeUrl }
      }
      const smokeSummary = {
        url: cleanSmokeUrl,
        passed: Boolean(smokeData.passed),
        status_code: smokeData.status_code ?? null,
        total_pages: smokeData.total_pages ?? 1,
        failed_pages: smokeData.failed_pages ?? 0,
      }
      if (shipState) {
        shipState.steps.smoke = {
          status: 'passed',
          request_id: smokeRes.requestId,
          run_id: smokeRes.runId,
          summary: smokeSummary,
        }
        persistShipState()
      }
      steps.push({
        step: 'smoke',
        command: 'project.qa.smoke',
        status: 'passed',
        duration_ms: smokeRes.durationMs,
        ok: true,
        exit_code: smokeRes.exitCode,
        request_id: smokeRes.requestId,
        run_id: smokeRes.runId,
        verdict: smokeRes.result.envelope.verdict,
        summary: smokeSummary,
      })
    }

    // Step 4b: targeted post-deploy project qa walkthrough (default on production unless --skip-walkthrough, or opt-in via --walkthrough)
    if (shouldRunWalkthroughStep) {
      if (skipWalkthrough || ctx.dryRun || simulated) {
        steps.push({
          step: 'walkthrough',
          command: 'project.qa.walkthrough',
          status: 'skipped',
          duration_ms: 0,
          ok: true,
          exit_code: 0,
          reason: skipWalkthrough
            ? 'skip_walkthrough_flag'
            : ctx.dryRun
              ? 'dry_run'
              : 'simulated',
        })
      } else if (shipState?.steps.walkthrough?.status === 'passed') {
        walkthroughData = shipState.steps.walkthrough.summary ?? null
        steps.push({
          step: 'walkthrough',
          command: 'project.qa.walkthrough',
          status: 'skipped',
          duration_ms: 0,
          ok: true,
          exit_code: 0,
          reused: true,
          request_id: shipState.steps.walkthrough.request_id,
          run_id: shipState.steps.walkthrough.run_id,
          reason: 'already_completed',
          summary: shipState.steps.walkthrough.summary,
        })
      } else {
        const wtRes = await invokePipelineCommand('project.qa.walkthrough', {
          env,
          dir,
          'affected-by': 'latest',
          ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
          ...(deployedUrl ? { url: deployedUrl } : {}),
        })
        if (!wtRes.ok) {
          if (wtRes.data) walkthroughData = wtRes.data
          if (shipState) {
            shipState.last_failed_step = 'walkthrough'
            persistShipState()
          }
          steps.push({
            step: 'walkthrough',
            command: 'project.qa.walkthrough',
            status: 'failed',
            duration_ms: wtRes.durationMs,
            ok: false,
            exit_code: wtRes.exitCode,
            retryable: wtRes.retryable,
            request_id: wtRes.requestId,
            run_id: wtRes.runId,
            error_code: wtRes.code,
            error_reason: wtRes.reason,
          })
          return buildStepErrorResult({
            failedStep: 'walkthrough',
            code: wtRes.code || 'DEPLOY_SHIP_WALKTHROUGH_FAILED',
            reason: `project deploy ship failed at step "walkthrough": ${wtRes.reason}`,
            exitCode: wtRes.exitCode,
            retryable: wtRes.retryable,
            hint:
              wtRes.hint ??
              'Inspect the failing walkthrough checks or pass --skip-walkthrough to bypass.',
          })
        }
        walkthroughData = (wtRes.result.envelope.data ?? {}) as Record<string, unknown>
        const walkthroughSummary: Record<string, unknown> = {
          url: sanitizeUrlForState(
            typeof walkthroughData.url === 'string' ? walkthroughData.url : deployedUrl,
          ),
          passed: Boolean(walkthroughData.passed ?? true),
          affected_by: 'latest',
        }
        if (shipState) {
          shipState.steps.walkthrough = {
            status: 'passed',
            request_id: wtRes.requestId,
            run_id: wtRes.runId,
            summary: walkthroughSummary,
          }
          shipState.last_failed_step = null
          persistShipState()
        }
        steps.push({
          step: 'walkthrough',
          command: 'project.qa.walkthrough',
          status: 'passed',
          duration_ms: wtRes.durationMs,
          ok: true,
          exit_code: wtRes.exitCode,
          request_id: wtRes.requestId,
          run_id: wtRes.runId,
          verdict: wtRes.result.envelope.verdict,
          summary: walkthroughSummary,
        })
      }
    }

    // Step 5: project register
    if (skipRegister || simulated || env === 'local') {
      steps.push({
        step: 'register',
        command: 'project.register',
        status: 'skipped',
        duration_ms: 0,
        ok: true,
        exit_code: 0,
        reason: skipRegister ? 'skip_register_flag' : simulated ? 'simulated' : 'local_env',
      })
    } else if (shipState?.steps.register?.status === 'passed') {
      registrationData = shipState.steps.register.summary ?? null
      steps.push({
        step: 'register',
        command: 'project.register',
        status: 'skipped',
        duration_ms: 0,
        ok: true,
        exit_code: 0,
        reused: true,
        request_id: shipState.steps.register.request_id,
        run_id: shipState.steps.register.run_id,
        reason: 'already_completed',
        summary: shipState.steps.register.summary,
      })
    } else {
      const regRes = await invokePipelineCommand(
        'project.register',
        {
          env,
          dir,
          ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
          ...(consoleUrlFlag ? { url: consoleUrlFlag } : {}),
          ...(consoleTokenFlag ? { token: consoleTokenFlag } : {}),
          ...(allowInsecureHttp ? { 'allow-insecure-http': true } : {}),
        },
        { dryRun: ctx.dryRun },
      )
      if (!regRes.ok) {
        if (shipState) {
          shipState.last_failed_step = 'register'
          persistShipState()
        }
        steps.push({
          step: 'register',
          command: 'project.register',
          status: 'failed',
          duration_ms: regRes.durationMs,
          ok: false,
          exit_code: regRes.exitCode,
          retryable: regRes.retryable,
          request_id: regRes.requestId,
          run_id: regRes.runId,
          error_code: regRes.code,
          error_reason: regRes.reason,
        })
        return buildStepErrorResult({
          failedStep: 'register',
          code: regRes.code || 'DEPLOY_SHIP_REGISTER_FAILED',
          reason: `project deploy ship failed at step "register": ${regRes.reason}`,
          exitCode: regRes.exitCode,
          retryable: regRes.retryable,
          hint: regRes.hint ?? 'Fix Console authentication/registration and re-run to complete register without re-pushing.',
        })
      }
      registrationData = (regRes.result.envelope.data ?? {}) as Record<string, unknown>
      const regSummary = {
        registered: Boolean(registrationData.registered),
        project_id: registrationData.project_id ?? resolvedProjectId,
        env,
      }
      if (shipState) {
        shipState.steps.register = {
          status: 'passed',
          request_id: regRes.requestId,
          run_id: regRes.runId,
          summary: regSummary,
        }
        persistShipState()
      }
      steps.push({
        step: 'register',
        command: 'project.register',
        status: ctx.dryRun ? 'dry_run' : 'passed',
        duration_ms: regRes.durationMs,
        ok: true,
        exit_code: regRes.exitCode,
        request_id: regRes.requestId,
        run_id: regRes.runId,
        verdict: regRes.result.envelope.verdict,
        summary: regSummary,
      })
    }

    const shipped = !ctx.dryRun && !simulated && Boolean(release)
    if (shipState && shipped) {
      shipState.status = 'completed'
      shipState.last_failed_step = null
      persistShipState()
    }
    return okResult(DEPLOY_SHIP_SPEC.id, buildShipPayload(null, shipped), {
      verdict: ctx.dryRun || simulated ? 'inconclusive' : 'passed',
      notices: notices.map((n) => redactShipText(n, secretsToRedact)),
      runId: workflowRunId,
    })
  } finally {
    shipLock?.release()
  }
}
