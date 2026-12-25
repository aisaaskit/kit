import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { getBooleanFlag, getStringFlag, type FlagValue } from './argv.js'
import {
  authForbiddenError,
  authLoginHint,
  authRequiredError,
  authTokenExpiredError,
} from './auth-required.js'
import { CLI_VERSION } from './constants.js'
import {
  assertSecureConsoleUrl,
  resolveActiveWorkspaceId,
  resolveBootstrapContext,
  type ContextDefaultEnv,
} from './context-store.js'
import { CliExecutionError } from './envelope.js'
import { resolveConfigDir } from './paths.js'

export type ConsoleTargetEnv = ContextDefaultEnv

export interface ConsoleConnection {
  baseUrl: string
  token?: string
  env: ConsoleTargetEnv
  contextName?: string
  workspaceId?: string
  allowInsecureHttp?: boolean
}

export interface ResolveConsoleConnectionOptions {
  flags?: Record<string, FlagValue>
  env?: NodeJS.ProcessEnv
  processEnv?: NodeJS.ProcessEnv
  cwd?: string
  homeOverride?: string
  targetEnv?: ConsoleTargetEnv
  consoleEnv?: 'production' | 'sandbox'
  contextName?: string
  url?: string
  token?: string
  workspaceId?: string
  allowInsecureHttp?: boolean
  allowMissing?: boolean
  requireUrl?: boolean
  requireToken?: boolean
}

export interface ConsoleFetchOptions {
  method?: string
  body?: unknown
  headers?: Record<string, string>
  timeoutMs?: number
  maxRetries?: number
  retryDelayMs?: number
  retryDelaysMs?: readonly number[]
  requireToken?: boolean
  attachWorkspaceHeader?: boolean
  fetchImpl?: typeof fetch
}

export class ConsoleHttpError extends CliExecutionError {
  readonly status: number
  readonly responseBody: unknown
  readonly path: string
  readonly env: ConsoleTargetEnv
  readonly attempts: number
  readonly requestId?: string

  constructor(opts: {
    status: number
    body: unknown
    path: string
    env: ConsoleTargetEnv
    attempts?: number
    requestId?: string
  }) {
    const detail = extractConsoleHttpErrorMessage(opts.body)
    const reason = detail
      ? `Control Plane ${opts.path} returned HTTP ${opts.status}: ${detail}`
      : `Control Plane ${opts.path} returned HTTP ${opts.status}.`
    const exitCode =
      opts.status === 401
        ? EXIT_CODES.AWAITING_AUTH
        : opts.status === 403
          ? EXIT_CODES.FORBIDDEN
          : opts.status === 409
            ? EXIT_CODES.CONTRACT_CONFLICT
            : opts.status === 400 || opts.status === 422
              ? EXIT_CODES.INVALID_ARGS
              : EXIT_CODES.EXECUTION_FAILED

    super({
      code: `HTTP_${opts.status}`,
      category: 'dashboard_api',
      reason,
      exitCode,
      retryable: opts.status === 429 || opts.status >= 500,
      ...(opts.status === 401 || opts.status === 403
        ? { hint: authLoginHint(opts.env === 'sandbox' ? 'sandbox' : 'production') }
        : {}),
      details: {
        status: opts.status,
        path: opts.path,
        attempts: opts.attempts ?? 1,
        ...(opts.requestId ? { request_id: opts.requestId } : {}),
      },
    })
    this.name = 'ConsoleHttpError'
    this.status = opts.status
    this.responseBody = opts.body
    this.path = opts.path
    this.env = opts.env
    this.attempts = opts.attempts ?? 1
    this.requestId = opts.requestId
  }
}

export function extractConsoleHttpErrorMessage(body: unknown): string | null {
  if (!body) return null
  if (typeof body === 'string') {
    const trimmed = body.trim()
    if (!trimmed) return null
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return extractConsoleHttpErrorMessage(JSON.parse(trimmed))
      } catch {
        return null
      }
    }
    return trimmed
  }
  if (typeof body === 'object' && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message.trim()
    if (typeof rec.detail === 'string' && rec.detail.trim()) return rec.detail.trim()
    if (typeof rec.error === 'string' && rec.error.trim()) return rec.error.trim()
    if (rec.error && typeof rec.error === 'object' && !Array.isArray(rec.error)) {
      const nested = rec.error as Record<string, unknown>
      if (typeof nested.message === 'string' && nested.message.trim()) return nested.message.trim()
      if (typeof nested.reason === 'string' && nested.reason.trim()) return nested.reason.trim()
    }
  }
  return null
}

