import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import type { LifecycleNextReport } from '../services/project/lifecycle-next.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const CONSOLE_ENV_KEYS = [
  'AISAAS_HOME_DIR',
  'AISAAS_CONFIG_DIR',
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_URL',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_DASHBOARD_URL',
  'AISAAS_DASHBOARD_TOKEN',
  'DASHBOARD_URL',
  'DASHBOARD_API_TOKEN',
  'AISAAS_API_TOKEN',
  'AISAAS_TOKEN',
] as const

async function withIsolatedEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved: Record<string, string | undefined> = {}
  for (const key of CONSOLE_ENV_KEYS) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  for (const [key, val] of Object.entries(overrides)) {
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
  }
  try {
    return await fn()
  } finally {
    for (const key of CONSOLE_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('`aisaaskit next` / `aisaaskit project guide` lifecycle state machine', () => {
  it('classifies an empty directory as S0_DISCOVERY in solo_local mode with zero Console config', async () => {
    const emptyDir = makeTempDir('aisaas-next-s0-')
    const fakeHome = makeTempDir('aisaas-next-home-')

    await withIsolatedEnv({ AISAAS_HOME_DIR: fakeHome, AISAAS_CONFIG_DIR: join(fakeHome, '.config', 'aisaas') }, async () => {
      const res = await runCli(['next', '--dir', emptyDir, '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
      expect(env.ok).toBe(true)
      expect(env.command_id).toBe('base.next')

      const data = env.data as LifecycleNextReport
      expect(data.stage).toBe('S0_DISCOVERY')
      expect(data.stage_code).toBe('S0')
      expect(data.mode).toBe('solo_local')
      expect(data.console_url).toBeNull()
      expect(data.entry_skill).toBe('aisaaskit-project-lifecycle')
      expect(data.missing_gates.length).toBeGreaterThanOrEqual(1)
      expect(data.next_options.some((o) => o.command.includes('discover brief'))).toBe(true)
      expect(data.next_options.some((o) => o.command.includes('project init'))).toBe(true)

      // Human output is clear and readable
      const humanRes = await runCli(['next', '--dir', emptyDir])
      expect(humanRes.exitCode).toBe(EXIT_CODES.OK)
      expect(humanRes.stdout).toContain('AISaaS Next · S0 Discovery & Validation')
      expect(humanRes.stdout).toContain('solo_local')
      expect(humanRes.stdout).toContain('RECOMMENDED NEXT STEPS')
      expect(humanRes.stdout).toContain('aisaaskit discover brief')
    })
  })

  it('classifies an existing non-AISaaS repository as S1_INIT and recommends `project adopt`', async () => {
    const repoDir = makeTempDir('aisaas-next-s1-')
    const fakeHome = makeTempDir('aisaas-next-home-')
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'legacy-tool', version: '1.0.0' }), 'utf8')

    await withIsolatedEnv({ AISAAS_HOME_DIR: fakeHome, AISAAS_CONFIG_DIR: join(fakeHome, '.config', 'aisaas') }, async () => {
      const res = await runCli(['next', '--dir', repoDir, '--json'], { cwd: repoDir })
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as LifecycleNextReport
      expect(data.stage).toBe('S1_INIT')
      expect(data.stage_code).toBe('S1')
      expect(data.facts.has_package_json).toBe(true)
      expect(data.facts.has_aisaas_config).toBe(false)
      expect(data.next_options[0]?.command).toContain('aisaaskit project adopt --dir .')
    })
  })

  it('classifies an initialized project missing verify/build-proof or missing credits triggers.crons as S2_BUILD_VERIFY', async () => {
    const repoDir = makeTempDir('aisaas-next-s2-')
    const fakeHome = makeTempDir('aisaas-next-home-')

    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'credit-tool' }), 'utf8')
    writeFileSync(
      join(repoDir, 'aisaas.config.ts'),
      `export default { projectId: 'credit-tool', template: 'tool-first' }\n`,
      'utf8',
    )
    writeFileSync(
      join(repoDir, 'wrangler.jsonc'),
      JSON.stringify({ name: 'credit-tool', main: 'server/index.ts' }, null, 2),
      'utf8',
    )
    mkdirSync(join(repoDir, 'server'), { recursive: true })
    writeFileSync(
      join(repoDir, 'server', 'credits.ts'),
      `import { createCreditsLedger } from '@aisaaskit/kit/credits'\nexport const ledger = createCreditsLedger({})\n`,
      'utf8',
    )

    await withIsolatedEnv({ AISAAS_HOME_DIR: fakeHome, AISAAS_CONFIG_DIR: join(fakeHome, '.config', 'aisaas') }, async () => {
      const res = await runCli(['next', '--dir', repoDir, '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as LifecycleNextReport
      expect(data.stage).toBe('S2_BUILD_VERIFY')
      expect(data.stage_code).toBe('S2')
      expect(data.project_id).toBe('credit-tool')
      expect(data.facts.uses_credits).toBe(true)
      expect(data.facts.credits_cron_ok).toBe(false)
      expect(data.missing_gates.some((g) => g.id === 'credits_cron_incomplete' && g.blocking)).toBe(true)
      expect(data.missing_gates.some((g) => g.id === 'missing_app_graph')).toBe(true)
      expect(data.next_options.some((o) => o.command.includes('project verify'))).toBe(true)
      expect(data.next_options.some((o) => o.command.includes('qa seo'))).toBe(true)
    })
  })

  it('classifies a sandbox-deployed project without a passing walkthrough as S3_SANDBOX_QA', async () => {
    const repoDir = makeTempDir('aisaas-next-s3-')
    const fakeHome = makeTempDir('aisaas-next-home-')

    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'demo-app' }), 'utf8')
    writeFileSync(join(repoDir, 'aisaas.config.ts'), `export default { projectId: 'demo-app' }\n`, 'utf8')
    writeFileSync(
      join(repoDir, 'wrangler.jsonc'),
      JSON.stringify({ name: 'demo-app', env: { sandbox: { name: 'demo-app-sandbox' } } }, null, 2),
      'utf8',
    )
    mkdirSync(join(repoDir, '.aisaas', 'state'), { recursive: true })
    writeFileSync(join(repoDir, '.aisaas', 'graph.json'), JSON.stringify({ nodes: [] }), 'utf8')
    writeFileSync(join(repoDir, '.aisaas', 'state', 'build-proof.json'), JSON.stringify({ ok: true }), 'utf8')
    writeFileSync(
      join(repoDir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify({
        releases: [
          {
            release_id: 'rel-sbx-1',
            env: 'sandbox',
            url: 'https://demo-app-sandbox.workers.dev',
            deployed_at: '2026-12-26T00:00:00Z',
          },
        ],
      }),
      'utf8',
    )

    await withIsolatedEnv({ AISAAS_HOME_DIR: fakeHome, AISAAS_CONFIG_DIR: join(fakeHome, '.config', 'aisaas') }, async () => {
      const res = await runCli(['next', '--dir', repoDir, '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as LifecycleNextReport
      expect(data.stage).toBe('S3_SANDBOX_QA')
      expect(data.stage_code).toBe('S3')
      expect(data.facts.sandbox_releases_count).toBe(1)
      expect(data.facts.sandbox_walkthrough_passed).toBe(false)
      expect(data.missing_gates.some((g) => g.id === 'sandbox_walkthrough_pending')).toBe(true)
      expect(data.next_options.some((o) => o.command.includes('qa walkthrough --env sandbox'))).toBe(true)
      expect(data.next_options.some((o) => o.command.includes('qa billing --mode sandbox'))).toBe(true)
      expect(data.next_options.some((o) => o.command.includes('qa billing --env sandbox'))).toBe(false)
    })
  })

  it('classifies a project whose sandbox QA graduation scorecard passed for the current sandbox release (no production release yet) as S4_PRODUCTION_LAUNCH', async () => {
    const repoDir = makeTempDir('aisaas-next-s4-')
    const fakeHome = makeTempDir('aisaas-next-home-')

    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'ready-app' }), 'utf8')
    writeFileSync(
      join(repoDir, 'aisaas.config.ts'),
      `export default { projectId: 'ready-app', capabilities: ['seo', 'analytics'] }\n`,
      'utf8',
    )
    writeFileSync(
      join(repoDir, 'wrangler.jsonc'),
      JSON.stringify({ name: 'ready-app', env: { sandbox: { name: 'ready-app-sandbox' } } }, null, 2),
      'utf8',
    )
    mkdirSync(join(repoDir, '.aisaas', 'state'), { recursive: true })
    mkdirSync(join(repoDir, '.aisaas', 'walkthrough'), { recursive: true })
    writeFileSync(join(repoDir, '.aisaas', 'graph.json'), JSON.stringify({ nodes: [] }), 'utf8')
    writeFileSync(
      join(repoDir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify([
        {
          release_id: 'rel-sbx-ready-1',
          project_id: 'ready-app',
          env: 'sandbox',
          commit_sha: 'abc1234',
          build_proof_digest: 'sha256:sbxready1',
          deployed_url: 'https://ready-app-sandbox.workers.dev',
          deployed_at: '2026-12-26T10:00:00Z',
        },
      ]),
      'utf8',
    )
    writeFileSync(
      join(repoDir, '.aisaas', 'walkthrough', 'report.json'),
      JSON.stringify({
        ok: true,
        verdict: 'passed',
        can_proceed: true,
        data: {
          project_id: 'ready-app',
          env: 'sandbox',
          release_id: 'rel-sbx-ready-1',
          commit_sha: 'abc1234',
          build_digest: 'sha256:sbxready1',
          executed_at: '2026-12-26T10:10:00Z',
          verification_scope: 'sandbox_deployed',
          runtime_verified: true,
          browser_verified: true,
          screenshots_count: 2,
          required: 3,
          passed: 3,
          failed: 0,
          deliverable_verified: true,
          distribution_verified: true,
          journeys: [
            { id: 'seo-geo-static-guard', status: 'passed' },
            { id: 'live-smoke', status: 'passed' },
            { id: 'business:export', status: 'passed' },
          ],
          browser_evidence: {
            available: true,
            verdict: 'passed',
            cls_score: 0.01,
            horizontal_overflow_desktop: false,
            horizontal_overflow_mobile: false,
            screenshots: ['.aisaas/walkthrough/desktop-root.png', '.aisaas/walkthrough/mobile-root.png'],
          },
        },
      }),
      'utf8',
    )
    writeFileSync(
      join(repoDir, '.aisaas', 'state', 'deploy-verify-sandbox.json'),
      JSON.stringify({
        ok: true,
        verdict: 'passed',
        can_proceed: true,
        data: {
          project_id: 'ready-app',
          env: 'sandbox',
          release_id: 'rel-sbx-ready-1',
          commit_sha: 'abc1234',
          build_digest: 'sha256:sbxready1',
          executed_at: '2026-12-26T10:05:00Z',
          verification_scope: 'sandbox_deployed',
          runtime_verified: true,
          verified: true,
          health_ok: true,
        },
      }),
      'utf8',
    )

    await withIsolatedEnv({ AISAAS_HOME_DIR: fakeHome, AISAAS_CONFIG_DIR: join(fakeHome, '.config', 'aisaas') }, async () => {
      const res = await runCli(['next', '--dir', repoDir, '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as LifecycleNextReport
      expect(data.stage).toBe('S4_PRODUCTION_LAUNCH')
      expect(data.stage_code).toBe('S4')
      expect(data.facts.sandbox_walkthrough_passed).toBe(true)
      expect(data.facts.sandbox_graduation_ready).toBe(true)
      expect(data.facts.production_releases_count).toBe(0)
      expect(data.graduation_scorecard?.conditions).toHaveLength(7)
      expect(data.graduation_scorecard?.conditions.find((c) => c.id === 'commercial_capability')).toMatchObject({
        applicable: false,
        status: 'not_applicable',
      })
      expect(data.graduation_scorecard?.conditions.find((c) => c.id === 'responsive_ui')?.visual_review_status).toBe(
        'pending_human_review',
      )
      expect(data.satisfied_gates.some((g) => g.id === 'sandbox_qa_passed')).toBe(true)
      expect(data.missing_gates.some((g) => g.id === 'missing_production_domain')).toBe(true)
      expect(data.missing_gates.some((g) => g.id === 'human_visual_review_pending' && g.blocking === false)).toBe(true)
      expect(data.next_options.some((o) => o.command.includes('deploy plan --env production'))).toBe(true)
      // B02: no valid production plan yet -> push is not recommended (plan first)
      expect(data.next_options.some((o) => o.command.includes('deploy push --env production'))).toBe(false)
    })
  })

  it('classifies a production-deployed project with valid production_readback as S5_GROWTH_LOOP and adapts recommendations between solo_local and console_connected', async () => {
    const repoDir = makeTempDir('aisaas-next-s5-')
    const fakeHome = makeTempDir('aisaas-next-home-')

    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'live-app' }), 'utf8')
    writeFileSync(
      join(repoDir, 'aisaas.config.ts'),
      `export default { projectId: 'live-app', domain: 'liveapp.io' }\n`,
      'utf8',
    )
    writeFileSync(
      join(repoDir, 'wrangler.jsonc'),
      JSON.stringify(
        {
          name: 'live-app',
          routes: [{ pattern: 'liveapp.io', custom_domain: true }],
        },
        null,
        2,
      ),
      'utf8',
    )
    mkdirSync(join(repoDir, '.aisaas', 'state'), { recursive: true })
    writeFileSync(
      join(repoDir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify([
        {
          release_id: 'rel-prod-1',
          project_id: 'live-app',
          env: 'production',
          commit_sha: 'def5678',
          build_proof_digest: 'sha256:prod1',
          deployed_url: 'https://liveapp.io',
          deployed_at: '2026-12-26T00:00:00Z',
        },
      ]),
      'utf8',
    )
    writeFileSync(
      join(repoDir, '.aisaas', 'state', 'deploy-verify-production.json'),
      JSON.stringify({
        ok: true,
        verdict: 'passed',
        can_proceed: true,
        data: {
          project_id: 'live-app',
          env: 'production',
          release_id: 'rel-prod-1',
          commit_sha: 'def5678',
          build_digest: 'sha256:prod1',
          executed_at: '2026-12-26T00:05:00Z',
          verification_scope: 'production_readback',
          runtime_verified: true,
          verified: true,
          health_ok: true,
        },
      }),
      'utf8',
    )

    // 1. Solo Local mode
    await withIsolatedEnv({ AISAAS_HOME_DIR: fakeHome, AISAAS_CONFIG_DIR: join(fakeHome, '.config', 'aisaas') }, async () => {
      const soloRes = await runCli(['next', '--dir', repoDir, '--json'])
      expect(soloRes.exitCode).toBe(EXIT_CODES.OK)
      const soloData = JSON.parse(soloRes.stdout).data as LifecycleNextReport
      expect(soloData.stage).toBe('S5_GROWTH_LOOP')
      expect(soloData.stage_code).toBe('S5')
      expect(soloData.mode).toBe('solo_local')
      expect(soloData.facts.has_production_domain).toBe(true)
      expect(soloData.facts.production_domains).toEqual(['liveapp.io'])
      expect(soloData.next_options.some((o) => o.command.includes('growth promote kit'))).toBe(true)
      expect(soloData.next_options.some((o) => o.command.includes('aisaaskit login'))).toBe(true)
    })

    // 2. Console Connected mode (and --offline override back to solo_local)
    await withIsolatedEnv(
      {
        AISAAS_HOME_DIR: fakeHome,
        AISAAS_CONFIG_DIR: join(fakeHome, '.config', 'aisaas'),
        AISAAS_CONSOLE_URL: 'https://console.aisaaskit.app',
        AISAAS_CONSOLE_TOKEN: 'tok_test_123',
      },
      async () => {
        const connectedRes = await runCli(['next', '--dir', repoDir, '--json'])
        expect(connectedRes.exitCode).toBe(EXIT_CODES.OK)
        const connectedData = JSON.parse(connectedRes.stdout).data as LifecycleNextReport
        expect(connectedData.stage).toBe('S5_GROWTH_LOOP')
        expect(connectedData.mode).toBe('console_connected')
        expect(connectedData.console_url).toBe('https://console.aisaaskit.app')
        expect(connectedData.next_options.some((o) => o.command.includes('growth diagnose --project live-app'))).toBe(true)
        expect(connectedData.next_options.some((o) => o.command.includes('growth economics --project live-app'))).toBe(true)

        const offlineRes = await runCli(['next', '--dir', repoDir, '--offline', '--json'])
        expect(offlineRes.exitCode).toBe(EXIT_CODES.OK)
        const offlineData = JSON.parse(offlineRes.stdout).data as LifecycleNextReport
        expect(offlineData.mode).toBe('solo_local')
      },
    )
  })

  it('registers `project guide` alias in schema and help, and highlights `aisaaskit next` in top-level `--help`', async () => {
    const emptyDir = makeTempDir('aisaas-guide-alias-')
    const fakeHome = makeTempDir('aisaas-guide-home-')

    await withIsolatedEnv({ AISAAS_HOME_DIR: fakeHome, AISAAS_CONFIG_DIR: join(fakeHome, '.config', 'aisaas') }, async () => {
      const guideRes = await runCli(['project', 'guide', '--dir', emptyDir, '--json'])
      expect(guideRes.exitCode).toBe(EXIT_CODES.OK)
      const env = CliEnvelopeSchema.parse(JSON.parse(guideRes.stdout))
      expect(env.command_id).toBe('project.guide')
      expect((env.data as LifecycleNextReport).stage).toBe('S0_DISCOVERY')

      const schemaNext = await runCli(['schema', 'next', '--compact', '--json'])
      expect(schemaNext.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(schemaNext.stdout).data.command.id).toBe('base.next')

      const schemaGuide = await runCli(['schema', 'project guide', '--compact', '--json'])
      expect(schemaGuide.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(schemaGuide.stdout).data.command.id).toBe('project.guide')

      const topHelp = await runCli([])
      expect(topHelp.exitCode).toBe(EXIT_CODES.OK)
      expect(topHelp.stdout).toContain('QUICK START')
      expect(topHelp.stdout).toContain('aisaaskit next')
      expect(topHelp.stdout).toContain('discover -> project -> growth | console & ops | game, ml')

      const allHelp = await runCli(['--help', '--all'])
      expect(allHelp.exitCode).toBe(EXIT_CODES.OK)
      expect(allHelp.stdout).toContain(
        'discover -> project init -> project verify -> project deploy push -> project qa walkthrough -> growth diagnose',
      )
    })
  })

  it('identifies the AISaaS platform monorepo as PLATFORM_MONOREPO and routes to Pipeline 2 (`meta next` / `meta gate`)', async () => {
    const monorepoDir = makeTempDir('aisaas-next-platform-')
    const fakeHome = makeTempDir('aisaas-next-home-')
    writeFileSync(
      join(monorepoDir, 'package.json'),
      JSON.stringify({ name: 'aisaas-monorepo', private: true }),
      'utf8',
    )
    mkdirSync(join(monorepoDir, 'packages', 'cli'), { recursive: true })
    mkdirSync(join(monorepoDir, 'packages', 'kit'), { recursive: true })
    mkdirSync(join(monorepoDir, 'skills'), { recursive: true })

    await withIsolatedEnv({ AISAAS_HOME_DIR: fakeHome, AISAAS_CONFIG_DIR: join(fakeHome, '.config', 'aisaas') }, async () => {
      const res = await runCli(['next', '--dir', monorepoDir, '--json'], { cwd: monorepoDir })
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as LifecycleNextReport
      expect(data.stage).toBe('PLATFORM_MONOREPO')
      expect(data.stage_code).toBe('META')
      expect(data.entry_skill).toBe('aisaaskit-platform-evolve')
      expect(data.facts.is_platform_monorepo).toBe(true)
      expect(data.next_options.some((o) => o.command.includes('project adopt'))).toBe(false)
      expect(data.next_options.some((o) => o.command.includes('aisaaskit ops meta next --env production --json'))).toBe(true)
      expect(data.next_options.some((o) => o.command.includes('aisaaskit ops meta gate --dir . --json'))).toBe(true)
      expect(data.next_options.some((o) => o.skill === 'aisaaskit-platform-evolve')).toBe(true)

      const humanRes = await runCli(['next', '--dir', monorepoDir])
      expect(humanRes.exitCode).toBe(EXIT_CODES.OK)
      expect(humanRes.stdout).toContain('AISaaS Next · META Platform Monorepo')
      expect(humanRes.stdout).toContain('Entry Skill: aisaaskit-platform-evolve')
    })
  })

  it('requires valid production release + production_readback before entering S5 (does not jump to S5 from domain+link alone)', async () => {
    const repoDir = makeTempDir('aisaas-next-legacy-live-')
    const fakeHome = makeTempDir('aisaas-next-home-')
    const configDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'apps.json'),
      JSON.stringify({
        schema_version: 1,
        apps: {
          'legacy-prod': {
            app_id: 'legacy-prod',
            local_dir: repoDir,
            updated_at: '2026-12-26T00:00:00Z',
          },
        },
      }),
      'utf8',
    )

    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'legacy-prod' }), 'utf8')
    writeFileSync(
      join(repoDir, 'aisaas.config.ts'),
      `export default {\n  projectId: 'legacy-prod',\n  domains: {\n    sandbox: 'https://sandbox.legacyprod.io',\n    production: 'https://legacyprod.io',\n  },\n}\n`,
      'utf8',
    )
    writeFileSync(
      join(repoDir, 'wrangler.toml'),
      'name = "legacy-prod-api"\n[vars]\nPUBLIC_ORIGIN = "https://legacyprod.io"\n',
      'utf8',
    )
    writeFileSync(
      join(repoDir, 'wrangler.web.toml'),
      'name = "legacy-prod-web"\n[[routes]]\npattern = "www.legacyprod.io"\ncustom_domain = true\n',
      'utf8',
    )

    await withIsolatedEnv({ AISAAS_HOME_DIR: fakeHome, AISAAS_CONFIG_DIR: configDir }, async () => {
      // 1. Without local production release + readback, must NOT enter S5_GROWTH_LOOP
      const unverifiedRes = await runCli(['next', '--dir', repoDir, '--json'], { cwd: repoDir })
      expect(unverifiedRes.exitCode).toBe(EXIT_CODES.OK)
      const unverifiedData = JSON.parse(unverifiedRes.stdout).data as LifecycleNextReport
      expect(unverifiedData.stage).not.toBe('S5_GROWTH_LOOP')
      expect(unverifiedData.facts.project_linked).toBe(true)
      expect(unverifiedData.facts.has_production_domain).toBe(true)
      expect(unverifiedData.facts.wrangler_configs).toContain('wrangler.web.toml')
      expect(unverifiedData.facts.production_domains).toContain('legacyprod.io')
      expect(unverifiedData.facts.production_domains).toContain('www.legacyprod.io')
      expect(unverifiedData.facts.production_readback_verified).toBe(false)

      // 2. With valid production release recorded, still waits in S4 for production_readback
      mkdirSync(join(repoDir, '.aisaas', 'state'), { recursive: true })
      writeFileSync(
        join(repoDir, '.aisaas', 'state', 'releases.json'),
        JSON.stringify([
          {
            release_id: 'rel-legacy-prod-1',
            project_id: 'legacy-prod',
            env: 'production',
            commit_sha: '1122334',
            deployed_url: 'https://legacyprod.io',
            deployed_at: '2026-12-26T00:00:00Z',
          },
        ]),
        'utf8',
      )
      const awaitingReadbackRes = await runCli(['next', '--dir', repoDir, '--json'], { cwd: repoDir })
      const awaitingData = JSON.parse(awaitingReadbackRes.stdout).data as LifecycleNextReport
      expect(awaitingData.stage).toBe('S4_PRODUCTION_LAUNCH')
      expect(awaitingData.missing_gates.some((g) => g.id === 'production_readback_pending')).toBe(true)
      expect(awaitingData.next_options.some((o) => o.command.includes('deploy verify --env production'))).toBe(true)

      // 3. Once matching production_readback passes -> enters S5_GROWTH_LOOP
      writeFileSync(
        join(repoDir, '.aisaas', 'state', 'deploy-verify-production.json'),
        JSON.stringify({
          ok: true,
          verdict: 'passed',
          can_proceed: true,
          data: {
            project_id: 'legacy-prod',
            env: 'production',
            release_id: 'rel-legacy-prod-1',
            commit_sha: '1122334',
            executed_at: '2026-12-26T00:05:00Z',
            verification_scope: 'production_readback',
            runtime_verified: true,
            verified: true,
            health_ok: true,
          },
        }),
        'utf8',
      )
      const verifiedRes = await runCli(['next', '--dir', repoDir, '--json'], { cwd: repoDir })
      const verifiedData = JSON.parse(verifiedRes.stdout).data as LifecycleNextReport
      expect(verifiedData.stage).toBe('S5_GROWTH_LOOP')
      expect(verifiedData.stage_code).toBe('S5')
      expect(verifiedData.facts.production_readback_verified).toBe(true)
    })
  })

  it('does NOT misclassify a linked sandbox incubator site with sandbox releases or placeholder production D1 IDs as S5_GROWTH_LOOP', async () => {
    const fakeHome = makeTempDir('aisaas-next-incubator-home-')
    const configDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(configDir, { recursive: true })

    // Case A: Modern sandbox incubator repo (like jsonldkit/carpentrykit) — has domains.production, linked in apps.json,
    // sandboxReleases > 0, productionReleases === 0, and placeholder prod D1 ID ("prod-incubator-d1")
    const sbxRepo = makeTempDir('aisaas-next-incubator-sbx-')
    writeFileSync(join(sbxRepo, 'package.json'), JSON.stringify({ name: 'incubator-sbx' }), 'utf8')
    writeFileSync(
      join(sbxRepo, 'aisaas.config.ts'),
      `export default { projectId: 'incubator-sbx', domains: { sandbox: 'https://sandbox.incubator.io', production: 'https://incubator.io' } }\n`,
      'utf8',
    )
    writeFileSync(
      join(sbxRepo, 'wrangler.jsonc'),
      JSON.stringify(
        {
          name: 'incubator-sbx',
          env: {
            sandbox: {
              name: 'incubator-sbx-sandbox',
              d1_databases: [{ binding: 'DB', database_name: 'inc-sbx-db', database_id: '738305f8-b2c3-4899-b9cc-03c9af356a33' }],
            },
            production: {
              name: 'incubator-sbx-production',
              d1_databases: [{ binding: 'DB', database_name: 'inc-prod-db', database_id: 'prod-incubator-d1' }],
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )
    mkdirSync(join(sbxRepo, '.aisaas', 'state'), { recursive: true })
    writeFileSync(
      join(sbxRepo, '.aisaas', 'state', 'releases.json'),
      JSON.stringify([{ release_id: 'rel-sbx-1', env: 'sandbox', deployed_url: 'https://incubator-sbx-sandbox.workers.dev' }]),
      'utf8',
    )

    // Case B: Linked repo with zero releases at all, domains.production configured, but placeholder REPLACE_WITH_* D1 ID
    const preBuildRepo = makeTempDir('aisaas-next-incubator-pre-')
    writeFileSync(join(preBuildRepo, 'package.json'), JSON.stringify({ name: 'incubator-pre' }), 'utf8')
    writeFileSync(
      join(preBuildRepo, 'aisaas.config.ts'),
      `export default { projectId: 'incubator-pre', domains: { production: 'https://prebuild.io' } }\n`,
      'utf8',
    )
    writeFileSync(
      join(preBuildRepo, 'wrangler.jsonc'),
      JSON.stringify(
        {
          name: 'incubator-pre',
          env: {
            production: {
              name: 'incubator-pre-production',
              d1_databases: [{ binding: 'DB', database_name: 'pre-prod-db', database_id: 'REPLACE_WITH_PROD_D1_ID' }],
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    writeFileSync(
      join(configDir, 'apps.json'),
      JSON.stringify({
        schema_version: 1,
        apps: {
          'incubator-sbx': { app_id: 'incubator-sbx', local_dir: sbxRepo, updated_at: '2026-12-26T00:00:00Z' },
          'incubator-pre': { app_id: 'incubator-pre', local_dir: preBuildRepo, updated_at: '2026-12-26T00:00:00Z' },
        },
      }),
      'utf8',
    )

    await withIsolatedEnv({ AISAAS_HOME_DIR: fakeHome, AISAAS_CONFIG_DIR: configDir }, async () => {
      const sbxRes = await runCli(['next', '--dir', sbxRepo, '--json'])
      expect(sbxRes.exitCode).toBe(EXIT_CODES.OK)
      const sbxData = JSON.parse(sbxRes.stdout).data as LifecycleNextReport
      expect(sbxData.stage).toBe('S3_SANDBOX_QA')
      expect(sbxData.stage_code).toBe('S3')
      expect(sbxData.facts.project_linked).toBe(true)
      expect(sbxData.facts.has_production_domain).toBe(true)
      expect(sbxData.facts.has_production_placeholder_resources).toBe(true)
      expect(sbxData.facts.sandbox_releases_count).toBe(1)
      expect(sbxData.facts.production_releases_count).toBe(0)

      const preRes = await runCli(['next', '--dir', preBuildRepo, '--json'])
      expect(preRes.exitCode).toBe(EXIT_CODES.OK)
      const preData = JSON.parse(preRes.stdout).data as LifecycleNextReport
      expect(preData.stage).toBe('S2_BUILD_VERIFY')
      expect(preData.stage_code).toBe('S2')
      expect(preData.facts.project_linked).toBe(true)
      expect(preData.facts.has_production_placeholder_resources).toBe(true)
      expect(preData.facts.sandbox_releases_count).toBe(0)
      expect(preData.facts.production_releases_count).toBe(0)
    })
  })

  it('protects home/system directories (even with stray wrangler.jsonc) as S0_DISCOVERY and never recommends `project adopt --dir .`', async () => {
    const fakeHome = makeTempDir('aisaas-next-protected-home-')
    const configDir = join(fakeHome, '.config', 'aisaas')
    // Simulate stray wrangler.jsonc and package.json left directly in $HOME
    writeFileSync(
      join(fakeHome, 'wrangler.jsonc'),
      JSON.stringify({ name: 'stray-home-worker', main: 'index.ts' }, null, 2),
      'utf8',
    )
    writeFileSync(join(fakeHome, 'package.json'), JSON.stringify({ name: 'home-junk' }), 'utf8')

    const savedHome = process.env.HOME
    process.env.HOME = fakeHome
    try {
      await withIsolatedEnv({ AISAAS_HOME_DIR: fakeHome, AISAAS_CONFIG_DIR: configDir }, async () => {
        const res = await runCli(['next', '--dir', fakeHome, '--json'])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const data = JSON.parse(res.stdout).data as LifecycleNextReport
        expect(data.stage).toBe('S0_DISCOVERY')
        expect(data.stage_code).toBe('S0')
        expect(data.project_id).toBeNull()
        expect(data.facts.is_protected_dir).toBe(true)
        expect(data.missing_gates.some((g) => g.label.includes('home/system directory'))).toBe(true)
        expect(data.next_options.some((o) => o.command.includes('project adopt'))).toBe(false)
        expect(data.next_options.some((o) => o.command.includes('discover brief'))).toBe(true)
        expect(data.next_options.some((o) => o.command.includes('project init'))).toBe(true)
        expect(data.next_options.some((o) => o.command.includes('project list'))).toBe(true)
      })
    } finally {
      if (savedHome === undefined) delete process.env.HOME
      else process.env.HOME = savedHome
    }
  })

  it('sanitizes public CLI schema examples so zero hardcoded /root/repos/ paths or internal sites leak externally', async () => {
    const schemaRes = await runCli(['schema', '--all', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(schemaRes.stdout) as { data: { commands: Array<{ id: string; examples?: string[] }> } }
    expect(parsed.data.commands.length).toBeGreaterThanOrEqual(30)
    const leaked = parsed.data.commands.flatMap((cmd) =>
      (cmd.examples ?? [])
        .filter((ex) => /\/root\/repos\/|\b(?:dtcshield|anglecue|launch-lens|listvaro|chaoschemy)\b/i.test(ex))
        .map((ex) => `${cmd.id}: ${ex}`),
    )
    expect(leaked).toEqual([])
  })
})
