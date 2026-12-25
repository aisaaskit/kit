import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  compareSemver,
  DEFAULT_SDK_VERSION_POLICY,
  evaluateSdkVersionCompliance,
  EXIT_CODES,
  parseSemver,
  SdkVersionPolicySchema,
  type CommandSpec,
  type SdkVersionComplianceReport,
  type SdkVersionPolicy,
} from '@aisaaskit/core/contracts'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../core/argv.js'
import { CLI_API_VERSION, CLI_VERSION, resolveTemplatesDir } from '../core/constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../core/context-store.js'
import {
  authForbiddenError,
  authRequiredError,
  authTokenExpiredError,
} from '../core/auth-required.js'
import { CliExecutionError, okResult } from '../core/envelope.js'
import { getGitHeadSha } from '../core/git.js'
import { resolveConfigDir } from '../core/paths.js'
import { resolveWranglerConfigPath } from '../core/project-paths.js'
import type { CommandContext, CommandRegistry } from '../core/registry.js'
import { parseJsonc, parseYaml, stringifyYaml } from '../core/yaml.js'

const LEGACY_SDK_PACKAGE_ALIASES: Record<
  '@aisaaskit/core' | '@aisaaskit/kit' | '@aisaaskit/cli',
  string
> = {
  '@aisaaskit/core': '@aisaas/core',
  '@aisaaskit/kit': '@aisaas/kit',
  '@aisaaskit/cli': '@aisaas/cli',
}

function normalizeRawPolicyAliases(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw
  const obj = raw as Record<string, unknown>
  if (!obj.packages || typeof obj.packages !== 'object') return raw
  const pkgs = { ...(obj.packages as Record<string, unknown>) }
  for (const [canonical, legacy] of Object.entries(LEGACY_SDK_PACKAGE_ALIASES)) {
    if (pkgs[canonical] === undefined && pkgs[legacy] !== undefined) {
      pkgs[canonical] = pkgs[legacy]
      delete pkgs[legacy]
    }
  }
  return { ...obj, packages: pkgs }
}

export function syncBuiltinPolicyWithCliVersion(
  base: SdkVersionPolicy,
  cliVersion: string = CLI_VERSION,
): SdkVersionPolicy {
  if (!parseSemver(cliVersion)) return base
  const floorVersion = (current: string): string =>
    parseSemver(current) && compareSemver(cliVersion, current) > 0 ? cliVersion : current
  return {
    ...base,
    packages: {
      '@aisaaskit/cli': {
        ...base.packages['@aisaaskit/cli'],
        latest: floorVersion(base.packages['@aisaaskit/cli'].latest),
        recommended: floorVersion(base.packages['@aisaaskit/cli'].recommended),
      },
      '@aisaaskit/core': {
        ...base.packages['@aisaaskit/core'],
        latest: floorVersion(base.packages['@aisaaskit/core'].latest),
        recommended: floorVersion(base.packages['@aisaaskit/core'].recommended),
      },
      '@aisaaskit/kit': {
        ...base.packages['@aisaaskit/kit'],
        latest: floorVersion(base.packages['@aisaaskit/kit'].latest),
        recommended: floorVersion(base.packages['@aisaaskit/kit'].recommended),
      },
    },
  }
}

export function loadEffectiveSdkVersionPolicy(
  projectDir: string,
  explicitPolicyPath?: string,
): { policy: SdkVersionPolicy; source: string } {
  const candidates: Array<{ path: string; label: string }> = []
  if (explicitPolicyPath) {
    candidates.push({ path: resolve(projectDir, explicitPolicyPath), label: explicitPolicyPath })
  }
  if (process.env.AISAAS_VERSION_POLICY_FILE) {
    candidates.push({
      path: resolve(process.env.AISAAS_VERSION_POLICY_FILE),
      label: process.env.AISAAS_VERSION_POLICY_FILE,
    })
  }
  candidates.push({
    path: resolve(projectDir, '.aisaas', 'version-policy.json'),
    label: '.aisaas/version-policy.json',
  })

  for (const c of candidates) {
    if (!existsSync(c.path)) continue
    try {
      const parsed = normalizeRawPolicyAliases(JSON.parse(readFileSync(c.path, 'utf8')))
      return { policy: SdkVersionPolicySchema.parse(parsed), source: c.label }
    } catch {
      // fall through if explicit/local file is malformed? Only throw if explicit
      if (explicitPolicyPath && c.label === explicitPolicyPath) {
        throw new Error(`Invalid SDK version policy file at "${c.path}".`)
      }
    }
  }

  return { policy: syncBuiltinPolicyWithCliVersion(DEFAULT_SDK_VERSION_POLICY), source: 'builtin_default' }
}

