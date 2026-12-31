import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { resolveConsoleConnection } from '../core/console-client.js'
import { resolveTemplatesDir } from '../core/constants.js'
import { loadGlobalConfig, setActiveContextWorkspace, syncActiveContextCredentials } from '../core/context-store.js'
import { runCli } from '../index.js'
import { sanitizeGitRemoteUrl } from '../services/project/index.js'
import { resolveControlPlaneCredentials } from '../services/discover/index.js'
import { executeOpenSeoRun } from '../services/growth/openseo-run.js'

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
  'AISAAS_CONTEXT',
  'AISAAS_WORKSPACE',
  'AISAAS_ENV',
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
  'AISAAS_WRANGLER_BIN',
  'CLOUDFLARE_API_TOKEN',
  'PADDLE_SANDBOX_API_KEY',
  'PADDLE_SANDBOX_CLIENT_TOKEN',
  'PADDLE_SANDBOX_WEBHOOK_SECRET',
  'PADDLE_API_KEY',
  'PADDLE_CLIENT_TOKEN',
  'PADDLE_WEBHOOK_SECRET',
  'OPENSEO_API_KEY',
  'OPENSEO_API_URL',
  'OPENSEO_BASE_URL',
  'OPENSEO_MCP_URL',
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

describe('Multi-tenant external Day-0 P0 & P1 fixes', () => {
  const TOK_NEW = 'tok_fresh_rotated_1234567890'
  const TOK_OAUTH = 'tok_oauth_rotated_abcdef1234'
  const EXCHANGE_CODE = 'code_rotated_xyz'

  let mockServer: Server
  let mockUrl: string
  let registeredPayloads: Array<{ path: string; body: Record<string, unknown>; auth?: string; workspace?: string }> = []
  let lastProjectsWorkspaceHeader: string | undefined

  beforeAll(async () => {
    mockServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const auth = req.headers.authorization
      const workspace = req.headers['x-workspace-id'] as string | undefined

      if (req.method === 'GET' && url.pathname === '/v1/control/projects') {
        lastProjectsWorkspaceHeader = workspace
        if (auth === `Bearer ${TOK_NEW}` || auth === `Bearer ${TOK_OAUTH}`) {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              projects: [{ id: 'demo-app' }, { id: 'demo-app-2' }],
              workspace_id: 'ws_console_live',
            }),
          )
          return
        }
        res.statusCode = 401
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/v1/auth/me') {
        if (auth === `Bearer ${TOK_NEW}` || auth === `Bearer ${TOK_OAUTH}`) {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              user: {
                id: 'usr_ext_42',
                email: 'founder@acme.dev',
                name: 'Acme Founder',
                role: 'owner',
              },
              workspace_id: 'ws_console_live',
            }),
          )
          return
        }
        res.statusCode = 401
        res.end()
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/auth/cli-exchange') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
          if (parsed.code === EXCHANGE_CODE) {
            res.statusCode = 200
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ token: TOK_OAUTH, workspace_id: 'ws_oauth_rotated' }))
            return
          }
          res.statusCode = 401
          res.end(JSON.stringify({ error: 'invalid_code' }))
        })
        return
      }

      if (req.method === 'POST' && (url.pathname === '/v1/projects' || url.pathname === '/v1/control/projects')) {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
          registeredPayloads.push({ path: url.pathname, body, auth, workspace })
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true, project_id: body.project_id }))
        })
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/control/credentials/resolve') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true, credentials: {}, env_vars: {} }))
        return
      }

      res.statusCode = 404
      res.end('not found')
    })

    await new Promise<void>((resolveListen) => {
      mockServer.listen(0, '127.0.0.1', () => resolveListen())
    })
    const addr = mockServer.address() as AddressInfo
    mockUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolveClose) => mockServer.close(() => resolveClose()))
  })

  it('P0-1: login (--token and OAuth) and setActiveContextWorkspace overwrite stale zombie token in config.json active profile', async () => {
    const fakeHome = makeTempDir('aisaas-p01-home-')
    const cfgDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(cfgDir, { recursive: true })
    process.env.HOME = fakeHome
    process.env.AISAAS_HOME_DIR = fakeHome

    // Seed config.json with an existing active profile holding a revoked/zombie token
    writeFileSync(
      join(cfgDir, 'config.json'),
      JSON.stringify(
        {
          schema_version: 1,
          active_context: 'default',
          contexts: {
            default: {
              name: 'default',
              dashboard_url: 'https://stale-console.example.test',
              workspace: 'ws_old',
              default_env: 'production',
              adapter: 'cloudflare',
              token: 'tok_zombie_revoked_000',
              updated_at: '2026-01-01T00:00:00.000Z',
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    // 1a. Direct setActiveContextWorkspace REFUSES cross-origin / cross-env token overwrite
    const crossOriginWs = setActiveContextWorkspace('ws_cross_check', {
      homeDir: fakeHome,
      dashboardUrl: mockUrl,
      token: 'tok_must_not_overwrite_cross_origin',
    })
    expect(crossOriginWs.profile.dashboard_url).toBe('https://stale-console.example.test')
    expect(crossOriginWs.profile.token).toBe('tok_zombie_revoked_000')

    const crossEnvWs = setActiveContextWorkspace('ws_env_check', {
      homeDir: fakeHome,
      dashboardUrl: 'https://stale-console.example.test',
      token: 'tok_must_not_overwrite_sandbox',
      defaultEnv: 'sandbox',
    })
    expect(crossEnvWs.profile.token).toBe('tok_zombie_revoked_000')

    // 1b. Same-origin & env-compatible setActiveContextWorkspace updates token cleanly
    const wsRes = setActiveContextWorkspace('ws_mid', {
      homeDir: fakeHome,
      dashboardUrl: 'https://stale-console.example.test',
      token: 'tok_intermediate_111',
    })
    expect(wsRes.profile.workspace).toBe('ws_mid')
    expect(wsRes.profile.token).toBe('tok_intermediate_111')
    expect(wsRes.profile.dashboard_url).toBe('https://stale-console.example.test')

    // 2. `login --token` overwrites the existing active profile's token & URL in config.json
    //    AND clears stale workspace when switching to a different origin without workspaceId!
    const tokenLogin = await runCli(['login', '--url', mockUrl, '--token', TOK_NEW, '--json'])
    expect(tokenLogin.exitCode).toBe(EXIT_CODES.OK)
    const cfgAfterToken = loadGlobalConfig(fakeHome)
    expect(cfgAfterToken.active_context).toBe('default')
    expect(cfgAfterToken.contexts.default?.token).toBe(TOK_NEW)
    expect(cfgAfterToken.contexts.default?.dashboard_url).toBe(mockUrl)
    expect(cfgAfterToken.contexts.default?.workspace).toBeUndefined()

    // 2b. syncActiveContextCredentials skips env.AISAAS_CONTEXT when its default_env mismatches targetEnv
    const sbSync = syncActiveContextCredentials({
      homeDir: fakeHome,
      env: { ...process.env, AISAAS_CONTEXT: 'default' },
      dashboardUrl: 'https://sandbox.example.test',
      token: 'tok_sandbox_isolated',
      defaultEnv: 'sandbox',
    })
    expect(sbSync.context_name).toBe('sandbox')
    const cfgAfterSbSync = loadGlobalConfig(fakeHome)
    expect(cfgAfterSbSync.contexts.default?.token).toBe(TOK_NEW)
    expect(cfgAfterSbSync.contexts.default?.dashboard_url).toBe(mockUrl)
    expect(cfgAfterSbSync.contexts.sandbox?.token).toBe('tok_sandbox_isolated')

    // 3. Browser OAuth re-login overwrites existing active profile with new token + new workspace
    const oauthLogin = await runCli(
      ['login', '--url', mockUrl, '--no-browser', '--timeout', '15', '--json'],
      {
        onStderr: (line) => {
          const match = /https?:\/\/[^\s]+/.exec(line)
          if (!match) return
          const authUrl = new URL(match[0])
          const redirectUri = authUrl.searchParams.get('redirect_uri')!
          const state = authUrl.searchParams.get('state')!
          void fetch(
            `${redirectUri}?code=${encodeURIComponent(EXCHANGE_CODE)}&state=${encodeURIComponent(state)}`,
          )
        },
      },
    )
    expect(oauthLogin.exitCode).toBe(EXIT_CODES.OK)
    const cfgAfterOauth = loadGlobalConfig(fakeHome)
    expect(cfgAfterOauth.contexts.default?.token).toBe(TOK_OAUTH)
    expect(cfgAfterOauth.contexts.default?.workspace).toBe('ws_oauth_rotated')
    expect(cfgAfterOauth.contexts.default?.dashboard_url).toBe(mockUrl)

    // 4. `whoami --remote` shows verified workspace, dashboard_url, and remote user identity
    const whoamiJson = await runCli(['whoami', '--remote', '--json'])
    expect(whoamiJson.exitCode).toBe(EXIT_CODES.OK)
    const whoData = JSON.parse(whoamiJson.stdout).data as {
      authenticated: boolean
      session_verified: boolean
      active_workspace: string | null
      dashboard_url: string | null
      projects_count?: number
      user?: { email?: string; name?: string; role?: string }
    }
    expect(whoData.authenticated).toBe(true)
    expect(whoData.session_verified).toBe(true)
    expect(whoData.dashboard_url).toBe(mockUrl)
    expect(whoData.active_workspace).toBe('ws_console_live')
    expect(whoData.projects_count).toBe(2)
    expect(whoData.user?.email).toBe('founder@acme.dev')
    expect(whoData.user?.role).toBe('owner')

    const whoamiHuman = await runCli(['whoami', '--remote'])
    expect(whoamiHuman.exitCode).toBe(EXIT_CODES.OK)
    expect(whoamiHuman.stdout).toContain('Workspace:')
    expect(whoamiHuman.stdout).toContain('ws_console_live')
    expect(whoamiHuman.stdout).toContain('founder@acme.dev')

    // 5. P1-2: `whoami --env sandbox --remote` does NOT send production active_context's X-Workspace-Id
    writeFileSync(
      join(cfgDir, 'sandbox.env'),
      `AISAAS_CONSOLE_URL=${mockUrl}\nAISAAS_CONSOLE_TOKEN=${TOK_NEW}\n`,
      'utf8',
    )
    // Remove sandbox profile from config.json so active_context ('default', production, ws_oauth_rotated) is incompatible
    const cfgBeforeSbWhoami = loadGlobalConfig(fakeHome)
    delete cfgBeforeSbWhoami.contexts.sandbox
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify(cfgBeforeSbWhoami, null, 2), 'utf8')
    lastProjectsWorkspaceHeader = 'sentinel'
    const sbWhoami = await runCli(['whoami', '--env', 'sandbox', '--remote', '--json'])
    expect(sbWhoami.exitCode).toBe(EXIT_CODES.OK)
    expect(lastProjectsWorkspaceHeader).toBeUndefined()
  })

  it('P0-2: --env sandbox automatically falls back to production control-plane credentials while preserving env=sandbox semantics, and templates use production Console URL', async () => {
    registeredPayloads = []
    const fakeHome = makeTempDir('aisaas-p02-home-')
    const cfgDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(cfgDir, { recursive: true })
    process.env.HOME = fakeHome
    process.env.AISAAS_HOME_DIR = fakeHome

    // Only production config.json exists — NO sandbox.env!
    writeFileSync(
      join(cfgDir, 'config.json'),
      JSON.stringify(
        {
          schema_version: 1,
          active_context: 'default',
          contexts: {
            default: {
              name: 'default',
              dashboard_url: mockUrl,
              workspace: 'ws_prod_tenant',
              default_env: 'production',
              adapter: 'cloudflare',
              token: TOK_NEW,
              updated_at: '2026-12-26T00:00:00.000Z',
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    // 1. resolveControlPlaneCredentials('sandbox') falls back to active production credentials
    const creds = resolveControlPlaneCredentials('sandbox')
    expect(creds.dashboardUrl).toBe(mockUrl)
    expect(creds.token).toBe(TOK_NEW)
    expect(creds.workspaceId).toBe('ws_prod_tenant')

    // 2. resolveConsoleConnection for targetEnv='sandbox' falls back cleanly and keeps conn.env === 'sandbox'
    const conn = resolveConsoleConnection({
      targetEnv: 'sandbox',
      homeOverride: fakeHome,
      env: {},
    })
    expect(conn.baseUrl).toBe(mockUrl)
    expect(conn.token).toBe(TOK_NEW)
    expect(conn.env).toBe('sandbox')
    expect(conn.workspaceId).toBe('ws_prod_tenant')

    // 3. Tokenless sandbox.env also falls back to production credentials (never sends prod token to sandbox URL)
    writeFileSync(
      join(cfgDir, 'sandbox.env'),
      'DASHBOARD_SANDBOX_URL=https://console-sandbox.aisaaskit.app\n',
      'utf8',
    )
    const credsWithTokenlessSandbox = resolveControlPlaneCredentials('sandbox')
    expect(credsWithTokenlessSandbox.dashboardUrl).toBe(mockUrl)
    expect(credsWithTokenlessSandbox.token).toBe(TOK_NEW)

    // 4. Explicit consoleEnv: 'sandbox' disables fallback
    const explicitSandbox = resolveControlPlaneCredentials('sandbox', { consoleEnv: 'sandbox' })
    expect(explicitSandbox.dashboardUrl).toBe('https://console-sandbox.aisaaskit.app')
    expect(explicitSandbox.token).toBeUndefined()

    // 5. `project register --env sandbox` works using production credentials while sending env: 'sandbox'
    const projDir = makeTempDir('aisaas-p02-proj-')
    writeFileSync(
      join(projDir, 'aisaas.config.ts'),
      `export default { projectId: 'ext-sandbox-app', name: 'Ext Sandbox App', domain: 'ext.example.com' }\n`,
      'utf8',
    )
    const regRes = await runCli([
      'project',
      'register',
      'ext-sandbox-app',
      '--dir',
      projDir,
      '--env',
      'sandbox',
      '--json',
    ])
    expect(regRes.exitCode).toBe(EXIT_CODES.OK)
    expect(registeredPayloads).toHaveLength(1)
    expect(registeredPayloads[0]?.body.env).toBe('sandbox')
    expect(registeredPayloads[0]?.auth).toBe(`Bearer ${TOK_NEW}`)
    expect(registeredPayloads[0]?.workspace).toBe('ws_prod_tenant')

    // 5b. P0-2 security: `project list/register --env sandbox --url <other>` without `--token` MUST NOT leak production token
    const crossOriginList = await runCli([
      'project',
      'list',
      '--env',
      'sandbox',
      '--url',
      'https://other-untrusted.example.test',
      '--json',
    ])
    expect(crossOriginList.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)

    const crossOriginRegister = await runCli([
      'project',
      'register',
      'ext-sandbox-app',
      '--dir',
      projDir,
      '--env',
      'sandbox',
      '--url',
      'https://other-untrusted.example.test',
      '--json',
    ])
    expect(crossOriginRegister.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)

    // 5c. P0-2 paired fallback: console-client NEVER mixes URL from tokenless config.json with token from prod.env (different origin)
    const splitHome = makeTempDir('aisaas-p02-split-')
    const splitCfgDir = join(splitHome, '.config', 'aisaas')
    mkdirSync(splitCfgDir, { recursive: true })
    writeFileSync(
      join(splitCfgDir, 'config.json'),
      JSON.stringify({
        schema_version: 1,
        active_context: 'default',
        contexts: {
          default: {
            name: 'default',
            dashboard_url: 'https://profile-no-token.example.test',
            default_env: 'production',
            updated_at: '2026-12-26T00:00:00.000Z',
          },
        },
      }),
      'utf8',
    )
    writeFileSync(
      join(splitCfgDir, 'prod.env'),
      'AISAAS_CONSOLE_URL=https://legacy-prod.example.test\nAISAAS_CONSOLE_TOKEN=tok_legacy_prod_only\n',
      'utf8',
    )
    const pairedConn = resolveConsoleConnection({
      targetEnv: 'sandbox',
      homeOverride: splitHome,
      env: {},
    })
    expect(pairedConn.baseUrl).toBe('https://legacy-prod.example.test')
    expect(pairedConn.token).toBe('tok_legacy_prod_only')

    // 5d. P0-2: explicit AISAAS_CONSOLE_URL in process.env prevents silent overwrite by prod fallback
    process.env.AISAAS_CONSOLE_URL = 'https://explicit-env.example.test'
    const envUrlCreds = resolveControlPlaneCredentials('sandbox')
    expect(envUrlCreds.dashboardUrl).toBe('https://explicit-env.example.test')
    expect(envUrlCreds.token).toBeUndefined()
    delete process.env.AISAAS_CONSOLE_URL

    // 6. Both starter templates and services/project/* use production Console URL for sandbox vars
    const templatesDir = resolveTemplatesDir()
    for (const tpl of ['tool-first', 'game-portal'] as const) {
      const content = readFileSync(resolve(templatesDir, tpl, 'wrangler.jsonc'), 'utf8')
      expect(content).not.toContain('console-sandbox.aisaaskit.app')
      expect(content).toContain('"AISAAS_DASHBOARD_URL": "https://console.aisaaskit.app"')
    }
    const projectSvcDir = resolve(process.cwd(), 'src/services/project')
    const projectSvcFiles = readdirSync(projectSvcDir).filter((file) => file.endsWith('.ts'))
    expect(projectSvcFiles.length).toBeGreaterThan(0)
    for (const file of projectSvcFiles) {
      const projectSvcSrc = readFileSync(join(projectSvcDir, file), 'utf8')
      expect(projectSvcSrc, `src/services/project/${file} must not hardcode console-sandbox.aisaaskit.app`).not.toContain(
        'console-sandbox.aisaaskit.app',
      )
    }
  })

  it('P0-3: removes hardcoded legacy tenant domains/brand checks and requires explicit OPENSEO_BASE_URL / Vault base_url', async () => {
    const legacyBrand = `${'con'}${'vee'}`
    const legacyOpenSeoHost = `openseo.${legacyBrand}.cn`
    const legacyWorkersHost = `${legacyBrand}-cn.workers.dev`
    const cliServicesDir = resolve(process.cwd(), 'src/services')
    const scanDirs = ['discover', 'growth']
    for (const dirName of scanDirs) {
      const dirPath = join(cliServicesDir, dirName)
      for (const file of readdirSync(dirPath).filter((f) => f.endsWith('.ts'))) {
        const src = readFileSync(join(dirPath, file), 'utf8')
        expect(src, `${dirName}/${file} must not hardcode legacy openseo host`).not.toContain(legacyOpenSeoHost)
        expect(src, `${dirName}/${file} must not hardcode legacy workers host`).not.toContain(legacyWorkersHost)
      }
    }
    const kwSrc = readFileSync(join(cliServicesDir, 'growth', 'keyword-expand.ts'), 'utf8')
    expect(kwSrc).not.toContain(`norm === '${legacyBrand}'`)

    // Missing OPENSEO_BASE_URL produces generic error without leaking private domains
    await expect(
      executeOpenSeoRun(
        { domain: 'acme.example.com', dryRun: true },
        {
          resolveVaultImpl: async () => null,
          envMap: { OPENSEO_API_KEY: 'oseo_test_key_123' },
        },
      ),
    ).rejects.toMatchObject({
      code: 'MISSING_OPENSEO_BASE_URL',
    })

    // Explicit OPENSEO_BASE_URL works end-to-end
    const fetchedUrls: string[] = []
    const mockFetch: typeof fetch = async (input, init) => {
      fetchedUrls.push(String(input))
      const body = JSON.parse(String(init?.body ?? '{}')) as { params?: { name?: string } }
      const toolName = body.params?.name
      if (toolName === 'list_projects') {
        return new Response(
          JSON.stringify({
            result: { structuredContent: { projects: [{ id: 'p_1', domain: 'acme.example.com' }] } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          result: {
            structuredContent: {
              prompt_count: 2,
              engine_count: 1,
              observations: 2,
              scheduled_cost_usd: 0.05,
              run_now_cost_usd: 0.05,
              currency: 'USD',
              warnings: [],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const res = await executeOpenSeoRun(
      { domain: 'acme.example.com', mode: 'ai-visibility', dryRun: true },
      {
        resolveVaultImpl: async () => null,
        envMap: {
          OPENSEO_API_KEY: 'oseo_test_key_123',
          OPENSEO_BASE_URL: 'https://seo.acme.example',
        },
        fetchImpl: mockFetch,
      },
    )
    expect(res.status).toBe('dry_run_preview')
    expect(fetchedUrls.every((u) => u === 'https://seo.acme.example/mcp')).toBe(true)
  })

  it('P1-1: env secrets-sync --provider paddle falls back to local env vars when Console Vault is empty', async () => {
    const fakeHome = makeTempDir('aisaas-p11-home-')
    const projDir = makeTempDir('aisaas-p11-proj-')
    process.env.HOME = fakeHome
    process.env.AISAAS_HOME_DIR = fakeHome

    writeFileSync(
      join(projDir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'paddle-fallback-app',
        env: {
          sandbox: { name: 'paddle-fallback-app-sandbox' },
          production: { name: 'paddle-fallback-app-production' },
        },
      }),
      'utf8',
    )

    // Stub wrangler binary to capture secret bulk stdin JSON
    const capturedPath = join(projDir, 'captured-secrets.json')
    const stubBin = join(projDir, 'wrangler-stub.mjs')
    writeFileSync(
      stubBin,
      `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
const stdin = readFileSync(0, 'utf8')
writeFileSync(${JSON.stringify(capturedPath)}, stdin, 'utf8')
console.log('Successfully uploaded secrets')
`,
      'utf8',
    )
    chmodSync(stubBin, 0o755)

    process.env.AISAAS_WRANGLER_BIN = stubBin
    process.env.AISAAS_CONSOLE_URL = mockUrl
    process.env.AISAAS_CONSOLE_TOKEN = TOK_NEW
    process.env.PADDLE_SANDBOX_API_KEY = 'pdl_sdbx_apikey_0123456789abcdef0123456789'
    process.env.PADDLE_SANDBOX_CLIENT_TOKEN = 'test_client_token_0123456789abcdef'
    // P2: unprefixed PADDLE_WEBHOOK_SECRET must NOT leak into sandbox secrets-sync!
    process.env.PADDLE_WEBHOOK_SECRET = 'pdl_ntfset_live_must_not_sync_to_sandbox'

    const res = await runCli([
      'project',
      'env',
      'secrets-sync',
      '--dir',
      projDir,
      '--env',
      'sandbox',
      '--provider',
      'paddle',
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(res.stdout).not.toContain('pdl_sdbx_apikey_0123456789abcdef0123456789')
    expect(res.stdout).not.toContain('test_client_token_0123456789abcdef')

    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      notices: string[]
      data: { synced_keys: string[] }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.data.synced_keys).toEqual(['PADDLE_API_KEY', 'PADDLE_CLIENT_TOKEN'])
    expect(parsed.notices.some((n) => n.includes('PADDLE_SANDBOX_API_KEY'))).toBe(true)

    const captured = JSON.parse(readFileSync(capturedPath, 'utf8')) as Record<string, string>
    expect(captured.PADDLE_API_KEY).toBe('pdl_sdbx_apikey_0123456789abcdef0123456789')
    expect(captured.PADDLE_CLIENT_TOKEN).toBe('test_client_token_0123456789abcdef')
    expect(captured.PADDLE_WEBHOOK_SECRET).toBeUndefined()
  })

  it('P1-2: project runtime --tail uses runWranglerWithAuthFallback, preserves CLOUDFLARE_API_TOKEN, and passes --env', async () => {
    const projDir = makeTempDir('aisaas-p12-proj-')
    writeFileSync(
      join(projDir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'tail-app',
        env: {
          sandbox: { name: 'tail-app-sandbox' },
          production: { name: 'tail-app-production' },
        },
      }),
      'utf8',
    )

    const stubBin = join(projDir, 'wrangler-tail-stub.mjs')
    writeFileSync(
      stubBin,
      `#!/usr/bin/env node
console.log(JSON.stringify({ args: process.argv.slice(2), hasToken: Boolean(process.env.CLOUDFLARE_API_TOKEN) }))
`,
      'utf8',
    )
    chmodSync(stubBin, 0o755)
    process.env.AISAAS_WRANGLER_BIN = stubBin
    process.env.CLOUDFLARE_API_TOKEN = 'cf_ci_token_preserved_12345'

    const res = await runCli([
      'project',
      'runtime',
      '--dir',
      projDir,
      '--env',
      'sandbox',
      '--tail',
      '--duration',
      '10',
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data as {
      mode: string
      env: string
      lines: string[]
    }
    expect(data.mode).toBe('tail')
    expect(data.env).toBe('sandbox')
    expect(data.lines).toHaveLength(1)
    const captured = JSON.parse(data.lines[0]!) as { args: string[]; hasToken: boolean }
    expect(captured.hasToken).toBe(true)
    expect(captured.args).toContain('tail')
    expect(captured.args).toContain('--env')
    expect(captured.args).toContain('sandbox')

    // P2: single top-level wrangler config with only `env.sandbox` (no `env.production`) must NOT pass `--env production`
    const singleProdDir = makeTempDir('aisaas-p12-single-')
    writeFileSync(
      join(singleProdDir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'single-prod-app',
        env: { sandbox: { name: 'single-prod-app-sandbox' } },
      }),
      'utf8',
    )
    const singleRes = await runCli([
      'project',
      'runtime',
      '--dir',
      singleProdDir,
      '--env',
      'production',
      '--tail',
      '--duration',
      '10',
      '--json',
    ])
    expect(singleRes.exitCode).toBe(EXIT_CODES.OK)
    const singleData = JSON.parse(singleRes.stdout).data as { lines: string[] }
    const singleCaptured = JSON.parse(singleData.lines[0]!) as { args: string[] }
    expect(singleCaptured.args).not.toContain('--env')
  })

  it('P1-3: project register auto-infers and sanitizes repo_url from git remote origin', async () => {
    expect(
      sanitizeGitRemoteUrl('https://x-access-token:ghp_secret123@github.com/acme/tool.git?token=leak#frag'),
    ).toBe('https://github.com/acme/tool.git')
    expect(sanitizeGitRemoteUrl('git@github.com:acme/tool.git')).toBe('git@github.com:acme/tool.git')
    expect(sanitizeGitRemoteUrl('ssh://git:secret@git.acme.dev/acme/tool.git')).toBe(
      'ssh://git@git.acme.dev/acme/tool.git',
    )
    expect(sanitizeGitRemoteUrl('/local/path/repo')).toBeUndefined()

    const repoDir = makeTempDir('aisaas-p13-repo-')
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync(
      'git',
      ['remote', 'add', 'origin', 'https://bot:ghp_SuperSecret999@github.com/acme/inferred-app.git'],
      { cwd: repoDir, stdio: 'ignore' },
    )
    writeFileSync(
      join(repoDir, 'aisaas.config.ts'),
      `export default { projectId: 'inferred-app', name: 'Inferred App' }\n`,
      'utf8',
    )

    const dryRes = await runCli([
      'project',
      'register',
      '--dir',
      repoDir,
      '--env',
      'production',
      '--dry-run',
      '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    expect(dryRes.stdout).not.toContain('ghp_SuperSecret999')
    const data = JSON.parse(dryRes.stdout).data as {
      payload: { repo_url?: string }
    }
    expect(data.payload.repo_url).toBe('https://github.com/acme/inferred-app.git')
  })
})