function readLegacyEnvCredentials(
  envName: 'production' | 'sandbox',
  opts?: { homeOverride?: string; env?: NodeJS.ProcessEnv },
): { dashboardUrl?: string; token?: string } {
  const configDir = resolveConfigDir({
    homeOverride: opts?.homeOverride,
    env: opts?.env,
  })

  let dashboardUrl: string | undefined
  let token: string | undefined

  const authJsonPath = join(configDir, 'auth.json')
  if (existsSync(authJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(authJsonPath, 'utf8')) as Record<string, unknown>
      const profiles =
        parsed.profiles && typeof parsed.profiles === 'object'
          ? (parsed.profiles as Record<string, unknown>)
          : undefined
      const scoped =
        (profiles?.[envName] && typeof profiles[envName] === 'object'
          ? (profiles[envName] as Record<string, unknown>)
          : undefined) ??
        (parsed[envName] && typeof parsed[envName] === 'object'
          ? (parsed[envName] as Record<string, unknown>)
          : undefined)

      const pickStr = (obj: Record<string, unknown> | undefined, keys: string[]): string | undefined => {
        if (!obj) return undefined
        for (const k of keys) {
          const val = obj[k]
          if (typeof val === 'string' && val.trim().length > 0) return val.trim()
        }
        return undefined
      }

      const urlKeys = [
        'console_url',
        'dashboard_url',
        'control_url',
        'url',
        'dashboardUrl',
        'controlUrl',
        'AISAAS_CONSOLE_URL',
        'AISAAS_CONTROL_URL',
        'AISAAS_DASHBOARD_URL',
        'DASHBOARD_URL',
      ]
      const tokenKeys = [
        'token',
        'api_token',
        'access_token',
        'control_token',
        'apiToken',
        'AISAAS_CONSOLE_TOKEN',
        'AISAAS_CONTROL_TOKEN',
        'AISAAS_API_TOKEN',
        'DASHBOARD_API_TOKEN',
      ]

      dashboardUrl = pickStr(scoped, urlKeys) ?? pickStr(parsed, urlKeys)
      token = pickStr(scoped, tokenKeys) ?? pickStr(parsed, tokenKeys)
    } catch {
      // ignore malformed auth.json
    }
  }

  const envFile = join(configDir, envName === 'sandbox' ? 'sandbox.env' : 'prod.env')
  if ((!dashboardUrl || !token) && existsSync(envFile)) {
    try {
      const raw = readFileSync(envFile, 'utf8')
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim().replace(/^export\s+/, '')
        if (!trimmed || trimmed.startsWith('#')) continue
        const eqIdx = trimmed.indexOf('=')
        if (eqIdx <= 0) continue
        const key = trimmed.slice(0, eqIdx).trim()
        const val = trimmed
          .slice(eqIdx + 1)
          .trim()
          .replace(/^["']|["']$/g, '')
        if (!val) continue
        if (
          !dashboardUrl &&
          (key === 'AISAAS_CONSOLE_URL' ||
            key === 'AISAAS_CONTROL_URL' ||
            key === 'AISAAS_DASHBOARD_URL' ||
            key === 'DASHBOARD_URL' ||
            (envName === 'sandbox' ? key === 'DASHBOARD_SANDBOX_URL' : key === 'DASHBOARD_PROD_URL'))
        ) {
          dashboardUrl = val
        }
        if (
          !token &&
          (key === 'AISAAS_CONSOLE_TOKEN' ||
            key === 'AISAAS_CONTROL_TOKEN' ||
            key === 'AISAAS_DASHBOARD_TOKEN' ||
            key === 'DASHBOARD_API_TOKEN' ||
            key === 'AISAAS_API_TOKEN' ||
            key === 'AISAAS_TOKEN')
        ) {
          token = val
        }
      }
    } catch {
      // ignore unreadable env file
    }
  }

  return {
    dashboardUrl: dashboardUrl?.replace(/\/+$/, ''),
    token,
  }
}

