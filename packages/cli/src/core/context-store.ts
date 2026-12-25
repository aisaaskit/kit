import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { writeFileAtomicSecure } from './atomic-fs.js'
import { CliExecutionError } from './envelope.js'
import { resolveConfigDir, resolveHomeDir } from './paths.js'

export type ContextDefaultEnv = 'production' | 'sandbox' | 'local'
export type ControlPlaneAdapter = 'cloudflare' | 'vercel' | 'docker'

export interface AisaasContextProfile {
  name: string
  dashboard_url: string
  workspace?: string
  default_env?: ContextDefaultEnv
  adapter?: ControlPlaneAdapter
  token?: string
  updated_at: string
}

export type ContextEntry = AisaasContextProfile

export interface AisaasGlobalConfig {
  schema_version: 1
  active_context?: string
  contexts: Record<string, AisaasContextProfile>
}

export interface MaskedContextProfile {
  name: string
  dashboard_url: string
  workspace?: string
  default_env?: ContextDefaultEnv
  adapter?: ControlPlaneAdapter
  has_token: boolean
  token_preview: string | null
  updated_at: string
}

export interface LegacyEnvDetection {
  present: boolean
  prod_env: boolean
  sandbox_env: boolean
  prod_env_path: string
  sandbox_env_path: string
}

export interface BootstrapContextResolution {
  source: 'flag' | 'env' | 'active_context' | 'none'
  requested_name?: string
  profile: AisaasContextProfile | null
  missing_requested?: boolean
}

export const CONTEXT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/

export const VALID_CONTEXT_ENVS: readonly ContextDefaultEnv[] = [
  'production',
  'sandbox',
  'local',
] as const

export const VALID_CONTROL_ADAPTERS: readonly ControlPlaneAdapter[] = [
  'cloudflare',
  'vercel',
  'docker',
] as const

export function resolveContextHomeDir(
  homeOverride?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveHomeDir({ homeOverride, env })
}

export function resolveGlobalConfigDir(
  homeOverride?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveConfigDir({ homeOverride, env })
}

export function resolveGlobalConfigPath(
  homeOverride?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(resolveGlobalConfigDir(homeOverride, env), 'config.json')
}

export function detectLegacyEnvFiles(
  homeOverride?: string,
  env: NodeJS.ProcessEnv = process.env,
): LegacyEnvDetection {
  const dir = resolveGlobalConfigDir(homeOverride, env)
  const prodPath = join(dir, 'prod.env')
  const sandboxPath = join(dir, 'sandbox.env')
  const prodExists = existsSync(prodPath)
  const sandboxExists = existsSync(sandboxPath)
  return {
    present: prodExists || sandboxExists,
    prod_env: prodExists,
    sandbox_env: sandboxExists,
    prod_env_path: prodPath,
    sandbox_env_path: sandboxPath,
  }
}

