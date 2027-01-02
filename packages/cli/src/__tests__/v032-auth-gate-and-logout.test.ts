import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import {
  AUTH_TOKEN_EXPIRED_CODE,
  FORBIDDEN_CODE,
  authForbiddenError,
  authTokenExpiredError,
  loginCommand,
  whoamiCommand,
} from '../core/auth-required.js'
import { consoleFetchJson, resolveConsoleConnection } from '../core/console-client.js'
import { okResult } from '../core/envelope.js'
import { resolveConfigDir } from '../core/paths.js'
import { CommandRegistry } from '../core/registry.js'
import {
  evaluateGlobalCliPolicy,
  readCachedUpdateBanner,
  refreshCliUpdateCache,
  refreshGlobalCliPolicy,
} from '../core/update-notifier.js'
import { runCli } from '../index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI_ROOT = resolve(HERE, '..', '..')
const BIN_PATH = join(CLI_ROOT, 'dist', 'bin.js')

const tempDirs: string[] = []
const ISOLATED_ENV_KEYS = [
  'HOME',
  'XDG_CONFIG_HOME',
  'AISAAS_HOME_DIR',
  'AISAAS_CONTEXT',
  'AISAAS_WORKSPACE',
  'AISAAS_ENV',
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_URL',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_DASHBOARD_URL',
  'AISAAS_DASHBOARD_TOKEN',
  'DASHBOARD_API_TOKEN',
  'DASHBOARD_URL',
  'DASHBOARD_PROD_URL',
  'DASHBOARD_SANDBOX_URL',
  'AISAAS_API_TOKEN',
  'AISAAS_TOKEN',
  'AISAAS_BOOTSTRAPPED_URL',
  'AISAAS_BOOTSTRAPPED_TOKEN',
] as const

const savedEnv: Record<string, string | undefined> = {}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function runBinAsync(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', rejectPromise)
    child.on('close', (code) => {
      resolvePromise({ status: code, stdout, stderr })
    })
  })
}

