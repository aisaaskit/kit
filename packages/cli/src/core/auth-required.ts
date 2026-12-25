import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { CliExecutionError } from './envelope.js'

/**
 * Canonical AISaaS Console auth error helpers (dws-inspired).
 *
 * - `AUTH_REQUIRED` (exit 4 = AWAITING_AUTH): local credentials missing.
 * - `AUTH_TOKEN_EXPIRED` (exit 4 = AWAITING_AUTH): server rejected token (HTTP 401).
 * - `FORBIDDEN` (exit 6 = EXIT_CODES.FORBIDDEN): authenticated but lacking permission (HTTP 403).
 */
export const AUTH_REQUIRED_CODE = 'AUTH_REQUIRED'
export const AUTH_REQUIRED_LOCAL_ONLY_CODE = 'AUTH_REQUIRED_LOCAL_ONLY'
export const AUTH_TOKEN_EXPIRED_CODE = 'AUTH_TOKEN_EXPIRED'
export const FORBIDDEN_CODE = 'FORBIDDEN'

function isDefaultProductionEnv(env: string | undefined): boolean {
  return !env || env === 'production'
}

export function loginCommand(env: string): string {
  return isDefaultProductionEnv(env) ? 'aisaaskit login' : `aisaaskit login --env ${env}`
}

export function whoamiCommand(env: string): string {
  return isDefaultProductionEnv(env) ? 'aisaaskit whoami' : `aisaaskit whoami --env ${env}`
}

/** Hint shared by AUTH_REQUIRED and real 401/403 responses. */
export function authLoginHint(env: string, extra?: string): string {
  const loginCmd = loginCommand(env)
  const whoamiCmd = whoamiCommand(env)
  if (extra) {
    return `Run \`${loginCmd}\` to authenticate. ${extra}`
  }
  return `Run \`${loginCmd}\` to authenticate, or \`${whoamiCmd}\` to check status.`
}

export function authRequiredError(opts: {
  env: string
  legacyCode: string
  missing?: Array<'url' | 'token'>
  extraHint?: string
}): CliExecutionError {
  const env = opts.env || 'production'
  const envSuffix = isDefaultProductionEnv(env) ? '' : ` (${env})`
  return new CliExecutionError({
    code: AUTH_REQUIRED_CODE,
    category: 'auth',
    reason: `Not logged in to AISaaS Console${envSuffix}.`,
    exitCode: EXIT_CODES.AWAITING_AUTH,
    retryable: false,
    hint: authLoginHint(env, opts.extraHint),
    details: {
      legacy_code: opts.legacyCode,
      env,
      missing: opts.missing ?? ['url'],
      login_command: loginCommand(env),
      whoami_command: whoamiCommand(env),
    },
  })
}

export function authTokenExpiredError(opts: {
  env: string
  endpoint?: string
  status?: number
  extraHint?: string
}): CliExecutionError {
  const env = opts.env || 'production'
  const envSuffix = isDefaultProductionEnv(env) ? '' : ` (${env})`
  const status = opts.status ?? 401
  const baseHint = `Run \`${loginCommand(env)}\` to sign in again.`
  return new CliExecutionError({
    code: AUTH_TOKEN_EXPIRED_CODE,
    category: 'auth',
    reason: `Your AISaaS Console session${envSuffix} has expired or was revoked.`,
    exitCode: EXIT_CODES.AWAITING_AUTH,
    retryable: false,
    hint: opts.extraHint ? `${baseHint} ${opts.extraHint}` : baseHint,
    details: {
      env,
      status,
      ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
      login_command: loginCommand(env),
      whoami_command: whoamiCommand(env),
    },
  })
}

export function authForbiddenError(opts: {
  env: string
  endpoint?: string
  detail?: string
  extraHint?: string
}): CliExecutionError {
  const env = opts.env || 'production'
  const envSuffix = isDefaultProductionEnv(env) ? '' : ` (${env})`
  const trimmedDetail = opts.detail?.trim()
  const cleanDetail =
    trimmedDetail &&
    !trimmedDetail.startsWith('{') &&
    !trimmedDetail.startsWith('[') &&
    trimmedDetail.toLowerCase() !== 'forbidden' &&
    trimmedDetail.toLowerCase() !== 'permission denied'
      ? trimmedDetail
      : undefined
  const baseHint = `Run \`${whoamiCommand(env)}\` to inspect your workspace/role, or ask an admin to grant access in AISaaS Console (/access).`
  return new CliExecutionError({
    code: FORBIDDEN_CODE,
    category: 'auth',
    reason: `Permission denied for AISaaS Console${envSuffix}.${cleanDetail ? ` ${cleanDetail}` : ''}`,
    exitCode: EXIT_CODES.FORBIDDEN,
    retryable: false,
    hint: opts.extraHint ? `${baseHint} ${opts.extraHint}` : baseHint,
    details: {
      env,
      status: 403,
      ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
      whoami_command: whoamiCommand(env),
    },
  })
}

/** Notice for commands that silently degrade to local data without credentials. */
export function authRequiredLocalOnlyNotice(env: string): string {
  const envSuffix = isDefaultProductionEnv(env) ? '' : ` (${env})`
  return `${AUTH_REQUIRED_LOCAL_ONLY_CODE}: Showing local data only — not logged in to AISaaS Console${envSuffix}. Run: ${loginCommand(env)}`
}
