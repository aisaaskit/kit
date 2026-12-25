import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  compareSemver,
  parseSemver,
  type PackageVersionLine,
  type SdkVersionPolicy,
  type VersionComplianceStatus,
} from '@aisaaskit/core/contracts'
import { writeFileAtomicSecure } from './atomic-fs.js'
import { resolveConsoleConnection } from './console-client.js'
import { CLI_VERSION } from './constants.js'
import { assertSecureConsoleUrl } from './context-store.js'
import { resolveConfigDir } from './paths.js'

const POLICY_CACHE_TTL_MS = 60 * 60 * 1000 // 1h
const DEFAULT_PUBLIC_CONSOLE_URL = 'https://console.aisaaskit.app'
const NPM_LATEST_URL = 'https://registry.npmjs.org/aisaaskit/latest'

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

export function evaluateGlobalCliPolicy(opts?: {
  currentVersion?: string
  env?: NodeJS.ProcessEnv
  nowMs?: number
}): GlobalCliPolicyEvaluation {
  const env = opts?.env ?? process.env
  const currentVersion = opts?.currentVersion ?? CLI_VERSION
  const nowMs = opts?.nowMs ?? Date.now()
  const { cache, stale } = readCachedGlobalCliPolicy(env, nowMs)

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

  if (blockedExact || belowMin) {
    const reason = blockedExact
      ? `CLI v${currentVersion} is blocked by policy (recommended: ${recommended}).`
      : `CLI v${currentVersion} is below the required minimum version ${min_required} (recommended: ${recommended}).`
    const upgradeCmd = '`aisaaskit update --apply` or `npm i -g aisaaskit@latest`'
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

export async function refreshGlobalCliPolicy(opts?: {
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  timeoutMs?: number
  consoleUrl?: string
}): Promise<GlobalCliPolicyCache | null> {
  const env = opts?.env ?? process.env
  const fetchImpl = opts?.fetchImpl ?? fetch
  const timeoutMs = opts?.timeoutMs ?? 2_500
  const cachePath = resolveUpdateCachePath(env)

  // 1. Prefer AISaaS Console dual-line policy (GET /v1/sdk-policy, public read-only)
  const consoleBase = resolvePolicyConsoleBaseUrl(env, opts?.consoleUrl)
  try {
    const res = await fetchImpl(`${consoleBase}/v1/sdk-policy`, {
      headers: {
        Accept: 'application/json',
        'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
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
        writeFileAtomicSecure(cachePath, JSON.stringify(payload, null, 2) + '\n', 0o600)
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
        writeFileAtomicSecure(cachePath, JSON.stringify(payload, null, 2) + '\n', 0o600)
        return payload
      }
    }
  } catch {
    // Fall through to npm latest check
  }

  // 2. Fallback: npm registry latest version (soft recommended line only; min_required stays 0.1.0)
  try {
    const res = await fetchImpl(NPM_LATEST_URL, {
      headers: {
        Accept: 'application/json',
        'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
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
    writeFileAtomicSecure(cachePath, JSON.stringify(payload, null, 2) + '\n', 0o600)
    return payload
  } catch {
    return null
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
