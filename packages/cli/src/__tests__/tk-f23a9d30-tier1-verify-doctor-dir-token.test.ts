import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

describe('TK-f23a9d3051e3: Tier-1 project verify parity/capabilities, guest billing, doctor DIR_NOT_FOUND, and local AISAAS_API_TOKEN', () => {
  describe('1. project verify on Tier-1 & adopted legacy sites', () => {
    it('passes tracking_parity, capability.analytics, and capability.seo for Tier-1 site (chaos-style) without profile.yaml capabilities duplication', async () => {
      const dir = makeTempDir('aisaas-tkf23a-chaos-')
      mkdirSync(join(dir, 'site'), { recursive: true })
      mkdirSync(join(dir, 'infra', 'site-worker'), { recursive: true })
      mkdirSync(join(dir, '.aisaas'), { recursive: true })

      writeFileSync(
        join(dir, 'aisaas.lock'),
        [
          'lock_version: 1',
          'cli_version: 0.4.0',
          'sdk_version: 0.4.0',
          'template: adopted-tier1',
          'adoption_tier: tier1',
          'project_id: chaos',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        [
          'export default {',
          "  projectId: 'chaos',",
          "  name: 'Chaoschemy',",
          "  adoptionTier: 'tier1',",
          "  capabilities: ['analytics', 'seo'],",
          "  trackingFile: 'site/analytics.js',",
          "  workerConfig: 'infra/site-worker/wrangler.toml',",
          '} as const',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, '.aisaas', 'profile.yaml'),
        [
          'project_id: chaos',
          'adoption_tier: tier1',
          'funnels:',
          '  - id: core_play_funnel',
          '    events: [page_view, game_start, game_complete]',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'infra', 'site-worker', 'wrangler.toml'),
        [
          'name = "chaoschemy"',
          '[vars]',
          'AISAAS_DASHBOARD_URL = "https://console.aisaaskit.app"',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'site', 'analytics.js'),
        [
          "const ALLOWED = new Set(['page_view'])",
          "export function send(e) { return fetch('/e', { method: 'POST', body: JSON.stringify({ event: e }) }) }",
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'site', 'game.js'),
        ["trackEvent('game_start')", "trackEvent('game_complete')", ''].join('\n'),
        'utf8',
      )
      writeFileSync(join(dir, 'site', 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8')
      writeFileSync(join(dir, 'site', 'sitemap.xml'), '<urlset></urlset>\n', 'utf8')

      const res = await runCli(['project', 'verify', '--dir', dir, '--strict', '--json'], {
        cwd: dir,
        disableTelemetry: true,
      })
      const data = res.result.envelope.data as {
        tracking_parity: { passed: boolean; legacy_tracking_mode?: boolean }
        checks: Array<{ id: string; passed: boolean; message: string; details?: Record<string, unknown> }>
      }

      expect(data.tracking_parity.passed).toBe(true)
      expect(data.tracking_parity.legacy_tracking_mode).toBe(true)
      expect(data.checks.find((c) => c.id === 'tracking.event_parity')?.passed).toBe(true)
      expect(data.checks.find((c) => c.id === 'graph.funnel_tracking_consistency')?.passed).toBe(true)
      expect(data.checks.find((c) => c.id === 'capability.analytics')?.passed).toBe(true)
      expect(data.checks.find((c) => c.id === 'capability.seo')?.passed).toBe(true)
    })

    it('recognizes template: adopted in aisaas.lock (nts/cc-style) so funnel_tracking_consistency and capability.analytics/seo pass without exit 7', async () => {
      const dir = makeTempDir('aisaas-tkf23a-nts-')
      mkdirSync(join(dir, 'src'), { recursive: true })
      mkdirSync(join(dir, 'public'), { recursive: true })
      mkdirSync(join(dir, '.aisaas'), { recursive: true })

      writeFileSync(
        join(dir, 'aisaas.lock'),
        [
          'lock_version: 1',
          'cli_version: 0.3.30',
          'sdk_version: 0.3.30',
          'template: adopted',
          'project_id: nts',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        [
          'export default {',
          "  projectId: 'nts',",
          "  name: 'Name Tracing Sheets',",
          "  capabilities: ['analytics', 'seo'],",
          "  trackingFile: 'src/index.js',",
          "  workerConfig: 'wrangler.toml',",
          '} as const',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, '.aisaas', 'profile.yaml'),
        [
          'project_id: nts',
          'funnels:',
          '  - id: core_tracing_funnel',
          '    events: [page_view, tool_started, tool_completed, export_clicked]',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'wrangler.toml'),
        [
          'name = "nts"',
          'main = "src/index.js"',
          '[vars]',
          'AISAAS_DASHBOARD_URL = "https://console.aisaaskit.app"',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'src', 'index.js'),
        [
          'export default {',
          "  async fetch(req, env) { if (new URL(req.url).pathname === '/e') return new Response(env.AISAAS_API_TOKEN ? 'ok' : 'no'); return new Response('hi') }",
          '}',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(join(dir, 'public', 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8')

      const res = await runCli(['project', 'verify', '--dir', dir, '--strict', '--json'], {
        cwd: dir,
        disableTelemetry: true,
      })
      const data = res.result.envelope.data as {
        checks: Array<{ id: string; passed: boolean; message: string }>
      }

      expect(data.checks.find((c) => c.id === 'graph.funnel_tracking_consistency')?.passed).toBe(true)
      expect(data.checks.find((c) => c.id === 'tracking.event_parity')?.passed).toBe(true)
      expect(data.checks.find((c) => c.id === 'capability.analytics')?.passed).toBe(true)
      expect(data.checks.find((c) => c.id === 'capability.seo')?.passed).toBe(true)
    })

    it('allows guest-checkout billing without auth on Tier-1 Paddle sites (wac-style)', async () => {
      const dir = makeTempDir('aisaas-tkf23a-wac-')
      mkdirSync(join(dir, 'src'), { recursive: true })
      mkdirSync(join(dir, 'public'), { recursive: true })
      mkdirSync(join(dir, '.aisaas'), { recursive: true })

      writeFileSync(
        join(dir, 'aisaas.lock'),
        ['lock_version: 1', 'template: adopted-tier1', 'adoption_tier: tier1', 'project_id: wac', ''].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        [
          'export default {',
          "  projectId: 'wac',",
          "  name: 'Winter Arc Contract',",
          "  adoptionTier: 'tier1',",
          "  capabilities: ['analytics', 'seo', 'billing'],",
          "  trackingFile: 'src/index.js',",
          "  workerConfig: 'wrangler.toml',",
          '} as const',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, '.aisaas', 'profile.yaml'),
        ['project_id: wac', 'adoption_tier: tier1', 'capabilities:', '  - analytics', '  - seo', '  - billing', ''].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'wrangler.toml'),
        [
          'name = "wac"',
          'main = "src/index.js"',
          '[vars]',
          'PACK_CHECKOUT = "https://pay.paddle.com/checkout/wac"',
          'AISAAS_DASHBOARD_URL = "https://console.aisaaskit.app"',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'src', 'index.js'),
        "export default { fetch() { return new Response('/e paddle webhook') } }\n",
        'utf8',
      )
      writeFileSync(join(dir, 'public', 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8')

      const res = await runCli(['project', 'verify', '--dir', dir, '--json'], {
        cwd: dir,
        disableTelemetry: true,
      })
      const data = res.result.envelope.data as {
        checks: Array<{ id: string; passed: boolean; message: string; details?: Record<string, unknown> }>
      }
      const billingCheck = data.checks.find((c) => c.id === 'capability.billing')
      expect(billingCheck?.passed).toBe(true)
      expect(billingCheck?.message).not.toContain("requires 'auth'")
      expect(billingCheck?.details?.guest_checkout_mode).toBe(true)
      expect(data.checks.find((c) => c.id === 'capability.analytics')?.passed).toBe(true)
      expect(data.checks.find((c) => c.id === 'capability.seo')?.passed).toBe(true)
    })
  })

  describe('2. doctor --dir validates directory existence and returns DIR_NOT_FOUND with apps.json hints', () => {
    it('returns ok=false and DIR_NOT_FOUND with similar registered path from apps.json when --dir does not exist', async () => {
      const cfgDir = makeTempDir('aisaas-tkf23a-cfg-')
      const realRepo = makeTempDir('aisaas-tkf23a-launch-lens-')
      writeFileSync(
        join(cfgDir, 'apps.json'),
        JSON.stringify(
          {
            schema_version: 1,
            scan_roots: [],
            apps: {
              anglecue: {
                app_id: 'anglecue',
                name: 'AngleCue',
                local_dir: realRepo,
              },
            },
          },
          null,
          2,
        ),
        'utf8',
      )

      const missingDir = join(cfgDir, 'nonexistent', 'anglecue')
      const prevCfgDir = process.env.AISAAS_CONFIG_DIR
      process.env.AISAAS_CONFIG_DIR = cfgDir
      try {
        const res = await runCli(['doctor', '--dir', missingDir, '--json'], {
          cwd: cfgDir,
          disableTelemetry: true,
        })
        expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
        expect(res.result.envelope.ok).toBe(false)
        expect(res.result.envelope.error?.code).toBe('DIR_NOT_FOUND')
        expect(res.result.envelope.error?.reason).toContain(realRepo)
        const details = res.result.envelope.error?.details as {
          dir: string
          suggestions: Array<{ app_id: string; local_dir: string; exists: boolean }>
        }
        expect(details.suggestions).toEqual([
          { app_id: 'anglecue', local_dir: realRepo, exists: true },
        ])
      } finally {
        if (prevCfgDir === undefined) delete process.env.AISAAS_CONFIG_DIR
        else process.env.AISAAS_CONFIG_DIR = prevCfgDir
      }
    })
  })

  describe('3. doctor telemetry_readiness recognizes AISAAS_API_TOKEN locally in .dev.vars and .env', () => {
    it('passes telemetry_readiness locally when single-env site stores AISAAS_API_TOKEN in .dev.vars or .env', async () => {
      for (const envFile of ['.dev.vars', '.env']) {
        const dir = makeTempDir(`aisaas-tkf23a-tel-${envFile.replace(/\W/g, '')}-`)
        mkdirSync(join(dir, 'src'), { recursive: true })
        mkdirSync(join(dir, '.aisaas'), { recursive: true })

        writeFileSync(join(dir, 'aisaas.config.ts'), `export default { projectId: 'nts', name: 'NTS' }\n`, 'utf8')
        writeFileSync(join(dir, '.aisaas', 'profile.yaml'), 'project_id: nts\n', 'utf8')
        writeFileSync(join(dir, 'aisaas.lock'), 'lock_version: 1\ntemplate: adopted\nproject_id: nts\n', 'utf8')
        writeFileSync(
          join(dir, 'wrangler.toml'),
          [
            'name = "nts"',
            'main = "src/index.js"',
            '[vars]',
            'AISAAS_DASHBOARD_URL = "https://console.aisaaskit.app"',
            '',
          ].join('\n'),
          'utf8',
        )
        writeFileSync(
          join(dir, 'src', 'index.js'),
          "export default { fetch(req, env) { return new Response(env.AISAAS_API_TOKEN ? '/e' : '') } }\n",
          'utf8',
        )
        writeFileSync(join(dir, envFile), 'AISAAS_API_TOKEN=tok_local_alias_secret\n', 'utf8')

        const res = await runCli(
          ['doctor', '--scope', 'telemetry', '--env', 'production', '--dir', dir, '--json'],
          { cwd: dir, disableTelemetry: true },
        )
        expect(res.exitCode, `${envFile}: ${res.stdout}`).toBe(EXIT_CODES.OK)
        const data = res.result.envelope.data as {
          healthy: boolean
          checks: Array<{ name: string; ok: boolean; detail: string }>
          details: { telemetry: { readiness: { ready: boolean; dashboard_token_keys_found: string[] } } }
        }
        expect(data.healthy).toBe(true)
        expect(data.details.telemetry.readiness.ready).toBe(true)
        expect(data.details.telemetry.readiness.dashboard_token_keys_found).toContain('AISAAS_API_TOKEN')
        expect(data.checks.find((c) => c.name === 'telemetry_readiness')?.detail).toContain('AISAAS_API_TOKEN')
      }
    })
  })
})
