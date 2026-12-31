import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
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

export const DEFAULT_CONSOLE_ORIGIN = 'https://console.aisaaskit.app'

export interface PlanOrCreditGateErrorOptions {
  status: number
  body: unknown
  consoleUrl?: string
  endpoint?: string
  env?: string
}

export function resolveConsoleBillingUrl(
  consoleUrl?: string,
  explicitUpgradeUrl?: string,
): string {
  const base = (consoleUrl?.trim() || DEFAULT_CONSOLE_ORIGIN).replace(/\/+$/, '')
  const rawUpgrade = explicitUpgradeUrl?.trim()
  if (rawUpgrade) {
    if (/^https?:\/\//i.test(rawUpgrade)) {
      return rawUpgrade
    }
    if (rawUpgrade.startsWith('/')) {
      return `${base}${rawUpgrade}`
    }
  }
  return `${base}/access?tab=billing`
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function parseJsonBodyIfString(body: unknown): unknown {
  if (typeof body !== 'string') return body
  const trimmed = body.trim()
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    return body
  }
  try {
    return JSON.parse(trimmed)
  } catch {
    return body
  }
}

function pickFirstString(
  sources: ReadonlyArray<Record<string, unknown> | null>,
  keys: readonly string[],
): string | null {
  for (const src of sources) {
    if (!src) continue
    for (const key of keys) {
      const val = src[key]
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim()
      }
    }
  }
  return null
}

function pickFirstNumber(
  sources: ReadonlyArray<Record<string, unknown> | null>,
  keys: readonly string[],
): number | null {
  for (const src of sources) {
    if (!src) continue
    for (const key of keys) {
      const val = src[key]
      if (typeof val === 'number' && Number.isFinite(val)) {
        return val
      }
      if (typeof val === 'string' && val.trim() !== '') {
        const parsed = Number(val)
        if (Number.isFinite(parsed)) return parsed
      }
    }
  }
  return null
}

function normalizeGatePlanLabel(raw: string): string {
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (key === 'hobby' || key === 'free') return 'Hobby'
  if (key === 'pro_indie' || key === 'pro') return 'Pro Indie'
  if (key === 'studio_fleet' || key === 'studio') return 'Studio Fleet'
  if (key === 'enterprise') return 'Enterprise'
  return raw.trim()
}

/**
 * Shared parser for Console commercial plan entitlement & Patrol/GEO credit gate errors:
 * - HTTP 402 (`insufficient_patrol_credits`) -> `INSUFFICIENT_PATROL_CREDITS` (exit 8 / BUDGET_EXCEEDED)
 * - HTTP 403 (`plan_upgrade_required`) -> `PLAN_UPGRADE_REQUIRED` (exit 6 / FORBIDDEN)
 * - HTTP 403 (`plan_quota_exceeded`) -> `PLAN_QUOTA_EXCEEDED` (exit 6 / FORBIDDEN)
 *
 * Returns `null` for unrelated statuses or regular RBAC 403 responses so existing auth handling stays intact.
 */
