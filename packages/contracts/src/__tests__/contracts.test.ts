import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as core from '@aisaaskit/core'
import {
  ALWAYS_REQUIRE_HUMAN,
  APP_GRAPH_SCHEMA,
  AppGraphSchema,
  AutonomyPolicySchema,
  DEFAULT_SDK_VERSION_POLICY,
  EXIT_CODES,
  FirstPartyEventSchema,
  LoopLogEntrySchema,
  TargetEnvSchema,
  UsageCostRecordSchema,
  controlApiPath,
  projectApiPath,
} from '../index.js'
import * as cliSubpath from '../cli.js'
import * as dashboardApiSubpath from '../dashboard-api.js'
import * as looplogSubpath from '../looplog.js'
import * as orchestrationSubpath from '../orchestration.js'
import * as versionPolicySubpath from '../version-policy.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))

describe('Wave 0 frozen contracts', () => {
  it('enforces dual-scope dashboard API paths', () => {
    expect(projectApiPath('demo', 'sandbox', '/events/batch')).toBe(
      '/v1/projects/demo/environments/sandbox/events/batch',
    )
    expect(controlApiPath('/locks/acquire')).toBe('/v1/control/locks/acquire')
  })

  it('validates LoopLog with 8-enum failure_category and causal link', () => {
    const parsed = LoopLogEntrySchema.parse({
      log_id: 'llog-1',
      loop_id: 'L1_saas_qa_repair',
      workflow_id: 'aisaaskit-loop-qa',
      project_id: 'example-audit',
      env: 'sandbox',
      ticket_id: 'TK-104',
      run_id: 'run-102',
      attempt_id: 'att-102-01',
      step_id: 'step_verify',
      phase: 'verify',
      graph_node_ids: ['page:/r/[token]', 'tracking_event:share_filter'],
      agent_id: 'visual-01',
      model_profile_id: 'vision-pro',
      duration_ms: 1200,
      outcome: 'completed',
      verdict: 'failed',
      failure_category: 'product_defect',
      failure_code: 'tracking_event_dropped_400',
      created_at: '2026-12-19T12:10:00Z',
    })
    expect(parsed.failure_category).toBe('product_defect')
    expect(parsed.caused_by_log_id).toBeNull()
  })

  it('enforces all 6 A4 hard guardrails and exit codes', () => {
    const policy = AutonomyPolicySchema.parse({ auto_release_allowlist: {} })
    expect(policy.always_require_human).toEqual([...ALWAYS_REQUIRE_HUMAN])
    expect(ALWAYS_REQUIRE_HUMAN).toHaveLength(6)
    expect(APP_GRAPH_SCHEMA).toBe('aisaas.app.graph/v1')
    expect(EXIT_CODES.GATE_FAILED).toBe(7)
    expect(EXIT_CODES.CONTRACT_CONFLICT).toBe(9)
    expect(orchestrationSubpath.AgentInstanceStatusSchema.parse('paused')).toBe('paused')
  })
})

