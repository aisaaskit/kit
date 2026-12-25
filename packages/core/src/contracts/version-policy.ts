import { z } from 'zod'

export const PackageVersionLineSchema = z.object({
  latest: z.string().min(1),
  recommended: z.string().min(1),
  min_required: z.string().min(1),
  blocked_versions: z.array(z.string()).default([]),
})
export type PackageVersionLine = z.infer<typeof PackageVersionLineSchema>

export const SdkAdvisorySchema = z.object({
  id: z.string().min(1),
  severity: z.enum(['info', 'warn', 'critical']),
  affected_packages: z.array(z.string()).min(1),
  summary: z.string().min(1),
  upgrade_hint: z.string().optional(),
})
export type SdkAdvisory = z.infer<typeof SdkAdvisorySchema>

export const SdkVersionPolicySchema = z.object({
  schema_version: z.literal(1).default(1),
  cli_api: z.string().min(1),
  updated_at: z.string().min(1),
  packages: z.object({
    '@aisaaskit/cli': PackageVersionLineSchema,
    '@aisaaskit/core': PackageVersionLineSchema,
    '@aisaaskit/kit': PackageVersionLineSchema,
  }),
  advisories: z.array(SdkAdvisorySchema).default([]),
})
export type SdkVersionPolicy = z.infer<typeof SdkVersionPolicySchema>

export const DEFAULT_SDK_VERSION_POLICY: SdkVersionPolicy = {
  schema_version: 1,
  cli_api: '2.0.0',
  updated_at: '2026-12-25T16:02:00.000Z',
  packages: {
    '@aisaaskit/cli': {
      latest: '0.3.33',
      recommended: '0.3.33',
      min_required: '0.1.0',
      blocked_versions: [],
    },
    '@aisaaskit/core': {
      latest: '0.3.33',
      recommended: '0.3.33',
      min_required: '0.1.0',
      blocked_versions: [],
    },
    '@aisaaskit/kit': {
      latest: '0.3.33',
      recommended: '0.3.33',
      min_required: '0.1.0',
      blocked_versions: [],
    },
  },
  advisories: [],
}

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease?: string
}

export function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^[~^>=<\sv]+/, '')
  const match =
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
      cleaned,
    )
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4],
  }
}

function formatNormalizedSemver(p: ParsedSemver): string {
  return `${p.major}.${p.minor}.${p.patch}${p.prerelease ? `-${p.prerelease}` : ''}`
}

function comparePrerelease(a: string, b: string): number {
  const aParts = a.split('.')
  const bParts = b.split('.')
  const len = Math.min(aParts.length, bParts.length)
  for (let i = 0; i < len; i++) {
    const ai = aParts[i]
    const bi = bParts[i]
    if (ai === bi) continue
    const aNum = /^\d+$/.test(ai)
    const bNum = /^\d+$/.test(bi)
    if (aNum && bNum) {
      const diff = BigInt(ai) - BigInt(bi)
      return diff < 0n ? -1 : 1
    }
    if (aNum) return -1
    if (bNum) return 1
    return ai < bi ? -1 : 1
  }
  return aParts.length - bParts.length
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return a < b ? -1 : a > b ? 1 : 0
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  if (pa.prerelease && !pb.prerelease) return -1
  if (!pa.prerelease && pb.prerelease) return 1
  if (pa.prerelease && pb.prerelease) return comparePrerelease(pa.prerelease, pb.prerelease)
  return 0
}

const LOCAL_PROTOCOL_SPEC_PATTERN = /^(?:workspace|file|link):/i

const STRICT_SEMVER_PATTERN =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

function parseStrictSemver(raw: string): ParsedSemver | null {
  const match = STRICT_SEMVER_PATTERN.exec(raw.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4],
  }
}

interface SemverComparator {
  op: '=' | '>' | '>=' | '<' | '<='
  target: ParsedSemver
  targetNormalized: string
  /** When true on `<`, excludes prereleases of the upper-bound tuple (i.e. `<X.Y.Z-0`). */
  excludeUpperTuplePrerelease?: boolean
}

export interface ParsedSemverRange {
  sets: SemverComparator[][]
  minVersion: string
}

