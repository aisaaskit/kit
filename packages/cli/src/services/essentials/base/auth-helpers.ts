import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  existsSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { basename, dirname, join, relative, resolve } from 'node:path'
import {
  compareSemver,
  controlApiPath,
  EXIT_CODES,
  parseSemver,
  type CommandSpec,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { loadAppLinksState } from '../../../core/app-links.js'
import { writeFileAtomicSecure } from '../../../core/atomic-fs.js'
import {
  AUTH_REQUIRED_CODE,
  AUTH_TOKEN_EXPIRED_CODE,
  FORBIDDEN_CODE,
  loginCommand,
} from '../../../core/auth-required.js'
import {
  ConsoleHttpError,
  consoleFetchJson,
  formatPlanOrCreditGateError,
  resolveConsoleConnection,
} from '../../../core/console-client.js'
import {
  clearVaultCredentialCache,
  CREDENTIAL_EXPIRING_SOON_WINDOW_DAYS,
  extractExpiringSoonCredentials,
  type ExpiringSoonCredential,
} from '../../../core/credential-vault.js'
import { CLI_API_VERSION, CLI_VERSION, resolveMonorepoRoot } from '../../../core/constants.js'
import {
  assertSecureConsoleUrl,
  loadGlobalConfig,
  resolveActiveWorkspaceId,
  resolveBootstrapContext,
  saveGlobalConfig,
  setActiveContextWorkspace,
  syncActiveContextCredentials,
} from '../../../core/context-store.js'
import { CliExecutionError, okResult } from '../../../core/envelope.js'
import { resolveConfigDir } from '../../../core/paths.js'
import { loadPluginsIntoRegistry } from '../../../core/plugins.js'
import { findAncestorWranglerConfigs, resolveWranglerConfigPath } from '../../../core/project-paths.js'
import { CommandRegistry } from '../../../core/registry.js'
import {
  evaluateGlobalCliPolicy,
  inspectGlobalDualPackageDrift,
  refreshGlobalCliPolicy,
} from '../../../core/update-notifier.js'
import { parseJsonc } from '../../../core/yaml.js'
import { inspectProjectTelemetryReadiness, probeProjectTelemetry } from '../../project/env/index.js'
import { runCliContractSelfAudit } from '../../project/qa/index.js'
import { runSkillDoctorAudit, type SkillDoctorWarning } from '../skill.js'
import {
  fetchRemoteSdkPolicy,
  inspectProjectSdkVersions,
} from '../../project/version-policy.js'


export function evaluateDoctorNodeVersion(
  rawNodeVersion: string = process.versions.node,
): { ok: boolean; major: number; minor: number; sqliteSupported: boolean; detail: string } {
  const cleaned = rawNodeVersion.trim().replace(/^v/i, '')
  const [majorStr, minorStr] = cleaned.split('.')
  const major = Number(majorStr ?? 0)
  const minor = Number(minorStr ?? 0)
  const validNumbers = Number.isFinite(major) && Number.isFinite(minor)
  const ok = validNumbers && major >= 20
  const sqliteSupported = validNumbers && (major > 22 || (major === 22 && minor >= 5))
  const display = rawNodeVersion.trim().startsWith('v')
    ? rawNodeVersion.trim()
    : `v${cleaned}`
  return {
    ok,
    major,
    minor,
    sqliteSupported,
    detail: !ok
      ? `Node ${display} is unsupported (requires Node >=20.0.0; node:sqlite requires Node >=22.5.0)`
      : sqliteSupported
        ? `Node ${display} (node:sqlite requires Node >=22.5.0)`
        : `Node ${display} (Node >=20.0.0 LTS compatible; local node:sqlite requires Node >=22.5.0)`,
  }
}

export function cloneBuiltinSurface(source: CommandRegistry): CommandRegistry {
  const fresh = new CommandRegistry()
  for (const cmd of source.listAll()) {
    if (cmd.owner === 'builtin') {
      fresh.register(cmd.spec, cmd.handler, {
        service: cmd.subNamespace ?? cmd.service,
        owner: 'builtin',
      })
    }
  }
  return fresh
}

export function getCredentialsFilePath(env: 'production' | 'sandbox'): string {
  return join(resolveConfigDir(), env === 'sandbox' ? 'sandbox.env' : 'prod.env')
}

export function getConfigFilePath(): string {
  return join(resolveConfigDir(), 'preferences.json')
}

const SENSITIVE_CONFIG_KEY_RE = /(?:token|secret|password|key)/i

export function isSensitiveConfigKey(key: string): boolean {
  return SENSITIVE_CONFIG_KEY_RE.test(key)
}

export function readUserConfig(configPath: string): Record<string, string> {
  if (!existsSync(configPath)) return {}
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (v !== undefined && v !== null) {
        out[k] = typeof v === 'string' ? v : JSON.stringify(v)
      }
    }
    return out
  } catch {
    return {}
  }
}

