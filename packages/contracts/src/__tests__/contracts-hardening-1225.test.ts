import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SDK_VERSION_POLICY,
  WorkOrderTypeSchema,
  evaluateSdkVersionCompliance,
  isSemverRangeStrictlyBelow,
  parseSemverRange,
  satisfiesSemverRange,
  type SdkVersionPolicy,
} from '../index.js'

describe('Batch 1: @aisaaskit/contracts orchestration hardening', () => {
  it('supports all 14 WorkOrderTypeSchema values including outreach and wiki_curate', () => {
    const expected = [
      'idea',
      'research',
      'competitor_research',
      'feedback',
      'feature',
      'bug',
      'sdk_bug',
      'incident',
      'ops',
      'seo',
      'growth',
      'outreach',
      'wiki_curate',
      'evolution',
    ]
    expect(WorkOrderTypeSchema.options).toHaveLength(14)
    for (const kind of expected) {
      expect(WorkOrderTypeSchema.parse(kind)).toBe(kind)
    }
  })
})

describe('Batch 1: version-policy compound semver ranges & kit lockSdkVersion validation', () => {
  it('evaluates compound semver ranges (>=0.3.0 <0.4.0, ^, ~, ||) and rejects unsatisfiable ranges', () => {
    expect(satisfiesSemverRange('0.3.0', '>=0.3.0 <0.4.0')).toBe(true)
    expect(satisfiesSemverRange('0.3.30', '>=0.3.0 <0.4.0')).toBe(true)
    expect(satisfiesSemverRange('0.4.0', '>=0.3.0 <0.4.0')).toBe(false)
    expect(satisfiesSemverRange('0.4.0-alpha.1', '>=0.3.0 <0.4.0')).toBe(false)
    expect(satisfiesSemverRange('0.3.9', '^0.3.2')).toBe(true)
    expect(satisfiesSemverRange('0.4.0', '^0.3.2')).toBe(false)
    expect(satisfiesSemverRange('0.0.3', '^0.0.3')).toBe(true)
    expect(satisfiesSemverRange('0.0.4', '^0.0.3')).toBe(false)
    expect(satisfiesSemverRange('1.2.9', '~1.2.3')).toBe(true)
    expect(satisfiesSemverRange('1.3.0', '~1.2.3')).toBe(false)
    expect(satisfiesSemverRange('0.4.2', '^0.2.0 || >=0.4.0 <0.5.0')).toBe(true)
    expect(parseSemverRange('>=0.4.0 <0.3.0')).toBeNull()

    const rec = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended
    const [major, minor] = rec.split('.').map(Number)
    const nextMinor = `${major}.${minor + 1}.0`
    const compoundOk = evaluateSdkVersionCompliance({
      cliVersion: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/cli'].recommended,
      coreDeclared: `>=${rec} <${nextMinor}`,
      kitDeclared: `~${rec}`,
      policy: DEFAULT_SDK_VERSION_POLICY,
    })
    expect(compoundOk.passed).toBe(true)
    expect(compoundOk.status).toBe('up_to_date')
  })

  it('validates @aisaaskit/kit alongside @aisaaskit/core in lockSdkVersion and supports compound advisory/blocked ranges', () => {
    const policy: SdkVersionPolicy = {
      ...DEFAULT_SDK_VERSION_POLICY,
      packages: {
        '@aisaaskit/cli': {
          latest: '0.3.30',
          recommended: '0.3.30',
          min_required: '0.1.0',
          blocked_versions: [],
        },
        '@aisaaskit/core': {
          latest: '0.3.30',
          recommended: '0.3.30',
          min_required: '0.1.0',
          blocked_versions: [],
        },
        '@aisaaskit/kit': {
          latest: '0.3.30',
          recommended: '0.3.30',
          min_required: '0.3.10',
          blocked_versions: ['>=0.3.12 <0.3.15'],
        },
      },
      advisories: [
        {
          id: 'ADV-KIT-RANGE',
          severity: 'critical',
          affected_packages: ['@aisaaskit/kit@>=0.3.20 <0.3.25'],
          summary: 'Kit range advisory',
        },
      ],
    }

    // lockSdkVersion violates @aisaaskit/kit blocked range even when @aisaaskit/core has no blocked_versions
    const kitLockBlocked = evaluateSdkVersionCompliance({
      cliVersion: '0.3.30',
      coreInstalled: '0.3.30',
      kitInstalled: '0.3.30',
      lockSdkVersion: '0.3.13',
      policy,
    })
    expect(kitLockBlocked.passed).toBe(false)
    expect(
      kitLockBlocked.violations.some(
        (v) => v.includes('lock sdk_version (0.3.13)') && v.includes('@aisaaskit/kit'),
      ),
    ).toBe(true)

    // lockSdkVersion below @aisaaskit/kit min_required (0.3.10) even when >= @aisaaskit/core min_required (0.1.0)
    const kitLockBelowMin = evaluateSdkVersionCompliance({
      cliVersion: '0.3.30',
      coreInstalled: '0.3.30',
      kitInstalled: '0.3.30',
      lockSdkVersion: '0.2.5',
      policy,
    })
    expect(kitLockBelowMin.passed).toBe(false)
    expect(
      kitLockBelowMin.violations.some(
        (v) => v.includes('lock sdk_version (0.2.5)') && v.includes('@aisaaskit/kit'),
      ),
    ).toBe(true)

    // Compound range advisory matches kit@0.3.22
    const kitAdv = evaluateSdkVersionCompliance({
      cliVersion: '0.3.30',
      coreInstalled: '0.3.30',
      kitInstalled: '0.3.22',
      policy,
    })
    expect(kitAdv.passed).toBe(false)
    expect(kitAdv.violations.some((v) => v.includes('ADV-KIT-RANGE'))).toBe(true)
  })

  it('v0.4.1 P0-4: warns (non-blocking) when aisaas.lock cli_version is below min_required while still blocking outdated running cliVersion, and uses aisaaskit in recommended_action', () => {
    const policy: SdkVersionPolicy = {
      ...DEFAULT_SDK_VERSION_POLICY,
      packages: {
        '@aisaaskit/cli': {
          latest: '0.4.0',
          recommended: '0.4.0',
          min_required: '0.4.0',
          blocked_versions: [],
        },
        '@aisaaskit/core': {
          latest: '0.4.0',
          recommended: '0.4.0',
          min_required: '0.1.0',
          blocked_versions: [],
        },
        '@aisaaskit/kit': {
          latest: '0.4.0',
          recommended: '0.4.0',
          min_required: '0.1.0',
          blocked_versions: [],
        },
      },
    }

    // Running CLI is compliant (0.4.0), only historical aisaas.lock cli_version is older (0.3.20) -> warning only!
    const staleLockCli = evaluateSdkVersionCompliance({
      cliVersion: '0.4.0',
      coreInstalled: '0.4.0',
      kitInstalled: '0.4.0',
      lockCliVersion: '0.3.20',
      lockSdkVersion: '0.4.0',
      policy,
    })
    expect(staleLockCli.passed).toBe(true)
    expect(staleLockCli.status).toBe('warn_recommended')
    expect(staleLockCli.violations).toHaveLength(0)
    expect(
      staleLockCli.warnings.some(
        (w) => w.includes('aisaas.lock cli_version (0.3.20)') && w.includes('below min_required 0.4.0'),
      ),
    ).toBe(true)
    expect(staleLockCli.recommended_action).toBe(
      'Run `aisaaskit project upgrade --apply` (and `aisaaskit update --apply` for CLI).',
    )

    // Actual running CLI is below min_required -> MUST remain hard blocked_min_required violation!
    const oldRunningCli = evaluateSdkVersionCompliance({
      cliVersion: '0.3.20',
      coreInstalled: '0.4.0',
      kitInstalled: '0.4.0',
      lockCliVersion: '0.3.20',
      lockSdkVersion: '0.4.0',
      policy,
    })
    expect(oldRunningCli.passed).toBe(false)
    expect(oldRunningCli.status).toBe('blocked_min_required')
    expect(
      oldRunningCli.violations.some((v) => v.includes('@aisaaskit/cli@0.3.20') && v.includes('below min_required')),
    ).toBe(true)
    expect(oldRunningCli.recommended_action).toContain('aisaaskit project upgrade --apply')
    expect(oldRunningCli.recommended_action).toContain('aisaaskit update --apply')
    expect(oldRunningCli.recommended_action).not.toContain('`aisaas ')
  })

  it('v0.4.2: downgrades lockCliVersion hitting blocked_versions to warning while keeping hard block for live cliVersion, and evaluates x-ranges & strictly-below bounds', () => {
    const policy: SdkVersionPolicy = {
      ...DEFAULT_SDK_VERSION_POLICY,
      packages: {
        '@aisaaskit/cli': {
          latest: '0.4.1',
          recommended: '0.4.1',
          min_required: '0.1.0',
          blocked_versions: ['0.3.20'],
        },
        '@aisaaskit/core': {
          latest: '0.4.1',
          recommended: '0.4.1',
          min_required: '0.1.0',
          blocked_versions: [],
        },
        '@aisaaskit/kit': {
          latest: '0.4.1',
          recommended: '0.4.1',
          min_required: '0.1.0',
          blocked_versions: [],
        },
      },
    }

    // Historical lockCliVersion in blocked_versions with compliant live CLI -> non-blocking warning
    const blockedLockCliOnly = evaluateSdkVersionCompliance({
      cliVersion: '0.4.1',
      coreInstalled: '0.4.1',
      kitInstalled: '0.4.1',
      lockCliVersion: '0.3.20',
      lockSdkVersion: '0.4.1',
      policy,
    })
    expect(blockedLockCliOnly.passed).toBe(true)
    expect(blockedLockCliOnly.status).toBe('warn_recommended')
    expect(blockedLockCliOnly.violations).toHaveLength(0)
    expect(
      blockedLockCliOnly.warnings.some(
        (w) => w.includes('aisaas.lock cli_version (0.3.20)') && w.includes('blocked_versions'),
      ),
    ).toBe(true)

    // Live running cliVersion in blocked_versions -> MUST stay hard blocked_min_required
    const blockedLiveCli = evaluateSdkVersionCompliance({
      cliVersion: '0.3.20',
      coreInstalled: '0.4.1',
      kitInstalled: '0.4.1',
      lockCliVersion: '0.3.20',
      lockSdkVersion: '0.4.1',
      policy,
    })
    expect(blockedLiveCli.passed).toBe(false)
    expect(blockedLiveCli.status).toBe('blocked_min_required')
    expect(
      blockedLiveCli.violations.some(
        (v) => v.includes('@aisaaskit/cli@0.3.20') && v.includes('blocked_versions'),
      ),
    ).toBe(true)

    // X-range & strictly-below boundary checks for pre-v0.4.0 vs v0.4.0+ specs
    expect(satisfiesSemverRange('0.3.44', '0.3.x')).toBe(true)
    expect(satisfiesSemverRange('0.4.0', '0.3.x')).toBe(false)
    expect(satisfiesSemverRange('0.4.0-rc.1', '0.3.x')).toBe(false)

    expect(isSemverRangeStrictlyBelow('>=0.3.0 <0.4.0', '0.4.0-0')).toBe(true)
    expect(isSemverRangeStrictlyBelow('^0.3.44 || ^0.3.45', '0.4.0-0')).toBe(true)
    expect(isSemverRangeStrictlyBelow('0.3.x', '0.4.0-0')).toBe(true)
    expect(isSemverRangeStrictlyBelow('~0.3.44', '0.4.0-0')).toBe(true)
    expect(isSemverRangeStrictlyBelow('0.4.0-rc.1', '0.4.0-0')).toBe(false)
    expect(isSemverRangeStrictlyBelow('^0.4.0-rc.1', '0.4.0-0')).toBe(false)
    expect(isSemverRangeStrictlyBelow('^0.3.44 || ^0.4.1', '0.4.0-0')).toBe(false)
    expect(isSemverRangeStrictlyBelow('^0.4.0', '0.4.0-0')).toBe(false)
    expect(isSemverRangeStrictlyBelow('workspace:*', '0.4.0-0')).toBe(false)
  })

  it('v0.6.2: governs all 7 SDK packages, blocks mid-range blocked_versions, rejects malformed semver prefixes, and validates monotonic policy lines', async () => {
    const {
      AutonomyPolicySchema,
      PackageVersionLineSchema,
      PluginManifestSchema,
      SDK_GOVERNED_PACKAGES,
      parseSemver,
      validatePackageVersionLineOrdering,
    } = await import('../index.js')

    expect(SDK_GOVERNED_PACKAGES).toHaveLength(7)
    expect(parseSemver('>>>===vvv0.6.0')).toBeNull()
    expect(parseSemver('^0.6.1')).toEqual({ major: 0, minor: 6, patch: 1, prerelease: undefined })

    // Semver validation in PackageVersionLineSchema + monotonic ordering helper
    expect(
      validatePackageVersionLineOrdering({
        latest: '0.5.0',
        recommended: '0.6.0',
        min_required: '0.1.0',
      }).ok,
    ).toBe(false)
    expect(
      PackageVersionLineSchema.safeParse({
        latest: 'not-a-semver',
        recommended: '0.6.0',
        min_required: '0.1.0',
      }).success,
    ).toBe(false)

    // AutonomyPolicySchema defaults auto_release_allowlist when omitted
    expect(AutonomyPolicySchema.parse({}).auto_release_allowlist.enabled).toBe(false)

    // PluginManifestSchema blocks encoded traversal & control chars
    expect(
      PluginManifestSchema.safeParse({
        plugin_id: 'bad',
        version: '0.6.1',
        service: 'game',
        cli_api: '^2.0.0',
        commands: '%2e%2e/evil.json',
        entry: './dist/index.js',
      }).success,
    ).toBe(false)

    // Advisory + mid-range blocked_versions on optional SDK packages (@aisaaskit/agent & @aisaaskit/extractors)
    const policy: SdkVersionPolicy = {
      ...DEFAULT_SDK_VERSION_POLICY,
      packages: {
        ...DEFAULT_SDK_VERSION_POLICY.packages,
        '@aisaaskit/extractors': {
          latest: '0.6.1',
          recommended: '0.6.1',
          min_required: '0.4.0',
          blocked_versions: ['0.5.2'],
        },
      },
      advisories: [
        {
          id: 'ADV-AGENT-TAINT',
          severity: 'critical',
          affected_packages: ['@aisaaskit/agent@<0.6.2'],
          summary: 'Agent untrusted path taint bypass',
        },
      ],
    }

    const rep = evaluateSdkVersionCompliance({
      cliVersion: '0.6.1',
      coreInstalled: '0.6.1',
      kitInstalled: '0.6.1',
      agentInstalled: '0.6.0',
      extractorsDeclared: '^0.5.0',
      policy,
    })
    expect(rep.passed).toBe(false)
    expect(rep.violations.some((v) => v.includes('ADV-AGENT-TAINT'))).toBe(true)
    expect(rep.violations.some((v) => v.includes('@aisaaskit/extractors@0.5.2 is in blocked_versions'))).toBe(true)
  })
})