export function formatPlanOrCreditGateError(
  opts: PlanOrCreditGateErrorOptions,
): CliExecutionError | null {
  if (opts.status !== 402 && opts.status !== 403) {
    return null
  }

  const parsed = parseJsonBodyIfString(opts.body)
  const root = asPlainObject(parsed)
  const nestedError = root ? asPlainObject(root.error) : null
  const nestedDetails =
    (root ? asPlainObject(root.details) : null) ??
    (nestedError ? asPlainObject(nestedError.details) : null)
  const nestedData = root ? asPlainObject(root.data) : null
  const sources = [root, nestedError, nestedDetails, nestedData]

  const rawCode = (
    pickFirstString(sources, ['code', 'error_code', 'reason_code', 'type', 'error']) ?? ''
  )
    .toLowerCase()
    .replace(/[\s-]+/g, '_')

  let cliCode:
    | 'INSUFFICIENT_PATROL_CREDITS'
    | 'INSUFFICIENT_CREDITS'
    | 'PLAN_UPGRADE_REQUIRED'
    | 'PLAN_QUOTA_EXCEEDED'
    | null = null

  if (opts.status === 402) {
    if (rawCode === 'insufficient_credits') {
      cliCode = 'INSUFFICIENT_CREDITS'
    } else if (
      !rawCode ||
      rawCode === 'insufficient_patrol_credits' ||
      rawCode === 'patrol_credits_exhausted' ||
      rawCode === 'payment_required'
    ) {
      cliCode = 'INSUFFICIENT_PATROL_CREDITS'
    }
  } else if (opts.status === 403) {
    if (rawCode === 'plan_upgrade_required') {
      cliCode = 'PLAN_UPGRADE_REQUIRED'
    } else if (rawCode === 'plan_quota_exceeded') {
      cliCode = 'PLAN_QUOTA_EXCEEDED'
    }
  }

  if (!cliCode) {
    return null
  }

  const requiredPlan = pickFirstString(sources, ['required_plan', 'requiredPlan', 'min_plan'])
  const currentPlan = pickFirstString(sources, ['current_plan', 'currentPlan', 'active_plan', 'plan'])
  const balance = pickFirstNumber(sources, [
    'balance',
    'patrol_credits_balance',
    'credits_balance',
    'available_credits',
  ])
  const requiredCredits = pickFirstNumber(sources, [
    'required_credits',
    'requiredCredits',
    'credits_required',
    'needed_credits',
    'cost_credits',
  ])
  const quota = pickFirstString(sources, ['quota', 'metric', 'resource'])
  const used = pickFirstNumber(sources, ['used', 'current_usage'])
  const limit = pickFirstNumber(sources, ['limit', 'max_limit'])
  const explicitUpgradeUrl = pickFirstString(sources, ['upgrade_url', 'upgradeUrl', 'billing_url', 'billingUrl'])
  const upgradeUrl = resolveConsoleBillingUrl(opts.consoleUrl, explicitUpgradeUrl ?? undefined)

  const serverMessage = pickFirstString(sources, ['message', 'detail', 'reason'])
  const cleanServerMessage =
    serverMessage &&
    !serverMessage.startsWith('{') &&
    !serverMessage.startsWith('[') &&
    serverMessage.toLowerCase().replace(/[\s-]+/g, '_') !== rawCode
      ? serverMessage
      : null

  let reason: string
  let hint: string
  if (cliCode === 'INSUFFICIENT_PATROL_CREDITS' || cliCode === 'INSUFFICIENT_CREDITS') {
    const creditParts: string[] = []
    if (balance !== null) creditParts.push(`balance: ${balance}`)
    if (requiredCredits !== null) creditParts.push(`required: ${requiredCredits}`)
    if (currentPlan) creditParts.push(`plan: ${normalizeGatePlanLabel(currentPlan)}`)
    const suffix = creditParts.length > 0 ? ` (${creditParts.join(', ')})` : ''
    const defaultLabel =
      cliCode === 'INSUFFICIENT_CREDITS'
        ? `Insufficient credits${suffix}.`
        : `Insufficient Patrol & GEO credits${suffix}.`
    reason = cleanServerMessage
      ? `${cleanServerMessage}${creditParts.length > 0 && !cleanServerMessage.includes(String(balance ?? '')) ? suffix : ''}`
      : defaultLabel
    hint =
      cliCode === 'INSUFFICIENT_CREDITS'
        ? `Top up credits or upgrade your plan at ${upgradeUrl} (run \`aisaaskit console workspace billing\` to view current balance).`
        : `Top up Patrol & GEO credits or upgrade your plan at ${upgradeUrl} (run \`aisaaskit console workspace billing\` to view current balance).`
  } else if (cliCode === 'PLAN_UPGRADE_REQUIRED') {
    const planParts: string[] = []
    if (currentPlan) planParts.push(`current: ${normalizeGatePlanLabel(currentPlan)}`)
    if (requiredPlan) planParts.push(`required: ${normalizeGatePlanLabel(requiredPlan)}`)
    const suffix = planParts.length > 0 ? ` (${planParts.join(', ')})` : ''
    reason = cleanServerMessage
      ? `${cleanServerMessage}${planParts.length > 0 && requiredPlan && !cleanServerMessage.toLowerCase().includes(requiredPlan.toLowerCase()) ? suffix : ''}`
      : `Plan upgrade required${suffix}.`
    hint = `Upgrade your workspace plan${requiredPlan ? ` to ${normalizeGatePlanLabel(requiredPlan)}` : ''} at ${upgradeUrl} (run \`aisaaskit console workspace billing\` for details).`
  } else {
    const quotaParts: string[] = []
    if (quota) quotaParts.push(`quota: ${quota}`)
    if (used !== null && limit !== null) quotaParts.push(`${used}/${limit}`)
    if (currentPlan) quotaParts.push(`current: ${normalizeGatePlanLabel(currentPlan)}`)
    if (requiredPlan) quotaParts.push(`required: ${normalizeGatePlanLabel(requiredPlan)}`)
    const suffix = quotaParts.length > 0 ? ` (${quotaParts.join(', ')})` : ''
    reason = cleanServerMessage
      ? `${cleanServerMessage}${quotaParts.length > 0 && !cleanServerMessage.includes('/') ? suffix : ''}`
      : `Workspace plan quota exceeded${suffix}.`
    hint = `Upgrade your workspace plan${requiredPlan ? ` to ${normalizeGatePlanLabel(requiredPlan)}` : ''} to increase limits at ${upgradeUrl} (run \`aisaaskit console workspace billing\` to inspect quotas).`
  }

  const gateFields: Record<string, unknown> = {
    required_plan: requiredPlan,
    current_plan: currentPlan,
    balance,
    required_credits: requiredCredits,
    upgrade_url: upgradeUrl,
    ...(quota ? { quota } : {}),
    ...(used !== null ? { used } : {}),
    ...(limit !== null ? { limit } : {}),
  }

  return new CliExecutionError({
    code: cliCode,
    category: 'billing',
    reason,
    exitCode:
      cliCode === 'INSUFFICIENT_PATROL_CREDITS' || cliCode === 'INSUFFICIENT_CREDITS'
        ? EXIT_CODES.BUDGET_EXCEEDED
        : EXIT_CODES.FORBIDDEN,
    retryable: false,
    hint,
    data: gateFields,
    details: {
      status: opts.status,
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
      ...gateFields,
    },
  })
}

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
      retryable: resolveConsoleErrorRetryable(opts.status, opts.body),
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