function normalizeTargetEnv(raw?: string): ConsoleTargetEnv | undefined {
  const trimmed = raw?.trim()
  if (trimmed === 'production' || trimmed === 'sandbox' || trimmed === 'local') {
    return trimmed
  }
  return undefined
}

/**
 * Resolve Control Plane credentials in strict precedence:
 *   1. Explicit flags (`--url` / `--token` or opts.url / opts.token)
 *   2. Explicit `--context` (or `opts.contextName`)
 *   3. Explicit environment variables (`AISAAS_CONSOLE_*`, `AISAAS_CONTROL_*`, `AISAAS_DASHBOARD_*`, etc.)
 *   4. Active profile in `config.json` (when not contradicted by explicit `--env`)
 *   5. Legacy `prod.env` / `sandbox.env` (respecting `--env`, NEVER loaded for `--env local`)
 */
export function resolveConsoleConnection(
  opts?: ResolveConsoleConnectionOptions,
): ConsoleConnection {
  const flags = opts?.flags ?? {}
  const env = opts?.env ?? opts?.processEnv ?? process.env
  const contextFlag = (opts?.contextName ?? getStringFlag(flags, 'context'))?.trim() || undefined

  const resolvedContext = resolveBootstrapContext({
    argv: contextFlag ? ['--context', contextFlag] : undefined,
    env,
    homeDir: opts?.homeOverride,
  })

  if (resolvedContext.missing_requested) {
    throw new CliExecutionError({
      code: 'CONTEXT_NOT_FOUND',
      category: 'args',
      reason: `Context "${resolvedContext.requested_name}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit console profile list --json` to inspect configured profiles.',
    })
  }

  const explicitEnv = normalizeTargetEnv(opts?.targetEnv ?? getStringFlag(flags, 'env'))
  const rawConsoleEnv =
    opts?.consoleEnv ??
    getStringFlag(flags, 'console-env') ??
    getStringFlag(flags, 'console_env') ??
    env.AISAAS_CONSOLE_ENV
  const explicitConsoleEnv: 'production' | 'sandbox' | undefined =
    rawConsoleEnv === 'production' || rawConsoleEnv === 'sandbox' ? rawConsoleEnv : undefined
  const effectiveEnv: ConsoleTargetEnv =
    explicitEnv ??
    resolvedContext.profile?.default_env ??
    normalizeTargetEnv(env.AISAAS_ENV) ??
    'production'
  const consoleTargetEnv: ConsoleTargetEnv = explicitConsoleEnv ?? effectiveEnv

  const flagUrl = (opts?.url ?? getStringFlag(flags, 'url'))?.trim() || ''
  const flagToken = (opts?.token ?? getStringFlag(flags, 'token'))?.trim() || ''

  const envUrl = (
    env.AISAAS_CONSOLE_URL ??
    env.AISAAS_CONTROL_URL ??
    (consoleTargetEnv === 'sandbox'
      ? env.DASHBOARD_SANDBOX_URL
      : consoleTargetEnv === 'production'
        ? env.DASHBOARD_PROD_URL
        : undefined) ??
    env.AISAAS_DASHBOARD_URL ??
    env.DASHBOARD_URL ??
    ''
  ).trim()

  const envToken = (
    env.AISAAS_CONSOLE_TOKEN ??
    env.AISAAS_CONTROL_TOKEN ??
    env.AISAAS_DASHBOARD_TOKEN ??
    env.DASHBOARD_API_TOKEN ??
    env.AISAAS_API_TOKEN ??
    env.AISAAS_TOKEN ??
    ''
  ).trim()

  // Active profile in config.json only applies when:
  // - explicitly selected via `--context` / `AISAAS_CONTEXT`, OR
  // - explicitly matched via `--console-env` / `AISAAS_CONSOLE_ENV`, OR
  // - no conflicting explicit `--env` was requested
  const profileDefaultEnv: ConsoleTargetEnv = resolvedContext.profile?.default_env ?? 'production'
  const explicitContextRequested =
    resolvedContext.source === 'flag' || resolvedContext.source === 'env'
  const envSelectorForProfile = explicitConsoleEnv ?? explicitEnv
  const activeProfileCompatible =
    Boolean(resolvedContext.profile) &&
    (explicitContextRequested || !envSelectorForProfile || profileDefaultEnv === envSelectorForProfile)

  const profileUrl = activeProfileCompatible
    ? resolvedContext.profile?.dashboard_url?.trim() || ''
    : ''
  const profileToken = activeProfileCompatible
    ? resolvedContext.profile?.token?.trim() || ''
    : ''

  // Legacy prod.env / sandbox.env fallback: NEVER loaded for explicit `--env local` (unless `--console-env` explicitly requested a remote console)
  const legacyCreds =
    consoleTargetEnv === 'local'
      ? {}
      : readLegacyEnvCredentials(consoleTargetEnv === 'sandbox' ? 'sandbox' : 'production', {
          homeOverride: opts?.homeOverride,
          env,
        })
  const legacyUrl = legacyCreds.dashboardUrl?.trim() || ''
  const legacyToken = legacyCreds.token?.trim() || ''

  let rawBaseUrl: string
  let rawToken: string
  if (resolvedContext.source === 'flag') {
    rawBaseUrl = flagUrl || profileUrl || envUrl || legacyUrl
    rawToken = flagToken || profileToken || envToken || legacyToken
  } else {
    rawBaseUrl = flagUrl || envUrl || profileUrl || legacyUrl
    rawToken = flagToken || envToken || profileToken || legacyToken
  }

  const requireUrl = opts?.allowMissing ? false : opts?.requireUrl !== false
  const requireToken = opts?.allowMissing ? false : opts?.requireToken !== false
  const allowInsecureHttp =
    opts?.allowInsecureHttp === true || getBooleanFlag(flags, 'allow-insecure-http')
  const explicitWorkspace =
    (opts?.workspaceId ?? getStringFlag(flags, 'workspace'))?.trim() || undefined

  if (!rawBaseUrl) {
    if (requireUrl) {
      throw authRequiredError({
        env: effectiveEnv,
        legacyCode: 'MISSING_CONTROL_URL',
        missing: rawToken ? ['url'] : ['url', 'token'],
        extraHint:
          'Run `aisaaskit login` or configure a profile with `aisaaskit console profile add <name> --url <console_url> --use` (for CI/CD set AISAAS_CONSOLE_URL / AISAAS_CONSOLE_TOKEN).',
      })
    }
    return {
      baseUrl: '',
      token: rawToken || undefined,
      env: effectiveEnv,
      contextName: contextFlag || (activeProfileCompatible ? resolvedContext.profile?.name : undefined),
      workspaceId: resolveActiveWorkspaceId(explicitWorkspace, {
        homeDir: opts?.homeOverride,
        env,
        contextName: contextFlag,
      }),
      allowInsecureHttp,
    }
  }

  const safeBaseUrl = assertSecureConsoleUrl(rawBaseUrl, { allowInsecureHttp })

  if (requireToken && !rawToken) {
    throw authRequiredError({
      env: effectiveEnv,
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
      extraHint:
        'Run `aisaaskit login` or configure a profile with `aisaaskit console profile add <name> --url <console_url> --use` (for CI/CD set AISAAS_CONSOLE_TOKEN).',
    })
  }

  const workspaceId = resolveActiveWorkspaceId(explicitWorkspace, {
    homeDir: opts?.homeOverride,
    env,
    contextName: contextFlag,
  })

  return {
    baseUrl: safeBaseUrl,
    token: rawToken || undefined,
    env: effectiveEnv,
    contextName: contextFlag || (activeProfileCompatible ? resolvedContext.profile?.name : undefined),
    workspaceId,
    allowInsecureHttp,
  }
}

