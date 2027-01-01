import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { auditHtmlDocument, auditProjectSeoGeo } from '../services/project/seo-audit.js'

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

function scaffoldWorkerSsrProject(dir: string, htmlTitle: string): void {
  mkdirSync(join(dir, 'worker'), { recursive: true })
  mkdirSync(join(dir, 'public'), { recursive: true })
  writeFileSync(
    join(dir, 'wrangler.toml'),
    [
      'name = "anglecue-fixture"',
      'main = "worker/index.js"',
      '[assets]',
      'directory = "./public"',
      '',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(
    join(dir, 'worker', 'index.js'),
    'export default { async fetch() { return new Response("ok") } }\n',
    'utf8',
  )
  writeFileSync(
    join(dir, 'public', 'index.html'),
    [
      '<!doctype html>',
      '<html lang="en"><head>',
      `<title>${htmlTitle}</title>`,
      '<meta name="description" content="Fast creator tools for TikTok Shop hooks and buyer questions." />',
      '<link rel="canonical" href="https://anglecue.app/" />',
      '</head><body><h1>AngleCue Tools</h1><p>Fast zero-login creator tools.</p></body></html>',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(join(dir, 'public', 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8')
  writeFileSync(join(dir, 'public', 'sitemap.xml'), '<urlset></urlset>\n', 'utf8')
  writeFileSync(join(dir, 'public', 'llms.txt'), '# AngleCue\n\n- [Home](https://anglecue.app/)\n', 'utf8')
}

describe('TK-a8ed44522f57: seo.title_budget visible decoded length & Tier-1 auth/ai/mcp_server downgrade', () => {
  describe('1. seo.title_budget & smoke.title judge by decoded visible length <= 60', () => {
    it('PASSES when &amp; decoded length is exactly 60 (raw_escaped=64) and records raw_escaped_length in details', () => {
      // Exact AngleCue title: decoded = 60 chars, raw_escaped with &amp; = 64 chars
      const rawHtmlTitle = 'AngleCue: Free TikTok Shop Tools for Buyer Questions &amp; Hooks'
      expect(rawHtmlTitle.length).toBe(64)
      expect(rawHtmlTitle.replace('&amp;', '&').length).toBe(60)

      const dir = makeTempDir('aisaas-title-60-amp-')
      scaffoldWorkerSsrProject(dir, rawHtmlTitle)

      const report = auditProjectSeoGeo(dir)
      const check = report.checks.find((c) => c.id === 'seo.title_budget')
      expect(check).toBeDefined()
      expect(check?.passed).toBe(true)
      expect(check?.details?.decoded_length).toBe(60)
      expect(check?.details?.raw_escaped_length).toBe(64)

      const words = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
      const live = auditHtmlDocument(
        `<!doctype html><html><head><title>${rawHtmlTitle}</title><link rel="canonical" href="https://anglecue.app/" /></head><body><h1>AngleCue</h1><p>${words}</p></body></html>`,
        { url: 'https://anglecue.app/', statusCode: 200 },
      )
      const liveCheck = live.checks.find((c) => c.id === 'smoke.title')
      expect(liveCheck?.passed).toBe(true)
      expect(liveCheck?.details?.decoded_length).toBe(60)
      expect(liveCheck?.details?.raw_escaped_length).toBe(64)
    })

    it('FAILS when &amp; decoded length is 61 (raw_escaped=65)', () => {
      const rawHtmlTitle61 = 'AngleCue: Free TikTok Shop Tools for Buyer Questions &amp; Hooks!'
      expect(rawHtmlTitle61.length).toBe(65)
      expect(rawHtmlTitle61.replace('&amp;', '&').length).toBe(61)

      const dir = makeTempDir('aisaas-title-61-amp-')
      scaffoldWorkerSsrProject(dir, rawHtmlTitle61)

      const report = auditProjectSeoGeo(dir)
      const check = report.checks.find((c) => c.id === 'seo.title_budget')
      expect(check).toBeDefined()
      expect(check?.passed).toBe(false)
      expect(check?.details?.decoded_length).toBe(61)
      expect(check?.details?.raw_escaped_length).toBe(65)

      const words = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
      const live = auditHtmlDocument(
        `<!doctype html><html><head><title>${rawHtmlTitle61}</title><link rel="canonical" href="https://anglecue.app/" /></head><body><h1>AngleCue</h1><p>${words}</p></body></html>`,
        { url: 'https://anglecue.app/', statusCode: 200 },
      )
      const liveCheck = live.checks.find((c) => c.id === 'smoke.title')
      expect(liveCheck?.passed).toBe(false)
      expect(liveCheck?.details?.decoded_length).toBe(61)
      expect(liveCheck?.details?.raw_escaped_length).toBe(65)
    })
  })

  describe('2. verify.ts Tier-1 capability.auth / capability.ai / capability.mcp_server downgrade to warn', () => {
    it('downgrades missing full-stack template paths for auth, ai, and mcp-server to non-blocking warn on adoption_tier: tier1', async () => {
      const dir = makeTempDir('aisaas-tier1-cap-warn-')
      mkdirSync(join(dir, 'worker'), { recursive: true })
      mkdirSync(join(dir, 'public'), { recursive: true })
      mkdirSync(join(dir, '.aisaas'), { recursive: true })

      writeFileSync(
        join(dir, 'aisaas.lock'),
        [
          'lock_version: 1',
          'template: adopted-tier1',
          'adoption_tier: tier1',
          'project_id: legacy-anglecue',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        [
          'export default {',
          "  projectId: 'legacy-anglecue',",
          "  name: 'Legacy AngleCue',",
          "  adoptionTier: 'tier1',",
          "  capabilities: ['analytics', 'seo', 'billing', 'auth', 'ai', 'mcp-server'],",
          "  trackingFile: 'worker/events.js',",
          "  workerConfig: 'wrangler.toml',",
          '} as const',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, '.aisaas', 'profile.yaml'),
        [
          'project_id: legacy-anglecue',
          'adoption_tier: tier1',
          'funnels:',
          '  - id: core',
          '    events: [page_view, tool_started]',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'wrangler.toml'),
        [
          'name = "legacy-anglecue"',
          'main = "worker/index.js"',
          '[vars]',
          'AISAAS_DASHBOARD_URL = "https://console.aisaaskit.app"',
          'PADDLE_PRO_API_KEY = "configured"',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'worker', 'events.js'),
        "export function send() { return fetch('/e', { method: 'POST' }) }\n",
        'utf8',
      )
      writeFileSync(
        join(dir, 'worker', 'index.js'),
        'export default { async fetch() { return new Response("paddle checkout /e") } }\n',
        'utf8',
      )
      writeFileSync(join(dir, 'public', 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8')

      const res = await runCli(['project', 'verify', '--dir', dir, '--json'], {
        cwd: dir,
        disableTelemetry: true,
      })
      const data = res.result.envelope.data as {
        checks: Array<{
          id: string
          passed: boolean
          status: string
          message: string
          details?: Record<string, unknown>
        }>
      }

      for (const capId of ['capability.auth', 'capability.ai', 'capability.mcp_server']) {
        const check = data.checks.find((c) => c.id === capId)
        expect(check, `expected check ${capId}`).toBeDefined()
        expect(check?.passed).toBe(true)
        expect(check?.status).toBe('warn')
        expect(check?.message).toMatch(/Tier-1/i)
        expect(check?.message).toMatch(/Wave 2/i)
        expect(check?.details?.adoption_tier).toBe('tier1')
        expect(check?.details?.downgraded_to_warning).toBe(true)
      }
    })

    it('still strictly fails missing auth, ai, and mcp-server on standard non-tier1 projects', async () => {
      const dir = makeTempDir('aisaas-std-cap-fail-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      mkdirSync(join(dir, 'shared'), { recursive: true })
      mkdirSync(join(dir, 'public'), { recursive: true })
      mkdirSync(join(dir, '.aisaas'), { recursive: true })

      writeFileSync(
        join(dir, 'aisaas.lock'),
        ['lock_version: 1', 'template: tool-first', 'project_id: std-app', ''].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        [
          'export default {',
          "  projectId: 'std-app',",
          "  name: 'Std App',",
          "  capabilities: ['auth', 'ai', 'mcp-server'],",
          '} as const',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, '.aisaas', 'profile.yaml'),
        [
          'project_id: std-app',
          'capabilities:',
          '  - auth',
          '  - ai',
          '  - mcp-server',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'shared', 'tracking.ts'),
        "export const tracking = defineTracking({ events: { page_view: {} } })\n",
        'utf8',
      )
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify({ name: 'std-app', main: 'server/index.ts' }),
        'utf8',
      )
      writeFileSync(join(dir, 'server', 'index.ts'), 'export default { fetch() { return new Response("ok") } }\n', 'utf8')

      const res = await runCli(['project', 'verify', '--dir', dir, '--json'], {
        cwd: dir,
        disableTelemetry: true,
      })
      expect(res.result.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const data = res.result.envelope.data as {
        checks: Array<{ id: string; passed: boolean; status: string }>
      }
      for (const capId of ['capability.auth', 'capability.ai', 'capability.mcp_server']) {
        const check = data.checks.find((c) => c.id === capId)
        expect(check, `expected check ${capId}`).toBeDefined()
        expect(check?.passed).toBe(false)
        expect(check?.status).toBe('fail')
      }
    })
  })
})