/**
 * Retryability of a failed Console response: an explicit server signal wins
 * (`X-Retryable` header, `retryable` or `error.retryable` in the body); otherwise fall back to
 * the HTTP status (429 / 5xx).
 */
export function resolveConsoleErrorRetryable(status: number, body: unknown, headers?: Headers): boolean {
  const headerRetryable = headers?.get('x-retryable')?.trim().toLowerCase()
  if (headerRetryable === 'false') return false
  if (headerRetryable === 'true') return true
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>
    if (typeof rec.retryable === 'boolean') return rec.retryable
    if (rec.error && typeof rec.error === 'object' && !Array.isArray(rec.error)) {
      const nested = (rec.error as Record<string, unknown>).retryable
      if (typeof nested === 'boolean') return nested
    }
  }
  return status === 429 || status >= 500
}

const SENSITIVE_KEY_RE =
  /(token|secret|password|passwd|authorization|api[_-]?key|cookie|session|credential|private[_-]?key|signature)/i
const SENSITIVE_TEXT_RE =
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}|\b(sk|pk|rk|tok|whsec)_(live_|test_)?[A-Za-z0-9]{8,}\b/g

function redactSensitiveString(value: string): string {
  return value.replace(SENSITIVE_TEXT_RE, (_m, bearer: string | undefined) =>
    bearer ? `${bearer}[REDACTED]` : '[REDACTED]',
  )
}

/**
 * Copy of a Console error body that is safe to echo in CLI envelopes: string values under
 * token/secret/password/cookie-like keys are replaced, and bearer/API-key looking substrings
 * are masked everywhere.
 */