export function validateContextName(name: string): string {
  const trimmed = name.trim()
  if (!CONTEXT_NAME_RE.test(trimmed)) {
    throw new CliExecutionError({
      code: 'INVALID_CONTEXT_NAME',
      category: 'args',
      reason: `Invalid context name "${name}". Must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Use 1-48 characters starting with a letter or digit (letters, digits, ".", "_", "-").',
    })
  }
  return trimmed
}

function isLoopbackHostname(hostname: string): boolean {
  const lowered = hostname.toLowerCase()
  return (
    lowered === 'localhost' ||
    lowered === '127.0.0.1' ||
    lowered === '[::1]' ||
    lowered === '::1' ||
    lowered.endsWith('.localhost')
  )
}

export function assertSecureConsoleUrl(
  rawUrl: string,
  opts?: { allowInsecureHttp?: boolean },
): string {
  const trimmed = rawUrl.trim()
  if (/[\r\n]/.test(trimmed)) {
    throw new CliExecutionError({
      code: 'INVALID_DASHBOARD_URL',
      category: 'args',
      reason: 'AISaaS Console URL must not contain newline characters.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new CliExecutionError({
      code: 'INVALID_DASHBOARD_URL',
      category: 'args',
      reason: `Invalid --url "${rawUrl}". Expected a valid http:// or https:// URL.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Example: --url https://console.aisaaskit.app',
    })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliExecutionError({
      code: 'INVALID_DASHBOARD_URL',
      category: 'args',
      reason: `Unsupported URL protocol "${parsed.protocol}" in "${rawUrl}". Only http:// and https:// are allowed.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (
    parsed.protocol === 'http:' &&
    !isLoopbackHostname(parsed.hostname) &&
    opts?.allowInsecureHttp !== true
  ) {
    const httpsSuggestion = `https://${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`
    throw new CliExecutionError({
      code: 'INSECURE_HTTP_URL',
      category: 'args',
      reason: `Refusing insecure http:// AISaaS Console URL "${trimmed}" for non-loopback host "${parsed.hostname}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: `Use HTTPS instead (${httpsSuggestion}), or pass --allow-insecure-http for trusted private LAN testing.`,
    })
  }
  return parsed.toString().replace(/\/+$/, '')
}

export function validateContextDashboardUrl(
  rawUrl: string,
  opts?: { allowInsecureHttp?: boolean },
): string {
  return assertSecureConsoleUrl(rawUrl, opts)
}

export function maskToken(token?: string): { has_token: boolean; token_preview: string | null } {
  if (!token || token.trim().length === 0) {
    return { has_token: false, token_preview: null }
  }
  const trimmed = token.trim()
  return {
    has_token: true,
    token_preview: trimmed.length > 12 ? `${trimmed.slice(0, 8)}...` : '****',
  }
}

export function maskContextProfile(profile: AisaasContextProfile): MaskedContextProfile {
  const { has_token, token_preview } = maskToken(profile.token)
  return {
    name: profile.name,
    dashboard_url: profile.dashboard_url,
    ...(profile.workspace !== undefined ? { workspace: profile.workspace } : {}),
    ...(profile.default_env !== undefined ? { default_env: profile.default_env } : {}),
    ...(profile.adapter !== undefined ? { adapter: profile.adapter } : {}),
    has_token,
    token_preview,
    updated_at: profile.updated_at,
  }
}

export function loadGlobalConfig(
  homeOverride?: string,
  env: NodeJS.ProcessEnv = process.env,
): AisaasGlobalConfig {
  const filePath = resolveGlobalConfigPath(homeOverride, env)
  if (!existsSync(filePath)) {
    return { schema_version: 1, contexts: {} }
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<AisaasGlobalConfig>
    if (!parsed || typeof parsed !== 'object') {
      return { schema_version: 1, contexts: {} }
    }
    const contexts: Record<string, AisaasContextProfile> = {}
    if (parsed.contexts && typeof parsed.contexts === 'object') {
      for (const [key, entry] of Object.entries(parsed.contexts)) {
        if (!entry || typeof entry !== 'object') continue
        const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : key
        if (typeof entry.dashboard_url !== 'string' || !entry.dashboard_url.trim()) continue
        contexts[name] = {
          name,
          dashboard_url: entry.dashboard_url,
          ...(typeof entry.workspace === 'string' ? { workspace: entry.workspace } : {}),
          ...(entry.default_env ? { default_env: entry.default_env } : {}),
          ...(entry.adapter ? { adapter: entry.adapter } : {}),
          ...(typeof entry.token === 'string' && entry.token.length > 0 ? { token: entry.token } : {}),
          updated_at: typeof entry.updated_at === 'string' ? entry.updated_at : new Date(0).toISOString(),
        }
      }
    }
    const active =
      typeof parsed.active_context === 'string' && parsed.active_context.trim().length > 0
        ? parsed.active_context.trim()
        : undefined
    return {
      schema_version: 1,
      ...(active ? { active_context: active } : {}),
      contexts,
    }
  } catch {
    return { schema_version: 1, contexts: {} }
  }
}

export function saveGlobalConfig(
  config: AisaasGlobalConfig,
  homeOverride?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const filePath = resolveGlobalConfigPath(homeOverride, env)
  const normalized: AisaasGlobalConfig = {
    schema_version: 1,
    ...(config.active_context ? { active_context: config.active_context } : {}),
    contexts: config.contexts,
  }
  writeFileAtomicSecure(filePath, JSON.stringify(normalized, null, 2) + '\n', 0o600)
  return filePath
}

export interface UpsertContextInput {
  name: string
  dashboard_url: string
  workspace?: string
  default_env?: ContextDefaultEnv
  adapter?: ControlPlaneAdapter
  token?: string
  setActive?: boolean
  allowInsecureHttp?: boolean
}

export function upsertContextProfile(
  input: UpsertContextInput,
  homeOverride?: string,
): {
  config: AisaasGlobalConfig
  profile: AisaasContextProfile
  activated: boolean
  config_path: string
} {
  const name = validateContextName(input.name)
  const dashboard_url = assertSecureConsoleUrl(input.dashboard_url, {
    allowInsecureHttp: input.allowInsecureHttp,
  })
  const default_env: ContextDefaultEnv = input.default_env ?? 'production'
  const adapter: ControlPlaneAdapter = input.adapter ?? 'cloudflare'

  if (!VALID_CONTEXT_ENVS.includes(default_env)) {
    throw new CliExecutionError({
      code: 'INVALID_ENV',
      category: 'args',
      reason: `Invalid --env "${default_env}". Expected one of: ${VALID_CONTEXT_ENVS.join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (!VALID_CONTROL_ADAPTERS.includes(adapter)) {
    throw new CliExecutionError({
      code: 'INVALID_ADAPTER',
      category: 'args',
      reason: `Invalid --adapter "${adapter}". Expected one of: ${VALID_CONTROL_ADAPTERS.join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const config = loadGlobalConfig(homeOverride)
  const isFirstContext = Object.keys(config.contexts).length === 0
  const existing = config.contexts[name]
  const workspace =
    input.workspace !== undefined
      ? input.workspace.trim() || undefined
      : existing?.workspace
  const resolvedToken =
    input.token !== undefined
      ? input.token.trim() || undefined
      : existing?.token

  const profile: AisaasContextProfile = {
    name,
    dashboard_url,
    ...(workspace ? { workspace } : {}),
    default_env,
    adapter,
    ...(resolvedToken ? { token: resolvedToken } : {}),
    updated_at: new Date().toISOString(),
  }

  config.contexts[name] = profile
  const shouldActivate = Boolean(input.setActive || isFirstContext)
  if (shouldActivate) {
    config.active_context = name
  }
  const config_path = saveGlobalConfig(config, homeOverride)
  return {
    config,
    profile,
    activated: config.active_context === name,
    config_path,
  }
}

export function setActiveContext(
  name: string,
  homeOverride?: string,
): {
  config: AisaasGlobalConfig
  profile: AisaasContextProfile
  config_path: string
} {
  const trimmed = name.trim()
  const config = loadGlobalConfig(homeOverride)
  const profile = config.contexts[trimmed]
  if (!profile) {
    throw new CliExecutionError({
      code: 'CONTEXT_NOT_FOUND',
      category: 'args',
      reason: `Context "${trimmed}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit console profile list --json` to inspect configured profiles, or `aisaaskit console profile add <name> --url <url>` to create one.',
    })
  }
  config.active_context = trimmed
  const config_path = saveGlobalConfig(config, homeOverride)
  return { config, profile, config_path }
}

export function removeContextProfile(
  name: string,
  homeOverride?: string,
): {
  config: AisaasGlobalConfig
  removed: AisaasContextProfile
  cleared_active: boolean
  config_path: string
} {
  const trimmed = name.trim()
  const config = loadGlobalConfig(homeOverride)
  const existing = config.contexts[trimmed]
  if (!existing) {
    throw new CliExecutionError({
      code: 'CONTEXT_NOT_FOUND',
      category: 'args',
      reason: `Context "${trimmed}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit console profile list --json` to inspect configured profiles.',
    })
  }
  delete config.contexts[trimmed]
  let cleared_active = false
  if (config.active_context === trimmed) {
    delete config.active_context
    cleared_active = true
  }
  const config_path = saveGlobalConfig(config, homeOverride)
  return { config, removed: existing, cleared_active, config_path }
}

function extractContextFlag(argv?: readonly string[]): string | undefined {
  if (!argv || argv.length === 0) return undefined
  let found: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') break
    if (token === '--context' && argv[i + 1] && !argv[i + 1].startsWith('-')) {
      found = argv[i + 1].trim()
      i++
    } else if (token.startsWith('--context=')) {
      found = token.slice('--context='.length).trim()
    }
  }
  return found && found.length > 0 ? found : undefined
}

/**
 * Resolve the active CLI context profile with strict precedence:
 * 1. `--context <name>` CLI flag
 * 2. `AISAAS_CONTEXT` environment variable
 * 3. `active_context` in `~/.config/aisaas/config.json`
 * 4. None (caller falls back to legacy `prod.env` / `sandbox.env`)
 */
export function resolveBootstrapContext(opts?: {
  argv?: readonly string[]
  env?: NodeJS.ProcessEnv
  homeDir?: string
}): BootstrapContextResolution {
  const env = opts?.env ?? process.env
  const configPath = resolveGlobalConfigPath(opts?.homeDir, env)
  if (!existsSync(configPath)) {
    const flagName = extractContextFlag(opts?.argv)
    if (flagName) {
      return { source: 'flag', requested_name: flagName, profile: null, missing_requested: true }
    }
    const envName = env.AISAAS_CONTEXT?.trim()
    if (envName) {
      return { source: 'env', requested_name: envName, profile: null, missing_requested: true }
    }
    return { source: 'none', profile: null }
  }

  const config = loadGlobalConfig(opts?.homeDir, env)

  const flagName = extractContextFlag(opts?.argv)
  if (flagName) {
    const profile = config.contexts[flagName] ?? null
    return {
      source: 'flag',
      requested_name: flagName,
      profile,
      ...(profile ? {} : { missing_requested: true }),
    }
  }

  const envName = env.AISAAS_CONTEXT?.trim()
  if (envName) {
    const profile = config.contexts[envName] ?? null
    return {
      source: 'env',
      requested_name: envName,
      profile,
      ...(profile ? {} : { missing_requested: true }),
    }
  }

  if (config.active_context) {
    const profile = config.contexts[config.active_context] ?? null
    if (profile) {
      return {
        source: 'active_context',
        requested_name: config.active_context,
        profile,
      }
    }
  }

  return { source: 'none', profile: null }
}

/**
 * Apply a resolved context profile to an environment map without overwriting
 * values explicitly supplied by the caller.
 */
export function applyContextProfileToEnv(
  profile: AisaasContextProfile,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const callerUrl = env.AISAAS_CONSOLE_URL || env.AISAAS_DASHBOARD_URL || env.AISAAS_CONTROL_URL
  const callerToken =
    env.AISAAS_CONSOLE_TOKEN ||
    env.AISAAS_CONTROL_TOKEN ||
    env.AISAAS_DASHBOARD_TOKEN ||
    env.DASHBOARD_API_TOKEN
  const hadCallerUrl = Boolean(callerUrl)
  const hadCallerToken = Boolean(callerToken)

  if (!env.AISAAS_CONSOLE_URL) {
    env.AISAAS_CONSOLE_URL = callerUrl ?? profile.dashboard_url
  }
  if (!env.AISAAS_DASHBOARD_URL) {
    env.AISAAS_DASHBOARD_URL = callerUrl ?? profile.dashboard_url
  }
  if (!env.AISAAS_CONTROL_URL) {
    env.AISAAS_CONTROL_URL = callerUrl ?? profile.dashboard_url
  }
  if (profile.workspace && !env.AISAAS_WORKSPACE) {
    env.AISAAS_WORKSPACE = profile.workspace
  }
  if (profile.token) {
    if (!hadCallerToken) {
      env.AISAAS_CONSOLE_TOKEN = profile.token
      env.AISAAS_CONTROL_TOKEN = profile.token
      env.DASHBOARD_API_TOKEN = profile.token
    } else {
      if (!env.AISAAS_CONTROL_TOKEN && callerToken) {
        env.AISAAS_CONTROL_TOKEN = callerToken
      }
      if (!env.AISAAS_CONSOLE_TOKEN && callerToken) {
        env.AISAAS_CONSOLE_TOKEN = callerToken
      }
    }
  } else if (hadCallerToken && callerToken) {
    if (!env.AISAAS_CONTROL_TOKEN) {
      env.AISAAS_CONTROL_TOKEN = callerToken
    }
    if (!env.AISAAS_CONSOLE_TOKEN) {
      env.AISAAS_CONSOLE_TOKEN = callerToken
    }
  }

  if (!hadCallerUrl && env.AISAAS_DASHBOARD_URL) {
    env.AISAAS_BOOTSTRAPPED_URL = env.AISAAS_DASHBOARD_URL
  }
  if (!hadCallerToken && env.AISAAS_CONTROL_TOKEN) {
    env.AISAAS_BOOTSTRAPPED_TOKEN = '1'
  }
}

export interface SetActiveContextWorkspaceOptions {
  homeDir?: string
  env?: NodeJS.ProcessEnv
  contextName?: string
  dashboardUrl?: string
  token?: string
  allowInsecureHttp?: boolean
}

/**
 * Bind a workspace ID or slug to the active Control Plane context in config.json.
 * If no active context exists (e.g. using env fallback), creates or updates a
 * "default" context profile safely when a Control Plane URL is available.
 */
export function setActiveContextWorkspace(
  workspaceIdOrSlug: string,
  opts?: SetActiveContextWorkspaceOptions,
): {
  config: AisaasGlobalConfig
  profile: AisaasContextProfile
  context_name: string
  created_default: boolean
  config_path: string
} {
  const workspace = workspaceIdOrSlug.trim()
  if (!workspace) {
    throw new CliExecutionError({
      code: 'INVALID_WORKSPACE',
      category: 'args',
      reason: 'Workspace ID or slug cannot be empty.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const env = opts?.env ?? process.env
  const config = loadGlobalConfig(opts?.homeDir, env)
  const explicitContextName = opts?.contextName?.trim()
  const targetName = explicitContextName || env.AISAAS_CONTEXT?.trim() || config.active_context

  if (targetName && config.contexts[targetName]) {
    const updated: AisaasContextProfile = {
      ...config.contexts[targetName],
      workspace,
      updated_at: new Date().toISOString(),
    }
    config.contexts[targetName] = updated
    if (!config.active_context) {
      config.active_context = targetName
    }
    const config_path = saveGlobalConfig(config, opts?.homeDir, env)
    return {
      config,
      profile: updated,
      context_name: targetName,
      created_default: false,
      config_path,
    }
  }

  if (explicitContextName) {
    throw new CliExecutionError({
      code: 'CONTEXT_NOT_FOUND',
      category: 'args',
      reason: `Context "${explicitContextName}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit console profile list --json` to inspect configured profiles.',
    })
  }

  if (config.contexts.default) {
    const updated: AisaasContextProfile = {
      ...config.contexts.default,
      workspace,
      updated_at: new Date().toISOString(),
    }
    config.contexts.default = updated
    config.active_context = 'default'
    const config_path = saveGlobalConfig(config, opts?.homeDir, env)
    return {
      config,
      profile: updated,
      context_name: 'default',
      created_default: false,
      config_path,
    }
  }

  const fallbackUrl = (
    opts?.dashboardUrl ??
    env.AISAAS_CONSOLE_URL ??
    env.AISAAS_CONTROL_URL ??
    env.AISAAS_DASHBOARD_URL ??
    env.DASHBOARD_URL ??
    env.DASHBOARD_PROD_URL ??
    env.DASHBOARD_SANDBOX_URL ??
    ''
  ).trim()

  if (!fallbackUrl) {
    throw new CliExecutionError({
      code: 'NO_ACTIVE_CONTEXT',
      category: 'args',
      reason: 'No active AISaaS Console profile is configured and no Console URL is available to initialize a default profile.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Add a profile first with `aisaaskit console profile add <name> --url <console_url> --use`.',
    })
  }

  const normalizedUrl = assertSecureConsoleUrl(fallbackUrl, {
    allowInsecureHttp: opts?.allowInsecureHttp,
  })
  const fallbackToken = (
    opts?.token ??
    env.AISAAS_CONSOLE_TOKEN ??
    env.AISAAS_CONTROL_TOKEN ??
    env.AISAAS_DASHBOARD_TOKEN ??
    env.DASHBOARD_API_TOKEN ??
    env.AISAAS_API_TOKEN ??
    ''
  ).trim()

  const profile: AisaasContextProfile = {
    name: 'default',
    dashboard_url: normalizedUrl,
    workspace,
    default_env: 'production',
    adapter: 'cloudflare',
    ...(fallbackToken ? { token: fallbackToken } : {}),
    updated_at: new Date().toISOString(),
  }
  config.contexts.default = profile
  config.active_context = 'default'
  const config_path = saveGlobalConfig(config, opts?.homeDir, env)
  return {
    config,
    profile,
    context_name: 'default',
    created_default: true,
    config_path,
  }
}

export interface ResolveActiveWorkspaceOptions {
  homeDir?: string
  argv?: readonly string[]
  env?: NodeJS.ProcessEnv
  contextName?: string
}

/**
 * Resolve the active workspace ID or slug:
 * explicitFlag || (explicit --context profile workspace) || process.env.AISAAS_WORKSPACE || activeContext?.workspace || undefined.
 */
export function resolveActiveWorkspaceId(
  explicitFlag?: string,
  opts?: ResolveActiveWorkspaceOptions,
): string | undefined {
  const explicit = explicitFlag?.trim()
  if (explicit) return explicit

  const env = opts?.env ?? process.env
  const argv = opts?.contextName
    ? ['--context', opts.contextName, ...(opts.argv ?? [])]
    : opts?.argv
  const resolved = resolveBootstrapContext({
    argv,
    env,
    homeDir: opts?.homeDir,
  })
  if (resolved.source === 'flag') {
    const fromFlagContext = resolved.profile?.workspace?.trim()
    if (fromFlagContext) return fromFlagContext
  }
  const fromEnv = env.AISAAS_WORKSPACE?.trim()
  if (fromEnv) return fromEnv

  const fromContext = resolved.profile?.workspace?.trim()
  return fromContext || undefined
}