beforeEach(() => {
  for (const key of ISOLATED_ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.HOME = makeTempDir('aisaas-v032-home-')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const key of ISOLATED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.3.2 Centralized Auth Gate, Zero Cross-Env Bleed, Clean Logout & Structured Auth Errors', () => {
  describe('1. P0 bin.ts: never bleed sandbox.env into production/default env after logout', () => {
    it('blocks default production commands with AUTH_REQUIRED instead of falling back to sandbox.env', async () => {
      const hitPaths: string[] = []
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        hitPaths.push(`${req.method} ${req.url} auth=${req.headers.authorization ?? 'none'}`)
        if (req.method === 'POST' && req.url === '/v1/auth/revoke-self') {
          res.statusCode = 200
          res.end(JSON.stringify({ ok: true }))
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ workspaces: [{ workspace_id: 'ws_sbx', slug: 'sbx', name: 'Sandbox' }] }))
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const port = (server.address() as AddressInfo).port
      const mockUrl = `http://127.0.0.1:${port}`

      try {
        const cfgDir = resolveConfigDir()
        mkdirSync(cfgDir, { recursive: true })
        writeFileSync(
          join(cfgDir, 'prod.env'),
          `AISAAS_CONSOLE_URL=${mockUrl}\nAISAAS_CONSOLE_TOKEN=tok_prod_secret\n`,
          'utf8',
        )
        writeFileSync(
          join(cfgDir, 'sandbox.env'),
          `AISAAS_CONSOLE_URL=${mockUrl}\nAISAAS_CONSOLE_TOKEN=tok_sandbox_should_never_bleed\n`,
          'utf8',
        )

        const baseEnv: NodeJS.ProcessEnv = {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          AISAAS_DISABLE_GLOBAL_LOGS: '1',
          AISAAS_NO_UPDATE_CHECK: '1',
        }

        // 1. Logout production only -> removes prod.env, keeps sandbox.env
        const logoutProd = await runBinAsync(['logout', '--env', 'production', '--json'], baseEnv)
        expect(logoutProd.status).toBe(EXIT_CODES.OK)
        expect(existsSync(join(cfgDir, 'prod.env'))).toBe(false)
        expect(existsSync(join(cfgDir, 'sandbox.env'))).toBe(true)

        hitPaths.length = 0

        // 2. Running default (no --env) command must NOT load sandbox.env or hit the network!
        const defaultWs = await runBinAsync(['console', 'workspace', 'list', '--json'], baseEnv)
        expect(defaultWs.status).toBe(EXIT_CODES.AWAITING_AUTH)
        const parsed = JSON.parse(defaultWs.stdout) as {
          ok: boolean
          error: { code: string; hint: string; details: { env: string; login_command: string } }
        }
        expect(parsed.ok).toBe(false)
        expect(parsed.error.code).toBe('AUTH_REQUIRED')
        expect(parsed.error.details.env).toBe('production')
        expect(parsed.error.details.login_command).toBe('aisaaskit login')
        expect(parsed.error.hint).toContain('aisaaskit login')
        expect(parsed.error.hint).not.toContain('--env production')
        expect(hitPaths).toEqual([])

        // 3. Explicit --env sandbox still uses sandbox.env cleanly
        const sbxWs = await runBinAsync(['console', 'workspace', 'list', '--env', 'sandbox', '--json'], baseEnv)
        expect(sbxWs.status).toBe(EXIT_CODES.OK)
        expect(hitPaths).toHaveLength(1)
        expect(hitPaths[0]).toContain('tok_sandbox_should_never_bleed')

        // 4. CONTEXT_NOT_FOUND hint uses `aisaaskit console profile ...`
        const badCtx = await runBinAsync(
          ['whoami', '--context', 'does-not-exist', '--json'],
          baseEnv,
        )
        expect(badCtx.status).toBe(EXIT_CODES.INVALID_ARGS)
        expect(JSON.parse(badCtx.stdout).error.hint).toContain(
          'aisaaskit console profile list --json',
        )
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })
  })

  describe('2. Bare `aisaaskit logout` clears all environments, config.json profile tokens, and bootstrapped env', () => {
    it('revokes and removes prod.env, sandbox.env, and all config.json tokens by default', async () => {
      const revokedAuths: string[] = []
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        if (req.method === 'POST' && req.url === '/v1/auth/revoke-self') {
          revokedAuths.push(String(req.headers.authorization ?? ''))
          res.statusCode = 200
          res.end(JSON.stringify({ ok: true }))
          return
        }
        res.statusCode = 404
        res.end()
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const port = (server.address() as AddressInfo).port
      const mockUrl = `http://127.0.0.1:${port}`

      try {
        const cfgDir = resolveConfigDir()
        mkdirSync(cfgDir, { recursive: true })
        writeFileSync(
          join(cfgDir, 'prod.env'),
          `AISAAS_CONSOLE_URL=${mockUrl}\nAISAAS_CONSOLE_TOKEN=tok_file_prod\n`,
          'utf8',
        )
        writeFileSync(
          join(cfgDir, 'sandbox.env'),
          `AISAAS_CONSOLE_URL=${mockUrl}\nAISAAS_CONSOLE_TOKEN=tok_file_sandbox\n`,
          'utf8',
        )
        await runCli([
          'console',
          'profile',
          'add',
          'prod-prof',
          '--url',
          mockUrl,
          '--env',
          'production',
          '--token',
          'tok_cfg_prod',
          '--use',
          '--json',
        ])
        await runCli([
          'console',
          'profile',
          'add',
          'sbx-prof',
          '--url',
          mockUrl,
          '--env',
          'sandbox',
          '--token',
          'tok_cfg_sbx',
          '--json',
        ])

        // Simulate bin.ts bootstrapped env variables
        process.env.AISAAS_CONSOLE_URL = mockUrl
        process.env.AISAAS_CONSOLE_TOKEN = 'tok_file_prod'
        process.env.AISAAS_BOOTSTRAPPED_URL = mockUrl
        process.env.AISAAS_BOOTSTRAPPED_TOKEN = '1'

        const res = await runCli(['logout', '--json'])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const data = JSON.parse(res.stdout).data as {
          logged_out: boolean
          env: string
          revoked_remote: boolean
          revoked_count: number
          removed_files: string[]
          cleared_contexts: string[]
          cleared_environments: string[]
          summary: string
        }

        expect(data.logged_out).toBe(true)
        expect(data.env).toBe('all')
        expect(data.revoked_remote).toBe(true)
        expect(data.revoked_count).toBe(4)
        expect(data.removed_files).toEqual([
          join(cfgDir, 'prod.env'),
          join(cfgDir, 'sandbox.env'),
        ])
        expect(data.cleared_contexts.sort()).toEqual(['prod-prof', 'sbx-prof'])
        expect(data.cleared_environments).toEqual(['production', 'sandbox'])
        expect(data.summary).toContain('all environments')
        expect(data.summary).toContain('2 credential file(s)')
        expect(data.summary).toContain('2 profile token(s)')

        expect(revokedAuths.sort()).toEqual([
          'Bearer tok_cfg_prod',
          'Bearer tok_cfg_sbx',
          'Bearer tok_file_prod',
          'Bearer tok_file_sandbox',
        ])
        expect(existsSync(join(cfgDir, 'prod.env'))).toBe(false)
        expect(existsSync(join(cfgDir, 'sandbox.env'))).toBe(false)

        // Bootstrapped process.env tokens are cleaned up
        expect(process.env.AISAAS_CONSOLE_TOKEN).toBeUndefined()
        expect(process.env.AISAAS_BOOTSTRAPPED_TOKEN).toBeUndefined()

        // config.json retains profile URLs/names but strips all tokens
        const cfg = JSON.parse(readFileSync(join(cfgDir, 'config.json'), 'utf8')) as {
          contexts: Record<string, { dashboard_url: string; token?: string }>
        }
        expect(cfg.contexts['prod-prof']?.dashboard_url).toBe(mockUrl)
        expect(cfg.contexts['prod-prof']?.token).toBeUndefined()
        expect(cfg.contexts['sbx-prof']?.dashboard_url).toBe(mockUrl)
        expect(cfg.contexts['sbx-prof']?.token).toBeUndefined()

        // Running logout a second time reports clean no-op summary
        const second = await runCli(['logout', '--json'])
        expect(second.exitCode).toBe(EXIT_CODES.OK)
        expect(JSON.parse(second.stdout).data.summary).toContain('No saved AISaaS Console credentials')
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })
  })

  describe('3. Centralized pre-dispatch auth gate in registry.ts', () => {
    it('blocks auth:required commands before handler or fetch when unauthenticated, and respects offline escape hatches', async () => {
      const registry = new CommandRegistry()
      let handlerCalled = 0

      const requiredSpec: CommandSpec = {
        id: 'test.console.op',
        path: ['test', 'console', 'op'],
        summary: 'Test Console operation',
        inputSchema: {
          type: 'object',
          properties: {
            env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
            local: { type: 'boolean' },
            url: { type: 'string' },
            token: { type: 'string' },
          },
        },
        outputSchema: { type: 'object', properties: {} },
        effects: { local: 'none', remote: 'read' },
        auth: 'required',
        risk: 'low',
        permissions: [],
        confirmation: 'none',
        mayIncurCost: false,
        supports: { dryRun: false, async: false, resume: false },
        outputMode: 'json',
        useWhen: ['test'],
        avoidWhen: [],
        examples: ['aisaaskit test console op --json'],
      }
      registry.register(requiredSpec, () => {
        handlerCalled += 1
        return okResult(requiredSpec.id, { ran: true })
      })

      const makeTestCtx = (flags: Record<string, string | boolean | string[]>) => ({
        cwd: process.cwd(),
        positionals: [],
        flags,
        format: 'json' as const,
        dryRun: false,
        yes: false,
        nonInteractive: false,
        registry,
        pluginStatuses: [],
        stderr: () => {},
      })

      const cmd = registry.getById(requiredSpec.id)!

      // 1. No credentials -> blocked before handler runs
      await expect(registry.execute(cmd, makeTestCtx({}))).rejects.toMatchObject({
        code: 'AUTH_REQUIRED',
        exitCode: EXIT_CODES.AWAITING_AUTH,
      })
      expect(handlerCalled).toBe(0)

      // 2. URL only (missing token) -> blocked before handler runs
      await expect(
        registry.execute(cmd, makeTestCtx({ url: 'https://console.example.test' })),
      ).rejects.toMatchObject({
        code: 'AUTH_REQUIRED',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        details: { missing: ['token'] },
      })
      expect(handlerCalled).toBe(0)

      // 3. Offline escape hatch `--local` -> bypasses gate
      const localRes = await registry.execute(cmd, makeTestCtx({ local: true }))
      expect(localRes.exitCode).toBe(EXIT_CODES.OK)
      expect(handlerCalled).toBe(1)

      // 4. Offline escape hatch `--env local` -> bypasses gate
      const envLocalRes = await registry.execute(cmd, makeTestCtx({ env: 'local' }))
      expect(envLocalRes.exitCode).toBe(EXIT_CODES.OK)
      expect(handlerCalled).toBe(2)

      // 5. Explicit `--url` + `--token` -> passes gate
      const authedRes = await registry.execute(
        cmd,
        makeTestCtx({ url: 'https://console.example.test', token: 'tok_valid' }),
      )
      expect(authedRes.exitCode).toBe(EXIT_CODES.OK)
      expect(handlerCalled).toBe(3)
    })

    it('blocks workspace.list and doctor --remote locally without calling fetch when unauthenticated, while offline doctor succeeds', async () => {
      const fetchMock = vi.fn(async () => {
        throw new Error('fetch must not be called when pre-dispatch auth gate blocks')
      })
      vi.stubGlobal('fetch', fetchMock)

      // workspace.list (auth: 'required') -> blocked at pre-dispatch gate
      const wsRes = await runCli(['console', 'workspace', 'list', '--json'])
      expect(wsRes.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      const wsJson = JSON.parse(wsRes.stdout)
      expect(wsJson.ok).toBe(false)
      expect(wsJson.error.code).toBe('AUTH_REQUIRED')
      expect(wsJson.error.hint).toContain('aisaaskit login')
      expect(wsJson.error.hint).not.toContain('--env production')
      expect(fetchMock).not.toHaveBeenCalled()

      // doctor --remote (auth: 'optional', remote requested) -> blocked at pre-dispatch gate
      const docRemote = await runCli(['doctor', '--remote', '--env', 'sandbox', '--json'])
      expect(docRemote.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      const docRemoteJson = JSON.parse(docRemote.stdout)
      expect(docRemoteJson.error.code).toBe('AUTH_REQUIRED')
      expect(docRemoteJson.error.details.env).toBe('sandbox')
      expect(fetchMock).not.toHaveBeenCalled()

      // doctor (offline, no --remote) -> allowed without Console credentials
      const docOffline = await runCli(['doctor', '--scope', 'toolchain', '--json'])
      expect(docOffline.exitCode).toBe(EXIT_CODES.OK)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('exposes auth mode in schema discovery for owned commands', async () => {
      const wsSchema = await runCli(['schema', 'console workspace list', '--compact', '--json'])
      expect(wsSchema.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(wsSchema.stdout).data.command.auth).toBe('required')

      const docSchema = await runCli(['schema', 'doctor', '--compact', '--json'])
      expect(docSchema.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(docSchema.stdout).data.command.auth).toBe('optional')

      const loginSchema = await runCli(['schema', 'login', '--compact', '--json'])
      expect(loginSchema.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(loginSchema.stdout).data.command.auth).toBe('none')
    })
  })

  describe('4. Canonical structured AUTH_TOKEN_EXPIRED (401) & FORBIDDEN (403) without raw JSON dumps', () => {
    it('maps HTTP 401 to AUTH_TOKEN_EXPIRED (exit 4) with clean reason and login hint', async () => {
      const conn = resolveConsoleConnection({
        url: 'https://console.example.test',
        token: 'tok_expired_123',
        targetEnv: 'production',
      })

      try {
        await consoleFetchJson(conn, '/v1/workspaces', {
          maxRetries: 0,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ error: 'unauthorized', message: 'Valid Bearer token required' }),
              { status: 401, headers: { 'content-type': 'application/json' } },
            ),
        })
        expect.unreachable('expected AUTH_TOKEN_EXPIRED')
      } catch (err) {
        const cliErr = err as ReturnType<typeof authTokenExpiredError>
        expect(cliErr.code).toBe(AUTH_TOKEN_EXPIRED_CODE)
        expect(cliErr.category).toBe('auth')
        expect(cliErr.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
        expect(cliErr.reason).toBe(
          'Your AISaaS Console session has expired or was revoked.',
        )
        expect(cliErr.reason).not.toContain('{"error"')
        expect(cliErr.reason).not.toContain('Valid Bearer token required')
        expect(cliErr.hint).toContain(loginCommand('production'))
        expect(cliErr.hint).not.toContain('--env production')
        expect(cliErr.details).toEqual({
          env: 'production',
          status: 401,
          endpoint: '/v1/workspaces',
          login_command: loginCommand('production'),
          whoami_command: whoamiCommand('production'),
        })
      }

      // End-to-end via workspace list CLI
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(
            JSON.stringify({ error: 'unauthorized', message: 'Valid Bearer token required' }),
            { status: 401, headers: { 'content-type': 'application/json' } },
          ),
        ),
      )
      const cli401 = await runCli([
        'console', 'workspace',
        'list',
        '--url',
        'https://console.example.test',
        '--token',
        'tok_expired_123',
        '--env',
        'sandbox',
        '--json',
      ])
      expect(cli401.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      const json401 = JSON.parse(cli401.stdout)
      expect(json401.error.code).toBe('AUTH_TOKEN_EXPIRED')
      expect(json401.error.reason).not.toContain('Valid Bearer token required')
      expect(json401.error.hint).toContain('aisaaskit login --env sandbox')
    })

    it('maps HTTP 403 to FORBIDDEN (EXIT_CODES.FORBIDDEN) with clean reason and /access hint', async () => {
      const conn = resolveConsoleConnection({
        url: 'https://console.example.test',
        token: 'tok_viewer_123',
        targetEnv: 'sandbox',
      })

      try {
        await consoleFetchJson(conn, '/v1/workspaces', {
          maxRetries: 0,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ error: 'forbidden', message: 'Workspace owner role required.' }),
              { status: 403, headers: { 'content-type': 'application/json' } },
            ),
        })
        expect.unreachable('expected FORBIDDEN')
      } catch (err) {
        const cliErr = err as ReturnType<typeof authForbiddenError>
        expect(cliErr.code).toBe(FORBIDDEN_CODE)
        expect(cliErr.category).toBe('auth')
        expect(cliErr.exitCode).toBe(EXIT_CODES.FORBIDDEN)
        expect(cliErr.reason).toBe(
          'Permission denied for AISaaS Console (sandbox). Workspace owner role required.',
        )
        expect(cliErr.reason).not.toContain('{"error"')
        expect(cliErr.hint).toContain('aisaaskit whoami --env sandbox')
        expect(cliErr.hint).toContain('AISaaS Console (/access)')
        expect(cliErr.details).toEqual({
          env: 'sandbox',
          status: 403,
          endpoint: '/v1/workspaces',
          whoami_command: whoamiCommand('sandbox'),
        })
      }

      // Raw JSON string detail is stripped by authForbiddenError
      const rawJsonErr = authForbiddenError({
        env: 'production',
        detail: '{"error":"forbidden","code":403}',
      })
      expect(rawJsonErr.reason).toBe('Permission denied for AISaaS Console.')
      expect(rawJsonErr.reason).not.toContain('{')
    })
  })

  describe('5. Bare console init guard & cached CLI update notifier (v0.3.3)', () => {
    it('rejects bare `console init` with MISSING_CONSOLE_TARGET and target-only `console init <dir>` without --source with SELF_HOST_SOURCE_REQUIRED', async () => {
      const workDir = makeTempDir('aisaas-console-init-bare-')
      const res = await runCli(['console', 'init', '--json'], { cwd: workDir })
      expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const json = JSON.parse(res.stdout)
      expect(json.ok).toBe(false)
      expect(json.error.code).toBe('MISSING_CONSOLE_TARGET')
      expect(json.error.hint).toContain('aisaaskit console init')
      expect(existsSync(join(workDir, 'aisaas-dashboard'))).toBe(false)

      // Target provided without --source -> structured SELF_HOST_SOURCE_REQUIRED (never clones 404 github.com/aisaaskit/console.git)
      const noSrcRes = await runCli(
        ['console', 'init', './my-console', '--name', 'acme-console', '--json'],
        { cwd: workDir },
      )
      expect(noSrcRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const noSrcJson = JSON.parse(noSrcRes.stdout)
      expect(noSrcJson.ok).toBe(false)
      expect(noSrcJson.error.code).toBe('SELF_HOST_SOURCE_REQUIRED')
      expect(noSrcJson.error.reason).toContain('aisaaskit login')
      expect(noSrcJson.error.reason).toContain('https://console.aisaaskit.app')
      expect(noSrcJson.error.hint).toContain('--source')
      expect(existsSync(join(workDir, 'my-console'))).toBe(false)
    })

    it('caches newer CLI version and renders concise upgrade banner when outdated', async () => {
      const latest = await refreshCliUpdateCache({
        fetchImpl: async () =>
          new Response(JSON.stringify({ version: '9.9.9' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      })
      expect(latest).toBe('9.9.9')

      const outdated = readCachedUpdateBanner({ currentVersion: '0.3.2' })
      expect(outdated.stale).toBe(false)
      expect(outdated.banner).toContain('0.3.2 → 9.9.9')
      expect(outdated.banner).toContain('npm i -g aisaaskit@latest')

      const upToDate = readCachedUpdateBanner({ currentVersion: '9.9.9' })
      expect(upToDate.banner).toBeNull()
    })

    it('base.update compares live npm latest_version and suggests npm i -g aisaaskit@latest', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(JSON.stringify({ version: '9.9.9' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      )
      const nonGit = makeTempDir('aisaas-update-pkg-')
      const res = await runCli(['update', '--dir', nonGit, '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const json = JSON.parse(res.stdout)
      expect(json.data.latest_version).toBe('9.9.9')
      expect(json.data.recommended_version).toBe('9.9.9')
      expect(json.data.compliance_status).toBe('warn_recommended')
      expect(json.data.update_available).toBe(true)
      expect(json.data.plan).toEqual([
        'npm i -g aisaaskit@9.9.9 --prefer-online',
        'aisaaskit skill install --global --agent all --skip-conflicting',
      ])
      expect(json.notices.some((n: string) => n.includes('→ 9.9.9'))).toBe(true)
    })

    it('enforces Console dual-line min_required/blocked_versions hard block and recommended soft warning globally in registry', async () => {
      // 1. Console policy with min_required > current CLI -> hard block on business commands, bypass on update/version
      await refreshGlobalCliPolicy({
        consoleUrl: 'https://console.example.test',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              schema_version: 1,
              cli_api: '2.0.0',
              updated_at: '2026-12-23T12:00:00.000Z',
              packages: {
                '@aisaaskit/cli': {
                  latest: '9.9.9',
                  recommended: '9.9.0',
                  min_required: '9.0.0',
                  blocked_versions: [],
                },
                '@aisaaskit/core': { latest: '9.9.9', recommended: '9.9.0', min_required: '0.1.0', blocked_versions: [] },
                '@aisaaskit/kit': { latest: '9.9.9', recommended: '9.9.0', min_required: '0.1.0', blocked_versions: [] },
              },
              advisories: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      })

      const blockedEval = evaluateGlobalCliPolicy()
      expect(blockedEval.status).toBe('blocked_min_required')
      expect(blockedEval.banner).toContain('CLI_VERSION_BLOCKED')

      process.env.AISAAS_ENFORCE_CLI_POLICY = '1'
      const prevConsoleUrl = process.env.AISAAS_CONSOLE_URL
      const prevConsoleTok = process.env.AISAAS_CONSOLE_TOKEN
      try {
        // 1a. Solo Local mode (no Console token OR pure local auth:'none' command like project init) -> NEVER throws CLI_VERSION_BLOCKED!
        delete process.env.AISAAS_CONSOLE_URL
        delete process.env.AISAAS_CONSOLE_TOKEN
        const soloDir = makeTempDir('aisaas-solo-local-init-')
        const soloInitRes = await runCli(['project', 'init', 'solo-demo', '--json'], {
          cwd: soloDir,
        })
        expect(soloInitRes.exitCode).toBe(EXIT_CODES.OK)
        const soloInitJson = JSON.parse(soloInitRes.stdout)
        expect(soloInitJson.ok).toBe(true)
        expect(soloInitJson.notices.some((n: string) => n.includes('Update recommended:'))).toBe(
          true,
        )

        // 1b. Console-connected mode + Console-interacting command (auth:'required' / 'optional') -> hard-blocked with CLI_VERSION_BLOCKED
        process.env.AISAAS_CONSOLE_URL = 'https://console.example.test'
        process.env.AISAAS_CONSOLE_TOKEN = 'tok_console_connected_123'
        const blockedRes = await runCli(['project', 'list', '--json'])
        expect(blockedRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const blockedJson = JSON.parse(blockedRes.stdout)
        expect(blockedJson.ok).toBe(false)
        expect(blockedJson.error.code).toBe('CLI_VERSION_BLOCKED')
        expect(blockedJson.error.hint).toContain('aisaaskit update --apply')

        // Even while logged into Console, pure local auth:'none' commands still downgrade to non-blocking notice
        const loggedInLocalDir = makeTempDir('aisaas-loggedin-local-init-')
        const localCmdRes = await runCli(['project', 'init', 'local-still-ok', '--json'], {
          cwd: loggedInLocalDir,
        })
        expect(localCmdRes.exitCode).toBe(EXIT_CODES.OK)
        expect(
          JSON.parse(localCmdRes.stdout).notices.some((n: string) =>
            n.includes('Update recommended:'),
          ),
        ).toBe(true)

        // Escape-hatch commands (version, schema) remain accessible so user can inspect & upgrade
        const verRes = await runCli(['version', '--json'])
        expect(verRes.exitCode).toBe(EXIT_CODES.OK)

        // 2. Console policy with min_required <= current < recommended -> allows execution with soft notice
        delete process.env.AISAAS_CONSOLE_URL
        delete process.env.AISAAS_CONSOLE_TOKEN
        await refreshGlobalCliPolicy({
          consoleUrl: 'https://console.example.test',
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                schema_version: 1,
                cli_api: '2.0.0',
                updated_at: '2026-12-23T12:05:00.000Z',
                packages: {
                  '@aisaaskit/cli': {
                    latest: '9.9.9',
                    recommended: '9.9.0',
                    min_required: '0.1.0',
                    blocked_versions: [],
                  },
                  '@aisaaskit/core': { latest: '9.9.9', recommended: '9.9.0', min_required: '0.1.0', blocked_versions: [] },
                  '@aisaaskit/kit': { latest: '9.9.9', recommended: '9.9.0', min_required: '0.1.0', blocked_versions: [] },
                },
                advisories: [],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        })
        const warnRes = await runCli(['project', 'list', '--local', '--json'])
        expect(warnRes.exitCode).toBe(EXIT_CODES.OK)
        const warnJson = JSON.parse(warnRes.stdout)
        expect(warnJson.notices.some((n: string) => n.includes('Update recommended:'))).toBe(true)
        expect(warnJson.notices.some((n: string) => n.includes('→ 9.9.0'))).toBe(true)
      } finally {
        delete process.env.AISAAS_ENFORCE_CLI_POLICY
        if (prevConsoleUrl === undefined) delete process.env.AISAAS_CONSOLE_URL
        else process.env.AISAAS_CONSOLE_URL = prevConsoleUrl
        if (prevConsoleTok === undefined) delete process.env.AISAAS_CONSOLE_TOKEN
        else process.env.AISAAS_CONSOLE_TOKEN = prevConsoleTok
      }
    })
  })
})
