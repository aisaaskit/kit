import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { getStringFlag, type FlagValue } from './argv.js'
import { authRequiredError } from './auth-required.js'
import {
  attachIdempotentRequestHeaders,
  createConsoleAuthHttpError,
  formatConsoleHttpErrorReason,
  formatPlanOrCreditGateError,
  isRetryableHttp5xxResponse,
  redactConsoleErrorBody,
  resolveConsoleConnection,
  resolveConsoleErrorRetryable,
  resolveWriteRetryDelaysMs,
} from './console-client.js'
import { CLI_VERSION } from './constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from './context-store.js'
import { CliExecutionError } from './envelope.js'
import type { CommandContext } from './registry.js'

export const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504])

export interface ControlPlaneConnection {
  baseUrl: string
  token: string
  env?: string
  workspaceId?: string
  contextName?: string
  allowInsecureHttp?: boolean
}

export const BLOCKED_CRED_EXEC_ENV_KEYS = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'PS4',
  'PYTHONPATH',
  'PROMPT_COMMAND',
])

export const CONSOLE_BEARER_ENV_KEYS = [
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_DASHBOARD_TOKEN',
  'DASHBOARD_API_TOKEN',
  'AISAAS_API_TOKEN',
  'AISAAS_TOKEN',
  'AISAAS_BOOTSTRAPPED_TOKEN',
] as const

export class DashboardHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    public readonly path: string,
    public readonly env?: string,
    public readonly attempts: number = 1,
    public readonly requestId?: string,
    public readonly baseUrl?: string,
  ) {
    super(formatConsoleHttpErrorReason(path, status, body))
    this.name = 'DashboardHttpError'
  }
}

export function isUnmatchedRoute404(err: unknown): boolean {
  if (!(err instanceof DashboardHttpError) || err.status !== 404) return false
  if (typeof err.body === 'string') return true
  if (err.body === null || err.body === undefined) return true
  if (typeof err.body === 'object' && !('error' in (err.body as Record<string, unknown>))) {
    return true
  }
  return false
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((r) => setTimeout(r, ms))
}

function isRetryableMethod(method: string, body?: unknown): boolean {
  const upper = method.toUpperCase()
  if (upper === 'GET') return true
  if (upper === 'POST' && body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const key = (body as Record<string, unknown>).idempotency_key
    return typeof key === 'string' && key.trim().length > 0
  }
  return false
}

export function resolveDashboardConnection(
  ctx: CommandContext,
  env: 'sandbox' | 'production',
  opts?: { optional?: boolean },
): ControlPlaneConnection | null {
  const conn = resolveConsoleConnection({
    targetEnv: env,
    flags: ctx.flags,
    cwd: ctx.cwd,
    allowMissing: true,
  })
  const baseUrl = (conn.baseUrl || '').trim()
  const token = (conn.token || '').trim()
  const allowInsecureHttp = Boolean(conn.allowInsecureHttp)

  if (!baseUrl) {
    if (opts?.optional) return null
    throw authRequiredError({
      env: conn.env,
      legacyCode: 'MISSING_CONTROL_URL',
      missing: token ? ['url'] : ['url', 'token'],
    })
  }

  const safeBaseUrl = assertSecureConsoleUrl(baseUrl, { allowInsecureHttp })

  if (!token) {
    if (opts?.optional) return null
    throw authRequiredError({
      env: conn.env,
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
    })
  }

  return {
    baseUrl: safeBaseUrl,
    token,
    env: conn.env,
    workspaceId: conn.workspaceId,
    contextName: conn.contextName,
    allowInsecureHttp,
  }
}

