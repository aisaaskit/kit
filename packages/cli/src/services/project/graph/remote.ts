import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, posix, relative, resolve, sep } from 'node:path'
import {
  APP_GRAPH_SCHEMA,
  AppGraphSchema,
  GraphDiffSchema,
  projectApiPath,
  type AppGraph,
  type GraphBreakingChange,
  type GraphEdge,
  type GraphNode,
  type GraphDiff,
  type TargetEnv,
} from '@aisaaskit/contracts'
import {
  attachIdempotentRequestHeaders,
  DEFAULT_WRITE_RETRY_DELAYS_MS,
  isRetryableHttp5xxResponse,
  readSavedProductionControlPlaneCredentials,
  resolveWriteRetryDelaysMs,
} from '../../../core/console-client.js'
import { CLI_VERSION } from '../../../core/constants.js'
import { extractCleanConsoleMessage } from '../../../core/console-client.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../../../core/context-store.js'
import { getGitHeadSha } from '../../../core/git.js'
import { stripJsCommentsPreservingLines } from '../../../core/js-lexer.js'
import { resolveTrackingFilePath, resolveWranglerConfigPath } from '../../../core/project-paths.js'
import { parseJsonc, parseYaml } from '../../../core/yaml.js'
import { resolveControlPlaneCredentials } from '../../../core/console-client.js'

import { unwrapAppGraphPayload } from './compiler.js'

