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
import { formatPlanOrCreditGateError } from '../../../core/console-client.js'
import { CliExecutionError, okResult } from '../../../core/envelope.js'
import { getGitHeadSha } from '../../../core/git.js'
import { stripJsCommentsPreservingLines } from '../../../core/js-lexer.js'
import { resolveConfigDir } from '../../../core/paths.js'
import { resolveWranglerConfigPath } from '../../../core/project-paths.js'
import type { CommandContext, CommandRegistry } from '../../../core/registry.js'
import { parseJsonc, parseYaml, stringifyYaml } from '../../../core/yaml.js'

export const LEGACY_SDK_PACKAGE_ALIASES: Record<GovernedSdkPackageName, string> = {
  '@aisaaskit/core': '@aisaas/core',
  '@aisaaskit/kit': '@aisaas/kit',
  '@aisaaskit/cli': '@aisaas/cli',
  '@aisaaskit/contracts': '@aisaas/contracts',
  '@aisaaskit/agent': '@aisaas/agent',
  '@aisaaskit/extractors': '@aisaas/extractors',
  '@aisaaskit/game-sdk': '@aisaas/game-sdk',
}

export function normalizeRawPolicyAliases(raw: unknown): unknown {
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
  const nextPackages: SdkVersionPolicy['packages'] = { ...base.packages }
  for (const pkg of SDK_GOVERNED_PACKAGES) {
    const line = base.packages[pkg]
    if (!line) continue
    nextPackages[pkg] = {
      ...line,
      latest: floorVersion(line.latest),
      recommended: floorVersion(line.recommended),
    }
  }
  return {
    ...base,
    packages: nextPackages,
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
    'user-agent': `aisaaskit-cli/${CLI_VERSION}`,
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

  const declaredByPkg: Record<GovernedSdkPackageName, string | null> = {
    '@aisaaskit/cli': null,
    '@aisaaskit/core': null,
    '@aisaaskit/kit': null,
    '@aisaaskit/contracts': null,
    '@aisaaskit/agent': null,
    '@aisaaskit/extractors': null,
    '@aisaaskit/game-sdk': null,
  }
  const pkgJsonPath = resolve(projectDir, 'package.json')
  if (existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      const allDeps = { ...(pkg.devDependencies ?? {}), ...(pkg.dependencies ?? {}) }
      for (const governedPkg of SDK_GOVERNED_PACKAGES) {
        declaredByPkg[governedPkg] =
          allDeps[governedPkg] ?? allDeps[LEGACY_SDK_PACKAGE_ALIASES[governedPkg]] ?? null
      }
    } catch {
      // ignore malformed package.json
    }
  }

  const readInstalledWithLegacy = (governedPkg: GovernedSdkPackageName): string | null =>
    readInstalledPkgVersion(projectDir, governedPkg) ??
    readInstalledPkgVersion(projectDir, LEGACY_SDK_PACKAGE_ALIASES[governedPkg])

  const cliInstalled = readInstalledWithLegacy('@aisaaskit/cli')
  const coreInstalled = readInstalledWithLegacy('@aisaaskit/core')
  const kitInstalled = readInstalledWithLegacy('@aisaaskit/kit')
  const contractsInstalled = readInstalledWithLegacy('@aisaaskit/contracts')
  const agentInstalled = readInstalledWithLegacy('@aisaaskit/agent')
  const extractorsInstalled = readInstalledWithLegacy('@aisaaskit/extractors')
  const gameSdkInstalled = readInstalledWithLegacy('@aisaaskit/game-sdk')
  void declaredByPkg['@aisaaskit/cli']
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
    coreDeclared: declaredByPkg['@aisaaskit/core'],
    coreInstalled,
    kitDeclared: declaredByPkg['@aisaaskit/kit'],
    kitInstalled,
    contractsDeclared: declaredByPkg['@aisaaskit/contracts'],
    contractsInstalled,
    agentDeclared: declaredByPkg['@aisaaskit/agent'],
    agentInstalled,
    extractorsDeclared: declaredByPkg['@aisaaskit/extractors'],
    extractorsInstalled,
    gameSdkDeclared: declaredByPkg['@aisaaskit/game-sdk'],
    gameSdkInstalled,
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

