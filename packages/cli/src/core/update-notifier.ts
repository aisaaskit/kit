import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  compareSemver,
  parseSemver,
  type PackageVersionLine,
  type SdkVersionPolicy,
  type VersionComplianceStatus,
} from '@aisaaskit/contracts'
import { getBooleanFlag, type FlagValue } from './argv.js'
import { writeFileAtomicSecure } from './atomic-fs.js'
import { resolveConsoleConnection, type ConsoleTargetEnv } from './console-client.js'
import { CLI_VERSION } from './constants.js'
import { assertSecureConsoleUrl } from './context-store.js'
import { resolveConfigDir } from './paths.js'

export const POLICY_CACHE_TTL_MS = 15 * 60 * 1000 // 15m
export const SYNC_POLICY_REFRESH_TIMEOUT_MS = 1_500 // 1.5s bounded sync refresh budget
const DEFAULT_PUBLIC_CONSOLE_URL = 'https://console.aisaaskit.app'
const NPM_LATEST_URL = 'https://registry.npmjs.org/aisaaskit/latest'

/**
 * Minimal command allowlist that bypasses the global CLI min_required gate and
 * synchronous policy refresh so users can always inspect status, auth, schema, or upgrade.
 */
export const CLI_POLICY_BYPASS_COMMANDS = new Set<string>([
  'base.update',
  'base.version',
  'base.login',
  'base.logout',
  'base.whoami',
  'base.config',
  'schema.query',
  'console.policy.show',
])

export interface GlobalCliPolicyCache {
  checked_at: string
  source: 'console' | 'npm'
  console_url?: string | null
  cli: PackageVersionLine
  policy_updated_at?: string | null
}

export interface GlobalCliPolicyEvaluation {
  status: VersionComplianceStatus
  source: 'console' | 'npm' | 'none'
  current_version: string
  latest: string | null
  recommended: string | null
  min_required: string | null
  blocked_versions: string[]
  blocked_by_exact_version: boolean
  reason: string | null
  banner: string | null
  notice: string | null
  stale: boolean
}

export function resolveUpdateCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveConfigDir({ env }), 'cache', 'cli-policy.json')
}

function resolveLegacyUpdateCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveConfigDir({ env }), 'cache', 'cli-update-check.json')
}

function normalizePackageLine(raw: unknown): PackageVersionLine | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const latest = typeof r.latest === 'string' ? r.latest.trim() : ''
  const recommended = typeof r.recommended === 'string' ? r.recommended.trim() : latest
  const minRequired = typeof r.min_required === 'string' ? r.min_required.trim() : '0.1.0'
  if (!latest || !parseSemver(latest) || !parseSemver(recommended) || !parseSemver(minRequired)) {
    return null
  }
  const blocked = Array.isArray(r.blocked_versions)
    ? r.blocked_versions
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim())
    : []
  return {
    latest,
    recommended,
    min_required: minRequired,
    blocked_versions: blocked,
  }
}

export function readCachedGlobalCliPolicy(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): { cache: GlobalCliPolicyCache | null; stale: boolean } {
  const policyPath = resolveUpdateCachePath(env)
  if (existsSync(policyPath)) {
    try {
      const raw = JSON.parse(readFileSync(policyPath, 'utf8')) as Partial<GlobalCliPolicyCache>
      const cli = normalizePackageLine(raw.cli)
      if (cli) {
        const checkedMs = raw.checked_at ? Date.parse(raw.checked_at) : NaN
        const stale = !Number.isFinite(checkedMs) || nowMs - checkedMs > POLICY_CACHE_TTL_MS
        return {
          cache: {
            checked_at: typeof raw.checked_at === 'string' ? raw.checked_at : new Date(0).toISOString(),
            source: raw.source === 'console' ? 'console' : 'npm',
            console_url: typeof raw.console_url === 'string' ? raw.console_url : null,
            cli,
            policy_updated_at: typeof raw.policy_updated_at === 'string' ? raw.policy_updated_at : null,
          },
          stale,
        }
      }
    } catch {
      // fall through
    }
  }

  // Backward-compatible read of v0.3.3 cli-update-check.json
  const legacyPath = resolveLegacyUpdateCachePath(env)
  if (existsSync(legacyPath)) {
    try {
      const raw = JSON.parse(readFileSync(legacyPath, 'utf8')) as {
        checked_at?: unknown
        latest_version?: unknown
      }
      const latest = typeof raw.latest_version === 'string' ? raw.latest_version.trim() : ''
      if (latest && parseSemver(latest)) {
        const checkedMs = typeof raw.checked_at === 'string' ? Date.parse(raw.checked_at) : NaN
        const stale = !Number.isFinite(checkedMs) || nowMs - checkedMs > POLICY_CACHE_TTL_MS
        return {
          cache: {
            checked_at: typeof raw.checked_at === 'string' ? raw.checked_at : new Date(0).toISOString(),
            source: 'npm',
            cli: {
              latest,
              recommended: latest,
              min_required: '0.1.0',
              blocked_versions: [],
            },
          },
          stale,
        }
      }
    } catch {
      // ignore corrupt cache
    }
  }

  return { cache: null, stale: true }
}