function compareTupleOnly(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

function evaluateComparator(ver: ParsedSemver, verNorm: string, comp: SemverComparator): boolean {
  if (comp.op === '<' && comp.excludeUpperTuplePrerelease && !comp.target.prerelease) {
    return compareTupleOnly(ver, comp.target) < 0
  }
  const cmp = compareSemver(verNorm, comp.targetNormalized)
  switch (comp.op) {
    case '=':
      return cmp === 0
    case '>':
      return cmp > 0
    case '>=':
      return cmp >= 0
    case '<':
      return cmp < 0
    case '<=':
      return cmp <= 0
  }
}

function evaluateComparatorSet(
  ver: ParsedSemver,
  verNorm: string,
  set: readonly SemverComparator[],
): boolean {
  for (const comp of set) {
    if (!evaluateComparator(ver, verNorm, comp)) return false
  }
  return true
}

function parseSingleComparatorToken(token: string): SemverComparator[] | null {
  if (token.startsWith('^')) {
    const base = parseStrictSemver(token.slice(1))
    if (!base) return null
    const upper: ParsedSemver =
      base.major > 0
        ? { major: base.major + 1, minor: 0, patch: 0 }
        : base.minor > 0
          ? { major: 0, minor: base.minor + 1, patch: 0 }
          : { major: 0, minor: 0, patch: base.patch + 1 }
    return [
      { op: '>=', target: base, targetNormalized: formatNormalizedSemver(base) },
      {
        op: '<',
        target: upper,
        targetNormalized: formatNormalizedSemver(upper),
        excludeUpperTuplePrerelease: true,
      },
    ]
  }

  if (token.startsWith('~')) {
    const base = parseStrictSemver(token.slice(1))
    if (!base) return null
    const upper: ParsedSemver = { major: base.major, minor: base.minor + 1, patch: 0 }
    return [
      { op: '>=', target: base, targetNormalized: formatNormalizedSemver(base) },
      {
        op: '<',
        target: upper,
        targetNormalized: formatNormalizedSemver(upper),
        excludeUpperTuplePrerelease: true,
      },
    ]
  }

  for (const op of ['>=', '<=', '>', '<', '='] as const) {
    if (token.startsWith(op)) {
      const base = parseStrictSemver(token.slice(op.length))
      if (!base) return null
      return [
        {
          op,
          target: base,
          targetNormalized: formatNormalizedSemver(base),
          excludeUpperTuplePrerelease: op === '<' && !base.prerelease,
        },
      ]
    }
  }

  const exact = parseStrictSemver(token)
  if (!exact) return null
  return [{ op: '=', target: exact, targetNormalized: formatNormalizedSemver(exact) }]
}

function computeSetFloorVersion(set: readonly SemverComparator[]): string | null {
  let candidate: ParsedSemver = { major: 0, minor: 0, patch: 0 }
  let candidateNorm = '0.0.0'

  for (const comp of set) {
    if (comp.op === '=' || comp.op === '>=') {
      if (compareSemver(comp.targetNormalized, candidateNorm) > 0) {
        candidate = comp.target
        candidateNorm = comp.targetNormalized
      }
    } else if (comp.op === '>') {
      const stepped: ParsedSemver = comp.target.prerelease
        ? { major: comp.target.major, minor: comp.target.minor, patch: comp.target.patch }
        : { major: comp.target.major, minor: comp.target.minor, patch: comp.target.patch + 1 }
      const steppedNorm = formatNormalizedSemver(stepped)
      if (compareSemver(steppedNorm, candidateNorm) > 0) {
        candidate = stepped
        candidateNorm = steppedNorm
      }
    }
  }

  if (!evaluateComparatorSet(candidate, candidateNorm, set)) {
    return null
  }
  return candidateNorm
}

export function parseSemverRange(rawRange: string): ParsedSemverRange | null {
  const trimmed = rawRange.trim()
  if (!trimmed) return null

  const branches = trimmed.split('||')
  const sets: SemverComparator[][] = []
  const floors: string[] = []

  for (const rawBranch of branches) {
    const normalizedBranch = rawBranch
      .trim()
      .replace(/(\S+)\s+-\s+(\S+)/g, '>=$1 <=$2')
      .replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
    if (!normalizedBranch) return null

    const tokens = normalizedBranch.split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return null

    const comps: SemverComparator[] = []
    for (const tok of tokens) {
      const parsedComps = parseSingleComparatorToken(tok)
      if (!parsedComps) return null
      comps.push(...parsedComps)
    }

    const floor = computeSetFloorVersion(comps)
    if (!floor) return null
    sets.push(comps)
    floors.push(floor)
  }

  if (sets.length === 0 || floors.length === 0) return null
  floors.sort(compareSemver)
  return {
    sets,
    minVersion: floors[0],
  }
}

export function satisfiesSemverRange(version: string, range: string): boolean {
  const parsedVer = parseStrictSemver(version) ?? parseSemver(version)
  if (!parsedVer) return false
  const verNorm = formatNormalizedSemver(parsedVer)
  const parsedRange = parseSemverRange(range)
  if (!parsedRange) return false
  return parsedRange.sets.some((set) => evaluateComparatorSet(parsedVer, verNorm, set))
}

function isVersionBlocked(blockedVersions: readonly string[], normalizedVersion: string): boolean {
  for (const entry of blockedVersions) {
    if (satisfiesSemverRange(normalizedVersion, entry)) return true
    const parsed = parseSemver(entry)
    const normalizedEntry = parsed ? formatNormalizedSemver(parsed) : entry.trim()
    if (normalizedEntry === normalizedVersion) return true
  }
  return false
}

function advisoryMatchesPackage(affectedSpec: string, pkgCheck: PackageVersionCheck): boolean {
  if (pkgCheck.status === 'not_installed') return false
  const trimmed = affectedSpec.trim()
  const versionSepIdx = trimmed.indexOf('@', 1)
  if (versionSepIdx === -1) {
    return trimmed === pkgCheck.package
  }
  const targetPkg = trimmed.slice(0, versionSepIdx)
  if (targetPkg !== pkgCheck.package) return false
  if (!pkgCheck.installed) return false

  const constraint = trimmed.slice(versionSepIdx + 1).trim()
  if (satisfiesSemverRange(pkgCheck.installed, constraint)) {
    return true
  }
  return constraint === pkgCheck.installed
}

export type VersionComplianceStatus = 'up_to_date' | 'warn_recommended' | 'blocked_min_required'

export interface PackageVersionCheck {
  package: '@aisaaskit/cli' | '@aisaaskit/core' | '@aisaaskit/kit'
  declared: string | null
  installed: string | null
  latest: string
  recommended: string
  min_required: string
  status: VersionComplianceStatus | 'not_installed'
  message: string
}

export interface SdkVersionComplianceReport {
  policy_updated_at: string
  status: VersionComplianceStatus
  passed: boolean
  packages: PackageVersionCheck[]
  warnings: string[]
  violations: string[]
  recommended_action: string | null
}

export function evaluateSdkVersionCompliance(input: {
  cliVersion: string
  coreDeclared?: string | null
  coreInstalled?: string | null
  kitDeclared?: string | null
  kitInstalled?: string | null
  lockCliVersion?: string | null
  lockSdkVersion?: string | null
  policy?: SdkVersionPolicy
}): SdkVersionComplianceReport {
  const policy = input.policy ?? DEFAULT_SDK_VERSION_POLICY
  const warnings: string[] = []
  const violations: string[] = []
  const packages: PackageVersionCheck[] = []

  const checkOne = (
    pkg: '@aisaaskit/cli' | '@aisaaskit/core' | '@aisaaskit/kit',
    declared: string | null,
    installed: string | null,
  ) => {
    const line = policy.packages[pkg]
    if (!installed && !declared) {
      packages.push({
        package: pkg,
        declared: null,
        installed: null,
        latest: line.latest,
        recommended: line.recommended,
        min_required: line.min_required,
        status: 'not_installed',
        message: `${pkg} is not declared in this project.`,
      })
      return
    }

    const rawSpec = installed ?? declared!
    const parsedExact = installed ? parseStrictSemver(installed) ?? parseSemver(installed) : null
    const parsedRange = !parsedExact ? parseSemverRange(rawSpec) : null
    const effective = parsedExact
      ? formatNormalizedSemver(parsedExact)
      : parsedRange
        ? parsedRange.minVersion
        : null

    if (!effective) {
      if (LOCAL_PROTOCOL_SPEC_PATTERN.test(rawSpec.trim())) {
        packages.push({
          package: pkg,
          declared,
          installed,
          latest: line.latest,
          recommended: line.recommended,
          min_required: line.min_required,
          status: 'up_to_date',
          message: `${pkg} uses local/workspace spec (${rawSpec}).`,
        })
        return
      }
      const msg = `${pkg} has unparseable version spec "${rawSpec}" (expected valid semver/range or workspace:/file:/link: protocol).`
      violations.push(msg)
      packages.push({
        package: pkg,
        declared,
        installed,
        latest: line.latest,
        recommended: line.recommended,
        min_required: line.min_required,
        status: 'blocked_min_required',
        message: msg,
      })
      return
    }

    if (isVersionBlocked(line.blocked_versions, effective)) {
      const msg = `${pkg}@${effective} is in blocked_versions (minimum required: ${line.min_required}).`
      violations.push(msg)
      packages.push({
        package: pkg,
        declared,
        installed: effective,
        latest: line.latest,
        recommended: line.recommended,
        min_required: line.min_required,
        status: 'blocked_min_required',
        message: msg,
      })
      return
    }

    if (compareSemver(effective, line.min_required) < 0) {
      const msg = `${pkg}@${effective} is below min_required ${line.min_required} (hard gate).`
      violations.push(msg)
      packages.push({
        package: pkg,
        declared,
        installed: effective,
        latest: line.latest,
        recommended: line.recommended,
        min_required: line.min_required,
        status: 'blocked_min_required',
        message: msg,
      })
      return
    }

    if (compareSemver(effective, line.recommended) < 0) {
      const msg = `${pkg}@${effective} is below recommended ${line.recommended} (latest: ${line.latest}).`
      warnings.push(msg)
      packages.push({
        package: pkg,
        declared,
        installed: effective,
        latest: line.latest,
        recommended: line.recommended,
        min_required: line.min_required,
        status: 'warn_recommended',
        message: msg,
      })
      return
    }

    packages.push({
      package: pkg,
      declared,
      installed: effective,
      latest: line.latest,
      recommended: line.recommended,
      min_required: line.min_required,
      status: 'up_to_date',
      message: `${pkg}@${effective} meets recommended (${line.recommended}) & min_required (${line.min_required}).`,
    })
  }

  checkOne('@aisaaskit/cli', input.cliVersion, input.cliVersion)
  checkOne('@aisaaskit/core', input.coreDeclared ?? null, input.coreInstalled ?? null)
  checkOne('@aisaaskit/kit', input.kitDeclared ?? null, input.kitInstalled ?? null)

  // Check @aisaaskit/core vs @aisaaskit/kit version skew
  const coreCheck = packages.find((p) => p.package === '@aisaaskit/core')
  const kitCheck = packages.find((p) => p.package === '@aisaaskit/kit')
  if (coreCheck?.installed && kitCheck?.installed) {
    const pc = parseSemver(coreCheck.installed)
    const pk = parseSemver(kitCheck.installed)
    const recCore = parseSemver(policy.packages['@aisaaskit/core'].recommended)
    const recKit = parseSemver(policy.packages['@aisaaskit/kit'].recommended)
    const matchesPolicyMinors =
      recCore !== null &&
      recKit !== null &&
      pc !== null &&
      pk !== null &&
      pc.minor === recCore.minor &&
      pk.minor === recKit.minor
    if (pc && pk) {
      if (pc.major !== pk.major) {
        violations.push(
          `SDK major version skew: @aisaaskit/core@${coreCheck.installed} vs @aisaaskit/kit@${kitCheck.installed}.`,
        )
      // Allow minor skew when installed minors match policy recommended minors,
      // or for published Kit 0.2.0 which depends on Core 0.1.0.
      } else if (
        pc.minor !== pk.minor &&
        !matchesPolicyMinors &&
        !(kitCheck.installed === '0.2.0' && coreCheck.installed === '0.1.0')
      ) {
        warnings.push(
          `SDK minor version skew: @aisaaskit/core@${coreCheck.installed} vs @aisaaskit/kit@${kitCheck.installed}.`,
        )
      }
    }
  }

  // Check aisaas.lock cli_version / sdk_version drift against policy (including blocked_versions)
  if (input.lockCliVersion) {
    const parsedLockCli =
      parseStrictSemver(input.lockCliVersion) ??
      parseSemver(input.lockCliVersion)
    const parsedLockCliRange = !parsedLockCli ? parseSemverRange(input.lockCliVersion) : null
    const normLockCli = parsedLockCli
      ? formatNormalizedSemver(parsedLockCli)
      : parsedLockCliRange?.minVersion ?? null
    if (normLockCli) {
      const cliLine = policy.packages['@aisaaskit/cli']
      if (isVersionBlocked(cliLine.blocked_versions, normLockCli)) {
        violations.push(
          `aisaas.lock cli_version (${normLockCli}) is in blocked_versions (minimum required: ${cliLine.min_required}).`,
        )
      } else if (compareSemver(normLockCli, cliLine.min_required) < 0) {
        violations.push(
          `aisaas.lock cli_version (${normLockCli}) is below min_required ${cliLine.min_required}.`,
        )
      } else if (compareSemver(normLockCli, cliLine.recommended) < 0) {
        warnings.push(
          `aisaas.lock cli_version (${normLockCli}) is behind recommended ${cliLine.recommended}.`,
        )
      }
    } else if (!LOCAL_PROTOCOL_SPEC_PATTERN.test(input.lockCliVersion.trim())) {
      violations.push(`aisaas.lock cli_version (${input.lockCliVersion}) is not a valid semver.`)
    }
  }

  if (input.lockSdkVersion) {
    const parsedLockSdk =
      parseStrictSemver(input.lockSdkVersion) ??
      parseSemver(input.lockSdkVersion)
    const parsedLockSdkRange = !parsedLockSdk ? parseSemverRange(input.lockSdkVersion) : null
    const normLockSdk = parsedLockSdk
      ? formatNormalizedSemver(parsedLockSdk)
      : parsedLockSdkRange?.minVersion ?? null
    if (normLockSdk) {
      for (const sdkPkg of ['@aisaaskit/core', '@aisaaskit/kit'] as const) {
        const sdkLine = policy.packages[sdkPkg]
        if (isVersionBlocked(sdkLine.blocked_versions, normLockSdk)) {
          violations.push(
            `aisaas.lock sdk_version (${normLockSdk}) is in blocked_versions for ${sdkPkg} (minimum required: ${sdkLine.min_required}).`,
          )
        } else if (compareSemver(normLockSdk, sdkLine.min_required) < 0) {
          violations.push(
            `aisaas.lock sdk_version (${normLockSdk}) is below min_required ${sdkLine.min_required} for ${sdkPkg}.`,
          )
        } else if (compareSemver(normLockSdk, sdkLine.recommended) < 0) {
          warnings.push(
            `aisaas.lock sdk_version (${normLockSdk}) is behind recommended ${sdkLine.recommended} for ${sdkPkg}.`,
          )
        }
      }
    } else if (!LOCAL_PROTOCOL_SPEC_PATTERN.test(input.lockSdkVersion.trim())) {
      violations.push(`aisaas.lock sdk_version (${input.lockSdkVersion}) is not a valid semver.`)
    }
  }

  // Evaluate policy advisories against active packages
  for (const advisory of policy.advisories ?? []) {
    const isAffected = advisory.affected_packages.some((affectedSpec) =>
      packages.some((pkgCheck) => advisoryMatchesPackage(affectedSpec, pkgCheck)),
    )
    if (!isAffected) continue
    const hint = advisory.upgrade_hint ? ` (${advisory.upgrade_hint})` : ''
    const msg = `Advisory ${advisory.id} [${advisory.severity}]: ${advisory.summary}${hint}`
    if (advisory.severity === 'critical') {
      violations.push(msg)
    } else {
      warnings.push(msg)
    }
  }

  const status: VersionComplianceStatus =
    violations.length > 0
      ? 'blocked_min_required'
      : warnings.length > 0
        ? 'warn_recommended'
        : 'up_to_date'

  return {
    policy_updated_at: policy.updated_at,
    status,
    passed: violations.length === 0,
    packages,
    warnings,
    violations,
    recommended_action:
      status === 'up_to_date'
        ? null
        : 'Run `aisaas project upgrade --apply` (and `aisaas update --apply` for CLI).',
  }
}
