import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_SDK_VERSION_POLICY,
  EXIT_CODES,
  SDK_GOVERNED_PACKAGES,
  type SdkVersionPolicy,
} from '@aisaaskit/contracts'
import { loadPluginsIntoRegistry, discoverSiblingScopedPlugins } from '../core/plugins.js'
import { createCliRuntime, runCli } from '../index.js'
import { isFailedSessionRecord } from '../services/console/ai/eval.js'
import { evaluateDoctorNodeVersion } from '../services/essentials/base.js'
import {
  auditDualLineVersionConsistency,
  auditPackageArchitectureBoundaries,
} from '../services/ops/meta.js'
import { loadSharpModule } from '../services/project/assets.js'
import { validateProductionApprovalToken } from '../services/project/deploy/shared.js'
import { compileAppGraph } from '../services/project/graph.js'
import {
  inspectProjectSdkVersions,
  syncBuiltinPolicyWithCliVersion,
} from '../services/project/version-policy.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.6.2 CLI & Release Governance Hardening Regressions', () => {
  describe('[P1-5] 7-package dual-line version governance & advisory gates', () => {
    it('syncBuiltinPolicyWithCliVersion floors all 7 governed SDK packages when CLI_VERSION advances', () => {
      const synced = syncBuiltinPolicyWithCliVersion(DEFAULT_SDK_VERSION_POLICY, '0.9.5')
      for (const pkg of SDK_GOVERNED_PACKAGES) {
        expect(synced.packages[pkg]?.latest).toBe('0.9.5')
        expect(synced.packages[pkg]?.recommended).toBe('0.9.5')
      }
      void loadPluginsIntoRegistry
    })

    it('inspectProjectSdkVersions & project verify enforce min_required, blocked_versions, and critical advisories across all 7 governed SDKs', async () => {
      const workDir = makeTempDir('aisaas-v062-7pkg-')
      const appDir = join(workDir, 'seven-pkg-site')
      const initRes = await runCli(
        ['project', 'init', 'Seven Pkg Site', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: workDir },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const pkgPath = join(appDir, 'package.json')
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        dependencies: Record<string, string>
      }
      const rec = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended
      pkg.dependencies['@aisaaskit/core'] = `^${rec}`
      pkg.dependencies['@aisaaskit/kit'] = `^${rec}`
      pkg.dependencies['@aisaaskit/contracts'] = '0.5.0'
      pkg.dependencies['@aisaaskit/agent'] = '0.5.0'
      pkg.dependencies['@aisaaskit/extractors'] = '0.5.0'
      pkg.dependencies['@aisaaskit/game-sdk'] = '0.5.0'
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

      // Install fake node_modules versions for optional packages to verify installed-version resolution too
      for (const optName of ['contracts', 'agent', 'extractors', 'game-sdk']) {
        const nmDir = join(appDir, 'node_modules', '@aisaaskit', optName)
        mkdirSync(nmDir, { recursive: true })
        writeFileSync(
          join(nmDir, 'package.json'),
          JSON.stringify({ name: `@aisaaskit/${optName}`, version: '0.5.0' }),
          'utf8',
        )
      }

      // 1. Default policy (recommended 0.6.1, min_required 0.1.0) -> warn_recommended on all 4 optional packages
      const warnInspect = inspectProjectSdkVersions(appDir)
      expect(warnInspect.report.passed).toBe(true)
      expect(warnInspect.report.status).toBe('warn_recommended')
      for (const optPkg of [
        '@aisaaskit/contracts',
        '@aisaaskit/agent',
        '@aisaaskit/extractors',
        '@aisaaskit/game-sdk',
      ] as const) {
        expect(
          warnInspect.report.packages.find((p) => p.package === optPkg)?.status,
        ).toBe('warn_recommended')
      }

      // 2. Critical advisory targeting @aisaaskit/game-sdk@<=0.5.0 + blocked_versions on @aisaaskit/agent -> HARD BLOCK (exit 7)
      const strictPolicy: SdkVersionPolicy = {
        ...structuredClone(DEFAULT_SDK_VERSION_POLICY),
        packages: {
          ...structuredClone(DEFAULT_SDK_VERSION_POLICY.packages),
          '@aisaaskit/agent': {
            latest: rec,
            recommended: rec,
            min_required: '0.1.0',
            blocked_versions: ['0.5.0'],
          },
          '@aisaaskit/extractors': {
            latest: rec,
            recommended: rec,
            min_required: '0.6.0',
            blocked_versions: [],
          },
        },
        advisories: [
          {
            id: 'ADV-2026-GAME-01',
            severity: 'critical',
            affected_packages: ['@aisaaskit/game-sdk@<=0.5.0'],
            summary: 'Critical ad bridge CSP bypass in game-sdk <= 0.5.0',
            upgrade_hint: `Upgrade @aisaaskit/game-sdk to >=${rec}`,
          },
        ],
      }
      mkdirSync(join(appDir, '.aisaas'), { recursive: true })
      writeFileSync(
        join(appDir, '.aisaas', 'version-policy.json'),
        JSON.stringify(strictPolicy, null, 2),
        'utf8',
      )

      const blockedVerify = await runCli(['project', 'verify', '--dir', appDir, '--json'], {
        cwd: workDir,
      })
      expect(blockedVerify.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const blockedJson = JSON.parse(blockedVerify.stdout)
      expect(blockedJson.error.code).toBe('SDK_VERSION_BELOW_MIN_REQUIRED')
      expect(blockedJson.error.reason).toContain('@aisaaskit/agent@0.5.0 is in blocked_versions')
      expect(blockedJson.error.reason).toContain('@aisaaskit/extractors@0.5.0 is below min_required 0.6.0')
      expect(blockedJson.error.reason).toContain('Advisory ADV-2026-GAME-01 [critical]')

      // 3. console policy set --dry-run supports flags for all 7 packages
      const drySet = await runCli([
        'console',
        'policy',
        'set',
        '--env',
        'production',
        '--agent-min',
        '0.5.0',
        '--game-sdk-blocked',
        '0.4.0',
        '--contracts-recommended',
        rec,
        '--extractors-latest',
        '0.9.0',
        '--dry-run',
        '--json',
      ])
      expect(drySet.exitCode).toBe(EXIT_CODES.OK)
      const dryPolicy = JSON.parse(drySet.stdout).data.proposed_policy as SdkVersionPolicy
      expect(dryPolicy.packages['@aisaaskit/agent']?.min_required).toBe('0.5.0')
      expect(dryPolicy.packages['@aisaaskit/game-sdk']?.blocked_versions).toEqual(['0.4.0'])
      expect(dryPolicy.packages['@aisaaskit/extractors']?.latest).toBe('0.9.0')
    })
  })

  describe('[P1-5] ops meta gate architecture & dual-line version blind spots', () => {
    it('catches DEFAULT_SDK_VERSION_POLICY drift across all 7 governed SDK packages', () => {
      const repo = makeTempDir('aisaas-v062-meta-7pkg-ver-')
      mkdirSync(join(repo, 'packages', 'cli', 'src', 'core'), { recursive: true })
      mkdirSync(join(repo, 'packages', 'contracts', 'src'), { recursive: true })
      writeFileSync(
        join(repo, 'packages', 'cli', 'src', 'core', 'constants.ts'),
        `export const CLI_VERSION = '0.6.1'\n`,
        'utf8',
      )
      writeFileSync(
        join(repo, 'packages', 'contracts', 'src', 'version-policy.ts'),
        [
          `export const SDK_GOVERNED_PACKAGES = ['@aisaaskit/cli','@aisaaskit/core','@aisaaskit/kit','@aisaaskit/contracts','@aisaaskit/agent','@aisaaskit/extractors','@aisaaskit/game-sdk'] as const`,
          `export const DEFAULT_SDK_VERSION_POLICY = {`,
          `  packages: {`,
          `    '@aisaaskit/cli': { latest: '0.6.1', recommended: '0.6.1' },`,
          `    '@aisaaskit/core': { latest: '0.6.1', recommended: '0.6.1' },`,
          `    '@aisaaskit/kit': { latest: '0.6.1', recommended: '0.6.1' },`,
          `    '@aisaaskit/contracts': { latest: '0.6.1', recommended: '0.6.0' },`,
          `    '@aisaaskit/agent': { latest: '0.5.9', recommended: '0.6.1' },`,
          `    '@aisaaskit/extractors': { latest: '0.6.1', recommended: '0.6.1' },`,
          `  }`,
          `}`,
          '',
        ].join('\n'),
        'utf8',
      )
      for (const rel of [
        'packages/core/package.json',
        'packages/contracts/package.json',
        'packages/kit/package.json',
        'packages/agent/package.json',
        'packages/game-sdk/package.json',
        'packages/extractors/package.json',
        'packages/cli/package.json',
        'packages/aisaaskit/package.json',
        'packages/create-aisaaskit/package.json',
        'services/sandbox-runner/package.json',
        'plugins/patrol/package.json',
        'plugins/game/package.json',
        'plugins/ml/package.json',
      ]) {
        const abs = join(repo, rel)
        mkdirSync(resolve(abs, '..'), { recursive: true })
        writeFileSync(abs, JSON.stringify({ name: rel, version: '0.6.1' }), 'utf8')
      }
      mkdirSync(join(repo, 'plugins', 'patrol', 'src'), { recursive: true })
      writeFileSync(
        join(repo, 'plugins', 'patrol', 'src', 'dashboard-http-client.ts'),
        `export const DAEMON_USER_AGENT = 'aisaaskit-patrol-daemon/0.6.1'\n`,
        'utf8',
      )

      const res = auditDualLineVersionConsistency(repo)
      expect(res.ok).toBe(false)
      expect(res.mismatches).toEqual(
        expect.arrayContaining([
          expect.stringContaining('DEFAULT_SDK_VERSION_POLICY.@aisaaskit/contracts.recommended "0.6.0" != "0.6.1"'),
          expect.stringContaining('DEFAULT_SDK_VERSION_POLICY.@aisaaskit/agent.latest "0.5.9" != "0.6.1"'),
          expect.stringContaining('missing @aisaaskit/game-sdk block'),
        ]),
      )
    })

    it('catches Tier 1/2 node:*, Buffer.*, process.env, cross-package relative imports, Tier 2 -> cli/sandbox-runner/plugin-*, and Tier 4 -> cli deps', () => {
      const repo = makeTempDir('aisaas-v062-meta-arch-')
      const buildableDirs = [
        'packages/core',
        'packages/contracts',
        'packages/kit',
        'packages/agent',
        'packages/game-sdk',
        'packages/extractors',
        'packages/cli',
        'services/sandbox-runner',
        'plugins/patrol',
        'plugins/game',
        'plugins/ml',
      ]
      for (const dir of buildableDirs) {
        mkdirSync(join(repo, dir, 'src'), { recursive: true })
        mkdirSync(join(repo, dir, 'dist'), { recursive: true })
        writeFileSync(
          join(repo, dir, 'tsconfig.json'),
          JSON.stringify({ include: ['src'], exclude: ['src/**/__tests__/**', 'src/**/*.test.ts'] }),
          'utf8',
        )
      }
      writeFileSync(
        join(repo, 'packages', 'core', 'package.json'),
        JSON.stringify({ name: '@aisaaskit/core', exports: { '.': './dist/index.js' }, dependencies: { zod: '^3.24.2' } }),
        'utf8',
      )
      writeFileSync(
        join(repo, 'packages', 'game-sdk', 'package.json'),
        JSON.stringify({ name: '@aisaaskit/game-sdk', dependencies: { zod: '^3.24.2' }, devDependencies: { '@aisaaskit/plugin-game': 'workspace:*' } }),
        'utf8',
      )
      writeFileSync(
        join(repo, 'packages', 'kit', 'package.json'),
        JSON.stringify({ name: '@aisaaskit/kit', exports: { '.': './dist/index.js' }, dependencies: { '@aisaaskit/cli': 'workspace:*' } }),
        'utf8',
      )
      writeFileSync(
        join(repo, 'packages', 'agent', 'package.json'),
        JSON.stringify({ name: '@aisaaskit/agent', peerDependencies: { '@aisaaskit/sandbox-runner': 'workspace:*' } }),
        'utf8',
      )
      writeFileSync(
        join(repo, 'plugins', 'patrol', 'package.json'),
        JSON.stringify({ name: '@aisaaskit/plugin-patrol', dependencies: { '@aisaaskit/cli': 'workspace:*' } }),
        'utf8',
      )
      writeFileSync(
        join(repo, 'services', 'sandbox-runner', 'package.json'),
        JSON.stringify({ name: '@aisaaskit/sandbox-runner' }),
        'utf8',
      )

      // 1. node:*, Buffer.*, process.env, and cross-package relative import in Tier 1/2
      writeFileSync(
        join(repo, 'packages', 'core', 'src', 'bad-core.ts'),
        `import { createHash } from 'node:crypto'\nexport const b = Buffer.from('abc')\n`,
        'utf8',
      )
      writeFileSync(
        join(repo, 'packages', 'contracts', 'src', 'bad-contracts.ts'),
        `export const msg = "talking about process.env in string is ok"\nexport const leak = \`\${process.env.SECRET_KEY}\`\n`,
        'utf8',
      )
      writeFileSync(
        join(repo, 'packages', 'agent', 'src', 'escape.ts'),
        `import { CLI_VERSION } from '../../cli/src/core/constants.js'\nexport const v = CLI_VERSION\n`,
        'utf8',
      )
      // Test files inside Tier 1/2 may still use node:* / Buffer / process.env freely
      writeFileSync(
        join(repo, 'packages', 'core', 'src', 'allowed.test.ts'),
        `import { readFileSync } from 'node:fs'\nexport const buf = Buffer.from(process.env.HOME ?? '')\n`,
        'utf8',
      )

      const audit = auditPackageArchitectureBoundaries(repo)
      expect(audit.ok).toBe(false)
      expect(audit.violations).toEqual(
        expect.arrayContaining([
          expect.stringContaining('packages/core/src/bad-core.ts: forbidden node:* import'),
          expect.stringContaining('packages/core/src/bad-core.ts: forbidden bare Buffer.* usage'),
          expect.stringContaining('packages/contracts/src/bad-contracts.ts: forbidden bare process.env usage'),
          expect.stringContaining('packages/agent/src/escape.ts: forbidden cross-package relative import "../../cli/src/core/constants.js"'),
          expect.stringContaining('packages/kit/package.json: forbidden dependency "@aisaaskit/cli"'),
          expect.stringContaining('packages/agent/package.json: forbidden dependency "@aisaaskit/sandbox-runner"'),
          expect.stringContaining('packages/game-sdk/package.json: forbidden dependency "@aisaaskit/plugin-game"'),
          expect.stringContaining('plugins/patrol/package.json: forbidden dependency "@aisaaskit/cli"'),
        ]),
      )
      expect(audit.violations.some((v) => v.includes('allowed.test.ts'))).toBe(false)
    })
  })

  describe('[P0-10 / P1] CLI core defect regressions', () => {
    it('doctor node_version accepts Node >= 20.0.0 LTS and notes Node >= 22.5.0 for node:sqlite', () => {
      expect(evaluateDoctorNodeVersion('18.20.0')).toMatchObject({
        ok: false,
        major: 18,
        minor: 20,
        sqliteSupported: false,
      })
      expect(evaluateDoctorNodeVersion('20.11.1')).toMatchObject({
        ok: true,
        major: 20,
        minor: 11,
        sqliteSupported: false,
      })
      expect(evaluateDoctorNodeVersion('22.4.9')).toMatchObject({
        ok: true,
        major: 22,
        minor: 4,
        sqliteSupported: false,
      })
      expect(evaluateDoctorNodeVersion('v22.4.0').detail).toContain('node:sqlite requires Node >=22.5.0')

      const ok225 = evaluateDoctorNodeVersion('22.5.0')
      expect(ok225.ok).toBe(true)
      expect(ok225.sqliteSupported).toBe(true)
      expect(ok225.detail).toContain('node:sqlite requires Node >=22.5.0')
      expect(evaluateDoctorNodeVersion('v24.1.0').ok).toBe(true)
    })

    it('discoverSiblingScopedPlugins prefers higher semver outer global plugin over stale nested wrapper plugin (and outer on version tie)', () => {
      const prefix = makeTempDir('aisaas-v062-plugin-shadow-')
      const outerScope = join(prefix, 'lib', 'node_modules', '@aisaaskit')
      const nestedScope = join(
        prefix,
        'lib',
        'node_modules',
        'aisaaskit',
        'node_modules',
        '@aisaaskit',
      )
      const nestedCliDist = join(nestedScope, 'cli', 'dist')
      mkdirSync(nestedCliDist, { recursive: true })
      mkdirSync(outerScope, { recursive: true })

      // 1. Stale nested plugin-game@0.5.0 vs upgraded outer global plugin-game@0.6.1 -> outer 0.6.1 MUST win
      mkdirSync(join(nestedScope, 'plugin-game'), { recursive: true })
      writeFileSync(
        join(nestedScope, 'plugin-game', 'plugin.json'),
        JSON.stringify({ plugin_id: 'aisaaskit-plugin-game', version: '0.5.0' }),
        'utf8',
      )
      const outerNewerGame = join(outerScope, 'plugin-game')
      mkdirSync(outerNewerGame, { recursive: true })
      writeFileSync(
        join(outerNewerGame, 'plugin.json'),
        JSON.stringify({ plugin_id: 'aisaaskit-plugin-game', version: '0.6.1' }),
        'utf8',
      )

      // 2. Same version tie (both 0.6.1, separate directories) -> outer MUST win
      mkdirSync(join(nestedScope, 'plugin-patrol'), { recursive: true })
      writeFileSync(
        join(nestedScope, 'plugin-patrol', 'plugin.json'),
        JSON.stringify({ plugin_id: 'aisaaskit-plugin-patrol', version: '0.6.1' }),
        'utf8',
      )
      const outerTiePatrol = join(outerScope, 'plugin-patrol')
      mkdirSync(outerTiePatrol, { recursive: true })
      writeFileSync(
        join(outerTiePatrol, 'plugin.json'),
        JSON.stringify({ plugin_id: 'aisaaskit-plugin-patrol', version: '0.6.1' }),
        'utf8',
      )

      const discovered = discoverSiblingScopedPlugins(nestedCliDist)
      expect(discovered).toContain(outerNewerGame)
      expect(discovered).not.toContain(join(nestedScope, 'plugin-game'))
      expect(discovered).toContain(outerTiePatrol)
      expect(discovered).not.toContain(join(nestedScope, 'plugin-patrol'))
    })

    it('validateAndLoadSinglePlugin rejects plugins whose manifest.requires references non-existent host commands with CONTRACT_CONFLICT', () => {
      const pluginRoot = makeTempDir('aisaas-v062-plugin-req-')
      const pDir = join(pluginRoot, 'plugin-broken-req')
      mkdirSync(pDir, { recursive: true })
      writeFileSync(
        join(pDir, 'plugin.json'),
        JSON.stringify({
          plugin_id: 'broken-req-plugin',
          version: '0.6.1',
          service: 'customreq',
          cli_api: '^2.0.0',
          commands: './commands.json',
          entry: './index.mjs',
          requires: ['project.verify', 'nonexistent.host.command'],
        }),
        'utf8',
      )
      writeFileSync(
        join(pDir, 'commands.json'),
        JSON.stringify([
          {
            id: 'customreq.run',
            path: ['customreq', 'run'],
            summary: 'Test command',
            inputSchema: { type: 'object', properties: {} },
            outputSchema: { type: 'object', properties: {} },
            effects: { local: 'none', remote: 'none' },
            risk: 'low',
            permissions: [],
            confirmation: 'none',
            mayIncurCost: false,
            supports: { dryRun: false, async: false, resume: false },
            outputMode: 'json',
            useWhen: ['testing'],
            avoidWhen: [],
            examples: ['aisaaskit customreq run --json'],
          },
        ]),
        'utf8',
      )

      const runtime = createCliRuntime({ cwd: pluginRoot, pluginDirs: [pluginRoot] })
      const entry = runtime.pluginStatuses.find((s) => s.plugin_id === 'broken-req-plugin')
      expect(entry?.status).toBe('rejected')
      expect(entry?.exit_code).toBe(EXIT_CODES.CONTRACT_CONFLICT)
      expect(entry?.rejection_reason).toContain('Missing required command(s): nonexistent.host.command')
      expect(runtime.registry.hasCommandId('customreq.run')).toBe(false)
    })

    it('project adopt --tier1 emits array funnels AND AppGraph + verify rescue legacy object-map funnels', async () => {
      // 1. Fresh `project adopt --tier1` writes standard array funnels
      const freshDir = makeTempDir('aisaas-v062-adopt-tier1-')
      writeFileSync(
        join(freshDir, 'package.json'),
        JSON.stringify({ name: 'tier1-fresh-tool', private: true }, null, 2),
        'utf8',
      )
      writeFileSync(
        join(freshDir, 'wrangler.toml'),
        'name = "tier1-fresh-tool"\ncompatibility_date = "2025-01-01"\n',
        'utf8',
      )
      const adoptRes = await runCli(['project', 'adopt', '--dir', freshDir, '--tier1', '--json'], {
        cwd: freshDir,
        disableTelemetry: true,
      })
      expect(adoptRes.exitCode).toBe(EXIT_CODES.OK)
      const profileRaw = readFileSync(join(freshDir, '.aisaas', 'profile.yaml'), 'utf8')
      expect(profileRaw).toContain('- id: primary')
      expect(profileRaw).toContain('steps: [page_view, tool_used]')

      const freshGraph = compileAppGraph(freshDir)
      const primaryFunnel = freshGraph.nodes.find((n) => n.id === 'funnel:primary')
      expect(primaryFunnel).toBeDefined()
      expect(primaryFunnel?.meta).toMatchObject({
        declared_events: ['page_view', 'tool_used'],
      })

      // 2. Legacy Tier-1 site with object-map `funnels: { primary: [page_view, tool_used] }` is rescued by AppGraph & verify
      const legacyDir = makeTempDir('aisaas-v062-legacy-tier1-')
      mkdirSync(join(legacyDir, '.aisaas'), { recursive: true })
      mkdirSync(join(legacyDir, 'shared'), { recursive: true })
      writeFileSync(
        join(legacyDir, 'package.json'),
        JSON.stringify({
          name: 'legacy-tier1-site',
          dependencies: {
            '@aisaaskit/core': `^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended}`,
            '@aisaaskit/kit': `^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended}`,
          },
        }),
        'utf8',
      )
      writeFileSync(
        join(legacyDir, 'aisaas.config.ts'),
        `export default { projectId: 'legacy-tier1', name: 'Legacy Tier1', adoptionTier: 'tier1', trackingFile: 'shared/tracking.ts' } as const\n`,
        'utf8',
      )
      writeFileSync(
        join(legacyDir, '.aisaas', 'profile.yaml'),
        [
          'project_id: legacy-tier1',
          'adoption_tier: tier1',
          'autonomy_level: A2',
          'funnels:',
          '  primary: [page_view, tool_used]',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(legacyDir, 'shared', 'tracking.ts'),
        [
          `import { defineTracking } from '@aisaaskit/kit/tracking'`,
          `export const tracking = defineTracking({`,
          `  events: {`,
          `    page_view: {},`,
          `    tool_used: {},`,
          `  },`,
          `})`,
          '',
        ].join('\n'),
        'utf8',
      )

      const legacyGraph = compileAppGraph(legacyDir)
      const rescuedFunnel = legacyGraph.nodes.find((n) => n.id === 'funnel:primary')
      expect(rescuedFunnel).toBeDefined()
      expect(rescuedFunnel?.meta).toMatchObject({
        declared_events: ['page_view', 'tool_used'],
      })
      expect(
        legacyGraph.edges.filter((e) => e.to === 'funnel:primary' && e.kind === 'feeds_funnel'),
      ).toHaveLength(2)

      const verifyLegacy = await runCli(['project', 'verify', '--dir', legacyDir, '--json'], {
        cwd: legacyDir,
        disableTelemetry: true,
      })
      const verifyChecks = (
        JSON.parse(verifyLegacy.stdout).data as {
          checks: Array<{ id: string; passed: boolean }>
        }
      ).checks
      expect(verifyChecks.find((c) => c.id === 'graph.funnel_tracking_consistency')?.passed).toBe(
        true,
      )
    })

    it('isFailedSessionRecord does not misclassify normal AgentRunResult (stopReason=completed without status) and excludes QA records', () => {
      // Normal AgentRunResult (no `status`, stopReason === 'completed') -> NOT failed
      expect(
        isFailedSessionRecord({
          stopReason: 'completed',
          text: 'Here is your answer.',
          messages: [
            { role: 'user', content: 'Summarize' },
            { role: 'assistant', content: 'Here is your answer.' },
          ],
        }),
      ).toBe(false)
      expect(
        isFailedSessionRecord({
          stop_reason: 'completed',
          messages: [{ role: 'assistant', content: 'Done' }],
        }),
      ).toBe(false)
      // AgentRunResult with stopReason=completed BUT non-empty error still flagged
      expect(
        isFailedSessionRecord({
          stopReason: 'completed',
          error: 'Upstream tool timeout',
        }),
      ).toBe(true)

      // QA patrol records excluded regardless of failure status
      expect(
        isFailedSessionRecord({
          status: 'failed',
          stopReason: 'error',
          isQa: true,
        }),
      ).toBe(false)
      expect(
        isFailedSessionRecord({
          status: 'failed',
          stopReason: 'max_steps_exceeded',
          meta: { isQa: true },
        }),
      ).toBe(false)
      expect(
        isFailedSessionRecord({
          status: 'failed',
          traffic_class: 'qa',
        }),
      ).toBe(false)
      expect(
        isFailedSessionRecord({
          status: 'failed',
          meta: { traffic_class: 'qa' },
        }),
      ).toBe(false)
    })

    it('validateProductionApprovalToken & deploy push block self-signed patrol-host-deploy:*, blank, placeholder, and <8-char tokens', async () => {
      expect(validateProductionApprovalToken(undefined)).toMatchObject({
        ok: false,
        reason: 'missing',
      })
      expect(validateProductionApprovalToken('   ')).toMatchObject({
        ok: false,
        reason: 'missing',
      })
      expect(
        validateProductionApprovalToken('patrol-host-deploy:runner-01:TK-123456'),
      ).toMatchObject({
        ok: false,
        reason: 'forged_prefix',
      })
      expect(validateProductionApprovalToken('short77')).toMatchObject({
        ok: false,
        reason: 'too_short',
      })
      expect(validateProductionApprovalToken('placeholder')).toMatchObject({
        ok: false,
        reason: 'placeholder',
      })
      expect(validateProductionApprovalToken('undefined')).toMatchObject({
        ok: false,
        reason: 'placeholder',
      })

      // Existing legitimate test & Console approval tokens pass cleanly
      expect(validateProductionApprovalToken('tok-prod-verify-001')).toEqual({
        ok: true,
        token: 'tok-prod-verify-001',
      })
      expect(validateProductionApprovalToken('appr-test-123')).toEqual({
        ok: true,
        token: 'appr-test-123',
      })

      // End-to-end CLI check on `project deploy push --env production`
      const { spawnSync } = await import('node:child_process')
      const workDir = makeTempDir('aisaas-v062-push-token-')
      const appDir = join(workDir, 'push-token-app')
      await runCli(
        ['project', 'init', 'Push Token App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: workDir },
      )
      spawnSync('git', ['init'], { cwd: appDir })
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: appDir })
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: appDir })
      spawnSync('git', ['add', '-A'], { cwd: appDir })
      spawnSync('git', ['commit', '-m', 'init'], { cwd: appDir })

      const planRes = await runCli(
        ['project', 'deploy', 'plan', '--env', 'production', '--dir', appDir, '--json'],
        { cwd: appDir },
      )
      expect(planRes.exitCode).toBe(EXIT_CODES.OK)
      const planId = JSON.parse(planRes.stdout).data.plan_id as string

      const forgedPush = await runCli(
        [
          'project',
          'deploy',
          'push',
          '--env',
          'production',
          '--plan',
          planId,
          '--dir',
          appDir,
          '--approval-token',
          'patrol-host-deploy:daemon-1:TK-99',
          '--json',
        ],
        { cwd: appDir },
      )
      expect(forgedPush.exitCode).toBe(EXIT_CODES.FORBIDDEN)
      expect(JSON.parse(forgedPush.stdout).error.code).toBe('UNAUTHORIZED_APPROVAL_TOKEN')

      const shortPush = await runCli(
        [
          'project',
          'deploy',
          'push',
          '--env',
          'production',
          '--plan',
          planId,
          '--dir',
          appDir,
          '--approval-token',
          'abc123',
          '--json',
        ],
        { cwd: appDir },
      )
      expect(shortPush.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(JSON.parse(shortPush.stdout).error.code).toBe('INVALID_APPROVAL_TOKEN')

      const blankPush = await runCli(
        [
          'project',
          'deploy',
          'push',
          '--env',
          'production',
          '--plan',
          planId,
          '--dir',
          appDir,
          '--approval-token',
          '   ',
          '--json',
        ],
        { cwd: appDir },
      )
      expect(blankPush.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(JSON.parse(blankPush.stdout).error.code).toBe('PRODUCTION_APPROVAL_REQUIRED')
    })

    it('loadSharpModule throws structured CAPABILITY_UNAVAILABLE when optional sharp is absent, and create-aisaaskit covers all APP_INIT_SPEC value flags', async () => {
      await expect(
        loadSharpModule(async () => {
          throw new Error("Cannot find package 'sharp'")
        }),
      ).rejects.toMatchObject({
        code: 'CAPABILITY_UNAVAILABLE',
        exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
      })

      const cliPkg = JSON.parse(
        readFileSync(join(REPO_ROOT, 'packages', 'cli', 'package.json'), 'utf8'),
      ) as {
        dependencies?: Record<string, string>
        optionalDependencies?: Record<string, string>
      }
      expect(cliPkg.dependencies?.sharp).toBeUndefined()
      expect(cliPkg.optionalDependencies?.sharp).toBe('^0.35.6')

      const createBinMod = (await import(
        join(REPO_ROOT, 'packages', 'create-aisaaskit', 'bin.js')
      )) as {
        VALUE_FLAGS: Set<string>
        hasPositionalName: (args: string[]) => boolean
      }
      for (const expectedFlag of [
        '--name',
        '--template',
        '--dir',
        '--domain',
        '--sandbox-domain',
        '--with',
        '--theme',
        '--billing',
        '--auth',
      ]) {
        expect(createBinMod.VALUE_FLAGS.has(expectedFlag)).toBe(true)
      }
      expect(
        createBinMod.hasPositionalName([
          '--sandbox-domain',
          'my-tool-sandbox.acct.workers.dev',
          '--template',
          'tool-first',
        ]),
      ).toBe(false)
      expect(
        createBinMod.hasPositionalName([
          'my-real-app',
          '--sandbox-domain',
          'my-tool-sandbox.acct.workers.dev',
        ]),
      ).toBe(true)
    })
  })

  describe('[P0-11] Topological release pipeline & bare npm publish guard scripts', () => {
    it('assertCleanPublish blocks bare npm publish with workspace:* while allowing pnpm and repairing bin 0755 permissions', async () => {
      const { assertCleanPublish } = (await import(
        join(REPO_ROOT, 'scripts', 'assert-clean-publish.mjs')
      )) as {
        assertCleanPublish: (opts: {
          pkgDir: string
          env?: Record<string, string | undefined>
        }) => {
          ok: boolean
          chmodApplied: Array<{ name: string; path: string }>
        }
      }

      const pkgDir = makeTempDir('aisaas-v062-clean-pub-')
      mkdirSync(join(pkgDir, 'dist'), { recursive: true })
      const binFile = join(pkgDir, 'dist', 'bin.js')
      writeFileSync(binFile, '#!/usr/bin/env node\nconsole.log("ok")\n', 'utf8')
      chmodSync(binFile, 0o644)
      writeFileSync(
        join(pkgDir, 'package.json'),
        JSON.stringify({
          name: '@aisaaskit/demo-pub',
          version: '0.6.1',
          bin: { 'demo-pub': './dist/bin.js' },
          files: ['dist'],
          dependencies: { '@aisaaskit/core': 'workspace:*' },
        }),
        'utf8',
      )

      // 1. Bare `npm publish` (npm user-agent) MUST fail immediately
      expect(() =>
        assertCleanPublish({
          pkgDir,
          env: { npm_config_user_agent: 'npm/10.9.2 node/v22.12.0 darwin arm64 workspaces/false' },
        }),
      ).toThrow(/REFUSING non-pnpm publish/)

      // 2. Empty user-agent with workspace:* MUST also fail
      expect(() =>
        assertCleanPublish({
          pkgDir,
          env: {},
        }),
      ).toThrow(/REFUSING non-pnpm publish/)

      // 3. `pnpm publish` user-agent succeeds and sets 0755 on bin target
      const ok = assertCleanPublish({
        pkgDir,
        env: { npm_config_user_agent: 'pnpm/10.34.10 npm/? node/v22.12.0 darwin arm64' },
      })
      expect(ok.ok).toBe(true)
      expect(ok.chmodApplied).toHaveLength(1)
      expect(statSync(binFile).mode & 0o777).toBe(0o755)

      // 4. Missing dist/ fails even under pnpm
      rmSync(join(pkgDir, 'dist'), { recursive: true, force: true })
      expect(() =>
        assertCleanPublish({
          pkgDir,
          env: { npm_config_user_agent: 'pnpm/10.34.10 npm/? node/v22.12.0' },
        }),
      ).toThrow(/missing compiled dist\/ directory/)
    })

    const releasePublishScript = join(REPO_ROOT, 'scripts', 'release-publish.mjs')

    it.skipIf(!existsSync(releasePublishScript))(
      'verifyUnpackedTarballDir & RELEASE_TOPOLOGY_TIERS enforce 4-Tier 11-package order and catch workspace:/test/shebang defects',
      async () => {
        const {
          RELEASE_PACKAGES_ORDERED,
          RELEASE_TOPOLOGY_TIERS,
          verifyUnpackedTarballDir,
        } = (await import(releasePublishScript)) as {
        RELEASE_TOPOLOGY_TIERS: Array<{ tier: number; packages: Array<{ name: string; relDir: string }> }>
        RELEASE_PACKAGES_ORDERED: Array<{ tier: number; name: string; relDir: string }>
        verifyUnpackedTarballDir: (dir: string, expectedName?: string) => {
          name: string
          verifiedBins: string[]
        }
      }

      expect(RELEASE_TOPOLOGY_TIERS.map((t) => t.tier)).toEqual([1, 2, 3, 4])
      expect(RELEASE_PACKAGES_ORDERED).toHaveLength(15)
      expect(RELEASE_TOPOLOGY_TIERS[0]?.packages.map((p) => p.name)).toEqual(['@aisaaskit/core'])
      expect(RELEASE_TOPOLOGY_TIERS[1]?.packages.map((p) => p.name)).toEqual([
        '@aisaaskit/contracts',
        '@aisaaskit/kit',
        '@aisaaskit/game-sdk',
        '@aisaaskit/extractors',
      ])
      expect(RELEASE_TOPOLOGY_TIERS[2]?.packages.map((p) => p.name)).toEqual([
        '@aisaaskit/agent',
        '@aisaaskit/cli',
        '@aisaaskit/sandbox-runner',
        '@aisaaskit/plugin-patrol',
        '@aisaaskit/plugin-growth-widgets',
        '@aisaaskit/plugin-pseo',
        '@aisaaskit/plugin-async-jobs',
        '@aisaaskit/plugin-billing-dodo',
      ])
      expect(RELEASE_TOPOLOGY_TIERS[3]?.packages.map((p) => p.name)).toEqual([
        'aisaaskit',
        'create-aisaaskit',
      ])

      // 1. workspace:* residual in packed package.json -> rejected
      const badWsDir = makeTempDir('aisaas-v062-tar-ws-')
      writeFileSync(
        join(badWsDir, 'package.json'),
        JSON.stringify({
          name: '@aisaaskit/kit',
          version: '0.6.1',
          dependencies: { '@aisaaskit/core': 'workspace:*' },
        }),
        'utf8',
      )
      expect(() => verifyUnpackedTarballDir(badWsDir, '@aisaaskit/kit')).toThrow(
        /residual workspace: dependency spec/,
      )

      // 2. Leaked *.test.js or __tests__ in packed tarball -> rejected
      const badTestDir = makeTempDir('aisaas-v062-tar-test-')
      mkdirSync(join(badTestDir, 'dist'), { recursive: true })
      writeFileSync(
        join(badTestDir, 'package.json'),
        JSON.stringify({ name: '@aisaaskit/core', version: '0.6.1' }),
        'utf8',
      )
      writeFileSync(join(badTestDir, 'dist', 'graph.test.js'), 'export {}\n', 'utf8')
      expect(() => verifyUnpackedTarballDir(badTestDir, '@aisaaskit/core')).toThrow(
        /leaked test artifacts in tarball/,
      )

      // 3. Bin missing shebang -> rejected
      const badBinDir = makeTempDir('aisaas-v062-tar-bin-')
      writeFileSync(
        join(badBinDir, 'package.json'),
        JSON.stringify({ name: 'aisaaskit', version: '0.6.1', bin: { aisaaskit: './bin.js' } }),
        'utf8',
      )
      writeFileSync(join(badBinDir, 'bin.js'), 'console.log("no shebang")\n', 'utf8')
      expect(() => verifyUnpackedTarballDir(badBinDir, 'aisaaskit')).toThrow(/missing a #! shebang/)

      // 4. Clean unpacked tarball passes
      writeFileSync(
        join(badBinDir, 'bin.js'),
        '#!/usr/bin/env node\nconsole.log("valid")\n',
        'utf8',
      )
      expect(verifyUnpackedTarballDir(badBinDir, 'aisaaskit')).toMatchObject({
        name: 'aisaaskit',
        verifiedBins: ['./bin.js'],
      })
    })
  })
})