export interface EvaluateGlobalCliPolicyOptions {
  currentVersion?: string
  env?: NodeJS.ProcessEnv
  nowMs?: number
  cacheOverride?: GlobalCliPolicyCache | null
  /** Declared command auth requirement ('none' | 'optional' | 'required') */
  commandAuth?: 'none' | 'optional' | 'required'
  /** Declared remote side-effect level ('none' | 'read' | 'write' | 'destructive') */
  remoteEffect?: 'none' | 'read' | 'write' | 'destructive'
  flags?: Record<string, FlagValue>
  cwd?: string
  targetEnv?: ConsoleTargetEnv
  /** Explicit override: when true, Solo Local mode downgrades min_required/blocked_versions to non-blocking warning */
  soloLocal?: boolean
}

export function hasConfiguredConsoleCredentials(opts?: {
  env?: NodeJS.ProcessEnv
  flags?: Record<string, FlagValue>
  cwd?: string
  targetEnv?: ConsoleTargetEnv
}): boolean {
  const env = opts?.env ?? process.env
  const flags = opts?.flags ?? {}
  if (
    opts?.targetEnv === 'local' ||
    getBooleanFlag(flags, 'local') ||
    getBooleanFlag(flags, 'offline')
  ) {
    return false
  }
  const probeEnvs: ConsoleTargetEnv[] = opts?.targetEnv
    ? [opts.targetEnv]
    : ['production', 'sandbox']
  for (const targetEnv of probeEnvs) {
    try {
      const conn = resolveConsoleConnection({
        targetEnv,
        flags,
        cwd: opts?.cwd,
        processEnv: env,
        allowMissing: true,
      })
      if (Boolean(conn.baseUrl?.trim() && conn.token?.trim())) {
        return true
      }
    } catch {
      // ignore invalid/missing context while probing
    }
  }
  return false
}

export function isSoloLocalCliExecution(opts?: {
  env?: NodeJS.ProcessEnv
  commandAuth?: 'none' | 'optional' | 'required'
  remoteEffect?: 'none' | 'read' | 'write' | 'destructive'
  flags?: Record<string, FlagValue>
  cwd?: string
  targetEnv?: ConsoleTargetEnv
  soloLocal?: boolean
}): boolean {
  if (opts?.soloLocal !== undefined) {
    return opts.soloLocal
  }
  const flags = opts?.flags ?? {}
  if (
    opts?.commandAuth === 'none' ||
    opts?.remoteEffect === 'none' ||
    opts?.targetEnv === 'local' ||
    getBooleanFlag(flags, 'local') ||
    getBooleanFlag(flags, 'offline')
  ) {
    return true
  }
  return !hasConfiguredConsoleCredentials({
    env: opts?.env,
    flags: opts?.flags,
    cwd: opts?.cwd,
    targetEnv: opts?.targetEnv,
  })
}

