import { hostname } from 'node:os'
import {
  controlApiPath,
  EXIT_CODES,
  projectApiPath,
  ReleaseRecordSchema,
  type ReleaseRecord,
  type TargetEnv,
} from '@aisaaskit/contracts'
import { type FlagValue } from '../../../core/argv.js'
import { authRequiredError } from '../../../core/auth-required.js'
import {
  formatPlanOrCreditGateError,
  readSavedProductionControlPlaneCredentials,
  resolveConsoleConnection,
} from '../../../core/console-client.js'
import { CLI_VERSION } from '../../../core/constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../../../core/context-store.js'
import { CliExecutionError } from '../../../core/envelope.js'
import { getGitHeadSha } from '../../../core/git.js'
import { resolveControlPlaneCredentials } from '../../../core/console-client.js'
import { createConsoleAuthHttpError } from '../../../core/console-client.js'
import {
  DEFAULT_PRODUCTION_DEPLOY_LOCK_TTL_SECONDS,
  type AcquiredDeployCloudLock,
} from './types.js'
import { validateControlledHost2pcProductionContext } from './shared.js'

export async function acquireProductionDeployCloudLock(params: {
  projectId: string
  env: TargetEnv
  planId: string
  commitSha: string
  dir: string
  flags: Record<string, FlagValue>
  consoleEnv?: 'sandbox' | 'production'
  fetchImpl?: typeof fetch
  envVars?: NodeJS.ProcessEnv
  hostKeyFilePath?: string
}): Promise<{
  lock: AcquiredDeployCloudLock | null
  notice?: string
}> {
  if (params.env !== 'production') {
    return { lock: null }
  }

  const envVars = params.envVars ?? process.env
  const lockKey = `deploy:${params.projectId}:production`
  const isControlledHost2pcRequested =
    typeof envVars.AISAAS_HOST_2PC_CONTROLLED_DEPLOY === 'string' &&
    envVars.AISAAS_HOST_2PC_CONTROLLED_DEPLOY.trim() !== '' &&
    envVars.AISAAS_HOST_2PC_CONTROLLED_DEPLOY.trim() !== '0'
  const controlledHost2pc = validateControlledHost2pcProductionContext(envVars, {
    env: params.env,
    projectId: params.projectId,
    hostKeyFilePath: params.hostKeyFilePath,
  })
  if (isControlledHost2pcRequested && !controlledHost2pc.ok) {
    throw new CliExecutionError({
      code: 'FORGED_HOST_2PC_LOCK',
      category: 'authorization',
      reason: `Rejected invalid Host 2PC controlled production deploy context (${controlledHost2pc.reason}).`,
      exitCode: EXIT_CODES.AWAITING_AUTH,
      hint: 'Local AISAAS_HOST_2PC_* environment variables cannot authorize production deployment without a valid Console-verified lease.',
      data: {
        project_id: params.projectId,
        env: 'production',
        rejection_reason: controlledHost2pc.reason,
      },
    })
  }

  const conn = resolveConsoleConnection({
    targetEnv: 'production',
    ...(params.consoleEnv ? { consoleEnv: params.consoleEnv } : {}),
    flags: params.flags,
    cwd: params.dir,
    processEnv: envVars,
    allowMissing: true,
  })
  const baseUrl = (conn.baseUrl || '').trim()
  const token = (conn.token || '').trim()

  if (controlledHost2pc.ok) {
    if (!baseUrl || !token) {
      return {
        lock: null,
        notice: `Using host-managed cloud deploy lock "${lockKey}" (fencing_token=${controlledHost2pc.fencingToken}).`,
      }
    }
    const safeBaseUrl = assertSecureConsoleUrl(baseUrl, {
      allowInsecureHttp: Boolean(conn.allowInsecureHttp),
    })
    const activeWorkspace =
      conn.workspaceId ??
      resolveActiveWorkspaceId(undefined, {
        contextName: conn.contextName,
      })
    const verifyHeaders: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
      ...(activeWorkspace ? { 'X-Workspace-Id': activeWorkspace } : {}),
    }
    const fetchFn = params.fetchImpl ?? fetch
    const lockQuery = new URLSearchParams({
      prefix: controlledHost2pc.lockKey,
      project_id: params.projectId,
      active: 'true',
    })
    let verifyRes: Response
    try {
      verifyRes = await fetchFn(
        `${safeBaseUrl}${controlApiPath('/locks')}?${lockQuery.toString()}`,
        {
          method: 'GET',
          headers: verifyHeaders,
          signal: AbortSignal.timeout(10_000),
        },
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new CliExecutionError({
        code: 'FORGED_HOST_2PC_LOCK',
        category: 'authorization',
        reason: `Controlled Host 2PC cloud deploy lock verification failed: could not reach Console ${controlApiPath('/locks')} (${msg}).`,
        exitCode: EXIT_CODES.AWAITING_AUTH,
        hint: 'Controlled Host 2PC production deployments must hold a live, Console-verified cloud deploy lock lease.',
        data: {
          lock_key: controlledHost2pc.lockKey,
          lease_id: controlledHost2pc.leaseId,
          fencing_token: controlledHost2pc.fencingToken,
          project_id: params.projectId,
        },
      })
    }

    if (!verifyRes.ok) {
      throw new CliExecutionError({
        code: 'FORGED_HOST_2PC_LOCK',
        category: 'authorization',
        reason: `Controlled Host 2PC cloud deploy lock verification failed: Console ${controlApiPath('/locks')} returned HTTP ${verifyRes.status}.`,
        exitCode: EXIT_CODES.AWAITING_AUTH,
        hint: 'Controlled Host 2PC production deployments must hold a live, Console-verified cloud deploy lock lease.',
        data: {
          lock_key: controlledHost2pc.lockKey,
          lease_id: controlledHost2pc.leaseId,
          fencing_token: controlledHost2pc.fencingToken,
          project_id: params.projectId,
          http_status: verifyRes.status,
        },
      })
    }

    let verifyBody: Record<string, unknown> = {}
    try {
      const parsed = (await verifyRes.json()) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        verifyBody = parsed as Record<string, unknown>
      } else if (Array.isArray(parsed)) {
        verifyBody = { locks: parsed }
      }
    } catch {
      verifyBody = {}
    }
    const remoteLocks = Array.isArray(verifyBody.locks)
      ? verifyBody.locks
      : Array.isArray(verifyBody.data)
        ? verifyBody.data
        : []
    const nowMs = Date.now()
    const matchedLease = remoteLocks.find((item) => {
      if (!item || typeof item !== 'object') return false
      const rec = item as Record<string, unknown>
      if (rec.is_active === false || rec.released === true) return false
      if (typeof rec.expires_at === 'string' && rec.expires_at.trim()) {
        const expMs = Date.parse(rec.expires_at)
        if (Number.isFinite(expMs) && expMs <= nowMs) return false
      }
      const recKey = String(rec.lock_key ?? rec.resource_key ?? '').trim()
      const recLeaseId = String(rec.lease_id ?? '').trim()
      const recFencingToken = Number(rec.fencing_token)
      return (
        recKey === controlledHost2pc.lockKey &&
        recLeaseId === controlledHost2pc.leaseId &&
        recFencingToken === controlledHost2pc.fencingToken
      )
    })

    if (!matchedLease) {
      throw new CliExecutionError({
        code: 'FORGED_HOST_2PC_LOCK',
        category: 'authorization',
        reason: `Rejected unverified Host 2PC production deploy lock "${controlledHost2pc.lockKey}": active Console lease (lease_id=${controlledHost2pc.leaseId}, fencing_token=${controlledHost2pc.fencingToken}) was not found.`,
        exitCode: EXIT_CODES.AWAITING_AUTH,
        hint: 'Local AISAAS_HOST_2PC_* environment variables cannot bypass production approval without a matching active Console cloud lock lease.',
        data: {
          lock_key: controlledHost2pc.lockKey,
          lease_id: controlledHost2pc.leaseId,
          fencing_token: controlledHost2pc.fencingToken,
          project_id: params.projectId,
        },
      })
    }

    return {
      lock: null,
      notice: `Verified host-managed cloud deploy lock "${lockKey}" against Console (lease_id=${controlledHost2pc.leaseId}, fencing_token=${controlledHost2pc.fencingToken}).`,
    }
  }

  const inheritedLockKey = envVars.AISAAS_DEPLOY_LOCK_KEY?.trim()
  const inheritedFencingToken = Number(envVars.AISAAS_DEPLOY_LOCK_FENCING_TOKEN ?? '')
  if (
    inheritedLockKey === lockKey &&
    Number.isInteger(inheritedFencingToken) &&
    inheritedFencingToken > 0
  ) {
    return {
      lock: null,
      notice: `Using host-managed cloud deploy lock "${lockKey}" (fencing_token=${inheritedFencingToken}).`,
    }
  }

  if (!baseUrl || !token) {
    return { lock: null }
  }

  const safeBaseUrl = assertSecureConsoleUrl(baseUrl, {
    allowInsecureHttp: Boolean(conn.allowInsecureHttp),
  })
  const activeWorkspace =
    conn.workspaceId ??
    resolveActiveWorkspaceId(undefined, {
      contextName: conn.contextName,
    })
  const hostSlug = hostname().replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 32) || 'cli'
  const holderRunnerId = `cli:${hostSlug}`
  const holderId = `cli:${hostSlug}:${process.pid}`
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
    ...(activeWorkspace ? { 'X-Workspace-Id': activeWorkspace } : {}),
  }

  const fetchFn = params.fetchImpl ?? fetch
  let res: Response
  try {
    res = await fetchFn(`${safeBaseUrl}${controlApiPath('/locks/acquire')}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        lock_key: lockKey,
        resource_key: lockKey,
        kind: 'deploy',
        project_id: params.projectId,
        env: 'production',
        holder_id: holderId,
        holder_runner_id: holderRunnerId,
        holder_agent_id: holderId,
        ttl_seconds: DEFAULT_PRODUCTION_DEPLOY_LOCK_TTL_SECONDS,
        force_takeover: false,
        metadata: {
          source: 'cli.deploy.push',
          plan_id: params.planId,
          commit_sha: params.commitSha,
        },
      }),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      lock: null,
      notice: `Warning: could not reach Console cloud deploy lock (${msg}); proceeding without remote deploy lock.`,
    }
  }

  const rawText = await res.text().catch(() => '')
  let body: Record<string, unknown> = {}
  if (rawText.trim()) {
    try {
      const parsed = JSON.parse(rawText)
      if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>
    } catch {
      body = {}
    }
  }

  if (res.status === 409) {
    const holder =
      (body.current_holder && typeof body.current_holder === 'object'
        ? (body.current_holder as Record<string, unknown>)
        : body.holder && typeof body.holder === 'object'
          ? (body.holder as Record<string, unknown>)
          : null) ?? null
    const holderLabel = String(
      holder?.holder_id ??
        holder?.holder_agent_id ??
        holder?.holder_runner_id ??
        body.holder_id ??
        'unknown',
    )
    const expiresAt = String(holder?.expires_at ?? body.expires_at ?? '')
    const ticketId =
      typeof holder?.ticket_id === 'string' && holder.ticket_id.trim()
        ? holder.ticket_id.trim()
        : undefined
    const detailParts = [`holder=${holderLabel}`]
    if (ticketId) detailParts.push(`ticket=${ticketId}`)
    if (expiresAt) detailParts.push(`expires_at=${expiresAt}`)
    throw new CliExecutionError({
      code: 'DEPLOY_LOCK_HELD',
      category: 'gate',
      reason: `Production deploy blocked: cloud lock "${lockKey}" is currently held (${detailParts.join(', ')}).`,
      exitCode: EXIT_CODES.GATE_FAILED,
      retryable: true,
      hint: `Wait for the active deployment to finish or inspect locks with \`aisaaskit ops lock list --prefix deploy: --env production\`.`,
      data: {
        lock_key: lockKey,
        project_id: params.projectId,
        env: 'production',
        error: String(body.error ?? 'lock_held'),
        holder_id: holderLabel,
        ...(expiresAt ? { expires_at: expiresAt } : {}),
        ...(ticketId ? { ticket_id: ticketId } : {}),
        ...(holder ? { current_holder: holder } : {}),
      },
    })
  }

  if (!res.ok) {
    return {
      lock: null,
      notice: `Warning: Console cloud deploy lock acquire returned HTTP ${res.status}; proceeding without remote deploy lock.`,
    }
  }

  const leaseObj =
    body.lease && typeof body.lease === 'object'
      ? (body.lease as Record<string, unknown>)
      : body
  const fencingToken = Number(leaseObj.fencing_token)
  if (!Number.isInteger(fencingToken) || fencingToken <= 0) {
    return {
      lock: null,
      notice: `Warning: Console cloud deploy lock response omitted fencing_token; proceeding without remote deploy lock.`,
    }
  }

  return {
    lock: {
      baseUrl: safeBaseUrl,
      token,
      workspaceId: activeWorkspace,
      lockKey: String(leaseObj.lock_key ?? leaseObj.resource_key ?? lockKey),
      leaseId: typeof leaseObj.lease_id === 'string' ? leaseObj.lease_id : undefined,
      fencingToken,
      holderRunnerId,
      allowInsecureHttp: Boolean(conn.allowInsecureHttp),
    },
  }
}