/**
 * Non-throwing helper for best-effort callers (telemetry flush, skill heartbeat, doctor --remote)
 * that want Control Plane credentials via the canonical precedence chain without aborting on missing auth.
 */
export function resolveOptionalConsoleCredentials(
  targetEnv: ConsoleTargetEnv = 'production',
  opts?: Omit<ResolveConsoleConnectionOptions, 'targetEnv' | 'requireUrl' | 'requireToken'>,
): { dashboardUrl?: string; token?: string; workspaceId?: string } {
  try {
    const conn = resolveConsoleConnection({
      ...opts,
      targetEnv,
      requireUrl: false,
      requireToken: false,
    })
    return {
      dashboardUrl: conn.baseUrl || undefined,
      token: conn.token || undefined,
      workspaceId: conn.workspaceId,
    }
  } catch {
    return {}
  }
}

const TRANSIENT_RETRY_STATUSES = new Set([429, 500, 502, 503, 504])
export const RETRYABLE_5XX_STATUSES = new Set([500, 502, 503, 504])
export const DEFAULT_WRITE_RETRY_DELAYS_MS = [500, 1500, 3000] as const

const TRANSIENT_5XX_BODY_RE =
  /D1_ERROR|\b7403\b|\b7500\b|SQLITE_BUSY|D1 DB is overloaded|overloaded|Network connection lost|Internal Server Error/i