describe('v0.4.0 package boundary: @aisaaskit/core vs @aisaaskit/contracts', () => {
  it('verifies packages/core/package.json does NOT export ./contracts and has zero dependency on @aisaaskit/contracts', () => {
    const corePkgPath = resolve(__dirname, '../../../core/package.json')
    const corePkg = JSON.parse(readFileSync(corePkgPath, 'utf8')) as {
      name: string
      version: string
      exports: Record<string, unknown>
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
    }

    const contractsPkg = JSON.parse(
      readFileSync(resolve(__dirname, '..', '..', 'package.json'), 'utf8'),
    ) as { version: string }

    expect(corePkg.name).toBe('@aisaaskit/core')
    expect(corePkg.version).toBe(contractsPkg.version)
    expect(corePkg.exports).not.toHaveProperty('./contracts')
    expect(Object.keys(corePkg.exports)).toEqual(['.'])

    expect(Object.keys(corePkg.dependencies ?? {})).toEqual(['zod'])
    for (const depField of [
      corePkg.dependencies,
      corePkg.devDependencies,
      corePkg.peerDependencies,
      corePkg.optionalDependencies,
    ]) {
      expect(depField ?? {}).not.toHaveProperty('@aisaaskit/contracts')
    }
  })

  it('ensures @aisaaskit/core does not leak platform contracts while @aisaaskit/contracts exports all subpaths & shared schemas', () => {
    const coreExports = core as Record<string, unknown>
    expect(coreExports).not.toHaveProperty('EXIT_CODES')
    expect(coreExports).not.toHaveProperty('CliEnvelopeSchema')
    expect(coreExports).not.toHaveProperty('LoopLogEntrySchema')
    expect(coreExports).not.toHaveProperty('AutonomyPolicySchema')
    expect(coreExports).not.toHaveProperty('DEFAULT_SDK_VERSION_POLICY')
    expect(coreExports).not.toHaveProperty('projectApiPath')
    expect(coreExports).not.toHaveProperty('controlApiPath')

    // Shared schemas are identical references re-exported from @aisaaskit/core
    expect(TargetEnvSchema).toBe(core.TargetEnvSchema)
    expect(AppGraphSchema).toBe(core.AppGraphSchema)
    expect(FirstPartyEventSchema).toBe(core.FirstPartyEventSchema)
    expect(UsageCostRecordSchema).toBe(core.UsageCostRecordSchema)

    // Subpaths expose their focused contracts
    expect(cliSubpath.TargetEnvSchema).toBe(core.TargetEnvSchema)
    expect(cliSubpath.EXIT_CODES).toBe(EXIT_CODES)
    expect(dashboardApiSubpath.projectApiPath).toBe(projectApiPath)
    expect(looplogSubpath.LoopLogEntrySchema).toBe(LoopLogEntrySchema)
    expect(orchestrationSubpath.AutonomyPolicySchema).toBe(AutonomyPolicySchema)
    expect(versionPolicySubpath.DEFAULT_SDK_VERSION_POLICY).toBe(DEFAULT_SDK_VERSION_POLICY)

    // Version policy matches contracts package version (0.7.11) across all 7 governed SDK packages
    const contractsPkg = JSON.parse(
      readFileSync(resolve(__dirname, '..', '..', 'package.json'), 'utf8'),
    ) as { version: string }
    expect(contractsPkg.version).toBe('0.7.11')
    expect(Number.isFinite(Date.parse(DEFAULT_SDK_VERSION_POLICY.updated_at))).toBe(true)
    for (const pkgName of versionPolicySubpath.SDK_GOVERNED_PACKAGES) {
      const line = DEFAULT_SDK_VERSION_POLICY.packages[pkgName]
      expect(line, `missing policy line for ${pkgName}`).toBeDefined()
      expect(line?.latest).toBe('0.7.11')
      expect(line?.recommended).toBe('0.7.11')
      expect(line?.min_required).toBe('0.1.0')
    }

    // Verify npm metadata hygiene across root + 9 SDK/service/launcher packages
    const repoRoot = resolve(__dirname, '../../../..')
    const auditedPackages: Array<{ relDir: string; isRoot?: boolean }> = [
      { relDir: '.', isRoot: true },
      { relDir: 'packages/core' },
      { relDir: 'packages/contracts' },
      { relDir: 'packages/kit' },
      { relDir: 'packages/agent' },
      { relDir: 'packages/game-sdk' },
      { relDir: 'packages/extractors' },
      { relDir: 'packages/aisaaskit' },
      { relDir: 'packages/create-aisaaskit' },
      { relDir: 'services/sandbox-runner' },
    ]
    for (const entry of auditedPackages) {
      const pkgJson = JSON.parse(
        readFileSync(resolve(repoRoot, entry.relDir, 'package.json'), 'utf8'),
      ) as {
        version: string
        description?: string
        license?: string
        homepage?: string
        repository?: { type?: string; url?: string; directory?: string }
        bugs?: { url?: string }
      }
      expect(pkgJson.version, `${entry.relDir}/package.json version`).toBe('0.7.11')
      expect(typeof pkgJson.description).toBe('string')
      expect(pkgJson.description!.trim().length).toBeGreaterThan(20)
      expect(pkgJson.description).not.toMatch(/Temporary package placeholder/i)
      expect(pkgJson.license).toBe('MIT')
      expect(pkgJson.homepage).toBe('https://aisaaskit.app')
      expect(pkgJson.repository?.type).toBe('git')
      expect(pkgJson.repository?.url).toBe('git+https://github.com/aisaaskit/kit.git')
      if (!entry.isRoot) {
        expect(pkgJson.repository?.directory).toBe(entry.relDir)
      }
      expect(pkgJson.bugs?.url).toBe('https://github.com/aisaaskit/kit/issues')
    }
  })
})
