import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import {
  EXIT_CODES,
  ReleaseRecordSchema,
  TargetEnvSchema,
  type ReleaseRecord,
  type TargetEnv,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { CliExecutionError, okResult, type CommandResult } from '../../../core/envelope.js'
import { resolveAllWranglerConfigPaths } from '../../../core/project-paths.js'
import type { CommandContext } from '../../../core/registry.js'
import {
  assertWranglerInstalled,
  createWranglerNotInstalledError,
  isWranglerMissingResult,
  runWranglerWithAuthFallback,
} from '../../../core/wrangler.js'
import { resolveControlPlaneCredentials } from '../../../core/console-client.js'
import {
  formatWranglerErrorTail,
  getWranglerExplicitEnvPreflightWarning,
  inspectWranglerEnvironments,
} from '../env/index.js'
import type { AnnotatedRemoteWorkerDeployment } from './types.js'
import {
  DEPLOY_RELEASES_SPEC,
  DEPLOY_ROLLBACK_SPEC,
  DEPLOY_STATUS_SPEC,
} from './specs.js'
import {
  loadLocalReleases,
  readConfiguredProjectMeta,
  validateProductionApprovalToken,
} from './shared.js'
import { fetchDashboardReleases, tryRecordReleaseToDashboard } from './console.js'
import {
  fetchRemoteWorkerDeployments,
  isTransientWranglerDeployError,
  resolveWranglerDeploymentTarget,
  resolveWranglerDeployTimeoutMs,
} from './wrangler.js'

export async function handleDeployRollback(ctx: CommandContext): Promise<CommandResult> {
  const env = ctx.env
  if (!env) {
    throw new CliExecutionError({
      code: 'MISSING_REQUIRED_ENV',
      category: 'args',
      reason: 'project deploy rollback requires explicit --env <local|sandbox|production>.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const configOverride = getStringFlag(ctx.flags, 'config')
  if (configOverride && !existsSync(resolve(dir, configOverride))) {
    throw new CliExecutionError({
      code: 'WRANGLER_CONFIG_NOT_FOUND',
      category: 'args',
      reason: `Explicit --config "${configOverride}" does not exist under "${dir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const releases = loadLocalReleases(dir)
  const envReleases = releases.filter((r) => r.env === env)
  const requestedRelease = getStringFlag(ctx.flags, 'release')
  const target = requestedRelease
    ? envReleases.find((r) => r.release_id === requestedRelease)
    : envReleases.length >= 2
      ? envReleases[envReleases.length - 2]
      : undefined

  if (!target) {
    throw new CliExecutionError({
      code: 'ROLLBACK_TARGET_NOT_FOUND',
      category: 'args',
      reason: requestedRelease
        ? `Release "${requestedRelease}" not found for env "${env}".`
        : `No previous release available to roll back to in env "${env}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const approvalToken =
    getStringFlag(ctx.flags, 'approval-token') ?? process.env.AISAAS_DEPLOY_APPROVAL_TOKEN
  if (env === 'production' && !ctx.dryRun) {
    const approvalCheck = validateProductionApprovalToken(approvalToken)
    if (!approvalCheck.ok) {
      if (approvalCheck.reason === 'missing') {
        throw new CliExecutionError({
          code: 'PRODUCTION_APPROVAL_REQUIRED',
          category: 'authorization',
          reason: 'Production rollback requires explicit approval token (--approval-token).',
          exitCode: EXIT_CODES.AWAITING_AUTH,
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
      })
    }
  }

  const wranglerTarget = resolveWranglerDeploymentTarget(dir, env, configOverride)
  const rollbackVersionId =
    target.provider_version_id && !target.provider_version_id.startsWith('cf-')
      ? target.provider_version_id
      : null
  const rollbackArgs = [
    'rollback',
    ...(rollbackVersionId ? [rollbackVersionId] : []),
    ...wranglerTarget.envArgs,
    '--yes',
  ]

  if (!ctx.dryRun) {
    assertWranglerInstalled(dir)
    const rollbackRes = runWranglerWithAuthFallback(rollbackArgs, {
      cwd: dir,
      timeoutMs: resolveWranglerDeployTimeoutMs(),
    })
    if ((rollbackRes.error || rollbackRes.status !== 0) && isWranglerMissingResult(rollbackRes)) {
      const tail = `${rollbackRes.stdout}\n${rollbackRes.stderr}`.trim().slice(-1500)
      throw createWranglerNotInstalledError(dir, rollbackRes.error?.message ?? tail)
    }
    if (rollbackRes.error || rollbackRes.status !== 0) {
      const formattedTail = formatWranglerErrorTail(rollbackRes.stdout, rollbackRes.stderr)
      throw new CliExecutionError({
        code: 'WRANGLER_ROLLBACK_FAILED',
        category: 'remote',
        reason: `wrangler rollback failed for "${env}" (exit ${rollbackRes.status ?? 'error'}): ${formattedTail || rollbackRes.error?.message || 'unknown error'}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable: isTransientWranglerDeployError(
          `${rollbackRes.stdout}\n${rollbackRes.stderr}`,
          rollbackRes.error,
        ),
        data: {
          env,
          target_release_id: target.release_id,
          target_provider_version_id: rollbackVersionId,
          command: rollbackRes.command.join(' '),
          retried_without_api_token: rollbackRes.retriedWithoutApiToken,
          output_tail: formattedTail,
        },
      })
    }

    const rollbackReleaseId = `rel-${env}-rb-${createHash('sha256')
      .update(`${target.release_id}:${rollbackVersionId ?? ''}:${Date.now()}`)
      .digest('hex')
      .slice(0, 8)}`
    const rollbackRelease: ReleaseRecord = ReleaseRecordSchema.parse({
      release_id: rollbackReleaseId,
      project_id: target.project_id,
      env,
      commit_sha: target.commit_sha,
      artifact_digest: target.artifact_digest,
      ...(rollbackVersionId
        ? { provider_version_id: rollbackVersionId }
        : target.provider_version_id
          ? { provider_version_id: target.provider_version_id }
          : {}),
      ...(target.deployed_url ? { deployed_url: target.deployed_url } : {}),
      ...(target.build_proof_digest ? { build_proof_digest: target.build_proof_digest } : {}),
      deployed_at: new Date().toISOString(),
    })

    const releasesFile = resolve(dir, '.aisaas', 'state', 'releases.json')
    mkdirSync(resolve(dir, '.aisaas', 'state'), { recursive: true })
    const existingReleases = loadLocalReleases(dir)
    existingReleases.push(rollbackRelease)
    writeFileSync(releasesFile, JSON.stringify(existingReleases, null, 2) + '\n', 'utf8')

    const explicitConsoleUrl = getStringFlag(ctx.flags, 'url')
    const explicitConsoleToken = getStringFlag(ctx.flags, 'token')
    const offlineSimTest =
      process.env.VITEST === 'true' &&
      process.env.AISAAS_DEPLOY_FORCE_EXEC !== '1' &&
      !explicitConsoleUrl
    let consoleSync: { sent: boolean; status?: number } = { sent: false }
    if (!offlineSimTest) {
      consoleSync = await tryRecordReleaseToDashboard({
        dir,
        release: rollbackRelease,
        env,
        ...(explicitConsoleUrl ? { baseUrl: explicitConsoleUrl } : {}),
        ...(explicitConsoleToken ? { token: explicitConsoleToken } : {}),
      })
    }

    const rollbackNotices = [
      'Code-only rollback: database restoration and billing reconciliation are never auto-executed.',
    ]
    if (rollbackRes.retriedWithoutApiToken) {
      rollbackNotices.push(
        'Automatically retried `wrangler rollback` without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
      )
    }

    return okResult(
      DEPLOY_ROLLBACK_SPEC.id,
      {
        env,
        dry_run: false,
        executed: true,
        rolled_back_to: target.release_id,
        release_id: rollbackRelease.release_id,
        release: rollbackRelease,
        local_releases_updated: true,
        console_release_recorded: consoleSync.sent,
        target_commit_sha: target.commit_sha,
        target_provider_version_id: rollbackVersionId,
        command: rollbackRes.command.join(' '),
        retried_without_api_token: rollbackRes.retriedWithoutApiToken,
        database_rollback_executed: false,
      },
      {
        verdict: 'passed',
        notices: rollbackNotices,
      },
    )
  }

  return okResult(
    DEPLOY_ROLLBACK_SPEC.id,
    {
      env,
      dry_run: ctx.dryRun,
      rolled_back_to: target.release_id,
      target_commit_sha: target.commit_sha,
      target_provider_version_id: rollbackVersionId,
      planned_command: ['wrangler', ...rollbackArgs].join(' '),
      database_rollback_executed: false,
    },
    {
      verdict: 'passed',
      notices: [
        'Code-only rollback: database restoration and billing reconciliation are never auto-executed.',
      ],
    },
  )
}

export async function handleDeployStatus(ctx: CommandContext): Promise<CommandResult> {
  const explicitEnvRaw = getStringFlag(ctx.flags, 'env')
  const envRaw = explicitEnvRaw ?? 'sandbox'
  const parsedEnv = TargetEnvSchema.safeParse(envRaw)
  if (!parsedEnv.success) {
    throw new CliExecutionError({
      code: 'INVALID_ENV',
      category: 'args',
      reason: `Invalid --env "${envRaw}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const env = parsedEnv.data
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const configOverride = getStringFlag(ctx.flags, 'config')
  const { configPath, environments } = inspectWranglerEnvironments(dir, configOverride)
  const hasExplicitMultiEnv = environments.some(
    (e) => e.env === 'sandbox' || e.env === 'production',
  )
  const envSummary =
    environments.find((e) => e.env === env) ??
    (!hasExplicitMultiEnv ? (environments.find((e) => e.env === 'local') ?? null) : null)
  const allWranglerConfigs = resolveAllWranglerConfigPaths(dir)
  const secondaryWorkers = allWranglerConfigs
    .filter((c) => !configPath || resolve(c.absolute) !== resolve(configPath))
    .map((c) => {
      const secInspect = inspectWranglerEnvironments(dir, c.relative)
      const secMulti = secInspect.environments.some(
        (e) => e.env === 'sandbox' || e.env === 'production',
      )
      const secSummary =
        secInspect.environments.find((e) => e.env === env) ??
        (!secMulti ? (secInspect.environments.find((e) => e.env === 'local') ?? null) : null)
      return {
        wrangler_config: c.relative,
        worker_name: secSummary?.worker_name ?? null,
      }
    })
  const meta = readConfiguredProjectMeta(dir, env)
  const projectId = getStringFlag(ctx.flags, 'project') ?? meta.projectId
  const dashboardUrlFlag = getStringFlag(ctx.flags, 'url')
  const tokenFlag = getStringFlag(ctx.flags, 'token')
  const offlineSimTest =
    process.env.VITEST === 'true' && process.env.AISAAS_DEPLOY_FORCE_EXEC !== '1'

  let source: 'local' | 'dashboard_api' = 'local'
  let envReleases: ReleaseRecord[] = []
  if (dashboardUrlFlag && projectId) {
    source = 'dashboard_api'
    envReleases = await fetchDashboardReleases(dashboardUrlFlag, projectId, env, tokenFlag, {
      allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
    })
  } else {
    envReleases = loadLocalReleases(dir).filter(
      (r) => r.env === env && (!projectId || r.project_id === projectId),
    )
    if (envReleases.length === 0 && !offlineSimTest && projectId) {
      const creds = resolveControlPlaneCredentials(env === 'sandbox' ? 'sandbox' : 'production')
      if (creds.dashboardUrl && (tokenFlag ?? creds.token)) {
        try {
          envReleases = await fetchDashboardReleases(creds.dashboardUrl, projectId, env, tokenFlag)
          source = 'dashboard_api'
        } catch {
          // keep empty local status when Dashboard is unreachable
        }
      }
    }
  }

  const latest = envReleases.length > 0 ? envReleases[envReleases.length - 1] : null

  let healthCheck: { url: string; ok: boolean; status: number; latency_ms: number } | null = null
  const siteUrlArg = getStringFlag(ctx.flags, 'site-url')
  if (siteUrlArg) {
    const healthUrl = siteUrlArg.endsWith('/api/health')
      ? siteUrlArg
      : `${siteUrlArg.replace(/\/$/, '')}/api/health`
    const started = Date.now()
    try {
      const res = await fetch(healthUrl, {
        headers: { 'X-AISaaS-QA': '1' },
        signal: AbortSignal.timeout(10_000),
      })
      healthCheck = {
        url: healthUrl,
        ok: res.ok,
        status: res.status,
        latency_ms: Date.now() - started,
      }
    } catch {
      healthCheck = {
        url: healthUrl,
        ok: false,
        status: 0,
        latency_ms: Date.now() - started,
      }
    }
  }

  const status =
    healthCheck && !healthCheck.ok
      ? 'degraded'
      : latest
        ? 'deployed'
        : 'not_deployed'

  const statusNotices: string[] = []
  if (!explicitEnvRaw) {
    const envPreflightWarning = getWranglerExplicitEnvPreflightWarning(
      dir,
      undefined,
      configOverride,
    )
    if (envPreflightWarning) {
      statusNotices.push(
        `${envPreflightWarning.replace('--env was omitted.', '--env was omitted, defaulting project deploy status to "sandbox".')}`,
      )
    }
  }

  return okResult(
    DEPLOY_STATUS_SPEC.id,
    {
      env,
      source,
      project_id: projectId,
      wrangler_config: configPath ? relative(dir, configPath) : null,
      worker_name: envSummary?.worker_name ?? null,
      ...(secondaryWorkers.length > 0 ? { secondary_workers: secondaryWorkers } : {}),
      configured_domain: meta.domain,
      status,
      release_count: envReleases.length,
      latest_release: latest,
      resources: envSummary
        ? {
            d1_ids: envSummary.d1_ids,
            r2_buckets: envSummary.r2_buckets,
            kv_ids: envSummary.kv_ids,
            queues: envSummary.queues,
          }
        : null,
      health_check: healthCheck,
    },
    { notices: statusNotices },
  )
}

export async function handleDeployReleases(ctx: CommandContext): Promise<CommandResult> {
  const envRaw = getStringFlag(ctx.flags, 'env')
  let envFilter: TargetEnv | undefined
  if (envRaw !== undefined) {
    const parsed = TargetEnvSchema.safeParse(envRaw)
    if (!parsed.success) {
      throw new CliExecutionError({
        code: 'INVALID_ENV',
        category: 'args',
        reason: `Invalid --env "${envRaw}".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    envFilter = parsed.data
  }

  const remote = getBooleanFlag(ctx.flags, 'remote')
  const effectiveEnv: TargetEnv | undefined = remote ? (envFilter ?? 'sandbox') : envFilter
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const appFlag = getStringFlag(ctx.flags, 'project')
  const dashboardUrlFlag = getStringFlag(ctx.flags, 'url')
  const tokenFlag = getStringFlag(ctx.flags, 'token')
  const offlineSimTest =
    process.env.VITEST === 'true' && process.env.AISAAS_DEPLOY_FORCE_EXEC !== '1'
  const defaultLimit = remote ? 10 : 20
  const limitRaw = getStringFlag(ctx.flags, 'limit')
  const limit = limitRaw !== undefined ? Number(limitRaw) : defaultLimit
  const maxItems = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : defaultLimit

  let source: 'local' | 'dashboard_api' = 'local'
  let allReleases: ReleaseRecord[]
  const localAllReleases = loadLocalReleases(dir)

  if (dashboardUrlFlag) {
    const meta = readConfiguredProjectMeta(dir, effectiveEnv ?? 'production')
    const projectId = appFlag ?? meta.projectId
    if (!projectId) {
      throw new CliExecutionError({
        code: 'MISSING_PROJECT_ID',
        category: 'args',
        reason: 'project deploy releases with --url requires --project <project_id> (or aisaas.config.ts).',
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    source = 'dashboard_api'
    allReleases = await fetchDashboardReleases(
      dashboardUrlFlag,
      projectId,
      effectiveEnv ?? 'production',
      tokenFlag,
      { allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http') },
    )
  } else {
    allReleases = localAllReleases
    if (allReleases.length === 0 && !offlineSimTest) {
      const targetEnv = effectiveEnv ?? 'production'
      const creds = resolveControlPlaneCredentials(
        targetEnv === 'sandbox' ? 'sandbox' : 'production',
      )
      const meta = readConfiguredProjectMeta(dir, targetEnv)
      const projectId = appFlag ?? meta.projectId
      if (creds.dashboardUrl && (tokenFlag ?? creds.token) && projectId) {
        try {
          allReleases = await fetchDashboardReleases(
            creds.dashboardUrl,
            projectId,
            targetEnv,
            tokenFlag,
          )
          source = 'dashboard_api'
        } catch {
          // keep local empty fallback
        }
      }
    }
  }

  const filtered = allReleases
    .filter((r) => (!effectiveEnv || r.env === effectiveEnv) && (!appFlag || r.project_id === appFlag))
    .sort((a, b) => Date.parse(b.deployed_at) - Date.parse(a.deployed_at))

  const releases = filtered.slice(0, maxItems)

  if (!remote) {
    return okResult(
      DEPLOY_RELEASES_SPEC.id,
      {
        source,
        project_id: appFlag ?? null,
        env: envFilter ?? 'all',
        total: filtered.length,
        count: releases.length,
        releases,
      },
      { jsonlItems: releases },
    )
  }

  const targetEnv = effectiveEnv!
  const meta = readConfiguredProjectMeta(dir, targetEnv)
  const configOverride = getStringFlag(ctx.flags, 'config')
  const remoteResult = fetchRemoteWorkerDeployments(dir, targetEnv, configOverride)
  const rawRemoteWindow = remoteResult.deployments.slice(0, maxItems)
  const activeRemote =
    remoteResult.deployments.find((d) => d.active) ?? remoteResult.deployments[0] ?? null
  const latestRemoteVersionId = activeRemote?.version_id ?? null

  const localEnvReleases = localAllReleases
    .filter((r) => r.env === targetEnv && (!appFlag || r.project_id === appFlag))
    .sort((a, b) => Date.parse(b.deployed_at) - Date.parse(a.deployed_at))
  const latestLocalRelease = localEnvReleases[0] ?? null
  const latestDashboardRelease = source === 'dashboard_api' ? (filtered[0] ?? null) : null

  // Combine local + Dashboard releases (newest first) to match version_id / provider_version_id
  const combinedKnownReleases: ReleaseRecord[] = [...localEnvReleases, ...filtered].sort(
    (a, b) => Date.parse(b.deployed_at) - Date.parse(a.deployed_at),
  )
  const releaseIdByVersionId = new Map<string, string>()
  for (const rel of combinedKnownReleases) {
    const verId = rel.provider_version_id?.trim()
    if (verId && !releaseIdByVersionId.has(verId)) {
      releaseIdByVersionId.set(verId, rel.release_id)
    }
  }

  const remoteDeployments: AnnotatedRemoteWorkerDeployment[] = rawRemoteWindow.map((d) => {
    const matchedReleaseId =
      (d.version_id ? releaseIdByVersionId.get(d.version_id) : undefined) ??
      releaseIdByVersionId.get(d.id) ??
      null
    return {
      ...d,
      recorded: matchedReleaseId !== null,
      matched_release_id: matchedReleaseId,
    }
  })

  const unrecordedRemoteDeployments = remoteDeployments
    .filter((d) => !d.recorded)
    .map((d) => d.version_id ?? d.id)
    .filter((v): v is string => Boolean(v))
  const unrecordedRemoteCount = unrecordedRemoteDeployments.length
  const windowDriftDetected = unrecordedRemoteCount > 0

  let referenceRelease: ReleaseRecord | null = latestLocalRelease
  if (latestDashboardRelease) {
    if (!referenceRelease) {
      referenceRelease = latestDashboardRelease
    } else {
      const localTs = Date.parse(referenceRelease.deployed_at)
      const dashTs = Date.parse(latestDashboardRelease.deployed_at)
      if (Number.isFinite(dashTs) && (!Number.isFinite(localTs) || dashTs > localTs)) {
        referenceRelease = latestDashboardRelease
      }
    }
  }
  const referenceVersionId = referenceRelease?.provider_version_id ?? null

  let inSync: boolean | null = null
  let driftDetected = false
  const notices: string[] = []
  if (!envFilter) {
    const envPreflightWarning = getWranglerExplicitEnvPreflightWarning(
      dir,
      undefined,
      configOverride,
    )
    if (envPreflightWarning) {
      notices.push(
        `${envPreflightWarning.replace('--env was omitted.', '--env was omitted, defaulting project deploy releases --remote to "sandbox".')}`,
      )
    }
  }

  if (remoteResult.retriedWithoutApiToken) {
    notices.push(
      'Automatically retried `wrangler deployments list` without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
    )
  }

  if (latestRemoteVersionId && referenceVersionId) {
    inSync = latestRemoteVersionId === referenceVersionId
    driftDetected = !inSync
    if (driftDetected) {
      notices.push(
        `Drift detected for "${targetEnv}": remote active version "${latestRemoteVersionId}" differs from recorded release "${referenceRelease!.release_id}" ("${referenceVersionId}").`,
      )
    }
  } else if (latestRemoteVersionId && !referenceRelease) {
    inSync = false
    driftDetected = true
    notices.push(
      `Drift detected for "${targetEnv}": remote Worker has active version "${latestRemoteVersionId}", but no matching release is recorded in local .aisaas/state/releases.json or AISaaS Console ledger.`,
    )
  } else if (!latestRemoteVersionId && referenceRelease) {
    inSync = false
    driftDetected = true
    notices.push(
      `Drift detected for "${targetEnv}": recorded release "${referenceRelease.release_id}" exists, but Wrangler returned no remote deployments.`,
    )
  } else if (latestRemoteVersionId && referenceRelease && !referenceVersionId) {
    inSync = null
    driftDetected = false
    notices.push(
      `Unable to verify version sync for "${targetEnv}": latest recorded release "${referenceRelease.release_id}" has no provider_version_id.`,
    )
  }

  if (windowDriftDetected) {
    notices.push(
      `Window drift warning for "${targetEnv}": ${unrecordedRemoteCount} unrecorded remote deployment(s) in inspected window (${unrecordedRemoteDeployments.join(', ')}) have no matching release record in local .aisaas/state/releases.json or AISaaS Console ledger.`,
    )
  }

  return okResult(
    DEPLOY_RELEASES_SPEC.id,
    {
      source: 'cloudflare_remote',
      ledger_source: source,
      remote: true,
      project_id: appFlag ?? meta.projectId ?? null,
      env: targetEnv,
      worker_name: remoteResult.workerName,
      executed_command: remoteResult.command,
      output_format: remoteResult.format,
      retried_without_api_token: remoteResult.retriedWithoutApiToken,
      auth_fallback_used: remoteResult.retriedWithoutApiToken,
      remote_total: remoteResult.deployments.length,
      remote_count: remoteDeployments.length,
      remote_deployments: remoteDeployments,
      unrecorded_remote_deployments: unrecordedRemoteDeployments,
      unrecorded_remote_count: unrecordedRemoteCount,
      latest_remote_version_id: latestRemoteVersionId,
      latest_local_release: latestLocalRelease,
      ...(latestDashboardRelease ? { latest_dashboard_release: latestDashboardRelease } : {}),
      in_sync: inSync,
      drift_detected: driftDetected,
      window_drift_detected: windowDriftDetected,
      total: filtered.length,
      count: releases.length,
      releases,
    },
    {
      verdict: driftDetected ? 'inconclusive' : 'passed',
      notices,
      jsonlItems: remoteDeployments,
    },
  )
}