export function evaluateGlobalCliPolicy(
  opts?: EvaluateGlobalCliPolicyOptions,
): GlobalCliPolicyEvaluation {
  const env = opts?.env ?? process.env
  const currentVersion = opts?.currentVersion ?? CLI_VERSION
  const nowMs = opts?.nowMs ?? Date.now()
  const { cache, stale } =
    opts?.cacheOverride !== undefined
      ? { cache: opts.cacheOverride, stale: false }
      : readCachedGlobalCliPolicy(env, nowMs)

  if (!cache || !parseSemver(currentVersion)) {
    return {
      status: 'up_to_date',
      source: 'none',
      current_version: currentVersion,
      latest: null,
      recommended: null,
      min_required: null,
      blocked_versions: [],
      blocked_by_exact_version: false,
      reason: null,
      banner: null,
      notice: null,
      stale,
    }
  }

  const { latest, recommended, min_required, blocked_versions } = cache.cli
  const blockedExact = blocked_versions.includes(currentVersion)
  const belowMin = compareSemver(currentVersion, min_required) < 0
  const belowRecommended = compareSemver(currentVersion, recommended) < 0
  const belowLatest = compareSemver(currentVersion, latest) < 0

  const hasExecutionScope =
    opts?.soloLocal !== undefined ||
    opts?.commandAuth !== undefined ||
    opts?.remoteEffect !== undefined ||
    opts?.flags !== undefined ||
    opts?.targetEnv !== undefined
  const soloLocal = hasExecutionScope ? isSoloLocalCliExecution(opts) : false

  if (blockedExact || belowMin) {
    const reason = blockedExact
      ? `CLI v${currentVersion} is blocked by policy (recommended: ${recommended}).`
      : `CLI v${currentVersion} is below the required minimum version ${min_required} (recommended: ${recommended}).`
    const upgradeCmd = '`aisaaskit update --apply` or `npm i -g aisaaskit@latest`'

    // Solo Local mode (no configured Console token or pure local auth:'none' command):
    // NEVER hard-block external developers with CLI_VERSION_BLOCKED; downgrade to non-blocking upgrade warning.
    if (soloLocal) {
      const target =
        compareSemver(recommended, min_required) >= 0
          ? compareSemver(latest, recommended) >= 0
            ? latest
            : recommended
          : min_required
      const msg = `Update recommended: ${currentVersion} → ${target} (${reason.replace(/\.$/, '')}). Run ${upgradeCmd}.`
      return {
        status: 'warn_recommended',
        source: cache.source,
        current_version: currentVersion,
        latest,
        recommended,
        min_required,
        blocked_versions,
        blocked_by_exact_version: blockedExact,
        reason,
        banner: msg,
        notice: msg,
        stale,
      }
    }

    return {
      status: 'blocked_min_required',
      source: cache.source,
      current_version: currentVersion,
      latest,
      recommended,
      min_required,
      blocked_versions,
      blocked_by_exact_version: blockedExact,
      reason,
      banner: `✗ BLOCKED [CLI_VERSION_BLOCKED]: ${reason} Upgrade now: ${upgradeCmd}.`,
      notice: `CLI_VERSION_BLOCKED: ${reason} Upgrade now: ${upgradeCmd}.`,
      stale,
    }
  }

  if (belowRecommended || belowLatest) {
    const target = belowRecommended ? recommended : latest
    const label = belowRecommended ? 'Update recommended' : 'Update available'
    const msg = `${label}: ${currentVersion} → ${target}. Run \`aisaaskit update --apply\` or \`npm i -g aisaaskit@latest\`.`
    return {
      status: 'warn_recommended',
      source: cache.source,
      current_version: currentVersion,
      latest,
      recommended,
      min_required,
      blocked_versions,
      blocked_by_exact_version: false,
      reason: null,
      banner: msg,
      notice: msg,
      stale,
    }
  }

  return {
    status: 'up_to_date',
    source: cache.source,
    current_version: currentVersion,
    latest,
    recommended,
    min_required,
    blocked_versions,
    blocked_by_exact_version: false,
    reason: null,
    banner: null,
    notice: null,
    stale,
  }
}

/** Backwards-compatible wrapper used by bin.ts & tests. */
export function readCachedUpdateBanner(opts?: {
  currentVersion?: string
  env?: NodeJS.ProcessEnv
  nowMs?: number
}): { banner: string | null; stale: boolean; status: VersionComplianceStatus } {
  const res = evaluateGlobalCliPolicy(opts)
  return { banner: res.banner, stale: res.stale, status: res.status }
}