export function writeUserConfig(configPath: string, data: Record<string, string>): void {
  const sorted: Record<string, string> = {}
  for (const k of Object.keys(data).sort()) {
    sorted[k] = data[k]
  }
  writeFileAtomicSecure(configPath, JSON.stringify(sorted, null, 2) + '\n', 0o600)
}

export function validateAndNormalizeDashboardUrl(
  rawUrl: string,
  opts?: { allowInsecureHttp?: boolean },
): string {
  return assertSecureConsoleUrl(rawUrl, opts)
}

export function parseEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {}
  let content: string
  try {
    content = readFileSync(filePath, 'utf8')
  } catch {
    return {}
  }
  const result: Record<string, string> = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^export\s+/, '')
    if (!line || line.startsWith('#')) continue
    const eqIdx = line.indexOf('=')
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim()
    let val = line.slice(eqIdx + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1)
    }
    result[key] = val
  }
  return result
}

export function inspectCredentialsProfile(env: 'production' | 'sandbox'): {
  env: 'production' | 'sandbox'
  credentials_file: string
  exists: boolean
  authenticated: boolean
  dashboard_url: string | null
} {
  const filePath = getCredentialsFilePath(env)
  const exists = existsSync(filePath)
  if (!exists) {
    return {
      env,
      credentials_file: filePath,
      exists: false,
      authenticated: false,
      dashboard_url: null,
    }
  }
  const vars = parseEnvFile(filePath)
  const hasToken = Boolean(
    (vars.AISAAS_CONSOLE_TOKEN && vars.AISAAS_CONSOLE_TOKEN.trim().length > 0) ||
      (vars.AISAAS_DASHBOARD_TOKEN && vars.AISAAS_DASHBOARD_TOKEN.trim().length > 0) ||
      (vars.DASHBOARD_API_TOKEN && vars.DASHBOARD_API_TOKEN.trim().length > 0) ||
      (vars.AISAAS_CONTROL_TOKEN && vars.AISAAS_CONTROL_TOKEN.trim().length > 0),
  )
  const dashboardUrl =
    vars.AISAAS_CONSOLE_URL ||
    vars.AISAAS_DASHBOARD_URL ||
    vars.AISAAS_CONTROL_URL ||
    (env === 'sandbox' ? vars.DASHBOARD_SANDBOX_URL : vars.DASHBOARD_PROD_URL) ||
    null

  return {
    env,
    credentials_file: filePath,
    exists: true,
    authenticated: hasToken,
    dashboard_url: dashboardUrl,
  }
}

export function writeCredentialsFile(
  env: 'production' | 'sandbox',
  dashboardUrl: string,
  token: string,
): string {
  if (/[\r\n]/.test(dashboardUrl) || /[\r\n]/.test(token)) {
    throw new CliExecutionError({
      code: 'INVALID_CREDENTIALS_VALUE',
      category: 'auth',
      reason: 'Refusing to write credentials containing newline characters.',
      exitCode: EXIT_CODES.EXECUTION_FAILED,
    })
  }
  const credPath = getCredentialsFilePath(env)
  const envUrlKey = env === 'sandbox' ? 'DASHBOARD_SANDBOX_URL' : 'DASHBOARD_PROD_URL'
  const lines = [
    `AISAAS_CONSOLE_URL=${dashboardUrl}`,
    `AISAAS_DASHBOARD_URL=${dashboardUrl}`,
    `AISAAS_CONTROL_URL=${dashboardUrl}`,
    `AISAAS_CONSOLE_TOKEN=${token}`,
    `DASHBOARD_API_TOKEN=${token}`,
    `AISAAS_CONTROL_TOKEN=${token}`,
    `${envUrlKey}=${dashboardUrl}`,
  ]
  writeFileAtomicSecure(credPath, lines.join('\n') + '\n', 0o600)
  return credPath
}

