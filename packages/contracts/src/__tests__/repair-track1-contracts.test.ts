import { describe, expect, it } from 'vitest'
import { AisaasError } from '@aisaaskit/core'
import {
  ALWAYS_REQUIRE_HUMAN,
  AutonomyPolicySchema,
  CliErrorSchema,
  DEFAULT_SDK_VERSION_POLICY,
  LoopLogEntrySchema,
  PluginManifestSchema,
  UsageCostRecordSchema,
  compareSemver,
  controlApiPath,
  evaluateSdkVersionCompliance,
  parseSemver,
  projectApiPath,
  type SdkVersionPolicy,
} from '../index.js'

describe('Repair Track 1: dashboard-api.ts path validation', () => {
  it('rejects invalid projectId, invalid env, traversal, encoded traversal, fragments, and leading //', () => {
    expect(() => projectApiPath('', 'sandbox', '/events')).toThrow(AisaasError)
    expect(() => projectApiPath('.', 'sandbox', '/events')).toThrow(AisaasError)
    expect(() => projectApiPath('..', 'sandbox', '/events')).toThrow(AisaasError)
    expect(() => projectApiPath('a/b', 'sandbox', '/events')).toThrow(AisaasError)
    expect(() => projectApiPath('demo', 'staging' as 'sandbox', '/events')).toThrow(AisaasError)

    const badRelPaths = [
      '',
      '../secret',
      '/events/../secret',
      '/events/..',
      '/events/%2e%2e/secret',
      '/events/%2E%2E/secret',
      '/events/%2fsecret',
      '/events/%2Fsecret',
      '/events#frag',
      '/events?foo=1#frag',
      '//evil.com/path',
      '?only=query',
      '/?only=query',
      '/events\\secret',
      '/events\r\nX-Injected: 1',
    ]

    for (const bad of badRelPaths) {
      expect(() => projectApiPath('demo', 'sandbox', bad), `projectApiPath(${bad})`).toThrow(
        AisaasError,
      )
      expect(() => controlApiPath(bad), `controlApiPath(${bad})`).toThrow(AisaasError)
    }

    // Valid paths including query strings used by CLI services remain supported
    expect(projectApiPath('demo', 'production', '/revenue?days=7')).toBe(
      '/v1/projects/demo/environments/production/revenue?days=7',
    )
    expect(controlApiPath('/tickets?status=open')).toBe('/v1/control/tickets?status=open')
  })
})