function readWranglerDashboardUrl(projectDir: string, env: TargetEnv): string | undefined {
  const resolved = resolveWranglerConfigPath(projectDir)
  if (!resolved) return undefined
  try {
    const raw = readFileSync(resolved.absolute, 'utf8')
    if (resolved.absolute.endsWith('.toml')) {
      const envSectionRe = new RegExp(`\\[env\\.${env}\\.vars\\]([\\s\\S]*?)(?=\\n\\[|$)`)
      const envSection = envSectionRe.exec(raw)?.[1]
      const envMatch = envSection?.match(/\b(?:DASHBOARD_URL|AISAAS_DASHBOARD_URL)\s*=\s*['"]([^'"]+)['"]/)?.[1]
      if (envMatch?.trim()) return envMatch.trim()
      const topSection = /\[vars\]([\s\S]*?)(?=\n\[|$)/.exec(raw)?.[1]
      const topMatch = topSection?.match(/\b(?:DASHBOARD_URL|AISAAS_DASHBOARD_URL)\s*=\s*['"]([^'"]+)['"]/)?.[1]
      return topMatch?.trim() || undefined
    }
    const parsed = parseJsonc<{
      vars?: Record<string, unknown>
      env?: Record<string, { vars?: Record<string, unknown> }>
    }>(raw)
    const envVars = parsed?.env?.[env]?.vars
    const candidate =
      envVars?.DASHBOARD_URL ??
      envVars?.AISAAS_DASHBOARD_URL ??
      parsed?.vars?.DASHBOARD_URL ??
      parsed?.vars?.AISAAS_DASHBOARD_URL
    return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : undefined
  } catch {
    return undefined
  }
}

export function resolveGraphDashboardConfig(opts?: {
  url?: string
  token?: string
  env?: TargetEnv
  consoleEnv?: 'sandbox' | 'production'
  projectDir?: string
}): { baseUrl: string; token?: string } {
  const env = opts?.env ?? 'production'
  const envConsoleOverride =
    process.env.AISAAS_CONSOLE_ENV === 'sandbox' || process.env.AISAAS_CONSOLE_ENV === 'production'
      ? process.env.AISAAS_CONSOLE_ENV
      : undefined
  const explicitConsoleEnv = opts?.consoleEnv ?? envConsoleOverride
  const controlEnv: 'sandbox' | 'production' =
    explicitConsoleEnv ?? (env === 'sandbox' ? 'sandbox' : 'production')
  const creds = resolveControlPlaneCredentials(
    controlEnv,
    explicitConsoleEnv ? { consoleEnv: explicitConsoleEnv } : undefined,
  )
  const explicitEnvUrl =
    controlEnv === 'sandbox' ? process.env.DASHBOARD_SANDBOX_URL : process.env.DASHBOARD_PROD_URL
  const wranglerFallbackUrl = opts?.projectDir ? readWranglerDashboardUrl(opts.projectDir, env) : undefined

  let rawUrl = ''
  let resolvedToken: string | undefined = creds.token
  let urlSource: 'flag' | 'env' | 'credentials' | 'wrangler' | undefined
  if (opts?.url?.trim()) {
    rawUrl = opts.url
    urlSource = 'flag'
  } else if (controlEnv === 'sandbox') {
    if (explicitEnvUrl?.trim()) {
      rawUrl = explicitEnvUrl
      urlSource = 'env'
    } else if (creds.dashboardUrl?.trim()) {
      rawUrl = creds.dashboardUrl
      urlSource = 'credentials'
    } else {
      // When sandbox control-plane credentials are unconfigured and caller did not explicitly pin
      // `--console-env sandbox`, fall back to active production control-plane credentials (only
      // when BOTH URL and token come from trusted production config) before falling back to
      // repository-controlled wrangler.jsonc vars.
      const prodFallback = !explicitConsoleEnv
        ? readSavedProductionControlPlaneCredentials()
        : undefined
      if (prodFallback?.dashboardUrl && prodFallback?.token) {
        rawUrl = prodFallback.dashboardUrl
        resolvedToken = prodFallback.token
        urlSource = 'credentials'
      } else if (wranglerFallbackUrl?.trim()) {
        rawUrl = wranglerFallbackUrl
        urlSource = 'wrangler'
      }
    }
  } else {
    if (creds.dashboardUrl?.trim()) {
      rawUrl = creds.dashboardUrl
      urlSource = 'credentials'
    } else if (explicitEnvUrl?.trim()) {
      rawUrl = explicitEnvUrl
      urlSource = 'env'
    } else if (wranglerFallbackUrl?.trim()) {
      rawUrl = wranglerFallbackUrl
      urlSource = 'wrangler'
    }
  }

  const baseUrl = String(rawUrl).trim().replace(/\/+$/, '')
  // SECURITY: Never attach the user's saved global Bearer token (`creds.token`) to a
  // repository-controlled URL read solely from `wrangler.jsonc` / `wrangler.toml`.
  const token =
    opts?.token ?? (urlSource === 'wrangler' ? undefined : resolvedToken)
  return { baseUrl, token: token?.trim() || undefined }
}

const DEFAULT_GRAPH_PUSH_RETRY_DELAYS_MS = DEFAULT_WRITE_RETRY_DELAYS_MS

function formatTransportError(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const cause = (err as Error & { cause?: unknown }).cause
  if (cause && typeof cause === 'object') {
    const rec = cause as { code?: unknown; message?: unknown }
    const code = typeof rec.code === 'string' ? rec.code : undefined
    const msg = typeof rec.message === 'string' ? rec.message : undefined
    if (code && msg && !err.message.includes(code)) return `${err.message} (${code}: ${msg})`
    if (code && !err.message.includes(code)) return `${err.message} (${code})`
    if (msg && msg !== err.message) return `${err.message} (${msg})`
  }
  return err.message
}

function isTransientTransportError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const parts = [err.name, err.message]
  const cause = (err as Error & { cause?: unknown }).cause
  if (cause && typeof cause === 'object') {
    const rec = cause as { code?: unknown; message?: unknown; name?: unknown }
    if (typeof rec.code === 'string') parts.push(rec.code)
    if (typeof rec.message === 'string') parts.push(rec.message)
    if (typeof rec.name === 'string') parts.push(rec.name)
  }
  const combined = parts.join(' ')
  return /fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|socket hang up|network|timed?\s*out|UND_ERR_|AbortError|TimeoutError/i.test(
    combined,
  )
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms))
}

