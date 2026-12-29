import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tryRecordReleaseToDashboard } from '../services/project/deploy/index.js'
import {
  compileAppGraph,
  pushAppGraphToDashboard,
  resolveGraphDashboardConfig,
} from '../services/project/graph.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const TRACKED_ENV_KEYS = [
  'HOME',
  'AISAAS_HOME_DIR',
  'AISAAS_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'AISAAS_CONSOLE_ENV',
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONTROL_URL',
  'AISAAS_DASHBOARD_URL',
  'DASHBOARD_URL',
  'DASHBOARD_SANDBOX_URL',
  'DASHBOARD_PROD_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_DASHBOARD_TOKEN',
  'DASHBOARD_API_TOKEN',
  'AISAAS_API_TOKEN',
  'AISAAS_TOKEN',
  'AISAAS_BOOTSTRAPPED_URL',
  'AISAAS_BOOTSTRAPPED_TOKEN',
] as const

const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const key of TRACKED_ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const key of TRACKED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeProject(name = 'sandbox-fallback-app', wranglerDashboardUrl?: string): string {
  const projectDir = makeTempDir('aisaas-tk-d13464b9-proj-')
  writeFileSync(
    join(projectDir, 'aisaas.config.ts'),
    `export default { projectId: '${name}' }\n`,
    'utf8',
  )
  if (wranglerDashboardUrl) {
    writeFileSync(
      join(projectDir, 'wrangler.jsonc'),
      JSON.stringify({
        name,
        vars: { DASHBOARD_URL: wranglerDashboardUrl },
      }),
      'utf8',
    )
  }
  return projectDir
}