describe('Repair Track 1: version-policy.ts semver, blocked lock versions, advisories, protocols', () => {
  it('anchors parseSemver with optional build metadata and compares SemVer 2.0.0 prereleases', () => {
    expect(parseSemver('1.2.3+build.42')).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: undefined,
    })
    expect(parseSemver('1.2.3-beta.2+sha.abc')).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: 'beta.2',
    })
    expect(parseSemver('1.2.3foo')).toBeNull()
    expect(parseSemver('1.2.3.4')).toBeNull()
    expect(parseSemver('1.2.3-alpha..1')).toBeNull()

    // SemVer 2.0.0 Section 11 precedence chain
    const ordered = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
    ]
    for (let i = 0; i < ordered.length - 1; i++) {
      expect(compareSemver(ordered[i], ordered[i + 1])).toBeLessThan(0)
      expect(compareSemver(ordered[i + 1], ordered[i])).toBeGreaterThan(0)
    }
    expect(compareSemver('1.0.0+meta1', '1.0.0+meta2')).toBe(0)
  })

  it('normalizes effective versions for blocked_versions (including lock versions), evaluates advisories, and restricts exemptions to local protocols', () => {
    const policy: SdkVersionPolicy = {
      ...DEFAULT_SDK_VERSION_POLICY,
      packages: {
        '@aisaaskit/cli': {
          latest: '0.3.7',
          recommended: '0.3.7',
          min_required: '0.1.0',
          blocked_versions: ['0.2.5'],
        },
        '@aisaaskit/core': {
          latest: '0.3.7',
          recommended: '0.3.7',
          min_required: '0.1.0',
          blocked_versions: ['0.2.4'],
        },
        '@aisaaskit/kit': {
          latest: '0.3.7',
          recommended: '0.3.7',
          min_required: '0.1.0',
          blocked_versions: ['0.2.4'],
        },
      },
      advisories: [
        {
          id: 'ADV-WARN',
          severity: 'warn',
          affected_packages: ['@aisaaskit/core@<0.3.7'],
          summary: 'Upgrade core to 0.3.7 for fixes',
          upgrade_hint: 'Run aisaas project upgrade',
        },
        {
          id: 'ADV-CRIT',
          severity: 'critical',
          affected_packages: ['@aisaaskit/kit@0.3.0'],
          summary: 'Critical issue in kit 0.3.0',
        },
      ],
    }

    // Blocked version with prefix & build metadata normalized properly
    const blockedPrefixed = evaluateSdkVersionCompliance({
      cliVersion: '0.3.7',
      coreDeclared: '^0.2.4+build.9',
      kitDeclared: '0.3.7',
      policy,
    })
    expect(blockedPrefixed.passed).toBe(false)
    expect(blockedPrefixed.violations.some((v) => v.includes('@aisaaskit/core@0.2.4'))).toBe(true)

    // Blocked versions: lockCliVersion downgrades to warning (historical scaffold); lockSdkVersion remains a violation
    const blockedLock = evaluateSdkVersionCompliance({
      cliVersion: '0.3.7',
      coreInstalled: '0.3.7',
      kitInstalled: '0.3.7',
      lockCliVersion: 'v0.2.5+meta',
      lockSdkVersion: '0.2.4',
      policy,
    })
    expect(blockedLock.passed).toBe(false)
    expect(blockedLock.warnings.some((w) => w.includes('lock cli_version (0.2.5)'))).toBe(true)
    expect(blockedLock.violations.some((v) => v.includes('lock cli_version (0.2.5)'))).toBe(false)
    expect(blockedLock.violations.some((v) => v.includes('lock sdk_version (0.2.4)'))).toBe(true)

    // Advisories evaluated into warnings / violations
    const withWarnAdv = evaluateSdkVersionCompliance({
      cliVersion: '0.3.7',
      coreInstalled: '0.3.6',
      kitInstalled: '0.3.6',
      policy,
    })
    expect(withWarnAdv.passed).toBe(true)
    expect(withWarnAdv.warnings.some((w) => w.includes('ADV-WARN'))).toBe(true)
    expect(withWarnAdv.violations).toHaveLength(0)

    const withCritAdv = evaluateSdkVersionCompliance({
      cliVersion: '0.3.7',
      coreInstalled: '0.3.7',
      kitInstalled: '0.3.0',
      policy,
    })
    expect(withCritAdv.passed).toBe(false)
    expect(withCritAdv.violations.some((v) => v.includes('ADV-CRIT'))).toBe(true)

    // Only workspace:/file:/link: protocols are exempted; arbitrary strings fail
    const latestCli = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/cli'].latest
    const localExempt = evaluateSdkVersionCompliance({
      cliVersion: latestCli,
      coreDeclared: 'workspace:*',
      kitDeclared: 'file:../kit',
      policy: DEFAULT_SDK_VERSION_POLICY,
    })
    expect(localExempt.passed).toBe(true)
    expect(localExempt.status).toBe('up_to_date')

    const linkExempt = evaluateSdkVersionCompliance({
      cliVersion: latestCli,
      coreDeclared: 'link:../core',
      policy: DEFAULT_SDK_VERSION_POLICY,
    })
    expect(linkExempt.passed).toBe(true)

    const garbageSpec = evaluateSdkVersionCompliance({
      cliVersion: latestCli,
      coreDeclared: 'latest',
      kitDeclared: 'https://evil.example/kit.tgz',
      policy: DEFAULT_SDK_VERSION_POLICY,
    })
    expect(garbageSpec.passed).toBe(false)
    expect(garbageSpec.status).toBe('blocked_min_required')
    expect(garbageSpec.violations.some((v) => v.includes('@aisaaskit/core'))).toBe(true)
    expect(garbageSpec.violations.some((v) => v.includes('@aisaaskit/kit'))).toBe(true)
  })
})