export async function pushAppGraphToDashboard(
  graph: AppGraph,
  env: TargetEnv,
  opts?: {
    url?: string
    token?: string
    consoleEnv?: 'sandbox' | 'production'
    projectDir?: string
    fetchImpl?: typeof fetch
    retryDelaysMs?: readonly number[]
    allowInsecureHttp?: boolean
  },
): Promise<{
  ok: boolean
  status: number
  code?: string
  retryable?: boolean
  attempts?: number
  request_id?: string
  graph_id?: string
  graph_digest: string
  fallback_console_env?: 'production'
  error?: string
}> {
  const envConsoleOverride =
    process.env.AISAAS_CONSOLE_ENV === 'sandbox' || process.env.AISAAS_CONSOLE_ENV === 'production'
      ? process.env.AISAAS_CONSOLE_ENV
      : undefined
  const explicitConsoleEnv = opts?.consoleEnv ?? envConsoleOverride
  const { baseUrl, token } = resolveGraphDashboardConfig({
    url: opts?.url,
    token: opts?.token,
    env,
    consoleEnv: explicitConsoleEnv,
    projectDir: opts?.projectDir,
  })
  if (!baseUrl) {
    return {
      ok: false,
      status: 0,
      code: 'AUTH_REQUIRED',
      retryable: false,
      attempts: 0,
      graph_digest: graph.graph_digest,
      error:
        `AISaaS Console URL not configured (set AISAAS_CONSOLE_URL / DASHBOARD_SANDBOX_URL / DASHBOARD_PROD_URL / AISAAS_DASHBOARD_URL, or run \`aisaaskit login --env ${env}\`).`,
    }
  }
  const safeBaseUrl = assertSecureConsoleUrl(baseUrl, {
    allowInsecureHttp: opts?.allowInsecureHttp,
  })
  const fetchFn = opts?.fetchImpl ?? globalThis.fetch
  const retryDelays = resolveWriteRetryDelaysMs(opts?.retryDelaysMs)
  const activeWs = resolveActiveWorkspaceId()
  const body = JSON.stringify(graph)

  const executePush = async (targetBaseUrl: string, targetToken?: string) => {
    const endpoint = `${targetBaseUrl}${projectApiPath(graph.project_id, env, '/graphs')}`
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': `aisaaskit-cli/${CLI_VERSION}`,
      ...(activeWs ? { 'x-workspace-id': activeWs } : {}),
    }
    if (targetToken) headers.authorization = `Bearer ${targetToken}`
    const requestId = attachIdempotentRequestHeaders(headers, 'POST')

    let res: Response | undefined
    let text = ''
    let parsed: Record<string, unknown> = {}
    let attempts = 0
    let lastTransportErr: unknown
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      attempts = attempt + 1
      try {
        res = await fetchFn(endpoint, {
          method: 'POST',
          headers,
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
        })
        lastTransportErr = undefined
      } catch (err) {
        lastTransportErr = err
        res = undefined
        if (attempt < retryDelays.length && isTransientTransportError(err)) {
          await sleepMs(retryDelays[attempt] ?? 0)
          continue
        }
        break
      }

      text = await res.text()
      parsed = {}
      try {
        const json = JSON.parse(text) as unknown
        if (json && typeof json === 'object' && !Array.isArray(json)) {
          parsed = json as Record<string, unknown>
        }
      } catch {
        // ignore
      }

      if (
        !res.ok &&
        attempt < retryDelays.length &&
        isRetryableHttp5xxResponse(
          res.status,
          Object.keys(parsed).length > 0 ? parsed : text,
          res.headers,
          { allowPlain5xx: true },
        )
      ) {
        await sleepMs(retryDelays[attempt] ?? 0)
        continue
      }
      break
    }
    return { endpoint, requestId, res, text, parsed, attempts, lastTransportErr }
  }

  let pushAttempt = await executePush(safeBaseUrl, token)
  let totalAttempts = pushAttempt.attempts
  let usedProductionFallback = false

  // If sandbox control-plane token is expired/invalid (HTTP 401) and caller did not explicitly pin
  // `--url`, `--token`, or `--console-env`, retry once against active production control-plane
  // credentials while preserving `env: sandbox` in the uploaded graph endpoint path.
  if (
    pushAttempt.res &&
    pushAttempt.res.status === 401 &&
    env === 'sandbox' &&
    !opts?.url &&
    !opts?.token &&
    !explicitConsoleEnv
  ) {
    const prodFallback = readSavedProductionControlPlaneCredentials()
    if (prodFallback.dashboardUrl && prodFallback.token) {
      const safeProdUrl = assertSecureConsoleUrl(prodFallback.dashboardUrl, {
        allowInsecureHttp: opts?.allowInsecureHttp,
      })
      if (safeProdUrl !== safeBaseUrl || prodFallback.token !== token) {
        const fallbackAttempt = await executePush(safeProdUrl, prodFallback.token)
        totalAttempts += fallbackAttempt.attempts
        if (fallbackAttempt.res?.ok) {
          pushAttempt = fallbackAttempt
          usedProductionFallback = true
        }
      }
    }
  }

  if (!pushAttempt.res) {
    return {
      ok: false,
      status: 0,
      code: 'DASHBOARD_UNREACHABLE',
      retryable: true,
      attempts: totalAttempts,
      request_id: pushAttempt.requestId,
      graph_digest: graph.graph_digest,
      error: `AISaaS Console unreachable at ${pushAttempt.endpoint} after ${totalAttempts} attempt(s): ${formatTransportError(pushAttempt.lastTransportErr)}`,
    }
  }

  if (!pushAttempt.res.ok) {
    const cleanMsg = extractCleanConsoleMessage(
      Object.keys(pushAttempt.parsed).length > 0 ? pushAttempt.parsed : pushAttempt.text,
    )
    return {
      ok: false,
      status: pushAttempt.res.status,
      code:
        pushAttempt.res.status === 401
          ? 'AUTH_TOKEN_EXPIRED'
          : pushAttempt.res.status === 403
            ? 'FORBIDDEN'
            : 'GRAPH_PUSH_FAILED',
      retryable: pushAttempt.res.status >= 500,
      attempts: totalAttempts,
      request_id: pushAttempt.requestId,
      graph_digest: graph.graph_digest,
      error: cleanMsg ?? `HTTP ${pushAttempt.res.status}`,
    }
  }
  return {
    ok: true,
    status: pushAttempt.res.status,
    attempts: totalAttempts,
    request_id: pushAttempt.requestId,
    graph_id: typeof pushAttempt.parsed.graph_id === 'string' ? pushAttempt.parsed.graph_id : undefined,
    graph_digest: graph.graph_digest,
    ...(usedProductionFallback ? { fallback_console_env: 'production' as const } : {}),
  }
}