describe('TK-d13464b9: sandbox AppGraph & release push falls back to production control-plane credentials', () => {
  it('falls back to prod.env credentials for sandbox when sandbox.env is absent (even when wrangler.jsonc has DASHBOARD_URL)', async () => {
    const fakeHome = makeTempDir('aisaas-tk-d13464b9-home-')
    const configDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'prod.env'),
      'AISAAS_CONSOLE_URL=https://console.aisaaskit.app\nAISAAS_CONSOLE_TOKEN=tok_prod_valid\n',
      'utf8',
    )
    process.env.HOME = fakeHome
    process.env.AISAAS_HOME_DIR = fakeHome

    const projectDir = makeProject('barcodelabelkit', 'https://console.aisaaskit.app')

    const resolved = resolveGraphDashboardConfig({ env: 'sandbox', projectDir })
    expect(resolved).toEqual({
      baseUrl: 'https://console.aisaaskit.app',
      token: 'tok_prod_valid',
    })

    const graph = compileAppGraph(projectDir)
    const calls: Array<{ url: string; auth: string | null }> = []
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      calls.push({ url: String(input), auth: headers.get('authorization') })
      return new Response(JSON.stringify({ ok: true, graph_id: 'g-sb-fallback-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const res = await pushAppGraphToDashboard(graph, 'sandbox', {
      projectDir,
      fetchImpl: mockFetch as unknown as typeof fetch,
      retryDelaysMs: [],
    })

    expect(res.ok).toBe(true)
    expect(res.graph_id).toBe('g-sb-fallback-1')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(
      'https://console.aisaaskit.app/v1/projects/barcodelabelkit/environments/sandbox/graphs',
    )
    expect(calls[0]!.auth).toBe('Bearer tok_prod_valid')
  })

  it('preserves security invariant: never attaches prod.env token to an untrusted wrangler.jsonc URL when prod.env has no URL', () => {
    const fakeHome = makeTempDir('aisaas-tk-d13464b9-sec-')
    const configDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'prod.env'),
      'AISAAS_CONSOLE_TOKEN=super_secret_prod_token\n',
      'utf8',
    )
    process.env.HOME = fakeHome
    process.env.AISAAS_HOME_DIR = fakeHome

    const projectDir = makeProject('untrusted-sb', 'https://attacker.example.com')
    const resolved = resolveGraphDashboardConfig({ env: 'sandbox', projectDir })
    expect(resolved.baseUrl).toBe('https://attacker.example.com')
    expect(resolved.token).toBeUndefined()
  })

  it('retries sandbox AppGraph push with production control-plane credentials when sandbox.env token is expired (HTTP 401)', async () => {
    const fakeHome = makeTempDir('aisaas-tk-d13464b9-expired-')
    const configDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'sandbox.env'),
      'DASHBOARD_SANDBOX_URL=https://console-sandbox.aisaaskit.app\nDASHBOARD_API_TOKEN=tok_sandbox_expired\n',
      'utf8',
    )
    writeFileSync(
      join(configDir, 'prod.env'),
      'AISAAS_CONSOLE_URL=https://console.aisaaskit.app\nAISAAS_CONSOLE_TOKEN=tok_prod_live\n',
      'utf8',
    )
    process.env.HOME = fakeHome
    process.env.AISAAS_HOME_DIR = fakeHome
    // Simulate bin.ts bootstrapping sandbox.env into process.env
    process.env.AISAAS_CONSOLE_URL = 'https://console-sandbox.aisaaskit.app'
    process.env.AISAAS_CONSOLE_TOKEN = 'tok_sandbox_expired'
    process.env.DASHBOARD_API_TOKEN = 'tok_sandbox_expired'
    process.env.AISAAS_BOOTSTRAPPED_TOKEN = '1'

    const projectDir = makeProject('admockupkit')
    const graph = compileAppGraph(projectDir)

    const calls: Array<{ url: string; auth: string | null }> = []
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const auth = headers.get('authorization')
      calls.push({ url: String(input), auth })
      if (auth === 'Bearer tok_sandbox_expired') {
        return new Response(JSON.stringify({ error: 'Valid Bearer token required' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (auth === 'Bearer tok_prod_live') {
        return new Response(JSON.stringify({ ok: true, graph_id: 'g-sb-recovered' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('unexpected', { status: 500 })
    })

    const res = await pushAppGraphToDashboard(graph, 'sandbox', {
      projectDir,
      fetchImpl: mockFetch as unknown as typeof fetch,
      retryDelaysMs: [],
    })

    expect(res.ok).toBe(true)
    expect(res.graph_id).toBe('g-sb-recovered')
    expect(calls).toHaveLength(2)
    expect(calls[0]).toEqual({
      url: 'https://console-sandbox.aisaaskit.app/v1/projects/admockupkit/environments/sandbox/graphs',
      auth: 'Bearer tok_sandbox_expired',
    })
    expect(calls[1]).toEqual({
      url: 'https://console.aisaaskit.app/v1/projects/admockupkit/environments/sandbox/graphs',
      auth: 'Bearer tok_prod_live',
    })
  })

  it('respects explicit consoleEnv override: uses production when consoleEnv=production and disables fallback when consoleEnv=sandbox', async () => {
    const fakeHome = makeTempDir('aisaas-tk-d13464b9-explicit-')
    const configDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'sandbox.env'),
      'DASHBOARD_SANDBOX_URL=https://console-sandbox.aisaaskit.app\nDASHBOARD_API_TOKEN=tok_sandbox_expired\n',
      'utf8',
    )
    writeFileSync(
      join(configDir, 'prod.env'),
      'AISAAS_CONSOLE_URL=https://console.aisaaskit.app\nAISAAS_CONSOLE_TOKEN=tok_prod_live\n',
      'utf8',
    )
    process.env.HOME = fakeHome
    process.env.AISAAS_HOME_DIR = fakeHome

    const projectDir = makeProject('tradeinvoicekit')

    // Explicit consoleEnv: 'production' selects prod.env directly even when sandbox.env exists
    const explicitProd = resolveGraphDashboardConfig({
      env: 'sandbox',
      consoleEnv: 'production',
      projectDir,
    })
    expect(explicitProd).toEqual({
      baseUrl: 'https://console.aisaaskit.app',
      token: 'tok_prod_live',
    })

    // Explicit consoleEnv: 'sandbox' must NOT silently fall back to prod.env on 401
    const graph = compileAppGraph(projectDir)
    const mockFetch = vi.fn(async () => {
      return new Response(JSON.stringify({ error: 'Valid Bearer token required' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })
    })
    const res = await pushAppGraphToDashboard(graph, 'sandbox', {
      consoleEnv: 'sandbox',
      projectDir,
      fetchImpl: mockFetch as unknown as typeof fetch,
      retryDelaysMs: [],
    })
    expect(res.ok).toBe(false)
    expect(res.status).toBe(401)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('tryRecordReleaseToDashboard falls back to prod.env when sandbox.env is absent or returns 401 while keeping env=sandbox path', async () => {
    const fakeHome = makeTempDir('aisaas-tk-d13464b9-rel-')
    const configDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'prod.env'),
      'AISAAS_CONSOLE_URL=https://console.aisaaskit.app\nAISAAS_CONSOLE_TOKEN=tok_prod_live\n',
      'utf8',
    )
    process.env.HOME = fakeHome
    process.env.AISAAS_HOME_DIR = fakeHome

    const projectDir = makeProject('barcodelabelkit')
    const calls: Array<{ url: string; auth: string | null }> = []
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      calls.push({ url: String(input), auth: headers.get('authorization') })
      return new Response('{}', { status: 201 })
    })

    const r = await tryRecordReleaseToDashboard({
      dir: projectDir,
      env: 'sandbox',
      fetchImpl: mockFetch as unknown as typeof fetch,
      release: {
        release_id: 'rel-sandbox-2e767193',
        project_id: 'barcodelabelkit',
        env: 'sandbox',
        commit_sha: 'abcdef1234',
        artifact_digest: 'sha256:abc',
        provider_version_id: 'ver-1',
        deployed_at: '2026-12-26T00:00:00.000Z',
      },
    })

    expect(r.sent).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      url: 'https://console.aisaaskit.app/v1/projects/barcodelabelkit/environments/sandbox/releases',
      auth: 'Bearer tok_prod_live',
    })
  })
})