export function resolveWriteRetryDelaysMs(override?: readonly number[]): readonly number[] {
  if (override) return override
  const envRaw = process.env.AISAAS_HTTP_RETRY_DELAYS_MS?.trim()
  if (envRaw) {
    const parsed = envRaw
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0)
    if (parsed.length > 0) return parsed
  }
  return DEFAULT_WRITE_RETRY_DELAYS_MS
}

export function createIdempotentRequestId(existing?: string): string {
  const trimmed = existing?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : `req-${randomUUID()}`
}

export function attachIdempotentRequestHeaders(
  headers: Record<string, string>,
  method: string,
  requestId?: string,
): string {
  const existingReqId =
    requestId ?? headers['X-Request-Id'] ?? headers['x-request-id']
  const id = createIdempotentRequestId(existingReqId)
  if (!headers['X-Request-Id'] && !headers['x-request-id']) {
    headers['X-Request-Id'] = id
  }
  const upper = method.toUpperCase()
  if (
    (upper === 'POST' || upper === 'PUT' || upper === 'PATCH' || upper === 'DELETE') &&
    !headers['X-Idempotency-Key'] &&
    !headers['x-idempotency-key']
  ) {
    headers['X-Idempotency-Key'] = id
  }
  return id
}

export function isRetryableHttp5xxResponse(
  status: number,
  body: unknown,
  headers?: Headers,
  opts?: { allowPlain5xx?: boolean },
): boolean {
  if (!RETRYABLE_5XX_STATUSES.has(status)) return false

  const headerRetryable = headers?.get('x-retryable')?.trim().toLowerCase()
  if (headerRetryable === 'false') return false
  if (headerRetryable === 'true') return true

  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>
    if (rec.retryable === false) return false
    if (rec.retryable === true) return true
    if (rec.error && typeof rec.error === 'object' && !Array.isArray(rec.error)) {
      const nested = rec.error as Record<string, unknown>
      if (nested.retryable === false) return false
      if (nested.retryable === true) return true
    }
  }

  const detail = extractConsoleHttpErrorMessage(body)
  if (detail && TRANSIENT_5XX_BODY_RE.test(detail)) return true
  if (typeof body === 'string' && TRANSIENT_5XX_BODY_RE.test(body)) return true

  return opts?.allowPlain5xx === true
}

function isIdempotentMethod(method: string): boolean {
  const upper = method.toUpperCase()
  return upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS' || upper === 'PUT' || upper === 'DELETE'
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms)
    timer.unref?.()
  })
}

/**
 * Unified authenticated Control Plane HTTP JSON client:
 * - Enforces `assertSecureConsoleUrl`
 * - Uses `redirect: 'error'` (never leaks Bearer tokens across redirects)
 * - Uses `AbortSignal.timeout(20_000)` by default
 * - Attaches `X-Workspace-Id` when an active workspace is configured
 * - Attaches stable `X-Request-Id` (and `X-Idempotency-Key` on writes) across retry attempts
 * - Safely parses JSON responses
 * - Retries transient 429/500/502/503/504 on idempotent methods (GET/HEAD/OPTIONS/PUT/DELETE)
 *   and retries HTTP 500/502/503/504 on write methods with 3x exponential backoff (0.5s -> 1.5s -> 3s)
 *   when the response indicates `retryable: true` (or transient D1/5xx error)
 * - Maps 401 -> AWAITING_AUTH(4), 403 -> FORBIDDEN(5), 409 -> CONTRACT_CONFLICT(9)
 */