export function redactConsoleErrorBody(body: unknown, depth = 0): unknown {
  if (typeof body === 'string') return redactSensitiveString(body)
  if (body === null || typeof body !== 'object' || depth > 8) return body
  if (Array.isArray(body)) return body.map((item) => redactConsoleErrorBody(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    out[key] =
      SENSITIVE_KEY_RE.test(key) && typeof value === 'string' && value.length > 0
        ? '[REDACTED]'
        : redactConsoleErrorBody(value, depth + 1)
  }
  return out
}

/** `AISaaS Console <path> returned HTTP <status>[: <message>]`, reading nested `error.message` / `error.reason`. */
export function formatConsoleHttpErrorReason(path: string, status: number, body: unknown): string {
  const detail =
    body !== null && typeof body === 'object' ? extractConsoleHttpErrorMessage(body) : null
  return detail
    ? `AISaaS Console ${path} returned HTTP ${status}: ${redactSensitiveString(detail)}`
    : `AISaaS Console ${path} returned HTTP ${status}`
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
 * Read saved production Control Plane credentials (`config.json` / `auth.json` / `prod.env`)
 * using a sanitized environment that excludes any sandbox tokens bootstrapped into `process.env`.
 */
export function readSavedProductionControlPlaneCredentials(opts?: {
  homeOverride?: string
  env?: NodeJS.ProcessEnv
}): {
  dashboardUrl?: string
  token?: string
  workspaceId?: string
} {
  const sourceEnv = opts?.env ?? process.env
  const cleanEnv: NodeJS.ProcessEnv = {}
  for (const key of [
    'HOME',
    'USERPROFILE',
    'AISAAS_HOME_DIR',
    'AISAAS_CONFIG_DIR',
    'XDG_CONFIG_HOME',
    'DASHBOARD_PROD_URL',
  ]) {
    if (sourceEnv[key] !== undefined) {
      cleanEnv[key] = sourceEnv[key]
    }
  }
  try {
    const conn = resolveConsoleConnection({
      targetEnv: 'production',
      consoleEnv: 'production',
      env: cleanEnv,
      ...(opts?.homeOverride ? { homeOverride: opts.homeOverride } : {}),
      allowMissing: true,
      requireUrl: false,
      requireToken: false,
    })
    return {
      dashboardUrl: conn.baseUrl?.trim() || undefined,
      token: conn.token?.trim() || undefined,
      workspaceId: conn.workspaceId,
    }
  } catch {
    return {}
  }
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

  const sameOriginAs = (target: string, candidate?: string): boolean => {
    if (!target || !candidate) return false
    try {
      return new URL(target).origin === new URL(candidate).origin
    } catch {
      return false
    }
  }

  let rawBaseUrl: string
  let rawToken: string
  let usedProdFallback = false
  if (resolvedContext.source === 'flag') {
    rawBaseUrl = flagUrl || profileUrl || envUrl || legacyUrl
  } else {
    rawBaseUrl = flagUrl || envUrl || profileUrl || legacyUrl
  }

  // Prevent cross-origin token bleed when caller passes an explicit `--url` without `--token`:
  // only inherit saved tokens from env/profile/legacy sources whose URL matches `--url` origin
  // (or an ambient non-bootstrapped env token with no conflicting env URL).
  const allowProfileToken = !flagUrl || sameOriginAs(flagUrl, profileUrl)
  const allowLegacyToken = !flagUrl || sameOriginAs(flagUrl, legacyUrl)
  const allowEnvToken =
    !flagUrl ||
    (env.AISAAS_BOOTSTRAPPED_TOKEN === '1' && env.AISAAS_BOOTSTRAPPED_URL
      ? sameOriginAs(flagUrl, env.AISAAS_BOOTSTRAPPED_URL)
      : !envUrl || sameOriginAs(flagUrl, envUrl))

  const gatedProfileToken = allowProfileToken ? profileToken : ''
  const gatedLegacyToken = allowLegacyToken ? legacyToken : ''
  const gatedEnvToken = allowEnvToken ? envToken : ''

  if (resolvedContext.source === 'flag') {
    rawToken = flagToken || gatedProfileToken || gatedEnvToken || gatedLegacyToken
  } else {
    rawToken = flagToken || gatedEnvToken || gatedProfileToken || gatedLegacyToken
  }

  // Decouple App target `--env sandbox` from Control Plane credentials:
  // When targeting a sandbox app environment without an explicit `--console-env sandbox`,
  // `--context`, `--url`, or `--token`, and sandbox.env is missing or lacks a valid token,
  // automatically fall back to the active production Control Plane credentials (config.json / prod.env)
  // as a strict paired `(url, token)` from a single source (never mixing URL and token across sources),
  // while preserving `env: 'sandbox'` semantics on the returned connection.
  const canFallbackSandboxToProd =
    consoleTargetEnv === 'sandbox' &&
    !explicitConsoleEnv &&
    !explicitContextRequested &&
    !flagUrl &&
    !flagToken
  const hasCallerExplicitSandboxUrl =
    Boolean(envUrl) && !env.AISAAS_BOOTSTRAPPED_URL
  if (
    canFallbackSandboxToProd &&
    (!rawBaseUrl || (!rawToken && !hasCallerExplicitSandboxUrl))
  ) {
    const prodProfile =
      resolvedContext.profile &&
      (resolvedContext.profile.default_env ?? 'production') === 'production'
        ? resolvedContext.profile
        : null
    const prodLegacy = readLegacyEnvCredentials('production', {
      homeOverride: opts?.homeOverride,
      env,
    })
    const prodProfileUrl = prodProfile?.dashboard_url?.trim() || ''
    const prodProfileToken = prodProfile?.token?.trim() || ''
    const prodLegacyUrl = prodLegacy.dashboardUrl?.trim() || ''
    const prodLegacyToken = prodLegacy.token?.trim() || ''
    if (prodProfileUrl && prodProfileToken) {
      rawBaseUrl = prodProfileUrl
      rawToken = prodProfileToken
      usedProdFallback = true
    } else if (prodLegacyUrl && prodLegacyToken) {
      rawBaseUrl = prodLegacyUrl
      rawToken = prodLegacyToken
      usedProdFallback = true
    } else if (!rawBaseUrl) {
      if (prodProfileUrl) {
        rawBaseUrl = prodProfileUrl
        usedProdFallback = true
      } else if (prodLegacyUrl) {
        rawBaseUrl = prodLegacyUrl
        usedProdFallback = true
      }
    }
  }

  const requireUrl = opts?.allowMissing ? false : opts?.requireUrl !== false
  const requireToken = opts?.allowMissing ? false : opts?.requireToken !== false
  const allowInsecureHttp =
    opts?.allowInsecureHttp === true || getBooleanFlag(flags, 'allow-insecure-http')
  const explicitWorkspace =
    (opts?.workspaceId ?? getStringFlag(flags, 'workspace'))?.trim() || undefined

  const profileMatchesUrl = !flagUrl || !profileUrl || sameOriginAs(flagUrl, profileUrl)
  const resolvedContextName =
    contextFlag ||
    (profileMatchesUrl && (activeProfileCompatible || usedProdFallback)
      ? resolvedContext.profile?.name
      : undefined)
  const crossOriginFlagUrlOverride = Boolean(flagUrl && !profileMatchesUrl && !contextFlag)
  const resolveWorkspaceForConnection = (): string | undefined => {
    if (crossOriginFlagUrlOverride) {
      if (explicitWorkspace) return explicitWorkspace
      const envWs = env.AISAAS_WORKSPACE?.trim()
      const bootWs = env.AISAAS_BOOTSTRAPPED_WORKSPACE?.trim()
      return envWs && envWs !== bootWs ? envWs : undefined
    }
    return resolveActiveWorkspaceId(explicitWorkspace, {
      homeDir: opts?.homeOverride,
      env,
      contextName: contextFlag,
    })
  }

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
      contextName: resolvedContextName,
      workspaceId: resolveWorkspaceForConnection(),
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

  const workspaceId = resolveWorkspaceForConnection()

  return {
    baseUrl: safeBaseUrl,
    token: rawToken || undefined,
    env: effectiveEnv,
    contextName: resolvedContextName,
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

// Retry backoff for the command's own request: the timer must stay ref'd so the process
// stays alive until the retry runs (an unref'd timer let `node bin.js` exit 0 with empty stdout).
function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms)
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
    'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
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

      const planOrCreditGate = formatPlanOrCreditGateError({
        status: res.status,
        body: parsed,
        consoleUrl: safeBaseUrl,
        endpoint: normalizedPath,
        env: conn.env,
      })
      if (planOrCreditGate) {
        throw planOrCreditGate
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

export function extractCleanConsoleMessage(body: unknown): string | null {
  if (body == null) return null
  if (typeof body === 'string') {
    const trimmed = body.trim()
    if (!trimmed) return null
    if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('<')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        return extractCleanConsoleMessage(parsed)
      } catch {
        return null
      }
    }
    return trimmed.length <= 160 ? trimmed : `${trimmed.slice(0, 157)}...`
  }
  if (typeof body === 'object' && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>
    for (const key of ['detail', 'message', 'reason', 'error'] as const) {
      const val = rec[key]
      if (typeof val === 'string' && val.trim()) {
        const msg = val.trim()
        if (msg.startsWith('{') || msg.startsWith('[')) continue
        return msg.length <= 160 ? msg : `${msg.slice(0, 157)}...`
      }
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const nested = extractCleanConsoleMessage(val)
        if (nested) return nested
      }
    }
  }
  return null
}

export function createConsoleAuthHttpError(opts: {
  status: 401 | 403
  env: string
  endpoint: string
  body?: unknown
  consoleUrl?: string
}): CliExecutionError {
  const env = opts.env || 'production'
  if (opts.status === 401) {
    return authTokenExpiredError({ env, endpoint: opts.endpoint, status: 401 })
  }
  const gateError = formatPlanOrCreditGateError({
    status: opts.status,
    body: opts.body,
    consoleUrl: opts.consoleUrl,
    endpoint: opts.endpoint,
    env,
  })
  if (gateError) {
    return gateError
  }
  const serverMsg = extractCleanConsoleMessage(opts.body)
  return authForbiddenError({
    env,
    endpoint: opts.endpoint,
    detail: serverMsg ?? undefined,
  })
}

export function resolveControlPlaneCredentials(
  envName: 'production' | 'sandbox',
  opts?: {
    consoleEnv?: 'production' | 'sandbox'
    contextName?: string
    workspaceId?: string
    flags?: Record<string, FlagValue>
    homeOverride?: string
  },
): {
  dashboardUrl?: string
  token?: string
  workspaceId?: string
} {
  if (opts?.flags || opts?.contextName || opts?.workspaceId || opts?.homeOverride) {
    try {
      const conn = resolveConsoleConnection({
        targetEnv: envName,
        ...(opts.consoleEnv ? { consoleEnv: opts.consoleEnv } : {}),
        ...(opts.contextName ? { contextName: opts.contextName } : {}),
        ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        ...(opts.flags ? { flags: opts.flags } : {}),
        ...(opts.homeOverride ? { homeOverride: opts.homeOverride } : {}),
        allowMissing: true,
        requireUrl: false,
        requireToken: false,
      })
      return {
        dashboardUrl: conn.baseUrl?.trim() || undefined,
        token: conn.token?.trim() || undefined,
        workspaceId: conn.workspaceId,
      }
    } catch (err) {
      if (err instanceof CliExecutionError && err.code === 'CONTEXT_NOT_FOUND') {
        throw err
      }
    }
  }

  const explicitConsoleEnv: 'production' | 'sandbox' | undefined =
    opts?.consoleEnv ??
    (process.env.AISAAS_CONSOLE_ENV === 'production' || process.env.AISAAS_CONSOLE_ENV === 'sandbox'
      ? process.env.AISAAS_CONSOLE_ENV
      : undefined)
  const effectiveConsoleEnv: 'production' | 'sandbox' = explicitConsoleEnv ?? envName

  let dashboardUrl =
    process.env.AISAAS_CONSOLE_URL ??
    process.env.AISAAS_CONTROL_URL ??
    (effectiveConsoleEnv === 'sandbox'
      ? process.env.DASHBOARD_SANDBOX_URL
      : process.env.DASHBOARD_PROD_URL) ??
    process.env.AISAAS_DASHBOARD_URL ??
    process.env.DASHBOARD_URL
  let token =
    process.env.AISAAS_CONSOLE_TOKEN ??
    process.env.AISAAS_DASHBOARD_TOKEN ??
    process.env.AISAAS_API_TOKEN ??
    process.env.DASHBOARD_API_TOKEN ??
    process.env.AISAAS_CONTROL_TOKEN ??
    process.env.AISAAS_TOKEN

  const configDir = resolveConfigDir(opts?.homeOverride ? { homeOverride: opts.homeOverride } : undefined)
  const authJsonPath = join(configDir, 'auth.json')
  if ((!dashboardUrl || !token) && existsSync(authJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(authJsonPath, 'utf8')) as Record<string, unknown>
      const profiles =
        parsed.profiles && typeof parsed.profiles === 'object'
          ? (parsed.profiles as Record<string, unknown>)
          : undefined
      const scoped =
        (profiles?.[effectiveConsoleEnv] && typeof profiles[effectiveConsoleEnv] === 'object'
          ? (profiles[effectiveConsoleEnv] as Record<string, unknown>)
          : undefined) ??
        (parsed[effectiveConsoleEnv] && typeof parsed[effectiveConsoleEnv] === 'object'
          ? (parsed[effectiveConsoleEnv] as Record<string, unknown>)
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
        'console_url', 'dashboard_url', 'control_url', 'url', 'dashboardUrl', 'controlUrl',
        'AISAAS_CONSOLE_URL', 'AISAAS_CONTROL_URL', 'AISAAS_DASHBOARD_URL', 'DASHBOARD_URL',
      ]
      const tokenKeys = [
        'token', 'api_token', 'access_token', 'control_token', 'apiToken',
        'AISAAS_CONSOLE_TOKEN', 'AISAAS_CONTROL_TOKEN', 'AISAAS_API_TOKEN', 'DASHBOARD_API_TOKEN',
      ]

      if (!dashboardUrl) dashboardUrl = pickStr(scoped, urlKeys) ?? pickStr(parsed, urlKeys)
      if (!token) token = pickStr(scoped, tokenKeys) ?? pickStr(parsed, tokenKeys)
    } catch {
      // ignore malformed auth.json
    }
  }

  const envFile = join(configDir, effectiveConsoleEnv === 'sandbox' ? 'sandbox.env' : 'prod.env')
  if ((!dashboardUrl || !token) && existsSync(envFile)) {
    try {
      const raw = readFileSync(envFile, 'utf8')
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim().replace(/^export\s+/, '')
        if (!trimmed || trimmed.startsWith('#')) continue
        const eqIdx = trimmed.indexOf('=')
        if (eqIdx <= 0) continue
        const key = trimmed.slice(0, eqIdx).trim()
        const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '')
        if (!val) continue
        if (
          !dashboardUrl &&
          (key === 'AISAAS_CONSOLE_URL' ||
            key === 'AISAAS_CONTROL_URL' ||
            key === 'AISAAS_DASHBOARD_URL' ||
            key === 'DASHBOARD_URL' ||
            (effectiveConsoleEnv === 'sandbox'
              ? key === 'DASHBOARD_SANDBOX_URL'
              : key === 'DASHBOARD_PROD_URL'))
        ) {
          dashboardUrl = val
        }
        if (
          !token &&
          (key === 'AISAAS_CONSOLE_TOKEN' ||
            key === 'AISAAS_DASHBOARD_TOKEN' ||
            key === 'AISAAS_API_TOKEN' ||
            key === 'DASHBOARD_API_TOKEN' ||
            key === 'AISAAS_CONTROL_TOKEN' ||
            key === 'AISAAS_TOKEN')
        ) {
          token = val
        }
      }
    } catch {
      // ignore unreadable env file
    }
  }

  if (!dashboardUrl || !token) {
    try {
      const boot = resolveBootstrapContext()
      const bootEnv = boot.profile?.default_env ?? 'production'
      if (boot.profile && bootEnv === effectiveConsoleEnv) {
        if (!dashboardUrl && boot.profile.dashboard_url) {
          dashboardUrl = boot.profile.dashboard_url
        }
        if (!token && boot.profile.token) {
          token = boot.profile.token
        }
      }
    } catch {
      // ignore malformed config.json
    }
  }

  const hasCallerExplicitSandboxUrl =
    Boolean(
      process.env.AISAAS_CONSOLE_URL?.trim() ||
        process.env.AISAAS_CONTROL_URL?.trim() ||
        process.env.AISAAS_DASHBOARD_URL?.trim() ||
        process.env.DASHBOARD_URL?.trim() ||
        process.env.DASHBOARD_SANDBOX_URL?.trim(),
    ) && !process.env.AISAAS_BOOTSTRAPPED_URL
  if (
    envName === 'sandbox' &&
    !explicitConsoleEnv &&
    (!dashboardUrl || (!token && !hasCallerExplicitSandboxUrl))
  ) {
    const prodFallback = readSavedProductionControlPlaneCredentials({
      ...(opts?.homeOverride ? { homeOverride: opts.homeOverride } : {}),
    })
    if (prodFallback.dashboardUrl && prodFallback.token) {
      dashboardUrl = prodFallback.dashboardUrl
      token = prodFallback.token
    } else if (!dashboardUrl && prodFallback.dashboardUrl) {
      dashboardUrl = prodFallback.dashboardUrl
    }
  }

  return {
    dashboardUrl: dashboardUrl?.trim() || undefined,
    token: token?.trim() || undefined,
    workspaceId: resolveActiveWorkspaceId(),
  }
}
