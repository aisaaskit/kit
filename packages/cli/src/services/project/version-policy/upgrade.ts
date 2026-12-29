import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { compareSemver, EXIT_CODES, parseSemver, type SdkVersionComplianceReport } from '@aisaaskit/contracts'
import { CLI_API_VERSION, CLI_VERSION, resolveTemplatesDir } from '../../../core/constants.js'
import { CliExecutionError } from '../../../core/envelope.js'
import { parseYaml, stringifyYaml } from '../../../core/yaml.js'
import {
  inspectProjectSdkVersions,
  LEGACY_SDK_PACKAGE_ALIASES,
  loadEffectiveSdkVersionPolicy,
} from './policy-core.js'
import {
  applyPlannedEditsToSource,
  isPreV040SemverSpec,
  scanV040BreakingImportsInternal,
  WORKSPACE_UPGRADE_CORE_PACKAGES,
  WORKSPACE_UPGRADE_OPTIONAL_PACKAGES,
  type V040BreakingImportMatch,
  type V040MigratedPackageName,
} from './codemod-v040.js'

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
  breaking_migration?: {
    affected_files: string[]
    rewrites: V040BreakingImportMatch[]
    packages_to_add: V040MigratedPackageName[]
    migrate_command: string
  }
  migration_applied?: {
    applied: boolean
    files_rewritten: string[]
    rewrites_count: number
    rewrites: V040BreakingImportMatch[]
    packages_added: Array<{ package: V040MigratedPackageName; version: string }>
  }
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
  opts: {
    targetVersion?: string
    policyPath?: string
    apply: boolean
    dryRun: boolean
    migrate?: boolean
  },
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
  const workspaceTargetVersion =
    explicitTarget ??
    (compareSemver(targetVersions['@aisaaskit/kit'], targetVersions['@aisaaskit/core']) >= 0
      ? targetVersions['@aisaaskit/kit']
      : targetVersions['@aisaaskit/core'])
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

  const computePackageChange = (
    pkgName: string,
    pkgTargetVersion: string,
    current: string | null,
    hasCanonical: boolean,
  ): AppUpgradePlan['package_changes'][number] => {
    const pkgTargetSpec = `^${pkgTargetVersion.replace(/^[\^~v]+/, '')}`
    if (!current) {
      return { package: pkgName, from: null, to: pkgTargetSpec, action: 'add' }
    }
    if (
      current.startsWith('workspace:') ||
      current.startsWith('file:') ||
      current.startsWith('link:')
    ) {
      return {
        package: pkgName,
        from: current,
        to: current,
        action: hasCanonical ? 'preserve_local_spec' : 'update',
      }
    }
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
      return {
        package: pkgName,
        from: current,
        to: current,
        action: hasCanonical ? 'unchanged' : 'update',
      }
    }
    if (hasCanonical && isSameVersion) {
      return { package: pkgName, from: current, to: current, action: 'unchanged' }
    }
    return { package: pkgName, from: current, to: pkgTargetSpec, action: 'update' }
  }

  const pickEffectiveCurrentSpec = (candidates: Array<string | undefined>): string | null => {
    const present = candidates.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    if (present.length === 0) return null
    const nonLocal = present.filter((v) => !/^(?:workspace|file|link):/i.test(v.trim()))
    if (nonLocal.length === 0) return present[0]!
    const parsedNonLocal = nonLocal
      .map((spec) => ({ spec, parsed: parseSemver(spec) }))
      .filter((x) => x.parsed !== null)
    if (parsedNonLocal.length > 0) {
      parsedNonLocal.sort((a, b) => compareSemver(a.spec, b.spec))
      return parsedNonLocal[0]!.spec
    }
    return nonLocal[0]!
  }

  const packageChanges: AppUpgradePlan['package_changes'] = []
  for (const pkgName of WORKSPACE_UPGRADE_CORE_PACKAGES) {
    const pkgTargetVersion = targetVersions[pkgName]
    const legacyName = LEGACY_SDK_PACKAGE_ALIASES[pkgName]
    const hasLegacyAlias = Boolean(deps[legacyName] || devDeps[legacyName])
    const hasCanonical = Boolean(deps[pkgName] ?? devDeps[pkgName]) && !hasLegacyAlias
    const current = pickEffectiveCurrentSpec([
      deps[pkgName],
      devDeps[pkgName],
      deps[legacyName],
      devDeps[legacyName],
    ])
    packageChanges.push(computePackageChange(pkgName, pkgTargetVersion, current, hasCanonical))
  }

  for (const pkgName of WORKSPACE_UPGRADE_OPTIONAL_PACKAGES) {
    const legacyName = LEGACY_SDK_PACKAGE_ALIASES[pkgName]
    const hasLegacyAlias = Boolean(deps[legacyName] || devDeps[legacyName])
    const current = pickEffectiveCurrentSpec([
      deps[pkgName],
      devDeps[pkgName],
      deps[legacyName],
      devDeps[legacyName],
    ])
    if (!current) continue
    const pkgTargetVersion =
      explicitTarget ?? policy.packages[pkgName]?.recommended ?? workspaceTargetVersion
    packageChanges.push(computePackageChange(pkgName, pkgTargetVersion, current, !hasLegacyAlias))
  }

  // Always detect breaking v0.3 -> >=v0.4 subpath/root-barrel imports whenever targeting v0.4.0+
  // (including prereleases like 0.4.0-rc.1 and repos that already bumped package.json partially).
  const targetIsV040Plus =
    parseSemver(workspaceTargetVersion) !== null &&
    compareSemver(workspaceTargetVersion, '0.4.0-0') >= 0

  const shouldWrite = opts.apply && !opts.dryRun
  const shouldMigrate = Boolean(opts.migrate)
  const checkBreakingMigration = targetIsV040Plus
  const scannedMigration = checkBreakingMigration
    ? scanV040BreakingImportsInternal(projectDir)
    : null
  const breakingScan = scannedMigration?.result ?? null

  if (breakingScan?.has_breaking_imports) {
    if (shouldWrite && !shouldMigrate) {
      throw new CliExecutionError({
        code: 'SDK_BREAKING_MIGRATION_REQUIRED',
        category: 'gate',
        reason: `Upgrading to v${workspaceTargetVersion} requires migrating ${breakingScan.rewrites.length} removed v0.3 subpath import(s) across ${breakingScan.affected_files.length} file(s). Refusing to modify package.json or aisaas.lock without --migrate.`,
        exitCode: EXIT_CODES.GATE_FAILED,
        hint: 'Re-run with `aisaaskit project upgrade --apply --migrate --json` to automatically add new v0.4 packages and rewrite removed v0.3 subpath imports.',
        data: {
          dir: projectDir,
          target_version: targetVersion,
          target_versions: targetVersions,
          applied: false,
          affected_files: breakingScan.affected_files,
          rewrites: breakingScan.rewrites,
          packages_to_add: breakingScan.packages_to_add,
          breaking_migration: {
            affected_files: breakingScan.affected_files,
            rewrites: breakingScan.rewrites,
            packages_to_add: breakingScan.packages_to_add,
            migrate_command: 'aisaaskit project upgrade --apply --migrate --json',
          },
        },
      })
    }

    if (shouldMigrate) {
      const migrateTargetSpec = `^${workspaceTargetVersion.replace(/^[\^~v]+/, '')}`
      for (const pkgName of breakingScan.packages_to_add) {
        if (!packageChanges.some((c) => c.package === pkgName)) {
          packageChanges.push({
            package: pkgName,
            from: null,
            to: migrateTargetSpec,
            action: 'add',
          })
        }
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

  let migrationApplied: AppUpgradePlan['migration_applied'] | undefined
  if (shouldWrite) {
    if (shouldMigrate && scannedMigration && breakingScan?.has_breaking_imports) {
      const filesRewritten: string[] = []
      for (const fileEntry of scannedMigration.fileEdits) {
        const nextSource = applyPlannedEditsToSource(fileEntry.source, fileEntry.edits)
        if (nextSource !== fileEntry.source) {
          writeFileSync(fileEntry.absPath, nextSource, 'utf8')
          filesRewritten.push(fileEntry.relPath)
        }
      }
      const migrateTargetSpec = `^${workspaceTargetVersion.replace(/^[\^~v]+/, '')}`
      migrationApplied = {
        applied: true,
        files_rewritten: filesRewritten,
        rewrites_count: breakingScan.rewrites.length,
        rewrites: breakingScan.rewrites,
        packages_added: breakingScan.packages_to_add.map((pkg) => ({
          package: pkg,
          version: migrateTargetSpec,
        })),
      }
    }

    if (hasPkgJson) {
      const nextDeps: Record<string, string> = { ...deps }
      const nextDevDeps: Record<string, string> = { ...devDeps }
      const shouldUpdateSectionSpec = (
        existing: string | undefined,
        targetSpec: string,
        hadLegacy: boolean,
      ): boolean => {
        if (!existing) return hadLegacy
        if (/^(?:workspace|file|link):/i.test(existing.trim())) return false
        const cur = parseSemver(existing)
        const tgt = parseSemver(targetSpec)
        if (cur && tgt && compareSemver(existing, targetSpec) > 0) return false
        return true
      }

      for (const ch of packageChanges) {
        if (ch.action === 'add' || ch.action === 'update') {
          const legacyName =
            LEGACY_SDK_PACKAGE_ALIASES[ch.package as keyof typeof LEGACY_SDK_PACKAGE_ALIASES]
          const hadLegacyInDeps = Boolean(legacyName && deps[legacyName])
          const hadLegacyInDevDeps = Boolean(legacyName && devDeps[legacyName])
          const hadInDeps = Boolean(deps[ch.package]) || hadLegacyInDeps
          const hadInDevDeps = Boolean(devDeps[ch.package]) || hadLegacyInDevDeps
          if (legacyName) {
            delete nextDeps[legacyName]
            delete nextDevDeps[legacyName]
          }
          if (hadInDeps && hadInDevDeps) {
            if (shouldUpdateSectionSpec(deps[ch.package], ch.to, hadLegacyInDeps)) {
              nextDeps[ch.package] = ch.to
            }
            if (shouldUpdateSectionSpec(devDeps[ch.package], ch.to, hadLegacyInDevDeps)) {
              nextDevDeps[ch.package] = ch.to
            }
          } else if (hadInDevDeps && !hadInDeps) {
            nextDevDeps[ch.package] = ch.to
          } else {
            nextDeps[ch.package] = ch.to
          }
        }
      }
      pkgObj.dependencies = nextDeps
      if (Object.keys(nextDevDeps).length > 0) pkgObj.devDependencies = nextDevDeps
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

  const breakingMigrationPreview =
    !shouldWrite && breakingScan?.has_breaking_imports
      ? {
          affected_files: breakingScan.affected_files,
          rewrites: breakingScan.rewrites,
          packages_to_add: breakingScan.packages_to_add,
          migrate_command: 'aisaaskit project upgrade --apply --migrate --json',
        }
      : undefined

  return {
    dir: projectDir,
    target_version: targetVersion,
    target_versions: targetVersions,
    policy_source: source,
    dry_run: opts.dryRun,
    applied: shouldWrite,
    package_changes: packageChanges,
    ...(breakingMigrationPreview ? { breaking_migration: breakingMigrationPreview } : {}),
    ...(migrationApplied ? { migration_applied: migrationApplied } : {}),
    missing_template_migrations: missingMigrations,
    lock_changes: {
      cli_version: { from: beforeInspect.lock_cli_version, to: CLI_VERSION },
      sdk_version: { from: beforeInspect.lock_sdk_version, to: nextLockSdkVersion },
    },
    before: beforeInspect.report,
    after: afterInspect.report,
  }
}