export async function revokeCliTokenBestEffort(dashboardUrl: string, token: string): Promise<boolean> {
  try {
    const baseUrl = assertSecureConsoleUrl(dashboardUrl).replace(/\/+$/, '')
    const res = await fetch(`${baseUrl}/v1/auth/revoke-self`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    })
    return res.ok
  } catch {
    return false
  }
}

export function extractRemoteIdentityInfo(payload: unknown): {
  remoteWorkspace?: string
  remoteIdentity?: Record<string, unknown>
  projectsCount?: number | null
} {
  if (!payload || typeof payload !== 'object') return {}
  if (Array.isArray(payload)) {
    return { projectsCount: payload.length }
  }
  const rec = payload as Record<string, unknown>
  const nested =
    rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)
      ? (rec.data as Record<string, unknown>)
      : null

  let projectsCount: number | null | undefined
  if (Array.isArray(rec.projects)) projectsCount = rec.projects.length
  else if (Array.isArray(rec.data)) projectsCount = rec.data.length

  const pickWs = (obj: Record<string, unknown> | null): string | undefined => {
    if (!obj) return undefined
    for (const k of ['workspace_id', 'active_workspace', 'workspaceId']) {
      const v = obj[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
    if (typeof obj.workspace === 'string' && obj.workspace.trim()) return obj.workspace.trim()
    if (obj.workspace && typeof obj.workspace === 'object' && !Array.isArray(obj.workspace)) {
      const wsObj = obj.workspace as Record<string, unknown>
      for (const k of ['id', 'workspace_id', 'slug', 'name']) {
        const v = wsObj[k]
        if (typeof v === 'string' && v.trim()) return v.trim()
      }
    }
    return undefined
  }
  const remoteWorkspace = pickWs(rec) ?? pickWs(nested)

  const pickIdentity = (obj: Record<string, unknown> | null): Record<string, unknown> | undefined => {
    if (!obj) return undefined
    const candidate =
      (obj.user && typeof obj.user === 'object' && !Array.isArray(obj.user)
        ? (obj.user as Record<string, unknown>)
        : undefined) ??
      (obj.identity && typeof obj.identity === 'object' && !Array.isArray(obj.identity)
        ? (obj.identity as Record<string, unknown>)
        : undefined) ??
      (obj.actor && typeof obj.actor === 'object' && !Array.isArray(obj.actor)
        ? (obj.actor as Record<string, unknown>)
        : undefined)
    const source = candidate ?? obj
    const out: Record<string, unknown> = {}
    for (const key of ['id', 'user_id', 'email', 'name', 'role', 'auth_type', 'token_name']) {
      const val = source[key]
      if (typeof val === 'string' && val.trim()) {
        out[key] = val.trim()
      }
    }
    if (Object.keys(out).length === 0) return undefined
    return out
  }
  const remoteIdentity = pickIdentity(rec) ?? pickIdentity(nested)

  return {
    ...(remoteWorkspace ? { remoteWorkspace } : {}),
    ...(remoteIdentity ? { remoteIdentity } : {}),
    ...(projectsCount !== undefined ? { projectsCount } : {}),
  }
}

export async function probeWhoamiRemoteSession(
  dashboardUrl: string,
  token: string,
  env: 'production' | 'sandbox',
  workspaceId?: string,
): Promise<{
  authenticated: boolean
  sessionVerified: boolean
  sessionStatus: 'verified' | 'expired' | 'forbidden' | 'unreachable'
  sessionError: {
    code: string
    http_status: number | null
    message: string
    hint: string
  } | null
  reauthCommand: string | null
  notice: string | null
  remoteWorkspace?: string
  remoteIdentity?: Record<string, unknown>
  projectsCount?: number | null
}> {
  const loginCmd = loginCommand(env)
  let baseUrl: string
  try {
    baseUrl = assertSecureConsoleUrl(dashboardUrl).replace(/\/+$/, '')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      authenticated: false,
      sessionVerified: false,
      sessionStatus: 'unreachable',
      sessionError: {
        code: 'AUTH_INVALID_URL',
        http_status: null,
        message: msg,
        hint: `Configure a valid HTTPS Console URL or re-run \`${loginCmd}\`.`,
      },
      reauthCommand: loginCmd,
      notice: `Cannot probe session: ${msg}`,
    }
  }

  const timeoutMs = Math.max(50, Number(process.env.AISAAS_WHOAMI_TIMEOUT_MS) || 5000)
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
    Accept: 'application/json',
    ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
  }
  let response: Response
  try {
    response = await fetch(`${baseUrl}/v1/control/projects`, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    const msg = `Failed to reach ${baseUrl}/v1/control/projects: ${err instanceof Error ? err.message : String(err)}`
    return {
      authenticated: false,
      sessionVerified: false,
      sessionStatus: 'unreachable',
      sessionError: {
        code: 'AUTH_NETWORK_ERROR',
        http_status: null,
        message: msg,
        hint: 'Check Console URL and network connectivity, then retry.',
      },
      reauthCommand: null,
      notice: `Could not verify session against ${baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  if (response.ok) {
    let extracted: {
      remoteWorkspace?: string
      remoteIdentity?: Record<string, unknown>
      projectsCount?: number | null
    } = {}
    try {
      extracted = extractRemoteIdentityInfo(await response.json())
    } catch {
      extracted = {}
    }

    if (!extracted.remoteIdentity || (!extracted.remoteWorkspace && !workspaceId)) {
      try {
        const meRes = await fetch(`${baseUrl}/v1/auth/me`, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(Math.min(timeoutMs, 2500)),
        })
        if (meRes.ok) {
          const meInfo = extractRemoteIdentityInfo(await meRes.json())
          if (!extracted.remoteIdentity && meInfo.remoteIdentity) {
            extracted.remoteIdentity = meInfo.remoteIdentity
          }
          if (!extracted.remoteWorkspace && meInfo.remoteWorkspace) {
            extracted.remoteWorkspace = meInfo.remoteWorkspace
          }
        }
      } catch {
        // Best-effort enrichment; ignore if /v1/auth/me is unavailable
      }
    }

    return {
      authenticated: true,
      sessionVerified: true,
      sessionStatus: 'verified',
      sessionError: null,
      reauthCommand: null,
      notice: null,
      ...(extracted.remoteWorkspace ? { remoteWorkspace: extracted.remoteWorkspace } : {}),
      ...(extracted.remoteIdentity ? { remoteIdentity: extracted.remoteIdentity } : {}),
      ...(extracted.projectsCount !== undefined ? { projectsCount: extracted.projectsCount } : {}),
    }
  }

  if (response.status === 401) {
    return {
      authenticated: false,
      sessionVerified: false,
      sessionStatus: 'expired',
      sessionError: {
        code: AUTH_TOKEN_EXPIRED_CODE,
        http_status: 401,
        message: `Token rejected by ${baseUrl} (HTTP 401).`,
        hint: `Run \`${loginCmd}\` to refresh credentials.`,
      },
      reauthCommand: loginCmd,
      notice: `Credentials present for ${env}, but token was rejected by ${baseUrl} (HTTP 401). Run \`${loginCmd}\` to refresh credentials.`,
    }
  }

  if (response.status === 402 || response.status === 403) {
    const errBody = await response.text().catch(() => '')
    const gateError = formatPlanOrCreditGateError({
      status: response.status,
      body: errBody,
      consoleUrl: baseUrl,
    })
    if (gateError) {
      return {
        authenticated: false,
        sessionVerified: false,
        sessionStatus: 'forbidden',
        sessionError: {
          code: gateError.code,
          http_status: response.status,
          message: gateError.reason,
          hint: gateError.hint ?? 'Inspect plan entitlements via `aisaaskit console workspace billing`.',
        },
        reauthCommand: null,
        notice: gateError.reason,
      }
    }
    if (response.status === 403) {
      return {
        authenticated: false,
        sessionVerified: false,
        sessionStatus: 'forbidden',
        sessionError: {
          code: FORBIDDEN_CODE,
          http_status: 403,
          message: `Access denied by ${baseUrl} (HTTP 403).`,
          hint: 'Verify your workspace/role permissions in AISaaS Console (/access).',
        },
        reauthCommand: loginCmd,
        notice: `Credentials present for ${env}, but Console returned HTTP 403 Forbidden from ${baseUrl}.`,
      }
    }
  }

  return {
    authenticated: false,
    sessionVerified: false,
    sessionStatus: 'unreachable',
    sessionError: {
      code: 'AUTH_VERIFICATION_FAILED',
      http_status: response.status,
      message: `Session verification failed against ${baseUrl}/v1/control/projects (HTTP ${response.status}).`,
      hint: 'Check Console availability and retry.',
    },
    reauthCommand: null,
    notice: `Session verification failed against ${baseUrl} (HTTP ${response.status}).`,
  }
}