export async function consoleFetchJson<T = Record<string, unknown>>(
  conn: ConsoleConnection,
  path: string,
  opts?: ConsoleFetchOptions,
): Promise<T> {
  const safeBaseUrl = assertSecureConsoleUrl(conn.baseUrl, {
    allowInsecureHttp: conn.allowInsecureHttp,
  })

  const requireToken = opts?.requireToken !== false
  if (requireToken && (!conn.token || !conn.token.trim())) {
    throw authRequiredError({
      env: conn.env,
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
    })
  }

  const method = (opts?.method ?? 'GET').toUpperCase()
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': `aisaas-cli/${CLI_VERSION}`,
    ...(opts?.headers ?? {}),
  }
  if (conn.token && conn.token.trim()) {
    headers.Authorization = `Bearer ${conn.token.trim()}`
  }
  if (opts?.attachWorkspaceHeader !== false && conn.workspaceId && !headers['X-Workspace-Id']) {
    headers['X-Workspace-Id'] = conn.workspaceId
  }
  if (opts?.body !== undefined && !headers['Content-Type'] && !headers['content-type']) {
    headers['Content-Type'] = 'application/json'
  }
  const requestId = attachIdempotentRequestHeaders(headers, method)

  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  const targetUrl = `${safeBaseUrl}${normalizedPath}`
  const timeoutMs = opts?.timeoutMs ?? 20_000
  const idempotent = isIdempotentMethod(method)
  const writeDelays = resolveWriteRetryDelaysMs(opts?.retryDelaysMs)
  const maxIdempotentRetries =
    opts?.maxRetries !== undefined
      ? Math.max(0, opts.maxRetries)
      : idempotent
        ? 2
        : 0
  const maxWrite5xxRetries =
    opts?.maxRetries !== undefined ? Math.max(0, opts.maxRetries) : writeDelays.length
  const baseDelayMs = opts?.retryDelayMs ?? 50
  const fetchFn = opts?.fetchImpl ?? globalThis.fetch

  for (let attempt = 0; ; attempt++) {
    let res: Response
    try {
      res = await fetchFn(targetUrl, {
        method,
        headers,
        body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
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
        details: { attempts: attempt + 1, request_id: requestId },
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
      const explicitNotRetryable =
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        ((parsed as Record<string, unknown>).retryable === false ||
          ((parsed as Record<string, unknown>).error &&
            typeof (parsed as Record<string, unknown>).error === 'object' &&
            ((parsed as Record<string, unknown>).error as Record<string, unknown>).retryable === false))

      if (
        idempotent &&
        !explicitNotRetryable &&
        TRANSIENT_RETRY_STATUSES.has(res.status) &&
        attempt < maxIdempotentRetries
      ) {
        const retryAfterSec = Number(res.headers.get('retry-after'))
        const waitMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(1000, retryAfterSec * 1000)
            : Math.min(1000, baseDelayMs * 2 ** attempt)
        await sleepMs(waitMs)
        continue
      }

      if (
        !idempotent &&
        isRetryableHttp5xxResponse(res.status, parsed, res.headers, { allowPlain5xx: false }) &&
        attempt < maxWrite5xxRetries
      ) {
        const waitMs =
          opts?.retryDelaysMs !== undefined
            ? (opts.retryDelaysMs[attempt] ?? opts.retryDelaysMs[opts.retryDelaysMs.length - 1] ?? 0)
            : opts?.retryDelayMs !== undefined
              ? opts.retryDelayMs * 2 ** attempt
              : (writeDelays[attempt] ?? writeDelays[writeDelays.length - 1] ?? 3000)
        await sleepMs(waitMs)
        continue
      }

      if (res.status === 401) {
        throw authTokenExpiredError({
          env: conn.env,
          endpoint: normalizedPath,
          status: 401,
        })
      }
      if (res.status === 403) {
        const detail = extractConsoleHttpErrorMessage(parsed) ?? undefined
        throw authForbiddenError({
          env: conn.env,
          endpoint: normalizedPath,
          ...(detail ? { detail } : {}),
        })
      }
      throw new ConsoleHttpError({
        status: res.status,
        body: parsed,
        path: normalizedPath,
        env: conn.env,
        attempts: attempt + 1,
        requestId,
      })
    }

    return parsed as T
  }
}