export async function fetchLatestGraphFromDashboard(
  projectId: string,
  env: TargetEnv,
  opts?: {
    url?: string
    token?: string
    consoleEnv?: 'sandbox' | 'production'
    projectDir?: string
    fetchImpl?: typeof fetch
    allowInsecureHttp?: boolean
  },
): Promise<AppGraph | null> {
  const { baseUrl, token } = resolveGraphDashboardConfig({
    url: opts?.url,
    token: opts?.token,
    env,
    consoleEnv: opts?.consoleEnv,
    projectDir: opts?.projectDir,
  })
  if (!baseUrl) return null
  const safeBaseUrl = assertSecureConsoleUrl(baseUrl, {
    allowInsecureHttp: opts?.allowInsecureHttp,
  })
  const fetchFn = opts?.fetchImpl ?? globalThis.fetch
  const endpoint = `${safeBaseUrl}${projectApiPath(projectId, env, '/graphs/latest')}`
  const activeWs = resolveActiveWorkspaceId()
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': `aisaaskit-cli/${CLI_VERSION}`,
    ...(activeWs ? { 'x-workspace-id': activeWs } : {}),
  }
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetchFn(endpoint, {
    method: 'GET',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) return null
  const raw = (await res.json()) as Record<string, unknown>
  const parsed = AppGraphSchema.safeParse({
    schema: raw.schema ?? APP_GRAPH_SCHEMA,
    project_id: raw.project_id ?? projectId,
    ...(raw.commit_sha ? { commit_sha: raw.commit_sha } : {}),
    graph_digest: raw.graph_digest,
    nodes: raw.nodes,
    edges: raw.edges,
  })
  return parsed.success ? parsed.data : null
}