export async function verifyControlToken(
  dashboardUrl: string,
  token: string,
): Promise<{ projectsCount: number | null }> {
  let response: Response
  try {
    response = await fetch(`${dashboardUrl}/v1/control/projects`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err) {
    throw new CliExecutionError({
      code: 'AUTH_NETWORK_ERROR',
      category: 'auth',
      reason: `Failed to connect to ${dashboardUrl}/v1/control/projects: ${(err as Error).message}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
    })
  }

  if (response.status === 402 || response.status === 403) {
    const errBody = await response.text().catch(() => '')
    const gateError = formatPlanOrCreditGateError({
      status: response.status,
      body: errBody,
      consoleUrl: dashboardUrl,
    })
    if (gateError) {
      throw gateError
    }
  }

  if (response.status === 401 || response.status === 403) {
    throw new CliExecutionError({
      code: 'AUTH_INVALID_TOKEN',
      category: 'auth',
      reason: `Authentication rejected by ${dashboardUrl} (HTTP ${response.status}).`,
      exitCode: response.status === 401 ? EXIT_CODES.AWAITING_AUTH : EXIT_CODES.FORBIDDEN,
      hint: 'Verify your bearer token or re-run `aisaaskit login`.',
    })
  }

  if (!response.ok) {
    throw new CliExecutionError({
      code: 'AUTH_VERIFICATION_FAILED',
      category: 'auth',
      reason: `Token verification failed against ${dashboardUrl}/v1/control/projects (HTTP ${response.status}).`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: response.status >= 500,
    })
  }

  let projectsCount: number | null = null
  try {
    const body = (await response.json()) as unknown
    if (Array.isArray(body)) {
      projectsCount = body.length
    } else if (body && typeof body === 'object') {
      const rec = body as Record<string, unknown>
      if (Array.isArray(rec.projects)) projectsCount = rec.projects.length
      else if (Array.isArray(rec.data)) projectsCount = rec.data.length
    }
  } catch {
    projectsCount = null
  }

  return { projectsCount }
}

export function computePkceS256Challenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier, 'ascii').digest('base64url')
}

export function generatePkceChallenge(): {
  codeVerifier: string
  codeChallenge: string
  codeChallengeMethod: 'S256'
} {
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = computePkceS256Challenge(codeVerifier)
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
  }
}

export async function exchangeCliAuthCode(
  dashboardUrl: string,
  code: string,
  state: string,
  redirectUri: string,
  codeVerifier?: string,
): Promise<{ token: string; workspaceId?: string }> {
  let response: Response
  try {
    response = await fetch(`${dashboardUrl}/v1/auth/cli-exchange`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
        Accept: 'application/json',
      },
      body: JSON.stringify({
        code,
        state,
        redirect_uri: redirectUri,
        ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err) {
    throw new CliExecutionError({
      code: 'AUTH_NETWORK_ERROR',
      category: 'auth',
      reason: `Failed to reach ${dashboardUrl}/v1/auth/cli-exchange: ${(err as Error).message}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
    })
  }

  if (response.status === 401 || response.status === 403) {
    throw new CliExecutionError({
      code: 'AUTH_EXCHANGE_FORBIDDEN',
      category: 'auth',
      reason: `CLI authorization code exchange rejected (HTTP ${response.status}).`,
      exitCode: EXIT_CODES.FORBIDDEN,
    })
  }

  if (!response.ok) {
    throw new CliExecutionError({
      code: 'AUTH_EXCHANGE_FAILED',
      category: 'auth',
      reason: `CLI authorization code exchange failed (HTTP ${response.status}).`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: response.status >= 500,
    })
  }

  let body: Record<string, unknown>
  try {
    body = (await response.json()) as Record<string, unknown>
  } catch {
    throw new CliExecutionError({
      code: 'AUTH_EXCHANGE_INVALID_RESPONSE',
      category: 'auth',
      reason: 'CLI exchange endpoint returned non-JSON response.',
      exitCode: EXIT_CODES.EXECUTION_FAILED,
    })
  }

  const nested = body.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : null
  const rawToken =
    body.token ??
    body.access_token ??
    body.api_token ??
    nested?.token ??
    nested?.access_token ??
    nested?.api_token

  if (typeof rawToken !== 'string' || rawToken.trim().length === 0 || /[\r\n]/.test(rawToken)) {
    throw new CliExecutionError({
      code: 'AUTH_EXCHANGE_INVALID_RESPONSE',
      category: 'auth',
      reason: 'CLI exchange response did not include a valid bearer token.',
      exitCode: EXIT_CODES.EXECUTION_FAILED,
    })
  }

  const rawWorkspace =
    body.workspace_id ??
    nested?.workspace_id ??
    body.workspace ??
    nested?.workspace
  const workspaceId =
    typeof rawWorkspace === 'string' && rawWorkspace.trim().length > 0
      ? rawWorkspace.trim()
      : undefined

  return { token: rawToken.trim(), workspaceId }
}

export function safeStateEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function isLoopbackHost(hostname: string): boolean {
  const lowered = hostname.toLowerCase()
  return (
    lowered === 'localhost' ||
    lowered === '127.0.0.1' ||
    lowered === '[::1]' ||
    lowered === '::1' ||
    lowered.endsWith('.localhost')
  )
}

/**
 * Build a safe, shell-free browser launch command (rejecting anything except https:// or loopback http://).
 * Avoids Windows `cmd /c start` `&` truncation and shell metacharacter injection.
 */
export function buildBrowserOpenCommand(
  rawUrl: string,
  platform: NodeJS.Platform = process.platform,
): { bin: string; args: string[] } | null {
  if (/[\r\n\0]/.test(rawUrl)) return null
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  const allowed =
    parsed.protocol === 'https:' ||
    (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
  if (!allowed) return null

  const safeHref = parsed.href
  if (platform === 'darwin') {
    return { bin: 'open', args: [safeHref] }
  }
  if (platform === 'win32') {
    return { bin: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', safeHref] }
  }
  return { bin: 'xdg-open', args: [safeHref] }
}

export async function runBrowserLoginFlow(
  dashboardUrl: string,
  opts: {
    noBrowser: boolean
    timeoutSeconds: number
    stderr: (line: string) => void
  },
): Promise<{ code: string; state: string; redirectUri: string; codeVerifier: string }> {
  const expectedState = randomBytes(24).toString('hex')
  const { codeVerifier, codeChallenge, codeChallengeMethod } = generatePkceChallenge()

  return await new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let redirectUri = ''

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let reqUrl: URL
      try {
        reqUrl = new URL(req.url ?? '/', redirectUri || 'http://127.0.0.1')
      } catch {
        res.statusCode = 400
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.setHeader('Connection', 'close')
        res.end('Invalid request URL')
        return
      }

      if (reqUrl.pathname !== '/callback') {
        res.statusCode = 404
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.setHeader('Connection', 'close')
        res.end('Not found')
        return
      }

      const errorParam = reqUrl.searchParams.get('error')
      const code = reqUrl.searchParams.get('code')
      const state = reqUrl.searchParams.get('state')

      if (errorParam) {
        res.statusCode = 400
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Connection', 'close')
        if (!state || !safeStateEquals(state, expectedState)) {
          res.end(
            '<html><body><h1>Invalid callback</h1><p>Missing or invalid state parameter.</p></body></html>',
          )
          return
        }
        res.end(
          '<html><body><h1>Authorization failed</h1><p>You may close this tab.</p></body></html>',
          () => {
            finishWithError(
              new CliExecutionError({
                code: 'AUTH_CALLBACK_ERROR',
                category: 'auth',
                reason: `Authorization denied: ${errorParam}`,
                exitCode: EXIT_CODES.FORBIDDEN,
              }),
            )
          },
        )
        return
      }

      // Reject missing/invalid state or missing code with HTTP 400 WITHOUT aborting the active listener!
      if (!code || !state || !safeStateEquals(state, expectedState)) {
        res.statusCode = 400
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Connection', 'close')
        res.end(
          '<html><body><h1>Invalid callback</h1><p>Missing code or state mismatch.</p></body></html>',
        )
        return
      }

      res.statusCode = 200
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Connection', 'close')
      res.end(
        '<html><body><h1>AISaaS CLI Authenticated</h1><p>You may close this tab and return to your terminal.</p></body></html>',
        () => {
          finishWithSuccess({ code, state, redirectUri, codeVerifier })
        },
      )
    })

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      server.close()
      server.closeAllConnections?.()
    }

    const finishWithSuccess = (value: {
      code: string
      state: string
      redirectUri: string
      codeVerifier: string
    }) => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(value)
    }

    const finishWithError = (err: CliExecutionError) => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(err)
    }

    server.on('error', (err) => {
      finishWithError(
        new CliExecutionError({
          code: 'AUTH_CALLBACK_SERVER_ERROR',
          category: 'auth',
          reason: `Failed to start local OAuth callback server: ${err.message}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        }),
      )
    })

    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo | null
      if (!address) {
        finishWithError(
          new CliExecutionError({
            code: 'AUTH_CALLBACK_SERVER_ERROR',
            category: 'auth',
            reason: 'Failed to determine local callback server port.',
            exitCode: EXIT_CODES.EXECUTION_FAILED,
          }),
        )
        return
      }

      redirectUri = `http://127.0.0.1:${address.port}/callback`
      const authorizeUrl = `${dashboardUrl}/cli/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(expectedState)}&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=${encodeURIComponent(codeChallengeMethod)}`

      opts.stderr(`Open this URL to authorize AISaaS CLI:\n${authorizeUrl}`)

      if (!opts.noBrowser) {
        try {
          const openCmd = buildBrowserOpenCommand(authorizeUrl)
          if (openCmd) {
            const child = spawn(openCmd.bin, openCmd.args, { detached: true, stdio: 'ignore' })
            child.on('error', () => {})
            child.unref()
          }
        } catch {
          // Best-effort browser open; URL is already printed to stderr.
        }
      }

      timer = setTimeout(() => {
        finishWithError(
          new CliExecutionError({
            code: 'AUTH_TIMEOUT',
            category: 'auth',
            reason: `Timed out after ${opts.timeoutSeconds}s waiting for browser login callback.`,
            exitCode: EXIT_CODES.TIMEOUT,
            hint: 'Retry `aisaaskit login` (or `aisaaskit login --no-browser` over SSH). For headless CI/CD, use a Console-issued scoped token via `aisaaskit login --token <scoped-token>`.',
          }),
        )
      }, opts.timeoutSeconds * 1000)
      timer.unref?.()
    })
  })
}

