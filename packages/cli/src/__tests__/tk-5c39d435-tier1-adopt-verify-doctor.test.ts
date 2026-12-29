import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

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

describe('TK-5c39d43548e0: project adopt --tier1, project verify Tier-1 parity, and doctor Monorepo/alias telemetry', () => {
  describe('1. project adopt --tier1 in git worktree & non-public [assets].directory', () => {
    it('uses --project (and package.json name fallback) instead of worktree dir name, recomputes gaps[] after writing aisaas.lock, and reads wrangler [assets].directory for llms.txt/robots.txt/sitemap.xml', async () => {
      // Simulate a git worktree directory named chaos-geo-1225
      const parent = makeTempDir('aisaas-tk5c39-wt-')
      const dir = join(parent, 'chaos-geo-1225')
      mkdirSync(join(dir, 'site'), { recursive: true })
      mkdirSync(join(dir, 'worker'), { recursive: true })

      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'marble-alchemy', private: true }, null, 2) + '\n',
        'utf8',
      )
      writeFileSync(
        join(dir, 'wrangler.toml'),
        [
          'name = "chaoschemy"',
          'main = "worker/index.js"',
          '',
          '[assets]',
          'directory = "site"',
          '',
          '[env.sandbox]',
          'name = "chaoschemy-sandbox"',
          '',
          '[env.production]',
          'name = "chaoschemy-prod"',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(join(dir, 'worker', 'index.js'), `export default { fetch() { return new Response('/e') } }\n`, 'utf8')
      writeFileSync(join(dir, 'site', 'llms.txt'), '# Chaoschemy\n', 'utf8')
      writeFileSync(join(dir, 'site', 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8')
      writeFileSync(join(dir, 'site', 'sitemap.xml'), '<urlset></urlset>\n', 'utf8')

      // 1a. Explicit --project overrides worktree directory name
      const applyRes = await runCli(
        ['project', 'adopt', '--dir', dir, '--project', 'chaos', '--tier1', '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      expect(applyRes.exitCode, applyRes.stdout).toBe(EXIT_CODES.OK)
      const data = applyRes.result.envelope.data as {
        project_name: string
        gap_count: number
        gaps: Array<{ area: string; message: string }>
        detected: {
          has_lockfile: boolean
          has_aisaas_config: boolean
          has_profile_yaml: boolean
          assets_directory?: string | null
          seo_files?: { llms_txt: boolean; robots_txt: boolean; sitemap_xml: boolean }
        }
      }

      // Must NOT use worktree dir basename "chaos-geo-1225"
      expect(data.project_name).toBe('chaos')
      expect(readFileSync(join(dir, 'aisaas.config.ts'), 'utf8')).toContain(`name: "chaos"`)

      // gaps[] must be recomputed AFTER writing aisaas.lock, aisaas.config.ts, .aisaas/profile.yaml
      expect(data.detected.has_lockfile).toBe(true)
      expect(data.gaps.some((g) => g.area === 'lockfile')).toBe(false)
      expect(data.gaps.some((g) => g.area === 'config')).toBe(false)
      expect(data.gaps.some((g) => g.area === 'profile')).toBe(false)
      expect(data.gap_count).toBe(data.gaps.length)

      // [assets].directory = "site" has llms.txt, robots.txt, sitemap.xml -> zero seo_geo gaps
      expect(data.detected.assets_directory).toBe('site')
      expect(data.detected.seo_files).toEqual({
        llms_txt: true,
        robots_txt: true,
        sitemap_xml: true,
      })
      expect(data.gaps.some((g) => g.area === 'seo_geo')).toBe(false)

      // 1b. Without --project on a fresh worktree dir, falls back to package.json name ("marble-alchemy"), not worktree basename
      const freshParent = makeTempDir('aisaas-tk5c39-wt-pkg-')
      const freshDir = join(freshParent, 'chaos-geo-1225')
      mkdirSync(freshDir, { recursive: true })
      writeFileSync(
        join(freshDir, 'package.json'),
        JSON.stringify({ name: 'marble-alchemy', private: true }, null, 2) + '\n',
        'utf8',
      )
      const dryPkgRes = await runCli(
        ['project', 'adopt', '--dir', freshDir, '--tier1', '--dry-run', '--json'],
        { cwd: freshDir, disableTelemetry: true },
      )
      expect(dryPkgRes.exitCode).toBe(EXIT_CODES.OK)
      const dryPkgData = dryPkgRes.result.envelope.data as { project_name: string }
      expect(dryPkgData.project_name).toBe('marble-alchemy')
    })

    it('reports missing robots.txt / sitemap.xml / llms.txt against wrangler [assets].directory when absent', async () => {
      const dir = makeTempDir('aisaas-tk5c39-assets-missing-')
      mkdirSync(join(dir, 'dist'), { recursive: true })
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify({ name: 'demo', assets: { directory: './dist' } }, null, 2),
        'utf8',
      )
      writeFileSync(join(dir, 'dist', 'llms.txt'), '# Demo\n', 'utf8')

      const res = await runCli(['project', 'adopt', '--dir', dir, '--tier1', '--dry-run', '--json'], {
        cwd: dir,
        disableTelemetry: true,
      })
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = res.result.envelope.data as {
        gaps: Array<{ area: string; message: string }>
        detected: {
          assets_directory?: string | null
          seo_files?: { llms_txt: boolean; robots_txt: boolean; sitemap_xml: boolean }
        }
      }
      expect(data.detected.assets_directory).toBe('dist')
      expect(data.detected.seo_files).toEqual({
        llms_txt: true,
        robots_txt: false,
        sitemap_xml: false,
      })
      expect(data.gaps.some((g) => g.message.includes('llms.txt'))).toBe(false)
      expect(data.gaps.some((g) => g.message.includes('dist/robots.txt'))).toBe(true)
      expect(data.gaps.some((g) => g.message.includes('dist/sitemap.xml'))).toBe(true)
    })
  })

  describe('2. project verify respects adoption_tier: tier1 for legacy non-defineTracking scripts', () => {
    it('downgrades undeclared custom events to warning (never exit 7) even under --strict when aisaas.lock declares adoption_tier: tier1', async () => {
      const dir = makeTempDir('aisaas-tk5c39-verify-tier1-')
      mkdirSync(join(dir, 'site'), { recursive: true })
      mkdirSync(join(dir, '.aisaas'), { recursive: true })

      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify(
          {
            name: 'chaoschemy',
            private: true,
            dependencies: {
              '@aisaaskit/core': '^0.3.34',
              '@aisaaskit/kit': '^0.3.34',
            },
          },
          null,
          2,
        ),
        'utf8',
      )
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        [
          `export default {`,
          `  projectId: 'chaos',`,
          `  name: 'chaos',`,
          `  adoptionTier: 'tier1',`,
          `  wranglerConfig: 'wrangler.toml',`,
          `  trackingFile: 'site/analytics.js',`,
          `} as const`,
          ``,
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, '.aisaas', 'profile.yaml'),
        [
          'project_id: chaos',
          'adoption_tier: tier1',
          'autonomy_level: A2',
          'funnels:',
          '  - id: primary',
          '    steps:',
          '      - landing_view',
          '      - game_start',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'aisaas.lock'),
        [
          'lock_version: 1',
          'cli_version: 0.3.34',
          'sdk_version: 0.3.34',
          'template: adopted-tier1',
          'adoption_tier: tier1',
          'project_id: chaos',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'wrangler.toml'),
        [
          'name = "chaoschemy"',
          '[env.sandbox]',
          'name = "chaoschemy-sandbox"',
          '[env.production]',
          'name = "chaoschemy-prod"',
          '',
        ].join('\n'),
        'utf8',
      )
      // Legacy non-defineTracking script with same-origin /e collector and 2 partial events
      writeFileSync(
        join(dir, 'site', 'analytics.js'),
        [
          `export const ALLOWED_EVENTS = new Set(['landing_view', 'page_view'])`,
          `export function sendEvent(name) {`,
          `  return fetch('/e', { method: 'POST', body: JSON.stringify({ event: name }) })`,
          `}`,
          '',
        ].join('\n'),
        'utf8',
      )
      // Legacy game script emitting custom events not in ALLOWED_EVENTS
      writeFileSync(
        join(dir, 'site', 'game.js'),
        [
          `trackEvent('game_start')`,
          `trackEvent('level_complete')`,
          `trackEvent('solver_step_click')`,
          '',
        ].join('\n'),
        'utf8',
      )

      const verifyRes = await runCli(
        ['project', 'verify', '--dir', dir, '--strict', '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      const verifyData = verifyRes.result.envelope.data as {
        passed: boolean
        checks: Array<{ id: string; passed: boolean; message: string; details?: Record<string, unknown> }>
      }
      const parityCheck = verifyData.checks.find((c) => c.id === 'tracking.event_parity')
      expect(parityCheck?.passed).toBe(true)
      expect(parityCheck?.message).toMatch(/tier-?1/i)
      expect(parityCheck?.details?.legacy_tracking_mode).toBe(true)
      expect(parityCheck?.details?.same_origin_e_or_1p_detected).toBe(true)
      const funnelCheck = verifyData.checks.find((c) => c.id === 'graph.funnel_tracking_consistency')
      expect(funnelCheck?.passed).toBe(true)
      expect(funnelCheck?.details?.downgraded_to_warning).toBe(true)
      // Only non-tracking check in this minimal fixture would be seo.geo_guards; zero tracking/funnel/manifest failures
      const nonSeoFailed = verifyData.checks.filter((c) => !c.passed && c.id !== 'seo.geo_guards')
      expect(nonSeoFailed).toEqual([])
    })
  })

  describe('3. doctor AISAAS_API_TOKEN alias & Monorepo Wrangler discovery', () => {
    it('recognizes AISAAS_API_TOKEN as a valid 1P telemetry token alias in env check and doctor', async () => {
      const dir = makeTempDir('aisaas-tk5c39-api-token-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      mkdirSync(join(dir, '.aisaas'), { recursive: true })

      writeFileSync(join(dir, 'aisaas.config.ts'), `export default { projectId: 'nts', name: 'NTS' }\n`, 'utf8')
      writeFileSync(join(dir, '.aisaas', 'profile.yaml'), 'project_id: nts\nautonomy_level: A2\n', 'utf8')
      writeFileSync(join(dir, 'aisaas.lock'), 'lock_version: 1\nproject_id: nts\n', 'utf8')
      writeFileSync(join(dir, 'server', 'index.ts'), `export const route = '/e'\n// AISAAS_API_TOKEN\n`, 'utf8')
      writeFileSync(
        join(dir, 'wrangler.toml'),
        [
          'name = "nts"',
          '[env.production]',
          'name = "nts-prod"',
          '[env.production.vars]',
          'AISAAS_DASHBOARD_URL = "https://console.aisaaskit.app"',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(join(dir, '.dev.vars.production'), 'AISAAS_API_TOKEN=tok_legacy_1p_secret\n', 'utf8')

      const docRes = await runCli(
        ['doctor', '--scope', 'telemetry', '--env', 'production', '--dir', dir, '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      expect(docRes.exitCode, docRes.stdout).toBe(EXIT_CODES.OK)
      const docData = docRes.result.envelope.data as {
        healthy: boolean
        checks: Array<{ name: string; ok: boolean; detail: string }>
        details: { telemetry: { readiness: { ready: boolean; dashboard_token_keys_found: string[] } } }
      }
      expect(docData.healthy).toBe(true)
      expect(docData.details.telemetry.readiness.ready).toBe(true)
      expect(docData.details.telemetry.readiness.dashboard_token_keys_found).toContain('AISAAS_API_TOKEN')
      expect(docData.checks.find((c) => c.name === 'telemetry_readiness')?.detail).toContain('AISAAS_API_TOKEN')
    })

    it('discovers Wrangler config in Monorepo subdirectories (apps/*/wrangler.* and infra/*/wrangler.*) and via wranglerConfig in aisaas.config.ts', async () => {
      // Case A: Monorepo apps/api/wrangler.toml without root wrangler.toml
      const monoDir = makeTempDir('aisaas-tk5c39-monorepo-')
      mkdirSync(join(monoDir, 'apps', 'api', 'src'), { recursive: true })
      mkdirSync(join(monoDir, '.aisaas'), { recursive: true })

      writeFileSync(join(monoDir, 'aisaas.config.ts'), `export default { projectId: 'anglecue', name: 'AngleCue' }\n`, 'utf8')
      writeFileSync(join(monoDir, '.aisaas', 'profile.yaml'), 'project_id: anglecue\nautonomy_level: A2\n', 'utf8')
      writeFileSync(join(monoDir, 'aisaas.lock'), 'lock_version: 1\nproject_id: anglecue\n', 'utf8')
      writeFileSync(
        join(monoDir, 'apps', 'api', 'wrangler.toml'),
        [
          'name = "anglecue-api"',
          '[env.production]',
          'name = "anglecue-api-prod"',
          '[env.production.vars]',
          'AISAAS_DASHBOARD_URL = "https://console.aisaaskit.app"',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(join(monoDir, 'apps', 'api', 'src', 'index.ts'), `export const path = '/e'\n`, 'utf8')
      writeFileSync(join(monoDir, 'apps', 'api', '.dev.vars.production'), 'AISAAS_API_TOKEN=tok_anglecue_prod\n', 'utf8')

      const docRes = await runCli(
        ['doctor', '--env', 'production', '--dir', monoDir, '--json'],
        { cwd: monoDir, disableTelemetry: true },
      )
      expect(docRes.exitCode, docRes.stdout).toBe(EXIT_CODES.OK)
      const docData = docRes.result.envelope.data as {
        healthy: boolean
        checks: Array<{ name: string; ok: boolean; detail: string }>
        details: { telemetry: { wrangler_found: boolean; readiness: { ready: boolean; required: boolean } } }
      }
      expect(docData.healthy).toBe(true)
      expect(docData.details.telemetry.wrangler_found).toBe(true)
      expect(docData.details.telemetry.readiness.required).toBe(true)
      expect(docData.details.telemetry.readiness.ready).toBe(true)
      const telCheck = docData.checks.find((c) => c.name === 'telemetry_readiness')
      expect(telCheck?.detail).not.toContain('No wrangler config detected')
      expect(telCheck?.detail).toContain('AISAAS_API_TOKEN')

      // Case B: infra/worker/wrangler.jsonc referenced via wranglerConfig in aisaas.config.ts
      const infraDir = makeTempDir('aisaas-tk5c39-infra-')
      mkdirSync(join(infraDir, 'infra', 'worker'), { recursive: true })
      writeFileSync(
        join(infraDir, 'aisaas.config.ts'),
        `export default { projectId: 'infra-app', wranglerConfig: 'infra/worker/wrangler.jsonc' }\n`,
        'utf8',
      )
      writeFileSync(
        join(infraDir, 'infra', 'worker', 'wrangler.jsonc'),
        JSON.stringify({ name: 'infra-worker', env: { production: { name: 'infra-prod' } } }, null, 2),
        'utf8',
      )
      const infraDoc = await runCli(
        ['doctor', '--scope', 'telemetry', '--env', 'production', '--dir', infraDir, '--json'],
        { cwd: infraDir, disableTelemetry: true },
      )
      expect(infraDoc.exitCode).toBe(EXIT_CODES.OK)
      const infraData = infraDoc.result.envelope.data as {
        details: { telemetry: { wrangler_found: boolean } }
      }
      expect(infraData.details.telemetry.wrangler_found).toBe(true)
    })

    it('verifies remote Worker AISAAS_API_TOKEN secret when doctor --remote is run without local .dev.vars', async () => {
      const dir = makeTempDir('aisaas-tk5c39-doctor-remote-secret-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      mkdirSync(join(dir, '.aisaas'), { recursive: true })

      writeFileSync(join(dir, 'aisaas.config.ts'), `export default { projectId: 'wac', name: 'WAC' }\n`, 'utf8')
      writeFileSync(join(dir, '.aisaas', 'profile.yaml'), 'project_id: wac\nautonomy_level: A2\n', 'utf8')
      writeFileSync(join(dir, 'aisaas.lock'), 'lock_version: 1\nproject_id: wac\n', 'utf8')
      writeFileSync(join(dir, 'server', 'index.ts'), `export const route = '/e'\n`, 'utf8')
      writeFileSync(
        join(dir, 'wrangler.toml'),
        [
          'name = "wac"',
          '[env.production]',
          'name = "wac-prod"',
          '[env.production.vars]',
          'AISAAS_DASHBOARD_URL = "https://console.aisaaskit.app"',
          '',
        ].join('\n'),
        'utf8',
      )

      // Fake wrangler binary returning AISAAS_API_TOKEN in remote Worker secrets
      const fakeWrangler = join(dir, 'fake-wrangler.sh')
      writeFileSync(
        fakeWrangler,
        `#!/bin/sh\necho '[{"name":"AISAAS_API_TOKEN","type":"secret_text"}]'\n`,
        'utf8',
      )
      chmodSync(fakeWrangler, 0o755)

      const prevBin = process.env.AISAAS_WRANGLER_BIN
      const prevUrl = process.env.AISAAS_CONTROL_URL
      const prevToken = process.env.AISAAS_CONTROL_TOKEN
      process.env.AISAAS_WRANGLER_BIN = fakeWrangler
      process.env.AISAAS_CONTROL_URL = 'http://127.0.0.1:9'
      process.env.AISAAS_CONTROL_TOKEN = 'tok_doctor_remote_test'
      try {
        const res = await runCli(
          ['doctor', '--scope', 'telemetry', '--env', 'production', '--remote', '--dir', dir, '--json'],
          { cwd: dir, disableTelemetry: true },
        )
        expect(res.exitCode, res.stdout).toBe(EXIT_CODES.OK)
        const data = res.result.envelope.data as {
          healthy: boolean
          checks: Array<{ name: string; ok: boolean; detail: string }>
          details: {
            telemetry: {
              readiness: {
                ready: boolean
                remote_secrets_checked: boolean
                dashboard_token_keys_found: string[]
              }
            }
          }
        }
        expect(data.healthy).toBe(true)
        expect(data.details.telemetry.readiness.remote_secrets_checked).toBe(true)
        expect(data.details.telemetry.readiness.ready).toBe(true)
        expect(data.details.telemetry.readiness.dashboard_token_keys_found).toContain('AISAAS_API_TOKEN')
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
        if (prevUrl === undefined) delete process.env.AISAAS_CONTROL_URL
        else process.env.AISAAS_CONTROL_URL = prevUrl
        if (prevToken === undefined) delete process.env.AISAAS_CONTROL_TOKEN
        else process.env.AISAAS_CONTROL_TOKEN = prevToken
      }
    })
  })
})
