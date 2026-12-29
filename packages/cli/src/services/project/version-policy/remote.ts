import { createConsoleAuthHttpError, extractCleanConsoleMessage } from '../../../core/console-client.js'
export { createConsoleAuthHttpError, extractCleanConsoleMessage }
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, relative, resolve } from 'node:path'
import {
  compareSemver,
  DEFAULT_SDK_VERSION_POLICY,
  evaluateSdkVersionCompliance,
  EXIT_CODES,
  isSemverRangeStrictlyBelow,
  parseSemver,
  SDK_CORE_GOVERNED_PACKAGES,
  SDK_GOVERNED_PACKAGES,
  SDK_OPTIONAL_GOVERNED_PACKAGES,
  SdkVersionPolicySchema,
  type CommandSpec,
  type GovernedSdkPackageName,
  type OptionalGovernedSdkPackageName,
  type SdkVersionComplianceReport,
  type SdkVersionPolicy,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../../../core/argv.js'
import { CLI_API_VERSION, CLI_VERSION, resolveTemplatesDir } from '../../../core/constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../../../core/context-store.js'
import {
  authForbiddenError,
  authRequiredError,
  authTokenExpiredError,
} from '../../../core/auth-required.js'
import { formatPlanOrCreditGateError, resolveConsoleConnection } from '../../../core/console-client.js'
import { CliExecutionError, okResult } from '../../../core/envelope.js'
import { getGitHeadSha } from '../../../core/git.js'
import { stripJsCommentsPreservingLines } from '../../../core/js-lexer.js'
import { resolveConfigDir } from '../../../core/paths.js'
import { resolveWranglerConfigPath } from '../../../core/project-paths.js'
import type { CommandContext, CommandRegistry } from '../../../core/registry.js'
import { parseJsonc, parseYaml, stringifyYaml } from '../../../core/yaml.js'

import {
  inspectProjectSdkVersions,
  loadEffectiveSdkVersionPolicy,
  normalizeRawPolicyAliases,
  syncBuiltinPolicyWithCliVersion,
  type ProjectSdkInspection,
} from './policy-core.js'

export const SDK_POLICY_PACKAGES = SDK_GOVERNED_PACKAGES
export type SdkPolicyPackageName = GovernedSdkPackageName

export interface PolicyPackageLineRow {
  package: SdkPolicyPackageName
  latest: string
  recommended: string
  min_required: string
  blocked_versions: string[]
}

export function unpackPolicyPackageLines(policy: SdkVersionPolicy): PolicyPackageLineRow[] {
  const rows: PolicyPackageLineRow[] = []
  for (const pkg of SDK_POLICY_PACKAGES) {
    const line = policy.packages[pkg]
    if (!line) continue
    rows.push({
      package: pkg,
      latest: line.latest,
      recommended: line.recommended,
      min_required: line.min_required,
      blocked_versions: [...line.blocked_versions],
    })
  }
  return rows
}

export function normalizeExactSemver(raw: string, fieldLabel: string): string {
  const cleaned = raw.trim().replace(/^v/i, '')
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(cleaned) || !parseSemver(cleaned)) {
    throw new CliExecutionError({
      code: 'INVALID_SDK_POLICY_SEMVER',
      category: 'args',
      reason: `Invalid semver "${raw}" for ${fieldLabel}. Expected exact x.y.z version.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return cleaned
}

export function validateSdkVersionPolicyOrdering(rawPolicy: unknown): SdkVersionPolicy {
  let policy: SdkVersionPolicy
  try {
    policy = SdkVersionPolicySchema.parse(normalizeRawPolicyAliases(rawPolicy))
  } catch (err) {
    throw new CliExecutionError({
      code: 'INVALID_SDK_VERSION_POLICY',
      category: 'args',
      reason: `Invalid SDK version policy schema: ${err instanceof Error ? err.message : String(err)}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  for (const pkg of SDK_POLICY_PACKAGES) {
    const line = policy.packages[pkg]
    if (!line) continue
    line.min_required = normalizeExactSemver(line.min_required, `${pkg}.min_required`)
    line.recommended = normalizeExactSemver(line.recommended, `${pkg}.recommended`)
    line.latest = normalizeExactSemver(line.latest, `${pkg}.latest`)
    line.blocked_versions = line.blocked_versions.map((v, i) =>
      normalizeExactSemver(v, `${pkg}.blocked_versions[${i}]`),
    )

    if (compareSemver(line.min_required, line.recommended) > 0) {
      throw new CliExecutionError({
        code: 'INVALID_SDK_POLICY_ORDERING',
        category: 'args',
        reason: `Invalid semver ordering for ${pkg}: min_required (${line.min_required}) must be <= recommended (${line.recommended}).`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    if (compareSemver(line.recommended, line.latest) > 0) {
      throw new CliExecutionError({
        code: 'INVALID_SDK_POLICY_ORDERING',
        category: 'args',
        reason: `Invalid semver ordering for ${pkg}: recommended (${line.recommended}) must be <= latest (${line.latest}).`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
  }

  return policy
}

export function parseBlockedVersionsFlag(
  raw: FlagValue | undefined,
  flagName: string,
): string[] | undefined {
  if (raw === undefined || typeof raw === 'boolean') return undefined
  const chunks = Array.isArray(raw) ? raw : [raw]
  const tokens = chunks
    .flatMap((c) => c.split(','))
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (tokens.length === 0) return []
  if (tokens.length === 1 && tokens[0].toLowerCase() === 'none') return []
  return Array.from(new Set(tokens.map((t) => normalizeExactSemver(t, `--${flagName}`))))
}

export function resolveSdkPolicyDashboardConfig(opts?: {
  url?: string
  token?: string
  env?: string
  flags?: Record<string, FlagValue>
  contextName?: string
  workspaceId?: string
  allowInsecureHttp?: boolean
  allowSavedCredentials?: boolean
}): {
  baseUrl: string
  token?: string
  env: 'production' | 'sandbox'
  workspaceId?: string
  contextName?: string
  allowInsecureHttp?: boolean
} {
  const explicitEnv: 'production' | 'sandbox' | undefined =
    opts?.env === 'sandbox'
      ? 'sandbox'
      : opts?.env === 'production'
        ? 'production'
        : undefined

  if (opts?.allowSavedCredentials === false) {
    const envName = explicitEnv ?? 'production'
    const baseUrl = String(
      opts?.url ??
        (envName === 'sandbox'
          ? process.env.DASHBOARD_SANDBOX_URL ??
            process.env.AISAAS_CONSOLE_URL ??
            process.env.AISAAS_DASHBOARD_URL ??
            process.env.AISAAS_CONTROL_URL
          : process.env.AISAAS_CONSOLE_URL ??
            process.env.AISAAS_DASHBOARD_URL ??
            process.env.DASHBOARD_PROD_URL ??
            process.env.AISAAS_CONTROL_URL) ??
        '',
    ).trim()
    const token = (
      opts?.token ??
      process.env.AISAAS_CONSOLE_TOKEN ??
      process.env.AISAAS_DASHBOARD_TOKEN ??
      process.env.AISAAS_CONTROL_TOKEN ??
      process.env.AISAAS_API_TOKEN ??
      process.env.DASHBOARD_API_TOKEN ??
      process.env.AISAAS_TOKEN
    )?.trim()
    const allowInsecureHttp =
      opts?.allowInsecureHttp === true ||
      (opts?.flags ? getBooleanFlag(opts.flags, 'allow-insecure-http') : false)
    return {
      baseUrl: baseUrl.replace(/\/+$/, ''),
      token: token || undefined,
      env: envName,
      workspaceId: opts?.workspaceId,
      contextName: opts?.contextName,
      allowInsecureHttp,
    }
  }

  const conn = resolveConsoleConnection({
    ...(opts?.flags ? { flags: opts.flags } : {}),
    ...(explicitEnv ? { targetEnv: explicitEnv } : {}),
    ...(opts?.url !== undefined ? { url: opts.url } : {}),
    ...(opts?.token !== undefined ? { token: opts.token } : {}),
    ...(opts?.contextName ? { contextName: opts.contextName } : {}),
    ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
    ...(opts?.allowInsecureHttp !== undefined
      ? { allowInsecureHttp: opts.allowInsecureHttp }
      : {}),
    allowMissing: true,
    requireUrl: false,
    requireToken: false,
  })

  return {
    baseUrl: conn.baseUrl.replace(/\/+$/, ''),
    token: conn.token || undefined,
    env: explicitEnv ?? (conn.env === 'sandbox' ? 'sandbox' : 'production'),
    workspaceId: conn.workspaceId,
    contextName: conn.contextName,
    allowInsecureHttp: conn.allowInsecureHttp,
  }
}

export function resolveProjectIdForSdkReport(
  projectDir: string,
  explicitProject?: string,
): string {
  if (explicitProject && explicitProject.trim().length > 0) {
    return explicitProject.trim()
  }

  const root = resolve(projectDir)

  // 1. aisaas.config.ts
  const configPath = resolve(root, 'aisaas.config.ts')
  if (existsSync(configPath)) {
    try {
      const content = readFileSync(configPath, 'utf8')
      const match = /(?:projectId|project_id|id|slug|name)\s*:\s*['"]([a-zA-Z0-9._-]+)['"]/.exec(
        content,
      )
      if (match?.[1]) return match[1]
    } catch {
      // fall through
    }
  }

  // 2. .aisaas/profile.yaml
  const profilePath = resolve(root, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const profile = parseYaml(readFileSync(profilePath, 'utf8'))
      if (typeof profile.project_id === 'string' && profile.project_id.trim()) {
        return profile.project_id.trim()
      }
      if (typeof profile.name === 'string' && profile.name.trim()) {
        return profile.name.trim()
      }
    } catch {
      // fall through
    }
  }

  // 3. wrangler config (workerConfig in aisaas.config.ts, wrangler.jsonc/json/toml, worker/wrangler.*)
  const resolvedWrangler = resolveWranglerConfigPath(root)
  if (resolvedWrangler) {
    try {
      const content = readFileSync(resolvedWrangler.absolute, 'utf8')
      if (resolvedWrangler.absolute.endsWith('.toml')) {
        const headerPart = content.split(/^\s*\[/m)[0] ?? content
        const match = /^\s*name\s*=\s*['"]([a-zA-Z0-9._-]+)['"]/m.exec(headerPart)
        if (match?.[1]) return match[1]
      } else {
        const parsed = parseJsonc<{ name?: string }>(content)
        if (typeof parsed.name === 'string' && parsed.name.trim()) {
          return parsed.name.trim()
        }
      }
    } catch {
      // fall through
    }
  }

  // 5. package.json name
  const pkgJsonPath = resolve(root, 'package.json')
  if (existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { name?: string }
      if (typeof pkg.name === 'string' && pkg.name.trim()) {
        const cleaned = pkg.name.trim().replace(/^@[^/]+\//, '')
        if (cleaned) return cleaned
      }
    } catch {
      // fall through
    }
  }

  return basename(root) || 'aisaas-app'
}

export interface ProjectSdkHeartbeatPayload {
  cli_version: string
  core_version: string | null
  kit_version: string | null
  lock_cli_version: string | null
  lock_sdk_version: string | null
  source: 'cli_report' | 'graph_push' | 'deploy'
  plugins?: Record<string, string>
  capabilities?: string[]
  git_commit_sha?: string | null
}

export function detectProjectPlugins(projectDir: string): Record<string, string> {
  const out: Record<string, string> = {}
  try {
    const pkg = JSON.parse(readFileSync(join(projectDir, 'package.json'), 'utf8')) as Record<string, unknown>
    const deps = {
      ...((pkg.dependencies as Record<string, string> | undefined) ?? {}),
      ...((pkg.devDependencies as Record<string, string> | undefined) ?? {}),
    }
    for (const [name, range] of Object.entries(deps)) {
      if (!/^@aisaaskit\/plugin-/.test(name)) continue
      let ver = String(range).replace(/^[\^~>=<\s]+/, '')
      try {
        const inst = JSON.parse(readFileSync(join(projectDir, 'node_modules', name, 'package.json'), 'utf8')) as { version?: string }
        if (inst.version) ver = inst.version
      } catch {
        // fall back to declared range
      }
      out[name] = ver
    }
  } catch {
    // ignore
  }
  return out
}

const AGENT_SUBPATH_CAPABILITY_NAMES: Readonly<Record<string, string>> = {
  eval: 'agent-eval',
  skills: 'agent-skills',
  sandbox: 'sandbox',
  'workspace-fs': 'workspace-fs',
  'mcp-client': 'mcp-client',
  'mcp-server': 'mcp-server',
}

export function detectProjectCapabilities(projectDir: string): string[] {
  const caps = new Set<string>()
  const kitRe = /['"]@aisaas(?:kit)?\/kit\/([a-z0-9-]+)['"]/g
  const agentRootRe = /['"]@aisaaskit\/agent['"]/g
  const agentSubRe = /['"]@aisaaskit\/agent\/([a-z0-9-]+)['"]/g
  const extractorsRe = /['"]@aisaaskit\/extractors(?:\/[a-z0-9-]+)?['"]/g
  const gameSdkRe = /['"]@aisaaskit\/game-sdk(?:\/[a-z0-9-]+)?['"]/g
  const scannedFiles = new Set<string>()
  let scanned = 0

  const scanFile = (full: string, name: string): void => {
    if (scannedFiles.has(full) || scanned > 2000) return
    scannedFiles.add(full)
    scanned++
    try {
      const raw = readFileSync(full, 'utf8')
      const content = stripJsCommentsPreservingLines(raw, {
        stripHtmlComments: name.endsWith('.astro'),
      })
      for (const m of content.matchAll(kitRe)) caps.add(m[1]!)
      if (agentRootRe.test(content)) caps.add('agent')
      agentRootRe.lastIndex = 0
      for (const m of content.matchAll(agentSubRe)) {
        const sub = m[1]!
        caps.add(AGENT_SUBPATH_CAPABILITY_NAMES[sub] ?? `agent-${sub}`)
      }
      if (extractorsRe.test(content)) caps.add('extractors')
      extractorsRe.lastIndex = 0
      if (gameSdkRe.test(content)) caps.add('game-sdk')
      gameSdkRe.lastIndex = 0
    } catch {
      // ignore
    }
  }

  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || scanned > 2000) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue
      const full = resolve(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full, depth + 1)
      else if (/\.(ts|tsx|js|jsx|mjs|mts|cjs|astro)$/.test(name) && st.size < 512_000) {
        scanFile(full, name)
      }
    }
  }

  // Scan top-level entry files directly in projectDir
  try {
    for (const name of readdirSync(projectDir)) {
      if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue
      if (!/\.(ts|tsx|js|jsx|mjs|mts|cjs|astro)$/.test(name)) continue
      const full = resolve(projectDir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isFile() && st.size < 512_000) {
        scanFile(full, name)
      }
    }
  } catch {
    // ignore
  }

  for (const root of ['server', 'worker', 'shared', 'web/src', 'src'] as const) {
    walk(join(projectDir, root), 0)
  }
  return [...caps].sort()
}

function detectGitCommitSha(projectDir: string): string | null {
  return getGitHeadSha(projectDir)
}

export function buildProjectSdkHeartbeatPayload(
  projectDir: string,
  source: ProjectSdkHeartbeatPayload['source'],
  policyOverride?: SdkVersionPolicy,
): { inspection: ProjectSdkInspection; payload: ProjectSdkHeartbeatPayload } {
  const inspection = inspectProjectSdkVersions(
    projectDir,
    policyOverride ? { policyOverride } : undefined,
  )
  const corePkg = inspection.report.packages.find((p) => p.package === '@aisaaskit/core')
  const kitPkg = inspection.report.packages.find((p) => p.package === '@aisaaskit/kit')
  const plugins = detectProjectPlugins(projectDir)
  const capabilities = detectProjectCapabilities(projectDir)
  const gitSha = detectGitCommitSha(projectDir)
  return {
    inspection,
    payload: {
      cli_version: CLI_VERSION,
      core_version: corePkg?.installed ?? null,
      kit_version: kitPkg?.installed ?? null,
      lock_cli_version: inspection.lock_cli_version,
      lock_sdk_version: inspection.lock_sdk_version,
      source,
      ...(Object.keys(plugins).length > 0 ? { plugins } : {}),
      ...(capabilities.length > 0 ? { capabilities } : {}),
      ...(gitSha ? { git_commit_sha: gitSha } : {}),
    },
  }
}

export async function tryReportProjectSdkHeartbeat(opts: {
  dir: string
  projectId?: string
  env: string
  source: 'cli_report' | 'graph_push' | 'deploy'
  dryRun?: boolean
  url?: string
  token?: string
  fetchImpl?: typeof fetch
}): Promise<{ sent: boolean; status?: number }> {
  if (opts.dryRun) return { sent: false }
  try {
    const { baseUrl, token } = resolveSdkPolicyDashboardConfig({
      url: opts.url,
      token: opts.token,
      env: opts.env,
      allowSavedCredentials: false,
    })
    if (!baseUrl || !token) return { sent: false }
    const safeBaseUrl = assertSecureConsoleUrl(baseUrl)
    const projectId = resolveProjectIdForSdkReport(opts.dir, opts.projectId)
    const { payload } = buildProjectSdkHeartbeatPayload(opts.dir, opts.source)
    const fetchFn = opts.fetchImpl ?? globalThis.fetch
    const endpoint = `${safeBaseUrl}/v1/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(opts.env)}/sdk-heartbeat`
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        'user-agent': `aisaaskit-cli/${CLI_VERSION}`,
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(2500),
    })
    return { sent: res.ok, status: res.status }
  } catch {
    return { sent: false }
  }
}

export async function requestDashboardSdkPolicyJson(opts: {
  baseUrl: string
  token?: string
  method: 'GET' | 'PUT' | 'POST'
  path: string
  body?: unknown
  fetchImpl?: typeof fetch
  env?: string
  workspaceId?: string
  contextName?: string
  allowInsecureHttp?: boolean
}): Promise<Record<string, unknown>> {
  if (!opts.baseUrl) {
    throw authRequiredError({
      env: opts.env ?? 'production',
      legacyCode: 'DASHBOARD_URL_MISSING',
      missing: ['url'],
    })
  }
  const safeBaseUrl = assertSecureConsoleUrl(opts.baseUrl, {
    allowInsecureHttp: opts.allowInsecureHttp,
  })
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const endpoint = `${safeBaseUrl}${opts.path}`
  const activeWs =
    opts.workspaceId ?? resolveActiveWorkspaceId(undefined, { contextName: opts.contextName })
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': `aisaaskit-cli/${CLI_VERSION}`,
    ...(activeWs ? { 'x-workspace-id': activeWs } : {}),
  }
  if (opts.token) {
    headers.authorization = `Bearer ${opts.token}`
  }
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
  }

  let res: Response
  try {
    res = await fetchFn(endpoint, {
      method: opts.method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    })
  } catch (err) {
    throw new CliExecutionError({
      code: 'DASHBOARD_NETWORK_ERROR',
      category: 'remote',
      reason: `Failed to reach AISaaS Console ${endpoint}: ${err instanceof Error ? err.message : String(err)}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
    })
  }

  const text = await res.text()
  let parsed: Record<string, unknown> = {}
  if (text.trim().length > 0) {
    try {
      const json = JSON.parse(text) as unknown
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>
      }
    } catch {
      // keep empty object if non-JSON error body
    }
  }

  const errorBody = Object.keys(parsed).length > 0 ? parsed : text
  const gateError = formatPlanOrCreditGateError({
    status: res.status,
    body: errorBody,
    consoleUrl: safeBaseUrl,
    endpoint: opts.path,
    env: opts.env ?? 'production',
  })
  if (gateError) {
    throw gateError
  }

  if (res.status === 401 || res.status === 403) {
    throw createConsoleAuthHttpError({
      status: res.status,
      env: opts.env ?? 'production',
      endpoint: opts.path,
      body: errorBody,
      consoleUrl: safeBaseUrl,
    })
  }

  if (!res.ok) {
    throw new CliExecutionError({
      code: 'DASHBOARD_SDK_POLICY_FAILED',
      category: 'remote',
      reason: `AISaaS Console ${opts.method} ${opts.path} failed (HTTP ${res.status}): ${String(parsed.detail ?? parsed.error ?? parsed.reason ?? (text.trim() || `HTTP ${res.status}`))}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: res.status >= 500,
    })
  }

  const unwrapped =
    parsed.data &&
    typeof parsed.data === 'object' &&
    !Array.isArray(parsed.data) &&
    parsed.policy === undefined &&
    parsed.compliance === undefined
      ? (parsed.data as Record<string, unknown>)
      : parsed
  const headerSource = res.headers?.get('x-policy-source')?.trim()
  if (
    headerSource &&
    (typeof unwrapped.source !== 'string' ||
      !unwrapped.source.trim() ||
      unwrapped.source.trim() === 'control_plane')
  ) {
    return { ...unwrapped, source: headerSource }
  }
  return unwrapped
}

export function extractPolicyFromPayload(
  raw: Record<string, unknown>,
  fallback?: SdkVersionPolicy,
): SdkVersionPolicy {
  const candidate = raw.policy ?? (raw.packages ? raw : fallback)
  return SdkVersionPolicySchema.parse(normalizeRawPolicyAliases(candidate))
}

export async function fetchRemoteSdkPolicy(opts: {
  baseUrl: string
  token?: string
  env?: 'production' | 'sandbox'
  timeoutMs?: number
  fetchImpl?: typeof fetch
}): Promise<
  | { ok: true; policy: SdkVersionPolicy; status: number }
  | { ok: false; status?: number; error: string }
> {
  const env = opts.env ?? 'production'
  const baseUrl = opts.baseUrl.trim().replace(/\/+$/, '')
  if (!baseUrl) {
    return { ok: false, error: 'AISaaS Console URL is not configured' }
  }
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': `aisaaskit-cli/${CLI_VERSION}`,
  }
  if (opts.token) {
    headers.authorization = `Bearer ${opts.token}`
  }

  try {
    const safeBaseUrl = assertSecureConsoleUrl(baseUrl)
    const endpoint = `${safeBaseUrl}/v1/control/sdk-policy?env=${encodeURIComponent(env)}`
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(opts.timeoutMs ?? 15_000)
        : undefined
    const res = await fetchFn(endpoint, {
      method: 'GET',
      headers,
      redirect: 'error',
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` }
    }
    const raw = (await res.json()) as Record<string, unknown>
    const unwrapped =
      raw.data &&
      typeof raw.data === 'object' &&
      !Array.isArray(raw.data) &&
      raw.policy === undefined &&
      raw.packages === undefined
        ? (raw.data as Record<string, unknown>)
        : raw
    const policy = extractPolicyFromPayload(unwrapped)
    return { ok: true, policy, status: res.status }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function fetchNpmLatestVersions(
  fetchImpl?: typeof fetch,
): Promise<Partial<Record<SdkPolicyPackageName, string>>> {
  const fetchFn = fetchImpl ?? globalThis.fetch
  const registryBase = (
    process.env.AISAAS_NPM_REGISTRY_URL ?? 'https://registry.npmjs.org'
  ).replace(/\/+$/, '')
  const optionalPkgSet = new Set<string>(SDK_OPTIONAL_GOVERNED_PACKAGES)

  const entries = await Promise.all(
    SDK_POLICY_PACKAGES.map(async (pkgName) => {
      const shortName = pkgName.replace(/^@aisaaskit\//, '')
      const url = `${registryBase}/@aisaaskit%2f${shortName}`
      let res: Response
      try {
        res = await fetchFn(url, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            'user-agent': `aisaaskit-cli/${CLI_VERSION}`,
          },
          signal: AbortSignal.timeout(15_000),
        })
      } catch (err) {
        throw new CliExecutionError({
          code: 'NPM_REGISTRY_FETCH_FAILED',
          category: 'remote',
          reason: `Failed to fetch ${pkgName} metadata from npm registry (${url}): ${err instanceof Error ? err.message : String(err)}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          retryable: true,
        })
      }
      if (!res.ok) {
        if ((res.status === 404 || res.status === 401) && optionalPkgSet.has(pkgName)) {
          return null
        }
        throw new CliExecutionError({
          code: 'NPM_REGISTRY_FETCH_FAILED',
          category: 'remote',
          reason: `npm registry returned HTTP ${res.status} for ${pkgName} (${url}).`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          retryable: res.status >= 500,
        })
      }
      const body = (await res.json()) as {
        'dist-tags'?: { latest?: string }
        version?: string
      }
      const latest = body['dist-tags']?.latest ?? body.version
      if (typeof latest !== 'string' || !parseSemver(latest)) {
        throw new CliExecutionError({
          code: 'NPM_REGISTRY_INVALID_METADATA',
          category: 'remote',
          reason: `npm registry response for ${pkgName} did not contain a valid dist-tags.latest semver.`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      }
      return [pkgName, normalizeExactSemver(latest, `${pkgName}@latest`)] as const
    }),
  )

  void (SDK_CORE_GOVERNED_PACKAGES satisfies readonly SdkPolicyPackageName[])
  void (undefined as unknown as OptionalGovernedSdkPackageName)
  return Object.fromEntries(
    entries.filter((e): e is readonly [SdkPolicyPackageName, string] => e !== null),
  ) as Partial<Record<SdkPolicyPackageName, string>>
}

export async function reportProjectSdkVersions(ctx: CommandContext): Promise<{
  dry_run: boolean
  sent: boolean
  app_id: string
  project_id: string
  env: 'production' | 'sandbox'
  dir: string
  reported_versions: ProjectSdkHeartbeatPayload
  compliance: Record<string, unknown> | SdkVersionComplianceReport
  passed: boolean
  warnings: string[]
}> {
  const envRaw = getStringFlag(ctx.flags, 'env') ?? ctx.env
  if (envRaw !== 'production' && envRaw !== 'sandbox') {
    throw new CliExecutionError({
      code: 'MISSING_REQUIRED_ENV',
      category: 'args',
      reason: 'project upgrade --report requires --env <production|sandbox>.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const env = envRaw

  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new CliExecutionError({
      code: 'DIR_NOT_FOUND',
      category: 'args',
      reason: `Project directory "${dir}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const appId = resolveProjectIdForSdkReport(dir, getStringFlag(ctx.flags, 'project') ?? ctx.project)
  const { inspection, payload } = buildProjectSdkHeartbeatPayload(dir, 'cli_report')

  if (ctx.dryRun) {
    return {
      dry_run: true,
      sent: false,
      app_id: appId,
      project_id: appId,
      env,
      dir,
      reported_versions: payload,
      compliance: inspection.report,
      passed: inspection.report.passed,
      warnings: inspection.report.warnings,
    }
  }

  const { baseUrl, token, workspaceId, contextName, allowInsecureHttp } =
    resolveSdkPolicyDashboardConfig({
      flags: ctx.flags,
      url: getStringFlag(ctx.flags, 'url'),
      token: getStringFlag(ctx.flags, 'token'),
      env,
    })

  const resp = await requestDashboardSdkPolicyJson({
    env,
    baseUrl,
    token,
    workspaceId,
    contextName,
    allowInsecureHttp,
    method: 'POST',
    path: `/v1/projects/${encodeURIComponent(appId)}/environments/${encodeURIComponent(env)}/sdk-heartbeat`,
    body: payload,
  })

  const remoteCompliance =
    resp.compliance && typeof resp.compliance === 'object' && !Array.isArray(resp.compliance)
      ? (resp.compliance as Record<string, unknown>)
      : null
  const compliance = remoteCompliance ?? inspection.report
  const passed =
    typeof (compliance as { passed?: unknown }).passed === 'boolean'
      ? Boolean((compliance as { passed?: boolean }).passed)
      : inspection.report.passed
  const warnings = Array.isArray((compliance as { warnings?: unknown }).warnings)
    ? (compliance as { warnings: unknown[] }).warnings.map(String)
    : inspection.report.warnings

  return {
    dry_run: false,
    sent: true,
    app_id: appId,
    project_id: appId,
    env,
    dir,
    reported_versions: payload,
    compliance,
    passed,
    warnings,
  }
}