export async function releaseProductionDeployCloudLock(
  lock: AcquiredDeployCloudLock | null,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!lock) return false
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${lock.token}`,
    'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
    ...(lock.workspaceId ? { 'X-Workspace-Id': lock.workspaceId } : {}),
  }
  try {
    const res = await fetchImpl(`${lock.baseUrl}${controlApiPath('/locks/release')}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        lock_key: lock.lockKey,
        resource_key: lock.lockKey,
        fencing_token: lock.fencingToken,
        ...(lock.leaseId ? { lease_id: lock.leaseId } : {}),
        holder_runner_id: lock.holderRunnerId,
      }),
      signal: AbortSignal.timeout(10_000),
    })
    return res.ok
  } catch {
    return false
  }
}

export async function fetchDashboardReleases(
  dashboardUrl: string,
  projectId: string,
  env: TargetEnv,
  tokenOverride?: string,
  opts?: { allowInsecureHttp?: boolean },
): Promise<ReleaseRecord[]> {
  const safeBaseUrl = assertSecureConsoleUrl(dashboardUrl, {
    allowInsecureHttp: opts?.allowInsecureHttp,
  })
  const targetEnv = env === 'sandbox' ? 'sandbox' : 'production'
  const creds = resolveControlPlaneCredentials(targetEnv)
  const token = (tokenOverride?.trim() || creds.token || '').trim()
  if (!token) {
    throw authRequiredError({
      env: targetEnv,
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
    })
  }
  const url = new URL(projectApiPath(projectId, env, '/releases'), safeBaseUrl)
  const activeWs = resolveActiveWorkspaceId()
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
    ...(activeWs ? { 'X-Workspace-Id': activeWs } : {}),
  }
  const res = await fetch(url.toString(), {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    if (res.status === 401 || res.status === 402 || res.status === 403) {
      const bodyText = await res.text().catch(() => '')
      const gateError = formatPlanOrCreditGateError({
        status: res.status,
        body: bodyText,
        consoleUrl: url.origin,
        endpoint: url.pathname,
        env: targetEnv,
      })
      if (gateError) {
        throw gateError
      }
      if (res.status === 401 || res.status === 403) {
        throw createConsoleAuthHttpError({
          status: res.status,
          env: targetEnv,
          endpoint: url.pathname,
          body: bodyText,
          consoleUrl: url.origin,
        })
      }
    }
    throw new CliExecutionError({
      code: 'DASHBOARD_RELEASES_FAILED',
      category: 'remote',
      reason: `AISaaS Console ${url.pathname} returned HTTP ${res.status}.`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: res.status >= 500,
    })
  }
  const body = (await res.json()) as { releases?: unknown[]; data?: unknown[] } | unknown[]
  const raw = Array.isArray(body)
    ? body
    : Array.isArray(body.releases)
      ? body.releases
      : Array.isArray(body.data)
        ? body.data
        : []
  const valid: ReleaseRecord[] = []
  for (const item of raw) {
    const parsed = ReleaseRecordSchema.safeParse(item)
    if (parsed.success) valid.push(parsed.data)
  }
  return valid
}