function readInstalledPkgVersion(projectDir: string, pkgName: string): string | null {
  const parts = pkgName.split('/')
  const pkgPath = resolve(projectDir, 'node_modules', ...parts, 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
    return typeof parsed.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

export interface ProjectSdkInspection {
  policy_source: string
  report: SdkVersionComplianceReport
  lock_cli_version: string | null
  lock_sdk_version: string | null
  template: string | null
}

export async function fetchRemoteSdkPolicyBestEffort(opts: {
  baseUrl: string
  token?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}): Promise<{ policy: SdkVersionPolicy; source: 'remote' } | null> {
  const baseUrl = opts.baseUrl.trim().replace(/\/+$/, '')
  if (!baseUrl) return null
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? 2000
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': `aisaas-cli/${CLI_VERSION}`,
  }
  if (opts.token?.trim()) {
    headers.authorization = `Bearer ${opts.token.trim()}`
  }

  try {
    const safeBaseUrl = assertSecureConsoleUrl(baseUrl)
    const res = await fetchFn(`${safeBaseUrl}/v1/control/sdk-policy`, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    const raw = (await res.json()) as Record<string, unknown>
    const candidate = normalizeRawPolicyAliases(
      raw && typeof raw === 'object' && 'policy' in raw ? raw.policy : raw,
    )
    const parsed = SdkVersionPolicySchema.safeParse(candidate)
    if (!parsed.success) return null
    return { policy: parsed.data, source: 'remote' }
  } catch {
    return null
  }
}

export function inspectProjectSdkVersions(
  projectDir: string,
  opts?: { policyPath?: string; policyOverride?: SdkVersionPolicy; policySource?: string },
): ProjectSdkInspection {
  const { policy, source } = opts?.policyOverride
    ? { policy: opts.policyOverride, source: opts.policySource ?? 'override' }
    : loadEffectiveSdkVersionPolicy(projectDir, opts?.policyPath)

  let cliDeclared: string | null = null
  let coreDeclared: string | null = null
  let kitDeclared: string | null = null
  const pkgJsonPath = resolve(projectDir, 'package.json')
  if (existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      const allDeps = { ...(pkg.devDependencies ?? {}), ...(pkg.dependencies ?? {}) }
      cliDeclared =
        allDeps['@aisaaskit/cli'] ??
        allDeps[LEGACY_SDK_PACKAGE_ALIASES['@aisaaskit/cli']] ??
        null
      coreDeclared =
        allDeps['@aisaaskit/core'] ??
        allDeps[LEGACY_SDK_PACKAGE_ALIASES['@aisaaskit/core']] ??
        null
      kitDeclared =
        allDeps['@aisaaskit/kit'] ??
        allDeps[LEGACY_SDK_PACKAGE_ALIASES['@aisaaskit/kit']] ??
        null
    } catch {
      // ignore malformed package.json
    }
  }

  const cliInstalled =
    readInstalledPkgVersion(projectDir, '@aisaaskit/cli') ??
    readInstalledPkgVersion(projectDir, LEGACY_SDK_PACKAGE_ALIASES['@aisaaskit/cli'])
  const coreInstalled =
    readInstalledPkgVersion(projectDir, '@aisaaskit/core') ??
    readInstalledPkgVersion(projectDir, LEGACY_SDK_PACKAGE_ALIASES['@aisaaskit/core'])
  const kitInstalled =
    readInstalledPkgVersion(projectDir, '@aisaaskit/kit') ??
    readInstalledPkgVersion(projectDir, LEGACY_SDK_PACKAGE_ALIASES['@aisaaskit/kit'])
  void cliDeclared
  void cliInstalled

  let lockCliVersion: string | null = null
  let lockSdkVersion: string | null = null
  let template: string | null = null
  const lockPath = resolve(projectDir, 'aisaas.lock')
  if (existsSync(lockPath)) {
    try {
      const lock = parseYaml(readFileSync(lockPath, 'utf8'))
      if (typeof lock.cli_version === 'string') lockCliVersion = lock.cli_version
      if (typeof lock.sdk_version === 'string') lockSdkVersion = lock.sdk_version
      if (typeof lock.template === 'string') template = lock.template
    } catch {
      // ignore
    }
  }

  const report = evaluateSdkVersionCompliance({
    cliVersion: CLI_VERSION,
    coreDeclared,
    coreInstalled,
    kitDeclared,
    kitInstalled,
    lockCliVersion,
    lockSdkVersion,
    policy,
  })

  return {
    policy_source: source,
    report,
    lock_cli_version: lockCliVersion,
    lock_sdk_version: lockSdkVersion,
    template,
  }
}

export interface AppUpgradePlan {
  dir: string
  target_version: string
  target_versions: {
    '@aisaaskit/core': string
    '@aisaaskit/kit': string
  }
  policy_source: string
  dry_run: boolean
  applied: boolean
  package_changes: Array<{
    package: string
    from: string | null
    to: string
    action: 'update' | 'add' | 'preserve_local_spec' | 'unchanged'
  }>
  missing_template_migrations: string[]
  lock_changes: {
    cli_version: { from: string | null; to: string }
    sdk_version: { from: string | null; to: string }
  }
  before: SdkVersionComplianceReport
  after: SdkVersionComplianceReport
}

export function runAppUpgrade(
  projectDir: string,
  opts: { targetVersion?: string; policyPath?: string; apply: boolean; dryRun: boolean },
): AppUpgradePlan {
  const { policy, source } = loadEffectiveSdkVersionPolicy(projectDir, opts.policyPath)
  const explicitTarget = opts.targetVersion
    ? opts.targetVersion.trim().replace(/^[\^~v]+/, '')
    : undefined
  const targetVersions = {
    '@aisaaskit/core': explicitTarget ?? policy.packages['@aisaaskit/core'].recommended,
    '@aisaaskit/kit': explicitTarget ?? policy.packages['@aisaaskit/kit'].recommended,
  }
  const targetVersion = targetVersions['@aisaaskit/core']
  const beforeInspect = inspectProjectSdkVersions(projectDir, { policyOverride: policy })

  const pkgJsonPath = resolve(projectDir, 'package.json')
  let pkgObj: Record<string, unknown> = {}
  let hasPkgJson = false
  if (existsSync(pkgJsonPath)) {
    hasPkgJson = true
    pkgObj = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as Record<string, unknown>
  }

  const deps = (pkgObj.dependencies as Record<string, string> | undefined) ?? {}
  const devDeps = (pkgObj.devDependencies as Record<string, string> | undefined) ?? {}

  const packageChanges: AppUpgradePlan['package_changes'] = []
  for (const pkgName of ['@aisaaskit/core', '@aisaaskit/kit'] as const) {
    const pkgTargetVersion = targetVersions[pkgName]
    const pkgTargetSpec = `^${pkgTargetVersion.replace(/^[\^~v]+/, '')}`
    const legacyName = LEGACY_SDK_PACKAGE_ALIASES[pkgName]
    const hasCanonical = Boolean(deps[pkgName] ?? devDeps[pkgName])
    const current = deps[pkgName] ?? devDeps[pkgName] ?? deps[legacyName] ?? devDeps[legacyName] ?? null
    if (!current) {
      packageChanges.push({ package: pkgName, from: null, to: pkgTargetSpec, action: 'add' })
    } else if (current.startsWith('workspace:') || current.startsWith('file:')) {
      packageChanges.push({
        package: pkgName,
        from: current,
        to: current,
        action: hasCanonical ? 'preserve_local_spec' : 'update',
      })
    } else {
      const currentSemver = parseSemver(current)
      const targetSemver = parseSemver(pkgTargetVersion)
      const isAlreadyHigher =
        currentSemver !== null &&
        targetSemver !== null &&
        compareSemver(current, pkgTargetVersion) > 0
      const isSameVersion =
        current === pkgTargetSpec ||
        current === pkgTargetVersion ||
        (currentSemver !== null &&
          targetSemver !== null &&
          compareSemver(current, pkgTargetVersion) === 0)

      if (isAlreadyHigher) {
        // Never downgrade a package already at a higher semver than the target
        packageChanges.push({
          package: pkgName,
          from: current,
          to: current,
          action: hasCanonical ? 'unchanged' : 'update',
        })
      } else if (hasCanonical && isSameVersion) {
        packageChanges.push({ package: pkgName, from: current, to: current, action: 'unchanged' })
      } else {
        packageChanges.push({ package: pkgName, from: current, to: pkgTargetSpec, action: 'update' })
      }
    }
  }

  // Detect any missing template SQL migrations
  const missingMigrations: string[] = []
  const templateName = beforeInspect.template ?? 'tool-first'
  const templateMigDir = resolve(resolveTemplatesDir(), templateName, 'database', 'migrations')
  const projMigDir = resolve(projectDir, 'database', 'migrations')
  if (existsSync(templateMigDir)) {
    const existingMigs = existsSync(projMigDir) ? new Set(readdirSync(projMigDir)) : new Set<string>()
    for (const f of readdirSync(templateMigDir).filter((x) => x.endsWith('.sql')).sort()) {
      if (!existingMigs.has(f)) missingMigrations.push(join('database/migrations', f))
    }
  }

  const corePkgCheck = beforeInspect.report.packages.find((p) => p.package === '@aisaaskit/core')
  const coreCurrentNormalized = [corePkgCheck?.installed, corePkgCheck?.declared]
    .map((v) => (typeof v === 'string' ? v.trim().replace(/^[\^~v]+/, '') : null))
    .filter((v): v is string => Boolean(v && parseSemver(v)))
  const lockSdkCandidates = [
    targetVersion,
    beforeInspect.lock_sdk_version,
    ...coreCurrentNormalized,
  ].filter((v): v is string => Boolean(v && parseSemver(v)))
  const nextLockSdkVersion =
    lockSdkCandidates.sort((a, b) => compareSemver(b, a))[0] ?? targetVersion

  const shouldWrite = opts.apply && !opts.dryRun
  if (shouldWrite) {
    if (hasPkgJson) {
      const nextDeps: Record<string, string> = { ...deps }
      for (const ch of packageChanges) {
        if (ch.action === 'add' || ch.action === 'update') {
          const legacyName =
            LEGACY_SDK_PACKAGE_ALIASES[ch.package as keyof typeof LEGACY_SDK_PACKAGE_ALIASES]
          const wasDevOnly =
            Boolean(devDeps[ch.package] || (legacyName && devDeps[legacyName])) &&
            !deps[ch.package] &&
            !(legacyName && deps[legacyName])
          if (legacyName) {
            delete nextDeps[legacyName]
            delete devDeps[legacyName]
          }
          if (wasDevOnly) {
            devDeps[ch.package] = ch.to
          } else {
            nextDeps[ch.package] = ch.to
          }
        }
      }
      pkgObj.dependencies = nextDeps
      if (Object.keys(devDeps).length > 0) pkgObj.devDependencies = devDeps
      writeFileSync(pkgJsonPath, JSON.stringify(pkgObj, null, 2) + '\n', 'utf8')
    }

    const lockPath = resolve(projectDir, 'aisaas.lock')
    let lockData: Record<string, unknown> = {
      lock_version: 1,
      template: templateName,
      cli_api: CLI_API_VERSION,
    }
    if (existsSync(lockPath)) {
      try {
        lockData = parseYaml(readFileSync(lockPath, 'utf8'))
      } catch {
        // keep default
      }
    }
    lockData.cli_version = CLI_VERSION
    lockData.cli_api = CLI_API_VERSION
    lockData.sdk_version = nextLockSdkVersion
    writeFileSync(lockPath, stringifyYaml(lockData) + '\n', 'utf8')
  }

  const afterInspect = shouldWrite
    ? inspectProjectSdkVersions(projectDir, { policyOverride: policy })
    : beforeInspect

  return {
    dir: projectDir,
    target_version: targetVersion,
    target_versions: targetVersions,
    policy_source: source,
    dry_run: opts.dryRun,
    applied: shouldWrite,
    package_changes: packageChanges,
    missing_template_migrations: missingMigrations,
    lock_changes: {
      cli_version: { from: beforeInspect.lock_cli_version, to: CLI_VERSION },
      sdk_version: { from: beforeInspect.lock_sdk_version, to: nextLockSdkVersion },
    },
    before: beforeInspect.report,
    after: afterInspect.report,
  }
}

export const SDK_POLICY_PACKAGES = [
  '@aisaaskit/cli',
  '@aisaaskit/core',
  '@aisaaskit/kit',
] as const
export type SdkPolicyPackageName = (typeof SDK_POLICY_PACKAGES)[number]

export interface PolicyPackageLineRow {
  package: SdkPolicyPackageName
  latest: string
  recommended: string
  min_required: string
  blocked_versions: string[]
}

export function unpackPolicyPackageLines(policy: SdkVersionPolicy): PolicyPackageLineRow[] {
  return SDK_POLICY_PACKAGES.map((pkg) => {
    const line = policy.packages[pkg]
    return {
      package: pkg,
      latest: line.latest,
      recommended: line.recommended,
      min_required: line.min_required,
      blocked_versions: [...line.blocked_versions],
    }
  })
}

function normalizeExactSemver(raw: string, fieldLabel: string): string {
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

function parseBlockedVersionsFlag(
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
  allowSavedCredentials?: boolean
}): { baseUrl: string; token?: string } {
  const envName = opts?.env === 'sandbox' ? 'sandbox' : 'production'
  let baseUrl = String(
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
  let token = (
    opts?.token ??
    process.env.AISAAS_CONSOLE_TOKEN ??
    process.env.AISAAS_DASHBOARD_TOKEN ??
    process.env.AISAAS_CONTROL_TOKEN ??
    process.env.AISAAS_API_TOKEN ??
    process.env.DASHBOARD_API_TOKEN ??
    process.env.AISAAS_TOKEN
  )?.trim()

  if (opts?.allowSavedCredentials !== false && (!baseUrl || !token)) {
    const envFile = join(
      resolveConfigDir(),
      envName === 'sandbox' ? 'sandbox.env' : 'prod.env',
    )
    if (existsSync(envFile)) {
      try {
        for (const rawLine of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
          const line = rawLine.trim().replace(/^export\s+/, '')
          if (!line || line.startsWith('#')) continue
          const eq = line.indexOf('=')
          if (eq <= 0) continue
          const key = line.slice(0, eq).trim()
          const val = line
            .slice(eq + 1)
            .trim()
            .replace(/^['"]|['"]$/g, '')
          if (!val) continue
          if (
            !baseUrl &&
            (key === 'AISAAS_CONSOLE_URL' ||
              key === 'AISAAS_DASHBOARD_URL' ||
              key === 'AISAAS_CONTROL_URL' ||
              (envName === 'sandbox'
                ? key === 'DASHBOARD_SANDBOX_URL'
                : key === 'DASHBOARD_PROD_URL'))
          ) {
            baseUrl = val
          }
          if (
            !token &&
            (key === 'AISAAS_CONSOLE_TOKEN' ||
              key === 'AISAAS_DASHBOARD_TOKEN' ||
              key === 'AISAAS_CONTROL_TOKEN' ||
              key === 'DASHBOARD_API_TOKEN' ||
              key === 'AISAAS_API_TOKEN' ||
              key === 'AISAAS_TOKEN')
          ) {
            token = val
          }
        }
      } catch {
        // ignore unreadable credentials file
      }
    }
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    token: token || undefined,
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

export function detectProjectCapabilities(projectDir: string): string[] {
  const caps = new Set<string>()
  const re = /@aisaaskit\/kit\/([a-z0-9-]+)/g
  let scanned = 0
  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || scanned > 2000) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (name === 'node_modules' || name.startsWith('.')) continue
      const full = join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full, depth + 1)
      else if (/\.(ts|tsx|js|jsx|mjs)$/.test(name) && st.size < 512_000) {
        scanned++
        try {
          for (const m of readFileSync(full, 'utf8').matchAll(re)) caps.add(m[1])
        } catch {
          // ignore
        }
      }
    }
  }
  walk(join(projectDir, 'src'), 0)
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
        'user-agent': `aisaas-cli/${CLI_VERSION}`,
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
}): CliExecutionError {
  const env = opts.env || 'production'
  if (opts.status === 401) {
    return authTokenExpiredError({ env, endpoint: opts.endpoint, status: 401 })
  }
  const serverMsg = extractCleanConsoleMessage(opts.body)
  return authForbiddenError({
    env,
    endpoint: opts.endpoint,
    detail: serverMsg ?? undefined,
  })
}

async function requestDashboardSdkPolicyJson(opts: {
  baseUrl: string
  token?: string
  method: 'GET' | 'PUT' | 'POST'
  path: string
  body?: unknown
  fetchImpl?: typeof fetch
  env?: string
}): Promise<Record<string, unknown>> {
  if (!opts.baseUrl) {
    throw authRequiredError({
      env: opts.env ?? 'production',
      legacyCode: 'DASHBOARD_URL_MISSING',
      missing: ['url'],
    })
  }
  const safeBaseUrl = assertSecureConsoleUrl(opts.baseUrl)
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const endpoint = `${safeBaseUrl}${opts.path}`
  const activeWs = resolveActiveWorkspaceId()
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': `aisaas-cli/${CLI_VERSION}`,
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

  if (res.status === 401 || res.status === 403) {
    throw createConsoleAuthHttpError({
      status: res.status,
      env: opts.env ?? 'production',
      endpoint: opts.path,
      body: Object.keys(parsed).length > 0 ? parsed : text,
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

  if (parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data) && parsed.policy === undefined && parsed.compliance === undefined) {
    return parsed.data as Record<string, unknown>
  }
  return parsed
}

function extractPolicyFromPayload(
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
    'user-agent': `aisaas-cli/${CLI_VERSION}`,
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

async function fetchNpmLatestVersions(
  fetchImpl?: typeof fetch,
): Promise<Record<SdkPolicyPackageName, string>> {
  const fetchFn = fetchImpl ?? globalThis.fetch
  const registryBase = (
    process.env.AISAAS_NPM_REGISTRY_URL ?? 'https://registry.npmjs.org'
  ).replace(/\/+$/, '')

  const entries = await Promise.all(
    (['cli', 'core', 'kit'] as const).map(async (shortName) => {
      const pkgName = `@aisaaskit/${shortName}` as SdkPolicyPackageName
      const url = `${registryBase}/@aisaaskit%2f${shortName}`
      let res: Response
      try {
        res = await fetchFn(url, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            'user-agent': `aisaas-cli/${CLI_VERSION}`,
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

  return Object.fromEntries(entries) as Record<SdkPolicyPackageName, string>
}

const APP_POLICY_SHOW_SPEC: CommandSpec = {
  id: 'console.policy.show',
  path: ['console', 'policy', 'show'],
  summary: '[Console Global] Fetch active SDK & CLI dual-line version policy from AISaaS Console (or full multi-project compliance matrix with --matrix)',
  inputSchema: {
    type: 'object',
    properties: {
      matrix: {
        type: 'boolean',
        description: 'Fetch multi-site SDK compliance matrix, fleet summary, and policy history',
      },
      env: {
        type: 'string',
        enum: ['production', 'sandbox'],
        default: 'production',
        description: 'Target AISaaS Console environment (default: production)',
      },
      url: { type: 'string', description: 'Optional AISaaS Console base URL override' },
      token: { type: 'string', description: 'Optional Bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      matrix: { type: 'boolean' },
      source: { type: 'string' },
      policy: { type: 'object' },
      package_lines: { type: 'array' },
      summary: { type: 'object' },
      sites: { type: 'array' },
      history: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting control-plane SDK/CLI version policy lines or fleet-wide site compliance matrix'],
  avoidWhen: [],
  examples: [
    'aisaaskit console policy show --json',
    'aisaaskit console policy show --matrix --env production --json',
  ],
}

const APP_POLICY_SET_SPEC: CommandSpec = {
  id: 'console.policy.set',
  path: ['console', 'policy', 'set'],
  summary: '[Console Global] Update AISaaS Console SDK & CLI version lines (latest, recommended, min_required, blocked_versions) with semver ordering validation',
  inputSchema: {
    type: 'object',
    properties: {
      env: {
        type: 'string',
        enum: ['production', 'sandbox'],
        description: 'Target AISaaS Console environment (required for remote write)',
      },
      file: { type: 'string', description: 'Optional full SDK version policy JSON file' },
      'cli-latest': { type: 'string', description: 'Set @aisaaskit/cli latest semver' },
      'cli-recommended': { type: 'string', description: 'Set @aisaaskit/cli recommended semver' },
      'cli-min': { type: 'string', description: 'Set @aisaaskit/cli min_required semver' },
      'cli-blocked': {
        type: 'string',
        description: 'Comma-separated blocked versions for @aisaaskit/cli ("" or "none" to clear)',
      },
      'core-latest': { type: 'string', description: 'Set @aisaaskit/core latest semver' },
      'core-recommended': { type: 'string', description: 'Set @aisaaskit/core recommended semver' },
      'core-min': { type: 'string', description: 'Set @aisaaskit/core min_required semver' },
      'core-blocked': {
        type: 'string',
        description: 'Comma-separated blocked versions for @aisaaskit/core ("" or "none" to clear)',
      },
      'kit-latest': { type: 'string', description: 'Set @aisaaskit/kit latest semver' },
      'kit-recommended': { type: 'string', description: 'Set @aisaaskit/kit recommended semver' },
      'kit-min': { type: 'string', description: 'Set @aisaaskit/kit min_required semver' },
      'kit-blocked': {
        type: 'string',
        description: 'Comma-separated blocked versions for @aisaaskit/kit ("" or "none" to clear)',
      },
      note: { type: 'string', description: 'Audit note recorded in SDK policy history' },
      url: { type: 'string', description: 'Optional AISaaS Console base URL override' },
      token: { type: 'string', description: 'Optional Bearer token override' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      dry_run: { type: 'boolean' },
      source: { type: 'string' },
      policy: { type: 'object' },
      proposed_policy: { type: 'object' },
      package_lines: { type: 'array' },
      history_id: { type: ['string', 'number', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Advancing recommended/min_required SDK lines or blocking a broken published version'],
  avoidWhen: [],
  examples: [
    'aisaaskit console policy set --env production --core-recommended 0.3.26 --kit-recommended 0.3.26 --dry-run --json',
    'aisaaskit console policy set --env production --kit-blocked 0.1.1 --note "Block 0.1.1 regression"',
  ],
}

const APP_POLICY_SYNC_SPEC: CommandSpec = {
  id: 'console.policy.sync',
  path: ['console', 'policy', 'sync'],
  summary: '[Console Global] Sync @aisaaskit/{cli,core,kit} latest dist-tags from npm registry into AISaaS Console SDK version policy',
  inputSchema: {
    type: 'object',
    properties: {
      env: {
        type: 'string',
        enum: ['production', 'sandbox'],
        description: 'Target AISaaS Console environment (required for remote write)',
      },
      'promote-recommended': {
        type: 'boolean',
        description: 'Also advance recommended line to match npm latest',
      },
      note: { type: 'string', description: 'Optional audit reason recorded in policy history' },
      url: { type: 'string', description: 'Optional AISaaS Console base URL override' },
      token: { type: 'string', description: 'Optional Bearer token override' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      dry_run: { type: 'boolean' },
      changed: { type: 'boolean' },
      npm_latest: { type: 'object' },
      policy: { type: 'object' },
      proposed_policy: { type: 'object' },
      package_lines: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Syncing newly published @aisaaskit/* npm versions into the AISaaS Console control-plane policy'],
  avoidWhen: [],
  examples: [
    'aisaaskit console policy sync --env production --dry-run --json',
    'aisaaskit console policy sync --env production --promote-recommended --note "Release 0.3.26"',
  ],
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

  const { baseUrl, token } = resolveSdkPolicyDashboardConfig({
    url: getStringFlag(ctx.flags, 'url'),
    token: getStringFlag(ctx.flags, 'token'),
    env,
  })

  const resp = await requestDashboardSdkPolicyJson({
    env,
    baseUrl,
    token,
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

export function registerSdkPolicyCommands(registry: CommandRegistry): void {
  registry.registerService('console', 'builtin')
  registry.register(
    APP_POLICY_SHOW_SPEC,
    async (ctx) => {
      const env = getStringFlag(ctx.flags, 'env') ?? 'production'
      if (env !== 'production' && env !== 'sandbox') {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${env}". Expected production or sandbox.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const matrix = getBooleanFlag(ctx.flags, 'matrix')
      const { baseUrl, token } = resolveSdkPolicyDashboardConfig({
        url: getStringFlag(ctx.flags, 'url'),
        token: getStringFlag(ctx.flags, 'token'),
        env,
      })
      const path = matrix
        ? `/v1/control/sdk-policy/matrix?env=${encodeURIComponent(env)}`
        : '/v1/control/sdk-policy'
      const raw = await requestDashboardSdkPolicyJson({
        env,
        baseUrl,
        token,
        method: 'GET',
        path,
      })
      const policy = extractPolicyFromPayload(raw)
      const packageLines = unpackPolicyPackageLines(policy)
      const source = typeof raw.source === 'string' ? raw.source : 'control_plane'

      if (matrix) {
        return okResult(APP_POLICY_SHOW_SPEC.id, {
          env,
          matrix: true,
          source,
          policy,
          package_lines: packageLines,
          summary:
            raw.summary && typeof raw.summary === 'object' && !Array.isArray(raw.summary)
              ? raw.summary
              : {},
          sites: Array.isArray(raw.sites) ? raw.sites : [],
          history: Array.isArray(raw.history) ? raw.history : [],
        })
      }

      return okResult(APP_POLICY_SHOW_SPEC.id, {
        env,
        matrix: false,
        source,
        policy,
        package_lines: packageLines,
      })
    },
    { service: 'console', owner: 'builtin' },
  )

  registry.register(
    APP_POLICY_SET_SPEC,
    async (ctx) => {
      const env = getStringFlag(ctx.flags, 'env')
      if (env !== 'production' && env !== 'sandbox') {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_ENV',
          category: 'args',
          reason: 'console policy set requires --env <production|sandbox>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const fileFlag = getStringFlag(ctx.flags, 'file')
      const note = getStringFlag(ctx.flags, 'note')
      const flagSpecs = [
        { pkg: '@aisaaskit/cli' as const, prefix: 'cli' },
        { pkg: '@aisaaskit/core' as const, prefix: 'core' },
        { pkg: '@aisaaskit/kit' as const, prefix: 'kit' },
      ]

      const hasPerPackageFlag = flagSpecs.some(({ prefix }) =>
        ['latest', 'recommended', 'min', 'min-required', 'blocked'].some(
          (suffix) => ctx.flags[`${prefix}-${suffix}`] !== undefined,
        ),
      )

      if (!fileFlag && !hasPerPackageFlag) {
        throw new CliExecutionError({
          code: 'MISSING_POLICY_CHANGES',
          category: 'args',
          reason:
            'console policy set requires --file <policy.json> or at least one package flag (--cli-*, --core-*, --kit-*).',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const { baseUrl, token } = resolveSdkPolicyDashboardConfig({
        url: getStringFlag(ctx.flags, 'url'),
        token: getStringFlag(ctx.flags, 'token'),
        env,
      })

      let basePolicy: SdkVersionPolicy
      if (fileFlag) {
        const absFile = resolve(ctx.cwd, fileFlag)
        if (!existsSync(absFile)) {
          throw new CliExecutionError({
            code: 'POLICY_FILE_NOT_FOUND',
            category: 'args',
            reason: `Policy file "${absFile}" does not exist.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(readFileSync(absFile, 'utf8'))
        } catch (err) {
          throw new CliExecutionError({
            code: 'INVALID_SDK_VERSION_POLICY',
            category: 'args',
            reason: `Failed to parse JSON from "${absFile}": ${err instanceof Error ? err.message : String(err)}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        basePolicy = SdkVersionPolicySchema.parse(normalizeRawPolicyAliases(parsedJson))
      } else if (ctx.dryRun && !baseUrl) {
        basePolicy = structuredClone(DEFAULT_SDK_VERSION_POLICY)
      } else {
        const remoteRaw = await requestDashboardSdkPolicyJson({
          env,
          baseUrl,
          token,
          method: 'GET',
          path: '/v1/control/sdk-policy',
        })
        basePolicy = extractPolicyFromPayload(remoteRaw)
      }

      const mergedPackages = structuredClone(basePolicy.packages)
      for (const { pkg, prefix } of flagSpecs) {
        const latestFlag = getStringFlag(ctx.flags, `${prefix}-latest`)
        const recFlag = getStringFlag(ctx.flags, `${prefix}-recommended`)
        const minFlag =
          getStringFlag(ctx.flags, `${prefix}-min`) ??
          getStringFlag(ctx.flags, `${prefix}-min-required`)
        const blockedList = parseBlockedVersionsFlag(
          ctx.flags[`${prefix}-blocked`],
          `${prefix}-blocked`,
        )

        if (latestFlag !== undefined) {
          mergedPackages[pkg].latest = normalizeExactSemver(latestFlag, `--${prefix}-latest`)
        }
        if (recFlag !== undefined) {
          mergedPackages[pkg].recommended = normalizeExactSemver(
            recFlag,
            `--${prefix}-recommended`,
          )
        }
        if (minFlag !== undefined) {
          mergedPackages[pkg].min_required = normalizeExactSemver(minFlag, `--${prefix}-min`)
        }
        if (blockedList !== undefined) {
          mergedPackages[pkg].blocked_versions = blockedList
        }
      }

      const nextPolicy = validateSdkVersionPolicyOrdering({
        ...basePolicy,
        updated_at: hasPerPackageFlag ? new Date().toISOString() : basePolicy.updated_at,
        packages: mergedPackages,
      })

      if (ctx.dryRun) {
        return okResult(
          APP_POLICY_SET_SPEC.id,
          {
            dry_run: true,
            env,
            note: note ?? null,
            proposed_policy: nextPolicy,
            package_lines: unpackPolicyPackageLines(nextPolicy),
          },
          { verdict: 'passed' },
        )
      }

      const resp = await requestDashboardSdkPolicyJson({
        env,
        baseUrl,
        token,
        method: 'PUT',
        path: '/v1/control/sdk-policy',
        body: { policy: nextPolicy, note },
      })
      const savedPolicy = extractPolicyFromPayload(resp, nextPolicy)

      return okResult(
        APP_POLICY_SET_SPEC.id,
        {
          ok: true,
          env,
          source: typeof resp.source === 'string' ? resp.source : 'control_plane',
          policy: savedPolicy,
          package_lines: unpackPolicyPackageLines(savedPolicy),
          history_id: resp.history_id ?? null,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'console', owner: 'builtin' },
  )

  registry.register(
    APP_POLICY_SYNC_SPEC,
    async (ctx) => {
      const env = getStringFlag(ctx.flags, 'env')
      if (env !== 'production' && env !== 'sandbox') {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_ENV',
          category: 'args',
          reason: 'console policy sync requires --env <production|sandbox>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const promoteRecommended = getBooleanFlag(ctx.flags, 'promote-recommended')
      const note = getStringFlag(ctx.flags, 'note')
      const { baseUrl, token } = resolveSdkPolicyDashboardConfig({
        url: getStringFlag(ctx.flags, 'url'),
        token: getStringFlag(ctx.flags, 'token'),
        env,
      })

      if (ctx.dryRun) {
        const npmLatest = await fetchNpmLatestVersions()
        let currentPolicy: SdkVersionPolicy
        if (baseUrl) {
          const remoteRaw = await requestDashboardSdkPolicyJson({
            env,
            baseUrl,
            token,
            method: 'GET',
            path: '/v1/control/sdk-policy',
          })
          currentPolicy = extractPolicyFromPayload(remoteRaw)
        } else {
          currentPolicy = structuredClone(DEFAULT_SDK_VERSION_POLICY)
        }

        const nextPackages = structuredClone(currentPolicy.packages)
        let changed = false
        for (const pkg of SDK_POLICY_PACKAGES) {
          const npmVer = npmLatest[pkg]
          const line = nextPackages[pkg]
          if (compareSemver(npmVer, line.latest) > 0) {
            line.latest = npmVer
            changed = true
          }
          if (promoteRecommended && compareSemver(line.latest, line.recommended) > 0) {
            line.recommended = line.latest
            changed = true
          }
        }

        const proposedPolicy = validateSdkVersionPolicyOrdering({
          ...currentPolicy,
          updated_at: changed ? new Date().toISOString() : currentPolicy.updated_at,
          packages: nextPackages,
        })

        return okResult(
          APP_POLICY_SYNC_SPEC.id,
          {
            dry_run: true,
            env,
            changed,
            promote_recommended: promoteRecommended,
            npm_latest: npmLatest,
            proposed_policy: proposedPolicy,
            package_lines: unpackPolicyPackageLines(proposedPolicy),
          },
          { verdict: 'passed' },
        )
      }

      const resp = await requestDashboardSdkPolicyJson({
        env,
        baseUrl,
        token,
        method: 'POST',
        path: '/v1/control/sdk-policy/sync-npm',
        body: { promote_recommended: promoteRecommended, note },
      })
      const policy = extractPolicyFromPayload(resp)

      return okResult(
        APP_POLICY_SYNC_SPEC.id,
        {
          changed: Boolean(resp.changed),
          env,
          promote_recommended: promoteRecommended,
          npm_latest:
            resp.npm_latest && typeof resp.npm_latest === 'object' ? resp.npm_latest : {},
          policy,
          package_lines: unpackPolicyPackageLines(policy),
          ...(resp.history_id !== undefined ? { history_id: resp.history_id } : {}),
        },
        { verdict: 'passed' },
      )
    },
    { service: 'console', owner: 'builtin' },
  )
}