export async function requestDashboard<T = Record<string, unknown>>(
  conn: ControlPlaneConnection,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const safeBaseUrl = assertSecureConsoleUrl(conn.baseUrl, {
    allowInsecureHttp: conn.allowInsecureHttp,
  })
  if (!conn.token || !conn.token.trim()) {
    throw authRequiredError({
      env: conn.env ?? 'production',
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
    })
  }
  const activeWorkspace = conn.workspaceId ?? resolveActiveWorkspaceId(undefined, {
    contextName: conn.contextName,
  })
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${conn.token}`,
    'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
    ...(activeWorkspace ? { 'X-Workspace-Id': activeWorkspace } : {}),
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }
  const requestId = attachIdempotentRequestHeaders(headers, method)

  const canRetry = isRetryableMethod(method, body)
  const serialized = body !== undefined ? JSON.stringify(body) : undefined
  const retryDelays = resolveWriteRetryDelaysMs()
  const maxRetries = retryDelays.length

  for (let attempt = 0; ; attempt++) {
    let res: Response
    try {
      res = await fetch(`${safeBaseUrl}${path}`, {
        method,
        headers,
        body: serialized,
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      })
    } catch (err) {
      if (canRetry && attempt < maxRetries) {
        await sleep(retryDelays[attempt] ?? 3000)
        continue
      }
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
    let data: unknown = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = text
      }
    }

    if (!res.ok) {
      const shouldRetry =
        attempt < maxRetries &&
        ((canRetry && RETRYABLE_HTTP_STATUSES.has(res.status)) ||
          isRetryableHttp5xxResponse(res.status, data, res.headers, { allowPlain5xx: true }))
      if (shouldRetry) {
        await sleep(retryDelays[attempt] ?? 3000)
        continue
      }
      throw new DashboardHttpError(
        res.status,
        data,
        path,
        conn.env,
        attempt + 1,
        requestId,
        safeBaseUrl,
      )
    }

    return data as T
  }
}

export function wrapDashboardError(err: unknown): never {
  if (err instanceof CliExecutionError) throw err
  if (err instanceof DashboardHttpError) {
    const gateError = formatPlanOrCreditGateError({
      status: err.status,
      body: err.body,
      consoleUrl: err.baseUrl,
      endpoint: err.path,
      env: err.env ?? 'production',
    })
    if (gateError) {
      throw gateError
    }
    if (err.status === 401 || err.status === 403) {
      throw createConsoleAuthHttpError({
        status: err.status,
        env: err.env ?? 'production',
        endpoint: err.path,
        body: err.body,
        consoleUrl: err.baseUrl,
      })
    }
    const exitCode =
      err.status === 409 ? EXIT_CODES.CONTRACT_CONFLICT : EXIT_CODES.EXECUTION_FAILED
    throw new CliExecutionError({
      code: `HTTP_${err.status}`,
      category: 'dashboard_api',
      reason: err.message,
      exitCode,
      retryable: resolveConsoleErrorRetryable(err.status, err.body),
      details: {
        attempts: err.attempts,
        ...(err.requestId ? { request_id: err.requestId } : {}),
      },
      data: redactConsoleErrorBody(err.body),
    })
  }
  throw new CliExecutionError({
    code: 'GROWTH_EXECUTION_FAILED',
    category: 'execution',
    reason: err instanceof Error ? err.message : String(err),
    exitCode: EXIT_CODES.EXECUTION_FAILED,
  })
}

export function parsePositiveInt(raw: FlagValue | undefined, fallback: number): number {
  if (raw === undefined || raw === true || raw === false) return fallback
  const str = Array.isArray(raw) ? raw[0] : raw
  const n = Number.parseInt(String(str ?? '').trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function parseOptionalInt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? Math.trunc(n) : undefined
}

export function parseOptionalFloat(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

export function parseStringList(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return []
  if (Array.isArray(raw)) {
    return raw
      .flatMap((v) => String(v).split(','))
      .map((s) => s.trim())
      .filter(Boolean)
  }
  const trimmed = String(raw).trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x).trim()).filter(Boolean)
      }
    } catch {
      // fall through to comma-separated parsing
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

export function loadJsonFileInput(cwd: string, fileFlag: string | undefined): Record<string, unknown> {
  if (!fileFlag || !fileFlag.trim()) return {}
  const absPath = resolve(cwd, fileFlag.trim())
  if (!existsSync(absPath)) {
    throw new CliExecutionError({
      code: 'FILE_NOT_FOUND',
      category: 'args',
      reason: `JSON payload file not found: ${absPath}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(absPath, 'utf8'))
  } catch (err) {
    throw new CliExecutionError({
      code: 'INVALID_JSON_FILE',
      category: 'args',
      reason: `Failed to parse JSON payload file ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliExecutionError({
      code: 'INVALID_JSON_FILE',
      category: 'args',
      reason: `Expected JSON object in ${absPath}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return { ...(parsed as Record<string, unknown>) }
}

export function resolveRemoteEnv(ctx: CommandContext, fallback: 'sandbox' | 'production' = 'production'): 'sandbox' | 'production' {
  const raw = getStringFlag(ctx.flags, 'env') ?? ctx.env
  if (raw === 'sandbox') return 'sandbox'
  if (raw === 'production') return 'production'
  return fallback
}

export function requireAppId(ctx: CommandContext, opts?: { allowPositional?: boolean }): string {
  const explicitFlagApp = (getStringFlag(ctx.flags, 'project') ?? '').trim()

  if (opts?.allowPositional && ctx.positionals.length > 0) {
    const isRedundantSameAppPositional =
      ctx.positionals.length === 1 &&
      Boolean(explicitFlagApp) &&
      ctx.positionals[0] === explicitFlagApp
    if (ctx.positionals.length > 1 || (explicitFlagApp && !isRedundantSameAppPositional)) {
      throw new CliExecutionError({
        code: 'INVALID_ARGS',
        category: 'args',
        reason: explicitFlagApp
          ? `Unexpected positional argument "${ctx.positionals.join(' ')}" when --project "${explicitFlagApp}" is already specified.`
          : `Unexpected positional arguments "${ctx.positionals.join(' ')}".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Pass flags explicitly (e.g. `--project <id> --env production`) or inspect the command contract with `aisaaskit schema growth --json`.',
      })
    }
  }

  const appId = (
    explicitFlagApp ||
    ctx.project ||
    (opts?.allowPositional ? ctx.positionals[0] : undefined) ||
    ''
  ).trim()
  if (!appId) {
    throw new CliExecutionError({
      code: 'MISSING_PROJECT_ID',
      category: 'args',
      reason: 'Required --project <project_id> is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Pass `--project <id>` explicitly or `cd` into a linked project directory (`aisaaskit project link`).',
    })
  }
  return appId
}

export function readJsonl<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return []
  const lines = readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const items: T[] = []
  for (const line of lines) {
    try {
      items.push(JSON.parse(line) as T)
    } catch {
      // skip corrupt line
    }
  }
  return items
}

export function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}