function resolvePolicyConsoleBaseUrl(env: NodeJS.ProcessEnv, explicitUrl?: string): string {
  const raw =
    explicitUrl?.trim() ||
    resolveConsoleConnection({
      targetEnv: 'production',
      processEnv: env,
      allowMissing: true,
    }).baseUrl ||
    DEFAULT_PUBLIC_CONSOLE_URL
  try {
    return assertSecureConsoleUrl(raw, { allowInsecureHttp: false })
  } catch {
    return DEFAULT_PUBLIC_CONSOLE_URL
  }
}

class PolicyRefreshTimeoutError extends Error {
  constructor(message = 'Policy refresh timeout') {
    super(message)
    this.name = 'PolicyRefreshTimeoutError'
  }
}

async function fetchWithDeadline(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  remainingMs: number,
): Promise<Response> {
  if (remainingMs <= 0) {
    throw new PolicyRefreshTimeoutError('Policy refresh deadline exceeded')
  }
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new PolicyRefreshTimeoutError())
    }, remainingMs)
    timer.unref?.()
  })
  const fetchPromise = Promise.resolve().then(() =>
    fetchImpl(url, { ...init, signal: controller.signal }),
  )
  // Prevent unhandled rejections if the timeout wins the race before fetch settles
  fetchPromise.catch(() => {})
  try {
    return await Promise.race([fetchPromise, timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function tryPersistPolicyCache(cachePath: string, payload: GlobalCliPolicyCache): void {
  try {
    writeFileAtomicSecure(cachePath, JSON.stringify(payload, null, 2) + '\n', 0o600)
  } catch {
    // Non-fatal in read-only or restricted environments (e.g. `env -i` sandboxes)
  }
}

export async function refreshGlobalCliPolicy(opts?: {
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  timeoutMs?: number
  consoleUrl?: string
}): Promise<GlobalCliPolicyCache | null> {
  const env = opts?.env ?? process.env
  const fetchImpl = opts?.fetchImpl ?? fetch
  const timeoutMs = Math.max(1, opts?.timeoutMs ?? SYNC_POLICY_REFRESH_TIMEOUT_MS)
  const deadline = Date.now() + timeoutMs
  const cachePath = resolveUpdateCachePath(env)

  // 1. Prefer AISaaS Console dual-line policy (GET /v1/sdk-policy, public read-only)
  const consoleBase = resolvePolicyConsoleBaseUrl(env, opts?.consoleUrl)
  let consoleTimedOut = false
  try {
    const remaining = deadline - Date.now()
    const res = await fetchWithDeadline(
      fetchImpl,
      `${consoleBase}/v1/sdk-policy`,
      {
        headers: {
          Accept: 'application/json',
          'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
        },
        redirect: 'error',
      },
      remaining,
    )
    if (res.ok) {
      const parsed = (await res.json()) as Partial<SdkVersionPolicy> & { version?: unknown }
      const cliLine = normalizePackageLine(parsed?.packages?.['@aisaaskit/cli'])
      if (cliLine) {
        const payload: GlobalCliPolicyCache = {
          checked_at: new Date().toISOString(),
          source: 'console',
          console_url: consoleBase,
          cli: cliLine,
          policy_updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : null,
        }
        tryPersistPolicyCache(cachePath, payload)
        return payload
      }
      // Compatibility for unit tests mocking a simple `{ version: "9.9.9" }` response
      if (typeof parsed.version === 'string' && parseSemver(parsed.version.trim())) {
        const latest = parsed.version.trim()
        const payload: GlobalCliPolicyCache = {
          checked_at: new Date().toISOString(),
          source: 'npm',
          cli: { latest, recommended: latest, min_required: '0.1.0', blocked_versions: [] },
        }
        tryPersistPolicyCache(cachePath, payload)
        return payload
      }
    }
  } catch (err) {
    if (err instanceof PolicyRefreshTimeoutError) {
      consoleTimedOut = true
    }
    // Fall through to npm latest check only if total deadline budget remains
  }

  // 2. Fallback: npm registry latest version (soft recommended line only; min_required stays 0.1.0)
  const remainingForNpm = deadline - Date.now()
  if (consoleTimedOut || remainingForNpm <= 100) {
    return null
  }
  try {
    const res = await fetchWithDeadline(
      fetchImpl,
      NPM_LATEST_URL,
      {
        headers: {
          Accept: 'application/json',
          'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
        },
        redirect: 'error',
      },
      remainingForNpm,
    )
    if (!res.ok) return null
    const parsed = (await res.json()) as { version?: unknown }
    const latest = typeof parsed.version === 'string' ? parsed.version.trim() : ''
    if (!latest || !parseSemver(latest)) return null

    const payload: GlobalCliPolicyCache = {
      checked_at: new Date().toISOString(),
      source: 'npm',
      cli: {
        latest,
        recommended: latest,
        min_required: '0.1.0',
        blocked_versions: [],
      },
    }
    tryPersistPolicyCache(cachePath, payload)
    return payload
  } catch {
    return null
  }
}

/**
 * Evaluate the global CLI version policy, performing a bounded synchronous refresh
 * (<= 1500ms) when the local cache is missing or past the 15-minute TTL.
 *
 * - Fresh cache (within 15m TTL): 0ms, zero network.
 * - Stale/missing cache: awaits a short-timeout refresh so the 1st invocation immediately
 *   observes newly published `min_required` versions and can auto-upgrade without a 2nd run.
 * - Offline / timeout / error: silently degrades to the stale cache or allows offline work.
 */
export async function ensureFreshGlobalCliPolicy(opts?: {
  currentVersion?: string
  env?: NodeJS.ProcessEnv
  nowMs?: number
  fetchImpl?: typeof fetch
  timeoutMs?: number
  consoleUrl?: string
  skipNetwork?: boolean
  commandAuth?: 'none' | 'optional' | 'required'
  remoteEffect?: 'none' | 'read' | 'write' | 'destructive'
  flags?: Record<string, FlagValue>
  cwd?: string
  targetEnv?: ConsoleTargetEnv
  soloLocal?: boolean
}): Promise<{ evaluation: GlobalCliPolicyEvaluation; refreshed: boolean }> {
  const env = opts?.env ?? process.env
  const nowMs = opts?.nowMs ?? Date.now()
  const scopeOpts = {
    commandAuth: opts?.commandAuth,
    remoteEffect: opts?.remoteEffect,
    flags: opts?.flags,
    cwd: opts?.cwd,
    targetEnv: opts?.targetEnv,
    soloLocal: opts?.soloLocal,
  }
  const initial = evaluateGlobalCliPolicy({
    currentVersion: opts?.currentVersion,
    env,
    nowMs,
    ...scopeOpts,
  })
  if (!initial.stale || opts?.skipNetwork) {
    return { evaluation: initial, refreshed: false }
  }
  if (
    env.AISAAS_NO_UPDATE_CHECK === '1' ||
    env.AISAAS_NO_AUTO_UPDATE === '1' ||
    env.AISAAS_SELF_UPDATED === '1' ||
    env.CI === 'true' ||
    env.CI === '1'
  ) {
    return { evaluation: initial, refreshed: false }
  }

  const boundedTimeoutMs = Math.min(
    Math.max(1, opts?.timeoutMs ?? SYNC_POLICY_REFRESH_TIMEOUT_MS),
    SYNC_POLICY_REFRESH_TIMEOUT_MS,
  )
  const fresh = await refreshGlobalCliPolicy({
    env,
    fetchImpl: opts?.fetchImpl,
    timeoutMs: boundedTimeoutMs,
    consoleUrl: opts?.consoleUrl,
  })
  if (!fresh) {
    return { evaluation: initial, refreshed: false }
  }

  return {
    evaluation: evaluateGlobalCliPolicy({
      currentVersion: opts?.currentVersion,
      env,
      nowMs: Date.now(),
      cacheOverride: fresh,
      ...scopeOpts,
    }),
    refreshed: true,
  }
}

export async function refreshCliUpdateCache(opts?: {
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  timeoutMs?: number
  consoleUrl?: string
}): Promise<string | null> {
  const res = await refreshGlobalCliPolicy(opts)
  return res?.cli.latest ?? null
}

export interface GlobalDualPackageDriftReport {
  checked: boolean
  detected: boolean
  wrapper_version: string | null
  cli_package_version: string | null
  wrapper_linked: boolean
  cli_package_linked: boolean
  can_auto_clean: boolean
  cleaned: boolean
  reason: string | null
  remediation: string | null
}

function isLinkedNpmDep(dep: { resolved?: unknown; version?: unknown } | undefined): boolean {
  if (!dep) return false
  const resolved = typeof dep.resolved === 'string' ? dep.resolved : ''
  return resolved.startsWith('file:') || resolved.startsWith('link:')
}

/**
 * Detect global dual-package version drift when both `aisaaskit` (wrapper) and
 * `@aisaaskit/cli` are installed globally at different versions (e.g. legacy
 * `@aisaaskit/cli@0.3.17` lingering alongside `aisaaskit@0.3.25`).
 */
export function inspectGlobalDualPackageDrift(opts?: {
  npmListJson?: string | null
  timeoutMs?: number
}): GlobalDualPackageDriftReport {
  const empty: GlobalDualPackageDriftReport = {
    checked: false,
    detected: false,
    wrapper_version: null,
    cli_package_version: null,
    wrapper_linked: false,
    cli_package_linked: false,
    can_auto_clean: false,
    cleaned: false,
    reason: null,
    remediation: null,
  }

  let rawJson = opts?.npmListJson
  if (rawJson === undefined) {
    if (
      process.env.AISAAS_SKIP_GLOBAL_NPM_CHECK === '1' ||
      (process.env.VITEST === 'true' && process.env.AISAAS_FORCE_GLOBAL_NPM_CHECK !== '1')
    ) {
      return empty
    }
    try {
      const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'
      const res = spawnSync(npmBin, ['list', '-g', '--depth=0', '--json'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
        timeout: opts?.timeoutMs ?? 4_000,
      })
      if (res.error || !res.stdout) return empty
      rawJson = res.stdout
    } catch {
      return empty
    }
  }

  if (!rawJson) return empty

  try {
    const parsed = JSON.parse(rawJson) as {
      dependencies?: Record<string, { version?: unknown; resolved?: unknown }>
    }
    const deps = parsed?.dependencies ?? {}
    const wrapperDep = deps['aisaaskit']
    const cliDep = deps['@aisaaskit/cli']
    const wrapperVersion =
      typeof wrapperDep?.version === 'string' && wrapperDep.version.trim().length > 0
        ? wrapperDep.version.trim()
        : null
    const cliVersion =
      typeof cliDep?.version === 'string' && cliDep.version.trim().length > 0
        ? cliDep.version.trim()
        : null
    const wrapperLinked = isLinkedNpmDep(wrapperDep)
    const cliLinked = isLinkedNpmDep(cliDep)

    if (!wrapperVersion || !cliVersion) {
      return {
        ...empty,
        checked: true,
        wrapper_version: wrapperVersion,
        cli_package_version: cliVersion,
        wrapper_linked: wrapperLinked,
        cli_package_linked: cliLinked,
      }
    }

    const driftDetected =
      parseSemver(wrapperVersion) && parseSemver(cliVersion)
        ? compareSemver(wrapperVersion, cliVersion) !== 0
        : wrapperVersion !== cliVersion

    if (!driftDetected) {
      return {
        ...empty,
        checked: true,
        wrapper_version: wrapperVersion,
        cli_package_version: cliVersion,
        wrapper_linked: wrapperLinked,
        cli_package_linked: cliLinked,
      }
    }

    const canAutoClean = !cliLinked
    const reason = `Dual global CLI install drift detected: aisaaskit@${wrapperVersion} vs @aisaaskit/cli@${cliVersion}.`
    const remediation = cliLinked
      ? `Global @aisaaskit/cli@${cliVersion} is a local link; remove stale wrapper with \`npm uninstall -g aisaaskit\` or align versions.`
      : `Remove duplicate global @aisaaskit/cli with \`npm uninstall -g @aisaaskit/cli && npm i -g aisaaskit@latest\`.`

    return {
      checked: true,
      detected: true,
      wrapper_version: wrapperVersion,
      cli_package_version: cliVersion,
      wrapper_linked: wrapperLinked,
      cli_package_linked: cliLinked,
      can_auto_clean: canAutoClean,
      cleaned: false,
      reason,
      remediation,
    }
  } catch {
    return empty
  }
}