export async function tryRecordReleaseToDashboard(opts: {
  dir: string
  release: ReleaseRecord
  env: string
  consoleEnv?: 'sandbox' | 'production'
  fetchImpl?: typeof fetch
  baseUrl?: string
  token?: string
}): Promise<{ sent: boolean; status?: number }> {
  try {
    const envConsoleOverride =
      process.env.AISAAS_CONSOLE_ENV === 'sandbox' || process.env.AISAAS_CONSOLE_ENV === 'production'
        ? process.env.AISAAS_CONSOLE_ENV
        : undefined
    const explicitConsoleEnv = opts.consoleEnv ?? envConsoleOverride
    const targetControlEnv: 'sandbox' | 'production' =
      explicitConsoleEnv ?? (opts.env === 'sandbox' ? 'sandbox' : 'production')
    const creds = resolveControlPlaneCredentials(
      targetControlEnv,
      explicitConsoleEnv ? { consoleEnv: explicitConsoleEnv } : undefined,
    )
    let rawBaseUrl = (opts.baseUrl ?? creds.dashboardUrl)?.trim()
    let token = (opts.token ?? creds.token)?.trim()
    const canFallbackToProd =
      opts.env === 'sandbox' && !explicitConsoleEnv && !opts.baseUrl && !opts.token
    if ((!rawBaseUrl || !token) && canFallbackToProd) {
      const prodFallback = readSavedProductionControlPlaneCredentials()
      if (prodFallback.dashboardUrl && prodFallback.token) {
        rawBaseUrl = prodFallback.dashboardUrl
        token = prodFallback.token
      }
    }
    if (!rawBaseUrl || !token) return { sent: false }
    const baseUrl = assertSecureConsoleUrl(rawBaseUrl)
    let commitSha = opts.release.commit_sha
    if (!commitSha || /^0+$/.test(commitSha)) {
      const sha = getGitHeadSha(opts.dir)
      if (sha) commitSha = sha
    }
    const fetchFn = opts.fetchImpl ?? globalThis.fetch
    const body = JSON.stringify({
      release_id: opts.release.release_id,
      commit_sha: commitSha,
      artifact_digest: opts.release.artifact_digest,
      ...(opts.release.provider_version_id ? { provider_version_id: opts.release.provider_version_id } : {}),
      ...(opts.release.deployed_url ? { deployed_url: opts.release.deployed_url } : {}),
      ...(opts.release.build_proof_digest ? { build_proof_digest: opts.release.build_proof_digest } : {}),
      deployed_at: opts.release.deployed_at,
    })
    const sendRelease = (targetBaseUrl: string, targetToken: string) =>
      fetchFn(
        `${targetBaseUrl}/v1/projects/${encodeURIComponent(opts.release.project_id)}/environments/${encodeURIComponent(opts.env)}/releases`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            authorization: `Bearer ${targetToken}`,
            'user-agent': `aisaaskit-cli/${CLI_VERSION}`,
            ...(resolveActiveWorkspaceId() ? { 'x-workspace-id': resolveActiveWorkspaceId()! } : {}),
          },
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(3000),
        },
      )

    let res = await sendRelease(baseUrl, token)
    if (res.status === 401 && canFallbackToProd) {
      const prodFallback = readSavedProductionControlPlaneCredentials()
      if (prodFallback.dashboardUrl && prodFallback.token) {
        const safeProdUrl = assertSecureConsoleUrl(prodFallback.dashboardUrl)
        if (safeProdUrl !== baseUrl || prodFallback.token !== token) {
          res = await sendRelease(safeProdUrl, prodFallback.token)
        }
      }
    }
    return { sent: res.ok, status: res.status }
  } catch {
    return { sent: false }
  }
}
