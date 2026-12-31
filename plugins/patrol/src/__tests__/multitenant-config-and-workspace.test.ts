import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SMOKE_URL } from '../cli-daemon.js'
import { DashboardHttpClient, loadDashboardConfig } from '../dashboard-http-client.js'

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

describe('Patrol multi-tenant config.json & X-Workspace-Id isolation', () => {
  it('P0-3: DEFAULT_SMOKE_URL contains no hardcoded legacy internal domains', () => {
    const legacyBrand = `${'con'}${'vee'}`
    expect(DEFAULT_SMOKE_URL).toBeTruthy()
    expect(DEFAULT_SMOKE_URL.toLowerCase()).not.toContain(legacyBrand)
    expect(DEFAULT_SMOKE_URL.toLowerCase()).not.toContain('workers.dev')
  })

  it('P1-4: reads ~/.config/aisaas/config.json active context and attaches X-Workspace-Id to all HTTP requests', async () => {
    const receivedHeaders: Array<{ path: string; auth?: string; workspace?: string }> = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      receivedHeaders.push({
        path: req.url ?? '',
        auth: req.headers.authorization,
        workspace: req.headers['x-workspace-id'] as string | undefined,
      })
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ ok: true, matched_pages: [] }))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      const fakeHome = makeTempDir('patrol-config-json-')
      const cfgDir = join(fakeHome, '.config', 'aisaas')
      mkdirSync(cfgDir, { recursive: true })
      writeFileSync(
        join(cfgDir, 'config.json'),
        JSON.stringify(
          {
            schema_version: 1,
            active_context: 'acme-tenant',
            contexts: {
              'acme-tenant': {
                name: 'acme-tenant',
                dashboard_url: baseUrl,
                token: 'tok_tenant_acme_987654',
                workspace: 'ws_acme_tenant_01',
                default_env: 'production',
                updated_at: '2026-12-26T00:00:00.000Z',
              },
            },
          },
          null,
          2,
        ),
        'utf8',
      )

      // No sandbox.env exists — loads cleanly from config.json active context
      const cfg = loadDashboardConfig({
        env: { HOME: fakeHome },
        targetEnv: 'sandbox',
      })
      expect(cfg.baseUrl).toBe(baseUrl)
      expect(cfg.token).toBe('tok_tenant_acme_987654')
      expect(cfg.workspaceId).toBe('ws_acme_tenant_01')
      expect(cfg.source).toBe('config_json')

      const client = new DashboardHttpClient({
        env: { HOME: fakeHome },
        targetEnv: 'sandbox',
        retryDelaysMs: [],
      })
      expect(client.workspaceId).toBe('ws_acme_tenant_01')
      expect(client.hasToken()).toBe(true)

      await client.requestJson('GET', '/v1/control/projects')
      await client.queryOpportunityWiki({ query: 'test' })

      expect(receivedHeaders).toHaveLength(2)
      for (const req of receivedHeaders) {
        expect(req.auth).toBe('Bearer tok_tenant_acme_987654')
        expect(req.workspace).toBe('ws_acme_tenant_01')
      }

      // Cross-origin safety: explicit baseUrl, AISAAS_DASHBOARD_URL, or --env-file with a different origin
      // must NOT inherit config.json token or workspace!
      const crossOriginOpt = loadDashboardConfig({
        baseUrl: 'https://other-console.example.test',
        env: { HOME: fakeHome },
      })
      expect(crossOriginOpt.token).toBeUndefined()
      expect(crossOriginOpt.workspaceId).toBeUndefined()

      const crossOriginEnv = loadDashboardConfig({
        env: {
          HOME: fakeHome,
          AISAAS_DASHBOARD_URL: 'https://env-override.example.test',
        },
      })
      expect(crossOriginEnv.baseUrl).toBe('https://env-override.example.test')
      expect(crossOriginEnv.token).toBeUndefined()
      expect(crossOriginEnv.workspaceId).toBeUndefined()

      const altEnvFile = join(fakeHome, 'alt.env')
      writeFileSync(altEnvFile, 'AISAAS_DASHBOARD_URL=https://file-only.example.test\n', 'utf8')
      const crossOriginFile = loadDashboardConfig({
        env: { HOME: fakeHome },
        envFilePath: altEnvFile,
      })
      expect(crossOriginFile.baseUrl).toBe('https://file-only.example.test')
      expect(crossOriginFile.token).toBeUndefined()
      expect(crossOriginFile.workspaceId).toBeUndefined()

      // Isolated custom env without HOME / configJsonPath must NOT fall back to host homedir() config.json
      expect(() => loadDashboardConfig({ env: {} })).toThrow(/Dashboard URL not configured/)

      // P0-1: When --env sandbox has a valid sandbox.env (url + token) and config.json active profile is production,
      // sandbox.env MUST take precedence so sandbox daemon never silently connects to production!
      writeFileSync(
        join(cfgDir, 'sandbox.env'),
        'DASHBOARD_SANDBOX_URL=https://sandbox-console.example.test\nDASHBOARD_API_TOKEN=tok_sandbox_explicit_123\n',
        'utf8',
      )
      const sandboxPreferred = loadDashboardConfig({
        env: { HOME: fakeHome },
        targetEnv: 'sandbox',
      })
      expect(sandboxPreferred.baseUrl).toBe('https://sandbox-console.example.test')
      expect(sandboxPreferred.token).toBe('tok_sandbox_explicit_123')
      expect(sandboxPreferred.workspaceId).toBeUndefined()
      expect(sandboxPreferred.source).toBe('sandbox_env_file')
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})