describe('Repair Track 1: contract schema tightening', () => {
  it('requires all ALWAYS_REQUIRE_HUMAN entries and finite budget/cost numbers', () => {
    expect(() =>
      AutonomyPolicySchema.parse({
        auto_release_allowlist: {},
        always_require_human: ['destructive_migration'],
      }),
    ).toThrow()

    expect(() =>
      AutonomyPolicySchema.parse({
        auto_release_allowlist: {},
        daily_budget_usd: Number.POSITIVE_INFINITY,
      }),
    ).toThrow()

    const validPolicy = AutonomyPolicySchema.parse({
      auto_release_allowlist: {},
      always_require_human: [...ALWAYS_REQUIRE_HUMAN],
      daily_budget_usd: 20,
    })
    expect(validPolicy.always_require_human).toHaveLength(ALWAYS_REQUIRE_HUMAN.length)

    expect(
      LoopLogEntrySchema.safeParse({
        log_id: 'l1',
        loop_id: 'L1_saas_qa_repair',
        workflow_id: 'wf',
        project_id: 'p1',
        env: 'sandbox',
        ticket_id: 'TK-1',
        run_id: 'r1',
        attempt_id: 'a1',
        step_id: 's1',
        phase: 'verify',
        agent_id: 'ag1',
        model_profile_id: 'm1',
        duration_ms: 10,
        cost_usd: Number.POSITIVE_INFINITY,
        outcome: 'completed',
        created_at: '2026-12-20T00:00:00Z',
      }).success,
    ).toBe(false)

    expect(
      UsageCostRecordSchema.safeParse({
        project_id: 'p1',
        env: 'sandbox',
        operation_id: 'op1',
        attempt_id: 'at1',
        actor_key: 'u:1',
        feature: 'scan',
        provider: 'openai',
        model: 'gpt-4o-mini',
        tokens_in: 10,
        tokens_out: 20,
        cost_usd: Number.NaN,
        latency_ms: 100,
        schema_ok: true,
        guardrail_passed: true,
        occurred_at: '2026-12-20T00:00:00Z',
      }).success,
    ).toBe(false)
  })

  it('constrains CliErrorSchema.exit_code to 1..9 and rejects traversal/leading slash in PluginManifestSchema', () => {
    const baseErr = {
      code: 'ERR',
      category: 'validation',
      reason: 'bad',
      retryable: false,
    }
    expect(CliErrorSchema.safeParse({ ...baseErr, exit_code: 1 }).success).toBe(true)
    expect(CliErrorSchema.safeParse({ ...baseErr, exit_code: 9 }).success).toBe(true)
    expect(CliErrorSchema.safeParse({ ...baseErr, exit_code: 0 }).success).toBe(false)
    expect(CliErrorSchema.safeParse({ ...baseErr, exit_code: 10 }).success).toBe(false)
    expect(CliErrorSchema.safeParse({ ...baseErr, exit_code: -1 }).success).toBe(false)

    const baseManifest = {
      plugin_id: 'plug-1',
      version: '1.0.0',
      service: 'my-service',
      cli_api: '^2.0.0',
      commands: './commands.json',
      entry: './dist/index.js',
    }
    expect(PluginManifestSchema.safeParse(baseManifest).success).toBe(true)
    expect(PluginManifestSchema.safeParse({ ...baseManifest, service: 'game' }).success).toBe(true)
    expect(PluginManifestSchema.safeParse({ ...baseManifest, service: 'ml' }).success).toBe(true)
    expect(PluginManifestSchema.safeParse({ ...baseManifest, service: 'my_service' }).success).toBe(
      true,
    )
    expect(
      PluginManifestSchema.safeParse({ ...baseManifest, service: 'platform.patrol' }).success,
    ).toBe(true)
    expect(
      PluginManifestSchema.safeParse({ ...baseManifest, service: 'platform.ops_custom.v2' })
        .success,
    ).toBe(true)

    for (const invalidService of [
      '',
      '.platform',
      'platform.',
      'platform..patrol',
      '..',
      '.',
      'Platform.patrol',
      'platform.Patrol',
      'platform.1bad',
      '1bad',
      'platform/patrol',
      'platform patrol',
    ]) {
      expect(
        PluginManifestSchema.safeParse({ ...baseManifest, service: invalidService }).success,
        `expected service "${invalidService}" to be rejected`,
      ).toBe(false)
    }

    expect(PluginManifestSchema.safeParse({ ...baseManifest, entry: '../evil.js' }).success).toBe(
      false,
    )
    expect(PluginManifestSchema.safeParse({ ...baseManifest, entry: '/etc/passwd' }).success).toBe(
      false,
    )
    expect(
      PluginManifestSchema.safeParse({ ...baseManifest, commands: 'sub/../../cmd.json' }).success,
    ).toBe(false)
    expect(
      PluginManifestSchema.safeParse({ ...baseManifest, commands: '/abs/commands.json' }).success,
    ).toBe(false)
  })
})
